//! Isolated backup archive builder, inspector and restore engine.
//! 本模块仅处理调用方传入的路径，不处理 IPC 通信。

#[cfg(feature = "desktop")]
pub mod commands;
mod manifest;
mod restore;
#[cfg(feature = "desktop")]
pub mod webdav;

pub use manifest::{
    export_archive, inspect_archive, ArchiveFile, ExportPayload, Includes, InspectReport, Manifest,
    Summary, MANIFEST_VERSION, MAX_SCHEMA_VERSION,
};
pub use restore::{
    capture_restore_point, restore_archive, restore_archive_inner, rollback_restore_point,
    RestorePaths, RestoreReport, RestoreSnapshot,
};

use serde_json::Value;
use sha2::{Digest, Sha256};

pub const MAX_ZIP_ENTRIES: usize = 50;
pub const MAX_UNPACKED_BYTES: u64 = 50 * 1024 * 1024;
pub const MAX_JSON_BYTES: u64 = 20 * 1024 * 1024;

const CREDENTIAL_FIELDS: [&str; 5] = ["apiKey", "authKey", "secretKey", "secretId", "headersJson"];
const NOISE_FIELDS: [&str; 4] = ["proxyPassword", "imageDataUrl", "screenshot", "imageBase64"];

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn strip_named(value: &mut Value, fields: &[&str]) {
    match value {
        Value::Object(map) => {
            for field in fields {
                map.remove(*field);
            }
            for child in map.values_mut() {
                strip_named(child, fields);
            }
        }
        Value::Array(items) => {
            for item in items {
                strip_named(item, fields);
            }
        }
        _ => {}
    }
}

/// Drops proxy passwords and screenshots. Service API credentials stay in the archive.
pub fn strip_non_credential_secrets(value: &mut Value) {
    strip_named(value, &NOISE_FIELDS);
}

/// History and other non-config payloads also drop service credentials.
pub fn strip_sensitive(value: &mut Value) {
    let mut fields = Vec::with_capacity(CREDENTIAL_FIELDS.len() + NOISE_FIELDS.len());
    fields.extend_from_slice(&CREDENTIAL_FIELDS);
    fields.extend_from_slice(&NOISE_FIELDS);
    strip_named(value, &fields);
}

pub fn missing_credential_ids(settings: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    collect_missing("provider", settings.get("providers"), &mut ids);
    collect_missing(
        "ocr",
        settings
            .get("ocrConfigs")
            .or_else(|| settings.get("ocr_configs")),
        &mut ids,
    );
    ids.sort();
    ids.dedup();
    ids
}

fn required_secret_fields(kind: &str, item: &Value) -> &'static [&'static str] {
    match (kind, item.get("type").and_then(Value::as_str).unwrap_or("")) {
        (
            "provider",
            "openai" | "openai-responses" | "claude" | "gemini" | "azure-openai" | "qwen-mt"
            | "hunyuan-mt" | "azure-translator" | "google-translate" | "caiyun" | "niutrans",
        ) => &["apiKey"],
        ("provider", "deepl") => &["authKey"],
        ("provider", "baidu" | "youdao") => &["secretKey"],
        ("provider", "tencent-tmt") => &["secretId", "secretKey"],
        ("provider", "aliyun-mt" | "volcengine-translate") => &["apiKey", "secretKey"],
        ("ocr", "tencent-cloud") => &["secretId", "secretKey"],
        ("ocr", "baidu-ocr") => &["apiKey", "secretKey"],
        _ => &[],
    }
}

fn secret_present(item: &Value, field: &str) -> bool {
    item.get(field)
        .and_then(Value::as_str)
        .is_some_and(|value| !value.trim().is_empty())
}

fn collect_missing(kind: &str, value: Option<&Value>, ids: &mut Vec<String>) {
    let Some(Value::Array(items)) = value else {
        return;
    };
    for item in items {
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        let required = required_secret_fields(kind, item);
        if required.is_empty() {
            continue;
        }
        if required.iter().any(|field| !secret_present(item, field)) {
            ids.push(id.to_owned());
        }
    }
}

pub fn count_items(value: &Value) -> usize {
    match value {
        Value::Array(items) => items.len(),
        Value::Object(map) if map.contains_key("items") => map
            .get("items")
            .and_then(Value::as_array)
            .map(Vec::len)
            .unwrap_or(0),
        _ => 0,
    }
}

pub fn reject_entry_name(name: &str) -> Option<&'static str> {
    let normalized = name.replace('\\', "/");
    if normalized.is_empty() {
        return Some("归档条目名为空");
    }
    if normalized.starts_with('/') || normalized.starts_with("./") {
        return Some("拒绝绝对路径或当前目录前缀");
    }
    if normalized.contains("..") {
        return Some("拒绝路径穿越");
    }
    if normalized.contains(':') {
        return Some("拒绝带盘符的路径");
    }
    if !matches!(
        normalized.as_str(),
        "manifest.json" | "settings.json" | "history.json"
    ) {
        return Some("归档只允许 manifest、settings 与可选 history");
    }
    None
}
