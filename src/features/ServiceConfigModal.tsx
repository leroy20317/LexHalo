import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Eye,
  EyeOff,
  Globe,
  HardDrive,
  RotateCw,
  Sparkles,
  X,
} from 'lucide-react';
import { PRIVACY_CONTRACT_TEXTS } from '../content/staticCatalog';
import type {
  BaiduConfig,
  DeepLConfig,
  OllamaConfig,
  OpenAIConfig,
  ProviderConfig,
} from '../types/ui';

interface ServiceConfigModalProps {
  isOpen: boolean;
  config: ProviderConfig | null;
  onClose: () => void;
  onSave: (updated: ProviderConfig) => void;
}

/**
 * 解析并严格校验端点 URL 的协议与 hostname (D03-F03)
 */
export function isValidEndpointUrl(urlString: string): {
  valid: boolean;
  error?: string;
  url?: URL;
} {
  const trimmed = urlString.trim();
  if (!trimmed) {
    return { valid: false, error: '端点地址不能为空' };
  }
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    return {
      valid: false,
      error: '请输入有效的服务端点 (以 http:// 或 https:// 开头并包含有效主机名)',
    };
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname || parsed.hostname.trim() === '') {
      return {
        valid: false,
        error: '请输入有效的服务端点 (以 http:// 或 https:// 开头并包含有效主机名)',
      };
    }
    return { valid: true, url: parsed };
  } catch {
    return {
      valid: false,
      error: '请输入有效的服务端点 (以 http:// 或 https:// 开头并包含有效主机名)',
    };
  }
}

/**
 * 按解析后的 hostname 严格判定是否为回环回路地址 (D03-F06)
 * 覆盖 localhost、*.localhost、IPv4 127.0.0.0/8、IPv6 ::1 等，
 * 严谨排除包含 loopback 字符串的远程域名 (如 localhost.example.com、127.0.0.1.nip.io)
 */
export function isLoopbackHostname(rawHost: string): boolean {
  if (!rawHost) return false;
  // 去除 IPv6 方括号如 "[::1]"
  const host = rawHost
    .replace(/^\[|\]$/g, '')
    .trim()
    .toLowerCase();

  // 1. 标准 localhost 或 *.localhost (RFC 6761)
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true;
  }

  // 2. IPv6 回环地址
  if (
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    host === '::ffff:127.0.0.1' ||
    host === '0000:0000:0000:0000:0000:0000:0000:0001'
  ) {
    return true;
  }

  // 3. IPv4 回环网段 (127.0.0.0/8)
  const ipv4LoopbackRegex = /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
  if (ipv4LoopbackRegex.test(host)) {
    return true;
  }

  return false;
}

export function ServiceConfigModal({ isOpen, config, onClose, onSave }: ServiceConfigModalProps) {
  if (!isOpen || !config) return null;

  return (
    <ServiceConfigFormInner
      key={config.id}
      initialConfig={config}
      onClose={onClose}
      onSave={onSave}
    />
  );
}

function ServiceConfigFormInner({
  initialConfig,
  onClose,
  onSave,
}: {
  initialConfig: ProviderConfig;
  onClose: () => void;
  onSave: (updated: ProviderConfig) => void;
}) {
  const [formData, setFormData] = useState<ProviderConfig>(initialConfig);
  const [showSecret, setShowSecret] = useState(false);
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [testResultMsg, setTestResultMsg] = useState('');
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  const [validationErrors, setValidationErrors] = useState<{ [key: string]: string }>({});

  const modalRef = useRef<HTMLDivElement>(null);
  const discardDialogRef = useRef<HTMLDivElement>(null);
  const previousActiveElementRef = useRef<HTMLElement | null>(null);
  const discardReturnFocusRef = useRef<HTMLElement | null>(null);

  // 脏表单判定：深度比较与初始值是否一致
  const isDirty = JSON.stringify(formData) !== JSON.stringify(initialConfig);

  const handleAttemptClose = useCallback(() => {
    if (isDirty) {
      setShowDiscardConfirm(true);
    } else {
      onClose();
    }
  }, [isDirty, onClose]);

  // 挂载时聚焦首个可用文本输入框；卸载时恢复原焦点。
  useEffect(() => {
    previousActiveElementRef.current = document.activeElement as HTMLElement | null;
    const focusTimer = setTimeout(() => {
      const firstInput = modalRef.current?.querySelector<HTMLInputElement>(
        'input[type="text"]:not([disabled])',
      );
      firstInput?.focus();
    }, 50);

    return () => {
      clearTimeout(focusTimer);
      previousActiveElementRef.current?.focus();
    };
  }, []);

  // 二次确认弹窗打开时聚焦管理
  useEffect(() => {
    if (showDiscardConfirm) {
      discardReturnFocusRef.current = document.activeElement as HTMLElement | null;
      const timer = setTimeout(() => {
        const keepBtn = discardDialogRef.current?.querySelector<HTMLButtonElement>('button');
        keepBtn?.focus();
      }, 30);
      return () => {
        clearTimeout(timer);
        discardReturnFocusRef.current?.focus();
      };
    }
  }, [showDiscardConfirm]);

  // 键盘焦点限制在当前弹窗内；二次确认时仅在确认弹窗按钮间循环。
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!modalRef.current) return;

      // 1. 如果二次确认弹窗处于打开状态
      if (showDiscardConfirm) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setShowDiscardConfirm(false);
          return;
        }

        if (e.key === 'Tab') {
          const dialogFocusables =
            discardDialogRef.current?.querySelectorAll<HTMLElement>('button:not([disabled])');
          if (!dialogFocusables || dialogFocusables.length === 0) return;

          const first = dialogFocusables[0];
          const last = dialogFocusables[dialogFocusables.length - 1];

          if (e.shiftKey) {
            if (
              document.activeElement === first ||
              !discardDialogRef.current?.contains(document.activeElement)
            ) {
              e.preventDefault();
              last?.focus();
            }
          } else {
            if (
              document.activeElement === last ||
              !discardDialogRef.current?.contains(document.activeElement)
            ) {
              e.preventDefault();
              first?.focus();
            }
          }
        }
        return;
      }

      // 2. 正常配置表单状态下的 Esc
      if (e.key === 'Escape') {
        e.preventDefault();
        handleAttemptClose();
        return;
      }

      // 3. 正常配置表单状态下的 Tab 循环
      if (e.key === 'Tab') {
        const focusables = modalRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length === 0) return;

        const first = focusables[0];
        const last = focusables[focusables.length - 1];

        if (e.shiftKey) {
          if (document.activeElement === first) {
            e.preventDefault();
            last?.focus();
          }
        } else {
          if (document.activeElement === last) {
            e.preventDefault();
            first?.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showDiscardConfirm, handleAttemptClose]);

  // 字段校验逻辑 (D03-F03: 解析并校验端点 URL 协议与 hostname，拦截 https:// 等无主机地址)
  const getFormErrors = useCallback((data: ProviderConfig): { [key: string]: string } => {
    const errors: { [key: string]: string } = {};
    if (!data.name.trim()) {
      errors.name = '实例名称不能为空';
    }

    if (data.type === 'openai') {
      const oai = data as OpenAIConfig;
      const urlCheck = isValidEndpointUrl(oai.baseUrl);
      if (!urlCheck.valid) {
        errors.baseUrl =
          '请输入有效的 OpenAI 服务端点 (以 http:// 或 https:// 开头并包含有效主机名)';
      }
      if (!oai.apiKey.trim()) {
        errors.apiKey = 'API Key 不能为空';
      }
      if (!oai.model.trim()) {
        errors.model = '模型名称不能为空';
      }
    } else if (data.type === 'deepl') {
      const deepl = data as DeepLConfig;
      if (!deepl.authKey.trim()) {
        errors.authKey = 'DeepL 认证密钥不能为空';
      }
    } else if (data.type === 'baidu') {
      const baidu = data as BaiduConfig;
      if (!baidu.appId.trim()) {
        errors.appId = '百度翻译 App ID 不能为空';
      }
      if (!baidu.secretKey.trim()) {
        errors.secretKey = '百度翻译密钥不能为空';
      }
      const urlCheck = isValidEndpointUrl(baidu.apiEndpoint);
      if (!urlCheck.valid) {
        errors.apiEndpoint =
          '请输入有效的百度服务 API 端点 (以 http:// 或 https:// 开头并包含有效主机名)';
      }
    } else if (data.type === 'ollama') {
      const ollama = data as OllamaConfig;
      const urlCheck = isValidEndpointUrl(ollama.endpoint);
      if (!urlCheck.valid) {
        errors.endpoint =
          '请输入有效的 Ollama 服务端点 (以 http:// 或 https:// 开头并包含有效主机名)';
      }
      if (!ollama.model.trim()) {
        errors.model = '本地模型名称不能为空';
      }
    }

    return errors;
  }, []);

  const currentFormErrors = getFormErrors(formData);
  const isFormValid = Object.keys(currentFormErrors).length === 0;

  const validateForm = (): boolean => {
    const errors = getFormErrors(formData);
    setValidationErrors(errors);
    return Object.keys(errors).length === 0;
  };

  // 连通性测试：按解析后的 hostname 区分回环地址与远程地址。
  const handleTestConnection = () => {
    setTestStatus('testing');
    setTimeout(() => {
      if (
        (formData.type === 'openai' && (formData as OpenAIConfig).apiKey.includes('invalid')) ||
        (formData.type === 'deepl' && (formData as DeepLConfig).authKey.includes('invalid')) ||
        (formData.type === 'baidu' && (formData as BaiduConfig).secretKey.includes('invalid')) ||
        (formData.type === 'ollama' && (formData as OllamaConfig).endpoint.includes('bad-host'))
      ) {
        setTestStatus('error');
        setTestResultMsg(
          formData.type === 'ollama'
            ? '连接拒绝 (ECONNREFUSED): 无法连接至指定的 Ollama 服务端口'
            : '接口鉴权失败 (HTTP 401 Unauthorized): 密钥无效或已过期',
        );
      } else {
        setTestStatus('success');
        if (formData.type === 'ollama') {
          const ep = (formData as OllamaConfig).endpoint;
          const urlCheck = isValidEndpointUrl(ep);
          const isLoopback =
            urlCheck.valid && urlCheck.url ? isLoopbackHostname(urlCheck.url.hostname) : false;
          setTestResultMsg(
            isLoopback
              ? '本地端点连接成功 · 延迟 32ms (本机回路)'
              : '远程端点连接成功 · 延迟 85ms (HTTP 200 · 远程服务器)',
          );
        } else if (formData.type === 'deepl') {
          setTestResultMsg('DeepL 官方 API 连通成功 · 延迟 185ms (HTTP 200)');
        } else if (formData.type === 'baidu') {
          setTestResultMsg('百度通用翻译 API 连通成功 · 延迟 125ms (HTTP 200)');
        } else {
          setTestResultMsg('OpenAI Chat Completions 端点连通成功 · 延迟 210ms (HTTP 200)');
        }
      }
    }, 600);
  };

  const handleConfirmDiscard = () => {
    setShowDiscardConfirm(false);
    onClose();
  };

  const handleSaveAndClose = () => {
    if (!validateForm()) return;
    onSave(formData);
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-xs select-none"
      role="dialog"
      aria-modal="true"
      aria-labelledby="modal-service-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleAttemptClose();
      }}
    >
      <div
        ref={modalRef}
        className="relative flex max-h-[92vh] w-full max-w-[580px] flex-col rounded-2xl border border-hairline-strong bg-surface shadow-2xl transition-all dark:bg-[#131d31]"
        tabIndex={-1}
      >
        {/* 标题栏 */}
        <div className="flex items-center justify-between border-b border-hairline px-6 py-4">
          <div className="flex items-center gap-2.5">
            <span className="flex size-8 items-center justify-center rounded-lg bg-accent-soft text-accent-ink dark:bg-accent-soft/80">
              {formData.type === 'openai' ? (
                <Sparkles size={18} />
              ) : formData.type === 'deepl' ? (
                <Globe size={18} />
              ) : formData.type === 'baidu' ? (
                <Globe size={18} />
              ) : (
                <HardDrive size={18} />
              )}
            </span>
            <div>
              <div className="flex items-center gap-2">
                <h3 id="modal-service-title" className="text-base font-semibold text-ink">
                  配置服务实例
                </h3>
                {isDirty && (
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-950 dark:bg-amber-950 dark:text-amber-200">
                    ● 有未保存的修改
                  </span>
                )}
              </div>
              <p className="text-xs text-ink-secondary">
                {formData.type === 'openai'
                  ? 'OpenAI / DeepSeek / 自定义 Chat Completions 服务'
                  : formData.type === 'deepl'
                    ? 'DeepL Official Translation API'
                    : formData.type === 'baidu'
                      ? '百度翻译开放平台官方通用翻译 API (R1 核心服务)'
                      : 'Ollama 本地私有/远程大模型服务 (R2 预览)'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleAttemptClose}
            className="rounded-lg p-1.5 text-ink-secondary hover:bg-subtle hover:text-ink"
            aria-label="关闭配置窗口"
          >
            <X size={18} />
          </button>
        </div>

        {/* 表单主体 */}
        <div className="space-y-4 overflow-y-auto p-6 text-sm">
          {/* 通用字段：实例名称 */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-ink">
              实例显示名称 <span className="text-red-500">*</span>
            </label>
            <input
              type="text"
              value={formData.name}
              onChange={(e) => {
                setFormData({ ...formData, name: e.target.value });
                if (validationErrors.name) {
                  setValidationErrors({ ...validationErrors, name: '' });
                }
              }}
              className={`h-9 w-full rounded-lg border px-3 text-sm text-ink outline-none focus:ring-2 ${
                validationErrors.name
                  ? 'border-red-500 focus:ring-red-400'
                  : 'border-hairline-strong focus:border-accent focus:ring-accent/20 '
              }`}
              placeholder="例如：OpenAI 官方 (GPT-4o)"
            />
            {validationErrors.name && (
              <p className="text-xs text-red-600 dark:text-red-400">{validationErrors.name}</p>
            )}
          </div>

          {/* OpenAI 专属配置 */}
          {formData.type === 'openai' && (
            <>
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-ink">
                  API 端点 (Base URL) <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={(formData as OpenAIConfig).baseUrl}
                  onChange={(e) => {
                    setFormData({
                      ...(formData as OpenAIConfig),
                      baseUrl: e.target.value,
                    });
                    if (validationErrors.baseUrl) {
                      setValidationErrors({ ...validationErrors, baseUrl: '' });
                    }
                  }}
                  className={`h-9 w-full rounded-lg border px-3 font-mono text-xs text-ink outline-none focus:ring-2 ${
                    validationErrors.baseUrl || currentFormErrors.baseUrl
                      ? 'border-red-500 focus:ring-red-400'
                      : 'border-hairline-strong focus:border-accent focus:ring-accent/20 '
                  }`}
                  placeholder="https://api.openai.com/v1"
                />
                {(validationErrors.baseUrl || currentFormErrors.baseUrl) && (
                  <p className="text-xs text-red-600 dark:text-red-400">
                    {validationErrors.baseUrl || currentFormErrors.baseUrl}
                  </p>
                )}
                <p className="text-[11px] text-ink-secondary">
                  {PRIVACY_CONTRACT_TEXTS.textTranslation}
                </p>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-ink">
                  API 密钥 (API Key) <span className="text-red-500">*</span>
                </label>
                <div className="relative">
                  <input
                    type={showSecret ? 'text' : 'password'}
                    value={(formData as OpenAIConfig).apiKey}
                    onChange={(e) => {
                      setFormData({
                        ...(formData as OpenAIConfig),
                        apiKey: e.target.value,
                      });
                      if (validationErrors.apiKey) {
                        setValidationErrors({ ...validationErrors, apiKey: '' });
                      }
                    }}
                    className={`h-9 w-full rounded-lg border px-3 font-mono text-xs text-ink outline-none focus:ring-2 ${
                      validationErrors.apiKey
                        ? 'border-red-500 focus:ring-red-400'
                        : 'border-hairline-strong focus:border-accent focus:ring-accent/20 '
                    }`}
                    placeholder="sk-••••••••••••••••"
                  />
                  <button
                    type="button"
                    onClick={() => setShowSecret(!showSecret)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink"
                    aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                  >
                    {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
                {validationErrors.apiKey && (
                  <p className="text-xs text-red-600 dark:text-red-400">
                    {validationErrors.apiKey}
                  </p>
                )}
                <p className="text-[11px] text-ink-secondary">
                  当前处于静态审查模式，密钥不会离开前端或被持久化上传。
                </p>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-ink">
                    模型名称 (Model) <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={(formData as OpenAIConfig).model}
                    onChange={(e) =>
                      setFormData({
                        ...(formData as OpenAIConfig),
                        model: e.target.value,
                      })
                    }
                    className="h-9 w-full rounded-lg border border-hairline-strong bg-surface px-3 text-xs text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
                    placeholder="gpt-4o-mini"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-ink">
                    采样温度 (Temperature: {(formData as OpenAIConfig).temperature ?? 0.3})
                  </label>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.1"
                    value={(formData as OpenAIConfig).temperature ?? 0.3}
                    onChange={(e) =>
                      setFormData({
                        ...(formData as OpenAIConfig),
                        temperature: parseFloat(e.target.value),
                      })
                    }
                    className="h-9 w-full accent-accent"
                  />
                </div>
              </div>
            </>
          )}

          {/* DeepL 专属配置 */}
          {formData.type === 'deepl' && (
            <>
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-ink">
                  DeepL 认证密钥 (Auth Key) <span className="text-red-500">*</span>
                </label>
                <div className="relative">
                  <input
                    type={showSecret ? 'text' : 'password'}
                    value={(formData as DeepLConfig).authKey}
                    onChange={(e) => {
                      setFormData({
                        ...(formData as DeepLConfig),
                        authKey: e.target.value,
                      });
                      if (validationErrors.authKey) {
                        setValidationErrors({ ...validationErrors, authKey: '' });
                      }
                    }}
                    className={`h-9 w-full rounded-lg border px-3 font-mono text-xs text-ink outline-none focus:ring-2 ${
                      validationErrors.authKey
                        ? 'border-red-500 focus:ring-red-400'
                        : 'border-hairline-strong focus:border-accent focus:ring-accent/20 '
                    }`}
                    placeholder="••••••••-••••-••••-••••-••••••••••••:fx"
                  />
                  <button
                    type="button"
                    onClick={() => setShowSecret(!showSecret)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink"
                    aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                  >
                    {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
                {validationErrors.authKey && (
                  <p className="text-xs text-red-600 dark:text-red-400">
                    {validationErrors.authKey}
                  </p>
                )}
                <p className="text-[11px] text-ink-secondary">
                  {PRIVACY_CONTRACT_TEXTS.textTranslation}
                </p>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-ink">API 类型</label>
                <div className="flex gap-4">
                  <label className="flex items-center gap-1.5 text-xs text-ink-secondary">
                    <input
                      type="radio"
                      name="apiType"
                      checked={(formData as DeepLConfig).apiType === 'free'}
                      onChange={() =>
                        setFormData({
                          ...(formData as DeepLConfig),
                          apiType: 'free',
                        })
                      }
                      className="accent-accent"
                    />
                    <span>DeepL API Free (免费版 :fx)</span>
                  </label>
                  <label className="flex items-center gap-1.5 text-xs text-ink-secondary">
                    <input
                      type="radio"
                      name="apiType"
                      checked={(formData as DeepLConfig).apiType === 'pro'}
                      onChange={() =>
                        setFormData({
                          ...(formData as DeepLConfig),
                          apiType: 'pro',
                        })
                      }
                      className="accent-accent"
                    />
                    <span>DeepL API Pro (专业订阅)</span>
                  </label>
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-ink">语气风格 (Formality)</label>
                <select
                  value={(formData as DeepLConfig).formality}
                  onChange={(e) =>
                    setFormData({
                      ...(formData as DeepLConfig),
                      formality: e.target.value as 'default' | 'more' | 'less',
                    })
                  }
                  className="h-9 w-full rounded-lg border border-hairline-strong bg-surface px-3 text-xs text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
                >
                  <option value="default">默认风格 (Default)</option>
                  <option value="more">更正式 (More Formal)</option>
                  <option value="less">更随意 (Less Formal)</option>
                </select>
              </div>
            </>
          )}

          {/* 百度翻译专属配置 (D03-F15: R1 必需的百度通用翻译官方 API) */}
          {formData.type === 'baidu' && (
            <>
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-ink">
                  百度翻译开放平台 App ID <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  aria-label="AppID"
                  value={(formData as BaiduConfig).appId}
                  onChange={(e) => {
                    setFormData({
                      ...(formData as BaiduConfig),
                      appId: e.target.value,
                    });
                    if (validationErrors.appId) {
                      setValidationErrors({ ...validationErrors, appId: '' });
                    }
                  }}
                  className={`h-9 w-full rounded-lg border px-3 font-mono text-xs text-ink outline-none focus:ring-2 ${
                    validationErrors.appId
                      ? 'border-red-500 focus:ring-red-400'
                      : 'border-hairline-strong focus:border-accent focus:ring-accent/20 '
                  }`}
                  placeholder="例如：20241016000123456"
                />
                {validationErrors.appId && (
                  <p className="text-xs text-red-600 dark:text-red-400">{validationErrors.appId}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-ink">
                  百度翻译密钥 (Secret Key) <span className="text-red-500">*</span>
                </label>
                <div className="relative">
                  <input
                    type={showSecret ? 'text' : 'password'}
                    aria-label="SecretKey"
                    value={(formData as BaiduConfig).secretKey}
                    onChange={(e) => {
                      setFormData({
                        ...(formData as BaiduConfig),
                        secretKey: e.target.value,
                      });
                      if (validationErrors.secretKey) {
                        setValidationErrors({ ...validationErrors, secretKey: '' });
                      }
                    }}
                    className={`h-9 w-full rounded-lg border px-3 font-mono text-xs text-ink outline-none focus:ring-2 ${
                      validationErrors.secretKey
                        ? 'border-red-500 focus:ring-red-400'
                        : 'border-hairline-strong focus:border-accent focus:ring-accent/20 '
                    }`}
                    placeholder="••••••••••••••••"
                  />
                  <button
                    type="button"
                    onClick={() => setShowSecret(!showSecret)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink"
                    aria-label={showSecret ? '隐藏密钥' : '显示密钥'}
                  >
                    {showSecret ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
                {validationErrors.secretKey && (
                  <p className="text-xs text-red-600 dark:text-red-400">
                    {validationErrors.secretKey}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-ink">官方 API 端点 (Endpoint)</label>
                <input
                  type="text"
                  value={(formData as BaiduConfig).apiEndpoint}
                  onChange={(e) => {
                    setFormData({
                      ...(formData as BaiduConfig),
                      apiEndpoint: e.target.value,
                    });
                    if (validationErrors.apiEndpoint) {
                      setValidationErrors({ ...validationErrors, apiEndpoint: '' });
                    }
                  }}
                  className="h-9 w-full rounded-lg border border-hairline-strong bg-surface px-3 font-mono text-xs text-ink outline-none focus:border-accent"
                  placeholder="https://fanyi-api.baidu.com/api/trans/vip/translate"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-ink">领域类型 (Domain)</label>
                <select
                  value={(formData as BaiduConfig).domain}
                  onChange={(e) =>
                    setFormData({
                      ...(formData as BaiduConfig),
                      domain: e.target.value as 'common' | 'it' | 'finance' | 'bio',
                    })
                  }
                  className="h-9 w-full rounded-lg border border-hairline-strong bg-surface px-3 text-xs text-ink outline-none focus:border-accent"
                >
                  <option value="common">通用领域翻译 (推荐)</option>
                  <option value="it">信息技术 (IT 互联网专业)</option>
                  <option value="finance">金融财经</option>
                  <option value="bio">生物医药</option>
                </select>
                <p className="text-[11px] text-ink-muted">
                  仅向百度翻译开放平台发送待译文本，不上传图像或系统信息。
                </p>
              </div>
            </>
          )}

          {/* Ollama 配置与端点范围。 */}
          {formData.type === 'ollama' && (
            <>
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-ink">
                  Ollama 服务端点 (Endpoint) <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={(formData as OllamaConfig).endpoint}
                  onChange={(e) => {
                    setFormData({
                      ...(formData as OllamaConfig),
                      endpoint: e.target.value,
                    });
                    if (validationErrors.endpoint) {
                      setValidationErrors({ ...validationErrors, endpoint: '' });
                    }
                  }}
                  className={`h-9 w-full rounded-lg border px-3 font-mono text-xs text-ink outline-none focus:ring-2 ${
                    validationErrors.endpoint || currentFormErrors.endpoint
                      ? 'border-red-500 focus:ring-red-400'
                      : 'border-hairline-strong focus:border-accent focus:ring-accent/20 '
                  }`}
                  placeholder="http://localhost:11434"
                />
                {(validationErrors.endpoint || currentFormErrors.endpoint) && (
                  <p className="text-xs text-red-600 dark:text-red-400">
                    {validationErrors.endpoint || currentFormErrors.endpoint}
                  </p>
                )}
                <p className="text-[11px] text-ink-secondary">
                  {PRIVACY_CONTRACT_TEXTS.ollamaEndpoint}
                </p>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-ink">
                    本地模型名称 (Model) <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={(formData as OllamaConfig).model}
                    onChange={(e) =>
                      setFormData({
                        ...(formData as OllamaConfig),
                        model: e.target.value,
                      })
                    }
                    className="h-9 w-full rounded-lg border border-hairline-strong bg-surface px-3 text-xs text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
                    placeholder="qwen2.5:7b"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-ink">
                    上下文窗口 (Context Window)
                  </label>
                  <input
                    type="number"
                    value={(formData as OllamaConfig).contextWindow}
                    onChange={(e) =>
                      setFormData({
                        ...(formData as OllamaConfig),
                        contextWindow: parseInt(e.target.value) || 4096,
                      })
                    }
                    className="h-9 w-full rounded-lg border border-hairline-strong bg-surface px-3 text-xs text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
                    placeholder="4096"
                  />
                </div>
              </div>
            </>
          )}

          {/* 可用性测试诊断区 (D03-F03: 补测试失败及恢复场景) */}
          <div className="rounded-xl border border-hairline-strong bg-surface-2 p-3.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-ink">服务可用性诊断</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleTestConnection}
                  disabled={testStatus === 'testing'}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-hairline-strong bg-surface px-2.5 py-1 text-xs font-semibold text-ink hover:bg-subtle disabled:opacity-60"
                >
                  <RotateCw
                    size={13}
                    className={testStatus === 'testing' ? 'animate-spin text-accent' : ''}
                  />
                  {testStatus === 'testing' ? '测试中…' : '测试连通性'}
                </button>
              </div>
            </div>

            {testStatus === 'success' && (
              <div className="mt-2.5 flex items-center gap-2 rounded-lg bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
                <Check size={14} className="shrink-0 text-emerald-600" />
                <span>{testResultMsg}</span>
              </div>
            )}

            {testStatus === 'error' && (
              <div className="mt-2.5 flex items-start gap-2 rounded-lg bg-red-50 px-3 py-1.5 text-xs font-medium text-red-800 dark:bg-red-950/60 dark:text-red-300">
                <AlertCircle size={14} className="mt-0.5 shrink-0 text-red-600" />
                <div>
                  <span className="font-bold">连接测试失败</span>
                  <p className="mt-0.5">{testResultMsg}</p>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* 底部操作栏 */}
        <div className="flex items-center justify-between border-t border-hairline bg-surface-2 px-6 py-3.5">
          <div className="text-xs font-medium text-ink-secondary">
            {isDirty ? (
              <span className="text-amber-800 font-semibold dark:text-amber-300">
                未保存的更改在离开时将丢失
              </span>
            ) : (
              <span className="text-ink-muted">配置已是最新状态</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleAttemptClose}
              className="rounded-lg border border-hairline-strong bg-surface px-3.5 py-1.5 text-xs font-semibold text-ink hover:bg-subtle"
            >
              取消
            </button>
            <button
              type="button"
              onClick={handleSaveAndClose}
              disabled={!isFormValid}
              className={`rounded-lg px-4 py-1.5 text-xs font-semibold shadow-xs transition-colors ${
                isFormValid
                  ? 'bg-accent text-accent-fg hover:bg-accent-hover'
                  : 'cursor-not-allowed bg-subtle text-ink-muted '
              }`}
            >
              保存修改
            </button>
          </div>
        </div>

        {/* 脏表单防丢失确认弹窗 (D03-F03: 循环聚焦严格限定在弹窗内部，共用有效性判断) */}
        {showDiscardConfirm && (
          <div
            className="absolute inset-0 z-20 flex items-center justify-center rounded-2xl bg-slate-950/75 p-6 backdrop-blur-xs select-none"
            role="alertdialog"
            aria-labelledby="discard-dialog-title"
          >
            <div
              ref={discardDialogRef}
              className="w-full max-w-sm rounded-xl border border-hairline-strong bg-surface p-5 shadow-2xl"
            >
              <div className="flex items-start gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-300">
                  <AlertTriangle size={18} />
                </span>
                <div>
                  <h4 id="discard-dialog-title" className="text-sm font-semibold text-ink">
                    存在未保存的修改
                  </h4>
                  <p className="mt-1 text-xs leading-5 text-ink-secondary">
                    您对【{formData.name}
                    】的配置进行了修改，尚未保存。如果直接离开，所有修改将会丢失。
                  </p>
                </div>
              </div>
              <div className="mt-5 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowDiscardConfirm(false)}
                  className="rounded-lg border border-hairline-strong bg-surface px-3 py-1.5 text-xs font-semibold text-ink hover:bg-subtle"
                >
                  继续编辑
                </button>
                <button
                  type="button"
                  onClick={handleConfirmDiscard}
                  className="rounded-lg bg-red-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-600"
                >
                  放弃修改
                </button>
                <button
                  type="button"
                  onClick={handleSaveAndClose}
                  disabled={!isFormValid}
                  className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                    isFormValid
                      ? 'bg-accent text-accent-fg hover:bg-accent-hover'
                      : 'cursor-not-allowed bg-subtle text-ink-muted '
                  }`}
                >
                  保存并关闭
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
