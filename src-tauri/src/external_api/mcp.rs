//! 本机 MCP（Model Context Protocol）Streamable HTTP 服务实现（FR-45）。
//!
//! 复用本机回环监听 `127.0.0.1:60830` 的 `/mcp` 路径，默认关闭，独立于脚本接口与浏览器插件开关。
//! 必须校验本机回环 Host/Origin、Bearer 令牌与分钟滑动窗口限流；所有工具仅暴露最小受控能力。

use super::server::{is_allowed_origin, write_response};
use crate::desktop_store::DesktopSettings;
use crate::history_store;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
use tokio::io::AsyncWriteExt;

pub const DEFAULT_MCP_RATE_LIMIT_PER_MINUTE: u32 = 30;
pub const MIN_MCP_RATE_LIMIT_PER_MINUTE: u32 = 5;
pub const MAX_MCP_RATE_LIMIT_PER_MINUTE: u32 = 120;
pub const MAX_MCP_OCR_IMAGE_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_MCP_BODY_BYTES: usize = 15 * 1024 * 1024;
pub const MCP_PROTOCOL_VERSION: &str = "2025-03-26";
const MAX_VOCAB_TEXT_CHARS: usize = 4000;
const DEFAULT_VOCAB_LIMIT: usize = 50;
const MAX_VOCAB_LIMIT: usize = 200;

pub fn clamp_rate_limit(value: u32) -> u32 {
    value.clamp(MIN_MCP_RATE_LIMIT_PER_MINUTE, MAX_MCP_RATE_LIMIT_PER_MINUTE)
}

pub fn read_mcp_enabled(external_api: &Value) -> bool {
    external_api
        .get("mcpEnabled")
        .or_else(|| external_api.get("mcp_enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

pub fn read_mcp_rate_limit(external_api: &Value) -> u32 {
    external_api
        .get("mcpRateLimitPerMinute")
        .or_else(|| external_api.get("mcp_rate_limit_per_minute"))
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .map(clamp_rate_limit)
        .unwrap_or(DEFAULT_MCP_RATE_LIMIT_PER_MINUTE)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub enabled: bool,
    pub listening: bool,
    pub port: u16,
    pub bind: String,
    pub endpoint: String,
    pub token: String,
    pub rate_limit_per_minute: u32,
    pub total_calls: u64,
    pub rejected_calls: u64,
    pub last_call_at: Option<u64>,
}

pub struct McpRuntime {
    rate_limit_per_minute: AtomicU32,
    window: Mutex<VecDeque<Instant>>,
    total_calls: AtomicU64,
    rejected_calls: AtomicU64,
    last_call_epoch_ms: AtomicU64,
}

impl Default for McpRuntime {
    fn default() -> Self {
        Self::new(DEFAULT_MCP_RATE_LIMIT_PER_MINUTE)
    }
}

impl McpRuntime {
    pub fn new(limit_per_minute: u32) -> Self {
        Self {
            rate_limit_per_minute: AtomicU32::new(clamp_rate_limit(limit_per_minute)),
            window: Mutex::new(VecDeque::new()),
            total_calls: AtomicU64::new(0),
            rejected_calls: AtomicU64::new(0),
            last_call_epoch_ms: AtomicU64::new(0),
        }
    }

    pub fn set_rate_limit(&self, limit: u32) -> u32 {
        let clamped = clamp_rate_limit(limit);
        self.rate_limit_per_minute.store(clamped, Ordering::Release);
        clamped
    }

    pub fn rate_limit(&self) -> u32 {
        self.rate_limit_per_minute.load(Ordering::Acquire)
    }

    pub fn stats(&self) -> (u64, u64, Option<u64>) {
        let total = self.total_calls.load(Ordering::Acquire);
        let rejected = self.rejected_calls.load(Ordering::Acquire);
        let last = self.last_call_epoch_ms.load(Ordering::Acquire);
        (total, rejected, if last == 0 { None } else { Some(last) })
    }

    /// 检查并消耗一次 60 秒滑动窗口配额（锁内取时间保证单调有序）。
    pub fn check_and_record_call(&self) -> Result<(), u64> {
        self.check_and_record_call_inner(None)
    }

    #[cfg(test)]
    pub fn check_and_record_call_at(&self, now: Instant) -> Result<(), u64> {
        self.check_and_record_call_inner(Some(now))
    }

    fn check_and_record_call_inner(&self, fixed_now: Option<Instant>) -> Result<(), u64> {
        let limit = self.rate_limit() as usize;
        let window_len = Duration::from_secs(60);
        let mut queue = self.window.lock().unwrap_or_else(|e| e.into_inner());
        let now = fixed_now.unwrap_or_else(Instant::now);
        while let Some(&front) = queue.front() {
            if now.saturating_duration_since(front) >= window_len {
                queue.pop_front();
            } else {
                break;
            }
        }
        if queue.len() >= limit {
            self.rejected_calls.fetch_add(1, Ordering::AcqRel);
            let retry_after = queue
                .front()
                .map(|oldest| {
                    window_len
                        .saturating_sub(now.saturating_duration_since(*oldest))
                        .as_secs()
                        .max(1)
                })
                .unwrap_or(1);
            return Err(retry_after);
        }
        queue.push_back(now);
        self.total_calls.fetch_add(1, Ordering::AcqRel);
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        self.last_call_epoch_ms.store(now_ms, Ordering::Release);
        Ok(())
    }
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn jsonrpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn jsonrpc_err(id: Value, code: i64, message: impl Into<String>, data: Option<Value>) -> Value {
    let mut err = json!({
        "code": code,
        "message": message.into(),
    });
    if let Some(d) = data {
        err["data"] = d;
    }
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": err,
    })
}

fn tool_success(text: String, structured: Value) -> Value {
    json!({
        "content": [{ "type": "text", "text": text }],
        "structuredContent": structured,
        "isError": false,
    })
}

fn tool_error(message: impl Into<String>) -> Value {
    let msg = message.into();
    json!({
        "content": [{ "type": "text", "text": msg }],
        "isError": true,
    })
}

/// 暴露工具清单（最小受控集合）。
pub fn mcp_tool_definitions() -> Value {
    json!([
        {
            "name": "list_services",
            "description": "返回已配置的翻译服务、AI 专家、术语库与 OCR 服务摘要（不包含任何 API 密钥或凭据）。",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "translate_text",
            "description": "使用 LexHalo 已启用的翻译服务翻译文本，可选指定源/目标语言、服务实例、AI 专家与术语库。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "text": { "type": "string", "description": "待翻译文本" },
                    "sourceLang": { "type": "string", "description": "源语言代码，默认 auto" },
                    "targetLang": { "type": "string", "description": "目标语言代码，默认 zh-CN" },
                    "instanceId": { "type": "string", "description": "可选：指定翻译服务实例 ID" },
                    "expertId": { "type": "string", "description": "可选：指定 AI 专家 ID" },
                    "glossaryIds": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "可选：指定术语库 ID 列表"
                    }
                },
                "required": ["text"],
                "additionalProperties": false
            }
        },
        {
            "name": "ocr_image",
            "description": "对 Base64 编码图片（上限 10 MiB）执行本机离线 OCR 识别。仅支持 PNG/JPEG/WebP，禁止本地路径读取与远程截屏。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "imageBase64": { "type": "string", "description": "PNG/JPEG/WebP 图片的 data URL 或纯 Base64 字符串" },
                    "mimeType": {
                        "type": "string",
                        "enum": ["image/png", "image/jpeg", "image/webp"],
                        "description": "当 imageBase64 不含 data URL 前缀时的图片 MIME 类型，默认 image/png"
                    },
                    "langs": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "可选：OCR 识别语言提示列表"
                    }
                },
                "required": ["imageBase64"],
                "additionalProperties": false
            }
        },
        {
            "name": "list_vocab",
            "description": "查询本机已收藏的生词本条目。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "返回条目上限，默认 50" },
                    "query": { "type": "string", "description": "可选：按原文或译文关键字过滤" }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "add_vocab",
            "description": "向本机生词本追加一条已收藏的词条。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sourceText": { "type": "string", "description": "原文" },
                    "targetText": { "type": "string", "description": "译文" },
                    "sourceLang": { "type": "string", "description": "源语言代码，默认 auto" },
                    "targetLang": { "type": "string", "description": "目标语言代码，默认 zh-CN" }
                },
                "required": ["sourceText", "targetText"],
                "additionalProperties": false
            }
        }
    ])
}

/// 严格白名单脱敏：仅导出服务摘要，绝对不输出任何 API Key、Secret、Token 或自定义凭据。
pub fn sanitize_services_summary(settings: &DesktopSettings) -> Value {
    let providers: Vec<Value> = settings
        .providers
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let obj = item.as_object()?;
                    let id = obj.get("id")?.as_str()?;
                    let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
                    let name = obj.get("name").and_then(Value::as_str).unwrap_or(id);
                    let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(false);
                    let model = obj
                        .get("model")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty());
                    let mut out = json!({
                        "id": id,
                        "name": name,
                        "type": kind,
                        "enabled": enabled,
                    });
                    if let Some(m) = model {
                        out["model"] = json!(m);
                    }
                    Some(out)
                })
                .collect()
        })
        .unwrap_or_default();

    let experts: Vec<Value> = settings
        .experts
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let obj = item.as_object()?;
                    let id = obj.get("id")?.as_str()?;
                    let name = obj.get("name").and_then(Value::as_str).unwrap_or(id);
                    Some(json!({ "id": id, "name": name }))
                })
                .collect()
        })
        .unwrap_or_default();

    let glossaries: Vec<Value> = settings
        .glossaries
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let obj = item.as_object()?;
                    let id = obj.get("id")?.as_str()?;
                    let name = obj.get("name").and_then(Value::as_str).unwrap_or(id);
                    let entry_count = obj
                        .get("entries")
                        .and_then(Value::as_array)
                        .map(|e| e.len())
                        .unwrap_or(0);
                    Some(json!({
                        "id": id,
                        "name": name,
                        "entryCount": entry_count,
                    }))
                })
                .collect()
        })
        .unwrap_or_default();

    let ocr_configs: Vec<Value> = settings
        .ocr_configs
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let obj = item.as_object()?;
                    let id = obj.get("id")?.as_str()?;
                    let name = obj.get("name").and_then(Value::as_str).unwrap_or(id);
                    let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
                    let enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(false);
                    Some(json!({
                        "id": id,
                        "name": name,
                        "type": kind,
                        "enabled": enabled,
                    }))
                })
                .collect()
        })
        .unwrap_or_default();

    json!({
        "providers": providers,
        "experts": experts,
        "glossaries": glossaries,
        "ocrConfigs": ocr_configs,
    })
}

/// 校验并规范化 MCP `ocr_image` 输入：拒绝本地路径、非图片 MIME 与超过 10 MiB 的图片。
pub fn validate_and_normalize_ocr_image_args(
    args: &Value,
) -> Result<(String, Vec<String>), String> {
    let obj = args
        .as_object()
        .ok_or_else(|| "ocr_image 参数必须为对象".to_string())?;
    for forbidden in [
        "path",
        "filePath",
        "file_path",
        "url",
        "fileUrl",
        "file_url",
    ] {
        if obj.contains_key(forbidden) {
            return Err("ocr_image 禁止传入本地文件路径或远程 URL，仅支持 Base64 图片数据".into());
        }
    }
    let raw = obj
        .get("imageBase64")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "缺少必需参数 imageBase64".to_string())?;

    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("file://")
        || lower.starts_with("http://")
        || lower.starts_with("https://")
        || raw.starts_with('/')
        || raw.starts_with("~/")
        || raw.starts_with("\\\\")
        || (raw.len() >= 3
            && raw.as_bytes()[0].is_ascii_alphabetic()
            && raw.as_bytes()[1] == b':'
            && (raw.as_bytes()[2] == b'\\' || raw.as_bytes()[2] == b'/'))
    {
        return Err("ocr_image 仅接受 Base64 图片内容，禁止传入文件路径或 URL".into());
    }

    let (mime, b64_payload) = if let Some(rest) = raw.strip_prefix("data:") {
        let (meta, payload) = rest
            .split_once(";base64,")
            .ok_or_else(|| "imageBase64 data URL 格式无效，缺少 ;base64, 分隔符".to_string())?;
        (meta.trim().to_ascii_lowercase(), payload.trim())
    } else {
        let mime = obj
            .get("mimeType")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_else(|| "image/png".to_string());
        (mime, raw)
    };

    if !matches!(mime.as_str(), "image/png" | "image/jpeg" | "image/webp") {
        return Err(format!(
            "不支持的图片格式 {mime}，仅支持 image/png、image/jpeg 或 image/webp"
        ));
    }

    // 预检 Base64 文本长度，避免超大输入耗尽内存后再解码
    let max_b64_len = (MAX_MCP_OCR_IMAGE_BYTES / 3 + 2) * 4 + 1024;
    if b64_payload.len() > max_b64_len {
        return Err("图片超过 10 MiB 大小上限".into());
    }

    let cleaned: String = b64_payload
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(cleaned.as_bytes())
        .map_err(|e| format!("Base64 图片解码失败：{e}"))?;
    if decoded.is_empty() {
        return Err("图片数据为空".into());
    }
    if decoded.len() > MAX_MCP_OCR_IMAGE_BYTES {
        return Err(format!(
            "图片解码后大小为 {} 字节，超过 10 MiB 上限",
            decoded.len()
        ));
    }

    let magic_ok = match mime.as_str() {
        "image/png" => decoded.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => {
            decoded.len() >= 3 && decoded[0] == 0xFF && decoded[1] == 0xD8 && decoded[2] == 0xFF
        }
        "image/webp" => {
            decoded.len() >= 12 && &decoded[0..4] == b"RIFF" && &decoded[8..12] == b"WEBP"
        }
        _ => false,
    };
    if !magic_ok {
        return Err(format!("图片内容魔数与声明格式 {mime} 不匹配，已拒绝识别"));
    }

    let langs = obj
        .get("langs")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
                .take(8)
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let normalized_data_url = format!("data:{mime};base64,{cleaned}");
    Ok((normalized_data_url, langs))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpVocabEntry {
    pub id: String,
    pub source_text: String,
    pub target_text: String,
    pub source_lang: String,
    pub target_lang: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<u64>,
}

pub fn list_vocab_from_path(
    path: &Path,
    limit: usize,
    query: Option<&str>,
) -> Result<Vec<McpVocabEntry>, String> {
    let _guard = history_store::lock_history_io()?;
    let file = history_store::read_file(path)?;
    let needle = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_lowercase());
    let capped = limit.clamp(1, MAX_VOCAB_LIMIT);

    let mut items = Vec::new();
    for row in &file.items {
        if !history_store::is_starred(row) {
            continue;
        }
        let source_text = row
            .get("sourceText")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let target_text = row
            .get("targetText")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if source_text.is_empty() && target_text.is_empty() {
            continue;
        }
        if let Some(ref q) = needle {
            if !source_text.to_lowercase().contains(q) && !target_text.to_lowercase().contains(q) {
                continue;
            }
        }
        let id = row
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let source_lang = row
            .get("sourceLang")
            .and_then(Value::as_str)
            .unwrap_or("auto")
            .to_string();
        let target_lang = row
            .get("targetLang")
            .and_then(Value::as_str)
            .unwrap_or("zh-CN")
            .to_string();
        let timestamp = row
            .get("timestamp")
            .and_then(history_store::parse_timestamp_val)
            .or_else(|| {
                row.get("createdAt")
                    .and_then(history_store::parse_timestamp_val)
            });
        items.push(McpVocabEntry {
            id,
            source_text,
            target_text,
            source_lang,
            target_lang,
            timestamp,
        });
        if items.len() >= capped {
            break;
        }
    }
    Ok(items)
}

pub fn add_vocab_to_path(
    path: &Path,
    source_text: &str,
    target_text: &str,
    source_lang: &str,
    target_lang: &str,
) -> Result<McpVocabEntry, String> {
    let source = source_text.trim();
    let target = target_text.trim();
    if source.is_empty() {
        return Err("sourceText 不能为空".into());
    }
    if target.is_empty() {
        return Err("targetText 不能为空".into());
    }
    if source.chars().count() > MAX_VOCAB_TEXT_CHARS
        || target.chars().count() > MAX_VOCAB_TEXT_CHARS
    {
        return Err(format!(
            "词条文本超出长度限制（上限 {MAX_VOCAB_TEXT_CHARS} 字符）"
        ));
    }

    let now_dt = chrono::Utc::now();
    let now_ms = now_dt.timestamp_millis().max(0) as u64;
    let timestamp_iso = now_dt.to_rfc3339();
    let id = format!("mcp-vocab-{now_ms}-{}", super::next_task_id());
    let src_lang = if source_lang.trim().is_empty() {
        "auto"
    } else {
        source_lang.trim()
    };
    let dst_lang = if target_lang.trim().is_empty() {
        "zh-CN"
    } else {
        target_lang.trim()
    };

    let mut record = json!({
        "id": id,
        "sourceText": source,
        "targetText": target,
        "sourceLang": src_lang,
        "targetLang": dst_lang,
        "timestamp": timestamp_iso,
        "isStarred": true,
        "provider": "MCP",
    });
    history_store::strip_unsafe(&mut record);

    {
        let _guard = history_store::lock_history_io()?;
        let mut disk = history_store::read_file(path)?;
        disk.items.insert(0, record);
        disk.version = disk.version.saturating_add(1).max(1);
        history_store::write_file(path, &disk)?;
    }

    Ok(McpVocabEntry {
        id,
        source_text: source.to_string(),
        target_text: target.to_string(),
        source_lang: src_lang.to_string(),
        target_lang: dst_lang.to_string(),
        timestamp: Some(now_ms),
    })
}

async fn execute_tool_call(
    app: Option<&AppHandle>,
    name: &str,
    arguments: &Value,
) -> Result<Value, String> {
    match name {
        "list_services" => {
            let settings = match app {
                Some(handle) => crate::desktop_store::load_settings_hydrated(handle)?,
                None => {
                    let path = crate::desktop_store::resolve_settings_path(None)?;
                    crate::desktop_store::load_settings_hydrated_from_path(&path)?
                }
            };
            let summary = sanitize_services_summary(&settings);
            let text = serde_json::to_string_pretty(&summary).unwrap_or_else(|_| "{}".into());
            Ok(tool_success(text, summary))
        }
        "translate_text" => {
            let obj = arguments
                .as_object()
                .ok_or_else(|| "translate_text 参数必须为对象".to_string())?;
            let text = obj
                .get("text")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "缺少必需参数 text".to_string())?
                .to_string();
            let source_lang = obj
                .get("sourceLang")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("auto")
                .to_string();
            let target_lang = obj
                .get("targetLang")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("zh-CN")
                .to_string();
            let instance_id = obj
                .get("instanceId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let expert_id = obj
                .get("expertId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let glossary_ids = obj
                .get("glossaryIds")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();

            let req = crate::translate::DirectTranslateRequest {
                texts: vec![text],
                source_lang: source_lang.clone(),
                target_lang: target_lang.clone(),
                instance_id,
                expert_id,
                glossary_ids,
            };
            let translated_list = tokio::time::timeout(
                Duration::from_secs(60),
                crate::translate::translate_texts_direct(app, req),
            )
            .await
            .map_err(|_| "翻译请求超时（超过 60 秒）".to_string())??;
            let translated = translated_list.into_iter().next().unwrap_or_default();
            Ok(tool_success(
                translated.clone(),
                json!({
                    "translatedText": translated,
                    "sourceLang": source_lang,
                    "targetLang": target_lang,
                }),
            ))
        }
        "ocr_image" => {
            let (data_url, langs) = validate_and_normalize_ocr_image_args(arguments)?;
            let cancel = Arc::new(AtomicBool::new(false));
            let cancel_for_task = cancel.clone();
            let join = tokio::task::spawn_blocking(move || {
                crate::capture::ocr::recognize_data_url_with_layout(
                    &data_url,
                    &langs,
                    cancel_for_task,
                )
            });
            let ocr_result = match tokio::time::timeout(Duration::from_secs(30), join).await {
                Ok(Ok(res)) => res?,
                Ok(Err(join_err)) => return Err(format!("本机 OCR 任务异常终止：{join_err}")),
                Err(_) => {
                    cancel.store(true, Ordering::SeqCst);
                    return Err("本机 OCR 识别超时（超过 30 秒）".into());
                }
            };
            if !ocr_result.ok {
                return Err(ocr_result
                    .error
                    .unwrap_or_else(|| "本机 OCR 识别失败".to_string()));
            }
            Ok(tool_success(
                ocr_result.text.clone(),
                json!({
                    "text": ocr_result.text,
                    "paragraphs": ocr_result.paragraphs,
                    "imageWidth": ocr_result.image_width,
                    "imageHeight": ocr_result.image_height,
                }),
            ))
        }
        "list_vocab" => {
            let handle = app.ok_or_else(|| "桌面运行时不可用，无法读取生词本".to_string())?;
            let path = history_store::history_file_path(handle)?;
            let limit = arguments
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| usize::try_from(n).unwrap_or(MAX_VOCAB_LIMIT))
                .unwrap_or(DEFAULT_VOCAB_LIMIT);
            let query = arguments.get("query").and_then(Value::as_str);
            let items = list_vocab_from_path(&path, limit, query)?;
            let structured = json!({ "items": items, "count": items.len() });
            let text = serde_json::to_string_pretty(&structured).unwrap_or_else(|_| "{}".into());
            Ok(tool_success(text, structured))
        }
        "add_vocab" => {
            let handle = app.ok_or_else(|| "桌面运行时不可用，无法写入生词本".to_string())?;
            let path = history_store::history_file_path(handle)?;
            let obj = arguments
                .as_object()
                .ok_or_else(|| "add_vocab 参数必须为对象".to_string())?;
            let source_text = obj
                .get("sourceText")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let target_text = obj
                .get("targetText")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let source_lang = obj
                .get("sourceLang")
                .and_then(Value::as_str)
                .unwrap_or("auto");
            let target_lang = obj
                .get("targetLang")
                .and_then(Value::as_str)
                .unwrap_or("zh-CN");
            let entry =
                add_vocab_to_path(&path, source_text, target_text, source_lang, target_lang)?;
            let _ = history_store::emit_history_changed(handle);
            let structured = serde_json::to_value(&entry).unwrap_or(json!({}));
            let text = format!("已收藏词条：{} -> {}", entry.source_text, entry.target_text);
            Ok(tool_success(text, structured))
        }
        other => Err(format!("未知工具：{other}")),
    }
}

pub async fn handle_mcp_http<W: AsyncWriteExt + Unpin>(
    app: Option<&AppHandle>,
    mcp_enabled: bool,
    token: &str,
    runtime: &McpRuntime,
    method: &str,
    headers: &HashMap<String, String>,
    body: &str,
    stream: &mut W,
) -> Result<(), String> {
    if !mcp_enabled {
        return write_response(
            stream,
            403,
            json!({"error": {"code": "mcp_disabled", "message": "本机 MCP 服务未开启"}}),
        )
        .await;
    }

    let origin_header = headers.get("origin").map(String::as_str);
    if origin_header
        .map(|o| o.trim().eq_ignore_ascii_case("null"))
        .unwrap_or(false)
        || !is_allowed_origin(origin_header)
    {
        return write_response(
            stream,
            403,
            json!({"error": {"code": "forbidden_origin", "message": "非法请求来源"}}),
        )
        .await;
    }

    let expected = format!("Bearer {token}");
    let provided = headers
        .get("authorization")
        .map(String::as_str)
        .unwrap_or("");
    if token.is_empty() || !ct_eq(provided.as_bytes(), expected.as_bytes()) {
        return write_response(
            stream,
            401,
            json!({"error": {"code": "unauthorized", "message": "缺少或无效的 Bearer 访问令牌"}}),
        )
        .await;
    }

    if method != "POST" {
        return write_response(
            stream,
            405,
            json!({"error": {"code": "method_not_allowed", "message": "MCP 端点仅支持 POST 请求"}}),
        )
        .await;
    }

    let parsed: Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(err) => {
            return write_response(
                stream,
                400,
                jsonrpc_err(Value::Null, -32700, format!("JSON 解析失败：{err}"), None),
            )
            .await;
        }
    };

    let Some(req) = parsed.as_object() else {
        return write_response(
            stream,
            400,
            jsonrpc_err(Value::Null, -32600, "请求体必须是 JSON-RPC 2.0 对象", None),
        )
        .await;
    };

    let id = req.get("id").cloned();
    if req.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return write_response(
            stream,
            400,
            jsonrpc_err(
                id.unwrap_or(Value::Null),
                -32600,
                "缺少 jsonrpc: \"2.0\"",
                None,
            ),
        )
        .await;
    }

    let Some(rpc_method) = req.get("method").and_then(Value::as_str) else {
        return write_response(
            stream,
            400,
            jsonrpc_err(id.unwrap_or(Value::Null), -32600, "缺少 method 字段", None),
        )
        .await;
    };

    // 通知类消息不要求返回 JSON-RPC 实体
    if id.is_none() || rpc_method.starts_with("notifications/") {
        return write_response(stream, 202, json!({"ok": true})).await;
    }

    let req_id = id.unwrap_or(Value::Null);
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

    match rpc_method {
        "initialize" => {
            let result = json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {
                    "tools": { "listChanged": false }
                },
                "serverInfo": {
                    "name": "lexhalo",
                    "version": env!("LEXHALO_VERSION")
                }
            });
            write_response(stream, 200, jsonrpc_ok(req_id, result)).await
        }
        "ping" => write_response(stream, 200, jsonrpc_ok(req_id, json!({}))).await,
        "tools/list" => {
            write_response(
                stream,
                200,
                jsonrpc_ok(req_id, json!({ "tools": mcp_tool_definitions() })),
            )
            .await
        }
        "tools/call" => {
            if let Err(retry_after) = runtime.check_and_record_call() {
                return write_response(
                    stream,
                    429,
                    jsonrpc_err(
                        req_id,
                        -32029,
                        format!("MCP 调用频率已达上限，请在 {retry_after} 秒后重试"),
                        Some(json!({ "retryAfterSeconds": retry_after })),
                    ),
                )
                .await;
            }
            let Some(tool_name) = params.get("name").and_then(Value::as_str) else {
                return write_response(
                    stream,
                    200,
                    jsonrpc_err(req_id, -32602, "tools/call 缺少工具名称 name", None),
                )
                .await;
            };
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match execute_tool_call(app, tool_name, &arguments).await {
                Ok(res) => write_response(stream, 200, jsonrpc_ok(req_id, res)).await,
                Err(msg) => {
                    if msg.starts_with("未知工具：") {
                        write_response(stream, 200, jsonrpc_err(req_id, -32602, msg, None)).await
                    } else {
                        write_response(stream, 200, jsonrpc_ok(req_id, tool_error(msg))).await
                    }
                }
            }
        }
        other => {
            write_response(
                stream,
                200,
                jsonrpc_err(req_id, -32601, format!("不支持的 MCP 方法：{other}"), None),
            )
            .await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop_store::DesktopSettings;

    fn sample_settings_with_secrets() -> DesktopSettings {
        let mut settings = DesktopSettings::default();
        settings.providers = json!([
            {
                "id": "openai-1",
                "name": "OpenAI 主力",
                "type": "openai",
                "enabled": true,
                "model": "gpt-4o-mini",
                "apiKey": "sk-super-secret-value-12345",
                "secretKey": "hidden-secret"
            },
            {
                "id": "deepl-1",
                "name": "DeepL",
                "type": "deepl",
                "enabled": false,
                "authKey": "deepl-secret-xyz"
            }
        ]);
        settings.experts = json!([
            { "id": "exp-1", "name": "学术论文润色", "prompt": "secret prompt" }
        ]);
        settings.glossaries = json!([
            { "id": "glo-1", "name": "专业术语", "entries": [{"source": "LLM", "target": "大语言模型"}] }
        ]);
        settings.ocr_configs = json!([
            { "id": "local-ocr", "name": "本机离线 OCR", "type": "local-native", "enabled": true },
            { "id": "cloud-ocr", "name": "云端 OCR", "type": "baidu", "enabled": false, "apiKey": "ocr-secret" }
        ]);
        settings
    }

    #[test]
    fn sanitize_services_never_leaks_api_keys_or_secrets() {
        let settings = sample_settings_with_secrets();
        let summary = sanitize_services_summary(&settings);
        let dumped = serde_json::to_string(&summary).unwrap();
        assert!(!dumped.contains("sk-super-secret-value-12345"));
        assert!(!dumped.contains("hidden-secret"));
        assert!(!dumped.contains("deepl-secret-xyz"));
        assert!(!dumped.contains("ocr-secret"));
        assert!(!dumped.contains("apiKey"));
        assert!(!dumped.contains("authKey"));
        assert_eq!(summary["providers"][0]["id"], "openai-1");
        assert_eq!(summary["providers"][0]["model"], "gpt-4o-mini");
        assert_eq!(summary["glossaries"][0]["entryCount"], 1);
        assert_eq!(summary["ocrConfigs"][0]["id"], "local-ocr");
    }

    #[test]
    fn ocr_image_validator_rejects_paths_svg_and_oversized_payloads() {
        assert!(validate_and_normalize_ocr_image_args(&json!({
            "path": "/etc/passwd",
            "imageBase64": "aGVsbG8="
        }))
        .is_err());

        assert!(validate_and_normalize_ocr_image_args(&json!({
            "imageBase64": "/Users/someone/secret.png"
        }))
        .is_err());

        assert!(validate_and_normalize_ocr_image_args(&json!({
            "imageBase64": "file:///tmp/test.png"
        }))
        .is_err());

        assert!(validate_and_normalize_ocr_image_args(&json!({
            "imageBase64": "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="
        }))
        .is_err());

        // 伪造 PNG MIME 发送 SVG 字节应被魔数检查拒绝
        let fake_png_b64 = base64::engine::general_purpose::STANDARD.encode(b"<svg></svg>");
        assert!(validate_and_normalize_ocr_image_args(&json!({
            "imageBase64": fake_png_b64,
            "mimeType": "image/png"
        }))
        .is_err());

        let valid_b64 = base64::engine::general_purpose::STANDARD
            .encode(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR");
        let (url, langs) = validate_and_normalize_ocr_image_args(&json!({
            "imageBase64": valid_b64,
            "mimeType": "image/png",
            "langs": ["en", "zh-Hans"]
        }))
        .expect("valid base64 png");
        assert!(url.starts_with("data:image/png;base64,"));
        assert_eq!(langs, vec!["en", "zh-Hans"]);

        // 超过 10 MiB 拒绝
        let huge_b64 = "A".repeat((MAX_MCP_OCR_IMAGE_BYTES / 3 + 2000) * 4);
        assert!(validate_and_normalize_ocr_image_args(&json!({
            "imageBase64": huge_b64,
            "mimeType": "image/png"
        }))
        .is_err());
    }

    #[test]
    fn rate_limiter_enforces_sliding_window_and_recovers_after_60s() {
        let runtime = McpRuntime::new(5);
        assert_eq!(runtime.rate_limit(), 5);
        let t0 = Instant::now();
        for i in 0..5 {
            assert!(runtime
                .check_and_record_call_at(t0 + Duration::from_secs(i))
                .is_ok());
        }
        // 第 6 次触发限流
        let err = runtime.check_and_record_call_at(t0 + Duration::from_secs(10));
        assert!(err.is_err());
        let (total, rejected, last) = runtime.stats();
        assert_eq!(total, 5);
        assert_eq!(rejected, 1);
        assert!(last.is_some());

        // 61 秒后窗口释放，恢复放行
        assert!(runtime
            .check_and_record_call_at(t0 + Duration::from_secs(61))
            .is_ok());
    }

    #[test]
    fn vocab_list_and_add_roundtrip_under_history_lock() {
        let dir = std::env::temp_dir().join(format!(
            "lexhalo-mcp-vocab-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("history-records.json");

        let added = add_vocab_to_path(&path, "ephemeral", "短暂的", "en", "zh-CN").unwrap();
        assert_eq!(added.source_text, "ephemeral");
        assert_eq!(added.target_text, "短暂的");

        let all = list_vocab_from_path(&path, 50, None).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].source_text, "ephemeral");

        let filtered = list_vocab_from_path(&path, 50, Some("短暂")).unwrap();
        assert_eq!(filtered.len(), 1);

        let empty = list_vocab_from_path(&path, 50, Some("nomatch")).unwrap();
        assert!(empty.is_empty());

        let _ = std::fs::remove_dir_all(dir);
    }

    async fn run_mcp_http_once(
        enabled: bool,
        token: &str,
        runtime: &McpRuntime,
        method: &str,
        headers: HashMap<String, String>,
        body: &str,
    ) -> (u16, Value) {
        let mut buf: Vec<u8> = Vec::new();
        handle_mcp_http(
            None, enabled, token, runtime, method, &headers, body, &mut buf,
        )
        .await
        .unwrap();
        let raw = String::from_utf8(buf).unwrap();
        let (head, resp_body) = raw.split_once("\r\n\r\n").unwrap();
        let status = head
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse::<u16>()
            .unwrap();
        let json_val: Value = serde_json::from_str(resp_body).unwrap_or(Value::Null);
        (status, json_val)
    }

    #[tokio::test]
    async fn mcp_http_enforces_disabled_origin_token_and_rate_limit() {
        let runtime = McpRuntime::new(5);
        let token = "secret-mcp-token-0123456789abcdef";

        // 1. 关闭状态拒绝
        let mut h = HashMap::new();
        h.insert("authorization".into(), format!("Bearer {token}"));
        let (status, _) = run_mcp_http_once(
            false,
            token,
            &runtime,
            "POST",
            h.clone(),
            r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        )
        .await;
        assert_eq!(status, 403);

        // 2. 非法 Origin 与 Origin: null 均拒绝
        let mut bad_origin = h.clone();
        bad_origin.insert("origin".into(), "https://evil.example".into());
        let (status, _) = run_mcp_http_once(
            true,
            token,
            &runtime,
            "POST",
            bad_origin,
            r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        )
        .await;
        assert_eq!(status, 403);

        let mut null_origin = h.clone();
        null_origin.insert("origin".into(), "null".into());
        let (status, _) = run_mcp_http_once(
            true,
            token,
            &runtime,
            "POST",
            null_origin,
            r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        )
        .await;
        assert_eq!(status, 403);

        // 3. 错误令牌拒绝
        let mut bad_auth = HashMap::new();
        bad_auth.insert("authorization".into(), "Bearer wrong-token".into());
        let (status, _) = run_mcp_http_once(
            true,
            token,
            &runtime,
            "POST",
            bad_auth,
            r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        )
        .await;
        assert_eq!(status, 401);

        // 4. 正常 initialize 与 tools/list
        let (status, init_resp) = run_mcp_http_once(
            true,
            token,
            &runtime,
            "POST",
            h.clone(),
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(init_resp["result"]["serverInfo"]["name"], "lexhalo");

        let (status, list_resp) = run_mcp_http_once(
            true,
            token,
            &runtime,
            "POST",
            h.clone(),
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#,
        )
        .await;
        assert_eq!(status, 200);
        let tools = list_resp["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 5);

        // 5. 连续 5 次 tools/call 后第 6 次返回 429 限流
        for i in 0..5 {
            let (status, _) = run_mcp_http_once(
                true,
                token,
                &runtime,
                "POST",
                h.clone(),
                &format!(
                    r#"{{"jsonrpc":"2.0","id":{},"method":"tools/call","params":{{"name":"ocr_image","arguments":{{"path":"/etc/passwd"}}}}}}"#,
                    10 + i
                ),
            )
            .await;
            assert_eq!(status, 200);
        }
        let (status, limited) = run_mcp_http_once(
            true,
            token,
            &runtime,
            "POST",
            h,
            r#"{"jsonrpc":"2.0","id":99,"method":"tools/call","params":{"name":"list_services","arguments":{}}}"#,
        )
        .await;
        assert_eq!(status, 429);
        assert_eq!(limited["error"]["code"], -32029);
    }
}
