//! Experts, glossaries, prompt assembly, session cache, and content exchange.
//! Protocols stay in `translate`. This module does not send network requests.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use unicode_normalization::UnicodeNormalization;

const CATALOG_JSON: &str = include_str!("../../src/content/adapters.json");
const EXPERTS_JSON: &str = include_str!("../../src/content/builtin-experts.json");
const MAX_TERM_HITS: usize = 40;
const MAX_TERM_CHARS: usize = 4_000;
const HOST_SLOTS: usize = 2;

const DEFAULT_SYSTEM: &str =
    "You are a translation engine. Translate the user text. Return only the translation.";
const DEFAULT_USER: &str = "Translate the following text from {{from}} to {{to}}:\n{{text}}";

#[derive(Clone, Debug)]
pub struct AdapterSpec {
    pub id: String,
    pub streaming: bool,
    pub generic_prompt: bool,
    pub native_terms: bool,
    pub model_discovery: bool,
    pub secret: Option<String>,
}

#[derive(Clone, Debug)]
pub struct TermPair {
    pub source: String,
    pub target: String,
    pub conflict: bool,
    pub alternatives: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct PreparedTask {
    pub system: String,
    pub user: String,
    pub source_text: String,
    pub terms: Vec<TermPair>,
    pub expert_applied: bool,
    pub terms_applied: bool,
    pub note: String,
    pub prompt_hash: String,
    pub glossary_fingerprint: String,
    pub expert_id: String,
    pub expert_version: u64,
    pub generic_prompt: bool,
    pub native_terms: bool,
    pub render_markdown: bool,
    pub cache_material: String,
    pub passthrough: bool,
}

impl PreparedTask {
    pub fn passthrough(text: &str) -> Self {
        Self {
            system: String::new(),
            user: String::new(),
            source_text: text.to_string(),
            terms: Vec::new(),
            expert_applied: false,
            terms_applied: false,
            note: String::new(),
            prompt_hash: String::new(),
            glossary_fingerprint: String::new(),
            expert_id: String::new(),
            expert_version: 0,
            generic_prompt: false,
            native_terms: false,
            render_markdown: false,
            cache_material: String::new(),
            passthrough: true,
        }
    }
}

pub struct PrepareArgs<'a> {
    pub experts: &'a Value,
    pub glossaries: &'a Value,
    pub expert_id: Option<&'a str>,
    pub glossary_ids: &'a [String],
    pub instance: &'a Value,
    pub text: &'a str,
    pub source_lang: &'a str,
    pub target_lang: &'a str,
    pub context: Option<&'a str>,
}

pub fn adapter_spec(id: &str) -> Option<AdapterSpec> {
    catalog().into_iter().find(|item| item.id == id)
}

pub fn adapter_supports_stream(id: &str) -> bool {
    adapter_spec(id).is_some_and(|item| item.streaming)
}

fn catalog() -> Vec<AdapterSpec> {
    let value: Value = serde_json::from_str(CATALOG_JSON).unwrap_or(Value::Null);
    value["adapters"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|item| {
            Some(AdapterSpec {
                id: item.get("id")?.as_str()?.to_string(),
                streaming: item
                    .get("streaming")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                generic_prompt: item
                    .get("genericPrompt")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                native_terms: item
                    .get("nativeTerms")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                model_discovery: item
                    .get("modelDiscovery")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                secret: item
                    .get("secret")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            })
        })
        .collect()
}

pub fn prepare_task(args: PrepareArgs<'_>) -> PreparedTask {
    let kind = args
        .instance
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("");
    let spec = adapter_spec(kind);
    let generic = spec.as_ref().is_some_and(|item| item.generic_prompt);
    let native = spec.as_ref().is_some_and(|item| item.native_terms);
    let markdown = generic || native;
    let (expert_id, expert_version, expert_system, expert_user, expert_note, expert_applied) =
        resolve_expert(
            args.experts,
            args.expert_id,
            args.source_lang,
            args.target_lang,
            generic,
        );
    let fingerprint = glossary_fingerprint(args.glossaries, args.glossary_ids);
    let matched = match_terms(
        args.text,
        args.source_lang,
        args.target_lang,
        args.glossaries,
        args.glossary_ids,
    );
    let mut notes = Vec::new();
    if !expert_note.is_empty() {
        notes.push(expert_note);
    }
    let terms_requested = !args.glossary_ids.is_empty();
    let mut terms_applied = false;
    let system;
    let user;
    if generic {
        let (template_system, template_user) = if expert_applied {
            (expert_system, expert_user)
        } else {
            (
                args.instance
                    .get("systemPrompt")
                    .and_then(Value::as_str)
                    .filter(|item| !item.is_empty())
                    .unwrap_or(DEFAULT_SYSTEM)
                    .to_string(),
                args.instance
                    .get("userPrompt")
                    .and_then(Value::as_str)
                    .filter(|item| !item.is_empty())
                    .unwrap_or(DEFAULT_USER)
                    .to_string(),
            )
        };
        let from = crate::lang_map::openai_lang_label(args.source_lang);
        let to = crate::lang_map::openai_lang_label(args.target_lang);
        let mut built_system = expand_template(&template_system, args.text, &from, &to);
        if let Some(ctx) = args
            .context
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(1200).collect::<String>())
        {
            built_system.push_str("\n\nReference context (use only for terminology and pronoun consistency; do not translate or repeat this context):\n");
            built_system.push_str(&ctx);
        }
        system = built_system;
        let mut expanded = expand_template(&template_user, args.text, &from, &to);
        if terms_requested {
            if matched.hits.is_empty() {
                notes.push(term_match_note(&matched));
            } else {
                let appendix = term_appendix(&matched.hits, matched.truncated);
                expanded.push_str("\n\n");
                expanded.push_str(&appendix);
                terms_applied = true;
                notes.push(format!("已附上 {} 条术语", matched.hits.len()));
                if matched.conflicts > 0 {
                    notes.push(format!(
                        "{} 处词语有多种译法，已在请求里标明",
                        matched.conflicts
                    ));
                }
                if matched.truncated {
                    notes.push("部分命中因发送预算未发送".into());
                }
            }
        }
        user = expanded;
    } else if native {
        system = String::new();
        user = args.text.to_string();
        if expert_id_requested(args.expert_id) {
            notes.push("专家未发送：该服务不接受通用提示词".into());
        }
        if terms_requested {
            if matched.hits.is_empty() {
                notes.push(term_match_note(&matched));
            } else {
                terms_applied = true;
                notes.push(format!("已附上 {} 条术语", matched.hits.len()));
                if matched.conflicts > 0 {
                    notes.push(format!(
                        "{} 处词语有多种译法，已在请求里标明",
                        matched.conflicts
                    ));
                }
            }
        }
    } else {
        system = String::new();
        user = args.text.to_string();
        if expert_id_requested(args.expert_id) {
            notes.push("专家未发送：该服务不接受通用提示词".into());
        }
        if terms_requested {
            notes.push("术语未发送：该服务没有术语字段".into());
        }
    }
    let prompt_hash = sha256_hex(&format!("{system}\n{user}"));
    let cache_material = cache_material(
        kind,
        args.instance,
        args.source_lang,
        args.target_lang,
        &expert_id,
        expert_version,
        &fingerprint,
        &prompt_hash,
        args.text,
    );
    PreparedTask {
        system,
        user,
        source_text: args.text.to_string(),
        terms: matched.hits,
        expert_applied,
        terms_applied,
        note: notes.join("。"),
        prompt_hash,
        glossary_fingerprint: fingerprint,
        expert_id,
        expert_version,
        generic_prompt: generic,
        native_terms: native,
        render_markdown: markdown,
        cache_material,
        passthrough: false,
    }
}

fn expert_id_requested(expert_id: Option<&str>) -> bool {
    expert_id.is_some_and(|item| !item.is_empty())
}

fn term_match_note(report: &MatchReport) -> String {
    if report.truncated {
        "命中的术语超出发送预算，未发送".into()
    } else {
        "术语没有命中".into()
    }
}

fn resolve_expert(
    experts: &Value,
    expert_id: Option<&str>,
    source_lang: &str,
    target_lang: &str,
    generic: bool,
) -> (String, u64, String, String, String, bool) {
    let Some(id) = expert_id.filter(|item| !item.is_empty()) else {
        return (
            String::new(),
            0,
            String::new(),
            String::new(),
            String::new(),
            false,
        );
    };
    let Some(expert) = experts.as_array().and_then(|items| {
        items
            .iter()
            .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
    }) else {
        let note = if generic {
            "所选专家不存在，本次沿用服务提示词".into()
        } else {
            String::new()
        };
        return (id.to_string(), 0, String::new(), String::new(), note, false);
    };
    let version = expert.get("version").and_then(Value::as_u64).unwrap_or(1);
    if !expert
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true)
    {
        let note = if generic {
            "所选专家已停用，本次沿用服务提示词".into()
        } else {
            String::new()
        };
        return (
            id.to_string(),
            version,
            String::new(),
            String::new(),
            note,
            false,
        );
    }
    if !generic {
        return (
            id.to_string(),
            version,
            String::new(),
            String::new(),
            String::new(),
            false,
        );
    }
    let (system, user) = prompts_for_direction(expert, source_lang, target_lang);
    (id.to_string(), version, system, user, String::new(), true)
}

fn prompts_for_direction(expert: &Value, source_lang: &str, target_lang: &str) -> (String, String) {
    let mut system = text_field(expert, &["systemPrompt", "system"]);
    let mut user = text_field(expert, &["userPrompt", "user"]);
    if let Some(rows) = expert.get("directionOverrides").and_then(Value::as_array) {
        for row in rows {
            let source = text_field(row, &["source"]);
            let target = text_field(row, &["target"]);
            if !lang_eq(&source, source_lang) || !lang_eq(&target, target_lang) {
                continue;
            }
            let override_system = text_field(row, &["systemPrompt", "system"]);
            let override_user = text_field(row, &["userPrompt", "user"]);
            if !override_system.is_empty() {
                system = override_system;
            }
            if !override_user.is_empty() {
                user = override_user;
            }
        }
    }
    (system, user)
}

fn text_field(value: &Value, keys: &[&str]) -> String {
    for key in keys {
        if let Some(text) = value.get(*key).and_then(Value::as_str) {
            return text.to_string();
        }
    }
    String::new()
}

pub fn expand_template(template: &str, text: &str, from: &str, to: &str) -> String {
    let mut out = String::with_capacity(template.len() + text.len());
    let bytes = template.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'{' && index + 1 < bytes.len() && bytes[index + 1] == b'{' {
            if let Some(end) = template[index + 2..].find("}}") {
                let name = template[index + 2..index + 2 + end].trim();
                let value = match name {
                    "text" => text,
                    "from" => from,
                    "to" => to,
                    _ => {
                        out.push_str(&template[index..index + 4 + end]);
                        index += 4 + end;
                        continue;
                    }
                };
                out.push_str(value);
                index += 4 + end;
                continue;
            }
        }
        let ch = template[index..].chars().next().unwrap_or('?');
        out.push(ch);
        index += ch.len_utf8();
    }
    out
}

struct MatchReport {
    hits: Vec<TermPair>,
    conflicts: usize,
    truncated: bool,
}

struct RawHit {
    start: usize,
    end: usize,
    order: usize,
    source: String,
    target: String,
    alternatives: Vec<String>,
}

fn match_terms(
    text: &str,
    source_lang: &str,
    target_lang: &str,
    glossaries: &Value,
    glossary_ids: &[String],
) -> MatchReport {
    let Some(libraries) = glossaries.as_array() else {
        return MatchReport {
            hits: Vec::new(),
            conflicts: 0,
            truncated: false,
        };
    };
    let mut raw = Vec::new();
    for id in glossary_ids {
        let Some(library) = libraries
            .iter()
            .find(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str()))
        else {
            continue;
        };
        if !library
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            continue;
        }
        let Some(entries) = library.get("entries").and_then(Value::as_array) else {
            continue;
        };
        for entry in entries {
            if !entry
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(true)
            {
                continue;
            }
            let entry_target = norm_lang(&text_field(entry, &["targetLang", "target_lang"]));
            if entry_target.is_empty() || !lang_eq(&entry_target, target_lang) {
                continue;
            }
            let entry_source = text_field(entry, &["sourceLang", "source_lang"]);
            if !entry_source.is_empty() && !lang_eq(&entry_source, source_lang) {
                continue;
            }
            if norm_lang(source_lang) == "auto" && !entry_source.is_empty() {
                continue;
            }
            let source = text_field(entry, &["source"]);
            let target = text_field(entry, &["target"]);
            if source.trim().is_empty() || target.trim().is_empty() {
                continue;
            }
            for (start, end) in find_occurrences(text, source.trim()) {
                raw.push(RawHit {
                    start,
                    end,
                    order: raw.len(),
                    source: source.trim().to_string(),
                    target: target.trim().to_string(),
                    alternatives: Vec::new(),
                });
            }
        }
    }
    raw.sort_by(|left, right| {
        (right.end - right.start)
            .cmp(&(left.end - left.start))
            .then(left.start.cmp(&right.start))
            .then(left.order.cmp(&right.order))
    });
    let mut taken: Vec<RawHit> = Vec::new();
    for hit in raw {
        if let Some(existing) = taken
            .iter_mut()
            .find(|item| ranges_overlap(item.start, item.end, hit.start, hit.end))
        {
            let same_span = existing.start == hit.start && existing.end == hit.end;
            let same_source = normalize_match(&existing.source) == normalize_match(&hit.source);
            if same_span && same_source && existing.target != hit.target {
                if !existing.alternatives.iter().any(|item| item == &hit.target) {
                    existing.alternatives.push(hit.target);
                }
            }
            continue;
        }
        taken.push(hit);
    }
    taken.sort_by(|left, right| {
        left.start
            .cmp(&right.start)
            .then(left.order.cmp(&right.order))
    });
    let mut hits = Vec::new();
    let mut truncated = false;
    for hit in taken {
        if hits.len() >= MAX_TERM_HITS {
            truncated = true;
            break;
        }
        let alternatives = hit.alternatives.clone();
        let conflict = !alternatives.is_empty();
        let key = (
            normalize_match(&hit.source),
            hit.target.clone(),
            alternatives.clone(),
        );
        if hits.iter().any(|item: &TermPair| {
            normalize_match(&item.source) == key.0
                && item.target == key.1
                && item.alternatives == key.2
        }) {
            continue;
        }
        let candidate = TermPair {
            source: hit.source,
            target: hit.target,
            conflict,
            alternatives,
        };
        let mut candidate_hits = hits.clone();
        candidate_hits.push(candidate.clone());
        // 计算字符预算时预留截断标记长度。
        if term_budget_cost(&candidate_hits, true) > MAX_TERM_CHARS {
            truncated = true;
            continue;
        }
        hits.push(candidate);
    }
    let conflicts = hits.iter().filter(|item| item.conflict).count();
    MatchReport {
        hits,
        conflicts,
        truncated,
    }
}

fn ranges_overlap(a0: usize, a1: usize, b0: usize, b1: usize) -> bool {
    a0 < b1 && b0 < a1
}

fn term_appendix(hits: &[TermPair], truncated: bool) -> String {
    let mut lines = vec!["术语（只包含本文命中的词，请使用给出的译法）：".to_string()];
    for hit in hits {
        lines.push(term_appendix_line(hit));
    }
    if truncated {
        lines.push("（其余命中未发送）".into());
    }
    lines.join("\n")
}

fn term_appendix_line(hit: &TermPair) -> String {
    if hit.conflict {
        let mut choices = vec![hit.target.clone()];
        choices.extend(hit.alternatives.iter().cloned());
        format!(
            "- 「{}」有多种译法：{}。请按语境选择其中一种，不要新造译法。",
            hit.source,
            choices.join("；")
        )
    } else {
        format!("- 「{}」→ {}", hit.source, hit.target)
    }
}

fn native_terms_json(hits: &[TermPair]) -> String {
    let terms = hits
        .iter()
        .map(|item| {
            json!({
                "source": item.source,
                "target": item.target,
                "conflict": item.conflict,
                "alternatives": item.alternatives
            })
        })
        .collect::<Vec<_>>();
    serde_json::to_string(&terms).unwrap_or_default()
}

fn term_budget_cost(hits: &[TermPair], truncated: bool) -> usize {
    term_appendix(hits, truncated)
        .chars()
        .count()
        .max(native_terms_json(hits).chars().count())
}

#[derive(Clone)]
struct CharFold {
    chars: Vec<char>,
    byte_of: Vec<usize>,
    faithful: bool,
}

fn fold_chars(text: &str) -> CharFold {
    let nfc: String = text.nfc().collect();
    let mut chars = Vec::new();
    let mut byte_of = vec![0];
    let mut faithful = true;
    for ch in nfc.chars() {
        let lower: String = ch.to_lowercase().collect();
        if lower.chars().count() != 1 {
            faithful = false;
        }
        chars.push(lower.chars().next().unwrap_or(ch));
        let next = *byte_of.last().unwrap_or(&0) + ch.len_utf8();
        byte_of.push(next);
    }
    if !faithful {
        chars = nfc.chars().collect();
        byte_of = vec![0];
        for ch in nfc.chars() {
            let next = *byte_of.last().unwrap_or(&0) + ch.len_utf8();
            byte_of.push(next);
        }
    }
    CharFold {
        chars,
        byte_of,
        faithful,
    }
}

fn find_occurrences(text: &str, source: &str) -> Vec<(usize, usize)> {
    let hay = fold_chars(text);
    let needle_text: String = source.nfc().collect();
    let needle: Vec<char> = if hay.faithful {
        needle_text
            .chars()
            .flat_map(|ch| {
                ch.to_lowercase()
                    .collect::<String>()
                    .chars()
                    .collect::<Vec<_>>()
            })
            .collect()
    } else {
        needle_text.chars().collect()
    };
    if needle.is_empty() || needle.len() > hay.chars.len() {
        return Vec::new();
    }
    let boundary = source.chars().all(|ch| ch.is_ascii_alphanumeric())
        && source.chars().any(|ch| ch.is_ascii_alphabetic());
    let mut found = Vec::new();
    for start in 0..=hay.chars.len() - needle.len() {
        if hay.chars[start..start + needle.len()] != needle[..] {
            continue;
        }
        if boundary {
            let before = if start == 0 {
                None
            } else {
                hay.chars.get(start - 1).copied()
            };
            let after = hay.chars.get(start + needle.len()).copied();
            if before.is_some_and(is_word_char) || after.is_some_and(is_word_char) {
                continue;
            }
        }
        let byte_start = hay.byte_of.get(start).copied().unwrap_or(0);
        let byte_end = hay
            .byte_of
            .get(start + needle.len())
            .copied()
            .unwrap_or(byte_start);
        found.push((byte_start, byte_end));
    }
    found
}

fn is_word_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}

fn normalize_match(text: &str) -> String {
    text.nfc().collect::<String>().to_lowercase()
}

fn norm_lang(code: &str) -> String {
    let value = code.trim().replace('_', "-").to_lowercase();
    match value.as_str() {
        "" => String::new(),
        "zh" | "zh-cn" | "zh-hans" | "chinese" | "中文" | "简体中文" => "zh-cn".into(),
        "zh-tw" | "zh-hant" | "zh-hk" => "zh-tw".into(),
        "en" | "en-us" | "en-gb" | "english" => "en".into(),
        "ja" | "jp" | "japanese" => "ja".into(),
        "auto" | "auto-detect" => "auto".into(),
        other => other.to_string(),
    }
}

fn lang_eq(left: &str, right: &str) -> bool {
    let a = norm_lang(left);
    let b = norm_lang(right);
    if a == "auto" || b == "auto" {
        return false;
    }
    a == b
}

fn glossary_fingerprint(glossaries: &Value, ids: &[String]) -> String {
    let mut pieces = Vec::new();
    let libraries = glossaries.as_array().cloned().unwrap_or_default();
    for id in ids {
        let Some(library) = libraries
            .iter()
            .find(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str()))
        else {
            pieces.push(format!("missing:{id}"));
            continue;
        };
        pieces.push(format!(
            "{}:{}:{}",
            id,
            library.get("version").and_then(Value::as_u64).unwrap_or(0),
            library
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        ));
        if let Some(entries) = library.get("entries").and_then(Value::as_array) {
            for entry in entries {
                pieces.push(format!(
                    "{}|{}|{}|{}|{}",
                    text_field(entry, &["source"]),
                    text_field(entry, &["target"]),
                    text_field(entry, &["sourceLang", "source_lang"]),
                    text_field(entry, &["targetLang", "target_lang"]),
                    entry
                        .get("enabled")
                        .and_then(Value::as_bool)
                        .unwrap_or(true)
                ));
            }
        }
    }
    sha256_hex(&pieces.join("\n"))
}

fn cache_material(
    kind: &str,
    instance: &Value,
    source_lang: &str,
    target_lang: &str,
    expert_id: &str,
    expert_version: u64,
    glossary_fingerprint: &str,
    prompt_hash: &str,
    text: &str,
) -> String {
    let endpoint = instance
        .get("baseUrl")
        .or_else(|| instance.get("endpoint"))
        .or_else(|| instance.get("apiEndpoint"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let model = instance
        .get("model")
        .or_else(|| instance.get("deployment"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let params = json!({
        "temperature": instance.get("temperature"),
        "topP": instance.get("topP"),
        "maxTokens": instance.get("maxTokens"),
        "apiVersion": instance.get("apiVersion"),
        "deployment": instance.get("deployment"),
        "apiType": instance.get("apiType"),
        "domain": instance.get("domain"),
        "formality": instance.get("formality"),
        "contextWindow": instance.get("contextWindow"),
    });
    sha256_hex(&format!(
        "{kind}\n{endpoint}\n{model}\n{params}\n{source_lang}\n{target_lang}\n{expert_id}\n{expert_version}\n{glossary_fingerprint}\n{prompt_hash}\n{text}"
    ))
}

fn sha256_hex(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    format!("{:x}", hasher.finalize())
}

pub fn cache_get(material: &str) -> Option<String> {
    crate::persist_cache::cache_get(material)
}

pub fn cache_put(material: &str, text: String) {
    crate::persist_cache::cache_put(material, text);
}

pub fn cache_len_for_test() -> usize {
    crate::persist_cache::cache_len_for_test()
}

pub fn cache_clear_for_test() {
    crate::persist_cache::cache_clear_for_test();
}

fn hosts() -> &'static Mutex<HashMap<String, std::sync::Arc<Semaphore>>> {
    static HOSTS: OnceLock<Mutex<HashMap<String, std::sync::Arc<Semaphore>>>> = OnceLock::new();
    HOSTS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn endpoint_host(raw: &str) -> String {
    url::Url::parse(raw)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .unwrap_or_else(|| raw.to_string())
}

pub async fn acquire_endpoint_slot(raw: &str) -> Option<OwnedSemaphorePermit> {
    let host = endpoint_host(raw);
    let semaphore = {
        let Ok(mut map) = hosts().lock() else {
            return None;
        };
        map.entry(host)
            .or_insert_with(|| std::sync::Arc::new(Semaphore::new(HOST_SLOTS)))
            .clone()
    };
    semaphore.acquire_owned().await.ok()
}

pub fn endpoint_of(instance: &Value) -> String {
    instance
        .get("baseUrl")
        .or_else(|| instance.get("endpoint"))
        .or_else(|| instance.get("apiEndpoint"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

pub fn migrate_settings(
    settings_experts: &mut Value,
    settings_glossaries: &mut Value,
    settings_scene: &mut Value,
    providers: &Value,
) {
    if settings_experts.is_null() {
        *settings_experts = seed_experts(providers);
    }
    if settings_glossaries.is_null() {
        *settings_glossaries = json!([sample_glossary()]);
    }
    if settings_scene.is_null() {
        *settings_scene = default_scene();
    }
}

fn seed_experts(providers: &Value) -> Value {
    let mut experts = builtin_experts();
    let Some(items) = providers.as_array() else {
        return Value::Array(experts);
    };
    for item in items {
        if item.get("type").and_then(Value::as_str) != Some("openai")
            && !adapter_spec(item.get("type").and_then(Value::as_str).unwrap_or(""))
                .is_some_and(|spec| spec.generic_prompt)
        {
            continue;
        }
        let system = text_field(item, &["systemPrompt"]);
        let user = text_field(item, &["userPrompt"]);
        if system.is_empty() && user.is_empty() {
            continue;
        }
        let template = text_field(item, &["promptTemplate"]);
        if matches_builtin(&template, &system, &user) {
            continue;
        }
        let id = item.get("id").and_then(Value::as_str).unwrap_or("instance");
        let name = item.get("name").and_then(Value::as_str).unwrap_or(id);
        experts.push(json!({
            "id": format!("migrated-{id}"),
            "name": format!("{name} 的提示词"),
            "category": "已迁移",
            "description": "由服务提示词生成的自定义专家。",
            "builtinKey": "",
            "enabled": true,
            "custom": true,
            "version": 1,
            "systemPrompt": system,
            "userPrompt": user,
            "directionOverrides": []
        }));
    }
    Value::Array(experts)
}

fn matches_builtin(template: &str, system: &str, user: &str) -> bool {
    let builtins = builtin_experts();
    builtins.iter().any(|expert| {
        let key = text_field(expert, &["builtinKey"]);
        let same_key = !template.is_empty() && template != "custom" && key == template;
        let same_text = text_field(expert, &["systemPrompt"]) == system
            && text_field(expert, &["userPrompt"]) == user;
        same_key && (system.is_empty() && user.is_empty() || same_text) || same_text
    })
}

pub fn builtin_experts() -> Vec<Value> {
    let value: Value = serde_json::from_str(EXPERTS_JSON).unwrap_or(Value::Null);
    value["experts"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|item| {
            json!({
                "id": item.get("id").and_then(Value::as_str).unwrap_or(""),
                "name": item.get("name").and_then(Value::as_str).unwrap_or(""),
                "category": item.get("category").and_then(Value::as_str).unwrap_or(""),
                "description": item.get("description").and_then(Value::as_str).unwrap_or(""),
                "builtinKey": item.get("builtinKey").and_then(Value::as_str).unwrap_or(""),
                "enabled": true,
                "custom": false,
                "version": 1,
                "systemPrompt": item.get("system").and_then(Value::as_str).unwrap_or(""),
                "userPrompt": item.get("user").and_then(Value::as_str).unwrap_or(""),
                "directionOverrides": []
            })
        })
        .collect()
}

fn sample_glossary() -> Value {
    json!({
        "id": "glossary-sample",
        "name": "示例术语库",
        "enabled": false,
        "version": 1,
        "order": 0,
        "entries": [{
            "id": "entry-sample-1",
            "source": "术语",
            "target": "glossary entry",
            "sourceLang": "zh-CN",
            "targetLang": "en",
            "enabled": true,
            "note": "示例。库未启用，不会进入翻译请求。"
        }]
    })
}

pub fn default_scene() -> Value {
    json!({
        "inputInstanceIds": null,
        "selectionInstanceIds": null,
        "screenshotInstanceIds": null,
        "defaultExpertId": null,
        "defaultGlossaryIds": []
    })
}

const SECRET_KEYS: [&str; 4] = ["apiKey", "authKey", "secretKey", "secretId"];

pub fn export_content(
    kind: &str,
    experts: &Value,
    glossaries: &Value,
    scene: &Value,
    providers: &Value,
) -> Result<String, String> {
    let body = match kind {
        "bundle" => json!({
            "kind": "lexhalo-content",
            "version": 1,
            "providers": strip_provider_secrets(providers),
            "experts": experts,
            "glossaries": glossaries,
            "scenePrefs": scene
        }),
        "experts" => json!({
            "kind": "lexhalo-experts",
            "version": 1,
            "experts": experts
        }),
        "glossaries-json" => json!({
            "kind": "lexhalo-glossary",
            "version": 1,
            "glossaries": glossaries
        }),
        "glossaries-csv" => return Ok(glossaries_to_csv(glossaries)),
        other => return Err(format!("不支持的导出类型 {other}")),
    };
    serde_json::to_string_pretty(&body).map_err(|error| format!("无法导出：{error}"))
}

fn strip_provider_secrets(providers: &Value) -> Value {
    let Some(items) = providers.as_array() else {
        return json!([]);
    };
    Value::Array(
        items
            .iter()
            .map(|item| {
                let mut copy = item.clone();
                if let Some(map) = copy.as_object_mut() {
                    for key in SECRET_KEYS {
                        map.remove(key);
                    }
                }
                copy
            })
            .collect(),
    )
}

pub fn apply_import(
    kind: &str,
    text: &str,
    experts: &mut Value,
    glossaries: &mut Value,
    scene: &mut Value,
    providers: &mut Value,
) -> Result<String, String> {
    match kind {
        "bundle" => import_bundle(text, experts, glossaries, scene, providers),
        "experts" => {
            let next = parse_experts_document(text)?;
            *experts = Value::Array(next);
            Ok("已替换专家目录".into())
        }
        "glossaries-json" => {
            let next = parse_glossary_document(text)?;
            *glossaries = Value::Array(next);
            Ok("已替换术语库".into())
        }
        "glossaries-csv" => {
            let entries = parse_glossary_csv(text)?;
            upsert_csv_glossary(glossaries, entries);
            Ok("已写入 CSV 术语".into())
        }
        other => Err(format!("不支持的导入类型 {other}")),
    }
}

fn import_bundle(
    text: &str,
    experts: &mut Value,
    glossaries: &mut Value,
    scene: &mut Value,
    providers: &mut Value,
) -> Result<String, String> {
    let value: Value = serde_json::from_str(text).map_err(|_| "文件不是 JSON".to_string())?;
    expect_kind(&value, "lexhalo-content")?;
    let next_experts = validate_experts(value.get("experts").cloned().unwrap_or(Value::Null))?;
    let next_glossaries =
        validate_glossaries(value.get("glossaries").cloned().unwrap_or(Value::Null))?;
    let next_scene = value
        .get("scenePrefs")
        .cloned()
        .unwrap_or_else(default_scene);
    validate_scene(&next_scene)?;
    let incoming = value.get("providers").cloned().unwrap_or(json!([]));
    let ignored = merge_providers(providers, &incoming)?;
    *experts = Value::Array(next_experts);
    *glossaries = Value::Array(next_glossaries);
    *scene = next_scene;
    if ignored {
        Ok("已导入配置，并忽略了文件中的密钥".into())
    } else {
        Ok("已导入配置".into())
    }
}

fn parse_experts_document(text: &str) -> Result<Vec<Value>, String> {
    let value: Value = serde_json::from_str(text).map_err(|_| "专家文件不是 JSON".to_string())?;
    expect_kind(&value, "lexhalo-experts")?;
    validate_experts(value.get("experts").cloned().unwrap_or(Value::Null))
}

fn parse_glossary_document(text: &str) -> Result<Vec<Value>, String> {
    let value: Value = serde_json::from_str(text).map_err(|_| "术语文件不是 JSON".to_string())?;
    expect_kind(&value, "lexhalo-glossary")?;
    validate_glossaries(value.get("glossaries").cloned().unwrap_or(Value::Null))
}

fn expect_kind(value: &Value, kind: &str) -> Result<(), String> {
    if value.get("kind").and_then(Value::as_str) != Some(kind) {
        return Err("文件类型不对，未写入".into());
    }
    if value.get("version").and_then(Value::as_u64) != Some(1) {
        return Err("文件版本无法读取，未写入".into());
    }
    Ok(())
}

fn validate_experts(value: Value) -> Result<Vec<Value>, String> {
    let Some(items) = value.as_array() else {
        return Err("专家文件缺少目录，未写入".into());
    };
    if items.is_empty() {
        return Err("专家文件是空的，未写入".into());
    }
    let mut out = Vec::new();
    for item in items {
        let id = text_field(item, &["id"]);
        let name = text_field(item, &["name"]);
        let system = text_field(item, &["systemPrompt", "system"]);
        let user = text_field(item, &["userPrompt", "user"]);
        if id.is_empty() || name.is_empty() || (system.is_empty() && user.is_empty()) {
            return Err("有专家缺少名称或提示词，未写入".into());
        }
        let overrides = item.get("directionOverrides").cloned().unwrap_or(json!([]));
        if !overrides.is_array() {
            return Err("语言方向格式不对，未写入".into());
        }
        out.push(json!({
            "id": id,
            "name": name,
            "category": text_field(item, &["category"]),
            "description": text_field(item, &["description"]),
            "builtinKey": text_field(item, &["builtinKey"]),
            "enabled": item.get("enabled").and_then(Value::as_bool).unwrap_or(true),
            "custom": item.get("custom").and_then(Value::as_bool).unwrap_or(true),
            "version": item.get("version").and_then(Value::as_u64).unwrap_or(1),
            "systemPrompt": system,
            "userPrompt": user,
            "directionOverrides": overrides
        }));
    }
    Ok(out)
}

fn validate_glossaries(value: Value) -> Result<Vec<Value>, String> {
    let Some(items) = value.as_array() else {
        return Err("术语文件缺少词库，未写入".into());
    };
    if items.is_empty() {
        return Err("术语文件是空的，未写入".into());
    }
    let mut out = Vec::new();
    for item in items {
        out.push(validate_glossary(item)?);
    }
    Ok(out)
}

fn validate_glossary(item: &Value) -> Result<Value, String> {
    let id = text_field(item, &["id"]);
    let name = text_field(item, &["name"]);
    if id.is_empty() || name.is_empty() {
        return Err("有术语库缺少名称，未写入".into());
    }
    let Some(entries) = item.get("entries").and_then(Value::as_array) else {
        return Err("术语库缺少词条，未写入".into());
    };
    let mut clean = Vec::new();
    for entry in entries {
        clean.push(validate_entry(entry)?);
    }
    Ok(json!({
        "id": id,
        "name": name,
        "enabled": item.get("enabled").and_then(Value::as_bool).unwrap_or(true),
        "version": item.get("version").and_then(Value::as_u64).unwrap_or(1),
        "order": item.get("order").and_then(Value::as_u64).unwrap_or(0),
        "entries": clean
    }))
}

fn validate_entry(entry: &Value) -> Result<Value, String> {
    let source = text_field(entry, &["source"]);
    let target = text_field(entry, &["target"]);
    let target_lang = text_field(entry, &["targetLang", "target_lang"]);
    if source.trim().is_empty() || target.trim().is_empty() || target_lang.trim().is_empty() {
        return Err("有词条缺少原文、译文或目标语言，未写入".into());
    }
    let id = text_field(entry, &["id"]);
    let id = if id.is_empty() {
        format!(
            "entry-{}",
            &sha256_hex(&format!("{source}|{target}|{target_lang}"))[..12]
        )
    } else {
        id
    };
    Ok(json!({
        "id": id,
        "source": source.trim(),
        "target": target.trim(),
        "sourceLang": text_field(entry, &["sourceLang", "source_lang"]),
        "targetLang": target_lang.trim(),
        "enabled": entry.get("enabled").and_then(Value::as_bool).unwrap_or(true),
        "note": text_field(entry, &["note"])
    }))
}

fn validate_scene(scene: &Value) -> Result<(), String> {
    if !scene.is_object() {
        return Err("场景设置格式不对，未写入".into());
    }
    for key in [
        "inputInstanceIds",
        "selectionInstanceIds",
        "screenshotInstanceIds",
    ] {
        match scene.get(key) {
            None | Some(Value::Null) => {}
            Some(Value::Array(items)) => {
                if items.iter().any(|item| !item.is_string()) {
                    return Err("场景里的服务引用无效，未写入".into());
                }
            }
            _ => return Err("场景里的服务引用无效，未写入".into()),
        }
    }
    Ok(())
}

fn merge_providers(existing: &mut Value, incoming: &Value) -> Result<bool, String> {
    let Some(items) = incoming.as_array() else {
        return Err("服务配置不是列表，未写入".into());
    };
    if !existing.is_array() {
        *existing = json!([]);
    }
    let mut ignored = false;
    for item in items {
        if !item.is_object() {
            return Err("有一条服务配置无法读取，未写入".into());
        }
        let id = text_field(item, &["id"]);
        let kind = text_field(item, &["type"]);
        if id.is_empty() || adapter_spec(&kind).is_none() {
            return Err("有服务缺少可用协议，未写入".into());
        }
        let mut clean = item.as_object().cloned().unwrap_or_default();
        for key in SECRET_KEYS {
            if clean.remove(key).is_some() {
                ignored = true;
            }
        }
        let list = existing.as_array_mut().expect("providers array");
        if let Some(found) = list
            .iter_mut()
            .find(|current| current.get("id").and_then(Value::as_str) == Some(id.as_str()))
        {
            let Some(target) = found.as_object_mut() else {
                continue;
            };
            for (key, value) in clean {
                if SECRET_KEYS.contains(&key.as_str()) {
                    continue;
                }
                target.insert(key, value);
            }
        } else {
            list.push(Value::Object(clean));
        }
    }
    Ok(ignored)
}

fn upsert_csv_glossary(glossaries: &mut Value, entries: Vec<Value>) {
    if !glossaries.is_array() {
        *glossaries = json!([]);
    }
    let list = glossaries.as_array_mut().expect("glossaries");
    if let Some(found) = list
        .iter_mut()
        .find(|item| item.get("id").and_then(Value::as_str) == Some("csv-import"))
    {
        let version = found
            .get("version")
            .and_then(Value::as_u64)
            .unwrap_or(1)
            .saturating_add(1);
        if let Some(map) = found.as_object_mut() {
            map.insert("entries".into(), Value::Array(entries));
            map.insert("version".into(), json!(version));
            map.insert("enabled".into(), json!(true));
        }
        return;
    }
    list.push(json!({
        "id": "csv-import",
        "name": "CSV 导入",
        "enabled": true,
        "version": 1,
        "order": list.len(),
        "entries": entries
    }));
}

pub fn parse_glossary_csv(text: &str) -> Result<Vec<Value>, String> {
    let records = parse_csv_records(text.strip_prefix('\u{feff}').unwrap_or(text))?;
    let Some((header_line, header)) = records
        .iter()
        .find(|(_, cells)| !(cells.len() == 1 && cells[0].trim().is_empty()))
    else {
        return Err("CSV 没有词条，未写入".into());
    };
    let header_line = *header_line;
    let expected = [
        "source",
        "target",
        "source_lang",
        "target_lang",
        "enabled",
        "note",
    ];
    if header
        .first()
        .is_some_and(|cell| cell.trim_start_matches('\u{feff}') == "source")
    {
        if header.len() != expected.len()
            || header
                .iter()
                .zip(expected)
                .any(|(cell, want)| cell.trim_start_matches('\u{feff}') != want)
        {
            return Err("CSV 表头无法识别，未写入".into());
        }
    } else {
        return Err("CSV 缺少表头，未写入".into());
    }

    let mut rows = Vec::new();
    for (line, cells) in records
        .into_iter()
        .filter(|(_, cells)| !(cells.len() == 1 && cells[0].trim().is_empty()))
    {
        if line == header_line {
            continue;
        }
        if cells.len() != 6 {
            return Err(format!("第 {} 行列数不对，未写入", line));
        }
        let enabled = match cells[4].trim().to_lowercase().as_str() {
            "" | "1" | "true" | "yes" => true,
            "0" | "false" | "no" => false,
            _ => return Err(format!("第 {} 行的启用值无法识别，未写入", line)),
        };
        rows.push(validate_entry(&json!({
            "source": cells[0],
            "target": cells[1],
            "sourceLang": cells[2],
            "targetLang": cells[3],
            "enabled": enabled,
            "note": cells[5]
        }))?);
    }
    if rows.is_empty() {
        return Err("CSV 没有词条，未写入".into());
    }
    Ok(rows)
}

fn parse_csv_records(text: &str) -> Result<Vec<(usize, Vec<String>)>, String> {
    let chars: Vec<char> = text.chars().collect();
    let mut records = Vec::new();
    let mut cells = Vec::new();
    let mut current = String::new();
    let mut line = 1usize;
    let mut record_line = 1usize;
    let mut field_started = false;
    let mut in_quotes = false;
    let mut after_quote = false;
    let mut index = 0usize;

    let finish_record = |records: &mut Vec<(usize, Vec<String>)>,
                         cells: &mut Vec<String>,
                         current: &mut String,
                         record_line: usize| {
        cells.push(std::mem::take(current));
        records.push((record_line, std::mem::take(cells)));
    };

    while index < chars.len() {
        let ch = chars[index];
        if in_quotes {
            if ch == '"' {
                if chars.get(index + 1) == Some(&'"') {
                    current.push('"');
                    index += 2;
                } else {
                    in_quotes = false;
                    after_quote = true;
                    index += 1;
                }
            } else if ch == '\r' {
                if chars.get(index + 1) == Some(&'\n') {
                    current.push('\r');
                    current.push('\n');
                    index += 2;
                } else {
                    current.push('\r');
                    index += 1;
                }
                line += 1;
            } else {
                if ch == '\n' {
                    line += 1;
                }
                current.push(ch);
                index += 1;
            }
            continue;
        }

        if after_quote {
            match ch {
                ',' => {
                    cells.push(std::mem::take(&mut current));
                    field_started = false;
                    after_quote = false;
                    index += 1;
                }
                '\r' | '\n' => {
                    finish_record(&mut records, &mut cells, &mut current, record_line);
                    field_started = false;
                    after_quote = false;
                    if ch == '\r' && chars.get(index + 1) == Some(&'\n') {
                        index += 2;
                    } else {
                        index += 1;
                    }
                    line += 1;
                    record_line = line;
                }
                _ => {
                    return Err(format!("第 {} 行引号后有无效内容，未写入", line));
                }
            }
            continue;
        }

        match ch {
            ',' => {
                cells.push(std::mem::take(&mut current));
                field_started = false;
                index += 1;
            }
            '"' if !field_started && current.is_empty() => {
                field_started = true;
                in_quotes = true;
                index += 1;
            }
            '"' => {
                return Err(format!("第 {} 行引号位置无效，未写入", line));
            }
            '\r' | '\n' => {
                finish_record(&mut records, &mut cells, &mut current, record_line);
                field_started = false;
                if ch == '\r' && chars.get(index + 1) == Some(&'\n') {
                    index += 2;
                } else {
                    index += 1;
                }
                line += 1;
                record_line = line;
            }
            _ => {
                field_started = true;
                current.push(ch);
                index += 1;
            }
        }
    }

    if in_quotes {
        return Err(format!("第 {} 行 CSV 引号没有闭合，未写入", record_line));
    }
    if after_quote || field_started || !cells.is_empty() || !current.is_empty() {
        finish_record(&mut records, &mut cells, &mut current, record_line);
    }
    Ok(records)
}

fn glossaries_to_csv(glossaries: &Value) -> String {
    let mut lines = vec!["source,target,source_lang,target_lang,enabled,note".to_string()];
    let Some(items) = glossaries.as_array() else {
        return lines.join("\n");
    };
    for library in items {
        let Some(entries) = library.get("entries").and_then(Value::as_array) else {
            continue;
        };
        for entry in entries {
            lines.push(format!(
                "{},{},{},{},{},{}",
                csv_cell(&text_field(entry, &["source"])),
                csv_cell(&text_field(entry, &["target"])),
                csv_cell(&text_field(entry, &["sourceLang", "source_lang"])),
                csv_cell(&text_field(entry, &["targetLang", "target_lang"])),
                if entry
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true)
                {
                    "true"
                } else {
                    "false"
                },
                csv_cell(&text_field(entry, &["note"]))
            ));
        }
    }
    lines.join("\n")
}

fn csv_cell(value: &str) -> String {
    if value.contains([',', '"', '\r', '\n']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

pub fn apply_prepared_config(config: &mut Value, prepared: &PreparedTask) {
    if prepared.passthrough {
        return;
    }
    config["_lexhaloPromptReady"] = json!(true);
    if prepared.generic_prompt {
        config["systemPrompt"] = json!(prepared.system);
        config["userPrompt"] = json!(prepared.user);
    }
    if prepared.native_terms {
        config["_lexhaloTerms"] = json!(prepared
            .terms
            .iter()
            .map(|item| json!({
                "source": item.source,
                "target": item.target,
                "conflict": item.conflict,
                "alternatives": item.alternatives
            }))
            .collect::<Vec<_>>());
        config["_lexhaloSourceText"] = json!(prepared.source_text);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn library(id: &str, enabled: bool, entries: Value) -> Value {
        json!({
            "id": id,
            "name": id,
            "enabled": enabled,
            "version": 1,
            "entries": entries
        })
    }

    fn entry(source: &str, target: &str, source_lang: &str, target_lang: &str) -> Value {
        json!({
            "id": format!("{source}-{target}"),
            "source": source,
            "target": target,
            "sourceLang": source_lang,
            "targetLang": target_lang,
            "enabled": true
        })
    }

    fn openai_instance() -> Value {
        json!({
            "type": "openai",
            "baseUrl": "https://example.test/v1",
            "model": "m",
            "systemPrompt": "系统 {{to}}",
            "userPrompt": "只翻译 {{text}}"
        })
    }

    #[test]
    fn longer_term_wins_and_conflict_is_visible() {
        let glossaries = json!([
            library(
                "a",
                true,
                json!([
                    entry("机器", "机器", "", "zh-CN"),
                    entry("机器学习", "机器学习", "", "zh-CN")
                ])
            ),
            library(
                "b",
                true,
                json!([
                    entry("API", "接口", "", "zh-CN"),
                    entry("api", "应用程序接口", "en", "zh-CN")
                ])
            )
        ]);
        let report = match_terms(
            "使用机器学习调用 API",
            "en",
            "zh-CN",
            &glossaries,
            &["a".into(), "b".into()],
        );
        assert!(report.hits.iter().any(|hit| hit.source == "机器学习"));
        assert!(!report.hits.iter().any(|hit| hit.source == "机器"));
        let api = report
            .hits
            .iter()
            .find(|hit| hit.source.eq_ignore_ascii_case("API"))
            .unwrap();
        assert!(api.conflict);
        assert!(
            api.alternatives.iter().any(|item| item == "应用程序接口")
                || api.target == "应用程序接口"
                || api.target == "接口"
        );
    }

    #[test]
    fn language_case_and_boundary() {
        let glossaries = json!([library(
            "a",
            true,
            json!([
                entry("API", "接口", "en", "zh-CN"),
                entry("API", "エーピーアイ", "en", "ja"),
                entry("术语", "glossary", "zh-CN", "en")
            ])
        )]);
        let zh = match_terms(
            "The API is ready",
            "en",
            "zh-CN",
            &glossaries,
            &["a".into()],
        );
        assert_eq!(zh.hits.len(), 1);
        assert_eq!(zh.hits[0].target, "接口");
        let inside = match_terms("APIs", "en", "zh-CN", &glossaries, &["a".into()]);
        assert!(inside.hits.is_empty());
        let wrong_target = match_terms("术语", "zh-CN", "ja", &glossaries, &["a".into()]);
        assert!(wrong_target.hits.is_empty());
    }

    #[test]
    fn terms_are_appended_without_a_placeholder() {
        let glossaries = json!([library(
            "a",
            true,
            json!([entry("API", "接口", "", "zh-CN")])
        )]);
        let experts = json!([{
            "id": "e1",
            "enabled": true,
            "version": 3,
            "systemPrompt": "专家",
            "userPrompt": "翻译 {{text}}",
            "directionOverrides": [{
                "source": "en",
                "target": "ja",
                "systemPrompt": "日语专家",
                "userPrompt": "译到日语 {{text}}"
            }]
        }]);
        let prepared = prepare_task(PrepareArgs {
            experts: &experts,
            glossaries: &glossaries,
            expert_id: Some("e1"),
            glossary_ids: &["a".into()],
            instance: &openai_instance(),
            text: "Call API now",
            source_lang: "en",
            target_lang: "zh-CN",
            context: None,
        });
        assert!(prepared.expert_applied);
        assert!(prepared.terms_applied);
        assert!(prepared.user.contains("Call API now"));
        assert!(prepared.user.contains("接口"));
        assert!(!prepared.user.contains("{{text}}"));
        let deepl = json!({"type":"deepl","apiType":"free"});
        let blocked = prepare_task(PrepareArgs {
            experts: &experts,
            glossaries: &glossaries,
            expert_id: Some("e1"),
            glossary_ids: &["a".into()],
            instance: &deepl,
            text: "Call API now",
            source_lang: "en",
            target_lang: "zh-CN",
            context: None,
        });
        assert!(!blocked.expert_applied);
        assert!(!blocked.terms_applied);
        assert!(blocked.note.contains("专家未发送"));
        assert!(blocked.note.contains("术语未发送"));
    }

    #[test]
    fn direction_override_and_cache_identity() {
        cache_clear_for_test();
        let experts = json!([{
            "id": "e1",
            "enabled": true,
            "version": 2,
            "systemPrompt": "默认",
            "userPrompt": "{{text}}",
            "directionOverrides": [{
                "source": "en",
                "target": "ja",
                "systemPrompt": "仅日语",
                "userPrompt": "日语 {{text}}"
            }]
        }]);
        let glossaries = json!([]);
        let first = prepare_task(PrepareArgs {
            experts: &experts,
            glossaries: &glossaries,
            expert_id: Some("e1"),
            glossary_ids: &[],
            instance: &openai_instance(),
            text: "hello",
            source_lang: "en",
            target_lang: "ja",
            context: None,
        });
        assert!(first.system.contains("仅日语"));
        cache_put(&first.cache_material, "こんにちは".into());
        assert_eq!(
            cache_get(&first.cache_material).as_deref(),
            Some("こんにちは")
        );
        let mut changed = experts.clone();
        changed[0]["version"] = json!(3);
        let second = prepare_task(PrepareArgs {
            experts: &changed,
            glossaries: &glossaries,
            expert_id: Some("e1"),
            glossary_ids: &[],
            instance: &openai_instance(),
            text: "hello",
            source_lang: "en",
            target_lang: "ja",
            context: None,
        });
        assert_ne!(first.cache_material, second.cache_material);
        assert!(cache_get(&second.cache_material).is_none());
    }

    #[test]
    fn ollama_context_window_changes_the_cache_key() {
        let small = json!({"type":"ollama","endpoint":"http://127.0.0.1:11434","model":"m","contextWindow":2048});
        let mut large = small.clone();
        large["contextWindow"] = json!(8192);
        let prepare = |instance: &Value| {
            prepare_task(PrepareArgs {
                experts: &Value::Null,
                glossaries: &Value::Null,
                expert_id: None,
                glossary_ids: &[],
                instance,
                text: "hello",
                source_lang: "en",
                target_lang: "zh-CN",
                context: None,
            })
        };
        assert_ne!(
            prepare(&small).cache_material,
            prepare(&large).cache_material
        );
    }

    #[test]
    fn source_placeholder_is_not_expanded_twice() {
        let expanded = expand_template("前 {{text}} 后", "含有 {{to}} 的原文", "英语", "中文");
        assert_eq!(expanded, "前 含有 {{to}} 的原文 后");
    }

    #[test]
    fn csv_and_json_reject_without_writing() {
        let err = parse_glossary_csv("source,target\nA,B\n").unwrap_err();
        assert!(err.contains("未写入"));
        let mut experts = json!([]);
        let mut glossaries = json!([{"id":"keep"}]);
        let mut scene = default_scene();
        let mut providers = json!([{"id":"p","type":"openai","apiKey":"secret"}]);
        let before = providers.clone();
        let bad = apply_import(
            "glossaries-json",
            "{\"kind\":\"lexhalo-glossary\",\"version\":2}",
            &mut experts,
            &mut glossaries,
            &mut scene,
            &mut providers,
        );
        assert!(bad.is_err());
        assert_eq!(glossaries, json!([{"id":"keep"}]));
        assert_eq!(providers, before);
        let csv =
            "source,target,source_lang,target_lang,enabled,note\nAPI,接口,en,zh-CN,true,产品名\n";
        let entries = parse_glossary_csv(csv).unwrap();
        assert_eq!(entries[0]["target"], "接口");
        let quoted = "source,target,source_lang,target_lang,enabled,note\n\"A,B\",\"译\"\"文\",,zh-CN,false,\n";
        assert!(parse_glossary_csv(quoted).is_ok());
        let unclosed = "source,target,source_lang,target_lang,enabled,note\n\"A,B,\n\n";
        assert!(parse_glossary_csv(unclosed).unwrap_err().contains("未写入"));
        let trailing =
            "source,target,source_lang,target_lang,enabled,note\n\"A\"oops,B,,zh-CN,true,\n";
        assert!(parse_glossary_csv(trailing).unwrap_err().contains("未写入"));
    }

    #[test]
    fn csv_round_trips_multiline_quoted_fields_and_crlf() {
        let glossaries = json!([library(
            "g",
            true,
            json!([{
                "source": "A,B",
                "target": "译\"文",
                "sourceLang": "en",
                "targetLang": "zh-CN",
                "enabled": true,
                "note": "第一行\n第二行，\"带引号\""
            }])
        )]);
        let csv = glossaries_to_csv(&glossaries);
        let entries = parse_glossary_csv(&csv).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["source"], "A,B");
        assert_eq!(entries[0]["target"], "译\"文");
        assert_eq!(entries[0]["note"], "第一行\n第二行，\"带引号\"");

        let crlf = csv.replace('\n', "\r\n");
        let entries = parse_glossary_csv(&crlf).unwrap();
        assert_eq!(entries[0]["note"], "第一行\r\n第二行，\"带引号\"");
        let quoted_bom = "\u{feff}\"source\",target,source_lang,target_lang,enabled,note\r\nAPI,接口,en,zh-CN,true,\"一行\r下一行\"";
        let entries = parse_glossary_csv(quoted_bom).unwrap();
        assert_eq!(entries[0]["note"], "一行\r下一行");
    }

    #[test]
    fn oversized_terms_are_not_sent_or_counted_as_success() {
        let huge = "词".repeat(2_500);
        let glossaries = json!([library(
            "g",
            true,
            json!([entry(&huge, &huge, "", "zh-CN")])
        )]);
        let prepared = prepare_task(PrepareArgs {
            experts: &json!([]),
            glossaries: &glossaries,
            expert_id: None,
            glossary_ids: &["g".into()],
            instance: &openai_instance(),
            text: &huge,
            source_lang: "en",
            target_lang: "zh-CN",
            context: None,
        });
        assert!(prepared.terms.is_empty());
        assert!(!prepared.terms_applied);
        assert!(prepared.note.contains("超出发送预算"));
        assert!(prepared.user.chars().count() < MAX_TERM_CHARS);
    }

    #[test]
    fn conflicting_alternatives_share_the_same_term_budget() {
        let source = "API";
        let first = "首选译法".repeat(500);
        let second = "备选译法".repeat(500);
        let glossaries = json!([library(
            "g",
            true,
            json!([
                entry(source, &first, "en", "zh-CN"),
                entry(source, &second, "en", "zh-CN")
            ])
        )]);
        let report = match_terms("API", "en", "zh-CN", &glossaries, &["g".into()]);
        assert!(report.hits.is_empty());
        assert!(report.truncated);
        assert!(term_budget_cost(&report.hits, true) <= MAX_TERM_CHARS);
    }

    #[test]
    fn migration_keeps_custom_prompt_and_skips_builtin() {
        let providers = json!([
            {"id":"a","type":"openai","name":"甲","promptTemplate":"standard","systemPrompt":"你是一个精炼严谨的专业翻译引擎。只输出翻译结果，不提供解释说明。","userPrompt":"请将以下文本从 {{from}} 翻译为 {{to}}，只输出译文并保留段落：\n\n{{text}}"},
            {"id":"b","type":"openai","name":"乙","promptTemplate":"custom","systemPrompt":"自定义系统","userPrompt":"自定义 {{text}}"}
        ]);
        let mut experts = Value::Null;
        let mut glossaries = Value::Null;
        let mut scene = Value::Null;
        migrate_settings(&mut experts, &mut glossaries, &mut scene, &providers);
        let list = experts.as_array().unwrap();
        assert!(list.iter().any(|item| item["id"] == "builtin-standard"));
        assert!(list.iter().any(|item| item["id"] == "migrated-b"));
        assert!(!list.iter().any(|item| item["id"] == "migrated-a"));
        assert_eq!(glossaries[0]["enabled"], false);
        migrate_settings(&mut experts, &mut glossaries, &mut scene, &providers);
        assert_eq!(
            experts
                .as_array()
                .unwrap()
                .iter()
                .filter(|item| item["id"] == "migrated-b")
                .count(),
            1
        );
    }

    #[test]
    fn bundle_import_strips_secrets_and_keeps_existing_key_field() {
        let mut experts = json!([]);
        let mut glossaries = json!([]);
        let mut scene = default_scene();
        let mut providers =
            json!([{"id":"p1","type":"openai","name":"旧","apiKey":"keep-me","model":"old"}]);
        let file = r#"{
          "kind":"lexhalo-content",
          "version":1,
          "providers":[{"id":"p1","type":"openai","name":"新","model":"new","apiKey":"from-file"},{"id":"p2","type":"deepl","name":"D","apiType":"free","authKey":"nope"}],
          "experts":[{"id":"e","name":"专家","systemPrompt":"s","userPrompt":"u {{text}}"}],
          "glossaries":[{"id":"g","name":"库","enabled":true,"version":1,"entries":[{"source":"A","target":"B","targetLang":"zh-CN"}]}],
          "scenePrefs":{"inputInstanceIds":["p1"],"selectionInstanceIds":null,"screenshotInstanceIds":null,"defaultExpertId":"e","defaultGlossaryIds":["g"]}
        }"#;
        let message = apply_import(
            "bundle",
            file,
            &mut experts,
            &mut glossaries,
            &mut scene,
            &mut providers,
        )
        .unwrap();
        assert!(message.contains("密钥"));
        assert_eq!(providers[0]["apiKey"], "keep-me");
        assert_eq!(providers[0]["model"], "new");
        assert!(providers[1].get("authKey").is_none());
        assert_eq!(experts[0]["id"], "e");
    }

    #[test]
    fn reference_context_appends_to_system_and_updates_cache_key() {
        let plain = prepare_task(PrepareArgs {
            experts: &json!([]),
            glossaries: &json!([]),
            expert_id: None,
            glossary_ids: &[],
            instance: &openai_instance(),
            text: "It owns the buffer.",
            source_lang: "en",
            target_lang: "zh-CN",
            context: None,
        });
        let with_ctx = prepare_task(PrepareArgs {
            experts: &json!([]),
            glossaries: &json!([]),
            expert_id: None,
            glossary_ids: &[],
            instance: &openai_instance(),
            text: "It owns the buffer.",
            source_lang: "en",
            target_lang: "zh-CN",
            context: Some("Title: Rust Ownership"),
        });
        assert!(with_ctx.system.contains("Reference context"));
        assert!(with_ctx.system.contains("Title: Rust Ownership"));
        assert_ne!(plain.cache_material, with_ctx.cache_material);
    }
}
