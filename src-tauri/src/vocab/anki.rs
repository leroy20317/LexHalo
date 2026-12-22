use super::{send_http_request, VocabExportReport, VocabItem};
use crate::AppError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnkiExportConfig {
    #[serde(default = "default_anki_endpoint")]
    pub endpoint: String,
    pub deck_name: String,
    #[serde(default = "default_anki_model")]
    pub model_name: String,
    #[serde(default = "default_front_field")]
    pub front_field: String,
    #[serde(default = "default_back_field")]
    pub back_field: String,
    #[serde(default)]
    pub allow_duplicate: bool,
    #[serde(default)]
    pub tags: Vec<String>,
}

impl Default for AnkiExportConfig {
    fn default() -> Self {
        Self {
            endpoint: default_anki_endpoint(),
            deck_name: "LexHalo".to_string(),
            model_name: default_anki_model(),
            front_field: default_front_field(),
            back_field: default_back_field(),
            allow_duplicate: false,
            tags: vec!["lexhalo".to_string()],
        }
    }
}

pub fn default_anki_endpoint() -> String {
    "http://127.0.0.1:8765".to_string()
}

pub fn default_anki_model() -> String {
    "Basic".to_string()
}

pub fn default_front_field() -> String {
    "Front".to_string()
}

pub fn default_back_field() -> String {
    "Back".to_string()
}

#[derive(Debug, Deserialize)]
struct AnkiResponse<T> {
    result: Option<T>,
    error: Option<String>,
}

fn call_anki<T: for<'de> Deserialize<'de>>(
    endpoint: &str,
    action: &str,
    params: Value,
) -> Result<T, AppError> {
    let payload = json!({
        "action": action,
        "version": 6,
        "params": params
    });
    let body_bytes = serde_json::to_vec(&payload)
        .map_err(|e| AppError::new("serialize_error", format!("序列化请求参数失败: {e}")))?;

    let resp = send_http_request(
        "POST",
        endpoint,
        &[("Content-Type", "application/json")],
        Some(&body_bytes),
        5_000,
    )
    .map_err(|e| {
        if e.code == "connect_failed" || e.code == "timeout" {
            AppError::new(
                "connect_failed",
                format!("无法连接到 AnkiConnect，请确保 Anki 正在运行并已安装 AnkiConnect 插件 (8765): {}", e.message),
            )
        } else {
            e
        }
    })?;

    if resp.status == 401 || resp.status == 403 {
        return Err(AppError::new(
            "auth_failed",
            "AnkiConnect 拒绝访问，请检查 AnkiConnect 权限设置",
        ));
    }

    if !(200..300).contains(&resp.status) {
        return Err(AppError::new(
            "anki_http_error",
            format!("AnkiConnect 返回 HTTP 异常状态码: {}", resp.status),
        ));
    }

    let parsed: AnkiResponse<T> = serde_json::from_slice(&resp.body).map_err(|e| {
        AppError::new(
            "protocol_error",
            format!("AnkiConnect 响应解析失败: {e} (响应内容: {})", resp.text()),
        )
    })?;

    if let Some(err) = parsed.error {
        return Err(AppError::new("anki_error", err));
    }

    parsed
        .result
        .ok_or_else(|| AppError::new("protocol_error", "AnkiConnect 响应缺少 result 字段"))
}

/// 探测 AnkiConnect 可达性以及 Deck 和 Note Type（模板）是否存在
pub fn probe_anki(config: &AnkiExportConfig) -> Result<(), AppError> {
    let deck_names: Vec<String> = call_anki(&config.endpoint, "deckNames", json!({}))?;
    if !deck_names.iter().any(|d| d == &config.deck_name) {
        return Err(AppError::new(
            "deck_not_found",
            format!("牌组「{}」不存在，请在 Anki 中创建该牌组", config.deck_name),
        ));
    }

    let model_names: Vec<String> = call_anki(&config.endpoint, "modelNames", json!({}))?;
    if !model_names.iter().any(|m| m == &config.model_name) {
        return Err(AppError::new(
            "model_not_found",
            format!(
                "笔记模板「{}」不存在，请在 Anki 中确认模板名称",
                config.model_name
            ),
        ));
    }

    Ok(())
}

/// 批量导出收藏条目到 AnkiConnect
///
/// 默认启用幂等去重（跳过重复并明确提示）；用户选择允许重复时才写入。
/// 外部失败不影响已保存的本地收藏数据。
pub fn export_to_anki(
    config: &AnkiExportConfig,
    items: &[VocabItem],
) -> Result<VocabExportReport, AppError> {
    if items.is_empty() {
        return Ok(VocabExportReport {
            total: 0,
            success: 0,
            skipped: 0,
            failed: 0,
            errors: Vec::new(),
            message: "没有待导出的生词".to_string(),
        });
    }

    // 1. 探测牌组和模板
    probe_anki(config)?;

    let mut notes_payload = Vec::new();
    for item in items {
        let note = json!({
            "deckName": config.deck_name,
            "modelName": config.model_name,
            "fields": {
                &config.front_field: item.source_text,
                &config.back_field: item.target_text
            },
            "options": {
                "allowDuplicate": config.allow_duplicate,
                "duplicateScope": "deck"
            },
            "tags": config.tags
        });
        notes_payload.push(note);
    }

    let mut can_add_mask = vec![true; items.len()];

    // 2. 幂等检查：如果不允许重复，先调用 canAddNotes
    if !config.allow_duplicate {
        let can_add_results: Vec<bool> = call_anki(
            &config.endpoint,
            "canAddNotes",
            json!({ "notes": notes_payload }),
        )?;
        if can_add_results.len() == items.len() {
            can_add_mask = can_add_results;
        }
    }

    let mut success = 0;
    let mut skipped = 0;
    let mut failed = 0;
    let mut errors = Vec::new();

    let mut to_add_notes = Vec::new();
    let mut to_add_indices = Vec::new();

    for (index, &can_add) in can_add_mask.iter().enumerate() {
        if !can_add && !config.allow_duplicate {
            skipped += 1;
        } else {
            to_add_notes.push(notes_payload[index].clone());
            to_add_indices.push(index);
        }
    }

    // 3. 执行添加
    if !to_add_notes.is_empty() {
        let add_results: Result<Vec<Option<u64>>, AppError> = call_anki(
            &config.endpoint,
            "addNotes",
            json!({ "notes": to_add_notes }),
        );

        match add_results {
            Ok(ids) => {
                for (i, maybe_id) in ids.iter().enumerate() {
                    if maybe_id.is_some() {
                        success += 1;
                    } else {
                        // 如果单条添加返回 null，通常是重复或字段校验失败
                        if !config.allow_duplicate {
                            skipped += 1;
                        } else {
                            failed += 1;
                            let origin_idx = to_add_indices[i];
                            errors.push(format!("第 {} 条写入失败", origin_idx + 1));
                        }
                    }
                }
            }
            Err(e) => {
                // 如果批量请求由于 AnkiConnect 限制失败，尝试逐条添加
                for (i, note) in to_add_notes.into_iter().enumerate() {
                    let origin_idx = to_add_indices[i];
                    match call_anki::<Option<u64>>(
                        &config.endpoint,
                        "addNote",
                        json!({ "note": note }),
                    ) {
                        Ok(Some(_)) => success += 1,
                        Ok(None) => {
                            if !config.allow_duplicate {
                                skipped += 1;
                            } else {
                                failed += 1;
                                errors.push(format!("第 {} 条写入失败", origin_idx + 1));
                            }
                        }
                        Err(err) => {
                            if !config.allow_duplicate
                                && err.message.to_lowercase().contains("duplicate")
                            {
                                skipped += 1;
                            } else {
                                failed += 1;
                                errors.push(format!(
                                    "第 {} 条错误: {}",
                                    origin_idx + 1,
                                    err.message
                                ));
                            }
                        }
                    }
                }
                if failed == items.len() && errors.is_empty() {
                    errors.push(e.message);
                }
            }
        }
    }

    let message = if success > 0 && skipped == 0 && failed == 0 {
        format!("成功导出 {success} 条生词到 Anki")
    } else if success == 0 && skipped > 0 && failed == 0 {
        "已存在，未再次写入".to_string()
    } else if success > 0 && skipped > 0 && failed == 0 {
        format!("导出成功 {success} 条，跳过 {skipped} 条（已存在，未再次写入）")
    } else {
        format!(
            "导出完成：成功 {success} 条，跳过 {skipped} 条{}，失败 {failed} 条",
            if skipped > 0 {
                "（已存在，未再次写入）"
            } else {
                ""
            }
        )
    };

    Ok(VocabExportReport {
        total: items.len(),
        success,
        skipped,
        failed,
        errors,
        message,
    })
}
