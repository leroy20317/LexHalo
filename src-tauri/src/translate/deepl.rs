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
        .get("authKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if key.is_empty() {
        return Err(NetError::new("auth", "缺少 DeepL Auth Key"));
    }
    let api_type = config
        .get("apiType")
        .and_then(Value::as_str)
        .unwrap_or("free");
    let host = if api_type == "pro" {
        "https://api.deepl.com/v2/translate"
    } else {
        "https://api-free.deepl.com/v2/translate"
    };
    let target =
        lang_map::deepl_target(target_lang).map_err(|error| NetError::new("protocol", error))?;
    let mut body = json!({
        "text": texts,
        "target_lang": target,
    });
    if let Some(source) =
        lang_map::deepl_source(source_lang).map_err(|error| NetError::new("protocol", error))?
    {
        body["source_lang"] = json!(source);
    }
    let formality = config
        .get("formality")
        .and_then(Value::as_str)
        .unwrap_or("default");
    if formality == "more" || formality == "less" {
        body["formality"] = json!(formality);
    }
    Ok(PreparedRequest {
        method: Method::POST,
        url: host.to_string(),
        headers: vec![("Authorization".into(), format!("DeepL-Auth-Key {key}"))],
        body: Some(serde_json::to_vec(&body).unwrap_or_default()),
        content_type: Some("application/json".into()),
    })
}

fn extract_translations(body: &str) -> Result<Vec<String>, NetError> {
    let value: Value =
        serde_json::from_str(body).map_err(|_| NetError::new("protocol", "DeepL 响应不是 JSON"))?;
    if let Some(message) = value.get("message").and_then(Value::as_str) {
        return Err(NetError::new(
            "protocol",
            crate::net::sanitize_message(message),
        ));
    }
    let texts: Vec<String> = value
        .get("translations")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("text").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if texts.is_empty() {
        return Err(NetError::new("protocol", "DeepL 没有返回译文"));
    }
    Ok(texts)
}

fn parse_response(body: &str) -> Result<String, NetError> {
    Ok(extract_translations(body)?.join("\n"))
}

pub(crate) fn parse_batch_response(body: &str, expected: usize) -> Result<Vec<String>, NetError> {
    let texts = extract_translations(body)?;
    if texts.len() != expected {
        return Err(NetError::new("protocol", "DeepL 批量响应段数与请求不一致"));
    }
    Ok(texts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_official_shape() {
        let body = r#"{"translations":[{"detected_source_language":"EN","text":"你好"}]}"#;
        assert_eq!(parse_response(body).unwrap(), "你好");
    }

    #[test]
    fn parses_batch_shape_and_rejects_mismatch() {
        let body = r#"{"translations":[{"text":"你好"},{"text":"世界"}]}"#;
        assert_eq!(
            parse_batch_response(body, 2).unwrap(),
            vec!["你好".to_string(), "世界".to_string()]
        );
        assert!(parse_batch_response(body, 3).is_err());
    }
}
