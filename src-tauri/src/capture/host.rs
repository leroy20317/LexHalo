//! Real Tauri host for capture commands. Tests keep driving `commands` via CaptureHost.

use super::commands::{
    self, finish_ocr_job, register_ocr_job, take_job, CaptureHost, CaptureState, OverlayCrop,
    SessionEvent,
};
use super::ocr::{self, OcrFinished};
use super::offscreen;
#[cfg(target_os = "macos")]
use super::overlay::OverlayStage;
use super::overlay::{self, ConfigureError};
use super::session::{OverlayInstance, SessionId};
use super::shortcuts::{
    default_shortcut_specs, resolve_shortcut_specs, shortcut_identity, BoundShortcutSpecs,
    ParsedShortcutSpecs, ShortcutAction, ShortcutRegistration,
};
use lexhalo_native_capture::{CapturedFrame, MonitorInfo};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

pub struct TauriHost {
    pub app: tauri::AppHandle,
    pub state: Arc<CaptureState>,
    pub suppress_main_restore: bool,
}

impl CaptureHost for TauriHost {
    fn hide_main(&self) -> Result<(), String> {
        hide_owned_windows(&AppProductWindows(&self.app), &self.state)
    }

    fn restore_main(&self) -> Result<(), String> {
        let windows = AppProductWindows(&self.app);
        restore_capture_main(&windows, &self.state, self.suppress_main_restore)
    }

    fn main_restore_suppressed(&self) -> bool {
        self.suppress_main_restore
    }

    fn emit_session(&self, id: SessionId, request_id: u64) -> Result<(), String> {
        if let Ok(mut scheduled) = self.state.scheduled.lock() {
            if let Some(scheduled) = scheduled.take() {
                if scheduled.request_id == request_id {
                    commands::remember_job_full(
                        &self.state,
                        id.0,
                        scheduled.intent,
                        request_id,
                        scheduled.langs,
                        scheduled.ocr_kind,
                        scheduled.ocr_instance_id,
                        scheduled.silent_ocr,
                    );
                }
            }
        }
        self.app
            .emit_to(
                "main",
                "capture-session",
                SessionEvent {
                    session_id: id.0,
                    request_id,
                },
            )
            .map_err(|error| error.to_string())
    }

    fn emit_result(&self, crop: &OverlayCrop) -> Result<(), String> {
        self.app
            .emit_to("main", "overlay-result", crop)
            .map_err(|error| error.to_string())
    }

    fn emit_cancelled(&self, id: SessionId) -> Result<(), String> {
        let request_id = self
            .state
            .jobs
            .lock()
            .ok()
            .and_then(|jobs| jobs.get(&id.0).map(|job| job.request_id))
            .unwrap_or(0);
        self.app
            .emit_to(
                "main",
                "overlay-cancelled",
                SessionEvent {
                    session_id: id.0,
                    request_id,
                },
            )
            .map_err(|error| error.to_string())
    }

    fn open_overlay(
        &self,
        id: SessionId,
        monitor: &MonitorInfo,
    ) -> Result<OverlayInstance, ConfigureError> {
        #[cfg(target_os = "macos")]
        {
            let app = self.app.clone();
            let monitor = monitor.clone();
            return match run_sync_on_main(&self.app, move || overlay::open(&app, id, &monitor)) {
                Ok(result) => result,
                Err(message) => Err(ConfigureError {
                    stage: OverlayStage::Position,
                    message,
                    closed: false,
                    close_error: None,
                }),
            };
        }
        #[cfg(not(target_os = "macos"))]
        overlay::open(&self.app, id, monitor)
    }

    fn close_overlay(&self, instance: OverlayInstance) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            let app = self.app.clone();
            return run_sync_on_main(&self.app, move || overlay::close_instance(&app, instance))?;
        }
        #[cfg(not(target_os = "macos"))]
        overlay::close_instance(&self.app, instance)
    }

    fn wait_and_capture(&self, id: SessionId, monitor_id: u32) -> Result<CapturedFrame, String> {
        let worker_state = self.state.clone();
        offscreen::wait_for_clear(|| {
            worker_state
                .machine
                .lock()
                .map(|machine| machine.is_current(id))
                .unwrap_or(false)
        })?;
        let still_current = worker_state
            .machine
            .lock()
            .map(|machine| machine.is_current(id))
            .unwrap_or(false);
        if !still_current || offscreen::own_visible_window_count()? != 0 {
            return Err("采图已取消或自身窗口重新出现，已拒绝采图".into());
        }
        let captured =
            lexhalo_native_capture::capture_with_raw(monitor_id).map_err(map_capture_error)?;
        if !worker_state
            .machine
            .lock()
            .map(|machine| machine.is_current(id))
            .unwrap_or(false)
        {
            return Err("capture_cancelled".into());
        }
        if let Ok(mut pending_rgba) = worker_state.pending_rgba.lock() {
            *pending_rgba = Some((id, captured.rgba));
        }
        Ok(captured.frame)
    }
}

pub(crate) trait ProductWindows {
    fn settings_present(&self) -> bool;
    fn settings_is_visible(&self) -> Result<bool, String>;
    fn hide_settings_window(&self) -> Result<(), String>;
    fn show_settings_window(&self) -> Result<(), String>;
    fn main_is_visible(&self) -> Result<bool, String>;
    fn hide_main_window(&self) -> Result<(), String>;
    fn show_main_window(&self) -> Result<(), String>;
    fn focus_main_window(&self) -> Result<(), String>;
}

struct AppProductWindows<'a>(&'a tauri::AppHandle);

impl ProductWindows for AppProductWindows<'_> {
    fn settings_present(&self) -> bool {
        self.0.get_webview_window("settings").is_some()
    }

    fn settings_is_visible(&self) -> Result<bool, String> {
        match self.0.get_webview_window("settings") {
            Some(window) => window.is_visible().map_err(|error| error.to_string()),
            None => Ok(false),
        }
    }

    fn hide_settings_window(&self) -> Result<(), String> {
        let window = self
            .0
            .get_webview_window("settings")
            .ok_or_else(|| "找不到设置窗口".to_string())?;
        window
            .hide()
            .map_err(|error| format!("隐藏设置窗口失败: {error}"))
    }

    fn show_settings_window(&self) -> Result<(), String> {
        let window = self
            .0
            .get_webview_window("settings")
            .ok_or_else(|| "找不到设置窗口".to_string())?;
        window
            .show()
            .map_err(|error| format!("无法恢复设置窗口: {error}"))
    }

    fn main_is_visible(&self) -> Result<bool, String> {
        #[cfg(target_os = "macos")]
        {
            let app = self.0.clone();
            return on_main(self.0, move || {
                let Some(window) = app.get_webview_window("main") else {
                    return Ok(false);
                };
                if parked_main().is_some() {
                    return Ok(true);
                }
                window.is_visible().map_err(|error| error.to_string())
            })?;
        }
        #[cfg(not(target_os = "macos"))]
        {
            match self.0.get_webview_window("main") {
                Some(window) => window.is_visible().map_err(|error| error.to_string()),
                None => Ok(false),
            }
        }
    }

    fn hide_main_window(&self) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            let app = self.0.clone();
            return on_main(self.0, move || park_key_main_or_hide(&app))?;
        }
        #[cfg(not(target_os = "macos"))]
        {
            let window = self
                .0
                .get_webview_window("main")
                .ok_or_else(|| "找不到主窗口".to_string())?;
            window
                .hide()
                .map_err(|error| format!("隐藏窗口失败: {error}"))
        }
    }

    fn show_main_window(&self) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            let app = self.0.clone();
            return on_main(self.0, move || show_main_after_unpark(&app))?;
        }
        #[cfg(not(target_os = "macos"))]
        {
            let window = self
                .0
                .get_webview_window("main")
                .ok_or_else(|| "找不到主窗口".to_string())?;
            window
                .show()
                .map_err(|error| format!("无法恢复主窗口: {error}"))
        }
    }

    fn focus_main_window(&self) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            let app = self.0.clone();
            return on_main(self.0, move || show_main_key_now(&app))?;
        }
        #[cfg(not(target_os = "macos"))]
        {
            let window = self
                .0
                .get_webview_window("main")
                .ok_or_else(|| "找不到主窗口".to_string())?;
            window
                .set_focus()
                .map_err(|error| format!("无法聚焦主窗口: {error}"))
        }
    }
}

pub(crate) fn hide_settings_if_visible(
    windows: &impl ProductWindows,
    state: &CaptureState,
) -> Result<(), String> {
    if !windows.settings_present() {
        return Ok(());
    }
    if !windows.settings_is_visible().unwrap_or(true) {
        return Ok(());
    }
    windows.hide_settings_window()?;
    if let Ok(mut flag) = state.settings_hidden.lock() {
        *flag = true;
    }
    Ok(())
}

pub(crate) fn restore_settings_if_hidden(
    windows: &impl ProductWindows,
    state: &CaptureState,
) -> Result<(), String> {
    let should_restore = state
        .settings_hidden
        .lock()
        .map(|flag| *flag)
        .unwrap_or(false);
    if !should_restore {
        return Ok(());
    }
    if windows.settings_present() {
        windows.show_settings_window()?;
    }
    if let Ok(mut flag) = state.settings_hidden.lock() {
        *flag = false;
    }
    Ok(())
}

pub(crate) fn hide_owned_windows(
    windows: &impl ProductWindows,
    state: &CaptureState,
) -> Result<(), String> {
    hide_settings_if_visible(windows, state)?;
    let main_was_visible = windows.main_is_visible().unwrap_or(false);
    if main_was_visible {
        if let Ok(mut flag) = state.main_hidden.lock() {
            *flag = true;
        }
    }
    match windows.hide_main_window() {
        Ok(()) => Ok(()),
        Err(error) => {
            if let Err(restore_error) = restore_settings_if_hidden(windows, state) {
                return Err(format!("{error}；{restore_error}"));
            }
            Err(error)
        }
    }
}

pub(crate) fn restore_owned_windows(
    windows: &impl ProductWindows,
    state: &CaptureState,
) -> Result<(), String> {
    let mut errors = Vec::new();
    let should_restore_main = if let Ok(flag) = state.main_hidden.lock() {
        *flag
    } else {
        false
    };
    if should_restore_main {
        if let Err(error) = windows.show_main_window() {
            errors.push(error);
        } else if let Err(error) = windows.focus_main_window() {
            errors.push(error);
        }
    }
    if let Err(error) = restore_settings_if_hidden(windows, state) {
        errors.push(error);
    }
    if errors.is_empty() {
        if should_restore_main {
            if let Ok(mut flag) = state.main_hidden.lock() {
                *flag = false;
            }
        }
        Ok(())
    } else {
        Err(errors.join("；"))
    }
}

pub(crate) fn restore_capture_main(
    windows: &impl ProductWindows,
    state: &CaptureState,
    suppress_main: bool,
) -> Result<(), String> {
    if suppress_main {
        restore_settings_if_hidden(windows, state)
    } else {
        restore_owned_windows(windows, state)
    }
}

pub(crate) fn should_suppress_main_restore(silent_ocr: bool, intent: &str, ocr_kind: &str) -> bool {
    silent_ocr && intent == "ocr" && ocr_kind == "local-native"
}

fn host(app: tauri::AppHandle, state: &tauri::State<'_, Arc<CaptureState>>) -> TauriHost {
    TauriHost {
        app,
        state: state.inner().clone(),
        suppress_main_restore: false,
    }
}

#[tauri::command]
pub async fn list_monitors() -> Result<Vec<MonitorInfo>, String> {
    tauri::async_runtime::spawn_blocking(lexhalo_native_capture::monitors)
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn cancel_capture(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<CaptureState>>,
) -> Result<(), String> {
    let host = host(app, &state);
    commands::cancel_capture_ocr_jobs(&host.state);
    commands::cancel_capture(&host, &host.state)
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct OverlayFramePayload {
    #[serde(flatten)]
    pub frame: CapturedFrame,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub intent: Option<String>,
    pub silent_ocr: bool,
}

#[tauri::command]
pub fn overlay_frame(
    state: tauri::State<'_, Arc<CaptureState>>,
    session_id: u64,
) -> Result<OverlayFramePayload, String> {
    let frame = commands::overlay_frame(state.inner(), session_id)?;
    let (intent, silent_ocr) = if let Ok(jobs) = state.jobs.lock() {
        match jobs.get(&session_id) {
            Some(job) => (Some(job.intent.clone()), job.silent_ocr),
            None => (None, false),
        }
    } else {
        (None, false)
    };
    Ok(OverlayFramePayload {
        frame,
        intent,
        silent_ocr,
    })
}

#[tauri::command]
pub fn overlay_ready(app: tauri::AppHandle, session_id: u64) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        return run_sync_on_main(&app, move || {
            overlay::reveal(&handle, SessionId(session_id))
        })
        .and_then(|result| result);
    }
    #[cfg(not(target_os = "macos"))]
    overlay::reveal(&app, SessionId(session_id))
}

pub(crate) fn resolve_ocr_langs(langs: Option<Vec<String>>) -> Vec<String> {
    match langs {
        Some(list) if !list.is_empty() => list,
        _ => vec!["zh-Hans".into(), "en-US".into()],
    }
}

pub(crate) fn is_cloud_ocr_kind(kind: &str) -> bool {
    matches!(
        kind,
        "tencent-cloud" | "baidu-ocr" | "openai-vision" | "custom-http"
    )
}

pub(crate) fn verify_ocr_provider_config(
    provider: &str,
    config: &serde_json::Value,
) -> Result<(), String> {
    if !is_cloud_ocr_kind(provider) {
        return Err(format!("不支持的 OCR 提供商: {provider}"));
    }
    let config_type = config
        .get("type")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    if config_type.is_empty() {
        return Err("OCR 配置缺少 type 字段".into());
    }
    if config_type != provider {
        return Err(format!(
            "OCR 请求提供商 '{provider}' 与实例配置类型 '{config_type}' 不匹配，拒绝执行"
        ));
    }
    Ok(())
}

pub(crate) fn resolve_cloud_ocr_exec<F>(
    frozen: Option<&commands::FrozenOcrExec>,
    instance_id: &str,
    provider: &str,
    config_revision: Option<&str>,
    lookup_instance: F,
) -> Result<(serde_json::Value, serde_json::Value, bool), String>
where
    F: FnOnce(&str) -> Result<(serde_json::Value, serde_json::Value), String>,
{
    let original = frozen.ok_or_else(|| "本次云 OCR 执行快照已失效".to_string())?;
    if let Some(rev) = config_revision.filter(|s| !s.trim().is_empty()) {
        let (config, _network) = lookup_instance(instance_id)?;
        if config.is_null() {
            return Err(format!("未找到 OCR 实例: {instance_id}"));
        }
        if config.get("enabled").and_then(serde_json::Value::as_bool) == Some(false) {
            return Err(format!("OCR 实例 '{instance_id}' 未启用，拒绝执行"));
        }
        if !crate::ocr_cloud::verify_ocr_revision(&config, rev) {
            return Err("OCR 实例配置已发生变更，请重新确认后重试".into());
        }
        verify_ocr_provider_config(provider, &config)?;
        Ok((config, original.network.clone(), true))
    } else {
        let frozen = frozen.ok_or_else(|| "本次云 OCR 执行快照已失效".to_string())?;
        if frozen.instance_id != instance_id || instance_id.is_empty() {
            return Err(format!(
                "切换 OCR 实例必须提供配置版本校验值，拒绝从 '{}' 切换到 '{}'",
                frozen.instance_id, instance_id
            ));
        }
        if frozen.config.is_null() {
            return Err("本次云 OCR 执行快照已失效".to_string());
        }
        if frozen
            .config
            .get("enabled")
            .and_then(serde_json::Value::as_bool)
            == Some(false)
        {
            return Err(format!("OCR 实例 '{instance_id}' 未启用，拒绝执行"));
        }
        verify_ocr_provider_config(provider, &frozen.config)?;
        Ok((frozen.config.clone(), frozen.network.clone(), false))
    }
}

#[tauri::command]
pub fn overlay_ok(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<CaptureState>>,
    mut crop: OverlayCrop,
    langs: Option<Vec<String>>,
    run_id: Option<u64>,
) -> Result<(), String> {
    let session_id = crop.session_id;
    let crop_action = crop.action.clone();
    let mut host = host(app.clone(), &state);
    if crop.data_url.trim().is_empty() {
        crop.data_url = commands::crop_pending_frame(
            &host.state,
            session_id,
            crop.x,
            crop.y,
            crop.width,
            crop.height,
        )?;
    }
    let data_url = crop.data_url.clone();
    let mut job = take_job(&host.state, session_id);
    if let (Some(action), Some(item)) = (crop_action.as_deref(), job.as_mut()) {
        match action {
            "translate" => {
                item.intent = "translate".to_string();
                item.silent_ocr = false;
            }
            "ocr" | "formula" | "qr" => {
                item.intent = "ocr".to_string();
                item.silent_ocr = false;
            }
            "silent-copy" => {
                item.intent = "ocr".to_string();
                item.silent_ocr = true;
            }
            _ => {}
        }
    }
    let silent_local_ocr = job
        .as_ref()
        .map(|item| should_suppress_main_restore(item.silent_ocr, &item.intent, &item.ocr_kind))
        .unwrap_or(false);
    host.suppress_main_restore = silent_local_ocr;
    let langs = resolve_ocr_langs(if langs.as_ref().is_some_and(|list| !list.is_empty()) {
        langs
    } else {
        job.as_ref().map(|item| item.langs.clone())
    });
    let run_id = run_id.unwrap_or(1);
    if let Err(error) = commands::overlay_ok(&host, &host.state, crop) {
        if let Some(job) = job {
            commands::remember_job_full(
                &host.state,
                session_id,
                job.intent,
                job.request_id,
                job.langs,
                job.ocr_kind,
                job.ocr_instance_id,
                job.silent_ocr,
            );
        }
        if silent_local_ocr {
            host.suppress_main_restore = false;
            let restore =
                commands::restore_deferred_capture(&host, &host.state, SessionId(session_id));
            return match restore {
                Ok(()) => Err(error),
                Err(restore_error) => Err(format!("{error}；{restore_error}")),
            };
        }
        return Err(error);
    }
    if let Some(job) = job {
        if is_cloud_ocr_kind(&job.ocr_kind) {
            let _ = app.emit_to(
                "main",
                "ocr-upload-required",
                serde_json::json!({
                    "sessionId": session_id,
                    "requestId": job.request_id,
                    "runId": run_id,
                    "instanceId": job.ocr_instance_id,
                    "intent": job.intent,
                }),
            );
            return Ok(());
        }
        if job.ocr_kind != "local-native" {
            return Err(format!("不支持的 OCR 提供商: {}", job.ocr_kind));
        }
        let cancel = register_ocr_job(&host.state, session_id, job.request_id, run_id);
        let jobs = host.state.clone();
        let app = app.clone();
        let request_id = job.request_id;
        let silent_local_ocr = silent_local_ocr;
        tauri::async_runtime::spawn_blocking(move || {
            let finished = ocr::recognize_data_url(
                &data_url, &langs, job.intent, request_id, session_id, run_id, cancel,
            );
            finish_ocr_job(&jobs, session_id, request_id, run_id);
            let emitted = app.emit_to("main", "ocr-finished", &finished).is_ok();
            if silent_local_ocr {
                if finished.ok && emitted {
                    commands::complete_deferred_capture(&jobs, SessionId(session_id));
                } else {
                    let restore_host = TauriHost {
                        app: app.clone(),
                        state: jobs.clone(),
                        suppress_main_restore: false,
                    };
                    let _ = commands::restore_deferred_capture(
                        &restore_host,
                        &jobs,
                        SessionId(session_id),
                    );
                }
            }
        });
    }
    Ok(())
}

#[tauri::command]
pub fn overlay_cancel(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<CaptureState>>,
    session_id: u64,
) -> Result<(), String> {
    let host = host(app, &state);
    let result = commands::overlay_cancel(&host, &host.state, session_id);
    let _ = take_job(&host.state, session_id);
    result
}

/// 把主浮窗左上角放到指针处，高度使用最近一次内容高度，并限制在工作区内。
#[cfg(target_os = "windows")]
pub fn place_main_near_cursor(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = run_sync_on_main(app, move || place_main_near_cursor_now(&handle));
}

#[tauri::command]
pub fn place_float_at_cursor(app: tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    {
        place_and_show_main_passive(&app);
    }
    #[cfg(not(target_os = "macos"))]
    {
        place_main_near_cursor(&app);
    }
}

/// 按内容高度调整主浮窗。`place` 为真时重新对齐指针，并在不取得焦点的情况下显示浮窗。
#[tauri::command]
pub fn fit_float_height(app: tauri::AppHandle, height: f64, place: bool) {
    remember_float_placement(height);
    if place {
        place_and_show_main_passive(&app);
    } else {
        fit_main_height(&app, height);
    }
}

fn place_and_show_main_passive(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        let _ = on_main(app, move || {
            place_main_near_cursor_now(&handle);
            show_main_passive_now(&handle);
        });
    }
    #[cfg(target_os = "windows")]
    {
        place_main_near_cursor(app);
        show_main_passive(app);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = app;
    }
}

const FLOAT_MAX_HEIGHT: f64 = 680.0;
const FLOAT_MIN_WIDTH: f64 = 420.0;
const WORK_AREA_MARGIN: f64 = 12.0;
const CURSOR_OFFSET_X: f64 = 16.0;
const CURSOR_OFFSET_Y: f64 = 16.0;
struct FloatPlacement {
    height: Option<f64>,
    grow_upward: bool,
}

static FLOAT_PLACEMENT: Mutex<FloatPlacement> = Mutex::new(FloatPlacement {
    height: None,
    grow_upward: false,
});

fn remember_float_placement(height: f64) {
    let Ok(mut slot) = FLOAT_PLACEMENT.lock() else {
        return;
    };
    slot.height = Some(height.clamp(1.0, FLOAT_MAX_HEIGHT));
}

fn remember_float_growth(grow_upward: bool) {
    let Ok(mut slot) = FLOAT_PLACEMENT.lock() else {
        return;
    };
    slot.grow_upward = grow_upward;
}

fn should_grow_upward() -> bool {
    FLOAT_PLACEMENT
        .lock()
        .map(|slot| slot.grow_upward)
        .unwrap_or(false)
}

fn remembered_float_height(current_height: f64) -> f64 {
    let Ok(slot) = FLOAT_PLACEMENT.lock() else {
        return current_height.clamp(1.0, FLOAT_MAX_HEIGHT);
    };
    slot.height
        .unwrap_or(current_height)
        .clamp(1.0, FLOAT_MAX_HEIGHT)
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct FloatAnchor {
    x: f64,
    /// 窗口顶边（macOS 坐标系 y 向上；y_down 变体 y 向下）。
    top: f64,
    height: f64,
    flipped_above: bool,
}

/// 首次贴光标放置：优先置于指针右下方；右侧放不下时先左翻；下方放不下完整高度时优先翻至指针上方；
/// 上下任一单侧都放不下时保持完整高度，沿指针下方锚点向上收进工作区，避免直接顶到屏幕最上方。
fn anchor_near_cursor(
    mouse_x: f64,
    mouse_y: f64,
    width: f64,
    desired_height: f64,
    origin_x: f64,
    origin_y: f64,
    area_width: f64,
    area_height: f64,
    margin: f64,
    offset_x: f64,
    offset_y: f64,
) -> FloatAnchor {
    let left = origin_x + margin;
    let right = (origin_x + area_width - margin).max(left);
    let bottom = origin_y + margin;
    let top_limit = (origin_y + area_height - margin).max(bottom);
    let inner_w = right - left;
    let inner_h = top_limit - bottom;
    let width = width.min(inner_w).max(0.0);
    let height = desired_height.min(inner_h).max(0.0);

    let x = if mouse_x + offset_x + width <= right {
        (mouse_x + offset_x).max(left)
    } else if mouse_x - offset_x - width >= left {
        (mouse_x - offset_x - width).min(right - width)
    } else {
        (right - width).max(left)
    };

    let below_top = (mouse_y - offset_y).min(top_limit);
    let above_bottom = (mouse_y + offset_y).max(bottom);
    let space_below = (below_top - bottom).max(0.0);
    let space_above = (top_limit - above_bottom).max(0.0);

    let (top, flipped_above) = if space_below >= height {
        (below_top, false)
    } else if space_above >= height {
        (above_bottom + height, true)
    } else {
        (below_top.clamp(bottom + height, top_limit), false)
    };

    FloatAnchor {
        x,
        top,
        height,
        flipped_above,
    }
}

/// 原地随内容高度调整位置，确保窗口四边始终落在工作区内。
fn fit_anchor_in_work_area(
    current_x: f64,
    current_top: f64,
    width: f64,
    desired_height: f64,
    origin_x: f64,
    origin_y: f64,
    area_width: f64,
    area_height: f64,
    margin: f64,
) -> FloatAnchor {
    let left = origin_x + margin;
    let right = (origin_x + area_width - margin).max(left);
    let bottom = origin_y + margin;
    let top_limit = (origin_y + area_height - margin).max(bottom);
    let inner_w = right - left;
    let inner_h = top_limit - bottom;
    let width = width.min(inner_w).max(0.0);
    let height = desired_height.min(inner_h).max(0.0);
    let x = current_x.clamp(left, (right - width).max(left));
    let top = current_top.clamp(bottom + height, top_limit);
    FloatAnchor {
        x,
        top,
        height,
        flipped_above: false,
    }
}

/// `mouse_y` 与 `area_y` 向下增长。`offset_y` 向下。返回的 `top` 是窗口顶边。
fn anchor_near_cursor_y_down(
    mouse_x: f64,
    mouse_y: f64,
    width: f64,
    desired_height: f64,
    area_x: f64,
    area_y: f64,
    area_width: f64,
    area_height: f64,
    margin: f64,
    offset_x: f64,
    offset_y: f64,
) -> FloatAnchor {
    let anchor = anchor_near_cursor(
        mouse_x,
        area_y + area_height - mouse_y,
        width,
        desired_height,
        area_x,
        0.0,
        area_width,
        area_height,
        margin,
        offset_x,
        offset_y,
    );
    FloatAnchor {
        x: anchor.x,
        top: area_y + area_height - anchor.top,
        height: anchor.height,
        flipped_above: anchor.flipped_above,
    }
}

fn fit_anchor_in_work_area_y_down(
    current_x: f64,
    current_top: f64,
    width: f64,
    desired_height: f64,
    area_x: f64,
    area_y: f64,
    area_width: f64,
    area_height: f64,
    margin: f64,
) -> FloatAnchor {
    let anchor = fit_anchor_in_work_area(
        current_x,
        area_y + area_height - current_top,
        width,
        desired_height,
        area_x,
        0.0,
        area_width,
        area_height,
        margin,
    );
    FloatAnchor {
        x: anchor.x,
        top: area_y + area_height - anchor.top,
        height: anchor.height,
        flipped_above: false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct ScreenRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn pick_screen_index_for_point(screens: &[ScreenRect], x: f64, y: f64) -> Option<usize> {
    screens
        .iter()
        .position(|rect| {
            x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height
        })
        .or_else(|| {
            screens.iter().position(|rect| {
                x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height
            })
        })
}

#[cfg(test)]
mod anchor_tests {
    use super::{
        anchor_near_cursor, anchor_near_cursor_y_down, fit_anchor_in_work_area,
        fit_anchor_in_work_area_y_down, pick_screen_index_for_point, ScreenRect,
    };

    #[test]
    fn places_below_and_right_of_cursor_when_space_permits() {
        let frame = anchor_near_cursor(
            200.0, 700.0, 400.0, 240.0, 0.0, 100.0, 1200.0, 800.0, 12.0, 12.0, 16.0,
        );
        assert_eq!(
            (frame.x, frame.top, frame.height, frame.flipped_above),
            (212.0, 684.0, 240.0, false)
        );
    }

    #[test]
    fn flips_above_cursor_when_below_lacks_space_for_full_height() {
        let frame = anchor_near_cursor(
            200.0, 280.0, 400.0, 420.0, 0.0, 100.0, 1200.0, 800.0, 12.0, 12.0, 16.0,
        );
        assert_eq!(
            (frame.x, frame.top, frame.height, frame.flipped_above),
            (212.0, 716.0, 420.0, true)
        );
    }

    #[test]
    fn keeps_full_height_inside_work_area_when_neither_side_alone_fits() {
        // origin_y=0, area_height=800, margin=12 => [12, 788]; mouse_y=360:
        // space_below = 344 - 12 = 332, space_above = 788 - 376 = 412; desired_height = 600.
        let frame = anchor_near_cursor(
            200.0, 360.0, 420.0, 600.0, 0.0, 0.0, 1200.0, 800.0, 12.0, 16.0, 16.0,
        );
        assert_eq!(frame.height, 600.0);
        assert!(!frame.flipped_above);
        assert_eq!(frame.top, 612.0);
        assert_eq!(frame.top - frame.height, 12.0);

        // 屏幕中部偏上（mouse_y=450, desired_height=460）：下方不够但仍以鼠标附近为锚点向上收进工作区，不顶到顶边 788。
        let mid = anchor_near_cursor(
            200.0, 450.0, 420.0, 460.0, 0.0, 0.0, 1200.0, 800.0, 12.0, 16.0, 16.0,
        );
        assert_eq!(mid.height, 460.0);
        assert!(!mid.flipped_above);
        assert_eq!(mid.top, 472.0);
        assert_eq!(mid.top - mid.height, 12.0);
    }

    #[test]
    fn flips_left_near_right_edge_and_clamps_on_narrow_screen() {
        let flipped_left = anchor_near_cursor(
            900.0, 700.0, 400.0, 200.0, 0.0, 100.0, 1000.0, 700.0, 12.0, 12.0, 16.0,
        );
        assert_eq!(flipped_left.x, 488.0);

        let clamped = anchor_near_cursor(
            300.0, 700.0, 400.0, 200.0, 0.0, 100.0, 500.0, 700.0, 12.0, 12.0, 16.0,
        );
        assert_eq!(clamped.x, 88.0);
    }

    #[test]
    fn clamps_oversized_height_to_work_area_bounds() {
        let frame = anchor_near_cursor(
            200.0, 300.0, 400.0, 680.0, 0.0, 100.0, 1000.0, 500.0, 12.0, 12.0, 16.0,
        );
        assert_eq!(frame.height, 476.0);
        assert_eq!(frame.top, 588.0);
        assert_eq!(frame.top - frame.height, 112.0);
    }

    #[test]
    fn shifts_top_upward_when_growing_below_hits_bottom_margin() {
        let grown =
            fit_anchor_in_work_area(200.0, 450.0, 400.0, 500.0, 0.0, 0.0, 1200.0, 800.0, 12.0);
        assert_eq!((grown.x, grown.top, grown.height), (200.0, 512.0, 500.0));
    }

    #[test]
    fn anchors_bottom_when_growing_upward_and_clamps_at_top_limit() {
        // 原 bottom=260, desired=420 => desired_top=680，未触顶。
        let grown =
            fit_anchor_in_work_area(200.0, 680.0, 400.0, 420.0, 0.0, 0.0, 1200.0, 800.0, 12.0);
        assert_eq!((grown.top, grown.height), (680.0, 420.0));

        // 触顶时 top 钳制在 788。
        let capped =
            fit_anchor_in_work_area(200.0, 860.0, 400.0, 600.0, 0.0, 0.0, 1200.0, 800.0, 12.0);
        assert_eq!((capped.top, capped.height), (788.0, 600.0));
    }

    #[test]
    fn supports_y_down_cursor_placement_and_bottom_push() {
        let below = anchor_near_cursor_y_down(
            200.0, 200.0, 400.0, 240.0, 0.0, 100.0, 1200.0, 800.0, 12.0, 12.0, 16.0,
        );
        assert_eq!(
            (below.x, below.top, below.height, below.flipped_above),
            (212.0, 216.0, 240.0, false)
        );

        let flipped = anchor_near_cursor_y_down(
            200.0, 750.0, 400.0, 400.0, 0.0, 100.0, 1200.0, 800.0, 12.0, 12.0, 16.0,
        );
        assert_eq!(
            (
                flipped.x,
                flipped.top,
                flipped.height,
                flipped.flipped_above
            ),
            (212.0, 334.0, 400.0, true)
        );

        let pushed = fit_anchor_in_work_area_y_down(
            200.0, 550.0, 400.0, 500.0, 0.0, 100.0, 1200.0, 800.0, 12.0,
        );
        assert_eq!((pushed.top, pushed.height), (388.0, 500.0));
    }

    #[test]
    fn picks_secondary_screen_including_negative_origin_and_seam() {
        let screens = [
            ScreenRect {
                x: 0.0,
                y: 0.0,
                width: 1440.0,
                height: 900.0,
            },
            ScreenRect {
                x: -1920.0,
                y: 0.0,
                width: 1920.0,
                height: 1080.0,
            },
            ScreenRect {
                x: 1440.0,
                y: 0.0,
                width: 2560.0,
                height: 1440.0,
            },
        ];
        assert_eq!(
            pick_screen_index_for_point(&screens, -500.0, 400.0),
            Some(1)
        );
        assert_eq!(
            pick_screen_index_for_point(&screens, 1440.0, 400.0),
            Some(2)
        );
        assert_eq!(
            pick_screen_index_for_point(&screens, 2000.0, 700.0),
            Some(2)
        );
        assert_eq!(pick_screen_index_for_point(&screens, 700.0, 450.0), Some(0));
    }
}

fn point_in_rect(px: f64, py: f64, rx: f64, ry: f64, rw: f64, rh: f64) -> bool {
    rw > 0.0 && rh > 0.0 && px >= rx && px <= rx + rw && py >= ry && py <= ry + rh
}

fn should_emit_outside_click(
    visible: bool,
    parked: bool,
    elapsed_since_show: Option<std::time::Duration>,
    mouse_in_frame: bool,
) -> bool {
    if !visible || parked || mouse_in_frame {
        return false;
    }
    elapsed_since_show.map_or(true, |elapsed| {
        elapsed >= std::time::Duration::from_millis(180)
    })
}

#[cfg(target_os = "macos")]
static LAST_FLOAT_SHOWN: Mutex<Option<std::time::Instant>> = Mutex::new(None);

#[cfg(target_os = "macos")]
fn mark_float_shown() {
    if let Ok(mut slot) = LAST_FLOAT_SHOWN.lock() {
        *slot = Some(std::time::Instant::now());
    }
}

#[cfg(target_os = "macos")]
fn last_float_shown_elapsed() -> Option<std::time::Duration> {
    LAST_FLOAT_SHOWN
        .lock()
        .ok()
        .and_then(|slot| slot.map(|ts| ts.elapsed()))
}

#[cfg(any(target_os = "macos", test))]
fn should_show_macos_dock(settings_open: bool) -> bool {
    settings_open
}

#[cfg(target_os = "macos")]
fn set_macos_dock_visible_now(show_dock: bool) {
    use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy};
    use objc2_foundation::MainThreadMarker;

    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let target = if should_show_macos_dock(show_dock) {
        NSApplicationActivationPolicy::Regular
    } else {
        NSApplicationActivationPolicy::Accessory
    };
    let ns_app = NSApplication::sharedApplication(mtm);
    if ns_app.activationPolicy() != target {
        let _ = ns_app.setActivationPolicy(target);
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn sync_macos_dock_policy(app: &tauri::AppHandle, settings_open: bool) {
    let _ = on_main(app, move || set_macos_dock_visible_now(settings_open));
}

#[cfg(target_os = "macos")]
pub(crate) const FLOAT_PANEL_WINDOW_LEVEL: objc2_app_kit::NSWindowLevel =
    objc2_app_kit::NSMainMenuWindowLevel;

#[cfg(target_os = "macos")]
fn enforced_float_style_mask(
    mask: objc2_app_kit::NSWindowStyleMask,
) -> objc2_app_kit::NSWindowStyleMask {
    mask | objc2_app_kit::NSWindowStyleMask::NonactivatingPanel
}

#[cfg(target_os = "macos")]
fn enforced_float_level(level: objc2_app_kit::NSWindowLevel) -> objc2_app_kit::NSWindowLevel {
    level.max(FLOAT_PANEL_WINDOW_LEVEL)
}

#[cfg(any(target_os = "macos", test))]
fn should_hide_on_summon(visible: bool, on_active_space: bool) -> bool {
    visible && on_active_space
}

#[cfg(any(target_os = "macos", test))]
fn should_redirect_alloc_to_panel(
    class_name: &std::ffi::CStr,
    armed: &std::sync::atomic::AtomicBool,
) -> bool {
    use std::sync::atomic::Ordering;

    class_name == c"TaoWindow"
        && armed
            .compare_exchange(true, false, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
}

#[cfg(target_os = "macos")]
static ALLOCATING_FLOAT_PANEL: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(target_os = "macos")]
static ORIG_NSWINDOW_ALLOC: std::sync::OnceLock<
    unsafe extern "C-unwind" fn(
        &objc2::runtime::AnyClass,
        objc2::runtime::Sel,
    ) -> *mut objc2::runtime::AnyObject,
> = std::sync::OnceLock::new();

#[cfg(target_os = "macos")]
fn float_panel_class() -> &'static objc2::runtime::AnyClass {
    use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel};
    use objc2::{class, msg_send, sel};
    use objc2_app_kit::{
        NSBackingStoreType, NSEvent, NSEventType, NSWindowLevel, NSWindowStyleMask,
    };
    use objc2_foundation::NSRect;
    use std::sync::OnceLock;

    extern "C" fn panel_init(
        this: &AnyObject,
        _sel: Sel,
        content_rect: NSRect,
        style_mask: NSWindowStyleMask,
        backing: NSBackingStoreType,
        defer: Bool,
    ) -> *mut AnyObject {
        let enforced = enforced_float_style_mask(style_mask);
        unsafe {
            let panel: *mut AnyObject = msg_send![
                super(this, class!(NSPanel)),
                initWithContentRect: content_rect,
                styleMask: enforced,
                backing: backing,
                defer: defer,
            ];
            if !panel.is_null() {
                configure_panel_properties(&*(panel as *const objc2_app_kit::NSWindow));
            }
            panel
        }
    }

    extern "C" fn panel_set_style_mask(this: &AnyObject, _sel: Sel, style_mask: NSWindowStyleMask) {
        let enforced = enforced_float_style_mask(style_mask);
        unsafe {
            let _: () = msg_send![super(this, class!(NSPanel)), setStyleMask: enforced];
        }
    }

    extern "C" fn panel_set_level(this: &AnyObject, _sel: Sel, level: NSWindowLevel) {
        let enforced = enforced_float_level(level);
        unsafe {
            let _: () = msg_send![super(this, class!(NSPanel)), setLevel: enforced];
        }
    }

    extern "C" fn panel_can_become_key(this: &AnyObject, _sel: Sel) -> Bool {
        unsafe {
            this.class()
                .instance_variable(c"focusable")
                .map(|ivar| *ivar.load::<Bool>(this))
                .unwrap_or(Bool::YES)
        }
    }

    extern "C" fn panel_can_become_main(_this: &AnyObject, _sel: Sel) -> Bool {
        Bool::NO
    }

    extern "C" fn panel_send_event(this: &AnyObject, _sel: Sel, event: &NSEvent) {
        unsafe {
            if event.r#type() == NSEventType::LeftMouseDown {
                let movable: bool = msg_send![this, isMovableByWindowBackground];
                if movable {
                    let _: () = msg_send![this, performWindowDragWithEvent: event];
                }
            }
            let _: () = msg_send![super(this, class!(NSPanel)), sendEvent: event];
        }
    }

    static FLOAT_PANEL_CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
    FLOAT_PANEL_CLASS.get_or_init(|| unsafe {
        if let Some(existing) = AnyClass::get(c"LexHaloFloatPanel") {
            return existing;
        }
        let superclass = class!(NSPanel);
        let mut decl = ClassBuilder::new(c"LexHaloFloatPanel", superclass)
            .expect("register LexHaloFloatPanel");
        decl.add_method(
            sel!(initWithContentRect:styleMask:backing:defer:),
            panel_init as extern "C" fn(_, _, _, _, _, _) -> _,
        );
        decl.add_method(
            sel!(setStyleMask:),
            panel_set_style_mask as extern "C" fn(_, _, _),
        );
        decl.add_method(sel!(setLevel:), panel_set_level as extern "C" fn(_, _, _));
        decl.add_method(
            sel!(canBecomeKeyWindow),
            panel_can_become_key as extern "C" fn(_, _) -> _,
        );
        decl.add_method(
            sel!(canBecomeMainWindow),
            panel_can_become_main as extern "C" fn(_, _) -> _,
        );
        decl.add_method(sel!(sendEvent:), panel_send_event as extern "C" fn(_, _, _));
        decl.add_ivar::<Bool>(c"focusable");
        decl.register()
    })
}

#[cfg(target_os = "macos")]
unsafe extern "C-unwind" fn intercepted_nswindow_alloc(
    cls: &objc2::runtime::AnyClass,
    sel: objc2::runtime::Sel,
) -> *mut objc2::runtime::AnyObject {
    let orig = ORIG_NSWINDOW_ALLOC
        .get()
        .expect("NSWindow original +alloc must be initialized");
    if should_redirect_alloc_to_panel(cls.name(), &ALLOCATING_FLOAT_PANEL) {
        orig(float_panel_class(), sel)
    } else {
        orig(cls, sel)
    }
}

#[cfg(target_os = "macos")]
fn install_float_panel_alloc_hook() {
    use objc2::runtime::{Bool, Imp};
    use objc2::{class, sel};
    use std::sync::Once;

    static HOOK_ONCE: Once = Once::new();
    HOOK_ONCE.call_once(|| unsafe {
        let _ = float_panel_class();
        let meta = objc2::ffi::objc_getMetaClass(c"NSWindow".as_ptr());
        assert!(!meta.is_null(), "NSWindow metaclass missing");
        let alloc_sel = sel!(alloc);
        let method = objc2::ffi::class_getClassMethod(class!(NSWindow), alloc_sel);
        assert!(!method.is_null(), "NSWindow +alloc method missing");
        let orig_imp = objc2::ffi::method_getImplementation(method)
            .expect("NSWindow +alloc implementation missing");
        let types = objc2::ffi::method_getTypeEncoding(method);
        let _ = ORIG_NSWINDOW_ALLOC.set(std::mem::transmute::<
            Imp,
            unsafe extern "C-unwind" fn(
                &objc2::runtime::AnyClass,
                objc2::runtime::Sel,
            ) -> *mut objc2::runtime::AnyObject,
        >(orig_imp));
        let new_imp: Imp = std::mem::transmute::<
            unsafe extern "C-unwind" fn(
                &objc2::runtime::AnyClass,
                objc2::runtime::Sel,
            ) -> *mut objc2::runtime::AnyObject,
            Imp,
        >(intercepted_nswindow_alloc);
        if objc2::ffi::class_addMethod(meta.cast_mut(), alloc_sel, new_imp, types) == Bool::NO {
            let _ = objc2::ffi::method_setImplementation(method, new_imp);
        }
    });
}

#[cfg(target_os = "macos")]
struct FloatPanelAllocGuard;

#[cfg(target_os = "macos")]
impl FloatPanelAllocGuard {
    fn arm() -> Self {
        install_float_panel_alloc_hook();
        ALLOCATING_FLOAT_PANEL.store(true, std::sync::atomic::Ordering::Release);
        Self
    }
}

#[cfg(target_os = "macos")]
impl Drop for FloatPanelAllocGuard {
    fn drop(&mut self) {
        ALLOCATING_FLOAT_PANEL.store(false, std::sync::atomic::Ordering::Release);
    }
}

pub(crate) fn create_main_window(app: &tauri::AppHandle) -> tauri::Result<()> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
        .ok_or(tauri::Error::WindowNotFound)?;

    #[cfg(target_os = "macos")]
    {
        let _guard = FloatPanelAllocGuard::arm();
        let _window = WebviewWindowBuilder::from_config(app, &config)?.build()?;
        drop(_guard);
        let handle = app.clone();
        let _ = on_main(app, move || {
            if let Some(window) = handle.get_webview_window("main") {
                if let Some(ns) = main_ns_window(&window) {
                    ensure_active_space_behavior(ns);
                }
            }
            install_outside_click_monitor(&handle);
        });
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _window = WebviewWindowBuilder::from_config(app, &config)?.build()?;
    }

    Ok(())
}

#[cfg(target_os = "macos")]
fn install_outside_click_monitor(app: &tauri::AppHandle) {
    use objc2_app_kit::{NSEvent, NSEventMask};
    use std::ptr::NonNull;
    use std::sync::Once;

    static MONITOR_ONCE: Once = Once::new();
    let handle = app.clone();
    MONITOR_ONCE.call_once(|| {
        let mask =
            NSEventMask::LeftMouseDown | NSEventMask::RightMouseDown | NSEventMask::OtherMouseDown;
        let block = block2::RcBlock::new(move |_event: NonNull<NSEvent>| {
            let Some(window) = handle.get_webview_window("main") else {
                return;
            };
            let Some(ns) = main_ns_window(&window) else {
                return;
            };
            let parked = parked_main().is_some();
            let visible = ns.isVisible();
            let mouse = NSEvent::mouseLocation();
            let frame = ns.frame();
            let in_frame = point_in_rect(
                mouse.x,
                mouse.y,
                frame.origin.x,
                frame.origin.y,
                frame.size.width,
                frame.size.height,
            );
            if should_emit_outside_click(visible, parked, last_float_shown_elapsed(), in_frame) {
                let _ = handle.emit_to("main", "float-outside-click", ());
            }
        });
        if let Some(monitor) = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(mask, &block)
        {
            std::mem::forget(monitor);
        }
    });
}

#[cfg(target_os = "macos")]
fn configure_panel_properties(ns: &objc2_app_kit::NSWindow) {
    use objc2::{class, msg_send};
    use objc2_app_kit::{NSPanel, NSWindowCollectionBehavior, NSWindowStyleMask};

    let is_panel: bool = unsafe { msg_send![ns, isKindOfClass: class!(NSPanel)] };
    if is_panel {
        let mut mask = ns.styleMask();
        if !mask.contains(NSWindowStyleMask::NonactivatingPanel) {
            mask |= NSWindowStyleMask::NonactivatingPanel;
            ns.setStyleMask(mask);
        }
        // SAFETY: `is_panel` verified above.
        let panel = unsafe { &*(ns as *const objc2_app_kit::NSWindow as *const NSPanel) };
        panel.setFloatingPanel(true);
        panel.setBecomesKeyOnlyIfNeeded(false);
        panel.setWorksWhenModal(true);
    }
    ns.setHidesOnDeactivate(false);
    ns.setCanHide(false);
    let mut behavior = ns.collectionBehavior();
    behavior.remove(
        NSWindowCollectionBehavior::MoveToActiveSpace
            | NSWindowCollectionBehavior::FullScreenPrimary
            | NSWindowCollectionBehavior::FullScreenNone,
    );
    behavior.insert(
        NSWindowCollectionBehavior::CanJoinAllSpaces
            | NSWindowCollectionBehavior::FullScreenAuxiliary
            | NSWindowCollectionBehavior::Stationary
            | NSWindowCollectionBehavior::IgnoresCycle,
    );
    ns.setCollectionBehavior(behavior);
    ns.setLevel(FLOAT_PANEL_WINDOW_LEVEL);
}

#[cfg(target_os = "macos")]
fn ensure_active_space_behavior(ns: &objc2_app_kit::NSWindow) {
    configure_panel_properties(ns);
}

#[cfg(target_os = "macos")]
fn screen_for_point(
    mtm: objc2_foundation::MainThreadMarker,
    point: objc2_foundation::NSPoint,
) -> (Option<usize>, Option<objc2_foundation::NSRect>) {
    use objc2_app_kit::NSScreen;

    let screens = NSScreen::screens(mtm);
    let rects: Vec<ScreenRect> = screens
        .iter()
        .map(|screen| {
            let f = screen.frame();
            ScreenRect {
                x: f.origin.x,
                y: f.origin.y,
                width: f.size.width,
                height: f.size.height,
            }
        })
        .collect();
    if let Some(index) = pick_screen_index_for_point(&rects, point.x, point.y) {
        return (
            Some(index),
            screens
                .iter()
                .nth(index)
                .map(|screen| screen.visibleFrame()),
        );
    }
    (
        None,
        NSScreen::mainScreen(mtm).map(|screen| screen.visibleFrame()),
    )
}

#[cfg(target_os = "macos")]
fn visible_frame_for_point(
    mtm: objc2_foundation::MainThreadMarker,
    point: objc2_foundation::NSPoint,
) -> Option<objc2_foundation::NSRect> {
    screen_for_point(mtm, point).1
}

#[cfg(target_os = "macos")]
fn place_main_near_cursor_now(app: &tauri::AppHandle) {
    use objc2_app_kit::{NSEvent, NSWindow};
    use objc2_foundation::{MainThreadMarker, NSPoint};

    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Ok(ptr) = window.ns_window() else {
        return;
    };
    if ptr.is_null() {
        return;
    }
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    // 明确重定位至当前鼠标位置，丢弃旧停放坐标，避免后续 unpark 拉回原屏幕。
    let _ = parked_main().take();
    let mouse = NSEvent::mouseLocation();
    let (target_screen_idx, Some(visible)) = screen_for_point(mtm, mouse) else {
        return;
    };
    // SAFETY: 指针来自当前主窗口，且本函数只在主线程调用。
    let ns_window = unsafe { &*ptr.cast::<NSWindow>() };
    ensure_active_space_behavior(ns_window);
    let current_frame = ns_window.frame();
    let size = current_frame.size;
    let current_center = NSPoint::new(
        current_frame.origin.x + size.width / 2.0,
        current_frame.origin.y + size.height / 2.0,
    );
    let current_screen_idx = screen_for_point(mtm, current_center).0;
    let was_visible = ns_window.isVisible();
    let switching_space =
        was_visible && (current_screen_idx != target_screen_idx || !ns_window.isOnActiveSpace());
    if switching_space {
        ns_window.orderOut(None);
    }
    let desired = remembered_float_height(size.height);
    let anchor = anchor_near_cursor(
        mouse.x,
        mouse.y,
        size.width,
        desired,
        visible.origin.x,
        visible.origin.y,
        visible.size.width,
        visible.size.height,
        WORK_AREA_MARGIN,
        CURSOR_OFFSET_X,
        CURSOR_OFFSET_Y,
    );
    remember_float_growth(anchor.flipped_above);
    apply_macos_anchor(ns_window, anchor, size.width, true);
    if switching_space {
        ns_window.setLevel(FLOAT_PANEL_WINDOW_LEVEL);
        ns_window.orderFrontRegardless();
    }
    mark_float_shown();
}

#[cfg(target_os = "macos")]
fn fit_main_height_now(app: &tauri::AppHandle, height: f64) {
    use objc2_app_kit::NSWindow;
    use objc2_foundation::{MainThreadMarker, NSPoint};

    if parked_main().is_some() {
        return;
    }
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Ok(ptr) = window.ns_window() else {
        return;
    };
    if ptr.is_null() {
        return;
    }
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    // SAFETY: 指针来自当前主窗口，且本函数只在主线程调用。
    let ns_window = unsafe { &*ptr.cast::<NSWindow>() };
    if !ns_window.isVisible() {
        return;
    }
    let frame = ns_window.frame();
    let center = NSPoint::new(
        frame.origin.x + frame.size.width / 2.0,
        frame.origin.y + frame.size.height / 2.0,
    );
    let Some(visible) = visible_frame_for_point(mtm, center) else {
        return;
    };
    let desired = height.clamp(1.0, FLOAT_MAX_HEIGHT);
    let desired_top = if should_grow_upward() {
        frame.origin.y + desired
    } else {
        frame.origin.y + frame.size.height
    };
    let anchor = fit_anchor_in_work_area(
        frame.origin.x,
        desired_top,
        frame.size.width,
        desired,
        visible.origin.x,
        visible.origin.y,
        visible.size.width,
        visible.size.height,
        WORK_AREA_MARGIN,
    );
    apply_macos_anchor(ns_window, anchor, frame.size.width, false);
}

#[cfg(target_os = "macos")]
fn apply_macos_anchor(
    ns_window: &objc2_app_kit::NSWindow,
    anchor: FloatAnchor,
    width: f64,
    cross_screen: bool,
) {
    use objc2_foundation::{NSPoint, NSRect, NSSize};

    let min_height = anchor.height.min(420.0);
    ns_window.setMinSize(NSSize::new(FLOAT_MIN_WIDTH, min_height));
    ns_window.setContentMinSize(NSSize::new(FLOAT_MIN_WIDTH, min_height));
    let origin = NSPoint::new(anchor.x, anchor.top - anchor.height);
    if cross_screen {
        // 先以 setFrameOrigin 跨屏落位，避免 setFrame:display: 沿旧屏菜单栏夹回原显示器。
        ns_window.setFrameOrigin(origin);
    }
    ns_window.setFrame_display(
        NSRect {
            origin,
            size: NSSize::new(width, anchor.height),
        },
        true,
    );
}

#[cfg(target_os = "windows")]
fn place_main_near_cursor_now(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Ok(cursor) = app.cursor_position() else {
        return;
    };
    let monitor = match window.monitor_from_point(cursor.x, cursor.y) {
        Ok(Some(monitor)) => monitor,
        _ => match window.primary_monitor() {
            Ok(Some(monitor)) => monitor,
            _ => return,
        },
    };
    let Ok(size) = window.outer_size() else {
        return;
    };
    let work = monitor.work_area();
    let scale = monitor.scale_factor();
    let desired = remembered_float_height(f64::from(size.height) / scale);
    let anchor = anchor_near_cursor_y_down(
        cursor.x,
        cursor.y,
        f64::from(size.width),
        desired * scale,
        f64::from(work.position.x),
        f64::from(work.position.y),
        f64::from(work.size.width),
        f64::from(work.size.height),
        WORK_AREA_MARGIN * scale,
        CURSOR_OFFSET_X * scale,
        CURSOR_OFFSET_Y * scale,
    );
    remember_float_growth(anchor.flipped_above);
    apply_windows_anchor(&window, anchor, size.width, scale);
}

#[cfg(target_os = "windows")]
fn fit_main_height_now(app: &tauri::AppHandle, height: f64) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Ok(position) = window.outer_position() else {
        return;
    };
    let Ok(size) = window.outer_size() else {
        return;
    };
    let monitor = match window.current_monitor() {
        Ok(Some(monitor)) => monitor,
        _ => match window.primary_monitor() {
            Ok(Some(monitor)) => monitor,
            _ => return,
        },
    };
    let work = monitor.work_area();
    let scale = monitor.scale_factor();
    let desired_px = height.clamp(1.0, FLOAT_MAX_HEIGHT) * scale;
    let desired_top = if should_grow_upward() {
        f64::from(position.y) + f64::from(size.height) - desired_px
    } else {
        f64::from(position.y)
    };
    let anchor = fit_anchor_in_work_area_y_down(
        f64::from(position.x),
        desired_top,
        f64::from(size.width),
        desired_px,
        f64::from(work.position.x),
        f64::from(work.position.y),
        f64::from(work.size.width),
        f64::from(work.size.height),
        WORK_AREA_MARGIN * scale,
    );
    apply_windows_anchor(&window, anchor, size.width, scale);
}

#[cfg(target_os = "windows")]
fn apply_windows_anchor(
    window: &tauri::WebviewWindow,
    anchor: FloatAnchor,
    width: u32,
    scale: f64,
) {
    let min_height = anchor.height.min(420.0 * scale).round().max(1.0) as u32;
    let min_width = (FLOAT_MIN_WIDTH * scale).round().max(1.0) as u32;
    let _ = window.set_min_size(Some(tauri::Size::Physical(tauri::PhysicalSize::new(
        min_width, min_height,
    ))));
    let _ = window.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
        width,
        anchor.height.round().max(1.0) as u32,
    )));
    let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
        anchor.x.round() as i32,
        anchor.top.round() as i32,
    )));
}

fn fit_main_height(app: &tauri::AppHandle, height: f64) {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let handle = app.clone();
        let _ = run_sync_on_main(app, move || fit_main_height_now(&handle, height));
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, height);
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn run_sync_on_main<T, F>(app: &tauri::AppHandle, work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(work());
    })
    .map_err(|error| error.to_string())?;
    rx.recv().map_err(|error| error.to_string())
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn on_main<T, F>(app: &tauri::AppHandle, work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    #[cfg(target_os = "macos")]
    if objc2_foundation::MainThreadMarker::new().is_some() {
        return Ok(work());
    }
    run_sync_on_main(app, work)
}

#[cfg(target_os = "macos")]
struct ParkedMain {
    x: f64,
    y: f64,
}

#[cfg(target_os = "macos")]
fn parked_main() -> std::sync::MutexGuard<'static, Option<ParkedMain>> {
    static PARKED: Mutex<Option<ParkedMain>> = Mutex::new(None);
    PARKED
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(target_os = "macos")]
fn main_ns_window(window: &tauri::WebviewWindow) -> Option<&objc2_app_kit::NSWindow> {
    let Ok(ptr) = window.ns_window() else {
        return None;
    };
    if ptr.is_null() {
        return None;
    }
    // SAFETY: 指针来自当前主窗口，调用方位于主线程。
    Some(unsafe { &*ptr.cast::<objc2_app_kit::NSWindow>() })
}

#[cfg(target_os = "macos")]
fn unpark_main_window(ns: &objc2_app_kit::NSWindow) {
    use objc2_foundation::NSPoint;

    let mut parked = parked_main();
    let Some(saved) = parked.take() else {
        return;
    };
    ns.setFrameOrigin(NSPoint::new(saved.x, saved.y));
}

#[cfg(target_os = "macos")]
fn park_key_main_or_hide(app: &tauri::AppHandle) -> Result<(), String> {
    use objc2_foundation::NSPoint;

    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "找不到主窗口".to_string())?;
    let parked_key = if let Some(ns) = main_ns_window(&window) {
        if should_park_instead_of_order_out(ns.isKeyWindow(), ns.isVisible()) {
            let mut parked = parked_main();
            if parked.is_none() {
                let frame = ns.frame();
                let y = parked_y(frame.origin.y, false);
                ns.setFrameOrigin(NSPoint::new(frame.origin.x, y));
                *parked = Some(ParkedMain {
                    x: frame.origin.x,
                    y: frame.origin.y,
                });
            }
            true
        } else {
            false
        }
    } else {
        false
    };
    if parked_key {
        return Ok(());
    }
    window
        .hide()
        .map_err(|error| format!("隐藏窗口失败: {error}"))
}

#[cfg(target_os = "macos")]
fn show_main_key_now(app: &tauri::AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "找不到主窗口".to_string())?;
    if let Some(ns) = main_ns_window(&window) {
        ensure_active_space_behavior(ns);
        unpark_main_window(ns);
        if ns.isVisible() && !ns.isOnActiveSpace() {
            ns.orderOut(None);
        }
        ns.setLevel(FLOAT_PANEL_WINDOW_LEVEL);
        ns.orderFrontRegardless();
        ns.makeKeyAndOrderFront(None);
        mark_float_shown();
        return Ok(());
    }
    window
        .show()
        .map_err(|error| format!("无法显示主窗口: {error}"))
}

pub(crate) fn show_main_key(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        let _ = on_main(app, move || {
            let _ = show_main_key_now(&handle);
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }
}

#[cfg(target_os = "macos")]
fn show_main_after_unpark(app: &tauri::AppHandle) -> Result<(), String> {
    show_main_key_now(app)
}

#[cfg(target_os = "windows")]
fn show_main_passive(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = on_main(app, move || {
        if let Some(window) = handle.get_webview_window("main") {
            let _ = window.show();
        }
    });
}

#[cfg(target_os = "macos")]
fn show_main_passive_now(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Some(ns) = main_ns_window(&window) else {
        return;
    };
    ensure_active_space_behavior(ns);
    unpark_main_window(ns);
    if ns.isVisible() && !ns.isOnActiveSpace() {
        ns.orderOut(None);
    }
    ns.setLevel(FLOAT_PANEL_WINDOW_LEVEL);
    ns.orderFrontRegardless();
    mark_float_shown();
}

fn map_capture_error(error: impl std::fmt::Display) -> String {
    let text = error.to_string();
    if text.contains("screen capture permission is not granted") {
        "未授予屏幕录制权限。请在「系统设置 › 隐私与安全性 › 屏幕录制」中允许 LexHalo，然后再次点击截图。".into()
    } else {
        text
    }
}

async fn ensure_permission_while_visible(app: &tauri::AppHandle) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let result = lexhalo_native_capture::ensure_screen_capture_access();
            let _ = tx.send(result);
        })
        .map_err(|error| error.to_string())?;
        let result = tauri::async_runtime::spawn_blocking(move || rx.recv())
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())?;
        result.map_err(map_capture_error)
    }
}

#[tauri::command]
pub async fn request_screen_capture_access(app: tauri::AppHandle) -> Result<(), String> {
    ensure_permission_while_visible(&app).await
}

#[derive(Clone, serde::Serialize)]
pub struct DesktopPermissionStatus {
    pub screen_capture: bool,
    pub accessibility: bool,
    pub shortcuts: ShortcutRegistration,
}

fn query_accessibility_trusted() -> bool {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: AXIsProcessTrusted is a side-effect-free boolean query.
        unsafe { AXIsProcessTrusted() }
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

#[cfg(target_os = "macos")]
fn request_accessibility_prompt() -> bool {
    use core_foundation::base::TCFType;
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::CFDictionary;
    use core_foundation::string::CFString;
    let key = CFString::new("AXTrustedCheckOptionPrompt");
    let value = CFBoolean::true_value();
    let dict = CFDictionary::from_CFType_pairs(&[(key.as_CFType(), value.as_CFType())]);
    // SAFETY: options is a live CFDictionary with the documented prompt key.
    unsafe { AXIsProcessTrustedWithOptions(dict.as_concrete_TypeRef()) }
}

#[cfg(target_os = "macos")]
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: core_foundation::dictionary::CFDictionaryRef)
        -> bool;
}

#[tauri::command]
pub async fn request_accessibility_access(app: tauri::AppHandle) -> Result<bool, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        return Err("当前平台未实现辅助功能授权".into());
    }
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(request_accessibility_prompt());
        })
        .map_err(|error| error.to_string())?;
        tauri::async_runtime::spawn_blocking(move || rx.recv())
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
    }
}

#[tauri::command]
pub fn open_privacy_settings(pane: String) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = pane;
        return Err("当前平台未实现系统设置跳转".into());
    }
    #[cfg(target_os = "macos")]
    {
        let (modern, classic) = match pane.as_str() {
            "accessibility" => (
                "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Accessibility",
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
            ),
            _ => (
                "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture",
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
            ),
        };
        let try_open = |url: &str| {
            std::process::Command::new("/usr/bin/open")
                .arg(url)
                .status()
                .map(|status| status.success())
                .unwrap_or(false)
        };
        if try_open(modern) || try_open(classic) {
            Ok(())
        } else {
            Err("无法打开系统设置。请手动打开「系统设置 › 隐私与安全性」。".into())
        }
    }
}

#[tauri::command]
pub fn query_desktop_permissions(
    state: tauri::State<'_, Arc<CaptureState>>,
) -> DesktopPermissionStatus {
    let shortcuts = state
        .shortcuts
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default();
    DesktopPermissionStatus {
        screen_capture: lexhalo_native_capture::preflight_screen_capture_access().is_ok(),
        accessibility: query_accessibility_trusted(),
        shortcuts,
    }
}

#[derive(Clone, serde::Serialize)]
pub struct CaptureStarted {
    pub session_id: u64,
}

#[tauri::command]
pub async fn capture_monitor(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<CaptureState>>,
    monitor_id: Option<u32>,
    request_id: u64,
    intent: String,
    langs: Option<Vec<String>>,
    ocr_kind: Option<String>,
    ocr_instance_id: Option<String>,
    silent_ocr: Option<bool>,
) -> Result<CaptureStarted, String> {
    let instance_id = ocr_instance_id.clone().unwrap_or_default();
    let kind = ocr_kind.unwrap_or_else(|| "local-native".into());
    let silent_ocr = should_suppress_main_restore(silent_ocr.unwrap_or(false), &intent, &kind);
    let host = host(app.clone(), &state);
    let settings =
        crate::desktop_store::load_settings_hydrated(&app).map_err(|error| error.to_string())?;
    let config = settings
        .ocr_configs
        .as_array()
        .and_then(|items| {
            items.iter().find(|item| {
                item.get("id").and_then(serde_json::Value::as_str) == Some(instance_id.as_str())
            })
        })
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    if is_cloud_ocr_kind(&kind) {
        if instance_id.is_empty() || config.is_null() {
            return Err("本次云 OCR 缺少执行快照".into());
        }
        if config.get("enabled").and_then(serde_json::Value::as_bool) == Some(false) {
            return Err(format!("OCR 实例 '{instance_id}' 未启用，拒绝执行"));
        }
        verify_ocr_provider_config(&kind, &config)?;
    } else if kind != "local-native" {
        return Err(format!("不支持的 OCR 提供商: {kind}"));
    }
    if kind == "local-native" {
        ocr::prewarm_ocr();
    }
    commands::remember_ocr_exec(
        state.inner(),
        request_id,
        commands::FrozenOcrExec {
            instance_id: instance_id.clone(),
            config,
            network: settings.network,
        },
    )?;
    if let Ok(mut scheduled) = host.state.scheduled.lock() {
        *scheduled = Some(commands::ScheduledCapture {
            request_id,
            intent,
            langs: resolve_ocr_langs(langs),
            ocr_kind: kind.clone(),
            ocr_instance_id: instance_id.clone(),
            silent_ocr,
        });
    }
    if let Err(error) = ensure_permission_while_visible(&app).await {
        commands::retire_ocr_exec(state.inner(), request_id);
        if let Ok(mut scheduled) = host.state.scheduled.lock() {
            *scheduled = None;
        }
        return Err(error);
    }
    let result = tauri::async_runtime::spawn_blocking(move || {
        let resolved = match monitor_id {
            Some(id) => id,
            None => default_monitor_id()?,
        };
        commands::capture_monitor_with(&host, &host.state, resolved, request_id)
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(CaptureStarted {
        session_id: result.session_id,
    })
}

#[tauri::command]
pub async fn recognize_image(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<CaptureState>>,
    data_url: String,
    langs: Option<Vec<String>>,
    session_id: Option<u64>,
    request_id: Option<u64>,
    run_id: Option<u64>,
    intent: Option<String>,
    provider: Option<String>,
    instance_id: Option<String>,
    confirm_upload: Option<bool>,
    config_revision: Option<String>,
) -> Result<OcrFinished, String> {
    let langs = resolve_ocr_langs(langs);
    let session_id = session_id.unwrap_or(0);
    let request_id = request_id.unwrap_or(0);
    let run_id = run_id.unwrap_or(0);
    let intent = intent.unwrap_or_else(|| "ocr".into());
    let provider = provider.unwrap_or_else(|| "local-native".into());
    let cancel = register_ocr_job(state.inner(), session_id, request_id, run_id);
    let jobs = state.inner().clone();
    if is_cloud_ocr_kind(&provider) {
        if confirm_upload != Some(true) {
            finish_ocr_job(state.inner(), session_id, request_id, run_id);
            return Ok(OcrFinished {
                session_id,
                request_id,
                run_id,
                intent,
                ok: false,
                class: "cancelled".into(),
                text: String::new(),
                error: Some("未确认上传，未发送选区图片".into()),
                source: provider,
            });
        }
        let instance_id = instance_id.unwrap_or_default();
        let frozen = commands::lookup_ocr_exec(state.inner(), request_id);
        let (config, network_value) = match resolve_cloud_ocr_exec(
            frozen.as_ref(),
            &instance_id,
            &provider,
            config_revision.as_deref(),
            |id| {
                let settings = match crate::desktop_store::load_settings_hydrated(&app) {
                    Ok(settings) => settings,
                    Err(error) => return Err(error.to_string()),
                };
                let config = settings
                    .ocr_configs
                    .as_array()
                    .and_then(|items| {
                        items.iter().find(|item| {
                            item.get("id").and_then(serde_json::Value::as_str) == Some(id)
                        })
                    })
                    .cloned()
                    .unwrap_or(serde_json::Value::Null);
                if config.is_null() {
                    return Err(format!("未找到 OCR 实例: {id}"));
                }
                Ok((config, settings.network))
            },
        ) {
            Ok((config, network, should_update)) => {
                if should_update {
                    commands::remember_ocr_exec(
                        state.inner(),
                        request_id,
                        commands::FrozenOcrExec {
                            instance_id: instance_id.clone(),
                            config: config.clone(),
                            network: network.clone(),
                        },
                    )?;
                }
                (config, network)
            }
            Err(error) => {
                finish_ocr_job(state.inner(), session_id, request_id, run_id);
                return Err(error);
            }
        };
        let network = crate::net::network_from_value(&network_value);
        let timeout = config
            .get("timeoutMs")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or_else(|| {
                if provider == "tencent-cloud" {
                    crate::ocr_cloud::TENCENT_OCR_TIMEOUT_MS
                } else {
                    crate::ocr_cloud::DEFAULT_OCR_TIMEOUT_MS
                }
            });
        let client = match crate::ocr_cloud::client_for_ocr(&network, timeout) {
            Ok(client) => client,
            Err(error) => {
                finish_ocr_job(&jobs, session_id, request_id, run_id);
                return Ok(OcrFinished {
                    session_id,
                    request_id,
                    run_id,
                    intent,
                    ok: false,
                    class: "error".into(),
                    text: String::new(),
                    error: Some(error.message),
                    source: provider,
                });
            }
        };
        let language = langs.first().map(|s| s.as_str()).unwrap_or("zh-Hans");
        let result = crate::ocr_cloud::recognize_ocr(
            &client, &config, &data_url, language, &intent, &cancel,
        )
        .await;
        finish_ocr_job(&jobs, session_id, request_id, run_id);
        return Ok(match result {
            Ok(text) => OcrFinished {
                session_id,
                request_id,
                run_id,
                intent,
                ok: !text.trim().is_empty(),
                class: if text.trim().is_empty() {
                    "empty".into()
                } else {
                    "ok".into()
                },
                text,
                error: None,
                source: provider,
            },
            Err(error) => OcrFinished {
                session_id,
                request_id,
                run_id,
                intent,
                ok: false,
                class: if error.kind == "cancelled" {
                    "cancelled".into()
                } else {
                    "error".into()
                },
                text: String::new(),
                error: Some(error.message),
                source: provider,
            },
        });
    }
    if provider != "local-native" {
        finish_ocr_job(state.inner(), session_id, request_id, run_id);
        return Ok(OcrFinished {
            session_id,
            request_id,
            run_id,
            intent,
            ok: false,
            class: "error".into(),
            text: String::new(),
            error: Some(format!("不支持的 OCR 提供商: {provider}")),
            source: provider,
        });
    }
    if intent == "formula" {
        finish_ocr_job(state.inner(), session_id, request_id, run_id);
        return Ok(OcrFinished {
            session_id,
            request_id,
            run_id,
            intent,
            ok: false,
            class: "error".into(),
            text: String::new(),
            error: Some("本地系统 OCR 不支持公式识别，请配置支持公式的云端或 HTTP 服务".into()),
            source: provider,
        });
    }
    tauri::async_runtime::spawn_blocking(move || {
        let finished = ocr::recognize_data_url(
            &data_url, &langs, intent, request_id, session_id, run_id, cancel,
        );
        finish_ocr_job(&jobs, session_id, request_id, run_id);
        Ok(finished)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportOcrTaskInfo {
    pub session_id: u64,
    pub request_id: u64,
    pub instance_id: String,
    pub provider: String,
    pub config_revision: String,
    pub safe_endpoint: String,
}

#[tauri::command]
pub fn prepare_import_ocr_task(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<CaptureState>>,
    instance_id: Option<String>,
) -> Result<ImportOcrTaskInfo, String> {
    let settings = crate::desktop_store::load_settings_hydrated(&app).map_err(|e| e.to_string())?;
    let instance_id = instance_id.unwrap_or_else(|| {
        settings
            .ocr_prefs
            .get("defaultInstanceId")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("local-macos")
            .to_string()
    });

    let found = settings
        .ocr_configs
        .as_array()
        .and_then(|items| {
            items.iter().find(|item| {
                item.get("id").and_then(serde_json::Value::as_str) == Some(instance_id.as_str())
            })
        })
        .cloned();

    let (config, kind) = match found {
        Some(config) => {
            if config.get("enabled").and_then(serde_json::Value::as_bool) == Some(false) {
                return Err(format!("OCR 实例 '{instance_id}' 未启用，拒绝执行"));
            }
            let kind = config
                .get("type")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_string();
            if kind.is_empty() {
                return Err("OCR 实例缺少 type 字段".into());
            }
            if is_cloud_ocr_kind(&kind) {
                verify_ocr_provider_config(&kind, &config)?;
            } else if kind != "local-native" {
                return Err(format!("不支持的 OCR 提供商: {kind}"));
            }
            (config, kind)
        }
        None => {
            if instance_id == "local-macos" || instance_id == "local-native" {
                (
                    serde_json::json!({
                        "id": instance_id,
                        "type": "local-native",
                        "enabled": true
                    }),
                    "local-native".to_string(),
                )
            } else {
                return Err(format!("未找到指定的 OCR 实例: {instance_id}"));
            }
        }
    };

    let safe_endpoint = if kind == "tencent-cloud" {
        "https://ocr.tencentcloudapi.com".to_string()
    } else if kind == "local-native" {
        "本地系统内置 OCR (离线)".to_string()
    } else {
        let ep = config
            .get("endpoint")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_else(|| {
                if kind == "openai-vision" {
                    "https://api.openai.com/v1/chat/completions"
                } else {
                    ""
                }
            });
        if let Ok(parsed) = url::Url::parse(ep) {
            let host = parsed.host_str().unwrap_or("");
            let port_str = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
            format!(
                "{}://{}{}{}",
                parsed.scheme(),
                host,
                port_str,
                parsed.path()
            )
        } else if !ep.is_empty() {
            ep.to_string()
        } else {
            "自定义接口".to_string()
        }
    };

    let config_revision = crate::ocr_cloud::config_revision(&config);
    let request_id = commands::next_import_request_id();
    let session_id = request_id;

    commands::remember_ocr_exec(
        state.inner(),
        request_id,
        commands::FrozenOcrExec {
            instance_id: instance_id.clone(),
            config,
            network: settings.network,
        },
    )?;

    Ok(ImportOcrTaskInfo {
        session_id,
        request_id,
        instance_id,
        provider: kind,
        config_revision,
        safe_endpoint,
    })
}

#[tauri::command]
pub fn cancel_single_ocr(
    state: tauri::State<'_, Arc<CaptureState>>,
    session_id: u64,
    request_id: u64,
    run_id: u64,
) -> Result<(), String> {
    commands::cancel_single_ocr_job(state.inner(), session_id, request_id, run_id);
    Ok(())
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedRegionResult {
    pub data_url: String,
    pub width: u32,
    pub height: u32,
}

#[tauri::command]
pub async fn capture_screen_region(
    app: tauri::AppHandle,
    monitor_id: Option<u32>,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
) -> Result<CapturedRegionResult, String> {
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, monitor_id, x, y, width, height);
        return Err("当前平台不支持屏幕区域重新采集".into());
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        if width == 0 || height == 0 {
            return Err("采集区域尺寸必须大于 0".into());
        }
        let resolved_monitor = match monitor_id {
            Some(id) => id,
            None => default_monitor_id()?,
        };
        ensure_permission_while_visible(&app).await?;

        let frame = tauri::async_runtime::spawn_blocking(move || {
            lexhalo_native_capture::capture(resolved_monitor)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(map_capture_error)?;

        let bytes = ocr::decode_png_data_url(&frame.data_url)?;
        let img = image::load_from_memory(&bytes).map_err(|e| format!("解析屏幕图像失败: {e}"))?;

        if x >= img.width() || y >= img.height() {
            return Err("选区坐标超出屏幕图像边界".into());
        }
        let crop_w = width.min(img.width() - x);
        let crop_h = height.min(img.height() - y);
        let cropped = img.crop_imm(x, y, crop_w, crop_h);

        let mut out_bytes = std::io::Cursor::new(Vec::new());
        cropped
            .write_to(&mut out_bytes, image::ImageFormat::Png)
            .map_err(|e| format!("编码裁剪图失败: {e}"))?;

        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(out_bytes.into_inner());
        let data_url = format!("data:image/png;base64,{b64}");

        Ok(CapturedRegionResult {
            data_url,
            width: crop_w,
            height: crop_h,
        })
    }
}

pub fn overlay_destroyed(
    app: &tauri::AppHandle,
    state: &Arc<CaptureState>,
    instance: OverlayInstance,
) {
    let host = TauriHost {
        app: app.clone(),
        state: state.clone(),
        suppress_main_restore: false,
    };
    let _ = take_job(&host.state, instance.0);
    let _ = commands::overlay_destroyed(&host, &host.state, instance);
}

fn default_monitor_id() -> Result<u32, String> {
    let monitors = lexhalo_native_capture::monitors().map_err(|error| error.to_string())?;
    monitors
        .first()
        .map(|monitor| monitor.id)
        .ok_or_else(|| "未发现可采集的显示器".into())
}

fn should_park_instead_of_order_out(is_key: bool, is_visible: bool) -> bool {
    is_key && is_visible
}

const MAIN_PARK_OFFSET: f64 = 100_000.0;

fn parked_y(y: f64, already_parked: bool) -> f64 {
    if already_parked {
        y
    } else {
        y - MAIN_PARK_OFFSET
    }
}

#[cfg(test)]
mod focus_policy_tests {
    use super::{
        parked_y, point_in_rect, should_emit_outside_click, should_park_instead_of_order_out,
    };
    use std::time::Duration;

    #[test]
    fn outside_click_guard_respects_visibility_bounds_and_grace_window() {
        assert!(point_in_rect(150.0, 250.0, 100.0, 200.0, 200.0, 100.0));
        assert!(!point_in_rect(99.0, 250.0, 100.0, 200.0, 200.0, 100.0));
        assert!(!point_in_rect(150.0, 250.0, 100.0, 200.0, 0.0, 100.0));

        assert!(!should_emit_outside_click(false, false, None, false));
        assert!(!should_emit_outside_click(true, true, None, false));
        assert!(!should_emit_outside_click(true, false, None, true));
        assert!(!should_emit_outside_click(
            true,
            false,
            Some(Duration::from_millis(80)),
            false
        ));
        assert!(should_emit_outside_click(
            true,
            false,
            Some(Duration::from_millis(200)),
            false
        ));
        assert!(should_emit_outside_click(true, false, None, false));
    }

    #[test]
    fn key_window_parks_offscreen_once_instead_of_ordering_out() {
        assert!(should_park_instead_of_order_out(true, true));
        assert!(!should_park_instead_of_order_out(false, true));
        assert!(!should_park_instead_of_order_out(true, false));
        assert_eq!(parked_y(400.0, false), 400.0 - 100_000.0);
        assert_eq!(parked_y(400.0 - 100_000.0, true), 400.0 - 100_000.0);
    }
}

#[tauri::command]
pub async fn read_selected_text(app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = app;
        return Err("划词目前只在 macOS 和 Windows 上可用".into());
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let allow_clipboard_fallback = crate::desktop_store::load_settings_hydrated(&app)
            .ok()
            .and_then(|settings| {
                settings
                    .translate_prefs
                    .get("windowsClipboardFallback")
                    .and_then(|v| v.as_bool())
            })
            .unwrap_or(true);
        tauri::async_runtime::spawn_blocking(move || {
            super::selection::read_focused_text_with_options(allow_clipboard_fallback)
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

#[tauri::command]
pub async fn is_foreground_fullscreen() -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(super::fullscreen::is_foreground_fullscreen)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn list_overlay_windows(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<CaptureState>>,
    session_id: u64,
) -> Result<super::window_snap::OverlaySnapPayload, String> {
    let snap_to_window = crate::desktop_store::load_settings_hydrated(&app)
        .ok()
        .and_then(|settings| {
            settings
                .ocr_prefs
                .get("snapToWindow")
                .and_then(|v| v.as_bool())
        })
        .unwrap_or(true);
    let id = SessionId(session_id);
    if !snap_to_window {
        return Ok(super::window_snap::OverlaySnapPayload {
            snap_to_window: false,
            windows: Vec::new(),
        });
    }
    if let Ok(guard) = state.pending_windows.lock() {
        if let Some((saved_id, windows)) = guard.as_ref() {
            if *saved_id == id {
                return Ok(super::window_snap::OverlaySnapPayload {
                    snap_to_window: true,
                    windows: windows.clone(),
                });
            }
        }
    }
    let frame = commands::overlay_frame(state.inner(), session_id)?;
    let monitor_rect = super::overlay::monitor_screen_rect(&frame.monitor);
    let windows = tauri::async_runtime::spawn_blocking(move || {
        super::window_snap::snapshot_windows_for_monitor(monitor_rect)
    })
    .await
    .map_err(|error| error.to_string())?;
    if commands::lock_machine(state.inner())
        .map(|machine| machine.owns_pending(id))
        .unwrap_or(false)
    {
        if let Ok(mut guard) = state.pending_windows.lock() {
            *guard = Some((id, windows.clone()));
        }
    }
    Ok(super::window_snap::OverlaySnapPayload {
        snap_to_window: true,
        windows,
    })
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrLayoutPayload {
    pub ok: bool,
    pub class: String,
    pub text: String,
    pub lines: Vec<super::ocr_layout::OcrLine>,
    pub paragraphs: Vec<super::ocr_layout::OcrParagraph>,
    pub image_width: u32,
    pub image_height: u32,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn recognize_image_layout(
    data_url: String,
    langs: Vec<String>,
) -> Result<OcrLayoutPayload, String> {
    let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let result = tauri::async_runtime::spawn_blocking(move || {
        super::ocr::recognize_data_url_with_layout(&data_url, &langs, cancel)
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(OcrLayoutPayload {
        ok: result.ok,
        class: result.class,
        text: result.text,
        lines: result.lines,
        paragraphs: result.paragraphs,
        image_width: result.image_width,
        image_height: result.image_height,
        error: result.error,
    })
}

#[tauri::command]
pub fn set_shortcut_recording(
    app: tauri::AppHandle,
    recording: bool,
    generation: u64,
) -> Result<(), String> {
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, recording, generation);
        return Ok(());
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let Some(state) = app.try_state::<Arc<CaptureState>>() else {
            return Err("快捷键状态不可用".into());
        };
        let _bind = state
            .shortcut_bind
            .lock()
            .map_err(|_| "快捷键状态不可用".to_string())?;
        {
            let mut current = state
                .shortcut_generation
                .lock()
                .map_err(|_| "快捷键状态不可用".to_string())?;
            if generation < *current {
                return Ok(());
            }
            *current = generation;
        }
        if recording {
            use tauri_plugin_global_shortcut::GlobalShortcutExt;
            let bound = state
                .last_bound
                .lock()
                .map_err(|_| "快捷键状态不可用".to_string())?
                .clone();
            // 仅注销本进程已记录的快捷键。
            for (_, spec) in bound.entries() {
                if spec.is_empty() {
                    continue;
                }
                let _ = app.global_shortcut().unregister(spec);
            }
            return Ok(());
        }
        let bound = state
            .last_bound
            .lock()
            .map_err(|_| "快捷键状态不可用".to_string())?
            .clone();
        bind_capture_shortcuts_locked(&app, &bound)?;
        Ok(())
    }
}

#[tauri::command]
pub fn update_desktop_shortcuts(
    app: tauri::AppHandle,
    summon: String,
    translate: String,
    ocr: String,
    selection: String,
    clipboard_translate: String,
    file_ocr: String,
    clipboard_ocr: String,
    silent_screenshot_ocr: String,
    show_ocr_window: String,
) -> Result<ShortcutRegistration, String> {
    bind_capture_shortcuts(
        &app,
        &BoundShortcutSpecs {
            summon,
            translate,
            ocr,
            selection,
            clipboard_translate,
            file_ocr,
            clipboard_ocr,
            silent_screenshot_ocr,
            show_ocr_window,
        },
    )
}

pub fn register_capture_shortcuts(app: &tauri::AppHandle) -> Result<(), String> {
    let specs =
        crate::desktop_store::try_load_shortcut_specs(app).unwrap_or_else(default_shortcut_specs);
    let status = bind_capture_shortcuts(app, &specs)?;
    if status.errors.is_empty() {
        Ok(())
    } else {
        Err(status.errors.join("；"))
    }
}

fn parse_spec_result(spec: &str) -> Result<String, String> {
    if crate::desktop_store::is_unbound_shortcut_spec(spec) {
        return Ok(String::new());
    }
    let trimmed = spec.trim().to_string();
    parse_optional_shortcut(&trimmed)?;
    Ok(trimmed)
}

fn bind_capture_shortcuts(
    app: &tauri::AppHandle,
    specs: &BoundShortcutSpecs,
) -> Result<ShortcutRegistration, String> {
    let owned = app
        .try_state::<Arc<CaptureState>>()
        .map(|state| Arc::clone(&state));
    if let Some(state) = &owned {
        let _bind = state
            .shortcut_bind
            .lock()
            .map_err(|_| "快捷键状态不可用".to_string())?;
        return bind_capture_shortcuts_locked(app, specs);
    }
    bind_capture_shortcuts_locked(app, specs)
}

fn bind_capture_shortcuts_locked(
    app: &tauri::AppHandle,
    specs: &BoundShortcutSpecs,
) -> Result<ShortcutRegistration, String> {
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, specs);
        return Ok(ShortcutRegistration::default());
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        use tauri_plugin_global_shortcut::GlobalShortcutExt;
        let parsed = ParsedShortcutSpecs {
            summon: parse_spec_result(&specs.summon),
            translate: parse_spec_result(&specs.translate),
            ocr: parse_spec_result(&specs.ocr),
            selection: parse_spec_result(&specs.selection),
            clipboard_translate: parse_spec_result(&specs.clipboard_translate),
            file_ocr: parse_spec_result(&specs.file_ocr),
            clipboard_ocr: parse_spec_result(&specs.clipboard_ocr),
            silent_screenshot_ocr: parse_spec_result(&specs.silent_screenshot_ocr),
            show_ocr_window: parse_spec_result(&specs.show_ocr_window),
        };
        let snapshot = app
            .try_state::<Arc<CaptureState>>()
            .and_then(|state| state.last_bound.lock().ok().map(|guard| guard.clone()))
            .unwrap_or_default();
        let _ = app.global_shortcut().unregister_all();
        let owned: Vec<String> = snapshot
            .entries()
            .iter()
            .map(|(_, spec)| spec.to_string())
            .collect();
        let mut claimed = HashSet::new();
        let (bound, status) = resolve_shortcut_specs(&snapshot, &parsed, |action, spec| {
            let identity = shortcut_identity(spec);
            if !identity.is_empty() && claimed.contains(&identity) {
                return Err("该快捷键已被占用".into());
            }
            let already_ours = owned.iter().any(|item| shortcut_identity(item) == identity);
            if !already_ours {
                if let Some(reason) = system_shortcut_reason(spec) {
                    return Err(reason);
                }
            }
            if !register_shortcut_action(app, action, spec) {
                return Err("该快捷键已被占用".into());
            }
            if !identity.is_empty() {
                claimed.insert(identity);
            }
            Ok(())
        });
        if let Some(state) = app.try_state::<Arc<CaptureState>>() {
            if let Ok(mut guard) = state.shortcuts.lock() {
                *guard = status.clone();
            }
            if let Ok(mut guard) = state.last_bound.lock() {
                *guard = bound.clone();
            }
        }
        crate::status_bar::sync_shortcuts(app, &bound);
        Ok(status)
    }
}

fn system_shortcut_reason(spec: &str) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        if super::system_hotkey::enabled_symbolic_hotkeys_block(spec) {
            return Some("该快捷键已被系统占用".into());
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = spec;
    }
    None
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn register_shortcut_action(app: &tauri::AppHandle, action: ShortcutAction, spec: &str) -> bool {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
    let Ok(Some(shortcut)) = parse_optional_shortcut(spec) else {
        return spec.trim().is_empty();
    };
    if let Some(action_name) = action.tray_action() {
        let handle = app.clone();
        return app
            .global_shortcut()
            .on_shortcut(shortcut, move |_app, _shortcut, event| {
                if event.state == ShortcutState::Pressed {
                    let _ = handle.emit_to(
                        "main",
                        "tray-action",
                        serde_json::json!({ "action": action_name }),
                    );
                }
            })
            .is_ok();
    }
    let result = match action {
        ShortcutAction::Summon => {
            app.global_shortcut()
                .on_shortcut(shortcut, move |app, _shortcut, event| {
                    if event.state != ShortcutState::Pressed {
                        return;
                    }
                    #[cfg(target_os = "macos")]
                    {
                        let handle = app.clone();
                        let _ = on_main(app, move || {
                            let Some(window) = handle.get_webview_window("main") else {
                                return;
                            };
                            let hide = main_ns_window(&window).map_or(false, |ns| {
                                should_hide_on_summon(ns.isVisible(), ns.isOnActiveSpace())
                            });
                            if hide {
                                let _ = window.hide();
                            } else {
                                let _ = show_main_key_now(&handle);
                            }
                        });
                    }
                    #[cfg(not(target_os = "macos"))]
                    {
                        let Some(window) = app.get_webview_window("main") else {
                            return;
                        };
                        match window.is_visible() {
                            Ok(true) => {
                                let _ = window.hide();
                            }
                            _ => {
                                show_main_key(app);
                            }
                        }
                    }
                })
        }
        ShortcutAction::Translate => {
            let handle = app.clone();
            app.global_shortcut()
                .on_shortcut(shortcut, move |_app, _shortcut, event| {
                    if event.state != ShortcutState::Pressed {
                        return;
                    }
                    let _ = handle.emit_to(
                        "main",
                        "capture-hotkey",
                        serde_json::json!({ "intent": "translate" }),
                    );
                })
        }
        ShortcutAction::Ocr => {
            let handle = app.clone();
            app.global_shortcut()
                .on_shortcut(shortcut, move |_app, _shortcut, event| {
                    if event.state != ShortcutState::Pressed {
                        return;
                    }
                    let _ = handle.emit_to(
                        "main",
                        "capture-hotkey",
                        serde_json::json!({ "intent": "ocr" }),
                    );
                })
        }
        ShortcutAction::Selection => {
            let handle = app.clone();
            app.global_shortcut()
                .on_shortcut(shortcut, move |_app, _shortcut, event| {
                    if event.state != ShortcutState::Pressed {
                        return;
                    }
                    let _ = handle.emit_to("main", "selection-hotkey", ());
                })
        }
        _ => unreachable!("菜单动作已由统一入口派发"),
    };
    result.is_ok()
}

fn parse_optional_shortcut(
    spec: &str,
) -> Result<Option<tauri_plugin_global_shortcut::Shortcut>, String> {
    let spec = spec.trim();
    if spec.is_empty() {
        return Ok(None);
    }
    Ok(Some(parse_shortcut(spec)?))
}

fn parse_shortcut(spec: &str) -> Result<tauri_plugin_global_shortcut::Shortcut, String> {
    use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};
    let mut modifiers = Modifiers::empty();
    let mut code = None;
    for part in spec.split('+').filter(|part| !part.is_empty()) {
        match part {
            "Alt" | "Option" => modifiers |= Modifiers::ALT,
            "Control" | "Ctrl" => modifiers |= Modifiers::CONTROL,
            "Shift" => modifiers |= Modifiers::SHIFT,
            "Meta" | "Super" | "Cmd" | "Command" => modifiers |= Modifiers::SUPER,
            "Space" => code = Some(Code::Space),
            other => code = Some(parse_code(other)?),
        }
    }
    let code = code.ok_or_else(|| "快捷键缺少主键".to_string())?;
    Ok(Shortcut::new(
        (!modifiers.is_empty()).then_some(modifiers),
        code,
    ))
}

fn parse_code(token: &str) -> Result<tauri_plugin_global_shortcut::Code, String> {
    use tauri_plugin_global_shortcut::Code;
    Ok(match token {
        "KeyA" | "A" => Code::KeyA,
        "KeyB" | "B" => Code::KeyB,
        "KeyC" | "C" => Code::KeyC,
        "KeyD" | "D" => Code::KeyD,
        "KeyE" | "E" => Code::KeyE,
        "KeyF" | "F" => Code::KeyF,
        "KeyG" | "G" => Code::KeyG,
        "KeyH" | "H" => Code::KeyH,
        "KeyI" | "I" => Code::KeyI,
        "KeyJ" | "J" => Code::KeyJ,
        "KeyK" | "K" => Code::KeyK,
        "KeyL" | "L" => Code::KeyL,
        "KeyM" | "M" => Code::KeyM,
        "KeyN" | "N" => Code::KeyN,
        "KeyO" | "O" => Code::KeyO,
        "KeyP" | "P" => Code::KeyP,
        "KeyQ" | "Q" => Code::KeyQ,
        "KeyR" | "R" => Code::KeyR,
        "KeyS" | "S" => Code::KeyS,
        "KeyT" | "T" => Code::KeyT,
        "KeyU" | "U" => Code::KeyU,
        "KeyV" | "V" => Code::KeyV,
        "KeyW" | "W" => Code::KeyW,
        "KeyX" | "X" => Code::KeyX,
        "KeyY" | "Y" => Code::KeyY,
        "KeyZ" | "Z" => Code::KeyZ,
        "Digit0" | "0" => Code::Digit0,
        "Digit1" | "1" => Code::Digit1,
        "Digit2" | "2" => Code::Digit2,
        "Digit3" | "3" => Code::Digit3,
        "Digit4" | "4" => Code::Digit4,
        "Digit5" | "5" => Code::Digit5,
        "Digit6" | "6" => Code::Digit6,
        "Digit7" | "7" => Code::Digit7,
        "Digit8" | "8" => Code::Digit8,
        "Digit9" | "9" => Code::Digit9,
        other => return Err(format!("不支持的按键：{other}")),
    })
}

#[tauri::command]
pub fn copy_png_image(data_url: String) -> Result<(), String> {
    let bytes = ocr::decode_png_data_url(&data_url)?;
    #[cfg(target_os = "macos")]
    {
        return copy_png_image_macos(&bytes);
    }
    #[cfg(target_os = "windows")]
    {
        return crate::media::copy_png_image_windows(&bytes);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = bytes;
        Err("尚未实现".into())
    }
}

#[cfg(target_os = "macos")]
fn copy_png_image_macos(bytes: &[u8]) -> Result<(), String> {
    use objc2::rc::autoreleasepool;
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypePNG};
    use objc2_foundation::NSData;
    autoreleasepool(|_| {
        let data = NSData::with_bytes(bytes);
        let pasteboard = NSPasteboard::generalPasteboard();
        pasteboard.clearContents();
        // SAFETY: NSPasteboardTypePNG is an AppKit constant NSString.
        if unsafe { pasteboard.setData_forType(Some(&data), &NSPasteboardTypePNG) } {
            Ok(())
        } else {
            Err("无法写入剪贴板".into())
        }
    })
}

#[tauri::command]
pub async fn list_ocr_languages() -> Result<Vec<String>, String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        tauri::async_runtime::spawn_blocking(ocr::list_ocr_languages)
            .await
            .map_err(|error| error.to_string())?
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Ok(Vec::new())
    }
}

fn settings_entry(screen: Option<&str>) -> String {
    match screen {
        Some(screen)
            if screen.starts_with("settings-")
                && !screen.contains(['/', '?', '&', '#', '\\', '%']) =>
        {
            format!("settings.html?screen={screen}")
        }
        _ => "settings.html".to_owned(),
    }
}

fn create_settings_window(app: &tauri::AppHandle, screen: Option<&str>) -> Result<(), String> {
    let window = WebviewWindowBuilder::new(
        app,
        "settings",
        WebviewUrl::App(settings_entry(screen).into()),
    )
    .disable_drag_drop_handler()
    .title("设置")
    .decorations(true)
    .inner_size(920.0, 640.0)
    .min_inner_size(760.0, 520.0)
    .visible(true)
    .center()
    .build()
    .map_err(|error| format!("无法打开设置窗口: {error}"))?;
    #[cfg(target_os = "macos")]
    set_macos_dock_visible_now(true);
    let _ = window.set_focus();
    Ok(())
}

fn focus_settings_window(app: &tauri::AppHandle) -> Result<(), String> {
    let Some(window) = app.get_webview_window("settings") else {
        return create_settings_window(app, None);
    };
    let _ = window.unminimize();
    #[cfg(target_os = "macos")]
    set_macos_dock_visible_now(true);
    window
        .show()
        .map_err(|error| format!("无法显示设置窗口: {error}"))?;
    window
        .set_focus()
        .map_err(|error| format!("无法聚焦设置窗口: {error}"))?;
    window
        .center()
        .map_err(|error| format!("无法居中设置窗口: {error}"))?;
    Ok(())
}

#[tauri::command]
pub fn open_desktop_settings(app: tauri::AppHandle) -> Result<(), String> {
    open_desktop_settings_screen(app, None)
}

pub fn open_desktop_settings_screen(
    app: tauri::AppHandle,
    screen: Option<String>,
) -> Result<(), String> {
    if app.get_webview_window("settings").is_some() {
        #[cfg(target_os = "macos")]
        {
            let handle = app.clone();
            return run_sync_on_main(&app, move || focus_settings_window(&handle))?;
        }
        #[cfg(not(target_os = "macos"))]
        return focus_settings_window(&app);
    }
    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        return run_sync_on_main(&app, move || {
            create_settings_window(&handle, screen.as_deref())
        })?;
    }
    #[cfg(not(target_os = "macos"))]
    create_settings_window(&app, screen.as_deref())
}

#[tauri::command]
pub fn close_desktop_settings(app: tauri::AppHandle) -> Result<(), String> {
    let close = {
        let handle = app.clone();
        move || {
            if let Some(window) = handle.get_webview_window("settings") {
                window
                    .destroy()
                    .map_err(|error| format!("无法关闭设置窗口: {error}"))?;
            }
            #[cfg(target_os = "macos")]
            set_macos_dock_visible_now(false);
            Ok(())
        }
    };
    #[cfg(target_os = "macos")]
    {
        return run_sync_on_main(&app, close)?;
    }
    #[cfg(not(target_os = "macos"))]
    close()
}

#[cfg(test)]
mod owned_window_tests {
    use super::*;
    use crate::capture::commands::CaptureState;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    #[derive(Default)]
    struct RecordingWindows {
        settings_exists: AtomicBool,
        settings_visible: AtomicBool,
        main_visible: AtomicBool,
        fail_hide_main: AtomicBool,
        fail_show_settings: AtomicBool,
        fail_show_main: AtomicBool,
        settings_hides: AtomicUsize,
        settings_shows: AtomicUsize,
        main_hides: AtomicUsize,
        main_shows: AtomicUsize,
    }

    impl ProductWindows for RecordingWindows {
        fn settings_present(&self) -> bool {
            self.settings_exists.load(Ordering::SeqCst)
        }

        fn settings_is_visible(&self) -> Result<bool, String> {
            Ok(self.settings_visible.load(Ordering::SeqCst))
        }

        fn hide_settings_window(&self) -> Result<(), String> {
            self.settings_visible.store(false, Ordering::SeqCst);
            self.settings_hides.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        fn show_settings_window(&self) -> Result<(), String> {
            if self.fail_show_settings.load(Ordering::SeqCst) {
                return Err("controlled settings restore failure".into());
            }
            self.settings_visible.store(true, Ordering::SeqCst);
            self.settings_shows.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        fn main_is_visible(&self) -> Result<bool, String> {
            Ok(self.main_visible.load(Ordering::SeqCst))
        }

        fn hide_main_window(&self) -> Result<(), String> {
            self.main_hides.fetch_add(1, Ordering::SeqCst);
            if self.fail_hide_main.load(Ordering::SeqCst) {
                return Err("找不到主窗口".into());
            }
            self.main_visible.store(false, Ordering::SeqCst);
            Ok(())
        }

        fn show_main_window(&self) -> Result<(), String> {
            self.main_shows.fetch_add(1, Ordering::SeqCst);
            if self.fail_show_main.load(Ordering::SeqCst) {
                return Err("找不到主窗口".into());
            }
            self.main_visible.store(true, Ordering::SeqCst);
            Ok(())
        }

        fn focus_main_window(&self) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn hide_main_failure_restores_settings_immediately() {
        let state = CaptureState::default();
        let windows = RecordingWindows::default();
        windows.settings_exists.store(true, Ordering::SeqCst);
        windows.settings_visible.store(true, Ordering::SeqCst);
        windows.fail_hide_main.store(true, Ordering::SeqCst);
        let error = hide_owned_windows(&windows, &state).unwrap_err();
        assert!(error.contains("找不到主窗口"));
        assert!(windows.settings_visible.load(Ordering::SeqCst));
        assert_eq!(windows.settings_hides.load(Ordering::SeqCst), 1);
        assert_eq!(windows.settings_shows.load(Ordering::SeqCst), 1);
        assert!(!*state.settings_hidden.lock().unwrap());
    }

    #[test]
    fn silent_local_ocr_restores_settings_without_showing_main() {
        let state = CaptureState::default();
        let windows = RecordingWindows::default();
        windows.settings_exists.store(true, Ordering::SeqCst);
        windows.settings_visible.store(true, Ordering::SeqCst);
        hide_settings_if_visible(&windows, &state).unwrap();

        restore_capture_main(&windows, &state, true).unwrap();

        assert!(windows.settings_visible.load(Ordering::SeqCst));
        assert_eq!(windows.settings_shows.load(Ordering::SeqCst), 1);
        assert_eq!(windows.main_shows.load(Ordering::SeqCst), 0);
        assert!(!*state.settings_hidden.lock().unwrap());
    }

    #[test]
    fn settings_restore_failure_keeps_ownership_for_later_restore() {
        let state = CaptureState::default();
        let windows = RecordingWindows::default();
        windows.settings_exists.store(true, Ordering::SeqCst);
        windows.settings_visible.store(true, Ordering::SeqCst);
        windows.main_visible.store(true, Ordering::SeqCst);
        windows.fail_hide_main.store(true, Ordering::SeqCst);
        windows.fail_show_settings.store(true, Ordering::SeqCst);
        let error = hide_owned_windows(&windows, &state).unwrap_err();
        assert!(error.contains("找不到主窗口"));
        assert!(error.contains("controlled settings restore failure"));
        assert!(!windows.settings_visible.load(Ordering::SeqCst));
        assert!(*state.settings_hidden.lock().unwrap());

        windows.fail_show_settings.store(false, Ordering::SeqCst);
        windows.fail_show_main.store(true, Ordering::SeqCst);
        let restore = restore_owned_windows(&windows, &state).unwrap_err();
        assert!(restore.contains("找不到主窗口"));
        assert!(windows.settings_visible.load(Ordering::SeqCst));
        assert!(!*state.settings_hidden.lock().unwrap());
    }

    #[test]
    fn hidden_main_stays_hidden_on_cancel_restore() {
        let state = CaptureState::default();
        let windows = RecordingWindows::default();
        windows.settings_exists.store(true, Ordering::SeqCst);
        windows.settings_visible.store(true, Ordering::SeqCst);
        windows.main_visible.store(false, Ordering::SeqCst);

        hide_owned_windows(&windows, &state).unwrap();
        assert!(!*state.main_hidden.lock().unwrap());

        restore_owned_windows(&windows, &state).unwrap();
        assert_eq!(windows.main_shows.load(Ordering::SeqCst), 0);
        assert!(!windows.main_visible.load(Ordering::SeqCst));
        assert!(windows.settings_visible.load(Ordering::SeqCst));
        assert_eq!(windows.settings_shows.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn visible_main_is_restored_once_after_hide() {
        let state = CaptureState::default();
        let windows = RecordingWindows::default();
        windows.main_visible.store(true, Ordering::SeqCst);

        hide_owned_windows(&windows, &state).unwrap();
        assert!(*state.main_hidden.lock().unwrap());
        assert!(!windows.main_visible.load(Ordering::SeqCst));

        restore_owned_windows(&windows, &state).unwrap();
        assert_eq!(windows.main_shows.load(Ordering::SeqCst), 1);
        assert!(windows.main_visible.load(Ordering::SeqCst));
        assert!(!*state.main_hidden.lock().unwrap());
    }

    #[test]
    fn cloud_ocr_kind_predicate() {
        assert!(is_cloud_ocr_kind("tencent-cloud"));
        assert!(is_cloud_ocr_kind("baidu-ocr"));
        assert!(is_cloud_ocr_kind("openai-vision"));
        assert!(is_cloud_ocr_kind("custom-http"));
        assert!(!is_cloud_ocr_kind("local-native"));
        assert!(!is_cloud_ocr_kind("unknown-ocr"));
        assert!(!is_cloud_ocr_kind(""));
    }

    #[test]
    fn silent_restore_is_limited_to_local_ocr_intent() {
        assert!(should_suppress_main_restore(true, "ocr", "local-native"));
        assert!(!should_suppress_main_restore(
            true,
            "formula",
            "local-native"
        ));
        assert!(!should_suppress_main_restore(true, "ocr", "tencent-cloud"));
        assert!(!should_suppress_main_restore(false, "ocr", "local-native"));
    }

    #[test]
    fn verify_ocr_provider_config_matching() {
        let vision_cfg = serde_json::json!({ "type": "openai-vision" });
        let custom_cfg = serde_json::json!({ "type": "custom-http" });
        let tencent_cfg = serde_json::json!({ "type": "tencent-cloud" });
        let no_type_cfg = serde_json::json!({ "id": "1" });

        // Matching provider & config type
        assert!(verify_ocr_provider_config("openai-vision", &vision_cfg).is_ok());
        assert!(verify_ocr_provider_config("custom-http", &custom_cfg).is_ok());
        assert!(verify_ocr_provider_config("tencent-cloud", &tencent_cfg).is_ok());

        // Mismatched provider & config type
        let err1 = verify_ocr_provider_config("openai-vision", &custom_cfg).unwrap_err();
        assert!(err1.contains("不匹配"));

        let err2 = verify_ocr_provider_config("custom-http", &tencent_cfg).unwrap_err();
        assert!(err2.contains("不匹配"));

        // Missing type
        let err3 = verify_ocr_provider_config("openai-vision", &no_type_cfg).unwrap_err();
        assert!(err3.contains("缺少 type 字段"));

        // Unsupported provider
        let err4 = verify_ocr_provider_config("local-native", &vision_cfg).unwrap_err();
        assert!(err4.contains("不支持的 OCR 提供商"));
    }

    #[test]
    fn resolve_cloud_ocr_exec_same_instance_no_revision() {
        let frozen = commands::FrozenOcrExec {
            instance_id: "inst-1".into(),
            config: serde_json::json!({
                "id": "inst-1",
                "type": "custom-http",
                "enabled": true
            }),
            network: serde_json::json!({ "proxyMode": "direct" }),
        };
        let res = resolve_cloud_ocr_exec(Some(&frozen), "inst-1", "custom-http", None, |_| {
            unreachable!("lookup should not be called when no revision and same instance")
        });
        let (config, network, should_update) = res.expect("should succeed");
        assert_eq!(config["id"], "inst-1");
        assert_eq!(network["proxyMode"], "direct");
        assert!(!should_update);
    }

    #[test]
    fn resolve_cloud_ocr_exec_cross_instance_rejected_without_revision() {
        let frozen = commands::FrozenOcrExec {
            instance_id: "inst-1".into(),
            config: serde_json::json!({
                "id": "inst-1",
                "type": "custom-http",
                "enabled": true
            }),
            network: serde_json::json!({}),
        };
        let res = resolve_cloud_ocr_exec(
            Some(&frozen),
            "inst-2",
            "custom-http",
            None,
            |_| unreachable!(),
        );
        let err = res.unwrap_err();
        assert!(err.contains("切换 OCR 实例必须提供配置版本校验值"));
    }

    #[test]
    fn resolve_cloud_ocr_exec_missing_frozen_without_revision() {
        let res = resolve_cloud_ocr_exec(None, "inst-1", "custom-http", None, |_| unreachable!());
        let err = res.unwrap_err();
        assert!(err.contains("执行快照已失效"));
    }

    #[test]
    fn resolve_cloud_ocr_exec_with_matching_revision() {
        let target_config = serde_json::json!({
            "id": "inst-target",
            "type": "openai-vision",
            "enabled": true,
            "endpoint": "https://api.openai.com/v1/chat/completions",
            "model": "gpt-4o"
        });
        let rev = crate::ocr_cloud::config_revision(&target_config);

        let res = resolve_cloud_ocr_exec(
            Some(&commands::FrozenOcrExec {
                instance_id: "previous".into(),
                config: serde_json::json!({"type":"local-native"}),
                network: serde_json::json!({"proxyMode":"system"}),
            }),
            "inst-target",
            "openai-vision",
            Some(&rev),
            |id| {
                assert_eq!(id, "inst-target");
                Ok((
                    target_config.clone(),
                    serde_json::json!({ "proxyMode": "system" }),
                ))
            },
        );
        let (config, network, should_update) = res.expect("should match revision");
        assert_eq!(config["id"], "inst-target");
        assert_eq!(network["proxyMode"], "system");
        assert!(should_update);
    }

    #[test]
    fn resolve_cloud_ocr_exec_with_mismatched_revision() {
        let target_config = serde_json::json!({
            "id": "inst-target",
            "type": "openai-vision",
            "enabled": true,
            "endpoint": "https://api.openai.com/v1/chat/completions",
            "model": "gpt-4o"
        });
        let res = resolve_cloud_ocr_exec(
            Some(&commands::FrozenOcrExec {
                instance_id: "previous".into(),
                config: serde_json::json!({"type":"local-native"}),
                network: serde_json::json!({"proxyMode":"system"}),
            }),
            "inst-target",
            "openai-vision",
            Some("wrong-revision-hash"),
            |_| Ok((target_config.clone(), serde_json::json!({}))),
        );
        let err = res.unwrap_err();
        assert!(err.contains("OCR 实例配置已发生变更"));
    }

    #[test]
    fn resolve_cloud_ocr_exec_disabled_target_rejected() {
        let target_config = serde_json::json!({
            "id": "inst-disabled",
            "type": "openai-vision",
            "enabled": false,
        });
        let rev = crate::ocr_cloud::config_revision(&target_config);
        let res = resolve_cloud_ocr_exec(
            Some(&commands::FrozenOcrExec {
                instance_id: "previous".into(),
                config: serde_json::json!({"type":"local-native"}),
                network: serde_json::json!({"proxyMode":"system"}),
            }),
            "inst-disabled",
            "openai-vision",
            Some(&rev),
            |_| Ok((target_config.clone(), serde_json::json!({}))),
        );
        let err = res.unwrap_err();
        assert!(err.contains("未启用"));
    }
    #[test]
    fn revised_instance_keeps_original_capture_network() {
        let config = serde_json::json!({"id":"b", "type":"custom-http", "enabled":true});
        let frozen = commands::FrozenOcrExec {
            instance_id: "a".into(),
            config: serde_json::json!({"type":"local-native"}),
            network: serde_json::json!({"proxyMode":"direct"}),
        };
        let revision = crate::ocr_cloud::config_revision(&config);
        let (_, network, updated) =
            resolve_cloud_ocr_exec(Some(&frozen), "b", "custom-http", Some(&revision), |_| {
                Ok((config, serde_json::json!({"proxyMode":"custom"})))
            })
            .unwrap();
        assert!(updated);
        assert_eq!(network["proxyMode"], "direct");
    }

    #[test]
    fn summon_hides_only_when_visible_on_active_space() {
        assert!(!should_hide_on_summon(false, false));
        assert!(!should_hide_on_summon(false, true));
        assert!(!should_hide_on_summon(true, false));
        assert!(should_hide_on_summon(true, true));
    }

    #[test]
    fn alloc_redirect_is_one_shot_and_matches_only_tao_window() {
        let armed = AtomicBool::new(true);
        assert!(!should_redirect_alloc_to_panel(c"NSWindow", &armed));
        assert!(armed.load(Ordering::SeqCst));
        assert!(should_redirect_alloc_to_panel(c"TaoWindow", &armed));
        assert!(!armed.load(Ordering::SeqCst));
        assert!(!should_redirect_alloc_to_panel(c"TaoWindow", &armed));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn float_panel_class_exposes_expected_superclass_ivar_and_methods() {
        use objc2::{class, sel};
        use objc2_app_kit::{NSFloatingWindowLevel, NSMainMenuWindowLevel, NSWindowStyleMask};

        let cls = float_panel_class();
        assert_eq!(cls.superclass(), Some(class!(NSPanel)));
        assert!(cls.instance_variable(c"focusable").is_some());
        for selector in [
            sel!(initWithContentRect:styleMask:backing:defer:),
            sel!(setStyleMask:),
            sel!(setLevel:),
            sel!(canBecomeKeyWindow),
            sel!(canBecomeMainWindow),
            sel!(sendEvent:),
        ] {
            assert!(
                cls.instance_method(selector).is_some(),
                "missing method {}",
                selector.name().to_str().unwrap_or("<non-utf8>")
            );
        }

        let mask = enforced_float_style_mask(NSWindowStyleMask::Borderless);
        assert!(mask.contains(NSWindowStyleMask::Borderless));
        assert!(mask.contains(NSWindowStyleMask::NonactivatingPanel));

        assert_eq!(
            enforced_float_level(NSFloatingWindowLevel),
            NSMainMenuWindowLevel
        );
        assert_eq!(
            enforced_float_level(NSMainMenuWindowLevel + 10),
            NSMainMenuWindowLevel + 10
        );
    }

    #[test]
    fn macos_bundle_config_launches_as_agent_and_defers_main_window() {
        let manifest_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let plist = std::fs::read_to_string(manifest_dir.join("Info.plist")).unwrap();
        assert!(plist.contains("<key>LSUIElement</key>"));
        assert!(plist.contains("<true/>"));

        let tauri_conf: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(manifest_dir.join("tauri.conf.json")).unwrap(),
        )
        .unwrap();
        let main_win = tauri_conf["app"]["windows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|w| w["label"] == "main")
            .expect("main window config");
        assert_eq!(main_win["create"], serde_json::json!(false));
    }

    #[test]
    fn macos_dock_follows_settings_window_lifecycle() {
        assert!(should_show_macos_dock(true));
        assert!(!should_show_macos_dock(false));
    }
}
