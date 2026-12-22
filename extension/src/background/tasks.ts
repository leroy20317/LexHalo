import { MAX_ACTIVE_PAGE_BATCHES, MAX_REQUEST_BYTES, MAX_SEGMENT_CHARS } from '../shared/contract';
import type { BrowserTaskSnapshot, BrowserTranslationRequest } from '../shared/contract';
import type { CreateRequestPayload, Failure, TaskOverrides } from '../shared/messages';
import { isRecord, parseAccepted, parseTask } from '../shared/validate';
import { ClientError, api } from './client';
import type { SenderIdentity } from './guard';
import { composeOverrides, loadPrefs } from './prefs';
import { getConnection, getSnapshot, toFailure } from './settings';
import { resolveTask } from './summary';

type ContentIdentity = Extract<SenderIdentity, { role: 'content' }>;

export interface TaskRecord {
  tabId: number;
  frameId: number;
  documentId: string;
  pageSessionId: string;
  requestId: string;
  kind: 'selection' | 'page';
  createdAt: number;
  active: boolean;
}

const REGISTRY_KEY = 'taskRegistry';
const TTL_MS = 30 * 60 * 1000;
const MAX_RECORDS = 200;
const GLOBAL_ACTIVE_LIMIT = 4;
const SELECTION_ACTIVE_LIMIT = 2;

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SEGMENT_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const TASK_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const CURSOR_RE = /^[A-Za-z0-9_.~%=-]{1,512}$/;
const MAX_PAGE_BATCH_SEGMENTS = 100;

let chain: Promise<unknown> = Promise.resolve();

/** 串行化注册表读改写，避免休眠恢复与并发消息互相覆盖。 */
function locked<T>(work: () => Promise<T>): Promise<T> {
  const next = chain.then(work, work);
  chain = next.catch(() => undefined);
  return next;
}

async function readRegistry(): Promise<Record<string, TaskRecord>> {
  const stored = await chrome.storage.session.get(REGISTRY_KEY);
  const value = stored[REGISTRY_KEY];
  return isRecord(value) ? (value as Record<string, TaskRecord>) : {};
}

async function writeRegistry(registry: Record<string, TaskRecord>): Promise<void> {
  const now = Date.now();
  const entries = Object.entries(registry)
    .filter(([, rec]) => now - rec.createdAt < TTL_MS)
    .sort((a, b) => b[1].createdAt - a[1].createdAt)
    .slice(0, MAX_RECORDS);
  await chrome.storage.session.set({ [REGISTRY_KEY]: Object.fromEntries(entries) });
}

function same(rec: TaskRecord, identity: ContentIdentity): boolean {
  return (
    rec.tabId === identity.tabId &&
    rec.frameId === identity.frameId &&
    rec.documentId === identity.documentId
  );
}

export function validateCreate(payload: unknown): payload is CreateRequestPayload {
  if (!isRecord(payload)) return false;
  if (payload.kind !== 'selection' && payload.kind !== 'page') return false;
  if (typeof payload.requestId !== 'string' || !ID_RE.test(payload.requestId)) return false;
  if (typeof payload.pageSessionId !== 'string' || !ID_RE.test(payload.pageSessionId)) return false;
  if (!isRecord(payload.overrides)) return false;
  const { sourceLang, targetLang, instanceId, expertId, glossaryIds } = payload.overrides;
  for (const value of [sourceLang, targetLang, instanceId, expertId]) {
    if (value !== undefined && (typeof value !== 'string' || value.length > 128)) return false;
  }
  if (glossaryIds !== undefined) {
    if (!Array.isArray(glossaryIds) || glossaryIds.length > 50) return false;
    if (!glossaryIds.every((id) => typeof id === 'string' && id.length <= 128)) return false;
  }
  if (
    payload.context !== undefined &&
    (typeof payload.context !== 'string' || [...payload.context].length > 1200)
  ) {
    return false;
  }
  if (!Array.isArray(payload.segments) || payload.segments.length === 0) return false;
  const limit = payload.kind === 'selection' ? 1 : MAX_PAGE_BATCH_SEGMENTS;
  if (payload.segments.length > limit) return false;
  const seen = new Set<string>();
  for (const segment of payload.segments) {
    if (!isRecord(segment)) return false;
    if (typeof segment.id !== 'string' || !SEGMENT_ID_RE.test(segment.id) || seen.has(segment.id))
      return false;
    seen.add(segment.id);
    if (typeof segment.text !== 'string' || segment.text.trim().length === 0) return false;
    if ([...segment.text].length > MAX_SEGMENT_CHARS) return false;
    if (!Number.isInteger(segment.textVersion) || (segment.textVersion as number) < 0) return false;
  }
  return true;
}

export function requestBytes(request: BrowserTranslationRequest): number {
  return new TextEncoder().encode(JSON.stringify(request)).byteLength;
}

export async function createTask(
  identity: ContentIdentity,
  payload: unknown,
): Promise<Failure | { ok: true; taskId: string; requestId: string; pageSessionId: string }> {
  if (!validateCreate(payload))
    return { ok: false, code: 'bad_request', message: '翻译请求格式无效' };
  const connection = await getConnection();
  if (connection.phase !== 'connected')
    return { ok: false, code: 'not_connected', message: connection.message };
  if (!connection.canTranslate)
    return { ok: false, code: 'forbidden_scope', message: '当前连接没有翻译授权' };

  let resolved;
  let privacyMask: boolean;
  try {
    const prefs = await loadPrefs();
    privacyMask = prefs.behavior.privacyMask;
    const host = new URL(identity.url).hostname;
    const composed = composeOverrides(
      prefs,
      host,
      payload.kind === 'page' ? 'page' : 'selection',
      payload.overrides as TaskOverrides,
    );
    resolved = resolveTask(await getSnapshot(), composed);
  } catch (error) {
    return toFailure(error);
  }
  if (!resolved) return { ok: false, code: 'no_provider', message: '客户端没有可用的翻译服务实例' };

  const context =
    typeof payload.context === 'string' && payload.context.trim()
      ? payload.context.trim()
      : undefined;
  const request: BrowserTranslationRequest = {
    requestId: payload.requestId,
    pageSessionId: payload.pageSessionId,
    documentId: identity.documentId,
    tabId: identity.tabId,
    frameId: identity.frameId,
    sourceLang: resolved.sourceLang,
    targetLang: resolved.targetLang,
    instanceId: resolved.instanceId,
    ...(resolved.expertId ? { expertId: resolved.expertId } : {}),
    glossaryIds: resolved.glossaryIds,
    ...(context ? { context } : {}),
    ...(privacyMask ? { privacyMask: true } : {}),
    segments: payload.segments.map((s) => ({ id: s.id, text: s.text, textVersion: s.textVersion })),
  };
  if (requestBytes(request) > MAX_REQUEST_BYTES) {
    return { ok: false, code: 'bad_request', message: '单次请求超过 64 KiB，请缩小范围' };
  }

  const reserved = await locked(async () => {
    const registry = await readRegistry();
    for (const [taskId, rec] of Object.entries(registry)) {
      if (rec.requestId === payload.requestId && same(rec, identity)) {
        return taskId.startsWith('pending:') ? { busy: true as const } : { existing: taskId, rec };
      }
    }
    const active = Object.values(registry).filter((rec) => rec.active);
    if (active.length >= GLOBAL_ACTIVE_LIMIT) return { busy: true as const };
    if (payload.kind === 'page') {
      const pageActive = active.filter(
        (rec) => rec.kind === 'page' && rec.tabId === identity.tabId,
      );
      if (pageActive.length >= MAX_ACTIVE_PAGE_BATCHES) return { busy: true as const };
    } else {
      const selectionActive = active.filter(
        (rec) => rec.kind === 'selection' && rec.documentId === identity.documentId,
      );
      if (selectionActive.length >= SELECTION_ACTIVE_LIMIT) return { busy: true as const };
    }
    // 先占位，避免并发请求越过限额。
    const placeholder = `pending:${payload.requestId}`;
    registry[placeholder] = {
      tabId: identity.tabId,
      frameId: identity.frameId,
      documentId: identity.documentId,
      pageSessionId: payload.pageSessionId,
      requestId: payload.requestId,
      kind: payload.kind,
      createdAt: Date.now(),
      active: true,
    };
    await writeRegistry(registry);
    return { placeholder };
  });

  if ('existing' in reserved && reserved.existing) {
    return {
      ok: true,
      taskId: reserved.existing,
      requestId: payload.requestId,
      pageSessionId: payload.pageSessionId,
    };
  }
  if ('busy' in reserved)
    return { ok: false, code: 'busy', message: '当前翻译批次已达上限，稍后自动继续' };
  const placeholder = (reserved as { placeholder: string }).placeholder;

  const release = async (taskId?: string): Promise<void> => {
    await locked(async () => {
      const registry = await readRegistry();
      const rec = registry[placeholder];
      delete registry[placeholder];
      if (taskId && rec) registry[taskId] = rec;
      await writeRegistry(registry);
    });
  };

  try {
    const { json } = await api('/translation', { method: 'POST', body: request });
    const accepted = parseAccepted(json);
    if (
      !accepted ||
      accepted.requestId !== payload.requestId ||
      accepted.pageSessionId !== payload.pageSessionId
    ) {
      await release();
      return { ok: false, code: 'bad_response', message: '客户端返回的任务信息无效' };
    }
    await release(accepted.taskId);
    return {
      ok: true,
      taskId: accepted.taskId,
      requestId: accepted.requestId,
      pageSessionId: accepted.pageSessionId,
    };
  } catch (error) {
    await release();
    const failure = toFailure(error);
    if (failure.code === 'offline') {
      return {
        ok: false,
        code: 'indeterminate',
        message: '无法确认客户端是否已受理，请检查客户端后手动重试',
      };
    }
    return failure;
  }
}

async function lookup(identity: ContentIdentity, taskId: string): Promise<TaskRecord | null> {
  if (!TASK_ID_RE.test(taskId)) return null;
  const registry = await locked(readRegistry);
  const rec = registry[taskId];
  return rec && same(rec, identity) ? rec : null;
}

async function markInactive(taskId: string): Promise<void> {
  await locked(async () => {
    const registry = await readRegistry();
    const rec = registry[taskId];
    if (rec && rec.active) {
      rec.active = false;
      await writeRegistry(registry);
    }
  });
}

export async function pollTask(
  identity: ContentIdentity,
  taskId: string,
  afterCursor?: string,
): Promise<Failure | { ok: true; snapshot: BrowserTaskSnapshot }> {
  const rec = await lookup(identity, taskId);
  if (!rec) return { ok: false, code: 'stale', message: '任务不属于当前页面或已过期' };
  if (afterCursor !== undefined && !CURSOR_RE.test(afterCursor)) {
    return { ok: false, code: 'bad_request', message: '游标无效' };
  }
  const query = afterCursor ? `?afterCursor=${encodeURIComponent(afterCursor)}` : '';
  try {
    const { json } = await api(`/tasks/${taskId}${query}`);
    const snapshot = parseTask(json);
    if (
      !snapshot ||
      snapshot.taskId !== taskId ||
      snapshot.documentId !== rec.documentId ||
      snapshot.pageSessionId !== rec.pageSessionId
    ) {
      return { ok: false, code: 'bad_response', message: '客户端返回的任务结果无效' };
    }
    if (snapshot.state === 'done' || snapshot.state === 'error' || snapshot.state === 'cancelled') {
      await markInactive(taskId);
    }
    return { ok: true, snapshot };
  } catch (error) {
    const failure = toFailure(error);
    if (failure.status === 404 || failure.status === 410) {
      await markInactive(taskId);
      return {
        ok: false,
        code: 'expired',
        message: '任务已过期或客户端已重启，已译内容保留，需手动重新开始',
      };
    }
    return failure;
  }
}

async function cancelRemote(taskId: string): Promise<void> {
  try {
    await api(`/tasks/${taskId}/cancel`, { method: 'POST' });
  } catch (error) {
    if (!(error instanceof ClientError)) throw error;
  }
}

export async function cancelTask(
  identity: ContentIdentity,
  taskId: string,
): Promise<Failure | { ok: true }> {
  const rec = await lookup(identity, taskId);
  if (!rec) return { ok: false, code: 'stale', message: '任务不属于当前页面或已过期' };
  await markInactive(taskId);
  await cancelRemote(taskId);
  return { ok: true };
}

async function cancelWhere(predicate: (rec: TaskRecord) => boolean): Promise<void> {
  const targets = await locked(async () => {
    const registry = await readRegistry();
    const ids: string[] = [];
    for (const [taskId, rec] of Object.entries(registry)) {
      if (rec.active && predicate(rec)) {
        rec.active = false;
        if (!taskId.startsWith('pending:')) ids.push(taskId);
      }
    }
    await writeRegistry(registry);
    return ids;
  });
  await Promise.allSettled(targets.map((taskId) => cancelRemote(taskId)));
}

export function cancelTabTasks(tabId: number): Promise<void> {
  return cancelWhere((rec) => rec.tabId === tabId);
}

export function cancelAllTasks(): Promise<void> {
  return cancelWhere(() => true);
}

const INSTANCE_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export interface ProbeProviderInput {
  instanceId?: string;
  value?: import('../shared/contract').JsonObject;
  secretOperations?: Record<string, import('../shared/contract').SecretOperation>;
}

/** 用一句固定短文走真实测试接口，支持已停用服务及编辑页未保存草稿，只在设置页明确点击后调用。 */
export async function probeInstance(
  input: string | ProbeProviderInput,
): Promise<{ ok: true; text: string; latencyMs?: number } | Failure> {
  const normalized: ProbeProviderInput = typeof input === 'string' ? { instanceId: input } : input;
  const instanceId = normalized.instanceId?.trim() || undefined;
  if (instanceId && !INSTANCE_RE.test(instanceId)) {
    return { ok: false, code: 'bad_request', message: '服务标识无效' };
  }
  if (!instanceId && !normalized.value) {
    return { ok: false, code: 'bad_request', message: '缺少要测试的服务标识或草稿' };
  }
  const connection = await getConnection(0);
  if (connection.phase !== 'connected' || !connection.canTranslate) {
    return { ok: false, code: 'not_connected', message: connection.message || '尚未连接客户端' };
  }
  try {
    const body: Record<string, unknown> = {};
    if (instanceId) body.instanceId = instanceId;
    if (normalized.value) body.value = normalized.value;
    if (normalized.secretOperations) body.secretOperations = normalized.secretOperations;
    const { json } = await api('/provider-test', {
      method: 'POST',
      body,
      timeoutMs: 40_000,
    });
    const record =
      typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : null;
    if (!record) {
      return { ok: false, code: 'bad_response', message: '客户端返回的测试结果格式无效' };
    }
    if (record.ok === true) {
      const text =
        typeof record.text === 'string' && record.text.trim()
          ? record.text.trim()
          : typeof record.message === 'string' && record.message.trim()
            ? record.message.trim()
            : '连接成功';
      const latencyMs = typeof record.latencyMs === 'number' ? record.latencyMs : undefined;
      return { ok: true, text, latencyMs };
    }
    const errMsg =
      typeof record.message === 'string' && record.message.trim()
        ? record.message.trim()
        : '服务没有返回译文';
    return { ok: false, code: 'provider_error', message: errMsg };
  } catch (error) {
    return toFailure(error);
  }
}

export async function showClientSelection(text: string): Promise<Failure | { ok: true }> {
  const clean = text.trim();
  if (!clean) return { ok: false, code: 'bad_request', message: '没有可翻译的原文' };
  if ([...clean].length > MAX_SEGMENT_CHARS) {
    return { ok: false, code: 'bad_request', message: '所选原文超过单段长度上限' };
  }
  const connection = await getConnection();
  if (connection.phase !== 'connected') {
    return { ok: false, code: 'not_connected', message: connection.message };
  }
  if (!connection.canTranslate) {
    return { ok: false, code: 'forbidden_scope', message: '当前连接没有翻译授权' };
  }
  try {
    await api('/selection', { method: 'POST', body: { text: clean } });
    return { ok: true };
  } catch (error) {
    if (error instanceof ClientError && error.status === 404) {
      return {
        ok: false,
        code: 'not_found',
        message: '当前客户端还不能打开划词浮窗，请更新并重启桌面应用',
      };
    }
    return toFailure(error);
  }
}

export async function dropTabRecords(tabId: number): Promise<void> {
  await locked(async () => {
    const registry = await readRegistry();
    for (const [taskId, rec] of Object.entries(registry))
      if (rec.tabId === tabId) delete registry[taskId];
    await writeRegistry(registry);
  });
}
