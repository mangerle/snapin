//! PP-OCRv6 纯 Rust 迁移兼容性回归。
//!
//! 基准来自迁移前的实现。测试仅在模型与截图资产存在时运行，
//! 逐项校验文本块数量、阅读顺序、文本、坐标与置信度，防止推理后端替换造成
//! OCR 行为漂移。

use snapin_service::ocr::{LocalPpOcrEngine, OcrEngine, OcrResult};
use std::path::{Path, PathBuf};

const BBOX_TOLERANCE: f32 = 0.01;
const CONFIDENCE_TOLERANCE: f32 = 0.000_02;

#[test]
fn test_ppocrv6_tract_output_matches_legacy_golden() {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("服务 crate 必须位于 workspace 的 crates 目录下");
    let model_dir = workspace.join("assets/models/ppocrv6");
    let image_path = workspace.join("site/assets/previews/smart-redaction.png");
    let golden_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/data/ppocrv6_smart_redaction_golden.json");
    if !model_dir.join("ppocrv6_small_rec.onnx").exists() || !image_path.exists() {
        return;
    }

    let golden: OcrResult = serde_json::from_str(
        &std::fs::read_to_string(golden_path).expect("兼容性基准 JSON 应可读取"),
    )
    .expect("兼容性基准 JSON 应可解析");
    let image = image::open(image_path)
        .expect("兼容性截图应可读取")
        .to_rgba8();
    let engine = LocalPpOcrEngine::new(Some(&model_dir)).expect("纯 Rust OCR 引擎应可初始化");
    let actual = engine.recognize(&image).expect("纯 Rust OCR 推理应成功");

    assert_eq!(
        actual.blocks.len(),
        golden.blocks.len(),
        "文本块数量不得漂移"
    );
    assert_eq!(actual.full_text, golden.full_text, "OCR 全文不得漂移");
    for (index, (actual, expected)) in actual.blocks.iter().zip(golden.blocks.iter()).enumerate() {
        assert_eq!(actual.text, expected.text, "第 {index} 个文本块内容不一致");
        assert_close(
            actual.bbox.x,
            expected.bbox.x,
            BBOX_TOLERANCE,
            index,
            "bbox.x",
        );
        assert_close(
            actual.bbox.y,
            expected.bbox.y,
            BBOX_TOLERANCE,
            index,
            "bbox.y",
        );
        assert_close(
            actual.bbox.width,
            expected.bbox.width,
            BBOX_TOLERANCE,
            index,
            "bbox.width",
        );
        assert_close(
            actual.bbox.height,
            expected.bbox.height,
            BBOX_TOLERANCE,
            index,
            "bbox.height",
        );
        assert_close(
            actual.confidence,
            expected.confidence,
            CONFIDENCE_TOLERANCE,
            index,
            "confidence",
        );
        for (point_index, (actual, expected)) in actual
            .polygon
            .iter()
            .zip(expected.polygon.iter())
            .enumerate()
        {
            assert_close(
                actual.x,
                expected.x,
                BBOX_TOLERANCE,
                index,
                &format!("polygon[{point_index}].x"),
            );
            assert_close(
                actual.y,
                expected.y,
                BBOX_TOLERANCE,
                index,
                &format!("polygon[{point_index}].y"),
            );
        }
    }
}

fn assert_close(actual: f32, expected: f32, tolerance: f32, index: usize, field: &str) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "第 {index} 个文本块的 {field} 漂移过大，实际: {actual}，基准: {expected}，容差: {tolerance}"
    );
}
