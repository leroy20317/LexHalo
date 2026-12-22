//! 平台开机启动接入。macOS 使用 SMAppService.mainApp 注册系统登录项，Windows 使用当前用户 Run 注册表项。

use serde::Serialize;
use std::path::Path;
#[cfg(target_os = "windows")]
use std::path::PathBuf;

#[cfg(target_os = "windows")]
use windows::core::PCWSTR;
#[cfg(target_os = "windows")]
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
#[cfg(target_os = "windows")]
use windows::Win32::System::Registry::{
    RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ,
};

const LABEL: &str = "app.lexhalo.desktop";
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const WINDOWS_RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginItemStatus {
    pub enabled: bool,
    pub supported: bool,
    pub path: String,
    pub message: String,
}

#[tauri::command]
pub fn set_login_item(enabled: bool) -> Result<LoginItemStatus, String> {
    #[cfg(target_os = "macos")]
    {
        return set_macos(enabled);
    }
    #[cfg(target_os = "windows")]
    {
        return set_windows(enabled);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = enabled;
        Err("开机启动尚未在本平台实现".into())
    }
}

#[tauri::command]
pub fn query_login_item() -> Result<LoginItemStatus, String> {
    #[cfg(target_os = "macos")]
    {
        return Ok(query_macos());
    }
    #[cfg(target_os = "windows")]
    {
        return query_windows();
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Ok(LoginItemStatus {
            enabled: false,
            supported: false,
            path: String::new(),
            message: "开机启动尚未在本平台实现".into(),
        })
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SmAppServiceStatus {
    NotRegistered,
    Enabled,
    RequiresApproval,
    NotFound,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl SmAppServiceStatus {
    fn from_raw(raw: isize) -> Self {
        match raw {
            0 => Self::NotRegistered,
            1 => Self::Enabled,
            2 => Self::RequiresApproval,
            _ => Self::NotFound,
        }
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
trait MacOsLoginItemApi {
    fn status(&self) -> SmAppServiceStatus;
    fn register(&self) -> Result<(), String>;
    fn unregister(&self) -> Result<(), String>;
    fn open_login_items_settings(&self);
    fn cleanup_legacy_launch_agent(&self);
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn resolve_app_bundle_path(exe: &Path) -> String {
    for ancestor in exe.ancestors() {
        if ancestor
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
        {
            return ancestor.display().to_string();
        }
    }
    exe.display().to_string()
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn apply_macos_login_item(
    enabled: bool,
    bundle_path: &str,
    api: &dyn MacOsLoginItemApi,
) -> Result<LoginItemStatus, String> {
    api.cleanup_legacy_launch_agent();

    if enabled {
        if api.status() == SmAppServiceStatus::Enabled {
            return Ok(LoginItemStatus {
                enabled: true,
                supported: true,
                path: bundle_path.to_string(),
                message: "已启用 macOS 登录项".into(),
            });
        }
        let register_res = api.register();
        match api.status() {
            SmAppServiceStatus::Enabled => Ok(LoginItemStatus {
                enabled: true,
                supported: true,
                path: bundle_path.to_string(),
                message: "已启用 macOS 登录项".into(),
            }),
            SmAppServiceStatus::RequiresApproval => {
                api.open_login_items_settings();
                Ok(LoginItemStatus {
                    enabled: false,
                    supported: true,
                    path: bundle_path.to_string(),
                    message: "请在「系统设置 → 通用 → 登录项与扩展」中允许 LexHalo".into(),
                })
            }
            _ => match register_res {
                Err(error) => Err(format!("启用 macOS 登录项失败：{error}")),
                Ok(()) => Err("未能确认 macOS 登录项已启用，请确认从 LexHalo.app 运行".into()),
            },
        }
    } else {
        if matches!(
            api.status(),
            SmAppServiceStatus::NotRegistered | SmAppServiceStatus::NotFound
        ) {
            return Ok(LoginItemStatus {
                enabled: false,
                supported: true,
                path: String::new(),
                message: "已关闭 macOS 登录项".into(),
            });
        }
        let unregister_res = api.unregister();
        match api.status() {
            SmAppServiceStatus::NotRegistered | SmAppServiceStatus::NotFound => {
                Ok(LoginItemStatus {
                    enabled: false,
                    supported: true,
                    path: String::new(),
                    message: "已关闭 macOS 登录项".into(),
                })
            }
            _ => match unregister_res {
                Err(error) => Err(format!("关闭 macOS 登录项失败：{error}")),
                Ok(()) => Err("未能确认 macOS 登录项已关闭".into()),
            },
        }
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn query_macos_login_item(bundle_path: &str, api: &dyn MacOsLoginItemApi) -> LoginItemStatus {
    match api.status() {
        SmAppServiceStatus::Enabled => LoginItemStatus {
            enabled: true,
            supported: true,
            path: bundle_path.to_string(),
            message: "已启用 macOS 登录项".into(),
        },
        SmAppServiceStatus::RequiresApproval => LoginItemStatus {
            enabled: false,
            supported: true,
            path: bundle_path.to_string(),
            message: "请在「系统设置 → 通用 → 登录项与扩展」中允许 LexHalo".into(),
        },
        SmAppServiceStatus::NotRegistered => LoginItemStatus {
            enabled: false,
            supported: true,
            path: String::new(),
            message: "未启用 macOS 登录项".into(),
        },
        SmAppServiceStatus::NotFound => LoginItemStatus {
            enabled: false,
            supported: true,
            path: String::new(),
            message: "当前运行方式未注册为 macOS 应用包".into(),
        },
    }
}

#[cfg(target_os = "macos")]
mod macos_sm {
    use super::{MacOsLoginItemApi, SmAppServiceStatus, LABEL};
    use objc2::msg_send;
    use objc2::rc::autoreleasepool;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2_foundation::NSString;
    use std::path::PathBuf;

    #[link(name = "ServiceManagement", kind = "framework")]
    extern "C" {}

    fn sm_app_service_class() -> Option<&'static AnyClass> {
        AnyClass::get(c"SMAppService")
    }

    unsafe fn main_app_service() -> Option<*mut AnyObject> {
        let cls = sm_app_service_class()?;
        let service: *mut AnyObject = msg_send![cls, mainAppService];
        (!service.is_null()).then_some(service)
    }

    unsafe fn describe_nserror(err: *mut AnyObject) -> String {
        if err.is_null() {
            return "未知系统错误".into();
        }
        let desc: *mut NSString = msg_send![err, localizedDescription];
        let code: isize = msg_send![err, code];
        let text = if !desc.is_null() {
            (*desc).to_string()
        } else {
            "系统拒绝修改登录项".into()
        };
        format!("{text} (code {code})")
    }

    pub struct RealSmAppService;

    impl MacOsLoginItemApi for RealSmAppService {
        fn status(&self) -> SmAppServiceStatus {
            autoreleasepool(|_| unsafe {
                let Some(service) = main_app_service() else {
                    return SmAppServiceStatus::NotFound;
                };
                let raw: isize = msg_send![service, status];
                SmAppServiceStatus::from_raw(raw)
            })
        }

        fn register(&self) -> Result<(), String> {
            autoreleasepool(|_| unsafe {
                let Some(service) = main_app_service() else {
                    return Err("当前 macOS 版本不支持 SMAppService".into());
                };
                let mut err: *mut AnyObject = std::ptr::null_mut();
                let ok: Bool = msg_send![service, registerAndReturnError: &mut err];
                if ok.as_bool() {
                    Ok(())
                } else {
                    Err(describe_nserror(err))
                }
            })
        }

        fn unregister(&self) -> Result<(), String> {
            autoreleasepool(|_| unsafe {
                let Some(service) = main_app_service() else {
                    return Err("当前 macOS 版本不支持 SMAppService".into());
                };
                let mut err: *mut AnyObject = std::ptr::null_mut();
                let ok: Bool = msg_send![service, unregisterAndReturnError: &mut err];
                if ok.as_bool() {
                    Ok(())
                } else {
                    Err(describe_nserror(err))
                }
            })
        }

        fn open_login_items_settings(&self) {
            autoreleasepool(|_| unsafe {
                if let Some(cls) = sm_app_service_class() {
                    let _: () = msg_send![cls, openSystemSettingsLoginItems];
                }
            });
        }

        fn cleanup_legacy_launch_agent(&self) {
            let Ok(home) = std::env::var("HOME") else {
                return;
            };
            let plist = PathBuf::from(home)
                .join("Library/LaunchAgents")
                .join(format!("{LABEL}.plist"));
            if !plist.exists() {
                return;
            }
            let _ = std::fs::remove_file(&plist);
            let domain = format!("gui/{}", unsafe { libc::getuid() });
            let spec = format!("{domain}/{LABEL}");
            let our_pid = std::process::id();
            let managing_self = std::process::Command::new("/bin/launchctl")
                .args(["print", &spec])
                .output()
                .ok()
                .filter(|out| out.status.success())
                .map(|out| {
                    let text = String::from_utf8_lossy(&out.stdout);
                    text.lines()
                        .any(|line| line.trim() == format!("pid = {our_pid}"))
                })
                .unwrap_or(false);
            if !managing_self {
                let _ = std::process::Command::new("/bin/launchctl")
                    .args(["bootout", &spec])
                    .output();
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn current_macos_bundle_path() -> String {
    std::env::current_exe()
        .map(|exe| resolve_app_bundle_path(&exe))
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn set_macos(enabled: bool) -> Result<LoginItemStatus, String> {
    let bundle_path = current_macos_bundle_path();
    apply_macos_login_item(enabled, &bundle_path, &macos_sm::RealSmAppService)
}

#[cfg(target_os = "macos")]
fn query_macos() -> LoginItemStatus {
    let bundle_path = current_macos_bundle_path();
    query_macos_login_item(&bundle_path, &macos_sm::RealSmAppService)
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
trait WindowsRunStore {
    fn get_run_value(&self, name: &str) -> Result<Option<String>, String>;
    fn set_run_value(&self, name: &str, path: &str) -> Result<(), String>;
    fn delete_run_value(&self, name: &str) -> Result<(), String>;
}

#[cfg(target_os = "windows")]
struct RealWindowsStore;

#[cfg(target_os = "windows")]
impl WindowsRunStore for RealWindowsStore {
    fn get_run_value(&self, name: &str) -> Result<Option<String>, String> {
        let subkey: Vec<u16> = WINDOWS_RUN_SUBKEY.encode_utf16().chain(Some(0)).collect();
        let name_wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
        let mut byte_len: u32 = 0;

        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey.as_ptr()),
                PCWSTR(name_wide.as_ptr()),
                RRF_RT_REG_SZ,
                None,
                None,
                Some(&mut byte_len),
            )
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != ERROR_SUCCESS {
            return Err(format!("查询注册表失败，错误代码: {}", status.0));
        }

        let char_len = (byte_len as usize + 1) / 2;
        let mut buf = vec![0u16; char_len];

        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey.as_ptr()),
                PCWSTR(name_wide.as_ptr()),
                RRF_RT_REG_SZ,
                None,
                Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
                Some(&mut byte_len),
            )
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != ERROR_SUCCESS {
            return Err(format!("读取注册表失败，错误代码: {}", status.0));
        }

        while let Some(&0) = buf.last() {
            buf.pop();
        }
        String::from_utf16(&buf)
            .map(Some)
            .map_err(|error| format!("注册表项编码无效: {error}"))
    }

    fn set_run_value(&self, name: &str, path: &str) -> Result<(), String> {
        let subkey: Vec<u16> = WINDOWS_RUN_SUBKEY.encode_utf16().chain(Some(0)).collect();
        let name_wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
        let value_wide: Vec<u16> = path.encode_utf16().chain(Some(0)).collect();
        let byte_len = (value_wide.len() * std::mem::size_of::<u16>()) as u32;

        let status = unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey.as_ptr()),
                PCWSTR(name_wide.as_ptr()),
                REG_SZ.0,
                Some(value_wide.as_ptr() as *const core::ffi::c_void),
                byte_len,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(format!("写入注册表失败，错误代码: {}", status.0));
        }
        Ok(())
    }

    fn delete_run_value(&self, name: &str) -> Result<(), String> {
        let subkey: Vec<u16> = WINDOWS_RUN_SUBKEY.encode_utf16().chain(Some(0)).collect();
        let name_wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();

        let status = unsafe {
            RegDeleteKeyValueW(
                HKEY_CURRENT_USER,
                PCWSTR(subkey.as_ptr()),
                PCWSTR(name_wide.as_ptr()),
            )
        };
        if status == ERROR_SUCCESS || status == ERROR_FILE_NOT_FOUND {
            Ok(())
        } else {
            Err(format!("移除注册表项失败，错误代码: {}", status.0))
        }
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn windows_paths_match(a: &str, b: &str) -> bool {
    let norm_a = a.trim().replace('/', "\\");
    let norm_b = b.trim().replace('/', "\\");
    norm_a.eq_ignore_ascii_case(&norm_b)
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn parse_run_command_line(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with('"') {
        if let Some(end) = trimmed[1..].find('"') {
            return trimmed[1..=end].to_string();
        }
    }
    trimmed.to_string()
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn apply_windows(
    enabled: bool,
    exe: &Path,
    store: &dyn WindowsRunStore,
) -> Result<LoginItemStatus, String> {
    let previous = store.get_run_value(LABEL)?;
    if enabled {
        let exe_str = exe.to_str().unwrap_or_default().trim();
        let clean_path = exe_str.trim_matches('"').trim();
        if clean_path.is_empty() {
            return Err("可执行文件路径为空，无法设置开机启动".into());
        }
        let command_line = format!("\"{clean_path}\"");
        if let Err(cause) = store.set_run_value(LABEL, &command_line) {
            return Err(windows_restore_error(
                store,
                previous.as_deref(),
                format!("写入注册表失败: {cause}"),
            ));
        }
        let status = query_windows_with(store).map_err(|error| {
            windows_restore_error(
                store,
                previous.as_deref(),
                format!("设置开机启动后验证失败: {error}"),
            )
        })?;
        if !status.enabled || !windows_paths_match(&status.path, clean_path) {
            let cause = if !status.enabled {
                "写入注册表后未能确认开机启动项".to_string()
            } else {
                format!(
                    "写入注册表后路径不匹配: 期望 {clean_path}，实际 {}",
                    status.path
                )
            };
            return Err(windows_restore_error(store, previous.as_deref(), cause));
        }
        Ok(LoginItemStatus {
            enabled: true,
            supported: true,
            path: clean_path.to_string(),
            message: "已启用 Windows 开机启动".into(),
        })
    } else {
        if let Err(cause) = store.delete_run_value(LABEL) {
            return Err(windows_restore_error(
                store,
                previous.as_deref(),
                format!("移除注册表项失败: {cause}"),
            ));
        }
        let status = query_windows_with(store).map_err(|error| {
            windows_restore_error(
                store,
                previous.as_deref(),
                format!("关闭开机启动后验证失败: {error}"),
            )
        })?;
        if status.enabled {
            return Err(windows_restore_error(
                store,
                previous.as_deref(),
                "移除注册表项后开机启动仍处于启用状态".into(),
            ));
        }
        Ok(LoginItemStatus {
            enabled: false,
            supported: true,
            path: String::new(),
            message: "已关闭 Windows 开机启动".into(),
        })
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn windows_restore_error(
    store: &dyn WindowsRunStore,
    previous: Option<&str>,
    cause: String,
) -> String {
    let restored = match previous {
        Some(value) => store.set_run_value(LABEL, value),
        None => store.delete_run_value(LABEL),
    };
    match restored {
        Ok(()) => cause,
        Err(error) => format!("{cause}；恢复原开机启动项失败：{error}"),
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn query_windows_with(store: &dyn WindowsRunStore) -> Result<LoginItemStatus, String> {
    match store.get_run_value(LABEL)? {
        Some(raw) => {
            let clean_path = parse_run_command_line(&raw);
            if clean_path.is_empty() {
                Ok(LoginItemStatus {
                    enabled: false,
                    supported: true,
                    path: String::new(),
                    message: "未配置 Windows 开机启动".into(),
                })
            } else {
                Ok(LoginItemStatus {
                    enabled: true,
                    supported: true,
                    path: clean_path,
                    message: "已启用 Windows 开机启动".into(),
                })
            }
        }
        None => Ok(LoginItemStatus {
            enabled: false,
            supported: true,
            path: String::new(),
            message: "未配置 Windows 开机启动".into(),
        }),
    }
}

#[cfg(target_os = "windows")]
fn set_windows(enabled: bool) -> Result<LoginItemStatus, String> {
    let exe = if enabled {
        std::env::current_exe().map_err(|error| format!("无法解析可执行文件路径: {error}"))?
    } else {
        PathBuf::new()
    };
    apply_windows(enabled, &exe, &RealWindowsStore)
}

#[cfg(target_os = "windows")]
fn query_windows() -> Result<LoginItemStatus, String> {
    query_windows_with(&RealWindowsStore)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    struct MockSmAppService {
        status: Mutex<SmAppServiceStatus>,
        register_result: Mutex<Result<SmAppServiceStatus, String>>,
        unregister_result: Mutex<Result<SmAppServiceStatus, String>>,
        opened_settings: Mutex<usize>,
        cleaned_legacy: Mutex<usize>,
    }

    impl MockSmAppService {
        fn new(initial: SmAppServiceStatus) -> Self {
            Self {
                status: Mutex::new(initial),
                register_result: Mutex::new(Ok(SmAppServiceStatus::Enabled)),
                unregister_result: Mutex::new(Ok(SmAppServiceStatus::NotRegistered)),
                opened_settings: Mutex::new(0),
                cleaned_legacy: Mutex::new(0),
            }
        }
    }

    impl MacOsLoginItemApi for MockSmAppService {
        fn status(&self) -> SmAppServiceStatus {
            *self.status.lock().unwrap()
        }

        fn register(&self) -> Result<(), String> {
            match self.register_result.lock().unwrap().clone() {
                Ok(next) => {
                    *self.status.lock().unwrap() = next;
                    Ok(())
                }
                Err(error) => Err(error),
            }
        }

        fn unregister(&self) -> Result<(), String> {
            match self.unregister_result.lock().unwrap().clone() {
                Ok(next) => {
                    *self.status.lock().unwrap() = next;
                    Ok(())
                }
                Err(error) => Err(error),
            }
        }

        fn open_login_items_settings(&self) {
            *self.opened_settings.lock().unwrap() += 1;
        }

        fn cleanup_legacy_launch_agent(&self) {
            *self.cleaned_legacy.lock().unwrap() += 1;
        }
    }

    #[test]
    fn macos_resolve_app_bundle_path_finds_enclosing_app() {
        let exe = Path::new("/Applications/LexHalo.app/Contents/MacOS/lexhalo");
        assert_eq!(resolve_app_bundle_path(exe), "/Applications/LexHalo.app");
        let raw = Path::new("/tmp/lexhalo");
        assert_eq!(resolve_app_bundle_path(raw), "/tmp/lexhalo");
    }

    #[test]
    fn macos_enable_and_disable_via_sm_app_service() {
        let api = MockSmAppService::new(SmAppServiceStatus::NotRegistered);
        let enabled = apply_macos_login_item(true, "/Applications/LexHalo.app", &api).unwrap();
        assert!(enabled.enabled);
        assert!(enabled.supported);
        assert_eq!(enabled.path, "/Applications/LexHalo.app");
        assert_eq!(enabled.message, "已启用 macOS 登录项");
        assert_eq!(*api.cleaned_legacy.lock().unwrap(), 1);
        assert_eq!(*api.opened_settings.lock().unwrap(), 0);

        let queried = query_macos_login_item("/Applications/LexHalo.app", &api);
        assert!(queried.enabled);

        let disabled = apply_macos_login_item(false, "/Applications/LexHalo.app", &api).unwrap();
        assert!(!disabled.enabled);
        assert!(disabled.path.is_empty());
        assert_eq!(disabled.message, "已关闭 macOS 登录项");
        assert_eq!(*api.cleaned_legacy.lock().unwrap(), 2);
    }

    #[test]
    fn macos_requires_approval_opens_system_settings() {
        let api = MockSmAppService::new(SmAppServiceStatus::NotRegistered);
        *api.register_result.lock().unwrap() = Ok(SmAppServiceStatus::RequiresApproval);
        let status = apply_macos_login_item(true, "/Applications/LexHalo.app", &api).unwrap();
        assert!(!status.enabled);
        assert!(status.message.contains("登录项与扩展"));
        assert_eq!(*api.opened_settings.lock().unwrap(), 1);
    }

    #[test]
    fn macos_register_failure_returns_error() {
        let api = MockSmAppService::new(SmAppServiceStatus::NotRegistered);
        *api.register_result.lock().unwrap() = Err("invalid signature (code 3)".into());
        let err = apply_macos_login_item(true, "/Applications/LexHalo.app", &api).unwrap_err();
        assert!(err.contains("启用 macOS 登录项失败"));
        assert!(err.contains("invalid signature"));
    }

    #[test]
    fn macos_unregister_failure_returns_error() {
        let api = MockSmAppService::new(SmAppServiceStatus::Enabled);
        *api.unregister_result.lock().unwrap() = Err("permission denied (code 1)".into());
        let err = apply_macos_login_item(false, "/Applications/LexHalo.app", &api).unwrap_err();
        assert!(err.contains("关闭 macOS 登录项失败"));
        assert!(err.contains("permission denied"));
    }

    struct MockWindowsStore {
        values: Mutex<HashMap<String, String>>,
        get_err: Mutex<Option<String>>,
        set_err: Mutex<Option<String>>,
        delete_err: Mutex<Option<String>>,
    }

    impl MockWindowsStore {
        fn new() -> Self {
            Self {
                values: Mutex::new(HashMap::new()),
                get_err: Mutex::new(None),
                set_err: Mutex::new(None),
                delete_err: Mutex::new(None),
            }
        }
    }

    impl WindowsRunStore for MockWindowsStore {
        fn get_run_value(&self, name: &str) -> Result<Option<String>, String> {
            if let Some(err) = self.get_err.lock().unwrap().clone() {
                return Err(err);
            }
            Ok(self.values.lock().unwrap().get(name).cloned())
        }

        fn set_run_value(&self, name: &str, path: &str) -> Result<(), String> {
            if let Some(err) = self.set_err.lock().unwrap().clone() {
                return Err(err);
            }
            self.values
                .lock()
                .unwrap()
                .insert(name.to_string(), path.to_string());
            Ok(())
        }

        fn delete_run_value(&self, name: &str) -> Result<(), String> {
            if let Some(err) = self.delete_err.lock().unwrap().clone() {
                return Err(err);
            }
            self.values.lock().unwrap().remove(name);
            Ok(())
        }
    }

    #[test]
    fn windows_run_subkey_constant_is_valid() {
        assert_eq!(
            WINDOWS_RUN_SUBKEY,
            r"Software\Microsoft\Windows\CurrentVersion\Run"
        );
    }

    #[test]
    fn windows_unconfigured_status() {
        let store = MockWindowsStore::new();
        let status = query_windows_with(&store).unwrap();
        assert!(status.supported);
        assert!(!status.enabled);
        assert!(status.path.is_empty());
        assert_eq!(status.message, "未配置 Windows 开机启动");
    }

    #[test]
    fn windows_enable_and_query_consistency() {
        let store = MockWindowsStore::new();
        let exe = Path::new(r"C:\Program Files\LexHalo 启动\lexhalo.exe");
        let status = apply_windows(true, exe, &store).expect("设置 Windows 开机启动应成功");
        assert!(status.supported);
        assert!(status.enabled);
        assert_eq!(status.path, r"C:\Program Files\LexHalo 启动\lexhalo.exe");
        assert_eq!(status.message, "已启用 Windows 开机启动");

        // 断言注册表项精确带引号且支持空格和 Unicode
        let stored_raw = store.values.lock().unwrap().get(LABEL).cloned().unwrap();
        assert_eq!(
            stored_raw,
            format!("\"{}\"", r"C:\Program Files\LexHalo 启动\lexhalo.exe")
        );

        let queried = query_windows_with(&store).unwrap();
        assert!(queried.supported);
        assert!(queried.enabled);
        assert_eq!(queried.path, status.path);
        assert_eq!(queried.message, status.message);
    }

    #[test]
    fn windows_enable_path_mismatch_triggers_rollback() {
        let store = MockWindowsStore::new();
        store.values.lock().unwrap().insert(
            LABEL.to_string(),
            format!("\"{}\"", r"C:\OldApp\lexhalo.exe"),
        );

        struct MismatchStore {
            inner: MockWindowsStore,
            reads: std::sync::atomic::AtomicUsize,
        }
        impl WindowsRunStore for MismatchStore {
            fn get_run_value(&self, name: &str) -> Result<Option<String>, String> {
                if self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
                    Ok(Some(r#""C:\WrongApp\lexhalo.exe""#.to_string()))
                } else {
                    self.inner.get_run_value(name)
                }
            }
            fn set_run_value(&self, name: &str, path: &str) -> Result<(), String> {
                self.inner.set_run_value(name, path)
            }
            fn delete_run_value(&self, name: &str) -> Result<(), String> {
                self.inner.delete_run_value(name)
            }
        }

        let mismatch_store = MismatchStore {
            inner: store,
            reads: std::sync::atomic::AtomicUsize::new(0),
        };
        let exe = Path::new(r"C:\Program Files\LexHalo\lexhalo.exe");
        let err = apply_windows(true, exe, &mismatch_store).unwrap_err();
        assert!(err.contains("路径不匹配"));
        assert!(err.contains("期望 C:\\Program Files\\LexHalo\\lexhalo.exe"));
        assert!(err.contains("实际 C:\\WrongApp\\lexhalo.exe"));

        let restored = mismatch_store
            .inner
            .values
            .lock()
            .unwrap()
            .get(LABEL)
            .cloned()
            .unwrap();
        assert_eq!(restored, format!("\"{}\"", r"C:\OldApp\lexhalo.exe"));
    }

    #[test]
    fn windows_enable_path_case_insensitivity_accepted() {
        let store = MockWindowsStore::new();
        struct CaseStore {
            inner: MockWindowsStore,
        }
        impl WindowsRunStore for CaseStore {
            fn get_run_value(&self, _name: &str) -> Result<Option<String>, String> {
                // 模拟 Windows 返回了大小写或斜杠不一致但语义相同的路径
                Ok(Some(
                    r#""c:/program files/lexhalo/lexhalo.exe""#.to_string(),
                ))
            }
            fn set_run_value(&self, name: &str, path: &str) -> Result<(), String> {
                self.inner.set_run_value(name, path)
            }
            fn delete_run_value(&self, name: &str) -> Result<(), String> {
                self.inner.delete_run_value(name)
            }
        }

        let case_store = CaseStore { inner: store };
        let exe = Path::new(r"C:\Program Files\LexHalo\lexhalo.exe");
        let status = apply_windows(true, exe, &case_store).expect("语义相同大小写应匹配成功");
        assert!(status.enabled);
        assert_eq!(status.path, r"C:\Program Files\LexHalo\lexhalo.exe");
    }

    #[test]
    fn windows_query_legacy_bare_path_without_migration() {
        let store = MockWindowsStore::new();
        store
            .values
            .lock()
            .unwrap()
            .insert(LABEL.to_string(), r"C:\Legacy App\lexhalo.exe".to_string());

        let queried = query_windows_with(&store).unwrap();
        assert!(queried.supported);
        assert!(queried.enabled);
        assert_eq!(queried.path, r"C:\Legacy App\lexhalo.exe");

        // 查询操作不得进行持久迁移写入
        let raw_after = store.values.lock().unwrap().get(LABEL).cloned().unwrap();
        assert_eq!(raw_after, r"C:\Legacy App\lexhalo.exe");
    }

    #[test]
    fn windows_disable_after_enabled() {
        let store = MockWindowsStore::new();
        let exe = Path::new(r"C:\Program Files\LexHalo\lexhalo.exe");
        apply_windows(true, exe, &store).unwrap();

        let status =
            apply_windows(false, Path::new(""), &store).expect("关闭 Windows 开机启动应成功");
        assert!(status.supported);
        assert!(!status.enabled);
        assert!(status.path.is_empty());
        assert_eq!(status.message, "已关闭 Windows 开机启动");

        let queried = query_windows_with(&store).unwrap();
        assert!(queried.supported);
        assert!(!queried.enabled);
        assert!(queried.path.is_empty());
        assert_eq!(queried.message, "未配置 Windows 开机启动");
    }

    #[test]
    fn windows_write_failure_does_not_enable() {
        let store = MockWindowsStore::new();
        *store.set_err.lock().unwrap() = Some("写入权限不足".into());
        let exe = Path::new(r"C:\Program Files\LexHalo\lexhalo.exe");
        let err = apply_windows(true, exe, &store).unwrap_err();
        assert!(err.contains("写入注册表失败"));
        assert!(err.contains("写入权限不足"));

        let queried = query_windows_with(&store).unwrap();
        assert!(queried.supported);
        assert!(!queried.enabled);
        assert!(queried.path.is_empty());
    }

    #[test]
    fn windows_write_failure_preserves_previous_value() {
        let store = MockWindowsStore::new();
        store
            .values
            .lock()
            .unwrap()
            .insert(LABEL.to_string(), r"C:\OldPath\lexhalo.exe".to_string());
        *store.set_err.lock().unwrap() = Some("写入权限不足".into());
        let exe = Path::new(r"C:\NewPath\lexhalo.exe");
        let err = apply_windows(true, exe, &store).unwrap_err();
        assert!(err.contains("写入注册表失败"));

        let queried = query_windows_with(&store).unwrap();
        assert!(queried.supported);
        assert!(queried.enabled);
        assert_eq!(queried.path, r"C:\OldPath\lexhalo.exe");
    }

    #[test]
    fn windows_empty_path_fails() {
        let store = MockWindowsStore::new();
        let err = apply_windows(true, Path::new(""), &store).unwrap_err();
        assert!(err.contains("路径为空"));

        let queried = query_windows_with(&store).unwrap();
        assert!(queried.supported);
        assert!(!queried.enabled);
    }

    #[test]
    fn windows_query_read_failure_propagates_err() {
        let store = MockWindowsStore::new();
        *store.get_err.lock().unwrap() = Some("注册表句柄失效".into());
        let err = query_windows_with(&store).unwrap_err();
        assert!(err.contains("注册表句柄失效"));
    }

    #[test]
    fn windows_delete_failure_is_reported() {
        let store = MockWindowsStore::new();
        store.values.lock().unwrap().insert(
            LABEL.to_string(),
            r"C:\Program Files\LexHalo\lexhalo.exe".to_string(),
        );
        *store.delete_err.lock().unwrap() = Some("项被锁定".into());
        let err = apply_windows(false, Path::new(""), &store).unwrap_err();
        assert!(err.contains("移除注册表项失败"));
        assert!(err.contains("项被锁定"));

        let queried = query_windows_with(&store).unwrap();
        assert!(queried.supported);
        assert!(queried.enabled);
        assert_eq!(queried.path, r"C:\Program Files\LexHalo\lexhalo.exe");
    }
    #[test]
    fn windows_verification_and_rollback_failures_are_both_reported() {
        struct FailedRestore {
            value: Mutex<Option<String>>,
            reads: std::sync::atomic::AtomicUsize,
            writes: std::sync::atomic::AtomicUsize,
        }
        impl WindowsRunStore for FailedRestore {
            fn get_run_value(&self, _: &str) -> Result<Option<String>, String> {
                if self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst) > 0 {
                    Err("registry read denied".into())
                } else {
                    Ok(self.value.lock().unwrap().clone())
                }
            }
            fn set_run_value(&self, _: &str, value: &str) -> Result<(), String> {
                if self
                    .writes
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                    > 0
                {
                    Err("rollback write denied".into())
                } else {
                    *self.value.lock().unwrap() = Some(value.into());
                    Ok(())
                }
            }
            fn delete_run_value(&self, _: &str) -> Result<(), String> {
                Err("rollback delete denied".into())
            }
        }
        for old_value in [None, Some(r#""C:\Old\lexhalo.exe""#.to_string())] {
            let store = FailedRestore {
                value: Mutex::new(old_value),
                reads: std::sync::atomic::AtomicUsize::new(0),
                writes: std::sync::atomic::AtomicUsize::new(0),
            };
            let error = apply_windows(true, Path::new(r"C:\New\lexhalo.exe"), &store).unwrap_err();
            assert!(error.contains("registry read denied"));
            assert!(error.contains("恢复原开机启动项失败"));
            assert!(error.contains("rollback"));
            assert_eq!(
                store.value.lock().unwrap().as_deref(),
                Some(r#""C:\New\lexhalo.exe""#)
            );
        }
    }
}
