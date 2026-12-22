import { MAX_REQUEST_BYTES } from '../shared/contract';
import type { BrowserTaskSnapshot } from '../shared/contract';
import { splitParagraphs } from '../shared/document-text';
import type { Failure, SummaryState, TaskOverrides } from '../shared/messages';
import { parseAccepted, parseTask } from '../shared/validate';
import { api, isClientError } from './client';
import { composeOverrides, loadPrefs } from './prefs';
import { getConnection, getSnapshot, getSummary, invalidateCaches, toFailure } from './settings';
import { resolveTask } from './summary';

const RUN_KEY = 'sideRun';
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_BATCH_PARAGRAPHS = 10;
const MAX_BATCH_TEXT_BYTES = Math.min(16 * 1024, Math.floor(MAX_REQUEST_BYTES * 0.5));

export interface SideParagraph {
  index: number;
  source: string;
  translation: string;
  status: 'idle' | 'running' | 'done' | 'error';
  error?: string;
}

export interface SideSession {
  source: 'manual' | 'selection' | 'document' | 'image';
  text: string;
  result: string;
  status: 'idle' | 'running' | 'done' | 'interrupted' | 'error';
  notice: string;
  epoch: number;
  docTitle?: string;
  providerName?: string;
  pendingCloudOcr?: boolean;
  paragraphs?: SideParagraph[];
  completedChunks?: number;
  totalChunks?: number;
}

const session: SideSession & { taskId: string; pageSessionId: string } = {
  source: 'manual',
  text: '',
  result: '',
  status: 'idle',
  notice: '',
  epoch: 0,
  taskId: '',
  pageSessionId: '',
};

let pollToken = 0;
let queue: { index: number; text: string }[][] = [];
let pendingImageDataUrl: string | null = null;
let active: {
  sourceLang: string;
  targetLang: string;
  instanceId: string;
  expertId?: string;
  glossaryIds: string[];
  privacyMask: boolean;
  pageSessionId: string;
} | null = null;

function notifyEpoch(): Promise<void> {
  return chrome.storage.session.set({ lexhaloDocumentEpoch: session.epoch }).catch(() => undefined);
}

function assembleParagraphs(paragraphs: SideParagraph[] | undefined): string {
  if (!paragraphs || paragraphs.length === 0) return '';
  return paragraphs
    .filter((item) => item.status === 'done' && item.translation.trim().length > 0)
    .map((item) => item.translation.trim())
    .join('\n\n');
}

function groupParagraphBatches(
  items: { index: number; text: string }[],
): { index: number; text: string }[][] {
  const batches: { index: number; text: string }[][] = [];
  const encoder = new TextEncoder();
  let current: { index: number; text: string }[] = [];
  let bytes = 0;

  for (const item of items) {
    const itemBytes = encoder.encode(item.text).byteLength;
    if (
      current.length > 0 &&
      (current.length >= MAX_BATCH_PARAGRAPHS || bytes + itemBytes > MAX_BATCH_TEXT_BYTES)
    ) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += itemBytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function updateProgressCounters(): void {
  const list = session.paragraphs ?? [];
  session.totalChunks = list.length;
  session.completedChunks = list.filter((item) => item.status === 'done').length;
  const assembled = assembleParagraphs(list);
  if (assembled) session.result = assembled;
}

export async function noteSideStartup(): Promise<void> {
  const stored = await chrome.storage.local.get(RUN_KEY);
  if (stored[RUN_KEY] === 'running') {
    session.status = 'interrupted';
    session.text = '';
    session.result = '';
    session.taskId = '';
    session.paragraphs = undefined;
    session.docTitle = undefined;
    session.providerName = undefined;
    session.pendingCloudOcr = false;
    session.completedChunks = undefined;
    session.totalChunks = undefined;
    pendingImageDataUrl = null;
    session.notice = '浏览器已重新启动，未完成的翻译任务已中断';
    await chrome.storage.local.set({ [RUN_KEY]: 'idle' });
  }
}

export async function openSidePanel(tabId?: number): Promise<{ ok: true } | Failure> {
  const url =
    typeof chrome.runtime?.getURL === 'function'
      ? chrome.runtime.getURL('translate.html')
      : 'translate.html';
  if (typeof chrome.tabs?.query === 'function') {
    const existing = await chrome.tabs.query({ url: `${url}*` }).catch(() => []);
    const found = existing.find((item) => typeof item.id === 'number');
    if (found && typeof found.id === 'number' && typeof chrome.tabs.update === 'function') {
      await chrome.tabs.update(found.id, { active: true });
      if (typeof found.windowId === 'number' && typeof chrome.windows?.update === 'function') {
        await chrome.windows.update(found.windowId, { focused: true }).catch(() => undefined);
      }
      return { ok: true };
    }
  }
  if (typeof chrome.tabs?.create === 'function') {
    let openerWindowId: number | undefined;
    if (typeof tabId === 'number' && typeof chrome.tabs.get === 'function') {
      const source = await chrome.tabs.get(tabId).catch(() => null);
      if (typeof source?.windowId === 'number') openerWindowId = source.windowId;
    }
    await chrome.tabs.create({
      url,
      ...(openerWindowId !== undefined ? { windowId: openerWindowId } : {}),
    });
    return { ok: true };
  }
  return { ok: false, code: 'unsupported', message: '当前浏览器不支持打开翻译页面' };
}

export async function rememberSideText(
  tabId: number,
  text: string,
): Promise<{ ok: true } | Failure> {
  pendingImageDataUrl = null;
  session.pendingCloudOcr = false;
  session.docTitle = undefined;
  session.providerName = undefined;
  session.paragraphs = undefined;
  session.completedChunks = undefined;
  session.totalChunks = undefined;
  session.source = 'selection';
  session.text = text;
  session.result = '';
  session.status = 'idle';
  session.notice = '原文来自当前选区';
  session.epoch += 1;
  const opened = await openSidePanel(tabId);
  await notifyEpoch();
  return opened;
}

export async function sideState(refresh = false): Promise<{
  ok: true;
  session: SideSession;
  summary: SummaryState;
}> {
  if (refresh) invalidateCaches();
  return {
    ok: true,
    session: {
      source: session.source,
      text: session.text,
      result: session.result,
      status: session.status,
      notice: session.notice,
      epoch: session.epoch,
      ...(session.docTitle ? { docTitle: session.docTitle } : {}),
      ...(session.providerName ? { providerName: session.providerName } : {}),
      ...(session.pendingCloudOcr ? { pendingCloudOcr: true } : {}),
      ...(session.paragraphs
        ? { paragraphs: session.paragraphs.map((item) => ({ ...item })) }
        : {}),
      ...(typeof session.completedChunks === 'number'
        ? { completedChunks: session.completedChunks }
        : {}),
      ...(typeof session.totalChunks === 'number' ? { totalChunks: session.totalChunks } : {}),
    },
    summary: await getSummary(),
  };
}

export async function loadSideText(
  text: string,
  notice: string,
): Promise<{ ok: true; session: SideSession; summary: SummaryState } | Failure> {
  const body = text.trim();
  if (!body) return { ok: false, code: 'bad_request', message: '没有可翻译的文档文字' };
  pollToken += 1;
  queue = [];
  pendingImageDataUrl = null;
  session.pendingCloudOcr = false;
  session.docTitle = undefined;
  session.providerName = undefined;
  session.paragraphs = undefined;
  session.completedChunks = undefined;
  session.totalChunks = undefined;
  session.source = 'manual';
  session.text = body;
  session.result = '';
  session.status = 'idle';
  session.notice = notice;
  session.taskId = '';
  session.epoch += 1;
  await chrome.storage.local.set({ [RUN_KEY]: 'idle' });
  const opened = await openSidePanel();
  await notifyEpoch();
  if (!opened.ok) return opened;
  return sideState();
}

export async function loadStoredDocument(
  truncated: boolean,
): Promise<{ ok: true; session: SideSession; summary: SummaryState } | Failure> {
  const stored = await chrome.storage.session.get('lexhaloDocument');
  const text = typeof stored.lexhaloDocument === 'string' ? stored.lexhaloDocument : '';
  await chrome.storage.session.remove('lexhaloDocument');
  return loadSideText(text, truncated ? '原文来自文档，只载入前 20 万字' : '原文来自文档');
}

export async function loadDocumentSession(
  title: string,
  text: string,
  truncated: boolean,
): Promise<{ ok: true; session: SideSession; summary: SummaryState } | Failure> {
  const body = text.trim();
  if (!body) return { ok: false, code: 'bad_request', message: '没有可提取的文档文字' };
  const parts = splitParagraphs(body);
  if (parts.length === 0)
    return { ok: false, code: 'bad_request', message: '没有可提取的文档文字' };

  pollToken += 1;
  queue = [];
  pendingImageDataUrl = null;
  session.pendingCloudOcr = false;
  session.source = 'document';
  session.docTitle = title.trim() || '文档阅读';
  session.providerName = undefined;
  session.text = body;
  session.result = '';
  session.status = 'idle';
  session.taskId = '';
  session.paragraphs = parts.map((source, index) => ({
    index,
    source,
    translation: '',
    status: 'idle',
  }));
  session.completedChunks = 0;
  session.totalChunks = parts.length;
  session.notice = truncated
    ? `已载入文档前 20 万字（共 ${parts.length} 段）`
    : `已载入文档，共 ${parts.length} 段`;
  session.epoch += 1;
  await chrome.storage.local.set({ [RUN_KEY]: 'idle' });
  await notifyEpoch();
  return sideState();
}

export async function stopSide(): Promise<{ ok: true }> {
  pollToken += 1;
  queue = [];
  const taskId = session.taskId;
  if (session.paragraphs) {
    for (const item of session.paragraphs) {
      if (item.status === 'running') item.status = 'idle';
    }
    updateProgressCounters();
  }
  session.status = session.result ? 'done' : 'idle';
  session.taskId = '';
  await chrome.storage.local.set({ [RUN_KEY]: 'idle' });
  if (taskId) {
    try {
      await api(`/tasks/${taskId}/cancel`, { method: 'POST' });
    } catch {
      session.notice = '已停止后续提交';
    }
  }
  return { ok: true };
}

export async function translateSide(
  text: string,
  overrides: TaskOverrides,
  sourceOverride?: SideSession['source'],
): Promise<{ ok: true; session: SideSession; summary: SummaryState } | Failure> {
  const body = text.trim();
  if (!body) return { ok: false, code: 'bad_request', message: '请输入要翻译的原文' };
  const connection = await getConnection();
  if (connection.phase !== 'connected' || !connection.canTranslate) {
    return { ok: false, code: 'not_connected', message: connection.message };
  }
  const prefs = await loadPrefs();
  const snapshot = await getSnapshot();
  const resolved = resolveTask(snapshot, composeOverrides(prefs, '', 'selection', overrides));
  if (!resolved) return { ok: false, code: 'no_provider', message: '客户端没有可用的翻译服务实例' };
  const providerRow = snapshot.providers.find((row) => row.id === resolved.instanceId);
  session.providerName =
    typeof providerRow?.name === 'string' && providerRow.name.trim()
      ? providerRow.name.trim()
      : resolved.instanceId;

  const parts = splitParagraphs(body);
  if (parts.length === 0) return { ok: false, code: 'bad_request', message: '请输入要翻译的原文' };

  pendingImageDataUrl = null;
  session.pendingCloudOcr = false;
  const paragraphs: SideParagraph[] = parts.map((source, index) => ({
    index,
    source,
    translation: '',
    status: 'idle',
  }));
  session.paragraphs = paragraphs;
  session.source =
    sourceOverride ??
    (session.source === 'document' && session.text.trim() === body
      ? 'document'
      : session.source === 'image' && session.text.trim() === body
        ? 'image'
        : session.source === 'selection' && session.text === body
          ? 'selection'
          : 'manual');
  if (session.source !== 'document') session.docTitle = undefined;
  session.text = body;
  session.result = '';
  session.completedChunks = 0;
  session.totalChunks = paragraphs.length;

  return startSideBatches(
    paragraphs.map((item) => ({ index: item.index, text: item.source })),
    resolved,
    prefs.behavior.privacyMask,
  );
}

export async function retryFailedSideParagraphs(
  overrides: TaskOverrides,
): Promise<{ ok: true; session: SideSession; summary: SummaryState } | Failure> {
  const list = session.paragraphs;
  if (!list || list.length === 0) {
    return { ok: false, code: 'bad_request', message: '当前没有可重试的失败段落' };
  }
  const failedItems = list
    .filter((item) => item.status === 'error' || item.status === 'idle')
    .map((item) => ({ index: item.index, text: item.source }));
  if (failedItems.length === 0) {
    return { ok: false, code: 'bad_request', message: '当前没有未完成或失败的段落' };
  }
  const connection = await getConnection();
  if (connection.phase !== 'connected' || !connection.canTranslate) {
    return { ok: false, code: 'not_connected', message: connection.message };
  }
  const prefs = await loadPrefs();
  const snapshot = await getSnapshot();
  const resolved = resolveTask(snapshot, composeOverrides(prefs, '', 'selection', overrides));
  if (!resolved) return { ok: false, code: 'no_provider', message: '客户端没有可用的翻译服务实例' };
  const providerRow = snapshot.providers.find((row) => row.id === resolved.instanceId);
  session.providerName =
    typeof providerRow?.name === 'string' && providerRow.name.trim()
      ? providerRow.name.trim()
      : resolved.instanceId;

  for (const item of failedItems) {
    const target = list[item.index];
    if (target) {
      target.status = 'idle';
      target.error = undefined;
    }
  }
  return startSideBatches(failedItems, resolved, prefs.behavior.privacyMask);
}

async function startSideBatches(
  items: { index: number; text: string }[],
  resolved: NonNullable<ReturnType<typeof resolveTask>>,
  privacyMask: boolean,
): Promise<{ ok: true; session: SideSession; summary: SummaryState } | Failure> {
  pollToken += 1;
  const token = pollToken;
  const requestId = `side${Date.now().toString(36)}`;
  const pageSessionId = `side-${requestId}`;
  const batches = groupParagraphBatches(items);
  queue = batches.slice(1);
  const firstBatch = batches[0] ?? [];
  const total = session.paragraphs?.length ?? items.length;

  session.status = 'running';
  session.pageSessionId = pageSessionId;
  session.notice =
    session.source === 'document'
      ? `正在翻译文档（${session.completedChunks ?? 0}/${total} 段）`
      : session.source === 'image'
        ? '图片文字已识别，正在翻译…'
        : total > 1
          ? `正在翻译（${session.completedChunks ?? 0}/${total} 段）`
          : session.source === 'selection'
            ? '原文来自当前选区'
            : '正在翻译…';
  active = {
    sourceLang: resolved.sourceLang,
    targetLang: resolved.targetLang,
    instanceId: resolved.instanceId,
    ...(resolved.expertId ? { expertId: resolved.expertId } : {}),
    glossaryIds: resolved.glossaryIds,
    privacyMask,
    pageSessionId,
  };
  await chrome.storage.local.set({ [RUN_KEY]: 'running' });
  const taskId = await postBatch(token, firstBatch);
  if (!taskId) {
    return { ok: false, code: 'bad_response', message: session.notice || '翻译请求无效' };
  }
  void watchSide(token, taskId);
  return sideState();
}

function markRunningParagraphsFailed(reason: string): void {
  if (!session.paragraphs) return;
  for (const item of session.paragraphs) {
    if (item.status === 'running') {
      item.status = 'error';
      item.error = reason;
    }
  }
  updateProgressCounters();
}

async function postBatch(
  token: number,
  batch: { index: number; text: string }[],
): Promise<string | null> {
  if (!active || token !== pollToken || batch.length === 0) return null;
  const requestId = `side${Date.now().toString(36)}p${batch[0]!.index}`;
  const batchPageSessionId = `${active.pageSessionId}-b${batch[0]!.index}`;
  if (session.paragraphs) {
    for (const item of batch) {
      const target = session.paragraphs[item.index];
      if (target) {
        target.status = 'running';
        target.error = undefined;
      }
    }
  }
  try {
    const { json } = await api('/translation', {
      method: 'POST',
      body: {
        requestId,
        pageSessionId: batchPageSessionId,
        documentId: 'sidepanel',
        tabId: 0,
        frameId: 0,
        sourceLang: active.sourceLang,
        targetLang: active.targetLang,
        instanceId: active.instanceId,
        ...(active.expertId ? { expertId: active.expertId } : {}),
        glossaryIds: active.glossaryIds,
        ...(active.privacyMask ? { privacyMask: true } : {}),
        segments: batch.map((item) => ({
          id: `side-${item.index}`,
          text: item.text,
          textVersion: 1,
        })),
      },
    });
    const accepted = parseAccepted(json);
    if (!accepted) {
      const msg = session.result ? '后续段落未提交' : '客户端返回的任务信息无效';
      markRunningParagraphsFailed(msg);
      session.status = 'error';
      session.notice = msg;
      session.taskId = '';
      queue = [];
      await chrome.storage.local.set({ [RUN_KEY]: 'idle' });
      return null;
    }
    session.taskId = accepted.taskId;
    return accepted.taskId;
  } catch (error) {
    const msg = toFailure(error).message;
    markRunningParagraphsFailed(msg);
    session.status = 'error';
    session.notice = session.result ? '后续段落未提交' : msg;
    session.taskId = '';
    queue = [];
    await chrome.storage.local.set({ [RUN_KEY]: 'idle' });
    return null;
  }
}

function applySnapshotSegments(snapshot: BrowserTaskSnapshot): void {
  const list = session.paragraphs;
  if (!list) return;
  for (const seg of snapshot.segments) {
    const match = /^side-(\d+)$/.exec(seg.id);
    if (!match) continue;
    const index = Number(match[1]);
    const target = list[index];
    if (!target) continue;
    if (seg.status === 'running') {
      target.status = 'running';
    } else if (seg.status === 'done') {
      target.status = 'done';
      target.translation = seg.text ?? '';
      target.error = undefined;
    } else if (seg.status === 'error') {
      target.status = 'error';
      target.error = seg.error || '翻译失败';
    } else if (seg.status === 'cancelled' && target.status === 'running') {
      target.status = 'idle';
    }
  }
  updateProgressCounters();
}

async function watchSide(token: number, taskId: string): Promise<void> {
  for (let step = 0; step < 180; step += 1) {
    if (token !== pollToken) return;
    await new Promise((resolve) => setTimeout(resolve, 700));
    if (token !== pollToken) return;
    try {
      const { json } = await api(`/tasks/${taskId}`);
      const snapshot = parseTask(json);
      if (!snapshot) continue;
      applySnapshotSegments(snapshot);
      if (
        snapshot.state !== 'done' &&
        snapshot.state !== 'error' &&
        snapshot.state !== 'cancelled'
      ) {
        if (session.paragraphs && session.paragraphs.length > 1) {
          session.notice = `正在翻译（${session.completedChunks ?? 0}/${session.paragraphs.length} 段）`;
        }
        continue;
      }

      if (snapshot.state === 'done' || (snapshot.state === 'error' && queue.length > 0)) {
        const next = queue.shift();
        if (next && token === pollToken) {
          if (session.paragraphs) {
            session.notice = `正在翻译（${session.completedChunks ?? 0}/${session.paragraphs.length} 段）`;
          }
          const nextId = await postBatch(token, next);
          if (!nextId) return;
          void watchSide(token, nextId);
          return;
        }
      }

      session.taskId = '';
      await chrome.storage.local.set({ [RUN_KEY]: 'idle' });
      const list = session.paragraphs ?? [];
      const failedCount = list.filter((item) => item.status === 'error').length;
      const doneCount = list.filter((item) => item.status === 'done').length;

      if (snapshot.state === 'cancelled') {
        session.status = doneCount > 0 ? 'done' : 'idle';
        session.notice = '翻译已停止';
        return;
      }
      if (failedCount > 0 && doneCount === 0) {
        session.status = 'error';
        session.notice = list.find((item) => item.error)?.error || '翻译未完成';
        return;
      }
      session.status = 'done';
      if (failedCount > 0) {
        session.notice = `已完成 ${doneCount}/${list.length} 段，另有 ${failedCount} 段失败可重试`;
      } else if (session.source === 'document') {
        session.notice = `文档翻译完成（共 ${list.length} 段）`;
      } else if (session.source === 'image') {
        session.notice = '图片文字识别与翻译完成';
      } else if (list.length > 1) {
        session.notice = `翻译完成（共 ${list.length} 段）`;
      }
      return;
    } catch {
      markRunningParagraphsFailed('无法读取翻译任务');
      session.status = 'error';
      session.notice = '无法读取翻译任务';
      await chrome.storage.local.set({ [RUN_KEY]: 'idle' });
      return;
    }
  }
  markRunningParagraphsFailed('等待翻译任务超时');
  session.status = 'error';
  session.notice = '等待翻译任务超时';
  await chrome.storage.local.set({ [RUN_KEY]: 'idle' });
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function detectMimeFromHeader(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

async function loadImageDataUrl(srcUrl: string): Promise<string> {
  if (srcUrl.startsWith('data:image/')) {
    const comma = srcUrl.indexOf(',');
    if (comma < 0) throw new Error('图片数据格式无效');
    const meta = srcUrl.slice(5, comma).toLowerCase();
    const mime = meta.split(';')[0] ?? '';
    const allowed = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'];
    if (!allowed.includes(mime)) {
      throw new Error('仅支持 PNG、JPEG 或 WebP 格式图片');
    }
    const base64Part = srcUrl.slice(comma + 1).trim();
    if (Math.ceil((base64Part.length * 3) / 4) > MAX_IMAGE_BYTES) {
      throw new Error('图片大小超过 20MiB 上限');
    }
    return mime === 'image/jpg' ? `data:image/jpeg;base64,${base64Part}` : srcUrl;
  }

  let response: Response;
  try {
    response = await fetch(srcUrl, { credentials: 'include' });
  } catch {
    throw new Error('无法下载该网页图片');
  }
  if (!response.ok) {
    throw new Error(`下载图片失败（HTTP ${response.status}）`);
  }
  const lenHeader = response.headers.get('content-length');
  if (lenHeader && Number(lenHeader) > MAX_IMAGE_BYTES) {
    throw new Error('图片大小超过 20MiB 上限');
  }
  const buf = new Uint8Array(await response.arrayBuffer());
  if (buf.byteLength === 0) throw new Error('下载到的图片为空');
  if (buf.byteLength > MAX_IMAGE_BYTES) throw new Error('图片大小超过 20MiB 上限');

  const headerType = (response.headers.get('content-type') ?? '')
    .split(';')[0]
    ?.trim()
    .toLowerCase();
  const normalizedHeader = headerType === 'image/jpg' ? 'image/jpeg' : headerType;
  const sniffed = detectMimeFromHeader(buf);
  const mime =
    sniffed ??
    (['image/png', 'image/jpeg', 'image/webp'].includes(normalizedHeader ?? '')
      ? normalizedHeader!
      : null);
  if (!mime) {
    throw new Error('仅支持识别 PNG、JPEG 或 WebP 图片');
  }
  return `data:${mime};base64,${bytesToBase64(buf)}`;
}

async function runImageOcr(
  token: number,
  imageDataUrl: string,
  confirmCloudUpload: boolean,
): Promise<{ ok: true; session: SideSession; summary: SummaryState } | Failure> {
  try {
    const { json } = await api('/image-ocr', {
      method: 'POST',
      body: { imageDataUrl, confirmCloudUpload },
      timeoutMs: 45_000,
    });
    if (token !== pollToken) return sideState();
    pendingImageDataUrl = null;
    session.pendingCloudOcr = false;

    const record = json && typeof json === 'object' ? (json as Record<string, unknown>) : {};
    const recognized = typeof record.text === 'string' ? record.text.trim() : '';
    if (!recognized) {
      session.status = 'idle';
      session.text = '';
      session.result = '';
      session.paragraphs = undefined;
      session.notice = '未在图片中识别到文字';
      session.epoch += 1;
      await notifyEpoch();
      return sideState();
    }

    session.source = 'image';
    session.text = recognized;
    session.result = '';
    session.epoch += 1;
    await notifyEpoch();
    return translateSide(recognized, {}, 'image');
  } catch (error) {
    if (token !== pollToken) return sideState();
    if (isClientError(error) && error.code === 'cloud_ocr_confirmation_required') {
      pendingImageDataUrl = imageDataUrl;
      session.pendingCloudOcr = true;
      session.status = 'idle';
      session.notice = error.message;
      session.epoch += 1;
      await notifyEpoch();
      return sideState();
    }
    pendingImageDataUrl = null;
    session.pendingCloudOcr = false;
    session.status = 'error';
    session.notice = toFailure(error).message;
    session.epoch += 1;
    await notifyEpoch();
    return toFailure(error);
  }
}

export async function recognizeImageInSidePanel(
  srcUrl: string,
): Promise<{ ok: true; session: SideSession; summary: SummaryState } | Failure> {
  const connection = await getConnection();
  if (connection.phase !== 'connected' || !connection.canTranslate) {
    session.source = 'image';
    session.status = 'error';
    session.notice = connection.message;
    session.epoch += 1;
    await notifyEpoch();
    return { ok: false, code: 'not_connected', message: connection.message };
  }

  pollToken += 1;
  const token = pollToken;
  queue = [];
  pendingImageDataUrl = null;
  session.pendingCloudOcr = false;
  session.source = 'image';
  session.docTitle = undefined;
  session.text = '';
  session.result = '';
  session.paragraphs = undefined;
  session.completedChunks = undefined;
  session.totalChunks = undefined;
  session.taskId = '';
  session.status = 'running';
  session.notice = '正在读取并识别图片文字…';
  session.epoch += 1;
  await notifyEpoch();

  let dataUrl: string;
  try {
    dataUrl = await loadImageDataUrl(srcUrl);
  } catch (error) {
    if (token !== pollToken) return sideState();
    const message = error instanceof Error ? error.message : '读取图片失败';
    session.status = 'error';
    session.notice = message;
    session.epoch += 1;
    await notifyEpoch();
    return { ok: false, code: 'invalid_image', message };
  }

  if (token !== pollToken) return sideState();
  return runImageOcr(token, dataUrl, false);
}

export async function confirmPendingImageOcr(): Promise<
  { ok: true; session: SideSession; summary: SummaryState } | Failure
> {
  const dataUrl = pendingImageDataUrl;
  if (!dataUrl || !session.pendingCloudOcr) {
    return { ok: false, code: 'bad_request', message: '当前没有等待确认的云端图片识别请求' };
  }
  pollToken += 1;
  const token = pollToken;
  session.pendingCloudOcr = false;
  session.status = 'running';
  session.notice = '正在上传并识别图片文字…';
  session.epoch += 1;
  await notifyEpoch();
  return runImageOcr(token, dataUrl, true);
}

export async function cancelPendingImageOcr(): Promise<{
  ok: true;
  session: SideSession;
  summary: SummaryState;
}> {
  pendingImageDataUrl = null;
  session.pendingCloudOcr = false;
  session.status = 'idle';
  session.notice = '已取消上传图片识别';
  session.epoch += 1;
  await notifyEpoch();
  return sideState();
}
