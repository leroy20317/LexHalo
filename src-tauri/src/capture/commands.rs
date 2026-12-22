//! Command and cleanup wrappers. Tests drive this module, not a copy of `main.rs`.

use super::overlay::{self, ConfigureError};
use super::session::{CaptureMachine, Effects, OverlayInstance, SessionId};
use super::shortcuts::{default_shortcut_specs, BoundShortcutSpecs};
use lexhalo_native_capture::{CapturedFrame, MonitorInfo};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

pub use super::shortcuts::ShortcutRegistration;

pub struct CaptureJob {
    pub intent: String,
    pub request_id: u64,
    pub langs: Vec<String>,
    pub ocr_kind: String,
    pub ocr_instance_id: String,
    pub silent_ocr: bool,
}

#[derive(Clone)]
pub struct ScheduledCapture {
    pub request_id: u64,
    pub intent: String,
    pub langs: Vec<String>,
    pub ocr_kind: String,
    pub ocr_instance_id: String,
    pub silent_ocr: bool,
}

pub type OcrJobKey = (u64, u64, u64);

#[derive(Clone)]
pub struct FrozenOcrExec {
    pub instance_id: String,
    pub config: serde_json::Value,
    pub network: serde_json::Value,
}

pub struct CaptureState {
    pub machine: Mutex<CaptureMachine>,
    pub pending: Mutex<Option<(SessionId, CapturedFrame)>>,
    pub pending_rgba: Mutex<Option<(SessionId, Vec<u8>)>>,
    pub pending_windows: Mutex<Option<(SessionId, Vec<super::window_snap::WindowSnapRect>)>>,
    pub jobs: Mutex<HashMap<u64, CaptureJob>>,
    pub scheduled: Mutex<Option<ScheduledCapture>>,
    pub shortcuts: Mutex<ShortcutRegistration>,
    pub last_bound: Mutex<BoundShortcutSpecs>,
    /// Serializes shortcut suspend/resume so a late unregister cannot land after a newer bind.
    pub shortcut_bind: Mutex<()>,
    pub shortcut_generation: Mutex<u64>,
    pub ocr_jobs: Mutex<HashMap<OcrJobKey, Arc<AtomicBool>>>,
    pub ocr_exec: Mutex<HashMap<u64, FrozenOcrExec>>,
    /// Settings was visible when this capture hid product windows.
    /// Stays set until a successful restore so a newer session can inherit it.
    pub settings_hidden: Mutex<bool>,
    /// Main window was visible when this capture hid product windows.
    /// Stays set until a successful restore so cancel never pops up a previously hidden window.
    pub main_hidden: Mutex<bool>,
}

impl Default for CaptureState {
    fn default() -> Self {
        Self {
            machine: Mutex::new(CaptureMachine::default()),
            pending: Mutex::new(None),
            pending_rgba: Mutex::new(None),
            pending_windows: Mutex::new(None),
            jobs: Mutex::new(HashMap::new()),
            scheduled: Mutex::new(None),
            shortcuts: Mutex::new(ShortcutRegistration::default()),
            last_bound: Mutex::new(default_shortcut_specs()),
            shortcut_bind: Mutex::new(()),
            shortcut_generation: Mutex::new(0),
            ocr_jobs: Mutex::new(HashMap::new()),
            ocr_exec: Mutex::new(HashMap::new()),
            settings_hidden: Mutex::new(false),
            main_hidden: Mutex::new(false),
        }
    }
}

const MAX_CAPTURE_EXEC: usize = 16;
const MAX_IMPORT_EXEC: usize = 128;
pub const MIN_IMPORT_REQUEST_ID: u64 = 1_000_000_000;

pub fn remember_ocr_exec(
    state: &CaptureState,
    request_id: u64,
    snapshot: FrozenOcrExec,
) -> Result<(), String> {
    let mut map = state.ocr_exec.lock().map_err(|_| "OCR 任务状态不可用")?;
    if !map.contains_key(&request_id) {
        if request_id >= MIN_IMPORT_REQUEST_ID {
            if map
                .keys()
                .filter(|id| **id >= MIN_IMPORT_REQUEST_ID)
                .count()
                >= MAX_IMPORT_EXEC
            {
                return Err("待处理图片过多，请先完成或取消已有图片后重试".into());
            }
        } else if map.keys().filter(|id| **id < MIN_IMPORT_REQUEST_ID).count() >= MAX_CAPTURE_EXEC {
            if let Some(oldest) = map
                .keys()
                .filter(|id| **id < MIN_IMPORT_REQUEST_ID)
                .min()
                .copied()
            {
                map.remove(&oldest);
            }
        }
    }
    map.insert(request_id, snapshot);
    Ok(())
}

pub fn lookup_ocr_exec(state: &CaptureState, request_id: u64) -> Option<FrozenOcrExec> {
    state
        .ocr_exec
        .lock()
        .ok()
        .and_then(|map| map.get(&request_id).cloned())
}

pub fn retire_ocr_exec(state: &CaptureState, request_id: u64) {
    if let Ok(mut map) = state.ocr_exec.lock() {
        map.remove(&request_id);
    }
}

pub fn register_ocr_job(
    state: &CaptureState,
    session_id: u64,
    request_id: u64,
    run_id: u64,
) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    if let Ok(mut jobs) = state.ocr_jobs.lock() {
        for ((job_session, job_request, _), old) in jobs.iter() {
            if *job_session == session_id && *job_request == request_id {
                old.store(true, Ordering::SeqCst);
            }
        }
        jobs.insert((session_id, request_id, run_id), flag.clone());
    }
    flag
}

pub fn finish_ocr_job(state: &CaptureState, session_id: u64, request_id: u64, run_id: u64) {
    if let Ok(mut jobs) = state.ocr_jobs.lock() {
        jobs.remove(&(session_id, request_id, run_id));
    }
    if request_id >= MIN_IMPORT_REQUEST_ID {
        retire_ocr_exec(state, request_id);
    }
}

pub fn cancel_single_ocr_job(state: &CaptureState, session_id: u64, request_id: u64, run_id: u64) {
    if let Ok(jobs) = state.ocr_jobs.lock() {
        if let Some(flag) = jobs.get(&(session_id, request_id, run_id)) {
            flag.store(true, Ordering::SeqCst);
        }
    }
    if request_id >= MIN_IMPORT_REQUEST_ID {
        retire_ocr_exec(state, request_id);
    }
}

static NEXT_IMPORT_ID: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(MIN_IMPORT_REQUEST_ID);

pub fn next_import_request_id() -> u64 {
    NEXT_IMPORT_ID.fetch_add(1, Ordering::SeqCst)
}

pub fn cancel_capture_ocr_jobs(state: &CaptureState) {
    if let Ok(jobs) = state.ocr_jobs.lock() {
        for ((_, request_id, _), flag) in jobs.iter() {
            if *request_id < MIN_IMPORT_REQUEST_ID {
                flag.store(true, Ordering::SeqCst);
            }
        }
    }
    if let Ok(mut snapshots) = state.ocr_exec.lock() {
        snapshots.retain(|request_id, _| *request_id >= MIN_IMPORT_REQUEST_ID);
    }
}

pub fn cancel_ocr_jobs(state: &CaptureState) {
    if let Ok(jobs) = state.ocr_jobs.lock() {
        for flag in jobs.values() {
            flag.store(true, Ordering::SeqCst);
        }
    }
    let request_ids = state
        .ocr_exec
        .lock()
        .ok()
        .map(|map| map.keys().copied().collect::<Vec<_>>())
        .unwrap_or_default();
    for request_id in request_ids {
        retire_ocr_exec(state, request_id);
    }
}

pub fn remember_job(state: &CaptureState, session_id: u64, intent: String, request_id: u64) {
    remember_job_with_langs(state, session_id, intent, request_id, Vec::new());
}

pub fn remember_job_with_langs(
    state: &CaptureState,
    session_id: u64,
    intent: String,
    request_id: u64,
    langs: Vec<String>,
) {
    remember_job_full(
        state,
        session_id,
        intent,
        request_id,
        langs,
        "local-native".into(),
        String::new(),
        false,
    );
}

pub fn remember_job_full(
    state: &CaptureState,
    session_id: u64,
    intent: String,
    request_id: u64,
    langs: Vec<String>,
    ocr_kind: String,
    ocr_instance_id: String,
    silent_ocr: bool,
) {
    if let Ok(mut jobs) = state.jobs.lock() {
        jobs.insert(
            session_id,
            CaptureJob {
                intent,
                request_id,
                langs,
                ocr_kind,
                ocr_instance_id,
                silent_ocr,
            },
        );
    }
}

pub fn take_job(state: &CaptureState, session_id: u64) -> Option<CaptureJob> {
    state
        .jobs
        .lock()
        .ok()
        .and_then(|mut jobs| jobs.remove(&session_id))
}

#[derive(Clone, Serialize, Deserialize)]
pub struct OverlayCrop {
    pub session_id: u64,
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    #[serde(default)]
    pub monitor_id: Option<u32>,
    #[serde(default)]
    pub action: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct NativeCaptureResult {
    pub session_id: u64,
    #[serde(flatten)]
    pub frame: CapturedFrame,
}

#[derive(Clone, Serialize)]
pub struct SessionEvent {
    pub session_id: u64,
    #[serde(default)]
    pub request_id: u64,
}

pub trait CaptureHost {
    fn hide_main(&self) -> Result<(), String>;
    fn restore_main(&self) -> Result<(), String>;
    /// Whether `restore_main` intentionally leaves the product window hidden.
    /// The capture machine must retain ownership until OCR finishes.
    fn main_restore_suppressed(&self) -> bool {
        false
    }
    fn emit_session(&self, id: SessionId, request_id: u64) -> Result<(), String>;
    fn emit_result(&self, crop: &OverlayCrop) -> Result<(), String>;
    fn emit_cancelled(&self, id: SessionId) -> Result<(), String>;
    fn open_overlay(
        &self,
        id: SessionId,
        monitor: &MonitorInfo,
    ) -> Result<OverlayInstance, ConfigureError>;
    fn close_overlay(&self, instance: OverlayInstance) -> Result<(), String>;
    fn wait_and_capture(&self, id: SessionId, monitor_id: u32) -> Result<CapturedFrame, String>;
    fn observe_setup(&self) {}
}

pub fn lock_machine(
    state: &CaptureState,
) -> Result<std::sync::MutexGuard<'_, CaptureMachine>, String> {
    state.machine.lock().map_err(|error| error.to_string())
}

pub fn clear_pending(state: &CaptureState, id: SessionId) {
    if let Ok(mut pending) = state.pending.lock() {
        if pending.as_ref().is_some_and(|(session, _)| *session == id) {
            *pending = None;
        }
    }
    if let Ok(mut rgba) = state.pending_rgba.lock() {
        if rgba.as_ref().is_some_and(|(session, _)| *session == id) {
            *rgba = None;
        }
    }
    if let Ok(mut windows) = state.pending_windows.lock() {
        if windows.as_ref().is_some_and(|(session, _)| *session == id) {
            *windows = None;
        }
    }
}

pub fn apply_effects<H: CaptureHost>(
    host: &H,
    state: &CaptureState,
    effects: Effects,
) -> Result<(), String> {
    if let Ok(mut machine) = lock_machine(state) {
        machine.begin_cleanup();
    }
    let mut errors = Vec::new();
    if effects.close_overlay {
        if let Some(id) = effects.session_id {
            let instance = OverlayInstance(id.0);
            let allowed = lock_machine(state)
                .map(|machine| machine.owns_overlay(id, instance))
                .unwrap_or(false);
            if allowed {
                match host.close_overlay(instance) {
                    Ok(()) => {
                        if let Ok(mut machine) = lock_machine(state) {
                            machine.confirm_closed(id, instance);
                        }
                    }
                    Err(error) => errors.push(error),
                }
            }
        }
    }
    if effects.restore_main {
        if let Some(id) = effects.session_id {
            let allowed = lock_machine(state)
                .map(|machine| machine.owns_hidden_main(id))
                .unwrap_or(false);
            if allowed {
                let suppressed = host.main_restore_suppressed();
                match host.restore_main() {
                    Ok(()) => {
                        if !suppressed {
                            if let Ok(mut machine) = lock_machine(state) {
                                machine.confirm_restored(id);
                            }
                        }
                    }
                    Err(error) => errors.push(error),
                }
            }
        }
    }
    if effects.emit_cancelled {
        if let Some(id) = effects.session_id {
            if let Err(error) = host.emit_cancelled(id) {
                errors.push(error);
            }
        }
    }
    let leftovers = lock_machine(state)
        .map(|mut machine| machine.take_leftovers())
        .unwrap_or_default();
    for instance in leftovers {
        match host.close_overlay(instance) {
            Ok(()) => {}
            Err(error) => {
                if let Ok(mut machine) = lock_machine(state) {
                    machine.push_leftover(instance);
                }
                errors.push(error);
            }
        }
    }
    if let Ok(mut machine) = lock_machine(state) {
        machine.end_cleanup();
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("；"))
    }
}

fn merge_error(primary: String, cleanup: Result<(), String>) -> String {
    match cleanup {
        Ok(()) => primary,
        Err(cleanup) => format!("{primary}；{cleanup}"),
    }
}

fn combine(emit: Result<(), String>, cleanup: Result<(), String>) -> Result<(), String> {
    match (emit, cleanup) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(emit), Ok(())) => Err(emit),
        (Ok(()), Err(cleanup)) => Err(cleanup),
        (Err(emit), Err(cleanup)) => Err(format!("{emit}；{cleanup}")),
    }
}

pub fn overlay_frame(state: &CaptureState, session_id: u64) -> Result<CapturedFrame, String> {
    let id = SessionId(session_id);
    if !lock_machine(state)?.owns_pending(id) {
        return Err("没有待框选的静态帧".into());
    }
    state
        .pending
        .lock()
        .map_err(|error| error.to_string())?
        .as_ref()
        .filter(|(session, _)| *session == id)
        .map(|(_, frame)| frame.clone())
        .ok_or_else(|| "没有待框选的静态帧".into())
}

pub fn crop_pending_frame(
    state: &CaptureState,
    session_id: u64,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<String, String> {
    if width == 0 || height == 0 || x < 0 || y < 0 {
        return Err("裁剪结果无效".into());
    }
    let id = SessionId(session_id);
    if !lock_machine(state)?.owns_pending(id) {
        return Err("capture_cancelled".into());
    }
    let (full_w, full_h, fallback_url) = {
        let pending = state.pending.lock().map_err(|error| error.to_string())?;
        let Some((_, frame)) = pending.as_ref().filter(|(session, _)| *session == id) else {
            return Err("没有待框选的静态帧".into());
        };
        (frame.width, frame.height, frame.data_url.clone())
    };
    if let Ok(rgba_guard) = state.pending_rgba.lock() {
        if let Some((_, rgba)) = rgba_guard.as_ref().filter(|(session, _)| *session == id) {
            return lexhalo_native_capture::crop_rgba_to_png_data_url(
                rgba, full_w, full_h, x as u32, y as u32, width, height,
            )
            .map_err(|error| format!("裁剪失败: {error}"));
        }
    }
    let bytes = super::ocr::decode_png_data_url(&fallback_url)?;
    let img =
        image::load_from_memory(&bytes).map_err(|error| format!("解析屏幕图像失败: {error}"))?;
    let ux = x as u32;
    let uy = y as u32;
    if ux >= img.width() || uy >= img.height() {
        return Err("裁剪结果无效".into());
    }
    let crop_w = width.min(img.width() - ux);
    let crop_h = height.min(img.height() - uy);
    let rgba = img.crop_imm(ux, uy, crop_w, crop_h).to_rgba8();
    lexhalo_native_capture::crop_rgba_to_png_data_url(
        rgba.as_raw(),
        crop_w,
        crop_h,
        0,
        0,
        crop_w,
        crop_h,
    )
    .map_err(|error| format!("裁剪失败: {error}"))
}

pub fn overlay_ok<H: CaptureHost>(
    host: &H,
    state: &CaptureState,
    mut crop: OverlayCrop,
) -> Result<(), String> {
    if crop.width == 0 || crop.height == 0 {
        return Err("裁剪结果无效".into());
    }
    let id = SessionId(crop.session_id);
    let instance = OverlayInstance(crop.session_id);
    if crop.data_url.trim().is_empty() {
        crop.data_url = crop_pending_frame(
            state,
            crop.session_id,
            crop.x,
            crop.y,
            crop.width,
            crop.height,
        )?;
    }
    let effects = lock_machine(state)?.overlay_ok(id, Some(instance))?;
    clear_pending(state, id);
    let emit = host.emit_result(&crop);
    let cleanup = apply_effects(host, state, effects);
    combine(emit, cleanup)
}

pub fn overlay_cancel<H: CaptureHost>(
    host: &H,
    state: &CaptureState,
    session_id: u64,
) -> Result<(), String> {
    let id = SessionId(session_id);
    let effects = lock_machine(state)?.cancel(Some(id), Some(OverlayInstance(session_id)));
    if let Some(id) = effects.session_id {
        clear_pending(state, id);
    }
    apply_effects(host, state, effects)
}

fn restore_windows_if_claimed<H: CaptureHost>(
    host: &H,
    state: &CaptureState,
    id: SessionId,
) -> Result<(), String> {
    let allowed = lock_machine(state)
        .map(|machine| machine.can_restore_windows(id))
        .unwrap_or(false);
    if !allowed {
        return Ok(());
    }
    host.restore_main()
}

fn finish_claimed_restore(state: &CaptureState, id: SessionId, restore: Result<(), String>) {
    if let Ok(mut machine) = lock_machine(state) {
        let keep_retry = restore.is_err() && machine.can_restore_windows(id);
        machine.complete_restore_io(id, keep_retry);
    }
}

/// Restore a capture whose normal cleanup deliberately kept the main window hidden.
/// This is used for silent local OCR failures/cancellation; successful silent OCR
/// completes ownership without showing the main window.
pub fn restore_deferred_capture<H: CaptureHost>(
    host: &H,
    state: &CaptureState,
    id: SessionId,
) -> Result<(), String> {
    let occupied = lock_machine(state)
        .map(|mut machine| {
            if !machine.can_restore_windows(id) {
                return false;
            }
            machine.claim_restore(id);
            true
        })
        .unwrap_or(false);
    if !occupied {
        return Ok(());
    }
    let restore = restore_windows_if_claimed(host, state, id);
    if restore.is_ok() {
        if let Ok(mut machine) = lock_machine(state) {
            machine.confirm_restored(id);
        }
    }
    finish_claimed_restore(state, id, restore.clone());
    restore
}

pub fn complete_deferred_capture(state: &CaptureState, id: SessionId) {
    if let Ok(mut machine) = lock_machine(state) {
        machine.confirm_restored(id);
    }
    if let Ok(mut flag) = state.main_hidden.lock() {
        *flag = false;
    }
}

fn hide_failed_then_restore<H: CaptureHost>(
    host: &H,
    state: &CaptureState,
    id: SessionId,
) -> Result<(), String> {
    if let Ok(mut machine) = lock_machine(state) {
        if !machine.is_current(id) && machine.pending_restore() != Some(id) {
            return Ok(());
        }
        machine.claim_restore(id);
    }
    let restore = restore_windows_if_claimed(host, state, id);
    if let Ok(mut machine) = lock_machine(state) {
        machine.hide_failed(id);
    }
    finish_claimed_restore(state, id, restore.clone());
    restore
}

pub fn cancel_capture<H: CaptureHost>(host: &H, state: &CaptureState) -> Result<(), String> {
    let mut machine = lock_machine(state)?;
    let claimed = machine.pending_restore();
    let id = machine.current_id();
    let effects = machine.cancel(id, None);
    drop(machine);
    if let Some(id) = effects.session_id {
        clear_pending(state, id);
    }
    let result = apply_effects(host, state, effects);
    let Some(claimed) = claimed else {
        return result;
    };
    let occupied = lock_machine(state)
        .map(|mut machine| {
            if !machine.can_restore_windows(claimed) {
                return false;
            }
            machine.claim_restore(claimed);
            true
        })
        .unwrap_or(false);
    if !occupied {
        return result;
    }
    let restore = restore_windows_if_claimed(host, state, claimed);
    finish_claimed_restore(state, claimed, restore.clone());
    match result {
        Ok(()) => restore,
        Err(error) => Err(merge_error(error, restore)),
    }
}

pub fn overlay_destroyed<H: CaptureHost>(
    host: &H,
    state: &CaptureState,
    instance: OverlayInstance,
) -> Result<(), String> {
    let effects = lock_machine(state)?.overlay_destroyed(instance);
    if let Some(id) = effects.session_id {
        clear_pending(state, id);
    }
    apply_effects(host, state, effects)
}

fn compensate_stale_open<H: CaptureHost>(
    host: &H,
    state: &CaptureState,
    id: SessionId,
    instance: OverlayInstance,
) -> Result<(), String> {
    match host.close_overlay(instance) {
        Ok(()) => {
            if let Ok(mut machine) = lock_machine(state) {
                machine.confirm_closed(id, instance);
                machine.confirm_open(id);
            }
            Ok(())
        }
        Err(error) => {
            if let Ok(mut machine) = lock_machine(state) {
                machine.reclaim_overlay(id, instance);
            }
            Err(error)
        }
    }
}

pub fn capture_monitor_with<H: CaptureHost>(
    host: &H,
    state: &Arc<CaptureState>,
    monitor_id: u32,
    request_id: u64,
) -> Result<NativeCaptureResult, String> {
    let id = lock_machine(state)?.begin()?;
    if let Err(error) = host.emit_session(id, request_id) {
        lock_machine(state)?.hide_failed(id);
        return Err(error);
    }
    if let Err(error) = host.hide_main() {
        let restore = hide_failed_then_restore(host, state, id);
        return Err(merge_error(format!("隐藏窗口失败: {error}"), restore));
    }
    if let Err(error) = lock_machine(state)?.mark_main_hidden(id) {
        let restore = hide_failed_then_restore(host, state, id);
        return Err(merge_error(error, restore));
    }

    let captured = host.wait_and_capture(id, monitor_id);
    let frame = match captured {
        Ok(frame) => frame,
        Err(error) => {
            let effects = lock_machine(state)?.worker_finished(id, false);
            clear_pending(state, id);
            let cleanup = apply_effects(host, state, effects);
            return Err(merge_error(error, cleanup));
        }
    };

    {
        let mut machine = lock_machine(state)?;
        let effects = machine.worker_finished(id, true);
        if !machine.is_current(id) {
            drop(machine);
            clear_pending(state, id);
            let cleanup = apply_effects(host, state, effects);
            return Err(merge_error("capture_cancelled".into(), cleanup));
        }
    }

    {
        let mut pending = state.pending.lock().map_err(|error| error.to_string())?;
        *pending = Some((id, frame.clone()));
    }

    host.observe_setup();

    let instance = overlay::overlay_instance(id);
    {
        let mut machine = lock_machine(state)?;
        if let Err(error) = machine.attach_overlay(id, instance) {
            drop(machine);
            clear_pending(state, id);
            let effects = lock_machine(state)?.abandon_setup(id);
            let cleanup = apply_effects(host, state, effects);
            return Err(merge_error(error, cleanup));
        }
        if let Err(error) = machine.begin_construct(id) {
            drop(machine);
            clear_pending(state, id);
            let effects = lock_machine(state)?.abandon_setup(id);
            let cleanup = apply_effects(host, state, effects);
            return Err(merge_error(error, cleanup));
        }
    }

    match host.open_overlay(id, &frame.monitor) {
        Ok(_) => {
            let stale = {
                let machine = lock_machine(state)?;
                !machine.is_current(id) || machine.is_cancelled(id)
            };
            if stale {
                clear_pending(state, id);
                let cleanup = compensate_stale_open(host, state, id, instance);
                let restore = {
                    let effects = lock_machine(state)?.abandon_setup(id);
                    apply_effects(host, state, effects)
                };
                return Err(merge_error(
                    merge_error("capture_cancelled".into(), cleanup),
                    restore,
                ));
            }
            lock_machine(state)?.confirm_open(id);
            Ok(NativeCaptureResult {
                session_id: id.0,
                frame,
            })
        }
        Err(configure) => {
            let closed = configure.closed;
            let message = configure.into_message();
            let effects = lock_machine(state)?.overlay_configure_failed(id, instance, closed);
            clear_pending(state, id);
            let cleanup = apply_effects(host, state, effects);
            Err(merge_error(message, cleanup))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::mpsc::{Receiver, Sender};
    use std::time::Duration;

    struct RestoreIoHold {
        calls: AtomicUsize,
        entered: Sender<usize>,
        first: Mutex<Receiver<()>>,
        second: Mutex<Receiver<()>>,
    }

    fn sample_frame() -> CapturedFrame {
        CapturedFrame {
            monitor: MonitorInfo {
                id: 1,
                name: "controlled".into(),
                x: 0,
                y: 0,
                width: 100,
                height: 100,
                scale_factor: 1.0,
            },
            data_url: "data:image/png;base64,AQID".into(),
            width: 100,
            height: 100,
        }
    }

    struct FakeHost {
        hidden: AtomicBool,
        shows: AtomicUsize,
        closes: AtomicUsize,
        live_overlay: AtomicBool,
        fail_emit_result: AtomicBool,
        fail_emit_cancelled: AtomicBool,
        fail_close: AtomicBool,
        fail_restore: AtomicBool,
        fail_configure: AtomicBool,
        fail_capture: AtomicBool,
        fail_hide_main: AtomicBool,
        fail_restore_settings: AtomicBool,
        configure_closed: AtomicBool,
        hook: AtomicUsize,
        settings_exists: AtomicBool,
        settings_visible: AtomicBool,
        settings_hides: AtomicUsize,
        settings_shows: AtomicUsize,
        events: Mutex<Vec<String>>,
        state: Mutex<Option<Arc<CaptureState>>>,
        restore_hold: Mutex<Option<Arc<RestoreIoHold>>>,
    }

    impl Default for FakeHost {
        fn default() -> Self {
            Self {
                hidden: AtomicBool::new(false),
                shows: AtomicUsize::new(0),
                closes: AtomicUsize::new(0),
                live_overlay: AtomicBool::new(false),
                fail_emit_result: AtomicBool::new(false),
                fail_emit_cancelled: AtomicBool::new(false),
                fail_close: AtomicBool::new(false),
                fail_restore: AtomicBool::new(false),
                fail_configure: AtomicBool::new(false),
                fail_capture: AtomicBool::new(false),
                fail_hide_main: AtomicBool::new(false),
                fail_restore_settings: AtomicBool::new(false),
                configure_closed: AtomicBool::new(true),
                hook: AtomicUsize::new(0),
                settings_exists: AtomicBool::new(false),
                settings_visible: AtomicBool::new(false),
                settings_hides: AtomicUsize::new(0),
                settings_shows: AtomicUsize::new(0),
                events: Mutex::new(Vec::new()),
                state: Mutex::new(None),
                restore_hold: Mutex::new(None),
            }
        }
    }

    impl FakeHost {
        fn bind(self, state: &Arc<CaptureState>) -> Self {
            *self.state.lock().unwrap() = Some(state.clone());
            self
        }

        fn events(&self) -> Vec<String> {
            self.events.lock().unwrap().clone()
        }

        fn enable_visible_settings(&self) {
            self.settings_exists.store(true, Ordering::SeqCst);
            self.settings_visible.store(true, Ordering::SeqCst);
        }

        fn remember_settings_hidden(&self) {
            if let Some(state) = self.state.lock().unwrap().as_ref() {
                *state.settings_hidden.lock().unwrap() = true;
            }
        }

        fn settings_hidden_remembered(&self) -> bool {
            self.state
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|state| state.settings_hidden.lock().ok().map(|flag| *flag))
                .unwrap_or(false)
        }

        fn clear_settings_hidden(&self) {
            if let Some(state) = self.state.lock().unwrap().as_ref() {
                *state.settings_hidden.lock().unwrap() = false;
            }
        }

        fn hide_settings_if_visible(&self) {
            if !self.settings_exists.load(Ordering::SeqCst) {
                return;
            }
            if !self.settings_visible.load(Ordering::SeqCst) {
                return;
            }
            self.settings_visible.store(false, Ordering::SeqCst);
            self.settings_hides.fetch_add(1, Ordering::SeqCst);
            self.remember_settings_hidden();
        }

        fn restore_settings_if_hidden(&self) {
            if !self.settings_hidden_remembered() {
                return;
            }
            if self.settings_exists.load(Ordering::SeqCst) {
                self.settings_visible.store(true, Ordering::SeqCst);
                self.settings_shows.fetch_add(1, Ordering::SeqCst);
            }
            self.clear_settings_hidden();
        }
    }

    impl crate::capture::host::ProductWindows for FakeHost {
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
            if self.fail_restore_settings.load(Ordering::SeqCst) {
                return Err("controlled settings restore failure".into());
            }
            self.settings_visible.store(true, Ordering::SeqCst);
            self.settings_shows.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        fn main_is_visible(&self) -> Result<bool, String> {
            Ok(!self.hidden.load(Ordering::SeqCst))
        }

        fn hide_main_window(&self) -> Result<(), String> {
            if self.fail_hide_main.load(Ordering::SeqCst) {
                return Err("controlled main hide failure".into());
            }
            self.hidden.store(true, Ordering::SeqCst);
            Ok(())
        }

        fn show_main_window(&self) -> Result<(), String> {
            let hold = self.restore_hold.lock().unwrap().clone();
            if let Some(hold) = hold {
                let n = hold.calls.fetch_add(1, Ordering::SeqCst);
                if n < 2 {
                    hold.entered.send(n).expect("restore io entered");
                    let receiver = if n == 0 { &hold.first } else { &hold.second };
                    receiver
                        .lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(5))
                        .expect("restore io release");
                }
            }
            if self.hook.load(Ordering::SeqCst) == 6 {
                self.hook.store(0, Ordering::SeqCst);
                let state = self.state.lock().unwrap().as_ref().unwrap().clone();
                let admitted = lock_machine(&state).unwrap().begin();
                self.events.lock().unwrap().push(format!(
                    "B begin during old recovery: {:?}",
                    admitted
                        .as_ref()
                        .map(|id| id.0)
                        .map_err(|error| error.clone())
                ));
                if let Ok(b) = admitted {
                    self.fail_hide_main.store(false, Ordering::SeqCst);
                    crate::capture::host::hide_owned_windows(self, &state).unwrap();
                    lock_machine(&state).unwrap().mark_main_hidden(b).unwrap();
                }
            }
            if self.fail_restore.load(Ordering::SeqCst) {
                return Err("controlled restore failure".into());
            }
            self.hidden.store(false, Ordering::SeqCst);
            self.shows.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        fn focus_main_window(&self) -> Result<(), String> {
            Ok(())
        }
    }

    impl CaptureHost for FakeHost {
        fn hide_main(&self) -> Result<(), String> {
            let state = self
                .state
                .lock()
                .ok()
                .and_then(|guard| guard.clone())
                .ok_or_else(|| "missing capture state".to_string())?;
            crate::capture::host::hide_owned_windows(self, &state)
        }

        fn restore_main(&self) -> Result<(), String> {
            let state = self
                .state
                .lock()
                .ok()
                .and_then(|guard| guard.clone())
                .ok_or_else(|| "missing capture state".to_string())?;
            crate::capture::host::restore_owned_windows(self, &state)
        }

        fn emit_session(&self, id: SessionId, request_id: u64) -> Result<(), String> {
            self.events
                .lock()
                .unwrap()
                .push(format!("capture-session:{}:{}", id.0, request_id));
            Ok(())
        }

        fn emit_result(&self, crop: &OverlayCrop) -> Result<(), String> {
            if self.fail_emit_result.load(Ordering::SeqCst) {
                return Err("controlled emit failure".into());
            }
            self.events
                .lock()
                .unwrap()
                .push(format!("overlay-result:{}", crop.session_id));
            Ok(())
        }

        fn emit_cancelled(&self, id: SessionId) -> Result<(), String> {
            if self.fail_emit_cancelled.load(Ordering::SeqCst) {
                return Err("controlled cancel emit failure".into());
            }
            self.events
                .lock()
                .unwrap()
                .push(format!("overlay-cancelled:{}", id.0));
            Ok(())
        }

        fn open_overlay(
            &self,
            id: SessionId,
            _monitor: &MonitorInfo,
        ) -> Result<OverlayInstance, ConfigureError> {
            if self.hook.load(Ordering::SeqCst) == 1 {
                let state = self.state.lock().unwrap().as_ref().unwrap().clone();
                match overlay_frame(&state, id.0) {
                    Ok(_) => self
                        .events
                        .lock()
                        .unwrap()
                        .push("overlay_frame ok during open".into()),
                    Err(error) => self
                        .events
                        .lock()
                        .unwrap()
                        .push(format!("overlay_frame denied during open: {error}")),
                }
            }
            let hook = self.hook.load(Ordering::SeqCst);
            if hook == 3 || hook == 4 {
                let state = self.state.lock().unwrap().as_ref().unwrap().clone();
                let _ = overlay_cancel(self, &state, id.0);
                let admitted = lock_machine(&state).unwrap().begin();
                self.events.lock().unwrap().push(format!(
                    "B begin during A construct: {:?}",
                    admitted
                        .as_ref()
                        .map(|sid| sid.0)
                        .map_err(|error| error.clone())
                ));
                self.live_overlay.store(true, Ordering::SeqCst);
                if hook == 4 {
                    self.fail_close.store(true, Ordering::SeqCst);
                }
            }
            if self.fail_configure.load(Ordering::SeqCst) {
                return Err(ConfigureError {
                    stage: super::overlay::OverlayStage::Show,
                    message: "controlled configure failure".into(),
                    closed: self.configure_closed.load(Ordering::SeqCst),
                    close_error: if self.configure_closed.load(Ordering::SeqCst) {
                        None
                    } else {
                        Some("controlled rollback close failure".into())
                    },
                });
            }
            Ok(overlay::overlay_instance(id))
        }

        fn close_overlay(&self, _instance: OverlayInstance) -> Result<(), String> {
            let call = self.closes.fetch_add(1, Ordering::SeqCst);
            if self.hook.load(Ordering::SeqCst) == 5 && call == 0 {
                let state = self.state.lock().unwrap().as_ref().unwrap().clone();
                let _ = cancel_capture(self, &state);
                let admitted = lock_machine(&state).unwrap().begin();
                self.events.lock().unwrap().push(format!(
                    "B begin during A cleanup: {:?}",
                    admitted
                        .as_ref()
                        .map(|sid| sid.0)
                        .map_err(|error| error.clone())
                ));
            }
            if self.fail_close.load(Ordering::SeqCst) {
                return Err("controlled close failure".into());
            }
            self.live_overlay.store(false, Ordering::SeqCst);
            Ok(())
        }

        fn wait_and_capture(
            &self,
            _id: SessionId,
            _monitor_id: u32,
        ) -> Result<CapturedFrame, String> {
            if self.fail_capture.load(Ordering::SeqCst) {
                return Err("controlled capture failure".into());
            }
            Ok(sample_frame())
        }

        fn observe_setup(&self) {
            if self.hook.load(Ordering::SeqCst) == 2 {
                let state = self.state.lock().unwrap().as_ref().unwrap().clone();
                let admitted = lock_machine(&state).unwrap().begin();
                self.events.lock().unwrap().push(format!(
                    "B begin during A setup: {:?}",
                    admitted
                        .as_ref()
                        .map(|id| id.0)
                        .map_err(|error| error.clone())
                ));
            }
        }
    }

    fn fixture() -> (FakeHost, Arc<CaptureState>) {
        let state = Arc::new(CaptureState::default());
        (FakeHost::default().bind(&state), state)
    }

    fn active(host: &FakeHost, state: &Arc<CaptureState>) -> SessionId {
        let mut machine = lock_machine(state).unwrap();
        let id = machine.begin().unwrap();
        machine.mark_main_hidden(id).unwrap();
        machine.worker_finished(id, true);
        machine.attach_overlay(id, OverlayInstance(id.0)).unwrap();
        drop(machine);
        *state.pending.lock().unwrap() = Some((id, sample_frame()));
        host.hide_main().unwrap();
        id
    }

    fn crop(id: SessionId) -> OverlayCrop {
        OverlayCrop {
            session_id: id.0,
            data_url: "data:image/png;base64,AQID".into(),
            width: 1,
            height: 1,
            x: 0,
            y: 0,
            monitor_id: None,
            action: None,
        }
    }

    #[test]
    fn capture_job_preserves_silent_local_ocr_flag() {
        let state = CaptureState::default();
        remember_job_full(
            &state,
            7,
            "ocr".into(),
            9,
            vec!["en-US".into()],
            "local-native".into(),
            String::new(),
            true,
        );
        let job = take_job(&state, 7).expect("capture job");
        assert!(job.silent_ocr);
        assert_eq!(job.intent, "ocr");
    }

    #[test]
    fn handshake_emits_session_and_serves_frame_during_open() {
        let (host, state) = fixture();
        host.hook.store(1, Ordering::SeqCst);
        let result = capture_monitor_with(&host, &state, 1, 7).unwrap();
        assert!(host
            .events()
            .iter()
            .any(|event| event == "capture-session:1:7"));
        assert!(host
            .events()
            .iter()
            .any(|event| event == "overlay_frame ok during open"));
        assert!(overlay_frame(&state, result.session_id).is_ok());
        assert!(host.hidden.load(Ordering::SeqCst));
    }

    #[test]
    fn setup_occupies_gate_so_b_cannot_begin_and_a_does_not_restore_foreign_main() {
        let (host, state) = fixture();
        host.hook.store(2, Ordering::SeqCst);
        let result = capture_monitor_with(&host, &state, 1, 1);
        assert!(result.is_ok());
        let observed = host.events().join(" ");
        assert!(observed.contains("B begin during A setup: Err("));
        assert_eq!(
            state.machine.lock().unwrap().current_id(),
            Some(SessionId(1))
        );
        assert!(host.hidden.load(Ordering::SeqCst));
        assert_eq!(host.shows.load(Ordering::SeqCst), 0);
        assert_eq!(
            lock_machine(&state).unwrap().begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
    }

    #[test]
    fn attach_failure_of_a_does_not_restore_when_session_is_no_longer_current() {
        let (host, state) = fixture();
        let a = lock_machine(&state).unwrap().begin().unwrap();
        lock_machine(&state).unwrap().mark_main_hidden(a).unwrap();
        host.hidden.store(true, Ordering::SeqCst);
        lock_machine(&state).unwrap().hide_failed(a);
        let b = lock_machine(&state).unwrap().begin().unwrap();
        lock_machine(&state).unwrap().mark_main_hidden(b).unwrap();
        host.hidden.store(true, Ordering::SeqCst);
        let effects = lock_machine(&state).unwrap().abandon_setup(a);
        assert!(!effects.restore_main);
        assert_eq!(effects.session_id, None);
        apply_effects(&host, &state, effects).unwrap();
        assert!(host.hidden.load(Ordering::SeqCst));
        assert_eq!(host.shows.load(Ordering::SeqCst), 0);
        assert_eq!(state.machine.lock().unwrap().current_id(), Some(b));
    }

    #[test]
    fn stale_overlay_commands_do_not_touch_b() {
        let (host, state) = fixture();
        let a = active(&host, &state);
        overlay_cancel(&host, &state, a.0).unwrap();
        let b = active(&host, &state);
        assert!(overlay_ok(&host, &state, crop(a)).is_err());
        overlay_cancel(&host, &state, a.0).unwrap();
        overlay_destroyed(&host, &state, OverlayInstance(a.0)).unwrap();
        assert_eq!(state.machine.lock().unwrap().current_id(), Some(b));
        assert!(state.machine.lock().unwrap().owns_pending(b));
        assert!(host.hidden.load(Ordering::SeqCst));
    }

    #[test]
    fn emit_failure_still_runs_cleanup() {
        let (host, state) = fixture();
        let id = active(&host, &state);
        host.fail_emit_result.store(true, Ordering::SeqCst);
        let error = overlay_ok(&host, &state, crop(id)).unwrap_err();
        assert!(error.contains("controlled emit failure"));
        assert_eq!(host.closes.load(Ordering::SeqCst), 1);
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert!(lock_machine(&state).unwrap().begin().is_ok());
    }

    #[test]
    fn emit_and_close_failure_keeps_live_overlay_ownership() {
        let (host, state) = fixture();
        let id = active(&host, &state);
        host.fail_emit_result.store(true, Ordering::SeqCst);
        host.fail_close.store(true, Ordering::SeqCst);
        let error = overlay_ok(&host, &state, crop(id)).unwrap_err();
        assert!(error.contains("controlled emit failure"));
        assert!(error.contains("controlled close failure"));
        assert_eq!(host.closes.load(Ordering::SeqCst), 1);
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert_eq!(
            lock_machine(&state).unwrap().begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        host.fail_close.store(false, Ordering::SeqCst);
        overlay_cancel(&host, &state, id.0).unwrap();
        assert!(lock_machine(&state).unwrap().begin().is_ok());
    }

    #[test]
    fn rollback_close_failure_then_cancel_close_failure_keeps_ownership() {
        let (host, state) = fixture();
        host.fail_configure.store(true, Ordering::SeqCst);
        host.configure_closed.store(false, Ordering::SeqCst);
        let error = capture_monitor_with(&host, &state, 1, 1).unwrap_err();
        assert!(error.contains("controlled configure failure"));
        assert!(lock_machine(&state)
            .unwrap()
            .current
            .as_ref()
            .unwrap()
            .overlay_instance
            .is_some());
        host.fail_close.store(true, Ordering::SeqCst);
        assert!(overlay_cancel(&host, &state, 1).is_err());
        assert!(lock_machine(&state)
            .unwrap()
            .current
            .as_ref()
            .unwrap()
            .overlay_instance
            .is_some());
        assert_eq!(
            lock_machine(&state).unwrap().begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        host.fail_close.store(false, Ordering::SeqCst);
        overlay_cancel(&host, &state, 1).unwrap();
        assert!(lock_machine(&state).unwrap().current.is_none());
        assert!(lock_machine(&state).unwrap().begin().is_ok());
    }

    #[test]
    fn cancel_emit_failure_still_closes_and_restores() {
        let (host, state) = fixture();
        let id = active(&host, &state);
        host.fail_emit_cancelled.store(true, Ordering::SeqCst);
        let error = overlay_cancel(&host, &state, id.0).unwrap_err();
        assert!(error.contains("controlled cancel emit failure"));
        assert_eq!(host.closes.load(Ordering::SeqCst), 1);
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert!(lock_machine(&state).unwrap().current.is_none());
    }

    #[test]
    fn cancel_during_construct_does_not_admit_b_before_open_returns() {
        let (host, state) = fixture();
        host.hook.store(3, Ordering::SeqCst);
        let error = capture_monitor_with(&host, &state, 1, 1).unwrap_err();
        assert!(error.contains("capture_cancelled"));
        let observed = host.events().join(" ");
        assert!(observed.contains("B begin during A construct: Err("));
        assert!(!host.live_overlay.load(Ordering::SeqCst));
        assert!(lock_machine(&state).unwrap().current.is_none());
        assert!(lock_machine(&state).unwrap().begin().is_ok());
    }

    #[test]
    fn stale_open_close_failure_is_reported_and_retried() {
        let (host, state) = fixture();
        host.hook.store(4, Ordering::SeqCst);
        let error = capture_monitor_with(&host, &state, 1, 1).unwrap_err();
        assert!(error.contains("capture_cancelled"));
        assert!(error.contains("controlled close failure"));
        assert!(host.live_overlay.load(Ordering::SeqCst));
        assert_eq!(
            lock_machine(&state).unwrap().current_id(),
            Some(SessionId(1))
        );
        assert!(lock_machine(&state)
            .unwrap()
            .current
            .as_ref()
            .unwrap()
            .overlay_instance
            .is_some());
        assert_eq!(
            lock_machine(&state).unwrap().begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        host.fail_close.store(false, Ordering::SeqCst);
        overlay_cancel(&host, &state, 1).unwrap();
        assert!(!host.live_overlay.load(Ordering::SeqCst));
        assert!(lock_machine(&state).unwrap().current.is_none());
        assert!(lock_machine(&state).unwrap().begin().is_ok());
    }

    #[test]
    fn overlapping_cleanup_does_not_restore_or_admit_b() {
        let (host, state) = fixture();
        host.hook.store(5, Ordering::SeqCst);
        let a = active(&host, &state);
        overlay_cancel(&host, &state, a.0).unwrap();
        let observed = host.events().join(" ");
        assert!(observed.contains("B begin during A cleanup: Err("));
        assert_eq!(host.shows.load(Ordering::SeqCst), 1);
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert!(lock_machine(&state).unwrap().current.is_none());
        let b = lock_machine(&state).unwrap().begin().unwrap();
        lock_machine(&state).unwrap().mark_main_hidden(b).unwrap();
        host.hidden.store(true, Ordering::SeqCst);
        assert!(host.hidden.load(Ordering::SeqCst));
        assert_eq!(host.shows.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn capture_monitor_hides_main_and_visible_settings() {
        let (host, state) = fixture();
        host.enable_visible_settings();
        let result = capture_monitor_with(&host, &state, 1, 1).unwrap();
        assert!(host.hidden.load(Ordering::SeqCst));
        assert!(!host.settings_visible.load(Ordering::SeqCst));
        assert_eq!(host.settings_hides.load(Ordering::SeqCst), 1);
        assert_eq!(host.settings_shows.load(Ordering::SeqCst), 0);
        assert!(host.settings_hidden_remembered());
        assert!(overlay_frame(&state, result.session_id).is_ok());
    }

    #[test]
    fn overlay_cancel_restores_main_and_settings_when_session_current() {
        let (host, state) = fixture();
        host.enable_visible_settings();
        let result = capture_monitor_with(&host, &state, 1, 1).unwrap();
        overlay_cancel(&host, &state, result.session_id).unwrap();
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert!(host.settings_visible.load(Ordering::SeqCst));
        assert_eq!(host.settings_hides.load(Ordering::SeqCst), 1);
        assert_eq!(host.settings_shows.load(Ordering::SeqCst), 1);
        assert!(!host.settings_hidden_remembered());
        assert_eq!(host.shows.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn capture_failure_restores_main_and_settings_when_session_current() {
        let (host, state) = fixture();
        host.enable_visible_settings();
        host.fail_capture.store(true, Ordering::SeqCst);
        let error = capture_monitor_with(&host, &state, 1, 1).unwrap_err();
        assert!(error.contains("controlled capture failure"));
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert!(host.settings_visible.load(Ordering::SeqCst));
        assert_eq!(host.settings_hides.load(Ordering::SeqCst), 1);
        assert_eq!(host.settings_shows.load(Ordering::SeqCst), 1);
        assert!(!host.settings_hidden_remembered());
        assert!(lock_machine(&state).unwrap().current.is_none());
    }

    #[test]
    fn stale_a_cleanup_does_not_restore_main_or_settings_when_b_is_current() {
        let (host, state) = fixture();
        host.enable_visible_settings();
        let a = lock_machine(&state).unwrap().begin().unwrap();
        host.hide_main().unwrap();
        lock_machine(&state).unwrap().mark_main_hidden(a).unwrap();
        assert!(!host.settings_visible.load(Ordering::SeqCst));
        assert_eq!(host.settings_hides.load(Ordering::SeqCst), 1);
        assert!(host.settings_hidden_remembered());

        lock_machine(&state).unwrap().hide_failed(a);
        let b = lock_machine(&state).unwrap().begin().unwrap();
        host.hide_main().unwrap();
        lock_machine(&state).unwrap().mark_main_hidden(b).unwrap();
        assert_eq!(host.settings_hides.load(Ordering::SeqCst), 1);
        assert!(host.settings_hidden_remembered());

        let effects = lock_machine(&state).unwrap().abandon_setup(a);
        assert!(!effects.restore_main);
        assert_eq!(effects.session_id, None);
        apply_effects(&host, &state, effects).unwrap();
        assert!(host.hidden.load(Ordering::SeqCst));
        assert!(!host.settings_visible.load(Ordering::SeqCst));
        assert_eq!(host.shows.load(Ordering::SeqCst), 0);
        assert_eq!(host.settings_shows.load(Ordering::SeqCst), 0);
        assert!(host.settings_hidden_remembered());
        assert_eq!(state.machine.lock().unwrap().current_id(), Some(b));
    }

    #[test]
    fn emit_failure_still_restores_main_and_settings() {
        let (host, state) = fixture();
        host.enable_visible_settings();
        let id = active(&host, &state);
        host.fail_emit_result.store(true, Ordering::SeqCst);
        let error = overlay_ok(&host, &state, crop(id)).unwrap_err();
        assert!(error.contains("controlled emit failure"));
        assert_eq!(host.closes.load(Ordering::SeqCst), 1);
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert!(host.settings_visible.load(Ordering::SeqCst));
        assert_eq!(host.settings_shows.load(Ordering::SeqCst), 1);
        assert!(!host.settings_hidden_remembered());
        assert!(lock_machine(&state).unwrap().begin().is_ok());
    }

    #[test]
    fn cancel_emit_failure_still_closes_and_restores_settings() {
        let (host, state) = fixture();
        host.enable_visible_settings();
        let id = active(&host, &state);
        host.fail_emit_cancelled.store(true, Ordering::SeqCst);
        let error = overlay_cancel(&host, &state, id.0).unwrap_err();
        assert!(error.contains("controlled cancel emit failure"));
        assert_eq!(host.closes.load(Ordering::SeqCst), 1);
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert!(host.settings_visible.load(Ordering::SeqCst));
        assert_eq!(host.settings_shows.load(Ordering::SeqCst), 1);
        assert!(!host.settings_hidden_remembered());
        assert!(lock_machine(&state).unwrap().current.is_none());
    }

    #[test]
    fn emit_and_close_failure_still_restores_settings() {
        let (host, state) = fixture();
        host.enable_visible_settings();
        let id = active(&host, &state);
        host.fail_emit_result.store(true, Ordering::SeqCst);
        host.fail_close.store(true, Ordering::SeqCst);
        let error = overlay_ok(&host, &state, crop(id)).unwrap_err();
        assert!(error.contains("controlled emit failure"));
        assert!(error.contains("controlled close failure"));
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert!(host.settings_visible.load(Ordering::SeqCst));
        assert_eq!(host.settings_shows.load(Ordering::SeqCst), 1);
        assert_eq!(
            lock_machine(&state).unwrap().begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        host.fail_close.store(false, Ordering::SeqCst);
        overlay_cancel(&host, &state, id.0).unwrap();
        assert!(lock_machine(&state).unwrap().begin().is_ok());
    }

    #[test]
    fn restore_does_not_show_settings_that_were_not_open() {
        let (host, state) = fixture();
        host.settings_exists.store(true, Ordering::SeqCst);
        host.settings_visible.store(false, Ordering::SeqCst);
        let result = capture_monitor_with(&host, &state, 1, 1).unwrap();
        assert_eq!(host.settings_hides.load(Ordering::SeqCst), 0);
        assert!(!host.settings_hidden_remembered());
        overlay_cancel(&host, &state, result.session_id).unwrap();
        assert!(!host.settings_visible.load(Ordering::SeqCst));
        assert_eq!(host.settings_shows.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn restore_skips_settings_that_no_longer_exist() {
        let (host, state) = fixture();
        host.enable_visible_settings();
        let result = capture_monitor_with(&host, &state, 1, 1).unwrap();
        host.settings_exists.store(false, Ordering::SeqCst);
        overlay_cancel(&host, &state, result.session_id).unwrap();
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert_eq!(host.settings_shows.load(Ordering::SeqCst), 0);
        assert!(!host.settings_hidden_remembered());
    }

    #[test]
    fn overlapping_cleanup_does_not_restore_settings_for_b() {
        let (host, state) = fixture();
        host.hook.store(5, Ordering::SeqCst);
        host.enable_visible_settings();
        let a = active(&host, &state);
        overlay_cancel(&host, &state, a.0).unwrap();
        let observed = host.events().join(" ");
        assert!(observed.contains("B begin during A cleanup: Err("));
        assert_eq!(host.shows.load(Ordering::SeqCst), 1);
        assert_eq!(host.settings_shows.load(Ordering::SeqCst), 1);
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert!(host.settings_visible.load(Ordering::SeqCst));
        let b = lock_machine(&state).unwrap().begin().unwrap();
        host.hide_main().unwrap();
        lock_machine(&state).unwrap().mark_main_hidden(b).unwrap();
        assert!(host.hidden.load(Ordering::SeqCst));
        assert!(!host.settings_visible.load(Ordering::SeqCst));
        assert_eq!(host.shows.load(Ordering::SeqCst), 1);
        assert_eq!(host.settings_shows.load(Ordering::SeqCst), 1);
        assert!(host.settings_hidden_remembered());
    }

    #[test]
    fn hide_main_failure_after_settings_hide_is_compensated() {
        let (host, state) = fixture();
        host.enable_visible_settings();
        host.fail_hide_main.store(true, Ordering::SeqCst);
        let error = capture_monitor_with(&host, &state, 1, 1).unwrap_err();
        assert!(error.contains("controlled main hide failure"));
        assert!(host.settings_visible.load(Ordering::SeqCst));
        assert!(!host.settings_hidden_remembered());
        assert!(lock_machine(&state).unwrap().current.is_none());
    }

    #[test]
    fn settings_restore_failure_then_cancel_recovers_settings() {
        let (host, state) = fixture();
        host.enable_visible_settings();
        host.fail_hide_main.store(true, Ordering::SeqCst);
        host.fail_restore_settings.store(true, Ordering::SeqCst);
        let error = capture_monitor_with(&host, &state, 1, 1).unwrap_err();
        assert!(error.contains("controlled main hide failure"));
        assert!(!host.settings_visible.load(Ordering::SeqCst));
        assert!(host.settings_hidden_remembered());
        assert!(lock_machine(&state).unwrap().current.is_none());

        host.fail_restore_settings.store(false, Ordering::SeqCst);
        cancel_capture(&host, &state).unwrap();
        assert!(host.settings_visible.load(Ordering::SeqCst));
        assert!(!host.settings_hidden_remembered());
    }

    #[test]
    fn hide_main_failure_restore_does_not_admit_or_show_new_b() {
        let (host, state) = fixture();
        host.enable_visible_settings();
        host.fail_hide_main.store(true, Ordering::SeqCst);
        host.hook.store(6, Ordering::SeqCst);
        let error = capture_monitor_with(&host, &state, 1, 1).unwrap_err();
        assert!(error.contains("controlled main hide failure"));
        let observed = host.events().join(" ");
        assert!(observed.contains("B begin during old recovery: Err("));
        assert!(lock_machine(&state).unwrap().current.is_none());
        assert!(lock_machine(&state).unwrap().pending_restore().is_none());
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert!(host.settings_visible.load(Ordering::SeqCst));
        assert!(!host.settings_hidden_remembered());
    }

    #[test]
    fn cancel_retry_restore_does_not_admit_or_show_new_b() {
        let (host, state) = fixture();
        host.enable_visible_settings();
        host.fail_hide_main.store(true, Ordering::SeqCst);
        host.fail_restore_settings.store(true, Ordering::SeqCst);
        capture_monitor_with(&host, &state, 1, 1).unwrap_err();
        assert!(host.settings_hidden_remembered());
        assert!(lock_machine(&state).unwrap().current.is_none());
        assert!(lock_machine(&state).unwrap().pending_restore().is_some());
        assert_eq!(
            lock_machine(&state).unwrap().begin().unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );

        host.fail_restore_settings.store(false, Ordering::SeqCst);
        host.hook.store(6, Ordering::SeqCst);
        cancel_capture(&host, &state).unwrap();
        let observed = host.events().join(" ");
        assert!(observed.contains("B begin during old recovery: Err("));
        assert!(lock_machine(&state).unwrap().current.is_none());
        assert!(lock_machine(&state).unwrap().pending_restore().is_none());
        assert!(host.settings_visible.load(Ordering::SeqCst));
        assert!(!host.settings_hidden_remembered());
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert!(lock_machine(&state).unwrap().begin().is_ok());
    }

    #[test]
    fn overlapping_worker_and_cancel_restore_does_not_admit_or_show_new_b() {
        use std::sync::mpsc::channel;

        let (fake, state) = fixture();
        let host = Arc::new(fake);
        host.enable_visible_settings();
        host.fail_hide_main.store(true, Ordering::SeqCst);
        host.fail_restore_settings.store(true, Ordering::SeqCst);
        let (entered_tx, entered_rx) = channel();
        let (first_tx, first_rx) = channel();
        let (second_tx, second_rx) = channel();
        *host.restore_hold.lock().unwrap() = Some(Arc::new(RestoreIoHold {
            calls: AtomicUsize::new(0),
            entered: entered_tx,
            first: Mutex::new(first_rx),
            second: Mutex::new(second_rx),
        }));

        let worker_host = host.clone();
        let worker_state = state.clone();
        let worker =
            std::thread::spawn(move || capture_monitor_with(&*worker_host, &worker_state, 1, 1));
        assert_eq!(entered_rx.recv_timeout(Duration::from_secs(5)).unwrap(), 0);
        assert!(lock_machine(&state).unwrap().pending_restore().is_some());
        assert_eq!(lock_machine(&state).unwrap().restore_inflight(), 1);

        host.fail_restore_settings.store(false, Ordering::SeqCst);
        let cancel_host = host.clone();
        let cancel_state = state.clone();
        let cancellation = std::thread::spawn(move || cancel_capture(&*cancel_host, &cancel_state));
        assert_eq!(entered_rx.recv_timeout(Duration::from_secs(5)).unwrap(), 1);
        assert_eq!(lock_machine(&state).unwrap().restore_inflight(), 2);

        first_tx.send(()).unwrap();
        assert!(worker.join().unwrap().is_err());
        assert!(lock_machine(&state).unwrap().pending_restore().is_some());
        assert_eq!(lock_machine(&state).unwrap().restore_inflight(), 1);
        host.fail_hide_main.store(false, Ordering::SeqCst);
        assert_eq!(
            capture_monitor_with(&*host, &state, 1, 2).unwrap_err(),
            "已有采图任务，请等待当前任务结束"
        );
        assert!(lock_machine(&state).unwrap().current.is_none());
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert!(host.settings_visible.load(Ordering::SeqCst));

        second_tx.send(()).unwrap();
        cancellation.join().unwrap().unwrap();
        assert!(lock_machine(&state).unwrap().pending_restore().is_none());
        assert_eq!(lock_machine(&state).unwrap().restore_inflight(), 0);
        assert!(host.settings_visible.load(Ordering::SeqCst));
        assert!(!host.settings_hidden_remembered());
        assert!(!host.hidden.load(Ordering::SeqCst));
        assert!(lock_machine(&state).unwrap().begin().is_ok());
    }

    #[test]
    fn ocr_exec_is_keyed_by_request_and_cancel_retires() {
        let state = CaptureState::default();
        remember_ocr_exec(
            &state,
            41,
            FrozenOcrExec {
                instance_id: "cloud-a".into(),
                config: serde_json::json!({"id":"cloud-a"}),
                network: serde_json::json!({"proxyMode":"system"}),
            },
        )
        .unwrap();
        assert_eq!(lookup_ocr_exec(&state, 41).unwrap().instance_id, "cloud-a");
        remember_ocr_exec(
            &state,
            41,
            FrozenOcrExec {
                instance_id: "cloud-b".into(),
                config: serde_json::json!({"id":"cloud-b"}),
                network: serde_json::json!({"proxyMode":"direct"}),
            },
        )
        .unwrap();
        assert_eq!(lookup_ocr_exec(&state, 41).unwrap().instance_id, "cloud-b");
        let first = register_ocr_job(&state, 1, 41, 1);
        let _second = register_ocr_job(&state, 1, 41, 2);
        assert!(first.load(Ordering::SeqCst));
        assert_eq!(state.ocr_jobs.lock().unwrap().len(), 2);
        cancel_ocr_jobs(&state);
        assert!(lookup_ocr_exec(&state, 41).is_none());
        assert_eq!(state.ocr_jobs.lock().unwrap().len(), 2);
        finish_ocr_job(&state, 1, 41, 1);
        assert_eq!(state.ocr_jobs.lock().unwrap().len(), 1);
    }

    #[test]
    fn screenshot_cancel_preserves_imports_and_full_queue_never_evicts_them() {
        let state = CaptureState::default();
        let snapshot = || FrozenOcrExec {
            instance_id: "remote".into(),
            config: serde_json::json!({}),
            network: serde_json::json!({}),
        };
        for id in 0..MAX_IMPORT_EXEC as u64 {
            remember_ocr_exec(&state, MIN_IMPORT_REQUEST_ID + id, snapshot()).unwrap();
        }
        assert!(remember_ocr_exec(
            &state,
            MIN_IMPORT_REQUEST_ID + MAX_IMPORT_EXEC as u64,
            snapshot()
        )
        .is_err());
        let import_cancel =
            register_ocr_job(&state, MIN_IMPORT_REQUEST_ID, MIN_IMPORT_REQUEST_ID, 1);
        let capture_cancel = register_ocr_job(&state, 1, 1, 1);
        remember_ocr_exec(&state, 1, snapshot()).unwrap();
        cancel_capture_ocr_jobs(&state);
        assert!(capture_cancel.load(Ordering::SeqCst));
        assert!(!import_cancel.load(Ordering::SeqCst));
        assert!(lookup_ocr_exec(&state, MIN_IMPORT_REQUEST_ID).is_some());
        cancel_single_ocr_job(&state, MIN_IMPORT_REQUEST_ID, MIN_IMPORT_REQUEST_ID, 1);
        assert!(import_cancel.load(Ordering::SeqCst));
        assert!(lookup_ocr_exec(&state, MIN_IMPORT_REQUEST_ID).is_none());
        remember_ocr_exec(
            &state,
            MIN_IMPORT_REQUEST_ID + MAX_IMPORT_EXEC as u64,
            snapshot(),
        )
        .unwrap();
    }

    #[test]
    fn overlay_ok_crops_from_pending_rgba_when_data_url_empty_and_releases_buffer() {
        let state = Arc::new(CaptureState::default());
        let host = FakeHost::default().bind(&state);
        let started = capture_monitor_with(&host, &state, 1, 77).unwrap();
        let id = SessionId(started.session_id);
        let rgba = vec![128u8; 100 * 100 * 4];
        *state.pending_rgba.lock().unwrap() = Some((id, rgba));

        let data_url = crop_pending_frame(&state, started.session_id, 10, 20, 30, 40).unwrap();
        assert!(data_url.starts_with("data:image/png;base64,"));

        overlay_ok(
            &host,
            &state,
            OverlayCrop {
                session_id: started.session_id,
                data_url: String::new(),
                width: 30,
                height: 40,
                x: 10,
                y: 20,
                monitor_id: Some(1),
                action: None,
            },
        )
        .unwrap();
        assert!(state.pending.lock().unwrap().is_none());
        assert!(state.pending_rgba.lock().unwrap().is_none());
    }
}
