//! 纯 Rust ONNX 模型加载、动态形状编译与推理计划缓存。
//!
//! PP-OCRv6 的检测输入尺寸和识别输入宽度会随截图变化。tract 只有绑定具体
//! 输入形状后才生成最优执行计划，因此这里按 `(height, width)` 缓存计划，
//! 并使用有界 LRU 淘汰，避免不同截图尺寸导致内存无限增长。

use crate::error::ServiceError;
use std::collections::VecDeque;
use std::panic;
use std::path::Path;
use std::sync::Arc;
use tract_linalg::multithread::{multithread_tract_scope, Executor};
use tract_onnx::prelude::*;

/// 单个 tract 会话及其已编译的具体输入形状计划。
pub(super) struct TractSession {
    base_model: InferenceModel,
    plans: VecDeque<(u32, u32, Arc<TypedRunnableModel>)>,
    capacity: usize,
    executor: Executor,
}

impl TractSession {
    /// 加载 ONNX 模型并准备纯 Rust 推理会话。
    ///
    /// # Errors
    ///
    /// 模型无法解析、无法推导算子形状或推理线程池创建失败时返回错误。
    pub(super) fn load(
        model_path: &Path,
        capacity: usize,
        threads: usize,
        stage: &str,
    ) -> Result<Self, ServiceError> {
        if !model_path.exists() {
            return Err(ServiceError::ModelNotFound {
                path: model_path.to_string_lossy().to_string(),
            });
        }

        let mut model = tract_onnx::onnx()
            .with_ignore_output_shapes(true)
            .model_for_path(model_path)
            .map_err(|error| tract_error(stage, error))?;
        clear_intermediate_facts(&mut model).map_err(|error| tract_error(stage, error))?;

        Ok(Self {
            base_model: model,
            plans: VecDeque::with_capacity(capacity.max(1)),
            capacity: capacity.max(1),
            executor: build_executor(threads),
        })
    }

    /// 使用 `[1, 3, height, width]` 输入执行模型，并返回全部输出张量。
    ///
    /// # Errors
    ///
    /// 输入张量形状非法、计划编译失败或模型执行失败时返回错误。
    pub(super) fn run(
        &mut self,
        input: Tensor,
        height: u32,
        width: u32,
        stage: &str,
    ) -> Result<Vec<Tensor>, ServiceError> {
        let plan = self.runnable(height, width, stage)?;
        let outputs =
            multithread_tract_scope(self.executor.clone(), || plan.run(tvec![input.into()]))
                .map_err(|error| tract_error(stage, error))?;
        Ok(outputs
            .into_iter()
            .map(|value| value.into_tensor())
            .collect())
    }

    /// 返回指定输入尺寸的已编译计划，必要时编译并写入有界缓存。
    fn runnable(
        &mut self,
        height: u32,
        width: u32,
        stage: &str,
    ) -> Result<Arc<TypedRunnableModel>, ServiceError> {
        if let Some(index) = self
            .plans
            .iter()
            .position(|(cached_height, cached_width, _)| {
                *cached_height == height && *cached_width == width
            })
        {
            let entry = self
                .plans
                .remove(index)
                .ok_or_else(|| shape_cache_error(stage, height, width))?;
            let plan = Arc::clone(&entry.2);
            self.plans.push_back(entry);
            return Ok(plan);
        }

        while self.plans.len() >= self.capacity {
            self.plans.pop_front();
        }

        let mut model = self.base_model.clone();
        model
            .set_input_fact(
                0,
                InferenceFact::dt_shape(
                    f32::datum_type(),
                    tvec![
                        TDim::from(1_i64),
                        TDim::from(3_i64),
                        TDim::from(i64::from(height)),
                        TDim::from(i64::from(width)),
                    ],
                ),
            )
            .map_err(|error| tract_error(stage, error))?;
        let plan = model
            .into_typed()
            .and_then(|model| model.into_decluttered())
            .and_then(|model| model.into_optimized())
            .and_then(|model| model.into_runnable())
            .map_err(|error| tract_error(stage, error))?;
        self.plans.push_back((height, width, Arc::clone(&plan)));
        Ok(plan)
    }
}

/// 纯 Rust tract 运行时始终随程序提供。
#[must_use]
pub fn is_runtime_available() -> bool {
    true
}

/// 清除 PaddleOCR 导出模型中的中间符号形状，使 tract 能按具体输入尺寸重新推导。
fn clear_intermediate_facts(model: &mut InferenceModel) -> TractResult<()> {
    let inputs: Vec<OutletId> = model.input_outlets()?.to_vec();
    for node_id in 0..model.nodes().len() {
        if model.nodes()[node_id].op.name() == "Const" {
            continue;
        }
        for slot in 0..model.nodes()[node_id].outputs.len() {
            let outlet = OutletId::new(node_id, slot);
            if inputs.contains(&outlet) {
                continue;
            }
            model.set_outlet_fact(outlet, InferenceFact::default())?;
        }
    }
    Ok(())
}

/// 构建本引擎独占的 tract 多线程执行器；线程池不可用时安全回退单线程。
fn build_executor(threads: usize) -> Executor {
    if threads <= 1 {
        return Executor::SingleThread;
    }
    panic::catch_unwind(|| Executor::multithread_with_name(threads, "snapin-ocr"))
        .unwrap_or(Executor::SingleThread)
}

fn tract_error(stage: &str, error: impl std::fmt::Display) -> ServiceError {
    ServiceError::InferenceError {
        stage: stage.to_string(),
        reason: error.to_string(),
    }
}

fn shape_cache_error(stage: &str, height: u32, width: u32) -> ServiceError {
    ServiceError::InferenceError {
        stage: stage.to_string(),
        reason: format!("读取推理计划缓存失败，输入尺寸: {width}x{height}"),
    }
}
