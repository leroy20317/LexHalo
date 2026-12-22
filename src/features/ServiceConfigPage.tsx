import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import {
  DEFAULT_TRANSLATION_PROMPTS,
  SERVICE_PRESETS,
  type ServicePreset,
} from '../content/staticCatalog';
import { isChatConfig, supportsGenericPrompt, supportsModelDiscovery } from '../content/catalog';
import { draftFromPreset } from '../content/drafts';
import { loadDesktopSettings } from '../desktop/desktopSettings';
import { ServiceConfigUx } from './services/ServiceConfigUx';
import type {
  BaiduConfig,
  DeepLConfig,
  DeepLXConfig,
  ModelFetchStatus,
  OllamaConfig,
  OpenAIConfig,
  PromptTemplateKey,
  ProviderConfig,
} from '../types/ui';

export function isValidEndpointUrl(urlString?: string | null): {
  valid: boolean;
  error?: string;
  url?: URL;
} {
  const trimmed = urlString?.trim() ?? '';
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

export function isLoopbackHostname(rawHost: string): boolean {
  if (!rawHost) return false;
  const host = rawHost
    .replace(/^\[|\]$/g, '')
    .trim()
    .toLowerCase();

  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true;
  }
  if (
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    host === '::ffff:127.0.0.1' ||
    host === '0000:0000:0000:0000:0000:0000:0000:0001'
  ) {
    return true;
  }
  const ipv4LoopbackRegex = /^127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
  if (ipv4LoopbackRegex.test(host)) {
    return true;
  }
  return false;
}

export function isValidDeepLXEndpointUrl(urlString?: string | null): {
  valid: boolean;
  error?: string;
  url?: URL;
} {
  const result = isValidEndpointUrl(urlString);
  if (!result.valid || !result.url) return result;
  if (result.url.username || result.url.password) {
    return { valid: false, error: 'DeepLX 服务端点不得包含用户名或密码' };
  }
  if (
    result.url.protocol === 'http:' &&
    !/^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/i.test(result.url.hostname)
  ) {
    return { valid: false, error: '远程 DeepLX 服务端点必须使用 HTTPS' };
  }
  return result;
}

export interface ServiceConfigPageProps {
  config: ProviderConfig | null;
  isAdding?: boolean;
  onBack: () => void;
  onCancel: () => void;
  onSave: (
    saved: ProviderConfig,
    draftRevision?: number | string,
  ) => void | boolean | Promise<boolean>;
  onDirtyChange?: (isDirty: boolean) => void;
  onDraftRevisionChange?: (revision: number | string) => void;
  onValidityChange?: (isValid: boolean) => void;
  registerSaveHandler?: (handler: () => boolean | Promise<boolean>) => void;
  portalContainer?: HTMLElement | null;
  overlayDismissRef?: MutableRefObject<(() => void) | null>;
  nativeShell?: boolean;
  isPreferred?: boolean;
  onPinAsDefault?: () => void;
  sceneMembership?: { input: boolean; selection: boolean; screenshot: boolean };
  onSceneMembershipChange?: (
    scene: 'input' | 'selection' | 'screenshot',
    included: boolean,
  ) => void;
}

const DEFAULT_NEW_OPENAI: OpenAIConfig = {
  id: 'prov-openai-new',
  type: 'openai',
  presetId: 'openai',
  name: 'OpenAI',
  enabled: true,
  status: 'ready',
  apiKey: '',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  maxTokens: 2048,
  isStreaming: true,
  timeoutMs: 15000,
  promptTemplate: 'standard',
  systemPrompt: DEFAULT_TRANSLATION_PROMPTS.standard.system,
  userPrompt: DEFAULT_TRANSLATION_PROMPTS.standard.user,
};

export function ServiceConfigPage({
  config,
  isAdding = false,
  onBack,
  onCancel,
  onSave,
  onDirtyChange,
  onDraftRevisionChange,
  onValidityChange,
  registerSaveHandler,
  portalContainer,
  overlayDismissRef,
  isPreferred,
  onPinAsDefault,
  sceneMembership,
  onSceneMembershipChange,
}: ServiceConfigPageProps) {
  const [initialConfig] = useState<ProviderConfig>(() => {
    if (config) {
      if (isChatConfig(config)) {
        const generic = supportsGenericPrompt(config.type);
        return {
          ...config,
          systemPrompt: generic
            ? (config.systemPrompt ?? DEFAULT_TRANSLATION_PROMPTS.standard.system)
            : (config.systemPrompt ?? ''),
          userPrompt: generic
            ? (config.userPrompt ?? DEFAULT_TRANSLATION_PROMPTS.standard.user)
            : (config.userPrompt ?? ''),
          promptTemplate: generic ? (config.promptTemplate ?? 'standard') : config.promptTemplate,
          isStreaming: config.isStreaming ?? true,
          timeoutMs: config.timeoutMs ?? 15000,
          requestMode: config.requestMode ?? 'auto',
        };
      }
      return { ...config };
    }
    return { ...DEFAULT_NEW_OPENAI, id: `prov-custom-${Date.now()}` };
  });

  const [formData, setFormData] = useState<ProviderConfig>(initialConfig);
  const draftRevision = JSON.stringify(formData);
  const [showSecret, setShowSecret] = useState(false);
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [testResultMsg, setTestResultMsg] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showPromptPreview, setShowPromptPreview] = useState(false);
  const [isResetPromptConfirmOpen, setIsResetPromptConfirmOpen] = useState(false);
  const [mockFetchStatus, setMockFetchStatus] = useState<ModelFetchStatus>('idle');
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);
  const [pendingPreset, setPendingPreset] = useState<ServicePreset | null>(null);
  const [userEditedAfterPreset, setUserEditedAfterPreset] = useState(false);
  const [temperatureFollowDefault, setTemperatureFollowDefault] = useState(() => {
    if (!isChatConfig(initialConfig)) return true;
    return (initialConfig as OpenAIConfig).temperature === undefined;
  });
  const [topPFollowDefault, setTopPFollowDefault] = useState(() => {
    if (!isChatConfig(initialConfig)) return true;
    return (initialConfig as OpenAIConfig).topP === undefined;
  });
  const userEditedAfterPresetRef = useRef(false);
  const fetchGenerationRef = useRef(0);

  const bumpFetchGeneration = useCallback((resetUi = true) => {
    fetchGenerationRef.current += 1;
    if (resetUi) {
      setMockFetchStatus('idle');
      setDiscoveredModels([]);
    }
  }, []);

  const setFormDataAndMark = useCallback(
    (next: ProviderConfig) => {
      userEditedAfterPresetRef.current = true;
      setUserEditedAfterPreset(true);
      // A model discovery response belongs to the exact draft that started it.
      // Editing the draft while it is in flight invalidates that response.
      if (mockFetchStatus === 'loading') bumpFetchGeneration();
      setFormData(next);
    },
    [bumpFetchGeneration, mockFetchStatus],
  );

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

  // 提示词变量提取与校验 (Section 2.6)
  const promptErrors = useMemo(() => {
    const errs: string[] = [];
    if (!isChatConfig(formData)) return errs;

    const openAi = formData as OpenAIConfig;
    const sysPrompt = openAi.systemPrompt || '';
    const usrPrompt = openAi.userPrompt || '';

    // 检查未知变量 {{...}}
    const combined = `${sysPrompt} ${usrPrompt}`;
    const variableRegex = /\{\{([^}]+)\}\}/g;
    let match;
    const validVars = new Set(['text', 'from', 'to']);
    while ((match = variableRegex.exec(combined)) !== null) {
      const matchGroup = match[1];
      if (matchGroup) {
        const varName = matchGroup.trim();
        if (!validVars.has(varName)) {
          errs.push(`未知变量 {{${varName}}}，仅支持 {{text}}、{{from}}、{{to}}`);
        }
      }
    }

    // 检查 User Prompt 必须包含 {{text}}
    if (!usrPrompt.includes('{{text}}')) {
      errs.push('User Prompt 必须包含待翻译文本变量 {{text}}');
    }

    // 检查 System 或 User 必须包含 {{to}}
    if (!sysPrompt.includes('{{to}}') && !usrPrompt.includes('{{to}}')) {
      errs.push('System Prompt 或 User Prompt 必须包含目标语言变量 {{to}}');
    }

    return errs;
  }, [formData]);

  // 表单全量校验
  const validationErrors = useMemo(() => {
    const errors: Record<string, string> = {};
    if (!formData.name?.trim()) {
      errors.name = '服务名称不能为空';
    }

    if (isChatConfig(formData)) {
      const openAi = formData;
      if (!openAi.model?.trim()) {
        errors.model = '模型 ID 不能为空';
      }
      if (!openAi.apiKey?.trim()) {
        errors.apiKey = 'API Key 不能为空';
      }
      const urlCheck = isValidEndpointUrl(openAi.baseUrl);
      if (!urlCheck.valid) {
        errors.baseUrl =
          urlCheck.error || '请输入有效的服务端点 (以 http:// 或 https:// 开头并包含有效主机名)';
      }
      if (supportsGenericPrompt(openAi.type) && promptErrors.length > 0 && promptErrors[0]) {
        errors.prompts = promptErrors[0];
      }
      if (openAi.timeoutMs && (openAi.timeoutMs < 1000 || openAi.timeoutMs > 60000)) {
        errors.timeoutMs = '请求超时范围需在 1000ms ~ 60000ms 之间';
      }
      if (openAi.temperature !== undefined && (openAi.temperature < 0 || openAi.temperature > 2)) {
        errors.temperature = '采样温度需在 0.0 ~ 2.0 之间';
      }
    } else if (formData.type === 'deepl') {
      const deepl = formData as DeepLConfig;
      if (!deepl.authKey?.trim()) {
        errors.authKey = 'DeepL 凭据 Auth Key 不能为空';
      }
    } else if (formData.type === 'deeplx') {
      const deeplx = formData as DeepLXConfig;
      const urlCheck = isValidDeepLXEndpointUrl(deeplx.endpoint);
      if (!urlCheck.valid) {
        errors.endpoint = urlCheck.error || '请输入有效的 DeepLX 服务端点';
      }
    } else if (formData.type === 'baidu') {
      const baidu = formData as BaiduConfig;
      if (!baidu.appId?.trim()) {
        errors.appId = '百度翻译 App ID 不能为空';
      }
      if (!baidu.secretKey?.trim()) {
        errors.secretKey = '百度翻译密钥不能为空';
      }
      const urlCheck = isValidEndpointUrl(baidu.apiEndpoint);
      if (!urlCheck.valid) {
        errors.apiEndpoint =
          urlCheck.error ||
          '请输入有效的百度服务 API 端点 (以 http:// 或 https:// 开头并包含有效主机名)';
      }
    } else if (formData.type === 'ollama') {
      const ollama = formData as OllamaConfig;
      const urlCheck = isValidEndpointUrl(ollama.endpoint);
      if (!urlCheck.valid) {
        errors.endpoint =
          urlCheck.error ||
          '请输入有效的 Ollama 服务端点 (以 http:// 或 https:// 开头并包含有效主机名)';
      }
      if (!ollama.model?.trim()) {
        errors.model = '本地模型名称不能为空';
      }
    }

    return errors;
  }, [formData, promptErrors]);

  const isValid = Object.keys(validationErrors).length === 0;

  useEffect(() => {
    onValidityChange?.(isValid);
  }, [isValid, onValidityChange]);

  const handleSaveInternal = useCallback((): boolean | Promise<boolean> => {
    if (!isValid) return false;
    const payload: ProviderConfig = isChatConfig(formData)
      ? (() => {
          const saved: OpenAIConfig = { ...formData };
          if (temperatureFollowDefault) {
            delete saved.temperature;
          }
          if (topPFollowDefault) {
            delete saved.topP;
          }
          return saved;
        })()
      : formData;
    const result = onSave(payload, draftRevision);
    if (result === undefined) return true;
    return result;
  }, [isValid, formData, onSave, draftRevision, temperatureFollowDefault, topPFollowDefault]);

  useEffect(() => {
    if (registerSaveHandler) {
      registerSaveHandler(handleSaveInternal);
    }
  }, [registerSaveHandler, handleSaveInternal]);

  useEffect(() => {
    if (!overlayDismissRef) return;
    overlayDismissRef.current = () => setPendingPreset(null);
    return () => {
      overlayDismissRef.current = null;
    };
  }, [overlayDismissRef]);

  // Esc 取消/离开校验，Cmd/Ctrl+S 快捷保存
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        e.stopPropagation();
        if (!pendingPreset && isValid && (isDirty || isAdding)) {
          void handleSaveInternal();
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (pendingPreset) {
          setPendingPreset(null);
          return;
        }
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onCancel, pendingPreset, isValid, isDirty, isAdding, handleSaveInternal]);

  const [trackedConfigId, setTrackedConfigId] = useState(config?.id);
  if (trackedConfigId !== config?.id) {
    setTrackedConfigId(config?.id);
    setMockFetchStatus('idle');
    setDiscoveredModels([]);
  }

  useEffect(() => {
    fetchGenerationRef.current += 1;
    return () => {
      fetchGenerationRef.current += 1;
    };
  }, [config?.id]);

  const handleTestConnection = () => {
    setTestStatus('testing');
    setTestResultMsg('');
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
        const instanceTimeout = isChatConfig(formData)
          ? (formData.timeoutMs ?? undefined)
          : undefined;
        return api.testProvider(formData, {
          proxyMode: network.proxyMode ?? 'system',
          proxyUrl: network.proxyUrl ?? '',
          timeoutMs: instanceTimeout ?? network.timeoutMs ?? 15000,
          proxyHost: network.proxyHost ?? network.proxy_host ?? '',
          proxyPort: network.proxyPort ?? network.proxy_port ?? 0,
          proxyUsername: network.proxyUsername ?? network.proxy_username ?? '',
        });
      })
      .then((result) => {
        const typed = result as {
          ok?: boolean;
          message?: string;
          latencyMs?: number;
          kind?: string;
        };
        setTestStatus(typed.ok ? 'success' : 'error');
        setTestResultMsg(typed.ok ? '' : (typed.message ?? '测试失败'));
      })
      .catch((error) => {
        setTestStatus('error');
        setTestResultMsg(error instanceof Error ? error.message : String(error));
      });
  };

  const applyPreset = useCallback(
    (preset: ServicePreset) => {
      bumpFetchGeneration();
      setFormData((current) => draftFromPreset(preset, current.id));
      userEditedAfterPresetRef.current = false;
      setUserEditedAfterPreset(false);
      setTemperatureFollowDefault(true);
      setTopPFollowDefault(true);
      setPendingPreset(null);
    },
    [bumpFetchGeneration],
  );

  // 切换模板 (Section 2.5)：首次可直接填充；编辑后再切会覆盖的预设需确认
  const handleSelectPreset = (preset: ServicePreset) => {
    if (preset.id === formData.presetId) return;
    if (userEditedAfterPresetRef.current) {
      setPendingPreset(preset);
      return;
    }
    applyPreset(preset);
  };

  // 切换提示词模版风格 (Section 2.6)
  const handleApplyPromptTemplate = (tplKey: PromptTemplateKey) => {
    if (!isChatConfig(formData) || !supportsGenericPrompt(formData.type)) return;
    const tpl = DEFAULT_TRANSLATION_PROMPTS[tplKey];
    if (tplKey === 'custom') {
      setFormDataAndMark({
        ...(formData as OpenAIConfig),
        promptTemplate: 'custom',
      });
      return;
    }
    setFormDataAndMark({
      ...(formData as OpenAIConfig),
      promptTemplate: tplKey,
      systemPrompt: tpl.system,
      userPrompt: tpl.user,
    });
  };

  // 插入变量标签至 Prompt
  const handleInsertVariable = (field: 'system' | 'user', varTag: string) => {
    if (!isChatConfig(formData) || !supportsGenericPrompt(formData.type)) return;
    const openAi = formData;
    if (field === 'system') {
      const current = openAi.systemPrompt || '';
      setFormDataAndMark({
        ...openAi,
        promptTemplate: 'custom',
        systemPrompt: `${current}${current.endsWith(' ') || !current ? '' : ' '}${varTag}`,
      });
    } else {
      const current = openAi.userPrompt || '';
      setFormDataAndMark({
        ...openAi,
        promptTemplate: 'custom',
        userPrompt: `${current}${current.endsWith(' ') || !current ? '' : ' '}${varTag}`,
      });
    }
  };

  // 恢复默认提示词 (Section 2.6)
  const handleResetPrompts = () => {
    if (!isChatConfig(formData) || !supportsGenericPrompt(formData.type)) return;
    const std = DEFAULT_TRANSLATION_PROMPTS.standard;
    setFormDataAndMark({
      ...(formData as OpenAIConfig),
      promptTemplate: 'standard',
      systemPrompt: std.system,
      userPrompt: std.user,
    });
    setIsResetPromptConfirmOpen(false);
  };

  const handleDiscoverModels = () => {
    if (!supportsModelDiscovery(formData.type)) return;
    const generation = ++fetchGenerationRef.current;
    setMockFetchStatus('loading');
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
        return api.discoverModels(formData, {
          proxyMode: network.proxyMode ?? 'system',
          proxyUrl: network.proxyUrl ?? '',
          timeoutMs:
            (isChatConfig(formData) ? formData.timeoutMs : undefined) ?? network.timeoutMs ?? 15000,
          proxyHost: network.proxyHost ?? network.proxy_host ?? '',
          proxyPort: network.proxyPort ?? network.proxy_port ?? 0,
          proxyUsername: network.proxyUsername ?? network.proxy_username ?? '',
        });
      })
      .then((result) => {
        if (generation !== fetchGenerationRef.current) return;
        if (!result.ok || result.models.length === 0) {
          setMockFetchStatus('empty');
          return;
        }
        setDiscoveredModels(result.models);
        setMockFetchStatus('success');
      })
      .catch(() => {
        if (generation !== fetchGenerationRef.current) return;
        setMockFetchStatus('timeout');
      });
  };

  // 当前 preset 对象
  const currentPreset = useMemo(() => {
    return SERVICE_PRESETS.find((p) => p.id === formData.presetId);
  }, [formData.presetId]);

  // 拼接请求地址预览 (Section 2.5)
  const fullEndpointPreview = useMemo(() => {
    if (formData.type !== 'openai') return null;
    const openAi = formData as OpenAIConfig;
    const trimmed = (openAi.baseUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) return null;
    return `${trimmed}/chat/completions`;
  }, [formData]);

  // 检查是否为自定义端点
  const isCustomEndpoint = useMemo(() => {
    if (!isChatConfig(formData)) return false;
    const openAi = formData as OpenAIConfig;
    if (openAi.presetId === 'custom') return true;
    if (currentPreset?.defaultBaseUrl && openAi.baseUrl !== currentPreset.defaultBaseUrl) {
      return true;
    }
    return false;
  }, [formData, currentPreset]);

  // 当前候选模型
  const candidateModels = useMemo(() => {
    if (!isChatConfig(formData)) return [];
    const p = SERVICE_PRESETS.find((x) => x.id === formData.presetId);
    return p?.candidateModels ?? [];
  }, [formData]);

  // Prompt 实时展开预览
  const evaluatedPrompts = useMemo(() => {
    if (!isChatConfig(formData) || !supportsGenericPrompt(formData.type)) return null;
    const openAi = formData;
    const sampleFrom = '英语';
    const sampleTo = '简体中文';
    const sampleText = 'The library opens at nine in the morning.';

    const evalSystem = (openAi.systemPrompt || '')
      .replace(/\{\{from\}\}/g, sampleFrom)
      .replace(/\{\{to\}\}/g, sampleTo)
      .replace(/\{\{text\}\}/g, sampleText);

    const evalUser = (openAi.userPrompt || '')
      .replace(/\{\{from\}\}/g, sampleFrom)
      .replace(/\{\{to\}\}/g, sampleTo)
      .replace(/\{\{text\}\}/g, sampleText);

    return { system: evalSystem, user: evalUser };
  }, [formData]);

  // Render the service catalog and editor.
  return (
    <ServiceConfigUx
      formData={formData}
      setFormDataAndMark={setFormDataAndMark}
      validationErrors={validationErrors}
      promptErrors={promptErrors}
      isAdding={isAdding}
      isValid={isValid}
      isDirty={isDirty}
      userEditedAfterPreset={userEditedAfterPreset}
      showSecret={showSecret}
      setShowSecret={setShowSecret}
      showAdvanced={showAdvanced}
      setShowAdvanced={setShowAdvanced}
      temperatureFollowDefault={temperatureFollowDefault}
      setTemperatureFollowDefault={setTemperatureFollowDefault}
      topPFollowDefault={topPFollowDefault}
      setTopPFollowDefault={setTopPFollowDefault}
      showPromptPreview={showPromptPreview}
      setShowPromptPreview={setShowPromptPreview}
      isResetPromptConfirmOpen={isResetPromptConfirmOpen}
      setIsResetPromptConfirmOpen={setIsResetPromptConfirmOpen}
      mockFetchStatus={mockFetchStatus}
      discoveredModels={discoveredModels}
      candidateModels={candidateModels}
      currentPreset={currentPreset}
      fullEndpointPreview={fullEndpointPreview}
      isCustomEndpoint={isCustomEndpoint}
      evaluatedPrompts={evaluatedPrompts}
      pendingPreset={pendingPreset}
      applyPreset={applyPreset}
      handleSelectPreset={handleSelectPreset}
      handleTestConnection={handleTestConnection}
      handleDiscoverModels={handleDiscoverModels}
      handleApplyPromptTemplate={handleApplyPromptTemplate}
      handleInsertVariable={handleInsertVariable}
      handleResetPrompts={handleResetPrompts}
      onBack={onBack}
      onCancel={onCancel}
      onSave={handleSaveInternal}
      testStatus={testStatus}
      testResultMsg={testResultMsg}
      portalContainer={portalContainer}
      setPendingPreset={setPendingPreset}
      isPreferred={isPreferred}
      onPinAsDefault={onPinAsDefault}
      sceneMembership={sceneMembership}
      onSceneMembershipChange={onSceneMembershipChange}
    />
  );
}
