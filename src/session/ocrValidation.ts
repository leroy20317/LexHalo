import type { OcrProviderType } from '../types/ui';

export function validateOcrEndpoint(endpoint: string): { valid: boolean; error?: string } {
  const trimmed = endpoint.trim();
  if (!trimmed) {
    return { valid: false, error: '请求地址不能为空' };
  }
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    return { valid: false, error: '请求地址必须以 http:// 或 https:// 开头' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: '请输入有效的完整 URL 请求地址' };
  }
  if (!parsed.hostname || parsed.hostname.trim() === '') {
    return { valid: false, error: '请求地址必须包含有效的主机名' };
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      error: '禁止在 URL 中内嵌用户名或密码，认证凭据请通过 API Key 或请求头传递',
    };
  }
  if (
    parsed.protocol === 'http:' &&
    !/^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/i.test(parsed.hostname)
  ) {
    return { valid: false, error: '远端地址请使用 HTTPS，本机服务可使用 HTTP' };
  }
  if (trimmed.includes('?')) {
    return {
      valid: false,
      error: 'URL 不得包含查询参数 (?)，请将参数置于请求体或请求头',
    };
  }
  if (trimmed.includes('#')) {
    return {
      valid: false,
      error: '禁止在 URL 中包含 URL fragment (#)',
    };
  }
  return { valid: true };
}

export function validateOcrHeadersJson(
  headersJson: string,
  bodyFormat?: 'json' | 'multipart',
): { valid: boolean; error?: string } {
  const trimmed = headersJson.trim();
  if (!trimmed) {
    return { valid: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { valid: false, error: '自定义请求头必须是合法的 JSON 格式' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { valid: false, error: '自定义请求头必须是 JSON 对象 (键值对)' };
  }
  const names = new Set<string>();
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string') {
      return { valid: false, error: `请求头【${key}】的值必须为字符串` };
    }
    const lowerKey = key.toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || /[^\t\x20-\x7e]/.test(value)) {
      return { valid: false, error: '请求头名称或值包含无效字符' };
    }
    if (names.has(lowerKey)) return { valid: false, error: '请求头名称不能重复' };
    names.add(lowerKey);
    if (['transfer-encoding', 'connection', 'content-type'].includes(lowerKey)) {
      return { valid: false, error: '请求格式由应用设置，请移除此传输请求头' };
    }
    if (lowerKey === 'host') {
      return { valid: false, error: '禁止自定义受保护的 Host 请求头' };
    }
    if (lowerKey === 'content-length') {
      return { valid: false, error: '禁止自定义受保护的 Content-Length 请求头' };
    }
    if (bodyFormat === 'multipart' && lowerKey === 'content-type') {
      return { valid: false, error: 'Multipart 模式下 Content-Type 会自动生成，请勿手动指定' };
    }
  }
  return { valid: true };
}

const ALLOWED_BODY_VARS = new Set([
  'image_base64',
  'image_data_url',
  'language',
  'intent',
  'formula_mode',
]);

function findTemplateVariables(val: unknown): { allVars: string[]; hasImagePlaceholder: boolean } {
  const allVars: string[] = [];
  let hasImagePlaceholder = false;

  function traverse(item: unknown) {
    if (typeof item === 'string') {
      if (item.replace(/\{\{[^}]*\}\}/g, '').includes('{{')) allVars.push('未闭合占位符');
      const matches = item.match(/\{\{([^}]+)\}\}/g);
      if (matches) {
        for (const m of matches) {
          const varName = m.slice(2, -2).trim();
          allVars.push(varName);
          if (varName === 'image_base64' || varName === 'image_data_url') {
            hasImagePlaceholder = true;
          }
        }
      }
    } else if (Array.isArray(item)) {
      for (const elem of item) traverse(elem);
    } else if (typeof item === 'object' && item !== null) {
      for (const v of Object.values(item as Record<string, unknown>)) {
        traverse(v);
      }
    }
  }

  traverse(val);
  return { allVars, hasImagePlaceholder };
}

export function validateCustomHttpBody(
  bodyFormat: 'json' | 'multipart',
  bodyTemplate: string,
  imageField: string,
): { valid: boolean; error?: string } {
  if (bodyFormat !== 'json' && bodyFormat !== 'multipart')
    return { valid: false, error: '不支持的请求体格式' };
  if (bodyFormat === 'json') {
    const trimmed = bodyTemplate.trim();
    if (!trimmed) {
      return { valid: false, error: 'JSON 模式请求体模板不能为空' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { valid: false, error: '请求体模板必须是合法的 JSON 对象格式' };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { valid: false, error: '请求体模板必须是合法的 JSON 对象格式' };
    }
    const { allVars, hasImagePlaceholder } = findTemplateVariables(parsed);
    for (const v of allVars) {
      if (!ALLOWED_BODY_VARS.has(v)) {
        return {
          valid: false,
          error: `未知变量: {{${v}}}，仅支持 {{image_base64}}、{{image_data_url}}、{{language}}、{{intent}}、{{formula_mode}}`,
        };
      }
    }
    if (!hasImagePlaceholder) {
      return {
        valid: false,
        error: 'JSON 模式请求体必须包含至少一个图片占位符 ({{image_base64}} 或 {{image_data_url}})',
      };
    }
    return { valid: true };
  }

  // multipart mode
  const trimmedImageField = imageField.trim();
  if (trimmedImageField && !/^[A-Za-z0-9_.-]{1,64}$/.test(trimmedImageField)) {
    return { valid: false, error: '图片字段名仅支持字母、数字、下划线、点和短横线' };
  }
  if (!trimmedImageField) {
    return { valid: false, error: '必须指定图片表单字段名称 (imageField)' };
  }

  const trimmedTemplate = bodyTemplate.trim();
  if (trimmedTemplate && trimmedTemplate !== '{}') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmedTemplate);
    } catch {
      return { valid: false, error: '额外表单字段必须是合法的 JSON 对象格式' };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { valid: false, error: '额外表单字段必须是合法的 JSON 对象格式' };
    }
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key))
        return { valid: false, error: '表单字段名包含无效字符' };
      if (key.trim() === trimmedImageField) {
        return { valid: false, error: `额外表单字段【${key}】不能与图片字段同名` };
      }
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
        return {
          valid: false,
          error: `额外表单字段【${key}】仅支持简单字符串、数字或布尔值`,
        };
      }
      if (typeof value === 'string') {
        if (/[\r\n]/.test(value)) return { valid: false, error: '额外表单字段仅支持单行内容' };
        const { allVars } = findTemplateVariables(value);
        for (const v of allVars) {
          if (!ALLOWED_BODY_VARS.has(v)) {
            return {
              valid: false,
              error: `未知变量: {{${v}}}，仅支持 {{image_base64}}、{{image_data_url}}、{{language}}、{{intent}}、{{formula_mode}}`,
            };
          }
        }
      }
    }
  }

  return { valid: true };
}

export function validateResponsePath(path: string): { valid: boolean; error?: string } {
  const trimmed = path.trim();
  if (!trimmed) {
    return { valid: false, error: '响应路径不能为空' };
  }
  const pattern =
    /^(\$\.)?[a-zA-Z0-9_]+(?:\[(?:\d+|\*)\])*(?:\.[a-zA-Z0-9_]+(?:\[(?:\d+|\*)\])*)*$/;
  const segmentCount = (trimmed.replace(/^\$\./, '').match(/[A-Za-z0-9_]+|\[(?:\d+|\*)\]/g) ?? [])
    .length;
  if (trimmed.length > 128 || segmentCount > 16 || !pattern.test(trimmed)) {
    return {
      valid: false,
      error:
        '响应路径仅支持受限字段与数组选择器 (例如: data.text, $.data[0].text, words_result[*].words)',
    };
  }
  return { valid: true };
}

export function validateOcrTimeout(
  timeoutMs: number,
  type: OcrProviderType,
): { valid: boolean; error?: string } {
  if (!Number.isSafeInteger(timeoutMs)) {
    return { valid: false, error: '超时时间必须是有效数字' };
  }
  if (type === 'tencent-cloud' || type === 'baidu-ocr') {
    if (timeoutMs < 1000 || timeoutMs > 30000) {
      return { valid: false, error: '超时时间需在 1000ms ~ 30000ms 之间' };
    }
  } else if (type === 'openai-vision' || type === 'custom-http') {
    if (timeoutMs < 1000 || timeoutMs > 120000) {
      return { valid: false, error: '超时时间需在 1000ms ~ 120000ms 之间' };
    }
  }
  return { valid: true };
}

export function maskOcrEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed) return '未配置端点';
  try {
    const url = new URL(trimmed);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return '地址无效';
  }
}
