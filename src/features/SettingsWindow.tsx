import packageJson from '../../package.json';
import { ReadingPreferencesPanel } from './reading/ReadingPreferencesPanel';
import brandIconUrl from '../../src-tauri/icons/icon.svg';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import { Plus, Search, Sparkles, Star, Trash2, X } from 'lucide-react';
import {
  DEFAULT_SHORTCUTS,
  FACTORY_DEFAULT_APPEARANCE_PREFS,
  FACTORY_DEFAULT_HISTORY_PREFS,
  FACTORY_DEFAULT_OCR_PREFS,
  FACTORY_DEFAULT_TRANSLATE_PREFS,
} from '../content/staticCatalog';
import { isKeylessBuiltin } from '../content/catalog';
import { ContentSettings } from './ContentSettings';
import {
  EMPTY_SCENE,
  readExperts,
  readGlossaries,
  readScene,
  type Expert,
  type Glossary,
  type ScenePrefs,
} from '../content/types';
import type {
  AppearancePreference,
  HistoryItem,
  HistoryPreference,
  OcrConfig,
  OcrPreference,
  ProviderConfig,
  RetranslateRequest,
  ScreenId,
  SettingsLeaveGuard,
  ShortcutItem,
  TranslationPreference,
} from '../types/ui';
import { DEFAULT_EDITOR_FOCUS_SELECTOR, snapshotSurvivingFocusTarget } from '../session/leaveGuard';
import { UnsavedLeaveModal } from '../components/UnsavedLeaveModal';
import {
  AppScrollArea,
  AppToastRegion,
  Button,
  CompactSelect,
  CompactSwitch,
  ConfirmDialog,
  Input,
  Label,
  SectionCard,
  SectionHeader,
  SegmentedControl,
  SettingsShell,
  TextField,
  WINDOW_OVERLAY_HOST_CLASS,
  createToastQueue,
  transientStatusFor,
  type TransientStatus,
} from '../components/ui';
import { SETTINGS_NAV_GROUPS, resolveAtelierPageId } from './settings/navConfig';
import { ServiceQueuePanel } from './settings/ServiceQueuePanel';
import { OcrQueuePanel } from './settings/OcrQueuePanel';
import { ShortcutsPage, shortcutRowLabel } from './settings/ShortcutsPage';
import { NetworkProxyPanel } from './settings/NetworkProxyPanel';
import {
  AboutPanel,
  PermissionsPanel,
  type UpdateDownloadProgressInfo,
} from './settings/PermissionsAboutPanel';
import {
  MAX_ENABLED_PROVIDERS,
  canEnableProvider,
  partitionQueueByEnabled,
  pinProviderAsDefault,
  resolveEffectiveDefaultOcrId,
  syncDefaultProvider,
  toggleProviderInQueue,
} from './settings/queueUtils';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  UNBOUND_HOTKEY_LABEL,
  acceleratorToHotkey,
  formatCapturedHotkey,
  hotkeyToAccelerator,
  isUnboundHotkey,
  readShortcuts,
  shortcutIdentity,
} from '../desktop/hotkeys';
import {
  detectProductPlatform,
  getProductLocalOcr,
  harmonizeLocalOcrConfig,
  isDesktopProduct,
} from '../desktop/productShell';
import { api } from '../services/client';
import { HistoryDetailPage } from './HistoryDetailPage';
import { OcrServiceConfigPage } from './OcrServiceConfigPage';
import { ServiceConfigPage } from './ServiceConfigPage';
import { OcrPreferencesPanel } from './OcrPreferencesPanel';
import { DataManagementPage } from './data/DataManagementPage';
import { SubtitleWorkbench } from './subtitles/SubtitleWorkbench';
import { BrowserConnectionPanel } from './data/BrowserConnectionPanel';
import { ExternalApiPanel } from './data/ExternalApiPanel';
import { McpSettingsPanel } from './data/McpSettingsPanel';

const TARGET_LANG_ITEMS = [
  { id: 'zh-CN', label: '简体中文 (zh-CN)' },
  { id: 'en', label: 'English (en)' },
  { id: 'ja', label: '日本語 (ja)' },
];

const SECONDARY_LANG_ITEMS = [
  { id: 'en', label: 'English (en - 当源语言为中文时启用)' },
  { id: 'zh-CN', label: '简体中文 (zh-CN)' },
  { id: 'ja', label: '日本語 (ja)' },
];

const LANGUAGE_CONFIDENCE_ITEMS = [
  { id: '0.4', label: '40%（宽松）' },
  { id: '0.6', label: '60%（标准，默认）' },
  { id: '0.75', label: '75%（严格）' },
  { id: '0.85', label: '85%（高严格）' },
];

const HISTORY_RETENTION_ITEMS = [
  { id: '7', label: '7 天' },
  { id: '30', label: '30 天 (默认)' },
  { id: '90', label: '90 天' },
  { id: 'forever', label: '永久保留 (不自动清理)' },
];

type DesktopNetworkSettings = {
  proxyMode: 'direct' | 'system' | 'custom';
  proxyUrl: string;
  timeoutMs: number;
  probeUrl: string;
  proxyHost?: string;
  proxyPort?: number;
  proxyUsername?: string;
  proxyPassword?: string;
};

type DesktopSettingsPayload = {
  configRevision?: string;
  providers: ProviderConfig[];
  ocrConfigs: OcrConfig[];
  translatePrefs: TranslationPreference;
  ocrPrefs: OcrPreference;
  appearancePrefs: AppearancePreference;
  historyPrefs: HistoryPreference;
  shortcuts: Pick<ShortcutItem, 'id' | 'keys'>[];
  network: DesktopNetworkSettings;
  experts: Expert[];
  glossaries: Glossary[];
  scenePrefs: ScenePrefs;
};

type ShortcutSpecFields = {
  summon_spec?: string;
  translate_spec?: string;
  ocr_spec?: string;
  selection_spec?: string;
  clipboard_translate_spec?: string;
  file_ocr_spec?: string;
  clipboard_ocr_spec?: string;
  silent_screenshot_ocr_spec?: string;
  show_ocr_window_spec?: string;
};

type LoadedDesktopSettings = {
  configRevision?: string;
  config_revision?: string;
  providers?: ProviderConfig[];
  ocrConfigs?: OcrConfig[];
  ocr_configs?: OcrConfig[];
  translatePrefs?: TranslationPreference;
  translate_prefs?: TranslationPreference;
  ocrPrefs?: OcrPreference;
  ocr_prefs?: OcrPreference;
  appearancePrefs?: AppearancePreference;
  appearance_prefs?: AppearancePreference;
  historyPrefs?: HistoryPreference;
  history_prefs?: HistoryPreference;
  shortcuts?: Pick<ShortcutItem, 'id' | 'keys'>[];
  network?: {
    proxyMode?: DesktopNetworkSettings['proxyMode'];
    proxy_mode?: DesktopNetworkSettings['proxyMode'];
    proxyUrl?: string;
    proxy_url?: string;
    timeoutMs?: number;
    timeout_ms?: number;
    probeUrl?: string;
    probe_url?: string;
    proxyHost?: string;
    proxy_host?: string;
    proxyPort?: number;
    proxy_port?: number;
    proxyUsername?: string;
    proxy_username?: string;
    proxyPassword?: string;
    proxy_password?: string;
  };
  experts?: unknown;
  glossaries?: unknown;
  scene_prefs?: unknown;
  scenePrefs?: unknown;
};

function proxySchemeOf(raw: string): 'http' | 'socks5' {
  return raw.trim().toLowerCase().startsWith('socks5://') ? 'socks5' : 'http';
}

function splitProxyEndpoint(raw: string): { host: string; port: string } {
  const trimmed = raw.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const at = trimmed.lastIndexOf('@');
  const hostport = at >= 0 ? trimmed.slice(at + 1) : trimmed;
  const colon = hostport.lastIndexOf(':');
  if (colon <= 0) return { host: hostport, port: '' };
  return { host: hostport.slice(0, colon), port: hostport.slice(colon + 1) };
}

function persistErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  return '配置保存失败';
}

function loginItemErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return typeof error === 'string' && error.trim() ? error : '开机启动设置失败';
}

function persistableShortcuts(
  items: Pick<ShortcutItem, 'id' | 'keys'>[],
): Pick<ShortcutItem, 'id' | 'keys'>[] {
  return items.map((item) => ({ id: item.id, keys: hotkeyToAccelerator(item.keys) }));
}

function hydrateShortcutDisplay(items: ShortcutItem[]): ShortcutItem[] {
  return items.map((item) => ({
    ...item,
    keys: isUnboundHotkey(item.keys)
      ? UNBOUND_HOTKEY_LABEL
      : acceleratorToHotkey(hotkeyToAccelerator(item.keys)),
  }));
}

function shortcutSpecById(source: ShortcutSpecFields): Record<string, string | undefined> {
  return {
    'sc-summon': source.summon_spec,
    'sc-selection': source.selection_spec,
    'sc-screenshot-trans': source.translate_spec,
    'sc-clipboard-trans': source.clipboard_translate_spec,
    'sc-screenshot-ocr': source.ocr_spec,
    'sc-silent-ocr': source.silent_screenshot_ocr_spec,
    'sc-file-ocr': source.file_ocr_spec,
    'sc-clipboard-ocr': source.clipboard_ocr_spec,
    'sc-ocr-window': source.show_ocr_window_spec,
  };
}

function applyShortcutSpecs(
  items: ShortcutItem[],
  source: ShortcutSpecFields,
): ShortcutItem[] | null {
  const specById = shortcutSpecById(source);
  const hasLiveSpecs = Object.values(specById).some((spec) => spec !== undefined);
  if (!hasLiveSpecs) return null;
  return items.map((item) => {
    const spec = specById[item.id];
    if (spec === undefined) return item;
    return {
      ...item,
      keys: acceleratorToHotkey(spec),
      hasConflict: false,
    };
  });
}

export type UpdateStatusKind =
  | 'no_update'
  | 'update_available'
  | 'verification_failed'
  | 'cancelled'
  | 'download_interrupted'
  | 'update_failed';

export type UpdateCheckOutcome = {
  status: UpdateStatusKind;
  message: string;
  current_version: string;
  target_version?: string | null;
  release_url_available?: boolean;
};

type UpdateStatusSnapshot = {
  outcome?: UpdateCheckOutcome | null;
  checking: boolean;
  installing: boolean;
  autoCheckRequested?: boolean;
};

interface SettingsWindowProps {
  currentScreen: ScreenId;
  onScreenChange: (screen: ScreenId) => void;
  onClose: () => void;
  darkMode: boolean;
  themeMode?: 'system' | 'light' | 'dark';
  onThemeModeChange?: (mode: 'system' | 'light' | 'dark') => void;
  onToggleDarkMode: () => void;
  onSendHistoryToTranslate: (req: RetranslateRequest) => void;
  leaveGuardRef?: MutableRefObject<SettingsLeaveGuard | null>;
  onLeaveCancelled?: () => void;
  providers?: ProviderConfig[];
  onProvidersChange?: (providers: ProviderConfig[]) => void;
  experts?: Expert[];
  onExpertsChange?: (experts: Expert[]) => void;
  glossaries?: Glossary[];
  onGlossariesChange?: (glossaries: Glossary[]) => void;
  scenePrefs?: ScenePrefs;
  onScenePrefsChange?: (scene: ScenePrefs) => void;
  ocrConfigs?: OcrConfig[];
  onOcrConfigsChange?: (configs: OcrConfig[]) => void;
  translatePrefs?: TranslationPreference;
  onTranslatePrefsChange?: (prefs: TranslationPreference) => void;
  ocrPrefs?: OcrPreference;
  onOcrPrefsChange?: (prefs: OcrPreference) => void;
  appearancePrefs?: AppearancePreference;
  onAppearancePrefsChange?: (prefs: AppearancePreference) => void;
  historyPrefs?: HistoryPreference;
  onHistoryPrefsChange?: (prefs: HistoryPreference) => void;
  shortcuts?: ShortcutItem[];
  onShortcutsChange?: (shortcuts: ShortcutItem[]) => void;
  historyList?: HistoryItem[];
  onHistoryListChange?: (history: HistoryItem[]) => void | Promise<unknown>;
  nativeShell?: boolean;
  platform?: 'macos' | 'windows' | 'linux' | 'other';
  appVersion?: string;
  onCheckUpdate?: () => Promise<UpdateCheckOutcome> | UpdateCheckOutcome;
  onCancelUpdate?: () => Promise<void> | void;
  onOpenReleasePage?: () => Promise<void> | void;
}

export function SettingsWindow({
  currentScreen,
  onScreenChange,
  onClose,
  darkMode,
  themeMode = 'system',
  onThemeModeChange,
  onToggleDarkMode,
  onSendHistoryToTranslate,
  leaveGuardRef,
  onLeaveCancelled,
  providers: controlledProviders,
  onProvidersChange,
  experts: controlledExperts,
  onExpertsChange,
  glossaries: controlledGlossaries,
  onGlossariesChange,
  scenePrefs: controlledScenePrefs,
  onScenePrefsChange,
  ocrConfigs: controlledOcrConfigs,
  onOcrConfigsChange,
  translatePrefs: controlledTranslatePrefs,
  onTranslatePrefsChange,
  ocrPrefs: controlledOcrPrefs,
  onOcrPrefsChange,
  appearancePrefs: controlledAppearancePrefs,
  onAppearancePrefsChange,
  historyPrefs: controlledHistoryPrefs,
  onHistoryPrefsChange,
  shortcuts: controlledShortcuts,
  onShortcutsChange,
  historyList: controlledHistoryList,
  onHistoryListChange,
  nativeShell = false,
  platform,
  appVersion: controlledAppVersion,
  onCheckUpdate,
  onCancelUpdate,
  onOpenReleasePage,
}: SettingsWindowProps) {
  const runtimePlatform = platform ?? detectProductPlatform();
  const isWindows = runtimePlatform === 'windows';

  const [liveVersion, setLiveVersion] = useState<string>(packageJson.version);
  const [updateChecking, setUpdateChecking] = useState<boolean>(false);
  const [updateCancelling, setUpdateCancelling] = useState(false);
  const [updateInstalling, setUpdateInstalling] = useState<boolean>(false);
  const [downloadProgress, setDownloadProgress] = useState<UpdateDownloadProgressInfo | null>(null);
  const [updateFeedback, setUpdateFeedback] = useState<string>('');
  const [canOpenRelease, setCanOpenRelease] = useState<boolean>(false);
  const [availableUpdateVersion, setAvailableUpdateVersion] = useState<string | null>(null);
  const [openingRelease, setOpeningRelease] = useState<boolean>(false);
  const [releaseFeedback, setReleaseFeedback] = useState<string>('');
  const updateGenerationRef = useRef(0);
  const availableUpdateVersionRef = useRef<string | null>(null);
  const onCheckUpdateRef = useRef(onCheckUpdate);
  const applyUpdateOutcomeRef = useRef<(outcome: UpdateCheckOutcome) => void>(() => {});
  const handleCheckUpdateRef = useRef<() => Promise<void>>(async () => {});
  const openReleaseBusyRef = useRef(false);
  const openRequestIdRef = useRef(0);
  const checkBusyRef = useRef(false);
  const installBusyRef = useRef(false);
  const cancelBusyRef = useRef(false);
  const displayVersion = controlledAppVersion ?? liveVersion;

  const applyUpdateOutcome = (outcome: UpdateCheckOutcome) => {
    setUpdateFeedback(outcome.message);
    if (outcome.current_version) {
      setLiveVersion(outcome.current_version);
    }
    if (outcome.status === 'update_available' && outcome.release_url_available) {
      const version = outcome.target_version?.trim() || 'new';
      setCanOpenRelease(true);
      setAvailableUpdateVersion(version);
      availableUpdateVersionRef.current = version;
    } else {
      setCanOpenRelease(false);
      setAvailableUpdateVersion(null);
      availableUpdateVersionRef.current = null;
    }
  };

  useEffect(
    () => () => {
      updateGenerationRef.current += 1;
      openRequestIdRef.current += 1;
      openReleaseBusyRef.current = false;
      checkBusyRef.current = false;
      installBusyRef.current = false;
      cancelBusyRef.current = false;
    },
    [],
  );

  useEffect(() => {
    if (controlledAppVersion) return;
    let active = true;
    void (async () => {
      try {
        const info = await api.getAppInfo();
        if (active && info && typeof info.version === 'string' && info.version.trim()) {
          setLiveVersion(info.version.trim());
        }
      } catch {
        // 没有应用信息时保留构建版本。
      }
    })();
    return () => {
      active = false;
    };
  }, [controlledAppVersion]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let unlistenProgress: (() => void) | undefined;
    let unlistenStatus: (() => void) | undefined;
    let cancelled = false;
    void (async () => {
      try {
        const stop = await listen<{ tab?: string; autoCheck?: boolean }>(
          'open-settings-tab',
          (event) => {
            if (event.payload?.tab === 'about') {
              onScreenChange('settings-about');
              if (event.payload?.autoCheck && isDesktopProduct() && !onCheckUpdateRef.current) {
                void invoke<UpdateStatusSnapshot>('get_app_update_status')
                  .then((snapshot) => {
                    if (cancelled) return;
                    if (snapshot.outcome) {
                      applyUpdateOutcomeRef.current(snapshot.outcome);
                    }
                    const hasAvailable =
                      snapshot.outcome?.status === 'update_available' &&
                      Boolean(snapshot.outcome.release_url_available);
                    if (
                      !hasAvailable &&
                      !availableUpdateVersionRef.current &&
                      !snapshot.checking &&
                      !snapshot.installing
                    ) {
                      void handleCheckUpdateRef.current();
                    }
                  })
                  .catch(() => {
                    if (!cancelled && !availableUpdateVersionRef.current) {
                      void handleCheckUpdateRef.current();
                    }
                  });
              }
            }
          },
        );
        if (cancelled) stop();
        else unlisten = stop;
      } catch {
        // ignore in non-tauri environments
      }
      try {
        const stopProgress = await listen<UpdateDownloadProgressInfo>(
          'update-download-progress',
          (event) => {
            if (!cancelled && event.payload) {
              setDownloadProgress(event.payload);
            }
          },
        );
        if (cancelled) stopProgress();
        else unlistenProgress = stopProgress;
      } catch {
        // ignore in non-tauri environments
      }
      try {
        const stopStatus = await listen<UpdateCheckOutcome>('app-update-status', (event) => {
          if (!cancelled && event.payload) {
            applyUpdateOutcomeRef.current(event.payload);
          }
        });
        if (cancelled) stopStatus();
        else unlistenStatus = stopStatus;
      } catch {
        // ignore in non-tauri environments
      }
      if (!cancelled && isDesktopProduct() && !onCheckUpdateRef.current) {
        try {
          const snapshot = await invoke<UpdateStatusSnapshot>('get_app_update_status');
          if (cancelled) return;
          if (snapshot.outcome) {
            applyUpdateOutcomeRef.current(snapshot.outcome);
          }
          const hasAvailable =
            snapshot.outcome?.status === 'update_available' &&
            Boolean(snapshot.outcome.release_url_available);
          if (
            snapshot.autoCheckRequested &&
            !hasAvailable &&
            !snapshot.checking &&
            !snapshot.installing
          ) {
            void handleCheckUpdateRef.current();
          }
        } catch {
          // ignore in non-tauri environments or older backends
        }
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
      unlistenProgress?.();
      unlistenStatus?.();
    };
  }, [onScreenChange]);

  const handleCheckUpdate = async () => {
    if (
      checkBusyRef.current ||
      installBusyRef.current ||
      updateChecking ||
      updateInstalling ||
      updateCancelling ||
      cancelBusyRef.current
    ) {
      return;
    }
    checkBusyRef.current = true;
    const generation = ++updateGenerationRef.current;
    setUpdateChecking(true);
    setDownloadProgress(null);
    setUpdateFeedback('');
    setCanOpenRelease(false);
    setReleaseFeedback('');
    try {
      if (onCheckUpdate) {
        const outcome = await onCheckUpdate();
        if (generation === updateGenerationRef.current) {
          applyUpdateOutcome(outcome);
        }
      } else {
        const outcome = await invoke<UpdateCheckOutcome>('check_app_update');
        if (generation === updateGenerationRef.current) {
          applyUpdateOutcome(outcome);
        }
      }
    } catch (error) {
      if (generation === updateGenerationRef.current) {
        const msg =
          typeof error === 'string' ? error : error instanceof Error ? error.message : '更新失败';
        setUpdateFeedback(msg);
        setCanOpenRelease(false);
        setAvailableUpdateVersion(null);
        availableUpdateVersionRef.current = null;
      }
    } finally {
      if (generation === updateGenerationRef.current) {
        checkBusyRef.current = false;
        setUpdateChecking(false);
      }
    }
  };

  useEffect(() => {
    onCheckUpdateRef.current = onCheckUpdate;
    applyUpdateOutcomeRef.current = applyUpdateOutcome;
    handleCheckUpdateRef.current = handleCheckUpdate;
  });

  const handleCancelUpdate = async () => {
    if (cancelBusyRef.current || (!updateChecking && !updateInstalling) || updateCancelling) {
      return;
    }
    const wasInstalling = updateInstalling;
    cancelBusyRef.current = true;
    checkBusyRef.current = false;
    installBusyRef.current = false;
    const generation = ++updateGenerationRef.current;
    setUpdateChecking(false);
    setUpdateInstalling(false);
    setDownloadProgress(null);
    setUpdateCancelling(true);
    if (!wasInstalling) {
      setCanOpenRelease(false);
      setAvailableUpdateVersion(null);
      availableUpdateVersionRef.current = null;
    }
    setReleaseFeedback('');
    setUpdateFeedback(wasInstalling ? '已取消更新下载' : '已取消检查');
    try {
      if (onCancelUpdate) {
        await onCancelUpdate();
      } else {
        await invoke('cancel_app_update');
      }
    } catch (error) {
      if (generation === updateGenerationRef.current) {
        const reason =
          typeof error === 'string' ? error : error instanceof Error ? error.message : '';
        setUpdateFeedback(reason ? `取消失败：${reason}` : '取消失败，请重试');
      }
    } finally {
      if (generation === updateGenerationRef.current) {
        cancelBusyRef.current = false;
        setUpdateCancelling(false);
      }
    }
  };

  const handleDownloadAndInstall = async () => {
    if (
      installBusyRef.current ||
      updateInstalling ||
      updateChecking ||
      updateCancelling ||
      !canOpenRelease
    ) {
      return;
    }
    installBusyRef.current = true;
    const generation = ++updateGenerationRef.current;
    setUpdateInstalling(true);
    setDownloadProgress({ stage: 'downloading', downloaded: 0, total: null, percent: 0 });
    setReleaseFeedback('');
    try {
      const outcome = await invoke<UpdateCheckOutcome>('download_and_install_app_update');
      if (generation === updateGenerationRef.current) {
        setUpdateFeedback(outcome.message);
      }
    } catch (error) {
      if (generation === updateGenerationRef.current) {
        const msg =
          typeof error === 'string'
            ? error
            : error instanceof Error
              ? error.message
              : typeof error === 'object' && error !== null && 'message' in error
                ? String((error as { message: unknown }).message)
                : '自动下载安装失败，请前往发布页手动下载';
        setUpdateFeedback(msg);
      }
    } finally {
      if (generation === updateGenerationRef.current) {
        installBusyRef.current = false;
        setUpdateInstalling(false);
        setDownloadProgress(null);
      }
    }
  };

  const handleOpenReleasePage = async () => {
    if (
      openReleaseBusyRef.current ||
      openingRelease ||
      !canOpenRelease ||
      updateChecking ||
      updateCancelling
    ) {
      return;
    }
    openReleaseBusyRef.current = true;
    setOpeningRelease(true);
    setReleaseFeedback('');
    const generation = updateGenerationRef.current;
    const requestId = ++openRequestIdRef.current;

    try {
      if (onOpenReleasePage) {
        await onOpenReleasePage();
      } else {
        await invoke('open_app_update_release');
      }
      if (generation === updateGenerationRef.current && requestId === openRequestIdRef.current) {
        setReleaseFeedback('已在浏览器打开下载页');
      }
    } catch (error) {
      if (generation === updateGenerationRef.current && requestId === openRequestIdRef.current) {
        const msg =
          typeof error === 'string'
            ? error
            : error instanceof Error
              ? error.message
              : '打开下载页失败';
        setReleaseFeedback(msg);
      }
    } finally {
      if (requestId === openRequestIdRef.current) {
        openReleaseBusyRef.current = false;
        setOpeningRelease(false);
      }
    }
  };

  const [loginItemSupported, setLoginItemSupported] = useState<boolean>(() => {
    if (isDesktopProduct() || nativeShell) {
      return false;
    }
    return true;
  });
  const [loginItemMessage, setLoginItemMessage] = useState<string>('');
  const hydratingSettingsRef = useRef(false);
  const persistSettingsRef = useRef<
    (overrides?: Partial<DesktopSettingsPayload>) => Promise<boolean>
  >(async () => true);
  const persistIfProduct = (overrides?: Partial<DesktopSettingsPayload>) => {
    if (!isDesktopProduct() || hydratingSettingsRef.current) return Promise.resolve(true);
    return persistSettingsRef.current(overrides);
  };
  // 当前设置 Tab 计算 (支持直接定位与 URL 映射)
  const activeTab = currentScreen.startsWith('settings-')
    ? currentScreen.replace('settings-', '')
    : 'services';

  // 服务实例状态管理 (UI-06/07, F9, D03-F12)
  const isControlledProviders =
    controlledProviders !== undefined && onProvidersChange !== undefined;
  const [internalProviders, setInternalProviders] = useState<ProviderConfig[]>(
    () => controlledProviders ?? [],
  );
  const providers = isControlledProviders ? controlledProviders : internalProviders;
  const setProviders = (
    updater: ProviderConfig[] | ((prev: ProviderConfig[]) => ProviderConfig[]),
  ) => {
    if (typeof updater === 'function') {
      const next = updater(providers);
      if (onProvidersChange) onProvidersChange(next);
      else setInternalProviders(next);
    } else {
      if (onProvidersChange) onProvidersChange(updater);
      else setInternalProviders(updater);
    }
  };

  const providerOrderSourceRef = useRef(providers);
  useLayoutEffect(() => {
    providerOrderSourceRef.current = providers;
  }, [providers]);
  const providerOrderBusyRef = useRef(false);
  const providerOrderGenerationRef = useRef(0);
  const [isOrderingProviders, setIsOrderingProviders] = useState(false);
  useEffect(
    () => () => {
      providerOrderGenerationRef.current += 1;
    },
    [],
  );

  const [editingProvider, setEditingProvider] = useState<ProviderConfig | null>(() => {
    if (typeof window === 'undefined') return null;
    const p = new URLSearchParams(window.location.search).get('subview');
    if (p === 'service-config' || p === 'unsaved-leave') {
      return providers[0] || null;
    }
    return null;
  });
  const [deletingProviderId, setDeletingProviderId] = useState<string | null>(null);
  const [deletingOcrId, setDeletingOcrId] = useState<string | null>(null);
  const deletingOcrBusyRef = useRef(false);
  const [isDeletingOcr, setIsDeletingOcr] = useState(false);

  // D03-F18: 右侧独立编辑页视图状态
  const [serviceViewMode, setServiceViewMode] = useState<
    'list' | 'edit-provider' | 'edit-ocr' | 'add-service' | 'add-ocr'
  >(() => {
    if (typeof window === 'undefined') return 'list';
    const p = new URLSearchParams(window.location.search).get('subview');
    if (p === 'service-config' || p === 'unsaved-leave') return 'edit-provider';
    if (p === 'ocr-config') return 'edit-ocr';
    return 'list';
  });
  const [historyViewMode, setHistoryViewMode] = useState<'list' | 'detail'>(() => {
    if (typeof window === 'undefined') return 'list';
    const p = new URLSearchParams(window.location.search).get('subview');
    if (p === 'history-detail') return 'detail';
    return 'list';
  });

  // 未保存离开拦截状态 (D03-F18 Section 2.3)
  const [, setIsRightEditorDirty] = useState(() => {
    if (typeof window === 'undefined') return false;
    const p = new URLSearchParams(window.location.search).get('subview');
    return p === 'unsaved-leave';
  });
  const isRightEditorDirtyRef = useRef(
    typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('subview') === 'unsaved-leave',
  );
  const [isRightEditorValid, setIsRightEditorValid] = useState(true);
  const pendingDeepLinkUnsaved = useRef(
    typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('subview') === 'unsaved-leave',
  );
  const [showUnsavedLeaveModal, setShowUnsavedLeaveModal] = useState(false);
  const [overlayRootEl, setOverlayRootEl] = useState<HTMLDivElement | null>(null);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<(() => void) | null>(null);
  const leaveOpenRef = useRef(false);
  const saveHandlerRef = useRef<(() => boolean | Promise<boolean>) | null>(null);
  const childOverlayDismissRef = useRef<(() => void) | null>(null);
  const leaveRestoreTargetRef = useRef<HTMLElement | null>(null);
  const saveGenerationRef = useRef(0);
  const contentSaveBusyRef = useRef(false);
  const serviceDraftRevisionRef = useRef<number | string>(0);
  const ocrDraftRevisionRef = useRef<number | string>(0);
  const historyDraftRevisionRef = useRef(0);
  const loginItemGenerationRef = useRef(0);
  const leaveTxnRef = useRef(0);

  useEffect(
    () => () => {
      loginItemGenerationRef.current += 1;
    },
    [],
  );

  const isSaveCurrent = (
    token: number,
    started: number | string,
    kind: 'service' | 'ocr' | 'history',
  ): boolean => {
    if (saveGenerationRef.current !== token) return false;
    if (kind === 'service' && serviceDraftRevisionRef.current !== started) return false;
    if (kind === 'ocr' && ocrDraftRevisionRef.current !== started) return false;
    if (kind === 'history' && historyDraftRevisionRef.current !== started) return false;
    return true;
  };

  const retireSaveGeneration = () => {
    saveGenerationRef.current += 1;
  };

  const handleDirtyChange = useCallback((dirty: boolean) => {
    isRightEditorDirtyRef.current = dirty;
    setIsRightEditorDirty(dirty);
  }, []);

  useEffect(() => {
    if (!overlayRootEl || !pendingDeepLinkUnsaved.current) return;
    pendingDeepLinkUnsaved.current = false;
    leaveTxnRef.current += 1;
    leaveOpenRef.current = true;
    setShowUnsavedLeaveModal(true);
  }, [overlayRootEl]);

  const resetDirtyState = useCallback(() => {
    isRightEditorDirtyRef.current = false;
    setIsRightEditorDirty(false);
  }, []);

  const navigateWithLeaveCheck = useCallback(
    (targetAction: () => void) => {
      if (providerOrderBusyRef.current || contentSaveBusyRef.current) return;
      leaveRestoreTargetRef.current = snapshotSurvivingFocusTarget();
      childOverlayDismissRef.current?.();
      if (isRightEditorDirtyRef.current) {
        if (leaveOpenRef.current) {
          return;
        }
        leaveTxnRef.current += 1;
        leaveOpenRef.current = true;
        setPendingLeaveAction(() => targetAction);
        setShowUnsavedLeaveModal(true);
      } else {
        targetAction();
      }
    },
    [setPendingLeaveAction, setShowUnsavedLeaveModal],
  );

  useEffect(() => {
    if (!leaveGuardRef) return;
    leaveGuardRef.current = {
      isBusy: () => providerOrderBusyRef.current || contentSaveBusyRef.current,
      isDirty: () => isRightEditorDirtyRef.current,
      isLeaveOpen: () => leaveOpenRef.current,
      requestLeave: (action) => navigateWithLeaveCheck(action),
    };
    return () => {
      leaveGuardRef.current = null;
    };
  }, [leaveGuardRef, navigateWithLeaveCheck]);

  // OCR 服务管理与偏好 (D03-F14)
  const isControlledOcrConfigs =
    controlledOcrConfigs !== undefined && onOcrConfigsChange !== undefined;
  const [internalOcrConfigs, setInternalOcrConfigs] = useState<OcrConfig[]>(
    () => controlledOcrConfigs ?? [getProductLocalOcr(runtimePlatform)],
  );
  const ocrConfigs = isControlledOcrConfigs ? controlledOcrConfigs : internalOcrConfigs;
  const setOcrConfigs = (updater: OcrConfig[] | ((prev: OcrConfig[]) => OcrConfig[])) => {
    if (typeof updater === 'function') {
      const next = updater(ocrConfigs);
      if (onOcrConfigsChange) onOcrConfigsChange(next);
      else setInternalOcrConfigs(next);
    } else {
      if (onOcrConfigsChange) onOcrConfigsChange(updater);
      else setInternalOcrConfigs(updater);
    }
  };
  const [editingOcrConfig, setEditingOcrConfig] = useState<OcrConfig | null>(() => {
    if (typeof window === 'undefined') return null;
    const p = new URLSearchParams(window.location.search).get('subview');
    if (p === 'ocr-config') {
      return ocrConfigs.find((c) => c.type !== 'local-native') || ocrConfigs[1] || null;
    }
    return null;
  });
  const [serviceCategory, setServiceCategory] = useState<'translate' | 'ocr'>('translate');
  const [preferencePane, setPreferencePane] = useState<
    'translate' | 'reading' | 'ocr' | 'appearance'
  >(
    activeTab === 'appearance'
      ? 'appearance'
      : activeTab === 'ocr-preferences'
        ? 'ocr'
        : 'translate',
  );
  const [prevActiveTab, setPrevActiveTab] = useState(activeTab);
  if (prevActiveTab !== activeTab) {
    setPrevActiveTab(activeTab);
    if (activeTab === 'appearance') setPreferencePane('appearance');
    else if (activeTab === 'ocr-preferences') setPreferencePane('ocr');
    else if (activeTab === 'preferences') setPreferencePane('translate');
  }

  // 偏好设置状态 (D03-F15: 支持受控提升与关闭设置后状态保持)
  const isControlledTranslatePrefs =
    controlledTranslatePrefs !== undefined && onTranslatePrefsChange !== undefined;
  const [internalTranslatePrefs, setInternalTranslatePrefs] = useState<TranslationPreference>(
    () => {
      const base = controlledTranslatePrefs ?? FACTORY_DEFAULT_TRANSLATE_PREFS;
      return {
        ...base,
        inputAutoTranslate: Boolean(base.inputAutoTranslate),
        clipboardListen: Boolean(base.clipboardListen),
      };
    },
  );
  const translatePrefs = isControlledTranslatePrefs
    ? controlledTranslatePrefs
    : internalTranslatePrefs;
  const setTranslatePrefs = (
    updater: TranslationPreference | ((prev: TranslationPreference) => TranslationPreference),
  ) => {
    const next = typeof updater === 'function' ? updater(translatePrefs) : updater;
    if (onTranslatePrefsChange) onTranslatePrefsChange(next);
    else setInternalTranslatePrefs(next);
    void persistIfProduct({ translatePrefs: next });
  };

  const [internalExperts, setInternalExperts] = useState<Expert[]>([]);
  const [internalGlossaries, setInternalGlossaries] = useState<Glossary[]>([]);
  const [internalScenePrefs, setInternalScenePrefs] = useState<ScenePrefs>(EMPTY_SCENE);
  const experts = controlledExperts ?? internalExperts;
  const glossaries = controlledGlossaries ?? internalGlossaries;
  const scenePrefs = controlledScenePrefs ?? internalScenePrefs;
  const setExpertsState = (next: Expert[]) => {
    if (onExpertsChange) onExpertsChange(next);
    else setInternalExperts(next);
  };
  const setGlossariesState = (next: Glossary[]) => {
    if (onGlossariesChange) onGlossariesChange(next);
    else setInternalGlossaries(next);
  };
  const setSceneState = (next: ScenePrefs) => {
    if (onScenePrefsChange) onScenePrefsChange(next);
    else setInternalScenePrefs(next);
  };
  const commitContent = async (
    next: Partial<{ experts: Expert[]; glossaries: Glossary[]; scenePrefs: ScenePrefs }>,
  ): Promise<boolean> => {
    const expertsNext = next.experts ?? experts;
    const glossariesNext = next.glossaries ?? glossaries;
    const sceneNext = next.scenePrefs ?? scenePrefs;
    const ok = await persistIfProduct({
      experts: expertsNext,
      glossaries: glossariesNext,
      scenePrefs: sceneNext,
    });
    if (!ok) return false;
    if (next.experts) setExpertsState(next.experts);
    if (next.glossaries) setGlossariesState(next.glossaries);
    if (next.scenePrefs) setSceneState(next.scenePrefs);
    return true;
  };

  const isControlledOcrPrefs = controlledOcrPrefs !== undefined && onOcrPrefsChange !== undefined;
  const [internalOcrPrefs, setInternalOcrPrefs] = useState<OcrPreference>(
    () => controlledOcrPrefs ?? FACTORY_DEFAULT_OCR_PREFS,
  );
  const ocrPrefs = isControlledOcrPrefs ? controlledOcrPrefs : internalOcrPrefs;
  const setOcrPrefs = (updater: OcrPreference | ((prev: OcrPreference) => OcrPreference)) => {
    const next = typeof updater === 'function' ? updater(ocrPrefs) : updater;
    if (onOcrPrefsChange) onOcrPrefsChange(next);
    else setInternalOcrPrefs(next);
    void persistIfProduct({ ocrPrefs: next });
  };

  const [showCloudOcrConfirm, setShowCloudOcrConfirm] = useState(false);

  const isControlledAppearancePrefs =
    controlledAppearancePrefs !== undefined && onAppearancePrefsChange !== undefined;
  const [internalAppearancePrefs, setInternalAppearancePrefs] = useState<AppearancePreference>(
    () => controlledAppearancePrefs ?? FACTORY_DEFAULT_APPEARANCE_PREFS,
  );
  const appearancePrefs = isControlledAppearancePrefs
    ? controlledAppearancePrefs
    : internalAppearancePrefs;
  const setAppearancePrefs = (
    updater: AppearancePreference | ((prev: AppearancePreference) => AppearancePreference),
  ) => {
    const previous = appearancePrefs;
    const next = typeof updater === 'function' ? updater(appearancePrefs) : updater;
    if (onAppearancePrefsChange) onAppearancePrefsChange(next);
    else setInternalAppearancePrefs(next);
    if (!isDesktopProduct()) return;
    if (next.autoLaunch === previous.autoLaunch) {
      void persistIfProduct({ appearancePrefs: next });
      return;
    }
    const token = ++loginItemGenerationRef.current;
    const applyAppearance = (value: AppearancePreference) => {
      if (token !== loginItemGenerationRef.current) return;
      if (onAppearancePrefsChange) onAppearancePrefsChange(value);
      else setInternalAppearancePrefs(value);
    };
    if (!loginItemSupported) {
      showToast(loginItemMessage || '当前平台暂不支持开机启动', 'warning');
      applyAppearance({ ...next, autoLaunch: false });
      return;
    }
    void (async () => {
      try {
        const status = (await api.setLoginItem(next.autoLaunch)) as {
          enabled?: boolean;
          message?: string;
        };
        if (token !== loginItemGenerationRef.current) return;
        const enabled = typeof status.enabled === 'boolean' ? status.enabled : next.autoLaunch;
        const committed = { ...next, autoLaunch: enabled };
        applyAppearance(committed);
        const ok = await persistIfProduct({ appearancePrefs: committed });
        if (token !== loginItemGenerationRef.current) return;
        if (!ok) {
          try {
            const rolled = (await api.setLoginItem(previous.autoLaunch)) as {
              enabled?: boolean;
            };
            if (token !== loginItemGenerationRef.current) return;
            applyAppearance({
              ...committed,
              autoLaunch:
                typeof rolled.enabled === 'boolean' ? rolled.enabled : previous.autoLaunch,
            });
            showToast('开机启动已设置，但配置保存失败');
            return;
          } catch (error) {
            let nativeEnabled = enabled;
            let confirmed = false;
            try {
              const queried = (await api.queryLoginItem()) as { enabled?: boolean };
              if (typeof queried.enabled === 'boolean') {
                nativeEnabled = queried.enabled;
                confirmed = true;
              }
            } catch {
              nativeEnabled = enabled;
            }
            if (token !== loginItemGenerationRef.current) return;
            applyAppearance({ ...committed, autoLaunch: nativeEnabled });
            const message = `开机启动已设置，但配置保存失败，原生状态未回滚成功；${loginItemErrorMessage(error)}`;
            showToast(confirmed ? message : `${message}；无法确认当前登录项状态，请重试`);
            return;
          }
        }
        if (status.message) showToast(status.message);
      } catch (error) {
        if (token !== loginItemGenerationRef.current) return;
        let nativeEnabled = previous.autoLaunch;
        let confirmed = false;
        try {
          const queried = (await api.queryLoginItem()) as { enabled?: boolean };
          if (typeof queried.enabled === 'boolean') {
            nativeEnabled = queried.enabled;
            confirmed = true;
          }
        } catch {
          // Preserve the last known value and explicitly report the unconfirmed state.
        }
        if (token !== loginItemGenerationRef.current) return;
        applyAppearance({ ...next, autoLaunch: nativeEnabled });
        const message = loginItemErrorMessage(error);
        showToast(confirmed ? message : `${message}；无法确认当前登录项状态，请重试`);
      }
    })();
  };

  const isControlledHistoryPrefs =
    controlledHistoryPrefs !== undefined && onHistoryPrefsChange !== undefined;
  const [internalHistoryPrefs, setInternalHistoryPrefs] = useState<HistoryPreference>(
    () => controlledHistoryPrefs ?? FACTORY_DEFAULT_HISTORY_PREFS,
  );
  const historyPrefs = isControlledHistoryPrefs ? controlledHistoryPrefs : internalHistoryPrefs;
  const setHistoryPrefs = (
    updater: HistoryPreference | ((prev: HistoryPreference) => HistoryPreference),
  ) => {
    const next = typeof updater === 'function' ? updater(historyPrefs) : updater;
    if (onHistoryPrefsChange) onHistoryPrefsChange(next);
    else setInternalHistoryPrefs(next);
    void persistIfProduct({ historyPrefs: next });
  };

  const isControlledShortcuts =
    controlledShortcuts !== undefined && onShortcutsChange !== undefined;
  const [internalShortcuts, setInternalShortcuts] = useState<ShortcutItem[]>(() =>
    readShortcuts(controlledShortcuts ?? DEFAULT_SHORTCUTS),
  );
  const shortcuts = isControlledShortcuts ? readShortcuts(controlledShortcuts) : internalShortcuts;
  const shortcutsRef = useRef(shortcuts);
  const onShortcutsChangeRef = useRef(onShortcutsChange);
  useLayoutEffect(() => {
    shortcutsRef.current = shortcuts;
    onShortcutsChangeRef.current = onShortcutsChange;
  });
  const setShortcuts = useCallback(
    (updater: ShortcutItem[] | ((prev: ShortcutItem[]) => ShortcutItem[])) => {
      const next = readShortcuts(
        typeof updater === 'function' ? updater(shortcutsRef.current) : updater,
      );
      shortcutsRef.current = next;
      if (onShortcutsChangeRef.current) onShortcutsChangeRef.current(next);
      else setInternalShortcuts(next);
    },
    [],
  );

  const [recordingId, setRecordingIdState] = useState<string | null>(null);
  const recordingIdRef = useRef<string | null>(null);
  const setRecordingId = useCallback((id: string | null) => {
    recordingIdRef.current = id;
    setRecordingIdState(id);
  }, []);
  const shortcutUpdatingRef = useRef(false);
  const shortcutStartingRef = useRef(false);
  const [shortcutUpdating, setShortcutUpdating] = useState(false);
  const [shortcutStarting, setShortcutStarting] = useState(false);

  // 网络诊断状态 (UI-13, F12)
  const [proxyMode, setProxyMode] = useState<'direct' | 'system' | 'custom'>('system');
  const [proxyUrl, setProxyUrl] = useState('127.0.0.1:7890');
  const [timeoutMs, setTimeoutMs] = useState(5000);
  const [probeUrl, setProbeUrl] = useState('');
  const [proxyHost, setProxyHost] = useState('127.0.0.1');
  const [proxyPort, setProxyPort] = useState('');
  const [proxyUsername, setProxyUsername] = useState('');
  const [proxyPassword, setProxyPassword] = useState('');
  const [proxyDraftEnabled, setProxyDraftEnabled] = useState(false);
  const [proxyScheme, setProxyScheme] = useState<'http' | 'socks5'>('http');
  const [proxyDraftScheme, setProxyDraftScheme] = useState<'http' | 'socks5'>('http');
  const [proxyDraftHost, setProxyDraftHost] = useState('127.0.0.1');
  const [proxyDraftPort, setProxyDraftPort] = useState('');
  const [proxyDraftUsername, setProxyDraftUsername] = useState('');
  const [proxyDraftPassword, setProxyDraftPassword] = useState('');
  const [proxyFormError, setProxyFormError] = useState<string | null>(null);

  const settingsToasts = useMemo(() => createToastQueue(), []);
  const settingsToastIdRef = useRef<string | null>(null);
  const recordingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => settingsToasts.destroy(), [settingsToasts]);

  const showToast = useCallback(
    (msg: string, status?: TransientStatus) => {
      const variant = status ?? transientStatusFor(msg, 'success');
      const content = { title: msg, variant };
      const options = { timeout: 2500 };
      if (
        settingsToastIdRef.current &&
        settingsToasts.update(settingsToastIdRef.current, content, options)
      ) {
        return;
      }
      settingsToastIdRef.current = settingsToasts.add(content, options);
    },
    [settingsToasts],
  );

  const settingsSnapshotRef = useRef<DesktopSettingsPayload>({
    providers,
    ocrConfigs,
    translatePrefs,
    ocrPrefs,
    appearancePrefs,
    historyPrefs,
    shortcuts,
    network: {
      proxyMode,
      proxyUrl,
      timeoutMs,
      probeUrl,
      proxyHost,
      proxyPort: Number(proxyPort) || 0,
      proxyUsername,
      proxyPassword,
    },
    experts,
    glossaries,
    scenePrefs,
  });
  useEffect(() => {
    settingsSnapshotRef.current = {
      providers,
      ocrConfigs,
      translatePrefs,
      ocrPrefs,
      appearancePrefs,
      historyPrefs,
      shortcuts,
      network: {
        proxyMode,
        proxyUrl,
        timeoutMs,
        probeUrl,
        proxyHost,
        proxyPort: Number(proxyPort) || 0,
        proxyUsername,
        proxyPassword,
      },
      experts,
      glossaries,
      scenePrefs,
    };
  }, [
    providers,
    ocrConfigs,
    translatePrefs,
    ocrPrefs,
    appearancePrefs,
    historyPrefs,
    shortcuts,
    proxyMode,
    proxyUrl,
    timeoutMs,
    probeUrl,
    proxyHost,
    proxyPort,
    proxyUsername,
    proxyPassword,
    experts,
    glossaries,
    scenePrefs,
  ]);

  const configRevisionRef = useRef<string | undefined>(undefined);
  const persistSeqRef = useRef(0);

  const persistProductSettings = useCallback(
    async (overrides?: Partial<DesktopSettingsPayload>): Promise<boolean> => {
      if (!isDesktopProduct() || hydratingSettingsRef.current) return true;

      const saveSeq = ++persistSeqRef.current;
      const current = settingsSnapshotRef.current;
      const settings: DesktopSettingsPayload = {
        ...current,
        ...overrides,
        providers: overrides?.providers ?? current.providers,
        ocrConfigs: overrides?.ocrConfigs ?? current.ocrConfigs,
        network: overrides?.network ?? current.network,
        shortcuts: persistableShortcuts(overrides?.shortcuts ?? current.shortcuts),
      };
      settingsSnapshotRef.current = settings;

      const runSave = async (rev?: string) => {
        const payload = rev
          ? { settings: { ...settings, configRevision: rev }, baseRevision: rev }
          : { settings };
        const saved = await invoke<LoadedDesktopSettings | undefined>(
          'save_desktop_settings',
          payload,
        );
        const nextRev = saved?.configRevision ?? saved?.config_revision;
        if (typeof nextRev === 'string' && nextRev.trim() && saveSeq === persistSeqRef.current) {
          configRevisionRef.current = nextRev.trim();
        }
      };

      try {
        try {
          await runSave(configRevisionRef.current);
        } catch (error: unknown) {
          const detail = persistErrorMessage(error);
          if (
            saveSeq === persistSeqRef.current &&
            (detail.includes('revision_conflict') || detail.includes('precondition_required'))
          ) {
            const latest = await invoke<LoadedDesktopSettings | undefined>('load_desktop_settings');
            const freshRev = latest?.configRevision ?? latest?.config_revision;
            if (
              typeof freshRev === 'string' &&
              freshRev.trim() &&
              freshRev.trim() !== configRevisionRef.current
            ) {
              configRevisionRef.current = freshRev.trim();
              await runSave(configRevisionRef.current);
            } else {
              throw error;
            }
          } else {
            throw error;
          }
        }
        return true;
      } catch (error: unknown) {
        showToast(persistErrorMessage(error), 'danger');
        return false;
      }
    },
    [showToast],
  );
  useEffect(() => {
    persistSettingsRef.current = persistProductSettings;
  }, [persistProductSettings]);

  const settingsHydrationRef = useRef({
    runtimePlatform,
    isControlledOcrConfigs,
    appearancePrefs,
    onAppearancePrefsChange,
    setProviders,
    setExpertsState,
    setGlossariesState,
    setSceneState,
    setOcrConfigs,
    setTranslatePrefs,
    setOcrPrefs,
    setHistoryPrefs,
    setShortcuts,
  });
  useLayoutEffect(() => {
    settingsHydrationRef.current = {
      runtimePlatform,
      isControlledOcrConfigs,
      appearancePrefs,
      onAppearancePrefsChange,
      setProviders,
      setExpertsState,
      setGlossariesState,
      setSceneState,
      setOcrConfigs,
      setTranslatePrefs,
      setOcrPrefs,
      setHistoryPrefs,
      setShortcuts,
    };
  });

  useEffect(() => {
    if (!isDesktopProduct()) return;
    hydratingSettingsRef.current = true;
    let cancelled = false;
    void invoke<LoadedDesktopSettings>('load_desktop_settings')
      .then((loaded) => {
        if (cancelled || !loaded) return;
        const loadedRev = loaded.configRevision ?? loaded.config_revision;
        if (typeof loadedRev === 'string' && loadedRev.trim()) {
          configRevisionRef.current = loadedRev.trim();
        }
        const hydration = settingsHydrationRef.current;
        const network = loaded.network;
        if (network) {
          const mode = network.proxyMode ?? network.proxy_mode;
          const url = network.proxyUrl ?? network.proxy_url;
          const timeout = network.timeoutMs ?? network.timeout_ms;
          const probe = network.probeUrl ?? network.probe_url;
          const parsed = splitProxyEndpoint(typeof url === 'string' ? url : '');
          const host = network.proxyHost ?? network.proxy_host ?? parsed.host;
          const portValue = network.proxyPort ?? network.proxy_port;
          const port =
            typeof portValue === 'number' && portValue > 0 ? String(portValue) : parsed.port;
          const username = network.proxyUsername ?? network.proxy_username ?? '';
          const password = network.proxyPassword ?? network.proxy_password ?? '';
          if (mode === 'direct' || mode === 'system' || mode === 'custom') {
            setProxyMode(mode);
            setProxyDraftEnabled(mode === 'custom');
          }
          if (typeof url === 'string') {
            setProxyUrl(url);
            const scheme = proxySchemeOf(url);
            setProxyScheme(scheme);
            setProxyDraftScheme(scheme);
          }
          if (typeof timeout === 'number') setTimeoutMs(timeout);
          if (typeof probe === 'string') setProbeUrl(probe);
          if (host) {
            setProxyHost(host);
            setProxyDraftHost(host);
          }
          setProxyPort(port);
          setProxyDraftPort(port);
          setProxyUsername(username);
          setProxyDraftUsername(username);
          setProxyPassword(password);
          setProxyDraftPassword(password);
        }
        const loadedProviders = loaded.providers;
        if (loadedProviders) hydration.setProviders(loadedProviders);
        const loadedExperts = readExperts(loaded.experts);
        const loadedGlossaries = readGlossaries(loaded.glossaries);
        const loadedScene = readScene(loaded.scene_prefs ?? loaded.scenePrefs);
        hydration.setExpertsState(loadedExperts);
        hydration.setGlossariesState(loadedGlossaries);
        hydration.setSceneState(loadedScene);
        settingsSnapshotRef.current = {
          ...settingsSnapshotRef.current,
          experts: loadedExperts,
          glossaries: loadedGlossaries,
          scenePrefs: loadedScene,
        };
        const loadedOcr = loaded.ocrConfigs ?? loaded.ocr_configs;
        if (
          !hydration.isControlledOcrConfigs &&
          Array.isArray(loadedOcr) &&
          loadedOcr.length > 0 &&
          !isRightEditorDirtyRef.current
        ) {
          const harmonized = (loadedOcr as OcrConfig[]).map((c) =>
            c.type === 'local-native' ? harmonizeLocalOcrConfig(c, hydration.runtimePlatform) : c,
          );
          hydration.setOcrConfigs(harmonized);
        }
        const loadedTranslate = loaded.translatePrefs ?? loaded.translate_prefs;
        if (loadedTranslate) {
          hydration.setTranslatePrefs({
            ...FACTORY_DEFAULT_TRANSLATE_PREFS,
            ...loadedTranslate,
            inputAutoTranslate: Boolean(loadedTranslate.inputAutoTranslate),
            clipboardListen: Boolean(loadedTranslate.clipboardListen),
          });
        }
        const loadedOcrPrefs = loaded.ocrPrefs ?? loaded.ocr_prefs;
        if (loadedOcrPrefs) {
          hydration.setOcrPrefs({
            ...FACTORY_DEFAULT_OCR_PREFS,
            ...loadedOcrPrefs,
            autoCopyOcrText: Boolean(loadedOcrPrefs.autoCopyOcrText),
            silentOcr: Boolean(loadedOcrPrefs.silentOcr),
          });
        }
        const loadedAppearance = loaded.appearancePrefs ?? loaded.appearance_prefs;
        if (loadedAppearance) {
          if (hydration.onAppearancePrefsChange)
            hydration.onAppearancePrefsChange(loadedAppearance);
          else setInternalAppearancePrefs(loadedAppearance);
        }
        const loadedHistory = loaded.historyPrefs ?? loaded.history_prefs;
        if (loadedHistory) hydration.setHistoryPrefs(loadedHistory);
        if (loaded.shortcuts != null) {
          hydration.setShortcuts(hydrateShortcutDisplay(readShortcuts(loaded.shortcuts)));
        }
      })
      .then(async () => {
        if (cancelled) return;
        const hydration = settingsHydrationRef.current;
        try {
          const status = (await api.queryLoginItem()) as {
            enabled?: boolean;
            supported?: boolean;
            message?: string;
          };
          if (cancelled) return;
          if (status && status.supported === false) {
            setLoginItemSupported(false);
            setLoginItemMessage(status.message || '当前平台暂不支持开机启动');
            const apply = (current: AppearancePreference) =>
              current.autoLaunch ? { ...current, autoLaunch: false } : current;
            if (hydration.onAppearancePrefsChange) {
              hydration.onAppearancePrefsChange(apply(hydration.appearancePrefs));
            } else {
              setInternalAppearancePrefs(apply);
            }
            return;
          }
          if (status && status.supported === true) {
            setLoginItemSupported(true);
            setLoginItemMessage('');
            if (typeof status.enabled === 'boolean') {
              const apply = (current: AppearancePreference) =>
                current.autoLaunch === status.enabled
                  ? current
                  : { ...current, autoLaunch: status.enabled as boolean };
              if (hydration.onAppearancePrefsChange) {
                hydration.onAppearancePrefsChange(apply(hydration.appearancePrefs));
              } else {
                setInternalAppearancePrefs(apply);
              }
            }
            return;
          }
          setLoginItemSupported(false);
          setLoginItemMessage('无法确认开机启动支持状态');
        } catch {
          if (cancelled) return;
          /* 查询失败时禁用开机启动开关并保持未支持状态 */
          setLoginItemSupported(false);
          setLoginItemMessage('无法获取开机启动状态');
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) hydratingSettingsRef.current = false;
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const shortcutGenerationRef = useRef(0);
  const shortcutsSuspendedRef = useRef(false);
  const releaseShortcutRecording = () => {
    if (!shortcutsSuspendedRef.current) return;
    shortcutsSuspendedRef.current = false;
    if (!isDesktopProduct()) return;
    const generation = ++shortcutGenerationRef.current;
    void invoke('set_shortcut_recording', { recording: false, generation }).catch(() => undefined);
  };
  const releaseShortcutRecordingRef = useRef(releaseShortcutRecording);
  useEffect(() => {
    releaseShortcutRecordingRef.current = releaseShortcutRecording;
  });

  const cancelRecording = useCallback(
    (reason = '已取消') => {
      if (recordingTimerRef.current) {
        clearTimeout(recordingTimerRef.current);
        recordingTimerRef.current = null;
      }
      setRecordingId(null);
      releaseShortcutRecordingRef.current();
      if (reason) showToast(reason);
    },
    [setRecordingId, showToast],
  );

  const clearHotkeyRef = useRef<(id: string) => void>(() => undefined);

  const [shortcutLive, setShortcutLive] = useState({
    summon: false,
    translate: false,
    ocr: false,
    selection: false,
    clipboard_translate: false,
    file_ocr: false,
    clipboard_ocr: false,
    silent_screenshot_ocr: false,
    show_ocr_window: false,
    errors: [] as string[],
  });

  const syncProductHotkeys = useCallback(
    (nextRaw: ShortcutItem[], successMessage = '快捷键已更新') => {
      if (shortcutUpdatingRef.current) return;
      const next = readShortcuts(nextRaw);
      if (!isDesktopProduct()) {
        setShortcuts(next);
        showToast(successMessage);
        return;
      }
      shortcutUpdatingRef.current = true;
      setShortcutUpdating(true);
      const previous = shortcutsRef.current;
      const accelerator = (id: string) => {
        const item = next.find((entry) => entry.id === id);
        return item ? hotkeyToAccelerator(item.keys) : '';
      };
      void invoke<{
        summon: boolean;
        translate: boolean;
        ocr: boolean;
        selection: boolean;
        clipboard_translate: boolean;
        file_ocr: boolean;
        clipboard_ocr: boolean;
        silent_screenshot_ocr: boolean;
        show_ocr_window: boolean;
        errors: string[];
        summon_spec?: string;
        translate_spec?: string;
        ocr_spec?: string;
        selection_spec?: string;
        clipboard_translate_spec?: string;
        file_ocr_spec?: string;
        clipboard_ocr_spec?: string;
        silent_screenshot_ocr_spec?: string;
        show_ocr_window_spec?: string;
      }>('update_desktop_shortcuts', {
        summon: accelerator('sc-summon'),
        translate: accelerator('sc-screenshot-trans'),
        ocr: accelerator('sc-screenshot-ocr'),
        selection: accelerator('sc-selection'),
        clipboardTranslate: accelerator('sc-clipboard-trans'),
        fileOcr: accelerator('sc-file-ocr'),
        clipboardOcr: accelerator('sc-clipboard-ocr'),
        silentScreenshotOcr: accelerator('sc-silent-ocr'),
        showOcrWindow: accelerator('sc-ocr-window'),
      })
        .then(async (status) => {
          setShortcutLive({
            summon: status.summon,
            translate: status.translate,
            ocr: status.ocr,
            selection: status.selection,
            clipboard_translate: status.clipboard_translate ?? false,
            file_ocr: status.file_ocr ?? false,
            clipboard_ocr: status.clipboard_ocr ?? false,
            silent_screenshot_ocr: status.silent_screenshot_ocr ?? false,
            show_ocr_window: status.show_ocr_window ?? false,
            errors: status.errors,
          });
          const applied = applyShortcutSpecs(next, status);
          const current = applied ?? (status.errors.length ? previous : next);
          setShortcuts(current);
          const saved = await persistSettingsRef.current({ shortcuts: current });
          if (status.errors.length) {
            if (saved) showToast(status.errors.join('；'), 'danger');
          } else if (saved) {
            showToast(successMessage);
          }
        })
        .catch((error: unknown) => {
          setShortcuts(previous);
          showToast(error instanceof Error ? error.message : '快捷键无法更新', 'danger');
        })
        .finally(() => {
          shortcutUpdatingRef.current = false;
          setShortcutUpdating(false);
        });
    },
    [setShortcuts, setShortcutUpdating, showToast],
  );

  const commitProductHotkey = useCallback(
    (id: string, keys: string) => {
      if (recordingTimerRef.current) {
        clearTimeout(recordingTimerRef.current);
        recordingTimerRef.current = null;
      }
      setRecordingId(null);
      releaseShortcutRecordingRef.current();
      const identity = shortcutIdentity(keys);
      if (identity === shortcutIdentity(isWindows ? 'Ctrl+,' : 'Meta+,')) {
        showToast('该快捷键已用于偏好设置');
        return;
      }
      const owner = shortcuts.find(
        (item) => item.id !== id && identity && shortcutIdentity(item.keys) === identity,
      );
      if (owner) {
        showToast(`该快捷键已用于${shortcutRowLabel(owner.id)}`);
        return;
      }
      syncProductHotkeys(
        shortcuts.map((item) => (item.id === id ? { ...item, keys, hasConflict: false } : item)),
      );
    },
    [shortcuts, syncProductHotkeys, isWindows, setRecordingId, showToast],
  );

  // Esc 取消快捷键录制；取消后的定时回调不得修改快捷键。
  useEffect(() => {
    if (!recordingId) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancelRecording('已取消');
        return;
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        e.stopPropagation();
        clearHotkeyRef.current(recordingId);
        return;
      }
      if (!isDesktopProduct()) return;
      const keys = formatCapturedHotkey(e);
      if (!keys) return;
      e.preventDefault();
      e.stopPropagation();
      commitProductHotkey(recordingId, keys);
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [recordingId, cancelRecording, commitProductHotkey]);

  // 组件卸载时安全清理快捷键录制定时器 (F02)
  useEffect(() => {
    return () => {
      if (recordingTimerRef.current) {
        clearTimeout(recordingTimerRef.current);
        recordingTimerRef.current = null;
      }
      releaseShortcutRecordingRef.current();
    };
  }, []);

  // 历史记录状态 (UI-14, F13, D03-F15: 支持受控提升与关闭设置后状态保持)
  const isControlledHistoryList =
    controlledHistoryList !== undefined && onHistoryListChange !== undefined;
  const [internalHistoryList, setInternalHistoryList] = useState<HistoryItem[]>(
    () => controlledHistoryList ?? [],
  );
  const historyList = isControlledHistoryList ? controlledHistoryList : internalHistoryList;
  const setHistoryList = (
    updater: HistoryItem[] | ((prev: HistoryItem[]) => HistoryItem[]),
  ): Promise<unknown> => {
    const next = typeof updater === 'function' ? updater(historyList) : updater;
    if (onHistoryListChange) return Promise.resolve(onHistoryListChange(next));
    setInternalHistoryList(next);
    return Promise.resolve(next);
  };

  const [historySearch, setHistorySearch] = useState('');
  const [onlyStarred, setOnlyStarred] = useState(false);
  const [showClearHistoryConfirm, setShowClearHistoryConfirm] = useState(false);
  const [selectedHistoryItem, setSelectedHistoryItem] = useState<HistoryItem | null>(() => {
    if (typeof window === 'undefined') return null;
    const p = new URLSearchParams(window.location.search).get('subview');
    if (p === 'history-detail') {
      return historyList[0] || null;
    }
    return null;
  });

  // 权限恢复状态 (UI-17, F7)。桌面产品读系统 TCC，不把 mock 当成已授权。
  const [screenCapturePerm, setScreenCapturePerm] = useState<'denied' | 'granted'>('denied');
  const [accessibilityPerm, setAccessibilityPerm] = useState<'denied' | 'granted'>(() =>
    isDesktopProduct() ? 'denied' : 'granted',
  );

  const refreshDesktopPermissions = useCallback(async () => {
    if (!isDesktopProduct()) return;
    const status = await invoke<{
      screen_capture: boolean;
      accessibility: boolean;
      shortcuts: {
        summon: boolean;
        translate: boolean;
        ocr: boolean;
        selection: boolean;
        clipboard_translate?: boolean;
        file_ocr?: boolean;
        clipboard_ocr?: boolean;
        silent_screenshot_ocr?: boolean;
        show_ocr_window?: boolean;
        errors: string[];
        summon_spec?: string;
        translate_spec?: string;
        ocr_spec?: string;
        selection_spec?: string;
        clipboard_translate_spec?: string;
        file_ocr_spec?: string;
        clipboard_ocr_spec?: string;
        silent_screenshot_ocr_spec?: string;
        show_ocr_window_spec?: string;
      };
    }>('query_desktop_permissions');
    if (!isWindows) {
      setScreenCapturePerm(status.screen_capture ? 'granted' : 'denied');
      setAccessibilityPerm(status.accessibility ? 'granted' : 'denied');
    }
    setShortcutLive({
      summon: status.shortcuts.summon,
      translate: status.shortcuts.translate,
      ocr: status.shortcuts.ocr,
      selection: status.shortcuts.selection,
      clipboard_translate: status.shortcuts.clipboard_translate ?? false,
      file_ocr: status.shortcuts.file_ocr ?? false,
      clipboard_ocr: status.shortcuts.clipboard_ocr ?? false,
      silent_screenshot_ocr: status.shortcuts.silent_screenshot_ocr ?? false,
      show_ocr_window: status.shortcuts.show_ocr_window ?? false,
      errors: status.shortcuts.errors,
    });
    const applied = applyShortcutSpecs(shortcutsRef.current, status.shortcuts);
    if (applied) setShortcuts(applied);
    return status;
  }, [isWindows, setShortcuts]);

  const requestScreenCapture = useCallback(() => {
    void invoke('request_screen_capture_access')
      .then(() => refreshDesktopPermissions())
      .then((status) => {
        if (status && !status.screen_capture) {
          showToast(
            '系统未弹出或未授予屏幕录制。请点击「重新授权」打开系统设置，勾选 LexHalo 后再次点击「重新检测」。',
          );
        }
      })
      .catch(() => {
        setScreenCapturePerm('denied');
        showToast('未授予屏幕录制。请点击「重新授权」打开系统设置 › 屏幕录制。');
      });
  }, [refreshDesktopPermissions, showToast]);

  const requestAccessibility = useCallback(() => {
    void invoke<boolean>('request_accessibility_access')
      .then((granted) =>
        refreshDesktopPermissions().then((status) => status?.accessibility ?? granted),
      )
      .then((granted) => {
        if (!granted) {
          showToast(
            '系统未弹出或未授予辅助功能。请点击「重新授权」打开系统设置，勾选 LexHalo 后再次点击「重新检测」。',
          );
        }
      })
      .catch(() => {
        setAccessibilityPerm('denied');
        showToast('未授予辅助功能。请点击「重新授权」打开系统设置 › 辅助功能。');
      });
  }, [refreshDesktopPermissions, showToast]);

  const reopenPrivacySettings = useCallback(
    (pane: 'screen_capture' | 'accessibility') => {
      void invoke('open_privacy_settings', { pane })
        .then(() =>
          showToast(
            '已打开系统设置。勾选 LexHalo 后返回此页并点击「重新检测」。若已勾选仍显示未授权，先关闭后重新启用该权限，然后完全退出并重新打开应用。',
          ),
        )
        .catch((error: unknown) =>
          showToast(error instanceof Error ? error.message : '无法打开系统设置', 'danger'),
        );
    },
    [showToast],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void refreshDesktopPermissions().catch(() => undefined);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [refreshDesktopPermissions]);

  // D03-F18: 切换至右侧独立编辑页
  const handleEditProvider = (p: ProviderConfig) => {
    if (providerOrderBusyRef.current || isKeylessBuiltin(p.type)) return;
    retireSaveGeneration();
    setEditingProvider(p);
    setServiceViewMode('edit-provider');
  };

  const handleAddNewProvider = () => {
    if (providerOrderBusyRef.current) return;
    retireSaveGeneration();
    setEditingProvider(null);
    setServiceViewMode('add-service');
  };

  const persistAndCommit = async (
    kind: 'service' | 'ocr',
    token: number,
    started: number | string,
    overrides: Partial<DesktopSettingsPayload>,
    commit: () => void,
  ): Promise<boolean> => {
    if (!isSaveCurrent(token, started, kind)) return false;
    if (isDesktopProduct()) {
      const ok = await persistIfProduct(overrides);
      if (!ok) return false;
    }
    if (!isSaveCurrent(token, started, kind)) return false;
    commit();
    return true;
  };

  const handleSaveProvider = async (
    updated: ProviderConfig,
    token: number,
    started: number | string,
  ): Promise<boolean> => {
    if (updated.enabled && !canEnableProvider(providers, updated.id)) {
      showToast(`最多同时启用 ${MAX_ENABLED_PROVIDERS} 个翻译服务，请先停用其他服务`);
      return false;
    }
    const exists = providers.some((item) => item.id === updated.id);
    const merged = partitionQueueByEnabled(
      exists
        ? providers.map((item) => (item.id === updated.id ? updated : item))
        : [...providers, updated],
    );
    const next =
      updated.isDefault && updated.enabled
        ? pinProviderAsDefault(merged, updated.id)
        : syncDefaultProvider(merged);
    return persistAndCommit('service', token, started, { providers: next }, () => {
      setProviders(next);
      showToast(`服务【${updated.name}】配置已保存`);
    });
  };

  const handleStartAddOcrConfig = () => {
    retireSaveGeneration();
    setEditingOcrConfig(null);
    setServiceViewMode('add-ocr');
  };

  const handleEditOcrConfig = (c: OcrConfig) => {
    retireSaveGeneration();
    setEditingOcrConfig(c);
    setServiceViewMode('edit-ocr');
  };

  const handleSaveOcrConfig = async (
    updated: OcrConfig,
    token: number,
    started: number | string,
  ): Promise<boolean> => {
    const exists = ocrConfigs.some((item) => item.id === updated.id);
    const next = partitionQueueByEnabled(
      exists
        ? ocrConfigs.map((item) => (item.id === updated.id ? updated : item))
        : [...ocrConfigs, updated],
    );
    return persistAndCommit('ocr', token, started, { ocrConfigs: next }, () => {
      setOcrConfigs(next);
      showToast(`OCR 服务【${updated.name}】配置已保存`);
    });
  };

  const handleToggleProvider = (id: string, enabled: boolean) => {
    if (providerOrderBusyRef.current) return;
    if (enabled && !canEnableProvider(providers, id)) {
      showToast(`最多同时启用 ${MAX_ENABLED_PROVIDERS} 个翻译服务，请先停用其他服务`);
      return;
    }
    const next = toggleProviderInQueue(providers, id, enabled);
    setProviders(next);
    if (isDesktopProduct()) {
      void persistIfProduct({ providers: next }).then((ok) => {
        if (ok) showToast(`已${enabled ? '启用' : '停用'}服务实例`);
      });
      return;
    }
    showToast(`已${enabled ? '启用' : '停用'}服务实例`);
  };

  const handleDeleteProvider = (id: string) => {
    if (providerOrderBusyRef.current) return;
    const target = providers.find((item) => item.id === id);
    if (!target || isKeylessBuiltin(target.type)) return;
    const next = syncDefaultProvider(providers.filter((item) => item.id !== id));
    setProviders(next);
    setDeletingProviderId(null);
    if (isDesktopProduct()) {
      void persistIfProduct({ providers: next }).then((ok) => {
        if (ok) showToast('服务实例已成功删除');
      });
      return;
    }
    showToast('服务实例已成功删除');
  };

  const handleDeleteOcrConfig = async (id: string) => {
    if (deletingOcrBusyRef.current || hydratingSettingsRef.current) return;
    const next = ocrConfigs.filter((item) => item.id !== id);
    deletingOcrBusyRef.current = true;
    setIsDeletingOcr(true);
    try {
      if (isDesktopProduct() && !(await persistIfProduct({ ocrConfigs: next }))) return;
      setOcrConfigs(next);
      setDeletingOcrId(null);
      showToast('OCR 服务实例已成功删除');
    } finally {
      deletingOcrBusyRef.current = false;
      setIsDeletingOcr(false);
    }
  };

  const handleReorderProvider = async (id: string, targetId: string, after = false) => {
    if (providerOrderBusyRef.current || hydratingSettingsRef.current || id === targetId) return;
    const current = partitionQueueByEnabled(providerOrderSourceRef.current);
    const moved = current.find((item) => item.id === id);
    if (!moved || !current.some((item) => item.id === targetId)) return;
    const reordered = current.filter((item) => item.id !== id);
    const index = reordered.findIndex((item) => item.id === targetId);
    reordered.splice(index + (after ? 1 : 0), 0, moved);
    const partitioned = partitionQueueByEnabled(reordered);
    if (
      partitioned.every(
        (item, position) => item.id === providerOrderSourceRef.current[position]?.id,
      )
    )
      return;
    const next = syncDefaultProvider(partitioned);
    providerOrderBusyRef.current = true;
    const generation = ++providerOrderGenerationRef.current;
    setIsOrderingProviders(true);
    try {
      const saved = await persistIfProduct({ providers: next });
      if (!saved || generation !== providerOrderGenerationRef.current) return;
      providerOrderSourceRef.current = next;
      setProviders(next);
      showToast('排序已更新');
    } finally {
      if (generation === providerOrderGenerationRef.current) {
        providerOrderBusyRef.current = false;
        setIsOrderingProviders(false);
      }
    }
  };

  const handleSetDefaultOcr = (id: string) => {
    const target = ocrConfigs.find((item) => item.id === id);
    if (!target) return;
    const enabledTarget: OcrConfig = target.enabled ? target : { ...target, enabled: true };
    const reordered = [enabledTarget, ...ocrConfigs.filter((item) => item.id !== id)];
    const nextPrefs: OcrPreference = {
      ...ocrPrefs,
      engine: enabledTarget.type === 'local-native' ? 'local' : 'cloud',
      defaultInstanceId: enabledTarget.id,
    };
    setOcrConfigs(reordered);
    if (onOcrPrefsChange) onOcrPrefsChange(nextPrefs);
    else setInternalOcrPrefs(nextPrefs);
    if (isDesktopProduct()) {
      void persistIfProduct({ ocrConfigs: reordered, ocrPrefs: nextPrefs });
    }
    showToast(`已将 ${enabledTarget.name} 设为默认文字识别服务`);
  };

  const handleToggleOcr = (id: string, enabled: boolean) => {
    const target = ocrConfigs.find((item) => item.id === id);
    if (!target) return;
    const updatedTarget: OcrConfig = { ...target, enabled };
    const others = ocrConfigs.filter((item) => item.id !== id);
    const enabledOthers = others.filter((item) => item.enabled);
    const disabledOthers = others.filter((item) => !item.enabled);
    const nextConfigs = enabled
      ? [...enabledOthers, updatedTarget, ...disabledOthers]
      : [...enabledOthers, ...disabledOthers, updatedTarget];
    const effectiveDefault = resolveEffectiveDefaultOcrId(nextConfigs, ocrPrefs);
    const firstEnabled = nextConfigs.find((item) => item.enabled);
    let nextPrefs = ocrPrefs;
    if (
      !effectiveDefault ||
      (firstEnabled && !enabled && id === resolveEffectiveDefaultOcrId(ocrConfigs, ocrPrefs))
    ) {
      nextPrefs = firstEnabled
        ? {
            ...ocrPrefs,
            engine: firstEnabled.type === 'local-native' ? 'local' : 'cloud',
            defaultInstanceId: firstEnabled.id,
          }
        : ocrPrefs;
      if (onOcrPrefsChange) onOcrPrefsChange(nextPrefs);
      else setInternalOcrPrefs(nextPrefs);
    }
    setOcrConfigs(nextConfigs);
    if (isDesktopProduct()) {
      void persistIfProduct({
        ocrConfigs: nextConfigs,
        ...(nextPrefs !== ocrPrefs ? { ocrPrefs: nextPrefs } : {}),
      });
    }
    showToast(`已${enabled ? '启用' : '停用'}识别服务`);
  };

  const handleReorderOcr = (id: string, targetId: string, after = false) => {
    if (id === targetId) return;
    const current = partitionQueueByEnabled(ocrConfigs);
    const moved = current.find((item) => item.id === id);
    if (!moved || !current.some((item) => item.id === targetId)) return;
    const reordered = current.filter((item) => item.id !== id);
    const index = reordered.findIndex((item) => item.id === targetId);
    reordered.splice(index + (after ? 1 : 0), 0, moved);
    const partitioned = partitionQueueByEnabled(reordered);
    const firstEnabled = partitioned.find((item) => item.enabled);
    let nextPrefs = ocrPrefs;
    if (firstEnabled) {
      nextPrefs = {
        ...ocrPrefs,
        engine: firstEnabled.type === 'local-native' ? 'local' : 'cloud',
        defaultInstanceId: firstEnabled.id,
      };
      if (onOcrPrefsChange) onOcrPrefsChange(nextPrefs);
      else setInternalOcrPrefs(nextPrefs);
    }
    setOcrConfigs(partitioned);
    if (isDesktopProduct()) {
      void persistIfProduct({
        ocrConfigs: partitioned,
        ...(nextPrefs !== ocrPrefs ? { ocrPrefs: nextPrefs } : {}),
      });
    }
    showToast('识别服务排序已更新');
  };

  const revertProxyDraft = () => {
    setProxyDraftEnabled(proxyMode === 'custom');
    setProxyDraftHost(proxyHost);
    setProxyDraftPort(proxyPort);
    setProxyDraftUsername(proxyUsername);
    setProxyDraftScheme(proxyScheme);
    setProxyDraftPassword(proxyPassword);
    setProxyFormError(null);
  };

  const saveProxyDraft = async () => {
    if (!proxyDraftEnabled) return;
    const host = proxyDraftHost.trim();
    const port = Number(proxyDraftPort);
    if (proxyDraftEnabled && (!host || !Number.isInteger(port) || port < 1 || port > 65535)) {
      setProxyFormError('填写服务器地址和端口');
      return;
    }
    setProxyFormError(null);
    const nextMode = 'custom';
    const nextUrl = proxyDraftScheme === 'socks5' ? `socks5://${host}:${port}` : `${host}:${port}`;
    const saved = await persistIfProduct({
      network: {
        proxyMode: nextMode,
        proxyUrl: nextUrl,
        timeoutMs,
        probeUrl,
        proxyHost: host,
        proxyPort: proxyDraftEnabled ? port : 0,
        proxyUsername: proxyDraftUsername.trim(),
        proxyPassword: proxyDraftPassword,
      },
    });
    if (!saved) return;
    setProxyMode(nextMode);
    setProxyUrl(nextUrl);
    setProxyScheme(proxyDraftScheme);
    setProxyHost(host || '127.0.0.1');
    setProxyPort(proxyDraftEnabled ? String(port) : proxyDraftPort);
    setProxyUsername(proxyDraftUsername.trim());
    setProxyPassword(proxyDraftPassword);
    showToast('代理已保存');
  };

  const applyBuiltinProxy = async (mode: 'system' | 'direct') => {
    if (!proxyDraftEnabled && proxyMode === mode) return;
    const previousMode = proxyMode;
    const previousEnabled = proxyDraftEnabled;
    setProxyDraftEnabled(false);
    setProxyFormError(null);
    setProxyDraftHost(proxyHost);
    setProxyDraftPort(proxyPort);
    setProxyDraftUsername(proxyUsername);
    setProxyDraftScheme(proxyScheme);
    setProxyDraftPassword(proxyPassword);
    const saved = await persistIfProduct({
      network: {
        proxyMode: mode,
        proxyUrl,
        timeoutMs,
        probeUrl,
        proxyHost,
        proxyPort: Number(proxyPort) || 0,
        proxyUsername,
        proxyPassword,
      },
    });
    if (!saved) {
      setProxyDraftEnabled(previousEnabled);
      return;
    }
    setProxyMode(mode);
    if (previousMode !== mode) {
      showToast(mode === 'direct' ? '已改成直连' : '已改成跟随系统代理');
    }
  };

  const handleClearHotkey = useCallback(
    (scId: string) => {
      if (shortcutUpdatingRef.current || shortcutStartingRef.current) return;
      const activeRecording = recordingIdRef.current;
      if (activeRecording !== null && activeRecording !== scId) return;

      if (activeRecording === scId) {
        if (recordingTimerRef.current) {
          clearTimeout(recordingTimerRef.current);
          recordingTimerRef.current = null;
        }
        setRecordingId(null);
        releaseShortcutRecordingRef.current();
      }

      const next = shortcutsRef.current.map((item) =>
        item.id === scId ? { ...item, keys: '', hasConflict: false } : item,
      );
      syncProductHotkeys(next, '快捷键已清除');
    },
    [syncProductHotkeys, setRecordingId],
  );
  useEffect(() => {
    clearHotkeyRef.current = handleClearHotkey;
  }, [handleClearHotkey]);

  const handleRestoreHotkeyDefault = useCallback(
    (scId: string) => {
      if (shortcutUpdatingRef.current || shortcutStartingRef.current) return;
      if (recordingIdRef.current !== null) return;

      const next = shortcutsRef.current.map((item) =>
        item.id === scId ? { ...item, keys: item.defaultKeys, hasConflict: false } : item,
      );
      syncProductHotkeys(next, '已恢复默认快捷键');
    },
    [syncProductHotkeys],
  );

  const handleToggleRecord = (scId: string) => {
    if (shortcutUpdatingRef.current || shortcutStartingRef.current) return;
    if (recordingIdRef.current !== null) {
      if (recordingIdRef.current === scId) cancelRecording('已取消');
      return;
    }
    void (async () => {
      if (recordingTimerRef.current) {
        clearTimeout(recordingTimerRef.current);
        recordingTimerRef.current = null;
      }
      if (isDesktopProduct()) {
        shortcutStartingRef.current = true;
        setShortcutStarting(true);
        const generation = ++shortcutGenerationRef.current;
        shortcutsSuspendedRef.current = true;
        try {
          await invoke('set_shortcut_recording', {
            recording: true,
            generation,
          });
        } catch {
          shortcutsSuspendedRef.current = false;
          showToast('暂时无法录入快捷键', 'danger');
          return;
        } finally {
          shortcutStartingRef.current = false;
          setShortcutStarting(false);
        }
        if (generation !== shortcutGenerationRef.current) return;
      }
      setRecordingId(scId);
      if (isDesktopProduct()) return;
      recordingTimerRef.current = setTimeout(() => {
        setShortcuts((prev) =>
          prev.map((item) =>
            item.id === scId
              ? {
                  ...item,
                  keys:
                    item.keys === item.defaultKeys
                      ? '⌃ ⌥ ' + item.keys.slice(-1)
                      : item.defaultKeys,
                  hasConflict: false,
                }
              : item,
          ),
        );
        setRecordingId(null);
        recordingTimerRef.current = null;
        const target = shortcuts.find((item) => item.id === scId);
        showToast(`快捷键【${target?.label ?? '快捷键'}】已更新`);
      }, 900);
    })();
  };

  const filteredHistory = historyList.filter((item) => {
    if (onlyStarred && !item.isStarred) return false;
    if (!historySearch) return true;
    const q = historySearch.toLowerCase();
    return item.sourceText.toLowerCase().includes(q) || item.targetText.toLowerCase().includes(q);
  });

  const handleDeleteHistoryItem = (id: string) => {
    const next = historyList.filter((item) => item.id !== id);
    if (isDesktopProduct()) {
      void api
        .saveHistoryRecords([{ id }], { mode: 'deleteItem' })
        .then((file) => {
          if (!isControlledHistoryList && Array.isArray(file.items)) {
            setInternalHistoryList(file.items as HistoryItem[]);
          }
          showToast('已删除此条历史记录');
        })
        .catch((error) => {
          showToast(error instanceof Error ? error.message : '删除历史失败', 'danger');
        });
    } else {
      setHistoryList(next);
      showToast('已删除此条历史记录');
    }
  };

  const handleClearAllHistory = () => {
    setShowClearHistoryConfirm(false);
    if (!isDesktopProduct()) {
      setHistoryList((prev) => prev.filter((item) => item.isStarred));
      showToast('已清空未收藏历史，收藏已保留');
      return;
    }
    void api
      .saveHistoryRecords([], { mode: 'clearUnstarred' })
      .then((file) => {
        if (!isControlledHistoryList && Array.isArray(file.items)) {
          setInternalHistoryList(file.items as HistoryItem[]);
        }
        showToast('已清空未收藏历史，收藏已保留');
      })
      .catch((error) => {
        showToast(error instanceof Error ? error.message : '清空历史失败', 'danger');
      });
  };

  const currentAtelierPageId = resolveAtelierPageId(activeTab);

  const shellGroups = useMemo(
    () =>
      SETTINGS_NAV_GROUPS.map((group) => ({
        id: group.id,
        title: group.title,
        items: group.items.map((item) => ({
          id: item.id,
          label: isWindows && item.id === 'data-perms' ? '数据管理' : item.label,
          icon: item.icon,
          badge: item.id === 'about' && availableUpdateVersion ? '有更新' : undefined,
          isActive: currentAtelierPageId === item.id,
          onSelect: () => navigateWithLeaveCheck(() => onScreenChange(item.targetScreen)),
        })),
      })),
    [
      availableUpdateVersion,
      currentAtelierPageId,
      isWindows,
      navigateWithLeaveCheck,
      onScreenChange,
    ],
  );

  return (
    <div
      data-testid="settings-window"
      className={
        nativeShell
          ? 'relative flex h-full min-h-0 w-full flex-1 flex-col overflow-clip bg-canvas text-ink'
          : 'relative flex h-[640px] w-[920px] max-w-full flex-col overflow-clip rounded-xl border border-hairline-strong bg-canvas text-ink shadow-xl'
      }
      style={nativeShell ? undefined : { width: '920px', height: '640px' }}
    >
      <AppToastRegion queue={settingsToasts} />
      {nativeShell ? null : (
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-hairline bg-rail px-4 select-none">
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1.5 pr-2">
              <span title="关闭设置窗口">
                <Button
                  isIconOnly
                  variant="ghost"
                  size="sm"
                  onPress={() => navigateWithLeaveCheck(onClose)}
                  aria-label="关闭窗口"
                  className="size-3 min-h-3 min-w-3 cursor-pointer rounded-full bg-red-500 p-0 hover:bg-red-600"
                >
                  <span className="sr-only">关闭窗口</span>
                </Button>
              </span>
              <span className="size-3 rounded-full bg-amber-400" />
              <span className="size-3 rounded-full bg-emerald-400" />
            </div>
            <span className="text-xs font-bold text-ink">LexHalo 控制中心</span>
            <span
              data-testid="settings-window-badge"
              className="rounded bg-subtle px-1.5 py-0.5 text-[10px] font-semibold text-ink-secondary"
            >
              独立设置窗口
            </span>
          </div>

          <div className="flex items-center gap-2">
            <Button
              isIconOnly
              variant="ghost"
              size="sm"
              onPress={() => navigateWithLeaveCheck(onClose)}
              className="rounded p-1 text-ink-secondary hover:bg-subtle hover:text-ink"
              aria-label="关闭设置窗口"
            >
              <X size={15} />
            </Button>
          </div>
        </div>
      )}

      <SettingsShell
        brandIconUrl={brandIconUrl}
        brandTitle="LexHalo 控制中心"
        brandSubtitle={`v${displayVersion}`}
        groups={shellGroups}
        footerNote={
          <span>
            {themeMode === 'system'
              ? `跟随系统 (${darkMode ? '深色' : '浅色'})`
              : darkMode
                ? '深色 · 石墨'
                : '浅色 · 霜瓷'}
          </span>
        }
      >
        <AppScrollArea
          as="main"
          isEnabled={
            !(
              activeTab === 'experts' ||
              activeTab === 'glossaries' ||
              (activeTab === 'services' && serviceViewMode !== 'list') ||
              (activeTab === 'history' && historyViewMode !== 'list')
            )
          }
          className={`min-h-0 min-w-0 flex-1 bg-canvas ${
            activeTab === 'experts' || activeTab === 'glossaries'
              ? 'overflow-clip p-5'
              : (activeTab === 'services' && serviceViewMode !== 'list') ||
                  (activeTab === 'history' && historyViewMode !== 'list')
                ? 'overflow-clip p-0'
                : 'space-y-6 overflow-y-auto p-5 atelier-content-limit'
          } text-sm text-ink`}
        >
          {/* =========================================================================
              TAB 1: 服务实例管理 (UI-06 & UI-07) - screen-settings-services
             ========================================================================= */}
          {activeTab === 'services' &&
            (serviceViewMode === 'edit-provider' || serviceViewMode === 'add-service' ? (
              <ServiceConfigPage
                config={editingProvider}
                isAdding={serviceViewMode === 'add-service'}
                onBack={() => navigateWithLeaveCheck(() => setServiceViewMode('list'))}
                onCancel={() => navigateWithLeaveCheck(() => setServiceViewMode('list'))}
                onSave={async (saved, draftRevision = '') => {
                  const token = ++saveGenerationRef.current;
                  const started = draftRevision;
                  const leaveTxn = leaveTxnRef.current;
                  const ok = await handleSaveProvider(saved, token, started);
                  if (!ok) return false;
                  if (!isSaveCurrent(token, started, 'service')) return false;
                  if (leaveTxn !== leaveTxnRef.current) return false;
                  resetDirtyState();
                  setServiceViewMode('list');
                  return true;
                }}
                onDraftRevisionChange={(revision) => {
                  serviceDraftRevisionRef.current = revision;
                }}
                onDirtyChange={handleDirtyChange}
                onValidityChange={setIsRightEditorValid}
                registerSaveHandler={(fn) => {
                  saveHandlerRef.current = fn;
                }}
                portalContainer={overlayRootEl}
                overlayDismissRef={childOverlayDismissRef}
                nativeShell={nativeShell}
                isPreferred={Boolean(
                  editingProvider &&
                  providers.find((item) => item.enabled)?.id === editingProvider.id,
                )}
                onPinAsDefault={
                  editingProvider
                    ? () => {
                        const targetId = editingProvider.id;
                        const next = pinProviderAsDefault(providers, targetId);
                        setProviders(next);
                        const pinned = next.find((item) => item.id === targetId);
                        if (pinned) setEditingProvider(pinned);
                        if (isDesktopProduct()) {
                          void persistIfProduct({ providers: next });
                        }
                        showToast('已置顶为默认首选 (#1)');
                      }
                    : undefined
                }
                sceneMembership={
                  editingProvider
                    ? {
                        input:
                          !scenePrefs.inputInstanceIds ||
                          scenePrefs.inputInstanceIds.length === 0 ||
                          scenePrefs.inputInstanceIds.includes(editingProvider.id),
                        selection:
                          !scenePrefs.selectionInstanceIds ||
                          scenePrefs.selectionInstanceIds.length === 0 ||
                          scenePrefs.selectionInstanceIds.includes(editingProvider.id),
                        screenshot:
                          !scenePrefs.screenshotInstanceIds ||
                          scenePrefs.screenshotInstanceIds.length === 0 ||
                          scenePrefs.screenshotInstanceIds.includes(editingProvider.id),
                      }
                    : undefined
                }
                onSceneMembershipChange={
                  editingProvider
                    ? (scene, included) => {
                        const targetId = editingProvider.id;
                        const autoIds = providers
                          .filter((item) => item.enabled && item.requestMode !== 'manual')
                          .map((item) => item.id);
                        const key =
                          scene === 'selection'
                            ? 'selectionInstanceIds'
                            : scene === 'screenshot'
                              ? 'screenshotInstanceIds'
                              : 'inputInstanceIds';
                        const rawCurrent = scenePrefs[key];
                        const baseIds =
                          !rawCurrent || rawCurrent.length === 0 ? autoIds : [...rawCurrent];
                        const nextIds = included
                          ? baseIds.includes(targetId)
                            ? baseIds
                            : [...baseIds, targetId]
                          : baseIds.filter((id) => id !== targetId);
                        void commitContent({
                          scenePrefs: {
                            ...scenePrefs,
                            [key]: nextIds,
                          },
                        }).then((ok) => {
                          if (ok) showToast('已更新服务场景分配');
                        });
                      }
                    : undefined
                }
              />
            ) : serviceViewMode === 'edit-ocr' || serviceViewMode === 'add-ocr' ? (
              <OcrServiceConfigPage
                config={editingOcrConfig}
                isAdding={serviceViewMode === 'add-ocr'}
                onBack={() => navigateWithLeaveCheck(() => setServiceViewMode('list'))}
                onCancel={() => navigateWithLeaveCheck(() => setServiceViewMode('list'))}
                onSave={async (saved, draftRevision = '') => {
                  const token = ++saveGenerationRef.current;
                  const started = draftRevision;
                  const leaveTxn = leaveTxnRef.current;
                  const ok = await handleSaveOcrConfig(saved, token, started);
                  if (!ok) return false;
                  if (!isSaveCurrent(token, started, 'ocr')) return false;
                  if (leaveTxn !== leaveTxnRef.current) return false;
                  resetDirtyState();
                  setServiceViewMode('list');
                  return true;
                }}
                onDraftRevisionChange={(revision) => {
                  ocrDraftRevisionRef.current = revision;
                }}
                onDirtyChange={handleDirtyChange}
                onValidityChange={setIsRightEditorValid}
                registerSaveHandler={(fn) => {
                  saveHandlerRef.current = fn;
                }}
                nativeShell={nativeShell}
              />
            ) : (
              <div
                id="screen-settings-services"
                data-screen="settings-services"
                className="space-y-4"
              >
                <SectionHeader
                  title={serviceCategory === 'translate' ? '翻译服务' : '文字识别'}
                  description={
                    serviceCategory === 'translate'
                      ? '按统一队列顺序触发多引擎翻译，#1 自动作为默认首选。'
                      : '管理本机与接口文字识别服务。'
                  }
                  action={
                    serviceCategory === 'translate' ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        isDisabled={isOrderingProviders}
                        onPress={handleAddNewProvider}
                        className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg shadow-2xs hover:bg-accent-hover shrink-0"
                      >
                        <Plus size={14} />
                        添加服务
                      </Button>
                    ) : (
                      <Button
                        variant="ghost"
                        size="sm"
                        onPress={handleStartAddOcrConfig}
                        className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg shadow-2xs hover:bg-accent-hover shrink-0"
                      >
                        <Plus size={14} />
                        添加服务
                      </Button>
                    )
                  }
                />

                <SegmentedControl
                  ariaLabel="服务类别"
                  size="md"
                  fullWidth
                  activeId={serviceCategory}
                  onChange={(id) => setServiceCategory(id === 'ocr' ? 'ocr' : 'translate')}
                  items={[
                    { id: 'translate', label: `翻译 (${providers.length})` },
                    {
                      id: 'ocr',
                      label: `文字识别 (${ocrConfigs.length})`,
                      disabled: isOrderingProviders,
                    },
                  ]}
                />

                {serviceCategory === 'translate' ? (
                  <ServiceQueuePanel
                    providers={providers}
                    isOrderingProviders={isOrderingProviders}
                    onReorderProvider={(activeId, targetId, after) => {
                      void handleReorderProvider(activeId, targetId, after);
                    }}
                    onToggleProvider={handleToggleProvider}
                    onEditProvider={handleEditProvider}
                    onRequestDeleteProvider={(id) => {
                      if (!providerOrderBusyRef.current) setDeletingProviderId(id);
                    }}
                  />
                ) : (
                  <OcrQueuePanel
                    ocrConfigs={ocrConfigs}
                    isWindows={isWindows}
                    defaultOcrId={resolveEffectiveDefaultOcrId(ocrConfigs, ocrPrefs)}
                    onToggleOcr={handleToggleOcr}
                    onReorderOcr={handleReorderOcr}
                    onSetDefaultOcr={handleSetDefaultOcr}
                    onEditOcr={handleEditOcrConfig}
                    onRequestDeleteOcr={(id) => setDeletingOcrId(id)}
                  />
                )}
              </div>
            ))}

          {(activeTab === 'preferences' ||
            activeTab === 'ocr-preferences' ||
            activeTab === 'appearance') && (
            <div
              id="screen-settings-preferences"
              data-screen="settings-preferences"
              className="space-y-5"
            >
              <SectionHeader
                title="常规与朗读"
                description="管理默认语言、朗读语音、文字识别偏好与界面外观。"
              />
              <SegmentedControl
                ariaLabel="翻译分区"
                size="md"
                fullWidth
                activeId={preferencePane}
                onChange={(id) =>
                  setPreferencePane(
                    id === 'reading' || id === 'ocr' || id === 'appearance' ? id : 'translate',
                  )
                }
                items={[
                  { id: 'translate', label: '翻译偏好' },
                  { id: 'reading', label: '朗读' },
                  { id: 'ocr', label: 'OCR' },
                  { id: 'appearance', label: '常规与外观' },
                ]}
              />

              {preferencePane === 'reading' ? (
                <ReadingPreferencesPanel
                  value={translatePrefs.reading}
                  onChange={(reading) => setTranslatePrefs({ ...translatePrefs, reading })}
                />
              ) : null}

              {preferencePane === 'translate' ? (
                <>
                  <div className="space-y-3">
                    <h3 className="text-sm font-bold text-ink">翻译</h3>
                    <SectionCard className="space-y-3">
                      <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-3">
                        <CompactSelect
                          label="首选目标语言"
                          aria-label="首选目标语言"
                          selectedKey={translatePrefs.primaryTargetLang}
                          onSelectionChange={(key) =>
                            setTranslatePrefs({
                              ...translatePrefs,
                              primaryTargetLang: key,
                            })
                          }
                          items={TARGET_LANG_ITEMS}
                          className="mt-0"
                        />
                        <CompactSelect
                          label="备用目标语言"
                          aria-label="备用目标语言"
                          selectedKey={translatePrefs.secondaryTargetLang}
                          onSelectionChange={(key) =>
                            setTranslatePrefs({
                              ...translatePrefs,
                              secondaryTargetLang: key,
                            })
                          }
                          items={SECONDARY_LANG_ITEMS}
                          className="mt-0"
                        />
                        <CompactSelect
                          label="备用语言切换置信度"
                          aria-label="备用语言切换置信度"
                          selectedKey={(() => {
                            const raw = translatePrefs.languageDetectConfidence ?? 0.6;
                            const preset = LANGUAGE_CONFIDENCE_ITEMS.find(
                              (item) => Math.abs(Number(item.id) - raw) < 0.005,
                            );
                            return preset ? preset.id : String(Math.round(raw * 100) / 100);
                          })()}
                          onSelectionChange={(key) => {
                            const parsed = Number(key);
                            if (Number.isFinite(parsed)) {
                              setTranslatePrefs({
                                ...translatePrefs,
                                languageDetectConfidence: parsed,
                              });
                            }
                          }}
                          items={(() => {
                            const raw = translatePrefs.languageDetectConfidence ?? 0.6;
                            const matched = LANGUAGE_CONFIDENCE_ITEMS.some(
                              (item) => Math.abs(Number(item.id) - raw) < 0.005,
                            );
                            if (matched) return LANGUAGE_CONFIDENCE_ITEMS;
                            const rounded = Math.round(raw * 100) / 100;
                            return [
                              ...LANGUAGE_CONFIDENCE_ITEMS,
                              {
                                id: String(rounded),
                                label: `${Math.round(rounded * 100)}%（自定义）`,
                              },
                            ];
                          })()}
                          className="mt-0"
                        />
                      </div>

                      {isWindows ? (
                        <>
                          <div className="border-t border-hairline" />

                          <CompactSwitch
                            isSelected={translatePrefs.windowsClipboardFallback ?? true}
                            onChange={(isSelected) =>
                              setTranslatePrefs({
                                ...translatePrefs,
                                windowsClipboardFallback: isSelected,
                              })
                            }
                            layout="row"
                            description="当目标应用不支持只读选区接口时，通过受保护的剪贴板事务读取选中文字（终端与密码框始终禁用）。"
                          >
                            划词剪贴板兼容回退
                          </CompactSwitch>
                        </>
                      ) : null}

                      <div className="border-t border-hairline" />

                      <CompactSwitch
                        isSelected={translatePrefs.cleanLineBreaks}
                        onChange={(isSelected) =>
                          setTranslatePrefs({
                            ...translatePrefs,
                            cleanLineBreaks: isSelected,
                          })
                        }
                        layout="row"
                        description="合并从 PDF 等文档复制的段内换行。"
                      >
                        合并原文换行
                      </CompactSwitch>

                      <div className="border-t border-hairline" />

                      <CompactSwitch
                        isSelected={Boolean(translatePrefs.autoCopyTranslation)}
                        onChange={(isSelected) =>
                          setTranslatePrefs({ ...translatePrefs, autoCopyTranslation: isSelected })
                        }
                        layout="row"
                        description="每次翻译只复制首个可用的首选结果；全部失败时不复制，默认关闭。"
                      >
                        自动复制译文
                      </CompactSwitch>

                      <div className="border-t border-hairline" />

                      <CompactSwitch
                        isSelected={Boolean(translatePrefs.inputAutoTranslate)}
                        onChange={(isSelected) =>
                          setTranslatePrefs({
                            ...translatePrefs,
                            inputAutoTranslate: isSelected,
                          })
                        }
                        layout="row"
                        description="输入停止 800 毫秒后自动发起翻译，默认关闭。"
                      >
                        输入自动翻译
                      </CompactSwitch>

                      <div className="border-t border-hairline" />

                      <CompactSwitch
                        isSelected={Boolean(translatePrefs.clipboardListen)}
                        onChange={(isSelected) =>
                          setTranslatePrefs({
                            ...translatePrefs,
                            clipboardListen: isSelected,
                          })
                        }
                        layout="row"
                        description="监听系统剪贴板；自动翻译会发送复制文本到已启用翻译服务，默认关闭。"
                      >
                        剪贴板监听
                      </CompactSwitch>
                    </SectionCard>
                  </div>
                  <ContentSettings
                    section="prefs"
                    onBusyChange={(busy) => {
                      contentSaveBusyRef.current = busy;
                    }}
                    experts={experts}
                    glossaries={glossaries}
                    scene={scenePrefs}
                    providers={providers}
                    onExperts={(next, nextScene) =>
                      commitContent({
                        experts: next,
                        ...(nextScene ? { scenePrefs: nextScene } : {}),
                      })
                    }
                    onGlossaries={(next, nextScene) =>
                      commitContent({
                        glossaries: next,
                        ...(nextScene ? { scenePrefs: nextScene } : {}),
                      })
                    }
                    onScene={(next) => commitContent({ scenePrefs: next })}
                    onImported={(settings) => {
                      if (!settings || typeof settings !== 'object') return;
                      const loaded = settings as LoadedDesktopSettings;
                      const loadedRev = loaded.configRevision ?? loaded.config_revision;
                      if (typeof loadedRev === 'string' && loadedRev.trim()) {
                        configRevisionRef.current = loadedRev.trim();
                      }
                      const nextExperts = readExperts(loaded.experts);
                      const nextGlossaries = readGlossaries(loaded.glossaries);
                      const nextScene = readScene(loaded.scene_prefs ?? loaded.scenePrefs);
                      setExpertsState(nextExperts);
                      setGlossariesState(nextGlossaries);
                      setSceneState(nextScene);
                      if (Array.isArray(loaded.providers)) setProviders(loaded.providers);
                    }}
                  />
                </>
              ) : null}

              {preferencePane === 'ocr' ? (
                <div id="screen-settings-ocr-preferences" data-screen="settings-ocr-preferences">
                  <OcrPreferencesPanel
                    prefs={ocrPrefs}
                    configs={ocrConfigs}
                    onChange={setOcrPrefs}
                    onRequestCloud={() => setShowCloudOcrConfirm(true)}
                    onManageServices={() => {
                      navigateWithLeaveCheck(() => onScreenChange('settings-services'));
                      setServiceCategory('ocr');
                    }}
                  />
                </div>
              ) : null}

              {preferencePane === 'appearance' ? (
                <div
                  id="screen-settings-appearance"
                  data-screen="settings-appearance"
                  className="space-y-4"
                >
                  <SectionCard className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                      <div>
                        <span className="font-bold text-ink">外观主题</span>
                        <p className="m-0 mt-0.5 text-[11px] text-ink-secondary">
                          当前模式：
                          {themeMode === 'system'
                            ? `跟随系统 (${darkMode ? '深色 · 石墨' : '浅色 · 霜瓷'})`
                            : themeMode === 'dark'
                              ? '深色 · 石墨'
                              : '浅色 · 霜瓷'}
                        </p>
                      </div>
                      <SegmentedControl
                        ariaLabel="外观主题"
                        size="compact"
                        activeId={themeMode}
                        onChange={(id) => {
                          if (id === 'system') {
                            onThemeModeChange?.('system');
                            setAppearancePrefs({ ...appearancePrefs, theme: 'system' });
                          } else if (id === 'light') {
                            if (onThemeModeChange) onThemeModeChange('light');
                            else if (darkMode) onToggleDarkMode?.();
                            setAppearancePrefs({ ...appearancePrefs, theme: 'light' });
                          } else if (id === 'dark') {
                            if (onThemeModeChange) onThemeModeChange('dark');
                            else if (!darkMode) onToggleDarkMode?.();
                            setAppearancePrefs({ ...appearancePrefs, theme: 'dark' });
                          }
                        }}
                        items={[
                          { id: 'system', label: '跟随系统' },
                          { id: 'light', label: '浅色 · 霜瓷' },
                          { id: 'dark', label: '深色 · 石墨' },
                        ]}
                      />
                    </div>

                    <div className="border-t border-hairline" />

                    <CompactSwitch
                      isSelected={loginItemSupported ? appearancePrefs.autoLaunch : false}
                      isDisabled={!loginItemSupported}
                      onChange={(isSelected) => {
                        if (!loginItemSupported) return;
                        setAppearancePrefs({
                          ...appearancePrefs,
                          autoLaunch: isSelected,
                        });
                      }}
                      layout="row"
                      description={
                        !loginItemSupported
                          ? loginItemMessage || '当前平台暂不支持开机启动'
                          : '系统登录后自动在托盘/菜单栏常驻后台运行'
                      }
                    >
                      开机自动启动
                    </CompactSwitch>

                    <div className="border-t border-hairline" />

                    <CompactSwitch
                      isSelected={appearancePrefs.alwaysOnTop}
                      onChange={(isSelected) =>
                        setAppearancePrefs({
                          ...appearancePrefs,
                          alwaysOnTop: isSelected,
                        })
                      }
                      layout="row"
                      description="开启后浮窗保持在其他窗口之上，并暂停失焦自动隐藏"
                    >
                      启动后置顶浮窗
                    </CompactSwitch>

                    <div className="border-t border-hairline" />

                    <CompactSwitch
                      isSelected={appearancePrefs.autoHideOnBlur}
                      onChange={(isSelected) =>
                        setAppearancePrefs({
                          ...appearancePrefs,
                          autoHideOnBlur: isSelected,
                        })
                      }
                      layout="row"
                      description="在未置顶固定状态下，点击其他窗口时浮窗自动收起"
                    >
                      失焦自动隐藏翻译浮窗 (Auto Hide on Blur)
                    </CompactSwitch>

                    <div className="border-t border-hairline" />

                    <CompactSwitch
                      isSelected={Boolean(appearancePrefs.avoidFullscreenInterference)}
                      onChange={(isSelected) =>
                        setAppearancePrefs({
                          ...appearancePrefs,
                          avoidFullscreenInterference: isSelected,
                        })
                      }
                      layout="row"
                      description="前台运行全屏应用或游戏时，剪贴板监听不弹出抢占焦点；主动快捷键仍正常生效。"
                    >
                      全屏应用 / 游戏窗口避让
                    </CompactSwitch>
                  </SectionCard>
                </div>
              ) : null}
            </div>
          )}

          {(activeTab === 'experts' || activeTab === 'glossaries') && (
            <div className="flex h-full min-h-0 flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <SegmentedControl
                  ariaLabel="内容配置类别"
                  size="md"
                  activeId={activeTab}
                  onChange={(id) =>
                    navigateWithLeaveCheck(() =>
                      onScreenChange(
                        id === 'glossaries' ? 'settings-glossaries' : 'settings-experts',
                      ),
                    )
                  }
                  items={[
                    { id: 'experts', label: `AI 专家 (${experts.length})` },
                    { id: 'glossaries', label: `术语库 (${glossaries.length})` },
                  ]}
                />
              </div>
              <div className="min-h-0 flex-1 overflow-clip">
                <ContentSettings
                  key={activeTab}
                  section={activeTab}
                  experts={experts}
                  glossaries={glossaries}
                  scene={scenePrefs}
                  providers={providers}
                  onExperts={(next, nextScene) =>
                    commitContent({
                      experts: next,
                      ...(nextScene ? { scenePrefs: nextScene } : {}),
                    })
                  }
                  onGlossaries={(next, nextScene) =>
                    commitContent({
                      glossaries: next,
                      ...(nextScene ? { scenePrefs: nextScene } : {}),
                    })
                  }
                  onScene={(next) => commitContent({ scenePrefs: next })}
                  onDirtyChange={handleDirtyChange}
                  onBusyChange={(busy) => {
                    contentSaveBusyRef.current = busy;
                  }}
                  registerSaveHandler={(handler) => {
                    saveHandlerRef.current = handler;
                  }}
                  onImported={(settings) => {
                    if (!settings || typeof settings !== 'object') return;
                    const loaded = settings as LoadedDesktopSettings;
                    const loadedRev = loaded.configRevision ?? loaded.config_revision;
                    if (typeof loadedRev === 'string' && loadedRev.trim()) {
                      configRevisionRef.current = loadedRev.trim();
                    }
                    setExpertsState(readExperts(loaded.experts));
                    setGlossariesState(readGlossaries(loaded.glossaries));
                    setSceneState(readScene(loaded.scene_prefs ?? loaded.scenePrefs));
                    if (Array.isArray(loaded.providers)) setProviders(loaded.providers);
                  }}
                />
              </div>
            </div>
          )}

          {activeTab === 'shortcuts' && (
            <ShortcutsPage
              shortcuts={shortcuts}
              shortcutLiveErrors={shortcutLive.errors}
              isDesktop={isDesktopProduct()}
              isWindows={isWindows}
              runtimePlatform={runtimePlatform}
              shortcutUpdating={shortcutUpdating}
              shortcutStarting={shortcutStarting}
              recordingId={recordingId}
              onToggleRecord={handleToggleRecord}
              onCancelRecording={cancelRecording}
              onRestoreDefault={handleRestoreHotkeyDefault}
              onClearHotkey={handleClearHotkey}
            />
          )}

          {(activeTab === 'api' || activeTab === 'network') && (
            <div className="space-y-4">
              <SectionHeader
                title="浏览器与接口"
                description="管理浏览器插件连接、本机 HTTP 接口与网络代理。"
              />
              <SegmentedControl
                ariaLabel="浏览器与接口分区"
                size="md"
                fullWidth
                activeId={activeTab}
                onChange={(id) =>
                  navigateWithLeaveCheck(() =>
                    onScreenChange(id === 'network' ? 'settings-network' : 'settings-api'),
                  )
                }
                items={[
                  { id: 'api', label: '本机接口' },
                  { id: 'network', label: '网络与代理' },
                ]}
              />
            </div>
          )}

          <div
            id="screen-settings-subtitles"
            data-screen="settings-subtitles"
            hidden={activeTab !== 'subtitles'}
            className={
              activeTab === 'subtitles'
                ? 'space-y-4 rounded-xl border border-hairline bg-surface p-4 shadow-2xs'
                : 'hidden'
            }
          >
            <SubtitleWorkbench />
          </div>

          {(activeTab === 'data' || activeTab === 'perms') && !isWindows && (
            <div className="space-y-4">
              <SectionHeader
                title="数据与权限"
                description="本机备份、WebDAV 同步、翻译缓存与系统权限。"
              />
              <SegmentedControl
                ariaLabel="数据与权限分区"
                size="md"
                fullWidth
                activeId={activeTab}
                onChange={(id) =>
                  navigateWithLeaveCheck(() =>
                    onScreenChange(id === 'perms' ? 'settings-perms' : 'settings-data'),
                  )
                }
                items={[
                  { id: 'data', label: '数据管理' },
                  { id: 'perms', label: '系统权限' },
                ]}
              />
            </div>
          )}

          {(activeTab === 'data' || (activeTab === 'perms' && isWindows)) && (
            <DataManagementPage
              vocabItems={historyList
                .filter((item) => item.isStarred)
                .map((item) => ({
                  sourceText: item.sourceText,
                  targetText: item.targetText,
                  sourceLang: item.sourceLang,
                  targetLang: item.targetLang,
                }))}
            />
          )}

          {activeTab === 'api' && (
            <div className="space-y-4">
              <BrowserConnectionPanel />
              <ExternalApiPanel />
              <McpSettingsPanel />
            </div>
          )}

          {activeTab === 'network' && (
            <NetworkProxyPanel
              proxyMode={proxyMode}
              proxyDraftEnabled={proxyDraftEnabled}
              proxyDraftScheme={proxyDraftScheme}
              proxyDraftHost={proxyDraftHost}
              proxyDraftPort={proxyDraftPort}
              proxyDraftUsername={proxyDraftUsername}
              proxyDraftPassword={proxyDraftPassword}
              proxyFormError={proxyFormError}
              onSelectBuiltin={(mode) => void applyBuiltinProxy(mode)}
              onSelectCustom={() => {
                setProxyFormError(null);
                setProxyDraftEnabled(true);
              }}
              onSchemeChange={setProxyDraftScheme}
              onHostChange={setProxyDraftHost}
              onPortChange={setProxyDraftPort}
              onUsernameChange={setProxyDraftUsername}
              onPasswordChange={setProxyDraftPassword}
              onRevert={revertProxyDraft}
              onSave={() => void saveProxyDraft()}
            />
          )}

          {/* =========================================================================
            TAB 6: 历史与收藏 (UI-14) - screen-settings-history
           ========================================================================= */}
          {activeTab === 'history' &&
            (historyViewMode === 'detail' && selectedHistoryItem ? (
              <HistoryDetailPage
                item={selectedHistoryItem}
                onBack={() => navigateWithLeaveCheck(() => setHistoryViewMode('list'))}
                onCancel={() => navigateWithLeaveCheck(() => setHistoryViewMode('list'))}
                onSave={async (saved, meta) => {
                  const token = ++saveGenerationRef.current;
                  const started = meta?.draftRevision ?? 0;
                  const leaveTxn = leaveTxnRef.current;
                  try {
                    const next = historyList.map((item) => (item.id === saved.id ? saved : item));
                    await Promise.resolve(setHistoryList(next));
                    if (!isSaveCurrent(token, started, 'history')) return false;
                    if (leaveTxn !== leaveTxnRef.current) return false;
                    setSelectedHistoryItem(saved);
                    resetDirtyState();
                    setHistoryViewMode('list');
                    showToast('历史修订已成功保存');
                    return true;
                  } catch {
                    showToast('历史修订保存失败，草稿已保留');
                    return false;
                  }
                }}
                onDraftRevisionChange={(revision) => {
                  historyDraftRevisionRef.current = revision;
                }}
                onSendToTranslate={(req) => {
                  navigateWithLeaveCheck(() => {
                    onSendHistoryToTranslate(req);
                    setHistoryViewMode('list');
                    showToast('已送入浮窗重新翻译');
                  });
                }}
                onDirtyChange={handleDirtyChange}
                registerSaveHandler={(fn) => {
                  saveHandlerRef.current = fn;
                }}
              />
            ) : (
              <div
                id="screen-settings-history"
                data-screen="settings-history"
                className="space-y-4"
              >
                <SectionHeader
                  title="历史与收藏"
                  description="保存和查找翻译记录，内容仅留在本机。"
                  action={
                    historyList.some((item) => !item.isStarred) ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        onPress={() => setShowClearHistoryConfirm(true)}
                        className="flex items-center gap-1 rounded-lg border border-danger/30 bg-surface px-2.5 py-1 text-xs font-semibold text-danger hover:bg-danger-soft"
                      >
                        <Trash2 size={13} />
                        清空历史
                      </Button>
                    ) : null
                  }
                />

                <SectionCard surface="subtle" className="text-xs">
                  <CompactSwitch
                    isSelected={historyPrefs.enabled}
                    onChange={(isSelected) =>
                      setHistoryPrefs({
                        ...historyPrefs,
                        enabled: isSelected,
                      })
                    }
                    layout="row"
                    aria-label="启用本地历史记录功能 (默认关闭)"
                    description="关闭后不再保存新记录。"
                  >
                    保存翻译历史
                  </CompactSwitch>
                </SectionCard>

                {!historyPrefs.enabled ? (
                  <div className="flex items-center gap-2 rounded-xl bg-accent-soft p-3 text-xs text-accent-ink">
                    <Sparkles size={16} className="shrink-0 text-accent-ink" />
                    <span>
                      自动记录翻译历史已关闭，不再自动写入新记录。您仍可在此检索已保存内容，主动收藏的条目将永久保留。
                    </span>
                  </div>
                ) : null}

                {historyPrefs.enabled ? (
                  <SectionCard className="flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div>
                      <span className="font-bold text-ink">历史数据保留期限</span>
                      <p className="m-0 mt-0.5 text-[11px] text-ink-secondary">
                        超过指定期限的历史记录将自动从本机数据库中清除
                      </p>
                    </div>
                    <CompactSelect
                      selectedKey={String(historyPrefs.retentionDays)}
                      onSelectionChange={(key) => {
                        const days = key === 'forever' ? 'forever' : Number(key);
                        setHistoryPrefs({
                          ...historyPrefs,
                          retentionDays: days,
                        });
                        const selectedLabel =
                          HISTORY_RETENTION_ITEMS.find((item) => item.id === key)?.label ?? key;
                        showToast(`历史保留期限已设置为 ${selectedLabel}`);
                      }}
                      items={HISTORY_RETENTION_ITEMS}
                      aria-label="历史数据保留期限"
                      className="w-[220px] shrink-0"
                    />
                  </SectionCard>
                ) : null}

                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <TextField
                    value={historySearch}
                    onChange={setHistorySearch}
                    className="relative min-w-[180px] flex-1"
                  >
                    <Label className="sr-only">搜索历史记录原文或译文</Label>
                    <Search
                      size={14}
                      className="pointer-events-none absolute top-1/2 left-2.5 z-10 -translate-y-1/2 text-ink-muted"
                    />
                    <Input
                      placeholder="搜索历史记录原文或译文…"
                      className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface pr-3 pl-8 text-xs text-ink outline-none focus:border-accent"
                    />
                  </TextField>
                  <Button
                    variant="ghost"
                    size="sm"
                    onPress={() => setOnlyStarred(!onlyStarred)}
                    className={`flex h-[38px] items-center gap-1 rounded-lg border px-3 font-semibold transition-colors ${
                      onlyStarred
                        ? 'border-warning/40 bg-warning-soft text-warning'
                        : 'border-hairline-strong bg-surface text-ink-secondary hover:bg-subtle'
                    }`}
                  >
                    <Star size={13} className={onlyStarred ? 'fill-current' : ''} />
                    只看收藏
                  </Button>
                </div>

                <div className="space-y-2">
                  {filteredHistory.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-hairline-strong bg-surface p-8 text-center text-xs text-ink-secondary">
                      暂无匹配的历史记录
                    </div>
                  ) : (
                    filteredHistory.map((h) => (
                      <div
                        key={h.id}
                        className="flex flex-col gap-1.5 rounded-xl border border-hairline bg-surface p-3.5 shadow-2xs"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-secondary">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono tabular-nums">{h.timestamp}</span>
                            <span>·</span>
                            <span className="rounded bg-subtle px-1.5 py-0.5 font-semibold text-ink">
                              {h.provider}
                            </span>
                            {h.isEdited ? (
                              <span
                                data-testid="history-edited-badge"
                                className="rounded bg-info-soft px-1.5 py-0.5 text-[10px] font-medium text-info-fg"
                              >
                                已手工修订
                              </span>
                            ) : null}
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            <Button
                              isIconOnly
                              variant="ghost"
                              size="sm"
                              onPress={() => {
                                setHistoryList((prev) =>
                                  prev.map((item) =>
                                    item.id === h.id
                                      ? { ...item, isStarred: !item.isStarred }
                                      : item,
                                  ),
                                );
                              }}
                              className="size-7 min-h-7 min-w-7 rounded-md p-0 text-ink-muted hover:bg-subtle hover:text-warning"
                              aria-label="收藏"
                            >
                              <Star
                                size={14}
                                className={h.isStarred ? 'fill-amber-500 text-amber-500' : ''}
                              />
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onPress={() => {
                                setSelectedHistoryItem(h);
                                setHistoryViewMode('detail');
                              }}
                              className="h-7 rounded-md border border-hairline bg-surface px-2 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink"
                            >
                              详情/编辑
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onPress={() =>
                                onSendHistoryToTranslate({
                                  sourceText: h.sourceText,
                                  sourceLang: h.sourceLang,
                                  targetLang: h.targetLang,
                                  originalRecordId: h.id,
                                })
                              }
                              className="h-7 rounded-md px-2 text-xs font-semibold text-accent-ink hover:bg-accent-soft"
                            >
                              送入浮窗重新翻译
                            </Button>
                            <Button
                              isIconOnly
                              variant="ghost"
                              size="sm"
                              onPress={() => handleDeleteHistoryItem(h.id)}
                              className="size-7 min-h-7 min-w-7 rounded-md p-0 text-ink-muted hover:bg-danger-soft hover:text-danger"
                              aria-label="删除此条记录"
                            >
                              <Trash2 size={13} />
                            </Button>
                          </div>
                        </div>
                        <p className="line-clamp-2 break-words text-xs leading-relaxed text-ink-secondary">
                          {h.sourceText}
                        </p>
                        <p className="line-clamp-3 break-words text-xs font-medium leading-relaxed text-ink">
                          {h.targetText}
                        </p>
                      </div>
                    ))
                  )}
                </div>
              </div>
            ))}

          {activeTab === 'perms' && !isWindows && (
            <PermissionsPanel
              isDesktop={isDesktopProduct()}
              screenCapturePerm={screenCapturePerm}
              accessibilityPerm={accessibilityPerm}
              onRequestScreenCapture={() => {
                if (!isDesktopProduct()) {
                  setScreenCapturePerm('granted');
                  return;
                }
                requestScreenCapture();
              }}
              onRequestAccessibility={() => {
                if (!isDesktopProduct()) {
                  setAccessibilityPerm('granted');
                  return;
                }
                requestAccessibility();
              }}
              onReopenPrivacySettings={reopenPrivacySettings}
              onRefreshPermissions={() => {
                if (!isDesktopProduct()) {
                  setScreenCapturePerm('granted');
                  setAccessibilityPerm('granted');
                  showToast('权限检测完成，所需权限均已授权。');
                  return;
                }
                void refreshDesktopPermissions()
                  .then((status) => {
                    if (!status) return;
                    showToast(
                      [
                        status.screen_capture
                          ? '屏幕录制已授权。'
                          : '屏幕录制仍未授权，截图不会生效。',
                        status.accessibility ? '辅助功能已授权。' : '辅助功能仍未授权。',
                      ].join(' '),
                    );
                  })
                  .catch(() => showToast('无法读取系统权限状态'));
              }}
            />
          )}

          {activeTab === 'about' && (
            <AboutPanel
              brandIconUrl={brandIconUrl}
              displayVersion={displayVersion}
              updateChecking={updateChecking}
              updateCancelling={updateCancelling}
              updateInstalling={updateInstalling}
              canAutoInstall={
                canOpenRelease &&
                isDesktopProduct() &&
                (runtimePlatform === 'windows' || runtimePlatform === 'macos')
              }
              downloadProgress={downloadProgress}
              canOpenRelease={canOpenRelease}
              openingRelease={openingRelease}
              updateFeedback={updateFeedback}
              releaseFeedback={releaseFeedback}
              onCheckUpdate={handleCheckUpdate}
              onCancelUpdate={handleCancelUpdate}
              onDownloadAndInstall={handleDownloadAndInstall}
              onOpenReleasePage={handleOpenReleasePage}
              onCopyDiagnostics={() => {
                const summary = JSON.stringify(
                  {
                    app: 'LexHalo',
                    proxyMode,
                    timeoutMs,
                    autoLaunch: appearancePrefs.autoLaunch,
                    autoHideOnBlur: appearancePrefs.autoHideOnBlur,
                    generatedAt: new Date().toISOString(),
                  },
                  null,
                  2,
                );
                void (async () => {
                  try {
                    if (!navigator.clipboard?.writeText) {
                      throw new Error('当前环境不能复制到剪贴板');
                    }
                    await navigator.clipboard.writeText(summary);
                    showToast('已复制诊断信息');
                  } catch (error) {
                    showToast(error instanceof Error ? error.message : '复制诊断失败', 'danger');
                  }
                })();
              }}
            />
          )}
        </AppScrollArea>
      </SettingsShell>

      {/* 删除服务实例确认弹窗 (D03-F16) */}
      <ConfirmDialog
        isOpen={Boolean(deletingProviderId)}
        title="确认删除服务实例"
        description={`确定要删除“${providers.find((item) => item.id === deletingProviderId)?.name ?? '此服务'}”吗？已有历史记录会保留。`}
        cancelLabel="取消"
        confirmLabel="确认删除"
        onCancel={() => setDeletingProviderId(null)}
        onConfirm={() => {
          if (deletingProviderId) handleDeleteProvider(deletingProviderId);
        }}
        confirmVariant="danger"
        aria-label="确认删除服务实例"
        portalContainer={overlayRootEl}
      />

      {/* 删除 OCR 服务实例确认弹窗 (D03-F16) */}
      <ConfirmDialog
        isOpen={Boolean(deletingOcrId)}
        isBusy={isDeletingOcr}
        title="确认删除 OCR 服务实例"
        description={`确定要删除“${ocrConfigs.find((item) => item.id === deletingOcrId)?.name ?? '此 OCR 服务'}”吗？`}
        cancelLabel="取消"
        confirmLabel="确认删除"
        onCancel={() => setDeletingOcrId(null)}
        onConfirm={() => {
          if (deletingOcrId) handleDeleteOcrConfig(deletingOcrId);
        }}
        confirmVariant="danger"
        aria-label="确认删除 OCR 服务实例"
        portalContainer={overlayRootEl}
      />

      {/* 清空历史记录确认弹窗 */}
      <ConfirmDialog
        isOpen={showClearHistoryConfirm}
        title="清空未收藏历史记录"
        description="清空操作将删除本机数据库中未收藏的翻译记录，已收藏的条目将永久保留。是否继续？"
        cancelLabel="取消"
        confirmLabel="确认清空"
        onCancel={() => setShowClearHistoryConfirm(false)}
        onConfirm={handleClearAllHistory}
        confirmVariant="danger"
        aria-label="清空未收藏历史记录"
        portalContainer={overlayRootEl}
      />

      {/* 云 OCR 切换二次确认弹窗 (F06) */}
      <ConfirmDialog
        isOpen={showCloudOcrConfirm}
        title="确认使用接口识别？"
        description="接口识别会将选区发送到所选服务。每次识别前会确认接收方。"
        cancelLabel="保持本地离线 OCR"
        confirmLabel="确认使用接口识别"
        onCancel={() => setShowCloudOcrConfirm(false)}
        onConfirm={() => {
          setOcrPrefs((prev) => ({ ...prev, engine: 'cloud' }));
          setShowCloudOcrConfirm(false);
          showToast('已切换为接口识别');
        }}
        confirmVariant="primary"
        aria-label="确认使用接口识别？"
        portalContainer={overlayRootEl}
      />

      {/* 统一未保存离开拦截确认框 (D03-F18 Section 2.3) */}
      <UnsavedLeaveModal
        isOpen={showUnsavedLeaveModal}
        portalContainer={overlayRootEl}
        restoreFocusRef={leaveRestoreTargetRef}
        fallbackFocusSelector={DEFAULT_EDITOR_FOCUS_SELECTOR}
        onContinueEdit={() => {
          leaveTxnRef.current += 1;
          leaveOpenRef.current = false;
          setShowUnsavedLeaveModal(false);
          setPendingLeaveAction(null);
          onLeaveCancelled?.();
        }}
        onDiscard={() => {
          leaveTxnRef.current += 1;
          leaveOpenRef.current = false;
          setShowUnsavedLeaveModal(false);
          retireSaveGeneration();
          resetDirtyState();
          setServiceViewMode('list');
          setHistoryViewMode('list');
          if (pendingLeaveAction) {
            const act = pendingLeaveAction;
            setPendingLeaveAction(null);
            act();
          }
        }}
        onSaveAndContinue={() => {
          void (async () => {
            if (!saveHandlerRef.current) return;
            const txn = leaveTxnRef.current;
            const saved = await saveHandlerRef.current();
            if (txn !== leaveTxnRef.current) return;
            if (!saved) return;
            leaveOpenRef.current = false;
            setShowUnsavedLeaveModal(false);
            resetDirtyState();
            setServiceViewMode('list');
            setHistoryViewMode('list');
            if (pendingLeaveAction) {
              const act = pendingLeaveAction;
              setPendingLeaveAction(null);
              act();
            }
          })();
        }}
        isSaveDisabled={
          activeTab !== 'experts' && activeTab !== 'glossaries' && !isRightEditorValid
        }
      />

      <div
        ref={setOverlayRootEl}
        data-testid="window-overlay-host"
        className={WINDOW_OVERLAY_HOST_CLASS}
      />
    </div>
  );
}
