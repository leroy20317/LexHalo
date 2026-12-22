pub mod commands;
pub mod fullscreen;
pub mod helper_io;
pub mod host;
pub mod ocr;
pub mod ocr_layout;
pub mod offscreen;
pub mod overlay;
#[cfg(target_os = "macos")]
mod overlay_macos;
pub mod pin;
#[cfg(target_os = "macos")]
pub mod selection;
#[cfg(target_os = "windows")]
#[path = "selection_windows.rs"]
pub mod selection;
#[cfg(all(test, not(target_os = "windows")))]
mod selection_windows;
pub mod session;
pub mod shortcuts;
#[cfg(target_os = "macos")]
mod system_hotkey;
pub mod window_snap;
pub mod windows_ocr;

pub use commands::CaptureState;
pub use host::{overlay_destroyed, register_capture_shortcuts};
