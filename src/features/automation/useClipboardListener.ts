import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../../services/client';

export interface ClipboardListeningOptions {
  enabled: boolean;
  onNewText: (text: string) => void;
  intervalMs?: number;
  avoidFullscreenInterference?: boolean;
}

export interface ClipboardListenerController {
  isPaused: boolean;
  pause: () => void;
  resume: () => void;
  reset: () => void;
  lastText: string | null;
}

// Global self-copy registry with 4s TTL and single-use consumption
const selfCopiedMap = new Map<string, number>();
const DEFAULT_SELF_COPY_TTL_MS = 4000;

export function markSelfCopiedText(text: string, ttlMs: number = DEFAULT_SELF_COPY_TTL_MS): void {
  if (!text) return;
  const trimmed = text.trim();
  if (!trimmed) return;
  const now = Date.now();
  selfCopiedMap.set(trimmed, now + ttlMs);

  // Prune expired entries if registry grows
  if (selfCopiedMap.size > 200) {
    for (const [k, exp] of selfCopiedMap.entries()) {
      if (now > exp) {
        selfCopiedMap.delete(k);
      }
    }
  }
}

export function isSelfCopiedText(text: string): boolean {
  const trimmed = text.trim();
  const exp = selfCopiedMap.get(trimmed);
  if (!exp) return false;
  const now = Date.now();
  if (now > exp) {
    selfCopiedMap.delete(trimmed);
    return false;
  }
  // Single-use consumption: suppress the immediate echo of this self-copy
  selfCopiedMap.delete(trimmed);
  return true;
}

export function clearSelfCopiedTextsForTest(): void {
  selfCopiedMap.clear();
}

export function useClipboardListener({
  enabled,
  onNewText,
  intervalMs = 1200,
  avoidFullscreenInterference = false,
}: ClipboardListeningOptions): ClipboardListenerController {
  const [isPaused, setIsPaused] = useState(false);
  const [lastText, setLastText] = useState<string | null>(null);

  const lastObservedTextRef = useRef<string>('');
  const generationRef = useRef<number>(0);
  const isPausedRef = useRef<boolean>(false);
  const enabledRef = useRef<boolean>(enabled);
  const avoidFullscreenRef = useRef<boolean>(avoidFullscreenInterference);
  const isReadingRef = useRef<boolean>(false);

  const callbackRef = useRef(onNewText);
  useLayoutEffect(() => {
    callbackRef.current = onNewText;
    enabledRef.current = enabled;
    avoidFullscreenRef.current = avoidFullscreenInterference;
  }, [onNewText, enabled, avoidFullscreenInterference]);

  // Invalidate in-flight reads when enabled flag toggles
  useEffect(() => {
    generationRef.current += 1;
  }, [enabled]);

  useEffect(() => {
    if (!enabled || isPaused) return;

    let active = true;

    const checkClipboard = async () => {
      // Ensure at most ONE read is in-flight at any time (prevents out-of-order concurrent polls)
      if (isReadingRef.current) return;
      isReadingRef.current = true;

      const myGeneration = generationRef.current;

      try {
        let rawText: string;
        try {
          rawText = await api.readClipboardText();
        } catch {
          return;
        }

        // Late read guard: discard immediately if unmounted, disabled, paused, or generation bumped
        if (
          !active ||
          !enabledRef.current ||
          isPausedRef.current ||
          generationRef.current !== myGeneration
        ) {
          return;
        }

        const trimmed = rawText ? rawText.trim() : '';
        if (!trimmed) {
          lastObservedTextRef.current = '';
          return;
        }

        // 1. Strict deduplication against observed text:
        // Identical text with no clipboard change never loops or triggers repeated requests.
        if (trimmed === lastObservedTextRef.current) {
          return;
        }

        // Record the observed text before applying self-copy filtering.
        lastObservedTextRef.current = trimmed;
        setLastText(trimmed);

        // Suppress self-copied text. Consecutive identical values do not trigger callbacks;
        // external changes in the sequence A → B → A trigger callbacks for B and the final A.
        if (isSelfCopiedText(trimmed)) {
          return;
        }

        if (avoidFullscreenRef.current) {
          const fullscreen = await api.isForegroundFullscreen().catch(() => false);
          if (
            !active ||
            !enabledRef.current ||
            isPausedRef.current ||
            generationRef.current !== myGeneration ||
            fullscreen
          ) {
            return;
          }
        }

        // Process newly observed external clipboard text.
        callbackRef.current(trimmed);
      } finally {
        isReadingRef.current = false;
      }
    };

    const timer = setInterval(checkClipboard, intervalMs);

    return () => {
      active = false;
      generationRef.current += 1;
      clearInterval(timer);
    };
  }, [enabled, isPaused, intervalMs]);

  const pause = useCallback(() => {
    generationRef.current += 1;
    isPausedRef.current = true;
    setIsPaused(true);
  }, []);

  const resume = useCallback(() => {
    generationRef.current += 1;
    isPausedRef.current = false;
    setIsPaused(false);
  }, []);

  const reset = useCallback(() => {
    generationRef.current += 1;
    lastObservedTextRef.current = '';
    setLastText(null);
  }, []);

  return {
    isPaused,
    pause,
    resume,
    reset,
    lastText,
  };
}
