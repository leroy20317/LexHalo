import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@heroui/react';
import {
  BookOpen,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  Globe,
  Languages,
  Link2,
  MousePointer2,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  TextSelect,
} from 'lucide-react';
import { ENDPOINT_BASE } from '../shared/contract';
import type {
  BrowserMutationResult,
  BrowserSettingsPatch,
  BrowserSettingsSnapshot,
} from '../shared/contract';
import {
  DEFAULT_PREFS,
  type BrowserPrefs,
  type ConnectionStatus,
  type ExtensionUpdateAction,
  type ExtensionUpdateInfo,
  type ThemeMode,
} from '../shared/messages';
import { normalizePrefs } from '../background/prefs';
import { ExtConfirmDialog, ExtSelect, sendRuntimeMessage, useThemeEffect } from '../ui/controls';
import { ExtSectionCard, ExtSegmented } from '../ui/primitives';
import { ExpertSection, GlossarySection } from './ExpertGlossarySection';
import { BrowserPrefsSection, SharedPreferencesSection } from './PreferencesAndBrowserSection';
import { ReadingSection } from './BrowserLocalPages';
import { ProviderSection } from './ProviderSection';
import { SiteRulesAndAuthSection } from './SiteRulesAndAuthSection';

type AreaId = 'shared' | 'browser' | 'connection';
type SharedTabId = 'providers' | 'experts' | 'glossaries' | 'preferences';
type BrowserGroupPage = 'selection' | 'reading' | 'interact' | 'sites';
type ReadingSubTab = 'style' | 'general' | 'advanced';
type InteractSubTab = 'hover' | 'input' | 'float' | 'subtitle';

const BROWSER_GROUP_PAGES: BrowserGroupPage[] = ['selection', 'reading', 'interact', 'sites'];

function isBrowserGroupPage(id: NavId): id is BrowserGroupPage {
  return (BROWSER_GROUP_PAGES as readonly string[]).includes(id);
}

function isSharedTab(id: NavId): id is SharedTabId {
  return id === 'providers' || id === 'experts' || id === 'glossaries' || id === 'preferences';
}
type NavId = SharedTabId | BrowserGroupPage | 'connection';

interface NavItemConfig {
  id: NavId;
  label: string;
  title: string;
  description: string;
  icon: typeof Languages;
}

interface NavGroupConfig {
  id: 'shared' | 'browser' | 'connection';
  title: string;
  items: NavItemConfig[];
}

const DEFAULT_COMMAND_DESCRIPTIONS: ReadonlyArray<{ name: string; description: string }> = [
  { name: 'translate-page', description: '翻译当前网页' },
  { name: 'restore-page', description: '恢复原文' },
  { name: 'toggle-display', description: '切换双语与仅译文' },
  { name: 'open-side-panel', description: '打开文本与文档翻译页' },
  { name: 'translate-hover', description: '翻译指针所在段落' },
  { name: 'translate-input', description: '翻译当前输入框' },
];

const NAV_GROUPS: NavGroupConfig[] = [
  {
    id: 'shared',
    title: '共享翻译设置',
    items: [
      {
        id: 'providers',
        label: '翻译服务',
        title: '共享翻译服务实例',
        description: '与 LexHalo 客户端读写同一份翻译服务配置，保存后双端立即生效。',
        icon: Languages,
      },
      {
        id: 'experts',
        label: 'AI 专家',
        title: '共享 AI 专家与提示词',
        description: '管理与客户端共用的翻译角色、提示词模板及特定语向覆盖规则。',
        icon: Sparkles,
      },
      {
        id: 'glossaries',
        label: '术语库',
        title: '共享术语库',
        description: '维护固定术语词条与语向映射，保存后同步更新至客户端。',
        icon: BookOpen,
      },
      {
        id: 'preferences',
        label: '共享默认偏好',
        title: '共享默认翻译偏好',
        description: '设置默认目标语言、全局首选服务实例、默认专家与启用术语库。',
        icon: SlidersHorizontal,
      },
    ],
  },
  {
    id: 'browser',
    title: '浏览器专属偏好',
    items: [
      {
        id: 'selection',
        label: '划词与右键',
        title: '划词与右键',
        description: '选中后显示图标、圆点或直接打开译文，并指定打开方式、划词服务与禁用域名。',
        icon: TextSelect,
      },
      {
        id: 'reading',
        label: '网页翻译与样式',
        title: '网页翻译与样式',
        description: '配置全文双语默认范围与样式，调节译文高亮强调方式与实时排版预览。',
        icon: BookOpen,
      },
      {
        id: 'interact',
        label: '悬停、输入与字幕',
        title: '悬停、输入与字幕',
        description: '配置鼠标悬停段译、输入框快捷翻译、边缘悬浮球以及视频双语字幕叠层。',
        icon: MousePointer2,
      },
      {
        id: 'sites',
        label: '站点规则与授权',
        title: '站点规则与授权',
        description: '管理自动翻译语种、按域名翻译策略以及已授予的主机访问权限。',
        icon: Globe,
      },
    ],
  },
  {
    id: 'connection',
    title: '客户端与系统',
    items: [
      {
        id: 'connection',
        label: '连接、外观与快捷键',
        title: '连接 LexHalo',
        description: '检测与本机 LexHalo 客户端的自动连接状态，并管理扩展界面主题与浏览器快捷键。',
        icon: Link2,
      },
    ],
  },
];

const ALL_NAV_ITEMS = NAV_GROUPS.flatMap((group) => group.items);
const TOPBAR_ITEMS = ALL_NAV_ITEMS.map((item) => ({
  id: item.id,
  label: item.label,
}));

interface ConnectionReply {
  connection: ConnectionStatus;
}

function resolveInitialArea(): AreaId {
  if (typeof window === 'undefined') return 'shared';
  const hash = window.location.hash;
  if (hash === '#connection') return 'connection';
  if (
    hash === '#browser' ||
    [
      'selection',
      'reading',
      'general',
      'advanced',
      'interact',
      'hover',
      'input',
      'float',
      'subtitle',
      'sites',
    ].some((item) => hash === `#${item}`)
  ) {
    return 'browser';
  }
  return 'shared';
}

function resolveInitialSharedTab(): SharedTabId {
  const hash = typeof window === 'undefined' ? '' : window.location.hash;
  if (hash === '#experts') return 'experts';
  if (hash === '#glossaries') return 'glossaries';
  if (hash === '#preferences') return 'preferences';
  return 'providers';
}

function resolveInitialBrowserPage(): BrowserGroupPage {
  const hash = typeof window === 'undefined' ? '' : window.location.hash.slice(1);
  if (hash === 'selection') return 'selection';
  if (
    hash === 'hover' ||
    hash === 'input' ||
    hash === 'float' ||
    hash === 'subtitle' ||
    hash === 'interact'
  ) {
    return 'interact';
  }
  if (hash === 'sites') return 'sites';
  return 'reading';
}

function resolveInitialReadingSub(): ReadingSubTab {
  const hash = typeof window === 'undefined' ? '' : window.location.hash.slice(1);
  if (hash === 'general' || hash === 'browser') return 'general';
  if (hash === 'advanced') return 'advanced';
  return 'style';
}

function resolveInitialInteractSub(): InteractSubTab {
  const hash = typeof window === 'undefined' ? '' : window.location.hash.slice(1);
  if (hash === 'input' || hash === 'float' || hash === 'subtitle') return hash;
  return 'hover';
}

export function OptionsApp() {
  const [area, setArea] = useState<AreaId>(resolveInitialArea);
  const [browserPage, setBrowserPage] = useState<BrowserGroupPage>(resolveInitialBrowserPage);
  const [readingSubTab, setReadingSubTab] = useState<ReadingSubTab>(resolveInitialReadingSub);
  const [interactSubTab, setInteractSubTab] = useState<InteractSubTab>(resolveInitialInteractSub);
  const [sharedTab, setSharedTab] = useState<SharedTabId>(resolveInitialSharedTab);
  const [commands, setCommands] = useState<chrome.commands.Command[]>([]);
  const [connection, setConnection] = useState<ConnectionStatus>({
    phase: 'offline',
    message: '正在读取连接状态…',
    canWriteSettings: false,
    canTranslate: false,
  });
  const [snapshot, setSnapshot] = useState<BrowserSettingsSnapshot | null>(null);
  const [prefs, setPrefs] = useState<BrowserPrefs>(DEFAULT_PREFS);
  const [isDirty, setIsDirty] = useState(false);
  const [providerEditing, setProviderEditing] = useState(false);
  const [externalRevision, setExternalRevision] = useState<string | null>(null);
  const [conflictNotice, setConflictNotice] = useState<{
    message: string;
    currentRevision?: string;
  } | null>(null);
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);

  const [techOpen, setTechOpen] = useState(false);
  const [testingConnection, setTestingConnection] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<ExtensionUpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateActionNotice, setUpdateActionNotice] = useState<string | null>(null);
  const [connectionFeedback, setConnectionFeedback] = useState<{
    tone: 'success' | 'warning' | 'neutral';
    text: string;
  } | null>(null);

  const dirtyRef = useRef(isDirty);
  const setDirty = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
    setIsDirty(dirty);
  }, []);

  const snapshotRef = useRef(snapshot);
  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  useThemeEffect(prefs.theme);

  const loadAllShared = useCallback(async (): Promise<{
    ok: boolean;
    connected: boolean;
    message: string;
  }> => {
    const connRes = await sendRuntimeMessage<ConnectionReply>({
      type: 'options/connection-state',
    });
    if (!connRes.ok) {
      setConnection({
        phase: 'error',
        message: connRes.message,
        canWriteSettings: false,
        canTranslate: false,
      });
      return { ok: false, connected: false, message: connRes.message };
    }
    setConnection(connRes.connection);
    if (connRes.connection.phase !== 'connected') {
      return { ok: true, connected: false, message: connRes.connection.message };
    }
    const setRes = await sendRuntimeMessage<{ snapshot: BrowserSettingsSnapshot }>({
      type: 'options/settings-get',
      kind: 'all',
    });
    if (setRes.ok) {
      const nextPrefs = normalizePrefs(setRes.snapshot.browserPrefs);
      const currentSnap = snapshotRef.current;
      // 存在未保存草稿时不覆盖本地编辑状态，仅在修订变化时提示外部更新。
      if (dirtyRef.current && currentSnap) {
        if (setRes.snapshot.configRevision !== currentSnap.configRevision) {
          setExternalRevision(setRes.snapshot.configRevision);
        }
      } else {
        setSnapshot(setRes.snapshot);
        setPrefs(nextPrefs);
        setExternalRevision(null);
        setConflictNotice(null);
      }
      return {
        ok: true,
        connected: true,
        message: connRes.connection.message || '已连接 LexHalo 客户端',
      };
    }
    setConnection((prev) => ({
      ...prev,
      phase: setRes.code === 'offline' ? 'offline' : 'error',
      message: setRes.message,
    }));
    return { ok: false, connected: false, message: setRes.message };
  }, []);

  useEffect(() => {
    let active = true;
    void sendRuntimeMessage<{ prefs: BrowserPrefs; configRevision?: string }>({
      type: 'options/prefs-get',
    }).then((res) => {
      if (active && res.ok && !res.configRevision) setPrefs(res.prefs);
    });
    void sendRuntimeMessage<{ commands: chrome.commands.Command[] }>({
      type: 'options/commands',
    }).then((res) => {
      if (active && res.ok && Array.isArray(res.commands)) setCommands(res.commands);
    });
    void sendRuntimeMessage<{ update: ExtensionUpdateInfo }>({
      type: 'options/update-status',
    }).then((res) => {
      if (active && res.ok && res.update) setUpdateInfo(res.update);
    });
    void Promise.resolve().then(() => {
      if (active) return loadAllShared();
    });
    return () => {
      active = false;
    };
  }, [loadAllShared]);

  useEffect(() => {
    const syncFromHash = () => {
      const hash = window.location.hash;
      const sharedHashes = new Set(['#providers', '#experts', '#glossaries', '#preferences']);
      const browserHashes = new Set([
        '#browser',
        '#selection',
        '#reading',
        '#general',
        '#advanced',
        '#interact',
        '#hover',
        '#input',
        '#float',
        '#subtitle',
        '#sites',
      ]);
      const next =
        hash === '#connection'
          ? 'connection'
          : browserHashes.has(hash)
            ? 'browser'
            : sharedHashes.has(hash)
              ? 'shared'
              : null;
      const pageName = hash.slice(1);
      const nextBrowserPage: BrowserGroupPage =
        pageName === 'selection'
          ? 'selection'
          : pageName === 'hover' ||
              pageName === 'input' ||
              pageName === 'float' ||
              pageName === 'subtitle' ||
              pageName === 'interact'
            ? 'interact'
            : pageName === 'sites'
              ? 'sites'
              : 'reading';
      const nextReadingSub: ReadingSubTab =
        pageName === 'general' || pageName === 'browser'
          ? 'general'
          : pageName === 'advanced'
            ? 'advanced'
            : 'style';
      const nextInteractSub: InteractSubTab =
        pageName === 'input' || pageName === 'float' || pageName === 'subtitle'
          ? pageName
          : 'hover';
      const tab: SharedTabId =
        hash === '#experts'
          ? 'experts'
          : hash === '#glossaries'
            ? 'glossaries'
            : hash === '#preferences'
              ? 'preferences'
              : 'providers';
      if (!next) return;
      const apply = () => {
        setArea(next);
        if (next === 'browser') {
          setBrowserPage(nextBrowserPage);
          if (nextBrowserPage === 'reading') setReadingSubTab(nextReadingSub);
          if (nextBrowserPage === 'interact') setInteractSubTab(nextInteractSub);
        }
        if (next === 'shared') setSharedTab(tab);
      };
      if (dirtyRef.current) {
        setPendingAction(() => () => {
          setDirty(false);
          apply();
        });
      } else {
        apply();
      }
    };
    window.addEventListener('hashchange', syncFromHash);
    return () => window.removeEventListener('hashchange', syncFromHash);
  }, [setDirty]);

  // 页面卸载前保护未保存草稿。
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (dirtyRef.current) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // 未连接状态下，窗口重新聚焦或页面恢复可见时自动重连并同步共享配置。
  useEffect(() => {
    if (connection.phase === 'connected') return;
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void loadAllShared();
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [connection.phase, loadAllShared]);

  // 设置页可见期间每 3 秒轻量条件查询修订，隐藏时停止，聚焦/恢复可见时立即核对。
  useEffect(() => {
    const revision = snapshot?.configRevision;
    if (!revision || connection.phase !== 'connected') return;

    const checkOnce = async () => {
      if (document.visibilityState !== 'visible') return;
      const res = await sendRuntimeMessage<{
        changed: boolean;
        configRevision: string;
      }>({
        type: 'options/settings-revision',
        known: revision,
      });
      if (!res.ok) {
        if (res.code === 'offline' || res.status === 403) {
          void loadAllShared();
        }
        return;
      }
      if (res.changed && res.configRevision !== revision) {
        if (dirtyRef.current) {
          setExternalRevision(res.configRevision);
        } else {
          void loadAllShared();
        }
      }
    };

    const timer = window.setInterval(() => void checkOnce(), 3000);
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') void checkOnce();
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [snapshot?.configRevision, connection.phase, loadAllShared]);

  const requestLeaveGuard = useCallback((action: () => void) => {
    if (dirtyRef.current) {
      setPendingAction(() => action);
    } else {
      action();
    }
  }, []);

  const switchArea = (next: AreaId) => {
    if (next === area) return;
    requestLeaveGuard(() => {
      setDirty(false);
      setArea(next);
    });
  };

  const switchSharedTab = (next: SharedTabId) => {
    if (next === sharedTab) return;
    requestLeaveGuard(() => {
      setDirty(false);
      setSharedTab(next);
    });
  };

  const handlePatch = useCallback(
    async (patch: BrowserSettingsPatch): Promise<{ ok: boolean; message?: string }> => {
      const baseRevision = snapshot?.configRevision;
      if (!baseRevision) {
        return { ok: false, message: '缺少客户端配置修订，请先连接并加载配置' };
      }
      const res = await sendRuntimeMessage<{ result: BrowserMutationResult }>({
        type: 'options/settings-patch',
        patch,
        baseRevision,
      });
      if (!res.ok) {
        if (
          res.status === 412 ||
          res.status === 409 ||
          res.code === 'revision_conflict' ||
          res.code === 'config_conflict'
        ) {
          setConflictNotice({
            message: res.message,
            ...(res.currentRevision ? { currentRevision: res.currentRevision } : {}),
          });
        }
        return { ok: false, message: res.message };
      }
      const refreshed = await sendRuntimeMessage<{ snapshot: BrowserSettingsSnapshot }>({
        type: 'options/settings-get',
        kind: 'all',
      });
      if (refreshed.ok) {
        setSnapshot(refreshed.snapshot);
        setPrefs(normalizePrefs(refreshed.snapshot.browserPrefs));
      } else {
        setSnapshot((prev) =>
          prev ? { ...prev, configRevision: res.result.configRevision } : prev,
        );
      }
      setConnection((prev) => ({ ...prev, configRevision: res.result.configRevision }));
      setExternalRevision(null);
      setConflictNotice(null);
      return { ok: true };
    },
    [snapshot?.configRevision],
  );

  const handleBrowserPrefsChanged = useCallback((next: BrowserPrefs, configRevision: string) => {
    setPrefs(next);
    setSnapshot((prev) => (prev ? { ...prev, configRevision } : prev));
    setConnection((prev) => ({ ...prev, configRevision }));
    setExternalRevision(null);
    setConflictNotice(null);
  }, []);

  const handleTestConnection = async () => {
    setTestingConnection(true);
    setConnectionFeedback(null);
    const result = await loadAllShared();
    setTestingConnection(false);
    if (result.connected) {
      setConnectionFeedback({
        tone: 'success',
        text: `客户端连接正常（${result.message}）`,
      });
    } else {
      setConnectionFeedback({
        tone: 'warning',
        text: result.message || '当前未能连接到 LexHalo 客户端',
      });
    }
  };

  const canWrite = connection.phase === 'connected' && connection.canWriteSettings;
  const activeNav: NavId =
    area === 'connection' ? 'connection' : area === 'browser' ? browserPage : sharedTab;
  const page = ALL_NAV_ITEMS.find((item) => item.id === activeNav) ?? ALL_NAV_ITEMS[0]!;

  const handleThemeChange = async (theme: ThemeMode) => {
    const nextPrefs = { ...prefs, theme };
    setPrefs(nextPrefs);
    const res = await sendRuntimeMessage<{ prefs: BrowserPrefs; configRevision: string }>({
      type: 'options/prefs-set',
      prefs: nextPrefs,
      baseRevision: snapshot?.configRevision ?? '',
    });
    if (res.ok) {
      handleBrowserPrefsChanged(res.prefs, res.configRevision);
    }
  };

  const selectNav = (id: NavId) => {
    if (id === 'connection') {
      switchArea('connection');
      return;
    }
    if (isBrowserGroupPage(id)) {
      setBrowserPage(id);
      switchArea('browser');
      return;
    }
    if (!isSharedTab(id)) return;
    if (area !== 'shared') {
      requestLeaveGuard(() => {
        setDirty(false);
        setArea('shared');
        setSharedTab(id);
      });
      return;
    }
    switchSharedTab(id);
  };

  let saveStatusText = '本地保存';
  let saveStatusTone: 'connected' | 'warning' | 'neutral' = 'neutral';
  if (area === 'shared') {
    if (isDirty) {
      saveStatusText = '有未保存修改';
      saveStatusTone = 'warning';
    } else if (connection.phase === 'connected') {
      saveStatusText = canWrite ? '共享配置已保存' : '共享只读';
      saveStatusTone = canWrite ? 'connected' : 'warning';
    } else {
      saveStatusText = '未连接客户端，仅可查看';
      saveStatusTone = 'warning';
    }
  } else if (area === 'browser') {
    saveStatusText =
      connection.phase === 'connected' ? '浏览器偏好由客户端保存' : '未连接，显示缓存配置';
    saveStatusTone = connection.phase === 'connected' ? 'connected' : 'warning';
  } else if (area === 'connection') {
    saveStatusText = connection.phase === 'connected' ? '客户端已连接' : connection.message;
    saveStatusTone = connection.phase === 'connected' ? 'connected' : 'warning';
  }

  const isViewportLocked =
    area === 'shared' &&
    (sharedTab === 'experts' ||
      sharedTab === 'glossaries' ||
      (sharedTab === 'providers' && providerEditing));

  return (
    <div className="ext-shell-body text-sm">
      {/* 左侧导航轨（>=1180px 为 224px，780–1179px 为 196px，<=779px 自动折成顶部横向导航条） */}
      <aside className="ext-rail">
        <div className="mb-4 flex items-center justify-between gap-2.5 px-2 max-[779px]:mb-2.5 max-[779px]:px-0">
          <div className="flex min-w-0 items-center gap-2.5">
            <img src="/icons/32x32.png" alt="" className="size-8 shrink-0 rounded-lg shadow-2xs" />
            <div className="min-w-0">
              <div className="truncate text-sm font-bold tracking-tight text-[var(--lh-text-primary)]">
                LexHalo
              </div>
              <div className="truncate text-xs text-[var(--lh-text-muted)]">浏览器助手设置</div>
            </div>
          </div>
          <div className="hidden w-44 max-w-[55%] max-[520px]:block">
            <ExtSelect
              aria-label="切换设置分区"
              density="compact"
              selectedKey={activeNav}
              onSelectionChange={(k) => selectNav(k as NavId)}
              items={TOPBAR_ITEMS}
            />
          </div>
        </div>

        <nav
          className="ext-rail-groups flex flex-1 flex-col gap-3 max-[520px]:hidden"
          aria-label="设置导航"
        >
          {NAV_GROUPS.map((group) => (
            <div key={group.id} className="flex flex-col gap-1 max-[779px]:contents">
              <div className="ext-rail-group-title px-2.5 pb-0.5 text-[10px] font-semibold tracking-wider text-[var(--lh-text-muted)] uppercase">
                {group.title}
              </div>
              {group.items.map((item) => {
                const Icon = item.icon;
                const selected = item.id === activeNav;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => selectNav(item.id)}
                    className={`flex h-9 cursor-pointer items-center gap-2 rounded-[10px] px-2.5 text-left text-xs whitespace-nowrap transition-colors max-[779px]:h-8 max-[779px]:px-2.5 ${
                      selected
                        ? 'bg-[var(--lh-accent)] font-semibold text-[var(--lh-accent-fg)] shadow-2xs'
                        : 'font-medium text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)] hover:text-[var(--lh-text-primary)]'
                    }`}
                  >
                    <Icon className="size-3.5 shrink-0" strokeWidth={1.8} />
                    <span className="truncate">{item.label}</span>
                    {item.id === 'connection' && updateInfo?.status === 'update_available' ? (
                      <span
                        className={`ml-auto shrink-0 rounded-full px-1.5 py-0.5 text-[10px] leading-none font-semibold ${
                          selected
                            ? 'bg-white/20 text-[var(--lh-accent-fg)]'
                            : 'bg-[var(--lh-accent)]/12 text-[var(--lh-accent-ink)]'
                        }`}
                      >
                        有更新
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        {/* 导航底部连接状态与回环接口/修订信息 */}
        <div className="ext-rail-footer mt-auto pt-3">
          <div className="rounded-[10px] border border-[var(--lh-border)] bg-[var(--lh-surface)] p-2.5 text-xs shadow-2xs">
            <div className="flex items-center gap-2">
              <span
                className={`size-2 shrink-0 rounded-full ${
                  connection.phase === 'connected' ? 'bg-emerald-500' : 'bg-amber-500'
                }`}
              />
              <span
                data-testid="options-connection-badge"
                className={`truncate font-semibold ${
                  connection.phase === 'connected'
                    ? 'text-[var(--lh-success)]'
                    : 'text-[var(--lh-warning)]'
                }`}
              >
                {connection.message}
              </span>
            </div>
            <div className="mt-1.5 space-y-0.5 font-mono text-[11px] text-[var(--lh-text-muted)] tabular-nums">
              <div className="truncate">{ENDPOINT_BASE.replace(/^https?:\/\//, '')}</div>
              <div className="truncate">
                {snapshot?.configRevision
                  ? snapshot.configRevision
                  : `客户端 ${connection.clientVersion ?? '未连接'}`}
              </div>
            </div>
          </div>
        </div>
      </aside>

      {/* 主内容区 */}
      <main
        className={`min-w-0 flex-1 px-4 pt-5 pb-7 sm:p-5 min-[900px]:h-full min-[900px]:p-6 ${
          isViewportLocked
            ? 'min-[900px]:flex min-[900px]:flex-col min-[900px]:overflow-hidden'
            : 'min-[900px]:overflow-y-auto'
        }`}
      >
        <div
          className={`w-full max-w-[1480px] ${
            isViewportLocked
              ? 'min-[900px]:flex min-[900px]:min-h-0 min-[900px]:flex-1 min-[900px]:flex-col'
              : ''
          }`}
        >
          <header className={isViewportLocked ? 'mb-4 shrink-0' : 'mb-6'}>
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="m-0 text-[22px] font-bold leading-[28px] tracking-tight text-[var(--lh-text-primary)]">
                {page.title}
              </h1>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                  saveStatusTone === 'connected'
                    ? 'border-emerald-200 bg-[var(--lh-success-soft)] text-[var(--lh-success)] dark:border-emerald-800/60'
                    : saveStatusTone === 'warning'
                      ? 'border-amber-200 bg-[var(--lh-warning-soft)] text-[var(--lh-warning)] dark:border-amber-800/60'
                      : 'border-[var(--lh-border)] bg-[var(--lh-group)] text-[var(--lh-text-secondary)]'
                }`}
              >
                <span
                  className={`size-1.5 rounded-full ${
                    saveStatusTone === 'connected'
                      ? 'bg-emerald-500'
                      : saveStatusTone === 'warning'
                        ? 'bg-amber-500'
                        : 'bg-slate-400'
                  }`}
                />
                {saveStatusText}
              </span>
            </div>
            <p className="m-0 mt-1.5 text-sm leading-[22px] text-[var(--lh-text-secondary)]">
              {page.description}
            </p>
          </header>

          {externalRevision || conflictNotice ? (
            <div
              role="alert"
              className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-amber-300 bg-[var(--lh-warning-soft)] p-4 text-xs text-[var(--lh-warning)]"
            >
              <div className="min-w-0 flex-1">
                <div className="text-[16px] font-bold leading-[24px]">
                  {conflictNotice ? '保存冲突，草稿已保留' : '检测到客户端配置外部更新'}
                </div>
                <div className="mt-1 text-sm leading-[22px]">
                  {conflictNotice
                    ? `${conflictNotice.message}${
                        conflictNotice.currentRevision
                          ? `（客户端当前修订：${conflictNotice.currentRevision.slice(0, 20)}）`
                          : ''
                      }`
                    : `客户端修订已更新为 ${externalRevision?.slice(0, 20)}。当前未保存草稿已保留，未自动覆盖。`}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {conflictNotice?.currentRevision ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onPress={() => {
                      const rev = conflictNotice.currentRevision!;
                      setSnapshot((prev) => (prev ? { ...prev, configRevision: rev } : prev));
                      setConflictNotice(null);
                    }}
                    className="h-9 rounded-[10px] border border-amber-400 bg-[var(--lh-surface)] px-3.5 text-xs font-semibold text-[var(--lh-warning)]"
                  >
                    采用新修订基准继续编辑草稿
                  </Button>
                ) : null}
                <Button
                  variant="primary"
                  size="sm"
                  onPress={() => {
                    setDirty(false);
                    setExternalRevision(null);
                    setConflictNotice(null);
                    void loadAllShared();
                  }}
                  className="h-9 rounded-[10px] bg-accent px-3.5 text-xs font-semibold text-accent-fg"
                >
                  加载客户端最新配置
                </Button>
              </div>
            </div>
          ) : null}

          {area === 'shared' ? (
            <div
              className={`flex flex-col ${
                isViewportLocked ? 'gap-4 min-[900px]:min-h-0 min-[900px]:flex-1' : 'gap-5'
              }`}
            >
              {connection.phase !== 'connected' ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-amber-300/60 bg-[var(--lh-warning-soft)] p-4 text-xs text-[var(--lh-warning)]">
                  <div className="min-w-0 flex-1">
                    <div className="text-[15px] font-bold leading-[22px]">
                      当前未连接客户端（{connection.message}）
                    </div>
                    <div className="mt-1 text-xs leading-5">
                      请先启动 LexHalo
                      桌面客户端，并在「浏览器与接口」中开启「允许浏览器插件连接」。
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      isDisabled={testingConnection}
                      onPress={() => void handleTestConnection()}
                      className="h-9 rounded-[10px] border border-amber-400/70 bg-[var(--lh-surface)] px-3.5 text-xs font-semibold text-[var(--lh-warning)] hover:bg-[var(--lh-group)]"
                    >
                      <RefreshCw className="mr-1.5 size-3.5" />
                      {testingConnection ? '正在检测…' : '重新检测'}
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      onPress={() => switchArea('connection')}
                      className="h-9 rounded-[10px] bg-accent px-3.5 text-xs font-semibold text-accent-fg"
                    >
                      前往客户端连接
                    </Button>
                  </div>
                </div>
              ) : !connection.canWriteSettings ? (
                <div className="rounded-[12px] border border-amber-300/60 bg-[var(--lh-warning-soft)] p-4 text-xs leading-5 text-[var(--lh-warning)]">
                  当前连接为只读模式，仅可查看共享配置。
                </div>
              ) : null}

              {sharedTab === 'providers' ? (
                <ProviderSection
                  providers={snapshot?.providers ?? []}
                  canWrite={canWrite}
                  canTranslate={connection.canTranslate}
                  onPatch={handlePatch}
                  onDirtyChange={setDirty}
                  onEditingChange={setProviderEditing}
                  requestLeaveGuard={requestLeaveGuard}
                />
              ) : null}

              {sharedTab === 'experts' ? (
                <ExpertSection
                  experts={snapshot?.experts ?? []}
                  defaultExpertId={
                    typeof snapshot?.scenePrefs?.defaultExpertId === 'string'
                      ? snapshot.scenePrefs.defaultExpertId
                      : undefined
                  }
                  canWrite={canWrite}
                  onPatch={handlePatch}
                  onDirtyChange={setDirty}
                  requestLeaveGuard={requestLeaveGuard}
                />
              ) : null}

              {sharedTab === 'glossaries' ? (
                <GlossarySection
                  glossaries={snapshot?.glossaries ?? []}
                  defaultGlossaryIds={
                    Array.isArray(snapshot?.scenePrefs?.defaultGlossaryIds)
                      ? snapshot.scenePrefs.defaultGlossaryIds.filter(
                          (id): id is string => typeof id === 'string',
                        )
                      : undefined
                  }
                  canWrite={canWrite}
                  onPatch={handlePatch}
                  onDirtyChange={setDirty}
                  requestLeaveGuard={requestLeaveGuard}
                />
              ) : null}

              {sharedTab === 'preferences' ? (
                <SharedPreferencesSection
                  translatePrefs={snapshot?.translatePrefs ?? {}}
                  scenePrefs={snapshot?.scenePrefs ?? {}}
                  providers={snapshot?.providers ?? []}
                  experts={snapshot?.experts ?? []}
                  glossaries={snapshot?.glossaries ?? []}
                  canWrite={canWrite}
                  onPatch={handlePatch}
                  onDirtyChange={setDirty}
                />
              ) : null}
            </div>
          ) : null}

          {area === 'browser' && browserPage === 'selection' ? (
            <BrowserPrefsSection
              page="selection"
              prefs={prefs}
              baseRevision={snapshot?.configRevision ?? ''}
              providers={snapshot?.providers ?? []}
              onPrefsChanged={handleBrowserPrefsChanged}
            />
          ) : null}

          {area === 'browser' && browserPage === 'reading' ? (
            <div className="flex flex-col gap-4">
              <ExtSegmented
                ariaLabel="网页翻译与样式子分区"
                activeId={readingSubTab}
                onChange={(id) => setReadingSubTab(id as ReadingSubTab)}
                items={[
                  { id: 'style', label: '样式与实时预览' },
                  { id: 'general', label: '网页翻译默认' },
                  { id: 'advanced', label: '进阶阅读规则' },
                ]}
              />
              {readingSubTab === 'style' ? (
                <ReadingSection
                  prefs={prefs}
                  baseRevision={snapshot?.configRevision ?? ''}
                  onPrefsChanged={handleBrowserPrefsChanged}
                />
              ) : (
                <BrowserPrefsSection
                  page={readingSubTab === 'advanced' ? 'advanced' : 'general'}
                  prefs={prefs}
                  baseRevision={snapshot?.configRevision ?? ''}
                  providers={snapshot?.providers ?? []}
                  onPrefsChanged={handleBrowserPrefsChanged}
                />
              )}
            </div>
          ) : null}

          {area === 'browser' && browserPage === 'interact' ? (
            <div className="flex flex-col gap-4">
              <ExtSegmented
                ariaLabel="交互方式子分区"
                activeId={interactSubTab}
                onChange={(id) => setInteractSubTab(id as InteractSubTab)}
                items={[
                  { id: 'hover', label: '鼠标悬停' },
                  { id: 'input', label: '输入框翻译' },
                  { id: 'float', label: '悬浮球' },
                  { id: 'subtitle', label: '视频字幕' },
                ]}
              />
              <BrowserPrefsSection
                page={interactSubTab}
                prefs={prefs}
                baseRevision={snapshot?.configRevision ?? ''}
                providers={snapshot?.providers ?? []}
                onPrefsChanged={handleBrowserPrefsChanged}
              />
            </div>
          ) : null}

          {area === 'browser' && browserPage === 'sites' ? (
            <SiteRulesAndAuthSection
              prefs={prefs}
              baseRevision={snapshot?.configRevision ?? ''}
              providers={snapshot?.providers ?? []}
              experts={snapshot?.experts ?? []}
              onPrefsChanged={handleBrowserPrefsChanged}
            />
          ) : null}

          {area === 'connection' ? (
            <div className="flex flex-col gap-4">
              {/* 主连接卡片：单开关自动信任 */}
              <ExtSectionCard>
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <h2 className="m-0 text-[16px] font-bold leading-[24px] text-[var(--lh-text-primary)]">
                      本机客户端连接
                    </h2>
                    <p className="m-0 mt-1 text-sm leading-[22px] text-[var(--lh-text-secondary)]">
                      在 LexHalo
                      客户端「浏览器与接口」中开启「允许浏览器插件连接」后，本扩展会自动连接并同步共享配置，无需配对码或令牌。
                    </p>
                  </div>
                  <div
                    className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-semibold ${
                      connection.phase === 'connected'
                        ? 'bg-[var(--lh-success-soft)] text-[var(--lh-success)]'
                        : 'bg-[var(--lh-warning-soft)] text-[var(--lh-warning)]'
                    }`}
                  >
                    <span
                      className={`size-2 rounded-full ${
                        connection.phase === 'connected' ? 'bg-emerald-500' : 'bg-amber-500'
                      }`}
                    />
                    {connection.message}
                  </div>
                </div>

                {connectionFeedback ? (
                  <div
                    role="status"
                    className={`mt-4 rounded-xl px-3.5 py-2.5 text-xs font-medium leading-5 ${
                      connectionFeedback.tone === 'success'
                        ? 'bg-[var(--lh-success-soft)] text-[var(--lh-success)]'
                        : connectionFeedback.tone === 'warning'
                          ? 'bg-[var(--lh-warning-soft)] text-[var(--lh-warning)]'
                          : 'bg-[var(--lh-group)] text-[var(--lh-text-primary)]'
                    }`}
                  >
                    {connectionFeedback.text}
                  </div>
                ) : null}

                <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--lh-border)] pt-4">
                  <span className="text-xs text-[var(--lh-text-muted)]">
                    连接测试仅核对客户端状态与协议版本，不会调用任何翻译服务。
                  </span>
                  <Button
                    variant="primary"
                    size="sm"
                    isDisabled={testingConnection}
                    onPress={() => void handleTestConnection()}
                    className="h-9 rounded-[10px] bg-accent px-4 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
                  >
                    <RefreshCw className="mr-1.5 size-3.5" />
                    {testingConnection ? '正在检测…' : '检测连接状态'}
                  </Button>
                </div>
              </ExtSectionCard>

              {/* 扩展主题外观 */}
              <ExtSectionCard
                title="扩展界面外观"
                description="设置浏览器扩展 Popup、独立翻译页与设置页面的浅色「霜瓷」或深色「石墨」主题。"
              >
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      ['system', '跟随系统'],
                      ['light', '浅色 · 霜瓷'],
                      ['dark', '深色 · 石墨'],
                    ] as const
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => void handleThemeChange(mode)}
                      className={`h-9 rounded-[10px] border px-3.5 text-xs font-semibold transition-colors ${
                        prefs.theme === mode
                          ? 'border-[var(--lh-accent)] bg-[var(--lh-accent)] text-[var(--lh-accent-fg)]'
                          : 'border-[var(--lh-border-strong)] bg-[var(--lh-surface)] text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </ExtSectionCard>

              {/* 扩展快捷键 */}
              <ExtSectionCard
                title="扩展快捷键"
                description="扩展内的 6 组浏览器命令可在浏览器扩展快捷键页自定义按键。"
                headerAction={
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-8 rounded-lg border border-[var(--lh-border-strong)] px-3 text-xs font-semibold"
                    onPress={() => {
                      void chrome.tabs?.create?.({ url: 'chrome://extensions/shortcuts' });
                    }}
                  >
                    前往浏览器快捷键设置
                  </Button>
                }
              >
                <div className="divide-y divide-[var(--lh-border)] rounded-lg border border-[var(--lh-border)]">
                  {DEFAULT_COMMAND_DESCRIPTIONS.map((item) => {
                    const live = commands.find((cmd) => cmd.name === item.name);
                    return (
                      <div
                        key={item.name}
                        className="flex items-center justify-between gap-4 px-3.5 py-2.5 text-xs"
                      >
                        <span className="font-medium text-[var(--lh-text-primary)]">
                          {live?.description || item.description}
                        </span>
                        <span className="rounded-md border border-[var(--lh-border)] bg-[var(--lh-group)] px-2 py-0.5 font-mono text-[11px] text-[var(--lh-text-secondary)] tabular-nums">
                          {live?.shortcut ? live.shortcut : '未设置'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </ExtSectionCard>

              {/* 扩展版本与更新 */}
              <ExtSectionCard
                title="扩展版本与更新"
                description="检查 GitHub 发布的新版本，下载最新 .zip 压缩包并前往扩展管理页拖拽覆盖更新。"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="font-mono text-sm font-semibold text-[var(--lh-text-primary)] tabular-nums">
                      v
                      {updateInfo?.currentVersion ||
                        chrome.runtime?.getManifest?.()?.version ||
                        '—'}
                    </span>
                    {updateInfo?.status === 'update_available' && updateInfo.latestVersion ? (
                      <span className="inline-flex items-center rounded-full bg-[var(--lh-accent-soft)] px-2.5 py-0.5 text-xs font-semibold text-[var(--lh-accent-ink)]">
                        发现新版本 v{updateInfo.latestVersion}
                      </span>
                    ) : updateInfo?.status === 'no_update' ? (
                      <span className="inline-flex items-center rounded-full bg-[var(--lh-success-soft)] px-2.5 py-0.5 text-xs font-medium text-[var(--lh-success)]">
                        当前已是最新版本
                      </span>
                    ) : updateInfo?.status === 'error' ? (
                      <span className="inline-flex items-center rounded-full bg-[var(--lh-warning-soft)] px-2.5 py-0.5 text-xs font-medium text-[var(--lh-warning)]">
                        {updateInfo.message ?? '检查更新失败'}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      isDisabled={checkingUpdate}
                      onPress={() => {
                        setCheckingUpdate(true);
                        setUpdateActionNotice(null);
                        void sendRuntimeMessage<{ update: ExtensionUpdateInfo }>({
                          type: 'options/update-check',
                        })
                          .then((res) => {
                            if (res.ok && res.update) {
                              setUpdateInfo(res.update);
                            } else if (!res.ok) {
                              setUpdateActionNotice(res.message);
                            }
                          })
                          .finally(() => setCheckingUpdate(false));
                      }}
                      className="h-8 rounded-lg border border-[var(--lh-border-strong)] px-3 text-xs font-semibold text-[var(--lh-text-primary)] hover:bg-[var(--lh-group)] disabled:opacity-50"
                    >
                      <RefreshCw className="mr-1.5 size-3.5" />
                      {checkingUpdate ? '正在检查…' : '检查更新'}
                    </Button>
                    {updateInfo?.status === 'update_available' && updateInfo.latestVersion ? (
                      <>
                        <Button
                          size="sm"
                          variant="primary"
                          onPress={() => {
                            const action: ExtensionUpdateAction = 'download_and_open';
                            void sendRuntimeMessage({
                              type: 'options/update-open',
                              action,
                              version: updateInfo.latestVersion,
                            }).then((res) => {
                              setUpdateActionNotice(
                                res.ok
                                  ? '已开始下载更新包并打开扩展管理页，下载完成后将 .zip 直接拖入页面即可覆盖更新。'
                                  : res.message,
                              );
                            });
                          }}
                          className="h-8 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
                        >
                          <Download className="mr-1.5 size-3.5" />
                          下载更新并打开扩展页
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onPress={() => {
                            void sendRuntimeMessage({
                              type: 'options/update-open',
                              action: 'extensions',
                            });
                          }}
                          className="h-8 rounded-lg border border-[var(--lh-border-strong)] px-3 text-xs font-medium text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)] hover:text-[var(--lh-text-primary)]"
                        >
                          打开扩展管理页
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onPress={() => {
                            void sendRuntimeMessage({
                              type: 'options/update-open',
                              action: 'release',
                              version: updateInfo.latestVersion,
                            });
                          }}
                          className="h-8 rounded-lg border border-[var(--lh-border-strong)] px-3 text-xs font-medium text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)] hover:text-[var(--lh-text-primary)]"
                        >
                          <ExternalLink className="mr-1 size-3" />
                          查看发布页
                        </Button>
                      </>
                    ) : null}
                  </div>
                </div>
                {updateActionNotice || updateInfo?.message ? (
                  <p
                    className="m-0 mt-3 text-xs text-[var(--lh-text-secondary)]"
                    aria-live="polite"
                  >
                    {updateActionNotice || updateInfo?.message}
                  </p>
                ) : null}
              </ExtSectionCard>

              {/* 默认折叠：连接技术详情 */}
              <section className="overflow-hidden rounded-[12px] border border-[var(--lh-border)] bg-[var(--lh-surface)]">
                <button
                  type="button"
                  aria-expanded={techOpen}
                  onClick={() => setTechOpen((v) => !v)}
                  className="flex w-full cursor-pointer items-center justify-between gap-3 px-5 py-3.5 text-left text-sm font-semibold text-[var(--lh-text-primary)] hover:bg-[var(--lh-surface-2)]"
                >
                  <span>连接技术详情</span>
                  {techOpen ? (
                    <ChevronUp className="size-4 text-[var(--lh-text-muted)]" />
                  ) : (
                    <ChevronDown className="size-4 text-[var(--lh-text-muted)]" />
                  )}
                </button>
                {techOpen ? (
                  <div className="divide-y divide-[var(--lh-border)] border-t border-[var(--lh-border)] text-xs">
                    {(
                      [
                        ['本机接口地址', ENDPOINT_BASE],
                        ['连接状态说明', connection.message],
                        ['客户端版本', connection.clientVersion ?? '—'],
                        [
                          '已授作用域',
                          connection.scopes?.length ? connection.scopes.join(', ') : '—',
                        ],
                      ] as const
                    ).map(([label, value]) => (
                      <div
                        key={label}
                        className="flex items-center justify-between gap-6 px-5 py-3"
                      >
                        <span className="shrink-0 text-[var(--lh-text-secondary)]">{label}</span>
                        <span className="min-w-0 truncate text-right font-mono font-medium text-[var(--lh-text-primary)]">
                          {value}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </section>
            </div>
          ) : null}
        </div>
      </main>

      <ExtConfirmDialog
        isOpen={Boolean(pendingAction)}
        title="放弃未保存的修改？"
        description="当前表单有未保存的修改，切换区域或关闭编辑器将丢弃草稿。"
        cancelLabel="继续编辑"
        confirmLabel="放弃修改并离开"
        confirmVariant="danger"
        onCancel={() => setPendingAction(null)}
        onConfirm={() => {
          const fn = pendingAction;
          setPendingAction(null);
          setDirty(false);
          fn?.();
        }}
      />
    </div>
  );
}
