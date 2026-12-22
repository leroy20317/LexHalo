use super::dto::{
    BrowserMutationResult, BrowserRevision, BrowserSettingsPatch, BrowserSettingsSnapshot,
    ErrorBody, ErrorDetail, PatchKind, PatchOperation, SecretOperation, SettingsKind,
    DEFAULT_SETTINGS_PAGE_LIMIT, MAX_REQUEST_BYTES, MAX_SETTINGS_PAGE_LIMIT,
};
use crate::content;
use crate::desktop_store::{
    builtin_translation_type, current_revision_generation, desktop_settings_changed_notification,
    is_valid_config_revision, load_settings_hydrated_from_path, lock_settings_io,
    write_settings_with_new_revision, DesktopSettings,
};
use base64::Engine;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const MUTATION_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_MUTATION_ENTRIES: usize = 500;

pub const PROVIDER_SECRET_FIELDS: &[&str] = &["apiKey", "authKey", "secretKey", "secretId"];
const ALL_SENSITIVE_KEYS: &[&str] = &[
    "apiKey",
    "authKey",
    "secretKey",
    "secretId",
    "password",
    "proxyPassword",
    "token",
    "headersJson",
];

const ALLOWED_PROVIDER_KEYS: &[&str] = &[
    "id",
    "type",
    "name",
    "enabled",
    "status",
    "latencyMs",
    "errorMsg",
    "isDefault",
    "presetId",
    "iconId",
    "requestMode",
    "apiKey",
    "baseUrl",
    "model",
    "temperature",
    "topP",
    "maxTokens",
    "isStreaming",
    "timeoutMs",
    "systemPrompt",
    "userPrompt",
    "promptTemplate",
    "apiVersion",
    "deployment",
    "authKey",
    "apiType",
    "formality",
    "appId",
    "secretKey",
    "apiEndpoint",
    "domain",
    "endpoint",
    "contextWindow",
    "region",
    "appKey",
    "secretId",
    "projectId",
    "order",
];

const ALLOWED_EXPERT_KEYS: &[&str] = &[
    "id",
    "name",
    "category",
    "description",
    "builtinKey",
    "enabled",
    "custom",
    "version",
    "systemPrompt",
    "userPrompt",
    "directionOverrides",
];

const ALLOWED_GLOSSARY_KEYS: &[&str] = &["id", "name", "enabled", "version", "order", "entries"];

const ALLOWED_GLOSSARY_ENTRY_KEYS: &[&str] = &[
    "id",
    "source",
    "target",
    "sourceLang",
    "targetLang",
    "enabled",
    "note",
];

const ALLOWED_TRANSLATE_PREF_KEYS: &[&str] = &[
    "autoDetectSource",
    "sourceLang",
    "primaryTargetLang",
    "secondaryTargetLang",
    "selectionTranslate",
    "screenshotAutoTranslate",
    "cleanLineBreaks",
    "autoCopyTranslation",
    "inputAutoTranslate",
    "clipboardListen",
    "reading",
];

const ALLOWED_SCENE_PREF_KEYS: &[&str] = &[
    "inputInstanceIds",
    "selectionInstanceIds",
    "screenshotInstanceIds",
    "defaultExpertId",
    "defaultGlossaryIds",
];

const BROWSER_PREF_KEYS: &[&str] = &[
    "selectionIcon",
    "contextMenu",
    "pageScope",
    "displayMode",
    "theme",
    "disabledSites",
    "reading",
    "autoTranslate",
    "alwaysLanguages",
    "neverLanguages",
    "siteRules",
    "pageScene",
    "selectionScene",
    "behavior",
];
const BROWSER_READING_KEYS: &[&str] = &[
    "emphasis",
    "fontScale",
    "lineHeight",
    "paragraphGap",
    "textColor",
    "fontWeight",
    "italic",
    "fontFamily",
];
const BROWSER_SCENE_KEYS: &[&str] = &[
    "instanceId",
    "expertId",
    "glossaryIds",
    "sourceLang",
    "targetLang",
];
const BROWSER_SITE_RULE_KEYS: &[&str] = &[
    "host",
    "autoTranslate",
    "paused",
    "scope",
    "displayMode",
    "sourceLang",
    "targetLang",
    "instanceId",
    "expertId",
    "glossaryIds",
    "excludeSelectors",
];
const BROWSER_BEHAVIOR_KEYS: &[&str] = &[
    "selectionMark",
    "selectionTrigger",
    "selectionOpen",
    "selectionIconAt",
    "selectionSameLanguage",
    "minChars",
    "translationFirst",
    "translateTitle",
    "sameLanguageNotice",
    "loading",
    "lineBreak",
    "lineBreakMax",
    "translateToEnd",
    "continueOnSite",
    "onlyTranslationLanguages",
    "floatBall",
    "floatSide",
    "floatMini",
    "floatTop",
    "floatHiddenSites",
    "hoverKey",
    "hoverDelay",
    "hoverMode",
    "hoverToggle",
    "hoverInstanceId",
    "hoverHiddenSites",
    "inputEnabled",
    "inputTrigger",
    "inputRepeats",
    "inputTarget",
    "inputInstanceId",
    "subtitleEnabled",
    "subtitleAuto",
    "subtitleShortcut",
    "subtitleMode",
    "subtitleOrder",
    "subtitleScale",
    "subtitleInstanceId",
    "inputSlash",
    "inputTripleSpace",
    "inputHiddenSites",
    "aiContext",
    "subtitleMergeFragments",
    "subtitleDialogueOnly",
    "privacyMask",
];

fn browser_unknown_keys(
    obj: &Map<String, Value>,
    allowed: &[&str],
    path: &str,
) -> Result<(), BrowserHttpError> {
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                format!("{path} 包含不允许的字段：{key}"),
            ));
        }
    }
    Ok(())
}

fn browser_string_array(value: Option<&Value>, path: &str) -> Result<(), BrowserHttpError> {
    let Some(Value::Array(items)) = value else {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            format!("{path} 必须为字符串数组"),
        ));
    };
    if items.len() > 200 {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            format!("{path} 数量超限"),
        ));
    }
    if items.iter().any(|item| item.as_str().is_none()) {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            format!("{path} 只能包含字符串"),
        ));
    }
    Ok(())
}

fn browser_language_array(value: Option<&Value>, path: &str) -> Result<(), BrowserHttpError> {
    browser_string_array(value, path)?;
    if let Some(Value::Array(items)) = value {
        for item in items {
            let Some(language) = item.as_str() else {
                continue;
            };
            let mut parts = language.split('-');
            let valid = parts.next().is_some_and(|part| {
                (2..=8).contains(&part.len()) && part.chars().all(|c| c.is_ascii_alphabetic())
            }) && parts.all(|part| {
                (2..=8).contains(&part.len()) && part.chars().all(|c| c.is_ascii_alphanumeric())
            });
            if !valid {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    format!("{path} 语言格式无效"),
                ));
            }
        }
    }
    Ok(())
}

fn browser_number_range(
    value: Option<&Value>,
    path: &str,
    min: f64,
    max: f64,
) -> Result<(), BrowserHttpError> {
    let Some(number) = value.and_then(Value::as_f64) else {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            format!("{path} 必须为数字"),
        ));
    };
    if !number.is_finite() || number < min || number > max {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            format!("{path} 取值无效"),
        ));
    }
    Ok(())
}

fn browser_string_field(
    obj: &Map<String, Value>,
    key: &str,
    path: &str,
    max_chars: usize,
) -> Result<Option<String>, BrowserHttpError> {
    let Some(value) = obj.get(key) else {
        return Ok(None);
    };
    let Some(value) = value.as_str() else {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            format!("{path}.{key} 必须为字符串"),
        ));
    };
    if value.chars().count() > max_chars {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            format!("{path}.{key} 过长"),
        ));
    }
    Ok(Some(value.to_string()))
}

fn regex_like_hex_color(value: &str) -> bool {
    value.len() == 7
        && value.starts_with('#')
        && value[1..].bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn browser_enum(
    obj: &Map<String, Value>,
    key: &str,
    path: &str,
    values: &[&str],
) -> Result<(), BrowserHttpError> {
    if let Some(value) = browser_string_field(obj, key, path, 32)? {
        if !values.contains(&value.as_str()) {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                format!("{path}.{key} 取值无效"),
            ));
        }
    }
    Ok(())
}

fn browser_object<'a>(
    value: Option<&'a Value>,
    path: &str,
) -> Result<&'a Map<String, Value>, BrowserHttpError> {
    value
        .and_then(Value::as_object)
        .ok_or_else(|| BrowserHttpError::new(400, "bad_request", format!("{path} 必须为对象")))
}

fn validate_browser_prefs(value: &Value) -> Result<Map<String, Value>, BrowserHttpError> {
    let root = browser_object(Some(value), "browserPrefs")?;
    browser_unknown_keys(root, BROWSER_PREF_KEYS, "browserPrefs")?;
    browser_enum(root, "pageScope", "browserPrefs", &["page", "main"])?;
    browser_enum(
        root,
        "displayMode",
        "browserPrefs",
        &["bilingual", "translation"],
    )?;
    browser_enum(root, "theme", "browserPrefs", &["system", "light", "dark"])?;
    for key in ["selectionIcon", "contextMenu", "autoTranslate"] {
        if root.get(key).is_some_and(|v| !v.is_boolean()) {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                format!("browserPrefs.{key} 必须为布尔值"),
            ));
        }
    }
    for key in ["disabledSites", "alwaysLanguages", "neverLanguages"] {
        if root.get(key).is_some() {
            if key == "alwaysLanguages" || key == "neverLanguages" {
                browser_language_array(root.get(key), &format!("browserPrefs.{key}"))?;
            } else {
                browser_string_array(root.get(key), &format!("browserPrefs.{key}"))?;
            }
        }
    }
    if let Some(reading) = root.get("reading") {
        let obj = browser_object(Some(reading), "browserPrefs.reading")?;
        browser_unknown_keys(obj, BROWSER_READING_KEYS, "browserPrefs.reading")?;
        browser_enum(
            obj,
            "emphasis",
            "browserPrefs.reading",
            &[
                "natural",
                "dashed",
                "thinDashed",
                "underline",
                "dotted",
                "wavy",
                "dashedBorder",
                "solidBorder",
                "mask",
                "opacity",
                "divider",
                "highlight",
                "marker",
                "marker2",
                "sideline",
                "muted",
                "grey",
                "paper",
                "bold",
                "background",
            ],
        )?;
        let text_color = browser_string_field(obj, "textColor", "browserPrefs.reading", 16)?;
        if let Some(value) = text_color {
            if !value.is_empty() && !regex_like_hex_color(&value) {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    "browserPrefs.reading.textColor 取值无效",
                ));
            }
        }
        let _ = browser_string_field(obj, "fontFamily", "browserPrefs.reading", 80)?;
        if obj.get("italic").is_some_and(|v| !v.is_boolean()) {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                "browserPrefs.reading.italic 必须为布尔值",
            ));
        }
        for key in ["fontScale", "lineHeight", "paragraphGap", "fontWeight"] {
            let (min, max) = match key {
                "fontScale" => (0.5, 2.0),
                "lineHeight" => (1.2, 2.4),
                "paragraphGap" => (0.0, 2.0),
                _ => (400.0, 700.0),
            };
            if obj.get(key).is_some() {
                browser_number_range(
                    obj.get(key),
                    &format!("browserPrefs.reading.{key}"),
                    min,
                    max,
                )?;
            }
        }
    }
    for key in ["pageScene", "selectionScene"] {
        if let Some(scene) = root.get(key) {
            let obj = browser_object(Some(scene), &format!("browserPrefs.{key}"))?;
            browser_unknown_keys(obj, BROWSER_SCENE_KEYS, &format!("browserPrefs.{key}"))?;
            for field in ["instanceId", "expertId", "sourceLang", "targetLang"] {
                let _ = browser_string_field(obj, field, &format!("browserPrefs.{key}"), 128)?;
            }
            if obj.get("glossaryIds").is_some() {
                browser_string_array(
                    obj.get("glossaryIds"),
                    &format!("browserPrefs.{key}.glossaryIds"),
                )?;
            }
        }
    }
    if let Some(rules) = root.get("siteRules") {
        let Some(items) = rules.as_array() else {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                "browserPrefs.siteRules 必须为数组",
            ));
        };
        if items.len() > 100 {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                "browserPrefs.siteRules 数量超限",
            ));
        }
        for item in items {
            let obj = browser_object(Some(item), "browserPrefs.siteRules[]")?;
            browser_unknown_keys(obj, BROWSER_SITE_RULE_KEYS, "browserPrefs.siteRules[]")?;
            for field in [
                "host",
                "scope",
                "displayMode",
                "sourceLang",
                "targetLang",
                "instanceId",
                "expertId",
            ] {
                let _ = browser_string_field(obj, field, "browserPrefs.siteRules[]", 255)?;
            }
            for field in ["autoTranslate", "paused"] {
                if obj.get(field).is_some_and(|v| !v.is_boolean()) {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        format!("browserPrefs.siteRules[].{field} 必须为布尔值"),
                    ));
                }
            }
            if obj.get("glossaryIds").is_some() {
                browser_string_array(
                    obj.get("glossaryIds"),
                    "browserPrefs.siteRules[].glossaryIds",
                )?;
            }
            if obj.get("excludeSelectors").is_some() {
                browser_string_array(
                    obj.get("excludeSelectors"),
                    "browserPrefs.siteRules[].excludeSelectors",
                )?;
            }
            browser_enum(
                obj,
                "scope",
                "browserPrefs.siteRules[]",
                &["", "page", "main"],
            )?;
            browser_enum(
                obj,
                "displayMode",
                "browserPrefs.siteRules[]",
                &["", "bilingual", "translation"],
            )?;
        }
    }
    if let Some(behavior) = root.get("behavior") {
        let obj = browser_object(Some(behavior), "browserPrefs.behavior")?;
        browser_unknown_keys(obj, BROWSER_BEHAVIOR_KEYS, "browserPrefs.behavior")?;
        for key in [
            "onlyTranslationLanguages",
            "floatHiddenSites",
            "hoverHiddenSites",
            "inputHiddenSites",
        ] {
            if obj.get(key).is_some() {
                if key == "onlyTranslationLanguages" {
                    browser_language_array(obj.get(key), &format!("browserPrefs.behavior.{key}"))?;
                } else {
                    browser_string_array(obj.get(key), &format!("browserPrefs.behavior.{key}"))?;
                }
            }
        }
        browser_enum(
            obj,
            "selectionMark",
            "browserPrefs.behavior",
            &["icon", "dot"],
        )?;
        browser_enum(
            obj,
            "selectionTrigger",
            "browserPrefs.behavior",
            &["icon", "dot", "instant"],
        )?;
        browser_enum(
            obj,
            "selectionOpen",
            "browserPrefs.behavior",
            &["click", "hover"],
        )?;
        browser_enum(
            obj,
            "selectionIconAt",
            "browserPrefs.behavior",
            &["pointer", "line"],
        )?;
        browser_enum(
            obj,
            "loading",
            "browserPrefs.behavior",
            &["spinner", "text", "skeleton", "none"],
        )?;
        browser_enum(
            obj,
            "floatSide",
            "browserPrefs.behavior",
            &["left", "right"],
        )?;
        browser_enum(
            obj,
            "hoverKey",
            "browserPrefs.behavior",
            &["off", "alt", "ctrl", "shift", "direct"],
        )?;
        browser_enum(
            obj,
            "hoverMode",
            "browserPrefs.behavior",
            &["bilingual", "translation"],
        )?;
        browser_enum(
            obj,
            "inputTrigger",
            "browserPrefs.behavior",
            &["space", "enter", "slash"],
        )?;
        browser_enum(
            obj,
            "inputTarget",
            "browserPrefs.behavior",
            &["default", "page", "nearby"],
        )?;
        browser_enum(
            obj,
            "subtitleMode",
            "browserPrefs.behavior",
            &["inherit", "bilingual", "translation"],
        )?;
        browser_enum(
            obj,
            "subtitleOrder",
            "browserPrefs.behavior",
            &["source-first", "target-first"],
        )?;
        for key in ["hoverInstanceId", "inputInstanceId", "subtitleInstanceId"] {
            let _ = browser_string_field(obj, key, "browserPrefs.behavior", 128)?;
        }
        for (key, value) in obj {
            if [
                "selectionSameLanguage",
                "translationFirst",
                "translateTitle",
                "sameLanguageNotice",
                "lineBreak",
                "translateToEnd",
                "continueOnSite",
                "floatBall",
                "floatMini",
                "hoverToggle",
                "inputEnabled",
                "subtitleEnabled",
                "subtitleAuto",
                "subtitleShortcut",
                "inputSlash",
                "inputTripleSpace",
                "aiContext",
                "subtitleMergeFragments",
                "subtitleDialogueOnly",
                "privacyMask",
            ]
            .contains(&key.as_str())
                && !value.is_boolean()
            {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    format!("browserPrefs.behavior.{key} 必须为布尔值"),
                ));
            }
            if [
                "minChars",
                "lineBreakMax",
                "floatTop",
                "hoverDelay",
                "inputRepeats",
            ]
            .contains(&key.as_str())
                && !value.is_number()
            {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    format!("browserPrefs.behavior.{key} 必须为数字"),
                ));
            }
        }
        for (key, min, max) in [
            ("minChars", 1.0, 80.0),
            ("lineBreakMax", 20.0, 400.0),
            ("floatTop", 16.0, 2400.0),
            ("hoverDelay", 200.0, 1200.0),
            ("inputRepeats", 2.0, 6.0),
            ("subtitleScale", 0.8, 1.6),
        ] {
            if obj.get(key).is_some() {
                browser_number_range(
                    obj.get(key),
                    &format!("browserPrefs.behavior.{key}"),
                    min,
                    max,
                )?;
            }
        }
    }
    Ok(root.clone())
}

#[derive(Clone, Debug)]
pub struct BrowserHttpError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub current_revision: Option<String>,
}

impl BrowserHttpError {
    pub fn new(status: u16, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
            current_revision: None,
        }
    }

    pub fn with_revision(
        status: u16,
        code: impl Into<String>,
        message: impl Into<String>,
        current_revision: impl Into<String>,
    ) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
            current_revision: Some(current_revision.into()),
        }
    }

    pub fn to_body(&self) -> ErrorBody {
        ErrorBody {
            error: ErrorDetail {
                code: self.code.clone(),
                message: self.message.clone(),
                current_revision: self.current_revision.clone(),
            },
        }
    }
}

#[derive(Clone)]
struct MutationRecord {
    generation: String,
    connection_id: String,
    payload_hash: String,
    result: BrowserMutationResult,
    created_at: Instant,
}

static MUTATION_LEDGER: OnceLock<Mutex<HashMap<(String, String), MutationRecord>>> =
    OnceLock::new();

fn mutation_ledger() -> &'static Mutex<HashMap<(String, String), MutationRecord>> {
    MUTATION_LEDGER.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn clear_mutation_ledger_for_test() {
    if let Ok(mut guard) = mutation_ledger().lock() {
        guard.clear();
    }
}

fn prune_mutations(map: &mut HashMap<(String, String), MutationRecord>, current_gen: &str) {
    let now = Instant::now();
    map.retain(|_, rec| {
        rec.generation == current_gen
            && now.saturating_duration_since(rec.created_at) < MUTATION_TTL
    });
    while map.len() >= MAX_MUTATION_ENTRIES {
        let oldest = map
            .iter()
            .min_by_key(|(_, rec)| rec.created_at)
            .map(|(k, _)| k.clone());
        let Some(key) = oldest else { break };
        map.remove(&key);
    }
}

fn secret_fields_for_provider_type(kind: &str) -> &'static [&'static str] {
    match kind {
        "openai" | "openai-responses" | "claude" | "gemini" | "azure-openai" | "qwen-mt"
        | "hunyuan-mt" | "azure-translator" | "google-translate" | "caiyun" | "niutrans" => {
            &["apiKey"]
        }
        "deepl" => &["authKey"],
        "deeplx" => &["apiKey"],
        "baidu" | "youdao" => &["secretKey"],
        "tencent-tmt" => &["secretId", "secretKey"],
        "aliyun-mt" | "volcengine-translate" => &["apiKey", "secretKey"],
        "ollama" | "google-free" | "microsoft-free" | "bilibili" => &[],
        _ => &["apiKey"],
    }
}

pub fn redact_provider(item: &Value) -> Option<Map<String, Value>> {
    let obj = item.as_object()?;
    let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
    let mut secret_fields = Map::new();
    for &field in secret_fields_for_provider_type(kind) {
        let configured = obj
            .get(field)
            .and_then(Value::as_str)
            .is_some_and(|v| !v.trim().is_empty());
        secret_fields.insert(field.to_string(), Value::Bool(configured));
    }
    for &field in PROVIDER_SECRET_FIELDS {
        if obj.contains_key(field) && !secret_fields.contains_key(field) {
            let configured = obj
                .get(field)
                .and_then(Value::as_str)
                .is_some_and(|v| !v.trim().is_empty());
            secret_fields.insert(field.to_string(), Value::Bool(configured));
        }
    }

    let mut clean = obj.clone();
    for &key in ALL_SENSITIVE_KEYS {
        clean.remove(key);
    }
    clean.insert("secretFields".to_string(), Value::Object(secret_fields));
    Some(clean)
}

fn object_list(value: &Value) -> Vec<Map<String, Value>> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_object().cloned())
                .collect()
        })
        .unwrap_or_default()
}

fn default_translate_prefs_map() -> Map<String, Value> {
    let Value::Object(map) = json!({
        "autoDetectSource": true,
        "primaryTargetLang": "zh-CN",
        "secondaryTargetLang": "en",
        "selectionTranslate": true,
        "screenshotAutoTranslate": true,
        "cleanLineBreaks": false,
        "autoCopyTranslation": false
    }) else {
        unreachable!()
    };
    map
}

fn encode_settings_cursor(revision: &str, offset: usize) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(format!("{revision}:{offset}"))
}

fn decode_settings_cursor(cursor: &str, current_revision: &str) -> Result<usize, BrowserHttpError> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(cursor.trim())
        .map_err(|_| BrowserHttpError::new(400, "invalid_cursor", "分页游标格式无效"))?;
    let decoded = String::from_utf8(bytes)
        .map_err(|_| BrowserHttpError::new(400, "invalid_cursor", "分页游标编码无效"))?;
    let (rev, offset_str) = decoded
        .rsplit_once(':')
        .ok_or_else(|| BrowserHttpError::new(400, "invalid_cursor", "分页游标结构无效"))?;
    if rev != current_revision {
        return Err(BrowserHttpError::with_revision(
            409,
            "revision_conflict",
            "配置修订已变化，请重新读取",
            current_revision,
        ));
    }
    let offset = offset_str
        .parse::<usize>()
        .map_err(|_| BrowserHttpError::new(400, "invalid_cursor", "分页游标偏移量无效"))?;
    Ok(offset)
}

pub fn check_revision_at(
    path: &Path,
    if_none_match: Option<&str>,
) -> Result<(bool, BrowserRevision), BrowserHttpError> {
    let _guard =
        lock_settings_io().map_err(|msg| BrowserHttpError::new(500, "store_error", msg))?;
    let settings = load_settings_hydrated_from_path(path)
        .map_err(|msg| BrowserHttpError::new(500, "store_error", msg))?;
    let current = settings.config_revision;
    if let Some(raw_header) = if_none_match {
        let trimmed = raw_header.trim();
        let candidate = trimmed
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .unwrap_or(trimmed);
        if candidate == current {
            return Ok((
                true,
                BrowserRevision {
                    config_revision: current,
                },
            ));
        }
    }
    Ok((
        false,
        BrowserRevision {
            config_revision: current,
        },
    ))
}

pub fn get_settings_snapshot_at(
    path: &Path,
    kind_param: Option<&str>,
    cursor_param: Option<&str>,
    limit_param: Option<&str>,
) -> Result<BrowserSettingsSnapshot, BrowserHttpError> {
    let kind = match kind_param.unwrap_or("all") {
        "all" => SettingsKind::All,
        "providers" => SettingsKind::Providers,
        "experts" => SettingsKind::Experts,
        "glossaries" => SettingsKind::Glossaries,
        "preferences" => SettingsKind::Preferences,
        _ => {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                "不支持的 kind 参数",
            ))
        }
    };
    let limit = match limit_param {
        None | Some("") => DEFAULT_SETTINGS_PAGE_LIMIT,
        Some(raw) => {
            let parsed = raw
                .parse::<usize>()
                .map_err(|_| BrowserHttpError::new(400, "bad_request", "limit 参数必须为正整数"))?;
            if parsed == 0 {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    "limit 参数必须大于 0",
                ));
            }
            parsed.min(MAX_SETTINGS_PAGE_LIMIT)
        }
    };

    let settings = {
        let _guard =
            lock_settings_io().map_err(|msg| BrowserHttpError::new(500, "store_error", msg))?;
        load_settings_hydrated_from_path(path)
            .map_err(|msg| BrowserHttpError::new(500, "store_error", msg))?
    };
    let rev = settings.config_revision.clone();
    let offset = match cursor_param.filter(|s| !s.is_empty()) {
        Some(c) => decode_settings_cursor(c, &rev)?,
        None => 0,
    };

    let all_providers: Vec<Map<String, Value>> = settings
        .providers
        .as_array()
        .map(|items| items.iter().filter_map(redact_provider).collect())
        .unwrap_or_default();
    let all_experts = object_list(&settings.experts);
    let all_glossaries = object_list(&settings.glossaries);
    let translate_prefs = settings
        .translate_prefs
        .as_object()
        .cloned()
        .unwrap_or_else(default_translate_prefs_map);
    let scene_prefs = settings
        .scene_prefs
        .as_object()
        .cloned()
        .unwrap_or_else(|| {
            content::default_scene()
                .as_object()
                .cloned()
                .unwrap_or_default()
        });
    let browser_prefs = settings
        .browser_prefs
        .as_object()
        .cloned()
        .unwrap_or_default();

    let slice_vec = |items: Vec<Map<String, Value>>| -> (Vec<Map<String, Value>>, bool) {
        if offset >= items.len() {
            return (Vec::new(), false);
        }
        let end = (offset + limit).min(items.len());
        let has_more = end < items.len();
        (items[offset..end].to_vec(), has_more)
    };

    let (providers, experts, glossaries, tx_prefs, sc_prefs, bp_prefs, has_more) = match kind {
        SettingsKind::All => {
            let (p, pm) = slice_vec(all_providers);
            let (e, em) = slice_vec(all_experts);
            let (g, gm) = slice_vec(all_glossaries);
            let tp = if offset == 0 {
                translate_prefs
            } else {
                Map::new()
            };
            let sp = if offset == 0 { scene_prefs } else { Map::new() };
            (p, e, g, tp, sp, browser_prefs.clone(), pm || em || gm)
        }
        SettingsKind::Providers => {
            let (p, pm) = slice_vec(all_providers);
            (
                p,
                Vec::new(),
                Vec::new(),
                Map::new(),
                Map::new(),
                Map::new(),
                pm,
            )
        }
        SettingsKind::Experts => {
            let (e, em) = slice_vec(all_experts);
            (
                Vec::new(),
                e,
                Vec::new(),
                Map::new(),
                Map::new(),
                Map::new(),
                em,
            )
        }
        SettingsKind::Glossaries => {
            let (g, gm) = slice_vec(all_glossaries);
            (
                Vec::new(),
                Vec::new(),
                g,
                Map::new(),
                Map::new(),
                Map::new(),
                gm,
            )
        }
        SettingsKind::Preferences => (
            Vec::new(),
            Vec::new(),
            Vec::new(),
            translate_prefs,
            scene_prefs,
            browser_prefs,
            false,
        ),
    };

    let next_cursor = if has_more {
        Some(encode_settings_cursor(&rev, offset + limit))
    } else {
        None
    };

    Ok(BrowserSettingsSnapshot {
        config_revision: rev,
        providers,
        experts,
        glossaries,
        translate_prefs: tx_prefs,
        scene_prefs: sc_prefs,
        browser_prefs: Some(bp_prefs),
        next_cursor,
    })
}

fn canonical_patch_hash(patch: &BrowserSettingsPatch) -> String {
    let serialized = serde_json::to_vec(patch).unwrap_or_default();
    let digest = Sha256::digest(&serialized);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn parse_if_match(raw: Option<&str>, current_rev: &str) -> Result<String, BrowserHttpError> {
    let Some(header) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Err(BrowserHttpError::with_revision(
            428,
            "precondition_required",
            "缺少 If-Match 配置基准修订",
            current_rev,
        ));
    };
    if header.starts_with("W/") || header == "*" {
        return Err(BrowserHttpError::with_revision(
            412,
            "revision_conflict",
            "If-Match 必须使用强 ETag 配置修订",
            current_rev,
        ));
    }
    let unquoted = header
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(header);
    if !is_valid_config_revision(unquoted) {
        return Err(BrowserHttpError::with_revision(
            412,
            "revision_conflict",
            "If-Match 配置修订格式无效",
            current_rev,
        ));
    }
    Ok(unquoted.to_string())
}

fn validate_entity_id(id: &str, label: &str) -> Result<String, BrowserHttpError> {
    let trimmed = id.trim();
    let count = trimmed.chars().count();
    if count == 0 || count > 128 {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            format!("{label} ID 长度须为 1～128 个字符"),
        ));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
    {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            format!("{label} ID 包含非法字符"),
        ));
    }
    Ok(trimmed.to_string())
}

fn extract_target_id(
    patch_id: Option<&str>,
    value: Option<&Map<String, Value>>,
    label: &str,
) -> Result<String, BrowserHttpError> {
    let from_patch = patch_id.map(str::trim).filter(|s| !s.is_empty());
    let from_val = value
        .and_then(|m| m.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match (from_patch, from_val) {
        (Some(a), Some(b)) if a != b => Err(BrowserHttpError::new(
            400,
            "bad_request",
            format!("{label} ID 在路径与正文中不一致"),
        )),
        (Some(a), _) => validate_entity_id(a, label),
        (None, Some(b)) => validate_entity_id(b, label),
        (None, None) => Err(BrowserHttpError::new(
            400,
            "bad_request",
            format!("缺少 {label} ID"),
        )),
    }
}

fn is_provider_referenced_by_scene(scene_prefs: &Value, provider_id: &str) -> bool {
    let Some(obj) = scene_prefs.as_object() else {
        return false;
    };
    for key in [
        "inputInstanceIds",
        "selectionInstanceIds",
        "screenshotInstanceIds",
    ] {
        if let Some(Value::Array(items)) = obj.get(key) {
            if items.iter().any(|v| v.as_str() == Some(provider_id)) {
                return true;
            }
        }
    }
    false
}

fn apply_provider_patch(
    settings: &mut DesktopSettings,
    patch: &BrowserSettingsPatch,
    current_rev: &str,
) -> Result<Option<Map<String, Value>>, BrowserHttpError> {
    if !settings.providers.is_array() {
        settings.providers = json!([]);
    }
    match patch.operation {
        PatchOperation::Upsert => {
            let Some(Value::Object(incoming)) = patch.value.as_ref() else {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    "服务实例 value 必须为对象",
                ));
            };
            for key in incoming.keys() {
                if !ALLOWED_PROVIDER_KEYS.contains(&key.as_str()) {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        format!("服务实例包含不允许的字段：{key}"),
                    ));
                }
            }
            let id = extract_target_id(patch.id.as_deref(), Some(incoming), "服务实例")?;
            let secret_ops = patch.secret_operations.clone().unwrap_or_default();
            for key in secret_ops.keys() {
                if !PROVIDER_SECRET_FIELDS.contains(&key.as_str()) {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        format!("不支持的密钥操作字段：{key}"),
                    ));
                }
            }

            // 未声明 secretOperations=set 时拒绝在 value 中夹带非空密钥
            for &sec_key in ALL_SENSITIVE_KEYS {
                if let Some(val) = incoming.get(sec_key) {
                    let is_declared_set =
                        secret_ops.get(sec_key).copied() == Some(SecretOperation::Set);
                    if !is_declared_set {
                        let non_empty = match val {
                            Value::Null => false,
                            Value::String(s) => !s.is_empty(),
                            _ => true,
                        };
                        if non_empty {
                            return Err(BrowserHttpError::new(
                                400,
                                "bad_request",
                                format!("未声明 secretOperations.{sec_key}=set 时不得传入密钥值"),
                            ));
                        }
                    }
                }
            }

            let list = settings.providers.as_array_mut().expect("providers array");
            let existing_pos = list
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str()));

            let existing_obj = existing_pos
                .and_then(|idx| list[idx].as_object().cloned())
                .unwrap_or_default();

            let mut kind = incoming
                .get("type")
                .and_then(Value::as_str)
                .or_else(|| existing_obj.get("type").and_then(Value::as_str))
                .unwrap_or("")
                .trim()
                .to_string();
            if let Some(fixed) = builtin_translation_type(&id) {
                kind = fixed.to_string();
            }
            if content::adapter_spec(&kind).is_none() {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    "服务实例缺少有效的协议类型",
                ));
            }

            let name = incoming
                .get("name")
                .and_then(Value::as_str)
                .or_else(|| existing_obj.get("name").and_then(Value::as_str))
                .unwrap_or("")
                .trim()
                .to_string();
            if name.is_empty() || name.chars().count() > 128 {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    "服务实例名称不能为空且不超过 128 个字符",
                ));
            }

            let previous_kind = existing_obj
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("");
            let crosses_deeplx =
                previous_kind != kind && (previous_kind == "deeplx" || kind == "deeplx");
            let mut target = existing_obj.clone();
            if crosses_deeplx {
                for key in ["baseUrl", "endpoint", "apiEndpoint"] {
                    target.remove(key);
                }
            }
            for (k, v) in incoming {
                if ALL_SENSITIVE_KEYS.contains(&k.as_str()) {
                    continue;
                }
                target.insert(k.clone(), v.clone());
            }
            target.insert("id".to_string(), Value::String(id.clone()));
            target.insert("type".to_string(), Value::String(kind));
            target.insert("name".to_string(), Value::String(name));
            if !target.contains_key("enabled") {
                target.insert("enabled".to_string(), Value::Bool(true));
            }
            if !target.contains_key("status") {
                target.insert("status".to_string(), Value::String("ready".to_string()));
            }

            for &sec_key in PROVIDER_SECRET_FIELDS {
                let op = secret_ops
                    .get(sec_key)
                    .copied()
                    .unwrap_or(SecretOperation::Keep);
                match op {
                    SecretOperation::Keep if crosses_deeplx && sec_key == "apiKey" => {
                        target.remove(sec_key);
                    }
                    SecretOperation::Keep => {
                        if let Some(prev_val) = existing_obj.get(sec_key) {
                            target.insert(sec_key.to_string(), prev_val.clone());
                        }
                    }
                    SecretOperation::Set => {
                        let Some(Value::String(new_secret)) = incoming.get(sec_key) else {
                            return Err(BrowserHttpError::new(
                                400,
                                "bad_request",
                                format!("secretOperations.{sec_key}=set 必须提供非空字符串值"),
                            ));
                        };
                        if new_secret.trim().is_empty() {
                            return Err(BrowserHttpError::new(
                                400,
                                "bad_request",
                                format!("secretOperations.{sec_key}=set 密钥不能为空"),
                            ));
                        }
                        target.insert(sec_key.to_string(), Value::String(new_secret.clone()));
                    }
                    SecretOperation::Clear => {
                        target.insert(sec_key.to_string(), Value::String(String::new()));
                    }
                }
            }

            let is_default = target
                .get("isDefault")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let is_enabled = target
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            if is_default {
                for item in list.iter_mut() {
                    if let Some(obj) = item.as_object_mut() {
                        if obj.get("id").and_then(Value::as_str) != Some(id.as_str()) {
                            obj.insert("isDefault".to_string(), Value::Bool(false));
                        }
                    }
                }
            }

            let updated_val = Value::Object(target);
            let redacted = redact_provider(&updated_val);
            if is_default && is_enabled {
                if let Some(idx) = existing_pos {
                    list.remove(idx);
                }
                list.insert(0, updated_val);
            } else if let Some(idx) = existing_pos {
                list[idx] = updated_val;
            } else {
                list.push(updated_val);
            }
            for (idx, item) in list.iter_mut().enumerate() {
                if let Some(obj) = item.as_object_mut() {
                    obj.insert("order".to_string(), json!(idx));
                }
            }
            Ok(redacted)
        }
        PatchOperation::Delete => {
            let id = extract_target_id(
                patch.id.as_deref(),
                patch.value.as_ref().and_then(Value::as_object),
                "服务实例",
            )?;
            if builtin_translation_type(&id).is_some() {
                return Err(BrowserHttpError::with_revision(
                    409,
                    "config_conflict",
                    "内置服务不能删除",
                    current_rev,
                ));
            }
            if is_provider_referenced_by_scene(&settings.scene_prefs, &id) {
                return Err(BrowserHttpError::with_revision(
                    409,
                    "config_conflict",
                    "该服务实例仍被场景偏好引用，请先解除引用后再删除",
                    current_rev,
                ));
            }
            let list = settings.providers.as_array_mut().expect("providers array");
            let before = list.len();
            list.retain(|item| item.get("id").and_then(Value::as_str) != Some(id.as_str()));
            if list.len() == before {
                return Err(BrowserHttpError::with_revision(
                    404,
                    "not_found",
                    "未找到要删除的服务实例",
                    current_rev,
                ));
            }
            Ok(None)
        }
        _ => Err(BrowserHttpError::new(
            400,
            "bad_request",
            "provider 仅支持 upsert 或 delete 操作",
        )),
    }
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserProviderTestRequest {
    #[serde(default)]
    instance_id: Option<String>,
    #[serde(default)]
    value: Option<Value>,
    #[serde(default)]
    secret_operations: Option<std::collections::BTreeMap<String, SecretOperation>>,
}

pub(crate) fn resolve_provider_for_test(
    settings: &DesktopSettings,
    instance_id: Option<&str>,
    draft_value: Option<&Value>,
    secret_ops: Option<&std::collections::BTreeMap<String, SecretOperation>>,
) -> Result<Value, BrowserHttpError> {
    let list = settings
        .providers
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    if draft_value.is_none() {
        let id = instance_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                BrowserHttpError::new(400, "bad_request", "缺少要测试的服务标识或草稿")
            })?;
        let found = list
            .iter()
            .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
            .cloned()
            .ok_or_else(|| BrowserHttpError::new(404, "not_found", "未找到要测试的服务实例"))?;
        return Ok(found);
    }

    let Some(Value::Object(incoming)) = draft_value else {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            "服务实例草稿 value 必须为对象",
        ));
    };

    for key in incoming.keys() {
        if !ALLOWED_PROVIDER_KEYS.contains(&key.as_str()) {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                format!("服务实例包含不允许的字段：{key}"),
            ));
        }
    }

    let ops = secret_ops.cloned().unwrap_or_default();
    for key in ops.keys() {
        if !PROVIDER_SECRET_FIELDS.contains(&key.as_str()) {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                format!("不支持的密钥操作字段：{key}"),
            ));
        }
    }

    for &sec_key in ALL_SENSITIVE_KEYS {
        if let Some(val) = incoming.get(sec_key) {
            let is_declared_set = ops.get(sec_key).copied() == Some(SecretOperation::Set);
            if !is_declared_set {
                let non_empty = match val {
                    Value::Null => false,
                    Value::String(s) => !s.is_empty(),
                    _ => true,
                };
                if non_empty {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        format!("未声明 secretOperations.{sec_key}=set 时不得传入密钥值"),
                    ));
                }
            }
        }
    }

    let lookup_id = instance_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            incoming
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });

    let existing_obj = lookup_id
        .and_then(|id| {
            list.iter()
                .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
                .and_then(Value::as_object)
                .cloned()
        })
        .unwrap_or_default();

    let mut kind = incoming
        .get("type")
        .and_then(Value::as_str)
        .or_else(|| existing_obj.get("type").and_then(Value::as_str))
        .unwrap_or("")
        .trim()
        .to_string();
    if let Some(id) = lookup_id {
        if let Some(fixed) = builtin_translation_type(id) {
            kind = fixed.to_string();
        }
    }
    if content::adapter_spec(&kind).is_none() {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            "服务实例缺少有效的协议类型",
        ));
    }

    let previous_kind = existing_obj
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("");
    let crosses_deeplx = previous_kind != kind && (previous_kind == "deeplx" || kind == "deeplx");

    let mut target = existing_obj.clone();
    if crosses_deeplx {
        for key in ["baseUrl", "endpoint", "apiEndpoint"] {
            target.remove(key);
        }
    }
    for (k, v) in incoming {
        if ALL_SENSITIVE_KEYS.contains(&k.as_str()) {
            continue;
        }
        target.insert(k.clone(), v.clone());
    }
    if let Some(id) = lookup_id {
        target.insert("id".to_string(), Value::String(id.to_string()));
    }
    target.insert("type".to_string(), Value::String(kind));

    for &sec_key in PROVIDER_SECRET_FIELDS {
        let op = ops.get(sec_key).copied().unwrap_or(SecretOperation::Keep);
        match op {
            SecretOperation::Keep if crosses_deeplx && sec_key == "apiKey" => {
                target.remove(sec_key);
            }
            SecretOperation::Keep => {
                if let Some(prev_val) = existing_obj.get(sec_key) {
                    target.insert(sec_key.to_string(), prev_val.clone());
                }
            }
            SecretOperation::Set => {
                let Some(Value::String(new_secret)) = incoming.get(sec_key) else {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        format!("secretOperations.{sec_key}=set 必须提供非空字符串值"),
                    ));
                };
                if new_secret.trim().is_empty() {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        format!("secretOperations.{sec_key}=set 密钥不能为空"),
                    ));
                }
                target.insert(sec_key.to_string(), Value::String(new_secret.clone()));
            }
            SecretOperation::Clear => {
                target.insert(sec_key.to_string(), Value::String(String::new()));
            }
        }
    }

    Ok(Value::Object(target))
}

pub async fn test_browser_provider_at(
    settings_path: &Path,
    body: &str,
) -> Result<Value, BrowserHttpError> {
    if body.len() > MAX_REQUEST_BYTES {
        return Err(BrowserHttpError::new(
            413,
            "payload_too_large",
            "测试请求体超过上限",
        ));
    }
    let req: BrowserProviderTestRequest = serde_json::from_str(body)
        .map_err(|e| BrowserHttpError::new(400, "bad_request", format!("请求体 JSON 无效：{e}")))?;

    let (provider, mut network) = {
        let _guard =
            lock_settings_io().map_err(|e| BrowserHttpError::new(500, "store_error", e))?;
        let settings = load_settings_hydrated_from_path(settings_path)
            .map_err(|e| BrowserHttpError::new(500, "store_error", e))?;
        let provider = resolve_provider_for_test(
            &settings,
            req.instance_id.as_deref(),
            req.value.as_ref(),
            req.secret_operations.as_ref(),
        )?;
        let network = crate::net::network_from_value(&settings.network);
        (provider, network)
    };

    if let Some(ms) = provider.get("timeoutMs").and_then(Value::as_u64) {
        network.timeout_ms = ms.clamp(1000, 60_000);
    }

    let outcome = tokio::time::timeout(
        Duration::from_secs(35),
        crate::translate::test_provider_with_output(provider, &network),
    )
    .await
    .map_err(|_| {
        BrowserHttpError::new(
            504,
            "timeout",
            "测试请求超时，请检查接口地址、网络或代理设置",
        )
    })?
    .map_err(|e| BrowserHttpError::new(400, "provider_error", e))?;

    Ok(json!({
        "ok": outcome.ok,
        "latencyMs": outcome.latency_ms,
        "message": outcome.message,
        "text": outcome.translated_text,
        "kind": outcome.kind,
    }))
}

fn apply_provider_order_patch(
    settings: &mut DesktopSettings,
    patch: &BrowserSettingsPatch,
    current_rev: &str,
) -> Result<Option<Map<String, Value>>, BrowserHttpError> {
    if !matches!(
        patch.operation,
        PatchOperation::Reorder | PatchOperation::Set
    ) {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            "providerOrder 仅支持 reorder 或 set 操作",
        ));
    }
    let Some(Value::Array(order_items)) = patch.value.as_ref() else {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            "providerOrder.value 必须为字符串 ID 数组",
        ));
    };
    let mut order_ids = Vec::with_capacity(order_items.len());
    let mut seen = HashSet::with_capacity(order_items.len());
    for item in order_items {
        let Some(id) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                "providerOrder.value 只能包含非空字符串 ID",
            ));
        };
        if !seen.insert(id.to_string()) {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                "providerOrder.value 包含重复 ID",
            ));
        }
        order_ids.push(id.to_string());
    }

    let current_list = settings.providers.as_array().cloned().unwrap_or_default();
    if order_ids.len() != current_list.len() {
        return Err(BrowserHttpError::with_revision(
            409,
            "config_conflict",
            "服务实例列表已变化，排序 ID 数量不匹配",
            current_rev,
        ));
    }
    let mut by_id: HashMap<String, Value> = current_list
        .into_iter()
        .filter_map(|v| {
            let id = v.get("id").and_then(Value::as_str)?.to_string();
            Some((id, v))
        })
        .collect();
    let mut reordered = Vec::with_capacity(order_ids.len());
    for (idx, id) in order_ids.iter().enumerate() {
        let Some(mut item) = by_id.remove(id) else {
            return Err(BrowserHttpError::with_revision(
                409,
                "config_conflict",
                format!("未找到排序中的服务实例：{id}"),
                current_rev,
            ));
        };
        if let Some(obj) = item.as_object_mut() {
            obj.insert("order".to_string(), json!(idx));
        }
        reordered.push(item);
    }
    let first_enabled_id = reordered
        .iter()
        .find(|item| item.get("enabled").and_then(Value::as_bool).unwrap_or(true))
        .and_then(|item| item.get("id").and_then(Value::as_str))
        .map(str::to_string);
    for item in reordered.iter_mut() {
        if let Some(obj) = item.as_object_mut() {
            let is_first = first_enabled_id.as_deref() == obj.get("id").and_then(Value::as_str);
            obj.insert("isDefault".to_string(), Value::Bool(is_first));
        }
    }
    settings.providers = Value::Array(reordered);
    let mut entity = Map::new();
    entity.insert("providerIds".to_string(), json!(order_ids));
    Ok(Some(entity))
}

fn apply_expert_patch(
    settings: &mut DesktopSettings,
    patch: &BrowserSettingsPatch,
    current_rev: &str,
) -> Result<Option<Map<String, Value>>, BrowserHttpError> {
    if patch
        .secret_operations
        .as_ref()
        .is_some_and(|m| !m.is_empty())
    {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            "专家配置不支持 secretOperations",
        ));
    }
    if !settings.experts.is_array() {
        settings.experts = Value::Array(content::builtin_experts());
    }
    match patch.operation {
        PatchOperation::Upsert => {
            let Some(Value::Object(incoming)) = patch.value.as_ref() else {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    "专家 value 必须为对象",
                ));
            };
            for key in incoming.keys() {
                if !ALLOWED_EXPERT_KEYS.contains(&key.as_str()) {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        format!("专家包含不允许的字段：{key}"),
                    ));
                }
            }
            let id = extract_target_id(patch.id.as_deref(), Some(incoming), "专家")?;
            let list = settings.experts.as_array_mut().expect("experts array");
            let existing_pos = list
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str()));
            let existing_obj = existing_pos
                .and_then(|idx| list[idx].as_object().cloned())
                .unwrap_or_default();

            let name = incoming
                .get("name")
                .and_then(Value::as_str)
                .or_else(|| existing_obj.get("name").and_then(Value::as_str))
                .unwrap_or("")
                .trim()
                .to_string();
            let system = incoming
                .get("systemPrompt")
                .and_then(Value::as_str)
                .or_else(|| existing_obj.get("systemPrompt").and_then(Value::as_str))
                .unwrap_or("")
                .trim()
                .to_string();
            let user = incoming
                .get("userPrompt")
                .and_then(Value::as_str)
                .or_else(|| existing_obj.get("userPrompt").and_then(Value::as_str))
                .unwrap_or("")
                .trim()
                .to_string();
            if name.is_empty() || (system.is_empty() && user.is_empty()) {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    "专家名称与提示词不能为空",
                ));
            }
            let overrides = incoming
                .get("directionOverrides")
                .or_else(|| existing_obj.get("directionOverrides"))
                .cloned()
                .unwrap_or_else(|| json!([]));
            if !overrides.is_array() {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    "directionOverrides 必须为数组",
                ));
            }
            let is_builtin = existing_obj
                .get("custom")
                .and_then(Value::as_bool)
                .is_some_and(|c| !c);
            let record = json!({
                "id": id,
                "name": name,
                "category": incoming.get("category").and_then(Value::as_str).or_else(|| existing_obj.get("category").and_then(Value::as_str)).unwrap_or("自定义"),
                "description": incoming.get("description").and_then(Value::as_str).or_else(|| existing_obj.get("description").and_then(Value::as_str)).unwrap_or(""),
                "builtinKey": existing_obj.get("builtinKey").and_then(Value::as_str).unwrap_or(""),
                "enabled": incoming.get("enabled").and_then(Value::as_bool).or_else(|| existing_obj.get("enabled").and_then(Value::as_bool)).unwrap_or(true),
                "custom": !is_builtin,
                "version": existing_obj.get("version").and_then(Value::as_u64).unwrap_or(1),
                "systemPrompt": system,
                "userPrompt": user,
                "directionOverrides": overrides,
            });
            let entity = record.as_object().cloned();
            if let Some(idx) = existing_pos {
                list[idx] = record;
            } else {
                list.push(record);
            }
            Ok(entity)
        }
        PatchOperation::Delete => {
            let id = extract_target_id(
                patch.id.as_deref(),
                patch.value.as_ref().and_then(Value::as_object),
                "专家",
            )?;
            if settings
                .scene_prefs
                .get("defaultExpertId")
                .and_then(Value::as_str)
                == Some(id.as_str())
            {
                return Err(BrowserHttpError::with_revision(
                    409,
                    "config_conflict",
                    "该专家当前被设为默认专家，请先更改默认专家后再删除",
                    current_rev,
                ));
            }
            let list = settings.experts.as_array_mut().expect("experts array");
            let Some(pos) = list
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str()))
            else {
                return Err(BrowserHttpError::with_revision(
                    404,
                    "not_found",
                    "未找到要删除的专家",
                    current_rev,
                ));
            };
            if list[pos].get("custom").and_then(Value::as_bool) == Some(false) {
                return Err(BrowserHttpError::with_revision(
                    409,
                    "config_conflict",
                    "内置专家不能删除，可将其停用",
                    current_rev,
                ));
            }
            list.remove(pos);
            Ok(None)
        }
        _ => Err(BrowserHttpError::new(
            400,
            "bad_request",
            "expert 仅支持 upsert 或 delete 操作",
        )),
    }
}

fn apply_glossary_patch(
    settings: &mut DesktopSettings,
    patch: &BrowserSettingsPatch,
    current_rev: &str,
) -> Result<Option<Map<String, Value>>, BrowserHttpError> {
    if patch
        .secret_operations
        .as_ref()
        .is_some_and(|m| !m.is_empty())
    {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            "术语库不支持 secretOperations",
        ));
    }
    if !settings.glossaries.is_array() {
        settings.glossaries = json!([]);
    }
    match patch.operation {
        PatchOperation::Upsert => {
            let Some(Value::Object(incoming)) = patch.value.as_ref() else {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    "术语库 value 必须为对象",
                ));
            };
            for key in incoming.keys() {
                if !ALLOWED_GLOSSARY_KEYS.contains(&key.as_str()) {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        format!("术语库包含不允许的字段：{key}"),
                    ));
                }
            }
            let id = extract_target_id(patch.id.as_deref(), Some(incoming), "术语库")?;
            let list = settings
                .glossaries
                .as_array_mut()
                .expect("glossaries array");
            let existing_pos = list
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str()));
            let existing_obj = existing_pos
                .and_then(|idx| list[idx].as_object().cloned())
                .unwrap_or_default();

            let name = incoming
                .get("name")
                .and_then(Value::as_str)
                .or_else(|| existing_obj.get("name").and_then(Value::as_str))
                .unwrap_or("")
                .trim()
                .to_string();
            if name.is_empty() || name.chars().count() > 128 {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    "术语库名称不能为空且不超过 128 个字符",
                ));
            }
            let raw_entries = incoming
                .get("entries")
                .or_else(|| existing_obj.get("entries"))
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    BrowserHttpError::new(400, "bad_request", "术语库必须包含 entries 数组")
                })?;
            if raw_entries.len() > 2_000 {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    "单次术语库条目数超过上限",
                ));
            }
            let mut clean_entries = Vec::with_capacity(raw_entries.len());
            for (idx, entry) in raw_entries.iter().enumerate() {
                let Some(entry_obj) = entry.as_object() else {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        "术语词条必须为对象",
                    ));
                };
                for k in entry_obj.keys() {
                    if !ALLOWED_GLOSSARY_ENTRY_KEYS.contains(&k.as_str()) {
                        return Err(BrowserHttpError::new(
                            400,
                            "bad_request",
                            format!("术语词条包含不允许的字段：{k}"),
                        ));
                    }
                }
                let source = entry_obj
                    .get("source")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let target = entry_obj
                    .get("target")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let target_lang = entry_obj
                    .get("targetLang")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                if source.is_empty() || target.is_empty() || target_lang.is_empty() {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        "术语词条必须包含原文、译文与目标语言",
                    ));
                }
                let entry_id = entry_obj
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("entry-{}-{}", idx + 1, id));
                clean_entries.push(json!({
                    "id": entry_id,
                    "source": source,
                    "target": target,
                    "sourceLang": entry_obj.get("sourceLang").and_then(Value::as_str).unwrap_or("").trim(),
                    "targetLang": target_lang,
                    "enabled": entry_obj.get("enabled").and_then(Value::as_bool).unwrap_or(true),
                    "note": entry_obj.get("note").and_then(Value::as_str).unwrap_or(""),
                }));
            }

            let record = json!({
                "id": id,
                "name": name,
                "enabled": incoming.get("enabled").and_then(Value::as_bool).or_else(|| existing_obj.get("enabled").and_then(Value::as_bool)).unwrap_or(true),
                "version": existing_obj.get("version").and_then(Value::as_u64).unwrap_or(1),
                "order": incoming.get("order").and_then(Value::as_u64).or_else(|| existing_obj.get("order").and_then(Value::as_u64)).unwrap_or(list.len() as u64),
                "entries": clean_entries,
            });
            let entity = record.as_object().cloned();
            if let Some(idx) = existing_pos {
                list[idx] = record;
            } else {
                list.push(record);
            }
            Ok(entity)
        }
        PatchOperation::Delete => {
            let id = extract_target_id(
                patch.id.as_deref(),
                patch.value.as_ref().and_then(Value::as_object),
                "术语库",
            )?;
            let referenced = settings
                .scene_prefs
                .get("defaultGlossaryIds")
                .and_then(Value::as_array)
                .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some(id.as_str())));
            if referenced {
                return Err(BrowserHttpError::with_revision(
                    409,
                    "config_conflict",
                    "该术语库仍被默认术语库引用，请先解除引用后再删除",
                    current_rev,
                ));
            }
            let list = settings
                .glossaries
                .as_array_mut()
                .expect("glossaries array");
            let before = list.len();
            list.retain(|item| item.get("id").and_then(Value::as_str) != Some(id.as_str()));
            if list.len() == before {
                return Err(BrowserHttpError::with_revision(
                    404,
                    "not_found",
                    "未找到要删除的术语库",
                    current_rev,
                ));
            }
            Ok(None)
        }
        _ => Err(BrowserHttpError::new(
            400,
            "bad_request",
            "glossary 仅支持 upsert 或 delete 操作",
        )),
    }
}

fn validate_and_merge_translate_prefs(
    current: &mut Map<String, Value>,
    patch_obj: &Map<String, Value>,
) -> Result<(), BrowserHttpError> {
    for (k, v) in patch_obj {
        if !ALLOWED_TRANSLATE_PREF_KEYS.contains(&k.as_str()) {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                format!("translatePrefs 包含不允许的字段：{k}"),
            ));
        }
        match k.as_str() {
            "autoDetectSource"
            | "selectionTranslate"
            | "screenshotAutoTranslate"
            | "cleanLineBreaks"
            | "autoCopyTranslation"
            | "inputAutoTranslate"
            | "clipboardListen" => {
                if !v.is_boolean() {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        format!("translatePrefs.{k} 必须为布尔值"),
                    ));
                }
            }
            "sourceLang" | "primaryTargetLang" | "secondaryTargetLang" => {
                let Some(s) = v.as_str() else {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        format!("translatePrefs.{k} 必须为字符串"),
                    ));
                };
                if s.trim().is_empty() || s.len() > 32 {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        format!("translatePrefs.{k} 取值无效"),
                    ));
                }
            }
            "reading" => {
                if !v.is_object() {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        "translatePrefs.reading 必须为对象",
                    ));
                }
            }
            _ => {}
        }
        current.insert(k.clone(), v.clone());
    }
    Ok(())
}

fn validate_and_merge_scene_prefs(
    current: &mut Map<String, Value>,
    patch_obj: &Map<String, Value>,
    providers: &Value,
    experts: &Value,
    glossaries: &Value,
    current_rev: &str,
) -> Result<(), BrowserHttpError> {
    let provider_ids: HashSet<&str> = providers
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("id").and_then(Value::as_str))
                .collect()
        })
        .unwrap_or_default();
    let expert_ids: HashSet<&str> = experts
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("id").and_then(Value::as_str))
                .collect()
        })
        .unwrap_or_default();
    let glossary_ids: HashSet<&str> = glossaries
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("id").and_then(Value::as_str))
                .collect()
        })
        .unwrap_or_default();

    for (k, v) in patch_obj {
        if !ALLOWED_SCENE_PREF_KEYS.contains(&k.as_str()) {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                format!("scenePrefs 包含不允许的字段：{k}"),
            ));
        }
        match k.as_str() {
            "inputInstanceIds" | "selectionInstanceIds" | "screenshotInstanceIds" => match v {
                Value::Null => {}
                Value::Array(items) => {
                    for item in items {
                        let Some(id) = item.as_str() else {
                            return Err(BrowserHttpError::new(
                                400,
                                "bad_request",
                                format!("scenePrefs.{k} 只能包含字符串 ID"),
                            ));
                        };
                        if !provider_ids.contains(id) {
                            return Err(BrowserHttpError::with_revision(
                                409,
                                "config_conflict",
                                format!("场景设置引用的服务实例不存在：{id}"),
                                current_rev,
                            ));
                        }
                    }
                }
                _ => {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        format!("scenePrefs.{k} 必须为数组或 null"),
                    ))
                }
            },
            "defaultExpertId" => match v {
                Value::Null => {}
                Value::String(id) if id.trim().is_empty() => {}
                Value::String(id) => {
                    if !expert_ids.contains(id.as_str()) {
                        return Err(BrowserHttpError::with_revision(
                            409,
                            "config_conflict",
                            format!("默认专家不存在：{id}"),
                            current_rev,
                        ));
                    }
                }
                _ => {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        "scenePrefs.defaultExpertId 必须为字符串或 null",
                    ))
                }
            },
            "defaultGlossaryIds" => {
                let Some(items) = v.as_array() else {
                    return Err(BrowserHttpError::new(
                        400,
                        "bad_request",
                        "scenePrefs.defaultGlossaryIds 必须为数组",
                    ));
                };
                for item in items {
                    let Some(id) = item.as_str() else {
                        return Err(BrowserHttpError::new(
                            400,
                            "bad_request",
                            "scenePrefs.defaultGlossaryIds 只能包含字符串 ID",
                        ));
                    };
                    if !glossary_ids.contains(id) {
                        return Err(BrowserHttpError::with_revision(
                            409,
                            "config_conflict",
                            format!("默认术语库不存在：{id}"),
                            current_rev,
                        ));
                    }
                }
            }
            _ => {}
        }
        current.insert(k.clone(), v.clone());
    }
    Ok(())
}

fn apply_preferences_patch(
    settings: &mut DesktopSettings,
    patch: &BrowserSettingsPatch,
    current_rev: &str,
) -> Result<Option<Map<String, Value>>, BrowserHttpError> {
    if !matches!(
        patch.operation,
        PatchOperation::Set | PatchOperation::Upsert
    ) {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            "preferences 仅支持 set 或 upsert 操作",
        ));
    }
    if patch
        .secret_operations
        .as_ref()
        .is_some_and(|m| !m.is_empty())
    {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            "偏好设置不支持 secretOperations",
        ));
    }
    let Some(Value::Object(incoming)) = patch.value.as_ref() else {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            "preferences.value 必须为对象",
        ));
    };

    let mut tx_prefs = settings
        .translate_prefs
        .as_object()
        .cloned()
        .unwrap_or_else(default_translate_prefs_map);
    let mut sc_prefs = settings
        .scene_prefs
        .as_object()
        .cloned()
        .unwrap_or_else(|| {
            content::default_scene()
                .as_object()
                .cloned()
                .unwrap_or_default()
        });

    let has_nested = incoming.contains_key("translatePrefs")
        || incoming.contains_key("scenePrefs")
        || incoming.contains_key("browserPrefs");
    if has_nested {
        for k in incoming.keys() {
            if k != "translatePrefs" && k != "scenePrefs" && k != "browserPrefs" {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    format!("preferences.value 包含未知顶层字段：{k}"),
                ));
            }
        }
        if let Some(tp_val) = incoming.get("translatePrefs") {
            let Some(tp_obj) = tp_val.as_object() else {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    "translatePrefs 必须为对象",
                ));
            };
            validate_and_merge_translate_prefs(&mut tx_prefs, tp_obj)?;
        }
        if let Some(sp_val) = incoming.get("scenePrefs") {
            let Some(sp_obj) = sp_val.as_object() else {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    "scenePrefs 必须为对象",
                ));
            };
            validate_and_merge_scene_prefs(
                &mut sc_prefs,
                sp_obj,
                &settings.providers,
                &settings.experts,
                &settings.glossaries,
                current_rev,
            )?;
        }
        if let Some(bp_val) = incoming.get("browserPrefs") {
            settings.browser_prefs = Value::Object(validate_browser_prefs(bp_val)?);
        }
    } else {
        if incoming.is_empty() {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                "preferences.value 不能为空对象",
            ));
        }
        let mut tp_sub = Map::new();
        let mut sp_sub = Map::new();
        for (k, v) in incoming {
            if ALLOWED_TRANSLATE_PREF_KEYS.contains(&k.as_str()) {
                tp_sub.insert(k.clone(), v.clone());
            } else if ALLOWED_SCENE_PREF_KEYS.contains(&k.as_str()) {
                sp_sub.insert(k.clone(), v.clone());
            } else {
                return Err(BrowserHttpError::new(
                    400,
                    "bad_request",
                    format!("preferences.value 包含不允许的字段：{k}"),
                ));
            }
        }
        if !tp_sub.is_empty() {
            validate_and_merge_translate_prefs(&mut tx_prefs, &tp_sub)?;
        }
        if !sp_sub.is_empty() {
            validate_and_merge_scene_prefs(
                &mut sc_prefs,
                &sp_sub,
                &settings.providers,
                &settings.experts,
                &settings.glossaries,
                current_rev,
            )?;
        }
    }

    settings.translate_prefs = Value::Object(tx_prefs.clone());
    settings.scene_prefs = Value::Object(sc_prefs.clone());

    let mut entity = Map::new();
    entity.insert("translatePrefs".to_string(), Value::Object(tx_prefs));
    entity.insert("scenePrefs".to_string(), Value::Object(sc_prefs));
    Ok(Some(entity))
}

pub fn apply_settings_patch_at(
    path: &Path,
    app: Option<&AppHandle>,
    connection_id: &str,
    if_match: Option<&str>,
    raw_body: &str,
) -> Result<BrowserMutationResult, BrowserHttpError> {
    if raw_body.len() > MAX_REQUEST_BYTES {
        return Err(BrowserHttpError::new(
            413,
            "payload_too_large",
            "设置写入载荷超过 64 KiB 上限",
        ));
    }
    let patch: BrowserSettingsPatch = serde_json::from_str(raw_body)
        .map_err(|err| BrowserHttpError::new(400, "bad_request", format!("请求格式无效：{err}")))?;
    patch
        .validate()
        .map_err(|msg| BrowserHttpError::new(400, "bad_request", msg))?;
    if !patch
        .mutation_id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            "mutationId 仅允许字母、数字、下划线与连字符",
        ));
    }

    let payload_hash = canonical_patch_hash(&patch);
    let _io_guard =
        lock_settings_io().map_err(|msg| BrowserHttpError::new(500, "store_error", msg))?;
    let mut settings = load_settings_hydrated_from_path(path)
        .map_err(|msg| BrowserHttpError::new(500, "store_error", msg))?;
    let current_rev = settings.config_revision.clone();
    let current_gen = current_revision_generation();

    // 幂等检查：同一连接与世代下的相同 mutationId
    {
        let mut ledger = mutation_ledger()
            .lock()
            .map_err(|_| BrowserHttpError::new(500, "store_error", "幂等记录不可用"))?;
        prune_mutations(&mut ledger, &current_gen);
        if let Some(existing) = ledger.get(&(connection_id.to_string(), patch.mutation_id.clone()))
        {
            if existing.payload_hash == payload_hash {
                return Ok(existing.result.clone());
            }
            return Err(BrowserHttpError::with_revision(
                409,
                "mutation_conflict",
                "同一 mutationId 已绑定不同的配置修改载荷",
                &current_rev,
            ));
        }
    }

    let expected_rev = parse_if_match(if_match, &current_rev)?;
    if expected_rev != current_rev {
        return Err(BrowserHttpError::with_revision(
            412,
            "revision_conflict",
            "配置修订已变化，请读取最新配置后再提交",
            &current_rev,
        ));
    }

    let entity = match patch.kind {
        PatchKind::Provider => apply_provider_patch(&mut settings, &patch, &current_rev)?,
        PatchKind::ProviderOrder => {
            apply_provider_order_patch(&mut settings, &patch, &current_rev)?
        }
        PatchKind::Expert => apply_expert_patch(&mut settings, &patch, &current_rev)?,
        PatchKind::Glossary => apply_glossary_patch(&mut settings, &patch, &current_rev)?,
        PatchKind::Preferences => apply_preferences_patch(&mut settings, &patch, &current_rev)?,
    };

    let next_rev = write_settings_with_new_revision(path, &mut settings)
        .map_err(|msg| BrowserHttpError::new(500, "store_error", msg))?;

    let result = BrowserMutationResult {
        mutation_id: patch.mutation_id.clone(),
        config_revision: next_rev,
        status: "applied".to_string(),
        entity,
    };

    if let Ok(mut ledger) = mutation_ledger().lock() {
        prune_mutations(&mut ledger, &current_gen);
        ledger.insert(
            (connection_id.to_string(), patch.mutation_id),
            MutationRecord {
                generation: current_gen,
                connection_id: connection_id.to_string(),
                payload_hash,
                result: result.clone(),
                created_at: Instant::now(),
            },
        );
    }

    if let Some(app) = app {
        let _ = app.emit(
            "desktop-settings-changed",
            desktop_settings_changed_notification(&settings),
        );
    }

    Ok(result)
}

pub fn get_mutation_at(
    path: &Path,
    connection_id: &str,
    mutation_id: &str,
) -> Result<BrowserMutationResult, BrowserHttpError> {
    let trimmed = mutation_id.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(BrowserHttpError::new(400, "bad_request", "mutationId 无效"));
    }
    let current_rev = {
        let _guard =
            lock_settings_io().map_err(|msg| BrowserHttpError::new(500, "store_error", msg))?;
        load_settings_hydrated_from_path(path)
            .map(|s| s.config_revision)
            .unwrap_or_default()
    };
    let current_gen = current_revision_generation();
    let mut ledger = mutation_ledger()
        .lock()
        .map_err(|_| BrowserHttpError::new(500, "store_error", "幂等记录不可用"))?;
    prune_mutations(&mut ledger, &current_gen);
    if let Some(rec) = ledger.get(&(connection_id.to_string(), trimmed.to_string())) {
        if rec.connection_id == connection_id && rec.generation == current_gen {
            return Ok(rec.result.clone());
        }
    }
    Err(BrowserHttpError::with_revision(
        404,
        "mutation_not_found",
        "未找到该配置修改记录",
        current_rev,
    ))
}

#[cfg(test)]
mod builtin_provider_tests {
    use super::*;

    #[test]
    fn builtin_translation_cannot_be_deleted_or_retyped() {
        let mut settings = DesktopSettings::default();
        settings.providers = json!([{
            "id": "builtin-google",
            "type": "google-free",
            "name": "谷歌翻译",
            "enabled": true,
            "builtin": true
        }]);
        let delete = BrowserSettingsPatch {
            mutation_id: "mut_delete_builtin".into(),
            kind: PatchKind::Provider,
            operation: PatchOperation::Delete,
            id: Some("builtin-google".into()),
            value: None,
            secret_operations: None,
        };
        let err = apply_provider_patch(&mut settings, &delete, "rev").unwrap_err();
        assert_eq!(err.status, 409);
        assert_eq!(err.message, "内置服务不能删除");
        assert_eq!(settings.providers.as_array().unwrap().len(), 1);

        let upsert = BrowserSettingsPatch {
            mutation_id: "mut_retype_builtin".into(),
            kind: PatchKind::Provider,
            operation: PatchOperation::Upsert,
            id: Some("builtin-google".into()),
            value: Some(json!({
                "id": "builtin-google",
                "type": "openai",
                "name": "谷歌翻译",
                "enabled": false
            })),
            secret_operations: None,
        };
        apply_provider_patch(&mut settings, &upsert, "rev").unwrap();
        assert_eq!(settings.providers[0]["type"], "google-free");
        assert_eq!(settings.providers[0]["enabled"], false);
        assert_eq!(settings.providers[0]["builtin"], true);
    }

    #[test]
    fn deeplx_provider_projects_endpoint_and_redacts_optional_api_key() {
        let redacted = redact_provider(&json!({
            "id": "deeplx-local",
            "type": "deeplx",
            "name": "本地 DeepLX",
            "endpoint": "http://127.0.0.1:1188/translate",
            "apiKey": "secret-token"
        }))
        .expect("provider object");

        assert_eq!(redacted["type"], "deeplx");
        assert_eq!(redacted["endpoint"], "http://127.0.0.1:1188/translate");
        assert_eq!(redacted["secretFields"]["apiKey"], true);
        assert!(redacted.get("apiKey").is_none());
    }

    #[test]
    fn deeplx_provider_patch_preserves_optional_token_without_projecting_it() {
        let mut settings = DesktopSettings::default();
        let create = BrowserSettingsPatch {
            mutation_id: "mut_deeplx_create".into(),
            kind: PatchKind::Provider,
            operation: PatchOperation::Upsert,
            id: Some("deeplx-shared".into()),
            value: Some(json!({
                "id": "deeplx-shared",
                "type": "deeplx",
                "name": "共享 DeepLX",
                "endpoint": "http://127.0.0.1:1188/translate",
                "enabled": true
            })),
            secret_operations: Some(std::collections::BTreeMap::from([(
                "apiKey".into(),
                SecretOperation::Keep,
            )])),
        };
        let created = apply_provider_patch(&mut settings, &create, "rev").unwrap();
        assert_eq!(created.as_ref().unwrap()["secretFields"]["apiKey"], false);
        assert!(settings.providers[0].get("apiKey").is_none());

        let set = BrowserSettingsPatch {
            mutation_id: "mut_deeplx_set".into(),
            kind: PatchKind::Provider,
            operation: PatchOperation::Upsert,
            id: Some("deeplx-shared".into()),
            value: Some(json!({
                "id": "deeplx-shared",
                "type": "deeplx",
                "name": "共享 DeepLX",
                "endpoint": "http://127.0.0.1:1188/translate",
                "apiKey": "token-value"
            })),
            secret_operations: Some(std::collections::BTreeMap::from([(
                "apiKey".into(),
                SecretOperation::Set,
            )])),
        };
        let projected = apply_provider_patch(&mut settings, &set, "rev").unwrap();
        assert_eq!(projected.as_ref().unwrap()["secretFields"]["apiKey"], true);
        assert_eq!(settings.providers[0]["apiKey"], "token-value");

        let keep = BrowserSettingsPatch {
            mutation_id: "mut_deeplx_keep".into(),
            kind: PatchKind::Provider,
            operation: PatchOperation::Upsert,
            id: Some("deeplx-shared".into()),
            value: Some(json!({
                "id": "deeplx-shared",
                "type": "deeplx",
                "name": "共享 DeepLX",
                "endpoint": "https://translate.example.test/translate"
            })),
            secret_operations: Some(std::collections::BTreeMap::from([(
                "apiKey".into(),
                SecretOperation::Keep,
            )])),
        };
        let kept = apply_provider_patch(&mut settings, &keep, "rev").unwrap();
        assert_eq!(
            kept.as_ref().unwrap()["endpoint"],
            "https://translate.example.test/translate"
        );
        assert_eq!(kept.as_ref().unwrap()["secretFields"]["apiKey"], true);
        assert_eq!(settings.providers[0]["apiKey"], "token-value");
    }

    #[test]
    fn switching_from_deeplx_removes_its_endpoint_from_other_protocols() {
        for target_type in ["azure-translator", "google-translate"] {
            let mut settings = DesktopSettings::default();
            settings.providers = json!([{
                "id": "deeplx-switch",
                "type": "deeplx",
                "name": "DeepLX",
                "endpoint": "https://deep.example.test/translate",
                "apiKey": "old-deeplx-token"
            }]);
            let patch = BrowserSettingsPatch {
                mutation_id: format!("mut_deeplx_to_{target_type}"),
                kind: PatchKind::Provider,
                operation: PatchOperation::Upsert,
                id: Some("deeplx-switch".into()),
                value: Some(json!({
                    "id": "deeplx-switch",
                    "type": target_type,
                    "name": target_type,
                    "enabled": true,
                    "apiKey": "new-provider-token"
                })),
                secret_operations: Some(std::collections::BTreeMap::from([(
                    "apiKey".into(),
                    SecretOperation::Set,
                )])),
            };

            apply_provider_patch(&mut settings, &patch, "rev").unwrap();
            let provider = &settings.providers[0];
            assert!(provider.get("baseUrl").is_none());
            assert!(provider.get("endpoint").is_none());
            assert!(provider.get("apiEndpoint").is_none());
            assert_eq!(provider["apiKey"], "new-provider-token");
        }
    }

    #[test]
    fn switching_to_deeplx_removes_ai_base_url_and_updates_endpoint_identity() {
        let mut settings = DesktopSettings::default();
        settings.providers = json!([{
            "id": "ai-switch",
            "type": "openai",
            "name": "OpenAI",
            "baseUrl": "https://api.example.test/v1",
            "model": "gpt-test",
            "apiKey": "old-ai-token"
        }]);
        let create = BrowserSettingsPatch {
            mutation_id: "mut_ai_to_deeplx".into(),
            kind: PatchKind::Provider,
            operation: PatchOperation::Upsert,
            id: Some("ai-switch".into()),
            value: Some(json!({
                "id": "ai-switch",
                "type": "deeplx",
                "name": "DeepLX",
                "endpoint": "https://deep.example.test/translate"
            })),
            secret_operations: Some(std::collections::BTreeMap::from([(
                "apiKey".into(),
                SecretOperation::Keep,
            )])),
        };
        apply_provider_patch(&mut settings, &create, "rev").unwrap();
        assert!(settings.providers[0].get("baseUrl").is_none());
        assert!(settings.providers[0].get("apiKey").is_none());
        assert_eq!(
            crate::content::endpoint_of(&settings.providers[0]),
            "https://deep.example.test/translate"
        );
        let experts = json!([]);
        let glossaries = json!([]);
        let before_update = crate::content::prepare_task(crate::content::PrepareArgs {
            experts: &experts,
            glossaries: &glossaries,
            expert_id: None,
            glossary_ids: &[],
            instance: &settings.providers[0],
            text: "Hello",
            source_lang: "en",
            target_lang: "zh-CN",
            context: None,
        })
        .cache_material;

        let update = BrowserSettingsPatch {
            mutation_id: "mut_deeplx_endpoint_update".into(),
            kind: PatchKind::Provider,
            operation: PatchOperation::Upsert,
            id: Some("ai-switch".into()),
            value: Some(json!({
                "id": "ai-switch",
                "type": "deeplx",
                "name": "DeepLX",
                "endpoint": "https://other.example.test/translate"
            })),
            secret_operations: None,
        };
        apply_provider_patch(&mut settings, &update, "rev").unwrap();
        assert_eq!(
            crate::content::endpoint_of(&settings.providers[0]),
            "https://other.example.test/translate"
        );
        let after_update = crate::content::prepare_task(crate::content::PrepareArgs {
            experts: &experts,
            glossaries: &glossaries,
            expert_id: None,
            glossary_ids: &[],
            instance: &settings.providers[0],
            text: "Hello",
            source_lang: "en",
            target_lang: "zh-CN",
            context: None,
        })
        .cache_material;
        assert_ne!(before_update, after_update);
    }

    #[test]
    fn browser_preferences_reject_unknown_sensitive_fields() {
        let valid = json!({
            "selectionIcon": true,
            "contextMenu": true,
            "pageScope": "page",
            "displayMode": "bilingual",
            "theme": "system",
            "disabledSites": [],
            "reading": { "emphasis": "sideline", "fontScale": 1, "lineHeight": 1.6, "paragraphGap": 0.5, "textColor": "", "fontWeight": 400, "italic": false, "fontFamily": "" },
            "autoTranslate": false,
            "alwaysLanguages": [],
            "neverLanguages": [],
            "siteRules": [],
            "pageScene": { "instanceId": "", "expertId": "", "glossaryIds": [], "sourceLang": "", "targetLang": "" },
            "selectionScene": { "instanceId": "", "expertId": "", "glossaryIds": [], "sourceLang": "", "targetLang": "" },
            "behavior": { "floatTop": 160, "floatHiddenSites": [] }
        });
        assert!(validate_browser_prefs(&valid).is_ok());
        assert!(validate_browser_prefs(&json!({ "token": "secret" })).is_err());
        assert!(validate_browser_prefs(&json!({ "behavior": { "token": "secret" } })).is_err());
        assert!(validate_browser_prefs(
            &json!({ "behavior": { "hoverInstanceId": { "token": "secret" } } })
        )
        .is_err());
        assert!(validate_browser_prefs(&json!({ "theme": "invalid" })).is_err());
        assert!(validate_browser_prefs(&json!({ "reading": { "emphasis": "none" } })).is_err());
        assert!(validate_browser_prefs(&json!({ "disabledSites": [true] })).is_err());
    }

    #[test]
    fn browser_preferences_validate_extended_rule_and_behavior_fields() {
        let valid = json!({
            "siteRules": [{
                "host": "example.com",
                "excludeSelectors": [".sidebar", "nav"]
            }],
            "behavior": {
                "aiContext": true,
                "subtitleMergeFragments": true,
                "subtitleDialogueOnly": false,
                "privacyMask": true
            }
        });
        assert!(validate_browser_prefs(&valid).is_ok());
        assert!(
            validate_browser_prefs(&json!({ "siteRules": [{ "excludeSelectors": [123] }] }))
                .is_err()
        );
        assert!(validate_browser_prefs(&json!({ "behavior": { "aiContext": "yes" } })).is_err());
        assert!(validate_browser_prefs(&json!({ "behavior": { "privacyMask": 1 } })).is_err());
        assert!(
            validate_browser_prefs(&json!({ "behavior": { "subtitleDialogueOnly": "no" } }))
                .is_err()
        );
    }

    #[test]
    fn resolve_provider_for_test_supports_disabled_instances_and_unsaved_drafts() {
        let mut settings = DesktopSettings::default();
        settings.providers = json!([
            {
                "id": "prov-disabled-1",
                "name": "OpenRouter",
                "type": "openai",
                "enabled": false,
                "baseUrl": "https://openrouter.ai/api/v1",
                "model": "free-model",
                "apiKey": "sk-saved-secret"
            }
        ]);

        // 1. 停用服务可直接通过 instanceId 解析并保留密钥
        let resolved_disabled =
            resolve_provider_for_test(&settings, Some("prov-disabled-1"), None, None)
                .expect("disabled provider must be testable");
        assert_eq!(resolved_disabled["enabled"], false);
        assert_eq!(resolved_disabled["apiKey"], "sk-saved-secret");

        // 2. 编辑草稿 keep 保留已存密钥并应用未保存的新模型/端点
        let keep_ops = std::collections::BTreeMap::from([("apiKey".into(), SecretOperation::Keep)]);
        let draft_keep = json!({
            "id": "prov-disabled-1",
            "name": "OpenRouter",
            "type": "openai",
            "enabled": false,
            "baseUrl": "https://openrouter.ai/api/v1",
            "model": "new-draft-model"
        });
        let merged_keep = resolve_provider_for_test(
            &settings,
            Some("prov-disabled-1"),
            Some(&draft_keep),
            Some(&keep_ops),
        )
        .expect("draft with keep secret");
        assert_eq!(merged_keep["model"], "new-draft-model");
        assert_eq!(merged_keep["apiKey"], "sk-saved-secret");

        // 3. 新建草稿 set 覆盖密钥；未声明 set 时夹带密钥被拒绝
        let set_ops = std::collections::BTreeMap::from([("apiKey".into(), SecretOperation::Set)]);
        let draft_set = json!({
            "id": "prov-new-1",
            "name": "New Service",
            "type": "openai",
            "enabled": false,
            "baseUrl": "https://api.example.com/v1",
            "model": "gpt-4o-mini",
            "apiKey": "sk-fresh-draft"
        });
        let merged_set =
            resolve_provider_for_test(&settings, None, Some(&draft_set), Some(&set_ops))
                .expect("new draft with set secret");
        assert_eq!(merged_set["apiKey"], "sk-fresh-draft");

        assert!(
            resolve_provider_for_test(&settings, None, Some(&draft_set), Some(&keep_ops)).is_err()
        );
    }
}
