import { MAX_SEGMENT_CHARS } from '../shared/contract';
import { DEFAULT_BEHAVIOR, DEFAULT_PREFS, DEFAULT_READING } from '../shared/messages';
import type { ContentConfig, ContentMessage, Reply } from '../shared/messages';
import {
  SelectionOverlay,
  focusIsRangeStart,
  isEditableTarget,
  pickSelectionRect,
  type SelectionBox,
} from './card';
import { shouldSkipFrame } from './frame-guard';
import { HoverTranslator } from './hover';
import { InputTranslator } from './input-box';
import { SubtitleTranslator } from './subtitles';
import { FullPageController, guessLang } from './page';

declare global {
  interface Window {
    __LEXHALO_CONTENT_ACTIVE__?: boolean;
    __LEXHALO_WAKE__?: () => void;
  }
}

function continuedHost(): string {
  try {
    return sessionStorage.getItem('lexhalo-continue') ?? '';
  } catch {
    return '';
  }
}

function sendMessage<T>(message: unknown): Promise<Reply<T>> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response: Reply<T> | undefined) => {
        if (chrome.runtime.lastError || !response) {
          resolve({ ok: false, code: 'offline', message: '扩展后台未响应' });
          return;
        }
        resolve(response);
      });
    } catch {
      resolve({ ok: false, code: 'offline', message: '扩展连接已断开' });
    }
  });
}

export function bootContentScript(): void {
  if (shouldSkipFrame(window)) return;
  if (window.__LEXHALO_CONTENT_ACTIVE__) {
    window.__LEXHALO_WAKE__?.();
    return;
  }
  window.__LEXHALO_CONTENT_ACTIVE__ = true;

  let selectionSeq = 1;
  let lastUrl = location.href;

  const overlay = new SelectionOverlay(sendMessage);
  const hover = new HoverTranslator(sendMessage);
  let latestConfig: ContentConfig | null = null;
  const input = new InputTranslator((text, apply, rect, targetLang) => {
    overlay.pinInstance(latestConfig?.behavior.inputInstanceId ?? '');
    overlay.pinTarget(targetLang);
    return overlay.openDraft(text, apply, rect);
  });
  const subtitles = new SubtitleTranslator(sendMessage);
  const pageController = new FullPageController(sendMessage, (progress) => {
    overlay.setFloatProgress(progress);
    overlay.renderPageProgress(progress, {
      onStop: () => {
        void pageController.stop();
      },
      onRestore: () => {
        void pageController.restore();
      },
      onRetryFailed: () => {
        void pageController.retryFailedSegments();
      },
      onToggleMode: () => {
        pageController.toggleDisplayMode();
      },
    });
  });

  const applyConfig = (config: ContentConfig): void => {
    latestConfig = config;
    overlay.setConfig(config);
    overlay.syncFloat(config, {
      onStart: () => {
        const current = latestConfig;
        if (!current) return;
        void pageController.start(current.pageScope, current.displayMode, {});
      },
      onStop: () => {
        void pageController.stop();
      },
      onRestore: () => {
        void pageController.restore();
      },
      onToggleMode: () => {
        pageController.toggleDisplayMode();
      },
      onRetryFailed: () => {
        void pageController.retryFailedSegments();
      },
    });
    pageController.applyRuntime(
      config.behavior,
      config.summary.defaults.targetLang,
      config.summary.prefs.neverLanguages,
      config.excludeSelectors ?? [],
    );
    pageController.applyReading(config.reading);
    hover.apply(config);
    input.apply(config);
    subtitles.apply(config);
  };

  const refreshConfig = async (): Promise<ContentConfig | null> => {
    let res = await sendMessage<{ config: ContentConfig }>({ type: 'content/config' });
    if (!res.ok) {
      await new Promise((resolve) => window.setTimeout(resolve, 250));
      res = await sendMessage<{ config: ContentConfig }>({ type: 'content/config' });
    }
    if (res.ok && res.config?.behavior) {
      applyConfig(res.config);
      return res.config;
    }
    if (!latestConfig) {
      applyConfig({
        iconEnabled: true,
        theme: 'system',
        displayMode: 'bilingual',
        pageScope: 'page',
        reading: DEFAULT_READING,
        behavior: DEFAULT_BEHAVIOR,
        summary: {
          connection: {
            phase: 'offline',
            message: '扩展后台未响应',
            canTranslate: false,
            canWriteSettings: false,
          },
          providers: [],
          experts: [],
          glossaries: [],
          defaults: {
            targetLang: 'zh-CN',
            sourceLang: 'auto',
            instanceId: '',
            expertId: '',
            glossaryIds: [],
          },
          prefs: DEFAULT_PREFS,
        },
      });
    }
    return latestConfig;
  };

  void refreshConfig().then(async () => {
    if (window.top !== window) return;
    const auto = await sendMessage<{
      start?: boolean;
      scope?: 'page' | 'main';
      displayMode?: 'bilingual' | 'translation';
      overrides?: import('../shared/messages').TaskOverrides;
    }>({ type: 'content/auto-start' });
    if (auto.ok && auto.start && auto.scope && auto.displayMode) {
      await pageController.start(auto.scope, auto.displayMode, auto.overrides ?? {});
      return;
    }
    const config = latestConfig;
    const marked = continuedHost();
    if (config?.behavior.continueOnSite && marked && marked === location.hostname) {
      await pageController.start(config.pageScope, config.displayMode, {});
    }
  });
  window.addEventListener('resize', () => overlay.keepInViewport());
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    void refreshConfig();
  });

  const inspectSelection = (
    target: EventTarget | null,
    pointer?: { x: number; y: number },
  ): void => {
    if (overlay.isEventInside(target)) return;
    if (target instanceof Node && isEditableTarget(target)) {
      overlay.hideTrigger();
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      overlay.hideTrigger();
      return;
    }
    const anchor = sel.anchorNode;
    const focus = sel.focusNode;
    if (isEditableTarget(anchor) || isEditableTarget(focus)) {
      overlay.hideTrigger();
      return;
    }
    const text = sel.toString().trim();
    if (!text || [...text].length > MAX_SEGMENT_CHARS) {
      overlay.hideTrigger();
      return;
    }
    const behavior = latestConfig?.behavior;
    if (behavior && !behavior.selectionSameLanguage) {
      const guessed = guessLang(text);
      const target = latestConfig?.summary.defaults.targetLang;
      if (guessed && target && guessed === target) {
        overlay.hideTrigger();
        return;
      }
    }
    const range = sel.getRangeAt(0);
    const atStart = focusIsRangeStart(range, sel.focusNode, sel.focusOffset);
    const edge =
      pickSelectionRect(Array.from(range.getClientRects()), atStart) ??
      range.getBoundingClientRect();
    if (edge.width === 0 && edge.height === 0) {
      overlay.hideTrigger();
      return;
    }
    const rect: SelectionBox = {
      left: edge.left,
      top: edge.top,
      right: edge.right,
      bottom: edge.bottom,
      width: edge.width,
      height: edge.height,
    };
    overlay.showTrigger({
      token: selectionSeq++,
      text,
      rect,
      atStart,
      pointer,
    });
  };

  document.addEventListener(
    'mouseup',
    (e) => {
      if (overlay.isEventInside(e.target)) return;
      window.setTimeout(() => inspectSelection(e.target, { x: e.clientX, y: e.clientY }), 16);
    },
    true,
  );

  document.addEventListener(
    'keyup',
    (e) => {
      if (overlay.isEventInside(e.target)) return;
      if (e.key === 'Escape') {
        overlay.dismissAll();
        hover.clear();
        return;
      }
      if (e.key.startsWith('Arrow') || e.key === 'Shift') {
        window.setTimeout(() => inspectSelection(e.target), 16);
      }
    },
    true,
  );

  document.addEventListener(
    'mousedown',
    (e) => {
      if (overlay.isEventInside(e.target)) return;
      overlay.dismissAll();
    },
    true,
  );
  const keepSurface = () => overlay.remountSurface();
  const wake = () => {
    void refreshConfig().finally(() => overlay.remountSurface());
  };
  window.__LEXHALO_WAKE__ = wake;
  if (document.documentElement) {
    new MutationObserver(keepSurface).observe(document.documentElement, { childList: true });
  }
  window.addEventListener('pageshow', wake);
  window.addEventListener('load', () => {
    window.setTimeout(wake, 400);
  });

  const checkSpaUrlChange = () => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      overlay.dismissAll();
      hover.clear();
      void pageController.restore(false).then(() => {
        const config = latestConfig;
        if (!config?.behavior.continueOnSite) return;
        const marked = continuedHost();
        if (marked && marked === location.hostname) {
          void pageController.start(config.pageScope, config.displayMode, {});
        }
      });
    }
  };
  window.addEventListener('popstate', checkSpaUrlChange);
  window.addEventListener('hashchange', checkSpaUrlChange);
  window.addEventListener('pagehide', () => {
    overlay.dismissAll();
    hover.clear();
    if (pageController.getProgress().state === 'running') {
      void pageController.stop();
    }
  });

  chrome.runtime.onMessage.addListener((raw: ContentMessage, _sender, sendResponse) => {
    const handle = async (): Promise<unknown> => {
      if (!raw || typeof raw !== 'object') return { ok: false, message: '消息无效' };
      switch (raw.type) {
        case 'menu/translate-selection': {
          await refreshConfig();
          await overlay.openFromContextMenu(raw.text);
          return { ok: true };
        }
        case 'menu/page-start': {
          await refreshConfig();
          const progress = await pageController.start(raw.scope, raw.displayMode, raw.overrides);
          return { ok: true, progress };
        }
        case 'page/stop': {
          const progress = await pageController.stop();
          return { ok: true, progress };
        }
        case 'page/restore': {
          const progress = await pageController.restore();
          return { ok: true, progress };
        }
        case 'page/display': {
          if (raw.displayMode !== 'bilingual' && raw.displayMode !== 'translation') {
            return { ok: false, message: '显示模式无效' };
          }
          return { ok: true, progress: pageController.setDisplayMode(raw.displayMode) };
        }
        case 'page/retry-failed': {
          const progress = await pageController.retryFailedSegments();
          return { ok: true, progress };
        }
        case 'page/measure': {
          const measure = pageController.measure(raw.scope);
          return { ok: true, measure };
        }
        case 'page/status': {
          return { ok: true, progress: pageController.getProgress() };
        }
        case 'page/toggle-mask': {
          pageController.toggleMask();
          return { ok: true };
        }
        case 'config/changed': {
          await refreshConfig();
          return { ok: true };
        }
        case 'hover/translate': {
          await refreshConfig();
          hover.translateAtPoint();
          return { ok: true };
        }
        case 'input/translate': {
          await refreshConfig();
          input.translateFocused();
          return { ok: true };
        }
        default:
          return { ok: false, message: '不支持的指令' };
      }
    };
    void handle().then(sendResponse);
    return true;
  });
}

if (typeof window !== 'undefined' && typeof chrome !== 'undefined' && chrome.runtime?.id) {
  bootContentScript();
}
