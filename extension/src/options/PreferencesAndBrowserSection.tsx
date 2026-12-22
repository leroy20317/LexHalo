import { useEffect, useRef, useState } from 'react';
import { Button } from '@heroui/react';
import type { BrowserSettingsPatch, JsonObject } from '../shared/contract';
import { TARGET_LANGUAGES } from '../shared/languages';
import type { BrowserPrefs, DisplayMode, PageScope, SiteRule, ThemeMode } from '../shared/messages';
import {
  ExtAlignedAction,
  ExtSelect,
  ExtSwitch,
  ExtTextField,
  sendRuntimeMessage,
} from '../ui/controls';
import {
  FloatStage,
  GeneralStage,
  HoverStage,
  InputStage,
  InteractionStage,
  SubtitleStage,
} from './scenes';
import { type SharedPreferencesDraft, createMutationId, preferencesFromSnapshot } from './types';

export interface SharedPreferencesSectionProps {
  translatePrefs: JsonObject;
  scenePrefs: JsonObject;
  providers: JsonObject[];
  experts: JsonObject[];
  glossaries: JsonObject[];
  canWrite: boolean;
  onPatch: (patch: BrowserSettingsPatch) => Promise<{ ok: boolean; message?: string }>;
  onDirtyChange: (dirty: boolean) => void;
}

export function SharedPreferencesSection({
  translatePrefs,
  scenePrefs,
  providers,
  experts,
  glossaries,
  canWrite,
  onPatch,
  onDirtyChange,
}: SharedPreferencesSectionProps) {
  const [localDraft, setLocalDraft] = useState<SharedPreferencesDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const draft = localDraft ?? preferencesFromSnapshot(translatePrefs, scenePrefs);
  const dirty = localDraft !== null;

  const update = (updater: (prev: SharedPreferencesDraft) => SharedPreferencesDraft) => {
    setLocalDraft((prev) => updater(prev ?? preferencesFromSnapshot(translatePrefs, scenePrefs)));
    onDirtyChange(true);
    setFeedback(null);
    setError(null);
  };

  const handleDiscard = () => {
    setLocalDraft(null);
    onDirtyChange(false);
    setError(null);
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setFeedback(null);
    const res = await onPatch({
      mutationId: createMutationId('prefs_set'),
      kind: 'preferences',
      operation: 'set',
      value: {
        translatePrefs: {
          autoDetectSource: draft.autoDetectSource,
          primaryTargetLang: draft.primaryTargetLang,
          secondaryTargetLang: draft.secondaryTargetLang,
          selectionTranslate: draft.selectionTranslate,
          cleanLineBreaks: draft.cleanLineBreaks,
          autoCopyTranslation: draft.autoCopyTranslation,
        },
        scenePrefs: {
          defaultExpertId: draft.defaultExpertId || null,
          defaultGlossaryIds: draft.defaultGlossaryIds,
          selectionInstanceIds: draft.selectionInstanceIds.length
            ? draft.selectionInstanceIds
            : null,
        },
      },
    });
    setSaving(false);
    if (!res.ok) {
      setError(res.message ?? '保存共享偏好失败');
      return;
    }
    setLocalDraft(null);
    onDirtyChange(false);
    setFeedback('共享默认偏好已保存并同步至客户端');
  };

  const expertItems = [
    { id: '', label: '不指定默认专家' },
    ...experts
      .filter((e) => typeof e.id === 'string' && e.enabled !== false)
      .map((e) => ({ id: String(e.id), label: String(e.name || e.id) })),
  ];

  const usableProviders = providers.filter((p) => typeof p.id === 'string' && p.enabled !== false);
  const usableGlossaries = glossaries.filter(
    (g) => typeof g.id === 'string' && g.enabled !== false,
  );

  return (
    <div className="flex flex-col gap-3">
      {feedback ? (
        <div
          role="status"
          className="rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] px-4 py-2.5 text-xs font-medium text-[var(--lh-text-primary)] shadow-2xs"
        >
          {feedback}
        </div>
      ) : null}

      <section className="flex flex-col gap-3 rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] p-4 shadow-sm">
        <div>
          <h2 className="m-0 text-base font-bold text-[var(--lh-text-primary)]">语言与场景默认</h2>
          <p className="m-0 mt-1 text-xs leading-5 text-[var(--lh-text-muted)]">
            保存后同时作用于 LexHalo 客户端与浏览器插件的默认翻译任务。
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-2">
          <ExtSelect
            label="首选目标语言"
            selectedKey={draft.primaryTargetLang}
            onSelectionChange={(k) => update((d) => ({ ...d, primaryTargetLang: k }))}
            items={TARGET_LANGUAGES}
          />
          <ExtSelect
            label="备选目标语言"
            selectedKey={draft.secondaryTargetLang}
            onSelectionChange={(k) => update((d) => ({ ...d, secondaryTargetLang: k }))}
            items={TARGET_LANGUAGES}
          />
        </div>

        <ExtSelect
          label="全局默认 AI 专家"
          selectedKey={draft.defaultExpertId}
          onSelectionChange={(k) => update((d) => ({ ...d, defaultExpertId: k }))}
          items={expertItems}
        />

        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium text-[var(--lh-text-primary)]">
            划词与网页默认服务实例
          </span>
          <div className="flex flex-wrap gap-2">
            {usableProviders.length === 0 ? (
              <span className="text-xs text-[var(--lh-text-muted)]">暂无已启用的服务实例</span>
            ) : (
              usableProviders.map((p) => {
                const id = String(p.id);
                const selected = draft.selectionInstanceIds.includes(id);
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() =>
                      update((d) => ({
                        ...d,
                        selectionInstanceIds: d.selectionInstanceIds.includes(id)
                          ? d.selectionInstanceIds.filter((x) => x !== id)
                          : [...d.selectionInstanceIds, id],
                      }))
                    }
                    className={`h-9 rounded-lg border px-3.5 text-xs font-medium transition-colors ${
                      selected
                        ? 'border-accent bg-accent text-accent-fg'
                        : 'border-[var(--lh-border)] bg-[var(--lh-surface)] text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)] '
                    }`}
                  >
                    {String(p.name || id)}
                  </button>
                );
              })
            )}
          </div>
          <span className="text-xs leading-5 text-[var(--lh-text-muted)]">
            未指定时默认使用首选或排在第一位的已启用服务。
          </span>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium text-[var(--lh-text-primary)]">
            全局默认启用术语库
          </span>
          <div className="flex flex-wrap gap-2">
            {usableGlossaries.length === 0 ? (
              <span className="text-xs text-[var(--lh-text-muted)]">暂无已启用的术语库</span>
            ) : (
              usableGlossaries.map((g) => {
                const id = String(g.id);
                const selected = draft.defaultGlossaryIds.includes(id);
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() =>
                      update((d) => ({
                        ...d,
                        defaultGlossaryIds: d.defaultGlossaryIds.includes(id)
                          ? d.defaultGlossaryIds.filter((x) => x !== id)
                          : [...d.defaultGlossaryIds, id],
                      }))
                    }
                    className={`h-9 rounded-lg border px-3.5 text-xs font-medium transition-colors ${
                      selected
                        ? 'border-accent bg-accent text-accent-fg'
                        : 'border-[var(--lh-border)] bg-[var(--lh-surface)] text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)] '
                    }`}
                  >
                    {String(g.name || id)}
                  </button>
                );
              })
            )}
          </div>
        </div>
      </section>

      <section className="flex flex-col gap-3 rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] p-4 shadow-sm">
        <div>
          <h2 className="m-0 text-base font-bold text-[var(--lh-text-primary)]">划词与文本处理</h2>
          <p className="m-0 mt-1 text-xs leading-5 text-[var(--lh-text-muted)]">
            配置源语言识别、换行清理与自动复制等共享行为。
          </p>
        </div>

        <div className="flex flex-col [&>*]:border-b [&>*]:border-[var(--lh-border)] [&>*]:py-3.5 [&>*:last-child]:border-b-0">
          <ExtSwitch
            label="自动识别源语言"
            description="根据原文内容自动识别语种"
            isSelected={draft.autoDetectSource}
            onChange={(v) => update((d) => ({ ...d, autoDetectSource: v }))}
          />
          <ExtSwitch
            label="启用划词翻译偏好"
            description="与客户端共享划词开关状态"
            isSelected={draft.selectionTranslate}
            onChange={(v) => update((d) => ({ ...d, selectionTranslate: v }))}
          />
          <ExtSwitch
            label="自动清理多余换行"
            description="合并 PDF 或网页断行后再提交翻译"
            isSelected={draft.cleanLineBreaks}
            onChange={(v) => update((d) => ({ ...d, cleanLineBreaks: v }))}
          />
          <ExtSwitch
            label="译后自动复制结果"
            description="客户端任务完成后自动写入剪贴板"
            isSelected={draft.autoCopyTranslation}
            onChange={(v) => update((d) => ({ ...d, autoCopyTranslation: v }))}
          />
        </div>
      </section>

      <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--lh-border)] bg-[var(--lh-surface)] px-5 py-3.5 shadow-sm">
        <div
          className={`min-w-0 flex-1 text-xs font-medium ${
            error
              ? 'text-red-600 dark:text-red-400'
              : dirty
                ? 'text-amber-800 dark:text-amber-300'
                : 'text-[var(--lh-text-muted)] '
          }`}
        >
          {error ?? (dirty ? '有未保存的共享偏好修改' : '当前已是已保存状态')}
        </div>
        <div className="flex items-center gap-2.5">
          <Button
            variant="ghost"
            size="sm"
            isDisabled={!dirty || saving}
            onPress={handleDiscard}
            className="h-10 rounded-lg border border-[var(--lh-border-strong)] bg-[var(--lh-surface)] px-4 text-sm font-medium text-[var(--lh-text-primary)] hover:bg-[var(--lh-group)] disabled:opacity-40"
          >
            放弃修改
          </Button>
          <Button
            variant="primary"
            size="sm"
            isDisabled={!dirty || saving || !canWrite}
            onPress={() => void handleSave()}
            className="h-10 rounded-lg bg-accent px-5 text-sm font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
          >
            {saving ? '正在保存…' : '保存共享默认'}
          </Button>
        </div>
      </div>
    </div>
  );
}

export type BrowserFeaturePage =
  'general' | 'selection' | 'hover' | 'input' | 'float' | 'subtitle' | 'advanced';

export interface BrowserPrefsSectionProps {
  page: BrowserFeaturePage;
  prefs: BrowserPrefs;
  baseRevision?: string;
  providers?: JsonObject[];
  onPrefsChanged: (next: BrowserPrefs, configRevision: string) => void;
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
    next.glossaryIds.length === 0 &&
    (next.excludeSelectors?.length ?? 0) === 0;
  return { ...prefs, siteRules: unused ? rest : [...rest, next] };
}

function LanguageChips({
  label,
  selected,
  onToggle,
}: {
  label: string;
  selected: string[];
  onToggle: (id: string) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm font-medium text-[var(--lh-text-primary)]">{label}</span>
      <div className="flex flex-wrap gap-1.5">
        {TARGET_LANGUAGES.map((item) => {
          const on = selected.includes(item.id);
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={on}
              onClick={() => onToggle(item.id)}
              className={`h-8 rounded-lg border px-2.5 text-xs font-medium ${
                on
                  ? 'border-[var(--lh-accent)] bg-[var(--lh-accent-soft)] text-[var(--lh-accent-soft-ink)]'
                  : 'border-[var(--lh-border)] bg-transparent text-[var(--lh-text-secondary)] '
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function BrowserPrefsSection({
  page,
  prefs,
  baseRevision = '',
  providers = [],
  onPrefsChanged,
}: BrowserPrefsSectionProps) {
  const [hostInput, setHostInput] = useState('');
  const [alwaysInput, setAlwaysInput] = useState('');
  const [neverInput, setNeverInput] = useState('');
  const [inputSite, setInputSite] = useState('');
  const [floatSite, setFloatSite] = useState('');
  const [hoverSite, setHoverSite] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [hostError, setHostError] = useState<string | null>(null);
  const revisionRef = useRef(baseRevision);
  const prefsRef = useRef(prefs);
  const savingRef = useRef(false);

  useEffect(() => {
    revisionRef.current = baseRevision;
    prefsRef.current = prefs;
  }, [baseRevision, prefs]);
  const serviceItems = [
    { id: '', label: '沿用划词或共享默认' },
    ...providers
      .filter((item) => typeof item.id === 'string' && item.enabled !== false)
      .map((item) => ({
        id: String(item.id),
        label: typeof item.name === 'string' ? item.name : String(item.id),
      })),
  ];

  const saveLocalPrefs = async (next: BrowserPrefs, note = '浏览器偏好已保存至客户端') => {
    if (savingRef.current) {
      setFeedback('正在保存，请稍后重试');
      return;
    }
    prefsRef.current = next;
    const base = revisionRef.current;
    savingRef.current = true;
    setFeedback('正在保存…');
    try {
      const res = await sendRuntimeMessage<{
        prefs: BrowserPrefs;
        configRevision: string;
      }>({
        type: 'options/prefs-set',
        prefs: next,
        baseRevision: base,
      });
      if (res.ok) {
        revisionRef.current = res.configRevision;
        prefsRef.current = res.prefs;
        onPrefsChanged(res.prefs, res.configRevision);
        setFeedback(note);
      } else {
        prefsRef.current = prefs;
        setFeedback(res.message);
      }
    } catch {
      prefsRef.current = prefs;
      setFeedback('保存失败，请重试');
    } finally {
      savingRef.current = false;
    }
  };

  const handleAddDisabledSite = async () => {
    const raw = hostInput
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '');
    if (!raw || !/^[a-z0-9.\-[\]:]{1,255}$/.test(raw)) {
      setHostError('请输入有效的站点域名（如 example.com）');
      return;
    }
    setHostError(null);
    setHostInput('');
    if (prefs.disabledSites.includes(raw)) return;
    await saveLocalPrefs(
      { ...prefs, disabledSites: [...prefs.disabledSites, raw] },
      `已将 ${raw} 加入划词禁用列表`,
    );
  };

  const handleRemoveDisabledSite = async (host: string) => {
    await saveLocalPrefs(
      { ...prefs, disabledSites: prefs.disabledSites.filter((h) => h !== host) },
      `已从禁用列表移除 ${host}`,
    );
  };

  return (
    <div className="flex flex-col gap-3">
      {page === 'selection' ? (
        <InteractionStage selectionIcon={prefs.selectionIcon} displayMode={prefs.displayMode} />
      ) : null}
      {page === 'general' ? (
        <GeneralStage
          displayMode={prefs.displayMode}
          pageScope={prefs.pageScope}
          autoTranslate={prefs.autoTranslate}
          contextMenu={prefs.contextMenu}
        />
      ) : null}
      {page === 'hover' ? (
        <HoverStage
          hoverKey={prefs.behavior.hoverKey}
          hoverMode={prefs.behavior.hoverMode}
          hoverDelay={prefs.behavior.hoverDelay}
          hoverToggle={prefs.behavior.hoverToggle}
        />
      ) : null}
      {page === 'input' ? (
        <InputStage
          enabled={prefs.behavior.inputEnabled}
          trigger={prefs.behavior.inputTrigger}
          repeats={prefs.behavior.inputRepeats}
          target={prefs.behavior.inputTarget}
        />
      ) : null}
      {page === 'float' ? (
        <FloatStage
          enabled={prefs.behavior.floatBall}
          side={prefs.behavior.floatSide}
          mini={prefs.behavior.floatMini}
          top={prefs.behavior.floatTop}
        />
      ) : null}
      {page === 'subtitle' ? (
        <details className="rounded-lg bg-[var(--lh-group)] px-3 py-2.5">
          <summary className="cursor-pointer text-sm font-medium">
            当前可以翻译这些视频的字幕
          </summary>
          <p className="m-0 mt-2 text-xs leading-5 text-[var(--lh-text-muted)]">
            B 站、YouTube，以及提供 WebVTT 或 HTML5
            字幕轨道的视频。需要先打开播放器自己的字幕。这份字幕已经取过时，刷新页面后再打开。不采集音频，不下载字幕，也不处理会议页面。YouTube
            与 B 站使用同一组开关。
          </p>
        </details>
      ) : null}
      {page === 'subtitle' ? (
        <SubtitleStage
          enabled={prefs.behavior.subtitleEnabled}
          shortcut={prefs.behavior.subtitleShortcut}
          mode={prefs.behavior.subtitleMode}
          pageMode={prefs.displayMode || 'bilingual'}
          order={prefs.behavior.subtitleOrder}
          scale={prefs.behavior.subtitleScale}
        />
      ) : null}
      {feedback ? (
        <div
          role="status"
          className="rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] px-4 py-2.5 text-xs font-medium text-[var(--lh-text-primary)] shadow-2xs"
        >
          {feedback}
        </div>
      ) : null}

      <section className="flex flex-col gap-3 rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] p-4 shadow-sm">
        {page === 'subtitle' ? (
          <div className="flex flex-col [&>*]:border-b [&>*]:border-[var(--lh-border)] [&>*]:py-3.5 [&>*:last-child]:border-b-0">
            <ExtSwitch
              label="自动开启双语字幕"
              description="打开后，当前支持的视频一开始播放就翻译它自带的字幕。关闭时只在点快捷方式后翻译。"
              isSelected={prefs.behavior.subtitleAuto}
              onChange={(v) =>
                void saveLocalPrefs({ ...prefs, behavior: { ...prefs.behavior, subtitleAuto: v } })
              }
            />
            <ExtSwitch
              label="在播放器显示快捷方式"
              description="在 B 站、YouTube、Video.js 和 Plyr 的控制条里显示图标，和清晰度同一行。其他播放器的图标在画面左上角，下方为「翻译」。关闭后图标不再出现，自动开启仍然翻译。"
              isSelected={prefs.behavior.subtitleShortcut}
              onChange={(v) =>
                void saveLocalPrefs({
                  ...prefs,
                  behavior: { ...prefs.behavior, subtitleShortcut: v },
                })
              }
            />
            <ExtSelect
              label="画面上的字幕"
              description="跟网页翻译一致时，使用网页翻译的双语或仅译文。也可以固定为原文和译文，或只显示译文。"
              selectedKey={prefs.behavior.subtitleMode}
              onSelectionChange={(key) =>
                void saveLocalPrefs({
                  ...prefs,
                  behavior: {
                    ...prefs.behavior,
                    subtitleMode: key === 'translation' || key === 'inherit' ? key : 'bilingual',
                  },
                })
              }
              items={[
                { id: 'inherit', label: '跟网页翻译一致' },
                { id: 'bilingual', label: '原文和译文' },
                { id: 'translation', label: '只显示译文' },
              ]}
            />
            <ExtSelect
              label="译文位置"
              description="双语时决定原文和译文的上下顺序。只显示译文时不使用这一项。"
              selectedKey={prefs.behavior.subtitleOrder}
              isDisabled={prefs.behavior.subtitleMode === 'translation'}
              onSelectionChange={(key) =>
                void saveLocalPrefs({
                  ...prefs,
                  behavior: {
                    ...prefs.behavior,
                    subtitleOrder: key === 'target-first' ? 'target-first' : 'source-first',
                  },
                })
              }
              items={[
                { id: 'source-first', label: '原文在上' },
                { id: 'target-first', label: '译文在上' },
              ]}
            />
            <ExtTextField
              label="自绘字幕字号"
              description="播放器自己显示字幕时，字号仍由播放器决定。本插件补画那一行时使用这里的百分比，可填 80 到 160。"
              value={String(Math.round(prefs.behavior.subtitleScale * 100))}
              onChange={(value) => {
                const next = Number(value);
                if (!Number.isFinite(next)) return;
                void saveLocalPrefs({
                  ...prefs,
                  behavior: {
                    ...prefs.behavior,
                    subtitleScale: Math.min(160, Math.max(80, Math.round(next))) / 100,
                  },
                });
              }}
            />
            <ExtSelect
              label="字幕使用的服务"
              description="未指定时使用默认服务。"
              selectedKey={prefs.behavior.subtitleInstanceId}
              onSelectionChange={(key) =>
                void saveLocalPrefs({
                  ...prefs,
                  behavior: { ...prefs.behavior, subtitleInstanceId: key },
                })
              }
              items={serviceItems}
            />
            <ExtSwitch
              label="合并自动字幕碎片"
              description="将缺少句末标点的短字幕片段合并为完整句子后再翻译，提升自动字幕的可读性。"
              isSelected={prefs.behavior.subtitleMergeFragments}
              onChange={(v) =>
                void saveLocalPrefs({
                  ...prefs,
                  behavior: { ...prefs.behavior, subtitleMergeFragments: v },
                })
              }
            />
            <ExtSwitch
              label="过滤非对白音效"
              description="跳过纯音乐、掌声等非对白标注，只翻译实际对白。"
              isSelected={prefs.behavior.subtitleDialogueOnly}
              onChange={(v) =>
                void saveLocalPrefs({
                  ...prefs,
                  behavior: { ...prefs.behavior, subtitleDialogueOnly: v },
                })
              }
            />
            <ExtSwitch
              label="停用视频字幕"
              description="打开后，快捷方式和自动翻译都停止。已经换成译文的字幕，在播放器下一次取字幕时交还原来的文本。"
              isSelected={!prefs.behavior.subtitleEnabled}
              onChange={(v) =>
                void saveLocalPrefs({
                  ...prefs,
                  behavior: { ...prefs.behavior, subtitleEnabled: !v },
                })
              }
            />
          </div>
        ) : null}
        {page === 'general' || page === 'selection' || page === 'float' || page === 'hover' ? (
          <div className="flex flex-col [&>*]:border-b [&>*]:border-[var(--lh-border)] [&>*]:py-3.5 [&>*:last-child]:border-b-0">
            {page === 'selection' ? (
              <ExtSwitch
                label="选中文字后显示标记"
                description="关闭后，已授权的网站也不再出现划词标记或直接翻译。"
                isSelected={prefs.selectionIcon}
                onChange={(v) => void saveLocalPrefs({ ...prefs, selectionIcon: v })}
              />
            ) : null}
            {page === 'general' ? (
              <ExtSwitch
                label="右键菜单"
                description="网页右键提供翻译所选原文、翻译当前网页和恢复原文。"
                isSelected={prefs.contextMenu}
                onChange={(v) => void saveLocalPrefs({ ...prefs, contextMenu: v })}
              />
            ) : null}
            {page === 'general' ? (
              <ExtSwitch
                label="打开网页后自动翻译"
                description="已授权的网站打开后自动开始。单个网站可以在本页或弹窗里另行指定。"
                isSelected={prefs.autoTranslate}
                onChange={(v) => void saveLocalPrefs({ ...prefs, autoTranslate: v })}
              />
            ) : null}
            {page === 'hover' ? (
              <ExtSwitch
                label="再次停在同一段时恢复原文"
                description="译文出现后，用同样的方式再停一次，这一段回到原文。"
                isSelected={prefs.behavior.hoverToggle}
                onChange={(v) =>
                  void saveLocalPrefs({ ...prefs, behavior: { ...prefs.behavior, hoverToggle: v } })
                }
              />
            ) : null}
            {page === 'float' ? (
              <>
                <ExtSwitch
                  label="在网页上显示悬浮球"
                  description="悬停展开翻译、停止、显示方式和设置。点击球开始翻译；翻译中点击停止；已有译文时恢复原文。"
                  isSelected={prefs.behavior.floatBall}
                  onChange={(v) =>
                    void saveLocalPrefs({ ...prefs, behavior: { ...prefs.behavior, floatBall: v } })
                  }
                />
                <ExtSwitch
                  label="贴边收起"
                  description="平时是 28px 的完整语环，不透明度为 40%。鼠标移上去后恢复不透明，并向页面内侧展开，靠屏幕的一侧保持不动。"
                  isSelected={prefs.behavior.floatMini}
                  onChange={(v) =>
                    void saveLocalPrefs({ ...prefs, behavior: { ...prefs.behavior, floatMini: v } })
                  }
                />
              </>
            ) : null}
          </div>
        ) : null}

        {page === 'selection' || page === 'hover' || page === 'float' || page === 'advanced' ? (
          <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-2">
            {page === 'selection' ? (
              <>
                <ExtSelect
                  label="选中后"
                  selectedKey={prefs.behavior.selectionTrigger}
                  onSelectionChange={(key) => {
                    const selectionTrigger = key === 'dot' || key === 'instant' ? key : 'icon';
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: {
                        ...prefs.behavior,
                        selectionTrigger,
                        selectionMark: selectionTrigger === 'dot' ? 'dot' : 'icon',
                      },
                    });
                  }}
                  items={[
                    { id: 'icon', label: '显示图标' },
                    { id: 'dot', label: '显示小圆点' },
                    { id: 'instant', label: '直接打开译文' },
                  ]}
                />
                <ExtSelect
                  label="图标位置"
                  selectedKey={prefs.behavior.selectionIconAt === 'line' ? 'line' : 'pointer'}
                  onSelectionChange={(key) =>
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: {
                        ...prefs.behavior,
                        selectionIconAt: key === 'line' ? 'line' : 'pointer',
                      },
                    })
                  }
                  items={[
                    { id: 'pointer', label: '指针右下方' },
                    { id: 'line', label: '选区行末' },
                  ]}
                />
                <ExtSelect
                  label="图标或圆点的打开方式"
                  selectedKey={prefs.behavior.selectionOpen}
                  onSelectionChange={(key) =>
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: {
                        ...prefs.behavior,
                        selectionOpen: key === 'hover' ? 'hover' : 'click',
                      },
                    })
                  }
                  items={[
                    { id: 'click', label: '点击后翻译' },
                    { id: 'hover', label: '移上去后翻译' },
                  ]}
                />
                <ExtSelect
                  label="原文与目标语言相同时"
                  selectedKey={prefs.behavior.selectionSameLanguage ? 'show' : 'hide'}
                  onSelectionChange={(key) =>
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: { ...prefs.behavior, selectionSameLanguage: key !== 'hide' },
                    })
                  }
                  items={[
                    { id: 'show', label: '仍然显示划词' },
                    { id: 'hide', label: '不显示划词' },
                  ]}
                />
              </>
            ) : null}
            {page === 'hover' ? (
              <>
                <ExtSelect
                  label="悬停段落"
                  selectedKey={prefs.behavior.hoverKey}
                  onSelectionChange={(key) =>
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: {
                        ...prefs.behavior,
                        hoverKey:
                          key === 'off' || key === 'ctrl' || key === 'shift' || key === 'direct'
                            ? key
                            : 'alt',
                      },
                    })
                  }
                  items={[
                    { id: 'off', label: '关闭' },
                    { id: 'alt', label: '按住 Alt，停留后翻译' },
                    { id: 'ctrl', label: '按住 Ctrl 或 Command，停留后翻译' },
                    { id: 'shift', label: '按住 Shift，停留后翻译' },
                    { id: 'direct', label: '直接停在段落上后翻译' },
                  ]}
                />
                <ExtSelect
                  label="悬停使用的服务"
                  selectedKey={prefs.behavior.hoverInstanceId}
                  onSelectionChange={(key) =>
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: { ...prefs.behavior, hoverInstanceId: key },
                    })
                  }
                  items={serviceItems}
                />
                <ExtTextField
                  label="停留多久后翻译"
                  value={String(prefs.behavior.hoverDelay)}
                  onChange={(value) => {
                    const next = Number(value);
                    if (!Number.isFinite(next)) return;
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: {
                        ...prefs.behavior,
                        hoverDelay: Math.min(1200, Math.max(200, Math.round(next))),
                      },
                    });
                  }}
                />
                <ExtSelect
                  label="译文怎么显示"
                  selectedKey={prefs.behavior.hoverMode}
                  onSelectionChange={(key) =>
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: {
                        ...prefs.behavior,
                        hoverMode: key === 'translation' ? 'translation' : 'bilingual',
                      },
                    })
                  }
                  items={[
                    { id: 'bilingual', label: '原文下显示译文' },
                    { id: 'translation', label: '这一段只留译文' },
                  ]}
                />
              </>
            ) : null}
            {page === 'float' ? (
              <>
                <ExtSelect
                  label="悬浮球位置"
                  selectedKey={prefs.behavior.floatSide}
                  onSelectionChange={(key) =>
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: { ...prefs.behavior, floatSide: key === 'left' ? 'left' : 'right' },
                    })
                  }
                  items={[
                    { id: 'right', label: '窗口右侧' },
                    { id: 'left', label: '窗口左侧' },
                  ]}
                />
                <ExtTextField
                  label="距窗口顶部"
                  value={String(prefs.behavior.floatTop)}
                  onChange={(value) => {
                    const next = Number(value);
                    if (!Number.isFinite(next)) return;
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: {
                        ...prefs.behavior,
                        floatTop: Math.min(2400, Math.max(16, Math.round(next))),
                      },
                    });
                  }}
                />
              </>
            ) : null}
            {page === 'selection' ? (
              <ExtSelect
                label="划词使用的服务"
                selectedKey={prefs.selectionScene.instanceId}
                onSelectionChange={(key) =>
                  void saveLocalPrefs({
                    ...prefs,
                    selectionScene: { ...prefs.selectionScene, instanceId: key },
                  })
                }
                items={[
                  { id: '', label: '沿用网页或共享默认' },
                  ...providers
                    .filter((item) => typeof item.id === 'string' && item.enabled !== false)
                    .map((item) => ({
                      id: String(item.id),
                      label: typeof item.name === 'string' ? item.name : String(item.id),
                    })),
                ]}
              />
            ) : null}
            {page === 'advanced' ? (
              <ExtSelect
                label="等待译文时"
                selectedKey={prefs.behavior.loading}
                onSelectionChange={(key) =>
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: {
                      ...prefs.behavior,
                      loading:
                        key === 'text' || key === 'none' || key === 'skeleton' ? key : 'spinner',
                    },
                  })
                }
                items={[
                  { id: 'spinner', label: '转圈' },
                  { id: 'text', label: '省略号' },
                  { id: 'skeleton', label: '灰色占位条' },
                  { id: 'none', label: '不显示占位' },
                ]}
              />
            ) : null}
            {page === 'advanced' ? (
              <ExtTextField
                label="段落最少字符"
                value={String(prefs.behavior.minChars)}
                onChange={(value) => {
                  const next = Number(value);
                  if (!Number.isFinite(next)) return;
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: {
                      ...prefs.behavior,
                      minChars: Math.min(80, Math.max(1, Math.round(next))),
                    },
                  });
                }}
              />
            ) : null}
            {page === 'advanced' ? (
              <ExtTextField
                label="长段落换行字符数"
                value={prefs.behavior.lineBreak ? String(prefs.behavior.lineBreakMax) : ''}
                placeholder="留空表示不换行"
                onChange={(value) => {
                  const trimmed = value.trim();
                  if (!trimmed) {
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: { ...prefs.behavior, lineBreak: false },
                    });
                    return;
                  }
                  const next = Number(trimmed);
                  if (!Number.isFinite(next)) return;
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: {
                      ...prefs.behavior,
                      lineBreak: true,
                      lineBreakMax: Math.min(400, Math.max(20, Math.round(next))),
                    },
                  });
                }}
              />
            ) : null}
          </div>
        ) : null}

        {page === 'float' ? (
          <div className="flex flex-col gap-2">
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
              <ExtTextField
                label="不显示悬浮球的网站"
                value={floatSite}
                onChange={setFloatSite}
                placeholder="example.com"
              />
              <ExtAlignedAction>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-10 rounded-lg border border-[var(--lh-border-strong)] px-3 text-sm font-semibold"
                  onPress={() => {
                    const host = floatSite
                      .trim()
                      .toLowerCase()
                      .replace(/^https?:\/\//, '')
                      .replace(/\/.*$/, '')
                      .replace(/:\d+$/, '');
                    if (!host || prefs.behavior.floatHiddenSites.includes(host)) return;
                    setFloatSite('');
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: {
                        ...prefs.behavior,
                        floatHiddenSites: [...prefs.behavior.floatHiddenSites, host],
                      },
                    });
                  }}
                >
                  添加
                </Button>
              </ExtAlignedAction>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {prefs.behavior.floatHiddenSites.map((host) => (
                <button
                  key={host}
                  type="button"
                  className="h-8 rounded-lg border border-[var(--lh-border)] px-2 text-xs"
                  onClick={() =>
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: {
                        ...prefs.behavior,
                        floatHiddenSites: prefs.behavior.floatHiddenSites.filter(
                          (item) => item !== host,
                        ),
                      },
                    })
                  }
                >
                  {host} ×
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {page === 'hover' ? (
          <div className="flex flex-col gap-2">
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
              <ExtTextField
                label="悬停不翻译的网站"
                value={hoverSite}
                onChange={setHoverSite}
                placeholder="example.com"
              />
              <ExtAlignedAction>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-10 rounded-lg border border-[var(--lh-border-strong)] px-3 text-sm font-semibold"
                  onPress={() => {
                    const host = hoverSite
                      .trim()
                      .toLowerCase()
                      .replace(/^https?:\/\//, '')
                      .replace(/\/.*$/, '')
                      .replace(/:\d+$/, '');
                    if (!host || prefs.behavior.hoverHiddenSites.includes(host)) return;
                    setHoverSite('');
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: {
                        ...prefs.behavior,
                        hoverHiddenSites: [...prefs.behavior.hoverHiddenSites, host],
                      },
                    });
                  }}
                >
                  添加
                </Button>
              </ExtAlignedAction>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {prefs.behavior.hoverHiddenSites.map((host) => (
                <button
                  key={host}
                  type="button"
                  className="h-8 rounded-lg border border-[var(--lh-border)] px-2 text-xs"
                  onClick={() =>
                    void saveLocalPrefs({
                      ...prefs,
                      behavior: {
                        ...prefs.behavior,
                        hoverHiddenSites: prefs.behavior.hoverHiddenSites.filter(
                          (item) => item !== host,
                        ),
                      },
                    })
                  }
                >
                  {host} ×
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {page === 'advanced' ? (
          <>
            <div className="flex flex-col [&>*]:border-b [&>*]:border-[var(--lh-border)] [&>*]:py-3.5 [&>*:last-child]:border-b-0">
              <ExtSwitch
                label="译文显示在原文之前"
                isSelected={prefs.behavior.translationFirst}
                onChange={(v) =>
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: { ...prefs.behavior, translationFirst: v },
                  })
                }
              />
              <ExtSwitch
                label="翻译网页标题"
                isSelected={prefs.behavior.translateTitle}
                onChange={(v) =>
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: { ...prefs.behavior, translateTitle: v },
                  })
                }
              />
              <ExtSwitch
                label="目标语言与原文相同时跳过"
                description="段落语言与本次目标语言相同则不提交，并在页面上说明。"
                isSelected={prefs.behavior.sameLanguageNotice}
                onChange={(v) =>
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: { ...prefs.behavior, sameLanguageNotice: v },
                  })
                }
              />
              <ExtSwitch
                label="打开页面后立即译到底部"
                description="关闭时先翻译当前视口，滚动到后续段落后继续。"
                isSelected={prefs.behavior.translateToEnd}
                onChange={(v) =>
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: { ...prefs.behavior, translateToEnd: v },
                  })
                }
              />
              <ExtSwitch
                label="同一网站的下一页继续翻译"
                description="本次翻译开始后，再打开同一网站的页面时自动接着翻译。"
                isSelected={prefs.behavior.continueOnSite}
                onChange={(v) =>
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: { ...prefs.behavior, continueOnSite: v },
                  })
                }
              />
              <ExtSwitch
                label="AI 上下文辅助翻译"
                description="翻译网页或字幕时附带页面标题与邻近文本作为只读上下文，有助于统一术语与指代，会略微增加 AI 令牌消耗。"
                isSelected={prefs.behavior.aiContext}
                onChange={(v) =>
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: { ...prefs.behavior, aiContext: v },
                  })
                }
              />
              <ExtSwitch
                label="翻译前本地脱敏"
                description="发送至远端翻译服务前，在本地自动替换邮箱、手机号、证件号、密钥和令牌，收到译文后再无损还原。"
                isSelected={prefs.behavior.privacyMask}
                onChange={(v) =>
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: { ...prefs.behavior, privacyMask: v },
                  })
                }
              />
            </div>
            <LanguageChips
              label="这些语言只显示译文"
              selected={prefs.behavior.onlyTranslationLanguages}
              onToggle={(id) => {
                const selected = prefs.behavior.onlyTranslationLanguages;
                const onlyTranslationLanguages = selected.includes(id)
                  ? selected.filter((item) => item !== id)
                  : [...selected, id];
                void saveLocalPrefs({
                  ...prefs,
                  behavior: { ...prefs.behavior, onlyTranslationLanguages },
                });
              }}
            />
          </>
        ) : null}
        {page === 'input' ? (
          <>
            <div className="flex flex-col [&>*]:border-b [&>*]:border-[var(--lh-border)] [&>*]:py-3.5 [&>*:last-child]:border-b-0">
              <ExtSwitch
                label="输入框翻译"
                description="在网页输入框末尾连续按下触发键后翻译。译文先出现在卡片中，点写入后才替换，不提交所在表单。"
                isSelected={prefs.behavior.inputEnabled}
                onChange={(v) =>
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: { ...prefs.behavior, inputEnabled: v },
                  })
                }
              />
            </div>
            <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-2">
              <ExtSelect
                label="触发按键"
                selectedKey={prefs.behavior.inputTrigger}
                onSelectionChange={(key) =>
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: {
                      ...prefs.behavior,
                      inputTrigger: key === 'enter' || key === 'slash' ? key : 'space',
                    },
                  })
                }
                items={[
                  { id: 'space', label: '空格' },
                  { id: 'enter', label: '回车' },
                  { id: 'slash', label: '斜杠 /' },
                ]}
              />
              <ExtTextField
                label="连续次数"
                value={String(prefs.behavior.inputRepeats)}
                onChange={(value) => {
                  const next = Number(value);
                  if (!Number.isFinite(next)) return;
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: {
                      ...prefs.behavior,
                      inputRepeats: Math.min(6, Math.max(2, Math.round(next))),
                    },
                  });
                }}
              />
              <ExtSelect
                label="译成哪种语言"
                selectedKey={prefs.behavior.inputTarget}
                onSelectionChange={(key) =>
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: {
                      ...prefs.behavior,
                      inputTarget: key === 'page' || key === 'nearby' ? key : 'default',
                    },
                  })
                }
                items={[
                  { id: 'default', label: '跟随默认目标语言' },
                  { id: 'page', label: '译成当前网页的语言' },
                  { id: 'nearby', label: '译成输入框上方文字的语言' },
                ]}
              />
              <ExtSelect
                label="输入框使用的服务"
                selectedKey={prefs.behavior.inputInstanceId}
                onSelectionChange={(key) =>
                  void saveLocalPrefs({
                    ...prefs,
                    behavior: { ...prefs.behavior, inputInstanceId: key },
                  })
                }
                items={serviceItems}
              />
            </div>
            <div className="flex flex-col gap-2">
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
                <ExtTextField
                  label="输入框不翻译的网站"
                  value={inputSite}
                  onChange={setInputSite}
                  placeholder="example.com"
                />
                <ExtAlignedAction>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-10 rounded-lg border border-[var(--lh-border-strong)] px-3 text-sm font-semibold"
                    onPress={() => {
                      const host = inputSite
                        .trim()
                        .toLowerCase()
                        .replace(/^https?:\/\//, '')
                        .replace(/\/.*$/, '')
                        .replace(/:\d+$/, '');
                      if (!host || prefs.behavior.inputHiddenSites.includes(host)) return;
                      setInputSite('');
                      void saveLocalPrefs({
                        ...prefs,
                        behavior: {
                          ...prefs.behavior,
                          inputHiddenSites: [...prefs.behavior.inputHiddenSites, host],
                        },
                      });
                    }}
                  >
                    添加
                  </Button>
                </ExtAlignedAction>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {prefs.behavior.inputHiddenSites.map((host) => (
                  <button
                    key={host}
                    type="button"
                    className="h-8 rounded-lg border border-[var(--lh-border)] px-2 text-xs"
                    onClick={() =>
                      void saveLocalPrefs({
                        ...prefs,
                        behavior: {
                          ...prefs.behavior,
                          inputHiddenSites: prefs.behavior.inputHiddenSites.filter(
                            (item) => item !== host,
                          ),
                        },
                      })
                    }
                  >
                    {host} ×
                  </button>
                ))}
              </div>
            </div>
          </>
        ) : null}

        {page === 'general' ? (
          <>
            <LanguageChips
              label="总是自动翻译的语言"
              selected={prefs.alwaysLanguages}
              onToggle={(id) =>
                void saveLocalPrefs({
                  ...prefs,
                  alwaysLanguages: prefs.alwaysLanguages.includes(id)
                    ? prefs.alwaysLanguages.filter((item) => item !== id)
                    : [...prefs.alwaysLanguages, id],
                })
              }
            />
            <LanguageChips
              label="永不翻译的语言"
              selected={prefs.neverLanguages}
              onToggle={(id) =>
                void saveLocalPrefs({
                  ...prefs,
                  neverLanguages: prefs.neverLanguages.includes(id)
                    ? prefs.neverLanguages.filter((item) => item !== id)
                    : [...prefs.neverLanguages, id],
                })
              }
            />
          </>
        ) : null}

        {page === 'general' ? (
          <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-[repeat(auto-fit,minmax(220px,1fr))]">
            <ExtSelect
              label="默认页面翻译范围"
              selectedKey={prefs.pageScope}
              onSelectionChange={(k) =>
                void saveLocalPrefs({ ...prefs, pageScope: k as PageScope })
              }
              items={[
                { id: 'page', label: '整页可读文本' },
                { id: 'main', label: '仅正文区域' },
              ]}
            />
            <ExtSelect
              label="默认译文显示样式"
              selectedKey={prefs.displayMode}
              onSelectionChange={(k) =>
                void saveLocalPrefs({ ...prefs, displayMode: k as DisplayMode })
              }
              items={[
                { id: 'bilingual', label: '原文下方双语对照' },
                { id: 'translation', label: '仅显示译文' },
              ]}
            />
            <ExtSelect
              label="插件界面外观"
              selectedKey={prefs.theme}
              onSelectionChange={(k) => void saveLocalPrefs({ ...prefs, theme: k as ThemeMode })}
              items={[
                { id: 'system', label: '跟随系统' },
                { id: 'light', label: '浅色模式' },
                { id: 'dark', label: '深色模式' },
              ]}
            />
          </div>
        ) : null}
        {page === 'advanced' ? (
          <div className="flex items-center justify-between gap-3 rounded-xl bg-[var(--lh-group)] px-3 py-2.5">
            <p className="m-0 text-xs leading-5 text-[var(--lh-text-muted)]">
              网页翻译、悬停段落和输入框的按键在浏览器的扩展快捷键里指定。
            </p>
            <Button
              size="sm"
              variant="ghost"
              className="h-8 shrink-0 rounded-lg border border-[var(--lh-border-strong)] px-3 text-xs font-semibold"
              onPress={() => {
                void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
              }}
            >
              打开快捷键
            </Button>
          </div>
        ) : null}
      </section>

      {page === 'general' ? (
        <section className="flex flex-col gap-3 rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] p-4 shadow-sm">
          <div>
            <h2 className="m-0 text-base font-bold text-[var(--lh-text-primary)]">网站自动翻译</h2>
            <p className="m-0 mt-1 text-xs leading-5 text-[var(--lh-text-muted)]">
              总是翻译的网站在打开后自动开始。不自动翻译的网站优先于全局开关和语言列表。
            </p>
          </div>
          <div className="grid grid-cols-1 items-start gap-3 min-[900px]:grid-cols-2">
            <div className="flex flex-col gap-2">
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
                <ExtTextField
                  label="总是翻译"
                  value={alwaysInput}
                  onChange={setAlwaysInput}
                  placeholder="example.com"
                />
                <ExtAlignedAction>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-10 rounded-lg border border-[var(--lh-border-strong)] px-3 text-sm font-semibold"
                    onPress={() => {
                      const host = alwaysInput
                        .trim()
                        .toLowerCase()
                        .replace(/^https?:\/\//, '')
                        .replace(/\/.*$/, '');
                      if (!host) return;
                      setAlwaysInput('');
                      void saveLocalPrefs(
                        writeRule(prefs, host, { autoTranslate: true, paused: false }),
                      );
                    }}
                  >
                    添加
                  </Button>
                </ExtAlignedAction>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {prefs.siteRules
                  .filter((item) => item.autoTranslate)
                  .map((item) => (
                    <button
                      key={item.host}
                      type="button"
                      className="h-8 rounded-lg border border-[var(--lh-border)] px-2 text-xs"
                      onClick={() =>
                        void saveLocalPrefs(writeRule(prefs, item.host, { autoTranslate: false }))
                      }
                    >
                      {item.host} ×
                    </button>
                  ))}
              </div>
            </div>
            <div className="flex flex-col gap-2">
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
                <ExtTextField
                  label="不自动翻译"
                  value={neverInput}
                  onChange={setNeverInput}
                  placeholder="example.com"
                />
                <ExtAlignedAction>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-10 rounded-lg border border-[var(--lh-border-strong)] px-3 text-sm font-semibold"
                    onPress={() => {
                      const host = neverInput
                        .trim()
                        .toLowerCase()
                        .replace(/^https?:\/\//, '')
                        .replace(/\/.*$/, '');
                      if (!host) return;
                      setNeverInput('');
                      void saveLocalPrefs(
                        writeRule(prefs, host, { autoTranslate: false, paused: true }),
                      );
                    }}
                  >
                    添加
                  </Button>
                </ExtAlignedAction>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {prefs.siteRules
                  .filter((item) => item.paused)
                  .map((item) => (
                    <button
                      key={item.host}
                      type="button"
                      className="h-8 rounded-lg border border-[var(--lh-border)] px-2 text-xs"
                      onClick={() =>
                        void saveLocalPrefs(writeRule(prefs, item.host, { paused: false }))
                      }
                    >
                      {item.host} ×
                    </button>
                  ))}
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {page === 'selection' ? (
        <section className="flex flex-col gap-3 rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] p-4 shadow-sm">
          <div>
            <h2 className="m-0 text-base font-bold text-[var(--lh-text-primary)]">
              划词图标禁用站点列表
            </h2>
            <p className="m-0 mt-1 text-xs leading-5 text-[var(--lh-text-muted)]">
              在下列域名不自动弹出选区图标，但保留站点授权与右键/弹窗主动翻译能力。
            </p>
          </div>

          <div className="grid grid-cols-1 items-start gap-x-3 gap-y-2.5 min-[900px]:grid-cols-[minmax(0,1fr)_auto]">
            <ExtTextField
              label="添加禁用域名"
              value={hostInput}
              onChange={setHostInput}
              error={hostError ?? undefined}
              placeholder="example.com"
            />
            <ExtAlignedAction>
              <Button
                variant="ghost"
                size="sm"
                onPress={() => void handleAddDisabledSite()}
                className="h-10 rounded-lg border border-[var(--lh-border-strong)] bg-[var(--lh-surface)] px-4 text-sm font-semibold text-[var(--lh-text-primary)] hover:bg-[var(--lh-group)]"
              >
                添加禁用域名
              </Button>
            </ExtAlignedAction>
          </div>

          {prefs.disabledSites.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {prefs.disabledSites.map((host) => (
                <span
                  key={host}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--lh-border)] bg-[var(--lh-surface-2)] px-3 py-1.5 text-xs font-medium text-[var(--lh-text-primary)]"
                >
                  {host}
                  <button
                    type="button"
                    aria-label={`移除禁用域名 ${host}`}
                    onClick={() => void handleRemoveDisabledSite(host)}
                    className="cursor-pointer border-none bg-transparent p-0 text-xs text-[var(--lh-text-muted)] hover:text-red-600"
                  >
                    ✕
                  </button>
                </span>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
