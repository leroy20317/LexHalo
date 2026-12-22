export type HistoryRestoreDirection = 'back' | 'forward';

export interface RouteHistoryState {
  window?: string;
  screen?: string;
  seq?: number;
  [key: string]: unknown;
}

export function readHistoryDirection(
  previousSeq: number,
  incomingState: RouteHistoryState | null,
): HistoryRestoreDirection {
  const incomingSeq = incomingState?.seq;
  if (typeof incomingSeq === 'number' && incomingSeq < previousSeq) return 'back';
  return 'forward';
}

export function isHistoryLeaveLocked(
  pending: HistoryRestoreDirection | null,
  leaveOpen: boolean,
): boolean {
  return pending !== null || leaveOpen;
}

export function restoreHistoryEntry(direction: HistoryRestoreDirection): void {
  if (typeof window === 'undefined') return;
  if (direction === 'back') {
    window.history.forward();
    return;
  }
  window.history.back();
}

export function replayHistoryTarget(direction: HistoryRestoreDirection): void {
  if (typeof window === 'undefined') return;
  if (direction === 'back') {
    window.history.back();
    return;
  }
  window.history.forward();
}

export function nextRouteSeq(current: number): number {
  return current + 1;
}

export function mergeRouteState(
  previous: RouteHistoryState | null,
  next: RouteHistoryState,
): RouteHistoryState {
  return { ...(previous ?? {}), ...next };
}

export const DEFAULT_EDITOR_FOCUS_SELECTOR = '[aria-label="实例显示名称"]';

export function isSurvivingFocusTarget(el: EventTarget | null): el is HTMLElement {
  if (typeof HTMLElement === 'undefined' || !(el instanceof HTMLElement)) return false;
  if (el === document.body || el === document.documentElement) return false;
  if (!el.isConnected) return false;
  if (el.closest('[role="alertdialog"]')) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  if ('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) return false;
  if (el.getAttribute('aria-disabled') === 'true') return false;
  return typeof el.focus === 'function';
}

export function snapshotSurvivingFocusTarget(
  fallbackSelector: string = DEFAULT_EDITOR_FOCUS_SELECTOR,
): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  if (isSurvivingFocusTarget(document.activeElement)) return document.activeElement;
  const fallback = document.querySelector(fallbackSelector);
  return isSurvivingFocusTarget(fallback) ? fallback : null;
}

export function restoreSurvivingFocus(
  preferred: HTMLElement | null | undefined,
  fallbackSelector: string = DEFAULT_EDITOR_FOCUS_SELECTOR,
): HTMLElement | null {
  const fallback =
    typeof document === 'undefined' ? null : document.querySelector(fallbackSelector);
  let target: HTMLElement | null = null;
  if (preferred && isSurvivingFocusTarget(preferred)) {
    target = preferred;
  } else if (isSurvivingFocusTarget(fallback)) {
    target = fallback;
  }
  target?.focus();
  return target;
}
