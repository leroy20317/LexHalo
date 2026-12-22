use lexhalo_core::content::{cache_clear_for_test, cache_get, cache_put};
use lexhalo_core::persist_cache::{
    clear_for_test, clear_memory_for_test, configure_for_test, now_unix, read_disk_cache,
    write_disk_cache, DiskCacheEntry, TranslationCacheConfig,
};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

static TEST_MUTEX: Mutex<()> = Mutex::new(());

fn temp_cache_path(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("lexhalo-cache-test-{label}-{nanos}"));
    let _ = fs::create_dir_all(&dir);
    dir.join("translation-cache.json")
}

#[test]
fn test_disabled_does_not_persist_to_disk() {
    let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let path = temp_cache_path("disabled");
    configure_for_test(
        TranslationCacheConfig {
            enabled: false,
            max_entries: 500,
            ttl_hours: 168,
        },
        Some(path.clone()),
    );
    clear_for_test();

    let key = "proto:openai|model:gpt-4o|from:en|to:zh|text:Hello";
    cache_put(key, "你好".into());

    assert!(
        !path.exists(),
        "when cache is disabled, disk file must not be created"
    );
    assert_eq!(
        cache_get(key).as_deref(),
        Some("你好"),
        "session memory cache still hits"
    );

    clear_memory_for_test();
    assert_eq!(
        cache_get(key),
        None,
        "without disk persistence, cleared memory does not hit"
    );

    let _ = fs::remove_file(&path);
}

#[test]
fn test_enabled_persists_and_hits_after_simulated_restart() {
    let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let path = temp_cache_path("restart");
    configure_for_test(
        TranslationCacheConfig {
            enabled: true,
            max_entries: 500,
            ttl_hours: 168,
        },
        Some(path.clone()),
    );
    clear_for_test();

    let key = "proto:deepl|model:default|from:en|to:zh|text:Good morning";
    cache_put(key, "早上好".into());

    assert!(path.exists(), "disk file must exist when cache is enabled");

    // Simulate app restart by wiping all in-memory cache
    clear_memory_for_test();

    // cache_get should now read back from disk
    assert_eq!(
        cache_get(key).as_deref(),
        Some("早上好"),
        "should hit disk cache after memory is cleared"
    );

    let _ = fs::remove_file(&path);
}

#[test]
fn test_expired_entry_does_not_hit_and_is_purged_from_disk() {
    let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let path = temp_cache_path("expired");
    configure_for_test(
        TranslationCacheConfig {
            enabled: true,
            max_entries: 500,
            ttl_hours: 1, // 1 hour TTL
        },
        Some(path.clone()),
    );
    clear_for_test();

    let key = "proto:google|from:en|to:zh|text:Expired text";
    let now = now_unix();
    let two_hours_ago = now.saturating_sub(7200);

    // Write directly to disk with timestamp in the past
    let old_entries = vec![DiskCacheEntry {
        key: key.to_string(),
        text: "过期的翻译".to_string(),
        created_at_unix: two_hours_ago,
    }];
    write_disk_cache(&path, &old_entries).expect("write old cache");

    clear_memory_for_test();

    // Query expired item
    assert_eq!(cache_get(key), None, "expired entry must not return a hit");

    // Verify it was purged from the disk file
    let remaining = read_disk_cache(&path).unwrap_or_default();
    assert!(
        remaining.iter().all(|e| e.key != key),
        "expired entry must be deleted from disk"
    );

    let _ = fs::remove_file(&path);
}

#[test]
fn test_modified_cache_material_does_not_hit() {
    let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let path = temp_cache_path("material");
    configure_for_test(
        TranslationCacheConfig {
            enabled: true,
            max_entries: 500,
            ttl_hours: 168,
        },
        Some(path.clone()),
    );
    clear_for_test();

    let key_original = "proto:openai|model:gpt-4o|temp:0.7|expert:legal|text:Agreement";
    let key_changed_param = "proto:openai|model:gpt-4o|temp:0.2|expert:legal|text:Agreement";
    let key_changed_expert = "proto:openai|model:gpt-4o|temp:0.7|expert:finance|text:Agreement";

    cache_put(key_original, "协议".into());

    assert_eq!(cache_get(key_original).as_deref(), Some("协议"));
    assert_eq!(
        cache_get(key_changed_param),
        None,
        "changing params must invalidate cache"
    );
    assert_eq!(
        cache_get(key_changed_expert),
        None,
        "changing expert must invalidate cache"
    );

    let _ = fs::remove_file(&path);
}

#[test]
fn test_capacity_lru_eviction() {
    let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let path = temp_cache_path("capacity");
    configure_for_test(
        TranslationCacheConfig {
            enabled: true,
            max_entries: 3,
            ttl_hours: 168,
        },
        Some(path.clone()),
    );
    clear_for_test();

    cache_put("k1", "t1".into());
    cache_put("k2", "t2".into());
    cache_put("k3", "t3".into());

    // Access k1; usage order is k2 (oldest), k3, k1 (newest).
    assert_eq!(cache_get("k1").as_deref(), Some("t1"));

    // Insert k4, exceeding capacity 3 -> k2 should be evicted
    cache_put("k4", "t4".into());

    assert_eq!(
        cache_get("k2"),
        None,
        "k2 is least recently used and must be evicted"
    );
    assert_eq!(cache_get("k1").as_deref(), Some("t1"));
    assert_eq!(cache_get("k3").as_deref(), Some("t3"));
    assert_eq!(cache_get("k4").as_deref(), Some("t4"));

    // Verify disk also has at most 3 entries and k2 is absent
    let disk = read_disk_cache(&path).unwrap_or_default();
    assert_eq!(disk.len(), 3);
    assert!(disk.iter().all(|e| e.key != "k2"));

    let _ = fs::remove_file(&path);
}

#[test]
fn test_clear_translation_cache_cleans_memory_and_file() {
    let _guard = TEST_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
    let path = temp_cache_path("clear");
    configure_for_test(
        TranslationCacheConfig {
            enabled: true,
            max_entries: 500,
            ttl_hours: 168,
        },
        Some(path.clone()),
    );
    clear_for_test();

    cache_put("key_to_clear", "val".into());
    assert!(path.exists());
    assert_eq!(cache_get("key_to_clear").as_deref(), Some("val"));

    cache_clear_for_test();

    assert_eq!(cache_get("key_to_clear"), None);
    assert!(
        !path.exists() || read_disk_cache(&path).unwrap_or_default().is_empty(),
        "disk file must be removed or empty after clear"
    );
}
