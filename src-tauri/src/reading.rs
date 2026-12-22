//! Reading service: text-to-speech, local language detection, dictionary lookup, and safe link opening.
//! Implements EXP-02 Work Package B reading contract.
//!
//! Official interface references:
//! - Apple AVSpeechSynthesizer: https://developer.apple.com/documentation/avfaudio/avspeechsynthesizer
//! - Apple NaturalLanguage (NLLanguageRecognizer): https://developer.apple.com/documentation/naturallanguage/nllanguagerecognizer
//! - Microsoft System.Speech.Synthesis: https://learn.microsoft.com/en-us/dotnet/api/system.speech.synthesis.speechsynthesizer
//! - Free Dictionary API: https://dictionaryapi.dev/ (GET https://api.dictionaryapi.dev/api/v2/entries/en/<word>)

#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(feature = "desktop")]
use crate::net::{
    classify_reqwest, custom_proxy_endpoint, detect_system_proxy, parse_proxy_url, NetworkSnapshot,
};

#[path = "cloud_tts.rs"]
pub mod cloud_tts;

// ---------------------------------------------------------------------------
// DTOs & Contracts
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpeechVoice {
    pub id: String,
    pub name: String,
    pub language: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeakTextRequest {
    pub text: String,
    #[serde(default)]
    pub voice_id: Option<String>,
    #[serde(default)]
    pub rate: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpeakTextResponse {
    pub playback_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpeechStatusResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playback_id: Option<String>,
    pub speaking: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DetectLanguageResponse {
    pub language: Option<String>,
    pub confidence: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LookupDictionaryRequest {
    pub word: String,
    pub allow_online: bool,
    #[serde(default)]
    pub network: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryDefinition {
    pub definition: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub example: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryMeaning {
    pub part_of_speech: String,
    pub definitions: Vec<DictionaryDefinition>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryLicense {
    pub name: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryEntry {
    pub word: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phonetic: Option<String>,
    pub meanings: Vec<DictionaryMeaning>,
    #[serde(default)]
    pub source_urls: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub license: Option<DictionaryLicense>,
    pub source: String,
}

// ---------------------------------------------------------------------------
// Speech Rate & Boundaries
// ---------------------------------------------------------------------------

pub const SPEECH_RATE_MIN: f64 = 0.5;
pub const SPEECH_RATE_MAX: f64 = 2.0;
pub const SPEECH_RATE_DEFAULT: f64 = 1.0;

/// Validates that speech rate is finite and within [0.5, 2.0].
/// Defaults to 1.0 if not specified.
pub fn validate_speech_rate(rate: Option<f64>) -> Result<f64, String> {
    match rate {
        Some(r) => {
            if !r.is_finite() || !(SPEECH_RATE_MIN..=SPEECH_RATE_MAX).contains(&r) {
                return Err(format!(
                    "语速必须在 {SPEECH_RATE_MIN:.1} 到 {SPEECH_RATE_MAX:.1} 之间（当前值：{r}）"
                ));
            }
            Ok(r)
        }
        None => Ok(SPEECH_RATE_DEFAULT),
    }
}

/// Baseline speaking rate for macOS `say` command in words per minute (WPM).
pub const MACOS_SAY_BASELINE_WPM: u32 = 175;

/// Maps abstract rate (0.5..=2.0) to macOS `say` words per minute.
pub fn calculate_macos_say_rate(rate: f64) -> u32 {
    let wpm = (MACOS_SAY_BASELINE_WPM as f64 * rate).round();
    (wpm as u32).max(1)
}

/// Constructs command-line arguments for macOS `say` command.
pub fn build_macos_say_args(voice_id: Option<&str>, rate: f64) -> Vec<String> {
    let mut args = Vec::new();
    if let Some(voice) = voice_id {
        let clean = voice.trim();
        if !clean.is_empty() {
            args.push("-v".to_string());
            args.push(clean.to_string());
        }
    }
    let wpm = calculate_macos_say_rate(rate);
    args.push("-r".to_string());
    args.push(wpm.to_string());
    args
}

/// Baseline speaking rate for Windows System.Speech.Synthesis (-10 to +10, 0 is normal).
pub const WINDOWS_SPEECH_BASELINE_RATE: i32 = 0;

/// Maps abstract rate (0.5..=2.0) to Windows System.Speech.Rate (-10..=10).
/// Rate 1.0 maps to baseline 0. Rate 0.5 maps to -10. Rate 2.0 maps to +10.
pub fn calculate_windows_speech_rate(rate: f64) -> i32 {
    let win_rate = if rate < 1.0 {
        (rate - 1.0) * 20.0
    } else {
        (rate - 1.0) * 10.0
    };
    (win_rate.round() as i32).clamp(-10, 10)
}

/// Constructs PowerShell script for Windows System.Speech.Synthesis.
pub fn build_windows_speech_script(voice_id: Option<&str>, rate: f64) -> String {
    let win_rate = calculate_windows_speech_rate(rate);
    let rate_stmt = format!("$s.Rate = {win_rate}; ");
    if let Some(voice) = voice_id {
        let clean = voice.trim();
        if !clean.is_empty() {
            let escaped = clean.replace('\'', "''");
            return format!(
                r#"[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SelectVoice('{escaped}'); {rate_stmt}$t = [Console]::In.ReadToEnd(); if ($t) {{ $s.Speak($t) }}"#
            );
        }
    }
    format!(
        r#"[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; {rate_stmt}$t = [Console]::In.ReadToEnd(); if ($t) {{ $s.Speak($t) }}"#
    )
}

/// Constructs PowerShell arguments for Windows System.Speech.Synthesis.
pub fn build_windows_speech_args(voice_id: Option<&str>, rate: f64) -> Vec<String> {
    let script = build_windows_speech_script(voice_id, rate);
    vec![
        "-NoProfile".to_string(),
        "-NonInteractive".to_string(),
        "-ExecutionPolicy".to_string(),
        "Bypass".to_string(),
        "-Command".to_string(),
        script,
    ]
}

// ---------------------------------------------------------------------------
// Speech Management
// ---------------------------------------------------------------------------

struct ActivePlayback {
    id: String,
    child: Child,
    temp_file: Option<std::path::PathBuf>,
}

struct SpeechInner {
    active: Option<ActivePlayback>,
}

impl Drop for SpeechInner {
    fn drop(&mut self) {
        if let Some(mut active) = self.active.take() {
            let _ = active.child.kill();
            let _ = active.child.wait();
            if let Some(path) = &active.temp_file {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

impl SpeechInner {
    fn poll_active(&mut self) -> Option<&ActivePlayback> {
        if let Some(active) = &mut self.active {
            match active.child.try_wait() {
                Ok(Some(_)) => {
                    if let Some(path) = &active.temp_file {
                        let _ = std::fs::remove_file(path);
                    }
                    self.active = None;
                }
                Ok(None) => {}
                Err(_) => {
                    if let Some(path) = &active.temp_file {
                        let _ = std::fs::remove_file(path);
                    }
                    self.active = None;
                }
            }
        }
        self.active.as_ref()
    }
}

pub struct SpeechManager {
    inner: Mutex<SpeechInner>,
    counter: AtomicU64,
    mock_spawner:
        Mutex<Option<Box<dyn Fn(&str, Option<&str>) -> Result<Child, String> + Send + Sync>>>,
    mock_spawner_with_rate:
        Mutex<Option<Box<dyn Fn(&str, Option<&str>, f64) -> Result<Child, String> + Send + Sync>>>,
    mock_cloud_player:
        Mutex<Option<Box<dyn Fn(&[u8], &str, f64) -> Result<Child, String> + Send + Sync>>>,
}

static SPEECH_MANAGER: OnceLock<SpeechManager> = OnceLock::new();

pub fn speech_manager() -> &'static SpeechManager {
    SPEECH_MANAGER.get_or_init(SpeechManager::new)
}

pub fn cleanup_speech() {
    if let Some(mgr) = SPEECH_MANAGER.get() {
        mgr.kill_active();
    }
}

impl SpeechManager {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(SpeechInner { active: None }),
            counter: AtomicU64::new(1),
            mock_spawner: Mutex::new(None),
            mock_spawner_with_rate: Mutex::new(None),
            mock_cloud_player: Mutex::new(None),
        }
    }

    pub fn set_mock_spawner<F>(&self, spawner: F)
    where
        F: Fn(&str, Option<&str>) -> Result<Child, String> + Send + Sync + 'static,
    {
        let mut guard = self.mock_spawner.lock().unwrap();
        *guard = Some(Box::new(spawner));
    }

    pub fn set_mock_spawner_with_rate<F>(&self, spawner: F)
    where
        F: Fn(&str, Option<&str>, f64) -> Result<Child, String> + Send + Sync + 'static,
    {
        let mut guard = self.mock_spawner_with_rate.lock().unwrap();
        *guard = Some(Box::new(spawner));
    }

    pub fn set_mock_cloud_player<F>(&self, player: F)
    where
        F: Fn(&[u8], &str, f64) -> Result<Child, String> + Send + Sync + 'static,
    {
        let mut guard = self.mock_cloud_player.lock().unwrap();
        *guard = Some(Box::new(player));
    }

    pub fn clear_mock_spawner(&self) {
        let mut guard = self.mock_spawner.lock().unwrap();
        *guard = None;
        let mut guard_rate = self.mock_spawner_with_rate.lock().unwrap();
        *guard_rate = None;
        let mut guard_cloud = self.mock_cloud_player.lock().unwrap();
        *guard_cloud = None;
    }

    pub fn list_voices(&self) -> Result<Vec<SpeechVoice>, String> {
        #[cfg(target_os = "macos")]
        {
            list_macos_voices()
        }
        #[cfg(target_os = "windows")]
        {
            list_windows_voices()
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            Ok(Vec::new())
        }
    }

    pub fn speak(&self, request: SpeakTextRequest) -> Result<SpeakTextResponse, String> {
        let trimmed = request.text.trim();
        if trimmed.is_empty() {
            return Err("朗读文本不能为空".to_string());
        }
        if trimmed.chars().count() > 10_000 {
            return Err("朗读文本超过最大长度限制（10000字符）".to_string());
        }

        // Validate rate strictly before stopping any existing playback
        let rate = validate_speech_rate(request.rate)?;

        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let seq = self.counter.fetch_add(1, Ordering::SeqCst);
        let playback_id = format!("spk-{now_ms}-{seq}");

        // 1. Acquire serial control lock first
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "获取语音管理器锁失败".to_string())?;

        // 2. Kill and wait previous child process before spawning new one
        if let Some(mut old) = inner.active.take() {
            let _ = old.child.kill();
            let _ = old.child.wait();
            if let Some(path) = &old.temp_file {
                let _ = std::fs::remove_file(path);
            }
        }

        // 3. Spawn child under the lock (or via mock spawner)
        let child_res = {
            let guard_rate = self.mock_spawner_with_rate.lock().unwrap();
            if let Some(spawner) = guard_rate.as_ref() {
                spawner(trimmed, request.voice_id.as_deref(), rate)
            } else {
                drop(guard_rate);
                let guard = self.mock_spawner.lock().unwrap();
                if let Some(spawner) = guard.as_ref() {
                    spawner(trimmed, request.voice_id.as_deref())
                } else {
                    spawn_platform_speak(trimmed, request.voice_id.as_deref(), rate)
                }
            }
        };

        let child = match child_res {
            Ok(child) => child,
            Err(e) => {
                return Err(e);
            }
        };

        inner.active = Some(ActivePlayback {
            id: playback_id.clone(),
            child,
            temp_file: None,
        });

        Ok(SpeakTextResponse { playback_id })
    }

    pub fn speak_audio_bytes(&self, bytes: &[u8], rate: f64) -> Result<SpeakTextResponse, String> {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let seq = self.counter.fetch_add(1, Ordering::SeqCst);
        let playback_id = format!("spk-{now_ms}-{seq}");

        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "获取语音管理器锁失败".to_string())?;

        if let Some(mut old) = inner.active.take() {
            let _ = old.child.kill();
            let _ = old.child.wait();
            if let Some(path) = &old.temp_file {
                let _ = std::fs::remove_file(path);
            }
        }

        let (child, temp_path) = {
            let guard = self.mock_cloud_player.lock().unwrap();
            if let Some(mock) = guard.as_ref() {
                let child = mock(bytes, &playback_id, rate)?;
                (child, None)
            } else {
                drop(guard);
                spawn_audio_playback(bytes, &playback_id, rate)?
            }
        };

        inner.active = Some(ActivePlayback {
            id: playback_id.clone(),
            child,
            temp_file: temp_path,
        });

        Ok(SpeakTextResponse { playback_id })
    }

    pub fn stop(&self, playback_id: Option<&str>) -> Result<(), String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "获取语音管理器锁失败".to_string())?;

        if let Some(target_id) = playback_id {
            let matches = inner
                .active
                .as_ref()
                .map(|p| p.id == target_id)
                .unwrap_or(false);
            if matches {
                if let Some(mut active) = inner.active.take() {
                    let _ = active.child.kill();
                    let _ = active.child.wait();
                    if let Some(path) = &active.temp_file {
                        let _ = std::fs::remove_file(path);
                    }
                }
            }
        } else if let Some(mut active) = inner.active.take() {
            let _ = active.child.kill();
            let _ = active.child.wait();
            if let Some(path) = &active.temp_file {
                let _ = std::fs::remove_file(path);
            }
        }

        Ok(())
    }

    pub fn status(&self) -> Result<SpeechStatusResponse, String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "获取语音管理器锁失败".to_string())?;

        if let Some(active) = inner.poll_active() {
            Ok(SpeechStatusResponse {
                playback_id: Some(active.id.clone()),
                speaking: true,
            })
        } else {
            Ok(SpeechStatusResponse {
                playback_id: None,
                speaking: false,
            })
        }
    }

    pub fn kill_active(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            if let Some(mut active) = inner.active.take() {
                let _ = active.child.kill();
                let _ = active.child.wait();
                if let Some(path) = &active.temp_file {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Platform Speech Drivers
// ---------------------------------------------------------------------------

pub fn parse_macos_say_voices(raw: &str) -> Vec<SpeechVoice> {
    let mut voices = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let left = match trimmed.split_once('#') {
            Some((before, _)) => before.trim(),
            None => trimmed,
        };
        if let Some(idx) = left.rfind(|c: char| c.is_whitespace()) {
            let name = left[..idx].trim().to_string();
            let language = left[idx..].trim().to_string();
            if !name.is_empty() && !language.is_empty() {
                voices.push(SpeechVoice {
                    id: name.clone(),
                    name,
                    language,
                });
            }
        }
    }
    voices
}

pub fn parse_windows_voices_json(raw: &str) -> Vec<SpeechVoice> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if let Ok(entries) = serde_json::from_str::<Vec<SpeechVoice>>(trimmed) {
        return entries;
    }
    if let Ok(single) = serde_json::from_str::<SpeechVoice>(trimmed) {
        return vec![single];
    }
    Vec::new()
}

#[cfg(target_os = "macos")]
fn list_macos_voices() -> Result<Vec<SpeechVoice>, String> {
    if let Ok(output) = Command::new("/usr/bin/say").arg("-v").arg("?").output() {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout);
            let parsed = parse_macos_say_voices(&text);
            if !parsed.is_empty() {
                return Ok(parsed);
            }
        }
    }
    if let Some(helper_path) = find_reading_helper() {
        if let Ok(output) = Command::new(helper_path).arg("list-voices").output() {
            if output.status.success() {
                if let Ok(voices) = serde_json::from_slice::<Vec<SpeechVoice>>(&output.stdout) {
                    return Ok(voices);
                }
            }
        }
    }
    Ok(Vec::new())
}

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(target_os = "windows")]
fn windows_powershell_command() -> Command {
    use std::os::windows::process::CommandExt;

    let mut cmd = Command::new("powershell");
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

#[cfg(target_os = "windows")]
fn list_windows_voices() -> Result<Vec<SpeechVoice>, String> {
    let script = r#"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $v = $s.GetInstalledVoices() | ForEach-Object { [PSCustomObject]@{ id = $_.VoiceInfo.Name; name = $_.VoiceInfo.Name; language = $_.VoiceInfo.Culture.Name } }; if ($v) { $v | ConvertTo-Json -Compress } else { '[]' }"#;
    let output = windows_powershell_command()
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ])
        .output()
        .map_err(|e| format!("查询 Windows 语音列表失败: {e}"))?;
    if !output.status.success() {
        return Err(format!("PowerShell 退出代码 {:?}", output.status.code()));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    Ok(parse_windows_voices_json(&text))
}

#[cfg(target_os = "macos")]
fn spawn_platform_speak(text: &str, voice_id: Option<&str>, rate: f64) -> Result<Child, String> {
    let mut cmd = Command::new("/usr/bin/say");
    let args = build_macos_say_args(voice_id, rate);
    cmd.args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 macOS 语音进程失败: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write;
        if let Err(e) = stdin.write_all(text.as_bytes()) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("写入语音文本失败: {e}"));
        }
    }
    Ok(child)
}

#[cfg(target_os = "windows")]
fn spawn_platform_speak(text: &str, voice_id: Option<&str>, rate: f64) -> Result<Child, String> {
    let mut cmd = windows_powershell_command();
    let args = build_windows_speech_args(voice_id, rate);
    cmd.args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 Windows 语音进程失败: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write;
        if let Err(e) = stdin.write_all(text.as_bytes()) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("写入语音文本失败: {e}"));
        }
    }
    Ok(child)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn spawn_platform_speak(_text: &str, _voice_id: Option<&str>, _rate: f64) -> Result<Child, String> {
    Err("当前平台不支持系统语音合成".to_string())
}

#[cfg(target_os = "macos")]
fn spawn_audio_playback(
    bytes: &[u8],
    playback_id: &str,
    rate: f64,
) -> Result<(Child, Option<std::path::PathBuf>), String> {
    let temp_path = std::env::temp_dir().join(format!("lexhalo-cloud-{playback_id}.mp3"));
    std::fs::write(&temp_path, bytes).map_err(|e| format!("写入临时音频文件失败: {e}"))?;
    let mut cmd = Command::new("/usr/bin/afplay");
    if (rate - 1.0).abs() > 0.01 {
        cmd.arg("-r").arg(format!("{rate:.2}"));
    }
    cmd.arg(&temp_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let child = cmd
        .spawn()
        .map_err(|e| format!("启动 afplay 播放失败: {e}"))?;
    Ok((child, Some(temp_path)))
}

#[cfg(target_os = "windows")]
fn spawn_audio_playback(
    bytes: &[u8],
    playback_id: &str,
    _rate: f64,
) -> Result<(Child, Option<std::path::PathBuf>), String> {
    let temp_path = std::env::temp_dir().join(format!("lexhalo-cloud-{playback_id}.mp3"));
    std::fs::write(&temp_path, bytes).map_err(|e| format!("写入临时音频文件失败: {e}"))?;
    let path_str = temp_path.to_string_lossy().replace('\'', "''");
    let script = format!(
        r#"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Add-Type -AssemblyName presentationCore; $p = New-Object System.Windows.Media.MediaPlayer; $p.Open('{path_str}'); $p.Play(); Start-Sleep -Milliseconds 300; while ($p.NaturalDuration.HasTimeSpan -and $p.Position -lt $p.NaturalDuration.TimeSpan) {{ Start-Sleep -Milliseconds 100 }}"#
    );
    let mut cmd = windows_powershell_command();
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        &script,
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::piped());
    let child = cmd
        .spawn()
        .map_err(|e| format!("启动 Windows 媒体播放失败: {e}"))?;
    Ok((child, Some(temp_path)))
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn spawn_audio_playback(
    bytes: &[u8],
    playback_id: &str,
    _rate: f64,
) -> Result<(Child, Option<std::path::PathBuf>), String> {
    let temp_path = std::env::temp_dir().join(format!("lexhalo-cloud-{playback_id}.mp3"));
    std::fs::write(&temp_path, bytes).map_err(|e| format!("写入临时音频文件失败: {e}"))?;
    let mut cmd = Command::new("ffplay");
    cmd.args(["-nodisp", "-autoexit", temp_path.to_str().unwrap()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let child = cmd.spawn().map_err(|e| format!("启动媒体播放失败: {e}"))?;
    Ok((child, Some(temp_path)))
}

// ---------------------------------------------------------------------------
// Language Detection
// ---------------------------------------------------------------------------

pub fn find_reading_helper() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok();
    let in_app = exe
        .as_ref()
        .map(|p| p.to_string_lossy().contains(".app/Contents/MacOS/"))
        .unwrap_or(false);

    // 1. Production macOS App bundle: strictly search within the trusted App directory
    if in_app {
        if let Some(sibling) = exe
            .as_ref()
            .and_then(|p| p.parent().map(|d| d.join("reading-helper")))
        {
            if sibling.is_file() {
                return Some(sibling);
            }
        }
        return None;
    }

    // 2. Compile-time configured helper path (from build.rs)
    if let Some(p) = option_env!("READING_HELPER") {
        let path = std::path::Path::new(p);
        if path.is_file() {
            return Some(path.to_path_buf());
        }
    }

    // 3. Sibling directory of current executable (development build)
    if let Some(sibling) = exe.and_then(|p| p.parent().map(|d| d.join("reading-helper"))) {
        if sibling.is_file() {
            return Some(sibling);
        }
    }

    // 4. Test environment override ONLY under test
    #[cfg(test)]
    if let Ok(path) = std::env::var("READING_HELPER") {
        let p = std::path::PathBuf::from(path);
        if p.is_file() {
            return Some(p);
        }
    }

    None
}

pub fn detect_language_internal(text: &str) -> DetectLanguageResponse {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return DetectLanguageResponse {
            language: None,
            confidence: 0.0,
        };
    }
    detect_language_local(trimmed)
}

fn map_whatlang_code(lang: whatlang::Lang) -> Option<&'static str> {
    use whatlang::Lang;
    match lang {
        Lang::Cmn => Some("zh-Hans"),
        Lang::Eng => Some("en"),
        Lang::Jpn => Some("ja"),
        Lang::Kor => Some("ko"),
        Lang::Fra => Some("fr"),
        Lang::Deu => Some("de"),
        Lang::Spa => Some("es"),
        Lang::Por => Some("pt"),
        Lang::Ita => Some("it"),
        Lang::Rus => Some("ru"),
        Lang::Ara => Some("ar"),
        Lang::Heb => Some("he"),
        Lang::Ell => Some("el"),
        Lang::Tha => Some("th"),
        Lang::Vie => Some("vi"),
        Lang::Tur => Some("tr"),
        Lang::Hin => Some("hi"),
        Lang::Nld => Some("nl"),
        Lang::Pol => Some("pl"),
        Lang::Swe => Some("sv"),
        Lang::Ukr => Some("uk"),
        Lang::Ind => Some("id"),
        Lang::Ces => Some("cs"),
        Lang::Ron => Some("ro"),
        Lang::Hun => Some("hu"),
        Lang::Fin => Some("fi"),
        Lang::Dan => Some("da"),
        Lang::Nob => Some("no"),
        Lang::Lat | Lang::Epo => None,
        _ => None,
    }
}

pub fn detect_language_local(text: &str) -> DetectLanguageResponse {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return DetectLanguageResponse {
            language: None,
            confidence: 0.0,
        };
    }

    let sample: String = trimmed.chars().take(4000).collect();

    let mut han_count = 0usize;
    let mut kana_count = 0usize;
    let mut hangul_count = 0usize;
    let mut cyrillic_count = 0usize;
    let mut arabic_count = 0usize;
    let mut hebrew_count = 0usize;
    let mut greek_count = 0usize;
    let mut thai_count = 0usize;
    let mut latin_count = 0usize;

    for c in sample.chars() {
        match c {
            '\u{3040}'..='\u{309F}' | '\u{30A0}'..='\u{30FF}' => kana_count += 1,
            '\u{AC00}'..='\u{D7AF}' | '\u{1100}'..='\u{11FF}' => hangul_count += 1,
            '\u{4E00}'..='\u{9FFF}' => han_count += 1,
            '\u{0400}'..='\u{04FF}' => cyrillic_count += 1,
            '\u{0600}'..='\u{06FF}' => arabic_count += 1,
            '\u{0590}'..='\u{05FF}' => hebrew_count += 1,
            '\u{0370}'..='\u{03FF}' => greek_count += 1,
            '\u{0E00}'..='\u{0E7F}' => thai_count += 1,
            'a'..='z' | 'A'..='Z' | '\u{00C0}'..='\u{024F}' => latin_count += 1,
            _ => {}
        }
    }

    if kana_count > 0 {
        return DetectLanguageResponse {
            language: Some("ja".to_string()),
            confidence: 0.95,
        };
    }

    if hangul_count > 0 {
        return DetectLanguageResponse {
            language: Some("ko".to_string()),
            confidence: 0.95,
        };
    }

    if han_count > 0 && han_count.saturating_mul(3) >= latin_count {
        return DetectLanguageResponse {
            language: Some("zh-Hans".to_string()),
            confidence: 0.95,
        };
    }

    if let Some(info) = whatlang::detect(&sample) {
        if info.lang() == whatlang::Lang::Lat && info.is_reliable() {
            return DetectLanguageResponse {
                language: None,
                confidence: 0.0,
            };
        }
        if let Some(code) = map_whatlang_code(info.lang()) {
            let is_latin = info.script() == whatlang::Script::Latin;
            let conf = info.confidence().clamp(0.0, 1.0);
            if !is_latin && info.is_reliable() && conf >= 0.45 {
                return DetectLanguageResponse {
                    language: Some(code.to_string()),
                    confidence: conf,
                };
            }
            if is_latin && latin_count >= 6 && info.is_reliable() && conf >= 0.5 {
                return DetectLanguageResponse {
                    language: Some(code.to_string()),
                    confidence: conf,
                };
            }
        }
    }

    if cyrillic_count >= 2 {
        return DetectLanguageResponse {
            language: Some("ru".to_string()),
            confidence: 0.92,
        };
    }

    if arabic_count >= 2 {
        return DetectLanguageResponse {
            language: Some("ar".to_string()),
            confidence: 0.92,
        };
    }

    if hebrew_count >= 2 {
        return DetectLanguageResponse {
            language: Some("he".to_string()),
            confidence: 0.92,
        };
    }

    if greek_count >= 2 {
        return DetectLanguageResponse {
            language: Some("el".to_string()),
            confidence: 0.92,
        };
    }

    if thai_count >= 2 {
        return DetectLanguageResponse {
            language: Some("th".to_string()),
            confidence: 0.92,
        };
    }

    if latin_count > 0 {
        return detect_latin_language(&sample);
    }

    DetectLanguageResponse {
        language: None,
        confidence: 0.0,
    }
}

fn detect_latin_language(text: &str) -> DetectLanguageResponse {
    let lower = text.to_lowercase();
    let words: Vec<&str> = lower
        .split(|c: char| !c.is_alphabetic())
        .filter(|w| !w.is_empty())
        .collect();

    if words.is_empty() {
        return DetectLanguageResponse {
            language: None,
            confidence: 0.0,
        };
    }

    // Distinctive markers
    let mut en_score = 0usize;
    let mut fr_score = 0usize;
    let mut de_score = 0usize;
    let mut es_score = 0usize;

    // Check diacritics
    for c in text.chars() {
        match c {
            'ä' | 'ö' | 'ü' | 'ß' => de_score += 3,
            'é' | 'è' | 'ê' | 'ë' | 'à' | 'â' | 'ç' | 'î' | 'ï' | 'ô' | 'ù' | 'û' | 'œ' => {
                fr_score += 3
            }
            'ñ' | '¿' | '¡' => es_score += 3,
            _ => {}
        }
    }

    // Stopword scoring
    for w in &words {
        let word = *w;
        // English stopwords
        if matches!(
            word,
            "the"
                | "be"
                | "to"
                | "of"
                | "and"
                | "in"
                | "that"
                | "have"
                | "it"
                | "for"
                | "not"
                | "on"
                | "with"
                | "he"
                | "as"
                | "you"
                | "do"
                | "at"
                | "this"
                | "but"
                | "his"
                | "by"
                | "from"
                | "they"
                | "we"
                | "say"
                | "her"
                | "she"
                | "or"
                | "an"
                | "will"
                | "my"
                | "one"
                | "all"
                | "would"
                | "there"
                | "their"
                | "what"
                | "so"
                | "up"
                | "out"
                | "if"
                | "about"
                | "who"
                | "get"
                | "which"
                | "go"
                | "me"
                | "when"
                | "make"
                | "can"
                | "like"
                | "time"
                | "no"
                | "just"
                | "him"
                | "know"
                | "take"
                | "people"
                | "into"
                | "year"
                | "your"
                | "good"
                | "some"
                | "could"
                | "them"
                | "see"
                | "other"
                | "than"
                | "then"
                | "now"
                | "look"
                | "only"
                | "come"
                | "its"
                | "over"
                | "think"
                | "also"
                | "back"
                | "after"
                | "use"
                | "two"
                | "how"
                | "our"
                | "work"
                | "first"
                | "well"
                | "way"
                | "even"
                | "new"
                | "want"
                | "because"
                | "any"
                | "these"
                | "give"
                | "day"
                | "most"
                | "us"
                | "is"
                | "are"
                | "was"
                | "were"
                | "has"
                | "had"
                | "been"
                | "hello"
                | "world"
        ) {
            en_score += 2;
        }

        // French stopwords
        if matches!(
            word,
            "le" | "la"
                | "les"
                | "des"
                | "un"
                | "une"
                | "est"
                | "dans"
                | "que"
                | "qui"
                | "pour"
                | "ce"
                | "il"
                | "ils"
                | "elle"
                | "elles"
                | "au"
                | "aux"
                | "pas"
                | "sur"
                | "avec"
                | "tout"
                | "faire"
                | "son"
                | "sa"
                | "ses"
                | "nous"
                | "vous"
                | "comme"
                | "mais"
                | "on"
                | "ou"
                | "si"
                | "leur"
                | "bonjour"
                | "monde"
        ) {
            fr_score += 2;
        }

        // German stopwords
        if matches!(
            word,
            "der"
                | "die"
                | "das"
                | "und"
                | "ist"
                | "den"
                | "von"
                | "zu"
                | "mit"
                | "sich"
                | "auf"
                | "für"
                | "eine"
                | "einer"
                | "ein"
                | "nicht"
                | "als"
                | "auch"
                | "es"
                | "an"
                | "werden"
                | "aus"
                | "er"
                | "hat"
                | "dass"
                | "sie"
                | "nach"
                | "wird"
                | "bei"
                | "um"
                | "noch"
                | "wie"
                | "über"
                | "hallo"
                | "welt"
                | "dem"
        ) {
            de_score += 2;
        }

        // Spanish stopwords
        if matches!(
            word,
            "el" | "los"
                | "las"
                | "de"
                | "en"
                | "que"
                | "un"
                | "una"
                | "por"
                | "para"
                | "con"
                | "su"
                | "al"
                | "lo"
                | "como"
                | "más"
                | "pero"
                | "sus"
                | "ya"
                | "fue"
                | "este"
                | "ha"
                | "sobre"
                | "hola"
                | "mundo"
                | "del"
        ) {
            es_score += 2;
        }
    }

    let scores = [
        ("en", en_score),
        ("fr", fr_score),
        ("de", de_score),
        ("es", es_score),
    ];

    let mut best_lang = None;
    let mut best_score = 0usize;
    for (lang, score) in scores {
        if score > best_score {
            best_score = score;
            best_lang = Some(lang);
        }
    }

    // If ambiguous or no stopword matched, return null
    if best_score < 2 {
        return DetectLanguageResponse {
            language: None,
            confidence: 0.0,
        };
    }

    let confidence = ((best_score as f64) / ((words.len() * 2) as f64 + 1.0))
        .max(0.65)
        .min(0.98);

    DetectLanguageResponse {
        language: best_lang.map(|s| s.to_string()),
        confidence,
    }
}

// ---------------------------------------------------------------------------
// Dictionary Lookup (Free Dictionary API)
// ---------------------------------------------------------------------------

pub fn parse_dictionary_response(raw_json: &str) -> Result<Vec<DictionaryEntry>, String> {
    let trimmed = raw_json.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let parsed_val: Value =
        serde_json::from_str(trimmed).map_err(|e| format!("解析词典响应 JSON 失败: {e}"))?;

    if let Some(obj) = parsed_val.as_object() {
        if obj.contains_key("title") {
            return Ok(Vec::new());
        }
    }

    let Some(entries_array) = parsed_val.as_array() else {
        return Err("词典响应格式异常：期望词条数组".to_string());
    };

    let mut result = Vec::new();
    for item in entries_array {
        let Some(entry_obj) = item.as_object() else {
            continue;
        };

        let word = entry_obj
            .get("word")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if word.is_empty() {
            continue;
        }

        let phonetic = entry_obj
            .get("phonetic")
            .and_then(Value::as_str)
            .map(|s| s.to_string())
            .or_else(|| {
                entry_obj
                    .get("phonetics")
                    .and_then(Value::as_array)
                    .and_then(|phonetics| {
                        phonetics.iter().find_map(|p| {
                            p.get("text")
                                .and_then(Value::as_str)
                                .filter(|t| !t.trim().is_empty())
                                .map(|t| t.to_string())
                        })
                    })
            });

        let mut meanings = Vec::new();
        if let Some(meanings_array) = entry_obj.get("meanings").and_then(Value::as_array) {
            for m in meanings_array {
                let Some(m_obj) = m.as_object() else { continue };
                let part_of_speech = m_obj
                    .get("partOfSpeech")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();

                let mut definitions = Vec::new();
                if let Some(defs_array) = m_obj.get("definitions").and_then(Value::as_array) {
                    for d in defs_array {
                        let Some(d_obj) = d.as_object() else { continue };
                        let def_text = d_obj
                            .get("definition")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim()
                            .to_string();
                        if def_text.is_empty() {
                            continue;
                        }
                        let example = d_obj
                            .get("example")
                            .and_then(Value::as_str)
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty());

                        definitions.push(DictionaryDefinition {
                            definition: def_text,
                            example,
                        });
                    }
                }

                if !definitions.is_empty() {
                    meanings.push(DictionaryMeaning {
                        part_of_speech,
                        definitions,
                    });
                }
            }
        }

        let mut source_urls = Vec::new();
        if let Some(urls) = entry_obj.get("sourceUrls").and_then(Value::as_array) {
            for u in urls {
                if let Some(url_str) = u.as_str() {
                    if !url_str.trim().is_empty() {
                        source_urls.push(url_str.trim().to_string());
                    }
                }
            }
        }

        let license = entry_obj
            .get("license")
            .and_then(Value::as_object)
            .and_then(|lic| {
                let name = lic.get("name").and_then(Value::as_str)?.to_string();
                let url = lic.get("url").and_then(Value::as_str)?.to_string();
                Some(DictionaryLicense { name, url })
            });

        result.push(DictionaryEntry {
            word,
            phonetic,
            meanings,
            source_urls,
            license,
            source: "Free Dictionary API".to_string(),
        });
    }

    Ok(result)
}

#[cfg(feature = "desktop")]
pub async fn execute_dictionary_lookup(
    request: LookupDictionaryRequest,
) -> Result<Vec<DictionaryEntry>, String> {
    if !request.allow_online {
        return Ok(Vec::new());
    }

    let word = request.word.trim();
    if word.is_empty() {
        return Ok(Vec::new());
    }
    if word.chars().count() > 100 {
        return Err("查询词过长（最多100个字符）".to_string());
    }

    if !word
        .chars()
        .all(|c| c.is_ascii_alphabetic() || c == ' ' || c == '-' || c == '\'' || c == '.')
    {
        return Err("词典仅支持英文单词或短语查询".to_string());
    }

    let snap: NetworkSnapshot = request
        .network
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();

    let timeout_ms = snap.timeout_ms.clamp(1_000, 30_000);
    let timeout = Duration::from_millis(timeout_ms);
    let mut builder = reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(timeout.min(Duration::from_secs(10)))
        .user_agent(format!("LexHalo/{}", env!("LEXHALO_VERSION")))
        .redirect(reqwest::redirect::Policy::none());

    match snap.proxy_mode.as_str() {
        "direct" => {
            builder = builder.no_proxy();
        }
        "custom" => {
            let url = custom_proxy_endpoint(&snap).map_err(|e| e.message)?;
            let proxy = reqwest::Proxy::all(&url)
                .map_err(classify_reqwest)
                .map_err(|e| e.message)?;
            builder = builder.proxy(proxy);
        }
        _ => {
            if let Some(url) = detect_system_proxy() {
                if let Ok(normalized) = parse_proxy_url(&url) {
                    if let Ok(proxy) = reqwest::Proxy::all(&normalized) {
                        builder = builder.proxy(proxy);
                    }
                }
            }
        }
    }

    let client = builder
        .build()
        .map_err(classify_reqwest)
        .map_err(|e| e.message)?;

    let mut encoded = String::new();
    for b in word.bytes() {
        match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                encoded.push(b as char);
            }
            b' ' => encoded.push_str("%20"),
            b'\'' => encoded.push_str("%27"),
            other => {
                encoded.push_str(&format!("%{:02X}", other));
            }
        }
    }
    let url = format!("https://api.dictionaryapi.dev/api/v2/entries/en/{encoded}");

    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(classify_reqwest)
        .map_err(|e| e.message)?;

    let status = resp.status();
    if status.as_u16() == 404 {
        return Ok(Vec::new());
    }
    if status.is_redirection() {
        return Err("词典服务返回重定向，已被安全策略拒绝".to_string());
    }
    if !status.is_success() {
        return Err(format!("词典服务请求失败 (HTTP {})", status.as_u16()));
    }

    const MAX_DICTIONARY_RESPONSE_BYTES: usize = 512 * 1024; // 512 KiB

    if let Some(len) = resp.content_length() {
        if len > MAX_DICTIONARY_RESPONSE_BYTES as u64 {
            return Err("词典响应超过 512KiB 大小限制".to_string());
        }
    }

    let mut collected = Vec::new();
    let mut resp = resp;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(classify_reqwest)
        .map_err(|e| e.message)?
    {
        if collected.len().saturating_add(chunk.len()) > MAX_DICTIONARY_RESPONSE_BYTES {
            return Err("词典响应超过 512KiB 大小限制".to_string());
        }
        collected.extend_from_slice(&chunk);
    }

    let raw_text = String::from_utf8_lossy(&collected);
    parse_dictionary_response(&raw_text)
}

// ---------------------------------------------------------------------------
// Safe External Links
// ---------------------------------------------------------------------------

pub fn validate_safe_reading_url(raw: &str) -> Result<String, String> {
    if raw.chars().any(|c| c.is_control()) {
        return Err("链接包含非法控制字符".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("链接不能为空".to_string());
    }

    #[cfg(feature = "desktop")]
    {
        let parsed = url::Url::parse(trimmed).map_err(|_| "链接格式无效".to_string())?;
        if parsed.scheme() != "https" {
            return Err("仅支持 HTTPS 安全链接".to_string());
        }
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err("链接不能包含用户名或密码".to_string());
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| "链接缺少主机地址".to_string())?;
        if host.is_empty() {
            return Err("链接缺少有效主机名".to_string());
        }
    }

    #[cfg(not(feature = "desktop"))]
    {
        if !trimmed.starts_with("https://") {
            return Err("仅支持 HTTPS 安全链接".to_string());
        }
        if trimmed.contains('@') {
            return Err("链接不能包含用户名或密码".to_string());
        }
    }

    Ok(trimmed.to_string())
}

pub fn execute_open_reading_link(url: &str) -> Result<(), String> {
    let safe_url = validate_safe_reading_url(url)?;

    #[cfg(target_os = "macos")]
    {
        let status = Command::new("/usr/bin/open")
            .arg("--")
            .arg(&safe_url)
            .status()
            .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
        if !status.success() {
            return Err(format!("打开链接退出代码: {:?}", status.code()));
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        let status = Command::new("rundll32.exe")
            .arg("url.dll,FileProtocolHandler")
            .arg(&safe_url)
            .status()
            .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
        if !status.success() {
            return Err(format!("打开链接退出代码: {:?}", status.code()));
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let status = Command::new("xdg-open")
            .arg(&safe_url)
            .status()
            .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
        if !status.success() {
            return Err(format!("打开链接退出代码: {:?}", status.code()));
        }
        Ok(())
    }
}

pub async fn execute_speak_text(
    request: SpeakTextRequest,
    cloud_tts: Option<&self::cloud_tts::CloudTtsConfig>,
    network: Option<&NetworkSnapshot>,
) -> Result<SpeakTextResponse, String> {
    if let Some(cfg) = cloud_tts {
        if cfg.enabled {
            let trimmed = request.text.trim();
            if trimmed.is_empty() {
                return Err("朗读文本不能为空".to_string());
            }
            if trimmed.chars().count() > 10_000 {
                return Err("朗读文本超过最大长度限制（10000字符）".to_string());
            }
            let rate = validate_speech_rate(request.rate)?;
            let bytes = self::cloud_tts::synthesize_speech(cfg, trimmed, network).await?;
            return speech_manager().speak_audio_bytes(&bytes, rate);
        }
    }

    tokio::task::spawn_blocking(move || speech_manager().speak(request))
        .await
        .map_err(|e| format!("语音播放任务执行失败: {e}"))?
}

// ---------------------------------------------------------------------------
// Tauri Commands
// ---------------------------------------------------------------------------

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn speech_voices() -> Result<Vec<SpeechVoice>, String> {
    tokio::task::spawn_blocking(move || speech_manager().list_voices())
        .await
        .map_err(|e| format!("语音枚举任务执行失败: {e}"))?
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn speak_text(request: SpeakTextRequest) -> Result<SpeakTextResponse, String> {
    execute_speak_text(request, None, None).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn stop_speech(playback_id: Option<String>) -> Result<(), String> {
    tokio::task::spawn_blocking(move || speech_manager().stop(playback_id.as_deref()))
        .await
        .map_err(|e| format!("停止语音任务执行失败: {e}"))?
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn speech_status() -> Result<SpeechStatusResponse, String> {
    tokio::task::spawn_blocking(move || speech_manager().status())
        .await
        .map_err(|e| format!("查询语音状态任务执行失败: {e}"))?
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn detect_language(text: String) -> Result<DetectLanguageResponse, String> {
    tokio::task::spawn_blocking(move || Ok(detect_language_internal(&text)))
        .await
        .map_err(|e| format!("语言检测任务执行失败: {e}"))?
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn lookup_dictionary(
    request: LookupDictionaryRequest,
) -> Result<Vec<DictionaryEntry>, String> {
    execute_dictionary_lookup(request).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn open_reading_link(url: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || execute_open_reading_link(&url))
        .await
        .map_err(|e| format!("打开安全链接任务执行失败: {e}"))?
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_macos_say_voices() {
        let sample = r#"
Albert              en_US    # Hello! My name is Albert.
Bad News            en_US    # Hello! My name is Bad News.
Eddy (德语（德国）)       de_DE    # Hallo! Ich heiße Eddy.
Tingting            zh_CN    # 您好，我叫Tingting。
"#;
        let voices = parse_macos_say_voices(sample);
        assert_eq!(voices.len(), 4);
        assert_eq!(voices[0].name, "Albert");
        assert_eq!(voices[0].language, "en_US");
        assert_eq!(voices[1].name, "Bad News");
        assert_eq!(voices[1].language, "en_US");
        assert_eq!(voices[2].name, "Eddy (德语（德国）)");
        assert_eq!(voices[2].language, "de_DE");
        assert_eq!(voices[3].name, "Tingting");
        assert_eq!(voices[3].language, "zh_CN");
    }

    #[test]
    fn test_parse_windows_voices_json() {
        let json = r#"[
            {"id":"Microsoft David Desktop","name":"Microsoft David Desktop","language":"en-US"},
            {"id":"Microsoft Huihui Desktop","name":"Microsoft Huihui Desktop","language":"zh-CN"}
        ]"#;
        let voices = parse_windows_voices_json(json);
        assert_eq!(voices.len(), 2);
        assert_eq!(voices[0].name, "Microsoft David Desktop");
        assert_eq!(voices[0].language, "en-US");
        assert_eq!(voices[1].name, "Microsoft Huihui Desktop");
        assert_eq!(voices[1].language, "zh-CN");
    }

    #[test]
    fn test_speech_manager_mutex_and_stop_matching() {
        let manager = SpeechManager::new();

        // Use mock spawner that spawns "cat" (which waits for stdin)
        manager.set_mock_spawner(|_text, _voice| {
            Command::new("cat")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| e.to_string())
        });

        // 1. Initial status
        let status = manager.status().unwrap();
        assert!(!status.speaking);
        assert_eq!(status.playback_id, None);

        // 2. Start playback 1
        let resp1 = manager
            .speak(SpeakTextRequest {
                text: "First speech test".to_string(),
                voice_id: None,
                rate: None,
            })
            .unwrap();
        assert!(resp1.playback_id.starts_with("spk-"));

        let status1 = manager.status().unwrap();
        assert!(status1.speaking);
        assert_eq!(status1.playback_id, Some(resp1.playback_id.clone()));

        // 3. Stop with mismatched ID: playback 1 should NOT be stopped!
        manager.stop(Some("non-matching-id")).unwrap();
        let status1_after = manager.status().unwrap();
        assert!(status1_after.speaking);
        assert_eq!(status1_after.playback_id, Some(resp1.playback_id.clone()));

        // 4. Replacement mutual exclusion: Start playback 2 while playback 1 is running
        let resp2 = manager
            .speak(SpeakTextRequest {
                text: "Second speech replaces first".to_string(),
                voice_id: None,
                rate: None,
            })
            .unwrap();
        assert_ne!(resp1.playback_id, resp2.playback_id);

        let status2 = manager.status().unwrap();
        assert!(status2.speaking);
        assert_eq!(status2.playback_id, Some(resp2.playback_id.clone()));

        // 5. Stop with matching ID
        manager.stop(Some(&resp2.playback_id)).unwrap();
        let status_stopped = manager.status().unwrap();
        assert!(!status_stopped.speaking);
        assert_eq!(status_stopped.playback_id, None);

        manager.clear_mock_spawner();
    }

    #[test]
    fn test_speech_validation_empty_and_too_long() {
        let manager = SpeechManager::new();
        let empty_err = manager.speak(SpeakTextRequest {
            text: "   ".to_string(),
            voice_id: None,
            rate: None,
        });
        assert!(empty_err.is_err());
        assert!(empty_err.unwrap_err().contains("不能为空"));

        let long_err = manager.speak(SpeakTextRequest {
            text: "a".repeat(10_001),
            voice_id: None,
            rate: None,
        });
        assert!(long_err.is_err());
        assert!(long_err.unwrap_err().contains("超过最大长度限制"));

        // Unicode character count (5,000 Chinese characters = 15,000 bytes > 10,000 bytes, but <= 10,000 chars)
        manager.set_mock_spawner(|_text, _voice| {
            Command::new("cat")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| e.to_string())
        });
        let unicode_ok = manager.speak(SpeakTextRequest {
            text: "中".repeat(5_000),
            voice_id: None,
            rate: None,
        });
        assert!(
            unicode_ok.is_ok(),
            "5000 Unicode characters must pass validation because limit is 10000 characters, not bytes"
        );
        manager.clear_mock_spawner();
    }

    #[test]
    fn test_validate_speech_rate() {
        assert_eq!(validate_speech_rate(None).unwrap(), 1.0);
        assert_eq!(validate_speech_rate(Some(1.0)).unwrap(), 1.0);
        assert_eq!(validate_speech_rate(Some(0.5)).unwrap(), 0.5);
        assert_eq!(validate_speech_rate(Some(2.0)).unwrap(), 2.0);
        assert_eq!(validate_speech_rate(Some(1.5)).unwrap(), 1.5);

        // Sub-range boundaries
        assert!(validate_speech_rate(Some(0.499)).is_err());
        assert!(validate_speech_rate(Some(2.001)).is_err());
        assert!(validate_speech_rate(Some(-1.0)).is_err());
        assert!(validate_speech_rate(Some(0.0)).is_err());
        assert!(validate_speech_rate(Some(10.0)).is_err());
        assert!(validate_speech_rate(Some(f64::NAN)).is_err());
        assert!(validate_speech_rate(Some(f64::INFINITY)).is_err());
        assert!(validate_speech_rate(Some(f64::NEG_INFINITY)).is_err());
    }

    #[test]
    fn test_speech_rate_invalid_does_not_stop_active_playback() {
        let manager = SpeechManager::new();
        manager.set_mock_spawner(|_text, _voice| {
            Command::new("cat")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| e.to_string())
        });

        // 1. Start a valid playback
        let resp = manager
            .speak(SpeakTextRequest {
                text: "Active playback test".to_string(),
                voice_id: None,
                rate: Some(1.0),
            })
            .expect("initial speak should succeed");

        let status_before = manager.status().unwrap();
        assert!(status_before.speaking);
        assert_eq!(status_before.playback_id, Some(resp.playback_id.clone()));

        // 2. Attempt speak with invalid rate (< 0.5)
        let err_low = manager.speak(SpeakTextRequest {
            text: "Should be rejected".to_string(),
            voice_id: None,
            rate: Some(0.4),
        });
        assert!(err_low.is_err());
        assert!(err_low.unwrap_err().contains("语速必须在 0.5 到 2.0 之间"));

        // Verify active playback was NOT stopped or modified
        let status_after_low = manager.status().unwrap();
        assert!(status_after_low.speaking);
        assert_eq!(status_after_low.playback_id, Some(resp.playback_id.clone()));

        // 3. Attempt speak with invalid rate (> 2.0)
        let err_high = manager.speak(SpeakTextRequest {
            text: "Should be rejected".to_string(),
            voice_id: None,
            rate: Some(2.5),
        });
        assert!(err_high.is_err());

        // Verify still speaking
        let status_after_high = manager.status().unwrap();
        assert!(status_after_high.speaking);
        assert_eq!(
            status_after_high.playback_id,
            Some(resp.playback_id.clone())
        );

        // 4. Attempt speak with NaN
        let err_nan = manager.speak(SpeakTextRequest {
            text: "Should be rejected".to_string(),
            voice_id: None,
            rate: Some(f64::NAN),
        });
        assert!(err_nan.is_err());

        // Verify still speaking
        let status_after_nan = manager.status().unwrap();
        assert!(status_after_nan.speaking);
        assert_eq!(status_after_nan.playback_id, Some(resp.playback_id.clone()));

        manager.stop(Some(&resp.playback_id)).unwrap();
        manager.clear_mock_spawner();
    }

    #[test]
    fn test_macos_say_rate_mapping_and_args() {
        assert_eq!(MACOS_SAY_BASELINE_WPM, 175);
        assert_eq!(calculate_macos_say_rate(1.0), 175);
        assert_eq!(calculate_macos_say_rate(0.5), 88);
        assert_eq!(calculate_macos_say_rate(2.0), 350);
        assert_eq!(calculate_macos_say_rate(1.5), 263);

        let args_normal = build_macos_say_args(Some("Tingting"), 1.0);
        assert_eq!(args_normal, vec!["-v", "Tingting", "-r", "175"]);

        let args_slow = build_macos_say_args(None, 0.5);
        assert_eq!(args_slow, vec!["-r", "88"]);

        let args_fast = build_macos_say_args(Some("Albert"), 2.0);
        assert_eq!(args_fast, vec!["-v", "Albert", "-r", "350"]);

        let args_blank_voice = build_macos_say_args(Some("   "), 1.0);
        assert_eq!(args_blank_voice, vec!["-r", "175"]);
    }

    #[test]
    fn test_windows_speech_rate_mapping_and_args() {
        assert_eq!(WINDOWS_SPEECH_BASELINE_RATE, 0);
        assert_eq!(calculate_windows_speech_rate(1.0), 0);
        assert_eq!(calculate_windows_speech_rate(0.5), -10);
        assert_eq!(calculate_windows_speech_rate(0.75), -5);
        assert_eq!(calculate_windows_speech_rate(1.5), 5);
        assert_eq!(calculate_windows_speech_rate(2.0), 10);

        // Bounded within -10..=10 even if unvalidated inputs were passed
        assert_eq!(calculate_windows_speech_rate(0.0), -10);
        assert_eq!(calculate_windows_speech_rate(5.0), 10);

        let script_default = build_windows_speech_script(Some("Microsoft David Desktop"), 1.0);
        assert!(script_default.contains("$s.SelectVoice('Microsoft David Desktop');"));
        assert!(script_default.contains("$s.Rate = 0;"));

        let script_slow = build_windows_speech_script(None, 0.5);
        assert!(!script_slow.contains("SelectVoice"));
        assert!(script_slow.contains("$s.Rate = -10;"));

        let script_fast = build_windows_speech_script(None, 2.0);
        assert!(script_fast.contains("$s.Rate = 10;"));

        // Single quote escaping
        let script_escaped = build_windows_speech_script(Some("User's Voice"), 1.0);
        assert!(script_escaped.contains("$s.SelectVoice('User''s Voice');"));

        let args = build_windows_speech_args(Some("David"), 1.25);
        assert_eq!(args[0], "-NoProfile");
        assert_eq!(args[1], "-NonInteractive");
        assert_eq!(args[2], "-ExecutionPolicy");
        assert_eq!(args[3], "Bypass");
        assert_eq!(args[4], "-Command");
        assert!(args[5].contains("$s.Rate = 3;"));
    }

    #[test]
    fn test_speech_manager_rate_dispatch_mock() {
        use std::sync::atomic::AtomicU32;
        use std::sync::Arc;

        let manager = SpeechManager::new();
        let recorded_rate = Arc::new(AtomicU32::new(0));
        let rec = recorded_rate.clone();

        manager.set_mock_spawner_with_rate(move |_text, _voice, rate| {
            rec.store((rate * 100.0).round() as u32, Ordering::SeqCst);
            Command::new("cat")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| e.to_string())
        });

        // 1. Speak with custom rate 1.5
        let _ = manager
            .speak(SpeakTextRequest {
                text: "Testing rate dispatch".to_string(),
                voice_id: None,
                rate: Some(1.5),
            })
            .unwrap();
        assert_eq!(recorded_rate.load(Ordering::SeqCst), 150);

        // 2. Speak with None (should default to 1.0)
        let _ = manager
            .speak(SpeakTextRequest {
                text: "Testing default rate".to_string(),
                voice_id: None,
                rate: None,
            })
            .unwrap();
        assert_eq!(recorded_rate.load(Ordering::SeqCst), 100);

        manager.clear_mock_spawner();
    }

    #[test]
    fn test_detect_language_local() {
        // CJK
        let zh = detect_language_local("这是中文句子的本地语言检测测试。");
        assert_eq!(zh.language.as_deref(), Some("zh-Hans"));
        assert!(zh.confidence >= 0.90);

        let ja = detect_language_local("これは日本語の文章です。");
        assert_eq!(ja.language.as_deref(), Some("ja"));
        assert!(ja.confidence >= 0.90);

        let ko = detect_language_local("이것은 한국어 문장입니다.");
        assert_eq!(ko.language.as_deref(), Some("ko"));
        assert!(ko.confidence >= 0.90);

        // English sentence with stopwords
        let en = detect_language_local(
            "The quick brown fox jumps over the lazy dog and runs into the woods.",
        );
        assert_eq!(en.language.as_deref(), Some("en"));
        assert!(en.confidence >= 0.65);

        // French sentence with stopwords and accents
        let fr = detect_language_local(
            "Bonjour le monde, ceci est une phrase en français avec des mots clairs.",
        );
        assert_eq!(fr.language.as_deref(), Some("fr"));
        assert!(fr.confidence >= 0.65);

        // German sentence with stopwords and umlauts
        let de = detect_language_local(
            "Guten Tag, das ist ein schöner deutscher Satz für die Erkennung.",
        );
        assert_eq!(de.language.as_deref(), Some("de"));
        assert!(de.confidence >= 0.65);

        // Spanish sentence with stopwords
        let es =
            detect_language_local("Hola mundo, esta es una frase en español con palabras comunes.");
        assert_eq!(es.language.as_deref(), Some("es"));
        assert!(es.confidence >= 0.65);

        // Portuguese / Italian / Russian via whatlang
        let pt = detect_language_local(
            "Olá mundo, esta é uma frase em português para testar a detecção de idioma.",
        );
        assert_eq!(pt.language.as_deref(), Some("pt"));
        assert!(pt.confidence >= 0.60);

        let it = detect_language_local(
            "Ciao mondo, questa è una frase in italiano per verificare il riconoscimento.",
        );
        assert_eq!(it.language.as_deref(), Some("it"));
        assert!(it.confidence >= 0.60);

        let ru = detect_language_local("Привет мир, это тестовое предложение на русском языке.");
        assert_eq!(ru.language.as_deref(), Some("ru"));
        assert!(ru.confidence >= 0.60);

        // Ambiguous Latin or arbitrary letters: MUST NOT assert English!
        let abc = detect_language_local("abc");
        assert_eq!(abc.language, None);
        assert_eq!(abc.confidence, 0.0);

        let gibberish = detect_language_local("asdfghjkl qwerty zxcvbn");
        assert_eq!(gibberish.language, None);
        assert_eq!(gibberish.confidence, 0.0);

        let lorem = detect_language_local("lorem ipsum dolor sit amet consectetur adipiscing elit");
        assert_eq!(lorem.language, None);
        assert_eq!(lorem.confidence, 0.0);

        // Empty
        let empty = detect_language_local("   ");
        assert_eq!(empty.language, None);
        assert_eq!(empty.confidence, 0.0);
    }

    #[test]
    fn test_parse_dictionary_response_full() {
        let fixture = r#"[
          {
            "word": "reading",
            "phonetic": "/ˈɹiːdɪŋ/",
            "phonetics": [
              {
                "text": "/ˈɹiːdɪŋ/",
                "audio": "https://api.dictionaryapi.dev/media/pronunciations/en/reading-uk.mp3",
                "sourceUrl": "https://commons.wikimedia.org/w/index.php?curid=9023253",
                "license": {
                  "name": "BY 3.0 US",
                  "url": "https://creativecommons.org/licenses/by/3.0/us"
                }
              }
            ],
            "meanings": [
              {
                "partOfSpeech": "noun",
                "definitions": [
                  {
                    "definition": "The process of interpreting written or printed text.",
                    "synonyms": [],
                    "antonyms": [],
                    "example": "His reading of the document was thorough."
                  },
                  {
                    "definition": "A public recital of literature or other text.",
                    "synonyms": ["recital", "presentation"],
                    "antonyms": []
                  }
                ],
                "synonyms": ["perusal", "study"],
                "antonyms": []
              },
              {
                "partOfSpeech": "verb",
                "definitions": [
                  {
                    "definition": "Present participle of read.",
                    "synonyms": [],
                    "antonyms": []
                  }
                ],
                "synonyms": [],
                "antonyms": []
              }
            ],
            "license": {
              "name": "CC BY-SA 3.0",
              "url": "https://creativecommons.org/licenses/by-sa/3.0"
            },
            "sourceUrls": ["https://en.wiktionary.org/wiki/reading"]
          }
        ]"#;
        let entries = parse_dictionary_response(fixture).unwrap();
        assert_eq!(entries.len(), 1);
        let entry = &entries[0];
        assert_eq!(entry.word, "reading");
        assert_eq!(entry.phonetic.as_deref(), Some("/ˈɹiːdɪŋ/"));
        assert_eq!(entry.source, "Free Dictionary API");
        assert_eq!(entry.meanings.len(), 2);
        assert_eq!(entry.meanings[0].part_of_speech, "noun");
        assert_eq!(entry.meanings[0].definitions.len(), 2);
        assert_eq!(
            entry.meanings[0].definitions[0].definition,
            "The process of interpreting written or printed text."
        );
        assert_eq!(
            entry.meanings[0].definitions[0].example.as_deref(),
            Some("His reading of the document was thorough.")
        );
        assert_eq!(
            entry.source_urls,
            vec!["https://en.wiktionary.org/wiki/reading"]
        );
        assert!(entry.license.is_some());
        let lic = entry.license.as_ref().unwrap();
        assert_eq!(lic.name, "CC BY-SA 3.0");
        assert_eq!(lic.url, "https://creativecommons.org/licenses/by-sa/3.0");
    }

    #[test]
    fn test_parse_dictionary_response_notfound() {
        let fixture = r#"{
          "title": "No Definitions Found",
          "message": "Sorry pal, we couldn't find definitions for the word you were looking for.",
          "resolution": "You can try the search again at later time or head to the web instead."
        }"#;
        let entries = parse_dictionary_response(fixture).unwrap();
        assert!(
            entries.is_empty(),
            "404 not found returns empty entries array"
        );
    }

    #[test]
    fn test_validate_safe_reading_url() {
        assert!(validate_safe_reading_url("https://en.wiktionary.org/wiki/reading").is_ok());
        assert!(
            validate_safe_reading_url("https://creativecommons.org/licenses/by-sa/3.0").is_ok()
        );

        // Insecure scheme
        assert!(validate_safe_reading_url("http://insecure.com").is_err());
        assert!(validate_safe_reading_url("javascript:alert(1)").is_err());
        assert!(validate_safe_reading_url("file:///etc/passwd").is_err());
        assert!(validate_safe_reading_url("data:text/html,test").is_err());

        // Credentials
        assert!(validate_safe_reading_url("https://user:pass@example.com").is_err());

        // Control chars
        assert!(validate_safe_reading_url("https://example.com\n").is_err());
        assert!(validate_safe_reading_url("").is_err());
    }

    #[test]
    fn test_dictionary_zero_requests_when_offline() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio runtime");

        rt.block_on(async {
            let res = execute_dictionary_lookup(LookupDictionaryRequest {
                word: "hello".to_string(),
                allow_online: false,
                network: None,
            })
            .await;
            assert!(res.is_ok());
            assert!(res.unwrap().is_empty());
        });
    }

    #[test]
    fn test_dictionary_input_validation() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio runtime");

        rt.block_on(async {
            let non_en = execute_dictionary_lookup(LookupDictionaryRequest {
                word: "你好".to_string(),
                allow_online: true,
                network: None,
            })
            .await;
            assert!(non_en.is_err());
            assert!(non_en.unwrap_err().contains("仅支持英文单词或短语"));

            let too_long = execute_dictionary_lookup(LookupDictionaryRequest {
                word: "a".repeat(101),
                allow_online: true,
                network: None,
            })
            .await;
            assert!(too_long.is_err());
            assert!(too_long.unwrap_err().contains("查询词过长"));

            let empty = execute_dictionary_lookup(LookupDictionaryRequest {
                word: "   ".to_string(),
                allow_online: true,
                network: None,
            })
            .await;
            assert!(empty.is_ok());
            assert!(empty.unwrap().is_empty());
        });
    }

    #[test]
    fn test_async_commands_non_blocking() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio runtime");

        rt.block_on(async {
            let status = speech_status().await.expect("speech status");
            assert!(!status.speaking);

            let det = detect_language("Hello world, this is a test.".to_string())
                .await
                .expect("detect language");
            assert_eq!(det.language.as_deref(), Some("en"));

            let bad_url = open_reading_link("http://insecure.test".to_string()).await;
            assert!(bad_url.is_err());

            let cred_url = open_reading_link("https://user:pass@example.com/".to_string()).await;
            assert!(cred_url.is_err());
        });
    }
}
