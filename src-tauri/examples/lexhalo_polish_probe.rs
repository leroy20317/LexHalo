use lexhalo_core::{
    browser::{handle_browser_http, pairing::issue_pairing_code},
    desktop_store::{set_test_settings_path, write_settings_with_new_revision, DesktopSettings},
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{atomic::AtomicBool, Arc},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

#[tokio::main]
async fn main() {
    let root = PathBuf::from(std::env::args().nth(1).unwrap());
    let mut settings = DesktopSettings {
        version: 2,
        providers: json!([
            {"id":"provider-a","name":"技术翻译","type":"openai","enabled":true,"apiKey":"probe-only","baseUrl":"https://example.invalid/v1","model":"probe-model"},
            {"id":"provider-b","name":"备用服务","type":"openai","enabled":true,"apiKey":"probe-only","baseUrl":"https://example.invalid/v1","model":"probe-model"}
        ]),
        experts: Value::Array(lexhalo_core::content::builtin_experts()),
        glossaries: json!([{"id":"glossary-probe","name":"项目术语","enabled":true,"version":1,"order":0,"entries":[
            {"id":"term-a","source":"workspace","target":"工作区","sourceLang":"en","targetLang":"zh-CN","enabled":true,"note":"开发工具"},
            {"id":"term-b","source":"branch","target":"分支","sourceLang":"en","targetLang":"zh-CN","enabled":false,"note":"版本管理"}
        ]}]),
        translate_prefs: json!({"sourceLang":"en","primaryTargetLang":"zh-CN","defaultProviderIds":["provider-a"]}),
        scene_prefs: json!({"inputInstanceIds":["provider-a"],"inputGlossaryIds":["glossary-probe"]}),
        ..DesktopSettings::default()
    };
    write_settings_with_new_revision(&root.join("probe-settings.json"), &mut settings).unwrap();
    set_test_settings_path(Some(root.join("probe-settings.json")));
    lexhalo_core::translate::set_test_segment_executor(Some(Arc::new(
        |_: &str, _: &Value, text: &str, _: &str, target: &str, _: &Arc<AtomicBool>| {
            Ok(format!("[译:{target}] {text}"))
        },
    )));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    std::fs::write(
        root.join("probe-port"),
        listener.local_addr().unwrap().port().to_string(),
    )
    .unwrap();
    loop {
        let (mut stream, _) = listener.accept().await.unwrap();
        tokio::spawn(async move {
            let mut bytes = Vec::new();
            let head_end;
            loop {
                let mut chunk = [0u8; 8192];
                let n = stream.read(&mut chunk).await.unwrap();
                if n == 0 {
                    return;
                }
                bytes.extend_from_slice(&chunk[..n]);
                if let Some(pos) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                    head_end = pos + 4;
                    break;
                }
            }
            let head = String::from_utf8_lossy(&bytes[..head_end]).to_string();
            let mut lines = head.lines();
            let parts: Vec<_> = lines.next().unwrap().split_whitespace().collect();
            let method = parts[0];
            let path = parts[1];
            let mut headers = HashMap::new();
            for line in lines {
                if let Some((k, v)) = line.split_once(':') {
                    headers.insert(k.to_ascii_lowercase(), v.trim().to_string());
                }
            }
            let len = headers
                .get("content-length")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);
            while bytes.len() < head_end + len {
                let mut chunk = [0u8; 8192];
                let n = stream.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                bytes.extend_from_slice(&chunk[..n]);
            }
            if path == "/__probe/code" {
                let body = serde_json::to_string(&issue_pairing_code().unwrap()).unwrap();
                stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body).as_bytes()).await.unwrap();
            } else {
                let body = String::from_utf8_lossy(&bytes[head_end..]).to_string();
                handle_browser_http(None, method, path, &headers, &body, &mut stream)
                    .await
                    .unwrap();
            }
        });
    }
}
