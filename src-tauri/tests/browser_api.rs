#![cfg(feature = "desktop")]
#![recursion_limit = "256"]

use lexhalo_core::browser::connections::{
    is_browser_connection_enabled_at, set_browser_connection_enabled_at, AUTO_TRUST_CONNECTION_ID,
    TRUSTED_EXTENSION_ID, TRUSTED_EXTENSION_ORIGIN,
};
use lexhalo_core::browser::handle_browser_http;
use lexhalo_core::browser::ocr::set_test_browser_ocr_executor;
use lexhalo_core::browser::tasks::clear_browser_tasks_for_test;
use lexhalo_core::desktop_store::{
    load_settings_hydrated_from_path, rotate_revision_generation, set_test_settings_path,
    validate_and_apply_desktop_save_at_path, write_settings_with_new_revision, DesktopSettings,
};
use lexhalo_core::translate::set_test_segment_executor;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::io::AsyncReadExt;

static TEST_SEQ: AtomicUsize = AtomicUsize::new(1);
static SERIAL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct TestEnv {
    dir: PathBuf,
    settings_path: PathBuf,
}

impl TestEnv {
    fn new() -> Self {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "lexhalo-browser-test-{}-{nanos}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let settings_path = dir.join("settings.json");

        let mut initial = DesktopSettings {
            version: 2,
            providers: json!([
                {
                    "id": "prov-openai",
                    "name": "OpenAI 主力",
                    "type": "openai",
                    "enabled": true,
                    "apiKey": "sk-live-secret-123456",
                    "baseUrl": "https://api.openai.com/v1",
                    "model": "gpt-4o-mini"
                },
                {
                    "id": "prov-deepl",
                    "name": "DeepL 备选",
                    "type": "deepl",
                    "enabled": true,
                    "authKey": "deepl-secret-auth-key"
                }
            ]),
            experts: json!([
                {
                    "id": "exp-tech",
                    "name": "技术文档专家",
                    "prompt": "保持术语准确",
                    "enabled": true
                }
            ]),
            glossaries: json!([
                {
                    "id": "glo-core",
                    "name": "核心术语表",
                    "entries": [
                        { "source": "LexHalo", "target": "LexHalo" }
                    ],
                    "enabled": true
                }
            ]),
            translate_prefs: json!({
                "sourceLang": "en",
                "primaryTargetLang": "zh-CN",
                "secondaryTargetLang": "en",
                "defaultProviderIds": ["prov-openai"]
            }),
            scene_prefs: json!({
                "inputExpertId": "exp-tech",
                "inputGlossaryIds": ["glo-core"],
                "inputInstanceIds": ["prov-openai"]
            }),
            ..DesktopSettings::default()
        };
        write_settings_with_new_revision(&settings_path, &mut initial).unwrap();
        set_test_settings_path(Some(settings_path.clone()));
        clear_browser_tasks_for_test();
        set_test_segment_executor(Some(Arc::new(
            |_provider_type: &str,
             _config: &Value,
             text: &str,
             _source_lang: &str,
             target_lang: &str,
             _cancel: &Arc<AtomicBool>| { Ok(format!("[译:{target_lang}] {text}")) },
        )));

        Self { dir, settings_path }
    }

    fn path(&self) -> &Path {
        &self.settings_path
    }
}

impl Drop for TestEnv {
    fn drop(&mut self) {
        set_test_segment_executor(None);
        set_test_browser_ocr_executor(None);
        clear_browser_tasks_for_test();
        set_test_settings_path(None);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn call_browser_http(
    method: &str,
    path: &str,
    headers: Vec<(&str, &str)>,
    body: &str,
) -> (u16, HashMap<String, String>, Value, String) {
    let mut header_map = HashMap::new();
    header_map.insert("host".to_string(), "127.0.0.1:60830".to_string());
    for (k, v) in headers {
        header_map.insert(k.to_ascii_lowercase(), v.to_string());
    }

    let (mut client, mut server) = tokio::io::duplex(256 * 1024);
    let method_owned = method.to_string();
    let path_owned = path.to_string();
    let body_owned = body.to_string();

    let handle = tokio::spawn(async move {
        handle_browser_http(
            None,
            &method_owned,
            &path_owned,
            &header_map,
            &body_owned,
            &mut server,
        )
        .await
    });

    let mut raw_bytes = Vec::new();
    client.read_to_end(&mut raw_bytes).await.unwrap();
    handle.await.unwrap().unwrap();

    let raw = String::from_utf8_lossy(&raw_bytes).into_owned();
    let (head, resp_body) = raw.split_once("\r\n\r\n").unwrap_or((&raw, ""));
    let mut lines = head.lines();
    let status_line = lines.next().unwrap_or("HTTP/1.1 500 Error");
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(500);
    let mut resp_headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            resp_headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let json_val = if resp_body.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str(resp_body).unwrap_or(Value::Null)
    };
    (status, resp_headers, json_val, resp_body.to_string())
}

const UNTRUSTED_EXT_ID: &str = "ponmlkjihgfedcbaponmlkjihgfedcba";
const UNTRUSTED_EXT_ORIGIN: &str = "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba";

fn full_browser_prefs() -> Value {
    json!({
        "selectionIcon": true, "contextMenu": true, "pageScope": "page", "displayMode": "bilingual", "theme": "system",
        "disabledSites": [], "reading": { "emphasis": "sideline", "fontScale": 1, "lineHeight": 1.6, "paragraphGap": 0.5, "textColor": "", "fontWeight": 400, "italic": false, "fontFamily": "" },
        "autoTranslate": false, "alwaysLanguages": [], "neverLanguages": [], "siteRules": [],
        "pageScene": { "instanceId": "", "expertId": "", "glossaryIds": [], "sourceLang": "", "targetLang": "" },
        "selectionScene": { "instanceId": "", "expertId": "", "glossaryIds": [], "sourceLang": "", "targetLang": "" },
        "behavior": {
            "selectionMark": "icon", "selectionTrigger": "icon", "selectionOpen": "click", "selectionIconAt": "pointer", "selectionSameLanguage": true,
            "minChars": 2, "translationFirst": false, "translateTitle": false, "sameLanguageNotice": true, "loading": "spinner", "lineBreak": false,
            "lineBreakMax": 80, "translateToEnd": false, "continueOnSite": false, "onlyTranslationLanguages": [], "floatBall": true, "floatSide": "right",
            "floatMini": true, "floatTop": 160, "floatHiddenSites": [], "hoverKey": "alt", "hoverDelay": 380, "hoverMode": "bilingual", "hoverToggle": true,
            "hoverInstanceId": "", "hoverHiddenSites": [], "inputEnabled": true, "inputTrigger": "space", "inputRepeats": 3, "inputTarget": "default",
            "inputInstanceId": "", "subtitleEnabled": true, "subtitleAuto": false, "subtitleShortcut": true, "subtitleMode": "bilingual", "subtitleOrder": "source-first",
            "subtitleScale": 1, "subtitleInstanceId": "", "inputSlash": false, "inputTripleSpace": true, "inputHiddenSites": []
        }
    })
}

#[tokio::test]
async fn test_auto_trust_toggle_persistence_and_origin_fetch_metadata_rules() {
    let _guard = SERIAL_LOCK.lock().await;
    let env = TestEnv::new();

    // 0. 默认关闭，所有业务路由与预检均返回 403 browser_disabled
    assert!(!is_browser_connection_enabled_at(env.path()));
    let (status_off, off_headers, err_off, _) = call_browser_http(
        "GET",
        "/v1/browser/capabilities",
        vec![
            ("Origin", TRUSTED_EXTENSION_ORIGIN),
            ("Sec-Fetch-Site", "none"),
            ("Sec-Fetch-Mode", "cors"),
        ],
        "",
    )
    .await;
    assert_eq!(status_off, 403);
    assert_eq!(err_off["error"]["code"], "browser_disabled");
    assert_eq!(
        off_headers
            .get("access-control-allow-origin")
            .map(String::as_str),
        Some(TRUSTED_EXTENSION_ORIGIN)
    );

    // 1. 开启单开关自动信任并验证持久化
    set_browser_connection_enabled_at(env.path(), true).expect("enable browser connection");
    assert!(is_browser_connection_enabled_at(env.path()));

    // 2. Chrome 后台 GET 无 Origin + Sec-Fetch-Site: none + Sec-Fetch-Mode: cors 放行，无需 Bearer 令牌
    let (status, _, caps, _) = call_browser_http(
        "GET",
        "/v1/browser/capabilities",
        vec![
            ("X-LexHalo-Extension-Id", TRUSTED_EXTENSION_ID),
            ("Sec-Fetch-Site", "none"),
            ("Sec-Fetch-Mode", "cors"),
        ],
        "",
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(caps["protocolVersion"], 1);
    assert_eq!(caps["connectionId"], AUTO_TRUST_CONNECTION_ID);

    // 3. 无 Origin 的 GET 若缺少 Fetch Metadata 头或携带非受信任扩展 ID 则拒绝
    let (status_no_meta, _, err_no_meta, _) = call_browser_http(
        "GET",
        "/v1/browser/capabilities",
        vec![("X-LexHalo-Extension-Id", TRUSTED_EXTENSION_ID)],
        "",
    )
    .await;
    assert_eq!(status_no_meta, 403);
    assert_eq!(err_no_meta["error"]["code"], "forbidden_origin");

    let (status_wrong_ext, _, err_wrong_ext, _) = call_browser_http(
        "GET",
        "/v1/browser/capabilities",
        vec![
            ("X-LexHalo-Extension-Id", UNTRUSTED_EXT_ID),
            ("Sec-Fetch-Site", "none"),
            ("Sec-Fetch-Mode", "cors"),
        ],
        "",
    )
    .await;
    assert_eq!(status_wrong_ext, 403);
    assert_eq!(err_wrong_ext["error"]["code"], "forbidden_origin");

    // 4. GET 带 Origin: null 或其他扩展 Origin 必须拒绝
    let (status_null_origin, _, _, _) = call_browser_http(
        "GET",
        "/v1/browser/capabilities",
        vec![
            ("Origin", "null"),
            ("Sec-Fetch-Site", "none"),
            ("Sec-Fetch-Mode", "cors"),
        ],
        "",
    )
    .await;
    assert_eq!(status_null_origin, 403);

    let (status_other_origin, _, _, _) = call_browser_http(
        "GET",
        "/v1/browser/capabilities",
        vec![
            ("Origin", UNTRUSTED_EXT_ORIGIN),
            ("Sec-Fetch-Site", "none"),
            ("Sec-Fetch-Mode", "cors"),
        ],
        "",
    )
    .await;
    assert_eq!(status_other_origin, 403);

    // 5. 写请求无 Origin 或非受信任 Origin 必须拒绝，即便带了 Sec-Fetch-Site: none + cors
    let rev = caps["configRevision"].as_str().unwrap().to_string();
    let patch_body = json!({
        "mutationId": "mut_origin_check_001",
        "kind": "preferences",
        "operation": "set",
        "value": {
            "translatePrefs": { "primaryTargetLang": "ja" }
        }
    })
    .to_string();

    let (status_patch_no_origin, _, err_patch_no_origin, _) = call_browser_http(
        "PATCH",
        "/v1/browser/settings",
        vec![
            ("If-Match", &rev),
            ("Sec-Fetch-Site", "none"),
            ("Sec-Fetch-Mode", "cors"),
        ],
        &patch_body,
    )
    .await;
    assert_eq!(status_patch_no_origin, 403);
    assert_eq!(err_patch_no_origin["error"]["code"], "forbidden_origin");

    // 6. OPTIONS 预检：精确匹配固定扩展 Origin + 方法 + 头返回 204
    let (status_opt, opt_headers, _, _) = call_browser_http(
        "OPTIONS",
        "/v1/browser/settings",
        vec![
            ("Origin", TRUSTED_EXTENSION_ORIGIN),
            ("Access-Control-Request-Method", "PATCH"),
            (
                "Access-Control-Request-Headers",
                "content-type, if-match, x-lexhalo-extension-id",
            ),
        ],
        "",
    )
    .await;
    assert_eq!(status_opt, 204);
    assert_eq!(
        opt_headers
            .get("access-control-allow-origin")
            .map(String::as_str),
        Some(TRUSTED_EXTENSION_ORIGIN)
    );

    // OPTIONS 非受信任 Origin 返回 403
    let (status_opt_bad, _, _, _) = call_browser_http(
        "OPTIONS",
        "/v1/browser/settings",
        vec![
            ("Origin", UNTRUSTED_EXT_ORIGIN),
            ("Access-Control-Request-Method", "PATCH"),
        ],
        "",
    )
    .await;
    assert_eq!(status_opt_bad, 403);

    // 7. 关闭开关后请求与 OPTIONS 预检均立即拒绝
    set_browser_connection_enabled_at(env.path(), false).expect("disable browser connection");
    assert!(!is_browser_connection_enabled_at(env.path()));

    let (status_disabled, _, err_disabled, _) = call_browser_http(
        "GET",
        "/v1/browser/capabilities",
        vec![("Sec-Fetch-Site", "none"), ("Sec-Fetch-Mode", "cors")],
        "",
    )
    .await;
    assert_eq!(status_disabled, 403);
    assert_eq!(err_disabled["error"]["code"], "browser_disabled");

    let (status_opt_disabled, _, err_opt_disabled, _) = call_browser_http(
        "OPTIONS",
        "/v1/browser/settings",
        vec![
            ("Origin", TRUSTED_EXTENSION_ORIGIN),
            ("Access-Control-Request-Method", "GET"),
        ],
        "",
    )
    .await;
    assert_eq!(status_opt_disabled, 403);
    assert_eq!(err_opt_disabled["error"]["code"], "browser_disabled");
}

#[tokio::test]
async fn test_settings_redaction_revision_patch_secrets_idempotency_and_desktop_conflict() {
    let _guard = SERIAL_LOCK.lock().await;
    let env = TestEnv::new();

    set_browser_connection_enabled_at(env.path(), true).unwrap();

    // 1. GET /v1/browser/settings 脱敏并回传 secretFields 布尔表，不泄露明文密钥
    let (status, headers, snap, raw_body) = call_browser_http(
        "GET",
        "/v1/browser/settings?kind=all&limit=100",
        vec![("Sec-Fetch-Site", "none"), ("Sec-Fetch-Mode", "cors")],
        "",
    )
    .await;
    assert_eq!(status, 200);
    assert!(!raw_body.contains("sk-live-secret-123456"));
    assert!(!raw_body.contains("deepl-secret-auth-key"));
    let rev1 = snap["configRevision"].as_str().unwrap().to_string();
    assert!(headers.get("etag").unwrap().contains(&rev1));
    assert_eq!(snap["providers"][0]["id"], "prov-openai");
    assert!(snap["providers"][0].get("apiKey").is_none());
    assert_eq!(snap["providers"][0]["secretFields"]["apiKey"], true);
    assert_eq!(snap["providers"][1]["secretFields"]["authKey"], true);

    // 2. GET /v1/browser/settings/revision 支持 If-None-Match 304 空响应体与 200
    let (status_304, _, _, body_304) = call_browser_http(
        "GET",
        "/v1/browser/settings/revision",
        vec![
            ("If-None-Match", &format!("\"{rev1}\"")),
            ("Sec-Fetch-Site", "none"),
            ("Sec-Fetch-Mode", "cors"),
        ],
        "",
    )
    .await;
    assert_eq!(status_304, 304);
    assert!(body_304.is_empty());

    // 3. PATCH 缺少 If-Match 返回 428，过时 If-Match 返回 412 且携带 currentRevision
    let patch_keep = json!({
        "mutationId": "mut_provider_keep_001",
        "kind": "provider",
        "operation": "upsert",
        "id": "prov-openai",
        "value": {
            "id": "prov-openai",
            "name": "OpenAI 已改名",
            "type": "openai",
            "enabled": true,
            "baseUrl": "https://api.openai.com/v1",
            "model": "gpt-4.1-mini"
        },
        "secretOperations": {
            "apiKey": "keep"
        }
    });

    let (status_428, _, err_428, _) = call_browser_http(
        "PATCH",
        "/v1/browser/settings",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN)],
        &patch_keep.to_string(),
    )
    .await;
    assert_eq!(status_428, 428);
    assert_eq!(err_428["error"]["code"], "precondition_required");
    assert_eq!(err_428["error"]["currentRevision"], rev1);

    let (status_412, _, err_412, _) = call_browser_http(
        "PATCH",
        "/v1/browser/settings",
        vec![
            ("Origin", TRUSTED_EXTENSION_ORIGIN),
            ("If-Match", "stale_revision_token_123456"),
        ],
        &patch_keep.to_string(),
    )
    .await;
    assert_eq!(status_412, 412);
    assert_eq!(err_412["error"]["code"], "revision_conflict");
    assert_eq!(err_412["error"]["currentRevision"], rev1);

    // 4. 在桌面端先读取一份快照，验证稍后浏览器 PATCH 推进修订后桌面旧快照会被拒绝
    let stale_desktop_snapshot = load_settings_hydrated_from_path(env.path()).unwrap();
    assert_eq!(stale_desktop_snapshot.config_revision, rev1);

    // 5. 正常执行 PATCH (secretOperations.apiKey = keep)
    let (status_200, _, mut_res, _) = call_browser_http(
        "PATCH",
        "/v1/browser/settings",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN), ("If-Match", &rev1)],
        &patch_keep.to_string(),
    )
    .await;
    assert_eq!(status_200, 200);
    let rev2 = mut_res["configRevision"].as_str().unwrap().to_string();
    assert_ne!(rev2, rev1);
    assert_eq!(mut_res["entity"]["name"], "OpenAI 已改名");
    assert!(mut_res["entity"].get("apiKey").is_none());
    assert_eq!(mut_res["entity"]["secretFields"]["apiKey"], true);

    // 磁盘上的真实密钥仍完整保留（供桌面与普通备份使用）
    let disk_after_keep = load_settings_hydrated_from_path(env.path()).unwrap();
    assert_eq!(
        disk_after_keep.providers[0]["apiKey"],
        "sk-live-secret-123456"
    );

    // 6. 幂等重放：相同 mutationId + 相同载荷即使用旧 If-Match 重试也返回同一结果
    let (status_idem, _, idem_res, _) = call_browser_http(
        "PATCH",
        "/v1/browser/settings",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN), ("If-Match", &rev1)],
        &patch_keep.to_string(),
    )
    .await;
    assert_eq!(status_idem, 200);
    assert_eq!(idem_res["configRevision"], rev2);

    // 同一 mutationId 但载荷不同必须返回 409 mutation_conflict
    let mut patch_conflict = patch_keep.clone();
    patch_conflict["value"]["name"] = json!("篡改名称");
    let (status_mut_conflict, _, err_mut_conflict, _) = call_browser_http(
        "PATCH",
        "/v1/browser/settings",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN), ("If-Match", &rev2)],
        &patch_conflict.to_string(),
    )
    .await;
    assert_eq!(status_mut_conflict, 409);
    assert_eq!(err_mut_conflict["error"]["code"], "mutation_conflict");

    // GET /v1/browser/mutations/{id} 可查询已提交结果
    let (status_get_mut, _, get_mut_res, _) = call_browser_http(
        "GET",
        "/v1/browser/mutations/mut_provider_keep_001",
        vec![("Sec-Fetch-Site", "none"), ("Sec-Fetch-Mode", "cors")],
        "",
    )
    .await;
    assert_eq!(status_get_mut, 200);
    assert_eq!(get_mut_res["configRevision"], rev2);

    // 7. 未在 secretOperations 声明 set 却在 value 中传入密钥字段必须拒绝 (400 bad_request)
    let patch_undeclared_secret = json!({
        "mutationId": "mut_undeclared_sec_002",
        "kind": "provider",
        "operation": "upsert",
        "id": "prov-openai",
        "value": {
            "id": "prov-openai",
            "name": "OpenAI",
            "type": "openai",
            "apiKey": "sk-sneaky"
        },
        "secretOperations": {
            "apiKey": "keep"
        }
    });
    let (status_undeclared, _, err_undeclared, _) = call_browser_http(
        "PATCH",
        "/v1/browser/settings",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN), ("If-Match", &rev2)],
        &patch_undeclared_secret.to_string(),
    )
    .await;
    assert_eq!(status_undeclared, 400);
    assert_eq!(err_undeclared["error"]["code"], "bad_request");

    // 8. 测试 secretOperations set 与 clear
    let patch_set_sec = json!({
        "mutationId": "mut_set_sec_003",
        "kind": "provider",
        "operation": "upsert",
        "id": "prov-deepl",
        "value": {
            "id": "prov-deepl",
            "name": "DeepL 备选",
            "type": "deepl",
            "enabled": true,
            "authKey": "deepl-new-key-999"
        },
        "secretOperations": {
            "authKey": "set"
        }
    });
    let (status_set, _, res_set, _) = call_browser_http(
        "PATCH",
        "/v1/browser/settings",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN), ("If-Match", &rev2)],
        &patch_set_sec.to_string(),
    )
    .await;
    assert_eq!(status_set, 200);
    let rev3 = res_set["configRevision"].as_str().unwrap().to_string();
    assert_eq!(
        load_settings_hydrated_from_path(env.path())
            .unwrap()
            .providers[1]["authKey"],
        "deepl-new-key-999"
    );

    let patch_clear_sec = json!({
        "mutationId": "mut_clear_sec_004",
        "kind": "provider",
        "operation": "upsert",
        "id": "prov-deepl",
        "value": {
            "id": "prov-deepl",
            "name": "DeepL 备选",
            "type": "deepl",
            "enabled": false
        },
        "secretOperations": {
            "authKey": "clear"
        }
    });
    let (status_clear, _, res_clear, _) = call_browser_http(
        "PATCH",
        "/v1/browser/settings",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN), ("If-Match", &rev3)],
        &patch_clear_sec.to_string(),
    )
    .await;
    assert_eq!(status_clear, 200);
    let rev4 = res_clear["configRevision"].as_str().unwrap().to_string();
    assert_eq!(res_clear["entity"]["secretFields"]["authKey"], false);
    assert_eq!(
        load_settings_hydrated_from_path(env.path())
            .unwrap()
            .providers[1]["authKey"],
        ""
    );

    // 9. 删除仍被默认场景引用的服务/专家/术语表必须返回 409 config_conflict
    let patch_del_ref = json!({
        "mutationId": "mut_del_ref_005",
        "kind": "provider",
        "operation": "delete",
        "id": "prov-openai"
    });
    let (status_del_ref, _, err_del_ref, _) = call_browser_http(
        "PATCH",
        "/v1/browser/settings",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN), ("If-Match", &rev4)],
        &patch_del_ref.to_string(),
    )
    .await;
    assert_eq!(status_del_ref, 409);
    assert_eq!(err_del_ref["error"]["code"], "config_conflict");

    // 10. 桌面旧快照尝试保存必须被拒绝，不会覆盖浏览器刚才写入的配置
    let desktop_err =
        validate_and_apply_desktop_save_at_path(env.path(), stale_desktop_snapshot, None)
            .expect_err("stale desktop snapshot must fail");
    assert!(desktop_err.contains("revision_conflict"));

    // 重新加载最新快照后保存成功并推进 revision
    let mut fresh_desktop = load_settings_hydrated_from_path(env.path()).unwrap();
    assert_eq!(fresh_desktop.config_revision, rev4);
    fresh_desktop.appearance_prefs = json!({"theme": "dark"});
    let (_, saved_desktop) =
        validate_and_apply_desktop_save_at_path(env.path(), fresh_desktop, None)
            .expect("fresh desktop save must succeed");
    assert_ne!(saved_desktop.config_revision, rev4);
}

#[tokio::test]
async fn test_browser_prefs_round_trip_revision_conflict_and_desktop_preservation() {
    let _guard = SERIAL_LOCK.lock().await;
    let env = TestEnv::new();
    set_browser_connection_enabled_at(env.path(), true).unwrap();
    let (_, _, snapshot, _) = call_browser_http(
        "GET",
        "/v1/browser/settings?kind=preferences",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN)],
        "",
    )
    .await;
    let revision = snapshot["configRevision"].as_str().unwrap().to_string();
    let prefs = full_browser_prefs();
    let patch = json!({
        "mutationId": "mut_browser_prefs_roundtrip_001",
        "kind": "preferences",
        "operation": "set",
        "value": { "browserPrefs": prefs }
    });
    let (status, _, result, _) = call_browser_http(
        "PATCH",
        "/v1/browser/settings",
        vec![
            ("Origin", TRUSTED_EXTENSION_ORIGIN),
            ("If-Match", &revision),
        ],
        &patch.to_string(),
    )
    .await;
    assert_eq!(status, 200);
    let next_revision = result["configRevision"].as_str().unwrap().to_string();
    assert_ne!(next_revision, revision);
    assert_eq!(
        load_settings_hydrated_from_path(env.path())
            .unwrap()
            .browser_prefs,
        prefs
    );

    let (status_conflict, _, error, _) = call_browser_http(
        "PATCH",
        "/v1/browser/settings",
        vec![
            ("Origin", TRUSTED_EXTENSION_ORIGIN),
            ("If-Match", &revision),
        ],
        &json!({
            "mutationId": "mut_browser_prefs_roundtrip_002",
            "kind": "preferences",
            "operation": "set",
            "value": { "browserPrefs": prefs }
        })
        .to_string(),
    )
    .await;
    assert_eq!(status_conflict, 412);
    assert_eq!(error["error"]["code"], "revision_conflict");

    let mut desktop = load_settings_hydrated_from_path(env.path()).unwrap();
    desktop.appearance_prefs = json!({ "theme": "dark" });
    desktop.browser_prefs = Value::Null;
    desktop.external_api = Value::Null;
    let (_, saved) = validate_and_apply_desktop_save_at_path(env.path(), desktop, None).unwrap();
    assert_eq!(saved.browser_prefs, prefs);
    assert!(is_browser_connection_enabled_at(env.path()));
}

#[tokio::test]
async fn test_segmented_translation_cursor_limits_and_cancellation() {
    let _guard = SERIAL_LOCK.lock().await;
    let env = TestEnv::new();

    set_browser_connection_enabled_at(env.path(), true).unwrap();

    // 1. 创建分段翻译任务，验证稳定 id + textVersion 映射与纯文本无泄漏
    let req_body = json!({
        "requestId": "req_page_001",
        "pageSessionId": "page_sess_001",
        "documentId": "doc_001",
        "tabId": 10,
        "frameId": 0,
        "sourceLang": "en",
        "targetLang": "zh-CN",
        "instanceId": "prov-openai",
        "expertId": "exp-tech",
        "glossaryIds": ["glo-core"],
        "segments": [
            { "id": "seg-1", "textVersion": 1, "text": "Hello LexHalo" },
            { "id": "seg-2", "textVersion": 3, "text": "Browser extension protocol" }
        ]
    });

    let (status_create, _, accepted, _) = call_browser_http(
        "POST",
        "/v1/browser/translation",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN)],
        &req_body.to_string(),
    )
    .await;
    assert_eq!(status_create, 200);
    let task_id = accepted["taskId"].as_str().unwrap().to_string();

    // 相同 requestId + 相同载荷幂等返回同一 taskId；不同载荷返回 409 request_conflict
    let (status_idem, _, accepted_idem, _) = call_browser_http(
        "POST",
        "/v1/browser/translation",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN)],
        &req_body.to_string(),
    )
    .await;
    assert_eq!(status_idem, 200);
    assert_eq!(accepted_idem["taskId"], task_id);

    let mut diff_req = req_body.clone();
    diff_req["targetLang"] = json!("ja");
    let (status_req_conflict, _, err_req_conflict, _) = call_browser_http(
        "POST",
        "/v1/browser/translation",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN)],
        &diff_req.to_string(),
    )
    .await;
    assert_eq!(status_req_conflict, 409);
    assert_eq!(err_req_conflict["error"]["code"], "request_conflict");

    // 等待异步分段任务完成
    let mut final_snap = Value::Null;
    for _ in 0..40 {
        let (st, _, snap, raw) = call_browser_http(
            "GET",
            &format!("/v1/browser/tasks/{task_id}"),
            vec![("Sec-Fetch-Site", "none"), ("Sec-Fetch-Mode", "cors")],
            "",
        )
        .await;
        assert_eq!(st, 200);
        assert!(!raw.contains("sk-live-secret-123456"));
        assert!(!raw.contains("captured_config"));
        if snap["state"] == "done" {
            final_snap = snap;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
    }
    assert_eq!(final_snap["state"], "done");
    assert_eq!(final_snap["segments"][0]["id"], "seg-1");
    assert_eq!(final_snap["segments"][0]["textVersion"], 1);
    assert_eq!(
        final_snap["segments"][0]["text"],
        "[译:zh-CN] Hello LexHalo"
    );
    assert_eq!(final_snap["segments"][1]["id"], "seg-2");
    assert_eq!(final_snap["segments"][1]["textVersion"], 3);
    let cursor = final_snap["nextCursor"].as_str().unwrap().to_string();

    // 使用最新 nextCursor 增量轮询：无新增变化时 segments 为空
    let (st_inc, _, snap_inc, _) = call_browser_http(
        "GET",
        &format!("/v1/browser/tasks/{task_id}?afterCursor={cursor}"),
        vec![("Sec-Fetch-Site", "none"), ("Sec-Fetch-Mode", "cors")],
        "",
    )
    .await;
    assert_eq!(st_inc, 200);
    assert_eq!(snap_inc["segments"].as_array().unwrap().len(), 0);

    // 2. 测试每页活动批次限制 (最多 2 个) + 取消释放配额与取消后不复活
    let gate = Arc::new(tokio::sync::Notify::new());
    set_test_segment_executor(Some(Arc::new({
        let gate = gate.clone();
        move |_provider_type: &str,
              _config: &Value,
              text: &str,
              _source_lang: &str,
              _target_lang: &str,
              _cancel: &Arc<AtomicBool>| {
            std::thread::sleep(std::time::Duration::from_millis(120));
            let _ = &gate;
            Ok(format!("slow:{text}"))
        }
    })));

    let make_batch = |req_id: &str| {
        json!({
            "requestId": req_id,
            "pageSessionId": "page_busy_001",
            "documentId": "doc_busy_001",
            "tabId": 20,
            "frameId": 0,
            "sourceLang": "en",
            "targetLang": "zh-CN",
            "instanceId": "prov-openai",
            "glossaryIds": [],
            "segments": [
                { "id": "s1", "textVersion": 1, "text": "Batch item" }
            ]
        })
        .to_string()
    };

    let (s_b1, _, b1, _) = call_browser_http(
        "POST",
        "/v1/browser/translation",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN)],
        &make_batch("req_busy_1"),
    )
    .await;
    assert_eq!(s_b1, 200);
    let b1_id = b1["taskId"].as_str().unwrap().to_string();

    let (s_b2, _, _b2, _) = call_browser_http(
        "POST",
        "/v1/browser/translation",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN)],
        &make_batch("req_busy_2"),
    )
    .await;
    assert_eq!(s_b2, 200);

    // 第三个同页活动批次必须触发 429 page_batch_limit
    let (s_b3, _, err_b3, _) = call_browser_http(
        "POST",
        "/v1/browser/translation",
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN)],
        &make_batch("req_busy_3"),
    )
    .await;
    assert_eq!(s_b3, 429);
    assert_eq!(err_b3["error"]["code"], "page_batch_limit");

    // 取消 b1，验证状态立即变为 cancelled，即使后台线程稍后返回也不会复活
    let (s_cancel, _, res_cancel, _) = call_browser_http(
        "POST",
        &format!("/v1/browser/tasks/{b1_id}/cancel"),
        vec![("Origin", TRUSTED_EXTENSION_ORIGIN)],
        "",
    )
    .await;
    assert_eq!(s_cancel, 200);
    assert_eq!(res_cancel["state"], "cancelled");

    tokio::time::sleep(std::time::Duration::from_millis(180)).await;
    let (s_after_cancel, _, snap_after_cancel, _) = call_browser_http(
        "GET",
        &format!("/v1/browser/tasks/{b1_id}"),
        vec![("Sec-Fetch-Site", "none"), ("Sec-Fetch-Mode", "cors")],
        "",
    )
    .await;
    assert_eq!(s_after_cancel, 200);
    assert_eq!(
        snap_after_cancel["state"], "cancelled",
        "取消后的任务绝不能被晚到的分段结果复活"
    );
    assert_eq!(snap_after_cancel["segments"][0]["status"], "cancelled");

    // 3. 模拟客户端重启（rotate_revision_generation），旧任务查询返回 410 task_expired
    rotate_revision_generation();
    let (s_expired, _, err_expired, _) = call_browser_http(
        "GET",
        &format!("/v1/browser/tasks/{task_id}"),
        vec![("Sec-Fetch-Site", "none"), ("Sec-Fetch-Mode", "cors")],
        "",
    )
    .await;
    assert_eq!(s_expired, 410);
    assert_eq!(err_expired["error"]["code"], "task_expired");
}

#[tokio::test]
async fn test_cursor_pagination_and_revision_binding() {
    let _guard = SERIAL_LOCK.lock().await;
    let env = TestEnv::new();

    set_browser_connection_enabled_at(env.path(), true).unwrap();

    // 1. 分页读取 providers (limit=1) 并验证游标翻页与修订绑定
    let (s_p1, _, page1, _) = call_browser_http(
        "GET",
        "/v1/browser/settings?kind=providers&limit=1",
        vec![("Sec-Fetch-Site", "none"), ("Sec-Fetch-Mode", "cors")],
        "",
    )
    .await;
    assert_eq!(s_p1, 200);
    assert_eq!(page1["providers"].as_array().unwrap().len(), 1);
    assert_eq!(page1["providers"][0]["id"], "prov-openai");
    let next_cursor = page1["nextCursor"].as_str().unwrap().to_string();

    let (s_p2, _, page2, _) = call_browser_http(
        "GET",
        &format!("/v1/browser/settings?kind=providers&limit=1&cursor={next_cursor}"),
        vec![("Sec-Fetch-Site", "none"), ("Sec-Fetch-Mode", "cors")],
        "",
    )
    .await;
    assert_eq!(s_p2, 200);
    assert_eq!(page2["providers"].as_array().unwrap().len(), 1);
    assert_eq!(page2["providers"][0]["id"], "prov-deepl");
    let page2_cursor = page2["nextCursor"]
        .as_str()
        .expect("built-in providers follow page two");
    let (s_p3, _, page3, _) = call_browser_http(
        "GET",
        &format!("/v1/browser/settings?kind=providers&limit=1&cursor={page2_cursor}"),
        vec![("Sec-Fetch-Site", "none"), ("Sec-Fetch-Mode", "cors")],
        "",
    )
    .await;
    assert_eq!(s_p3, 200);
    assert_eq!(page3["providers"][0]["id"], "builtin-google");
    let page3_cursor = page3["nextCursor"]
        .as_str()
        .expect("second built-in provider follows");
    let (s_p4, _, page4, _) = call_browser_http(
        "GET",
        &format!("/v1/browser/settings?kind=providers&limit=1&cursor={page3_cursor}"),
        vec![("Sec-Fetch-Site", "none"), ("Sec-Fetch-Mode", "cors")],
        "",
    )
    .await;
    assert_eq!(s_p4, 200);
    assert_eq!(page4["providers"][0]["id"], "builtin-microsoft");
    let page4_cursor = page4["nextCursor"]
        .as_str()
        .expect("third built-in provider follows");
    let (s_p5, _, page5, _) = call_browser_http(
        "GET",
        &format!("/v1/browser/settings?kind=providers&limit=1&cursor={page4_cursor}"),
        vec![("Sec-Fetch-Site", "none"), ("Sec-Fetch-Mode", "cors")],
        "",
    )
    .await;
    assert_eq!(s_p5, 200);
    assert_eq!(page5["providers"][0]["id"], "builtin-index-translate");
    assert!(page5.get("nextCursor").is_none());

    // 2. 配置修订推进后，旧分页游标必须返回 409 revision_conflict
    let mut current = load_settings_hydrated_from_path(env.path()).unwrap();
    current.appearance_prefs = json!({"theme": "light"});
    validate_and_apply_desktop_save_at_path(env.path(), current, None).unwrap();

    let (s_stale_cursor, _, err_stale_cursor, _) = call_browser_http(
        "GET",
        &format!("/v1/browser/settings?kind=providers&limit=1&cursor={next_cursor}"),
        vec![("Sec-Fetch-Site", "none"), ("Sec-Fetch-Mode", "cors")],
        "",
    )
    .await;
    assert_eq!(s_stale_cursor, 409);
    assert_eq!(err_stale_cursor["error"]["code"], "revision_conflict");
}

#[tokio::test]
async fn test_browser_image_ocr_local_validation_and_cloud_confirmation() {
    let _guard = SERIAL_LOCK.lock().await;
    let env = TestEnv::new();
    set_browser_connection_enabled_at(env.path(), true).unwrap();
    set_test_browser_ocr_executor(Some(Arc::new(
        |source, _data_url, confirm| -> Result<String, String> {
            Ok(format!("ocr:{source}:{confirm}"))
        },
    )));

    let png_1x1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    // 1. 非受信任扩展调用 /v1/browser/image-ocr 返回 403
    let (status_403, _, _, _) = call_browser_http(
        "POST",
        "/v1/browser/image-ocr",
        vec![
            ("Origin", UNTRUSTED_EXT_ORIGIN),
            ("Sec-Fetch-Site", "none"),
            ("Sec-Fetch-Mode", "cors"),
        ],
        &json!({ "imageDataUrl": png_1x1 }).to_string(),
    )
    .await;
    assert_eq!(status_403, 403);

    // 2. 受信任扩展默认走本地 OCR 并成功返回识别文本
    let (status_bad, _, bad_json, _) = call_browser_http(
        "POST",
        "/v1/browser/image-ocr",
        vec![
            ("Origin", TRUSTED_EXTENSION_ORIGIN),
            ("Sec-Fetch-Site", "none"),
            ("Sec-Fetch-Mode", "cors"),
        ],
        &json!({ "imageDataUrl": "data:image/png;base64,bm90LXBuZw==" }).to_string(),
    )
    .await;
    assert_eq!(status_bad, 400);
    assert_eq!(bad_json["error"]["code"], "invalid_image");

    let (status_ok, _, ok_json, _) = call_browser_http(
        "POST",
        "/v1/browser/image-ocr",
        vec![
            ("Origin", TRUSTED_EXTENSION_ORIGIN),
            ("Sec-Fetch-Site", "none"),
            ("Sec-Fetch-Mode", "cors"),
        ],
        &json!({ "imageDataUrl": png_1x1 }).to_string(),
    )
    .await;
    assert_eq!(status_ok, 200);
    assert_eq!(ok_json["text"], "ocr:local-native:false");
    assert_eq!(ok_json["source"], "local-native");
    assert_eq!(ok_json["width"], 1);
    assert_eq!(ok_json["height"], 1);

    // 3. 当客户端切换为云端 OCR 时，未确认上传返回 428；确认后放行识别
    let mut settings = load_settings_hydrated_from_path(env.path()).unwrap();
    settings.ocr_prefs = json!({ "engine": "cloud", "defaultInstanceId": "ocr-baidu" });
    settings.ocr_configs = json!([{
        "id": "ocr-baidu",
        "type": "baidu-ocr",
        "name": "百度 OCR",
        "enabled": true
    }]);
    write_settings_with_new_revision(env.path(), &mut settings).unwrap();

    let (status_428, _, err_428, _) = call_browser_http(
        "POST",
        "/v1/browser/image-ocr",
        vec![
            ("Origin", TRUSTED_EXTENSION_ORIGIN),
            ("Sec-Fetch-Site", "none"),
            ("Sec-Fetch-Mode", "cors"),
        ],
        &json!({ "imageDataUrl": png_1x1, "confirmCloudUpload": false }).to_string(),
    )
    .await;
    assert_eq!(status_428, 428);
    assert_eq!(err_428["error"]["code"], "cloud_ocr_confirmation_required");

    let (status_cloud, _, cloud_json, _) = call_browser_http(
        "POST",
        "/v1/browser/image-ocr",
        vec![
            ("Origin", TRUSTED_EXTENSION_ORIGIN),
            ("Sec-Fetch-Site", "none"),
            ("Sec-Fetch-Mode", "cors"),
        ],
        &json!({ "imageDataUrl": png_1x1, "confirmCloudUpload": true }).to_string(),
    )
    .await;
    assert_eq!(status_cloud, 200);
    assert_eq!(cloud_json["text"], "ocr:baidu-ocr:true");
    assert_eq!(cloud_json["source"], "baidu-ocr");
}
