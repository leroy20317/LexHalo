//! 欧路词典开放平台生词本同步模块
//!
//! 官方开放学习记录接口口径依据：
//! https://my.eudic.net/OpenAPI/doc_api_study
//! 依据日期：2026-10-28
//!
//! 请求规范：
//! - 采用 Authorization: <token> 头认证（用户于界面输入，不写入静态配置样例）
//! - 生产环境强制 HTTPS，测试受控环境允许 127.0.0.1 HTTP
//! - JSON 请求载荷包含单词、释义与词本 ID (id)

use super::{send_http_request, VocabExportReport, VocabItem};
use crate::AppError;
use serde::{Deserialize, Serialize};
use serde_json::json;

pub fn default_eudic_endpoint() -> String {
    "https://api.frdic.com/api/open/v1/studylist/words".to_string()
}

pub fn default_book_id() -> String {
    "0".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EudicExportConfig {
    #[serde(default = "default_eudic_endpoint")]
    pub endpoint: String,
    pub token: String,
    #[serde(default = "default_book_id")]
    pub book_id: String,
}

impl Default for EudicExportConfig {
    fn default() -> Self {
        Self {
            endpoint: default_eudic_endpoint(),
            token: String::new(),
            book_id: default_book_id(),
        }
    }
}

/// 导出单词列表到欧路词典生词本
///
/// 认证失败（401）、词本不存在（404）与网络断开均独立报错，外部失败绝不伪装成功，
/// 且不修改本地收藏数据。
pub fn export_to_eudic(
    config: &EudicExportConfig,
    items: &[VocabItem],
) -> Result<VocabExportReport, AppError> {
    let token = config.token.trim();
    if token.is_empty() {
        return Err(AppError::new("auth_missing", "欧路词典 Token 不能为空"));
    }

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

    // 格式化 Authorization 头
    let auth_header = if token.to_ascii_lowercase().starts_with("bearer ") {
        token.to_string()
    } else {
        token.to_string()
    };

    let mut success = 0;
    let mut failed = 0;
    let mut errors = Vec::new();

    for (index, item) in items.iter().enumerate() {
        let lang = if item.source_lang.trim().is_empty() {
            "en"
        } else {
            &item.source_lang
        };

        let payload = json!({
            "id": config.book_id,
            "language": lang,
            "words": [item.source_text],
            "word": item.source_text,
            "explanation": item.target_text
        });

        let body_bytes = serde_json::to_vec(&payload)
            .map_err(|e| AppError::new("serialize_error", format!("序列化请求参数失败: {e}")))?;

        let resp = send_http_request(
            "POST",
            &config.endpoint,
            &[
                ("Authorization", &auth_header),
                ("Content-Type", "application/json"),
            ],
            Some(&body_bytes),
            6_000,
        )
        .map_err(|e| {
            if e.code == "connect_failed" || e.code == "timeout" {
                AppError::new("connect_failed", "连接欧路词典服务失败，请检查网络连接")
            } else {
                e
            }
        })?;

        match resp.status {
            200 | 201 => {
                success += 1;
            }
            401 => {
                return Err(AppError::new(
                    "auth_failed",
                    "欧路词典认证失败 (401)，请检查 Token 是否有效",
                ));
            }
            403 => {
                return Err(AppError::new(
                    "auth_failed",
                    "欧路词典拒绝访问 (403)，请确认 Token 权限",
                ));
            }
            404 => {
                return Err(AppError::new(
                    "book_not_found",
                    format!("指定的欧路生词本不存在 (id: {})", config.book_id),
                ));
            }
            status => {
                failed += 1;
                errors.push(format!(
                    "第 {} 条（{}）导出失败，HTTP 状态码: {}",
                    index + 1,
                    item.source_text,
                    status
                ));
            }
        }
    }

    let message = if success > 0 && failed == 0 {
        format!("成功导出 {success} 条生词到欧路词典")
    } else {
        format!("导出完成：成功 {success} 条，失败 {failed} 条")
    };

    Ok(VocabExportReport {
        total: items.len(),
        success,
        skipped: 0,
        failed,
        errors,
        message,
    })
}
