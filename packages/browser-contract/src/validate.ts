import { LIMITS, SCHEMA_TYPES } from './generated';
import type { SchemaTypeName } from './generated';

export interface ValidationFailure {
  ok: false;
  path: string;
  message: string;
}
export type ValidationResult<T> = { ok: true; value: T } | ValidationFailure;

interface FieldSpec {
  t?: string;
  ref?: string;
  const?: unknown;
  array?: FieldSpec;
  record?: FieldSpec;
  optional?: boolean;
  maxChars?: number;
  minChars?: number;
  maxItems?: number;
  minItems?: number;
  min?: number;
}

interface TypeDef {
  kind: 'object' | 'enum';
  values?: readonly string[];
  fields?: Record<string, FieldSpec>;
}

const types = SCHEMA_TYPES as unknown as Record<string, TypeDef>;
const MAX_JSON_DEPTH = 32;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonValue(value: unknown, depth: number): boolean {
  if (depth > MAX_JSON_DEPTH) return false;
  if (value === null) return true;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return true;
    case 'number':
      return Number.isFinite(value);
    case 'object':
      if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1));
      return Object.values(value as Record<string, unknown>).every((item) =>
        isJsonValue(item, depth + 1),
      );
    default:
      return false;
  }
}

function check(spec: FieldSpec, value: unknown, path: string): string | undefined {
  if (spec.ref) return checkType(spec.ref, value, path);
  if (spec.const !== undefined) {
    return value === spec.const ? undefined : `${path} 取值无效`;
  }
  if (spec.array) {
    if (!Array.isArray(value)) return `${path} 必须为数组`;
    if (spec.maxItems !== undefined && value.length > spec.maxItems) return `${path} 数量超限`;
    if (spec.minItems !== undefined && value.length < spec.minItems) return `${path} 数量不足`;
    for (let i = 0; i < value.length; i += 1) {
      const message = check(spec.array, value[i], `${path}[${i}]`);
      if (message) return message;
    }
    return undefined;
  }
  if (spec.record) {
    if (!isPlainObject(value)) return `${path} 必须为对象`;
    for (const [key, item] of Object.entries(value)) {
      if (key.length > 64) return `${path} 键过长`;
      const message = check(spec.record, item, `${path}.${key}`);
      if (message) return message;
    }
    return undefined;
  }
  switch (spec.t) {
    case 'string': {
      if (typeof value !== 'string') return `${path} 必须为字符串`;
      const length = [...value].length;
      if (spec.maxChars !== undefined && length > spec.maxChars) return `${path} 过长`;
      if (spec.minChars !== undefined && length < spec.minChars) return `${path} 过短`;
      return undefined;
    }
    case 'integer':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) return `${path} 必须为整数`;
      if (spec.min !== undefined && value < spec.min) return `${path} 取值无效`;
      return undefined;
    case 'boolean':
      return typeof value === 'boolean' ? undefined : `${path} 必须为布尔值`;
    case 'JsonValue':
      return isJsonValue(value, 0) ? undefined : `${path} 必须为 JSON 值`;
    case 'JsonObject':
      return isPlainObject(value) && isJsonValue(value, 0) ? undefined : `${path} 必须为 JSON 对象`;
    default:
      return `${path} 类型未知`;
  }
}

function checkType(name: string, value: unknown, path: string): string | undefined {
  const def = types[name];
  if (!def) return `${path} 类型未知`;
  if (def.kind === 'enum') {
    return typeof value === 'string' && def.values?.includes(value)
      ? undefined
      : `${path} 取值无效`;
  }
  if (!isPlainObject(value)) return `${path} 必须为对象`;
  const fields = def.fields ?? {};
  for (const key of Object.keys(value)) {
    if (!(key in fields)) return `${path}.${key} 不是已知字段`;
  }
  for (const [key, spec] of Object.entries(fields)) {
    const item = value[key];
    if (item === undefined) {
      if (!spec.optional) return `${path}.${key} 缺失`;
      continue;
    }
    const message = check(spec, item, `${path}.${key}`);
    if (message) return message;
  }
  return undefined;
}

/** 按 schema 校验未知输入；拒绝未知字段，不修改输入。 */
export function validateContract<T>(name: SchemaTypeName, value: unknown): ValidationResult<T> {
  const message = checkType(name, value, name);
  if (message) return { ok: false, path: name, message };
  return { ok: true, value: value as T };
}

export const validateBrowserCapabilities = (value: unknown) =>
  validateContract<import('./generated').BrowserCapabilities>('BrowserCapabilities', value);
export const validateBrowserSettingsSnapshot = (value: unknown) =>
  validateContract<import('./generated').BrowserSettingsSnapshot>('BrowserSettingsSnapshot', value);
export const validateBrowserSettingsPatch = (value: unknown) =>
  validateContract<import('./generated').BrowserSettingsPatch>('BrowserSettingsPatch', value);
export const validateBrowserMutationResult = (value: unknown) =>
  validateContract<import('./generated').BrowserMutationResult>('BrowserMutationResult', value);
export const validateBrowserTranslationRequest = (value: unknown) =>
  validateContract<import('./generated').BrowserTranslationRequest>(
    'BrowserTranslationRequest',
    value,
  );
export const validateBrowserTaskAccepted = (value: unknown) =>
  validateContract<import('./generated').BrowserTaskAccepted>('BrowserTaskAccepted', value);
export const validateBrowserTaskSnapshot = (value: unknown) =>
  validateContract<import('./generated').BrowserTaskSnapshot>('BrowserTaskSnapshot', value);
export const validateErrorBody = (value: unknown) =>
  validateContract<import('./generated').ErrorBody>('ErrorBody', value);

/** 页面批次限额检查：段数与总字符数（Unicode 字符口径）。 */
export function checkPageLimits(segments: { text: string }[]): string | undefined {
  if (segments.length > LIMITS.maxPageSegments) return '段数超过每页上限';
  let total = 0;
  for (const segment of segments) total += [...segment.text].length;
  return total > LIMITS.maxPageChars ? '字符数超过每页上限' : undefined;
}
