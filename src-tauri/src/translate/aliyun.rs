use crate::lang_map;
use crate::net::{send, NetError, PreparedRequest};
use base64::Engine;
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
    timestamp_iso: &str,
    nonce: &str,
) -> Result<PreparedRequest, NetError> {
    let access_key_id = config
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let access_key_secret = config
        .get("secretKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if access_key_id.is_empty() || access_key_secret.is_empty() {
        return Err(NetError::new(
            "auth",
            "缺少阿里云 AccessKeyId 或 AccessKeySecret",
        ));
    }

    let from = lang_map::aliyun_source(source_lang).map_err(|e| NetError::new("protocol", e))?;
    let to = lang_map::aliyun_target(target_lang).map_err(|e| NetError::new("protocol", e))?;

    let endpoint = config
        .get("apiEndpoint")
        .or_else(|| config.get("endpoint"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("https://mt.aliyuncs.com/");

    let (body, _sig) = build_form_request(
        access_key_id,
        access_key_secret,
        timestamp_iso,
        nonce,
        &from,
        &to,
        text,
    );

    Ok(PreparedRequest {
        method: Method::POST,
        url: endpoint.to_string(),
        headers: vec![(
            "Content-Type".into(),
            "application/x-www-form-urlencoded; charset=utf-8".into(),
        )],
        body: Some(body.into_bytes()),
        content_type: Some("application/x-www-form-urlencoded; charset=utf-8".into()),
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
    let timestamp_iso = iso8601_utc(now);
    let nonce = format!(
        "{now}{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0)
    );

    let req = prepare_request(
        config,
        text,
        source_lang,
        target_lang,
        &timestamp_iso,
        &nonce,
    )?;
    let response = send(client, req, cancel).await?;
    parse_response(&response.text())
}

pub fn build_form_request(
    access_key_id: &str,
    access_key_secret: &str,
    timestamp_iso: &str,
    nonce: &str,
    from: &str,
    to: &str,
    text: &str,
) -> (String, String) {
    let mut params = vec![
        ("AccessKeyId", access_key_id),
        ("Action", "TranslateGeneral"),
        ("Format", "JSON"),
        ("FormatType", "text"),
        ("Scene", "general"),
        ("SignatureMethod", "HMAC-SHA1"),
        ("SignatureNonce", nonce),
        ("SignatureVersion", "1.0"),
        ("SourceLanguage", from),
        ("SourceText", text),
        ("TargetLanguage", to),
        ("Timestamp", timestamp_iso),
        ("Version", "2018-10-12"),
    ];

    params.sort_by_key(|&(k, _)| k);

    let canonical = params
        .iter()
        .map(|(k, v)| format!("{}={}", rfc3986_encode(k), rfc3986_encode(v)))
        .collect::<Vec<_>>()
        .join("&");

    let string_to_sign = format!("POST&%2F&{}", rfc3986_encode(&canonical));

    let signing_key = format!("{access_key_secret}&");
    let sig_raw = hmac_sha1(signing_key.as_bytes(), string_to_sign.as_bytes());
    let signature = base64::engine::general_purpose::STANDARD.encode(sig_raw);

    let mut form_fields = params;
    form_fields.push(("Signature", &signature));
    form_fields.sort_by_key(|&(k, _)| k);

    let body = form_fields
        .iter()
        .map(|(k, v)| format!("{}={}", rfc3986_encode(k), rfc3986_encode(v)))
        .collect::<Vec<_>>()
        .join("&");

    (body, signature)
}

pub fn rfc3986_encode(input: &str) -> String {
    let mut encoded = String::with_capacity(input.len() * 3);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(b as char);
            }
            _ => {
                use std::fmt::Write;
                let _ = write!(&mut encoded, "%{:02X}", b);
            }
        }
    }
    encoded
}

pub fn parse_response(body: &str) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "阿里云响应不是有效 JSON"))?;

    let is_ok = value
        .get("Code")
        .map(|c| c == "200" || c == 200)
        .unwrap_or(false);

    if is_ok {
        if let Some(translated) = value.pointer("/Data/Translated").and_then(Value::as_str) {
            return Ok(translated.to_string());
        }
    }

    let code = value
        .get("Code")
        .map(|c| c.as_str().unwrap_or("Error"))
        .unwrap_or("Error");
    let msg = value
        .get("Message")
        .and_then(Value::as_str)
        .unwrap_or("阿里云翻译失败");

    let kind = if code.contains("Auth")
        || code.contains("Key")
        || code.contains("Signature")
        || code.contains("AccessDenied")
        || code.contains("Forbidden")
    {
        "auth"
    } else if code.contains("Throttling") || code.contains("Limit") {
        "rate_limit"
    } else if code.contains("Quota") || code.contains("Balance") || code.contains("Account") {
        "quota"
    } else {
        "protocol"
    };

    Err(NetError::new(
        kind,
        crate::net::sanitize_message(&format!("阿里云错误 {code}: {msg}")),
    ))
}

pub fn iso8601_utc(timestamp: u64) -> String {
    let secs = timestamp as i64;
    let days = secs.div_euclid(86_400);
    let rem_secs = secs.rem_euclid(86_400);
    let hour = rem_secs / 3600;
    let minute = (rem_secs % 3600) / 60;
    let second = rem_secs % 60;
    let (year, month, day) = crate::ocr_cloud::civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

pub fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x67452301;
    let mut h1: u32 = 0xEFCDAB89;
    let mut h2: u32 = 0x98BADCFE;
    let mut h3: u32 = 0x10325476;
    let mut h4: u32 = 0xC3D2E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);

    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let mut a = h0;
        let mut b = h1;
        let mut c = h2;
        let mut d = h3;
        let mut e = h4;

        for (i, val) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };

            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*val);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }

        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

pub fn hmac_sha1(key: &[u8], message: &[u8]) -> [u8; 20] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        let hash = sha1(key);
        k[..20].copy_from_slice(&hash);
    } else {
        k[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }

    let mut inner = Vec::with_capacity(64 + message.len());
    inner.extend_from_slice(&ipad);
    inner.extend_from_slice(message);
    let inner_hash = sha1(&inner);

    let mut outer = Vec::with_capacity(64 + 20);
    outer.extend_from_slice(&opad);
    outer.extend_from_slice(&inner_hash);
    sha1(&outer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc2202_hmac_sha1_vector_1() {
        let key = [0x0bu8; 20];
        let data = b"Hi There";
        let digest = hmac_sha1(&key, data);
        assert_eq!(
            hex::encode(digest),
            "b617318655057264e28bc0b6fb378c8ef146be00"
        );
    }

    #[test]
    fn rfc3986_encoding_matches_spec() {
        assert_eq!(rfc3986_encode("hello world*~_.-"), "hello%20world%2A~_.-");
    }

    #[test]
    fn parses_aliyun_success() {
        let ok = r#"{"Code":"200","Data":{"Translated":"你好世界","WordCount":"2"},"RequestId":"req-1"}"#;
        assert_eq!(parse_response(ok).unwrap(), "你好世界");
    }

    #[test]
    fn parses_aliyun_error() {
        let err = r#"{"Code":"InvalidAccessKeyId.NotFound","Message":"Specified access key is not found.","RequestId":"req-2"}"#;
        let e = parse_response(err).unwrap_err();
        assert_eq!(e.kind, "auth");
        assert!(e.message.contains("InvalidAccessKeyId.NotFound"));
    }

    #[test]
    fn missing_credentials_rejected() {
        let cfg = json!({
            "type": "aliyun-mt",
            "apiKey": "",
            "secretKey": ""
        });
        match prepare_request(&cfg, "test", "en", "zh-CN", "2026-10-28T06:00:00Z", "nonce") {
            Err(err) => {
                assert_eq!(err.kind, "auth");
                assert!(err
                    .message
                    .contains("缺少阿里云 AccessKeyId 或 AccessKeySecret"));
            }
            Ok(_) => panic!("expected error"),
        }
    }

    #[test]
    fn form_request_structure_and_signature_present() {
        let cfg = json!({
            "type": "aliyun-mt",
            "apiKey": "LTAI_TEST_AK",
            "secretKey": "SECRET_KEY_SUPER_ALIBABA_KEY_123",
            "endpoint": "https://mt.aliyuncs.com/"
        });
        let req = match prepare_request(
            &cfg,
            "Hello Aliyun",
            "en",
            "zh-CN",
            "2026-10-28T06:00:00Z",
            "nonce123",
        ) {
            Ok(r) => r,
            Err(e) => panic!("prepare failed: {}", e.message),
        };

        assert_eq!(req.method, Method::POST);
        assert_eq!(req.url, "https://mt.aliyuncs.com/");
        assert_eq!(
            req.content_type.as_deref(),
            Some("application/x-www-form-urlencoded; charset=utf-8")
        );

        let body_bytes = req.body.unwrap();
        let body_str = String::from_utf8(body_bytes).unwrap();
        assert!(body_str.contains("Action=TranslateGeneral"));
        assert!(body_str.contains("SignatureMethod=HMAC-SHA1"));
        assert!(body_str.contains("SignatureVersion=1.0"));
        assert!(body_str.contains("Format=JSON"));
        assert!(body_str.contains("FormatType=text"));
        assert!(body_str.contains("Scene=general"));
        assert!(body_str.contains("AccessKeyId=LTAI_TEST_AK"));
        assert!(body_str.contains("SourceLanguage=en"));
        assert!(body_str.contains("TargetLanguage=zh"));
        assert!(body_str.contains("SourceText=Hello%20Aliyun"));
        assert!(body_str.contains("Signature="));
        assert!(!body_str.contains("SECRET_KEY_SUPER_ALIBABA_KEY_123"));
    }
}
