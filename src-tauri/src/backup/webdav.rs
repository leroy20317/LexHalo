use super::{
    count_items, export_archive, inspect_archive, missing_credential_ids, restore_archive,
    sha256_hex, strip_non_credential_secrets, Manifest, RestorePaths, Summary, MANIFEST_VERSION,
    MAX_SCHEMA_VERSION,
};
use crate::backup::commands::{export_payload_for, BackupInspectResult};
use crate::desktop_store::{
    desktop_settings_changed_notification, load_settings_hydrated, lock_settings_io,
    save_desktop_settings_inner, settings_file_path,
};
use crate::history_store::{emit_history_changed, history_file_path, lock_history_io};
use crate::net::{build_client, network_from_value};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::OpenOptions;
use std::io::Write;
use std::time::SystemTime;
use tauri::{AppHandle, Emitter};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum WebDavConflict {
    None,
    RemoteOnly,
    LocalNewer,
    RemoteNewer,
    BothChanged,
    Incompatible,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavInspectResult {
    pub ok: bool,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote: Option<BackupInspectResult>,
    pub conflict: WebDavConflict,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_etag: Option<String>,
    pub conditional_write: bool,
}

pub const NO_ETAG_CAPABILITY_MESSAGE: &str =
    "云端未提供有效的强 ETag，无法安全覆盖已有备份。请使用支持强 ETag 的 WebDAV，或先下载到本地后再处理。";

pub fn strong_etag(value: &str) -> Option<&str> {
    // If-Match requires strong comparison. Only HTTP optional whitespace may
    // surround a quoted opaque tag; weak, wildcard and malformed tags cannot match.
    let value = value.trim_matches([' ', '\t']);
    let opaque = value.strip_prefix('"')?.strip_suffix('"')?;
    opaque
        .bytes()
        .all(|byte| byte == 0x21 || (0x23..=0x7e).contains(&byte) || byte >= 0x80)
        .then_some(value)
}

pub fn resolve_inspect_message(conditional_write: bool, conflict: WebDavConflict) -> String {
    if !conditional_write {
        NO_ETAG_CAPABILITY_MESSAGE.into()
    } else {
        match conflict {
            WebDavConflict::None => "云端备份与本地配置一致".into(),
            WebDavConflict::RemoteOnly => "云端存在可用备份，本地暂无配置".into(),
            WebDavConflict::RemoteNewer => "云端备份较新".into(),
            WebDavConflict::LocalNewer => "本地配置较新".into(),
            WebDavConflict::BothChanged => "双端均有改动，恢复将覆盖本地配置".into(),
            WebDavConflict::Incompatible => "云端备份版本不兼容，无法合并".into(),
        }
    }
}

pub fn check_upload_etag(
    remote_etag: Option<&str>,
    expected_etag: Option<&str>,
) -> Result<String, WebDavStatus> {
    let remote = remote_etag.and_then(strong_etag);
    let expected = expected_etag.and_then(strong_etag);

    match (remote, expected) {
        (Some(r), Some(e)) => {
            if r != e {
                Err(WebDavStatus {
                    ok: false,
                    message: "云端备份版本不一致，请重新预览".into(),
                })
            } else {
                Ok(r.to_string())
            }
        }
        _ => Err(WebDavStatus {
            ok: false,
            message: NO_ETAG_CAPABILITY_MESSAGE.into(),
        }),
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavConfig {
    pub url: String,
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub remote_path: String,
    #[serde(default)]
    pub include_history: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavStatus {
    pub ok: bool,
    pub message: String,
}

#[derive(Clone, Debug)]
pub struct RemoteBackupFile {
    pub bytes: Vec<u8>,
    pub etag: Option<String>,
}

async fn fetch_remote_zip(
    app: &AppHandle,
    config: &WebDavConfig,
) -> Result<RemoteBackupFile, String> {
    let raw_url = config.url.trim();
    if raw_url.starts_with("file://") {
        let path_str = raw_url.trim_start_matches("file://");
        let path = std::path::Path::new(path_str);
        let bytes = std::fs::read(path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "云端没有可用备份（404）".to_string()
            } else {
                format!("无法读取本地测试备份文件：{e}")
            }
        })?;
        let etag = format!("\"{}\"", sha256_hex(&bytes));
        return Ok(RemoteBackupFile {
            bytes,
            etag: Some(etag),
        });
    }

    let client = http_client(app)?;
    let url = dav_url(config)?;
    let response = client
        .get(url)
        .header(reqwest::header::AUTHORIZATION, basic_auth(config))
        .send()
        .await
        .map_err(|error| format!("连接 WebDAV 失败：{error}"))?;

    if !response.status().is_success() {
        let code = response.status().as_u16();
        return Err(match code {
            401 => "账号或密码不正确".to_string(),
            404 => "云端没有可用备份（404）".to_string(),
            _ => format!("读取云端备份失败（{code}）"),
        });
    }

    let etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|h| h.to_str().ok())
        .and_then(strong_etag)
        .map(str::to_owned);

    let bytes = response
        .bytes()
        .await
        .map(|b| b.to_vec())
        .map_err(|error| format!("无法读取云端备份：{error}"))?;

    Ok(RemoteBackupFile { bytes, etag })
}

pub fn write_file_conditional(
    path: &std::path::Path,
    bytes: &[u8],
    expected_etag: Option<&str>,
) -> Result<WebDavStatus, String> {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    if let Some(expected) = expected_etag {
        match std::fs::read(path) {
            Ok(existing_bytes) => {
                let current_etag = format!("\"{}\"", sha256_hex(&existing_bytes));
                if current_etag != expected {
                    return Ok(WebDavStatus {
                        ok: false,
                        message: "云端备份版本不一致，请重新预览".into(),
                    });
                }
                std::fs::write(path, bytes)
                    .map_err(|e| format!("无法写入本地测试备份文件：{e}"))?;
                Ok(WebDavStatus {
                    ok: true,
                    message: "已上传到 WebDAV".into(),
                })
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(WebDavStatus {
                ok: false,
                message: "云端备份版本不一致，请重新预览".into(),
            }),
            Err(e) => Err(format!("无法读取本地测试备份文件：{e}")),
        }
    } else {
        match OpenOptions::new().write(true).create_new(true).open(path) {
            Ok(mut file) => {
                file.write_all(bytes)
                    .map_err(|e| format!("无法写入本地测试备份文件：{e}"))?;
                Ok(WebDavStatus {
                    ok: true,
                    message: "已上传到 WebDAV".into(),
                })
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(WebDavStatus {
                ok: false,
                message: "云端备份版本不一致，请重新预览".into(),
            }),
            Err(e) => Err(format!("无法读取本地测试备份文件：{e}")),
        }
    }
}

pub fn compare_backup(
    manifest: &Manifest,
    remote_settings: &serde_json::Value,
    local_summary: &Summary,
    local_settings: &serde_json::Value,
    local_modified_at: Option<SystemTime>,
    remote_history: Option<&serde_json::Value>,
    local_history: Option<&serde_json::Value>,
) -> WebDavConflict {
    if manifest.manifest_version > MANIFEST_VERSION || manifest.schema_version > MAX_SCHEMA_VERSION
    {
        return WebDavConflict::Incompatible;
    }

    let local_empty = local_summary.providers_count == 0
        && local_summary.experts_count == 0
        && local_summary.glossaries_count == 0
        && local_summary.history_count == 0;
    let remote_empty = manifest.summary.providers_count == 0
        && manifest.summary.experts_count == 0
        && manifest.summary.glossaries_count == 0
        && manifest.summary.history_count == 0;

    if local_empty && !remote_empty {
        return WebDavConflict::RemoteOnly;
    }
    if local_empty && remote_empty {
        return WebDavConflict::None;
    }

    let mut local_clean = local_settings.clone();
    strip_non_credential_secrets(&mut local_clean);
    let mut remote_clean = remote_settings.clone();
    strip_non_credential_secrets(&mut remote_clean);

    let same_settings = local_clean == remote_clean;
    let same_history = if !manifest.includes.history {
        true
    } else if local_summary.history_count != manifest.summary.history_count {
        false
    } else if local_summary.history_count == 0 {
        true
    } else {
        compare_history_values(remote_history, local_history)
    };

    if same_settings && same_history {
        return WebDavConflict::None;
    }

    let (local_has_unique, remote_has_unique) = diff_unique_ids(&local_clean, &remote_clean);

    if local_has_unique && remote_has_unique {
        return WebDavConflict::BothChanged;
    }

    let remote_created_at: Option<SystemTime> =
        chrono::DateTime::parse_from_rfc3339(&manifest.created_at)
            .ok()
            .map(|dt| dt.into());

    if let (Some(local_time), Some(remote_time)) = (local_modified_at, remote_created_at) {
        let local_is_newer = local_time
            > remote_time
                .checked_add(std::time::Duration::from_secs(2))
                .unwrap_or(remote_time);
        let remote_is_newer = remote_time
            > local_time
                .checked_add(std::time::Duration::from_secs(2))
                .unwrap_or(local_time);

        if local_is_newer && remote_has_unique {
            return WebDavConflict::BothChanged;
        }
        if local_is_newer {
            return WebDavConflict::LocalNewer;
        }
        if remote_is_newer {
            return WebDavConflict::RemoteNewer;
        }
    }

    if local_has_unique && !remote_has_unique {
        WebDavConflict::LocalNewer
    } else if remote_has_unique && !local_has_unique {
        WebDavConflict::RemoteNewer
    } else {
        WebDavConflict::BothChanged
    }
}

fn diff_unique_ids(local: &serde_json::Value, remote: &serde_json::Value) -> (bool, bool) {
    let mut local_ids = HashSet::new();
    let mut remote_ids = HashSet::new();

    collect_entity_ids(local, &mut local_ids);
    collect_entity_ids(remote, &mut remote_ids);

    let local_unique = local_ids.difference(&remote_ids).count() > 0;
    let remote_unique = remote_ids.difference(&local_ids).count() > 0;
    (local_unique, remote_unique)
}

fn collect_entity_ids(root: &serde_json::Value, out: &mut HashSet<String>) {
    for field in &["providers", "experts", "glossaries"] {
        if let Some(items) = root.get(*field).and_then(serde_json::Value::as_array) {
            for item in items {
                if let Some(id) = item.get("id").and_then(serde_json::Value::as_str) {
                    out.insert(format!("{field}:{id}"));
                }
            }
        }
    }
}

fn compare_history_values(
    remote: Option<&serde_json::Value>,
    local: Option<&serde_json::Value>,
) -> bool {
    match (remote, local) {
        (None, None) => true,
        (Some(r), Some(l)) => {
            let r_items = extract_history_items(r);
            let l_items = extract_history_items(l);
            match (r_items, l_items) {
                (Some(r_arr), Some(l_arr)) => {
                    if r_arr.len() != l_arr.len() {
                        return false;
                    }
                    if r_arr.is_empty() {
                        return true;
                    }
                    let r_all_have_id = r_arr
                        .iter()
                        .all(|i| i.get("id").and_then(serde_json::Value::as_str).is_some());
                    let l_all_have_id = l_arr
                        .iter()
                        .all(|i| i.get("id").and_then(serde_json::Value::as_str).is_some());

                    if r_all_have_id && l_all_have_id {
                        use std::collections::HashMap;
                        let mut r_map: HashMap<&str, &serde_json::Value> = HashMap::new();
                        for item in r_arr {
                            if let Some(id) = item.get("id").and_then(serde_json::Value::as_str) {
                                r_map.insert(id, item);
                            }
                        }
                        if r_map.len() != r_arr.len() {
                            return normalize_and_compare_items(r_arr, l_arr);
                        }
                        for item in l_arr {
                            let id = item.get("id").and_then(serde_json::Value::as_str).unwrap();
                            match r_map.get(id) {
                                Some(r_item) if *r_item == item => continue,
                                _ => return false,
                            }
                        }
                        true
                    } else {
                        normalize_and_compare_items(r_arr, l_arr)
                    }
                }
                (None, None) => r == l,
                _ => false,
            }
        }
        _ => false,
    }
}

fn extract_history_items(val: &serde_json::Value) -> Option<&Vec<serde_json::Value>> {
    if let Some(items) = val.get("items").and_then(serde_json::Value::as_array) {
        Some(items)
    } else if let Some(arr) = val.as_array() {
        Some(arr)
    } else {
        None
    }
}

fn normalize_and_compare_items(l: &[serde_json::Value], r: &[serde_json::Value]) -> bool {
    if l.len() != r.len() {
        return false;
    }
    let mut l_strs: Vec<String> = l
        .iter()
        .map(|v| serde_json::to_string(v).unwrap_or_default())
        .collect();
    let mut r_strs: Vec<String> = r
        .iter()
        .map(|v| serde_json::to_string(v).unwrap_or_default())
        .collect();
    l_strs.sort();
    r_strs.sort();
    l_strs == r_strs
}

#[tauri::command]
pub async fn inspect_webdav(
    app: AppHandle,
    config: WebDavConfig,
) -> Result<WebDavInspectResult, String> {
    persist_webdav_config(&app, &config)?;
    let remote_file = match fetch_remote_zip(&app, &config).await {
        Ok(b) => b,
        Err(err) => {
            return Ok(WebDavInspectResult {
                ok: false,
                message: err,
                remote: None,
                conflict: WebDavConflict::None,
                remote_etag: None,
                conditional_write: false,
            });
        }
    };

    let temp =
        std::env::temp_dir().join(format!("lexhalo-webdav-inspect-{}.zip", std::process::id()));
    std::fs::write(&temp, &remote_file.bytes).map_err(|e| format!("无法写入临时文件：{e}"))?;
    let inspect_res = inspect_archive(&temp);
    let _ = std::fs::remove_file(&temp);

    let conditional_write = remote_file.etag.as_deref().and_then(strong_etag).is_some();

    let report = match inspect_res {
        Ok(r) => r,
        Err(err) => {
            return Ok(WebDavInspectResult {
                ok: false,
                message: format!("损坏或不受支持的云端备份：{err}"),
                remote: None,
                conflict: WebDavConflict::Incompatible,
                remote_etag: remote_file.etag,
                conditional_write,
            });
        }
    };

    let remote_summary = BackupInspectResult {
        path: "webdav".into(),
        missing_credential_ids: missing_credential_ids(&report.settings),
        manifest: report.manifest.clone(),
    };

    if report.manifest.manifest_version > MANIFEST_VERSION
        || report.manifest.schema_version > MAX_SCHEMA_VERSION
    {
        return Ok(WebDavInspectResult {
            ok: true,
            message: "云端备份版本高于当前应用，无法直接恢复".into(),
            remote: Some(remote_summary),
            conflict: WebDavConflict::Incompatible,
            remote_etag: remote_file.etag,
            conditional_write,
        });
    }

    let (payload, settings_json) = export_payload_for(&app, true)?;
    let local_history_val = payload.history.as_ref();
    let local_history_count = local_history_val
        .and_then(|h| h.get("items").and_then(serde_json::Value::as_array))
        .map(|items| items.len())
        .unwrap_or(0);

    let local_settings = load_settings_hydrated(&app)?;
    let local_summary = Summary {
        providers_count: count_items(&local_settings.providers),
        experts_count: count_items(&local_settings.experts),
        glossaries_count: count_items(&local_settings.glossaries),
        history_count: local_history_count,
        favorites_count: 0,
    };

    let settings_path = settings_file_path(&app)?;
    let local_modified_at = std::fs::metadata(&settings_path)
        .ok()
        .and_then(|m| m.modified().ok());

    let conflict = compare_backup(
        &report.manifest,
        &report.settings,
        &local_summary,
        &settings_json,
        local_modified_at,
        report.history.as_ref(),
        local_history_val,
    );

    let message = resolve_inspect_message(conditional_write, conflict);

    Ok(WebDavInspectResult {
        ok: true,
        message,
        remote: Some(remote_summary),
        conflict,
        remote_etag: remote_file.etag,
        conditional_write,
    })
}

#[tauri::command]
pub async fn test_webdav(app: AppHandle, config: WebDavConfig) -> Result<WebDavStatus, String> {
    persist_webdav_config(&app, &config)?;
    let client = http_client(&app)?;
    let target = resolve_dav_target(&config)?;
    let auth = basic_auth(&config);

    let target_code = probe_dav_dir(&client, &target.target_dir_url, &auth).await?;
    let base_code = if target_code == 404 && target.base_dir_url != target.target_dir_url {
        Some(probe_dav_dir(&client, &target.base_dir_url, &auth).await?)
    } else {
        None
    };

    Ok(resolve_test_probe_status(target_code, base_code))
}

#[tauri::command]
pub async fn sync_webdav(
    app: AppHandle,
    config: WebDavConfig,
    direction: String,
    confirm_overwrite: Option<bool>,
    expected_created_at: Option<String>,
    expected_etag: Option<String>,
) -> Result<WebDavStatus, String> {
    persist_webdav_config(&app, &config)?;
    let confirm = confirm_overwrite.unwrap_or(false);
    match direction.as_str() {
        "upload" => {
            upload_webdav(
                &app,
                &config,
                confirm,
                expected_created_at.as_deref(),
                expected_etag.as_deref(),
            )
            .await
        }
        "download" => download_webdav(&app, &config).await,
        _ => Err("不支持的同步方向".into()),
    }
}

async fn upload_webdav(
    app: &AppHandle,
    config: &WebDavConfig,
    confirm_overwrite: bool,
    expected_created_at: Option<&str>,
    expected_etag: Option<&str>,
) -> Result<WebDavStatus, String> {
    let remote_file = match fetch_remote_zip(app, config).await {
        Ok(f) => Some(f),
        Err(err) if err.contains("404") || err.contains("没有可用备份") => None,
        Err(err) => {
            return Ok(WebDavStatus {
                ok: false,
                message: err,
            });
        }
    };

    let mut upload_etag = None;
    if let Some(remote) = remote_file {
        upload_etag = Some(
            match check_upload_etag(remote.etag.as_deref(), expected_etag) {
                Ok(etag) => etag,
                Err(status) => return Ok(status),
            },
        );

        let temp = std::env::temp_dir().join(format!(
            "lexhalo-webdav-upload-inspect-{}.zip",
            std::process::id()
        ));
        std::fs::write(&temp, &remote.bytes).map_err(|e| format!("无法写入临时文件：{e}"))?;
        let inspect_res = inspect_archive(&temp);
        let _ = std::fs::remove_file(&temp);

        let report = match inspect_res {
            Ok(r) => r,
            Err(err) => {
                return Ok(WebDavStatus {
                    ok: false,
                    message: format!("损坏或不受支持的云端备份：{err}"),
                });
            }
        };

        if report.manifest.manifest_version > MANIFEST_VERSION
            || report.manifest.schema_version > MAX_SCHEMA_VERSION
        {
            return Ok(WebDavStatus {
                ok: false,
                message: "云端备份版本不兼容，禁止覆盖".into(),
            });
        }

        if let Some(expected) = expected_created_at {
            if report.manifest.created_at != expected {
                return Ok(WebDavStatus {
                    ok: false,
                    message: "云端备份版本不一致，请重新预览".into(),
                });
            }
        }

        let (payload, settings_json) = export_payload_for(app, true)?;
        let local_history_val = payload.history.as_ref();
        let local_history_count = local_history_val
            .and_then(|h| h.get("items").and_then(serde_json::Value::as_array))
            .map(|items| items.len())
            .unwrap_or(0);

        let local_settings = load_settings_hydrated(app)?;
        let local_summary = Summary {
            providers_count: count_items(&local_settings.providers),
            experts_count: count_items(&local_settings.experts),
            glossaries_count: count_items(&local_settings.glossaries),
            history_count: local_history_count,
            favorites_count: 0,
        };

        let settings_path = settings_file_path(app)?;
        let local_modified_at = std::fs::metadata(&settings_path)
            .ok()
            .and_then(|m| m.modified().ok());

        let conflict = compare_backup(
            &report.manifest,
            &report.settings,
            &local_summary,
            &settings_json,
            local_modified_at,
            report.history.as_ref(),
            local_history_val,
        );

        if conflict == WebDavConflict::Incompatible {
            return Ok(WebDavStatus {
                ok: false,
                message: "云端备份版本不兼容，禁止覆盖".into(),
            });
        }

        if (conflict == WebDavConflict::BothChanged || conflict == WebDavConflict::RemoteNewer)
            && !confirm_overwrite
        {
            return Ok(WebDavStatus {
                ok: false,
                message: if conflict == WebDavConflict::BothChanged {
                    "双端均有修改，需确认覆盖后再上传".into()
                } else {
                    "云端备份较新，需确认覆盖后再上传".into()
                },
            });
        }
    } else if expected_created_at.is_some() || expected_etag.is_some() {
        return Ok(WebDavStatus {
            ok: false,
            message: "云端备份版本不一致，请重新预览".into(),
        });
    }

    let (payload, _) = export_payload_for(app, config.include_history)?;
    let temp = std::env::temp_dir().join(format!("lexhalo-webdav-{}.zip", std::process::id()));
    export_archive(&temp, payload)?;
    let bytes = std::fs::read(&temp).map_err(|error| format!("无法读取临时备份：{error}"))?;
    let _ = std::fs::remove_file(&temp);

    let raw_url = config.url.trim();
    if raw_url.starts_with("file://") {
        let path_str = raw_url.trim_start_matches("file://");
        let path = std::path::Path::new(path_str);
        return write_file_conditional(path, &bytes, upload_etag.as_deref());
    }

    let client = http_client(app)?;
    let target = resolve_dav_target(config)?;
    let auth = basic_auth(config);

    if upload_etag.is_none() {
        for dir_url in &target.ensure_dir_urls {
            if let Err(status) = ensure_remote_dir(&client, dir_url, &auth).await? {
                return Ok(status);
            }
        }
    }

    let mut code = send_put_archive(
        &client,
        &target.file_url,
        &auth,
        &bytes,
        upload_etag.as_deref(),
    )
    .await?;

    if upload_etag.is_none()
        && matches!(code, 404 | 409)
        && target.ensure_dir_urls.is_empty()
        && target.target_dir_url.path() != "/"
        && ensure_remote_dir(&client, &target.target_dir_url, &auth)
            .await?
            .is_ok()
    {
        code = send_put_archive(
            &client,
            &target.file_url,
            &auth,
            &bytes,
            upload_etag.as_deref(),
        )
        .await?;
    }

    Ok(resolve_put_status(code))
}

async fn download_webdav(app: &AppHandle, config: &WebDavConfig) -> Result<WebDavStatus, String> {
    let remote_file = match fetch_remote_zip(app, config).await {
        Ok(b) => b,
        Err(err) => {
            return Ok(WebDavStatus {
                ok: false,
                message: err,
            });
        }
    };
    let bytes = remote_file.bytes;
    let settings_path = settings_file_path(app)?;
    let history_path = history_file_path(app)?;
    let temp = std::env::temp_dir().join(format!("lexhalo-webdav-down-{}.zip", std::process::id()));
    std::fs::write(&temp, &bytes).map_err(|error| format!("无法写入临时文件：{error}"))?;
    let paths = RestorePaths {
        settings_path,
        history_path: Some(history_path),
    };
    let restored = {
        let _settings_guard = lock_settings_io()?;
        let _history_guard = lock_history_io()?;
        restore_archive(&temp, &paths)
    };
    let _ = std::fs::remove_file(&temp);
    let restored = restored?;
    let settings = load_settings_hydrated(app)?;
    let _ = app.emit(
        "desktop-settings-changed",
        desktop_settings_changed_notification(&settings),
    );
    if restored.restored_history {
        emit_history_changed(app)?;
    }
    Ok(WebDavStatus {
        ok: true,
        message: if restored.missing_credential_ids.is_empty() {
            "已从 WebDAV 恢复".into()
        } else {
            format!(
                "已从 WebDAV 恢复，{} 个服务需重录密钥",
                restored.missing_credential_ids.len()
            )
        },
    })
}

fn http_client(app: &AppHandle) -> Result<reqwest::Client, String> {
    let settings = load_settings_hydrated(app)?;
    build_client(&network_from_value(&settings.network)).map_err(|error| error.message)
}

fn basic_auth(config: &WebDavConfig) -> String {
    use base64::Engine;
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD
            .encode(format!("{}:{}", config.username, config.password))
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DavTarget {
    pub base_dir_url: reqwest::Url,
    pub target_dir_url: reqwest::Url,
    pub ensure_dir_urls: Vec<reqwest::Url>,
    pub file_url: reqwest::Url,
}

pub fn is_webdav_probe_ok(code: u16) -> bool {
    (200..=299).contains(&code) || code == 207
}

pub fn is_mkcol_ok_status(code: u16) -> bool {
    matches!(code, 200 | 201 | 204 | 301 | 302 | 405)
}

pub fn resolve_test_probe_status(target_code: u16, base_code: Option<u16>) -> WebDavStatus {
    if is_webdav_probe_ok(target_code) {
        WebDavStatus {
            ok: true,
            message: "WebDAV 连接成功".into(),
        }
    } else if target_code == 401 {
        WebDavStatus {
            ok: false,
            message: "账号或密码不正确".into(),
        }
    } else if target_code == 404 {
        if let Some(code) = base_code {
            if is_webdav_probe_ok(code) {
                WebDavStatus {
                    ok: true,
                    message: "WebDAV 连接成功（远端目录尚未创建，首次上传时会自动创建）".into(),
                }
            } else if code == 401 {
                WebDavStatus {
                    ok: false,
                    message: "账号或密码不正确".into(),
                }
            } else {
                WebDavStatus {
                    ok: false,
                    message: format!("服务器返回 {code}"),
                }
            }
        } else {
            WebDavStatus {
                ok: false,
                message: "服务器返回 404".into(),
            }
        }
    } else {
        WebDavStatus {
            ok: false,
            message: format!("服务器返回 {target_code}"),
        }
    }
}

pub fn resolve_put_status(code: u16) -> WebDavStatus {
    if (200..=299).contains(&code) {
        WebDavStatus {
            ok: true,
            message: "已上传到 WebDAV".into(),
        }
    } else if code == 401 {
        WebDavStatus {
            ok: false,
            message: "账号或密码不正确".into(),
        }
    } else if code == 412 || code == 423 {
        WebDavStatus {
            ok: false,
            message: "云端备份版本不一致，请重新预览".into(),
        }
    } else if code == 409 {
        WebDavStatus {
            ok: false,
            message: "远端目录不存在或无法写入（409）".into(),
        }
    } else {
        WebDavStatus {
            ok: false,
            message: format!("上传被拒绝（{code}）"),
        }
    }
}

async fn probe_dav_dir(
    client: &reqwest::Client,
    url: &reqwest::Url,
    auth: &str,
) -> Result<u16, String> {
    let response = client
        .request(
            reqwest::Method::from_bytes(b"PROPFIND").unwrap_or(reqwest::Method::GET),
            url.clone(),
        )
        .header(reqwest::header::AUTHORIZATION, auth)
        .header("Depth", "0")
        .send()
        .await
        .map_err(|error| format!("无法连接 WebDAV：{error}"))?;
    let code = response.status().as_u16();
    if code == 405 || code == 501 {
        let head = client
            .head(url.clone())
            .header(reqwest::header::AUTHORIZATION, auth)
            .send()
            .await
            .map_err(|error| format!("无法连接 WebDAV：{error}"))?;
        let head_code = head.status().as_u16();
        if head_code == 405 || head_code == 501 {
            let options = client
                .request(reqwest::Method::OPTIONS, url.clone())
                .header(reqwest::header::AUTHORIZATION, auth)
                .send()
                .await
                .map_err(|error| format!("无法连接 WebDAV：{error}"))?;
            return Ok(options.status().as_u16());
        }
        return Ok(head_code);
    }
    Ok(code)
}

async fn ensure_remote_dir(
    client: &reqwest::Client,
    dir_url: &reqwest::Url,
    auth: &str,
) -> Result<Result<(), WebDavStatus>, String> {
    let response = client
        .request(
            reqwest::Method::from_bytes(b"MKCOL").unwrap_or(reqwest::Method::PUT),
            dir_url.clone(),
        )
        .header(reqwest::header::AUTHORIZATION, auth)
        .send()
        .await
        .map_err(|error| format!("创建远端目录失败：{error}"))?;
    let code = response.status().as_u16();
    if is_mkcol_ok_status(code) {
        return Ok(Ok(()));
    }
    if code == 401 {
        return Ok(Err(WebDavStatus {
            ok: false,
            message: "账号或密码不正确".into(),
        }));
    }
    let probe = probe_dav_dir(client, dir_url, auth).await?;
    if is_webdav_probe_ok(probe) {
        return Ok(Ok(()));
    }
    Ok(Err(WebDavStatus {
        ok: false,
        message: format!("创建远端目录失败（{code}）"),
    }))
}

async fn send_put_archive(
    client: &reqwest::Client,
    file_url: &reqwest::Url,
    auth: &str,
    bytes: &[u8],
    upload_etag: Option<&str>,
) -> Result<u16, String> {
    let mut req = client
        .put(file_url.clone())
        .header(reqwest::header::AUTHORIZATION, auth)
        .header(reqwest::header::CONTENT_TYPE, "application/zip");

    if let Some(expected) = upload_etag {
        req = req.header(reqwest::header::IF_MATCH, expected);
    } else {
        req = req.header(reqwest::header::IF_NONE_MATCH, "*");
    }

    let response = req
        .body(bytes.to_vec())
        .send()
        .await
        .map_err(|error| format!("上传失败：{error}"))?;
    Ok(response.status().as_u16())
}

fn dir_url_with_segments(
    origin_url: &reqwest::Url,
    extra_segments: &[&str],
) -> Result<reqwest::Url, String> {
    let mut url = origin_url.clone();
    url.set_query(None);
    url.set_fragment(None);
    let trimmed = url.path().trim_end_matches('/').to_owned();
    url.set_path(if trimmed.is_empty() { "/" } else { &trimmed });
    {
        let mut path_segments = url
            .path_segments_mut()
            .map_err(|_| "WebDAV 地址不支持路径拼接".to_string())?;
        path_segments.pop_if_empty();
        for seg in extra_segments {
            path_segments.push(seg);
        }
        path_segments.push("");
    }
    Ok(url)
}

fn file_url_in_dir(dir_url: &reqwest::Url, file_name: &str) -> Result<reqwest::Url, String> {
    let mut url = dir_url.clone();
    {
        let mut path_segments = url
            .path_segments_mut()
            .map_err(|_| "WebDAV 地址不支持路径拼接".to_string())?;
        path_segments.pop_if_empty();
        path_segments.push(file_name);
    }
    Ok(url)
}

pub fn resolve_dav_target(config: &WebDavConfig) -> Result<DavTarget, String> {
    let base = config.url.trim();
    if base.is_empty() {
        return Err("请填写 WebDAV 地址".into());
    }
    let url = reqwest::Url::parse(base).map_err(|error| format!("地址无效：{error}"))?;
    if !matches!(url.scheme(), "https" | "http") {
        return Err("只接受 http 或 https 地址".into());
    }
    if url.path().ends_with(".zip") {
        let mut parent_dir_url = url.clone();
        parent_dir_url.set_query(None);
        parent_dir_url.set_fragment(None);
        let parent_path = match url.path().rfind('/') {
            Some(0) | None => "/".to_string(),
            Some(idx) => url.path()[..=idx].to_string(),
        };
        parent_dir_url.set_path(&parent_path);
        return Ok(DavTarget {
            base_dir_url: parent_dir_url.clone(),
            target_dir_url: parent_dir_url,
            ensure_dir_urls: Vec::new(),
            file_url: url,
        });
    }

    let base_dir_url = dir_url_with_segments(&url, &[])?;
    let mut remote_segments: Vec<&str> = config
        .remote_path
        .trim()
        .split('/')
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .collect();
    if remote_segments.contains(&"..") {
        return Err("远端路径不能包含 ..".into());
    }
    let file_name = if remote_segments
        .last()
        .is_some_and(|segment| segment.ends_with(".zip"))
    {
        remote_segments.pop().unwrap_or("lexhalo-backup.zip")
    } else {
        "lexhalo-backup.zip"
    };

    let base_segments: Vec<&str> = base_dir_url
        .path_segments()
        .map(|segments| segments.filter(|segment| !segment.is_empty()).collect())
        .unwrap_or_default();
    let append_segments: &[&str] =
        if !remote_segments.is_empty() && !base_segments.ends_with(&remote_segments) {
            &remote_segments
        } else {
            &[]
        };

    let mut ensure_dir_urls = Vec::with_capacity(append_segments.len());
    for depth in 1..=append_segments.len() {
        ensure_dir_urls.push(dir_url_with_segments(
            &base_dir_url,
            &append_segments[..depth],
        )?);
    }
    let target_dir_url = ensure_dir_urls
        .last()
        .cloned()
        .unwrap_or_else(|| base_dir_url.clone());
    let file_url = file_url_in_dir(&target_dir_url, file_name)?;

    Ok(DavTarget {
        base_dir_url,
        target_dir_url,
        ensure_dir_urls,
        file_url,
    })
}

fn dav_url(config: &WebDavConfig) -> Result<reqwest::Url, String> {
    Ok(resolve_dav_target(config)?.file_url)
}

fn persist_webdav_config(app: &AppHandle, config: &WebDavConfig) -> Result<(), String> {
    let mut settings = load_settings_hydrated(app)?;
    settings.webdav = serde_json::json!({
        "url": config.url.trim(),
        "username": config.username.trim(),
        "password": config.password.clone(),
        "remotePath": config.remote_path.trim(),
        "includeHistory": config.include_history,
    });
    save_desktop_settings_inner(app, settings, None)?;
    Ok(())
}
