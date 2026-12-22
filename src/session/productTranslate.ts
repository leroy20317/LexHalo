import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { HistoryItem, ProviderConfig, TranslationSnapshot } from '../types/ui';
import {
  applyInstanceUpdate,
  buildRetranslateSnapshot,
  enabledProvidersInOrder,
} from './translationDispatch';
import { ChunkSessionTracker, prepareSegmentsForTranslation } from './productChunkTranslate';

export type TranslateOrigin =
  'input' | 'selection' | 'screenshot' | 'ocr' | 'history' | 'clipboard';

export interface TranslateProgressEvent {
  sessionId: string;
  requestId: number;
  runId: number;
  instanceId: string;
  instanceName: string;
  instanceType: ProviderConfig['type'];
  status: 'pending' | 'running' | 'success' | 'error' | 'cancelled';
  text?: string | null;
  error?: string | null;
  errorKind?: string | null;
  contentNote?: string;
  cacheHit?: boolean;
  expertApplied?: boolean;
  termsApplied?: boolean;
  renderMarkdown?: boolean;
  chunkIndex?: number;
  chunkTotal?: number;
  chunkId?: string;
  chunkSeparator?: string;
  chunkPrefix?: string;
}

export interface TranslateStartExtras {
  network?: unknown;
  useStartSnapshot?: boolean;
  expertId?: string | null;
  glossaryIds?: string[];
  freezeInstanceIds?: string[];
}

export interface TranslateBinding {
  sessionId: string;
  requestId: number;
  runId: number;
  seq: number;
  instanceRuns: Record<string, number>;
}

export function cleanLineBreaks(text: string): string {
  return text
    .replace(/-\n/g, '')
    .replace(/\n+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

export function applyOcrCleanup(
  text: string,
  prefs?: { removeLineBreaks?: boolean; removeSpaces?: boolean },
): string {
  let next = text;
  if (prefs?.removeLineBreaks) next = next.replace(/\n+/g, ' ');
  if (prefs?.removeSpaces) next = next.replace(/[ \t]+/g, '');
  return next;
}

export function executableProviders(providers: ProviderConfig[]): ProviderConfig[] {
  return enabledProvidersInOrder(providers);
}

export function normalizeComparableLang(lang: string | null | undefined): string {
  if (!lang) return '';
  const lower = lang.trim().toLowerCase().replace(/_/g, '-');
  if (
    lower === 'zh' ||
    lower === 'zh-cn' ||
    lower === 'zh-hans' ||
    lower.startsWith('zh-hans-') ||
    lower === 'zh-sg'
  ) {
    return 'zh-cn';
  }
  if (
    lower === 'zh-tw' ||
    lower === 'zh-hant' ||
    lower.startsWith('zh-hant-') ||
    lower === 'zh-hk' ||
    lower === 'zh-mo'
  ) {
    return 'zh-tw';
  }
  return lower.split('-')[0] ?? lower;
}

export function shouldUseSecondaryTarget(args: {
  sourceText: string;
  sourceLang: string;
  targetLang: string;
  primary: string;
  secondary: string;
  detectedLanguage?: string | null;
  detectedConfidence?: number;
  confidenceThreshold?: number;
}): boolean {
  if (!args.secondary || args.secondary === args.primary) return false;
  if (args.targetLang !== args.primary) return false;
  const primaryNorm = normalizeComparableLang(args.primary);
  if (args.sourceLang !== 'auto') {
    return normalizeComparableLang(args.sourceLang) === primaryNorm;
  }
  if (args.detectedLanguage !== undefined) {
    if (!args.detectedLanguage) return false;
    const threshold =
      typeof args.confidenceThreshold === 'number' && Number.isFinite(args.confidenceThreshold)
        ? Math.min(0.95, Math.max(0.3, args.confidenceThreshold))
        : 0.6;
    const confidence =
      typeof args.detectedConfidence === 'number' && Number.isFinite(args.detectedConfidence)
        ? args.detectedConfidence
        : 1;
    if (confidence < threshold) return false;
    return normalizeComparableLang(args.detectedLanguage) === primaryNorm;
  }
  const hasKana = /[\u3040-\u30ff]/.test(args.sourceText);
  const hasHangul = /[\uac00-\ud7af]/.test(args.sourceText);
  if (hasKana) return primaryNorm === 'ja';
  if (hasHangul) return primaryNorm === 'ko';
  if (/[\u4e00-\u9fa5]/.test(args.sourceText)) return primaryNorm === 'zh-cn';
  if (/[\u0400-\u04ff]{2,}/.test(args.sourceText)) return primaryNorm === 'ru';
  if (/[\u0600-\u06ff]{2,}/.test(args.sourceText)) return primaryNorm === 'ar';
  return false;
}

export function buildProductSnapshot(args: {
  sourceText: string;
  sourceLang: string;
  targetLang: string;
  providers: ProviderConfig[];
  revision?: number;
  origin?: TranslateOrigin;
  originalRecordId?: string;
  runId?: number;
}): TranslationSnapshot {
  const snapshot = buildRetranslateSnapshot(
    {
      sourceText: args.sourceText,
      sourceLang: args.sourceLang,
      targetLang: args.targetLang,
      originalRecordId: args.originalRecordId ?? '',
    },
    args.providers,
  );
  const stamp =
    args.origin === 'selection'
      ? '刚刚 (划词)'
      : args.origin === 'screenshot'
        ? '刚刚 (截图识别)'
        : args.origin === 'ocr'
          ? '刚刚 (来自 OCR)'
          : args.origin === 'history'
            ? '刚刚 (历史重译)'
            : '刚刚';
  const runId = args.runId ?? 1;
  return {
    ...snapshot,
    revision: args.revision ?? 1,
    timestamp: stamp,
    originalRecordId: args.originalRecordId,
    instanceResults: snapshot.instanceResults?.map((item) => ({ ...item, runId })),
  };
}

function bindingsMatch(current: TranslateBinding | null, event: TranslateProgressEvent): boolean {
  if (!current) return false;
  if (event.sessionId !== current.sessionId || event.requestId !== current.requestId) {
    return false;
  }
  const expected = current.instanceRuns[event.instanceId] ?? current.runId;
  return event.runId === expected;
}

export class ProductTranslateRuntime {
  private unlisten: UnlistenFn | null = null;
  private current: TranslateBinding | null = null;
  private disposed = false;
  private seq = 0;
  private nextRun = 1;
  private retired = new Set<string>();
  private chunkTracker = new ChunkSessionTracker();
  private starting: {
    sessionId: string;
    requestId: number;
    ready: Promise<void>;
  } | null = null;

  async attach(onProgress: (event: TranslateProgressEvent) => void): Promise<void> {
    if (this.unlisten || this.disposed) return;
    const handle = await listen<TranslateProgressEvent>('translate-progress', (event) => {
      if (this.disposed) return;
      if (this.isRetired(event.payload)) return;
      if (!bindingsMatch(this.current, event.payload)) return;
      const processed = this.chunkTracker.handleProgress(event.payload);
      if (processed) {
        onProgress(processed);
      }
    });
    if (this.disposed) {
      handle();
      return;
    }
    this.unlisten = handle;
  }

  private retireKey(sessionId: string, requestId: number, instanceId: string, runId: number) {
    return `${sessionId}:${requestId}:${instanceId}:${runId}`;
  }

  private retireBinding(binding: TranslateBinding, instanceId?: string) {
    const ids = instanceId ? [instanceId] : Object.keys(binding.instanceRuns);
    ids.forEach((id) => {
      this.retired.add(
        this.retireKey(
          binding.sessionId,
          binding.requestId,
          id,
          binding.instanceRuns[id] ?? binding.runId,
        ),
      );
    });
  }

  private isRetired(event: TranslateProgressEvent) {
    return this.retired.has(
      this.retireKey(event.sessionId, event.requestId, event.instanceId, event.runId),
    );
  }

  private allocateSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  private allocateRun(): number {
    this.nextRun += 1;
    return this.nextRun;
  }

  async start(
    snapshot: TranslationSnapshot,
    instanceIds?: string[],
    extras?: TranslateStartExtras,
  ): Promise<void> {
    if (!snapshot.sessionId || snapshot.guidance === 'no-enabled-instances') return;
    const pending = {
      sessionId: snapshot.sessionId,
      requestId: snapshot.revision,
      ready: this.startBound(snapshot, instanceIds, extras),
    };
    this.starting = pending;
    try {
      await pending.ready;
    } finally {
      if (this.starting === pending) this.starting = null;
    }
  }

  private async startBound(
    snapshot: TranslationSnapshot,
    instanceIds?: string[],
    extras?: TranslateStartExtras,
  ): Promise<void> {
    if (this.disposed) throw new Error('翻译运行时已卸载');
    if (!snapshot.sessionId) return;
    const ids = instanceIds ?? snapshot.instanceResults?.map((item) => item.instanceId) ?? [];
    if (ids.length === 0 && !extras?.freezeInstanceIds?.length) return;
    const segments = prepareSegmentsForTranslation(snapshot.sourceText);
    const seq = this.allocateSeq();
    if (this.current) {
      await this.cancel();
    }
    if (this.disposed || seq !== this.seq) return;
    const runId = snapshot.instanceResults?.[0]?.runId ?? 1;
    this.nextRun = Math.max(this.nextRun, runId);
    this.current = {
      sessionId: snapshot.sessionId,
      requestId: snapshot.revision,
      runId,
      seq,
      instanceRuns: Object.fromEntries(ids.map((id) => [id, runId])),
    };
    this.chunkTracker.clear();
    if (segments.length > 1) {
      this.chunkTracker.initTask(snapshot.sessionId, snapshot.revision, runId, ids, segments);
    }
    try {
      await invoke('start_translate', {
        request: {
          sessionId: snapshot.sessionId,
          requestId: snapshot.revision,
          runId,
          sourceText: snapshot.sourceText,
          sourceLang: snapshot.sourceLang,
          targetLang: snapshot.targetLang,
          instanceIds: ids,
          network: extras?.network,
          useStartSnapshot: extras?.useStartSnapshot ?? false,
          expertId: extras?.expertId ?? null,
          glossaryIds: extras?.glossaryIds ?? [],
          freezeInstanceIds: extras?.freezeInstanceIds ?? [],
          segments: segments.length > 1 ? segments : [],
        },
      });
    } catch (error) {
      if (this.disposed || this.current?.seq !== seq) throw error;
      throw error;
    }
    if (this.disposed || this.current?.seq !== seq) {
      throw new Error('翻译启动已被更新任务替换');
    }
  }

  bindRetry(snapshot: TranslationSnapshot, instanceId: string): number {
    if (this.disposed) throw new Error('翻译运行时已卸载');
    if (!snapshot.sessionId) return 0;
    if (
      this.current &&
      (this.current.sessionId !== snapshot.sessionId ||
        this.current.requestId !== snapshot.revision)
    ) {
      throw new Error('重试目标已不是当前任务');
    }
    if (this.current?.sessionId === snapshot.sessionId) {
      const previous = this.current.instanceRuns[instanceId];
      if (typeof previous === 'number') {
        this.retired.add(
          this.retireKey(snapshot.sessionId, snapshot.revision, instanceId, previous),
        );
      }
    }
    // Sequence identifies the task; independent instance starts share that task.
    const seq = this.current?.seq ?? this.allocateSeq();
    const runId = this.allocateRun();
    this.current = {
      sessionId: snapshot.sessionId,
      requestId: snapshot.revision,
      runId,
      seq,
      instanceRuns: {
        ...(this.current?.sessionId === snapshot.sessionId ? this.current.instanceRuns : {}),
        [instanceId]: runId,
      },
    };
    return runId;
  }

  async retry(
    snapshot: TranslationSnapshot,
    instanceId: string,
    extras?: { network?: unknown; onBound?: (runId: number) => void },
  ): Promise<number> {
    if (this.disposed) throw new Error('翻译运行时已卸载');
    if (!snapshot.sessionId) return 0;
    const segments = prepareSegmentsForTranslation(snapshot.sourceText);
    const runId = this.bindRetry(snapshot, instanceId);
    if (segments.length > 1) {
      this.chunkTracker.initTask(
        snapshot.sessionId,
        snapshot.revision,
        runId,
        [instanceId],
        segments,
      );
    }
    extras?.onBound?.(runId);
    await invoke('start_translate', {
      request: {
        sessionId: snapshot.sessionId,
        requestId: snapshot.revision,
        runId,
        sourceText: snapshot.sourceText,
        sourceLang: snapshot.sourceLang,
        targetLang: snapshot.targetLang,
        instanceIds: [instanceId],
        network: extras?.network,
        useStartSnapshot: true,
        expertId: null,
        glossaryIds: [],
        freezeInstanceIds: [],
        segments: segments.length > 1 ? segments : [],
      },
    });
    if (!this.ownsRun(snapshot, instanceId, runId)) {
      throw new Error('重试已被更新任务替换');
    }
    return runId;
  }

  async append(
    snapshot: TranslationSnapshot,
    instanceId: string,
    extras?: TranslateStartExtras & { onBound?: (runId: number) => void },
  ): Promise<number> {
    if (this.disposed) throw new Error('翻译运行时已卸载');
    const pending = this.starting;
    if (pending?.sessionId === snapshot.sessionId && pending?.requestId === snapshot.revision) {
      await pending.ready;
    }
    if (this.disposed) throw new Error('翻译运行时已卸载');
    if (!snapshot.sessionId || !this.current) throw new Error('请先提交当前原文');
    if (
      this.current.sessionId !== snapshot.sessionId ||
      this.current.requestId !== snapshot.revision
    ) {
      throw new Error('追加目标已不是当前任务');
    }
    const segments = prepareSegmentsForTranslation(snapshot.sourceText);
    const runId = this.allocateRun();
    this.current = {
      ...this.current,
      instanceRuns: { ...this.current.instanceRuns, [instanceId]: runId },
    };
    if (segments.length > 1) {
      this.chunkTracker.initTask(
        snapshot.sessionId,
        snapshot.revision,
        runId,
        [instanceId],
        segments,
      );
    }
    extras?.onBound?.(runId);
    await invoke('start_translate', {
      request: {
        sessionId: snapshot.sessionId,
        requestId: snapshot.revision,
        runId,
        sourceText: snapshot.sourceText,
        sourceLang: snapshot.sourceLang,
        targetLang: snapshot.targetLang,
        instanceIds: [instanceId],
        network: extras?.network,
        useStartSnapshot: true,
        expertId: extras?.expertId ?? null,
        glossaryIds: extras?.glossaryIds ?? [],
        freezeInstanceIds: [],
        segments: segments.length > 1 ? segments : [],
      },
    });
    if (!this.ownsRun(snapshot, instanceId, runId)) {
      throw new Error('追加已被更新任务替换');
    }
    return runId;
  }

  async cancel(instanceId?: string): Promise<void> {
    const binding = this.current;
    if (!binding) return;
    this.retireBinding(binding, instanceId);
    const runId = instanceId ? binding.instanceRuns[instanceId] : undefined;
    this.chunkTracker.cancel(binding.sessionId, binding.requestId, instanceId, runId);
    await invoke('cancel_translate', {
      request: {
        sessionId: binding.sessionId,
        requestId: binding.requestId,
        runId,
        instanceId,
      },
    }).catch(() => undefined);
    if (!instanceId && this.current === binding) {
      this.current = null;
    }
  }

  markCommandFailed(
    snapshot: TranslationSnapshot,
    message: string,
    extras?: { instanceId?: string; runId?: number },
  ): TranslateProgressEvent[] {
    const ids = extras?.instanceId
      ? [extras.instanceId]
      : (snapshot.instanceResults?.map((item) => item.instanceId) ?? []);
    return ids.map((instanceId) => ({
      sessionId: snapshot.sessionId ?? '',
      requestId: snapshot.revision,
      runId:
        extras?.runId ??
        snapshot.instanceResults?.find((item) => item.instanceId === instanceId)?.runId ??
        1,
      instanceId,
      instanceName: instanceId,
      instanceType: 'openai',
      status: 'error' as const,
      error: message,
      errorKind: 'config',
    }));
  }

  ownsSnapshot(snapshot: TranslationSnapshot): boolean {
    if (this.disposed || !this.current || !snapshot.sessionId) return false;
    return (
      this.current.sessionId === snapshot.sessionId && this.current.requestId === snapshot.revision
    );
  }

  ownsRun(snapshot: TranslationSnapshot, instanceId: string, runId: number): boolean {
    if (!this.ownsSnapshot(snapshot) || runId <= 0 || !snapshot.sessionId) return false;
    if (
      this.retired.has(this.retireKey(snapshot.sessionId, snapshot.revision, instanceId, runId))
    ) {
      return false;
    }
    return this.current?.instanceRuns[instanceId] === runId;
  }

  cancelLocally(instanceId?: string): TranslateProgressEvent[] {
    const binding = this.current;
    if (!binding) return [];
    const ids = instanceId ? [instanceId] : Object.keys(binding.instanceRuns);
    return ids.map((id) => ({
      sessionId: binding.sessionId,
      requestId: binding.requestId,
      runId: binding.instanceRuns[id] ?? binding.runId,
      instanceId: id,
      instanceName: id,
      instanceType: 'openai',
      status: 'cancelled' as const,
      error: '已取消',
      errorKind: 'cancelled',
    }));
  }

  dispose(): void {
    this.disposed = true;
    this.seq += 1;
    void this.cancel();
    this.chunkTracker.clear();
    this.unlisten?.();
    this.unlisten = null;
    this.current = null;
  }
}

export function applyProgress(
  snapshot: TranslationSnapshot,
  event: TranslateProgressEvent,
): TranslationSnapshot {
  if (snapshot.sessionId && event.sessionId !== snapshot.sessionId) {
    return snapshot;
  }
  if (snapshot.revision && event.requestId !== snapshot.revision) {
    return snapshot;
  }
  const current = snapshot.instanceResults?.find((item) => item.instanceId === event.instanceId);
  if (typeof current?.runId === 'number' && event.runId !== current.runId) {
    return snapshot;
  }
  const terminal = current?.status === 'success' || current?.status === 'error';
  if (terminal && event.status !== current.status) {
    return snapshot;
  }
  if (
    current?.status === 'error' &&
    current.error === '已取消' &&
    event.errorKind !== 'cancelled' &&
    event.error !== '已取消'
  ) {
    return snapshot;
  }
  const mappedStatus = event.status === 'cancelled' ? 'error' : event.status;
  return applyInstanceUpdate(snapshot, {
    sessionId: event.sessionId,
    revision: event.requestId,
    instanceId: event.instanceId,
    status: mappedStatus,
    text: event.text ?? undefined,
    error: event.error ?? undefined,
    runId: event.runId,
    contentNote: event.contentNote,
    cacheHit: event.cacheHit,
    expertApplied: event.expertApplied,
    termsApplied: event.termsApplied,
    renderMarkdown: event.renderMarkdown,
  });
}

export function historyItemFromInstance(
  snapshot: TranslationSnapshot,
  instanceId: string,
): HistoryItem | null {
  const item = snapshot.instanceResults?.find(
    (row) => row.instanceId === instanceId && row.status === 'success' && row.text,
  );
  if (!item?.text || !snapshot.sourceText.trim()) return null;
  return {
    id: `hist-${snapshot.sessionId ?? snapshot.revision}-${instanceId}-${item.runId ?? 1}`,
    timestamp: new Date().toISOString(),
    sourceText: snapshot.sourceText,
    targetText: item.text,
    sourceLang: snapshot.sourceLang,
    targetLang: snapshot.targetLang,
    provider: item.instanceName,
    isStarred: false,
  };
}

export function historyItemFromSnapshot(snapshot: TranslationSnapshot): HistoryItem | null {
  const first = snapshot.instanceResults?.find((item) => item.status === 'success' && item.text);
  if (!first) return null;
  return historyItemFromInstance(snapshot, first.instanceId);
}

export function pruneHistory(
  items: HistoryItem[],
  retentionDays: number | 'forever',
  now = Date.now(),
): HistoryItem[] {
  if (retentionDays === 'forever') return items;
  const cutoff = now - retentionDays * 86_400_000;
  return items.filter((item) => {
    if (item.isStarred) return true;
    const time = Date.parse(item.timestamp);
    return Number.isNaN(time) || time >= cutoff;
  });
}
