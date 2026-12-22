//! Cross-platform monitor enumeration and in-memory PNG capture.
//!
//! This crate deliberately exposes no GUI or file-system behavior. Callers own
//! the selection surface; this layer only supplies monitor metadata and a
//! bounded full-monitor image.

use std::io::Cursor;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ExtendedColorType, ImageEncoder};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use xcap::Monitor;

pub const MAX_PIXELS: u64 = 40_000_000;
pub const MAX_PNG_BYTES: usize = 20 * 1024 * 1024;

/// Metadata read directly from xcap for one active physical monitor.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MonitorInfo {
    pub id: u32,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f32,
}

/// A bounded in-memory monitor capture.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CapturedFrame {
    pub monitor: MonitorInfo,
    /// A complete `data:image/png;base64,...` URL suitable for a browser image.
    pub data_url: String,
    /// Actual pixel dimensions read from the captured image buffer.
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Error)]
pub enum CaptureError {
    #[error("xcap {operation} failed: {message}")]
    Xcap {
        operation: &'static str,
        message: String,
    },
    #[error("monitor {0} was not found")]
    MonitorNotFound(u32),
    #[error("{kind} dimensions {width}x{height} exceed the {max_pixels} pixel limit")]
    PixelLimit {
        kind: &'static str,
        width: u32,
        height: u32,
        max_pixels: u64,
    },
    #[error("{kind} dimensions must be non-zero, got {width}x{height}")]
    InvalidDimensions {
        kind: &'static str,
        width: u32,
        height: u32,
    },
    #[error("captured PNG is {bytes} bytes, exceeding the {max_bytes} byte limit")]
    PngLimit { bytes: usize, max_bytes: usize },
    #[error("PNG encoding failed: {0}")]
    PngEncoding(String),
    #[error("screen capture permission is not granted")]
    ScreenCapturePermissionDenied,
}

/// Enumerate active monitors and return metadata obtained from xcap.
pub fn monitors() -> Result<Vec<MonitorInfo>, CaptureError> {
    Monitor::all()
        .map_err(|error| xcap_error("monitor enumeration", error))?
        .into_iter()
        .map(|monitor| monitor_info(&monitor))
        .collect()
}

/// Ask the OS for screen-recording access if it is not already granted.
///
/// On macOS this must run on the main thread while the app is visible so
/// `CGRequestScreenCaptureAccess` can present the system prompt. Callers that
/// only need a side-effect-free check should use [`preflight_screen_capture_access`].
pub fn ensure_screen_capture_access() -> Result<(), CaptureError> {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: CoreGraphics documents these as boolean TCC queries.
        if unsafe { CGPreflightScreenCaptureAccess() } {
            return Ok(());
        }
        let granted = unsafe { CGRequestScreenCaptureAccess() };
        if granted {
            return Ok(());
        }
        return Err(CaptureError::ScreenCapturePermissionDenied);
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(())
    }
}

/// A bounded in-memory monitor capture together with raw RGBA8 pixels for fast Rust-side cropping.
#[derive(Debug, Clone)]
pub struct CapturedRawFrame {
    pub frame: CapturedFrame,
    pub rgba: Vec<u8>,
}

/// Capture one monitor into a bounded, base64-encoded PNG held entirely in memory.
pub fn capture(monitor_id: u32) -> Result<CapturedFrame, CaptureError> {
    capture_with_raw(monitor_id).map(|captured| captured.frame)
}

/// Capture one monitor and retain its raw RGBA8 pixel buffer for immediate native cropping.
pub fn capture_with_raw(monitor_id: u32) -> Result<CapturedRawFrame, CaptureError> {
    preflight_screen_capture_access()?;

    let monitor = Monitor::all()
        .map_err(|error| xcap_error("monitor enumeration", error))?
        .into_iter()
        .try_fold(None, |selected, monitor| {
            if selected.is_some() {
                return Ok(selected);
            }
            let id = monitor_value("id", || monitor.id())?;
            Ok((id == monitor_id).then_some(monitor))
        })?
        .ok_or(CaptureError::MonitorNotFound(monitor_id))?;

    // Check the reported dimensions before requesting any pixels.
    let info = monitor_info(&monitor)?;
    validate_dimensions("monitor", info.width, info.height)?;

    let image = monitor
        .capture_image()
        .map_err(|error| xcap_error("monitor capture", error))?;
    let (pixel_width, pixel_height) = (image.width(), image.height());
    validate_dimensions("captured image", pixel_width, pixel_height)?;

    let rgba = image.into_raw();
    let data_url = encode_png(&rgba, pixel_width, pixel_height)?;
    Ok(CapturedRawFrame {
        frame: CapturedFrame {
            monitor: info,
            width: pixel_width,
            height: pixel_height,
            data_url,
        },
        rgba,
    })
}

/// Crop a rectangle directly from an RGBA8 buffer and encode it as a PNG data URL.
pub fn crop_rgba_to_png_data_url(
    rgba: &[u8],
    full_width: u32,
    full_height: u32,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
) -> Result<String, CaptureError> {
    validate_dimensions("captured image", full_width, full_height)?;
    validate_dimensions("crop", width, height)?;
    let expected = (full_width as usize)
        .checked_mul(full_height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or(CaptureError::InvalidDimensions {
            kind: "captured image",
            width: full_width,
            height: full_height,
        })?;
    if rgba.len() != expected || x >= full_width || y >= full_height {
        return Err(CaptureError::InvalidDimensions {
            kind: "crop",
            width,
            height,
        });
    }
    let crop_w = width.min(full_width - x);
    let crop_h = height.min(full_height - y);
    validate_dimensions("crop", crop_w, crop_h)?;
    let row_bytes = crop_w as usize * 4;
    let stride = full_width as usize * 4;
    let mut cropped = vec![0u8; row_bytes * crop_h as usize];
    for row in 0..crop_h as usize {
        let src_start = (y as usize + row) * stride + x as usize * 4;
        let dst_start = row * row_bytes;
        cropped[dst_start..dst_start + row_bytes]
            .copy_from_slice(&rgba[src_start..src_start + row_bytes]);
    }
    encode_png(&cropped, crop_w, crop_h)
}

fn encode_png(pixels: &[u8], width: u32, height: u32) -> Result<String, CaptureError> {
    let mut png = Cursor::new(Vec::new());
    PngEncoder::new_with_quality(&mut png, CompressionType::Fast, FilterType::Sub)
        .write_image(pixels, width, height, ExtendedColorType::Rgba8)
        .map_err(|error| CaptureError::PngEncoding(error.to_string()))?;
    let png = png.into_inner();
    if png.len() > MAX_PNG_BYTES {
        return Err(CaptureError::PngLimit {
            bytes: png.len(),
            max_bytes: MAX_PNG_BYTES,
        });
    }
    Ok(format!("data:image/png;base64,{}", BASE64.encode(png)))
}

/// Check the existing OS permission without requesting it or opening a prompt.
///
/// Windows and Linux do not expose the macOS CoreGraphics preflight API, so
/// those targets leave permission policy to their platform capture backend.
pub fn preflight_screen_capture_access() -> Result<(), CaptureError> {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: CoreGraphics exposes this side-effect-free boolean query;
        // it does not request permission or display a system prompt.
        let allowed = unsafe { CGPreflightScreenCaptureAccess() };
        if !allowed {
            return Err(CaptureError::ScreenCapturePermissionDenied);
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

fn monitor_info(monitor: &Monitor) -> Result<MonitorInfo, CaptureError> {
    Ok(MonitorInfo {
        id: monitor_value("id", || monitor.id())?,
        name: monitor_value("name", || monitor.name())?,
        x: monitor_value("x", || monitor.x())?,
        y: monitor_value("y", || monitor.y())?,
        width: monitor_value("width", || monitor.width())?,
        height: monitor_value("height", || monitor.height())?,
        scale_factor: monitor_value("scale_factor", || monitor.scale_factor())?,
    })
}

fn monitor_value<T, F>(field: &'static str, getter: F) -> Result<T, CaptureError>
where
    F: FnOnce() -> xcap::XCapResult<T>,
{
    getter().map_err(|error| CaptureError::Xcap {
        operation: field,
        message: error.to_string(),
    })
}

fn xcap_error(operation: &'static str, error: impl std::fmt::Display) -> CaptureError {
    CaptureError::Xcap {
        operation,
        message: error.to_string(),
    }
}

fn validate_dimensions(kind: &'static str, width: u32, height: u32) -> Result<(), CaptureError> {
    if width == 0 || height == 0 {
        return Err(CaptureError::InvalidDimensions {
            kind,
            width,
            height,
        });
    }
    let pixels = u64::from(width)
        .checked_mul(u64::from(height))
        .unwrap_or(u64::MAX);
    if pixels > MAX_PIXELS {
        return Err(CaptureError::PixelLimit {
            kind,
            width,
            height,
            max_pixels: MAX_PIXELS,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_encoder_preserves_full_resolution_pixels() {
        let pixels = [1, 2, 3, 255, 250, 140, 90, 255];
        let data = encode_png(&pixels, 2, 1).unwrap();
        let bytes = BASE64
            .decode(data.strip_prefix("data:image/png;base64,").unwrap())
            .unwrap();
        let decoded = image::load_from_memory(&bytes).unwrap().to_rgba8();
        assert_eq!(decoded.dimensions(), (2, 1));
        assert_eq!(decoded.as_raw(), &pixels);
    }

    #[test]
    fn crop_rgba_extracts_exact_subregion_pixels() {
        // 2x2 RGBA image: TL=(1,2,3,255), TR=(4,5,6,255), BL=(7,8,9,255), BR=(10,11,12,255)
        let rgba = [1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255];
        let data = crop_rgba_to_png_data_url(&rgba, 2, 2, 1, 1, 1, 1).unwrap();
        let bytes = BASE64
            .decode(data.strip_prefix("data:image/png;base64,").unwrap())
            .unwrap();
        let decoded = image::load_from_memory(&bytes).unwrap().to_rgba8();
        assert_eq!(decoded.dimensions(), (1, 1));
        assert_eq!(decoded.as_raw(), &[10, 11, 12, 255]);
    }

    // Run explicitly on the local packaging profile; no OS capture or user pixels.
    #[test]
    #[ignore = "local capture startup performance check"]
    fn retina_png_encoding_latency() {
        let (width, height) = (3024, 1964);
        let mut pixels = vec![255; width as usize * height as usize * 4];
        for (i, pixel) in pixels.chunks_exact_mut(4).enumerate() {
            let x = i as u32 % width;
            let y = i as u32 / width;
            pixel[0] = ((x / 32) % 251) as u8;
            pixel[1] = ((y / 24) % 239) as u8;
            pixel[2] = ((x / 64 + y / 48) % 241) as u8;
        }
        let started = std::time::Instant::now();
        let encoded = encode_png(&pixels, width, height).unwrap();
        let elapsed = started.elapsed();
        eprintln!(
            "3024x1964 PNG + base64: {elapsed:?}; data URL bytes={}",
            encoded.len()
        );
        assert!(
            elapsed < std::time::Duration::from_millis(500),
            "full-frame encoding blocks capture startup: {elapsed:?}"
        );
    }

    #[test]
    fn rejects_dimensions_over_the_pre_capture_limit() {
        let error = validate_dimensions("monitor", 8_000, 5_001).unwrap_err();
        assert!(matches!(error, CaptureError::PixelLimit { .. }));
    }

    #[test]
    fn accepts_limit_boundary() {
        validate_dimensions("monitor", 8_000, 5_000).unwrap();
    }

    #[test]
    fn rejects_zero_dimensions() {
        assert!(matches!(
            validate_dimensions("captured image", 0, 100),
            Err(CaptureError::InvalidDimensions { .. })
        ));
    }

    #[test]
    fn serializable_metadata_has_no_synthetic_geometry() {
        let info = MonitorInfo {
            id: 42,
            name: "display".into(),
            x: -1,
            y: 2,
            width: 100,
            height: 200,
            scale_factor: 2.0,
        };
        let json = serde_json::to_string(&info).expect("serde_json test dependency");
        assert!(json.contains("\"scale_factor\":2.0"));
    }
}
