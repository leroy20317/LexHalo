use crate::AppError;
use serde::{Deserialize, Serialize};

pub const MAX_SUBTITLE_CUES: usize = 2000;
pub const MAX_CUE_CHARS: usize = 2000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SubtitleFormat {
    Srt,
    Vtt,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SubtitleRenderMode {
    Source,
    Target,
    Bilingual,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MissingTranslationPolicy {
    Fail,
    FallbackToSource,
    Skip,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleCue {
    pub id: String,
    pub order: usize,
    pub start_ms: u64,
    pub end_ms: u64,
    pub start_raw: String,
    pub end_raw: String,
    pub source_text: String,
    #[serde(default)]
    pub target_text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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

/// 解析时间戳为毫秒数
/// 支持 `HH:MM:SS,mmm` (SRT)、`HH:MM:SS.mmm` (VTT) 或 `MM:SS.mmm` (短 VTT)
pub fn parse_timestamp_ms(raw: &str) -> Result<u64, AppError> {
    let clean = raw.trim();
    if clean.is_empty() {
        return Err(AppError::new("corrupted_timeline", "时间戳为空"));
    }

    let normalized = clean.replace(',', ".");
    let parts: Vec<&str> = normalized.split(':').collect();

    let (hours, mins, sec_part) = match parts.len() {
        3 => {
            let h: u64 = parts[0].trim().parse().map_err(|_| {
                AppError::new("corrupted_timeline", format!("小时解析失败: {clean}"))
            })?;
            let m: u64 = parts[1].trim().parse().map_err(|_| {
                AppError::new("corrupted_timeline", format!("分钟解析失败: {clean}"))
            })?;
            (h, m, parts[2].trim())
        }
        2 => {
            let m: u64 = parts[0].trim().parse().map_err(|_| {
                AppError::new("corrupted_timeline", format!("分钟解析失败: {clean}"))
            })?;
            (0, m, parts[1].trim())
        }
        _ => {
            return Err(AppError::new(
                "corrupted_timeline",
                format!("时间戳段落数量非法: {clean}"),
            ));
        }
    };

    let (secs, millis) = match sec_part.split_once('.') {
        Some((s, ms_str)) => {
            let s: u64 = s.parse().map_err(|_| {
                AppError::new("corrupted_timeline", format!("秒数解析失败: {clean}"))
            })?;
            let ms = parse_millis_fraction(ms_str)?;
            (s, ms)
        }
        None => {
            let s: u64 = sec_part.parse().map_err(|_| {
                AppError::new("corrupted_timeline", format!("秒数解析失败: {clean}"))
            })?;
            (s, 0)
        }
    };

    if mins >= 60 || secs >= 60 {
        return Err(AppError::new(
            "corrupted_timeline",
            format!("时间戳分钟或秒数超出范围 (0-59): {clean}"),
        ));
    }

    Ok((hours * 3600 + mins * 60 + secs) * 1000 + millis)
}

fn parse_millis_fraction(ms_str: &str) -> Result<u64, AppError> {
    let trimmed = ms_str.trim();
    if trimmed.is_empty() {
        return Ok(0);
    }
    if !trimmed.chars().all(|c| c.is_ascii_digit()) {
        return Err(AppError::new(
            "corrupted_timeline",
            format!("毫秒包含非数字字符: {trimmed}"),
        ));
    }

    let digits = if trimmed.len() > 3 {
        &trimmed[..3]
    } else {
        trimmed
    };

    let base: u64 = digits
        .parse()
        .map_err(|_| AppError::new("corrupted_timeline", "毫秒解析失败"))?;

    let val = match digits.len() {
        1 => base * 100,
        2 => base * 10,
        3 => base,
        _ => base,
    };
    Ok(val)
}

/// 毫秒数格式化为 SRT 格式时间戳 `00:00:00,000`
pub fn format_srt_timestamp(ms: u64) -> String {
    let total_secs = ms / 1000;
    let millis = ms % 1000;
    let secs = total_secs % 60;
    let mins = (total_secs / 60) % 60;
    let hours = total_secs / 3600;
    format!("{hours:02}:{mins:02}:{secs:02},{millis:03}")
}

/// 毫秒数格式化为 WebVTT 格式时间戳 `00:00:00.000`
pub fn format_vtt_timestamp(ms: u64) -> String {
    let total_secs = ms / 1000;
    let millis = ms % 1000;
    let secs = total_secs % 60;
    let mins = (total_secs / 60) % 60;
    let hours = total_secs / 3600;
    format!("{hours:02}:{mins:02}:{secs:02}.{millis:03}")
}

/// 解析 SRT 或 WebVTT 字节内容为字幕 Cue 列表
///
/// 严格校验并拒绝损坏行、空文件和超限内容（最多 2000 条，单条最多 2000 字符），
/// 乱序输入会自动稳定按时间轴升序排布。
pub fn parse_subtitle(bytes: &[u8], format: SubtitleFormat) -> Result<Vec<SubtitleCue>, AppError> {
    let raw_text = std::str::from_utf8(bytes)
        .map_err(|e| AppError::new("encoding_error", format!("字幕文件非 UTF-8 编码: {e}")))?;

    let clean_text = raw_text.strip_prefix('\u{FEFF}').unwrap_or(raw_text);

    match format {
        SubtitleFormat::Srt => parse_srt_content(clean_text),
        SubtitleFormat::Vtt => parse_vtt_content(clean_text),
    }
}

fn parse_srt_content(content: &str) -> Result<Vec<SubtitleCue>, AppError> {
    let normalized = content.replace("\r\n", "\n").replace('\r', "\n");
    let blocks: Vec<&str> = normalized.split("\n\n").collect();

    let mut cues = Vec::new();
    let mut current_order = 0;

    for block in blocks {
        let trimmed = block.trim();
        if trimmed.is_empty() {
            continue;
        }

        let lines: Vec<&str> = trimmed
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        if lines.is_empty() {
            continue;
        }

        let timeline_idx = lines
            .iter()
            .position(|l| l.contains("-->"))
            .ok_or_else(|| {
                AppError::new(
                    "corrupted_timeline",
                    format!("SRT 字幕块缺少时间轴分隔符 '-->':\n{trimmed}"),
                )
            })?;

        let id = if timeline_idx > 0 {
            lines[0].to_string()
        } else {
            format!("cue-{}", current_order + 1)
        };

        let timeline_line = lines[timeline_idx];
        let (start_raw, end_raw, start_ms, end_ms) = parse_timeline_line(timeline_line)?;

        let text_lines = &lines[timeline_idx + 1..];
        if text_lines.is_empty() {
            return Err(AppError::new(
                "corrupted_timeline",
                format!("第 {} 条字幕 (id: {id}) 文本内容为空", current_order + 1),
            ));
        }

        let source_text = text_lines.join("\n");
        if source_text.chars().count() > MAX_CUE_CHARS {
            return Err(AppError::new(
                "limit_exceeded",
                format!(
                    "第 {} 条字幕内容超过 {} 字符限制",
                    current_order + 1,
                    MAX_CUE_CHARS
                ),
            ));
        }

        cues.push(SubtitleCue {
            id,
            order: current_order,
            start_ms,
            end_ms,
            start_raw,
            end_raw,
            source_text,
            target_text: None,
        });
        current_order += 1;
    }

    finalize_cues(cues)
}

fn parse_vtt_content(content: &str) -> Result<Vec<SubtitleCue>, AppError> {
    let normalized = content.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized.trim();
    if !trimmed.starts_with("WEBVTT") {
        return Err(AppError::new(
            "invalid_format",
            "WebVTT 文件缺少开头的 'WEBVTT' 标识行",
        ));
    }

    let blocks: Vec<&str> = trimmed.split("\n\n").collect();
    let mut cues = Vec::new();
    let mut current_order = 0;

    for (block_idx, block) in blocks.into_iter().enumerate() {
        let block_trimmed = block.trim();
        if block_trimmed.is_empty() {
            continue;
        }

        if block_idx == 0 && block_trimmed.starts_with("WEBVTT") {
            // 第一个块若是单独的 WEBVTT 头与元信息，继续
            let lines: Vec<&str> = block_trimmed.lines().collect();
            if !lines.iter().any(|l| l.contains("-->")) {
                continue;
            }
        }

        // 跳过 NOTE 注释块与样式块
        if block_trimmed.starts_with("NOTE")
            || block_trimmed.starts_with("STYLE")
            || block_trimmed.starts_with("REGION")
        {
            continue;
        }

        let lines: Vec<&str> = block_trimmed
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        if lines.is_empty() {
            continue;
        }

        let timeline_idx = lines
            .iter()
            .position(|l| l.contains("-->"))
            .ok_or_else(|| {
                AppError::new(
                    "corrupted_timeline",
                    format!("WebVTT 字幕块缺少时间轴 '-->':\n{block_trimmed}"),
                )
            })?;

        let id = if timeline_idx > 0 {
            lines[0].to_string()
        } else {
            format!("cue-{}", current_order + 1)
        };

        let timeline_line = lines[timeline_idx];
        let (start_raw, end_raw, start_ms, end_ms) = parse_timeline_line(timeline_line)?;

        let text_lines = &lines[timeline_idx + 1..];
        if text_lines.is_empty() {
            return Err(AppError::new(
                "corrupted_timeline",
                format!("第 {} 条字幕 (id: {id}) 文本内容为空", current_order + 1),
            ));
        }

        let source_text = text_lines.join("\n");
        if source_text.chars().count() > MAX_CUE_CHARS {
            return Err(AppError::new(
                "limit_exceeded",
                format!(
                    "第 {} 条字幕内容超过 {} 字符限制",
                    current_order + 1,
                    MAX_CUE_CHARS
                ),
            ));
        }

        cues.push(SubtitleCue {
            id,
            order: current_order,
            start_ms,
            end_ms,
            start_raw,
            end_raw,
            source_text,
            target_text: None,
        });
        current_order += 1;
    }

    finalize_cues(cues)
}

fn parse_timeline_line(line: &str) -> Result<(String, String, u64, u64), AppError> {
    let parts: Vec<&str> = line.split("-->").collect();
    if parts.len() != 2 {
        return Err(AppError::new(
            "corrupted_timeline",
            format!("时间轴格式非法: {line}"),
        ));
    }

    let start_raw = parts[0].trim().to_string();
    let right_part = parts[1].trim();

    // VTT 时间轴行后可能跟有 settings 如 align:start size:50%
    let end_raw = right_part
        .split_whitespace()
        .next()
        .unwrap_or(right_part)
        .to_string();

    let start_ms = parse_timestamp_ms(&start_raw)?;
    let end_ms = parse_timestamp_ms(&end_raw)?;

    if start_ms >= end_ms {
        return Err(AppError::new(
            "corrupted_timeline",
            format!("字幕起始时间 ({start_raw}) 大于或等于结束时间 ({end_raw})"),
        ));
    }

    Ok((start_raw, end_raw, start_ms, end_ms))
}

fn finalize_cues(mut cues: Vec<SubtitleCue>) -> Result<Vec<SubtitleCue>, AppError> {
    if cues.is_empty() {
        return Err(AppError::new(
            "empty_file",
            "字幕文件为空或未包含有效字幕块",
        ));
    }

    if cues.len() > MAX_SUBTITLE_CUES {
        return Err(AppError::new(
            "limit_exceeded",
            format!(
                "字幕总条数 ({}) 超过 {} 条上限",
                cues.len(),
                MAX_SUBTITLE_CUES
            ),
        ));
    }

    // 乱序输入按时间轴升序排布，时间轴相同按原始 order 排布
    cues.sort_by_key(|c| (c.start_ms, c.order));

    for (index, cue) in cues.iter_mut().enumerate() {
        cue.order = index;
    }

    Ok(cues)
}

/// 转换为与 TranslateSegment 兼容的分段结构，分块拼接后使用指定分隔符可还原全文
pub fn build_translate_segments(cues: &[SubtitleCue]) -> Vec<TranslateSegment> {
    let total = cues.len();
    cues.iter()
        .enumerate()
        .map(|(i, cue)| TranslateSegment {
            id: cue.id.clone(),
            order: cue.order,
            text: cue.source_text.clone(),
            separator: if i + 1 < total {
                Some("\n\n".to_string())
            } else {
                None
            },
            prefix: None,
            total_chunks: Some(total),
        })
        .collect()
}

/// 将翻译分段拼接还原为纯文本原文
pub fn reconstruct_full_text(segments: &[TranslateSegment]) -> String {
    let mut out = String::new();
    for seg in segments {
        out.push_str(&seg.text);
        if let Some(sep) = &seg.separator {
            out.push_str(sep);
        }
    }
    out
}

/// 回填已完成的分段译文（取消或部分完成时仅更新匹配项，保留进度结构）
pub fn apply_translated_segments(
    cues: &mut [SubtitleCue],
    translated_segments: &[TranslateSegment],
) {
    for seg in translated_segments {
        if let Some(cue) = cues
            .iter_mut()
            .find(|c| c.id == seg.id || c.order == seg.order)
        {
            if !seg.text.is_empty() {
                cue.target_text = Some(seg.text.clone());
            }
        }
    }
}

/// 渲染字幕为目标格式（SRT 或 WebVTT）
///
/// 支持三种模式：原文 (Source)、译文 (Target)、双语 (Bilingual)。
/// 当遇到缺少译文的 cue 时，遵循指定的 MissingTranslationPolicy：
/// - Fail: 立即报错并指出缺少译文的字幕位置；
/// - FallbackToSource: 降级回退到原文；
/// - Skip: 跳过该条字幕。
pub fn render_subtitle(
    cues: &[SubtitleCue],
    format: SubtitleFormat,
    mode: SubtitleRenderMode,
    policy: MissingTranslationPolicy,
) -> Result<String, AppError> {
    if cues.is_empty() {
        return Err(AppError::new("empty_cues", "没有可导出的字幕内容"));
    }

    let mut blocks = Vec::new();
    let mut output_order = 1;

    for cue in cues {
        let content_text = match mode {
            SubtitleRenderMode::Source => cue.source_text.clone(),
            SubtitleRenderMode::Target => match &cue.target_text {
                Some(t) if !t.trim().is_empty() => t.clone(),
                _ => match policy {
                    MissingTranslationPolicy::Fail => {
                        return Err(AppError::new(
                            "missing_translation",
                            format!(
                                "第 {} 条字幕 (id: {}) 缺少译文，无法导出纯译文",
                                cue.order + 1,
                                cue.id
                            ),
                        ));
                    }
                    MissingTranslationPolicy::FallbackToSource => cue.source_text.clone(),
                    MissingTranslationPolicy::Skip => continue,
                },
            },
            SubtitleRenderMode::Bilingual => match &cue.target_text {
                Some(t) if !t.trim().is_empty() => {
                    format!("{}\n{}", cue.source_text, t)
                }
                _ => match policy {
                    MissingTranslationPolicy::Fail => {
                        return Err(AppError::new(
                            "missing_translation",
                            format!(
                                "第 {} 条字幕 (id: {}) 缺少译文，无法导出双语字幕",
                                cue.order + 1,
                                cue.id
                            ),
                        ));
                    }
                    MissingTranslationPolicy::FallbackToSource => cue.source_text.clone(),
                    MissingTranslationPolicy::Skip => continue,
                },
            },
        };

        match format {
            SubtitleFormat::Srt => {
                let start_str = format_srt_timestamp(cue.start_ms);
                let end_str = format_srt_timestamp(cue.end_ms);
                blocks.push(format!(
                    "{output_order}\n{start_str} --> {end_str}\n{content_text}"
                ));
            }
            SubtitleFormat::Vtt => {
                let start_str = format_vtt_timestamp(cue.start_ms);
                let end_str = format_vtt_timestamp(cue.end_ms);
                blocks.push(format!(
                    "{}\n{start_str} --> {end_str}\n{content_text}",
                    cue.id
                ));
            }
        }
        output_order += 1;
    }

    let mut result = String::new();
    if format == SubtitleFormat::Vtt {
        result.push_str("WEBVTT\n\n");
    }
    result.push_str(&blocks.join("\n\n"));
    result.push('\n');

    Ok(result)
}
