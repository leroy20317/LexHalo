import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { TranslateProgressEvent } from '../../session/productTranslate';
import type { SubtitleCue } from '../../types/subtitles';
import type { ProviderConfig, TranslationPreference } from '../../types/ui';

export interface LoadedDesktopSettings {
  providers?: ProviderConfig[];
  translatePrefs?: TranslationPreference;
  translate_prefs?: TranslationPreference;
}

export interface DesktopTranslateOptions {
  cues: SubtitleCue[];
  generation?: number;
  onCueProgress: (cueId: string, targetText: string, generation?: number) => void;
}

export interface DesktopTranslateSession {
  promise: Promise<void>;
  cancel: () => Promise<void>;
}

let sessionCounter = 0;

export function startDesktopSubtitleTranslation(
  options: DesktopTranslateOptions,
): DesktopTranslateSession {
  let isCancelled = false;
  let activeJob: {
    sessionId: string;
    requestId: number;
    runId: number;
    instanceId: string;
  } | null = null;
  let unlistenFn: UnlistenFn | null = null;

  let pendingResolve: ((text: string) => void) | null = null;
  let pendingReject: ((err: Error) => void) | null = null;

  const cancel = async () => {
    isCancelled = true;
    if (activeJob) {
      const job = activeJob;
      try {
        await invoke('cancel_translate', {
          request: {
            sessionId: job.sessionId,
            requestId: job.requestId,
            runId: job.runId,
            instanceId: job.instanceId,
          },
        });
      } catch {
        // ignore cancellation invoke errors
      }
    }
    if (pendingReject) {
      const err = new Error('已取消');
      (err as unknown as { cancelled: boolean }).cancelled = true;
      pendingReject(err);
      pendingResolve = null;
      pendingReject = null;
    }
  };

  const promise = (async () => {
    const settings = await invoke<LoadedDesktopSettings>('load_desktop_settings');
    const providers = (settings?.providers ?? []) as ProviderConfig[];
    const enabled = providers.filter((p) => p.enabled);
    if (enabled.length === 0) {
      throw new Error('当前没有已启用的翻译服务，请先在设置中启用');
    }
    const defaultProvider = enabled[0];
    if (!defaultProvider) {
      throw new Error('当前没有已启用的翻译服务，请先在设置中启用');
    }

    const translatePrefs = settings?.translate_prefs ?? settings?.translatePrefs;
    const targetLang = translatePrefs?.primaryTargetLang || 'zh-CN';
    const sourceLang = translatePrefs?.autoDetectSource ? 'auto' : 'auto';

    sessionCounter += 1;
    const sessionId = `sub-${Date.now()}-${sessionCounter}`;
    const requestId = 1;

    const handle = await listen<TranslateProgressEvent>('translate-progress', (event) => {
      const p = event.payload;
      if (!p || p.sessionId !== sessionId) return;
      if (
        activeJob &&
        p.requestId === activeJob.requestId &&
        p.runId === activeJob.runId &&
        (!p.instanceId || p.instanceId === activeJob.instanceId)
      ) {
        if (p.status === 'success') {
          if (pendingResolve) {
            pendingResolve(p.text ?? '');
            pendingResolve = null;
            pendingReject = null;
          }
        } else if (p.status === 'error') {
          if (pendingReject) {
            const isCancelledError = p.errorKind === 'cancelled' || p.error?.includes('已取消');
            const err = new Error(p.error || (isCancelledError ? '已取消' : '字幕翻译失败'));
            if (isCancelledError) {
              (err as unknown as { cancelled: boolean }).cancelled = true;
            }
            pendingReject(err);
            pendingResolve = null;
            pendingReject = null;
          }
        }
      }
    });

    unlistenFn = handle;
    if (isCancelled) {
      handle();
      return;
    }

    try {
      const allTranslated = options.cues.every((c) => Boolean(c.targetText));
      let runId = 0;

      for (let i = 0; i < options.cues.length; i++) {
        if (isCancelled) break;
        const cue = options.cues[i];
        if (!cue) continue;
        if (!allTranslated && cue.targetText) continue;

        const trimmed = cue.sourceText.trim();
        if (!trimmed) {
          options.onCueProgress(cue.id, cue.sourceText, options.generation);
          continue;
        }

        runId += 1;
        const useConfigSnapshot = runId > 1;

        activeJob = {
          sessionId,
          requestId,
          runId,
          instanceId: defaultProvider.id,
        };

        const cuePromise = new Promise<string>((resolve, reject) => {
          pendingResolve = resolve;
          pendingReject = reject;
        });

        try {
          await invoke('start_translate', {
            request: {
              sessionId,
              requestId,
              runId,
              sourceText: cue.sourceText,
              sourceLang,
              targetLang,
              instanceIds: [defaultProvider.id],
              segments: [],
              useStartSnapshot: false,
              useConfigSnapshot,
              expertId: null,
              glossaryIds: [],
              freezeInstanceIds: [],
            },
          });

          const translated = await cuePromise;
          if (isCancelled) break;
          options.onCueProgress(cue.id, translated, options.generation);
        } catch (err: unknown) {
          const isErrCancelled =
            Boolean((err as { cancelled?: boolean })?.cancelled) || isCancelled;
          if (isErrCancelled) {
            break;
          }
          throw err;
        } finally {
          activeJob = null;
          pendingResolve = null;
          pendingReject = null;
        }
      }
    } finally {
      if (unlistenFn) {
        unlistenFn();
        unlistenFn = null;
      }
    }
  })();

  return { promise, cancel };
}
