// @generated 由 packages/browser-contract/scripts/generate.mjs 生成，勿手工修改。

#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

pub const PROTOCOL_VERSION: u32 = 1;
pub const ENDPOINT_ORIGIN: &str = "http://127.0.0.1:60830";
pub const ENDPOINT_BASE_PATH: &str = "/v1/browser";
pub const MAX_ID_CHARS: usize = 128;
pub const MAX_SEGMENT_CHARS: usize = 20000;
pub const MAX_REQUEST_BYTES: usize = 65536;
pub const MAX_PAGE_SEGMENTS: usize = 1000;
pub const MAX_PAGE_CHARS: usize = 200000;
pub const MAX_ACTIVE_PAGE_BATCHES: usize = 2;
pub const MAX_SETTINGS_PAGE_LIMIT: usize = 100;
pub const DEFAULT_SETTINGS_PAGE_LIMIT: usize = 50;
pub const MAX_TASK_PAGE_SEGMENTS: usize = 200;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ErrorBody {
    pub error: ErrorDetail,
}

impl ErrorBody {
    pub fn validate(&self) -> Result<(), String> {
        self.error.validate()?;
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ErrorDetail {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_revision: Option<String>,
}

impl ErrorDetail {
    pub fn validate(&self) -> Result<(), String> {
        if self.code.chars().count() > 64 {
            return Err(format!("{} 过长", "code"));
        }
        if self.message.chars().count() > 1000 {
            return Err(format!("{} 过长", "message"));
        }
        if let Some(value) = &self.current_revision {
            if value.chars().count() > 128 {
                return Err(format!("{} 过长", "currentRevision"));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserCapabilities {
    pub protocol_version: i64,
    pub client_version: String,
    pub connection_id: String,
    pub scopes: Vec<String>,
    pub config_revision: String,
}

impl BrowserCapabilities {
    pub fn validate(&self) -> Result<(), String> {
        if self.client_version.chars().count() > 64 {
            return Err(format!("{} 过长", "clientVersion"));
        }
        if self.connection_id.chars().count() > 128 {
            return Err(format!("{} 过长", "connectionId"));
        }
        if self.scopes.len() > 8 {
            return Err(format!("{} 数量超限", "scopes"));
        }
        for item in self.scopes.iter() {
            if item.chars().count() > 32 {
                return Err(format!("{} 过长", "scopes"));
            }
        }
        if self.config_revision.chars().count() > 128 {
            return Err(format!("{} 过长", "configRevision"));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SettingsKind {
    #[serde(rename = "all")]
    All,
    #[serde(rename = "providers")]
    Providers,
    #[serde(rename = "experts")]
    Experts,
    #[serde(rename = "glossaries")]
    Glossaries,
    #[serde(rename = "preferences")]
    Preferences,
}

impl SettingsKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Providers => "providers",
            Self::Experts => "experts",
            Self::Glossaries => "glossaries",
            Self::Preferences => "preferences",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserSettingsSnapshot {
    pub config_revision: String,
    pub providers: Vec<Map<String, Value>>,
    pub experts: Vec<Map<String, Value>>,
    pub glossaries: Vec<Map<String, Value>>,
    pub translate_prefs: Map<String, Value>,
    pub scene_prefs: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_prefs: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

impl BrowserSettingsSnapshot {
    pub fn validate(&self) -> Result<(), String> {
        if self.config_revision.chars().count() > 128 {
            return Err(format!("{} 过长", "configRevision"));
        }
        if let Some(value) = &self.next_cursor {
            if value.chars().count() > 256 {
                return Err(format!("{} 过长", "nextCursor"));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum PatchKind {
    #[serde(rename = "provider")]
    Provider,
    #[serde(rename = "expert")]
    Expert,
    #[serde(rename = "glossary")]
    Glossary,
    #[serde(rename = "preferences")]
    Preferences,
    #[serde(rename = "providerOrder")]
    ProviderOrder,
}

impl PatchKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Provider => "provider",
            Self::Expert => "expert",
            Self::Glossary => "glossary",
            Self::Preferences => "preferences",
            Self::ProviderOrder => "providerOrder",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum PatchOperation {
    #[serde(rename = "upsert")]
    Upsert,
    #[serde(rename = "delete")]
    Delete,
    #[serde(rename = "set")]
    Set,
    #[serde(rename = "reorder")]
    Reorder,
}

impl PatchOperation {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Upsert => "upsert",
            Self::Delete => "delete",
            Self::Set => "set",
            Self::Reorder => "reorder",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SecretOperation {
    #[serde(rename = "keep")]
    Keep,
    #[serde(rename = "set")]
    Set,
    #[serde(rename = "clear")]
    Clear,
}

impl SecretOperation {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Keep => "keep",
            Self::Set => "set",
            Self::Clear => "clear",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserSettingsPatch {
    pub mutation_id: String,
    pub kind: PatchKind,
    pub operation: PatchOperation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_operations: Option<BTreeMap<String, SecretOperation>>,
}

impl BrowserSettingsPatch {
    pub fn validate(&self) -> Result<(), String> {
        if self.mutation_id.chars().count() > 128 {
            return Err(format!("{} 过长", "mutationId"));
        }
        if self.mutation_id.chars().count() < 8 {
            return Err(format!("{} 过短", "mutationId"));
        }
        if let Some(value) = &self.id {
            if value.chars().count() > 128 {
                return Err(format!("{} 过长", "id"));
            }
        }
        if let Some(value) = &self.secret_operations {
            if value.len() > 64 {
                return Err(format!("{} 数量超限", "secretOperations"));
            }
            for key in value.keys() {
                if key.chars().count() > 64 {
                    return Err(format!("{} 键过长", "secretOperations"));
                }
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserMutationResult {
    pub mutation_id: String,
    pub config_revision: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity: Option<Map<String, Value>>,
}

impl BrowserMutationResult {
    pub fn validate(&self) -> Result<(), String> {
        if self.mutation_id.chars().count() > 128 {
            return Err(format!("{} 过长", "mutationId"));
        }
        if self.config_revision.chars().count() > 128 {
            return Err(format!("{} 过长", "configRevision"));
        }
        if self.status != "applied" {
            return Err(format!("{} 取值无效", "status"));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserSegmentInput {
    pub id: String,
    pub text: String,
    pub text_version: i64,
}

impl BrowserSegmentInput {
    pub fn validate(&self) -> Result<(), String> {
        if self.id.chars().count() > 128 {
            return Err(format!("{} 过长", "id"));
        }
        if self.id.chars().count() < 1 {
            return Err(format!("{} 过短", "id"));
        }
        if self.text.chars().count() > 20000 {
            return Err(format!("{} 过长", "text"));
        }
        if self.text_version < 0 {
            return Err(format!("{} 取值无效", "textVersion"));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserTranslationRequest {
    pub request_id: String,
    pub page_session_id: String,
    pub document_id: String,
    pub tab_id: i64,
    pub frame_id: i64,
    pub source_lang: String,
    pub target_lang: String,
    pub instance_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expert_id: Option<String>,
    pub glossary_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub privacy_mask: Option<bool>,
    pub segments: Vec<BrowserSegmentInput>,
}

impl BrowserTranslationRequest {
    pub fn validate(&self) -> Result<(), String> {
        if self.request_id.chars().count() > 128 {
            return Err(format!("{} 过长", "requestId"));
        }
        if self.request_id.chars().count() < 8 {
            return Err(format!("{} 过短", "requestId"));
        }
        if self.page_session_id.chars().count() > 128 {
            return Err(format!("{} 过长", "pageSessionId"));
        }
        if self.page_session_id.chars().count() < 1 {
            return Err(format!("{} 过短", "pageSessionId"));
        }
        if self.document_id.chars().count() > 128 {
            return Err(format!("{} 过长", "documentId"));
        }
        if self.document_id.chars().count() < 1 {
            return Err(format!("{} 过短", "documentId"));
        }
        if self.frame_id < 0 {
            return Err(format!("{} 取值无效", "frameId"));
        }
        if self.source_lang.chars().count() > 32 {
            return Err(format!("{} 过长", "sourceLang"));
        }
        if self.source_lang.chars().count() < 1 {
            return Err(format!("{} 过短", "sourceLang"));
        }
        if self.target_lang.chars().count() > 32 {
            return Err(format!("{} 过长", "targetLang"));
        }
        if self.target_lang.chars().count() < 1 {
            return Err(format!("{} 过短", "targetLang"));
        }
        if self.instance_id.chars().count() > 128 {
            return Err(format!("{} 过长", "instanceId"));
        }
        if self.instance_id.chars().count() < 1 {
            return Err(format!("{} 过短", "instanceId"));
        }
        if let Some(value) = &self.expert_id {
            if value.chars().count() > 128 {
                return Err(format!("{} 过长", "expertId"));
            }
        }
        if self.glossary_ids.len() > 32 {
            return Err(format!("{} 数量超限", "glossaryIds"));
        }
        for item in self.glossary_ids.iter() {
            if item.chars().count() > 128 {
                return Err(format!("{} 过长", "glossaryIds"));
            }
        }
        if let Some(value) = &self.context {
            if value.chars().count() > 1200 {
                return Err(format!("{} 过长", "context"));
            }
        }
        if self.segments.len() > 1000 {
            return Err(format!("{} 数量超限", "segments"));
        }
        if self.segments.len() < 1 {
            return Err(format!("{} 数量不足", "segments"));
        }
        for item in self.segments.iter() {
            item.validate()?;
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserTaskAccepted {
    pub task_id: String,
    pub page_session_id: String,
    pub request_id: String,
}

impl BrowserTaskAccepted {
    pub fn validate(&self) -> Result<(), String> {
        if self.task_id.chars().count() > 128 {
            return Err(format!("{} 过长", "taskId"));
        }
        if self.page_session_id.chars().count() > 128 {
            return Err(format!("{} 过长", "pageSessionId"));
        }
        if self.request_id.chars().count() > 128 {
            return Err(format!("{} 过长", "requestId"));
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum TaskState {
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "running")]
    Running,
    #[serde(rename = "done")]
    Done,
    #[serde(rename = "error")]
    Error,
    #[serde(rename = "cancelled")]
    Cancelled,
}

impl TaskState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Done => "done",
            Self::Error => "error",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SegmentStatus {
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "running")]
    Running,
    #[serde(rename = "done")]
    Done,
    #[serde(rename = "error")]
    Error,
    #[serde(rename = "cancelled")]
    Cancelled,
}

impl SegmentStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Done => "done",
            Self::Error => "error",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserSegmentResult {
    pub id: String,
    pub text_version: i64,
    pub status: SegmentStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl BrowserSegmentResult {
    pub fn validate(&self) -> Result<(), String> {
        if self.id.chars().count() > 128 {
            return Err(format!("{} 过长", "id"));
        }
        if self.text_version < 0 {
            return Err(format!("{} 取值无效", "textVersion"));
        }
        if let Some(value) = &self.error {
            if value.chars().count() > 1000 {
                return Err(format!("{} 过长", "error"));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserTaskSnapshot {
    pub task_id: String,
    pub page_session_id: String,
    pub document_id: String,
    pub request_id: String,
    pub state: TaskState,
    pub segments: Vec<BrowserSegmentResult>,
    pub next_cursor: String,
}

impl BrowserTaskSnapshot {
    pub fn validate(&self) -> Result<(), String> {
        if self.task_id.chars().count() > 128 {
            return Err(format!("{} 过长", "taskId"));
        }
        if self.page_session_id.chars().count() > 128 {
            return Err(format!("{} 过长", "pageSessionId"));
        }
        if self.document_id.chars().count() > 128 {
            return Err(format!("{} 过长", "documentId"));
        }
        if self.request_id.chars().count() > 128 {
            return Err(format!("{} 过长", "requestId"));
        }
        for item in self.segments.iter() {
            item.validate()?;
        }
        if self.next_cursor.chars().count() > 256 {
            return Err(format!("{} 过长", "nextCursor"));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserTaskCancelled {
    pub task_id: String,
    pub state: String,
}

impl BrowserTaskCancelled {
    pub fn validate(&self) -> Result<(), String> {
        if self.task_id.chars().count() > 128 {
            return Err(format!("{} 过长", "taskId"));
        }
        if self.state != "cancelled" {
            return Err(format!("{} 取值无效", "state"));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserRevision {
    pub config_revision: String,
}

impl BrowserRevision {
    pub fn validate(&self) -> Result<(), String> {
        if self.config_revision.chars().count() > 128 {
            return Err(format!("{} 过长", "configRevision"));
        }
        Ok(())
    }
}
