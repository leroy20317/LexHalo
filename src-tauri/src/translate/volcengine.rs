use crate::lang_map;
use crate::net::{send, NetError, PreparedRequest};
use crate::ocr_cloud::hmac_sha256;
use reqwest::{Client, Method};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn prepare_request(
    config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    date: &str,
    x_date: &str,
) -> Result<PreparedRequest, NetError> {
    let access_key_id = config
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let secret_access_key = config
        .get("secretKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if access_key_id.is_empty() || secret_access_key.is_empty() {
        return Err(NetError::new(
            "auth",
            "缺少火山引擎 AccessKeyId 或 SecretAccessKey",
        ));
    }

    let region = config
        .get("region")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("cn-north-1");

    let from =
        lang_map::volcengine_source(source_lang).map_err(|e| NetError::new("protocol", e))?;
    let to = lang_map::volcengine_target(target_lang).map_err(|e| NetError::new("protocol", e))?;

    let endpoint = config
        .get("apiEndpoint")
        .or_else(|| config.get("endpoint"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("https://open.volcengineapi.com/");

    let mut parsed_url = url::Url::parse(endpoint)
        .map_err(|e| NetError::new("config", format!("火山引擎端点格式无效: {e}")))?;
    let host = parsed_url
        .host_str()
        .ok_or_else(|| NetError::new("config", "火山引擎端点缺少 Host"))?;

    let port_suffix = match parsed_url.port() {
        Some(port) => format!(":{port}"),
        None => String::new(),
    };
    let host_header = format!("{host}{port_suffix}");

    parsed_url.set_query(Some("Action=TranslateText&Version=2020-06-01"));

    let body = json!({
        "SourceLanguage": from,
        "TargetLanguage": to,
        "TextList": [text]
    });
    let body_bytes = serde_json::to_vec(&body).unwrap_or_default();

    let auth = build_authorization(
        access_key_id,
        secret_access_key,
        region,
        &host_header,
        date,
        x_date,
        &body_bytes,
    );

    let headers = vec![
        ("Authorization".into(), auth),
        ("Host".into(), host_header),
        ("Content-Type".into(), "application/json".into()),
        ("X-Date".into(), x_date.to_string()),
    ];

    Ok(PreparedRequest {
        method: Method::POST,
        url: parsed_url.to_string(),
        headers,
        body: Some(body_bytes),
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
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let (date, x_date) = utc_datetime(now);

    let req = prepare_request(config, text, source_lang, target_lang, &date, &x_date)?;
    let response = send(client, req, cancel).await?;
    parse_response(&response.text())
}

pub fn build_authorization(
    access_key_id: &str,
    secret_access_key: &str,
    region: &str,
    host: &str,
    date: &str,
    x_date: &str,
    body: &[u8],
) -> String {
    let hashed_body = hex::encode(Sha256::digest(body));
    let canonical_headers =
        format!("content-type:application/json\nhost:{host}\nx-date:{x_date}\n");
    let signed_headers = "content-type;host;x-date";
    let canonical_request = format!(
        "POST\n/\nAction=TranslateText&Version=2020-06-01\n{canonical_headers}\n{signed_headers}\n{hashed_body}"
    );

    let hashed_canonical = hex::encode(Sha256::digest(canonical_request.as_bytes()));
    let credential_scope = format!("{date}/{region}/translate/request");
    let string_to_sign = format!("HMAC-SHA256\n{x_date}\n{credential_scope}\n{hashed_canonical}");

    let k_date = hmac_sha256(secret_access_key.as_bytes(), date.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"translate");
    let k_signing = hmac_sha256(&k_service, b"request");
    let signature = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    format!(
        "HMAC-SHA256 Credential={access_key_id}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}"
    )
}

pub fn utc_datetime(timestamp: u64) -> (String, String) {
    let secs = timestamp as i64;
    let days = secs.div_euclid(86_400);
    let rem_secs = secs.rem_euclid(86_400);
    let hour = rem_secs / 3600;
    let minute = (rem_secs % 3600) / 60;
    let second = rem_secs % 60;
    let (year, month, day) = crate::ocr_cloud::civil_from_days(days);
    let date = format!("{year:04}{month:02}{day:02}");
    let x_date = format!("{date}T{hour:02}{minute:02}{second:02}Z");
    (date, x_date)
}

pub fn parse_response(body: &str) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "火山引擎响应不是有效 JSON"))?;

    if let Some(err_obj) = value.pointer("/ResponseMetadata/Error") {
        let code = err_obj
            .get("Code")
            .and_then(Value::as_str)
            .unwrap_or("Error");
        let msg = err_obj
            .get("Message")
            .and_then(Value::as_str)
            .unwrap_or("火山引擎翻译失败");
        let kind = if code.contains("Auth")
            || code.contains("Key")
            || code.contains("Signature")
            || code.contains("AccessDenied")
            || code.contains("Forbidden")
        {
            "auth"
        } else if code.contains("Limit") || code.contains("Throttl") {
            "rate_limit"
        } else if code.contains("Balance") || code.contains("Quota") || code.contains("Account") {
            "quota"
        } else {
            "protocol"
        };
        return Err(NetError::new(
            kind,
            crate::net::sanitize_message(&format!("火山引擎错误 {code}: {msg}")),
        ));
    }

    let translation = value
        .pointer("/TranslationList/0/Translation")
        .and_then(Value::as_str)
        .ok_or_else(|| NetError::new("protocol", "火山引擎响应中未包含译文"))?;

    Ok(translation.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_volcengine_success() {
        let ok = r#"{"ResponseMetadata":{"RequestId":"req-volc-1"},"TranslationList":[{"Translation":"你好世界","DetectedSourceLanguage":"en"}]}"#;
        assert_eq!(parse_response(ok).unwrap(), "你好世界");
    }

    #[test]
    fn parses_volcengine_error() {
        let err = r#"{"ResponseMetadata":{"RequestId":"req-volc-err","Error":{"Code":"InvalidAccessKeyId","Message":"The Access Key ID is invalid."}}}"#;
        let e = parse_response(err).unwrap_err();
        assert_eq!(e.kind, "auth");
        assert!(e.message.contains("InvalidAccessKeyId"));
    }

    #[test]
    fn missing_credentials_rejected() {
        let cfg = json!({
            "type": "volcengine-translate",
            "apiKey": "",
            "secretKey": ""
        });
        match prepare_request(
            &cfg,
            "test",
            "auto",
            "zh-CN",
            "20261028",
            "20261028T060000Z",
        ) {
            Err(err) => {
                assert_eq!(err.kind, "auth");
                assert!(err
                    .message
                    .contains("缺少火山引擎 AccessKeyId 或 SecretAccessKey"));
            }
            Ok(_) => panic!("expected error"),
        }
    }

    #[test]
    fn authorization_header_structure_and_request() {
        let cfg = json!({
            "type": "volcengine-translate",
            "apiKey": "AK_VOLC_TEST",
            "secretKey": "SK_VOLC_SUPER_SECRET_KEY_123",
            "region": "cn-north-1",
            "endpoint": "https://open.volcengineapi.com/"
        });
        let req = match prepare_request(
            &cfg,
            "Hello Volcengine",
            "auto",
            "zh-CN",
            "20261028",
            "20261028T060000Z",
        ) {
            Ok(r) => r,
            Err(e) => panic!("prepare failed: {}", e.message),
        };

        assert_eq!(req.method, Method::POST);
        assert_eq!(
            req.url,
            "https://open.volcengineapi.com/?Action=TranslateText&Version=2020-06-01"
        );

        let find_header = |key: &str| -> &str {
            req.headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(key))
                .map(|(_, v)| v.as_str())
                .unwrap_or("")
        };

        assert_eq!(find_header("Host"), "open.volcengineapi.com");
        assert_eq!(find_header("Content-Type"), "application/json");
        assert_eq!(find_header("X-Date"), "20261028T060000Z");

        let auth = find_header("Authorization");
        assert!(auth.starts_with(
            "HMAC-SHA256 Credential=AK_VOLC_TEST/20261028/cn-north-1/translate/request"
        ));
        assert!(auth.contains("SignedHeaders=content-type;host;x-date"));
        assert!(auth.contains("Signature="));
        assert!(!auth.contains("SK_VOLC_SUPER_SECRET_KEY_123"));

        let body: Value = serde_json::from_slice(req.body.as_ref().unwrap()).unwrap();
        assert_eq!(body["SourceLanguage"], "");
        assert_eq!(body["TargetLanguage"], "zh");
        assert_eq!(body["TextList"].as_array().unwrap()[0], "Hello Volcengine");
    }
}
