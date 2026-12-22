use crate::lang_map;
use crate::net::{
    endpoint_allows_plaintext_http, send, NetError, PreparedRequest, MAX_RESPONSE_BYTES,
};
use reqwest::{Client, Method};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

const STREAM_BYTE_LIMIT: usize = 1024 * 1024;

pub async fn translate(
    client: &Client,
    config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let (url, headers, body) = prepare(config, text, source_lang, target_lang, false)?;
    let response = send(
        client,
        PreparedRequest {
            method: Method::POST,
            url,
            headers,
            body: Some(body),
            content_type: Some("application/json".into()),
        },
        cancel,
    )
    .await?;
    parse_completion(&response.text())
}

pub async fn translate_stream(
    client: &Client,
    config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
    mut on_delta: impl FnMut(String),
) -> Result<String, NetError> {
    let (url, headers, body) = prepare(config, text, source_lang, target_lang, true)?;
    if cancel.load(Ordering::SeqCst) {
        return Err(NetError::new("cancelled", "已取消"));
    }
    let mut request = client.post(&url);
    for (key, value) in headers {
        request = request.header(key, value);
    }
    let pending = request
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body)
        .send();
    let mut response = tokio::select! {
        result = pending => result.map_err(crate::net::classify_reqwest)?,
        _ = wait_cancel(cancel) => return Err(NetError::new("cancelled", "已取消")),
    };
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        let body = read_error_body(&mut response, cancel).await?;
        return Err(crate::net::classify_status(status, &body));
    }
    let mut assembled = String::new();
    let mut pending = Vec::new();
    let mut event = String::new();
    let mut bytes = 0usize;
    let mut saw_done = false;
    let mut stream_error: Option<String> = None;
    let mut finished_ok = false;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(NetError::new("cancelled", "已取消"));
        }
        let next = tokio::select! {
            chunk = response.chunk() => chunk,
            _ = wait_cancel(cancel) => return Err(NetError::new("cancelled", "已取消")),
        };
        let Some(chunk) = next.map_err(crate::net::classify_reqwest)? else {
            break;
        };
        bytes += chunk.len();
        if bytes > STREAM_BYTE_LIMIT || bytes > MAX_RESPONSE_BYTES {
            return Err(NetError::new("protocol", "流式响应超过上限"));
        }
        pending.extend_from_slice(&chunk);
        let decoded = match std::str::from_utf8(&pending) {
            Ok(text) => {
                let owned = text.to_string();
                pending.clear();
                owned
            }
            Err(error) => {
                let valid = error.valid_up_to();
                if valid == 0 {
                    if pending.len() > 4 {
                        return Err(NetError::new("protocol", "流式响应不是合法 UTF-8"));
                    }
                    continue;
                }
                let owned = String::from_utf8_lossy(&pending[..valid]).into_owned();
                pending.drain(..valid);
                owned
            }
        };
        event.push_str(&decoded);
        while let Some(idx) = event.find("\n\n").or_else(|| event.find("\r\n\r\n")) {
            let sep = if event[idx..].starts_with("\r\n\r\n") {
                4
            } else {
                2
            };
            let block = event[..idx].to_string();
            event = event[idx + sep..].to_string();
            match consume_sse_block(&block) {
                SseEvent::Delta(delta) => {
                    assembled.push_str(&delta);
                    on_delta(assembled.clone());
                }
                SseEvent::Done => saw_done = true,
                SseEvent::Finished => finished_ok = true,
                SseEvent::Error(message) => stream_error = Some(message),
                SseEvent::Ignore => {}
            }
        }
        if saw_done || stream_error.is_some() {
            break;
        }
    }
    if !pending.is_empty() && std::str::from_utf8(&pending).is_err() {
        return Err(NetError::new("protocol", "流式响应在字符边界处截断"));
    }
    if let Some(message) = stream_error {
        return Err(crate::net::classify_status(400, &message));
    }
    if assembled.trim().is_empty() {
        return Err(NetError::new("protocol", "模型没有返回译文"));
    }
    if !saw_done && !finished_ok {
        return Err(NetError::new("protocol", "流式响应未正常结束"));
    }
    Ok(assembled)
}

fn prepare(
    config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    stream: bool,
) -> Result<(String, Vec<(String, String)>, Vec<u8>), NetError> {
    let key = config
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let base = config
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or("https://api.openai.com/v1")
        .trim()
        .trim_end_matches('/');
    let _ = endpoint_allows_plaintext_http(base)?;
    let model = config
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if model.is_empty() {
        return Err(NetError::new("config", "未填写模型 ID"));
    }
    let url = if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    };
    let from = lang_map::openai_lang_label(source_lang);
    let to = lang_map::openai_lang_label(target_lang);
    let system_template = config
        .get("systemPrompt")
        .and_then(Value::as_str)
        .unwrap_or(
            "You are a translation engine. Translate the user text. Return only the translation.",
        );
    let user_template = config
        .get("userPrompt")
        .and_then(Value::as_str)
        .unwrap_or("Translate the following text from {{from}} to {{to}}:\n{{text}}");
    let ready = config
        .get("_lexhaloPromptReady")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let (system, user) = if ready {
        (system_template.to_string(), user_template.to_string())
    } else {
        (
            expand_prompt_template(system_template, text, &from, &to),
            expand_prompt_template(user_template, text, &from, &to),
        )
    };
    let mut body = json!({
        "model": model,
        "stream": stream,
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user }
        ]
    });
    if let Some(temp) = config.get("temperature").and_then(Value::as_f64) {
        body["temperature"] = json!(temp);
    }
    if let Some(top_p) = config.get("topP").and_then(Value::as_f64) {
        body["top_p"] = json!(top_p);
    }
    if let Some(max_tokens) = config.get("maxTokens").and_then(Value::as_u64) {
        body["max_tokens"] = json!(max_tokens);
    }
    let mut headers = Vec::new();
    if !key.is_empty() {
        headers.push(("Authorization".into(), format!("Bearer {key}")));
    }
    Ok((url, headers, serde_json::to_vec(&body).unwrap_or_default()))
}

fn parse_completion(body: &str) -> Result<String, NetError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|_| NetError::new("protocol", "OpenAI 响应不是 JSON"))?;
    if let Some(message) = value.pointer("/error/message").and_then(Value::as_str) {
        return Err(crate::net::classify_status(400, message));
    }
    if value
        .pointer("/choices/0/finish_reason")
        .and_then(Value::as_str)
        == Some("length")
    {
        return Err(NetError::new("protocol", "输出被长度截断，未作为完整译文"));
    }
    let text = value
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if text.is_empty() {
        return Err(NetError::new("protocol", "模型没有返回译文"));
    }
    Ok(text)
}

async fn read_error_body(
    response: &mut reqwest::Response,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let mut collected = Vec::new();
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(NetError::new("cancelled", "已取消"));
        }
        let next = tokio::select! {
            chunk = response.chunk() => chunk.map_err(crate::net::classify_reqwest)?,
            _ = wait_cancel(cancel) => return Err(NetError::new("cancelled", "已取消")),
        };
        match next {
            Some(bytes) => {
                if collected.len().saturating_add(bytes.len()) > MAX_RESPONSE_BYTES {
                    break;
                }
                collected.extend_from_slice(&bytes);
            }
            None => break,
        }
    }
    Ok(String::from_utf8_lossy(&collected).into_owned())
}

#[derive(Debug)]
enum SseEvent {
    Delta(String),
    Done,
    Finished,
    Error(String),
    Ignore,
}

fn expand_prompt_template(template: &str, text: &str, from: &str, to: &str) -> String {
    let mut out = String::with_capacity(template.len() + text.len());
    let bytes = template.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
            if let Some(end) = template[i + 2..].find("}}") {
                let name = template[i + 2..i + 2 + end].trim();
                let value = match name {
                    "text" => text,
                    "from" => from,
                    "to" => to,
                    _ => {
                        out.push_str(&template[i..i + 4 + end]);
                        i += 4 + end;
                        continue;
                    }
                };
                out.push_str(value);
                i += 4 + end;
                continue;
            }
        }
        out.push(template[i..].chars().next().unwrap_or('?'));
        i += template[i..]
            .chars()
            .next()
            .map(|ch| ch.len_utf8())
            .unwrap_or(1);
    }
    out
}

fn consume_sse_block(block: &str) -> SseEvent {
    let mut data = String::new();
    for line in block.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(rest.trim());
        }
    }
    if data.is_empty() {
        return SseEvent::Ignore;
    }
    if data == "[DONE]" {
        return SseEvent::Done;
    }
    let Ok(value) = serde_json::from_str::<Value>(&data) else {
        return SseEvent::Ignore;
    };
    if let Some(message) = value
        .pointer("/error/message")
        .and_then(Value::as_str)
        .filter(|item| !item.is_empty())
    {
        return SseEvent::Error(message.to_string());
    }
    if value.get("error").is_some() {
        return SseEvent::Error(value.to_string());
    }
    match value
        .pointer("/choices/0/finish_reason")
        .and_then(Value::as_str)
    {
        Some("length") => {
            return SseEvent::Error("输出被长度截断，未作为完整译文".into());
        }
        Some(reason) if !reason.is_empty() && reason != "stop" => {
            return SseEvent::Error(format!("流式结束原因 {reason}"));
        }
        _ => {}
    }
    if let Some(delta) = value
        .pointer("/choices/0/delta/content")
        .and_then(Value::as_str)
        .filter(|item| !item.is_empty())
    {
        return SseEvent::Delta(delta.to_string());
    }
    match value
        .pointer("/choices/0/finish_reason")
        .and_then(Value::as_str)
    {
        Some("stop") => SseEvent::Finished,
        _ => SseEvent::Ignore,
    }
}

fn parse_sse_line(line: &str) -> Option<String> {
    match consume_sse_block(line) {
        SseEvent::Delta(delta) => Some(delta),
        _ => None,
    }
}

async fn wait_cancel(cancel: &AtomicBool) {
    loop {
        if cancel.load(Ordering::SeqCst) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_chat_completion() {
        let body = r#"{"choices":[{"message":{"content":"你好"}}]}"#;
        assert_eq!(parse_completion(body).unwrap(), "你好");
    }

    #[test]
    fn length_finish_is_not_success() {
        let body = r#"{"choices":[{"message":{"content":"你好"},"finish_reason":"length"}]}"#;
        let error = parse_completion(body).expect_err("length must not be success");
        assert!(error.message.contains("截断"));
        match consume_sse_block(
            r#"data: {"choices":[{"delta":{"content":"你"},"finish_reason":"length"}]}"#,
        ) {
            SseEvent::Error(message) => assert!(message.contains("截断")),
            other => panic!("expected truncation error, got {other:?}"),
        }
    }

    #[test]
    fn parses_sse_delta() {
        assert_eq!(
            parse_sse_line(r#"data: {"choices":[{"delta":{"content":"你"}}]}"#).as_deref(),
            Some("你")
        );
        assert_eq!(parse_sse_line("data: [DONE]"), None);
    }

    #[test]
    fn omits_optional_sampling() {
        let config = json!({
            "apiKey": "sk-test",
            "baseUrl": "https://api.openai.com/v1",
            "model": "gpt-4o-mini"
        });
        let (_, _, body) = prepare(&config, "hi", "en", "zh-CN", false).unwrap();
        let value: Value = serde_json::from_slice(&body).unwrap();
        assert!(value.get("temperature").is_none());
        assert!(value.get("top_p").is_none());
    }

    #[test]
    fn rejects_localhost_prefix_remote() {
        let config = json!({
            "apiKey": "sk-test",
            "baseUrl": "http://localhost.attacker.invalid/v1",
            "model": "gpt"
        });
        assert!(prepare(&config, "hi", "en", "zh-CN", false).is_err());
    }

    #[test]
    fn allows_empty_api_key_without_auth_header() {
        let config = json!({
            "apiKey": "",
            "baseUrl": "https://example.test/v1",
            "model": "gpt-4o-mini"
        });
        let (url, headers, _) = prepare(&config, "hi", "en", "zh-CN", false).unwrap();
        assert_eq!(url, "https://example.test/v1/chat/completions");
        assert!(headers.is_empty());
    }

    #[test]
    fn template_does_not_expand_text_placeholders() {
        let out = expand_prompt_template("X {{text}} Y", "literal {{to}}", "en", "Japanese");
        assert_eq!(out, "X literal {{to}} Y");
    }
}
