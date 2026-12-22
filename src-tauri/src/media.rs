//! Media, Clipboard and QR Service (EXP-02 Work Package C).
//!
//! Provides normalized local image import (PNG/JPEG/WebP to PNG),
//! clipboard text reading/writing, clipboard image reading, and QR code recognition.

use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024; // 20 MiB
pub const MAX_PIXELS: u64 = 40_000_000; // 40 MP
pub const MAX_BATCH_IMAGES: usize = 20;
pub const MAX_BATCH_BYTES: u64 = 100 * 1024 * 1024; // 100 MiB
pub const MAX_SINGLE_OUTPUT_BYTES: usize = 30 * 1024 * 1024; // 30 MiB
pub const MAX_BATCH_OUTPUT_BYTES: u64 = 120 * 1024 * 1024; // 120 MiB

#[derive(Debug, Clone, Copy)]
pub struct BatchLimits {
    pub max_batch_images: usize,
    pub max_image_bytes: usize,
    pub max_batch_bytes: u64,
    pub max_single_output_bytes: usize,
    pub max_batch_output_bytes: u64,
}

pub const DEFAULT_BATCH_LIMITS: BatchLimits = BatchLimits {
    max_batch_images: MAX_BATCH_IMAGES,
    max_image_bytes: MAX_IMAGE_BYTES,
    max_batch_bytes: MAX_BATCH_BYTES,
    max_single_output_bytes: MAX_SINGLE_OUTPUT_BYTES,
    max_batch_output_bytes: MAX_BATCH_OUTPUT_BYTES,
};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedImage {
    pub image_data_url: String,
    pub width: u32,
    pub height: u32,
    pub mime_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QrResult {
    pub values: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SupportedImageFormat {
    Png,
    Jpeg,
    Webp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImageHeaderInfo {
    pub format: SupportedImageFormat,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

/// Sanitize diagnostic text to avoid leaking sensitive image base64,
/// clipboard contents, or internal memory dumps.
pub fn sanitize_diag(msg: &str) -> String {
    let filtered: String = msg
        .chars()
        .filter(|c| c.is_alphanumeric() || c.is_whitespace() || ",.-_/:()[]{}\"'".contains(*c))
        .take(160)
        .collect();
    filtered.trim().to_string()
}

/// Validate image dimensions against 40MP and non-zero bounds.
pub fn validate_dimensions(width: u32, height: u32) -> Result<(), String> {
    if width == 0 || height == 0 {
        return Err("图片尺寸无效（宽或高为 0）".to_string());
    }
    let pixels = (width as u64) * (height as u64);
    if pixels > MAX_PIXELS {
        return Err("图片分辨率超限（最大支持 4000 万像素）".to_string());
    }
    Ok(())
}

/// Inspect header bytes before full decoding.
/// Rejects images over 20MiB, empty data, corrupted headers, or resolutions over 40MP.
pub fn inspect_image_header(bytes: &[u8]) -> Result<ImageHeaderInfo, String> {
    if bytes.is_empty() {
        return Err("图片数据为空".to_string());
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err("图片大小超限（最大支持 20MiB）".to_string());
    }

    // 1. PNG: 89 50 4E 47 0D 0A 1A 0A
    if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        let (width, height) = parse_png_dimensions(bytes)?;
        return Ok(ImageHeaderInfo {
            format: SupportedImageFormat::Png,
            width,
            height,
        });
    }

    // 2. JPEG: FF D8 FF
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        let (width, height) = parse_jpeg_dimensions(bytes)?;
        return Ok(ImageHeaderInfo {
            format: SupportedImageFormat::Jpeg,
            width,
            height,
        });
    }

    // 3. WebP: RIFF .... WEBP
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        let (width, height) = parse_webp_dimensions(bytes)?;
        return Ok(ImageHeaderInfo {
            format: SupportedImageFormat::Webp,
            width,
            height,
        });
    }

    Err("图片数据损坏或格式不受支持".to_string())
}

fn parse_png_dimensions(bytes: &[u8]) -> Result<(Option<u32>, Option<u32>), String> {
    if bytes.len() < 24 {
        return Err("图片数据损坏（PNG 头信息不完整）".to_string());
    }
    if &bytes[12..16] != b"IHDR" {
        return Err("图片数据损坏（缺少 IHDR 块）".to_string());
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    validate_dimensions(width, height)?;
    Ok((Some(width), Some(height)))
}

fn parse_jpeg_dimensions(bytes: &[u8]) -> Result<(Option<u32>, Option<u32>), String> {
    let mut i = 2;
    while i + 4 < bytes.len() {
        if bytes[i] != 0xFF {
            i += 1;
            continue;
        }
        let marker = bytes[i + 1];
        if marker == 0xD8 || marker == 0xD9 || marker == 0x00 || (0xD0..=0xD7).contains(&marker) {
            i += 2;
            continue;
        }
        let len = u16::from_be_bytes([bytes[i + 2], bytes[i + 3]]) as usize;
        let is_sof = matches!(
            marker,
            0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
        );
        if is_sof && len >= 7 && i + 9 <= bytes.len() {
            let height = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
            let width = u16::from_be_bytes([bytes[i + 7], bytes[i + 8]]) as u32;
            validate_dimensions(width, height)?;
            return Ok((Some(width), Some(height)));
        }
        if i + 2 + len > bytes.len() {
            break;
        }
        i += 2 + len;
    }
    Ok((None, None))
}

fn parse_webp_dimensions(bytes: &[u8]) -> Result<(Option<u32>, Option<u32>), String> {
    if bytes.len() < 16 {
        return Ok((None, None));
    }
    let chunk = &bytes[12..16];
    if chunk == b"VP8 " && bytes.len() >= 30 {
        let w = bytes[26] as u32 | ((bytes[27] as u32 & 0x3F) << 8);
        let h = bytes[28] as u32 | ((bytes[29] as u32 & 0x3F) << 8);
        validate_dimensions(w, h)?;
        return Ok((Some(w), Some(h)));
    } else if chunk == b"VP8L" && bytes.len() >= 25 {
        let b1 = bytes[21] as u32;
        let b2 = bytes[22] as u32;
        let b3 = bytes[23] as u32;
        let b4 = bytes[24] as u32;
        let w = 1 + (b1 | ((b2 & 0x3F) << 8));
        let h = 1 + ((b2 >> 6) | (b3 << 2) | ((b4 & 0xF) << 10));
        validate_dimensions(w, h)?;
        return Ok((Some(w), Some(h)));
    } else if chunk == b"VP8X" && bytes.len() >= 30 {
        let w = 1 + (bytes[24] as u32 | ((bytes[25] as u32) << 8) | ((bytes[26] as u32) << 16));
        let h = 1 + (bytes[27] as u32 | ((bytes[28] as u32) << 8) | ((bytes[29] as u32) << 16));
        validate_dimensions(w, h)?;
        return Ok((Some(w), Some(h)));
    }
    Ok((None, None))
}

/// Extract bytes from a data URL or raw base64 string.
pub fn extract_base64_payload(data_url: &str) -> Result<Vec<u8>, String> {
    let trimmed = data_url.trim();
    if trimmed.is_empty() {
        return Err("图片数据为空".to_string());
    }
    let payload = if let Some((_, data)) = trimmed.split_once(";base64,") {
        data.trim()
    } else if let Some(stripped) = trimmed.strip_prefix("data:") {
        if let Some((_, data)) = stripped.split_once(',') {
            data.trim()
        } else {
            stripped.trim()
        }
    } else {
        trimmed
    };
    if payload.is_empty() {
        return Err("图片数据为空".to_string());
    }
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|e| format!("Base64 解码失败: {e}"))
}

// ---------------------------------------------------------------------------
// Commands (Asynchronous to avoid blocking UI thread)
// ---------------------------------------------------------------------------

/// Synchronous core implementation for normalizing an imported image.
pub fn normalize_import_image_sync(data_url: &str) -> Result<NormalizedImage, String> {
    let bytes = extract_base64_payload(data_url)?;
    inspect_image_header(&bytes)?;

    #[cfg(target_os = "macos")]
    {
        normalize_import_image_macos(&bytes)
    }

    #[cfg(target_os = "windows")]
    {
        normalize_import_image_windows(&bytes)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Err("当前操作系统不支持图片导入处理".to_string())
    }
}

/// Normalize an imported image (PNG, JPEG, WebP) into standard PNG format.
#[allow(dead_code)]
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn normalize_import_image(data_url: String) -> Result<NormalizedImage, String> {
    #[cfg(feature = "desktop")]
    {
        tauri::async_runtime::spawn_blocking(move || normalize_import_image_sync(&data_url))
            .await
            .map_err(|e| format!("执行异步图片规范化失败: {e}"))?
    }
    #[cfg(not(feature = "desktop"))]
    {
        normalize_import_image_sync(&data_url)
    }
}

/// Synchronous core implementation for reading clipboard image.
pub fn read_clipboard_image_sync() -> Result<NormalizedImage, String> {
    #[cfg(target_os = "macos")]
    {
        read_clipboard_image_macos(None)
    }

    #[cfg(target_os = "windows")]
    {
        read_clipboard_image_windows()
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Err("当前操作系统不支持剪贴板图片读取".to_string())
    }
}

/// Read image from the system clipboard and return normalized PNG metadata.
#[allow(dead_code)]
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn read_clipboard_image() -> Result<NormalizedImage, String> {
    #[cfg(feature = "desktop")]
    {
        tauri::async_runtime::spawn_blocking(read_clipboard_image_sync)
            .await
            .map_err(|e| format!("执行异步剪贴板图片读取失败: {e}"))?
    }
    #[cfg(not(feature = "desktop"))]
    {
        read_clipboard_image_sync()
    }
}

/// Synchronous core implementation for reading clipboard text.
pub fn read_clipboard_text_sync() -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        read_clipboard_text_macos(None)
    }

    #[cfg(target_os = "windows")]
    {
        read_clipboard_text_windows()
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Err("当前操作系统不支持剪贴板文本读取".to_string())
    }
}

/// Read plain text from the system clipboard without triggering simulated keypresses.
#[allow(dead_code)]
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn read_clipboard_text() -> Result<String, String> {
    #[cfg(feature = "desktop")]
    {
        tauri::async_runtime::spawn_blocking(read_clipboard_text_sync)
            .await
            .map_err(|e| format!("执行异步剪贴板文本读取失败: {e}"))?
    }
    #[cfg(not(feature = "desktop"))]
    {
        read_clipboard_text_sync()
    }
}

/// Synchronous core implementation for writing clipboard text.
pub fn write_clipboard_text_sync(text: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        write_clipboard_text_macos(text, None)
    }

    #[cfg(target_os = "windows")]
    {
        write_clipboard_text_windows(text)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = text;
        Err("当前操作系统不支持剪贴板文本写入".to_string())
    }
}

/// Save a text file through the native save dialog. Used by subtitle export.
#[allow(dead_code)]
#[cfg_attr(feature = "desktop", tauri::command)]
pub fn save_desktop_text_file(contents: String, file_name: String) -> Result<String, String> {
    #[cfg(feature = "desktop")]
    {
        let path = rfd::FileDialog::new()
            .set_file_name(&file_name)
            .save_file()
            .ok_or_else(|| "已取消保存".to_string())?;
        std::fs::write(&path, contents.as_bytes())
            .map_err(|error| format!("无法保存文件：{error}"))?;
        Ok(path.display().to_string())
    }
    #[cfg(not(feature = "desktop"))]
    {
        let _ = (contents, file_name);
        Err("请在桌面应用中保存文件".into())
    }
}

/// Write plain text to the system clipboard.
#[allow(dead_code)]
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn write_clipboard_text(text: String) -> Result<(), String> {
    #[cfg(feature = "desktop")]
    {
        tauri::async_runtime::spawn_blocking(move || write_clipboard_text_sync(&text))
            .await
            .map_err(|e| format!("执行异步剪贴板文本写入失败: {e}"))?
    }
    #[cfg(not(feature = "desktop"))]
    {
        write_clipboard_text_sync(&text)
    }
}

pub fn normalize_import_image_bytes(bytes: &[u8]) -> Result<NormalizedImage, String> {
    #[cfg(target_os = "macos")]
    {
        normalize_import_image_macos(bytes)
    }
    #[cfg(target_os = "windows")]
    {
        normalize_import_image_windows(bytes)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = bytes;
        Err("当前操作系统不支持图片导入".to_string())
    }
}

/// Process image readers with strict single/cumulative input and output limits.
pub fn process_image_readers_with_limits<R, F>(
    readers: Vec<(R, Option<u64>)>,
    limits: BatchLimits,
    mut normalize_fn: F,
) -> Result<Vec<NormalizedImage>, String>
where
    R: Read,
    F: FnMut(&[u8]) -> Result<NormalizedImage, String>,
{
    if readers.is_empty() {
        return Ok(Vec::new());
    }
    if readers.len() > limits.max_batch_images {
        return Err(format!("单次最多选择 {} 张图片", limits.max_batch_images));
    }

    let mut total_input_bytes: u64 = 0;
    let mut total_output_bytes: u64 = 0;
    let mut results = Vec::with_capacity(readers.len());

    for (mut reader, maybe_len) in readers {
        if let Some(len) = maybe_len {
            if len == 0 {
                return Err("所选图片文件为空".to_string());
            }
            if len > limits.max_image_bytes as u64 {
                let mib = limits.max_image_bytes / (1024 * 1024);
                return Err(format!("单个图片文件超过 {mib}MiB 大小限制"));
            }
        }

        // Bounded read with Read::take(max_image_bytes + 1) to prevent unbounded memory read.
        let mut buffer = Vec::new();
        let mut take_reader = (&mut reader).take(limits.max_image_bytes as u64 + 1);
        take_reader
            .read_to_end(&mut buffer)
            .map_err(|_| "读取图片文件数据失败".to_string())?;

        if buffer.is_empty() {
            return Err("所选图片文件为空".to_string());
        }
        if buffer.len() > limits.max_image_bytes {
            let mib = limits.max_image_bytes / (1024 * 1024);
            return Err(format!("单个图片文件超过 {mib}MiB 大小限制"));
        }

        total_input_bytes = total_input_bytes
            .checked_add(buffer.len() as u64)
            .ok_or_else(|| "所选图片总大小超限".to_string())?;

        if total_input_bytes > limits.max_batch_bytes {
            let mib = limits.max_batch_bytes / (1024 * 1024);
            return Err(format!("所选图片总大小超过 {mib}MiB 限制"));
        }

        inspect_image_header(&buffer)?;

        let normalized = normalize_fn(&buffer)?;
        let output_bytes = normalized.image_data_url.len();

        if output_bytes > limits.max_single_output_bytes {
            let mib = limits.max_single_output_bytes / (1024 * 1024);
            return Err(format!("单个图片规范化输出超过 {mib}MiB 限制"));
        }

        total_output_bytes = total_output_bytes
            .checked_add(output_bytes as u64)
            .ok_or_else(|| "图片规范化总大小超限".to_string())?;

        if total_output_bytes > limits.max_batch_output_bytes {
            let mib = limits.max_batch_output_bytes / (1024 * 1024);
            return Err(format!("所选图片规范化总大小超过 {mib}MiB 限制"));
        }

        results.push(normalized);
    }

    Ok(results)
}

/// Validate paths and read normalized images from multiple files with custom limits.
pub fn process_selected_image_paths_with_limits(
    paths: Vec<PathBuf>,
    limits: BatchLimits,
) -> Result<Vec<NormalizedImage>, String> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    if paths.len() > limits.max_batch_images {
        return Err(format!("单次最多选择 {} 张图片", limits.max_batch_images));
    }

    let mut readers = Vec::with_capacity(paths.len());
    for path in paths {
        let file = std::fs::File::open(&path).map_err(|_| "无法读取所选图片文件".to_string())?;
        let meta = file
            .metadata()
            .map_err(|_| "无法读取所选文件信息".to_string())?;
        if !meta.is_file() {
            return Err("所选项目包含非普通文件".to_string());
        }
        readers.push((file, Some(meta.len())));
    }

    process_image_readers_with_limits(readers, limits, normalize_import_image_bytes)
}

/// Validate paths and read normalized images from multiple files.
/// File size is checked before reading into memory; non-regular files, corrupted headers,
/// oversized files (>20MiB single, >100MiB total, >20 items) are rejected.
/// Cancelled picker returns empty vector without error.
/// Diagnostic messages do not leak sensitive file paths.
pub fn process_selected_image_paths(paths: Vec<PathBuf>) -> Result<Vec<NormalizedImage>, String> {
    process_selected_image_paths_with_limits(paths, DEFAULT_BATCH_LIMITS)
}

pub fn pick_import_images_sync() -> Result<Vec<NormalizedImage>, String> {
    #[cfg(feature = "desktop")]
    {
        let selected = rfd::FileDialog::new()
            .add_filter("图片文件", &["png", "jpg", "jpeg", "webp"])
            .pick_files();
        let Some(paths) = selected else {
            return Ok(Vec::new());
        };
        process_selected_image_paths(paths)
    }
    #[cfg(not(feature = "desktop"))]
    {
        Err("请在桌面应用中使用图片选择器".to_string())
    }
}

/// Pick multiple images using native file dialog and normalize to PNG.
#[allow(dead_code)]
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn pick_import_images(
    #[cfg(feature = "desktop")] window: tauri::WebviewWindow,
) -> Result<Vec<NormalizedImage>, String> {
    #[cfg(feature = "desktop")]
    {
        if window.label() != "main" {
            return Err("未授权的窗口调用图片选择器".to_string());
        }
        tauri::async_runtime::spawn_blocking(pick_import_images_sync)
            .await
            .map_err(|e| format!("执行图片选择器失败: {e}"))?
    }
    #[cfg(not(feature = "desktop"))]
    {
        Err("请在桌面应用中使用图片选择器".to_string())
    }
}

/// Synchronous core implementation for recognizing QR code.
pub fn recognize_qr_sync(image_data_url: &str) -> Result<QrResult, String> {
    let bytes = extract_base64_payload(image_data_url)?;
    inspect_image_header(&bytes)?;

    #[cfg(target_os = "macos")]
    {
        recognize_qr_macos(&bytes)
    }

    #[cfg(target_os = "windows")]
    {
        recognize_qr_windows(&bytes)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Err("当前操作系统不支持二维码识别".to_string())
    }
}

/// Recognize one or multiple QR codes in an image.
#[allow(dead_code)]
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn recognize_qr(image_data_url: String) -> Result<QrResult, String> {
    #[cfg(feature = "desktop")]
    {
        tauri::async_runtime::spawn_blocking(move || recognize_qr_sync(&image_data_url))
            .await
            .map_err(|e| format!("执行异步二维码识别失败: {e}"))?
    }
    #[cfg(not(feature = "desktop"))]
    {
        recognize_qr_sync(&image_data_url)
    }
}

// ---------------------------------------------------------------------------
// Cross-Platform Offline QR Execution (rqrr 0.11 + image 0.25 via desktop feature)
// ---------------------------------------------------------------------------

#[cfg(feature = "desktop")]
pub fn recognize_qr_offline(bytes: &[u8]) -> Result<QrResult, String> {
    use image::ImageReader;
    use image::Limits;
    use rqrr::PreparedImage;
    use std::io::Cursor;

    if bytes.is_empty() {
        return Err("图片数据为空".to_string());
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err("图片大小超限（最大支持 20MiB）".to_string());
    }

    let mut cursor = Cursor::new(bytes);
    let mut reader = ImageReader::new(&mut cursor)
        .with_guessed_format()
        .map_err(|e| format!("无法识别图片格式: {e}"))?;

    let mut limits = Limits::default();
    // Allow up to 256 MiB for uncompressed 40MP RGBA pixel buffer
    limits.max_alloc = Some(256 * 1024 * 1024);
    limits.max_image_width = Some(20_000);
    limits.max_image_height = Some(20_000);
    reader.limits(limits.clone());

    let (width, height) = reader
        .into_dimensions()
        .map_err(|e| format!("无法读取图片尺寸: {e}"))?;
    validate_dimensions(width, height)?;

    cursor.set_position(0);
    let mut decode_reader = ImageReader::new(&mut cursor)
        .with_guessed_format()
        .map_err(|e| format!("无法识别图片格式: {e}"))?;
    decode_reader.limits(limits);
    let dyn_img = decode_reader
        .decode()
        .map_err(|e| format!("图片解码失败: {e}"))?;
    let gray = dyn_img.into_luma8();

    let mut prepared = PreparedImage::prepare(gray);
    let grids = prepared.detect_grids();
    let mut values = Vec::new();
    for grid in grids {
        if let Ok((_meta, content)) = grid.decode() {
            values.push(content);
        }
    }

    Ok(QrResult { values })
}

#[allow(dead_code)]
#[cfg(not(feature = "desktop"))]
pub fn recognize_qr_offline(_bytes: &[u8]) -> Result<QrResult, String> {
    Err("离线二维码识别引擎尚未启用（需启用 desktop 功能以引入 rqrr 与 image 依赖）".to_string())
}

// ---------------------------------------------------------------------------
// macOS Native Helper Invocation (Secure paths, bounded IO, reaped child)
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
pub fn media_helper_path() -> Result<PathBuf, String> {
    // 1. Highest priority: executable sibling (production app bundle / install dir)
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            let sibling = parent.join("media-helper");
            if sibling.is_file() {
                return Ok(sibling);
            }
        }
    }

    // 2. Compile-time embedded path if set by build.rs
    if let Some(p) = option_env!("MEDIA_HELPER") {
        let path = PathBuf::from(p);
        if path.is_file() {
            return Ok(path);
        }
    }

    // 3. Trusted development locations relative to CARGO_MANIFEST_DIR or workspace
    let manifest_dir = option_env!("CARGO_MANIFEST_DIR")
        .map(PathBuf::from)
        .or_else(|| std::env::var("CARGO_MANIFEST_DIR").ok().map(PathBuf::from))
        .or_else(|| {
            if Path::new("src-tauri").is_dir() {
                Some(PathBuf::from("src-tauri"))
            } else if Path::new("native/media-helper.swift").is_file() {
                Some(PathBuf::from("."))
            } else {
                None
            }
        });

    if let Some(ref md) = manifest_dir {
        let dev_candidates = [
            md.join("binaries/media-helper-aarch64-apple-darwin"),
            md.join("binaries/media-helper-x86_64-apple-darwin"),
            md.join("target/debug/media-helper"),
            md.join("target/release/media-helper"),
        ];
        for candidate in dev_candidates {
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    // 4. In debug builds only: check MEDIA_HELPER env var as a last resort
    #[cfg(debug_assertions)]
    if let Ok(path) = std::env::var("MEDIA_HELPER") {
        let p = PathBuf::from(path);
        if p.is_file() {
            return Ok(p);
        }
    }

    Err("media-helper 未找到可信执行文件".to_string())
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
struct BoundedRunOutput {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    status: Option<i32>,
    timed_out: bool,
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn run_helper_bounded(
    program: &Path,
    args: &[&str],
    input: Option<&[u8]>,
    timeout: Duration,
    max_stdout: usize,
    max_stderr: usize,
) -> Result<BoundedRunOutput, String> {
    use std::io::{Read, Write};
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::thread;
    use std::time::Instant;

    let mut child = Command::new(program)
        .args(args)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动 media-helper 失败: {e}"))?;

    // Drain output while writing input; large image payloads can exceed pipe capacity.
    // The deadline includes stdin writes, not just the wait after them.
    let started = Instant::now();
    let mut stdin = child.stdin.take();
    let owned_input = input.map(<[u8]>::to_vec);
    let writer = thread::spawn(move || -> std::io::Result<()> {
        if let (Some(pipe), Some(bytes)) = (stdin.as_mut(), owned_input) {
            pipe.write_all(&bytes)?;
        }
        Ok(())
    });
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let (stdout_tx, stdout_rx) = mpsc::channel();
    let (stderr_tx, stderr_rx) = mpsc::channel();
    let overflow = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let read_output = |pipe: Option<std::process::ChildStdout>,
                       max: usize,
                       tx: mpsc::Sender<std::io::Result<Vec<u8>>>,
                       flag: std::sync::Arc<std::sync::atomic::AtomicBool>| {
        thread::spawn(move || {
            let mut buf = Vec::new();
            let result = if let Some(pipe) = pipe {
                pipe.take(max as u64 + 1).read_to_end(&mut buf).map(|_| ())
            } else {
                Ok(())
            };
            if buf.len() > max {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
            }
            let _ = tx.send(result.map(|_| buf));
        })
    };
    let t_stdout = read_output(stdout_pipe, max_stdout, stdout_tx, overflow.clone());
    let stderr_overflow = overflow.clone();
    let t_stderr = thread::spawn(move || {
        let mut buf = Vec::new();
        let result = if let Some(pipe) = stderr_pipe {
            pipe.take(max_stderr as u64 + 1)
                .read_to_end(&mut buf)
                .map(|_| ())
        } else {
            Ok(())
        };
        if buf.len() > max_stderr {
            stderr_overflow.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        let _ = stderr_tx.send(result.map(|_| buf));
    });
    let mut timed_out = false;
    let mut exit_code = None;
    loop {
        if overflow.load(std::sync::atomic::Ordering::SeqCst) || started.elapsed() > timeout {
            timed_out = started.elapsed() > timeout;
            let _ = child.kill();
            let _ = child.wait();
            break;
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code();
                break;
            }
            Ok(None) => thread::sleep(Duration::from_millis(10)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
    }
    let input_result = writer.join();
    let _ = t_stdout.join();
    let _ = t_stderr.join();
    if overflow.load(std::sync::atomic::Ordering::SeqCst) {
        return Err("原生图片进程输出超出大小限制".into());
    }
    if !timed_out && exit_code == Some(0) && !matches!(input_result, Ok(Ok(()))) {
        return Err("向原生图片进程写入数据失败".into());
    }
    let stdout = stdout_rx
        .recv()
        .map_err(|_| "读取原生图片进程输出失败")?
        .map_err(|_| "读取原生图片进程输出失败")?;
    let stderr = stderr_rx
        .recv()
        .map_err(|_| "读取原生图片进程错误输出失败")?
        .map_err(|_| "读取原生图片进程错误输出失败")?;

    Ok(BoundedRunOutput {
        stdout,
        stderr,
        status: exit_code,
        timed_out,
    })
}

#[cfg(target_os = "macos")]
pub fn run_media_helper(args: &[&str], input: Option<&[u8]>) -> Result<serde_json::Value, String> {
    let helper = media_helper_path()?;
    let out = run_helper_bounded(
        &helper,
        args,
        input,
        Duration::from_secs(15),
        32 * 1024 * 1024,
        64 * 1024,
    )?;

    if out.timed_out {
        return Err("media-helper 执行超时".to_string());
    }
    if out.status != Some(0) {
        return Err(format!("media-helper 异常退出 (code: {:?})", out.status));
    }

    let stdout_str = String::from_utf8_lossy(&out.stdout);
    let val: serde_json::Value = match serde_json::from_str(stdout_str.trim()) {
        Ok(v) => v,
        Err(_) => {
            let diag = sanitize_diag(&String::from_utf8_lossy(&out.stderr));
            if diag.is_empty() {
                return Err(format!(
                    "media-helper 异常退出 (exit status: {:?})",
                    out.status
                ));
            } else {
                return Err(format!("media-helper 执行失败: {diag}"));
            }
        }
    };

    if val.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let err_msg = val
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("media-helper 返回错误");
        return Err(sanitize_diag(err_msg));
    }

    Ok(val)
}

#[cfg(target_os = "macos")]
pub fn normalize_import_image_macos(bytes: &[u8]) -> Result<NormalizedImage, String> {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    let json_input = serde_json::json!({ "data": b64 });
    let input_bytes = serde_json::to_vec(&json_input).map_err(|e| e.to_string())?;
    let val = run_media_helper(&["normalize"], Some(&input_bytes))?;

    let image_data_url = val
        .get("imageDataUrl")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "media-helper 缺少 imageDataUrl".to_string())?
        .to_string();
    let width = val
        .get("width")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| "media-helper 缺少 width".to_string())? as u32;
    let height = val
        .get("height")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| "media-helper 缺少 height".to_string())? as u32;
    let mime_type = val
        .get("mimeType")
        .and_then(|v| v.as_str())
        .unwrap_or("image/png")
        .to_string();

    validate_dimensions(width, height)?;

    Ok(NormalizedImage {
        image_data_url,
        width,
        height,
        mime_type,
    })
}

#[cfg(target_os = "macos")]
pub fn read_clipboard_image_macos(
    pasteboard_name: Option<&str>,
) -> Result<NormalizedImage, String> {
    let mut args = vec!["clipboard-image"];
    if let Some(name) = pasteboard_name {
        args.push("--pasteboard-name");
        args.push(name);
    }
    let val = run_media_helper(&args, None)?;
    let image_data_url = val
        .get("imageDataUrl")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "缺少 imageDataUrl".to_string())?
        .to_string();
    let width = val
        .get("width")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| "缺少 width".to_string())? as u32;
    let height = val
        .get("height")
        .and_then(|v| v.as_u64())
        .ok_or_else(|| "缺少 height".to_string())? as u32;
    let mime_type = val
        .get("mimeType")
        .and_then(|v| v.as_str())
        .unwrap_or("image/png")
        .to_string();

    validate_dimensions(width, height)?;

    Ok(NormalizedImage {
        image_data_url,
        width,
        height,
        mime_type,
    })
}

#[allow(dead_code)]
#[cfg(target_os = "macos")]
pub fn write_clipboard_image_macos(
    bytes: &[u8],
    pasteboard_name: Option<&str>,
) -> Result<(), String> {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    let mut args = vec!["clipboard-image-write"];
    if let Some(name) = pasteboard_name {
        args.push("--pasteboard-name");
        args.push(name);
    }
    let json_input = serde_json::json!({ "data": b64 });
    let input_bytes = serde_json::to_vec(&json_input).map_err(|e| e.to_string())?;
    run_media_helper(&args, Some(&input_bytes))?;
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn read_clipboard_text_macos(pasteboard_name: Option<&str>) -> Result<String, String> {
    let mut args = vec!["clipboard-text-read"];
    if let Some(name) = pasteboard_name {
        args.push("--pasteboard-name");
        args.push(name);
    }
    let val = run_media_helper(&args, None)?;
    let text = val
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    Ok(text)
}

#[cfg(target_os = "macos")]
pub fn write_clipboard_text_macos(text: &str, pasteboard_name: Option<&str>) -> Result<(), String> {
    let mut args = vec!["clipboard-text-write"];
    if let Some(name) = pasteboard_name {
        args.push("--pasteboard-name");
        args.push(name);
    }
    let json_input = serde_json::json!({ "text": text });
    let input_bytes = serde_json::to_vec(&json_input).map_err(|e| e.to_string())?;
    run_media_helper(&args, Some(&input_bytes))?;
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn recognize_qr_macos(bytes: &[u8]) -> Result<QrResult, String> {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    let json_input = serde_json::json!({ "data": b64 });
    let input_bytes = serde_json::to_vec(&json_input).map_err(|e| e.to_string())?;
    let val = run_media_helper(&["recognize-qr"], Some(&input_bytes))?;

    let values = val
        .get("values")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    Ok(QrResult { values })
}

// ---------------------------------------------------------------------------
// Windows Native Invocation (BOM stripping, bounds, timeout, no shell injection)
// ---------------------------------------------------------------------------

#[cfg(target_os = "windows")]
fn run_powershell_script(
    command_text: &str,
    stdin_data: Option<&[u8]>,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    let output = run_helper_bounded(
        Path::new("powershell.exe"),
        &[
            "-NoProfile",
            "-NonInteractive",
            "-STA",
            "-Command",
            command_text,
        ],
        stdin_data,
        timeout,
        32 * 1024 * 1024,
        64 * 1024,
    )?;
    if output.timed_out {
        return Err("PowerShell 执行超时".into());
    }
    if output.status != Some(0) {
        return Err(format!("PowerShell 执行失败 (code: {:?})", output.status));
    }
    let mut stdout_bytes = output.stdout;

    // Strip UTF-8 BOM if emitted by PowerShell
    if stdout_bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        stdout_bytes.drain(..3);
    }

    Ok(stdout_bytes)
}

#[cfg(target_os = "windows")]
fn normalize_import_image_windows(bytes: &[u8]) -> Result<NormalizedImage, String> {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);

    let script = r#"
[Console]::InputEncoding = [System.Text.Encoding]::UTF8;
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;
Add-Type -AssemblyName System.Drawing;
$b64 = [Console]::In.ReadToEnd().Trim();
$bytes = [Convert]::FromBase64String($b64);
$ms = New-Object System.IO.MemoryStream(,$bytes);
$img = [System.Drawing.Image]::FromStream($ms);
if ([int64]$img.Width * [int64]$img.Height -gt 40000000) { exit 4 }
$out = New-Object System.IO.MemoryStream;
$img.Save($out, [System.Drawing.Imaging.ImageFormat]::Png);
if ($out.Length -gt 20971520) { exit 5 }
$res = [Convert]::ToBase64String($out.ToArray());
[Console]::Out.Write((@{ width=$img.Width; height=$img.Height; data=$res } | ConvertTo-Json -Compress))
"#;

    let output_bytes =
        run_powershell_script(script, Some(b64.as_bytes()), Duration::from_secs(15))?;

    #[derive(Deserialize)]
    struct WinNormalizeOut {
        width: u32,
        height: u32,
        data: String,
    }
    let parsed: WinNormalizeOut =
        serde_json::from_slice(&output_bytes).map_err(|e| format!("解析图片转换输出失败: {e}"))?;
    validate_dimensions(parsed.width, parsed.height)?;

    Ok(NormalizedImage {
        image_data_url: format!("data:image/png;base64,{}", parsed.data),
        width: parsed.width,
        height: parsed.height,
        mime_type: "image/png".to_string(),
    })
}

#[cfg(target_os = "windows")]
fn read_clipboard_image_windows() -> Result<NormalizedImage, String> {
    let script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;
Add-Type -AssemblyName System.Windows.Forms;
Add-Type -AssemblyName System.Drawing;
$img = [System.Windows.Forms.Clipboard]::GetImage();
if ($img -eq $null) { exit 3 }
if ([int64]$img.Width * [int64]$img.Height -gt 40000000) { exit 4 }
$ms = New-Object System.IO.MemoryStream;
$img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png);
if ($ms.Length -gt 20971520) { exit 5 }
[Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))
"#;

    let output_bytes = run_powershell_script(script, None, Duration::from_secs(10))?;
    let b64 = String::from_utf8(output_bytes).map_err(|e| format!("Base64 解码错误: {e}"))?;
    let data_url = format!("data:image/png;base64,{}", b64.trim());
    normalize_import_image_sync(&data_url)
}

#[cfg(target_os = "windows")]
fn read_clipboard_text_windows() -> Result<String, String> {
    let script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;
Add-Type -AssemblyName System.Windows.Forms;
[Console]::Out.Write([System.Windows.Forms.Clipboard]::GetText())
"#;
    let output_bytes = run_powershell_script(script, None, Duration::from_secs(8))?;
    String::from_utf8(output_bytes).map_err(|e| format!("剪贴板文本 UTF-8 解码失败: {e}"))
}

#[cfg(target_os = "windows")]
fn write_clipboard_text_windows(text: &str) -> Result<(), String> {
    let script = r#"
[Console]::InputEncoding = [System.Text.Encoding]::UTF8;
Add-Type -AssemblyName System.Windows.Forms;
$t = [Console]::In.ReadToEnd();
[System.Windows.Forms.Clipboard]::SetText($t)
"#;
    run_powershell_script(script, Some(text.as_bytes()), Duration::from_secs(8))?;
    Ok(())
}

#[allow(dead_code)]
pub fn validate_png_clipboard_bytes(bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() {
        return Err("图片数据为空".into());
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err("图片大小超限（最大支持 20MiB）".into());
    }
    let header = inspect_image_header(bytes)?;
    if header.format != SupportedImageFormat::Png {
        return Err("仅支持 PNG 格式图片写入剪贴板".into());
    }
    if let (Some(w), Some(h)) = (header.width, header.height) {
        validate_dimensions(w, h)?;
    }

    let dyn_img = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
        .map_err(|e| format!("图片数据损坏: {e}"))?;
    let (w, h) = (dyn_img.width(), dyn_img.height());
    validate_dimensions(w, h)?;

    Ok(())
}

#[cfg(target_os = "windows")]
pub fn copy_png_image_windows(bytes: &[u8]) -> Result<(), String> {
    validate_png_clipboard_bytes(bytes)?;

    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);

    let script = r#"
$ErrorActionPreference = 'Stop';
[Console]::InputEncoding = [System.Text.Encoding]::UTF8;
Add-Type -AssemblyName System.Windows.Forms;
Add-Type -AssemblyName System.Drawing;
try {
    $b64 = [Console]::In.ReadToEnd().Trim();
    if ([string]::IsNullOrWhiteSpace($b64)) { exit 2 }
    $bytes = [Convert]::FromBase64String($b64);
    if ($bytes.Length -gt 20971520) { exit 5 }
    $ms = New-Object System.IO.MemoryStream(,$bytes);
    try {
        $img = [System.Drawing.Image]::FromStream($ms);
        try {
            if ([int64]$img.Width * [int64]$img.Height -gt 40000000) { exit 4 }
            [System.Windows.Forms.Clipboard]::SetImage($img);
        } finally {
            $img.Dispose();
        }
    } finally {
        $ms.Dispose();
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message);
    exit 1;
}
"#;

    run_powershell_script(script, Some(b64.as_bytes()), Duration::from_secs(10))?;
    Ok(())
}

#[cfg(target_os = "windows")]
fn recognize_qr_windows(bytes: &[u8]) -> Result<QrResult, String> {
    recognize_qr_offline(bytes)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inspect_empty_data_rejected() {
        let err = inspect_image_header(&[]).unwrap_err();
        assert_eq!(err, "图片数据为空");
    }

    #[test]
    fn inspect_oversized_bytes_rejected() {
        let fake = vec![0u8; MAX_IMAGE_BYTES + 1];
        let err = inspect_image_header(&fake).unwrap_err();
        assert!(err.contains("大小超限"));
    }

    #[test]
    fn inspect_corrupted_header_rejected() {
        let err = inspect_image_header(b"not an image format at all").unwrap_err();
        assert!(err.contains("损坏或格式不受支持"));
    }

    #[test]
    fn inspect_valid_png_header() {
        let mut png = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        png.extend_from_slice(&13u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&800u32.to_be_bytes());
        png.extend_from_slice(&600u32.to_be_bytes());
        png.extend_from_slice(&[8, 2, 0, 0, 0]);

        let info = inspect_image_header(&png).expect("valid png header");
        assert_eq!(info.format, SupportedImageFormat::Png);
        assert_eq!(info.width, Some(800));
        assert_eq!(info.height, Some(600));
    }

    #[test]
    fn inspect_png_over_40mp_rejected() {
        let mut png = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        png.extend_from_slice(&13u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&10000u32.to_be_bytes());
        png.extend_from_slice(&5000u32.to_be_bytes());
        png.extend_from_slice(&[8, 2, 0, 0, 0]);

        let err = inspect_image_header(&png).unwrap_err();
        assert!(err.contains("分辨率超限"));
    }

    #[test]
    fn validate_png_clipboard_bytes_cases() {
        // Empty rejected
        let err1 = validate_png_clipboard_bytes(&[]).unwrap_err();
        assert_eq!(err1, "图片数据为空");

        // Oversized rejected
        let fake = vec![0u8; MAX_IMAGE_BYTES + 1];
        let err2 = validate_png_clipboard_bytes(&fake).unwrap_err();
        assert!(err2.contains("大小超限"));

        // Corrupted rejected
        let err3 = validate_png_clipboard_bytes(b"corrupted").unwrap_err();
        assert!(err3.contains("损坏或格式不受支持"));

        // JPEG rejected for PNG-only clipboard
        let jpeg = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F'];
        let err4 = validate_png_clipboard_bytes(&jpeg).unwrap_err();
        assert_eq!(err4, "仅支持 PNG 格式图片写入剪贴板");

        // Valid PNG accepted
        let valid_png: [u8; 67] = [
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
        ];
        assert!(validate_png_clipboard_bytes(&valid_png).is_ok());

        // Header passes, but chunk data corrupted
        let mut fake_corrupt_png = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        fake_corrupt_png.extend_from_slice(&13u32.to_be_bytes());
        fake_corrupt_png.extend_from_slice(b"IHDR");
        fake_corrupt_png.extend_from_slice(&100u32.to_be_bytes());
        fake_corrupt_png.extend_from_slice(&100u32.to_be_bytes());
        fake_corrupt_png.extend_from_slice(&[8, 2, 0, 0, 0]);
        fake_corrupt_png.extend_from_slice(b"not valid png chunks");
        let err5 = validate_png_clipboard_bytes(&fake_corrupt_png).unwrap_err();
        assert!(err5.contains("图片数据损坏"));
    }

    #[test]
    fn inspect_valid_jpeg_header() {
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0];
        jpeg.extend_from_slice(&16u16.to_be_bytes());
        jpeg.extend_from_slice(&[0u8; 14]);
        jpeg.extend_from_slice(&[0xFF, 0xC0]);
        let sof_payload_len = 8u16;
        jpeg.extend_from_slice(&sof_payload_len.to_be_bytes());
        jpeg.push(8);
        jpeg.extend_from_slice(&480u16.to_be_bytes());
        jpeg.extend_from_slice(&640u16.to_be_bytes());
        jpeg.push(3);

        let info = inspect_image_header(&jpeg).expect("valid jpeg header");
        assert_eq!(info.format, SupportedImageFormat::Jpeg);
        assert_eq!(info.width, Some(640));
        assert_eq!(info.height, Some(480));
    }

    #[test]
    fn inspect_valid_webp_vp8x_header() {
        let mut webp = vec![b'R', b'I', b'F', b'F'];
        webp.extend_from_slice(&100u32.to_le_bytes());
        webp.extend_from_slice(b"WEBP");
        webp.extend_from_slice(b"VP8X");
        webp.extend_from_slice(&10u32.to_le_bytes());
        webp.extend_from_slice(&[0u8; 4]);
        let w_minus_1: u32 = 1023;
        webp.extend_from_slice(&w_minus_1.to_le_bytes()[..3]);
        let h_minus_1: u32 = 767;
        webp.extend_from_slice(&h_minus_1.to_le_bytes()[..3]);

        let info = inspect_image_header(&webp).expect("valid webp header");
        assert_eq!(info.format, SupportedImageFormat::Webp);
        assert_eq!(info.width, Some(1024));
        assert_eq!(info.height, Some(768));
    }

    #[test]
    fn extract_base64_payload_variations() {
        use base64::Engine;
        let test_bytes = b"lexhalo-test-payload";
        let b64 = base64::engine::general_purpose::STANDARD.encode(test_bytes);

        let url1 = format!("data:image/png;base64,{b64}");
        assert_eq!(extract_base64_payload(&url1).unwrap(), test_bytes);

        let url2 = format!("  data:image/jpeg;base64,  {b64}  ");
        assert_eq!(extract_base64_payload(&url2).unwrap(), test_bytes);

        assert_eq!(extract_base64_payload(&b64).unwrap(), test_bytes);

        assert!(extract_base64_payload("").is_err());
        assert!(extract_base64_payload("   ").is_err());
        assert!(extract_base64_payload("data:image/png;base64,").is_err());
    }

    #[test]
    fn error_sanitization_does_not_leak_payload() {
        let bad_payload = "data:image/png;base64,SGVsbG8gV29ybGQ=";
        let sanitized = sanitize_diag(bad_payload);
        assert!(sanitized.len() <= 160);

        let dummy_long_leak = "SECRET_TOKEN_1234567890".repeat(20);
        let cleaned = sanitize_diag(&dummy_long_leak);
        assert!(cleaned.len() <= 160);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_isolated_pasteboard_text_read_write() {
        let pb = "LexHaloTestPB-Text-Rework";
        let test_str = "LexHalo Isolated Clipboard 🦄 测试内容\nSecond line";
        write_clipboard_text_macos(test_str, Some(pb)).expect("write text");
        let read_back = read_clipboard_text_macos(Some(pb)).expect("read text");
        assert_eq!(read_back, test_str);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_qr_and_normalize_flow() {
        let target_url = "https://lexhalo.test/media-verify-rework";
        let val = run_media_helper(&["render-qr", "--text", target_url], None)
            .expect("render-qr helper run");
        let data_url = val
            .get("imageDataUrl")
            .and_then(|v| v.as_str())
            .expect("data url");

        let norm = normalize_import_image_sync(data_url).expect("normalize image");
        assert_eq!(norm.mime_type, "image/png");
        assert!(norm.width > 0);
        assert!(norm.height > 0);
        assert!(norm.image_data_url.starts_with("data:image/png;base64,"));

        let qr = recognize_qr_sync(&norm.image_data_url).expect("recognize qr");
        assert_eq!(qr.values, vec![target_url]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_multi_qr_recognition() {
        let urls = vec![
            "https://lexhalo.test/first-qr-rework".to_string(),
            "https://lexhalo.test/second-qr-rework".to_string(),
        ];
        let json_input = serde_json::json!({ "texts": urls });
        let input_bytes = serde_json::to_vec(&json_input).unwrap();
        let val =
            run_media_helper(&["render-multi-qr"], Some(&input_bytes)).expect("render-multi-qr");
        let data_url = val
            .get("imageDataUrl")
            .and_then(|v| v.as_str())
            .expect("data url");

        let qr = recognize_qr_sync(data_url).expect("recognize multi qr");
        assert_eq!(qr.values.len(), 2);
        assert!(qr.values.contains(&urls[0]));
        assert!(qr.values.contains(&urls[1]));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_isolated_pasteboard_image_read_write() {
        let pb = "LexHaloTestPB-Image-Rework";
        let val = run_media_helper(
            &["render-qr", "--text", "https://lexhalo.test/pb-rework"],
            None,
        )
        .expect("render-qr");
        let data_url = val
            .get("imageDataUrl")
            .and_then(|v| v.as_str())
            .expect("data url");
        let bytes = extract_base64_payload(data_url).unwrap();

        write_clipboard_image_macos(&bytes, Some(pb)).expect("write clipboard image");
        let norm = read_clipboard_image_macos(Some(pb)).expect("read clipboard image");
        assert_eq!(norm.mime_type, "image/png");
        assert!(norm.width > 0);
        assert!(norm.height > 0);

        let qr = recognize_qr_sync(&norm.image_data_url).expect("recognize qr from clipboard");
        assert_eq!(qr.values, vec!["https://lexhalo.test/pb-rework"]);
    }

    #[test]
    fn dimension_validation_limits_and_corrupt_sanitization() {
        assert!(validate_dimensions(0, 100).is_err());
        assert!(validate_dimensions(100, 0).is_err());
        assert!(validate_dimensions(1920, 1080).is_ok());
        assert!(validate_dimensions(8000, 5000).is_ok());
        assert!(validate_dimensions(8001, 5000)
            .unwrap_err()
            .contains("分辨率超限"));

        let corrupt_data_url = "data:image/png;base64,!!!NotValidBase64ContentThatIsVeryLongAndCouldBeSensitiveTokenString1234567890";
        let err = normalize_import_image_sync(corrupt_data_url).unwrap_err();
        assert!(!err.contains("VeryLongAndCouldBeSensitiveTokenString1234567890"));
    }

    #[test]
    fn process_selected_image_paths_validation() {
        assert_eq!(process_selected_image_paths(vec![]).unwrap(), vec![]);

        let over_limit: Vec<PathBuf> = (0..21)
            .map(|i| PathBuf::from(format!("/tmp/fake_{i}.png")))
            .collect();
        assert_eq!(
            process_selected_image_paths(over_limit).unwrap_err(),
            "单次最多选择 20 张图片"
        );

        let dir = std::env::temp_dir();
        assert_eq!(
            process_selected_image_paths(vec![dir]).unwrap_err(),
            "所选项目包含非普通文件"
        );

        let empty_path = std::env::temp_dir().join("lexhalo_test_empty.png");
        std::fs::write(&empty_path, b"").unwrap();
        assert_eq!(
            process_selected_image_paths(vec![empty_path.clone()]).unwrap_err(),
            "所选图片文件为空"
        );
        let _ = std::fs::remove_file(empty_path);

        let corrupt_path = std::env::temp_dir().join("lexhalo_test_corrupt.png");
        std::fs::write(&corrupt_path, b"not a png or jpeg").unwrap();
        assert!(process_selected_image_paths(vec![corrupt_path.clone()])
            .unwrap_err()
            .contains("损坏或格式不受支持"));
        let _ = std::fs::remove_file(corrupt_path);
    }

    #[test]
    fn process_image_readers_with_limits_bounded() {
        use std::io::Cursor;

        let limits = BatchLimits {
            max_batch_images: 3,
            max_image_bytes: 1024,
            max_batch_bytes: 2048,
            max_single_output_bytes: 512,
            max_batch_output_bytes: 1024,
        };

        let four_readers: Vec<(Cursor<Vec<u8>>, Option<u64>)> = (0..4)
            .map(|_| (Cursor::new(vec![1u8; 10]), Some(10)))
            .collect();
        assert_eq!(
            process_image_readers_with_limits(four_readers, limits, |_| unreachable!())
                .unwrap_err(),
            "单次最多选择 3 张图片"
        );

        let oversized_pre = vec![(Cursor::new(vec![0u8; 1025]), Some(1025))];
        assert!(
            process_image_readers_with_limits(oversized_pre, limits, |_| unreachable!())
                .unwrap_err()
                .contains("超过")
        );

        let oversized_stream = vec![(Cursor::new(vec![0u8; 1025]), None)];
        assert!(
            process_image_readers_with_limits(oversized_stream, limits, |_| unreachable!())
                .unwrap_err()
                .contains("超过")
        );

        let mut valid_png = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        valid_png.extend_from_slice(&[
            0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x0A, 0x00, 0x00,
            0x00, 0x0A, 0x08, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        ]);
        valid_png.resize(800, 0);

        let cumulative_input_readers = vec![
            (Cursor::new(valid_png.clone()), Some(800)),
            (Cursor::new(valid_png.clone()), Some(800)),
            (Cursor::new(valid_png.clone()), Some(800)),
        ];
        let err = process_image_readers_with_limits(cumulative_input_readers, limits, |_bytes| {
            Ok(NormalizedImage {
                image_data_url: "data:image/png;base64,abc".to_string(),
                width: 10,
                height: 10,
                mime_type: "image/png".to_string(),
            })
        })
        .unwrap_err();
        assert!(err.contains("总大小超过"));

        let single_output_readers = vec![(Cursor::new(valid_png.clone()), Some(800))];
        let err_single_out =
            process_image_readers_with_limits(single_output_readers, limits, |_| {
                Ok(NormalizedImage {
                    image_data_url: "x".repeat(600),
                    width: 10,
                    height: 10,
                    mime_type: "image/png".to_string(),
                })
            })
            .unwrap_err();
        assert!(err_single_out.contains("规范化输出超过"));

        let mut small_valid_png = valid_png;
        small_valid_png.truncate(500);
        let cum_output_readers = vec![
            (Cursor::new(small_valid_png.clone()), Some(500)),
            (Cursor::new(small_valid_png.clone()), Some(500)),
            (Cursor::new(small_valid_png), Some(500)),
        ];
        let err_cum_out = process_image_readers_with_limits(cum_output_readers, limits, |_| {
            Ok(NormalizedImage {
                image_data_url: "x".repeat(400),
                width: 10,
                height: 10,
                mime_type: "image/png".to_string(),
            })
        })
        .unwrap_err();
        assert!(err_cum_out.contains("规范化总大小超过"));
    }

    #[test]
    fn acl_picker_restricted_to_main_window_only() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));

        let main_cap_str =
            std::fs::read_to_string(manifest_dir.join("capabilities/main.json")).unwrap();
        assert!(!main_cap_str.contains("allow-pick-import-images"));

        let picker_cap_json: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(manifest_dir.join("capabilities/main-picker.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            picker_cap_json["windows"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|w| w.as_str())
                .collect::<Vec<_>>(),
            vec!["main"]
        );
        assert_eq!(
            picker_cap_json["permissions"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|p| p.as_str())
                .collect::<Vec<_>>(),
            vec!["allow-pick-import-images"]
        );

        let tauri_conf_json: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(manifest_dir.join("tauri.conf.json")).unwrap(),
        )
        .unwrap();
        let cap_names: Vec<&str> = tauri_conf_json["app"]["security"]["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c.as_str())
            .collect();
        assert!(cap_names.contains(&"main-picker-capability"));
    }
}

#[cfg(all(test, target_os = "macos"))]
mod process_bound_tests {
    use super::*;
    #[test]
    fn drains_output_before_child_reads_large_stdin() {
        let payload = vec![b'x'; 256 * 1024];
        let out = run_helper_bounded(Path::new("/usr/bin/python3"),
            &["-c", "import sys; sys.stdout.buffer.write(b'x'*262144); sys.stdout.flush(); sys.stdin.buffer.read()"],
            Some(&payload), Duration::from_secs(3), 300000, 4096).unwrap();
        assert!(!out.timed_out);
        assert_eq!(out.status, Some(0));
        assert_eq!(out.stdout.len(), 262144);
    }
    #[test]
    fn timeout_includes_a_blocked_stdin_write() {
        let started = std::time::Instant::now();
        let out = run_helper_bounded(
            Path::new("/usr/bin/python3"),
            &["-c", "import time; time.sleep(10)"],
            Some(&vec![b'x'; 256 * 1024]),
            Duration::from_millis(100),
            4096,
            4096,
        )
        .unwrap();
        assert!(out.timed_out);
        assert!(started.elapsed() < Duration::from_secs(2));
    }
    #[test]
    fn refuses_oversized_child_output() {
        let result = run_helper_bounded(
            Path::new("/usr/bin/python3"),
            &["-c", "import sys; sys.stdout.buffer.write(b'x'*262144)"],
            None,
            Duration::from_secs(3),
            1024,
            4096,
        );
        assert!(result.err().unwrap().contains("大小限制"));
    }
}
