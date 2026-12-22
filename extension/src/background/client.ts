import { ENDPOINT_BASE, PROTOCOL_VERSION } from '../shared/contract';
import type { BrowserCapabilities } from '../shared/contract';
import type { ConnectionStatus } from '../shared/messages';
import { isRecord, parseCapabilities, parseErrorBody } from '../shared/validate';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

/** 仅允许固定相对路径，调用方不能指定 URL。 */
const PATH_ALLOWLIST =
  /^\/(capabilities|settings|settings\/revision|mutations\/[A-Za-z0-9_-]{1,128}|selection|image-ocr|translation|provider-test|tasks\/[A-Za-z0-9_.-]{1,128}|tasks\/[A-Za-z0-9_.-]{1,128}\/cancel)(\?[A-Za-z0-9_.~%=&-]{0,600})?$/;

export class ClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly currentRevision?: string,
  ) {
    super(message);
  }
}

export async function initStorageAccess(): Promise<void> {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
}

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PATCH';
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface ApiResponse {
  status: number;
  json: unknown;
}

export async function api(path: string, options: ApiOptions = {}): Promise<ApiResponse> {
  if (!PATH_ALLOWLIST.test(path)) throw new ClientError('bad_path', '不支持的接口路径', 0);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (
    typeof chrome !== 'undefined' &&
    typeof chrome.runtime?.id === 'string' &&
    chrome.runtime.id
  ) {
    headers['X-LexHalo-Extension-Id'] = chrome.runtime.id;
  }
  let payload: string | undefined;
  if (options.body !== undefined) {
    payload = JSON.stringify(options.body);
    headers['Content-Type'] = 'application/json';
  }
  Object.assign(headers, options.headers);
  let response: Response;
  try {
    response = await fetch(`${ENDPOINT_BASE}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: payload,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal,
    });
  } catch {
    throw new ClientError('offline', '无法连接 LexHalo 客户端', 0);
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 304) return { status: 304, json: null };
  const text = await response.text();
  if (text.length > MAX_RESPONSE_BYTES)
    throw new ClientError('response_too_large', '客户端响应超过限额', response.status);
  let json: unknown = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      throw new ClientError('bad_response', '客户端返回了无法解析的内容', response.status);
    }
  }
  if (!response.ok) {
    const error = parseErrorBody(json);
    if (response.status === 404) {
      throw new ClientError(
        'not_found',
        '当前桌面客户端未提供浏览器接口，请更新并重启 LexHalo 客户端。',
        404,
        error?.currentRevision,
      );
    }
    throw new ClientError(
      error?.code ?? `http_${response.status}`,
      error?.message ?? `客户端返回状态 ${response.status}`,
      response.status,
      error?.currentRevision,
    );
  }
  return { status: response.status, json };
}

const WRITE_SCOPE = /(settings|config)[^a-z]*(write|edit|manage)/i;
const TRANSLATE_SCOPE = /(translat|task)/i;

export function scopeFlags(scopes: string[]): { canWriteSettings: boolean; canTranslate: boolean } {
  return {
    canWriteSettings: scopes.some((scope) => WRITE_SCOPE.test(scope)),
    canTranslate: scopes.some((scope) => TRANSLATE_SCOPE.test(scope)),
  };
}

export function statusFromCapabilities(caps: BrowserCapabilities): ConnectionStatus {
  if (caps.protocolVersion !== PROTOCOL_VERSION) {
    return {
      phase: 'incompatible',
      message: `客户端协议版本 ${caps.protocolVersion} 与插件不兼容，请更新客户端或插件`,
      clientVersion: caps.clientVersion,
      canWriteSettings: false,
      canTranslate: false,
    };
  }
  return {
    phase: 'connected',
    message: '已连接',
    clientVersion: caps.clientVersion,
    connectionId: caps.connectionId,
    scopes: caps.scopes,
    configRevision: caps.configRevision,
    ...scopeFlags(caps.scopes),
  };
}

const NONE = { canWriteSettings: false, canTranslate: false };

export async function checkConnection(): Promise<ConnectionStatus> {
  try {
    const { json } = await api('/capabilities');
    const caps = parseCapabilities(json);
    if (!caps) return { phase: 'error', message: '客户端返回的能力信息无效', ...NONE };
    return statusFromCapabilities(caps);
  } catch (error) {
    if (error instanceof ClientError) {
      if (error.code === 'offline') {
        return {
          phase: 'offline',
          message: '客户端未运行，或未开启浏览器插件连接',
          ...NONE,
        };
      }
      if (error.status === 403) {
        return {
          phase: 'forbidden',
          message: error.message || '请在 LexHalo 客户端开启浏览器插件连接',
          ...NONE,
        };
      }
      return { phase: 'error', message: error.message, ...NONE };
    }
    return { phase: 'error', message: '连接检查失败', ...NONE };
  }
}

export function isClientError(value: unknown): value is ClientError {
  return value instanceof ClientError;
}

export { isRecord };
