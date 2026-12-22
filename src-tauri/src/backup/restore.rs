use super::manifest::{inspect_archive, InspectReport, MAX_SCHEMA_VERSION};
use super::{missing_credential_ids, strip_non_credential_secrets, strip_sensitive};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug)]
pub struct RestorePaths {
    pub settings_path: PathBuf,
    pub history_path: Option<PathBuf>,
}

#[derive(Clone, Debug)]
pub struct RestoreSnapshot {
    pub settings: Option<Vec<u8>>,
    pub history: Option<Vec<u8>>,
    pub paths: RestorePaths,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreReport {
    pub missing_credential_ids: Vec<String>,
    pub restored_history: bool,
}

pub fn capture_restore_point(paths: &RestorePaths) -> Result<RestoreSnapshot, String> {
    Ok(RestoreSnapshot {
        settings: read_optional(&paths.settings_path)?,
        history: paths
            .history_path
            .as_ref()
            .map(|path| read_optional(path))
            .transpose()?
            .flatten(),
        paths: paths.clone(),
    })
}

pub fn rollback_restore_point(point: &RestoreSnapshot) -> Result<(), String> {
    write_or_remove(&point.paths.settings_path, point.settings.as_deref())?;
    if let Some(path) = point.paths.history_path.as_ref() {
        write_or_remove(path, point.history.as_deref())?;
    }
    Ok(())
}

pub fn restore_archive(archive: &Path, paths: &RestorePaths) -> Result<RestoreReport, String> {
    restore_archive_inner(archive, paths, false)
}

/// `fail_after_write` is for controlled rollback tests; production callers use [`restore_archive`].
pub fn restore_archive_inner(
    archive: &Path,
    paths: &RestorePaths,
    fail_after_write: bool,
) -> Result<RestoreReport, String> {
    let InspectReport {
        manifest,
        mut settings,
        history,
    } = inspect_archive(archive)?;
    strip_non_credential_secrets(&mut settings);
    let mut history = history;
    if let Some(value) = history.as_mut() {
        strip_sensitive(value);
    }

    validate_settings_structure(&settings)?;
    if manifest.includes.history {
        if paths.history_path.is_none() {
            return Err("恢复历史需要目标历史文件路径".into());
        }
        let Some(history_val) = history.as_ref() else {
            return Err("清单声明包含历史，但缺少历史数据".into());
        };
        validate_history_structure(history_val)?;
    }

    let point = capture_restore_point(paths)?;
    let write_result = (|| {
        atomic_write(&paths.settings_path, &to_bytes(&settings)?)?;
        let restored_history = if manifest.includes.history {
            let history_path = paths
                .history_path
                .as_ref()
                .ok_or_else(|| "恢复历史需要目标历史文件路径".to_string())?;
            let history_val = history
                .as_ref()
                .ok_or_else(|| "缺少待恢复的历史数据".to_string())?;
            let bytes = to_bytes(history_val)?;
            atomic_write(history_path, &bytes)?;
            let written_history =
                fs::read(history_path).map_err(|error| format!("回读历史失败：{error}"))?;
            let parsed_history: Value = serde_json::from_slice(&written_history)
                .map_err(|error| format!("回读历史无法解析：{error}"))?;
            validate_history_structure(&parsed_history)?;
            true
        } else {
            false
        };
        if fail_after_write {
            return Err("写入后校验失败".into());
        }
        let written =
            fs::read(&paths.settings_path).map_err(|error| format!("回读失败：{error}"))?;
        let parsed: Value =
            serde_json::from_slice(&written).map_err(|error| format!("回读无法解析：{error}"))?;
        validate_settings_structure(&parsed)?;
        #[cfg(feature = "desktop")]
        {
            crate::desktop_store::rotate_revision_generation();
        }
        Ok(RestoreReport {
            missing_credential_ids: missing_credential_ids(&settings),
            restored_history,
        })
    })();

    match write_result {
        Ok(report) => Ok(report),
        Err(error) => {
            rollback_restore_point(&point)?;
            Err(error)
        }
    }
}

pub fn validate_settings_structure(settings: &Value) -> Result<(), String> {
    let Some(obj) = settings.as_object() else {
        return Err("设置数据格式错误：必须为 JSON 对象".into());
    };
    let Some(version) = obj.get("version") else {
        return Err("设置数据缺少 version 字段".into());
    };
    let Some(version_num) = version.as_u64() else {
        return Err("设置数据的 version 字段必须为正整数".into());
    };
    if version_num < 1 || version_num > (MAX_SCHEMA_VERSION as u64) {
        return Err(format!(
            "设置数据的 version 字段超出支持范围（必须在 1..={MAX_SCHEMA_VERSION} 之间）"
        ));
    }
    for field in ["providers", "ocrConfigs", "experts", "glossaries"] {
        if let Some(val) = obj.get(field) {
            if !val.is_array() {
                return Err(format!("设置数据的 {field} 字段必须为数组"));
            }
        }
    }
    if let Some(cache) = obj.get("cache") {
        let Some(cache_obj) = cache.as_object() else {
            return Err("设置数据的 cache 字段必须为对象".into());
        };
        if !matches!(cache_obj.get("enabled"), Some(Value::Bool(_))) {
            return Err("设置数据的 cache.enabled 字段必须为布尔值".into());
        }
        let Some(max_entries) = cache_obj.get("maxEntries").and_then(Value::as_u64) else {
            return Err("设置数据的 cache.maxEntries 字段必须为正整数".into());
        };
        if max_entries == 0 {
            return Err("设置数据的 cache.maxEntries 字段必须大于 0".into());
        }
        let Some(ttl_hours) = cache_obj.get("ttlHours").and_then(Value::as_u64) else {
            return Err("设置数据的 cache.ttlHours 字段必须为正整数".into());
        };
        if ttl_hours == 0 {
            return Err("设置数据的 cache.ttlHours 字段必须大于 0".into());
        }
    }
    Ok(())
}

pub fn validate_history_structure(history: &Value) -> Result<(), String> {
    let Some(obj) = history.as_object() else {
        return Err("历史数据格式错误：必须为 JSON 对象".into());
    };
    let Some(items) = obj.get("items") else {
        return Err("历史数据缺少 items 字段".into());
    };
    if !items.is_array() {
        return Err("历史数据的 items 字段必须为数组".into());
    }
    if let Some(version) = obj.get("version") {
        let Some(version_num) = version.as_u64() else {
            return Err("历史数据的 version 字段必须为正整数".into());
        };
        if version_num < 1 || version_num > (u32::MAX as u64) {
            return Err("历史数据的 version 字段必须为正整数".into());
        }
    }
    Ok(())
}

fn to_bytes(value: &Value) -> Result<Vec<u8>, String> {
    serde_json::to_vec_pretty(value).map_err(|error| format!("无法序列化恢复数据：{error}"))
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("无法创建目录：{error}"))?;
    }
    let temp = path.with_extension(format!(
        "restore-tmp-{}-{}",
        std::process::id(),
        sha_tail(bytes)
    ));
    use std::io::Write;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temp)
        .map_err(|error| format!("无法写入临时文件：{error}"))?;
    if let Err(error) = file.write_all(bytes) {
        drop(file);
        let _ = fs::remove_file(&temp);
        return Err(format!("无法写入临时文件：{error}"));
    }
    drop(file);
    fs::rename(&temp, path).map_err(|error| {
        let _ = fs::remove_file(&temp);
        format!("无法提交恢复文件：{error}")
    })?;
    Ok(())
}

fn sha_tail(bytes: &[u8]) -> String {
    let digest = super::sha256_hex(bytes);
    digest[digest.len().saturating_sub(8)..].to_owned()
}

fn read_optional(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("无法读取恢复点：{error}")),
    }
}

fn write_or_remove(path: &Path, bytes: Option<&[u8]>) -> Result<(), String> {
    match bytes {
        Some(bytes) => atomic_write(path, bytes),
        None => match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("无法回滚删除：{error}")),
        },
    }
}
