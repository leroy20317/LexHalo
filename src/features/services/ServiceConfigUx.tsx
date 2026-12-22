import { useId, useMemo, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  RefreshCw,
  RotateCcw,
  Search,
  Star,
} from 'lucide-react';
import { ProviderIcon } from '../../components/ProviderIcon';
import {
  AppScrollArea,
  Button,
  CompactSelect,
  CompactSwitch,
  ConfirmDialog,
  FieldError,
  Input,
  Label,
  TextArea,
  TextField,
} from '../../components/ui';
import {
  DEFAULT_TRANSLATION_PROMPTS,
  SERVICE_PRESETS,
  type ServicePreset,
} from '../../content/staticCatalog';
import { isChatConfig, supportsGenericPrompt, supportsModelDiscovery } from '../../content/catalog';
import type {
  BaiduConfig,
  DeepLConfig,
  DeepLXConfig,
  ModelFetchStatus,
  OllamaConfig,
  OpenAIConfig,
  PromptTemplateKey,
  ProviderConfig,
} from '../../types/ui';

const inputClass =
  'h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 text-sm text-ink outline-none transition focus:border-accent focus:ring-2 focus:ring-accent/20';
const monoInputClass = `${inputClass} font-mono text-xs`;
const sectionClass = 'min-w-0';

export interface ServiceConfigUxProps {
  formData: ProviderConfig;
  setFormDataAndMark: (next: ProviderConfig) => void;
  validationErrors: Record<string, string>;
  promptErrors: string[];
  isAdding: boolean;
  isValid: boolean;
  isDirty: boolean;
  userEditedAfterPreset: boolean;
  showSecret: boolean;
  setShowSecret: (value: boolean) => void;
  showAdvanced: boolean;
  setShowAdvanced: (value: boolean) => void;
  temperatureFollowDefault: boolean;
  setTemperatureFollowDefault: (value: boolean) => void;
  topPFollowDefault: boolean;
  setTopPFollowDefault: (value: boolean) => void;
  showPromptPreview: boolean;
  setShowPromptPreview: (value: boolean) => void;
  isResetPromptConfirmOpen: boolean;
  setIsResetPromptConfirmOpen: (value: boolean) => void;
  mockFetchStatus: ModelFetchStatus;
  discoveredModels: string[];
  candidateModels: string[];
  currentPreset?: ServicePreset;
  fullEndpointPreview: string | null;
  isCustomEndpoint: boolean;
  evaluatedPrompts: { system: string; user: string } | null;
  pendingPreset: ServicePreset | null;
  applyPreset: (preset: ServicePreset) => void;
  handleSelectPreset: (preset: ServicePreset) => void;
  handleTestConnection: () => void;
  handleDiscoverModels: () => void;
  handleApplyPromptTemplate: (key: PromptTemplateKey) => void;
  handleInsertVariable: (field: 'system' | 'user', variable: string) => void;
  handleResetPrompts: () => void;
  onBack: () => void;
  onCancel: () => void;
  onSave: () => boolean | Promise<boolean>;
  testStatus: 'idle' | 'testing' | 'success' | 'error';
  testResultMsg: string;
  portalContainer?: HTMLElement | null;
  setPendingPreset: (preset: ServicePreset | null) => void;
  isPreferred?: boolean;
  onPinAsDefault?: () => void;
  sceneMembership?: { input: boolean; selection: boolean; screenshot: boolean };
  onSceneMembershipChange?: (
    scene: 'input' | 'selection' | 'screenshot',
    included: boolean,
  ) => void;
}

function protocolLabel(preset: ServicePreset): string {
  if (preset.protocol === 'openai') return 'Chat Completions';
  if (preset.protocol === 'openai-responses') return 'Responses API';
  if (preset.protocol === 'ollama') return '本地模型';
  if (
    preset.protocol === 'deepl' ||
    preset.protocol === 'deeplx' ||
    preset.protocol === 'baidu' ||
    preset.protocol === 'azure-translator' ||
    preset.protocol === 'google-translate' ||
    preset.protocol === 'youdao' ||
    preset.protocol === 'caiyun' ||
    preset.protocol === 'niutrans' ||
    preset.protocol === 'tencent-tmt' ||
    preset.protocol === 'aliyun-mt' ||
    preset.protocol === 'volcengine-translate'
  )
    return '翻译 API';
  return preset.protocol;
}

function ErrorText({ message }: { message?: string }) {
  return message ? (
    <FieldError className="text-xs text-rose-600 dark:text-rose-400">{message}</FieldError>
  ) : null;
}

function StatusLine({
  status,
  message,
}: {
  status: ServiceConfigUxProps['testStatus'];
  message: string;
}) {
  if (status === 'idle') return null;
  const isSuccess = status === 'success';
  const isError = status === 'error';
  return (
    <div
      role={isError ? 'alert' : 'status'}
      aria-live="polite"
      className={`flex min-w-0 items-center gap-2 text-xs ${
        isSuccess
          ? 'text-emerald-700 dark:text-emerald-300'
          : isError
            ? 'text-rose-700 dark:text-rose-300'
            : 'text-accent'
      }`}
    >
      {isSuccess ? (
        <Check size={14} />
      ) : isError ? (
        <AlertCircle size={14} />
      ) : (
        <RefreshCw size={14} className="animate-spin" />
      )}
      <span className="font-medium">
        {isSuccess ? '连接成功' : isError ? '连接失败' : '正在测试…'}
      </span>
      {isError && message ? (
        <details className="min-w-0">
          <summary className="cursor-pointer underline underline-offset-2">查看原因</summary>
          <span className="mt-1 block max-w-sm whitespace-pre-wrap break-words text-rose-700 dark:text-rose-300">
            {message}
          </span>
        </details>
      ) : null}
    </div>
  );
}

export function ServiceConfigUx({
  formData,
  setFormDataAndMark,
  validationErrors,
  promptErrors,
  isAdding,
  isValid,
  isDirty,
  userEditedAfterPreset,
  showSecret,
  setShowSecret,
  showAdvanced,
  setShowAdvanced,
  temperatureFollowDefault,
  setTemperatureFollowDefault,
  topPFollowDefault,
  setTopPFollowDefault,
  showPromptPreview,
  setShowPromptPreview,
  isResetPromptConfirmOpen,
  setIsResetPromptConfirmOpen,
  mockFetchStatus,
  discoveredModels,
  candidateModels,
  currentPreset,
  fullEndpointPreview,
  isCustomEndpoint,
  evaluatedPrompts,
  pendingPreset,
  applyPreset,
  handleSelectPreset,
  handleTestConnection,
  handleDiscoverModels,
  handleApplyPromptTemplate,
  handleInsertVariable,
  handleResetPrompts,
  onBack,
  onCancel,
  onSave,
  testStatus,
  testResultMsg,
  portalContainer,
  setPendingPreset,
  isPreferred,
  onPinAsDefault,
  sceneMembership,
  onSceneMembershipChange,
}: ServiceConfigUxProps) {
  const advancedId = useId();
  const [query, setQuery] = useState('');
  const [providerDirectoryOpen, setProviderDirectoryOpen] = useState(isAdding);
  const [compactDirectoryOpen, setCompactDirectoryOpen] = useState(false);

  const errors = useMemo(() => {
    const errs = { ...validationErrors };
    if (formData.type === 'azure-translator') {
      if (!formData.apiKey?.trim()) errs.apiKey = 'Azure Translator 密钥不能为空';
    } else if (formData.type === 'google-translate') {
      if (!formData.apiKey?.trim()) errs.apiKey = 'Google 翻译 API Key 不能为空';
    } else if (formData.type === 'youdao') {
      if (!formData.appKey?.trim()) errs.appKey = '有道 AppKey 不能为空';
      if (!formData.secretKey?.trim()) errs.secretKey = '有道密钥不能为空';
    } else if (formData.type === 'caiyun') {
      if (!formData.apiKey?.trim()) errs.apiKey = '彩云 Token 不能为空';
    } else if (formData.type === 'niutrans') {
      if (!formData.apiKey?.trim()) errs.apiKey = '小牛翻译 API Key 不能为空';
    } else if (formData.type === 'tencent-tmt') {
      if (!formData.secretId?.trim()) errs.secretId = '腾讯云 SecretId 不能为空';
      if (!formData.secretKey?.trim()) errs.secretKey = '腾讯云 SecretKey 不能为空';
    } else if (formData.type === 'aliyun-mt') {
      if (!formData.apiKey?.trim()) errs.apiKey = '阿里云 AccessKeyId 不能为空';
      if (!formData.secretKey?.trim()) errs.secretKey = '阿里云 AccessKeySecret 不能为空';
    } else if (formData.type === 'volcengine-translate') {
      if (!formData.apiKey?.trim()) errs.apiKey = '火山引擎 AccessKeyId 不能为空';
      if (!formData.secretKey?.trim()) errs.secretKey = '火山引擎 SecretAccessKey 不能为空';
    }
    return errs;
  }, [formData, validationErrors]);

  const isFormValid = isValid && Object.keys(errors).length === 0;

  const visiblePresets = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const source = SERVICE_PRESETS.filter(
      (preset) =>
        preset.category === 'ai' ||
        preset.category === 'custom-ai' ||
        preset.category === 'traditional',
    );
    if (!normalized) return source;
    return source.filter((preset) =>
      `${preset.name} ${preset.description} ${preset.protocol}`.toLowerCase().includes(normalized),
    );
  }, [query]);

  const selectedModel = isChatConfig(formData) || formData.type === 'ollama' ? formData.model : '';
  const modelOptions = [...new Set([...discoveredModels, ...candidateModels])];
  const providerKind = currentPreset ? protocolLabel(currentPreset) : formData.type;
  const showProviderDirectory = isAdding || providerDirectoryOpen;

  const updateChat = (patch: Partial<OpenAIConfig>) => {
    if (isChatConfig(formData)) setFormDataAndMark({ ...formData, ...patch });
  };

  const updateOllama = (patch: Partial<OllamaConfig>) => {
    if (formData.type === 'ollama') setFormDataAndMark({ ...formData, ...patch });
  };

  const toggleTemperatureDefault = () => {
    const next = !temperatureFollowDefault;
    setTemperatureFollowDefault(next);
    if (isChatConfig(formData) && !next && formData.temperature === undefined) {
      setFormDataAndMark({ ...formData, temperature: 0.3 });
    }
  };

  const toggleTopPDefault = () => {
    const next = !topPFollowDefault;
    setTopPFollowDefault(next);
    if (isChatConfig(formData) && !next && formData.topP === undefined) {
      setFormDataAndMark({ ...formData, topP: 1 });
    }
  };

  return (
    <div
      data-testid="service-config-page"
      data-user-edited-after-preset={userEditedAfterPreset ? 'true' : 'false'}
      className="@container/service flex h-full min-w-0 flex-col overflow-clip bg-surface text-ink"
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline bg-surface px-5 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <Button
            size="sm"
            variant="ghost"
            type="button"
            data-testid="back-to-services-btn"
            onPress={onBack}
            className="shrink-0 rounded-lg border border-hairline px-2.5 text-xs text-ink-secondary hover:bg-subtle"
          >
            ← 服务
          </Button>
          <div className="h-5 w-px bg-subtle" />
          <div className="min-w-0">
            <h1 className="truncate text-base font-semibold tracking-tight">
              {isAdding ? '添加翻译服务' : '服务设置'}
            </h1>
            <p className="mt-0.5 truncate text-xs text-ink-muted">
              {formData.name || '未命名服务'} · {providerKind}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 text-xs text-ink-muted">
          {!isAdding && !providerDirectoryOpen ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onPress={() => setProviderDirectoryOpen(true)}
              aria-expanded={false}
              className="shrink-0 rounded-lg border border-hairline px-2.5 text-xs text-accent"
            >
              更换服务
            </Button>
          ) : null}
          {isAdding ? (
            <span className="rounded-full bg-accent-soft px-2 py-1 text-accent-ink">待保存</span>
          ) : isDirty ? (
            <span className="rounded-full bg-accent-soft px-2 py-1 text-accent-ink">未保存</span>
          ) : (
            <span>已保存</span>
          )}
          <ProviderIcon
            providerType={formData.type}
            presetId={formData.presetId}
            name={formData.name}
            size={22}
          />
        </div>
      </header>

      <div
        className={`flex min-h-0 flex-1 flex-col overflow-clip ${showProviderDirectory ? '@min-[46rem]/service:grid @min-[46rem]/service:grid-cols-[200px_minmax(0,1fr)]' : ''}`}
      >
        {showProviderDirectory ? (
          <div className="flex min-w-0 shrink-0 items-center gap-2 border-b border-hairline bg-surface-2 px-4 py-3 @min-[46rem]/service:hidden">
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-medium text-ink">
                {currentPreset?.name || formData.name || '选择协议与厂商'}
              </p>
              <p className="truncate text-[11px] text-ink-muted">
                {currentPreset ? protocolLabel(currentPreset) : '展开目录选择服务'}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-expanded={compactDirectoryOpen}
              onPress={() => setCompactDirectoryOpen((open) => !open)}
              className="shrink-0 whitespace-nowrap rounded-lg border border-hairline px-2.5 text-xs text-accent"
            >
              {compactDirectoryOpen ? '收起目录' : '更多服务'}
            </Button>
          </div>
        ) : null}
        {showProviderDirectory ? (
          <AppScrollArea
            as="aside"
            className={`min-h-0 max-h-[45%] shrink-0 overflow-y-auto border-b border-hairline bg-surface-2 p-4 @min-[46rem]/service:block @min-[46rem]/service:max-h-none @min-[46rem]/service:border-b-0 @min-[46rem]/service:border-r ${compactDirectoryOpen ? 'block' : 'hidden'}`}
          >
            <div className="mb-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">选择服务</h2>
                {!isAdding ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onPress={() => {
                      setProviderDirectoryOpen(false);
                      setCompactDirectoryOpen(false);
                    }}
                    className="h-7 px-2 text-[11px] text-ink-muted"
                  >
                    收起
                  </Button>
                ) : null}
              </div>
              <p className="mt-1 text-xs leading-5 text-ink-muted">
                先选协议与厂商，再填写连接信息。自定义端点也可以继续使用。
              </p>
            </div>
            <label className="relative block">
              <Search
                size={14}
                className="pointer-events-none absolute left-3 top-3 text-ink-muted"
              />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                aria-label="搜索服务"
                placeholder="搜索服务或协议"
                className="h-9 w-full rounded-lg border border-hairline-strong bg-surface pl-9 pr-3 text-xs outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
              />
            </label>
            <div data-testid="service-preset-grid" className="mt-4 space-y-1.5">
              {visiblePresets.map((preset) => {
                const selected = formData.presetId === preset.id;
                return (
                  <Button
                    key={preset.id}
                    variant="ghost"
                    type="button"
                    data-service-preset-card=""
                    aria-pressed={selected}
                    onPress={() => {
                      handleSelectPreset(preset);
                      setCompactDirectoryOpen(false);
                    }}
                    className={`flex h-auto w-full items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition ${selected ? 'border-accent bg-surface text-ink shadow-sm ' : 'border-transparent text-ink-secondary hover:border-hairline hover:bg-surface '}`}
                  >
                    <ProviderIcon presetId={preset.id} name={preset.name} size={20} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium">{preset.name}</span>
                      <span className="mt-0.5 block truncate text-[10px] text-ink-muted">
                        {protocolLabel(preset)}
                      </span>
                    </span>
                    {selected ? <Check size={14} className="shrink-0 text-accent" /> : null}
                  </Button>
                );
              })}
            </div>
            {!query ? (
              <p className="mt-3 text-[11px] text-ink-muted">可搜索服务名称、协议或用途。</p>
            ) : null}
            {currentPreset?.description ? (
              <p className="mt-5 border-t border-hairline pt-4 text-[11px] leading-5 text-ink-muted">
                {currentPreset.description}
              </p>
            ) : null}
          </AppScrollArea>
        ) : null}

        <AppScrollArea
          as="main"
          data-testid="service-config-scroll"
          className="min-h-0 min-w-0 flex-1 overflow-y-auto"
        >
          <div className="@container/form mx-auto w-full min-w-0 max-w-3xl px-5 py-5 @min-[46rem]/service:px-6">
            {!isAdding && (onPinAsDefault || sceneMembership) ? (
              <div
                data-testid="service-config-queue-bar"
                className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-hairline bg-surface-2 px-3.5 py-2.5 text-xs"
              >
                <div className="flex items-center gap-2">
                  {isPreferred ? (
                    <span className="inline-flex h-7 items-center gap-1 rounded-lg bg-accent-soft px-2.5 text-[11px] font-semibold text-accent-ink">
                      <Star size={12} className="fill-current" />
                      当前默认首选 (#1)
                    </span>
                  ) : onPinAsDefault ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onPress={onPinAsDefault}
                      className="inline-flex h-7 min-h-7 items-center gap-1 rounded-lg border border-hairline-strong bg-surface px-2.5 text-[11px] font-semibold text-accent hover:bg-accent-soft"
                    >
                      <Star size={12} />
                      置顶为默认 (#1)
                    </Button>
                  ) : null}
                </div>

                {sceneMembership && onSceneMembershipChange ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-ink-muted">适用场景：</span>
                    {(
                      [
                        ['input', '输入浮窗'],
                        ['selection', '划词翻译'],
                        ['screenshot', '截图翻译'],
                      ] as const
                    ).map(([key, label]) => {
                      const active = sceneMembership[key];
                      return (
                        <button
                          key={key}
                          type="button"
                          aria-pressed={active}
                          onClick={() => onSceneMembershipChange(key, !active)}
                          className={`rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                            active
                              ? 'border-accent/40 bg-accent-soft text-accent-ink'
                              : 'border-hairline bg-surface text-ink-secondary hover:bg-subtle hover:text-ink'
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}

            <section className={sectionClass}>
              <div className="mb-5 space-y-1">
                <div className="flex items-center justify-between gap-4">
                  <h2 className="min-w-0 text-sm font-semibold leading-5">连接与模型</h2>
                  <CompactSwitch
                    isSelected={formData.enabled}
                    onChange={(isSelected) =>
                      setFormDataAndMark({ ...formData, enabled: isSelected })
                    }
                    layout="inline"
                    aria-label="启用此服务实例"
                  >
                    启用
                  </CompactSwitch>
                </div>
                <p className="text-xs leading-5 text-ink-muted">
                  填写连接信息与模型，完成后即可保存。
                </p>
              </div>

              <div className="grid gap-4 @lg/form:grid-cols-2">
                <TextField
                  value={formData.name}
                  onChange={(name) => setFormDataAndMark({ ...formData, name })}
                  isInvalid={Boolean(validationErrors.name)}
                  className="gap-1.5"
                >
                  <Label className="p-0 text-xs font-medium leading-5">
                    服务名称 <span className="text-rose-500">*</span>
                  </Label>
                  <Input
                    aria-label="实例显示名称"
                    placeholder="例如：个人翻译服务"
                    className={inputClass}
                  />
                  <ErrorText message={validationErrors.name} />
                </TextField>
                <CompactSelect
                  label="调用方式"
                  aria-label="请求方式"
                  selectedKey={formData.requestMode ?? 'auto'}
                  onSelectionChange={(key) =>
                    setFormDataAndMark({
                      ...formData,
                      requestMode: key === 'manual' ? 'manual' : 'auto',
                    })
                  }
                  items={[
                    { id: 'auto', label: '随翻译自动使用' },
                    { id: 'manual', label: '在比较译文中手动选择' },
                  ]}
                  description={
                    (formData.requestMode ?? 'auto') === 'manual'
                      ? '在比较译文中手动选择：查看或取消不请求，比较提交才请求；测试连接与单项重试仍可能请求并产生费用。'
                      : '随翻译自动使用：按场景自动调用（自动选择可能请求全部启用的自动服务）；测试连接与重试仍可能请求并产生费用。'
                  }
                />
              </div>

              {isChatConfig(formData) ? (
                <div className="mt-5 space-y-4">
                  <TextField
                    value={formData.baseUrl}
                    onChange={(baseUrl) => updateChat({ baseUrl })}
                    isInvalid={Boolean(validationErrors.baseUrl)}
                    className="gap-1.5"
                  >
                    <div className="flex min-h-5 items-center gap-2">
                      <Label className="p-0 text-xs font-medium leading-5">
                        服务端点 <span className="text-rose-500">*</span>
                      </Label>
                      {isCustomEndpoint ? (
                        <span className="rounded bg-amber-50 px-1.5 text-[10px] leading-5 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
                          自定义端点
                        </span>
                      ) : null}
                    </div>
                    <Input
                      placeholder={
                        currentPreset?.defaultBaseUrl ||
                        (formData.type === 'azure-openai'
                          ? 'https://<your-resource>.openai.azure.com'
                          : 'https://api.openai.com/v1')
                      }
                      className={monoInputClass}
                    />
                    <ErrorText message={validationErrors.baseUrl} />
                    {fullEndpointPreview ? (
                      <p className="min-w-0 break-all font-mono text-[10px] leading-4 text-ink-muted">
                        请求地址：{fullEndpointPreview}
                      </p>
                    ) : null}
                  </TextField>
                  <TextField
                    type={showSecret ? 'text' : 'password'}
                    value={formData.apiKey}
                    onChange={(apiKey) => updateChat({ apiKey })}
                    isInvalid={Boolean(validationErrors.apiKey)}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">
                      API 密钥 <span className="text-rose-500">*</span>
                    </Label>
                    <div className="relative">
                      <Input
                        aria-label="API Key"
                        placeholder="sk-••••••••••••••••"
                        className={`${monoInputClass} pr-10`}
                      />
                      <Button
                        type="button"
                        isIconOnly
                        size="sm"
                        variant="ghost"
                        onPress={() => setShowSecret(!showSecret)}
                        aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                        className="absolute right-1 top-1 min-w-0 text-ink-muted"
                      >
                        {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                      </Button>
                    </div>
                    <ErrorText message={validationErrors.apiKey} />
                  </TextField>
                  {formData.type === 'azure-openai' ? (
                    <div className="grid gap-4 @lg/form:grid-cols-2">
                      <TextField
                        value={formData.deployment ?? ''}
                        onChange={(deployment) => updateChat({ deployment })}
                        className="gap-1.5"
                      >
                        <Label className="p-0 text-xs font-medium leading-5">部署名</Label>
                        <Input className={monoInputClass} />
                      </TextField>
                      <TextField
                        value={formData.apiVersion ?? ''}
                        onChange={(apiVersion) => updateChat({ apiVersion })}
                        className="gap-1.5"
                      >
                        <Label className="p-0 text-xs font-medium leading-5">API 版本</Label>
                        <Input className={monoInputClass} />
                      </TextField>
                    </div>
                  ) : null}
                  <div className="space-y-2">
                    <div className="flex items-end justify-between gap-3">
                      <div>
                        <Label className="p-0 text-xs font-medium leading-5">模型</Label>
                        <p className="mt-1 text-[11px] text-ink-muted">
                          可手动填写，也可从服务返回的列表中选择。
                        </p>
                      </div>
                      {supportsModelDiscovery(formData.type) ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid="discover-models-btn"
                          onPress={handleDiscoverModels}
                          isDisabled={mockFetchStatus === 'loading'}
                          className="shrink-0 text-xs text-accent"
                        >
                          <RefreshCw
                            size={13}
                            className={mockFetchStatus === 'loading' ? 'animate-spin' : ''}
                          />
                          获取模型
                        </Button>
                      ) : null}
                    </div>
                    <TextField
                      value={formData.model}
                      onChange={(model) => updateChat({ model })}
                      isInvalid={Boolean(validationErrors.model)}
                      className="gap-1.5"
                    >
                      <Input
                        data-testid="manual-model-input"
                        aria-label="模型 ID"
                        placeholder="例如：gpt-4o-mini"
                        className={monoInputClass}
                      />
                      <ErrorText message={validationErrors.model} />
                    </TextField>
                    {discoveredModels.length > 0 ? (
                      <div data-testid="discovered-models">
                        <CompactSelect
                          aria-label="选择模型"
                          placeholder="从获取的模型列表中选择"
                          selectedKey={modelOptions.includes(selectedModel) ? selectedModel : ''}
                          onSelectionChange={(model) => updateChat({ model })}
                          items={modelOptions.map((model) => ({ id: model, label: model }))}
                        />
                      </div>
                    ) : candidateModels.length > 0 ? (
                      <div data-testid="recommended-models" className="flex flex-wrap gap-2">
                        {candidateModels.map((model) => (
                          <Button
                            key={model}
                            type="button"
                            size="sm"
                            variant="ghost"
                            onPress={() => updateChat({ model })}
                            className={`h-8 rounded-lg border px-2.5 font-mono text-xs ${selectedModel === model ? 'border-accent bg-accent-soft text-accent-ink' : 'border-hairline text-ink-secondary '}`}
                          >
                            {selectedModel === model ? <Check size={12} /> : null}
                            {model}
                          </Button>
                        ))}
                      </div>
                    ) : null}
                    <div role="status" aria-live="polite" aria-label="模型列表状态">
                      {mockFetchStatus !== 'idle' ? (
                        <p
                          className={`text-xs ${mockFetchStatus === 'success' ? 'text-emerald-700 dark:text-emerald-300' : mockFetchStatus === 'loading' ? 'text-accent' : 'text-amber-700 dark:text-amber-300'}`}
                        >
                          {mockFetchStatus === 'loading'
                            ? '正在获取模型…'
                            : mockFetchStatus === 'success'
                              ? `已找到 ${discoveredModels.length} 个模型，可从下拉列表选择`
                              : '未获取到可用模型，可继续手动填写。'}
                          {mockFetchStatus !== 'loading' && mockFetchStatus !== 'success' ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onPress={handleDiscoverModels}
                              className="ml-2 h-auto min-w-0 p-0 text-xs text-accent"
                            >
                              重试
                            </Button>
                          ) : null}
                        </p>
                      ) : null}
                    </div>
                  </div>
                </div>
              ) : null}

              {formData.type === 'deepl' ? (
                <div className="mt-5 space-y-4">
                  <h3 className="text-sm font-medium">DeepL 官方 API 连接配置</h3>
                  <TextField
                    type={showSecret ? 'text' : 'password'}
                    value={formData.authKey}
                    onChange={(authKey) => setFormDataAndMark({ ...formData, authKey })}
                    isInvalid={Boolean(validationErrors.authKey)}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">
                      Auth Key <span className="text-rose-500">*</span>
                    </Label>
                    <div className="relative">
                      <Input
                        aria-label="Auth Key"
                        placeholder="输入 DeepL Auth Key"
                        className={`${monoInputClass} pr-10`}
                      />
                      <Button
                        type="button"
                        isIconOnly
                        size="sm"
                        variant="ghost"
                        onPress={() => setShowSecret(!showSecret)}
                        aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                        className="absolute right-1 top-1 min-w-0 text-ink-muted"
                      >
                        {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                      </Button>
                    </div>
                    <ErrorText message={validationErrors.authKey} />
                  </TextField>
                  <div className="grid gap-4 @lg/form:grid-cols-2">
                    <CompactSelect
                      label="API 类型"
                      aria-label="API 版本类型"
                      selectedKey={formData.apiType}
                      onSelectionChange={(apiType) =>
                        setFormDataAndMark({
                          ...formData,
                          apiType: apiType as DeepLConfig['apiType'],
                        })
                      }
                      items={[
                        { id: 'free', label: 'Free' },
                        { id: 'pro', label: 'Pro' },
                      ]}
                    />
                    <CompactSelect
                      label="语气"
                      aria-label="语气风格偏好"
                      selectedKey={formData.formality}
                      onSelectionChange={(formality) =>
                        setFormDataAndMark({
                          ...formData,
                          formality: formality as DeepLConfig['formality'],
                        })
                      }
                      items={[
                        { id: 'default', label: '默认' },
                        { id: 'more', label: '更正式' },
                        { id: 'less', label: '更口语' },
                      ]}
                    />
                  </div>
                </div>
              ) : null}

              {formData.type === 'deeplx' ? (
                <div className="mt-5 space-y-4">
                  <h3 className="text-sm font-medium">DeepLX 连接配置</h3>
                  <TextField
                    value={formData.endpoint}
                    onChange={(endpoint) =>
                      setFormDataAndMark({ ...(formData as DeepLXConfig), endpoint })
                    }
                    isInvalid={Boolean(validationErrors.endpoint)}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">
                      完整接口地址 <span className="text-rose-500">*</span>
                    </Label>
                    <Input
                      aria-label="DeepLX 服务端点"
                      placeholder="http://127.0.0.1:1188/translate"
                      className={monoInputClass}
                    />
                    <p className="text-[11px] leading-4 text-ink-muted">
                      填写完整翻译接口地址。本机回环地址可使用 HTTP，远程地址必须使用 HTTPS。
                    </p>
                    <ErrorText message={validationErrors.endpoint} />
                  </TextField>
                  <TextField
                    type={showSecret ? 'text' : 'password'}
                    value={formData.apiKey ?? ''}
                    onChange={(apiKey) =>
                      setFormDataAndMark({ ...(formData as DeepLXConfig), apiKey })
                    }
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">访问令牌（可选）</Label>
                    <div className="relative">
                      <Input
                        aria-label="DeepLX 访问令牌"
                        placeholder="服务启用访问认证时填写"
                        className={`${monoInputClass} pr-10`}
                      />
                      <Button
                        type="button"
                        isIconOnly
                        size="sm"
                        variant="ghost"
                        onPress={() => setShowSecret(!showSecret)}
                        aria-label={showSecret ? '隐藏访问令牌' : '显示访问令牌'}
                        className="absolute right-1 top-1 min-w-0 text-ink-muted"
                      >
                        {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                      </Button>
                    </div>
                  </TextField>
                </div>
              ) : null}

              {formData.type === 'baidu' ? (
                <div className="mt-5 space-y-4">
                  <div className="grid gap-4 @lg/form:grid-cols-2">
                    <TextField
                      value={formData.appId}
                      onChange={(appId) => setFormDataAndMark({ ...formData, appId })}
                      isInvalid={Boolean(validationErrors.appId)}
                      className="gap-1.5"
                    >
                      <Label className="p-0 text-xs font-medium leading-5">
                        App ID <span className="text-rose-500">*</span>
                      </Label>
                      <Input aria-label="AppID" className={monoInputClass} />
                      <ErrorText message={validationErrors.appId} />
                    </TextField>
                    <TextField
                      type={showSecret ? 'text' : 'password'}
                      value={formData.secretKey}
                      onChange={(secretKey) => setFormDataAndMark({ ...formData, secretKey })}
                      isInvalid={Boolean(validationErrors.secretKey)}
                      className="gap-1.5"
                    >
                      <Label className="p-0 text-xs font-medium leading-5">
                        Secret Key <span className="text-rose-500">*</span>
                      </Label>
                      <div className="relative">
                        <Input aria-label="SecretKey" className={`${monoInputClass} pr-10`} />
                        <Button
                          type="button"
                          isIconOnly
                          size="sm"
                          variant="ghost"
                          onPress={() => setShowSecret(!showSecret)}
                          aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                          className="absolute right-1 top-1 min-w-0 text-ink-muted"
                        >
                          {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                        </Button>
                      </div>
                      <ErrorText message={validationErrors.secretKey} />
                    </TextField>
                  </div>
                  <TextField
                    value={formData.apiEndpoint}
                    onChange={(apiEndpoint) => setFormDataAndMark({ ...formData, apiEndpoint })}
                    isInvalid={Boolean(validationErrors.apiEndpoint)}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">服务端点</Label>
                    <Input className={monoInputClass} />
                    <ErrorText message={validationErrors.apiEndpoint} />
                  </TextField>
                  <CompactSelect
                    label="服务领域"
                    aria-label="百度服务领域"
                    selectedKey={formData.domain}
                    onSelectionChange={(domain) =>
                      setFormDataAndMark({
                        ...formData,
                        domain: domain as BaiduConfig['domain'],
                      })
                    }
                    items={[
                      { id: 'common', label: '通用' },
                      { id: 'it', label: '计算机 / IT' },
                      { id: 'finance', label: '金融' },
                      { id: 'bio', label: '生物医药' },
                    ]}
                  />
                </div>
              ) : null}

              {formData.type === 'azure-translator' ? (
                <div className="mt-5 space-y-4">
                  <h3 className="text-sm font-medium">Azure Translator 官方 API 连接配置</h3>
                  <div className="grid gap-4 @lg/form:grid-cols-2">
                    <TextField
                      type={showSecret ? 'text' : 'password'}
                      value={formData.apiKey}
                      onChange={(apiKey) => setFormDataAndMark({ ...formData, apiKey })}
                      isInvalid={Boolean(errors.apiKey)}
                      className="gap-1.5"
                    >
                      <Label className="p-0 text-xs font-medium leading-5">
                        Key <span className="text-rose-500">*</span>
                      </Label>
                      <div className="relative">
                        <Input
                          aria-label="Key"
                          placeholder="输入 Azure Translator Key"
                          className={`${monoInputClass} pr-10`}
                        />
                        <Button
                          type="button"
                          isIconOnly
                          size="sm"
                          variant="ghost"
                          onPress={() => setShowSecret(!showSecret)}
                          aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                          className="absolute right-1 top-1 min-w-0 text-ink-muted"
                        >
                          {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                        </Button>
                      </div>
                      <ErrorText message={errors.apiKey} />
                    </TextField>
                    <TextField
                      value={formData.region ?? ''}
                      onChange={(region) => setFormDataAndMark({ ...formData, region })}
                      className="gap-1.5"
                    >
                      <Label className="p-0 text-xs font-medium leading-5">
                        Region (区域，可选)
                      </Label>
                      <Input
                        aria-label="Region"
                        placeholder="例如：global 或 eastus"
                        className={monoInputClass}
                      />
                    </TextField>
                  </div>
                  <TextField
                    value={formData.endpoint ?? ''}
                    onChange={(endpoint) => setFormDataAndMark({ ...formData, endpoint })}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">服务端点 (可选覆盖)</Label>
                    <Input
                      aria-label="Endpoint"
                      placeholder="https://api.cognitive.microsofttranslator.com"
                      className={monoInputClass}
                    />
                  </TextField>
                </div>
              ) : null}

              {formData.type === 'google-translate' ? (
                <div className="mt-5 space-y-4">
                  <h3 className="text-sm font-medium">Google 翻译官方 API 连接配置</h3>
                  <TextField
                    type={showSecret ? 'text' : 'password'}
                    value={formData.apiKey}
                    onChange={(apiKey) => setFormDataAndMark({ ...formData, apiKey })}
                    isInvalid={Boolean(errors.apiKey)}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">
                      API Key <span className="text-rose-500">*</span>
                    </Label>
                    <div className="relative">
                      <Input
                        aria-label="API Key"
                        placeholder="输入 Google Cloud Translation API Key"
                        className={`${monoInputClass} pr-10`}
                      />
                      <Button
                        type="button"
                        isIconOnly
                        size="sm"
                        variant="ghost"
                        onPress={() => setShowSecret(!showSecret)}
                        aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                        className="absolute right-1 top-1 min-w-0 text-ink-muted"
                      >
                        {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                      </Button>
                    </div>
                    <ErrorText message={errors.apiKey} />
                  </TextField>
                  <TextField
                    value={formData.endpoint ?? ''}
                    onChange={(endpoint) => setFormDataAndMark({ ...formData, endpoint })}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">服务端点 (可选覆盖)</Label>
                    <Input
                      aria-label="Endpoint"
                      placeholder="https://translation.googleapis.com"
                      className={monoInputClass}
                    />
                  </TextField>
                </div>
              ) : null}

              {formData.type === 'youdao' ? (
                <div className="mt-5 space-y-4">
                  <h3 className="text-sm font-medium">网易有道智云官方 API 连接配置</h3>
                  <div className="grid gap-4 @lg/form:grid-cols-2">
                    <TextField
                      value={formData.appKey}
                      onChange={(appKey) => setFormDataAndMark({ ...formData, appKey })}
                      isInvalid={Boolean(errors.appKey)}
                      className="gap-1.5"
                    >
                      <Label className="p-0 text-xs font-medium leading-5">
                        AppKey (应用 ID) <span className="text-rose-500">*</span>
                      </Label>
                      <Input
                        aria-label="AppKey"
                        placeholder="输入有道应用 ID"
                        className={monoInputClass}
                      />
                      <ErrorText message={errors.appKey} />
                    </TextField>
                    <TextField
                      type={showSecret ? 'text' : 'password'}
                      value={formData.secretKey}
                      onChange={(secretKey) => setFormDataAndMark({ ...formData, secretKey })}
                      isInvalid={Boolean(errors.secretKey)}
                      className="gap-1.5"
                    >
                      <Label className="p-0 text-xs font-medium leading-5">
                        AppSecret (应用密钥) <span className="text-rose-500">*</span>
                      </Label>
                      <div className="relative">
                        <Input
                          aria-label="AppSecret"
                          placeholder="输入有道应用密钥"
                          className={`${monoInputClass} pr-10`}
                        />
                        <Button
                          type="button"
                          isIconOnly
                          size="sm"
                          variant="ghost"
                          onPress={() => setShowSecret(!showSecret)}
                          aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                          className="absolute right-1 top-1 min-w-0 text-ink-muted"
                        >
                          {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                        </Button>
                      </div>
                      <ErrorText message={errors.secretKey} />
                    </TextField>
                  </div>
                  <TextField
                    value={formData.apiEndpoint ?? ''}
                    onChange={(apiEndpoint) => setFormDataAndMark({ ...formData, apiEndpoint })}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">服务端点 (可选覆盖)</Label>
                    <Input
                      aria-label="Endpoint"
                      placeholder="https://openapi.youdao.com/api"
                      className={monoInputClass}
                    />
                  </TextField>
                </div>
              ) : null}

              {formData.type === 'caiyun' ? (
                <div className="mt-5 space-y-4">
                  <h3 className="text-sm font-medium">彩云小译官方 API 连接配置</h3>
                  <TextField
                    type={showSecret ? 'text' : 'password'}
                    value={formData.apiKey}
                    onChange={(apiKey) => setFormDataAndMark({ ...formData, apiKey })}
                    isInvalid={Boolean(errors.apiKey)}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">
                      Token (彩云令牌) <span className="text-rose-500">*</span>
                    </Label>
                    <div className="relative">
                      <Input
                        aria-label="Token"
                        placeholder="输入彩云小译 Token"
                        className={`${monoInputClass} pr-10`}
                      />
                      <Button
                        type="button"
                        isIconOnly
                        size="sm"
                        variant="ghost"
                        onPress={() => setShowSecret(!showSecret)}
                        aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                        className="absolute right-1 top-1 min-w-0 text-ink-muted"
                      >
                        {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                      </Button>
                    </div>
                    <ErrorText message={errors.apiKey} />
                  </TextField>
                </div>
              ) : null}

              {formData.type === 'niutrans' ? (
                <div className="mt-5 space-y-4">
                  <h3 className="text-sm font-medium">小牛翻译官方 API 连接配置</h3>
                  <TextField
                    type={showSecret ? 'text' : 'password'}
                    value={formData.apiKey}
                    onChange={(apiKey) => setFormDataAndMark({ ...formData, apiKey })}
                    isInvalid={Boolean(errors.apiKey)}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">
                      API Key <span className="text-rose-500">*</span>
                    </Label>
                    <div className="relative">
                      <Input
                        aria-label="API Key"
                        placeholder="输入小牛翻译 API Key"
                        className={`${monoInputClass} pr-10`}
                      />
                      <Button
                        type="button"
                        isIconOnly
                        size="sm"
                        variant="ghost"
                        onPress={() => setShowSecret(!showSecret)}
                        aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                        className="absolute right-1 top-1 min-w-0 text-ink-muted"
                      >
                        {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                      </Button>
                    </div>
                    <ErrorText message={errors.apiKey} />
                  </TextField>
                  <TextField
                    value={formData.apiEndpoint ?? ''}
                    onChange={(apiEndpoint) => setFormDataAndMark({ ...formData, apiEndpoint })}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">服务端点 (可选覆盖)</Label>
                    <Input
                      aria-label="Endpoint"
                      placeholder="https://api.niutrans.com/NiuTransServer/translation"
                      className={monoInputClass}
                    />
                  </TextField>
                </div>
              ) : null}

              {formData.type === 'tencent-tmt' ? (
                <div className="mt-5 space-y-4">
                  <h3 className="text-sm font-medium">腾讯云 TMT 文本翻译官方 API 连接配置</h3>
                  <div className="grid gap-4 @lg/form:grid-cols-2">
                    <TextField
                      value={formData.secretId}
                      onChange={(secretId) => setFormDataAndMark({ ...formData, secretId })}
                      isInvalid={Boolean(errors.secretId)}
                      className="gap-1.5"
                    >
                      <Label className="p-0 text-xs font-medium leading-5">
                        SecretId <span className="text-rose-500">*</span>
                      </Label>
                      <Input
                        aria-label="SecretId"
                        placeholder="输入腾讯云 SecretId"
                        className={monoInputClass}
                      />
                      <ErrorText message={errors.secretId} />
                    </TextField>
                    <TextField
                      type={showSecret ? 'text' : 'password'}
                      value={formData.secretKey}
                      onChange={(secretKey) => setFormDataAndMark({ ...formData, secretKey })}
                      isInvalid={Boolean(errors.secretKey)}
                      className="gap-1.5"
                    >
                      <Label className="p-0 text-xs font-medium leading-5">
                        SecretKey <span className="text-rose-500">*</span>
                      </Label>
                      <div className="relative">
                        <Input
                          aria-label="SecretKey"
                          placeholder="输入腾讯云 SecretKey"
                          className={`${monoInputClass} pr-10`}
                        />
                        <Button
                          type="button"
                          isIconOnly
                          size="sm"
                          variant="ghost"
                          onPress={() => setShowSecret(!showSecret)}
                          aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                          className="absolute right-1 top-1 min-w-0 text-ink-muted"
                        >
                          {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                        </Button>
                      </div>
                      <ErrorText message={errors.secretKey} />
                    </TextField>
                  </div>
                  <TextField
                    value={formData.region ?? ''}
                    onChange={(region) => setFormDataAndMark({ ...formData, region })}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">Region (地域，可选)</Label>
                    <Input
                      aria-label="Region"
                      placeholder="例如：ap-guangzhou (默认)"
                      className={monoInputClass}
                    />
                  </TextField>
                </div>
              ) : null}

              {formData.type === 'aliyun-mt' ? (
                <div className="mt-5 space-y-4">
                  <h3 className="text-sm font-medium">阿里云机器翻译官方 API 连接配置</h3>
                  <div className="grid gap-4 @lg/form:grid-cols-2">
                    <TextField
                      value={formData.apiKey}
                      onChange={(apiKey) => setFormDataAndMark({ ...formData, apiKey })}
                      isInvalid={Boolean(errors.apiKey)}
                      className="gap-1.5"
                    >
                      <Label className="p-0 text-xs font-medium leading-5">
                        AccessKeyId <span className="text-rose-500">*</span>
                      </Label>
                      <Input
                        aria-label="AccessKeyId"
                        placeholder="输入阿里云 AccessKeyId"
                        className={monoInputClass}
                      />
                      <ErrorText message={errors.apiKey} />
                    </TextField>
                    <TextField
                      type={showSecret ? 'text' : 'password'}
                      value={formData.secretKey}
                      onChange={(secretKey) => setFormDataAndMark({ ...formData, secretKey })}
                      isInvalid={Boolean(errors.secretKey)}
                      className="gap-1.5"
                    >
                      <Label className="p-0 text-xs font-medium leading-5">
                        AccessKeySecret <span className="text-rose-500">*</span>
                      </Label>
                      <div className="relative">
                        <Input
                          aria-label="AccessKeySecret"
                          placeholder="输入阿里云 AccessKeySecret"
                          className={`${monoInputClass} pr-10`}
                        />
                        <Button
                          type="button"
                          isIconOnly
                          size="sm"
                          variant="ghost"
                          onPress={() => setShowSecret(!showSecret)}
                          aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                          className="absolute right-1 top-1 min-w-0 text-ink-muted"
                        >
                          {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                        </Button>
                      </div>
                      <ErrorText message={errors.secretKey} />
                    </TextField>
                  </div>
                  <TextField
                    value={formData.apiEndpoint ?? ''}
                    onChange={(apiEndpoint) => setFormDataAndMark({ ...formData, apiEndpoint })}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">服务端点 (可选覆盖)</Label>
                    <Input
                      aria-label="Endpoint"
                      placeholder="https://mt.aliyuncs.com/"
                      className={monoInputClass}
                    />
                  </TextField>
                </div>
              ) : null}

              {formData.type === 'volcengine-translate' ? (
                <div className="mt-5 space-y-4">
                  <h3 className="text-sm font-medium">火山引擎机器翻译官方 API 连接配置</h3>
                  <div className="grid gap-4 @lg/form:grid-cols-2">
                    <TextField
                      value={formData.apiKey}
                      onChange={(apiKey) => setFormDataAndMark({ ...formData, apiKey })}
                      isInvalid={Boolean(errors.apiKey)}
                      className="gap-1.5"
                    >
                      <Label className="p-0 text-xs font-medium leading-5">
                        AccessKeyId <span className="text-rose-500">*</span>
                      </Label>
                      <Input
                        aria-label="AccessKeyId"
                        placeholder="输入火山引擎 AccessKeyId"
                        className={monoInputClass}
                      />
                      <ErrorText message={errors.apiKey} />
                    </TextField>
                    <TextField
                      type={showSecret ? 'text' : 'password'}
                      value={formData.secretKey}
                      onChange={(secretKey) => setFormDataAndMark({ ...formData, secretKey })}
                      isInvalid={Boolean(errors.secretKey)}
                      className="gap-1.5"
                    >
                      <Label className="p-0 text-xs font-medium leading-5">
                        SecretAccessKey <span className="text-rose-500">*</span>
                      </Label>
                      <div className="relative">
                        <Input
                          aria-label="SecretAccessKey"
                          placeholder="输入火山引擎 SecretAccessKey"
                          className={`${monoInputClass} pr-10`}
                        />
                        <Button
                          type="button"
                          isIconOnly
                          size="sm"
                          variant="ghost"
                          onPress={() => setShowSecret(!showSecret)}
                          aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                          className="absolute right-1 top-1 min-w-0 text-ink-muted"
                        >
                          {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                        </Button>
                      </div>
                      <ErrorText message={errors.secretKey} />
                    </TextField>
                  </div>
                  <TextField
                    value={formData.region ?? ''}
                    onChange={(region) => setFormDataAndMark({ ...formData, region })}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">Region (地域，可选)</Label>
                    <Input
                      aria-label="Region"
                      placeholder="例如：cn-north-1 (默认)"
                      className={monoInputClass}
                    />
                  </TextField>
                </div>
              ) : null}

              {formData.type === 'ollama' ? (
                <div className="mt-5 space-y-4">
                  <TextField
                    value={formData.endpoint}
                    onChange={(endpoint) => updateOllama({ endpoint })}
                    isInvalid={Boolean(validationErrors.endpoint)}
                    className="gap-1.5"
                  >
                    <Label className="p-0 text-xs font-medium leading-5">
                      本地服务端点 <span className="text-rose-500">*</span>
                    </Label>
                    <Input placeholder="http://localhost:11434" className={monoInputClass} />
                    <ErrorText message={validationErrors.endpoint} />
                  </TextField>
                  <div className="grid gap-4 @lg/form:grid-cols-[minmax(0,1fr)_150px]">
                    <TextField
                      value={formData.model}
                      onChange={(model) => updateOllama({ model })}
                      isInvalid={Boolean(validationErrors.model)}
                      className="gap-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <Label className="p-0 text-xs font-medium leading-5">
                          模型 <span className="text-rose-500">*</span>
                        </Label>
                        {supportsModelDiscovery(formData.type) ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            data-testid="discover-ollama-models-btn"
                            onPress={handleDiscoverModels}
                            isDisabled={mockFetchStatus === 'loading'}
                            className="h-auto min-w-0 p-0 text-xs text-accent"
                          >
                            {mockFetchStatus === 'loading' ? '获取中…' : '获取模型'}
                          </Button>
                        ) : null}
                      </div>
                      <Input aria-label="模型名称" className={monoInputClass} />
                      <ErrorText message={validationErrors.model} />
                    </TextField>
                    <TextField
                      type="number"
                      value={String(formData.contextWindow)}
                      onChange={(value) =>
                        updateOllama({ contextWindow: Number.parseInt(value, 10) || 2048 })
                      }
                      className="gap-1.5"
                    >
                      <Label className="p-0 text-xs font-medium leading-5">上下文长度</Label>
                      <Input className={monoInputClass} />
                    </TextField>
                  </div>
                  {discoveredModels.length > 0 ? (
                    <div data-testid="ollama-discovered-models">
                      <CompactSelect
                        aria-label="选择 Ollama 模型"
                        placeholder="从获取的模型列表中选择"
                        selectedKey={
                          discoveredModels.includes(formData.model) ? formData.model : ''
                        }
                        onSelectionChange={(model) => updateOllama({ model })}
                        items={discoveredModels.map((model) => ({ id: model, label: model }))}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>

            <section className="border-b border-hairline py-4">
              <Button
                type="button"
                variant="ghost"
                onPress={() => setShowAdvanced(!showAdvanced)}
                aria-expanded={showAdvanced}
                aria-controls={advancedId}
                className="flex w-full items-center justify-between rounded-lg px-0 text-left hover:bg-transparent"
              >
                <span>
                  <span className="block text-sm font-semibold">高级参数配置</span>
                  <span className="mt-1 block text-xs font-normal text-ink-muted">
                    提示词、变量、采样和请求限制按需展开，不影响基本连接。
                  </span>
                </span>
                {showAdvanced ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              </Button>
              {showAdvanced ? (
                <div id={advancedId} className="mt-5 space-y-6">
                  {isChatConfig(formData) && supportsGenericPrompt(formData.type) ? (
                    <div className="space-y-4">
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <h3 className="text-sm font-medium">翻译提示词</h3>
                          <p className="mt-1 text-xs text-ink-muted">
                            保留变量即可让翻译方向随源语言与目标语言变化；请求只会把当前文本和语言参数交给已配置服务。
                          </p>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onPress={() => setIsResetPromptConfirmOpen(true)}
                          className="shrink-0 text-xs text-ink-secondary"
                        >
                          <RotateCcw size={13} />
                          恢复默认
                        </Button>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {(
                          ['standard', 'natural', 'technical', 'business'] as PromptTemplateKey[]
                        ).map((key) => (
                          <Button
                            key={key}
                            type="button"
                            size="sm"
                            variant="ghost"
                            onPress={() => handleApplyPromptTemplate(key)}
                            className={`h-8 rounded-lg border px-2.5 text-xs ${(formData.promptTemplate ?? 'standard') === key ? 'border-accent bg-accent-soft text-accent-ink' : 'border-hairline '}`}
                          >
                            {DEFAULT_TRANSLATION_PROMPTS[key].name}
                          </Button>
                        ))}
                      </div>
                      <div className="flex flex-wrap gap-2" data-testid="prompt-variable-group">
                        {(['{{text}}', '{{from}}', '{{to}}'] as const).map((variable) => (
                          <Button
                            key={variable}
                            type="button"
                            size="sm"
                            variant="ghost"
                            data-prompt-variable-chip=""
                            onPress={() => handleInsertVariable('user', variable)}
                            className="h-8 rounded-lg bg-subtle px-2 font-mono text-xs text-accent"
                          >
                            + {variable}
                          </Button>
                        ))}
                      </div>
                      <TextField
                        value={formData.systemPrompt ?? ''}
                        onChange={(systemPrompt) =>
                          setFormDataAndMark({
                            ...formData,
                            systemPrompt,
                            promptTemplate: 'custom',
                          })
                        }
                        className="gap-1.5"
                      >
                        <Label className="p-0 text-xs font-medium leading-5">系统提示词</Label>
                        <TextArea
                          rows={3}
                          className="w-full rounded-lg border border-hairline-strong bg-surface p-3 text-sm outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
                        />
                      </TextField>
                      <TextField
                        value={formData.userPrompt ?? ''}
                        onChange={(userPrompt) =>
                          setFormDataAndMark({ ...formData, userPrompt, promptTemplate: 'custom' })
                        }
                        isInvalid={promptErrors.length > 0}
                        className="gap-1.5"
                      >
                        <Label className="p-0 text-xs font-medium leading-5">
                          用户提示词 <span className="text-rose-500">*</span>
                        </Label>
                        <TextArea
                          rows={4}
                          className="w-full rounded-lg border border-hairline-strong bg-surface p-3 text-sm outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
                        />
                        {promptErrors.map((error) => (
                          <ErrorText key={error} message={error} />
                        ))}
                      </TextField>
                      <Button
                        type="button"
                        variant="ghost"
                        onPress={() => setShowPromptPreview(!showPromptPreview)}
                        className="px-0 text-xs text-accent"
                      >
                        {showPromptPreview ? '收起预览' : '预览一次替换结果'}
                        {showPromptPreview ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                      </Button>
                      {showPromptPreview && evaluatedPrompts ? (
                        <div className="space-y-3 rounded-lg bg-surface-2 p-3 text-xs">
                          <div>
                            <p className="mb-1 font-medium text-ink-muted">System</p>
                            <p className="whitespace-pre-wrap leading-5">
                              {evaluatedPrompts.system}
                            </p>
                          </div>
                          <div>
                            <p className="mb-1 font-medium text-ink-muted">User</p>
                            <p className="whitespace-pre-wrap leading-5">{evaluatedPrompts.user}</p>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  {isChatConfig(formData) ? (
                    <div className="space-y-4">
                      <div className="grid gap-3 @md/form:grid-cols-2">
                        <div
                          data-testid="temperature-follow-default"
                          className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-hairline px-3 py-2.5"
                        >
                          <div className="min-w-0">
                            <p className="text-xs font-medium text-ink">采样温度</p>
                            <p className="mt-0.5 text-[11px] leading-4 text-ink-muted">
                              跟随服务默认值
                            </p>
                          </div>
                          <CompactSwitch
                            isSelected={temperatureFollowDefault}
                            onChange={toggleTemperatureDefault}
                            layout="inline"
                            aria-label="采样温度跟随服务默认"
                          >
                            跟随默认
                          </CompactSwitch>
                        </div>
                        <div
                          data-testid="topp-follow-default"
                          className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-hairline px-3 py-2.5"
                        >
                          <div className="min-w-0">
                            <p className="text-xs font-medium text-ink">Top P</p>
                            <p className="mt-0.5 text-[11px] leading-4 text-ink-muted">
                              跟随服务默认值
                            </p>
                          </div>
                          <CompactSwitch
                            isSelected={topPFollowDefault}
                            onChange={toggleTopPDefault}
                            layout="inline"
                            aria-label="Top P 跟随服务默认"
                          >
                            跟随默认
                          </CompactSwitch>
                        </div>
                      </div>
                      <div className="grid gap-4 @md/form:grid-cols-2">
                        {!temperatureFollowDefault ? (
                          <TextField
                            type="number"
                            value={String(formData.temperature ?? 0.3)}
                            onChange={(value) =>
                              setFormDataAndMark({
                                ...formData,
                                temperature: Number.parseFloat(value) || 0,
                              })
                            }
                            isInvalid={Boolean(validationErrors.temperature)}
                            className="gap-1.5"
                          >
                            <Label className="p-0 text-xs font-medium leading-5">
                              采样温度 ({formData.temperature ?? 0.3})
                            </Label>
                            <Input data-testid="temperature-explicit" className={monoInputClass} />
                            <ErrorText message={validationErrors.temperature} />
                          </TextField>
                        ) : null}
                        {!topPFollowDefault ? (
                          <TextField
                            type="number"
                            value={String(formData.topP ?? 1)}
                            onChange={(value) =>
                              setFormDataAndMark({
                                ...formData,
                                topP: Number.parseFloat(value) || 0,
                              })
                            }
                            className="gap-1.5"
                          >
                            <Label className="p-0 text-xs font-medium leading-5">
                              Top P ({formData.topP ?? 1})
                            </Label>
                            <Input data-testid="topp-explicit" className={monoInputClass} />
                          </TextField>
                        ) : null}
                        <TextField
                          type="number"
                          value={String(formData.maxTokens ?? 2048)}
                          onChange={(value) =>
                            setFormDataAndMark({
                              ...formData,
                              maxTokens: Number.parseInt(value, 10) || 0,
                            })
                          }
                          className="gap-1.5"
                        >
                          <Label className="p-0 text-xs font-medium leading-5">
                            最大输出 token
                          </Label>
                          <Input className={monoInputClass} />
                        </TextField>
                      </div>
                    </div>
                  ) : null}
                  {isChatConfig(formData) ? (
                    <div className="grid gap-4">
                      <TextField
                        type="number"
                        value={String(formData.timeoutMs ?? 15000)}
                        onChange={(value) =>
                          setFormDataAndMark({
                            ...formData,
                            timeoutMs: Number.parseInt(value, 10) || 15000,
                          })
                        }
                        isInvalid={Boolean(validationErrors.timeoutMs)}
                        className="gap-1.5"
                      >
                        <Label className="p-0 text-xs font-medium leading-5">
                          请求超时（毫秒）
                        </Label>
                        <Input className={monoInputClass} />
                        <ErrorText message={validationErrors.timeoutMs} />
                      </TextField>
                      <CompactSwitch
                        isSelected={formData.isStreaming ?? true}
                        onChange={(isStreaming) => setFormDataAndMark({ ...formData, isStreaming })}
                        aria-label="启用流式输出"
                        className="rounded-lg border border-hairline p-3"
                      >
                        流式输出
                      </CompactSwitch>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>
          </div>
        </AppScrollArea>
      </div>

      <footer
        data-testid="service-config-footer"
        className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-hairline bg-surface px-5 py-3 sm:px-8"
      >
        <div className="flex min-w-0 items-center gap-3">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onPress={handleTestConnection}
            isDisabled={!isFormValid || testStatus === 'testing'}
            className="rounded-lg border border-hairline-strong px-3 text-xs"
          >
            <RefreshCw size={13} className={testStatus === 'testing' ? 'animate-spin' : ''} />
            测试连接
          </Button>
          <StatusLine status={testStatus} message={testResultMsg} />
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="service-config-cancel-btn"
            onPress={onCancel}
            className="rounded-lg px-3 text-xs"
          >
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="service-config-save-btn"
            isDisabled={!isFormValid}
            onPress={() => {
              if (isFormValid) void onSave();
            }}
            className="rounded-lg bg-accent px-4 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:cursor-not-allowed disabled:bg-subtle"
          >
            保存配置
          </Button>
        </div>
      </footer>

      {isResetPromptConfirmOpen ? (
        <ConfirmDialog
          isOpen
          title="恢复默认提示词？"
          description="此操作将覆盖当前 System Prompt 和 User Prompt，不影响连接、模型或密钥。"
          cancelLabel="继续编辑"
          confirmLabel="恢复默认"
          onCancel={() => setIsResetPromptConfirmOpen(false)}
          onConfirm={handleResetPrompts}
          confirmVariant="primary"
          portalContainer={portalContainer}
        />
      ) : null}
      {pendingPreset ? (
        <ConfirmDialog
          isOpen
          title="切换预设将覆盖当前草稿"
          description="名称、连接信息、模型和高级设置会改为所选服务的默认值。"
          extra={<div data-testid="preset-overwrite-confirm" />}
          cancelLabel="取消"
          confirmLabel="确认切换"
          onCancel={() => setPendingPreset(null)}
          onConfirm={() => applyPreset(pendingPreset)}
          confirmVariant="primary"
          portalContainer={portalContainer}
        />
      ) : null}
    </div>
  );
}
