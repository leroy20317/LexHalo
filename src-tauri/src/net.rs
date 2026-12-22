//! Shared HTTP client: proxy, timeout, cancel, sanitized errors.
//! Secrets never go into logs or returned messages.

use reqwest::{Client, Method, Proxy};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const PROVIDER_PROBE_TEXT: &str = "Hello, world.";
pub const MAX_RESPONSE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSnapshot {
    #[serde(default = "default_proxy_mode")]
    pub proxy_mode: String,
    #[serde(default)]
    pub proxy_url: String,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default)]
    pub probe_url: String,
    #[serde(default)]
    pub proxy_host: String,
    #[serde(default)]
    pub proxy_port: u16,
    #[serde(default)]
    pub proxy_username: String,
    #[serde(default)]
    pub proxy_password: String,
}

impl Default for NetworkSnapshot {
    fn default() -> Self {
        Self {
            proxy_mode: default_proxy_mode(),
            proxy_url: String::new(),
            timeout_ms: default_timeout_ms(),
            probe_url: String::new(),
            proxy_host: String::new(),
            proxy_port: 0,
            proxy_username: String::new(),
            proxy_password: String::new(),
        }
    }
}

fn default_proxy_mode() -> String {
    "system".into()
}

fn default_timeout_ms() -> u64 {
    5_000
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NetError {
    pub kind: String,
    pub status: Option<u16>,
    pub message: String,
}

impl NetError {
    pub fn new(kind: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            kind: kind.into(),
            status: None,
            message: message.into(),
        }
    }

    pub fn with_status(kind: impl Into<String>, status: u16, message: impl Into<String>) -> Self {
        Self {
            kind: kind.into(),
            status: Some(status),
            message: message.into(),
        }
    }
}

pub struct PreparedRequest {
    pub method: Method,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub content_type: Option<String>,
}

pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
    pub elapsed_ms: u64,
}

impl HttpResponse {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

pub fn endpoint_allows_plaintext_http(raw: &str) -> Result<url::Url, NetError> {
    let parsed =
        url::Url::parse(raw).map_err(|_| NetError::new("config", "服务地址不是合法 URL"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(NetError::new("config", "服务地址不能包含用户名或密码"));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| NetError::new("config", "服务地址缺少主机"))?;
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" if is_loopback_host(host) => Ok(parsed),
        "http" => Err(NetError::new(
            "config",
            "远端地址必须使用 HTTPS，仅明确本机地址可用 HTTP",
        )),
        other => Err(NetError::new("config", format!("不支持的协议 {other}"))),
    }
}

pub(crate) fn is_loopback_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return ip.is_loopback();
    }
    false
}

pub fn parse_proxy_url(raw: &str) -> Result<String, NetError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(NetError::new("config", "自定义代理地址为空"));
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let parsed = url::Url::parse(&with_scheme).map_err(|_| {
        NetError::new(
            "config",
            "代理地址格式无效，示例 127.0.0.1:7890 或 socks5://127.0.0.1:7890",
        )
    })?;
    if parsed.host_str().is_none() || parsed.port_or_known_default().is_none() {
        return Err(NetError::new("config", "代理地址缺少主机或端口"));
    }
    match parsed.scheme() {
        "http" | "https" | "socks5" | "socks5h" => Ok(parsed.to_string()),
        other => Err(NetError::new(
            "config",
            format!("不支持的代理协议 {other}，仅 HTTP 或 SOCKS5"),
        )),
    }
}

pub fn detect_system_proxy() -> Option<String> {
    for key in [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        if let Ok(value) = std::env::var(key) {
            if !value.trim().is_empty() {
                return Some(value);
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        return scutil_proxy();
    }
    #[cfg(target_os = "windows")]
    {
        return windows_proxy();
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    None
}

#[cfg(target_os = "windows")]
/// 读取当前进程的系统代理。只查询，不修改系统代理。
fn windows_proxy() -> Option<String> {
    use std::ffi::CStr;
    use windows::Win32::Networking::WinInet::{
        InternetQueryOptionA, INTERNET_OPEN_TYPE_PROXY, INTERNET_OPTION_PROXY, INTERNET_PROXY_INFO,
    };

    unsafe {
        let mut len = 0u32;
        let _ = InternetQueryOptionA(None, INTERNET_OPTION_PROXY, None, &mut len);
        let min = std::mem::size_of::<INTERNET_PROXY_INFO>() as u32;
        if len < min {
            len = min.saturating_add(512);
        }
        let mut buf = vec![0u8; len as usize];
        if InternetQueryOptionA(
            None,
            INTERNET_OPTION_PROXY,
            Some(buf.as_mut_ptr() as *mut std::ffi::c_void),
            &mut len,
        )
        .is_err()
        {
            return None;
        }
        if (len as usize) < std::mem::size_of::<INTERNET_PROXY_INFO>() {
            return None;
        }
        let info = &*(buf.as_ptr() as *const INTERNET_PROXY_INFO);
        let enable = if info.dwAccessType == INTERNET_OPEN_TYPE_PROXY {
            1
        } else {
            0
        };
        let server = if info.lpszProxy.is_null() {
            String::new()
        } else {
            CStr::from_ptr(info.lpszProxy)
                .to_string_lossy()
                .into_owned()
        };
        let text = format!("ProxyEnable : {enable}\nProxyServer : {server}\n");
        parse_windows_proxy(&text)
    }
}

#[cfg(target_os = "macos")]
fn scutil_proxy() -> Option<String> {
    let output = std::process::Command::new("/usr/sbin/scutil")
        .arg("--proxy")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    parse_scutil_proxy(&text)
}

pub fn parse_scutil_proxy(text: &str) -> Option<String> {
    let mut socks_enable = false;
    let mut socks_host = None;
    let mut socks_port: Option<u16> = None;
    let mut http_enable = false;
    let mut http_host = None;
    let mut http_port: Option<u16> = None;
    let mut https_enable = false;
    let mut https_host = None;
    let mut https_port: Option<u16> = None;
    for line in text.lines() {
        let line = line.trim();
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let key = key.trim();
        let value = value.trim();
        match key {
            "SOCKSEnable" => socks_enable = value == "1",
            "SOCKSProxy" => socks_host = Some(value.to_string()),
            "SOCKSPort" => socks_port = value.parse().ok(),
            "HTTPEnable" => http_enable = value == "1",
            "HTTPProxy" => http_host = Some(value.to_string()),
            "HTTPPort" => http_port = value.parse().ok(),
            "HTTPSEnable" => https_enable = value == "1",
            "HTTPSProxy" => https_host = Some(value.to_string()),
            "HTTPSPort" => https_port = value.parse().ok(),
            _ => {}
        }
    }
    if socks_enable {
        if let (Some(host), Some(port)) = (socks_host, socks_port) {
            return Some(format!("socks5://{host}:{port}"));
        }
    }
    if https_enable {
        if let (Some(host), Some(port)) = (https_host, https_port) {
            return Some(format!("http://{host}:{port}"));
        }
    }
    if http_enable {
        if let (Some(host), Some(port)) = (http_host, http_port) {
            return Some(format!("http://{host}:{port}"));
        }
    }
    None
}

/// 解析 Windows 单个代理端点。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn parse_windows_endpoint(endpoint: &str, default_scheme: &str) -> Option<String> {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (scheme, rest) = if let Some((raw_scheme, raw_rest)) = trimmed.split_once("://") {
        let lower = raw_scheme.to_ascii_lowercase();
        let target_scheme = match lower.as_str() {
            "http" => "http",
            "https" => "https",
            "socks" | "socks5" => "socks5",
            "socks5h" => "socks5h",
            _ => return None,
        };
        (target_scheme, raw_rest)
    } else {
        (default_scheme, trimmed)
    };

    let url_str = format!("{scheme}://{rest}");
    let parsed = url::Url::parse(&url_str).ok()?;
    let host = parsed.host_str()?;
    if host.is_empty() {
        return None;
    }
    let port = parsed.port()?;
    if port == 0 {
        return None;
    }

    let candidate = if !parsed.username().is_empty() || parsed.password().is_some() {
        let user = parsed.username();
        if let Some(pass) = parsed.password() {
            format!("{scheme}://{user}:{pass}@{host}:{port}")
        } else {
            format!("{scheme}://{user}@{host}:{port}")
        }
    } else {
        format!("{scheme}://{host}:{port}")
    };
    parse_proxy_url(&candidate).ok()?;
    Some(candidate)
}

/// 解析 Windows ProxyServer 字符串。
///
/// 单个 host:port 视为 http://host:port。
/// 包含多项配置时按 https、http、socks 顺序选取首个完整项；socks 项使用 socks5://。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn parse_windows_proxy_server(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let mut https_raw: Option<&str> = None;
    let mut http_raw: Option<&str> = None;
    let mut socks_raw: Option<&str> = None;

    for item in trimmed.split([';', '\n', '\r']) {
        let item = item.trim();
        if item.is_empty() {
            continue;
        }

        if let Some((proto, endpoint)) = item.split_once('=') {
            if !endpoint.contains('=') {
                let proto = proto.trim().to_ascii_lowercase();
                let endpoint = endpoint.trim();
                match proto.as_str() {
                    "https" if https_raw.is_none() => https_raw = Some(endpoint),
                    "http" if http_raw.is_none() => http_raw = Some(endpoint),
                    "socks" | "socks5" if socks_raw.is_none() => socks_raw = Some(endpoint),
                    _ => {}
                }
                continue;
            }
        }

        for token in item.split_whitespace() {
            if let Some((proto, endpoint)) = token.split_once('=') {
                let proto = proto.trim().to_ascii_lowercase();
                let endpoint = endpoint.trim();
                match proto.as_str() {
                    "https" if https_raw.is_none() => https_raw = Some(endpoint),
                    "http" if http_raw.is_none() => http_raw = Some(endpoint),
                    "socks" | "socks5" if socks_raw.is_none() => socks_raw = Some(endpoint),
                    _ => {}
                }
            } else if !token.is_empty() && http_raw.is_none() {
                http_raw = Some(token);
            }
        }
    }

    if let Some(endpoint) = https_raw {
        if let Some(parsed) = parse_windows_endpoint(endpoint, "http") {
            return Some(parsed);
        }
    }

    if let Some(endpoint) = http_raw {
        if let Some(parsed) = parse_windows_endpoint(endpoint, "http") {
            return Some(parsed);
        }
    }

    if let Some(endpoint) = socks_raw {
        if let Some(parsed) = parse_windows_endpoint(endpoint, "socks5") {
            return Some(parsed);
        }
    }

    None
}

/// 解析 Windows 代理配置文本。
///
/// 当 ProxyEnable 不为 1、主机或端口缺失时返回 None。
/// 存在多项配置时按 https、http、socks 顺序选取首个完整项；socks 项使用 socks5:// 协议。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn parse_windows_proxy(text: &str) -> Option<String> {
    let mut proxy_enable = false;
    let mut proxy_server: Option<String> = None;

    for line in text.lines() {
        let line = line.trim();
        let Some((key, value)) = line.split_once(':').or_else(|| line.split_once('=')) else {
            continue;
        };
        let key = key.trim();
        let value = value.trim();
        if key.eq_ignore_ascii_case("ProxyEnable") {
            proxy_enable = value == "1";
        } else if key.eq_ignore_ascii_case("ProxyServer") {
            proxy_server = Some(value.to_string());
        }
    }

    if !proxy_enable {
        return None;
    }

    let server_raw = proxy_server?;
    parse_windows_proxy_server(&server_raw)
}

pub fn build_client(snap: &NetworkSnapshot) -> Result<Client, NetError> {
    let timeout_ms = snap.timeout_ms.clamp(1_000, 120_000);
    let timeout = Duration::from_millis(timeout_ms);
    let mut builder = Client::builder()
        .timeout(timeout)
        .connect_timeout(timeout.min(Duration::from_secs(15)))
        .user_agent(format!("LexHalo/{}", env!("LEXHALO_VERSION")));
    match snap.proxy_mode.as_str() {
        "direct" => {
            builder = builder.no_proxy();
        }
        "custom" => {
            let url = custom_proxy_endpoint(snap)?;
            let proxy = Proxy::all(&url).map_err(|error| classify_reqwest(error))?;
            builder = builder.proxy(proxy);
        }
        _ => {
            if let Some(url) = detect_system_proxy() {
                if let Ok(normalized) = parse_proxy_url(&url) {
                    if let Ok(proxy) = Proxy::all(&normalized) {
                        builder = builder.proxy(proxy);
                    }
                }
            }
        }
    }
    builder.build().map_err(|error| classify_reqwest(error))
}

pub fn classify_reqwest(error: reqwest::Error) -> NetError {
    if error.is_timeout() {
        return NetError::new("timeout", "请求超时");
    }
    if error.is_connect() {
        return NetError::new("connect", "无法连接到目标或代理");
    }
    if error.is_redirect() {
        return NetError::new("protocol", "重定向不被接受");
    }
    let status = error.status().map(|item| item.as_u16());
    let message = error.without_url().to_string();
    let lower = message.to_lowercase();
    if lower.contains("407") || lower.contains("proxy") && lower.contains("auth") {
        return NetError::with_status("proxy_auth", 407, "代理要求认证");
    }
    if lower.contains("dns") || lower.contains("resolve") || lower.contains("lookup") {
        return NetError::new("dns", "域名解析失败");
    }
    if lower.contains("tls") || lower.contains("certificate") || lower.contains("ssl") {
        return NetError::new("tls", "TLS 握手或证书校验失败");
    }
    if let Some(status) = status {
        return classify_status(status, &message);
    }
    NetError::new("connect", sanitize_message(&message))
}

pub fn classify_status(status: u16, body: &str) -> NetError {
    let kind = match status {
        401 | 403 => "auth",
        402 => "quota",
        407 => "proxy_auth",
        429 => "rate_limit",
        400 => "protocol",
        408 | 504 => "timeout",
        500..=599 => "http_status",
        _ => "http_status",
    };
    let hint = status_hint(status, body);
    NetError::with_status(kind, status, hint)
}

fn status_hint(status: u16, body: &str) -> String {
    let compact = body
        .chars()
        .take(180)
        .collect::<String>()
        .replace('\n', " ");
    let lower = compact.to_lowercase();
    if lower.contains("insufficient_quota") || lower.contains("quota") {
        return format!("额度不足 ({status})");
    }
    if lower.contains("invalid")
        && (lower.contains("key") || lower.contains("auth") || lower.contains("token"))
    {
        return format!("鉴权失败 ({status})");
    }
    if lower.contains("rate") || status == 429 {
        return format!("请求被限流 ({status})");
    }
    if compact.trim().is_empty() {
        return format!("HTTP {status}");
    }
    format!("HTTP {status}: {}", sanitize_message(&compact))
}

pub fn sanitize_message(raw: &str) -> String {
    let mut out = raw.to_string();
    for needle in ["Bearer ", "DeepL-Auth-Key ", "sk-", "Authorization:"] {
        if let Some(idx) = out.find(needle) {
            out = format!("{}[redacted]", &out[..idx]);
        }
    }
    out.chars().take(240).collect()
}

pub async fn send(
    client: &Client,
    request: PreparedRequest,
    cancel: &Arc<AtomicBool>,
) -> Result<HttpResponse, NetError> {
    if cancel.load(Ordering::SeqCst) {
        return Err(NetError::new("cancelled", "已取消"));
    }
    let mut builder = client.request(request.method, &request.url);
    for (key, value) in &request.headers {
        builder = builder.header(key, value);
    }
    if let Some(content_type) = &request.content_type {
        builder = builder.header(reqwest::header::CONTENT_TYPE, content_type);
    }
    if let Some(body) = request.body {
        builder = builder.body(body);
    }
    let started = Instant::now();
    let pending = builder.send();
    let response = tokio::select! {
        result = pending => result.map_err(classify_reqwest)?,
        _ = wait_cancel(cancel) => return Err(NetError::new("cancelled", "已取消")),
    };
    let status = response.status().as_u16();
    if let Some(len) = response.content_length() {
        if len > MAX_RESPONSE_BYTES as u64 {
            return Err(NetError::new("protocol", "响应超过 1MB 上限"));
        }
    }
    let mut collected = Vec::new();
    let mut response = response;
    loop {
        let next = tokio::select! {
            chunk = response.chunk() => chunk.map_err(classify_reqwest)?,
            _ = wait_cancel(cancel) => return Err(NetError::new("cancelled", "已取消")),
        };
        match next {
            Some(bytes) => {
                if collected.len().saturating_add(bytes.len()) > MAX_RESPONSE_BYTES {
                    return Err(NetError::new("protocol", "响应超过 1MB 上限"));
                }
                collected.extend_from_slice(&bytes);
            }
            None => break,
        }
    }
    let body = collected;
    if cancel.load(Ordering::SeqCst) {
        return Err(NetError::new("cancelled", "已取消"));
    }
    let elapsed_ms = started.elapsed().as_millis() as u64;
    if status == 407 {
        return Err(NetError::with_status("proxy_auth", 407, "代理要求认证"));
    }
    if !(200..300).contains(&status) {
        return Err(classify_status(status, &String::from_utf8_lossy(&body)));
    }
    Ok(HttpResponse {
        status,
        body: body.to_vec(),
        elapsed_ms,
    })
}

pub(crate) async fn wait_cancel(cancel: &AtomicBool) {
    loop {
        if cancel.load(Ordering::SeqCst) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

pub fn network_from_value(value: &serde_json::Value) -> NetworkSnapshot {
    NetworkSnapshot {
        proxy_mode: value
            .get("proxyMode")
            .or_else(|| value.get("proxy_mode"))
            .and_then(|item| item.as_str())
            .unwrap_or("system")
            .to_string(),
        proxy_url: value
            .get("proxyUrl")
            .or_else(|| value.get("proxy_url"))
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string(),
        timeout_ms: value
            .get("timeoutMs")
            .or_else(|| value.get("timeout_ms"))
            .and_then(|item| item.as_u64())
            .unwrap_or(5_000),
        probe_url: value
            .get("probeUrl")
            .or_else(|| value.get("probe_url"))
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string(),
        proxy_host: value
            .get("proxyHost")
            .or_else(|| value.get("proxy_host"))
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string(),
        proxy_port: value
            .get("proxyPort")
            .or_else(|| value.get("proxy_port"))
            .and_then(|item| item.as_u64())
            .and_then(|item| u16::try_from(item).ok())
            .unwrap_or(0),
        proxy_username: value
            .get("proxyUsername")
            .or_else(|| value.get("proxy_username"))
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string(),
        proxy_password: value
            .get("proxyPassword")
            .or_else(|| value.get("proxy_password"))
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string(),
    }
}

pub(crate) fn custom_proxy_endpoint(snap: &NetworkSnapshot) -> Result<String, NetError> {
    let host = snap.proxy_host.trim();
    if !host.is_empty() && snap.proxy_port > 0 {
        let scheme = if snap.proxy_url.to_ascii_lowercase().starts_with("socks5://") {
            "socks5"
        } else {
            "http"
        };
        let mut url = url::Url::parse(&format!("{scheme}://127.0.0.1"))
            .map_err(|_| NetError::new("config", "代理地址无效"))?;
        url.set_host(Some(host))
            .map_err(|_| NetError::new("config", "代理地址无效"))?;
        url.set_port(Some(snap.proxy_port))
            .map_err(|_| NetError::new("config", "代理端口无效"))?;
        let username = snap.proxy_username.trim();
        let password = snap.proxy_password.as_str();
        if !username.is_empty() || !password.is_empty() {
            if url.set_username(username).is_err() {
                return Err(NetError::new("config", "代理用户名无效"));
            }
            if !password.is_empty() {
                if url.set_password(Some(password)).is_err() {
                    return Err(NetError::new("config", "代理密码无效"));
                }
            }
        }
        return Ok(url.to_string());
    }
    parse_proxy_url(&snap.proxy_url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_host_port_and_socks() {
        assert!(parse_proxy_url("127.0.0.1:7890")
            .unwrap()
            .starts_with("http://"));
        assert!(parse_proxy_url("socks5://127.0.0.1:1080").is_ok());
        assert!(parse_proxy_url("ftp://x").is_err());
        assert!(parse_proxy_url("").is_err());
    }

    #[test]
    fn parses_macos_scutil() {
        let text = "\
HTTPEnable : 1\n\
HTTPProxy : 127.0.0.1\n\
HTTPPort : 7890\n\
SOCKSEnable : 0\n";
        assert_eq!(
            parse_scutil_proxy(text).as_deref(),
            Some("http://127.0.0.1:7890")
        );
        let socks = "\
SOCKSEnable : 1\n\
SOCKSProxy : 127.0.0.1\n\
SOCKSPort : 1080\n";
        assert_eq!(
            parse_scutil_proxy(socks).as_deref(),
            Some("socks5://127.0.0.1:1080")
        );
    }

    #[test]
    fn sanitizes_authorization() {
        let cleaned = sanitize_message("Authorization: Bearer sk-secret-value leftover");
        assert!(!cleaned.contains("sk-secret"));
        assert!(cleaned.contains("[redacted]"));
    }

    #[test]
    fn classifies_quota_and_rate() {
        let quota = classify_status(429, r#"{"error":{"code":"insufficient_quota"}}"#);
        assert_eq!(quota.kind, "rate_limit");
        let auth = classify_status(401, "invalid api key");
        assert_eq!(auth.kind, "auth");
    }

    #[test]
    fn custom_proxy_endpoint_with_auth() {
        let snap = NetworkSnapshot {
            proxy_mode: "custom".into(),
            proxy_host: "127.0.0.1".into(),
            proxy_port: 8080,
            proxy_username: "user".into(),
            proxy_password: "pass".into(),
            ..Default::default()
        };
        let endpoint = custom_proxy_endpoint(&snap).unwrap();
        assert_eq!(endpoint, "http://user:pass@127.0.0.1:8080/");
        let spaced = NetworkSnapshot {
            proxy_password: " pass ".into(),
            ..snap
        };
        assert_eq!(
            custom_proxy_endpoint(&spaced).unwrap(),
            "http://user:%20pass%20@127.0.0.1:8080/"
        );
    }

    #[test]
    fn custom_proxy_endpoint_without_password() {
        let snap = NetworkSnapshot {
            proxy_mode: "custom".into(),
            proxy_host: "127.0.0.1".into(),
            proxy_port: 8080,
            proxy_username: "user".into(),
            proxy_password: String::new(),
            ..Default::default()
        };
        let endpoint = custom_proxy_endpoint(&snap).unwrap();
        assert_eq!(endpoint, "http://user@127.0.0.1:8080/");
    }

    #[test]
    fn network_from_value_parses_proxy_password() {
        let val = serde_json::json!({
            "proxyMode": "custom",
            "proxyHost": "10.0.0.1",
            "proxyPort": 1080,
            "proxyUsername": "alice",
            "proxyPassword": "secret-password"
        });
        let snap = network_from_value(&val);
        assert_eq!(snap.proxy_password, "secret-password");
        assert_eq!(snap.proxy_username, "alice");
    }

    #[test]
    fn windows_proxy_not_enabled() {
        let text_zero = "ProxyEnable : 0\nProxyServer : 127.0.0.1:7890\n";
        assert_eq!(parse_windows_proxy(text_zero), None);

        let text_other = "ProxyEnable : 2\nProxyServer : 127.0.0.1:7890\n";
        assert_eq!(parse_windows_proxy(text_other), None);

        let text_missing_enable = "ProxyServer : 127.0.0.1:7890\n";
        assert_eq!(parse_windows_proxy(text_missing_enable), None);

        let text_empty = "";
        assert_eq!(parse_windows_proxy(text_empty), None);
    }

    #[test]
    fn windows_proxy_https_priority() {
        let text = "ProxyEnable : 1\nProxyServer : http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080\n";
        assert_eq!(
            parse_windows_proxy(text).as_deref(),
            Some("http://127.0.0.1:8443")
        );
        let parsed = parse_windows_proxy(text).unwrap();
        assert!(parse_proxy_url(&parsed).is_ok());

        // https 项不完整时回退到首个完整的 http 项
        let text_fallback = "ProxyEnable : 1\nProxyServer : https=127.0.0.1;http=127.0.0.1:8080;socks=127.0.0.1:1080\n";
        assert_eq!(
            parse_windows_proxy(text_fallback).as_deref(),
            Some("http://127.0.0.1:8080")
        );
    }

    #[test]
    fn windows_proxy_only_http() {
        let text_tagged = "ProxyEnable : 1\nProxyServer : http=127.0.0.1:8080\n";
        assert_eq!(
            parse_windows_proxy(text_tagged).as_deref(),
            Some("http://127.0.0.1:8080")
        );

        let text_single = "ProxyEnable : 1\nProxyServer : 127.0.0.1:7890\n";
        assert_eq!(
            parse_windows_proxy(text_single).as_deref(),
            Some("http://127.0.0.1:7890")
        );
        let parsed = parse_windows_proxy(text_single).unwrap();
        assert!(parse_proxy_url(&parsed).is_ok());
    }

    #[test]
    fn windows_proxy_only_socks() {
        let text_socks = "ProxyEnable : 1\nProxyServer : socks=127.0.0.1:1080\n";
        assert_eq!(
            parse_windows_proxy(text_socks).as_deref(),
            Some("socks5://127.0.0.1:1080")
        );
        let parsed = parse_windows_proxy(text_socks).unwrap();
        assert!(parse_proxy_url(&parsed).is_ok());

        let text_socks5 = "ProxyEnable : 1\nProxyServer : socks5=127.0.0.1:1080\n";
        assert_eq!(
            parse_windows_proxy(text_socks5).as_deref(),
            Some("socks5://127.0.0.1:1080")
        );
    }

    #[test]
    fn windows_proxy_malformed_rejected() {
        // 缺少端口
        let text_no_port = "ProxyEnable : 1\nProxyServer : 127.0.0.1\n";
        assert_eq!(parse_windows_proxy(text_no_port), None);

        // 缺少主机
        let text_no_host = "ProxyEnable : 1\nProxyServer : :8080\n";
        assert_eq!(parse_windows_proxy(text_no_host), None);

        // 协议标签后缺少端口
        let text_tagged_no_port = "ProxyEnable : 1\nProxyServer : http=127.0.0.1\n";
        assert_eq!(parse_windows_proxy(text_tagged_no_port), None);

        // 不支持的协议
        let text_unsupported = "ProxyEnable : 1\nProxyServer : ftp=127.0.0.1:21\n";
        assert_eq!(parse_windows_proxy(text_unsupported), None);

        // 畸形字符串
        let text_garbage = "ProxyEnable : 1\nProxyServer : not_a_valid_proxy\n";
        assert_eq!(parse_windows_proxy(text_garbage), None);

        // 端口为 0
        let text_zero_port = "ProxyEnable : 1\nProxyServer : 127.0.0.1:0\n";
        assert_eq!(parse_windows_proxy(text_zero_port), None);
    }

    #[test]
    fn direct_mode_does_not_read_system_proxy() {
        let snap = NetworkSnapshot {
            proxy_mode: "direct".into(),
            proxy_url: "127.0.0.1:9090".into(),
            ..Default::default()
        };
        assert!(build_client(&snap).is_ok());
    }

    #[test]
    fn custom_mode_does_not_change_to_system_proxy() {
        let snap = NetworkSnapshot {
            proxy_mode: "custom".into(),
            proxy_url: "127.0.0.1:9090".into(),
            ..Default::default()
        };
        let endpoint = custom_proxy_endpoint(&snap).unwrap();
        assert_eq!(endpoint, "http://127.0.0.1:9090/");
        assert!(build_client(&snap).is_ok());
    }
}
