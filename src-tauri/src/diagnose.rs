use crate::net::{
    build_client, endpoint_allows_plaintext_http, parse_proxy_url, send, NetworkSnapshot,
    PreparedRequest,
};
use crate::ocr_cloud::{self, OCR_PROBE_PNG};
use crate::translate::TestProviderResult;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::net::ToSocketAddrs;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Instant;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnoseRequest {
    pub network: NetworkSnapshot,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnoseStep {
    pub id: String,
    pub ok: bool,
    pub latency_ms: u64,
    pub target: String,
    pub message: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnoseResult {
    pub ok: bool,
    pub target: String,
    pub sent: String,
    pub steps: Vec<DiagnoseStep>,
}

#[tauri::command]
pub async fn diagnose_network(request: DiagnoseRequest) -> Result<DiagnoseResult, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    let mut steps = Vec::new();
    let started = Instant::now();
    let probe_url = match probe_target(&request.network.probe_url) {
        Ok(url) => url,
        Err(message) => {
            return Ok(DiagnoseResult {
                ok: false,
                target: request.network.probe_url.clone(),
                sent: String::new(),
                steps: vec![DiagnoseStep {
                    id: "https".into(),
                    ok: false,
                    latency_ms: 0,
                    target: request.network.probe_url,
                    message,
                    kind: "config".into(),
                }],
            });
        }
    };
    let parse = match request.network.proxy_mode.as_str() {
        "custom" => parse_proxy_url(&request.network.proxy_url),
        "direct" => Ok("direct".into()),
        _ => Ok(crate::net::detect_system_proxy().unwrap_or_else(|| "system-env-or-none".into())),
    };
    match parse {
        Ok(target) => steps.push(DiagnoseStep {
            id: "config".into(),
            ok: true,
            latency_ms: started.elapsed().as_millis() as u64,
            target,
            message: format!(
                "代理模式 {}，超时 {}ms",
                request.network.proxy_mode, request.network.timeout_ms
            ),
            kind: "ok".into(),
        }),
        Err(error) => {
            steps.push(DiagnoseStep {
                id: "config".into(),
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                target: request.network.proxy_url.clone(),
                message: error.message,
                kind: error.kind,
            });
            return Ok(DiagnoseResult {
                ok: false,
                target: probe_url,
                sent: String::new(),
                steps,
            });
        }
    }

    if request.network.proxy_mode == "custom" {
        let proxy_started = Instant::now();
        match tcp_probe(&request.network.proxy_url) {
            Ok(target) => steps.push(DiagnoseStep {
                id: "proxy".into(),
                ok: true,
                latency_ms: proxy_started.elapsed().as_millis() as u64,
                target,
                message: "已连接到自定义代理端口".into(),
                kind: "ok".into(),
            }),
            Err((kind, message, target)) => steps.push(DiagnoseStep {
                id: "proxy".into(),
                ok: false,
                latency_ms: proxy_started.elapsed().as_millis() as u64,
                target,
                message,
                kind,
            }),
        }
    }

    let probe_started = Instant::now();
    match build_client(&request.network) {
        Ok(client) => {
            let result = send(
                &client,
                PreparedRequest {
                    method: Method::HEAD,
                    url: probe_url.clone(),
                    headers: Vec::new(),
                    body: None,
                    content_type: None,
                },
                &cancel,
            )
            .await;
            match result {
                Ok(response) => steps.push(DiagnoseStep {
                    id: "https".into(),
                    ok: true,
                    latency_ms: response.elapsed_ms,
                    target: probe_url.clone(),
                    message: "通了".into(),
                    kind: "ok".into(),
                }),
                Err(error) if error.kind == "auth" => steps.push(DiagnoseStep {
                    id: "https".into(),
                    ok: true,
                    latency_ms: probe_started.elapsed().as_millis() as u64,
                    target: probe_url.clone(),
                    message: "能连上，对方要求密钥".into(),
                    kind: "auth".into(),
                }),
                Err(error) => steps.push(DiagnoseStep {
                    id: "https".into(),
                    ok: false,
                    latency_ms: probe_started.elapsed().as_millis() as u64,
                    target: probe_url.clone(),
                    message: error.message,
                    kind: error.kind,
                }),
            }
        }
        Err(error) => steps.push(DiagnoseStep {
            id: "https".into(),
            ok: false,
            latency_ms: probe_started.elapsed().as_millis() as u64,
            target: probe_url.clone(),
            message: error.message,
            kind: error.kind,
        }),
    }

    Ok(DiagnoseResult {
        ok: steps.iter().all(|step| step.ok),
        target: probe_url,
        sent: String::new(),
        steps,
    })
}

fn probe_target(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("先填写检测地址".into());
    }
    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    match endpoint_allows_plaintext_http(&candidate) {
        Ok(url) => Ok(url.to_string()),
        Err(error) => Err(match error.message.as_str() {
            "远端地址必须使用 HTTPS，仅明确本机地址可用 HTTP" => {
                "检测地址要用 https".into()
            }
            "服务地址不能包含用户名或密码" => "检测地址不能带密码".into(),
            _ => "检测地址无效".into(),
        }),
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestOcrRequest {
    pub config: Value,
    pub network: NetworkSnapshot,
}

#[tauri::command]
pub async fn test_ocr_provider(request: TestOcrRequest) -> Result<TestProviderResult, String> {
    let ocr_type = request
        .config
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("tencent-cloud");
    let timeout = request
        .config
        .get("timeoutMs")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| {
            if ocr_type == "tencent-cloud" {
                ocr_cloud::TENCENT_OCR_TIMEOUT_MS
            } else {
                ocr_cloud::DEFAULT_OCR_TIMEOUT_MS
            }
        });
    let client =
        ocr_cloud::client_for_ocr(&request.network, timeout).map_err(|error| error.message)?;
    let cancel = Arc::new(AtomicBool::new(false));
    let started = Instant::now();
    let result = ocr_cloud::recognize_ocr(
        &client,
        &request.config,
        OCR_PROBE_PNG,
        "zh-Hans",
        "ocr",
        &cancel,
    )
    .await;
    let probe_label = ocr_probe_label(ocr_type);
    match result {
        Ok(_) => Ok(TestProviderResult {
            ok: true,
            latency_ms: started.elapsed().as_millis() as u64,
            message: probe_label.into(),
            kind: "ok".into(),
            probe_text: "builtin-1x1-png".into(),
        }),
        Err(error) => Ok(TestProviderResult {
            ok: false,
            latency_ms: started.elapsed().as_millis() as u64,
            message: error.message,
            kind: error.kind,
            probe_text: "builtin-1x1-png".into(),
        }),
    }
}

fn tcp_probe(raw: &str) -> Result<String, (String, String, String)> {
    let url = parse_proxy_url(raw).map_err(|error| (error.kind, error.message, raw.to_string()))?;
    let parsed = url::Url::parse(&url)
        .map_err(|_| ("config".into(), "代理地址无法解析".into(), url.clone()))?;
    let host = parsed.host_str().unwrap_or("").to_string();
    let port = parsed.port_or_known_default().unwrap_or(0);
    let addr = format!("{host}:{port}");
    let socket = addr
        .to_socket_addrs()
        .map_err(|_| ("dns".into(), "代理主机无法解析".into(), addr.clone()))?
        .next()
        .ok_or_else(|| ("dns".into(), "代理主机无法解析".into(), addr.clone()))?;
    std::net::TcpStream::connect_timeout(&socket, std::time::Duration::from_secs(3)).map_err(
        |error| {
            let kind = if error.kind() == std::io::ErrorKind::TimedOut {
                "timeout"
            } else {
                "connect"
            };
            (kind.into(), format!("无法连接代理 {addr}"), addr.clone())
        },
    )?;
    Ok(addr)
}

fn ocr_probe_label(ocr_type: &str) -> &'static str {
    match ocr_type {
        "tencent-cloud" => "腾讯云 OCR 探测成功 · 发送内置 1×1 测试图，不是用户截图",
        "baidu-ocr" => "百度 OCR 探测成功 · 发送内置 1×1 测试图，不是用户截图",
        "openai-vision" => "OpenAI 视觉 OCR 探测成功 · 发送内置 1×1 测试图，不是用户截图",
        "custom-http" => "自定义 HTTP OCR 探测成功 · 发送内置 1×1 测试图，不是用户截图",
        _ => "OCR 探测成功 · 发送内置 1×1 测试图，不是用户截图",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_ocr_probe_labels() {
        assert_eq!(
            ocr_probe_label("baidu-ocr"),
            "百度 OCR 探测成功 · 发送内置 1×1 测试图，不是用户截图"
        );
        assert_eq!(
            ocr_probe_label("tencent-cloud"),
            "腾讯云 OCR 探测成功 · 发送内置 1×1 测试图，不是用户截图"
        );
        assert_eq!(
            ocr_probe_label("openai-vision"),
            "OpenAI 视觉 OCR 探测成功 · 发送内置 1×1 测试图，不是用户截图"
        );
        assert_eq!(
            ocr_probe_label("custom-http"),
            "自定义 HTTP OCR 探测成功 · 发送内置 1×1 测试图，不是用户截图"
        );
        assert_eq!(
            ocr_probe_label("unknown"),
            "OCR 探测成功 · 发送内置 1×1 测试图，不是用户截图"
        );
    }
}
