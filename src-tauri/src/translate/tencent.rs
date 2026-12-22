use crate::lang_map;
use crate::net::{send, NetError, PreparedRequest};
use crate::ocr_cloud::tc3_authorization_for_service;
use reqwest::{Client, Method};
use serde_json::{json, Value};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn prepare_request(
    config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    timestamp: u64,
) -> Result<PreparedRequest, NetError> {
    let secret_id = config
        .get("secretId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let secret_key = config
        .get("secretKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if secret_id.is_empty() || secret_key.is_empty() {
        return Err(NetError::new("auth", "缺少腾讯云 SecretId 或 SecretKey"));
    }

    let region = config
        .get("region")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("ap-guangzhou");

    let project_id = config.get("projectId").and_then(Value::as_i64).unwrap_or(0);

    let from = lang_map::tencent_source(source_lang).map_err(|e| NetError::new("protocol", e))?;
    let to = lang_map::tencent_target(target_lang).map_err(|e| NetError::new("protocol", e))?;

    let endpoint = config
        .get("apiEndpoint")
        .or_else(|| config.get("endpoint"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("https://tmt.tencentcloudapi.com/");

    let parsed_url = url::Url::parse(endpoint)
        .map_err(|e| NetError::new("config", format!("腾讯云端点格式无效: {e}")))?;
    let host = parsed_url
        .host_str()
        .ok_or_else(|| NetError::new("config", "腾讯云端点缺少 Host"))?;

    let port_suffix = match parsed_url.port() {
        Some(port) => format!(":{port}"),
        None => String::new(),
    };
    let host_header = format!("{host}{port_suffix}");

    let body = json!({
        "SourceText": text,
        "Source": from,
        "Target": to,
        "ProjectId": project_id
    });
    let payload = serde_json::to_vec(&body).unwrap_or_default();

    let auth = tc3_authorization_for_service(
        "tmt",
        secret_id,
        secret_key,
        &host_header,
        timestamp,
        &payload,
    );

    let headers = vec![
        ("Authorization".into(), auth),
        ("Host".into(), host_header),
        (
            "Content-Type".into(),
            "application/json; charset=utf-8".into(),
        ),
        ("X-TC-Action".into(), "TextTranslate".into()),
        ("X-TC-Version".into(), "2018-03-21".into()),
        ("X-TC-Timestamp".into(), timestamp.to_string()),
        ("X-TC-Region".into(), region.to_string()),
    ];

    Ok(PreparedRequest {
        method: Method::POST,
        url: parsed_url.to_string(),
        headers,
        body: Some(payload),
        content_type: Some("application/json; charset=utf-8".into()),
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
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let req = prepare_request(config, text, source_lang, target_lang, timestamp)?;
    let response = send(client, req, cancel).await?;
    parse_response(&response.text())
}

pub fn parse_response(body: &str) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "腾讯云响应不是有效 JSON"))?;

    if let Some(error) = value.pointer("/Response/Error") {
        let code = error.get("Code").and_then(Value::as_str).unwrap_or("Error");
        let msg = error
            .get("Message")
            .and_then(Value::as_str)
            .unwrap_or("腾讯云翻译失败");
        let kind = if code.contains("Auth")
            || code.contains("Secret")
            || code.contains("Unauthorized")
            || code.contains("Signature")
        {
            "auth"
        } else if code.contains("LimitExceeded") || code.contains("RequestLimitExceeded") {
            "rate_limit"
        } else if code.contains("ResourceUnavailable")
            || code.contains("Balance")
            || code.contains("InsufficientBalance")
        {
            "quota"
        } else {
            "protocol"
        };
        return Err(NetError::new(
            kind,
            crate::net::sanitize_message(&format!("腾讯云错误 {code}: {msg}")),
        ));
    }

    let target_text = value
        .pointer("/Response/TargetText")
        .and_then(Value::as_str)
        .ok_or_else(|| NetError::new("protocol", "腾讯云响应中未包含 TargetText"))?;

    Ok(target_text.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tencent_success() {
        let ok = r#"{"Response":{"RequestId":"req-123","Source":"en","Target":"zh","TargetText":"你好世界"}}"#;
        assert_eq!(parse_response(ok).unwrap(), "你好世界");
    }

    #[test]
    fn parses_tencent_error() {
        let err = r#"{"Response":{"Error":{"Code":"AuthFailure.SecretIdNotFound","Message":"The SecretId is not found."},"RequestId":"req-err"}}"#;
        let e = parse_response(err).unwrap_err();
        assert_eq!(e.kind, "auth");
        assert!(e.message.contains("SecretIdNotFound"));
    }

    #[test]
    fn missing_credentials_rejected_before_request() {
        let cfg = json!({
            "type": "tencent-tmt",
            "secretId": "",
            "secretKey": ""
        });
        match prepare_request(&cfg, "test", "en", "zh-CN", 1700000000) {
            Err(err) => {
                assert_eq!(err.kind, "auth");
                assert!(err.message.contains("缺少腾讯云 SecretId 或 SecretKey"));
            }
            Ok(_) => panic!("expected error"),
        }
    }

    #[test]
    fn tc3_signature_and_request_structure() {
        let cfg = json!({
            "type": "tencent-tmt",
            "secretId": "AKID_TEST",
            "secretKey": "SECRET_KEY_SUPER_PRIVATE_123",
            "region": "ap-guangzhou",
            "endpoint": "https://tmt.tencentcloudapi.com/"
        });
        let req = match prepare_request(&cfg, "Hello World", "en", "zh-CN", 1700000000) {
            Ok(r) => r,
            Err(e) => panic!("prepare failed: {}", e.message),
        };
        assert_eq!(req.method, Method::POST);
        assert_eq!(req.url, "https://tmt.tencentcloudapi.com/");

        let find_header = |key: &str| -> &str {
            req.headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(key))
                .map(|(_, v)| v.as_str())
                .unwrap_or("")
        };

        assert_eq!(find_header("Host"), "tmt.tencentcloudapi.com");
        assert_eq!(find_header("X-TC-Action"), "TextTranslate");
        assert_eq!(find_header("X-TC-Version"), "2018-03-21");
        assert_eq!(find_header("X-TC-Region"), "ap-guangzhou");
        assert_eq!(find_header("X-TC-Timestamp"), "1700000000");

        let auth = find_header("Authorization");
        assert!(auth.starts_with("TC3-HMAC-SHA256 Credential=AKID_TEST/"));
        assert!(
            auth.contains("/tmt/tc3_request"),
            "Scope must contain /tmt/"
        );
        assert!(!auth.contains("/ocr/"), "Must not contain /ocr/");
        assert!(auth.contains("SignedHeaders=content-type;host"));
        assert!(auth.contains("Signature="));
        assert!(
            !auth.contains("SECRET_KEY_SUPER_PRIVATE_123"),
            "Secret must not leak"
        );

        // Verify body
        let body: Value = serde_json::from_slice(req.body.as_ref().unwrap()).unwrap();
        assert_eq!(body["SourceText"], "Hello World");
        assert_eq!(body["Source"], "en");
        assert_eq!(body["Target"], "zh");
        assert_eq!(body["ProjectId"], 0);
    }
}
