use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
#[cfg(target_os = "macos")]
use std::time::Duration;

#[cfg(target_os = "macos")]
use std::io::{BufRead, BufReader, BufWriter, Write};
#[cfg(target_os = "macos")]
use std::path::Path;
#[cfg(target_os = "macos")]
use std::process::{Child, ChildStdin, Command, Stdio};
#[cfg(target_os = "macos")]
use std::sync::{mpsc, Mutex};
#[cfg(target_os = "macos")]
use std::thread;
#[cfg(target_os = "macos")]
use std::time::Instant;

use super::helper_io::HelperOwnership;
#[cfg(target_os = "macos")]
use super::helper_io::{run_helper_reporting_pid, HelperSpec};
#[cfg(target_os = "macos")]
use super::ocr_layout::group_ocr_lines_into_paragraphs;
use super::ocr_layout::{OcrLine, OcrParagraph};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrResult {
    pub ok: bool,
    pub class: String,
    pub text: String,
    #[serde(default)]
    pub lines: Vec<OcrLine>,
    #[serde(default)]
    pub paragraphs: Vec<OcrParagraph>,
    pub char_len: usize,
    pub observation_count: u32,
    pub used_languages: Vec<String>,
    pub supported: Vec<String>,
    pub image_width: u32,
    pub image_height: u32,
    pub error: Option<String>,
    pub helper_path: String,
    pub duration_ms: u64,
}

#[cfg(target_os = "macos")]
fn helper_path() -> Result<String, String> {
    let exe = std::env::current_exe().ok();
    let in_app = exe
        .as_ref()
        .map(|p| p.to_string_lossy().contains(".app/Contents/MacOS/"))
        .unwrap_or(false);
    if in_app {
        if let Some(sibling) = exe
            .as_ref()
            .and_then(|p| p.parent().map(|d| d.join("ocr-helper")))
        {
            if sibling.exists() {
                return Ok(sibling.display().to_string());
            }
        }
        return Err("ocr-helper 未打包进 .app".into());
    }
    if let Some(p) = option_env!("OCR_HELPER") {
        if Path::new(p).exists() {
            return Ok(p.to_string());
        }
    }
    let sibling = exe
        .as_ref()
        .and_then(|p| p.parent().map(|d| d.join("ocr-helper")))
        .ok_or_else(|| "no sibling dir".to_string())?;
    if sibling.exists() {
        return Ok(sibling.display().to_string());
    }
    Err("ocr-helper 未构建".into())
}

#[cfg(target_os = "macos")]
fn run_ocr_helper(
    args: &[String],
    timeout: Duration,
    cancel: Arc<AtomicBool>,
    pid_slot: Option<Arc<HelperOwnership>>,
) -> Result<String, String> {
    let path = helper_path()?;
    let spec = HelperSpec {
        program: Path::new(&path).to_path_buf(),
        args: args.to_vec(),
        timeout,
        max_stdout: 1024 * 1024,
        max_stderr: 64 * 1024,
    };
    let out = run_helper_reporting_pid(spec, cancel, pid_slot)?;
    if out.cancelled {
        return Err("ocr-cancelled".into());
    }
    if out.timed_out {
        return Err("ocr-helper timeout".into());
    }
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&out.stderr);
    if out.truncated {
        return Err("ocr-helper output truncated".into());
    }
    if out.status != Some(0) {
        if stdout.trim().starts_with('{') {
            return Ok(stdout);
        }
        return Err(format!(
            "ocr-helper exit={:?} stderr={}",
            out.status,
            stderr.chars().take(400).collect::<String>()
        ));
    }
    Ok(stdout)
}

#[cfg(target_os = "macos")]
const RESIDENT_OCR_IDLE_MS: &str = "150000";

#[cfg(target_os = "macos")]
struct ResidentOcrWorker {
    child: Child,
    stdin: BufWriter<ChildStdin>,
    stdout_rx: mpsc::Receiver<Result<String, String>>,
    reaped: bool,
}

#[cfg(target_os = "macos")]
impl ResidentOcrWorker {
    fn spawn(helper: &str) -> Result<Self, String> {
        use std::os::unix::process::CommandExt;

        let mut command = Command::new(helper);
        command
            .args(["serve", "--idle-ms", RESIDENT_OCR_IDLE_MS])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0);
        let mut child = command
            .spawn()
            .map_err(|e| format!("spawn resident ocr-helper: {e}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "resident ocr-helper missing stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "resident ocr-helper missing stdout".to_string())?;
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => {
                        let _ = tx.send(Err("resident ocr-helper eof".into()));
                        break;
                    }
                    Ok(_) => {
                        let trimmed = line.trim().to_string();
                        if tx.send(Ok(trimmed)).is_err() {
                            break;
                        }
                    }
                    Err(err) => {
                        let _ = tx.send(Err(format!("resident ocr-helper read: {err}")));
                        break;
                    }
                }
            }
        });
        Ok(Self {
            child,
            stdin: BufWriter::new(stdin),
            stdout_rx: rx,
            reaped: false,
        })
    }

    fn is_alive(&mut self) -> bool {
        if self.reaped {
            return false;
        }
        match self.child.try_wait() {
            Ok(Some(_)) => {
                self.reaped = true;
                false
            }
            Ok(None) => true,
            Err(_) => false,
        }
    }

    fn kill_and_reap(&mut self) {
        if self.reaped {
            return;
        }
        unsafe {
            let _ = libc::killpg(self.child.id() as i32, libc::SIGKILL);
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        self.reaped = true;
    }

    fn send_line(&mut self, line: &str) -> Result<(), String> {
        self.stdin
            .write_all(line.as_bytes())
            .and_then(|_| self.stdin.write_all(b"\n"))
            .and_then(|_| self.stdin.flush())
            .map_err(|err| format!("resident ocr-helper write: {err}"))
    }
}

#[cfg(target_os = "macos")]
impl Drop for ResidentOcrWorker {
    fn drop(&mut self) {
        self.kill_and_reap();
    }
}

#[cfg(target_os = "macos")]
static RESIDENT_OCR: Mutex<Option<ResidentOcrWorker>> = Mutex::new(None);

#[cfg(target_os = "macos")]
const WARMUP_PNG_B64: &str = "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAYCAYAAABKtPtEAAAAPUlEQVR42u3WsQkAAAgDsP7/tD4gOIspdOuUqannCQAAAAAAAABgHybnCgAAAAAAAABwhAAAAAAAAAAAYxpiIbVWAfki1gAAAABJRU5ErkJggg==";

#[cfg(target_os = "macos")]
fn prewarm_cancel_flag() -> &'static Arc<AtomicBool> {
    static CANCEL: std::sync::OnceLock<Arc<AtomicBool>> = std::sync::OnceLock::new();
    CANCEL.get_or_init(|| Arc::new(AtomicBool::new(false)))
}

#[cfg(target_os = "macos")]
fn run_resident_ocr_request(
    payload: &serde_json::Value,
    timeout: Duration,
    cancel: &Arc<AtomicBool>,
    allow_spawn: bool,
) -> Result<String, String> {
    if cancel.load(Ordering::SeqCst) {
        return Err("ocr-cancelled".into());
    }
    let helper = helper_path()?;
    let encoded = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    let mut slot = loop {
        if cancel.load(Ordering::SeqCst) {
            return Err("ocr-cancelled".into());
        }
        match RESIDENT_OCR.try_lock() {
            Ok(guard) => break guard,
            Err(std::sync::TryLockError::Poisoned(poisoned)) => break poisoned.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => thread::sleep(Duration::from_millis(20)),
        }
    };

    for attempt in 0..2 {
        if cancel.load(Ordering::SeqCst) {
            return Err("ocr-cancelled".into());
        }
        let alive = slot.as_mut().map_or(false, |worker| worker.is_alive());
        if !alive {
            *slot = None;
            if !allow_spawn {
                return Err("resident-not-running".into());
            }
            *slot = Some(ResidentOcrWorker::spawn(&helper)?);
        }
        let Some(worker) = slot.as_mut() else {
            return Err("resident ocr-helper unavailable".into());
        };
        if let Err(err) = worker.send_line(&encoded) {
            worker.kill_and_reap();
            *slot = None;
            if attempt == 0 && allow_spawn {
                continue;
            }
            return Err(err);
        }
        let started = Instant::now();
        loop {
            if cancel.load(Ordering::SeqCst) {
                worker.kill_and_reap();
                *slot = None;
                return Err("ocr-cancelled".into());
            }
            if started.elapsed() > timeout {
                worker.kill_and_reap();
                *slot = None;
                return Err("ocr-helper timeout".into());
            }
            match worker.stdout_rx.recv_timeout(Duration::from_millis(20)) {
                Ok(Ok(line)) => return Ok(line),
                Ok(Err(err)) => {
                    worker.kill_and_reap();
                    *slot = None;
                    if attempt == 0 && allow_spawn {
                        break;
                    }
                    return Err(err);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    worker.kill_and_reap();
                    *slot = None;
                    if attempt == 0 && allow_spawn {
                        break;
                    }
                    return Err("resident ocr-helper disconnected".into());
                }
            }
        }
    }
    Err("resident ocr-helper failed".into())
}

#[cfg(target_os = "macos")]
fn parse_macos_ocr_json(raw: &str, helper: String, duration_ms: u64) -> Result<OcrResult, String> {
    let v: serde_json::Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let text = v
        .get("text")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let class = v
        .get("class")
        .and_then(|x| x.as_str())
        .unwrap_or("unknown")
        .to_string();
    let lines: Vec<OcrLine> = v
        .get("lines")
        .and_then(|arr| serde_json::from_value(arr.clone()).ok())
        .unwrap_or_default();
    let paragraphs = group_ocr_lines_into_paragraphs(&lines);
    Ok(OcrResult {
        ok: v.get("ok").and_then(|x| x.as_bool()).unwrap_or(false),
        class,
        lines,
        paragraphs,
        char_len: v
            .get("char_len")
            .and_then(|x| x.as_u64())
            .unwrap_or(text.chars().count() as u64) as usize,
        observation_count: v
            .get("observation_count")
            .and_then(|x| x.as_u64())
            .unwrap_or(0) as u32,
        used_languages: v
            .get("used_languages")
            .and_then(|x| x.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default(),
        supported: v
            .get("supported")
            .and_then(|x| x.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default(),
        image_width: v.get("image_width").and_then(|x| x.as_u64()).unwrap_or(0) as u32,
        image_height: v.get("image_height").and_then(|x| x.as_u64()).unwrap_or(0) as u32,
        error: v
            .get("error")
            .and_then(|x| x.as_str())
            .map(|s| s.to_string()),
        helper_path: helper,
        duration_ms,
        text,
    })
}

pub fn prewarm_ocr() {
    #[cfg(target_os = "macos")]
    {
        static PREWARM_INFLIGHT: AtomicBool = AtomicBool::new(false);
        if prewarm_cancel_flag().load(Ordering::SeqCst) {
            return;
        }
        if let Ok(mut slot) = RESIDENT_OCR.try_lock() {
            if slot.as_mut().is_some_and(|worker| worker.is_alive()) {
                return;
            }
        } else {
            return;
        }
        if PREWARM_INFLIGHT
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        thread::spawn(move || {
            let cancel = Arc::clone(prewarm_cancel_flag());
            let _ = run_resident_ocr_request(
                &serde_json::json!({
                    "op": "recognize",
                    "image_base64": WARMUP_PNG_B64,
                    "langs": ["zh-Hans", "en-US"],
                }),
                Duration::from_secs(30),
                &cancel,
                true,
            );
            PREWARM_INFLIGHT.store(false, Ordering::SeqCst);
        });
    }
}

pub fn cleanup_ocr() {
    #[cfg(target_os = "macos")]
    {
        prewarm_cancel_flag().store(true, Ordering::SeqCst);
        let mut slot = RESIDENT_OCR
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(mut worker) = slot.take() {
            worker.kill_and_reap();
        }
    }
}

pub fn list_ocr_languages() -> Result<Vec<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let cancel = Arc::new(AtomicBool::new(false));
        let raw = match run_resident_ocr_request(
            &serde_json::json!({ "op": "languages" }),
            Duration::from_secs(8),
            &cancel,
            false,
        ) {
            Ok(out) => out,
            Err(_) => run_ocr_helper(
                &["languages".to_string()],
                Duration::from_secs(8),
                cancel,
                None,
            )?,
        };
        let v: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        if v.get("ok").and_then(|x| x.as_bool()) != Some(true) {
            return Err(v
                .get("error")
                .and_then(|x| x.as_str())
                .unwrap_or("language query failed")
                .to_string());
        }
        Ok(v.get("languages")
            .and_then(|x| x.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default())
    }
    #[cfg(target_os = "windows")]
    {
        super::windows_ocr::list_ocr_languages()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Ok(Vec::new())
    }
}

#[cfg(test)]
pub fn recognize_image(path: &str, langs: &[String]) -> Result<OcrResult, String> {
    recognize_image_cancellable(path, langs, Arc::new(AtomicBool::new(false)))
}

#[cfg(test)]
pub fn recognize_image_cancellable(
    path: &str,
    langs: &[String],
    cancel: Arc<AtomicBool>,
) -> Result<OcrResult, String> {
    recognize_image_cancellable_reporting_pid(path, langs, cancel, None)
}

pub fn recognize_image_cancellable_reporting_pid(
    path: &str,
    langs: &[String],
    cancel: Arc<AtomicBool>,
    pid_slot: Option<Arc<HelperOwnership>>,
) -> Result<OcrResult, String> {
    #[cfg(target_os = "macos")]
    {
        let helper = helper_path()?;
        let started = std::time::Instant::now();
        if pid_slot.is_none() {
            let payload = serde_json::json!({
                "op": "recognize",
                "path": path,
                "langs": langs,
            });
            match run_resident_ocr_request(&payload, Duration::from_secs(90), &cancel, true) {
                Ok(raw) => {
                    return parse_macos_ocr_json(
                        &raw,
                        helper,
                        started.elapsed().as_millis() as u64,
                    );
                }
                Err(err) if err == "ocr-cancelled" => return Err(err),
                Err(_) => {}
            }
        }
        let langs_arg = langs.join(",");
        let mut args = vec!["recognize".to_string(), path.to_string()];
        if !langs_arg.is_empty() {
            args.push("--langs".into());
            args.push(langs_arg);
        }
        let raw = run_ocr_helper(&args, Duration::from_secs(90), cancel, pid_slot)?;
        parse_macos_ocr_json(&raw, helper, started.elapsed().as_millis() as u64)
    }
    #[cfg(target_os = "windows")]
    {
        super::windows_ocr::recognize_image_cancellable_reporting_pid(path, langs, cancel, pid_slot)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (path, langs, cancel, pid_slot);
        Err("当前平台不支持系统 OCR".into())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OcrFinished {
    pub session_id: u64,
    pub request_id: u64,
    #[serde(default)]
    pub run_id: u64,
    pub intent: String,
    pub ok: bool,
    pub class: String,
    pub text: String,
    pub error: Option<String>,
    #[serde(default)]
    pub source: String,
}

pub fn recognize_data_url(
    data_url: &str,
    langs: &[String],
    intent: String,
    request_id: u64,
    session_id: u64,
    run_id: u64,
    cancel: Arc<AtomicBool>,
) -> OcrFinished {
    if cancel.load(Ordering::SeqCst) {
        return OcrFinished {
            session_id,
            request_id,
            run_id,
            intent,
            ok: false,
            class: "cancelled".into(),
            text: String::new(),
            error: None,
            source: "local-native".into(),
        };
    }
    #[cfg(target_os = "windows")]
    {
        match recognize_data_url_windows(data_url, langs, cancel.clone()) {
            Ok(result) => OcrFinished {
                session_id,
                request_id,
                run_id,
                intent,
                ok: result.ok,
                class: result.class,
                text: result.text,
                error: result.error,
                source: "local-native".into(),
            },
            Err(error) => {
                let cancelled = cancel.load(Ordering::SeqCst)
                    || error == "ocr-cancelled"
                    || error.contains("ocr-cancelled");
                OcrFinished {
                    session_id,
                    request_id,
                    run_id,
                    intent,
                    ok: false,
                    class: if cancelled {
                        "cancelled".into()
                    } else {
                        "error".into()
                    },
                    text: String::new(),
                    error: Some(error),
                    source: "local-native".into(),
                }
            }
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (data_url, langs, &cancel);
        return OcrFinished {
            session_id,
            request_id,
            run_id,
            intent,
            ok: false,
            class: "unsupported".into(),
            text: String::new(),
            error: Some("当前平台尚未实现系统 OCR".into()),
            source: "local-native".into(),
        };
    }
    #[cfg(target_os = "macos")]
    {
        match recognize_data_url_macos(data_url, langs, cancel.clone()) {
            Ok(result) => OcrFinished {
                session_id,
                request_id,
                run_id,
                intent,
                ok: result.ok,
                class: result.class,
                text: result.text,
                error: result.error,
                source: "local-native".into(),
            },
            Err(error) => {
                let cancelled = cancel.load(Ordering::SeqCst)
                    || error == "ocr-cancelled"
                    || error.contains("ocr-cancelled");
                OcrFinished {
                    session_id,
                    request_id,
                    run_id,
                    intent,
                    ok: false,
                    class: if cancelled {
                        "cancelled".into()
                    } else {
                        "error".into()
                    },
                    text: String::new(),
                    error: Some(error),
                    source: "local-native".into(),
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn recognize_data_url_macos(
    data_url: &str,
    langs: &[String],
    cancel: Arc<AtomicBool>,
) -> Result<OcrResult, String> {
    let bytes = decode_png_data_url(data_url)?;
    let b64 = data_url
        .split_once("base64,")
        .map(|(_, data)| data.trim())
        .ok_or_else(|| "裁剪结果不是 PNG data URL".to_string())?;
    let helper = helper_path()?;
    let started = Instant::now();
    let payload = serde_json::json!({
        "op": "recognize",
        "image_base64": b64,
        "langs": langs,
    });
    match run_resident_ocr_request(&payload, Duration::from_secs(90), &cancel, true) {
        Ok(raw) => return parse_macos_ocr_json(&raw, helper, started.elapsed().as_millis() as u64),
        Err(err) if err == "ocr-cancelled" => return Err(err),
        Err(_) => {}
    }

    let dir = std::env::temp_dir().join("lexhalo-capture");
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let path = dir.join(format!("crop-{}.png", uuid_like()));
    std::fs::write(&path, bytes).map_err(|error| error.to_string())?;
    let result = recognize_image_cancellable_reporting_pid(
        path.to_str().ok_or("invalid crop path")?,
        langs,
        cancel,
        None,
    );
    let _ = std::fs::remove_file(&path);
    result
}

#[cfg(target_os = "windows")]
fn recognize_data_url_windows(
    data_url: &str,
    langs: &[String],
    cancel: Arc<AtomicBool>,
) -> Result<OcrResult, String> {
    super::windows_ocr::recognize_data_url_fast(data_url, langs, cancel)
}

pub fn recognize_data_url_with_layout(
    data_url: &str,
    langs: &[String],
    cancel: Arc<AtomicBool>,
) -> Result<OcrResult, String> {
    if cancel.load(Ordering::SeqCst) {
        return Err("ocr-cancelled".into());
    }
    #[cfg(target_os = "macos")]
    {
        recognize_data_url_macos(data_url, langs, cancel)
    }
    #[cfg(target_os = "windows")]
    {
        recognize_data_url_windows(data_url, langs, cancel)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (data_url, langs, cancel);
        Err("当前平台尚未实现系统 OCR".into())
    }
}

pub(crate) fn decode_png_data_url(data_url: &str) -> Result<Vec<u8>, String> {
    let payload = data_url
        .split_once("base64,")
        .map(|(_, data)| data)
        .ok_or_else(|| "裁剪结果不是 PNG data URL".to_string())?;
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(payload.trim())
        .map_err(|error| format!("无法解码裁剪图: {error}"))
}

#[cfg(target_os = "macos")]
fn uuid_like() -> String {
    format!(
        "{:x}-{:x}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
        std::process::id()
    )
}

#[cfg(all(test, target_os = "macos"))]
mod macos_tests {
    use super::*;
    use std::env;
    use std::path::{Path, PathBuf};

    fn helper() -> PathBuf {
        helper_path().map(PathBuf::from).expect("ocr-helper built")
    }

    fn render(path: &Path, text: &str) {
        let out = std::process::Command::new(helper())
            .args(["render", path.to_str().unwrap(), text])
            .output()
            .expect("render");
        assert!(
            out.status.success(),
            "render failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    #[test]
    fn vision_language_query_is_runtime_not_hardcoded() {
        let langs = list_ocr_languages().expect("languages");
        assert!(
            !langs.is_empty(),
            "Vision supportedRecognitionLanguages returned empty"
        );
        let joined = langs.join(",");
        assert!(
            joined.contains("en") || joined.contains("zh"),
            "expected en or zh in runtime list, got {langs:?}"
        );
    }

    #[test]
    fn recognize_prepared_zh_en_mixed_and_blank() {
        let dir = env::temp_dir().join(format!("lexhalo-ocr-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let cases = [
            ("en.png", "Hello LexHalo probe", vec!["en-US".to_string()]),
            ("zh.png", "汉字探针测试", vec!["zh-Hans".to_string()]),
            (
                "mixed.png",
                "Hello 汉字 123",
                vec!["zh-Hans".to_string(), "en-US".to_string()],
            ),
        ];
        for (name, text, langs) in cases {
            let path = dir.join(name);
            render(&path, text);
            let result = recognize_image(path.to_str().unwrap(), &langs).expect("recognize");
            assert_eq!(result.class, "ok", "class for {name}: {:?}", result.error);
            assert!(result.char_len > 0, "{name} empty OCR");
            assert!(
                !result.supported.is_empty(),
                "{name} missing runtime supported list"
            );
        }
        let blank = dir.join("blank.png");
        render(&blank, " ");
        let blank_result = recognize_image(blank.to_str().unwrap(), &[]).expect("blank");
        assert!(
            blank_result.class == "no_text" || blank_result.char_len == 0,
            "blank class={} len={}",
            blank_result.class,
            blank_result.char_len
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_png_data_url_valid_and_invalid() {
        let valid_data_url = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        let bytes = decode_png_data_url(valid_data_url).expect("decode valid png data url");
        assert!(!bytes.is_empty());
        assert_eq!(&bytes[0..4], &[0x89, 0x50, 0x4E, 0x47]);

        let err1 = decode_png_data_url("not_a_data_url").unwrap_err();
        assert!(err1.contains("不是 PNG data URL"));

        let err2 = decode_png_data_url("data:image/png;base64,!!!invalid!!!").unwrap_err();
        assert!(err2.contains("无法解码"));
    }

    #[test]
    fn recognize_data_url_cancellation_honored() {
        let cancel = Arc::new(AtomicBool::new(true));
        let finished = recognize_data_url(
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
            &[],
            "test_cancel".to_string(),
            101,
            202,
            303,
            cancel,
        );
        assert!(!finished.ok);
        assert_eq!(finished.class, "cancelled");
        assert_eq!(finished.session_id, 202);
        assert_eq!(finished.request_id, 101);
        assert_eq!(finished.run_id, 303);
        assert_eq!(finished.intent, "test_cancel");
    }
}
