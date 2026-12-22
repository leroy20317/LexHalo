import type { ReadingPreferences } from './reading';
export type ScreenId =
  | 'translate'
  | 'partial-fail'
  | 'ocr-in-situ'
  | 'ocr-scanning'
  | 'ocr-empty'
  | 'ocr-failed'
  | 'onboarding'
  | 'rate-limit'
  | 'network-error'
  | 'all-fail'
  | 'streaming'
  | 'screenshot-mask'
  | 'tray-menu'
  | 'settings-services'
  | 'settings-preferences'
  | 'settings-experts'
  | 'settings-glossaries'
  | 'settings-ocr-preferences'
  | 'settings-shortcuts'
  | 'settings-appearance'
  | 'settings-network'
  | 'settings-history'
  | 'settings-data'
  | 'settings-subtitles'
  | 'settings-about'
  | 'settings-perms'
  | 'settings-api';

export type WindowMode = 'both' | 'floating' | 'settings' | 'workbench';

export type ChatProtocol =
  'openai' | 'openai-responses' | 'claude' | 'gemini' | 'azure-openai' | 'qwen-mt' | 'hunyuan-mt';

export type TraditionalProtocol =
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
  | 'google-free'
  | 'microsoft-free'
  | 'bilibili';

export type ProviderType = ChatProtocol | TraditionalProtocol | 'ollama';

export type RequestMode = 'auto' | 'manual';

export type PromptTemplateKey = 'standard' | 'natural' | 'technical' | 'business' | 'custom';

export interface BaseProviderConfig {
  id: string;
  type: ProviderType;
  name: string;
  enabled: boolean;
  status: 'ready' | 'testing' | 'error' | 'disabled';
  latencyMs?: number;
  errorMsg?: string;
  isDefault?: boolean;
  builtin?: boolean;
  presetId?: string;
  iconId?: string;
  /** auto 会随场景发起；manual 只在本次点击后追加。 */
  requestMode?: RequestMode;
}

export interface OpenAIConfig extends BaseProviderConfig {
  type: ChatProtocol;
  apiKey: string;
  baseUrl: string;
  model: string;
  /** 显式设置才写入 DTO；遵循服务默认时省略。 */
  temperature?: number;
  presetId?: string;
  topP?: number;
  maxTokens?: number;
  isStreaming?: boolean;
  timeoutMs?: number;
  systemPrompt?: string;
  userPrompt?: string;
  promptTemplate?: PromptTemplateKey;
  apiVersion?: string;
  deployment?: string;
}

export interface DeepLConfig extends BaseProviderConfig {
  type: 'deepl';
  authKey: string;
  apiType: 'free' | 'pro';
  formality: 'default' | 'more' | 'less';
}

export interface DeepLXConfig extends BaseProviderConfig {
  type: 'deeplx';
  endpoint: string;
  apiKey?: string;
}

export interface BaiduConfig extends BaseProviderConfig {
  type: 'baidu';
  appId: string;
  secretKey: string;
  apiEndpoint: string;
  domain: 'common' | 'it' | 'finance' | 'bio';
}

export interface OllamaConfig extends BaseProviderConfig {
  type: 'ollama';
  endpoint: string;
  model: string;
  contextWindow: number;
}

export interface AzureTranslatorConfig extends BaseProviderConfig {
  type: 'azure-translator';
  apiKey: string;
  region?: string;
  endpoint?: string;
}

export interface GoogleTranslateConfig extends BaseProviderConfig {
  type: 'google-translate';
  apiKey: string;
  endpoint?: string;
}

export interface YoudaoConfig extends BaseProviderConfig {
  type: 'youdao';
  appKey: string;
  secretKey: string;
  apiEndpoint?: string;
}

export interface CaiyunConfig extends BaseProviderConfig {
  type: 'caiyun';
  apiKey: string;
}

export interface NiutransConfig extends BaseProviderConfig {
  type: 'niutrans';
  apiKey: string;
  apiEndpoint?: string;
}

export interface TencentTmtConfig extends BaseProviderConfig {
  type: 'tencent-tmt';
  secretId: string;
  secretKey: string;
  region?: string;
  projectId?: number;
}

export interface AliyunMtConfig extends BaseProviderConfig {
  type: 'aliyun-mt';
  apiKey: string;
  secretKey: string;
  apiEndpoint?: string;
}

export interface VolcengineTranslateConfig extends BaseProviderConfig {
  type: 'volcengine-translate';
  apiKey: string;
  secretKey: string;
  region?: string;
}

export interface GoogleFreeConfig extends BaseProviderConfig {
  type: 'google-free';
}

export interface MicrosoftFreeConfig extends BaseProviderConfig {
  type: 'microsoft-free';
}

export interface BilibiliTranslateConfig extends BaseProviderConfig {
  type: 'bilibili';
  baseUrl?: string;
  model?: string;
}

export type ProviderConfig =
  | OpenAIConfig
  | DeepLConfig
  | DeepLXConfig
  | BaiduConfig
  | OllamaConfig
  | AzureTranslatorConfig
  | GoogleTranslateConfig
  | YoudaoConfig
  | CaiyunConfig
  | NiutransConfig
  | TencentTmtConfig
  | AliyunMtConfig
  | VolcengineTranslateConfig
  | GoogleFreeConfig
  | MicrosoftFreeConfig
  | BilibiliTranslateConfig;

export type OcrProviderType =
  'local-native' | 'tencent-cloud' | 'baidu-ocr' | 'openai-vision' | 'custom-http';

export interface BaseOcrConfig {
  id: string;
  type: OcrProviderType;
  name: string;
  enabled: boolean;
  status: 'ready' | 'testing' | 'error' | 'disabled';
  isBuiltin?: boolean;
  latencyMs?: number;
  errorMsg?: string;
}

export interface LocalNativeOcrConfig extends BaseOcrConfig {
  type: 'local-native';
  isBuiltin: true;
  engineName: string;
  installedLanguages: string[];
}

export interface TencentCloudOcrConfig extends BaseOcrConfig {
  type: 'tencent-cloud';
  secretId: string;
  secretKey: string;
  apiType: 'general-accurate' | 'general-basic';
  region: string;
  endpoint: string;
  timeoutMs: number;
}

export interface BaiduOcrConfig extends BaseOcrConfig {
  type: 'baidu-ocr';
  apiKey: string;
  secretKey: string;
  apiType: 'accurate-basic' | 'general-basic';
  timeoutMs: number;
}

export interface OpenAiVisionOcrConfig extends BaseOcrConfig {
  type: 'openai-vision';
  endpoint: string;
  apiKey: string;
  headersJson: string;
  model: string;
  prompt: string;
  timeoutMs: number;
  formulaSupported?: boolean;
  formulaPrompt?: string;
}

export interface CustomHttpOcrConfig extends BaseOcrConfig {
  type: 'custom-http';
  endpoint: string;
  apiKey: string;
  headersJson: string;
  bodyFormat: 'json' | 'multipart';
  bodyTemplate: string;
  imageField: string;
  responsePath: string;
  textJoiner: string;
  timeoutMs: number;
  formulaSupported?: boolean;
  formulaBodyTemplate?: string;
  formulaResponsePath?: string;
  formulaPrompt?: string;
}

export type OcrConfig =
  | LocalNativeOcrConfig
  | TencentCloudOcrConfig
  | BaiduOcrConfig
  | OpenAiVisionOcrConfig
  | CustomHttpOcrConfig;

export interface InstanceTranslationResult {
  instanceId: string;
  instanceName: string;
  type: ProviderType;
  status: 'pending' | 'running' | 'success' | 'error';
  text?: string;
  error?: string;
  capturedConfig: Record<string, string | number | boolean | null>;
  runId?: number;
  contentNote?: string;
  cacheHit?: boolean;
  expertApplied?: boolean;
  termsApplied?: boolean;
  renderMarkdown?: boolean;
}

export interface TranslationSnapshot {
  revision: number;
  sourceText: string;
  timestamp: string;
  sourceLang: string;
  targetLang: string;
  openaiResult?: string;
  deeplResult?: string;
  baiduResult?: string;
  ollamaResult?: string;
  isLateArrival?: boolean;
  sessionId?: string;
  originalRecordId?: string;
  instanceResults?: InstanceTranslationResult[];
  guidance?: 'no-enabled-instances' | 'only-on-demand' | null;
}

export interface RetranslateRequest {
  sourceText: string;
  sourceLang: string;
  targetLang: string;
  originalRecordId: string;
}

export interface OcrTaskSnapshot {
  taskId: string;
  editRevision: number;
  instanceId: string;
  instanceType: OcrProviderType;
  instanceName: string;
  maskedConfig: string;
  capturedEndpoint: string;
  languageId: string;
  sliceIdentity: string;
  originalResult: string;
  draftText: string;
  sliceImageUrl?: string;
  sliceWidth?: number;
  sliceHeight?: number;
  monitorId?: number;
  region?: { x: number; y: number; width: number; height: number };
}

export type ModelFetchStatus = 'idle' | 'loading' | 'success' | 'timeout' | 'auth-fail' | 'empty';

export interface SettingsLeaveGuard {
  isBusy?: () => boolean;
  isDirty: () => boolean;
  isLeaveOpen: () => boolean;
  requestLeave: (action: () => void) => void;
}

export interface HistoryItem {
  id: string;
  timestamp: string;
  sourceText: string;
  targetText: string;
  originalTargetText?: string;
  isEdited?: boolean;
  editedAt?: string;
  sourceLang: string;
  targetLang: string;
  provider: string;
  isStarred: boolean;
}

export interface TranslationPreference {
  autoDetectSource: boolean;
  primaryTargetLang: string;
  secondaryTargetLang: string;
  languageDetectConfidence?: number;
  windowsClipboardFallback?: boolean;
  selectionTranslate: boolean;
  screenshotAutoTranslate: boolean;
  cleanLineBreaks: boolean;
  autoCopyTranslation: boolean;
  inputAutoTranslate?: boolean;
  clipboardListen?: boolean;
  reading?: ReadingPreferences;
}

export interface OcrPreference {
  engine: 'local' | 'cloud';
  defaultInstanceId: string;
  selectedLanguagePack: string;
  autoOrientation: boolean;
  autoCopyOcrText: boolean;
  silentOcr?: boolean;
  snapToWindow?: boolean;
  mergeParagraphs: boolean;
  removeLineBreaks?: boolean;
  removeSpaces?: boolean;
}

export interface ShortcutItem {
  id: string;
  label: string;
  keys: string;
  defaultKeys: string;
  isRecording?: boolean;
  hasConflict?: boolean;
  conflictMsg?: string;
}

export interface AppearancePreference {
  theme: 'system' | 'light' | 'dark';
  autoLaunch: boolean;
  autoHideOnBlur: boolean;
  alwaysOnTop: boolean;
  avoidFullscreenInterference?: boolean;
}

export type HistoryRetention = 7 | 30 | 90 | 'forever';

export interface HistoryPreference {
  enabled: boolean;
  retentionDays: number | 'forever';
}
