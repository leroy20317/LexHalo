//! Controlled local HTTP tests for Azure Speech Cloud TTS.
//! Verifies SSML construction, Key headers, output format, fake MP3 handling,
//! secret redaction in errors, and 401 authentication failure.

use lexhalo_core::cloud_tts::{
    azure_tts_endpoint, azure_voices_endpoint, build_ssml, list_azure_voices, synthesize_speech,
    xml_escape, CloudTtsConfig,
};
use lexhalo_core::reading::{execute_speak_text, speech_manager, SpeakTextRequest};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

struct MockRecordedRequest {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

struct MockServer {
    pub endpoint: String,
    pub recorded: Arc<std::sync::Mutex<Vec<MockRecordedRequest>>>,
    shutdown: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl MockServer {
    pub fn new<F>(responder: F) -> Self
    where
        F: Fn(&str, &str, &[(String, String)], &str) -> (u16, Vec<(String, String)>, Vec<u8>)
            + Send
            + Sync
            + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind local port");
        let port = listener.local_addr().expect("local addr").port();
        let endpoint = format!("http://127.0.0.1:{port}");
        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_clone = Arc::clone(&shutdown);
        let recorded = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded_clone = Arc::clone(&recorded);

        listener.set_nonblocking(true).expect("set nonblocking");

        let responder = Arc::new(responder);

        let handle = thread::spawn(move || {
            while !shutdown_clone.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let responder = Arc::clone(&responder);
                        let recorded = Arc::clone(&recorded_clone);
                        stream.set_nonblocking(false).ok();
                        stream
                            .set_read_timeout(Some(Duration::from_millis(1500)))
                            .ok();

                        let mut buffer = Vec::new();
                        let mut chunk = [0u8; 4096];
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

                        if let Some(end) = header_end {
                            let head = String::from_utf8_lossy(&buffer[..end - 4]);
                            let mut lines = head.lines();
                            let first_line = lines.next().unwrap_or("");
                            let mut parts = first_line.split_whitespace();
                            let method = parts.next().unwrap_or("").to_string();
                            let path = parts.next().unwrap_or("").to_string();

                            let mut headers = Vec::new();
                            for line in lines {
                                if let Some((k, v)) = line.split_once(':') {
                                    headers.push((k.trim().to_lowercase(), v.trim().to_string()));
                                }
                            }

                            let body_bytes = &buffer[end..end + content_len];
                            let body = String::from_utf8_lossy(body_bytes).to_string();

                            recorded.lock().unwrap().push(MockRecordedRequest {
                                method: method.clone(),
                                path: path.clone(),
                                headers: headers.clone(),
                                body: body.clone(),
                            });

                            let (status, resp_headers, resp_body) =
                                responder(&method, &path, &headers, &body);

                            let reason = match status {
                                200 => "OK",
                                401 => "Unauthorized",
                                403 => "Forbidden",
                                500 => "Internal Server Error",
                                _ => "Custom",
                            };

                            let mut resp =
                                format!("HTTP/1.1 {status} {reason}\r\nConnection: close\r\nContent-Length: {}\r\n", resp_body.len());
                            for (hk, hv) in resp_headers {
                                resp.push_str(&format!("{hk}: {hv}\r\n"));
                            }
                            resp.push_str("\r\n");

                            let _ = stream.write_all(resp.as_bytes());
                            let _ = stream.write_all(&resp_body);
                            let _ = stream.flush();
                        }
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(15));
                    }
                    Err(_) => break,
                }
            }
        });

        Self {
            endpoint,
            recorded,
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

#[tokio::test]
async fn test_azure_tts_ssml_headers_and_fake_mp3_success() {
    let fake_mp3 = vec![0xFF, 0xFB, 0x90, 0x44, 0x55, 0x66, 0x77, 0x88];
    let fake_mp3_clone = fake_mp3.clone();

    let server = MockServer::new(move |_method, path, _headers, _body| {
        if path.contains("/cognitiveservices/v1") {
            (
                200,
                vec![("Content-Type".to_string(), "audio/mpeg".to_string())],
                fake_mp3_clone.clone(),
            )
        } else {
            (404, vec![], b"Not Found".to_vec())
        }
    });

    let config = CloudTtsConfig {
        enabled: true,
        provider: "azure-speech".to_string(),
        api_key: Some("test-secret-key-999".to_string()),
        region: server.endpoint.clone(),
        voice: "zh-CN-XiaoxiaoNeural".to_string(),
    };

    let result = synthesize_speech(&config, "你好世界", None).await;
    assert!(
        result.is_ok(),
        "synthesis should succeed: {:?}",
        result.err()
    );
    let audio = result.unwrap();
    assert_eq!(audio, fake_mp3);

    // Verify recorded request
    let recorded = server.recorded.lock().unwrap();
    assert_eq!(recorded.len(), 1);
    let req = &recorded[0];
    assert_eq!(req.method, "POST");
    assert!(req.path.ends_with("/cognitiveservices/v1"));

    // Assert Key header
    let key_header = req
        .headers
        .iter()
        .find(|(k, _)| k == "ocp-apim-subscription-key")
        .map(|(_, v)| v.as_str());
    assert_eq!(key_header, Some("test-secret-key-999"));

    // Assert Content-Type header
    let ct_header = req
        .headers
        .iter()
        .find(|(k, _)| k == "content-type")
        .map(|(_, v)| v.as_str());
    assert_eq!(ct_header, Some("application/ssml+xml"));

    // Assert OutputFormat header
    let fmt_header = req
        .headers
        .iter()
        .find(|(k, _)| k == "x-microsoft-outputformat")
        .map(|(_, v)| v.as_str());
    assert_eq!(fmt_header, Some("audio-24khz-48kbit-rate-mono-mp3"));

    // Assert SSML contains original text and escaped elements
    assert!(
        req.body
            .contains(r#"<speak version="1.0" xml:lang="zh-CN"><voice name="zh-CN-XiaoxiaoNeural">你好世界</voice></speak>"#),
        "SSML must match required format, got: {}",
        req.body
    );
}

#[tokio::test]
async fn test_azure_tts_401_authentication_failure() {
    let server = MockServer::new(|_method, _path, _headers, _body| {
        (
            401,
            vec![("Content-Type".to_string(), "application/json".to_string())],
            b"{\"error\": \"Access denied due to invalid subscription key\"}".to_vec(),
        )
    });

    let config = CloudTtsConfig {
        enabled: true,
        provider: "azure-speech".to_string(),
        api_key: Some("super-secret-azure-key-123".to_string()),
        region: server.endpoint.clone(),
        voice: "zh-CN-XiaoxiaoNeural".to_string(),
    };

    let result = synthesize_speech(&config, "测试认证失败", None).await;
    assert!(result.is_err());
    let err = result.unwrap_err();
    assert!(
        err.contains("401") || err.contains("认证失败"),
        "error must indicate 401 / auth failure: {err}"
    );
    assert!(
        !err.contains("super-secret-azure-key-123"),
        "error must never leak the api key: {err}"
    );
}

#[tokio::test]
async fn test_azure_tts_no_key_leak_in_errors_when_server_echoes_key() {
    let server = MockServer::new(|_method, _path, _headers, _body| {
        (
            500,
            vec![("Content-Type".to_string(), "text/plain".to_string())],
            b"Server error with key super-secret-azure-key-123 in internal stack".to_vec(),
        )
    });

    let config = CloudTtsConfig {
        enabled: true,
        provider: "azure-speech".to_string(),
        api_key: Some("super-secret-azure-key-123".to_string()),
        region: server.endpoint.clone(),
        voice: "zh-CN-XiaoxiaoNeural".to_string(),
    };

    let result = synthesize_speech(&config, "测试密钥隐藏", None).await;
    assert!(result.is_err());
    let err = result.unwrap_err();
    assert!(
        !err.contains("super-secret-azure-key-123"),
        "error must NEVER contain secret key: {err}"
    );
    assert!(
        err.contains("[redacted]"),
        "key must be replaced by [redacted]: {err}"
    );
}

#[tokio::test]
async fn test_azure_tts_missing_key_short_error() {
    let config = CloudTtsConfig {
        enabled: true,
        provider: "azure-speech".to_string(),
        api_key: None,
        region: "eastus".to_string(),
        voice: "zh-CN-XiaoxiaoNeural".to_string(),
    };

    let result = synthesize_speech(&config, "缺少密钥", None).await;
    assert!(result.is_err());
    let err = result.unwrap_err();
    assert!(
        err.contains("缺少") && (err.contains("Key") || err.contains("密钥")),
        "must return short error for missing key: {err}"
    );
}

#[tokio::test]
async fn test_azure_tts_empty_audio_failure() {
    let server = MockServer::new(|_method, _path, _headers, _body| {
        (
            200,
            vec![("Content-Type".to_string(), "audio/mpeg".to_string())],
            vec![],
        )
    });

    let config = CloudTtsConfig {
        enabled: true,
        provider: "azure-speech".to_string(),
        api_key: Some("valid-key".to_string()),
        region: server.endpoint.clone(),
        voice: "zh-CN-XiaoxiaoNeural".to_string(),
    };

    let result = synthesize_speech(&config, "空音频测试", None).await;
    assert!(result.is_err());
    let err = result.unwrap_err();
    assert!(
        err.contains("空音频"),
        "must report empty audio error: {err}"
    );
}

#[tokio::test]
async fn test_azure_voices_list_parsing() {
    let mock_json = r#"[
        {
            "Name": "Microsoft Server Speech Text to Speech Voice (zh-CN, XiaoxiaoNeural)",
            "DisplayName": "Xiaoxiao",
            "LocalName": "晓晓",
            "ShortName": "zh-CN-XiaoxiaoNeural",
            "Gender": "Female",
            "Locale": "zh-CN"
        },
        {
            "Name": "Microsoft Server Speech Text to Speech Voice (en-US, JennyNeural)",
            "DisplayName": "Jenny",
            "LocalName": "Jenny",
            "ShortName": "en-US-JennyNeural",
            "Gender": "Female",
            "Locale": "en-US"
        }
    ]"#;

    let server = MockServer::new(move |_method, path, _headers, _body| {
        if path.contains("/cognitiveservices/voices/list") {
            (
                200,
                vec![("Content-Type".to_string(), "application/json".to_string())],
                mock_json.as_bytes().to_vec(),
            )
        } else {
            (404, vec![], b"Not Found".to_vec())
        }
    });

    let config = CloudTtsConfig {
        enabled: true,
        provider: "azure-speech".to_string(),
        api_key: Some("test-voice-key".to_string()),
        region: server.endpoint.clone(),
        voice: "".to_string(),
    };

    let voices = list_azure_voices(&config, None).await.expect("list voices");
    assert_eq!(voices.len(), 2);
    assert_eq!(voices[0].id, "zh-CN-XiaoxiaoNeural");
    assert_eq!(voices[0].language, "zh-CN");
    assert!(voices[0].name.contains("晓晓"));
    assert_eq!(voices[1].id, "en-US-JennyNeural");
    assert_eq!(voices[1].language, "en-US");
}

#[test]
fn test_ssml_xml_escape_and_endpoint_resolution() {
    let escaped = xml_escape(r#"A & B < C > "quoted" 'apos'"#);
    assert_eq!(
        escaped,
        "A &amp; B &lt; C &gt; &quot;quoted&quot; &apos;apos&apos;"
    );

    let ssml = build_ssml("Tom & Jerry", "en-US-JennyNeural");
    assert_eq!(
        ssml,
        r#"<speak version="1.0" xml:lang="en-US"><voice name="en-US-JennyNeural">Tom &amp; Jerry</voice></speak>"#
    );

    let ep = azure_tts_endpoint("eastus").unwrap();
    assert_eq!(
        ep,
        "https://eastus.tts.speech.microsoft.com/cognitiveservices/v1"
    );

    let v_ep = azure_voices_endpoint("westus2").unwrap();
    assert_eq!(
        v_ep,
        "https://westus2.tts.speech.microsoft.com/cognitiveservices/voices/list"
    );
}

#[tokio::test]
async fn test_cloud_speech_stop_and_status() {
    let manager = speech_manager();

    // Use mock spawner that simulates a controllable child process
    manager.set_mock_cloud_player(|_bytes, _playback_id, _rate| {
        Command::new("cat")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())
    });

    let resp = manager
        .speak_audio_bytes(b"fake-mp3-bytes", 1.0)
        .expect("start mock audio playback");
    assert!(!resp.playback_id.is_empty());

    let status = manager.status().expect("query status");
    assert!(status.speaking);
    assert_eq!(status.playback_id, Some(resp.playback_id.clone()));

    // Stop active speech
    manager
        .stop(Some(&resp.playback_id))
        .expect("stop playback");

    let status_after = manager.status().expect("query status after stop");
    assert!(!status_after.speaking);
    assert_eq!(status_after.playback_id, None);

    manager.clear_mock_spawner();
}

#[tokio::test]
async fn test_execute_speak_text_routing() {
    let manager = speech_manager();

    manager.set_mock_spawner(|_text, _voice| {
        Command::new("cat")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())
    });

    // 1. When cloud is None, routes to system TTS
    let req = SpeakTextRequest {
        text: "System Voice Test".to_string(),
        voice_id: None,
        rate: Some(1.0),
    };
    let res = execute_speak_text(req, None, None).await;
    assert!(res.is_ok());
    manager.stop(None).ok();

    // 2. When cloud is enabled=false, routes to system TTS
    let disabled_cloud = CloudTtsConfig {
        enabled: false,
        ..Default::default()
    };
    let req2 = SpeakTextRequest {
        text: "Disabled Cloud Test".to_string(),
        voice_id: None,
        rate: Some(1.0),
    };
    let res2 = execute_speak_text(req2, Some(&disabled_cloud), None).await;
    assert!(res2.is_ok());
    manager.stop(None).ok();

    // 3. When cloud is enabled=true without key, fails with short key error
    let cloud_no_key = CloudTtsConfig {
        enabled: true,
        api_key: None,
        region: "eastus".to_string(),
        voice: "zh-CN-XiaoxiaoNeural".to_string(),
        ..Default::default()
    };
    let req3 = SpeakTextRequest {
        text: "Cloud Missing Key Test".to_string(),
        voice_id: None,
        rate: Some(1.0),
    };
    let res3 = execute_speak_text(req3, Some(&cloud_no_key), None).await;
    assert!(res3.is_err());
    let err3 = res3.unwrap_err();
    assert!(err3.contains("缺少") && err3.contains("Key"));

    manager.clear_mock_spawner();
}
