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
    let request = prepare_request(config, &[text], source_lang, target_lang)?;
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
    let request = prepare_request(config, texts, source_lang, target_lang)?;
    let response = send(client, request, cancel).await?;
    parse_batch_response(&response.text(), texts.len())
}

fn prepare_request(
    config: &Value,
    texts: &[&str],
    source_lang: &str,
    target_lang: &str,
) -> Result<PreparedRequest, NetError> {
    let key = config
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if key.is_empty() {
        return Err(NetError::new("auth", "缺少 Azure Translator Key"));
    }
    let endpoint = config
        .get("endpoint")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("https://api.cognitive.microsofttranslator.com")
        .trim()
        .trim_end_matches('/');

    let target =
        lang_map::azure_target(target_lang).map_err(|error| NetError::new("protocol", error))?;
    let mut query = format!("api-version=3.0&to={target}");
    if let Some(source) =
        lang_map::azure_source(source_lang).map_err(|error| NetError::new("protocol", error))?
    {
        query.push_str(&format!("&from={source}"));
    }
    let url = format!("{endpoint}/translate?{query}");

    let mut headers = vec![
        ("Ocp-Apim-Subscription-Key".into(), key.to_string()),
        ("Content-Type".into(), "application/json".into()),
    ];
    if let Some(region) = config.get("region").and_then(Value::as_str).map(str::trim) {
        if !region.is_empty() {
            headers.push(("Ocp-Apim-Subscription-Region".into(), region.to_string()));
        }
    }

    let body: Vec<Value> = texts.iter().map(|t| json!({"Text": t})).collect();
    let body_bytes = serde_json::to_vec(&body).unwrap_or_default();

    Ok(PreparedRequest {
        method: Method::POST,
        url,
        headers,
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
        .map_err(|_| NetError::new("protocol", "Azure 响应不是有效 JSON"))?;

    if let Some(err_obj) = value.get("error") {
        let msg = err_obj
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Azure 翻译失败");
        let code = err_obj
            .get("code")
            .map(|c| c.to_string().replace('"', ""))
            .unwrap_or_default();
        let kind = if code.starts_with("401") || code.contains("Unauthorized") {
            "auth"
        } else if code.starts_with("403") {
            "quota"
        } else if code.starts_with("429") {
            "rate_limit"
        } else {
            "protocol"
        };
        return Err(NetError::new(
            kind,
            crate::net::sanitize_message(&format!("Azure 错误 {code}: {msg}")),
        ));
    }

    let items = value
        .as_array()
        .ok_or_else(|| NetError::new("protocol", "Azure 响应不是 JSON 数组"))?;
    if items.len() != expected {
        return Err(NetError::new("protocol", "Azure 响应段数与请求不一致"));
    }
    let mut out = Vec::with_capacity(expected);
    for item in items {
        let translations = item
            .get("translations")
            .and_then(Value::as_array)
            .ok_or_else(|| NetError::new("protocol", "Azure 响应缺少 translations 字段"))?;
        let text = translations
            .first()
            .and_then(|t| t.get("text"))
            .and_then(Value::as_str)
            .ok_or_else(|| NetError::new("protocol", "Azure 没有返回译文文本"))?;
        out.push(text.to_string());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_azure_success() {
        let ok = r#"[{"translations":[{"text":"你好","to":"zh-Hans"}]}]"#;
        assert_eq!(parse_response(ok).unwrap(), "你好");
    }

    #[test]
    fn parses_azure_batch_and_rejects_mismatch() {
        let ok = r#"[{"translations":[{"text":"你好"}]},{"translations":[{"text":"世界"}]}]"#;
        assert_eq!(
            parse_batch_response(ok, 2).unwrap(),
            vec!["你好".to_string(), "世界".to_string()]
        );
        assert!(parse_batch_response(ok, 3).is_err());
    }

    #[test]
    fn parses_azure_error() {
        let err = r#"{"error":{"code":401000,"message":"The request is unauthorized."}}"#;
        let res = parse_response(err).unwrap_err();
        assert_eq!(res.kind, "auth");
        assert!(res.message.contains("401000"));
    }
}
