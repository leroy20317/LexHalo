//! Overlay placement converts xcap monitor metadata into Tauri window units.
//! This is a unit contract, not compositor, DPI, or multi-monitor proof.
use lexhalo_native_capture::MonitorInfo;
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Position,
    Size, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

use super::session::{OverlayInstance, SessionId};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum OverlayHost {
    MacOs,
    Windows,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TauriCoordinateSpace {
    /// AppKit/tao logical points. macOS `set_inner_size` / `set_outer_position`
    /// divide Physical values by backing scale, so xcap CGDisplayBounds must
    /// be sent as Logical, not copied into Physical.
    LogicalPoints,
    /// Win32 device pixels. xcap reports DEVMODE `dmPosition` / `dmPels*`.
    PhysicalPixels,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverlayWindowRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub space: TauriCoordinateSpace,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverlayStage {
    Position,
    Size,
    Show,
    Focus,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigureError {
    pub stage: OverlayStage,
    pub message: String,
    pub closed: bool,
    pub close_error: Option<String>,
}

impl ConfigureError {
    pub fn into_message(self) -> String {
        match self.close_error {
            Some(close_error) => format!("{}；窗口清理失败: {close_error}", self.message),
            None => self.message,
        }
    }
}

pub trait OverlaySurface {
    fn apply_position(&mut self, rect: OverlayWindowRect) -> Result<(), String>;
    fn apply_size(&mut self, rect: OverlayWindowRect) -> Result<(), String>;
    fn show_surface(&mut self) -> Result<(), String>;
    fn focus_surface(&mut self) -> Result<(), String>;
    fn close_surface(&mut self) -> Result<(), String>;
}

pub fn overlay_label(id: SessionId) -> String {
    format!("overlay-{}", id.0)
}

pub fn overlay_instance(id: SessionId) -> OverlayInstance {
    OverlayInstance(id.0)
}

pub fn current_host() -> OverlayHost {
    #[cfg(target_os = "macos")]
    {
        OverlayHost::MacOs
    }
    #[cfg(target_os = "windows")]
    {
        OverlayHost::Windows
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        OverlayHost::MacOs
    }
}

/// 统一虚拟桌面坐标换算契约：将 `xcap` 报告的显示器几何显式映射为覆盖层窗口坐标系。
///
/// - macOS：`CGDisplayBounds` 与 Tauri `LogicalPosition` 均采用主屏左上角为原点、Y 轴向下的逻辑点坐标，
///   支持副屏负坐标及不同高度/缩放比的显示器排列。
/// - Windows：`xcap` 报告设备物理像素（`dmPosition` / `dmPels*`），配合 Tauri `PhysicalPosition`
///   与 `PhysicalSize` 直接按虚拟屏设备像素定位，跨屏混合 DPI 时通过 `scale_factor` 换算逻辑尺寸。
pub fn window_rect(host: OverlayHost, monitor: &MonitorInfo) -> OverlayWindowRect {
    match host {
        OverlayHost::MacOs => OverlayWindowRect {
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
            space: TauriCoordinateSpace::LogicalPoints,
        },
        OverlayHost::Windows => OverlayWindowRect {
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
            space: TauriCoordinateSpace::PhysicalPixels,
        },
    }
}

/// 将显示器信息转换为窗口快照投影使用的 `ScreenRect`（与平台窗口 API 同坐标系）。
pub fn monitor_screen_rect(monitor: &MonitorInfo) -> super::window_snap::ScreenRect {
    super::window_snap::ScreenRect {
        x: f64::from(monitor.x),
        y: f64::from(monitor.y),
        width: f64::from(monitor.width),
        height: f64::from(monitor.height),
    }
}

/// 将逻辑画布选区换算为源图像物理像素坐标，确保高 DPI / 混合缩放下不越界且至少为 1×1。
#[allow(dead_code)]
pub fn canvas_rect_to_source_pixels(
    canvas_x: f64,
    canvas_y: f64,
    canvas_w: f64,
    canvas_h: f64,
    view_w: f64,
    view_h: f64,
    source_w: u32,
    source_h: u32,
) -> Option<(u32, u32, u32, u32)> {
    if view_w <= 0.0 || view_h <= 0.0 || source_w == 0 || source_h == 0 {
        return None;
    }
    let sx = f64::from(source_w) / view_w;
    let sy = f64::from(source_h) / view_h;
    let x0 = (canvas_x * sx).floor().clamp(0.0, f64::from(source_w - 1)) as u32;
    let y0 = (canvas_y * sy).floor().clamp(0.0, f64::from(source_h - 1)) as u32;
    let x1 = ((canvas_x + canvas_w) * sx)
        .ceil()
        .clamp(f64::from(x0 + 1), f64::from(source_w)) as u32;
    let y1 = ((canvas_y + canvas_h) * sy)
        .ceil()
        .clamp(f64::from(y0 + 1), f64::from(source_h)) as u32;
    Some((x0, y0, x1 - x0, y1 - y0))
}

pub fn configure_overlay(
    surface: &mut impl OverlaySurface,
    rect: OverlayWindowRect,
) -> Result<(), ConfigureError> {
    let run = (|| {
        surface
            .apply_position(rect)
            .map_err(|message| (OverlayStage::Position, message))?;
        surface
            .apply_size(rect)
            .map_err(|message| (OverlayStage::Size, message))?;
        surface
            .show_surface()
            .map_err(|message| (OverlayStage::Show, message))?;
        surface
            .focus_surface()
            .map_err(|message| (OverlayStage::Focus, message))?;
        Ok(())
    })();
    if let Err((stage, message)) = run {
        match surface.close_surface() {
            Ok(()) => Err(ConfigureError {
                stage,
                message,
                closed: true,
                close_error: None,
            }),
            Err(close_error) => Err(ConfigureError {
                stage,
                message,
                closed: false,
                close_error: Some(close_error),
            }),
        }
    } else {
        Ok(())
    }
}

struct TauriSurface {
    window: WebviewWindow,
}

impl OverlaySurface for TauriSurface {
    fn apply_position(&mut self, rect: OverlayWindowRect) -> Result<(), String> {
        let position = match rect.space {
            TauriCoordinateSpace::LogicalPoints => {
                Position::Logical(LogicalPosition::new(f64::from(rect.x), f64::from(rect.y)))
            }
            TauriCoordinateSpace::PhysicalPixels => {
                Position::Physical(PhysicalPosition::new(rect.x, rect.y))
            }
        };
        self.window
            .set_position(position)
            .map_err(|error| format!("无法定位选区窗口: {error}"))
    }

    fn apply_size(&mut self, rect: OverlayWindowRect) -> Result<(), String> {
        let size = match rect.space {
            TauriCoordinateSpace::LogicalPoints => Size::Logical(LogicalSize::new(
                f64::from(rect.width),
                f64::from(rect.height),
            )),
            TauriCoordinateSpace::PhysicalPixels => {
                Size::Physical(PhysicalSize::new(rect.width, rect.height))
            }
        };
        self.window
            .set_size(size)
            .map_err(|error| format!("无法设置选区窗口尺寸: {error}"))
    }

    fn show_surface(&mut self) -> Result<(), String> {
        self.window
            .show()
            .map_err(|error| format!("无法显示选区窗口: {error}"))
    }

    fn focus_surface(&mut self) -> Result<(), String> {
        self.window
            .set_focus()
            .map_err(|error| format!("无法聚焦选区窗口: {error}"))
    }

    fn close_surface(&mut self) -> Result<(), String> {
        self.window
            .close()
            .map_err(|error| format!("无法关闭选区窗口: {error}"))
    }
}

pub fn open(
    app: &AppHandle,
    session: SessionId,
    monitor: &MonitorInfo,
) -> Result<OverlayInstance, ConfigureError> {
    let label = overlay_label(session);
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.close();
    }
    let rect = window_rect(current_host(), monitor);
    let script = format!(
        "window.__LEXHALO_CAPTURE_OVERLAY=true;window.__LEXHALO_CAPTURE_SESSION={};",
        session.0
    );
    // Configure both native and WKWebView transparency during construction.
    // Patching NSWindow after build leaves the first WKWebView paint white.
    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("overlay.html".into()))
        .transparent(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .title("LexHalo Capture Overlay")
        .decorations(false)
        .always_on_top(true)
        .resizable(false)
        .visible(false)
        .shadow(false)
        .skip_taskbar(true)
        .visible_on_all_workspaces(true)
        .initialization_script(&script);
    #[cfg(target_os = "macos")]
    let builder = builder
        .inner_size(f64::from(rect.width), f64::from(rect.height))
        .position(f64::from(rect.x), f64::from(rect.y));
    let window = builder.build().map_err(|error| ConfigureError {
        stage: OverlayStage::Position,
        message: format!("无法创建全屏选区窗口: {error}"),
        closed: true,
        close_error: None,
    })?;
    let mut surface = TauriSurface { window };
    if let Err(message) = surface.apply_position(rect) {
        let close_error = surface.close_surface().err();
        return Err(ConfigureError {
            stage: OverlayStage::Position,
            message,
            closed: close_error.is_none(),
            close_error,
        });
    }
    if let Err(message) = surface.apply_size(rect) {
        let close_error = surface.close_surface().err();
        return Err(ConfigureError {
            stage: OverlayStage::Size,
            message,
            closed: close_error.is_none(),
            close_error,
        });
    }
    #[cfg(target_os = "macos")]
    if let Some(window) = app.get_webview_window(&label) {
        let _ = super::overlay_macos::prepare_overlay_window(&window);
    }
    if let Err(message) = surface.show_surface() {
        let close_error = surface.close_surface().err();
        return Err(ConfigureError {
            stage: OverlayStage::Show,
            message,
            closed: close_error.is_none(),
            close_error,
        });
    }
    #[cfg(target_os = "macos")]
    if let Some(window) = app.get_webview_window(&label) {
        let _ = super::overlay_macos::prepare_overlay_window(&window);
    }
    let _ = surface.focus_surface();
    Ok(overlay_instance(session))
}

pub fn reveal(app: &AppHandle, session: SessionId) -> Result<(), String> {
    let label = overlay_label(session);
    let window = app
        .get_webview_window(&label)
        .ok_or_else(|| "找不到选区窗口".to_string())?;
    #[cfg(target_os = "macos")]
    let _ = super::overlay_macos::raise_overlay_above_menu_bar(&window);
    window
        .show()
        .map_err(|error| format!("无法显示选区窗口: {error}"))?;
    window
        .set_focus()
        .map_err(|error| format!("无法聚焦选区窗口: {error}"))?;
    Ok(())
}

pub fn close_instance(app: &AppHandle, instance: OverlayInstance) -> Result<(), String> {
    let label = overlay_label(SessionId(instance.0));
    match app.get_webview_window(&label) {
        Some(window) => window
            .close()
            .map_err(|error| format!("无法关闭选区窗口: {error}")),
        None => Ok(()),
    }
}

pub fn parse_instance(label: &str) -> Option<OverlayInstance> {
    let rest = label.strip_prefix("overlay-")?;
    rest.parse().ok().map(OverlayInstance)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor(x: i32, y: i32, width: u32, height: u32, scale: f32) -> MonitorInfo {
        MonitorInfo {
            id: 7,
            name: "display".into(),
            x,
            y,
            width,
            height,
            scale_factor: scale,
        }
    }

    #[test]
    fn macos_retina_keeps_logical_bounds_and_does_not_copy_them_as_physical() {
        let rect = window_rect(OverlayHost::MacOs, &monitor(0, 0, 1440, 900, 2.0));
        assert_eq!(
            rect,
            OverlayWindowRect {
                x: 0,
                y: 0,
                width: 1440,
                height: 900,
                space: TauriCoordinateSpace::LogicalPoints,
            }
        );
        assert_ne!(rect.space, TauriCoordinateSpace::PhysicalPixels);
        assert_ne!(rect.width, 2880);
    }

    #[test]
    fn macos_negative_origin_stays_logical() {
        let rect = window_rect(OverlayHost::MacOs, &monitor(-1920, 0, 1920, 1080, 1.0));
        assert_eq!(rect.x, -1920);
        assert_eq!(rect.space, TauriCoordinateSpace::LogicalPoints);
    }

    #[test]
    fn macos_secondary_origin_is_not_scaled_by_factor() {
        let rect = window_rect(OverlayHost::MacOs, &monitor(1440, -200, 1280, 800, 1.5));
        assert_eq!(rect.x, 1440);
        assert_eq!(rect.y, -200);
        assert_eq!(rect.width, 1280);
        assert_eq!(rect.height, 800);
        assert_eq!(rect.space, TauriCoordinateSpace::LogicalPoints);
    }

    #[test]
    fn windows_uses_xcap_mode_pixels_as_physical_without_dividing_by_scale() {
        let rect = window_rect(OverlayHost::Windows, &monitor(-1920, 0, 2560, 1440, 1.5));
        assert_eq!(
            rect,
            OverlayWindowRect {
                x: -1920,
                y: 0,
                width: 2560,
                height: 1440,
                space: TauriCoordinateSpace::PhysicalPixels,
            }
        );
        assert_ne!(rect.width, 1706);
    }

    #[derive(Default)]
    struct FakeSurface {
        fail: Option<OverlayStage>,
        fail_close: bool,
        log: Vec<&'static str>,
        closed: bool,
    }

    impl OverlaySurface for FakeSurface {
        fn apply_position(&mut self, _rect: OverlayWindowRect) -> Result<(), String> {
            self.log.push("position");
            if self.fail == Some(OverlayStage::Position) {
                return Err("position failed".into());
            }
            Ok(())
        }
        fn apply_size(&mut self, _rect: OverlayWindowRect) -> Result<(), String> {
            self.log.push("size");
            if self.fail == Some(OverlayStage::Size) {
                return Err("size failed".into());
            }
            Ok(())
        }
        fn show_surface(&mut self) -> Result<(), String> {
            self.log.push("show");
            if self.fail == Some(OverlayStage::Show) {
                return Err("show failed".into());
            }
            Ok(())
        }
        fn focus_surface(&mut self) -> Result<(), String> {
            self.log.push("focus");
            if self.fail == Some(OverlayStage::Focus) {
                return Err("focus failed".into());
            }
            Ok(())
        }
        fn close_surface(&mut self) -> Result<(), String> {
            self.log.push("close");
            if self.fail_close {
                return Err("close failed".into());
            }
            self.closed = true;
            Ok(())
        }
    }

    fn sample_rect() -> OverlayWindowRect {
        OverlayWindowRect {
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            space: TauriCoordinateSpace::LogicalPoints,
        }
    }

    #[test]
    fn configure_rolls_back_after_each_stage_failure() {
        for stage in [
            OverlayStage::Position,
            OverlayStage::Size,
            OverlayStage::Show,
            OverlayStage::Focus,
        ] {
            let mut surface = FakeSurface {
                fail: Some(stage),
                ..FakeSurface::default()
            };
            let error = configure_overlay(&mut surface, sample_rect()).unwrap_err();
            assert_eq!(error.stage, stage);
            assert!(error.closed);
            assert!(error.close_error.is_none());
            assert!(surface.closed);
            assert_eq!(*surface.log.last().unwrap(), "close");
        }
    }

    #[test]
    fn configure_reports_cleanup_failure() {
        let mut surface = FakeSurface {
            fail: Some(OverlayStage::Show),
            fail_close: true,
            ..FakeSurface::default()
        };
        let error = configure_overlay(&mut surface, sample_rect()).unwrap_err();
        assert!(!error.closed);
        assert_eq!(error.close_error.as_deref(), Some("close failed"));
        assert!(error.into_message().contains("窗口清理失败"));
        assert!(!surface.closed);
    }
}
