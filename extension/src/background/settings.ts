import { LIMITS, validateBrowserSettingsPatch } from '../shared/contract';
import type {
  BrowserMutationResult,
  BrowserSettingsPatch,
  BrowserSettingsSnapshot,
  SettingsKind,
} from '../shared/contract';
import type { ConnectionStatus, Failure, SummaryState } from '../shared/messages';
import { isRevision, parseMutation, parseSettings, isRecord } from '../shared/validate';
import { ClientError, api, checkConnection } from './client';
import { cachePrefs, loadCachedPrefs } from './prefs';
import { buildSummary } from './summary';

const CACHE_MS = 8_000;
const CONNECTION_MS = 30_000;
const MAX_PAGES = 10;
const PAGE_LIMIT = LIMITS.maxSettingsPageLimit;

let snapshotCache: { at: number; value: BrowserSettingsSnapshot } | null = null;
let connectionCache: { at: number; value: ConnectionStatus } | null = null;
let lastRevisionCheck = 0;

export function invalidateCaches(): void {
  snapshotCache = null;
  connectionCache = null;
}

export function toFailure(error: unknown): Failure {
  if (error instanceof ClientError) {
    return {
      ok: false,
      code: error.code,
      message: error.message,
      status: error.status,
      ...(error.currentRevision ? { currentRevision: error.currentRevision } : {}),
    };
  }
  return { ok: false, code: 'internal', message: '操作失败' };
}

export async function getConnection(maxAge = CONNECTION_MS): Promise<ConnectionStatus> {
  if (
    connectionCache &&
    connectionCache.value.phase === 'connected' &&
    Date.now() - connectionCache.at < maxAge
  ) {
    return connectionCache.value;
  }
  const value = await checkConnection();
  connectionCache = value.phase === 'connected' ? { at: Date.now(), value } : null;
  if (value.phase !== 'connected') snapshotCache = null;
  return value;
}

export async function fetchSettingsPage(
  kind: SettingsKind,
  cursor?: string,
  limit?: number,
): Promise<BrowserSettingsSnapshot> {
  const query = new URLSearchParams({ kind });
  if (cursor) query.set('cursor', cursor);
  if (limit) query.set('limit', String(limit));
  const { json } = await api(`/settings?${query.toString()}`);
  const parsed = parseSettings(json);
  if (!parsed) throw new ClientError('bad_response', '客户端返回的配置格式无效', 200);
  return parsed;
}

/** 跟随游标聚合共享配置目录；页数有界，修订变化时重新读取一次。 */
export async function loadAllSettings(): Promise<BrowserSettingsSnapshot> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let merged = await fetchSettingsPage('all', undefined, PAGE_LIMIT);
    let cursor = merged.nextCursor;
    let restart = false;
    for (let page = 1; cursor && page < MAX_PAGES; page += 1) {
      const next = await fetchSettingsPage('all', cursor, PAGE_LIMIT);
      if (next.configRevision !== merged.configRevision) {
        restart = true;
        break;
      }
      merged = {
        ...merged,
        providers: [...merged.providers, ...next.providers],
        experts: [...merged.experts, ...next.experts],
        glossaries: [...merged.glossaries, ...next.glossaries],
        translatePrefs: Object.keys(next.translatePrefs).length
          ? next.translatePrefs
          : merged.translatePrefs,
        scenePrefs: Object.keys(next.scenePrefs).length ? next.scenePrefs : merged.scenePrefs,
        browserPrefs: next.browserPrefs ?? merged.browserPrefs,
      };
      cursor = next.nextCursor;
    }
    if (!restart) {
      const { nextCursor: _unused, ...rest } = merged;
      void _unused;
      const snapshot = await cachePrefs(rest);
      snapshotCache = { at: Date.now(), value: snapshot };
      return snapshot;
    }
  }
  throw new ClientError('revision_conflict', '配置在读取期间发生变化，请重试', 409);
}

export async function getSnapshot(): Promise<BrowserSettingsSnapshot> {
  if (snapshotCache && Date.now() - snapshotCache.at < CACHE_MS) return snapshotCache.value;
  return loadAllSettings();
}

export async function getSummary(): Promise<SummaryState> {
  const prefs = await loadCachedPrefs();
  const connection = await getConnection();
  if (connection.phase !== 'connected') return buildSummary(null, connection, prefs);
  try {
    return buildSummary(await getSnapshot(), connection, prefs);
  } catch (error) {
    const failure = toFailure(error);
    const status: ConnectionStatus =
      failure.code === 'offline'
        ? { ...connection, phase: 'offline', message: '客户端未运行，或本机接口未开启' }
        : { ...connection, phase: 'error', message: failure.message };
    return buildSummary(null, status, prefs);
  }
}

const MUTATION_ID = /^[A-Za-z0-9_-]{8,128}$/;
const ENTITY_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_PATCH_BYTES = 60 * 1024;

export function validatePatch(patch: unknown): patch is BrowserSettingsPatch {
  if (!validateBrowserSettingsPatch(patch).ok || !isRecord(patch)) return false;
  if (typeof patch.mutationId !== 'string' || !MUTATION_ID.test(patch.mutationId)) return false;
  if (patch.id !== undefined && (typeof patch.id !== 'string' || !ENTITY_ID.test(patch.id)))
    return false;
  if (patch.secretOperations !== undefined) {
    if (!isRecord(patch.secretOperations)) return false;
    for (const [field, op] of Object.entries(patch.secretOperations)) {
      if (
        !/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(field) ||
        !['keep', 'set', 'clear'].includes(String(op))
      )
        return false;
    }
  }
  return new TextEncoder().encode(JSON.stringify(patch)).byteLength <= MAX_PATCH_BYTES;
}

export type PatchOutcome = { ok: true; result: BrowserMutationResult } | Failure;

export async function applyPatch(
  patch: BrowserSettingsPatch,
  baseRevision: string,
): Promise<PatchOutcome> {
  if (!isRevision(baseRevision))
    return { ok: false, code: 'precondition_required', message: '缺少有效的配置修订' };
  const connection = await getConnection();
  if (connection.phase !== 'connected')
    return { ok: false, code: 'not_connected', message: connection.message };
  if (!connection.canWriteSettings) {
    return { ok: false, code: 'forbidden_scope', message: '当前连接没有共享配置写入授权' };
  }
  try {
    const { json } = await api('/settings', {
      method: 'PATCH',
      headers: { 'If-Match': `"${baseRevision}"` },
      body: patch,
    });
    const result = parseMutation(json);
    if (!result) return { ok: false, code: 'bad_response', message: '客户端返回的保存结果无效' };
    invalidateCaches();
    return { ok: true, result };
  } catch (error) {
    if (error instanceof ClientError && error.code === 'offline') {
      return resolveUncertain(patch.mutationId);
    }
    return toFailure(error);
  }
}

async function resolveUncertain(mutationId: string): Promise<PatchOutcome> {
  try {
    const { json } = await api(`/mutations/${mutationId}`);
    const result = parseMutation(json);
    if (result) {
      invalidateCaches();
      return { ok: true, result };
    }
  } catch (error) {
    if (error instanceof ClientError && error.status === 404) {
      return { ok: false, code: 'not_applied', message: '客户端未收到此次修改，可再次保存' };
    }
  }
  return {
    ok: false,
    code: 'indeterminate',
    message: '无法确认修改是否已保存，请重新连接后读取最新配置确认',
  };
}

export type RevisionOutcome =
  { ok: true; changed: boolean; configRevision: string; throttled?: boolean } | Failure;

export async function checkRevision(known: string): Promise<RevisionOutcome> {
  const now = Date.now();
  if (now - lastRevisionCheck < 1_000)
    return { ok: true, changed: false, configRevision: known, throttled: true };
  lastRevisionCheck = now;
  try {
    const { status, json } = await api('/settings/revision', {
      headers: { 'If-None-Match': `"${known}"` },
    });
    if (status === 304) return { ok: true, changed: false, configRevision: known };
    if (isRecord(json) && isRevision(json.configRevision)) {
      if (json.configRevision !== known) invalidateCaches();
      return {
        ok: true,
        changed: json.configRevision !== known,
        configRevision: json.configRevision,
      };
    }
    return { ok: false, code: 'bad_response', message: '客户端返回的修订无效' };
  } catch (error) {
    return toFailure(error);
  }
}
