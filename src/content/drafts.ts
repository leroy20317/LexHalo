import type { ServicePreset } from '../content/staticCatalog';
import { DEFAULT_TRANSLATION_PROMPTS } from '../content/staticCatalog';
import type { OllamaConfig, OpenAIConfig, ProviderConfig } from '../types/ui';
import { isChatProtocol, supportsGenericPrompt } from './catalog';

export function draftFromPreset(preset: ServicePreset, id: string): ProviderConfig {
  if (preset.protocol === 'deepl') {
    return {
      id,
      type: 'deepl',
      presetId: preset.id,
      name: preset.name,
      enabled: true,
      status: 'ready',
      authKey: '',
      apiType: 'free',
      formality: 'default',
      requestMode: 'auto',
    };
  }
  if (preset.protocol === 'deeplx') {
    return {
      id,
      type: 'deeplx',
      presetId: preset.id,
      name: preset.name,
      enabled: true,
      status: 'ready',
      endpoint: preset.defaultBaseUrl || 'http://127.0.0.1:1188/translate',
      apiKey: '',
      requestMode: 'auto',
    };
  }
  if (preset.protocol === 'baidu') {
    return {
      id,
      type: 'baidu',
      presetId: preset.id,
      name: preset.name,
      enabled: true,
      status: 'ready',
      appId: '',
      secretKey: '',
      apiEndpoint: 'https://fanyi-api.baidu.com/api/trans/vip/translate',
      domain: 'common',
      requestMode: 'auto',
    };
  }
  if (preset.protocol === 'azure-translator') {
    return {
      id,
      type: 'azure-translator',
      presetId: preset.id,
      name: preset.name,
      enabled: true,
      status: 'ready',
      apiKey: '',
      region: '',
      endpoint: preset.defaultBaseUrl || 'https://api.cognitive.microsofttranslator.com',
      requestMode: 'auto',
    };
  }
  if (preset.protocol === 'google-translate') {
    return {
      id,
      type: 'google-translate',
      presetId: preset.id,
      name: preset.name,
      enabled: true,
      status: 'ready',
      apiKey: '',
      endpoint: preset.defaultBaseUrl || 'https://translation.googleapis.com',
      requestMode: 'auto',
    };
  }
  if (preset.protocol === 'youdao') {
    return {
      id,
      type: 'youdao',
      presetId: preset.id,
      name: preset.name,
      enabled: true,
      status: 'ready',
      appKey: '',
      secretKey: '',
      apiEndpoint: preset.defaultBaseUrl || 'https://openapi.youdao.com/api',
      requestMode: 'auto',
    };
  }
  if (preset.protocol === 'caiyun') {
    return {
      id,
      type: 'caiyun',
      presetId: preset.id,
      name: preset.name,
      enabled: true,
      status: 'ready',
      apiKey: '',
      requestMode: 'auto',
    };
  }
  if (preset.protocol === 'niutrans') {
    return {
      id,
      type: 'niutrans',
      presetId: preset.id,
      name: preset.name,
      enabled: true,
      status: 'ready',
      apiKey: '',
      apiEndpoint: preset.defaultBaseUrl || 'https://api.niutrans.com/NiuTransServer/translation',
      requestMode: 'auto',
    };
  }
  if (preset.protocol === 'tencent-tmt') {
    return {
      id,
      type: 'tencent-tmt',
      presetId: preset.id,
      name: preset.name,
      enabled: true,
      status: 'ready',
      secretId: '',
      secretKey: '',
      region: 'ap-guangzhou',
      requestMode: 'auto',
    };
  }
  if (preset.protocol === 'aliyun-mt') {
    return {
      id,
      type: 'aliyun-mt',
      presetId: preset.id,
      name: preset.name,
      enabled: true,
      status: 'ready',
      apiKey: '',
      secretKey: '',
      apiEndpoint: preset.defaultBaseUrl || 'https://mt.aliyuncs.com/',
      requestMode: 'auto',
    };
  }
  if (preset.protocol === 'volcengine-translate') {
    return {
      id,
      type: 'volcengine-translate',
      presetId: preset.id,
      name: preset.name,
      enabled: true,
      status: 'ready',
      apiKey: '',
      secretKey: '',
      region: 'cn-north-1',
      requestMode: 'auto',
    };
  }
  if (preset.protocol === 'ollama') {
    const next: OllamaConfig = {
      id,
      type: 'ollama',
      presetId: preset.id,
      name: preset.name,
      enabled: true,
      status: 'ready',
      endpoint: preset.defaultBaseUrl || 'http://127.0.0.1:11434',
      model: preset.defaultModel || '',
      contextWindow: 4096,
      requestMode: 'auto',
    };
    return next;
  }
  if (!isChatProtocol(preset.protocol)) {
    throw new Error(`未知的服务协议: ${preset.protocol}`);
  }
  const generic = supportsGenericPrompt(preset.protocol);
  const next: OpenAIConfig = {
    id,
    type: preset.protocol,
    presetId: preset.id,
    name: preset.name,
    enabled: true,
    status: 'ready',
    apiKey: '',
    baseUrl: preset.defaultBaseUrl || '',
    model: preset.defaultModel || '',
    isStreaming: true,
    timeoutMs: 30000,
    requestMode: 'auto',
    apiVersion: preset.protocol === 'azure-openai' ? '2024-10-21' : undefined,
    deployment: preset.protocol === 'azure-openai' ? '' : undefined,
    promptTemplate: generic ? 'standard' : undefined,
    systemPrompt: generic ? DEFAULT_TRANSLATION_PROMPTS.standard.system : '',
    userPrompt: generic ? DEFAULT_TRANSLATION_PROMPTS.standard.user : '',
  };
  return next;
}
