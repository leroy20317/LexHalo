import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, ArrowLeft, Check, Eye, EyeOff, RefreshCw } from 'lucide-react';
import { ProviderIcon } from '../components/ProviderIcon';
import {
  AppScrollArea,
  Button,
  CompactSelect,
  CompactSwitch,
  FieldError,
  Input,
  Label,
  TextArea,
  TextField,
} from '../components/ui';
import { loadDesktopSettings } from '../desktop/desktopSettings';
import type {
  BaiduOcrConfig,
  CustomHttpOcrConfig,
  LocalNativeOcrConfig,
  OcrConfig,
  OcrProviderType,
  OpenAiVisionOcrConfig,
  TencentCloudOcrConfig,
} from '../types/ui';
import {
  validateCustomHttpBody,
  validateOcrEndpoint,
  validateOcrHeadersJson,
  validateOcrTimeout,
  validateResponsePath,
} from '../session/ocrValidation';

export interface OcrServiceConfigPageProps {
  config: OcrConfig | null;
  isAdding?: boolean;
  onBack: () => void;
  onCancel: () => void;
  onSave: (saved: OcrConfig, draftRevision?: number | string) => void | boolean | Promise<boolean>;
  onDirtyChange?: (isDirty: boolean) => void;
  onDraftRevisionChange?: (revision: number | string) => void;
  onValidityChange?: (isValid: boolean) => void;
  registerSaveHandler?: (handler: () => boolean | Promise<boolean>) => void;
  nativeShell?: boolean;
}

const DEFAULT_NEW_TENCENT_OCR: TencentCloudOcrConfig = {
  id: 'cloud-tencent-new',
  type: 'tencent-cloud',
  name: '腾讯云 OCR (通用文字版)',
  enabled: true,
  status: 'ready',
  secretId: '',
  secretKey: '',
  apiType: 'general-accurate',
  region: 'ap-guangzhou',
  endpoint: 'ocr.tencentcloudapi.com',
  timeoutMs: 8000,
};

const DEFAULT_NEW_BAIDU_OCR: BaiduOcrConfig = {
  id: 'ocr-baidu-new',
  type: 'baidu-ocr',
  name: '百度 OCR (通用文字识别)',
  enabled: true,
  status: 'ready',
  apiKey: '',
  secretKey: '',
  apiType: 'accurate-basic',
  timeoutMs: 8000,
};

const DEFAULT_NEW_OPENAI_VISION_OCR: OpenAiVisionOcrConfig = {
  id: 'ocr-vision-new',
  type: 'openai-vision',
  name: '自定义视觉模型 OCR',
  enabled: true,
  status: 'ready',
  endpoint: 'https://api.openai.com/v1/chat/completions',
  apiKey: '',
  headersJson: '',
  model: 'gpt-4o-mini',
  prompt: '识别图片中的文字并直接输出识别结果，不要附加任何解释或说明。',
  timeoutMs: 30000,
};

const DEFAULT_NEW_CUSTOM_HTTP_OCR: CustomHttpOcrConfig = {
  id: 'ocr-http-new',
  type: 'custom-http',
  name: '自定义 HTTP OCR',
  enabled: true,
  status: 'ready',
  endpoint: 'http://localhost:8000/ocr',
  apiKey: '',
  headersJson: '',
  bodyFormat: 'json',
  bodyTemplate: '{\n  "image": "{{image_base64}}"\n}',
  imageField: 'file',
  responsePath: 'text',
  textJoiner: '\n',
  timeoutMs: 30000,
};

export function OcrServiceConfigPage({
  config,
  isAdding = false,
  onBack,
  onCancel,
  onSave,
  onDirtyChange,
  onDraftRevisionChange,
  onValidityChange,
  registerSaveHandler,
}: OcrServiceConfigPageProps) {
  const [initialConfig] = useState<OcrConfig>(() => {
    if (config) return { ...config };
    return { ...DEFAULT_NEW_TENCENT_OCR, id: `ocr-tencent-${Date.now()}` };
  });

  const [formData, setFormDataState] = useState<OcrConfig>(initialConfig);
  const draftRevision = JSON.stringify(formData);
  const [showSecretKey, setShowSecretKey] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const typeDrafts = useRef<Partial<Record<OcrProviderType, OcrConfig>>>({});
  const bodyDrafts = useRef<Partial<Record<'json' | 'multipart', string>>>({});
  const probeGeneration = useRef(0);
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [testResultMsg, setTestResultMsg] = useState('');
  const [touchedFields, setTouchedFields] = useState<Record<string, boolean>>({});

  useEffect(
    () => () => {
      probeGeneration.current += 1;
    },
    [],
  );
  const setFormData = (next: OcrConfig): void => {
    probeGeneration.current += 1;
    setTestStatus('idle');
    setTestResultMsg('');
    setFormDataState(next);
  };

  const markTouched = (field: string): void => {
    setTouchedFields((current) => ({ ...current, [field]: true }));
  };

  // 脏状态计算
  const isDirty = useMemo(() => {
    return JSON.stringify(formData) !== JSON.stringify(initialConfig);
  }, [formData, initialConfig]);

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    onDraftRevisionChange?.(draftRevision);
  }, [draftRevision, onDraftRevisionChange]);

  const handleTypeChange = (newType: string) => {
    if (!isAdding || newType === formData.type) return;
    const templates = {
      'tencent-cloud': DEFAULT_NEW_TENCENT_OCR,
      'baidu-ocr': DEFAULT_NEW_BAIDU_OCR,
      'openai-vision': DEFAULT_NEW_OPENAI_VISION_OCR,
      'custom-http': DEFAULT_NEW_CUSTOM_HTTP_OCR,
    };
    if (!(newType in templates)) return;
    const type = newType as keyof typeof templates;
    typeDrafts.current[formData.type] = formData;
    const template = templates[type];
    const nameWasDefault = Object.values(templates).some((item) => item.name === formData.name);
    setFormData(
      typeDrafts.current[type] ?? {
        ...template,
        id: `ocr-${type}-${Date.now()}`,
        name: nameWasDefault || !formData.name?.trim() ? template.name : formData.name,
      },
    );
    setShowApiKey(false);
    setShowSecretKey(false);
    setTouchedFields({});
    setTestStatus('idle');
    setTestResultMsg('');
  };

  const handleBodyFormatChange = (newFormat: string) => {
    if (formData.type !== 'custom-http' || (newFormat !== 'json' && newFormat !== 'multipart'))
      return;
    bodyDrafts.current[formData.bodyFormat] = formData.bodyTemplate;
    setFormData({
      ...formData,
      bodyFormat: newFormat,
      bodyTemplate:
        bodyDrafts.current[newFormat] ??
        (newFormat === 'json' ? DEFAULT_NEW_CUSTOM_HTTP_OCR.bodyTemplate : '{}'),
    });
  };

  // 表单校验
  const validationErrors = useMemo(() => {
    const errors: Record<string, string> = {};
    if (!formData.name?.trim()) {
      errors.name = 'OCR 实例名称不能为空';
    }

    if (formData.type === 'tencent-cloud') {
      const tc = formData as TencentCloudOcrConfig;
      if (!tc.secretId?.trim()) {
        errors.secretId = 'SecretId 不能为空';
      }
      if (!tc.secretKey?.trim()) {
        errors.secretKey = 'SecretKey 不能为空';
      }
      const timeoutCheck = validateOcrTimeout(tc.timeoutMs, 'tencent-cloud');
      if (!timeoutCheck.valid && timeoutCheck.error) {
        errors.timeoutMs = timeoutCheck.error;
      }
    } else if (formData.type === 'baidu-ocr') {
      const bd = formData as BaiduOcrConfig;
      if (!bd.apiKey?.trim()) {
        errors.apiKey = 'API Key 不能为空';
      }
      if (!bd.secretKey?.trim()) {
        errors.secretKey = 'Secret Key 不能为空';
      }
      const timeoutCheck = validateOcrTimeout(bd.timeoutMs, 'baidu-ocr');
      if (!timeoutCheck.valid && timeoutCheck.error) {
        errors.timeoutMs = timeoutCheck.error;
      }
    } else if (formData.type === 'openai-vision') {
      const ov = formData as OpenAiVisionOcrConfig;
      const endpointCheck = validateOcrEndpoint(ov.endpoint ?? '');
      if (!endpointCheck.valid && endpointCheck.error) {
        errors.endpoint = endpointCheck.error;
      }
      const headersCheck = validateOcrHeadersJson(ov.headersJson ?? '');
      if (!headersCheck.valid && headersCheck.error) {
        errors.headersJson = headersCheck.error;
      }
      if (!ov.model?.trim()) {
        errors.model = '视觉模型名称不能为空 (如 gpt-4o, gpt-4o-mini 等)';
      }
      if (!ov.prompt?.trim()) {
        errors.prompt = '识别提示词 Prompt 不能为空';
      }
      if (ov.formulaSupported && ov.formulaPrompt !== undefined && !ov.formulaPrompt?.trim()) {
        errors.formulaPrompt = '已开启专用公式识别，公式专用提示词 Prompt 不能为空';
      }
      const timeoutCheck = validateOcrTimeout(ov.timeoutMs, 'openai-vision');
      if (!timeoutCheck.valid && timeoutCheck.error) {
        errors.timeoutMs = timeoutCheck.error;
      }
    } else if (formData.type === 'custom-http') {
      const ch = formData as CustomHttpOcrConfig;
      const endpointCheck = validateOcrEndpoint(ch.endpoint ?? '');
      if (!endpointCheck.valid && endpointCheck.error) {
        errors.endpoint = endpointCheck.error;
      }
      const headersCheck = validateOcrHeadersJson(ch.headersJson ?? '', ch.bodyFormat);
      if (!headersCheck.valid && headersCheck.error) {
        errors.headersJson = headersCheck.error;
      }
      const bodyCheck = validateCustomHttpBody(
        ch.bodyFormat,
        ch.bodyTemplate ?? '',
        ch.imageField ?? '',
      );
      if (!bodyCheck.valid && bodyCheck.error) {
        errors.bodyTemplate = bodyCheck.error;
      }
      if (ch.bodyFormat === 'multipart' && !ch.imageField?.trim()) {
        errors.imageField = '必须指定图片文件表单字段名称';
      }
      const pathCheck = validateResponsePath(ch.responsePath ?? '');
      if (!pathCheck.valid && pathCheck.error) {
        errors.responsePath = pathCheck.error;
      }
      if (ch.formulaSupported) {
        if (ch.formulaBodyTemplate && ch.formulaBodyTemplate?.trim()) {
          const fBodyCheck = validateCustomHttpBody(
            ch.bodyFormat,
            ch.formulaBodyTemplate,
            ch.imageField ?? '',
          );
          if (!fBodyCheck.valid && fBodyCheck.error) {
            errors.formulaBodyTemplate = `公式请求体模板错误: ${fBodyCheck.error}`;
          }
        }
        if (ch.formulaResponsePath && ch.formulaResponsePath?.trim()) {
          const fPathCheck = validateResponsePath(ch.formulaResponsePath);
          if (!fPathCheck.valid && fPathCheck.error) {
            errors.formulaResponsePath = `公式响应路径错误: ${fPathCheck.error}`;
          }
        }
      }
      const timeoutCheck = validateOcrTimeout(ch.timeoutMs, 'custom-http');
      if (!timeoutCheck.valid && timeoutCheck.error) {
        errors.timeoutMs = timeoutCheck.error;
      }
    }

    return errors;
  }, [formData]);

  const isValid = Object.keys(validationErrors).length === 0;
  const visibleErrors: Record<string, string> = Object.fromEntries(
    Object.entries(validationErrors).filter(([field]) => !isAdding || touchedFields[field]),
  );

  useEffect(() => {
    onValidityChange?.(isValid);
  }, [isValid, onValidityChange]);

  const handleSaveInternal = useCallback((): boolean | Promise<boolean> => {
    if (!isValid) return false;
    const result = onSave(formData, draftRevision);
    if (result === undefined) return true;
    return result;
  }, [isValid, formData, onSave, draftRevision]);

  useEffect(() => {
    if (registerSaveHandler) {
      registerSaveHandler(handleSaveInternal);
    }
  }, [registerSaveHandler, handleSaveInternal]);

  // Esc 取消/离开校验，Cmd/Ctrl+S 快捷保存
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        e.stopPropagation();
        if (isValid && (isDirty || isAdding)) {
          void handleSaveInternal();
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onCancel, isValid, isDirty, isAdding, handleSaveInternal]);

  // 连通性测试
  const handleTestConnection = () => {
    const generation = ++probeGeneration.current;
    const isCurrent = () => generation === probeGeneration.current;
    setTestStatus('testing');
    setTestResultMsg('将发送内置 1×1 测试图，不是用户截图。');
    void import('../services/client')
      .then(async ({ api }) => {
        const loaded = await loadDesktopSettings().catch(() => null);
        const network = (loaded?.network ?? {}) as {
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
        const instanceTimeout =
          'timeoutMs' in formData && typeof formData.timeoutMs === 'number'
            ? formData.timeoutMs
            : undefined;
        if (!isCurrent()) return undefined;
        return api.testOcrProvider(formData, {
          proxyMode: network.proxyMode ?? 'system',
          proxyUrl: network.proxyUrl ?? '',
          timeoutMs: instanceTimeout ?? network.timeoutMs ?? 15000,
          proxyHost: network.proxyHost ?? network.proxy_host ?? '',
          proxyPort: network.proxyPort ?? network.proxy_port ?? 0,
          proxyUsername: network.proxyUsername ?? network.proxy_username ?? '',
        });
      })
      .then((result) => {
        if (!isCurrent()) return;
        const typed = result as { ok?: boolean; message?: string; latencyMs?: number };
        setTestStatus(typed.ok ? 'success' : 'error');
        setTestResultMsg(
          `${typed.message ?? '测试结束'}${typeof typed.latencyMs === 'number' ? ` · ${typed.latencyMs}ms` : ''}`,
        );
      })
      .catch((error) => {
        if (!isCurrent()) return;
        setTestStatus('error');
        setTestResultMsg(error instanceof Error ? error.message : String(error));
      });
  };

  const isLocalNative = formData.type === 'local-native';

  return (
    <div
      data-testid="ocr-service-config-page"
      className="flex h-full flex-col min-w-0 overflow-hidden bg-surface text-ink"
    >
      {/* 页头 */}
      <div className="flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-2 py-2 border-b border-hairline bg-surface px-6">
        <div className="flex min-w-0 items-center gap-3">
          <Button
            size="sm"
            variant="ghost"
            type="button"
            data-testid="back-to-ocr-services-btn"
            onPress={onBack}
            className="flex items-center gap-1.5 rounded-lg border border-hairline bg-surface px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-subtle"
          >
            <ArrowLeft size={13} />
            <span>返回服务列表</span>
          </Button>
          <div className="h-4 w-px bg-subtle" />
          <div>
            <h2 className="text-sm font-semibold text-ink">
              {isAdding ? '新增 OCR 识别服务' : '配置 OCR 识别服务'}
            </h2>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <ProviderIcon providerType={formData.type} name={formData.name} size={18} />
          <span
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
              isLocalNative
                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                : 'bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
            }`}
          >
            {formData.type === 'local-native'
              ? '系统原生离线'
              : formData.type === 'tencent-cloud'
                ? '腾讯云 OCR'
                : formData.type === 'baidu-ocr'
                  ? '百度 OCR'
                  : formData.type === 'openai-vision'
                    ? '视觉模型识别'
                    : '自定义接口识别'}
          </span>
        </div>
      </div>

      {/* 表单内容 */}
      <AppScrollArea className="min-h-0 min-w-0 flex-1 overflow-y-auto px-6 py-5 space-y-4">
        {isAdding && (
          <CompactSelect
            label="服务协议类型 *"
            aria-label="服务协议类型"
            selectedKey={formData.type}
            onSelectionChange={handleTypeChange}
            items={[
              { id: 'tencent-cloud', label: '腾讯云 OCR (官方 API)' },
              { id: 'baidu-ocr', label: '百度 OCR (官方 API)' },
              { id: 'openai-vision', label: '自定义视觉模型 (Chat Completions)' },
              { id: 'custom-http', label: '自定义 HTTP OCR (JSON / Multipart)' },
            ]}
          />
        )}

        {isLocalNative ? (
          <div className="rounded-xl border border-hairline bg-surface-2 p-4 text-xs text-ink-secondary space-y-2">
            <p className="font-semibold text-ink">本机文字识别</p>
            <p className="text-[11px] leading-relaxed text-ink-muted">
              文字识别在本机运行，图像不会上传。
            </p>
            <div className="mt-2 space-y-1">
              <span className="font-medium text-ink-secondary">可用语言</span>
              {(formData as LocalNativeOcrConfig).installedLanguages?.length ? null : (
                <p>未获取到可用语言。</p>
              )}
              <ul className="list-disc pl-4 text-[11px] text-ink-secondary">
                {(formData as LocalNativeOcrConfig).installedLanguages?.map((lang: string) => (
                  <li key={lang}>{lang}</li>
                ))}
              </ul>
            </div>
          </div>
        ) : (
          <>
            <TextField
              value={formData.name}
              onChange={(value) => setFormData({ ...formData, name: value })}
              onBlur={() => markTouched('name')}
              isInvalid={Boolean(visibleErrors.name)}
              className="w-full gap-1.5"
            >
              <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                实例显示名称 <span className="text-rose-500">*</span>
              </Label>
              <Input
                aria-label="实例显示名称"
                placeholder={
                  formData.type === 'tencent-cloud'
                    ? '例如: 腾讯云 OCR 生产高精度'
                    : formData.type === 'baidu-ocr'
                      ? '例如: 百度 OCR 通用识别'
                      : formData.type === 'openai-vision'
                        ? '例如: GPT-4o 视觉识别'
                        : '例如: 自建 PaddleOCR 接口'
                }
                className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 text-sm text-ink outline-none focus:border-accent"
              />
              {visibleErrors.name ? (
                <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                  {visibleErrors.name}
                </FieldError>
              ) : null}
            </TextField>

            {formData.type === 'tencent-cloud' && (
              <>
                <TextField
                  value={(formData as TencentCloudOcrConfig).secretId}
                  onChange={(value) =>
                    setFormData({
                      ...(formData as TencentCloudOcrConfig),
                      secretId: value,
                    })
                  }
                  onBlur={() => markTouched('secretId')}
                  isInvalid={Boolean(visibleErrors.secretId)}
                  className="w-full gap-1.5"
                >
                  <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                    腾讯云 SecretId <span className="text-rose-500">*</span>
                  </Label>
                  <Input
                    aria-label="SecretId"
                    placeholder="AKID••••••••••••••••"
                    className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
                  />
                  {visibleErrors.secretId ? (
                    <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                      {visibleErrors.secretId}
                    </FieldError>
                  ) : null}
                </TextField>

                <TextField
                  type={showSecretKey ? 'text' : 'password'}
                  value={(formData as TencentCloudOcrConfig).secretKey}
                  onChange={(value) =>
                    setFormData({
                      ...(formData as TencentCloudOcrConfig),
                      secretKey: value,
                    })
                  }
                  onBlur={() => markTouched('secretKey')}
                  isInvalid={Boolean(visibleErrors.secretKey)}
                  className="w-full gap-1.5"
                >
                  <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                    腾讯云 SecretKey <span className="text-rose-500">*</span>
                  </Label>
                  <div className="relative" data-secret-field="">
                    <Input
                      aria-label="SecretKey"
                      placeholder="••••••••••••••••"
                      className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 pr-10 font-mono text-sm text-ink outline-none focus:border-accent"
                    />
                    <Button
                      type="button"
                      isIconOnly
                      size="sm"
                      variant="ghost"
                      onPress={() => setShowSecretKey(!showSecretKey)}
                      data-secret-toggle=""
                      className="min-w-0 text-ink-muted hover:text-ink"
                      aria-label={showSecretKey ? '隐藏密钥' : '显示密钥'}
                    >
                      {showSecretKey ? <EyeOff size={14} /> : <Eye size={14} />}
                    </Button>
                  </div>
                  {visibleErrors.secretKey ? (
                    <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                      {visibleErrors.secretKey}
                    </FieldError>
                  ) : null}
                </TextField>

                <div className="grid grid-cols-2 gap-3">
                  <CompactSelect
                    label="所属地域 (Region)"
                    aria-label="所属地域 (Region)"
                    selectedKey={(formData as TencentCloudOcrConfig).region}
                    onSelectionChange={(key) =>
                      setFormData({
                        ...(formData as TencentCloudOcrConfig),
                        region: key,
                      })
                    }
                    items={[
                      { id: 'ap-guangzhou', label: '华南地区 (广州 ap-guangzhou)' },
                      { id: 'ap-shanghai', label: '华东地区 (上海 ap-shanghai)' },
                      { id: 'ap-beijing', label: '华北地区 (北京 ap-beijing)' },
                    ]}
                  />

                  <TextField
                    type="number"
                    value={String((formData as TencentCloudOcrConfig).timeoutMs)}
                    onChange={(value) => {
                      const parsed = parseInt(value, 10);
                      setFormData({
                        ...(formData as TencentCloudOcrConfig),
                        timeoutMs: isNaN(parsed) ? 0 : parsed,
                      });
                    }}
                    onBlur={() => markTouched('timeoutMs')}
                    isInvalid={Boolean(visibleErrors.timeoutMs)}
                    className="w-full gap-1.5"
                  >
                    <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                      请求超时 (1000ms ~ 30000ms)
                    </Label>
                    <Input
                      aria-label="请求超时 (1000ms ~ 30000ms)"
                      className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
                    />
                    {visibleErrors.timeoutMs ? (
                      <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                        {visibleErrors.timeoutMs}
                      </FieldError>
                    ) : null}
                  </TextField>
                </div>
              </>
            )}

            {formData.type === 'baidu-ocr' && (
              <>
                <p className="text-[11px] leading-relaxed text-ink-muted">
                  使用百度智能云官方 OCR。识别时会把当前选区图片发送到百度，换取 access_token
                  后再调用 general_basic 或 accurate_basic。
                </p>
                <TextField
                  value={(formData as BaiduOcrConfig).apiKey}
                  onChange={(value) =>
                    setFormData({
                      ...(formData as BaiduOcrConfig),
                      apiKey: value,
                    })
                  }
                  onBlur={() => markTouched('apiKey')}
                  isInvalid={Boolean(visibleErrors.apiKey)}
                  className="w-full gap-1.5"
                >
                  <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                    API Key <span className="text-rose-500">*</span>
                  </Label>
                  <Input
                    aria-label="API Key"
                    placeholder="应用 API Key"
                    className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
                  />
                  {visibleErrors.apiKey ? (
                    <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                      {visibleErrors.apiKey}
                    </FieldError>
                  ) : null}
                </TextField>

                <TextField
                  type={showSecretKey ? 'text' : 'password'}
                  value={(formData as BaiduOcrConfig).secretKey}
                  onChange={(value) =>
                    setFormData({
                      ...(formData as BaiduOcrConfig),
                      secretKey: value,
                    })
                  }
                  onBlur={() => markTouched('secretKey')}
                  isInvalid={Boolean(visibleErrors.secretKey)}
                  className="w-full gap-1.5"
                >
                  <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                    Secret Key <span className="text-rose-500">*</span>
                  </Label>
                  <div className="relative" data-secret-field="">
                    <Input
                      aria-label="Secret Key"
                      placeholder="••••••••••••••••"
                      className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 pr-10 font-mono text-sm text-ink outline-none focus:border-accent"
                    />
                    <Button
                      type="button"
                      isIconOnly
                      size="sm"
                      variant="ghost"
                      onPress={() => setShowSecretKey(!showSecretKey)}
                      data-secret-toggle=""
                      className="min-w-0 text-ink-muted hover:text-ink"
                      aria-label={showSecretKey ? '隐藏密钥' : '显示密钥'}
                    >
                      {showSecretKey ? <EyeOff size={14} /> : <Eye size={14} />}
                    </Button>
                  </div>
                  {visibleErrors.secretKey ? (
                    <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                      {visibleErrors.secretKey}
                    </FieldError>
                  ) : null}
                </TextField>

                <div className="grid grid-cols-2 gap-3">
                  <CompactSelect
                    label="识别接口"
                    aria-label="识别接口"
                    selectedKey={(formData as BaiduOcrConfig).apiType}
                    onSelectionChange={(key) =>
                      setFormData({
                        ...(formData as BaiduOcrConfig),
                        apiType: key === 'general-basic' ? 'general-basic' : 'accurate-basic',
                      })
                    }
                    items={[
                      { id: 'accurate-basic', label: '通用文字识别（高精度版）' },
                      { id: 'general-basic', label: '通用文字识别（标准版）' },
                    ]}
                  />

                  <TextField
                    type="number"
                    value={String((formData as BaiduOcrConfig).timeoutMs)}
                    onChange={(value) => {
                      const parsed = parseInt(value, 10);
                      setFormData({
                        ...(formData as BaiduOcrConfig),
                        timeoutMs: isNaN(parsed) ? 0 : parsed,
                      });
                    }}
                    onBlur={() => markTouched('timeoutMs')}
                    isInvalid={Boolean(visibleErrors.timeoutMs)}
                    className="w-full gap-1.5"
                  >
                    <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                      请求超时 (1000ms ~ 30000ms)
                    </Label>
                    <Input
                      aria-label="请求超时 (1000ms ~ 30000ms)"
                      className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
                    />
                    {visibleErrors.timeoutMs ? (
                      <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                        {visibleErrors.timeoutMs}
                      </FieldError>
                    ) : null}
                  </TextField>
                </div>
              </>
            )}

            {formData.type === 'openai-vision' && (
              <>
                <TextField
                  value={(formData as OpenAiVisionOcrConfig).endpoint}
                  onChange={(value) =>
                    setFormData({
                      ...(formData as OpenAiVisionOcrConfig),
                      endpoint: value,
                    })
                  }
                  onBlur={() => markTouched('endpoint')}
                  isInvalid={Boolean(visibleErrors.endpoint)}
                  className="w-full gap-1.5"
                >
                  <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                    完整请求地址 (POST) <span className="text-rose-500">*</span>
                  </Label>
                  <Input
                    aria-label="完整请求地址"
                    placeholder="https://api.openai.com/v1/chat/completions"
                    className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
                  />
                  <p className="text-[11px] text-ink-muted">
                    兼容 Chat Completions 的完整 URL，不自动拼接子路径；远端 HTTPS，本机 loopback
                    HTTP。
                  </p>
                  {visibleErrors.endpoint ? (
                    <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                      {visibleErrors.endpoint}
                    </FieldError>
                  ) : null}
                </TextField>

                <TextField
                  type={showApiKey ? 'text' : 'password'}
                  value={(formData as OpenAiVisionOcrConfig).apiKey}
                  onChange={(value) =>
                    setFormData({
                      ...(formData as OpenAiVisionOcrConfig),
                      apiKey: value,
                    })
                  }
                  onBlur={() => markTouched('apiKey')}
                  className="w-full gap-1.5"
                >
                  <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                    API Key (可选，无认证自建服务可留空)
                  </Label>
                  <div className="relative" data-secret-field="">
                    <Input
                      aria-label="API Key"
                      placeholder="sk-•••••••••••••••• (免密自建服务可留空)"
                      className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 pr-10 font-mono text-sm text-ink outline-none focus:border-accent"
                    />
                    <Button
                      type="button"
                      isIconOnly
                      size="sm"
                      variant="ghost"
                      onPress={() => setShowApiKey(!showApiKey)}
                      data-secret-toggle=""
                      className="min-w-0 text-ink-muted hover:text-ink"
                      aria-label={showApiKey ? '隐藏密钥' : '显示密钥'}
                    >
                      {showApiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                    </Button>
                  </div>
                  <p className="text-[11px] text-ink-muted">
                    非空时默认作为 Bearer 凭据；可通过自定义请求头覆盖。
                  </p>
                </TextField>

                <TextField
                  value={(formData as OpenAiVisionOcrConfig).model}
                  onChange={(value) =>
                    setFormData({
                      ...(formData as OpenAiVisionOcrConfig),
                      model: value,
                    })
                  }
                  onBlur={() => markTouched('model')}
                  isInvalid={Boolean(visibleErrors.model)}
                  className="w-full gap-1.5"
                >
                  <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                    视觉模型 ID <span className="text-rose-500">*</span>
                  </Label>
                  <Input
                    aria-label="视觉模型 ID"
                    placeholder="例如: gpt-4o-mini, gpt-4o, qwen-vl-max"
                    className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
                  />
                  <p className="text-[11px] text-ink-muted">
                    请手动填写支持图片输入的模型名称，不能任意选用不支持视觉的大语言模型。
                  </p>
                  {visibleErrors.model ? (
                    <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                      {visibleErrors.model}
                    </FieldError>
                  ) : null}
                </TextField>

                <div className="w-full space-y-1.5">
                  <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                    识别提示词 Prompt <span className="text-rose-500">*</span>
                  </Label>
                  <TextArea
                    aria-label="识别提示词 Prompt"
                    rows={2}
                    value={(formData as OpenAiVisionOcrConfig).prompt}
                    onChange={(e) =>
                      setFormData({
                        ...(formData as OpenAiVisionOcrConfig),
                        prompt: e.target.value,
                      })
                    }
                    onBlur={() => markTouched('prompt')}
                    placeholder="识别图片中的文字并直接输出识别结果，不要附加任何解释或说明。"
                    className="w-full rounded-lg border border-hairline-strong bg-surface p-3 text-sm text-ink outline-none focus:border-accent"
                  />
                  {visibleErrors.prompt ? (
                    <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                      {visibleErrors.prompt}
                    </FieldError>
                  ) : null}
                </div>

                <details
                  className="w-full space-y-2"
                  open={visibleErrors.headersJson ? true : undefined}
                >
                  <summary className="cursor-pointer text-xs font-semibold text-ink">
                    自定义请求头（可选，展开编辑）
                  </summary>
                  <TextArea
                    aria-label="自定义请求头"
                    rows={2}
                    value={(formData as OpenAiVisionOcrConfig).headersJson}
                    onChange={(e) =>
                      setFormData({
                        ...(formData as OpenAiVisionOcrConfig),
                        headersJson: e.target.value,
                      })
                    }
                    onBlur={() => markTouched('headersJson')}
                    placeholder={'{\n  "X-Custom-Header": "value"\n}'}
                    className="w-full rounded-lg border border-hairline-strong bg-surface p-2.5 font-mono text-xs text-ink outline-none focus:border-accent"
                  />
                  <p className="text-[11px] text-ink-muted">
                    填写 JSON 键值对。认证信息请放在 API Key 或此处。
                  </p>
                  {visibleErrors.headersJson ? (
                    <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                      {visibleErrors.headersJson}
                    </FieldError>
                  ) : null}
                </details>

                <TextField
                  type="number"
                  value={String((formData as OpenAiVisionOcrConfig).timeoutMs)}
                  onChange={(value) => {
                    const parsed = parseInt(value, 10);
                    setFormData({
                      ...(formData as OpenAiVisionOcrConfig),
                      timeoutMs: isNaN(parsed) ? 0 : parsed,
                    });
                  }}
                  onBlur={() => markTouched('timeoutMs')}
                  isInvalid={Boolean(visibleErrors.timeoutMs)}
                  className="w-full gap-1.5"
                >
                  <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                    请求超时 (1000ms ~ 120000ms)
                  </Label>
                  <Input
                    aria-label="请求超时 (1000ms ~ 120000ms)"
                    className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
                  />
                  {visibleErrors.timeoutMs ? (
                    <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                      {visibleErrors.timeoutMs}
                    </FieldError>
                  ) : null}
                </TextField>

                <div className="border-t border-hairline pt-3">
                  <CompactSwitch
                    isSelected={(formData as OpenAiVisionOcrConfig).formulaSupported ?? false}
                    onChange={(isSelected) =>
                      setFormData({
                        ...(formData as OpenAiVisionOcrConfig),
                        formulaSupported: isSelected,
                        formulaPrompt:
                          isSelected && !(formData as OpenAiVisionOcrConfig).formulaPrompt
                            ? '识别图片中的数学公式并直接输出 LaTeX 代码，不要附加任何解释或说明。'
                            : (formData as OpenAiVisionOcrConfig).formulaPrompt,
                      })
                    }
                    layout="row"
                    className="w-full"
                  >
                    启用专用公式/LaTeX识别能力
                  </CompactSwitch>
                  <p className="mt-1 text-[11px] text-ink-muted">
                    开启后，当触发公式/LaTeX模式时，使用专用的公式提示词进行提取。
                  </p>
                  {(formData as OpenAiVisionOcrConfig).formulaSupported ? (
                    <div className="mt-3 w-full space-y-1.5">
                      <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                        公式专用提示词 Prompt <span className="text-rose-500">*</span>
                      </Label>
                      <TextArea
                        aria-label="公式专用提示词 Prompt"
                        rows={2}
                        value={(formData as OpenAiVisionOcrConfig).formulaPrompt ?? ''}
                        onChange={(e) =>
                          setFormData({
                            ...(formData as OpenAiVisionOcrConfig),
                            formulaPrompt: e.target.value,
                          })
                        }
                        onBlur={() => markTouched('formulaPrompt')}
                        placeholder="识别图片中的数学公式并直接输出 LaTeX 代码，不要附加任何解释或说明。"
                        className="w-full rounded-lg border border-hairline-strong bg-surface p-3 text-sm text-ink outline-none focus:border-accent"
                      />
                      {visibleErrors.formulaPrompt ? (
                        <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                          {visibleErrors.formulaPrompt}
                        </FieldError>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </>
            )}

            {formData.type === 'custom-http' && (
              <>
                <TextField
                  value={(formData as CustomHttpOcrConfig).endpoint}
                  onChange={(value) =>
                    setFormData({
                      ...(formData as CustomHttpOcrConfig),
                      endpoint: value,
                    })
                  }
                  onBlur={() => markTouched('endpoint')}
                  isInvalid={Boolean(visibleErrors.endpoint)}
                  className="w-full gap-1.5"
                >
                  <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                    完整请求地址 (POST) <span className="text-rose-500">*</span>
                  </Label>
                  <Input
                    aria-label="完整请求地址"
                    placeholder="http://localhost:8000/ocr"
                    className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
                  />
                  <p className="text-[11px] text-ink-muted">
                    填写完整 POST 地址。远端使用 HTTPS，本机服务支持 HTTP。
                  </p>
                  {visibleErrors.endpoint ? (
                    <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                      {visibleErrors.endpoint}
                    </FieldError>
                  ) : null}
                </TextField>

                <TextField
                  type={showApiKey ? 'text' : 'password'}
                  value={(formData as CustomHttpOcrConfig).apiKey}
                  onChange={(value) =>
                    setFormData({
                      ...(formData as CustomHttpOcrConfig),
                      apiKey: value,
                    })
                  }
                  onBlur={() => markTouched('apiKey')}
                  className="w-full gap-1.5"
                >
                  <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                    API Key (可选，无认证自建服务可留空)
                  </Label>
                  <div className="relative" data-secret-field="">
                    <Input
                      aria-label="API Key"
                      placeholder="可选 API Key 认证，免密自建服务可留空"
                      className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 pr-10 font-mono text-sm text-ink outline-none focus:border-accent"
                    />
                    <Button
                      type="button"
                      isIconOnly
                      size="sm"
                      variant="ghost"
                      onPress={() => setShowApiKey(!showApiKey)}
                      data-secret-toggle=""
                      className="min-w-0 text-ink-muted hover:text-ink"
                      aria-label={showApiKey ? '隐藏密钥' : '显示密钥'}
                    >
                      {showApiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                    </Button>
                  </div>
                </TextField>

                <details
                  className="w-full space-y-2"
                  open={visibleErrors.headersJson ? true : undefined}
                >
                  <summary className="cursor-pointer text-xs font-semibold text-ink">
                    自定义请求头（可选，展开编辑）
                  </summary>
                  <TextArea
                    aria-label="自定义请求头"
                    rows={2}
                    value={(formData as CustomHttpOcrConfig).headersJson}
                    onChange={(e) =>
                      setFormData({
                        ...(formData as CustomHttpOcrConfig),
                        headersJson: e.target.value,
                      })
                    }
                    onBlur={() => markTouched('headersJson')}
                    placeholder={'{\n  "X-Custom-Header": "value"\n}'}
                    className="w-full rounded-lg border border-hairline-strong bg-surface p-2.5 font-mono text-xs text-ink outline-none focus:border-accent"
                  />
                  <p className="text-[11px] text-ink-muted">
                    填写 JSON 键值对。Content-Type 等传输请求头由应用设置。
                  </p>
                  {visibleErrors.headersJson ? (
                    <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                      {visibleErrors.headersJson}
                    </FieldError>
                  ) : null}
                </details>

                <div className="grid grid-cols-2 gap-3">
                  <CompactSelect
                    label="请求体传输模式 *"
                    aria-label="请求体传输模式"
                    selectedKey={(formData as CustomHttpOcrConfig).bodyFormat}
                    onSelectionChange={handleBodyFormatChange}
                    items={[
                      { id: 'json', label: 'JSON 载荷 (application/json)' },
                      { id: 'multipart', label: 'Multipart 表单上传 (multipart/form-data)' },
                    ]}
                  />

                  {(formData as CustomHttpOcrConfig).bodyFormat === 'multipart' ? (
                    <TextField
                      value={(formData as CustomHttpOcrConfig).imageField}
                      onChange={(value) =>
                        setFormData({
                          ...(formData as CustomHttpOcrConfig),
                          imageField: value,
                        })
                      }
                      onBlur={() => markTouched('imageField')}
                      isInvalid={Boolean(visibleErrors.imageField)}
                      className="w-full gap-1.5"
                    >
                      <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                        图片表单字段名 *
                      </Label>
                      <Input
                        aria-label="图片表单字段名"
                        placeholder="例如: file 或 image"
                        className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
                      />
                      {visibleErrors.imageField ? (
                        <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                          {visibleErrors.imageField}
                        </FieldError>
                      ) : null}
                    </TextField>
                  ) : (
                    <div />
                  )}
                </div>

                <div className="w-full space-y-1.5">
                  <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                    {(formData as CustomHttpOcrConfig).bodyFormat === 'json'
                      ? '请求体 JSON 模板 *'
                      : '额外表单字段 (JSON 格式，可选)'}
                  </Label>
                  <TextArea
                    aria-label={
                      (formData as CustomHttpOcrConfig).bodyFormat === 'json'
                        ? '请求体 JSON 模板'
                        : '额外表单字段'
                    }
                    rows={3}
                    value={(formData as CustomHttpOcrConfig).bodyTemplate}
                    onChange={(e) =>
                      setFormData({
                        ...(formData as CustomHttpOcrConfig),
                        bodyTemplate: e.target.value,
                      })
                    }
                    onBlur={() => markTouched('bodyTemplate')}
                    placeholder={
                      (formData as CustomHttpOcrConfig).bodyFormat === 'json'
                        ? '{\n  "image": "{{image_base64}}"\n}'
                        : '{\n  "mode": "accurate"\n}'
                    }
                    className="w-full rounded-lg border border-hairline-strong bg-surface p-2.5 font-mono text-xs text-ink outline-none focus:border-accent"
                  />
                  <p className="text-[11px] text-ink-muted">
                    {(formData as CustomHttpOcrConfig).bodyFormat === 'json'
                      ? '支持变量: {{image_base64}}, {{image_data_url}}, {{language}}。JSON 模式必须包含至少一个图片占位符。'
                      : '附加在 Multipart 请求中的文本/数字/布尔表单字段，不能与图片字段同名。'}
                  </p>
                  {visibleErrors.bodyTemplate ? (
                    <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                      {visibleErrors.bodyTemplate}
                    </FieldError>
                  ) : null}
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <TextField
                    value={(formData as CustomHttpOcrConfig).responsePath}
                    onChange={(value) =>
                      setFormData({
                        ...(formData as CustomHttpOcrConfig),
                        responsePath: value,
                      })
                    }
                    onBlur={() => markTouched('responsePath')}
                    isInvalid={Boolean(visibleErrors.responsePath)}
                    className="w-full gap-1.5"
                  >
                    <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                      响应提取路径 (受限选择器) <span className="text-rose-500">*</span>
                    </Label>
                    <Input
                      aria-label="响应提取路径"
                      placeholder="text 或 data.text 或 words_result[*].words"
                      className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
                    />
                    <p className="text-[11px] text-ink-muted">
                      支持如 text, data.text, $.data[0].text,
                      words_result[*].words；仅提取字符串叶子或字符串数组。
                    </p>
                    {visibleErrors.responsePath ? (
                      <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                        {visibleErrors.responsePath}
                      </FieldError>
                    ) : null}
                  </TextField>

                  <TextField
                    value={(formData as CustomHttpOcrConfig).textJoiner
                      .replace(/\n/g, '\\n')
                      .replace(/\t/g, '\\t')}
                    onChange={(value) =>
                      setFormData({
                        ...(formData as CustomHttpOcrConfig),
                        textJoiner: value.replace(/\\n/g, '\n').replace(/\\t/g, '\t'),
                      })
                    }
                    className="w-full gap-1.5"
                  >
                    <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                      多段文本拼接符 (textJoiner)
                    </Label>
                    <Input
                      aria-label="多段文本拼接符"
                      placeholder="\n (默认换行)"
                      className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
                    />
                    <p className="text-[11px] text-ink-muted">
                      匹配到数组结果时拼接各个文本项的连接符，默认换行。
                    </p>
                  </TextField>
                </div>

                <TextField
                  type="number"
                  value={String((formData as CustomHttpOcrConfig).timeoutMs)}
                  onChange={(value) => {
                    const parsed = parseInt(value, 10);
                    setFormData({
                      ...(formData as CustomHttpOcrConfig),
                      timeoutMs: isNaN(parsed) ? 0 : parsed,
                    });
                  }}
                  onBlur={() => markTouched('timeoutMs')}
                  isInvalid={Boolean(visibleErrors.timeoutMs)}
                  className="w-full gap-1.5"
                >
                  <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                    请求超时 (1000ms ~ 120000ms)
                  </Label>
                  <Input
                    aria-label="请求超时 (1000ms ~ 120000ms)"
                    className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
                  />
                  {visibleErrors.timeoutMs ? (
                    <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                      {visibleErrors.timeoutMs}
                    </FieldError>
                  ) : null}
                </TextField>

                <div className="border-t border-hairline pt-3">
                  <CompactSwitch
                    isSelected={(formData as CustomHttpOcrConfig).formulaSupported ?? false}
                    onChange={(isSelected) =>
                      setFormData({
                        ...(formData as CustomHttpOcrConfig),
                        formulaSupported: isSelected,
                      })
                    }
                    layout="row"
                    className="w-full"
                  >
                    启用专用公式/LaTeX识别能力
                  </CompactSwitch>
                  <p className="mt-1 text-[11px] text-ink-muted">
                    开启后允许处理公式/LaTeX识别任务，支持针对公式定义专用模板或通过 {'{{intent}}'}{' '}
                    区分。
                  </p>
                  {(formData as CustomHttpOcrConfig).formulaSupported ? (
                    <div className="mt-3 space-y-3">
                      <div className="w-full space-y-1.5">
                        <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                          公式专用请求体模板 (可选，留空则沿用通用模板并传 {'{{intent}}'})
                        </Label>
                        <TextArea
                          aria-label="公式专用请求体模板"
                          rows={3}
                          value={(formData as CustomHttpOcrConfig).formulaBodyTemplate ?? ''}
                          onChange={(e) =>
                            setFormData({
                              ...(formData as CustomHttpOcrConfig),
                              formulaBodyTemplate: e.target.value,
                            })
                          }
                          onBlur={() => markTouched('formulaBodyTemplate')}
                          placeholder={'{\n  "image": "{{image_base64}}",\n  "type": "latex"\n}'}
                          className="w-full rounded-lg border border-hairline-strong bg-surface p-2.5 font-mono text-xs text-ink outline-none focus:border-accent"
                        />
                        {visibleErrors.formulaBodyTemplate ? (
                          <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                            {visibleErrors.formulaBodyTemplate}
                          </FieldError>
                        ) : null}
                      </div>
                      <TextField
                        value={(formData as CustomHttpOcrConfig).formulaResponsePath ?? ''}
                        onChange={(value) =>
                          setFormData({
                            ...(formData as CustomHttpOcrConfig),
                            formulaResponsePath: value,
                          })
                        }
                        onBlur={() => markTouched('formulaResponsePath')}
                        isInvalid={Boolean(visibleErrors.formulaResponsePath)}
                        className="w-full gap-1.5"
                      >
                        <Label className="p-0 text-xs leading-5 font-semibold text-ink">
                          公式专用提取路径 (可选，留空则沿用通用响应路径)
                        </Label>
                        <Input
                          aria-label="公式专用提取路径"
                          placeholder="latex 或 result.latex"
                          className="h-[38px] w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-sm text-ink outline-none focus:border-accent"
                        />
                        {visibleErrors.formulaResponsePath ? (
                          <FieldError className="text-[11px] text-rose-600 dark:text-rose-400">
                            {visibleErrors.formulaResponsePath}
                          </FieldError>
                        ) : null}
                      </TextField>
                    </div>
                  ) : null}
                </div>
              </>
            )}

            <CompactSwitch
              isSelected={formData.enabled}
              onChange={(isSelected) => setFormData({ ...formData, enabled: isSelected })}
              aria-label="启用此 OCR 服务实例"
              description="停用后该服务将从浮窗 OCR 识别选择器中隐去"
              className="w-full rounded-xl border border-hairline bg-surface-2 p-3.5"
            >
              启用此 OCR 服务实例
            </CompactSwitch>
          </>
        )}

        {/* 测试结果 */}
        {testStatus !== 'idle' && (
          <div
            className={`flex items-start gap-2 rounded-xl p-3 text-xs leading-relaxed ${
              testStatus === 'success'
                ? 'border border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-200'
                : 'border border-rose-300 bg-rose-50 text-rose-900 dark:border-rose-800/60 dark:bg-rose-950/40 dark:text-rose-200'
            }`}
          >
            {testStatus === 'success' ? (
              <Check size={14} className="mt-0.5 text-emerald-600" />
            ) : (
              <AlertCircle size={14} className="mt-0.5 text-rose-600" />
            )}
            <span>{testResultMsg}</span>
          </div>
        )}
      </AppScrollArea>

      {/* 固定页脚 */}
      <div className="flex h-12 shrink-0 items-center justify-between border-t border-hairline px-6 bg-surface-2">
        {!isLocalNative ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onPress={handleTestConnection}
            isDisabled={testStatus === 'testing'}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-hairline-strong bg-surface px-3 py-1.5 text-xs font-medium text-ink-secondary hover:bg-subtle"
          >
            <RefreshCw size={12} className={testStatus === 'testing' ? 'animate-spin' : ''} />
            <span>测试连通性</span>
          </Button>
        ) : (
          <div />
        )}
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="ocr-config-cancel-btn"
            onPress={onCancel}
            className="h-8 rounded-lg border border-hairline-strong bg-surface px-3 py-1.5 text-xs font-medium text-ink-secondary hover:bg-subtle"
          >
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="ocr-config-save-btn"
            isDisabled={!isValid}
            onPress={() => handleSaveInternal()}
            className={`h-8 rounded-lg px-3.5 py-1.5 text-xs font-semibold shadow-xs ${
              !isValid
                ? 'cursor-not-allowed bg-subtle text-white '
                : 'bg-accent text-accent-fg hover:bg-accent-hover'
            }`}
          >
            保存配置
          </Button>
        </div>
      </div>
    </div>
  );
}
