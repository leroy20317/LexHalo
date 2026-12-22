//! 本地敏感信息脱敏与无损还原。

use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedactionResult {
    pub masked: String,
    pub replacements: Vec<(String, String)>,
}

const TOKEN_PREFIXES: &[(&str, usize, bool)] = &[
    ("github_pat_", 24, false),
    ("sk-proj-", 16, false),
    ("sk-ant-", 16, false),
    ("xoxb-", 16, false),
    ("xoxp-", 16, false),
    ("ghp_", 16, false),
    ("gho_", 16, false),
    ("ghu_", 16, false),
    ("ghs_", 16, false),
    ("ghr_", 16, false),
    ("AKIA", 20, true),
    ("AIza", 24, false),
    ("sk-", 16, false),
];

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

fn is_bearer_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
}

fn is_jwt_part_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

fn is_email_local_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'%' | b'+' | b'-')
}

fn is_email_domain_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')
}

fn has_left_boundary(bytes: &[u8], pos: usize) -> bool {
    if pos == 0 {
        return true;
    }
    let prev = bytes[pos - 1];
    !prev.is_ascii_alphanumeric() && prev != b'_'
}

fn has_right_boundary(bytes: &[u8], end: usize) -> bool {
    end >= bytes.len() || (!bytes[end].is_ascii_alphanumeric() && bytes[end] != b'_')
}

fn match_bearer(bytes: &[u8], pos: usize) -> Option<usize> {
    if !has_left_boundary(bytes, pos) || pos + 7 >= bytes.len() {
        return None;
    }
    if !bytes[pos..pos + 6].eq_ignore_ascii_case(b"bearer") || bytes[pos + 6] != b' ' {
        return None;
    }
    let mut cursor = pos + 7;
    while cursor < bytes.len() && bytes[cursor] == b' ' {
        cursor += 1;
    }
    let token_start = cursor;
    while cursor < bytes.len() && is_bearer_token_char(bytes[cursor]) {
        cursor += 1;
    }
    if cursor - token_start < 16 {
        return None;
    }
    if !has_right_boundary(bytes, cursor)
        && cursor < bytes.len()
        && is_bearer_token_char(bytes[cursor])
    {
        return None;
    }
    Some(cursor)
}

fn match_jwt(bytes: &[u8], pos: usize) -> Option<usize> {
    if !has_left_boundary(bytes, pos) || !bytes[pos..].starts_with(b"eyJ") {
        return None;
    }
    let mut cursor = pos;
    let p1_start = cursor;
    while cursor < bytes.len() && is_jwt_part_char(bytes[cursor]) {
        cursor += 1;
    }
    if cursor - p1_start < 8 || cursor >= bytes.len() || bytes[cursor] != b'.' {
        return None;
    }
    cursor += 1;
    let p2_start = cursor;
    while cursor < bytes.len() && is_jwt_part_char(bytes[cursor]) {
        cursor += 1;
    }
    if cursor - p2_start < 8 || cursor >= bytes.len() || bytes[cursor] != b'.' {
        return None;
    }
    cursor += 1;
    let p3_start = cursor;
    while cursor < bytes.len() && is_jwt_part_char(bytes[cursor]) {
        cursor += 1;
    }
    if cursor - p3_start < 8 {
        return None;
    }
    if cursor < bytes.len() && (is_token_char(bytes[cursor]) || bytes[cursor] == b'.') {
        return None;
    }
    Some(cursor)
}

fn match_known_token(bytes: &[u8], pos: usize) -> Option<usize> {
    if !has_left_boundary(bytes, pos) {
        return None;
    }
    for &(prefix, min_len, upper_only) in TOKEN_PREFIXES {
        if bytes[pos..].starts_with(prefix.as_bytes()) {
            let mut cursor = pos + prefix.len();
            while cursor < bytes.len() {
                let b = bytes[cursor];
                let ok = if upper_only {
                    b.is_ascii_uppercase() || b.is_ascii_digit()
                } else {
                    is_token_char(b)
                };
                if !ok {
                    break;
                }
                cursor += 1;
            }
            if cursor - pos >= min_len && has_right_boundary(bytes, cursor) {
                return Some(cursor);
            }
        }
    }
    None
}

fn match_email(bytes: &[u8], pos: usize) -> Option<usize> {
    if pos > 0 && (is_email_local_char(bytes[pos - 1]) || bytes[pos - 1] == b'@') {
        return None;
    }
    let mut cursor = pos;
    while cursor < bytes.len() && is_email_local_char(bytes[cursor]) {
        cursor += 1;
    }
    let local_len = cursor - pos;
    if local_len == 0 || local_len > 64 || cursor >= bytes.len() || bytes[cursor] != b'@' {
        return None;
    }
    if bytes[pos] == b'.' || bytes[cursor - 1] == b'.' {
        return None;
    }
    cursor += 1;
    let domain_start = cursor;
    let mut last_dot: Option<usize> = None;
    while cursor < bytes.len() && is_email_domain_char(bytes[cursor]) {
        if bytes[cursor] == b'.' {
            if cursor == domain_start
                || bytes[cursor - 1] == b'.'
                || cursor + 1 >= bytes.len()
                || !bytes[cursor + 1].is_ascii_alphanumeric()
            {
                break;
            }
            last_dot = Some(cursor);
        }
        cursor += 1;
    }
    let domain_len = cursor - domain_start;
    let dot_pos = last_dot?;
    let tld_len = cursor - (dot_pos + 1);
    if domain_len > 253
        || tld_len < 2
        || tld_len > 24
        || bytes[domain_start] == b'-'
        || bytes[cursor - 1] == b'-'
    {
        return None;
    }
    if !bytes[dot_pos + 1..cursor]
        .iter()
        .all(|b| b.is_ascii_alphabetic())
    {
        return None;
    }
    if cursor < bytes.len() && (bytes[cursor].is_ascii_alphanumeric() || bytes[cursor] == b'_') {
        return None;
    }
    Some(cursor)
}

fn match_china_id(bytes: &[u8], pos: usize) -> Option<usize> {
    if !has_left_boundary(bytes, pos) || pos + 18 > bytes.len() {
        return None;
    }
    if !has_right_boundary(bytes, pos + 18) {
        return None;
    }
    let slice = &bytes[pos..pos + 18];
    if !slice[..17].iter().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if !(slice[17].is_ascii_digit() || matches!(slice[17], b'X' | b'x')) {
        return None;
    }
    if slice[0] == b'0' {
        return None;
    }
    let year: u16 = std::str::from_utf8(&slice[6..10]).ok()?.parse().ok()?;
    let month: u8 = std::str::from_utf8(&slice[10..12]).ok()?.parse().ok()?;
    let day: u8 = std::str::from_utf8(&slice[12..14]).ok()?.parse().ok()?;
    if !(1900..=2099).contains(&year) || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some(pos + 18)
}

fn match_phone(bytes: &[u8], pos: usize) -> Option<usize> {
    if pos > 0 {
        let prev = bytes[pos - 1];
        if prev.is_ascii_alphanumeric() || prev == b'_' || prev == b'.' || prev == b'+' {
            return None;
        }
    }
    if bytes[pos] == b'+' {
        let mut cursor = pos + 1;
        if cursor >= bytes.len() || !bytes[cursor].is_ascii_digit() || bytes[cursor] == b'0' {
            return None;
        }
        let mut digits = 0usize;
        let mut sep_count = 0usize;
        let mut last_sep = false;
        while cursor < bytes.len() {
            let b = bytes[cursor];
            if b.is_ascii_digit() {
                digits += 1;
                last_sep = false;
                cursor += 1;
            } else if matches!(b, b'-' | b' ') && !last_sep {
                sep_count += 1;
                last_sep = true;
                cursor += 1;
            } else {
                break;
            }
        }
        if last_sep {
            cursor -= 1;
        }
        if !(10..=15).contains(&digits) || sep_count > 4 {
            return None;
        }
        if cursor < bytes.len()
            && (bytes[cursor].is_ascii_alphanumeric()
                || (bytes[cursor] == b'.'
                    && cursor + 1 < bytes.len()
                    && bytes[cursor + 1].is_ascii_digit()))
        {
            return None;
        }
        return Some(cursor);
    }

    if bytes[pos] == b'1'
        && pos + 11 <= bytes.len()
        && matches!(bytes[pos + 1], b'3'..=b'9')
        && bytes[pos + 2..pos + 11].iter().all(|b| b.is_ascii_digit())
    {
        let end = pos + 11;
        if end < bytes.len()
            && (bytes[end].is_ascii_alphanumeric()
                || bytes[end] == b'_'
                || (bytes[end] == b'.' && end + 1 < bytes.len() && bytes[end + 1].is_ascii_digit()))
        {
            return None;
        }
        return Some(end);
    }
    None
}

fn find_match_at(bytes: &[u8], pos: usize) -> Option<usize> {
    match_bearer(bytes, pos)
        .or_else(|| match_jwt(bytes, pos))
        .or_else(|| match_known_token(bytes, pos))
        .or_else(|| match_email(bytes, pos))
        .or_else(|| match_china_id(bytes, pos))
        .or_else(|| match_phone(bytes, pos))
}

fn pick_placeholder_prefix(input: &str) -> String {
    let lower_input = input.to_ascii_lowercase();
    let mut n = 0usize;
    loop {
        let candidate = if n == 0 {
            "LH_PRIV_".to_string()
        } else {
            format!("LH_PRIV{n}_")
        };
        if !lower_input.contains(&candidate.to_ascii_lowercase()) {
            return candidate;
        }
        n += 1;
    }
}

/// 将输入中的敏感字段替换为唯一占位符，返回脱敏文本与还原映射。
pub fn redact_sensitive(input: &str) -> RedactionResult {
    let bytes = input.as_bytes();
    let mut spans: Vec<(usize, usize)> = Vec::new();
    let mut pos = 0usize;

    while pos < bytes.len() {
        if !input.is_char_boundary(pos) {
            pos += 1;
            continue;
        }
        if let Some(end) = find_match_at(bytes, pos) {
            if input.is_char_boundary(end) && end > pos {
                spans.push((pos, end));
                pos = end;
                continue;
            }
        }
        let ch = input[pos..].chars().next().unwrap();
        pos += ch.len_utf8();
    }

    if spans.is_empty() {
        return RedactionResult {
            masked: input.to_string(),
            replacements: Vec::new(),
        };
    }

    let prefix = pick_placeholder_prefix(input);
    let mut masked = String::with_capacity(input.len());
    let mut replacements: Vec<(String, String)> = Vec::new();
    let mut existing: HashMap<&str, String> = HashMap::new();
    let mut last = 0usize;

    for (start, end) in spans {
        masked.push_str(&input[last..start]);
        let secret = &input[start..end];
        let placeholder = if let Some(found) = existing.get(secret) {
            found.clone()
        } else {
            let ph = format!("{prefix}{}", replacements.len());
            existing.insert(secret, ph.clone());
            replacements.push((ph.clone(), secret.to_string()));
            ph
        };
        masked.push_str(&placeholder);
        last = end;
    }
    masked.push_str(&input[last..]);

    RedactionResult {
        masked,
        replacements,
    }
}

/// 将译文中的脱敏占位符无损还原为原始内容。
pub fn restore_sensitive(translated: &str, replacements: &[(String, String)]) -> String {
    if replacements.is_empty() || translated.is_empty() {
        return translated.to_string();
    }
    let mut out = translated.to_string();
    for (placeholder, original) in replacements.iter().rev() {
        let lower_out = out.to_ascii_lowercase();
        let lower_ph = placeholder.to_ascii_lowercase();
        if lower_out.contains(&lower_ph) {
            let mut rebuilt = String::with_capacity(out.len());
            let mut cursor = 0usize;
            while let Some(rel) = lower_out[cursor..].find(&lower_ph) {
                let start = cursor + rel;
                let end = start + lower_ph.len();
                rebuilt.push_str(&out[cursor..start]);
                rebuilt.push_str(original);
                cursor = end;
            }
            rebuilt.push_str(&out[cursor..]);
            out = rebuilt;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_and_restores_email_tokens_id_and_phone() {
        let src = "Contact alice.wang@example.com with Bearer tok_1234567890abcdef and sk-proj-abcdef1234567890, id 11010519900307123X, tel 13812345678 or +1 415-555-0199.";
        let res = redact_sensitive(src);
        assert!(!res.masked.contains("alice.wang@example.com"));
        assert!(!res.masked.contains("tok_1234567890abcdef"));
        assert!(!res.masked.contains("sk-proj-abcdef1234567890"));
        assert!(!res.masked.contains("11010519900307123X"));
        assert!(!res.masked.contains("13812345678"));
        assert!(!res.masked.contains("+1 415-555-0199"));
        assert_eq!(res.replacements.len(), 6);

        let translated = format!("请联系 {}，令牌 {}", res.masked, "");
        let restored = restore_sensitive(&translated, &res.replacements);
        assert!(restored.contains("alice.wang@example.com"));
        assert!(restored.contains("Bearer tok_1234567890abcdef"));
        assert!(restored.contains("sk-proj-abcdef1234567890"));
        assert!(restored.contains("11010519900307123X"));
        assert!(restored.contains("13812345678"));
        assert!(restored.contains("+1 415-555-0199"));
    }

    #[test]
    fn ignores_normal_prose_and_version_numbers() {
        let src = "LexHalo v1.2.3000 supports UTF-8 text and release 2026.12.02 without changes.";
        let res = redact_sensitive(src);
        assert!(res.replacements.is_empty());
        assert_eq!(res.masked, src);
    }

    #[test]
    fn redacts_jwt_and_deduplicates_identical_values() {
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6y";
        let src = format!("Primary {jwt}, mirror {jwt}, ghp_abcdefghijklmnopqrstuvwxyz123456");
        let res = redact_sensitive(&src);
        assert_eq!(res.replacements.len(), 2);
        assert_eq!(res.masked, "Primary LH_PRIV_0, mirror LH_PRIV_0, LH_PRIV_1");
        let lower_case_translated = res.masked.to_ascii_lowercase();
        let restored = restore_sensitive(&lower_case_translated, &res.replacements);
        assert!(restored.contains(jwt));
        assert!(restored.contains("ghp_abcdefghijklmnopqrstuvwxyz123456"));
    }

    #[test]
    fn avoids_placeholder_collision_with_literal_marker_in_input() {
        let src = "Keep literal LH_PRIV_0 and lh_priv_1 intact for user@example.org.";
        let res = redact_sensitive(src);
        assert!(res
            .masked
            .contains("Keep literal LH_PRIV_0 and lh_priv_1 intact for LH_PRIV1_0."));
        let mixed = format!("{} and {}", res.masked, res.masked.to_ascii_lowercase());
        let restored = restore_sensitive(&mixed, &res.replacements);
        assert_eq!(
            restored,
            format!("{src} and {}", src.to_ascii_lowercase())
                .replace("lh_priv1_0", "user@example.org")
        );
    }
}
