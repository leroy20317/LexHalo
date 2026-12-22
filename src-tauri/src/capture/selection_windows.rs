//! Windows 跨应用划词读取：三级降级（UIA 只读 → Win32 原生 Edit 控件只读 → 可控剪贴板事务回退）。
//!
//! 终端窗口与密码控件强制禁用模拟复制回退；剪贴板恢复前校验序列号与快照完整性，
//! 中途被其他应用改写时放弃恢复，绝不覆盖用户新复制的内容。

#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

#[cfg(target_os = "windows")]
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, OnceLock,
};
#[cfg(target_os = "windows")]
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
use windows::core::{w, PWSTR};
#[cfg(target_os = "windows")]
use windows::Win32::Foundation::{CloseHandle, GlobalFree, HANDLE, HGLOBAL, HWND, LPARAM, WPARAM};
#[cfg(target_os = "windows")]
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
#[cfg(target_os = "windows")]
use windows::Win32::System::DataExchange::{
    AddClipboardFormatListener, CloseClipboard, EmptyClipboard, EnumClipboardFormats,
    GetClipboardData, GetClipboardSequenceNumber, OpenClipboard, RemoveClipboardFormatListener,
    SetClipboardData,
};
#[cfg(target_os = "windows")]
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
};
#[cfg(target_os = "windows")]
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
#[cfg(target_os = "windows")]
use windows::Win32::UI::Accessibility::{
    CUIAutomation8, IUIAutomation2, IUIAutomationTextPattern, UIA_TextPatternId,
};
#[cfg(target_os = "windows")]
use windows::Win32::UI::Controls::EM_GETSEL;
#[cfg(target_os = "windows")]
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP,
    VIRTUAL_KEY, VK_C, VK_CONTROL, VK_LCONTROL, VK_LMENU, VK_LSHIFT, VK_LWIN, VK_MENU, VK_RCONTROL,
    VK_RMENU, VK_RSHIFT, VK_RWIN, VK_SHIFT,
};
#[cfg(target_os = "windows")]
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DestroyWindow, GetClassNameW, GetForegroundWindow, GetGUIThreadInfo,
    GetWindowLongPtrW, GetWindowThreadProcessId, IsWindow, MsgWaitForMultipleObjects, PeekMessageW,
    SendMessageTimeoutW, ES_PASSWORD, GUITHREADINFO, GWL_STYLE, HWND_MESSAGE, MSG, PM_REMOVE,
    QS_ALLINPUT, SMTO_ABORTIFHUNG, SMTO_BLOCK, SMTO_ERRORONEXIT, WINDOW_EX_STYLE, WINDOW_STYLE,
    WM_GETTEXT, WM_GETTEXTLENGTH,
};

pub const MAX_SELECTION_CHARS: usize = 20_000;
pub const MAX_SELECTION_RANGES: i32 = 100;
pub const TOTAL_SELECTION_TIMEOUT_MS: u64 = 2_500;
pub const UIA_STAGE_BUDGET_MS: u64 = 600;
pub const NATIVE_EDIT_STAGE_BUDGET_MS: u64 = 150;
pub const CLIPBOARD_STAGE_BUDGET_MS: u64 = 800;
pub const MAX_CLIPBOARD_SNAPSHOT_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_CLIPBOARD_FORMATS: usize = 256;
#[cfg(target_os = "windows")]
pub const UIA_TIMEOUT_MS: u32 = 500;

const CF_TEXT: u32 = 1;
const CF_OEMTEXT: u32 = 7;
const CF_DIB: u32 = 8;
const CF_UNICODETEXT: u32 = 13;
const CF_HDROP: u32 = 15;
const CF_LOCALE: u32 = 16;
const CF_DIBV5: u32 = 17;
const CF_REGISTERED_MIN: u32 = 0xC000;

const TERMINAL_EXECUTABLES: &[&str] = &[
    "windowsterminal.exe",
    "windowsterminalpreview.exe",
    "openconsole.exe",
    "conhost.exe",
    "powershell.exe",
    "pwsh.exe",
    "cmd.exe",
    "wsl.exe",
    "bash.exe",
    "mintty.exe",
];

const TERMINAL_WINDOW_CLASSES: &[&str] = &["ConsoleWindowClass", "CASCADIA_HOSTING_WINDOW_CLASS"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClipboardStatus {
    Unchanged,
    Restored,
    Superseded,
    PreservationIncomplete,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetrievalMethod {
    Accessibility,
    NativeControl,
    Clipboard,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectionSuccess {
    pub text: String,
    pub method: RetrievalMethod,
    pub clipboard_status: ClipboardStatus,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StageProbe {
    Selected(String),
    Empty,
    Unsupported,
}

pub fn validate_pid_and_protection(
    pid: i32,
    self_pid: u32,
    is_password_result: Result<bool, String>,
) -> Result<(), String> {
    if pid == self_pid as i32 || pid == 0 {
        return Err("请先在其他应用里选中文字，再按划词快捷键。".into());
    }
    let is_password = is_password_result.map_err(|e| format!("无法验证焦点控件保护状态: {e}"))?;
    if is_password {
        return Err("受保护或密码输入框中的文字不可读取。".into());
    }
    Ok(())
}

pub fn is_terminal_process_or_class(executable: &str, window_class: &str) -> bool {
    let exe_name = executable
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(executable)
        .trim();
    TERMINAL_EXECUTABLES
        .iter()
        .any(|candidate| exe_name.eq_ignore_ascii_case(candidate))
        || TERMINAL_WINDOW_CLASSES
            .iter()
            .any(|candidate| window_class.trim().eq_ignore_ascii_case(candidate))
}

pub fn is_password_edit_control(window_class: &str, style: isize, es_password_flag: isize) -> bool {
    let lower = window_class.trim().to_ascii_lowercase();
    (lower == "edit" || lower.starts_with("richedit")) && (style & es_password_flag != 0)
}

pub fn evaluate_clipboard_restore(
    snapshot_complete: bool,
    expected_sequence: u32,
    current_sequence: u32,
) -> ClipboardStatus {
    if expected_sequence != current_sequence {
        ClipboardStatus::Superseded
    } else if !snapshot_complete {
        ClipboardStatus::PreservationIncomplete
    } else {
        ClipboardStatus::Restored
    }
}

pub fn is_hglobal_clipboard_format(format: u32) -> bool {
    matches!(
        format,
        CF_TEXT | CF_OEMTEXT | CF_DIB | CF_UNICODETEXT | CF_HDROP | CF_LOCALE | CF_DIBV5
    ) || format >= CF_REGISTERED_MIN
}

pub fn decode_utf16_clipboard_bytes(bytes: &[u8], max_chars: usize) -> Result<String, String> {
    if !bytes.len().is_multiple_of(2) {
        return Err("剪贴板 UTF-16 数据长度无效".into());
    }
    let mut units = Vec::new();
    for pair in bytes.chunks_exact(2) {
        let unit = u16::from_le_bytes([pair[0], pair[1]]);
        if unit == 0 {
            let text = String::from_utf16(&units)
                .map_err(|_| "剪贴板文本包含无效 UTF-16 编码".to_string())?;
            if text.chars().count() > max_chars {
                return Err(format!("选区内容超出长度限制（最大支持 {max_chars} 字符）"));
            }
            return Ok(text);
        }
        if units.len() > max_chars.saturating_mul(2) {
            return Err(format!("选区内容超出长度限制（最大支持 {max_chars} 字符）"));
        }
        units.push(unit);
    }
    Err("剪贴板 UTF-16 文本缺少结束符".into())
}

pub fn aggregate_selection_ranges(
    ranges: &[String],
    max_ranges: i32,
    max_chars: usize,
) -> Result<String, String> {
    let count = ranges.len() as i32;
    if count == 0 {
        return Err("当前焦点没有选中文字。".into());
    }
    if count > max_ranges {
        return Err(format!("选区包含过多文本块 ({count}，上限 {max_ranges})"));
    }
    let mut combined = String::new();
    for s in ranges {
        if !s.is_empty() {
            if !combined.is_empty() {
                combined.push('\n');
            }
            combined.push_str(s);
            if combined.chars().count() > max_chars {
                return Err(format!("选区内容超出长度限制（最大支持 {max_chars} 字符）"));
            }
        }
    }
    if combined.trim().is_empty() {
        return Err("当前焦点没有选中文字。".into());
    }
    Ok(combined)
}

pub fn run_selection_policy<F1, F2, F3>(
    allow_clipboard_fallback: bool,
    try_uia: F1,
    try_native_edit: F2,
    try_clipboard: F3,
) -> Result<SelectionSuccess, String>
where
    F1: FnOnce() -> Result<StageProbe, String>,
    F2: FnOnce() -> Result<StageProbe, String>,
    F3: FnOnce() -> Result<SelectionSuccess, String>,
{
    match try_uia()? {
        StageProbe::Selected(text) => {
            return Ok(SelectionSuccess {
                text,
                method: RetrievalMethod::Accessibility,
                clipboard_status: ClipboardStatus::Unchanged,
            });
        }
        StageProbe::Empty => return Err("当前焦点没有选中文字。".into()),
        StageProbe::Unsupported => {}
    }

    match try_native_edit()? {
        StageProbe::Selected(text) => {
            return Ok(SelectionSuccess {
                text,
                method: RetrievalMethod::NativeControl,
                clipboard_status: ClipboardStatus::Unchanged,
            });
        }
        StageProbe::Empty => return Err("当前焦点没有选中文字。".into()),
        StageProbe::Unsupported => {}
    }

    if !allow_clipboard_fallback {
        return Err("当前焦点控件不支持只读选区读取，可在设置中开启划词剪贴板兼容回退。".into());
    }

    try_clipboard()
}

#[cfg(target_os = "windows")]
#[derive(Clone)]
struct SourceIdentity {
    hwnd: usize,
    pid: u32,
    focus_hwnd: Option<usize>,
    executable: String,
    window_class: String,
}

#[cfg(target_os = "windows")]
fn raw_hwnd(value: usize) -> HWND {
    HWND(value as *mut core::ffi::c_void)
}

#[cfg(target_os = "windows")]
fn read_class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 256];
    let len = unsafe { GetClassNameW(hwnd, &mut buf) }.max(0) as usize;
    String::from_utf16_lossy(&buf[..len])
}

#[cfg(target_os = "windows")]
fn capture_source_identity(self_pid: u32) -> Result<SourceIdentity, String> {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_invalid() {
            return Err("无法读取当前前台窗口。请先在其他应用里选中词句。".into());
        }
        let mut pid = 0u32;
        let thread = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if thread == 0 || pid == 0 || pid == self_pid {
            return Err("请先在其他应用里选中文字，再按划词快捷键。".into());
        }
        let mut info = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        let focus_hwnd =
            if GetGUIThreadInfo(thread, &mut info).is_ok() && !info.hwndFocus.is_invalid() {
                Some(info.hwndFocus.0 as usize)
            } else {
                None
            };
        let executable = match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(process) => {
                let mut buf = vec![0u16; 1024];
                let mut len = buf.len() as u32;
                let ok = QueryFullProcessImageNameW(
                    process,
                    PROCESS_NAME_WIN32,
                    PWSTR(buf.as_mut_ptr()),
                    &mut len,
                )
                .is_ok();
                let _ = CloseHandle(process);
                if ok {
                    let full = String::from_utf16_lossy(&buf[..len as usize]);
                    full.rsplit(['\\', '/']).next().unwrap_or(&full).to_string()
                } else {
                    String::new()
                }
            }
            Err(_) => String::new(),
        };
        let window_class = read_class_name(hwnd);
        Ok(SourceIdentity {
            hwnd: hwnd.0 as usize,
            pid,
            focus_hwnd,
            executable,
            window_class,
        })
    }
}

#[cfg(target_os = "windows")]
fn validate_source_unchanged(source: &SourceIdentity) -> Result<(), String> {
    unsafe {
        let hwnd = raw_hwnd(source.hwnd);
        if !IsWindow(Some(hwnd)).as_bool() {
            return Err("前台窗口已关闭，请重新选中文字。".into());
        }
        let mut pid = 0u32;
        let thread = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if GetForegroundWindow() != hwnd || pid != source.pid {
            return Err("前台窗口已切换，已取消划词读取。".into());
        }
        if let Some(expected_focus) = source.focus_hwnd {
            let mut info = GUITHREADINFO {
                cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            if GetGUIThreadInfo(thread, &mut info).is_ok() {
                let current_focus =
                    (!info.hwndFocus.is_invalid()).then_some(info.hwndFocus.0 as usize);
                if current_focus != Some(expected_focus) {
                    return Err("输入焦点已切换，已取消划词读取。".into());
                }
            }
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn check_password_hwnd(hwnd: HWND) -> Result<(), String> {
    let class = read_class_name(hwnd);
    let style = unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) };
    if is_password_edit_control(&class, style, ES_PASSWORD as isize) {
        return Err("受保护或密码输入框中的文字不可读取。".into());
    }
    Ok(())
}

#[cfg(target_os = "windows")]
struct ComInitGuard;

#[cfg(target_os = "windows")]
impl ComInitGuard {
    fn enter() -> Result<Self, String> {
        unsafe {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            if hr.is_ok() {
                Ok(Self)
            } else {
                Err(format!("COM 初始化失败: {hr}"))
            }
        }
    }
}

#[cfg(target_os = "windows")]
impl Drop for ComInitGuard {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}

#[cfg(target_os = "windows")]
fn read_via_uia(
    self_pid: u32,
    source: &SourceIdentity,
    deadline: Instant,
) -> Result<StageProbe, String> {
    let check_deadline = || {
        if Instant::now() >= deadline {
            Err("读取划词超时，请重试。".to_string())
        } else {
            Ok(())
        }
    };
    validate_source_unchanged(source)?;
    let _com = ComInitGuard::enter()?;
    unsafe {
        let uia: IUIAutomation2 = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| format!("无法访问辅助功能: {e}"))?;
        let _ = uia.SetConnectionTimeout(UIA_TIMEOUT_MS);
        let _ = uia.SetTransactionTimeout(UIA_TIMEOUT_MS);

        check_deadline()?;
        let Ok(focused) = uia.GetFocusedElement() else {
            return Ok(StageProbe::Unsupported);
        };

        check_deadline()?;
        let pid = focused
            .CurrentProcessId()
            .map_err(|_| "无法读取当前焦点进程信息。".to_string())?;

        check_deadline()?;
        let pass_res = focused
            .CurrentIsPassword()
            .map(|p| p.as_bool())
            .map_err(|e| e.to_string());
        validate_pid_and_protection(pid, self_pid, pass_res)?;

        check_deadline()?;
        let Ok(pattern) =
            focused.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
        else {
            return Ok(StageProbe::Unsupported);
        };

        check_deadline()?;
        let Ok(selection) = pattern.GetSelection() else {
            return Ok(StageProbe::Unsupported);
        };

        check_deadline()?;
        let count = selection
            .Length()
            .map_err(|e| format!("读取文本选区数量失败: {e}"))?;

        if count <= 0 {
            return Ok(StageProbe::Empty);
        }
        if count > MAX_SELECTION_RANGES {
            return Err(format!(
                "选区包含过多文本块 ({count}，上限 {MAX_SELECTION_RANGES})"
            ));
        }

        let mut string_ranges = Vec::with_capacity(count as usize);
        let mut text_units = 0usize;
        for i in 0..count {
            check_deadline()?;
            let range = selection
                .GetElement(i)
                .map_err(|e| format!("读取文本选区块 {i} 失败: {e}"))?;
            check_deadline()?;
            let remaining = MAX_SELECTION_CHARS.saturating_sub(text_units);
            let bstr = range
                .GetText((remaining + 1) as i32)
                .map_err(|e| format!("读取选区文本失败: {e}"))?;
            check_deadline()?;
            let text = bstr.to_string();
            if !text.is_empty() {
                text_units += text.encode_utf16().count() + usize::from(!string_ranges.is_empty());
                if text_units > MAX_SELECTION_CHARS {
                    return Err(format!(
                        "选区内容超出长度限制（最大支持 {MAX_SELECTION_CHARS} 字符）"
                    ));
                }
                string_ranges.push(text);
            }
        }

        validate_source_unchanged(source)?;
        match aggregate_selection_ranges(&string_ranges, MAX_SELECTION_RANGES, MAX_SELECTION_CHARS)
        {
            Ok(text) => Ok(StageProbe::Selected(text)),
            Err(err) if err == "当前焦点没有选中文字。" => Ok(StageProbe::Empty),
            Err(err) => Err(err),
        }
    }
}

#[cfg(target_os = "windows")]
fn send_message_timeout(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    deadline: Instant,
) -> Result<usize, String> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("读取划词超时，请重试。".into());
    }
    let mut result = 0usize;
    let res = unsafe {
        SendMessageTimeoutW(
            hwnd,
            message,
            wparam,
            lparam,
            SMTO_ABORTIFHUNG | SMTO_BLOCK | SMTO_ERRORONEXIT,
            remaining.as_millis().clamp(1, u32::MAX as u128) as u32,
            Some(&mut result),
        )
    };
    if res.0 == 0 {
        return Err("无法向原生编辑控件发送选区查询".into());
    }
    Ok(result)
}

#[cfg(target_os = "windows")]
fn read_via_native_edit(source: &SourceIdentity, deadline: Instant) -> Result<StageProbe, String> {
    validate_source_unchanged(source)?;
    let Some(focus_raw) = source.focus_hwnd else {
        return Ok(StageProbe::Unsupported);
    };
    let focus = raw_hwnd(focus_raw);
    check_password_hwnd(focus)?;
    let class = read_class_name(focus);
    if !class.eq_ignore_ascii_case("edit") {
        return Ok(StageProbe::Unsupported);
    }

    let read_sel = || -> Result<(u32, u32), String> {
        let mut start = 0u32;
        let mut end = 0u32;
        send_message_timeout(
            focus,
            EM_GETSEL,
            WPARAM(&mut start as *mut u32 as usize),
            LPARAM(&mut end as *mut u32 as isize),
            deadline,
        )?;
        Ok((start, end))
    };

    let (start, end) = match read_sel() {
        Ok(sel) => sel,
        Err(_) => return Ok(StageProbe::Unsupported),
    };
    if start == end {
        return Ok(StageProbe::Empty);
    }

    let length = match send_message_timeout(focus, WM_GETTEXTLENGTH, WPARAM(0), LPARAM(0), deadline)
    {
        Ok(len) => len,
        Err(_) => return Ok(StageProbe::Unsupported),
    };
    if length > 32 * 1024 * 1024 {
        return Err(format!(
            "选区内容超出长度限制（最大支持 {MAX_SELECTION_CHARS} 字符）"
        ));
    }
    let mut buf = vec![0u16; length + 1];
    let copied = send_message_timeout(
        focus,
        WM_GETTEXT,
        WPARAM(buf.len()),
        LPARAM(buf.as_mut_ptr() as isize),
        deadline,
    )?;
    if copied >= buf.len() || start > end || end as usize > copied {
        return Err("原生控件选区已变化，请重试。".into());
    }
    if read_sel()? != (start, end) {
        return Err("原生控件选区已变化，请重试。".into());
    }
    validate_source_unchanged(source)?;
    let text = String::from_utf16(&buf[start as usize..end as usize])
        .map_err(|_| "原生控件选区包含无效编码".to_string())?;
    if text.chars().count() > MAX_SELECTION_CHARS {
        return Err(format!(
            "选区内容超出长度限制（最大支持 {MAX_SELECTION_CHARS} 字符）"
        ));
    }
    if text.trim().is_empty() {
        Ok(StageProbe::Empty)
    } else {
        Ok(StageProbe::Selected(text))
    }
}

#[cfg(target_os = "windows")]
struct ClipboardOpenGuard;

#[cfg(target_os = "windows")]
impl Drop for ClipboardOpenGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

#[cfg(target_os = "windows")]
struct ClipboardSnapshot {
    entries: Vec<(u32, Vec<u8>)>,
    sequence: u32,
    complete: bool,
}

#[cfg(target_os = "windows")]
struct ClipboardMessageWindow {
    hwnd: HWND,
}

#[cfg(target_os = "windows")]
impl ClipboardMessageWindow {
    fn new() -> Result<Self, String> {
        let hwnd = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("STATIC"),
                w!(""),
                WINDOW_STYLE::default(),
                0,
                0,
                0,
                0,
                Some(HWND_MESSAGE),
                None,
                None,
                None,
            )
        }
        .map_err(|e| format!("无法创建剪贴板监听窗口: {e}"))?;
        if let Err(err) = unsafe { AddClipboardFormatListener(hwnd) } {
            unsafe {
                let _ = DestroyWindow(hwnd);
            }
            return Err(format!("注册剪贴板监听失败: {err}"));
        }
        Ok(Self { hwnd })
    }

    fn drain_updates(&self) {
        unsafe {
            let mut msg = MSG::default();
            // 清空本工作线程队列中所有待处理消息，避免 MsgWaitForMultipleObjects(QS_ALLINPUT) 空转。
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {}
        }
    }

    fn open_clipboard_with_retry(&self, deadline: Instant) -> Result<ClipboardOpenGuard, String> {
        loop {
            if unsafe { OpenClipboard(Some(self.hwnd)) }.is_ok() {
                return Ok(ClipboardOpenGuard);
            }
            if Instant::now() >= deadline {
                return Err("剪贴板正被其他程序占用，请稍后重试。".into());
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn snapshot(&self, deadline: Instant) -> Result<ClipboardSnapshot, String> {
        let _open = self.open_clipboard_with_retry(deadline)?;
        let sequence = unsafe { GetClipboardSequenceNumber() };
        let mut entries = Vec::new();
        let mut total_bytes = 0usize;
        let mut complete = true;
        let mut format = 0u32;
        let mut count = 0usize;
        let mut saw_dib = false;
        let mut saw_bitmap_or_palette = false;

        loop {
            format = unsafe { EnumClipboardFormats(format) };
            if format == 0 {
                break;
            }
            count += 1;
            if count > MAX_CLIPBOARD_FORMATS {
                complete = false;
                break;
            }
            if !is_hglobal_clipboard_format(format) {
                if matches!(format, 2 | 9) {
                    saw_bitmap_or_palette = true;
                } else {
                    complete = false;
                }
                continue;
            }
            let Ok(handle) = (unsafe { GetClipboardData(format) }) else {
                complete = false;
                continue;
            };
            if handle.is_invalid() {
                complete = false;
                continue;
            }
            let hglobal = HGLOBAL(handle.0);
            let size = unsafe { GlobalSize(hglobal) };
            if size == 0 {
                complete = false;
                continue;
            }
            if total_bytes.saturating_add(size) > MAX_CLIPBOARD_SNAPSHOT_BYTES {
                complete = false;
                break;
            }
            let ptr = unsafe { GlobalLock(hglobal) } as *const u8;
            if ptr.is_null() {
                complete = false;
                continue;
            }
            let slice = unsafe { std::slice::from_raw_parts(ptr, size) };
            let data = slice.to_vec();
            unsafe {
                let _ = GlobalUnlock(hglobal);
            }
            if matches!(format, CF_DIB | CF_DIBV5) {
                saw_dib = true;
            }
            total_bytes += data.len();
            entries.push((format, data));
        }
        if saw_bitmap_or_palette && !saw_dib {
            complete = false;
        }

        Ok(ClipboardSnapshot {
            entries,
            sequence,
            complete,
        })
    }

    fn read_unicode_text(&self, deadline: Instant) -> Result<(u32, String), String> {
        let _open = self.open_clipboard_with_retry(deadline)?;
        let sequence = unsafe { GetClipboardSequenceNumber() };
        let handle = unsafe { GetClipboardData(CF_UNICODETEXT) }
            .map_err(|_| "当前焦点没有选中文字。".to_string())?;
        if handle.is_invalid() {
            return Err("当前焦点没有选中文字。".into());
        }
        let hglobal = HGLOBAL(handle.0);
        let size = unsafe { GlobalSize(hglobal) };
        if size == 0 {
            return Err("当前焦点没有选中文字。".into());
        }
        let ptr = unsafe { GlobalLock(hglobal) } as *const u8;
        if ptr.is_null() {
            return Err("当前焦点没有选中文字。".into());
        }
        let slice = unsafe { std::slice::from_raw_parts(ptr, size) };
        let decode_result = decode_utf16_clipboard_bytes(slice, MAX_SELECTION_CHARS);
        unsafe {
            let _ = GlobalUnlock(hglobal);
        }
        let text = decode_result?;
        Ok((sequence, text))
    }

    fn restore(&self, snapshot: ClipboardSnapshot, copied_sequence: u32) -> ClipboardStatus {
        let current_sequence = unsafe { GetClipboardSequenceNumber() };
        let decision =
            evaluate_clipboard_restore(snapshot.complete, copied_sequence, current_sequence);
        if decision != ClipboardStatus::Restored {
            return decision;
        }
        let deadline = Instant::now() + Duration::from_millis(120);
        let Ok(_open) = self.open_clipboard_with_retry(deadline) else {
            return ClipboardStatus::Unknown;
        };
        let sequence_in_lock = unsafe { GetClipboardSequenceNumber() };
        let locked_decision =
            evaluate_clipboard_restore(snapshot.complete, copied_sequence, sequence_in_lock);
        if locked_decision != ClipboardStatus::Restored {
            return locked_decision;
        }
        if unsafe { EmptyClipboard() }.is_err() {
            return ClipboardStatus::Unknown;
        }
        for (format, bytes) in snapshot.entries {
            let Ok(hglobal) = (unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes.len()) }) else {
                return ClipboardStatus::PreservationIncomplete;
            };
            let ptr = unsafe { GlobalLock(hglobal) } as *mut u8;
            if ptr.is_null() {
                unsafe {
                    let _ = GlobalFree(Some(hglobal));
                }
                return ClipboardStatus::PreservationIncomplete;
            }
            unsafe {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
                let _ = GlobalUnlock(hglobal);
            }
            if unsafe { SetClipboardData(format, Some(HANDLE(hglobal.0))) }.is_err() {
                unsafe {
                    let _ = GlobalFree(Some(hglobal));
                }
                return ClipboardStatus::PreservationIncomplete;
            }
        }
        ClipboardStatus::Restored
    }
}

#[cfg(target_os = "windows")]
impl Drop for ClipboardMessageWindow {
    fn drop(&mut self) {
        unsafe {
            let _ = RemoveClipboardFormatListener(self.hwnd);
            let _ = DestroyWindow(self.hwnd);
        }
    }
}

#[cfg(target_os = "windows")]
fn key_is_down(vk: VIRTUAL_KEY) -> bool {
    (unsafe { GetAsyncKeyState(i32::from(vk.0)) } as u16 & 0x8000) != 0
}

#[cfg(target_os = "windows")]
fn inject_ctrl_c() -> Result<(), String> {
    let make_key = |vk: VIRTUAL_KEY, key_up: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if key_up {
                    KEYEVENTF_KEYUP
                } else {
                    Default::default()
                },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };

    let mut inputs = Vec::with_capacity(14);
    // 先释放全局热键可能尚未松开的 Alt / Shift / Win 修饰键，避免变成 Ctrl+Alt+C 或 Ctrl+Shift+C。
    for modifier in [
        VK_LMENU, VK_RMENU, VK_MENU, VK_LSHIFT, VK_RSHIFT, VK_SHIFT, VK_LWIN, VK_RWIN,
    ] {
        if key_is_down(modifier) {
            inputs.push(make_key(modifier, true));
        }
    }

    let ctrl_already_down =
        key_is_down(VK_CONTROL) || key_is_down(VK_LCONTROL) || key_is_down(VK_RCONTROL);
    if !ctrl_already_down {
        inputs.push(make_key(VK_CONTROL, false));
    }
    inputs.push(make_key(VK_C, false));
    inputs.push(make_key(VK_C, true));
    if !ctrl_already_down {
        inputs.push(make_key(VK_CONTROL, true));
    }

    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        return Err("发送复制快捷键失败".into());
    }
    Ok(())
}

#[cfg(target_os = "windows")]
struct ClipboardBrokerJob {
    source: SourceIdentity,
    deadline: Instant,
    reply: mpsc::Sender<Result<SelectionSuccess, String>>,
}

#[cfg(target_os = "windows")]
fn run_clipboard_transaction(
    win: &ClipboardMessageWindow,
    source: &SourceIdentity,
    deadline: Instant,
) -> Result<SelectionSuccess, String> {
    validate_source_unchanged(source)?;
    if is_terminal_process_or_class(&source.executable, &source.window_class) {
        return Err("当前焦点为终端窗口，已禁用模拟复制回退。".into());
    }
    if let Some(focus) = source.focus_hwnd {
        check_password_hwnd(raw_hwnd(focus))?;
    }

    let snapshot = win.snapshot(deadline)?;
    validate_source_unchanged(source)?;
    win.drain_updates();
    inject_ctrl_c()?;

    let mut observed_seq: Option<u32> = None;
    while Instant::now() < deadline {
        win.drain_updates();
        let current = unsafe { GetClipboardSequenceNumber() };
        if current != snapshot.sequence {
            observed_seq = Some(current);
            break;
        }
        let remaining_ms = deadline
            .saturating_duration_since(Instant::now())
            .as_millis()
            .clamp(1, 30) as u32;
        unsafe {
            let _ = MsgWaitForMultipleObjects(None, false, remaining_ms, QS_ALLINPUT);
        }
    }

    let Some(changed_seq) = observed_seq else {
        return Err("当前焦点没有选中文字。".into());
    };

    let read_result = win.read_unicode_text(deadline);
    match read_result {
        Ok((copied_seq, text)) => {
            let status = win.restore(snapshot, copied_seq);
            if text.trim().is_empty() {
                Err("当前焦点没有选中文字。".into())
            } else {
                Ok(SelectionSuccess {
                    text,
                    method: RetrievalMethod::Clipboard,
                    clipboard_status: status,
                })
            }
        }
        Err(err) => {
            // 仅按最初观测到的变化序列号尝试恢复，若中途被其他程序再次改写则不覆盖。
            let _ = win.restore(snapshot, changed_seq);
            Err(err)
        }
    }
}

#[cfg(target_os = "windows")]
fn read_via_clipboard(
    source: SourceIdentity,
    deadline: Instant,
) -> Result<SelectionSuccess, String> {
    static BROKER: OnceLock<Result<mpsc::Sender<ClipboardBrokerJob>, String>> = OnceLock::new();
    let sender = BROKER
        .get_or_init(|| {
            let (tx, rx) = mpsc::channel::<ClipboardBrokerJob>();
            std::thread::Builder::new()
                .name("lexhalo-clipboard-selection".into())
                .spawn(move || {
                    let win = ClipboardMessageWindow::new();
                    while let Ok(job) = rx.recv() {
                        let result = match &win {
                            Ok(win) => run_clipboard_transaction(win, &job.source, job.deadline),
                            Err(err) => Err(err.clone()),
                        };
                        let _ = job.reply.send(result);
                    }
                })
                .map_err(|e| format!("启动剪贴板工作线程失败: {e}"))?;
            Ok(tx)
        })
        .as_ref()
        .map_err(Clone::clone)?;

    let (reply_tx, reply_rx) = mpsc::channel();
    sender
        .send(ClipboardBrokerJob {
            source,
            deadline,
            reply: reply_tx,
        })
        .map_err(|_| "剪贴板工作线程不可用".to_string())?;
    let wait = deadline.saturating_duration_since(Instant::now()) + Duration::from_millis(200);
    reply_rx
        .recv_timeout(wait)
        .map_err(|_| "读取划词超时，请重试。".to_string())?
}

#[cfg(target_os = "windows")]
struct WorkerJob {
    allow_clipboard_fallback: bool,
    deadline: Instant,
    reply: mpsc::Sender<Result<String, String>>,
    busy: Arc<AtomicBool>,
}

#[cfg(target_os = "windows")]
impl Drop for WorkerJob {
    fn drop(&mut self) {
        self.busy.store(false, Ordering::Release);
    }
}

#[cfg(target_os = "windows")]
struct SelectionWorker {
    sender: mpsc::SyncSender<WorkerJob>,
    busy: Arc<AtomicBool>,
}

#[cfg(target_os = "windows")]
impl SelectionWorker {
    fn global() -> Result<&'static Self, String> {
        static WORKER: OnceLock<Result<SelectionWorker, String>> = OnceLock::new();
        WORKER
            .get_or_init(|| {
                let (sender, receiver) = mpsc::sync_channel::<WorkerJob>(1);
                let busy = Arc::new(AtomicBool::new(false));
                std::thread::Builder::new()
                    .name("lexhalo-windows-selection".into())
                    .spawn(move || {
                        while let Ok(job) = receiver.recv() {
                            let res = execute_windows_selection(
                                job.allow_clipboard_fallback,
                                job.deadline,
                            );
                            let _ = job.reply.send(res);
                        }
                    })
                    .map_err(|e| format!("启动划词工作线程失败: {e}"))?;
                Ok(SelectionWorker { sender, busy })
            })
            .as_ref()
            .map_err(Clone::clone)
    }

    fn submit(&self, allow_clipboard_fallback: bool) -> Result<String, String> {
        self.busy
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "正在读取划词，请稍候。".to_string())?;
        let deadline = Instant::now() + Duration::from_millis(TOTAL_SELECTION_TIMEOUT_MS);
        let (reply_tx, reply_rx) = mpsc::channel();
        let job = WorkerJob {
            allow_clipboard_fallback,
            deadline,
            reply: reply_tx,
            busy: Arc::clone(&self.busy),
        };
        if self.sender.try_send(job).is_err() {
            return Err("划词工作线程正忙，请稍候重试。".into());
        }
        let wait = Duration::from_millis(TOTAL_SELECTION_TIMEOUT_MS + 250);
        reply_rx
            .recv_timeout(wait)
            .map_err(|_| "读取划词超时，请重试。".to_string())?
    }
}

#[cfg(target_os = "windows")]
fn execute_windows_selection(
    allow_clipboard_fallback: bool,
    total_deadline: Instant,
) -> Result<String, String> {
    let self_pid = std::process::id();
    let source = capture_source_identity(self_pid)?;
    let stage_deadline = |ms: u64| total_deadline.min(Instant::now() + Duration::from_millis(ms));

    let success = run_selection_policy(
        allow_clipboard_fallback,
        || read_via_uia(self_pid, &source, stage_deadline(UIA_STAGE_BUDGET_MS)),
        || read_via_native_edit(&source, stage_deadline(NATIVE_EDIT_STAGE_BUDGET_MS)),
        || read_via_clipboard(source.clone(), stage_deadline(CLIPBOARD_STAGE_BUDGET_MS)),
    )?;
    Ok(success.text)
}

#[cfg(target_os = "windows")]
pub fn read_focused_text() -> Result<String, String> {
    read_focused_text_with_options(true)
}

#[cfg(target_os = "windows")]
pub fn read_focused_text_with_options(allow_clipboard_fallback: bool) -> Result<String, String> {
    SelectionWorker::global()?.submit(allow_clipboard_fallback)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_pid_and_protection_rejects_self_process() {
        let err = validate_pid_and_protection(1234, 1234, Ok(false)).unwrap_err();
        assert_eq!(err, "请先在其他应用里选中文字，再按划词快捷键。");
    }

    #[test]
    fn test_validate_pid_and_protection_rejects_zero_pid() {
        let err = validate_pid_and_protection(0, 1234, Ok(false)).unwrap_err();
        assert_eq!(err, "请先在其他应用里选中文字，再按划词快捷键。");
    }

    #[test]
    fn test_validate_pid_and_protection_rejects_password_control() {
        let err = validate_pid_and_protection(5678, 1234, Ok(true)).unwrap_err();
        assert_eq!(err, "受保护或密码输入框中的文字不可读取。");
    }

    #[test]
    fn test_validate_pid_and_protection_rejects_on_query_error() {
        let err = validate_pid_and_protection(5678, 1234, Err("query failed".into())).unwrap_err();
        assert!(err.contains("无法验证焦点控件保护状态"));
    }

    #[test]
    fn test_validate_pid_and_protection_accepts_normal() {
        assert!(validate_pid_and_protection(5678, 1234, Ok(false)).is_ok());
    }

    #[test]
    fn test_aggregate_selection_ranges_empty() {
        let err = aggregate_selection_ranges(&[], 10, 100).unwrap_err();
        assert_eq!(err, "当前焦点没有选中文字。");
    }

    #[test]
    fn test_aggregate_selection_ranges_whitespace_only() {
        let err = aggregate_selection_ranges(&["   ".into(), "\n\t".into()], 10, 100).unwrap_err();
        assert_eq!(err, "当前焦点没有选中文字。");
    }

    #[test]
    fn test_aggregate_selection_ranges_exceed_count() {
        let ranges: Vec<String> = (0..5).map(|i| format!("text{i}")).collect();
        let err = aggregate_selection_ranges(&ranges, 3, 100).unwrap_err();
        assert!(err.contains("选区包含过多文本块"));
    }

    #[test]
    fn test_aggregate_selection_ranges_exceed_length() {
        let ranges = vec!["abcdefghijk".to_string()];
        let err = aggregate_selection_ranges(&ranges, 10, 10).unwrap_err();
        assert!(err.contains("选区内容超出长度限制"));
    }

    #[test]
    fn test_aggregate_selection_ranges_valid_multiline() {
        let ranges = vec!["Hello".to_string(), "World".to_string()];
        let combined = aggregate_selection_ranges(&ranges, 10, 100).expect("valid aggregate");
        assert_eq!(combined, "Hello\nWorld");
    }

    #[test]
    fn test_terminal_safeguard_blocks_terminals_and_allows_normal_apps() {
        assert!(is_terminal_process_or_class(
            "WindowsTerminal.exe",
            "ApplicationFrameWindow"
        ));
        assert!(is_terminal_process_or_class(
            "C:\\Windows\\System32\\cmd.exe",
            "Edit"
        ));
        assert!(is_terminal_process_or_class("pwsh.exe", "Other"));
        assert!(is_terminal_process_or_class(
            "custom.exe",
            "ConsoleWindowClass"
        ));
        assert!(is_terminal_process_or_class(
            "custom.exe",
            "CASCADIA_HOSTING_WINDOW_CLASS"
        ));
        assert!(!is_terminal_process_or_class(
            "chrome.exe",
            "Chrome_WidgetWin_1"
        ));
        assert!(!is_terminal_process_or_class(
            "Code.exe",
            "Chrome_WidgetWin_1"
        ));
    }

    #[test]
    fn test_password_edit_control_detection() {
        const MASK: isize = 0x0020;
        assert!(is_password_edit_control("Edit", MASK, MASK));
        assert!(is_password_edit_control("RICHEDIT50W", MASK | 0x0001, MASK));
        assert!(!is_password_edit_control("Edit", 0x0001, MASK));
        assert!(!is_password_edit_control("Static", MASK, MASK));
    }

    #[test]
    fn test_clipboard_restore_decision_prevents_overwriting_newer_writes() {
        assert_eq!(
            evaluate_clipboard_restore(true, 42, 42),
            ClipboardStatus::Restored
        );
        assert_eq!(
            evaluate_clipboard_restore(true, 42, 43),
            ClipboardStatus::Superseded
        );
        assert_eq!(
            evaluate_clipboard_restore(false, 42, 42),
            ClipboardStatus::PreservationIncomplete
        );
        assert_eq!(
            evaluate_clipboard_restore(false, 42, 44),
            ClipboardStatus::Superseded
        );
    }

    #[test]
    fn test_decode_utf16_clipboard_bytes() {
        let mut raw = Vec::new();
        for unit in "你好 LexHalo 🚀\0trailing".encode_utf16() {
            raw.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(
            decode_utf16_clipboard_bytes(&raw, 100).unwrap(),
            "你好 LexHalo 🚀"
        );
        assert!(decode_utf16_clipboard_bytes(&[0x41], 100).is_err());
        assert!(decode_utf16_clipboard_bytes(&[0x41, 0x00], 100).is_err());
        assert!(decode_utf16_clipboard_bytes(&raw, 3).is_err());
    }

    #[test]
    fn test_three_stage_selection_policy() {
        // Stage 1 hit
        let res = run_selection_policy(
            true,
            || Ok(StageProbe::Selected("from uia".into())),
            || panic!("stage 2 should not run"),
            || panic!("stage 3 should not run"),
        )
        .unwrap();
        assert_eq!(res.text, "from uia");
        assert_eq!(res.method, RetrievalMethod::Accessibility);

        // Stage 1 unsupported -> Stage 2 hit
        let res = run_selection_policy(
            false,
            || Ok(StageProbe::Unsupported),
            || Ok(StageProbe::Selected("from native edit".into())),
            || panic!("stage 3 should not run"),
        )
        .unwrap();
        assert_eq!(res.text, "from native edit");
        assert_eq!(res.method, RetrievalMethod::NativeControl);

        // Stage 1 & 2 unsupported, clipboard fallback disabled -> error, no stage 3
        let err = run_selection_policy(
            false,
            || Ok(StageProbe::Unsupported),
            || Ok(StageProbe::Unsupported),
            || panic!("clipboard must not run when disabled"),
        )
        .unwrap_err();
        assert!(err.contains("划词剪贴板兼容回退"));

        // Stage 1 & 2 unsupported, clipboard fallback enabled -> Stage 3 hit
        let res = run_selection_policy(
            true,
            || Ok(StageProbe::Unsupported),
            || Ok(StageProbe::Unsupported),
            || {
                Ok(SelectionSuccess {
                    text: "from clipboard".into(),
                    method: RetrievalMethod::Clipboard,
                    clipboard_status: ClipboardStatus::Restored,
                })
            },
        )
        .unwrap();
        assert_eq!(res.text, "from clipboard");
        assert_eq!(res.method, RetrievalMethod::Clipboard);
        assert_eq!(res.clipboard_status, ClipboardStatus::Restored);

        // Protected content error on Stage 1 aborts immediately without Stage 2/3
        let err = run_selection_policy(
            true,
            || Err("受保护或密码输入框中的文字不可读取。".into()),
            || panic!("stage 2 must not run after protected error"),
            || panic!("stage 3 must not run after protected error"),
        )
        .unwrap_err();
        assert_eq!(err, "受保护或密码输入框中的文字不可读取。");
    }
}
