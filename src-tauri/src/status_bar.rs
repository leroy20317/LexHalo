//! Menu-bar status item. The translate window stays hidden until a translation starts.

use tauri::image::Image;
use tauri::menu::{IconMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};

use crate::capture::shortcuts::{default_shortcut_specs, BoundShortcutSpecs};

#[path = "status_bar/layout.rs"]
pub mod layout;

#[cfg(target_os = "macos")]
mod macos;

struct StatusMenuUpdateItem(MenuItem<tauri::Wry>);

struct StatusMenuShortcuts {
    input: IconMenuItem<tauri::Wry>,
    selection: IconMenuItem<tauri::Wry>,
    translate: IconMenuItem<tauri::Wry>,
    ocr: IconMenuItem<tauri::Wry>,
    clipboard_translate: IconMenuItem<tauri::Wry>,
    file_ocr: IconMenuItem<tauri::Wry>,
    clipboard_ocr: IconMenuItem<tauri::Wry>,
    silent_screenshot_ocr: IconMenuItem<tauri::Wry>,
    show_ocr_window: IconMenuItem<tauri::Wry>,
}

pub fn install(app: &tauri::App) -> tauri::Result<()> {
    let specs = current_specs(app);
    let input = icon_item(
        app,
        "input",
        "输入翻译",
        include_bytes!("../icons/menu-input.png"),
        &specs.summon,
    )?;
    let selection = icon_item(
        app,
        "selection",
        "划词翻译",
        include_bytes!("../icons/menu-selection.png"),
        &specs.selection,
    )?;
    let translate = icon_item(
        app,
        "screenshot-translate",
        "截图翻译",
        include_bytes!("../icons/menu-screenshot.png"),
        &specs.translate,
    )?;
    let clipboard_translate = icon_item(
        app,
        "clipboard-translate",
        "剪贴板翻译",
        include_bytes!("../icons/menu-clipboard-translate.png"),
        &specs.clipboard_translate,
    )?;
    let ocr = icon_item(
        app,
        "screenshot-ocr",
        "截图识字",
        include_bytes!("../icons/menu-ocr.png"),
        &specs.ocr,
    )?;
    let silent_ocr = icon_item(
        app,
        "silent-screenshot-ocr",
        "静默截图 OCR",
        include_bytes!("../icons/menu-silent-ocr.png"),
        &specs.silent_screenshot_ocr,
    )?;
    let file_ocr = icon_item(
        app,
        "file-ocr",
        "选择图片 OCR",
        include_bytes!("../icons/menu-file-ocr.png"),
        &specs.file_ocr,
    )?;
    let clipboard_ocr = icon_item(
        app,
        "clipboard-ocr",
        "剪贴板图片 OCR",
        include_bytes!("../icons/menu-clipboard-ocr.png"),
        &specs.clipboard_ocr,
    )?;
    let ocr_window = icon_item(
        app,
        "show-ocr-window",
        "显示 OCR 窗口",
        include_bytes!("../icons/menu-ocr-window.png"),
        &specs.show_ocr_window,
    )?;
    let settings = icon_item(
        app,
        "settings",
        "偏好设置…",
        include_bytes!("../icons/menu-settings.png"),
        "CmdOrCtrl+,",
    )?;
    let check_update = MenuItem::with_id(app, "check-update", "检查更新", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 LexHalo", true, Some("CmdOrCtrl+Q"))?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;

    #[cfg(target_os = "macos")]
    let menu_guard = macos::capture_status_menu();
    let menu = Menu::with_items(
        app,
        &[
            &input,
            &selection,
            &translate,
            &clipboard_translate,
            &sep1,
            &ocr,
            &silent_ocr,
            &file_ocr,
            &clipboard_ocr,
            &ocr_window,
            &sep2,
            &settings,
            &check_update,
            &sep3,
            &quit,
        ],
    )?;
    #[cfg(target_os = "macos")]
    {
        if let Err(reason) = macos::apply_status_menu_patch(menu_guard) {
            eprintln!("菜单图标初始化失败：{reason}");
        }
    }
    #[cfg(target_os = "macos")]
    let icon_bytes: &[u8] = include_bytes!("../icons/status-template.png");
    #[cfg(not(target_os = "macos"))]
    let icon_bytes: &[u8] = include_bytes!("../icons/status-color.png");
    let icon = Image::from_bytes(icon_bytes)?;
    let mut builder = TrayIconBuilder::with_id("status")
        .icon(icon)
        .tooltip("LexHalo")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "input" => show_input(app),
            "selection" => {
                let _ = app.emit_to("main", "selection-hotkey", ());
            }
            "screenshot-translate" => emit_capture(app, "translate"),
            "screenshot-ocr" => emit_capture(app, "ocr"),
            "clipboard-translate" => emit_tray_action(app, "clipboard-translate"),
            "silent-screenshot-ocr" => emit_tray_action(app, "silent-screenshot-ocr"),
            "file-ocr" => emit_tray_action(app, "file-ocr"),
            "clipboard-ocr" => emit_tray_action(app, "clipboard-ocr"),
            "show-ocr-window" => emit_tray_action(app, "show-ocr-window"),
            "settings" => {
                let _ = crate::capture::host::open_desktop_settings(app.clone());
            }
            "check-update" => {
                if let Some(update_state) =
                    app.try_state::<std::sync::Arc<crate::desktop::UpdateState>>()
                {
                    update_state.request_auto_check();
                }
                let _ = crate::capture::host::open_desktop_settings_screen(
                    app.clone(),
                    Some("settings-about".to_owned()),
                );
                let _ = app.emit_to(
                    "settings",
                    "desktop-navigate-settings",
                    serde_json::json!({ "screen": "settings-about" }),
                );
                let _ = app.emit(
                    "desktop-navigate-settings",
                    serde_json::json!({ "screen": "settings-about" }),
                );
                let _ = app.emit_to(
                    "settings",
                    "open-settings-tab",
                    serde_json::json!({ "tab": "about", "autoCheck": true }),
                );
            }
            "quit" => app.exit(0),
            _ => {}
        });
    #[cfg(target_os = "macos")]
    {
        builder = builder.icon_as_template(true);
    }
    let tray = builder.build(app)?;
    app.manage(tray);
    app.manage(StatusMenuUpdateItem(check_update));
    app.manage(StatusMenuShortcuts {
        input,
        selection,
        translate,
        ocr,
        clipboard_translate,
        file_ocr,
        clipboard_ocr,
        silent_screenshot_ocr: silent_ocr,
        show_ocr_window: ocr_window,
    });
    Ok(())
}

pub fn set_update_available(app: &AppHandle, version: Option<&str>) {
    let Some(item) = app.try_state::<StatusMenuUpdateItem>() else {
        return;
    };
    let text = match version.map(str::trim).filter(|v| !v.is_empty()) {
        Some(ver) => format!("发现新版本 v{ver}（立即更新）"),
        None => "检查更新".to_string(),
    };
    let _ = item.0.set_text(text);
}

pub fn sync_shortcuts(app: &AppHandle, specs: &BoundShortcutSpecs) {
    let Some(items) = app.try_state::<StatusMenuShortcuts>() else {
        return;
    };
    let _ = items.input.set_accelerator(menu_accelerator(&specs.summon));
    let _ = items
        .selection
        .set_accelerator(menu_accelerator(&specs.selection));
    let _ = items
        .translate
        .set_accelerator(menu_accelerator(&specs.translate));
    let _ = items.ocr.set_accelerator(menu_accelerator(&specs.ocr));
    let _ = items
        .clipboard_translate
        .set_accelerator(menu_accelerator(&specs.clipboard_translate));
    let _ = items
        .file_ocr
        .set_accelerator(menu_accelerator(&specs.file_ocr));
    let _ = items
        .clipboard_ocr
        .set_accelerator(menu_accelerator(&specs.clipboard_ocr));
    let _ = items
        .silent_screenshot_ocr
        .set_accelerator(menu_accelerator(&specs.silent_screenshot_ocr));
    let _ = items
        .show_ocr_window
        .set_accelerator(menu_accelerator(&specs.show_ocr_window));
}

fn current_specs(app: &tauri::App) -> BoundShortcutSpecs {
    app.try_state::<std::sync::Arc<crate::capture::CaptureState>>()
        .and_then(|state| state.last_bound.lock().ok().map(|guard| guard.clone()))
        .unwrap_or_else(default_shortcut_specs)
}

fn icon_item(
    app: &tauri::App,
    id: &str,
    text: &str,
    png: &[u8],
    spec: &str,
) -> tauri::Result<IconMenuItem<tauri::Wry>> {
    IconMenuItem::with_id(
        app,
        id,
        text,
        true,
        Some(Image::from_bytes(png)?),
        menu_accelerator(spec),
    )
}

fn menu_accelerator(spec: &str) -> Option<String> {
    let spec = spec.trim();
    if spec.is_empty() {
        return None;
    }
    let parts: Vec<String> = spec
        .split('+')
        .map(|part| match part.trim() {
            "" => String::new(),
            "Meta" | "Super" => "Cmd".to_string(),
            other => other.to_string(),
        })
        .filter(|part| !part.is_empty())
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("+"))
    }
}

fn show_input(app: &AppHandle) {
    crate::capture::host::show_main_key(app);
}

fn emit_capture(app: &AppHandle, intent: &str) {
    let _ = app.emit_to(
        "main",
        "capture-hotkey",
        serde_json::json!({ "intent": intent }),
    );
}

fn emit_tray_action(app: &AppHandle, action: &str) {
    let _ = app.emit_to(
        "main",
        "tray-action",
        serde_json::json!({ "action": action, "type": action }),
    );
}
