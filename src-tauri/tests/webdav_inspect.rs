use lexhalo_core::backup::webdav::{
    check_upload_etag, compare_backup, is_mkcol_ok_status, resolve_dav_target,
    resolve_inspect_message, resolve_put_status, resolve_test_probe_status, strong_etag,
    write_file_conditional, WebDavConfig, WebDavConflict, NO_ETAG_CAPABILITY_MESSAGE,
};
use lexhalo_core::backup::{export_archive, sha256_hex, ExportPayload, Includes, Summary};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

fn temp_zip_path(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("lexhalo-webdav-test-{label}-{nanos}"));
    let _ = fs::create_dir_all(&dir);
    dir.join("lexhalo-backup.zip")
}

fn sample_settings_base() -> Value {
    json!({
        "version": 2,
        "providers": [{
            "id": "openai-1",
            "type": "openai",
            "name": "OpenAI",
            "apiKey": "sk-secret"
        }],
        "experts": [{ "id": "exp-1", "name": "通用", "version": 1 }],
        "glossaries": [{ "id": "glo-1", "name": "产品" }],
        "scenePrefs": { "inputInstanceIds": null },
        "ocrConfigs": []
    })
}

#[test]
fn test_conflict_none_when_identical() {
    let settings = sample_settings_base();
    let zip_path = temp_zip_path("none");

    let payload = ExportPayload {
        app_version: "0.1.0".into(),
        schema_version: 2,
        created_at: "2026-10-28T10:00:00.000Z".into(),
        settings: settings.clone(),
        history: None,
        includes: Includes {
            history: false,
            ..Includes::default()
        },
    };
    let manifest = export_archive(&zip_path, payload).expect("export archive");

    let local_summary = Summary {
        providers_count: 1,
        experts_count: 1,
        glossaries_count: 1,
        history_count: 0,
        favorites_count: 0,
    };

    let conflict = compare_backup(
        &manifest,
        &settings,
        &local_summary,
        &settings,
        None,
        None,
        None,
    );

    assert_eq!(
        conflict,
        WebDavConflict::None,
        "identical remote and local must result in conflict: none"
    );

    let _ = fs::remove_file(zip_path);
}

#[test]
fn test_conflict_both_changed_when_both_sides_have_unique_items() {
    let remote_settings = json!({
        "version": 2,
        "providers": [{ "id": "remote-p1", "type": "openai", "name": "Remote Provider" }],
        "experts": [{ "id": "remote-e1", "name": "Remote Expert" }],
        "glossaries": []
    });

    let local_settings = json!({
        "version": 2,
        "providers": [{ "id": "local-p2", "type": "anthropic", "name": "Local Provider" }],
        "experts": [{ "id": "local-e2", "name": "Local Expert" }],
        "glossaries": []
    });

    let zip_path = temp_zip_path("both-changed");
    let payload = ExportPayload {
        app_version: "0.1.0".into(),
        schema_version: 2,
        created_at: "2026-10-28T09:00:00.000Z".into(),
        settings: remote_settings.clone(),
        history: None,
        includes: Includes::default(),
    };
    let manifest = export_archive(&zip_path, payload).expect("export");

    let local_summary = Summary {
        providers_count: 1,
        experts_count: 1,
        glossaries_count: 0,
        history_count: 0,
        favorites_count: 0,
    };

    // Both local and remote have distinct items
    let conflict = compare_backup(
        &manifest,
        &remote_settings,
        &local_summary,
        &local_settings,
        Some(SystemTime::now()),
        None,
        None,
    );

    assert_eq!(
        conflict,
        WebDavConflict::BothChanged,
        "different items on both sides must result in conflict: both-changed"
    );

    let _ = fs::remove_file(zip_path);
}

#[test]
fn test_conflict_incompatible_on_future_schema() {
    let settings = sample_settings_base();
    let zip_path = temp_zip_path("incompatible");

    let payload = ExportPayload {
        app_version: "0.1.0".into(),
        schema_version: 2,
        created_at: "2026-10-28T10:00:00.000Z".into(),
        settings: settings.clone(),
        history: None,
        includes: Includes::default(),
    };
    let mut manifest = export_archive(&zip_path, payload.clone()).expect("export");

    // Simulate future schema version from newer app
    manifest.schema_version = 99;

    let local_summary = Summary {
        providers_count: 1,
        experts_count: 1,
        glossaries_count: 1,
        history_count: 0,
        favorites_count: 0,
    };

    let conflict = compare_backup(
        &manifest,
        &settings,
        &local_summary,
        &settings,
        None,
        None,
        None,
    );

    assert_eq!(
        conflict,
        WebDavConflict::Incompatible,
        "schema > MAX_SCHEMA_VERSION must be marked incompatible"
    );

    // Also test future manifest version
    manifest.schema_version = 2;
    manifest.manifest_version = 99;
    let conflict_manifest = compare_backup(
        &manifest,
        &settings,
        &local_summary,
        &settings,
        None,
        None,
        None,
    );
    assert_eq!(
        conflict_manifest,
        WebDavConflict::Incompatible,
        "manifest_version > MANIFEST_VERSION must be marked incompatible"
    );

    let _ = fs::remove_file(zip_path);
}

#[test]
fn test_conflict_remote_only_when_local_is_blank() {
    let remote_settings = sample_settings_base();
    let zip_path = temp_zip_path("remote-only");

    let payload = ExportPayload {
        app_version: "0.1.0".into(),
        schema_version: 2,
        created_at: "2026-10-28T10:00:00.000Z".into(),
        settings: remote_settings.clone(),
        history: None,
        includes: Includes::default(),
    };
    let manifest = export_archive(&zip_path, payload).expect("export");

    let local_blank_summary = Summary {
        providers_count: 0,
        experts_count: 0,
        glossaries_count: 0,
        history_count: 0,
        favorites_count: 0,
    };
    let local_blank_settings = json!({
        "providers": [],
        "experts": [],
        "glossaries": []
    });

    let conflict = compare_backup(
        &manifest,
        &remote_settings,
        &local_blank_summary,
        &local_blank_settings,
        None,
        None,
        None,
    );

    assert_eq!(
        conflict,
        WebDavConflict::RemoteOnly,
        "when local has no entities and remote has items, conflict must be remote-only"
    );

    let _ = fs::remove_file(zip_path);
}

#[test]
fn test_conflict_when_history_content_differs_with_same_count() {
    let settings = sample_settings_base();
    let zip_path = temp_zip_path("history-diff");

    let remote_history = json!({
        "version": 1,
        "items": [{
            "id": "h-1",
            "sourceText": "hello",
            "targetText": "你好",
            "timestamp": 1000
        }]
    });

    let local_history = json!({
        "version": 1,
        "items": [{
            "id": "h-1",
            "sourceText": "hello",
            "targetText": "世界",
            "timestamp": 1000
        }]
    });

    let payload = ExportPayload {
        app_version: "0.1.0".into(),
        schema_version: 2,
        created_at: "2026-10-28T10:00:00.000Z".into(),
        settings: settings.clone(),
        history: Some(remote_history.clone()),
        includes: Includes {
            history: true,
            ..Includes::default()
        },
    };
    let manifest = export_archive(&zip_path, payload).expect("export archive");

    let local_summary = Summary {
        providers_count: 1,
        experts_count: 1,
        glossaries_count: 1,
        history_count: 1,
        favorites_count: 0,
    };

    let conflict = compare_backup(
        &manifest,
        &settings,
        &local_summary,
        &settings,
        None,
        Some(&remote_history),
        Some(&local_history),
    );

    assert_eq!(
        conflict,
        WebDavConflict::BothChanged,
        "when history item count is same but content differs, conflict must be both-changed"
    );

    let _ = fs::remove_file(zip_path);
}

#[test]
fn test_conditional_write_etag_mismatch_rejects_overwrite() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("lexhalo-webdav-etag-test-{nanos}"));
    let _ = fs::create_dir_all(&dir);
    let target = dir.join("backup.zip");

    // Write original file
    let v1 = b"backup content version 1";
    fs::write(&target, v1).expect("write v1");
    let etag_v1 = format!("\"{}\"", sha256_hex(v1));

    // Simulate concurrent modification on remote
    let v2 = b"backup content version 2 modified concurrently";
    fs::write(&target, v2).expect("write v2");

    // Attempt conditional upload with old etag_v1
    let v3 = b"local content version 3 trying to overwrite";
    let res = write_file_conditional(&target, v3, Some(&etag_v1)).expect("call conditional write");

    assert!(!res.ok, "must reject upload when etag mismatches");
    assert!(
        res.message.contains("请重新预览"),
        "error message must prompt user to re-preview: {}",
        res.message
    );
    // Verify file content was not overwritten
    let current_content = fs::read(&target).expect("read file");
    assert_eq!(
        current_content, v2,
        "existing remote content must remain unchanged"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_conditional_write_etag_match_succeeds() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("lexhalo-webdav-match-test-{nanos}"));
    let _ = fs::create_dir_all(&dir);
    let target = dir.join("backup.zip");

    let v1 = b"backup content version 1";
    fs::write(&target, v1).expect("write v1");
    let etag_v1 = format!("\"{}\"", sha256_hex(v1));

    let v2 = b"backup content version 2 updated";
    let res = write_file_conditional(&target, v2, Some(&etag_v1)).expect("call conditional write");

    assert!(res.ok, "must succeed when etag matches");
    let current_content = fs::read(&target).expect("read file");
    assert_eq!(current_content, v2, "file content must be updated to v2");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_conditional_create_new_rejects_when_file_already_exists() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("lexhalo-webdav-create-test-{nanos}"));
    let _ = fs::create_dir_all(&dir);
    let target = dir.join("backup.zip");

    // File already exists
    let existing = b"remote existing backup";
    fs::write(&target, existing).expect("write existing");

    // First creation attempt (expected_etag is None)
    let fresh = b"trying to create fresh backup";
    let res = write_file_conditional(&target, fresh, None).expect("call conditional create");

    assert!(
        !res.ok,
        "must reject initial create when file already exists"
    );
    assert!(
        res.message.contains("请重新预览"),
        "error message must prompt user to re-preview: {}",
        res.message
    );
    let current = fs::read(&target).expect("read target");
    assert_eq!(
        current, existing,
        "existing content must be preserved untouched"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_conditional_create_new_succeeds_when_file_not_exists() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("lexhalo-webdav-create-ok-{nanos}"));
    let target = dir.join("nested").join("backup.zip");

    let fresh = b"first brand new backup";
    let res = write_file_conditional(&target, fresh, None).expect("call conditional create");

    assert!(res.ok, "must succeed creating brand new file");
    let current = fs::read(&target).expect("read target");
    assert_eq!(current, fresh, "new file content must match");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_conditional_write_rejects_when_expected_etag_but_file_missing() {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("lexhalo-webdav-missing-test-{nanos}"));
    let target = dir.join("backup.zip");

    let res = write_file_conditional(&target, b"content", Some("expected-sha256"))
        .expect("call conditional write");

    assert!(
        !res.ok,
        "must reject update when target file does not exist"
    );
    assert!(res.message.contains("请重新预览"));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_inspect_message_without_etag_shows_capability_limit() {
    for conflict in [
        WebDavConflict::None,
        WebDavConflict::RemoteOnly,
        WebDavConflict::LocalNewer,
        WebDavConflict::RemoteNewer,
        WebDavConflict::BothChanged,
        WebDavConflict::Incompatible,
    ] {
        let msg = resolve_inspect_message(false, conflict);
        assert_eq!(
            msg, NO_ETAG_CAPABILITY_MESSAGE,
            "when conditional_write is false, inspect message must show capability limit"
        );
        assert!(
            !msg.contains("请重新预览"),
            "must not prompt to re-preview: {msg}"
        );
    }

    assert_eq!(
        resolve_inspect_message(true, WebDavConflict::None),
        "云端备份与本地配置一致"
    );
    assert_eq!(
        resolve_inspect_message(true, WebDavConflict::LocalNewer),
        "本地配置较新"
    );
}

#[test]
fn test_check_upload_etag_rejects_missing_etag_with_capability_limit() {
    let cases = [
        (None, Some(r#""expected-1""#)),
        (Some(r#""remote-1""#), None),
        (None, None),
        (Some("   "), Some(r#""expected-1""#)),
        (Some(r#""remote-1""#), Some("   ")),
    ];

    for (remote, expected) in cases {
        let res = check_upload_etag(remote, expected);
        assert!(res.is_err(), "must reject when etag is missing");
        let status = res.unwrap_err();
        assert!(!status.ok);
        assert_eq!(
            status.message, NO_ETAG_CAPABILITY_MESSAGE,
            "must return capability limit error message when etag is missing"
        );
        assert!(
            !status.message.contains("请重新预览"),
            "must never prompt re-preview when etag is missing: {}",
            status.message
        );
    }
}

#[test]
fn test_check_upload_etag_mismatch_prompts_repreview() {
    let res = check_upload_etag(Some(r#""etag-remote""#), Some(r#""etag-expected""#));
    assert!(res.is_err());
    let status = res.unwrap_err();
    assert!(!status.ok);
    assert!(
        status.message.contains("请重新预览"),
        "mismatched etag must prompt re-preview: {}",
        status.message
    );
}

#[test]
fn test_check_upload_etag_match_succeeds() {
    let res = check_upload_etag(Some(" \"etag-same\"\t"), Some(r#""etag-same""#));
    assert!(res.is_ok());
    assert_eq!(res.unwrap(), r#""etag-same""#);
}

#[test]
fn test_check_upload_etag_rejects_non_strong_validators() {
    for invalid in [
        r#"W/"v1""#,
        r#"w/"v1""#,
        "unquoted",
        "*",
        "\"v1",
        "v1\"",
        "\"v 1\"",
        "\"v\t1\"",
        "\"v\n1\"",
        r#""v"1""#,
        r#""v1", "v2""#,
    ] {
        for (remote, expected) in [
            (Some(invalid), Some(invalid)),
            (Some(invalid), Some(r#""v1""#)),
            (Some(r#""v1""#), Some(invalid)),
        ] {
            let status = check_upload_etag(remote, expected)
                .expect_err("weak or malformed validators must not permit overwrite");
            assert!(!status.ok);
            assert_eq!(status.message, NO_ETAG_CAPABILITY_MESSAGE);
        }
    }
}

#[test]
fn test_strong_etag_capability_accepts_only_valid_strong_tags() {
    for valid in [r#""v1""#, r#""""#, r#""!#$%&'()*+,-./:;<=>?@[\\]^_`{|}~""#] {
        assert_eq!(strong_etag(valid), Some(valid));
    }
    assert_eq!(strong_etag(" \"v1\"\t"), Some(r#""v1""#));
    for invalid in [
        "",
        " ",
        "\"",
        r#"W/"v1""#,
        r#"w/"v1""#,
        "v1",
        "*",
        "\n\"v1\"",
        "\"v1\"\r",
    ] {
        assert_eq!(strong_etag(invalid), None, "invalid: {invalid:?}");
    }
}

fn dav_config(url: &str, remote_path: &str) -> WebDavConfig {
    WebDavConfig {
        url: url.into(),
        username: "dav".into(),
        password: "secret".into(),
        remote_path: remote_path.into(),
        include_history: false,
    }
}

#[test]
fn test_resolve_dav_target_splits_base_target_dirs_and_file_url() {
    let target = resolve_dav_target(&dav_config("https://dav.example.com/dav", "/LexHalo/"))
        .expect("resolve standard webdav target");
    assert_eq!(target.base_dir_url.as_str(), "https://dav.example.com/dav/");
    assert_eq!(
        target.target_dir_url.as_str(),
        "https://dav.example.com/dav/LexHalo/"
    );
    assert_eq!(
        target
            .ensure_dir_urls
            .iter()
            .map(|u| u.as_str())
            .collect::<Vec<_>>(),
        vec!["https://dav.example.com/dav/LexHalo/"]
    );
    assert_eq!(
        target.file_url.as_str(),
        "https://dav.example.com/dav/LexHalo/lexhalo-backup.zip"
    );
}

#[test]
fn test_resolve_dav_target_builds_ordered_nested_mkcol_dirs() {
    let target = resolve_dav_target(&dav_config(
        "https://dav.example.com/dav/",
        "/backups/LexHalo/custom.zip",
    ))
    .expect("resolve nested target");
    assert_eq!(target.base_dir_url.as_str(), "https://dav.example.com/dav/");
    assert_eq!(
        target
            .ensure_dir_urls
            .iter()
            .map(|u| u.as_str())
            .collect::<Vec<_>>(),
        vec![
            "https://dav.example.com/dav/backups/",
            "https://dav.example.com/dav/backups/LexHalo/",
        ]
    );
    assert_eq!(
        target.target_dir_url.as_str(),
        "https://dav.example.com/dav/backups/LexHalo/"
    );
    assert_eq!(
        target.file_url.as_str(),
        "https://dav.example.com/dav/backups/LexHalo/custom.zip"
    );
}

#[test]
fn test_resolve_dav_target_deduplicates_only_exact_segment_suffix() {
    let dedup = resolve_dav_target(&dav_config(
        "https://dav.example.com/dav/LexHalo/",
        "/LexHalo/",
    ))
    .expect("resolve deduped target");
    assert_eq!(
        dedup.base_dir_url.as_str(),
        "https://dav.example.com/dav/LexHalo/"
    );
    assert_eq!(
        dedup.target_dir_url.as_str(),
        "https://dav.example.com/dav/LexHalo/"
    );
    assert!(dedup.ensure_dir_urls.is_empty());
    assert_eq!(
        dedup.file_url.as_str(),
        "https://dav.example.com/dav/LexHalo/lexhalo-backup.zip"
    );

    let similar = resolve_dav_target(&dav_config(
        "https://dav.example.com/dav/myLexHalo",
        "/LexHalo/",
    ))
    .expect("resolve similar suffix target");
    assert_eq!(
        similar.target_dir_url.as_str(),
        "https://dav.example.com/dav/myLexHalo/LexHalo/"
    );
    assert_eq!(
        similar.file_url.as_str(),
        "https://dav.example.com/dav/myLexHalo/LexHalo/lexhalo-backup.zip"
    );
}

#[test]
fn test_resolve_dav_target_handles_direct_zip_root_and_traversal() {
    let direct_zip = resolve_dav_target(&dav_config(
        "https://dav.example.com/dav/LexHalo/my.zip",
        "/ignored/",
    ))
    .expect("resolve direct zip url");
    assert_eq!(
        direct_zip.target_dir_url.as_str(),
        "https://dav.example.com/dav/LexHalo/"
    );
    assert_eq!(
        direct_zip.file_url.as_str(),
        "https://dav.example.com/dav/LexHalo/my.zip"
    );

    let root = resolve_dav_target(&dav_config("https://dav.example.com", ""))
        .expect("resolve root webdav url");
    assert_eq!(root.base_dir_url.as_str(), "https://dav.example.com/");
    assert_eq!(root.target_dir_url.as_str(), "https://dav.example.com/");
    assert_eq!(
        root.file_url.as_str(),
        "https://dav.example.com/lexhalo-backup.zip"
    );

    let traversal = resolve_dav_target(&dav_config("https://dav.example.com/dav", "/../etc/"));
    assert!(traversal.is_err(), "parent traversal must be rejected");
}

#[test]
fn test_resolve_test_probe_status_handles_missing_remote_subdir_fallback() {
    let existing = resolve_test_probe_status(207, None);
    assert!(existing.ok);
    assert_eq!(existing.message, "WebDAV 连接成功");

    let missing_subdir_ok = resolve_test_probe_status(404, Some(207));
    assert!(missing_subdir_ok.ok);
    assert!(missing_subdir_ok.message.contains("首次上传时会自动创建"));

    let missing_subdir_unauth = resolve_test_probe_status(404, Some(401));
    assert!(!missing_subdir_unauth.ok);
    assert_eq!(missing_subdir_unauth.message, "账号或密码不正确");

    let missing_base = resolve_test_probe_status(404, Some(404));
    assert!(!missing_base.ok);
    assert_eq!(missing_base.message, "服务器返回 404");

    let no_fallback = resolve_test_probe_status(404, None);
    assert!(!no_fallback.ok);
    assert_eq!(no_fallback.message, "服务器返回 404");

    let unauth = resolve_test_probe_status(401, None);
    assert!(!unauth.ok);
    assert_eq!(unauth.message, "账号或密码不正确");
}

#[test]
fn test_mkcol_and_put_status_mapping() {
    for ok_code in [200, 201, 204, 301, 302, 405] {
        assert!(is_mkcol_ok_status(ok_code), "code {ok_code} should pass");
    }
    assert!(!is_mkcol_ok_status(401));
    assert!(!is_mkcol_ok_status(403));
    assert!(!is_mkcol_ok_status(409));

    assert!(resolve_put_status(201).ok);
    assert!(resolve_put_status(204).ok);
    assert_eq!(resolve_put_status(401).message, "账号或密码不正确");
    assert!(resolve_put_status(412).message.contains("请重新预览"));
    assert!(resolve_put_status(423).message.contains("请重新预览"));
    assert!(resolve_put_status(409).message.contains("远端目录不存在"));
    assert_eq!(resolve_put_status(500).message, "上传被拒绝（500）");
}
