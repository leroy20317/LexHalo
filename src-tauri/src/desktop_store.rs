//! Desktop settings persistence in desktop-settings.json.

use crate::capture::shortcuts::{default_shortcut_specs, BoundShortcutSpecs};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{Emitter, Manager};

static SETTINGS_IO: Mutex<()> = Mutex::new(());
static REVISION_GEN: OnceLock<Mutex<String>> = OnceLock::new();
static REVISION_SEQ: AtomicU64 = AtomicU64::new(1);
static TEST_SETTINGS_PATH: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

const SETTINGS_FILE: &str = "desktop-settings.json";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DesktopSettings {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(
        default,
        rename = "configRevision",
        alias = "config_revision",
        skip_serializing_if = "String::is_empty"
    )]
    pub config_revision: String,
    #[serde(default)]
    pub providers: Value,
    #[serde(default, alias = "ocrConfigs")]
    pub ocr_configs: Value,
    #[serde(default, alias = "translatePrefs")]
    pub translate_prefs: Value,
    #[serde(default, alias = "ocrPrefs")]
    pub ocr_prefs: Value,
    #[serde(default, alias = "appearancePrefs")]
    pub appearance_prefs: Value,
    #[serde(default, alias = "historyPrefs")]
    pub history_prefs: Value,
    #[serde(default)]
    pub shortcuts: Value,
    #[serde(default)]
    pub network: Value,
    #[serde(default)]
    pub experts: Value,
    #[serde(default)]
    pub glossaries: Value,
    #[serde(default, alias = "scenePrefs")]
    pub scene_prefs: Value,
    #[serde(default, alias = "browserPrefs")]
    pub browser_prefs: Value,
    #[serde(default)]
    pub webdav: Value,
    #[serde(default, alias = "externalApi")]
    pub external_api: Value,
    #[serde(default, alias = "cloudTts")]
    pub cloud_tts: Value,
    #[serde(default)]
    pub cache: Value,
}

fn random_base64url(bytes_len: usize) -> String {
    let mut buf = vec![0u8; bytes_len];
    if getrandom::fill(&mut buf).is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let seq = REVISION_SEQ.fetch_add(1, Ordering::Relaxed);
        let digest = Sha256::digest(format!("{nanos}:{seq}:{}", std::process::id()).as_bytes());
        buf.copy_from_slice(&digest[..bytes_len]);
    }
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&buf)
}

fn revision_gen_slot() -> &'static Mutex<String> {
    REVISION_GEN.get_or_init(|| Mutex::new(random_base64url(12)))
}

pub fn current_revision_generation() -> String {
    revision_gen_slot()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "gen_fallback_0001".to_string())
}

pub fn rotate_revision_generation() -> String {
    let next = random_base64url(12);
    if let Ok(mut guard) = revision_gen_slot().lock() {
        *guard = next.clone();
    }
    next
}

pub fn is_valid_config_revision(value: &str) -> bool {
    let len = value.len();
    (16..=128).contains(&len)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn next_config_revision() -> String {
    let gen = current_revision_generation();
    let nonce = random_base64url(9);
    let seq = REVISION_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{gen}_{nonce}_{seq}")
}

pub fn effective_revision_for_disk(path: &Path, settings: &DesktopSettings) -> String {
    let gen = current_revision_generation();
    let prefix = format!("{gen}_");
    if settings.config_revision.starts_with(&prefix)
        && is_valid_config_revision(&settings.config_revision)
    {
        return settings.config_revision.clone();
    }
    let raw = std::fs::read(path).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(gen.as_bytes());
    hasher.update(b":");
    hasher.update(path.to_string_lossy().as_bytes());
    hasher.update(b":");
    hasher.update(&raw);
    let digest = hasher.finalize();
    let tail = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&digest[..15]);
    format!("{gen}_{tail}")
}

pub fn set_test_settings_path(path: Option<PathBuf>) {
    if let Ok(mut slot) = TEST_SETTINGS_PATH.get_or_init(|| Mutex::new(None)).lock() {
        *slot = path;
    }
}

pub fn get_test_settings_path() -> Option<PathBuf> {
    TEST_SETTINGS_PATH
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|g| g.clone())
}

pub fn resolve_settings_path(app: Option<&tauri::AppHandle>) -> Result<PathBuf, String> {
    if let Some(path) = get_test_settings_path() {
        return Ok(path);
    }
    let Some(app) = app else {
        return Err("无法解析配置目录：应用上下文不可用".into());
    };
    settings_path(app)
}

pub fn default_cache() -> Value {
    serde_json::json!({
        "enabled": false,
        "maxEntries": 500,
        "ttlHours": 168
    })
}

pub fn lock_settings_io() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    SETTINGS_IO.lock().map_err(|_| "设置存储暂不可用".into())
}

fn keep_if_null(incoming: &Value, previous: &Value) -> Value {
    if incoming.is_null() {
        previous.clone()
    } else {
        incoming.clone()
    }
}

fn keep_cache_if_omitted(incoming: &Value, previous: &Value) -> Value {
    if incoming.is_null() {
        if previous.is_null() {
            default_cache()
        } else {
            previous.clone()
        }
    } else {
        incoming.clone()
    }
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            version: default_version(),
            config_revision: String::new(),
            providers: Value::Array(Vec::new()),
            ocr_configs: Value::Array(Vec::new()),
            translate_prefs: Value::Null,
            ocr_prefs: Value::Null,
            appearance_prefs: Value::Null,
            history_prefs: Value::Null,
            shortcuts: Value::Null,
            network: Value::Null,
            experts: Value::Null,
            glossaries: Value::Null,
            scene_prefs: Value::Null,
            browser_prefs: Value::Null,
            webdav: Value::Null,
            external_api: Value::Null,
            cloud_tts: Value::Null,
            cache: default_cache(),
        }
    }
}

fn default_version() -> u32 {
    2
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopSettingsNotification {
    pub version: u32,
}

pub fn desktop_settings_changed_notification(
    settings: &DesktopSettings,
) -> DesktopSettingsNotification {
    DesktopSettingsNotification {
        version: settings.version,
    }
}

pub fn settings_file_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    settings_path(app)
}

fn settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|error| format!("无法解析配置目录: {error}"))?;
    Ok(dir.join(SETTINGS_FILE))
}

pub fn read_settings_snapshot(path: &Path) -> Result<DesktopSettings, String> {
    read_settings_file(path)
}

fn read_settings_file(path: &Path) -> Result<DesktopSettings, String> {
    if !path.exists() {
        return Ok(DesktopSettings::default());
    }
    let text = std::fs::read_to_string(path).map_err(|error| format!("无法读取设置: {error}"))?;
    serde_json::from_str(&text).map_err(|error| format!("设置文件损坏: {error}"))
}

fn write_settings_file(path: &Path, settings: &DesktopSettings) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("无法创建配置目录: {error}"))?;
    }
    let text = serde_json::to_string_pretty(settings)
        .map_err(|error| format!("无法序列化设置: {error}"))?;
    use std::io::Write;
    let parent = path.parent().ok_or("设置文件目录无效")?;
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "系统时间无效")?
        .as_nanos();
    let staged = parent.join(format!(
        ".desktop-settings-{}-{nonce}.tmp",
        std::process::id()
    ));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&staged)
        .map_err(|_| "无法暂存设置文件".to_string())?;
    let result = (|| {
        file.write_all(text.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|_| "无法写入设置文件".to_string())?;
        drop(file);
        std::fs::rename(&staged, path).map_err(|_| "无法替换设置文件".to_string())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&staged);
    }
    result
}

pub fn try_load_shortcut_specs(app: &tauri::AppHandle) -> Option<BoundShortcutSpecs> {
    let path = settings_path(app).ok()?;
    if !path.exists() {
        return None;
    }
    let settings = read_settings_file(&path).ok()?;
    Some(shortcut_specs_from_value(&settings.shortcuts))
}

pub fn is_unbound_shortcut_spec(spec: &str) -> bool {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return true;
    }
    if trimmed.eq_ignore_ascii_case("unbound") {
        return true;
    }
    trimmed == "无"
        || trimmed == "未设置"
        || trimmed == "未设置 / 无"
        || trimmed.starts_with("未设置")
}

pub fn shortcut_specs_from_value(value: &Value) -> BoundShortcutSpecs {
    const IDS: [&str; 9] = [
        "sc-summon",
        "sc-screenshot-trans",
        "sc-screenshot-ocr",
        "sc-selection",
        "sc-clipboard-trans",
        "sc-file-ocr",
        "sc-clipboard-ocr",
        "sc-silent-ocr",
        "sc-ocr-window",
    ];
    let defaults = default_shortcut_specs();
    let Some(rows) = value.as_array() else {
        return defaults;
    };
    if rows.len() != IDS.len()
        || IDS.iter().any(|id| {
            let matching: Vec<_> = rows
                .iter()
                .filter(|row| row.get("id").and_then(Value::as_str) == Some(*id))
                .collect();
            matching.len() != 1 || matching[0].get("keys").and_then(Value::as_str).is_none()
        })
    {
        return defaults;
    }
    let spec = |id: &str| {
        normalize_shortcut_spec(
            rows.iter()
                .find(|row| row.get("id").and_then(Value::as_str) == Some(id))
                .and_then(|row| row.get("keys"))
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )
    };
    BoundShortcutSpecs {
        summon: spec("sc-summon"),
        translate: spec("sc-screenshot-trans"),
        ocr: spec("sc-screenshot-ocr"),
        selection: spec("sc-selection"),
        clipboard_translate: spec("sc-clipboard-trans"),
        file_ocr: spec("sc-file-ocr"),
        clipboard_ocr: spec("sc-clipboard-ocr"),
        silent_screenshot_ocr: spec("sc-silent-ocr"),
        show_ocr_window: spec("sc-ocr-window"),
    }
}

fn normalize_shortcut_spec(raw: &str) -> String {
    if is_unbound_shortcut_spec(raw) {
        return String::new();
    }
    display_or_accel_to_spec(raw)
}

fn display_or_accel_to_spec(keys: &str) -> String {
    if keys.contains('+') {
        return keys.trim().to_string();
    }
    let mut mods = Vec::new();
    let mut primary = String::new();
    for token in keys.split_whitespace() {
        match token {
            "⌥" | "Alt" | "Option" => mods.push("Alt"),
            "⌃" | "Ctrl" | "Control" => mods.push("Control"),
            "⇧" | "Shift" => mods.push("Shift"),
            "⌘" | "Cmd" | "Command" | "Meta" | "Super" => mods.push("Meta"),
            other => primary = other.to_string(),
        }
    }
    if primary.is_empty() {
        return String::new();
    }
    let code = if primary == "Space" {
        "Space".to_string()
    } else if primary.len() == 1 && primary.chars().all(|ch| ch.is_ascii_alphabetic()) {
        format!("Key{}", primary.to_ascii_uppercase())
    } else if primary.len() == 1 && primary.chars().all(|ch| ch.is_ascii_digit()) {
        format!("Digit{primary}")
    } else {
        primary
    };
    let mut parts: Vec<String> = mods.into_iter().map(str::to_string).collect();
    parts.push(code);
    parts.join("+")
}

fn preserve_external_api_fields(incoming: &Value, previous: &Value) -> Value {
    if incoming.is_null() {
        return previous.clone();
    }
    let (Some(in_obj), Some(prev_obj)) = (incoming.as_object(), previous.as_object()) else {
        return incoming.clone();
    };
    let mut merged = in_obj.clone();
    for key in [
        "browserEnabled",
        "token",
        "mcpEnabled",
        "mcpRateLimitPerMinute",
    ] {
        if !merged.contains_key(key) {
            if let Some(value) = prev_obj.get(key) {
                merged.insert(key.to_string(), value.clone());
            }
        }
    }
    Value::Object(merged)
}

pub fn builtin_translation_type(id: &str) -> Option<&'static str> {
    match id {
        "builtin-google" => Some("google-free"),
        "builtin-microsoft" => Some("microsoft-free"),
        "builtin-index-translate" => Some("bilibili"),
        _ => None,
    }
}

pub fn ensure_builtin_providers(providers: &mut Value) {
    if providers.is_null() {
        *providers = Value::Array(Vec::new());
    }
    let Some(list) = providers.as_array_mut() else {
        return;
    };
    let enable = list.is_empty();
    let present: Vec<String> = list
        .iter()
        .filter_map(|item| item.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    for (id, kind, name, extra) in [
        (
            "builtin-google",
            "google-free",
            "谷歌翻译",
            serde_json::json!({ "endpoint": "https://translate.googleapis.com/translate_a/t" }),
        ),
        (
            "builtin-microsoft",
            "microsoft-free",
            "微软翻译",
            serde_json::json!({ "endpoint": "https://edge.microsoft.com/translate/translatetext" }),
        ),
        (
            "builtin-index-translate",
            "bilibili",
            "哔哩翻译",
            serde_json::json!({
                "baseUrl": "https://index-translate.bilibili.com/v1",
                "model": "Index-Translate-35B-A3B"
            }),
        ),
    ] {
        if present.iter().any(|item| item == id) {
            continue;
        }
        let mut value = serde_json::json!({
            "id": id,
            "type": kind,
            "name": name,
            "enabled": enable,
            "status": if enable { "ready" } else { "disabled" },
            "builtin": true,
            "requestMode": "auto",
            "isDefault": false,
        });
        if let (Some(target), Some(fields)) = (value.as_object_mut(), extra.as_object()) {
            for (key, field) in fields {
                target.insert(key.clone(), field.clone());
            }
        }
        list.push(value);
    }
}

pub fn load_settings_hydrated_from_path(path: &Path) -> Result<DesktopSettings, String> {
    let mut settings = read_settings_file(path)?;
    if settings.cache.is_null() {
        settings.cache = default_cache();
    }
    ensure_builtin_providers(&mut settings.providers);
    crate::content::migrate_settings(
        &mut settings.experts,
        &mut settings.glossaries,
        &mut settings.scene_prefs,
        &settings.providers,
    );
    settings.config_revision = effective_revision_for_disk(path, &settings);
    Ok(settings)
}

pub fn write_settings_with_new_revision(
    path: &Path,
    settings: &mut DesktopSettings,
) -> Result<String, String> {
    settings.version = default_version();
    ensure_builtin_providers(&mut settings.providers);
    let next_rev = next_config_revision();
    settings.config_revision = next_rev.clone();
    write_settings_file(path, settings)?;
    Ok(next_rev)
}

pub fn validate_and_apply_desktop_save_at_path(
    path: &Path,
    mut settings: DesktopSettings,
    base_revision: Option<&str>,
) -> Result<(DesktopSettings, DesktopSettings), String> {
    let old_settings = read_settings_file(path)?;
    let current_rev = effective_revision_for_disk(path, &old_settings);
    let explicit_base = base_revision.map(str::trim).filter(|s| !s.is_empty());
    let settings_base = Some(settings.config_revision.trim()).filter(|s| !s.is_empty());
    if let (Some(b1), Some(b2)) = (explicit_base, settings_base) {
        if b1 != b2 {
            return Err(format!(
                "revision_conflict: 基准修订不一致 (currentRevision={current_rev})"
            ));
        }
    }
    let provided = explicit_base.or(settings_base).ok_or_else(|| {
        format!("precondition_required: 缺少配置基准修订 (currentRevision={current_rev})")
    })?;
    if !is_valid_config_revision(provided) || provided != current_rev {
        return Err(format!(
            "revision_conflict: 配置修订已变化，请重新加载后再保存 (currentRevision={current_rev})"
        ));
    }

    settings.webdav = keep_if_null(&settings.webdav, &old_settings.webdav);
    settings.browser_prefs = keep_if_null(&settings.browser_prefs, &old_settings.browser_prefs);
    settings.external_api =
        preserve_external_api_fields(&settings.external_api, &old_settings.external_api);
    settings.cloud_tts = keep_if_null(&settings.cloud_tts, &old_settings.cloud_tts);
    settings.cache = keep_cache_if_omitted(&settings.cache, &old_settings.cache);
    write_settings_with_new_revision(path, &mut settings)?;
    Ok((old_settings, settings))
}

pub fn load_settings_hydrated(app: &tauri::AppHandle) -> Result<DesktopSettings, String> {
    let _guard = SETTINGS_IO.lock().map_err(|_| "设置存储暂不可用")?;
    let path = resolve_settings_path(Some(app))?;
    load_settings_hydrated_from_path(&path)
}

#[tauri::command]
pub fn load_desktop_settings(app: tauri::AppHandle) -> Result<DesktopSettings, String> {
    load_settings_hydrated(&app)
}

pub fn save_desktop_settings_inner(
    app: &tauri::AppHandle,
    settings: DesktopSettings,
    base_revision: Option<String>,
) -> Result<DesktopSettings, String> {
    let _guard = SETTINGS_IO.lock().map_err(|_| "设置存储暂不可用")?;
    let path = resolve_settings_path(Some(app))?;
    let (old_settings, settings) =
        validate_and_apply_desktop_save_at_path(&path, settings, base_revision.as_deref())?;
    let previous_days =
        crate::history_store::retention_days_from_prefs(&old_settings.history_prefs);
    let next_days = crate::history_store::retention_days_from_prefs(&settings.history_prefs);
    if next_days != previous_days {
        if let Some(days) = next_days {
            if let Err(error) = crate::history_store::prune_history_on_retention_change(app, days) {
                return match write_settings_file(&path, &old_settings) {
                    Ok(()) => Err(format!("历史清理失败，设置未更改：{error}")),
                    Err(rollback) => {
                        Err(format!("历史清理失败：{error}；设置恢复失败：{rollback}"))
                    }
                };
            }
        }
    }

    let notification = desktop_settings_changed_notification(&settings);
    let _ = app.emit("desktop-settings-changed", &notification);
    Ok(settings)
}

#[tauri::command]
pub fn save_desktop_settings(
    app: tauri::AppHandle,
    settings: DesktopSettings,
    base_revision: Option<String>,
) -> Result<DesktopSettings, String> {
    save_desktop_settings_inner(&app, settings, base_revision)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentImportResult {
    pub message: String,
    pub settings: DesktopSettings,
}

#[tauri::command]
pub fn export_content(app: tauri::AppHandle, kind: String) -> Result<String, String> {
    let settings = load_settings_hydrated(&app)?;
    crate::content::export_content(
        &kind,
        &settings.experts,
        &settings.glossaries,
        &settings.scene_prefs,
        &settings.providers,
    )
}

#[tauri::command]
pub fn import_content(
    app: tauri::AppHandle,
    kind: String,
    text: String,
) -> Result<ContentImportResult, String> {
    let mut settings = load_settings_hydrated(&app)?;
    let message = crate::content::apply_import(
        &kind,
        &text,
        &mut settings.experts,
        &mut settings.glossaries,
        &mut settings.scene_prefs,
        &mut settings.providers,
    )?;
    let settings = save_desktop_settings_inner(&app, settings, None)?;
    Ok(ContentImportResult { message, settings })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn shortcut_rows() -> Value {
        json!([
            { "id": "sc-summon", "keys": "Alt+Space" },
            { "id": "sc-screenshot-trans", "keys": "Alt+KeyS" },
            { "id": "sc-screenshot-ocr", "keys": "Alt+KeyO" },
            { "id": "sc-selection", "keys": "Alt+KeyD" },
            { "id": "sc-clipboard-trans", "keys": "" },
            { "id": "sc-file-ocr", "keys": "" },
            { "id": "sc-clipboard-ocr", "keys": "" },
            { "id": "sc-silent-ocr", "keys": "" },
            { "id": "sc-ocr-window", "keys": "" },
        ])
    }

    #[test]
    fn current_shortcut_rows_round_trip_and_preserve_empty_bindings() {
        let mut rows = shortcut_rows();
        rows[0]["keys"] = json!("");
        rows[4]["keys"] = json!("Control+Alt+KeyT");
        rows[5]["keys"] = json!("Control+Alt+KeyF");
        rows[6]["keys"] = json!("Control+Alt+KeyC");
        rows[7]["keys"] = json!("Control+Alt+KeyS");
        rows[8]["keys"] = json!("Control+Alt+KeyW");
        let bound = shortcut_specs_from_value(&rows);
        assert!(bound.summon.is_empty());
        assert_eq!(bound.clipboard_translate, "Control+Alt+KeyT");
        assert_eq!(bound.file_ocr, "Control+Alt+KeyF");
        assert_eq!(bound.clipboard_ocr, "Control+Alt+KeyC");
        assert_eq!(bound.silent_screenshot_ocr, "Control+Alt+KeyS");
        assert_eq!(bound.show_ocr_window, "Control+Alt+KeyW");
        assert_eq!(
            serde_json::from_value::<BoundShortcutSpecs>(serde_json::to_value(&bound).unwrap())
                .unwrap(),
            bound
        );
    }

    #[test]
    fn unset_or_invalid_shortcut_structure_uses_complete_defaults() {
        let expected = default_shortcut_specs();
        assert_eq!(shortcut_specs_from_value(&Value::Null), expected);
        let mut rows = shortcut_rows();
        rows[1]["id"] = rows[0]["id"].clone();
        assert_eq!(shortcut_specs_from_value(&rows), expected);
        rows = shortcut_rows();
        rows[5]["keys"] = json!(true);
        assert_eq!(shortcut_specs_from_value(&rows), expected);
    }

    #[test]
    fn test_desktop_settings_changed_notification_has_no_secrets() {
        let settings = DesktopSettings {
            version: 2,
            providers: json!([{ "id": "p1", "apiKey": "sk-123" }]),
            ocr_configs: json!([{ "id": "o1", "apiKey": "sk-456", "headersJson": "{\"k\":\"v\"}" }]),
            network: json!({ "proxyPassword": "secret-pass" }),
            ..Default::default()
        };
        let notif = desktop_settings_changed_notification(&settings);
        let val = serde_json::to_value(&notif).unwrap();
        assert_eq!(val, json!({ "version": 2 }));
        assert!(val.get("apiKey").is_none());
        assert!(val.get("headersJson").is_none());
        assert!(val.get("providers").is_none());
        assert!(val.get("ocrConfigs").is_none());
        assert!(val.get("network").is_none());
    }

    #[test]
    fn omitted_cache_and_webdav_keep_existing_values() {
        let previous = DesktopSettings {
            cache: json!({"enabled": true, "maxEntries": 80, "ttlHours": 12}),
            webdav: json!({"url": "https://dav.example.com/LexHalo/", "username": "alice"}),
            external_api: json!({"enabled": true}),
            cloud_tts: json!({"enabled": true, "region": "eastasia"}),
            ..DesktopSettings::default()
        };
        let incoming = DesktopSettings::default();
        assert_eq!(
            keep_cache_if_omitted(&Value::Null, &previous.cache),
            previous.cache
        );
        assert_eq!(incoming.cache, default_cache());
        assert_eq!(
            keep_if_null(&incoming.webdav, &previous.webdav),
            previous.webdav
        );
        assert_eq!(
            keep_if_null(&incoming.external_api, &previous.external_api),
            previous.external_api
        );
        assert_eq!(
            keep_if_null(&incoming.cloud_tts, &previous.cloud_tts),
            previous.cloud_tts
        );

        let explicit_cache = json!({"enabled": false, "maxEntries": 10, "ttlHours": 1});
        assert_eq!(
            keep_cache_if_omitted(&explicit_cache, &previous.cache),
            explicit_cache
        );
    }

    #[test]
    fn settings_file_replacement_is_private_and_valid() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory =
            std::env::temp_dir().join(format!("lexhalo-settings-{}-{nonce}", std::process::id()));
        let path = directory.join("settings.json");
        let mut settings = DesktopSettings::default();
        settings.ocr_configs = json!([{"id":"before"}]);
        write_settings_file(&path, &settings).unwrap();
        settings.ocr_configs = json!([{"id":"after"}]);
        write_settings_file(&path, &settings).unwrap();
        assert_eq!(
            read_settings_file(&path).unwrap().ocr_configs,
            settings.ocr_configs
        );
        assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn test_settings_roundtrip_all_credential_fields() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "lexhalo-settings-rt-{}-{nonce}",
            std::process::id()
        ));
        let path = directory.join("settings.json");

        let settings = DesktopSettings {
            version: 2,
            providers: json!([
                {
                    "id": "p1",
                    "type": "openai",
                    "apiKey": "sk-prov-secret-123",
                    "authKey": "prov-auth-key"
                },
                {
                    "id": "p2",
                    "type": "tencent-tmt",
                    "secretId": "tmt-sec-id",
                    "secretKey": "tmt-sec-key"
                }
            ]),
            ocr_configs: json!([
                {
                    "id": "o1",
                    "type": "custom-http",
                    "apiKey": "ocr-secret-key",
                    "headersJson": "{\"Authorization\":\"Bearer custom-token\"}"
                }
            ]),
            cloud_tts: json!({
                "apiKey": "azure-speech-key",
                "region": "eastasia"
            }),
            webdav: json!({
                "url": "https://dav.example.com",
                "username": "user",
                "password": "dav-secret-password"
            }),
            network: json!({
                "proxyMode": "custom",
                "proxyHost": "127.0.0.1",
                "proxyPort": 7890,
                "proxyUsername": "proxy-user",
                "proxyPassword": "proxy-secret-password"
            }),
            external_api: json!({
                "token": "api-token-hex-value-12345678",
                "enabled": true
            }),
            ..DesktopSettings::default()
        };

        write_settings_file(&path, &settings).unwrap();
        let loaded = read_settings_file(&path).unwrap();

        assert_eq!(loaded.providers[0]["apiKey"], "sk-prov-secret-123");
        assert_eq!(loaded.providers[0]["authKey"], "prov-auth-key");
        assert_eq!(loaded.providers[1]["secretId"], "tmt-sec-id");
        assert_eq!(loaded.providers[1]["secretKey"], "tmt-sec-key");
        assert_eq!(loaded.ocr_configs[0]["apiKey"], "ocr-secret-key");
        assert_eq!(
            loaded.ocr_configs[0]["headersJson"],
            "{\"Authorization\":\"Bearer custom-token\"}"
        );
        assert_eq!(loaded.cloud_tts["apiKey"], "azure-speech-key");
        assert_eq!(loaded.webdav["password"], "dav-secret-password");
        assert_eq!(loaded.network["proxyPassword"], "proxy-secret-password");
        assert_eq!(loaded.external_api["token"], "api-token-hex-value-12345678");

        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn test_settings_empty_fields_cleared() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "lexhalo-settings-clear-{}-{nonce}",
            std::process::id()
        ));
        let path = directory.join("settings.json");

        let mut settings = DesktopSettings {
            version: 2,
            providers: json!([
                { "id": "p1", "apiKey": "sk-secret" }
            ]),
            webdav: json!({
                "password": "old-password"
            }),
            network: json!({
                "proxyPassword": "old-proxy-pass"
            }),
            external_api: json!({
                "token": "old-token"
            }),
            cloud_tts: json!({
                "apiKey": "old-tts-key"
            }),
            ..DesktopSettings::default()
        };
        write_settings_file(&path, &settings).unwrap();

        // Clear values to empty strings
        settings.providers = json!([
            { "id": "p1", "apiKey": "" }
        ]);
        settings.webdav = json!({
            "password": ""
        });
        settings.network = json!({
            "proxyPassword": ""
        });
        settings.external_api = json!({
            "token": ""
        });
        settings.cloud_tts = json!({
            "apiKey": ""
        });
        write_settings_file(&path, &settings).unwrap();

        let loaded = read_settings_file(&path).unwrap();
        assert_eq!(loaded.providers[0]["apiKey"], "");
        assert_eq!(loaded.webdav["password"], "");
        assert_eq!(loaded.network["proxyPassword"], "");
        assert_eq!(loaded.external_api["token"], "");
        assert_eq!(loaded.cloud_tts["apiKey"], "");

        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn keyless_builtins_fill_an_empty_list_and_append_when_missing() {
        let mut empty = serde_json::json!([]);
        ensure_builtin_providers(&mut empty);
        let seeded = empty.as_array().unwrap();
        assert_eq!(seeded.len(), 3);
        assert_eq!(seeded[0]["id"], "builtin-google");
        assert_eq!(seeded[0]["type"], "google-free");
        assert_eq!(seeded[0]["name"], "谷歌翻译");
        assert_eq!(seeded[0]["enabled"], true);
        assert_eq!(seeded[1]["name"], "微软翻译");
        assert_eq!(seeded[1]["enabled"], true);
        assert_eq!(seeded[2]["id"], "builtin-index-translate");
        assert_eq!(seeded[2]["type"], "bilibili");
        assert_eq!(seeded[2]["model"], "Index-Translate-35B-A3B");
        assert_eq!(seeded[2]["enabled"], true);

        let mut existing = serde_json::json!([
            {"id":"p1","type":"openai","name":"自建","enabled":true},
            {"id":"builtin-microsoft","type":"microsoft-free","name":"微软翻译","enabled":false}
        ]);
        ensure_builtin_providers(&mut existing);
        let list = existing.as_array().unwrap();
        assert_eq!(list[0]["id"], "p1");
        assert_eq!(list[1]["id"], "builtin-microsoft");
        assert_eq!(list[1]["enabled"], false);
        assert_eq!(list[2]["id"], "builtin-google");
        assert_eq!(list[2]["enabled"], false);
        assert_eq!(list[3]["id"], "builtin-index-translate");
        assert_eq!(list[3]["enabled"], false);
        ensure_builtin_providers(&mut existing);
        assert_eq!(existing.as_array().unwrap().len(), 4);
    }
}
