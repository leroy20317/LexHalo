use super::dto::{
    BrowserSegmentResult, BrowserTaskAccepted, BrowserTaskCancelled, BrowserTaskSnapshot,
    BrowserTranslationRequest, SegmentStatus, TaskState, MAX_ACTIVE_PAGE_BATCHES, MAX_PAGE_CHARS,
    MAX_PAGE_SEGMENTS, MAX_REQUEST_BYTES, MAX_SEGMENT_CHARS, MAX_TASK_PAGE_SEGMENTS,
};
use super::settings::BrowserHttpError;
use crate::desktop_store::{
    current_revision_generation, load_settings_hydrated_from_path, lock_settings_io,
};
use crate::translate::{
    cancel_browser_job, prepare_browser_batch, shared_translate_jobs, spawn_browser_batch,
};
use base64::Engine;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::AppHandle;

const TASK_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_TASK_LEDGER_ENTRIES: usize = 200;
const MAX_GLOBAL_ACTIVE_TASKS: usize = 8;

static BROWSER_TASK_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug)]
struct SegmentEntry {
    id: String,
    text_version: i64,
    status: SegmentStatus,
    text: Option<String>,
    error: Option<String>,
    updated_seq: u64,
}

impl SegmentEntry {
    fn to_dto(&self) -> BrowserSegmentResult {
        BrowserSegmentResult {
            id: self.id.clone(),
            text_version: self.text_version,
            status: self.status,
            text: self.text.clone(),
            error: self.error.clone(),
        }
    }

    fn is_terminal(&self) -> bool {
        matches!(
            self.status,
            SegmentStatus::Done | SegmentStatus::Error | SegmentStatus::Cancelled
        )
    }
}

#[derive(Clone)]
struct BrowserTaskEntry {
    task_id: String,
    generation: String,
    connection_id: String,
    page_session_id: String,
    document_id: String,
    request_id: String,
    payload_hash: String,
    state: TaskState,
    segments: Vec<SegmentEntry>,
    total_chars: usize,
    seq: u64,
    cancel: Arc<AtomicBool>,
    created_at: Instant,
}

impl BrowserTaskEntry {
    fn is_active(&self) -> bool {
        matches!(self.state, TaskState::Pending | TaskState::Running)
    }

    fn recompute_state(&mut self) {
        if self.state == TaskState::Cancelled {
            return;
        }
        let any_pending_or_running = self
            .segments
            .iter()
            .any(|s| matches!(s.status, SegmentStatus::Pending | SegmentStatus::Running));
        if any_pending_or_running {
            let any_started = self
                .segments
                .iter()
                .any(|s| s.status != SegmentStatus::Pending);
            self.state = if any_started {
                TaskState::Running
            } else {
                TaskState::Pending
            };
            return;
        }
        if self
            .segments
            .iter()
            .all(|s| s.status == SegmentStatus::Cancelled)
        {
            self.state = TaskState::Cancelled;
        } else if self
            .segments
            .iter()
            .any(|s| s.status == SegmentStatus::Done)
        {
            self.state = TaskState::Done;
        } else {
            self.state = TaskState::Error;
        }
    }
}

struct TaskLedger {
    by_id: HashMap<String, BrowserTaskEntry>,
    by_request: HashMap<(String, String), String>,
}

static TASK_STORE: OnceLock<Mutex<TaskLedger>> = OnceLock::new();

fn task_store() -> &'static Mutex<TaskLedger> {
    TASK_STORE.get_or_init(|| {
        Mutex::new(TaskLedger {
            by_id: HashMap::new(),
            by_request: HashMap::new(),
        })
    })
}

pub fn clear_browser_tasks_for_test() {
    if let Ok(mut guard) = task_store().lock() {
        for entry in guard.by_id.values() {
            entry.cancel.store(true, Ordering::SeqCst);
        }
        guard.by_id.clear();
        guard.by_request.clear();
    }
}

fn prune_expired_tasks(ledger: &mut TaskLedger) {
    let now = Instant::now();
    let expired_ids: Vec<String> = ledger
        .by_id
        .iter()
        .filter(|(_, entry)| now.saturating_duration_since(entry.created_at) >= TASK_TTL)
        .map(|(id, _)| id.clone())
        .collect();
    for id in expired_ids {
        if let Some(removed) = ledger.by_id.remove(&id) {
            removed.cancel.store(true, Ordering::SeqCst);
            ledger
                .by_request
                .remove(&(removed.connection_id, removed.request_id));
        }
    }
    while ledger.by_id.len() >= MAX_TASK_LEDGER_ENTRIES {
        let candidate = ledger
            .by_id
            .iter()
            .filter(|(_, e)| !e.is_active())
            .min_by_key(|(_, e)| e.created_at)
            .or_else(|| ledger.by_id.iter().min_by_key(|(_, e)| e.created_at))
            .map(|(k, _)| k.clone());
        let Some(oldest_id) = candidate else { break };
        if let Some(removed) = ledger.by_id.remove(&oldest_id) {
            removed.cancel.store(true, Ordering::SeqCst);
            ledger
                .by_request
                .remove(&(removed.connection_id, removed.request_id));
        }
    }
}

fn next_browser_task_id() -> String {
    let mut rand_bytes = [0u8; 6];
    let _ = getrandom::fill(&mut rand_bytes);
    let hex: String = rand_bytes.iter().map(|b| format!("{b:02x}")).collect();
    let seq = BROWSER_TASK_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("btask-{hex}-{seq}")
}

fn canonical_request_hash(req: &BrowserTranslationRequest) -> String {
    let bytes = serde_json::to_vec(req).unwrap_or_default();
    let digest = Sha256::digest(&bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn encode_task_cursor(gen: &str, conn_id: &str, task_id: &str, seq: u64) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(format!("{gen}:{conn_id}:{task_id}:{seq}"))
}

fn decode_task_cursor(
    cursor: &str,
    expected_gen: &str,
    expected_conn: &str,
    expected_task: &str,
) -> Result<u64, BrowserHttpError> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(cursor.trim())
        .map_err(|_| BrowserHttpError::new(400, "invalid_cursor", "任务游标格式无效"))?;
    let raw = String::from_utf8(bytes)
        .map_err(|_| BrowserHttpError::new(400, "invalid_cursor", "任务游标编码无效"))?;
    let parts: Vec<&str> = raw.splitn(4, ':').collect();
    if parts.len() != 4 {
        return Err(BrowserHttpError::new(
            400,
            "invalid_cursor",
            "任务游标结构无效",
        ));
    }
    let (gen, conn_id, task_id, seq_str) = (parts[0], parts[1], parts[2], parts[3]);
    if gen != expected_gen {
        return Err(BrowserHttpError::new(
            410,
            "cursor_expired",
            "客户端已重启或世代已更换，游标已失效",
        ));
    }
    if conn_id != expected_conn {
        return Err(BrowserHttpError::new(
            403,
            "forbidden_cursor",
            "游标不属于当前连接",
        ));
    }
    if task_id != expected_task {
        return Err(BrowserHttpError::new(
            400,
            "invalid_cursor",
            "游标与当前查询的任务不匹配",
        ));
    }
    seq_str
        .parse::<u64>()
        .map_err(|_| BrowserHttpError::new(400, "invalid_cursor", "任务游标序号无效"))
}

fn validate_safe_id(value: &str, name: &str) -> Result<(), BrowserHttpError> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
    {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            format!("{name} 格式无效"),
        ));
    }
    Ok(())
}

pub fn create_browser_task_at(
    path: &Path,
    app: Option<&AppHandle>,
    connection_id: &str,
    raw_body: &str,
) -> Result<BrowserTaskAccepted, BrowserHttpError> {
    if raw_body.len() > MAX_REQUEST_BYTES {
        return Err(BrowserHttpError::new(
            413,
            "payload_too_large",
            "翻译请求超过 64 KiB 上限",
        ));
    }
    let req: BrowserTranslationRequest = serde_json::from_str(raw_body)
        .map_err(|err| BrowserHttpError::new(400, "bad_request", format!("请求格式无效：{err}")))?;
    req.validate()
        .map_err(|msg| BrowserHttpError::new(400, "bad_request", msg))?;

    validate_safe_id(&req.request_id, "requestId")?;
    validate_safe_id(&req.page_session_id, "pageSessionId")?;
    validate_safe_id(&req.document_id, "documentId")?;
    validate_safe_id(&req.instance_id, "instanceId")?;

    let mut seen_seg_ids = HashSet::with_capacity(req.segments.len());
    let mut total_chars = 0usize;
    let mut raw_segments = Vec::with_capacity(req.segments.len());
    for seg in &req.segments {
        validate_safe_id(&seg.id, "segment.id")?;
        if !seen_seg_ids.insert(seg.id.clone()) {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                "segments 中存在重复的段落 ID",
            ));
        }
        if seg.text.trim().is_empty() {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                "段落文本不能为空",
            ));
        }
        let char_count = seg.text.chars().count();
        if char_count > MAX_SEGMENT_CHARS {
            return Err(BrowserHttpError::new(
                400,
                "bad_request",
                format!("单段文本超过 {MAX_SEGMENT_CHARS} 个字符上限"),
            ));
        }
        total_chars = total_chars.saturating_add(char_count);
        raw_segments.push((seg.id.clone(), seg.text.clone(), seg.text_version));
    }
    if total_chars > MAX_PAGE_CHARS {
        return Err(BrowserHttpError::new(
            400,
            "page_quota_exceeded",
            format!("单次请求总字符数超过 {MAX_PAGE_CHARS} 上限"),
        ));
    }

    let payload_hash = canonical_request_hash(&req);
    let current_gen = current_revision_generation();

    // 先检查 requestId 幂等与配额
    {
        let mut ledger = task_store()
            .lock()
            .map_err(|_| BrowserHttpError::new(500, "internal", "任务状态存储不可用"))?;
        prune_expired_tasks(&mut ledger);

        if let Some(existing_task_id) = ledger
            .by_request
            .get(&(connection_id.to_string(), req.request_id.clone()))
            .cloned()
        {
            if let Some(existing) = ledger.by_id.get(&existing_task_id) {
                if existing.generation == current_gen {
                    if existing.payload_hash == payload_hash {
                        return Ok(BrowserTaskAccepted {
                            task_id: existing.task_id.clone(),
                            page_session_id: existing.page_session_id.clone(),
                            request_id: existing.request_id.clone(),
                        });
                    }
                    return Err(BrowserHttpError::new(
                        409,
                        "request_conflict",
                        "同一 requestId 已绑定不同的翻译请求参数",
                    ));
                }
            }
        }

        let global_active = ledger.by_id.values().filter(|e| e.is_active()).count();
        if global_active >= MAX_GLOBAL_ACTIVE_TASKS {
            return Err(BrowserHttpError::new(
                429,
                "busy",
                "客户端当前活动翻译任务已达上限，请稍后重试",
            ));
        }

        let page_active = ledger
            .by_id
            .values()
            .filter(|e| {
                e.generation == current_gen
                    && e.connection_id == connection_id
                    && e.page_session_id == req.page_session_id
                    && e.document_id == req.document_id
                    && e.is_active()
            })
            .count();
        if page_active >= MAX_ACTIVE_PAGE_BATCHES {
            return Err(BrowserHttpError::new(
                429,
                "page_batch_limit",
                format!("当前页面活动翻译批次已达上限 ({MAX_ACTIVE_PAGE_BATCHES})"),
            ));
        }

        let (page_segments_used, page_chars_used) = ledger
            .by_id
            .values()
            .filter(|e| {
                e.generation == current_gen
                    && e.connection_id == connection_id
                    && e.page_session_id == req.page_session_id
                    && e.document_id == req.document_id
                    && e.state != TaskState::Cancelled
            })
            .fold((0usize, 0usize), |(segs, chars), e| {
                (
                    segs.saturating_add(e.segments.len()),
                    chars.saturating_add(e.total_chars),
                )
            });
        if page_segments_used.saturating_add(raw_segments.len()) > MAX_PAGE_SEGMENTS {
            return Err(BrowserHttpError::new(
                429,
                "page_quota_exceeded",
                format!("当前页面累计翻译段数超过 {MAX_PAGE_SEGMENTS} 段上限"),
            ));
        }
        if page_chars_used.saturating_add(total_chars) > MAX_PAGE_CHARS {
            return Err(BrowserHttpError::new(
                429,
                "page_quota_exceeded",
                format!("当前页面累计翻译字符数超过 {MAX_PAGE_CHARS} 字符上限"),
            ));
        }
    }

    // 读取并冻结当前配置快照
    let settings = {
        let _guard =
            lock_settings_io().map_err(|msg| BrowserHttpError::new(500, "store_error", msg))?;
        load_settings_hydrated_from_path(path)
            .map_err(|msg| BrowserHttpError::new(500, "store_error", msg))?
    };

    let prepared_batch = prepare_browser_batch(
        &settings,
        &req.instance_id,
        &req.source_lang,
        &req.target_lang,
        req.expert_id.as_deref(),
        &req.glossary_ids,
        req.context.as_deref(),
        req.privacy_mask.unwrap_or(false),
        raw_segments,
    )
    .map_err(|msg| BrowserHttpError::new(400, "invalid_translation_config", msg))?;

    let task_id = next_browser_task_id();
    let initial_segments: Vec<SegmentEntry> = req
        .segments
        .iter()
        .map(|s| SegmentEntry {
            id: s.id.clone(),
            text_version: s.text_version,
            status: SegmentStatus::Pending,
            text: None,
            error: None,
            updated_seq: 1,
        })
        .collect();

    let placeholder_cancel = Arc::new(AtomicBool::new(false));
    {
        let mut ledger = task_store()
            .lock()
            .map_err(|_| BrowserHttpError::new(500, "internal", "任务状态存储不可用"))?;
        ledger.by_request.insert(
            (connection_id.to_string(), req.request_id.clone()),
            task_id.clone(),
        );
        ledger.by_id.insert(
            task_id.clone(),
            BrowserTaskEntry {
                task_id: task_id.clone(),
                generation: current_gen,
                connection_id: connection_id.to_string(),
                page_session_id: req.page_session_id.clone(),
                document_id: req.document_id.clone(),
                request_id: req.request_id.clone(),
                payload_hash,
                state: TaskState::Pending,
                segments: initial_segments,
                total_chars,
                seq: 1,
                cancel: placeholder_cancel,
                created_at: Instant::now(),
            },
        );
    }

    let jobs = shared_translate_jobs(app);
    let callback_task_id = task_id.clone();
    let spawn_result = spawn_browser_batch(
        jobs,
        task_id.clone(),
        prepared_batch,
        move |seg_id, status_str, text_opt, err_opt| {
            record_browser_segment_progress(
                &callback_task_id,
                seg_id,
                status_str,
                text_opt,
                err_opt,
            );
        },
    );

    match spawn_result {
        Ok(job_cancel) => {
            if let Ok(mut ledger) = task_store().lock() {
                if let Some(entry) = ledger.by_id.get_mut(&task_id) {
                    if entry.state == TaskState::Cancelled {
                        job_cancel.store(true, Ordering::SeqCst);
                    } else {
                        entry.cancel = job_cancel;
                    }
                }
            }
            Ok(BrowserTaskAccepted {
                task_id,
                page_session_id: req.page_session_id,
                request_id: req.request_id,
            })
        }
        Err(err) => {
            if let Ok(mut ledger) = task_store().lock() {
                ledger.by_id.remove(&task_id);
                ledger
                    .by_request
                    .remove(&(connection_id.to_string(), req.request_id));
            }
            Err(BrowserHttpError::new(429, "busy", err))
        }
    }
}

pub fn record_browser_segment_progress(
    task_id: &str,
    segment_id: &str,
    status_str: &str,
    text: Option<&str>,
    error: Option<&str>,
) {
    let next_status = match status_str {
        "running" => SegmentStatus::Running,
        "done" | "success" => SegmentStatus::Done,
        "cancelled" => SegmentStatus::Cancelled,
        _ => SegmentStatus::Error,
    };

    let Ok(mut ledger) = task_store().lock() else {
        return;
    };
    let Some(entry) = ledger.by_id.get_mut(task_id) else {
        return;
    };
    // 已取消任务绝不因迟到回包复活
    if entry.state == TaskState::Cancelled {
        return;
    }
    let Some(seg) = entry.segments.iter_mut().find(|s| s.id == segment_id) else {
        return;
    };
    // 已处于终态的段落绝不被迟到的非终态或重复回包覆盖
    if seg.is_terminal() {
        return;
    }

    entry.seq = entry.seq.saturating_add(1);
    seg.status = next_status;
    seg.updated_seq = entry.seq;
    match next_status {
        SegmentStatus::Done => {
            seg.text = text.map(str::to_string);
            seg.error = None;
        }
        SegmentStatus::Error => {
            seg.text = None;
            seg.error = Some(error.unwrap_or("翻译失败").chars().take(500).collect());
        }
        SegmentStatus::Cancelled => {
            seg.text = None;
            seg.error = None;
        }
        SegmentStatus::Running | SegmentStatus::Pending => {}
    }
    entry.recompute_state();
}

pub fn get_browser_task_snapshot(
    connection_id: &str,
    task_id: &str,
    after_cursor: Option<&str>,
) -> Result<BrowserTaskSnapshot, BrowserHttpError> {
    let trimmed_id = task_id.trim();
    validate_safe_id(trimmed_id, "taskId")?;
    let current_gen = current_revision_generation();
    let now = Instant::now();

    let mut ledger = task_store()
        .lock()
        .map_err(|_| BrowserHttpError::new(500, "internal", "任务状态存储不可用"))?;

    let Some(entry) = ledger.by_id.get(trimmed_id) else {
        return Err(BrowserHttpError::new(
            404,
            "task_not_found",
            "未找到指定的翻译任务",
        ));
    };

    if entry.generation != current_gen
        || now.saturating_duration_since(entry.created_at) >= TASK_TTL
    {
        let expired_id = trimmed_id.to_string();
        if let Some(removed) = ledger.by_id.remove(&expired_id) {
            removed.cancel.store(true, Ordering::SeqCst);
            ledger
                .by_request
                .remove(&(removed.connection_id, removed.request_id));
        }
        return Err(BrowserHttpError::new(
            410,
            "task_expired",
            "任务已过期或客户端已重启",
        ));
    }

    if entry.connection_id != connection_id {
        return Err(BrowserHttpError::new(
            403,
            "forbidden_task",
            "无权访问其他连接的翻译任务",
        ));
    }

    let min_seq = match after_cursor.filter(|s| !s.trim().is_empty()) {
        Some(c) => decode_task_cursor(c, &current_gen, connection_id, trimmed_id)?,
        None => 0,
    };

    let mut matching: Vec<&SegmentEntry> = entry
        .segments
        .iter()
        .filter(|s| s.updated_seq > min_seq)
        .collect();

    let next_seq = if matching.len() > MAX_TASK_PAGE_SEGMENTS {
        matching.sort_by_key(|s| s.updated_seq);
        matching.truncate(MAX_TASK_PAGE_SEGMENTS);
        matching.last().map(|s| s.updated_seq).unwrap_or(entry.seq)
    } else {
        entry.seq
    };

    let segments = matching.into_iter().map(SegmentEntry::to_dto).collect();
    let next_cursor = encode_task_cursor(&current_gen, connection_id, trimmed_id, next_seq);

    Ok(BrowserTaskSnapshot {
        task_id: entry.task_id.clone(),
        page_session_id: entry.page_session_id.clone(),
        document_id: entry.document_id.clone(),
        request_id: entry.request_id.clone(),
        state: entry.state,
        segments,
        next_cursor,
    })
}

pub fn cancel_browser_task(
    app: Option<&AppHandle>,
    connection_id: &str,
    task_id: &str,
) -> Result<BrowserTaskCancelled, BrowserHttpError> {
    let trimmed_id = task_id.trim();
    validate_safe_id(trimmed_id, "taskId")?;
    let current_gen = current_revision_generation();
    let now = Instant::now();

    {
        let mut ledger = task_store()
            .lock()
            .map_err(|_| BrowserHttpError::new(500, "internal", "任务状态存储不可用"))?;
        let Some(entry) = ledger.by_id.get_mut(trimmed_id) else {
            return Err(BrowserHttpError::new(
                404,
                "task_not_found",
                "未找到指定的翻译任务",
            ));
        };
        if entry.generation != current_gen
            || now.saturating_duration_since(entry.created_at) >= TASK_TTL
        {
            return Err(BrowserHttpError::new(
                410,
                "task_expired",
                "任务已过期或客户端已重启",
            ));
        }
        if entry.connection_id != connection_id {
            return Err(BrowserHttpError::new(
                403,
                "forbidden_task",
                "无权取消其他连接的翻译任务",
            ));
        }

        entry.cancel.store(true, Ordering::SeqCst);
        if entry.state != TaskState::Cancelled {
            entry.seq = entry.seq.saturating_add(1);
            let cancel_seq = entry.seq;
            for seg in &mut entry.segments {
                if !seg.is_terminal() {
                    seg.status = SegmentStatus::Cancelled;
                    seg.text = None;
                    seg.error = None;
                    seg.updated_seq = cancel_seq;
                }
            }
            entry.state = TaskState::Cancelled;
        }
    }

    let jobs = shared_translate_jobs(app);
    cancel_browser_job(&jobs, trimmed_id);

    Ok(BrowserTaskCancelled {
        task_id: trimmed_id.to_string(),
        state: "cancelled".to_string(),
    })
}

pub fn cancel_tasks_for_connection(connection_id: &str) {
    let mut cancelled_ids = Vec::new();
    if let Ok(mut ledger) = task_store().lock() {
        for (id, entry) in ledger.by_id.iter_mut() {
            if entry.connection_id == connection_id && entry.state != TaskState::Cancelled {
                entry.cancel.store(true, Ordering::SeqCst);
                entry.seq = entry.seq.saturating_add(1);
                let seq = entry.seq;
                for seg in &mut entry.segments {
                    if !seg.is_terminal() {
                        seg.status = SegmentStatus::Cancelled;
                        seg.text = None;
                        seg.error = None;
                        seg.updated_seq = seq;
                    }
                }
                entry.state = TaskState::Cancelled;
                cancelled_ids.push(id.clone());
            }
        }
    }
    let jobs = shared_translate_jobs(None);
    for id in cancelled_ids {
        cancel_browser_job(&jobs, &id);
    }
}
