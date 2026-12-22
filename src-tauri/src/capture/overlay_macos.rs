//! Overlay native chrome: transparent NSWindow/WKWebView and menu-bar level.
//! CSS alpha only dims the screenshot; it cannot make WKWebView's default white go away.

use objc2::msg_send;
use objc2_app_kit::{NSColor, NSStatusWindowLevel, NSView, NSWindow};
use objc2_foundation::{NSNumber, NSString};
use tauri::WebviewWindow;

fn apply_draws_background(view: &NSView) {
    let name = view.class().name().to_string_lossy();
    if name.contains("WKWebView") {
        let key = NSString::from_str("drawsBackground");
        let value = NSNumber::new_bool(false);
        unsafe {
            let _: () = msg_send![view, setValue: &*value, forKey: &*key];
        }
    }
    for sub in view.subviews().iter() {
        apply_draws_background(&sub);
    }
}

pub fn prepare_overlay_window(window: &WebviewWindow) -> Result<(), String> {
    let ptr = window
        .ns_window()
        .map_err(|error| format!("overlay ns_window: {error}"))?;
    if ptr.is_null() {
        return Err("overlay ns_window is null".into());
    }
    // SAFETY: Tauri returns a live NSWindow* for this webview.
    let ns_window = unsafe { &*ptr.cast::<NSWindow>() };
    ns_window.setOpaque(false);
    ns_window.setBackgroundColor(Some(&NSColor::clearColor()));
    ns_window.setHasShadow(false);
    ns_window.setLevel(NSStatusWindowLevel + 1);
    if let Some(content) = ns_window.contentView() {
        apply_draws_background(&content);
    }
    Ok(())
}

pub fn raise_overlay_above_menu_bar(window: &WebviewWindow) -> Result<(), String> {
    prepare_overlay_window(window)
}
