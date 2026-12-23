//! 网易有道翻译 OpenAPI 适配器。

use crate::error::ServiceError;
use crate::translate::batch::{translate_joined_batches, BatchLimits};
use crate::translate::config::TranslateProvider;
use crate::translate::engine::Translator;
use crate::translate::http::{post_signed_form, shared_client};
use crate::translate::language::normalize_language;
use crate::translate::JoinedTextRequest;
use async_trait::async_trait;
use reqwest::Client;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

/// 网易有道翻译开放接口地址
const YOUDAO_ENDPOINT: &str = "https://openapi.youdao.com/api";

/// 有道单次请求的文本长度与条数预算
const YOUDAO_BATCH_LIMITS: BatchLimits = BatchLimits {
    max_items: 20,
    max_total_bytes: 4_500,
    max_text_bytes: 2_000,
};

/// 网易有道翻译服务适配器
pub struct YoudaoTranslator {
    client: Client,
    endpoint: String,
    app_key: String,
    app_secret: String,
}

impl YoudaoTranslator {
    /// 构造新的网易有道翻译适配器
    pub fn new(app_key: String, app_secret: String) -> Self {
        Self::with_endpoint(YOUDAO_ENDPOINT, app_key, app_secret)
    }

    /// 以指定端点构造适配器，供集成测试注入本地 Mock 服务校验响应契约。
    pub(crate) fn with_endpoint(
        endpoint: impl Into<String>,
        app_key: String,
        app_secret: String,
    ) -> Self {
        Self {
            client: shared_client(),
            endpoint: endpoint.into(),
            app_key,
            app_secret,
        }
    }

    /// 有道 v3 截断规则算法
    fn truncate_input(query: &str) -> String {
        let char_count = query.chars().count();
        if char_count <= 20 {
            query.to_string()
        } else {
            let prefix: String = query.chars().take(10).collect();
            let suffix: String = query.chars().skip(char_count - 10).collect();
            format!("{}{}{}", prefix, char_count, suffix)
        }
    }

    /// 发送一次合并翻译请求，并校验业务错误码与返回条数。
    async fn request_joined(
        &self,
        request: JoinedTextRequest<'_>,
    ) -> Result<Vec<String>, ServiceError> {
        let signature = YoudaoSignature::build(request.query, &self.app_key, &self.app_secret);
        let body = post_signed_form(
            "youdao",
            &self.client,
            self.endpoint.as_str(),
            &[
                ("q", request.query),
                ("from", request.source_lang),
                ("to", request.target_lang),
                ("appKey", self.app_key.as_str()),
                ("salt", signature.salt.as_str()),
                ("sign", signature.sign.as_str()),
                ("signType", "v3"),
                ("curtime", signature.curtime.as_str()),
            ],
        )
        .await?;
        parse_response(&body, request.expected)
    }
}

/// 有道 v3 签名所需的盐、时间戳与摘要。
struct YoudaoSignature {
    salt: String,
    curtime: String,
    sign: String,
}

impl YoudaoSignature {
    /// 按有道 v3 规则截断输入并计算 SHA-256 签名。
    fn build(query: &str, app_key: &str, app_secret: &str) -> Self {
        let elapsed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let salt = elapsed.as_nanos().to_string();
        let curtime = elapsed.as_secs().to_string();
        let truncated = YoudaoTranslator::truncate_input(query);
        let raw_sign = format!("{app_key}{truncated}{salt}{curtime}{app_secret}");
        let mut hasher = Sha256::new();
        hasher.update(raw_sign.as_bytes());
        Self {
            salt,
            curtime,
            sign: format!("{:x}", hasher.finalize()),
        }
    }
}

/// 解析有道响应并校验业务码、空结果与合并文本行数。
fn parse_response(body: &[u8], expected: usize) -> Result<Vec<String>, ServiceError> {
    let data: YoudaoResponse =
        serde_json::from_slice(body).map_err(|error| ServiceError::ResponseFormat {
            provider: "youdao".to_string(),
            message: format!("无法解析有道翻译 JSON 响应: {error}"),
        })?;
    if data.error_code != "0" {
        let detail = match data.error_code.as_str() {
            "108" => "应用 ID 无效",
            "202" => "签名校验失败，请检查密钥配置",
            "401" => "账户已经欠费或余额不足",
            "411" => "访问频率受限，请稍后重试",
            _ => "有道翻译请求未成功",
        };
        return Err(ServiceError::ApiError {
            provider: "youdao".to_string(),
            code: data.error_code,
            message: detail.to_string(),
        });
    }
    let translated = data.translation.ok_or_else(|| ServiceError::ApiError {
        provider: "youdao".to_string(),
        code: "EMPTY_RESULT".to_string(),
        message: "有道翻译接口未返回译文".to_string(),
    })?;
    let lines: Vec<String> = translated
        .into_iter()
        .flat_map(|text| text.lines().map(str::to_string).collect::<Vec<_>>())
        .collect();
    if lines.len() != expected {
        return Err(ServiceError::ApiError {
            provider: "youdao".to_string(),
            code: "RESULT_COUNT_MISMATCH".to_string(),
            message: format!(
                "有道翻译返回 {} 条译文，与请求 {expected} 条不一致",
                lines.len()
            ),
        });
    }
    Ok(lines)
}

#[derive(Deserialize)]
struct YoudaoResponse {
    #[serde(rename = "errorCode", default)]
    error_code: String,
    #[serde(default)]
    translation: Option<Vec<String>>,
}

#[async_trait]
impl Translator for YoudaoTranslator {
    fn name(&self) -> &'static str {
        "youdao"
    }

    async fn translate_batch(
        &self,
        texts: &[String],
        from: &str,
        to: &str,
    ) -> Result<Vec<String>, ServiceError> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }

        if self.app_key.trim().is_empty() || self.app_secret.trim().is_empty() {
            return Err(ServiceError::MissingCredentials {
                provider: "youdao".to_string(),
                field: "youdao_app_key 或 youdao_app_secret".to_string(),
            });
        }

        let from_lang = normalize_language(TranslateProvider::Youdao, from);
        let to_lang = normalize_language(TranslateProvider::Youdao, to);
        translate_joined_batches(texts, YOUDAO_BATCH_LIMITS, |query, expected| async move {
            self.request_joined(JoinedTextRequest {
                query: &query,
                source_lang: from_lang,
                target_lang: to_lang,
                expected,
            })
            .await
        })
        .await
    }
}
