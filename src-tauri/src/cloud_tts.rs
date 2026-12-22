//! Azure Speech cloud text-to-speech integration.
//!
//! Official interface reference (2026-10-28):
//! - POST https://{region}.tts.speech.microsoft.com/cognitiveservices/v1
//! - Header: Ocp-Apim-Subscription-Key={apiKey}
//! - Header: Content-Type=application/ssml+xml
//! - Header: X-Microsoft-OutputFormat=audio-24khz-48kbit-rate-mono-mp3
//! - Body SSML: <speak version="1.0" xml:lang="{lang}"><voice name="{voice}">{escaped text}</voice></speak>
//! - Voice list: GET https://{region}.tts.speech.microsoft.com/cognitiveservices/voices/list

use super::SpeechVoice;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CloudTtsConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_provider")]
    pub provider: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub region: String,
    #[serde(default)]
    pub voice: String,
}

fn default_provider() -> String {
    "azure-speech".to_string()
}

impl Default for CloudTtsConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: default_provider(),
            api_key: None,
            region: String::new(),
            voice: String::new(),
        }
    }
}

pub fn extract_cloud_tts_from_values(
    cloud_tts: &Value,
    translate_prefs: &Value,
) -> Option<CloudTtsConfig> {
    if !cloud_tts.is_null() {
        if let Ok(cfg) = serde_json::from_value::<CloudTtsConfig>(cloud_tts.clone()) {
            return Some(cfg);
        }
    }
    if let Some(reading) = translate_prefs.get("reading") {
        if let Some(cloud) = reading.get("cloudTts") {
            if let Ok(cfg) = serde_json::from_value::<CloudTtsConfig>(cloud.clone()) {
                return Some(cfg);
            }
        }
    }
    None
}

pub fn extract_api_key_from_values(cloud_tts: &Value, translate_prefs: &Value) -> Option<String> {
    if let Some(cfg) = extract_cloud_tts_from_values(cloud_tts, translate_prefs) {
        if let Some(key) = cfg.api_key {
            let trimmed = key.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

pub fn azure_tts_endpoint(region: &str) -> Result<String, String> {
    let r = region.trim();
    if r.is_empty() {
        return Err("缺少 Azure Speech 区域配置 (region)".to_string());
    }
    if r.starts_with("http://") || r.starts_with("https://") {
        if r.ends_with("/cognitiveservices/v1") {
            Ok(r.to_string())
        } else {
            Ok(format!("{}/cognitiveservices/v1", r.trim_end_matches('/')))
        }
    } else {
        Ok(format!(
            "https://{r}.tts.speech.microsoft.com/cognitiveservices/v1"
        ))
    }
}

pub fn azure_voices_endpoint(region: &str) -> Result<String, String> {
    let r = region.trim();
    if r.is_empty() {
        return Err("缺少 Azure Speech 区域配置 (region)".to_string());
    }
    if r.starts_with("http://") || r.starts_with("https://") {
        if r.ends_with("/cognitiveservices/voices/list") {
            Ok(r.to_string())
        } else {
            Ok(format!(
                "{}/cognitiveservices/voices/list",
                r.trim_end_matches('/')
            ))
        }
    } else {
        Ok(format!(
            "https://{r}.tts.speech.microsoft.com/cognitiveservices/voices/list"
        ))
    }
}

pub fn xml_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(c),
        }
    }
    out
}

pub fn extract_lang_from_voice(voice: &str) -> String {
    let parts: Vec<&str> = voice.split('-').collect();
    if parts.len() >= 2 {
        format!("{}-{}", parts[0], parts[1])
    } else if !voice.is_empty() {
        parts[0].to_string()
    } else {
        "zh-CN".to_string()
    }
}

pub fn build_ssml(text: &str, voice: &str) -> String {
    let lang = extract_lang_from_voice(voice);
    let escaped = xml_escape(text);
    format!(
        r#"<speak version="1.0" xml:lang="{lang}"><voice name="{voice}">{escaped}</voice></speak>"#
    )
}

pub fn sanitize_key_from_error(msg: &str, key: &str) -> String {
    let mut res = msg.to_string();
    let trimmed = key.trim();
    if !trimmed.is_empty() {
        res = res.replace(trimmed, "[redacted]");
    }
    for needle in [
        "Bearer ",
        "Ocp-Apim-Subscription-Key: ",
        "Ocp-Apim-Subscription-Key ",
        "sk-",
        "Authorization:",
    ] {
        if let Some(idx) = res.find(needle) {
            res = format!("{}[redacted]", &res[..idx]);
        }
    }
    res.chars().take(240).collect()
}

pub fn build_http_client(
    network: Option<&crate::net::NetworkSnapshot>,
    target_url: &str,
) -> Result<reqwest::Client, String> {
    let timeout = Duration::from_secs(15);
    let mut builder = reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(10));

    let is_loopback = if let Ok(parsed) = url::Url::parse(target_url) {
        if let Some(host) = parsed.host_str() {
            host == "127.0.0.1" || host == "localhost" || host == "::1"
        } else {
            false
        }
    } else {
        false
    };

    if is_loopback {
        builder = builder.no_proxy();
    } else if let Some(snap) = network {
        match snap.proxy_mode.as_str() {
            "direct" => {
                builder = builder.no_proxy();
            }
            "custom" => {
                if let Ok(url) = crate::net::custom_proxy_endpoint(snap) {
                    if let Ok(proxy) = reqwest::Proxy::all(&url) {
                        builder = builder.proxy(proxy);
                    }
                }
            }
            _ => {
                if let Some(url) = crate::net::detect_system_proxy() {
                    if let Ok(normalized) = crate::net::parse_proxy_url(&url) {
                        if let Ok(proxy) = reqwest::Proxy::all(&normalized) {
                            builder = builder.proxy(proxy);
                        }
                    }
                }
            }
        }
    }

    builder
        .build()
        .map_err(|e| format!("创建网络客户端失败: {e}"))
}

pub async fn synthesize_speech(
    config: &CloudTtsConfig,
    text: &str,
    network: Option<&crate::net::NetworkSnapshot>,
) -> Result<Vec<u8>, String> {
    let key = config.api_key.as_deref().unwrap_or("").trim();
    if key.is_empty() {
        return Err("缺少 Azure Speech API Key".to_string());
    }

    let url = azure_tts_endpoint(&config.region)?;
    let voice = if config.voice.trim().is_empty() {
        "zh-CN-XiaoxiaoNeural"
    } else {
        config.voice.trim()
    };
    let ssml = build_ssml(text, voice);

    let client = build_http_client(network, &url)?;

    let resp = client
        .post(&url)
        .header("Ocp-Apim-Subscription-Key", key)
        .header("Content-Type", "application/ssml+xml")
        .header(
            "X-Microsoft-OutputFormat",
            "audio-24khz-48kbit-rate-mono-mp3",
        )
        .body(ssml)
        .send()
        .await;

    let resp = match resp {
        Ok(r) => r,
        Err(e) => {
            let net_err = crate::net::classify_reqwest(e);
            return Err(sanitize_key_from_error(&net_err.message, key));
        }
    };

    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Err(format!("Azure Speech 认证失败 ({})", status.as_u16()));
    }
    if !status.is_success() {
        let status_code = status.as_u16();
        let err_body = resp.text().await.unwrap_or_default();
        let sanitized = sanitize_key_from_error(&err_body, key);
        let short_err = sanitized.chars().take(200).collect::<String>();
        return Err(format!(
            "Azure Speech 请求失败 (HTTP {status_code}): {short_err}"
        ));
    }

    let bytes = resp.bytes().await.map_err(|e| {
        let net_err = crate::net::classify_reqwest(e);
        sanitize_key_from_error(&net_err.message, key)
    })?;

    if bytes.is_empty() {
        return Err("Azure Speech 返回空音频".to_string());
    }

    Ok(bytes.to_vec())
}

pub async fn list_azure_voices(
    config: &CloudTtsConfig,
    network: Option<&crate::net::NetworkSnapshot>,
) -> Result<Vec<SpeechVoice>, String> {
    let key = config.api_key.as_deref().unwrap_or("").trim();
    if key.is_empty() {
        return Err("缺少 Azure Speech API Key".to_string());
    }

    let url = azure_voices_endpoint(&config.region)?;
    let client = build_http_client(network, &url)?;

    let resp = client
        .get(&url)
        .header("Ocp-Apim-Subscription-Key", key)
        .send()
        .await;

    let resp = match resp {
        Ok(r) => r,
        Err(e) => {
            let net_err = crate::net::classify_reqwest(e);
            return Err(sanitize_key_from_error(&net_err.message, key));
        }
    };

    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Err(format!("Azure Speech 认证失败 ({})", status.as_u16()));
    }
    if !status.is_success() {
        let status_code = status.as_u16();
        let err_body = resp.text().await.unwrap_or_default();
        let sanitized = sanitize_key_from_error(&err_body, key);
        let short_err = sanitized.chars().take(200).collect::<String>();
        return Err(format!(
            "获取声音列表失败 (HTTP {status_code}): {short_err}"
        ));
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct AzureVoiceItem {
        name: Option<String>,
        short_name: Option<String>,
        display_name: Option<String>,
        local_name: Option<String>,
        locale: Option<String>,
    }

    let items = resp
        .json::<Vec<AzureVoiceItem>>()
        .await
        .map_err(|e| format!("解析声音列表响应失败: {e}"))?;

    let mut voices = Vec::new();
    for item in items {
        let id = item.short_name.or(item.name).unwrap_or_default();
        if id.is_empty() {
            continue;
        }
        let lang = item.locale.unwrap_or_else(|| extract_lang_from_voice(&id));
        let display = item
            .local_name
            .or(item.display_name)
            .unwrap_or_else(|| id.clone());
        voices.push(SpeechVoice {
            id: id.clone(),
            name: format!("{display} ({id})"),
            language: lang,
        });
    }

    Ok(voices)
}
