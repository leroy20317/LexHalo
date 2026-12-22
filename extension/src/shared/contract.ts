/**
 * 客户端线上契约统一从 @lexhalo/browser-contract 再导出并适配页面常量。
 */

import { LIMITS } from '@lexhalo/browser-contract';
import type { ErrorBody } from '@lexhalo/browser-contract';

export {
  ENDPOINT_BASE,
  ENDPOINT_ORIGIN,
  LIMITS,
  PROTOCOL_VERSION,
  SCHEMA_TYPES,
  checkPageLimits,
  validateBrowserCapabilities,
  validateBrowserMutationResult,
  validateBrowserSettingsPatch,
  validateBrowserSettingsSnapshot,
  validateBrowserTaskAccepted,
  validateBrowserTaskSnapshot,
  validateBrowserTranslationRequest,
  validateContract,
  validateErrorBody,
} from '@lexhalo/browser-contract';

export type {
  BrowserCapabilities,
  BrowserMutationResult,
  BrowserRevision,
  BrowserSegmentInput,
  BrowserSegmentResult,
  BrowserSettingsPatch,
  BrowserSettingsSnapshot,
  BrowserTaskAccepted,
  BrowserTaskCancelled,
  BrowserTaskSnapshot,
  BrowserTranslationRequest,
  ErrorBody,
  ErrorDetail,
  JsonObject,
  JsonValue,
  PatchKind,
  PatchOperation,
  SchemaTypeName,
  SecretOperation,
  SegmentStatus,
  SettingsKind,
  TaskState,
  ValidationFailure,
  ValidationResult,
} from '@lexhalo/browser-contract';

export type BrowserErrorBody = ErrorBody;

export const MAX_SEGMENT_CHARS = LIMITS.maxSegmentChars;
export const MAX_REQUEST_BYTES = LIMITS.maxRequestBytes;
export const MAX_PAGE_SEGMENTS = LIMITS.maxPageSegments;
export const MAX_PAGE_CHARS = LIMITS.maxPageChars;
export const MAX_ACTIVE_PAGE_BATCHES = LIMITS.maxActivePageBatches;
