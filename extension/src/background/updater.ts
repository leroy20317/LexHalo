import type {
  ExtensionUpdateAction,
  ExtensionUpdateInfo,
  ExtensionUpdateStatus,
  Failure,
} from '../shared/messages';

export const GITHUB_RELEASES_PAGE_URL = 'https://github.com/leroy20317/LexHalo/releases/latest';
export const GITHUB_RELEASES_API_URL =
  'https://api.github.com/repos/leroy20317/LexHalo/releases/latest';
export const UPDATE_CACHE_KEY = 'lexhaloExtensionUpdateCache';
export const UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000;
const UPDATE_FETCH_TIMEOUT_MS = 10_000;

let inFlightCheck: Promise<ExtensionUpdateInfo> | null = null;

export function parseVersion(raw: string): number[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split('.');
  if (parts.length === 0) return null;
  const numbers: number[] = [];
  for (const part of parts) {
    if (!part || !/^\d+$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isSafeInteger(value) || value < 0) return null;
    numbers.push(value);
  }
  return numbers;
}

export function normalizeReleaseTag(raw: string): string | null {
  const trimmed = raw.trim();
  const normalized = trimmed.replace(/^[vV]/, '');
  return parseVersion(normalized) ? normalized : null;
}

export function extractReleaseTagFromUrl(rawUrl: string): string | null {
  const withoutFragment = rawUrl.split('#', 1)[0] ?? rawUrl;
  const pathPart = withoutFragment.split('?', 1)[0] ?? withoutFragment;
  const segments = pathPart.split('/').filter(Boolean);
  for (let i = 0; i <= segments.length - 3; i += 1) {
    if (segments[i] === 'releases' && segments[i + 1] === 'tag') {
      return normalizeReleaseTag(segments[i + 2] ?? '');
    }
  }
  return null;
}

export function compareVersions(current: string, candidate: string): -1 | 0 | 1 | null {
  const currParts = parseVersion(current);
  const candParts = parseVersion(candidate);
  if (!currParts || !candParts) return null;
  const maxLen = Math.max(currParts.length, candParts.length);
  for (let i = 0; i < maxLen; i += 1) {
    const curr = currParts[i] ?? 0;
    const cand = candParts[i] ?? 0;
    if (cand > curr) return 1;
    if (cand < curr) return -1;
  }
  return 0;
}

export function buildExtensionZipUrl(version: string): string | null {
  const normalized = normalizeReleaseTag(version);
  if (!normalized) return null;
  return `https://github.com/leroy20317/LexHalo/releases/download/v${normalized}/LexHalo_${normalized}_browser.zip`;
}

export function buildReleaseTagUrl(version: string): string {
  const normalized = normalizeReleaseTag(version);
  if (!normalized) return GITHUB_RELEASES_PAGE_URL;
  return `https://github.com/leroy20317/LexHalo/releases/tag/v${normalized}`;
}

export function extensionsPageUrl(userAgent?: string): string {
  const ua = userAgent ?? globalThis.navigator?.userAgent ?? '';
  return ua.includes('Edg/') ? 'edge://extensions/' : 'chrome://extensions/';
}

export function getCurrentExtensionVersion(): string {
  try {
    const ver = chrome.runtime?.getManifest?.()?.version;
    return typeof ver === 'string' && ver.trim() ? ver.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function isValidStatus(value: unknown): value is ExtensionUpdateStatus {
  return (
    value === 'idle' || value === 'no_update' || value === 'update_available' || value === 'error'
  );
}

function isValidCachedInfo(raw: unknown): raw is ExtensionUpdateInfo {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const row = raw as Record<string, unknown>;
  return (
    isValidStatus(row.status) &&
    typeof row.currentVersion === 'string' &&
    typeof row.releaseUrl === 'string' &&
    (row.latestVersion === undefined || typeof row.latestVersion === 'string') &&
    (row.downloadUrl === undefined || typeof row.downloadUrl === 'string') &&
    (row.checkedAt === undefined || typeof row.checkedAt === 'number') &&
    (row.message === undefined || typeof row.message === 'string')
  );
}

export async function clearExtensionUpdateCache(): Promise<void> {
  inFlightCheck = null;
  try {
    await chrome.storage?.local?.remove?.(UPDATE_CACHE_KEY);
  } catch {
    // ignore storage errors
  }
}

export async function readCachedExtensionUpdate(
  currentVersion: string,
): Promise<ExtensionUpdateInfo | null> {
  try {
    const stored = await chrome.storage?.local?.get?.(UPDATE_CACHE_KEY);
    const entry = stored?.[UPDATE_CACHE_KEY];
    if (!isValidCachedInfo(entry)) return null;
    if (entry.currentVersion !== currentVersion) return null;
    return entry;
  } catch {
    return null;
  }
}

async function writeCachedExtensionUpdate(info: ExtensionUpdateInfo): Promise<void> {
  try {
    await chrome.storage?.local?.set?.({ [UPDATE_CACHE_KEY]: info });
  } catch {
    // ignore storage errors
  }
}

function errorInfo(
  currentVersion: string,
  checkedAt: number,
  message: string,
): ExtensionUpdateInfo {
  return {
    status: 'error',
    currentVersion,
    releaseUrl: GITHUB_RELEASES_PAGE_URL,
    checkedAt,
    message,
  };
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), UPDATE_FETCH_TIMEOUT_MS);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    globalThis.clearTimeout(timer);
  }
}

async function resolveLatestReleaseTag(
  fetchImpl: typeof fetch,
): Promise<{ tag: string | null; rateLimited: boolean }> {
  try {
    const headRes = await fetchWithTimeout(fetchImpl, GITHUB_RELEASES_PAGE_URL, {
      method: 'HEAD',
      redirect: 'follow',
      cache: 'no-store',
    });
    const redirectedTag = extractReleaseTagFromUrl(headRes.url || '');
    if (redirectedTag) return { tag: redirectedTag, rateLimited: false };
  } catch {
    // Fall back to REST API probe below
  }

  const apiRes = await fetchWithTimeout(fetchImpl, GITHUB_RELEASES_API_URL, {
    method: 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    cache: 'no-store',
  });
  if (apiRes.status === 403 || apiRes.status === 429) {
    return { tag: null, rateLimited: true };
  }
  if (!apiRes.ok) {
    return { tag: null, rateLimited: false };
  }
  const data = (await apiRes.json()) as {
    tag_name?: unknown;
    draft?: unknown;
    prerelease?: unknown;
  };
  if (data.draft === true || data.prerelease === true) {
    return { tag: null, rateLimited: false };
  }
  if (typeof data.tag_name !== 'string') {
    return { tag: null, rateLimited: false };
  }
  return { tag: normalizeReleaseTag(data.tag_name), rateLimited: false };
}

export async function checkExtensionUpdate(options?: {
  force?: boolean;
  fetchImpl?: typeof fetch;
  now?: number;
}): Promise<ExtensionUpdateInfo> {
  const force = options?.force === true;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const now = options?.now ?? Date.now();
  const currentVersion = getCurrentExtensionVersion();

  if (!force) {
    const cached = await readCachedExtensionUpdate(currentVersion);
    if (
      cached &&
      cached.status !== 'error' &&
      cached.status !== 'idle' &&
      typeof cached.checkedAt === 'number' &&
      now - cached.checkedAt < UPDATE_CHECK_TTL_MS
    ) {
      return cached;
    }
  }

  if (inFlightCheck) return inFlightCheck;

  const task = (async (): Promise<ExtensionUpdateInfo> => {
    try {
      const { tag, rateLimited } = await resolveLatestReleaseTag(fetchImpl);
      if (rateLimited) {
        return errorInfo(currentVersion, now, '更新检查请求过于频繁，请稍后重试');
      }
      if (!tag) {
        return errorInfo(currentVersion, now, '检查更新失败，请稍后重试');
      }
      const cmp = compareVersions(currentVersion, tag);
      if (cmp === null) {
        return errorInfo(currentVersion, now, '检查更新失败，请稍后重试');
      }
      const info: ExtensionUpdateInfo =
        cmp === 1
          ? {
              status: 'update_available',
              currentVersion,
              latestVersion: tag,
              downloadUrl: buildExtensionZipUrl(tag) ?? undefined,
              releaseUrl: buildReleaseTagUrl(tag),
              checkedAt: now,
              message: `发现新版本 ${tag}，下载 .zip 后拖入扩展管理页即可覆盖更新。`,
            }
          : {
              status: 'no_update',
              currentVersion,
              latestVersion: tag,
              releaseUrl: GITHUB_RELEASES_PAGE_URL,
              checkedAt: now,
              message: '当前已是最新版本',
            };
      await writeCachedExtensionUpdate(info);
      return info;
    } catch {
      return errorInfo(currentVersion, now, '检查更新失败，请检查网络连接后重试');
    }
  })();

  inFlightCheck = task;
  try {
    return await task;
  } finally {
    if (inFlightCheck === task) inFlightCheck = null;
  }
}

export async function getExtensionUpdateStatus(options?: {
  refreshIfStale?: boolean;
}): Promise<ExtensionUpdateInfo> {
  const currentVersion = getCurrentExtensionVersion();
  const cached = await readCachedExtensionUpdate(currentVersion);
  const now = Date.now();
  if (
    cached &&
    cached.status !== 'error' &&
    cached.status !== 'idle' &&
    typeof cached.checkedAt === 'number' &&
    now - cached.checkedAt < UPDATE_CHECK_TTL_MS
  ) {
    return cached;
  }
  if (options?.refreshIfStale === false) {
    return {
      status: 'idle',
      currentVersion,
      releaseUrl: GITHUB_RELEASES_PAGE_URL,
    };
  }
  const checked = await checkExtensionUpdate({ force: false, now });
  if (checked.status === 'error') {
    return {
      status: 'idle',
      currentVersion,
      releaseUrl: GITHUB_RELEASES_PAGE_URL,
    };
  }
  return checked;
}

export async function openExtensionUpdateAction(
  action: ExtensionUpdateAction,
  version?: string,
): Promise<{ ok: true; openedUrl: string } | Failure> {
  const currentVersion = getCurrentExtensionVersion();
  const cached = await readCachedExtensionUpdate(currentVersion);
  const resolvedVersion =
    (version ? normalizeReleaseTag(version) : null) ??
    (cached?.latestVersion ? normalizeReleaseTag(cached.latestVersion) : null);

  if (action === 'extensions') {
    const url = extensionsPageUrl();
    await chrome.tabs.create({ url, active: true });
    return { ok: true, openedUrl: url };
  }

  if (action === 'release') {
    const url = resolvedVersion ? buildReleaseTagUrl(resolvedVersion) : GITHUB_RELEASES_PAGE_URL;
    await chrome.tabs.create({ url, active: true });
    return { ok: true, openedUrl: url };
  }

  const downloadUrl = resolvedVersion ? buildExtensionZipUrl(resolvedVersion) : null;
  if (!downloadUrl) {
    return {
      ok: false,
      code: 'bad_request',
      message: '未找到可用的更新包版本，请先检查更新',
    };
  }

  if (action === 'download') {
    await chrome.tabs.create({ url: downloadUrl, active: true });
    return { ok: true, openedUrl: downloadUrl };
  }

  await chrome.tabs.create({ url: downloadUrl, active: false });
  const extUrl = extensionsPageUrl();
  await chrome.tabs.create({ url: extUrl, active: true });
  return { ok: true, openedUrl: downloadUrl };
}
