//! 浏览器右键单张图片 OCR 识别入口，复用桌面端图片校验、规范化与 OCR 链路。

use super::settings::BrowserHttpError;
use crate::capture::host::{is_cloud_ocr_kind, resolve_ocr_langs};
use crate::desktop_store::{load_settings_hydrated_from_path, lock_settings_io, DesktopSettings};
use crate::media::{extract_base64_payload, inspect_image_header, normalize_import_image_bytes};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, OnceLock};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserImageOcrRequest {
    pub image_data_url: String,
    #[serde(default)]
    pub langs: Vec<String>,
    #[serde(default)]
    pub confirm_cloud_upload: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserImageOcrResult {
    pub text: String,
    pub source: String,
    pub width: u32,
    pub height: u32,
}

pub type BrowserOcrTestExecutor =
    Arc<dyn Fn(&str, &str, bool) -> Result<String, String> + Send + Sync>;

static TEST_BROWSER_OCR_EXECUTOR: OnceLock<Mutex<Option<BrowserOcrTestExecutor>>> = OnceLock::new();

pub fn set_test_browser_ocr_executor(executor: Option<BrowserOcrTestExecutor>) {
    if let Ok(mut guard) = TEST_BROWSER_OCR_EXECUTOR
        .get_or_init(|| Mutex::new(None))
        .lock()
    {
        *guard = executor;
    }
}

fn current_test_browser_ocr_executor() -> Option<BrowserOcrTestExecutor> {
    TEST_BROWSER_OCR_EXECUTOR
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|g| g.clone())
}

enum EffectiveOcrTarget {
    LocalNative,
    Cloud { kind: String, config: Value },
}

fn resolve_effective_ocr_target(settings: &DesktopSettings) -> EffectiveOcrTarget {
    let engine = settings
        .ocr_prefs
        .get("engine")
        .and_then(Value::as_str)
        .unwrap_or("local");
    let default_id = settings
        .ocr_prefs
        .get("defaultInstanceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let enabled: Vec<&Value> = settings
        .ocr_configs
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter(|item| item.get("enabled").and_then(Value::as_bool).unwrap_or(true))
                .collect()
        })
        .unwrap_or_default();

    let picked = if engine == "local" {
        enabled
            .iter()
            .copied()
            .find(|item| item.get("type").and_then(Value::as_str) == Some("local-native"))
            .or_else(|| enabled.first().copied())
    } else if !default_id.is_empty() {
        enabled
            .iter()
            .copied()
            .find(|item| item.get("id").and_then(Value::as_str) == Some(default_id))
            .or_else(|| enabled.first().copied())
    } else {
        enabled.first().copied()
    };

    if let Some(cfg) = picked {
        let kind = cfg
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("local-native");
        if is_cloud_ocr_kind(kind) {
            return EffectiveOcrTarget::Cloud {
                kind: kind.to_string(),
                config: cfg.clone(),
            };
        }
    }
    EffectiveOcrTarget::LocalNative
}

fn default_langs_from_settings(settings: &DesktopSettings, requested: &[String]) -> Vec<String> {
    if !requested.is_empty() {
        return resolve_ocr_langs(Some(requested.to_vec()));
    }
    let pack = settings
        .ocr_prefs
        .get("selectedLanguagePack")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| vec![s.to_string()]);
    resolve_ocr_langs(pack)
}

pub async fn recognize_browser_image_at(
    settings_path: &Path,
    raw_body: &str,
) -> Result<BrowserImageOcrResult, BrowserHttpError> {
    let req: BrowserImageOcrRequest = serde_json::from_str(raw_body).map_err(|err| {
        BrowserHttpError::new(400, "bad_request", format!("OCR 请求格式无效：{err}"))
    })?;
    if req.image_data_url.trim().is_empty() {
        return Err(BrowserHttpError::new(400, "bad_request", "图片数据为空"));
    }

    let bytes = extract_base64_payload(&req.image_data_url)
        .map_err(|msg| BrowserHttpError::new(400, "invalid_image", msg))?;
    let header = inspect_image_header(&bytes).map_err(|msg| {
        let status = if msg.contains("超限") && msg.contains("MiB") {
            413
        } else {
            400
        };
        BrowserHttpError::new(status, "invalid_image", msg)
    })?;

    let test_exec = current_test_browser_ocr_executor();
    let normalized = if test_exec.is_some() {
        crate::media::NormalizedImage {
            image_data_url: req.image_data_url.clone(),
            width: header.width.unwrap_or(1),
            height: header.height.unwrap_or(1),
            mime_type: "image/png".to_string(),
        }
    } else {
        let bytes_owned = bytes.clone();
        tauri::async_runtime::spawn_blocking(move || normalize_import_image_bytes(&bytes_owned))
            .await
            .map_err(|err| {
                BrowserHttpError::new(500, "ocr_failed", format!("图片处理失败：{err}"))
            })?
            .map_err(|msg| BrowserHttpError::new(400, "invalid_image", msg))?
    };

    let settings = {
        let _guard =
            lock_settings_io().map_err(|msg| BrowserHttpError::new(500, "store_error", msg))?;
        load_settings_hydrated_from_path(settings_path)
            .map_err(|msg| BrowserHttpError::new(500, "store_error", msg))?
    };

    let langs = default_langs_from_settings(&settings, &req.langs);
    let target = resolve_effective_ocr_target(&settings);

    match target {
        EffectiveOcrTarget::Cloud { kind, config } => {
            if !req.confirm_cloud_upload {
                return Err(BrowserHttpError::new(
                    428,
                    "cloud_ocr_confirmation_required",
                    "当前客户端配置为云端 OCR，继续将把该图片上传至第三方 OCR 服务，请确认后再识别",
                ));
            }
            let text = if let Some(exec) = test_exec {
                exec(&kind, &normalized.image_data_url, true)
                    .map_err(|msg| BrowserHttpError::new(502, "ocr_failed", msg))?
            } else {
                let network = crate::net::network_from_value(&settings.network);
                let timeout = config
                    .get("timeoutMs")
                    .and_then(Value::as_u64)
                    .unwrap_or_else(|| {
                        if kind == "tencent-cloud" {
                            crate::ocr_cloud::TENCENT_OCR_TIMEOUT_MS
                        } else {
                            crate::ocr_cloud::DEFAULT_OCR_TIMEOUT_MS
                        }
                    });
                let client = crate::ocr_cloud::client_for_ocr(&network, timeout)
                    .map_err(|err| BrowserHttpError::new(502, "ocr_failed", err.message))?;
                let lang = langs.first().map(String::as_str).unwrap_or("zh-Hans");
                let cancel = Arc::new(AtomicBool::new(false));
                crate::ocr_cloud::recognize_ocr(
                    &client,
                    &config,
                    &normalized.image_data_url,
                    lang,
                    "ocr",
                    &cancel,
                )
                .await
                .map_err(|err| BrowserHttpError::new(502, "ocr_failed", err.message))?
            };
            Ok(BrowserImageOcrResult {
                text: text.trim().to_string(),
                source: kind,
                width: normalized.width,
                height: normalized.height,
            })
        }
        EffectiveOcrTarget::LocalNative => {
            let text = if let Some(exec) = test_exec {
                exec("local-native", &normalized.image_data_url, false)
                    .map_err(|msg| BrowserHttpError::new(500, "ocr_failed", msg))?
            } else {
                let data_url = normalized.image_data_url.clone();
                let langs_owned = langs.clone();
                let cancel = Arc::new(AtomicBool::new(false));
                let finished = tauri::async_runtime::spawn_blocking(move || {
                    crate::capture::ocr::recognize_data_url(
                        &data_url,
                        &langs_owned,
                        "ocr".to_string(),
                        0,
                        0,
                        0,
                        cancel,
                    )
                })
                .await
                .map_err(|err| {
                    BrowserHttpError::new(500, "ocr_failed", format!("执行本地 OCR 失败：{err}"))
                })?;
                if !finished.ok && finished.class != "empty" {
                    return Err(BrowserHttpError::new(
                        500,
                        "ocr_failed",
                        finished
                            .error
                            .unwrap_or_else(|| "本地 OCR 识别失败".to_string()),
                    ));
                }
                finished.text
            };
            Ok(BrowserImageOcrResult {
                text: text.trim().to_string(),
                source: "local-native".to_string(),
                width: normalized.width,
                height: normalized.height,
            })
        }
    }
}
