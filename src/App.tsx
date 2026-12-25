import { listen } from '@tauri-apps/api/event';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type SetStateAction,
} from 'react';
import { installBackspaceNavigationGuard } from './desktop/backspaceNavigation';
import {
  AppToastRegion,
  ConfirmDialog,
  dismissTransientToasts,
  publishTransientToast,
} from './components/ui';
import { FloatingTranslateWindow } from './features/FloatingTranslateWindow';
import { SettingsWindow } from './features/SettingsWindow';
import {
  favoriteFromSnapshot,
  eligibleAutoCopyText,
  type FavoriteSelection,
} from './session/historyActions';
import { markSelfCopiedText } from './features/automation/useClipboardListener';
import {
  DEFAULT_SHORTCUTS,
  FACTORY_DEFAULT_APPEARANCE_PREFS,
  FACTORY_DEFAULT_HISTORY_PREFS,
  FACTORY_DEFAULT_OCR_PREFS,
  FACTORY_DEFAULT_TRANSLATE_PREFS,
} from './content/staticCatalog';
import {
  mergeRouteState,
  nextRouteSeq,
  readHistoryDirection,
  isHistoryLeaveLocked,
  replayHistoryTarget,
  restoreHistoryEntry,
  type RouteHistoryState,
} from './session/leaveGuard';
import {
  createOcrTaskSnapshot,
  maskOcrConfig,
  ocrCapturedEndpoint,
  resolveOcrExecutor,
} from './session/ocrTask';
import { visionLangsForPack } from './session/ocrLangs';
export { toggleFavoriteRecord, isItemStarred, filterRetainedOnClear } from './session/importOcr';
import { classifyOcrOutcome } from './capture/ocr-finished.mjs';
import { EMPTY_SCENE, readExperts, readGlossaries, readScene } from './content/types';
import type { Expert, Glossary, ScenePrefs } from './content/types';
import {
  applyOcrCleanup,
  applyProgress,
  buildProductSnapshot,
  cleanLineBreaks,
  historyItemFromInstance,
  ProductTranslateRuntime,
  pruneHistory,
  shouldUseSecondaryTarget,
  type TranslateOrigin,
} from './session/productTranslate';
import {
  automaticInstances,
  enabledProviders,
  isManualProvider,
  taskExpertId,
  taskGlossaryIds,
} from './session/taskSelection';
import { attachFloatLifecycle } from './desktop/floatLifecycle';
import {
  attachTrayActionListener,
  createTrayActionCoordinator,
  runTrayAction,
  type TrayActionType,
  type ActionContext,
  type TrayActionHandlers,
} from './desktop/trayActions';
import type { NormalizedImage, OrderedFragment, TraySessionAction } from './types/media';
import { maskProviderConfig } from './session/translationDispatch';
import { api } from './services/client';
import { setProductAlwaysOnTop } from './desktop/productShell';
import {
  attachCaptureListeners,
  cancelCapture,
  isCaptureSupersededError,
  getCaptureIdentity,
  lastCaptureCrop,
  readSelection,
  rerecognizeLastCrop,
  startCapture,
  type CaptureComplete,
  type CaptureDeliveryPreferences,
  type CaptureIntent,
  type CaptureStartSnapshot,
} from './capture/useCaptureFlow';
import { requestFloatAtCursor } from './desktop/floatWindowSize';
import {
  applyProductWindowChrome,
  detectProductPlatform,
  EMPTY_PRODUCT_SNAPSHOT,
  harmonizeLocalOcrConfig,
  PRODUCT_LOCAL_OCR,
  hideProductWindow,
  showProductWindow,
  isDesktopProduct,
  openDesktopSettings,
  productSurface,
  productWindowMode,
  showProductWindowAtCursor,
} from './desktop/productShell';
import {
  closeDesktopSettings,
  listOcrLanguages,
  loadDesktopSettings,
  mergeAppearancePrefs,
} from './desktop/desktopSettings';
import { readShortcuts } from './desktop/hotkeys';
import type { AppInfo } from './types/app';
import type {
  AppearancePreference,
  HistoryItem,
  HistoryPreference,
  OcrConfig,
  OcrPreference,
  OcrTaskSnapshot,
  ProviderConfig,
  RetranslateRequest,
  ScreenId,
  SettingsLeaveGuard,
  ShortcutItem,
  TranslationPreference,
  TranslationSnapshot,
  WindowMode,
} from './types/ui';

function getInitialRouteState() {
  const params = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search);
  const screen = (params.get('screen') || params.get('scene') || 'translate') as ScreenId;
  const settingsSurface = productSurface() === 'settings';
  return {
    windowMode: (settingsSurface ? 'settings' : 'floating') as WindowMode,
    screen: (settingsSurface
      ? screen.startsWith('settings-')
        ? screen
        : 'settings-services'
      : screen.startsWith('settings-')
        ? 'translate'
        : screen) as ScreenId,
  };
}

export default function App() {
  if (!isDesktopProduct()) {
    return (
      <main className="flex h-screen items-center justify-center bg-canvas p-6 text-sm text-ink-secondary">
        请在桌面应用中使用 LexHalo
      </main>
    );
  }
  return <DesktopApp />;
}

function DesktopApp() {
  const initialRoute = getInitialRouteState();

  const [windowMode, setWindowMode] = useState<WindowMode>(initialRoute.windowMode);
  const [currentScreen, setCurrentScreen] = useState<ScreenId>(initialRoute.screen);

  const shellMode = productWindowMode(windowMode);

  useEffect(() => installBackspaceNavigationGuard(), []);

  const assignWindowMode = (mode: WindowMode) => {
    setWindowMode(productWindowMode(mode));
  };

  const editEpochRef = useRef(0);
  const interactionEpochRef = useRef(0);
  const [sourceText, setSourceTextState] = useState('');
  const sourceTextRef = useRef(sourceText);
  const setSourceText = useCallback((value: SetStateAction<string>) => {
    editEpochRef.current += 1;
    const next = typeof value === 'function' ? value(sourceTextRef.current) : value;
    sourceTextRef.current = next;
    setSourceTextState(next);
  }, []);
  const [themeMode, setThemeMode] = useState<'system' | 'light' | 'dark'>(() => {
    if (typeof window === 'undefined') return 'system';
    const params = new URLSearchParams(window.location.search);
    const t = params.get('theme');
    if (t === 'light' || t === 'dark' || t === 'system') return t;
    return 'system';
  });
  const [isSystemDark, setIsSystemDark] = useState(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? false;
  });

  const [activeSnapshot, setActiveSnapshot] = useState<TranslationSnapshot>(EMPTY_PRODUCT_SNAPSHOT);

  const activeSnapshotRef = useRef<TranslationSnapshot>(activeSnapshot);
  useLayoutEffect(() => {
    activeSnapshotRef.current = activeSnapshot;
  }, [activeSnapshot]);
  const copiedBatchesRef = useRef<Set<string>>(new Set());

  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [ocrConfigs, setOcrConfigs] = useState<OcrConfig[]>([PRODUCT_LOCAL_OCR]);
  const [activeOcrTask, setActiveOcrTask] = useState<OcrTaskSnapshot | null>(null);
  const [installedOcrLanguages, setInstalledOcrLanguages] = useState<string[]>(
    () => PRODUCT_LOCAL_OCR.installedLanguages,
  );
  const liveInstalledLangsRef = useRef<string[]>([]);
  const [floatSourceLang, setFloatSourceLang] = useState('auto');
  const [floatTargetLang, setFloatTargetLang] = useState(
    () => FACTORY_DEFAULT_TRANSLATE_PREFS.primaryTargetLang || 'zh-CN',
  );
  const settingsLeaveRef = useRef<SettingsLeaveGuard | null>(null);
  const productTranslateRef = useRef<ProductTranslateRuntime | null>(new ProductTranslateRuntime());
  const explainTranslateRef = useRef<ProductTranslateRuntime | null>(new ProductTranslateRuntime());
  const explainRevisionRef = useRef(0);
  const explainPendingRef = useRef<{
    sessionId: string;
    revision: number;
    remaining: Set<string>;
    resolve: (text: string) => void;
    reject: (error: Error) => void;
  } | null>(null);
  const pendingProductAppendsRef = useRef(new Set<string>());
  const [pendingCloudUpload, setPendingCloudUploadState] = useState<{
    instanceId: string;
    intent: CaptureIntent;
    sessionId?: number;
    requestId?: number;
    runId?: number;
    snapshot?: CaptureStartSnapshot;
    operation?: number;
    edit?: number;
  } | null>(null);
  const pendingCloudUploadRef = useRef(pendingCloudUpload);
  const setPendingCloudUpload = useCallback((pending: typeof pendingCloudUpload) => {
    pendingCloudUploadRef.current = pending;
    setPendingCloudUploadState(pending);
  }, []);
  const captureBusyRef = useRef(false);
  const skipPopRef = useRef<'ignore' | 'apply' | null>(null);
  const pendingHistoryDirRef = useRef<'back' | 'forward' | null>(null);

  const clearPendingHistoryTxn = () => {
    pendingHistoryDirRef.current = null;
  };
  const routeSeqRef = useRef(
    typeof window !== 'undefined' && typeof window.history.state?.seq === 'number'
      ? (window.history.state.seq as number)
      : 0,
  );

  // 设置偏好与历史由 App 维护，关闭设置窗口后保留。
  const [translatePrefs, setTranslatePrefs] = useState<TranslationPreference>(
    FACTORY_DEFAULT_TRANSLATE_PREFS,
  );
  const [experts, setExperts] = useState<Expert[]>([]);
  const [glossaries, setGlossaries] = useState<Glossary[]>([]);
  const [scenePrefs, setScenePrefs] = useState<ScenePrefs>(EMPTY_SCENE);
  const [taskExpertOverride, setTaskExpertOverride] = useState<string | null | undefined>(
    undefined,
  );
  const [taskGlossaryOverride, setTaskGlossaryOverride] = useState<string[] | null>(null);
  const [ocrPrefs, setOcrPrefs] = useState<OcrPreference>(FACTORY_DEFAULT_OCR_PREFS);
  const [appearancePrefs, setAppearancePrefs] = useState<AppearancePreference>(
    FACTORY_DEFAULT_APPEARANCE_PREFS,
  );
  const [historyPrefs, setHistoryPrefs] = useState<HistoryPreference>(
    FACTORY_DEFAULT_HISTORY_PREFS,
  );
  const historyPrefsRef = useRef(historyPrefs);
  const providersRef = useRef(providers);
  const translatePrefsRef = useRef(translatePrefs);
  const expertsRef = useRef(experts);
  const glossariesRef = useRef(glossaries);
  const sceneRef = useRef(scenePrefs);
  const taskExpertRef = useRef(taskExpertOverride);
  const taskOriginRef = useRef<TranslateOrigin>('input');
  const taskGlossaryRef = useRef(taskGlossaryOverride);
  const historyVersionRef = useRef(0);
  const networkRef = useRef<{
    proxyMode: string;
    proxyUrl: string;
    timeoutMs: number;
    proxyHost: string;
    proxyPort: number;
    proxyUsername: string;
  }>({
    proxyMode: 'system',
    proxyUrl: '',
    timeoutMs: 15000,
    proxyHost: '',
    proxyPort: 0,
    proxyUsername: '',
  });
  const [shortcuts, setShortcuts] = useState<ShortcutItem[]>(DEFAULT_SHORTCUTS);
  const [historyList, setHistoryList] = useState<HistoryItem[]>([]);

  const [isImageSessionOpen, setIsImageSessionOpenState] = useState(false);
  const imageSessionOpenRef = useRef(false);
  const [imageFragments, setImageFragments] = useState<OrderedFragment[]>([]);
  const [pendingSessionAction, setPendingSessionAction] = useState<TraySessionAction | null>(null);
  const [pendingClipboardDraft, setPendingClipboardDraft] = useState<{
    text: string;
    epoch: number;
    ticket: number;
    isValid: () => boolean;
  } | null>(null);
  const sessionActionTicketRef = useRef(0);
  const isPickerActiveRef = useRef(false);
  const pendingDeliveryResolvers = useRef<Map<number, () => void>>(new Map());
  const trayCoordinatorRef = useRef(createTrayActionCoordinator());
  const aliveRef = useRef(true);
  const currentScreenRef = useRef(currentScreen);
  useLayoutEffect(() => {
    currentScreenRef.current = currentScreen;
  }, [currentScreen]);
  const [capturePreviewTask, setCapturePreviewTask] = useState<OcrTaskSnapshot | null>(null);
  const captureReturnRef = useRef<{ operation: number; screen: ScreenId; edit: number } | null>(
    null,
  );
  const captureFloatShownRef = useRef(false);
  const floatSourceLangRef = useRef(floatSourceLang);
  useLayoutEffect(() => {
    floatSourceLangRef.current = floatSourceLang;
  }, [floatSourceLang]);
  const floatTargetLangRef = useRef(floatTargetLang);
  useLayoutEffect(() => {
    floatTargetLangRef.current = floatTargetLang;
  }, [floatTargetLang]);

  const handleSourceTextChange = setSourceText;

  const handleActiveOcrTaskChange = (task: OcrTaskSnapshot) => {
    interactionEpochRef.current += 1;
    if (capturePreviewTask) setCapturePreviewTask(task);
    else setActiveOcrTask(task);
  };

  const handleActionConsumed = useCallback((ticket: number) => {
    const resolve = pendingDeliveryResolvers.current.get(ticket);
    if (resolve) {
      pendingDeliveryResolvers.current.delete(ticket);
      resolve();
    }
    setPendingSessionAction((curr) => (curr?.ticket === ticket ? null : curr));
  }, []);

  const settlePendingDelivery = useCallback(() => {
    for (const resolve of pendingDeliveryResolvers.current.values()) resolve();
    pendingDeliveryResolvers.current.clear();
    if (aliveRef.current) setPendingSessionAction(null);
  }, []);

  const invalidatePendingCloudUpload = () => {
    if (!pendingCloudUploadRef.current) return;
    setPendingCloudUpload(null);
    setCapturePreviewTask(null);
    captureBusyRef.current = false;
    void cancelCapture().catch(() => undefined);
  };

  const beginTaskOperation = () => {
    invalidatePendingCloudUpload();
    interactionEpochRef.current += 1;
    trayCoordinatorRef.current.invalidate();
    settlePendingDelivery();
    setPendingClipboardDraft(null);
    return interactionEpochRef.current;
  };

  const beginTrayOperation = () => {
    invalidatePendingCloudUpload();
    interactionEpochRef.current += 1;
    settlePendingDelivery();
    setPendingClipboardDraft(null);
  };

  const setIsImageSessionOpen = useCallback(
    (update: SetStateAction<boolean>) => {
      const next = typeof update === 'function' ? update(imageSessionOpenRef.current) : update;
      if (next === imageSessionOpenRef.current) return;
      imageSessionOpenRef.current = next;
      if (!next) {
        interactionEpochRef.current += 1;
        trayCoordinatorRef.current.invalidate();
        settlePendingDelivery();
        setImageFragments((items) =>
          items.flatMap((item) => {
            if (item.status !== 'pending' || item.sessionId) return [item];
            return item.text ? [{ ...item, status: 'canceled' as const }] : [];
          }),
        );
      }
      setIsImageSessionOpenState(next);
    },
    [settlePendingDelivery],
  );

  useEffect(() => {
    aliveRef.current = true;
    const coordinator = trayCoordinatorRef.current;
    const deliveries = pendingDeliveryResolvers.current;
    return () => {
      aliveRef.current = false;
      coordinator.invalidate();
      for (const resolve of deliveries.values()) resolve();
      deliveries.clear();
    };
  }, []);

  const deliverImages = (images: NormalizedImage[], context: ActionContext): Promise<void> =>
    new Promise((resolve) => {
      if (!context.isValid() || !aliveRef.current) return resolve();
      const ticket = ++sessionActionTicketRef.current;
      pendingDeliveryResolvers.current.set(ticket, resolve);
      setPendingSessionAction({
        type: 'import-images',
        ticket,
        images,
        isValid: () => aliveRef.current && imageSessionOpenRef.current && context.isValid(),
      });
    });

  // 本地服务状态
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const appInfoRef = useRef(appInfo);
  useLayoutEffect(() => {
    appInfoRef.current = appInfo;
  }, [appInfo]);
  const [captureNotice, setCaptureNotice] = useState<string | null>(null);
  const captureToastIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!captureNotice) return;
    captureToastIdRef.current = publishTransientToast(
      captureToastIdRef.current,
      captureNotice,
      'warning',
    );
  }, [captureNotice]);
  useEffect(
    () => () => {
      captureToastIdRef.current = null;
      dismissTransientToasts();
    },
    [],
  );
  const captureRuntimeRef = useRef({
    applyScreen: (() => undefined) as (screen: ScreenId) => void,
    ocrConfigs,
    ocrPrefs,
    floatSourceLang,
    floatTargetLang,
    activeOcrTask: null as OcrTaskSnapshot | null,
  });
  const allowCloseRef = useRef(false);

  useEffect(() => {
    historyPrefsRef.current = historyPrefs;
  }, [historyPrefs]);
  useEffect(() => {
    providersRef.current = providers;
  }, [providers]);
  useEffect(() => {
    translatePrefsRef.current = translatePrefs;
  }, [translatePrefs]);
  useEffect(() => {
    expertsRef.current = experts;
    glossariesRef.current = glossaries;
    sceneRef.current = scenePrefs;
    taskExpertRef.current = taskExpertOverride;
    taskGlossaryRef.current = taskGlossaryOverride;
  }, [experts, glossaries, scenePrefs, taskExpertOverride, taskGlossaryOverride]);

  const persistHistoryIfEnabled = (snapshot: TranslationSnapshot, instanceId: string) => {
    const prefs = historyPrefsRef.current;
    if (!prefs.enabled) return;
    const item = historyItemFromInstance(snapshot, instanceId);
    if (!item) return;
    void api
      .saveHistoryRecords([item], { mode: 'upsert', version: historyVersionRef.current })
      .then((file) => {
        if ((file.version ?? 0) < historyVersionRef.current) return;
        historyVersionRef.current = file.version;
        setHistoryList(pruneHistory(file.items as HistoryItem[], prefs.retentionDays));
      })
      .catch((error) => {
        setCaptureNotice(error instanceof Error ? error.message : '历史保存失败，可稍后重试');
      });
  };

  const handleToggleFavorite = (payload: FavoriteSelection) => {
    const res = favoriteFromSnapshot(activeSnapshotRef.current, payload, historyList);
    if (!res) {
      setCaptureNotice('当前结果已更新，请重新选择收藏');
      return;
    }

    // 使用 setStar 更新收藏状态，不覆盖记录内容。
    // 持久化成功再更新收藏，失败保留原 UI 状态 + 邻近反馈
    void api
      .saveHistoryRecords([res.itemToSave], {
        mode: 'setStar',
        version: historyVersionRef.current,
      })
      .then((file) => {
        if ((file.version ?? 0) >= historyVersionRef.current) {
          historyVersionRef.current = file.version;
          setHistoryList(
            pruneHistory(file.items as HistoryItem[], historyPrefsRef.current.retentionDays),
          );
        }
      })
      .catch((error) => {
        setCaptureNotice(error instanceof Error ? error.message : '收藏状态保存失败');
      });
  };

  useEffect(() => {
    const product = productTranslateRef.current;
    const explainRuntime = explainTranslateRef.current;
    if (explainRuntime) {
      void explainRuntime.attach((event) => {
        const pending = explainPendingRef.current;
        if (!pending) return;
        if (event.sessionId !== pending.sessionId || event.requestId !== pending.revision) return;
        if (event.status === 'success' && event.text?.trim()) {
          explainPendingRef.current = null;
          pending.resolve(event.text.trim());
          void explainRuntime.cancel().catch(() => undefined);
          return;
        }
        if (
          event.status === 'error' ||
          event.status === 'cancelled' ||
          event.status === 'success'
        ) {
          pending.remaining.delete(event.instanceId);
          if (pending.remaining.size === 0) {
            explainPendingRef.current = null;
            if (event.status === 'cancelled') {
              const abortError = new Error('The operation was aborted');
              abortError.name = 'AbortError';
              pending.reject(abortError);
            } else {
              pending.reject(new Error(event.error || 'AI 解释未完成，请检查服务配置或稍后重试。'));
            }
          }
        }
      });
    }
    if (product) {
      void product.attach((event) => {
        const prev = activeSnapshotRef.current;
        // 保留已有事件过期 identity 过滤
        if (prev.sessionId && event.sessionId !== prev.sessionId) return;
        if (prev.revision && event.requestId !== prev.revision) return;
        const currentItem = prev.instanceResults?.find(
          (item) => item.instanceId === event.instanceId,
        );
        if (typeof currentItem?.runId === 'number' && event.runId !== currentItem.runId) {
          return;
        }

        const next = applyProgress(prev, event);
        if (next === prev) return;
        activeSnapshotRef.current = next;
        setActiveSnapshot(next);

        // 持久化与剪贴板操作在状态更新函数外执行。
        if (event.status === 'success') {
          persistHistoryIfEnabled(next, event.instanceId);
        }

        // 自动复制应为当前批次确定首选成功：按 snapshot.instanceResults 顺序，
        // 只有更前项全已失败/终止才复制后项，首选尚在运行时不得先复制后项；同批只复制一次，旧 event 不得复制，无成功不复制。
        if (translatePrefsRef.current?.autoCopyTranslation) {
          const batchKey = `${next.sessionId ?? ''}:${next.revision ?? 1}`;
          if (!copiedBatchesRef.current.has(batchKey)) {
            const eligibleText = eligibleAutoCopyText(next);
            if (eligibleText) {
              copiedBatchesRef.current.add(batchKey);
              if (copiedBatchesRef.current.size > 128) {
                const oldest = copiedBatchesRef.current.values().next().value;
                if (oldest) copiedBatchesRef.current.delete(oldest);
              }
              markSelfCopiedText(eligibleText);
              void api.writeClipboardText(eligibleText).catch((error) => {
                const live = activeSnapshotRef.current;
                if (`${live.sessionId ?? ''}:${live.revision ?? 1}` !== batchKey) return;
                setCaptureNotice(
                  error instanceof Error ? error.message : '译文复制失败，请手动复制',
                );
              });
            }
          }
        }
      });
    }
    return () => {
      if (explainPendingRef.current) {
        const pending = explainPendingRef.current;
        explainPendingRef.current = null;
        const abortError = new Error('The operation was aborted');
        abortError.name = 'AbortError';
        pending.reject(abortError);
      }
      product?.dispose();
      explainRuntime?.dispose();
    };
  }, []);

  const cancelExplainWordFromFloating = (target?: { sessionId?: string; revision?: number }) => {
    const pending = explainPendingRef.current;
    if (!pending) {
      void explainTranslateRef.current?.cancel().catch(() => undefined);
      return;
    }
    if (target?.sessionId && target.sessionId !== pending.sessionId) return;
    if (typeof target?.revision === 'number' && target.revision !== pending.revision) return;

    explainPendingRef.current = null;
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    pending.reject(abortError);
    void explainTranslateRef.current?.cancel().catch(() => undefined);
  };

  const explainWordFromFloating = async (args: {
    word: string;
    targetLang: string;
    expertId: string;
    instanceIds: string[];
  }): Promise<string> => {
    const trimmed = args.word.trim();
    if (!trimmed) {
      throw new Error('请输入要解释的词条。');
    }
    const requestedIds = new Set(args.instanceIds);
    const candidates = enabledProviders(providersRef.current).filter(
      (provider) => !isManualProvider(provider) && requestedIds.has(provider.id),
    );
    if (candidates.length === 0) {
      throw new Error('请先启用支持专家的自动翻译服务。');
    }
    if (!explainTranslateRef.current) {
      throw new Error('词条解释服务不可用。');
    }

    // 新请求开始前正确结束旧 pending；取消准确旧 runtime 请求
    if (explainPendingRef.current) {
      const oldPending = explainPendingRef.current;
      explainPendingRef.current = null;
      const abortError = new Error('The operation was aborted');
      abortError.name = 'AbortError';
      oldPending.reject(abortError);
      void explainTranslateRef.current?.cancel().catch(() => undefined);
    }

    const revision = ++explainRevisionRef.current;
    const snapshot = buildProductSnapshot({
      sourceText: trimmed,
      sourceLang: 'auto',
      targetLang: args.targetLang,
      providers: candidates,
      revision,
      origin: 'input',
    });
    if (!snapshot.sessionId) {
      throw new Error('无法创建词条解释会话。');
    }
    const sessionId = snapshot.sessionId;
    return new Promise<string>((resolve, reject) => {
      explainPendingRef.current = {
        sessionId,
        revision,
        remaining: new Set(candidates.map((item) => item.id)),
        resolve,
        reject,
      };
      void explainTranslateRef.current
        ?.start(
          snapshot,
          candidates.map((item) => item.id),
          {
            network: networkRef.current,
            expertId: args.expertId,
            glossaryIds: [],
          },
        )
        .catch((error) => {
          if (
            explainPendingRef.current?.sessionId === sessionId &&
            explainPendingRef.current.revision === revision
          ) {
            explainPendingRef.current = null;
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
    });
  };

  const beginProductTranslation = (args: {
    sourceText: string;
    sourceLang: string;
    targetLang: string;
    origin: TranslateOrigin;
    revision?: number;
    originalRecordId?: string;
    expertId?: string;
    instanceIds?: string[];
    detectedLanguage?: string | null;
    detectedConfidence?: number;
  }) => {
    beginTaskOperation();
    cancelExplainWordFromFloating();
    taskOriginRef.current = args.origin;
    const prefs = translatePrefsRef.current;
    const text = prefs.cleanLineBreaks ? cleanLineBreaks(args.sourceText) : args.sourceText;
    let targetLang = args.targetLang;
    if (
      shouldUseSecondaryTarget({
        sourceText: args.sourceText,
        sourceLang: args.sourceLang,
        targetLang,
        primary: prefs.primaryTargetLang,
        secondary: prefs.secondaryTargetLang,
        detectedLanguage: args.detectedLanguage,
        detectedConfidence: args.detectedConfidence,
        confidenceThreshold: prefs.languageDetectConfidence,
      })
    ) {
      targetLang = prefs.secondaryTargetLang;
    }
    setSourceText(args.sourceText);
    setFloatSourceLang(args.sourceLang);
    setFloatTargetLang(targetLang);
    const scene = sceneRef.current;
    const all = providersRef.current;
    const requestedIds = args.instanceIds ? new Set(args.instanceIds) : null;
    const auto = automaticInstances(all, args.origin, scene).filter(
      (provider) => !requestedIds || requestedIds.has(provider.id),
    );
    if (args.expertId !== undefined) {
      taskExpertRef.current = args.expertId;
      setTaskExpertOverride(args.expertId);
    }
    const enabled = enabledProviders(all);
    let snapshot = buildProductSnapshot({
      sourceText: text,
      sourceLang: args.sourceLang,
      targetLang,
      providers: auto,
      revision: args.revision,
      origin: args.origin,
      originalRecordId: args.originalRecordId,
    });
    if (auto.length === 0) {
      snapshot = {
        ...snapshot,
        guidance: enabled.some(isManualProvider) ? 'only-on-demand' : 'no-enabled-instances',
      };
    }
    activeSnapshotRef.current = snapshot;
    setActiveSnapshot(snapshot);
    if (snapshot.guidance === 'no-enabled-instances') {
      return;
    }
    void productTranslateRef.current
      ?.start(
        snapshot,
        auto.map((item) => item.id),
        {
          network: networkRef.current,
          expertId: args.expertId ?? taskExpertId(scene, taskExpertRef.current),
          glossaryIds: taskGlossaryIds(scene, taskGlossaryRef.current),
          freezeInstanceIds: enabled.map((item) => item.id),
        },
      )
      .catch((error) => {
        const runtime = productTranslateRef.current;
        if (!runtime?.ownsSnapshot(snapshot)) return;
        const message = error instanceof Error ? error.message : String(error);
        const failed = runtime
          .markCommandFailed(snapshot, message)
          .filter((event) => runtime.ownsRun(snapshot, event.instanceId, event.runId));
        if (failed.length === 0) {
          if (!snapshot.instanceResults?.length) setCaptureNotice(message);
          return;
        }
        let stillCurrent = false;
        failed.forEach((event) => {
          setActiveSnapshot((current) => {
            if (
              current.sessionId !== snapshot.sessionId ||
              current.revision !== snapshot.revision
            ) {
              return current;
            }
            stillCurrent = true;
            return applyProgress(current, event);
          });
        });
        if (stillCurrent) setCaptureNotice(message);
      });
  };

  const retryProductInstance = (instanceId: string) => {
    const snapshot = activeSnapshot;
    if (!snapshot.sessionId) return;
    let boundRun = 0;
    void productTranslateRef.current
      ?.retry(snapshot, instanceId, {
        network: networkRef.current,
        onBound: (runId) => {
          boundRun = runId;
          const runtime = productTranslateRef.current;
          if (!runtime?.ownsRun(snapshot, instanceId, runId)) return;
          setActiveSnapshot((current) => {
            if (
              current.sessionId !== snapshot.sessionId ||
              current.revision !== snapshot.revision
            ) {
              return current;
            }
            return {
              ...current,
              instanceResults: current.instanceResults?.map((item) =>
                item.instanceId === instanceId
                  ? {
                      ...item,
                      runId,
                      status: 'pending' as const,
                      error: undefined,
                      text: undefined,
                    }
                  : item,
              ),
            };
          });
        },
      })
      .catch((error) => {
        const runtime = productTranslateRef.current;
        if (!runtime?.ownsSnapshot(snapshot)) return;
        if (boundRun > 0 && !runtime.ownsRun(snapshot, instanceId, boundRun)) return;
        if (
          boundRun <= 0 &&
          !runtime.ownsRun(
            snapshot,
            instanceId,
            snapshot.instanceResults?.find((item) => item.instanceId === instanceId)?.runId ?? 0,
          )
        ) {
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        const failed = runtime.markCommandFailed(snapshot, message, {
          instanceId,
          runId: boundRun || undefined,
        });
        let stillCurrent = false;
        failed.forEach((event) => {
          setActiveSnapshot((current) => {
            if (
              current.sessionId !== snapshot.sessionId ||
              current.revision !== snapshot.revision
            ) {
              return current;
            }
            stillCurrent = true;
            return applyProgress(current, event);
          });
        });
        if (stillCurrent) setCaptureNotice(message);
      });
  };

  const appendProductInstance = (instanceId: string) => {
    const snapshot = activeSnapshot;
    const provider = providersRef.current.find((item) => item.id === instanceId);
    if (!snapshot.sessionId || !provider || !productTranslateRef.current) return;
    if (snapshot.instanceResults?.some((item) => item.instanceId === instanceId)) return;
    const appendKey = `${snapshot.sessionId}:${snapshot.revision}:${instanceId}`;
    if (pendingProductAppendsRef.current.has(appendKey)) return;
    pendingProductAppendsRef.current.add(appendKey);
    const scene = sceneRef.current;
    let boundRun = 0;
    const addResult = (runId: number) => {
      boundRun = runId;
      if (!productTranslateRef.current?.ownsRun(snapshot, instanceId, runId)) return;
      setActiveSnapshot((current) => {
        if (current.sessionId !== snapshot.sessionId || current.revision !== snapshot.revision) {
          return current;
        }
        if (current.instanceResults?.some((item) => item.instanceId === instanceId)) return current;
        return {
          ...current,
          guidance: null,
          instanceResults: [
            ...(current.instanceResults ?? []),
            {
              instanceId: provider.id,
              instanceName: provider.name,
              type: provider.type,
              status: 'pending' as const,
              runId,
              capturedConfig: maskProviderConfig(provider),
            },
          ],
        };
      });
    };
    void productTranslateRef.current
      ?.append(snapshot, instanceId, {
        network: networkRef.current,
        expertId: taskExpertId(scene, taskExpertRef.current),
        glossaryIds: taskGlossaryIds(scene, taskGlossaryRef.current),
        onBound: addResult,
      })
      .catch((error) => {
        const runtime = productTranslateRef.current;
        if (!runtime?.ownsSnapshot(snapshot)) return;
        if (boundRun > 0 && !runtime.ownsRun(snapshot, instanceId, boundRun)) return;
        const message = error instanceof Error ? error.message : String(error);
        if (boundRun > 0) {
          const event = runtime.markCommandFailed(snapshot, message, {
            instanceId,
            runId: boundRun,
          })[0];
          if (event) setActiveSnapshot((current) => applyProgress(current, event));
        }
        setCaptureNotice(message);
      })
      .finally(() => pendingProductAppendsRef.current.delete(appendKey));
  };

  const applyTaskContent = (selection: { expertId: string | null; glossaryIds: string[] }) => {
    taskExpertRef.current = selection.expertId;
    taskGlossaryRef.current = selection.glossaryIds;
    setTaskExpertOverride(selection.expertId);
    setTaskGlossaryOverride(selection.glossaryIds);
    if (!sourceText.trim()) return;
    beginProductTranslation({
      sourceText,
      sourceLang: floatSourceLang,
      targetLang: floatTargetLang,
      origin: taskOriginRef.current,
    });
  };

  const rerecognizeOptions = (confirmUpload = false, instanceId?: string) => {
    const task = captureRuntimeRef.current.activeOcrTask;
    const id = instanceId ?? task?.instanceId;
    const type =
      task && task.instanceId === id
        ? task.instanceType
        : captureRuntimeRef.current.ocrConfigs.find((config) => config.id === id)?.type;
    return {
      provider: type ?? 'unsupported-ocr',
      instanceId: id,
      confirmUpload,
    };
  };

  const applyHistoryFile = (file: { version?: number; items?: HistoryItem[] }) => {
    const version = file.version ?? 0;
    if (version < historyVersionRef.current) return false;
    historyVersionRef.current = version;
    if (Array.isArray(file.items)) {
      setHistoryList(pruneHistory(file.items, historyPrefsRef.current.retentionDays));
    }
    return true;
  };

  const persistHistoryList = (next: HistoryItem[]): Promise<HistoryItem[]> => {
    return api
      .saveHistoryRecords(next, { mode: 'replace', version: historyVersionRef.current })
      .then((file) => {
        applyHistoryFile(file as { version?: number; items?: HistoryItem[] });
        return (file.items as HistoryItem[]) ?? next;
      })
      .catch((error) => {
        setCaptureNotice(error instanceof Error ? error.message : '历史保存失败');
        throw error;
      });
  };

  const applyOfficialCaptureResult = (result: CaptureComplete) => {
    const shownWhileScanning = captureFloatShownRef.current;
    captureFloatShownRef.current = false;
    const previous = captureReturnRef.current;
    if (
      !aliveRef.current ||
      (previous &&
        (previous.operation !== interactionEpochRef.current ||
          previous.edit !== editEpochRef.current))
    )
      return;
    setCapturePreviewTask(null);
    const runtime = captureRuntimeRef.current;
    const baseDeliveryPrefs = result.ocrPreferences ?? runtime.ocrPrefs;
    const cropAction = result.crop.action;
    const deliveryPrefs =
      cropAction === 'silent-copy'
        ? { ...baseDeliveryPrefs, autoCopyOcrText: true, silentOcr: true }
        : cropAction === 'ocr' || cropAction === 'formula' || cropAction === 'qr'
          ? { ...baseDeliveryPrefs, silentOcr: false }
          : baseDeliveryPrefs;
    const outcome = classifyOcrOutcome({
      class: result.ocrClass,
      text: result.text,
      error: result.error,
    });
    if (outcome.kind === 'cancelled') {
      setCaptureNotice(null);
      runtime.applyScreen(previous?.screen ?? 'translate');
      return;
    }
    const silentSuccess =
      result.intent === 'ocr' && outcome.kind === 'success' && Boolean(deliveryPrefs.silentOcr);
    if (!silentSuccess) {
      if (shownWhileScanning) void showProductWindow();
      else void showProductWindowAtCursor();
    }
    if (outcome.kind === 'failed') {
      setCaptureNotice(outcome.error ?? '识别失败');
    } else if (outcome.kind === 'empty') {
      setCaptureNotice('未识别到文字');
    } else {
      setCaptureNotice(null);
    }

    if (cropAction === 'qr') {
      void api
        .recognizeQr(result.crop.data_url)
        .then((qr) => {
          if (!aliveRef.current) return;
          const joined = (qr.values ?? []).join('\n').trim();
          if (joined) {
            markSelfCopiedText(joined);
            void api.writeClipboardText(joined).catch(() => {});
            setCaptureNotice(`已解析二维码并复制：${joined}`);
          } else {
            setCaptureNotice('未检测到二维码内容');
          }
        })
        .catch(() => {
          if (aliveRef.current) setCaptureNotice('二维码解析失败');
        });
    }

    const cropTask = {
      configs: [],
      defaultInstanceId: result.instanceId ?? runtime.ocrPrefs.defaultInstanceId,
      languageId: result.languageId ?? runtime.ocrPrefs.selectedLanguagePack,
      boundInstance: result.instanceId
        ? {
            instanceId: result.instanceId,
            instanceName: result.instanceName,
            instanceType: result.instanceType,
            maskedConfig: result.maskedConfig,
            capturedEndpoint: result.capturedEndpoint,
          }
        : undefined,
      originalResult: outcome.text,
      sliceIdentity: `slice-capture-${result.crop.session_id}`,
      sliceImageUrl: result.crop.data_url,
      sliceWidth: result.crop.width,
      sliceHeight: result.crop.height,
      monitorId: result.crop.monitor_id,
      region: {
        x: result.crop.x,
        y: result.crop.y,
        width: result.crop.width,
        height: result.crop.height,
      },
      allowFixtureFallback: false,
    };

    if (result.intent === 'ocr') {
      const cleaned =
        outcome.kind === 'success' ? applyOcrCleanup(outcome.text, deliveryPrefs) : outcome.text;
      let deliveryRoute = routeSeqRef.current;
      if (outcome.kind === 'success' && cleaned.trim() && deliveryPrefs.autoCopyOcrText) {
        const copyTicket = getCaptureIdentity().ticket;
        const copyEdit = editEpochRef.current;
        const copyOperation = interactionEpochRef.current;
        markSelfCopiedText(cleaned);
        void api.writeClipboardText(cleaned).catch((error) => {
          if (
            !aliveRef.current ||
            getCaptureIdentity().ticket !== copyTicket ||
            routeSeqRef.current !== deliveryRoute ||
            editEpochRef.current !== copyEdit ||
            interactionEpochRef.current !== copyOperation
          )
            return;
          setCaptureNotice(
            error instanceof Error ? error.message : '识别成功，但复制失败，请手动复制',
          );
          const id = `copy-recovery-${copyTicket}`;
          setImageFragments((items) =>
            items.some((item) => item.id === id)
              ? items
              : [
                  ...items,
                  {
                    id,
                    imageDataUrl: result.crop.data_url,
                    text: cleaned,
                    status: 'done',
                    revision: 1,
                    width: result.crop.width,
                    height: result.crop.height,
                  },
                ],
          );
          setIsImageSessionOpen(true);
          runtime.applyScreen('ocr-in-situ');
          void showProductWindowAtCursor();
        });
      }
      if (silentSuccess) {
        runtime.applyScreen(previous?.screen ?? 'translate');
        deliveryRoute = routeSeqRef.current;
        return;
      }
      if (outcome.kind !== 'success' && runtime.activeOcrTask) {
        runtime.applyScreen(previous?.screen ?? 'ocr-in-situ');
        return;
      }
      setActiveOcrTask(createOcrTaskSnapshot({ ...cropTask, originalResult: cleaned }));
      if (cropAction === 'formula') {
        const fid = `formula-${result.crop.session_id}`;
        setImageFragments((items) =>
          items.some((item) => item.id === fid)
            ? items
            : [
                ...items,
                {
                  id: fid,
                  imageDataUrl: result.crop.data_url,
                  text: outcome.kind === 'success' ? cleaned : '',
                  status: outcome.kind === 'success' ? 'done' : 'error',
                  error: outcome.kind === 'failed' ? outcome.error : undefined,
                  revision: 1,
                  width: result.crop.width,
                  height: result.crop.height,
                },
              ],
        );
        setIsImageSessionOpen(true);
      }
      runtime.applyScreen(
        outcome.kind === 'empty'
          ? 'ocr-empty'
          : outcome.kind === 'failed'
            ? 'ocr-failed'
            : 'ocr-in-situ',
      );
      deliveryRoute = routeSeqRef.current;
      return;
    }

    if (outcome.kind !== 'success') {
      runtime.applyScreen('translate');
      return;
    }

    const cleaned = applyOcrCleanup(outcome.text, runtime.ocrPrefs);
    setSourceText(cleaned);
    beginProductTranslation({
      sourceText: cleaned,
      sourceLang: runtime.floatSourceLang,
      targetLang: runtime.floatTargetLang,
      origin: 'screenshot',
    });
    runtime.applyScreen('translate');
  };

  const applyOfficialSelection = (text: string) => {
    markSelfCopiedText(text);
    setCaptureNotice(null);
    beginProductTranslation({
      sourceText: text,
      sourceLang: captureRuntimeRef.current.floatSourceLang,
      targetLang: captureRuntimeRef.current.floatTargetLang,
      origin: 'selection',
    });
    captureRuntimeRef.current.applyScreen('translate');
  };

  const resolveCaptureSnapshot = (
    overrides?: Partial<CaptureDeliveryPreferences>,
  ): { ok: true; snapshot: CaptureStartSnapshot } | { ok: false; reason: string } => {
    const runtime = captureRuntimeRef.current;
    const task = runtime.activeOcrTask;
    const ocrPreferences = {
      autoCopyOcrText: Boolean(overrides?.autoCopyOcrText ?? runtime.ocrPrefs.autoCopyOcrText),
      silentOcr: Boolean(overrides?.silentOcr ?? runtime.ocrPrefs.silentOcr),
      removeLineBreaks: overrides?.removeLineBreaks ?? runtime.ocrPrefs.removeLineBreaks,
      removeSpaces: overrides?.removeSpaces ?? runtime.ocrPrefs.removeSpaces,
    };
    if (task) {
      return {
        ok: true,
        snapshot: {
          languageId: task.languageId ?? runtime.ocrPrefs.selectedLanguagePack,
          ocrPreferences,
          instanceId: task.instanceId,
          instanceName: task.instanceName,
          instanceType: task.instanceType,
          maskedConfig: task.maskedConfig,
          capturedEndpoint: task.capturedEndpoint,
        },
      };
    }
    const resolved = resolveOcrExecutor({
      configs: runtime.ocrConfigs,
      engine: runtime.ocrPrefs.engine,
      defaultInstanceId: runtime.ocrPrefs.defaultInstanceId,
    });
    if (!resolved.ok) return { ok: false, reason: resolved.reason };
    return {
      ok: true,
      snapshot: {
        languageId: runtime.ocrPrefs.selectedLanguagePack,
        ocrPreferences,
        instanceId: resolved.config.id,
        instanceName: resolved.config.name,
        instanceType: resolved.config.type,
        maskedConfig: maskOcrConfig(resolved.config),
        capturedEndpoint: ocrCapturedEndpoint(resolved.config),
      },
    };
  };

  const currentCaptureSnapshot = (): CaptureStartSnapshot | undefined => {
    const resolved = resolveCaptureSnapshot();
    return resolved.ok ? resolved.snapshot : undefined;
  };

  const runOfficialCapture = (
    intent: CaptureIntent,
    overrides?: Partial<CaptureDeliveryPreferences>,
  ) => {
    if (getCaptureIdentity().inflight) return;
    setCaptureNotice(null);
    const resolved = resolveCaptureSnapshot(overrides);
    if (!resolved.ok) {
      setCaptureNotice(resolved.reason);
      void showProductWindowAtCursor();
      return;
    }
    void startCapture(
      intent,
      visionLangsForPack(resolved.snapshot.languageId),
      resolved.snapshot,
    ).catch((error) => {
      if (isCaptureSupersededError(error)) return;
      setCaptureNotice(error instanceof Error ? error.message : String(error));
      void showProductWindowAtCursor();
    });
  };

  const runOfficialCancel = () => {
    captureBusyRef.current = false;
    captureFloatShownRef.current = false;
    setPendingCloudUpload(null);
    setCapturePreviewTask(null);
    const operation = interactionEpochRef.current;
    void cancelCapture()
      .then(() => {
        if (!aliveRef.current || interactionEpochRef.current !== operation) return;
        setCaptureNotice(null);
        captureRuntimeRef.current.applyScreen(captureReturnRef.current?.screen ?? 'translate');
      })
      .catch((error) => {
        captureBusyRef.current = false;
        setCaptureNotice(error instanceof Error ? error.message : String(error));
      });
  };

  const stillSameCloudPending = (pending: {
    instanceId: string;
    intent: CaptureIntent;
    sessionId?: number | null;
    requestId?: number;
    runId?: number;
    epoch?: number;
    ticket?: number;
  }) => {
    const identity = getCaptureIdentity();
    if (identity.gone) return false;
    if (pending.epoch != null && identity.epoch !== pending.epoch) return false;
    if (pending.ticket != null && identity.ticket !== pending.ticket) return false;
    if (identity.abort) return false;
    if (pending.sessionId != null && identity.sessionId !== pending.sessionId) return false;
    if (pending.requestId != null && identity.requestId !== pending.requestId) return false;
    if (pending.runId != null && identity.ocrRunId !== pending.runId) return false;
    const crop = lastCaptureCrop();
    if (!crop) return false;
    if (pending.sessionId != null && crop.session_id !== pending.sessionId) return false;
    return true;
  };

  const resolvePendingCloudUpload = (accepted: boolean) => {
    const pending = pendingCloudUploadRef.current;
    const identity = getCaptureIdentity();
    setPendingCloudUpload(null);
    setCapturePreviewTask(null);
    if (!pending) {
      captureBusyRef.current = false;
      return;
    }
    if (
      pending.operation !== interactionEpochRef.current ||
      pending.edit !== editEpochRef.current
    ) {
      captureBusyRef.current = false;
      void cancelCapture().catch(() => undefined);
      return;
    }
    const ticket = {
      sessionId: pending.sessionId ?? identity.sessionId ?? undefined,
      requestId: pending.requestId ?? identity.requestId,
      runId: pending.runId ?? identity.ocrRunId,
      instanceId: pending.instanceId,
      intent: pending.intent,
      epoch: identity.epoch,
      ticket: identity.ticket,
    };
    if (!accepted) {
      const previous = captureReturnRef.current;
      if (previous?.operation === interactionEpochRef.current) {
        captureRuntimeRef.current.applyScreen(previous.screen);
      }
      void cancelCapture()
        .catch(() => undefined)
        .finally(() => {
          const live = getCaptureIdentity();
          if (live.gone) return;
          if (live.epoch > ticket.epoch + 1) return;
          if (live.inflight) return;
          const currentPending = pendingCloudUploadRef.current;
          if (
            currentPending &&
            (currentPending.sessionId !== ticket.sessionId ||
              currentPending.requestId !== ticket.requestId ||
              currentPending.runId !== ticket.runId)
          ) {
            return;
          }
          captureBusyRef.current = false;
          setCaptureNotice('已拒绝本次接口上传，未发送选区图片');
        });
      return;
    }
    const boundSnap = pending.snapshot;
    const targetType = boundSnap?.instanceType;
    if (
      !boundSnap ||
      boundSnap.instanceId !== ticket.instanceId ||
      (targetType !== 'tencent-cloud' &&
        targetType !== 'baidu-ocr' &&
        targetType !== 'openai-vision' &&
        targetType !== 'custom-http')
    ) {
      captureBusyRef.current = false;
      void cancelCapture().catch(() => undefined);
      setCaptureNotice('本次 OCR 配置已失效，请重新截图');
      return;
    }
    const langs = visionLangsForPack(boundSnap?.languageId ?? 'zh-en');
    const work = rerecognizeLastCrop(langs, {
      provider: targetType,
      instanceId: ticket.instanceId,
      confirmUpload: true,
    });
    const started = getCaptureIdentity();
    const startedTicket = {
      ...ticket,
      sessionId: ticket.sessionId ?? started.sessionId ?? undefined,
      requestId: started.requestId || ticket.requestId,
      runId: started.ocrRunId,
      epoch: started.epoch,
      ticket: started.ticket,
    };
    void work
      .then((payload) => {
        if (!stillSameCloudPending(startedTicket)) return;
        const crop = lastCaptureCrop();
        if (!crop) return;
        applyOfficialCaptureResult({
          intent: startedTicket.intent,
          text: payload.text,
          crop,
          ocrClass: payload.class,
          error: payload.error ?? undefined,
          languageId: boundSnap?.languageId,
          instanceId: startedTicket.instanceId,
          instanceName: boundSnap?.instanceName,
          instanceType: targetType,
          maskedConfig: boundSnap?.maskedConfig,
          capturedEndpoint: boundSnap?.capturedEndpoint,
          ocrPreferences: boundSnap.ocrPreferences,
        });
      })
      .catch((error) => {
        if (!stillSameCloudPending(startedTicket)) return;
        setCaptureNotice(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!stillSameCloudPending(startedTicket)) return;
        captureBusyRef.current = false;
      });
  };

  const runOfficialSelection = () => {
    const operation = beginTaskOperation();
    setCaptureNotice(null);
    void readSelection()
      .then((text) => {
        if (aliveRef.current && operation === interactionEpochRef.current) {
          applyOfficialSelection(text);
          requestFloatAtCursor();
        }
      })
      .catch((error) => {
        if (!aliveRef.current || operation !== interactionEpochRef.current) return;
        void showProductWindowAtCursor();
        setCaptureNotice(error instanceof Error ? error.message : String(error));
      });
  };

  const captureCallbacksRef = useRef({
    beginTaskOperation,
    setPendingCloudUpload,
    applyOfficialCaptureResult,
    applyOfficialSelection,
    currentCaptureSnapshot,
  });
  useLayoutEffect(() => {
    captureCallbacksRef.current = {
      beginTaskOperation,
      setPendingCloudUpload,
      applyOfficialCaptureResult,
      applyOfficialSelection,
      currentCaptureSnapshot,
    };
  });

  useEffect(() => {
    return attachCaptureListeners({
      onStarting: () => {
        captureFloatShownRef.current = false;
        const operation = captureCallbacksRef.current.beginTaskOperation();
        captureReturnRef.current = {
          operation,
          screen: currentScreenRef.current,
          edit: editEpochRef.current,
        };
      },
      onSelectionStarting: () => {
        const operation = captureCallbacksRef.current.beginTaskOperation();
        return () => aliveRef.current && operation === interactionEpochRef.current;
      },
      onScanning: (info) => {
        const previous = captureReturnRef.current;
        if (
          previous &&
          (previous.operation !== interactionEpochRef.current ||
            previous.edit !== editEpochRef.current)
        )
          return;
        captureBusyRef.current = true;
        captureRuntimeRef.current.applyScreen('ocr-scanning');
        if (!info?.silent) {
          captureFloatShownRef.current = true;
          requestFloatAtCursor();
        }
      },
      onUploadRequired: (info) => {
        const previous = captureReturnRef.current;
        if (
          previous &&
          (previous.operation !== interactionEpochRef.current ||
            previous.edit !== editEpochRef.current)
        ) {
          captureBusyRef.current = false;
          void cancelCapture().catch(() => undefined);
          return;
        }
        captureBusyRef.current = true;
        void showProductWindowAtCursor();
        captureCallbacksRef.current.setPendingCloudUpload({
          ...info,
          operation: interactionEpochRef.current,
          edit: editEpochRef.current,
        });
        const crop = lastCaptureCrop();
        const runtime = captureRuntimeRef.current;
        if (crop) {
          setCapturePreviewTask(
            createOcrTaskSnapshot({
              configs: runtime.ocrConfigs,
              defaultInstanceId: info.instanceId,
              languageId: info.snapshot?.languageId ?? runtime.ocrPrefs.selectedLanguagePack,
              boundInstance: info.snapshot,
              originalResult: '',
              sliceIdentity: `slice-capture-${crop.session_id}`,
              sliceImageUrl: crop.data_url,
              sliceWidth: crop.width,
              sliceHeight: crop.height,
              monitorId: crop.monitor_id,
              region: { x: crop.x, y: crop.y, width: crop.width, height: crop.height },
              allowFixtureFallback: false,
            }),
          );
          runtime.applyScreen('ocr-in-situ');
          setCaptureNotice('接口识别需确认后才上传本次选区，不会发送整屏。');
        }
      },
      onComplete: (result) => {
        captureBusyRef.current = false;
        captureCallbacksRef.current.setPendingCloudUpload(null);
        setCapturePreviewTask(null);
        captureCallbacksRef.current.applyOfficialCaptureResult(result);
      },
      onCancel: () => {
        captureBusyRef.current = false;
        captureFloatShownRef.current = false;
        captureCallbacksRef.current.setPendingCloudUpload(null);
        setCaptureNotice(null);
        setCapturePreviewTask(null);
        const previous = captureReturnRef.current;
        if (!previous || previous.operation === interactionEpochRef.current) {
          captureRuntimeRef.current.applyScreen(previous?.screen ?? 'translate');
        }
      },
      onError: (message) => {
        setCapturePreviewTask(null);
        captureBusyRef.current = false;
        captureFloatShownRef.current = false;
        void showProductWindowAtCursor();
        captureCallbacksRef.current.setPendingCloudUpload(null);
        setCaptureNotice(message);
      },
      onSelection: (text) => {
        captureCallbacksRef.current.applyOfficialSelection(text);
        requestFloatAtCursor();
      },
      currentLangs: () =>
        visionLangsForPack(
          captureCallbacksRef.current.currentCaptureSnapshot()?.languageId ?? 'zh-en',
        ),
      currentSnapshot: () => captureCallbacksRef.current.currentCaptureSnapshot(),
    });
  }, []);

  const browserSelectionRef = useRef(applyOfficialSelection);
  useLayoutEffect(() => {
    browserSelectionRef.current = applyOfficialSelection;
  });
  useEffect(() => {
    if (!isDesktopProduct() || productSurface() !== 'main') return;
    let stop = () => {};
    let alive = true;
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const unlisten = await listen<{ text?: string }>('browser-selection', (event) => {
        const text = event.payload?.text?.trim() ?? '';
        if (!text) return;
        browserSelectionRef.current(text);
        requestFloatAtCursor();
      });
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, []);

  const handleTrayClipboardTranslate = async (ctx: ActionContext) => {
    beginTrayOperation();
    setCaptureNotice(null);
    const epoch = editEpochRef.current;
    const operation = interactionEpochRef.current;
    try {
      const text = await api.readClipboardText();
      if (
        !ctx.isValid() ||
        !aliveRef.current ||
        editEpochRef.current !== epoch ||
        interactionEpochRef.current !== operation
      )
        return;
      if (!text.trim()) {
        setCaptureNotice('剪贴板中没有文本');
        void showProductWindowAtCursor();
        return;
      }
      if (
        sourceTextRef.current.trim() &&
        sourceTextRef.current !== activeSnapshotRef.current.sourceText
      ) {
        setPendingClipboardDraft({ text, epoch, ticket: ctx.ticket, isValid: ctx.isValid });
        void showProductWindowAtCursor();
        return;
      }
      beginProductTranslation({
        sourceText: text,
        sourceLang: floatSourceLangRef.current,
        targetLang: floatTargetLangRef.current,
        origin: 'clipboard',
      });
      captureRuntimeRef.current.applyScreen('translate');
      requestFloatAtCursor();
    } catch (error) {
      if (
        !ctx.isValid() ||
        !aliveRef.current ||
        editEpochRef.current !== epoch ||
        interactionEpochRef.current !== operation
      )
        return;
      setCaptureNotice(error instanceof Error ? error.message : '读取剪贴板失败');
      void showProductWindowAtCursor();
    }
  };

  const handleTraySilentScreenshotOcr = (ctx: ActionContext) => {
    if (ctx.isValid()) runOfficialCapture('ocr', { silentOcr: true, autoCopyOcrText: true });
  };

  const handleTrayFileOcr = async (ctx: ActionContext) => {
    beginTrayOperation();
    setCaptureNotice(null);
    isPickerActiveRef.current = true;
    try {
      const images = await api.pickImportImages();
      if (!ctx.isValid() || !aliveRef.current || !images?.length) return;
      setIsImageSessionOpen(true);
      captureRuntimeRef.current.applyScreen('ocr-in-situ');
      void showProductWindowAtCursor();
      await deliverImages(images, ctx);
    } catch (error) {
      if (!ctx.isValid() || !aliveRef.current) return;
      setCaptureNotice(error instanceof Error ? error.message : '选择图片失败');
      void showProductWindowAtCursor();
    } finally {
      isPickerActiveRef.current = false;
    }
  };

  const handleTrayClipboardOcr = async (ctx: ActionContext) => {
    beginTrayOperation();
    setCaptureNotice(null);
    setIsImageSessionOpen(true);
    captureRuntimeRef.current.applyScreen('ocr-in-situ');
    void showProductWindowAtCursor();
    try {
      const image = await api.readClipboardImage();
      if (!ctx.isValid() || !aliveRef.current) return;
      if (!image?.imageDataUrl) {
        setCaptureNotice('剪贴板中没有图片');
        return;
      }
      await deliverImages([image], ctx);
    } catch (error) {
      if (ctx.isValid() && aliveRef.current) {
        setCaptureNotice(error instanceof Error ? error.message : '读取剪贴板图片失败');
      }
    }
  };

  const handleTrayShowOcrWindow = (ctx: ActionContext) => {
    if (!ctx.isValid()) return;
    beginTrayOperation();
    setCaptureNotice(null);
    setIsImageSessionOpen(true);
    captureRuntimeRef.current.applyScreen('ocr-in-situ');
    void showProductWindowAtCursor();
  };

  const trayActionHandlersRef = useRef<TrayActionHandlers>({
    onClipboardTranslate: () => Promise.resolve(),
    onSilentScreenshotOcr: () => Promise.resolve(),
    onFileOcr: () => Promise.resolve(),
    onClipboardOcr: () => Promise.resolve(),
    onShowOcrWindow: () => {},
  });

  useLayoutEffect(() => {
    trayActionHandlersRef.current = {
      onClipboardTranslate: handleTrayClipboardTranslate,
      onSilentScreenshotOcr: handleTraySilentScreenshotOcr,
      onFileOcr: handleTrayFileOcr,
      onClipboardOcr: handleTrayClipboardOcr,
      onShowOcrWindow: handleTrayShowOcrWindow,
      onError: (error) => {
        setCaptureNotice(error instanceof Error ? error.message : '菜单操作暂时不可用，请重试');
        void showProductWindowAtCursor();
      },
    };
  });

  const performTrayAction = (action: TrayActionType) =>
    runTrayAction(
      action,
      trayActionHandlersRef,
      trayCoordinatorRef.current,
      () => aliveRef.current,
    );

  useEffect(() => {
    return attachTrayActionListener(trayActionHandlersRef, trayCoordinatorRef.current);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.history?.replaceState) return;
    const existing = (window.history.state as RouteHistoryState | null) ?? null;
    if (typeof existing?.seq === 'number') {
      routeSeqRef.current = existing.seq;
      return;
    }
    const seq = nextRouteSeq(routeSeqRef.current);
    routeSeqRef.current = seq;
    window.history.replaceState(
      mergeRouteState(existing, {
        window: windowMode,
        screen: currentScreen,
        seq,
      }),
      '',
      window.location.href,
    );
    // 只给当前 entry 补 seq，不额外 push
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let active = true;
    void api
      .getAppInfo()
      .then((info) => {
        if (active) {
          setAppInfo(info);
          setOcrConfigs((current) =>
            current.map((c) =>
              c.type === 'local-native'
                ? harmonizeLocalOcrConfig(c, info.platform, liveInstalledLangsRef.current)
                : c,
            ),
          );
        }
      })
      .catch(() => {
        if (active) setCaptureNotice('本地服务暂时不可用');
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const listener = (e: MediaQueryListEvent) => setIsSystemDark(e.matches);
    media.addEventListener('change', listener);
    return () => media.removeEventListener('change', listener);
  }, []);

  const effectiveDarkMode = themeMode === 'system' ? isSystemDark : themeMode === 'dark';

  useEffect(() => {
    document.documentElement.classList.toggle('dark', effectiveDarkMode);
  }, [effectiveDarkMode]);

  // 使用当前状态同步 URL 查询参数。
  const syncUrlParams = (newWindow: WindowMode, newScreen: ScreenId) => {
    if (typeof window !== 'undefined' && window.history?.pushState) {
      const mode = productWindowMode(newWindow);
      const url = new URL(window.location.href);
      url.searchParams.set('window', mode);
      url.searchParams.set('screen', newScreen);
      url.searchParams.set('scene', newScreen);
      const seq = nextRouteSeq(routeSeqRef.current);
      routeSeqRef.current = seq;
      const state = mergeRouteState(window.history.state as { seq?: number } | null, {
        window: mode,
        screen: newScreen,
        seq,
      });
      window.history.pushState(state, '', url.toString());
    }
  };

  const applyRouteFromLocation = () => {
    const params = new URLSearchParams(window.location.search);
    const s = (params.get('screen') || params.get('scene')) as ScreenId | null;

    {
      if (productSurface() === 'settings') {
        assignWindowMode('settings');
      } else {
        assignWindowMode('floating');
        if (s?.startsWith('settings-')) {
          void openDesktopSettings();
        }
      }
      if (productSurface() === 'settings') {
        let pendingScreen: ScreenId | null = null;
        try {
          const stored = window.localStorage.getItem('lexhalo:pending-settings-screen');
          if (stored?.startsWith('settings-')) {
            pendingScreen = stored as ScreenId;
            window.localStorage.removeItem('lexhalo:pending-settings-screen');
          }
        } catch {
          // ignore storage errors
        }
        setCurrentScreen(pendingScreen ?? (s?.startsWith('settings-') ? s : 'settings-services'));
      } else if (s && !s.startsWith('settings-') && s !== 'screenshot-mask' && s !== 'tray-menu') {
        setCurrentScreen(s);
      } else if (!s || s.startsWith('settings-')) {
        setCurrentScreen('translate');
      }
    }

    const t = params.get('theme') as 'system' | 'light' | 'dark' | null;
    if (t === 'light' || t === 'dark' || t === 'system') {
      setThemeMode(t);
    }

    const seq = window.history.state?.seq;
    if (typeof seq === 'number') {
      routeSeqRef.current = seq;
    }
  };

  const runGuarded = (action: () => void) => {
    const guard = settingsLeaveRef.current;
    if (guard?.isBusy?.()) return;
    if (guard?.isDirty()) {
      guard.requestLeave(action);
      return;
    }
    action();
  };

  const applyRouteFromLocationRef = useRef(applyRouteFromLocation);
  useLayoutEffect(() => {
    applyRouteFromLocationRef.current = applyRouteFromLocation;
  });

  // 监听浏览器前进/后退：脏数据时恢复原 entry，确认后再 replay，不额外 push
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handlePopState = () => {
      if (skipPopRef.current) {
        const mode = skipPopRef.current;
        skipPopRef.current = null;
        if (mode === 'apply') {
          applyRouteFromLocationRef.current();
        } else {
          const restored = (window.history.state as RouteHistoryState | null) ?? null;
          if (typeof restored?.seq === 'number') {
            routeSeqRef.current = restored.seq;
          }
        }
        return;
      }

      if (settingsLeaveRef.current?.isBusy?.()) {
        const direction = readHistoryDirection(
          routeSeqRef.current,
          window.history.state as RouteHistoryState | null,
        );
        window.setTimeout(() => {
          skipPopRef.current = 'ignore';
          restoreHistoryEntry(direction);
        }, 0);
        return;
      }

      if (settingsLeaveRef.current?.isDirty()) {
        const direction = readHistoryDirection(
          routeSeqRef.current,
          window.history.state as RouteHistoryState | null,
        );
        if (
          isHistoryLeaveLocked(
            pendingHistoryDirRef.current,
            Boolean(settingsLeaveRef.current.isLeaveOpen()),
          )
        ) {
          window.setTimeout(() => {
            skipPopRef.current = 'ignore';
            restoreHistoryEntry(direction);
          }, 0);
          return;
        }
        const locked = direction;
        pendingHistoryDirRef.current = locked;
        window.setTimeout(() => {
          skipPopRef.current = 'ignore';
          restoreHistoryEntry(locked);
          settingsLeaveRef.current?.requestLeave(() => {
            pendingHistoryDirRef.current = null;
            skipPopRef.current = 'apply';
            replayHistoryTarget(locked);
          });
        }, 0);
        return;
      }

      applyRouteFromLocationRef.current();
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const applyScreen = (screen: ScreenId) => {
    if (productSurface() === 'settings') {
      if (!screen.startsWith('settings-')) {
        return;
      }
      setCurrentScreen(screen);
      syncUrlParams('settings', screen);
      return;
    }

    if (productSurface() === 'main' && screen.startsWith('settings-')) {
      void openDesktopSettings();
      return;
    }

    let nextWindowMode = windowMode;

    if (
      !screen.startsWith('settings-') &&
      screen !== 'screenshot-mask' &&
      screen !== 'tray-menu' &&
      windowMode === 'settings'
    ) {
      nextWindowMode = 'floating';
    } else if (screen.startsWith('settings-') && windowMode === 'floating') {
      nextWindowMode = 'settings';
    }
    assignWindowMode(nextWindowMode);
    if (productSurface() === 'main' && nextWindowMode === 'floating' && windowMode === 'settings') {
      void applyProductWindowChrome('float');
    }
    setCurrentScreen(screen);

    syncUrlParams(nextWindowMode, screen);
  };

  useEffect(() => {
    captureRuntimeRef.current = {
      applyScreen,
      ocrConfigs,
      ocrPrefs,
      floatSourceLang,
      floatTargetLang,
      activeOcrTask,
    };
  });

  const handleSelectScreen = (screen: ScreenId) => {
    runGuarded(() => applyScreen(screen));
  };

  const handleCloseSettingsWindow = () => {
    if (productSurface() === 'settings') {
      runGuarded(() => {
        void closeDesktopSettings();
      });
      return;
    }
    runGuarded(() => {
      const nextScreen = currentScreen.startsWith('settings-') ? 'translate' : currentScreen;
      assignWindowMode('floating');
      setCurrentScreen(nextScreen);
      syncUrlParams('floating', nextScreen);
      void applyProductWindowChrome('float');
    });
  };

  const handleOpenSettingsFromFloating = (tab?: string) => {
    const nextScreen = (tab ? `settings-${tab}` : 'settings-services') as ScreenId;
    {
      if (tab && typeof window !== 'undefined') {
        try {
          window.localStorage.setItem('lexhalo:pending-settings-screen', nextScreen);
        } catch {
          // ignore storage errors
        }
      }
      void openDesktopSettings()
        .then(async () => {
          if (!tab) return;
          const { emit } = await import('@tauri-apps/api/event');
          await emit('desktop-navigate-settings', { screen: nextScreen });
        })
        .catch((error) => {
          setCaptureNotice(error instanceof Error ? error.message : '无法打开设置');
        });
      return;
    }
  };

  const handleRetranslate = (request: RetranslateRequest) => {
    setSourceText(request.sourceText);
    setFloatSourceLang(request.sourceLang);
    setFloatTargetLang(request.targetLang);
    beginProductTranslation({
      sourceText: request.sourceText,
      sourceLang: request.sourceLang,
      targetLang: request.targetLang,
      origin: 'history',
      originalRecordId: request.originalRecordId,
    });
    if (productSurface() !== 'settings') {
      applyScreen('translate');
    }
  };

  useEffect(() => {
    void applyProductWindowChrome(productSurface() === 'settings' ? 'settings' : 'float');
  }, [shellMode]);

  useEffect(() => {
    return attachFloatLifecycle({
      autoHideOnBlur: () => appearancePrefs.autoHideOnBlur,
      alwaysOnTop: () => appearancePrefs.alwaysOnTop,
      isSuppressed: () =>
        captureBusyRef.current ||
        pendingCloudUpload !== null ||
        isPickerActiveRef.current ||
        pendingClipboardDraft !== null,
    });
  }, [
    appearancePrefs.autoHideOnBlur,
    appearancePrefs.alwaysOnTop,
    pendingCloudUpload,
    pendingClipboardDraft,
  ]);

  useEffect(() => {
    let settingsLoadSeq = 0;
    let settingsEffectAlive = true;
    const applyLoaded = (loaded: Awaited<ReturnType<typeof loadDesktopSettings>>) => {
      if (Array.isArray(loaded.providers)) setProviders(loaded.providers as ProviderConfig[]);
      setExperts(readExperts(loaded.experts));
      setGlossaries(readGlossaries(loaded.glossaries));
      setScenePrefs(readScene(loaded.scene_prefs));
      if (Array.isArray(loaded.ocr_configs) && loaded.ocr_configs.length) {
        const platform = appInfoRef.current?.platform ?? detectProductPlatform();
        const harmonized = (loaded.ocr_configs as OcrConfig[]).map((c) =>
          c.type === 'local-native'
            ? harmonizeLocalOcrConfig(c, platform, liveInstalledLangsRef.current)
            : c,
        );
        setOcrConfigs(harmonized);
      }
      if (loaded.translate_prefs && typeof loaded.translate_prefs === 'object') {
        const tp = loaded.translate_prefs as TranslationPreference;
        setTranslatePrefs((current) => ({
          ...current,
          ...tp,
          languageDetectConfidence:
            typeof tp.languageDetectConfidence === 'number' &&
            Number.isFinite(tp.languageDetectConfidence)
              ? Math.min(0.95, Math.max(0.3, Math.round(tp.languageDetectConfidence * 100) / 100))
              : 0.6,
          windowsClipboardFallback: tp.windowsClipboardFallback ?? true,
          inputAutoTranslate: Boolean(tp.inputAutoTranslate),
          clipboardListen: Boolean(tp.clipboardListen),
        }));
      }
      if (loaded.ocr_prefs && typeof loaded.ocr_prefs === 'object') {
        const prefs = loaded.ocr_prefs as OcrPreference;
        setOcrPrefs({
          ...FACTORY_DEFAULT_OCR_PREFS,
          ...prefs,
          autoCopyOcrText: Boolean(prefs.autoCopyOcrText),
          silentOcr: Boolean(prefs.silentOcr),
        });
      }
      if (loaded.appearance_prefs && typeof loaded.appearance_prefs === 'object') {
        const prefs = loaded.appearance_prefs as AppearancePreference;
        setAppearancePrefs({
          ...FACTORY_DEFAULT_APPEARANCE_PREFS,
          ...prefs,
          avoidFullscreenInterference: Boolean(prefs.avoidFullscreenInterference),
        });
        if (prefs.theme === 'light' || prefs.theme === 'dark' || prefs.theme === 'system') {
          setThemeMode(prefs.theme);
        }
        void setProductAlwaysOnTop(Boolean(prefs.alwaysOnTop));
      }
      if (loaded.translate_prefs && typeof loaded.translate_prefs === 'object') {
        const prefs = loaded.translate_prefs as TranslationPreference;
        if (prefs.primaryTargetLang) setFloatTargetLang(prefs.primaryTargetLang);
      }
      if (loaded.network && typeof loaded.network === 'object') {
        const network = loaded.network as {
          proxyMode?: string;
          proxyUrl?: string;
          timeoutMs?: number;
          proxyHost?: string;
          proxy_host?: string;
          proxyPort?: number;
          proxy_port?: number;
          proxyUsername?: string;
          proxy_username?: string;
        };
        networkRef.current = {
          proxyMode: network.proxyMode ?? 'system',
          proxyUrl: network.proxyUrl ?? '',
          timeoutMs: network.timeoutMs ?? 15000,
          proxyHost: network.proxyHost ?? network.proxy_host ?? '',
          proxyPort: network.proxyPort ?? network.proxy_port ?? 0,
          proxyUsername: network.proxyUsername ?? network.proxy_username ?? '',
        };
      }
      if (loaded.history_prefs && typeof loaded.history_prefs === 'object') {
        setHistoryPrefs(loaded.history_prefs as HistoryPreference);
      }
      if (loaded.shortcuts != null) {
        setShortcuts(readShortcuts(loaded.shortcuts));
      }
    };
    const refreshSettings = () => {
      if (!settingsEffectAlive) return;
      const seq = ++settingsLoadSeq;
      void loadDesktopSettings()
        .then((loaded) => {
          if (settingsEffectAlive && seq === settingsLoadSeq) {
            if (settingsLeaveRef.current?.isDirty()) return;
            applyLoaded(loaded);
          }
        })
        .catch(() => undefined);
    };
    refreshSettings();
    void api
      .loadHistoryRecords()
      .then((file) => {
        applyHistoryFile(file as { version?: number; items?: HistoryItem[] });
      })
      .catch((error) => {
        setCaptureNotice(error instanceof Error ? error.message : '历史读取失败，未覆盖本地记录');
      });
    void api
      .queryLoginItem()
      .then((status) => {
        const typed = status as { enabled?: boolean; supported?: boolean };
        if (typed.supported === false) {
          setAppearancePrefs((current) =>
            current.autoLaunch ? { ...current, autoLaunch: false } : current,
          );
          return;
        }
        if (typed.supported === true && typeof typed.enabled === 'boolean') {
          setAppearancePrefs((current) =>
            current.autoLaunch === typed.enabled
              ? current
              : { ...current, autoLaunch: typed.enabled as boolean },
          );
        }
      })
      .catch(() => undefined);
    void listOcrLanguages()
      .then((langs) => {
        const platform = appInfoRef.current?.platform ?? detectProductPlatform();
        const effective = Array.isArray(langs) ? langs : [];
        liveInstalledLangsRef.current = effective;
        setInstalledOcrLanguages(effective);
        setOcrConfigs((prev) =>
          prev.map((config) =>
            config.type === 'local-native'
              ? harmonizeLocalOcrConfig(config, platform, effective)
              : config,
          ),
        );
      })
      .catch(() => {
        const platform = appInfoRef.current?.platform ?? detectProductPlatform();
        liveInstalledLangsRef.current = [];
        setInstalledOcrLanguages([]);
        setOcrConfigs((prev) =>
          prev.map((config) =>
            config.type === 'local-native' ? harmonizeLocalOcrConfig(config, platform, []) : config,
          ),
        );
      });
    let unlisten: (() => void) | undefined;
    void (async () => {
      unlisten = await listen('desktop-settings-changed', refreshSettings);
      if (!settingsEffectAlive) {
        unlisten();
        return;
      }
      const unlistenHistory = await listen('desktop-history-changed', (event) => {
        applyHistoryFile(event.payload as { version?: number; items?: HistoryItem[] });
      });
      const unlistenNavigate = await listen('desktop-navigate-settings', (event) => {
        if (productSurface() !== 'settings') return;
        const payload = event.payload as { screen?: ScreenId } | null;
        const target = payload?.screen;
        if (target?.startsWith('settings-')) {
          try {
            window.localStorage.removeItem('lexhalo:pending-settings-screen');
          } catch {
            // ignore storage errors
          }
          runGuarded(() => captureRuntimeRef.current.applyScreen(target));
        }
      });
      const previous = unlisten;
      if (!settingsEffectAlive) {
        previous?.();
        unlistenHistory();
        unlistenNavigate();
        return;
      }
      unlisten = () => {
        previous?.();
        unlistenHistory();
        unlistenNavigate();
      };
    })();
    return () => {
      settingsEffectAlive = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      unlisten = await getCurrentWindow().onCloseRequested(async (event) => {
        if (allowCloseRef.current) {
          return;
        }
        event.preventDefault();
        if (cancelled) return;
        if (productSurface() === 'settings') {
          const guard = settingsLeaveRef.current;
          if (guard?.isBusy?.()) return;
          if (guard?.isDirty()) {
            guard.requestLeave(() => {
              allowCloseRef.current = true;
              void closeDesktopSettings();
            });
            return;
          }
          allowCloseRef.current = true;
          await closeDesktopSettings();
          return;
        }
        await hideProductWindow();
      });
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [shellMode]);

  return (
    <div
      className={
        'relative flex h-screen flex-col overflow-hidden bg-white text-slate-900 dark:bg-[#101927] dark:text-slate-100'
      }
    >
      <AppToastRegion />

      {/* 主展示区 */}
      <main
        className={'flex min-h-0 flex-1 flex-col items-stretch justify-start overflow-hidden p-0'}
      >
        {/* 模式 2: 仅翻译浮窗 (Floating Only)。设置窗进程绝不渲染浮窗。 */}
        {shellMode === 'floating' && !(productSurface() === 'settings') && (
          <div className={'flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden'}>
            <FloatingTranslateWindow
              nativeShell
              currentScreen={currentScreen}
              onScreenChange={handleSelectScreen}
              onOpenSettings={handleOpenSettingsFromFloating}
              onOpenScreenshotMask={(intent) =>
                runOfficialCapture(
                  intent ?? (currentScreen.startsWith('ocr') ? 'ocr' : 'translate'),
                )
              }
              onReadSelection={runOfficialSelection}
              onLocalOcrRerecognize={(langs, options) =>
                rerecognizeLastCrop(langs, {
                  ...rerecognizeOptions(options?.confirmUpload ?? false, options?.instanceId),
                  confirmUpload: options?.confirmUpload ?? false,
                  configRevision: options?.configRevision,
                })
              }
              onProductTranslate={(payload) => beginProductTranslation(payload)}
              onExplainWord={explainWordFromFloating}
              onCancelExplainWord={cancelExplainWordFromFloating}
              onRetryInstance={retryProductInstance}
              experts={experts}
              glossaries={glossaries}
              taskExpertId={taskExpertId(scenePrefs, taskExpertOverride)}
              taskGlossaryIds={taskGlossaryIds(scenePrefs, taskGlossaryOverride)}
              onApplyTaskContent={applyTaskContent}
              onTaskExpertChange={setTaskExpertOverride}
              onTaskGlossariesChange={setTaskGlossaryOverride}
              onAppendInstance={appendProductInstance}
              onCancelInstance={(instanceId) => {
                productTranslateRef.current
                  ?.cancelLocally(instanceId)
                  .forEach((event) =>
                    setActiveSnapshot((current) => applyProgress(current, event)),
                  );
                void productTranslateRef.current?.cancel(instanceId);
              }}
              onPinChange={(pinned) => {
                const next = { ...appearancePrefs, alwaysOnTop: pinned };
                setAppearancePrefs(next);
                void setProductAlwaysOnTop(pinned);
                void mergeAppearancePrefs({ alwaysOnTop: pinned }).catch(() => undefined);
              }}
              alwaysOnTop={appearancePrefs.alwaysOnTop}
              avoidFullscreenInterference={Boolean(appearancePrefs.avoidFullscreenInterference)}
              onCancelCapture={runOfficialCancel}
              captureNotice={captureNotice}
              installedOcrLanguages={installedOcrLanguages}
              sourceText={sourceText}
              onSourceTextChange={handleSourceTextChange}
              activeSnapshot={activeSnapshot}
              onActiveSnapshotChange={setActiveSnapshot}
              providers={providers}
              ocrConfigs={ocrConfigs}
              ocrPrefs={ocrPrefs}
              translatePrefs={translatePrefs}
              activeOcrTask={capturePreviewTask ?? activeOcrTask}
              onActiveOcrTaskChange={handleActiveOcrTaskChange}
              sourceLang={floatSourceLang}
              onSourceLangChange={setFloatSourceLang}
              targetLang={floatTargetLang}
              onTargetLangChange={setFloatTargetLang}
              historyList={historyList}
              onToggleFavorite={handleToggleFavorite}
              isImageSessionOpen={isImageSessionOpen}
              onImageSessionOpenChange={setIsImageSessionOpen}
              imageFragments={imageFragments}
              onImageFragmentsChange={setImageFragments}
              pendingSessionAction={pendingSessionAction}
              onRequestNativePick={() => performTrayAction('file-ocr')}
              onRequestClipboardImport={() => performTrayAction('clipboard-ocr')}
              onActionConsumed={handleActionConsumed}
            />
          </div>
        )}

        {/* 独立设置窗口模式：设置窗口进程仅渲染设置。 */}
        {(shellMode === 'settings' || productSurface() === 'settings') && (
          <div className={'flex h-full min-h-0 flex-col'}>
            <SettingsWindow
              platform={appInfo?.platform ?? detectProductPlatform()}
              nativeShell
              currentScreen={currentScreen}
              onScreenChange={handleSelectScreen}
              onClose={handleCloseSettingsWindow}
              darkMode={effectiveDarkMode}
              themeMode={themeMode}
              onThemeModeChange={setThemeMode}
              onToggleDarkMode={() => setThemeMode(effectiveDarkMode ? 'light' : 'dark')}
              onSendHistoryToTranslate={(req) => {
                handleRetranslate(req);
              }}
              leaveGuardRef={settingsLeaveRef}
              onLeaveCancelled={clearPendingHistoryTxn}
              providers={providers}
              onProvidersChange={setProviders}
              experts={experts}
              onExpertsChange={setExperts}
              glossaries={glossaries}
              onGlossariesChange={setGlossaries}
              scenePrefs={scenePrefs}
              onScenePrefsChange={setScenePrefs}
              ocrConfigs={ocrConfigs}
              onOcrConfigsChange={setOcrConfigs}
              translatePrefs={translatePrefs}
              onTranslatePrefsChange={setTranslatePrefs}
              ocrPrefs={ocrPrefs}
              onOcrPrefsChange={setOcrPrefs}
              appearancePrefs={appearancePrefs}
              onAppearancePrefsChange={setAppearancePrefs}
              historyPrefs={historyPrefs}
              onHistoryPrefsChange={setHistoryPrefs}
              shortcuts={shortcuts}
              onShortcutsChange={setShortcuts}
              historyList={historyList}
              onHistoryListChange={persistHistoryList}
            />
          </div>
        )}
      </main>

      <ConfirmDialog
        isOpen={pendingCloudUpload !== null}
        title="确认上传本次选区"
        description={`将把本次选区发送到“${pendingCloudUpload?.snapshot?.instanceName ?? '所选 OCR 服务'}” (${pendingCloudUpload?.snapshot?.capturedEndpoint ?? '地址不可用'})。拒绝后取消本次识别。`}
        cancelLabel="拒绝上传"
        confirmLabel="确认上传本次选区"
        confirmVariant="primary"
        onCancel={() => resolvePendingCloudUpload(false)}
        onConfirm={() => resolvePendingCloudUpload(true)}
      />
      <ConfirmDialog
        isOpen={pendingClipboardDraft !== null}
        title="替换未提交的翻译草稿？"
        description="当前输入框包含未提交的编辑内容。替换将覆盖当前文本并执行剪贴板翻译，保留则维持当前草稿不变。"
        cancelLabel="保留草稿"
        confirmLabel="替换并翻译"
        confirmVariant="primary"
        onCancel={() => setPendingClipboardDraft(null)}
        onConfirm={() => {
          if (!pendingClipboardDraft) return;
          const { text, epoch, isValid } = pendingClipboardDraft;
          setPendingClipboardDraft(null);
          if (!isValid() || editEpochRef.current !== epoch) {
            return;
          }
          beginProductTranslation({
            sourceText: text,
            sourceLang: floatSourceLangRef.current,
            targetLang: floatTargetLangRef.current,
            origin: 'clipboard',
          });
          captureRuntimeRef.current.applyScreen('translate');
          void showProductWindow();
        }}
      />
    </div>
  );
}
