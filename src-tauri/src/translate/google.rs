use crate::lang_map;
use crate::net::{send, NetError, PreparedRequest};
use reqwest::{Client, Method};
use serde_json::{json, Value};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

pub async fn translate(
    client: &Client,
    config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let request = prepare_request(config, json!(text), source_lang, target_lang)?;
    let response = send(client, request, cancel).await?;
    parse_response(&response.text())
}

pub async fn translate_batch(
    client: &Client,
    config: &Value,
    texts: &[&str],
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<Vec<String>, NetError> {
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let request = prepare_request(config, json!(texts), source_lang, target_lang)?;
    let response = send(client, request, cancel).await?;
    parse_batch_response(&response.text(), texts.len())
}

fn prepare_request(
    config: &Value,
    q: Value,
    source_lang: &str,
    target_lang: &str,
) -> Result<PreparedRequest, NetError> {
    let key = config
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if key.is_empty() {
        return Err(NetError::new("auth", "缺少 Google 翻译 API Key"));
    }
    let endpoint = config
        .get("endpoint")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("https://translation.googleapis.com")
        .trim()
        .trim_end_matches('/');

    let target =
        lang_map::google_target(target_lang).map_err(|error| NetError::new("protocol", error))?;

    let mut body = json!({
        "q": q,
        "target": target,
        "format": "text",
    });
    if let Some(source) =
        lang_map::google_source(source_lang).map_err(|error| NetError::new("protocol", error))?
    {
        body["source"] = json!(source);
    }

    let url = if endpoint.ends_with("/language/translate/v2") {
        format!("{endpoint}?key={key}")
    } else {
        format!("{endpoint}/language/translate/v2?key={key}")
    };

    let body_bytes = serde_json::to_vec(&body).unwrap_or_default();

    Ok(PreparedRequest {
        method: Method::POST,
        url,
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: Some(body_bytes),
        content_type: Some("application/json".into()),
    })
}

pub fn parse_response(body: &str) -> Result<String, NetError> {
    let mut list = parse_batch_response(body, 1)?;
    Ok(list.swap_remove(0))
}

pub(crate) fn parse_batch_response(body: &str, expected: usize) -> Result<Vec<String>, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "Google 响应不是有效 JSON"))?;

    if let Some(err_obj) = value.get("error") {
        let msg = err_obj
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Google 翻译失败");
        let code = err_obj.get("code").and_then(Value::as_u64).unwrap_or(0);
        let kind = match code {
            400 | 401 | 403 => {
                if msg.to_ascii_lowercase().contains("key") {
                    "auth"
                } else {
                    "quota"
                }
            }
            429 => "rate_limit",
            _ => "protocol",
        };
        return Err(NetError::new(
            kind,
            crate::net::sanitize_message(&format!("Google 错误 {code}: {msg}")),
        ));
    }

    let trans = value
        .get("data")
        .and_then(|d| d.get("translations"))
        .and_then(Value::as_array)
        .ok_or_else(|| NetError::new("protocol", "Google 响应缺少 translations 列表"))?;
    if trans.len() != expected {
        return Err(NetError::new("protocol", "Google 响应段数与请求不一致"));
    }

    let mut out = Vec::with_capacity(expected);
    for item in trans {
        let text = item
            .get("translatedText")
            .and_then(Value::as_str)
            .ok_or_else(|| NetError::new("protocol", "Google 没有返回译文文本"))?;
        out.push(unescape_html(text));
    }
    Ok(out)
}

pub fn unescape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '&' {
            let mut entity = String::new();
            for next in chars.by_ref() {
                if next == ';' {
                    break;
                }
                entity.push(next);
                if entity.len() > 10 {
                    break;
                }
            }
            match entity.as_str() {
                "amp" => out.push('&'),
                "lt" => out.push('<'),
                "gt" => out.push('>'),
                "quot" => out.push('"'),
                "#39" | "apos" => out.push('\''),
                other if other.starts_with("#x") || other.starts_with("#X") => {
                    if let Ok(val) = u32::from_str_radix(&other[2..], 16) {
                        if let Some(ch) = char::from_u32(val) {
                            out.push(ch);
                        } else {
                            out.push('&');
                            out.push_str(other);
                            out.push(';');
                        }
                    } else {
                        out.push('&');
                        out.push_str(other);
                        out.push(';');
                    }
                }
                other if other.starts_with('#') => {
                    if let Ok(val) = other[1..].parse::<u32>() {
                        if let Some(ch) = char::from_u32(val) {
                            out.push(ch);
                        } else {
                            out.push('&');
                            out.push_str(other);
                            out.push(';');
                        }
                    } else {
                        out.push('&');
                        out.push_str(other);
                        out.push(';');
                    }
                }
                other => {
                    out.push('&');
                    out.push_str(other);
                    out.push(';');
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_google_success_and_unescapes() {
        let ok = r#"{"data":{"translations":[{"translatedText":"你好&#39;世界&amp;&quot;朋友&quot;"}]}}"#;
        assert_eq!(parse_response(ok).unwrap(), "你好'世界&\"朋友\"");
    }

    #[test]
    fn parses_google_batch_and_rejects_mismatch() {
        let ok = r#"{"data":{"translations":[{"translatedText":"你好"},{"translatedText":"世界&#39;"}]}}"#;
        assert_eq!(
            parse_batch_response(ok, 2).unwrap(),
            vec!["你好".to_string(), "世界'".to_string()]
        );
        assert!(parse_batch_response(ok, 3).is_err());
    }

    #[test]
    fn parses_google_error() {
        let err =
            r#"{"error":{"code":400,"message":"API key not valid. Please pass a valid API key."}}"#;
        let res = parse_response(err).unwrap_err();
        assert_eq!(res.kind, "auth");
        assert!(res.message.contains("400"));
    }
}
