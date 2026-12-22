//! 比较版本并校验更新包。失败时保持当前版本，不写文件。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, Ordering};

pub const DEFAULT_GITHUB_RELEASES_API_URL: &str =
    "https://api.github.com/repos/leroy20317/LexHalo/releases/latest";
pub const DEFAULT_GITHUB_RELEASES_PAGE_URL: &str =
    "https://github.com/leroy20317/LexHalo/releases/latest";
pub const MACOS_APP_BUNDLE_IDENTIFIER: &str = "app.lexhalo.desktop";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateStatus {
    NoUpdate,
    UpdateAvailable,
    VerificationFailed,
    Cancelled,
    DownloadInterrupted,
    UpdateFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateCheckOutcome {
    pub status: UpdateStatus,
    pub message: String,
    pub current_version: String,
    pub target_version: Option<String>,
    #[serde(default)]
    pub release_url_available: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateManifest {
    pub version: String,
    pub sha256: String,
    pub signature: String,
    pub download_url: Option<String>,
}

#[derive(Debug, Clone)]
pub enum TransportError {
    Cancelled,
    Interrupted,
    Failed(String),
}

pub trait UpdateTransport {
    fn fetch_manifest(&self, cancel: &AtomicBool) -> Result<UpdateManifest, TransportError>;
    fn download_package(
        &self,
        manifest: &UpdateManifest,
        cancel: &AtomicBool,
    ) -> Result<Vec<u8>, TransportError>;
}

pub fn parse_version(raw: &str) -> Result<Vec<u64>, ()> {
    let s = raw.trim();
    if s.is_empty() {
        return Err(());
    }
    let parts: Vec<&str> = s.split('.').collect();
    if parts.is_empty() {
        return Err(());
    }
    let mut numbers = Vec::with_capacity(parts.len());
    for part in parts {
        if part.is_empty() {
            return Err(());
        }
        if !part.chars().all(|c| c.is_ascii_digit()) {
            return Err(());
        }
        let num: u64 = part.parse().map_err(|_| ())?;
        numbers.push(num);
    }
    Ok(numbers)
}

pub fn normalize_release_tag(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let normalized = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    if parse_version(normalized).is_err() {
        return None;
    }
    Some(normalized.to_string())
}

pub fn extract_release_tag_from_url(raw_url: &str) -> Option<String> {
    let without_fragment = raw_url.split('#').next().unwrap_or(raw_url);
    let path_part = match without_fragment.split_once('?') {
        Some((head, _)) => head,
        None => without_fragment,
    };
    let mut segments = Vec::new();
    for seg in path_part.split('/') {
        if !seg.is_empty() {
            segments.push(seg);
        }
    }
    for window in segments.windows(3) {
        if window[0] == "releases" && window[1] == "tag" {
            return normalize_release_tag(window[2]);
        }
    }
    None
}

pub fn release_asset_name(version: &str, platform: &str) -> Option<String> {
    if parse_version(version).is_err() {
        return None;
    }
    match platform {
        "windows" => Some(format!("LexHalo_{version}_x64-setup.exe")),
        "macos" => Some(format!("LexHalo_{version}_macOS-arm64.dmg")),
        _ => None,
    }
}

pub fn build_release_download_url(
    release_page_url: &str,
    version: &str,
    asset_name: &str,
) -> Option<String> {
    if parse_version(version).is_err() {
        return None;
    }
    if asset_name.is_empty()
        || asset_name.contains('/')
        || asset_name.contains('\\')
        || asset_name.contains("..")
    {
        return None;
    }
    let trimmed = release_page_url.trim().trim_end_matches('/');
    let base = trimmed.strip_suffix("/latest").unwrap_or(trimmed);
    if !base.ends_with("/releases") {
        return None;
    }
    Some(format!("{base}/download/v{version}/{asset_name}"))
}

pub fn parse_sha256sums_for_asset(content: &str, asset_name: &str) -> Option<String> {
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next() else {
            continue;
        };
        let Some(raw_name) = parts.next() else {
            continue;
        };
        if hash.len() != 64 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
            continue;
        }
        let stripped_star = raw_name.trim_start_matches('*');
        let clean_name = stripped_star.trim_start_matches("./");
        let base_name = clean_name.rsplit('/').next().unwrap_or(clean_name);
        if base_name == asset_name {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

pub fn compare_versions(current: &str, candidate: &str) -> Result<std::cmp::Ordering, ()> {
    let curr_parts = parse_version(current)?;
    let cand_parts = parse_version(candidate)?;
    let max_len = curr_parts.len().max(cand_parts.len());
    for i in 0..max_len {
        let c = curr_parts.get(i).copied().unwrap_or(0);
        let t = cand_parts.get(i).copied().unwrap_or(0);
        match t.cmp(&c) {
            std::cmp::Ordering::Equal => continue,
            other => return Ok(other),
        }
    }
    Ok(std::cmp::Ordering::Equal)
}

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

pub(crate) fn decode_hex_or_base64(raw: &str) -> Option<Vec<u8>> {
    let trimmed = raw.trim();
    if trimmed.len() % 2 == 0 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        let mut bytes = Vec::with_capacity(trimmed.len() / 2);
        for i in (0..trimmed.len()).step_by(2) {
            let byte = u8::from_str_radix(&trimmed[i..i + 2], 16).ok()?;
            bytes.push(byte);
        }
        return Some(bytes);
    }
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .ok()
        .or_else(|| {
            base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(trimmed)
                .ok()
        })
}

pub fn verify_package_integrity(
    package_bytes: &[u8],
    expected_sha256: &str,
    signature_raw: &str,
    public_key_raw: &str,
) -> bool {
    let expected_hash = expected_sha256.trim();
    if expected_hash.is_empty() {
        return false;
    }
    let mut hasher = Sha256::new();
    hasher.update(package_bytes);
    let computed_hash = hex_encode(&hasher.finalize());
    if !computed_hash.eq_ignore_ascii_case(expected_hash) {
        return false;
    }

    let Some(pubkey_bytes) = decode_hex_or_base64(public_key_raw) else {
        return false;
    };
    if pubkey_bytes.len() != 32 {
        return false;
    }

    let Some(sig_bytes) = decode_hex_or_base64(signature_raw) else {
        return false;
    };
    if sig_bytes.len() != 64 {
        return false;
    }

    let Ok(key_bytes) = <[u8; 32]>::try_from(pubkey_bytes.as_slice()) else {
        return false;
    };
    let Ok(signature_bytes) = <[u8; 64]>::try_from(sig_bytes.as_slice()) else {
        return false;
    };
    let Ok(public_key) = ed25519_dalek::VerifyingKey::from_bytes(&key_bytes) else {
        return false;
    };
    let signature = ed25519_dalek::Signature::from_bytes(&signature_bytes);
    ed25519_dalek::Verifier::verify(&public_key, package_bytes, &signature).is_ok()
}

pub fn check_update(
    current_version: &str,
    transport: &dyn UpdateTransport,
    public_key: &str,
    cancel: &AtomicBool,
) -> UpdateCheckOutcome {
    if cancel.load(Ordering::Relaxed) {
        return UpdateCheckOutcome {
            status: UpdateStatus::Cancelled,
            message: "已取消检查".to_string(),
            current_version: current_version.to_string(),
            target_version: None,
            release_url_available: false,
        };
    }

    let manifest = match transport.fetch_manifest(cancel) {
        Ok(m) => m,
        Err(TransportError::Cancelled) => {
            return UpdateCheckOutcome {
                status: UpdateStatus::Cancelled,
                message: "已取消检查".to_string(),
                current_version: current_version.to_string(),
                target_version: None,
                release_url_available: false,
            };
        }
        Err(TransportError::Interrupted) => {
            return UpdateCheckOutcome {
                status: UpdateStatus::DownloadInterrupted,
                message: "下载中断，请重试".to_string(),
                current_version: current_version.to_string(),
                target_version: None,
                release_url_available: false,
            };
        }
        Err(TransportError::Failed(_)) => {
            return UpdateCheckOutcome {
                status: UpdateStatus::UpdateFailed,
                message: "更新失败".to_string(),
                current_version: current_version.to_string(),
                target_version: None,
                release_url_available: false,
            };
        }
    };

    if cancel.load(Ordering::Relaxed) {
        return UpdateCheckOutcome {
            status: UpdateStatus::Cancelled,
            message: "已取消检查".to_string(),
            current_version: current_version.to_string(),
            target_version: Some(manifest.version),
            release_url_available: false,
        };
    }

    let ord = match compare_versions(current_version, &manifest.version) {
        Ok(order) => order,
        Err(_) => {
            return UpdateCheckOutcome {
                status: UpdateStatus::UpdateFailed,
                message: "更新失败".to_string(),
                current_version: current_version.to_string(),
                target_version: Some(manifest.version),
                release_url_available: false,
            };
        }
    };

    if ord != std::cmp::Ordering::Greater {
        return UpdateCheckOutcome {
            status: UpdateStatus::NoUpdate,
            message: "当前已是最新版本".to_string(),
            current_version: current_version.to_string(),
            target_version: Some(manifest.version),
            release_url_available: false,
        };
    }

    let target_ver = manifest.version.clone();
    let package_bytes = match transport.download_package(&manifest, cancel) {
        Ok(b) => b,
        Err(TransportError::Cancelled) => {
            return UpdateCheckOutcome {
                status: UpdateStatus::Cancelled,
                message: "已取消检查".to_string(),
                current_version: current_version.to_string(),
                target_version: Some(target_ver),
                release_url_available: false,
            };
        }
        Err(TransportError::Interrupted) => {
            return UpdateCheckOutcome {
                status: UpdateStatus::DownloadInterrupted,
                message: "下载中断，请重试".to_string(),
                current_version: current_version.to_string(),
                target_version: Some(target_ver),
                release_url_available: false,
            };
        }
        Err(TransportError::Failed(_)) => {
            return UpdateCheckOutcome {
                status: UpdateStatus::UpdateFailed,
                message: "更新失败".to_string(),
                current_version: current_version.to_string(),
                target_version: Some(target_ver),
                release_url_available: false,
            };
        }
    };

    let verified = verify_package_integrity(
        &package_bytes,
        &manifest.sha256,
        &manifest.signature,
        public_key,
    );
    drop(package_bytes);

    if !verified {
        return UpdateCheckOutcome {
            status: UpdateStatus::VerificationFailed,
            message: "更新包校验未通过".to_string(),
            current_version: current_version.to_string(),
            target_version: Some(target_ver),
            release_url_available: false,
        };
    }

    let release_available = get_validated_release_url().is_ok();
    let message = if release_available {
        format!("发现新版本 {}。可前往发布页下载并手动安装。", target_ver)
    } else {
        format!(
            "发现新版本 {}。发布页未配置，当前无法手动安装。",
            target_ver
        )
    };

    UpdateCheckOutcome {
        status: UpdateStatus::UpdateAvailable,
        message,
        current_version: current_version.to_string(),
        target_version: Some(target_ver),
        release_url_available: release_available,
    }
}

pub fn install_update(current_version: &str) -> UpdateCheckOutcome {
    UpdateCheckOutcome {
        status: UpdateStatus::UpdateFailed,
        message: "更新未完成，当前版本仍可使用".to_string(),
        current_version: current_version.to_string(),
        target_version: None,
        release_url_available: false,
    }
}

#[cfg(feature = "desktop")]
pub fn validate_release_url(raw: &str) -> Result<url::Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("未配置发布页地址".to_string());
    }

    if trimmed.contains("..")
        || trimmed.contains('\\')
        || trimmed.to_ascii_lowercase().contains("%2e")
    {
        return Err("发布页路径包含非法字符".to_string());
    }

    let parsed = url::Url::parse(trimmed).map_err(|e| format!("发布页地址格式无效: {e}"))?;

    if parsed.scheme() != "https" {
        return Err("发布页仅允许 HTTPS 地址".to_string());
    }

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("发布页地址不得包含凭据".to_string());
    }

    if parsed.fragment().is_some() {
        return Err("发布页地址不得包含片段标识符".to_string());
    }

    let Some(host) = parsed.host_str() else {
        return Err("发布页地址必须包含有效主机名".to_string());
    };
    if host.is_empty() {
        return Err("发布页地址必须包含有效主机名".to_string());
    }

    Ok(parsed)
}

#[cfg(feature = "desktop")]
pub fn get_validated_release_url() -> Result<url::Url, String> {
    let raw = option_env!("LEXHALO_UPDATE_RELEASE_URL").unwrap_or(DEFAULT_GITHUB_RELEASES_PAGE_URL);
    validate_release_url(raw)
}

#[cfg(not(feature = "desktop"))]
pub fn get_validated_release_url() -> Result<(), String> {
    let raw = option_env!("LEXHALO_UPDATE_RELEASE_URL").unwrap_or(DEFAULT_GITHUB_RELEASES_PAGE_URL);
    if raw.trim().starts_with("https://") {
        Ok(())
    } else {
        Err("尚未配置发布页地址".to_string())
    }
}

pub fn resolve_macos_app_bundle_from_exe(exe_path: &std::path::Path) -> Option<std::path::PathBuf> {
    let path_str = exe_path.to_string_lossy();
    if path_str.starts_with("/Volumes/") || path_str.contains("/AppTranslocation/") {
        return None;
    }
    let macos_dir = exe_path.parent()?;
    if macos_dir.file_name().and_then(|n| n.to_str()) != Some("MacOS") {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name().and_then(|n| n.to_str()) != Some("Contents") {
        return None;
    }
    let app_bundle = contents_dir.parent()?;
    if app_bundle.extension().and_then(|e| e.to_str()) != Some("app") {
        return None;
    }
    Some(app_bundle.to_path_buf())
}

#[cfg(all(feature = "desktop", target_os = "macos"))]
pub enum MacosInstallOutcome {
    RelaunchScheduled,
    FallbackToManualDmg,
}

#[cfg(all(feature = "desktop", target_os = "macos"))]
struct DmgMountGuard {
    mount_dir: std::path::PathBuf,
    mounted: bool,
}

#[cfg(all(feature = "desktop", target_os = "macos"))]
impl Drop for DmgMountGuard {
    fn drop(&mut self) {
        if self.mounted {
            let _ = std::process::Command::new("/usr/bin/hdiutil")
                .args(["detach"])
                .arg(&self.mount_dir)
                .arg("-force")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
            self.mounted = false;
        }
        let _ = std::fs::remove_dir(&self.mount_dir);
    }
}

#[cfg(all(feature = "desktop", target_os = "macos"))]
fn is_dir_writable(dir: &std::path::Path) -> bool {
    let probe = dir.join(format!(".lexhalo-update-write-test-{}", std::process::id()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&probe)
    {
        Ok(file) => {
            drop(file);
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(all(feature = "desktop", target_os = "macos"))]
pub fn install_macos_dmg_in_place(
    dmg_path: &std::path::Path,
    cache_dir: &std::path::Path,
) -> Result<MacosInstallOutcome, String> {
    use std::os::unix::process::CommandExt;

    let Some(target_app) = std::env::current_exe()
        .ok()
        .and_then(|exe| resolve_macos_app_bundle_from_exe(&exe))
    else {
        return Ok(MacosInstallOutcome::FallbackToManualDmg);
    };

    let Some(target_parent) = target_app.parent() else {
        return Ok(MacosInstallOutcome::FallbackToManualDmg);
    };
    if !is_dir_writable(target_parent) {
        return Ok(MacosInstallOutcome::FallbackToManualDmg);
    }

    let mount_dir = cache_dir.join(format!("mount-{}", std::process::id()));
    let _ = std::process::Command::new("/usr/bin/hdiutil")
        .args(["detach"])
        .arg(&mount_dir)
        .arg("-force")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    let _ = std::fs::remove_dir(&mount_dir);
    std::fs::create_dir_all(&mount_dir)
        .map_err(|_| "无法创建临时挂载目录，请前往发布页手动下载".to_string())?;

    let mut mount_guard = DmgMountGuard {
        mount_dir: mount_dir.clone(),
        mounted: false,
    };

    let attach_status = std::process::Command::new("/usr/bin/hdiutil")
        .args([
            "attach",
            "-nobrowse",
            "-readonly",
            "-noautoopen",
            "-mountpoint",
        ])
        .arg(&mount_dir)
        .arg(dmg_path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(|_| "无法挂载安装包，请前往发布页手动下载".to_string())?;
    if !attach_status.success() {
        return Err("无法挂载安装包，请前往发布页手动下载".to_string());
    }
    mount_guard.mounted = true;

    let mounted_app = mount_dir.join("LexHalo.app");
    let mounted_bin = mounted_app.join("Contents/MacOS/lexhalo");
    let mounted_plist = mounted_app.join("Contents/Info.plist");
    if !mounted_app.is_dir() || !mounted_bin.is_file() || !mounted_plist.is_file() {
        return Err("安装包内容不完整，请前往发布页手动下载".to_string());
    }

    let plist_out = std::process::Command::new("/usr/libexec/PlistBuddy")
        .args(["-c", "Print :CFBundleIdentifier"])
        .arg(&mounted_plist)
        .output()
        .map_err(|_| "无法校验安装包信息，请前往发布页手动下载".to_string())?;
    if !plist_out.status.success() {
        return Err("无法校验安装包信息，请前往发布页手动下载".to_string());
    }
    let bundle_id = String::from_utf8_lossy(&plist_out.stdout)
        .trim()
        .to_string();
    if bundle_id != MACOS_APP_BUNDLE_IDENTIFIER {
        return Err("安装包应用标识不匹配，已取消安装".to_string());
    }

    let staged_app =
        target_parent.join(format!(".LexHalo.update-stage-{}.app", std::process::id()));
    let _ = std::fs::remove_dir_all(&staged_app);
    let ditto_status = std::process::Command::new("/usr/bin/ditto")
        .arg(&mounted_app)
        .arg(&staged_app)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(|_| "解压安装包失败，请检查磁盘空间后重试".to_string())?;
    if !ditto_status.success() {
        let _ = std::fs::remove_dir_all(&staged_app);
        return Err("解压安装包失败，请检查磁盘空间后重试".to_string());
    }

    let _ = std::process::Command::new("/usr/bin/xattr")
        .args(["-dr", "com.apple.quarantine"])
        .arg(&staged_app)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();

    drop(mount_guard);

    let swap_script = r#"
OLD_PID="$1"
TARGET_APP="$2"
STAGED_APP="$3"
DMG_PATH="$4"

i=0
while kill -0 "$OLD_PID" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -ge 150 ]; then
    rm -rf "$STAGED_APP"
    exit 1
  fi
  sleep 0.1
done

BACKUP_APP="${TARGET_APP}.update-backup.$$"
rm -rf "$BACKUP_APP"
if [ -d "$TARGET_APP" ]; then
  if ! mv "$TARGET_APP" "$BACKUP_APP"; then
    rm -rf "$STAGED_APP"
    exit 1
  fi
fi

if ! mv "$STAGED_APP" "$TARGET_APP"; then
  if [ -d "$BACKUP_APP" ]; then
    mv "$BACKUP_APP" "$TARGET_APP" || true
  fi
  rm -rf "$STAGED_APP"
  exit 1
fi

rm -rf "$BACKUP_APP"
rm -f "$DMG_PATH"
/usr/bin/open -n "$TARGET_APP" >/dev/null 2>&1 || /usr/bin/open "$TARGET_APP" >/dev/null 2>&1
"#;

    let mut cmd = std::process::Command::new("/bin/sh");
    cmd.args(["-c", swap_script, "lexhalo-updater"])
        .arg(std::process::id().to_string())
        .arg(&target_app)
        .arg(&staged_app)
        .arg(dmg_path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    if cmd.spawn().is_err() {
        let _ = std::fs::remove_dir_all(&staged_app);
        return Err("无法启动更新替换程序，请前往发布页手动安装".to_string());
    }

    Ok(MacosInstallOutcome::RelaunchScheduled)
}

pub fn execute_open_release_url(url: &str) -> Result<(), String> {
    #[cfg(test)]
    {
        let _ = url;
        Ok(())
    }
    #[cfg(not(test))]
    {
        open_system_url(url)
    }
}

#[cfg(not(test))]
fn open_system_url(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("/usr/bin/open")
            .arg("--")
            .arg(url)
            .status()
            .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
        if !status.success() {
            return Err(format!("打开链接退出代码: {:?}", status.code()));
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        let status = std::process::Command::new("rundll32.exe")
            .arg("url.dll,FileProtocolHandler")
            .arg(url)
            .status()
            .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
        if !status.success() {
            return Err(format!("打开链接退出代码: {:?}", status.code()));
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let status = std::process::Command::new("xdg-open")
            .arg(url)
            .status()
            .map_err(|e| format!("打开系统浏览器失败: {e}"))?;
        if !status.success() {
            return Err(format!("打开链接退出代码: {:?}", status.code()));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;

    struct MockTransport {
        manifest_res: Result<UpdateManifest, TransportError>,
        package_res: Result<Vec<u8>, TransportError>,
    }

    impl UpdateTransport for MockTransport {
        fn fetch_manifest(&self, cancel: &AtomicBool) -> Result<UpdateManifest, TransportError> {
            if cancel.load(Ordering::Relaxed) {
                return Err(TransportError::Cancelled);
            }
            self.manifest_res.clone()
        }

        fn download_package(
            &self,
            _manifest: &UpdateManifest,
            cancel: &AtomicBool,
        ) -> Result<Vec<u8>, TransportError> {
            if cancel.load(Ordering::Relaxed) {
                return Err(TransportError::Cancelled);
            }
            self.package_res.clone()
        }
    }

    fn generate_test_keys_and_signature(payload: &[u8]) -> (String, String, String) {
        use ed25519_dalek::Signer;
        let key_pair = ed25519_dalek::SigningKey::from_bytes(&[7u8; 32]);
        let pubkey_bytes = key_pair.verifying_key().to_bytes();
        let sig = key_pair.sign(payload);

        let mut hasher = Sha256::new();
        hasher.update(payload);
        let sha256_hex = hex_encode(&hasher.finalize());

        (
            hex_encode(&pubkey_bytes),
            hex_encode(&sig.to_bytes()),
            sha256_hex,
        )
    }

    #[test]
    fn test_version_parsing_and_comparison() {
        assert_eq!(parse_version("0.1.0"), Ok(vec![0, 1, 0]));
        assert_eq!(parse_version("1"), Ok(vec![1]));
        assert_eq!(parse_version("1.2.3.4"), Ok(vec![1, 2, 3, 4]));

        assert!(parse_version("").is_err());
        assert!(parse_version("0.1.0-alpha").is_err());
        assert!(parse_version("v0.1.0").is_err());
        assert!(parse_version("1..0").is_err());
        assert!(parse_version("1.x").is_err());

        assert_eq!(
            compare_versions("0.1.0", "0.2.0"),
            Ok(std::cmp::Ordering::Greater)
        );
        assert_eq!(
            compare_versions("0.1.0", "0.1.0.0"),
            Ok(std::cmp::Ordering::Equal)
        );
        assert_eq!(
            compare_versions("0.1", "0.1.0"),
            Ok(std::cmp::Ordering::Equal)
        );
        assert_eq!(
            compare_versions("0.2.0", "0.1.9"),
            Ok(std::cmp::Ordering::Less)
        );
        assert_eq!(
            compare_versions("0.1.0", "0.1.0.1"),
            Ok(std::cmp::Ordering::Greater)
        );
        assert!(compare_versions("0.1.0", "invalid").is_err());
    }

    #[test]
    fn test_no_update_when_version_is_equal_or_lower() {
        let cancel = AtomicBool::new(false);
        let transport = MockTransport {
            manifest_res: Ok(UpdateManifest {
                version: "0.1.0".to_string(),
                sha256: "dummy".to_string(),
                signature: "dummy".to_string(),
                download_url: None,
            }),
            package_res: Ok(vec![]),
        };
        let outcome = check_update("0.1.0", &transport, "dummy_pubkey", &cancel);
        assert_eq!(outcome.status, UpdateStatus::NoUpdate);
        assert_eq!(outcome.message, "当前已是最新版本");
        assert_eq!(outcome.current_version, "0.1.0");
    }

    #[test]
    fn test_has_update_when_verified() {
        let cancel = AtomicBool::new(false);
        let payload = b"package-binary-bytes-data";
        let (pubkey_hex, sig_hex, sha_hex) = generate_test_keys_and_signature(payload);

        let transport = MockTransport {
            manifest_res: Ok(UpdateManifest {
                version: "0.2.0".to_string(),
                sha256: sha_hex,
                signature: sig_hex,
                download_url: None,
            }),
            package_res: Ok(payload.to_vec()),
        };

        let outcome = check_update("0.1.0", &transport, &pubkey_hex, &cancel);
        assert_eq!(outcome.status, UpdateStatus::UpdateAvailable);
        let expected_msg = if outcome.release_url_available {
            "发现新版本 0.2.0。可前往发布页下载并手动安装。"
        } else {
            "发现新版本 0.2.0。发布页未配置，当前无法手动安装。"
        };
        assert_eq!(outcome.message, expected_msg);
        assert_eq!(outcome.target_version, Some("0.2.0".to_string()));
    }

    #[test]
    fn test_verification_failed_on_hash_mismatch() {
        let cancel = AtomicBool::new(false);
        let payload = b"package-binary-bytes-data";
        let (pubkey_hex, sig_hex, _sha_hex) = generate_test_keys_and_signature(payload);

        let transport = MockTransport {
            manifest_res: Ok(UpdateManifest {
                version: "0.2.0".to_string(),
                sha256: "0000000000000000000000000000000000000000000000000000000000000000"
                    .to_string(),
                signature: sig_hex,
                download_url: None,
            }),
            package_res: Ok(payload.to_vec()),
        };

        let outcome = check_update("0.1.0", &transport, &pubkey_hex, &cancel);
        assert_eq!(outcome.status, UpdateStatus::VerificationFailed);
        assert_eq!(outcome.message, "更新包校验未通过");
    }

    #[test]
    fn test_verification_failed_on_signature_mismatch() {
        let cancel = AtomicBool::new(false);
        let payload = b"package-binary-bytes-data";
        let (pubkey_hex, _sig_hex, sha_hex) = generate_test_keys_and_signature(payload);

        let corrupted_sig = "11".repeat(64);

        let transport = MockTransport {
            manifest_res: Ok(UpdateManifest {
                version: "0.2.0".to_string(),
                sha256: sha_hex,
                signature: corrupted_sig,
                download_url: None,
            }),
            package_res: Ok(payload.to_vec()),
        };

        let outcome = check_update("0.1.0", &transport, &pubkey_hex, &cancel);
        assert_eq!(outcome.status, UpdateStatus::VerificationFailed);
        assert_eq!(outcome.message, "更新包校验未通过");
    }

    #[test]
    fn test_cancelled_during_check() {
        let cancel = AtomicBool::new(true);
        let transport = MockTransport {
            manifest_res: Ok(UpdateManifest {
                version: "0.2.0".to_string(),
                sha256: "hash".to_string(),
                signature: "sig".to_string(),
                download_url: None,
            }),
            package_res: Ok(vec![]),
        };

        let outcome = check_update("0.1.0", &transport, "pubkey", &cancel);
        assert_eq!(outcome.status, UpdateStatus::Cancelled);
        assert_eq!(outcome.message, "已取消检查");
    }

    #[test]
    fn test_download_interrupted() {
        let cancel = AtomicBool::new(false);
        let transport = MockTransport {
            manifest_res: Ok(UpdateManifest {
                version: "0.2.0".to_string(),
                sha256: "hash".to_string(),
                signature: "sig".to_string(),
                download_url: None,
            }),
            package_res: Err(TransportError::Interrupted),
        };

        let outcome = check_update("0.1.0", &transport, "pubkey", &cancel);
        assert_eq!(outcome.status, UpdateStatus::DownloadInterrupted);
        assert_eq!(outcome.message, "下载中断，请重试");
    }

    #[test]
    fn test_manifest_invalid_or_failed() {
        let cancel = AtomicBool::new(false);
        let transport = MockTransport {
            manifest_res: Err(TransportError::Failed("Network 404".to_string())),
            package_res: Ok(vec![]),
        };

        let outcome = check_update("0.1.0", &transport, "pubkey", &cancel);
        assert_eq!(outcome.status, UpdateStatus::UpdateFailed);
        assert_eq!(outcome.message, "更新失败");

        // Non-numeric version in manifest
        let transport_bad_ver = MockTransport {
            manifest_res: Ok(UpdateManifest {
                version: "0.2.0-beta".to_string(),
                sha256: "hash".to_string(),
                signature: "sig".to_string(),
                download_url: None,
            }),
            package_res: Ok(vec![]),
        };
        let outcome2 = check_update("0.1.0", &transport_bad_ver, "pubkey", &cancel);
        assert_eq!(outcome2.status, UpdateStatus::UpdateFailed);
        assert_eq!(outcome2.message, "更新失败");
    }

    #[test]
    fn test_install_update_refusal_keeps_version_and_no_writes() {
        let outcome = install_update("0.1.0");
        assert_eq!(outcome.status, UpdateStatus::UpdateFailed);
        assert_eq!(outcome.message, "更新未完成，当前版本仍可使用");
        assert_eq!(outcome.current_version, "0.1.0");
        assert_eq!(outcome.target_version, None);
        assert_eq!(outcome.release_url_available, false);
    }

    #[test]
    #[cfg(feature = "desktop")]
    fn test_release_url_validation_boundaries() {
        // Valid HTTPS URLs
        assert!(validate_release_url("https://github.com/lexhalo/lexhalo/releases").is_ok());
        assert!(validate_release_url("https://lexhalo.app/releases/v0.2.0").is_ok());
        assert!(validate_release_url("https://example.com/downloads?channel=stable").is_ok());

        // Rejects plain HTTP
        let err_http = validate_release_url("http://github.com/lexhalo/lexhalo/releases");
        assert!(err_http.is_err());
        assert_eq!(err_http.unwrap_err(), "发布页仅允许 HTTPS 地址");

        // Rejects non-http schemes
        assert!(validate_release_url("ftp://example.com/releases").is_err());
        assert!(validate_release_url("javascript:alert(1)").is_err());
        assert!(validate_release_url("file:///etc/passwd").is_err());

        // Rejects credentials in URL
        let err_auth = validate_release_url("https://user:pass@example.com/releases");
        assert!(err_auth.is_err());
        assert_eq!(err_auth.unwrap_err(), "发布页地址不得包含凭据");

        // Rejects fragments
        let err_frag = validate_release_url("https://example.com/releases#anchor");
        assert!(err_frag.is_err());
        assert_eq!(err_frag.unwrap_err(), "发布页地址不得包含片段标识符");

        // Rejects path traversal
        let err_traversal = validate_release_url("https://example.com/releases/../secret");
        assert!(err_traversal.is_err());
        assert_eq!(err_traversal.unwrap_err(), "发布页路径包含非法字符");

        let err_bs = validate_release_url("https://example.com/releases\\test");
        assert!(err_bs.is_err());

        // Rejects empty or whitespace
        assert!(validate_release_url("").is_err());
        assert!(validate_release_url("   ").is_err());
    }

    #[test]
    fn test_execute_open_release_url_in_test_mode() {
        assert!(execute_open_release_url("https://example.com/releases").is_ok());
    }

    #[test]
    fn test_normalize_release_tag() {
        assert_eq!(normalize_release_tag("v1.2.1"), Some("1.2.1".to_string()));
        assert_eq!(normalize_release_tag(" V1.2.2 "), Some("1.2.2".to_string()));
        assert_eq!(normalize_release_tag("1.2.1"), Some("1.2.1".to_string()));

        assert_eq!(normalize_release_tag("vv1.2.1"), None);
        assert_eq!(normalize_release_tag("v1.2.1-rc.1"), None);
        assert_eq!(normalize_release_tag(""), None);
    }

    #[test]
    fn test_default_release_url_is_valid() {
        let res = get_validated_release_url();
        assert!(res.is_ok());
        #[cfg(feature = "desktop")]
        if option_env!("LEXHALO_UPDATE_RELEASE_URL").is_none() {
            assert_eq!(res.unwrap().as_str(), DEFAULT_GITHUB_RELEASES_PAGE_URL);
        }
    }

    #[test]
    fn test_extract_release_tag_and_asset_helpers() {
        let tag_url = "https://github.com/leroy20317/LexHalo/releases/tag/v1.6.2";
        let tag_q = "https://github.com/leroy20317/LexHalo/releases/tag/v1.6.2?foo=bar#top";
        let latest_url = "https://github.com/leroy20317/LexHalo/releases/latest";

        let tag = extract_release_tag_from_url(tag_url);
        let tag_query = extract_release_tag_from_url(tag_q);
        assert_eq!(tag.as_deref(), Some("1.6.2"));
        assert_eq!(tag_query.as_deref(), Some("1.6.2"));
        assert_eq!(extract_release_tag_from_url(latest_url), None);

        let win_asset = "LexHalo_1.6.2_x64-setup.exe";
        let mac_asset = "LexHalo_1.6.2_macOS-arm64.dmg";
        let win_name = release_asset_name("1.6.2", "windows");
        let mac_name = release_asset_name("1.6.2", "macos");
        assert_eq!(win_name.as_deref(), Some(win_asset));
        assert_eq!(mac_name.as_deref(), Some(mac_asset));
        assert_eq!(release_asset_name("1.6.2", "linux"), None);

        let page_url = DEFAULT_GITHUB_RELEASES_PAGE_URL;
        let base = "https://github.com/leroy20317/LexHalo/releases";
        let expected_url = format!("{base}/download/v1.6.2/{win_asset}");
        let built = build_release_download_url(page_url, "1.6.2", win_asset);
        assert_eq!(built, Some(expected_url));
        let invalid = build_release_download_url(page_url, "1.6.2", "../evil.exe");
        assert_eq!(invalid, None);

        let hash_a = "a".repeat(64);
        let hash_b = "b".repeat(64);
        let upper_b = "B".repeat(64);
        let sums = format!("{hash_a}  {win_asset}\n{upper_b} *./{mac_asset}\n");
        let win_hash = parse_sha256sums_for_asset(&sums, win_asset);
        let mac_hash = parse_sha256sums_for_asset(&sums, mac_asset);
        let missing = parse_sha256sums_for_asset(&sums, "LexHalo_1.6.2_browser.zip");
        assert_eq!(win_hash, Some(hash_a));
        assert_eq!(mac_hash, Some(hash_b));
        assert_eq!(missing, None);
    }

    #[test]
    fn test_resolve_macos_app_bundle_from_exe() {
        use std::path::{Path, PathBuf};

        assert_eq!(
            resolve_macos_app_bundle_from_exe(Path::new(
                "/Applications/LexHalo.app/Contents/MacOS/lexhalo"
            )),
            Some(PathBuf::from("/Applications/LexHalo.app"))
        );
        assert_eq!(
            resolve_macos_app_bundle_from_exe(Path::new(
                "/Users/alice/Applications/LexHalo.app/Contents/MacOS/lexhalo"
            )),
            Some(PathBuf::from("/Users/alice/Applications/LexHalo.app"))
        );
        assert_eq!(
            resolve_macos_app_bundle_from_exe(Path::new(
                "/Volumes/LexHalo/LexHalo.app/Contents/MacOS/lexhalo"
            )),
            None
        );
        assert_eq!(
            resolve_macos_app_bundle_from_exe(Path::new(
                "/private/var/folders/ab/cd/T/AppTranslocation/1234/d/LexHalo.app/Contents/MacOS/lexhalo"
            )),
            None
        );
        assert_eq!(
            resolve_macos_app_bundle_from_exe(Path::new(
                "/workspace/src-tauri/target/debug/lexhalo"
            )),
            None
        );
    }
}
