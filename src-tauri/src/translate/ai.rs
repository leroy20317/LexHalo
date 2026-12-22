//! Native and compatible AI protocols. Request shapes follow the docs cited in
//! `src/content/adapters.json` (checked 2026-10-23). No live credentials are used here.

use crate::content::{self, PreparedTask};
use crate::lang_map;
use crate::net::{
    classify_reqwest, classify_status, endpoint_allows_plaintext_http, send, wait_cancel, NetError,
    PreparedRequest, MAX_RESPONSE_BYTES,
};
use reqwest::{Client, Method};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

const STREAM_LIMIT: usize = 1024 * 1024;

#[derive(Clone, Debug)]
pub struct Outbound {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Value,
}

pub fn prepare_outbound(
    kind: &str,
    config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    stream: bool,
) -> Result<Outbound, NetError> {
    match kind {
        "openai-responses" => prepare_responses(config, text, source_lang, target_lang, stream),
        "claude" => prepare_claude(config, text, source_lang, target_lang, stream),
        "gemini" => prepare_gemini(config, text, source_lang, target_lang, stream),
        "azure-openai" => prepare_azure(config, text, source_lang, target_lang, stream),
        "ollama" => prepare_ollama(config, text, source_lang, target_lang, stream),
        "qwen-mt" => prepare_qwen(config, text, source_lang, target_lang, stream),
        "hunyuan-mt" => prepare_hunyuan(config, text, source_lang, target_lang, stream),
        other => Err(NetError::new(
            "unsupported",
            format!("{other} 适配器尚未实现"),
        )),
    }
}

pub async fn translate(
    kind: &str,
    client: &Client,
    config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let outbound = prepare_outbound(kind, config, text, source_lang, target_lang, false)?;
    let response = send(
        client,
        PreparedRequest {
            method: Method::POST,
            url: outbound.url,
            headers: outbound.headers,
            body: Some(serde_json::to_vec(&outbound.body).unwrap_or_default()),
            content_type: Some("application/json".into()),
        },
        cancel,
    )
    .await?;
    parse_unary(kind, &response.text())
}

pub async fn translate_stream(
    kind: &str,
    client: &Client,
    config: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
    mut on_delta: impl FnMut(String),
) -> Result<String, NetError> {
    let outbound = prepare_outbound(kind, config, text, source_lang, target_lang, true)?;
    if cancel.load(Ordering::SeqCst) {
        return Err(NetError::new("cancelled", "已取消"));
    }
    let mut request = client.post(&outbound.url);
    for (key, value) in &outbound.headers {
        request = request.header(key, value);
    }
    let pending = request
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(serde_json::to_vec(&outbound.body).unwrap_or_default())
        .send();
    let mut response = tokio::select! {
        result = pending => result.map_err(classify_reqwest)?,
        _ = wait_cancel(cancel) => return Err(NetError::new("cancelled", "已取消")),
    };
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        let body = read_error_body(&mut response, cancel).await?;
        return Err(classify_status(status, &body));
    }
    let mut assembled = String::new();
    // 缓存原始字节流，待构成完整 UTF-8 序列后再解码。
    let mut utf8_pending = Vec::new();
    let mut carry = String::new();
    let mut bytes = 0usize;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(NetError::new("cancelled", "已取消"));
        }
        let next = tokio::select! {
            chunk = response.chunk() => chunk,
            _ = wait_cancel(cancel) => return Err(NetError::new("cancelled", "已取消")),
        };
        let Some(chunk) = next.map_err(classify_reqwest)? else {
            break;
        };
        bytes += chunk.len();
        if bytes > STREAM_LIMIT || bytes > MAX_RESPONSE_BYTES {
            return Err(NetError::new("protocol", "流式响应超过上限"));
        }
        utf8_pending.extend_from_slice(&chunk);
        if let Some(decoded) = decode_utf8_prefix(&mut utf8_pending)? {
            carry.push_str(&decoded);
        }
        while let Some(split) = find_event_split(kind, carry.as_bytes()) {
            let block = std::str::from_utf8(&carry.as_bytes()[..split.0])
                .map_err(|_| NetError::new("protocol", "流式响应不是合法 UTF-8"))?
                .to_string();
            carry = std::str::from_utf8(&carry.as_bytes()[split.1..])
                .map_err(|_| NetError::new("protocol", "流式响应不是合法 UTF-8"))?
                .to_string();
            match consume_stream_block(kind, &block, &assembled) {
                StreamPiece::Delta(next_text) => {
                    assembled = next_text;
                    on_delta(assembled.clone());
                }
                StreamPiece::DeltaDone(next_text) => {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(NetError::new("cancelled", "已取消"));
                    }
                    assembled = next_text;
                    on_delta(assembled.clone());
                    return non_empty(&assembled);
                }
                StreamPiece::Done => {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(NetError::new("cancelled", "已取消"));
                    }
                    return non_empty(&assembled);
                }
                StreamPiece::Ignore => {}
                StreamPiece::Error(message) => return Err(NetError::new("protocol", message)),
            }
        }
    }
    if !utf8_pending.is_empty() {
        return Err(NetError::new("protocol", "流式响应在字符边界处截断"));
    }
    Err(NetError::new("protocol", "流式响应未正常结束"))
}

pub async fn discover_models(
    client: &Client,
    config: &Value,
    cancel: &Arc<AtomicBool>,
) -> Result<Vec<String>, NetError> {
    let kind = config.get("type").and_then(Value::as_str).unwrap_or("");
    if !content::adapter_spec(kind).is_some_and(|item| item.model_discovery) {
        return Err(NetError::new("unsupported", "该服务不能获取模型列表"));
    }
    let (url, headers) = discover_request(kind, config)?;
    let response = send(
        client,
        PreparedRequest {
            method: Method::GET,
            url,
            headers,
            body: None,
            content_type: None,
        },
        cancel,
    )
    .await?;
    parse_models(kind, &response.text())
}

fn prompts(config: &Value, text: &str, source_lang: &str, target_lang: &str) -> (String, String) {
    if config
        .get("_lexhaloPromptReady")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return (
            config
                .get("systemPrompt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            config
                .get("userPrompt")
                .and_then(Value::as_str)
                .unwrap_or(text)
                .to_string(),
        );
    }
    let from = lang_map::openai_lang_label(source_lang);
    let to = lang_map::openai_lang_label(target_lang);
    let system = config
        .get("systemPrompt")
        .and_then(Value::as_str)
        .unwrap_or(
            "You are a translation engine. Translate the user text. Return only the translation.",
        );
    let user = config
        .get("userPrompt")
        .and_then(Value::as_str)
        .unwrap_or("Translate the following text from {{from}} to {{to}}:\n{{text}}");
    (
        content::expand_template(system, text, &from, &to),
        content::expand_template(user, text, &from, &to),
    )
}

fn source_text<'a>(config: &'a Value, text: &'a str) -> &'a str {
    config
        .get("_lexhaloSourceText")
        .and_then(Value::as_str)
        .unwrap_or(text)
}

fn optional_key(config: &Value) -> Option<String> {
    let key = config
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if key.is_empty() {
        None
    } else {
        Some(key.to_string())
    }
}

fn require_key(config: &Value) -> Result<String, NetError> {
    let key = config
        .get("apiKey")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if key.is_empty() {
        Err(NetError::new("auth", "缺少 API Key"))
    } else {
        Ok(key)
    }
}

fn require_model(config: &Value) -> Result<String, NetError> {
    let model = config
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if model.is_empty() {
        Err(NetError::new("config", "未填写模型 ID"))
    } else {
        Ok(model)
    }
}

fn base_url(config: &Value, default: &str) -> Result<String, NetError> {
    let raw = config
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or(default)
        .trim()
        .trim_end_matches('/');
    let _ = endpoint_allows_plaintext_http(raw)?;
    Ok(raw.to_string())
}

fn prepare_responses(
    config: &Value,
    text: &str,
    source: &str,
    target: &str,
    stream: bool,
) -> Result<Outbound, NetError> {
    let key = optional_key(config);
    let model = require_model(config)?;
    let base = base_url(config, "https://api.openai.com/v1")?;
    let url = if base.ends_with("/responses") {
        base
    } else {
        format!("{base}/responses")
    };
    let (system, user) = prompts(config, text, source, target);
    let mut body = json!({
        "model": model,
        "input": user,
        "store": false,
        "stream": stream
    });
    if !system.is_empty() {
        body["instructions"] = json!(system);
    }
    if let Some(max_tokens) = config.get("maxTokens").and_then(Value::as_u64) {
        body["max_output_tokens"] = json!(max_tokens);
    }
    if let Some(temp) = config.get("temperature").and_then(Value::as_f64) {
        body["temperature"] = json!(temp);
    }
    if let Some(top_p) = config.get("topP").and_then(Value::as_f64) {
        body["top_p"] = json!(top_p);
    }
    let headers = match key {
        Some(token) => vec![("Authorization".into(), format!("Bearer {token}"))],
        None => Vec::new(),
    };
    Ok(Outbound { url, headers, body })
}

fn prepare_claude(
    config: &Value,
    text: &str,
    source: &str,
    target: &str,
    stream: bool,
) -> Result<Outbound, NetError> {
    let key = require_key(config)?;
    let model = require_model(config)?;
    let base = base_url(config, "https://api.anthropic.com")?;
    let url = if base.ends_with("/messages") {
        base
    } else if base.ends_with("/v1") {
        format!("{base}/messages")
    } else {
        format!("{base}/v1/messages")
    };
    let (system, user) = prompts(config, text, source, target);
    let mut body = json!({
        "model": model,
        "max_tokens": config.get("maxTokens").and_then(Value::as_u64).unwrap_or(2048),
        "messages": [{"role": "user", "content": user}],
        "stream": stream
    });
    if !system.is_empty() {
        body["system"] = json!(system);
    }
    if let Some(temp) = config.get("temperature").and_then(Value::as_f64) {
        body["temperature"] = json!(temp);
    }
    if let Some(top_p) = config.get("topP").and_then(Value::as_f64) {
        body["top_p"] = json!(top_p);
    }
    Ok(Outbound {
        url,
        headers: vec![
            ("x-api-key".into(), key),
            ("anthropic-version".into(), "2023-06-01".into()),
        ],
        body,
    })
}

fn prepare_gemini(
    config: &Value,
    text: &str,
    source: &str,
    target: &str,
    stream: bool,
) -> Result<Outbound, NetError> {
    let key = require_key(config)?;
    let model = require_model(config)?;
    let base = base_url(config, "https://generativelanguage.googleapis.com/v1beta")?;
    let method = if stream {
        "streamGenerateContent"
    } else {
        "generateContent"
    };
    let url = format!("{base}/models/{model}:{method}");
    let (system, user) = prompts(config, text, source, target);
    let mut body = json!({
        "contents": [{"role": "user", "parts": [{"text": user}]}]
    });
    if !system.is_empty() {
        body["systemInstruction"] = json!({"parts": [{"text": system}]});
    }
    let mut generation = json!({});
    if let Some(temp) = config.get("temperature").and_then(Value::as_f64) {
        generation["temperature"] = json!(temp);
    }
    if let Some(top_p) = config.get("topP").and_then(Value::as_f64) {
        generation["topP"] = json!(top_p);
    }
    if let Some(max_tokens) = config.get("maxTokens").and_then(Value::as_u64) {
        generation["maxOutputTokens"] = json!(max_tokens);
    }
    if generation
        .as_object()
        .is_some_and(|items| !items.is_empty())
        || stream
    {
        body["generationConfig"] = generation;
    }
    let _ = target;
    Ok(Outbound {
        url: if stream {
            format!("{url}?alt=sse")
        } else {
            url
        },
        headers: vec![("x-goog-api-key".into(), key)],
        body,
    })
}

fn prepare_azure(
    config: &Value,
    text: &str,
    source: &str,
    target: &str,
    stream: bool,
) -> Result<Outbound, NetError> {
    let key = require_key(config)?;
    let deployment = config
        .get("deployment")
        .and_then(Value::as_str)
        .filter(|item| !item.trim().is_empty())
        .map(str::trim)
        .map(str::to_string)
        .or_else(|| {
            let model = config
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if model.is_empty() {
                None
            } else {
                Some(model)
            }
        })
        .ok_or_else(|| NetError::new("config", "未填写部署名称"))?;
    let base = base_url(config, "")?;
    if base.is_empty() {
        return Err(NetError::new("config", "未填写 Azure 端点"));
    }
    let version = config
        .get("apiVersion")
        .and_then(Value::as_str)
        .unwrap_or("2024-10-21");
    let url =
        format!("{base}/openai/deployments/{deployment}/chat/completions?api-version={version}");
    let (system, user) = prompts(config, text, source, target);
    let mut body = json!({
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user}
        ],
        "stream": stream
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
    Ok(Outbound {
        url,
        headers: vec![("api-key".into(), key)],
        body,
    })
}

fn prepare_ollama(
    config: &Value,
    text: &str,
    source: &str,
    target: &str,
    stream: bool,
) -> Result<Outbound, NetError> {
    let model = require_model(config)?;
    let endpoint = config
        .get("endpoint")
        .and_then(Value::as_str)
        .unwrap_or("http://127.0.0.1:11434")
        .trim()
        .trim_end_matches('/');
    let _ = endpoint_allows_plaintext_http(endpoint)?;
    let (system, user) = prompts(config, text, source, target);
    let body = json!({
        "model": model,
        "stream": stream,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user}
        ]
    });
    let mut body = body;
    let mut options = json!({});
    if let Some(temp) = config.get("temperature").and_then(Value::as_f64) {
        options["temperature"] = json!(temp);
    }
    if let Some(top_p) = config.get("topP").and_then(Value::as_f64) {
        options["top_p"] = json!(top_p);
    }
    if let Some(max_tokens) = config.get("maxTokens").and_then(Value::as_u64) {
        options["num_predict"] = json!(max_tokens);
    }
    if let Some(context_window) = config.get("contextWindow").and_then(Value::as_u64) {
        options["num_ctx"] = json!(context_window);
    }
    if options.as_object().is_some_and(|items| !items.is_empty()) {
        body["options"] = options;
    }
    Ok(Outbound {
        url: format!("{endpoint}/api/chat"),
        headers: Vec::new(),
        body,
    })
}

fn prepare_qwen(
    config: &Value,
    text: &str,
    source: &str,
    target: &str,
    stream: bool,
) -> Result<Outbound, NetError> {
    let key = require_key(config)?;
    let model = require_model(config)?;
    let base = base_url(config, "https://dashscope.aliyuncs.com/compatible-mode/v1")?;
    let url = if base.ends_with("/chat/completions") {
        base
    } else {
        format!("{base}/chat/completions")
    };
    let source_text = source_text(config, text);
    let body = json!({
        "model": model,
        "messages": [{"role": "user", "content": source_text}],
        "stream": stream,
        "translation_options": {
            "source_lang": qwen_lang(source),
            "target_lang": qwen_lang(target),
            "terms": term_objects(config)
        }
    });
    let mut body = body;
    if let Some(temp) = config.get("temperature").and_then(Value::as_f64) {
        body["temperature"] = json!(temp);
    }
    if let Some(top_p) = config.get("topP").and_then(Value::as_f64) {
        body["top_p"] = json!(top_p);
    }
    if let Some(max_tokens) = config.get("maxTokens").and_then(Value::as_u64) {
        body["max_tokens"] = json!(max_tokens);
    }
    Ok(Outbound {
        url,
        headers: vec![("Authorization".into(), format!("Bearer {key}"))],
        body,
    })
}

fn prepare_hunyuan(
    config: &Value,
    text: &str,
    source: &str,
    target: &str,
    stream: bool,
) -> Result<Outbound, NetError> {
    let key = require_key(config)?;
    let model = require_model(config)?;
    let base = base_url(config, "https://api.hunyuan.cloud.tencent.com/v1")?;
    let url = if base.ends_with("/chat/completions") {
        base
    } else {
        format!("{base}/chat/completions")
    };
    let source_text = source_text(config, text);
    let instruction = hunyuan_instruction(target, config);
    let body = json!({
        "model": model,
        "stream": stream,
        "messages": [{
            "role": "user",
            "content": format!("{instruction}\n\n{source_text}")
        }]
    });
    let mut body = body;
    if let Some(temp) = config.get("temperature").and_then(Value::as_f64) {
        body["temperature"] = json!(temp);
    }
    if let Some(top_p) = config.get("topP").and_then(Value::as_f64) {
        body["top_p"] = json!(top_p);
    }
    if let Some(max_tokens) = config.get("maxTokens").and_then(Value::as_u64) {
        body["max_tokens"] = json!(max_tokens);
    }
    let _ = source;
    Ok(Outbound {
        url,
        headers: vec![("Authorization".into(), format!("Bearer {key}"))],
        body,
    })
}

fn qwen_lang(code: &str) -> String {
    match lang_map::openai_lang_label(code).as_str() {
        "Simplified Chinese" | "Traditional Chinese" => "Chinese".into(),
        "auto-detect" => "auto".into(),
        other => other.to_string(),
    }
}

fn hunyuan_name(code: &str) -> String {
    match lang_map::openai_lang_label(code).as_str() {
        "Simplified Chinese" => "简体中文".into(),
        "Traditional Chinese" => "繁体中文".into(),
        "English" => "英语".into(),
        "Japanese" => "日语".into(),
        "Korean" => "韩语".into(),
        "auto-detect" => "自动识别的语言".into(),
        other => other.to_string(),
    }
}

fn hunyuan_instruction(target: &str, config: &Value) -> String {
    let mut lines = vec![format!(
        "把下面的文本翻译成{}，不要额外解释。",
        hunyuan_name(target)
    )];
    let terms = term_objects(config);
    if let Some(items) = terms.as_array() {
        if !items.is_empty() {
            lines.push("注意以下术语：".into());
            for item in items {
                let source = item.get("source").and_then(Value::as_str).unwrap_or("");
                let target = item.get("target").and_then(Value::as_str).unwrap_or("");
                let conflict = item
                    .get("conflict")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if conflict {
                    let alts = item
                        .get("alternatives")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let mut choices = vec![target.to_string()];
                    for alt in alts {
                        if let Some(text) = alt.as_str() {
                            choices.push(text.to_string());
                        }
                    }
                    lines.push(format!("- {source} 有多种译法：{}", choices.join("；")));
                } else {
                    lines.push(format!("- {source} 翻译为 {target}"));
                }
            }
        }
    }
    lines.join("\n")
}

fn term_objects(config: &Value) -> Value {
    config.get("_lexhaloTerms").cloned().unwrap_or(json!([]))
}

fn parse_unary(kind: &str, body: &str) -> Result<String, NetError> {
    let value: Value =
        serde_json::from_str(body).map_err(|_| NetError::new("protocol", "响应不是 JSON"))?;
    if let Some(message) = value.pointer("/error/message").and_then(Value::as_str) {
        return Err(classify_status(400, message));
    }
    if kind == "openai-responses" {
        match value.get("status").and_then(Value::as_str) {
            Some("completed") => {}
            Some(status) => {
                return Err(NetError::new(
                    "protocol",
                    format!("Responses 响应未完成（{status}）"),
                ));
            }
            None => return Err(NetError::new("protocol", "Responses 响应缺少完成状态")),
        }
    }
    let text = match kind {
        "openai-responses" => response_output_text(&value),
        "claude" => {
            if let Some(reason) = value.pointer("/stop_reason").and_then(Value::as_str) {
                if !matches!(reason, "end_turn" | "stop_sequence") {
                    return Err(NetError::new("protocol", format!("响应结束原因 {reason}")));
                }
            }
            first_text(&value, "/content/0/text")
        }
        "gemini" => {
            if let Some(reason) = value
                .pointer("/candidates/0/finishReason")
                .and_then(Value::as_str)
            {
                if reason != "STOP" {
                    return Err(NetError::new("protocol", format!("响应结束原因 {reason}")));
                }
            }
            first_text(&value, "/candidates/0/content/parts/0/text")
        }
        "ollama" => {
            if value.get("done").and_then(Value::as_bool) != Some(true) {
                return Err(NetError::new("protocol", "Ollama 响应未正常结束"));
            }
            if let Some(reason) = value.get("done_reason").and_then(Value::as_str) {
                if reason != "stop" {
                    return Err(NetError::new("protocol", format!("响应结束原因 {reason}")));
                }
            }
            first_text(&value, "/message/content")
        }
        _ => {
            if let Some(reason) = value
                .pointer("/choices/0/finish_reason")
                .and_then(Value::as_str)
            {
                if reason != "stop" {
                    return Err(NetError::new("protocol", format!("响应结束原因 {reason}")));
                }
            }
            first_text(&value, "/choices/0/message/content")
        }
    }
    .unwrap_or_default();
    non_empty(text.trim())
}

fn response_output_text(value: &Value) -> Option<String> {
    if let Some(text) = value.get("output_text").and_then(Value::as_str) {
        if !text.trim().is_empty() {
            return Some(text.to_string());
        }
    }
    let mut parts = Vec::new();
    for output in value.get("output").and_then(Value::as_array)? {
        let Some(contents) = output.get("content").and_then(Value::as_array) else {
            continue;
        };
        for content in contents {
            let kind = content.get("type").and_then(Value::as_str).unwrap_or("");
            if matches!(kind, "output_text" | "text") {
                if let Some(text) = content.get("text").and_then(Value::as_str) {
                    parts.push(text);
                }
            }
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.concat())
    }
}

fn first_text(value: &Value, pointer: &str) -> Option<String> {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn non_empty(text: &str) -> Result<String, NetError> {
    if text.trim().is_empty() {
        Err(NetError::new("protocol", "模型没有返回译文"))
    } else {
        Ok(text.trim().to_string())
    }
}

#[derive(Debug)]
enum StreamPiece {
    Delta(String),
    DeltaDone(String),
    Done,
    Ignore,
    Error(String),
}

fn decode_utf8_prefix(buffer: &mut Vec<u8>) -> Result<Option<String>, NetError> {
    match std::str::from_utf8(buffer) {
        Ok(text) => {
            let decoded = text.to_string();
            buffer.clear();
            Ok(Some(decoded))
        }
        Err(error) => {
            let valid = error.valid_up_to();
            if error.error_len().is_some() {
                return Err(NetError::new("protocol", "流式响应不是合法 UTF-8"));
            }
            if valid == 0 {
                return Ok(None);
            }
            let decoded = std::str::from_utf8(&buffer[..valid])
                .map_err(|_| NetError::new("protocol", "流式响应不是合法 UTF-8"))?
                .to_string();
            buffer.drain(..valid);
            Ok(Some(decoded))
        }
    }
}

fn find_event_split(kind: &str, text: &[u8]) -> Option<(usize, usize)> {
    if let Some(index) = text.windows(4).position(|window| window == b"\r\n\r\n") {
        return Some((index, index + 4));
    }
    if let Some(index) = text.windows(2).position(|window| window == b"\n\n") {
        return Some((index, index + 2));
    }
    if kind == "ollama" {
        text.iter()
            .position(|byte| *byte == b'\n')
            .map(|index| (index, index + 1))
    } else {
        None
    }
}

fn consume_stream_block(kind: &str, block: &str, assembled: &str) -> StreamPiece {
    if kind == "ollama" {
        return consume_ollama_line(block, assembled);
    }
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
        return StreamPiece::Ignore;
    }
    if data == "[DONE]" {
        return if matches!(kind, "azure-openai" | "qwen-mt" | "hunyuan-mt") {
            StreamPiece::Done
        } else {
            StreamPiece::Error("流式响应未使用有效完成事件".into())
        };
    }
    let value: Value = match serde_json::from_str(&data) {
        Ok(value) => value,
        Err(_) => return StreamPiece::Error("流式响应事件不是 JSON".into()),
    };
    if let Some(message) = value.pointer("/error/message").and_then(Value::as_str) {
        return StreamPiece::Error(message.to_string());
    }
    match kind {
        "openai-responses" => {
            let event = value.get("type").and_then(Value::as_str).unwrap_or("");
            if event == "response.output_text.delta" {
                let delta = value.get("delta").and_then(Value::as_str).unwrap_or("");
                return StreamPiece::Delta(format!("{assembled}{delta}"));
            }
            if event == "response.completed" {
                return match value.pointer("/response/status").and_then(Value::as_str) {
                    Some("completed") => StreamPiece::Done,
                    Some(status) => StreamPiece::Error(format!("Responses 响应未完成（{status}）")),
                    None => StreamPiece::Error("Responses 响应缺少完成状态".into()),
                };
            }
            if event == "response.incomplete" || event == "response.failed" || event == "error" {
                return StreamPiece::Error("Responses 响应未完成或失败".into());
            }
            StreamPiece::Ignore
        }
        "claude" => {
            let event = value.get("type").and_then(Value::as_str).unwrap_or("");
            if event == "content_block_delta" {
                let delta = value
                    .pointer("/delta/text")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                return StreamPiece::Delta(format!("{assembled}{delta}"));
            }
            if event == "message_stop" {
                return StreamPiece::Done;
            }
            if event == "message_delta" {
                if let Some(reason) = value.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    return if matches!(reason, "end_turn" | "stop_sequence") {
                        StreamPiece::Done
                    } else {
                        StreamPiece::Error(format!("流式结束原因 {reason}"))
                    };
                }
            }
            StreamPiece::Ignore
        }
        "gemini" => {
            let delta = value
                .pointer("/candidates/0/content/parts/0/text")
                .and_then(Value::as_str)
                .unwrap_or("");
            match value
                .pointer("/candidates/0/finishReason")
                .and_then(Value::as_str)
            {
                Some("STOP") if !delta.is_empty() => {
                    StreamPiece::DeltaDone(format!("{assembled}{delta}"))
                }
                Some("STOP") => StreamPiece::Done,
                Some(reason) => StreamPiece::Error(format!("流式结束原因 {reason}")),
                None if delta.is_empty() => StreamPiece::Ignore,
                None => StreamPiece::Delta(format!("{assembled}{delta}")),
            }
        }
        "qwen-mt" => {
            let piece = value
                .pointer("/choices/0/delta/content")
                .and_then(Value::as_str)
                .unwrap_or("");
            if let Some(reason) = value
                .pointer("/choices/0/finish_reason")
                .and_then(Value::as_str)
            {
                if reason != "stop" {
                    return StreamPiece::Error(format!("流式结束原因 {reason}"));
                }
                return if piece.is_empty() {
                    StreamPiece::Done
                } else {
                    StreamPiece::DeltaDone(merge_qwen_piece(assembled, piece))
                };
            }
            if piece.is_empty() {
                return StreamPiece::Ignore;
            }
            StreamPiece::Delta(merge_qwen_piece(assembled, piece))
        }
        _ => {
            let delta = value
                .pointer("/choices/0/delta/content")
                .and_then(Value::as_str)
                .unwrap_or("");
            match value
                .pointer("/choices/0/finish_reason")
                .and_then(Value::as_str)
            {
                Some("stop") if !delta.is_empty() => {
                    StreamPiece::DeltaDone(format!("{assembled}{delta}"))
                }
                Some("stop") => StreamPiece::Done,
                Some(reason) => StreamPiece::Error(format!("流式结束原因 {reason}")),
                None if delta.is_empty() => StreamPiece::Ignore,
                None => StreamPiece::Delta(format!("{assembled}{delta}")),
            }
        }
    }
}

fn consume_ollama_line(block: &str, assembled: &str) -> StreamPiece {
    let line = block
        .lines()
        .find(|line| line.trim_start().starts_with('{'))
        .unwrap_or(block)
        .trim();
    if line.is_empty() {
        return StreamPiece::Ignore;
    }
    let value: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(_) => return StreamPiece::Ignore,
    };
    if value.get("done").and_then(Value::as_bool).unwrap_or(false) {
        if let Some(reason) = value.get("done_reason").and_then(Value::as_str) {
            if reason != "stop" {
                return StreamPiece::Error(format!("流式结束原因 {reason}"));
            }
        }
        let piece = value
            .pointer("/message/content")
            .and_then(Value::as_str)
            .unwrap_or("");
        if piece.is_empty() {
            StreamPiece::Done
        } else {
            StreamPiece::DeltaDone(format!("{assembled}{piece}"))
        }
    } else {
        let piece = value
            .pointer("/message/content")
            .and_then(Value::as_str)
            .unwrap_or("");
        if piece.is_empty() {
            StreamPiece::Ignore
        } else {
            StreamPiece::Delta(format!("{assembled}{piece}"))
        }
    }
}

pub fn merge_qwen_piece(assembled: &str, piece: &str) -> String {
    if piece.starts_with(assembled) {
        piece.to_string()
    } else {
        format!("{assembled}{piece}")
    }
}

fn discover_request(
    kind: &str,
    config: &Value,
) -> Result<(String, Vec<(String, String)>), NetError> {
    match kind {
        "ollama" => {
            let endpoint = config
                .get("endpoint")
                .and_then(Value::as_str)
                .unwrap_or("http://127.0.0.1:11434")
                .trim()
                .trim_end_matches('/');
            let _ = endpoint_allows_plaintext_http(endpoint)?;
            Ok((format!("{endpoint}/api/tags"), Vec::new()))
        }
        "claude" => {
            let key = require_key(config)?;
            let base = base_url(config, "https://api.anthropic.com")?;
            let url = if base.ends_with("/v1") {
                format!("{base}/models")
            } else {
                format!("{base}/v1/models")
            };
            Ok((
                url,
                vec![
                    ("x-api-key".into(), key),
                    ("anthropic-version".into(), "2023-06-01".into()),
                ],
            ))
        }
        "gemini" => {
            let key = require_key(config)?;
            let base = base_url(config, "https://generativelanguage.googleapis.com/v1beta")?;
            Ok((
                format!("{base}/models"),
                vec![("x-goog-api-key".into(), key)],
            ))
        }
        "azure-openai" => {
            let key = require_key(config)?;
            let base = base_url(config, "")?;
            if base.is_empty() {
                return Err(NetError::new("config", "未填写 Azure 端点"));
            }
            let version = config
                .get("apiVersion")
                .and_then(Value::as_str)
                .unwrap_or("2024-10-21");
            Ok((
                format!("{base}/openai/deployments?api-version={version}"),
                vec![("api-key".into(), key)],
            ))
        }
        _ => {
            let headers = if kind == "qwen-mt" || kind == "hunyuan-mt" {
                let key = require_key(config)?;
                vec![("Authorization".into(), format!("Bearer {key}"))]
            } else {
                match optional_key(config) {
                    Some(key) => vec![("Authorization".into(), format!("Bearer {key}"))],
                    None => Vec::new(),
                }
            };
            let default = if kind == "qwen-mt" {
                "https://dashscope.aliyuncs.com/compatible-mode/v1"
            } else if kind == "hunyuan-mt" {
                "https://api.hunyuan.cloud.tencent.com/v1"
            } else {
                "https://api.openai.com/v1"
            };
            let mut base = base_url(config, default)?;
            if let Some(stripped) = base.strip_suffix("/chat/completions") {
                base = stripped.to_string();
            }
            Ok((format!("{base}/models"), headers))
        }
    }
}

fn parse_models(kind: &str, body: &str) -> Result<Vec<String>, NetError> {
    let value: Value =
        serde_json::from_str(body).map_err(|_| NetError::new("protocol", "模型列表不是 JSON"))?;
    if let Some(message) = value.pointer("/error/message").and_then(Value::as_str) {
        return Err(classify_status(400, message));
    }
    let mut names = Vec::new();
    if kind == "ollama" {
        if let Some(items) = value.get("models").and_then(Value::as_array) {
            for item in items {
                if let Some(name) = item.get("name").and_then(Value::as_str) {
                    names.push(name.to_string());
                }
            }
        }
    } else if kind == "gemini" {
        if let Some(items) = value.get("models").and_then(Value::as_array) {
            for item in items {
                if let Some(name) = item.get("name").and_then(Value::as_str) {
                    names.push(name.trim_start_matches("models/").to_string());
                }
            }
        }
    } else if kind == "azure-openai" {
        let items = value
            .get("data")
            .or_else(|| value.get("value"))
            .and_then(Value::as_array);
        if let Some(items) = items {
            for item in items {
                if let Some(name) = item
                    .get("id")
                    .and_then(Value::as_str)
                    .or_else(|| item.get("model").and_then(Value::as_str))
                {
                    names.push(name.to_string());
                }
            }
        }
    } else if let Some(items) = value.get("data").and_then(Value::as_array) {
        for item in items {
            if let Some(name) = item.get("id").and_then(Value::as_str) {
                names.push(name.to_string());
            }
        }
    }
    if names.is_empty() {
        return Err(NetError::new("empty", "没有返回可选模型"));
    }
    Ok(names)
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
            chunk = response.chunk() => chunk.map_err(classify_reqwest)?,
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

pub fn overlay_for_test(config: &mut Value, prepared: &PreparedTask) {
    content::apply_prepared_config(config, prepared);
}

#[cfg(test)]
mod tests {
    use super::{
        consume_ollama_line, consume_stream_block, decode_utf8_prefix, merge_qwen_piece,
        parse_models, parse_unary, prepare_outbound, translate_stream, StreamPiece,
    };
    use crate::content;
    use reqwest::Client;
    use serde_json::{json, Value};
    use std::io::{ErrorKind, Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;
    use std::thread;
    use std::time::Duration;

    fn spawn_chunked_response(
        chunks: Vec<Vec<u8>>,
        delay_after_chunk_ms: u64,
    ) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let address = format!(
            "http://{}",
            listener.local_addr().expect("loopback address")
        );
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept request");
            read_request(&mut stream);
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
                )
                .expect("write response headers");
            for chunk in chunks {
                if let Err(error) = write!(stream, "{:X}\r\n", chunk.len()) {
                    if disconnect_is_expected(&error) {
                        return;
                    }
                    panic!("loopback response write failed: {error}");
                }
                if let Err(error) = stream.write_all(&chunk) {
                    if disconnect_is_expected(&error) {
                        return;
                    }
                    panic!("loopback response write failed: {error}");
                }
                if let Err(error) = stream.write_all(b"\r\n") {
                    if disconnect_is_expected(&error) {
                        return;
                    }
                    panic!("loopback response write failed: {error}");
                }
                if let Err(error) = stream.flush() {
                    if disconnect_is_expected(&error) {
                        return;
                    }
                    panic!("loopback response write failed: {error}");
                }
                if delay_after_chunk_ms > 0 {
                    thread::sleep(Duration::from_millis(delay_after_chunk_ms));
                }
            }
            if let Err(error) = stream.write_all(b"0\r\n\r\n") {
                if disconnect_is_expected(&error) {
                    return;
                }
                panic!("loopback response write failed: {error}");
            }
            if let Err(error) = stream.flush() {
                if disconnect_is_expected(&error) {
                    return;
                }
                panic!("loopback response write failed: {error}");
            }
        });
        (address, handle)
    }

    fn disconnect_is_expected(error: &std::io::Error) -> bool {
        matches!(
            error.kind(),
            ErrorKind::BrokenPipe | ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted
        )
    }

    fn read_request(stream: &mut TcpStream) {
        let mut request = Vec::new();
        let mut buffer = [0u8; 1024];
        while !request.windows(4).any(|window| window == b"\r\n\r\n") {
            let count = stream.read(&mut buffer).expect("read request");
            if count == 0 {
                break;
            }
            request.extend_from_slice(&buffer[..count]);
        }
    }

    fn loopback_config(base_url: &str) -> Value {
        let mut config = config("openai-responses");
        config["baseUrl"] = json!(base_url);
        config
    }

    fn config(kind: &str) -> Value {
        json!({
            "type": kind,
            "apiKey": "test-key",
            "baseUrl": "https://example.test/v1",
            "endpoint": "http://127.0.0.1:11434",
            "model": "demo-model",
            "deployment": "demo-deploy",
            "apiVersion": "2024-10-21",
            "_lexhaloPromptReady": true,
            "systemPrompt": "专家系统",
            "userPrompt": "专家用户",
            "_lexhaloSourceText": "Call API",
            "_lexhaloTerms": [{"source": "API", "target": "接口", "conflict": false, "alternatives": []}]
        })
    }

    #[test]
    fn responses_collects_text_after_reasoning_and_rejects_incomplete() {
        let body = r#"{
            "status":"completed",
            "output":[
                {"type":"reasoning","content":[{"type":"reasoning_text","text":"internal"}]},
                {"type":"message","content":[{"type":"output_text","text":"你好"},{"type":"output_text","text":"世界"}]}
            ]
        }"#;
        assert_eq!(parse_unary("openai-responses", body).unwrap(), "你好世界");
        let incomplete = r#"{"status":"incomplete","output_text":"半截"}"#;
        assert!(parse_unary("openai-responses", incomplete).is_err());
    }

    #[test]
    fn utf8_decoder_preserves_a_split_multibyte_character() {
        let mut bytes = vec![0xe4];
        assert_eq!(decode_utf8_prefix(&mut bytes).unwrap(), None);
        bytes.extend_from_slice(&[0xbd, 0xa0]);
        assert_eq!(
            decode_utf8_prefix(&mut bytes).unwrap().as_deref(),
            Some("你")
        );
        assert!(bytes.is_empty());
    }

    #[tokio::test]
    async fn stream_transport_preserves_split_utf8_and_requires_completed_response() {
        let body = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"你\"}\n\n\
data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n";
        let bytes = body.as_bytes();
        let character = "你".as_bytes();
        let offset = bytes
            .windows(character.len())
            .position(|window| window == character)
            .expect("test character");
        let (base_url, server) = spawn_chunked_response(
            vec![bytes[..offset + 1].to_vec(), bytes[offset + 1..].to_vec()],
            0,
        );
        let client = Client::builder().no_proxy().build().unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let result = translate_stream(
            "openai-responses",
            &client,
            &loopback_config(&base_url),
            "hello",
            "en",
            "zh-CN",
            &cancel,
            |_| {},
        )
        .await;
        assert_eq!(result.unwrap(), "你");
        server.join().unwrap();
    }

    #[tokio::test]
    async fn stream_transport_rejects_eof_without_terminal_event() {
        let body = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"半截\"}\n\n";
        let (base_url, server) = spawn_chunked_response(vec![body.as_bytes().to_vec()], 0);
        let client = Client::builder().no_proxy().build().unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let error = translate_stream(
            "openai-responses",
            &client,
            &loopback_config(&base_url),
            "hello",
            "en",
            "zh-CN",
            &cancel,
            |_| {},
        )
        .await
        .expect_err("EOF without completed event must fail");
        assert!(error.message.contains("未正常结束"));
        server.join().unwrap();
    }

    #[tokio::test]
    async fn stream_transport_rejects_responses_incomplete_event() {
        let body = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"半截\"}\n\n\
data: {\"type\":\"response.incomplete\",\"response\":{\"status\":\"incomplete\"}}\n\n";
        let (base_url, server) = spawn_chunked_response(vec![body.as_bytes().to_vec()], 0);
        let client = Client::builder().no_proxy().build().unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let error = translate_stream(
            "openai-responses",
            &client,
            &loopback_config(&base_url),
            "hello",
            "en",
            "zh-CN",
            &cancel,
            |_| {},
        )
        .await
        .expect_err("incomplete event must fail");
        assert!(error.message.contains("未完成"));
        server.join().unwrap();
    }

    #[tokio::test]
    async fn stream_transport_honors_cancellation_while_waiting_for_next_chunk() {
        let first = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"你\"}\n\n";
        let second =
            "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n";
        let (base_url, server) = spawn_chunked_response(
            vec![first.as_bytes().to_vec(), second.as_bytes().to_vec()],
            300,
        );
        let client = Client::builder().no_proxy().build().unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let task_cancel = Arc::clone(&cancel);
        let (signal, ready) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let mut signal = Some(signal);
            translate_stream(
                "openai-responses",
                &client,
                &loopback_config(&base_url),
                "hello",
                "en",
                "zh-CN",
                &task_cancel,
                move |_| {
                    if let Some(signal) = signal.take() {
                        let _ = signal.send(());
                    }
                },
            )
            .await
        });
        ready.await.expect("first delta");
        cancel.store(true, std::sync::atomic::Ordering::SeqCst);
        let error = task.await.unwrap().expect_err("cancel must fail");
        assert_eq!(error.kind, "cancelled");
        server.join().unwrap();
    }

    #[test]
    fn qwen_sends_terms_and_not_the_expert_prompt() {
        let outbound = prepare_outbound(
            "qwen-mt",
            &config("qwen-mt"),
            "ignored",
            "en",
            "zh-CN",
            false,
        )
        .unwrap();
        let body = outbound.body.to_string();
        assert!(body.contains("translation_options"));
        assert!(body.contains("接口"));
        assert!(body.contains("Call API"));
        assert!(!body.contains("专家系统"));
        assert!(!body.contains("temperature"));
        assert!(outbound.url.contains("chat/completions"));
    }

    #[test]
    fn hunyuan_uses_local_terms_without_remote_glossary() {
        let outbound = prepare_outbound(
            "hunyuan-mt",
            &config("hunyuan-mt"),
            "ignored",
            "en",
            "zh-CN",
            false,
        )
        .unwrap();
        let body = outbound.body.to_string();
        assert!(body.contains("接口"));
        assert!(body.contains("Call API"));
        assert!(!body.contains("专家系统"));
        assert!(!body.contains("GlossaryIDs"));
    }

    #[test]
    fn responses_claude_gemini_azure_and_ollama_shapes() {
        let responses = prepare_outbound(
            "openai-responses",
            &config("openai-responses"),
            "x",
            "en",
            "zh-CN",
            true,
        )
        .unwrap();
        assert!(responses.url.ends_with("/responses"));
        assert_eq!(responses.body["instructions"], "专家系统");
        assert_eq!(responses.body["store"], false);
        let claude =
            prepare_outbound("claude", &config("claude"), "x", "en", "zh-CN", false).unwrap();
        assert!(claude.url.ends_with("/messages"));
        assert_eq!(claude.body["system"], "专家系统");
        assert!(claude.headers.iter().any(|(key, _)| key == "x-api-key"));
        let gemini =
            prepare_outbound("gemini", &config("gemini"), "x", "en", "zh-CN", false).unwrap();
        assert!(gemini.url.contains("generateContent"));
        assert!(gemini
            .headers
            .iter()
            .any(|(key, _)| key == "x-goog-api-key"));
        let azure = prepare_outbound(
            "azure-openai",
            &config("azure-openai"),
            "x",
            "en",
            "zh-CN",
            false,
        )
        .unwrap();
        assert!(azure
            .url
            .contains("/openai/deployments/demo-deploy/chat/completions"));
        assert!(azure.headers.iter().any(|(key, _)| key == "api-key"));
        let ollama =
            prepare_outbound("ollama", &config("ollama"), "x", "en", "zh-CN", true).unwrap();
        assert!(ollama.url.ends_with("/api/chat"));
        assert_eq!(ollama.body["messages"][0]["content"], "专家系统");
    }

    #[test]
    fn sampling_parameters_use_each_protocol_shape() {
        let mut cfg = config("openai-responses");
        cfg["temperature"] = json!(0.2);
        cfg["topP"] = json!(0.8);
        cfg["maxTokens"] = json!(123);
        cfg["contextWindow"] = json!(8192);
        let responses =
            prepare_outbound("openai-responses", &cfg, "x", "en", "zh-CN", false).unwrap();
        assert_eq!(responses.body["temperature"], 0.2);
        assert_eq!(responses.body["top_p"], 0.8);
        assert_eq!(responses.body["max_output_tokens"], 123);
        let claude = prepare_outbound("claude", &cfg, "x", "en", "zh-CN", false).unwrap();
        assert_eq!(claude.body["temperature"], 0.2);
        assert_eq!(claude.body["top_p"], 0.8);
        let gemini = prepare_outbound("gemini", &cfg, "x", "en", "zh-CN", false).unwrap();
        assert_eq!(gemini.body["generationConfig"]["temperature"], 0.2);
        assert_eq!(gemini.body["generationConfig"]["topP"], 0.8);
        assert_eq!(gemini.body["generationConfig"]["maxOutputTokens"], 123);
        let azure = prepare_outbound("azure-openai", &cfg, "x", "en", "zh-CN", false).unwrap();
        assert_eq!(azure.body["temperature"], 0.2);
        assert_eq!(azure.body["top_p"], 0.8);
        assert_eq!(azure.body["max_tokens"], 123);
        let ollama = prepare_outbound("ollama", &cfg, "x", "en", "zh-CN", false).unwrap();
        assert_eq!(ollama.body["options"]["temperature"], 0.2);
        assert_eq!(ollama.body["options"]["top_p"], 0.8);
        assert_eq!(ollama.body["options"]["num_predict"], 123);
        assert_eq!(ollama.body["options"]["num_ctx"], 8192);
    }

    #[test]
    fn stream_parsers_and_qwen_cumulative_chunks() {
        assert_eq!(merge_qwen_piece("I", "I didn't"), "I didn't");
        assert_eq!(merge_qwen_piece("I", " did"), "I did");
        let delta = consume_stream_block(
            "openai-responses",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"你\"}",
            "",
        );
        match delta {
            StreamPiece::Delta(text) => assert_eq!(text, "你"),
            _ => panic!("delta"),
        }
        let completed = consume_stream_block(
            "openai-responses",
            "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}",
            "你好",
        );
        assert!(matches!(completed, StreamPiece::Done));
        let incomplete = consume_stream_block(
            "openai-responses",
            "data: {\"type\":\"response.incomplete\",\"response\":{\"status\":\"incomplete\"}}",
            "你好",
        );
        assert!(matches!(incomplete, StreamPiece::Error(_)));
        let done_marker = consume_stream_block("openai-responses", "data: [DONE]", "你好");
        assert!(matches!(done_marker, StreamPiece::Error(_)));
        let ollama_truncated = consume_ollama_line(
            "{\"model\":\"m\",\"message\":{\"content\":\"\"},\"done\":true,\"done_reason\":\"length\"}",
            "半截",
        );
        assert!(matches!(ollama_truncated, StreamPiece::Error(_)));
        let claude = consume_stream_block(
            "claude",
            "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"好\"}}",
            "",
        );
        match claude {
            StreamPiece::Delta(text) => assert_eq!(text, "好"),
            _ => panic!("claude"),
        }
        let done = consume_ollama_line(
            "{\"model\":\"m\",\"message\":{\"content\":\"\"},\"done\":true}",
            "译文",
        );
        match done {
            StreamPiece::Done => {}
            StreamPiece::Delta(text) => assert_eq!(text, "译文"),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn parsers_read_success_and_models() {
        assert_eq!(
            parse_unary(
                "openai-responses",
                r#"{"status":"completed","output_text":"你好"}"#
            )
            .unwrap(),
            "你好"
        );
        assert_eq!(
            parse_unary("claude", r#"{"content":[{"type":"text","text":"你好"}]}"#).unwrap(),
            "你好"
        );
        assert_eq!(
            parse_unary(
                "gemini",
                r#"{"candidates":[{"content":{"parts":[{"text":"你好"}]}}]}"#
            )
            .unwrap(),
            "你好"
        );
        assert_eq!(
            parse_unary(
                "ollama",
                r#"{"message":{"content":"你好"},"done":true,"done_reason":"stop"}"#
            )
            .unwrap(),
            "你好"
        );
        assert!(parse_unary("ollama", r#"{"message":{"content":"半截"},"done":false}"#).is_err());
        assert!(parse_unary(
            "ollama",
            r#"{"message":{"content":"半截"},"done":true,"done_reason":"length"}"#
        )
        .is_err());
        assert!(parse_unary(
            "claude",
            r#"{"stop_reason":"max_tokens","content":[{"type":"text","text":"半截"}]}"#
        )
        .is_err());
        assert!(parse_unary(
            "gemini",
            r#"{"candidates":[{"finishReason":"MAX_TOKENS","content":{"parts":[{"text":"半截"}]}}]}"#
        )
        .is_err());
        assert!(parse_unary(
            "azure-openai",
            r#"{"choices":[{"finish_reason":"length","message":{"content":"半截"}}]}"#
        )
        .is_err());
        assert!(parse_unary(
            "qwen-mt",
            r#"{"choices":[{"finish_reason":"length","message":{"content":"半截"}}]}"#
        )
        .is_err());
        assert!(parse_unary(
            "hunyuan-mt",
            r#"{"choices":[{"finish_reason":"length","message":{"content":"半截"}}]}"#
        )
        .is_err());
        assert!(parse_unary("openai-responses", r#"{"output_text":""}"#).is_err());
        let models = parse_models("openai", r#"{"data":[{"id":"a"},{"id":"b"}]}"#).unwrap();
        assert_eq!(models, vec!["a".to_string(), "b".to_string()]);
        let tags = parse_models("ollama", r#"{"models":[{"name":"qwen2.5:7b"}]}"#).unwrap();
        assert_eq!(tags, vec!["qwen2.5:7b".to_string()]);
    }

    #[test]
    fn openai_responses_and_models_allow_empty_key() {
        let mut bare = config("openai-responses");
        bare["apiKey"] = json!("");
        let outbound =
            prepare_outbound("openai-responses", &bare, "x", "en", "zh-CN", false).unwrap();
        assert!(outbound.headers.is_empty());
        let (_, model_headers) = super::discover_request("openai", &bare).unwrap();
        assert!(model_headers.is_empty());
    }

    #[test]
    fn missing_key_is_auth_and_deepl_cannot_discover() {
        let mut bare = config("claude");
        bare["apiKey"] = json!("");
        let error = prepare_outbound("claude", &bare, "x", "en", "zh-CN", false).unwrap_err();
        assert_eq!(error.kind, "auth");
        assert!(!content::adapter_spec("deepl").unwrap().model_discovery);
    }
}
