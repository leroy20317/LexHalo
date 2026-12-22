use lexhalo_core::vocab::anki::{export_to_anki, AnkiExportConfig};
use lexhalo_core::vocab::eudic::{export_to_eudic, EudicExportConfig};
use lexhalo_core::vocab::VocabItem;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

struct MockServer {
    pub endpoint: String,
    shutdown: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl MockServer {
    pub fn new<F>(handler: F) -> Self
    where
        F: Fn(&str, &[(String, String)], &str) -> (u16, String) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock port");
        let local_addr = listener.local_addr().expect("local addr");
        let endpoint = format!("http://127.0.0.1:{}", local_addr.port());
        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_clone = Arc::clone(&shutdown);

        listener.set_nonblocking(true).expect("set nonblocking");

        let handle = thread::spawn(move || {
            let handler = Arc::new(handler);
            while !shutdown_clone.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let handler = Arc::clone(&handler);
                        thread::spawn(move || {
                            stream.set_nonblocking(false).ok();
                            stream
                                .set_read_timeout(Some(Duration::from_millis(1500)))
                                .ok();

                            let mut buffer = Vec::new();
                            let mut chunk = [0u8; 2048];
                            let mut content_len = 0;
                            let mut header_end = None;

                            loop {
                                match stream.read(&mut chunk) {
                                    Ok(0) => break,
                                    Ok(n) => {
                                        buffer.extend_from_slice(&chunk[..n]);
                                        if header_end.is_none() {
                                            if let Some(pos) =
                                                buffer.windows(4).position(|w| w == b"\r\n\r\n")
                                            {
                                                header_end = Some(pos + 4);
                                                let headers_text =
                                                    String::from_utf8_lossy(&buffer[..pos]);
                                                for line in headers_text.lines() {
                                                    if let Some(stripped) = line
                                                        .to_ascii_lowercase()
                                                        .strip_prefix("content-length:")
                                                    {
                                                        content_len = stripped
                                                            .trim()
                                                            .parse::<usize>()
                                                            .unwrap_or(0);
                                                    }
                                                }
                                            }
                                        }

                                        if let Some(end) = header_end {
                                            if buffer.len() >= end + content_len {
                                                break;
                                            }
                                        }
                                    }
                                    Err(_) => break,
                                }
                            }

                            if let Some(h_end) = header_end {
                                let head_str = String::from_utf8_lossy(&buffer[..h_end]);
                                let body_str =
                                    String::from_utf8_lossy(&buffer[h_end..h_end + content_len]);

                                let mut lines = head_str.lines();
                                let req_line = lines.next().unwrap_or("");
                                let mut req_parts = req_line.split_whitespace();
                                let method = req_parts.next().unwrap_or("GET");

                                let mut headers = Vec::new();
                                for line in lines {
                                    if let Some((k, v)) = line.split_once(':') {
                                        headers.push((
                                            k.trim().to_ascii_lowercase(),
                                            v.trim().to_string(),
                                        ));
                                    }
                                }

                                let (status, resp_body) = handler(method, &headers, &body_str);
                                let resp_bytes = resp_body.as_bytes();
                                let resp_head = format!(
                                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                    resp_bytes.len()
                                );
                                let _ = stream.write_all(resp_head.as_bytes());
                                let _ = stream.write_all(resp_bytes);
                            }
                        });
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        Self {
            endpoint,
            shutdown,
            handle: Some(handle),
        }
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

#[test]
fn test_anki_deck_not_found() {
    let server = MockServer::new(|_method, _headers, body| {
        let val: Value = serde_json::from_str(body).unwrap();
        let action = val["action"].as_str().unwrap();
        if action == "deckNames" {
            (
                200,
                json!({ "result": ["Default", "ExistingDeck"], "error": null }).to_string(),
            )
        } else {
            (
                200,
                json!({ "result": null, "error": "unknown action" }).to_string(),
            )
        }
    });

    let config = AnkiExportConfig {
        endpoint: server.endpoint.clone(),
        deck_name: "NonExistentDeck".to_string(),
        model_name: "Basic".to_string(),
        ..Default::default()
    };
    let items = vec![VocabItem {
        source_text: "apple".to_string(),
        target_text: "苹果".to_string(),
        source_lang: "en".to_string(),
        target_lang: "zh-CN".to_string(),
    }];

    let err = export_to_anki(&config, &items).expect_err("should fail with deck_not_found");
    println!("DEBUG ERR: {err:?}");
    assert_eq!(err.code, "deck_not_found");
    assert!(err.message.contains("NonExistentDeck"));
}

#[test]
fn test_anki_duplicate_skipped() {
    let server = MockServer::new(|_method, _headers, body| {
        let val: Value = serde_json::from_str(body).unwrap();
        let action = val["action"].as_str().unwrap();
        match action {
            "deckNames" => (
                200,
                json!({ "result": ["LexHalo"], "error": null }).to_string(),
            ),
            "modelNames" => (
                200,
                json!({ "result": ["Basic"], "error": null }).to_string(),
            ),
            "canAddNotes" => {
                let notes = val["params"]["notes"].as_array().unwrap();
                let results: Vec<bool> = notes
                    .iter()
                    .map(|n| n["fields"]["Front"].as_str() != Some("duplicate_word"))
                    .collect();
                (200, json!({ "result": results, "error": null }).to_string())
            }
            "addNotes" => {
                let notes = val["params"]["notes"].as_array().unwrap();
                let ids: Vec<Option<u64>> = notes
                    .iter()
                    .enumerate()
                    .map(|(i, _)| Some(1000 + i as u64))
                    .collect();
                (200, json!({ "result": ids, "error": null }).to_string())
            }
            _ => (
                200,
                json!({ "result": null, "error": "unknown action" }).to_string(),
            ),
        }
    });

    let config = AnkiExportConfig {
        endpoint: server.endpoint.clone(),
        deck_name: "LexHalo".to_string(),
        model_name: "Basic".to_string(),
        allow_duplicate: false,
        ..Default::default()
    };
    let items = vec![
        VocabItem {
            source_text: "duplicate_word".to_string(),
            target_text: "重复词".to_string(),
            source_lang: "en".to_string(),
            target_lang: "zh-CN".to_string(),
        },
        VocabItem {
            source_text: "new_word".to_string(),
            target_text: "新词".to_string(),
            source_lang: "en".to_string(),
            target_lang: "zh-CN".to_string(),
        },
    ];

    let report = export_to_anki(&config, &items).expect("export should succeed");
    assert_eq!(report.total, 2);
    assert_eq!(report.success, 1);
    assert_eq!(report.skipped, 1);
    assert_eq!(report.failed, 0);
    assert!(report.message.contains("已存在，未再次写入"));
}

#[test]
fn test_anki_export_success() {
    let server = MockServer::new(|_method, _headers, body| {
        let val: Value = serde_json::from_str(body).unwrap();
        let action = val["action"].as_str().unwrap();
        match action {
            "deckNames" => (
                200,
                json!({ "result": ["LexHalo"], "error": null }).to_string(),
            ),
            "modelNames" => (
                200,
                json!({ "result": ["Basic"], "error": null }).to_string(),
            ),
            "canAddNotes" => {
                let notes = val["params"]["notes"].as_array().unwrap();
                let results = vec![true; notes.len()];
                (200, json!({ "result": results, "error": null }).to_string())
            }
            "addNotes" => {
                let notes = val["params"]["notes"].as_array().unwrap();
                let ids: Vec<Option<u64>> = notes
                    .iter()
                    .enumerate()
                    .map(|(i, _)| Some(2000 + i as u64))
                    .collect();
                (200, json!({ "result": ids, "error": null }).to_string())
            }
            _ => (
                200,
                json!({ "result": null, "error": "unknown action" }).to_string(),
            ),
        }
    });

    let config = AnkiExportConfig {
        endpoint: server.endpoint.clone(),
        deck_name: "LexHalo".to_string(),
        model_name: "Basic".to_string(),
        ..Default::default()
    };
    let items = vec![
        VocabItem {
            source_text: "banana".to_string(),
            target_text: "香蕉".to_string(),
            source_lang: "en".to_string(),
            target_lang: "zh-CN".to_string(),
        },
        VocabItem {
            source_text: "orange".to_string(),
            target_text: "橙子".to_string(),
            source_lang: "en".to_string(),
            target_lang: "zh-CN".to_string(),
        },
    ];

    let report = export_to_anki(&config, &items).expect("export should succeed");
    assert_eq!(report.total, 2);
    assert_eq!(report.success, 2);
    assert_eq!(report.skipped, 0);
    assert_eq!(report.failed, 0);
    assert!(report.message.contains("成功导出 2 条"));
}

#[test]
fn test_eudic_401_unauthorized() {
    let server = MockServer::new(|_method, headers, _body| {
        let auth_hdr = headers
            .iter()
            .find(|(k, _)| k == "authorization")
            .map(|(_, v)| v.as_str());
        if auth_hdr != Some("valid_secret_token") {
            (401, json!({ "message": "unauthorized" }).to_string())
        } else {
            (200, json!({ "message": "success" }).to_string())
        }
    });

    let config = EudicExportConfig {
        endpoint: server.endpoint.clone(),
        token: "wrong_token".to_string(),
        book_id: "0".to_string(),
    };
    let items = vec![VocabItem {
        source_text: "persist".to_string(),
        target_text: "坚持".to_string(),
        source_lang: "en".to_string(),
        target_lang: "zh-CN".to_string(),
    }];

    let err = export_to_eudic(&config, &items).expect_err("should fail with 401");
    assert_eq!(err.code, "auth_failed");
    assert!(err.message.contains("401"));
}

#[test]
fn test_eudic_export_success() {
    let server = MockServer::new(|_method, headers, body| {
        let auth_hdr = headers
            .iter()
            .find(|(k, _)| k == "authorization")
            .map(|(_, v)| v.as_str());
        if auth_hdr != Some("valid_secret_token") {
            return (401, json!({ "message": "unauthorized" }).to_string());
        }

        let val: Value = serde_json::from_str(body).unwrap();
        assert_eq!(val["id"].as_str(), Some("0"));
        assert!(val["word"].is_string());
        (200, json!({ "message": "success" }).to_string())
    });

    let config = EudicExportConfig {
        endpoint: server.endpoint.clone(),
        token: "valid_secret_token".to_string(),
        book_id: "0".to_string(),
    };
    let items = vec![
        VocabItem {
            source_text: "resilient".to_string(),
            target_text: "有韧性的".to_string(),
            source_lang: "en".to_string(),
            target_lang: "zh-CN".to_string(),
        },
        VocabItem {
            source_text: "deterministic".to_string(),
            target_text: "确定性的".to_string(),
            source_lang: "en".to_string(),
            target_lang: "zh-CN".to_string(),
        },
    ];

    let report = export_to_eudic(&config, &items).expect("eudic export should succeed");
    assert_eq!(report.total, 2);
    assert_eq!(report.success, 2);
    assert_eq!(report.failed, 0);
    assert!(report.message.contains("成功导出 2 条"));
}
