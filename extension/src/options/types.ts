import type { JsonObject, SecretOperation } from '../shared/contract';

export type ProviderProtocolType =
  | 'openai'
  | 'openai-responses'
  | 'claude'
  | 'gemini'
  | 'azure-openai'
  | 'qwen-mt'
  | 'hunyuan-mt'
  | 'deepl'
  | 'deeplx'
  | 'baidu'
  | 'ollama'
  | 'azure-translator'
  | 'google-translate'
  | 'youdao'
  | 'caiyun'
  | 'niutrans'
  | 'tencent-tmt'
  | 'aliyun-mt'
  | 'volcengine-translate'
  | 'google-free'
  | 'microsoft-free'
  | 'bilibili';

export interface ProviderProtocolMeta {
  id: ProviderProtocolType;
  label: string;
  category: 'chat' | 'traditional' | 'local';
  secretFields: { field: string; label: string }[];
  defaultBaseUrl?: string;
  defaultEndpoint?: string;
  defaultApiEndpoint?: string;
  defaultRegion?: string;
  defaultApiVersion?: string;
  baseUrlPlaceholder?: string;
  modelPlaceholder?: string;
}

export const DEFAULT_DEEPLX_ENDPOINT = 'http://127.0.0.1:1188/translate';

export const KEYLESS_BUILTIN_PROTOCOLS: ProviderProtocolMeta[] = [
  {
    id: 'google-free',
    label: '谷歌翻译',
    category: 'traditional',
    secretFields: [],
  },
  {
    id: 'microsoft-free',
    label: '微软翻译',
    category: 'traditional',
    secretFields: [],
  },
  {
    id: 'bilibili',
    label: '哔哩翻译',
    category: 'traditional',
    secretFields: [],
  },
];

export const PROVIDER_PROTOCOLS: ProviderProtocolMeta[] = [
  {
    id: 'openai',
    label: 'OpenAI Chat Completions',
    category: 'chat',
    secretFields: [{ field: 'apiKey', label: 'API Key' }],
    defaultBaseUrl: 'https://api.openai.com/v1',
    modelPlaceholder: 'gpt-4o-mini',
  },
  {
    id: 'openai-responses',
    label: 'OpenAI Responses',
    category: 'chat',
    secretFields: [{ field: 'apiKey', label: 'API Key' }],
    defaultBaseUrl: 'https://api.openai.com/v1',
    modelPlaceholder: 'gpt-4.1-mini',
  },
  {
    id: 'claude',
    label: 'Anthropic Claude',
    category: 'chat',
    secretFields: [{ field: 'apiKey', label: 'API Key' }],
    defaultBaseUrl: 'https://api.anthropic.com',
    modelPlaceholder: 'claude-3-5-haiku-latest',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    category: 'chat',
    secretFields: [{ field: 'apiKey', label: 'API Key' }],
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    modelPlaceholder: 'gemini-2.5-flash',
  },
  {
    id: 'azure-openai',
    label: 'Azure OpenAI',
    category: 'chat',
    secretFields: [{ field: 'apiKey', label: 'API Key' }],
    defaultBaseUrl: '',
    baseUrlPlaceholder: 'https://<your-resource>.openai.azure.com',
    defaultApiVersion: '2024-10-21',
    modelPlaceholder: 'gpt-4o-mini',
  },
  {
    id: 'qwen-mt',
    label: '通义千问翻译 (Qwen-MT)',
    category: 'chat',
    secretFields: [{ field: 'apiKey', label: 'API Key' }],
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modelPlaceholder: 'qwen-mt-plus',
  },
  {
    id: 'hunyuan-mt',
    label: '腾讯混元翻译',
    category: 'chat',
    secretFields: [{ field: 'apiKey', label: 'API Key' }],
    defaultBaseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    modelPlaceholder: 'hunyuan-translation',
  },
  {
    id: 'deepl',
    label: 'DeepL',
    category: 'traditional',
    secretFields: [{ field: 'authKey', label: 'Auth Key' }],
  },
  {
    id: 'deeplx',
    label: 'DeepLX',
    category: 'traditional',
    secretFields: [{ field: 'apiKey', label: '访问令牌（可选）' }],
    defaultEndpoint: DEFAULT_DEEPLX_ENDPOINT,
  },
  {
    id: 'baidu',
    label: '百度翻译',
    category: 'traditional',
    secretFields: [{ field: 'secretKey', label: '密钥 (Secret Key)' }],
    defaultApiEndpoint: 'https://fanyi-api.baidu.com/api/trans/vip/translate',
  },
  {
    id: 'azure-translator',
    label: 'Azure Translator',
    category: 'traditional',
    secretFields: [{ field: 'apiKey', label: 'API Key' }],
    defaultEndpoint: 'https://api.cognitive.microsofttranslator.com',
  },
  {
    id: 'google-translate',
    label: 'Google Cloud Translation',
    category: 'traditional',
    secretFields: [{ field: 'apiKey', label: 'API Key' }],
    defaultEndpoint: 'https://translation.googleapis.com',
  },
  {
    id: 'youdao',
    label: '有道智云翻译',
    category: 'traditional',
    secretFields: [{ field: 'secretKey', label: '应用密钥 (Secret Key)' }],
    defaultApiEndpoint: 'https://openapi.youdao.com/api',
  },
  {
    id: 'caiyun',
    label: '彩云小译',
    category: 'traditional',
    secretFields: [{ field: 'apiKey', label: 'Token / API Key' }],
  },
  {
    id: 'niutrans',
    label: '小牛翻译 (NiuTrans)',
    category: 'traditional',
    secretFields: [{ field: 'apiKey', label: 'API Key' }],
    defaultApiEndpoint: 'https://api.niutrans.com/NiuTransServer/translation',
  },
  {
    id: 'tencent-tmt',
    label: '腾讯云机器翻译 (TMT)',
    category: 'traditional',
    secretFields: [{ field: 'secretKey', label: 'SecretKey' }],
    defaultRegion: 'ap-guangzhou',
  },
  {
    id: 'aliyun-mt',
    label: '阿里云机器翻译',
    category: 'traditional',
    secretFields: [{ field: 'secretKey', label: 'AccessKey Secret' }],
    defaultApiEndpoint: 'https://mt.aliyuncs.com/',
  },
  {
    id: 'volcengine-translate',
    label: '火山引擎机器翻译',
    category: 'traditional',
    secretFields: [{ field: 'secretKey', label: 'Secret Access Key' }],
    defaultRegion: 'cn-north-1',
  },
  {
    id: 'ollama',
    label: 'Ollama 本地模型',
    category: 'local',
    secretFields: [],
    defaultEndpoint: 'http://127.0.0.1:11434',
    modelPlaceholder: 'qwen2.5:7b',
  },
];

export function getProtocolMeta(type: string): ProviderProtocolMeta {
  return (
    PROVIDER_PROTOCOLS.find((p) => p.id === type) ??
    KEYLESS_BUILTIN_PROTOCOLS.find((p) => p.id === type) ??
    PROVIDER_PROTOCOLS[0]!
  );
}

export interface SecretFieldState {
  configured: boolean;
  operation: SecretOperation;
  newValue: string;
}

export interface ProviderDraft {
  id: string;
  isNew: boolean;
  type: ProviderProtocolType;
  name: string;
  enabled: boolean;
  isDefault: boolean;
  requestMode: 'auto' | 'manual';
  baseUrl: string;
  model: string;
  temperature: string;
  maxTokens: string;
  timeoutMs: string;
  promptTemplate: 'standard' | 'natural' | 'technical' | 'business' | 'custom';
  systemPrompt: string;
  userPrompt: string;
  apiVersion: string;
  deployment: string;
  apiType: 'free' | 'pro';
  formality: 'default' | 'more' | 'less';
  appId: string;
  apiEndpoint: string;
  domain: 'common' | 'it' | 'finance' | 'bio';
  endpoint: string;
  contextWindow: string;
  region: string;
  appKey: string;
  secretId: string;
  projectId: string;
  accessKeyId: string;
  secrets: Record<string, SecretFieldState>;
}

export interface DirectionOverrideDraft {
  source: string;
  target: string;
  systemPrompt: string;
  userPrompt: string;
}

export interface ExpertDraft {
  id: string;
  isNew: boolean;
  name: string;
  category: string;
  description: string;
  builtinKey: string;
  enabled: boolean;
  custom: boolean;
  version: number;
  systemPrompt: string;
  userPrompt: string;
  directionOverrides: DirectionOverrideDraft[];
}

export interface BuiltinExpertTemplate {
  id: string;
  builtinKey: string;
  name: string;
  category: string;
  description: string;
  system: string;
  user: string;
}

export interface GlossaryEntryDraft {
  id: string;
  source: string;
  target: string;
  sourceLang: string;
  targetLang: string;
  enabled: boolean;
  note: string;
}

export interface GlossaryDraft {
  id: string;
  isNew: boolean;
  name: string;
  enabled: boolean;
  version: number;
  order: number;
  entries: GlossaryEntryDraft[];
}

export interface SharedPreferencesDraft {
  autoDetectSource: boolean;
  primaryTargetLang: string;
  secondaryTargetLang: string;
  selectionTranslate: boolean;
  cleanLineBreaks: boolean;
  autoCopyTranslation: boolean;
  defaultExpertId: string;
  defaultGlossaryIds: string[];
  selectionInstanceIds: string[];
}

export function createMutationId(prefix = 'mut'): string {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, (b) => b.toString(36).padStart(2, '0'))
    .join('')
    .slice(0, 16);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

const asStr = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const asBool = (v: unknown, fallback = false): boolean => (typeof v === 'boolean' ? v : fallback);
const asNumStr = (v: unknown, fallback = ''): string =>
  typeof v === 'number' && Number.isFinite(v) ? String(v) : fallback;

export const MAX_ENABLED_PROVIDERS = 8;

function isSafeDeepLXEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password || !url.hostname) return false;
    if (url.protocol === 'https:') return true;
    if (url.protocol !== 'http:') return false;
    const host = url.hostname.toLowerCase();
    return /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/i.test(host);
  } catch {
    return false;
  }
}

export function providerFromJson(raw?: JsonObject): ProviderDraft {
  const type = (
    PROVIDER_PROTOCOLS.some((p) => p.id === raw?.type) ||
    KEYLESS_BUILTIN_PROTOCOLS.some((p) => p.id === raw?.type)
      ? raw?.type
      : 'openai'
  ) as ProviderProtocolType;
  const meta = getProtocolMeta(type);
  const secretFlags =
    raw &&
    typeof raw.secretFields === 'object' &&
    raw.secretFields !== null &&
    !Array.isArray(raw.secretFields)
      ? (raw.secretFields as Record<string, unknown>)
      : {};
  const secrets: Record<string, SecretFieldState> = {};
  for (const s of meta.secretFields) {
    const configured = Boolean(secretFlags[s.field]);
    secrets[s.field] = {
      configured,
      operation: 'keep',
      newValue: '',
    };
  }
  const isNew = !raw;
  return {
    id: asStr(raw?.id) || createMutationId('prov'),
    isNew,
    type,
    name: asStr(raw?.name, ''),
    enabled: raw ? raw.enabled !== false : true,
    isDefault: asBool(raw?.isDefault, false),
    requestMode: raw?.requestMode === 'manual' ? 'manual' : 'auto',
    baseUrl: asStr(raw?.baseUrl, isNew ? (meta.defaultBaseUrl ?? '') : ''),
    model: asStr(raw?.model, ''),
    temperature: asNumStr(raw?.temperature, ''),
    maxTokens: asNumStr(raw?.maxTokens, ''),
    timeoutMs: asNumStr(raw?.timeoutMs, '15000'),
    promptTemplate: (['standard', 'natural', 'technical', 'business', 'custom'].includes(
      asStr(raw?.promptTemplate),
    )
      ? raw?.promptTemplate
      : 'standard') as ProviderDraft['promptTemplate'],
    systemPrompt: asStr(raw?.systemPrompt, asStr(raw?.system, '')),
    userPrompt: asStr(raw?.userPrompt, asStr(raw?.user, '')),
    apiVersion: asStr(raw?.apiVersion, isNew ? (meta.defaultApiVersion ?? '') : ''),
    deployment: asStr(raw?.deployment, ''),
    apiType: raw?.apiType === 'pro' ? 'pro' : 'free',
    formality: (['default', 'more', 'less'].includes(asStr(raw?.formality))
      ? raw?.formality
      : 'default') as ProviderDraft['formality'],
    appId: asStr(raw?.appId, ''),
    apiEndpoint: asStr(raw?.apiEndpoint, isNew ? (meta.defaultApiEndpoint ?? '') : ''),
    domain: (['common', 'it', 'finance', 'bio'].includes(asStr(raw?.domain))
      ? raw?.domain
      : 'common') as ProviderDraft['domain'],
    endpoint: asStr(raw?.endpoint, isNew ? (meta.defaultEndpoint ?? '') : ''),
    contextWindow: asNumStr(raw?.contextWindow, '4096'),
    region: asStr(raw?.region, isNew ? (meta.defaultRegion ?? '') : ''),
    appKey: asStr(raw?.appKey, ''),
    secretId: asStr(raw?.secretId, ''),
    projectId: asNumStr(raw?.projectId, '0'),
    accessKeyId: asStr(raw?.apiKey, ''),
    secrets,
  };
}

export function applyProtocolChange(
  prev: ProviderDraft,
  nextType: ProviderProtocolType,
): ProviderDraft {
  if (prev.type === nextType) return prev;
  const nextMeta = getProtocolMeta(nextType);
  const nextSecrets = { ...prev.secrets };
  const crossesDeeplx = prev.type === 'deeplx' || nextType === 'deeplx';
  for (const s of nextMeta.secretFields) {
    if (!nextSecrets[s.field]) {
      nextSecrets[s.field] = { configured: false, operation: 'keep', newValue: '' };
    }
  }
  if (crossesDeeplx) {
    nextSecrets.apiKey = { configured: false, operation: 'clear', newValue: '' };
  }
  return {
    ...prev,
    type: nextType,
    baseUrl: nextMeta.defaultBaseUrl ?? '',
    endpoint: nextMeta.defaultEndpoint ?? '',
    apiEndpoint: nextMeta.defaultApiEndpoint ?? '',
    region: nextMeta.defaultRegion ?? '',
    apiVersion: nextMeta.defaultApiVersion ?? '',
    secrets: nextSecrets,
  };
}

export function serializeProviderDraft(draft: ProviderDraft): {
  value: JsonObject;
  secretOperations: Record<string, SecretOperation>;
  error?: string;
} {
  if (!draft.name.trim()) return { value: {}, secretOperations: {}, error: '请填写服务实例名称' };
  const meta = getProtocolMeta(draft.type);
  const value: JsonObject = {
    id: draft.id,
    type: draft.type,
    name: draft.name.trim(),
    enabled: draft.enabled,
    status: draft.enabled ? 'ready' : 'disabled',
    isDefault: draft.isDefault,
    requestMode: draft.requestMode,
  };

  if (meta.category === 'chat') {
    if (!draft.baseUrl.trim())
      return { value, secretOperations: {}, error: '请填写接口地址 (Base URL)' };
    if (!draft.model.trim())
      return { value, secretOperations: {}, error: '请填写模型名称 (Model)' };
    value.baseUrl = draft.baseUrl.trim();
    value.model = draft.model.trim();
    value.promptTemplate = draft.promptTemplate;
    if (draft.temperature.trim() !== '') {
      const num = Number(draft.temperature);
      if (Number.isNaN(num) || num < 0 || num > 2) {
        return { value, secretOperations: {}, error: '采样温度须在 0 到 2 之间' };
      }
      value.temperature = num;
    }
    if (draft.maxTokens.trim() !== '') {
      const num = Number.parseInt(draft.maxTokens, 10);
      if (!Number.isInteger(num) || num < 1)
        return { value, secretOperations: {}, error: '最大输出 Token 须为正整数' };
      value.maxTokens = num;
    }
    if (draft.timeoutMs.trim() !== '') {
      const num = Number.parseInt(draft.timeoutMs, 10);
      if (!Number.isInteger(num) || num < 1000)
        return { value, secretOperations: {}, error: '超时时间至少为 1000 毫秒' };
      value.timeoutMs = num;
    }
    if (draft.systemPrompt.trim()) value.systemPrompt = draft.systemPrompt;
    if (draft.userPrompt.trim()) value.userPrompt = draft.userPrompt;
    if (draft.apiVersion.trim()) value.apiVersion = draft.apiVersion.trim();
    if (draft.deployment.trim()) value.deployment = draft.deployment.trim();
  } else if (draft.type === 'deepl') {
    value.apiType = draft.apiType;
    value.formality = draft.formality;
  } else if (draft.type === 'deeplx') {
    const endpoint = draft.endpoint.trim() || DEFAULT_DEEPLX_ENDPOINT;
    if (!isSafeDeepLXEndpoint(endpoint)) {
      return {
        value,
        secretOperations: {},
        error:
          'DeepLX 接口地址必须是完整的 HTTP(S) URL。HTTP 仅允许本机回环地址，且不得包含用户名或密码',
      };
    }
    value.endpoint = endpoint;
  } else if (draft.type === 'baidu') {
    if (!draft.appId.trim()) return { value, secretOperations: {}, error: '请填写百度翻译 App ID' };
    value.appId = draft.appId.trim();
    value.apiEndpoint =
      draft.apiEndpoint.trim() || 'https://fanyi-api.baidu.com/api/trans/vip/translate';
    value.domain = draft.domain;
  } else if (draft.type === 'ollama') {
    if (!draft.endpoint.trim() || !draft.model.trim()) {
      return { value, secretOperations: {}, error: '请填写 Ollama 服务地址与模型名称' };
    }
    value.endpoint = draft.endpoint.trim();
    value.model = draft.model.trim();
    value.contextWindow = Number.parseInt(draft.contextWindow, 10) || 4096;
  } else if (draft.type === 'azure-translator') {
    if (draft.region.trim()) value.region = draft.region.trim();
    if (draft.endpoint.trim()) value.endpoint = draft.endpoint.trim();
  } else if (draft.type === 'google-translate') {
    if (draft.endpoint.trim()) value.endpoint = draft.endpoint.trim();
  } else if (draft.type === 'youdao') {
    if (!draft.appKey.trim())
      return { value, secretOperations: {}, error: '请填写有道应用 ID (appKey)' };
    value.appKey = draft.appKey.trim();
    if (draft.apiEndpoint.trim()) value.apiEndpoint = draft.apiEndpoint.trim();
  } else if (draft.type === 'niutrans') {
    if (draft.apiEndpoint.trim()) value.apiEndpoint = draft.apiEndpoint.trim();
  } else if (draft.type === 'tencent-tmt') {
    if (!draft.secretId.trim())
      return { value, secretOperations: {}, error: '请填写腾讯云 SecretId' };
    value.secretId = draft.secretId.trim();
    if (draft.region.trim()) value.region = draft.region.trim();
    value.projectId = Number.parseInt(draft.projectId, 10) || 0;
  } else if (draft.type === 'aliyun-mt') {
    if (!draft.accessKeyId.trim())
      return { value, secretOperations: {}, error: '请填写阿里云 AccessKey ID' };
    value.apiKey = draft.accessKeyId.trim();
    if (draft.apiEndpoint.trim()) value.apiEndpoint = draft.apiEndpoint.trim();
  } else if (draft.type === 'volcengine-translate') {
    if (!draft.accessKeyId.trim())
      return { value, secretOperations: {}, error: '请填写火山引擎 AccessKey ID' };
    value.apiKey = draft.accessKeyId.trim();
    if (draft.region.trim()) value.region = draft.region.trim();
  }

  const secretOperations: Record<string, SecretOperation> = {};
  const secretFields = [...meta.secretFields];
  if (
    draft.secrets.apiKey?.operation === 'clear' &&
    !secretFields.some((field) => field.field === 'apiKey')
  ) {
    secretFields.push({ field: 'apiKey', label: 'API Key' });
  }
  for (const s of secretFields) {
    const state = draft.secrets[s.field] ?? { configured: false, operation: 'keep', newValue: '' };
    const trimmed = state.newValue.trim();
    if (trimmed) {
      secretOperations[s.field] = 'set';
      value[s.field] = trimmed;
    } else if (state.operation === 'clear') {
      secretOperations[s.field] = 'clear';
    } else {
      secretOperations[s.field] = 'keep';
    }
  }
  return { value, secretOperations };
}

export function expertFromJson(raw?: JsonObject): ExpertDraft {
  const overrides = Array.isArray(raw?.directionOverrides)
    ? raw.directionOverrides
        .filter(
          (item): item is JsonObject =>
            typeof item === 'object' && item !== null && !Array.isArray(item),
        )
        .map((row) => ({
          source: asStr(row.source, 'auto'),
          target: asStr(row.target, 'zh-CN'),
          systemPrompt: asStr(row.systemPrompt, ''),
          userPrompt: asStr(row.userPrompt, ''),
        }))
    : [];
  return {
    id: asStr(raw?.id) || createMutationId('exp'),
    isNew: !raw,
    name: asStr(raw?.name, ''),
    category: asStr(raw?.category, '通用'),
    description: asStr(raw?.description, ''),
    builtinKey: asStr(raw?.builtinKey, ''),
    enabled: raw ? raw.enabled !== false : true,
    custom: raw ? asBool(raw.custom, true) : true,
    version: typeof raw?.version === 'number' ? raw.version : 1,
    systemPrompt: asStr(raw?.systemPrompt, ''),
    userPrompt: asStr(raw?.userPrompt, ''),
    directionOverrides: overrides,
  };
}

export function glossaryFromJson(raw?: JsonObject, nextOrder = 0): GlossaryDraft {
  const entries = Array.isArray(raw?.entries)
    ? raw.entries
        .filter(
          (item): item is JsonObject =>
            typeof item === 'object' && item !== null && !Array.isArray(item),
        )
        .map((row) => ({
          id: asStr(row.id) || createMutationId('term'),
          source: asStr(row.source, ''),
          target: asStr(row.target, ''),
          sourceLang: asStr(row.sourceLang, 'auto'),
          targetLang: asStr(row.targetLang, 'zh-CN'),
          enabled: row.enabled !== false,
          note: asStr(row.note, ''),
        }))
    : [];
  return {
    id: asStr(raw?.id) || createMutationId('gls'),
    isNew: !raw,
    name: asStr(raw?.name, ''),
    enabled: raw ? raw.enabled !== false : true,
    version: typeof raw?.version === 'number' ? raw.version : 1,
    order: typeof raw?.order === 'number' ? raw.order : nextOrder,
    entries,
  };
}

export function preferencesFromSnapshot(
  translatePrefs: JsonObject,
  scenePrefs: JsonObject,
): SharedPreferencesDraft {
  const toStrArray = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((i): i is string => typeof i === 'string') : [];
  return {
    autoDetectSource: translatePrefs.autoDetectSource !== false,
    primaryTargetLang: asStr(translatePrefs.primaryTargetLang, 'zh-CN'),
    secondaryTargetLang: asStr(translatePrefs.secondaryTargetLang, 'en'),
    selectionTranslate: translatePrefs.selectionTranslate !== false,
    cleanLineBreaks: asBool(translatePrefs.cleanLineBreaks, false),
    autoCopyTranslation: asBool(translatePrefs.autoCopyTranslation, false),
    defaultExpertId: asStr(scenePrefs.defaultExpertId, ''),
    defaultGlossaryIds: toStrArray(scenePrefs.defaultGlossaryIds),
    selectionInstanceIds: toStrArray(scenePrefs.selectionInstanceIds),
  };
}
