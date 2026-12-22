import type { OcrConfig, OcrProviderType, OcrTaskSnapshot } from '../types/ui';
import { createOcrTaskId } from './ids';

export function isRemoteOcrType(value: unknown): value is Exclude<OcrProviderType, 'local-native'> {
  return (
    value === 'tencent-cloud' ||
    value === 'baidu-ocr' ||
    value === 'openai-vision' ||
    value === 'custom-http'
  );
}

const OCR_REVISION_FIELDS = [
  'apiKey',
  'apiType',
  'bodyFormat',
  'bodyTemplate',
  'enabled',
  'endpoint',
  'headersJson',
  'id',
  'imageField',
  'model',
  'name',
  'prompt',
  'region',
  'responsePath',
  'secretId',
  'secretKey',
  'textJoiner',
  'timeoutMs',
  'type',
] as const;

/** Private request consistency digest; never displayed or exported. */
export async function ocrConfigRevision(config: OcrConfig): Promise<string> {
  const values = config as unknown as Record<string, unknown>;
  const canonical = JSON.stringify(
    Object.fromEntries(OCR_REVISION_FIELDS.map((key) => [key, values[key] ?? null])),
  );
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function ocrCredentialSummary(config: OcrConfig): string {
  if ('apiKey' in config && config.apiKey.trim()) return '已配置密钥';
  if ('headersJson' in config && config.headersJson.trim()) {
    try {
      if (Object.keys(JSON.parse(config.headersJson)).length) return '已配置请求头';
    } catch {
      return '请求头待检查';
    }
  }
  return '无认证';
}

export function maskOcrConfig(config: OcrConfig | undefined): string {
  if (!config) return '未绑定实例';
  if (config.type === 'local-native') {
    return `${config.engineName} · 本地离线 · 无云端凭据`;
  }
  if (config.type === 'tencent-cloud') {
    const sid = config.secretId || '';
    const head = sid.slice(0, 4) || '****';
    return `${config.apiType} · ${config.region} · SecretId ${head}••••`;
  }
  if (config.type === 'baidu-ocr') {
    return `${config.apiType === 'accurate-basic' ? '通用文字高精度' : '通用印刷体识别'} · ${ocrCredentialSummary(config)}`;
  }
  if (config.type === 'openai-vision') {
    const keyTag = ocrCredentialSummary(config);
    return `Chat Completions · ${config.model || '未填模型'} · ${keyTag}`;
  }
  if (config.type === 'custom-http') {
    const formatTag = config.bodyFormat === 'multipart' ? 'Multipart 表单' : 'JSON 载荷';
    const keyTag = ocrCredentialSummary(config);
    return `自定义 HTTP · ${formatTag} · ${keyTag}`;
  }
  return '未知实例';
}

export function ocrCapturedEndpoint(config: OcrConfig | undefined): string {
  if (!config) return '';
  if (
    config.type === 'tencent-cloud' ||
    config.type === 'openai-vision' ||
    config.type === 'custom-http'
  ) {
    return config.endpoint;
  }
  return '';
}

function bindFields(config: OcrConfig | undefined, fallbackId: string) {
  return {
    instanceId: config?.id ?? fallbackId,
    instanceType: config?.type ?? ('local-native' as const),
    instanceName: config?.name ?? '设备端原生离线 OCR (内置)',
    maskedConfig: maskOcrConfig(config),
    capturedEndpoint: ocrCapturedEndpoint(config),
  };
}

export function resolveOcrExecutor(args: {
  configs: OcrConfig[];
  engine?: 'local' | 'cloud';
  defaultInstanceId?: string;
}): { ok: true; config: OcrConfig } | { ok: false; reason: string } {
  const engine = args.engine ?? 'local';
  const matches = (config: OcrConfig) =>
    engine === 'cloud' ? isRemoteOcrType(config.type) : config.type === 'local-native';
  const preferred = args.configs.find(
    (config) => config.id === args.defaultInstanceId && matches(config) && config.enabled !== false,
  );
  if (preferred) return { ok: true, config: preferred };
  const fallback = args.configs.find((config) => matches(config) && config.enabled !== false);
  if (fallback) return { ok: true, config: fallback };
  return {
    ok: false,
    reason: engine === 'cloud' ? '当前没有可用的接口 OCR 执行者' : '当前没有可用的本地 OCR 执行者',
  };
}

export function createOcrTaskSnapshot(args: {
  configs: OcrConfig[];
  defaultInstanceId: string;
  languageId?: string;
  originalResult?: string;
  draftText?: string;
  sliceIdentity?: string;
  sliceImageUrl?: string;
  sliceWidth?: number;
  sliceHeight?: number;
  monitorId?: number;
  region?: { x: number; y: number; width: number; height: number };
  allowFixtureFallback?: boolean;
  boundInstance?: {
    instanceId: string;
    instanceName?: string;
    instanceType?: OcrTaskSnapshot['instanceType'] | string;
    maskedConfig?: string;
    capturedEndpoint?: string;
  };
}): OcrTaskSnapshot {
  const instance =
    args.configs.find((item) => item.id === args.defaultInstanceId) ??
    args.configs.find((item) => item.enabled !== false) ??
    args.configs[0];
  const original = args.originalResult ?? '';
  const bound = args.boundInstance;
  const fields = bound
    ? {
        instanceId: bound.instanceId,
        instanceType:
          (bound.instanceType as OcrTaskSnapshot['instanceType']) ?? ('local-native' as const),
        instanceName: bound.instanceName ?? instance?.name ?? '设备端原生离线 OCR (内置)',
        maskedConfig: bound.maskedConfig ?? maskOcrConfig(instance),
        capturedEndpoint: bound.capturedEndpoint ?? ocrCapturedEndpoint(instance),
      }
    : bindFields(instance, args.defaultInstanceId);
  return {
    taskId: createOcrTaskId(),
    editRevision: 1,
    ...fields,
    languageId: args.languageId ?? 'zh-en',
    sliceIdentity: args.sliceIdentity ?? '',
    originalResult: original,
    draftText: args.draftText ?? original,
    sliceImageUrl: args.sliceImageUrl,
    sliceWidth: args.sliceWidth,
    sliceHeight: args.sliceHeight,
    monitorId: args.monitorId,
    region: args.region,
  };
}

export function applyOcrTaskDraft(task: OcrTaskSnapshot, draftText: string): OcrTaskSnapshot {
  return { ...task, draftText, editRevision: task.editRevision + 1 };
}

export function bindOcrTaskInstance(
  task: OcrTaskSnapshot,
  args: { configs: OcrConfig[]; instanceId: string; languageId: string },
): OcrTaskSnapshot {
  const instance = args.configs.find((item) => item.id === args.instanceId);
  if (!instance) {
    return { ...task, languageId: args.languageId };
  }
  return {
    ...task,
    ...bindFields(instance, args.instanceId),
    languageId: args.languageId,
  };
}

export function isOcrGenerationCurrent(
  task: OcrTaskSnapshot | null | undefined,
  generation: { taskId: string; editRevision: number },
): task is OcrTaskSnapshot {
  return Boolean(
    task && task.taskId === generation.taskId && task.editRevision === generation.editRevision,
  );
}
