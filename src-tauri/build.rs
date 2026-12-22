use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-env-changed=LEXHALO_WINDOWS_TEST_RESOURCES");
    println!("cargo:rerun-if-env-changed=LEXHALO_UPDATE_MANIFEST_URL");
    println!("cargo:rerun-if-env-changed=LEXHALO_UPDATE_PUBLIC_KEY");
    println!("cargo:rerun-if-env-changed=LEXHALO_UPDATE_RELEASE_URL");
    let version = app_version();
    println!("cargo:rustc-env=LEXHALO_VERSION={version}");
    println!("cargo:rustc-check-cfg=cfg(has_reading_module)");
    println!("cargo:rustc-check-cfg=cfg(has_media_module)");

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("manifest dir"));

    compile_swift_helper(
        "ocr-helper",
        "native/ocr-helper.swift",
        &["AppKit", "Vision"],
    );
    compile_swift_helper(
        "reading-helper",
        "native/reading-helper.swift",
        &["AVFoundation", "NaturalLanguage", "Foundation"],
    );
    compile_swift_helper(
        "media-helper",
        "native/media-helper.swift",
        &["AppKit", "CoreGraphics", "Vision", "Foundation"],
    );

    if manifest_dir.join("src/reading.rs").exists() {
        println!("cargo:rustc-cfg=has_reading_module");
    }
    if manifest_dir.join("src/media.rs").exists() {
        println!("cargo:rustc-cfg=has_media_module");
    }

    #[cfg(feature = "desktop")]
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "engine",
            "list_monitors",
            "capture_monitor",
            "cancel_capture",
            "overlay_frame",
            "list_overlay_windows",
            "overlay_ready",
            "overlay_ok",
            "overlay_cancel",
            "recognize_image",
            "recognize_image_layout",
            "open_pinned_image",
            "get_pinned_image",
            "close_pinned_image",
            "prepare_import_ocr_task",
            "capture_screen_region",
            "cancel_single_ocr",
            "request_screen_capture_access",
            "request_accessibility_access",
            "open_privacy_settings",
            "query_desktop_permissions",
            "update_desktop_shortcuts",
            "set_shortcut_recording",
            "read_selected_text",
            "is_foreground_fullscreen",
            "place_float_at_cursor",
            "fit_float_height",
            "copy_png_image",
            "list_ocr_languages",
            "open_desktop_settings",
            "close_desktop_settings",
            "load_desktop_settings",
            "save_desktop_settings",
            "start_translate",
            "cancel_translate",
            "translate_image_paragraphs",
            "test_provider",
            "discover_models",
            "export_content",
            "import_content",
            "export_backup_archive",
            "inspect_backup_archive",
            "apply_backup_archive",
            "test_webdav",
            "sync_webdav",
            "inspect_webdav",
            "get_translation_cache_status",
            "set_translation_cache",
            "clear_translation_cache",
            "get_external_api_status",
            "set_external_api",
            "rotate_external_api_token",
            "get_mcp_status",
            "set_mcp_config",
            "get_browser_connection_status",
            "set_browser_connection",
            "export_vocab_anki",
            "export_vocab_eudic",
            "save_desktop_text_file",
            "diagnose_network",
            "test_ocr_provider",
            "set_login_item",
            "query_login_item",
            "load_history_records",
            "save_history_records",
            "speech_voices",
            "speak_text",
            "stop_speech",
            "speech_status",
            "detect_language",
            "lookup_dictionary",
            "open_reading_link",
            "normalize_import_image",
            "pick_import_images",
            "read_clipboard_image",
            "read_clipboard_text",
            "write_clipboard_text",
            "recognize_qr",
            "get_app_update_status",
            "check_app_update",
            "cancel_app_update",
            "open_app_update_release",
            "download_and_install_app_update",
        ]),
    ))
    .expect("failed to generate the Tauri application manifest");

    // Windows 桌面库测试使用同一份应用资源与 Common Controls v6 清单。
    #[cfg(feature = "desktop")]
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && env::var("LEXHALO_WINDOWS_TEST_RESOURCES").as_deref() == Ok("1")
    {
        let resource = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR")).join("resource.lib");
        println!("cargo:rustc-link-arg={}", resource.display());
    }
}

fn compile_swift_helper(helper_name: &str, relative_src: &str, frameworks: &[&str]) {
    if env::var("CARGO_FEATURE_DESKTOP").is_err() {
        return;
    }
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "macos" {
        return;
    }
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("manifest dir"));
    let src = manifest_dir.join(relative_src);
    assert!(
        src.is_file(),
        "required native helper source missing: {relative_src}"
    );
    println!("cargo:rerun-if-changed={}", src.display());
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let dest = out_dir.join(helper_name);

    let module_cache_dir = PathBuf::from("/tmp/clang-module-cache");
    let _ = fs::create_dir_all(&module_cache_dir);

    let mut cmd = Command::new("swiftc");
    cmd.args(["-module-cache-path", "/tmp/clang-module-cache", "-O"]);
    for fw in frameworks {
        cmd.args(["-framework", fw]);
    }
    cmd.args([
        "-o",
        dest.to_str().expect("utf8 dest"),
        src.to_str().expect("utf8 src"),
    ]);

    let status = cmd.status().expect("swiftc 不可用");
    if !status.success() {
        panic!("swiftc failed for {helper_name}: {status}");
    }
    println!(
        "cargo:rustc-env={}={}",
        helper_name.replace('-', "_").to_uppercase(),
        dest.display()
    );

    if let Ok(profile) = env::var("PROFILE") {
        let mut bin_dir = manifest_dir.join("target").join(&profile);
        if let Ok(td) = env::var("CARGO_TARGET_DIR") {
            bin_dir = PathBuf::from(td).join(profile);
        }
        fs::create_dir_all(&bin_dir).expect("create native helper output directory");
        fs::copy(&dest, bin_dir.join(helper_name)).expect("stage native helper beside application");
    }

    let target = env::var("TARGET").unwrap_or_else(|_| "aarch64-apple-darwin".into());
    let sidecar_dir = manifest_dir.join("binaries");
    fs::create_dir_all(&sidecar_dir).expect("create native helper sidecar directory");
    let sidecar = sidecar_dir.join(format!("{helper_name}-{target}"));
    fs::copy(&dest, &sidecar)
        .unwrap_or_else(|e| panic!("stage {helper_name} sidecar for Tauri externalBin: {e}"));
}

fn app_version() -> String {
    let manifest_dir = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("manifest dir"));
    let package_path = manifest_dir.join("../package.json");
    println!("cargo:rerun-if-changed={}", package_path.display());

    let text = fs::read_to_string(&package_path).unwrap_or_else(|error| {
        panic!("cannot read {}: {error}", package_path.display());
    });
    let package: serde_json::Value = serde_json::from_str(&text).unwrap_or_else(|error| {
        panic!("cannot parse {}: {error}", package_path.display());
    });
    package
        .get("version")
        .and_then(serde_json::Value::as_str)
        .filter(|version| !version.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            panic!(
                "{} must contain a non-empty string version",
                package_path.display()
            )
        })
}
