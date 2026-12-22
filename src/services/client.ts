import { invoke, isTauri } from '@tauri-apps/api/core';
import type { AppError, AppInfo } from '@/types/app';
import type {
  SpeechVoice,
  SpeakTextRequest,
  SpeakTextResponse,
  SpeechStatus,
  DetectLanguageResponse,
  DictionaryEntry,
  LookupDictionaryRequest,
} from '@/types/reading';
import type { NormalizedImage, QrResult } from '@/types/media';

function isAppInfo(value: unknown): value is AppInfo {
  if (typeof value !== 'object' || value === null) return false;
  if (!('name' in value) || typeof value.name !== 'string') return false;
  if (!('version' in value) || typeof value.version !== 'string') return false;
  if (
    !('platform' in value) ||
    !['macos', 'windows', 'linux', 'other'].some((platform) => platform === value.platform)
  )
    return false;
  if (
    !('capabilities' in value) ||
    typeof value.capabilities !== 'object' ||
    value.capabilities === null
  ) {
    return false;
  }
  const capabilities = value.capabilities;
  return ['translation', 'capture', 'ocr', 'selection'].every(
    (name) => name in capabilities && typeof Reflect.get(capabilities, name) === 'boolean',
  );
}

function appInfo(value: unknown): AppInfo {
  if (!isAppInfo(value)) throw new Error('本地服务返回了无效的应用信息。');
  return value;
}

function isAppError(value: unknown): value is AppError {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    typeof value.code === 'string' &&
    'message' in value &&
    typeof value.message === 'string'
  );
}

export function errorMessage(error: unknown): string {
  if (isAppError(error)) return error.message;
  if (error instanceof Error) return error.message;
  // Tauri serializes Rust Result<T, String> failures as strings, not JS Errors.
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = error.message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  return '本地服务暂时不可用，请重试。';
}

/** 通过桌面 IPC 读取本地服务状态。 */
async function getAppInfo(): Promise<AppInfo> {
  try {
    if (!isTauri()) throw new Error('请在桌面应用中使用完整功能。');
    return appInfo(await invoke<unknown>('engine', { command: 'get_app_info' }));
  } catch (error) {
    throw new Error(errorMessage(error), { cause: error });
  }
}

export async function invokeDesktop<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (!isTauri()) throw new Error('请在桌面应用中使用完整功能。');
  return invoke<T>(command, args);
}

export const api = {
  getAppInfo,
  testProvider: (provider: unknown, network: unknown) =>
    invokeDesktop('test_provider', { request: { provider, network } }),
  testOcrProvider: (config: unknown, network: unknown) =>
    invokeDesktop('test_ocr_provider', { request: { config, network } }),
  diagnoseNetwork: (network: unknown) =>
    invokeDesktop('diagnose_network', { request: { network } }),
  setLoginItem: (enabled: boolean) => invokeDesktop('set_login_item', { enabled }),
  queryLoginItem: () => invokeDesktop('query_login_item'),
  loadHistoryRecords: () =>
    invokeDesktop<{ version: number; items: unknown[] }>('load_history_records'),
  discoverModels: (provider: unknown, network: unknown) =>
    invokeDesktop<{ ok: boolean; models: string[]; message: string }>('discover_models', {
      request: { provider, network },
    }),
  exportContent: (kind: string) => invokeDesktop<string>('export_content', { kind }),
  importContent: (kind: string, text: string) =>
    invokeDesktop<{ message: string; settings: unknown }>('import_content', { kind, text }),
  saveHistoryRecords: (
    items: unknown[],
    options?: {
      version?: number;
      mode?: 'replace' | 'upsert' | 'clearUnstarred' | 'pruneTtl' | 'setStar' | 'deleteItem';
      retentionDays?: number;
    },
  ) =>
    invokeDesktop<{ version: number; items: unknown[] }>('save_history_records', {
      file: {
        version: options?.version ?? 0,
        items,
        mode: options?.mode ?? 'replace',
        retentionDays: options?.retentionDays,
      },
    }),

  // Reading APIs (EXP-02)
  speechVoices: async (): Promise<SpeechVoice[]> => {
    if (isTauri()) {
      return await invokeDesktop<SpeechVoice[]>('speech_voices');
    }
    throw new Error('请在桌面应用中使用原生语音功能');
  },

  speakText: async (request: SpeakTextRequest): Promise<SpeakTextResponse> => {
    if (isTauri()) {
      return await invokeDesktop<SpeakTextResponse>('speak_text', { request });
    }
    throw new Error('请在桌面应用中使用原生语音合成');
  },

  stopSpeech: async (playbackId?: string): Promise<void> => {
    if (isTauri()) {
      return await invokeDesktop<void>('stop_speech', { playbackId });
    }
    throw new Error('请在桌面应用中使用原生语音功能');
  },

  speechStatus: async (): Promise<SpeechStatus> => {
    if (isTauri()) {
      return await invokeDesktop<SpeechStatus>('speech_status');
    }
    return { speaking: false };
  },

  detectLanguage: async (text: string): Promise<DetectLanguageResponse> => {
    if (isTauri()) {
      return await invokeDesktop<DetectLanguageResponse>('detect_language', { text });
    }
    throw new Error('请在桌面应用中使用原生语种探测');
  },

  isForegroundFullscreen: async (): Promise<boolean> => {
    if (isTauri()) {
      try {
        return await invokeDesktop<boolean>('is_foreground_fullscreen');
      } catch {
        return false;
      }
    }
    return false;
  },

  recognizeImageLayout: async (
    dataUrl: string,
    langs: string[] = [],
  ): Promise<{
    ok: boolean;
    class: string;
    text: string;
    lines: Array<{
      text: string;
      quad: [[number, number], [number, number], [number, number], [number, number]];
      confidence: number;
      paragraphHint?: number;
    }>;
    paragraphs: Array<{
      id: number;
      lineIndices: number[];
      text: string;
      bounds: { x: number; y: number; width: number; height: number };
      orientation: string;
    }>;
    imageWidth: number;
    imageHeight: number;
    error?: string | null;
  }> => {
    return invokeDesktop('recognize_image_layout', { dataUrl, langs });
  },

  translateImageParagraphs: async (request: {
    texts: string[];
    sourceLang?: string;
    targetLang: string;
    instanceId?: string;
    expertId?: string;
    glossaryIds?: string[];
  }): Promise<string[]> => {
    return invokeDesktop<string[]>('translate_image_paragraphs', { request });
  },

  openPinnedImage: async (payload: {
    originalDataUrl: string;
    translatedDataUrl?: string | null;
    translatedText: string;
    sourceText: string;
    width: number;
    height: number;
  }): Promise<string> => {
    return invokeDesktop<string>('open_pinned_image', { payload });
  },

  lookupDictionary: async (request: LookupDictionaryRequest): Promise<DictionaryEntry[]> => {
    if (isTauri()) {
      return await invokeDesktop<DictionaryEntry[]>('lookup_dictionary', { request });
    }
    throw new Error('请在桌面应用中使用原生词典功能');
  },

  openReadingLink: async (url: string): Promise<void> => {
    if (isTauri()) {
      return await invokeDesktop<void>('open_reading_link', { url });
    }
    throw new Error('请在桌面应用中使用原生系统浏览器打开链接');
  },

  // Media APIs (EXP-02)
  pickImportImages: async (): Promise<NormalizedImage[]> => {
    if (isTauri()) {
      return await invokeDesktop<NormalizedImage[]>('pick_import_images');
    }
    throw new Error('请在桌面应用中使用图片选择器');
  },

  normalizeImportImage: async (dataUrl: string): Promise<NormalizedImage> => {
    if (isTauri()) {
      return await invokeDesktop<NormalizedImage>('normalize_import_image', { dataUrl });
    }
    if (!dataUrl || !dataUrl.startsWith('data:image/')) {
      throw new Error('图片数据格式无效');
    }
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const width = img.naturalWidth;
        const height = img.naturalHeight;
        if (width === 0 || height === 0) {
          return reject(new Error('图片尺寸无效'));
        }
        if (width * height > 40_000_000) {
          return reject(new Error('图片分辨率超限（最大支持 4000 万像素）'));
        }
        resolve({
          imageDataUrl: dataUrl,
          width,
          height,
          mimeType: 'image/png',
        });
      };
      img.onerror = () => reject(new Error('图片解码失败，请确认图片格式受支持'));
      img.src = dataUrl;
    });
  },

  readClipboardImage: async (): Promise<NormalizedImage> => {
    if (isTauri()) {
      return await invokeDesktop<NormalizedImage>('read_clipboard_image');
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.read) {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        for (const type of item.types) {
          if (type.startsWith('image/')) {
            const blob = await item.getType(type);
            const dataUrl = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result as string);
              reader.onerror = reject;
              reader.readAsDataURL(blob);
            });
            return api.normalizeImportImage(dataUrl);
          }
        }
      }
    }
    throw new Error('剪贴板中未检测到图片内容');
  },

  readClipboardText: async (): Promise<string> => {
    if (isTauri()) {
      return await invokeDesktop<string>('read_clipboard_text');
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
      return await navigator.clipboard.readText();
    }
    return '';
  },

  writeClipboardText: async (text: string): Promise<void> => {
    if (isTauri()) {
      return await invokeDesktop<void>('write_clipboard_text', { text });
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    }
  },

  recognizeQr: async (imageDataUrl: string): Promise<QrResult> => {
    if (isTauri()) {
      return await invokeDesktop<QrResult>('recognize_qr', { imageDataUrl });
    }
    throw new Error('当前浏览器环境不支持原生二维码识别');
  },

  prepareImportOcrTask: async (
    instanceId?: string,
  ): Promise<{
    sessionId: number;
    requestId: number;
    instanceId: string;
    provider: string;
    configRevision: string;
    safeEndpoint: string;
  }> => {
    if (isTauri()) {
      return await invokeDesktop('prepare_import_ocr_task', { instanceId });
    }
    const id = Date.now();
    return {
      sessionId: id,
      requestId: id,
      instanceId: instanceId || 'browser-native',
      provider: 'local-native',
      configRevision: 'browser-rev',
      safeEndpoint: '本地系统内置 OCR (离线)',
    };
  },

  captureScreenRegion: async (params: {
    monitorId?: number;
    x: number;
    y: number;
    width: number;
    height: number;
  }): Promise<{ dataUrl: string; width: number; height: number }> => {
    if (isTauri()) {
      return await invokeDesktop('capture_screen_region', params);
    }
    throw new Error('当前环境不支持屏幕区域重新采集');
  },

  cancelSingleOcr: async (params: {
    sessionId: number;
    requestId: number;
    runId: number;
  }): Promise<void> => {
    if (isTauri()) {
      return await invokeDesktop<void>('cancel_single_ocr', params);
    }
  },

  recognizeImage: async (params: {
    dataUrl: string;
    langs?: string[];
    sessionId?: number;
    requestId?: number;
    runId?: number;
    intent?: 'ocr' | 'formula';
    provider?: string;
    instanceId?: string;
    confirmUpload?: boolean;
    configRevision?: string;
  }): Promise<{
    sessionId: number;
    requestId: number;
    runId: number;
    intent: string;
    ok: boolean;
    class: string;
    text: string;
    error?: string;
    source: string;
  }> => {
    if (isTauri()) {
      return await invokeDesktop('recognize_image', params);
    }
    throw new Error('请在桌面应用中使用原生 OCR 功能');
  },

  exportBackupArchive: (includeHistory: boolean) =>
    invokeDesktop<import('@/types/data').BackupExportResult>('export_backup_archive', {
      includeHistory,
    }),
  inspectBackupArchive: () =>
    invokeDesktop<import('@/types/data').BackupInspectResult>('inspect_backup_archive'),
  applyBackupArchive: (path: string) =>
    invokeDesktop<import('@/types/data').BackupRestoreResult>('apply_backup_archive', { path }),
  testWebdav: (config: import('@/types/data').WebDavConfig) =>
    invokeDesktop<import('@/types/data').WebDavStatus>('test_webdav', { config }),
  syncWebdav: (
    config: import('@/types/data').WebDavConfig,
    direction: 'upload' | 'download',
    confirmOverwrite?: boolean,
    expectedCreatedAt?: string,
    expectedEtag?: string,
  ) =>
    invokeDesktop<import('@/types/data').WebDavStatus>('sync_webdav', {
      config,
      direction,
      confirmOverwrite: confirmOverwrite ?? false,
      expectedCreatedAt,
      expectedEtag,
    }),
  inspectWebdav: (config: import('@/types/data').WebDavConfig) =>
    invokeDesktop<import('@/types/data').WebDavInspectResult>('inspect_webdav', { config }),
  getTranslationCacheStatus: () =>
    invokeDesktop<import('@/types/data').TranslationCacheStatus>('get_translation_cache_status'),
  setTranslationCache: (config: import('@/types/data').TranslationCacheConfig) =>
    invokeDesktop<import('@/types/data').TranslationCacheStatus>('set_translation_cache', {
      config,
    }),
  clearTranslationCache: () =>
    invokeDesktop<import('@/types/data').TranslationCacheStatus>('clear_translation_cache'),
  getExternalApi: () =>
    invokeDesktop<import('@/types/data').ExternalApiStatus>('get_external_api_status'),
  setExternalApi: (enabled: boolean) =>
    invokeDesktop<import('@/types/data').ExternalApiStatus>('set_external_api', { enabled }),
  rotateExternalApiToken: () =>
    invokeDesktop<import('@/types/data').ExternalApiStatus>('rotate_external_api_token'),
  getMcpStatus: () => invokeDesktop<import('@/types/data').McpStatus>('get_mcp_status'),
  setMcpConfig: (config: { enabled: boolean; rateLimitPerMinute?: number }) =>
    invokeDesktop<import('@/types/data').McpStatus>('set_mcp_config', {
      enabled: config.enabled,
      rateLimitPerMinute: config.rateLimitPerMinute,
    }),
  exportVocabAnki: (
    config: import('@/types/vocab').AnkiExportConfig,
    items: import('@/types/vocab').VocabItem[],
  ) =>
    invokeDesktop<import('@/types/vocab').VocabExportReport>('export_vocab_anki', {
      config,
      items,
    }),
  exportVocabEudic: (
    config: import('@/types/vocab').EudicExportConfig,
    items: import('@/types/vocab').VocabItem[],
  ) =>
    invokeDesktop<import('@/types/vocab').VocabExportReport>('export_vocab_eudic', {
      config,
      items,
    }),
};
