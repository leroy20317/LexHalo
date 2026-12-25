use super::{
    count_items, reject_entry_name, sha256_hex, strip_non_credential_secrets, strip_sensitive,
    MAX_JSON_BYTES, MAX_UNPACKED_BYTES, MAX_ZIP_ENTRIES,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

pub const MANIFEST_VERSION: u32 = 1;
pub const MAX_SCHEMA_VERSION: u32 = 2;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Includes {
    pub providers: bool,
    pub experts: bool,
    pub glossaries: bool,
    pub scene_prefs: bool,
    pub preferences: bool,
    pub history: bool,
    pub favorites: bool,
}

impl Default for Includes {
    fn default() -> Self {
        Self {
            providers: true,
            experts: true,
            glossaries: true,
            scene_prefs: true,
            preferences: true,
            history: false,
            favorites: true,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub providers_count: usize,
    pub experts_count: usize,
    pub glossaries_count: usize,
    pub history_count: usize,
    pub favorites_count: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveFile {
    pub path: String,
    pub sha256: String,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub manifest_version: u32,
    pub app_version: String,
    pub schema_version: u32,
    pub created_at: String,
    pub device_id: String,
    pub includes: Includes,
    pub summary: Summary,
    pub files: Vec<ArchiveFile>,
}

#[derive(Clone, Debug)]
pub struct ExportPayload {
    pub app_version: String,
    pub schema_version: u32,
    pub created_at: String,
    pub settings: Value,
    pub history: Option<Value>,
    pub includes: Includes,
}

#[derive(Clone, Debug)]
pub struct InspectReport {
    pub manifest: Manifest,
    pub settings: Value,
    pub history: Option<Value>,
}

pub fn export_archive(path: &Path, mut payload: ExportPayload) -> Result<Manifest, String> {
    if payload.schema_version > MAX_SCHEMA_VERSION {
        return Err("当前应用 schema 超出备份格式".into());
    }
    strip_non_credential_secrets(&mut payload.settings);
    if let Some(history) = payload.history.as_mut() {
        strip_sensitive(history);
    }

    let settings_bytes = to_pretty_bytes(&payload.settings)?;
    let history_bytes = if payload.includes.history {
        Some(to_pretty_bytes(payload.history.as_ref().unwrap_or(
            &json!({
                "items": []
            }),
        ))?)
    } else {
        None
    };

    let mut files = vec![file_entry("settings.json", &settings_bytes)];
    if let Some(bytes) = history_bytes.as_ref() {
        files.push(file_entry("history.json", bytes));
    }
    // manifest.json is the signed list of data files; it is not hashed against itself.

    let summary = Summary {
        providers_count: count_items(payload.settings.get("providers").unwrap_or(&Value::Null)),
        experts_count: count_items(payload.settings.get("experts").unwrap_or(&Value::Null)),
        glossaries_count: count_items(payload.settings.get("glossaries").unwrap_or(&Value::Null)),
        history_count: history_bytes
            .as_ref()
            .map(|_| {
                payload
                    .history
                    .as_ref()
                    .map(|value| count_items(value.get("items").unwrap_or(value)))
                    .unwrap_or(0)
            })
            .unwrap_or(0),
        favorites_count: payload.history.as_ref().map(count_favorites).unwrap_or(0),
    };

    let mut manifest = Manifest {
        manifest_version: MANIFEST_VERSION,
        app_version: payload.app_version,
        schema_version: payload.schema_version,
        created_at: payload.created_at.clone(),
        device_id: format!("anon-{}", &sha256_hex(payload.created_at.as_bytes())[..12]),
        includes: payload.includes,
        summary,
        files: Vec::new(),
    };
    manifest.files = files;
    let manifest_bytes =
        serde_json::to_vec_pretty(&manifest).map_err(|error| format!("无法序列化清单：{error}"))?;

    write_zip(
        path,
        &manifest_bytes,
        &settings_bytes,
        history_bytes.as_deref(),
    )?;
    Ok(manifest)
}

pub fn inspect_archive(path: &Path) -> Result<InspectReport, String> {
    let file = File::open(path).map_err(|error| format!("无法打开备份：{error}"))?;
    let mut archive = ZipArchive::new(file).map_err(|error| format!("损坏的备份包：{error}"))?;
    if archive.len() > MAX_ZIP_ENTRIES {
        return Err("备份包条目过多".into());
    }

    let mut unpacked = 0_u64;
    let mut manifest_bytes = None;
    let mut settings_bytes = None;
    let mut history_bytes = None;

    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("无法读取备份条目：{error}"))?;
        if entry.is_symlink() {
            return Err("拒绝符号链接".into());
        }
        let name = entry
            .name()
            .map_err(|error| format!("无法读取备份条目名：{error}"))?
            .into_owned();
        if let Some(reason) = reject_entry_name(&name) {
            return Err(reason.into());
        }
        if entry.size() > MAX_JSON_BYTES {
            return Err("单个文件超过 20MB".into());
        }
        unpacked = unpacked.saturating_add(entry.size());
        if unpacked > MAX_UNPACKED_BYTES {
            return Err("解压体积超过 50MB".into());
        }
        let mut bytes = Vec::new();
        entry
            .read_to_end(&mut bytes)
            .map_err(|error| format!("无法读取 {name}：{error}"))?;
        match name.as_str() {
            "manifest.json" => manifest_bytes = Some(bytes),
            "settings.json" => settings_bytes = Some(bytes),
            "history.json" => history_bytes = Some(bytes),
            _ => {}
        }
    }

    let manifest_bytes = manifest_bytes.ok_or_else(|| "缺少 manifest.json".to_string())?;
    let settings_bytes = settings_bytes.ok_or_else(|| "缺少 settings.json".to_string())?;
    let manifest: Manifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|error| format!("清单无法解析：{error}"))?;
    if manifest.manifest_version > MANIFEST_VERSION {
        return Err("备份包来自更新的 LexHalo 版本，请升级应用后恢复".into());
    }
    if manifest.schema_version > MAX_SCHEMA_VERSION {
        return Err("备份包来自更新的 LexHalo 版本，请升级应用后恢复".into());
    }
    verify_file(&manifest, "settings.json", &settings_bytes)?;
    if let Some(bytes) = history_bytes.as_ref() {
        verify_file(&manifest, "history.json", bytes)?;
    } else if manifest.includes.history {
        return Err("清单声明包含历史，但归档缺少 history.json".into());
    }

    let settings: Value = serde_json::from_slice(&settings_bytes)
        .map_err(|error| format!("设置文件无法解析：{error}"))?;
    let history = history_bytes
        .map(|bytes| {
            serde_json::from_slice(&bytes).map_err(|error| format!("历史文件无法解析：{error}"))
        })
        .transpose()?;
    Ok(InspectReport {
        manifest,
        settings,
        history,
    })
}

fn verify_file(manifest: &Manifest, path: &str, bytes: &[u8]) -> Result<(), String> {
    let entry = manifest
        .files
        .iter()
        .find(|item| item.path == path)
        .ok_or_else(|| format!("清单缺少 {path}"))?;
    if entry.size_bytes != bytes.len() as u64 {
        return Err(format!("{path} 大小与清单不一致"));
    }
    if entry.sha256 != sha256_hex(bytes) {
        return Err(format!("{path} 校验失败"));
    }
    Ok(())
}

fn write_zip(
    path: &Path,
    manifest: &[u8],
    settings: &[u8],
    history: Option<&[u8]>,
) -> Result<(), String> {
    let file = File::create(path).map_err(|error| format!("无法创建备份：{error}"))?;
    let mut zip = ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    add_zip_file(&mut zip, "manifest.json", manifest, options)?;
    add_zip_file(&mut zip, "settings.json", settings, options)?;
    if let Some(bytes) = history {
        add_zip_file(&mut zip, "history.json", bytes, options)?;
    }
    zip.finish()
        .map_err(|error| format!("无法完成备份包：{error}"))?;
    Ok(())
}

fn add_zip_file(
    zip: &mut ZipWriter<File>,
    name: &str,
    bytes: &[u8],
    options: SimpleFileOptions,
) -> Result<(), String> {
    zip.start_file(name, options)
        .map_err(|error| format!("无法写入 {name}：{error}"))?;
    zip.write_all(bytes)
        .map_err(|error| format!("无法写入 {name}：{error}"))?;
    Ok(())
}

fn file_entry(path: &str, bytes: &[u8]) -> ArchiveFile {
    ArchiveFile {
        path: path.to_owned(),
        sha256: sha256_hex(bytes),
        size_bytes: bytes.len() as u64,
    }
}

fn to_pretty_bytes(value: &Value) -> Result<Vec<u8>, String> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|error| format!("无法序列化：{error}"))?;
    if bytes.len() as u64 > MAX_JSON_BYTES {
        return Err("单个 JSON 超过 20MB".into());
    }
    Ok(bytes)
}

fn count_favorites(history: &Value) -> usize {
    let items = history
        .get("items")
        .and_then(Value::as_array)
        .or_else(|| history.as_array());
    items
        .map(|rows| {
            rows.iter()
                .filter(|item| {
                    item.get("isStarred")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                })
                .count()
        })
        .unwrap_or(0)
}
