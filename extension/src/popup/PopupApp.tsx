import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@heroui/react';
import {
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  FileText,
  Globe,
  Link2,
  RefreshCw,
  RotateCcw,
  Settings,
  Sparkles,
} from 'lucide-react';
import { SOURCE_LANGUAGES, TARGET_LANGUAGES } from '../shared/languages';
import type {
  BrowserPrefs,
  DisplayMode,
  ExtensionUpdateInfo,
  PageMeasure,
  PageProgress,
  PageScope,
  SiteRule,
  SummaryState,
  TaskOverrides,
} from '../shared/messages';
import { ExtSelect, ExtSwitch, sendRuntimeMessage, useThemeEffect } from '../ui/controls';

interface PopupStateReply {
  summary: SummaryState;
  supported: boolean;
  host: string;
  siteGranted: boolean;
  progress: PageProgress | null;
  notice: string | null;
}

function blankRule(host: string): SiteRule {
  return {
    host,
    autoTranslate: false,
    paused: false,
    scope: '',
    displayMode: '',
    sourceLang: '',
    targetLang: '',
    instanceId: '',
    expertId: '',
    glossaryIds: [],
  };
}

function writeRule(prefs: BrowserPrefs, host: string, patch: Partial<SiteRule>): BrowserPrefs {
  const prev = prefs.siteRules.find((item) => item.host === host) ?? blankRule(host);
  const next = { ...prev, ...patch, host };
  const rest = prefs.siteRules.filter((item) => item.host !== host);
  const unused =
    !next.autoTranslate &&
    !next.paused &&
    !next.scope &&
    !next.displayMode &&
    !next.sourceLang &&
    !next.targetLang &&
    !next.instanceId &&
    !next.expertId &&
    next.glossaryIds.length === 0;
  return { ...prefs, siteRules: unused ? rest : [...rest, next] };
}

function CurrentSiteBox({
  host,
  prefs,
  onSave,
}: {
  host: string;
  prefs: BrowserPrefs;
  onSave: (next: BrowserPrefs) => void;
}) {
  const rule = prefs.siteRules.find((item) => item.host === host);
  const autoKey = rule?.paused ? 'off' : rule?.autoTranslate ? 'on' : 'inherit';
  const displayKey = rule?.displayMode || 'inherit';
  const floatHidden = prefs.behavior.floatHiddenSites.includes(host);
  return (
    <section
      aria-label="当前网站"
      className="flex flex-col gap-2 rounded-xl bg-[var(--lh-group)] px-3 py-2.5"
    >
      <span className="text-[13px] font-medium">当前网站</span>
      <ExtSelect
        label="自动翻译"
        density="compact"
        selectedKey={autoKey}
        onSelectionChange={(key) => {
          if (key === 'on') onSave(writeRule(prefs, host, { autoTranslate: true, paused: false }));
          else if (key === 'off')
            onSave(writeRule(prefs, host, { autoTranslate: false, paused: true }));
          else onSave(writeRule(prefs, host, { autoTranslate: false, paused: false }));
        }}
        items={[
          { id: 'inherit', label: '跟随全局' },
          { id: 'on', label: '总是翻译此站' },
          { id: 'off', label: '不自动翻译此站' },
        ]}
      />
      <ExtSelect
        label="译文显示"
        density="compact"
        selectedKey={displayKey}
        onSelectionChange={(key) =>
          onSave(
            writeRule(prefs, host, {
              displayMode: key === 'bilingual' || key === 'translation' ? key : '',
            }),
          )
        }
        items={[
          { id: 'inherit', label: '跟随全局' },
          { id: 'bilingual', label: '双语对照' },
          { id: 'translation', label: '仅译文' },
        ]}
      />
      <ExtSwitch
        density="compact"
        label="此站显示悬浮球"
        isSelected={!floatHidden}
        onChange={(checked) =>
          onSave({
            ...prefs,
            behavior: {
              ...prefs.behavior,
              floatHiddenSites: checked
                ? prefs.behavior.floatHiddenSites.filter((item) => item !== host)
                : [...prefs.behavior.floatHiddenSites, host],
            },
          })
        }
      />
    </section>
  );
}

export function PopupApp() {
  const [tabId, setTabId] = useState<number | null>(null);
  const [state, setState] = useState<PopupStateReply | null>(null);
  const [measure, setMeasure] = useState<PageMeasure | null>(null);
  const [sourceLang, setSourceLang] = useState('');
  const [targetLang, setTargetLang] = useState<string>('zh-CN');
  const [instanceId, setInstanceId] = useState<string>('');
  const [expertId, setExpertId] = useState<string>('');
  const [glossaryIds, setGlossaryIds] = useState<string[]>([]);
  const [scope, setScope] = useState<PageScope>('page');
  const [displayMode, setDisplayMode] = useState<DisplayMode>('bilingual');
  const [moreOpen, setMoreOpen] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<ExtensionUpdateInfo | null>(null);
  const prefsRevisionRef = useRef('');
  const savingPrefsRef = useRef(false);

  useThemeEffect(state?.summary.prefs.theme ?? 'system');

  const loadState = useCallback(async (activeTabId: number) => {
    const res = await sendRuntimeMessage<PopupStateReply>({
      type: 'popup/state',
      tabId: activeTabId,
    });
    if (!res.ok) {
      setFeedback(res.message);
      return;
    }
    setState(res);
    prefsRevisionRef.current = res.summary.prefsRevision ?? '';
    setSourceLang((prev) => prev || res.summary.defaults.sourceLang || 'auto');
    setTargetLang((prev) => prev || res.summary.defaults.targetLang || 'zh-CN');
    setInstanceId((prev) => prev || res.summary.defaults.instanceId);
    setExpertId((prev) => prev || res.summary.defaults.expertId);
    setGlossaryIds((prev) => (prev.length > 0 ? prev : res.summary.defaults.glossaryIds));
    setScope(res.summary.prefs.pageScope);
    setDisplayMode(res.progress?.displayMode ?? res.summary.prefs.displayMode);
    if (res.notice) setFeedback(res.notice);
  }, []);

  useEffect(() => {
    let active = true;
    void sendRuntimeMessage<{ update: ExtensionUpdateInfo }>({
      type: 'popup/update-status',
    }).then((res) => {
      if (active && res.ok && res.update) setUpdateInfo(res.update);
    });
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const current = tabs[0];
      if (typeof current?.id === 'number') {
        setTabId(current.id);
        void loadState(current.id);
      }
    });
    return () => {
      active = false;
    };
  }, [loadState]);

  useEffect(() => {
    if (tabId === null || !state?.supported) return;
    void sendRuntimeMessage<{ measure: PageMeasure }>({
      type: 'popup/measure',
      tabId,
      scope,
    }).then((res) => {
      if (res.ok && res.measure) setMeasure(res.measure);
    });
  }, [tabId, scope, state?.supported]);

  useEffect(() => {
    if (tabId === null || state?.progress?.state !== 'running') return;
    let active = true;
    const timer = window.setInterval(() => {
      void sendRuntimeMessage<PopupStateReply>({ type: 'popup/state', tabId }).then((res) => {
        if (active && res.ok) {
          setState((current) => (current ? { ...current, progress: res.progress } : current));
        }
      });
    }, 1000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [tabId, state?.progress?.state]);

  const handleStartPage = async () => {
    if (tabId === null) return;
    setBusy(true);
    setFeedback(null);
    const overrides: TaskOverrides = {
      sourceLang: sourceLang || 'auto',
      targetLang,
      ...(instanceId ? { instanceId } : {}),
      ...(expertId ? { expertId } : {}),
      glossaryIds,
    };
    const res = await sendRuntimeMessage<{ progress: PageProgress }>({
      type: 'popup/page-start',
      tabId,
      scope,
      displayMode,
      overrides,
    });
    setBusy(false);
    if (!res.ok) {
      setFeedback(res.message);
      return;
    }
    if (res.progress) {
      setState((prev) => (prev ? { ...prev, progress: res.progress } : prev));
      if (res.progress.notice) setFeedback(res.progress.notice);
    }
  };

  const handleStopPage = async () => {
    if (tabId === null) return;
    const res = await sendRuntimeMessage<{ progress: PageProgress }>({
      type: 'popup/page-stop',
      tabId,
    });
    if (!res.ok) {
      setFeedback(res.message);
      return;
    }
    if (res.progress) setState((prev) => (prev ? { ...prev, progress: res.progress } : prev));
  };

  const handleRetryFailed = async () => {
    if (tabId === null) return;
    const res = await sendRuntimeMessage<{ progress: PageProgress }>({
      type: 'popup/page-retry',
      tabId,
    });
    if (!res.ok) {
      setFeedback(res.message);
      return;
    }
    if (res.progress) setState((prev) => (prev ? { ...prev, progress: res.progress } : prev));
  };

  const handleRestorePage = async () => {
    if (tabId === null) return;
    const res = await sendRuntimeMessage<{ progress: PageProgress }>({
      type: 'popup/page-restore',
      tabId,
    });
    if (!res.ok) {
      setFeedback(res.message);
      return;
    }
    if (res.progress) setState((prev) => (prev ? { ...prev, progress: res.progress } : prev));
  };

  const openOptions = () => {
    void sendRuntimeMessage({ type: 'popup/open-options' });
  };

  const openSiteSettings = () => {
    void sendRuntimeMessage({ type: 'popup/open-options', section: 'browser' });
  };

  const handleOpenSidePanel = () => {
    setFeedback(null);
    void sendRuntimeMessage({ type: 'popup/open-side-panel' }).then((res) => {
      if (!res.ok) {
        setFeedback(res.message);
      }
    });
  };

  const openConnectionOptions = () => {
    void sendRuntimeMessage({ type: 'popup/open-options', section: 'connection' });
  };

  const openProviderSettings = () => {
    void sendRuntimeMessage({ type: 'popup/open-options', section: 'providers' });
  };

  const savePopupPrefs = async (next: BrowserPrefs) => {
    if (savingPrefsRef.current) {
      setFeedback('正在保存，请稍后重试');
      return;
    }
    savingPrefsRef.current = true;
    setFeedback('正在保存…');
    const baseRevision = prefsRevisionRef.current || state?.summary.prefsRevision || '';
    try {
      const res = await sendRuntimeMessage<{ prefs: BrowserPrefs; configRevision: string }>({
        type: 'popup/prefs-set',
        prefs: next,
        baseRevision,
      });
      if (!res.ok) {
        setFeedback(res.message);
        return;
      }
      prefsRevisionRef.current = res.configRevision;
      setState((prev) =>
        prev
          ? {
              ...prev,
              summary: {
                ...prev.summary,
                prefs: res.prefs,
                prefsRevision: res.configRevision,
              },
            }
          : prev,
      );
      setFeedback('浏览器偏好已保存至客户端');
    } catch {
      setFeedback('保存失败，请重试');
    } finally {
      savingPrefsRef.current = false;
    }
  };

  const conn = state?.summary.connection;
  const connected = conn?.phase === 'connected';
  const progress = state?.progress;
  const applyDisplayMode = (mode: DisplayMode) => {
    setDisplayMode(mode);
    if (tabId === null || !progress || progress.translated === 0) return;
    void sendRuntimeMessage<{ progress: PageProgress }>({
      type: 'popup/page-display',
      tabId,
      displayMode: mode,
    }).then((res) => {
      if (!res.ok) {
        setFeedback(res.message);
        return;
      }
      if (res.progress) setState((prev) => (prev ? { ...prev, progress: res.progress } : prev));
    });
  };
  const isRunning = progress?.state === 'running';
  const canRestore = Boolean(progress && (progress.translated > 0 || progress.state !== 'idle'));

  const providerItems = state?.summary.providers.length
    ? state.summary.providers.map((p) => ({
        id: p.id,
        label: p.isDefault ? `${p.name}（首选）` : p.name,
      }))
    : [{ id: '', label: '未配置可用服务', isDisabled: true }];

  const expertItems = [
    { id: '', label: '不使用专家' },
    ...(state?.summary.experts.map((e) => ({ id: e.id, label: e.name })) ?? []),
  ];

  const selectedExpertName =
    state?.summary.experts.find((e) => e.id === expertId)?.name ?? '无专家';
  const moreSummary = [
    scope === 'main' ? '仅正文' : '整页',
    expertId ? selectedExpertName : null,
    glossaryIds.length > 0 ? `术语 ${glossaryIds.length}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="relative flex max-h-[600px] w-[348px] flex-col overflow-hidden bg-[var(--lh-bg)] text-[13px] leading-5 text-[var(--lh-text-primary)]">
      <header className="flex shrink-0 flex-col gap-1.5 border-b border-[var(--lh-border)] bg-[var(--lh-surface)] px-4 pt-3.5 pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <img src="/icons/24x24.png" alt="" className="size-5 shrink-0 rounded-md" />
          <span className="text-[13px] font-semibold text-[var(--lh-text-primary)]">LexHalo</span>
          {state?.host ? (
            <span className="truncate font-mono text-[12px] text-[var(--lh-text-muted)]">
              {state.host}
            </span>
          ) : null}
        </div>
        <div
          data-testid="popup-connection-status"
          className={`flex items-center gap-1.5 text-[13px] font-medium ${
            connected ? 'text-[var(--lh-success)]' : 'text-[var(--lh-warning)]'
          }`}
        >
          <span
            className={`size-1.5 shrink-0 rounded-full ${connected ? 'bg-emerald-500' : 'bg-amber-500'}`}
          />
          <span>{conn ? conn.message : '正在检查连接…'}</span>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
        {updateInfo?.status === 'update_available' && updateInfo.latestVersion ? (
          <div
            data-testid="popup-update-banner"
            className="flex flex-col gap-2 rounded-xl border border-[var(--lh-accent)]/25 bg-[var(--lh-accent-soft)] px-3 py-2.5 text-xs text-[var(--lh-text-primary)]"
          >
            <div className="min-w-0">
              <div className="font-semibold text-[var(--lh-accent-ink)]">
                发现插件新版本 v{updateInfo.latestVersion}
              </div>
              <div className="mt-0.5 text-[var(--lh-text-secondary)]">
                下载 .zip 后直接拖入扩展管理页即可覆盖更新
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="primary"
                onPress={() => {
                  void sendRuntimeMessage({
                    type: 'popup/update-open',
                    action: 'download_and_open',
                    version: updateInfo.latestVersion,
                  });
                }}
                className="h-7 rounded-lg bg-accent px-2.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                <Download className="mr-1 size-3" />
                下载更新
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onPress={() => {
                  void sendRuntimeMessage({
                    type: 'popup/update-open',
                    action: 'release',
                    version: updateInfo.latestVersion,
                  });
                }}
                className="h-7 rounded-lg border border-[var(--lh-border-strong)] bg-[var(--lh-surface)] px-2.5 text-xs font-medium text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)] hover:text-[var(--lh-text-primary)]"
              >
                <ExternalLink className="mr-1 size-3" />
                发布页
              </Button>
            </div>
          </div>
        ) : null}

        {/* 未连接时提供直接重试与连接设置入口 */}
        {conn && !connected ? (
          <div className="flex flex-col gap-2.5 rounded-xl bg-[var(--lh-warning-soft)] px-3 py-2.5 text-xs text-[var(--lh-warning)]">
            <div className="min-w-0">
              <div className="font-semibold">尚未连接 LexHalo 客户端</div>
              <div className="mt-0.5 opacity-90">
                请在 LexHalo 客户端「浏览器与接口」中开启「允许浏览器插件连接」。
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="ghost"
                isDisabled={retrying || tabId === null}
                onPress={() => {
                  if (tabId === null) return;
                  setRetrying(true);
                  void loadState(tabId).finally(() => setRetrying(false));
                }}
                className="h-8 rounded-lg border border-amber-400/60 bg-[var(--lh-surface)] px-2.5 text-xs font-semibold text-[var(--lh-warning)] hover:bg-[var(--lh-group)] disabled:opacity-50"
              >
                <RefreshCw className="mr-1 size-3.5" />
                {retrying ? '检测中…' : '重试'}
              </Button>
              <Button
                size="sm"
                variant="primary"
                onPress={openConnectionOptions}
                className="h-8 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                <Link2 className="mr-1 size-3.5" />
                连接客户端
              </Button>
            </div>
          </div>
        ) : null}

        {feedback ? (
          <div
            role="status"
            className="rounded-xl bg-[var(--lh-warning-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--lh-warning)]"
          >
            {feedback}
          </div>
        ) : null}

        {state && !state.supported ? (
          <div className="rounded-xl bg-[var(--lh-group)] px-3 py-2.5 text-xs leading-relaxed text-[var(--lh-text-secondary)]">
            当前页面受浏览器权限限制，仅支持在普通 HTTP(S) 网页执行翻译。
          </div>
        ) : null}

        {connected && state && state.summary.providers.length === 0 ? (
          <div className="flex items-center justify-between gap-2.5 rounded-xl bg-[var(--lh-group)] px-3 py-2.5 text-xs text-[var(--lh-text-primary)]">
            <span className="min-w-0 flex-1">还没有可用的翻译服务，无法开始翻译。</span>
            <Button
              size="sm"
              variant="primary"
              onPress={openProviderSettings}
              className="h-8 shrink-0 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-fg"
            >
              配置服务
            </Button>
          </div>
        ) : null}

        <p className="m-0 text-xs text-[var(--lh-text-muted)]">本次网页使用，不修改共享默认。</p>
        <section aria-label="翻译语向" className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
          <div className="min-w-0">
            <ExtSelect
              aria-label="源语言"
              density="compact"
              variant="soft"
              selectedKey={sourceLang || 'auto'}
              onSelectionChange={setSourceLang}
              items={SOURCE_LANGUAGES}
            />
          </div>
          <div className="flex size-6 items-center justify-center text-[var(--lh-text-muted)]">
            <ArrowRight className="size-4" />
          </div>
          <div className="min-w-0">
            <ExtSelect
              aria-label="目标语言"
              density="compact"
              variant="soft"
              selectedKey={targetLang}
              onSelectionChange={setTargetLang}
              items={TARGET_LANGUAGES}
            />
          </div>
        </section>

        {/* 紧凑表单卡片：服务、分段显示模式、折叠更多选项 */}
        <section
          aria-label="本次翻译参数"
          className="divide-y divide-[var(--lh-border)] rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)]"
        >
          {/* 服务行 */}
          <div className="flex items-center gap-3 px-3 py-2">
            <span className="shrink-0 text-[13px] font-medium text-[var(--lh-text-secondary)]">
              翻译服务
            </span>
            <div className="min-w-0 flex-1">
              <ExtSelect
                aria-label="服务实例"
                density="compact"
                selectedKey={instanceId}
                onSelectionChange={setInstanceId}
                items={providerItems}
              />
            </div>
          </div>

          {/* 分段显示模式行 */}
          <div className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="shrink-0 text-[13px] font-medium text-[var(--lh-text-secondary)]">
              显示样式
            </span>
            <div
              role="group"
              aria-label="显示样式"
              className="grid h-8 w-[188px] grid-cols-2 rounded-lg bg-slate-200/80 p-0.5"
            >
              <button
                type="button"
                aria-pressed={displayMode === 'bilingual'}
                onClick={() => applyDisplayMode('bilingual')}
                className={`rounded-md text-[13px] font-medium transition-colors ${
                  displayMode === 'bilingual'
                    ? 'bg-[var(--lh-surface)] text-[var(--lh-text-primary)] shadow-xs '
                    : 'text-[var(--lh-text-secondary)] hover:text-[var(--lh-text-primary)] '
                }`}
              >
                双语对照
              </button>
              <button
                type="button"
                aria-pressed={displayMode === 'translation'}
                onClick={() => applyDisplayMode('translation')}
                className={`rounded-md text-[13px] font-medium transition-colors ${
                  displayMode === 'translation'
                    ? 'bg-[var(--lh-surface)] text-[var(--lh-text-primary)] shadow-xs '
                    : 'text-[var(--lh-text-secondary)] hover:text-[var(--lh-text-primary)] '
                }`}
              >
                仅译文
              </button>
            </div>
          </div>

          {/* 更多选项折叠触发行 */}
          <div>
            <button
              type="button"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
              className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-[13px] text-[var(--lh-text-secondary)] hover:text-[var(--lh-text-primary)]"
            >
              <span className="inline-flex shrink-0 items-center gap-1.5 font-medium">
                <Sparkles className="size-3.5 text-[var(--lh-text-muted)]" />
                专家与术语
              </span>
              <span className="ml-auto inline-flex min-w-0 items-center gap-1 text-[var(--lh-text-muted)]">
                <span className="truncate">{moreSummary}</span>
                {moreOpen ? (
                  <ChevronUp className="size-3.5" />
                ) : (
                  <ChevronDown className="size-3.5" />
                )}
              </span>
            </button>

            {moreOpen ? (
              <div className="flex flex-col gap-2.5 border-t border-slate-200/60 px-3 pt-2.5 pb-3 dark:border-slate-700/50">
                <div className="grid grid-cols-2 gap-2">
                  <ExtSelect
                    label="AI 专家"
                    density="compact"
                    selectedKey={expertId}
                    onSelectionChange={setExpertId}
                    items={expertItems}
                  />
                  <ExtSelect
                    label="页面范围"
                    density="compact"
                    selectedKey={scope}
                    onSelectionChange={(k) => setScope(k as PageScope)}
                    items={[
                      { id: 'page', label: '整页可读文本' },
                      { id: 'main', label: '仅正文区域' },
                    ]}
                  />
                </div>

                {state?.summary.glossaries.length ? (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-[var(--lh-text-secondary)]">
                      本次启用术语库
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {state.summary.glossaries.map((g) => {
                        const active = glossaryIds.includes(g.id);
                        return (
                          <button
                            key={g.id}
                            type="button"
                            onClick={() =>
                              setGlossaryIds((prev) =>
                                prev.includes(g.id)
                                  ? prev.filter((id) => id !== g.id)
                                  : [...prev, g.id],
                              )
                            }
                            className={`rounded-md border px-2 py-1 text-xs font-medium transition-colors ${
                              active
                                ? 'border-accent bg-accent text-accent-fg'
                                : 'border-[var(--lh-border)] bg-[var(--lh-surface)] text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)] '
                            }`}
                          >
                            {g.name}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                <div className="text-xs text-[var(--lh-text-muted)]">
                  仅对本次任务生效，不修改共享默认设置。
                </div>
              </div>
            ) : null}
          </div>
        </section>

        {state?.host && state.summary.prefs ? (
          <CurrentSiteBox
            host={state.host}
            prefs={state.summary.prefs}
            onSave={(next) => void savePopupPrefs(next)}
          />
        ) : null}

        {/* 独立紧凑的页面进度与站点开关 */}
        {state?.supported ? (
          <div className="flex flex-col gap-2 rounded-xl bg-slate-100/75 px-3 py-2.5">
            <div className="flex items-center justify-between gap-2 text-xs text-[var(--lh-text-secondary)]">
              <span>
                {measure
                  ? `预计 ${measure.segments} 段 / ${measure.chars} 字符${
                      measure.truncated ? '（超限截断）' : ''
                    }`
                  : '正在统计页面段落…'}
              </span>
              {progress && progress.state !== 'idle' ? (
                <span className="font-semibold text-[var(--lh-text-primary)]">
                  已译 {progress.translated} · 失败 {progress.failed} · 待处理{' '}
                  {Math.max(0, progress.total - progress.translated - progress.failed)}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-col gap-2 border-t border-[var(--lh-border)] bg-[var(--lh-surface)] px-4 py-3">
        <Button
          variant="primary"
          size="sm"
          isDisabled={!connected || !state?.supported || busy}
          onPress={() => void handleStartPage()}
          className="h-11 w-full rounded-xl bg-accent text-sm font-semibold text-accent-fg shadow-2xs hover:bg-accent-hover disabled:opacity-50"
        >
          {busy ? '正在启动…' : '翻译当前网页'}
        </Button>
        <div className="grid grid-cols-2 overflow-hidden rounded-xl border border-[var(--lh-border-strong)] bg-[var(--lh-surface-2)]">
          <button
            type="button"
            disabled={!isRunning}
            onClick={() => void handleStopPage()}
            className="inline-flex h-9 cursor-pointer items-center justify-center gap-1.5 text-[13px] font-medium text-[var(--lh-text-primary)] hover:bg-[var(--lh-group)] disabled:cursor-not-allowed disabled:text-[var(--lh-text-muted)]"
          >
            <span className="size-2.5 rounded-[2px] bg-current" />
            停止翻译
          </button>
          <button
            type="button"
            disabled={!canRestore}
            onClick={() => void handleRestorePage()}
            className="inline-flex h-9 cursor-pointer items-center justify-center gap-1.5 border-l border-[var(--lh-border)] text-[13px] font-medium text-[var(--lh-text-primary)] hover:bg-[var(--lh-group)] disabled:cursor-not-allowed disabled:text-[var(--lh-text-muted)]"
          >
            <RotateCcw className="size-3.5" />
            恢复原文
          </button>
        </div>
        {progress && progress.failed > 0 && !isRunning ? (
          <button
            type="button"
            onClick={() => void handleRetryFailed()}
            className="h-9 cursor-pointer rounded-xl border border-[var(--lh-border-strong)] text-[13px] font-medium text-[var(--lh-text-primary)] hover:bg-[var(--lh-group)]"
          >
            仅重试失败段
          </button>
        ) : null}
        <button
          type="button"
          onClick={handleOpenSidePanel}
          className="inline-flex h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface-2)] text-[13px] font-medium text-[var(--lh-text-primary)] hover:border-[var(--lh-border-strong)] hover:bg-[var(--lh-group)]"
        >
          <FileText className="size-3.5 shrink-0 text-[var(--lh-text-secondary)]" />
          文本与文档翻译
        </button>
      </div>

      {/* 底部轻工具条 */}
      <footer className="flex items-center justify-between border-t border-[var(--lh-border)] bg-[var(--lh-rail)] px-4 py-2 text-[13px] text-[var(--lh-text-secondary)]">
        <button
          type="button"
          onClick={openSiteSettings}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1 py-1 font-medium text-[var(--lh-text-primary)] hover:bg-[var(--lh-group)]"
        >
          <Globe className="size-3.5 shrink-0 text-[var(--lh-text-muted)]" />
          当前站点设置
        </button>
        <Button
          size="sm"
          variant="ghost"
          onPress={openOptions}
          className="h-7 rounded-lg px-2.5 text-xs font-semibold text-[var(--lh-text-primary)] hover:bg-[var(--lh-group)]"
        >
          <Settings className="mr-1 size-3.5" />
          插件设置
        </Button>
      </footer>
    </div>
  );
}
