use super::{
    export_archive, inspect_archive, missing_credential_ids, restore_archive, strip_sensitive,
    ExportPayload, Includes, RestorePaths,
};
use crate::desktop_store::{
    default_cache, desktop_settings_changed_notification, load_settings_hydrated, lock_settings_io,
    settings_file_path,
};
use crate::history_store::{emit_history_changed, history_file_path, lock_history_io};
use chrono::Utc;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInspectResult {
    pub path: String,
    pub manifest: super::Manifest,
    pub missing_credential_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupExportResult {
    pub path: String,
    pub manifest: super::Manifest,
}

#[tauri::command]
pub fn export_backup_archive(
    app: AppHandle,
    include_history: bool,
) -> Result<BackupExportResult, String> {
    let settings = load_settings_hydrated(&app)?;
    let history = if include_history {
        Some(load_history_value(&app)?)
    } else {
        None
    };
    let path = rfd::FileDialog::new()
        .add_filter("LexHalo 备份", &["zip"])
        .set_file_name(&format!(
            "LexHalo-Backup-{}.zip",
            Utc::now().format("%Y%m%d")
        ))
        .save_file()
        .ok_or_else(|| "已取消导出".to_string())?;
    let manifest = export_archive(
        &path,
        ExportPayload {
            app_version: env!("LEXHALO_VERSION").to_owned(),
            schema_version: settings.version,
            created_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            settings: settings_value(&settings),
            history,
            includes: Includes {
                history: include_history,
                ..Includes::default()
            },
        },
    )?;
    Ok(BackupExportResult {
        path: path.display().to_string(),
        manifest,
    })
}

#[tauri::command]
pub fn inspect_backup_archive() -> Result<BackupInspectResult, String> {
    let path = rfd::FileDialog::new()
        .add_filter("LexHalo 备份", &["zip"])
        .pick_file()
        .ok_or_else(|| "已取消选择".to_string())?;
    let report = inspect_archive(&path)?;
    Ok(BackupInspectResult {
        path: path.display().to_string(),
        missing_credential_ids: missing_credential_ids(&report.settings),
        manifest: report.manifest,
    })
}

#[tauri::command]
pub fn apply_backup_archive(app: AppHandle, path: String) -> Result<super::RestoreReport, String> {
    let settings_path = settings_file_path(&app)?;
    let history_path = history_file_path(&app)?;
    let paths = RestorePaths {
        settings_path,
        history_path: Some(history_path),
    };
    let result = {
        let _settings_guard = lock_settings_io()?;
        let _history_guard = lock_history_io()?;
        restore_archive(std::path::Path::new(&path), &paths)?
    };
    let settings = load_settings_hydrated(&app)?;
    let _ = app.emit(
        "desktop-settings-changed",
        desktop_settings_changed_notification(&settings),
    );
    if result.restored_history {
        emit_history_changed(&app)?;
    }
    Ok(result)
}

pub fn export_payload_for(
    app: &AppHandle,
    include_history: bool,
) -> Result<(ExportPayload, Value), String> {
    let settings = load_settings_hydrated(app)?;
    let history = if include_history {
        Some(load_history_value(app)?)
    } else {
        None
    };
    let settings_json = settings_value(&settings);
    Ok((
        ExportPayload {
            app_version: env!("LEXHALO_VERSION").to_owned(),
            schema_version: settings.version,
            created_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            settings: settings_json.clone(),
            history,
            includes: Includes {
                history: include_history,
                ..Includes::default()
            },
        },
        settings_json,
    ))
}

fn settings_value(settings: &crate::desktop_store::DesktopSettings) -> Value {
    let mut cache = if settings.cache.is_null() {
        default_cache()
    } else {
        settings.cache.clone()
    };
    let mut webdav = settings.webdav.clone();
    let mut external_api = settings.external_api.clone();
    let cloud_tts = settings.cloud_tts.clone();
    strip_sensitive(&mut cache);
    strip_sensitive(&mut webdav);
    strip_sensitive(&mut external_api);
    json!({
        "version": settings.version,
        "providers": settings.providers,
        "ocrConfigs": settings.ocr_configs,
        "translatePrefs": settings.translate_prefs,
        "ocrPrefs": settings.ocr_prefs,
        "appearancePrefs": settings.appearance_prefs,
        "historyPrefs": settings.history_prefs,
        "shortcuts": settings.shortcuts,
        "network": settings.network,
        "experts": settings.experts,
        "glossaries": settings.glossaries,
        "scenePrefs": settings.scene_prefs,
        "browserPrefs": settings.browser_prefs,
        "cache": cache,
        "webdav": webdav,
        "externalApi": external_api,
        "cloudTts": cloud_tts,
    })
}

fn load_history_value(app: &AppHandle) -> Result<Value, String> {
    let file = crate::history_store::load_history_records(app.clone())?;
    serde_json::to_value(file).map_err(|error| format!("无法读取历史：{error}"))
}

#[cfg(test)]
mod tests {
    use super::settings_value;
    use crate::desktop_store::DesktopSettings;
    use serde_json::json;

    #[test]
    fn settings_value_exports_browser_preferences() {
        let mut settings = DesktopSettings::default();
        settings.browser_prefs = json!({
            "selectionIcon": true,
            "behavior": { "hoverInstanceId": "provider-1" }
        });
        let value = settings_value(&settings);
        assert_eq!(value["browserPrefs"]["selectionIcon"], true);
        assert_eq!(
            value["browserPrefs"]["behavior"]["hoverInstanceId"],
            "provider-1"
        );
    }
}
