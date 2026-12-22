use crate::lang_map;
use crate::net::{send, NetError, PreparedRequest};
use reqwest::{Client, Method};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

pub async fn translate(
    client: &Client,
    config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let app_key = config
        .get("appKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let app_secret = config
        .get("secretKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if app_key.is_empty() || app_secret.is_empty() {
        return Err(NetError::new("auth", "缺少有道 AppKey 或 SecretKey"));
    }
    let endpoint = config
        .get("apiEndpoint")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("https://openapi.youdao.com/api");

    let from =
        lang_map::youdao_source(source_lang).map_err(|error| NetError::new("protocol", error))?;
    let to =
        lang_map::youdao_target(target_lang).map_err(|error| NetError::new("protocol", error))?;

    let curtime = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|item| item.as_secs().to_string())
        .unwrap_or_else(|_| "1".into());
    let salt = generate_uuid();
    let input = calculate_input(text);
    let sign = sign_v3(app_key, &input, &salt, &curtime, app_secret);

    let params = vec![
        ("q", text),
        ("from", &from),
        ("to", &to),
        ("appKey", app_key),
        ("salt", &salt),
        ("sign", &sign),
        ("signType", "v3"),
        ("curtime", &curtime),
    ];
    let body = serde_urlencoded::to_string(&params)
        .map_err(|error| NetError::new("protocol", error.to_string()))?;

    let response = send(
        client,
        PreparedRequest {
            method: Method::POST,
            url: endpoint.to_string(),
            headers: Vec::new(),
            body: Some(body.into_bytes()),
            content_type: Some("application/x-www-form-urlencoded".into()),
        },
        cancel,
    )
    .await?;

    parse_response(&response.text())
}

pub fn calculate_input(q: &str) -> String {
    let chars: Vec<char> = q.chars().collect();
    let len = chars.len();
    if len <= 20 {
        q.to_string()
    } else {
        let prefix: String = chars[0..10].iter().collect();
        let suffix: String = chars[len - 10..len].iter().collect();
        format!("{prefix}{len}{suffix}")
    }
}

pub fn sign_v3(app_key: &str, input: &str, salt: &str, curtime: &str, app_secret: &str) -> String {
    let raw = format!("{app_key}{input}{salt}{curtime}{app_secret}");
    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn generate_uuid() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let count = COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut hasher = Sha256::new();
    hasher.update(now.as_nanos().to_le_bytes());
    hasher.update(count.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    let hash = hasher.finalize();

    let mut b = [0u8; 16];
    b.copy_from_slice(&hash[0..16]);
    b[6] = (b[6] & 0x0f) | 0x40; // Version 4
    b[8] = (b[8] & 0x3f) | 0x80; // Variant 1
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

pub fn parse_response(body: &str) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "有道响应不是有效 JSON"))?;

    let error_code = value
        .get("errorCode")
        .and_then(Value::as_str)
        .unwrap_or("0");
    if error_code != "0" {
        let kind = match error_code {
            "108" | "202" => "auth",
            "401" => "quota",
            "411" => "rate_limit",
            _ => "protocol",
        };
        let msg = match error_code {
            "101" => "缺少必填参数",
            "102" => "不支持的语言类型",
            "108" => "应用ID无效",
            "111" => "开发者账号无效",
            "202" => "签名检验失败",
            "401" => "账户欠费",
            "411" => "访问频率受限",
            other => other,
        };
        return Err(NetError::new(kind, format!("有道错误 {error_code}: {msg}")));
    }

    let texts: Vec<String> = value
        .get("translation")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    if texts.is_empty() {
        return Err(NetError::new("protocol", "有道没有返回译文"));
    }
    Ok(texts.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calculates_input_short_and_long() {
        assert_eq!(calculate_input("hello"), "hello");
        let exactly_20 = "12345678901234567890";
        assert_eq!(calculate_input(exactly_20), exactly_20);
        let chinese_22 = "这是一个测试字符串用来验证有道翻译签名算法是否正确";
        // 25 chars
        let chars: Vec<char> = chinese_22.chars().collect();
        let expected = format!(
            "{}25{}",
            chars[0..10].iter().collect::<String>(),
            chars[15..25].iter().collect::<String>()
        );
        assert_eq!(calculate_input(chinese_22), expected);
    }

    #[test]
    fn parses_youdao_success_and_error() {
        let ok = r#"{"errorCode":"0","translation":["你好","世界"]}"#;
        assert_eq!(parse_response(ok).unwrap(), "你好\n世界");

        let err = r#"{"errorCode":"108"}"#;
        let res = parse_response(err).unwrap_err();
        assert_eq!(res.kind, "auth");
        assert!(res.message.contains("108"));
    }
}
