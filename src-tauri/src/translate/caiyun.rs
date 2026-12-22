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
    let key = config
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if key.is_empty() {
        return Err(NetError::new("auth", "缺少彩云 Token"));
    }
    let endpoint = config
        .get("apiEndpoint")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("https://api.interpreter.caiyunai.com/v1/translator");

    let from =
        lang_map::caiyun_source(source_lang).map_err(|error| NetError::new("protocol", error))?;
    let to =
        lang_map::caiyun_target(target_lang).map_err(|error| NetError::new("protocol", error))?;

    let is_auto = from == "auto";
    let trans_type = if is_auto {
        format!("auto2{to}")
    } else {
        format!("{from}2{to}")
    };

    let request_id = crate::translate::youdao::generate_uuid();

    let body = json!({
        "source": text,
        "trans_type": trans_type,
        "request_id": request_id,
        "detect": is_auto,
    });
    let body_bytes = serde_json::to_vec(&body).unwrap_or_default();

    let response = send(
        client,
        PreparedRequest {
            method: Method::POST,
            url: endpoint.to_string(),
            headers: vec![
                ("X-Authorization".into(), format!("token {key}")),
                ("Content-Type".into(), "application/json".into()),
            ],
            body: Some(body_bytes),
            content_type: Some("application/json".into()),
        },
        cancel,
    )
    .await?;

    parse_response(&response.text())
}

pub fn parse_response(body: &str) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "彩云响应不是有效 JSON"))?;

    if let Some(msg) = value.get("message").and_then(Value::as_str) {
        if !msg.is_empty() && msg != "ok" && msg != "success" {
            let kind = if msg.contains("auth") || msg.contains("token") || msg.contains("Token") {
                "auth"
            } else {
                "protocol"
            };
            return Err(NetError::new(kind, crate::net::sanitize_message(msg)));
        }
    }

    if let Some(target) = value.get("target") {
        if let Some(s) = target.as_str() {
            return Ok(s.to_string());
        }
        if let Some(arr) = target.as_array() {
            let texts: Vec<String> = arr
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect();
            if !texts.is_empty() {
                return Ok(texts.join("\n"));
            }
        }
    }

    Err(NetError::new("protocol", "彩云没有返回译文"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_caiyun_success() {
        let ok = r#"{"target":"你好世界","rc":0}"#;
        assert_eq!(parse_response(ok).unwrap(), "你好世界");
    }

    #[test]
    fn parses_caiyun_error() {
        let err = r#"{"message":"token is invalid"}"#;
        let res = parse_response(err).unwrap_err();
        assert_eq!(res.kind, "auth");
    }
}
