pub mod anki;
pub mod eudic;

use crate::AppError;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VocabItem {
    pub source_text: String,
    pub target_text: String,
    #[serde(default)]
    pub source_lang: String,
    #[serde(default)]
    pub target_lang: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VocabExportReport {
    pub total: usize,
    pub success: usize,
    pub skipped: usize,
    pub failed: usize,
    #[serde(default)]
    pub errors: Vec<String>,
    pub message: String,
}

pub struct SimpleHttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

impl SimpleHttpResponse {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

/// 发送轻量 HTTP 请求（支持标准 loopback / 测试与直接 TCP 通信）
pub fn send_http_request(
    method: &str,
    url_str: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
    timeout_ms: u64,
) -> Result<SimpleHttpResponse, AppError> {
    if url_str.starts_with("http://") {
        send_plain_http(method, url_str, headers, body, timeout_ms)
    } else if url_str.starts_with("https://") {
        #[cfg(feature = "desktop")]
        {
            send_https_reqwest(method, url_str, headers, body, timeout_ms)
        }
        #[cfg(not(feature = "desktop"))]
        {
            Err(AppError::new(
                "https_unsupported",
                "当前编译配置未启用 desktop feature，不支持 HTTPS 请求",
            ))
        }
    } else {
        Err(AppError::new(
            "invalid_url",
            format!("不支持的 URL 协议: {url_str}"),
        ))
    }
}

fn send_plain_http(
    method: &str,
    url_str: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
    timeout_ms: u64,
) -> Result<SimpleHttpResponse, AppError> {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::Duration;

    let parsed = url_str
        .strip_prefix("http://")
        .ok_or_else(|| AppError::new("invalid_url", "URL 缺少 http:// 前缀"))?;
    let (host_port, path_and_query) = match parsed.find('/') {
        Some(idx) => (&parsed[..idx], &parsed[idx..]),
        None => (parsed, "/"),
    };

    let (host, port) = match host_port.find(':') {
        Some(idx) => {
            let h = &host_port[..idx];
            let p: u16 = host_port[idx + 1..]
                .parse()
                .map_err(|_| AppError::new("invalid_url", "URL 端口格式错误"))?;
            (h, p)
        }
        None => (host_port, 80),
    };

    let timeout = Duration::from_millis(timeout_ms.clamp(500, 30_000));
    let mut stream = TcpStream::connect_timeout(
        &format!("{host}:{port}").parse().or_else(|_| {
            use std::net::ToSocketAddrs;
            format!("{host}:{port}")
                .to_socket_addrs()
                .map_err(|e| AppError::new("connect_failed", format!("DNS 解析失败: {e}")))?
                .next()
                .ok_or_else(|| AppError::new("connect_failed", "无法解析主机地址"))
        })?,
        timeout,
    )
    .map_err(|e| {
        AppError::new(
            "connect_failed",
            format!("连接服务失败 ({host}:{port}): {e}"),
        )
    })?;

    stream
        .set_read_timeout(Some(timeout))
        .map_err(|e| AppError::new("io_error", format!("设置读取超时失败: {e}")))?;
    stream
        .set_write_timeout(Some(timeout))
        .map_err(|e| AppError::new("io_error", format!("设置写入超时失败: {e}")))?;

    let body_bytes = body.unwrap_or(b"");
    let mut req_bytes = Vec::new();
    req_bytes.extend_from_slice(format!("{method} {path_and_query} HTTP/1.1\r\n").as_bytes());
    req_bytes.extend_from_slice(format!("Host: {host_port}\r\n").as_bytes());
    req_bytes.extend_from_slice(b"Connection: close\r\n");
    req_bytes.extend_from_slice(format!("Content-Length: {}\r\n", body_bytes.len()).as_bytes());

    for (k, v) in headers {
        req_bytes.extend_from_slice(format!("{k}: {v}\r\n").as_bytes());
    }
    req_bytes.extend_from_slice(b"\r\n");
    req_bytes.extend_from_slice(body_bytes);

    stream
        .write_all(&req_bytes)
        .map_err(|e| AppError::new("io_error", format!("发送请求失败: {e}")))?;

    let mut response_bytes = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => response_bytes.extend_from_slice(&buffer[..n]),
            Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                return Err(AppError::new("timeout", "请求读取超时"));
            }
            Err(e) => return Err(AppError::new("io_error", format!("读取响应失败: {e}"))),
        }
    }

    parse_http_response(&response_bytes)
}

#[cfg(feature = "desktop")]
fn send_https_reqwest(
    method: &str,
    url_str: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
    timeout_ms: u64,
) -> Result<SimpleHttpResponse, AppError> {
    use reqwest::blocking::Client;
    use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
    use std::time::Duration;

    let timeout = Duration::from_millis(timeout_ms.clamp(500, 30_000));
    let client = Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| AppError::new("client_build_error", format!("构建 HTTP 客户端失败: {e}")))?;

    let mut header_map = HeaderMap::new();
    for (k, v) in headers {
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            header_map.insert(name, val);
        }
    }

    let req_method = match method.to_ascii_uppercase().as_str() {
        "POST" => reqwest::Method::POST,
        "GET" => reqwest::Method::GET,
        "PUT" => reqwest::Method::PUT,
        _ => reqwest::Method::POST,
    };

    let mut builder = client.request(req_method, url_str).headers(header_map);
    if let Some(b) = body {
        builder = builder.body(b.to_vec());
    }

    let resp = builder
        .send()
        .map_err(|e| AppError::new("connect_failed", format!("HTTPS 请求失败: {e}")))?;
    let status = resp.status().as_u16();
    let resp_bytes = resp
        .bytes()
        .map_err(|e| AppError::new("io_error", format!("读取响应体失败: {e}")))?;

    Ok(SimpleHttpResponse {
        status,
        body: resp_bytes.to_vec(),
    })
}

fn parse_http_response(raw: &[u8]) -> Result<SimpleHttpResponse, AppError> {
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|idx| (idx, idx + 4))
        .or_else(|| {
            raw.windows(2)
                .position(|w| w == b"\n\n")
                .map(|idx| (idx, idx + 2))
        })
        .ok_or_else(|| AppError::new("protocol", "无效或不完整的 HTTP 响应"))?;

    let header_str = String::from_utf8_lossy(&raw[..header_end.0]);
    let mut lines = header_str.lines();
    let status_line = lines
        .next()
        .ok_or_else(|| AppError::new("protocol", "缺少 HTTP 状态行"))?;

    let mut parts = status_line.split_whitespace();
    let _proto = parts
        .next()
        .ok_or_else(|| AppError::new("protocol", "缺少协议版本"))?;
    let code_str = parts
        .next()
        .ok_or_else(|| AppError::new("protocol", "缺少 HTTP 状态码"))?;
    let status: u16 = code_str
        .parse()
        .map_err(|_| AppError::new("protocol", format!("状态码格式错误: {code_str}")))?;

    let is_chunked = lines.any(|line| {
        let l = line.to_ascii_lowercase();
        l.starts_with("transfer-encoding:") && l.contains("chunked")
    });

    let raw_body = &raw[header_end.1..];
    let body = if is_chunked {
        decode_chunked(raw_body)?
    } else {
        raw_body.to_vec()
    };

    Ok(SimpleHttpResponse { status, body })
}

fn decode_chunked(mut input: &[u8]) -> Result<Vec<u8>, AppError> {
    let mut out = Vec::new();
    loop {
        let line_end = match input.windows(2).position(|w| w == b"\r\n") {
            Some(pos) => pos,
            None => break,
        };
        let size_str = std::str::from_utf8(&input[..line_end])
            .map_err(|_| AppError::new("protocol", "分块大小解析错误"))?
            .trim();
        let chunk_size = usize::from_str_radix(size_str, 16)
            .map_err(|_| AppError::new("protocol", "分块大小十六进制格式无效"))?;
        if chunk_size == 0 {
            break;
        }
        let chunk_start = line_end + 2;
        let chunk_end = chunk_start + chunk_size;
        if input.len() < chunk_end {
            return Err(AppError::new("protocol", "分块数据不完整"));
        }
        out.extend_from_slice(&input[chunk_start..chunk_end]);
        input = if input.len() >= chunk_end + 2 {
            &input[chunk_end + 2..]
        } else {
            &input[chunk_end..]
        };
    }
    Ok(out)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn export_vocab_anki(
    config: anki::AnkiExportConfig,
    items: Vec<VocabItem>,
) -> Result<VocabExportReport, String> {
    anki::export_to_anki(&config, &items).map_err(|error| error.message)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn export_vocab_eudic(
    config: eudic::EudicExportConfig,
    items: Vec<VocabItem>,
) -> Result<VocabExportReport, String> {
    eudic::export_to_eudic(&config, &items).map_err(|error| error.message)
}
