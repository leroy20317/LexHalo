import type { HistoryItem, OcrConfig } from '../types/ui';

let importSessionSeq = 1_000_000_000;
let importRequestSeq = 1_000_000_000;
let importRunSeq = 0;

export function nextImportOcrIds(): { sessionId: number; requestId: number; runId: number } {
  return {
    sessionId: ++importSessionSeq,
    requestId: ++importRequestSeq,
    runId: ++importRunSeq,
  };
}

export function resetImportOcrIdsForTest(baseSession = 1_000_000_000): void {
  importSessionSeq = baseSession;
  importRequestSeq = baseSession;
  importRunSeq = 0;
}

export function isFormulaSupported(ocrConfig?: unknown): boolean {
  if (!ocrConfig || typeof ocrConfig !== 'object') return false;
  const cfg = ocrConfig as Record<string, unknown>;
  const type = cfg.type;
  if (type !== 'openai-vision' && type !== 'custom-http') return false;
  if (cfg.formulaSupported === true || cfg.formulaCapability === true) return true;
  if (Array.isArray(cfg.capabilities) && cfg.capabilities.includes('formula')) return true;
  return false;
}

export interface ImportOcrParams {
  fragment: {
    imageDataUrl: string;
    sessionId?: number;
    requestId?: number;
    runId?: number;
    instanceId?: string;
    provider?: string;
    configRevision?: string;
    intent?: 'ocr' | 'formula';
    confirmUpload?: boolean;
    region?: { x: number; y: number; width: number; height: number; monitorId?: number };
  };
  ocrConfig?: OcrConfig | { id?: string; type?: string; name?: string } | null;
  langs?: string[];
  sessionId?: number;
  requestId?: number;
  runId?: number;
  confirmUpload?: boolean;
}

export interface RecognizeImagePayloadArgs {
  dataUrl: string;
  langs: string[];
  sessionId: number;
  requestId: number;
  runId: number;
  intent: 'ocr' | 'formula';
  provider: string;
  instanceId: string;
  confirmUpload: boolean;
  configRevision?: string;
}

export function buildImportOcrArgs(params: ImportOcrParams): RecognizeImagePayloadArgs {
  const fragProvider = params.fragment.provider;
  const provider = fragProvider || (params.ocrConfig?.type ?? 'local-native');
  const isRemote = provider !== 'local-native';

  if (isRemote && !params.fragment.requestId && !params.requestId) {
    throw new Error('云端 OCR 任务缺少预备任务标识');
  }

  const ids = nextImportOcrIds();
  const instanceId =
    params.fragment.instanceId || (provider === 'local-native' ? '' : (params.ocrConfig?.id ?? ''));

  const sessionId = params.sessionId ?? params.fragment.sessionId ?? ids.sessionId;
  const requestId = params.requestId ?? params.fragment.requestId ?? ids.requestId;
  const runId = params.runId ?? params.fragment.runId ?? ids.runId;

  const confirmUpload =
    params.confirmUpload ?? params.fragment.confirmUpload ?? (isRemote ? false : true);

  return {
    dataUrl: params.fragment.imageDataUrl,
    langs: params.langs && params.langs.length > 0 ? params.langs : ['zh-Hans', 'en-US'],
    sessionId,
    requestId,
    runId,
    intent: params.fragment.intent ?? 'ocr',
    provider,
    instanceId,
    confirmUpload,
    configRevision: params.fragment.configRevision,
  };
}

export type RecognizeImageInvoker = (
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

export async function recognizeImportFragment(
  params: ImportOcrParams,
  invoker?: RecognizeImageInvoker,
): Promise<string> {
  const invokeFn =
    invoker ??
    (async (cmd, args) => {
      const { invoke } = await import('@tauri-apps/api/core');
      return invoke(cmd, args);
    });

  const args = buildImportOcrArgs(params);
  const result = (await invokeFn('recognize_image', args as unknown as Record<string, unknown>)) as
    { ok?: boolean; text?: string; error?: string | null } | undefined;

  if (!result || result.ok === false) {
    const message = result?.error || '识别失败';
    throw new Error(message);
  }

  return result.text ?? '';
}

export function isItemStarred(
  historyList: HistoryItem[],
  match: { sourceText: string; targetText: string; provider?: string; recordId?: string },
): boolean {
  const sText = match.sourceText.trim();
  const tText = match.targetText.trim();
  const found = historyList.find((item) => {
    if (match.recordId) return item.id === match.recordId;
    const sMatch = (item.sourceText || '').trim() === sText;
    const tMatch = (item.targetText || '').trim() === tText;
    const pMatch = !match.provider || !item.provider || item.provider === match.provider;
    return sMatch && tMatch && pMatch;
  });
  return Boolean(found?.isStarred);
}

export interface ToggleFavoriteRecordResult {
  nextList: HistoryItem[];
  itemToSave: HistoryItem;
  action: 'starred' | 'unstarred';
}

export function toggleFavoriteRecord(options: {
  historyList: HistoryItem[];
  sourceText: string;
  targetText: string;
  sourceLang?: string;
  targetLang?: string;
  provider?: string;
  recordId?: string;
}): ToggleFavoriteRecordResult {
  const sText = options.sourceText.trim();
  const tText = options.targetText.trim();
  const provider = options.provider || '翻译服务';

  const existingIndex = options.historyList.findIndex((item) => {
    if (options.recordId) return item.id === options.recordId;
    return (
      (item.sourceText || '').trim() === sText &&
      (item.targetText || '').trim() === tText &&
      (!options.provider || !item.provider || item.provider === options.provider)
    );
  });

  if (existingIndex >= 0) {
    const existing = options.historyList[existingIndex]!;
    const nextStarred = !existing.isStarred;
    const updated: HistoryItem = { ...existing, isStarred: nextStarred };
    const nextList = [...options.historyList];
    nextList[existingIndex] = updated;
    return {
      nextList,
      itemToSave: updated,
      action: nextStarred ? 'starred' : 'unstarred',
    };
  }

  const newItem: HistoryItem = {
    id: options.recordId || `hist-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    sourceText: sText,
    targetText: tText,
    sourceLang: options.sourceLang || 'auto',
    targetLang: options.targetLang || 'zh-CN',
    provider,
    isStarred: true,
  };

  return {
    nextList: [newItem, ...options.historyList],
    itemToSave: newItem,
    action: 'starred',
  };
}

export function filterRetainedOnClear(items: HistoryItem[]): HistoryItem[] {
  return items.filter((item) => Boolean(item.isStarred));
}
