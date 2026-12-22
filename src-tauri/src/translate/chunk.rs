//! 传统机翻长文本安全分段器：优先按换行 → 句末标点 → 空白切分，保持 Unicode 字符边界完整并保留原始分隔符。

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TextChunk<'a> {
    pub text: &'a str,
    pub trailing_sep: &'a str,
}

/// 返回传统机翻服务的单次请求建议字符上限；LLM 服务返回 `None`（保持完整上下文）。
pub fn mt_chunk_limit(kind: &str) -> Option<usize> {
    match kind {
        "baidu" | "youdao" | "tencent-tmt" => Some(2_000),
        "aliyun-mt" | "volcengine-translate" | "caiyun" | "niutrans" => Some(4_000),
        "google-free" | "microsoft-free" | "google-translate" | "azure-translator" | "deeplx" => {
            Some(4_500)
        }
        "deepl" => Some(10_000),
        _ => None,
    }
}

/// 按字符数上限 `max_chars` 将 `text` 切分为有序块；不超过上限时原样返回单块。
pub fn split_text_for_mt(text: &str, max_chars: usize) -> Vec<TextChunk<'_>> {
    if text.is_empty() || max_chars == 0 {
        return vec![TextChunk {
            text,
            trailing_sep: "",
        }];
    }
    let char_offsets: Vec<(usize, char)> = text.char_indices().collect();
    let total_chars = char_offsets.len();
    if total_chars <= max_chars {
        return vec![TextChunk {
            text,
            trailing_sep: "",
        }];
    }

    let mut chunks = Vec::new();
    let mut start_idx = 0usize;

    while start_idx < total_chars {
        let remaining = total_chars - start_idx;
        if remaining <= max_chars {
            let start_byte = char_offsets[start_idx].0;
            chunks.push(TextChunk {
                text: &text[start_byte..],
                trailing_sep: "",
            });
            break;
        }

        let end_idx = start_idx + max_chars;
        let min_idx = start_idx + (max_chars / 2).max(1);

        let mut newline_cut: Option<usize> = None;
        let mut sentence_cut: Option<usize> = None;
        let mut space_cut: Option<usize> = None;

        for idx in (min_idx..=end_idx).rev() {
            let prev = char_offsets[idx - 1].1;
            let next = char_offsets.get(idx).map(|(_, c)| *c);

            if prev == '\n' {
                newline_cut = Some(idx);
                break;
            }
            if sentence_cut.is_none()
                && (matches!(prev, '。' | '！' | '？')
                    || (matches!(prev, '.' | '!' | '?') && next.is_some_and(char::is_whitespace)))
            {
                sentence_cut = Some(idx);
            }
            if space_cut.is_none() && next.is_some_and(char::is_whitespace) {
                space_cut = Some(idx);
            }
        }

        let raw_cut_idx = newline_cut
            .or(sentence_cut)
            .or(space_cut)
            .unwrap_or(end_idx);

        // 将切分点前后的连续空白（含换行）归入 trailing_sep，确保块正文干净且拼回后版式不变。
        let mut content_end_idx = raw_cut_idx;
        if newline_cut.is_some() || sentence_cut.is_some() || space_cut.is_some() {
            while content_end_idx > start_idx && char_offsets[content_end_idx - 1].1.is_whitespace()
            {
                content_end_idx -= 1;
            }
        }
        let mut next_start_idx = raw_cut_idx;
        while next_start_idx < total_chars && char_offsets[next_start_idx].1.is_whitespace() {
            next_start_idx += 1;
        }

        // 若整段都是空白，退回按 raw_cut_idx 推进避免空死循环。
        if content_end_idx == start_idx {
            content_end_idx = raw_cut_idx;
            next_start_idx = raw_cut_idx;
        }

        let start_byte = char_offsets[start_idx].0;
        let content_end_byte = if content_end_idx < total_chars {
            char_offsets[content_end_idx].0
        } else {
            text.len()
        };
        let next_start_byte = if next_start_idx < total_chars {
            char_offsets[next_start_idx].0
        } else {
            text.len()
        };

        chunks.push(TextChunk {
            text: &text[start_byte..content_end_byte],
            trailing_sep: &text[content_end_byte..next_start_byte],
        });
        start_idx = next_start_idx;
    }

    chunks
}

pub fn join_translated_chunks(chunks: &[TextChunk<'_>], translated: &[String]) -> String {
    let mut out = String::new();
    for (chunk, result) in chunks.iter().zip(translated.iter()) {
        out.push_str(result);
        out.push_str(chunk.trailing_sep);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_short_text_as_single_chunk() {
        let chunks = split_text_for_mt("Hello world\n第二行", 100);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].text, "Hello world\n第二行");
        assert_eq!(chunks[0].trailing_sep, "");
    }

    #[test]
    fn prefers_newline_then_sentence_then_whitespace() {
        let text = "First paragraph here.\n\nSecond paragraph here.";
        let chunks = split_text_for_mt(text, 25);
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].text, "First paragraph here.");
        assert_eq!(chunks[0].trailing_sep, "\n\n");
        assert_eq!(chunks[1].text, "Second paragraph here.");
        assert_eq!(chunks[1].trailing_sep, "");

        let cjk = "第一句话结束。第二句话继续延伸到这里。";
        let cjk_chunks = split_text_for_mt(cjk, 10);
        assert_eq!(cjk_chunks[0].text, "第一句话结束。");
        assert_eq!(
            join_translated_chunks(
                &cjk_chunks,
                &cjk_chunks
                    .iter()
                    .map(|c| c.text.to_string())
                    .collect::<Vec<_>>()
            ),
            cjk
        );
    }

    #[test]
    fn never_splits_multibyte_or_emoji_and_preserves_roundtrip() {
        let text = "🚀✨你好世界🌍🎉测试长文本切分😀😁😂🤣😃😄😅😆😉😊";
        let chunks = split_text_for_mt(text, 8);
        assert!(chunks.len() >= 3);
        for c in &chunks {
            assert!(c.text.chars().count() <= 8);
        }
        let joined = join_translated_chunks(
            &chunks,
            &chunks
                .iter()
                .map(|c| c.text.to_string())
                .collect::<Vec<_>>(),
        );
        assert_eq!(joined, text);
    }

    #[test]
    fn mt_chunk_limit_applies_only_to_traditional_mt() {
        assert_eq!(mt_chunk_limit("baidu"), Some(2_000));
        assert_eq!(mt_chunk_limit("google-free"), Some(4_500));
        assert_eq!(mt_chunk_limit("deepl"), Some(10_000));
        assert_eq!(mt_chunk_limit("openai"), None);
        assert_eq!(mt_chunk_limit("claude"), None);
        assert_eq!(mt_chunk_limit("gemini"), None);
    }
}
