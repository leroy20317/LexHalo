pub mod connections;
pub mod dto;
pub mod ocr;
pub mod settings;
pub mod tasks;

use crate::desktop_store::{
    load_settings_hydrated_from_path, lock_settings_io, resolve_settings_path,
};
use connections::{
    is_browser_connection_enabled_at, AUTO_TRUST_CONNECTION_ID, DEFAULT_PLUGIN_SCOPES,
    TRUSTED_EXTENSION_ID, TRUSTED_EXTENSION_ORIGIN,
};
use dto::{BrowserCapabilities, MAX_SEGMENT_CHARS, PROTOCOL_VERSION};
use serde::Serialize;
use settings::BrowserHttpError;
use std::collections::HashMap;
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;

const ALLOWED_PREFLIGHT_HEADERS: &[&str] = &[
    "authorization",
    "content-type",
    "accept",
    "if-match",
    "if-none-match",
    "x-lexhalo-extension-id",
];

pub fn is_browser_path(raw_path: &str) -> bool {
    let (path, _) = split_path_query(raw_path);
    path == "/v1/browser" || path.starts_with("/v1/browser/")
}

fn selection_text(body: &str) -> Result<String, BrowserHttpError> {
    let parsed: serde_json::Value = serde_json::from_str(body)
        .map_err(|_| BrowserHttpError::new(400, "bad_request", "划词请求格式无效"))?;
    let text = parsed
        .get("text")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if text.is_empty() {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            "没有可翻译的原文",
        ));
    }
    if text.chars().count() > MAX_SEGMENT_CHARS {
        return Err(BrowserHttpError::new(
            400,
            "bad_request",
            "所选原文超过单段长度上限",
        ));
    }
    Ok(text)
}

fn split_path_query(raw: &str) -> (&str, Option<&str>) {
    match raw.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (raw, None),
    }
}

fn parse_query_map(query: Option<&str>) -> HashMap<String, String> {
    let Some(q) = query.filter(|s| !s.is_empty()) else {
        return HashMap::new();
    };
    serde_urlencoded::from_str::<Vec<(String, String)>>(q)
        .unwrap_or_default()
        .into_iter()
        .collect()
}

fn allowed_methods_for_route(path: &str) -> Option<&'static [&'static str]> {
    match path {
        "/v1/browser/capabilities" => Some(&["GET", "OPTIONS"]),
        "/v1/browser/settings" => Some(&["GET", "PATCH", "OPTIONS"]),
        "/v1/browser/settings/revision" => Some(&["GET", "OPTIONS"]),
        "/v1/browser/translation" => Some(&["POST", "OPTIONS"]),
        "/v1/browser/provider-test" => Some(&["POST", "OPTIONS"]),
        "/v1/browser/selection" => Some(&["POST", "OPTIONS"]),
        "/v1/browser/image-ocr" => Some(&["POST", "OPTIONS"]),
        p if p.starts_with("/v1/browser/mutations/") => {
            let id = p.trim_start_matches("/v1/browser/mutations/");
            if !id.is_empty() && !id.contains('/') {
                Some(&["GET", "OPTIONS"])
            } else {
                None
            }
        }
        p if p.starts_with("/v1/browser/tasks/") && p.ends_with("/cancel") => {
            let id = p
                .trim_start_matches("/v1/browser/tasks/")
                .trim_end_matches("/cancel")
                .trim_end_matches('/');
            if !id.is_empty() && !id.contains('/') {
                Some(&["POST", "OPTIONS"])
            } else {
                None
            }
        }
        p if p.starts_with("/v1/browser/tasks/") => {
            let id = p.trim_start_matches("/v1/browser/tasks/");
            if !id.is_empty() && !id.contains('/') {
                Some(&["GET", "OPTIONS"])
            } else {
                None
            }
        }
        _ => None,
    }
}

fn validate_request_origin(
    method: &str,
    headers: &HashMap<String, String>,
    expected_origin: &str,
) -> Result<Option<String>, BrowserHttpError> {
    let origin = headers.get("origin").map(|s| s.trim());
    let sec_site = headers
        .get("sec-fetch-site")
        .map(|s| s.trim().to_ascii_lowercase());
    let sec_mode = headers
        .get("sec-fetch-mode")
        .map(|s| s.trim().to_ascii_lowercase());

    if method == "GET" {
        match origin {
            Some(o) if !o.is_empty() => {
                if o.eq_ignore_ascii_case("null") || o != expected_origin {
                    return Err(BrowserHttpError::new(
                        403,
                        "forbidden_origin",
                        "请求 Origin 与已登记的扩展不匹配",
                    ));
                }
                if let Some(site) = sec_site.as_deref() {
                    if site != "none" && site != "same-origin" {
                        return Err(BrowserHttpError::new(
                            403,
                            "forbidden_origin",
                            "Fetch 元数据来源站点不受信任",
                        ));
                    }
                }
                if let Some(mode) = sec_mode.as_deref() {
                    if mode != "cors" {
                        return Err(BrowserHttpError::new(
                            403,
                            "forbidden_origin",
                            "Fetch 请求模式必须为 cors",
                        ));
                    }
                }
                Ok(Some(expected_origin.to_string()))
            }
            _ => {
                if sec_site.as_deref() != Some("none") || sec_mode.as_deref() != Some("cors") {
                    return Err(BrowserHttpError::new(
                        403,
                        "forbidden_origin",
                        "无 Origin 的 GET 请求必须携带扩展后台 Fetch 元数据",
                    ));
                }
                if let Some(ext_id) = headers
                    .get("x-lexhalo-extension-id")
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                {
                    if ext_id != TRUSTED_EXTENSION_ID {
                        return Err(BrowserHttpError::new(
                            403,
                            "forbidden_origin",
                            "请求扩展标识不受信任",
                        ));
                    }
                }
                Ok(None)
            }
        }
    } else {
        let Some(o) = origin.filter(|s| !s.is_empty()) else {
            return Err(BrowserHttpError::new(
                403,
                "forbidden_origin",
                "写入与任务请求必须携带匹配的扩展 Origin",
            ));
        };
        if o.eq_ignore_ascii_case("null") || o != expected_origin {
            return Err(BrowserHttpError::new(
                403,
                "forbidden_origin",
                "请求 Origin 与已登记的扩展不匹配",
            ));
        }
        if let Some(site) = sec_site.as_deref() {
            if site != "none" {
                return Err(BrowserHttpError::new(
                    403,
                    "forbidden_origin",
                    "Fetch 元数据来源站点不受信任",
                ));
            }
        }
        if let Some(mode) = sec_mode.as_deref() {
            if mode != "cors" {
                return Err(BrowserHttpError::new(
                    403,
                    "forbidden_origin",
                    "Fetch 请求模式必须为 cors",
                ));
            }
        }
        Ok(Some(expected_origin.to_string()))
    }
}

pub async fn handle_browser_http<W: AsyncWriteExt + Unpin>(
    app: Option<&AppHandle>,
    method: &str,
    raw_path: &str,
    headers: &HashMap<String, String>,
    body: &str,
    stream: &mut W,
) -> Result<(), String> {
    let (path, query_str) = split_path_query(raw_path);
    let settings_path = match resolve_settings_path(app) {
        Ok(p) => p,
        Err(msg) => {
            let err = BrowserHttpError::new(500, "app_unavailable", msg);
            return write_browser_json(stream, 500, None, None, &err.to_body()).await;
        }
    };

    if method == "OPTIONS" {
        return handle_preflight(&settings_path, path, headers, stream).await;
    }

    let Some(allowed_methods) = allowed_methods_for_route(path) else {
        let err = BrowserHttpError::new(404, "not_found", "未找到请求的浏览器接口路径");
        return write_browser_json(stream, 404, None, None, &err.to_body()).await;
    };
    if !allowed_methods.contains(&method) {
        let err = BrowserHttpError::new(405, "method_not_allowed", "当前路径不支持该请求方法");
        return write_browser_json(stream, 405, None, None, &err.to_body()).await;
    }

    let cors_origin = match validate_request_origin(method, headers, TRUSTED_EXTENSION_ORIGIN) {
        Ok(origin) => origin,
        Err(err) => {
            return write_browser_json(stream, err.status, None, None, &err.to_body()).await;
        }
    };
    let cors_ref = cors_origin.as_deref();

    if !is_browser_connection_enabled_at(&settings_path) {
        let err = BrowserHttpError::new(
            403,
            "browser_disabled",
            "浏览器插件连接未开启，请在 LexHalo 客户端「浏览器与接口」中开启",
        );
        return write_browser_json(stream, 403, cors_ref, None, &err.to_body()).await;
    }

    let scopes: Vec<String> = DEFAULT_PLUGIN_SCOPES
        .iter()
        .map(|s| (*s).to_string())
        .collect();

    match (method, path) {
        ("GET", "/v1/browser/capabilities") => {
            let rev_res = {
                let Ok(_guard) = lock_settings_io() else {
                    let err = BrowserHttpError::new(500, "store_error", "设置存储暂不可用");
                    return write_browser_json(stream, 500, cors_ref, None, &err.to_body()).await;
                };
                load_settings_hydrated_from_path(&settings_path).map(|s| s.config_revision)
            };
            let current_rev = match rev_res {
                Ok(rev) => rev,
                Err(msg) => {
                    let err = BrowserHttpError::new(500, "store_error", msg);
                    return write_browser_json(stream, 500, cors_ref, None, &err.to_body()).await;
                }
            };
            let caps = BrowserCapabilities {
                protocol_version: PROTOCOL_VERSION as i64,
                client_version: env!("LEXHALO_VERSION").to_string(),
                connection_id: AUTO_TRUST_CONNECTION_ID.to_string(),
                scopes,
                config_revision: current_rev.clone(),
            };
            write_browser_json(stream, 200, cors_ref, Some(&current_rev), &caps).await
        }
        ("GET", "/v1/browser/settings/revision") => {
            match settings::check_revision_at(
                &settings_path,
                headers.get("if-none-match").map(String::as_str),
            ) {
                Ok((true, rev)) => {
                    write_browser_empty(stream, 304, cors_ref, Some(&rev.config_revision)).await
                }
                Ok((false, rev)) => {
                    let etag = rev.config_revision.clone();
                    write_browser_json(stream, 200, cors_ref, Some(&etag), &rev).await
                }
                Err(err) => {
                    write_browser_json(
                        stream,
                        err.status,
                        cors_ref,
                        err.current_revision.as_deref(),
                        &err.to_body(),
                    )
                    .await
                }
            }
        }
        ("GET", "/v1/browser/settings") => {
            let q = parse_query_map(query_str);
            match settings::get_settings_snapshot_at(
                &settings_path,
                q.get("kind").map(String::as_str),
                q.get("cursor").map(String::as_str),
                q.get("limit").map(String::as_str),
            ) {
                Ok(snapshot) => {
                    let etag = snapshot.config_revision.clone();
                    write_browser_json(stream, 200, cors_ref, Some(&etag), &snapshot).await
                }
                Err(err) => {
                    write_browser_json(
                        stream,
                        err.status,
                        cors_ref,
                        err.current_revision.as_deref(),
                        &err.to_body(),
                    )
                    .await
                }
            }
        }
        ("PATCH", "/v1/browser/settings") => {
            match settings::apply_settings_patch_at(
                &settings_path,
                app,
                AUTO_TRUST_CONNECTION_ID,
                headers.get("if-match").map(String::as_str),
                body,
            ) {
                Ok(result) => {
                    let etag = result.config_revision.clone();
                    write_browser_json(stream, 200, cors_ref, Some(&etag), &result).await
                }
                Err(err) => {
                    write_browser_json(
                        stream,
                        err.status,
                        cors_ref,
                        err.current_revision.as_deref(),
                        &err.to_body(),
                    )
                    .await
                }
            }
        }
        ("GET", p) if p.starts_with("/v1/browser/mutations/") => {
            let mutation_id = p.trim_start_matches("/v1/browser/mutations/");
            match settings::get_mutation_at(&settings_path, AUTO_TRUST_CONNECTION_ID, mutation_id) {
                Ok(result) => {
                    let etag = result.config_revision.clone();
                    write_browser_json(stream, 200, cors_ref, Some(&etag), &result).await
                }
                Err(err) => {
                    write_browser_json(
                        stream,
                        err.status,
                        cors_ref,
                        err.current_revision.as_deref(),
                        &err.to_body(),
                    )
                    .await
                }
            }
        }
        ("POST", "/v1/browser/selection") => {
            let Some(handle) = app else {
                let err = BrowserHttpError::new(500, "app_unavailable", "客户端窗口不可用");
                return write_browser_json(stream, 500, cors_ref, None, &err.to_body()).await;
            };
            let text = match selection_text(body) {
                Ok(text) => text,
                Err(err) => {
                    return write_browser_json(stream, err.status, cors_ref, None, &err.to_body())
                        .await;
                }
            };
            if let Err(error) = handle.emit_to(
                "main",
                "browser-selection",
                serde_json::json!({ "text": text }),
            ) {
                let err = BrowserHttpError::new(500, "app_unavailable", error.to_string());
                return write_browser_json(stream, 500, cors_ref, None, &err.to_body()).await;
            }
            write_browser_json(
                stream,
                200,
                cors_ref,
                None,
                &serde_json::json!({ "ok": true }),
            )
            .await
        }
        ("POST", "/v1/browser/image-ocr") => {
            match ocr::recognize_browser_image_at(&settings_path, body).await {
                Ok(res) => write_browser_json(stream, 200, cors_ref, None, &res).await,
                Err(err) => {
                    write_browser_json(stream, err.status, cors_ref, None, &err.to_body()).await
                }
            }
        }
        ("POST", "/v1/browser/translation") => {
            match tasks::create_browser_task_at(&settings_path, app, AUTO_TRUST_CONNECTION_ID, body)
            {
                Ok(accepted) => write_browser_json(stream, 200, cors_ref, None, &accepted).await,
                Err(err) => {
                    write_browser_json(stream, err.status, cors_ref, None, &err.to_body()).await
                }
            }
        }
        ("POST", "/v1/browser/provider-test") => {
            match settings::test_browser_provider_at(&settings_path, body).await {
                Ok(res) => write_browser_json(stream, 200, cors_ref, None, &res).await,
                Err(err) => {
                    write_browser_json(stream, err.status, cors_ref, None, &err.to_body()).await
                }
            }
        }
        ("POST", p) if p.starts_with("/v1/browser/tasks/") && p.ends_with("/cancel") => {
            let task_id = p
                .trim_start_matches("/v1/browser/tasks/")
                .trim_end_matches("/cancel")
                .trim_end_matches('/');
            match tasks::cancel_browser_task(app, AUTO_TRUST_CONNECTION_ID, task_id) {
                Ok(cancelled) => write_browser_json(stream, 200, cors_ref, None, &cancelled).await,
                Err(err) => {
                    write_browser_json(stream, err.status, cors_ref, None, &err.to_body()).await
                }
            }
        }
        ("GET", p) if p.starts_with("/v1/browser/tasks/") => {
            let task_id = p.trim_start_matches("/v1/browser/tasks/");
            let q = parse_query_map(query_str);
            match tasks::get_browser_task_snapshot(
                AUTO_TRUST_CONNECTION_ID,
                task_id,
                q.get("afterCursor").map(String::as_str),
            ) {
                Ok(snapshot) => write_browser_json(stream, 200, cors_ref, None, &snapshot).await,
                Err(err) => {
                    write_browser_json(stream, err.status, cors_ref, None, &err.to_body()).await
                }
            }
        }
        _ => {
            let err = BrowserHttpError::new(404, "not_found", "未找到请求的接口路径");
            write_browser_json(stream, 404, cors_ref, None, &err.to_body()).await
        }
    }
}

async fn handle_preflight<W: AsyncWriteExt + Unpin>(
    settings_path: &std::path::Path,
    path: &str,
    headers: &HashMap<String, String>,
    stream: &mut W,
) -> Result<(), String> {
    let Some(allowed_methods) = allowed_methods_for_route(path) else {
        let err = BrowserHttpError::new(404, "not_found", "预检目标路径不存在");
        return write_browser_json(stream, 404, None, None, &err.to_body()).await;
    };
    let Some(origin) = headers
        .get("origin")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    else {
        let err = BrowserHttpError::new(403, "forbidden_origin", "预检请求缺少 Origin");
        return write_browser_json(stream, 403, None, None, &err.to_body()).await;
    };
    if origin != TRUSTED_EXTENSION_ORIGIN {
        let err = BrowserHttpError::new(403, "forbidden_origin", "预检 Origin 不受信任");
        return write_browser_json(stream, 403, None, None, &err.to_body()).await;
    }
    if !is_browser_connection_enabled_at(settings_path) {
        let err = BrowserHttpError::new(
            403,
            "browser_disabled",
            "浏览器插件连接未开启，请在 LexHalo 客户端「浏览器与接口」中开启",
        );
        return write_browser_json(stream, 403, Some(origin), None, &err.to_body()).await;
    }
    let Some(req_method) = headers
        .get("access-control-request-method")
        .map(|s| s.trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty())
    else {
        let err = BrowserHttpError::new(
            400,
            "bad_preflight",
            "预检请求缺少 Access-Control-Request-Method",
        );
        return write_browser_json(stream, 400, None, None, &err.to_body()).await;
    };
    if !allowed_methods.contains(&req_method.as_str()) {
        let err = BrowserHttpError::new(405, "method_not_allowed", "预检请求方法不被允许");
        return write_browser_json(stream, 405, None, None, &err.to_body()).await;
    }
    if let Some(req_headers) = headers.get("access-control-request-headers") {
        for item in req_headers.split(',') {
            let trimmed = item.trim().to_ascii_lowercase();
            if trimmed.is_empty() {
                continue;
            }
            if !ALLOWED_PREFLIGHT_HEADERS.contains(&trimmed.as_str()) {
                let err = BrowserHttpError::new(
                    403,
                    "forbidden_header",
                    format!("预检请求包含未允许的请求头：{trimmed}"),
                );
                return write_browser_json(stream, 403, None, None, &err.to_body()).await;
            }
        }
    }

    let head = format!(
        "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: {origin}\r\nAccess-Control-Allow-Methods: GET, POST, PATCH, OPTIONS\r\nAccess-Control-Allow-Headers: Authorization, Content-Type, Accept, If-Match, If-None-Match, X-LexHalo-Extension-Id\r\nAccess-Control-Expose-Headers: ETag\r\nAccess-Control-Max-Age: 600\r\nVary: Origin\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(head.as_bytes())
        .await
        .map_err(|e| e.to_string())
}

fn status_reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        304 => "Not Modified",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        410 => "Gone",
        412 => "Precondition Failed",
        413 => "Payload Too Large",
        428 => "Precondition Required",
        429 => "Too Many Requests",
        502 => "Bad Gateway",
        _ => "Internal Server Error",
    }
}

async fn write_browser_empty<W: AsyncWriteExt + Unpin>(
    stream: &mut W,
    status: u16,
    cors_origin: Option<&str>,
    etag_revision: Option<&str>,
) -> Result<(), String> {
    let reason = status_reason(status);
    let mut header = format!("HTTP/1.1 {status} {reason}\r\n");
    if let Some(origin) = cors_origin {
        header.push_str(&format!(
            "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Expose-Headers: ETag\r\nVary: Origin\r\n"
        ));
    }
    if let Some(rev) = etag_revision {
        header.push_str(&format!("ETag: \"{rev}\"\r\n"));
    }
    header.push_str("Cache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    stream
        .write_all(header.as_bytes())
        .await
        .map_err(|e| e.to_string())
}

async fn write_browser_json<W: AsyncWriteExt + Unpin, T: Serialize>(
    stream: &mut W,
    status: u16,
    cors_origin: Option<&str>,
    etag_revision: Option<&str>,
    body: &T,
) -> Result<(), String> {
    let reason = status_reason(status);
    let payload = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let mut header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n"
    );
    if let Some(origin) = cors_origin {
        header.push_str(&format!(
            "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Expose-Headers: ETag\r\nVary: Origin\r\n"
        ));
    }
    if let Some(rev) = etag_revision {
        header.push_str(&format!("ETag: \"{rev}\"\r\n"));
    }
    header.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    ));
    stream
        .write_all(header.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    stream
        .write_all(&payload)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}
