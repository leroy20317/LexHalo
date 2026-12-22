import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRightLeft,
  BookOpen,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardCheck,
  ClipboardX,
  Clock,
  Cloud,
  Copy,
  Eraser,
  Image as ImageIcon,
  Pin,
  PinOff,
  RefreshCw,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Star,
  Undo2,
  Volume2,
  WrapText,
  X,
} from 'lucide-react';
import {
  INPUT_DEBOUNCE_MS,
  applyFormatParagraphs,
  formatAndCopyNaming,
} from '../session/textAutomation';
import { markSelfCopiedText, useClipboardListener } from './automation/useClipboardListener';
import { IconActionButton as FloatIconBtn } from '../components/ui/IconActionButton';
import brandIconUrl from '../../src-tauri/icons/icon.svg';
import {
  AppScrollArea,
  Button,
  CompactSelect,
  ConfirmDialog,
  RankBadge,
  SegmentedControl,
  TextArea,
  TextField,
  WINDOW_OVERLAY_HOST_CLASS,
} from '../components/ui';
import { OCR_LANG_PACKS } from '../content/staticCatalog';
import {
  applyOcrTaskDraft,
  bindOcrTaskInstance,
  createOcrTaskSnapshot,
  isOcrGenerationCurrent,
  isRemoteOcrType,
  maskOcrConfig,
  ocrConfigRevision,
  ocrCapturedEndpoint,
} from '../session/ocrTask';
import { isLocalOcrPackAvailable, visionLangsForPack } from '../session/ocrLangs';
import { classifyOcrOutcome } from '../capture/ocr-finished.mjs';
import { applyOcrCleanup, shouldUseSecondaryTarget } from '../session/productTranslate';
import type { Expert, Glossary } from '../content/types';
import { supportsGenericPrompt } from '../content/catalog';
import { isManualProvider } from '../session/taskSelection';
import { historyRecordId } from '../session/historyActions';
import { SafeMarkdown } from './SafeMarkdown';
import { TaskContentBar } from './TaskContentBar';
import { DictionaryPanel, SpeechButton, useSpeech } from './reading';
import { MultiImageCaptureSession } from './capture/MultiImageCaptureSession';
import type { OrderedFragment, TraySessionAction } from '../types/media';
import { api } from '../services/client';
import { isFormulaSupported, recognizeImportFragment, isItemStarred } from '../session/importOcr';
import {
  EMPTY_PRODUCT_SNAPSHOT,
  hideProductWindow,
  isDesktopProduct,
  PRODUCT_LOCAL_OCR,
  setProductAlwaysOnTop,
} from '../desktop/productShell';
import { useContentSizedFloat } from '../desktop/floatWindowSize';
import { invoke } from '@tauri-apps/api/core';
import type {
  HistoryItem,
  OcrConfig,
  OcrPreference,
  OcrTaskSnapshot,
  ProviderConfig,
  ScreenId,
  TranslationPreference,
  TranslationSnapshot,
} from '../types/ui';

export const OCR_RE_RECOGNIZE_DELAY_MS = 80;

const OCR_PACK_SHORT_NAME: Record<string, string> = {
  'zh-en': '中英混合',
  en: '英文',
  ja: '日文',
  ko: '韩文',
  'zh-hant': '繁体中文',
};

type OcrNoticeKind = 'success' | 'empty' | 'failed';

type LocalOcrRerecognizeResult = {
  text: string;
  ok?: boolean;
  error?: string | null;
  class?: string;
};

function installedVisionLangs(config?: OcrConfig, hydratedLangs?: string[]): string[] {
  if (config?.type && config.type !== 'local-native') return [];
  if (config?.type === 'local-native') {
    const fromInstance = mapInstalledVisionLangs(config.installedLanguages);
    if (fromInstance.length > 0) return fromInstance;
  }
  if (hydratedLangs && hydratedLangs.length > 0) {
    return mapInstalledVisionLangs(hydratedLangs);
  }
  if (config?.type === 'local-native') {
    return mapInstalledVisionLangs(PRODUCT_LOCAL_OCR.installedLanguages);
  }
  return mapInstalledVisionLangs(hydratedLangs ?? PRODUCT_LOCAL_OCR.installedLanguages);
}

function mapInstalledVisionLangs(langs: string[] | undefined): string[] {
  return (langs ?? []).map((raw) => {
    const lang = raw.trim().split(/\s+/)[0] || raw.trim();
    if (lang === 'en') return 'en-US';
    if (lang === 'zh' || lang === 'zh-CN') return 'zh-Hans';
    if (lang === 'ja') return 'ja-JP';
    if (lang === 'ko') return 'ko-KR';
    if (lang === 'zh-TW' || lang === 'zh-hant') return 'zh-Hant';
    return lang;
  });
}

interface FloatingTranslateWindowProps {
  currentScreen: ScreenId;
  onScreenChange: (screen: ScreenId) => void;
  onOpenSettings: (tab?: string) => void;
  onOpenScreenshotMask: (intent?: 'ocr' | 'translate') => void;
  onReadSelection?: () => void;
  onLocalOcrRerecognize?: (
    langs: string[],
    options?: { confirmUpload?: boolean; instanceId?: string; configRevision?: string },
  ) => Promise<LocalOcrRerecognizeResult>;
  onCopySliceImage?: () => Promise<void>;
  onCancelCapture?: () => void;
  captureNotice?: string | null;
  installedOcrLanguages?: string[];
  sourceText: string;
  onSourceTextChange: (text: string) => void;
  activeSnapshot?: TranslationSnapshot;
  onActiveSnapshotChange?: (snapshot: TranslationSnapshot) => void;
  providers?: ProviderConfig[];
  ocrConfigs?: OcrConfig[];
  ocrPrefs?: OcrPreference;
  translatePrefs?: TranslationPreference;
  activeOcrTask?: OcrTaskSnapshot | null;
  onActiveOcrTaskChange?: (task: OcrTaskSnapshot) => void;
  sourceLang?: string;
  onSourceLangChange?: (lang: string) => void;
  targetLang?: string;
  onTargetLangChange?: (lang: string) => void;
  nativeShell?: boolean;
  alwaysOnTop?: boolean;
  avoidFullscreenInterference?: boolean;
  onPinChange?: (pinned: boolean) => void;
  onProductTranslate?: (payload: {
    sourceText: string;
    sourceLang: string;
    targetLang: string;
    origin: 'input' | 'ocr';
    revision?: number;
    detectedLanguage?: string | null;
    detectedConfidence?: number;
    expertId?: string;
    instanceIds?: string[];
  }) => void;
  onRetryInstance?: (instanceId: string) => void;
  onCancelInstance?: (instanceId: string) => void;
  onExplainWord?: (payload: {
    word: string;
    targetLang: string;
    expertId: string;
    instanceIds: string[];
  }) => Promise<string>;
  onCancelExplainWord?: () => void;
  experts?: Expert[];
  glossaries?: Glossary[];
  taskExpertId?: string | null;
  taskGlossaryIds?: string[];
  onTaskExpertChange?: (id: string | null) => void;
  onTaskGlossariesChange?: (ids: string[]) => void;
  onApplyTaskContent?: (selection: { expertId: string | null; glossaryIds: string[] }) => void;
  onAppendInstance?: (instanceId: string) => void;
  historyList?: HistoryItem[];
  onToggleFavorite?: (payload: {
    sessionId?: string;
    revision?: number;
    runId?: number;
    instanceId: string;
    instanceName: string;
    targetText: string;
    sourceText?: string;
  }) => void;
  isImageSessionOpen?: boolean;
  onImageSessionOpenChange?: React.Dispatch<React.SetStateAction<boolean>>;
  imageFragments?: OrderedFragment[];
  onImageFragmentsChange?: React.Dispatch<React.SetStateAction<OrderedFragment[]>>;
  pendingSessionAction?: TraySessionAction | null;
  onRequestNativePick?: () => Promise<void>;
  onRequestClipboardImport?: () => Promise<void>;
  onActionConsumed?: (ticket: number) => void;
}

function firstLineSummary(text: string): string {
  const firstNonEmpty = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return firstNonEmpty ?? '';
}

function ocrLanguageLabel(id: string): string {
  switch (id) {
    case 'en':
      return '英文';
    case 'ja':
      return '日文';
    case 'ko':
      return '韩文';
    case 'zh-hant':
      return '繁体中文';
    default:
      return '中英';
  }
}

export function FloatingTranslateWindow({
  currentScreen,
  onScreenChange,
  onOpenSettings,
  onOpenScreenshotMask,
  onReadSelection,
  onLocalOcrRerecognize,
  onCancelCapture,
  captureNotice,
  installedOcrLanguages,
  sourceText,
  onSourceTextChange,
  activeSnapshot: controlledSnapshot,
  onActiveSnapshotChange,
  providers: providersProp,
  ocrConfigs: ocrConfigsProp,
  ocrPrefs,
  translatePrefs,
  activeOcrTask: controlledOcrTask,
  onActiveOcrTaskChange,
  sourceLang: controlledSourceLang,
  onSourceLangChange,
  targetLang: controlledTargetLang,
  onTargetLangChange,
  nativeShell = true,
  alwaysOnTop,
  avoidFullscreenInterference = false,
  onPinChange,
  onProductTranslate,
  onRetryInstance,
  onCancelInstance,
  onExplainWord,
  onCancelExplainWord,
  experts,
  glossaries,
  taskExpertId = null,
  taskGlossaryIds = [],
  onTaskExpertChange,
  onTaskGlossariesChange,
  onApplyTaskContent,
  onAppendInstance,
  historyList,
  onToggleFavorite,
  isImageSessionOpen: controlledImageSessionOpen,
  onImageSessionOpenChange,
  imageFragments: controlledImageFragments,
  onImageFragmentsChange,
  pendingSessionAction,
  onRequestNativePick,
  onRequestClipboardImport,
  onActionConsumed,
}: FloatingTranslateWindowProps) {
  useContentSizedFloat(nativeShell, sourceText);
  const [internalImageSessionOpen, setInternalImageSessionOpen] = useState(false);
  const [internalImageFragments, setInternalImageFragments] = useState<OrderedFragment[]>([]);

  const isImageSessionOpen = controlledImageSessionOpen ?? internalImageSessionOpen;
  const setIsImageSessionOpen = onImageSessionOpenChange ?? setInternalImageSessionOpen;

  const imageFragments = controlledImageFragments ?? internalImageFragments;
  const setImageFragments = onImageFragmentsChange ?? setInternalImageFragments;
  const [languageDetection, setLanguageDetection] = useState<{
    text: string;
    language: string | null;
    confidence: number;
  } | null>(null);
  const [lastAppendedSlice, setLastAppendedSlice] = useState<string | null>(null);

  const providers = providersProp ?? [];
  const ocrConfigs = ocrConfigsProp ?? [PRODUCT_LOCAL_OCR];
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});
  const [isLookupOpen, setIsLookupOpen] = useState(false);
  const [isStandaloneLookup, setIsStandaloneLookup] = useState(false);
  const [isSourceMoreOpen, setIsSourceMoreOpen] = useState(false);
  const [sourceMenuPos, setSourceMenuPos] = useState({ x: 8, y: 36 });
  const sourceMoreRef = useRef<HTMLDivElement | null>(null);
  const [sourceActionNotice, setSourceActionNotice] = useState<string | null>(null);
  const sourceNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [internalSnapshot, setInternalSnapshot] =
    useState<TranslationSnapshot>(EMPTY_PRODUCT_SNAPSHOT);
  const activeSnapshot = controlledSnapshot ?? internalSnapshot;

  const speech = useSpeech({ preferences: translatePrefs?.reading });
  const aiExplainSeqRef = useRef(0);
  const [aiExplainState, setAiExplainState] = useState<{
    status: 'idle' | 'loading' | 'success' | 'error';
    text: string | null;
    error: string | null;
  }>({ status: 'idle', text: null, error: null });
  const aiExplanation = aiExplainState.status === 'success' ? aiExplainState.text : null;
  const isAiExplaining = aiExplainState.status === 'loading';
  const aiStatusNotice = aiExplainState.status === 'error' ? aiExplainState.error : null;

  const cancelExplainWordRef = useRef(onCancelExplainWord);
  useLayoutEffect(() => {
    cancelExplainWordRef.current = onCancelExplainWord;
  }, [onCancelExplainWord]);
  const handleCancelAiExplain = useCallback(() => {
    aiExplainSeqRef.current += 1;
    setAiExplainState({ status: 'idle', text: null, error: null });
    cancelExplainWordRef.current?.();
  }, []);

  const prevLookupOpenRef = useRef(isLookupOpen);
  useEffect(() => {
    if (prevLookupOpenRef.current && !isLookupOpen) {
      handleCancelAiExplain();
    }
    prevLookupOpenRef.current = isLookupOpen;
  }, [isLookupOpen, handleCancelAiExplain]);

  useEffect(() => {
    return () => {
      aiExplainSeqRef.current += 1;
      cancelExplainWordRef.current?.();
    };
  }, []);

  const lastActiveContextRef = useRef<string | null>(null);
  useEffect(() => {
    const currentContext = `${activeSnapshot.sessionId ?? ''}:${activeSnapshot.revision ?? 0}:${activeSnapshot.sourceText ?? ''}`;
    if (lastActiveContextRef.current === null) {
      lastActiveContextRef.current = currentContext;
      return;
    }
    if (lastActiveContextRef.current !== currentContext) {
      lastActiveContextRef.current = currentContext;
      handleCancelAiExplain();
    }
  }, [
    activeSnapshot.sessionId,
    activeSnapshot.revision,
    activeSnapshot.sourceText,
    handleCancelAiExplain,
  ]);

  useEffect(() => {
    if (!isSourceMoreOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (event.button !== 0) return;
      if (sourceMoreRef.current && !sourceMoreRef.current.contains(event.target as Node)) {
        setIsSourceMoreOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setIsSourceMoreOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isSourceMoreOpen]);

  useEffect(() => {
    return () => {
      if (sourceNoticeTimerRef.current) {
        clearTimeout(sourceNoticeTimerRef.current);
      }
    };
  }, []);

  const primaryTargetText =
    activeSnapshot.instanceResults?.find((item) => item.status === 'success' && item.text)?.text ||
    activeSnapshot.openaiResult ||
    activeSnapshot.deeplResult ||
    activeSnapshot.baiduResult ||
    activeSnapshot.ollamaResult ||
    '';

  const updateSnapshot = (newSnapshot: TranslationSnapshot) => {
    if (onActiveSnapshotChange) {
      onActiveSnapshotChange(newSnapshot);
    } else {
      setInternalSnapshot(newSnapshot);
    }
  };

  const activeOcrServices = ocrConfigs
    .filter((c) => c.enabled !== false && (c.type === 'local-native' || isRemoteOcrType(c.type)))
    .map((c) => ({
      id: c.id,
      name: c.name,
    }));
  const [internalPinned, setInternalPinned] = useState(false);
  const isPinned = typeof alwaysOnTop === 'boolean' ? alwaysOnTop : internalPinned;
  const [internalTargetLang, setInternalTargetLang] = useState(
    () => translatePrefs?.primaryTargetLang || 'zh-CN',
  );
  const [internalSourceLang, setInternalSourceLang] = useState('auto');
  const sourceLang = controlledSourceLang ?? internalSourceLang;
  const targetLang = controlledTargetLang ?? internalTargetLang;
  const matchedDetection =
    sourceLang === 'auto' && languageDetection?.text === sourceText.trim()
      ? languageDetection
      : null;
  const detectedLang = matchedDetection?.language ?? null;
  const detectedConfidence = matchedDetection?.confidence;
  const detectedLangLabel =
    detectedLang === 'en'
      ? '英语'
      : detectedLang === 'zh-CN' || detectedLang === 'zh' || detectedLang === 'zh-Hans'
        ? '中文'
        : detectedLang === 'zh-TW' || detectedLang === 'zh-Hant'
          ? '繁体中文'
          : detectedLang === 'ja'
            ? '日语'
            : detectedLang === 'ko'
              ? '韩语'
              : detectedLang === 'fr'
                ? '法语'
                : detectedLang === 'de'
                  ? '德语'
                  : detectedLang === 'es'
                    ? '西班牙语'
                    : detectedLang === 'pt'
                      ? '葡萄牙语'
                      : detectedLang === 'it'
                        ? '意大利语'
                        : detectedLang === 'ru'
                          ? '俄语'
                          : detectedLang === 'ar'
                            ? '阿拉伯语'
                            : detectedLang === 'th'
                              ? '泰语'
                              : detectedLang === 'vi'
                                ? '越南语'
                                : detectedLang;
  useEffect(() => {
    const text = sourceText.trim();
    if (sourceLang !== 'auto' || !text) return;
    let active = true;
    const timer = setTimeout(() => {
      api
        .detectLanguage(text)
        .then((result) => {
          if (active) {
            setLanguageDetection({
              text,
              language: result.language,
              confidence: typeof result.confidence === 'number' ? result.confidence : 0,
            });
          }
        })
        .catch(() => {
          if (active) setLanguageDetection({ text, language: null, confidence: 0 });
        });
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [sourceLang, sourceText]);
  const setSourceLang = (lang: string) => {
    if (onSourceLangChange) onSourceLangChange(lang);
    else setInternalSourceLang(lang);
  };
  const setTargetLang = (lang: string) => {
    if (onTargetLangChange) onTargetLangChange(lang);
    else setInternalTargetLang(lang);
  };
  const secondaryTargetLang = translatePrefs?.secondaryTargetLang || 'en';
  const primaryTargetLang = translatePrefs?.primaryTargetLang || 'zh-CN';
  const autoSecondary = shouldUseSecondaryTarget({
    sourceText,
    sourceLang,
    targetLang: targetLang === secondaryTargetLang ? primaryTargetLang : targetLang,
    primary: primaryTargetLang,
    secondary: secondaryTargetLang,
    detectedLanguage: matchedDetection ? matchedDetection.language : undefined,
    detectedConfidence,
    confidenceThreshold: translatePrefs?.languageDetectConfidence,
  });
  const effectiveTargetLang = autoSecondary ? secondaryTargetLang : targetLang;
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // 输入法组合输入期间，回车不提交翻译。
  const [isComposing, setIsComposing] = useState(false);

  // UI-05 / D03-F09 / F06 / D03-F14 / C02: 活动 OCR 任务快照，不跟随后续全局默认
  const [internalOcrTask, setInternalOcrTask] = useState<OcrTaskSnapshot>(() =>
    createOcrTaskSnapshot({
      configs: ocrConfigs,
      defaultInstanceId: ocrPrefs?.defaultInstanceId || 'local-native',
      languageId: ocrPrefs?.selectedLanguagePack,
    }),
  );
  const isOcrTaskControlled = controlledOcrTask !== undefined;
  const ocrTask = isOcrTaskControlled ? controlledOcrTask : internalOcrTask;
  if (
    isImageSessionOpen &&
    ocrTask?.sliceIdentity &&
    ocrTask.sliceImageUrl &&
    lastAppendedSlice !== ocrTask.sliceIdentity
  ) {
    setLastAppendedSlice(ocrTask.sliceIdentity);
    const text = ocrTask.draftText || ocrTask.originalResult || '';
    const captureFragment: OrderedFragment = {
      id: `capture-${ocrTask.sliceIdentity}`,
      imageDataUrl: ocrTask.sliceImageUrl,
      text,
      status: text ? 'done' : 'error',
      error: text ? undefined : '本次截图尚无识别结果，可重试',
      revision: 1,
      width: ocrTask.sliceWidth,
      height: ocrTask.sliceHeight,
      instanceId: ocrTask.instanceId,
      provider: ocrTask.instanceType,
      region:
        ocrTask.region && ocrTask.monitorId !== undefined
          ? { ...ocrTask.region, monitorId: ocrTask.monitorId }
          : undefined,
    };
    setImageFragments((current) => [...current, captureFragment]);
  }
  const ocrTaskRef = useRef<OcrTaskSnapshot | null>(ocrTask);
  const ocrRecognizeTimerRef = useRef<number | null>(null);
  const rerecognizeSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const updateOcrTask = (next: OcrTaskSnapshot) => {
    ocrTaskRef.current = next;
    if (onActiveOcrTaskChange) onActiveOcrTaskChange(next);
    else setInternalOcrTask(next);
  };
  const ocrServiceId = ocrTask?.instanceId ?? 'local-native';
  const ocrLangId = ocrTask?.languageId ?? 'zh-en';
  const ocrText = ocrTask?.draftText ?? '';
  const setOcrText = (value: string | ((prev: string) => string)) => {
    const current = ocrTaskRef.current;
    if (!current) return;
    const nextText = typeof value === 'function' ? value(current.draftText) : value;
    updateOcrTask(applyOcrTaskDraft(current, nextText));
  };
  const [pendingOcrServiceId, setPendingOcrServiceId] = useState(ocrServiceId);
  const [pendingOcrLangId, setPendingOcrLangId] = useState(ocrLangId);
  const [isOcrAdjustOpen, setIsOcrAdjustOpen] = useState(false);
  const [isCloudOcrConfirmOpen, setIsCloudOcrConfirmOpen] = useState(false);

  // Esc 逐层收起浮窗内的面板/抽屉；无可收起层级时隐藏浮窗（不干扰确认对话框与打开中的弹出层）
  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      if (isSourceMoreOpen || isCloudOcrConfirmOpen) return;
      if (
        document.querySelector(
          '[role="listbox"], [role="dialog"], [role="alertdialog"], [role="menu"]',
        )
      ) {
        return;
      }
      if (isOcrAdjustOpen) {
        event.preventDefault();
        setIsOcrAdjustOpen(false);
        return;
      }
      if (isStandaloneLookup) {
        event.preventDefault();
        setIsStandaloneLookup(false);
        return;
      }
      if (isLookupOpen) {
        event.preventDefault();
        setIsLookupOpen(false);
        return;
      }
      if (isImageSessionOpen) {
        event.preventDefault();
        setIsImageSessionOpen(false);
        return;
      }
      if (!isDesktopProduct()) return;
      event.preventDefault();
      if (currentScreen === 'ocr-scanning') {
        onCancelCapture?.();
        return;
      }
      void hideProductWindow();
    };
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [
    currentScreen,
    isCloudOcrConfirmOpen,
    isSourceMoreOpen,
    isOcrAdjustOpen,
    isStandaloneLookup,
    isLookupOpen,
    isImageSessionOpen,
    onCancelCapture,
    setIsImageSessionOpen,
  ]);
  const [pendingOcrConfigSnapshot, setPendingOcrConfigSnapshot] = useState<OcrConfig | null>(null);
  const [pendingOcrConfigRevision, setPendingOcrConfigRevision] = useState('');
  const [isPreparingOcr, setIsPreparingOcr] = useState(false);
  const prepareSequence = useRef(0);
  useLayoutEffect(() => {
    prepareSequence.current += 1;
  }, [isOcrAdjustOpen, pendingOcrServiceId, pendingOcrLangId]);
  const [cloudConfirmIntent, setCloudConfirmIntent] = useState<'re-recognize' | 'adjust'>(
    're-recognize',
  );
  const [overlayRootEl, setOverlayRootEl] = useState<HTMLDivElement | null>(null);
  const [ocrConflictVisible, setOcrConflictVisible] = useState(false);
  const [ocrPreviousText, setOcrPreviousText] = useState<string | null>(null);
  const [ocrRecoveryNotice, setOcrRecoveryNotice] = useState<string | null>(null);
  const [ocrRecoveryNoticeKind, setOcrRecoveryNoticeKind] = useState<OcrNoticeKind>('success');
  const [sliceCopyNotice, setSliceCopyNotice] = useState<string | null>(null);

  const showOcrNotice = (text: string, kind: OcrNoticeKind = 'success') => {
    setOcrRecoveryNoticeKind(kind);
    setOcrRecoveryNotice(text);
    window.setTimeout(() => setOcrRecoveryNotice(null), 3000);
  };

  useEffect(() => {
    ocrTaskRef.current = ocrTask;
  }, [ocrTask]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (ocrRecognizeTimerRef.current !== null) {
        window.clearTimeout(ocrRecognizeTimerRef.current);
      }
    };
  }, []);

  // 判定当前编辑文本是否与原快照不一致 (D03-F04)
  const isInputDifferentFromSnapshot =
    sourceText.trim() !== '' && sourceText.trim() !== activeSnapshot.sourceText.trim();

  // 判定当前语言选择是否与原快照不一致 (D03-F04: 语言变化也应提示)
  const isLanguageDifferentFromSnapshot =
    Boolean(activeSnapshot.targetLang && effectiveTargetLang !== activeSnapshot.targetLang) ||
    Boolean(
      activeSnapshot.sourceLang &&
      sourceLang !== 'auto' &&
      sourceLang !== activeSnapshot.sourceLang,
    );

  const isSnapshotStale = isInputDifferentFromSnapshot || isLanguageDifferentFromSnapshot;

  const isAutoSourceEqualTarget = autoSecondary;

  const [undoOriginalText, setUndoOriginalText] = useState<string | null>(null);

  // 剪贴板监听逻辑 (默认关闭，受 translatePrefs.clipboardListen 控制)
  const isClipboardListenEnabled = Boolean(translatePrefs?.clipboardListen);
  const lastSubmittedTextRef = useRef<string>(sourceText.trim());

  const handleCopy = (id: string, text: string) => {
    markSelfCopiedText(text);
    navigator.clipboard?.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1500);
  };

  // 提交新翻译时创建并绑定新快照。
  const handleUpdateTranslationToLatest = (overrideText?: unknown) => {
    const textToTranslate = typeof overrideText === 'string' ? overrideText : sourceText;
    if (!textToTranslate.trim()) return;
    const nextRevision = activeSnapshot.revision + 1;
    const now = new Date();
    const timeStr = `${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}:${String(
      now.getSeconds(),
    ).padStart(2, '0')}`;

    if (onProductTranslate) {
      const hasOverride = typeof overrideText === 'string';
      const sameText = textToTranslate.trim() === matchedDetection?.text;
      const baseTarget = hasOverride ? primaryTargetLang : effectiveTargetLang;
      onProductTranslate({
        sourceText: textToTranslate,
        sourceLang,
        targetLang: baseTarget,
        origin: 'input',
        revision: nextRevision,
        detectedLanguage: sameText ? matchedDetection?.language : undefined,
        detectedConfidence: sameText ? matchedDetection?.confidence : undefined,
      });
      return;
    }
    const newSnapshot: TranslationSnapshot = {
      revision: nextRevision,
      sourceText: textToTranslate,
      timestamp: timeStr,
      sourceLang: sourceLang,
      targetLang: targetLang,
      guidance: 'no-enabled-instances',
    };

    updateSnapshot(newSnapshot);
  };

  const translateLatestRef = useRef(handleUpdateTranslationToLatest);
  useLayoutEffect(() => {
    translateLatestRef.current = handleUpdateTranslationToLatest;
  });

  const handleRetranslate = (text: string) => {
    if (!text.trim()) return;
    const newSource = text.trim();
    const currentTarget = effectiveTargetLang;
    const currentSource = sourceLang === 'auto' ? 'zh-CN' : sourceLang;
    const newSourceLang = currentTarget;
    const newTargetLang = currentSource;
    onSourceTextChange(newSource);
    setSourceLang(newSourceLang);
    setTargetLang(newTargetLang);
    lastSubmittedTextRef.current = newSource;
    if (onProductTranslate) {
      onProductTranslate({
        sourceText: newSource,
        sourceLang: newSourceLang,
        targetLang: newTargetLang,
        origin: 'input',
        revision: activeSnapshot.revision + 1,
      });
    } else {
      handleUpdateTranslationToLatest(newSource);
    }
  };

  const showSourceNotice = (message: string) => {
    setSourceActionNotice(message);
    if (sourceNoticeTimerRef.current) {
      clearTimeout(sourceNoticeTimerRef.current);
    }
    sourceNoticeTimerRef.current = setTimeout(() => {
      setSourceActionNotice(null);
    }, 2000);
  };

  const handleAiExplain = (word: string) => {
    const text = word.trim();
    if (!text) {
      setAiExplainState({ status: 'error', text: null, error: '请输入要查询的词条。' });
      return;
    }
    const expert = experts?.find((item) => item.enabled && item.builtinKey === 'vocab');
    if (!expert) {
      setAiExplainState({ status: 'error', text: null, error: '请先启用“生词助手”专家。' });
      return;
    }
    const instances = providers.filter(
      (item) => item.enabled && !isManualProvider(item) && supportsGenericPrompt(item.type),
    );
    if (!onExplainWord || instances.length === 0) {
      setAiExplainState({
        status: 'error',
        text: null,
        error: '请先启用支持专家的自动翻译服务。',
      });
      return;
    }
    const seq = aiExplainSeqRef.current + 1;
    aiExplainSeqRef.current = seq;
    setAiExplainState({ status: 'loading', text: null, error: null });
    void onExplainWord({
      word: text,
      targetLang: effectiveTargetLang,
      expertId: expert.id,
      instanceIds: instances.map((item) => item.id),
    })
      .then((explanation) => {
        if (!mountedRef.current || aiExplainSeqRef.current !== seq) return;
        setAiExplainState({ status: 'success', text: explanation, error: null });
      })
      .catch((error: unknown) => {
        if (!mountedRef.current || aiExplainSeqRef.current !== seq) return;
        if (
          error instanceof Error &&
          (error.name === 'AbortError' ||
            error.message.includes('aborted') ||
            error.message.includes('已取消'))
        ) {
          // 不把取消变成错误反馈
          setAiExplainState((prev) =>
            prev.status === 'loading' ? { status: 'idle', text: null, error: null } : prev,
          );
          return;
        }
        const message =
          error instanceof Error && error.message.trim()
            ? error.message
            : 'AI 解析失败，请稍后重试。';
        setAiExplainState({ status: 'error', text: null, error: message });
      });
  };

  const handleClipboardNewText = (text: string) => {
    onSourceTextChange(text);
    lastSubmittedTextRef.current = text.trim();
    handleUpdateTranslationToLatest(text);
  };

  const {
    isPaused: isClipboardPaused,
    pause: pauseClipboard,
    resume: resumeClipboard,
  } = useClipboardListener({
    enabled: isClipboardListenEnabled,
    onNewText: handleClipboardNewText,
    avoidFullscreenInterference,
  });

  const handlePrimaryTranslate = () => {
    if (isComposing || !sourceText.trim()) return;
    lastSubmittedTextRef.current = sourceText.trim();
    handleUpdateTranslationToLatest();
  };

  // 输入防抖翻译：默认关闭；开启时停止输入 800ms 触发；IME 组合输入时不提交
  const autoTranslateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (autoTranslateTimerRef.current) {
      clearTimeout(autoTranslateTimerRef.current);
      autoTranslateTimerRef.current = null;
    }

    if (!translatePrefs?.inputAutoTranslate) {
      return;
    }

    if (isComposing) {
      return;
    }

    const trimmed = sourceText.trim();
    if (!trimmed || trimmed === lastSubmittedTextRef.current) {
      return;
    }

    autoTranslateTimerRef.current = setTimeout(() => {
      if (isComposing) return;
      const cur = sourceText.trim();
      if (!cur || cur === lastSubmittedTextRef.current) return;
      lastSubmittedTextRef.current = cur;
      translateLatestRef.current();
    }, INPUT_DEBOUNCE_MS);

    return () => {
      if (autoTranslateTimerRef.current) {
        clearTimeout(autoTranslateTimerRef.current);
        autoTranslateTimerRef.current = null;
      }
    };
  }, [sourceText, isComposing, translatePrefs?.inputAutoTranslate]);

  const handleFormatParagraphs = () => {
    if (!sourceText.trim()) return;
    const res = applyFormatParagraphs(sourceText);
    if (res.changed) {
      setUndoOriginalText(res.undoOriginalText);
      onSourceTextChange(res.formattedText);
    }
  };

  const handleUndoParagraphs = () => {
    if (undoOriginalText !== null) {
      onSourceTextChange(undoOriginalText);
      setUndoOriginalText(null);
    }
  };

  const handleCopyNaming = () => {
    if (!sourceText.trim()) return;
    const res = formatAndCopyNaming(sourceText, 'camel', (t) => {
      markSelfCopiedText(t);
      void navigator.clipboard?.writeText(t);
    });
    if (res.success) {
      setCopiedId('named');
      showSourceNotice('已转换为标识符并复制');
      setTimeout(() => setCopiedId(null), 1500);
    }
  };

  // 截图 OCR 送入当前翻译会话
  const handleSendOcrToTranslate = () => {
    const cleaned = applyOcrCleanup(ocrText, ocrPrefs);
    onSourceTextChange(cleaned);
    const nextRev = activeSnapshot.revision + 1;
    if (onProductTranslate) {
      onProductTranslate({
        sourceText: cleaned,
        sourceLang: sourceLang,
        targetLang: effectiveTargetLang,
        origin: 'ocr',
        revision: nextRev,
      });
      onScreenChange('translate');
      return;
    }
    const newSnapshot: TranslationSnapshot = {
      revision: nextRev,
      sourceText: ocrText,
      timestamp: '刚刚 (来自 OCR 切片)',
      sourceLang: 'en',
      targetLang: targetLang,
      guidance: 'no-enabled-instances',
    };
    updateSnapshot(newSnapshot);
    onScreenChange('translate');
  };

  const commitOcrEngine = (
    instanceId: string,
    languageId: string,
    boundConfig?: OcrConfig | null,
  ): OcrTaskSnapshot | null => {
    const current = ocrTaskRef.current;
    if (!current) return null;
    const next = bindOcrTaskInstance(current, {
      configs: boundConfig ? [boundConfig] : ocrConfigs,
      instanceId,
      languageId,
    });
    updateOcrTask(next);
    return next;
  };

  const isRerecognizeCurrent = (generation: {
    taskId: string;
    editRevision: number;
    seq: number;
  }) => {
    if (!mountedRef.current) return false;
    const live = ocrTaskRef.current;
    return Boolean(
      live &&
      isOcrGenerationCurrent(live, generation) &&
      rerecognizeSeqRef.current === generation.seq,
    );
  };

  const applyRerecognizeOutcome = (
    payload: LocalOcrRerecognizeResult,
    generation: { taskId: string; editRevision: number; seq: number },
    customNotice?: string,
  ) => {
    const currentLive = ocrTaskRef.current;
    if (!currentLive || !isRerecognizeCurrent(generation)) return;
    const outcome = classifyOcrOutcome({
      class: payload.class,
      text: payload.text,
      error: payload.error,
    });
    if (outcome.kind === 'failed' || outcome.kind === 'cancelled') {
      showOcrNotice(outcome.error || payload.error || '重新识别失败', 'failed');
      return outcome;
    }
    if (outcome.kind === 'empty') {
      updateOcrTask({
        ...currentLive,
        draftText: '',
        originalResult: '',
      });
      showOcrNotice('未识别到文字', 'empty');
      return outcome;
    }
    const cleaned = applyOcrCleanup(outcome.text, ocrPrefs);
    updateOcrTask({
      ...currentLive,
      draftText: cleaned,
      originalResult: cleaned,
    });
    showOcrNotice(customNotice || '已使用所选 OCR 完成重新识别');
    return outcome;
  };

  // F06 / C02: 起定时器前记录 taskId+editRevision；回包不匹配则丢弃，不覆盖手工草稿
  const executeOcrReRecognize = (
    customNotice?: string,
    options?: {
      force?: boolean;
      confirmUpload?: boolean;
      instanceId?: string;
      configRevision?: string;
    },
  ) => {
    const current = ocrTaskRef.current;
    if (!current) return;
    const generation = {
      taskId: current.taskId,
      editRevision: current.editRevision,
      seq: ++rerecognizeSeqRef.current,
    };
    if (!options?.force && current.draftText.trim() !== current.originalResult.trim()) {
      setOcrConflictVisible(true);
      return;
    }
    if (ocrRecognizeTimerRef.current !== null) {
      window.clearTimeout(ocrRecognizeTimerRef.current);
    }
    ocrRecognizeTimerRef.current = window.setTimeout(() => {
      ocrRecognizeTimerRef.current = null;
      const live = ocrTaskRef.current;
      if (!live || !isRerecognizeCurrent(generation)) return;
      if (onLocalOcrRerecognize) {
        if (live.instanceType === 'local-native') {
          const liveConfig = ocrConfigs.find((item) => item.id === live.instanceId);
          const installed = installedVisionLangs(liveConfig, installedOcrLanguages);
          if (!isLocalOcrPackAvailable(live.languageId, installed)) {
            showOcrNotice('当前语言包在本地 OCR 不可用', 'failed');
            return;
          }
        }
        void onLocalOcrRerecognize(visionLangsForPack(live.languageId), {
          confirmUpload: options?.confirmUpload,
          instanceId: options?.instanceId ?? live.instanceId,
          ...(options?.configRevision ? { configRevision: options.configRevision } : {}),
        })
          .then((result) => {
            applyRerecognizeOutcome(result, generation, customNotice);
          })
          .catch((error: unknown) => {
            if (!isRerecognizeCurrent(generation)) return;
            showOcrNotice(error instanceof Error ? error.message : '重新识别失败', 'failed');
          });
        return;
      }
      const liveConfig = ocrConfigs.find((item) => item.id === live.instanceId);
      const installed = installedVisionLangs(liveConfig, installedOcrLanguages);
      showOcrNotice(
        live.instanceType !== 'local-native'
          ? '当前没有可用的接口重新识别入口'
          : isLocalOcrPackAvailable(live.languageId, installed)
            ? '重新识别尚未实现'
            : '当前语言包在本地 OCR 不可用',
        'failed',
      );
    }, OCR_RE_RECOGNIZE_DELAY_MS);
  };

  // F06: 取消云端 OCR 确认：取消保持原服务、原语言、原文本和结果
  const handleCancelCloudOcr = () => {
    setPendingOcrServiceId(ocrServiceId);
    setPendingOcrLangId(ocrLangId);
    setIsCloudOcrConfirmOpen(false);
  };

  // F06: 确认云端 OCR。普通重识别沿用任务快照；明确调整才重新捕获当前配置。
  const handleConfirmCloudOcr = () => {
    if (cloudConfirmIntent === 'adjust') {
      commitOcrEngine(pendingOcrServiceId, pendingOcrLangId, pendingOcrConfigSnapshot);
      setIsOcrAdjustOpen(false);
      setIsCloudOcrConfirmOpen(false);
      executeOcrReRecognize('已切换至接口识别 OCR 并完成重新识别 (切片 v2)', {
        confirmUpload: true,
        instanceId: pendingOcrServiceId,
        configRevision: pendingOcrConfigRevision || undefined,
      });
      return;
    }
    setIsCloudOcrConfirmOpen(false);
    executeOcrReRecognize(undefined, {
      confirmUpload: true,
      instanceId: ocrTaskRef.current?.instanceId,
    });
  };

  // UI-05 / D03-F09 / F06 / D03-F14: 判定实例是否为接口 OCR 属性 (按 type !== 'local-native' 判断)
  const isCloudOcrService = (serviceId: string) => {
    const config = ocrConfigs.find((c) => c.id === serviceId);
    if (config) {
      return isRemoteOcrType(config.type);
    }
    return ocrTask?.instanceId === serviceId && isRemoteOcrType(ocrTask.instanceType);
  };

  // UI-05 / D03-F09 / F06: 调整抽屉“应用并重新识别”
  const handleApplyAdjustment = async () => {
    if (isCloudOcrService(pendingOcrServiceId)) {
      const config = ocrConfigs.find(
        (item) => item.id === pendingOcrServiceId && item.enabled !== false,
      );
      if (!config) {
        showOcrNotice('所选服务已不可用，请重新选择', 'failed');
        return;
      }
      const captured = { ...config };
      const task = ocrTaskRef.current;
      const sequence = ++prepareSequence.current;
      setIsPreparingOcr(true);
      try {
        const revision = onLocalOcrRerecognize ? await ocrConfigRevision(captured) : '';
        if (
          !mountedRef.current ||
          sequence !== prepareSequence.current ||
          ocrTaskRef.current?.taskId !== task?.taskId ||
          ocrTaskRef.current?.editRevision !== task?.editRevision
        )
          return;
        setPendingOcrConfigSnapshot(captured);
        setPendingOcrConfigRevision(revision);
        setCloudConfirmIntent('adjust');
        setIsCloudOcrConfirmOpen(true);
      } catch {
        showOcrNotice('无法校验服务配置，请重新选择', 'failed');
      } finally {
        if (mountedRef.current) setIsPreparingOcr(false);
      }
      return;
    }
    const applyConfig = ocrConfigs.find((item) => item.id === pendingOcrServiceId);
    const installed = installedVisionLangs(applyConfig, installedOcrLanguages);
    if (!isLocalOcrPackAvailable(pendingOcrLangId, installed)) {
      showOcrNotice('当前语言包在本地 OCR 不可用', 'failed');
      return;
    }
    commitOcrEngine(pendingOcrServiceId, pendingOcrLangId);
    setIsOcrAdjustOpen(false);
    executeOcrReRecognize();
  };

  // 普通重识别沿用快照；仅抽屉内改实例才重新捕获。
  const handleToolbarReRecognize = () => {
    const adjusting =
      isOcrAdjustOpen && (pendingOcrServiceId !== ocrServiceId || pendingOcrLangId !== ocrLangId);
    if (adjusting) {
      handleApplyAdjustment();
      return;
    }
    if (ocrTask?.instanceType && ocrTask.instanceType !== 'local-native') {
      setCloudConfirmIntent('re-recognize');
      setIsCloudOcrConfirmOpen(true);
      return;
    }
    executeOcrReRecognize();
  };

  // UI-05 / Section 6.5: 去换行 (可撤销动作)
  const handleCleanLineBreaks = () => {
    setOcrPreviousText(ocrText);
    setOcrText((prev) =>
      prev
        .replace(/\r?\n+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    );
  };

  // UI-05 / Section 6.5: 去空格 (可撤销动作)
  const handleCleanSpaces = () => {
    setOcrPreviousText(ocrText);
    setOcrText((prev) => prev.replace(/[ \t]+/g, ' ').trim());
  };

  // 撤销格式整理
  const handleUndoTextClean = () => {
    if (ocrPreviousText !== null) {
      setOcrText(ocrPreviousText);
      setOcrPreviousText(null);
    }
  };

  const handleCopyImageSlice = () => {
    if (!nativeShell) {
      setCopiedId('ocr-image');
      window.setTimeout(() => setCopiedId(null), 1500);
      return;
    }
    const imageUrl = ocrTask?.sliceImageUrl;
    if (!imageUrl) {
      setCopiedId(null);
      setSliceCopyNotice('无法复制此图片');
      window.setTimeout(() => setSliceCopyNotice(null), 3000);
      return;
    }
    setSliceCopyNotice(null);
    void invoke('copy_png_image', { dataUrl: imageUrl })
      .then(() => {
        setCopiedId('ocr-image');
        window.setTimeout(() => setCopiedId(null), 1500);
      })
      .catch((error: unknown) => {
        setCopiedId(null);
        setSliceCopyNotice(error instanceof Error ? error.message : '复制原图失败');
        window.setTimeout(() => setSliceCopyNotice(null), 3000);
      });
  };

  const sourceLangItems = [
    { id: 'auto', label: '自动检测' },
    { id: 'zh', label: '简体中文' },
    { id: 'en', label: 'English' },
    { id: 'ja', label: '日本語' },
  ];
  const targetLangItems = [
    { id: 'zh-CN', label: '简体中文' },
    {
      id: secondaryTargetLang,
      label: secondaryTargetLang === 'en' ? 'English' : secondaryTargetLang,
    },
    { id: 'ja', label: '日本語' },
    { id: 'ko', label: '한국어' },
  ];
  const ocrServiceItems = activeOcrServices.map((srv) => ({ id: srv.id, label: srv.name }));
  const currentOcrConfig =
    ocrConfigs.find((item) => item.id === (isOcrAdjustOpen ? pendingOcrServiceId : ocrServiceId)) ??
    ocrConfigs.find((item) => item.id === ocrTask?.instanceId);
  const currentInstalledLangs = installedVisionLangs(currentOcrConfig, installedOcrLanguages);
  const currentInstanceIsCloud =
    (currentOcrConfig && currentOcrConfig.type !== 'local-native') ||
    (!currentOcrConfig && isCloudOcrService(isOcrAdjustOpen ? pendingOcrServiceId : ocrServiceId));
  const ocrLangItems = OCR_LANG_PACKS.map((lang) => {
    const shortName = OCR_PACK_SHORT_NAME[lang.id] ?? lang.name;
    if (currentInstanceIsCloud) {
      return {
        id: lang.id,
        label: shortName,
      };
    }
    const available = isLocalOcrPackAvailable(lang.id, currentInstalledLangs);
    return {
      id: lang.id,
      label: available ? lang.name : `${shortName}（本地不可用）`,
      isDisabled: !available,
    };
  });
  const adjustCloudConfig =
    pendingOcrConfigSnapshot ?? ocrConfigs.find((c) => c.id === pendingOcrServiceId);
  const confirmCloudName =
    cloudConfirmIntent === 'adjust'
      ? (adjustCloudConfig?.name ?? ocrTask?.instanceName ?? '接口识别服务')
      : (ocrTask?.instanceName ?? '接口识别服务');
  const confirmCloudEndpoint =
    cloudConfirmIntent === 'adjust'
      ? ocrCapturedEndpoint(adjustCloudConfig) || '未指定端点'
      : ocrTask?.capturedEndpoint || '未指定端点';
  const confirmCloudSummary =
    cloudConfirmIntent === 'adjust'
      ? maskOcrConfig(adjustCloudConfig)
      : (ocrTask?.maskedConfig ?? '');

  const isOcrMode =
    isImageSessionOpen ||
    currentScreen === 'ocr-in-situ' ||
    currentScreen === 'ocr-scanning' ||
    currentScreen === 'ocr-empty' ||
    currentScreen === 'ocr-failed';
  const floatHeaderMode: 'translate' | 'lookup' | 'ocr' = isOcrMode
    ? 'ocr'
    : isStandaloneLookup
      ? 'lookup'
      : 'translate';
  const availableManualProviders = providers
    .filter((item) => item.enabled && item.requestMode === 'manual')
    .filter(
      (item) => !activeSnapshot.instanceResults?.some((result) => result.instanceId === item.id),
    );
  const activeExpertObj = experts?.find((item) => item.id === taskExpertId) ?? null;

  return (
    <div
      data-testid="floating-translate-window"
      className={
        nativeShell
          ? 'relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-canvas text-ink'
          : 'relative flex w-[480px] max-w-full max-h-[640px] flex-col overflow-clip rounded-2xl border border-hairline-strong bg-canvas text-ink shadow-2xl transition-all'
      }
      style={nativeShell ? undefined : { minHeight: '480px', maxHeight: '640px' }}
    >
      <div
        data-testid="translation-task"
        data-session-id={activeSnapshot.sessionId ?? ''}
        data-revision={activeSnapshot.revision}
        data-original-record-id={activeSnapshot.originalRecordId ?? ''}
        aria-hidden="true"
        hidden
      />
      {/* 浮窗顶栏。无系统标题栏时左侧可拖动窗口。 */}
      <div className="flex h-[42px] shrink-0 items-center gap-2 border-b border-hairline bg-surface px-3 select-none">
        <div
          className="flex shrink-0 cursor-grab items-center gap-2 active:cursor-grabbing"
          {...(nativeShell ? { 'data-tauri-drag-region': true } : {})}
        >
          <img src={brandIconUrl} alt="" className="size-5 shrink-0 rounded-md" draggable={false} />
          <span className="atelier-narrow-hide text-[13px] font-bold tracking-tight text-ink">
            LexHalo
          </span>
          <span data-testid="floating-window-badge" className="sr-only">
            {isOcrMode ? '识别文字' : floatHeaderMode === 'lookup' ? '英文查词' : '翻译浮窗'}
          </span>
        </div>

        <SegmentedControl
          ariaLabel="浮窗模式"
          size="compact"
          activeId={floatHeaderMode}
          onChange={(id) => {
            if (id === 'lookup') {
              setIsStandaloneLookup(true);
              setIsImageSessionOpen(false);
              if (isOcrMode) onScreenChange('translate');
              return;
            }
            if (id === 'ocr') {
              setIsStandaloneLookup(false);
              setIsImageSessionOpen(true);
              return;
            }
            setIsStandaloneLookup(false);
            setIsImageSessionOpen(false);
            onScreenChange('translate');
          }}
          items={[
            { id: 'translate', label: '翻译' },
            { id: 'lookup', label: '查词' },
            { id: 'ocr', label: '识字' },
          ]}
        />

        <div
          aria-hidden="true"
          className="h-full min-w-2 flex-1"
          {...(nativeShell ? { 'data-tauri-drag-region': true } : {})}
        />

        <div className="flex shrink-0 items-center gap-0.5">
          {/* 剪贴板监听暂停/继续 */}
          {isClipboardListenEnabled && (
            <Button
              isIconOnly
              variant="ghost"
              size="sm"
              onPress={() => (isClipboardPaused ? resumeClipboard() : pauseClipboard())}
              className={`size-7 min-h-7 min-w-7 rounded-md p-0 transition-colors ${
                isClipboardPaused
                  ? 'text-warning hover:bg-warning-soft'
                  : 'text-accent-ink hover:bg-accent-soft'
              }`}
              aria-label={isClipboardPaused ? '继续剪贴板监听' : '暂停剪贴板监听'}
            >
              {isClipboardPaused ? <ClipboardX size={14} /> : <ClipboardCheck size={14} />}
            </Button>
          )}

          {/* 固定浮窗 */}
          <Button
            isIconOnly
            variant="ghost"
            size="sm"
            onPress={() => {
              const next = !isPinned;
              void (async () => {
                try {
                  await setProductAlwaysOnTop(next);
                  setInternalPinned(next);
                  onPinChange?.(next);
                } catch (error) {
                  setInternalPinned(false);
                  console.error(error);
                }
              })();
            }}
            className={`size-7 min-h-7 min-w-7 rounded-md p-0 transition-colors ${
              isPinned
                ? 'bg-accent-soft text-accent-ink'
                : 'text-ink-secondary hover:bg-subtle hover:text-ink'
            }`}
            aria-label={isPinned ? '取消置顶' : '锁定置顶'}
          >
            {isPinned ? <Pin size={14} /> : <PinOff size={14} />}
          </Button>

          {/* 打开独立设置窗口快捷按钮 */}
          <Button
            isIconOnly
            variant="ghost"
            size="sm"
            onPress={() => onOpenSettings('preferences')}
            className="size-7 min-h-7 min-w-7 rounded-md p-0 text-ink-secondary hover:bg-subtle hover:text-ink"
            aria-label="打开设置"
          >
            <Settings size={14} />
          </Button>

          {/* 关闭/隐藏 */}
          <Button
            isIconOnly
            variant="ghost"
            size="sm"
            onPress={() => {
              if (isDesktopProduct()) {
                void hideProductWindow();
                return;
              }
              onScreenChange('translate');
            }}
            className="size-7 min-h-7 min-w-7 rounded-md p-0 text-ink-secondary hover:bg-subtle hover:text-ink"
            aria-label="隐藏浮窗"
          >
            <X size={14} />
          </Button>
        </div>
      </div>

      {/* 剪贴板监听隐私披露提示 */}
      {isClipboardListenEnabled && (
        <div
          data-testid="clipboard-privacy-notice"
          className="flex shrink-0 items-center justify-between border-b border-warning/25 bg-warning-soft px-3.5 py-1 text-[11px] text-warning"
        >
          <div className="flex items-center gap-1.5 truncate">
            <ClipboardCheck size={12} className="shrink-0" />
            <span className="truncate">
              剪贴板监听已启用：监测外部复制并自动翻译。复制文本会发送至已启用的翻译服务。
            </span>
          </div>
          <button
            type="button"
            onClick={() => (isClipboardPaused ? resumeClipboard() : pauseClipboard())}
            className="ml-2 shrink-0 underline hover:opacity-80"
          >
            {isClipboardPaused ? '恢复监听' : '临时暂停'}
          </button>
        </div>
      )}

      {/* 浮窗主工作区：操作栏位于原文编辑区顶部。 */}
      {isStandaloneLookup ? (
        <div
          data-float-body=""
          className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-2.5"
        >
          <div data-testid="standalone-lookup-panel">
            <DictionaryPanel
              inline
              initialWord={sourceText.trim()}
              isSpeaking={speech.isSpeaking && speech.speakingTarget === 'word'}
              onSpeak={(txt) => speech.speak(txt, 'word', undefined, 'en').catch(() => {})}
              onStopSpeech={() => {
                void speech.stop().catch(() => {});
              }}
              onWordChange={handleCancelAiExplain}
              onCancelAiExplain={handleCancelAiExplain}
              onAiExplain={handleAiExplain}
              aiExplanation={aiExplanation}
              isAiExplaining={isAiExplaining}
              aiError={aiStatusNotice}
            />
          </div>
        </div>
      ) : (
        <div
          data-float-body=""
          className="flex min-h-0 flex-1 flex-col overflow-hidden px-3 pt-2.5"
        >
          <section
            className="relative shrink-0 overflow-clip rounded-xl border border-hairline bg-surface shadow-2xs transition-colors focus-within:border-accent"
            onContextMenu={(event) => {
              event.preventDefault();
              const menuWidth = 204;
              const menuHeight = 228;
              const maxX = Math.max(8, window.innerWidth - menuWidth - 8);
              const maxY = Math.max(8, window.innerHeight - menuHeight - 8);
              setSourceMenuPos({
                x: Math.min(Math.max(8, event.clientX), maxX),
                y: Math.min(Math.max(8, event.clientY), maxY),
              });
              setIsSourceMoreOpen(true);
            }}
          >
            {isSourceMoreOpen ? (
              <div
                ref={sourceMoreRef}
                role="menu"
                style={{ left: sourceMenuPos.x, top: sourceMenuPos.y }}
                className="fixed z-30 w-48 rounded-lg border border-hairline-strong bg-surface p-1 text-ink shadow-lg"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="block w-full rounded-md px-2 py-1.5 text-left text-xs hover:bg-subtle"
                  onClick={() => {
                    setIsSourceMoreOpen(false);
                    onOpenSettings('preferences');
                  }}
                >
                  朗读设置
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="block w-full rounded-md px-2 py-1.5 text-left text-xs hover:bg-subtle"
                  onClick={() => {
                    setIsSourceMoreOpen(false);
                    handleFormatParagraphs();
                  }}
                >
                  整理段落
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="block w-full rounded-md px-2 py-1.5 text-left text-xs hover:bg-subtle"
                  onClick={() => {
                    setIsSourceMoreOpen(false);
                    handleCopyNaming();
                  }}
                >
                  转换为标识符并复制
                </button>
                {onReadSelection ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="block w-full rounded-md px-2 py-1.5 text-left text-xs hover:bg-subtle"
                    onClick={() => {
                      setIsSourceMoreOpen(false);
                      onReadSelection();
                    }}
                  >
                    读取其他应用选中文字
                  </button>
                ) : null}
                {undoOriginalText !== null ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="block w-full rounded-md px-2 py-1.5 text-left text-xs hover:bg-subtle"
                    onClick={() => {
                      setIsSourceMoreOpen(false);
                      handleUndoParagraphs();
                    }}
                  >
                    撤销整理
                  </button>
                ) : null}
              </div>
            ) : null}
            <div
              data-testid="source-action-row"
              className="flex flex-wrap items-center justify-between gap-1.5 border-b border-hairline bg-surface-2 px-2 py-1.5"
            >
              <div
                data-float-lang=""
                className="inline-flex h-[26px] min-w-0 flex-none items-center gap-0.5 rounded-md bg-subtle px-0.5"
              >
                {detectedLangLabel ? (
                  <span className="sr-only">已检测为{detectedLangLabel}</span>
                ) : null}
                <CompactSelect
                  selectedKey={sourceLang}
                  onSelectionChange={setSourceLang}
                  items={sourceLangItems}
                  aria-label="源语言选择"
                  density="compact"
                  className="!w-auto !flex-none"
                  triggerClassName="border-transparent bg-transparent shadow-none"
                />
                <Button
                  isIconOnly
                  variant="ghost"
                  size="sm"
                  onPress={() => {
                    const temp = targetLang;
                    setTargetLang(sourceLang === 'auto' ? 'en' : sourceLang);
                    setSourceLang(temp);
                  }}
                  className="size-[22px] min-h-[22px] min-w-[22px] shrink-0 rounded p-0 text-ink-secondary hover:bg-surface hover:text-ink"
                  aria-label="交换语言"
                >
                  <ArrowRightLeft size={12} />
                </Button>
                <CompactSelect
                  selectedKey={effectiveTargetLang}
                  onSelectionChange={setTargetLang}
                  items={targetLangItems}
                  aria-label="目标语言选择"
                  density="compact"
                  className="!w-auto !flex-none"
                  triggerClassName="border-transparent bg-transparent shadow-none"
                />
                {isAutoSourceEqualTarget ? (
                  <span className="shrink-0 whitespace-nowrap rounded bg-accent-soft px-1 py-0.5 text-[10px] font-semibold text-accent-ink">
                    备用英语
                  </span>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <FloatIconBtn
                  label="截图"
                  icon={<Camera size={14} aria-hidden="true" />}
                  onClick={() => onOpenScreenshotMask()}
                />
                <FloatIconBtn
                  label="识别图片"
                  pressed={isImageSessionOpen}
                  icon={<ImageIcon size={14} aria-hidden="true" />}
                  onClick={() => setIsImageSessionOpen((prev) => !prev)}
                />
                <FloatIconBtn
                  label={
                    speech.isSpeaking && speech.speakingTarget === 'source' ? '停止朗读' : '朗读'
                  }
                  pressed={speech.isSpeaking && speech.speakingTarget === 'source'}
                  disabled={!sourceText.trim()}
                  icon={<Volume2 size={14} aria-hidden="true" />}
                  onClick={() => {
                    if (speech.isSpeaking && speech.speakingTarget === 'source') {
                      void speech.stop().catch(() => {});
                      return;
                    }
                    void speech
                      .speak(sourceText, 'source', undefined, sourceLang ?? 'auto')
                      .catch(() => {});
                  }}
                />
                <FloatIconBtn
                  label="去除换行"
                  disabled={!sourceText.trim()}
                  icon={<WrapText size={14} aria-hidden="true" />}
                  onClick={() => handleFormatParagraphs()}
                />
                <FloatIconBtn
                  label="清空"
                  disabled={!sourceText.trim()}
                  icon={<Eraser size={14} aria-hidden="true" />}
                  onClick={() => {
                    onSourceTextChange('');
                    setUndoOriginalText(null);
                    lastSubmittedTextRef.current = '';
                  }}
                />
              </div>
            </div>
            <TextField value={sourceText} onChange={onSourceTextChange} className="w-full">
              <TextArea
                aria-label="原文输入"
                rows={3}
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="off"
                autoComplete="off"
                placeholder="输入或粘贴要翻译的文字"
                className="max-h-32 min-h-[68px] w-full resize-none overflow-y-auto rounded-none border-0 bg-transparent px-3 py-2 text-sm leading-[22px] text-ink shadow-none outline-none focus:border-transparent focus:ring-0"
                onCompositionStart={() => setIsComposing(true)}
                onCompositionEnd={() => setIsComposing(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (!e.shiftKey || e.metaKey || e.ctrlKey)) {
                    // F02: 处于中文拼音或日文假名组合选择中时，阻止回车提交翻译
                    if (isComposing || e.nativeEvent.isComposing) {
                      return;
                    }
                    e.preventDefault();
                    if (sourceText.trim()) {
                      lastSubmittedTextRef.current = sourceText.trim();
                      handleUpdateTranslationToLatest();
                    }
                  }
                }}
              />
            </TextField>
            <div className="flex items-center justify-between gap-2 border-t border-hairline bg-surface px-2.5 py-1.5">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]">
                {currentScreen === 'translate' &&
                experts &&
                (onApplyTaskContent || onTaskExpertChange || onTaskGlossariesChange) ? (
                  <TaskContentBar
                    compact
                    experts={experts}
                    glossaries={glossaries ?? []}
                    expertId={taskExpertId}
                    glossaryIds={taskGlossaryIds}
                    hasSourceText={sourceText.trim().length > 0}
                    manuals={[]}
                    onApplyTaskContent={onApplyTaskContent}
                    onExpertChange={onTaskExpertChange}
                    onGlossariesChange={onTaskGlossariesChange}
                  />
                ) : (
                  <>
                    {activeExpertObj ? (
                      <span className="rounded bg-accent-soft px-1.5 py-0.5 font-medium text-accent-ink">
                        专家 · {activeExpertObj.name}
                      </span>
                    ) : null}
                    {taskGlossaryIds.length > 0 ? (
                      <span className="rounded bg-subtle px-1.5 py-0.5 text-ink-secondary">
                        术语库 {taskGlossaryIds.length} 个
                      </span>
                    ) : null}
                  </>
                )}
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-2">
                <span className="shrink-0 font-mono text-[11px] text-ink-muted tabular-nums">
                  {sourceText.length} 字
                </span>
                {currentScreen === 'translate' ? (
                  <Button
                    variant="primary"
                    size="sm"
                    data-primary
                    onPress={handlePrimaryTranslate}
                    isDisabled={!sourceText.trim()}
                    className="h-[26px] shrink-0 rounded-md px-3 text-xs font-semibold"
                    aria-label={isSnapshotStale ? '更新翻译' : '翻译'}
                  >
                    {isSnapshotStale ? '更新翻译' : '翻译'}
                  </Button>
                ) : null}
              </div>
            </div>
          </section>

          {isImageSessionOpen && (
            <div data-testid="multi-image-session-container">
              <MultiImageCaptureSession
                fragments={imageFragments}
                onFragmentsChange={setImageFragments}
                onRecognize={(fragment, confirmed) =>
                  recognizeImportFragment({
                    fragment,
                    ocrConfig: currentOcrConfig,
                    langs:
                      currentInstalledLangs.length > 0
                        ? currentInstalledLangs
                        : ['zh-Hans', 'en-US'],
                    confirmUpload: confirmed,
                    sessionId: fragment.sessionId,
                    requestId: fragment.requestId,
                    runId: fragment.runId,
                  })
                }
                formulaSupported={isFormulaSupported(currentOcrConfig)}
                selectedOcrConfig={currentOcrConfig}
                lockedRegion={
                  ocrTask?.region && ocrTask.monitorId !== undefined
                    ? { ...ocrTask.region, monitorId: ocrTask.monitorId }
                    : undefined
                }
                onSendToTranslate={(combinedText) => {
                  onSourceTextChange(combinedText);
                  if (onProductTranslate && combinedText.trim()) {
                    onProductTranslate({
                      sourceText: combinedText,
                      sourceLang: controlledSourceLang ?? 'auto',
                      targetLang: controlledTargetLang ?? 'zh-CN',
                      origin: 'ocr',
                    });
                  }
                }}
                onContinuousCapture={() => onOpenScreenshotMask('ocr')}
                onClose={() => setIsImageSessionOpen(false)}
                pendingAction={pendingSessionAction}
                onRequestNativePick={onRequestNativePick}
                onRequestClipboardImport={onRequestClipboardImport}
                onActionConsumed={onActionConsumed}
              />
            </div>
          )}

          {currentScreen === 'translate' &&
          !isImageSessionOpen &&
          availableManualProviders.length > 0 &&
          onAppendInstance ? (
            <div
              data-testid="float-context-bar"
              className="mt-2 flex shrink-0 flex-wrap items-center justify-between gap-1.5 rounded-lg border border-hairline bg-surface-2 px-2.5 py-1.5 text-[11px]"
            >
              <span className="text-ink-muted">按需对比：</span>
              <div className="flex flex-wrap items-center gap-1">
                {availableManualProviders.map((provider) => (
                  <button
                    key={provider.id}
                    type="button"
                    disabled={!sourceText.trim()}
                    onClick={() => onAppendInstance(provider.id)}
                    className="rounded-md border border-dashed border-hairline-strong bg-surface px-2 py-0.5 font-medium text-ink-secondary transition-[background-color,border-color,color,transform] duration-150 hover:border-accent/40 hover:bg-accent-soft hover:text-accent-ink active:scale-95 disabled:opacity-45"
                  >
                    + {provider.name}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <AppScrollArea
            data-testid="floating-results-scroll"
            className="min-h-0 flex-1 space-y-2 overflow-y-auto px-0 py-2.5"
          >
            {/* =========================================================================
            SCENARIO 1: screen-translate (UI-01/02 正常翻译态 + F1 历史快照绑定)
           ========================================================================= */}
            {currentScreen === 'translate' && (
              <div id="screen-translate" data-screen="translate" className="space-y-2.5">
                {activeSnapshot.guidance === 'no-enabled-instances' ||
                (providers.filter((p) => p.enabled).length === 0 &&
                  !activeSnapshot.instanceResults) ? (
                  <div
                    data-testid="no-enabled-providers-card"
                    className="flex min-h-[180px] flex-col items-center justify-center rounded-xl border border-dashed border-accent/40 bg-accent-soft/70 p-6 text-center text-xs"
                  >
                    <div className="mb-2 flex size-10 items-center justify-center rounded-xl bg-accent-soft text-accent-ink">
                      <SlidersHorizontal size={20} />
                    </div>
                    <h4 className="text-sm font-bold text-ink">暂未启用任何翻译服务实例</h4>
                    <p className="mt-1 text-ink-secondary">
                      打开设置 → 服务实例与凭据 → 添加服务并填写真实 API
                      Key。当前不会发出网络翻译，也不会用模拟译文代替。
                    </p>
                    <Button
                      variant="ghost"
                      size="sm"
                      onPress={() => onOpenSettings('services')}
                      className="mt-3.5 inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg shadow-xs hover:bg-accent-hover"
                    >
                      <SlidersHorizontal size={13} />
                      前往设置配置服务
                    </Button>
                  </div>
                ) : sourceText.trim() === '' && !primaryTargetText.trim() ? (
                  /* 空输入状态引导 */
                  <div className="flex min-h-[180px] flex-col items-center justify-center rounded-xl border border-dashed border-hairline-strong bg-surface/60 p-6 text-center text-xs text-ink-secondary">
                    <Sparkles size={20} className="mb-2 text-accent-ink" />
                    <p className="font-semibold text-ink">输入文本后自动翻译</p>
                    <p className="mt-1">
                      ⌥ Space 显示或隐藏浮窗，⌥ D 划词，⌥ S 截图翻译，⌥ O 截图 OCR。
                    </p>
                  </div>
                ) : (
                  <>
                    {/* 旧结果提示与原输入快照对照。 */}
                    {isSnapshotStale && (
                      <div className="rounded-xl border border-amber-300 bg-amber-100 p-3 text-xs text-amber-950 shadow-xs dark:border-amber-800/80 dark:bg-amber-950/70 dark:text-amber-200">
                        <div className="flex items-start justify-between gap-2">
                          <div className="space-y-1">
                            <div className="flex items-center gap-1.5 font-bold text-amber-950 dark:text-amber-200">
                              <Clock size={14} className="text-amber-900 dark:text-amber-300" />
                              <span>当前结果对应之前的输入</span>
                            </div>
                            {isInputDifferentFromSnapshot && (
                              <p className="text-[11px] leading-relaxed text-amber-900 dark:text-amber-200 line-clamp-1">
                                原文已修改，当前结果不会自动替换。
                              </p>
                            )}
                            {isLanguageDifferentFromSnapshot && (
                              <p className="text-[11px] leading-relaxed text-amber-900 dark:text-amber-200 line-clamp-1">
                                语言方向已调整，当前结果仍使用之前的语言设置。
                              </p>
                            )}
                            <p className="text-[11px] font-medium text-amber-900 dark:text-amber-300">
                              点击“更新翻译”查看当前输入的新结果。
                            </p>
                          </div>
                        </div>
                      </div>
                    )}

                    {sourceActionNotice || undoOriginalText !== null ? (
                      <div className="mb-2 flex items-center gap-2 text-xs text-ink-secondary">
                        {sourceActionNotice ? <p role="status">{sourceActionNotice}</p> : null}
                        {undoOriginalText !== null ? (
                          <button
                            type="button"
                            className="rounded-lg border border-hairline-strong bg-surface px-2 py-1 text-ink hover:bg-subtle"
                            onClick={handleUndoParagraphs}
                          >
                            撤销整理
                          </button>
                        ) : null}
                      </div>
                    ) : null}

                    {speech.voiceError ? (
                      <div
                        role="status"
                        data-testid="voice-error-notice"
                        className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-amber-50 px-2.5 py-1.5 text-xs text-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <AlertCircle size={14} className="shrink-0" />
                          <span className="truncate">{speech.voiceError}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => onOpenSettings('preferences')}
                          className="shrink-0 text-accent underline hover:opacity-80"
                        >
                          朗读设置
                        </button>
                      </div>
                    ) : null}

                    {speech.speechError && !speech.voiceError ? (
                      <div
                        role="alert"
                        data-testid="speech-error-notice"
                        className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-rose-50 px-2.5 py-1.5 text-xs text-rose-700 dark:bg-rose-950/40 dark:text-rose-300"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <AlertCircle size={14} className="shrink-0" />
                          <span className="truncate">{speech.speechError}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => onOpenSettings('preferences')}
                          className="shrink-0 text-accent underline hover:opacity-80"
                        >
                          朗读设置
                        </button>
                      </div>
                    ) : null}

                    {activeSnapshot.instanceResults && activeSnapshot.instanceResults.length > 0
                      ? activeSnapshot.instanceResults.map((item, index) => {
                          const canCopy = item.status === 'success' && Boolean(item.text);
                          const canRetry = item.status === 'error' && Boolean(onRetryInstance);
                          const canCancelInstance =
                            (item.status === 'pending' || item.status === 'running') &&
                            Boolean(onCancelInstance);
                          const waitingText =
                            item.status === 'running'
                              ? '正在翻译…'
                              : item.status === 'pending'
                                ? '准备翻译…'
                                : '暂时没有译文';
                          const statusText =
                            item.status === 'error'
                              ? '失败'
                              : item.status === 'running'
                                ? '翻译中'
                                : item.status === 'pending'
                                  ? '翻译中'
                                  : '';
                          const collapsed =
                            index !== 0 &&
                            item.status !== 'error' &&
                            !expandedCards[item.instanceId];
                          if (collapsed) {
                            return (
                              <button
                                key={item.instanceId}
                                type="button"
                                data-testid={`tx-instance-${item.instanceId}`}
                                aria-expanded={false}
                                aria-label={`展开 ${item.instanceName}`}
                                className="flex w-full items-center gap-2 rounded-xl border border-hairline bg-surface px-3 py-2 text-left text-ink transition-[background-color,border-color,transform] duration-150 hover:border-hairline-strong hover:bg-surface-2 active:scale-[0.99]"
                                onClick={() =>
                                  setExpandedCards((current) => ({
                                    ...current,
                                    [item.instanceId]: true,
                                  }))
                                }
                              >
                                <span className="shrink-0 text-xs font-semibold">
                                  {item.instanceName}
                                </span>
                                <span
                                  className={`min-w-0 flex-1 truncate text-xs ${
                                    item.status === 'success'
                                      ? 'text-ink-secondary'
                                      : 'text-accent-ink'
                                  }`}
                                >
                                  {item.status === 'success'
                                    ? firstLineSummary(item.text || '')
                                    : waitingText}
                                </span>
                                <ChevronDown
                                  size={14}
                                  aria-hidden="true"
                                  className="text-ink-muted"
                                />
                              </button>
                            );
                          }
                          return (
                            <div
                              key={item.instanceId}
                              data-testid={`tx-instance-${item.instanceId}`}
                              className="rounded-xl border border-hairline bg-surface p-3 shadow-2xs"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                  <RankBadge rank={index + 1} isPreferred={index === 0} />
                                  <span className="truncate text-xs font-bold text-ink">
                                    {item.instanceName}
                                  </span>
                                  {index === 0 && item.status === 'success' ? (
                                    <span className="shrink-0 rounded-md bg-accent-soft px-1.5 py-0.5 text-[10px] font-semibold text-accent-ink">
                                      首选
                                    </span>
                                  ) : null}
                                  {statusText ? (
                                    <span
                                      className={`shrink-0 text-[11px] font-medium ${
                                        item.status === 'error' ? 'text-danger' : 'text-accent-ink'
                                      }`}
                                    >
                                      {statusText}
                                    </span>
                                  ) : null}
                                </div>
                                <div className="flex flex-wrap items-center gap-1">
                                  {item.status === 'success' && index === 0 ? (
                                    <FloatIconBtn
                                      label="查词"
                                      expanded={isLookupOpen}
                                      pressed={isLookupOpen}
                                      icon={<BookOpen size={14} aria-hidden="true" />}
                                      onClick={() => {
                                        if (isLookupOpen) {
                                          handleCancelAiExplain();
                                        }
                                        setIsLookupOpen((prev) => !prev);
                                      }}
                                    />
                                  ) : null}
                                  {item.status === 'success' && index !== 0 ? (
                                    <FloatIconBtn
                                      label={`收起 ${item.instanceName}`}
                                      icon={<ChevronUp size={14} aria-hidden="true" />}
                                      onClick={() =>
                                        setExpandedCards((current) => ({
                                          ...current,
                                          [item.instanceId]: false,
                                        }))
                                      }
                                    />
                                  ) : null}
                                  {canRetry ? (
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      data-testid={`tx-instance-retry-${item.instanceId}`}
                                      onPress={() => onRetryInstance?.(item.instanceId)}
                                      className="h-7 gap-1 rounded-lg px-2 text-xs"
                                      aria-label={`重试 ${item.instanceName}`}
                                    >
                                      <RefreshCw size={13} />
                                      重试
                                    </Button>
                                  ) : null}
                                  {canCancelInstance ? (
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      data-testid={`tx-instance-cancel-${item.instanceId}`}
                                      onPress={() => onCancelInstance?.(item.instanceId)}
                                      className="h-7 rounded-lg px-2.5 text-xs"
                                      aria-label={`取消 ${item.instanceName}`}
                                    >
                                      取消
                                    </Button>
                                  ) : null}
                                  {canCopy ? (
                                    <>
                                      <FloatIconBtn
                                        testId={`tx-instance-copy-${item.instanceId}`}
                                        onClick={() => {
                                          if (!item.text) return;
                                          handleCopy(`instance-${item.instanceId}`, item.text);
                                        }}
                                        label="复制"
                                        icon={
                                          copiedId === `instance-${item.instanceId}` ? (
                                            <Check size={14} className="text-emerald-600" />
                                          ) : (
                                            <Copy size={14} />
                                          )
                                        }
                                      />
                                      <SpeechButton
                                        text={item.text || ''}
                                        isSpeaking={
                                          speech.isSpeaking &&
                                          speech.speakingTarget === `instance-${item.instanceId}`
                                        }
                                        onSpeak={(txt) =>
                                          speech
                                            .speak(
                                              txt,
                                              `instance-${item.instanceId}`,
                                              undefined,
                                              activeSnapshot.targetLang,
                                            )
                                            .catch(() => {})
                                        }
                                        onStop={() => {
                                          void speech.stop().catch(() => {});
                                        }}
                                        title="译文朗读"
                                        disabled={speech.voices.length === 0}
                                      />
                                      <FloatIconBtn
                                        testId={`tx-instance-star-${item.instanceId}`}
                                        onClick={() => {
                                          const text = item.text || '';
                                          if (!text) return;
                                          onToggleFavorite?.({
                                            sessionId: activeSnapshot.sessionId,
                                            revision: activeSnapshot.revision,
                                            runId: item.runId,
                                            instanceId: item.instanceId,
                                            instanceName: item.instanceName,
                                            targetText: text,
                                            sourceText: activeSnapshot.sourceText || '',
                                          });
                                        }}
                                        label={
                                          isItemStarred(historyList ?? [], {
                                            sourceText: activeSnapshot.sourceText || '',
                                            targetText: item.text || '',
                                            provider: item.instanceName,
                                            recordId: historyRecordId(
                                              activeSnapshot,
                                              item.instanceId,
                                              item.runId,
                                            ),
                                          })
                                            ? '取消收藏'
                                            : '收藏'
                                        }
                                        icon={
                                          <Star
                                            size={14}
                                            className={
                                              isItemStarred(historyList ?? [], {
                                                sourceText: activeSnapshot.sourceText || '',
                                                targetText: item.text || '',
                                                provider: item.instanceName,
                                                recordId: historyRecordId(
                                                  activeSnapshot,
                                                  item.instanceId,
                                                  item.runId,
                                                ),
                                              })
                                                ? 'fill-amber-500 text-amber-500'
                                                : ''
                                            }
                                          />
                                        }
                                      />
                                      {onRetryInstance ? (
                                        <FloatIconBtn
                                          label="重新生成"
                                          testId={`tx-instance-regenerate-${item.instanceId}`}
                                          icon={<RefreshCw size={14} aria-hidden="true" />}
                                          onClick={() => onRetryInstance(item.instanceId)}
                                        />
                                      ) : null}
                                      <FloatIconBtn
                                        label="用此译文反向翻译"
                                        icon={<ArrowRightLeft size={14} aria-hidden="true" />}
                                        onClick={() => item.text && handleRetranslate(item.text)}
                                      />
                                    </>
                                  ) : null}
                                </div>
                              </div>
                              {index === 0 && item.status === 'success' && isLookupOpen ? (
                                <div className="mt-2">
                                  <DictionaryPanel
                                    inline
                                    initialWord=""
                                    isSpeaking={
                                      speech.isSpeaking && speech.speakingTarget === 'word'
                                    }
                                    onSpeak={(txt) =>
                                      speech.speak(txt, 'word', undefined, 'en').catch(() => {})
                                    }
                                    onStopSpeech={() => {
                                      void speech.stop().catch(() => {});
                                    }}
                                    onWordChange={handleCancelAiExplain}
                                    onCancelAiExplain={handleCancelAiExplain}
                                    onAiExplain={handleAiExplain}
                                    aiExplanation={aiExplanation}
                                    isAiExplaining={isAiExplaining}
                                    aiError={aiStatusNotice}
                                  />
                                  {aiStatusNotice ? (
                                    <p role="status" className="mt-1 text-xs text-ink-secondary">
                                      {aiStatusNotice}
                                    </p>
                                  ) : null}
                                </div>
                              ) : null}
                              {item.contentNote ? (
                                <p className="mt-1 text-[11px] text-ink-muted">
                                  {item.contentNote}
                                </p>
                              ) : null}
                              {item.error ? (
                                <p className="mt-2 rounded-lg border border-danger/25 bg-danger-soft px-3 py-2 text-sm text-danger">
                                  {item.error}
                                </p>
                              ) : item.text ? (
                                <div className="mt-2">
                                  {item.renderMarkdown ? (
                                    <SafeMarkdown text={item.text} />
                                  ) : (
                                    <p className="text-sm leading-relaxed text-ink">{item.text}</p>
                                  )}
                                </div>
                              ) : (
                                <p className="mt-2 text-sm leading-relaxed text-ink-secondary">
                                  {waitingText}
                                </p>
                              )}
                            </div>
                          );
                        })
                      : null}
                    {/* 没有实例快照时，按已启用服务展示同一套结果卡 */}
                    {(!activeSnapshot.instanceResults ||
                      activeSnapshot.instanceResults.length === 0) &&
                      providers
                        .filter((p) => p.enabled && p.requestMode !== 'manual')
                        .map((p, idx) => {
                          const text =
                            p.type === 'openai'
                              ? activeSnapshot.openaiResult || ''
                              : p.type === 'deepl'
                                ? activeSnapshot.deeplResult || ''
                                : p.type === 'baidu'
                                  ? activeSnapshot.baiduResult || ''
                                  : p.type === 'ollama'
                                    ? activeSnapshot.ollamaResult || ''
                                    : '';
                          const collapsed = idx !== 0 && !expandedCards[p.id];
                          if (collapsed) {
                            return (
                              <button
                                key={p.id}
                                type="button"
                                aria-expanded={false}
                                aria-label={`展开 ${p.name}`}
                                className="flex w-full items-center gap-2 rounded-xl border border-hairline bg-surface px-3 py-2 text-left text-ink transition-[background-color,border-color,transform] duration-150 hover:border-hairline-strong hover:bg-surface-2 active:scale-[0.99]"
                                onClick={() =>
                                  setExpandedCards((current) => ({ ...current, [p.id]: true }))
                                }
                              >
                                <span className="shrink-0 text-xs font-semibold">{p.name}</span>
                                <span className="min-w-0 flex-1 truncate text-xs text-ink-secondary">
                                  {firstLineSummary(text)}
                                </span>
                                <ChevronDown
                                  size={14}
                                  aria-hidden="true"
                                  className="text-ink-muted"
                                />
                              </button>
                            );
                          }
                          const starred = text
                            ? isItemStarred(historyList ?? [], {
                                sourceText: activeSnapshot.sourceText || '',
                                targetText: text,
                                provider: p.name,
                              })
                            : false;
                          return (
                            <div
                              key={p.id}
                              className="rounded-xl border border-hairline bg-surface p-3 shadow-2xs"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                  <RankBadge rank={idx + 1} isPreferred={idx === 0} />
                                  <span className="truncate text-xs font-semibold text-ink">
                                    {p.name}
                                  </span>
                                  {idx === 0 ? (
                                    <span className="shrink-0 rounded-md bg-accent-soft px-1.5 py-0.5 text-[10px] font-semibold text-accent-ink">
                                      首选
                                    </span>
                                  ) : null}
                                </div>
                                <div className="flex flex-wrap items-center gap-1">
                                  {idx === 0 ? (
                                    <FloatIconBtn
                                      label="查词"
                                      expanded={isLookupOpen}
                                      pressed={isLookupOpen}
                                      icon={<BookOpen size={14} aria-hidden="true" />}
                                      onClick={() => {
                                        if (isLookupOpen) {
                                          handleCancelAiExplain();
                                        }
                                        setIsLookupOpen((prev) => !prev);
                                      }}
                                    />
                                  ) : (
                                    <FloatIconBtn
                                      label={`收起 ${p.name}`}
                                      icon={<ChevronUp size={14} aria-hidden="true" />}
                                      onClick={() =>
                                        setExpandedCards((current) => ({
                                          ...current,
                                          [p.id]: false,
                                        }))
                                      }
                                    />
                                  )}
                                  <FloatIconBtn
                                    onClick={() => handleCopy(p.type, text)}
                                    label="复制"
                                    icon={
                                      copiedId === p.type ? (
                                        <Check size={14} className="text-emerald-600" />
                                      ) : (
                                        <Copy size={14} aria-hidden="true" />
                                      )
                                    }
                                  />
                                  {text ? (
                                    <SpeechButton
                                      text={text}
                                      isSpeaking={
                                        speech.isSpeaking &&
                                        speech.speakingTarget === `instance-${p.id}`
                                      }
                                      onSpeak={(txt) =>
                                        speech
                                          .speak(
                                            txt,
                                            `instance-${p.id}`,
                                            undefined,
                                            activeSnapshot.targetLang,
                                          )
                                          .catch(() => {})
                                      }
                                      onStop={() => {
                                        void speech.stop().catch(() => {});
                                      }}
                                      title="译文朗读"
                                      disabled={speech.voices.length === 0}
                                    />
                                  ) : null}
                                  {text ? (
                                    <FloatIconBtn
                                      testId={`tx-instance-star-${p.type}`}
                                      onClick={() =>
                                        onToggleFavorite?.({
                                          instanceId: p.id,
                                          instanceName: p.name,
                                          targetText: text,
                                          sourceText: activeSnapshot.sourceText || '',
                                        })
                                      }
                                      label={starred ? '取消收藏' : '收藏'}
                                      icon={
                                        <Star
                                          size={14}
                                          aria-hidden="true"
                                          className={starred ? 'fill-amber-500 text-amber-500' : ''}
                                        />
                                      }
                                    />
                                  ) : null}
                                  {text && onRetryInstance ? (
                                    <FloatIconBtn
                                      label="重新生成"
                                      testId={`tx-instance-regenerate-${p.id}`}
                                      icon={<RefreshCw size={14} aria-hidden="true" />}
                                      onClick={() => onRetryInstance(p.id)}
                                    />
                                  ) : null}
                                  {text ? (
                                    <FloatIconBtn
                                      label="用此译文反向翻译"
                                      icon={<ArrowRightLeft size={14} aria-hidden="true" />}
                                      onClick={() => handleRetranslate(text)}
                                    />
                                  ) : null}
                                </div>
                              </div>
                              {idx === 0 && isLookupOpen ? (
                                <div className="mt-2">
                                  <DictionaryPanel
                                    inline
                                    initialWord=""
                                    isSpeaking={
                                      speech.isSpeaking && speech.speakingTarget === 'word'
                                    }
                                    onSpeak={(txt) =>
                                      speech.speak(txt, 'word', undefined, 'en').catch(() => {})
                                    }
                                    onStopSpeech={() => {
                                      void speech.stop().catch(() => {});
                                    }}
                                    onWordChange={handleCancelAiExplain}
                                    onCancelAiExplain={handleCancelAiExplain}
                                    onAiExplain={handleAiExplain}
                                    aiExplanation={aiExplanation}
                                    isAiExplaining={isAiExplaining}
                                    aiError={aiStatusNotice}
                                  />
                                  {aiStatusNotice ? (
                                    <p role="status" className="mt-1 text-xs text-ink-secondary">
                                      {aiStatusNotice}
                                    </p>
                                  ) : null}
                                </div>
                              ) : null}
                              <p className="mt-2 text-sm leading-relaxed text-ink">{text}</p>
                            </div>
                          );
                        })}
                  </>
                )}
              </div>
            )}

            {/* =========================================================================
            SCENARIO 3: screen-ocr-in-situ (UI-05 OCR 原位编辑器与冲突对比 - F3, F6, D03-F09)
           ========================================================================= */}
            {currentScreen === 'ocr-in-situ' && (
              <div id="screen-ocr-in-situ" data-screen="ocr-in-situ" className="space-y-3">
                {ocrTask && (
                  <div
                    data-testid="ocr-task-snapshot"
                    hidden
                    className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-700 dark:border-slate-800 dark:bg-slate-900/70 dark:text-slate-300"
                  >
                    <div className="flex flex-wrap gap-x-3 gap-y-0.5">
                      <span>
                        任务 <span data-testid="ocr-task-id">{ocrTask.taskId}</span>
                      </span>
                      <span>
                        实例 <span data-testid="ocr-task-instance">{ocrTask.instanceName}</span>
                      </span>
                      <span>类型 {ocrTask.instanceType}</span>
                      <span>
                        配置{' '}
                        <span data-testid="ocr-task-masked-config">{ocrTask.maskedConfig}</span>
                      </span>
                      <span>语言 {ocrTask.languageId}</span>
                      <span>切片 {ocrTask.sliceIdentity}</span>
                    </div>
                  </div>
                )}

                {/* 图像切片预览与 OCR 实例 / 识别语言展示 (UI-05, D03-F09) */}
                <div
                  data-testid="ocr-slice-card"
                  className="relative overflow-hidden rounded-xl border border-hairline bg-surface p-3 text-ink shadow-2xs"
                >
                  <div className="flex items-center justify-between text-sm">
                    <span className="flex items-baseline gap-2">
                      <span className="font-semibold text-ink">截图</span>
                      {typeof ocrTask?.sliceWidth === 'number' &&
                      typeof ocrTask?.sliceHeight === 'number' ? (
                        <span className="font-mono text-xs text-ink-muted tabular-nums">
                          {ocrTask.sliceWidth} × {ocrTask.sliceHeight}
                        </span>
                      ) : null}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onPress={handleCopyImageSlice}
                      aria-label="原图入口"
                      className="h-7 rounded-md px-2 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink"
                    >
                      {copiedId === 'ocr-image' ? '已复制' : '复制图片'}
                    </Button>
                  </div>

                  {ocrTask?.sliceImageUrl ? (
                    <img
                      src={ocrTask.sliceImageUrl}
                      alt="本次截图原图"
                      className="mt-2 max-h-40 w-full rounded-lg bg-black/40 object-contain"
                    />
                  ) : (
                    <div className="mt-2 rounded-lg bg-subtle p-3 text-sm text-ink-secondary">
                      未获取到截图
                    </div>
                  )}
                  {sliceCopyNotice ? (
                    <p className="mt-1.5 text-[11px] text-danger">{sliceCopyNotice}</p>
                  ) : null}
                  <div className="mt-2 flex items-center justify-between">
                    <span className="text-xs text-ink-secondary">
                      语言 · {ocrLanguageLabel(ocrLangId)}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onPress={() => {
                        if (!isOcrAdjustOpen) {
                          setPendingOcrServiceId(ocrServiceId);
                          setPendingOcrLangId(ocrLangId);
                        }
                        setIsOcrAdjustOpen(!isOcrAdjustOpen);
                      }}
                      className="h-7 rounded-md px-2 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink"
                      data-testid="ocr-adjust-toggle"
                      aria-label="调整 OCR 服务与语言"
                    >
                      更换
                    </Button>
                  </div>

                  {/* UI-05 展开调整抽屉 (服务 / 语言选择) */}
                  {isOcrAdjustOpen && (
                    <div
                      data-testid="ocr-adjust-drawer"
                      className="mt-2.5 space-y-2 rounded-lg border border-hairline-strong bg-surface-2 p-2.5 text-xs text-ink"
                    >
                      <div className="flex items-center justify-between text-[11px] font-semibold text-ink">
                        <span>识别语言</span>
                        <Button
                          isIconOnly
                          variant="ghost"
                          size="sm"
                          onPress={() => {
                            setIsOcrAdjustOpen(false);
                            setPendingOcrServiceId(ocrServiceId);
                            setPendingOcrLangId(ocrLangId);
                          }}
                          className="size-6 min-h-6 min-w-6 rounded text-ink-muted hover:bg-subtle hover:text-ink"
                          aria-label="关闭 OCR 调整"
                        >
                          <X size={12} />
                        </Button>
                      </div>
                      <div className="grid grid-cols-2 gap-2 text-[11px]">
                        <div>
                          <label className="text-[11px] font-medium text-ink-secondary">方式</label>
                          <CompactSelect
                            selectedKey={pendingOcrServiceId}
                            onSelectionChange={setPendingOcrServiceId}
                            items={ocrServiceItems}
                            aria-label="本次 OCR 服务"
                            density="compact"
                            className="mt-1 w-full"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] font-medium text-ink-secondary">语言</label>
                          <CompactSelect
                            selectedKey={pendingOcrLangId}
                            onSelectionChange={setPendingOcrLangId}
                            items={ocrLangItems}
                            aria-label="本次 OCR 语言"
                            density="compact"
                            className="mt-1 w-full"
                          />
                        </div>
                      </div>
                      <div className="flex items-center justify-between pt-1">
                        <span className="text-[11px] text-ink-muted">
                          {isCloudOcrService(pendingOcrServiceId)
                            ? '用接口识别前会再确认一次'
                            : '图片仅在本机处理'}
                        </span>
                        <Button
                          variant="ghost"
                          size="sm"
                          onPress={handleApplyAdjustment}
                          isDisabled={isPreparingOcr}
                          className="h-7 shrink-0 whitespace-nowrap rounded-md bg-accent px-2.5 text-[11px] font-semibold text-accent-fg hover:bg-accent-hover"
                        >
                          应用并重新识别
                        </Button>
                      </div>
                    </div>
                  )}
                </div>

                {/* 重识别状态横幅：失败与空结果不使用成功状态颜色。 */}
                {ocrRecoveryNotice && (
                  <div
                    className={
                      ocrRecoveryNoticeKind === 'failed'
                        ? 'flex items-center justify-between rounded-xl border border-red-300 bg-red-100 px-3 py-2 text-xs font-semibold text-red-950 dark:border-red-800 dark:bg-red-950/70 dark:text-red-200'
                        : ocrRecoveryNoticeKind === 'empty'
                          ? 'flex items-center justify-between rounded-xl border border-amber-300 bg-amber-100 px-3 py-2 text-xs font-semibold text-amber-950 dark:border-amber-800 dark:bg-amber-950/70 dark:text-amber-200'
                          : 'flex items-center justify-between rounded-xl border border-emerald-300 bg-emerald-100 px-3 py-2 text-xs font-semibold text-emerald-950 dark:border-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-200'
                    }
                  >
                    <div className="flex items-center gap-1.5">
                      {ocrRecoveryNoticeKind === 'success' ? (
                        <Check size={14} className="text-emerald-700 dark:text-emerald-400" />
                      ) : (
                        <AlertCircle
                          size={14}
                          className={
                            ocrRecoveryNoticeKind === 'failed'
                              ? 'text-red-700 dark:text-red-400'
                              : 'text-amber-700 dark:text-amber-400'
                          }
                        />
                      )}
                      <span>{ocrRecoveryNotice}</span>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onPress={() => setOcrRecoveryNotice(null)}
                      className={
                        ocrRecoveryNoticeKind === 'failed'
                          ? 'text-red-800 hover:text-red-950 dark:text-red-300 dark:hover:text-white'
                          : ocrRecoveryNoticeKind === 'empty'
                            ? 'text-amber-800 hover:text-amber-950 dark:text-amber-300 dark:hover:text-white'
                            : 'text-emerald-800 hover:text-emerald-950 dark:text-emerald-300 dark:hover:text-white'
                      }
                      aria-label="关闭提示"
                    >
                      <X size={12} />
                    </Button>
                  </div>
                )}

                {/* F6 版本冲突横幅 (D03-F05 高对比度) */}
                {ocrConflictVisible && (
                  <div className="rounded-xl border border-amber-300 bg-amber-100 p-3 text-xs text-amber-950 dark:border-amber-800 dark:bg-amber-950/70 dark:text-amber-200">
                    <div className="flex items-start justify-between">
                      <div>
                        <span className="font-bold text-amber-950 dark:text-amber-200">
                          识别结果与手动修改内容不一致
                        </span>
                        <p className="mt-0.5 text-xs text-amber-900 dark:text-amber-200">
                          请选择采用新识别结果或保留手动修改。
                        </p>
                      </div>
                    </div>
                    <div className="mt-2.5 flex items-center gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        onPress={() => {
                          setOcrConflictVisible(false);
                          if (onLocalOcrRerecognize) {
                            executeOcrReRecognize(undefined, { force: true });
                          }
                        }}
                        className="rounded-lg !bg-amber-900 px-3 py-1 text-xs font-semibold !text-white hover:!bg-amber-950 whitespace-nowrap shrink-0"
                      >
                        采用新识别结果
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onPress={() => setOcrConflictVisible(false)}
                        className="shrink-0 whitespace-nowrap rounded-lg border border-warning/40 bg-surface px-2.5 py-1 text-xs font-semibold text-warning hover:bg-warning-soft"
                      >
                        保留手动修改
                      </Button>
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  <div>
                    <label className="text-sm font-semibold text-ink">识别到的文字</label>
                    <p className="mt-0.5 text-xs text-ink-secondary">
                      识别结果有误时可直接修改，然后翻译或复制。
                    </p>
                  </div>
                  <TextField value={ocrText} onChange={setOcrText} className="w-full">
                    <TextArea
                      aria-label="OCR 识别文本编辑"
                      rows={6}
                      className="w-full rounded-xl border border-hairline bg-surface p-3 text-sm leading-relaxed text-ink outline-none focus:border-accent"
                    />
                  </TextField>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      variant="ghost"
                      size="sm"
                      onPress={handleToolbarReRecognize}
                      className="flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-subtle px-2 text-xs font-semibold text-ink hover:bg-accent-soft hover:text-accent-ink"
                    >
                      <RefreshCw size={12} />
                      <span>重新识别</span>
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onPress={handleCleanLineBreaks}
                      className="h-7 shrink-0 whitespace-nowrap rounded-md bg-subtle px-2 text-xs font-medium text-ink-secondary hover:text-ink"
                    >
                      去换行
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onPress={handleCleanSpaces}
                      className="h-7 shrink-0 whitespace-nowrap rounded-md bg-subtle px-2 text-xs font-medium text-ink-secondary hover:text-ink"
                    >
                      去空格
                    </Button>
                    {ocrPreviousText !== null && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onPress={handleUndoTextClean}
                        className="flex h-7 shrink-0 items-center gap-0.5 whitespace-nowrap rounded text-xs text-warning hover:underline"
                      >
                        <Undo2 size={12} />
                        <span>撤销</span>
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      onPress={() => handleCopy('ocr-text', ocrText)}
                      className="ml-auto flex h-7 shrink-0 items-center gap-1 whitespace-nowrap text-xs font-semibold text-accent-ink hover:bg-accent-soft"
                    >
                      {copiedId === 'ocr-text' ? <Check size={12} /> : <Copy size={12} />}
                      <span>{copiedId === 'ocr-text' ? '已复制' : '复制文本'}</span>
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {/* =========================================================================
            F02: OCR 识别中状态 (screen-ocr-scanning)
           ========================================================================= */}
            {currentScreen === 'ocr-scanning' && (
              <div id="screen-ocr-scanning" data-screen="ocr-scanning" className="space-y-3">
                <div className="flex min-h-[220px] flex-col items-center justify-center rounded-xl border border-accent/35 bg-accent-soft/60 p-6 text-center text-xs">
                  <RefreshCw size={24} className="mb-3 animate-spin text-accent-ink" />
                  <p className="font-bold text-ink">正在识别…</p>
                  <p className="mt-1 text-ink-secondary">识别结果将在此显示，可编辑后翻译。</p>
                  <div className="mt-4 flex items-center gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      onPress={() => onCancelCapture?.()}
                      className="shrink-0 whitespace-nowrap rounded-lg border border-hairline-strong bg-surface px-3 py-1.5 text-xs font-semibold text-ink hover:bg-subtle"
                    >
                      取消
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {/* =========================================================================
            F02: OCR 空结果状态 (screen-ocr-empty)
           ========================================================================= */}
            {currentScreen === 'ocr-empty' && (
              <div id="screen-ocr-empty" data-screen="ocr-empty" className="space-y-3">
                <div className="flex min-h-[220px] flex-col items-center justify-center rounded-xl border border-dashed border-hairline-strong bg-surface/60 p-6 text-center text-xs">
                  <Camera size={24} className="mb-2 text-ink-secondary" />
                  <p className="font-bold text-ink">未识别到文字</p>
                  <p className="mt-1 text-ink-secondary">请重新截取包含清晰文字的区域。</p>
                  <Button
                    variant="ghost"
                    size="sm"
                    onPress={() => onOpenScreenshotMask()}
                    className="mt-4 shrink-0 whitespace-nowrap rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg shadow-xs hover:bg-accent-hover"
                  >
                    重新截图
                  </Button>
                </div>
              </div>
            )}

            {/* =========================================================================
            F02: OCR 识别失败状态 (screen-ocr-failed)
           ========================================================================= */}
            {currentScreen === 'ocr-failed' && (
              <div id="screen-ocr-failed" data-screen="ocr-failed" className="space-y-3">
                <div className="rounded-xl border border-red-300 bg-red-100 p-4 text-xs text-red-950 dark:border-red-800 dark:bg-red-950/60 dark:text-red-200">
                  <div className="flex items-center gap-2 font-bold text-red-950 dark:text-red-100">
                    <AlertCircle size={16} />
                    <span>识别失败</span>
                  </div>
                  <p className="mt-1.5 leading-relaxed text-red-900 dark:text-red-200">
                    {captureNotice || '请重新截取包含清晰文字的区域。'}
                  </p>
                  <div className="mt-3 flex items-center justify-end gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      onPress={() => onOpenSettings('preferences')}
                      className="shrink-0 whitespace-nowrap rounded-lg border border-danger/35 bg-surface px-2.5 py-1 text-xs font-semibold text-danger hover:bg-danger-soft"
                    >
                      打开设置
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onPress={() => {
                        if (onLocalOcrRerecognize) {
                          const packId = ocrTask?.languageId ?? pendingOcrLangId ?? ocrLangId;
                          const generation = ocrTask
                            ? {
                                taskId: ocrTask.taskId,
                                editRevision: ocrTask.editRevision,
                                seq: ++rerecognizeSeqRef.current,
                              }
                            : null;
                          void onLocalOcrRerecognize(visionLangsForPack(packId))
                            .then((result) => {
                              if (generation) {
                                const outcome = applyRerecognizeOutcome(result, generation);
                                if (outcome?.kind === 'success') {
                                  onScreenChange('ocr-in-situ');
                                } else if (outcome?.kind === 'empty') {
                                  onScreenChange('ocr-empty');
                                }
                                return;
                              }
                              const outcome = classifyOcrOutcome({
                                class: result.class,
                                text: result.text,
                                error: result.error,
                              });
                              if (outcome.kind === 'success') {
                                onScreenChange('ocr-in-situ');
                              } else if (outcome.kind === 'empty') {
                                showOcrNotice('未识别到文字', 'empty');
                                onScreenChange('ocr-empty');
                              } else {
                                showOcrNotice(
                                  outcome.error || result.error || '重新识别失败',
                                  'failed',
                                );
                              }
                            })
                            .catch((error: unknown) => {
                              if (generation && !isRerecognizeCurrent(generation)) return;
                              showOcrNotice(
                                error instanceof Error ? error.message : '重新识别失败',
                                'failed',
                              );
                            });
                          return;
                        }
                        onOpenScreenshotMask();
                      }}
                      className="rounded-lg bg-red-700 px-3 py-1 text-xs font-semibold text-white shadow-xs hover:bg-red-800 whitespace-nowrap shrink-0"
                    >
                      重新尝试识别
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {/* =========================================================================
            SCENARIO 4: screen-onboarding (UI-17 首次无服务配置引导态 - F4)
           ========================================================================= */}
            {currentScreen === 'onboarding' && (
              <div id="screen-onboarding" data-screen="onboarding" className="space-y-3">
                <div className="rounded-2xl border border-accent/35 bg-accent-soft/70 p-5 text-center">
                  <span className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-accent text-accent-fg shadow-md">
                    <Sparkles size={22} />
                  </span>
                  <h3 className="mt-3 text-sm font-bold text-ink">欢迎使用 LexHalo 桌面翻译</h3>
                  <p className="mt-1 text-xs text-ink-secondary">
                    尚未启用翻译服务。请在设置中添加并启用服务。
                  </p>

                  <div className="mt-4 flex flex-col gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      onPress={() => onOpenSettings('services')}
                      className="flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-fg shadow-xs hover:bg-accent-hover"
                    >
                      打开独立设置窗口配置服务 (⌘ ,)
                    </Button>
                    <p className="text-[11px] text-ink-secondary">
                      支持 OpenAI、DeepL 与本机 Ollama 服务。
                    </p>
                  </div>
                </div>
              </div>
            )}
          </AppScrollArea>
        </div>
      )}

      {/* =========================================================================
          OCR 编辑操作栏位于滚动区域外、状态栏上方；长文本、抽屉展开与版本冲突时保持可见。
         ========================================================================= */}
      {currentScreen === 'ocr-in-situ' && (
        <div
          id="ocr-in-situ-docked-footer"
          data-testid="ocr-in-situ-docked-footer"
          className="z-10 flex h-14 shrink-0 items-center justify-between border-t border-hairline bg-surface px-3.5 select-none"
        >
          <Button
            variant="ghost"
            size="sm"
            onPress={() => onScreenChange('translate')}
            className="shrink-0 whitespace-nowrap rounded-lg border border-hairline-strong bg-surface px-3 py-1.5 text-xs font-semibold text-ink hover:bg-subtle"
          >
            关闭
          </Button>
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onPress={handleSendOcrToTranslate}
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-accent px-3.5 py-1.5 text-sm font-semibold text-accent-fg shadow-xs hover:bg-accent-hover"
            >
              翻译
            </Button>
          </div>
        </div>
      )}

      <ConfirmDialog
        isOpen={isCloudOcrConfirmOpen}
        title="确认使用接口识别？"
        description="接口识别会将局部截图切片上传至指定的接口进行字符分析。该操作涉及网络通信与对应服务的数据处理契约。"
        extra={
          <div className="mt-2 space-y-2">
            <div className="flex items-start gap-3">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-amber-100 text-amber-700 dark:bg-amber-950/80 dark:text-amber-400">
                <Cloud size={18} />
              </span>
              <div className="min-w-0 flex-1 space-y-1 rounded-md border border-amber-200 bg-amber-50 p-2 text-[10px] text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/40 dark:text-amber-200">
                <p>
                  接收服务：
                  <strong>{confirmCloudName}</strong>
                </p>
                <p>
                  通信端点：
                  <span className="font-mono">{confirmCloudEndpoint}</span>
                </p>
                <p data-testid="ocr-cloud-confirm-summary">{confirmCloudSummary}</p>
              </div>
            </div>
            <div className="rounded-md bg-emerald-50 px-2 py-1 text-[10px] text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
              取消后不发送本次图片，保留当前识别结果。
            </div>
          </div>
        }
        cancelLabel="取消"
        confirmLabel="确认使用接口识别"
        confirmVariant="primary"
        onCancel={handleCancelCloudOcr}
        onConfirm={handleConfirmCloudOcr}
        aria-label="确认使用接口识别？"
        portalContainer={overlayRootEl}
      />

      <div
        ref={setOverlayRootEl}
        data-testid="window-overlay-host"
        className={WINDOW_OVERLAY_HOST_CLASS}
      />
    </div>
  );
}
