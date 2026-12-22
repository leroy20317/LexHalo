//! Windows 本机离线文字识别实现。
//!
//! 基于随包离线 Tesseract 引擎及 traineddata 模型，支持语言探测、
//! 多语言识别与任务取消。不搜索 PATH，不在运行时进行网络下载或云端转发。

#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use super::helper_io::{run_helper_reporting_pid, HelperOutput, HelperOwnership, HelperSpec};
use super::ocr::{decode_png_data_url, OcrFinished, OcrResult};
use super::ocr_layout::{
    group_ocr_lines_into_paragraphs, join_same_line_words, parse_tesseract_tsv, OcrLine,
};

pub const WINDOWS_OCR_DIR: &str = "windows-ocr";
pub const TESSDATA_DIR: &str = "tessdata";
pub const TESSERACT_EXE: &str = "tesseract.exe";

/// 获取默认引擎路径：优先取可执行文件同级的 windows-ocr 目录。
pub fn default_engine_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join(WINDOWS_OCR_DIR)))
}

/// 在指定引擎目录中寻找 Tesseract 可执行文件。
pub fn find_tesseract_program(engine_dir: &Path) -> Option<PathBuf> {
    let exe = engine_dir.join(TESSERACT_EXE);
    if exe.is_file() {
        return Some(exe);
    }
    let plain = engine_dir.join("tesseract");
    if plain.is_file() {
        return Some(plain);
    }
    None
}

/// 在指定引擎目录中寻找 tessdata 目录。
pub fn find_tessdata_dir(engine_dir: &Path) -> Option<PathBuf> {
    let td = engine_dir.join(TESSDATA_DIR);
    if td.is_dir() {
        Some(td)
    } else {
        None
    }
}

/// 探测当前随包引擎与系统 WinRT OCR 实际可用的语言模型。
pub fn list_ocr_languages() -> Result<Vec<String>, String> {
    let engine_dir = default_engine_dir();
    let mut langs = list_ocr_languages_in(engine_dir.as_deref())?;
    #[cfg(target_os = "windows")]
    {
        for tag in winrt_ocr::list_languages() {
            if !langs
                .iter()
                .any(|existing| existing.eq_ignore_ascii_case(&tag))
            {
                langs.push(tag);
            }
        }
        langs.sort();
        langs.dedup();
    }
    Ok(langs)
}

/// 探测指定引擎目录中实际存在的 traineddata 语言模型。
pub fn list_ocr_languages_in(engine_dir: Option<&Path>) -> Result<Vec<String>, String> {
    let Some(engine_dir) = engine_dir else {
        return Ok(Vec::new());
    };
    if !engine_dir.is_dir() {
        return Ok(Vec::new());
    }
    if find_tesseract_program(engine_dir).is_none() {
        return Ok(Vec::new());
    }
    let Some(tessdata) = find_tessdata_dir(engine_dir) else {
        return Ok(Vec::new());
    };

    let entries = match fs::read_dir(&tessdata) {
        Ok(e) => e,
        Err(_) => return Ok(Vec::new()),
    };

    let mut langs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            if let Some(ext) = path.extension() {
                if ext == "traineddata" {
                    if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                        let trimmed = stem.trim();
                        if !trimmed.is_empty() {
                            langs.push(trimmed.to_string());
                        }
                    }
                }
            }
        }
    }

    langs.sort();
    langs.dedup();
    Ok(langs)
}

/// 进程执行抽象，用于支持测试隔离与进程控制注入。
pub trait OcrProcessRunner: Send + Sync {
    fn run(
        &self,
        spec: HelperSpec,
        cancel: Arc<AtomicBool>,
        pid_slot: Option<Arc<HelperOwnership>>,
    ) -> Result<HelperOutput, String>;
}

pub struct DefaultOcrProcessRunner;

impl OcrProcessRunner for DefaultOcrProcessRunner {
    fn run(
        &self,
        spec: HelperSpec,
        cancel: Arc<AtomicBool>,
        pid_slot: Option<Arc<HelperOwnership>>,
    ) -> Result<HelperOutput, String> {
        run_helper_reporting_pid(spec, cancel, pid_slot)
    }
}

/// Windows 本机 OCR 执行配置。
#[derive(Clone, Default)]
pub struct WindowsOcrConfig {
    pub engine_dir: Option<PathBuf>,
    pub runner: Option<Arc<dyn OcrProcessRunner>>,
}

fn map_requested_lang(requested: &str, available: &[String]) -> Option<String> {
    if let Some(matched) = available.iter().find(|a| a.eq_ignore_ascii_case(requested)) {
        return Some(matched.clone());
    }

    let normalized = requested.trim().to_ascii_lowercase().replace('_', "-");
    let target = if normalized == "chi-sim"
        || normalized == "zh-hans"
        || normalized == "zh-cn"
        || normalized == "zh-sg"
        || normalized == "chinese-simplified"
        || normalized.starts_with("zh-hans-")
    {
        "chi_sim"
    } else if normalized == "chi-tra"
        || normalized == "zh-hant"
        || normalized == "zh-tw"
        || normalized == "zh-hk"
        || normalized == "chinese-traditional"
        || normalized.starts_with("zh-hant-")
    {
        "chi_tra"
    } else if normalized == "eng"
        || normalized == "en"
        || normalized == "english"
        || normalized.starts_with("en-")
    {
        "eng"
    } else if normalized == "jpn"
        || normalized == "ja"
        || normalized == "japanese"
        || normalized.starts_with("ja-")
    {
        "jpn"
    } else if normalized == "kor"
        || normalized == "ko"
        || normalized == "korean"
        || normalized.starts_with("ko-")
    {
        "kor"
    } else if normalized == "zh" {
        if available.iter().any(|a| a.eq_ignore_ascii_case("chi_sim")) {
            "chi_sim"
        } else {
            "chi_tra"
        }
    } else {
        return None;
    };

    available
        .iter()
        .find(|a| a.eq_ignore_ascii_case(target))
        .cloned()
}

/// 识别指定路径图片，支持取消与配置注入。
pub fn recognize_image_cancellable_with_config(
    path: &str,
    langs: &[String],
    cancel: Arc<AtomicBool>,
    pid_slot: Option<Arc<HelperOwnership>>,
    config: &WindowsOcrConfig,
) -> Result<OcrResult, String> {
    if cancel.load(Ordering::SeqCst) {
        return Err("ocr-cancelled".into());
    }

    let engine_dir = config
        .engine_dir
        .clone()
        .or_else(default_engine_dir)
        .ok_or_else(|| "当前 Windows 版本暂不支持本机文字识别".to_string())?;

    let program = find_tesseract_program(&engine_dir)
        .ok_or_else(|| "当前 Windows 版本暂不支持本机文字识别".to_string())?;

    let tessdata_dir = find_tessdata_dir(&engine_dir)
        .ok_or_else(|| "当前 Windows 版本暂不支持本机文字识别".to_string())?;

    let available = list_ocr_languages_in(Some(&engine_dir))?;
    if available.is_empty() {
        return Err("当前 Windows 版本暂不支持本机文字识别".into());
    }

    let selected_langs = if langs.is_empty() {
        available.clone()
    } else {
        let mut selected = Vec::new();
        for item in langs {
            let trimmed = item.trim();
            if trimmed.is_empty() {
                continue;
            }
            match map_requested_lang(trimmed, &available) {
                Some(m) => {
                    if !selected.contains(&m) {
                        selected.push(m);
                    }
                }
                None => {
                    return Err(format!("指定的识别语言未随包提供或不可用: {trimmed}"));
                }
            }
        }
        if selected.is_empty() {
            return Err("指定的识别语言未随包提供或不可用".into());
        }
        selected
    };

    let image_path = Path::new(path);
    if !image_path.is_file() {
        return Err("待识别图片文件不存在".into());
    }

    if cancel.load(Ordering::SeqCst) {
        return Err("ocr-cancelled".into());
    }

    let lang_arg = selected_langs.join("+");
    let args = vec![
        image_path.to_string_lossy().to_string(),
        "stdout".to_string(),
        "-l".to_string(),
        lang_arg,
        "--tessdata-dir".to_string(),
        tessdata_dir.to_string_lossy().to_string(),
        "-c".to_string(),
        "tessedit_create_tsv=1".to_string(),
        "-c".to_string(),
        "tessedit_create_txt=0".to_string(),
    ];

    let spec = HelperSpec {
        program: program.clone(),
        args,
        timeout: Duration::from_secs(90),
        max_stdout: 1024 * 1024,
        max_stderr: 64 * 1024,
    };

    let started = std::time::Instant::now();
    let runner: Arc<dyn OcrProcessRunner> = config
        .runner
        .clone()
        .unwrap_or_else(|| Arc::new(DefaultOcrProcessRunner));

    let out = runner.run(spec, cancel.clone(), pid_slot)?;

    if cancel.load(Ordering::SeqCst) || out.cancelled {
        return Err("ocr-cancelled".into());
    }
    if out.timed_out {
        return Err("本机文字识别超时".into());
    }
    if out.truncated {
        return Err("本机文字识别输出超出大小限制".into());
    }
    if out.status != Some(0) {
        let stderr_preview = String::from_utf8_lossy(&out.stderr)
            .chars()
            .take(400)
            .collect::<String>();
        let detail = stderr_preview.trim();
        if detail.is_empty() {
            return Err(format!("本机文字识别失败：进程退出码 {:?}", out.status));
        }
        return Err(format!(
            "本机文字识别失败：进程退出码 {:?}，详情：{}",
            out.status, detail
        ));
    }

    if cancel.load(Ordering::SeqCst) {
        return Err("ocr-cancelled".into());
    }

    let raw_text = String::from_utf8_lossy(&out.stdout).into_owned();
    let (parsed_text, lines) = match parse_tesseract_tsv(&raw_text) {
        Some((tsv_text, tsv_lines)) => (tsv_text, tsv_lines),
        None => (raw_text, Vec::new()),
    };
    let trimmed = parsed_text.trim();
    let is_empty = trimmed.is_empty();
    let paragraphs = group_ocr_lines_into_paragraphs(&lines);

    let (image_width, image_height) = image::image_dimensions(image_path).unwrap_or((0, 0));

    let (class, final_text, char_len, observation_count) = if is_empty {
        ("no_text".to_string(), String::new(), 0, 0)
    } else {
        (
            "ok".to_string(),
            parsed_text.clone(),
            parsed_text.chars().count(),
            if lines.is_empty() {
                1
            } else {
                lines.len() as u32
            },
        )
    };

    Ok(OcrResult {
        ok: true,
        class,
        text: final_text,
        lines,
        paragraphs,
        char_len,
        observation_count,
        used_languages: selected_langs,
        supported: available,
        image_width,
        image_height,
        error: None,
        helper_path: program.to_string_lossy().to_string(),
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

fn normalize_lang_tag(raw: &str) -> String {
    raw.trim().to_ascii_lowercase().replace('_', "-")
}

fn is_latin_only_request(normalized: &str) -> bool {
    normalized == "eng"
        || normalized == "en"
        || normalized == "english"
        || normalized.starts_with("en-")
}

fn match_winrt_tag(requested: &str, available_tags: &[String]) -> Option<String> {
    let norm = normalize_lang_tag(requested);
    if norm.is_empty() {
        return None;
    }
    if let Some(exact) = available_tags
        .iter()
        .find(|tag| normalize_lang_tag(tag) == norm)
    {
        return Some(exact.clone());
    }
    if norm == "chi-sim"
        || norm == "zh-hans"
        || norm == "zh-cn"
        || norm == "zh-sg"
        || norm == "chinese-simplified"
        || norm.starts_with("zh-hans-")
        || norm == "zh"
    {
        return available_tags
            .iter()
            .find(|tag| {
                let t = normalize_lang_tag(tag);
                t.starts_with("zh-hans") || t == "zh-cn" || t == "zh-sg"
            })
            .cloned();
    }
    if norm == "chi-tra"
        || norm == "zh-hant"
        || norm == "zh-tw"
        || norm == "zh-hk"
        || norm == "chinese-traditional"
        || norm.starts_with("zh-hant-")
    {
        return available_tags
            .iter()
            .find(|tag| {
                let t = normalize_lang_tag(tag);
                t.starts_with("zh-hant") || t == "zh-tw" || t == "zh-hk"
            })
            .cloned();
    }
    if is_latin_only_request(&norm) {
        return available_tags
            .iter()
            .find(|tag| {
                let t = normalize_lang_tag(tag);
                t == "en" || t.starts_with("en-")
            })
            .cloned();
    }
    if norm == "jpn" || norm == "ja" || norm == "japanese" || norm.starts_with("ja-") {
        return available_tags
            .iter()
            .find(|tag| {
                let t = normalize_lang_tag(tag);
                t == "ja" || t.starts_with("ja-")
            })
            .cloned();
    }
    if norm == "kor" || norm == "ko" || norm == "korean" || norm.starts_with("ko-") {
        return available_tags
            .iter()
            .find(|tag| {
                let t = normalize_lang_tag(tag);
                t == "ko" || t.starts_with("ko-")
            })
            .cloned();
    }
    let primary = norm.split('-').next().unwrap_or("");
    if primary.len() >= 2 {
        return available_tags
            .iter()
            .find(|tag| {
                let t = normalize_lang_tag(tag);
                t == primary || t.starts_with(&format!("{primary}-"))
            })
            .cloned();
    }
    None
}

/// 为 Windows 原生 WinRT OCR 选择最匹配的系统语言包。
///
/// 当请求包含中文/日文/韩文等非拉丁语种时，必须命中对应的系统语言包才返回 `Some`
/// （CJK 语言包本身已同时支持英文与数字）；若未安装对应语言包则返回 `None`，由调用方回退到离线 Tesseract。
pub(crate) fn select_winrt_language(
    requested: &[String],
    available_tags: &[String],
) -> Option<String> {
    if available_tags.is_empty() {
        return None;
    }
    let cleaned: Vec<String> = requested
        .iter()
        .map(|s| normalize_lang_tag(s))
        .filter(|s| !s.is_empty())
        .collect();
    if cleaned.is_empty() {
        return None;
    }
    let non_latin: Vec<&String> = cleaned
        .iter()
        .filter(|tag| !is_latin_only_request(tag))
        .collect();
    if !non_latin.is_empty() {
        for lang in non_latin {
            if let Some(matched) = match_winrt_tag(lang, available_tags) {
                return Some(matched);
            }
        }
        return None;
    }
    for lang in &cleaned {
        if let Some(matched) = match_winrt_tag(lang, available_tags) {
            return Some(matched);
        }
    }
    None
}

/// 将 WinRT 单行词语序列合并为 `OcrLine`，去除中文字符间多余空格并计算整行外接四边形。
pub(crate) fn assemble_winrt_line(words: &[(String, f64, f64, f64, f64)]) -> Option<OcrLine> {
    let mut text = String::new();
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut has_word = false;

    for (word, x, y, w, h) in words {
        let trimmed = word.trim();
        if trimmed.is_empty() {
            continue;
        }
        has_word = true;
        if text.is_empty() {
            text.push_str(trimmed);
        } else {
            text = join_same_line_words(&text, trimmed);
        }
        if x.is_finite() && y.is_finite() && w.is_finite() && h.is_finite() {
            min_x = min_x.min(*x);
            min_y = min_y.min(*y);
            max_x = max_x.max(*x + w.max(0.0));
            max_y = max_y.max(*y + h.max(0.0));
        }
    }

    if !has_word || text.trim().is_empty() {
        return None;
    }
    if !min_x.is_finite() || !min_y.is_finite() || !max_x.is_finite() || !max_y.is_finite() {
        min_x = 0.0;
        min_y = 0.0;
        max_x = 0.0;
        max_y = 0.0;
    }

    Some(OcrLine {
        text,
        quad: [
            [min_x, min_y],
            [max_x, min_y],
            [max_x, max_y],
            [min_x, max_y],
        ],
        confidence: 0.95,
        paragraph_hint: None,
    })
}

#[cfg(target_os = "windows")]
mod winrt_ocr {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Instant;

    use windows::core::HSTRING;
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::{BitmapDecoder, BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

    use super::{assemble_winrt_line, select_winrt_language};
    use crate::capture::ocr::OcrResult;
    use crate::capture::ocr_layout::group_ocr_lines_into_paragraphs;

    struct ComGuard(bool);

    impl ComGuard {
        fn enter() -> Self {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            Self(hr.is_ok())
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    pub fn list_languages() -> Vec<String> {
        let _com = ComGuard::enter();
        let Ok(view) = OcrEngine::AvailableRecognizerLanguages() else {
            return Vec::new();
        };
        let Ok(count) = view.Size() else {
            return Vec::new();
        };
        let mut tags = Vec::with_capacity(count as usize);
        for index in 0..count {
            if let Ok(lang) = view.GetAt(index) {
                if let Ok(tag) = lang.LanguageTag() {
                    let s = tag.to_string();
                    if !s.is_empty() {
                        tags.push(s);
                    }
                }
            }
        }
        tags
    }

    pub fn recognize_png_bytes(
        png_bytes: &[u8],
        langs: &[String],
        cancel: &Arc<AtomicBool>,
    ) -> Result<Option<OcrResult>, String> {
        if cancel.load(Ordering::SeqCst) {
            return Err("ocr-cancelled".into());
        }
        let _com = ComGuard::enter();
        let started = Instant::now();
        let available = list_languages();
        if available.is_empty() {
            return Ok(None);
        }

        let (engine, used_tag) = if langs.is_empty() {
            let Ok(engine) = OcrEngine::TryCreateFromUserProfileLanguages() else {
                return Ok(None);
            };
            let tag = engine
                .RecognizerLanguage()
                .ok()
                .and_then(|l| l.LanguageTag().ok())
                .map(|t| t.to_string())
                .unwrap_or_default();
            (engine, tag)
        } else {
            let Some(chosen) = select_winrt_language(langs, &available) else {
                return Ok(None);
            };
            let Ok(language) = Language::CreateLanguage(&HSTRING::from(chosen.as_str())) else {
                return Ok(None);
            };
            let Ok(engine) = OcrEngine::TryCreateFromLanguage(&language) else {
                return Ok(None);
            };
            (engine, chosen)
        };

        let Ok(stream) = InMemoryRandomAccessStream::new() else {
            return Ok(None);
        };
        let Ok(output) = stream.GetOutputStreamAt(0) else {
            return Ok(None);
        };
        let Ok(writer) = DataWriter::CreateDataWriter(&output) else {
            return Ok(None);
        };
        if writer.WriteBytes(png_bytes).is_err() {
            return Ok(None);
        }
        if writer.StoreAsync().and_then(|op| op.get()).is_err() {
            return Ok(None);
        }
        let _ = writer.FlushAsync().and_then(|op| op.get());
        let _ = writer.DetachStream();
        if stream.Seek(0).is_err() {
            return Ok(None);
        }

        let Ok(decoder) = BitmapDecoder::CreateAsync(&stream).and_then(|op| op.get()) else {
            return Ok(None);
        };
        let Ok(width) = decoder.PixelWidth() else {
            return Ok(None);
        };
        let Ok(height) = decoder.PixelHeight() else {
            return Ok(None);
        };
        let max_dim = OcrEngine::MaxImageDimension().unwrap_or(2600);
        if width == 0 || height == 0 || width > max_dim || height > max_dim {
            return Ok(None);
        }

        if cancel.load(Ordering::SeqCst) {
            return Err("ocr-cancelled".into());
        }

        let Ok(raw_bitmap) = decoder.GetSoftwareBitmapAsync().and_then(|op| op.get()) else {
            return Ok(None);
        };
        let bitmap = match raw_bitmap.BitmapPixelFormat() {
            Ok(BitmapPixelFormat::Bgra8) => raw_bitmap,
            Ok(_) => match SoftwareBitmap::Convert(&raw_bitmap, BitmapPixelFormat::Bgra8) {
                Ok(converted) => converted,
                Err(_) => return Ok(None),
            },
            Err(_) => return Ok(None),
        };

        if cancel.load(Ordering::SeqCst) {
            return Err("ocr-cancelled".into());
        }

        let Ok(winrt_res) = engine.RecognizeAsync(&bitmap).and_then(|op| op.get()) else {
            return Ok(None);
        };

        if cancel.load(Ordering::SeqCst) {
            return Err("ocr-cancelled".into());
        }

        let Ok(lines_view) = winrt_res.Lines() else {
            return Ok(None);
        };
        let line_count = lines_view.Size().unwrap_or(0);
        let mut lines = Vec::with_capacity(line_count as usize);
        let mut text_parts = Vec::with_capacity(line_count as usize);

        for i in 0..line_count {
            let Ok(line) = lines_view.GetAt(i) else {
                continue;
            };
            let mut words = Vec::new();
            if let Ok(words_view) = line.Words() {
                let word_count = words_view.Size().unwrap_or(0);
                for j in 0..word_count {
                    if let Ok(word) = words_view.GetAt(j) {
                        if let (Ok(w_text), Ok(rect)) = (word.Text(), word.BoundingRect()) {
                            words.push((
                                w_text.to_string(),
                                f64::from(rect.X),
                                f64::from(rect.Y),
                                f64::from(rect.Width),
                                f64::from(rect.Height),
                            ));
                        }
                    }
                }
            }
            if let Some(ocr_line) = assemble_winrt_line(&words) {
                text_parts.push(ocr_line.text.clone());
                lines.push(ocr_line);
            } else if let Ok(fallback_text) = line.Text() {
                let trimmed = fallback_text.to_string().trim().to_string();
                if !trimmed.is_empty() {
                    text_parts.push(trimmed);
                }
            }
        }

        let joined = text_parts.join("\n");
        let is_empty = joined.trim().is_empty();
        let paragraphs = group_ocr_lines_into_paragraphs(&lines);
        let (class, final_text, char_len, observation_count) = if is_empty {
            ("no_text".to_string(), String::new(), 0, 0)
        } else {
            (
                "ok".to_string(),
                joined.clone(),
                joined.chars().count(),
                if lines.is_empty() {
                    1
                } else {
                    lines.len() as u32
                },
            )
        };

        Ok(Some(OcrResult {
            ok: true,
            class,
            text: final_text,
            lines,
            paragraphs,
            char_len,
            observation_count,
            used_languages: if used_tag.is_empty() {
                Vec::new()
            } else {
                vec![used_tag]
            },
            supported: available,
            image_width: width,
            image_height: height,
            error: None,
            helper_path: "windows-winrt-ocr".to_string(),
            duration_ms: started.elapsed().as_millis() as u64,
        }))
    }
}

/// 优先使用 Windows 系统原生 WinRT OCR（内存解码、零子进程），不可用时自动回退随包离线 Tesseract。
pub fn recognize_data_url_fast(
    data_url: &str,
    langs: &[String],
    cancel: Arc<AtomicBool>,
) -> Result<OcrResult, String> {
    if cancel.load(Ordering::SeqCst) {
        return Err("ocr-cancelled".into());
    }
    let bytes = decode_png_data_url(data_url)?;
    #[cfg(target_os = "windows")]
    {
        if let Some(result) = winrt_ocr::recognize_png_bytes(&bytes, langs, &cancel)? {
            return Ok(result);
        }
    }
    let dir = std::env::temp_dir().join("lexhalo-capture");
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let path = dir.join(format!("crop-{}.png", uuid_like()));
    fs::write(&path, bytes).map_err(|error| error.to_string())?;
    let result = recognize_image_cancellable_with_config(
        path.to_str().ok_or("invalid crop path")?,
        langs,
        cancel,
        None,
        &WindowsOcrConfig::default(),
    );
    let _ = fs::remove_file(&path);
    result
}

/// 识别指定路径图片（默认配置与真实进程调度，无 pid_slot 时优先尝试系统 WinRT OCR）。
pub fn recognize_image_cancellable_reporting_pid(
    path: &str,
    langs: &[String],
    cancel: Arc<AtomicBool>,
    pid_slot: Option<Arc<HelperOwnership>>,
) -> Result<OcrResult, String> {
    #[cfg(target_os = "windows")]
    if pid_slot.is_none() {
        if let Ok(bytes) = fs::read(path) {
            if let Some(result) = winrt_ocr::recognize_png_bytes(&bytes, langs, &cancel)? {
                return Ok(result);
            }
        }
    }
    recognize_image_cancellable_with_config(
        path,
        langs,
        cancel,
        pid_slot,
        &WindowsOcrConfig::default(),
    )
}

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

/// 解析 data URL 并识别，沿用 LexHalo 的 session 与任务契约。
pub fn recognize_data_url_with_config(
    data_url: &str,
    langs: &[String],
    intent: String,
    request_id: u64,
    session_id: u64,
    run_id: u64,
    cancel: Arc<AtomicBool>,
    config: &WindowsOcrConfig,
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

    let decode_result = (|| -> Result<OcrResult, String> {
        let bytes = decode_png_data_url(data_url)?;
        let dir = std::env::temp_dir().join("lexhalo-capture");
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        let path = dir.join(format!("crop-{}.png", uuid_like()));
        fs::write(&path, bytes).map_err(|error| error.to_string())?;
        let result = recognize_image_cancellable_with_config(
            path.to_str().ok_or("invalid crop path")?,
            langs,
            cancel.clone(),
            None,
            config,
        );
        let _ = fs::remove_file(&path);
        result
    })();

    match decode_result {
        Ok(result) => {
            if cancel.load(Ordering::SeqCst) {
                OcrFinished {
                    session_id,
                    request_id,
                    run_id,
                    intent,
                    ok: false,
                    class: "cancelled".into(),
                    text: String::new(),
                    error: Some("ocr-cancelled".into()),
                    source: "local-native".into(),
                }
            } else {
                OcrFinished {
                    session_id,
                    request_id,
                    run_id,
                    intent,
                    ok: result.ok,
                    class: result.class,
                    text: result.text,
                    error: result.error,
                    source: "local-native".into(),
                }
            }
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Mutex;

    static NEXT_ENGINE_ID: AtomicUsize = AtomicUsize::new(0);

    struct MockRunner {
        handler:
            Box<dyn Fn(HelperSpec, Arc<AtomicBool>) -> Result<HelperOutput, String> + Send + Sync>,
    }

    impl OcrProcessRunner for MockRunner {
        fn run(
            &self,
            spec: HelperSpec,
            cancel: Arc<AtomicBool>,
            _pid_slot: Option<Arc<HelperOwnership>>,
        ) -> Result<HelperOutput, String> {
            (self.handler)(spec, cancel)
        }
    }

    fn setup_fake_engine(langs: &[&str]) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "lexhalo-win-ocr-{}-{}",
            uuid_like(),
            NEXT_ENGINE_ID.fetch_add(1, Ordering::Relaxed)
        ));
        let tessdata = dir.join(TESSDATA_DIR);
        fs::create_dir_all(&tessdata).expect("create tessdata dir");
        let exe = dir.join(TESSERACT_EXE);
        fs::write(&exe, b"mock-tesseract-binary").expect("write mock exe");

        for lang in langs {
            let file = tessdata.join(format!("{lang}.traineddata"));
            fs::write(&file, b"mock-traineddata").expect("write traineddata");
        }

        let img = dir.join("test.png");
        fs::write(&img, b"fake-png-content").expect("write test png");

        (dir, img)
    }

    #[test]
    fn test_windows_ocr_no_resources() {
        let non_existent = std::env::temp_dir().join(format!("no-ocr-dir-{}", uuid_like()));
        let detected = list_ocr_languages_in(Some(&non_existent)).expect("probe should not panic");
        assert!(
            detected.is_empty(),
            "缺失资源时语言列表应为空，实际为: {:?}",
            detected
        );

        let cancel = Arc::new(AtomicBool::new(false));
        let config = WindowsOcrConfig {
            engine_dir: Some(non_existent),
            runner: None,
        };

        let err = recognize_image_cancellable_with_config(
            "/tmp/fake.png",
            &[],
            cancel.clone(),
            None,
            &config,
        )
        .unwrap_err();
        assert_eq!(err, "当前 Windows 版本暂不支持本机文字识别");

        let valid_data_url = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        let finished = recognize_data_url_with_config(
            valid_data_url,
            &[],
            "test_no_resources".into(),
            1,
            2,
            3,
            cancel,
            &config,
        );
        assert!(!finished.ok);
        assert_eq!(finished.class, "error");
        assert_eq!(finished.text, "");
        assert_eq!(
            finished.error.as_deref(),
            Some("当前 Windows 版本暂不支持本机文字识别")
        );
    }

    #[test]
    fn test_windows_ocr_only_one_language() {
        let (engine_dir, img) = setup_fake_engine(&["eng"]);
        let detected = list_ocr_languages_in(Some(&engine_dir)).expect("probe single language dir");
        assert_eq!(detected, vec!["eng".to_string()]);

        let recorded_args = Arc::new(Mutex::new(Vec::new()));
        let rec = recorded_args.clone();
        let runner = Arc::new(MockRunner {
            handler: Box::new(move |spec, _cancel| {
                *rec.lock().unwrap() = spec.args;
                Ok(HelperOutput {
                    stdout: b"Hello single lang\n".to_vec(),
                    stderr: Vec::new(),
                    status: Some(0),
                    timed_out: false,
                    cancelled: false,
                    truncated: false,
                    reaped: true,
                    pid: Some(100),
                })
            }),
        });

        let config = WindowsOcrConfig {
            engine_dir: Some(engine_dir.clone()),
            runner: Some(runner),
        };

        let err = recognize_image_cancellable_with_config(
            img.to_str().unwrap(),
            &["chi_sim".into()],
            Arc::new(AtomicBool::new(false)),
            None,
            &config,
        )
        .unwrap_err();
        assert!(err.contains("指定的识别语言未随包提供或不可用"));
        assert!(err.contains("chi_sim"));

        let err_mixed = recognize_image_cancellable_with_config(
            img.to_str().unwrap(),
            &["zh-Hans".into(), "en".into()],
            Arc::new(AtomicBool::new(false)),
            None,
            &config,
        )
        .unwrap_err();
        assert!(err_mixed.contains("指定的识别语言未随包提供或不可用"));
        assert!(err_mixed.contains("zh-Hans"));

        let res = recognize_image_cancellable_with_config(
            img.to_str().unwrap(),
            &["eng".into()],
            Arc::new(AtomicBool::new(false)),
            None,
            &config,
        )
        .expect("recognition with existing single language");
        assert!(res.ok);
        assert_eq!(res.class, "ok");
        assert_eq!(res.used_languages, vec!["eng"]);
        assert_eq!(res.supported, vec!["eng"]);

        let args = recorded_args.lock().unwrap().clone();
        assert!(args.contains(&"-l".to_string()));
        let l_index = args.iter().position(|r| r == "-l").unwrap();
        assert_eq!(args[l_index + 1], "eng");

        let _ = fs::remove_dir_all(&engine_dir);
    }

    #[test]
    fn test_windows_ocr_language_mappings_and_mixed_contract() {
        let (engine_dir, img) = setup_fake_engine(&["chi_sim", "chi_tra", "eng", "jpn", "kor"]);
        let runner = Arc::new(MockRunner {
            handler: Box::new(|_spec, _cancel| {
                Ok(HelperOutput {
                    stdout: b"multilingual text\n".to_vec(),
                    stderr: Vec::new(),
                    status: Some(0),
                    timed_out: false,
                    cancelled: false,
                    truncated: false,
                    reaped: true,
                    pid: Some(150),
                })
            }),
        });
        let config = WindowsOcrConfig {
            engine_dir: Some(engine_dir.clone()),
            runner: Some(runner),
        };

        // 1. 中英混合 (zh-Hans-CN + en-US) 映射至 chi_sim + eng
        let res_zh_en = recognize_image_cancellable_with_config(
            img.to_str().unwrap(),
            &["zh-Hans-CN".into(), "en-US".into()],
            Arc::new(AtomicBool::new(false)),
            None,
            &config,
        )
        .expect("zh-Hans + en should succeed");
        assert_eq!(res_zh_en.used_languages, vec!["chi_sim", "eng"]);

        // 2. 繁体中文映射至 chi_tra
        let res_tra = recognize_image_cancellable_with_config(
            img.to_str().unwrap(),
            &["zh-Hant".into()],
            Arc::new(AtomicBool::new(false)),
            None,
            &config,
        )
        .expect("zh-Hant should map to chi_tra");
        assert_eq!(res_tra.used_languages, vec!["chi_tra"]);

        // 3. 日文与韩文映射
        let res_ja = recognize_image_cancellable_with_config(
            img.to_str().unwrap(),
            &["ja-JP".into()],
            Arc::new(AtomicBool::new(false)),
            None,
            &config,
        )
        .expect("ja-JP should map to jpn");
        assert_eq!(res_ja.used_languages, vec!["jpn"]);

        let res_ko = recognize_image_cancellable_with_config(
            img.to_str().unwrap(),
            &["ko-KR".into()],
            Arc::new(AtomicBool::new(false)),
            None,
            &config,
        )
        .expect("ko-KR should map to kor");
        assert_eq!(res_ko.used_languages, vec!["kor"]);

        // 4. 混合语言中缺失任一项时不静默丢弃，显式报错
        let err_missing = recognize_image_cancellable_with_config(
            img.to_str().unwrap(),
            &["en".into(), "fra".into()],
            Arc::new(AtomicBool::new(false)),
            None,
            &config,
        )
        .unwrap_err();
        assert!(err_missing.contains("指定的识别语言未随包提供或不可用"));
        assert!(err_missing.contains("fra"));

        let _ = fs::remove_dir_all(&engine_dir);
    }

    #[test]
    fn test_windows_ocr_recognition_success() {
        let (engine_dir, img) = setup_fake_engine(&["chi_sim", "eng"]);
        let runner = Arc::new(MockRunner {
            handler: Box::new(|_spec, _cancel| {
                Ok(HelperOutput {
                    stdout: "测试成功识别 123\n".as_bytes().to_vec(),
                    stderr: Vec::new(),
                    status: Some(0),
                    timed_out: false,
                    cancelled: false,
                    truncated: false,
                    reaped: true,
                    pid: Some(200),
                })
            }),
        });

        let config = WindowsOcrConfig {
            engine_dir: Some(engine_dir.clone()),
            runner: Some(runner),
        };

        let cancel = Arc::new(AtomicBool::new(false));
        let valid_data_url = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        let finished = recognize_data_url_with_config(
            valid_data_url,
            &["zh-Hans".into(), "en".into()],
            "intent_success".into(),
            10,
            20,
            30,
            cancel,
            &config,
        );

        assert!(finished.ok, "finished={finished:?}");
        assert_eq!(finished.class, "ok");
        assert!(finished.text.contains("测试成功识别 123"));
        assert!(finished.error.is_none());
        assert_eq!(finished.intent, "intent_success");
        assert_eq!(finished.session_id, 20);
        assert_eq!(finished.request_id, 10);
        assert_eq!(finished.run_id, 30);

        let runner_blank = Arc::new(MockRunner {
            handler: Box::new(|_spec, _cancel| {
                Ok(HelperOutput {
                    stdout: b"   \r\n\t  ".to_vec(),
                    stderr: Vec::new(),
                    status: Some(0),
                    timed_out: false,
                    cancelled: false,
                    truncated: false,
                    reaped: true,
                    pid: Some(201),
                })
            }),
        });
        let config_blank = WindowsOcrConfig {
            engine_dir: Some(engine_dir.clone()),
            runner: Some(runner_blank),
        };
        let blank_res = recognize_image_cancellable_with_config(
            img.to_str().unwrap(),
            &[],
            Arc::new(AtomicBool::new(false)),
            None,
            &config_blank,
        )
        .expect("blank recognition ok");
        assert!(blank_res.ok);
        assert_eq!(blank_res.class, "no_text");
        assert_eq!(blank_res.char_len, 0);
        assert_eq!(blank_res.text, "");

        let _ = fs::remove_dir_all(&engine_dir);
    }

    #[test]
    fn test_windows_ocr_recognition_failure() {
        let (engine_dir, img) = setup_fake_engine(&["eng"]);
        let runner_err = Arc::new(MockRunner {
            handler: Box::new(|_spec, _cancel| {
                Ok(HelperOutput {
                    stdout: Vec::new(),
                    stderr: b"Error in pixReadStream\n".to_vec(),
                    status: Some(1),
                    timed_out: false,
                    cancelled: false,
                    truncated: false,
                    reaped: true,
                    pid: Some(301),
                })
            }),
        });

        let config_err = WindowsOcrConfig {
            engine_dir: Some(engine_dir.clone()),
            runner: Some(runner_err),
        };

        let err = recognize_image_cancellable_with_config(
            img.to_str().unwrap(),
            &[],
            Arc::new(AtomicBool::new(false)),
            None,
            &config_err,
        )
        .unwrap_err();
        assert!(err.contains("本机文字识别失败"));
        assert!(err.contains("Error in pixReadStream"));
        assert_ne!(err, "当前 Windows 版本暂不支持本机文字识别");

        let runner_timeout = Arc::new(MockRunner {
            handler: Box::new(|_spec, _cancel| {
                Ok(HelperOutput {
                    stdout: Vec::new(),
                    stderr: Vec::new(),
                    status: None,
                    timed_out: true,
                    cancelled: false,
                    truncated: false,
                    reaped: true,
                    pid: Some(302),
                })
            }),
        });
        let config_timeout = WindowsOcrConfig {
            engine_dir: Some(engine_dir.clone()),
            runner: Some(runner_timeout),
        };
        let err_timeout = recognize_image_cancellable_with_config(
            img.to_str().unwrap(),
            &[],
            Arc::new(AtomicBool::new(false)),
            None,
            &config_timeout,
        )
        .unwrap_err();
        assert!(err_timeout.contains("超时"));

        let runner_trunc = Arc::new(MockRunner {
            handler: Box::new(|_spec, _cancel| {
                Ok(HelperOutput {
                    stdout: Vec::new(),
                    stderr: Vec::new(),
                    status: Some(0),
                    timed_out: false,
                    cancelled: false,
                    truncated: true,
                    reaped: true,
                    pid: Some(303),
                })
            }),
        });
        let config_trunc = WindowsOcrConfig {
            engine_dir: Some(engine_dir.clone()),
            runner: Some(runner_trunc),
        };
        let err_trunc = recognize_image_cancellable_with_config(
            img.to_str().unwrap(),
            &[],
            Arc::new(AtomicBool::new(false)),
            None,
            &config_trunc,
        )
        .unwrap_err();
        assert!(err_trunc.contains("超出大小限制"));

        let _ = fs::remove_dir_all(&engine_dir);
    }

    #[test]
    fn test_windows_ocr_cancellation_does_not_return_text() {
        let (engine_dir, img) = setup_fake_engine(&["eng"]);

        // 1. 预先取消
        let pre_cancelled = Arc::new(AtomicBool::new(true));
        let runner = Arc::new(MockRunner {
            handler: Box::new(|_spec, _cancel| {
                panic!("已取消任务不应触发子进程");
            }),
        });
        let config = WindowsOcrConfig {
            engine_dir: Some(engine_dir.clone()),
            runner: Some(runner),
        };

        let err = recognize_image_cancellable_with_config(
            img.to_str().unwrap(),
            &[],
            pre_cancelled.clone(),
            None,
            &config,
        )
        .unwrap_err();
        assert_eq!(err, "ocr-cancelled");

        let valid_data_url = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        let finished = recognize_data_url_with_config(
            valid_data_url,
            &[],
            "intent_cancelled".into(),
            77,
            88,
            99,
            pre_cancelled,
            &config,
        );
        assert!(!finished.ok);
        assert_eq!(finished.class, "cancelled");
        assert_eq!(finished.text, "");

        // 2. 运行期间取消，子进程返回时即便有残存文本，也不得作为成功文本返回
        let mid_cancel = Arc::new(AtomicBool::new(false));
        let flag = mid_cancel.clone();
        let runner_cancelling = Arc::new(MockRunner {
            handler: Box::new(move |_spec, cancel| {
                flag.store(true, Ordering::SeqCst);
                cancel.store(true, Ordering::SeqCst);
                Ok(HelperOutput {
                    stdout: b"Leaked text after cancellation\n".to_vec(),
                    stderr: Vec::new(),
                    status: None,
                    timed_out: false,
                    cancelled: true,
                    truncated: false,
                    reaped: true,
                    pid: Some(404),
                })
            }),
        });
        let config_cancelling = WindowsOcrConfig {
            engine_dir: Some(engine_dir.clone()),
            runner: Some(runner_cancelling),
        };

        let finished_mid = recognize_data_url_with_config(
            valid_data_url,
            &[],
            "intent_mid_cancel".into(),
            101,
            102,
            103,
            mid_cancel,
            &config_cancelling,
        );
        assert!(!finished_mid.ok);
        assert_eq!(finished_mid.class, "cancelled");
        assert_eq!(finished_mid.text, "");
        assert_ne!(finished_mid.text, "Leaked text after cancellation\n");

        let _ = fs::remove_dir_all(&engine_dir);
    }

    #[test]
    fn test_select_winrt_language_prioritizes_cjk_and_falls_back_when_missing() {
        let zh_and_en = vec!["en-US".to_string(), "zh-Hans-CN".to_string()];
        assert_eq!(
            select_winrt_language(&["zh-Hans".into(), "en-US".into()], &zh_and_en).as_deref(),
            Some("zh-Hans-CN")
        );
        assert_eq!(
            select_winrt_language(&["en-US".into()], &zh_and_en).as_deref(),
            Some("en-US")
        );

        let en_only = vec!["en-US".to_string()];
        assert_eq!(
            select_winrt_language(&["zh-Hans".into(), "en-US".into()], &en_only),
            None
        );
        assert_eq!(
            select_winrt_language(&["en".into()], &en_only).as_deref(),
            Some("en-US")
        );
        assert_eq!(select_winrt_language(&[], &zh_and_en), None);
    }

    #[test]
    fn test_assemble_winrt_line_removes_cjk_inter_char_spaces_and_unions_quad() {
        let words = vec![
            ("你".to_string(), 10.0, 20.0, 14.0, 18.0),
            ("好".to_string(), 26.0, 20.0, 14.0, 18.0),
            ("Hello".to_string(), 44.0, 19.0, 42.0, 19.0),
            ("世界".to_string(), 90.0, 20.0, 28.0, 18.0),
        ];
        let line = assemble_winrt_line(&words).expect("assembled line");
        assert_eq!(line.text, "你好 Hello 世界");
        assert_eq!(line.quad[0], [10.0, 19.0]);
        assert_eq!(line.quad[2], [118.0, 38.0]);
        assert!(assemble_winrt_line(&[]).is_none());
    }
}
