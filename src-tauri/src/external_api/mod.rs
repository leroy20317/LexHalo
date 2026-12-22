pub mod mcp;
mod server;

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, State};

pub const EXTERNAL_API_PORT: u16 = 60830;
pub const EXTERNAL_API_BIND: &str = "127.0.0.1";

pub const MAX_LEDGER_ENTRIES: usize = 1000;

static TASK_COUNTER: AtomicU64 = AtomicU64::new(1);

pub fn next_task_id() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let nanos = now.as_nanos();
    let seq = TASK_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("ext-{nanos}-{seq}")
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TaskInstanceRecord {
    pub instance_id: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub task_id: String,
    pub session_id: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default)]
    pub instances: Vec<TaskInstanceRecord>,
}

#[derive(Clone, Debug)]
struct LedgerEntry {
    record: TaskRecord,
    expected_instances_known: bool,
}

static TASK_LEDGER: OnceLock<Mutex<HashMap<String, LedgerEntry>>> = OnceLock::new();

fn task_ledger() -> &'static Mutex<HashMap<String, LedgerEntry>> {
    TASK_LEDGER.get_or_init(|| Mutex::new(HashMap::new()))
}

fn is_terminal_status(status: &str) -> bool {
    matches!(status, "success" | "error")
}

fn recompute_task_entry(entry: &mut LedgerEntry) {
    let record = &mut entry.record;
    if record.error.as_deref() == Some("已取消") {
        return;
    }

    if record.instances.is_empty() {
        return;
    }

    if !entry.expected_instances_known {
        let any_started = record.instances.iter().any(|i| i.status != "accepted");
        if any_started || record.status == "running" {
            record.status = "running".to_string();
        } else {
            record.status = "accepted".to_string();
        }
        record.text = None;
        record.error = None;
        return;
    }

    let all_terminal = record
        .instances
        .iter()
        .all(|i| is_terminal_status(&i.status));

    if all_terminal {
        let all_success = record.instances.iter().all(|i| i.status == "success");
        if all_success {
            record.status = "success".to_string();
            let texts: Vec<&str> = record
                .instances
                .iter()
                .filter_map(|i| i.text.as_deref().filter(|t| !t.is_empty()))
                .collect();
            record.text = if texts.is_empty() {
                None
            } else {
                Some(texts.join("\n\n"))
            };
            record.error = None;
        } else {
            record.status = "error".to_string();
            record.text = None;
            let mut errors: Vec<&str> = Vec::new();
            for inst in &record.instances {
                if let Some(e) = inst.error.as_deref() {
                    if !e.is_empty() && !errors.contains(&e) {
                        errors.push(e);
                    }
                }
            }
            record.error = if errors.is_empty() {
                Some("任务执行失败".to_string())
            } else {
                Some(errors.join("; "))
            };
        }
    } else {
        let any_running = record.instances.iter().any(|i| i.status == "running");
        let any_started = record.instances.iter().any(|i| i.status != "accepted");
        if any_running || any_started || record.status == "running" {
            record.status = "running".to_string();
        } else {
            record.status = "accepted".to_string();
        }
        record.text = None;
        record.error = None;
    }
}

pub fn record_task_placeholder(session_id: &str) {
    if let Ok(mut ledger) = task_ledger().lock() {
        if ledger.len() >= MAX_LEDGER_ENTRIES && !ledger.contains_key(session_id) {
            if let Some(oldest_key) = ledger.keys().next().cloned() {
                ledger.remove(&oldest_key);
            }
        }
        ledger
            .entry(session_id.to_string())
            .or_insert_with(|| LedgerEntry {
                record: TaskRecord {
                    task_id: session_id.to_string(),
                    session_id: session_id.to_string(),
                    status: "accepted".to_string(),
                    text: None,
                    error: None,
                    instances: Vec::new(),
                },
                expected_instances_known: false,
            });
    }
}

pub fn record_task_accepted<S: AsRef<str>>(session_id: &str, instance_ids: &[S]) {
    if instance_ids.is_empty() {
        record_task_placeholder(session_id);
        return;
    }

    if let Ok(mut ledger) = task_ledger().lock() {
        if ledger.len() >= MAX_LEDGER_ENTRIES && !ledger.contains_key(session_id) {
            if let Some(oldest_key) = ledger.keys().next().cloned() {
                ledger.remove(&oldest_key);
            }
        }

        let entry = ledger
            .entry(session_id.to_string())
            .or_insert_with(|| LedgerEntry {
                record: TaskRecord {
                    task_id: session_id.to_string(),
                    session_id: session_id.to_string(),
                    status: "accepted".to_string(),
                    text: None,
                    error: None,
                    instances: Vec::new(),
                },
                expected_instances_known: false,
            });

        entry.expected_instances_known = true;
        let is_cancelled = entry.record.error.as_deref() == Some("已取消");

        let mut existing: HashMap<String, TaskInstanceRecord> = entry
            .record
            .instances
            .drain(..)
            .map(|inst| (inst.instance_id.clone(), inst))
            .collect();

        let mut merged = Vec::with_capacity(instance_ids.len() + existing.len());
        let mut seen = HashSet::new();

        for id in instance_ids {
            let id_str = id.as_ref();
            if !seen.insert(id_str.to_string()) {
                continue;
            }
            if let Some(inst) = existing.remove(id_str) {
                merged.push(inst);
            } else {
                merged.push(TaskInstanceRecord {
                    instance_id: id_str.to_string(),
                    status: if is_cancelled {
                        "error".to_string()
                    } else {
                        "accepted".to_string()
                    },
                    text: None,
                    error: if is_cancelled {
                        Some("已取消".to_string())
                    } else {
                        None
                    },
                });
            }
        }

        for (_, inst) in existing {
            merged.push(inst);
        }

        entry.record.instances = merged;
        recompute_task_entry(entry);
    }
}

pub fn record_task_progress(
    session_id: &str,
    instance_id: &str,
    status: &str,
    text: Option<&str>,
    error: Option<&str>,
) {
    if let Ok(mut ledger) = task_ledger().lock() {
        if ledger.len() >= MAX_LEDGER_ENTRIES && !ledger.contains_key(session_id) {
            if let Some(oldest_key) = ledger.keys().next().cloned() {
                ledger.remove(&oldest_key);
            }
        }

        let entry = ledger
            .entry(session_id.to_string())
            .or_insert_with(|| LedgerEntry {
                record: TaskRecord {
                    task_id: session_id.to_string(),
                    session_id: session_id.to_string(),
                    status: "accepted".to_string(),
                    text: None,
                    error: None,
                    instances: Vec::new(),
                },
                expected_instances_known: false,
            });

        if entry.record.error.as_deref() == Some("已取消") {
            return;
        }

        if let Some(pos) = entry
            .record
            .instances
            .iter()
            .position(|item| item.instance_id == instance_id)
        {
            let inst = &mut entry.record.instances[pos];
            if is_terminal_status(&inst.status) && !is_terminal_status(status) {
                return;
            }
            inst.status = status.to_string();
            if let Some(t) = text {
                inst.text = Some(t.to_string());
            }
            if let Some(e) = error {
                inst.error = Some(e.to_string());
            }
        } else {
            entry.record.instances.push(TaskInstanceRecord {
                instance_id: instance_id.to_string(),
                status: status.to_string(),
                text: text.map(str::to_string),
                error: error.map(str::to_string),
            });
        }

        recompute_task_entry(entry);
    }
}

pub fn record_task_cancelled(session_id: &str) {
    if let Ok(mut ledger) = task_ledger().lock() {
        if let Some(entry) = ledger.get_mut(session_id) {
            let record = &mut entry.record;
            if record.status != "success" {
                record.status = "error".to_string();
                record.error = Some("已取消".to_string());
                record.text = None;
                for inst in &mut record.instances {
                    if inst.status != "success" {
                        inst.status = "error".to_string();
                        if inst.error.is_none() {
                            inst.error = Some("已取消".to_string());
                        }
                    }
                }
            }
        }
    }
}

pub fn remove_task(session_id: &str) {
    if let Ok(mut ledger) = task_ledger().lock() {
        ledger.remove(session_id);
    }
}

pub fn get_task(session_id: &str) -> Option<TaskRecord> {
    task_ledger()
        .lock()
        .ok()
        .and_then(|l| l.get(session_id).map(|e| e.record.clone()))
}

#[cfg(test)]
pub fn clear_task_ledger_for_test() {
    if let Ok(mut ledger) = task_ledger().lock() {
        ledger.clear();
    }
}

#[cfg(test)]
pub(crate) static TEST_LEDGER_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone)]
pub struct ExternalApiState {
    inner: Arc<Mutex<Inner>>,
    token_live: Arc<std::sync::RwLock<String>>,
    script_api_enabled: Arc<AtomicBool>,
    mcp_enabled: Arc<AtomicBool>,
    mcp_runtime: Arc<mcp::McpRuntime>,
    lifecycle_lock: Arc<tokio::sync::Mutex<()>>,
}

struct ActiveServer {
    shutdown_tx: tokio::sync::oneshot::Sender<()>,
    stopped_rx: tokio::sync::oneshot::Receiver<()>,
}

struct Inner {
    enabled: bool,
    browser_enabled: bool,
    mcp_enabled: bool,
    port: u16,
    token: String,
    server: Option<ActiveServer>,
    restore_attempted: bool,
}

impl Default for ExternalApiState {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                enabled: false,
                browser_enabled: false,
                mcp_enabled: false,
                port: EXTERNAL_API_PORT,
                token: String::new(),
                server: None,
                restore_attempted: false,
            })),
            token_live: Arc::new(std::sync::RwLock::new(String::new())),
            script_api_enabled: Arc::new(AtomicBool::new(false)),
            mcp_enabled: Arc::new(AtomicBool::new(false)),
            mcp_runtime: Arc::new(mcp::McpRuntime::default()),
            lifecycle_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalApiStatus {
    pub enabled: bool,
    pub listening: bool,
    pub port: u16,
    pub bind: String,
    pub token: String,
}

impl ExternalApiState {
    pub fn hydrate_token(&self, app: &AppHandle) -> Result<(), String> {
        let settings = crate::desktop_store::load_settings_hydrated(app)?;
        self.hydrate_token_with(|| {
            settings
                .external_api
                .get("token")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
        });
        Ok(())
    }

    fn hydrate_token_with<F>(&self, load_fn: F)
    where
        F: FnOnce() -> Option<String>,
    {
        {
            let Ok(inner) = self.inner.lock() else {
                return;
            };
            if !inner.token.is_empty() {
                return;
            }
        }
        if let Some(token) = load_fn() {
            if let Ok(mut inner) = self.inner.lock() {
                // Loading the credential can overlap token generation or
                // rotation. The newly committed in-memory value wins.
                if inner.token.is_empty() {
                    inner.token = token.clone();
                    if let Ok(mut live) = self.token_live.write() {
                        *live = token;
                    }
                }
            }
        }
    }

    pub fn snapshot(&self) -> ExternalApiStatus {
        let inner = self.inner.lock().expect("external api state");
        ExternalApiStatus {
            enabled: inner.enabled,
            listening: inner.enabled && inner.server.is_some(),
            port: inner.port,
            bind: EXTERNAL_API_BIND.to_owned(),
            token: inner.token.clone(),
        }
    }

    pub fn browser_snapshot(&self) -> (bool, bool, u16) {
        let inner = self.inner.lock().expect("external api state");
        (
            inner.browser_enabled,
            inner.browser_enabled && inner.server.is_some(),
            inner.port,
        )
    }

    pub fn mcp_snapshot(&self) -> mcp::McpStatus {
        let inner = self.inner.lock().expect("external api state");
        let (total_calls, rejected_calls, last_call_at) = self.mcp_runtime.stats();
        mcp::McpStatus {
            enabled: inner.mcp_enabled,
            listening: inner.mcp_enabled && inner.server.is_some(),
            port: inner.port,
            bind: EXTERNAL_API_BIND.to_owned(),
            endpoint: format!("http://{}:{}/mcp", EXTERNAL_API_BIND, inner.port),
            token: inner.token.clone(),
            rate_limit_per_minute: self.mcp_runtime.rate_limit(),
            total_calls,
            rejected_calls,
            last_call_at,
        }
    }

    fn set_live_token(&self, token: &str) {
        if let Ok(mut live) = self.token_live.write() {
            *live = token.to_string();
        }
    }

    fn ensure_token_with<F>(&self, store_fn: F) -> Result<String, String>
    where
        F: FnOnce(&str) -> Result<(), String>,
    {
        {
            let inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
            if !inner.token.is_empty() {
                return Ok(inner.token.clone());
            }
        }
        let token = random_token()?;
        store_fn(&token)?;
        let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
        inner.token = token.clone();
        self.set_live_token(&token);
        Ok(token)
    }

    async fn stop_listener_internal(&self) -> Result<(), String> {
        let server = {
            let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
            inner.server.take()
        };
        if let Some(server) = server {
            let _ = server.shutdown_tx.send(());
            let _ = server.stopped_rx.await;
        }
        Ok(())
    }

    async fn start_listener_internal(
        &self,
        app: Option<AppHandle>,
        token: String,
    ) -> Result<(), String> {
        self.stop_listener_internal().await?;

        let port = {
            let inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
            inner.port
        };

        let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel();
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let (stopped_tx, stopped_rx) = tokio::sync::oneshot::channel();

        if !token.is_empty() {
            self.set_live_token(&token);
        }
        let token_live = self.token_live.clone();
        let script_enabled = self.script_api_enabled.clone();
        let mcp_enabled = self.mcp_enabled.clone();
        let mcp_runtime = self.mcp_runtime.clone();
        tauri::async_runtime::spawn(async move {
            let _ = server::listen(
                app,
                port,
                token_live,
                script_enabled,
                mcp_enabled,
                mcp_runtime,
                shutdown_rx,
                ready_tx,
                stopped_tx,
            )
            .await;
        });

        match ready_rx.await {
            Ok(Ok(bound_port)) => {
                let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
                inner.port = bound_port;
                if !token.is_empty() {
                    inner.token = token;
                }
                inner.server = Some(ActiveServer {
                    shutdown_tx,
                    stopped_rx,
                });
                Ok(())
            }
            Ok(Err(err)) => {
                self.stop_listener_internal().await?;
                Err(err)
            }
            Err(_) => {
                self.stop_listener_internal().await?;
                Err("本机接口启动失败：任务已退出".into())
            }
        }
    }

    #[cfg(test)]
    async fn stop_internal(&self) -> Result<(), String> {
        {
            let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
            inner.enabled = false;
            inner.browser_enabled = false;
            inner.mcp_enabled = false;
        }
        self.script_api_enabled.store(false, Ordering::Release);
        self.mcp_enabled.store(false, Ordering::Release);
        self.stop_listener_internal().await
    }

    async fn start_internal(&self, app: Option<AppHandle>, token: String) -> Result<(), String> {
        self.script_api_enabled.store(true, Ordering::Release);
        match self.start_listener_internal(app, token).await {
            Ok(()) => {
                let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
                inner.enabled = true;
                Ok(())
            }
            Err(error) => {
                let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
                inner.enabled = false;
                self.script_api_enabled.store(false, Ordering::Release);
                Err(error)
            }
        }
    }

    #[cfg(test)]
    async fn restart_internal(&self, app: Option<AppHandle>, token: String) -> Result<(), String> {
        self.start_internal(app, token).await
    }

    async fn set_enabled_with<F>(
        &self,
        app: Option<AppHandle>,
        enabled: bool,
        store_fn: F,
    ) -> Result<ExternalApiStatus, String>
    where
        F: FnOnce(&str) -> Result<(), String>,
    {
        let _guard = self.lifecycle_lock.lock().await;
        if enabled {
            let token = self.ensure_token_with(store_fn)?;
            let already_listening = {
                let inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
                inner.server.is_some()
            };
            if already_listening {
                self.set_live_token(&token);
                self.script_api_enabled.store(true, Ordering::Release);
                let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
                inner.enabled = true;
            } else {
                self.start_internal(app, token).await?;
            }
        } else {
            let should_stop = {
                let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
                inner.enabled = false;
                !inner.browser_enabled && !inner.mcp_enabled
            };
            self.script_api_enabled.store(false, Ordering::Release);
            if should_stop {
                self.stop_listener_internal().await?;
            }
        }
        Ok(self.snapshot())
    }

    pub async fn set_browser_enabled(
        &self,
        app: Option<AppHandle>,
        enabled: bool,
    ) -> Result<(bool, bool, u16), String> {
        let _guard = self.lifecycle_lock.lock().await;
        if enabled {
            let (already_listening, token) = {
                let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
                inner.browser_enabled = true;
                (inner.server.is_some(), inner.token.clone())
            };
            if !already_listening {
                if let Err(error) = self.start_listener_internal(app, token).await {
                    let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
                    inner.browser_enabled = false;
                    return Err(error);
                }
            }
        } else {
            let should_stop = {
                let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
                inner.browser_enabled = false;
                !inner.enabled && !inner.mcp_enabled
            };
            if should_stop {
                self.stop_listener_internal().await?;
            }
        }
        Ok(self.browser_snapshot())
    }

    async fn set_mcp_with<F>(
        &self,
        app: Option<AppHandle>,
        enabled: bool,
        rate_limit_per_minute: Option<u32>,
        store_fn: F,
    ) -> Result<mcp::McpStatus, String>
    where
        F: FnOnce(Option<&str>, bool, u32) -> Result<(), String>,
    {
        let _guard = self.lifecycle_lock.lock().await;
        let effective_limit = rate_limit_per_minute
            .map(mcp::clamp_rate_limit)
            .unwrap_or_else(|| self.mcp_runtime.rate_limit());

        if enabled {
            let (existing_token, already_listening) = {
                let inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
                (inner.token.clone(), inner.server.is_some())
            };
            let (token, generated) = if existing_token.is_empty() {
                (random_token()?, true)
            } else {
                (existing_token, false)
            };

            let mut started_here = false;
            if !already_listening {
                self.start_listener_internal(app, token.clone()).await?;
                started_here = true;
            }

            if let Err(err) = store_fn(
                if generated {
                    Some(token.as_str())
                } else {
                    None
                },
                true,
                effective_limit,
            ) {
                if started_here {
                    let _ = self.stop_listener_internal().await;
                }
                if generated {
                    let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
                    inner.token.clear();
                    self.set_live_token("");
                }
                return Err(err);
            }

            self.mcp_runtime.set_rate_limit(effective_limit);
            self.set_live_token(&token);
            let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
            inner.token = token;
            inner.mcp_enabled = true;
            self.mcp_enabled.store(true, Ordering::Release);
        } else {
            store_fn(None, false, effective_limit)?;
            self.mcp_runtime.set_rate_limit(effective_limit);
            let should_stop = {
                let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
                inner.mcp_enabled = false;
                self.mcp_enabled.store(false, Ordering::Release);
                !inner.enabled && !inner.browser_enabled
            };
            if should_stop {
                self.stop_listener_internal().await?;
            }
        }
        Ok(self.mcp_snapshot())
    }

    async fn rotate_internal<F>(
        &self,
        _app: Option<AppHandle>,
        store_fn: F,
    ) -> Result<ExternalApiStatus, String>
    where
        F: FnOnce(&str) -> Result<(), String>,
    {
        let _guard = self.lifecycle_lock.lock().await;
        let token = random_token()?;
        store_fn(&token)?;
        {
            let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
            inner.token = token.clone();
            self.set_live_token(&token);
        }
        Ok(self.snapshot())
    }
}

#[cfg(test)]
impl ExternalApiState {
    pub fn with_port_for_test(port: u16) -> Self {
        let state = Self::default();
        state.inner.lock().expect("external api state").port = port;
        state
    }

    pub async fn start(&self, app: Option<AppHandle>, token: String) -> Result<(), String> {
        let _guard = self.lifecycle_lock.lock().await;
        self.start_internal(app, token).await
    }

    pub async fn stop(&self) -> Result<(), String> {
        let _guard = self.lifecycle_lock.lock().await;
        self.stop_internal().await
    }

    pub async fn restart_with_token_for_test(
        &self,
        app: Option<AppHandle>,
        token: String,
    ) -> Result<(), String> {
        let _guard = self.lifecycle_lock.lock().await;
        self.restart_internal(app, token).await
    }

    pub async fn set_enabled_for_test<F>(
        &self,
        app: Option<AppHandle>,
        enabled: bool,
        store_fn: F,
    ) -> Result<ExternalApiStatus, String>
    where
        F: FnOnce(&str) -> Result<(), String>,
    {
        self.set_enabled_with(app, enabled, store_fn).await
    }

    pub async fn rotate_with_for_test<F>(
        &self,
        app: Option<AppHandle>,
        store_fn: F,
    ) -> Result<ExternalApiStatus, String>
    where
        F: FnOnce(&str) -> Result<(), String>,
    {
        self.rotate_internal(app, store_fn).await
    }

    pub fn ensure_token_for_test<F>(&self, store_fn: F) -> Result<String, String>
    where
        F: FnOnce(&str) -> Result<(), String>,
    {
        self.ensure_token_with(store_fn)
    }
}

fn persist_external_api_token(app: &AppHandle, token: &str) -> Result<(), String> {
    let mut settings = crate::desktop_store::load_settings_hydrated(app)?;
    let mut obj = match settings.external_api {
        serde_json::Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    obj.insert(
        "token".to_string(),
        serde_json::Value::String(token.to_string()),
    );
    settings.external_api = serde_json::Value::Object(obj);
    crate::desktop_store::save_desktop_settings_inner(app, settings, None)?;
    Ok(())
}

fn persist_mcp_settings(
    app: &AppHandle,
    new_token: Option<&str>,
    mcp_enabled: bool,
    rate_limit_per_minute: u32,
) -> Result<(), String> {
    let mut settings = crate::desktop_store::load_settings_hydrated(app)?;
    let mut obj = match settings.external_api {
        serde_json::Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    if let Some(token) = new_token {
        obj.insert(
            "token".to_string(),
            serde_json::Value::String(token.to_string()),
        );
    }
    obj.insert(
        "mcpEnabled".to_string(),
        serde_json::Value::Bool(mcp_enabled),
    );
    obj.insert(
        "mcpRateLimitPerMinute".to_string(),
        serde_json::Value::Number(serde_json::Number::from(mcp::clamp_rate_limit(
            rate_limit_per_minute,
        ))),
    );
    settings.external_api = serde_json::Value::Object(obj);
    crate::desktop_store::save_desktop_settings_inner(app, settings, None)?;
    Ok(())
}

impl ExternalApiState {
    pub async fn ensure_restored(&self, app: &AppHandle) -> Result<(), String> {
        let _guard = self.lifecycle_lock.lock().await;
        {
            let inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
            if inner.restore_attempted {
                return Ok(());
            }
        }
        let settings = crate::desktop_store::load_settings_hydrated(app)?;
        let should_start_browser =
            crate::browser::connections::is_browser_connection_enabled(&settings.external_api);
        let should_start_mcp = mcp::read_mcp_enabled(&settings.external_api);
        let rate_limit = mcp::read_mcp_rate_limit(&settings.external_api);
        self.mcp_runtime.set_rate_limit(rate_limit);
        self.hydrate_token(app)?;

        let mut token = {
            let inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
            inner.token.clone()
        };
        if should_start_mcp && token.is_empty() {
            let generated = random_token()?;
            persist_external_api_token(app, &generated)?;
            token = generated;
        }
        if !token.is_empty() {
            self.set_live_token(&token);
        }

        let already_listening = {
            let mut inner = self.inner.lock().map_err(|_| "本机接口状态不可用")?;
            inner.restore_attempted = true;
            inner.browser_enabled = should_start_browser;
            inner.mcp_enabled = should_start_mcp;
            if !token.is_empty() && inner.token.is_empty() {
                inner.token = token.clone();
            }
            self.mcp_enabled.store(should_start_mcp, Ordering::Release);
            inner.server.is_some()
        };
        if (should_start_browser || should_start_mcp) && !already_listening {
            self.start_listener_internal(Some(app.clone()), token)
                .await?;
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn get_mcp_status(
    app: AppHandle,
    state: State<'_, ExternalApiState>,
) -> Result<mcp::McpStatus, String> {
    state.ensure_restored(&app).await?;
    Ok(state.mcp_snapshot())
}

#[tauri::command]
pub async fn set_mcp_config(
    app: AppHandle,
    state: State<'_, ExternalApiState>,
    enabled: bool,
    rate_limit_per_minute: Option<u32>,
) -> Result<mcp::McpStatus, String> {
    state.ensure_restored(&app).await?;
    if enabled {
        state.hydrate_token(&app)?;
    }
    state
        .set_mcp_with(
            Some(app.clone()),
            enabled,
            rate_limit_per_minute,
            |new_token, mcp_enabled, limit| {
                persist_mcp_settings(&app, new_token, mcp_enabled, limit)
            },
        )
        .await
}

#[tauri::command]
pub async fn get_external_api_status(
    app: AppHandle,
    state: State<'_, ExternalApiState>,
) -> Result<ExternalApiStatus, String> {
    state.ensure_restored(&app).await?;
    Ok(state.snapshot())
}

#[tauri::command]
pub async fn set_external_api(
    app: AppHandle,
    state: State<'_, ExternalApiState>,
    enabled: bool,
) -> Result<ExternalApiStatus, String> {
    state.ensure_restored(&app).await?;
    if enabled {
        state.hydrate_token(&app)?;
    }
    state
        .set_enabled_with(Some(app.clone()), enabled, |token| {
            persist_external_api_token(&app, token)
        })
        .await
}

#[tauri::command]
pub async fn rotate_external_api_token(
    app: AppHandle,
    state: State<'_, ExternalApiState>,
) -> Result<ExternalApiStatus, String> {
    state.ensure_restored(&app).await?;
    state
        .rotate_internal(Some(app.clone()), |token| {
            persist_external_api_token(&app, token)
        })
        .await
}

pub fn random_token() -> Result<String, String> {
    let mut buf = [0u8; 32];
    getrandom::fill(&mut buf).map_err(|error| format!("无法生成令牌：{error}"))?;
    Ok(buf.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    async fn send_raw_http(
        port: u16,
        req: &str,
    ) -> Result<(u16, HashMap<String, String>, String), String> {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            let mut stream = TcpStream::connect((EXTERNAL_API_BIND, port))
                .await
                .map_err(|e| format!("无法连接本机接口：{e}"))?;

            stream
                .write_all(req.as_bytes())
                .await
                .map_err(|e| format!("写入请求失败：{e}"))?;

            let mut response_buf = Vec::new();
            let mut temp = [0u8; 1024];
            loop {
                let n = stream
                    .read(&mut temp)
                    .await
                    .map_err(|e| format!("读取响应失败：{e}"))?;
                if n == 0 {
                    break;
                }
                response_buf.extend_from_slice(&temp[..n]);
            }

            let response_str = String::from_utf8_lossy(&response_buf).into_owned();
            let (head, body) = response_str
                .split_once("\r\n\r\n")
                .unwrap_or((&response_str, ""));

            let mut lines = head.lines();
            let status_line = lines.next().unwrap_or("");
            let status_code: u16 = status_line
                .split_whitespace()
                .nth(1)
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);

            let mut headers = HashMap::new();
            for line in lines {
                if let Some((k, v)) = line.split_once(':') {
                    headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
                }
            }

            Ok((status_code, headers, body.to_owned()))
        })
        .await
        .map_err(|_| "HTTP 请求超时（超过 5 秒）".to_string())?
    }

    #[test]
    fn test_initial_state_not_listening() {
        let state = ExternalApiState::default();
        let snapshot = state.snapshot();
        assert!(!snapshot.enabled);
        assert!(!snapshot.listening);
        assert_eq!(snapshot.port, EXTERNAL_API_PORT);
        assert_eq!(snapshot.bind, "127.0.0.1");
        assert_eq!(snapshot.token, "");
    }

    #[test]
    fn test_stale_hydration_cannot_overwrite_committed_token() {
        let state = ExternalApiState::default();
        let committed = std::cell::RefCell::new(String::new());

        state.hydrate_token_with(|| {
            // A credential read started first, but another operation commits
            // a new token before that read returns its stale value.
            let token = state
                .ensure_token_with(|_| Ok(()))
                .expect("a new token must commit after successful storage");
            committed.replace(token);
            Some("stale-persisted-token".to_owned())
        });

        assert_eq!(state.snapshot().token, *committed.borrow());
        state.hydrate_token_with(|| panic!("a committed token must not be reloaded"));
        assert_eq!(state.snapshot().token, *committed.borrow());
    }

    #[test]
    fn test_random_token_format_and_uniqueness() {
        let mut tokens = HashSet::new();
        for _ in 0..20 {
            let token = random_token().expect("Token generation must succeed");
            assert_eq!(
                token.len(),
                64,
                "Token must be 32 bytes encoded as 64 hex chars"
            );
            assert!(
                token.chars().all(|c| c.is_ascii_hexdigit()),
                "Token must be valid hex: {token}"
            );
            assert!(tokens.insert(token), "Tokens must be unique");
        }
    }

    #[tokio::test]
    async fn test_ensure_token_failure_and_state_leak_prevention() {
        let state = ExternalApiState::with_port_for_test(0);

        // 1. 首次启用时凭据存储失败：返回错误，内存中不得泄漏保存 token，不得启动监听
        let err1 = state
            .set_enabled_for_test(
                None,
                true,
                |_| Err("凭据存储错误：模拟存储故障".to_string()),
            )
            .await;
        assert!(err1.is_err(), "凭据存储失败时启用必须失败");
        let snap1 = state.snapshot();
        assert_eq!(snap1.token, "", "凭据存储失败后 token 必须为空");
        assert!(!snap1.enabled, "凭据存储失败后 enabled 必须为 false");
        assert!(!snap1.listening, "凭据存储失败后 listening 必须为 false");

        // 2. 第二次启用时凭据存储依然失败：不得因上次调用在内存残留 token 而绕过存储
        let err2 = state
            .set_enabled_for_test(None, true, |_| {
                Err("凭据存储错误：模拟第二次存储故障".to_string())
            })
            .await;
        assert!(err2.is_err(), "第二次尝试启用仍必须触发存储且失败");
        let snap2 = state.snapshot();
        assert_eq!(snap2.token, "", "再次失败后 token 仍必须为空");
        assert!(!snap2.enabled, "再次失败后 enabled 仍为 false");
        assert!(!snap2.listening, "再次失败后 listening 仍为 false");

        // 3. 禁用操作不生成或保存 token
        let res_disable = state
            .set_enabled_for_test(None, false, |_| panic!("禁用时不应触发凭据保存"))
            .await;
        assert!(res_disable.is_ok(), "禁用操作必须成功");
        let snap_disabled = state.snapshot();
        assert_eq!(snap_disabled.token, "");
        assert!(!snap_disabled.enabled);
        assert!(!snap_disabled.listening);

        // 4. 凭据存储成功：成功提交 token 并启动服务
        let mut committed_token = String::new();
        let res_enable = state
            .set_enabled_for_test(None, true, |tok| {
                committed_token = tok.to_string();
                Ok(())
            })
            .await;
        assert!(res_enable.is_ok(), "凭据存储成功后启用必须成功");
        let snap_ok = state.snapshot();
        assert_eq!(snap_ok.token, committed_token);
        assert_eq!(committed_token.len(), 64);
        assert!(snap_ok.enabled);
        assert!(snap_ok.listening);

        // 5. 成功后再次调用 ensure_token 必须复用已有 token，不重新生成或写入凭据
        let reused_token = state
            .ensure_token_for_test(|_| panic!("已有 token 时不应重新触发存储"))
            .expect("复用已有 token 必须成功");
        assert_eq!(reused_token, committed_token);

        // 6. 轮换时保存失败不影响已运行状态（不破坏已运行服务的 token 与监听）
        let rotate_err = state
            .rotate_with_for_test(None, |_| Err("轮换时凭据保存失败".to_string()))
            .await;
        assert!(rotate_err.is_err(), "轮换时凭据保存失败必须如实返回错误");
        let snap_after_rotate_err = state.snapshot();
        assert_eq!(
            snap_after_rotate_err.token, committed_token,
            "轮换失败后原有效 token 必须保留"
        );
        assert!(snap_after_rotate_err.enabled);
        assert!(snap_after_rotate_err.listening);
        let port = snap_after_rotate_err.port;
        assert_ne!(port, 0);

        // 验证原 token 服务仍正常工作
        let probe_req = format!(
            "GET /v1/tasks/ext-probe HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {committed_token}\r\n\r\n"
        );
        let (code, _, _) = send_raw_http(port, &probe_req)
            .await
            .expect("轮换失败后原有监听服务必须依然可响应");
        assert_eq!(code, 404);

        // 7. 清理关闭
        state.stop().await.expect("清理关闭必须成功");
        assert!(!state.snapshot().listening);
        assert!(!state.snapshot().enabled);
    }

    #[tokio::test]
    async fn test_real_tcp_lifecycle_and_auth_checks() {
        let state = ExternalApiState::with_port_for_test(0);
        let token = random_token().expect("token generation");

        state
            .start(None, token.clone())
            .await
            .expect("server must successfully bind ephemeral test port");

        let snap = state.snapshot();
        assert!(snap.enabled);
        assert!(snap.listening);
        let port = snap.port;
        assert_ne!(port, 0);

        // 1. 无 token 请求返回 401
        let req_no_token =
            format!("GET /v1/tasks/ext-missing HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n");
        let (code, _, body) = send_raw_http(port, &req_no_token)
            .await
            .expect("send no token request");
        assert_eq!(code, 401);
        assert!(body.contains("unauthorized"));

        // 2. 错误 token 返回 401
        let req_bad_token = format!(
            "GET /v1/tasks/ext-missing HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer wrong-token-123\r\n\r\n"
        );
        let (code, _, body) = send_raw_http(port, &req_bad_token)
            .await
            .expect("send bad token request");
        assert_eq!(code, 401);
        assert!(body.contains("unauthorized"));

        // 3. 外站 Origin 返回 403
        let req_evil_origin = format!(
            "GET /v1/tasks/ext-missing HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nOrigin: http://evil.com\r\n\r\n"
        );
        let (code, _, body) = send_raw_http(port, &req_evil_origin)
            .await
            .expect("send evil origin request");
        assert_eq!(code, 403);
        assert!(body.contains("forbidden"));

        // 4. 正确 token 访问不存在的任务返回 404
        let req_valid = format!(
            "GET /v1/tasks/ext-missing HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nOrigin: http://localhost:3000\r\n\r\n"
        );
        let (code, _, body) = send_raw_http(port, &req_valid)
            .await
            .expect("send valid request");
        assert_eq!(code, 404);
        assert!(body.contains("task not found"));

        // 5. 停止监听并验证状态
        state.stop().await.expect("stop must succeed");
        let snap_after = state.snapshot();
        assert!(!snap_after.enabled);
        assert!(!snap_after.listening);
    }

    #[tokio::test]
    async fn test_real_tcp_task_ledger_queries_and_terminal_states() {
        let _ledger_guard = TEST_LEDGER_LOCK.lock().await;
        clear_task_ledger_for_test();
        let state = ExternalApiState::with_port_for_test(0);
        let token = random_token().expect("token generation");

        // 登记测试任务
        let task_single = "ext-tcp-single-101";
        record_task_accepted(task_single, &["inst-1"]);
        record_task_progress(
            task_single,
            "inst-1",
            "success",
            Some("单一引擎翻译完成"),
            None,
        );

        let task_dual_success = "ext-tcp-dual-ok-102";
        record_task_accepted(task_dual_success, &["inst-a", "inst-b"]);
        record_task_progress(
            task_dual_success,
            "inst-a",
            "success",
            Some("第一部分"),
            None,
        );
        record_task_progress(
            task_dual_success,
            "inst-b",
            "success",
            Some("第二部分"),
            None,
        );

        let task_dual_error = "ext-tcp-dual-err-103";
        record_task_accepted(task_dual_error, &["inst-a", "inst-b"]);
        record_task_progress(
            task_dual_error,
            "inst-a",
            "success",
            Some("第一部分完成"),
            None,
        );
        record_task_progress(
            task_dual_error,
            "inst-b",
            "error",
            None,
            Some("远端提供商超时"),
        );

        state
            .start(None, token.clone())
            .await
            .expect("server must successfully bind");
        let port = state.snapshot().port;
        assert_ne!(port, 0);

        // 查询单实例成功
        let req1 = format!(
            "GET /v1/tasks/{task_single} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n\r\n"
        );
        let (code1, _, body1) = send_raw_http(port, &req1).await.expect("query single");
        assert_eq!(code1, 200);
        let v1: serde_json::Value = serde_json::from_str(&body1).expect("parse json");
        assert_eq!(v1["status"], "success");
        assert_eq!(v1["text"], "单一引擎翻译完成");

        // 查询多实例全部成功终态
        let req2 = format!(
            "GET /v1/tasks/{task_dual_success} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n\r\n"
        );
        let (code2, _, body2) = send_raw_http(port, &req2)
            .await
            .expect("query dual success");
        assert_eq!(code2, 200);
        let v2: serde_json::Value = serde_json::from_str(&body2).expect("parse json");
        assert_eq!(v2["status"], "success");
        assert_eq!(v2["text"], "第一部分\n\n第二部分");

        // 查询多实例部分失败终态
        let req3 = format!(
            "GET /v1/tasks/{task_dual_error} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n\r\n"
        );
        let (code3, _, body3) = send_raw_http(port, &req3).await.expect("query dual error");
        assert_eq!(code3, 200);
        let v3: serde_json::Value = serde_json::from_str(&body3).expect("parse json");
        assert_eq!(v3["status"], "error");
        assert_eq!(v3["error"], "远端提供商超时");

        state.stop().await.expect("stop server");
        clear_task_ledger_for_test();
    }

    #[tokio::test]
    async fn test_real_tcp_reject_wrong_methods_legacy_paths_and_payload_limit() {
        let state = ExternalApiState::with_port_for_test(0);
        let token = random_token().expect("token generation");

        state
            .start(None, token.clone())
            .await
            .expect("server must successfully bind");
        let port = state.snapshot().port;
        assert_ne!(port, 0);

        // 1. Unsupported legacy paths are rejected.
        let req_root = format!(
            "GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n\r\n"
        );
        let (code, _, _) = send_raw_http(port, &req_root).await.expect("get root");
        assert_eq!(code, 404);

        let req_legacy_get = format!(
            "GET /translate?text=hello HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n\r\n"
        );
        let (code, _, _) = send_raw_http(port, &req_legacy_get)
            .await
            .expect("legacy get");
        assert_eq!(code, 404);

        let req_legacy_post = format!(
            "POST /legacy/translate HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n\r\n"
        );
        let (code, _, _) = send_raw_http(port, &req_legacy_post)
            .await
            .expect("legacy post");
        assert_eq!(code, 404);

        // 2. 错误方法拒绝
        let req_put = format!(
            "PUT /v1/tasks/ext-1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n\r\n"
        );
        let (code, _, _) = send_raw_http(port, &req_put).await.expect("put method");
        assert_eq!(code, 404);

        let req_delete = format!(
            "DELETE /v1/translation HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n\r\n"
        );
        let (code, _, _) = send_raw_http(port, &req_delete)
            .await
            .expect("delete method");
        assert_eq!(code, 404);

        // 3. 超限 Content-Length 返回 413
        let req_too_large = format!(
            "POST /v1/translation HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n",
            server::MAX_BODY_BYTES + 1
        );
        let (code, _, body) = send_raw_http(port, &req_too_large)
            .await
            .expect("payload too large");
        assert_eq!(code, 413);
        assert!(body.contains("payload too large"));

        state.stop().await.expect("stop server");
    }

    #[tokio::test]
    async fn test_real_tcp_immediate_rebind_after_close() {
        let state = ExternalApiState::with_port_for_test(0);
        let token1 = random_token().expect("token 1");
        let token2 = random_token().expect("token 2");

        // 首次开启监听
        state.start(None, token1).await.expect("initial start");
        assert!(state.snapshot().listening);
        let port = state.snapshot().port;
        assert_ne!(port, 0);

        // 关闭监听
        state
            .stop()
            .await
            .expect("stop must cleanly release socket");
        assert!(!state.snapshot().listening);

        // 立即重新开启监听（不 sleep，直接 rebind）
        state
            .start(None, token2.clone())
            .await
            .expect("immediate rebind must succeed without socket collision");
        assert!(state.snapshot().listening);
        assert_eq!(state.snapshot().port, port);

        // 验证重新绑定后的服务可正常响应
        let req = format!(
            "GET /v1/tasks/ext-probe HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token2}\r\n\r\n"
        );
        let (code, _, _) = send_raw_http(port, &req).await.expect("probe request");
        assert_eq!(code, 404);

        state.stop().await.expect("cleanup stop");
    }

    #[tokio::test]
    async fn test_real_tcp_restart_invalidates_old_token_and_validates_new_token() {
        let state = ExternalApiState::with_port_for_test(0);
        let old_token = random_token().expect("old token");
        let new_token = random_token().expect("new token");

        state
            .start(None, old_token.clone())
            .await
            .expect("start with old token");
        let port = state.snapshot().port;
        assert_ne!(port, 0);

        // 旧 token 认证成功
        let req_old = format!(
            "GET /v1/tasks/ext-probe HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {old_token}\r\n\r\n"
        );
        let (code, _, _) = send_raw_http(port, &req_old)
            .await
            .expect("old token request");
        assert_eq!(code, 404, "old token is authorized");

        // 等价重启并轮换 token
        state
            .restart_with_token_for_test(None, new_token.clone())
            .await
            .expect("restart with new token");
        assert_eq!(state.snapshot().port, port);

        // 旧 token 立即失效 (401)
        let (code_old_after, _, body_old_after) = send_raw_http(port, &req_old)
            .await
            .expect("old token after rotate");
        assert_eq!(code_old_after, 401);
        assert!(body_old_after.contains("unauthorized"));

        // 新 token 生效 (404)
        let req_new = format!(
            "GET /v1/tasks/ext-probe HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {new_token}\r\n\r\n"
        );
        let (code_new, _, _) = send_raw_http(port, &req_new)
            .await
            .expect("new token request");
        assert_eq!(code_new, 404, "new token is authorized");

        state.stop().await.expect("cleanup stop");
    }

    #[tokio::test]
    async fn test_real_tcp_held_connection_aborted_on_rotation_and_stop() {
        let state = ExternalApiState::with_port_for_test(0);
        let old_token = random_token().expect("old token");
        let new_token = random_token().expect("new token");

        state
            .start(None, old_token.clone())
            .await
            .expect("start with old token");
        let port = state.snapshot().port;
        assert_ne!(port, 0);

        // 1. 建立 held 连接，仅发送部分请求头（不发送完整请求结束标记 \r\n\r\n）
        let mut held_stream = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            TcpStream::connect((EXTERNAL_API_BIND, port)),
        )
        .await
        .expect("held stream connect timeout")
        .expect("held stream connect");

        held_stream
            .write_all(
                format!("GET /v1/tasks/ext-probe HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n")
                    .as_bytes(),
            )
            .await
            .expect("write partial header");

        // 2. 发送一个完整探测请求，确认监听已受理队列并正常工作
        let probe_req = format!(
            "GET /v1/tasks/ext-probe HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {old_token}\r\n\r\n"
        );
        let (code, _, _) = send_raw_http(port, &probe_req)
            .await
            .expect("probe request before rotation");
        assert_eq!(code, 404);

        // 3. 执行轮换（等价重启更新 token）
        state
            .restart_with_token_for_test(None, new_token.clone())
            .await
            .expect("rotate token via restart");
        assert_eq!(state.snapshot().port, port);

        // 4. 轮换后保持的连接使用旧 token 提交请求：返回拒绝或关闭连接，不得访问授权路由。
        let write_old_auth = held_stream
            .write_all(format!("Authorization: Bearer {old_token}\r\n\r\n").as_bytes())
            .await;

        let mut held_resp_buf = Vec::new();
        if write_old_auth.is_ok() {
            let read_result = tokio::time::timeout(std::time::Duration::from_secs(2), async {
                let mut temp = [0u8; 512];
                loop {
                    let n = held_stream.read(&mut temp).await?;
                    if n == 0 {
                        break;
                    }
                    held_resp_buf.extend_from_slice(&temp[..n]);
                }
                Ok::<(), std::io::Error>(())
            })
            .await;
            match read_result {
                Ok(Ok(())) | Ok(Err(_)) => {} // EOF or a reset confirms the connection ended.
                Err(_) => panic!("轮换后 held 连接未关闭，读取挂起超时"),
            }
        }

        // 如果读取到了响应，断言绝不能是 200 或 404 等授权路由成功响应
        let resp_str = String::from_utf8_lossy(&held_resp_buf);
        assert!(
            !resp_str.contains("404 Not Found") && !resp_str.contains("200 OK"),
            "held 旧连接在轮换后绝不能继续用旧 token 拿到授权路由响应，实际收到: {resp_str}"
        );

        // 5. 新连接使用新 token 正常通过认证 (404)，新连接使用旧 token 返回 401
        let req_new = format!(
            "GET /v1/tasks/ext-probe HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {new_token}\r\n\r\n"
        );
        let (code_new, _, _) = send_raw_http(port, &req_new)
            .await
            .expect("new token request");
        assert_eq!(code_new, 404);

        let req_old_new_conn = format!(
            "GET /v1/tasks/ext-probe HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {old_token}\r\n\r\n"
        );
        let (code_old, _, body_old) = send_raw_http(port, &req_old_new_conn)
            .await
            .expect("old token on new connection");
        assert_eq!(code_old, 401);
        assert!(body_old.contains("unauthorized"));

        // 6. 测试 stop 后 held 连接必须关闭且端口可立即重绑
        let mut held_stream_stop = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            TcpStream::connect((EXTERNAL_API_BIND, port)),
        )
        .await
        .expect("held stream 2 connect timeout")
        .expect("held stream 2 connect");

        held_stream_stop
            .write_all(
                format!("GET /v1/tasks/ext-probe HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n")
                    .as_bytes(),
            )
            .await
            .expect("write partial header 2");

        // 发送探测确保已受理
        let (code_probe2, _, _) = send_raw_http(port, &req_new)
            .await
            .expect("probe 2 before stop");
        assert_eq!(code_probe2, 404);

        // 执行 stop
        state.stop().await.expect("stop state");

        // 验证 stop 后 held_stream_stop 连接已关闭（写失败或读到 EOF/错误）
        let write_after_stop = held_stream_stop
            .write_all(format!("Authorization: Bearer {new_token}\r\n\r\n").as_bytes())
            .await;
        if write_after_stop.is_ok() {
            let mut buf_stop = [0u8; 128];
            let read_stop = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                held_stream_stop.read(&mut buf_stop),
            )
            .await;
            match read_stop {
                Ok(Ok(n)) => assert_eq!(n, 0, "stop 后 held 连接必须被关闭 (EOF)"),
                Ok(Err(_)) => {} // Connection reset 等错误也是关闭
                Err(_) => panic!("stop 后 held 连接未关闭，读取挂起超时"),
            }
        }

        // 验证 stop 后端口可立即重绑
        let rebind_token = random_token().expect("rebind token");
        state
            .start(None, rebind_token.clone())
            .await
            .expect("stop 后必须可立即重绑端口");
        assert!(state.snapshot().listening);
        assert_eq!(state.snapshot().port, port);

        let req_rebind = format!(
            "GET /v1/tasks/ext-probe HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {rebind_token}\r\n\r\n"
        );
        let (code_rebind, _, _) = send_raw_http(port, &req_rebind)
            .await
            .expect("rebound probe");
        assert_eq!(code_rebind, 404);

        state.stop().await.expect("cleanup stop");
    }

    #[tokio::test]
    async fn test_real_tcp_port_occupied_fails_truthfully_and_recovers() {
        let token = random_token().expect("token");

        // 先占用一个空闲测试端口
        let occupying = tokio::net::TcpListener::bind((EXTERNAL_API_BIND, 0))
            .await
            .expect("bind occupying socket for conflict test");
        let port = occupying.local_addr().expect("occupying local addr").port();
        let state = ExternalApiState::with_port_for_test(port);

        // 尝试启动必须如实失败，不得 silently pass
        let bind_err = state.start(None, token.clone()).await;
        assert!(bind_err.is_err(), "端口被占用时启动必须失败，不得假装成功");
        let snap_failed = state.snapshot();
        assert!(
            !snap_failed.listening,
            "绑定失败后 listening 必须与 readiness 保持一致为 false"
        );
        assert!(
            !snap_failed.enabled,
            "绑定失败后 enabled 必须与 readiness 保持一致为 false"
        );

        // 释放占用的 socket
        drop(occupying);

        // 释放后重新启动必须成功恢复
        state
            .start(None, token.clone())
            .await
            .expect("端口释放后启动必须成功恢复");

        let snap_recovered = state.snapshot();
        assert!(snap_recovered.listening);
        assert!(snap_recovered.enabled);
        assert_eq!(snap_recovered.port, port);

        // 验证真实 TCP 通信正常
        let req = format!(
            "GET /v1/tasks/ext-probe HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n\r\n"
        );
        let (code, _, _) = send_raw_http(port, &req)
            .await
            .expect("query recovered server");
        assert_eq!(code, 404);

        state.stop().await.expect("cleanup stop");
    }

    #[tokio::test]
    async fn test_concurrent_start_stop_serialized() {
        let state = ExternalApiState::with_port_for_test(0);

        let mut handles = Vec::new();
        for i in 0..6 {
            let state_clone = state.clone();
            handles.push(tokio::spawn(async move {
                let token = random_token().expect("token");
                if i % 2 == 0 {
                    state_clone.start(None, token).await
                } else {
                    state_clone.stop().await
                }
            }));
        }

        for h in handles {
            let res = h.await.expect("并发任务不得 panic");
            res.expect("每次串行并发 start/stop 均必须成功返回 Ok(())");
        }

        state.stop().await.expect("cleanup stop");
        assert!(!state.snapshot().listening, "最终状态必须为未监听");
        assert!(!state.snapshot().enabled, "最终状态必须为未启用");

        // 验证关闭后可立即重绑
        let rebound_token = random_token().expect("rebound token");
        state
            .start(None, rebound_token.clone())
            .await
            .expect("并发测试后必须可立即重绑并启动");
        assert!(state.snapshot().listening, "重绑后必须处于监听中");
        assert!(state.snapshot().enabled, "重绑后必须处于启用中");
        let port = state.snapshot().port;
        assert_ne!(port, 0);

        let probe_req = format!(
            "GET /v1/tasks/ext-probe HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {rebound_token}\r\n\r\n"
        );
        let (code, _, _) = send_raw_http(port, &probe_req)
            .await
            .expect("重绑后探测请求必须成功");
        assert_eq!(code, 404);

        state.stop().await.expect("最终清理关闭必须成功");
        assert!(!state.snapshot().listening);
    }

    #[tokio::test]
    async fn test_mcp_persist_failure_preserves_rate_limit_and_state() {
        let state = ExternalApiState::default();
        assert_eq!(state.mcp_snapshot().rate_limit_per_minute, 30);
        assert!(!state.mcp_snapshot().enabled);

        // 持久化失败时不得修改内存中的 rate_limit_per_minute
        let err = state
            .set_mcp_with(None, false, Some(90), |_, _, _| Err("disk full".into()))
            .await
            .unwrap_err();
        assert!(err.contains("disk full"));
        assert_eq!(state.mcp_snapshot().rate_limit_per_minute, 30);

        // 持久化成功时正确更新限流并保持禁用状态
        let ok = state
            .set_mcp_with(None, false, Some(75), |_, _, _| Ok(()))
            .await
            .unwrap();
        assert!(!ok.enabled);
        assert_eq!(ok.rate_limit_per_minute, 75);

        // 轮换令牌更新共享内存令牌
        let rotated = state
            .rotate_internal(None, |_| Ok(()))
            .await
            .expect("rotate ok");
        assert!(!rotated.token.is_empty());
        assert_eq!(state.mcp_snapshot().token, rotated.token);
    }
}
