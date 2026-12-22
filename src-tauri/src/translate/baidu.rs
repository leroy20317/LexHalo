use crate::lang_map;
use crate::net::{send, NetError, PreparedRequest};
use md5::{Digest, Md5};
use reqwest::{Client, Method};
use serde_json::Value;
use std::sync::atomic::AtomicBool;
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
    let app_id = config
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let secret = config
        .get("secretKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if app_id.is_empty() || secret.is_empty() {
        return Err(NetError::new("auth", "缺少百度 App ID 或 Secret"));
    }
    let from =
        lang_map::baidu_source(source_lang).map_err(|error| NetError::new("protocol", error))?;
    let to =
        lang_map::baidu_target(target_lang).map_err(|error| NetError::new("protocol", error))?;
    let domain = config
        .get("domain")
        .and_then(Value::as_str)
        .unwrap_or("common");
    let salt = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|item| item.as_millis().to_string())
        .unwrap_or_else(|_| "1".into());
    let (url, sign, field) = if domain == "common" {
        let endpoint = config
            .get("apiEndpoint")
            .and_then(Value::as_str)
            .unwrap_or("https://fanyi-api.baidu.com/api/trans/vip/translate");
        (
            endpoint.to_string(),
            sign_common(app_id, text, &salt, secret),
            None,
        )
    } else {
        let field = map_domain(domain)?;
        (
            "https://fanyi-api.baidu.com/api/trans/vip/fieldtranslate".into(),
            sign_field(app_id, text, &salt, &field, secret),
            Some(field),
        )
    };
    let mut params = vec![
        ("q", text.to_string()),
        ("from", from),
        ("to", to),
        ("appid", app_id.to_string()),
        ("salt", salt),
        ("sign", sign),
    ];
    if let Some(field) = field {
        params.push(("domain", field));
    }
    let body = serde_urlencoded::to_string(&params)
        .map_err(|error| NetError::new("protocol", error.to_string()))?;
    let response = send(
        client,
        PreparedRequest {
            method: Method::POST,
            url,
            headers: Vec::new(),
            body: Some(body.into_bytes()),
            content_type: Some("application/x-www-form-urlencoded".into()),
        },
        cancel,
    )
    .await?;
    parse_response(&response.text())
}

pub fn sign_common(app_id: &str, q: &str, salt: &str, secret: &str) -> String {
    md5_hex(&format!("{app_id}{q}{salt}{secret}"))
}

pub fn sign_field(app_id: &str, q: &str, salt: &str, domain: &str, secret: &str) -> String {
    md5_hex(&format!("{app_id}{q}{salt}{domain}{secret}"))
}

fn md5_hex(input: &str) -> String {
    let mut hasher = Md5::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

fn map_domain(domain: &str) -> Result<String, NetError> {
    match domain {
        "it" => Ok("electronics".into()),
        "finance" => Ok("finance".into()),
        "bio" => Ok("medicine".into()),
        other => Err(NetError::new(
            "config",
            format!("百度领域 {other} 未映射到官方 domain"),
        )),
    }
}

fn parse_response(body: &str) -> Result<String, NetError> {
    let value: Value =
        serde_json::from_str(body).map_err(|_| NetError::new("protocol", "百度响应不是 JSON"))?;
    if let Some(code) = value.get("error_code") {
        let code = code.to_string().replace('"', "");
        let msg = value
            .get("error_msg")
            .and_then(Value::as_str)
            .unwrap_or("百度翻译失败");
        let kind = match code.as_str() {
            "52003" | "54001" => "auth",
            "54003" | "54004" => "rate_limit",
            "54005" | "58000" => "quota",
            "58001" => "protocol",
            _ => "protocol",
        };
        return Err(NetError::new(kind, format!("百度错误 {code}: {msg}")));
    }
    let texts: Vec<String> = value
        .get("trans_result")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("dst").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if texts.is_empty() {
        return Err(NetError::new("protocol", "百度没有返回译文"));
    }
    Ok(texts.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn official_sign_example() {
        // https://api.fanyi.baidu.com/doc/21 apple example
        assert_eq!(
            sign_common("2015063000000001", "apple", "1435660288", "12345678"),
            "f89f9594663708c1605f3d736d01d2d4"
        );
    }

    #[test]
    fn parses_success_and_error() {
        let ok = r#"{"from":"en","to":"zh","trans_result":[{"src":"hi","dst":"你好"}]}"#;
        assert_eq!(parse_response(ok).unwrap(), "你好");
        let err =
            parse_response(r#"{"error_code":"54001","error_msg":"Invalid Sign"}"#).unwrap_err();
        assert_eq!(err.kind, "auth");
    }
}
