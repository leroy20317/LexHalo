//! History / favorites persistence. No credentials, no screenshots.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager};

const HISTORY_FILE: &str = "history-records.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryFile {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub items: Vec<Value>,
}

fn default_version() -> u32 {
    1
}

impl Default for HistoryFile {
    fn default() -> Self {
        Self {
            version: default_version(),
            items: Vec::new(),
        }
    }
}

fn history_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub fn lock_history_io() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    history_lock()
        .lock()
        .map_err(|_| "历史写入繁忙".to_string())
}

pub fn emit_history_changed(app: &AppHandle) -> Result<(), String> {
    let disk = {
        let _guard = lock_history_io()?;
        let path = history_path(app)?;
        read_file(&path)?
    };
    let _ = app.emit("desktop-history-changed", &disk);
    Ok(())
}

pub fn history_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    history_path(app)
}

fn history_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|error| format!("无法解析配置目录: {error}"))?;
    Ok(dir.join(HISTORY_FILE))
}

pub(crate) fn read_file(path: &Path) -> Result<HistoryFile, String> {
    if !path.exists() {
        return Ok(HistoryFile::default());
    }
    let raw = fs::read(path).map_err(|error| format!("无法读取历史: {error}"))?;
    serde_json::from_slice(&raw).map_err(|error| format!("历史文件损坏: {error}"))
}

pub(crate) fn write_file(path: &Path, file: &HistoryFile) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("无法创建历史目录: {error}"))?;
    }
    let raw =
        serde_json::to_vec_pretty(file).map_err(|error| format!("无法序列化历史: {error}"))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, raw).map_err(|error| format!("无法写入历史: {error}"))?;
    fs::rename(&tmp, path).map_err(|error| format!("无法提交历史: {error}"))
}

fn item_id(item: &Value) -> Option<&str> {
    item.get("id").and_then(Value::as_str)
}

pub(crate) fn is_starred(item: &Value) -> bool {
    item.get("isStarred")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn merge_upsert(disk: &mut HistoryFile, incoming: Vec<Value>) {
    for mut item in incoming {
        strip_unsafe(&mut item);
        if let Some(id) = item_id(&item).map(str::to_string) {
            if let Some(existing) = disk
                .items
                .iter_mut()
                .find(|row| item_id(row) == Some(id.as_str()))
            {
                if is_starred(existing) {
                    item["isStarred"] = Value::Bool(true);
                }
                *existing = item;
                continue;
            }
        }
        disk.items.insert(0, item);
    }
}

pub(crate) fn strip_unsafe(item: &mut Value) {
    if let Some(obj) = item.as_object_mut() {
        for key in [
            "apiKey",
            "authKey",
            "secretKey",
            "secretId",
            "sliceImageUrl",
            "dataUrl",
            "image",
        ] {
            obj.remove(key);
        }
    }
}

pub(crate) fn parse_timestamp_val(val: &Value) -> Option<u64> {
    if let Some(num) = val.as_u64() {
        return Some(if num < 10_000_000_000 {
            num * 1000
        } else {
            num
        });
    }
    if let Some(num) = val.as_i64() {
        if num > 0 {
            let u = num as u64;
            return Some(if u < 10_000_000_000 { u * 1000 } else { u });
        }
    }
    if let Some(s) = val.as_str() {
        let trimmed = s.trim();
        if let Ok(num) = trimmed.parse::<u64>() {
            return Some(if num < 10_000_000_000 {
                num * 1000
            } else {
                num
            });
        }
        #[cfg(feature = "desktop")]
        {
            if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(trimmed) {
                return Some(dt.timestamp_millis().max(0) as u64);
            }
            for fmt in &[
                "%Y-%m-%dT%H:%M:%S%.f%z",
                "%Y-%m-%dT%H:%M:%S%.fZ",
                "%Y-%m-%dT%H:%M:%S%.f",
                "%Y-%m-%dT%H:%M:%S",
                "%Y-%m-%d %H:%M:%S",
                "%Y-%m-%d %H:%M",
            ] {
                if let Ok(dt) = chrono::NaiveDateTime::parse_from_str(trimmed, fmt) {
                    return Some(dt.and_utc().timestamp_millis().max(0) as u64);
                }
            }
        }
    }
    None
}

fn item_timestamp(item: &Value) -> Option<u64> {
    item.get("timestamp")
        .and_then(parse_timestamp_val)
        .or_else(|| item.get("createdAt").and_then(parse_timestamp_val))
}

pub fn prune_ttl_disk(disk: &mut HistoryFile, retention_days: u32) -> bool {
    if retention_days == 0 {
        return false;
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let cutoff_ms = now_ms.saturating_sub((retention_days as u64) * 86_400 * 1000);
    let before_len = disk.items.len();
    disk.items.retain(|row| {
        if is_starred(row) {
            return true;
        }
        if let Some(ts) = item_timestamp(row) {
            ts >= cutoff_ms
        } else {
            true
        }
    });
    disk.items.len() != before_len
}

pub fn read_retention_days_from_settings(app: &AppHandle) -> Option<u32> {
    let dir = app.path().app_config_dir().ok()?;
    let path = dir.join("desktop-settings.json");
    if !path.exists() {
        return None;
    }
    let raw = fs::read(path).ok()?;
    let value: Value = serde_json::from_slice(&raw).ok()?;
    let prefs = value
        .get("historyPrefs")
        .or_else(|| value.get("history_prefs"))?;
    retention_days_from_prefs(prefs)
}

pub fn retention_days_from_prefs(prefs: &Value) -> Option<u32> {
    let days = prefs
        .get("retentionDays")
        .or_else(|| prefs.get("retention_days"))?;
    if let Some(number) = days.as_u64() {
        u32::try_from(number).ok()
    } else if days.as_str() == Some("forever") {
        Some(0)
    } else {
        days.as_str()?.parse().ok()
    }
}

fn prune_history_at_path(path: &Path, days: u32) -> Result<HistoryFile, String> {
    let mut disk = read_file(path)?;
    if prune_ttl_disk(&mut disk, days) {
        disk.version = disk.version.saturating_add(1).max(1);
        write_file(path, &disk)?;
    }
    Ok(disk)
}

pub fn prune_history_on_retention_change(
    app: &AppHandle,
    retention_days: u32,
) -> Result<(), String> {
    if retention_days == 0 {
        return Ok(());
    }
    let _guard = history_lock()
        .lock()
        .map_err(|_| "历史写入繁忙".to_string())?;
    let path = history_path(app)?;
    if !path.exists() {
        return Ok(());
    }
    let disk = prune_history_at_path(&path, retention_days)?;
    let _ = app.emit("desktop-history-changed", &disk);
    Ok(())
}

#[tauri::command]
pub fn load_history_records(app: AppHandle) -> Result<HistoryFile, String> {
    let _guard = history_lock()
        .lock()
        .map_err(|_| "历史读取繁忙".to_string())?;
    let path = history_path(&app)?;
    let days = read_retention_days_from_settings(&app).unwrap_or(0);
    prune_history_at_path(&path, days)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveHistoryRequest {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub items: Vec<Value>,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub retention_days: Option<u32>,
}

#[tauri::command]
pub fn save_history_records(
    app: AppHandle,
    file: SaveHistoryRequest,
) -> Result<HistoryFile, String> {
    let _guard = history_lock()
        .lock()
        .map_err(|_| "历史写入繁忙".to_string())?;
    let path = history_path(&app)?;
    let mut disk = read_file(&path)?;
    let mode = file.mode.as_deref().unwrap_or("replace");
    match mode {
        "upsert" => merge_upsert(&mut disk, file.items),
        "clearUnstarred" => disk.items.retain(is_starred),
        "pruneTtl" => {
            if let Some(days) = file.retention_days {
                prune_ttl_disk(&mut disk, days);
            }
        }
        "setStar" | "toggleStar" => {
            for mut target in file.items {
                strip_unsafe(&mut target);
                if let Some(id) = item_id(&target).map(str::to_string) {
                    if let Some(existing) = disk
                        .items
                        .iter_mut()
                        .find(|row| item_id(row) == Some(id.as_str()))
                    {
                        let was_starred = is_starred(existing);
                        if let Some(obj) = existing.as_object_mut() {
                            let new_star = target
                                .get("isStarred")
                                .and_then(Value::as_bool)
                                .unwrap_or(!was_starred);
                            obj.insert("isStarred".to_string(), Value::Bool(new_star));
                        }
                    } else {
                        if !target.get("isStarred").is_some() {
                            target["isStarred"] = Value::Bool(true);
                        }
                        disk.items.insert(0, target);
                    }
                }
            }
        }
        "deleteItem" => {
            for target in &file.items {
                if let Some(id) = item_id(target) {
                    disk.items.retain(|row| item_id(row) != Some(id));
                }
            }
        }
        _ => {
            if file.version != 0 && file.version != disk.version {
                return Err(format!(
                    "历史版本冲突：磁盘 {}，提交 {}",
                    disk.version, file.version
                ));
            }
            disk.items = file.items;
            for item in &mut disk.items {
                strip_unsafe(item);
            }
        }
    }
    if let Some(days) = file
        .retention_days
        .or_else(|| read_retention_days_from_settings(&app))
    {
        if days > 0 && mode != "clearUnstarred" {
            prune_ttl_disk(&mut disk, days);
        }
    }
    disk.version = disk.version.saturating_add(1).max(1);
    write_file(&path, &disk)?;
    let _ = app.emit("desktop-history-changed", &disk);
    Ok(disk)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn upsert_keeps_star_and_clear_unstarred() {
        let mut disk = HistoryFile {
            version: 1,
            items: vec![
                json!({"id":"a","isStarred":true,"text":"old"}),
                json!({"id":"b","isStarred":false,"text":"gone"}),
            ],
        };
        merge_upsert(
            &mut disk,
            vec![
                json!({"id":"a","isStarred":false,"text":"new"}),
                json!({"id":"c","text":"c"}),
            ],
        );
        let a = disk
            .items
            .iter()
            .find(|row| item_id(row) == Some("a"))
            .unwrap();
        assert_eq!(a["text"], "new");
        assert_eq!(a["isStarred"], true);
        disk.items.retain(is_starred);
        assert_eq!(disk.items.len(), 1);
        assert_eq!(item_id(&disk.items[0]), Some("a"));
    }

    #[test]
    fn strips_secrets_and_images() {
        let mut item = json!({
            "id": "1",
            "sourceText": "hi",
            "apiKey": "sk",
            "sliceImageUrl": "data:image/png;base64,xxx"
        });
        strip_unsafe(&mut item);
        assert!(item.get("apiKey").is_none());
        assert!(item.get("sliceImageUrl").is_none());
        assert_eq!(item["sourceText"], "hi");
    }

    #[test]
    fn ttl_prunes_old_unstarred_but_keeps_starred() {
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let old_ts = now_ms.saturating_sub(40 * 86_400 * 1000);
        let new_ts = now_ms.saturating_sub(2 * 86_400 * 1000);
        let mut disk = HistoryFile {
            version: 1,
            items: vec![
                json!({"id":"starred_old","isStarred":true,"timestamp":old_ts,"text":"keep me"}),
                json!({"id":"unstarred_old","isStarred":false,"timestamp":old_ts,"text":"delete me"}),
                json!({"id":"unstarred_new","isStarred":false,"timestamp":new_ts,"text":"keep me"}),
            ],
        };
        prune_ttl_disk(&mut disk, 30);
        assert_eq!(disk.items.len(), 2);
        let ids: Vec<&str> = disk
            .items
            .iter()
            .map(|item| item_id(item).unwrap())
            .collect();
        assert!(ids.contains(&"starred_old"));
        assert!(ids.contains(&"unstarred_new"));
        assert!(!ids.contains(&"unstarred_old"));
    }

    #[test]
    fn star_persists_when_history_was_disabled() {
        let mut disk = HistoryFile {
            version: 1,
            items: vec![],
        };
        let mut target = json!({"id":"item1","sourceText":"hello","isStarred":true});
        strip_unsafe(&mut target);
        disk.items.insert(0, target);
        assert_eq!(disk.items.len(), 1);
        assert_eq!(disk.items[0]["id"], "item1");
        assert_eq!(disk.items[0]["isStarred"], true);
    }

    #[test]
    fn parses_iso_timestamps_and_prunes_ttl() {
        let mut disk = HistoryFile {
            version: 1,
            items: vec![
                json!({"id":"old_iso","isStarred":false,"timestamp":"2020-01-01T00:00:00Z","text":"ancient"}),
                json!({"id":"old_starred","isStarred":true,"timestamp":"2020-01-01T00:00:00Z","text":"keep me"}),
                json!({"id":"corrupted_time","isStarred":false,"timestamp":"not-a-valid-date","text":"corrupted"}),
            ],
        };
        prune_ttl_disk(&mut disk, 30);
        // "old_iso" should be pruned. "old_starred" must be kept. "corrupted_time" fallback keeps.
        let ids: Vec<&str> = disk
            .items
            .iter()
            .map(|item| item_id(item).unwrap())
            .collect();
        assert!(!ids.contains(&"old_iso"));
        assert!(ids.contains(&"old_starred"));
        assert!(ids.contains(&"corrupted_time"));
    }

    #[test]
    fn ttl_cleanup_is_persisted_and_survives_reload() {
        let dir = std::env::temp_dir().join(format!(
            "lexhalo-history-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("history.json");
        write_file(
            &path,
            &HistoryFile {
                version: 7,
                items: vec![
                    json!({"id":"expired", "timestamp":"2020-01-01T00:00:00Z", "isStarred":false}),
                    json!({"id":"favorite", "timestamp":"2020-01-01T00:00:00Z", "isStarred":true}),
                ],
            },
        )
        .unwrap();
        let pruned = prune_history_at_path(&path, 30).unwrap();
        assert_eq!(pruned.version, 8);
        assert_eq!(pruned.items.len(), 1);
        let restored = read_file(&path).unwrap();
        assert_eq!(restored.items[0]["id"], "favorite");
        assert_eq!(prune_history_at_path(&path, 30).unwrap().version, 8);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ttl_write_failure_is_reported_and_retains_original_file() {
        let dir =
            std::env::temp_dir().join(format!("lexhalo-history-failure-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("history.json");
        write_file(
            &path,
            &HistoryFile {
                version: 3,
                items: vec![json!({"id":"expired", "timestamp":"2020-01-01T00:00:00Z"})],
            },
        )
        .unwrap();
        let before = fs::read(&path).unwrap();
        fs::create_dir(path.with_extension("json.tmp")).unwrap();
        assert!(prune_history_at_path(&path, 30).is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        fs::remove_dir_all(dir).unwrap();
    }
}
