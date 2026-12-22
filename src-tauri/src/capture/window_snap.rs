//! 截图选区窗口级快照采集（零额外权限，按目标显示器裁剪并归一化至 `[0.0, 1.0]` 画布坐标）。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScreenRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl ScreenRect {
    pub fn is_valid(&self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
            && self.width > 0.0
            && self.height > 0.0
    }

    pub fn right(&self) -> f64 {
        self.x + self.width
    }

    pub fn bottom(&self) -> f64 {
        self.y + self.height
    }

    pub fn intersect(&self, other: &Self) -> Option<Self> {
        if !self.is_valid() || !other.is_valid() {
            return None;
        }
        let left = self.x.max(other.x);
        let top = self.y.max(other.y);
        let right = self.right().min(other.right());
        let bottom = self.bottom().min(other.bottom());
        if right <= left || bottom <= top {
            return None;
        }
        Some(Self {
            x: left,
            y: top,
            width: right - left,
            height: bottom - top,
        })
    }
}

#[derive(Debug, Clone)]
pub struct RawWindowCandidate {
    pub window_id: u64,
    pub owner_pid: i64,
    pub layer: i32,
    pub alpha: f64,
    pub title: String,
    pub window_class: String,
    pub bounds: ScreenRect,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowSnapRect {
    pub window_id: u64,
    pub title: String,
    /// 相对目标显示器的归一化左上角坐标与尺寸 `[0.0, 1.0]`
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub z_order: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OverlaySnapPayload {
    pub snap_to_window: bool,
    pub windows: Vec<WindowSnapRect>,
}

const MIN_WINDOW_EDGE: f64 = 24.0;
const MAX_SNAPSHOT_WINDOWS: usize = 64;

fn truncate_title(title: &str) -> String {
    title.trim().chars().take(64).collect()
}

fn is_excluded_window_class(class_name: &str) -> bool {
    let trimmed = class_name.trim();
    trimmed.eq_ignore_ascii_case("Progman")
        || trimmed.eq_ignore_ascii_case("WorkerW")
        || trimmed.eq_ignore_ascii_case("Shell_TrayWnd")
        || trimmed.eq_ignore_ascii_case("Shell_SecondaryTrayWnd")
}

/// 将前台可见顶层窗口裁剪并归一化投影至指定显示器，排除自身进程、非普通层与过小窗口。
pub fn project_windows_to_monitor(
    candidates: &[RawWindowCandidate],
    monitor: ScreenRect,
    self_pid: i64,
) -> Vec<WindowSnapRect> {
    if !monitor.is_valid() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for item in candidates {
        if out.len() >= MAX_SNAPSHOT_WINDOWS {
            break;
        }
        if item.owner_pid <= 0 || item.owner_pid == self_pid {
            continue;
        }
        if item.layer != 0 || item.alpha <= 0.01 {
            continue;
        }
        if is_excluded_window_class(&item.window_class) {
            continue;
        }
        let Some(clipped) = item.bounds.intersect(&monitor) else {
            continue;
        };
        if clipped.width < MIN_WINDOW_EDGE || clipped.height < MIN_WINDOW_EDGE {
            continue;
        }
        let x = ((clipped.x - monitor.x) / monitor.width).clamp(0.0, 1.0);
        let y = ((clipped.y - monitor.y) / monitor.height).clamp(0.0, 1.0);
        let width = (clipped.width / monitor.width).clamp(0.0, 1.0 - x);
        let height = (clipped.height / monitor.height).clamp(0.0, 1.0 - y);
        if width <= 0.005 || height <= 0.005 {
            continue;
        }
        let z_order = out.len();
        out.push(WindowSnapRect {
            window_id: item.window_id,
            title: truncate_title(&item.title),
            x,
            y,
            width,
            height,
            z_order,
        });
    }
    out
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{project_windows_to_monitor, RawWindowCandidate, ScreenRect, WindowSnapRect};
    use core_foundation::array::{CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef};
    use core_foundation::base::{CFGetTypeID, CFRelease, CFTypeRef, TCFType};
    use core_foundation::dictionary::{CFDictionaryGetValue, CFDictionaryRef};
    use core_foundation::number::{
        kCFNumberFloat64Type, kCFNumberSInt32Type, kCFNumberSInt64Type, CFNumberGetValue,
        CFNumberRef,
    };
    use core_foundation::string::{CFString, CFStringGetTypeID, CFStringRef};
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGSize {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGRect {
        origin: CGPoint,
        size: CGSize,
    }

    const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1 << 0;
    const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGWindowListCopyWindowInfo(option: u32, relative: u32) -> *const c_void;
        fn CGRectMakeWithDictionaryRepresentation(dict: CFDictionaryRef, rect: *mut CGRect)
            -> bool;
    }

    unsafe fn dict_i64(dict: CFDictionaryRef, key: &str) -> Option<i64> {
        let cf_key = CFString::new(key);
        let raw = CFDictionaryGetValue(dict, cf_key.as_concrete_TypeRef().cast::<c_void>());
        if raw.is_null() {
            return None;
        }
        let mut out = 0i64;
        if CFNumberGetValue(
            raw as CFNumberRef,
            kCFNumberSInt64Type,
            (&mut out as *mut i64).cast(),
        ) {
            Some(out)
        } else {
            None
        }
    }

    unsafe fn dict_i32(dict: CFDictionaryRef, key: &str) -> Option<i32> {
        let cf_key = CFString::new(key);
        let raw = CFDictionaryGetValue(dict, cf_key.as_concrete_TypeRef().cast::<c_void>());
        if raw.is_null() {
            return None;
        }
        let mut out = 0i32;
        if CFNumberGetValue(
            raw as CFNumberRef,
            kCFNumberSInt32Type,
            (&mut out as *mut i32).cast(),
        ) {
            Some(out)
        } else {
            None
        }
    }

    unsafe fn dict_f64(dict: CFDictionaryRef, key: &str) -> Option<f64> {
        let cf_key = CFString::new(key);
        let raw = CFDictionaryGetValue(dict, cf_key.as_concrete_TypeRef().cast::<c_void>());
        if raw.is_null() {
            return None;
        }
        let mut out = 0f64;
        if CFNumberGetValue(
            raw as CFNumberRef,
            kCFNumberFloat64Type,
            (&mut out as *mut f64).cast(),
        ) {
            Some(out)
        } else {
            None
        }
    }

    unsafe fn dict_string(dict: CFDictionaryRef, key: &str) -> Option<String> {
        let cf_key = CFString::new(key);
        let raw = CFDictionaryGetValue(dict, cf_key.as_concrete_TypeRef().cast::<c_void>());
        if raw.is_null() || CFGetTypeID(raw as CFTypeRef) != CFStringGetTypeID() {
            return None;
        }
        let cf = CFString::wrap_under_get_rule(raw as CFStringRef);
        Some(cf.to_string())
    }

    unsafe fn dict_bounds(dict: CFDictionaryRef) -> Option<ScreenRect> {
        let cf_key = CFString::new("kCGWindowBounds");
        let raw = CFDictionaryGetValue(dict, cf_key.as_concrete_TypeRef().cast::<c_void>());
        if raw.is_null() {
            return None;
        }
        let mut rect = CGRect::default();
        if CGRectMakeWithDictionaryRepresentation(raw as CFDictionaryRef, &mut rect) {
            Some(ScreenRect {
                x: rect.origin.x,
                y: rect.origin.y,
                width: rect.size.width,
                height: rect.size.height,
            })
        } else {
            None
        }
    }

    pub fn snapshot_windows_for_monitor(monitor: ScreenRect) -> Vec<WindowSnapRect> {
        let self_pid = i64::from(std::process::id());
        let mut candidates = Vec::new();
        unsafe {
            let list = CGWindowListCopyWindowInfo(
                K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
                0,
            ) as CFArrayRef;
            if list.is_null() {
                return Vec::new();
            }
            let count = CFArrayGetCount(list);
            for i in 0..count {
                let entry = CFArrayGetValueAtIndex(list, i) as CFDictionaryRef;
                if entry.is_null() {
                    continue;
                }
                let Some(owner_pid) = dict_i64(entry, "kCGWindowOwnerPID") else {
                    continue;
                };
                let window_id = dict_i64(entry, "kCGWindowNumber").unwrap_or(0).max(0) as u64;
                let layer = dict_i32(entry, "kCGWindowLayer").unwrap_or(0);
                let alpha = dict_f64(entry, "kCGWindowAlpha").unwrap_or(1.0);
                let Some(bounds) = dict_bounds(entry) else {
                    continue;
                };
                let owner_name = dict_string(entry, "kCGWindowOwnerName").unwrap_or_default();
                let win_name = dict_string(entry, "kCGWindowName").unwrap_or_default();
                let title = if !win_name.trim().is_empty() {
                    win_name
                } else {
                    owner_name
                };
                candidates.push(RawWindowCandidate {
                    window_id,
                    owner_pid,
                    layer,
                    alpha,
                    title,
                    window_class: String::new(),
                    bounds,
                });
            }
            CFRelease(list as CFTypeRef);
        }
        project_windows_to_monitor(&candidates, monitor, self_pid)
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::{project_windows_to_monitor, RawWindowCandidate, ScreenRect, WindowSnapRect};
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId,
        IsIconic, IsWindowVisible,
    };

    struct CollectCtx {
        candidates: Vec<RawWindowCandidate>,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut CollectCtx);
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return BOOL(1);
        }
        let mut cloaked: u32 = 0;
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast(),
            std::mem::size_of::<u32>() as u32,
        )
        .is_ok()
            && cloaked != 0
        {
            return BOOL(1);
        }
        let mut rect = RECT::default();
        let has_dwm = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut rect as *mut RECT).cast(),
            std::mem::size_of::<RECT>() as u32,
        )
        .is_ok();
        if !has_dwm && GetWindowRect(hwnd, &mut rect).is_err() {
            return BOOL(1);
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let mut class_buf = [0u16; 128];
        let class_len = (GetClassNameW(hwnd, &mut class_buf).max(0) as usize).min(class_buf.len());
        let window_class = String::from_utf16_lossy(&class_buf[..class_len]);
        let mut title_buf = [0u16; 128];
        let title_len = (GetWindowTextW(hwnd, &mut title_buf).max(0) as usize).min(title_buf.len());
        let title = String::from_utf16_lossy(&title_buf[..title_len]);

        ctx.candidates.push(RawWindowCandidate {
            window_id: hwnd.0 as usize as u64,
            owner_pid: i64::from(pid),
            layer: 0,
            alpha: 1.0,
            title,
            window_class,
            bounds: ScreenRect {
                x: f64::from(rect.left),
                y: f64::from(rect.top),
                width: f64::from(rect.right - rect.left),
                height: f64::from(rect.bottom - rect.top),
            },
        });
        BOOL(1)
    }

    pub fn snapshot_windows_for_monitor(monitor: ScreenRect) -> Vec<WindowSnapRect> {
        let mut ctx = CollectCtx {
            candidates: Vec::new(),
        };
        unsafe {
            let _ = EnumWindows(
                Some(enum_proc),
                LPARAM((&mut ctx as *mut CollectCtx) as isize),
            );
        }
        project_windows_to_monitor(&ctx.candidates, monitor, i64::from(std::process::id()))
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    use super::{ScreenRect, WindowSnapRect};
    pub fn snapshot_windows_for_monitor(_monitor: ScreenRect) -> Vec<WindowSnapRect> {
        Vec::new()
    }
}

pub fn snapshot_windows_for_monitor(monitor: ScreenRect) -> Vec<WindowSnapRect> {
    platform::snapshot_windows_for_monitor(monitor)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projects_visible_external_windows_and_clips_to_negative_secondary_monitor() {
        let monitor = ScreenRect {
            x: -1920.0,
            y: 0.0,
            width: 1920.0,
            height: 1080.0,
        };
        let candidates = vec![
            // Self window -> excluded
            RawWindowCandidate {
                window_id: 1,
                owner_pid: 99,
                layer: 0,
                alpha: 1.0,
                title: "LexHalo".into(),
                window_class: String::new(),
                bounds: ScreenRect {
                    x: -1800.0,
                    y: 100.0,
                    width: 400.0,
                    height: 500.0,
                },
            },
            // Desktop shell -> excluded
            RawWindowCandidate {
                window_id: 2,
                owner_pid: 50,
                layer: 0,
                alpha: 1.0,
                title: "Program Manager".into(),
                window_class: "Progman".into(),
                bounds: monitor,
            },
            // Valid window partially spanning across right edge of secondary monitor
            RawWindowCandidate {
                window_id: 3,
                owner_pid: 200,
                layer: 0,
                alpha: 1.0,
                title: "Browser Window".into(),
                window_class: "Chrome_WidgetWin_1".into(),
                bounds: ScreenRect {
                    x: -960.0,
                    y: 270.0,
                    width: 1200.0,
                    height: 540.0,
                },
            },
        ];

        let snapped = project_windows_to_monitor(&candidates, monitor, 99);
        assert_eq!(snapped.len(), 1);
        assert_eq!(snapped[0].window_id, 3);
        assert_eq!(snapped[0].title, "Browser Window");
        assert!((snapped[0].x - 0.5).abs() < 1e-6);
        assert!((snapped[0].y - 0.25).abs() < 1e-6);
        assert!((snapped[0].width - 0.5).abs() < 1e-6);
        assert!((snapped[0].height - 0.5).abs() < 1e-6);
        assert_eq!(snapped[0].z_order, 0);
    }
}
