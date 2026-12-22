import {
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  ArrowLeftRight,
  Check,
  Copy,
  Download,
  FileText,
  Link2,
  RefreshCw,
  RotateCw,
  Settings,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import type { SideParagraph, SideSession } from '../background/sidepanel';
import {
  extractDocument,
  formatBilingualMarkdown,
  formatTranslationText,
  limitDocument,
  MAX_DOCUMENT_BYTES,
} from '../shared/document-text';
import { SOURCE_LANGUAGES, TARGET_LANGUAGES } from '../shared/languages';
import type { Reply, SummaryState, TaskOverrides } from '../shared/messages';
import { ExtSelect, sendRuntimeMessage, useThemeEffect } from '../ui/controls';

type TranslateViewMode = 'edit' | 'bilingual' | 'translation';

const TARGET_LANG_IDS = new Set(TARGET_LANGUAGES.map((item) => item.id));
const SOURCE_LANG_IDS = new Set(SOURCE_LANGUAGES.map((item) => item.id));

const SECONDARY_BTN =
  'inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-[var(--lh-border-strong)] bg-[var(--lh-surface)] px-3 text-xs font-medium text-[var(--lh-text-primary)] transition-colors hover:bg-[var(--lh-group)] disabled:cursor-not-allowed disabled:opacity-45';

const PRIMARY_BTN =
  'inline-flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-[var(--lh-accent)] px-4 text-[13px] font-semibold text-[var(--lh-accent-fg)] transition-colors hover:bg-[var(--lh-accent-hover)] disabled:cursor-not-allowed disabled:opacity-45';

function sanitizeBaseName(raw: string | undefined): string {
  const stem = (raw ?? 'LexHalo-文档')
    .replace(/\.[^/.\\]+$/, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .trim();
  return stem || 'LexHalo-文档';
}

function downloadTextFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function SidePanelApp() {
  const [session, setSession] = useState<SideSession>({
    source: 'manual',
    text: '',
    result: '',
    status: 'idle',
    notice: '',
    epoch: 0,
  });
  const [draft, setDraft] = useState('');
  const [summary, setSummary] = useState<SummaryState | null>(null);
  const [overrides, setOverrides] = useState<TaskOverrides>({
    sourceLang: 'auto',
    targetLang: 'zh-CN',
  });
  const [viewMode, setViewMode] = useState<TranslateViewMode>('edit');
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [importing, setImporting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const epochRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useThemeEffect(summary?.prefs.theme ?? 'system');

  const applyState = useCallback((res: Reply<{ session: SideSession; summary: SummaryState }>) => {
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setError(null);
    setSession(res.session);
    setSummary(res.summary);
    const epochChanged = res.session.epoch !== epochRef.current;
    setDraft((current) => {
      if (epochChanged) {
        epochRef.current = res.session.epoch;
        return res.session.text;
      }
      return current && current !== res.session.text ? current : res.session.text;
    });
    if (epochChanged) {
      setCopied(false);
      if (res.session.source === 'document') {
        setViewMode('bilingual');
      } else if (res.session.source === 'manual' && !res.session.paragraphs?.length) {
        setViewMode('edit');
      }
    }
    setOverrides((current) => {
      const providers = res.summary.providers;
      const hasCurrentProvider = Boolean(
        current.instanceId && providers.some((item) => item.id === current.instanceId),
      );
      const nextInstanceId = hasCurrentProvider
        ? current.instanceId
        : res.summary.defaults.instanceId || providers[0]?.id || '';
      const hasCurrentExpert = Boolean(
        current.expertId && res.summary.experts.some((item) => item.id === current.expertId),
      );
      const nextExpertId =
        current.expertId === ''
          ? ''
          : hasCurrentExpert
            ? current.expertId
            : res.summary.defaults.expertId || '';
      const validGlossaries = (current.glossaryIds ?? []).filter((id) =>
        res.summary.glossaries.some((item) => item.id === id),
      );
      return {
        ...current,
        sourceLang: current.sourceLang || res.summary.defaults.sourceLang || 'auto',
        targetLang: current.targetLang || res.summary.defaults.targetLang || 'zh-CN',
        ...(nextInstanceId ? { instanceId: nextInstanceId } : {}),
        ...(nextExpertId ? { expertId: nextExpertId } : {}),
        ...(validGlossaries.length > 0 ? { glossaryIds: validGlossaries } : {}),
      };
    });
  }, []);

  const refreshState = useCallback(
    async (refresh = false) => {
      if (refresh) setRefreshing(true);
      try {
        const res = await sendRuntimeMessage<{ session: SideSession; summary: SummaryState }>({
          type: 'sidepanel/state',
          ...(refresh ? { refresh: true } : {}),
        });
        applyState(res);
      } finally {
        if (refresh) setRefreshing(false);
      }
    },
    [applyState],
  );

  useEffect(() => {
    let active = true;
    void sendRuntimeMessage<{ session: SideSession; summary: SummaryState }>({
      type: 'sidepanel/state',
      refresh: true,
    }).then((res) => {
      if (active) applyState(res);
    });
    return () => {
      active = false;
    };
  }, [applyState]);

  useEffect(() => {
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      const isDocChange = area === 'session' && Boolean(changes.lexhaloDocumentEpoch);
      const isPrefsChange =
        area === 'local' && Object.keys(changes).some((k) => k.toLowerCase().includes('prefs'));
      if (!isDocChange && !isPrefsChange) return;
      void refreshState(isPrefsChange);
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, [refreshState]);

  useEffect(() => {
    const onFocus = () => {
      if (summary?.connection.phase !== 'connected') {
        void refreshState(true);
      }
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [summary?.connection.phase, refreshState]);

  useEffect(() => {
    if (session.status !== 'running') return;
    const timer = window.setInterval(() => {
      void refreshState(false);
    }, 800);
    return () => window.clearInterval(timer);
  }, [session.status, refreshState]);

  const translate = useCallback(
    async (overridePatch?: TaskOverrides) => {
      const effectiveOverrides = overridePatch ?? overrides;
      setError(null);
      setCopied(false);
      const directPayload = {
        type: 'sidepanel/translate' as const,
        text: draft,
        overrides: effectiveOverrides,
      };
      const serializedBytes = new TextEncoder().encode(JSON.stringify(directPayload)).byteLength;
      const payload =
        serializedBytes > 180 * 1024
          ? await chrome.storage.session.set({ lexhaloDraft: draft }).then(() => ({
              type: 'sidepanel/translate' as const,
              stored: true,
              overrides: effectiveOverrides,
            }))
          : directPayload;
      const res = await sendRuntimeMessage<{ session: SideSession; summary?: SummaryState }>(
        payload,
      );
      if (!res.ok) {
        setError(res.message);
        return;
      }
      setSession(res.session);
      if (res.summary) setSummary(res.summary);
      if ((res.session.paragraphs?.length ?? 0) > 1 || res.session.source === 'document') {
        setViewMode('bilingual');
      }
    },
    [draft, overrides],
  );

  const handleStop = async () => {
    setError(null);
    await sendRuntimeMessage({ type: 'sidepanel/stop' });
    await refreshState(false);
  };

  const handleRetryFailed = async () => {
    setError(null);
    const res = await sendRuntimeMessage<{ session: SideSession; summary: SummaryState }>({
      type: 'sidepanel/retry-failed',
      overrides,
    });
    applyState(res);
  };

  const handleProviderChange = (nextInstanceId: string) => {
    const nextOverrides: TaskOverrides = { ...overrides, instanceId: nextInstanceId };
    setOverrides(nextOverrides);
    const shouldRetranslate =
      Boolean(nextInstanceId) &&
      connected &&
      Boolean(draft.trim()) &&
      session.status !== 'running' &&
      (session.status === 'done' || session.status === 'error' || hasTranslatedOutput);
    if (shouldRetranslate) {
      void translate(nextOverrides);
    }
  };

  const handleSwapLanguages = () => {
    const src = overrides.sourceLang || 'auto';
    const tgt = overrides.targetLang || 'zh-CN';
    if (src === 'auto' || !TARGET_LANG_IDS.has(src) || !SOURCE_LANG_IDS.has(tgt)) return;
    setOverrides((current) => ({ ...current, sourceLang: tgt, targetLang: src }));
  };

  const importFile = async (file: File) => {
    setError(null);
    setCopied(false);
    if (file.size > MAX_DOCUMENT_BYTES) {
      setError('文件大小超过 10MB 上限，请拆分后再导入');
      return;
    }
    setImporting(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let extracted: string;
      try {
        extracted = await extractDocument(file.name, bytes);
      } catch (parseError) {
        const message = parseError instanceof Error ? parseError.message : '无法读取所选文档';
        if (file.name.toLowerCase().endsWith('.pdf') && message.includes('没有可提取的文字')) {
          throw new Error(
            '未提取到文本层；若为扫描版 PDF，请使用客户端截图 OCR 或网页图片右键 OCR',
            { cause: parseError },
          );
        }
        throw parseError;
      }
      const limited = limitDocument(extracted);
      const directPayload = {
        type: 'sidepanel/load-file' as const,
        title: file.name,
        text: limited.text,
        truncated: limited.truncated,
      };
      const serializedBytes = new TextEncoder().encode(JSON.stringify(directPayload)).byteLength;
      const payload =
        serializedBytes > 180 * 1024
          ? await chrome.storage.session.set({ lexhaloDocument: limited.text }).then(() => ({
              type: 'sidepanel/load-file' as const,
              title: file.name,
              stored: true,
              truncated: limited.truncated,
            }))
          : directPayload;
      const res = await sendRuntimeMessage<{ session: SideSession; summary: SummaryState }>(
        payload,
      );
      applyState(res);
      if (res.ok) setViewMode('bilingual');
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取文档失败');
    } finally {
      setImporting(false);
    }
  };

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    await importFile(file);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (importing || session.status === 'running') return;
    const file = event.dataTransfer.files?.[0];
    if (file) void importFile(file);
  };

  const handleDraftKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      if (connected && draft.trim() && session.status !== 'running') {
        void translate();
      }
    }
  };

  const openOptions = (section?: 'connection' | 'providers') => {
    void sendRuntimeMessage({
      type: 'sidepanel/open-options',
      ...(section ? { section } : {}),
    });
  };

  const connected = summary?.connection.phase === 'connected';
  const providers = summary?.providers ?? [];
  const paragraphs: SideParagraph[] = session.paragraphs ?? [];
  const hasFailed = paragraphs.some((item) => item.status === 'error');
  const hasTranslatedOutput =
    Boolean(session.result.trim()) ||
    paragraphs.some((item) => item.status === 'done' && item.translation.trim().length > 0);
  const progressText =
    typeof session.totalChunks === 'number' && session.totalChunks > 1
      ? `${session.completedChunks ?? 0}/${session.totalChunks} 段`
      : null;

  const selectedProviderId = overrides.instanceId ?? '';
  const selectedProvider = providers.find((item) => item.id === selectedProviderId);
  const displayedProviderName = session.providerName || selectedProvider?.name || '';

  const providerItems =
    providers.length > 0
      ? providers.map((item) => ({
          id: item.id,
          label: item.isDefault ? `${item.name}（首选）` : item.name,
        }))
      : [
          {
            id: '',
            label: connected ? '未配置可用服务' : '请先连接客户端',
            isDisabled: true,
          },
        ];

  const expertItems = [
    { id: '', label: '不使用专家' },
    ...(summary?.experts ?? []).map((item) => ({ id: item.id, label: item.name })),
  ];

  const glossaryItems = [
    { id: '', label: '不使用术语库' },
    ...(summary?.glossaries ?? []).map((item) => ({ id: item.id, label: item.name })),
  ];

  const canSwap =
    (overrides.sourceLang || 'auto') !== 'auto' &&
    TARGET_LANG_IDS.has(overrides.sourceLang || '') &&
    SOURCE_LANG_IDS.has(overrides.targetLang || 'zh-CN');

  const exportPairs =
    paragraphs.length > 0
      ? paragraphs.map((item) => ({ source: item.source, translation: item.translation }))
      : draft.trim()
        ? [{ source: draft.trim(), translation: session.result }]
        : [];

  const isRunning = session.status === 'running';
  const showStructuredBar = paragraphs.length > 0 || session.source === 'document';
  const showBilingual = viewMode === 'bilingual' && paragraphs.length > 0;
  const showTranslationOnly = viewMode === 'translation' && paragraphs.length > 0;

  return (
    <div className="flex min-h-screen flex-col bg-[var(--lh-bg)] text-[13px] leading-5 text-[var(--lh-text-primary)] lg:h-screen lg:overflow-hidden">
      <input
        ref={fileInputRef}
        type="file"
        accept=".txt,.md,.markdown,.csv,.json,.srt,.vtt,.log,.html,.htm,.docx,.epub,.pdf"
        className="hidden"
        onChange={(event) => void handleImportFile(event)}
      />

      <header className="shrink-0 border-b border-[var(--lh-border)] bg-[var(--lh-surface)]">
        <div className="mx-auto flex w-full max-w-[1360px] flex-wrap items-center justify-between gap-3 px-6 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <img src="/icons/24x24.png" alt="" className="size-7 shrink-0 rounded-lg" />
            <div className="min-w-0">
              <h1 className="m-0 text-[15px] font-semibold leading-5 text-[var(--lh-text-primary)]">
                LexHalo 文本与文档翻译
              </h1>
              <p className="m-0 mt-0.5 truncate text-xs text-[var(--lh-text-muted)]">
                {session.docTitle ? `${session.docTitle} · ` : ''}
                {session.notice || '内容仅保留在本次浏览器会话中'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span
              data-testid="translate-connection-status"
              className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium ${
                connected
                  ? 'bg-[var(--lh-success-soft)] text-[var(--lh-success)]'
                  : 'bg-[var(--lh-warning-soft)] text-[var(--lh-warning)]'
              }`}
            >
              <span
                className={`size-1.5 shrink-0 rounded-full ${connected ? 'bg-emerald-500' : 'bg-amber-500'}`}
              />
              {connected ? '桌面端已连接' : '桌面端未连接'}
            </span>
            <button
              type="button"
              title="刷新连接与服务列表"
              aria-label="刷新连接与服务列表"
              disabled={refreshing}
              onClick={() => void refreshState(true)}
              className={`${SECONDARY_BTN} px-2.5`}
            >
              <RefreshCw className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            </button>
            {summary && !connected ? (
              <button
                type="button"
                onClick={() => openOptions('connection')}
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--lh-accent)] px-3 text-xs font-semibold text-[var(--lh-accent-fg)] hover:bg-[var(--lh-accent-hover)]"
              >
                <Link2 className="size-3.5" />
                连接客户端
              </button>
            ) : null}
            <button
              type="button"
              disabled={importing || isRunning}
              onClick={() => fileInputRef.current?.click()}
              className={SECONDARY_BTN}
            >
              <Upload className="size-3.5" />
              {importing ? '读取中…' : '导入文档'}
            </button>
            <button type="button" onClick={() => openOptions()} className={SECONDARY_BTN}>
              <Settings className="size-3.5" />
              插件设置
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex min-h-0 w-full max-w-[1360px] flex-1 flex-col gap-3.5 px-6 py-4">
        {summary && !connected ? (
          <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300/70 bg-amber-50/90 px-4 py-3 text-xs text-amber-950 dark:border-amber-700/50 dark:bg-amber-950/40 dark:text-amber-200">
            <div className="min-w-0 flex-1">
              <div className="font-semibold">尚未连接 LexHalo 客户端</div>
              <div className="mt-0.5 text-amber-800/90 dark:text-amber-300/90">
                {summary.connection.message ||
                  '请启动桌面客户端并在「浏览器与接口」中开启「允许浏览器插件连接」。'}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void refreshState(true)}
                className={SECONDARY_BTN}
              >
                重新检测
              </button>
              <button
                type="button"
                onClick={() => openOptions('connection')}
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--lh-accent)] px-3 text-xs font-semibold text-[var(--lh-accent-fg)] hover:bg-[var(--lh-accent-hover)]"
              >
                <Link2 className="size-3.5" />
                去连接客户端
              </button>
            </div>
          </section>
        ) : connected && providers.length === 0 ? (
          <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] px-4 py-3 text-xs text-[var(--lh-text-secondary)]">
            <span>客户端暂无已启用的翻译服务，配置并启用后即可开始翻译。</span>
            <button
              type="button"
              onClick={() => openOptions('providers')}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--lh-accent)] px-3 text-xs font-semibold text-[var(--lh-accent-fg)] hover:bg-[var(--lh-accent-hover)]"
            >
              配置服务
            </button>
          </section>
        ) : null}

        {session.pendingCloudOcr ? (
          <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50/80 px-4 py-3 dark:border-amber-700/60 dark:bg-amber-950/35">
            <p className="m-0 text-xs leading-5 text-amber-900 dark:text-amber-200">
              客户端当前配置为云端 OCR，确认后才会上传本次选中的单张图片进行文字识别。
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  void sendRuntimeMessage<{ session: SideSession; summary: SummaryState }>({
                    type: 'sidepanel/confirm-image-ocr',
                  }).then(applyState)
                }
                className="inline-flex h-8 cursor-pointer items-center rounded-lg bg-[var(--lh-accent)] px-3 text-xs font-semibold text-[var(--lh-accent-fg)] hover:bg-[var(--lh-accent-hover)]"
              >
                确认上传识别
              </button>
              <button
                type="button"
                onClick={() =>
                  void sendRuntimeMessage<{ session: SideSession; summary: SummaryState }>({
                    type: 'sidepanel/cancel-image-ocr',
                  }).then(applyState)
                }
                className={SECONDARY_BTN}
              >
                取消
              </button>
            </div>
          </section>
        ) : null}

        <section
          aria-label="翻译参数与服务切换"
          className="flex shrink-0 flex-col gap-3 rounded-2xl border border-[var(--lh-border)] bg-[var(--lh-surface)] px-4 py-3"
        >
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex items-end gap-2">
              <div className="w-[144px]">
                <ExtSelect
                  label="原文语言"
                  density="compact"
                  selectedKey={overrides.sourceLang || 'auto'}
                  onSelectionChange={(sourceLang) =>
                    setOverrides((current) => ({ ...current, sourceLang }))
                  }
                  items={SOURCE_LANGUAGES}
                />
              </div>
              <button
                type="button"
                title={canSwap ? '互换原文与目标语言' : '自动检测不支持互换'}
                aria-label="互换原文与目标语言"
                disabled={!canSwap}
                onClick={handleSwapLanguages}
                className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-[10px] border border-[var(--lh-border-strong)] bg-[var(--lh-surface-2)] text-[var(--lh-text-secondary)] transition-colors hover:bg-[var(--lh-group)] hover:text-[var(--lh-text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ArrowLeftRight className="size-3.5" />
              </button>
              <div className="w-[144px]">
                <ExtSelect
                  label="目标语言"
                  density="compact"
                  selectedKey={overrides.targetLang || 'zh-CN'}
                  onSelectionChange={(targetLang) =>
                    setOverrides((current) => ({ ...current, targetLang }))
                  }
                  items={TARGET_LANGUAGES}
                />
              </div>
            </div>

            <div className="mb-1 hidden h-7 w-px bg-[var(--lh-border)] md:block" />

            <div className="min-w-[180px] flex-1 max-w-[260px]">
              <ExtSelect
                label="翻译服务"
                density="compact"
                isDisabled={!connected || providers.length === 0}
                selectedKey={selectedProviderId}
                onSelectionChange={handleProviderChange}
                items={providerItems}
              />
            </div>

            <div className="min-w-[160px] flex-1 max-w-[220px]">
              <ExtSelect
                label="AI 专家"
                density="compact"
                isDisabled={!connected}
                selectedKey={overrides.expertId ?? ''}
                onSelectionChange={(expertId) =>
                  setOverrides((current) => {
                    const next = { ...current };
                    if (expertId) next.expertId = expertId;
                    else next.expertId = '';
                    return next;
                  })
                }
                items={expertItems}
              />
            </div>

            <div className="min-w-[160px] flex-1 max-w-[220px]">
              <ExtSelect
                label="术语库"
                density="compact"
                isDisabled={!connected}
                selectedKey={overrides.glossaryIds?.[0] ?? ''}
                onSelectionChange={(glossaryId) =>
                  setOverrides((current) => {
                    const next = { ...current };
                    if (glossaryId) next.glossaryIds = [glossaryId];
                    else delete next.glossaryIds;
                    return next;
                  })
                }
                items={glossaryItems}
              />
            </div>
          </div>

          {connected && providers.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--lh-border)] pt-2.5">
              <span className="mr-1 text-xs font-medium text-[var(--lh-text-muted)]">
                快速切换服务
              </span>
              {providers.map((item) => {
                const active = item.id === selectedProviderId;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={active}
                    disabled={isRunning}
                    onClick={() => handleProviderChange(item.id)}
                    className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border px-2.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                      active
                        ? 'border-[var(--lh-accent)] bg-[var(--lh-accent)] text-[var(--lh-accent-fg)]'
                        : 'border-[var(--lh-border)] bg-[var(--lh-surface-2)] text-[var(--lh-text-secondary)] hover:border-[var(--lh-border-strong)] hover:text-[var(--lh-text-primary)]'
                    }`}
                  >
                    <span>{item.name}</span>
                    {item.isDefault ? (
                      <span
                        className={`text-[10px] ${
                          active ? 'opacity-80' : 'text-[var(--lh-text-muted)]'
                        }`}
                      >
                        首选
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}
        </section>

        {session.status === 'interrupted' ? (
          <p className="m-0 rounded-xl border border-amber-300/60 bg-amber-50/80 px-3.5 py-2 text-xs text-amber-800 dark:border-amber-700/50 dark:bg-amber-950/35 dark:text-amber-200">
            浏览器已重新启动，未完成的翻译任务已中断。
          </p>
        ) : null}
        {error ? (
          <p
            role="alert"
            className="m-0 rounded-xl border border-rose-300/70 bg-rose-50/85 px-3.5 py-2 text-xs text-rose-700 dark:border-rose-800/60 dark:bg-rose-950/35 dark:text-rose-200"
          >
            {error}
          </p>
        ) : null}

        {showStructuredBar ? (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] px-3.5 py-2">
            <div className="flex flex-wrap items-center gap-2.5">
              <div
                role="tablist"
                aria-label="视图模式"
                className="inline-flex rounded-lg bg-[var(--lh-group)] p-0.5"
              >
                {(
                  [
                    { id: 'bilingual', label: '双语对照' },
                    { id: 'translation', label: '仅译文' },
                    { id: 'edit', label: '编辑原文' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={viewMode === tab.id}
                    onClick={() => setViewMode(tab.id)}
                    className={`h-7 cursor-pointer rounded-md px-3 text-xs font-medium transition-colors ${
                      viewMode === tab.id
                        ? 'bg-[var(--lh-surface)] text-[var(--lh-text-primary)] shadow-2xs'
                        : 'text-[var(--lh-text-secondary)] hover:text-[var(--lh-text-primary)]'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              {progressText ? (
                <span className="rounded-md bg-[var(--lh-surface-2)] px-2 py-0.5 text-xs font-medium text-[var(--lh-text-secondary)]">
                  {progressText}
                </span>
              ) : null}
              {displayedProviderName ? (
                <span className="rounded-md bg-[var(--lh-accent-soft)] px-2 py-0.5 text-xs font-medium text-[var(--lh-accent)]">
                  {displayedProviderName}
                </span>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {isRunning ? (
                <button type="button" onClick={() => void handleStop()} className={SECONDARY_BTN}>
                  <Square className="size-3" />
                  停止
                </button>
              ) : hasFailed ? (
                <button
                  type="button"
                  disabled={!connected}
                  onClick={() => void handleRetryFailed()}
                  className={SECONDARY_BTN}
                >
                  <RotateCw className="size-3.5" />
                  重试失败段
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!connected || !draft.trim()}
                  onClick={() => void translate()}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--lh-accent)] px-3 text-xs font-semibold text-[var(--lh-accent-fg)] hover:bg-[var(--lh-accent-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {hasTranslatedOutput ? '重新翻译' : '开始翻译'}
                </button>
              )}
              <button
                type="button"
                disabled={!hasTranslatedOutput}
                onClick={() => {
                  const name = `${sanitizeBaseName(session.docTitle)}.bilingual.md`;
                  downloadTextFile(
                    name,
                    formatBilingualMarkdown(session.docTitle || '文档双语阅读', exportPairs),
                  );
                }}
                className={SECONDARY_BTN}
              >
                <Download className="size-3.5" />
                导出双语 MD
              </button>
              <button
                type="button"
                disabled={!hasTranslatedOutput}
                onClick={() => {
                  const name = `${sanitizeBaseName(session.docTitle)}.translated.txt`;
                  downloadTextFile(name, formatTranslationText(exportPairs));
                }}
                className={SECONDARY_BTN}
              >
                <Download className="size-3.5" />
                导出译文 TXT
              </button>
              <button
                type="button"
                disabled={!hasTranslatedOutput}
                onClick={() => {
                  void navigator.clipboard
                    ?.writeText(session.result || formatTranslationText(exportPairs))
                    .then(() => setCopied(true));
                }}
                className={SECONDARY_BTN}
              >
                {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                {copied ? '已复制' : '复制译文'}
              </button>
            </div>
          </div>
        ) : null}

        {showBilingual ? (
          <section className="flex min-h-[320px] flex-1 flex-col gap-3 overflow-y-auto pr-0.5">
            {paragraphs.map((item) => (
              <article
                key={item.index}
                className="grid grid-cols-1 divide-y divide-[var(--lh-border)] overflow-hidden rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] md:grid-cols-2 md:divide-x md:divide-y-0"
              >
                <div className="p-4">
                  <p className="m-0 whitespace-pre-wrap text-[14px] leading-7 text-[var(--lh-text-primary)]">
                    {item.source}
                  </p>
                </div>
                <div className="bg-[var(--lh-surface-2)]/65 p-4">
                  {item.status === 'done' ? (
                    <p className="m-0 whitespace-pre-wrap text-[14px] leading-7 text-[var(--lh-text-primary)]">
                      {item.translation}
                    </p>
                  ) : item.status === 'error' ? (
                    <p className="m-0 text-xs text-rose-700 dark:text-rose-300">
                      {item.error || '该段翻译失败'}
                    </p>
                  ) : item.status === 'running' ? (
                    <p className="m-0 text-xs text-[var(--lh-text-muted)]">翻译中…</p>
                  ) : (
                    <p className="m-0 text-xs text-[var(--lh-text-muted)]">等待翻译</p>
                  )}
                </div>
              </article>
            ))}
          </section>
        ) : showTranslationOnly ? (
          <section className="flex min-h-[320px] flex-1 flex-col gap-3 overflow-y-auto rounded-2xl border border-[var(--lh-border)] bg-[var(--lh-surface)] p-6">
            {hasTranslatedOutput ? (
              paragraphs
                .filter((item) => item.status === 'done' && item.translation.trim())
                .map((item) => (
                  <p
                    key={item.index}
                    className="m-0 whitespace-pre-wrap text-[14px] leading-7 text-[var(--lh-text-primary)]"
                  >
                    {item.translation}
                  </p>
                ))
            ) : (
              <span className="text-sm text-[var(--lh-text-muted)]">译文会显示在这里</span>
            )}
          </section>
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-2">
            <section
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={handleDrop}
              className={`flex min-h-[320px] flex-col overflow-hidden rounded-2xl border bg-[var(--lh-surface)] transition-colors ${
                dragging
                  ? 'border-[var(--lh-accent)] ring-2 ring-[var(--lh-accent)]/20'
                  : 'border-[var(--lh-border)]'
              }`}
            >
              <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--lh-border)] px-4">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-[var(--lh-text-primary)]">原文</span>
                  <span className="text-xs text-[var(--lh-text-muted)]">{draft.length} 字</span>
                </div>
                <div className="flex items-center gap-1.5">
                  {draft ? (
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => {
                        setDraft('');
                        setCopied(false);
                        setError(null);
                      }}
                      className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)] hover:text-[var(--lh-text-primary)] disabled:opacity-45"
                    >
                      <Trash2 className="size-3.5" />
                      清空
                    </button>
                  ) : null}
                </div>
              </div>

              <textarea
                aria-label="原文"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={handleDraftKeyDown}
                placeholder="输入或粘贴要翻译的文本，也可拖放 TXT / MD / DOCX / EPUB / PDF 文档到此处"
                className="min-h-[200px] flex-1 resize-none border-0 bg-transparent px-4 py-3 text-[14px] leading-7 text-[var(--lh-text-primary)] placeholder:text-[var(--lh-text-muted)] focus:outline-none"
              />

              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--lh-border)] bg-[var(--lh-surface-2)] px-4 py-2.5">
                <span className="inline-flex items-center gap-1.5 text-xs text-[var(--lh-text-muted)]">
                  <FileText className="size-3.5 shrink-0" />
                  Ctrl / ⌘ + Enter 快速翻译
                </span>
                <div className="flex items-center gap-2">
                  {isRunning ? (
                    <button
                      type="button"
                      onClick={() => void handleStop()}
                      className={SECONDARY_BTN}
                    >
                      <Square className="size-3" />
                      停止
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={!connected || isRunning || !draft.trim()}
                    onClick={() => void translate()}
                    className={PRIMARY_BTN}
                  >
                    {isRunning ? '翻译中…' : '翻译'}
                  </button>
                </div>
              </div>
            </section>

            <section className="flex min-h-[320px] flex-col overflow-hidden rounded-2xl border border-[var(--lh-border)] bg-[var(--lh-surface)]">
              <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--lh-border)] px-4">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="text-sm font-semibold text-[var(--lh-text-primary)]">译文</span>
                  {displayedProviderName ? (
                    <span className="truncate rounded-md bg-[var(--lh-accent-soft)] px-2 py-0.5 text-xs font-medium text-[var(--lh-accent)]">
                      {displayedProviderName}
                    </span>
                  ) : null}
                  {progressText ? (
                    <span className="rounded-md bg-[var(--lh-surface-2)] px-2 py-0.5 text-xs text-[var(--lh-text-secondary)]">
                      {progressText}
                    </span>
                  ) : null}
                </div>

                <div className="flex items-center gap-1.5">
                  {hasFailed ? (
                    <button
                      type="button"
                      disabled={!connected || isRunning}
                      onClick={() => void handleRetryFailed()}
                      className={SECONDARY_BTN}
                    >
                      <RotateCw className="size-3.5" />
                      重试失败段
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={!connected || !draft.trim() || isRunning}
                      onClick={() => void translate()}
                      className={SECONDARY_BTN}
                    >
                      <RotateCw className="size-3.5" />
                      重试
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={!hasTranslatedOutput}
                    onClick={() => {
                      void navigator.clipboard
                        ?.writeText(session.result)
                        .then(() => setCopied(true));
                    }}
                    className={SECONDARY_BTN}
                  >
                    {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    {copied ? '已复制' : '复制译文'}
                  </button>
                </div>
              </div>

              <div className="min-h-[200px] flex-1 overflow-y-auto px-4 py-3">
                {isRunning && !session.result ? (
                  <p className="m-0 text-sm text-[var(--lh-text-muted)]">
                    正在使用 {displayedProviderName || '翻译服务'} 翻译…
                  </p>
                ) : session.result ? (
                  <div className="whitespace-pre-wrap text-[14px] leading-7 text-[var(--lh-text-primary)]">
                    {session.result}
                  </div>
                ) : (
                  <p className="m-0 text-sm text-[var(--lh-text-muted)]">译文会显示在这里</p>
                )}
              </div>
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
