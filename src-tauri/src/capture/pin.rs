//! 轻量译图贴图置顶窗口状态管理与生命周期清理（FR-43 / UI-27）。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

pub const MAX_PINNED_WINDOWS: usize = 6;
pub const MAX_PIN_IMAGE_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_PIN_TEXT_BYTES: usize = 200_000;
const PIN_LABEL_PREFIX: &str = "pin-";

static NEXT_PIN_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedImagePayload {
    pub original_data_url: String,
    #[serde(default)]
    pub translated_data_url: Option<String>,
    #[serde(default)]
    pub translated_text: String,
    #[serde(default)]
    pub source_text: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Default)]
pub struct PinState {
    items: Mutex<HashMap<String, PinnedImagePayload>>,
}

impl PinState {
    pub fn insert(&self, label: String, payload: PinnedImagePayload) -> Result<(), String> {
        validate_pin_payload(&payload)?;
        let mut guard = self.items.lock().map_err(|_| "贴图状态暂不可用")?;
        if guard.len() >= MAX_PINNED_WINDOWS {
            return Err(format!(
                "最多同时置顶 {MAX_PINNED_WINDOWS} 张贴图，请先关闭已有贴图窗口。"
            ));
        }
        guard.insert(label, payload);
        Ok(())
    }

    pub fn get(&self, label: &str) -> Option<PinnedImagePayload> {
        self.items.lock().ok().and_then(|g| g.get(label).cloned())
    }

    pub fn remove(&self, label: &str) {
        if let Ok(mut g) = self.items.lock() {
            g.remove(label);
        }
    }

    pub fn clear(&self) {
        if let Ok(mut g) = self.items.lock() {
            g.clear();
        }
    }
}

fn is_allowed_raster_data_url(url: &str) -> bool {
    url.starts_with("data:image/png;base64,")
        || url.starts_with("data:image/jpeg;base64,")
        || url.starts_with("data:image/webp;base64,")
}

pub fn validate_pin_payload(payload: &PinnedImagePayload) -> Result<(), String> {
    if !is_allowed_raster_data_url(&payload.original_data_url) {
        return Err("贴图数据格式无效".into());
    }
    if payload.original_data_url.len() > MAX_PIN_IMAGE_BYTES {
        return Err("贴图原图超出大小限制".into());
    }
    if let Some(ref translated) = payload.translated_data_url {
        if !is_allowed_raster_data_url(translated) || translated.len() > MAX_PIN_IMAGE_BYTES {
            return Err("译文贴图数据无效或超出大小限制".into());
        }
    }
    if payload.source_text.len() > MAX_PIN_TEXT_BYTES
        || payload.translated_text.len() > MAX_PIN_TEXT_BYTES
    {
        return Err("贴图文本超出长度限制".into());
    }
    if payload.width == 0 || payload.height == 0 {
        return Err("贴图尺寸无效".into());
    }
    Ok(())
}

pub fn compute_initial_pin_size(image_width: u32, image_height: u32) -> (f64, f64) {
    let w = f64::from(image_width.max(1));
    let h = f64::from(image_height.max(1));
    let max_w = 720.0;
    let max_h = 560.0;
    let min_w = 240.0;
    let min_h = 160.0;
    let scale = (max_w / w).min(max_h / h).min(1.0);
    let target_w = (w * scale).clamp(min_w, max_w);
    let target_h = (h * scale + 36.0).clamp(min_h, max_h + 36.0);
    (target_w.round(), target_h.round())
}

#[tauri::command]
pub fn open_pinned_image(
    app: AppHandle,
    state: tauri::State<'_, PinState>,
    payload: PinnedImagePayload,
) -> Result<String, String> {
    validate_pin_payload(&payload)?;
    let seq = NEXT_PIN_ID.fetch_add(1, Ordering::SeqCst);
    let label = format!("{PIN_LABEL_PREFIX}{seq}");
    let (init_w, init_h) = compute_initial_pin_size(payload.width, payload.height);
    state.insert(label.clone(), payload)?;

    let init_script = format!(
        "window.__LEXHALO_PIN_ID = {};",
        serde_json::to_string(&label).unwrap_or_else(|_| "\"\"".to_string())
    );
    let built = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("pin.html".into()))
        .title("LexHalo 贴图")
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .resizable(true)
        .shadow(true)
        .inner_size(init_w, init_h)
        .min_inner_size(200.0, 140.0)
        .initialization_script(&init_script)
        .build();

    if let Err(err) = built {
        state.remove(&label);
        return Err(format!("无法创建贴图窗口: {err}"));
    }
    Ok(label)
}

#[tauri::command]
pub fn get_pinned_image(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, PinState>,
    pin_id: String,
) -> Result<PinnedImagePayload, String> {
    if !pin_id.starts_with(PIN_LABEL_PREFIX) || window.label() != pin_id {
        return Err("无效的贴图标识".into());
    }
    state
        .get(&pin_id)
        .ok_or_else(|| "贴图内容不存在或已关闭".to_string())
}

#[tauri::command]
pub fn close_pinned_image(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, PinState>,
    pin_id: String,
) -> Result<(), String> {
    if !pin_id.starts_with(PIN_LABEL_PREFIX) || window.label() != pin_id {
        return Err("无效的贴图标识".into());
    }
    state.remove(&pin_id);
    if let Some(win) = app.get_webview_window(&pin_id) {
        let _ = win.close();
    }
    Ok(())
}

pub fn close_all_pinned_windows(app: &AppHandle) {
    if let Some(state) = app.try_state::<PinState>() {
        state.clear();
    }
    for (label, win) in app.webview_windows() {
        if label.starts_with(PIN_LABEL_PREFIX) {
            let _ = win.close();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_payload() -> PinnedImagePayload {
        PinnedImagePayload {
            original_data_url: "data:image/png;base64,iVBORw0KGgo=".into(),
            translated_data_url: None,
            translated_text: "译文".into(),
            source_text: "source".into(),
            width: 800,
            height: 600,
        }
    }

    #[test]
    fn enforces_max_pinned_windows_and_validates_payload() {
        let state = PinState::default();
        for i in 0..MAX_PINNED_WINDOWS {
            state
                .insert(format!("pin-{i}"), sample_payload())
                .expect("within limit");
        }
        assert!(state
            .insert("pin-overflow".into(), sample_payload())
            .is_err());
        state.remove("pin-0");
        assert!(state.insert("pin-next".into(), sample_payload()).is_ok());

        let mut bad = sample_payload();
        bad.original_data_url = "https://example.com/a.png".into();
        assert!(validate_pin_payload(&bad).is_err());
    }

    #[test]
    fn computes_bounded_pin_window_dimensions() {
        let (w, h) = compute_initial_pin_size(2400, 1200);
        assert!(w <= 720.0 && h <= 596.0);
        let (sw, sh) = compute_initial_pin_size(80, 40);
        assert!(sw >= 240.0 && sh >= 160.0);
    }
}
