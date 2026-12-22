import { useEffect, useRef, useState } from 'react';
import { Button } from '@heroui/react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  Eye,
  EyeOff,
  Languages,
  Plus,
  RefreshCw,
  Star,
} from 'lucide-react';
import type { BrowserSettingsPatch, JsonObject, SecretOperation } from '../shared/contract';
import {
  ExtConfirmDialog,
  ExtSelect,
  ExtSwitch,
  ExtTextField,
  sendRuntimeMessage,
} from '../ui/controls';
import { ExtRankBadge, ExtServiceOrderPreviewBar, ExtStatusBadge } from '../ui/primitives';
import {
  DEFAULT_DEEPLX_ENDPOINT,
  KEYLESS_BUILTIN_PROTOCOLS,
  MAX_ENABLED_PROVIDERS,
  PROVIDER_PROTOCOLS,
  type ProviderDraft,
  type ProviderProtocolType,
  applyProtocolChange,
  createMutationId,
  getProtocolMeta,
  providerFromJson,
  serializeProviderDraft,
} from './types';

function isBuiltinKeyless(raw: JsonObject): boolean {
  return (
    raw.builtin === true ||
    raw.type === 'google-free' ||
    raw.type === 'microsoft-free' ||
    raw.type === 'bilibili'
  );
}

export interface ProviderSectionProps {
  providers: JsonObject[];
  canWrite: boolean;
  canTranslate: boolean;
  onPatch: (patch: BrowserSettingsPatch) => Promise<{ ok: boolean; message?: string }>;
  onDirtyChange: (dirty: boolean) => void;
  onEditingChange?: (editing: boolean) => void;
  requestLeaveGuard: (action: () => void) => void;
}

export function ProviderSection({
  providers,
  canWrite,
  canTranslate,
  onPatch,
  onDirtyChange,
  onEditingChange,
  requestLeaveGuard,
}: ProviderSectionProps) {
  const [editing, setEditing] = useState<ProviderDraft | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [nameQuery, setNameQuery] = useState('');
  const [protocolFilter, setProtocolFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [testingId, setTestingId] = useState<string | null>(null);
  const [draftTestStatus, setDraftTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>(
    'idle',
  );
  const [draftTestMessage, setDraftTestMessage] = useState<string>('');
  const draftTestSeqRef = useRef(0);
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});

  useEffect(() => {
    onEditingChange?.(Boolean(editing));
    return () => onEditingChange?.(false);
  }, [editing, onEditingChange]);

  useEffect(() => {
    draftTestSeqRef.current += 1;
  }, [editing]);

  const openEditor = (raw?: JsonObject) => {
    requestLeaveGuard(() => {
      const draft = providerFromJson(raw);
      if (!raw && providers.filter((p) => p.enabled !== false).length >= MAX_ENABLED_PROVIDERS) {
        draft.enabled = false;
      }
      setEditing(draft);
      setRevealedSecrets({});
      setFormError(null);
      setDraftTestStatus('idle');
      setDraftTestMessage('');
      setFeedback(null);
      onDirtyChange(false);
    });
  };

  const closeEditor = () => {
    setEditing(null);
    setRevealedSecrets({});
    setFormError(null);
    setDraftTestStatus('idle');
    setDraftTestMessage('');
    onDirtyChange(false);
  };

  const updateDraft = (updater: (prev: ProviderDraft) => ProviderDraft) => {
    setDraftTestStatus('idle');
    setDraftTestMessage('');
    onDirtyChange(true);
    setEditing((prev) => (prev ? updater(prev) : null));
  };

  const handleProtocolChange = (nextType: ProviderProtocolType) => {
    updateDraft((prev) => applyProtocolChange(prev, nextType));
  };

  const handleSave = async () => {
    if (!editing) return;
    if (editing.enabled) {
      const otherEnabled = providers.filter(
        (p) => p.enabled !== false && p.id !== editing.id,
      ).length;
      if (otherEnabled >= MAX_ENABLED_PROVIDERS) {
        setFormError(
          `最多同时启用 ${MAX_ENABLED_PROVIDERS} 个翻译服务，请先停用其他服务或关闭“启用此实例”`,
        );
        return;
      }
    }
    const { value, secretOperations, error } = serializeProviderDraft(editing);
    if (error) {
      setFormError(error);
      return;
    }
    setSaving(true);
    setFormError(null);
    const res = await onPatch({
      mutationId: createMutationId('prov_upsert'),
      kind: 'provider',
      operation: 'upsert',
      id: editing.id,
      value,
      secretOperations,
    });
    setSaving(false);
    if (!res.ok) {
      setFormError(res.message ?? '保存服务失败');
      return;
    }
    // 保存成功后立即清除敏感输入并关闭草稿。
    setEditing(null);
    setRevealedSecrets({});
    onDirtyChange(false);
    setFeedback('服务实例已保存并同步至客户端');
  };

  const handleQuickToggle = async (raw: JsonObject, enabled: boolean) => {
    if (enabled && raw.enabled === false) {
      const currentEnabled = providers.filter((p) => p.enabled !== false).length;
      if (currentEnabled >= MAX_ENABLED_PROVIDERS) {
        setFeedback(`最多同时启用 ${MAX_ENABLED_PROVIDERS} 个翻译服务，请先停用其他服务`);
        return;
      }
    }
    const draft = providerFromJson(raw);
    draft.enabled = enabled;
    const { value, secretOperations } = serializeProviderDraft(draft);
    const res = await onPatch({
      mutationId: createMutationId('prov_toggle'),
      kind: 'provider',
      operation: 'upsert',
      id: draft.id,
      value,
      secretOperations,
    });
    setFeedback(
      res.ok ? `已${enabled ? '启用' : '停用'} ${draft.name}` : (res.message ?? '操作失败'),
    );
  };

  const handleSetDefault = async (raw: JsonObject) => {
    if (raw.enabled === false) {
      const currentEnabled = providers.filter((p) => p.enabled !== false).length;
      if (currentEnabled >= MAX_ENABLED_PROVIDERS) {
        setFeedback(`最多同时启用 ${MAX_ENABLED_PROVIDERS} 个翻译服务，请先停用其他服务`);
        return;
      }
    }
    const draft = providerFromJson(raw);
    const ids = providers.map((p) => (typeof p.id === 'string' ? p.id : '')).filter(Boolean);
    const needsUpsert = !draft.enabled || !draft.isDefault;
    if (needsUpsert) {
      draft.isDefault = true;
      draft.enabled = true;
      const { value, secretOperations } = serializeProviderDraft(draft);
      const res = await onPatch({
        mutationId: createMutationId('prov_default'),
        kind: 'provider',
        operation: 'upsert',
        id: draft.id,
        value,
        secretOperations,
      });
      if (!res.ok) {
        setFeedback(res.message ?? '置顶首选服务失败');
        return;
      }
    }
    const reorderedIds = [draft.id, ...ids.filter((id) => id !== draft.id)];
    if (ids[0] !== draft.id && reorderedIds.length === ids.length) {
      const orderRes = await onPatch({
        mutationId: createMutationId('prov_default_order'),
        kind: 'providerOrder',
        operation: 'reorder',
        value: reorderedIds,
      });
      if (!orderRes.ok) {
        setFeedback(orderRes.message ?? '同步服务顺序失败');
        return;
      }
    }
    setFeedback(`已将 ${draft.name} 置顶为首选服务 (#1)`);
  };

  const handleTest = async (id: string, name: string) => {
    setTestingId(id);
    setFeedback(`正在测试 ${name}，这次请求会计入该服务的用量。`);
    const res = await sendRuntimeMessage<{ text: string; latencyMs?: number }>({
      type: 'options/provider-test',
      instanceId: id,
    });
    setTestingId(null);
    if (res.ok) {
      const latency = typeof res.latencyMs === 'number' ? `（${res.latencyMs} ms）` : '';
      setFeedback(`${name} 连接成功${latency}：${res.text}`);
    } else {
      setFeedback(res.message);
    }
  };

  const handleTestDraft = async () => {
    if (!editing) return;
    const { value, secretOperations, error } = serializeProviderDraft(editing);
    if (error) {
      setFormError(error);
      setDraftTestStatus('error');
      setDraftTestMessage('');
      return;
    }
    const seq = ++draftTestSeqRef.current;
    setFormError(null);
    setDraftTestStatus('testing');
    setDraftTestMessage('正在测试当前配置，这次请求会计入该服务的用量。');
    const res = await sendRuntimeMessage<{ text: string; latencyMs?: number }>({
      type: 'options/provider-test',
      instanceId: editing.isNew ? undefined : editing.id,
      value,
      secretOperations,
    });
    if (seq !== draftTestSeqRef.current) return;
    if (res.ok) {
      const latency = typeof res.latencyMs === 'number' ? `（${res.latencyMs} ms）` : '';
      setDraftTestStatus('success');
      setDraftTestMessage(`连接成功${latency}：${res.text}`);
    } else {
      setDraftTestStatus('error');
      setDraftTestMessage(res.message || '测试失败');
    }
  };

  const handleMove = async (index: number, delta: -1 | 1) => {
    const ids = providers.map((p) => (typeof p.id === 'string' ? p.id : '')).filter(Boolean);
    const target = index + delta;
    if (target < 0 || target >= ids.length) return;
    const swapped = [...ids];
    const tmp = swapped[index]!;
    swapped[index] = swapped[target]!;
    swapped[target] = tmp;
    const res = await onPatch({
      mutationId: createMutationId('prov_order'),
      kind: 'providerOrder',
      operation: 'reorder',
      value: swapped,
    });
    setFeedback(res.ok ? '服务排序已更新' : (res.message ?? '排序更新失败'));
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const targetRaw = providers.find((item) => item.id === deleteTarget.id);
    if (targetRaw && isBuiltinKeyless(targetRaw)) {
      setDeleteTarget(null);
      return;
    }
    const target = deleteTarget;
    setDeleteTarget(null);
    const res = await onPatch({
      mutationId: createMutationId('prov_del'),
      kind: 'provider',
      operation: 'delete',
      id: target.id,
    });
    setFeedback(res.ok ? `已删除服务 ${target.name}` : (res.message ?? '删除失败'));
  };

  const meta = editing ? getProtocolMeta(editing.type) : null;
  const renderSecretFields = () => {
    if (!editing || !meta) return null;
    return meta.secretFields.map((s) => {
      const secState = editing.secrets[s.field] ?? {
        configured: false,
        operation: 'keep' as SecretOperation,
        newValue: '',
      };
      const revealed = Boolean(revealedSecrets[s.field]);
      const pendingClear = secState.configured && secState.operation === 'clear';
      const placeholder = pendingClear
        ? '保存后将清除已存密钥，输入新值可改为替换'
        : secState.configured
          ? '已配置密钥，留空保留原有密钥，输入新值将替换'
          : '可选，留空表示不需要密钥';
      return (
        <div key={s.field} className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-[var(--lh-text-primary)]">{s.label}</span>
              {secState.configured ? (
                <span
                  className={`inline-block rounded-md px-2 py-0.5 text-xs font-medium ${
                    pendingClear
                      ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
                      : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                  }`}
                >
                  {pendingClear ? '保存后清除' : '已配置'}
                </span>
              ) : null}
            </div>
            {secState.configured ? (
              <button
                type="button"
                onClick={() =>
                  updateDraft((d) => ({
                    ...d,
                    secrets: {
                      ...d.secrets,
                      [s.field]: {
                        ...secState,
                        operation: pendingClear ? 'keep' : 'clear',
                        newValue: '',
                      },
                    },
                  }))
                }
                className="cursor-pointer rounded-md px-2 py-0.5 text-xs font-medium text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)] hover:text-[var(--lh-text-primary)]"
              >
                {pendingClear ? '取消清除' : '清除密钥'}
              </button>
            ) : null}
          </div>
          <ExtTextField
            label=""
            ariaLabel={s.label}
            type={revealed ? 'text' : 'password'}
            value={secState.newValue}
            onChange={(v) =>
              updateDraft((d) => ({
                ...d,
                secrets: {
                  ...d.secrets,
                  [s.field]: {
                    ...secState,
                    operation: v.trim() ? 'set' : 'keep',
                    newValue: v,
                  },
                },
              }))
            }
            placeholder={placeholder}
            endAdornment={
              <button
                type="button"
                aria-label={revealed ? `隐藏 ${s.label}` : `显示 ${s.label}`}
                onClick={() =>
                  setRevealedSecrets((prev) => ({
                    ...prev,
                    [s.field]: !prev[s.field],
                  }))
                }
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)] hover:text-[var(--lh-text-primary)]"
              >
                {revealed ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </button>
            }
          />
        </div>
      );
    });
  };
  const enabledCount = providers.filter((p) => p.enabled !== false).length;
  const visibleProviders = providers
    .map((raw, index) => ({ raw, index }))
    .filter(({ raw }) => {
      const name = typeof raw.name === 'string' ? raw.name : '';
      const type = typeof raw.type === 'string' ? raw.type : 'openai';
      const enabled = raw.enabled !== false;
      const needle = nameQuery.trim().toLocaleLowerCase();
      if (needle && !name.toLocaleLowerCase().includes(needle)) return false;
      if (protocolFilter !== 'all' && type !== protocolFilter) return false;
      if (statusFilter === 'on' && !enabled) return false;
      if (statusFilter === 'off' && enabled) return false;
      return true;
    });

  return (
    <div
      className={`flex flex-col gap-4 ${editing ? 'min-[900px]:min-h-0 min-[900px]:flex-1' : ''}`}
    >
      {!editing ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200/90 bg-[var(--lh-surface)] px-5 py-3.5 shadow-2xs">
            <div>
              <div className="text-sm font-semibold text-[var(--lh-text-primary)]">
                共 {providers.length} 个服务实例 · 已启用 {enabledCount}/{MAX_ENABLED_PROVIDERS} 个
              </div>
              <div className="mt-0.5 text-xs text-[var(--lh-text-muted)]">
                最多同时启用 {MAX_ENABLED_PROVIDERS}{' '}
                个翻译服务；已有服务密钥仅显示配置状态，不回传明文。
              </div>
            </div>
            <Button
              variant="primary"
              size="sm"
              isDisabled={!canWrite}
              onPress={() => openEditor(undefined)}
              className="h-10 rounded-lg bg-accent px-4 text-sm font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
            >
              <Plus className="mr-1.5 size-4" />
              新建服务实例
            </Button>
          </div>

          {feedback ? (
            <div
              role="status"
              className="rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] px-4 py-2.5 text-xs font-medium text-[var(--lh-text-primary)] shadow-2xs"
            >
              {feedback}
            </div>
          ) : null}
        </>
      ) : null}

      {editing && meta ? (
        <div className="flex w-full flex-col overflow-hidden rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] shadow-sm min-[900px]:min-h-0 min-[900px]:flex-1 [&_[data-slot=input]]:box-border [&_[data-slot=input]]:!h-10 [&_[data-slot=input]]:!py-0 [&_[data-slot=input]]:!text-sm [&_[data-slot=input]]:!leading-5">
          <div className="shrink-0 border-b border-[var(--lh-border)] px-5 py-4">
            <h2 className="m-0 text-base font-bold text-[var(--lh-text-primary)]">
              {editing.isNew ? '新建服务实例' : `编辑服务：${editing.name || editing.id}`}
            </h2>
            <p className="m-0 mt-1 text-xs leading-5 text-[var(--lh-text-muted)]">
              保存后同时作用于客户端。密钥输入在保存、取消或离开时自动清除。
            </p>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-5 pb-8 max-sm:p-4">
            <div className="flex flex-col gap-6">
              <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-2">
                <ExtTextField
                  label="实例名称"
                  value={editing.name}
                  onChange={(v) => updateDraft((d) => ({ ...d, name: v }))}
                  placeholder="例如：OpenAI 主力翻译"
                />
                <ExtSelect
                  label="服务协议类型"
                  selectedKey={editing.type}
                  onSelectionChange={(k) => handleProtocolChange(k as ProviderProtocolType)}
                  items={PROVIDER_PROTOCOLS.map((p) => ({ id: p.id, label: p.label }))}
                />
              </div>

              <div className="flex flex-col [&>*]:border-b [&>*]:border-[var(--lh-border)] [&>*]:py-3.5 [&>*:last-child]:border-b-0">
                <ExtSwitch
                  label="启用此实例"
                  isSelected={editing.enabled}
                  onChange={(v) => updateDraft((d) => ({ ...d, enabled: v }))}
                />
                <ExtSwitch
                  label="设为首选服务"
                  isSelected={editing.isDefault}
                  onChange={(v) => updateDraft((d) => ({ ...d, isDefault: v }))}
                />
              </div>
              <ExtSelect
                label="请求触发模式"
                selectedKey={editing.requestMode}
                onSelectionChange={(k) =>
                  updateDraft((d) => ({ ...d, requestMode: k === 'manual' ? 'manual' : 'auto' }))
                }
                items={[
                  { id: 'auto', label: '自动随任务发起' },
                  { id: 'manual', label: '仅手动点选时请求' },
                ]}
              />

              {meta.category === 'chat' ? (
                <>
                  <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-2">
                    <ExtTextField
                      label="接口地址 (Base URL)"
                      value={editing.baseUrl}
                      onChange={(v) => updateDraft((d) => ({ ...d, baseUrl: v }))}
                      placeholder={meta.baseUrlPlaceholder ?? meta.defaultBaseUrl ?? 'https://...'}
                    />
                    <ExtTextField
                      label="模型名称 (Model)"
                      value={editing.model}
                      onChange={(v) => updateDraft((d) => ({ ...d, model: v }))}
                      placeholder={meta.modelPlaceholder ?? '模型名称'}
                    />
                  </div>
                  {renderSecretFields()}
                  {editing.type === 'azure-openai' ? (
                    <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-2">
                      <ExtTextField
                        label="Deployment 名称"
                        value={editing.deployment}
                        onChange={(v) => updateDraft((d) => ({ ...d, deployment: v }))}
                      />
                      <ExtTextField
                        label="API Version"
                        value={editing.apiVersion}
                        onChange={(v) => updateDraft((d) => ({ ...d, apiVersion: v }))}
                        placeholder="2024-10-21"
                      />
                    </div>
                  ) : null}
                  <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-[repeat(auto-fit,minmax(220px,1fr))]">
                    <ExtTextField
                      label="采样温度 (可选)"
                      value={editing.temperature}
                      onChange={(v) => updateDraft((d) => ({ ...d, temperature: v }))}
                      placeholder="遵循服务默认"
                    />
                    <ExtTextField
                      label="最大输出 Token (可选)"
                      value={editing.maxTokens}
                      onChange={(v) => updateDraft((d) => ({ ...d, maxTokens: v }))}
                      placeholder="例如 2048"
                    />
                    <ExtTextField
                      label="超时毫秒 (Timeout)"
                      value={editing.timeoutMs}
                      onChange={(v) => updateDraft((d) => ({ ...d, timeoutMs: v }))}
                      placeholder="15000"
                    />
                  </div>
                  <ExtSelect
                    label="提示词模板"
                    selectedKey={editing.promptTemplate}
                    onSelectionChange={(k) =>
                      updateDraft((d) => ({
                        ...d,
                        promptTemplate: k as ProviderDraft['promptTemplate'],
                      }))
                    }
                    items={[
                      { id: 'standard', label: '标准忠实翻译' },
                      { id: 'natural', label: '自然流畅表达' },
                      { id: 'technical', label: '技术文档术语优先' },
                      { id: 'business', label: '商务正式风格' },
                      { id: 'custom', label: '自定义提示词' },
                    ]}
                  />
                  {editing.promptTemplate === 'custom' ? (
                    <div className="flex flex-col gap-4">
                      <ExtTextField
                        label="系统提示词 (System Prompt)"
                        multiline
                        rows={3}
                        value={editing.systemPrompt}
                        onChange={(v) => updateDraft((d) => ({ ...d, systemPrompt: v }))}
                      />
                      <ExtTextField
                        label="用户提示词模板 (User Prompt)"
                        multiline
                        rows={3}
                        value={editing.userPrompt}
                        onChange={(v) => updateDraft((d) => ({ ...d, userPrompt: v }))}
                      />
                    </div>
                  ) : null}
                </>
              ) : null}

              {editing.type === 'deepl' ? (
                <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-2">
                  <ExtSelect
                    label="DeepL 接口类型"
                    selectedKey={editing.apiType}
                    onSelectionChange={(k) =>
                      updateDraft((d) => ({ ...d, apiType: k === 'pro' ? 'pro' : 'free' }))
                    }
                    items={[
                      { id: 'free', label: 'DeepL API Free' },
                      { id: 'pro', label: 'DeepL API Pro' },
                    ]}
                  />
                  <ExtSelect
                    label="语气正式度 (Formality)"
                    selectedKey={editing.formality}
                    onSelectionChange={(k) =>
                      updateDraft((d) => ({ ...d, formality: k as ProviderDraft['formality'] }))
                    }
                    items={[
                      { id: 'default', label: '默认' },
                      { id: 'more', label: '更正式' },
                      { id: 'less', label: '更口语' },
                    ]}
                  />
                </div>
              ) : null}

              {editing.type === 'deeplx' ? (
                <ExtTextField
                  label="DeepLX 完整接口地址"
                  value={editing.endpoint}
                  onChange={(v) => updateDraft((d) => ({ ...d, endpoint: v }))}
                  placeholder={DEFAULT_DEEPLX_ENDPOINT}
                />
              ) : null}

              {editing.type === 'baidu' ? (
                <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-[repeat(auto-fit,minmax(220px,1fr))]">
                  <ExtTextField
                    label="百度 App ID"
                    value={editing.appId}
                    onChange={(v) => updateDraft((d) => ({ ...d, appId: v }))}
                  />
                  <ExtSelect
                    label="领域模型"
                    selectedKey={editing.domain}
                    onSelectionChange={(k) =>
                      updateDraft((d) => ({ ...d, domain: k as ProviderDraft['domain'] }))
                    }
                    items={[
                      { id: 'common', label: '通用翻译' },
                      { id: 'it', label: '信息技术' },
                      { id: 'finance', label: '金融财经' },
                      { id: 'bio', label: '生物医药' },
                    ]}
                  />
                  <ExtTextField
                    label="接口地址"
                    value={editing.apiEndpoint}
                    onChange={(v) => updateDraft((d) => ({ ...d, apiEndpoint: v }))}
                    placeholder="https://fanyi-api.baidu.com/api/trans/vip/translate"
                  />
                </div>
              ) : null}

              {editing.type === 'ollama' ? (
                <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-[repeat(auto-fit,minmax(220px,1fr))]">
                  <ExtTextField
                    label="Ollama 地址"
                    value={editing.endpoint}
                    onChange={(v) => updateDraft((d) => ({ ...d, endpoint: v }))}
                    placeholder="http://127.0.0.1:11434"
                  />
                  <ExtTextField
                    label="本地模型名"
                    value={editing.model}
                    onChange={(v) => updateDraft((d) => ({ ...d, model: v }))}
                    placeholder="qwen2.5:7b"
                  />
                  <ExtTextField
                    label="上下文窗口"
                    value={editing.contextWindow}
                    onChange={(v) => updateDraft((d) => ({ ...d, contextWindow: v }))}
                    placeholder="4096"
                  />
                </div>
              ) : null}

              {editing.type === 'azure-translator' ? (
                <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-2">
                  <ExtTextField
                    label="Azure 区域 (Region)"
                    value={editing.region}
                    onChange={(v) => updateDraft((d) => ({ ...d, region: v }))}
                    placeholder="eastasia"
                  />
                  <ExtTextField
                    label="终结点 (可选)"
                    value={editing.endpoint}
                    onChange={(v) => updateDraft((d) => ({ ...d, endpoint: v }))}
                    placeholder="https://api.cognitive.microsofttranslator.com"
                  />
                </div>
              ) : null}

              {editing.type === 'google-translate' ? (
                <ExtTextField
                  label="自定义接口地址 (可选)"
                  value={editing.endpoint}
                  onChange={(v) => updateDraft((d) => ({ ...d, endpoint: v }))}
                  placeholder="https://translation.googleapis.com"
                />
              ) : null}

              {editing.type === 'youdao' ? (
                <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-2">
                  <ExtTextField
                    label="应用 ID (appKey)"
                    value={editing.appKey}
                    onChange={(v) => updateDraft((d) => ({ ...d, appKey: v }))}
                  />
                  <ExtTextField
                    label="接口地址 (可选)"
                    value={editing.apiEndpoint}
                    onChange={(v) => updateDraft((d) => ({ ...d, apiEndpoint: v }))}
                    placeholder="https://openapi.youdao.com/api"
                  />
                </div>
              ) : null}

              {editing.type === 'niutrans' ? (
                <ExtTextField
                  label="接口地址 (可选)"
                  value={editing.apiEndpoint}
                  onChange={(v) => updateDraft((d) => ({ ...d, apiEndpoint: v }))}
                  placeholder="https://api.niutrans.com/NiuTransServer/translation"
                />
              ) : null}

              {editing.type === 'tencent-tmt' ? (
                <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-[repeat(auto-fit,minmax(220px,1fr))]">
                  <ExtTextField
                    label="SecretId"
                    value={editing.secretId}
                    onChange={(v) => updateDraft((d) => ({ ...d, secretId: v }))}
                  />
                  <ExtTextField
                    label="地域 (Region)"
                    value={editing.region}
                    onChange={(v) => updateDraft((d) => ({ ...d, region: v }))}
                    placeholder="ap-guangzhou"
                  />
                  <ExtTextField
                    label="项目 ID (ProjectId)"
                    value={editing.projectId}
                    onChange={(v) => updateDraft((d) => ({ ...d, projectId: v }))}
                    placeholder="0"
                  />
                </div>
              ) : null}

              {editing.type === 'aliyun-mt' || editing.type === 'volcengine-translate' ? (
                <div className="grid grid-cols-1 gap-3 min-[900px]:grid-cols-2">
                  <ExtTextField
                    label="AccessKey ID"
                    value={editing.accessKeyId}
                    onChange={(v) => updateDraft((d) => ({ ...d, accessKeyId: v }))}
                  />
                  <ExtTextField
                    label={editing.type === 'aliyun-mt' ? '接口地址 (可选)' : '区域 (Region)'}
                    value={editing.type === 'aliyun-mt' ? editing.apiEndpoint : editing.region}
                    onChange={(v) =>
                      updateDraft((d) =>
                        editing.type === 'aliyun-mt'
                          ? { ...d, apiEndpoint: v }
                          : { ...d, region: v },
                      )
                    }
                    placeholder={
                      editing.type === 'aliyun-mt' ? 'https://mt.aliyuncs.com/' : 'cn-north-1'
                    }
                  />
                </div>
              ) : null}

              {meta.category !== 'chat' ? renderSecretFields() : null}
            </div>
          </div>

          <div className="shrink-0 border-t border-[var(--lh-border)] bg-[var(--lh-surface)] px-5 py-4 max-sm:px-4 max-sm:py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
              <Button
                variant="ghost"
                size="sm"
                data-testid="provider-editor-test-btn"
                isDisabled={saving || draftTestStatus === 'testing' || !canTranslate}
                onPress={() => void handleTestDraft()}
                className="h-10 shrink-0 rounded-lg border border-[var(--lh-border-strong)] bg-[var(--lh-surface)] px-3.5 text-sm font-medium text-[var(--lh-text-primary)] hover:bg-[var(--lh-group)] disabled:opacity-50"
              >
                <RefreshCw
                  className={`mr-1.5 size-3.5 ${draftTestStatus === 'testing' ? 'animate-spin' : ''}`}
                />
                {draftTestStatus === 'testing' ? '测试中…' : '测试连接'}
              </Button>
              {formError ? (
                <span
                  role="alert"
                  className="min-w-0 flex-1 text-xs font-medium text-red-600 dark:text-red-400"
                >
                  {formError}
                </span>
              ) : draftTestStatus !== 'idle' && draftTestMessage ? (
                <span
                  role={draftTestStatus === 'error' ? 'alert' : 'status'}
                  data-testid="provider-editor-test-feedback"
                  className={`inline-flex min-w-0 flex-1 items-center gap-1.5 text-xs font-medium ${
                    draftTestStatus === 'success'
                      ? 'text-emerald-700 dark:text-emerald-300'
                      : draftTestStatus === 'error'
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-[var(--lh-text-secondary)]'
                  }`}
                >
                  {draftTestStatus === 'success' ? (
                    <Check className="size-3.5 shrink-0" />
                  ) : draftTestStatus === 'error' ? (
                    <AlertCircle className="size-3.5 shrink-0" />
                  ) : null}
                  <span className="break-words">{draftTestMessage}</span>
                </span>
              ) : null}
            </div>
            <div className="flex items-center gap-2.5">
              <Button
                variant="ghost"
                size="sm"
                isDisabled={saving}
                onPress={closeEditor}
                className="h-10 rounded-lg border border-[var(--lh-border-strong)] bg-[var(--lh-surface)] px-4 text-sm font-medium text-[var(--lh-text-primary)] hover:bg-[var(--lh-group)]"
              >
                取消
              </Button>
              <Button
                variant="primary"
                size="sm"
                isDisabled={saving || !canWrite}
                onPress={() => void handleSave()}
                className="h-10 rounded-lg bg-accent px-5 text-sm font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
              >
                {saving ? '正在保存…' : '保存并同步至客户端'}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {!editing ? (
        <div className="flex flex-col gap-3">
          <div className="rounded-xl border border-[var(--lh-border)] bg-[var(--lh-info-soft)] px-3.5 py-2 text-xs font-medium text-[var(--lh-info)]">
            服务顺序与参数与 LexHalo 客户端共用；第 #1 个已启用服务默认作为首选实例。
          </div>

          {providers.length > 0 ? (
            <ExtServiceOrderPreviewBar
              providers={providers.map((item, idx) => ({
                id: typeof item.id === 'string' ? item.id : String(idx),
                name: typeof item.name === 'string' ? item.name : String(item.id ?? idx),
                enabled: item.enabled !== false,
                requestMode: item.requestMode === 'manual' ? 'manual' : 'auto',
              }))}
            />
          ) : null}

          {providers.length > 0 ? (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_160px]">
              <ExtTextField
                label="搜索服务"
                value={nameQuery}
                onChange={setNameQuery}
                placeholder="按名称搜索"
              />
              <ExtSelect
                label="协议"
                selectedKey={protocolFilter}
                onSelectionChange={setProtocolFilter}
                items={[
                  { id: 'all', label: '全部协议' },
                  ...PROVIDER_PROTOCOLS.map((item) => ({ id: item.id, label: item.label })),
                  ...KEYLESS_BUILTIN_PROTOCOLS.map((item) => ({ id: item.id, label: item.label })),
                ]}
              />
              <ExtSelect
                label="启用状态"
                selectedKey={statusFilter}
                onSelectionChange={setStatusFilter}
                items={[
                  { id: 'all', label: '全部状态' },
                  { id: 'on', label: '已启用' },
                  { id: 'off', label: '已停用' },
                ]}
              />
            </div>
          ) : null}
          {providers.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--lh-border-strong)] bg-[var(--lh-surface)] px-6 py-10 text-center">
              <div className="mb-3 flex size-10 items-center justify-center rounded-xl bg-[var(--lh-group)] text-[var(--lh-text-muted)]">
                <Languages className="size-5" />
              </div>
              <div className="text-sm font-semibold text-[var(--lh-text-primary)]">
                暂无共享翻译服务实例
              </div>
              <p className="m-0 mt-1 max-w-md text-xs leading-5 text-[var(--lh-text-muted)]">
                添加 OpenAI、Claude、Gemini、DeepL、百度翻译或本地 Ollama
                实例，保存后与桌面客户端共用。
              </p>
            </div>
          ) : visibleProviders.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--lh-border-strong)] bg-[var(--lh-surface)] px-6 py-8 text-center">
              <div className="text-sm font-semibold text-[var(--lh-text-primary)]">
                没有匹配的服务
              </div>
              <Button
                variant="ghost"
                size="sm"
                onPress={() => {
                  setNameQuery('');
                  setProtocolFilter('all');
                  setStatusFilter('all');
                }}
                className="mt-3 h-9 rounded-lg border border-[var(--lh-border)] px-3 text-xs font-semibold text-[var(--lh-text-secondary)]"
              >
                清除筛选
              </Button>
            </div>
          ) : (
            (() => {
              const enabledList = providers.filter((item) => item.enabled !== false);
              const enabledEntries = visibleProviders.filter(({ raw }) => raw.enabled !== false);
              const disabledEntries = visibleProviders.filter(({ raw }) => raw.enabled === false);
              const orderedEntries = [...enabledEntries, ...disabledEntries];

              const renderProviderCard = ({ raw, index }: { raw: JsonObject; index: number }) => {
                const id = typeof raw.id === 'string' ? raw.id : String(index);
                const name = typeof raw.name === 'string' ? raw.name : id;
                const type = typeof raw.type === 'string' ? raw.type : 'openai';
                const enabled = raw.enabled !== false;
                const builtin = isBuiltinKeyless(raw);
                const pMeta = getProtocolMeta(type);
                const secretFlags =
                  typeof raw.secretFields === 'object' &&
                  raw.secretFields !== null &&
                  !Array.isArray(raw.secretFields)
                    ? (raw.secretFields as Record<string, unknown>)
                    : {};
                const hasAllSecrets =
                  pMeta.secretFields.length === 0 ||
                  pMeta.secretFields.every((s) => Boolean(secretFlags[s.field]));

                const rank = enabled ? enabledList.findIndex((item) => item.id === raw.id) + 1 : 0;
                const isFirstPreferred = enabled && rank === 1;
                const isDefault = enabled && (rank === 1 || raw.isDefault === true);
                const sourceTone = type === 'ollama' ? 'local' : builtin ? 'builtin' : 'api';
                const sourceLabel =
                  type === 'ollama' ? '本机离线' : builtin ? '内置免密' : '自配 API';

                return (
                  <div
                    key={id}
                    data-testid={`provider-row-${id}`}
                    className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 shadow-2xs transition-colors ${
                      enabled
                        ? 'border-[var(--lh-border)] bg-[var(--lh-surface)] hover:border-[var(--lh-border-strong)]'
                        : 'border-[var(--lh-border)] bg-[var(--lh-surface-2)] opacity-75'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {rank > 0 ? (
                          <ExtRankBadge rank={rank} isPreferred={isFirstPreferred} />
                        ) : null}
                        <span className="text-sm font-bold text-[var(--lh-text-primary)]">
                          {name}
                        </span>
                        <ExtStatusBadge tone="neutral">{pMeta.label}</ExtStatusBadge>
                        <ExtStatusBadge tone={sourceTone}>{sourceLabel}</ExtStatusBadge>
                        {builtin ? <span className="sr-only">内置</span> : null}
                        {isFirstPreferred ? (
                          <span className="inline-flex items-center gap-1 rounded-md bg-[var(--lh-accent-soft)] px-2 py-0.5 text-xs font-semibold text-[var(--lh-accent)]">
                            <Star className="size-3 fill-current" />
                            首选
                          </span>
                        ) : null}
                        <ExtStatusBadge tone={hasAllSecrets ? 'local' : 'cloud'}>
                          {pMeta.secretFields.length === 0
                            ? '免密钥协议'
                            : hasAllSecrets
                              ? '密钥已配置'
                              : '密钥未配置'}
                        </ExtStatusBadge>
                      </div>
                      <div className="mt-1 text-xs text-[var(--lh-text-secondary)]">
                        {typeof raw.model === 'string' && raw.model ? `模型：${raw.model} · ` : ''}
                        状态：{enabled ? '已启用' : '已停用'}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        variant="ghost"
                        size="sm"
                        isDisabled={!canWrite || index === 0}
                        onPress={() => void handleMove(index, -1)}
                        aria-label={`上移 ${name}`}
                        className="h-9 rounded-lg border border-[var(--lh-border)] px-2.5 text-xs font-medium text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)]"
                      >
                        <ArrowUp className="size-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        isDisabled={!canWrite || index === providers.length - 1}
                        onPress={() => void handleMove(index, 1)}
                        aria-label={`下移 ${name}`}
                        className="h-9 rounded-lg border border-[var(--lh-border)] px-2.5 text-xs font-medium text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)]"
                      >
                        <ArrowDown className="size-3.5" />
                      </Button>
                      {enabled && !isDefault ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          isDisabled={!canWrite}
                          onPress={() => void handleSetDefault(raw)}
                          className="h-9 rounded-lg border border-[var(--lh-border)] px-3 text-xs font-medium text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)]"
                        >
                          设为首选
                        </Button>
                      ) : null}
                      <Button
                        variant="ghost"
                        size="sm"
                        isDisabled={
                          !canWrite || (!enabled && enabledCount >= MAX_ENABLED_PROVIDERS)
                        }
                        onPress={() => void handleQuickToggle(raw, !enabled)}
                        className="h-9 rounded-lg border border-[var(--lh-border)] px-3 text-xs font-medium text-[var(--lh-text-secondary)] hover:bg-[var(--lh-group)] disabled:opacity-45"
                      >
                        {enabled ? '停用' : '启用'}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        isDisabled={!canTranslate || testingId !== null}
                        onPress={() => void handleTest(id, name)}
                        className="h-9 rounded-lg border border-[var(--lh-border)] px-3 text-xs font-semibold text-[var(--lh-text-primary)] hover:bg-[var(--lh-group)]"
                      >
                        {testingId === id ? '测试中' : '测试'}
                      </Button>
                      {!builtin ? (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            isDisabled={!canWrite}
                            onPress={() => openEditor(raw)}
                            className="h-9 rounded-lg border border-[var(--lh-border)] px-3 text-xs font-semibold text-[var(--lh-text-primary)] hover:bg-[var(--lh-group)]"
                          >
                            编辑
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            isDisabled={!canWrite}
                            onPress={() => setDeleteTarget({ id, name })}
                            className="h-9 rounded-lg border border-red-200 px-3 text-xs font-semibold text-red-700 hover:bg-red-50 dark:border-red-900/60 dark:text-red-400"
                          >
                            删除
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </div>
                );
              };

              return (
                <>
                  {orderedEntries.map((entry, idx) => (
                    <div
                      key={typeof entry.raw.id === 'string' ? entry.raw.id : entry.index}
                      className="space-y-3"
                    >
                      {idx === enabledEntries.length && disabledEntries.length > 0 ? (
                        <div
                          role="presentation"
                          data-testid="ext-disabled-services-divider"
                          className="flex items-center gap-2 pt-2 text-[11px] font-semibold text-[var(--lh-text-muted)]"
                        >
                          <span>未启用服务</span>
                          <span className="h-px flex-1 bg-[var(--lh-border)]" />
                          <span>不参与翻译队列</span>
                        </div>
                      ) : null}
                      {renderProviderCard(entry)}
                    </div>
                  ))}
                </>
              );
            })()
          )}
        </div>
      ) : null}

      <ExtConfirmDialog
        isOpen={Boolean(deleteTarget)}
        title="确认删除服务实例"
        description={`即将从客户端与插件共享配置中删除“${deleteTarget?.name ?? ''}”。若该实例仍被默认场景引用，客户端将拒绝删除并提示引用关系。`}
        confirmLabel="确认删除"
        confirmVariant="danger"
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}
