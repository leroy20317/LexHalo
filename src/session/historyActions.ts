import type { HistoryItem, TranslationSnapshot } from '../types/ui';
import { toggleFavoriteRecord } from './importOcr';

export interface FavoriteSelection {
  instanceId: string;
  sessionId?: string;
  revision?: number;
  runId?: number;
  targetText?: string;
}

export function historyRecordId(
  snapshot: TranslationSnapshot,
  instanceId: string,
  runId = 1,
): string {
  return `hist-${snapshot.sessionId ?? snapshot.revision}-${instanceId}-${runId}`;
}

export function favoriteFromSnapshot(
  snapshot: TranslationSnapshot,
  selection: FavoriteSelection,
  history: HistoryItem[],
): ReturnType<typeof toggleFavoriteRecord> | null {
  if (
    (selection.sessionId !== undefined && selection.sessionId !== snapshot.sessionId) ||
    (selection.revision !== undefined && selection.revision !== snapshot.revision)
  )
    return null;
  const result = snapshot.instanceResults?.find((item) => item.instanceId === selection.instanceId);
  if (!result || result.status !== 'success' || !result.text?.trim() || !snapshot.sourceText.trim())
    return null;
  const runId = result.runId ?? 1;
  if (
    (selection.runId !== undefined && selection.runId !== runId) ||
    (selection.targetText !== undefined && selection.targetText.trim() !== result.text.trim())
  )
    return null;
  return toggleFavoriteRecord({
    historyList: history,
    sourceText: snapshot.sourceText,
    targetText: result.text,
    sourceLang: snapshot.sourceLang ?? 'auto',
    targetLang: snapshot.targetLang ?? 'zh-CN',
    provider: result.instanceName,
    recordId: historyRecordId(snapshot, result.instanceId, runId),
  });
}

/** Wait for a preferred instance before considering a later successful result. */
export function eligibleAutoCopyText(snapshot: TranslationSnapshot): string | null {
  for (const item of snapshot.instanceResults ?? []) {
    if (item.status === 'pending' || item.status === 'running') return null;
    if (item.status === 'success' && item.text?.trim()) return item.text.trim();
  }
  return null;
}
