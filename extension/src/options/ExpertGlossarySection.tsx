import { useMemo, useState } from 'react';
import { Button, Switch } from '@heroui/react';
import { BookOpen, Plus, Search } from 'lucide-react';
import builtinExpertData from '../../../src/content/builtin-experts.json';
import type { BrowserSettingsPatch, JsonObject } from '../shared/contract';
import { SOURCE_LANGUAGES, TARGET_LANGUAGES } from '../shared/languages';
import {
  ExtAlignedAction,
  ExtConfirmDialog,
  ExtControlSlot,
  ExtSelect,
  ExtSwitch,
  ExtTextField,
} from '../ui/controls';
import {
  type BuiltinExpertTemplate,
  type ExpertDraft,
  type GlossaryDraft,
  createMutationId,
  expertFromJson,
  glossaryFromJson,
} from './types';

const builtinExperts = builtinExpertData.experts as BuiltinExpertTemplate[];
type PatchResult = { ok: boolean; message?: string };

function expertValue(draft: ExpertDraft): JsonObject {
  return {
    id: draft.id,
    name: draft.name.trim(),
    category: draft.category.trim() || '通用',
    description: draft.description.trim(),
    builtinKey: draft.builtinKey,
    enabled: draft.enabled,
    custom: draft.custom,
    version: draft.version,
    systemPrompt: draft.systemPrompt,
    userPrompt: draft.userPrompt,
    directionOverrides: draft.directionOverrides.map((item) => ({
      source: item.source,
      target: item.target,
      systemPrompt: item.systemPrompt,
      userPrompt: item.userPrompt,
    })),
  };
}

function glossaryValue(draft: GlossaryDraft): JsonObject {
  return {
    id: draft.id,
    name: draft.name.trim(),
    enabled: draft.enabled,
    version: draft.version,
    order: draft.order,
    entries: draft.entries.map((entry) => ({
      id: entry.id,
      source: entry.source.trim(),
      target: entry.target.trim(),
      sourceLang: entry.sourceLang,
      targetLang: entry.targetLang,
      enabled: entry.enabled,
      note: entry.note.trim(),
    })),
  };
}

function languageName(id: string): string {
  return [...SOURCE_LANGUAGES, ...TARGET_LANGUAGES].find((item) => item.id === id)?.label ?? id;
}

export interface ExpertSectionProps {
  experts: JsonObject[];
  canWrite: boolean;
  defaultExpertId?: string;
  onPatch: (patch: BrowserSettingsPatch) => Promise<PatchResult>;
  onDirtyChange: (dirty: boolean) => void;
  requestLeaveGuard: (action: () => void) => void;
}

export function ExpertSection({
  experts,
  canWrite,
  defaultExpertId,
  onPatch,
  onDirtyChange,
  requestLeaveGuard,
}: ExpertSectionProps) {
  const [editing, setEditing] = useState<ExpertDraft | null>(null);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('all');
  const [sourceFilter, setSourceFilter] = useState('all');
  const [enabledFilter, setEnabledFilter] = useState('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);

  const categories = useMemo(
    () => Array.from(new Set(experts.map((raw) => expertFromJson(raw).category).filter(Boolean))),
    [experts],
  );
  const cards = useMemo(
    () =>
      experts.map((raw, index) => {
        const draft = expertFromJson(raw);
        const id = draft.id || String(index);
        return { raw, draft: { ...draft, id }, isBuiltin: draft.custom !== true };
      }),
    [experts],
  );
  const filteredCards = cards.filter(({ draft }) => {
    const needle = query.trim().toLocaleLowerCase();
    const matchesQuery =
      !needle ||
      [draft.name, draft.category, draft.description, draft.systemPrompt, draft.userPrompt]
        .join(' ')
        .toLocaleLowerCase()
        .includes(needle);
    const matchesSource =
      sourceFilter === 'all' ||
      (sourceFilter === 'builtin' && draft.custom !== true) ||
      (sourceFilter === 'custom' && draft.custom === true);
    const matchesEnabled =
      enabledFilter === 'all' ||
      (enabledFilter === 'on' && draft.enabled) ||
      (enabledFilter === 'off' && !draft.enabled);
    return (
      matchesQuery &&
      (category === 'all' || draft.category === category) &&
      matchesSource &&
      matchesEnabled
    );
  });
  const enabledCount = cards.filter(({ draft }) => draft.enabled).length;

  const openEditor = (raw?: JsonObject) => {
    requestLeaveGuard(() => {
      setEditing(expertFromJson(raw));
      setFormError(null);
      setFeedback(null);
      onDirtyChange(false);
    });
  };
  const updateDraft = (updater: (prev: ExpertDraft) => ExpertDraft) => {
    onDirtyChange(true);
    setEditing((prev) => (prev ? updater(prev) : null));
  };
  const closeEditor = () => {
    setEditing(null);
    setFormError(null);
    onDirtyChange(false);
  };
  const handleSave = async () => {
    if (!editing) return;
    if (!editing.name.trim()) {
      setFormError('请填写 AI 专家名称');
      return;
    }
    if (!editing.systemPrompt.trim() && !editing.userPrompt.trim()) {
      setFormError('请至少填写系统提示词或用户提示词正文');
      return;
    }
    setSaving(true);
    setFormError(null);
    const res = await onPatch({
      mutationId: createMutationId('exp_upsert'),
      kind: 'expert',
      operation: 'upsert',
      id: editing.id,
      value: expertValue(editing),
    });
    setSaving(false);
    if (!res.ok) {
      setFormError(res.message ?? '保存专家失败');
      return;
    }
    const savedId = editing.id;
    closeEditor();
    setSelectedId(savedId);
    setFeedback('AI 专家已保存并同步至客户端');
  };
  const handleToggle = async (raw: JsonObject, enabled: boolean) => {
    const draft = expertFromJson(raw);
    const res = await onPatch({
      mutationId: createMutationId('exp_toggle'),
      kind: 'expert',
      operation: 'upsert',
      id: draft.id,
      value: { ...raw, id: draft.id, name: draft.name, enabled },
    });
    setFeedback(
      res.ok ? `已${enabled ? '启用' : '停用'}专家 ${draft.name}` : (res.message ?? '更新失败'),
    );
  };
  const handleSetDefault = async (id: string, name: string) => {
    const res = await onPatch({
      mutationId: createMutationId('pref_default_expert'),
      kind: 'preferences',
      operation: 'set',
      value: { scenePrefs: { defaultExpertId: id } },
    });
    setFeedback(res.ok ? `已将 ${name} 设为默认专家` : (res.message ?? '默认专家更新失败'));
  };
  const handleCopy = async (raw: JsonObject) => {
    const source = expertFromJson(raw);
    const copy: ExpertDraft = {
      ...source,
      id: createMutationId('exp_copy'),
      isNew: true,
      name: `${source.name}（自定义）`,
      builtinKey: '',
      custom: true,
    };
    const res = await onPatch({
      mutationId: createMutationId('exp_copy'),
      kind: 'expert',
      operation: 'upsert',
      id: copy.id,
      value: expertValue(copy),
    });
    setFeedback(res.ok ? `已复制 ${source.name}，生成自定义专家` : (res.message ?? '复制专家失败'));
  };
  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    const res = await onPatch({
      mutationId: createMutationId('exp_del'),
      kind: 'expert',
      operation: 'delete',
      id: target.id,
    });
    setFeedback(res.ok ? `已删除专家 ${target.name}` : (res.message ?? '删除失败'));
  };

  if (editing) {
    return (
      <div className="flex w-full flex-col overflow-hidden rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] shadow-sm min-[900px]:min-h-0 min-[900px]:flex-1 [&_[data-slot=input]]:box-border [&_[data-slot=input]]:!h-10 [&_[data-slot=input]]:!py-0 [&_[data-slot=input]]:!text-sm [&_[data-slot=input]]:!leading-5">
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[var(--lh-border)] px-4 py-3">
          <div>
            <button
              type="button"
              onClick={closeEditor}
              className="mb-2 text-xs font-semibold text-[var(--lh-text-muted)] hover:text-[var(--lh-text-primary)]"
            >
              ← 返回 AI 专家目录
            </button>
            <h2 className="m-0 text-lg font-bold text-[var(--lh-text-primary)]">
              {editing.isNew ? '新建 AI 专家' : `编辑 AI 专家：${editing.name || editing.id}`}
            </h2>
            <p className="m-0 mt-1 text-sm leading-5 text-[var(--lh-text-muted)]">
              专家由系统提示词、用户提示词和可选语向覆盖组成；保存后同时作用于客户端。
            </p>
          </div>
          <span className="shrink-0 rounded-full bg-[var(--lh-group)] px-3 py-1 text-xs font-medium text-[var(--lh-text-secondary)]">
            {editing.custom ? '自定义' : '内置'}
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-5 pb-8 max-sm:p-4">
          <div className="flex flex-col gap-6">
            {editing.isNew ? (
              <div className="rounded-xl border border-accent/30 bg-accent-soft/40 p-4 dark:bg-accent/10">
                <ExtSelect
                  label="起始模板（可选）"
                  description="模板只填入当前草稿，保存后才创建共享专家。"
                  selectedKey={editing.builtinKey}
                  onSelectionChange={(key) => {
                    const template = builtinExperts.find((item) => item.builtinKey === key);
                    if (!template) return;
                    updateDraft((draft) => ({
                      ...draft,
                      name: template.name,
                      category: template.category,
                      description: template.description,
                      builtinKey: template.builtinKey,
                      systemPrompt: template.system,
                      userPrompt: template.user,
                    }));
                  }}
                  items={[
                    { id: '', label: '不使用模板' },
                    ...builtinExperts.map((item) => ({
                      id: item.builtinKey,
                      label: `${item.name} · ${item.category}`,
                    })),
                  ]}
                  placeholder="选择原创起始模板"
                />
                {editing.builtinKey ? (
                  <p className="m-0 mt-2 text-xs leading-5 text-[var(--lh-text-secondary)]">
                    当前模板：
                    {
                      builtinExperts.find((item) => item.builtinKey === editing.builtinKey)
                        ?.description
                    }
                  </p>
                ) : null}
              </div>
            ) : null}
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1.5fr)_220px]">
              <ExtTextField
                label="专家名称"
                value={editing.name}
                onChange={(value) => updateDraft((draft) => ({ ...draft, name: value }))}
                placeholder="例如：学术论文精译"
              />
              <ExtTextField
                label="分类标签"
                value={editing.category}
                onChange={(value) => updateDraft((draft) => ({ ...draft, category: value }))}
                placeholder="学术 / 技术 / 商务"
              />
            </div>
            <ExtTextField
              label="适用说明"
              value={editing.description}
              onChange={(value) => updateDraft((draft) => ({ ...draft, description: value }))}
              description="说明文本类型、语气或输出限制，目录会直接展示。"
              placeholder="例如：适合研究论文，保留公式、引用标记和专业术语，不改写为科普文。"
            />
            <ExtSwitch
              label="启用此 AI 专家"
              description="停用后不会出现在可选专家列表中。"
              isSelected={editing.enabled}
              onChange={(value) => updateDraft((draft) => ({ ...draft, enabled: value }))}
            />
            <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
              <ExtTextField
                label="系统提示词（实际内容）"
                multiline
                rows={9}
                value={editing.systemPrompt}
                onChange={(value) => updateDraft((draft) => ({ ...draft, systemPrompt: value }))}
                description="用于设定翻译角色、语气和约束；内容会原样提交客户端。"
                placeholder="设定翻译角色、语气和输出约束"
              />
              <ExtTextField
                label="用户提示词模板（实际内容）"
                multiline
                rows={9}
                value={editing.userPrompt}
                onChange={(value) => updateDraft((draft) => ({ ...draft, userPrompt: value }))}
                description="可使用 {{from}}、{{to}}、{{text}} 等既有占位符。"
                placeholder="输入任务说明与 {{text}} 占位符"
              />
            </div>
            <div className="flex flex-col gap-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="m-0 text-sm font-bold text-[var(--lh-text-primary)]">
                    语向覆盖规则（{editing.directionOverrides.length}）
                  </h3>
                  <p className="m-0 mt-1 text-xs text-[var(--lh-text-muted)]">
                    仅在匹配源语言和目标语言时覆盖上方提示词；未匹配时使用通用内容。
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onPress={() =>
                    updateDraft((draft) => ({
                      ...draft,
                      directionOverrides: [
                        ...draft.directionOverrides,
                        { source: 'auto', target: 'zh-CN', systemPrompt: '', userPrompt: '' },
                      ],
                    }))
                  }
                  className="h-10 rounded-lg border border-[var(--lh-border)] px-3 text-sm font-semibold text-[var(--lh-text-secondary)]"
                >
                  添加语向覆盖
                </Button>
              </div>
              {editing.directionOverrides.map((override, index) => (
                <div
                  key={`${override.source}-${override.target}-${index}`}
                  className="rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface-2)] p-4"
                >
                  <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[180px_180px_auto]">
                    <ExtSelect
                      label="源语言"
                      selectedKey={override.source}
                      onSelectionChange={(key) =>
                        updateDraft((draft) => ({
                          ...draft,
                          directionOverrides: draft.directionOverrides.map((item, i) =>
                            i === index ? { ...item, source: key } : item,
                          ),
                        }))
                      }
                      items={SOURCE_LANGUAGES}
                    />
                    <ExtSelect
                      label="目标语言"
                      selectedKey={override.target}
                      onSelectionChange={(key) =>
                        updateDraft((draft) => ({
                          ...draft,
                          directionOverrides: draft.directionOverrides.map((item, i) =>
                            i === index ? { ...item, target: key } : item,
                          ),
                        }))
                      }
                      items={TARGET_LANGUAGES}
                    />
                    <ExtAlignedAction>
                      <Button
                        variant="ghost"
                        size="sm"
                        onPress={() =>
                          updateDraft((draft) => ({
                            ...draft,
                            directionOverrides: draft.directionOverrides.filter(
                              (_, i) => i !== index,
                            ),
                          }))
                        }
                        className="h-10 rounded-lg border border-red-200 px-3 text-sm font-semibold text-red-700 dark:border-red-900/60 dark:text-red-400"
                      >
                        移除
                      </Button>
                    </ExtAlignedAction>
                  </div>
                  <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-2">
                    <ExtTextField
                      label="该语向系统提示词"
                      multiline
                      rows={4}
                      value={override.systemPrompt}
                      onChange={(value) =>
                        updateDraft((draft) => ({
                          ...draft,
                          directionOverrides: draft.directionOverrides.map((item, i) =>
                            i === index ? { ...item, systemPrompt: value } : item,
                          ),
                        }))
                      }
                    />
                    <ExtTextField
                      label="该语向用户提示词"
                      multiline
                      rows={4}
                      value={override.userPrompt}
                      onChange={(value) =>
                        updateDraft((draft) => ({
                          ...draft,
                          directionOverrides: draft.directionOverrides.map((item, i) =>
                            i === index ? { ...item, userPrompt: value } : item,
                          ),
                        }))
                      }
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
        <div className="shrink-0 border-t border-[var(--lh-border)] bg-[var(--lh-surface)] px-5 py-4 max-sm:px-4 max-sm:py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1 text-sm font-medium text-red-600 dark:text-red-400">
            {formError ?? ''}
          </div>
          <div className="flex items-center gap-3">
            <Button
              variant="ghost"
              size="sm"
              isDisabled={saving}
              onPress={closeEditor}
              className="h-10 rounded-lg border border-[var(--lh-border-strong)] bg-[var(--lh-surface)] px-4 text-sm font-medium text-[var(--lh-text-primary)]"
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              isDisabled={saving || !canWrite}
              onPress={() => void handleSave()}
              className="h-10 rounded-lg bg-accent px-5 text-sm font-semibold text-accent-fg disabled:opacity-50"
            >
              {saving ? '正在保存…' : '保存并同步至客户端'}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const selectedCard =
    filteredCards.find((item) => item.draft.id === selectedId) ?? filteredCards[0] ?? null;

  return (
    <div className="flex flex-col gap-3 min-[900px]:min-h-0 min-[900px]:flex-1">
      <div className="flex shrink-0 flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="m-0 text-base font-bold text-[var(--lh-text-primary)]">AI 专家</h2>
          <p className="m-0 mt-1 text-sm leading-5 text-[var(--lh-text-secondary)]">
            共 {cards.length} 个，已启用 {enabledCount}{' '}
            个。在目录中选择专家后，可查看适用说明、提示词和语向规则。
          </p>
        </div>
        <Button
          variant="primary"
          size="sm"
          isDisabled={!canWrite}
          onPress={() => openEditor()}
          className="h-10 rounded-lg bg-accent px-4 text-sm font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
        >
          <Plus className="mr-1.5 size-4" />
          新建 AI 专家
        </Button>
      </div>
      <div className="grid shrink-0 grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        <ExtTextField
          label="搜索专家"
          value={query}
          onChange={setQuery}
          placeholder="搜索名称、分类、说明或提示词内容"
        />
        <ExtSelect
          label="分类"
          selectedKey={category}
          onSelectionChange={setCategory}
          items={[
            { id: 'all', label: '全部分类' },
            ...categories.map((item) => ({ id: item, label: item })),
          ]}
        />
        <ExtSelect
          label="来源"
          selectedKey={sourceFilter}
          onSelectionChange={setSourceFilter}
          items={[
            { id: 'all', label: '全部来源' },
            { id: 'builtin', label: '内置' },
            { id: 'custom', label: '自定义' },
          ]}
        />
        <ExtSelect
          label="启用状态"
          selectedKey={enabledFilter}
          onSelectionChange={setEnabledFilter}
          items={[
            { id: 'all', label: '全部状态' },
            { id: 'on', label: '已启用' },
            { id: 'off', label: '已停用' },
          ]}
        />
      </div>
      {feedback ? (
        <div
          role="status"
          className="rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] px-4 py-2.5 text-sm font-medium text-[var(--lh-text-primary)]"
        >
          {feedback}
        </div>
      ) : null}
      {filteredCards.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--lh-border-strong)] bg-[var(--lh-surface)] px-6 py-8 text-center">
          <Search className="mx-auto mb-2 size-5 text-[var(--lh-text-muted)]" />
          <div className="text-sm font-semibold text-[var(--lh-text-primary)]">
            没有匹配的 AI 专家
          </div>
          <p className="m-0 mt-1 text-sm text-[var(--lh-text-muted)]">
            调整搜索词或筛选条件后重试。
          </p>
          <Button
            variant="ghost"
            size="sm"
            onPress={() => {
              setQuery('');
              setCategory('all');
              setSourceFilter('all');
              setEnabledFilter('all');
            }}
            className="mt-3 h-9 rounded-lg border border-[var(--lh-border)] px-3 text-xs font-semibold text-[var(--lh-text-secondary)]"
          >
            清除筛选
          </Button>
        </div>
      ) : (
        <div className="grid grid-cols-1 items-stretch gap-3 min-[900px]:min-h-0 min-[900px]:flex-1 min-[900px]:grid-cols-[260px_minmax(0,1fr)]">
          <div className="block min-[900px]:hidden">
            <ExtSelect
              label="当前专家"
              aria-label="当前专家"
              selectedKey={selectedCard?.draft.id ?? ''}
              onSelectionChange={setSelectedId}
              items={filteredCards.map(({ draft }) => ({
                id: draft.id,
                label: draft.name || draft.id,
              }))}
            />
          </div>
          <aside
            className="hidden min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] min-[900px]:flex"
            aria-label="AI 专家目录"
          >
            <div className="min-h-0 flex-1 overflow-y-auto p-1.5" role="list">
              {filteredCards.map(({ draft, isBuiltin }) => {
                const isDefault = defaultExpertId === draft.id;
                const selected = selectedCard?.draft.id === draft.id;
                return (
                  <button
                    key={draft.id}
                    type="button"
                    role="listitem"
                    aria-pressed={selected}
                    onClick={() => setSelectedId(draft.id)}
                    className={`mb-1 w-full rounded-lg px-2.5 py-2 text-left ${
                      selected ? 'bg-accent-soft' : 'hover:bg-[var(--lh-group)] '
                    }`}
                  >
                    <span className="block truncate text-sm font-semibold text-[var(--lh-text-primary)]">
                      {draft.name || draft.id}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-[var(--lh-text-muted)]">
                      {draft.category} · {isBuiltin ? '内置' : '自定义'} ·{' '}
                      {draft.enabled ? '已启用' : '已停用'}
                      {isDefault ? ' · 默认' : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          </aside>
          {selectedCard ? (
            <section
              className="min-h-0 min-w-0 overflow-y-auto rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] p-4"
              aria-label="AI 专家详情"
            >
              <ExpertDetail
                draft={selectedCard.draft}
                isBuiltin={selectedCard.isBuiltin}
                isDefault={defaultExpertId === selectedCard.draft.id}
                canWrite={canWrite}
                onEdit={() => openEditor(selectedCard.raw)}
                onToggle={(enabled) => void handleToggle(selectedCard.raw, enabled)}
                onSetDefault={() =>
                  void handleSetDefault(selectedCard.draft.id, selectedCard.draft.name)
                }
                onCopy={() => void handleCopy(selectedCard.raw)}
                onDelete={() =>
                  setDeleteTarget({ id: selectedCard.draft.id, name: selectedCard.draft.name })
                }
              />
            </section>
          ) : null}
        </div>
      )}
      <ExtConfirmDialog
        isOpen={Boolean(deleteTarget)}
        title="确认删除 AI 专家"
        description={`确定要从共享配置中删除专家“${deleteTarget?.name ?? ''}”吗？`}
        confirmLabel="确认删除"
        confirmVariant="danger"
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}

function ExpertDetail({
  draft,
  isBuiltin,
  isDefault,
  canWrite,
  onEdit,
  onToggle,
  onSetDefault,
  onCopy,
  onDelete,
}: {
  draft: ExpertDraft;
  isBuiltin: boolean;
  isDefault: boolean;
  canWrite: boolean;
  onEdit: () => void;
  onToggle: (enabled: boolean) => void;
  onSetDefault: () => void;
  onCopy: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="m-0 text-base font-bold text-[var(--lh-text-primary)]">
            {draft.name || draft.id}
          </h3>
          <p className="m-0 mt-1 text-sm leading-6 text-[var(--lh-text-secondary)]">
            {draft.description || '未填写适用说明。'}
          </p>
        </div>
        {isDefault ? (
          <span className="shrink-0 rounded-full bg-accent-soft px-2.5 py-1 text-xs font-semibold text-accent">
            默认
          </span>
        ) : null}
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm md:grid-cols-4">
        <div>
          <dt className="text-xs text-[var(--lh-text-muted)]">分类</dt>
          <dd className="m-0 font-medium text-[var(--lh-text-primary)]">{draft.category}</dd>
        </div>
        <div>
          <dt className="text-xs text-[var(--lh-text-muted)]">来源</dt>
          <dd className="m-0 font-medium text-[var(--lh-text-primary)]">
            {isBuiltin ? '内置专家' : '自定义专家'}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-[var(--lh-text-muted)]">状态</dt>
          <dd className="m-0 font-medium text-[var(--lh-text-primary)]">
            {draft.enabled ? '已启用' : '已停用'}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-[var(--lh-text-muted)]">语向覆盖</dt>
          <dd className="m-0 font-medium text-[var(--lh-text-primary)]">
            {draft.directionOverrides.length
              ? `${draft.directionOverrides.length} 条`
              : '使用通用语向规则'}
          </dd>
        </div>
      </dl>
      <div>
        <h4 className="m-0 text-xs font-semibold text-[var(--lh-text-secondary)]">系统提示词</h4>
        <p className="m-0 mt-1 whitespace-pre-wrap text-sm leading-6 text-[var(--lh-text-secondary)]">
          {draft.systemPrompt || '未设置'}
        </p>
      </div>
      <div>
        <h4 className="m-0 text-xs font-semibold text-[var(--lh-text-secondary)]">用户提示词</h4>
        <p className="m-0 mt-1 whitespace-pre-wrap text-sm leading-6 text-[var(--lh-text-secondary)]">
          {draft.userPrompt || '未设置'}
        </p>
      </div>
      <div>
        <h4 className="m-0 text-xs font-semibold text-[var(--lh-text-secondary)]">语向规则</h4>
        {draft.directionOverrides.length ? (
          <ul className="m-0 mt-1 flex list-none flex-col gap-2 p-0">
            {draft.directionOverrides.map((item, index) => (
              <li
                key={`${item.source}-${item.target}-${index}`}
                className="rounded-lg bg-[var(--lh-surface-2)] px-3 py-2 text-sm dark:bg-slate-950/60"
              >
                <div className="font-medium text-[var(--lh-text-primary)]">
                  {languageName(item.source)} → {languageName(item.target)}
                </div>
                <p className="m-0 mt-1 whitespace-pre-wrap text-[var(--lh-text-secondary)]">
                  {item.systemPrompt || item.userPrompt || '仅指定语向，无额外提示词'}
                </p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-0 mt-1 text-sm text-[var(--lh-text-muted)]">各语向使用上方通用提示词。</p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-[var(--lh-border)] pt-3">
        {!isDefault ? (
          <Button
            variant="ghost"
            size="sm"
            isDisabled={!canWrite}
            onPress={onSetDefault}
            className="h-9 rounded-lg border border-[var(--lh-border)] px-3 text-xs font-semibold text-[var(--lh-text-secondary)]"
          >
            设为默认
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          isDisabled={!canWrite}
          onPress={() => onToggle(!draft.enabled)}
          className="h-9 rounded-lg border border-[var(--lh-border)] px-3 text-xs font-medium text-[var(--lh-text-secondary)]"
        >
          {draft.enabled ? '停用' : '启用'}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          isDisabled={!canWrite}
          onPress={onEdit}
          className="h-9 rounded-lg border border-[var(--lh-border)] px-3 text-xs font-semibold text-[var(--lh-text-primary)]"
        >
          编辑
        </Button>
        {isBuiltin ? (
          <Button
            variant="ghost"
            size="sm"
            isDisabled={!canWrite}
            onPress={onCopy}
            className="h-9 rounded-lg border border-accent/40 px-3 text-xs font-semibold text-accent"
          >
            复制为自定义
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            isDisabled={!canWrite}
            onPress={onDelete}
            className="h-9 rounded-lg border border-red-200 px-3 text-xs font-semibold text-red-700 dark:border-red-900/60 dark:text-red-400"
          >
            删除
          </Button>
        )}
      </div>
    </div>
  );
}

export interface GlossarySectionProps {
  glossaries: JsonObject[];
  canWrite: boolean;
  defaultGlossaryIds?: string[];
  onPatch: (patch: BrowserSettingsPatch) => Promise<PatchResult>;
  onDirtyChange: (dirty: boolean) => void;
  requestLeaveGuard: (action: () => void) => void;
}

export function GlossarySection({
  glossaries,
  canWrite,
  defaultGlossaryIds = [],
  onPatch,
  onDirtyChange,
  requestLeaveGuard,
}: GlossarySectionProps) {
  const [editing, setEditing] = useState<GlossaryDraft | null>(null);
  const [query, setQuery] = useState('');
  const [entryQuery, setEntryQuery] = useState('');
  const [enabledFilter, setEnabledFilter] = useState('all');
  const [langFilter, setLangFilter] = useState('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const cards = glossaries.map((raw, index) => ({ raw, draft: glossaryFromJson(raw, index) }));
  const filteredCards = cards.filter(({ draft }) => {
    const needle = query.trim().toLocaleLowerCase();
    const matchesQuery =
      !needle ||
      [draft.name, ...draft.entries.flatMap((entry) => [entry.source, entry.target, entry.note])]
        .join(' ')
        .toLocaleLowerCase()
        .includes(needle);
    const matchesEnabled =
      enabledFilter === 'all' ||
      (enabledFilter === 'on' && draft.enabled) ||
      (enabledFilter === 'off' && !draft.enabled);
    const matchesLang =
      langFilter === 'all' ||
      draft.entries.some(
        (entry) => entry.sourceLang === langFilter || entry.targetLang === langFilter,
      );
    return matchesQuery && matchesEnabled && matchesLang;
  });
  const openEditor = (raw?: JsonObject) => {
    requestLeaveGuard(() => {
      setEditing(glossaryFromJson(raw, glossaries.length));
      setEntryQuery('');
      setFormError(null);
      setFeedback(null);
      onDirtyChange(false);
    });
  };
  const updateDraft = (updater: (prev: GlossaryDraft) => GlossaryDraft) => {
    onDirtyChange(true);
    setEditing((prev) => (prev ? updater(prev) : null));
  };
  const closeEditor = () => {
    setEditing(null);
    setEntryQuery('');
    setFormError(null);
    onDirtyChange(false);
  };
  const handleSave = async () => {
    if (!editing) return;
    if (!editing.name.trim()) {
      setFormError('请填写术语库名称');
      return;
    }
    for (let index = 0; index < editing.entries.length; index += 1) {
      const entry = editing.entries[index]!;
      if (!entry.source.trim() || !entry.target.trim()) {
        setFormError(`第 ${index + 1} 条术语的源词与目标译词均不能为空`);
        return;
      }
    }
    setSaving(true);
    setFormError(null);
    const res = await onPatch({
      mutationId: createMutationId('gls_upsert'),
      kind: 'glossary',
      operation: 'upsert',
      id: editing.id,
      value: glossaryValue(editing),
    });
    setSaving(false);
    if (!res.ok) {
      setFormError(res.message ?? '保存术语库失败');
      return;
    }
    const savedId = editing.id;
    closeEditor();
    setSelectedId(savedId);
    setFeedback('术语库已保存并同步至客户端');
  };
  const handleToggle = async (raw: JsonObject, enabled: boolean) => {
    const draft = glossaryFromJson(raw);
    const res = await onPatch({
      mutationId: createMutationId('gls_toggle'),
      kind: 'glossary',
      operation: 'upsert',
      id: draft.id,
      value: { ...raw, id: draft.id, name: draft.name, enabled },
    });
    setFeedback(
      res.ok ? `已${enabled ? '启用' : '停用'}术语库 ${draft.name}` : (res.message ?? '更新失败'),
    );
  };
  const handleSetDefault = async (id: string, name: string) => {
    const next = defaultGlossaryIds.includes(id)
      ? defaultGlossaryIds.filter((item) => item !== id)
      : [...defaultGlossaryIds, id];
    const res = await onPatch({
      mutationId: createMutationId('pref_default_glossary'),
      kind: 'preferences',
      operation: 'set',
      value: { scenePrefs: { defaultGlossaryIds: next } },
    });
    setFeedback(
      res.ok
        ? `${next.includes(id) ? '已加入' : '已移出'}默认术语库：${name}`
        : (res.message ?? '默认术语库更新失败'),
    );
  };
  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    const res = await onPatch({
      mutationId: createMutationId('gls_del'),
      kind: 'glossary',
      operation: 'delete',
      id: target.id,
    });
    setFeedback(res.ok ? `已删除术语库 ${target.name}` : (res.message ?? '删除失败'));
  };

  if (editing) {
    const visibleEntries = editing.entries.filter((entry) => {
      const needle = entryQuery.trim().toLocaleLowerCase();
      return (
        !needle ||
        [entry.source, entry.target, entry.sourceLang, entry.targetLang, entry.note]
          .join(' ')
          .toLocaleLowerCase()
          .includes(needle)
      );
    });
    return (
      <div className="flex w-full flex-col overflow-hidden rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] shadow-sm min-[900px]:min-h-0 min-[900px]:flex-1 [&_[data-slot=input]]:box-border [&_[data-slot=input]]:!h-10 [&_[data-slot=input]]:!py-0 [&_[data-slot=input]]:!text-sm [&_[data-slot=input]]:!leading-5">
        <div className="shrink-0 border-b border-[var(--lh-border)] px-4 py-3">
          <button
            type="button"
            onClick={closeEditor}
            className="mb-2 text-xs font-semibold text-[var(--lh-text-muted)] hover:text-[var(--lh-text-primary)]"
          >
            ← 返回术语库目录
          </button>
          <h2 className="m-0 text-lg font-bold text-[var(--lh-text-primary)]">
            {editing.isNew ? '新建术语库' : `编辑术语库：${editing.name || editing.id}`}
          </h2>
          <p className="m-0 mt-1 text-sm leading-6 text-[var(--lh-text-muted)]">
            术语库只在匹配源语言和目标语言时固定译法；条目启停与备注保存后同时作用于客户端。
          </p>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-5 pb-8 max-sm:p-4">
          <div className="flex flex-col gap-6">
            <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-[minmax(0,1.5fr)_240px]">
              <ExtTextField
                label="术语库名称"
                value={editing.name}
                onChange={(value) => updateDraft((draft) => ({ ...draft, name: value }))}
                placeholder="例如：产品与领域核心术语"
              />
              <ExtControlSlot label="启用此术语库" description="停用后不会参与翻译匹配。">
                <Switch
                  aria-label="启用此术语库"
                  size="sm"
                  isSelected={editing.enabled}
                  onChange={(value) => updateDraft((draft) => ({ ...draft, enabled: value }))}
                >
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                </Switch>
              </ExtControlSlot>
            </div>
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div>
                <h3 className="m-0 text-sm font-bold text-[var(--lh-text-primary)]">
                  术语条目（{editing.entries.length}）
                </h3>
                <p className="m-0 mt-1 text-xs text-[var(--lh-text-muted)]">
                  搜索只影响当前编辑视图，隐藏条目仍会在保存时保留。
                </p>
              </div>
              <div className="flex min-w-[260px] flex-1 items-start justify-end gap-3 sm:max-w-xl">
                <div className="min-w-0 flex-1">
                  <ExtTextField
                    label="搜索条目"
                    value={entryQuery}
                    onChange={setEntryQuery}
                    placeholder="源词、译词、语向或备注"
                  />
                </div>
                <ExtAlignedAction>
                  <Button
                    variant="ghost"
                    size="sm"
                    onPress={() =>
                      updateDraft((draft) => ({
                        ...draft,
                        entries: [
                          ...draft.entries,
                          {
                            id: createMutationId('term'),
                            source: '',
                            target: '',
                            sourceLang: 'auto',
                            targetLang: 'zh-CN',
                            enabled: true,
                            note: '',
                          },
                        ],
                      }))
                    }
                    className="h-10 shrink-0 rounded-lg border border-[var(--lh-border)] px-3 text-sm font-semibold text-[var(--lh-text-primary)]"
                  >
                    <Plus className="mr-1 size-4" />
                    添加条目
                  </Button>
                </ExtAlignedAction>
              </div>
            </div>
            {editing.entries.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--lh-border)] bg-[var(--lh-surface-2)] p-8 text-center text-sm text-[var(--lh-text-muted)]">
                暂无术语条目，点击“添加条目”录入固定译法。
              </div>
            ) : visibleEntries.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--lh-border)] bg-[var(--lh-surface-2)] p-8 text-center text-sm text-[var(--lh-text-muted)]">
                没有匹配的术语条目，搜索不会改变已保存数据。
              </div>
            ) : (
              <div className="flex flex-col gap-4">
                {visibleEntries.map((entry) => {
                  const index = editing.entries.findIndex((item) => item.id === entry.id);
                  return (
                    <div
                      key={entry.id}
                      className="rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface-2)] p-4"
                    >
                      <div className="grid grid-cols-1 items-start gap-3 md:grid-cols-2">
                        <ExtTextField
                          label="源词"
                          value={entry.source}
                          onChange={(value) =>
                            updateDraft((draft) => ({
                              ...draft,
                              entries: draft.entries.map((item, i) =>
                                i === index ? { ...item, source: value } : item,
                              ),
                            }))
                          }
                          placeholder="原文术语"
                        />
                        <ExtTextField
                          label="目标译词"
                          value={entry.target}
                          onChange={(value) =>
                            updateDraft((draft) => ({
                              ...draft,
                              entries: draft.entries.map((item, i) =>
                                i === index ? { ...item, target: value } : item,
                              ),
                            }))
                          }
                          placeholder="固定译法"
                        />
                      </div>
                      <div className="mt-3 grid grid-cols-1 items-start gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                        <ExtSelect
                          label="源语言"
                          selectedKey={entry.sourceLang}
                          onSelectionChange={(key) =>
                            updateDraft((draft) => ({
                              ...draft,
                              entries: draft.entries.map((item, i) =>
                                i === index ? { ...item, sourceLang: key } : item,
                              ),
                            }))
                          }
                          items={SOURCE_LANGUAGES}
                        />
                        <ExtSelect
                          label="目标语言"
                          selectedKey={entry.targetLang}
                          onSelectionChange={(key) =>
                            updateDraft((draft) => ({
                              ...draft,
                              entries: draft.entries.map((item, i) =>
                                i === index ? { ...item, targetLang: key } : item,
                              ),
                            }))
                          }
                          items={TARGET_LANGUAGES}
                        />
                        <ExtAlignedAction>
                          <Button
                            variant="ghost"
                            size="sm"
                            onPress={() =>
                              updateDraft((draft) => ({
                                ...draft,
                                entries: draft.entries.filter((item) => item.id !== entry.id),
                              }))
                            }
                            className="h-10 rounded-lg border border-red-200 px-3 text-sm font-semibold text-red-700 dark:border-red-900/60 dark:text-red-400"
                          >
                            移除
                          </Button>
                        </ExtAlignedAction>
                      </div>
                      <div className="mt-3 grid grid-cols-1 items-start gap-3 lg:grid-cols-[minmax(0,1fr)_220px]">
                        <ExtTextField
                          label="备注说明（可选）"
                          value={entry.note}
                          onChange={(value) =>
                            updateDraft((draft) => ({
                              ...draft,
                              entries: draft.entries.map((item, i) =>
                                i === index ? { ...item, note: value } : item,
                              ),
                            }))
                          }
                          placeholder="上下文或词性说明"
                        />
                        <ExtControlSlot label="启用此条目">
                          <Switch
                            aria-label="启用此条目"
                            size="sm"
                            isSelected={entry.enabled}
                            onChange={(value) =>
                              updateDraft((draft) => ({
                                ...draft,
                                entries: draft.entries.map((item, i) =>
                                  i === index ? { ...item, enabled: value } : item,
                                ),
                              }))
                            }
                          >
                            <Switch.Control>
                              <Switch.Thumb />
                            </Switch.Control>
                          </Switch>
                        </ExtControlSlot>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
        <div className="shrink-0 border-t border-[var(--lh-border)] bg-[var(--lh-surface)] px-5 py-4 max-sm:px-4 max-sm:py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1 text-sm font-medium text-red-600 dark:text-red-400">
            {formError ?? ''}
          </div>
          <div className="flex items-center gap-3">
            <Button
              variant="ghost"
              size="sm"
              isDisabled={saving}
              onPress={closeEditor}
              className="h-10 rounded-lg border border-[var(--lh-border-strong)] bg-[var(--lh-surface)] px-4 text-sm font-medium text-[var(--lh-text-primary)]"
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              isDisabled={saving || !canWrite}
              onPress={() => void handleSave()}
              className="h-10 rounded-lg bg-accent px-5 text-sm font-semibold text-accent-fg disabled:opacity-50"
            >
              {saving ? '正在保存…' : '保存并同步至客户端'}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const selectedCard =
    filteredCards.find((item) => item.draft.id === selectedId) ?? filteredCards[0] ?? null;

  return (
    <div className="flex flex-col gap-3 min-[900px]:min-h-0 min-[900px]:flex-1">
      <div className="flex shrink-0 flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="m-0 text-base font-bold text-[var(--lh-text-primary)]">术语库</h2>
          <p className="m-0 mt-1 text-sm leading-5 text-[var(--lh-text-secondary)]">
            共 {cards.length} 个共享术语库。选择词库后查看全部词条、语向和启用状态。
          </p>
        </div>
        <Button
          variant="primary"
          size="sm"
          isDisabled={!canWrite}
          onPress={() => openEditor()}
          className="h-10 rounded-lg bg-accent px-4 text-sm font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
        >
          <Plus className="mr-1.5 size-4" />
          新建术语库
        </Button>
      </div>
      <div className="grid shrink-0 grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_180px_180px]">
        <ExtTextField
          label="搜索术语库或条目"
          value={query}
          onChange={setQuery}
          placeholder="按库名、源词、译词或备注查找"
        />
        <ExtSelect
          label="启用状态"
          selectedKey={enabledFilter}
          onSelectionChange={setEnabledFilter}
          items={[
            { id: 'all', label: '全部状态' },
            { id: 'on', label: '已启用' },
            { id: 'off', label: '已停用' },
          ]}
        />
        <ExtSelect
          label="语向"
          selectedKey={langFilter}
          onSelectionChange={setLangFilter}
          items={[
            { id: 'all', label: '全部语向' },
            ...TARGET_LANGUAGES.map((item) => ({ id: item.id, label: item.label })),
          ]}
        />
      </div>
      {feedback ? (
        <div
          role="status"
          className="rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] px-4 py-2.5 text-sm font-medium text-[var(--lh-text-primary)]"
        >
          {feedback}
        </div>
      ) : null}
      {filteredCards.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--lh-border-strong)] bg-[var(--lh-surface)] px-6 py-8 text-center">
          <BookOpen className="mx-auto mb-2 size-5 text-[var(--lh-text-muted)]" />
          <div className="text-sm font-semibold text-[var(--lh-text-primary)]">
            没有匹配的术语库或条目
          </div>
          <p className="m-0 mt-1 text-sm text-[var(--lh-text-muted)]">
            调整搜索词、启用状态或语向后重试。
          </p>
          <Button
            variant="ghost"
            size="sm"
            onPress={() => {
              setQuery('');
              setEnabledFilter('all');
              setLangFilter('all');
            }}
            className="mt-3 h-9 rounded-lg border border-[var(--lh-border)] px-3 text-xs font-semibold text-[var(--lh-text-secondary)]"
          >
            清除筛选
          </Button>
        </div>
      ) : (
        <div className="grid grid-cols-1 items-stretch gap-3 min-[900px]:min-h-0 min-[900px]:flex-1 min-[900px]:grid-cols-[260px_minmax(0,1fr)]">
          <div className="block min-[900px]:hidden">
            <ExtSelect
              label="当前术语库"
              aria-label="当前术语库"
              selectedKey={selectedCard?.draft.id ?? ''}
              onSelectionChange={setSelectedId}
              items={filteredCards.map(({ draft }) => ({
                id: draft.id,
                label: draft.name || draft.id,
              }))}
            />
          </div>
          <aside
            className="hidden min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] min-[900px]:flex"
            aria-label="术语库目录"
          >
            <div className="min-h-0 flex-1 overflow-y-auto p-1.5" role="list">
              {filteredCards.map(({ draft }) => {
                const isDefault = defaultGlossaryIds.includes(draft.id);
                const selected = selectedCard?.draft.id === draft.id;
                const enabledCount = draft.entries.filter((entry) => entry.enabled).length;
                return (
                  <button
                    key={draft.id}
                    type="button"
                    role="listitem"
                    aria-pressed={selected}
                    onClick={() => setSelectedId(draft.id)}
                    className={`mb-1 w-full rounded-lg px-2.5 py-2 text-left ${
                      selected ? 'bg-accent-soft' : 'hover:bg-[var(--lh-group)] '
                    }`}
                  >
                    <span className="block truncate text-sm font-semibold text-[var(--lh-text-primary)]">
                      {draft.name || draft.id}
                      {isDefault ? ' · 默认' : ''}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-[var(--lh-text-muted)]">
                      {draft.enabled ? '已启用' : '已停用'} · {enabledCount}/{draft.entries.length}{' '}
                      条启用
                    </span>
                  </button>
                );
              })}
            </div>
          </aside>
          {selectedCard ? (
            <section
              className="min-h-0 min-w-0 overflow-y-auto rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] p-4"
              aria-label="术语库详情"
            >
              <GlossaryDetail
                draft={selectedCard.draft}
                isDefault={defaultGlossaryIds.includes(selectedCard.draft.id)}
                canWrite={canWrite}
                onEdit={() => openEditor(selectedCard.raw)}
                onToggle={(enabled) => void handleToggle(selectedCard.raw, enabled)}
                onSetDefault={() =>
                  void handleSetDefault(selectedCard.draft.id, selectedCard.draft.name)
                }
                onDelete={() =>
                  setDeleteTarget({
                    id: selectedCard.draft.id,
                    name: selectedCard.draft.name,
                  })
                }
              />
            </section>
          ) : null}
        </div>
      )}
      <ExtConfirmDialog
        isOpen={Boolean(deleteTarget)}
        title="确认删除术语库"
        description={`确定要从共享配置中删除术语库“${deleteTarget?.name ?? ''}”吗？`}
        confirmLabel="确认删除"
        confirmVariant="danger"
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}

function GlossaryDetail({
  draft,
  isDefault,
  canWrite,
  onEdit,
  onToggle,
  onSetDefault,
  onDelete,
}: {
  draft: GlossaryDraft;
  isDefault: boolean;
  canWrite: boolean;
  onEdit: () => void;
  onToggle: (enabled: boolean) => void;
  onSetDefault: () => void;
  onDelete: () => void;
}) {
  const enabledCount = draft.entries.filter((entry) => entry.enabled).length;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="m-0 text-base font-bold text-[var(--lh-text-primary)]">
            {draft.name || draft.id}
          </h3>
          <p className="m-0 mt-1 text-sm leading-5 text-[var(--lh-text-secondary)]">
            {draft.enabled ? '已启用' : '已停用'} · {enabledCount}/{draft.entries.length} 条启用
            {isDefault ? ' · 默认术语库' : ''}
          </p>
        </div>
      </div>
      {draft.entries.length === 0 ? (
        <p className="m-0 text-sm text-[var(--lh-text-muted)]">暂无术语条目。</p>
      ) : (
        <div className="max-h-80 overflow-auto">
          <table className="w-full border-collapse text-[13px] leading-normal [&_th]:border-b [&_td]:border-b [&_th]:border-[var(--lh-border)] [&_td]:border-[var(--lh-border)] [&_th]:px-2.5 [&_td]:px-2.5 [&_th]:py-2 [&_td]:py-2 [&_th]:text-left [&_td]:text-left [&_th]:align-top [&_td]:align-top [&_th]:text-xs [&_th]:font-semibold [&_th]:text-slate-500 dark:[&_th]:text-slate-400">
            <thead className="sticky top-0 bg-[var(--lh-surface)]">
              <tr>
                <th>源词</th>
                <th>译词</th>
                <th>语向</th>
                <th>备注</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {draft.entries.map((entry) => (
                <tr key={entry.id}>
                  <td>{entry.source || '—'}</td>
                  <td>{entry.target || '—'}</td>
                  <td>
                    {languageName(entry.sourceLang)} → {languageName(entry.targetLang)}
                  </td>
                  <td>{entry.note || '—'}</td>
                  <td>{entry.enabled ? '启用' : '停用'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 border-t border-[var(--lh-border)] pt-3">
        <Button
          variant="ghost"
          size="sm"
          isDisabled={!canWrite}
          onPress={onSetDefault}
          className="h-9 rounded-lg border border-[var(--lh-border)] px-3 text-xs font-semibold text-[var(--lh-text-secondary)]"
        >
          {isDefault ? '移出默认' : '设为默认'}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          isDisabled={!canWrite}
          onPress={() => onToggle(!draft.enabled)}
          className="h-9 rounded-lg border border-[var(--lh-border)] px-3 text-xs font-medium text-[var(--lh-text-secondary)]"
        >
          {draft.enabled ? '停用' : '启用'}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          isDisabled={!canWrite}
          onPress={onEdit}
          className="h-9 rounded-lg border border-[var(--lh-border)] px-3 text-xs font-semibold text-[var(--lh-text-primary)]"
        >
          编辑条目
        </Button>
        <Button
          variant="ghost"
          size="sm"
          isDisabled={!canWrite}
          onPress={onDelete}
          className="h-9 rounded-lg border border-red-200 px-3 text-xs font-semibold text-red-700 dark:border-red-900/60 dark:text-red-400"
        >
          删除
        </Button>
      </div>
    </div>
  );
}
