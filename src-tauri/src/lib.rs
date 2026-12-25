pub mod backup;
mod native;
pub mod subtitles;
pub mod updater;
#[cfg(feature = "desktop")]
pub mod updater_http;
pub mod vocab;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const MAX_INPUT_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Capabilities {
    pub translation: bool,
    pub capture: bool,
    pub ocr: bool,
    pub selection: bool,
}

impl Default for Capabilities {
    fn default() -> Self {
        Self {
            translation: false,
            capture: false,
            ocr: false,
            selection: false,
        }
    }
}

fn current_capabilities() -> Capabilities {
    Capabilities {
        translation: cfg!(feature = "desktop"),
        capture: cfg!(feature = "desktop"),
        ocr: cfg!(all(
            feature = "desktop",
            any(target_os = "macos", target_os = "windows")
        )),
        selection: cfg!(all(
            feature = "desktop",
            any(target_os = "macos", target_os = "windows")
        )),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AppInfo {
    pub name: String,
    pub version: String,
    pub platform: String,
    pub capabilities: Capabilities,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AppError {
    pub code: String,
    pub message: String,
}

impl AppError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for AppError {}

pub fn get_app_info() -> AppInfo {
    AppInfo {
        name: "LexHalo".to_owned(),
        version: env!("LEXHALO_VERSION").to_owned(),
        platform: native::target_platform().to_owned(),
        capabilities: current_capabilities(),
    }
}

/// Dispatch shared by the CLI and Tauri. Keep this small until real engine
/// capabilities have an explicit contract and platform implementation.
pub fn dispatch(command: &str) -> Result<AppInfo, AppError> {
    match command {
        "get_app_info" => Ok(get_app_info()),
        _ => Err(AppError::new(
            "unknown_command",
            format!("unknown command: {command}"),
        )),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CliRequest {
    command: String,
}

/// Parse and dispatch one CLI request. This is public for focused boundary
/// tests while the wire response remains owned by the CLI binary.
pub fn dispatch_cli_input(input: &[u8]) -> Result<AppInfo, AppError> {
    if input.len() > MAX_INPUT_BYTES {
        return Err(AppError::new(
            "input_too_large",
            format!("request exceeds {MAX_INPUT_BYTES} bytes"),
        ));
    }

    let value: Value = serde_json::from_slice(input)
        .map_err(|error| AppError::new("invalid_json", format!("invalid JSON request: {error}")))?;
    let request: CliRequest = serde_json::from_value(value).map_err(|error| {
        AppError::new(
            "invalid_request",
            format!("request must be an object with a string command: {error}"),
        )
    })?;
    let mut info = dispatch(&request.command)?;
    // stdin CLI is not the desktop capture runtime, even if this crate was
    // compiled with `desktop` due to Cargo feature unification.
    info.capabilities = Capabilities::default();
    Ok(info)
}

#[cfg(feature = "desktop")]
mod lang_map;
#[cfg(feature = "desktop")]
mod net;
#[cfg(feature = "desktop")]
mod ocr_cloud;

#[cfg(feature = "desktop")]
mod autolaunch;
#[cfg(feature = "desktop")]
pub mod browser;
#[cfg(feature = "desktop")]
mod capture;
#[cfg(feature = "desktop")]
pub mod content;
#[cfg(feature = "desktop")]
pub mod desktop_store;
#[cfg(feature = "desktop")]
mod diagnose;
#[cfg(feature = "desktop")]
mod external_api;
#[cfg(feature = "desktop")]
mod history_store;
#[cfg(feature = "desktop")]
pub mod persist_cache;
#[cfg(feature = "desktop")]
mod status_bar;
#[cfg(feature = "desktop")]
pub mod translate;

#[cfg(all(feature = "desktop", has_reading_module))]
pub mod reading;

#[cfg(all(feature = "desktop", has_reading_module))]
pub use reading::cloud_tts;

#[cfg(all(feature = "desktop", not(has_reading_module)))]
mod reading {
    use super::AppError;

    #[tauri::command]
    pub fn speech_voices() -> Result<Vec<serde_json::Value>, AppError> {
        Err(AppError::new(
            "not_implemented",
            "Reading module pending drop",
        ))
    }
    #[tauri::command]
    pub fn speak_text(request: serde_json::Value) -> Result<serde_json::Value, AppError> {
        let _ = request;
        Err(AppError::new(
            "not_implemented",
            "Reading module pending drop",
        ))
    }
    #[tauri::command]
    pub fn stop_speech(playback_id: Option<String>) -> Result<(), AppError> {
        let _ = playback_id;
        Ok(())
    }
    #[tauri::command]
    pub fn speech_status() -> Result<serde_json::Value, AppError> {
        Ok(serde_json::json!({ "speaking": false }))
    }
    #[tauri::command]
    pub fn detect_language(text: String) -> Result<serde_json::Value, AppError> {
        let _ = text;
        Err(AppError::new(
            "not_implemented",
            "Reading module pending drop",
        ))
    }
    #[tauri::command]
    pub fn lookup_dictionary(
        request: serde_json::Value,
    ) -> Result<Vec<serde_json::Value>, AppError> {
        let _ = request;
        Err(AppError::new(
            "not_implemented",
            "Reading module pending drop",
        ))
    }
    #[tauri::command]
    pub fn open_reading_link(url: String) -> Result<(), AppError> {
        let _ = url;
        Err(AppError::new(
            "not_implemented",
            "Reading module pending drop",
        ))
    }
    pub fn cleanup_speech() {}
}

#[cfg(all(feature = "desktop", has_media_module))]
mod media;

#[cfg(all(feature = "desktop", not(has_media_module)))]
mod media {
    use super::AppError;

    #[tauri::command]
    pub fn normalize_import_image(data_url: String) -> Result<serde_json::Value, AppError> {
        let _ = data_url;
        Err(AppError::new(
            "not_implemented",
            "Media module pending drop",
        ))
    }
    #[tauri::command]
    pub fn pick_import_images(
        _window: tauri::WebviewWindow,
    ) -> Result<Vec<serde_json::Value>, AppError> {
        Err(AppError::new(
            "not_implemented",
            "Media module pending drop",
        ))
    }
    #[tauri::command]
    pub fn read_clipboard_image() -> Result<serde_json::Value, AppError> {
        Err(AppError::new(
            "not_implemented",
            "Media module pending drop",
        ))
    }
    #[tauri::command]
    pub fn read_clipboard_text() -> Result<String, AppError> {
        Err(AppError::new(
            "not_implemented",
            "Media module pending drop",
        ))
    }
    #[tauri::command]
    pub fn write_clipboard_text(text: String) -> Result<(), AppError> {
        let _ = text;
        Err(AppError::new(
            "not_implemented",
            "Media module pending drop",
        ))
    }
    #[tauri::command]
    pub fn recognize_qr(image_data_url: String) -> Result<serde_json::Value, AppError> {
        let _ = image_data_url;
        Err(AppError::new(
            "not_implemented",
            "Media module pending drop",
        ))
    }
}

#[cfg(feature = "desktop")]
pub mod desktop {
    use super::{dispatch, AppError, AppInfo};
    use crate::capture::{self, CaptureState};
    use std::sync::Arc;
    use tauri::{Emitter, Manager};

    #[tauri::command]
    pub fn engine(command: String) -> Result<AppInfo, AppError> {
        dispatch(&command)
    }

    #[cfg(has_reading_module)]
    #[tauri::command]
    async fn lookup_dictionary(
        app: tauri::AppHandle,
        mut request: crate::reading::LookupDictionaryRequest,
    ) -> Result<Vec<crate::reading::DictionaryEntry>, String> {
        if request.allow_online && request.network.is_none() {
            request.network = Some(
                tauri::async_runtime::spawn_blocking(move || {
                    crate::desktop_store::load_settings_hydrated(&app)
                        .map(|settings| settings.network)
                })
                .await
                .map_err(|error| error.to_string())??,
            );
        }
        crate::reading::execute_dictionary_lookup(request).await
    }

    #[cfg(not(has_reading_module))]
    #[tauri::command]
    fn lookup_dictionary(
        request: serde_json::Value,
    ) -> Result<Vec<serde_json::Value>, crate::AppError> {
        crate::reading::lookup_dictionary(request)
    }

    #[cfg(has_reading_module)]
    #[tauri::command]
    async fn speech_voices(
        app: tauri::AppHandle,
        cloud: Option<crate::cloud_tts::CloudTtsConfig>,
    ) -> Result<Vec<crate::reading::SpeechVoice>, String> {
        if let Some(mut cfg) = cloud {
            if cfg.enabled || !cfg.region.trim().is_empty() {
                let mut network_snap = None;
                if let Ok(settings) = crate::desktop_store::load_settings_hydrated(&app) {
                    if let Ok(snap) = serde_json::from_value::<crate::net::NetworkSnapshot>(
                        settings.network.clone(),
                    ) {
                        network_snap = Some(snap);
                    }
                    if cfg.api_key.is_none()
                        || cfg.api_key.as_deref().unwrap_or("").trim().is_empty()
                    {
                        if let Some(key) = crate::cloud_tts::extract_api_key_from_values(
                            &settings.cloud_tts,
                            &settings.translate_prefs,
                        ) {
                            cfg.api_key = Some(key);
                        }
                    }
                }
                return crate::cloud_tts::list_azure_voices(&cfg, network_snap.as_ref()).await;
            }
        }
        crate::reading::speech_voices().await
    }

    #[cfg(not(has_reading_module))]
    #[tauri::command]
    fn speech_voices() -> Result<Vec<serde_json::Value>, crate::AppError> {
        crate::reading::speech_voices()
    }

    #[cfg(has_reading_module)]
    #[tauri::command]
    async fn speak_text(
        app: tauri::AppHandle,
        request: crate::reading::SpeakTextRequest,
    ) -> Result<crate::reading::SpeakTextResponse, String> {
        let mut network_snap = None;
        let mut cloud_config = None;
        if let Ok(settings) = crate::desktop_store::load_settings_hydrated(&app) {
            if let Ok(snap) =
                serde_json::from_value::<crate::net::NetworkSnapshot>(settings.network.clone())
            {
                network_snap = Some(snap);
            }
            cloud_config = crate::cloud_tts::extract_cloud_tts_from_values(
                &settings.cloud_tts,
                &settings.translate_prefs,
            );
        }
        crate::reading::execute_speak_text(request, cloud_config.as_ref(), network_snap.as_ref())
            .await
    }

    #[cfg(not(has_reading_module))]
    #[tauri::command]
    fn speak_text(request: serde_json::Value) -> Result<serde_json::Value, crate::AppError> {
        crate::reading::speak_text(request)
    }

    #[derive(Default)]
    struct UpdateInner {
        current_generation: u64,
        active_cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
        active_download_cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
        verified_version: Option<String>,
        last_outcome: Option<crate::updater::UpdateCheckOutcome>,
        pending_auto_check: bool,
        release_opening: bool,
        installing: bool,
    }

    #[derive(Debug, Clone, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct UpdateStatusSnapshot {
        pub outcome: Option<crate::updater::UpdateCheckOutcome>,
        pub checking: bool,
        pub installing: bool,
        pub auto_check_requested: bool,
    }

    pub struct UpdateState {
        inner: std::sync::Mutex<UpdateInner>,
    }

    impl Default for UpdateState {
        fn default() -> Self {
            Self {
                inner: std::sync::Mutex::new(UpdateInner::default()),
            }
        }
    }

    pub struct ReleaseOpenGuard {
        state: std::sync::Arc<UpdateState>,
    }

    impl Drop for ReleaseOpenGuard {
        fn drop(&mut self) {
            self.state.finish_release_open();
        }
    }

    pub struct InstallGuard {
        state: std::sync::Arc<UpdateState>,
    }

    impl Drop for InstallGuard {
        fn drop(&mut self) {
            self.state.finish_install();
        }
    }

    pub struct InstallLease {
        pub target_version: String,
        pub cancel: Arc<std::sync::atomic::AtomicBool>,
        pub _guard: InstallGuard,
    }

    impl UpdateState {
        pub fn begin_check(&self) -> (u64, std::sync::Arc<std::sync::atomic::AtomicBool>) {
            let mut inner = self.inner.lock().unwrap();
            inner.current_generation += 1;
            let id = inner.current_generation;
            if let Some(prev_cancel) = inner.active_cancel.take() {
                prev_cancel.store(true, std::sync::atomic::Ordering::SeqCst);
            }
            let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            inner.active_cancel = Some(std::sync::Arc::clone(&cancel));
            inner.verified_version = None;
            inner.pending_auto_check = false;
            (id, cancel)
        }

        pub fn begin_background_check(
            &self,
        ) -> Option<(u64, std::sync::Arc<std::sync::atomic::AtomicBool>)> {
            let mut inner = self.inner.lock().unwrap();
            if inner.active_cancel.is_some() || inner.installing || inner.current_generation > 0 {
                return None;
            }
            inner.current_generation += 1;
            let id = inner.current_generation;
            let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            inner.active_cancel = Some(std::sync::Arc::clone(&cancel));
            Some((id, cancel))
        }

        pub fn cancel_current(&self) {
            let mut inner = self.inner.lock().unwrap();
            if let Some(cancel) = inner.active_cancel.take() {
                cancel.store(true, std::sync::atomic::Ordering::SeqCst);
            }
            if let Some(dl_cancel) = inner.active_download_cancel.take() {
                dl_cancel.store(true, std::sync::atomic::Ordering::SeqCst);
            }
            if !inner.installing {
                inner.verified_version = None;
                inner.last_outcome = None;
            }
        }

        pub fn request_auto_check(&self) {
            let mut inner = self.inner.lock().unwrap();
            if inner.verified_version.is_none() && !inner.installing {
                inner.pending_auto_check = true;
            }
        }

        pub fn take_status_snapshot(&self) -> UpdateStatusSnapshot {
            let mut inner = self.inner.lock().unwrap();
            let auto_check_requested = inner.pending_auto_check;
            inner.pending_auto_check = false;
            UpdateStatusSnapshot {
                outcome: inner.last_outcome.clone(),
                checking: inner.active_cancel.is_some(),
                installing: inner.installing,
                auto_check_requested,
            }
        }

        pub fn finish_check(
            &self,
            id: u64,
            status: crate::updater::UpdateStatus,
            verified_version: Option<String>,
        ) -> bool {
            let mut inner = self.inner.lock().unwrap();
            if inner.current_generation != id {
                return false;
            }
            let is_active = match &inner.active_cancel {
                Some(cancel) => !cancel.load(std::sync::atomic::Ordering::SeqCst),
                None => false,
            };
            if !is_active {
                inner.verified_version = None;
                inner.active_cancel = None;
                return false;
            }
            inner.active_cancel = None;
            if status == crate::updater::UpdateStatus::UpdateAvailable {
                inner.verified_version = verified_version;
            } else {
                inner.verified_version = None;
            }
            true
        }

        pub fn finish_check_outcome(
            &self,
            id: u64,
            outcome: &crate::updater::UpdateCheckOutcome,
            silent_on_error: bool,
        ) -> bool {
            let mut inner = self.inner.lock().unwrap();
            if inner.current_generation != id {
                return false;
            }
            let is_active = match &inner.active_cancel {
                Some(cancel) => !cancel.load(std::sync::atomic::Ordering::SeqCst),
                None => false,
            };
            if !is_active {
                inner.verified_version = None;
                inner.active_cancel = None;
                return false;
            }
            inner.active_cancel = None;
            if outcome.status == crate::updater::UpdateStatus::UpdateAvailable {
                inner.verified_version = outcome.target_version.clone();
                inner.last_outcome = Some(outcome.clone());
            } else {
                inner.verified_version = None;
                if !silent_on_error || outcome.status == crate::updater::UpdateStatus::NoUpdate {
                    inner.last_outcome = Some(outcome.clone());
                }
            }
            true
        }

        pub fn is_current(&self, id: u64) -> bool {
            let inner = self.inner.lock().unwrap();
            if inner.current_generation != id {
                return false;
            }
            match &inner.active_cancel {
                Some(cancel) => !cancel.load(std::sync::atomic::Ordering::SeqCst),
                None => false,
            }
        }

        pub fn has_verified_update(&self) -> bool {
            let inner = self.inner.lock().unwrap();
            inner.verified_version.is_some()
        }

        pub fn get_verified_version(&self) -> Option<String> {
            let inner = self.inner.lock().unwrap();
            inner.verified_version.clone()
        }

        pub fn acquire_release_open(
            self: &std::sync::Arc<Self>,
        ) -> Result<ReleaseOpenGuard, crate::AppError> {
            let mut inner = self.inner.lock().unwrap();
            if inner.verified_version.is_none() {
                return Err(crate::AppError::new(
                    "no_verified_update",
                    "当前无已通过校验的可安装新版本",
                ));
            }
            if inner.release_opening {
                return Err(crate::AppError::new(
                    "already_opening",
                    "发布页已在打开中，请勿重复操作",
                ));
            }
            inner.release_opening = true;
            Ok(ReleaseOpenGuard {
                state: std::sync::Arc::clone(self),
            })
        }

        pub fn finish_release_open(&self) {
            let mut inner = self.inner.lock().unwrap();
            inner.release_opening = false;
        }

        pub fn acquire_install(self: &Arc<Self>) -> Result<InstallLease, AppError> {
            let mut inner = self.inner.lock().unwrap();
            let Some(version) = inner.verified_version.clone() else {
                return Err(crate::AppError::new(
                    "no_verified_update",
                    "当前无已通过校验的可安装新版本",
                ));
            };
            if inner.installing {
                return Err(crate::AppError::new(
                    "already_installing",
                    "正在下载或安装更新，请勿重复操作",
                ));
            }
            let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
            inner.installing = true;
            inner.active_download_cancel = Some(Arc::clone(&cancel));
            Ok(InstallLease {
                target_version: version,
                cancel,
                _guard: InstallGuard {
                    state: Arc::clone(self),
                },
            })
        }

        pub fn finish_install(&self) {
            let mut inner = self.inner.lock().unwrap();
            inner.installing = false;
            inner.active_download_cancel = None;
        }
    }

    fn load_update_network_snapshot(
        app: &tauri::AppHandle,
    ) -> Result<crate::net::NetworkSnapshot, String> {
        let settings = match crate::desktop_store::load_settings_hydrated(app) {
            Ok(s) => s,
            Err(e) => return Err(format!("读取网络配置失败: {e}")),
        };
        if settings.network.is_null() {
            return Ok(crate::net::NetworkSnapshot::default());
        }
        match serde_json::from_value(settings.network) {
            Ok(snap) => Ok(snap),
            Err(e) => Err(format!("解析网络配置失败: {e}")),
        }
    }

    pub async fn execute_open_app_update_release<F, R>(
        state: &std::sync::Arc<UpdateState>,
        resolve_url: R,
        opener: F,
    ) -> Result<String, crate::AppError>
    where
        F: FnOnce(&str) -> Result<(), String>,
        R: FnOnce() -> Result<url::Url, String>,
    {
        let _guard = state.acquire_release_open()?;

        let valid_url =
            resolve_url().map_err(|msg| crate::AppError::new("invalid_release_url", msg))?;

        opener(valid_url.as_str()).map_err(|msg| crate::AppError::new("open_failed", msg))?;

        Ok(valid_url.to_string())
    }

    async fn run_update_check_core(
        app: &tauri::AppHandle,
        state: &std::sync::Arc<UpdateState>,
        id: u64,
        cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
        silent_on_error: bool,
    ) -> crate::updater::UpdateCheckOutcome {
        let current_version = env!("LEXHALO_VERSION");

        let manifest_url = option_env!("LEXHALO_UPDATE_MANIFEST_URL");
        let public_key = option_env!("LEXHALO_UPDATE_PUBLIC_KEY");

        // 1. 解析更新源配置：优先使用编译期签名更新源；未配置时默认使用 GitHub Releases；部分或无效配置提前失败。
        let update_source = match crate::updater_http::resolve_update_source(
            manifest_url,
            public_key,
            Some(crate::updater::DEFAULT_GITHUB_RELEASES_API_URL),
            current_version,
        ) {
            Ok(source) => source,
            Err(outcome) => {
                state.finish_check_outcome(id, &outcome, silent_on_error);
                return outcome;
            }
        };

        // 2. 读取网络配置：读取失败必须 fail closed，保持当前版本并阻断网络，不静默回退。
        let network_snap = match load_update_network_snapshot(app) {
            Ok(snap) => snap,
            Err(message) => {
                let outcome = crate::updater::UpdateCheckOutcome {
                    status: crate::updater::UpdateStatus::UpdateFailed,
                    message,
                    current_version: current_version.to_string(),
                    target_version: None,
                    release_url_available: false,
                };
                state.finish_check_outcome(id, &outcome, silent_on_error);
                return outcome;
            }
        };

        // 3. 构建客户端：代理无效或初始化失败必须显式报错，严禁静默 fallback 到系统代理。
        let client = match crate::updater_http::build_updater_client(Some(&network_snap)) {
            Ok(c) => c,
            Err(e) => {
                let outcome = crate::updater::UpdateCheckOutcome {
                    status: crate::updater::UpdateStatus::UpdateFailed,
                    message: e,
                    current_version: current_version.to_string(),
                    target_version: None,
                    release_url_available: false,
                };
                state.finish_check_outcome(id, &outcome, silent_on_error);
                return outcome;
            }
        };

        // 4. 执行更新检查与真实传输校验。
        let outcome = match update_source {
            crate::updater_http::UpdateSource::SignedManifest {
                manifest_url: valid_manifest_url,
                public_key: valid_public_key,
            } => {
                crate::updater_http::execute_update_check_with_valid_config(
                    valid_manifest_url,
                    valid_public_key,
                    current_version,
                    &cancel,
                    client,
                    None,
                )
                .await
            }
            crate::updater_http::UpdateSource::GitHubReleases { api_url } => {
                let release_page_url = crate::updater::get_validated_release_url().ok();
                crate::updater_http::execute_github_release_check_resilient(
                    release_page_url,
                    api_url,
                    current_version,
                    &cancel,
                    client,
                    None,
                )
                .await
            }
        };

        let committed = state.finish_check_outcome(id, &outcome, silent_on_error);

        if !committed || cancel.load(std::sync::atomic::Ordering::SeqCst) {
            return crate::updater::UpdateCheckOutcome {
                status: crate::updater::UpdateStatus::Cancelled,
                message: "已取消检查".to_string(),
                current_version: current_version.to_string(),
                target_version: outcome.target_version,
                release_url_available: false,
            };
        }

        if outcome.status == crate::updater::UpdateStatus::UpdateAvailable {
            crate::status_bar::set_update_available(app, outcome.target_version.as_deref());
            let _ = app.emit_to("settings", "app-update-status", &outcome);
        } else if outcome.status == crate::updater::UpdateStatus::NoUpdate {
            crate::status_bar::set_update_available(app, None);
            if !silent_on_error {
                let _ = app.emit_to("settings", "app-update-status", &outcome);
            }
        } else if !silent_on_error {
            let _ = app.emit_to("settings", "app-update-status", &outcome);
        }

        outcome
    }

    #[tauri::command]
    pub async fn get_app_update_status(
        state: tauri::State<'_, std::sync::Arc<UpdateState>>,
    ) -> Result<UpdateStatusSnapshot, crate::AppError> {
        Ok(state.take_status_snapshot())
    }

    #[tauri::command]
    pub async fn check_app_update(
        app: tauri::AppHandle,
        state: tauri::State<'_, std::sync::Arc<UpdateState>>,
    ) -> Result<crate::updater::UpdateCheckOutcome, crate::AppError> {
        let (id, cancel) = state.begin_check();
        Ok(run_update_check_core(&app, state.inner(), id, cancel, false).await)
    }

    #[tauri::command]
    pub fn cancel_app_update(
        state: tauri::State<'_, std::sync::Arc<UpdateState>>,
    ) -> Result<(), crate::AppError> {
        state.cancel_current();
        Ok(())
    }

    #[tauri::command]
    pub async fn open_app_update_release(
        state: tauri::State<'_, std::sync::Arc<UpdateState>>,
    ) -> Result<String, crate::AppError> {
        execute_open_app_update_release(
            &state,
            crate::updater::get_validated_release_url,
            crate::updater::execute_open_release_url,
        )
        .await
    }

    #[tauri::command]
    pub async fn download_and_install_app_update(
        app: tauri::AppHandle,
        state: tauri::State<'_, std::sync::Arc<UpdateState>>,
    ) -> Result<crate::updater::UpdateCheckOutcome, crate::AppError> {
        let lease = state.acquire_install()?;
        let target_version = lease.target_version;
        let cancel = lease.cancel;
        let _guard = lease._guard;
        let current_version = env!("LEXHALO_VERSION");

        let release_url = crate::updater::get_validated_release_url()
            .map_err(|msg| crate::AppError::new("invalid_release_url", msg))?;

        let network_snap = load_update_network_snapshot(&app)
            .map_err(|msg| crate::AppError::new("network_config_failed", msg))?;

        let client = crate::updater_http::build_updater_download_client(Some(&network_snap))
            .map_err(|msg| crate::AppError::new("client_init_failed", msg))?;

        let cache_root = match app.path().app_cache_dir() {
            Ok(dir) => dir,
            Err(e) => {
                return Err(crate::AppError::new(
                    "cache_dir_failed",
                    format!("无法定位缓存目录: {e}"),
                ));
            }
        };
        let cache_dir = cache_root.join("updates");

        let platform = crate::native::target_platform();
        let emit_app = app.clone();
        let downloaded_path = match crate::updater_http::download_verified_release_asset(
            release_url.as_str(),
            current_version,
            &target_version,
            platform,
            &cache_dir,
            &cancel,
            client,
            move |progress| {
                let _ = emit_app.emit_to("settings", "update-download-progress", progress);
            },
        )
        .await
        {
            Ok(path) => path,
            Err(outcome) => return Ok(outcome),
        };

        let _ = app.emit_to(
            "settings",
            "update-download-progress",
            crate::updater_http::UpdateDownloadProgress {
                stage: "installing".to_string(),
                downloaded: 0,
                total: None,
                percent: Some(100),
            },
        );

        #[cfg(target_os = "windows")]
        {
            let mut cmd = std::process::Command::new(&downloaded_path);
            cmd.args(["/P", "/UPDATE", "/R"]);
            if let Err(e) = cmd.spawn() {
                return Err(crate::AppError::new(
                    "installer_launch_failed",
                    format!("无法启动安装程序: {e}"),
                ));
            }

            let exit_app = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                exit_app.exit(0);
            });

            return Ok(crate::updater::UpdateCheckOutcome {
                status: crate::updater::UpdateStatus::UpdateAvailable,
                message: format!("正在安装版本 {target_version}，应用将自动重启…"),
                current_version: current_version.to_string(),
                target_version: Some(target_version),
                release_url_available: true,
            });
        }

        #[cfg(target_os = "macos")]
        {
            let dmg_for_install = downloaded_path.clone();
            let cache_for_install = cache_dir.clone();
            let install_result = tauri::async_runtime::spawn_blocking(move || {
                crate::updater::install_macos_dmg_in_place(&dmg_for_install, &cache_for_install)
            })
            .await
            .map_err(|_| crate::AppError::new("installer_launch_failed", "安装任务异常中断"))?;

            match install_result {
                Ok(crate::updater::MacosInstallOutcome::RelaunchScheduled) => {
                    let exit_app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                        exit_app.exit(0);
                    });
                    return Ok(crate::updater::UpdateCheckOutcome {
                        status: crate::updater::UpdateStatus::UpdateAvailable,
                        message: format!("正在安装版本 {target_version}，应用将自动重启…"),
                        current_version: current_version.to_string(),
                        target_version: Some(target_version),
                        release_url_available: true,
                    });
                }
                Ok(crate::updater::MacosInstallOutcome::FallbackToManualDmg) => {
                    let mut cmd = std::process::Command::new("/usr/bin/open");
                    cmd.arg(&downloaded_path);
                    let status = match cmd.status() {
                        Ok(s) => s,
                        Err(e) => {
                            return Err(crate::AppError::new(
                                "installer_launch_failed",
                                format!("无法打开安装包: {e}"),
                            ));
                        }
                    };
                    if !status.success() {
                        return Err(crate::AppError::new(
                            "installer_launch_failed",
                            "打开安装包失败，请前往发布页手动安装",
                        ));
                    }
                    return Ok(crate::updater::UpdateCheckOutcome {
                        status: crate::updater::UpdateStatus::UpdateAvailable,
                        message: format!(
                            "版本 {target_version} 安装包已打开，请将 LexHalo 拖入「应用程序」完成替换。"
                        ),
                        current_version: current_version.to_string(),
                        target_version: Some(target_version),
                        release_url_available: true,
                    });
                }
                Err(msg) => {
                    return Err(crate::AppError::new("installer_launch_failed", msg));
                }
            }
        }

        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            let _ = downloaded_path;
            Ok(crate::updater::UpdateCheckOutcome {
                status: crate::updater::UpdateStatus::UpdateFailed,
                message: "当前平台暂不支持自动安装，请前往发布页手动下载。".to_string(),
                current_version: current_version.to_string(),
                target_version: Some(target_version),
                release_url_available: true,
            })
        }
    }

    #[cfg(target_os = "macos")]
    fn has_other_macos_bundle_instance() -> bool {
        use objc2::rc::autoreleasepool;
        use objc2_app_kit::NSRunningApplication;

        autoreleasepool(|_| {
            let current = NSRunningApplication::currentApplication();
            let Some(bundle_id) = current.bundleIdentifier() else {
                return false;
            };
            let current_pid = std::process::id() as i32;
            let running = NSRunningApplication::runningApplicationsWithBundleIdentifier(&bundle_id);
            running
                .iter()
                .any(|app| app.processIdentifier() != current_pid && !app.isTerminated())
        })
    }

    pub fn run() {
        #[cfg(target_os = "macos")]
        if has_other_macos_bundle_instance() {
            return;
        }
        let state = Arc::new(CaptureState::default());
        let pin_state = capture::pin::PinState::default();
        let translate_jobs = Arc::new(crate::translate::TranslateJobs::default());
        let external_api = crate::external_api::ExternalApiState::default();
        let update_state = Arc::new(UpdateState::default());
        tauri::Builder::default()
            .plugin(tauri_plugin_global_shortcut::Builder::new().build())
            .manage(state)
            .manage(pin_state)
            .manage(translate_jobs)
            .manage(external_api)
            .manage(update_state)
            .invoke_handler(tauri::generate_handler![
                engine,
                capture::host::list_monitors,
                capture::host::capture_monitor,
                capture::host::cancel_capture,
                capture::host::overlay_frame,
                capture::host::list_overlay_windows,
                capture::host::overlay_ready,
                capture::host::overlay_ok,
                capture::host::overlay_cancel,
                capture::host::recognize_image,
                capture::host::recognize_image_layout,
                capture::pin::open_pinned_image,
                capture::pin::get_pinned_image,
                capture::pin::close_pinned_image,
                capture::host::prepare_import_ocr_task,
                capture::host::capture_screen_region,
                capture::host::cancel_single_ocr,
                capture::host::request_screen_capture_access,
                capture::host::request_accessibility_access,
                capture::host::open_privacy_settings,
                capture::host::query_desktop_permissions,
                capture::host::update_desktop_shortcuts,
                capture::host::set_shortcut_recording,
                capture::host::read_selected_text,
                capture::host::is_foreground_fullscreen,
                capture::host::place_float_at_cursor,
                capture::host::fit_float_height,
                capture::host::copy_png_image,
                capture::host::list_ocr_languages,
                capture::host::open_desktop_settings,
                capture::host::close_desktop_settings,
                crate::desktop_store::load_desktop_settings,
                crate::desktop_store::save_desktop_settings,
                crate::translate::start_translate,
                crate::translate::cancel_translate,
                crate::translate::translate_image_paragraphs,
                crate::translate::test_provider,
                crate::translate::discover_models,
                crate::desktop_store::export_content,
                crate::desktop_store::import_content,
                crate::backup::commands::export_backup_archive,
                crate::backup::commands::inspect_backup_archive,
                crate::backup::commands::apply_backup_archive,
                crate::backup::webdav::test_webdav,
                crate::backup::webdav::sync_webdav,
                crate::backup::webdav::inspect_webdav,
                crate::persist_cache::get_translation_cache_status,
                crate::persist_cache::set_translation_cache,
                crate::persist_cache::clear_translation_cache,
                crate::external_api::get_external_api_status,
                crate::external_api::set_external_api,
                crate::external_api::rotate_external_api_token,
                crate::external_api::get_mcp_status,
                crate::external_api::set_mcp_config,
                crate::browser::connections::get_browser_connection_status,
                crate::browser::connections::set_browser_connection,
                crate::vocab::export_vocab_anki,
                crate::vocab::export_vocab_eudic,
                crate::diagnose::diagnose_network,
                crate::diagnose::test_ocr_provider,
                crate::autolaunch::set_login_item,
                crate::autolaunch::query_login_item,
                crate::history_store::load_history_records,
                crate::history_store::save_history_records,
                speech_voices,
                speak_text,
                crate::reading::stop_speech,
                crate::reading::speech_status,
                crate::reading::detect_language,
                lookup_dictionary,
                crate::reading::open_reading_link,
                crate::media::normalize_import_image,
                crate::media::pick_import_images,
                crate::media::read_clipboard_image,
                crate::media::read_clipboard_text,
                crate::media::write_clipboard_text,
                crate::media::save_desktop_text_file,
                crate::media::recognize_qr,
                get_app_update_status,
                check_app_update,
                cancel_app_update,
                open_app_update_release,
                download_and_install_app_update,
            ])
            .setup(|app| {
                #[cfg(target_os = "macos")]
                let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                capture::host::create_main_window(app.handle())?;
                crate::persist_cache::initialize_from_app(app.handle());
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let state = handle.state::<crate::external_api::ExternalApiState>();
                    if let Err(error) = state.ensure_restored(&handle).await {
                        eprintln!("LexHalo: failed to restore local interface: {error}");
                    }
                });
                if let Err(error) = capture::register_capture_shortcuts(app.handle()) {
                    eprintln!("LexHalo: failed to register global shortcuts: {error}");
                }
                if let Err(error) = super::status_bar::install(app) {
                    eprintln!("LexHalo: failed to install status item: {error}");
                }
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(1_500)).await;
                    capture::ocr::prewarm_ocr();
                });
                let update_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(8)).await;
                    let state = Arc::clone(update_handle.state::<Arc<UpdateState>>().inner());
                    if let Some((id, cancel)) = state.begin_background_check() {
                        let _ =
                            run_update_check_core(&update_handle, &state, id, cancel, true).await;
                    }
                });
                Ok(())
            })
            .on_window_event(|window, event| {
                if !matches!(event, tauri::WindowEvent::Destroyed) {
                    return;
                }
                #[cfg(target_os = "macos")]
                if window.label() == "settings" {
                    capture::host::sync_macos_dock_policy(window.app_handle(), false);
                    return;
                }
                if window.label().starts_with("pin-") {
                    let pin_state = window.app_handle().state::<capture::pin::PinState>();
                    pin_state.remove(window.label());
                    return;
                }
                let Some(instance) = capture::overlay::parse_instance(window.label()) else {
                    return;
                };
                let app = window.app_handle().clone();
                let state = app.state::<Arc<CaptureState>>();
                capture::overlay_destroyed(&app, state.inner(), instance);
            })
            .build(tauri::generate_context!())
            .expect("error while building LexHalo")
            .run(|app, event| {
                if matches!(
                    event,
                    tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
                ) {
                    let jobs = app.state::<Arc<crate::translate::TranslateJobs>>();
                    crate::translate::begin_shutdown(&jobs);
                    crate::reading::cleanup_speech();
                    capture::ocr::cleanup_ocr();
                    capture::pin::close_all_pinned_windows(app);
                }
                #[cfg(target_os = "macos")]
                if let tauri::RunEvent::Reopen {
                    has_visible_windows: false,
                    ..
                } = event
                {
                    let _ = capture::host::open_desktop_settings(app.clone());
                }
            });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn app_info_has_only_unimplemented_capabilities() {
        let info = get_app_info();
        assert_eq!(info.name, "LexHalo");
        assert_eq!(info.version, env!("LEXHALO_VERSION"));
        assert!(matches!(
            info.platform.as_str(),
            "macos" | "windows" | "linux" | "other"
        ));
        assert_eq!(info.capabilities.translation, cfg!(feature = "desktop"));
        assert_eq!(
            info.capabilities.selection,
            cfg!(all(
                feature = "desktop",
                any(target_os = "macos", target_os = "windows")
            ))
        );
        assert_eq!(info.capabilities.capture, cfg!(feature = "desktop"));
        assert_eq!(
            info.capabilities.ocr,
            cfg!(all(
                feature = "desktop",
                any(target_os = "macos", target_os = "windows")
            ))
        );
    }

    #[test]
    fn unknown_command_is_a_structured_error() {
        let error = dispatch("translate").expect_err("translate is not implemented");
        assert_eq!(error.code, "unknown_command");
        assert!(error.message.contains("translate"));
    }

    #[test]
    fn cli_accepts_the_supported_request_shape() {
        let info = dispatch_cli_input(br#"{"command":"get_app_info"}"#).expect("valid request");
        assert_eq!(info.name, "LexHalo");
    }

    #[test]
    fn cli_rejects_invalid_shapes_without_panicking() {
        for input in [
            br#"not json"#.as_slice(),
            br#"{}"#.as_slice(),
            br#"{"command":42}"#.as_slice(),
            br#"{"command":"get_app_info","extra":true}"#.as_slice(),
            br#"[]"#.as_slice(),
        ] {
            assert!(
                dispatch_cli_input(input).is_err(),
                "input should be rejected: {input:?}"
            );
        }
    }

    #[test]
    fn cli_rejects_requests_over_the_size_limit() {
        let input = vec![b' '; MAX_INPUT_BYTES + 1];
        let error = dispatch_cli_input(&input).expect_err("oversized input");
        assert_eq!(error.code, "input_too_large");
    }

    #[test]
    fn serialized_app_info_matches_the_frontend_contract() {
        assert_eq!(
            serde_json::to_value(get_app_info()).unwrap()["capabilities"],
            json!({
                "translation": cfg!(feature = "desktop"),
                "capture": cfg!(feature = "desktop"),
                "ocr": cfg!(all(
                    feature = "desktop",
                    any(target_os = "macos", target_os = "windows")
                )),
                "selection": cfg!(all(
                    feature = "desktop",
                    any(target_os = "macos", target_os = "windows")
                )),
            })
        );
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn update_state_concurrency_and_generation_isolation() {
        use std::sync::atomic::Ordering;
        let state = desktop::UpdateState::default();
        let (id1, cancel1) = state.begin_check();
        assert!(!cancel1.load(Ordering::SeqCst));
        assert!(state.is_current(id1));

        let (id2, cancel2) = state.begin_check();
        assert!(cancel1.load(Ordering::SeqCst));
        assert!(!cancel2.load(Ordering::SeqCst));
        assert!(!state.is_current(id1));
        assert!(state.is_current(id2));

        state.cancel_current();
        assert!(cancel2.load(Ordering::SeqCst));
        assert!(!state.is_current(id2));
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn test_update_state_interleaving_old_finish_cannot_clear_new_verified() {
        let state = desktop::UpdateState::default();
        let (id1, _cancel1) = state.begin_check();
        let ok1 = state.finish_check(
            id1,
            crate::updater::UpdateStatus::UpdateAvailable,
            Some("0.2.0".to_string()),
        );
        assert!(ok1);
        assert!(state.has_verified_update());
        assert_eq!(state.get_verified_version().as_deref(), Some("0.2.0"));

        let (id2, _cancel2) = state.begin_check();
        assert!(!state.has_verified_update());

        let ok2 = state.finish_check(
            id2,
            crate::updater::UpdateStatus::UpdateAvailable,
            Some("0.3.0".to_string()),
        );
        assert!(ok2);
        assert_eq!(state.get_verified_version().as_deref(), Some("0.3.0"));

        // 旧代 id1 的完成回包晚于 id2，绝不能清除或篡改当前代已验证版本
        let stale_finish =
            state.finish_check(id1, crate::updater::UpdateStatus::UpdateFailed, None);
        assert!(!stale_finish);
        assert!(state.has_verified_update());
        assert_eq!(state.get_verified_version().as_deref(), Some("0.3.0"));
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn test_update_state_interleaving_old_success_cannot_authorize_new_generation() {
        let state = desktop::UpdateState::default();
        let (id1, cancel1) = state.begin_check();
        let (id2, _cancel2) = state.begin_check();
        assert!(cancel1.load(std::sync::atomic::Ordering::SeqCst));

        // 旧代 id1 尝试以 UpdateAvailable 提交，必须被阻断，不得授权新代
        let stale_success = state.finish_check(
            id1,
            crate::updater::UpdateStatus::UpdateAvailable,
            Some("0.2.0".to_string()),
        );
        assert!(!stale_success);
        assert!(!state.has_verified_update());
        assert_eq!(state.get_verified_version(), None);
        assert!(state.is_current(id2));
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn test_update_state_cancel_at_submission_boundary_blocks_verification() {
        let state = desktop::UpdateState::default();
        let (id1, _cancel1) = state.begin_check();

        // 提交前夕触发取消
        state.cancel_current();

        // 随后到来的成功提交必须被原子阻断
        let committed = state.finish_check(
            id1,
            crate::updater::UpdateStatus::UpdateAvailable,
            Some("0.2.0".to_string()),
        );
        assert!(!committed);
        assert!(!state.has_verified_update());
        assert_eq!(state.get_verified_version(), None);
    }

    #[cfg(feature = "desktop")]
    #[tokio::test]
    async fn test_open_app_update_release_in_flight_guard_and_failure_release() {
        let state = std::sync::Arc::new(desktop::UpdateState::default());

        // 1. 无 verified 状态下必须拒绝
        let test_url =
            || crate::updater::validate_release_url("https://example.com/lexhalo/releases");
        let err_no_verified =
            desktop::execute_open_app_update_release(&state, test_url, |_| Ok(()))
                .await
                .expect_err("should reject without verified update");
        assert_eq!(err_no_verified.code, "no_verified_update");

        // 2. 模拟合法新版本已验证
        let (id, _cancel) = state.begin_check();
        assert!(state.finish_check(
            id,
            crate::updater::UpdateStatus::UpdateAvailable,
            Some("0.2.0".to_string()),
        ));

        // 3. 注入 opener 并发持有准入门禁
        let guard = state
            .acquire_release_open()
            .expect("first acquire must succeed");

        let err_concurrent = state
            .acquire_release_open()
            .err()
            .expect("concurrent acquire must be rejected");
        assert_eq!(err_concurrent.code, "already_opening");

        // 4. 释放门禁后可再次准入
        drop(guard);
        let guard2 = state
            .acquire_release_open()
            .expect("acquire after release must succeed");
        drop(guard2);

        // 5. 注入失败 opener，门禁必须可靠释放
        let mut opener_called = false;
        let open_res = desktop::execute_open_app_update_release(&state, test_url, |_| {
            opener_called = true;
            Err("模拟浏览器打开失败".to_string())
        })
        .await;
        assert!(open_res.is_err());
        assert!(opener_called);

        // 失败后门禁已释放，后续调用仍可准入
        let guard3 = state
            .acquire_release_open()
            .expect("guard must be safely released even after failure");
        drop(guard3);

        // 6. 取消后立即阻断打开
        state.cancel_current();
        let err_after_cancel = state
            .acquire_release_open()
            .err()
            .expect("must reject after cancel");
        assert_eq!(err_after_cancel.code, "no_verified_update");
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn test_update_state_background_check_snapshot_and_download_cancel() {
        let state = std::sync::Arc::new(desktop::UpdateState::default());

        // 1. 首次允许后台检查；进行中或已有检查代际时跳过
        let (bg_id, _bg_cancel) = state
            .begin_background_check()
            .expect("initial background check must start");
        assert!(state.begin_background_check().is_none());

        let available = crate::updater::UpdateCheckOutcome {
            status: crate::updater::UpdateStatus::UpdateAvailable,
            message: "发现新版本 2.0.0。".to_string(),
            current_version: "1.7.1".to_string(),
            target_version: Some("2.0.0".to_string()),
            release_url_available: true,
        };
        assert!(state.finish_check_outcome(bg_id, &available, true));
        assert!(state.begin_background_check().is_none());

        // 2. 快照返回缓存的可用更新，并一次性消费 auto_check_requested
        state.request_auto_check(); // 已有已验证更新时不应置位
        let snap1 = state.take_status_snapshot();
        assert_eq!(snap1.outcome.as_ref(), Some(&available));
        assert!(!snap1.checking);
        assert!(!snap1.installing);
        assert!(!snap1.auto_check_requested);

        // 3. 下载过程中取消应保留已验证版本与缓存结果，便于用户重试
        let lease = state.acquire_install().expect("acquire install");
        state.cancel_current();
        assert!(lease.cancel.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(state.get_verified_version().as_deref(), Some("2.0.0"));
        assert_eq!(
            state.take_status_snapshot().outcome.as_ref(),
            Some(&available)
        );
        drop(lease);

        // 4. 非安装态取消清空缓存；无更新态下 request_auto_check 仅消费一次
        state.cancel_current();
        assert!(state.take_status_snapshot().outcome.is_none());
        state.request_auto_check();
        assert!(state.take_status_snapshot().auto_check_requested);
        assert!(!state.take_status_snapshot().auto_check_requested);
    }
}
