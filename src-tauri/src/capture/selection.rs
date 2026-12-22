//! Frontmost AXSelectedText + Cmd+C fallback for 划词. Not the R16 probe and not screenshot overlay.

use core_foundation::base::{CFGetTypeID, CFRelease, CFTypeID, CFTypeRef, TCFType};
use core_foundation::string::{CFString, CFStringGetTypeID, CFStringRef};
use objc2::rc::autoreleasepool;
use objc2::runtime::ProtocolObject;
use objc2_app_kit::{
    NSPasteboard, NSPasteboardItem, NSPasteboardTypeString, NSPasteboardWriting, NSWorkspace,
};
use objc2_foundation::{NSArray, NSData, NSString};
use std::ffi::c_void;
use std::sync::Mutex;
use std::time::Duration;

type AXUIElementRef = *mut c_void;
type AXError = i32;
type CGEventSourceRef = *mut c_void;
type CGEventRef = *mut c_void;

const AX_SUCCESS: i32 = 0;
const AX_NO_VALUE: i32 = -25212;
const K_CG_EVENT_SOURCE_STATE_PRIVATE: i32 = -1;
const K_CG_HID_EVENT_TAP: u32 = 0;
const K_VK_ANSI_C: u16 = 0x08;
const K_CG_EVENT_FLAG_MASK_COMMAND: u64 = 1 << 20;
const COPY_POLL_INTERVAL: Duration = Duration::from_millis(15);
const COPY_POLL_MAX_ATTEMPTS: usize = 16;
const MAX_PASTEBOARD_SNAPSHOT_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ClipboardRestoreDecision {
    Restore,
    SkipSuperseded,
    SkipIncomplete,
}

pub(crate) fn evaluate_pasteboard_restore(
    snapshot_complete: bool,
    expected_change_count: isize,
    current_change_count: isize,
) -> ClipboardRestoreDecision {
    if expected_change_count != current_change_count {
        ClipboardRestoreDecision::SkipSuperseded
    } else if !snapshot_complete {
        ClipboardRestoreDecision::SkipIncomplete
    } else {
        ClipboardRestoreDecision::Restore
    }
}

static COPY_FALLBACK_LOCK: Mutex<()> = Mutex::new(());

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXUIElementCreateSystemWide() -> AXUIElementRef;
    fn AXUIElementCopyAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: *mut CFTypeRef,
    ) -> AXError;
    fn AXUIElementCopyParameterizedAttributeValue(
        element: AXUIElementRef,
        parameterized_attribute: CFStringRef,
        parameter: CFTypeRef,
        result: *mut CFTypeRef,
    ) -> AXError;
    fn AXUIElementGetPid(element: AXUIElementRef, pid: *mut i32) -> AXError;
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventSourceCreate(state_id: i32) -> CGEventSourceRef;
    fn CGEventCreateKeyboardEvent(
        source: CGEventSourceRef,
        virtual_key: u16,
        key_down: bool,
    ) -> CGEventRef;
    fn CGEventSetFlags(event: CGEventRef, flags: u64);
    fn CGEventPost(tap: u32, event: CGEventRef);
}

struct OwnedCF(CFTypeRef);

impl OwnedCF {
    fn as_ptr(&self) -> CFTypeRef {
        self.0
    }

    fn as_element(&self) -> AXUIElementRef {
        self.0.cast_mut()
    }
}

impl Drop for OwnedCF {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CFRelease(self.0) };
        }
    }
}

pub(crate) fn is_blocked_selection_target(
    pid: Option<i32>,
    self_pid: i32,
    subrole: Option<&str>,
) -> Result<(), String> {
    if pid == Some(self_pid) {
        return Err("请先在其他应用里选中文字，再按划词快捷键。".into());
    }
    if subrole == Some("AXSecureTextField") {
        return Err("受保护或密码输入框中的文字不可读取。".into());
    }
    Ok(())
}

pub(crate) fn normalize_selected_text(text: Option<String>) -> Option<String> {
    text.filter(|value| !value.trim().is_empty())
}

#[allow(dead_code)]
pub fn read_focused_text() -> Result<String, String> {
    read_focused_text_with_options(true)
}

pub fn read_focused_text_with_options(_allow_clipboard_fallback: bool) -> Result<String, String> {
    if !unsafe { AXIsProcessTrusted() } {
        return Err("未授予辅助功能。请到系统设置 › 辅助功能中打开 LexHalo。".into());
    }
    let self_pid = std::process::id() as i32;
    let initial_frontmost = frontmost_app_pid();
    if initial_frontmost == Some(self_pid) {
        return Err("请先在其他应用里选中文字，再按划词快捷键。".into());
    }
    let ax_result = unsafe { read_focused_text_ax(self_pid) }?;
    if let Some(text) = ax_result {
        return Ok(text);
    }
    if let Some(text) = read_selected_text_via_copy(self_pid, initial_frontmost) {
        return Ok(text);
    }
    Err("当前焦点没有选中文字。".into())
}

unsafe fn read_focused_text_ax(self_pid: i32) -> Result<Option<String>, String> {
    let system_raw = AXUIElementCreateSystemWide();
    if system_raw.is_null() {
        return Err("无法访问辅助功能".into());
    }
    let system = OwnedCF(system_raw.cast());

    let focused = copy_element(system.as_element(), "AXFocusedUIElement")
        .ok()
        .flatten()
        .map(|el| OwnedCF(el.cast()));
    let focused_app = copy_element(system.as_element(), "AXFocusedApplication")
        .ok()
        .flatten()
        .map(|el| OwnedCF(el.cast()));

    let target_pid = focused
        .as_ref()
        .and_then(|el| element_pid(el.as_element()))
        .or_else(|| {
            focused_app
                .as_ref()
                .and_then(|el| element_pid(el.as_element()))
        })
        .or_else(frontmost_app_pid);

    let subrole = focused
        .as_ref()
        .and_then(|el| copy_string(el.as_element(), "AXSubrole").ok().flatten());

    is_blocked_selection_target(target_pid, self_pid, subrole.as_deref())?;

    if let Some(el) = focused.as_ref() {
        if let Some(text) = normalize_selected_text(
            copy_string(el.as_element(), "AXSelectedText")
                .ok()
                .flatten(),
        ) {
            return Ok(Some(text));
        }
        if let Some(range) = copy_cf_value(el.as_element(), "AXSelectedTextRange") {
            if let Some(text) = normalize_selected_text(copy_parameterized_string(
                el.as_element(),
                "AXStringForRange",
                range.as_ptr(),
            )) {
                return Ok(Some(text));
            }
        }
        if let Some(marker_range) = copy_cf_value(el.as_element(), "AXSelectedTextMarkerRange") {
            if let Some(text) = normalize_selected_text(copy_parameterized_string(
                el.as_element(),
                "AXStringForTextMarkerRange",
                marker_range.as_ptr(),
            )) {
                return Ok(Some(text));
            }
        }
    }

    Ok(None)
}

fn frontmost_app_pid() -> Option<i32> {
    autoreleasepool(|_| {
        NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .map(|app| app.processIdentifier())
    })
}

unsafe fn element_pid(el: AXUIElementRef) -> Option<i32> {
    let mut pid: i32 = 0;
    if AXUIElementGetPid(el, &mut pid) == AX_SUCCESS && pid > 0 {
        Some(pid)
    } else {
        None
    }
}

fn read_selected_text_via_copy(
    self_pid: i32,
    expected_frontmost_pid: Option<i32>,
) -> Option<String> {
    let _guard = COPY_FALLBACK_LOCK.lock().ok()?;
    let current_frontmost = frontmost_app_pid();
    if current_frontmost == Some(self_pid) {
        return None;
    }
    if expected_frontmost_pid.is_some() && current_frontmost != expected_frontmost_pid {
        return None;
    }

    let (initial_change_count, snapshot, snapshot_complete) = autoreleasepool(|_| {
        let pb = NSPasteboard::generalPasteboard();
        let count = pb.changeCount();
        let (items, complete) = snapshot_pasteboard(&pb, MAX_PASTEBOARD_SNAPSHOT_BYTES);
        (count, items, complete)
    });

    if !post_command_c() {
        return None;
    }

    let mut copied_change_count: Option<isize> = None;
    for _ in 0..COPY_POLL_MAX_ATTEMPTS {
        std::thread::sleep(COPY_POLL_INTERVAL);
        let current = autoreleasepool(|_| NSPasteboard::generalPasteboard().changeCount());
        if current != initial_change_count {
            copied_change_count = Some(current);
            break;
        }
    }

    let copied_count = copied_change_count?;

    let copied = autoreleasepool(|_| {
        let pb = NSPasteboard::generalPasteboard();
        let text = pb
            .stringForType(unsafe { NSPasteboardTypeString })
            .map(|value| value.to_string());
        let latest_count = pb.changeCount();
        if evaluate_pasteboard_restore(snapshot_complete, copied_count, latest_count)
            == ClipboardRestoreDecision::Restore
        {
            restore_pasteboard(&pb, &snapshot);
        }
        text
    });

    normalize_selected_text(copied)
}

fn snapshot_pasteboard(pb: &NSPasteboard, max_bytes: usize) -> (Vec<Vec<(String, Vec<u8>)>>, bool) {
    let Some(items) = pb.pasteboardItems() else {
        return (Vec::new(), true);
    };
    let mut out = Vec::new();
    let mut total_bytes = 0usize;
    let mut complete = true;
    for item in items.iter() {
        let mut entries = Vec::new();
        for ty in item.types().iter() {
            let Some(data) = item.dataForType(&ty) else {
                complete = false;
                continue;
            };
            let bytes = data.to_vec();
            if total_bytes.saturating_add(bytes.len()) > max_bytes {
                complete = false;
                break;
            }
            total_bytes += bytes.len();
            entries.push((ty.to_string(), bytes));
        }
        if !entries.is_empty() {
            out.push(entries);
        }
        if !complete {
            break;
        }
    }
    (out, complete)
}

fn restore_pasteboard(pb: &NSPasteboard, snapshot: &[Vec<(String, Vec<u8>)>]) {
    pb.clearContents();
    if snapshot.is_empty() {
        return;
    }
    let mut objects = Vec::with_capacity(snapshot.len());
    for entries in snapshot {
        let item = NSPasteboardItem::new();
        let mut wrote_any = false;
        for (ty, bytes) in entries {
            let ns_type = NSString::from_str(ty);
            let ns_data = NSData::with_bytes(bytes);
            if item.setData_forType(&ns_data, &ns_type) {
                wrote_any = true;
            }
        }
        if wrote_any {
            objects.push(ProtocolObject::from_retained(item));
        }
    }
    if !objects.is_empty() {
        let array: objc2::rc::Retained<NSArray<ProtocolObject<dyn NSPasteboardWriting>>> =
            NSArray::from_retained_slice(&objects);
        let _ = pb.writeObjects(&array);
    }
}

fn post_command_c() -> bool {
    unsafe {
        let source_raw = CGEventSourceCreate(K_CG_EVENT_SOURCE_STATE_PRIVATE);
        if source_raw.is_null() {
            return false;
        }
        let _source = OwnedCF(source_raw);

        let key_down_raw = CGEventCreateKeyboardEvent(source_raw, K_VK_ANSI_C, true);
        if key_down_raw.is_null() {
            return false;
        }
        let _key_down = OwnedCF(key_down_raw);

        let key_up_raw = CGEventCreateKeyboardEvent(source_raw, K_VK_ANSI_C, false);
        if key_up_raw.is_null() {
            return false;
        }
        let _key_up = OwnedCF(key_up_raw);

        CGEventSetFlags(key_down_raw, K_CG_EVENT_FLAG_MASK_COMMAND);
        CGEventSetFlags(key_up_raw, K_CG_EVENT_FLAG_MASK_COMMAND);
        CGEventPost(K_CG_HID_EVENT_TAP, key_down_raw);
        CGEventPost(K_CG_HID_EVENT_TAP, key_up_raw);
        true
    }
}

unsafe fn copy_element(el: AXUIElementRef, attr: &str) -> Result<Option<AXUIElementRef>, AXError> {
    let key = CFString::new(attr);
    let mut value: CFTypeRef = std::ptr::null();
    let err = AXUIElementCopyAttributeValue(el, key.as_concrete_TypeRef(), &mut value);
    if err == AX_NO_VALUE {
        return Ok(None);
    }
    if err != AX_SUCCESS {
        return Err(err);
    }
    if value.is_null() {
        Ok(None)
    } else {
        Ok(Some(value as AXUIElementRef))
    }
}

unsafe fn copy_cf_value(el: AXUIElementRef, attr: &str) -> Option<OwnedCF> {
    let key = CFString::new(attr);
    let mut value: CFTypeRef = std::ptr::null();
    let err = AXUIElementCopyAttributeValue(el, key.as_concrete_TypeRef(), &mut value);
    if err != AX_SUCCESS || value.is_null() {
        return None;
    }
    Some(OwnedCF(value))
}

unsafe fn copy_parameterized_string(
    el: AXUIElementRef,
    attr: &str,
    parameter: CFTypeRef,
) -> Option<String> {
    let key = CFString::new(attr);
    let mut value: CFTypeRef = std::ptr::null();
    let err = AXUIElementCopyParameterizedAttributeValue(
        el,
        key.as_concrete_TypeRef(),
        parameter,
        &mut value,
    );
    if err != AX_SUCCESS || value.is_null() {
        return None;
    }
    let type_id: CFTypeID = CFGetTypeID(value);
    if type_id != CFStringGetTypeID() {
        CFRelease(value);
        return None;
    }
    let cf = CFString::wrap_under_create_rule(value as CFStringRef);
    let text = cf.to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

unsafe fn copy_string(el: AXUIElementRef, attr: &str) -> Result<Option<String>, AXError> {
    let key = CFString::new(attr);
    let mut value: CFTypeRef = std::ptr::null();
    let err = AXUIElementCopyAttributeValue(el, key.as_concrete_TypeRef(), &mut value);
    if err == AX_NO_VALUE {
        return Ok(None);
    }
    if err != AX_SUCCESS {
        return Err(err);
    }
    if value.is_null() {
        return Ok(None);
    }
    let type_id: CFTypeID = CFGetTypeID(value);
    if type_id != CFStringGetTypeID() {
        CFRelease(value);
        return Err(-25205);
    }
    let cf = CFString::wrap_under_create_rule(value as CFStringRef);
    let text = cf.to_string();
    if text.is_empty() {
        Ok(None)
    } else {
        Ok(Some(text))
    }
}

#[cfg(test)]
mod tests {
    use super::{
        evaluate_pasteboard_restore, is_blocked_selection_target, normalize_selected_text,
        ClipboardRestoreDecision,
    };

    #[test]
    fn pasteboard_restore_respects_change_count_and_completeness() {
        assert_eq!(
            evaluate_pasteboard_restore(true, 10, 10),
            ClipboardRestoreDecision::Restore
        );
        assert_eq!(
            evaluate_pasteboard_restore(true, 10, 11),
            ClipboardRestoreDecision::SkipSuperseded
        );
        assert_eq!(
            evaluate_pasteboard_restore(false, 10, 10),
            ClipboardRestoreDecision::SkipIncomplete
        );
        assert_eq!(
            evaluate_pasteboard_restore(false, 10, 12),
            ClipboardRestoreDecision::SkipSuperseded
        );
    }

    #[test]
    fn blocks_self_process_and_secure_fields_only() {
        assert_eq!(
            is_blocked_selection_target(Some(42), 42, None).unwrap_err(),
            "请先在其他应用里选中文字，再按划词快捷键。"
        );
        assert_eq!(
            is_blocked_selection_target(Some(99), 42, Some("AXSecureTextField")).unwrap_err(),
            "受保护或密码输入框中的文字不可读取。"
        );
        assert!(is_blocked_selection_target(Some(99), 42, Some("AXTextArea")).is_ok());
        assert!(is_blocked_selection_target(None, 42, None).is_ok());
    }

    #[test]
    fn normalizes_empty_and_whitespace_only_selection_text() {
        assert_eq!(normalize_selected_text(None), None);
        assert_eq!(normalize_selected_text(Some("   \n\t ".into())), None);
        assert_eq!(
            normalize_selected_text(Some("hello world".into())),
            Some("hello world".into())
        );
    }
}
