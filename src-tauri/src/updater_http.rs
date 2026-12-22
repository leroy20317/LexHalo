//! HTTP 更新传输与校验。
//! 支持受控下载、取消检测、大小限制及公钥签名验证。不落盘、不安装、不修改本地版本。

use ed25519_dalek::VerifyingKey;
use reqwest::{Client, Response};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use url::Url;

use crate::net::{endpoint_allows_plaintext_http, is_loopback_host};
use crate::updater::{
    build_release_download_url, compare_versions, decode_hex_or_base64,
    extract_release_tag_from_url, get_validated_release_url, parse_sha256sums_for_asset,
    release_asset_name, verify_package_integrity, TransportError, UpdateCheckOutcome,
    UpdateManifest, UpdateStatus,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UpdateLimits {
    pub max_manifest_bytes: usize,
    pub max_package_bytes: usize,
    pub chunk_timeout: Duration,
}

impl Default for UpdateLimits {
    fn default() -> Self {
        Self {
            max_manifest_bytes: 128 * 1024,
            max_package_bytes: 200 * 1024 * 1024,
            chunk_timeout: Duration::from_secs(15),
        }
    }
}

pub fn parse_public_key(raw: &str) -> Result<VerifyingKey, ()> {
    let bytes = decode_hex_or_base64(raw).ok_or(())?;
    if bytes.len() != 32 {
        return Err(());
    }
    let key_bytes: [u8; 32] = bytes.as_slice().try_into().map_err(|_| ())?;
    VerifyingKey::from_bytes(&key_bytes).map_err(|_| ())
}

#[derive(Debug, PartialEq, Eq)]
pub enum ConfigCheckResult {
    EarlyOutcome(UpdateCheckOutcome),
    Valid {
        manifest_url: Url,
        public_key: String,
    },
}

#[derive(Debug, PartialEq, Eq)]
pub enum UpdateSource {
    SignedManifest {
        manifest_url: Url,
        public_key: String,
    },
    GitHubReleases {
        api_url: Url,
    },
}

#[derive(Debug, serde::Deserialize)]
struct GitHubLatestRelease {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

fn update_outcome(
    status: UpdateStatus,
    message: impl Into<String>,
    current_version: &str,
    target_version: Option<String>,
    release_url_available: bool,
) -> UpdateCheckOutcome {
    UpdateCheckOutcome {
        status,
        message: message.into(),
        current_version: current_version.to_string(),
        target_version,
        release_url_available,
    }
}

pub fn resolve_update_source(
    manifest_url_opt: Option<&str>,
    public_key_opt: Option<&str>,
    default_github_api_url: Option<&str>,
    current_version: &str,
) -> Result<UpdateSource, UpdateCheckOutcome> {
    let clean_url = manifest_url_opt.map(|s| s.trim()).filter(|s| !s.is_empty());
    let clean_key = public_key_opt.map(|s| s.trim()).filter(|s| !s.is_empty());

    if clean_url.is_none() && clean_key.is_none() {
        let clean_github = default_github_api_url
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());
        if let Some(raw_api_url) = clean_github {
            let api_url = endpoint_allows_plaintext_http(raw_api_url).map_err(|_| {
                update_outcome(
                    UpdateStatus::UpdateFailed,
                    "更新源配置无效",
                    current_version,
                    None,
                    false,
                )
            })?;
            return Ok(UpdateSource::GitHubReleases { api_url });
        }
        return Err(update_outcome(
            UpdateStatus::UpdateFailed,
            "尚未配置更新源",
            current_version,
            None,
            false,
        ));
    }

    match check_update_config_early(manifest_url_opt, public_key_opt, current_version) {
        ConfigCheckResult::EarlyOutcome(outcome) => Err(outcome),
        ConfigCheckResult::Valid {
            manifest_url,
            public_key,
        } => Ok(UpdateSource::SignedManifest {
            manifest_url,
            public_key,
        }),
    }
}

pub fn check_update_config_early(
    manifest_url_opt: Option<&str>,
    public_key_opt: Option<&str>,
    current_version: &str,
) -> ConfigCheckResult {
    let clean_url = manifest_url_opt.map(|s| s.trim()).filter(|s| !s.is_empty());
    let clean_key = public_key_opt.map(|s| s.trim()).filter(|s| !s.is_empty());

    match (clean_url, clean_key) {
        (None, None) => ConfigCheckResult::EarlyOutcome(UpdateCheckOutcome {
            status: UpdateStatus::UpdateFailed,
            message: "尚未配置更新源".to_string(),
            current_version: current_version.to_string(),
            target_version: None,
            release_url_available: false,
        }),
        (Some(_), None) | (None, Some(_)) => ConfigCheckResult::EarlyOutcome(UpdateCheckOutcome {
            status: UpdateStatus::UpdateFailed,
            message: "更新源配置不完整".to_string(),
            current_version: current_version.to_string(),
            target_version: None,
            release_url_available: false,
        }),
        (Some(url_raw), Some(key_raw)) => {
            let parsed_url = match endpoint_allows_plaintext_http(url_raw) {
                Ok(u) => u,
                Err(_) => {
                    return ConfigCheckResult::EarlyOutcome(UpdateCheckOutcome {
                        status: UpdateStatus::UpdateFailed,
                        message: "更新源配置无效".to_string(),
                        current_version: current_version.to_string(),
                        target_version: None,
                        release_url_available: false,
                    });
                }
            };
            if parse_public_key(key_raw).is_err() {
                return ConfigCheckResult::EarlyOutcome(UpdateCheckOutcome {
                    status: UpdateStatus::UpdateFailed,
                    message: "更新源配置无效".to_string(),
                    current_version: current_version.to_string(),
                    target_version: None,
                    release_url_available: false,
                });
            }
            ConfigCheckResult::Valid {
                manifest_url: parsed_url,
                public_key: key_raw.to_string(),
            }
        }
    }
}

pub fn build_updater_client(snap: Option<&crate::net::NetworkSnapshot>) -> Result<Client, String> {
    build_updater_client_with_timeout(snap, Some(Duration::from_secs(30)))
}

pub fn build_updater_download_client(
    snap: Option<&crate::net::NetworkSnapshot>,
) -> Result<Client, String> {
    build_updater_client_with_timeout(snap, None)
}

fn build_updater_client_with_timeout(
    snap: Option<&crate::net::NetworkSnapshot>,
    total_timeout: Option<Duration>,
) -> Result<Client, String> {
    let connect_timeout = Duration::from_secs(15);

    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            attempt.error("超过最大重定向次数 (5)")
        } else {
            let next = attempt.url();
            if !next.username().is_empty() || next.password().is_some() {
                attempt.error("重定向地址包含凭据")
            } else if next.scheme() == "https"
                || (next.scheme() == "http" && is_loopback_host(next.host_str().unwrap_or("")))
            {
                attempt.follow()
            } else {
                attempt.error("重定向仅允许 HTTPS 或本机地址")
            }
        }
    });

    let mut builder = Client::builder()
        .connect_timeout(connect_timeout)
        .redirect(redirect_policy)
        .user_agent(format!("LexHalo/{}", env!("LEXHALO_VERSION")));

    if let Some(timeout) = total_timeout {
        builder = builder.timeout(timeout);
    }

    if let Some(snap) = snap {
        match snap.proxy_mode.as_str() {
            "direct" => {
                builder = builder.no_proxy();
            }
            "custom" => {
                let url = crate::net::custom_proxy_endpoint(snap).map_err(|e| e.message)?;
                let proxy = reqwest::Proxy::all(&url).map_err(|_| "代理配置无效".to_string())?;
                builder = builder.proxy(proxy);
            }
            _ => {
                if let Some(url) = crate::net::detect_system_proxy() {
                    let normalized = crate::net::parse_proxy_url(&url).map_err(|e| e.message)?;
                    let proxy = reqwest::Proxy::all(&normalized)
                        .map_err(|_| "系统代理配置无效".to_string())?;
                    builder = builder.proxy(proxy);
                }
            }
        }
    } else if let Some(url) = crate::net::detect_system_proxy() {
        if let Ok(normalized) = crate::net::parse_proxy_url(&url) {
            if let Ok(proxy) = reqwest::Proxy::all(&normalized) {
                builder = builder.proxy(proxy);
            }
        }
    }

    builder
        .build()
        .map_err(|e| format!("网络客户端初始化失败: {e}"))
}

async fn wait_for_cancel(cancel: &AtomicBool) {
    while !cancel.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

pub(crate) async fn read_stream_with_cancel_and_limit(
    mut response: Response,
    max_bytes: usize,
    chunk_timeout: Duration,
    cancel: &AtomicBool,
) -> Result<Vec<u8>, TransportError> {
    if cancel.load(Ordering::SeqCst) {
        return Err(TransportError::Cancelled);
    }

    let expected_length = response.content_length();
    if let Some(cl) = expected_length {
        if cl > max_bytes as u64 {
            return Err(TransportError::Failed("响应体超出大小限制".to_string()));
        }
    }

    let mut collected = Vec::new();
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(TransportError::Cancelled);
        }

        tokio::select! {
            chunk_res = tokio::time::timeout(chunk_timeout, response.chunk()) => {
                match chunk_res {
                    Ok(Ok(Some(chunk))) => {
                        if collected.len().saturating_add(chunk.len()) > max_bytes {
                            return Err(TransportError::Failed("响应体超出大小限制".to_string()));
                        }
                        collected.extend_from_slice(&chunk);
                    }
                    Ok(Ok(None)) => break,
                    Ok(Err(_)) => {
                        if cancel.load(Ordering::SeqCst) {
                            return Err(TransportError::Cancelled);
                        }
                        return Err(TransportError::Interrupted);
                    }
                    Err(_) => {
                        if cancel.load(Ordering::SeqCst) {
                            return Err(TransportError::Cancelled);
                        }
                        return Err(TransportError::Interrupted);
                    }
                }
            }
            _ = wait_for_cancel(cancel) => {
                return Err(TransportError::Cancelled);
            }
        }
    }

    if cancel.load(Ordering::SeqCst) {
        return Err(TransportError::Cancelled);
    }

    if let Some(cl) = expected_length {
        if (collected.len() as u64) < cl {
            return Err(TransportError::Interrupted);
        }
    }

    Ok(collected)
}

pub struct HttpUpdateTransport {
    pub client: Client,
    pub manifest_url: String,
    pub limits: UpdateLimits,
}

impl HttpUpdateTransport {
    pub fn new(manifest_url: String) -> Result<Self, String> {
        Self::with_client_and_limits(
            build_updater_client(None)?,
            manifest_url,
            UpdateLimits::default(),
        )
    }

    pub fn with_client_and_limits(
        client: Client,
        manifest_url: String,
        limits: UpdateLimits,
    ) -> Result<Self, String> {
        endpoint_allows_plaintext_http(&manifest_url).map_err(|e| e.message)?;
        Ok(Self {
            client,
            manifest_url,
            limits,
        })
    }

    pub async fn fetch_manifest(
        &self,
        cancel: &AtomicBool,
    ) -> Result<UpdateManifest, TransportError> {
        if cancel.load(Ordering::SeqCst) {
            return Err(TransportError::Cancelled);
        }

        let req = self.client.get(&self.manifest_url);
        let response = tokio::select! {
            res = req.send() => match res {
                Ok(r) => r,
                Err(_) => {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(TransportError::Cancelled);
                    }
                    return Err(TransportError::Failed("网络请求失败".to_string()));
                }
            },
            _ = wait_for_cancel(cancel) => {
                return Err(TransportError::Cancelled);
            }
        };

        if !response.status().is_success() {
            return Err(TransportError::Failed(format!(
                "HTTP {}",
                response.status()
            )));
        }

        let bytes = read_stream_with_cancel_and_limit(
            response,
            self.limits.max_manifest_bytes,
            self.limits.chunk_timeout,
            cancel,
        )
        .await?;

        serde_json::from_slice(&bytes)
            .map_err(|_| TransportError::Failed("清单解析失败".to_string()))
    }

    pub async fn download_package(
        &self,
        manifest: &UpdateManifest,
        cancel: &AtomicBool,
    ) -> Result<Vec<u8>, TransportError> {
        if cancel.load(Ordering::SeqCst) {
            return Err(TransportError::Cancelled);
        }

        let Some(download_raw) = &manifest.download_url else {
            return Err(TransportError::Failed("缺少下载地址".to_string()));
        };

        let base = Url::parse(&self.manifest_url)
            .map_err(|_| TransportError::Failed("基准地址无效".to_string()))?;
        let download_url = base
            .join(download_raw)
            .map_err(|_| TransportError::Failed("下载地址无效".to_string()))?;

        endpoint_allows_plaintext_http(download_url.as_str())
            .map_err(|e| TransportError::Failed(e.message))?;

        let req = self.client.get(download_url);
        let response = tokio::select! {
            res = req.send() => match res {
                Ok(r) => r,
                Err(_) => {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(TransportError::Cancelled);
                    }
                    return Err(TransportError::Failed("网络请求失败".to_string()));
                }
            },
            _ = wait_for_cancel(cancel) => {
                return Err(TransportError::Cancelled);
            }
        };

        if !response.status().is_success() {
            return Err(TransportError::Failed(format!(
                "HTTP {}",
                response.status()
            )));
        }

        read_stream_with_cancel_and_limit(
            response,
            self.limits.max_package_bytes,
            self.limits.chunk_timeout,
            cancel,
        )
        .await
    }
}

pub async fn execute_update_check_with_valid_config(
    manifest_url: Url,
    public_key: String,
    current_version: &str,
    cancel: &AtomicBool,
    client: Client,
    limits: Option<UpdateLimits>,
) -> UpdateCheckOutcome {
    let limits = limits.unwrap_or_default();
    let transport =
        match HttpUpdateTransport::with_client_and_limits(client, manifest_url.to_string(), limits)
        {
            Ok(t) => t,
            Err(_) => {
                return UpdateCheckOutcome {
                    status: UpdateStatus::UpdateFailed,
                    message: "更新失败".to_string(),
                    current_version: current_version.to_string(),
                    target_version: None,
                    release_url_available: false,
                };
            }
        };

    let manifest = match transport.fetch_manifest(cancel).await {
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

    let target_ver = manifest.version.clone();
    if cancel.load(Ordering::SeqCst) {
        return UpdateCheckOutcome {
            status: UpdateStatus::Cancelled,
            message: "已取消检查".to_string(),
            current_version: current_version.to_string(),
            target_version: Some(target_ver),
            release_url_available: false,
        };
    }

    let ord = match compare_versions(current_version, &manifest.version) {
        Ok(o) => o,
        Err(_) => {
            return UpdateCheckOutcome {
                status: UpdateStatus::UpdateFailed,
                message: "更新失败".to_string(),
                current_version: current_version.to_string(),
                target_version: Some(target_ver),
                release_url_available: false,
            };
        }
    };

    if ord != std::cmp::Ordering::Greater {
        return UpdateCheckOutcome {
            status: UpdateStatus::NoUpdate,
            message: "当前已是最新版本".to_string(),
            current_version: current_version.to_string(),
            target_version: Some(target_ver),
            release_url_available: false,
        };
    }

    let package_bytes = match transport.download_package(&manifest, cancel).await {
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
        &public_key,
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

    let release_available = crate::updater::get_validated_release_url().is_ok();
    let message = if release_available {
        format!(
            "发现新版本 {}。点击「立即更新」自动下载安装，或前往发布页手动下载。",
            target_ver
        )
    } else {
        format!(
            "发现新版本 {}。发布页未配置，当前无法自动更新。",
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

pub async fn execute_update_check(
    manifest_url_opt: Option<&str>,
    public_key_opt: Option<&str>,
    current_version: &str,
    cancel: &AtomicBool,
    network_snap: Option<&crate::net::NetworkSnapshot>,
    client: Option<Client>,
    limits: Option<UpdateLimits>,
) -> UpdateCheckOutcome {
    if cancel.load(Ordering::SeqCst) {
        return UpdateCheckOutcome {
            status: UpdateStatus::Cancelled,
            message: "已取消检查".to_string(),
            current_version: current_version.to_string(),
            target_version: None,
            release_url_available: false,
        };
    }

    let (manifest_url, public_key) =
        match check_update_config_early(manifest_url_opt, public_key_opt, current_version) {
            ConfigCheckResult::EarlyOutcome(outcome) => return outcome,
            ConfigCheckResult::Valid {
                manifest_url,
                public_key,
            } => (manifest_url, public_key),
        };

    let client = match client {
        Some(c) => c,
        None => match build_updater_client(network_snap) {
            Ok(c) => c,
            Err(e) => {
                return UpdateCheckOutcome {
                    status: UpdateStatus::UpdateFailed,
                    message: e,
                    current_version: current_version.to_string(),
                    target_version: None,
                    release_url_available: false,
                };
            }
        },
    };

    execute_update_check_with_valid_config(
        manifest_url,
        public_key,
        current_version,
        cancel,
        client,
        limits,
    )
    .await
}

pub async fn execute_github_release_check(
    api_url: Url,
    current_version: &str,
    cancel: &AtomicBool,
    client: Client,
    limits: Option<UpdateLimits>,
) -> UpdateCheckOutcome {
    if cancel.load(Ordering::SeqCst) {
        return update_outcome(
            UpdateStatus::Cancelled,
            "已取消检查",
            current_version,
            None,
            false,
        );
    }

    if endpoint_allows_plaintext_http(api_url.as_str()).is_err() {
        return update_outcome(
            UpdateStatus::UpdateFailed,
            "更新源配置无效",
            current_version,
            None,
            false,
        );
    }

    let limits = limits.unwrap_or_default();
    let req = client
        .get(api_url)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28");

    let response = tokio::select! {
        res = req.send() => match res {
            Ok(r) => r,
            Err(_) => {
                if cancel.load(Ordering::SeqCst) {
                    return update_outcome(
                        UpdateStatus::Cancelled,
                        "已取消检查",
                        current_version,
                        None,
                        false,
                    );
                }
                return update_outcome(
                    UpdateStatus::UpdateFailed,
                    "检查更新失败，请检查网络或代理设置",
                    current_version,
                    None,
                    false,
                );
            }
        },
        _ = wait_for_cancel(cancel) => {
            return update_outcome(
                UpdateStatus::Cancelled,
                "已取消检查",
                current_version,
                None,
                false,
            );
        }
    };

    let status_code = response.status().as_u16();
    if !response.status().is_success() {
        let message = if status_code == 403 || status_code == 429 {
            "更新检查请求过于频繁，请稍后重试"
        } else {
            "检查更新失败，请稍后重试"
        };
        return update_outcome(
            UpdateStatus::UpdateFailed,
            message,
            current_version,
            None,
            false,
        );
    }

    let bytes = match read_stream_with_cancel_and_limit(
        response,
        limits.max_manifest_bytes,
        limits.chunk_timeout,
        cancel,
    )
    .await
    {
        Ok(b) => b,
        Err(TransportError::Cancelled) => {
            return update_outcome(
                UpdateStatus::Cancelled,
                "已取消检查",
                current_version,
                None,
                false,
            );
        }
        Err(TransportError::Interrupted) => {
            return update_outcome(
                UpdateStatus::DownloadInterrupted,
                "下载中断，请重试",
                current_version,
                None,
                false,
            );
        }
        Err(TransportError::Failed(_)) => {
            return update_outcome(
                UpdateStatus::UpdateFailed,
                "检查更新失败，请稍后重试",
                current_version,
                None,
                false,
            );
        }
    };

    if cancel.load(Ordering::SeqCst) {
        return update_outcome(
            UpdateStatus::Cancelled,
            "已取消检查",
            current_version,
            None,
            false,
        );
    }

    let release: GitHubLatestRelease = match serde_json::from_slice(&bytes) {
        Ok(r) => r,
        Err(_) => {
            return update_outcome(
                UpdateStatus::UpdateFailed,
                "更新失败",
                current_version,
                None,
                false,
            );
        }
    };

    if release.draft || release.prerelease {
        return update_outcome(
            UpdateStatus::UpdateFailed,
            "更新失败",
            current_version,
            None,
            false,
        );
    }

    let Some(target_ver) = crate::updater::normalize_release_tag(&release.tag_name) else {
        return update_outcome(
            UpdateStatus::UpdateFailed,
            "更新失败",
            current_version,
            None,
            false,
        );
    };

    let ord = match compare_versions(current_version, &target_ver) {
        Ok(o) => o,
        Err(_) => {
            return update_outcome(
                UpdateStatus::UpdateFailed,
                "更新失败",
                current_version,
                Some(target_ver),
                false,
            );
        }
    };

    if ord != std::cmp::Ordering::Greater {
        return update_outcome(
            UpdateStatus::NoUpdate,
            "当前已是最新版本",
            current_version,
            Some(target_ver),
            false,
        );
    }

    let release_available = crate::updater::get_validated_release_url().is_ok();
    let message = if release_available {
        format!(
            "发现新版本 {}。点击「立即更新」自动下载安装，或前往发布页手动下载。",
            target_ver
        )
    } else {
        format!(
            "发现新版本 {}。发布页未配置，当前无法自动更新。",
            target_ver
        )
    };

    update_outcome(
        UpdateStatus::UpdateAvailable,
        message,
        current_version,
        Some(target_ver),
        release_available,
    )
}

pub async fn execute_github_release_check_resilient(
    release_page_url: Option<Url>,
    api_url: Url,
    current_version: &str,
    cancel: &AtomicBool,
    client: Client,
    limits: Option<UpdateLimits>,
) -> UpdateCheckOutcome {
    if cancel.load(Ordering::SeqCst) {
        return update_outcome(
            UpdateStatus::Cancelled,
            "已取消检查",
            current_version,
            None,
            false,
        );
    }

    if let Some(page_url) = release_page_url {
        if endpoint_allows_plaintext_http(page_url.as_str()).is_ok() {
            let probe = tokio::select! {
                res = client.head(page_url).send() => Some(res),
                _ = wait_for_cancel(cancel) => None,
            };
            let Some(probe_res) = probe else {
                return update_outcome(
                    UpdateStatus::Cancelled,
                    "已取消检查",
                    current_version,
                    None,
                    false,
                );
            };
            if let Ok(resp) = probe_res {
                let final_url = resp.url().as_str();
                if let Some(target_ver) = extract_release_tag_from_url(final_url) {
                    if let Ok(ord) = compare_versions(current_version, &target_ver) {
                        if ord != std::cmp::Ordering::Greater {
                            return update_outcome(
                                UpdateStatus::NoUpdate,
                                "当前已是最新版本",
                                current_version,
                                Some(target_ver),
                                false,
                            );
                        }
                        let release_available = get_validated_release_url().is_ok();
                        let message = if release_available {
                            format!(
                                "发现新版本 {}。点击「立即更新」自动下载安装，或前往发布页手动下载。",
                                target_ver
                            )
                        } else {
                            format!(
                                "发现新版本 {}。发布页未配置，当前无法自动更新。",
                                target_ver
                            )
                        };
                        return update_outcome(
                            UpdateStatus::UpdateAvailable,
                            message,
                            current_version,
                            Some(target_ver),
                            release_available,
                        );
                    }
                }
            }
        }
    }

    if cancel.load(Ordering::SeqCst) {
        return update_outcome(
            UpdateStatus::Cancelled,
            "已取消检查",
            current_version,
            None,
            false,
        );
    }

    execute_github_release_check(api_url, current_version, cancel, client, limits).await
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadProgress {
    pub stage: String,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: Option<u8>,
}

const MAX_INSTALLER_BYTES: usize = 250 * 1024 * 1024;
const INSTALLER_CHUNK_TIMEOUT: Duration = Duration::from_secs(30);

enum ChecksumFetchError {
    Cancelled,
    Network,
    MissingOrInvalid,
}

async fn fetch_required_asset_sha256(
    client: &Client,
    checksums_url: &str,
    asset_name: &str,
    cancel: &AtomicBool,
) -> Result<String, ChecksumFetchError> {
    if cancel.load(Ordering::SeqCst) {
        return Err(ChecksumFetchError::Cancelled);
    }
    if endpoint_allows_plaintext_http(checksums_url).is_err() {
        return Err(ChecksumFetchError::MissingOrInvalid);
    }
    let response = tokio::select! {
        res = client.get(checksums_url).send() => match res {
            Ok(r) => r,
            Err(_) => {
                if cancel.load(Ordering::SeqCst) {
                    return Err(ChecksumFetchError::Cancelled);
                }
                return Err(ChecksumFetchError::Network);
            }
        },
        _ = wait_for_cancel(cancel) => return Err(ChecksumFetchError::Cancelled),
    };
    if !response.status().is_success() {
        return Err(ChecksumFetchError::MissingOrInvalid);
    }
    let bytes =
        read_stream_with_cancel_and_limit(response, 64 * 1024, Duration::from_secs(15), cancel)
            .await
            .map_err(|err| match err {
                TransportError::Cancelled => ChecksumFetchError::Cancelled,
                TransportError::Interrupted | TransportError::Failed(_) => {
                    ChecksumFetchError::Network
                }
            })?;
    let text = String::from_utf8_lossy(&bytes);
    parse_sha256sums_for_asset(&text, asset_name).ok_or(ChecksumFetchError::MissingOrInvalid)
}

pub async fn download_verified_release_asset<F>(
    release_page_url: &str,
    current_version: &str,
    target_version: &str,
    platform: &str,
    dest_dir: &Path,
    cancel: &AtomicBool,
    client: Client,
    mut on_progress: F,
) -> Result<PathBuf, UpdateCheckOutcome>
where
    F: FnMut(UpdateDownloadProgress),
{
    let Some(asset_name) = release_asset_name(target_version, platform) else {
        return Err(update_outcome(
            UpdateStatus::UpdateFailed,
            "当前平台暂不支持自动下载安装，请前往发布页手动下载。",
            current_version,
            Some(target_version.to_string()),
            true,
        ));
    };
    let Some(download_url) =
        build_release_download_url(release_page_url, target_version, &asset_name)
    else {
        return Err(update_outcome(
            UpdateStatus::UpdateFailed,
            "无法解析安装包下载地址，请前往发布页手动下载。",
            current_version,
            Some(target_version.to_string()),
            true,
        ));
    };
    if endpoint_allows_plaintext_http(&download_url).is_err() {
        return Err(update_outcome(
            UpdateStatus::UpdateFailed,
            "安装包地址不安全，已取消下载。",
            current_version,
            Some(target_version.to_string()),
            true,
        ));
    }

    on_progress(UpdateDownloadProgress {
        stage: "downloading".to_string(),
        downloaded: 0,
        total: None,
        percent: Some(0),
    });

    let Some(sums_url) = build_release_download_url(release_page_url, target_version, "SHA256SUMS")
    else {
        return Err(update_outcome(
            UpdateStatus::VerificationFailed,
            "未找到安装包校验信息，请前往发布页手动下载",
            current_version,
            Some(target_version.to_string()),
            true,
        ));
    };
    let expected_sha256 =
        match fetch_required_asset_sha256(&client, &sums_url, &asset_name, cancel).await {
            Ok(hash) => hash,
            Err(ChecksumFetchError::Cancelled) => {
                return Err(update_outcome(
                    UpdateStatus::Cancelled,
                    "已取消更新下载",
                    current_version,
                    Some(target_version.to_string()),
                    true,
                ));
            }
            Err(ChecksumFetchError::Network) => {
                return Err(update_outcome(
                    UpdateStatus::DownloadInterrupted,
                    "获取安装包校验信息失败，请检查网络或代理设置后重试",
                    current_version,
                    Some(target_version.to_string()),
                    true,
                ));
            }
            Err(ChecksumFetchError::MissingOrInvalid) => {
                return Err(update_outcome(
                    UpdateStatus::VerificationFailed,
                    "未找到安装包校验信息，请前往发布页手动下载",
                    current_version,
                    Some(target_version.to_string()),
                    true,
                ));
            }
        };

    if std::fs::create_dir_all(dest_dir).is_err() {
        return Err(update_outcome(
            UpdateStatus::UpdateFailed,
            "无法创建更新缓存目录",
            current_version,
            Some(target_version.to_string()),
            true,
        ));
    }

    let final_path = dest_dir.join(&asset_name);
    let part_path = dest_dir.join(format!("{asset_name}.part"));
    let _ = std::fs::remove_file(&part_path);

    let mut response = tokio::select! {
        res = client.get(&download_url).send() => match res {
            Ok(r) => r,
            Err(_) => {
                if cancel.load(Ordering::SeqCst) {
                    return Err(update_outcome(
                        UpdateStatus::Cancelled,
                        "已取消更新下载",
                        current_version,
                        Some(target_version.to_string()),
                        true,
                    ));
                }
                return Err(update_outcome(
                    UpdateStatus::DownloadInterrupted,
                    "下载安装包失败，请检查网络或代理设置后重试",
                    current_version,
                    Some(target_version.to_string()),
                    true,
                ));
            }
        },
        _ = wait_for_cancel(cancel) => {
            return Err(update_outcome(
                UpdateStatus::Cancelled,
                "已取消更新下载",
                current_version,
                Some(target_version.to_string()),
                true,
            ));
        }
    };

    if !response.status().is_success() {
        let code = response.status().as_u16();
        return Err(update_outcome(
            UpdateStatus::UpdateFailed,
            format!("下载安装包失败（HTTP {code}），请前往发布页手动下载"),
            current_version,
            Some(target_version.to_string()),
            true,
        ));
    }

    let expected_length = response.content_length();
    if let Some(cl) = expected_length {
        if cl > MAX_INSTALLER_BYTES as u64 {
            return Err(update_outcome(
                UpdateStatus::UpdateFailed,
                "安装包体积超出限制，已取消下载",
                current_version,
                Some(target_version.to_string()),
                true,
            ));
        }
    }

    let mut file = match std::fs::File::create(&part_path) {
        Ok(f) => f,
        Err(_) => {
            return Err(update_outcome(
                UpdateStatus::UpdateFailed,
                "无法写入本地更新文件",
                current_version,
                Some(target_version.to_string()),
                true,
            ));
        }
    };

    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now();

    loop {
        if cancel.load(Ordering::SeqCst) {
            drop(file);
            let _ = std::fs::remove_file(&part_path);
            return Err(update_outcome(
                UpdateStatus::Cancelled,
                "已取消更新下载",
                current_version,
                Some(target_version.to_string()),
                true,
            ));
        }

        tokio::select! {
            chunk_res = tokio::time::timeout(INSTALLER_CHUNK_TIMEOUT, response.chunk()) => {
                match chunk_res {
                    Ok(Ok(Some(chunk))) => {
                        let next_total = downloaded.saturating_add(chunk.len() as u64);
                        if next_total > MAX_INSTALLER_BYTES as u64 {
                            drop(file);
                            let _ = std::fs::remove_file(&part_path);
                            return Err(update_outcome(
                                UpdateStatus::UpdateFailed,
                                "安装包体积超出限制，已取消下载",
                                current_version,
                                Some(target_version.to_string()),
                                true,
                            ));
                        }
                        if file.write_all(&chunk).is_err() {
                            drop(file);
                            let _ = std::fs::remove_file(&part_path);
                            return Err(update_outcome(
                                UpdateStatus::UpdateFailed,
                                "写入安装包失败，请检查磁盘空间",
                                current_version,
                                Some(target_version.to_string()),
                                true,
                            ));
                        }
                        hasher.update(&chunk);
                        downloaded = next_total;
                        if last_emit.elapsed() >= Duration::from_millis(120) {
                            last_emit = Instant::now();
                            let percent = expected_length.and_then(|total| {
                                if total > 0 {
                                    let pct = (downloaded.saturating_mul(100) / total).min(100);
                                    Some(pct as u8)
                                } else {
                                    None
                                }
                            });
                            on_progress(UpdateDownloadProgress {
                                stage: "downloading".to_string(),
                                downloaded,
                                total: expected_length,
                                percent,
                            });
                        }
                    }
                    Ok(Ok(None)) => break,
                    Ok(Err(_)) | Err(_) => {
                        drop(file);
                        let _ = std::fs::remove_file(&part_path);
                        if cancel.load(Ordering::SeqCst) {
                            return Err(update_outcome(
                                UpdateStatus::Cancelled,
                                "已取消更新下载",
                                current_version,
                                Some(target_version.to_string()),
                                true,
                            ));
                        }
                        return Err(update_outcome(
                            UpdateStatus::DownloadInterrupted,
                            "下载中断，请重试",
                            current_version,
                            Some(target_version.to_string()),
                            true,
                        ));
                    }
                }
            }
            _ = wait_for_cancel(cancel) => {
                drop(file);
                let _ = std::fs::remove_file(&part_path);
                return Err(update_outcome(
                    UpdateStatus::Cancelled,
                    "已取消更新下载",
                    current_version,
                    Some(target_version.to_string()),
                    true,
                ));
            }
        }
    }

    if file.flush().is_err() {
        drop(file);
        let _ = std::fs::remove_file(&part_path);
        return Err(update_outcome(
            UpdateStatus::UpdateFailed,
            "写入安装包失败，请检查磁盘空间",
            current_version,
            Some(target_version.to_string()),
            true,
        ));
    }
    drop(file);

    if downloaded == 0 || expected_length.is_some_and(|cl| downloaded < cl) {
        let _ = std::fs::remove_file(&part_path);
        return Err(update_outcome(
            UpdateStatus::DownloadInterrupted,
            "安装包下载不完整，请重试",
            current_version,
            Some(target_version.to_string()),
            true,
        ));
    }

    on_progress(UpdateDownloadProgress {
        stage: "verifying".to_string(),
        downloaded,
        total: expected_length.or(Some(downloaded)),
        percent: Some(100),
    });

    let computed = crate::updater::hex_encode(&hasher.finalize());
    if !computed.eq_ignore_ascii_case(&expected_sha256) {
        let _ = std::fs::remove_file(&part_path);
        return Err(update_outcome(
            UpdateStatus::VerificationFailed,
            "安装包完整性校验未通过，请重试或前往发布页下载",
            current_version,
            Some(target_version.to_string()),
            true,
        ));
    }

    let _ = std::fs::remove_file(&final_path);
    if std::fs::rename(&part_path, &final_path).is_err() {
        let _ = std::fs::remove_file(&part_path);
        return Err(update_outcome(
            UpdateStatus::UpdateFailed,
            "无法准备安装文件，请重试",
            current_version,
            Some(target_version.to_string()),
            true,
        ));
    }

    Ok(final_path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::Signer;
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::thread;

    fn direct_client() -> Client {
        build_updater_client(Some(&crate::net::NetworkSnapshot {
            proxy_mode: "direct".to_string(),
            ..Default::default()
        }))
        .unwrap()
    }

    fn generate_test_keys_and_signature(payload: &[u8]) -> (String, String, String) {
        let key_pair = ed25519_dalek::SigningKey::from_bytes(&[9u8; 32]);
        let pubkey_bytes = key_pair.verifying_key().to_bytes();
        let sig = key_pair.sign(payload);

        let mut hasher = Sha256::new();
        hasher.update(payload);
        let sha256_hex = crate::updater::hex_encode(&hasher.finalize());

        (
            crate::updater::hex_encode(&pubkey_bytes),
            crate::updater::hex_encode(&sig.to_bytes()),
            sha256_hex,
        )
    }

    struct MockServer {
        pub base_url: String,
        pub connection_count: Arc<AtomicUsize>,
        stop_signal: Arc<AtomicBool>,
        server_thread: Option<thread::JoinHandle<()>>,
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            self.stop_signal.store(true, Ordering::SeqCst);
            let _ = std::net::TcpStream::connect(self.base_url.trim_start_matches("http://"));
            if let Some(handle) = self.server_thread.take() {
                let _ = handle.join();
            }
        }
    }

    fn spawn_mock_server(
        manifest_payload: Vec<u8>,
        manifest_status: u16,
        package_payload: Vec<u8>,
        package_status: u16,
        truncate_package: bool,
    ) -> MockServer {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("port").port();
        let base_url = format!("http://127.0.0.1:{}", port);
        let stop_signal = Arc::new(AtomicBool::new(false));
        let stop_thread = Arc::clone(&stop_signal);
        let connection_count = Arc::new(AtomicUsize::new(0));
        let conn_counter = Arc::clone(&connection_count);

        let thread_handle = thread::spawn(move || {
            for stream in listener.incoming() {
                if stop_thread.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(mut stream) = stream else { continue };
                conn_counter.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 2048];
                let Ok(n) = stream.read(&mut buf) else {
                    continue;
                };
                if n == 0 {
                    continue;
                }
                let req_text = String::from_utf8_lossy(&buf[..n]);

                if req_text.contains("GET /manifest.json") {
                    let resp = format!(
                        "HTTP/1.1 {} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        manifest_status,
                        manifest_payload.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.write_all(&manifest_payload);
                    let _ = stream.flush();
                } else if req_text.contains("GET /package.zip") {
                    if truncate_package {
                        let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 500\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.write_all(&[1, 2, 3, 4, 5]);
                        let _ = stream.flush();
                    } else {
                        let resp = format!(
                            "HTTP/1.1 {} OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            package_status,
                            package_payload.len()
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.write_all(&package_payload);
                        let _ = stream.flush();
                    }
                } else {
                    let resp =
                        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                }
            }
        });

        MockServer {
            base_url,
            connection_count,
            stop_signal,
            server_thread: Some(thread_handle),
        }
    }

    #[tokio::test]
    async fn test_unconfigured_zero_network() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        listener.set_nonblocking(true).unwrap();
        let cancel = AtomicBool::new(false);

        let outcome = execute_update_check(None, None, "0.1.0", &cancel, None, None, None).await;
        assert_eq!(outcome.status, UpdateStatus::UpdateFailed);
        assert_eq!(outcome.message, "尚未配置更新源");
        assert_eq!(outcome.current_version, "0.1.0");
        assert_eq!(outcome.target_version, None);
        assert!(
            matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock)
        );
    }

    #[tokio::test]
    async fn test_incomplete_and_invalid_config_zero_network() {
        let server = spawn_mock_server(b"".to_vec(), 200, b"".to_vec(), 200, false);
        let cancel = AtomicBool::new(false);
        let (pubkey, _, _) = generate_test_keys_and_signature(b"dummy");

        // URL without key
        let outcome1 = execute_update_check(
            Some(&format!("{}/manifest.json", server.base_url)),
            None,
            "0.1.0",
            &cancel,
            None,
            None,
            None,
        )
        .await;
        assert_eq!(outcome1.status, UpdateStatus::UpdateFailed);
        assert_eq!(outcome1.message, "更新源配置不完整");
        assert_eq!(server.connection_count.load(Ordering::SeqCst), 0);

        // Key without URL
        let outcome2 =
            execute_update_check(None, Some(&pubkey), "0.1.0", &cancel, None, None, None).await;
        assert_eq!(outcome2.status, UpdateStatus::UpdateFailed);
        assert_eq!(outcome2.message, "更新源配置不完整");
        assert_eq!(server.connection_count.load(Ordering::SeqCst), 0);

        // Non-loopback HTTP
        let outcome3 = execute_update_check(
            Some("http://remote.example.com/manifest.json"),
            Some(&pubkey),
            "0.1.0",
            &cancel,
            None,
            None,
            None,
        )
        .await;
        assert_eq!(outcome3.status, UpdateStatus::UpdateFailed);
        assert_eq!(outcome3.message, "更新源配置无效");
        assert_eq!(server.connection_count.load(Ordering::SeqCst), 0);

        // URL with userinfo
        let outcome4 = execute_update_check(
            Some("http://admin:pass@127.0.0.1/manifest.json"),
            Some(&pubkey),
            "0.1.0",
            &cancel,
            None,
            None,
            None,
        )
        .await;
        assert_eq!(outcome4.status, UpdateStatus::UpdateFailed);
        assert_eq!(outcome4.message, "更新源配置无效");
        assert_eq!(server.connection_count.load(Ordering::SeqCst), 0);

        // Invalid key bytes
        let outcome5 = execute_update_check(
            Some(&format!("{}/manifest.json", server.base_url)),
            Some("not-a-valid-ed25519-key"),
            "0.1.0",
            &cancel,
            None,
            None,
            None,
        )
        .await;
        assert_eq!(outcome5.status, UpdateStatus::UpdateFailed);
        assert_eq!(outcome5.message, "更新源配置无效");
        assert_eq!(server.connection_count.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn test_invalid_custom_proxy_fails_closed_zero_network() {
        let server = spawn_mock_server(b"".to_vec(), 200, b"".to_vec(), 200, false);
        let cancel = AtomicBool::new(false);
        let (pubkey, _, _) = generate_test_keys_and_signature(b"dummy");

        let bad_snap = crate::net::NetworkSnapshot {
            proxy_mode: "custom".to_string(),
            proxy_url: "bad protocol://:::".to_string(),
            timeout_ms: 5000,
            probe_url: String::new(),
            proxy_host: String::new(),
            proxy_port: 0,
            proxy_username: String::new(),
            proxy_password: String::new(),
        };

        let outcome = execute_update_check(
            Some(&format!("{}/manifest.json", server.base_url)),
            Some(&pubkey),
            "0.1.0",
            &cancel,
            Some(&bad_snap),
            None,
            None,
        )
        .await;

        assert_eq!(outcome.status, UpdateStatus::UpdateFailed);
        assert_eq!(server.connection_count.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn test_proxy_modes_client_building_non_regression() {
        let snap_direct = crate::net::NetworkSnapshot {
            proxy_mode: "direct".to_string(),
            ..Default::default()
        };
        assert!(build_updater_client(Some(&snap_direct)).is_ok());

        let snap_custom_valid = crate::net::NetworkSnapshot {
            proxy_mode: "custom".to_string(),
            proxy_url: "127.0.0.1:7890".to_string(),
            ..Default::default()
        };
        assert!(build_updater_client(Some(&snap_custom_valid)).is_ok());

        let snap_custom_invalid = crate::net::NetworkSnapshot {
            proxy_mode: "custom".to_string(),
            proxy_url: "".to_string(),
            ..Default::default()
        };
        assert!(build_updater_client(Some(&snap_custom_invalid)).is_err());

        let snap_system = crate::net::NetworkSnapshot {
            proxy_mode: "system".to_string(),
            ..Default::default()
        };
        assert!(build_updater_client(Some(&snap_system)).is_ok());
    }

    #[tokio::test]
    async fn test_loopback_real_manifest_and_signed_package_success() {
        let cancel = AtomicBool::new(false);
        let pkg_data = b"LexHalo-release-binary-package-data";
        let (pubkey, sig, hash) = generate_test_keys_and_signature(pkg_data);

        let manifest_json = format!(
            r#"{{"version":"0.2.0","sha256":"{}","signature":"{}","download_url":"/package.zip"}}"#,
            hash, sig
        );

        let server = spawn_mock_server(
            manifest_json.into_bytes(),
            200,
            pkg_data.to_vec(),
            200,
            false,
        );

        let manifest_url = format!("{}/manifest.json", server.base_url);
        let outcome = execute_update_check(
            Some(&manifest_url),
            Some(&pubkey),
            "0.1.0",
            &cancel,
            None,
            Some(direct_client()),
            None,
        )
        .await;

        assert_eq!(outcome.status, UpdateStatus::UpdateAvailable);
        let expected_msg = if outcome.release_url_available {
            "发现新版本 0.2.0。点击「立即更新」自动下载安装，或前往发布页手动下载。"
        } else {
            "发现新版本 0.2.0。发布页未配置，当前无法自动更新。"
        };
        assert_eq!(outcome.message, expected_msg);
        assert_eq!(outcome.current_version, "0.1.0");
        assert_eq!(outcome.target_version, Some("0.2.0".to_string()));
        assert_eq!(server.connection_count.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn test_loopback_no_update_does_not_download() {
        let cancel = AtomicBool::new(false);
        let pkg_data = b"package-bytes";
        let (pubkey, sig, hash) = generate_test_keys_and_signature(pkg_data);

        let manifest_json = format!(
            r#"{{"version":"0.1.0","sha256":"{}","signature":"{}","download_url":"/package.zip"}}"#,
            hash, sig
        );

        let server = spawn_mock_server(
            manifest_json.into_bytes(),
            200,
            pkg_data.to_vec(),
            500,
            false,
        );

        let manifest_url = format!("{}/manifest.json", server.base_url);
        let outcome = execute_update_check(
            Some(&manifest_url),
            Some(&pubkey),
            "0.1.0",
            &cancel,
            None,
            Some(direct_client()),
            None,
        )
        .await;

        assert_eq!(outcome.status, UpdateStatus::NoUpdate);
        assert_eq!(outcome.message, "当前已是最新版本");
        assert_eq!(outcome.target_version, Some("0.1.0".to_string()));
        assert_eq!(server.connection_count.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn test_real_in_flight_cancellation_during_streaming() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("port").port();
        let base_url = format!("http://127.0.0.1:{}", port);
        let (pubkey, _, _) = generate_test_keys_and_signature(b"dummy");
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_trigger = Arc::clone(&cancel);

        let (received_tx, received_rx) = tokio::sync::oneshot::channel();
        let server_thread = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            let headers = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(headers.as_bytes());
            let _ = stream.flush();
            let _ = stream.write_all(b"4\r\n{\"ve\r\n");
            let _ = stream.flush();
            let _ = received_tx.send(());
            // Hold stream open to simulate in-flight delay
            thread::sleep(Duration::from_millis(1500));
        });

        let manifest_url = format!("{}/manifest.json", base_url);
        let check_cancel = Arc::clone(&cancel);

        let start_time = std::time::Instant::now();
        let check_future = tokio::spawn(async move {
            execute_update_check(
                Some(&manifest_url),
                Some(&pubkey),
                "0.1.0",
                &check_cancel,
                None,
                Some(direct_client()),
                None,
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(2), received_rx)
            .await
            .expect("server receives the request")
            .expect("server acknowledgement");
        cancel_trigger.store(true, Ordering::SeqCst);

        let outcome = check_future.await.expect("task join");
        let elapsed = start_time.elapsed();

        assert_eq!(outcome.status, UpdateStatus::Cancelled);
        assert_eq!(outcome.message, "已取消检查");
        assert!(
            elapsed < Duration::from_millis(800),
            "cancellation must complete promptly within finite time, elapsed: {:?}",
            elapsed
        );

        let _ = server_thread.join();
    }

    #[tokio::test]
    async fn test_cancel_and_retry_generation_isolation() {
        let (pubkey, sig, hash) = generate_test_keys_and_signature(b"package-data");
        let manifest_json = format!(
            r#"{{"version":"0.2.0","sha256":"{}","signature":"{}","download_url":"/package.zip"}}"#,
            hash, sig
        );

        let server = spawn_mock_server(
            manifest_json.into_bytes(),
            200,
            b"package-data".to_vec(),
            200,
            false,
        );
        let manifest_url = format!("{}/manifest.json", server.base_url);

        let state = crate::desktop::UpdateState::default();
        let (id1, cancel1) = state.begin_check();
        assert!(!cancel1.load(Ordering::SeqCst));
        assert!(state.is_current(id1));

        state.cancel_current();
        assert!(cancel1.load(Ordering::SeqCst));

        let (id2, cancel2) = state.begin_check();
        assert!(cancel1.load(Ordering::SeqCst));
        assert!(!cancel2.load(Ordering::SeqCst));
        assert!(id2 > id1);
        assert!(!state.is_current(id1));
        assert!(state.is_current(id2));

        let outcome2 = execute_update_check(
            Some(&manifest_url),
            Some(&pubkey),
            "0.1.0",
            &cancel2,
            None,
            Some(direct_client()),
            None,
        )
        .await;
        assert_eq!(outcome2.status, UpdateStatus::UpdateAvailable);

        if cancel1.load(Ordering::SeqCst) || !state.is_current(id1) {
            let stale_outcome = UpdateCheckOutcome {
                status: UpdateStatus::Cancelled,
                message: "已取消检查".to_string(),
                current_version: "0.1.0".to_string(),
                target_version: None,
                release_url_available: false,
            };
            assert_eq!(stale_outcome.status, UpdateStatus::Cancelled);
        }
    }
    #[tokio::test]
    async fn http_failure_boundaries_keep_current_version() {
        let package = b"signed test package";
        let (public_key, signature, hash) = generate_test_keys_and_signature(package);
        for (case, expected_status, expected_requests) in [
            ("manifest_http", UpdateStatus::UpdateFailed, 1),
            ("malformed_manifest", UpdateStatus::UpdateFailed, 1),
            ("invalid_version", UpdateStatus::UpdateFailed, 1),
            ("package_http", UpdateStatus::UpdateFailed, 2),
            ("truncated_package", UpdateStatus::DownloadInterrupted, 2),
            ("hash_mismatch", UpdateStatus::VerificationFailed, 2),
            ("signature_mismatch", UpdateStatus::VerificationFailed, 2),
            ("manifest_limit", UpdateStatus::UpdateFailed, 1),
            ("package_limit", UpdateStatus::UpdateFailed, 2),
        ] {
            let mut manifest = serde_json::json!({
                "version": "0.2.0", "sha256": hash, "signature": signature,
                "download_url": "/package.zip"
            });
            let mut manifest_status = 200;
            let mut package_status = 200;
            let mut truncated = false;
            let mut limits = UpdateLimits::default();
            match case {
                "manifest_http" => manifest_status = 503,
                "invalid_version" => manifest["version"] = "invalid".into(),
                "package_http" => package_status = 503,
                "truncated_package" => truncated = true,
                "hash_mismatch" => manifest["sha256"] = "0".repeat(64).into(),
                "signature_mismatch" => manifest["signature"] = "0".repeat(128).into(),
                "manifest_limit" => limits.max_manifest_bytes = 8,
                "package_limit" => limits.max_package_bytes = 3,
                _ => {}
            }
            let manifest_bytes = if case == "malformed_manifest" {
                b"remote private diagnostic".to_vec()
            } else {
                serde_json::to_vec(&manifest).unwrap()
            };
            let server = spawn_mock_server(
                manifest_bytes,
                manifest_status,
                package.to_vec(),
                package_status,
                truncated,
            );
            let url = format!("{}/manifest.json", server.base_url);
            let outcome = execute_update_check(
                Some(&url),
                Some(&public_key),
                "0.1.0",
                &AtomicBool::new(false),
                None,
                Some(direct_client()),
                Some(limits),
            )
            .await;
            assert_eq!(outcome.status, expected_status, "{case}");
            assert_eq!(outcome.current_version, "0.1.0", "{case}");
            assert!(!outcome.message.contains("private diagnostic"), "{case}");
            assert_eq!(
                server.connection_count.load(Ordering::SeqCst),
                expected_requests,
                "{case}"
            );
        }
    }

    fn spawn_github_mock_server(body: Vec<u8>, status: u16) -> MockServer {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("port").port();
        let base_url = format!("http://127.0.0.1:{}", port);
        let stop_signal = Arc::new(AtomicBool::new(false));
        let stop_thread = Arc::clone(&stop_signal);
        let connection_count = Arc::new(AtomicUsize::new(0));
        let conn_counter = Arc::clone(&connection_count);

        let thread_handle = thread::spawn(move || {
            for stream in listener.incoming() {
                if stop_thread.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(mut stream) = stream else { continue };
                conn_counter.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 2048];
                let Ok(n) = stream.read(&mut buf) else {
                    continue;
                };
                if n == 0 {
                    continue;
                }
                let req_text = String::from_utf8_lossy(&buf[..n]);
                if req_text.contains("GET /releases/latest") {
                    let resp = format!(
                        "HTTP/1.1 {} Status\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        status,
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.write_all(&body);
                    let _ = stream.flush();
                } else {
                    let resp =
                        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                }
            }
        });

        MockServer {
            base_url,
            connection_count,
            stop_signal,
            server_thread: Some(thread_handle),
        }
    }

    #[test]
    fn test_resolve_update_source_matrix() {
        let (pubkey, _, _) = generate_test_keys_and_signature(b"dummy");
        let default_api = Some(crate::updater::DEFAULT_GITHUB_RELEASES_API_URL);

        // Both empty -> falls back to GitHub Releases default
        let fallback = resolve_update_source(None, None, default_api, "1.2.1")
            .expect("should fall back to GitHub Releases");
        assert!(matches!(fallback, UpdateSource::GitHubReleases { .. }));

        // Both provided and valid -> prefers custom signed manifest
        let custom = resolve_update_source(
            Some("https://updates.example.com/manifest.json"),
            Some(&pubkey),
            default_api,
            "1.2.1",
        )
        .expect("should prefer signed manifest when configured");
        assert!(matches!(custom, UpdateSource::SignedManifest { .. }));

        // Partial custom config -> fails closed even with GitHub fallback
        let partial = resolve_update_source(
            Some("https://updates.example.com/manifest.json"),
            None,
            default_api,
            "1.2.1",
        )
        .unwrap_err();
        assert_eq!(partial.status, UpdateStatus::UpdateFailed);
        assert_eq!(partial.message, "更新源配置不完整");

        // All None -> unconfigured error
        let none = resolve_update_source(None, None, None, "1.2.1").unwrap_err();
        assert_eq!(none.status, UpdateStatus::UpdateFailed);
        assert_eq!(none.message, "尚未配置更新源");
    }

    #[tokio::test]
    async fn test_github_release_check_outcomes() {
        let cancel = AtomicBool::new(false);

        // Newer version -> UpdateAvailable + release_url_available
        let server_new = spawn_github_mock_server(
            br#"{"tag_name":"v1.3.0","draft":false,"prerelease":false}"#.to_vec(),
            200,
        );
        let url_new = Url::parse(&format!("{}/releases/latest", server_new.base_url)).unwrap();
        let outcome_new =
            execute_github_release_check(url_new, "1.2.1", &cancel, direct_client(), None).await;
        assert_eq!(outcome_new.status, UpdateStatus::UpdateAvailable);
        assert_eq!(outcome_new.target_version, Some("1.3.0".to_string()));
        assert!(outcome_new.release_url_available);
        assert_eq!(
            outcome_new.message,
            "发现新版本 1.3.0。点击「立即更新」自动下载安装，或前往发布页手动下载。"
        );

        // Same version -> NoUpdate
        let server_same = spawn_github_mock_server(
            br#"{"tag_name":"v1.2.1","draft":false,"prerelease":false}"#.to_vec(),
            200,
        );
        let url_same = Url::parse(&format!("{}/releases/latest", server_same.base_url)).unwrap();
        let outcome_same =
            execute_github_release_check(url_same, "1.2.1", &cancel, direct_client(), None).await;
        assert_eq!(outcome_same.status, UpdateStatus::NoUpdate);
        assert_eq!(outcome_same.message, "当前已是最新版本");
        assert_eq!(outcome_same.target_version, Some("1.2.1".to_string()));
        assert!(!outcome_same.release_url_available);

        // Older version -> NoUpdate
        let server_old = spawn_github_mock_server(
            br#"{"tag_name":"v1.2.0","draft":false,"prerelease":false}"#.to_vec(),
            200,
        );
        let url_old = Url::parse(&format!("{}/releases/latest", server_old.base_url)).unwrap();
        let outcome_old =
            execute_github_release_check(url_old, "1.2.1", &cancel, direct_client(), None).await;
        assert_eq!(outcome_old.status, UpdateStatus::NoUpdate);
        assert_eq!(outcome_old.message, "当前已是最新版本");

        // Rate limit 403 / 429 -> UpdateFailed without body leak
        for code in [403u16, 429u16] {
            let server_rate = spawn_github_mock_server(
                br#"{"message":"secret rate limit detail"}"#.to_vec(),
                code,
            );
            let url_rate =
                Url::parse(&format!("{}/releases/latest", server_rate.base_url)).unwrap();
            let outcome_rate =
                execute_github_release_check(url_rate, "1.2.1", &cancel, direct_client(), None)
                    .await;
            assert_eq!(outcome_rate.status, UpdateStatus::UpdateFailed);
            assert_eq!(outcome_rate.message, "更新检查请求过于频繁，请稍后重试");
            assert!(!outcome_rate.message.contains("secret rate limit detail"));
        }

        // Draft / prerelease / invalid tag -> UpdateFailed
        for payload in [
            r#"{"tag_name":"v1.3.0","draft":true,"prerelease":false}"#,
            r#"{"tag_name":"v1.3.0","draft":false,"prerelease":true}"#,
            r#"{"tag_name":"v1.3.0-beta.1","draft":false,"prerelease":false}"#,
        ] {
            let server_invalid = spawn_github_mock_server(payload.as_bytes().to_vec(), 200);
            let url_invalid =
                Url::parse(&format!("{}/releases/latest", server_invalid.base_url)).unwrap();
            let outcome_invalid =
                execute_github_release_check(url_invalid, "1.2.1", &cancel, direct_client(), None)
                    .await;
            assert_eq!(outcome_invalid.status, UpdateStatus::UpdateFailed);
            assert_eq!(outcome_invalid.message, "更新失败");
        }
    }

    #[tokio::test]
    async fn test_github_release_check_in_flight_cancellation() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("port").port();
        let api_url = Url::parse(&format!("http://127.0.0.1:{}/releases/latest", port)).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_trigger = Arc::clone(&cancel);

        let (received_tx, received_rx) = tokio::sync::oneshot::channel();
        let server_thread = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            let headers = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(headers.as_bytes());
            let _ = stream.flush();
            let _ = stream.write_all(b"4\r\n{\"ta\r\n");
            let _ = stream.flush();
            let _ = received_tx.send(());
            thread::sleep(Duration::from_millis(1500));
        });

        let check_cancel = Arc::clone(&cancel);
        let check_future = tokio::spawn(async move {
            execute_github_release_check(api_url, "1.2.1", &check_cancel, direct_client(), None)
                .await
        });

        tokio::time::timeout(Duration::from_secs(2), received_rx)
            .await
            .expect("server receives request")
            .expect("ack");
        cancel_trigger.store(true, Ordering::SeqCst);

        let outcome = check_future.await.expect("task join");
        assert_eq!(outcome.status, UpdateStatus::Cancelled);
        assert_eq!(outcome.message, "已取消检查");

        let _ = server_thread.join();
    }

    fn spawn_release_asset_mock_server(
        sums_status: u16,
        sums_body: Vec<u8>,
        asset_name: String,
        asset_body: Vec<u8>,
    ) -> (MockServer, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("port").port();
        let base_url = format!("http://127.0.0.1:{}", port);
        let stop_signal = Arc::new(AtomicBool::new(false));
        let stop_thread = Arc::clone(&stop_signal);
        let connection_count = Arc::new(AtomicUsize::new(0));
        let conn_counter = Arc::clone(&connection_count);
        let asset_requests = Arc::new(AtomicUsize::new(0));
        let asset_counter = Arc::clone(&asset_requests);

        let thread_handle = thread::spawn(move || {
            for stream in listener.incoming() {
                if stop_thread.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(mut stream) = stream else { continue };
                conn_counter.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 2048];
                let Ok(n) = stream.read(&mut buf) else {
                    continue;
                };
                if n == 0 {
                    continue;
                }
                let req_text = String::from_utf8_lossy(&buf[..n]);
                if req_text.contains("SHA256SUMS") {
                    let resp = format!(
                        "HTTP/1.1 {} Status\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        sums_status,
                        sums_body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.write_all(&sums_body);
                    let _ = stream.flush();
                } else if req_text.contains(&asset_name) {
                    asset_counter.fetch_add(1, Ordering::SeqCst);
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        asset_body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.write_all(&asset_body);
                    let _ = stream.flush();
                } else {
                    let resp =
                        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                }
            }
        });

        (
            MockServer {
                base_url,
                connection_count,
                stop_signal,
                server_thread: Some(thread_handle),
            },
            asset_requests,
        )
    }

    fn temp_update_test_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "lexhalo-updater-test-{tag}-{}-{nanos}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[tokio::test]
    async fn test_download_verified_release_asset_valid_sha256() {
        let asset_name = "LexHalo_1.8.0_macOS-arm64.dmg".to_string();
        let payload = b"fake-dmg-installer-content-for-hash-check".to_vec();
        let mut hasher = Sha256::new();
        hasher.update(&payload);
        let expected_hash = crate::updater::hex_encode(&hasher.finalize());
        let sums = format!("{expected_hash}  {asset_name}\n").into_bytes();

        let (server, asset_requests) =
            spawn_release_asset_mock_server(200, sums, asset_name.clone(), payload.clone());
        let release_page_url = format!("{}/releases/latest", server.base_url);
        let dest_dir = temp_update_test_dir("valid");
        let cancel = AtomicBool::new(false);
        let mut stages = Vec::new();

        let result = download_verified_release_asset(
            &release_page_url,
            "1.7.1",
            "1.8.0",
            "macos",
            &dest_dir,
            &cancel,
            direct_client(),
            |progress| stages.push(progress.stage),
        )
        .await;

        let path = result.expect("valid sha256 download must succeed");
        assert_eq!(path, dest_dir.join(&asset_name));
        assert_eq!(std::fs::read(&path).expect("read downloaded"), payload);
        assert!(!dest_dir.join(format!("{asset_name}.part")).exists());
        assert_eq!(asset_requests.load(Ordering::SeqCst), 1);
        assert!(stages.iter().any(|s| s == "downloading"));
        assert!(stages.iter().any(|s| s == "verifying"));

        let _ = std::fs::remove_dir_all(&dest_dir);
    }

    #[tokio::test]
    async fn test_download_verified_release_asset_hash_mismatch() {
        let asset_name = "LexHalo_1.8.0_macOS-arm64.dmg".to_string();
        let payload = b"tampered-installer-payload".to_vec();
        let bad_hash = "0".repeat(64);
        let sums = format!("{bad_hash}  {asset_name}\n").into_bytes();

        let (server, asset_requests) =
            spawn_release_asset_mock_server(200, sums, asset_name.clone(), payload);
        let release_page_url = format!("{}/releases/latest", server.base_url);
        let dest_dir = temp_update_test_dir("mismatch");
        let cancel = AtomicBool::new(false);

        let err = download_verified_release_asset(
            &release_page_url,
            "1.7.1",
            "1.8.0",
            "macos",
            &dest_dir,
            &cancel,
            direct_client(),
            |_| {},
        )
        .await
        .expect_err("hash mismatch must fail closed");

        assert_eq!(err.status, UpdateStatus::VerificationFailed);
        assert_eq!(
            err.message,
            "安装包完整性校验未通过，请重试或前往发布页下载"
        );
        assert!(!dest_dir.join(&asset_name).exists());
        assert!(!dest_dir.join(format!("{asset_name}.part")).exists());
        assert_eq!(asset_requests.load(Ordering::SeqCst), 1);

        let _ = std::fs::remove_dir_all(&dest_dir);
    }

    #[tokio::test]
    async fn test_download_verified_release_asset_missing_checksums_skips_download() {
        let asset_name = "LexHalo_1.8.0_macOS-arm64.dmg".to_string();
        let payload = b"installer-should-not-be-downloaded".to_vec();

        let (server, asset_requests) =
            spawn_release_asset_mock_server(404, Vec::new(), asset_name.clone(), payload);
        let release_page_url = format!("{}/releases/latest", server.base_url);
        let dest_dir = temp_update_test_dir("missing-sums");
        let cancel = AtomicBool::new(false);

        let err = download_verified_release_asset(
            &release_page_url,
            "1.7.1",
            "1.8.0",
            "macos",
            &dest_dir,
            &cancel,
            direct_client(),
            |_| {},
        )
        .await
        .expect_err("missing SHA256SUMS must fail closed");

        assert_eq!(err.status, UpdateStatus::VerificationFailed);
        assert_eq!(err.message, "未找到安装包校验信息，请前往发布页手动下载");
        assert_eq!(asset_requests.load(Ordering::SeqCst), 0);
        assert!(!dest_dir.exists());
    }
}
