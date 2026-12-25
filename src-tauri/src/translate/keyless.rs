use super::google;
use crate::lang_map;
use crate::net::{send, NetError, PreparedRequest};
use reqwest::{Client, Method};
use serde_json::{json, Value};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

const GOOGLE_FREE_URL: &str = "https://translate.googleapis.com/translate_a/t";
const MICROSOFT_FREE_URL: &str = "https://edge.microsoft.com/translate/translatetext";
const BILIBILI_URL: &str = "https://index-translate.bilibili.com/v1/chat/completions";
const BILIBILI_MODEL: &str = "Index-Translate-35B-A3B";
pub(crate) const BILIBILI_MIN_TIMEOUT_MS: u64 = 30_000;
const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const DEFAULT_SYSTEM: &str =
    "You are a translation engine. Translate the user text. Return only the translation.";
const DEFAULT_USER: &str = "Translate the following text from {{from}} to {{to}}:\n{{text}}";

pub(crate) struct KeylessRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub content_type: &'static str,
}

pub async fn translate_google(
    client: &Client,
    _config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let prepared = prepare_google(text, source_lang, target_lang)?;
    let response = send(client, prepared.into_request(), cancel).await?;
    parse_google(&response.text())
}

pub async fn translate_google_batch(
    client: &Client,
    _config: &Value,
    texts: &[&str],
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<Vec<String>, NetError> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let prepared = prepare_google_batch(texts, source_lang, target_lang)?;
    let response = send(client, prepared.into_request(), cancel).await?;
    parse_google_batch(&response.text(), texts.len())
}

pub async fn translate_microsoft(
    client: &Client,
    _config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let prepared = prepare_microsoft(text, source_lang, target_lang)?;
    let response = send(client, prepared.into_request(), cancel).await?;
    parse_microsoft(&response.text())
}

pub async fn translate_microsoft_batch(
    client: &Client,
    _config: &Value,
    texts: &[&str],
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<Vec<String>, NetError> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let prepared = prepare_microsoft_batch(texts, source_lang, target_lang)?;
    let response = send(client, prepared.into_request(), cancel).await?;
    parse_microsoft_batch(&response.text(), texts.len())
}

pub async fn translate_bilibili(
    client: &Client,
    config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let prepared = prepare_bilibili(config, text, source_lang, target_lang)?;
    let response = send(client, prepared.into_request(), cancel).await?;
    parse_bilibili(&response.text())
}

pub(crate) fn prepare_google(
    text: &str,
    source_lang: &str,
    target_lang: &str,
) -> Result<KeylessRequest, NetError> {
    prepare_google_batch(&[text], source_lang, target_lang)
}

pub(crate) fn prepare_google_batch(
    texts: &[&str],
    source_lang: &str,
    target_lang: &str,
) -> Result<KeylessRequest, NetError> {
    let target =
        lang_map::google_target(target_lang).map_err(|error| NetError::new("protocol", error))?;
    let source = lang_map::google_source(source_lang)
        .map_err(|error| NetError::new("protocol", error))?
        .unwrap_or_else(|| "auto".to_string());
    let body = texts
        .iter()
        .map(|text| format!("q={}", form_encode(text)))
        .collect::<Vec<_>>()
        .join("&")
        .into_bytes();
    Ok(KeylessRequest {
        url: format!(
            "{GOOGLE_FREE_URL}?client=gtx&dt=t&sl={}&tl={}",
            form_encode(&source),
            form_encode(&target)
        ),
        headers: vec![("User-Agent".into(), BROWSER_UA.into())],
        body,
        content_type: "application/x-www-form-urlencoded",
    })
}

pub(crate) fn prepare_microsoft(
    text: &str,
    source_lang: &str,
    target_lang: &str,
) -> Result<KeylessRequest, NetError> {
    prepare_microsoft_batch(&[text], source_lang, target_lang)
}

pub(crate) fn prepare_microsoft_batch(
    texts: &[&str],
    source_lang: &str,
    target_lang: &str,
) -> Result<KeylessRequest, NetError> {
    let target =
        lang_map::azure_target(target_lang).map_err(|error| NetError::new("protocol", error))?;
    let source =
        lang_map::azure_source(source_lang).map_err(|error| NetError::new("protocol", error))?;
    let mut url = format!(
        "{MICROSOFT_FREE_URL}?to={}&isEnterpriseClient=false",
        form_encode(&target)
    );
    if let Some(source) = source {
        url.push_str("&from=");
        url.push_str(&form_encode(&source));
    }
    Ok(KeylessRequest {
        url,
        headers: vec![("User-Agent".into(), BROWSER_UA.into())],
        body: serde_json::to_vec(texts).unwrap_or_default(),
        content_type: "application/json",
    })
}

pub(crate) fn prepare_bilibili(
    config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
) -> Result<KeylessRequest, NetError> {
    let (system, user) = prompts(config, text, source_lang, target_lang);
    let body = json!({
        "model": BILIBILI_MODEL,
        "stream": false,
        "chat_template_kwargs": { "enable_thinking": false },
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user }
        ]
    });
    Ok(KeylessRequest {
        url: BILIBILI_URL.to_string(),
        headers: vec![("User-Agent".into(), BROWSER_UA.into())],
        body: serde_json::to_vec(&body).unwrap_or_default(),
        content_type: "application/json",
    })
}

pub(crate) fn parse_google(body: &str) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "谷歌翻译响应不是有效 JSON"))?;
    let text = google::unescape_html(first_text(&value, 0).trim());
    if text.is_empty() {
        return Err(NetError::new("protocol", "谷歌翻译没有返回译文"));
    }
    Ok(text)
}

pub(crate) fn parse_google_batch(body: &str, expected: usize) -> Result<Vec<String>, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "谷歌翻译响应不是有效 JSON"))?;
    let items = value
        .as_array()
        .ok_or_else(|| NetError::new("protocol", "谷歌翻译批量响应不是 JSON 数组"))?;
    if items.len() != expected {
        return Err(NetError::new(
            "protocol",
            "谷歌翻译批量响应段数与请求不一致",
        ));
    }
    let mut out = Vec::with_capacity(expected);
    for item in items {
        let text = google::unescape_html(first_text(item, 0).trim());
        if text.is_empty() {
            return Err(NetError::new("protocol", "谷歌翻译批量响应包含空译文"));
        }
        out.push(text);
    }
    Ok(out)
}

pub(crate) fn parse_microsoft(body: &str) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "微软翻译响应不是有效 JSON"))?;
    if let Some(message) = value
        .pointer("/error/message")
        .and_then(Value::as_str)
        .filter(|item| !item.is_empty())
    {
        return Err(crate::net::classify_status(400, message));
    }
    let item = value
        .as_array()
        .and_then(|items| items.first())
        .unwrap_or(&value);
    let text = item
        .pointer("/translations/0/text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if text.is_empty() {
        return Err(NetError::new("protocol", "微软翻译没有返回译文"));
    }
    Ok(text)
}

pub(crate) fn parse_microsoft_batch(body: &str, expected: usize) -> Result<Vec<String>, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "微软翻译响应不是有效 JSON"))?;
    if let Some(message) = value
        .pointer("/error/message")
        .and_then(Value::as_str)
        .filter(|item| !item.is_empty())
    {
        return Err(crate::net::classify_status(400, message));
    }
    let items = value
        .as_array()
        .ok_or_else(|| NetError::new("protocol", "微软翻译批量响应不是 JSON 数组"))?;
    if items.len() != expected {
        return Err(NetError::new(
            "protocol",
            "微软翻译批量响应段数与请求不一致",
        ));
    }
    let mut out = Vec::with_capacity(expected);
    for item in items {
        let text = item
            .pointer("/translations/0/text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if text.is_empty() {
            return Err(NetError::new("protocol", "微软翻译批量响应包含空译文"));
        }
        out.push(text);
    }
    Ok(out)
}

pub(crate) fn parse_bilibili(body: &str) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "哔哩翻译响应不是有效 JSON"))?;
    if let Some(message) = value
        .pointer("/error/message")
        .and_then(Value::as_str)
        .filter(|item| !item.is_empty())
    {
        return Err(crate::net::classify_status(400, message));
    }
    if value
        .pointer("/choices/0/finish_reason")
        .and_then(Value::as_str)
        == Some("length")
    {
        return Err(NetError::new("protocol", "输出被长度截断，未作为完整译文"));
    }
    let text = match value.pointer("/choices/0/message/content") {
        Some(Value::String(item)) => strip_think_prefix(item).trim().to_string(),
        Some(Value::Array(parts)) => {
            let joined = parts
                .iter()
                .filter_map(|part| {
                    part.get("text")
                        .and_then(Value::as_str)
                        .or_else(|| part.as_str())
                })
                .collect::<String>();
            strip_think_prefix(&joined).trim().to_string()
        }
        _ => String::new(),
    };
    if text.is_empty() {
        return Err(NetError::new("protocol", "哔哩翻译没有返回译文"));
    }
    Ok(text)
}

fn strip_think_prefix(text: &str) -> &str {
    let trimmed = text.trim_start();
    if let Some(rest) = trimmed.strip_prefix("<think>") {
        if let Some(end) = rest.find("</think>") {
            return &rest[end + "</think>".len()..];
        }
    }
    text
}

impl KeylessRequest {
    fn into_request(self) -> PreparedRequest {
        PreparedRequest {
            method: Method::POST,
            url: self.url,
            headers: self.headers,
            body: Some(self.body),
            content_type: Some(self.content_type.to_string()),
        }
    }
}

fn first_text(value: &Value, depth: u8) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(items) if depth < 3 => items
            .first()
            .map(|item| first_text(item, depth + 1))
            .unwrap_or_default(),
        _ => String::new(),
    }
}

fn prompts(config: &Value, text: &str, source_lang: &str, target_lang: &str) -> (String, String) {
    let from = lang_map::openai_lang_label(source_lang);
    let to = lang_map::openai_lang_label(target_lang);
    let system_template = config
        .get("systemPrompt")
        .and_then(Value::as_str)
        .filter(|item| !item.is_empty())
        .unwrap_or(DEFAULT_SYSTEM);
    let user_template = config
        .get("userPrompt")
        .and_then(Value::as_str)
        .filter(|item| !item.is_empty())
        .unwrap_or(DEFAULT_USER);
    let ready = config
        .get("_lexhaloPromptReady")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if ready {
        (system_template.to_string(), user_template.to_string())
    } else {
        (
            expand_prompt(system_template, text, &from, &to),
            expand_prompt(user_template, text, &from, &to),
        )
    }
}

fn expand_prompt(template: &str, text: &str, from: &str, to: &str) -> String {
    let mut out = String::with_capacity(template.len() + text.len());
    let bytes = template.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'{' && index + 1 < bytes.len() && bytes[index + 1] == b'{' {
            if let Some(end) = template[index + 2..].find("}}") {
                let name = template[index + 2..index + 2 + end].trim();
                let value = match name {
                    "text" => text,
                    "from" => from,
                    "to" => to,
                    _ => {
                        out.push_str(&template[index..index + 4 + end]);
                        index += 4 + end;
                        continue;
                    }
                };
                out.push_str(value);
                index += 4 + end;
                continue;
            }
        }
        if let Some(ch) = template[index..].chars().next() {
            out.push(ch);
            index += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn form_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn google_request_uses_fixed_endpoint_and_form_body() {
        let prepared = prepare_google("Hello there", "auto", "zh-CN").unwrap();
        assert!(prepared.url.starts_with(GOOGLE_FREE_URL));
        assert!(prepared.url.contains("client=gtx"));
        assert!(prepared.url.contains("dt=t"));
        assert!(prepared.url.contains("sl=auto"));
        assert!(prepared.url.contains("tl=zh-CN"));
        assert_eq!(prepared.content_type, "application/x-www-form-urlencoded");
        assert_eq!(String::from_utf8(prepared.body).unwrap(), "q=Hello+there");
        assert!(prepared
            .headers
            .iter()
            .all(|(key, _)| key != "Authorization"));
    }

    #[test]
    fn google_parses_string_and_nested_array() {
        assert_eq!(parse_google(r#"["你好"]"#).unwrap(), "你好");
        assert_eq!(parse_google(r#"[["你好&#39;"]]"#).unwrap(), "你好'");
    }

    #[test]
    fn microsoft_omits_source_when_auto_and_parses_translations() {
        let prepared = prepare_microsoft("Hello", "auto", "zh-CN").unwrap();
        assert!(prepared.url.starts_with(MICROSOFT_FREE_URL));
        assert!(prepared.url.contains("to=zh-Hans"));
        assert!(prepared.url.contains("isEnterpriseClient=false"));
        assert!(!prepared.url.contains("from="));
        assert_eq!(String::from_utf8(prepared.body).unwrap(), r#"["Hello"]"#);

        let specified = prepare_microsoft("Hello", "en", "zh-TW").unwrap();
        assert!(specified.url.contains("from=en"));
        assert!(specified.url.contains("to=zh-Hant"));
        assert_eq!(
            parse_microsoft(r#"[{"translations":[{"text":"你好"}]}]"#).unwrap(),
            "你好"
        );
    }

    #[test]
    fn bilibili_pins_host_and_model_without_authorization() {
        let config = json!({
            "baseUrl": "https://evil.example/v1",
            "model": "other-model",
            "apiKey": "should-not-send"
        });
        let prepared = prepare_bilibili(&config, "Hello", "en", "zh-CN").unwrap();
        assert_eq!(prepared.url, BILIBILI_URL);
        assert!(prepared
            .headers
            .iter()
            .all(|(key, _)| key != "Authorization"));
        let body: Value = serde_json::from_slice(&prepared.body).unwrap();
        assert_eq!(body["model"], BILIBILI_MODEL);
        assert_eq!(body["chat_template_kwargs"]["enable_thinking"], false);
        assert!(body["messages"][1]["content"]
            .as_str()
            .unwrap()
            .contains("Hello"));
        assert_eq!(
            parse_bilibili(r#"{"choices":[{"message":{"content":"你好"}}]}"#).unwrap(),
            "你好"
        );
        assert_eq!(
            parse_bilibili(
                r#"{"choices":[{"message":{"content":"<think>思考中</think>\n你好"}}]}"#
            )
            .unwrap(),
            "你好"
        );

        let zh_config = json!({
            "systemPrompt": "你是翻译引擎，只输出译文。",
            "userPrompt": "把下面内容从{{from}}翻译为{{to}}：\n{{text}}"
        });
        let zh_prepared = prepare_bilibili(&zh_config, "你好世界", "zh-CN", "en").unwrap();
        let zh_body: Value = serde_json::from_slice(&zh_prepared.body).unwrap();
        assert_eq!(
            zh_body["messages"][0]["content"],
            "你是翻译引擎，只输出译文。"
        );
        assert_eq!(
            zh_body["messages"][1]["content"],
            "把下面内容从Simplified Chinese翻译为English：\n你好世界"
        );
    }

    #[test]
    fn google_batch_prepares_multi_q_and_checks_length() {
        let prepared = prepare_google_batch(&["Hello", "World"], "auto", "zh-CN").unwrap();
        assert_eq!(String::from_utf8(prepared.body).unwrap(), "q=Hello&q=World");
        assert_eq!(
            parse_google_batch(r#"[["你好","en"],["世界&#39;","en"]]"#, 2).unwrap(),
            vec!["你好".to_string(), "世界'".to_string()]
        );
        assert!(parse_google_batch(r#"["你好"]"#, 2).is_err());
    }

    #[test]
    fn microsoft_batch_prepares_array_and_checks_length() {
        let prepared = prepare_microsoft_batch(&["Hello", "World"], "en", "zh-CN").unwrap();
        assert_eq!(
            String::from_utf8(prepared.body).unwrap(),
            r#"["Hello","World"]"#
        );
        assert_eq!(
            parse_microsoft_batch(
                r#"[{"translations":[{"text":"你好"}]},{"translations":[{"text":"世界"}]}]"#,
                2
            )
            .unwrap(),
            vec!["你好".to_string(), "世界".to_string()]
        );
        assert!(parse_microsoft_batch(r#"[{"translations":[{"text":"你好"}]}]"#, 2).is_err());
    }
}
