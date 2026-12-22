//! OCR 位置坐标、Tesseract TSV 解析与几何段落聚合（纯 Rust，离线可测）。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OcrLine {
    pub text: String,
    pub quad: [[f64; 2]; 4],
    #[serde(default)]
    pub confidence: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paragraph_hint: Option<u32>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OcrBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl OcrBounds {
    pub fn from_quad(quad: &[[f64; 2]; 4]) -> Self {
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        for [x, y] in quad {
            if x.is_finite() && y.is_finite() {
                min_x = min_x.min(*x);
                min_y = min_y.min(*y);
                max_x = max_x.max(*x);
                max_y = max_y.max(*y);
            }
        }
        if !min_x.is_finite() || !min_y.is_finite() || !max_x.is_finite() || !max_y.is_finite() {
            return Self {
                x: 0.0,
                y: 0.0,
                width: 0.0,
                height: 0.0,
            };
        }
        Self {
            x: min_x,
            y: min_y,
            width: (max_x - min_x).max(0.0),
            height: (max_y - min_y).max(0.0),
        }
    }

    pub fn right(&self) -> f64 {
        self.x + self.width
    }

    pub fn bottom(&self) -> f64 {
        self.y + self.height
    }

    pub fn union(&self, other: &Self) -> Self {
        let min_x = self.x.min(other.x);
        let min_y = self.y.min(other.y);
        let max_x = self.right().max(other.right());
        let max_y = self.bottom().max(other.bottom());
        Self {
            x: min_x,
            y: min_y,
            width: (max_x - min_x).max(0.0),
            height: (max_y - min_y).max(0.0),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OcrParagraph {
    pub id: usize,
    pub line_indices: Vec<usize>,
    pub text: String,
    pub bounds: OcrBounds,
    pub orientation: String,
}

fn is_cjk_char(c: char) -> bool {
    matches!(
        c,
        '\u{3040}'..='\u{30FF}'
            | '\u{3400}'..='\u{4DBF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{AC00}'..='\u{D7AF}'
            | '\u{F900}'..='\u{FAFF}'
            | '\u{FF01}'..='\u{FF60}'
    )
}

pub(crate) fn join_same_line_words(a: &str, b: &str) -> String {
    let left = a.trim_end();
    let right = b.trim_start();
    if left.is_empty() {
        return right.to_string();
    }
    if right.is_empty() {
        return left.to_string();
    }
    let last_left = left.chars().last().unwrap_or(' ');
    let first_right = right.chars().next().unwrap_or(' ');
    if is_cjk_char(last_left) && is_cjk_char(first_right) {
        format!("{left}{right}")
    } else {
        format!("{left} {right}")
    }
}

fn join_line_texts(a: &str, b: &str) -> String {
    let left = a.trim_end();
    let right = b.trim_start();
    if left.is_empty() {
        return right.to_string();
    }
    if right.is_empty() {
        return left.to_string();
    }
    // 英文行尾断词连字符直接合并
    if left.ends_with('-')
        && left
            .chars()
            .rev()
            .nth(1)
            .is_some_and(|c| c.is_ascii_alphabetic())
        && right.chars().next().is_some_and(|c| c.is_ascii_lowercase())
    {
        return format!("{}{}", &left[..left.len() - 1], right);
    }
    let last_left = left.chars().last().unwrap_or(' ');
    let first_right = right.chars().next().unwrap_or(' ');
    if is_cjk_char(last_left) && is_cjk_char(first_right) {
        format!("{left}{right}")
    } else {
        format!("{left} {right}")
    }
}

fn horizontal_overlap_ratio(a: &OcrBounds, b: &OcrBounds) -> f64 {
    let overlap = (a.right().min(b.right()) - a.x.max(b.x)).max(0.0);
    let min_w = a.width.min(b.width).max(1.0);
    overlap / min_w
}

fn vertical_overlap_ratio(a: &OcrBounds, b: &OcrBounds) -> f64 {
    let overlap = (a.bottom().min(b.bottom()) - a.y.max(b.y)).max(0.0);
    let min_h = a.height.min(b.height).max(1.0);
    overlap / min_h
}

fn line_is_vertical(bounds: &OcrBounds, text: &str) -> bool {
    bounds.width > 0.0 && bounds.height > bounds.width * 1.8 && text.chars().count() >= 2
}

/// 将离散 OCR 行按几何位置、行高、对齐与可选段落提示聚合成逻辑段落。
pub fn group_ocr_lines_into_paragraphs(lines: &[OcrLine]) -> Vec<OcrParagraph> {
    if lines.is_empty() {
        return Vec::new();
    }

    struct IndexedLine<'a> {
        index: usize,
        line: &'a OcrLine,
        bounds: OcrBounds,
        vertical: bool,
    }

    let mut items: Vec<IndexedLine<'_>> = lines
        .iter()
        .enumerate()
        .filter(|(_, line)| !line.text.trim().is_empty())
        .map(|(index, line)| {
            let bounds = OcrBounds::from_quad(&line.quad);
            let vertical = line_is_vertical(&bounds, &line.text);
            IndexedLine {
                index,
                line,
                bounds,
                vertical,
            }
        })
        .collect();

    if items.is_empty() {
        return Vec::new();
    }

    // 严格全序排序，避免 driftsort 因非传递比较器在交错行上触发 panic。
    items.sort_by(|a, b| {
        a.bounds
            .y
            .total_cmp(&b.bounds.y)
            .then_with(|| a.bounds.x.total_cmp(&b.bounds.x))
            .then_with(|| a.index.cmp(&b.index))
    });

    struct Group {
        line_indices: Vec<usize>,
        text: String,
        bounds: OcrBounds,
        last_bounds: OcrBounds,
        avg_height: f64,
        vertical: bool,
        paragraph_hint: Option<u32>,
    }

    let mut groups: Vec<Group> = Vec::new();

    for item in items {
        let mut best_group: Option<usize> = None;
        let mut best_score = f64::INFINITY;

        for (g_idx, group) in groups.iter().enumerate() {
            if group.vertical != item.vertical {
                continue;
            }
            if item.vertical {
                // 竖排：同一列相邻且高度接近
                let horiz_gap = (group.last_bounds.x - item.bounds.right())
                    .abs()
                    .min((item.bounds.x - group.last_bounds.right()).abs());
                let max_gap = group.last_bounds.width.max(item.bounds.width) * 1.1;
                if horiz_gap <= max_gap
                    && vertical_overlap_ratio(&group.bounds, &item.bounds) >= 0.4
                {
                    if horiz_gap < best_score {
                        best_score = horiz_gap;
                        best_group = Some(g_idx);
                    }
                }
                continue;
            }

            let line_h = group.avg_height.max(1.0);
            let item_h = item.bounds.height.max(1.0);
            let height_ratio = item_h / line_h;
            if !(0.62..=1.60).contains(&height_ratio) {
                continue;
            }

            let v_gap = item.bounds.y - group.last_bounds.bottom();
            let same_hint =
                group.paragraph_hint.is_some() && group.paragraph_hint == item.line.paragraph_hint;

            let max_v_gap = if same_hint {
                line_h * 1.35
            } else {
                line_h * 0.85
            };
            if v_gap < -line_h * 0.45 || v_gap > max_v_gap {
                continue;
            }

            let h_overlap = horizontal_overlap_ratio(&group.bounds, &item.bounds);
            let left_delta = (item.bounds.x - group.bounds.x).abs();
            let aligned_left = left_delta <= line_h * 2.4;
            let close_column = h_overlap >= 0.25 || (aligned_left && h_overlap >= 0.05);

            // 防止多栏跨栏合并：水平完全分离且间距较大时绝不合并
            let horiz_sep = (item.bounds.x - group.bounds.right())
                .max(group.bounds.x - item.bounds.right())
                .max(0.0);
            if horiz_sep > (line_h * 2.0).max(24.0) {
                continue;
            }

            if same_hint || close_column {
                let score = v_gap.max(0.0) + left_delta * 0.25;
                if score < best_score {
                    best_score = score;
                    best_group = Some(g_idx);
                }
            }
        }

        if let Some(g_idx) = best_group {
            let group = &mut groups[g_idx];
            let prev_count = group.line_indices.len() as f64;
            group.line_indices.push(item.index);
            group.text = join_line_texts(&group.text, &item.line.text);
            group.bounds = group.bounds.union(&item.bounds);
            group.last_bounds = item.bounds;
            group.avg_height =
                (group.avg_height * prev_count + item.bounds.height.max(1.0)) / (prev_count + 1.0);
        } else {
            groups.push(Group {
                line_indices: vec![item.index],
                text: item.line.text.trim().to_string(),
                bounds: item.bounds,
                last_bounds: item.bounds,
                avg_height: item.bounds.height.max(1.0),
                vertical: item.vertical,
                paragraph_hint: item.line.paragraph_hint,
            });
        }
    }

    groups
        .into_iter()
        .enumerate()
        .map(|(id, g)| OcrParagraph {
            id,
            line_indices: g.line_indices,
            text: g.text,
            bounds: g.bounds,
            orientation: if g.vertical {
                "vertical".to_string()
            } else {
                "horizontal".to_string()
            },
        })
        .collect()
}

/// 解析 Tesseract TSV 输出，返回合并纯文本与带像素四边形坐标的 `OcrLine` 列表。
pub fn parse_tesseract_tsv(tsv: &str) -> Option<(String, Vec<OcrLine>)> {
    let cleaned = tsv.strip_prefix('\u{FEFF}').unwrap_or(tsv);
    let mut rows = cleaned.lines();
    let header = rows.next()?.trim();
    if !header.starts_with("level\tpage_num\tblock_num\t") {
        return None;
    }

    #[derive(Hash, PartialEq, Eq, Clone, Copy, PartialOrd, Ord)]
    struct LineKey {
        page: u32,
        block: u32,
        par: u32,
        line: u32,
    }

    struct AccLine {
        words: Vec<String>,
        min_x: f64,
        min_y: f64,
        max_x: f64,
        max_y: f64,
        conf_sum: f64,
        conf_count: usize,
        paragraph_hint: u32,
    }

    let mut map: std::collections::BTreeMap<LineKey, AccLine> = std::collections::BTreeMap::new();

    for row in rows {
        let cols: Vec<&str> = row.split('\t').collect();
        if cols.len() < 12 {
            continue;
        }
        let level: u32 = cols[0].trim().parse().unwrap_or(0);
        if level != 5 {
            continue;
        }
        let word = cols[11..].join("\t");
        let trimmed = word.trim();
        if trimmed.is_empty() {
            continue;
        }
        let page: u32 = cols[1].trim().parse().unwrap_or(1);
        let block: u32 = cols[2].trim().parse().unwrap_or(0);
        let par: u32 = cols[3].trim().parse().unwrap_or(0);
        let line: u32 = cols[4].trim().parse().unwrap_or(0);
        let left: f64 = cols[6].trim().parse().unwrap_or(0.0);
        let top: f64 = cols[7].trim().parse().unwrap_or(0.0);
        let width: f64 = cols[8].trim().parse().unwrap_or(0.0);
        let height: f64 = cols[9].trim().parse().unwrap_or(0.0);
        let conf_raw: f64 = cols[10].trim().parse().unwrap_or(-1.0);

        let key = LineKey {
            page,
            block,
            par,
            line,
        };
        let hint = (block << 16) | (par & 0xFFFF);
        let entry = map.entry(key).or_insert_with(|| AccLine {
            words: Vec::new(),
            min_x: left,
            min_y: top,
            max_x: left + width,
            max_y: top + height,
            conf_sum: 0.0,
            conf_count: 0,
            paragraph_hint: hint,
        });
        entry.words.push(trimmed.to_string());
        entry.min_x = entry.min_x.min(left);
        entry.min_y = entry.min_y.min(top);
        entry.max_x = entry.max_x.max(left + width);
        entry.max_y = entry.max_y.max(top + height);
        if conf_raw >= 0.0 {
            entry.conf_sum += (conf_raw / 100.0).clamp(0.0, 1.0);
            entry.conf_count += 1;
        }
    }

    let mut lines = Vec::with_capacity(map.len());
    let mut text_parts = Vec::with_capacity(map.len());

    for acc in map.into_values() {
        let mut line_text = String::new();
        for w in &acc.words {
            if line_text.is_empty() {
                line_text.push_str(w);
            } else {
                line_text = join_same_line_words(&line_text, w);
            }
        }
        let confidence = if acc.conf_count > 0 {
            acc.conf_sum / acc.conf_count as f64
        } else {
            0.0
        };
        let quad = [
            [acc.min_x, acc.min_y],
            [acc.max_x, acc.min_y],
            [acc.max_x, acc.max_y],
            [acc.min_x, acc.max_y],
        ];
        text_parts.push(line_text.clone());
        lines.push(OcrLine {
            text: line_text,
            quad,
            confidence,
            paragraph_hint: Some(acc.paragraph_hint),
        });
    }

    Some((text_parts.join("\n"), lines))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect_quad(x: f64, y: f64, w: f64, h: f64) -> [[f64; 2]; 4] {
        [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]
    }

    #[test]
    fn merges_adjacent_lines_into_paragraph_and_splits_two_columns() {
        let lines = vec![
            OcrLine {
                text: "First line of left".into(),
                quad: rect_quad(10.0, 10.0, 200.0, 24.0),
                confidence: 0.95,
                paragraph_hint: None,
            },
            OcrLine {
                text: "column paragraph.".into(),
                quad: rect_quad(10.0, 40.0, 190.0, 24.0),
                confidence: 0.94,
                paragraph_hint: None,
            },
            OcrLine {
                text: "Right column text".into(),
                quad: rect_quad(360.0, 10.0, 200.0, 24.0),
                confidence: 0.96,
                paragraph_hint: None,
            },
        ];
        let paragraphs = group_ocr_lines_into_paragraphs(&lines);
        assert_eq!(paragraphs.len(), 2);
        assert_eq!(paragraphs[0].text, "First line of left column paragraph.");
        assert_eq!(paragraphs[0].line_indices, vec![0, 1]);
        assert_eq!(paragraphs[1].text, "Right column text");
        assert_eq!(paragraphs[1].line_indices, vec![2]);
    }

    #[test]
    fn joins_cjk_lines_without_extra_space_and_fixes_english_hyphens() {
        let lines = vec![
            OcrLine {
                text: "这是中文第一行".into(),
                quad: rect_quad(10.0, 10.0, 180.0, 22.0),
                confidence: 0.95,
                paragraph_hint: None,
            },
            OcrLine {
                text: "紧接着第二行".into(),
                quad: rect_quad(10.0, 38.0, 160.0, 22.0),
                confidence: 0.95,
                paragraph_hint: None,
            },
            OcrLine {
                text: "inter-".into(),
                quad: rect_quad(10.0, 140.0, 90.0, 22.0),
                confidence: 0.9,
                paragraph_hint: None,
            },
            OcrLine {
                text: "national".into(),
                quad: rect_quad(10.0, 168.0, 110.0, 22.0),
                confidence: 0.9,
                paragraph_hint: None,
            },
        ];
        let paragraphs = group_ocr_lines_into_paragraphs(&lines);
        assert_eq!(paragraphs.len(), 2);
        assert_eq!(paragraphs[0].text, "这是中文第一行紧接着第二行");
        assert_eq!(paragraphs[1].text, "international");
    }

    #[test]
    fn parses_tesseract_tsv_lines_with_pixel_bounds() {
        let tsv = "\
level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext
1\t1\t0\t0\t0\t0\t0\t0\t400\t200\t-1\t
5\t1\t1\t1\t1\t1\t20\t30\t50\t20\t95.0\tHello
5\t1\t1\t1\t1\t2\t78\t30\t60\t20\t91.0\tworld
5\t1\t1\t1\t2\t1\t20\t58\t90\t20\t90.0\tsecond
";
        let (text, lines) = parse_tesseract_tsv(tsv).expect("valid tsv");
        assert_eq!(text, "Hello world\nsecond");
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].text, "Hello world");
        assert_eq!(lines[0].quad[0], [20.0, 30.0]);
        assert_eq!(lines[0].quad[2], [138.0, 50.0]);
        assert!((lines[0].confidence - 0.93).abs() < 0.01);
        assert_eq!(lines[0].paragraph_hint, lines[1].paragraph_hint);

        assert!(parse_tesseract_tsv("plain text without tsv header").is_none());
    }

    #[test]
    fn staggered_overlapping_lines_never_panic_sort() {
        let lines = vec![
            OcrLine {
                text: "A".into(),
                quad: rect_quad(200.0, 0.0, 80.0, 20.0),
                confidence: 0.9,
                paragraph_hint: None,
            },
            OcrLine {
                text: "B".into(),
                quad: rect_quad(100.0, 8.0, 80.0, 20.0),
                confidence: 0.9,
                paragraph_hint: None,
            },
            OcrLine {
                text: "C".into(),
                quad: rect_quad(0.0, 16.0, 80.0, 20.0),
                confidence: 0.9,
                paragraph_hint: None,
            },
        ];
        let paragraphs = group_ocr_lines_into_paragraphs(&lines);
        assert_eq!(paragraphs.len(), 3);
    }
}
