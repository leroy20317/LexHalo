//! Translation persistence cache (LRU with capacity and TTL).

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

pub const DEFAULT_MAX_ENTRIES: usize = 500;
pub const DEFAULT_TTL_HOURS: u64 = 168; // 7 days
pub const SESSION_CACHE_LIMIT: usize = 64;
pub const CACHE_FILE_NAME: &str = "translation-cache.json";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TranslationCacheConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_max_entries")]
    pub max_entries: usize,
    #[serde(default = "default_ttl_hours")]
    pub ttl_hours: u64,
}

fn default_max_entries() -> usize {
    DEFAULT_MAX_ENTRIES
}

fn default_ttl_hours() -> u64 {
    DEFAULT_TTL_HOURS
}

impl Default for TranslationCacheConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            max_entries: DEFAULT_MAX_ENTRIES,
            ttl_hours: DEFAULT_TTL_HOURS,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiskCacheEntry {
    pub key: String,
    pub text: String,
    #[serde(alias = "created_at_unix")]
    pub created_at_unix: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TranslationCacheStatus {
    pub enabled: bool,
    pub max_entries: usize,
    pub ttl_hours: u64,
    pub entries: usize,
    pub file_size_bytes: u64,
}

#[derive(Clone, Debug)]
struct MemoryEntry {
    text: String,
    created_at_unix: u64,
}

struct CacheStore {
    order: Vec<String>,
    values: HashMap<String, MemoryEntry>,
}

fn cache_store() -> &'static Mutex<CacheStore> {
    static STORE: OnceLock<Mutex<CacheStore>> = OnceLock::new();
    STORE.get_or_init(|| {
        Mutex::new(CacheStore {
            order: Vec::new(),
            values: HashMap::new(),
        })
    })
}

fn config_store() -> &'static Mutex<TranslationCacheConfig> {
    static CONFIG: OnceLock<Mutex<TranslationCacheConfig>> = OnceLock::new();
    CONFIG.get_or_init(|| Mutex::new(TranslationCacheConfig::default()))
}

static PATH_OVERRIDE: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
static ACTIVE_CACHE_PATH: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

pub fn set_cache_path_override(path: Option<PathBuf>) {
    let m = PATH_OVERRIDE.get_or_init(|| Mutex::new(None));
    if let Ok(mut lock) = m.lock() {
        *lock = path;
    }
}

pub fn set_active_cache_path(path: Option<PathBuf>) {
    let m = ACTIVE_CACHE_PATH.get_or_init(|| Mutex::new(None));
    if let Ok(mut lock) = m.lock() {
        *lock = path;
    }
}

pub fn get_active_cache_path() -> Option<PathBuf> {
    if let Some(guard) = PATH_OVERRIDE.get() {
        if let Ok(lock) = guard.lock() {
            if let Some(path) = lock.as_ref() {
                return Some(path.clone());
            }
        }
    }
    ACTIVE_CACHE_PATH
        .get()
        .and_then(|m| m.lock().ok())
        .and_then(|lock| lock.clone())
}

pub fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn current_config() -> TranslationCacheConfig {
    config_store().lock().map(|c| c.clone()).unwrap_or_default()
}

pub fn configure_for_test(config: TranslationCacheConfig, path: Option<PathBuf>) {
    set_cache_path_override(path);
    if let Ok(mut lock) = config_store().lock() {
        *lock = config;
    }
}

pub fn clear_memory_for_test() {
    if let Ok(mut store) = cache_store().lock() {
        store.order.clear();
        store.values.clear();
    }
}

pub fn clear_for_test() {
    clear_memory_for_test();
    if let Some(path) = get_active_cache_path() {
        let _ = std::fs::remove_file(path);
    }
}

pub fn cache_file_path(app: Option<&tauri::AppHandle>) -> Option<PathBuf> {
    if let Some(guard) = PATH_OVERRIDE.get() {
        if let Ok(lock) = guard.lock() {
            if let Some(path) = lock.as_ref() {
                return Some(path.clone());
            }
        }
    }
    if let Some(app) = app {
        if let Ok(dir) = app
            .path()
            .app_data_dir()
            .or_else(|_| app.path().app_config_dir())
        {
            return Some(dir.join(CACHE_FILE_NAME));
        }
    }
    None
}

pub fn read_disk_cache(path: &Path) -> Result<Vec<DiskCacheEntry>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let bytes = std::fs::read(path).map_err(|e| format!("无法读取缓存文件：{e}"))?;
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if let Ok(entries) = serde_json::from_slice::<Vec<DiskCacheEntry>>(&bytes) {
        return Ok(entries);
    }
    #[derive(Deserialize)]
    struct Wrapper {
        entries: Vec<DiskCacheEntry>,
    }
    if let Ok(wrapper) = serde_json::from_slice::<Wrapper>(&bytes) {
        return Ok(wrapper.entries);
    }
    Ok(Vec::new())
}

pub fn write_disk_cache(path: &Path, entries: &[DiskCacheEntry]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let data =
        serde_json::to_vec_pretty(entries).map_err(|e| format!("无法序列化翻译缓存：{e}"))?;
    let nonce = now_unix();
    let temp = path.with_extension(format!("tmp.{}.{}", std::process::id(), nonce));
    std::fs::write(&temp, data).map_err(|e| format!("无法写入临时缓存文件：{e}"))?;
    std::fs::rename(&temp, path).map_err(|e| format!("无法替换缓存文件：{e}"))?;
    Ok(())
}

fn remove_from_disk(material: &str) {
    if let Some(disk_path) = get_active_cache_path() {
        if let Ok(mut entries) = read_disk_cache(&disk_path) {
            let before_len = entries.len();
            entries.retain(|e| e.key != material);
            if entries.len() != before_len {
                let _ = write_disk_cache(&disk_path, &entries);
            }
        }
    }
}

fn touch_disk_lru(material: &str) {
    if let Some(disk_path) = get_active_cache_path() {
        if let Ok(mut entries) = read_disk_cache(&disk_path) {
            if let Some(pos) = entries.iter().position(|e| e.key == material) {
                let entry = entries.remove(pos);
                entries.push(entry);
                let _ = write_disk_cache(&disk_path, &entries);
            }
        }
    }
}

pub fn cache_get(material: &str) -> Option<String> {
    if material.is_empty() {
        return None;
    }
    let config = current_config();
    let now = now_unix();
    let ttl_secs = config.ttl_hours.saturating_mul(3600);

    let mut store = cache_store().lock().ok()?;

    if !config.enabled {
        return store.values.get(material).map(|e| e.text.clone());
    }

    // 1. Check in-memory store
    let entry_data = store
        .values
        .get(material)
        .map(|e| (e.text.clone(), e.created_at_unix));

    if let Some((text, created_at_unix)) = entry_data {
        let is_expired = now >= created_at_unix.saturating_add(ttl_secs);
        if is_expired {
            store.values.remove(material);
            if let Some(pos) = store.order.iter().position(|k| k == material) {
                store.order.remove(pos);
            }
            drop(store);
            remove_from_disk(material);
            return None;
        } else {
            // Touch LRU in memory
            if let Some(pos) = store.order.iter().position(|k| k == material) {
                store.order.remove(pos);
            }
            store.order.push(material.to_string());
            drop(store);

            // Touch LRU on disk
            touch_disk_lru(material);
            return Some(text);
        }
    }

    // 2. Memory miss: look up disk cache ("读内存后回源磁盘，过期删除")
    drop(store);
    let disk_path = get_active_cache_path()?;
    let disk_entries = read_disk_cache(&disk_path).ok()?;
    let mut modified_disk = false;
    let mut hit_entry = None;

    let mut valid_entries = Vec::with_capacity(disk_entries.len());
    for entry in disk_entries {
        let is_expired = now >= entry.created_at_unix.saturating_add(ttl_secs);
        if is_expired {
            modified_disk = true;
            continue;
        }
        if entry.key == material {
            hit_entry = Some(entry.clone());
        }
        valid_entries.push(entry);
    }

    if modified_disk {
        let _ = write_disk_cache(&disk_path, &valid_entries);
    }

    if let Some(entry) = hit_entry {
        if let Ok(mut store) = cache_store().lock() {
            while store.order.len() >= config.max_entries {
                if let Some(old) = store.order.first().cloned() {
                    store.order.remove(0);
                    store.values.remove(&old);
                } else {
                    break;
                }
            }
            store.order.push(material.to_string());
            store.values.insert(
                material.to_string(),
                MemoryEntry {
                    text: entry.text.clone(),
                    created_at_unix: entry.created_at_unix,
                },
            );
        }
        return Some(entry.text);
    }

    None
}

pub fn cache_put(material: &str, text: String) {
    if material.is_empty() || text.is_empty() {
        return;
    }
    let config = current_config();
    let now = now_unix();

    let Ok(mut store) = cache_store().lock() else {
        return;
    };

    if !config.enabled {
        if store.values.contains_key(material) {
            store.values.insert(
                material.to_string(),
                MemoryEntry {
                    text,
                    created_at_unix: now,
                },
            );
            return;
        }
        while store.order.len() >= SESSION_CACHE_LIMIT {
            if let Some(old) = store.order.first().cloned() {
                store.order.remove(0);
                store.values.remove(&old);
            } else {
                break;
            }
        }
        store.order.push(material.to_string());
        store.values.insert(
            material.to_string(),
            MemoryEntry {
                text,
                created_at_unix: now,
            },
        );
        return;
    }

    // Enabled persistent cache
    if store.values.contains_key(material) {
        if let Some(pos) = store.order.iter().position(|k| k == material) {
            store.order.remove(pos);
        }
    } else {
        while store.order.len() >= config.max_entries {
            if let Some(old) = store.order.first().cloned() {
                store.order.remove(0);
                store.values.remove(&old);
            } else {
                break;
            }
        }
    }
    store.order.push(material.to_string());
    store.values.insert(
        material.to_string(),
        MemoryEntry {
            text: text.clone(),
            created_at_unix: now,
        },
    );
    drop(store);

    if let Some(disk_path) = get_active_cache_path() {
        let mut entries = read_disk_cache(&disk_path).unwrap_or_default();
        let ttl_secs = config.ttl_hours.saturating_mul(3600);

        // Remove old entry with same key or expired
        entries.retain(|e| e.key != material && (now < e.created_at_unix.saturating_add(ttl_secs)));

        entries.push(DiskCacheEntry {
            key: material.to_string(),
            text,
            created_at_unix: now,
        });

        if entries.len() > config.max_entries {
            let drop_count = entries.len() - config.max_entries;
            entries.drain(0..drop_count);
        }

        let _ = write_disk_cache(&disk_path, &entries);
    }
}

pub fn cache_len_for_test() -> usize {
    cache_store().lock().map(|s| s.values.len()).unwrap_or(0)
}

pub fn cache_clear_for_test() {
    clear_for_test();
}

fn sync_from_app_settings(app: &tauri::AppHandle) {
    if let Ok(settings) = crate::desktop_store::load_settings_hydrated(app) {
        if let Ok(parsed) = serde_json::from_value::<TranslationCacheConfig>(settings.cache) {
            if let Ok(mut lock) = config_store().lock() {
                *lock = parsed;
            }
        }
    }
}

pub fn initialize_from_app(app: &tauri::AppHandle) {
    let path = cache_file_path(Some(app));
    set_active_cache_path(path.clone());
    sync_from_app_settings(app);
    let Some(path) = path else {
        return;
    };
    let Ok(entries) = read_disk_cache(&path) else {
        return;
    };
    let config = current_config();
    let now = now_unix();
    let ttl_secs = config.ttl_hours.saturating_mul(3600);
    if let Ok(mut store) = cache_store().lock() {
        store.order.clear();
        store.values.clear();
        for entry in entries {
            if now >= entry.created_at_unix.saturating_add(ttl_secs) {
                continue;
            }
            store.order.push(entry.key.clone());
            store.values.insert(
                entry.key,
                MemoryEntry {
                    text: entry.text,
                    created_at_unix: entry.created_at_unix,
                },
            );
        }
        while store.order.len() > config.max_entries {
            if let Some(old) = store.order.first().cloned() {
                store.order.remove(0);
                store.values.remove(&old);
            } else {
                break;
            }
        }
    }
}

#[tauri::command]
pub fn get_translation_cache_status(
    app: tauri::AppHandle,
) -> Result<TranslationCacheStatus, String> {
    let path = cache_file_path(Some(&app));
    set_active_cache_path(path.clone());
    sync_from_app_settings(&app);

    let config = current_config();
    let (entries, file_size_bytes) = if let Some(p) = path {
        if p.exists() {
            let size = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
            let count = read_disk_cache(&p).map(|items| items.len()).unwrap_or(0);
            (count, size)
        } else {
            let count = cache_store().lock().map(|s| s.values.len()).unwrap_or(0);
            (count, 0)
        }
    } else {
        let count = cache_store().lock().map(|s| s.values.len()).unwrap_or(0);
        (count, 0)
    };

    Ok(TranslationCacheStatus {
        enabled: config.enabled,
        max_entries: config.max_entries,
        ttl_hours: config.ttl_hours,
        entries,
        file_size_bytes,
    })
}

#[tauri::command]
pub fn set_translation_cache(
    app: tauri::AppHandle,
    config: TranslationCacheConfig,
) -> Result<TranslationCacheStatus, String> {
    let path = cache_file_path(Some(&app));
    set_active_cache_path(path);

    if let Ok(mut lock) = config_store().lock() {
        *lock = config.clone();
    }

    let mut settings = crate::desktop_store::load_settings_hydrated(&app)?;
    settings.cache = serde_json::to_value(&config).unwrap_or_default();
    crate::desktop_store::save_desktop_settings_inner(&app, settings, None)?;

    get_translation_cache_status(app)
}

#[tauri::command]
pub fn clear_translation_cache(app: tauri::AppHandle) -> Result<TranslationCacheStatus, String> {
    if let Ok(mut store) = cache_store().lock() {
        store.order.clear();
        store.values.clear();
    }
    let path = cache_file_path(Some(&app));
    if let Some(p) = path.as_ref() {
        if p.exists() {
            let _ = std::fs::remove_file(p);
        }
    }
    let config = current_config();
    Ok(TranslationCacheStatus {
        enabled: config.enabled,
        max_entries: config.max_entries,
        ttl_hours: config.ttl_hours,
        entries: 0,
        file_size_bytes: 0,
    })
}
