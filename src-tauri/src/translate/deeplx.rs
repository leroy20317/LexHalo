use crate::lang_map;
use crate::net::{endpoint_allows_plaintext_http, send, NetError, PreparedRequest};
use reqwest::{Client, Method};
use serde_json::{json, Value};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

const DEFAULT_ENDPOINT: &str = "http://127.0.0.1:1188/translate";

fn prepare_request(
    config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
) -> Result<PreparedRequest, NetError> {
    let endpoint = config
        .get("endpoint")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_ENDPOINT);
    let url = endpoint_allows_plaintext_http(endpoint)?.to_string();
    let target =
        lang_map::deepl_target(target_lang).map_err(|error| NetError::new("protocol", error))?;
    let mut body = json!({
        "text": text,
        "target_lang": target,
    });
    if let Some(source) =
        lang_map::deepl_source(source_lang).map_err(|error| NetError::new("protocol", error))?
    {
        body["source_lang"] = json!(source);
    }

    let mut headers = Vec::new();
    if let Some(api_key) = config
        .get("apiKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        headers.push(("Authorization".into(), format!("Bearer {api_key}")));
    }

    Ok(PreparedRequest {
        method: Method::POST,
        url,
        headers,
        body: Some(serde_json::to_vec(&body).unwrap_or_default()),
        content_type: Some("application/json".into()),
    })
}

pub async fn translate(
    client: &Client,
    config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let request = prepare_request(config, text, source_lang, target_lang)?;
    let response = send(client, request, cancel).await?;
    parse_response(&response.text())
}

fn parse_response(body: &str) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "DeepLX 响应不是有效 JSON"))?;
    let code = value
        .get("code")
        .and_then(Value::as_u64)
        .ok_or_else(|| NetError::new("protocol", "DeepLX 响应缺少状态码"))?;
    if code > u16::MAX as u64 {
        return Err(NetError::new("protocol", "DeepLX 响应状态码无效"));
    }
    if code != 200 {
        let message = value
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| value.get("data").and_then(Value::as_str))
            .unwrap_or("DeepLX 翻译失败");
        return Err(crate::net::classify_status(
            code as u16,
            &crate::net::sanitize_message(message),
        ));
    }
    let text = value
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| NetError::new("protocol", "DeepLX 响应中未包含译文"))?;
    if text.trim().is_empty() {
        return Err(NetError::new("protocol", "DeepLX 未返回译文"));
    }
    Ok(text.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header<'a>(request: &'a PreparedRequest, name: &str) -> Option<&'a str> {
        request
            .headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    #[test]
    fn prepares_standard_request_with_bearer_token() {
        let request = prepare_request(
            &json!({
                "endpoint": "http://127.0.0.1:1188/translate",
                "apiKey": "token-value"
            }),
            "Hello",
            "auto",
            "zh-Hant",
        )
        .unwrap();
        assert_eq!(request.method, Method::POST);
        assert_eq!(request.url, "http://127.0.0.1:1188/translate");
        assert_eq!(
            header(&request, "Authorization"),
            Some("Bearer token-value")
        );
        let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
        assert_eq!(body["text"], "Hello");
        assert_eq!(body["target_lang"], "ZH-HANT");
        assert!(body.get("source_lang").is_none());
    }

    #[test]
    fn omits_auth_header_without_token_and_maps_source() {
        let request = prepare_request(
            &json!({ "endpoint": "https://example.test/translate", "apiKey": "  " }),
            "你好",
            "en",
            "en-GB",
        )
        .unwrap();
        assert!(header(&request, "Authorization").is_none());
        let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
        assert_eq!(body["source_lang"], "EN");
        assert_eq!(body["target_lang"], "EN-GB");
    }

    #[test]
    fn parses_success_and_classifies_json_error() {
        assert_eq!(
            parse_response(r#"{"code":200,"data":"你好"}"#).unwrap(),
            "你好"
        );
        let error = parse_response(r#"{"code":429,"message":"too many requests"}"#).unwrap_err();
        assert_eq!(error.kind, "rate_limit");
        assert_eq!(error.status, Some(429));
    }

    #[test]
    fn rejects_invalid_endpoint_before_request() {
        let result = prepare_request(
            &json!({ "endpoint": "http://example.test/translate" }),
            "Hello",
            "en",
            "zh-CN",
        );
        assert!(matches!(result, Err(error) if error.kind == "config"));
    }
}
