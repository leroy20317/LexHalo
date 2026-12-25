use super::{azure, deepl, google, keyless, BrowserPreparedSegment};
use crate::content::{self, PreparedTask};
use crate::lang_map;
use crate::net::NetError;
use serde_json::{json, Value};
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

const TAG_OPEN_PREFIX: &str = "<lh-seg";
const TAG_CLOSE: &str = "</lh-seg>";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BatchStrategy {
    GenericPromptLlm { max_items: usize, max_chars: usize },
    NativeArrayMt { max_items: usize, max_chars: usize },
    Single,
}

pub(crate) fn strategy_for(kind: &str) -> BatchStrategy {
    match kind {
        "openai" | "openai-responses" | "claude" | "gemini" | "azure-openai" | "ollama" => {
            BatchStrategy::GenericPromptLlm {
                max_items: 8,
                max_chars: 2_400,
            }
        }
        "bilibili" => BatchStrategy::GenericPromptLlm {
            max_items: 4,
            max_chars: 1_200,
        },
        "microsoft-free" | "google-free" | "deepl" | "azure-translator" | "google-translate" => {
            BatchStrategy::NativeArrayMt {
                max_items: 12,
                max_chars: 3_200,
            }
        }
        _ => BatchStrategy::Single,
    }
}

fn contains_batch_tag(text: &str) -> bool {
    text.contains(TAG_OPEN_PREFIX) || text.contains(TAG_CLOSE)
}

pub(crate) fn plan_groups(segments: &[&BrowserPreparedSegment], kind: &str) -> Vec<Vec<usize>> {
    if segments.is_empty() {
        return Vec::new();
    }
    let strategy = strategy_for(kind);
    let (max_items, max_chars, is_llm) = match strategy {
        BatchStrategy::GenericPromptLlm {
            max_items,
            max_chars,
        } => (max_items, max_chars, true),
        BatchStrategy::NativeArrayMt {
            max_items,
            max_chars,
        } => (max_items, max_chars, false),
        BatchStrategy::Single => return (0..segments.len()).map(|i| vec![i]).collect(),
    };

    let mut groups: Vec<Vec<usize>> = Vec::new();
    let mut current: Vec<usize> = Vec::new();
    let mut current_chars = 0usize;

    for (idx, seg) in segments.iter().enumerate() {
        let seg_chars = seg.text.chars().count();
        let isolate = is_llm
            && (seg.prepared.passthrough
                || !seg.prepared.generic_prompt
                || seg.prepared.terms_applied
                || contains_batch_tag(&seg.text));

        if isolate {
            if !current.is_empty() {
                groups.push(std::mem::take(&mut current));
                current_chars = 0;
            }
            groups.push(vec![idx]);
            continue;
        }

        let same_system = match current.first() {
            Some(&first_idx) if is_llm => {
                segments[first_idx].prepared.system == seg.prepared.system
            }
            _ => true,
        };

        let fits = current.is_empty()
            || (same_system
                && current.len() < max_items
                && current_chars.saturating_add(seg_chars) <= max_chars);

        if !fits {
            groups.push(std::mem::take(&mut current));
            current_chars = 0;
        }
        current.push(idx);
        current_chars = current_chars.saturating_add(seg_chars);
    }

    if !current.is_empty() {
        groups.push(current);
    }
    groups
}

pub(crate) fn format_llm_batch_input(texts: &[&str]) -> String {
    texts
        .iter()
        .enumerate()
        .map(|(i, text)| format!("<lh-seg id=\"{i}\">\n{text}\n</lh-seg>"))
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn build_llm_batch_config(
    base_secrets: &Value,
    first_prepared: &PreparedTask,
    first_text: &str,
    merged_input: &str,
    source_lang: &str,
    target_lang: &str,
) -> Value {
    let mut cfg = base_secrets.clone();
    content::apply_prepared_config(&mut cfg, first_prepared);

    let base_system = cfg
        .get("systemPrompt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let batch_rule = "The user message contains multiple segments wrapped in <lh-seg id=\"N\">...</lh-seg>. Translate each segment independently and return ONLY the translated segments in the same order, each wrapped in its exact <lh-seg id=\"N\">...</lh-seg> tag. Do not add explanations, merge segments, or omit any tag.";
    let system_prompt = if base_system.trim().is_empty() {
        batch_rule.to_string()
    } else {
        format!("{base_system}\n\n{batch_rule}")
    };
    cfg["systemPrompt"] = json!(system_prompt);

    let user_prompt = if first_prepared.user.matches(first_text).count() == 1 {
        first_prepared.user.replacen(first_text, merged_input, 1)
    } else {
        let from = lang_map::openai_lang_label(source_lang);
        let to = lang_map::openai_lang_label(target_lang);
        format!("Translate the following segments from {from} to {to}:\n{merged_input}")
    };
    cfg["userPrompt"] = json!(user_prompt);
    cfg
}

fn strip_outer_code_fence(raw: &str) -> &str {
    let trimmed = raw.trim();
    if !trimmed.starts_with("```") {
        return trimmed;
    }
    let Some(first_nl) = trimmed.find('\n') else {
        return trimmed;
    };
    let rest = &trimmed[first_nl + 1..];
    let Some(end_fence) = rest.rfind("```") else {
        return trimmed;
    };
    if rest[end_fence + 3..].trim().is_empty() {
        rest[..end_fence].trim()
    } else {
        trimmed
    }
}

pub(crate) fn parse_llm_batch_output(output: &str, expected: usize) -> Option<Vec<String>> {
    if expected == 0 {
        return Some(Vec::new());
    }
    let body = strip_outer_code_fence(output);
    if !body.starts_with(TAG_OPEN_PREFIX) || !body.ends_with(TAG_CLOSE) {
        return None;
    }

    let mut rest = body;
    let mut results = Vec::with_capacity(expected);
    for i in 0..expected {
        rest = rest.trim_start();
        let open = format!("<lh-seg id=\"{i}\">");
        rest = rest.strip_prefix(&open)?;
        let close_pos = rest.find(TAG_CLOSE)?;
        let inner = &rest[..close_pos];
        if inner.contains(TAG_OPEN_PREFIX) {
            return None;
        }
        let cleaned = inner.trim();
        if cleaned.is_empty() {
            return None;
        }
        results.push(cleaned.to_string());
        rest = &rest[close_pos + TAG_CLOSE.len()..];
    }

    if !rest.trim().is_empty() {
        return None;
    }
    Some(results)
}

pub(crate) async fn translate_native_batch(
    client: &reqwest::Client,
    kind: &str,
    secrets: &Value,
    texts: &[&str],
    source_lang: &str,
    target_lang: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<Vec<String>, NetError> {
    match kind {
        "microsoft-free" => {
            keyless::translate_microsoft_batch(
                client,
                secrets,
                texts,
                source_lang,
                target_lang,
                cancel,
            )
            .await
        }
        "google-free" => {
            keyless::translate_google_batch(
                client,
                secrets,
                texts,
                source_lang,
                target_lang,
                cancel,
            )
            .await
        }
        "deepl" => {
            deepl::translate_batch(client, secrets, texts, source_lang, target_lang, cancel).await
        }
        "azure-translator" => {
            azure::translate_batch(client, secrets, texts, source_lang, target_lang, cancel).await
        }
        "google-translate" => {
            google::translate_batch(client, secrets, texts, source_lang, target_lang, cancel).await
        }
        other => Err(NetError::new(
            "protocol",
            format!("{other} 不支持原生批量请求"),
        )),
    }
}

pub(crate) fn is_rate_limit(err: &NetError) -> bool {
    err.kind == "rate_limit" || err.status == Some(429)
}

pub(crate) fn is_batch_fallback_error(err: &NetError) -> bool {
    err.kind == "protocol"
}

pub(crate) async fn sleep_with_cancel(duration: Duration, cancel: &Arc<AtomicBool>) -> bool {
    let slice = Duration::from_millis(25);
    let mut elapsed = Duration::ZERO;
    while elapsed < duration {
        if cancel.load(Ordering::SeqCst) {
            return false;
        }
        let step = (duration - elapsed).min(slice);
        tokio::time::sleep(step).await;
        elapsed += step;
    }
    !cancel.load(Ordering::SeqCst)
}

#[cfg(not(test))]
const RATE_LIMIT_DELAYS_MS: [u64; 2] = [800, 2_000];
#[cfg(test)]
const RATE_LIMIT_DELAYS_MS: [u64; 2] = [10, 20];

pub(crate) async fn run_with_rate_limit_backoff<T, F, Fut>(
    cancel: &Arc<AtomicBool>,
    mut op: F,
) -> Result<T, NetError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, NetError>>,
{
    let mut retry_idx = 0usize;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(NetError::new("cancelled", "已取消"));
        }
        match op().await {
            Ok(value) => return Ok(value),
            Err(err) => {
                if !is_rate_limit(&err) || retry_idx >= RATE_LIMIT_DELAYS_MS.len() {
                    return Err(err);
                }
                let delay = Duration::from_millis(RATE_LIMIT_DELAYS_MS[retry_idx]);
                retry_idx += 1;
                if !sleep_with_cancel(delay, cancel).await {
                    return Err(NetError::new("cancelled", "已取消"));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_seg(id: &str, text: &str, system: &str, generic: bool) -> BrowserPreparedSegment {
        BrowserPreparedSegment {
            id: id.to_string(),
            text: text.to_string(),
            text_version: 1,
            prepared: PreparedTask {
                system: system.to_string(),
                user: format!("Translate:\n{text}"),
                source_text: text.to_string(),
                terms: Vec::new(),
                expert_applied: false,
                terms_applied: false,
                note: String::new(),
                prompt_hash: String::new(),
                glossary_fingerprint: String::new(),
                expert_id: String::new(),
                expert_version: 0,
                generic_prompt: generic,
                native_terms: false,
                render_markdown: generic,
                cache_material: format!("mat-{id}"),
                passthrough: false,
            },
            privacy_replacements: Vec::new(),
        }
    }

    #[test]
    fn plan_groups_splits_by_items_chars_tags_and_system() {
        let s0 = make_seg("0", &"a".repeat(1500), "sysA", true);
        let s1 = make_seg("1", &"b".repeat(1000), "sysA", true);
        let s2 = make_seg("2", "contains <lh-seg id=\"0\"> tag", "sysA", true);
        let s3 = make_seg("3", "hello", "sysA", true);
        let s4 = make_seg("4", "world", "sysB", true);
        let s5 = make_seg("5", "again", "sysB", true);
        let refs = vec![&s0, &s1, &s2, &s3, &s4, &s5];
        let groups = plan_groups(&refs, "openai");
        assert_eq!(groups, vec![vec![0], vec![1], vec![2], vec![3], vec![4, 5]]);

        let many: Vec<BrowserPreparedSegment> = (0..15)
            .map(|i| make_seg(&i.to_string(), "hi", "", false))
            .collect();
        let many_refs: Vec<&BrowserPreparedSegment> = many.iter().collect();
        let mt_groups = plan_groups(&many_refs, "microsoft-free");
        assert_eq!(mt_groups.len(), 2);
        assert_eq!(mt_groups[0].len(), 12);
        assert_eq!(mt_groups[1].len(), 3);

        let mut term_seg = make_seg("t", "LexHalo", "sysA", true);
        term_seg.prepared.terms_applied = true;
        let plain_seg = make_seg("p", "plain", "sysA", true);
        let term_groups = plan_groups(&[&plain_seg, &term_seg, &plain_seg], "openai");
        assert_eq!(term_groups, vec![vec![0], vec![1], vec![2]]);
    }

    #[test]
    fn parse_llm_batch_output_handles_valid_fenced_and_invalid_shapes() {
        let ok = "<lh-seg id=\"0\">\n第一句\n</lh-seg>\n<lh-seg id=\"1\">第二句</lh-seg>";
        assert_eq!(
            parse_llm_batch_output(ok, 2),
            Some(vec!["第一句".to_string(), "第二句".to_string()])
        );

        let fenced = "```xml\n<lh-seg id=\"0\">甲</lh-seg>\n<lh-seg id=\"1\">乙</lh-seg>\n```";
        assert_eq!(
            parse_llm_batch_output(fenced, 2),
            Some(vec!["甲".to_string(), "乙".to_string()])
        );

        assert_eq!(
            parse_llm_batch_output("Here is output:\n<lh-seg id=\"0\">甲</lh-seg>", 1),
            None
        );
        assert_eq!(
            parse_llm_batch_output(
                "<lh-seg id=\"1\">乙</lh-seg><lh-seg id=\"0\">甲</lh-seg>",
                2
            ),
            None
        );
        assert_eq!(
            parse_llm_batch_output("<lh-seg id=\"0\"> </lh-seg>", 1),
            None
        );
        assert_eq!(
            parse_llm_batch_output("<lh-seg id=\"0\">甲</lh-seg>", 2),
            None
        );
    }
}
