//! Read only window metadata. This is a pre-capture guard, not compositor proof.
use std::thread;
use std::time::{Duration, Instant};

pub fn wait_for_clear(still_current: impl Fn() -> bool) -> Result<(), String> {
    let started = Instant::now();
    let mut consecutive_clear = 0;
    loop {
        if !still_current() {
            return Err("capture_cancelled".into());
        }
        if own_visible_window_count()? == 0 {
            consecutive_clear += 1;
            if consecutive_clear >= 2 {
                return Ok(());
            }
        } else {
            consecutive_clear = 0;
        }
        if started.elapsed() >= Duration::from_millis(800) {
            return Err("自身窗口仍在屏幕上，已拒绝采图".into());
        }
        thread::sleep(Duration::from_millis(16));
    }
}

#[cfg(target_os = "macos")]
pub fn own_visible_window_count() -> Result<usize, String> {
    use std::ffi::c_void;
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGWindowListCopyWindowInfo(option: u32, relative: u32) -> *const c_void;
        static kCGWindowOwnerPID: *const c_void;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFArrayGetCount(array: *const c_void) -> isize;
        fn CFArrayGetValueAtIndex(array: *const c_void, index: isize) -> *const c_void;
        fn CFDictionaryGetValue(dict: *const c_void, key: *const c_void) -> *const c_void;
        fn CFNumberGetValue(number: *const c_void, kind: i32, value: *mut c_void) -> u8;
        fn CFRelease(value: *const c_void);
    }
    unsafe {
        let windows = CGWindowListCopyWindowInfo(1, 0);
        if windows.is_null() {
            return Err("无法查询窗口离屏状态，已拒绝采图".into());
        }
        let mut count = 0;
        let mut failed = false;
        for i in 0..CFArrayGetCount(windows) {
            let dict = CFArrayGetValueAtIndex(windows, i);
            if dict.is_null() {
                failed = true;
                break;
            }
            let number = CFDictionaryGetValue(dict, kCGWindowOwnerPID);
            if number.is_null() {
                failed = true;
                break;
            }
            let mut pid: i32 = 0;
            if CFNumberGetValue(number, 3, (&mut pid as *mut i32).cast()) == 0 {
                failed = true;
                break;
            }
            if pid == std::process::id() as i32 {
                count += 1;
            }
        }
        CFRelease(windows);
        if failed {
            Err("窗口元数据不完整，已拒绝采图".into())
        } else {
            Ok(count)
        }
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn is_ignored_windows_helper_class(class_name: &str) -> bool {
    let trimmed = class_name.trim();
    trimmed.eq_ignore_ascii_case("Tao Thread Event Target")
        || trimmed.eq_ignore_ascii_case("tray_icon_app")
        || trimmed.eq_ignore_ascii_case("global_hotkey_app")
        || trimmed.eq_ignore_ascii_case("IME")
        || trimmed.eq_ignore_ascii_case("MSCTFIME UI")
        || trimmed.eq_ignore_ascii_case("tooltips_class32")
}

#[cfg(target_os = "windows")]
pub fn own_visible_window_count() -> Result<usize, String> {
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindowRect, GetWindowThreadProcessId, IsIconic,
        IsWindowVisible,
    };

    struct Census {
        pid: u32,
        count: usize,
    }

    unsafe extern "system" fn visit(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let census = &mut *(lparam.0 as *mut Census);
        let mut pid = 0u32;
        if GetWindowThreadProcessId(hwnd, Some(&mut pid)) == 0 {
            return BOOL(1);
        }
        if pid != census.pid {
            return BOOL(1);
        }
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
        if GetWindowRect(hwnd, &mut rect).is_ok()
            && (rect.right <= rect.left || rect.bottom <= rect.top)
        {
            return BOOL(1);
        }
        let mut class_buf = [0u16; 128];
        let class_len = (GetClassNameW(hwnd, &mut class_buf).max(0) as usize).min(class_buf.len());
        let class_name = String::from_utf16_lossy(&class_buf[..class_len]);
        if is_ignored_windows_helper_class(&class_name) {
            return BOOL(1);
        }
        census.count += 1;
        BOOL(1)
    }

    let mut census = Census {
        pid: std::process::id(),
        count: 0,
    };
    unsafe {
        EnumWindows(Some(visit), LPARAM((&mut census as *mut Census) as isize))
            .map_err(|error| format!("窗口查询失败: {error}"))?;
    }
    Ok(census.count)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn own_visible_window_count() -> Result<usize, String> {
    Err("本 PoC 只面向 macOS 与 Windows".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wait_for_clear_stops_when_session_is_no_longer_current() {
        let error = wait_for_clear(|| false).unwrap_err();
        assert_eq!(error, "capture_cancelled");
    }

    #[test]
    fn ignores_non_visual_windows_helper_classes_and_keeps_product_windows() {
        assert!(is_ignored_windows_helper_class("Tao Thread Event Target"));
        assert!(is_ignored_windows_helper_class("tao thread event target"));
        assert!(is_ignored_windows_helper_class("tray_icon_app"));
        assert!(is_ignored_windows_helper_class("global_hotkey_app"));
        assert!(is_ignored_windows_helper_class("IME"));
        assert!(is_ignored_windows_helper_class("MSCTFIME UI"));
        assert!(is_ignored_windows_helper_class("tooltips_class32"));
        assert!(!is_ignored_windows_helper_class("Tauri Window"));
        assert!(!is_ignored_windows_helper_class(""));
    }
}
