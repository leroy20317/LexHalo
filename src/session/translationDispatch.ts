import { isChatConfig } from '../content/catalog';
import type {
  InstanceTranslationResult,
  ProviderConfig,
  RetranslateRequest,
  TranslationSnapshot,
} from '../types/ui';
import { createSessionId } from './ids';

export function maskProviderConfig(
  provider: ProviderConfig,
): Record<string, string | number | boolean | null> {
  if (isChatConfig(provider)) {
    return {
      type: provider.type,
      name: provider.name,
      model: provider.model,
      baseUrl: provider.baseUrl,
      hasKey: Boolean(provider.apiKey),
      temperature: provider.temperature ?? null,
      topP: provider.topP ?? null,
    };
  }
  if (provider.type === 'deepl') {
    return {
      type: provider.type,
      name: provider.name,
      apiType: provider.apiType,
      hasKey: Boolean(provider.authKey),
    };
  }
  if (provider.type === 'deeplx') {
    return {
      type: provider.type,
      name: provider.name,
      endpoint: provider.endpoint,
      hasKey: Boolean(provider.apiKey?.trim()),
    };
  }
  if (provider.type === 'baidu') {
    return {
      type: provider.type,
      name: provider.name,
      domain: provider.domain,
      hasKey: Boolean(provider.secretKey),
    };
  }
  if (provider.type === 'ollama') {
    return {
      type: provider.type,
      name: provider.name,
      endpoint: provider.endpoint,
      model: provider.model,
    };
  }
  if (provider.type === 'youdao') {
    return {
      type: provider.type,
      name: provider.name,
      hasKey: Boolean(provider.secretKey),
    };
  }
  if (provider.type === 'tencent-tmt') {
    return {
      type: provider.type,
      name: provider.name,
      region: provider.region ?? 'ap-guangzhou',
      hasKey: Boolean(provider.secretId && provider.secretKey),
    };
  }
  if (provider.type === 'aliyun-mt') {
    return {
      type: provider.type,
      name: provider.name,
      apiEndpoint: provider.apiEndpoint ?? 'https://mt.aliyuncs.com/',
      hasKey: Boolean(provider.apiKey && provider.secretKey),
    };
  }
  if (provider.type === 'volcengine-translate') {
    return {
      type: provider.type,
      name: provider.name,
      region: provider.region ?? 'cn-north-1',
      hasKey: Boolean(provider.apiKey && provider.secretKey),
    };
  }
  if (
    provider.type === 'google-free' ||
    provider.type === 'microsoft-free' ||
    provider.type === 'bilibili'
  ) {
    return {
      type: provider.type,
      name: provider.name,
      model: provider.type === 'bilibili' ? (provider.model ?? '') : '',
      hasKey: true,
    };
  }
  return {
    type: provider.type,
    name: provider.name,
    hasKey: 'apiKey' in provider ? Boolean(provider.apiKey) : false,
  };
}

export function enabledProvidersInOrder(providers: ProviderConfig[]): ProviderConfig[] {
  return providers.filter((item) => item.enabled);
}

export function buildRetranslateSnapshot(
  request: RetranslateRequest,
  providers: ProviderConfig[],
): TranslationSnapshot {
  const enabled = enabledProvidersInOrder(providers);
  const instanceResults: InstanceTranslationResult[] = enabled.map((item) => ({
    instanceId: item.id,
    instanceName: item.name,
    type: item.type,
    status: 'pending',
    capturedConfig: maskProviderConfig(item),
  }));
  return {
    sessionId: createSessionId('tx'),
    revision: 1,
    sourceText: request.sourceText,
    timestamp: '刚刚 (历史重译)',
    sourceLang: request.sourceLang,
    targetLang: request.targetLang,
    originalRecordId: request.originalRecordId,
    instanceResults,
    guidance: enabled.length === 0 ? 'no-enabled-instances' : null,
    openaiResult: undefined,
    deeplResult: undefined,
    baiduResult: undefined,
    ollamaResult: undefined,
  };
}

export function applyInstanceUpdate(
  snapshot: TranslationSnapshot,
  update: Pick<
    InstanceTranslationResult,
    | 'instanceId'
    | 'status'
    | 'text'
    | 'error'
    | 'runId'
    | 'contentNote'
    | 'cacheHit'
    | 'expertApplied'
    | 'termsApplied'
    | 'renderMarkdown'
  > & {
    sessionId: string;
    revision: number;
  },
): TranslationSnapshot {
  if (snapshot.sessionId !== update.sessionId || snapshot.revision !== update.revision) {
    return snapshot;
  }
  const nextResults = (snapshot.instanceResults ?? []).map((item) => {
    if (item.instanceId !== update.instanceId) return item;
    if (
      typeof item.runId === 'number' &&
      typeof update.runId === 'number' &&
      item.runId !== update.runId
    ) {
      return item;
    }
    return {
      ...item,
      status: update.status,
      text: update.text ?? item.text,
      error: update.error,
      runId: update.runId ?? item.runId,
      contentNote: update.contentNote ?? item.contentNote,
      cacheHit: update.cacheHit ?? item.cacheHit,
      expertApplied: update.expertApplied ?? item.expertApplied,
      termsApplied: update.termsApplied ?? item.termsApplied,
      renderMarkdown: update.renderMarkdown ?? item.renderMarkdown,
    };
  });
  const byType: Partial<Record<'openai' | 'deepl' | 'baidu' | 'ollama', string>> = {};
  for (const item of nextResults) {
    if (item.status !== 'success' || !item.text) continue;
    if (
      item.type === 'openai' ||
      item.type === 'deepl' ||
      item.type === 'baidu' ||
      item.type === 'ollama'
    ) {
      if (byType[item.type] === undefined) byType[item.type] = item.text;
    }
  }
  return {
    ...snapshot,
    instanceResults: nextResults,
    openaiResult: byType.openai,
    deeplResult: byType.deepl,
    baiduResult: byType.baidu,
    ollamaResult: byType.ollama,
  };
}

export type DispatchUpdate = {
  sessionId: string;
  revision: number;
  instanceId: string;
  status: InstanceTranslationResult['status'];
  text?: string;
  error?: string;
};
