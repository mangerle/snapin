//! 基于 PP-OCRv6 的本地离线 OCR 推理引擎实现。
//!
//! 采用“检测 → 按框裁剪 → 逐行识别 → CTC 解码”的两阶段管线：
//! 1. DBNet 检测模型输出文本行概率图；
//! 2. 后处理得到原图坐标下的文本框；
//! 3. 识别模型对每个文本框裁剪图执行 CRNN/CTC 解码；
//! 4. 汇总文本块、背景色与高对比度前景色，供复制与原位翻译使用。
//!
//! 推理会话在引擎生命周期内复用，调用方应在阻塞线程池中执行 [`OcrEngine::recognize`]。

use super::config::{load_character_dict, LocalOcrPaths};
use super::ctc::ctc_greedy_decode;
use super::dbnet::{extract_bounding_boxes, DbPostProcessParams, DetectedBox, DetectionShape};
use super::engine::OcrEngine;
use super::image_ops::{
    estimate_dominant_background_color, get_contrasting_text_color, preprocess_detection_image,
    preprocess_recognition_image, PreprocessParams,
};
use super::tract_runtime::{ParallelTractSession, TractSession};
use super::types::{OcrResult, OcrTextBlock};
use crate::error::ServiceError;
use image::{imageops, RgbaImage};
use snapin_foundation::Rect;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;
use tract_onnx::prelude::Tensor;

/// 检测输入尺寸变化较少，保留少量计划即可覆盖常见窗口尺寸。
const DET_PLAN_CACHE_CAPACITY: usize = 8;

/// 本地 PP-OCR 推理引擎（内部共享会话，可安全克隆后跨线程传递）
#[derive(Clone)]
pub struct LocalPpOcrEngine {
    inner: Arc<EngineInner>,
}

struct EngineInner {
    paths: LocalOcrPaths,
    dict: Vec<String>,
    sessions: Mutex<OcrSessions>,
    rec_preprocess: PreprocessParams,
    det_params: DbPostProcessParams,
}

struct OcrSessions {
    det: TractSession,
    rec: ParallelTractSession,
}

impl LocalPpOcrEngine {
    /// 自动根据 XDG 与系统路径探测并初始化本地引擎。
    ///
    /// # Errors
    ///
    /// 当模型文件缺失、字符字典解析失败或纯 Rust 推理模型加载失败时返回领域错误。
    pub fn new(custom_dir: Option<&Path>) -> Result<Self, ServiceError> {
        let paths = LocalOcrPaths::resolve_model_paths(custom_dir)?;
        let dict = load_character_dict(&paths.rec_config)?;
        let cpu_count = std::thread::available_parallelism()
            .map(|value| value.get())
            .unwrap_or(2)
            .clamp(1, 8);
        let detection_threads = cpu_count.clamp(1, 4);

        let det = TractSession::load(
            &paths.det_model,
            DET_PLAN_CACHE_CAPACITY,
            detection_threads,
            "det_session",
        )?;
        let rec = ParallelTractSession::load(&paths.rec_model, cpu_count, "rec_session")?;

        tracing::info!(
            "已成功初始化本地 PP-OCR 引擎，检测模型: {:?}，识别模型: {:?}，字典规模: {} 字符",
            paths.det_model,
            paths.rec_model,
            dict.len()
        );

        Ok(Self {
            inner: Arc::new(EngineInner {
                paths,
                dict,
                sessions: Mutex::new(OcrSessions { det, rec }),
                rec_preprocess: PreprocessParams::default(),
                det_params: DbPostProcessParams::default(),
            }),
        })
    }

    /// 获取模型路径清单
    pub fn paths(&self) -> &LocalOcrPaths {
        &self.inner.paths
    }

    /// 获取字典总字符数
    pub fn dict_len(&self) -> usize {
        self.inner.dict.len()
    }
}

impl OcrEngine for LocalPpOcrEngine {
    fn recognize(&self, image: &RgbaImage) -> Result<OcrResult, ServiceError> {
        self.inner.recognize(image)
    }
}

impl EngineInner {
    /// 获取推理会话锁；锁中毒表示此前的推理线程发生过 panic。
    fn lock_sessions(&self) -> MutexGuard<'_, OcrSessions> {
        self.sessions.lock().unwrap_or_else(|poisoned| {
            tracing::debug!("OCR 推理会话锁已中毒，恢复内部状态后继续推理");
            poisoned.into_inner()
        })
    }

    fn recognize(&self, image: &RgbaImage) -> Result<OcrResult, ServiceError> {
        if image.width() == 0 || image.height() == 0 {
            return Ok(OcrResult::default());
        }

        let started = Instant::now();
        let det_started = Instant::now();
        let boxes = self.detect_text_boxes(image)?;
        tracing::debug!(
            "OCR 检测完成，文本框数量: {}，耗时: {:.2}ms",
            boxes.len(),
            det_started.elapsed().as_secs_f64() * 1000.0
        );
        if boxes.is_empty() {
            return Ok(OcrResult::default());
        }

        let rec_started = Instant::now();
        let (blocks, skipped_lines) = self.recognize_boxes(image, &boxes);
        if skipped_lines > 0 {
            tracing::warn!(
                "本次识别跳过 {} / {} 行失败文本，返回 {} 个有效文本块",
                skipped_lines,
                boxes.len(),
                blocks.len()
            );
        }
        tracing::debug!(
            "OCR 识别完成，有效文本块: {}，耗时: {:.2}ms，总耗时: {:.2}ms",
            blocks.len(),
            rec_started.elapsed().as_secs_f64() * 1000.0,
            started.elapsed().as_secs_f64() * 1000.0
        );
        Ok(OcrResult::from_blocks(blocks))
    }

    /// 执行文本检测模型并返回原图坐标系下的文本框。
    fn detect_text_boxes(&self, image: &RgbaImage) -> Result<Vec<DetectedBox>, ServiceError> {
        let detection_input = preprocess_detection_image(image);
        if detection_input.chw.is_empty() {
            return Ok(Vec::new());
        }
        self.run_detection(
            detection_input.chw,
            detection_input.height as usize,
            detection_input.width as usize,
            image.width(),
            image.height(),
        )
    }

    /// 构造检测输入张量、执行推理并复制输出数据。
    fn run_detection(
        &self,
        chw: Vec<f32>,
        height: usize,
        width: usize,
        original_width: u32,
        original_height: u32,
    ) -> Result<Vec<DetectedBox>, ServiceError> {
        let tensor = Tensor::from_shape(&[1, 3, height, width], &chw)
            .map_err(|error| inference_error("det_input", error))?;
        let mut sessions = self.lock_sessions();
        let outputs = sessions
            .det
            .run(tensor, height as u32, width as u32, "det_run")?;
        let output = outputs
            .into_iter()
            .next()
            .ok_or_else(|| missing_output_error("det_run", "fetch_name_0"))?;
        let probability_map = output
            .to_plain_array_view::<f32>()
            .map_err(|error| inference_error("det_output", error))?;
        let dimensions = output.shape().to_vec();
        if dimensions.len() != 4 {
            return Err(ServiceError::InferenceError {
                stage: "det_output".to_string(),
                reason: format!("检测模型输出维度异常: {:?}", dimensions),
            });
        }
        let map_height = dimensions[2];
        let map_width = dimensions[3];
        let mut probability_copy = Vec::new();
        let probability_map = match probability_map.as_slice() {
            Some(slice) => slice,
            None => {
                probability_copy.extend(probability_map.iter().copied());
                &probability_copy
            }
        };
        Ok(extract_bounding_boxes(
            probability_map,
            DetectionShape::new(map_width, map_height, original_width, original_height),
            &self.det_params,
        ))
    }

    /// 并行裁剪识别；单行失败只跳过该框并返回失败数量。
    fn recognize_boxes(
        &self,
        image: &RgbaImage,
        boxes: &[DetectedBox],
    ) -> (Vec<OcrTextBlock>, usize) {
        let mut skipped_lines = 0usize;
        let mut prepared = Vec::with_capacity(boxes.len());
        for (index, detected) in boxes.iter().enumerate() {
            match self.prepare_recognition_line(image, index, detected) {
                Ok(Some(line)) => prepared.push(line),
                Ok(None) => {}
                Err(error) => {
                    skipped_lines += 1;
                    tracing::warn!(
                        "单行文本预处理失败，已跳过该行，文本框序号: {}，区域: {:?}，原因: {}",
                        index,
                        detected.bbox,
                        error
                    );
                }
            }
        }
        if prepared.is_empty() {
            return (Vec::new(), skipped_lines);
        }

        let mut metadata = Vec::with_capacity(prepared.len());
        let mut inputs = Vec::with_capacity(prepared.len());
        for line in prepared {
            metadata.push((line.index, line.detected));
            inputs.push((line.tensor, line.height, line.width));
        }
        let outputs = {
            let sessions = self.lock_sessions();
            sessions.rec.run_batch(inputs, "rec_run")
        };

        let mut blocks = Vec::with_capacity(outputs.len());
        for ((index, detected), output) in metadata.into_iter().zip(outputs) {
            let decoded = output.and_then(|outputs| self.decode_recognition_output(outputs));
            match decoded {
                Ok(Some(block)) => blocks.push(self.build_text_block(image, detected, block)),
                Ok(None) => {}
                Err(error) => {
                    skipped_lines += 1;
                    tracing::warn!(
                        "单行文本识别失败，已跳过该行，文本框序号: {}，区域: {:?}，原因: {}",
                        index,
                        detected.bbox,
                        error
                    );
                }
            }
        }
        (blocks, skipped_lines)
    }

    /// 裁剪并预处理一个检测框，生成可并行执行的识别输入。
    fn prepare_recognition_line(
        &self,
        image: &RgbaImage,
        index: usize,
        detected: &DetectedBox,
    ) -> Result<Option<PreparedRecognitionLine>, ServiceError> {
        let Some(cropped) = crop_box(image, detected.bbox) else {
            return Ok(None);
        };
        let cropped = if cropped.height() as f32 > cropped.width() as f32 * 1.5 {
            imageops::rotate90(&cropped)
        } else {
            cropped
        };
        let (chw, width, height) = preprocess_recognition_image(&cropped, &self.rec_preprocess);
        if chw.is_empty() {
            return Ok(None);
        }
        let tensor = Tensor::from_shape(&[1, 3, height as usize, width as usize], &chw)
            .map_err(|error| inference_error("rec_input", error))?;
        Ok(Some(PreparedRecognitionLine {
            index,
            detected: *detected,
            tensor,
            width,
            height,
        }))
    }

    /// 将识别模型输出解码为文本与平均置信度。
    fn decode_recognition_output(
        &self,
        outputs: Vec<Tensor>,
    ) -> Result<Option<(String, f32)>, ServiceError> {
        let rec_output = outputs
            .into_iter()
            .next()
            .ok_or_else(|| missing_output_error("rec_run", "fetch_name_0"))?;
        let rec_shape = rec_output.shape().to_vec();
        let logits = rec_output
            .to_plain_array_view::<f32>()
            .map_err(|error| inference_error("rec_output", error))?;
        if rec_shape.len() != 3 {
            return Err(ServiceError::InferenceError {
                stage: "rec_output".to_string(),
                reason: format!("识别模型输出维度异常: {:?}", rec_shape),
            });
        }

        let sequence_len = rec_shape[1];
        let class_count = rec_shape[2];
        let mut logits_copy = Vec::new();
        let logits = match logits.as_slice() {
            Some(slice) => slice,
            None => {
                logits_copy.extend(logits.iter().copied());
                &logits_copy
            }
        };
        let (text, confidence) = ctc_greedy_decode(logits, sequence_len, class_count, &self.dict);
        let text = text.trim().to_string();
        Ok((!text.is_empty()).then_some((text, confidence)))
    }

    /// 将识别文本与框选区域颜色信息组合成 UI 文本块。
    fn build_text_block(
        &self,
        image: &RgbaImage,
        detected: DetectedBox,
        (text, confidence): (String, f32),
    ) -> OcrTextBlock {
        let bg_color = estimate_dominant_background_color(image, detected.bbox);
        let text_color = get_contrasting_text_color(bg_color);
        let mut block = OcrTextBlock::new(text, detected.bbox, detected.polygon, confidence);
        block.bg_color = bg_color;
        block.text_color = text_color;
        block
    }
}

/// 单行识别任务的预处理结果。
struct PreparedRecognitionLine {
    index: usize,
    detected: DetectedBox,
    tensor: Tensor,
    width: u32,
    height: u32,
}

/// 从原图中裁剪文本框区域，并做边界裁剪保护。
fn crop_box(image: &RgbaImage, bbox: Rect) -> Option<RgbaImage> {
    let image_width = image.width();
    let image_height = image.height();
    let x0 = bbox.x.floor().clamp(0.0, image_width as f32) as u32;
    let y0 = bbox.y.floor().clamp(0.0, image_height as f32) as u32;
    let x1 = (bbox.x + bbox.width).ceil().clamp(0.0, image_width as f32) as u32;
    let y1 = (bbox.y + bbox.height)
        .ceil()
        .clamp(0.0, image_height as f32) as u32;
    let width = x1.saturating_sub(x0);
    let height = y1.saturating_sub(y0);
    if width < 2 || height < 2 {
        return None;
    }

    Some(imageops::crop_imm(image, x0, y0, width, height).to_image())
}

fn inference_error(stage: &str, error: impl std::fmt::Display) -> ServiceError {
    ServiceError::InferenceError {
        stage: stage.to_string(),
        reason: error.to_string(),
    }
}

fn missing_output_error(stage: &str, output_name: &str) -> ServiceError {
    ServiceError::InferenceError {
        stage: stage.to_string(),
        reason: format!("模型未返回预期输出: {output_name}"),
    }
}
