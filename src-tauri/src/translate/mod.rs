mod ai;
pub mod aliyun;
pub mod azure;
mod baidu;
mod batch;
pub mod caiyun;
pub mod chunk;
mod deepl;
mod deeplx;
pub mod google;
mod jobs;
mod keyless;
pub mod niutrans;
mod openai;
mod privacy;
pub mod tencent;
pub mod volcengine;
pub mod youdao;

use crate::content::{self, PreparedTask};
use crate::desktop_store::{load_settings_hydrated, DesktopSettings};
use crate::lang_map;
use crate::net::{
    build_client, network_from_value, NetError, NetworkSnapshot, PROVIDER_PROBE_TEXT,
};
use jobs::{
    active_count, cancel_jobs, finish_job, limiter, register_job, shutting_down, TranslateJobKey,
    MAX_TOTAL_JOBS,
};

pub use jobs::{begin_shutdown, TranslateJobs};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager, State};

const MAX_INPUT_CHARS: usize = 20_000;
const MAX_SEGMENT_CHARS: usize = 2_000;
const MAX_SEGMENTS: usize = 128;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateSegment {
    pub id: String,
    pub order: usize,
    pub text: String,
    #[serde(default)]
    pub separator: Option<String>,
    #[serde(default)]
    pub prefix: Option<String>,
    #[serde(default)]
    pub total_chunks: Option<usize>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartTranslateRequest {
    pub session_id: String,
    pub request_id: u64,
    pub run_id: u64,
    pub source_text: String,
    pub source_lang: String,
    pub target_lang: String,
    pub instance_ids: Vec<String>,
    pub network: Option<NetworkSnapshot>,
    #[serde(default)]
    pub use_start_snapshot: bool,
    #[serde(default)]
    pub use_config_snapshot: bool,
    #[serde(default)]
    pub expert_id: Option<String>,
    #[serde(default)]
    pub glossary_ids: Vec<String>,
    #[serde(default)]
    pub freeze_instance_ids: Vec<String>,
    #[serde(default)]
    pub segments: Vec<TranslateSegment>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateAccepted {
    pub session_id: String,
    pub request_id: u64,
    pub run_id: u64,
    pub instance_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateProgress {
    pub session_id: String,
    pub request_id: u64,
    pub run_id: u64,
    pub instance_id: String,
    pub instance_name: String,
    pub instance_type: String,
    pub status: String,
    pub text: Option<String>,
    pub error: Option<String>,
    pub error_kind: Option<String>,
    pub captured_config: Value,
    #[serde(default)]
    pub content_note: String,
    #[serde(default)]
    pub cache_hit: bool,
    #[serde(default)]
    pub expert_applied: bool,
    #[serde(default)]
    pub terms_applied: bool,
    #[serde(default)]
    pub render_markdown: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_total: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_separator: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_prefix: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelTranslateRequest {
    pub session_id: String,
    pub request_id: u64,
    pub run_id: Option<u64>,
    pub instance_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestProviderRequest {
    pub provider: Value,
    pub network: NetworkSnapshot,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestProviderResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub message: String,
    pub kind: String,
    pub probe_text: String,
}

#[derive(Clone)]
struct InstanceSnapshot {
    id: String,
    name: String,
    kind: String,
    config: Value,
    secrets: Value,
    prepared: PreparedTask,
    prepared_segments: Vec<PreparedTask>,
    source_text: String,
    source_lang: String,
    target_lang: String,
    segments: Vec<TranslateSegment>,
}

#[derive(Clone)]
struct FrozenStart {
    instance: InstanceSnapshot,
    network: NetworkSnapshot,
    experts: Value,
    glossaries: Value,
    expert_id: Option<String>,
    glossary_ids: Vec<String>,
}

/// Validate and canonicalize the input that is allowed to reach a provider.
///
/// This deliberately operates on the original source (not a trimmed copy):
/// chunk metadata must reconstruct the request byte-for-byte, including CRLF
/// and surrounding whitespace.
fn validate_translation_input(
    source: &str,
    segments: &[TranslateSegment],
) -> Result<Vec<TranslateSegment>, String> {
    if source.trim().is_empty() {
        return Err("没有可翻译的文本".into());
    }
    if source.chars().count() > MAX_INPUT_CHARS {
        return Err(format!("输入超过 {MAX_INPUT_CHARS} 个字符"));
    }
    if segments.is_empty() {
        return Ok(Vec::new());
    }
    if segments.len() > MAX_SEGMENTS {
        return Err(format!("分块数量超过 {MAX_SEGMENTS} 个"));
    }

    let mut ordered = segments.to_vec();
    ordered.sort_by_key(|segment| segment.order);
    let mut ids = HashSet::with_capacity(ordered.len());
    for (expected_order, segment) in ordered.iter().enumerate() {
        if segment.order != expected_order {
            return Err("分块顺序必须从 0 连续递增".into());
        }
        if segment.id.trim().is_empty() || !ids.insert(&segment.id) {
            return Err("分块 id 必须非空且唯一".into());
        }
        if segment.text.chars().count() > MAX_SEGMENT_CHARS {
            return Err(format!("分块超过 {MAX_SEGMENT_CHARS} 个字符"));
        }
    }

    let expected_total = ordered
        .iter()
        .find_map(|segment| segment.total_chunks)
        .unwrap_or(ordered.len());
    if expected_total != ordered.len()
        || ordered.iter().any(|segment| {
            segment
                .total_chunks
                .is_some_and(|total| total != expected_total)
        })
    {
        return Err("分块 totalChunks 与实际数量不一致".into());
    }

    let mut reconstructed = String::new();
    for segment in &ordered {
        reconstructed.push_str(segment.prefix.as_deref().unwrap_or(""));
        reconstructed.push_str(&segment.text);
        reconstructed.push_str(segment.separator.as_deref().unwrap_or(""));
    }
    if reconstructed != source {
        return Err("分块元数据无法还原原文".into());
    }
    Ok(ordered)
}

const MAX_START_SNAPSHOTS: usize = 48;

fn start_snapshots() -> &'static Mutex<HashMap<(String, u64, String), FrozenStart>> {
    static STORE: OnceLock<Mutex<HashMap<(String, u64, String), FrozenStart>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn remember_start_snapshots(
    session: &str,
    request: u64,
    instances: &[InstanceSnapshot],
    network: &NetworkSnapshot,
    experts: &Value,
    glossaries: &Value,
    expert_id: Option<&str>,
    glossary_ids: &[String],
) -> Result<(), String> {
    if instances.len() > MAX_START_SNAPSHOTS {
        return Err(format!("启动快照超过 {MAX_START_SNAPSHOTS} 个"));
    }
    let mut map = start_snapshots()
        .lock()
        .map_err(|_| "无法保存原执行快照".to_string())?;
    map.retain(|(existing_session, existing_request, _), _| {
        !(existing_session == session && *existing_request != request)
    });
    if map.len().saturating_add(instances.len()) > MAX_START_SNAPSHOTS {
        map.retain(|(existing_session, existing_request, _), _| {
            existing_session == session && *existing_request == request
        });
    }
    if map.len().saturating_add(instances.len()) > MAX_START_SNAPSHOTS {
        return Err(format!("启动快照超过 {MAX_START_SNAPSHOTS} 个"));
    }
    for instance in instances {
        map.insert(
            (session.to_string(), request, instance.id.clone()),
            FrozenStart {
                instance: instance.clone(),
                network: network.clone(),
                experts: experts.clone(),
                glossaries: glossaries.clone(),
                expert_id: expert_id.map(str::to_string),
                glossary_ids: glossary_ids.to_vec(),
            },
        );
    }
    Ok(())
}

fn prepare_config_start(
    session: &str,
    request_id: u64,
    ids: &[String],
    source: &str,
    segments: &[TranslateSegment],
) -> Result<(Vec<InstanceSnapshot>, NetworkSnapshot), String> {
    let map = start_snapshots()
        .lock()
        .map_err(|_| "无法读取原执行快照".to_string())?;

    let target_ids: Vec<String> = if ids.is_empty() {
        let mut found: Vec<_> = map
            .keys()
            .filter(|(s, r, _)| s == session && *r == request_id)
            .map(|(_, _, id)| id.clone())
            .collect();
        found.sort();
        found
    } else {
        ids.to_vec()
    };

    if target_ids.is_empty() {
        return Err(format!("会话 {session} 的原执行快照已失效"));
    }

    let mut ordered_segments = segments.to_vec();
    ordered_segments.sort_by_key(|segment| segment.order);

    let mut instances = Vec::new();
    let mut network = None;

    for id in &target_ids {
        let frozen = map
            .get(&(session.to_string(), request_id, id.clone()))
            .ok_or_else(|| format!("实例 {id} 的原执行快照已失效"))?;
        network = Some(frozen.network.clone());

        let prepared = content::prepare_task(content::PrepareArgs {
            experts: &frozen.experts,
            glossaries: &frozen.glossaries,
            expert_id: frozen.expert_id.as_deref(),
            glossary_ids: &frozen.glossary_ids,
            instance: &frozen.instance.secrets,
            text: source,
            source_lang: &frozen.instance.source_lang,
            target_lang: &frozen.instance.target_lang,
            context: None,
        });

        let prepared_segments = if ordered_segments.is_empty() {
            Vec::new()
        } else {
            ordered_segments
                .iter()
                .map(|seg| {
                    content::prepare_task(content::PrepareArgs {
                        experts: &frozen.experts,
                        glossaries: &frozen.glossaries,
                        expert_id: frozen.expert_id.as_deref(),
                        glossary_ids: &frozen.glossary_ids,
                        instance: &frozen.instance.secrets,
                        text: &seg.text,
                        source_lang: &frozen.instance.source_lang,
                        target_lang: &frozen.instance.target_lang,
                        context: None,
                    })
                })
                .collect()
        };

        instances.push(InstanceSnapshot {
            id: frozen.instance.id.clone(),
            name: frozen.instance.name.clone(),
            kind: frozen.instance.kind.clone(),
            config: frozen.instance.config.clone(),
            secrets: frozen.instance.secrets.clone(),
            prepared,
            prepared_segments,
            source_text: source.to_string(),
            source_lang: frozen.instance.source_lang.clone(),
            target_lang: frozen.instance.target_lang.clone(),
            segments: ordered_segments.clone(),
        });
    }

    Ok((
        instances,
        network.ok_or_else(|| "原执行快照已失效".to_string())?,
    ))
}

fn load_start_snapshots(
    session: &str,
    request: u64,
    ids: &[String],
) -> Result<(Vec<InstanceSnapshot>, NetworkSnapshot), String> {
    let map = start_snapshots()
        .lock()
        .map_err(|_| "无法读取原执行快照".to_string())?;
    let mut instances = Vec::new();
    let mut network = None;
    for id in ids {
        let frozen = map
            .get(&(session.to_string(), request, id.clone()))
            .ok_or_else(|| format!("实例 {id} 的原执行快照已失效"))?;
        instances.push(frozen.instance.clone());
        network = Some(frozen.network.clone());
    }
    Ok((
        instances,
        network.ok_or_else(|| "原执行快照已失效".to_string())?,
    ))
}

fn retire_start_snapshots(session: &str, request: u64, instance: Option<&str>) {
    if let Ok(mut map) = start_snapshots().lock() {
        map.retain(|(existing_session, existing_request, id), _| {
            if existing_session != session || *existing_request != request {
                return true;
            }
            match instance {
                Some(instance_id) => id != instance_id,
                None => false,
            }
        });
    }
}

fn prepare_fresh_start(
    settings: &DesktopSettings,
    request: &StartTranslateRequest,
    source: &str,
) -> Result<(Vec<InstanceSnapshot>, NetworkSnapshot), String> {
    let network = request
        .network
        .clone()
        .unwrap_or_else(|| network_from_value(&settings.network));
    let freeze_ids: &[String] = if request.freeze_instance_ids.is_empty() {
        &request.instance_ids
    } else {
        &request.freeze_instance_ids
    };
    let mut instances = snapshot_instances(settings, freeze_ids, false)?;
    if instances.is_empty() {
        return Err("没有可执行的翻译实例".into());
    }
    let mut segments = request.segments.clone();
    segments.sort_by_key(|segment| segment.order);
    for instance in &mut instances {
        instance.source_text = source.to_string();
        instance.source_lang = request.source_lang.clone();
        instance.target_lang = request.target_lang.clone();
        instance.segments = segments.clone();
        instance.prepared = content::prepare_task(content::PrepareArgs {
            experts: &settings.experts,
            glossaries: &settings.glossaries,
            expert_id: request.expert_id.as_deref(),
            glossary_ids: &request.glossary_ids,
            instance: &instance.secrets,
            text: source,
            source_lang: &request.source_lang,
            target_lang: &request.target_lang,
            context: None,
        });
        if !segments.is_empty() {
            instance.prepared_segments = segments
                .iter()
                .map(|seg| {
                    content::prepare_task(content::PrepareArgs {
                        experts: &settings.experts,
                        glossaries: &settings.glossaries,
                        expert_id: request.expert_id.as_deref(),
                        glossary_ids: &request.glossary_ids,
                        instance: &instance.secrets,
                        text: &seg.text,
                        source_lang: &request.source_lang,
                        target_lang: &request.target_lang,
                        context: None,
                    })
                })
                .collect();
        }
    }
    remember_start_snapshots(
        &request.session_id,
        request.request_id,
        &instances,
        &network,
        &settings.experts,
        &settings.glossaries,
        request.expert_id.as_deref(),
        &request.glossary_ids,
    )?;
    // An explicit freeze set with no execution IDs prepares an on-demand-only
    // task. It must not fall through to the legacy "run all enabled" behavior.
    if !request.instance_ids.is_empty() || !request.freeze_instance_ids.is_empty() {
        instances.retain(|item| request.instance_ids.iter().any(|id| id == &item.id));
        instances.sort_by_key(|item| {
            request
                .instance_ids
                .iter()
                .position(|id| id == &item.id)
                .unwrap_or(usize::MAX)
        });
    }
    Ok((instances, network))
}

#[tauri::command]
pub fn start_translate(
    app: AppHandle,
    jobs: State<'_, Arc<TranslateJobs>>,
    request: StartTranslateRequest,
) -> Result<TranslateAccepted, String> {
    if shutting_down(&jobs) {
        return Err("应用正在退出，已拒绝新的翻译任务".into());
    }
    if request.use_start_snapshot && request.use_config_snapshot {
        return Err("不能同时指定 useStartSnapshot 与 useConfigSnapshot".into());
    }
    if !request.use_start_snapshot {
        validate_translation_input(&request.source_text, &request.segments)?;
    }
    let (instances, network) = if request.use_start_snapshot {
        load_start_snapshots(
            &request.session_id,
            request.request_id,
            &request.instance_ids,
        )?
    } else if request.use_config_snapshot {
        prepare_config_start(
            &request.session_id,
            request.request_id,
            &request.instance_ids,
            &request.source_text,
            &request.segments,
        )?
    } else {
        let settings = load_settings_hydrated(&app).map_err(|error| error.to_string())?;
        prepare_fresh_start(&settings, &request, &request.source_text)?
    };
    let freeze_only = !request.use_start_snapshot
        && !request.use_config_snapshot
        && request.instance_ids.is_empty()
        && !request.freeze_instance_ids.is_empty();
    if instances.is_empty() && !freeze_only {
        return Err("没有可执行的翻译实例".into());
    }
    if instances.len() > MAX_TOTAL_JOBS {
        return Err(format!("同时进行的翻译任务超过 {MAX_TOTAL_JOBS} 个"));
    }
    if active_count(&jobs) + instances.len() > MAX_TOTAL_JOBS {
        return Err(format!("同时进行的翻译任务超过 {MAX_TOTAL_JOBS} 个"));
    }
    let frozen_input = instances.first().map(|instance| {
        (
            instance.source_text.clone(),
            instance.source_lang.clone(),
            instance.target_lang.clone(),
            instance.segments.clone(),
        )
    });
    let bypass_cache = request.use_start_snapshot;
    let accepted = TranslateAccepted {
        session_id: request.session_id.clone(),
        request_id: request.request_id,
        run_id: request.run_id,
        instance_ids: instances.iter().map(|item| item.id.clone()).collect(),
    };
    let limiter = limiter(&jobs);
    for instance in instances {
        let key = TranslateJobKey {
            session: request.session_id.clone(),
            request: request.request_id,
            run: request.run_id,
            instance: instance.id.clone(),
        };
        let (cancel, generation) = register_job(&jobs, key.clone())?;
        let app = app.clone();
        let session_id = request.session_id.clone();
        let request_id = request.request_id;
        let run_id = request.run_id;
        let (source_text, source_lang, target_lang, segments) =
            frozen_input.clone().unwrap_or_else(|| {
                (
                    request.source_text.clone(),
                    request.source_lang.clone(),
                    request.target_lang.clone(),
                    request.segments.clone(),
                )
            });
        let network = network.clone();
        let jobs = jobs.inner().clone();
        let limiter = limiter.clone();
        tauri::async_runtime::spawn(async move {
            run_instance(
                app,
                session_id,
                request_id,
                run_id,
                instance,
                source_text,
                source_lang,
                target_lang,
                network,
                cancel,
                bypass_cache,
                limiter,
                segments,
            )
            .await;
            finish_job(&jobs, &key, generation);
        });
    }
    Ok(accepted)
}

#[tauri::command]
pub fn cancel_translate(
    jobs: State<'_, Arc<TranslateJobs>>,
    request: CancelTranslateRequest,
) -> Result<(), String> {
    cancel_jobs(
        &jobs,
        &request.session_id,
        request.request_id,
        request.run_id,
        request.instance_id.as_deref(),
    );
    Ok(())
}

pub type BrowserSegmentExecutor = Arc<
    dyn Fn(&str, &Value, &str, &str, &str, &Arc<AtomicBool>) -> Result<String, NetError>
        + Send
        + Sync,
>;

static TEST_SEGMENT_EXECUTOR: OnceLock<Mutex<Option<BrowserSegmentExecutor>>> = OnceLock::new();
static FALLBACK_TRANSLATE_JOBS: OnceLock<Arc<TranslateJobs>> = OnceLock::new();

pub fn set_test_segment_executor(executor: Option<BrowserSegmentExecutor>) {
    if let Ok(mut guard) = TEST_SEGMENT_EXECUTOR
        .get_or_init(|| Mutex::new(None))
        .lock()
    {
        *guard = executor;
    }
}

fn current_test_segment_executor() -> Option<BrowserSegmentExecutor> {
    TEST_SEGMENT_EXECUTOR
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|g| g.clone())
}

pub fn shared_translate_jobs(app: Option<&AppHandle>) -> Arc<TranslateJobs> {
    if let Some(app) = app {
        if let Some(state) = app.try_state::<Arc<TranslateJobs>>() {
            return state.inner().clone();
        }
    }
    FALLBACK_TRANSLATE_JOBS
        .get_or_init(|| Arc::new(TranslateJobs::default()))
        .clone()
}

#[derive(Clone)]
pub struct BrowserPreparedSegment {
    pub id: String,
    pub text: String,
    pub text_version: i64,
    pub prepared: PreparedTask,
    pub privacy_replacements: Vec<(String, String)>,
}

#[derive(Clone)]
pub struct BrowserPreparedBatch {
    instance: InstanceSnapshot,
    network: NetworkSnapshot,
    source_lang: String,
    target_lang: String,
    pub segments: Vec<BrowserPreparedSegment>,
}

pub fn prepare_browser_batch(
    settings: &DesktopSettings,
    instance_id: &str,
    source_lang: &str,
    target_lang: &str,
    expert_id: Option<&str>,
    glossary_ids: &[String],
    context: Option<&str>,
    privacy_mask: bool,
    segments: Vec<(String, String, i64)>,
) -> Result<BrowserPreparedBatch, String> {
    if segments.is_empty() {
        return Err("没有可翻译的段落".into());
    }
    let instances = snapshot_instances(settings, &[instance_id.to_string()], false)?;
    let Some(instance) = instances.into_iter().next() else {
        return Err(format!("指定的翻译服务实例 {instance_id} 不存在或未启用"));
    };
    if let Some(exp_id) = expert_id.filter(|s| !s.trim().is_empty()) {
        let found = settings.experts.as_array().is_some_and(|arr| {
            arr.iter().any(|item| {
                item.get("id").and_then(Value::as_str) == Some(exp_id)
                    && item.get("enabled").and_then(Value::as_bool).unwrap_or(true)
            })
        });
        if !found {
            return Err(format!("指定的 AI 专家 {exp_id} 不存在或未启用"));
        }
    }
    for gid in glossary_ids {
        let found = settings.glossaries.as_array().is_some_and(|arr| {
            arr.iter()
                .any(|item| item.get("id").and_then(Value::as_str) == Some(gid.as_str()))
        });
        if !found {
            return Err(format!("指定的术语库 {gid} 不存在"));
        }
    }

    let network = network_from_value(&settings.network);
    let masked_context = if privacy_mask {
        context.map(|c| privacy::redact_sensitive(c).masked)
    } else {
        None
    };
    let effective_context = if privacy_mask {
        masked_context.as_deref()
    } else {
        context
    };
    let prepared_segments = segments
        .into_iter()
        .map(|(id, raw_text, text_version)| {
            let (text, privacy_replacements) = if privacy_mask {
                let redacted = privacy::redact_sensitive(&raw_text);
                (redacted.masked, redacted.replacements)
            } else {
                (raw_text, Vec::new())
            };
            let prepared = content::prepare_task(content::PrepareArgs {
                experts: &settings.experts,
                glossaries: &settings.glossaries,
                expert_id,
                glossary_ids,
                instance: &instance.secrets,
                text: &text,
                source_lang,
                target_lang,
                context: effective_context,
            });
            BrowserPreparedSegment {
                id,
                text,
                text_version,
                prepared,
                privacy_replacements,
            }
        })
        .collect();

    Ok(BrowserPreparedBatch {
        instance,
        network,
        source_lang: source_lang.to_string(),
        target_lang: target_lang.to_string(),
        segments: prepared_segments,
    })
}

async fn execute_browser_text(
    client: &reqwest::Client,
    kind: &str,
    secrets: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    if let Some(exec) = current_test_segment_executor() {
        let kind = kind.to_string();
        let secrets = secrets.clone();
        let text = text.to_string();
        let sl = source_lang.to_string();
        let tl = target_lang.to_string();
        let c_flag = cancel.clone();
        tokio::task::spawn_blocking(move || exec(&kind, &secrets, &text, &sl, &tl, &c_flag))
            .await
            .unwrap_or_else(|e| Err(NetError::new("internal", e.to_string())))
    } else {
        translate_one(
            client,
            kind,
            secrets,
            text,
            source_lang,
            target_lang,
            cancel,
        )
        .await
    }
}

fn restore_browser_segment(seg: &BrowserPreparedSegment, translated: &str) -> String {
    if seg.privacy_replacements.is_empty() {
        translated.to_string()
    } else {
        privacy::restore_sensitive(translated, &seg.privacy_replacements)
    }
}

async fn execute_single_browser_segment<F>(
    client: &reqwest::Client,
    limiter: &Arc<tokio::sync::Semaphore>,
    kind: &str,
    base_secrets: &Value,
    source_lang: &str,
    target_lang: &str,
    seg: &BrowserPreparedSegment,
    cancel: &Arc<AtomicBool>,
    on_segment: &F,
) where
    F: Fn(&str, &str, Option<&str>, Option<&str>) + Send + Sync,
{
    if cancel.load(Ordering::SeqCst) {
        on_segment(&seg.id, "cancelled", None, None);
        return;
    }
    if !seg.prepared.passthrough {
        if let Some(hit) = content::cache_get(&seg.prepared.cache_material) {
            let restored = restore_browser_segment(seg, &hit);
            on_segment(&seg.id, "done", Some(&restored), None);
            return;
        }
    }
    on_segment(&seg.id, "running", None, None);
    let mut seg_secrets = base_secrets.clone();
    content::apply_prepared_config(&mut seg_secrets, &seg.prepared);

    let outcome = batch::run_with_rate_limit_backoff(cancel, || {
        let limiter = limiter.clone();
        let cancel = cancel.clone();
        let client = client.clone();
        let kind = kind.to_string();
        let secrets = seg_secrets.clone();
        let text = seg.text.clone();
        let sl = source_lang.to_string();
        let tl = target_lang.to_string();
        async move {
            let _permit = acquire_permit_with_cancel(&limiter, &cancel)
                .await
                .ok_or_else(|| NetError::new("cancelled", "已取消"))?;
            if cancel.load(Ordering::SeqCst) {
                return Err(NetError::new("cancelled", "已取消"));
            }
            execute_browser_text(&client, &kind, &secrets, &text, &sl, &tl, &cancel).await
        }
    })
    .await;

    if cancel.load(Ordering::SeqCst) {
        on_segment(&seg.id, "cancelled", None, None);
        return;
    }
    match outcome {
        Ok(translated) => {
            if !seg.prepared.passthrough {
                content::cache_put(&seg.prepared.cache_material, translated.clone());
            }
            let restored = restore_browser_segment(seg, &translated);
            on_segment(&seg.id, "done", Some(&restored), None);
        }
        Err(error) => {
            if error.kind == "cancelled" || cancel.load(Ordering::SeqCst) {
                on_segment(&seg.id, "cancelled", None, None);
            } else {
                on_segment(&seg.id, "error", None, Some(&error.message));
            }
        }
    }
}

pub fn spawn_browser_batch<F>(
    jobs: Arc<TranslateJobs>,
    session_id: String,
    batch: BrowserPreparedBatch,
    on_segment: F,
) -> Result<Arc<AtomicBool>, String>
where
    F: Fn(&str, &str, Option<&str>, Option<&str>) + Send + Sync + 'static,
{
    if shutting_down(&jobs) {
        return Err("应用正在退出，已拒绝新的翻译任务".into());
    }
    if active_count(&jobs) >= MAX_TOTAL_JOBS {
        return Err(format!("同时进行的翻译任务超过 {MAX_TOTAL_JOBS} 个"));
    }
    let key = TranslateJobKey {
        session: session_id,
        request: 1,
        run: 1,
        instance: batch.instance.id.clone(),
    };
    let (cancel, generation) = register_job(&jobs, key.clone())?;
    let cancel_ret = cancel.clone();
    let limiter = limiter(&jobs);

    tauri::async_runtime::spawn(async move {
        let network = effective_network_for_instance(
            &batch.network,
            &batch.instance.kind,
            &batch.instance.config,
        );
        let client = match build_client(&network) {
            Ok(c) => c,
            Err(error) => {
                for seg in &batch.segments {
                    on_segment(&seg.id, "error", None, Some(&error.message));
                }
                finish_job(&jobs, &key, generation);
                return;
            }
        };
        let endpoint = content::endpoint_of(&batch.instance.secrets);
        let _slot = if endpoint.is_empty() {
            None
        } else {
            content::acquire_endpoint_slot(&endpoint).await
        };

        let mut uncached: Vec<&BrowserPreparedSegment> = Vec::new();
        for seg in &batch.segments {
            if cancel.load(Ordering::SeqCst) {
                on_segment(&seg.id, "cancelled", None, None);
                continue;
            }
            if !seg.prepared.passthrough {
                if let Some(hit) = content::cache_get(&seg.prepared.cache_material) {
                    let restored = restore_browser_segment(seg, &hit);
                    on_segment(&seg.id, "done", Some(&restored), None);
                    continue;
                }
            }
            uncached.push(seg);
        }

        let groups = batch::plan_groups(&uncached, &batch.instance.kind);
        let strategy = batch::strategy_for(&batch.instance.kind);

        for group_indices in groups {
            if cancel.load(Ordering::SeqCst) {
                for &idx in &group_indices {
                    on_segment(&uncached[idx].id, "cancelled", None, None);
                }
                continue;
            }
            if group_indices.len() == 1 {
                let seg = uncached[group_indices[0]];
                execute_single_browser_segment(
                    &client,
                    &limiter,
                    &batch.instance.kind,
                    &batch.instance.secrets,
                    &batch.source_lang,
                    &batch.target_lang,
                    seg,
                    &cancel,
                    &on_segment,
                )
                .await;
                continue;
            }

            let group: Vec<&BrowserPreparedSegment> =
                group_indices.iter().map(|&idx| uncached[idx]).collect();
            let can_use_native = matches!(strategy, batch::BatchStrategy::NativeArrayMt { .. })
                && current_test_segment_executor().is_none();
            let can_use_llm = matches!(strategy, batch::BatchStrategy::GenericPromptLlm { .. });

            if !can_use_native && !can_use_llm {
                for seg in &group {
                    execute_single_browser_segment(
                        &client,
                        &limiter,
                        &batch.instance.kind,
                        &batch.instance.secrets,
                        &batch.source_lang,
                        &batch.target_lang,
                        seg,
                        &cancel,
                        &on_segment,
                    )
                    .await;
                }
                continue;
            }

            for seg in &group {
                on_segment(&seg.id, "running", None, None);
            }

            let texts: Vec<&str> = group.iter().map(|seg| seg.text.as_str()).collect();
            let batch_outcome: Result<Vec<String>, NetError> = if can_use_native {
                batch::run_with_rate_limit_backoff(&cancel, || {
                    let limiter = limiter.clone();
                    let cancel = cancel.clone();
                    let client = client.clone();
                    let kind = batch.instance.kind.clone();
                    let secrets = batch.instance.secrets.clone();
                    let sl = batch.source_lang.clone();
                    let tl = batch.target_lang.clone();
                    let owned_texts: Vec<String> = texts.iter().map(|s| (*s).to_string()).collect();
                    async move {
                        let _permit = acquire_permit_with_cancel(&limiter, &cancel)
                            .await
                            .ok_or_else(|| NetError::new("cancelled", "已取消"))?;
                        if cancel.load(Ordering::SeqCst) {
                            return Err(NetError::new("cancelled", "已取消"));
                        }
                        let refs: Vec<&str> = owned_texts.iter().map(String::as_str).collect();
                        batch::translate_native_batch(
                            &client, &kind, &secrets, &refs, &sl, &tl, &cancel,
                        )
                        .await
                    }
                })
                .await
            } else {
                let merged_input = batch::format_llm_batch_input(&texts);
                let batch_secrets = batch::build_llm_batch_config(
                    &batch.instance.secrets,
                    &group[0].prepared,
                    &group[0].text,
                    &merged_input,
                    &batch.source_lang,
                    &batch.target_lang,
                );
                let expected = group.len();
                batch::run_with_rate_limit_backoff(&cancel, || {
                    let limiter = limiter.clone();
                    let cancel = cancel.clone();
                    let client = client.clone();
                    let kind = batch.instance.kind.clone();
                    let secrets = batch_secrets.clone();
                    let input = merged_input.clone();
                    let sl = batch.source_lang.clone();
                    let tl = batch.target_lang.clone();
                    async move {
                        let _permit = acquire_permit_with_cancel(&limiter, &cancel)
                            .await
                            .ok_or_else(|| NetError::new("cancelled", "已取消"))?;
                        if cancel.load(Ordering::SeqCst) {
                            return Err(NetError::new("cancelled", "已取消"));
                        }
                        let raw = execute_browser_text(
                            &client, &kind, &secrets, &input, &sl, &tl, &cancel,
                        )
                        .await?;
                        batch::parse_llm_batch_output(&raw, expected).ok_or_else(|| {
                            NetError::new("protocol", "批量译文格式不匹配，改用逐段翻译")
                        })
                    }
                })
                .await
            };

            if cancel.load(Ordering::SeqCst) {
                for seg in &group {
                    on_segment(&seg.id, "cancelled", None, None);
                }
                continue;
            }

            match batch_outcome {
                Ok(results) if results.len() == group.len() => {
                    for (seg, translated) in group.iter().zip(results.into_iter()) {
                        if !seg.prepared.passthrough {
                            content::cache_put(&seg.prepared.cache_material, translated.clone());
                        }
                        let restored = restore_browser_segment(seg, &translated);
                        on_segment(&seg.id, "done", Some(&restored), None);
                    }
                }
                Ok(_) => {
                    for seg in &group {
                        execute_single_browser_segment(
                            &client,
                            &limiter,
                            &batch.instance.kind,
                            &batch.instance.secrets,
                            &batch.source_lang,
                            &batch.target_lang,
                            seg,
                            &cancel,
                            &on_segment,
                        )
                        .await;
                    }
                }
                Err(error) => {
                    if error.kind == "cancelled" || cancel.load(Ordering::SeqCst) {
                        for seg in &group {
                            on_segment(&seg.id, "cancelled", None, None);
                        }
                    } else if batch::is_batch_fallback_error(&error) {
                        for seg in &group {
                            execute_single_browser_segment(
                                &client,
                                &limiter,
                                &batch.instance.kind,
                                &batch.instance.secrets,
                                &batch.source_lang,
                                &batch.target_lang,
                                seg,
                                &cancel,
                                &on_segment,
                            )
                            .await;
                        }
                    } else {
                        for seg in &group {
                            on_segment(&seg.id, "error", None, Some(&error.message));
                        }
                    }
                }
            }
        }
        finish_job(&jobs, &key, generation);
    });

    Ok(cancel_ret)
}

pub fn cancel_browser_job(jobs: &Arc<TranslateJobs>, session_id: &str) {
    cancel_jobs(jobs, session_id, 1, None, None);
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectTranslateRequest {
    pub texts: Vec<String>,
    #[serde(default = "default_auto_lang")]
    pub source_lang: String,
    pub target_lang: String,
    #[serde(default)]
    pub instance_id: Option<String>,
    #[serde(default)]
    pub expert_id: Option<String>,
    #[serde(default)]
    pub glossary_ids: Vec<String>,
}

fn default_auto_lang() -> String {
    "auto".to_string()
}

/// 复用既有配置、专家、术语、网络与分段逻辑执行一次直接翻译（供原图覆盖译文与本机 MCP 共享）。
pub async fn translate_texts_direct(
    app: Option<&AppHandle>,
    req: DirectTranslateRequest,
) -> Result<Vec<String>, String> {
    if req.texts.is_empty() {
        return Ok(Vec::new());
    }
    if req.texts.len() > MAX_SEGMENTS {
        return Err(format!("待翻译段落过多（上限 {MAX_SEGMENTS} 段）"));
    }
    let settings = match app {
        Some(handle) => load_settings_hydrated(handle)?,
        None => {
            let path = crate::desktop_store::resolve_settings_path(None)?;
            crate::desktop_store::load_settings_hydrated_from_path(&path)?
        }
    };
    let requested_ids: Vec<String> = req.instance_id.into_iter().collect();
    let instances = snapshot_instances(&settings, &requested_ids, false)?;
    let instance = instances
        .into_iter()
        .next()
        .ok_or_else(|| "尚未启用可用的翻译服务，请先在设置中启用服务。".to_string())?;
    let network = network_from_value(&settings.network);
    let client = build_client(&network).map_err(|e| e.message)?;
    let cancel = Arc::new(AtomicBool::new(false));
    let mut outputs = Vec::with_capacity(req.texts.len());

    for raw in &req.texts {
        if raw.trim().is_empty() {
            outputs.push(String::new());
            continue;
        }
        if raw.chars().count() > MAX_INPUT_CHARS {
            return Err(format!(
                "单段文本超出长度限制（上限 {MAX_INPUT_CHARS} 字符）"
            ));
        }
        let prepared = content::prepare_task(content::PrepareArgs {
            experts: &settings.experts,
            glossaries: &settings.glossaries,
            expert_id: req.expert_id.as_deref(),
            glossary_ids: &req.glossary_ids,
            instance: &instance.secrets,
            text: raw,
            source_lang: &req.source_lang,
            target_lang: &req.target_lang,
            context: None,
        });
        let mut effective_secrets = instance.secrets.clone();
        content::apply_prepared_config(&mut effective_secrets, &prepared);
        let translated = translate_one(
            &client,
            &instance.kind,
            &effective_secrets,
            raw,
            &req.source_lang,
            &req.target_lang,
            &cancel,
        )
        .await
        .map_err(|err| err.message)?;
        outputs.push(translated);
    }
    Ok(outputs)
}

#[tauri::command]
pub async fn translate_image_paragraphs(
    app: AppHandle,
    request: DirectTranslateRequest,
) -> Result<Vec<String>, String> {
    translate_texts_direct(Some(&app), request).await
}

#[derive(Debug, Clone)]
pub struct ProviderTestOutcome {
    pub ok: bool,
    pub latency_ms: u64,
    pub message: String,
    pub kind: String,
    pub translated_text: Option<String>,
}

pub async fn test_provider_with_output(
    provider: Value,
    network: &NetworkSnapshot,
) -> Result<ProviderTestOutcome, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    let kind = provider
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let instance = InstanceSnapshot {
        id: provider
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("draft")
            .to_string(),
        name: provider
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("draft")
            .to_string(),
        kind: kind.clone(),
        config: provider.clone(),
        secrets: provider,
        prepared: PreparedTask::passthrough(PROVIDER_PROBE_TEXT),
        prepared_segments: Vec::new(),
        source_text: String::new(),
        source_lang: String::new(),
        target_lang: String::new(),
        segments: Vec::new(),
    };
    let network = effective_network_for_instance(network, &instance.kind, &instance.config);
    let client = build_client(&network).map_err(|error| error.message)?;
    let started = std::time::Instant::now();
    let result = translate_one(
        &client,
        &instance.kind,
        &instance.secrets,
        PROVIDER_PROBE_TEXT,
        "en",
        "zh-CN",
        &cancel,
    )
    .await;
    let latency_ms = started.elapsed().as_millis() as u64;
    match result {
        Ok(text) => Ok(ProviderTestOutcome {
            ok: true,
            latency_ms,
            message: format!("{kind} 已返回译文"),
            kind: "ok".into(),
            translated_text: Some(text),
        }),
        Err(error) => Ok(ProviderTestOutcome {
            ok: false,
            latency_ms,
            message: error.message,
            kind: error.kind,
            translated_text: None,
        }),
    }
}

#[tauri::command]
pub async fn test_provider(request: TestProviderRequest) -> Result<TestProviderResult, String> {
    let outcome = test_provider_with_output(request.provider, &request.network).await?;
    Ok(TestProviderResult {
        ok: outcome.ok,
        latency_ms: outcome.latency_ms,
        message: outcome.message,
        kind: outcome.kind,
        probe_text: PROVIDER_PROBE_TEXT.into(),
    })
}

async fn acquire_permit_with_cancel(
    limiter: &Arc<tokio::sync::Semaphore>,
    cancel: &Arc<AtomicBool>,
) -> Option<tokio::sync::OwnedSemaphorePermit> {
    if cancel.load(Ordering::SeqCst) {
        return None;
    }
    tokio::select! {
        permit = limiter.clone().acquire_owned() => {
            if cancel.load(Ordering::SeqCst) {
                drop(permit);
                None
            } else {
                permit.ok()
            }
        }
        _ = async {
            while !cancel.load(Ordering::SeqCst) {
                tokio::time::sleep(tokio::time::Duration::from_millis(20)).await;
            }
        } => {
            None
        }
    }
}

async fn run_instance(
    app: AppHandle,
    session_id: String,
    request_id: u64,
    run_id: u64,
    instance: InstanceSnapshot,
    source_text: String,
    source_lang: String,
    target_lang: String,
    network: NetworkSnapshot,
    cancel: Arc<AtomicBool>,
    bypass_cache: bool,
    limiter: Arc<tokio::sync::Semaphore>,
    segments: Vec<TranslateSegment>,
) {
    let captured = mask_config(&instance);
    let prepared = instance.prepared.clone();
    let emit = |status: &str, text: Option<String>, error: Option<NetError>, cache_hit: bool| {
        crate::external_api::record_task_progress(
            &session_id,
            &instance.id,
            status,
            text.as_deref(),
            error.as_ref().map(|item| item.message.as_str()),
        );
        let _ = app.emit(
            "translate-progress",
            TranslateProgress {
                session_id: session_id.clone(),
                request_id,
                run_id,
                instance_id: instance.id.clone(),
                instance_name: instance.name.clone(),
                instance_type: instance.kind.clone(),
                status: status.to_string(),
                text,
                error: error.as_ref().map(|item| item.message.clone()),
                error_kind: error.as_ref().map(|item| item.kind.clone()),
                captured_config: captured.clone(),
                content_note: prepared.note.clone(),
                cache_hit,
                expert_applied: prepared.expert_applied,
                terms_applied: prepared.terms_applied,
                render_markdown: prepared.render_markdown,
                chunk_index: None,
                chunk_total: None,
                chunk_id: None,
                chunk_separator: None,
                chunk_prefix: None,
            },
        );
    };

    let emit_chunk = |status: &str,
                      text: Option<String>,
                      error: Option<NetError>,
                      cache_hit: bool,
                      chunk_idx: usize,
                      chunk_total: usize,
                      chunk_id: String,
                      chunk_sep: Option<String>,
                      chunk_pfx: Option<String>| {
        crate::external_api::record_task_progress(
            &session_id,
            &instance.id,
            status,
            None,
            error.as_ref().map(|item| item.message.as_str()),
        );
        let _ = app.emit(
            "translate-progress",
            TranslateProgress {
                session_id: session_id.clone(),
                request_id,
                run_id,
                instance_id: instance.id.clone(),
                instance_name: instance.name.clone(),
                instance_type: instance.kind.clone(),
                status: status.to_string(),
                text,
                error: error.as_ref().map(|item| item.message.clone()),
                error_kind: error.as_ref().map(|item| item.kind.clone()),
                captured_config: captured.clone(),
                content_note: prepared.note.clone(),
                cache_hit,
                expert_applied: prepared.expert_applied,
                terms_applied: prepared.terms_applied,
                render_markdown: prepared.render_markdown,
                chunk_index: Some(chunk_idx),
                chunk_total: Some(chunk_total),
                chunk_id: Some(chunk_id),
                chunk_separator: chunk_sep,
                chunk_prefix: chunk_pfx,
            },
        );
    };

    emit("running", None, None, false);
    if cancel.load(Ordering::SeqCst) {
        emit(
            "error",
            None,
            Some(NetError::new("cancelled", "已取消")),
            false,
        );
        return;
    }

    if segments.is_empty() {
        let permit = match acquire_permit_with_cancel(&limiter, &cancel).await {
            Some(p) => p,
            None => {
                emit(
                    "error",
                    None,
                    Some(NetError::new("cancelled", "已取消")),
                    false,
                );
                return;
            }
        };
        if cancel.load(Ordering::SeqCst) {
            drop(permit);
            emit(
                "error",
                None,
                Some(NetError::new("cancelled", "已取消")),
                false,
            );
            return;
        }
        if !bypass_cache && !prepared.passthrough {
            if let Some(hit) = content::cache_get(&prepared.cache_material) {
                drop(permit);
                emit("success", Some(hit), None, true);
                return;
            }
        }
        let mut secrets = instance.secrets.clone();
        content::apply_prepared_config(&mut secrets, &prepared);
        let network = effective_network_for_instance(&network, &instance.kind, &instance.config);
        let client = match build_client(&network) {
            Ok(client) => client,
            Err(error) => {
                drop(permit);
                emit("error", None, Some(error), false);
                return;
            }
        };
        let endpoint = content::endpoint_of(&secrets);
        let _slot = if endpoint.is_empty() {
            None
        } else {
            content::acquire_endpoint_slot(&endpoint).await
        };
        let stream = content::adapter_supports_stream(&instance.kind)
            && instance
                .config
                .get("isStreaming")
                .and_then(Value::as_bool)
                .unwrap_or(true);
        let outcome = if stream && instance.kind == "openai" {
            openai::translate_stream(
                &client,
                &secrets,
                &source_text,
                &source_lang,
                &target_lang,
                &cancel,
                |partial| emit("running", Some(partial), None, false),
            )
            .await
        } else if stream && instance.kind != "openai" {
            ai::translate_stream(
                &instance.kind,
                &client,
                &secrets,
                &source_text,
                &source_lang,
                &target_lang,
                &cancel,
                |partial| emit("running", Some(partial), None, false),
            )
            .await
        } else {
            translate_one(
                &client,
                &instance.kind,
                &secrets,
                &source_text,
                &source_lang,
                &target_lang,
                &cancel,
            )
            .await
        };
        drop(permit);
        match outcome {
            Ok(text) => {
                if !prepared.passthrough {
                    content::cache_put(&prepared.cache_material, text.clone());
                }
                emit("success", Some(text), None, false);
            }
            Err(error) => emit("error", None, Some(error), false),
        }
    } else {
        let total_chunks = segments.len();
        if instance.prepared_segments.len() != total_chunks {
            emit(
                "error",
                None,
                Some(NetError::new(
                    "invalid_snapshot",
                    "原执行快照缺少完整的分块准备任务",
                )),
                false,
            );
            return;
        }
        let network = effective_network_for_instance(&network, &instance.kind, &instance.config);
        let client = match build_client(&network) {
            Ok(client) => client,
            Err(error) => {
                emit("error", None, Some(error), false);
                return;
            }
        };
        let endpoint = content::endpoint_of(&instance.secrets);
        let _slot = if endpoint.is_empty() {
            None
        } else {
            content::acquire_endpoint_slot(&endpoint).await
        };

        let mut segment_results: HashMap<usize, String> = HashMap::new();
        let mut all_cache_hit = true;

        for (idx, seg) in segments.iter().enumerate() {
            if cancel.load(Ordering::SeqCst) {
                emit(
                    "error",
                    None,
                    Some(NetError::new("cancelled", "已取消")),
                    false,
                );
                return;
            }

            let Some(seg_prepared) = instance.prepared_segments.get(idx).cloned() else {
                emit(
                    "error",
                    None,
                    Some(NetError::new(
                        "invalid_snapshot",
                        "原执行快照缺少当前分块准备任务",
                    )),
                    false,
                );
                return;
            };

            // Check cache for this specific segment
            if !bypass_cache && !seg_prepared.passthrough {
                if let Some(hit) = content::cache_get(&seg_prepared.cache_material) {
                    emit_chunk(
                        "running",
                        Some(hit.clone()),
                        None,
                        true,
                        seg.order,
                        total_chunks,
                        seg.id.clone(),
                        seg.separator.clone(),
                        seg.prefix.clone(),
                    );
                    segment_results.insert(seg.order, hit);
                    continue;
                }
            }

            all_cache_hit = false;

            // Wait for permit from limiter (max 3 concurrent provider requests across instances * chunks)
            let permit = match acquire_permit_with_cancel(&limiter, &cancel).await {
                Some(p) => p,
                None => {
                    emit(
                        "error",
                        None,
                        Some(NetError::new("cancelled", "已取消")),
                        false,
                    );
                    return;
                }
            };

            if cancel.load(Ordering::SeqCst) {
                drop(permit);
                emit(
                    "error",
                    None,
                    Some(NetError::new("cancelled", "已取消")),
                    false,
                );
                return;
            }

            let mut seg_secrets = instance.secrets.clone();
            content::apply_prepared_config(&mut seg_secrets, &seg_prepared);

            let outcome = translate_one(
                &client,
                &instance.kind,
                &seg_secrets,
                &seg.text,
                &source_lang,
                &target_lang,
                &cancel,
            )
            .await;

            drop(permit);

            match outcome {
                Ok(translated_text) => {
                    if !seg_prepared.passthrough {
                        content::cache_put(&seg_prepared.cache_material, translated_text.clone());
                    }
                    emit_chunk(
                        "running",
                        Some(translated_text.clone()),
                        None,
                        false,
                        seg.order,
                        total_chunks,
                        seg.id.clone(),
                        seg.separator.clone(),
                        seg.prefix.clone(),
                    );
                    segment_results.insert(seg.order, translated_text);
                }
                Err(error) => {
                    cancel.store(true, Ordering::SeqCst);
                    emit("error", None, Some(error), false);
                    return;
                }
            }
        }

        if cancel.load(Ordering::SeqCst) {
            emit(
                "error",
                None,
                Some(NetError::new("cancelled", "已取消")),
                false,
            );
            return;
        }

        // Reassemble segments strictly in order
        let mut sorted_segments = segments.clone();
        sorted_segments.sort_by_key(|s| s.order);
        let mut full_assembled = String::new();
        for seg in &sorted_segments {
            if let Some(ref pfx) = seg.prefix {
                full_assembled.push_str(pfx);
            }
            if let Some(text) = segment_results.get(&seg.order) {
                full_assembled.push_str(text);
            }
            if let Some(ref sep) = seg.separator {
                full_assembled.push_str(sep);
            }
        }

        emit("success", Some(full_assembled), None, all_cache_hit);
    }
}

pub(crate) fn effective_network_for_instance(
    base: &NetworkSnapshot,
    kind: &str,
    config: &Value,
) -> NetworkSnapshot {
    let mut network = base.clone();
    if let Some(ms) = config.get("timeoutMs").and_then(Value::as_u64) {
        network.timeout_ms = ms;
    } else if kind == "bilibili" {
        network.timeout_ms = network.timeout_ms.max(keyless::BILIBILI_MIN_TIMEOUT_MS);
    }
    network
}

async fn translate_one(
    client: &reqwest::Client,
    kind: &str,
    secrets: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    let _ = lang_map::openai_lang_label(source_lang);
    if let Some(limit) = chunk::mt_chunk_limit(kind) {
        if text.chars().count() > limit {
            let chunks = chunk::split_text_for_mt(text, limit);
            if chunks.len() > 1 || chunks.first().is_some_and(|c| c.text.len() < text.len()) {
                let mut results = Vec::with_capacity(chunks.len());
                for item in &chunks {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(NetError::new("cancelled", "已取消"));
                    }
                    if item.text.trim().is_empty() {
                        results.push(item.text.to_string());
                        continue;
                    }
                    let translated = call_provider_single(
                        kind,
                        client,
                        secrets,
                        item.text,
                        source_lang,
                        target_lang,
                        cancel,
                    )
                    .await?;
                    results.push(translated);
                }
                return Ok(chunk::join_translated_chunks(&chunks, &results));
            }
        }
    }
    call_provider_single(
        kind,
        client,
        secrets,
        text,
        source_lang,
        target_lang,
        cancel,
    )
    .await
}

async fn call_provider_single(
    kind: &str,
    client: &reqwest::Client,
    secrets: &Value,
    text: &str,
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, NetError> {
    match kind {
        "openai" => {
            openai::translate(client, secrets, text, source_lang, target_lang, cancel).await
        }
        "deepl" => deepl::translate(client, secrets, text, source_lang, target_lang, cancel).await,
        "deeplx" => {
            deeplx::translate(client, secrets, text, source_lang, target_lang, cancel).await
        }
        "baidu" => baidu::translate(client, secrets, text, source_lang, target_lang, cancel).await,
        "azure-translator" => {
            azure::translate(client, secrets, text, source_lang, target_lang, cancel).await
        }
        "google-translate" => {
            google::translate(client, secrets, text, source_lang, target_lang, cancel).await
        }
        "google-free" => {
            keyless::translate_google(client, secrets, text, source_lang, target_lang, cancel).await
        }
        "microsoft-free" => {
            keyless::translate_microsoft(client, secrets, text, source_lang, target_lang, cancel)
                .await
        }
        "bilibili" => {
            keyless::translate_bilibili(client, secrets, text, source_lang, target_lang, cancel)
                .await
        }
        "youdao" => {
            youdao::translate(client, secrets, text, source_lang, target_lang, cancel).await
        }
        "caiyun" => {
            caiyun::translate(client, secrets, text, source_lang, target_lang, cancel).await
        }
        "niutrans" => {
            niutrans::translate(client, secrets, text, source_lang, target_lang, cancel).await
        }
        "tencent-tmt" => {
            tencent::translate(client, secrets, text, source_lang, target_lang, cancel).await
        }
        "aliyun-mt" => {
            aliyun::translate(client, secrets, text, source_lang, target_lang, cancel).await
        }
        "volcengine-translate" => {
            volcengine::translate(client, secrets, text, source_lang, target_lang, cancel).await
        }
        "openai-responses" | "claude" | "gemini" | "azure-openai" | "ollama" | "qwen-mt"
        | "hunyuan-mt" => {
            ai::translate(
                kind,
                client,
                secrets,
                text,
                source_lang,
                target_lang,
                cancel,
            )
            .await
        }
        other => Err(NetError::new(
            "unsupported",
            format!("{other} 适配器尚未实现"),
        )),
    }
}

fn snapshot_instances(
    settings: &DesktopSettings,
    ids: &[String],
    keep_disabled: bool,
) -> Result<Vec<InstanceSnapshot>, String> {
    let Some(items) = settings.providers.as_array() else {
        return Ok(Vec::new());
    };
    let selected: Vec<Value> = if ids.is_empty() {
        items
            .iter()
            .filter(|item| {
                item.get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            })
            .cloned()
            .collect()
    } else {
        ids.iter()
            .filter_map(|id| {
                items
                    .iter()
                    .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
                    .cloned()
            })
            .filter(|item| {
                keep_disabled
                    || item
                        .get("enabled")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
            })
            .collect()
    };
    Ok(selected
        .into_iter()
        .filter_map(|item| {
            let id = item.get("id").and_then(Value::as_str)?.to_string();
            Some(InstanceSnapshot {
                id: id.clone(),
                name: item
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(&id)
                    .to_string(),
                kind: item
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                config: item.clone(),
                secrets: item,
                prepared: PreparedTask::passthrough(""),
                prepared_segments: Vec::new(),
                source_text: String::new(),
                source_lang: String::new(),
                target_lang: String::new(),
                segments: Vec::new(),
            })
        })
        .collect())
}

fn mask_config(instance: &InstanceSnapshot) -> Value {
    let cfg = &instance.config;
    match instance.kind.as_str() {
        "openai" => json!({
            "type": "openai",
            "name": instance.name,
            "model": cfg.get("model"),
            "baseUrl": cfg.get("baseUrl"),
            "hasKey": !cfg.get("apiKey").and_then(Value::as_str).unwrap_or("").is_empty(),
            "temperature": cfg.get("temperature"),
            "topP": cfg.get("topP"),
        }),
        "deepl" => json!({
            "type": "deepl",
            "name": instance.name,
            "apiType": cfg.get("apiType"),
            "hasKey": !cfg.get("authKey").and_then(Value::as_str).unwrap_or("").is_empty(),
        }),
        "deeplx" => json!({
            "type": "deeplx",
            "name": instance.name,
            "endpoint": cfg.get("endpoint"),
            "hasKey": !cfg.get("apiKey").and_then(Value::as_str).unwrap_or("").trim().is_empty(),
        }),
        "baidu" => json!({
            "type": "baidu",
            "name": instance.name,
            "domain": cfg.get("domain"),
            "hasKey": !cfg.get("secretKey").and_then(Value::as_str).unwrap_or("").is_empty(),
        }),
        "azure-translator" => json!({
            "type": "azure-translator",
            "name": instance.name,
            "region": cfg.get("region"),
            "endpoint": cfg.get("endpoint"),
            "hasKey": !cfg.get("apiKey").and_then(Value::as_str).unwrap_or("").is_empty(),
        }),
        "google-translate" => json!({
            "type": "google-translate",
            "name": instance.name,
            "endpoint": cfg.get("endpoint"),
            "hasKey": !cfg.get("apiKey").and_then(Value::as_str).unwrap_or("").is_empty(),
        }),
        "google-free" => json!({
            "type": "google-free",
            "name": instance.name,
            "hasKey": true,
        }),
        "microsoft-free" => json!({
            "type": "microsoft-free",
            "name": instance.name,
            "hasKey": true,
        }),
        "bilibili" => json!({
            "type": "bilibili",
            "name": instance.name,
            "model": cfg.get("model"),
            "hasKey": true,
        }),
        "youdao" => json!({
            "type": "youdao",
            "name": instance.name,
            "appKey": cfg.get("appKey"),
            "apiEndpoint": cfg.get("apiEndpoint"),
            "hasKey": !cfg.get("secretKey").and_then(Value::as_str).unwrap_or("").is_empty(),
        }),
        "caiyun" => json!({
            "type": "caiyun",
            "name": instance.name,
            "hasKey": !cfg.get("apiKey").and_then(Value::as_str).unwrap_or("").is_empty(),
        }),
        "niutrans" => json!({
            "type": "niutrans",
            "name": instance.name,
            "apiEndpoint": cfg.get("apiEndpoint"),
            "hasKey": !cfg.get("apiKey").and_then(Value::as_str).unwrap_or("").is_empty(),
        }),
        "tencent-tmt" => json!({
            "type": "tencent-tmt",
            "name": instance.name,
            "region": cfg.get("region"),
            "hasKey": !cfg.get("secretId").and_then(Value::as_str).unwrap_or("").is_empty()
                && !cfg.get("secretKey").and_then(Value::as_str).unwrap_or("").is_empty(),
        }),
        "aliyun-mt" => json!({
            "type": "aliyun-mt",
            "name": instance.name,
            "apiEndpoint": cfg.get("apiEndpoint"),
            "hasKey": !cfg.get("apiKey").and_then(Value::as_str).unwrap_or("").is_empty()
                && !cfg.get("secretKey").and_then(Value::as_str).unwrap_or("").is_empty(),
        }),
        "volcengine-translate" => json!({
            "type": "volcengine-translate",
            "name": instance.name,
            "region": cfg.get("region"),
            "hasKey": !cfg.get("apiKey").and_then(Value::as_str).unwrap_or("").is_empty()
                && !cfg.get("secretKey").and_then(Value::as_str).unwrap_or("").is_empty(),
        }),
        _ => json!({
            "type": instance.kind,
            "name": instance.name,
            "model": cfg.get("model"),
            "baseUrl": cfg.get("baseUrl").or_else(|| cfg.get("endpoint")),
            "hasKey": !cfg.get("apiKey").and_then(Value::as_str).unwrap_or("").is_empty(),
        }),
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverModelsRequest {
    pub provider: Value,
    pub network: NetworkSnapshot,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverModelsResult {
    pub ok: bool,
    pub models: Vec<String>,
    pub message: String,
}

#[tauri::command]
pub async fn discover_models(
    request: DiscoverModelsRequest,
) -> Result<DiscoverModelsResult, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    let client = match build_client(&request.network) {
        Ok(client) => client,
        Err(error) => {
            return Ok(DiscoverModelsResult {
                ok: false,
                models: Vec::new(),
                message: error.message,
            });
        }
    };
    match ai::discover_models(&client, &request.provider, &cancel).await {
        Ok(models) => Ok(DiscoverModelsResult {
            ok: true,
            models,
            message: String::new(),
        }),
        Err(error) => Ok(DiscoverModelsResult {
            ok: false,
            models: Vec::new(),
            message: error.message,
        }),
    }
}

#[cfg(test)]
mod snapshot_tests {
    use super::*;

    fn segment(
        id: &str,
        order: usize,
        text: &str,
        separator: Option<&str>,
        prefix: Option<&str>,
        total_chunks: Option<usize>,
    ) -> TranslateSegment {
        TranslateSegment {
            id: id.into(),
            order,
            text: text.into(),
            separator: separator.map(str::to_string),
            prefix: prefix.map(str::to_string),
            total_chunks,
        }
    }

    #[test]
    fn segment_validation_rejects_fake_missing_and_duplicate_chunks() {
        assert!(validate_translation_input(
            "original",
            &[segment("fake", 0, "changed", None, None, Some(1))]
        )
        .is_err());
        assert!(validate_translation_input(
            "first\nsecond",
            &[segment("second", 1, "second", None, None, Some(2))]
        )
        .is_err());
        assert!(validate_translation_input(
            "first\nsecond",
            &[
                segment("same", 0, "first", Some("\n"), None, Some(2)),
                segment("same", 1, "second", None, None, Some(2)),
            ]
        )
        .is_err());
    }

    #[test]
    fn segment_validation_counts_unicode_code_points_and_preserves_crlf() {
        let too_long = "界".repeat(MAX_SEGMENT_CHARS + 1);
        assert!(validate_translation_input(
            &too_long,
            &[segment("long", 0, &too_long, None, None, Some(1))]
        )
        .is_err());

        let source = "  头\r\n尾  ";
        let chunks = vec![
            segment("first", 0, "头", Some("\r\n"), Some("  "), Some(2)),
            segment("second", 1, "尾", Some("  "), None, Some(2)),
        ];
        let ordered = validate_translation_input(source, &chunks).unwrap();
        assert_eq!(ordered[0].separator.as_deref(), Some("\r\n"));
        assert_eq!(ordered[1].separator.as_deref(), Some("  "));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn production_limiter_caps_concurrent_acquires_and_cancels_waiters() {
        use std::sync::atomic::AtomicUsize;
        use tokio::time::{sleep, Duration};

        let limiter = Arc::new(tokio::sync::Semaphore::new(3));
        let cancel = Arc::new(AtomicBool::new(false));
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let mut tasks = Vec::new();
        for _ in 0..8 {
            let limiter = limiter.clone();
            let cancel = cancel.clone();
            let active = active.clone();
            let max_active = max_active.clone();
            tasks.push(tokio::spawn(async move {
                let permit = acquire_permit_with_cancel(&limiter, &cancel)
                    .await
                    .expect("permit");
                let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                let mut previous = max_active.load(Ordering::SeqCst);
                while now > previous {
                    match max_active.compare_exchange(
                        previous,
                        now,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    ) {
                        Ok(_) => break,
                        Err(observed) => previous = observed,
                    }
                }
                sleep(Duration::from_millis(10)).await;
                active.fetch_sub(1, Ordering::SeqCst);
                drop(permit);
            }));
        }
        for task in tasks {
            task.await.unwrap();
        }
        assert!(max_active.load(Ordering::SeqCst) <= 3);

        let held = limiter.clone().acquire_many_owned(3).await.unwrap();
        let waiter_limiter = limiter.clone();
        let waiter_cancel = cancel.clone();
        let waiter = tokio::spawn(async move {
            acquire_permit_with_cancel(&waiter_limiter, &waiter_cancel).await
        });
        sleep(Duration::from_millis(25)).await;
        cancel.store(true, Ordering::SeqCst);
        assert!(waiter.await.unwrap().is_none());
        drop(held);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn provider_probe_sends_fixed_sentence_through_real_command() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::time::{Duration, Instant};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let worker = std::thread::spawn(move || {
            let until = Instant::now() + Duration::from_secs(3);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < until =>
                    {
                        std::thread::sleep(Duration::from_millis(5))
                    }
                    Err(error) => panic!("controlled server accept: {error}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut request = Vec::new();
            let body = loop {
                let mut buffer = [0; 2048];
                let size = stream.read(&mut buffer).unwrap();
                assert!(size > 0);
                request.extend_from_slice(&buffer[..size]);
                if let Some(end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&request[..end]).to_ascii_lowercase();
                    let length: usize = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:").map(str::trim))
                        .unwrap()
                        .parse()
                        .unwrap();
                    if request.len() >= end + 4 + length {
                        break serde_json::from_slice::<Value>(&request[end + 4..end + 4 + length])
                            .unwrap();
                    }
                }
                assert!(request.len() < 16 * 1024);
            };
            let response = serde_json::to_vec(
                &json!({"choices":[{"message":{"content":"你好，世界。"},"finish_reason":"stop"}]}),
            )
            .unwrap();
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", response.len()).unwrap();
            stream.write_all(&response).unwrap();
            body
        });
        let result = test_provider(TestProviderRequest {
            provider: json!({"id":"probe-test","name":"Test","type":"openai","baseUrl":format!("http://{address}/v1"),"apiKey":"TEST-KEY","model":"test-model","isStreaming":false,"userPrompt":"{{from}}|{{to}}|{{text}}"}),
            network: NetworkSnapshot {
                proxy_mode: "direct".into(),
                proxy_url: String::new(),
                timeout_ms: 2000,
                probe_url: String::new(),
                proxy_host: String::new(),
                proxy_port: 0,
                proxy_username: String::new(),
                proxy_password: String::new(),
            },
        }).await.unwrap();
        let body = worker.join().unwrap();
        assert!(result.ok, "{}", result.message);
        assert_eq!(result.probe_text, "Hello, world.");
        let sent = body["messages"][1]["content"].as_str().unwrap();
        assert!(sent.ends_with("|Hello, world."));
        assert!(sent.starts_with("English|"));
        assert!(!sent.contains("LexHalo"));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn deeplx_probe_uses_standard_endpoint_and_token() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::time::{Duration, Instant};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let worker = std::thread::spawn(move || {
            let until = Instant::now() + Duration::from_secs(3);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < until =>
                    {
                        std::thread::sleep(Duration::from_millis(5))
                    }
                    Err(error) => panic!("controlled server accept: {error}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut request = Vec::new();
            let body = loop {
                let mut buffer = [0; 2048];
                let size = stream.read(&mut buffer).unwrap();
                assert!(size > 0);
                request.extend_from_slice(&buffer[..size]);
                if let Some(end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&request[..end]).to_ascii_lowercase();
                    assert!(headers.contains("authorization: bearer deeplx-token"));
                    let length: usize = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:").map(str::trim))
                        .unwrap()
                        .parse()
                        .unwrap();
                    if request.len() >= end + 4 + length {
                        break serde_json::from_slice::<Value>(&request[end + 4..end + 4 + length])
                            .unwrap();
                    }
                }
                assert!(request.len() < 16 * 1024);
            };
            let response = r#"{"code":200,"data":"你好，世界。"}"#.as_bytes();
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                response.len()
            )
            .unwrap();
            stream.write_all(response).unwrap();
            body
        });

        let result = test_provider(TestProviderRequest {
            provider: json!({
                "id": "deeplx-probe",
                "name": "DeepLX",
                "type": "deeplx",
                "endpoint": format!("http://{address}/translate"),
                "apiKey": "deeplx-token"
            }),
            network: NetworkSnapshot {
                proxy_mode: "direct".into(),
                timeout_ms: 2000,
                ..NetworkSnapshot::default()
            },
        })
        .await
        .unwrap();
        let body = worker.join().unwrap();
        assert!(result.ok, "{}", result.message);
        assert_eq!(body["text"], "Hello, world.");
        assert_eq!(body["source_lang"], "EN");
        assert_eq!(body["target_lang"], "ZH-HANS");
    }

    fn dummy(id: &str) -> InstanceSnapshot {
        InstanceSnapshot {
            id: id.into(),
            name: id.into(),
            kind: "openai".into(),
            config: json!({ "id": id, "apiKey": "secret" }),
            secrets: json!({ "id": id, "apiKey": "secret" }),
            prepared: PreparedTask::passthrough(""),
            prepared_segments: Vec::new(),
            source_text: String::new(),
            source_lang: String::new(),
            target_lang: String::new(),
            segments: Vec::new(),
        }
    }

    fn reset() {
        if let Ok(mut map) = start_snapshots().lock() {
            map.clear();
        }
    }

    #[test]
    fn manual_only_prepare_freezes_without_scheduling_any_instance() {
        let _guard = snapshot_test_lock();
        reset();
        let settings = DesktopSettings {
            providers: json!([{"id":"manual","name":"Manual","type":"openai","enabled":true,"requestMode":"manual","model":"m","baseUrl":"https://example.test/v1","apiKey":"fake"}]),
            experts: json!([]),
            glossaries: json!([]),
            ..Default::default()
        };
        let request: StartTranslateRequest = serde_json::from_value(json!({
            "sessionId":"manual-only", "requestId":1, "runId":1, "sourceText":"original", "sourceLang":"en", "targetLang":"zh-CN", "instanceIds":[], "freezeInstanceIds":["manual"]
        })).unwrap();
        let (runnable, _) = prepare_fresh_start(&settings, &request, "original").unwrap();
        assert!(
            runnable.is_empty(),
            "freezing must not execute an on-demand instance"
        );
        let (frozen, _) = load_start_snapshots("manual-only", 1, &["manual".into()]).unwrap();
        assert_eq!(frozen[0].prepared.source_text, "original");
        assert_eq!(frozen[0].secrets["model"], "m");
        reset();
    }

    fn snapshot_test_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        LOCK.lock().unwrap_or_else(|error| error.into_inner())
    }

    #[test]
    fn failed_attempt_keeps_snapshot_for_retry() {
        let _guard = snapshot_test_lock();
        reset();
        remember_start_snapshots(
            "s",
            1,
            &[dummy("a")],
            &NetworkSnapshot::default(),
            &json!([]),
            &json!([]),
            None,
            &[],
        )
        .unwrap();
        retire_start_snapshots("other", 1, Some("a"));
        let (loaded, _) = load_start_snapshots("s", 1, &["a".into()]).unwrap();
        assert_eq!(loaded[0].id, "a");
        reset();
    }

    #[test]
    fn old_run_retire_does_not_drop_shared_retry_snapshot() {
        let _guard = snapshot_test_lock();
        reset();
        remember_start_snapshots(
            "s",
            9,
            &[dummy("a")],
            &NetworkSnapshot::default(),
            &json!([]),
            &json!([]),
            None,
            &[],
        )
        .unwrap();
        let _ = load_start_snapshots("s", 9, &["a".into()]).unwrap();
        retire_start_snapshots("s", 8, Some("a"));
        assert!(load_start_snapshots("s", 9, &["a".into()]).is_ok());
        reset();
    }

    #[test]
    fn oversized_request_does_not_cache_before_refusal() {
        let _guard = snapshot_test_lock();
        reset();
        let oversized: Vec<_> = (0..MAX_START_SNAPSHOTS + 1)
            .map(|index| dummy(&format!("i{index}")))
            .collect();
        assert!(remember_start_snapshots(
            "s",
            1,
            &oversized,
            &NetworkSnapshot::default(),
            &json!([]),
            &json!([]),
            None,
            &[]
        )
        .is_err());
        assert!(load_start_snapshots("s", 1, &["i0".into()]).is_err());
        reset();
    }

    #[test]
    fn config_snapshot_translates_current_source_while_preserving_retry_snapshot() {
        let _guard = snapshot_test_lock();
        reset();
        let settings = DesktopSettings {
            providers: json!([{
                "id": "p1",
                "name": "Provider1",
                "type": "openai",
                "enabled": true,
                "model": "gpt-4o-mini",
                "baseUrl": "https://example.test/v1",
                "apiKey": "fake-secret"
            }]),
            experts: json!([{
                "id": "exp1",
                "name": "Tech",
                "enabled": true,
                "systemPrompt": "You are a tech translator",
                "userPrompt": "{{text}}",
                "scope": "all"
            }]),
            glossaries: json!([{
                "id": "g1",
                "name": "Glossary",
                "enabled": true,
                "entries": [{ "source": "World", "target": "世界", "sourceLang": "en", "targetLang": "zh-CN" }]
            }]),
            ..Default::default()
        };
        let request1: StartTranslateRequest = serde_json::from_value(json!({
            "sessionId": "sub-session-1",
            "requestId": 1,
            "runId": 1,
            "sourceText": "Hello",
            "sourceLang": "en",
            "targetLang": "zh-CN",
            "instanceIds": ["p1"],
            "expertId": "exp1",
            "glossaryIds": ["g1"]
        }))
        .unwrap();
        let (first_instances, _) = prepare_fresh_start(&settings, &request1, "Hello").unwrap();
        assert_eq!(first_instances[0].source_text, "Hello");
        assert_eq!(first_instances[0].prepared.source_text, "Hello");
        assert_eq!(first_instances[0].secrets["model"], "gpt-4o-mini");
        assert_eq!(first_instances[0].source_lang, "en");
        assert_eq!(first_instances[0].target_lang, "zh-CN");

        let request2: StartTranslateRequest = serde_json::from_value(json!({
            "sessionId": "sub-session-1",
            "requestId": 1,
            "runId": 2,
            "sourceText": "World",
            "sourceLang": "en",
            "targetLang": "zh-CN",
            "instanceIds": ["p1"],
            "useConfigSnapshot": true
        }))
        .unwrap();

        let (config_instances, _) = prepare_config_start(
            &request2.session_id,
            request2.request_id,
            &request2.instance_ids,
            &request2.source_text,
            &request2.segments,
        )
        .unwrap();

        assert_eq!(config_instances.len(), 1);
        assert_eq!(config_instances[0].source_text, "World");
        assert_eq!(config_instances[0].prepared.source_text, "World");
        assert_eq!(
            config_instances[0].secrets["model"],
            first_instances[0].secrets["model"]
        );
        assert_eq!(
            config_instances[0].source_lang,
            first_instances[0].source_lang
        );
        assert_eq!(
            config_instances[0].target_lang,
            first_instances[0].target_lang
        );
        assert!(config_instances[0].prepared.expert_applied);
        assert!(config_instances[0].prepared.terms_applied);

        let (retry_instances, _) =
            load_start_snapshots("sub-session-1", 1, &["p1".into()]).unwrap();
        assert_eq!(retry_instances.len(), 1);
        assert_eq!(retry_instances[0].source_text, "Hello");
        assert_eq!(retry_instances[0].prepared.source_text, "Hello");

        reset();
    }

    #[test]
    fn chunked_prepare_freezes_independent_segment_prepared_tasks() {
        let _guard = snapshot_test_lock();
        reset();
        let settings = DesktopSettings {
            providers: json!([{"id":"p1","name":"Provider1","type":"openai","enabled":true,"model":"m","baseUrl":"https://example.test/v1","apiKey":"fake"}]),
            experts: json!([]),
            glossaries: json!([]),
            ..Default::default()
        };
        let request: StartTranslateRequest = serde_json::from_value(json!({
            "sessionId":"chunk-sess",
            "requestId":1,
            "runId":1,
            "sourceText":"Segment one\nSegment two",
            "sourceLang":"en",
            "targetLang":"zh-CN",
            "instanceIds":["p1"],
            "segments":[
                { "id": "chunk-0", "order": 0, "text": "Segment one", "separator": "\n", "totalChunks": 2 },
                { "id": "chunk-1", "order": 1, "text": "Segment two", "totalChunks": 2 }
            ]
        })).unwrap();
        let (instances, _) =
            prepare_fresh_start(&settings, &request, "Segment one\nSegment two").unwrap();
        assert_eq!(instances.len(), 1);
        assert_eq!(instances[0].prepared_segments.len(), 2);
        assert_eq!(instances[0].prepared_segments[0].source_text, "Segment one");
        assert_eq!(instances[0].prepared_segments[1].source_text, "Segment two");
        assert_eq!(instances[0].source_text, "Segment one\nSegment two");
        assert_eq!(instances[0].source_lang, "en");
        assert_eq!(instances[0].target_lang, "zh-CN");
        assert_eq!(instances[0].segments.len(), 2);
        assert_ne!(
            instances[0].prepared_segments[0].cache_material,
            instances[0].prepared_segments[1].cache_material
        );

        let (frozen, _) = load_start_snapshots("chunk-sess", 1, &["p1".into()]).unwrap();
        assert_eq!(frozen[0].prepared_segments.len(), 2);
        assert_eq!(frozen[0].prepared_segments[0].source_text, "Segment one");
        assert_eq!(frozen[0].prepared_segments[1].source_text, "Segment two");
        assert_eq!(frozen[0].segments[0].separator.as_deref(), Some("\n"));
        reset();
    }

    #[test]
    fn mask_config_for_signed_traditional_adapters() {
        let make_instance = |kind: &str, cfg: Value| -> InstanceSnapshot {
            InstanceSnapshot {
                id: "inst-1".into(),
                name: "Test Name".into(),
                kind: kind.into(),
                config: cfg.clone(),
                secrets: cfg,
                prepared: PreparedTask::passthrough(""),
                prepared_segments: Vec::new(),
                source_text: String::new(),
                source_lang: String::new(),
                target_lang: String::new(),
                segments: Vec::new(),
            }
        };

        // 1. tencent-tmt
        let tmt_cfg = json!({
            "type": "tencent-tmt",
            "secretId": "AKID_SECRET_123",
            "secretKey": "SECRET_KEY_PRIVATE_456",
            "region": "ap-guangzhou"
        });
        let tmt_masked = mask_config(&make_instance("tencent-tmt", tmt_cfg));
        assert_eq!(tmt_masked["type"], "tencent-tmt");
        assert_eq!(tmt_masked["name"], "Test Name");
        assert_eq!(tmt_masked["region"], "ap-guangzhou");
        assert_eq!(tmt_masked["hasKey"], true);
        assert!(tmt_masked.get("secretId").is_none());
        assert!(tmt_masked.get("secretKey").is_none());

        // 2. aliyun-mt
        let aliyun_cfg = json!({
            "type": "aliyun-mt",
            "apiKey": "LTAI_AK_123",
            "secretKey": "ALIBABA_SECRET_456",
            "apiEndpoint": "https://mt.aliyuncs.com/"
        });
        let aliyun_masked = mask_config(&make_instance("aliyun-mt", aliyun_cfg));
        assert_eq!(aliyun_masked["type"], "aliyun-mt");
        assert_eq!(aliyun_masked["hasKey"], true);
        assert_eq!(aliyun_masked["apiEndpoint"], "https://mt.aliyuncs.com/");
        assert!(aliyun_masked.get("apiKey").is_none());
        assert!(aliyun_masked.get("secretKey").is_none());

        // 3. volcengine-translate
        let volc_cfg = json!({
            "type": "volcengine-translate",
            "apiKey": "VOLC_AK_123",
            "secretKey": "VOLC_SECRET_456",
            "region": "cn-north-1"
        });
        let volc_masked = mask_config(&make_instance("volcengine-translate", volc_cfg));
        assert_eq!(volcengine_masked_has_key(&volc_masked), true);
        assert_eq!(volc_masked["region"], "cn-north-1");
        assert!(volc_masked.get("apiKey").is_none());
        assert!(volc_masked.get("secretKey").is_none());
    }

    fn volcengine_masked_has_key(val: &Value) -> bool {
        val["hasKey"].as_bool().unwrap_or(false)
    }

    #[tokio::test]
    async fn translate_one_dispatches_new_signed_adapters() {
        let client = reqwest::Client::new();
        let cancel = Arc::new(AtomicBool::new(false));

        // Missing key dispatch errors
        let empty_cfg = json!({});

        let tmt_err = translate_one(
            &client,
            "tencent-tmt",
            &empty_cfg,
            "Hello",
            "en",
            "zh-CN",
            &cancel,
        )
        .await
        .unwrap_err();
        assert_eq!(tmt_err.kind, "auth");
        assert!(tmt_err.message.contains("腾讯云"));

        let ali_err = translate_one(
            &client,
            "aliyun-mt",
            &empty_cfg,
            "Hello",
            "en",
            "zh-CN",
            &cancel,
        )
        .await
        .unwrap_err();
        assert_eq!(ali_err.kind, "auth");
        assert!(ali_err.message.contains("阿里云"));

        let volc_err = translate_one(
            &client,
            "volcengine-translate",
            &empty_cfg,
            "Hello",
            "en",
            "zh-CN",
            &cancel,
        )
        .await
        .unwrap_err();
        assert_eq!(volc_err.kind, "auth");
        assert!(volc_err.message.contains("火山引擎"));
    }

    async fn browser_exec_test_lock() -> tokio::sync::MutexGuard<'static, ()> {
        static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
            .lock()
            .await
    }

    struct ExecGuard;
    impl Drop for ExecGuard {
        fn drop(&mut self) {
            set_test_segment_executor(None);
        }
    }

    fn make_openai_batch(
        tag: &str,
        context: Option<&str>,
        segs: Vec<(&str, &str)>,
    ) -> BrowserPreparedBatch {
        let settings = DesktopSettings {
            providers: json!([{
                "id": "p-batch",
                "name": "BatchOpenAI",
                "type": "openai",
                "enabled": true,
                "model": "gpt-4o-mini",
                "baseUrl": "https://example.test/v1",
                "apiKey": "fake"
            }]),
            experts: json!([]),
            glossaries: json!([]),
            ..Default::default()
        };
        let input = segs
            .into_iter()
            .map(|(id, text)| (id.to_string(), format!("{tag}:{text}"), 1))
            .collect();
        prepare_browser_batch(
            &settings,
            "p-batch",
            "en",
            "zh-CN",
            None,
            &[],
            context,
            false,
            input,
        )
        .unwrap()
    }

    async fn run_batch_and_collect(
        batch: BrowserPreparedBatch,
    ) -> HashMap<String, (String, Option<String>)> {
        let jobs = Arc::new(TranslateJobs::default());
        let expected = batch.segments.len();
        let results = Arc::new(Mutex::new(HashMap::new()));
        let notify = Arc::new(tokio::sync::Notify::new());
        let results_cb = results.clone();
        let notify_cb = notify.clone();
        spawn_browser_batch(
            jobs,
            format!("test-{}", expected),
            batch,
            move |id, status, text, err| {
                if matches!(status, "done" | "error" | "cancelled") {
                    let mut guard = results_cb.lock().unwrap();
                    guard.insert(
                        id.to_string(),
                        (
                            status.to_string(),
                            text.map(str::to_string).or_else(|| err.map(str::to_string)),
                        ),
                    );
                    if guard.len() >= expected {
                        notify_cb.notify_one();
                    }
                }
            },
        )
        .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if results.lock().unwrap().len() >= expected {
                    break;
                }
                notify.notified().await;
            }
        })
        .await
        .unwrap();
        let out = results.lock().unwrap().clone();
        out
    }

    #[tokio::test]
    async fn browser_batch_merges_llm_segments_and_caches_individually() {
        let _lock = browser_exec_test_lock().await;
        let _guard = ExecGuard;
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let calls_cb = calls.clone();
        set_test_segment_executor(Some(Arc::new(
            move |_kind, _secrets, text, _sl, _tl, _cancel| {
                calls_cb.fetch_add(1, Ordering::SeqCst);
                if text.contains("<lh-seg id=\"0\">") {
                    Ok("<lh-seg id=\"0\">译文零</lh-seg>\n<lh-seg id=\"1\">译文一</lh-seg>\n<lh-seg id=\"2\">译文二</lh-seg>".into())
                } else {
                    Ok(format!("单条:{text}"))
                }
            },
        )));

        let batch1 = make_openai_batch(
            "merge-unique-1",
            None,
            vec![("s0", "A"), ("s1", "B"), ("s2", "C")],
        );
        let res1 = run_batch_and_collect(batch1).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            res1.get("s0"),
            Some(&("done".to_string(), Some("译文零".to_string())))
        );
        assert_eq!(
            res1.get("s1"),
            Some(&("done".to_string(), Some("译文一".to_string())))
        );
        assert_eq!(
            res1.get("s2"),
            Some(&("done".to_string(), Some("译文二".to_string())))
        );

        let batch2 = make_openai_batch(
            "merge-unique-1",
            None,
            vec![("s0", "A"), ("s1", "B"), ("s2", "C")],
        );
        let res2 = run_batch_and_collect(batch2).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            res2.get("s0"),
            Some(&("done".to_string(), Some("译文零".to_string())))
        );
    }

    #[tokio::test]
    async fn browser_batch_falls_back_to_single_on_malformed_llm_output() {
        let _lock = browser_exec_test_lock().await;
        let _guard = ExecGuard;
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let calls_cb = calls.clone();
        set_test_segment_executor(Some(Arc::new(
            move |_kind, _secrets, text, _sl, _tl, _cancel| {
                calls_cb.fetch_add(1, Ordering::SeqCst);
                if text.contains("<lh-seg") {
                    Ok("malformed unparseable output".into())
                } else {
                    Ok(format!("单段:{text}"))
                }
            },
        )));

        let batch = make_openai_batch("fallback-unique-2", None, vec![("s0", "X"), ("s1", "Y")]);
        let res = run_batch_and_collect(batch).await;
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert_eq!(
            res.get("s0"),
            Some(&(
                "done".to_string(),
                Some("单段:fallback-unique-2:X".to_string())
            ))
        );
        assert_eq!(
            res.get("s1"),
            Some(&(
                "done".to_string(),
                Some("单段:fallback-unique-2:Y".to_string())
            ))
        );
    }

    #[tokio::test]
    async fn browser_batch_retries_429_rate_limit_and_cancels_cleanly_during_backoff() {
        let _lock = browser_exec_test_lock().await;
        let _guard = ExecGuard;
        let attempts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let attempts_cb = attempts.clone();
        set_test_segment_executor(Some(Arc::new(
            move |_kind, _secrets, text, _sl, _tl, _cancel| {
                let n = attempts_cb.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    Err(NetError::with_status("rate_limit", 429, "限流"))
                } else {
                    Ok(format!("重试成功:{text}"))
                }
            },
        )));

        let batch = make_openai_batch("retry-unique-3", None, vec![("s0", "One")]);
        let res = run_batch_and_collect(batch).await;
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert_eq!(
            res.get("s0"),
            Some(&(
                "done".to_string(),
                Some("重试成功:retry-unique-3:One".to_string())
            ))
        );

        set_test_segment_executor(Some(Arc::new(
            move |_kind, _secrets, _text, _sl, _tl, _cancel| {
                Err(NetError::with_status("rate_limit", 429, "限流"))
            },
        )));
        let batch_cancel = make_openai_batch("cancel-unique-4", None, vec![("s0", "Hold")]);
        let jobs = Arc::new(TranslateJobs::default());
        let results = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let notify = Arc::new(tokio::sync::Notify::new());
        let results_cb = results.clone();
        let notify_cb = notify.clone();
        let cancel = spawn_browser_batch(
            jobs,
            "cancel-backoff".into(),
            batch_cancel,
            move |id, status, _text, _err| {
                if matches!(status, "done" | "error" | "cancelled") {
                    results_cb
                        .lock()
                        .unwrap()
                        .push((id.to_string(), status.to_string()));
                    notify_cb.notify_one();
                }
            },
        )
        .unwrap();
        cancel.store(true, Ordering::SeqCst);
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                if !results.lock().unwrap().is_empty() {
                    break;
                }
                notify.notified().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            results.lock().unwrap()[0],
            ("s0".to_string(), "cancelled".to_string())
        );
    }

    #[tokio::test]
    async fn browser_batch_forwards_context_while_still_merging_segments() {
        let _lock = browser_exec_test_lock().await;
        let _guard = ExecGuard;
        let seen_system = Arc::new(Mutex::new(String::new()));
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen_cb = seen_system.clone();
        let calls_cb = calls.clone();
        set_test_segment_executor(Some(Arc::new(
            move |_kind, secrets, _text, _sl, _tl, _cancel| {
                calls_cb.fetch_add(1, Ordering::SeqCst);
                *seen_cb.lock().unwrap() =
                    secrets["systemPrompt"].as_str().unwrap_or("").to_string();
                Ok("<lh-seg id=\"0\">第一段</lh-seg>\n<lh-seg id=\"1\">第二段</lh-seg>".into())
            },
        )));

        let batch = make_openai_batch(
            "ctx-unique-5",
            Some("Title: Memory Safety Guide"),
            vec![("s0", "First"), ("s1", "Second")],
        );
        let res = run_batch_and_collect(batch).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(seen_system
            .lock()
            .unwrap()
            .contains("Title: Memory Safety Guide"));
        assert_eq!(
            res.get("s0"),
            Some(&("done".to_string(), Some("第一段".to_string())))
        );
        assert_eq!(
            res.get("s1"),
            Some(&("done".to_string(), Some("第二段".to_string())))
        );
    }

    #[tokio::test]
    async fn browser_batch_redacts_secrets_before_provider_and_restores_output() {
        let _lock = browser_exec_test_lock().await;
        let _guard = ExecGuard;
        let seen_inputs = Arc::new(Mutex::new(Vec::<String>::new()));
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen_cb = seen_inputs.clone();
        let calls_cb = calls.clone();
        set_test_segment_executor(Some(Arc::new(
            move |_kind, _secrets, text, _sl, _tl, _cancel| {
                calls_cb.fetch_add(1, Ordering::SeqCst);
                seen_cb.lock().unwrap().push(text.to_string());
                Ok(text
                    .replace("Batch send to", "批量发送至")
                    .replace("Single use", "单独使用"))
            },
        )));

        let settings = DesktopSettings {
            providers: json!([{
                "id": "p-batch",
                "name": "BatchAI",
                "type": "openai",
                "enabled": true,
                "model": "gpt-4o-mini",
                "baseUrl": "https://example.test/v1",
                "apiKey": "fake"
            }]),
            experts: json!([]),
            glossaries: json!([]),
            ..Default::default()
        };

        let input = vec![
            (
                "s0".to_string(),
                "Batch send to alice.priv3@example.com".to_string(),
                1,
            ),
            (
                "s1".to_string(),
                "Single use sk-proj-secretvalue123456".to_string(),
                1,
            ),
        ];
        let batch = prepare_browser_batch(
            &settings,
            "p-batch",
            "en",
            "zh-CN",
            None,
            &[],
            None,
            true,
            input.clone(),
        )
        .unwrap();
        let res = run_batch_and_collect(batch).await;

        let captured = seen_inputs.lock().unwrap().join("\n");
        assert!(!captured.contains("alice.priv3@example.com"));
        assert!(!captured.contains("sk-proj-secretvalue123456"));
        assert!(captured.contains("LH_PRIV_0"));
        assert_eq!(
            res.get("s0"),
            Some(&(
                "done".to_string(),
                Some("批量发送至 alice.priv3@example.com".to_string())
            ))
        );
        assert_eq!(
            res.get("s1"),
            Some(&(
                "done".to_string(),
                Some("单独使用 sk-proj-secretvalue123456".to_string())
            ))
        );

        // 缓存命中时仍能按当前请求的脱敏映射还原
        let batch2 = prepare_browser_batch(
            &settings,
            "p-batch",
            "en",
            "zh-CN",
            None,
            &[],
            None,
            true,
            input,
        )
        .unwrap();
        let res2 = run_batch_and_collect(batch2).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            res2.get("s0"),
            Some(&(
                "done".to_string(),
                Some("批量发送至 alice.priv3@example.com".to_string())
            ))
        );

        // context 中的敏感字段同样先本地脱敏再注入 systemPrompt
        let batch_ctx = prepare_browser_batch(
            &settings,
            "p-batch",
            "en",
            "zh-CN",
            None,
            &[],
            Some("Account: admin@internal.example token sk-proj-ctxsecret123456"),
            true,
            vec![("c0".to_string(), "Hello context".to_string(), 1)],
        )
        .unwrap();
        let sys_ctx = &batch_ctx.segments[0].prepared.system;
        assert!(!sys_ctx.contains("admin@internal.example"));
        assert!(!sys_ctx.contains("sk-proj-ctxsecret123456"));
        assert!(sys_ctx.contains("LH_PRIV_0"));
    }

    #[test]
    fn effective_network_raises_default_timeout_floor_for_bilibili() {
        let base = NetworkSnapshot {
            timeout_ms: 5_000,
            ..NetworkSnapshot::default()
        };
        let bili_default = effective_network_for_instance(&base, "bilibili", &json!({}));
        assert_eq!(bili_default.timeout_ms, 30_000);

        let bili_explicit =
            effective_network_for_instance(&base, "bilibili", &json!({ "timeoutMs": 12_000 }));
        assert_eq!(bili_explicit.timeout_ms, 12_000);

        let google = effective_network_for_instance(&base, "google-free", &json!({}));
        assert_eq!(google.timeout_ms, 5_000);
    }
}
