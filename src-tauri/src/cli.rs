use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::time::Duration;

const DEFAULT_MCP_URL: &str = "http://127.0.0.1:60830/mcp";
const MAX_BRIDGE_LINE_BYTES: usize = 15 * 1024 * 1024;
const MAX_BRIDGE_RESPONSE_BYTES: usize = MAX_BRIDGE_LINE_BYTES + 16 * 1024;

#[derive(Debug, PartialEq, Eq)]
struct ParsedLoopbackEndpoint {
    connect_addr: String,
    host_header: String,
    path: String,
}

fn has_unsafe_header_or_uri_bytes(s: &str) -> bool {
    s.bytes()
        .any(|b| b <= 0x20 || b == 0x7f || b == b'\r' || b == b'\n')
}

fn validate_token(token: &str) -> Result<String, String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err("缺少访问令牌，请通过环境变量 LEXHALO_MCP_TOKEN 或 --token 提供".to_string());
    }
    if has_unsafe_header_or_uri_bytes(trimmed) {
        return Err("访问令牌包含非法控制字符或空白字符".to_string());
    }
    Ok(trimmed.to_string())
}

fn parse_loopback_endpoint(raw_url: &str) -> Result<ParsedLoopbackEndpoint, String> {
    let trimmed = raw_url.trim();
    if has_unsafe_header_or_uri_bytes(trimmed) {
        return Err("MCP 端点地址包含非法控制字符或空白字符".into());
    }
    let rest = trimmed
        .strip_prefix("http://")
        .ok_or_else(|| "mcp-bridge 仅支持本机 http:// 回环端点".to_string())?;
    let (authority, path_part) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/mcp"),
    };
    if authority.is_empty() || authority.contains('@') || authority.contains('#') {
        return Err("无效的本机 MCP 端点地址".into());
    }
    if path_part.contains('#') || has_unsafe_header_or_uri_bytes(path_part) {
        return Err("无效的 MCP 端点路径".into());
    }

    let (host, port) = if let Some(stripped) = authority.strip_prefix('[') {
        let close = stripped
            .find(']')
            .ok_or_else(|| "无效的 IPv6 地址格式".to_string())?;
        let ipv6 = &stripped[..close];
        if ipv6 != "::1" {
            return Err(
                "mcp-bridge 仅允许连接本机回环地址（127.0.0.1 / localhost / [::1]）".into(),
            );
        }
        let after = &stripped[close + 1..];
        let port = if after.is_empty() {
            60830u16
        } else if let Some(p) = after.strip_prefix(':') {
            p.parse::<u16>()
                .map_err(|_| "无效的 MCP 端口号".to_string())?
        } else {
            return Err("无效的 MCP 端点端口语法".into());
        };
        ("[::1]".to_string(), port)
    } else {
        let (h, p_opt) = match authority.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (authority, None),
        };
        if h != "127.0.0.1" && h != "localhost" {
            return Err(
                "mcp-bridge 仅允许连接本机回环地址（127.0.0.1 / localhost / [::1]）".into(),
            );
        }
        let port = match p_opt {
            Some(p) => p
                .parse::<u16>()
                .map_err(|_| "无效的 MCP 端口号".to_string())?,
            None => 60830,
        };
        (h.to_string(), port)
    };

    if port == 0 {
        return Err("MCP 端口号不能为 0".into());
    }

    let path = if path_part.is_empty() {
        "/mcp".to_string()
    } else {
        path_part.to_string()
    };

    Ok(ParsedLoopbackEndpoint {
        connect_addr: format!("{host}:{port}"),
        host_header: format!("{host}:{port}"),
        path,
    })
}

fn decode_chunked_body(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut cursor = 0;
    loop {
        let rem = &raw[cursor..];
        let Some(crlf) = rem.windows(2).position(|w| w == b"\r\n") else {
            return Err("分块 HTTP 响应缺少块大小行结束符".into());
        };
        let size_line = std::str::from_utf8(&rem[..crlf])
            .map_err(|_| "分块 HTTP 响应块大小含非法 UTF-8".to_string())?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(hex_part, 16)
            .map_err(|_| format!("无效的分块长度：{hex_part}"))?;
        cursor += crlf + 2;
        if chunk_len == 0 {
            break;
        }
        if out.len().saturating_add(chunk_len) > MAX_BRIDGE_LINE_BYTES {
            return Err("本机 MCP 响应体超过大小上限".into());
        }
        if cursor.saturating_add(chunk_len + 2) > raw.len() {
            return Err("分块 HTTP 响应不完整".into());
        }
        out.extend_from_slice(&raw[cursor..cursor + chunk_len]);
        cursor += chunk_len;
        if &raw[cursor..cursor + 2] != b"\r\n" {
            return Err("分块 HTTP 响应块结尾缺少 CRLF".into());
        }
        cursor += 2;
    }
    Ok(out)
}

fn parse_http_response(raw: &[u8]) -> Result<(u16, String), String> {
    if raw.len() > MAX_BRIDGE_RESPONSE_BYTES {
        return Err("本机 MCP 响应超出大小上限".into());
    }
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "本机 MCP 响应格式无效".to_string())?;
    let head = std::str::from_utf8(&raw[..header_end])
        .map_err(|_| "本机 MCP 响应头包含非法 UTF-8".to_string())?;
    let mut lines = head.lines();
    let status = lines
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(500);

    let mut is_chunked = false;
    let mut content_length: Option<usize> = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
                is_chunked = true;
            } else if key == "content-length" {
                content_length = val.parse::<usize>().ok();
            }
        }
    }

    let raw_body = &raw[header_end + 4..];
    let body_bytes = if is_chunked {
        decode_chunked_body(raw_body)?
    } else if let Some(expected_len) = content_length {
        if raw_body.len() < expected_len {
            return Err("本机 MCP 响应体被截断".into());
        }
        raw_body[..expected_len].to_vec()
    } else {
        raw_body.to_vec()
    };

    let body = String::from_utf8_lossy(&body_bytes).into_owned();
    Ok((status, body))
}

fn forward_jsonrpc_http(
    endpoint: &ParsedLoopbackEndpoint,
    token: &str,
    payload: &str,
) -> Result<(u16, String), String> {
    let mut stream = TcpStream::connect(&endpoint.connect_addr).map_err(|e| {
        format!(
            "无法连接本机 LexHalo MCP 服务 ({})：{e}",
            endpoint.connect_addr
        )
    })?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(65)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));

    let body_bytes = payload.as_bytes();
    let request = format!(
        "POST {} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        endpoint.path,
        endpoint.host_header,
        token,
        body_bytes.len()
    );
    stream
        .write_all(request.as_bytes())
        .and_then(|_| stream.write_all(body_bytes))
        .and_then(|_| stream.flush())
        .map_err(|e| format!("发送 MCP 请求失败：{e}"))?;

    let mut raw = Vec::new();
    stream
        .take((MAX_BRIDGE_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取 MCP 响应失败：{e}"))?;

    parse_http_response(&raw)
}

fn synthesize_bridge_error(line: &str, code: i64, message: String) -> Option<String> {
    let id = serde_json::from_str::<Value>(line)
        .ok()
        .and_then(|v| v.get("id").cloned())?;
    let err = json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message,
        }
    });
    serde_json::to_string(&err).ok()
}

fn process_bridge_line(
    endpoint: &ParsedLoopbackEndpoint,
    token: &str,
    line: &str,
) -> Option<String> {
    process_bridge_line_with(line, |payload| {
        forward_jsonrpc_http(endpoint, token, payload)
    })
}

fn process_bridge_line_with<F>(line: &str, send: F) -> Option<String>
where
    F: FnOnce(&str) -> Result<(u16, String), String>,
{
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    match send(trimmed) {
        Ok((202, _)) => None,
        Ok((status, body)) => {
            let trimmed_body = body.trim();
            if let Ok(val) = serde_json::from_str::<Value>(trimmed_body) {
                if val.get("jsonrpc").and_then(Value::as_str) == Some("2.0") {
                    return serde_json::to_string(&val).ok();
                }
                let msg = val
                    .get("error")
                    .and_then(|e| e.get("message").or(Some(e)))
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("MCP HTTP {status}"));
                let rpc_code = match status {
                    401 => -32001,
                    403 => -32003,
                    429 => -32029,
                    _ => -32000,
                };
                return synthesize_bridge_error(trimmed, rpc_code, msg);
            }
            let msg = if trimmed_body.is_empty() {
                format!("MCP HTTP {status}")
            } else {
                format!("MCP HTTP {status}: {trimmed_body}")
            };
            synthesize_bridge_error(trimmed, -32000, msg)
        }
        Err(err) => synthesize_bridge_error(trimmed, -32002, err),
    }
}

enum BoundedLineRead {
    Eof,
    Line(String),
    TooLong,
}

fn read_line_bounded<R: BufRead>(reader: &mut R, max_bytes: usize) -> io::Result<BoundedLineRead> {
    let mut buf = Vec::new();
    let mut too_long = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if too_long {
                return Ok(BoundedLineRead::TooLong);
            }
            if buf.is_empty() {
                return Ok(BoundedLineRead::Eof);
            }
            return Ok(BoundedLineRead::Line(
                String::from_utf8_lossy(&buf).into_owned(),
            ));
        }
        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            let slice = &available[..=nl_pos];
            if !too_long {
                if buf.len().saturating_add(slice.len()) > max_bytes {
                    too_long = true;
                } else {
                    buf.extend_from_slice(slice);
                }
            }
            reader.consume(nl_pos + 1);
            return if too_long {
                Ok(BoundedLineRead::TooLong)
            } else {
                Ok(BoundedLineRead::Line(
                    String::from_utf8_lossy(&buf).into_owned(),
                ))
            };
        }
        let len = available.len();
        if !too_long {
            if buf.len().saturating_add(len) > max_bytes {
                too_long = true;
                buf.clear();
            } else {
                buf.extend_from_slice(available);
            }
        }
        reader.consume(len);
    }
}

fn run_mcp_bridge(args: &[String]) -> i32 {
    let mut url = std::env::var("LEXHALO_MCP_URL").unwrap_or_else(|_| DEFAULT_MCP_URL.to_string());
    let mut raw_token = std::env::var("LEXHALO_MCP_TOKEN").unwrap_or_default();

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--url" => {
                if let Some(val) = args.get(i + 1) {
                    url = val.clone();
                    i += 2;
                } else {
                    eprintln!("lexhalo-engine mcp-bridge: --url 缺少参数值");
                    return 2;
                }
            }
            "--token" => {
                if let Some(val) = args.get(i + 1) {
                    raw_token = val.clone();
                    i += 2;
                } else {
                    eprintln!("lexhalo-engine mcp-bridge: --token 缺少参数值");
                    return 2;
                }
            }
            "--help" | "-h" => {
                eprintln!(
                    "用法: lexhalo-engine mcp-bridge [--url http://127.0.0.1:60830/mcp] [--token <LEXHALO_MCP_TOKEN>]"
                );
                return 0;
            }
            other => {
                eprintln!("lexhalo-engine mcp-bridge: 未知参数 {other}");
                return 2;
            }
        }
    }

    let token = match validate_token(&raw_token) {
        Ok(tok) => tok,
        Err(err) => {
            eprintln!("lexhalo-engine mcp-bridge: {err}");
            return 2;
        }
    };

    let endpoint = match parse_loopback_endpoint(&url) {
        Ok(ep) => ep,
        Err(err) => {
            eprintln!("lexhalo-engine mcp-bridge: {err}");
            return 2;
        }
    };

    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let mut stdout = io::stdout().lock();

    loop {
        match read_line_bounded(&mut reader, MAX_BRIDGE_LINE_BYTES) {
            Ok(BoundedLineRead::Eof) => break,
            Ok(BoundedLineRead::TooLong) => {
                let err = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": {
                        "code": -32600,
                        "message": "单行 JSON-RPC 消息超过大小上限",
                    }
                });
                if let Ok(out) = serde_json::to_string(&err) {
                    let _ = writeln!(stdout, "{out}");
                    let _ = stdout.flush();
                }
            }
            Ok(BoundedLineRead::Line(line)) => {
                if let Some(response_line) = process_bridge_line(&endpoint, &token, &line) {
                    if let Err(err) = writeln!(stdout, "{response_line}") {
                        eprintln!("lexhalo-engine mcp-bridge: 写入 stdout 失败：{err}");
                        return 1;
                    }
                    let _ = stdout.flush();
                }
            }
            Err(err) => {
                eprintln!("lexhalo-engine mcp-bridge: 读取 stdin 失败：{err}");
                return 1;
            }
        }
    }
    0
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("mcp-bridge") {
        let code = run_mcp_bridge(&args[1..]);
        std::process::exit(code);
    }

    let mut input = Vec::new();
    let read_result = io::stdin()
        .take((lexhalo_core::MAX_INPUT_BYTES + 1) as u64)
        .read_to_end(&mut input);

    let result = match read_result {
        Ok(_) => lexhalo_core::dispatch_cli_input(&input),
        Err(error) => Err(lexhalo_core::AppError::new(
            "input_read_error",
            format!("could not read stdin: {error}"),
        )),
    };

    let response = match result {
        Ok(data) => serde_json::json!({"data": data}),
        Err(error) => {
            eprintln!("lexhalo-engine: {error}");
            serde_json::json!({"error": error})
        }
    };

    let line = serde_json::to_string(&response).expect("wire response is serializable");
    let mut stdout = io::stdout().lock();
    if let Err(error) = writeln!(stdout, "{line}") {
        eprintln!("lexhalo-engine: could not write stdout: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_loopback_endpoint_and_token_reject_remote_port0_and_crlf() {
        let ep = parse_loopback_endpoint("http://127.0.0.1:60830/mcp").unwrap();
        assert_eq!(ep.connect_addr, "127.0.0.1:60830");
        assert_eq!(ep.path, "/mcp");

        let v6 = parse_loopback_endpoint("http://[::1]:60831/mcp").unwrap();
        assert_eq!(v6.connect_addr, "[::1]:60831");

        assert!(parse_loopback_endpoint("http://example.com:60830/mcp").is_err());
        assert!(parse_loopback_endpoint("https://127.0.0.1:60830/mcp").is_err());
        assert!(parse_loopback_endpoint("http://192.168.1.5:60830/mcp").is_err());
        assert!(parse_loopback_endpoint("http://127.0.0.1:0/mcp").is_err());
        assert!(
            parse_loopback_endpoint("http://127.0.0.1:60830/mcp HTTP/1.1\r\nX-Test: 1").is_err()
        );
        assert!(parse_loopback_endpoint("http://127.0.0.1:60830/mcp\r\nInject: 1").is_err());

        assert!(validate_token("abc123def").is_ok());
        assert!(validate_token("tok\r\nX-Evil: 1").is_err());
        assert!(validate_token("tok with space").is_err());
        assert!(validate_token("   ").is_err());
    }

    #[test]
    fn bridge_forwards_jsonrpc_decodes_chunked_and_handles_empty_error_body() {
        let raw_ok = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 45\r\nConnection: close\r\n\r\n{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}";
        let (st, body) = parse_http_response(raw_ok).unwrap();
        assert_eq!(st, 200);
        let ok_line =
            process_bridge_line_with(r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#, |_| {
                Ok((st, body))
            })
            .unwrap();
        let ok_val: Value = serde_json::from_str(&ok_line).unwrap();
        assert_eq!(ok_val["id"], 1);
        assert_eq!(ok_val["result"]["ok"], true);

        // 分块编码解码
        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n12\r\n{\"jsonrpc\":\"2.0\",\"\r\n1b\r\nid\":9,\"result\":{\"ok\":true}}\r\n0\r\n\r\n";
        let (st_c, body_c) = parse_http_response(chunked).unwrap();
        assert_eq!(st_c, 200);
        let c_val: Value = serde_json::from_str(&body_c).unwrap();
        assert_eq!(c_val["id"], 9);

        // 截断 Content-Length 拒绝
        let truncated = b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort";
        assert!(parse_http_response(truncated).is_err());

        // 通知返回 202 不输出 stdout
        let notify = process_bridge_line_with(
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            |_| Ok((202, r#"{"ok":true}"#.to_string())),
        );
        assert!(notify.is_none());

        // 空响应体的非 202 状态为带 id 请求合成错误，避免 stdio 客户端挂起
        let empty_500 =
            process_bridge_line_with(r#"{"jsonrpc":"2.0","id":4,"method":"ping"}"#, |_| {
                Ok((500, String::new()))
            })
            .unwrap();
        let empty_val: Value = serde_json::from_str(&empty_500).unwrap();
        assert_eq!(empty_val["id"], 4);
        assert_eq!(empty_val["error"]["code"], -32000);

        // 401 非 JSON-RPC 错误合成 -32001
        let raw_401 = b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"error\":{\"code\":\"unauthorized\",\"message\":\"bad\"}}";
        let (st401, body401) = parse_http_response(raw_401).unwrap();
        let err_line =
            process_bridge_line_with(r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#, |_| {
                Ok((st401, body401))
            })
            .unwrap();
        let err_val: Value = serde_json::from_str(&err_line).unwrap();
        assert_eq!(err_val["id"], 2);
        assert_eq!(err_val["error"]["code"], -32001);

        // 受限行读取拦截超长行并继续读取下一行
        let mut cursor = io::Cursor::new(b"12345678901234567890\nok\n");
        assert!(matches!(
            read_line_bounded(&mut cursor, 10).unwrap(),
            BoundedLineRead::TooLong
        ));
        match read_line_bounded(&mut cursor, 10).unwrap() {
            BoundedLineRead::Line(s) => assert_eq!(s, "ok\n"),
            _ => panic!("expected next line after oversized line"),
        }
    }
}
