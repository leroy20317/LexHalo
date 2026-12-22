use crate::desktop_store::{
    desktop_settings_changed_notification, load_settings_hydrated_from_path, lock_settings_io,
    resolve_settings_path, write_settings_with_new_revision, DesktopSettings,
};
use crate::external_api::ExternalApiState;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use tauri::{AppHandle, Emitter, State};

pub const TRUSTED_EXTENSION_ID: &str = "lfefihcgmhmghgbogcjcpjhdejjpdeak";
pub const TRUSTED_EXTENSION_ORIGIN: &str = "chrome-extension://lfefihcgmhmghgbogcjcpjhdejjpdeak";
pub const AUTO_TRUST_CONNECTION_ID: &str = "browser-auto";

pub const DEFAULT_PLUGIN_SCOPES: &[&str] = &[
    "settings:read",
    "settings:write",
    "translate",
    "tasks:read",
    "tasks:write",
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserConnectionStatus {
    pub enabled: bool,
    pub listening: bool,
    pub port: u16,
    pub extension_id: String,
}

pub fn is_browser_connection_enabled(external_api: &Value) -> bool {
    external_api
        .get("browserEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

pub fn is_browser_connection_enabled_at(path: &Path) -> bool {
    let Ok(_guard) = lock_settings_io() else {
        return false;
    };
    let Ok(settings) = load_settings_hydrated_from_path(path) else {
        return false;
    };
    is_browser_connection_enabled(&settings.external_api)
}

pub fn set_browser_connection_enabled_at(
    path: &Path,
    enabled: bool,
) -> Result<DesktopSettings, String> {
    let settings = {
        let _guard = lock_settings_io()?;
        let mut settings = load_settings_hydrated_from_path(path)?;
        let mut obj = match settings.external_api {
            Value::Object(map) => map,
            _ => serde_json::Map::new(),
        };
        obj.insert("browserEnabled".to_string(), json!(enabled));
        obj.remove("browserConnections");
        settings.external_api = Value::Object(obj);
        write_settings_with_new_revision(path, &mut settings)?;
        settings
    };
    if !enabled {
        super::tasks::cancel_tasks_for_connection(AUTO_TRUST_CONNECTION_ID);
    }
    Ok(settings)
}

#[tauri::command]
pub async fn get_browser_connection_status(
    app: AppHandle,
    state: State<'_, ExternalApiState>,
) -> Result<BrowserConnectionStatus, String> {
    state.ensure_restored(&app).await?;
    let path = resolve_settings_path(Some(&app))?;
    let enabled = is_browser_connection_enabled_at(&path);
    let (_, listening, port) = state.browser_snapshot();
    Ok(BrowserConnectionStatus {
        enabled,
        listening: enabled && listening,
        port,
        extension_id: TRUSTED_EXTENSION_ID.to_string(),
    })
}

#[tauri::command]
pub async fn set_browser_connection(
    app: AppHandle,
    state: State<'_, ExternalApiState>,
    enabled: bool,
) -> Result<BrowserConnectionStatus, String> {
    state.ensure_restored(&app).await?;
    let path = resolve_settings_path(Some(&app))?;
    let settings = set_browser_connection_enabled_at(&path, enabled)?;
    match state.set_browser_enabled(Some(app.clone()), enabled).await {
        Ok((_, listening, port)) => {
            let _ = app.emit(
                "desktop-settings-changed",
                desktop_settings_changed_notification(&settings),
            );
            Ok(BrowserConnectionStatus {
                enabled,
                listening,
                port,
                extension_id: TRUSTED_EXTENSION_ID.to_string(),
            })
        }
        Err(error) => {
            if enabled {
                if let Ok(reverted) = set_browser_connection_enabled_at(&path, false) {
                    let _ = app.emit(
                        "desktop-settings-changed",
                        desktop_settings_changed_notification(&reverted),
                    );
                }
            }
            Err(error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn browser_connection_defaults_to_disabled() {
        assert!(!is_browser_connection_enabled(&json!({})));
        assert!(!is_browser_connection_enabled(&json!({
            "browserEnabled": false
        })));
        assert!(is_browser_connection_enabled(&json!({
            "browserEnabled": true
        })));
    }
}
