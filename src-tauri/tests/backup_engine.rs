use lexhalo_core::backup::{
    self, export_archive, inspect_archive, restore_archive, restore_archive_inner, ExportPayload,
    Includes, RestorePaths,
};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("lexhalo-backup-{label}-{nanos}"));
    fs::create_dir_all(&dir).expect("temp dir");
    dir
}

fn sample_settings() -> Value {
    json!({
        "version": 2,
        "providers": [{
            "id": "openai-1",
            "type": "openai",
            "name": "OpenAI",
            "apiKey": "sk-secret"
        }],
        "experts": [{ "id": "exp-1", "name": "通用" }],
        "glossaries": [{ "id": "glo-1", "name": "产品" }],
        "scenePrefs": { "inputInstanceIds": null },
        "browserPrefs": { "selectionIcon": true, "contextMenu": true, "theme": "system", "behavior": { "floatTop": 160, "floatHiddenSites": [] } },
        "network": { "proxyMode": "custom", "proxyPassword": "proxy-secret" },
        "cloudTts": { "apiKey": "tts-secret", "region": "eastasia" },
        "webdav": { "password": "dav-test-password" },
        "externalApi": { "token": "loopback-test-token" },
        "ocrConfigs": [{
            "id": "ocr-1",
            "type": "tencent-cloud",
            "secretId": "AKIDsecret",
            "secretKey": "secret"
        }]
    })
}

fn payload(settings: Value, history: Option<Value>, include_history: bool) -> ExportPayload {
    ExportPayload {
        app_version: "0.1.0".into(),
        schema_version: 2,
        created_at: "2026-10-28T03:00:00.000Z".into(),
        settings,
        history,
        includes: Includes {
            history: include_history,
            ..Includes::default()
        },
    }
}

#[test]
fn export_keeps_service_credentials_and_strips_images() {
    let dir = temp_dir("roundtrip");
    let zip_path = dir.join("backup.zip");
    let settings = sample_settings();
    let history = json!({
        "items": [
            { "id": "h1", "isStarred": true, "sourceText": "hello", "apiKey": "should-not-travel", "imageDataUrl": "data:image/png;base64,xx" },
            { "id": "h2", "isStarred": false, "sourceText": "world" }
        ]
    });

    let manifest = export_archive(&zip_path, payload(settings, Some(history), true)).unwrap();
    assert_eq!(manifest.summary.providers_count, 1);
    assert_eq!(manifest.summary.favorites_count, 1);

    let report = inspect_archive(&zip_path).unwrap();
    assert_eq!(report.settings["providers"][0]["apiKey"], "sk-secret");
    assert_eq!(report.settings["ocrConfigs"][0]["secretId"], "AKIDsecret");
    assert_eq!(report.settings["ocrConfigs"][0]["secretKey"], "secret");
    assert_eq!(report.settings["cloudTts"]["apiKey"], "tts-secret");
    assert!(report.settings["network"].get("proxyPassword").is_none());
    assert!(report.history.as_ref().unwrap()["items"][0]
        .get("imageDataUrl")
        .is_none());
    assert!(report.history.as_ref().unwrap()["items"][0]
        .get("apiKey")
        .is_none());

    let dest = RestorePaths {
        settings_path: dir.join("desktop-settings.json"),
        history_path: Some(dir.join("history-records.json")),
    };
    fs::write(&dest.settings_path, "{\"version\":2,\"providers\":[]}").unwrap();
    let restored = restore_archive(&zip_path, &dest).unwrap();
    assert!(restored.missing_credential_ids.is_empty());
    assert!(restored.restored_history);

    let written: Value = serde_json::from_slice(&fs::read(&dest.settings_path).unwrap()).unwrap();
    assert_eq!(written["providers"][0]["apiKey"], "sk-secret");
    assert_eq!(written["ocrConfigs"][0]["secretKey"], "secret");
    assert_eq!(written["webdav"]["password"], "dav-test-password");
    assert_eq!(written["externalApi"]["token"], "loopback-test-token");
    assert_eq!(written["browserPrefs"]["selectionIcon"], true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&dest.settings_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
    assert!(written["network"].get("proxyPassword").is_none());
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn archive_without_api_key_still_reports_missing() {
    let settings = json!({
        "version": 2,
        "providers": [{ "id": "openai-1", "type": "openai", "name": "OpenAI" }],
        "ocrConfigs": [{ "id": "ocr-1", "type": "baidu-ocr", "apiKey": "ak" }]
    });
    let ids = backup::missing_credential_ids(&settings);
    assert_eq!(ids, vec!["ocr-1".to_string(), "openai-1".to_string()]);
}

#[test]
fn rejects_path_traversal_entries() {
    let dir = temp_dir("evil");
    let zip_path = dir.join("evil.zip");
    write_malicious_zip(&zip_path, "../evil.json");
    let error = inspect_archive(&zip_path).unwrap_err();
    assert!(error.contains("穿越") || error.contains("拒绝"));
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn rejects_newer_schema() {
    let dir = temp_dir("future");
    let zip_path = dir.join("future.zip");
    let mut payload = payload(sample_settings(), None, false);
    payload.schema_version = 9;
    let error = export_archive(&zip_path, payload).unwrap_err();
    assert!(error.contains("schema"));
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn restore_rolls_back_when_post_write_check_fails() {
    let dir = temp_dir("rollback");
    let zip_path = dir.join("backup.zip");
    export_archive(&zip_path, payload(sample_settings(), None, false)).unwrap();

    let dest = RestorePaths {
        settings_path: dir.join("desktop-settings.json"),
        history_path: None,
    };
    fs::write(&dest.settings_path, b"{\"keep\":\"original\"}").unwrap();
    let error = restore_archive_inner(&zip_path, &dest, true).unwrap_err();
    assert!(error.contains("校验失败"));
    let kept = fs::read_to_string(&dest.settings_path).unwrap();
    assert!(kept.contains("original"));
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn rejects_unknown_or_absolute_entries() {
    let dir = temp_dir("absolute");
    let zip_path = dir.join("abs.zip");
    write_malicious_zip(&zip_path, "/tmp/settings.json");
    let error = inspect_archive(&zip_path).unwrap_err();
    assert!(error.contains("拒绝"));
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn restore_rejects_invalid_structure_without_writing_files() {
    let dir = temp_dir("invalid-struct");
    let original_settings = b"{\"keep\":\"original-settings-bytes\"}";
    let original_history = b"{\"keep\":\"original-history-bytes\"}";

    let invalid_cases: Vec<(&str, Value, Option<Value>, bool)> = vec![
        // (case_label, settings, history, include_history)
        ("missing-version", json!({"providers": []}), None, false),
        (
            "string-version",
            json!({"version": "2", "providers": []}),
            None,
            false,
        ),
        (
            "negative-version",
            json!({"version": -1, "providers": []}),
            None,
            false,
        ),
        (
            "float-version",
            json!({"version": 2.5, "providers": []}),
            None,
            false,
        ),
        (
            "zero-version",
            json!({"version": 0, "providers": []}),
            None,
            false,
        ),
        (
            "overflow-version",
            json!({"version": 99, "providers": []}),
            None,
            false,
        ),
        (
            "providers-not-array",
            json!({"version": 2, "providers": "invalid"}),
            None,
            false,
        ),
        (
            "ocr-configs-not-array",
            json!({"version": 2, "ocrConfigs": {}}),
            None,
            false,
        ),
        (
            "experts-not-array",
            json!({"version": 2, "experts": 123}),
            None,
            false,
        ),
        (
            "glossaries-not-array",
            json!({"version": 2, "glossaries": "none"}),
            None,
            false,
        ),
        (
            "cache-not-object",
            json!({"version": 2, "cache": true}),
            None,
            false,
        ),
        (
            "cache-enabled-not-bool",
            json!({"version": 2, "cache": {"enabled": "true", "maxEntries": 100, "ttlHours": 24}}),
            None,
            false,
        ),
        (
            "cache-max-entries-zero",
            json!({"version": 2, "cache": {"enabled": true, "maxEntries": 0, "ttlHours": 24}}),
            None,
            false,
        ),
        (
            "cache-max-entries-negative",
            json!({"version": 2, "cache": {"enabled": true, "maxEntries": -10, "ttlHours": 24}}),
            None,
            false,
        ),
        (
            "cache-max-entries-float",
            json!({"version": 2, "cache": {"enabled": true, "maxEntries": 1.5, "ttlHours": 24}}),
            None,
            false,
        ),
        (
            "cache-ttl-hours-zero",
            json!({"version": 2, "cache": {"enabled": true, "maxEntries": 100, "ttlHours": 0}}),
            None,
            false,
        ),
        (
            "cache-ttl-hours-float",
            json!({"version": 2, "cache": {"enabled": true, "maxEntries": 100, "ttlHours": 1.5}}),
            None,
            false,
        ),
        (
            "cache-ttl-hours-not-number",
            json!({"version": 2, "cache": {"enabled": true, "maxEntries": 100, "ttlHours": "24h"}}),
            None,
            false,
        ),
        // History structural failures
        (
            "history-not-object",
            sample_settings(),
            Some(json!(["item1"])),
            true,
        ),
        (
            "history-missing-items",
            sample_settings(),
            Some(json!({"version": 1})),
            true,
        ),
        (
            "history-items-not-array",
            sample_settings(),
            Some(json!({"items": "not-array"})),
            true,
        ),
        (
            "history-version-not-number",
            sample_settings(),
            Some(json!({"version": "v1", "items": []})),
            true,
        ),
        (
            "history-version-negative",
            sample_settings(),
            Some(json!({"version": -1, "items": []})),
            true,
        ),
        (
            "history-version-float",
            sample_settings(),
            Some(json!({"version": 1.5, "items": []})),
            true,
        ),
        (
            "history-version-zero",
            sample_settings(),
            Some(json!({"version": 0, "items": []})),
            true,
        ),
    ];

    for (label, settings, history, include_history) in invalid_cases {
        let zip_path = dir.join(format!("{label}.zip"));
        export_archive(&zip_path, payload(settings, history, include_history))
            .unwrap_or_else(|e| panic!("export failed for {label}: {e}"));

        // Test 1: Existing target files must remain untouched
        let dest = RestorePaths {
            settings_path: dir.join(format!("{label}-settings.json")),
            history_path: Some(dir.join(format!("{label}-history.json"))),
        };
        fs::write(&dest.settings_path, original_settings).unwrap();
        fs::write(dest.history_path.as_ref().unwrap(), original_history).unwrap();

        let err =
            restore_archive(&zip_path, &dest).expect_err(&format!("expected failure for {label}"));
        assert!(
            err.contains("格式错误") || err.contains("必须") || err.contains("缺少"),
            "unexpected error message for {label}: {err}"
        );

        assert_eq!(
            fs::read(&dest.settings_path).unwrap(),
            original_settings,
            "settings file was modified on failure for {label}"
        );
        assert_eq!(
            fs::read(dest.history_path.as_ref().unwrap()).unwrap(),
            original_history,
            "history file was modified on failure for {label}"
        );

        // Test 2: Non-existent target files must not be created
        let nonexistent_dest = RestorePaths {
            settings_path: dir.join(format!("{label}-nonexistent-settings.json")),
            history_path: Some(dir.join(format!("{label}-nonexistent-history.json"))),
        };
        let _ = restore_archive(&zip_path, &nonexistent_dest);
        assert!(
            !nonexistent_dest.settings_path.exists(),
            "nonexistent settings file was created on failure for {label}"
        );
        assert!(
            !nonexistent_dest.history_path.as_ref().unwrap().exists(),
            "nonexistent history file was created on failure for {label}"
        );
    }

    fs::remove_dir_all(&dir).ok();
}

#[test]
fn restore_success_preserves_cache_settings() {
    let dir = temp_dir("cache-preserve");
    let zip_path = dir.join("backup.zip");

    let mut settings = sample_settings();
    settings["cache"] = json!({
        "enabled": true,
        "maxEntries": 1200,
        "ttlHours": 72
    });
    settings["webdav"] = json!({
        "url": "https://dav.example.com",
        "username": "tester"
    });
    settings["externalApi"] = json!({
        "enabled": true,
        "port": 9000
    });
    settings["cloudTts"] = json!({
        "enabled": true,
        "region": "eastasia"
    });

    let history = json!({
        "version": 1,
        "items": [
            { "id": "rec-1", "isStarred": true, "sourceText": "hello world" }
        ]
    });

    export_archive(&zip_path, payload(settings, Some(history), true)).unwrap();

    let inspected = inspect_archive(&zip_path).unwrap();
    assert_eq!(inspected.settings["cache"]["enabled"], true);
    assert_eq!(inspected.settings["cache"]["maxEntries"], 1200);
    assert_eq!(inspected.settings["cache"]["ttlHours"], 72);

    let dest = RestorePaths {
        settings_path: dir.join("desktop-settings.json"),
        history_path: Some(dir.join("history-records.json")),
    };
    fs::write(
        &dest.settings_path,
        b"{\"version\":2,\"cache\":{\"enabled\":false,\"maxEntries\":500,\"ttlHours\":168}}",
    )
    .unwrap();

    let restored = restore_archive(&zip_path, &dest).unwrap();
    assert!(restored.restored_history);

    let restored_settings: Value =
        serde_json::from_slice(&fs::read(&dest.settings_path).unwrap()).unwrap();
    assert_eq!(restored_settings["cache"]["enabled"], true);
    assert_eq!(restored_settings["cache"]["maxEntries"], 1200);
    assert_eq!(restored_settings["cache"]["ttlHours"], 72);

    let restored_history: Value =
        serde_json::from_slice(&fs::read(dest.history_path.as_ref().unwrap()).unwrap()).unwrap();
    assert_eq!(restored_history["items"][0]["sourceText"], "hello world");

    fs::remove_dir_all(&dir).ok();
}

fn write_malicious_zip(path: &Path, name: &str) {
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;
    let file = fs::File::create(path).unwrap();
    let mut zip = ZipWriter::new(file);
    zip.start_file(name, SimpleFileOptions::default()).unwrap();
    zip.write_all(b"{}").unwrap();
    zip.finish().unwrap();
}
