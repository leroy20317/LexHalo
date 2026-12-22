//! Cloud and HTTP OCR dispatch: Tencent Cloud, Baidu OCR, OpenAI Vision, and Custom HTTP.
//! Docs:
//! - Tencent Cloud: https://cloud.tencent.com/document/api/866/34937
//! - Baidu OCR: https://cloud.baidu.com/doc/OCR/s/1k3h7y3db (2024-07-31)
//! - OpenAI Vision: https://developers.openai.com/api/docs/guides/images-vision

use crate::net::{
    classify_reqwest, is_loopback_host, send, HttpResponse, NetError, NetworkSnapshot,
    PreparedRequest,
};
use hmac::{Hmac, Mac};
use reqwest::header::{HeaderName, HeaderValue};
use reqwest::{Client, Method};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

type HmacSha256 = Hmac<Sha256>;

pub const OCR_PROBE_PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

pub const DEFAULT_OCR_TIMEOUT_MS: u64 = 30_000;
pub const TENCENT_OCR_TIMEOUT_MS: u64 = 15_000;
const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;

const FORBIDDEN_HEADERS: [&str; 5] = [
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "content-type",
];

/// Build a dedicated HTTP client for OCR providers with redirect disabled (Policy::none()).
pub fn client_for_ocr(network: &NetworkSnapshot, timeout_ms: u64) -> Result<Client, NetError> {
    let timeout_ms = timeout_ms.clamp(1_000, 120_000);
    let timeout = Duration::from_millis(timeout_ms);
    let mut builder = Client::builder()
        .timeout(timeout)
        .connect_timeout(timeout.min(Duration::from_secs(15)))
        .user_agent(format!("LexHalo/{}", env!("LEXHALO_VERSION")))
        .redirect(reqwest::redirect::Policy::none());

    match network.proxy_mode.as_str() {
        "direct" => {
            builder = builder.no_proxy();
        }
        "custom" => {
            let url = crate::net::custom_proxy_endpoint(network)?;
            let proxy = reqwest::Proxy::all(&url).map_err(classify_reqwest)?;
            builder = builder.proxy(proxy);
        }
        _ => {
            if let Some(url) = crate::net::detect_system_proxy() {
                if let Ok(normalized) = crate::net::parse_proxy_url(&url) {
                    if let Ok(proxy) = reqwest::Proxy::all(&normalized) {
                        builder = builder.proxy(proxy);
                    }
                }
            }
        }
    }
    builder.build().map_err(classify_reqwest)
}

/// Backward compatibility client factory.
pub fn client_for(network: &NetworkSnapshot, timeout_ms: u64) -> Result<Client, NetError> {
    client_for_ocr(network, timeout_ms)
}

/// Send wrapper for OCR requests: never echo remote error bodies to protect sensitive secrets and images.
pub async fn safe_ocr_send(
    client: &Client,
    request: PreparedRequest,
    cancel: &Arc<AtomicBool>,
) -> Result<HttpResponse, NetError> {
    match send(client, request, cancel).await {
        Ok(resp) => Ok(resp),
        Err(err) => {
            if let Some(status) = err.status {
                let safe_message = safe_status_message(status);
                Err(NetError::with_status(
                    if (300..400).contains(&status) {
                        "protocol".into()
                    } else {
                        err.kind
                    },
                    status,
                    safe_message,
                ))
            } else {
                Err(err)
            }
        }
    }
}

fn safe_status_message(status: u16) -> String {
    match status {
        300..=399 => "重定向不被接受".into(),
        400 => "服务请求格式无效 (HTTP 400)".into(),
        401 | 403 => format!("服务认证或权限失败 (HTTP {status})"),
        402 => "服务额度不足 (HTTP 402)".into(),
        404 => "服务地址未找到 (HTTP 404)".into(),
        429 => "服务请求被限流 (HTTP 429)".into(),
        408 | 504 => format!("服务请求超时 (HTTP {status})"),
        500..=599 => format!("远端服务暂时不可用 (HTTP {status})"),
        other => format!("服务返回异常状态 (HTTP {other})"),
    }
}

/// Unified OCR recognition dispatch.
pub async fn recognize_ocr(
    client: &Client,
    config: &Value,
    image_data_url: &str,
    language: &str,
    intent: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let ocr_type = config
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    match ocr_type {
        "tencent-cloud" => {
            if intent == "formula" {
                return Err(NetError::new("config", "腾讯云通用 OCR 不支持公式识别"));
            }
            recognize_tencent(client, config, image_data_url, cancel).await
        }
        "baidu-ocr" => {
            if intent == "formula" {
                return Err(NetError::new("config", "百度通用 OCR 不支持公式识别"));
            }
            recognize_baidu(client, config, image_data_url, language, cancel).await
        }
        "openai-vision" => {
            recognize_openai_vision(client, config, image_data_url, intent, cancel).await
        }
        "custom-http" => {
            recognize_custom_http(client, config, image_data_url, language, intent, cancel).await
        }
        other => Err(NetError::new(
            "config",
            format!("不支持的 OCR 提供商: {other}"),
        )),
    }
}

// -----------------------------------------------------------------------------
// Endpoint, Field Names, DataURL & Headers Validation
// -----------------------------------------------------------------------------

pub fn validate_endpoint(raw: &str) -> Result<url::Url, NetError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(NetError::new("config", "服务地址不能为空"));
    }
    let parsed =
        url::Url::parse(trimmed).map_err(|_| NetError::new("config", "服务地址不是合法 URL"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(NetError::new("config", "服务地址不能包含用户名或密码"));
    }
    if parsed.query().is_some() {
        return Err(NetError::new("config", "服务地址禁止包含查询参数（query）"));
    }
    if parsed.fragment().is_some() {
        return Err(NetError::new("config", "服务地址禁止包含锚点（fragment）"));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| NetError::new("config", "服务地址缺少主机"))?;
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" if is_loopback_host(host) => Ok(parsed),
        "http" => Err(NetError::new(
            "config",
            "远端地址必须使用 HTTPS，仅明确本机地址可用 HTTP",
        )),
        other => Err(NetError::new("config", format!("不支持的协议 {other}"))),
    }
}

pub const OCR_CONFIG_REVISION_FIELDS: [&str; 19] = [
    "apiKey",
    "apiType",
    "bodyFormat",
    "bodyTemplate",
    "enabled",
    "endpoint",
    "headersJson",
    "id",
    "imageField",
    "model",
    "name",
    "prompt",
    "region",
    "responsePath",
    "secretId",
    "secretKey",
    "textJoiner",
    "timeoutMs",
    "type",
];

pub fn canonical_ocr_config_json(config: &Value) -> String {
    let mut map = serde_json::Map::new();
    for &key in &OCR_CONFIG_REVISION_FIELDS {
        let val = config.get(key).cloned().unwrap_or(Value::Null);
        map.insert(key.to_string(), val);
    }
    serde_json::to_string(&Value::Object(map)).unwrap_or_else(|_| "{}".to_string())
}

pub fn config_revision(config: &Value) -> String {
    let canonical = canonical_ocr_config_json(config);
    let mut hasher = Sha256::new();
    hasher.update(canonical.as_bytes());
    hex::encode(hasher.finalize()).to_lowercase()
}

pub fn verify_ocr_revision(config: &Value, expected: &str) -> bool {
    let actual = config_revision(config);
    actual.eq_ignore_ascii_case(expected.trim())
}

pub fn validate_field_name(name: &str, field_desc: &str) -> Result<(), NetError> {
    if name.is_empty() {
        return Err(NetError::new("config", format!("{field_desc}不能为空")));
    }
    if name != name.trim() {
        return Err(NetError::new(
            "config",
            format!("{field_desc}不能包含首尾空白或换行"),
        ));
    }
    if name.contains('"') || name.contains('\r') || name.contains('\n') {
        return Err(NetError::new(
            "config",
            format!("{field_desc}不能包含引号或换行符"),
        ));
    }
    if name.len() > 64 {
        return Err(NetError::new(
            "config",
            format!("{field_desc}长度不能超过 64 字符"),
        ));
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')
    {
        return Err(NetError::new(
            "config",
            format!("{field_desc}包含非法字符，仅允许 ASCII 字母、数字、下划线、点和中划线"),
        ));
    }
    Ok(())
}

pub fn build_headers(api_key: &str, headers_json: &str) -> Result<Vec<(String, String)>, NetError> {
    let mut headers = Vec::new();
    let mut has_authorization = false;
    let mut seen_lower = HashSet::new();

    let trimmed_headers = headers_json.trim();
    if !trimmed_headers.is_empty() && trimmed_headers != "{}" {
        let value: Value = serde_json::from_str(trimmed_headers)
            .map_err(|_| NetError::new("config", "headersJson 不是合法的 JSON 对象"))?;
        let map = value
            .as_object()
            .ok_or_else(|| NetError::new("config", "headersJson 必须是 JSON 对象"))?;
        for (key, val) in map {
            let key_lower = key.to_ascii_lowercase();
            if seen_lower.contains(&key_lower) {
                return Err(NetError::new(
                    "config",
                    format!("请求头存在重复定义（不区分大小写）: '{key}'"),
                ));
            }
            seen_lower.insert(key_lower.clone());

            if FORBIDDEN_HEADERS.contains(&key_lower.as_str()) {
                return Err(NetError::new(
                    "config",
                    format!("禁止设置保留或传输请求头: '{key}'"),
                ));
            }

            HeaderName::from_bytes(key.as_bytes())
                .map_err(|_| NetError::new("config", format!("请求头名称非法: '{key}'")))?;

            let val_str = val.as_str().ok_or_else(|| {
                NetError::new("config", format!("请求头 '{key}' 的值必须是字符串"))
            })?;
            HeaderValue::from_str(val_str).map_err(|_| {
                NetError::new("config", format!("请求头 '{key}' 的值包含非法字符或换行"))
            })?;

            if key_lower == "authorization" {
                has_authorization = true;
            }
            headers.push((key.clone(), val_str.to_string()));
        }
    }

    let trimmed_key = api_key.trim();
    if !trimmed_key.is_empty() && !has_authorization {
        let auth_val = format!("Bearer {trimmed_key}");
        HeaderValue::from_str(&auth_val).map_err(|_| {
            NetError::new("config", "apiKey 包含非法字符，无法生成 Authorization 头")
        })?;
        headers.push(("Authorization".into(), auth_val));
    }

    Ok(headers)
}

pub fn ensure_data_url(raw: &str) -> Result<(String, String, Vec<u8>), NetError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(NetError::new("protocol", "没有可上传的选区图片"));
    }
    let (base64_payload, data_url) = if trimmed.starts_with("data:") {
        if let Some((mime_prefix, rest)) = trimmed.split_once(";base64,") {
            let mime = mime_prefix.trim_start_matches("data:").trim();
            if !mime.eq_ignore_ascii_case("image/png") {
                return Err(NetError::new(
                    "protocol",
                    "图片格式无效，仅支持 PNG 格式截图",
                ));
            }
            let b64 = rest.trim().to_string();
            (b64, format!("data:image/png;base64,{rest}"))
        } else {
            return Err(NetError::new("protocol", "图片 dataURL 格式无效"));
        }
    } else {
        (
            trimmed.to_string(),
            format!("data:image/png;base64,{trimmed}"),
        )
    };

    if base64_payload.len() > MAX_IMAGE_BYTES {
        return Err(NetError::new("protocol", "选区图片超过 10MB 限制"));
    }
    use base64::Engine;
    let png_bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_payload.as_bytes())
        .map_err(|_| NetError::new("protocol", "选区图片 base64 格式无效"))?;

    if png_bytes.len() < 8 || png_bytes[..8] != PNG_MAGIC {
        return Err(NetError::new(
            "protocol",
            "图片格式无效，选区数据不含合法 PNG 签名",
        ));
    }

    Ok((base64_payload, data_url, png_bytes))
}

// -----------------------------------------------------------------------------
// OpenAI Vision OCR
// -----------------------------------------------------------------------------

pub async fn recognize_openai_vision(
    client: &Client,
    config: &Value,
    image_data_url: &str,
    intent: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let endpoint_str = config
        .get("endpoint")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let endpoint_url = validate_endpoint(endpoint_str)?;
    let api_key = config
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let headers_json = config
        .get("headersJson")
        .and_then(Value::as_str)
        .unwrap_or("");
    let model = config
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if model.is_empty() {
        return Err(NetError::new("config", "缺少模型名称（model）"));
    }

    let formula_supported = config
        .get("formulaSupported")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || config
            .get("formulaCapability")
            .and_then(Value::as_bool)
            .unwrap_or(false);

    let prompt_text = if intent == "formula" {
        if !formula_supported {
            return Err(NetError::new("config", "当前实例未开启专用公式识别能力"));
        }
        let formula_prompt = config
            .get("formulaPrompt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if formula_prompt.is_empty() {
            "Please transcribe all mathematical expressions and formulas in this image into LaTeX format accurately without extra commentary."
        } else {
            formula_prompt
        }
    } else {
        let prompt = config
            .get("prompt")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if prompt.is_empty() {
            "Please transcribe all visible text in this image accurately."
        } else {
            prompt
        }
    };

    let (_, full_data_url, _) = ensure_data_url(image_data_url)?;
    let headers = build_headers(api_key, headers_json)?;

    let payload = json!({
        "model": model,
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "type": "text",
                        "text": prompt_text
                    },
                    {
                        "type": "image_url",
                        "image_url": {
                            "url": full_data_url
                        }
                    }
                ]
            }
        ]
    });

    let body_bytes = serde_json::to_vec(&payload)
        .map_err(|e| NetError::new("protocol", format!("序列化请求失败: {e}")))?;

    let response = safe_ocr_send(
        client,
        PreparedRequest {
            method: Method::POST,
            url: endpoint_url.to_string(),
            headers,
            body: Some(body_bytes),
            content_type: Some("application/json; charset=utf-8".into()),
        },
        cancel,
    )
    .await?;

    parse_openai_vision_response(&response.text())
}

pub fn parse_openai_vision_response(body: &str) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "OpenAI 响应不是合法 JSON"))?;

    if let Some(error) = value.get("error") {
        let message_raw = error.get("message").and_then(Value::as_str).unwrap_or("");
        let code_raw = error.get("code").and_then(Value::as_str).unwrap_or("");
        let combined = format!("{message_raw} {code_raw}").to_lowercase();
        let (kind, safe_msg) = if combined.contains("key")
            || combined.contains("auth")
            || code_raw == "invalid_api_key"
        {
            ("auth", "OpenAI 视觉服务鉴权失败：API Key 无效或未授权")
        } else if combined.contains("quota") || code_raw == "insufficient_quota" {
            ("quota", "OpenAI 视觉服务额度不足")
        } else if combined.contains("rate") || code_raw == "rate_limit_exceeded" {
            ("rate_limit", "OpenAI 视觉服务请求被限流")
        } else {
            ("protocol", "OpenAI 视觉服务返回错误")
        };
        return Err(NetError::new(kind, safe_msg));
    }

    let choices = value
        .get("choices")
        .and_then(Value::as_array)
        .ok_or_else(|| NetError::new("protocol", "OpenAI 响应缺少 choices 数组"))?;
    if choices.is_empty() {
        return Err(NetError::new("protocol", "OpenAI 响应 choices 数组为空"));
    }

    if let Some(_refusal) = choices[0]
        .pointer("/message/refusal")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        return Err(NetError::new("protocol", "模型拒绝了本次图像识别请求"));
    }

    let content = choices[0]
        .pointer("/message/content")
        .ok_or_else(|| NetError::new("protocol", "OpenAI 响应缺少 message.content"))?;

    if let Some(text) = content.as_str() {
        return Ok(text.to_string());
    }
    if let Some(blocks) = content.as_array() {
        let mut collected = Vec::new();
        for block in blocks {
            let block_type = block.get("type").and_then(Value::as_str).unwrap_or("");
            if block_type == "text" {
                if let Some(text) = block.get("text").and_then(Value::as_str) {
                    collected.push(text.to_string());
                } else {
                    return Err(NetError::new("protocol", "OpenAI 文本块缺少 text 字段"));
                }
            } else {
                return Err(NetError::new(
                    "protocol",
                    format!("OpenAI 响应包含不支持的内容块类型: '{block_type}'"),
                ));
            }
        }
        return Ok(collected.join("\n"));
    }

    Err(NetError::new("protocol", "OpenAI 响应 content 格式不支持"))
}

// -----------------------------------------------------------------------------
// Custom HTTP OCR (JSON & Multipart)
// -----------------------------------------------------------------------------

pub struct TemplateContext<'a> {
    pub image_base64: &'a str,
    pub image_data_url: &'a str,
    pub language: &'a str,
    pub intent: &'a str,
}

pub fn substitute_template_value(
    value: &mut Value,
    ctx: &TemplateContext,
    image_placeholder_count: &mut usize,
) -> Result<(), NetError> {
    match value {
        Value::String(s) => {
            let (replaced, found_image) = substitute_string(s, ctx)?;
            if found_image {
                *image_placeholder_count += 1;
            }
            *s = replaced;
        }
        Value::Array(arr) => {
            for item in arr {
                substitute_template_value(item, ctx, image_placeholder_count)?;
            }
        }
        Value::Object(map) => {
            for item in map.values_mut() {
                substitute_template_value(item, ctx, image_placeholder_count)?;
            }
        }
        _ => {}
    }
    Ok(())
}

pub fn substitute_string(input: &str, ctx: &TemplateContext) -> Result<(String, bool), NetError> {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    let mut found_image = false;

    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + 2..];
        let Some(end) = after_start.find("}}") else {
            return Err(NetError::new("config", "模板占位符未正确闭合（缺少 }}）"));
        };
        let var_raw = &after_start[..end];
        let var = var_raw.trim();
        match var {
            "image_base64" => {
                out.push_str(ctx.image_base64);
                found_image = true;
            }
            "image_data_url" => {
                out.push_str(ctx.image_data_url);
                found_image = true;
            }
            "language" => {
                out.push_str(ctx.language);
            }
            "intent" => {
                out.push_str(ctx.intent);
            }
            "formula_mode" => {
                out.push_str(if ctx.intent == "formula" {
                    "true"
                } else {
                    "false"
                });
            }
            other => {
                return Err(NetError::new(
                    "config",
                    format!("未知模板变量: {{{{{other}}}}}"),
                ));
            }
        }
        rest = &after_start[end + 2..];
    }
    out.push_str(rest);
    Ok((out, found_image))
}

#[derive(Debug, PartialEq, Eq)]
pub enum PathSegment {
    Key(String),
    Index(usize),
    Wildcard,
}

pub fn parse_response_path(path: &str) -> Result<Vec<PathSegment>, NetError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(NetError::new("config", "responsePath 不能为空"));
    }
    if trimmed.len() > 128 {
        return Err(NetError::new(
            "config",
            "responsePath 长度超限（最大 128 字符）",
        ));
    }

    let core = if let Some(rest) = trimmed.strip_prefix("$.") {
        rest
    } else if trimmed.starts_with('$') {
        return Err(NetError::new(
            "config",
            "responsePath 前缀无效，仅支持可选的 '$.' 前缀",
        ));
    } else {
        trimmed
    };

    if core.is_empty() || core.starts_with('.') || core.ends_with('.') || core.contains("..") {
        return Err(NetError::new(
            "config",
            "responsePath 格式无效，包含连续点或首尾点",
        ));
    }

    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() > 16 {
        return Err(NetError::new(
            "config",
            "responsePath 层级过深（最多 16 段）",
        ));
    }

    let mut segments = Vec::new();
    for part in parts {
        if part.is_empty() || part.starts_with('[') {
            return Err(NetError::new(
                "config",
                format!("responsePath 分段必须以字段名开始: '{part}'"),
            ));
        }

        let (key_part, rest_brackets) = match part.find('[') {
            Some(idx) => (&part[..idx], &part[idx..]),
            None => (part, ""),
        };

        if !key_part
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
        {
            return Err(NetError::new(
                "config",
                format!("responsePath 字段名仅允许 ASCII 字母、数字和下划线: '{key_part}'"),
            ));
        }
        segments.push(PathSegment::Key(key_part.to_string()));

        let mut bracket_scanner = rest_brackets;
        while !bracket_scanner.is_empty() {
            if !bracket_scanner.starts_with('[') {
                return Err(NetError::new(
                    "config",
                    format!("responsePath 数组索引语法错误: '{part}'"),
                ));
            }
            let Some(closing) = bracket_scanner.find(']') else {
                return Err(NetError::new(
                    "config",
                    format!("responsePath 中括号未闭合: '{part}'"),
                ));
            };
            let inside = &bracket_scanner[1..closing];
            if inside == "*" {
                segments.push(PathSegment::Wildcard);
            } else if !inside.is_empty() && inside.chars().all(|c| c.is_ascii_digit()) {
                let idx = inside
                    .parse::<usize>()
                    .map_err(|_| NetError::new("config", format!("数组索引过大: '{inside}'")))?;
                segments.push(PathSegment::Index(idx));
            } else {
                return Err(NetError::new(
                    "config",
                    format!("responsePath 包含无效数组索引: '[{inside}]'"),
                ));
            }
            bracket_scanner = &bracket_scanner[closing + 1..];
        }
    }

    if segments.is_empty() {
        return Err(NetError::new("config", "无效的 responsePath"));
    }
    Ok(segments)
}

pub fn extract_by_path<'a>(
    value: &'a Value,
    segments: &[PathSegment],
) -> Result<Vec<&'a Value>, NetError> {
    if segments.is_empty() {
        return Ok(vec![value]);
    }

    match &segments[0] {
        PathSegment::Key(key) => {
            let obj = value.as_object().ok_or_else(|| {
                NetError::new(
                    "protocol",
                    format!("期望 JSON 对象以查找字段 '{key}'，但实际类型不匹配"),
                )
            })?;
            let child = obj
                .get(key)
                .ok_or_else(|| NetError::new("protocol", format!("响应中缺少字段: '{key}'")))?;
            extract_by_path(child, &segments[1..])
        }
        PathSegment::Index(idx) => {
            let arr = value.as_array().ok_or_else(|| {
                NetError::new(
                    "protocol",
                    format!("期望 JSON 数组以访问索引 [{idx}]，但实际类型不匹配"),
                )
            })?;
            let child = arr.get(*idx).ok_or_else(|| {
                NetError::new(
                    "protocol",
                    format!("数组索引 [{idx}] 超出范围（长度 {}）", arr.len()),
                )
            })?;
            extract_by_path(child, &segments[1..])
        }
        PathSegment::Wildcard => {
            let arr = value.as_array().ok_or_else(|| {
                NetError::new("protocol", "期望 JSON 数组以匹配 [*]，但实际类型不匹配")
            })?;
            if arr.is_empty() {
                return Ok(Vec::new());
            }
            let mut results = Vec::new();
            for item in arr {
                let sub = extract_by_path(item, &segments[1..])?;
                results.extend(sub);
            }
            Ok(results)
        }
    }
}

pub fn parse_custom_response(
    body: &str,
    path: &str,
    text_joiner: &str,
) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "自定义 HTTP OCR 响应不是合法 JSON"))?;
    let segments = parse_response_path(path)?;
    let matches = extract_by_path(&value, &segments)?;

    if matches.is_empty() {
        return Ok(String::new());
    }

    let mut texts = Vec::new();
    for item in matches {
        match item {
            Value::String(s) => {
                texts.push(s.clone());
            }
            Value::Array(arr) => {
                for elem in arr {
                    if let Some(s) = elem.as_str() {
                        texts.push(s.to_string());
                    } else {
                        return Err(NetError::new(
                            "protocol",
                            "响应字段必须为字符串或字符串数组",
                        ));
                    }
                }
            }
            _ => {
                return Err(NetError::new(
                    "protocol",
                    "响应字段必须为字符串或字符串数组",
                ));
            }
        }
    }

    Ok(texts.join(text_joiner))
}

pub async fn recognize_custom_http(
    client: &Client,
    config: &Value,
    image_data_url: &str,
    language: &str,
    intent: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let formula_supported = config
        .get("formulaSupported")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || config
            .get("formulaCapability")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    if intent == "formula" && !formula_supported {
        return Err(NetError::new("config", "当前实例未开启专用公式识别能力"));
    }

    let endpoint_str = config
        .get("endpoint")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let endpoint_url = validate_endpoint(endpoint_str)?;
    let api_key = config
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let headers_json = config
        .get("headersJson")
        .and_then(Value::as_str)
        .unwrap_or("");
    let body_format = config
        .get("bodyFormat")
        .and_then(Value::as_str)
        .unwrap_or("json")
        .trim();
    if body_format != "json" && body_format != "multipart" {
        return Err(NetError::new(
            "config",
            format!("不支持的 bodyFormat: '{body_format}'，仅支持 'json' 或 'multipart'"),
        ));
    }

    let formula_response_path = config
        .get("formulaResponsePath")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let default_response_path = config
        .get("responsePath")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let response_path = if intent == "formula" && !formula_response_path.is_empty() {
        formula_response_path
    } else {
        default_response_path
    };
    // Validate responsePath strictly before making any network request
    parse_response_path(response_path)?;

    let text_joiner = config
        .get("textJoiner")
        .and_then(Value::as_str)
        .unwrap_or("\n");

    let formula_body_template = config
        .get("formulaBodyTemplate")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let default_body_template = config
        .get("bodyTemplate")
        .and_then(Value::as_str)
        .unwrap_or("{}");
    let body_template = if intent == "formula" && !formula_body_template.is_empty() {
        formula_body_template
    } else {
        default_body_template
    };

    let (base64_payload, full_data_url, png_bytes) = ensure_data_url(image_data_url)?;
    let headers = build_headers(api_key, headers_json)?;

    let ctx = TemplateContext {
        image_base64: &base64_payload,
        image_data_url: &full_data_url,
        language,
        intent,
    };

    let (body_bytes, content_type) = if body_format == "multipart" {
        let image_field = config
            .get("imageField")
            .and_then(Value::as_str)
            .unwrap_or("");
        validate_field_name(image_field, "图片表单字段名（imageField）")?;

        let tmpl_trimmed = body_template.trim();
        let tmpl_src = if tmpl_trimmed.is_empty() {
            "{}"
        } else {
            tmpl_trimmed
        };
        let tmpl_val: Value = serde_json::from_str(tmpl_src)
            .map_err(|_| NetError::new("config", "bodyTemplate 不是合法的 JSON 对象"))?;
        let tmpl_obj = tmpl_val
            .as_object()
            .ok_or_else(|| NetError::new("config", "bodyTemplate 必须是 JSON 对象"))?;

        if tmpl_obj.contains_key(image_field) {
            return Err(NetError::new(
                "config",
                format!("bodyTemplate 额外字段名不能与 imageField（'{image_field}'）重名"),
            ));
        }

        let mut form_fields = Vec::new();
        for (k, v) in tmpl_obj {
            validate_field_name(k, &format!("额外表单字段名 '{k}'"))?;
            let str_val = match v {
                Value::String(s) => {
                    let (rep, _) = substitute_string(s, &ctx)?;
                    rep
                }
                Value::Number(n) => n.to_string(),
                Value::Bool(b) => b.to_string(),
                _ => {
                    return Err(NetError::new(
                        "config",
                        "multipart 模式额外字段仅支持简单类型（字符串、数字、布尔）",
                    ))
                }
            };
            if str_val.contains('\r') || str_val.contains('\n') {
                return Err(NetError::new(
                    "config",
                    format!("额外表单字段 '{k}' 的值不能包含回车或换行符"),
                ));
            }
            form_fields.push((k.clone(), str_val));
        }

        let boundary = format!(
            "----LexHaloBoundary{:x}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );
        let mut body = Vec::new();
        for (field_name, field_val) in form_fields {
            body.extend_from_slice(
                format!(
                    "--{boundary}\r\nContent-Disposition: form-data; name=\"{field_name}\"\r\n\r\n{field_val}\r\n"
                )
                .as_bytes(),
            );
        }
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{image_field}\"; filename=\"image.png\"\r\nContent-Type: image/png\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(&png_bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

        (body, format!("multipart/form-data; boundary={boundary}"))
    } else {
        let mut tmpl_val: Value = serde_json::from_str(body_template)
            .map_err(|_| NetError::new("config", "bodyTemplate 不是合法的 JSON 对象"))?;
        if !tmpl_val.is_object() {
            return Err(NetError::new("config", "bodyTemplate 必须是 JSON 对象"));
        }
        let mut img_count = 0;
        substitute_template_value(&mut tmpl_val, &ctx, &mut img_count)?;
        if img_count == 0 {
            return Err(NetError::new(
                "config",
                "JSON 模式 bodyTemplate 必须至少包含一个图片占位符（{{image_base64}} 或 {{image_data_url}}）",
            ));
        }
        let bytes = serde_json::to_vec(&tmpl_val)
            .map_err(|e| NetError::new("protocol", format!("序列化请求失败: {e}")))?;
        (bytes, "application/json; charset=utf-8".to_string())
    };

    let response = safe_ocr_send(
        client,
        PreparedRequest {
            method: Method::POST,
            url: endpoint_url.to_string(),
            headers,
            body: Some(body_bytes),
            content_type: Some(content_type),
        },
        cancel,
    )
    .await?;

    parse_custom_response(&response.text(), response_path, text_joiner)
}

// -----------------------------------------------------------------------------
// Baidu official OCR (access_token + general_basic / accurate_basic)
// Official docs checked 2024-07-31 / 2025-01-20:
// https://cloud.baidu.com/doc/OCR/s/1k3h7y3db
// https://ai.baidu.com/ai-doc/REFERENCE/Ck3dwjhhu
// -----------------------------------------------------------------------------

const BAIDU_TOKEN_URL: &str = "https://aip.baidubce.com/oauth/2.0/token";
const BAIDU_GENERAL_BASIC_URL: &str = "https://aip.baidubce.com/rest/2.0/ocr/v1/general_basic";
const BAIDU_ACCURATE_BASIC_URL: &str = "https://aip.baidubce.com/rest/2.0/ocr/v1/accurate_basic";

pub async fn recognize_baidu(
    client: &Client,
    config: &Value,
    image_data_url: &str,
    language: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let api_key = config
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let secret_key = config
        .get("secretKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if api_key.is_empty() || secret_key.is_empty() {
        return Err(NetError::new("auth", "缺少百度 OCR API Key 或 Secret Key"));
    }
    let (image, _, _) = ensure_data_url(image_data_url)?;
    let token_url = config
        .get("tokenEndpoint")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .unwrap_or(BAIDU_TOKEN_URL);
    if token_url != BAIDU_TOKEN_URL {
        validate_endpoint(token_url)?;
    }
    let token_body = serde_urlencoded::to_string([
        ("grant_type", "client_credentials"),
        ("client_id", api_key),
        ("client_secret", secret_key),
    ])
    .map_err(|_| NetError::new("protocol", "无法编码百度 OCR 令牌请求"))?;
    let token_response = safe_ocr_send(
        client,
        PreparedRequest {
            method: Method::POST,
            url: token_url.to_string(),
            headers: Vec::new(),
            body: Some(token_body.into_bytes()),
            content_type: Some("application/x-www-form-urlencoded".into()),
        },
        cancel,
    )
    .await?;
    let access_token = parse_baidu_token(&token_response.text())?;

    let default_recognize = match config
        .get("apiType")
        .and_then(Value::as_str)
        .unwrap_or("accurate-basic")
    {
        "general-basic" => BAIDU_GENERAL_BASIC_URL,
        _ => BAIDU_ACCURATE_BASIC_URL,
    };
    let recognize_url = config
        .get("recognizeEndpoint")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .unwrap_or(default_recognize);
    if recognize_url != default_recognize {
        validate_endpoint(recognize_url)?;
    }
    let mut recognize = url::Url::parse(recognize_url)
        .map_err(|_| NetError::new("config", "百度 OCR 识别地址无效"))?;
    recognize
        .query_pairs_mut()
        .append_pair("access_token", &access_token);
    let language_type = baidu_language_type(language);
    let ocr_body =
        serde_urlencoded::to_string([("image", image.as_str()), ("language_type", language_type)])
            .map_err(|_| NetError::new("protocol", "无法编码百度 OCR 识别请求"))?;
    let response = safe_ocr_send(
        client,
        PreparedRequest {
            method: Method::POST,
            url: recognize.to_string(),
            headers: Vec::new(),
            body: Some(ocr_body.into_bytes()),
            content_type: Some("application/x-www-form-urlencoded".into()),
        },
        cancel,
    )
    .await?;
    parse_baidu_ocr_response(&response.text())
}

pub fn baidu_language_type(language: &str) -> &'static str {
    let normalized = language.trim().to_ascii_lowercase();
    let primary = normalized.split(['-', '_']).next().unwrap_or("");
    match primary {
        "" | "auto" => "auto_detect",
        "zh" => "CHN_ENG",
        "en" => "ENG",
        "ja" => "JAP",
        "ko" => "KOR",
        "fr" => "FRE",
        "es" => "SPA",
        "pt" => "POR",
        "de" => "GER",
        "it" => "ITA",
        "ru" => "RUS",
        "th" => "THA",
        "vi" => "VIE",
        "ar" => "ARA",
        "hi" => "HIN",
        _ => "auto_detect",
    }
}

pub fn parse_baidu_token(body: &str) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "百度 OCR 令牌响应不是 JSON"))?;
    if let Some(error) = value.get("error").and_then(Value::as_str) {
        let kind = if error.contains("invalid") || error.contains("unauthorized") {
            "auth"
        } else {
            "protocol"
        };
        return Err(NetError::new(
            kind,
            if kind == "auth" {
                "百度 OCR 鉴权失败：API Key 或 Secret Key 无效"
            } else {
                "百度 OCR 获取访问令牌失败"
            },
        ));
    }
    value
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .ok_or_else(|| NetError::new("protocol", "百度 OCR 未返回访问令牌"))
}

pub fn parse_baidu_ocr_response(body: &str) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "百度 OCR 响应不是 JSON"))?;
    if let Some(code) = value.get("error_code") {
        let code_num = code
            .as_i64()
            .or_else(|| code.as_u64().map(|n| n as i64))
            .unwrap_or(0);
        let kind = match code_num {
            6 | 14 | 110 | 111 => "auth",
            17 | 18 | 19 => "rate_limit",
            _ => "protocol",
        };
        let message = match kind {
            "auth" => "百度 OCR 鉴权失败：密钥无效、令牌过期或未授权",
            "rate_limit" => "百度 OCR 请求被限流或额度不足",
            _ => "百度 OCR 请求失败",
        };
        return Err(NetError::new(kind, message));
    }
    let texts: Vec<String> = value
        .get("words_result")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    item.get("words")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(texts.join("\n"))
}

// -----------------------------------------------------------------------------
// Tencent Cloud OCR
// -----------------------------------------------------------------------------

pub async fn recognize_tencent(
    client: &Client,
    config: &Value,
    image_data_url: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let secret_id = config
        .get("secretId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let secret_key = config
        .get("secretKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if secret_id.is_empty() || secret_key.is_empty() {
        return Err(NetError::new("auth", "缺少腾讯云 SecretId 或 SecretKey"));
    }
    let (image, _, _) = ensure_data_url(image_data_url)?;
    let action = match config
        .get("apiType")
        .and_then(Value::as_str)
        .unwrap_or("general-accurate")
    {
        "general-basic" => "GeneralBasicOCR",
        _ => "GeneralAccurateOCR",
    };
    let region = config
        .get("region")
        .and_then(Value::as_str)
        .unwrap_or("ap-guangzhou");
    let endpoint = config
        .get("endpoint")
        .and_then(Value::as_str)
        .unwrap_or("ocr.tencentcloudapi.com")
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://");
    let payload = json!({ "ImageBase64": image }).to_string();
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|item| item.as_secs())
        .unwrap_or(0);
    let headers = tc3_headers(
        secret_id,
        secret_key,
        endpoint,
        action,
        region,
        timestamp,
        payload.as_bytes(),
    );
    let response = safe_ocr_send(
        client,
        PreparedRequest {
            method: Method::POST,
            url: format!("https://{endpoint}/"),
            headers,
            body: Some(payload.into_bytes()),
            content_type: Some("application/json; charset=utf-8".into()),
        },
        cancel,
    )
    .await?;
    parse_tencent_ocr_response(&response.text())
}

pub fn tc3_headers(
    secret_id: &str,
    secret_key: &str,
    host: &str,
    action: &str,
    region: &str,
    timestamp: u64,
    payload: &[u8],
) -> Vec<(String, String)> {
    let authorization = tc3_authorization(secret_id, secret_key, host, timestamp, payload);
    vec![
        ("Authorization".into(), authorization),
        ("Host".into(), host.to_string()),
        ("X-TC-Action".into(), action.to_string()),
        ("X-TC-Version".into(), "2018-11-19".into()),
        ("X-TC-Timestamp".into(), timestamp.to_string()),
        ("X-TC-Region".into(), region.to_string()),
        ("X-TC-Language".into(), "zh-CN".into()),
    ]
}

pub fn tc3_authorization(
    secret_id: &str,
    secret_key: &str,
    host: &str,
    timestamp: u64,
    payload: &[u8],
) -> String {
    tc3_authorization_for_service("ocr", secret_id, secret_key, host, timestamp, payload)
}

pub fn tc3_authorization_for_service(
    service: &str,
    secret_id: &str,
    secret_key: &str,
    host: &str,
    timestamp: u64,
    payload: &[u8],
) -> String {
    let hashed_payload = hex::encode(Sha256::digest(payload));
    let canonical_headers = format!("content-type:application/json; charset=utf-8\nhost:{host}\n");
    let signed_headers = "content-type;host";
    let canonical_request =
        format!("POST\n/\n\n{canonical_headers}\n{signed_headers}\n{hashed_payload}");
    let hashed_canonical = hex::encode(Sha256::digest(canonical_request.as_bytes()));
    let date = utc_date(timestamp);
    let credential_scope = format!("{date}/{service}/tc3_request");
    let string_to_sign =
        format!("TC3-HMAC-SHA256\n{timestamp}\n{credential_scope}\n{hashed_canonical}");
    let secret_date = hmac_sha256(format!("TC3{secret_key}").as_bytes(), date.as_bytes());
    let secret_service = hmac_sha256(&secret_date, service.as_bytes());
    let secret_signing = hmac_sha256(&secret_service, b"tc3_request");
    let signature = hex::encode(hmac_sha256(&secret_signing, string_to_sign.as_bytes()));
    format!(
        "TC3-HMAC-SHA256 Credential={secret_id}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}"
    )
}

pub fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("hmac key");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

pub fn utc_date(timestamp: u64) -> String {
    let secs = timestamp as i64;
    let days = secs.div_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

pub fn civil_from_days(days: i64) -> (i32, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year as i32, m as u32, d as u32)
}

fn parse_tencent_ocr_response(body: &str) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "腾讯云 OCR 响应不是 JSON"))?;
    if let Some(error) = value.pointer("/Response/Error") {
        let code = error.get("Code").and_then(Value::as_str).unwrap_or("Error");
        let kind =
            if code.contains("Auth") || code.contains("Secret") || code.contains("Unauthorized") {
                "auth"
            } else if code.contains("Limit") || code.contains("RequestLimit") {
                "rate_limit"
            } else {
                "protocol"
            };
        let safe_msg = match kind {
            "auth" => "腾讯云 OCR 鉴权失败：密钥无效或未授权",
            "rate_limit" => "腾讯云 OCR 请求被限流",
            _ => "腾讯云 OCR 请求失败",
        };
        return Err(NetError::new(kind, safe_msg));
    }
    let texts: Vec<String> = value
        .pointer("/Response/TextDetections")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    item.get("DetectedText")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(texts.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_magic_validation_and_rejection() {
        // Valid probe PNG passes
        assert!(ensure_data_url(OCR_PROBE_PNG).is_ok());

        // Valid data URL passes
        let data_url = format!("data:image/png;base64,{OCR_PROBE_PNG}");
        assert!(ensure_data_url(&data_url).is_ok());

        // Invalid mime rejected
        let jpeg_url = format!("data:image/jpeg;base64,{OCR_PROBE_PNG}");
        assert_eq!(
            ensure_data_url(&jpeg_url).unwrap_err().message,
            "图片格式无效，仅支持 PNG 格式截图"
        );

        // Non-PNG bytes (valid base64 but not PNG magic) rejected
        use base64::Engine;
        let not_png_b64 =
            base64::engine::general_purpose::STANDARD.encode(b"hello world text not png");
        assert_eq!(
            ensure_data_url(&not_png_b64).unwrap_err().message,
            "图片格式无效，选区数据不含合法 PNG 签名"
        );

        // Empty rejected
        assert_eq!(
            ensure_data_url("").unwrap_err().message,
            "没有可上传的选区图片"
        );
    }

    #[test]
    fn configuration_revision_matches_frontend_fixture() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/ocr-config-revision.json"
        ))
        .unwrap();
        assert_eq!(
            config_revision(&fixture["config"]),
            fixture["sha256"].as_str().unwrap()
        );
    }

    #[test]
    fn config_revision_determinism_and_sensitivity() {
        let base = json!({
            "id": "vision-1",
            "type": "openai-vision",
            "name": "My Vision",
            "endpoint": "https://api.openai.com/v1/chat/completions",
            "model": "gpt-4o",
            "apiKey": "sk-test",
            "headersJson": "{}",
            "prompt": "transcribe text",
            "timeoutMs": 30000,
            "enabled": true
        });

        let rev1 = config_revision(&base);
        let rev2 = config_revision(&base);
        assert_eq!(rev1, rev2);
        assert!(verify_ocr_revision(&base, &rev1));
        assert!(verify_ocr_revision(&base, &rev1.to_uppercase()));

        // Mutating any single field must produce a different hash
        let mut mutated_endpoint = base.clone();
        mutated_endpoint["endpoint"] = json!("https://api.openai.com/v1/chat/completions/alt");
        assert_ne!(rev1, config_revision(&mutated_endpoint));

        let mut mutated_model = base.clone();
        mutated_model["model"] = json!("gpt-4o-mini");
        assert_ne!(rev1, config_revision(&mutated_model));

        let mut mutated_headers = base.clone();
        mutated_headers["headersJson"] = json!("{\"X-Custom\":\"1\"}");
        assert_ne!(rev1, config_revision(&mutated_headers));

        let mut mutated_key = base.clone();
        mutated_key["apiKey"] = json!("sk-different");
        assert_ne!(rev1, config_revision(&mutated_key));

        let mut mutated_enabled = base.clone();
        mutated_enabled["enabled"] = json!(false);
        assert_ne!(rev1, config_revision(&mutated_enabled));
    }

    #[test]
    fn multipart_field_name_and_value_injection_prevention() {
        assert!(validate_field_name("image", "测试").is_ok());
        assert!(validate_field_name("my_field.1-a", "测试").is_ok());

        // Leading / trailing whitespace rejected
        assert!(validate_field_name(" image", "字段名").is_err());
        assert!(validate_field_name("image ", "字段名").is_err());
        assert!(validate_field_name("\r\nimage", "字段名").is_err());
        assert!(validate_field_name("image\n", "字段名").is_err());

        // CRLF rejected
        assert!(validate_field_name("image\r\nInjected: true", "字段名").is_err());
        // Double quote rejected
        assert!(validate_field_name("file\"; filename=\"hack.exe", "字段名").is_err());
        // Space rejected
        assert!(validate_field_name("bad name", "字段名").is_err());
    }

    #[test]
    fn response_path_strict_syntax_and_rejections() {
        // Valid paths
        assert!(parse_response_path("text").is_ok());
        assert!(parse_response_path("data.text").is_ok());
        assert!(parse_response_path("$.data[0].text").is_ok());
        assert!(parse_response_path("words_result[*].words").is_ok());
        assert!(parse_response_path("matrix[0][1].val").is_ok());

        // Rejections
        assert!(parse_response_path("data..text").is_err());
        assert!(parse_response_path("$text").is_err());
        assert!(parse_response_path("data.").is_err());
        assert!(parse_response_path(".data").is_err());
        assert!(parse_response_path("data[0]junk").is_err());
        assert!(parse_response_path("data[-1]").is_err());
        assert!(parse_response_path("data[abc]").is_err());
        assert!(parse_response_path("data[0").is_err());
        assert!(parse_response_path("data[]").is_err());
        assert!(parse_response_path("").is_err());
    }

    #[test]
    fn headers_validation_and_collision_rejections() {
        // Case-insensitive duplicate header rejected
        let dup_json = r#"{"X-Api-Key":"1","x-api-key":"2"}"#;
        assert!(build_headers("", dup_json).is_err());

        // Content-Type forbidden in headersJson
        let ct_json = r#"{"Content-Type":"application/json"}"#;
        assert!(build_headers("", ct_json).is_err());

        // Transfer-Encoding and Connection forbidden
        assert!(build_headers("", r#"{"transfer-encoding":"chunked"}"#).is_err());
        assert!(build_headers("", r#"{"connection":"close"}"#).is_err());

        // CRLF injection in header value rejected
        let crlf_val = "{\"X-Test\":\"value\r\nInjected: true\"}";
        assert!(build_headers("", crlf_val).is_err());

        // Invalid header name rejected
        let invalid_name = "{\"X Test\":\"value\"}";
        assert!(build_headers("", invalid_name).is_err());
    }

    #[test]
    fn openai_vision_response_strict_parsing_and_no_body_echo() {
        // String content
        let resp1 = r#"{
            "choices": [{
                "message": {
                    "role": "assistant",
                    "content": "Recognized text line 1\nLine 2"
                }
            }]
        }"#;
        assert_eq!(
            parse_openai_vision_response(resp1).unwrap(),
            "Recognized text line 1\nLine 2"
        );

        // Block array content with type: "text"
        let resp2 = r#"{
            "choices": [{
                "message": {
                    "role": "assistant",
                    "content": [
                        {"type": "text", "text": "Block 1"},
                        {"type": "text", "text": "Block 2"}
                    ]
                }
            }]
        }"#;
        assert_eq!(
            parse_openai_vision_response(resp2).unwrap(),
            "Block 1\nBlock 2"
        );

        // Unsupported block type rejected (not ignored into empty string)
        let resp3 = r#"{
            "choices": [{
                "message": {
                    "role": "assistant",
                    "content": [
                        {"type": "audio", "id": "123"}
                    ]
                }
            }]
        }"#;
        assert!(parse_openai_vision_response(resp3).is_err());

        // Refusal rejected
        let resp_refusal = r#"{
            "choices": [{
                "message": {
                    "role": "assistant",
                    "content": null,
                    "refusal": "I cannot read this sensitive document."
                }
            }]
        }"#;
        let err_refusal = parse_openai_vision_response(resp_refusal).unwrap_err();
        assert_eq!(err_refusal.message, "模型拒绝了本次图像识别请求");

        // Remote error message with secret token MUST NOT be echoed
        let err_resp = r#"{
            "error": {
                "message": "Secret user token sk-my-super-secret-key was invalid when calling https://...",
                "code": "invalid_api_key"
            }
        }"#;
        let err = parse_openai_vision_response(err_resp).unwrap_err();
        assert_eq!(err.kind, "auth");
        assert!(!err.message.contains("sk-my-super-secret"));
        assert_eq!(err.message, "OpenAI 视觉服务鉴权失败：API Key 无效或未授权");
    }

    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn parse_http_request(
        stream: &mut std::net::TcpStream,
    ) -> (String, Vec<(String, String)>, Vec<u8>) {
        let mut buffer = Vec::new();
        let mut temp = [0u8; 1024];
        let mut content_length = 0;
        let mut header_end = None;

        loop {
            let n = stream.read(&mut temp).unwrap();
            if n == 0 {
                break;
            }
            buffer.extend_from_slice(&temp[..n]);
            if header_end.is_none() {
                if let Some(pos) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = Some(pos + 4);
                    let header_str = String::from_utf8_lossy(&buffer[..pos]);
                    for line in header_str.lines() {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.trim().eq_ignore_ascii_case("content-length") {
                                content_length = v.trim().parse::<usize>().unwrap_or(0);
                            }
                        }
                    }
                }
            }
            if let Some(end) = header_end {
                if buffer.len() >= end + content_length {
                    break;
                }
            }
        }

        let end = header_end.unwrap_or(buffer.len());
        let header_str = String::from_utf8_lossy(&buffer[..end]).into_owned();
        let first_line = header_str.lines().next().unwrap_or("").to_string();
        let mut headers = Vec::new();
        for line in header_str.lines().skip(1) {
            if let Some((k, v)) = line.split_once(':') {
                headers.push((k.trim().to_string(), v.trim().to_string()));
            }
        }
        let body = if buffer.len() > end {
            let available = buffer.len() - end;
            let take_len = if content_length > 0 {
                content_length.min(available)
            } else {
                available
            };
            buffer[end..end + take_len].to_vec()
        } else {
            Vec::new()
        };
        (first_line, headers, body)
    }

    #[tokio::test]
    async fn controlled_http_error_does_not_echo_remote_body_or_secrets() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            // First request: 400 Bad Request echoing back secret token
            let (mut stream1, _) = listener.accept().unwrap();
            let (_first_line, _, _) = parse_http_request(&mut stream1);
            let leak_body =
                r#"{"error":"Secret token my_confidential_token_xyz and pic data leaked"}"#;
            let resp1 = format!(
                "HTTP/1.1 400 Bad Request\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                leak_body.len(),
                leak_body
            );
            stream1.write_all(resp1.as_bytes()).unwrap();

            // Second request: 429 Too Many Requests echoing back custom headers
            let (mut stream2, _) = listener.accept().unwrap();
            let (_first_line, _, _) = parse_http_request(&mut stream2);
            let leak_body2 = r#"{"message":"rate limit hit for Authorization: Bearer my_super_secret_429_token"}"#;
            let resp2 = format!(
                "HTTP/1.1 429 Too Many Requests\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                leak_body2.len(),
                leak_body2
            );
            stream2.write_all(resp2.as_bytes()).unwrap();
        });

        let client = client_for_ocr(&NetworkSnapshot::default(), 5000).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let config = json!({
            "type": "custom-http",
            "endpoint": format!("http://127.0.0.1:{}/leak-test", addr.port()),
            "bodyFormat": "json",
            "bodyTemplate": "{\"image\":\"{{image_base64}}\"}",
            "responsePath": "text"
        });

        let err1 =
            recognize_custom_http(&client, &config, OCR_PROBE_PNG, "zh-Hans", "ocr", &cancel)
                .await
                .unwrap_err();
        assert_eq!(err1.kind, "protocol");
        assert!(!err1.message.contains("my_confidential_token_xyz"));
        assert!(!err1.message.contains("pic data leaked"));
        assert_eq!(err1.message, "服务请求格式无效 (HTTP 400)");

        let err2 =
            recognize_custom_http(&client, &config, OCR_PROBE_PNG, "zh-Hans", "ocr", &cancel)
                .await
                .unwrap_err();
        assert_eq!(err2.kind, "rate_limit");
        assert!(!err2.message.contains("my_super_secret_429_token"));
        assert_eq!(err2.message, "服务请求被限流 (HTTP 429)");

        server.join().unwrap();
    }

    #[tokio::test]
    async fn invalid_config_zero_network_request() {
        // 校验配置合法性，非法配置在发起网络请求前拒绝。
        let client = client_for_ocr(&NetworkSnapshot::default(), 5000).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));

        // Unknown bodyFormat rejected before HTTP
        let bad_fmt = json!({
            "type": "custom-http",
            "endpoint": "http://127.0.0.1:59999/ocr",
            "bodyFormat": "xml",
            "responsePath": "text"
        });
        let err_fmt =
            recognize_custom_http(&client, &bad_fmt, OCR_PROBE_PNG, "zh-Hans", "ocr", &cancel)
                .await
                .unwrap_err();
        assert_eq!(err_fmt.kind, "config");
        assert!(err_fmt.message.contains("不支持的 bodyFormat"));

        // Invalid responsePath rejected before HTTP
        let bad_path = json!({
            "type": "custom-http",
            "endpoint": "http://127.0.0.1:59999/ocr",
            "bodyFormat": "json",
            "responsePath": "data..invalid"
        });
        let err_path =
            recognize_custom_http(&client, &bad_path, OCR_PROBE_PNG, "zh-Hans", "ocr", &cancel)
                .await
                .unwrap_err();
        assert_eq!(err_path.kind, "config");
        assert!(err_path.message.contains("连续点"));
    }

    #[tokio::test]
    async fn controlled_http_openai_vision_flow() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let (first_line, headers, body) = parse_http_request(&mut stream);
            assert!(first_line.starts_with("POST /v1/chat/completions"));

            // Check Authorization header
            let auth = headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
                .map(|(_, v)| v.as_str());
            assert_eq!(auth, Some("Bearer sk-mock-vision"));

            // Check payload structure
            let val: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(val["model"], "gpt-4o-custom");
            let contents = val["messages"][0]["content"].as_array().unwrap();
            assert_eq!(contents[0]["type"], "text");
            assert_eq!(contents[0]["text"], "Recognize text");
            assert_eq!(contents[1]["type"], "image_url");
            let img_url = contents[1]["image_url"]["url"].as_str().unwrap();
            assert!(img_url.starts_with("data:image/png;base64,"));

            let resp = json!({
                "choices": [{
                    "message": {
                        "role": "assistant",
                        "content": "Controlled Vision Result"
                    }
                }]
            })
            .to_string();
            let http_response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp.len(),
                resp
            );
            stream.write_all(http_response.as_bytes()).unwrap();
        });

        let client = client_for_ocr(&NetworkSnapshot::default(), 5000).unwrap();
        let config = json!({
            "type": "openai-vision",
            "endpoint": format!("http://127.0.0.1:{}/v1/chat/completions", addr.port()),
            "apiKey": "sk-mock-vision",
            "model": "gpt-4o-custom",
            "prompt": "Recognize text"
        });
        let cancel = Arc::new(AtomicBool::new(false));
        let text = recognize_openai_vision(&client, &config, OCR_PROBE_PNG, "ocr", &cancel)
            .await
            .unwrap();
        assert_eq!(text, "Controlled Vision Result");
        server.join().unwrap();
    }

    #[tokio::test]
    async fn controlled_http_custom_json_flow_and_special_character_safety() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let (first_line, _, body) = parse_http_request(&mut stream);
            assert!(first_line.starts_with("POST /custom/ocr"));

            // Check JSON body parseable even with quotes / special characters
            let val: Value = serde_json::from_slice(&body).unwrap();
            assert!(val["image"].as_str().unwrap().starts_with("iVBORw"));
            assert_eq!(val["lang"], "zh\"with'special\nnewlines");

            let resp = json!({
                "status": "ok",
                "result": {
                    "text": "JSON Recognized Content"
                }
            })
            .to_string();
            let http_response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp.len(),
                resp
            );
            stream.write_all(http_response.as_bytes()).unwrap();
        });

        let client = client_for_ocr(&NetworkSnapshot::default(), 5000).unwrap();
        let config = json!({
            "type": "custom-http",
            "endpoint": format!("http://127.0.0.1:{}/custom/ocr", addr.port()),
            "bodyFormat": "json",
            "bodyTemplate": "{\"image\":\"{{image_base64}}\",\"lang\":\"{{language}}\"}",
            "responsePath": "result.text"
        });
        let cancel = Arc::new(AtomicBool::new(false));
        let lang_with_injection = "zh\"with'special\nnewlines";
        let text = recognize_custom_http(
            &client,
            &config,
            OCR_PROBE_PNG,
            lang_with_injection,
            "ocr",
            &cancel,
        )
        .await
        .unwrap();
        assert_eq!(text, "JSON Recognized Content");
        server.join().unwrap();
    }

    #[tokio::test]
    async fn controlled_http_custom_multipart_flow() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let (_first_line, headers, body) = parse_http_request(&mut stream);
            let content_type = headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
                .map(|(_, v)| v.as_str())
                .unwrap();
            assert!(content_type.starts_with("multipart/form-data; boundary="));

            let body_str = String::from_utf8_lossy(&body);
            assert!(body_str.contains("Content-Disposition: form-data; name=\"lang\""));
            assert!(body_str.contains("zh-Hans"));
            assert!(body_str
                .contains("Content-Disposition: form-data; name=\"pic\"; filename=\"image.png\""));
            assert!(body_str.contains("Content-Type: image/png"));

            let resp = json!({
                "words_result": [
                    {"words": "Line 1"},
                    {"words": "Line 2"}
                ]
            })
            .to_string();
            let http_response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp.len(),
                resp
            );
            stream.write_all(http_response.as_bytes()).unwrap();
        });

        let client = client_for_ocr(&NetworkSnapshot::default(), 5000).unwrap();
        let config = json!({
            "type": "custom-http",
            "endpoint": format!("http://127.0.0.1:{}/multipart/ocr", addr.port()),
            "bodyFormat": "multipart",
            "imageField": "pic",
            "bodyTemplate": "{\"lang\":\"{{language}}\",\"count\":42}",
            "responsePath": "words_result[*].words",
            "textJoiner": " | "
        });
        let cancel = Arc::new(AtomicBool::new(false));
        let text =
            recognize_custom_http(&client, &config, OCR_PROBE_PNG, "zh-Hans", "ocr", &cancel)
                .await
                .unwrap();
        assert_eq!(text, "Line 1 | Line 2");
        server.join().unwrap();

        // Duplicate imageField rejected
        let dup_config = json!({
            "type": "custom-http",
            "endpoint": format!("http://127.0.0.1:{}/multipart/ocr", addr.port()),
            "bodyFormat": "multipart",
            "imageField": "pic",
            "bodyTemplate": "{\"pic\":\"conflict\"}",
            "responsePath": "words_result"
        });
        let dup_err = recognize_custom_http(
            &client,
            &dup_config,
            OCR_PROBE_PNG,
            "zh-Hans",
            "ocr",
            &cancel,
        )
        .await
        .unwrap_err();
        assert_eq!(dup_err.kind, "config");
        assert!(dup_err.message.contains("重名"));
    }

    #[tokio::test]
    async fn controlled_http_redirect_rejection() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let (_first_line, _, _) = parse_http_request(&mut stream);
            let http_response = "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/redirected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            stream.write_all(http_response.as_bytes()).unwrap();
        });

        let client = client_for_ocr(&NetworkSnapshot::default(), 5000).unwrap();
        let config = json!({
            "type": "custom-http",
            "endpoint": format!("http://127.0.0.1:{}/redirect-me", addr.port()),
            "bodyFormat": "json",
            "bodyTemplate": "{\"image\":\"{{image_base64}}\"}",
            "responsePath": "text"
        });
        let cancel = Arc::new(AtomicBool::new(false));
        let err = recognize_custom_http(&client, &config, OCR_PROBE_PNG, "zh-Hans", "ocr", &cancel)
            .await
            .unwrap_err();
        assert_eq!(err.kind, "protocol");
        assert_eq!(err.message, "重定向不被接受");
        server.join().unwrap();
    }

    #[tokio::test]
    async fn cancellation_before_and_during_request() {
        let client = client_for_ocr(&NetworkSnapshot::default(), 5000).unwrap();
        let config = json!({
            "type": "custom-http",
            "endpoint": "http://127.0.0.1:1/cancel-test",
            "bodyFormat": "json",
            "bodyTemplate": "{\"image\":\"{{image_base64}}\"}",
            "responsePath": "text"
        });

        // Cancelled before sending
        let cancel = Arc::new(AtomicBool::new(true));
        let err_before =
            recognize_custom_http(&client, &config, OCR_PROBE_PNG, "zh-Hans", "ocr", &cancel)
                .await
                .unwrap_err();
        assert_eq!(err_before.kind, "cancelled");

        // Cancelled during pending request
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let (_first_line, _, _) = parse_http_request(&mut stream);
            std::thread::sleep(Duration::from_millis(500));
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\n\r\n");
        });

        let cancel_during = Arc::new(AtomicBool::new(false));
        let cancel_clone = cancel_during.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            cancel_clone.store(true, std::sync::atomic::Ordering::SeqCst);
        });

        let config_during = json!({
            "type": "custom-http",
            "endpoint": format!("http://127.0.0.1:{}/hang", addr.port()),
            "bodyFormat": "json",
            "bodyTemplate": "{\"image\":\"{{image_base64}}\"}",
            "responsePath": "text"
        });
        let err_during = recognize_custom_http(
            &client,
            &config_during,
            OCR_PROBE_PNG,
            "zh-Hans",
            "ocr",
            &cancel_during,
        )
        .await
        .unwrap_err();
        assert_eq!(err_during.kind, "cancelled");
        server.join().unwrap();
    }

    #[tokio::test]
    async fn multipart_value_crlf_rejection() {
        let client = client_for_ocr(&NetworkSnapshot::default(), 5000).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));

        let config = json!({
            "type": "custom-http",
            "endpoint": "http://127.0.0.1:59999/multipart",
            "bodyFormat": "multipart",
            "imageField": "file",
            "bodyTemplate": "{\"extra\":\"line1\\r\\nInjected: true\"}",
            "responsePath": "text"
        });

        let err = recognize_custom_http(&client, &config, OCR_PROBE_PNG, "zh-Hans", "ocr", &cancel)
            .await
            .unwrap_err();
        assert_eq!(err.kind, "config");
        assert!(err.message.contains("回车或换行符"));
    }

    #[tokio::test]
    async fn formula_mode_rejections_and_prompt_overrides() {
        let client = client_for_ocr(&NetworkSnapshot::default(), 5000).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));

        // 1. Formula mode on Tencent Cloud is rejected
        let tc_config = json!({
            "type": "tencent-cloud",
            "secretId": "test",
            "secretKey": "test"
        });
        let tc_err = recognize_ocr(
            &client,
            &tc_config,
            OCR_PROBE_PNG,
            "zh-Hans",
            "formula",
            &cancel,
        )
        .await
        .unwrap_err();
        assert_eq!(tc_err.message, "腾讯云通用 OCR 不支持公式识别");

        let baidu_config = json!({
            "type": "baidu-ocr",
            "apiKey": "test",
            "secretKey": "test"
        });
        let baidu_err = recognize_ocr(
            &client,
            &baidu_config,
            OCR_PROBE_PNG,
            "zh-Hans",
            "formula",
            &cancel,
        )
        .await
        .unwrap_err();
        assert_eq!(baidu_err.message, "百度通用 OCR 不支持公式识别");

        // 2. Formula mode rejected when formulaSupported is not true
        let vision_unsupported = json!({
            "type": "openai-vision",
            "endpoint": "https://api.openai.com/v1/chat/completions",
            "model": "gpt-4o",
            "formulaSupported": false
        });
        let v_err = recognize_ocr(
            &client,
            &vision_unsupported,
            OCR_PROBE_PNG,
            "zh-Hans",
            "formula",
            &cancel,
        )
        .await
        .unwrap_err();
        assert!(v_err.message.contains("未开启专用公式识别能力"));

        let http_unsupported = json!({
            "type": "custom-http",
            "endpoint": "https://example.com/ocr",
            "bodyFormat": "json",
            "bodyTemplate": "{\"image\":\"{{image_base64}}\"}",
            "responsePath": "text",
            "formulaSupported": false
        });
        let h_err = recognize_ocr(
            &client,
            &http_unsupported,
            OCR_PROBE_PNG,
            "zh-Hans",
            "formula",
            &cancel,
        )
        .await
        .unwrap_err();
        assert!(h_err.message.contains("未开启专用公式识别能力"));
    }

    #[test]
    fn tc3_service_scope_isolation() {
        let payload = b"{\"test\":true}";
        let ts = 1700000000;
        let auth_ocr = tc3_authorization("my_id", "my_key", "ocr.tencentcloudapi.com", ts, payload);
        assert!(auth_ocr.contains("/ocr/tc3_request"));
        assert!(!auth_ocr.contains("/tmt/"));

        let auth_tmt = tc3_authorization_for_service(
            "tmt",
            "my_id",
            "my_key",
            "tmt.tencentcloudapi.com",
            ts,
            payload,
        );
        assert!(auth_tmt.contains("/tmt/tc3_request"));
        assert!(!auth_tmt.contains("/ocr/"));
    }

    #[test]
    fn baidu_language_and_response_parsing() {
        assert_eq!(baidu_language_type("auto"), "auto_detect");
        assert_eq!(baidu_language_type("zh-CN"), "CHN_ENG");
        assert_eq!(baidu_language_type("en-US"), "ENG");
        assert_eq!(baidu_language_type("ja"), "JAP");
        assert_eq!(baidu_language_type("xx"), "auto_detect");

        let text = parse_baidu_ocr_response(
            r#"{"log_id":1,"words_result_num":2,"words_result":[{"words":"你好"},{"words":"世界"}]}"#,
        )
        .unwrap();
        assert_eq!(text, "你好\n世界");

        let auth =
            parse_baidu_ocr_response(r#"{"error_code":14,"error_msg":"IAM Certification failed"}"#)
                .unwrap_err();
        assert_eq!(auth.kind, "auth");
        assert!(!auth.message.contains("IAM"));

        let limited = parse_baidu_ocr_response(
            r#"{"error_code":18,"error_msg":"Open api qps request limit reached"}"#,
        )
        .unwrap_err();
        assert_eq!(limited.kind, "rate_limit");

        let token = parse_baidu_token(r#"{"access_token":"24.abc","expires_in":2592000}"#).unwrap();
        assert_eq!(token, "24.abc");

        let bad_token = parse_baidu_token(
            r#"{"error":"invalid_client","error_description":"unknown client id secret-key-xyz"}"#,
        )
        .unwrap_err();
        assert_eq!(bad_token.kind, "auth");
        assert!(!bad_token.message.contains("secret-key-xyz"));
    }

    #[tokio::test]
    async fn baidu_ocr_token_then_recognize_on_loopback() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream1, _) = listener.accept().unwrap();
            let (first1, _, body1) = parse_http_request(&mut stream1);
            assert!(first1.contains("/oauth/2.0/token") || first1.contains("POST"));
            let body1_text = String::from_utf8_lossy(&body1);
            assert!(body1_text.contains("grant_type=client_credentials"));
            assert!(body1_text.contains("client_id=baidu-key"));
            let token_payload = r#"{"access_token":"24.test-token","expires_in":3600}"#;
            let resp1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{token_payload}",
                token_payload.len()
            );
            stream1.write_all(resp1.as_bytes()).unwrap();

            let (mut stream2, _) = listener.accept().unwrap();
            let (first2, _, body2) = parse_http_request(&mut stream2);
            assert!(first2.contains("access_token=24.test-token"));
            let body2_text = String::from_utf8_lossy(&body2);
            assert!(body2_text.contains("image="));
            assert!(body2_text.contains("language_type=CHN_ENG"));
            let payload =
                r#"{"log_id":1,"words_result_num":1,"words_result":[{"words":"百度识别"}]}"#;
            let resp2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                payload.len()
            );
            stream2.write_all(resp2.as_bytes()).unwrap();
        });

        let client = client_for_ocr(&NetworkSnapshot::default(), 5000).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let config = json!({
            "type": "baidu-ocr",
            "apiKey": "baidu-key",
            "secretKey": "baidu-secret",
            "apiType": "accurate-basic",
            "tokenEndpoint": format!("http://127.0.0.1:{}/oauth/2.0/token", addr.port()),
            "recognizeEndpoint": format!("http://127.0.0.1:{}/rest/2.0/ocr/v1/accurate_basic", addr.port())
        });
        let text = recognize_baidu(&client, &config, OCR_PROBE_PNG, "zh-CN", &cancel)
            .await
            .expect("baidu ocr");
        assert_eq!(text, "百度识别");
        server.join().unwrap();
    }
}
