use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::Semaphore;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct TranslateJobKey {
    pub session: String,
    pub request: u64,
    pub run: u64,
    pub instance: String,
}

struct JobSlot {
    cancel: Arc<AtomicBool>,
    generation: u64,
}

struct JobsInner {
    by_key: HashMap<TranslateJobKey, Vec<JobSlot>>,
    shutting_down: bool,
}

pub struct TranslateJobs {
    inner: Mutex<JobsInner>,
    limiter: Arc<Semaphore>,
    next_generation: AtomicU64,
}

impl Default for TranslateJobs {
    fn default() -> Self {
        Self {
            inner: Mutex::new(JobsInner {
                by_key: HashMap::new(),
                shutting_down: false,
            }),
            limiter: Arc::new(Semaphore::new(MAX_ACTIVE_JOBS)),
            next_generation: AtomicU64::new(1),
        }
    }
}

pub const MAX_ACTIVE_JOBS: usize = 3;
pub const MAX_TOTAL_JOBS: usize = 8;

pub fn limiter(jobs: &TranslateJobs) -> Arc<Semaphore> {
    jobs.limiter.clone()
}

pub fn active_count(jobs: &TranslateJobs) -> usize {
    jobs.inner
        .lock()
        .map(|inner| inner.by_key.values().map(Vec::len).sum())
        .unwrap_or(0)
}

pub fn shutting_down(jobs: &TranslateJobs) -> bool {
    jobs.inner
        .lock()
        .map(|inner| inner.shutting_down)
        .unwrap_or(true)
}

pub fn begin_shutdown(jobs: &TranslateJobs) {
    if let Ok(mut inner) = jobs.inner.lock() {
        inner.shutting_down = true;
        for slots in inner.by_key.values() {
            for slot in slots {
                slot.cancel.store(true, Ordering::SeqCst);
            }
        }
    }
}

fn cancel_matching(inner: &mut JobsInner, key: &TranslateJobKey) {
    for (existing, slots) in inner.by_key.iter() {
        let same_task = existing.session == key.session
            && existing.request == key.request
            && existing.instance == key.instance;
        if existing == key || (same_task && existing.run != key.run) {
            for slot in slots {
                slot.cancel.store(true, Ordering::SeqCst);
            }
        }
    }
}

pub fn register_job(
    jobs: &TranslateJobs,
    key: TranslateJobKey,
) -> Result<(Arc<AtomicBool>, u64), String> {
    let flag = Arc::new(AtomicBool::new(false));
    let generation = jobs.next_generation.fetch_add(1, Ordering::SeqCst);
    let mut inner = jobs
        .inner
        .lock()
        .map_err(|_| "无法登记翻译任务".to_string())?;
    if inner.shutting_down {
        return Err("应用正在退出，已拒绝新的翻译任务".into());
    }
    cancel_matching(&mut inner, &key);
    inner.by_key.entry(key).or_default().push(JobSlot {
        cancel: flag.clone(),
        generation,
    });
    Ok((flag, generation))
}

pub fn finish_job(jobs: &TranslateJobs, key: &TranslateJobKey, generation: u64) {
    if let Ok(mut inner) = jobs.inner.lock() {
        if let Some(slots) = inner.by_key.get_mut(key) {
            slots.retain(|slot| slot.generation != generation);
            if slots.is_empty() {
                inner.by_key.remove(key);
            }
        }
    }
}

pub fn cancel_jobs(
    jobs: &TranslateJobs,
    session: &str,
    request: u64,
    run: Option<u64>,
    instance: Option<&str>,
) {
    if let Ok(inner) = jobs.inner.lock() {
        for (key, slots) in inner.by_key.iter() {
            let same_session = key.session == session && key.request == request;
            let same_run = run.map(|value| key.run == value).unwrap_or(true);
            let same_instance = instance.map(|value| key.instance == value).unwrap_or(true);
            if same_session && same_run && same_instance {
                for slot in slots {
                    slot.cancel.store(true, Ordering::SeqCst);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(run: u64) -> TranslateJobKey {
        TranslateJobKey {
            session: "s".into(),
            request: 1,
            run,
            instance: "a".into(),
        }
    }

    #[test]
    fn newer_run_cancels_same_instance_but_keeps_capacity() {
        let jobs = TranslateJobs::default();
        let first_key = key(1);
        let (first, first_gen) = register_job(&jobs, first_key.clone()).unwrap();
        let _second = register_job(&jobs, key(2)).unwrap();
        assert!(first.load(Ordering::SeqCst));
        assert_eq!(active_count(&jobs), 2);
        finish_job(&jobs, &first_key, first_gen);
        assert_eq!(active_count(&jobs), 1);
    }

    #[test]
    fn same_key_replacement_keeps_every_inflight_worker() {
        let jobs = TranslateJobs::default();
        let first_key = key(1);
        let (first, first_gen) = register_job(&jobs, first_key.clone()).unwrap();
        let (second, second_gen) = register_job(&jobs, first_key.clone()).unwrap();
        assert!(first.load(Ordering::SeqCst));
        assert!(!second.load(Ordering::SeqCst));
        assert_eq!(active_count(&jobs), 2);
        finish_job(&jobs, &first_key, first_gen);
        assert_eq!(active_count(&jobs), 1);
        finish_job(&jobs, &first_key, second_gen);
        assert_eq!(active_count(&jobs), 0);
    }

    #[test]
    fn cancel_does_not_release_until_finish() {
        let jobs = TranslateJobs::default();
        let first_key = key(1);
        let (flag, generation) = register_job(&jobs, first_key.clone()).unwrap();
        cancel_jobs(&jobs, "s", 1, Some(1), Some("a"));
        assert!(flag.load(Ordering::SeqCst));
        assert_eq!(active_count(&jobs), 1);
        finish_job(&jobs, &first_key, generation.wrapping_add(1));
        assert_eq!(active_count(&jobs), 1);
        finish_job(&jobs, &first_key, generation);
        assert_eq!(active_count(&jobs), 0);
    }

    #[test]
    fn shutdown_cancels_inflight_and_refuses_new_jobs() {
        let jobs = TranslateJobs::default();
        let (flag, _) = register_job(&jobs, key(1)).unwrap();
        begin_shutdown(&jobs);
        assert!(flag.load(Ordering::SeqCst));
        assert!(shutting_down(&jobs));
        assert!(register_job(&jobs, key(2)).is_err());
        assert_eq!(active_count(&jobs), 1);
    }

    #[test]
    fn shared_limiter_is_reused() {
        let jobs = TranslateJobs::default();
        assert!(Arc::ptr_eq(&limiter(&jobs), &limiter(&jobs)));
        assert_eq!(limiter(&jobs).available_permits(), MAX_ACTIVE_JOBS);
    }
}
