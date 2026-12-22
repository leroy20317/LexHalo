//! 前台全屏应用 / 游戏窗口只读探测。

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bounds {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
}

impl Bounds {
    pub fn is_valid(&self) -> bool {
        self.left.is_finite()
            && self.top.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
            && self.width > 0.0
            && self.height > 0.0
    }

    pub fn right(&self) -> f64 {
        self.left + self.width
    }

    pub fn bottom(&self) -> f64 {
        self.top + self.height
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ForegroundWindowSnapshot {
    pub owner_pid: i64,
    pub layer: i32,
    pub alpha: f64,
    pub bounds: Bounds,
}

fn coord_close(a: f64, b: f64) -> bool {
    (a - b).abs() <= 2.0
}

pub fn window_covers_display(window: Bounds, display: Bounds) -> bool {
    if !window.is_valid() || !display.is_valid() {
        return false;
    }
    coord_close(window.left, display.left)
        && coord_close(window.top, display.top)
        && coord_close(window.right(), display.right())
        && coord_close(window.bottom(), display.bottom())
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn is_shell_desktop_window_class(window_class: &str) -> bool {
    let trimmed = window_class.trim();
    trimmed.eq_ignore_ascii_case("Progman") || trimmed.eq_ignore_ascii_case("WorkerW")
}

pub fn focused_window_covers_display(
    frontmost_pid: i64,
    self_pid: i64,
    ordered_windows: &[ForegroundWindowSnapshot],
    displays: &[Bounds],
) -> bool {
    if frontmost_pid <= 0 || frontmost_pid == self_pid || displays.is_empty() {
        return false;
    }
    let Some(focused) = ordered_windows.iter().find(|win| {
        win.owner_pid == frontmost_pid && win.layer == 0 && win.alpha > 0.0 && win.bounds.is_valid()
    }) else {
        return false;
    };
    displays
        .iter()
        .copied()
        .any(|display| window_covers_display(focused.bounds, display))
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{focused_window_covers_display, Bounds, ForegroundWindowSnapshot};
    use core_foundation::array::{CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef};
    use core_foundation::base::{CFRelease, CFTypeRef, TCFType};
    use core_foundation::dictionary::{CFDictionaryGetValue, CFDictionaryRef};
    use core_foundation::number::{
        kCFNumberFloat64Type, kCFNumberSInt32Type, kCFNumberSInt64Type, CFNumberGetValue,
        CFNumberRef,
    };
    use core_foundation::string::CFString;
    use objc2::rc::autoreleasepool;
    use objc2_app_kit::NSWorkspace;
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
        fn CGGetActiveDisplayList(
            max_displays: u32,
            active_displays: *mut u32,
            display_count: *mut u32,
        ) -> i32;
        fn CGDisplayBounds(display: u32) -> CGRect;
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

    unsafe fn dict_bounds(dict: CFDictionaryRef) -> Option<Bounds> {
        let cf_key = CFString::new("kCGWindowBounds");
        let raw = CFDictionaryGetValue(dict, cf_key.as_concrete_TypeRef().cast::<c_void>());
        if raw.is_null() {
            return None;
        }
        let mut rect = CGRect::default();
        if CGRectMakeWithDictionaryRepresentation(raw as CFDictionaryRef, &mut rect) {
            Some(Bounds {
                left: rect.origin.x,
                top: rect.origin.y,
                width: rect.size.width,
                height: rect.size.height,
            })
        } else {
            None
        }
    }

    pub fn is_foreground_fullscreen() -> bool {
        let frontmost_pid = autoreleasepool(|_| {
            NSWorkspace::sharedWorkspace()
                .frontmostApplication()
                .map(|app| i64::from(app.processIdentifier()))
                .unwrap_or(0)
        });
        let self_pid = i64::from(std::process::id());
        if frontmost_pid <= 0 || frontmost_pid == self_pid {
            return false;
        }

        let mut display_ids = [0u32; 16];
        let mut display_count = 0u32;
        let displays: Vec<Bounds> = unsafe {
            if CGGetActiveDisplayList(
                display_ids.len() as u32,
                display_ids.as_mut_ptr(),
                &mut display_count,
            ) != 0
            {
                return false;
            }
            display_ids[..display_count as usize]
                .iter()
                .map(|&id| {
                    let r = CGDisplayBounds(id);
                    Bounds {
                        left: r.origin.x,
                        top: r.origin.y,
                        width: r.size.width,
                        height: r.size.height,
                    }
                })
                .collect()
        };

        let mut windows = Vec::new();
        unsafe {
            let list = CGWindowListCopyWindowInfo(
                K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
                0,
            ) as CFArrayRef;
            if list.is_null() {
                return false;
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
                let layer = dict_i32(entry, "kCGWindowLayer").unwrap_or(0);
                let alpha = dict_f64(entry, "kCGWindowAlpha").unwrap_or(1.0);
                let Some(bounds) = dict_bounds(entry) else {
                    continue;
                };
                windows.push(ForegroundWindowSnapshot {
                    owner_pid,
                    layer,
                    alpha,
                    bounds,
                });
            }
            CFRelease(list as CFTypeRef);
        }

        focused_window_covers_display(frontmost_pid, self_pid, &windows, &displays)
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::{is_shell_desktop_window_class, window_covers_display, Bounds};
    use windows::Win32::Foundation::RECT;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::Shell::{
        SHQueryUserNotificationState, QUNS_BUSY, QUNS_RUNNING_D3D_FULL_SCREEN,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetDesktopWindow, GetForegroundWindow, GetShellWindow, GetWindowRect,
        GetWindowThreadProcessId,
    };

    pub fn is_foreground_fullscreen() -> bool {
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.is_invalid() || hwnd == GetDesktopWindow() || hwnd == GetShellWindow() {
                return false;
            }
            let mut class_buf = [0u16; 128];
            let class_len = GetClassNameW(hwnd, &mut class_buf).max(0) as usize;
            let class_name = String::from_utf16_lossy(&class_buf[..class_len]);
            if is_shell_desktop_window_class(&class_name) {
                return false;
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == 0 || pid == std::process::id() {
                return false;
            }
            if let Ok(state) = SHQueryUserNotificationState() {
                if state == QUNS_BUSY || state == QUNS_RUNNING_D3D_FULL_SCREEN {
                    return true;
                }
            }
            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect).is_err() {
                return false;
            }
            let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            if monitor.is_invalid() {
                return false;
            }
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if !GetMonitorInfoW(monitor, &mut info).as_bool() {
                return false;
            }
            let win_bounds = Bounds {
                left: f64::from(rect.left),
                top: f64::from(rect.top),
                width: f64::from(rect.right - rect.left),
                height: f64::from(rect.bottom - rect.top),
            };
            let mon_bounds = Bounds {
                left: f64::from(info.rcMonitor.left),
                top: f64::from(info.rcMonitor.top),
                width: f64::from(info.rcMonitor.right - info.rcMonitor.left),
                height: f64::from(info.rcMonitor.bottom - info.rcMonitor.top),
            };
            window_covers_display(win_bounds, mon_bounds)
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    pub fn is_foreground_fullscreen() -> bool {
        false
    }
}

pub fn is_foreground_fullscreen() -> bool {
    platform::is_foreground_fullscreen()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_external_fullscreen_window_covering_display() {
        let display = Bounds {
            left: 0.0,
            top: 0.0,
            width: 1920.0,
            height: 1080.0,
        };
        let windows = [ForegroundWindowSnapshot {
            owner_pid: 200,
            layer: 0,
            alpha: 1.0,
            bounds: Bounds {
                left: 0.0,
                top: 0.0,
                width: 1920.0,
                height: 1080.0,
            },
        }];
        assert!(focused_window_covers_display(
            200,
            100,
            &windows,
            &[display]
        ));
        assert!(!focused_window_covers_display(
            100,
            100,
            &windows,
            &[display]
        ));
        assert!(!focused_window_covers_display(0, 100, &windows, &[display]));
    }

    #[test]
    fn ignores_non_fullscreen_or_overlay_layer_windows() {
        let display = Bounds {
            left: 0.0,
            top: 0.0,
            width: 1920.0,
            height: 1080.0,
        };
        let windowed = [ForegroundWindowSnapshot {
            owner_pid: 200,
            layer: 0,
            alpha: 1.0,
            bounds: Bounds {
                left: 100.0,
                top: 80.0,
                width: 1200.0,
                height: 800.0,
            },
        }];
        assert!(!focused_window_covers_display(
            200,
            100,
            &windowed,
            &[display]
        ));

        let overlay_layer = [ForegroundWindowSnapshot {
            owner_pid: 200,
            layer: 25,
            alpha: 1.0,
            bounds: display,
        }];
        assert!(!focused_window_covers_display(
            200,
            100,
            &overlay_layer,
            &[display]
        ));
    }

    #[test]
    fn supports_negative_coordinate_secondary_display() {
        let secondary = Bounds {
            left: -2560.0,
            top: 0.0,
            width: 2560.0,
            height: 1440.0,
        };
        let windows = [ForegroundWindowSnapshot {
            owner_pid: 333,
            layer: 0,
            alpha: 1.0,
            bounds: Bounds {
                left: -2560.0,
                top: 1.0,
                width: 2560.0,
                height: 1439.0,
            },
        }];
        assert!(focused_window_covers_display(
            333,
            100,
            &windows,
            &[secondary]
        ));
    }

    #[test]
    fn excludes_windows_shell_desktop_classes() {
        assert!(is_shell_desktop_window_class("Progman"));
        assert!(is_shell_desktop_window_class("WorkerW"));
        assert!(is_shell_desktop_window_class("progman"));
        assert!(!is_shell_desktop_window_class("Chrome_WidgetWin_1"));
    }
}
