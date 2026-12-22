#[cfg(test)]
pub(crate) use super::TEST_LEDGER_LOCK;
use super::{
    get_task, next_task_id, record_task_accepted, record_task_cancelled, record_task_placeholder,
    remove_task, EXTERNAL_API_BIND,
};
use crate::translate::TranslateJobs;
use crate::translate::{cancel_translate, start_translate, StartTranslateRequest};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

pub const MAX_HEADER_BYTES: usize = 16 * 1024;
pub const MAX_BODY_BYTES: usize = crate::MAX_INPUT_BYTES;
pub const MAX_IMAGE_OCR_BODY_BYTES: usize = 28 * 1024 * 1024;
pub const MAX_REQUEST_BYTES: usize = MAX_HEADER_BYTES + MAX_BODY_BYTES;

fn max_body_bytes_for(method: &str, raw_path: &str) -> usize {
    let path = raw_path.split('?').next().unwrap_or(raw_path);
    if method == "POST" && path == "/v1/browser/image-ocr" {
        MAX_IMAGE_OCR_BODY_BYTES
    } else if method == "POST" && path == "/mcp" {
        super::mcp::MAX_MCP_BODY_BYTES
    } else {
        MAX_BODY_BYTES
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ReadRequestError {
    Empty,
    PayloadTooLarge,
    BadRequest(String),
    IncompleteBody,
    Io(String),
}

pub async fn listen(
    app: Option<AppHandle>,
    port: u16,
    token: Arc<std::sync::RwLock<String>>,
    script_enabled: Arc<AtomicBool>,
    mcp_enabled: Arc<AtomicBool>,
    mcp_runtime: Arc<super::mcp::McpRuntime>,
    mut shutdown: oneshot::Receiver<()>,
    ready: oneshot::Sender<Result<u16, String>>,
    stopped: oneshot::Sender<()>,
) -> Result<(), String> {
    let listener = match TcpListener::bind((EXTERNAL_API_BIND, port)).await {
        Ok(listener) => {
            let bound_port = listener
                .local_addr()
                .map(|addr| addr.port())
                .unwrap_or(port);
            let _ = ready.send(Ok(bound_port));
            listener
        }
        Err(error) => {
            let msg = format!("无法监听本机接口：{error}");
            let _ = ready.send(Err(msg.clone()));
            let _ = stopped.send(());
            return Err(msg);
        }
    };

    let mut connection_tasks = tokio::task::JoinSet::new();

    loop {
        tokio::select! {
            _ = &mut shutdown => break,
            Some(_) = connection_tasks.join_next(), if !connection_tasks.is_empty() => {},
            accepted = listener.accept() => {
                let Ok((mut stream, peer)) = accepted else { continue };
                if !peer.ip().is_loopback() {
                    let _ = write_response(&mut stream, 403, json!({"error":"forbidden"})).await;
                    continue;
                }
                let app = app.clone();
                let token = token.clone();
                let script_enabled = script_enabled.clone();
                let mcp_enabled = mcp_enabled.clone();
                let mcp_runtime = mcp_runtime.clone();
                connection_tasks.spawn(async move {
                    let _ = handle_connection_stream(
                        app.as_ref(),
                        &token,
                        &script_enabled,
                        &mcp_enabled,
                        &mcp_runtime,
                        &mut stream,
                    )
                    .await;
                });
            }
        }
    }
    drop(listener);
    connection_tasks.abort_all();
    while let Some(_) = connection_tasks.join_next().await {}
    let _ = stopped.send(());
    Ok(())
}

async fn handle_connection_stream<S: AsyncReadExt + AsyncWriteExt + Unpin>(
    app: Option<&AppHandle>,
    token_lock: &std::sync::RwLock<String>,
    script_enabled_flag: &AtomicBool,
    mcp_enabled_flag: &AtomicBool,
    mcp_runtime: &super::mcp::McpRuntime,
    stream: &mut S,
) -> Result<(), String> {
    let (method, path, headers, body) = match read_http_request(stream).await {
        Ok(req) => req,
        Err(ReadRequestError::Empty) => return Ok(()),
        Err(ReadRequestError::PayloadTooLarge) => {
            return write_response(
                stream,
                413,
                json!({"error": {"code": "payload_too_large", "message": "payload too large"}}),
            )
            .await;
        }
        Err(ReadRequestError::BadRequest(msg)) => {
            return write_response(
                stream,
                400,
                json!({"error": {"code": "bad_request", "message": msg}}),
            )
            .await;
        }
        Err(ReadRequestError::IncompleteBody) => {
            return write_response(
                stream,
                400,
                json!({"error": {"code": "bad_request", "message": "incomplete request body"}}),
            )
            .await;
        }
        Err(ReadRequestError::Io(err)) => return Err(err),
    };

    if !is_loopback_host(headers.get("host").map(String::as_str)) {
        return write_response(
            stream,
            403,
            json!({"error": {"code": "forbidden", "message": "forbidden"}}),
        )
        .await;
    }
    let current_token = token_lock
        .read()
        .map(|guard| guard.clone())
        .unwrap_or_default();
    let script_enabled = script_enabled_flag.load(Ordering::Acquire);
    let mcp_enabled = mcp_enabled_flag.load(Ordering::Acquire);

    if crate::browser::is_browser_path(&path) {
        return crate::browser::handle_browser_http(app, &method, &path, &headers, &body, stream)
            .await;
    }
    if path.split('?').next() == Some("/mcp") {
        return super::mcp::handle_mcp_http(
            app,
            mcp_enabled,
            &current_token,
            mcp_runtime,
            &method,
            &headers,
            &body,
            stream,
        )
        .await;
    }
    if !script_enabled {
        return write_response(stream, 403, json!({"error": "forbidden"})).await;
    }
    if !is_allowed_origin(headers.get("origin").map(String::as_str)) {
        return write_response(stream, 403, json!({"error": "forbidden"})).await;
    }
    let auth = headers.get("authorization").cloned().unwrap_or_default();
    if current_token.is_empty() || auth != format!("Bearer {current_token}") {
        return write_response(stream, 401, json!({"error": "unauthorized"})).await;
    }

    match (method.as_str(), path.as_str()) {
        ("POST", "/v1/translation") => {
            let Some(app) = app else {
                return write_response(stream, 500, json!({"error": "app unavailable"})).await;
            };
            let payload: Value = serde_json::from_str(&body).unwrap_or(json!({}));
            let text = payload
                .get("text")
                .or_else(|| payload.get("sourceText"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            if text.is_empty() {
                return write_response(stream, 400, json!({"error": "text required"})).await;
            }
            if text.len() > crate::MAX_INPUT_BYTES {
                return write_response(stream, 413, json!({"error": "payload too large"})).await;
            }
            let session_id = next_task_id();
            let request = StartTranslateRequest {
                session_id: session_id.clone(),
                request_id: 1,
                run_id: 1,
                source_text: text,
                source_lang: payload
                    .get("sourceLang")
                    .and_then(Value::as_str)
                    .unwrap_or("auto")
                    .to_owned(),
                target_lang: payload
                    .get("targetLang")
                    .and_then(Value::as_str)
                    .unwrap_or("zh-CN")
                    .to_owned(),
                instance_ids: Vec::new(),
                network: None,
                use_start_snapshot: false,
                use_config_snapshot: false,
                expert_id: None,
                glossary_ids: Vec::new(),
                freeze_instance_ids: Vec::new(),
                segments: Vec::new(),
            };
            record_task_placeholder(&session_id);
            let jobs = app.state::<Arc<TranslateJobs>>();
            match start_translate(app.clone(), jobs, request) {
                Ok(accepted) => {
                    record_task_accepted(&session_id, &accepted.instance_ids);
                    let mut resp = serde_json::to_value(&accepted).unwrap_or(json!({}));
                    if let Some(obj) = resp.as_object_mut() {
                        obj.insert("taskId".to_string(), json!(accepted.session_id));
                    }
                    write_response(stream, 200, resp).await
                }
                Err(error) => {
                    remove_task(&session_id);
                    write_response(stream, 400, json!({"error": error})).await
                }
            }
        }
        ("POST", path) if path.starts_with("/v1/tasks/") && path.ends_with("/cancel") => {
            let session = path
                .trim_start_matches("/v1/tasks/")
                .trim_end_matches("/cancel")
                .trim_matches('/');
            if session.is_empty() || session.contains('/') {
                return write_response(stream, 404, json!({"error": "task not found"})).await;
            }
            let Some(app) = app else {
                return write_response(stream, 500, json!({"error": "app unavailable"})).await;
            };
            let jobs = app.state::<Arc<TranslateJobs>>();
            match cancel_translate(
                jobs,
                crate::translate::CancelTranslateRequest {
                    session_id: session.to_owned(),
                    request_id: 1,
                    run_id: None,
                    instance_id: None,
                },
            ) {
                Ok(_) => {
                    record_task_cancelled(session);
                    write_response(
                        stream,
                        200,
                        json!({"ok": true, "taskId": session, "sessionId": session}),
                    )
                    .await
                }
                Err(error) => write_response(stream, 404, json!({"error": error})).await,
            }
        }
        ("GET", path) if path.starts_with("/v1/tasks/") => {
            let task_id = path.trim_start_matches("/v1/tasks/").trim_matches('/');
            if task_id.is_empty() || task_id.contains('/') {
                return write_response(stream, 404, json!({"error": "task not found"})).await;
            }
            match get_task(task_id) {
                Some(record) => {
                    write_response(
                        stream,
                        200,
                        serde_json::to_value(&record).unwrap_or(json!({})),
                    )
                    .await
                }
                None => write_response(stream, 404, json!({"error": "task not found"})).await,
            }
        }
        _ => write_response(stream, 404, json!({"error": "not found"})).await,
    }
}

pub async fn read_http_request<R: AsyncReadExt + Unpin>(
    stream: &mut R,
) -> Result<(String, String, HashMap<String, String>, String), ReadRequestError> {
    let mut buf = Vec::with_capacity(4096);
    let mut temp = [0u8; 4096];
    let header_pos;

    loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_pos = pos;
            break;
        }
        if buf.len() >= MAX_HEADER_BYTES {
            return Err(ReadRequestError::PayloadTooLarge);
        }
        let n = stream
            .read(&mut temp)
            .await
            .map_err(|e| ReadRequestError::Io(e.to_string()))?;
        if n == 0 {
            if buf.is_empty() {
                return Err(ReadRequestError::Empty);
            } else {
                return Err(ReadRequestError::BadRequest(
                    "unexpected EOF while reading headers".into(),
                ));
            }
        }
        buf.extend_from_slice(&temp[..n]);
        if buf.len() > MAX_REQUEST_BYTES {
            return Err(ReadRequestError::PayloadTooLarge);
        }
    }

    let body_start = header_pos + 4;

    let header_str = std::str::from_utf8(&buf[..header_pos])
        .map_err(|_| ReadRequestError::BadRequest("invalid UTF-8 in headers".into()))?;

    let mut lines = header_str.lines();
    let start_line = lines
        .next()
        .ok_or_else(|| ReadRequestError::BadRequest("empty request line".into()))?;
    let mut parts = start_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_owned();
    let path = parts.next().unwrap_or("/").to_owned();
    if method.is_empty() {
        return Err(ReadRequestError::BadRequest("missing HTTP method".into()));
    }

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
        }
    }

    let max_body = max_body_bytes_for(&method, &path);
    let is_chunked = headers
        .get("transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false);

    if is_chunked {
        let mut cursor = body_start;
        let mut decoded = Vec::new();
        loop {
            // 读取分块大小行（直至 \r\n）
            let line_end = loop {
                if let Some(rel) = buf[cursor..].windows(2).position(|w| w == b"\r\n") {
                    break cursor + rel;
                }
                if buf.len() - cursor > 1024 {
                    return Err(ReadRequestError::BadRequest("invalid chunk header".into()));
                }
                let n = stream
                    .read(&mut temp)
                    .await
                    .map_err(|e| ReadRequestError::Io(e.to_string()))?;
                if n == 0 {
                    return Err(ReadRequestError::IncompleteBody);
                }
                buf.extend_from_slice(&temp[..n]);
            };
            let size_line = std::str::from_utf8(&buf[cursor..line_end])
                .map_err(|_| ReadRequestError::BadRequest("invalid UTF-8 in chunk size".into()))?;
            let hex_part = size_line.split(';').next().unwrap_or("").trim();
            let chunk_len = usize::from_str_radix(hex_part, 16)
                .map_err(|_| ReadRequestError::BadRequest("invalid chunk size".into()))?;
            cursor = line_end + 2;
            if chunk_len == 0 {
                break;
            }
            if decoded.len().saturating_add(chunk_len) > max_body {
                return Err(ReadRequestError::PayloadTooLarge);
            }
            while buf.len() - cursor < chunk_len + 2 {
                let n = stream
                    .read(&mut temp)
                    .await
                    .map_err(|e| ReadRequestError::Io(e.to_string()))?;
                if n == 0 {
                    return Err(ReadRequestError::IncompleteBody);
                }
                buf.extend_from_slice(&temp[..n]);
                if buf.len() - body_start > max_body + 64 * 1024 {
                    return Err(ReadRequestError::PayloadTooLarge);
                }
            }
            decoded.extend_from_slice(&buf[cursor..cursor + chunk_len]);
            if &buf[cursor + chunk_len..cursor + chunk_len + 2] != b"\r\n" {
                return Err(ReadRequestError::BadRequest(
                    "missing CRLF after chunk".into(),
                ));
            }
            cursor += chunk_len + 2;
        }
        let body = String::from_utf8_lossy(&decoded).into_owned();
        return Ok((method, path, headers, body));
    }

    let content_length = if let Some(len_str) = headers.get("content-length") {
        let len = len_str
            .parse::<usize>()
            .map_err(|_| ReadRequestError::BadRequest("invalid Content-Length header".into()))?;
        if len > max_body {
            return Err(ReadRequestError::PayloadTooLarge);
        }
        len
    } else {
        0
    };

    while buf.len() - body_start < content_length {
        let n = stream
            .read(&mut temp)
            .await
            .map_err(|e| ReadRequestError::Io(e.to_string()))?;
        if n == 0 {
            return Err(ReadRequestError::IncompleteBody);
        }
        buf.extend_from_slice(&temp[..n]);
        if buf.len() - body_start > max_body {
            return Err(ReadRequestError::PayloadTooLarge);
        }
    }

    let body_bytes = &buf[body_start..body_start + content_length];
    let body = String::from_utf8_lossy(body_bytes).into_owned();

    Ok((method, path, headers, body))
}

#[allow(dead_code)]
pub fn parse_request(
    raw: &str,
) -> Result<
    (
        String,
        String,
        std::collections::HashMap<String, String>,
        String,
    ),
    String,
> {
    let (head, body) = raw.split_once("\r\n\r\n").unwrap_or((raw, ""));
    let mut lines = head.lines();
    let start = lines.next().ok_or("invalid request")?;
    let mut parts = start.split_whitespace();
    let method = parts.next().unwrap_or("").to_owned();
    let path = parts.next().unwrap_or("/").to_owned();
    let mut headers = std::collections::HashMap::new();
    for line in lines {
        if let Some((key, value)) = line.split_once(':') {
            headers.insert(key.trim().to_ascii_lowercase(), value.trim().to_owned());
        }
    }
    Ok((method, path, headers, body.to_owned()))
}

fn is_valid_loopback_authority(authority: &str) -> bool {
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    if authority.starts_with('[') {
        let Some(close_bracket) = authority.find(']') else {
            return false;
        };
        let host = &authority[..=close_bracket];
        if host != "[::1]" {
            return false;
        }
        let rest = &authority[close_bracket + 1..];
        if rest.is_empty() {
            return true;
        }
        return rest
            .strip_prefix(':')
            .map(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
            .unwrap_or(false);
    }
    let (host, port_opt) = match authority.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    if !matches!(host, "127.0.0.1" | "localhost") {
        return false;
    }
    match port_opt {
        None => true,
        Some(p) => !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()),
    }
}

pub fn is_loopback_host(host: Option<&str>) -> bool {
    let Some(host) = host else {
        return true;
    };
    let host = host.trim();
    if host.is_empty() {
        return true;
    }
    is_valid_loopback_authority(host)
}

pub fn is_allowed_origin(origin: Option<&str>) -> bool {
    let Some(origin) = origin else {
        return true;
    };
    let trimmed = origin.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("null") {
        return true;
    }
    let after_scheme = if let Some(stripped) = trimmed.strip_prefix("http://") {
        stripped
    } else if let Some(stripped) = trimmed.strip_prefix("https://") {
        stripped
    } else {
        return false;
    };

    let authority = after_scheme.split('/').next().unwrap_or(after_scheme);
    is_valid_loopback_authority(authority)
}

pub async fn write_response<W: AsyncWriteExt + Unpin>(
    stream: &mut W,
    status: u16,
    body: Value,
) -> Result<(), String> {
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        429 => "Too Many Requests",
        _ => "Error",
    };
    let payload = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    stream
        .write_all(header.as_bytes())
        .await
        .map_err(|error| error.to_string())?;
    stream
        .write_all(&payload)
        .await
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::external_api::{
        clear_task_ledger_for_test, next_task_id, record_task_accepted, record_task_cancelled,
        record_task_placeholder, record_task_progress, remove_task, TaskInstanceRecord, TaskRecord,
    };

    #[test]
    fn test_parse_request_valid() {
        let raw = "POST /v1/translation HTTP/1.1\r\nHost: 127.0.0.1:60830\r\nContent-Length: 17\r\n\r\n{\"text\":\"hello\"}";
        let (method, path, headers, body) = parse_request(raw).unwrap();
        assert_eq!(method, "POST");
        assert_eq!(path, "/v1/translation");
        assert_eq!(
            headers.get("host").map(String::as_str),
            Some("127.0.0.1:60830")
        );
        assert_eq!(
            headers.get("content-length").map(String::as_str),
            Some("17")
        );
        assert_eq!(body, "{\"text\":\"hello\"}");
    }

    #[test]
    fn test_parse_request_empty_line_err() {
        let raw = "";
        assert!(parse_request(raw).is_err());
    }

    #[test]
    fn test_is_loopback_host() {
        assert!(is_loopback_host(None));
        assert!(is_loopback_host(Some("")));
        assert!(is_loopback_host(Some("127.0.0.1:60830")));
        assert!(is_loopback_host(Some("127.0.0.1")));
        assert!(is_loopback_host(Some("localhost:60830")));
        assert!(is_loopback_host(Some("localhost")));
        assert!(is_loopback_host(Some("[::1]:60830")));
        assert!(is_loopback_host(Some("[::1]")));

        assert!(!is_loopback_host(Some("example.com:60830")));
        assert!(!is_loopback_host(Some("evil.com")));
        assert!(!is_loopback_host(Some("localhost.evil.com")));
        assert!(!is_loopback_host(Some("127.0.0.1.attacker.com")));
    }

    #[test]
    fn test_is_allowed_origin() {
        assert!(is_allowed_origin(None));
        assert!(is_allowed_origin(Some("")));
        assert!(is_allowed_origin(Some("   ")));
        assert!(is_allowed_origin(Some("null")));
        assert!(is_allowed_origin(Some("NULL")));

        assert!(is_allowed_origin(Some("http://127.0.0.1:60830")));
        assert!(is_allowed_origin(Some("http://127.0.0.1")));
        assert!(is_allowed_origin(Some("http://localhost:3000")));
        assert!(is_allowed_origin(Some("http://localhost")));
        assert!(is_allowed_origin(Some("https://127.0.0.1:60830")));
        assert!(is_allowed_origin(Some("https://localhost")));
        assert!(is_allowed_origin(Some("http://[::1]:8080")));
        assert!(is_allowed_origin(Some("http://[::1]")));
        assert!(is_allowed_origin(Some("https://[::1]")));

        assert!(!is_allowed_origin(Some("http://evil.com")));
        assert!(!is_allowed_origin(Some("http://evil.com:8080")));
        assert!(!is_allowed_origin(Some("https://evil.com")));
        assert!(!is_allowed_origin(Some("http://localhost.evil.com")));
        assert!(!is_allowed_origin(Some("http://127.0.0.1.nip.io")));
        assert!(!is_allowed_origin(Some("http://[::2]:8080")));
        assert!(!is_allowed_origin(Some("javascript:alert(1)")));
        assert!(!is_allowed_origin(Some("file:///path/to/file")));
        assert!(!is_allowed_origin(Some("not-a-valid-url")));
    }

    #[tokio::test]
    async fn test_read_http_request_get() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        tokio::spawn(async move {
            client
                .write_all(b"GET /v1/tasks/ext-1001 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
                .await
                .unwrap();
        });
        let (method, path, headers, body) = read_http_request(&mut server).await.unwrap();
        assert_eq!(method, "GET");
        assert_eq!(path, "/v1/tasks/ext-1001");
        assert_eq!(headers.get("host").map(String::as_str), Some("127.0.0.1"));
        assert!(body.is_empty());
    }

    #[tokio::test]
    async fn test_read_http_request_post_full() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        tokio::spawn(async move {
            let req = b"POST /v1/translation HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 16\r\n\r\n{\"text\":\"apple\"}";
            client.write_all(req).await.unwrap();
        });
        let (method, path, headers, body) = read_http_request(&mut server).await.unwrap();
        assert_eq!(method, "POST");
        assert_eq!(path, "/v1/translation");
        assert_eq!(
            headers.get("content-length").map(String::as_str),
            Some("16")
        );
        assert_eq!(body, "{\"text\":\"apple\"}");
    }

    #[tokio::test]
    async fn test_read_http_request_fragmented_body() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        tokio::spawn(async move {
            client
                .write_all(b"POST /v1/translation HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 15\r\n\r\n")
                .await
                .unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            client.write_all(b"hello ").await.unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            client.write_all(b"world!123").await.unwrap();
        });
        let (method, path, _headers, body) = read_http_request(&mut server).await.unwrap();
        assert_eq!(method, "POST");
        assert_eq!(path, "/v1/translation");
        assert_eq!(body, "hello world!123");
    }

    #[tokio::test]
    async fn test_read_http_request_incomplete_body() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        tokio::spawn(async move {
            client
                .write_all(b"POST /v1/translation HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 50\r\n\r\nhello")
                .await
                .unwrap();
            // Drop client to cause premature EOF
            drop(client);
        });
        let res = read_http_request(&mut server).await;
        assert_eq!(res, Err(ReadRequestError::IncompleteBody));
    }

    #[tokio::test]
    async fn test_read_http_request_payload_too_large() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        tokio::spawn(async move {
            let header = format!(
                "POST /v1/translation HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\n\r\n",
                MAX_BODY_BYTES + 1
            );
            client.write_all(header.as_bytes()).await.unwrap();
        });
        let res = read_http_request(&mut server).await;
        assert_eq!(res, Err(ReadRequestError::PayloadTooLarge));
    }

    #[tokio::test]
    async fn test_read_http_request_allows_image_ocr_above_64kib() {
        let (mut client, mut server) = tokio::io::duplex(256 * 1024);
        let large_body = "x".repeat(MAX_BODY_BYTES + 2048);
        let len = large_body.len();
        tokio::spawn(async move {
            let header = format!(
                "POST /v1/browser/image-ocr HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {len}\r\n\r\n"
            );
            client.write_all(header.as_bytes()).await.unwrap();
            client.write_all(large_body.as_bytes()).await.unwrap();
        });
        let (method, path, _headers, body) = read_http_request(&mut server).await.unwrap();
        assert_eq!(method, "POST");
        assert_eq!(path, "/v1/browser/image-ocr");
        assert_eq!(body.len(), len);
    }

    #[tokio::test]
    async fn test_read_http_request_header_too_large() {
        let (mut client, mut server) = tokio::io::duplex(4096);
        tokio::spawn(async move {
            let huge = vec![b'H'; MAX_HEADER_BYTES + 10];
            client.write_all(&huge).await.unwrap();
        });
        let res = read_http_request(&mut server).await;
        assert_eq!(res, Err(ReadRequestError::PayloadTooLarge));
    }

    #[tokio::test]
    async fn test_read_http_request_empty_stream() {
        let (client, mut server) = tokio::io::duplex(1024);
        drop(client);
        let res = read_http_request(&mut server).await;
        assert_eq!(res, Err(ReadRequestError::Empty));
    }

    #[test]
    fn test_task_ledger_status_lifecycle() {
        let _lock = super::TEST_LEDGER_LOCK.blocking_lock();
        clear_task_ledger_for_test();

        // 1. Non-existent task returns None (404)
        assert_eq!(get_task("ext-nonexistent"), None);

        // 2. Register accepted task
        let task_id = "ext-99999";
        record_task_accepted(task_id, &["inst-1"]);
        let task = get_task(task_id).expect("task must exist");
        assert_eq!(
            task,
            TaskRecord {
                task_id: task_id.to_string(),
                session_id: task_id.to_string(),
                status: "accepted".to_string(),
                text: None,
                error: None,
                instances: vec![TaskInstanceRecord {
                    instance_id: "inst-1".to_string(),
                    status: "accepted".to_string(),
                    text: None,
                    error: None,
                }],
            }
        );

        // 3. Update to running
        record_task_progress(task_id, "inst-1", "running", None, None);
        let task = get_task(task_id).unwrap();
        assert_eq!(task.status, "running");
        assert_eq!(task.text, None);
        assert_eq!(task.error, None);
        assert_eq!(task.instances[0].status, "running");

        // 4. Update to success with translated text
        record_task_progress(task_id, "inst-1", "success", Some("你好，世界"), None);
        let task = get_task(task_id).unwrap();
        assert_eq!(task.status, "success");
        assert_eq!(task.text.as_deref(), Some("你好，世界"));
        assert_eq!(task.error, None);
        assert_eq!(task.instances[0].status, "success");
        assert_eq!(task.instances[0].text.as_deref(), Some("你好，世界"));

        // Serialized representation should contain taskId/sessionId, status, text, instances, and skip error
        let val = serde_json::to_value(&task).unwrap();
        assert_eq!(val["taskId"], task_id);
        assert_eq!(val["sessionId"], task_id);
        assert_eq!(val["status"], "success");
        assert_eq!(val["text"], "你好，世界");
        assert!(val.get("error").is_none());
        assert_eq!(val["instances"][0]["instanceId"], "inst-1");
        assert_eq!(val["instances"][0]["status"], "success");
        assert_eq!(val["instances"][0]["text"], "你好，世界");

        // 5. Test error status on a second task
        let err_task_id = "ext-88888";
        record_task_accepted(err_task_id, &["inst-1"]);
        record_task_progress(err_task_id, "inst-1", "error", None, Some("网络超时"));
        let task2 = get_task(err_task_id).unwrap();
        assert_eq!(task2.status, "error");
        assert_eq!(task2.error.as_deref(), Some("网络超时"));
        assert_eq!(task2.text, None);
        assert_eq!(task2.instances[0].status, "error");
        assert_eq!(task2.instances[0].error.as_deref(), Some("网络超时"));

        // 6. Test cancellation
        let cancel_task_id = "ext-77777";
        record_task_accepted(cancel_task_id, &["inst-1"]);
        record_task_progress(cancel_task_id, "inst-1", "running", None, None);
        record_task_cancelled(cancel_task_id);
        let task3 = get_task(cancel_task_id).unwrap();
        assert_eq!(task3.status, "error");
        assert_eq!(task3.error.as_deref(), Some("已取消"));
        assert_eq!(task3.instances[0].status, "error");
        assert_eq!(task3.instances[0].error.as_deref(), Some("已取消"));

        // 7. Unregistered session progress update is preserved (does not drop)
        record_task_progress("ext-unregistered", "inst-1", "running", None, None);
        let unreg_task =
            get_task("ext-unregistered").expect("未登记 session 的 progress 必须保留记录");
        assert_eq!(unreg_task.task_id, "ext-unregistered");
        assert_eq!(unreg_task.session_id, "ext-unregistered");
        assert_eq!(unreg_task.status, "running");
        assert_eq!(unreg_task.instances.len(), 1);
        assert_eq!(unreg_task.instances[0].instance_id, "inst-1");
        assert_eq!(unreg_task.instances[0].status, "running");
        remove_task("ext-unregistered");
        assert_eq!(get_task("ext-unregistered"), None);

        // 8. Remove task
        remove_task(task_id);
        assert_eq!(get_task(task_id), None);

        clear_task_ledger_for_test();
    }

    #[test]
    fn test_task_ledger_dual_instances_all_success() {
        let _lock = super::TEST_LEDGER_LOCK.blocking_lock();
        clear_task_ledger_for_test();
        let task_id = "ext-dual-1";
        record_task_accepted(task_id, &["inst-a", "inst-b"]);

        let task = get_task(task_id).unwrap();
        assert_eq!(task.status, "accepted");
        assert_eq!(task.instances.len(), 2);
        assert_eq!(task.instances[0].instance_id, "inst-a");
        assert_eq!(task.instances[0].status, "accepted");
        assert_eq!(task.instances[1].instance_id, "inst-b");
        assert_eq!(task.instances[1].status, "accepted");

        // A starts running
        record_task_progress(task_id, "inst-a", "running", None, None);
        let task = get_task(task_id).unwrap();
        assert_eq!(task.status, "running");

        // 先 A success 仍 running
        record_task_progress(task_id, "inst-a", "success", Some("译文A"), None);
        let task = get_task(task_id).unwrap();
        assert_eq!(
            task.status, "running",
            "首个实例 success 时整体不得变为 success"
        );
        assert_eq!(task.text, None, "整体未完成时无总体译文");
        assert_eq!(task.instances[0].status, "success");
        assert_eq!(task.instances[0].text.as_deref(), Some("译文A"));
        assert_eq!(task.instances[1].status, "accepted");

        // B starts running
        record_task_progress(task_id, "inst-b", "running", None, None);
        let task = get_task(task_id).unwrap();
        assert_eq!(task.status, "running");

        // B success 后才 success
        record_task_progress(task_id, "inst-b", "success", Some("译文B"), None);
        let task = get_task(task_id).unwrap();
        assert_eq!(task.status, "success", "全部实例成功后整体才变为 success");
        assert_eq!(task.text.as_deref(), Some("译文A\n\n译文B"));
        assert_eq!(task.error, None);
        assert_eq!(task.instances[0].status, "success");
        assert_eq!(task.instances[0].text.as_deref(), Some("译文A"));
        assert_eq!(task.instances[1].status, "success");
        assert_eq!(task.instances[1].text.as_deref(), Some("译文B"));

        clear_task_ledger_for_test();
    }

    #[test]
    fn test_task_ledger_dual_instances_partial_error() {
        let _lock = super::TEST_LEDGER_LOCK.blocking_lock();
        clear_task_ledger_for_test();
        let task_id = "ext-dual-2";
        record_task_accepted(task_id, &["inst-a", "inst-b"]);

        // A success
        record_task_progress(task_id, "inst-a", "running", None, None);
        record_task_progress(task_id, "inst-a", "success", Some("译文A"), None);
        let task = get_task(task_id).unwrap();
        assert_eq!(task.status, "running");

        // B error: A success + B error → error 且 A 译文仍在
        record_task_progress(task_id, "inst-b", "running", None, None);
        record_task_progress(task_id, "inst-b", "error", None, Some("服务不可用"));
        let task = get_task(task_id).unwrap();
        assert_eq!(
            task.status, "error",
            "任一实例失败在全部终态后整体变为 error"
        );
        assert_eq!(task.error.as_deref(), Some("服务不可用"));
        assert_eq!(task.text, None, "失败任务不保留总体译文");
        // A 译文仍在
        assert_eq!(task.instances[0].status, "success");
        assert_eq!(task.instances[0].text.as_deref(), Some("译文A"));
        assert_eq!(task.instances[1].status, "error");
        assert_eq!(task.instances[1].error.as_deref(), Some("服务不可用"));

        clear_task_ledger_for_test();
    }

    #[tokio::test]
    async fn test_http_origin_forbidden() {
        let (mut client, mut server) = tokio::io::duplex(2048);
        tokio::spawn(async move {
            let req = b"GET /v1/tasks/123 HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://evil.com\r\nAuthorization: Bearer sec\r\n\r\n";
            client.write_all(req).await.unwrap();
            let mut res = vec![0u8; 1024];
            let n = client.read(&mut res).await.unwrap();
            let res_str = String::from_utf8_lossy(&res[..n]);
            assert!(
                res_str.starts_with("HTTP/1.1 403 Forbidden"),
                "Got: {res_str}"
            );
        });
        let tok = std::sync::RwLock::new("sec".to_string());
        let script = AtomicBool::new(true);
        let mcp = AtomicBool::new(false);
        let rt = super::super::mcp::McpRuntime::default();
        let _ = handle_connection_stream(None, &tok, &script, &mcp, &rt, &mut server).await;
    }

    #[tokio::test]
    async fn test_http_tasks_get_404_not_found() {
        let _lock = super::TEST_LEDGER_LOCK.lock().await;
        clear_task_ledger_for_test();
        let (mut client, mut server) = tokio::io::duplex(2048);
        tokio::spawn(async move {
            let req = b"GET /v1/tasks/ext-missing HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer sec\r\n\r\n";
            client.write_all(req).await.unwrap();
            let mut res = vec![0u8; 1024];
            let n = client.read(&mut res).await.unwrap();
            let res_str = String::from_utf8_lossy(&res[..n]);
            assert!(
                res_str.starts_with("HTTP/1.1 404 Not Found"),
                "Got: {res_str}"
            );
            assert!(res_str.contains("task not found"), "Got: {res_str}");
        });
        let tok = std::sync::RwLock::new("sec".to_string());
        let script = AtomicBool::new(true);
        let mcp = AtomicBool::new(false);
        let rt = super::super::mcp::McpRuntime::default();
        let _ = handle_connection_stream(None, &tok, &script, &mcp, &rt, &mut server).await;
    }

    #[tokio::test]
    async fn test_http_tasks_get_200_ok() {
        let _lock = super::TEST_LEDGER_LOCK.lock().await;
        clear_task_ledger_for_test();
        let task_id = "ext-test-200";
        record_task_accepted(task_id, &["inst-1"]);
        record_task_progress(
            task_id,
            "inst-1",
            "success",
            Some("Translated text here"),
            None,
        );

        let (mut client, mut server) = tokio::io::duplex(2048);
        tokio::spawn(async move {
            let req = format!("GET /v1/tasks/{task_id} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://localhost:3000\r\nAuthorization: Bearer sec\r\n\r\n");
            client.write_all(req.as_bytes()).await.unwrap();
            let mut res = vec![0u8; 1024];
            let n = client.read(&mut res).await.unwrap();
            let res_str = String::from_utf8_lossy(&res[..n]);
            assert!(res_str.starts_with("HTTP/1.1 200 OK"), "Got: {res_str}");
            assert!(
                res_str.contains("\"taskId\":\"ext-test-200\""),
                "Got: {res_str}"
            );
            assert!(
                res_str.contains("\"sessionId\":\"ext-test-200\""),
                "Got: {res_str}"
            );
            assert!(res_str.contains("\"status\":\"success\""), "Got: {res_str}");
            assert!(
                res_str.contains("\"text\":\"Translated text here\""),
                "Got: {res_str}"
            );
            assert!(res_str.contains("\"instances\":"), "Got: {res_str}");
            assert!(
                res_str.contains("\"instanceId\":\"inst-1\""),
                "Got: {res_str}"
            );
        });
        let tok = std::sync::RwLock::new("sec".to_string());
        let script = AtomicBool::new(true);
        let mcp = AtomicBool::new(false);
        let rt = super::super::mcp::McpRuntime::default();
        let _ = handle_connection_stream(None, &tok, &script, &mcp, &rt, &mut server).await;
        clear_task_ledger_for_test();
    }

    #[tokio::test]
    async fn test_http_incomplete_body_returns_400() {
        let (mut client_stream, mut server_stream) = tokio::io::duplex(2048);
        tokio::spawn(async move {
            client_stream
                .write_all(b"POST /v1/translation HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 60\r\nAuthorization: Bearer sec\r\n\r\nshort")
                .await
                .unwrap();
            client_stream.shutdown().await.unwrap();
            let mut resp = vec![0u8; 1024];
            let n = client_stream.read(&mut resp).await.unwrap();
            let resp_str = String::from_utf8_lossy(&resp[..n]);
            assert!(
                resp_str.starts_with("HTTP/1.1 400 Bad Request"),
                "Got: {resp_str}"
            );
        });
        let tok = std::sync::RwLock::new("sec".to_string());
        let script = AtomicBool::new(true);
        let mcp = AtomicBool::new(false);
        let rt = super::super::mcp::McpRuntime::default();
        let _ = handle_connection_stream(None, &tok, &script, &mcp, &rt, &mut server_stream).await;
    }

    #[tokio::test]
    async fn test_http_payload_too_large_returns_413() {
        let (mut client_stream, mut server_stream) = tokio::io::duplex(2048);
        tokio::spawn(async move {
            let req = format!(
                "POST /v1/translation HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\nAuthorization: Bearer sec\r\n\r\n",
                MAX_BODY_BYTES + 1
            );
            client_stream.write_all(req.as_bytes()).await.unwrap();
            let mut resp = vec![0u8; 1024];
            let n = client_stream.read(&mut resp).await.unwrap();
            let resp_str = String::from_utf8_lossy(&resp[..n]);
            assert!(
                resp_str.starts_with("HTTP/1.1 413 Payload Too Large"),
                "Got: {resp_str}"
            );
        });
        let tok = std::sync::RwLock::new("sec".to_string());
        let script = AtomicBool::new(true);
        let mcp = AtomicBool::new(false);
        let rt = super::super::mcp::McpRuntime::default();
        let _ = handle_connection_stream(None, &tok, &script, &mcp, &rt, &mut server_stream).await;
    }

    #[tokio::test]
    async fn test_http_mcp_isolated_chunked_and_live_disable() {
        // 1. script_enabled = false, mcp_enabled = true + Transfer-Encoding: chunked
        let (mut client_stream, mut server_stream) = tokio::io::duplex(2048);
        let req = b"POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:60830\r\nAuthorization: Bearer sec\r\nTransfer-Encoding: chunked\r\n\r\n2a\r\n{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"ping\"}  \r\n0\r\n\r\n";
        tokio::spawn(async move {
            client_stream.write_all(req).await.unwrap();
            let mut resp = vec![0u8; 1024];
            let n = client_stream.read(&mut resp).await.unwrap();
            let resp_str = String::from_utf8_lossy(&resp[..n]);
            assert!(resp_str.starts_with("HTTP/1.1 200 OK"), "Got: {resp_str}");
            assert!(resp_str.contains("\"id\":7"), "Got: {resp_str}");
        });
        let tok = Arc::new(std::sync::RwLock::new("sec".to_string()));
        let script = Arc::new(AtomicBool::new(false));
        let mcp = Arc::new(AtomicBool::new(true));
        let rt = super::super::mcp::McpRuntime::default();
        let _ = handle_connection_stream(None, &tok, &script, &mcp, &rt, &mut server_stream).await;

        // 2. 延迟发送请求体期间关闭 mcp 开关后，仍按最新开关返回 403
        let (mut c2, mut s2) = tokio::io::duplex(2048);
        let mcp_for_toggle = mcp.clone();
        tokio::spawn(async move {
            c2.write_all(b"POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:60830\r\nAuthorization: Bearer sec\r\nContent-Length: 40\r\n\r\n")
                .await
                .unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
            mcp_for_toggle.store(false, Ordering::Release);
            c2.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":8,\"method\":\"ping\"}")
                .await
                .unwrap();
            let mut resp = vec![0u8; 1024];
            let n = c2.read(&mut resp).await.unwrap();
            let resp_str = String::from_utf8_lossy(&resp[..n]);
            assert!(
                resp_str.starts_with("HTTP/1.1 403 Forbidden"),
                "Got: {resp_str}"
            );
        });
        let _ = handle_connection_stream(None, &tok, &script, &mcp, &rt, &mut s2).await;

        // 3. 严格 Host/Origin 边界校验
        assert!(!is_loopback_host(Some("[::1].evil.com")));
        assert!(!is_loopback_host(Some("127.0.0.1:abc")));
        assert!(!is_loopback_host(Some("127.0.0.1:80@evil.com")));
        assert!(!is_allowed_origin(Some("http://[::1].evil.com")));
        assert!(!is_allowed_origin(Some("http://127.0.0.1:80@evil.com")));
    }

    #[test]
    fn test_next_task_id_unique() {
        let id1 = next_task_id();
        let id2 = next_task_id();
        assert_ne!(id1, id2, "连续生成的任务 ID 必须不相同");

        let mut handles = Vec::new();
        for _ in 0..50 {
            handles.push(std::thread::spawn(|| next_task_id()));
        }
        let mut ids = std::collections::HashSet::new();
        ids.insert(id1);
        ids.insert(id2);
        for h in handles {
            let id = h.join().unwrap();
            assert!(ids.insert(id), "并发生成的任务 ID 必须全局唯一");
        }
    }

    #[test]
    fn test_progress_before_accepted_and_lifecycle() {
        let _lock = super::TEST_LEDGER_LOCK.blocking_lock();
        clear_task_ledger_for_test();

        let task_id = "ext-race-order";
        record_task_placeholder(task_id);
        let task = get_task(task_id).expect("占位记录必须存在");
        assert_eq!(task.status, "accepted");
        assert!(task.instances.is_empty());

        // 1. progress 先于 accepted 到达（A success）时记录仍在且不整体 success
        record_task_progress(task_id, "inst-a", "success", Some("译文A"), None);
        let task = get_task(task_id).expect("记录仍在");
        assert_eq!(
            task.status, "running",
            "progress 先于 accepted 到达且 A success 时整体不得 success，只能是 running"
        );
        assert_eq!(task.text, None, "整体未完成时不应有整体译文");
        assert_eq!(task.instances.len(), 1);
        assert_eq!(task.instances[0].instance_id, "inst-a");
        assert_eq!(task.instances[0].status, "success");
        assert_eq!(task.instances[0].text.as_deref(), Some("译文A"));

        // 2. 随后 accepted([A,B]) 后整体 running 且 A 译文保留
        record_task_accepted(task_id, &["inst-a", "inst-b"]);
        let task = get_task(task_id).expect("task exists");
        assert_eq!(task.status, "running", "accepted([A,B]) 后整体仍为 running");
        assert_eq!(task.text, None);
        assert_eq!(task.instances.len(), 2);
        assert_eq!(task.instances[0].instance_id, "inst-a");
        assert_eq!(task.instances[0].status, "success");
        assert_eq!(
            task.instances[0].text.as_deref(),
            Some("译文A"),
            "A 的译文必须保留"
        );
        assert_eq!(task.instances[1].instance_id, "inst-b");
        assert_eq!(task.instances[1].status, "accepted");

        // 3. B success 后才 overall success
        record_task_progress(task_id, "inst-b", "success", Some("译文B"), None);
        let task = get_task(task_id).expect("task exists");
        assert_eq!(task.status, "success", "全部实例完成后整体才为 success");
        assert_eq!(task.text.as_deref(), Some("译文A\n\n译文B"));
        assert_eq!(task.error, None);

        // 4. 无占位情况下 progress 先到，随后 accepted 合并
        let task_id_2 = "ext-race-no-placeholder";
        record_task_progress(task_id_2, "inst-a", "success", Some("译文A2"), None);
        let task2 = get_task(task_id_2).expect("无占位记录也必须保留");
        assert_eq!(task2.status, "running");
        assert_eq!(task2.text, None);
        assert_eq!(task2.instances[0].status, "success");
        assert_eq!(task2.instances[0].text.as_deref(), Some("译文A2"));

        record_task_accepted(task_id_2, &["inst-a", "inst-b"]);
        let task2 = get_task(task_id_2).unwrap();
        assert_eq!(task2.status, "running");
        assert_eq!(task2.instances[0].text.as_deref(), Some("译文A2"));
        assert_eq!(task2.instances[1].status, "accepted");

        record_task_progress(task_id_2, "inst-b", "success", Some("译文B2"), None);
        let task2 = get_task(task_id_2).unwrap();
        assert_eq!(task2.status, "success");
        assert_eq!(task2.text.as_deref(), Some("译文A2\n\n译文B2"));

        clear_task_ledger_for_test();
    }

    #[test]
    fn test_accepted_does_not_overwrite_terminal_state() {
        let _lock = super::TEST_LEDGER_LOCK.blocking_lock();
        clear_task_ledger_for_test();

        let task_id = "ext-terminal-keep";
        record_task_accepted(task_id, &["inst-1"]);
        record_task_progress(task_id, "inst-1", "success", Some("译文完成"), None);
        let task = get_task(task_id).unwrap();
        assert_eq!(task.status, "success");
        assert_eq!(task.text.as_deref(), Some("译文完成"));

        // 重复调用 accepted 覆盖，不得抹掉已到终态
        record_task_accepted(task_id, &["inst-1"]);
        let task_after = get_task(task_id).unwrap();
        assert_eq!(
            task_after.status, "success",
            "accepted 覆盖不得将整体成功状态重置为 accepted"
        );
        assert_eq!(
            task_after.text.as_deref(),
            Some("译文完成"),
            "accepted 覆盖不得清空已完成译文"
        );
        assert_eq!(task_after.instances[0].status, "success");
        assert_eq!(task_after.instances[0].text.as_deref(), Some("译文完成"));

        // 测试错误终态覆盖
        let err_task_id = "ext-err-keep";
        record_task_accepted(err_task_id, &["inst-1"]);
        record_task_progress(err_task_id, "inst-1", "error", None, Some("接口超时"));
        let err_task = get_task(err_task_id).unwrap();
        assert_eq!(err_task.status, "error");

        record_task_accepted(err_task_id, &["inst-1"]);
        let err_task_after = get_task(err_task_id).unwrap();
        assert_eq!(
            err_task_after.status, "error",
            "accepted 覆盖不得将整体错误状态重置为 accepted"
        );
        assert_eq!(err_task_after.error.as_deref(), Some("接口超时"));
        assert_eq!(err_task_after.instances[0].status, "error");
        assert_eq!(
            err_task_after.instances[0].error.as_deref(),
            Some("接口超时")
        );

        clear_task_ledger_for_test();
    }
}
