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
        return Err(NetError::new("auth", "缺少小牛翻译 API Key"));
    }
    let endpoint = config
        .get("apiEndpoint")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("https://api.niutrans.com/NiuTransServer/translation");

    let from =
        lang_map::niutrans_source(source_lang).map_err(|error| NetError::new("protocol", error))?;
    let to =
        lang_map::niutrans_target(target_lang).map_err(|error| NetError::new("protocol", error))?;

    let body = json!({
        "from": from,
        "to": to,
        "srcText": text,
        "apikey": key,
    });
    let body_bytes = serde_json::to_vec(&body).unwrap_or_default();

    let response = send(
        client,
        PreparedRequest {
            method: Method::POST,
            url: endpoint.to_string(),
            headers: vec![("Content-Type".into(), "application/json".into())],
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
        .map_err(|_| NetError::new("protocol", "小牛翻译响应不是有效 JSON"))?;

    if let Some(err_code) = value.get("error_code").or_else(|| value.get("errorCode")) {
        let code = err_code.to_string().replace('"', "");
        let msg = value
            .get("error_msg")
            .or_else(|| value.get("errorMsg"))
            .and_then(Value::as_str)
            .unwrap_or("小牛翻译失败");
        let kind =
            if code == "13001" || code == "13002" || code == "13003" || msg.contains("apikey") {
                "auth"
            } else if code == "13007" || code == "13008" {
                "quota"
            } else if code == "13005" {
                "rate_limit"
            } else {
                "protocol"
            };
        return Err(NetError::new(
            kind,
            crate::net::sanitize_message(&format!("小牛翻译错误 {code}: {msg}")),
        ));
    }

    if let Some(msg) = value.get("errorMsg").and_then(Value::as_str) {
        if !msg.is_empty() {
            return Err(NetError::new("protocol", crate::net::sanitize_message(msg)));
        }
    }

    if let Some(tgt) = value.get("tgtText").and_then(Value::as_str) {
        return Ok(tgt.to_string());
    }

    Err(NetError::new("protocol", "小牛翻译没有返回译文"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_niutrans_success() {
        let ok = r#"{"from":"en","to":"zh","tgtText":"你好世界"}"#;
        assert_eq!(parse_response(ok).unwrap(), "你好世界");
    }

    #[test]
    fn parses_niutrans_error() {
        let err = r#"{"error_code":"13001","error_msg":"API KEY ERROR"}"#;
        let res = parse_response(err).unwrap_err();
        assert_eq!(res.kind, "auth");
        assert!(res.message.contains("13001"));
    }
}
