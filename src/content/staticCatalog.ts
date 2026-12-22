import type {
  AppearancePreference,
  HistoryPreference,
  OcrPreference,
  ShortcutItem,
  TranslationPreference,
} from '../types/ui';

export const PRIVACY_CONTRACT_TEXTS = {
  localOcr:
    '设备端原生离线识别（macOS Vision / Windows.Media.Ocr），图像不离开本机。不需要任何网络权限。',
  textTranslation:
    '仅向所配置并启用的翻译服务发送当前待译文本与目标语言参数，绝不上传全屏截图或原始图像。',
  cloudOcr:
    '仅在显式选择云端 OCR 时向对应端点发送当前裁剪的局部切片图片（非全屏截图）；从本地切换至云端需用户二次确认。',
  screenshotFlow:
    '截图后优先由本地 OCR 提取文字，仅将识别后的文字字符送交文本翻译引擎；云端文本 Provider 无法获取截图图片。',
  ollamaEndpoint:
    'Ollama 默认连接本机端点 (http://localhost:11434)。若用户配置为局域网或远程端点，请求将发送至所配置的网络地址。',
  noMisleadingBadgeNotice:
    '系统严格按服务类型如实告知网络请求去向，不设置全局“永远本地处理”误导性徽章。',
} as const;

export const DEFAULT_TRANSLATION_PROMPTS = {
  standard: {
    key: 'standard' as const,
    name: '标准翻译 (精确严谨)',
    description: '忠于原文，严谨精炼，仅输出译文结果',
    system: '你是一个精炼严谨的专业翻译引擎。只输出翻译结果，不提供解释说明。',
    user: '请将以下文本从 {{from}} 翻译为 {{to}}，只输出译文并保留段落：\n\n{{text}}',
  },
  natural: {
    key: 'natural' as const,
    name: '自然口语 (地道流畅)',
    description: '地道流畅，符合母语者的习惯与语境',
    system:
      '你是一位精通跨文化交流的母语翻译专家。请采用地道自然、流畅符合本土表达习惯的语言进行翻译，保持原文意图。',
    user: '请将以下文本翻译为更加地道自然的 {{to}}，原文语言为 {{from}}：\n\n{{text}}',
  },
  technical: {
    key: 'technical' as const,
    name: '技术文档 (术语规范)',
    description: '规范计算机术语，保留代码、命令与标识符',
    system:
      '你是一名资深计算机与软件工程技术翻译专家。专业术语保持业界标准译法（或保留英文），保持代码、命令、变量名不变。',
    user: '请将以下技术文档/代码注释从 {{from}} 翻译为 {{to}}，保持专业术语准确：\n\n{{text}}',
  },
  business: {
    key: 'business' as const,
    name: '商务公文 (庄重正式)',
    description: '辞令庄重，适用于正式邮件、合同与公文',
    system: '你是一名严谨的外交与商业翻译顾问。用词规范庄重，符合商务公文及正式信函规范。',
    user: '请以正式商务语调将以下内容从 {{from}} 翻译为 {{to}}：\n\n{{text}}',
  },
  custom: {
    key: 'custom' as const,
    name: '自定义提示词',
    description: '自由编辑 System 与 User 提示词',
    system: '',
    user: '',
  },
} as const;

export interface ServicePreset {
  id: string;
  name: string;
  category: 'ai' | 'custom-ai' | 'traditional' | 'ocr';
  protocol:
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
    | 'azure-translator'
    | 'google-translate'
    | 'youdao'
    | 'caiyun'
    | 'niutrans'
    | 'tencent-tmt'
    | 'aliyun-mt'
    | 'volcengine-translate'
    | 'ollama'
    | 'local-native'
    | 'tencent-cloud'
    | 'baidu-ocr'
    | 'openai-vision'
    | 'custom-http';
  description: string;
  defaultBaseUrl?: string;
  defaultModel?: string;
  candidateModels?: string[];
  docUrl?: string;
}

export const SERVICE_PRESETS: ServicePreset[] = [
  {
    id: 'openai',
    name: 'OpenAI 官方',
    category: 'ai',
    protocol: 'openai',
    description: 'OpenAI 官方 Chat Completions 接口 (GPT-4o, o1 等)',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    candidateModels: ['gpt-4o', 'gpt-4o-mini', 'gpt-4-turbo', 'o1-mini'],
    docUrl: 'https://platform.openai.com/docs',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek (深度求索)',
    category: 'ai',
    protocol: 'openai',
    description: '深度求索 Chat Completions 接口',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    candidateModels: ['deepseek-chat', 'deepseek-reasoner'],
    docUrl: 'https://platform.deepseek.com/api-docs',
  },
  {
    id: 'qwen',
    name: '通义千问 (DashScope / 百炼)',
    category: 'ai',
    protocol: 'openai',
    description: '阿里云百炼 DashScope Chat Completions 接口',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-turbo',
    candidateModels: ['qwen-max', 'qwen-plus', 'qwen-turbo', 'qwen2.5-72b-instruct'],
    docUrl: 'https://help.aliyun.com/dashscope',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    category: 'ai',
    protocol: 'openai',
    description: '多模型统一聚合网关 (Claude, Gemini, Llama 等)',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
    candidateModels: [
      'openai/gpt-4o-mini',
      'anthropic/claude-3.5-sonnet',
      'google/gemini-flash-1.5',
      'deepseek/deepseek-chat',
    ],
    docUrl: 'https://openrouter.ai/docs',
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    category: 'ai',
    protocol: 'openai',
    description: '智谱开放平台 Chat Completions 接口',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: '',
    candidateModels: [],
    docUrl: 'https://docs.bigmodel.cn/cn/guide/develop/openai/introduction',
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    category: 'ai',
    protocol: 'openai',
    description: '复用 Chat Completions。模型以服务返回或手动填写为准。',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: '',
    candidateModels: [],
    docUrl: 'https://docs.siliconflow.cn/cn/api-reference/chat-completions/chat-completions',
  },
  {
    id: 'volcengine',
    name: '火山方舟',
    category: 'ai',
    protocol: 'openai',
    description: '火山方舟 Chat Completions 接口。模型 ID 通常是接入点，请手动填写。',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: '',
    candidateModels: [],
    docUrl: 'https://www.volcengine.com/docs/82379/1330626',
  },
  {
    id: 'grok',
    name: 'Grok',
    category: 'ai',
    protocol: 'openai',
    description: 'xAI Chat Completions 接口。模型请手动填写或获取。',
    defaultBaseUrl: 'https://api.x.ai/v1',
    defaultModel: '',
    candidateModels: [],
    docUrl: 'https://docs.x.ai/docs/api-reference',
  },
  {
    id: 'openai-responses',
    name: 'OpenAI Responses',
    category: 'ai',
    protocol: 'openai-responses',
    description: 'OpenAI Responses 接口，不是把地址改成 Chat Completions。',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: '',
    candidateModels: [],
    docUrl: 'https://developers.openai.com/api/docs/guides/streaming-responses',
  },
  {
    id: 'claude',
    name: 'Claude',
    category: 'ai',
    protocol: 'claude',
    description: 'Anthropic Messages 接口。',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: '',
    candidateModels: [],
    docUrl: 'https://docs.anthropic.com/en/api/messages',
  },
  {
    id: 'gemini',
    name: 'Gemini',
    category: 'ai',
    protocol: 'gemini',
    description: 'Gemini generateContent 接口。',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: '',
    candidateModels: [],
    docUrl: 'https://ai.google.dev/api/generate-content',
  },
  {
    id: 'azure-openai',
    name: 'Azure OpenAI',
    category: 'ai',
    protocol: 'azure-openai',
    description: '使用资源端点、部署名和 api-key，独立于标准 OpenAI 地址。',
    defaultBaseUrl: '',
    defaultModel: '',
    candidateModels: [],
    docUrl: 'https://learn.microsoft.com/azure/ai-services/openai/reference',
  },
  {
    id: 'qwen-mt',
    name: '通义翻译 Qwen-MT',
    category: 'ai',
    protocol: 'qwen-mt',
    description: '专用翻译接口，发送术语，不发送通用专家提示词。',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: '',
    candidateModels: ['qwen-mt-plus', 'qwen-mt-flash', 'qwen-mt-lite'],
    docUrl: 'https://www.alibabacloud.com/help/en/model-studio/qwen-mt-api',
  },
  {
    id: 'hunyuan-mt',
    name: '混元翻译',
    category: 'ai',
    protocol: 'hunyuan-mt',
    description: '通过混元翻译接口发送本地术语，不创建云端术语库。',
    defaultBaseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    defaultModel: '',
    candidateModels: [],
    docUrl: 'https://cloud.tencent.com/document/product/1729/111006',
  },
  {
    id: 'ollama',
    name: 'Ollama',
    category: 'ai',
    protocol: 'ollama',
    description: '本机 Ollama /api/chat。模型从本机获取或手动填写。',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    defaultModel: '',
    candidateModels: [],
    docUrl: 'https://github.com/ollama/ollama/blob/main/docs/api.md',
  },
  {
    id: 'custom',
    name: '自定义 Chat Completions 服务',
    category: 'custom-ai',
    protocol: 'openai',
    description: '自行指定服务端点 Base URL 与模型 ID',
    defaultBaseUrl: '',
    defaultModel: '',
    candidateModels: [],
  },
  {
    id: 'deepl',
    name: 'DeepL 翻译 (官方 API)',
    category: 'traditional',
    protocol: 'deepl',
    description: 'DeepL 官方翻译 API (Free / Pro)',
    docUrl: 'https://www.deepl.com/docs-api',
  },
  {
    id: 'deeplx',
    name: 'DeepLX',
    category: 'traditional',
    protocol: 'deeplx',
    description: 'DeepLX 自定义翻译服务端点',
    defaultBaseUrl: 'http://127.0.0.1:1188/translate',
    docUrl: 'https://deeplx.owo.network/endpoints/free.html',
  },
  {
    id: 'baidu',
    name: '百度通用翻译 (官方 API)',
    category: 'traditional',
    protocol: 'baidu',
    description: '百度翻译开放平台官方通用文字翻译 API',
    docUrl: 'https://fanyi-api.baidu.com/doc/21',
  },
  {
    id: 'azure-translator',
    name: 'Azure 文本翻译 (官方 API)',
    category: 'traditional',
    protocol: 'azure-translator',
    description: 'Microsoft Azure Translator v3 官方翻译接口',
    defaultBaseUrl: 'https://api.cognitive.microsofttranslator.com',
    docUrl: 'https://learn.microsoft.com/azure/ai-services/translator/reference/v3-0-translate',
  },
  {
    id: 'google-translate',
    name: 'Google 翻译 (官方 API)',
    category: 'traditional',
    protocol: 'google-translate',
    description: 'Google Cloud Translation Basic v2 官方 API (仅 API Key)',
    defaultBaseUrl: 'https://translation.googleapis.com',
    docUrl: 'https://cloud.google.com/translate/docs/basic/translating-text',
  },
  {
    id: 'youdao',
    name: '有道智云翻译 (官方 API)',
    category: 'traditional',
    protocol: 'youdao',
    description: '网易有道智云文本翻译 v3 官方接口',
    defaultBaseUrl: 'https://openapi.youdao.com/api',
    docUrl: 'https://ai.youdao.com/DOCSIRMA/html/trans/api/wbfy/index.html',
  },
  {
    id: 'caiyun',
    name: '彩云小译 (官方 API)',
    category: 'traditional',
    protocol: 'caiyun',
    description: '彩云小译开放平台官方 Interpreter API',
    defaultBaseUrl: 'https://api.interpreter.caiyunai.com/v1/translator',
    docUrl: 'https://docs.caiyunapp.com/interpreter-api/',
  },
  {
    id: 'niutrans',
    name: '小牛翻译 (官方 API)',
    category: 'traditional',
    protocol: 'niutrans',
    description: '小牛翻译官方文本翻译接口',
    defaultBaseUrl: 'https://api.niutrans.com/NiuTransServer/translation',
    docUrl: 'https://niutrans.com/documents/contents/trans_text',
  },
  {
    id: 'tencent-tmt',
    name: '腾讯云 TMT 翻译 (官方 API)',
    category: 'traditional',
    protocol: 'tencent-tmt',
    description: '腾讯云机器翻译 TMT TextTranslate 官方接口 (TC3-HMAC-SHA256)',
    defaultBaseUrl: 'https://tmt.tencentcloudapi.com/',
    docUrl: 'https://cloud.tencent.com/document/product/551/15619',
  },
  {
    id: 'aliyun-mt',
    name: '阿里云机器翻译 (官方 API)',
    category: 'traditional',
    protocol: 'aliyun-mt',
    description: '阿里云机器翻译 TranslateGeneral 官方接口 (RPC HMAC-SHA1)',
    defaultBaseUrl: 'https://mt.aliyuncs.com/',
    docUrl: 'https://help.aliyun.com/document_detail/158244.html',
  },
  {
    id: 'volcengine-translate',
    name: '火山引擎文本翻译 (官方 API)',
    category: 'traditional',
    protocol: 'volcengine-translate',
    description: '火山引擎机器翻译 TranslateText 官方接口 (HMAC-SHA256)',
    defaultBaseUrl: 'https://open.volcengineapi.com/',
    docUrl: 'https://www.volcengine.com/docs/4640/65067',
  },
  {
    id: 'local-native',
    name: '设备端原生离线 OCR (内置)',
    category: 'ocr',
    protocol: 'local-native',
    description: '设备端原生离线识别 (macOS Vision / Windows.Media.Ocr)，无需网络',
  },
  {
    id: 'tencent-cloud',
    name: '腾讯云 OCR (通用文字高精度版)',
    category: 'ocr',
    protocol: 'tencent-cloud',
    description: '腾讯云文字识别接口 (静态 R2 预览)',
    docUrl: 'https://cloud.tencent.com/document/product/866',
  },
  {
    id: 'baidu-ocr',
    name: '百度 OCR (通用文字识别)',
    category: 'ocr',
    protocol: 'baidu-ocr',
    description: '百度智能云官方 OCR：access_token + general_basic / accurate_basic',
    docUrl: 'https://cloud.baidu.com/doc/OCR/s/1k3h7y3db',
  },
  {
    id: 'openai-vision',
    name: '自定义视觉模型 OCR',
    category: 'ocr',
    protocol: 'openai-vision',
    description: '使用支持图片输入的 Chat Completions 协议接口识别文字',
    defaultBaseUrl: 'https://api.openai.com/v1/chat/completions',
    defaultModel: 'gpt-4o-mini',
    candidateModels: ['gpt-4o', 'gpt-4o-mini'],
    docUrl: 'https://developers.openai.com/api/docs/guides/images-vision',
  },
  {
    id: 'custom-http',
    name: '自定义 HTTP OCR',
    category: 'ocr',
    protocol: 'custom-http',
    description: '通过自定义 HTTP POST (JSON 或 Multipart) 调用 OCR 服务',
    defaultBaseUrl: 'http://localhost:8000/ocr',
  },
];

export const FACTORY_DEFAULT_TRANSLATE_PREFS: TranslationPreference = {
  autoDetectSource: true,
  primaryTargetLang: 'zh-CN',
  secondaryTargetLang: 'en',
  languageDetectConfidence: 0.6,
  windowsClipboardFallback: true,
  selectionTranslate: false,
  screenshotAutoTranslate: false,
  cleanLineBreaks: true,
  autoCopyTranslation: false,
};

export const FACTORY_DEFAULT_OCR_PREFS: OcrPreference = {
  engine: 'local',
  defaultInstanceId: 'local-native',
  selectedLanguagePack: 'zh-en',
  autoOrientation: true,
  autoCopyOcrText: false,
  silentOcr: false,
  snapToWindow: true,
  mergeParagraphs: true,
  removeSpaces: false,
};

export const FACTORY_DEFAULT_APPEARANCE_PREFS: AppearancePreference = {
  theme: 'system',
  autoLaunch: false,
  autoHideOnBlur: true,
  alwaysOnTop: false,
  avoidFullscreenInterference: false,
};

export const FACTORY_DEFAULT_HISTORY_PREFS: HistoryPreference = {
  enabled: false,
  retentionDays: 30,
};

export const DEFAULT_SHORTCUTS: ShortcutItem[] = [
  {
    id: 'sc-summon',
    label: '显示 / 隐藏浮窗',
    keys: '⌥ Space',
    defaultKeys: '⌥ Space',
  },
  {
    id: 'sc-selection',
    label: '划词翻译',
    keys: '⌥ D',
    defaultKeys: '⌥ D',
  },
  {
    id: 'sc-screenshot-trans',
    label: '截图翻译',
    keys: '⌥ S',
    defaultKeys: '⌥ S',
  },
  {
    id: 'sc-clipboard-trans',
    label: '剪贴板翻译',
    keys: '⌥ V',
    defaultKeys: '⌥ V',
  },
  {
    id: 'sc-screenshot-ocr',
    label: '截图识字',
    keys: '⌥ O',
    defaultKeys: '⌥ O',
  },
  {
    id: 'sc-silent-ocr',
    label: '静默截图 OCR',
    keys: '⌥ ⇧ O',
    defaultKeys: '⌥ ⇧ O',
  },
  {
    id: 'sc-file-ocr',
    label: '选择图片 OCR',
    keys: '⌥ ⇧ F',
    defaultKeys: '⌥ ⇧ F',
  },
  {
    id: 'sc-clipboard-ocr',
    label: '剪贴板图片 OCR',
    keys: '⌥ ⇧ V',
    defaultKeys: '⌥ ⇧ V',
  },
  {
    id: 'sc-ocr-window',
    label: '显示 OCR 窗口',
    keys: '⌥ ⇧ Space',
    defaultKeys: '⌥ ⇧ Space',
  },
];

export const OCR_LANG_PACKS = [
  { id: 'zh-en', name: '自动 / 中英混合 (zh-Hans+en)' },
  { id: 'en', name: '仅英文 (en)' },
  { id: 'ja', name: '仅日文 (ja)' },
  { id: 'ko', name: '仅韩文 (ko)' },
  { id: 'zh-hant', name: '繁体中文 (zh-Hant)' },
];
