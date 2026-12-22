// @vitest-environment node
import revisionFixture from './fixtures/ocr-config-revision.json';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  maskOcrEndpoint,
  validateCustomHttpBody,
  validateOcrEndpoint,
  validateOcrHeadersJson,
  validateOcrTimeout,
  validateResponsePath,
} from '../src/session/ocrValidation';
import {
  createOcrTaskSnapshot,
  maskOcrConfig,
  ocrCapturedEndpoint,
  ocrConfigRevision,
  resolveOcrExecutor,
} from '../src/session/ocrTask';
import {
  LOCAL_OCR_PACKS,
  isLocalOcrPackAvailable,
  isLocalOcrPackKnown,
  langTagMatches,
  normalizeLanguageFamily,
  packAvailableOnEngine,
  visionLangsForPack,
} from '../src/session/ocrLangs';
import {
  buildImportOcrArgs,
  isFormulaSupported,
  recognizeImportFragment,
  resetImportOcrIdsForTest,
} from '../src/session/importOcr';
import { api } from '../src/services/client';
import type {
  CustomHttpOcrConfig,
  LocalNativeOcrConfig,
  OcrConfig,
  OpenAiVisionOcrConfig,
  TencentCloudOcrConfig,
} from '../src/types/ui';

describe('OCR Configuration Validation', () => {
  describe('validateOcrEndpoint', () => {
    it('accepts valid https and http localhost endpoints', () => {
      expect(validateOcrEndpoint('https://api.openai.com/v1/chat/completions')).toEqual({
        valid: true,
      });
      expect(validateOcrEndpoint('http://localhost:8000/v1/ocr')).toEqual({ valid: true });
      expect(validateOcrEndpoint('http://127.0.0.1:11434/api/generate')).toEqual({ valid: true });
    });

    it('rejects empty or missing protocol URLs', () => {
      expect(validateOcrEndpoint('')).toEqual({ valid: false, error: '请求地址不能为空' });
      expect(validateOcrEndpoint('api.openai.com/v1/ocr')).toEqual({
        valid: false,
        error: '请求地址必须以 http:// 或 https:// 开头',
      });
      expect(validateOcrEndpoint('ftp://127.0.0.1/ocr')).toEqual({
        valid: false,
        error: '请求地址必须以 http:// 或 https:// 开头',
      });
    });

    it('rejects URLs with embedded username or password to prevent credential leakage', () => {
      expect(validateOcrEndpoint('http://admin:secret@localhost:8000/ocr')).toEqual({
        valid: false,
        error: '禁止在 URL 中内嵌用户名或密码，认证凭据请通过 API Key 或请求头传递',
      });
    });

    it('rejects URLs with query parameters to avoid logging credentials in logs', () => {
      expect(validateOcrEndpoint('https://api.example.com/ocr?token=secret123')).toEqual({
        valid: false,
        error: 'URL 不得包含查询参数 (?)，请将参数置于请求体或请求头',
      });
    });

    it('rejects URLs with fragment identifiers', () => {
      expect(validateOcrEndpoint('https://api.example.com/ocr#section1')).toEqual({
        valid: false,
        error: '禁止在 URL 中包含 URL fragment (#)',
      });
    });
  });

  describe('validateOcrHeadersJson', () => {
    it('allows empty string or whitespace (optional headers)', () => {
      expect(validateOcrHeadersJson('')).toEqual({ valid: true });
      expect(validateOcrHeadersJson('   ')).toEqual({ valid: true });
    });

    it('accepts valid JSON key-value pairs where both keys and values are strings', () => {
      const valid = JSON.stringify({
        Authorization: 'Bearer test-token',
        'X-Custom-Header': 'custom-val',
      });
      expect(validateOcrHeadersJson(valid)).toEqual({ valid: true });
    });

    it('rejects invalid JSON syntax', () => {
      expect(validateOcrHeadersJson('{ invalid-json }')).toEqual({
        valid: false,
        error: '自定义请求头必须是合法的 JSON 格式',
      });
    });

    it('rejects non-object JSON values such as arrays or primitives', () => {
      expect(validateOcrHeadersJson('["Authorization", "token"]')).toEqual({
        valid: false,
        error: '自定义请求头必须是 JSON 对象 (键值对)',
      });
      expect(validateOcrHeadersJson('"just-a-string"')).toEqual({
        valid: false,
        error: '自定义请求头必须是 JSON 对象 (键值对)',
      });
    });

    it('rejects headers where values are not strings', () => {
      expect(validateOcrHeadersJson('{"timeout": 5000}')).toEqual({
        valid: false,
        error: '请求头【timeout】的值必须为字符串',
      });
    });

    it('rejects forbidden Host and Content-Length headers', () => {
      expect(validateOcrHeadersJson('{"Host": "malicious.com"}')).toEqual({
        valid: false,
        error: '禁止自定义受保护的 Host 请求头',
      });
      expect(validateOcrHeadersJson('{"content-length": "1024"}')).toEqual({
        valid: false,
        error: '禁止自定义受保护的 Content-Length 请求头',
      });
    });

    it('rejects explicit Content-Type in multipart mode', () => {
      expect(
        validateOcrHeadersJson('{"Content-Type": "multipart/form-data"}', 'multipart'),
      ).toEqual({
        valid: false,
        error: '请求格式由应用设置，请移除此传输请求头',
      });
    });
  });

  describe('validateCustomHttpBody', () => {
    it('validates JSON body template with supported image placeholders', () => {
      const template = JSON.stringify({ image: '{{image_base64}}', lang: '{{language}}' });
      expect(validateCustomHttpBody('json', template, 'file')).toEqual({ valid: true });
    });

    it('rejects JSON body template without any image placeholder', () => {
      const template = JSON.stringify({ lang: '{{language}}', text: 'dummy' });
      expect(validateCustomHttpBody('json', template, 'file')).toEqual({
        valid: false,
        error: 'JSON 模式请求体必须包含至少一个图片占位符 ({{image_base64}} 或 {{image_data_url}})',
      });
    });

    it('rejects unknown template variables', () => {
      const template = JSON.stringify({ image: '{{image_base64}}', unknown: '{{eval_code}}' });
      expect(validateCustomHttpBody('json', template, 'file')).toEqual({
        valid: false,
        error:
          '未知变量: {{eval_code}}，仅支持 {{image_base64}}、{{image_data_url}}、{{language}}、{{intent}}、{{formula_mode}}',
      });
    });

    it('validates multipart mode with valid imageField and simple extra fields', () => {
      const extraFields = JSON.stringify({
        type: 'ocr',
        maxWords: 100,
        detectDirection: true,
      });
      expect(validateCustomHttpBody('multipart', extraFields, 'file')).toEqual({ valid: true });
    });

    it('rejects multipart mode if imageField is empty', () => {
      expect(validateCustomHttpBody('multipart', '{}', '')).toEqual({
        valid: false,
        error: '必须指定图片表单字段名称 (imageField)',
      });
    });

    it('rejects multipart mode if extra field conflicts with imageField name', () => {
      expect(
        validateCustomHttpBody('multipart', JSON.stringify({ file: 'extra-val' }), 'file'),
      ).toEqual({
        valid: false,
        error: '额外表单字段【file】不能与图片字段同名',
      });
    });

    it('rejects multipart extra fields with nested objects or arrays', () => {
      expect(
        validateCustomHttpBody('multipart', JSON.stringify({ options: { key: 'val' } }), 'file'),
      ).toEqual({
        valid: false,
        error: '额外表单字段【options】仅支持简单字符串、数字或布尔值',
      });
    });
  });

  describe('validateResponsePath', () => {
    it('accepts dot notation, array indices, wildcard selector and optional leading $', () => {
      expect(validateResponsePath('text')).toEqual({ valid: true });
      expect(validateResponsePath('data.text')).toEqual({ valid: true });
      expect(validateResponsePath('$.data[0].text')).toEqual({ valid: true });
      expect(validateResponsePath('words_result[*].words')).toEqual({ valid: true });
      expect(validateResponsePath('choices[0].message.content')).toEqual({ valid: true });
    });

    it('rejects empty response paths', () => {
      expect(validateResponsePath('')).toEqual({ valid: false, error: '响应路径不能为空' });
    });

    it('rejects arbitrary scripts, complex filters, spaces or invalid characters', () => {
      expect(validateResponsePath('data.text; eval()')).toEqual({
        valid: false,
        error:
          '响应路径仅支持受限字段与数组选择器 (例如: data.text, $.data[0].text, words_result[*].words)',
      });
      expect(validateResponsePath('data[?(@.id>1)]')).toEqual({
        valid: false,
        error:
          '响应路径仅支持受限字段与数组选择器 (例如: data.text, $.data[0].text, words_result[*].words)',
      });
    });
  });

  describe('validateOcrTimeout', () => {
    it('enforces 1000..30000ms for tencent-cloud', () => {
      expect(validateOcrTimeout(8000, 'baidu-ocr')).toEqual({ valid: true });
      expect(validateOcrTimeout(500, 'baidu-ocr')).toEqual({
        valid: false,
        error: '超时时间需在 1000ms ~ 30000ms 之间',
      });
      expect(validateOcrTimeout(8000, 'tencent-cloud')).toEqual({ valid: true });
      expect(validateOcrTimeout(500, 'tencent-cloud')).toEqual({
        valid: false,
        error: '超时时间需在 1000ms ~ 30000ms 之间',
      });
      expect(validateOcrTimeout(40000, 'tencent-cloud')).toEqual({
        valid: false,
        error: '超时时间需在 1000ms ~ 30000ms 之间',
      });
    });

    it('enforces 1000..120000ms for openai-vision and custom-http', () => {
      expect(validateOcrTimeout(30000, 'openai-vision')).toEqual({ valid: true });
      expect(validateOcrTimeout(120000, 'custom-http')).toEqual({ valid: true });
      expect(validateOcrTimeout(500, 'openai-vision')).toEqual({
        valid: false,
        error: '超时时间需在 1000ms ~ 120000ms 之间',
      });
      expect(validateOcrTimeout(150000, 'custom-http')).toEqual({
        valid: false,
        error: '超时时间需在 1000ms ~ 120000ms 之间',
      });
    });
  });

  describe('maskOcrEndpoint', () => {
    it('formats endpoints safely without leaking sensitive information', () => {
      expect(maskOcrEndpoint('http://localhost:8000/v1/ocr')).toBe('http://localhost:8000/v1/ocr');
      expect(maskOcrEndpoint('https://api.openai.com/v1/chat/completions')).toBe(
        'https://api.openai.com/v1/chat/completions',
      );
    });
  });
});

describe('OCR Task, Session and Integration Helpers', () => {
  const localConfig: LocalNativeOcrConfig = {
    id: 'local-native',
    type: 'local-native',
    name: '设备端原生离线 OCR (内置)',
    enabled: true,
    status: 'ready',
    isBuiltin: true,
    engineName: 'macOS Vision',
    installedLanguages: ['zh-Hans', 'en'],
  };

  const tencentConfig: TencentCloudOcrConfig = {
    id: 'cloud-tencent',
    type: 'tencent-cloud',
    name: '腾讯云 OCR',
    enabled: true,
    status: 'ready',
    secretId: 'AKIDtest12345678',
    secretKey: 'mockSecretKey',
    apiType: 'general-accurate',
    region: 'ap-guangzhou',
    endpoint: 'ocr.tencentcloudapi.com',
    timeoutMs: 8000,
  };

  const visionConfig: OpenAiVisionOcrConfig = {
    id: 'ocr-vision-1',
    type: 'openai-vision',
    name: 'GPT-4o 视觉识别',
    enabled: true,
    status: 'ready',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    apiKey: 'sk-proj-testkey12345',
    headersJson: '{"X-Org": "org-test"}',
    model: 'gpt-4o-mini',
    prompt: '识别图片中的文字',
    timeoutMs: 30000,
  };

  const customHttpConfig: CustomHttpOcrConfig = {
    id: 'ocr-http-1',
    type: 'custom-http',
    name: '自建 PaddleOCR 服务',
    enabled: true,
    status: 'ready',
    endpoint: 'http://localhost:8000/predict',
    apiKey: '',
    headersJson: '',
    bodyFormat: 'json',
    bodyTemplate: '{"image": "{{image_base64}}"}',
    imageField: 'file',
    responsePath: 'data.text',
    textJoiner: '\n',
    timeoutMs: 30000,
  };

  const allConfigs: OcrConfig[] = [localConfig, tencentConfig, visionConfig, customHttpConfig];

  it('masks configs correctly without leaking headers or API keys', () => {
    expect(maskOcrConfig(localConfig)).toContain('macOS Vision · 本地离线 · 无云端凭据');
    expect(maskOcrConfig(tencentConfig)).toContain('AKID••••');
    const visionMasked = maskOcrConfig(visionConfig);
    expect(visionMasked).toContain('Chat Completions · gpt-4o-mini · 已配置密钥');
    expect(visionMasked).not.toContain('sk-proj');
    expect(visionMasked).not.toContain('X-Org');

    const httpMasked = maskOcrConfig(customHttpConfig);
    expect(httpMasked).toContain('JSON 载荷 · 无认证');
    expect(httpMasked).not.toContain('predict');
  });

  it('captures endpoint correctly for remote and custom instances', () => {
    expect(ocrCapturedEndpoint(localConfig)).toBe('');
    expect(ocrCapturedEndpoint(tencentConfig)).toBe('ocr.tencentcloudapi.com');
    expect(ocrCapturedEndpoint(visionConfig)).toBe('https://api.openai.com/v1/chat/completions');
    expect(ocrCapturedEndpoint(customHttpConfig)).toBe('http://localhost:8000/predict');
  });

  it('resolves OCR executor matching cloud engine for any remote/custom instances', () => {
    const resVision = resolveOcrExecutor({
      configs: allConfigs,
      engine: 'cloud',
      defaultInstanceId: 'ocr-vision-1',
    });
    expect(resVision.ok).toBe(true);
    if (resVision.ok) expect(resVision.config.id).toBe('ocr-vision-1');

    const resHttp = resolveOcrExecutor({
      configs: allConfigs,
      engine: 'cloud',
      defaultInstanceId: 'ocr-http-1',
    });
    expect(resHttp.ok).toBe(true);
    if (resHttp.ok) expect(resHttp.config.id).toBe('ocr-http-1');

    const disabledConfigs: OcrConfig[] = allConfigs.map((c) =>
      c.id === 'ocr-http-1' ? { ...c, enabled: false } : c,
    );
    const resFallback = resolveOcrExecutor({
      configs: disabledConfigs,
      engine: 'cloud',
      defaultInstanceId: 'ocr-http-1',
    });
    expect(resFallback.ok).toBe(true);
    if (resFallback.ok) {
      expect(resFallback.config.id).not.toBe('ocr-http-1');
      expect(resFallback.config.type).not.toBe('local-native');
    }
  });

  it('fails closed when all matching cloud instances are disabled', () => {
    const onlyLocal = allConfigs.map((c) =>
      c.type !== 'local-native' ? { ...c, enabled: false } : c,
    );
    const res = resolveOcrExecutor({
      configs: onlyLocal,
      engine: 'cloud',
      defaultInstanceId: 'ocr-http-1',
    });
    expect(res.ok).toBe(false);
  });

  it('creates task snapshot preserving exact instanceType for custom OCR services', () => {
    const snapshotVision = createOcrTaskSnapshot({
      configs: allConfigs,
      defaultInstanceId: 'ocr-vision-1',
    });
    expect(snapshotVision.instanceType).toBe('openai-vision');
    expect(snapshotVision.capturedEndpoint).toBe('https://api.openai.com/v1/chat/completions');

    const snapshotHttp = createOcrTaskSnapshot({
      configs: allConfigs,
      defaultInstanceId: 'ocr-http-1',
      boundInstance: {
        instanceId: 'ocr-http-1',
        instanceName: '自建 PaddleOCR 服务',
        instanceType: 'custom-http',
        maskedConfig: maskOcrConfig(customHttpConfig),
        capturedEndpoint: ocrCapturedEndpoint(customHttpConfig),
      },
    });
    expect(snapshotHttp.instanceType).toBe('custom-http');
    expect(snapshotHttp.capturedEndpoint).toBe('http://localhost:8000/predict');
  });

  it('considers remote/custom instances independent of local language pack installations', () => {
    expect(packAvailableOnEngine('ja', [], 'openai-vision')).toBe(true);
    expect(packAvailableOnEngine('ja', [], 'custom-http')).toBe(true);
    expect(packAvailableOnEngine('ja', [], 'tencent-cloud')).toBe(true);
    expect(packAvailableOnEngine('ja', [], 'baidu-ocr')).toBe(true);
    expect(packAvailableOnEngine('ja', ['en-US'], 'local-native')).toBe(false);
  });

  it('requires installed languages for every local OCR pack', () => {
    expect(packAvailableOnEngine('en', [], 'local-native')).toBe(false);
    expect(packAvailableOnEngine('zh-en', undefined, 'local-native')).toBe(false);
    expect(packAvailableOnEngine('zh-en', ['zh-Hans-CN', 'en-US'], 'local-native')).toBe(true);
    expect(packAvailableOnEngine('zh-hant', ['zh-Hant-TW'], 'local-native')).toBe(true);
    expect(packAvailableOnEngine('zh-en', ['zh-Hant-TW', 'en-US'], 'local-native')).toBe(false);
    expect(packAvailableOnEngine('zh-hant', ['zh-Hans-CN'], 'local-native')).toBe(false);
  });

  it('matches the Rust execution configuration digest and detects credential changes', async () => {
    const config = revisionFixture.config as CustomHttpOcrConfig;
    expect(await ocrConfigRevision(config)).toBe(revisionFixture.sha256);
    expect(await ocrConfigRevision({ ...config, apiKey: 'changed-key' })).not.toBe(
      revisionFixture.sha256,
    );
    expect(await ocrConfigRevision({ ...config, headersJson: '{}' })).not.toBe(
      revisionFixture.sha256,
    );
  });

  it('reports request-header authentication without displaying its contents', () => {
    const config = revisionFixture.config as CustomHttpOcrConfig;
    expect(maskOcrConfig({ ...config, apiKey: '' })).toContain('已配置请求头');
    expect(maskOcrConfig({ ...config, apiKey: '' })).not.toContain('fake-header');
  });
});

describe('importOcr module', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetImportOcrIdsForTest(100_000);
  });

  describe('isFormulaSupported', () => {
    it('在 OCR 配置未提供或为空时返回 false', () => {
      expect(isFormulaSupported(undefined)).toBe(false);
      expect(isFormulaSupported(null)).toBe(false);
    });

    it('默认本地 native OCR 配置没有公式能力时返回 false', () => {
      const localConfig = {
        id: 'local-1',
        type: 'local-native',
        name: '本地离线识别',
        enabled: true,
        status: 'ready' as const,
        isBuiltin: true as const,
        engineName: 'Apple Vision',
        installedLanguages: ['zh-Hans', 'en-US'],
      };
      expect(isFormulaSupported(localConfig)).toBe(false);
    });

    it('普通云端 OCR 配置没有专用公式标识时返回 false', () => {
      const cloudConfig = {
        id: 'cloud-tencent-1',
        type: 'tencent-cloud',
        name: '腾讯云 OCR',
        enabled: true,
        status: 'ready' as const,
      };
      expect(isFormulaSupported(cloudConfig)).toBe(false);
    });

    it('only a configured formula executor advertises formula support', () => {
      expect(isFormulaSupported({ type: 'openai-vision', formulaSupported: true })).toBe(true);
      expect(isFormulaSupported({ type: 'custom-http', formulaSupported: true })).toBe(true);
      expect(isFormulaSupported({ type: 'local-native', formulaSupported: true })).toBe(false);
      expect(isFormulaSupported({ type: 'tencent-cloud', formulaSupported: true })).toBe(false);
      expect(isFormulaSupported({ formulaSupported: true })).toBe(false);
    });
  });

  describe('buildImportOcrArgs', () => {
    it('为本地 native OCR 构建参数，provider 为 local-native，instanceId 为空', () => {
      const args = buildImportOcrArgs({
        fragment: { imageDataUrl: 'data:image/png;base64,localimg' },
        ocrConfig: { id: 'local-native-default', type: 'local-native', name: '本地 OCR' },
        langs: ['zh-Hans', 'en-US'],
      });

      expect(args.dataUrl).toBe('data:image/png;base64,localimg');
      expect(args.provider).toBe('local-native');
      expect(args.instanceId).toBe('');
      expect(args.confirmUpload).toBe(true);
      expect(args.sessionId).toBeGreaterThanOrEqual(100_000);
      expect(args.requestId).toBeGreaterThan(0);
      expect(args.runId).toBeGreaterThan(0);
    });

    it('为远程 OCR 构建参数，将 provider 和 instanceId 准确传入', () => {
      const args = buildImportOcrArgs({
        fragment: {
          imageDataUrl: 'data:image/png;base64,remoteimg',
          sessionId: 1000000001,
          requestId: 1000000001,
          runId: 1,
        },
        ocrConfig: { id: 'ocr-openai-v1', type: 'openai-vision', name: 'OpenAI Vision OCR' },
      });

      expect(args.provider).toBe('openai-vision');
      expect(args.instanceId).toBe('ocr-openai-v1');
      expect(args.confirmUpload).toBe(false);
    });

    it('连续调用生成独立的 session/request/run ID，不复用上次 ID', () => {
      const args1 = buildImportOcrArgs({
        fragment: { imageDataUrl: 'data:image/png;base64,img1' },
      });
      const args2 = buildImportOcrArgs({
        fragment: { imageDataUrl: 'data:image/png;base64,img2' },
      });

      expect(args1.sessionId).not.toBe(args2.sessionId);
      expect(args1.requestId).not.toBe(args2.requestId);
      expect(args1.runId).not.toBe(args2.runId);
    });
  });

  describe('recognizeImportFragment', () => {
    it('调用 recognize_image 并在 ok 为 true 时成功返回 text，禁止写入样例句子，禁止调用 testOcrProvider', async () => {
      const testOcrProviderSpy = vi.spyOn(api, 'testOcrProvider');
      const invoker = vi.fn().mockResolvedValue({
        ok: true,
        text: '真实图片识别内容 456',
        class: 'ok',
      });

      const text = await recognizeImportFragment(
        {
          fragment: { imageDataUrl: 'data:image/png;base64,testdata' },
          ocrConfig: { id: 'local-native', type: 'local-native' },
        },
        invoker,
      );

      expect(invoker).toHaveBeenCalledTimes(1);
      const [cmd, payload] = invoker.mock.calls[0]!;
      expect(cmd).toBe('recognize_image');
      expect(payload).toMatchObject({
        dataUrl: 'data:image/png;base64,testdata',
        provider: 'local-native',
        confirmUpload: true,
      });
      expect(text).toBe('真实图片识别内容 456');
      expect(testOcrProviderSpy).not.toHaveBeenCalled();
    });

    it('当 ok 为 false 时抛出 error，附带后端返回的错误信息', async () => {
      const invoker = vi.fn().mockResolvedValue({
        ok: false,
        error: '远程服务密钥无效或欠费',
      });

      await expect(
        recognizeImportFragment(
          {
            fragment: {
              imageDataUrl: 'data:image/png;base64,badkey',
              sessionId: 1000000001,
              requestId: 1000000001,
              runId: 1,
            },
            confirmUpload: true,
            ocrConfig: { id: 'cloud-err', type: 'tencent-cloud' },
          },
          invoker,
        ),
      ).rejects.toThrow('远程服务密钥无效或欠费');
    });

    it('当底层 invoker 抛出网络或服务异常时直接向上抛出', async () => {
      const invoker = vi.fn().mockRejectedValue(new Error('Tauri IPC 崩溃'));

      await expect(
        recognizeImportFragment(
          {
            fragment: { imageDataUrl: 'data:image/png;base64,panic' },
          },
          invoker,
        ),
      ).rejects.toThrow('Tauri IPC 崩溃');
    });
  });
});

describe('Windows OCR 语言模型与前端契约测试', () => {
  describe('本地语言包定义与感知 (LOCAL_OCR_PACKS & visionLangsForPack)', () => {
    it('正确识别已知与未知包', () => {
      expect(isLocalOcrPackKnown('zh-en')).toBe(true);
      expect(isLocalOcrPackKnown('en')).toBe(true);
      expect(isLocalOcrPackKnown('ja')).toBe(true);
      expect(isLocalOcrPackKnown('ko')).toBe(true);
      expect(isLocalOcrPackKnown('zh-hant')).toBe(true);
      expect(isLocalOcrPackKnown('unknown')).toBe(false);
      expect(isLocalOcrPackKnown(undefined)).toBe(false);
    });

    it('返回指定包的对应 BCP-47 视觉语言清单', () => {
      expect(visionLangsForPack('zh-en')).toEqual(['zh-Hans', 'en-US']);
      expect(visionLangsForPack('en')).toEqual(['en-US']);
      expect(visionLangsForPack('ja')).toEqual(['ja-JP']);
      expect(visionLangsForPack('ko')).toEqual(['ko-KR']);
      expect(visionLangsForPack('zh-hant')).toEqual(['zh-Hant']);
      expect(visionLangsForPack('unknown')).toEqual(['zh-Hans', 'en-US']);
    });
  });

  describe('规范化语言家族与模型映射 (normalizeLanguageFamily)', () => {
    it('正确将 Tesseract 模型 ID 映射至语言家族', () => {
      expect(normalizeLanguageFamily('chi_sim')).toBe('zh-Hans');
      expect(normalizeLanguageFamily('chi-sim')).toBe('zh-Hans');
      expect(normalizeLanguageFamily('chi_tra')).toBe('zh-Hant');
      expect(normalizeLanguageFamily('chi-tra')).toBe('zh-Hant');
      expect(normalizeLanguageFamily('eng')).toBe('en');
      expect(normalizeLanguageFamily('jpn')).toBe('ja');
      expect(normalizeLanguageFamily('kor')).toBe('ko');
    });

    it('正确将 BCP-47 标签映射至语言家族', () => {
      expect(normalizeLanguageFamily('zh-Hans')).toBe('zh-Hans');
      expect(normalizeLanguageFamily('zh-CN')).toBe('zh-Hans');
      expect(normalizeLanguageFamily('zh-Hans-CN')).toBe('zh-Hans');
      expect(normalizeLanguageFamily('zh-Hant')).toBe('zh-Hant');
      expect(normalizeLanguageFamily('zh-TW')).toBe('zh-Hant');
      expect(normalizeLanguageFamily('zh-HK')).toBe('zh-Hant');
      expect(normalizeLanguageFamily('en-US')).toBe('en');
      expect(normalizeLanguageFamily('en-GB')).toBe('en');
      expect(normalizeLanguageFamily('ja-JP')).toBe('ja');
      expect(normalizeLanguageFamily('ko-KR')).toBe('ko');
    });

    it('对未知语言返回 null，不虚构支持', () => {
      expect(normalizeLanguageFamily('fra')).toBe(null);
      expect(normalizeLanguageFamily('')).toBe(null);
      expect(normalizeLanguageFamily('   ')).toBe(null);
    });
  });

  describe('语言标签匹配 (langTagMatches)', () => {
    it('Tesseract 模型与 BCP-47 标签精确对齐', () => {
      expect(langTagMatches('zh-Hans', 'chi_sim')).toBe(true);
      expect(langTagMatches('zh-Hant', 'chi_tra')).toBe(true);
      expect(langTagMatches('en-US', 'eng')).toBe(true);
      expect(langTagMatches('ja-JP', 'jpn')).toBe(true);
      expect(langTagMatches('ko-KR', 'kor')).toBe(true);
    });

    it('严格区分简体中文与繁体中文，禁止跨语言混淆', () => {
      expect(langTagMatches('zh-Hans', 'chi_tra')).toBe(false);
      expect(langTagMatches('zh-Hant', 'chi_sim')).toBe(false);
      expect(langTagMatches('zh-Hans', 'zh-Hant')).toBe(false);
      expect(langTagMatches('zh-Hant', 'zh-Hans')).toBe(false);
    });

    it('macOS 原生 BCP-47 标签回归兼容', () => {
      expect(langTagMatches('zh-Hans', 'zh-Hans-CN')).toBe(true);
      expect(langTagMatches('zh-Hant', 'zh-Hant-TW')).toBe(true);
      expect(langTagMatches('en-US', 'en-US')).toBe(true);
      expect(langTagMatches('ja-JP', 'ja-JP')).toBe(true);
      expect(langTagMatches('ko-KR', 'ko-KR')).toBe(true);
    });
  });

  describe('本地语言包可用性判断 (isLocalOcrPackAvailable)', () => {
    it('空资源或未安装模型时严格判定为不可用', () => {
      expect(isLocalOcrPackAvailable('zh-en', [])).toBe(false);
      expect(isLocalOcrPackAvailable('zh-en', undefined)).toBe(false);
      expect(isLocalOcrPackAvailable('en', [])).toBe(false);
      expect(isLocalOcrPackAvailable('ja', [])).toBe(false);
      expect(isLocalOcrPackAvailable('ko', [])).toBe(false);
      expect(isLocalOcrPackAvailable('zh-hant', [])).toBe(false);
      expect(isLocalOcrPackAvailable('non-existent', ['eng', 'chi_sim'])).toBe(false);
    });

    it('仅安装 eng 模型：仅英文包可用，中英混合及其他包不可用', () => {
      const installed = ['eng'];
      expect(isLocalOcrPackAvailable('en', installed)).toBe(true);
      expect(isLocalOcrPackAvailable('zh-en', installed)).toBe(false);
      expect(isLocalOcrPackAvailable('zh-hant', installed)).toBe(false);
      expect(isLocalOcrPackAvailable('ja', installed)).toBe(false);
      expect(isLocalOcrPackAvailable('ko', installed)).toBe(false);
    });

    it('仅安装 chi_sim 模型：中英混合不可用（缺少 eng），仅英文不可用', () => {
      const installed = ['chi_sim'];
      expect(isLocalOcrPackAvailable('zh-en', installed)).toBe(false);
      expect(isLocalOcrPackAvailable('en', installed)).toBe(false);
      expect(isLocalOcrPackAvailable('zh-hant', installed)).toBe(false);
    });

    it('安装 chi_sim 与 eng 双模型：中英混合与仅英文均可用，繁体/日/韩不可用', () => {
      const installed = ['chi_sim', 'eng'];
      expect(isLocalOcrPackAvailable('zh-en', installed)).toBe(true);
      expect(isLocalOcrPackAvailable('en', installed)).toBe(true);
      expect(isLocalOcrPackAvailable('zh-hant', installed)).toBe(false);
      expect(isLocalOcrPackAvailable('ja', installed)).toBe(false);
      expect(isLocalOcrPackAvailable('ko', installed)).toBe(false);
    });

    it('简繁中文模型区分：chi_tra 仅支持繁体中文，不支持中英混合或简体', () => {
      const installed = ['chi_tra', 'eng'];
      expect(isLocalOcrPackAvailable('zh-hant', installed)).toBe(true);
      expect(isLocalOcrPackAvailable('zh-en', installed)).toBe(false);
      expect(isLocalOcrPackAvailable('en', installed)).toBe(true);
    });

    it('日文与韩文模型独立匹配', () => {
      expect(isLocalOcrPackAvailable('ja', ['jpn'])).toBe(true);
      expect(isLocalOcrPackAvailable('ja', ['kor'])).toBe(false);
      expect(isLocalOcrPackAvailable('ko', ['kor'])).toBe(true);
      expect(isLocalOcrPackAvailable('ko', ['jpn'])).toBe(false);
    });

    it('全模型就绪时所有预设包均可用', () => {
      const allInstalled = ['chi_sim', 'chi_tra', 'eng', 'jpn', 'kor'];
      for (const packId of Object.keys(LOCAL_OCR_PACKS)) {
        expect(isLocalOcrPackAvailable(packId, allInstalled)).toBe(true);
      }
    });

    it('macOS 原生标签格式回归验证', () => {
      const macLangs = ['zh-Hans', 'en-US', 'ja-JP', 'ko-KR', 'zh-Hant'];
      expect(isLocalOcrPackAvailable('zh-en', macLangs)).toBe(true);
      expect(isLocalOcrPackAvailable('en', macLangs)).toBe(true);
      expect(isLocalOcrPackAvailable('ja', macLangs)).toBe(true);
      expect(isLocalOcrPackAvailable('ko', macLangs)).toBe(true);
      expect(isLocalOcrPackAvailable('zh-hant', macLangs)).toBe(true);
    });
  });

  describe('引擎路由集成验证 (packAvailableOnEngine)', () => {
    it('云端 OCR 实例总是返回 true', () => {
      expect(packAvailableOnEngine('zh-en', [], 'tencent-cloud')).toBe(true);
      expect(packAvailableOnEngine('zh-en', [], 'baidu-ocr')).toBe(true);
      expect(packAvailableOnEngine('zh-en', [], 'openai-vision')).toBe(true);
      expect(packAvailableOnEngine('zh-en', [], 'custom-http')).toBe(true);
    });

    it('local-native 实例严格依赖已安装资源', () => {
      expect(packAvailableOnEngine('zh-en', [], 'local-native')).toBe(false);
      expect(packAvailableOnEngine('zh-en', ['eng'], 'local-native')).toBe(false);
      expect(packAvailableOnEngine('zh-en', ['chi_sim', 'eng'], 'local-native')).toBe(true);
    });
  });
});
