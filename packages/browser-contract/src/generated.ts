// @generated 由 packages/browser-contract/scripts/generate.mjs 生成，勿手工修改。

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export const PROTOCOL_VERSION = 1;
export const ENDPOINT_ORIGIN = 'http://127.0.0.1:60830';
export const ENDPOINT_BASE = 'http://127.0.0.1:60830/v1/browser';
export const LIMITS = {
  maxIdChars: 128,
  maxSegmentChars: 20000,
  maxRequestBytes: 65536,
  maxPageSegments: 1000,
  maxPageChars: 200000,
  maxActivePageBatches: 2,
  maxSettingsPageLimit: 100,
  defaultSettingsPageLimit: 50,
  maxTaskPageSegments: 200,
} as const;

export interface ErrorBody {
  error: ErrorDetail;
}

export interface ErrorDetail {
  code: string;
  message: string;
  currentRevision?: string;
}

export interface BrowserCapabilities {
  protocolVersion: number;
  clientVersion: string;
  connectionId: string;
  scopes: string[];
  configRevision: string;
}

export type SettingsKind = 'all' | 'providers' | 'experts' | 'glossaries' | 'preferences';

export interface BrowserSettingsSnapshot {
  configRevision: string;
  providers: JsonObject[];
  experts: JsonObject[];
  glossaries: JsonObject[];
  translatePrefs: JsonObject;
  scenePrefs: JsonObject;
  browserPrefs?: JsonObject;
  nextCursor?: string;
}

export type PatchKind = 'provider' | 'expert' | 'glossary' | 'preferences' | 'providerOrder';

export type PatchOperation = 'upsert' | 'delete' | 'set' | 'reorder';

export type SecretOperation = 'keep' | 'set' | 'clear';

export interface BrowserSettingsPatch {
  mutationId: string;
  kind: PatchKind;
  operation: PatchOperation;
  id?: string;
  value?: JsonValue;
  secretOperations?: Record<string, SecretOperation>;
}

export interface BrowserMutationResult {
  mutationId: string;
  configRevision: string;
  status: 'applied';
  entity?: JsonObject;
}

export interface BrowserSegmentInput {
  id: string;
  text: string;
  textVersion: number;
}

export interface BrowserTranslationRequest {
  requestId: string;
  pageSessionId: string;
  documentId: string;
  tabId: number;
  frameId: number;
  sourceLang: string;
  targetLang: string;
  instanceId: string;
  expertId?: string;
  glossaryIds: string[];
  context?: string;
  privacyMask?: boolean;
  segments: BrowserSegmentInput[];
}

export interface BrowserTaskAccepted {
  taskId: string;
  pageSessionId: string;
  requestId: string;
}

export type TaskState = 'pending' | 'running' | 'done' | 'error' | 'cancelled';

export type SegmentStatus = 'pending' | 'running' | 'done' | 'error' | 'cancelled';

export interface BrowserSegmentResult {
  id: string;
  textVersion: number;
  status: SegmentStatus;
  text?: string;
  error?: string;
}

export interface BrowserTaskSnapshot {
  taskId: string;
  pageSessionId: string;
  documentId: string;
  requestId: string;
  state: TaskState;
  segments: BrowserSegmentResult[];
  nextCursor: string;
}

export interface BrowserTaskCancelled {
  taskId: string;
  state: 'cancelled';
}

export interface BrowserRevision {
  configRevision: string;
}

export const SCHEMA_TYPES = {
  ErrorBody: { kind: 'object', rust: 'ErrorBody', fields: { error: { ref: 'ErrorDetail' } } },
  ErrorDetail: {
    kind: 'object',
    fields: {
      code: { t: 'string', maxChars: 64 },
      message: { t: 'string', maxChars: 1000 },
      currentRevision: { t: 'string', optional: true, maxChars: 128 },
    },
  },
  BrowserCapabilities: {
    kind: 'object',
    fields: {
      protocolVersion: { t: 'integer' },
      clientVersion: { t: 'string', maxChars: 64 },
      connectionId: { t: 'string', maxChars: 128 },
      scopes: { array: { t: 'string', maxChars: 32 }, maxItems: 8 },
      configRevision: { t: 'string', maxChars: 128 },
    },
  },
  SettingsKind: {
    kind: 'enum',
    values: ['all', 'providers', 'experts', 'glossaries', 'preferences'],
  },
  BrowserSettingsSnapshot: {
    kind: 'object',
    fields: {
      configRevision: { t: 'string', maxChars: 128 },
      providers: { array: { t: 'JsonObject' } },
      experts: { array: { t: 'JsonObject' } },
      glossaries: { array: { t: 'JsonObject' } },
      translatePrefs: { t: 'JsonObject' },
      scenePrefs: { t: 'JsonObject' },
      browserPrefs: { t: 'JsonObject', optional: true },
      nextCursor: { t: 'string', optional: true, maxChars: 256 },
    },
  },
  PatchKind: {
    kind: 'enum',
    values: ['provider', 'expert', 'glossary', 'preferences', 'providerOrder'],
  },
  PatchOperation: { kind: 'enum', values: ['upsert', 'delete', 'set', 'reorder'] },
  SecretOperation: { kind: 'enum', values: ['keep', 'set', 'clear'] },
  BrowserSettingsPatch: {
    kind: 'object',
    fields: {
      mutationId: { t: 'string', maxChars: 128, minChars: 8 },
      kind: { ref: 'PatchKind' },
      operation: { ref: 'PatchOperation' },
      id: { t: 'string', optional: true, maxChars: 128 },
      value: { t: 'JsonValue', optional: true },
      secretOperations: { record: { ref: 'SecretOperation' }, optional: true },
    },
  },
  BrowserMutationResult: {
    kind: 'object',
    fields: {
      mutationId: { t: 'string', maxChars: 128 },
      configRevision: { t: 'string', maxChars: 128 },
      status: { const: 'applied' },
      entity: { t: 'JsonObject', optional: true },
    },
  },
  BrowserSegmentInput: {
    kind: 'object',
    fields: {
      id: { t: 'string', maxChars: 128, minChars: 1 },
      text: { t: 'string', maxChars: 20000 },
      textVersion: { t: 'integer', min: 0 },
    },
  },
  BrowserTranslationRequest: {
    kind: 'object',
    fields: {
      requestId: { t: 'string', maxChars: 128, minChars: 8 },
      pageSessionId: { t: 'string', maxChars: 128, minChars: 1 },
      documentId: { t: 'string', maxChars: 128, minChars: 1 },
      tabId: { t: 'integer' },
      frameId: { t: 'integer', min: 0 },
      sourceLang: { t: 'string', maxChars: 32, minChars: 1 },
      targetLang: { t: 'string', maxChars: 32, minChars: 1 },
      instanceId: { t: 'string', maxChars: 128, minChars: 1 },
      expertId: { t: 'string', optional: true, maxChars: 128 },
      glossaryIds: { array: { t: 'string', maxChars: 128 }, maxItems: 32 },
      context: { t: 'string', optional: true, maxChars: 1200 },
      privacyMask: { t: 'boolean', optional: true },
      segments: { array: { ref: 'BrowserSegmentInput' }, maxItems: 1000, minItems: 1 },
    },
  },
  BrowserTaskAccepted: {
    kind: 'object',
    fields: {
      taskId: { t: 'string', maxChars: 128 },
      pageSessionId: { t: 'string', maxChars: 128 },
      requestId: { t: 'string', maxChars: 128 },
    },
  },
  TaskState: { kind: 'enum', values: ['pending', 'running', 'done', 'error', 'cancelled'] },
  SegmentStatus: { kind: 'enum', values: ['pending', 'running', 'done', 'error', 'cancelled'] },
  BrowserSegmentResult: {
    kind: 'object',
    fields: {
      id: { t: 'string', maxChars: 128 },
      textVersion: { t: 'integer', min: 0 },
      status: { ref: 'SegmentStatus' },
      text: { t: 'string', optional: true },
      error: { t: 'string', optional: true, maxChars: 1000 },
    },
  },
  BrowserTaskSnapshot: {
    kind: 'object',
    fields: {
      taskId: { t: 'string', maxChars: 128 },
      pageSessionId: { t: 'string', maxChars: 128 },
      documentId: { t: 'string', maxChars: 128 },
      requestId: { t: 'string', maxChars: 128 },
      state: { ref: 'TaskState' },
      segments: { array: { ref: 'BrowserSegmentResult' } },
      nextCursor: { t: 'string', maxChars: 256 },
    },
  },
  BrowserTaskCancelled: {
    kind: 'object',
    fields: { taskId: { t: 'string', maxChars: 128 }, state: { const: 'cancelled' } },
  },
  BrowserRevision: { kind: 'object', fields: { configRevision: { t: 'string', maxChars: 128 } } },
} as const;

export type SchemaTypeName =
  | 'ErrorBody'
  | 'ErrorDetail'
  | 'BrowserCapabilities'
  | 'SettingsKind'
  | 'BrowserSettingsSnapshot'
  | 'PatchKind'
  | 'PatchOperation'
  | 'SecretOperation'
  | 'BrowserSettingsPatch'
  | 'BrowserMutationResult'
  | 'BrowserSegmentInput'
  | 'BrowserTranslationRequest'
  | 'BrowserTaskAccepted'
  | 'TaskState'
  | 'SegmentStatus'
  | 'BrowserSegmentResult'
  | 'BrowserTaskSnapshot'
  | 'BrowserTaskCancelled'
  | 'BrowserRevision';
