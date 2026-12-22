import type {
  BrowserSettingsPatch,
  BrowserSettingsSnapshot,
  BrowserTaskSnapshot,
  JsonObject,
  SettingsKind,
} from './contract';

/** 浏览器专属偏好由客户端保存，内容脚本经后台只读取非敏感投影。 */
export type DisplayMode = 'bilingual' | 'translation';
export type PageScope = 'page' | 'main';
export type ThemeMode = 'system' | 'light' | 'dark';
export type ReadingEmphasis =
  | 'natural'
  | 'dashed'
  | 'thinDashed'
  | 'underline'
  | 'dotted'
  | 'wavy'
  | 'dashedBorder'
  | 'solidBorder'
  | 'mask'
  | 'opacity'
  | 'divider'
  | 'highlight'
  | 'marker'
  | 'marker2'
  | 'sideline'
  | 'muted'
  | 'grey'
  | 'paper'
  | 'bold'
  | 'background';

export interface ReadingStyle {
  emphasis: ReadingEmphasis;
  fontScale: number;
  lineHeight: number;
  paragraphGap: number;
  textColor: string;
  fontWeight: number;
  italic: boolean;
  fontFamily: string;
}

export interface ScenePick {
  instanceId: string;
  expertId: string;
  glossaryIds: string[];
  sourceLang: string;
  targetLang: string;
}

export interface SiteRule {
  host: string;
  autoTranslate: boolean;
  paused: boolean;
  scope: PageScope | '';
  displayMode: DisplayMode | '';
  sourceLang: string;
  targetLang: string;
  instanceId: string;
  expertId: string;
  glossaryIds: string[];
  excludeSelectors?: string[];
}

export const DEFAULT_READING: ReadingStyle = {
  emphasis: 'sideline',
  fontScale: 1,
  lineHeight: 1.6,
  paragraphGap: 0.4,
  textColor: '',
  fontWeight: 400,
  italic: false,
  fontFamily: '',
};

export const EMPTY_SCENE: ScenePick = {
  instanceId: '',
  expertId: '',
  glossaryIds: [],
  sourceLang: '',
  targetLang: '',
};

export type SelectionMark = 'icon' | 'dot';
export type SelectionIconAt = 'pointer' | 'line';
export type SelectionTrigger = 'icon' | 'dot' | 'instant';
export type SelectionOpen = 'click' | 'hover';
export type LoadingStyle = 'spinner' | 'text' | 'skeleton' | 'none';
export type FloatSide = 'left' | 'right';
export type HoverKey = 'off' | 'alt' | 'ctrl' | 'shift' | 'direct';
export type HoverMode = 'bilingual' | 'translation';
export type SubtitleMode = 'inherit' | HoverMode;
export type InputTrigger = 'space' | 'enter' | 'slash';
export type InputTarget = 'default' | 'page' | 'nearby';
export type SubtitleOrder = 'source-first' | 'target-first';

export interface PageBehavior {
  selectionMark: SelectionMark;
  selectionTrigger: SelectionTrigger;
  selectionOpen: SelectionOpen;
  selectionIconAt: SelectionIconAt;
  selectionSameLanguage: boolean;
  minChars: number;
  translationFirst: boolean;
  translateTitle: boolean;
  sameLanguageNotice: boolean;
  loading: LoadingStyle;
  lineBreak: boolean;
  lineBreakMax: number;
  translateToEnd: boolean;
  continueOnSite: boolean;
  onlyTranslationLanguages: string[];
  floatBall: boolean;
  floatSide: FloatSide;
  floatMini: boolean;
  floatTop: number;
  floatHiddenSites: string[];
  hoverKey: HoverKey;
  hoverDelay: number;
  hoverMode: HoverMode;
  hoverToggle: boolean;
  hoverInstanceId: string;
  hoverHiddenSites: string[];
  inputEnabled: boolean;
  inputTrigger: InputTrigger;
  inputRepeats: number;
  inputTarget: InputTarget;
  inputInstanceId: string;
  subtitleEnabled: boolean;
  subtitleAuto: boolean;
  subtitleShortcut: boolean;
  subtitleMode: SubtitleMode;
  subtitleOrder: SubtitleOrder;
  subtitleScale: number;
  subtitleInstanceId: string;
  inputSlash: boolean;
  inputTripleSpace: boolean;
  inputHiddenSites: string[];
  aiContext: boolean;
  subtitleMergeFragments: boolean;
  subtitleDialogueOnly: boolean;
  privacyMask: boolean;
}

export const DEFAULT_BEHAVIOR: PageBehavior = {
  selectionMark: 'icon',
  selectionTrigger: 'icon',
  selectionOpen: 'click',
  selectionIconAt: 'pointer',
  selectionSameLanguage: true,
  minChars: 2,
  translationFirst: false,
  translateTitle: false,
  sameLanguageNotice: true,
  loading: 'spinner',
  lineBreak: false,
  lineBreakMax: 80,
  translateToEnd: false,
  continueOnSite: false,
  onlyTranslationLanguages: [],
  floatBall: true,
  floatSide: 'right',
  floatMini: true,
  floatTop: 160,
  floatHiddenSites: [],
  hoverKey: 'alt',
  hoverDelay: 380,
  hoverMode: 'bilingual',
  hoverToggle: true,
  hoverInstanceId: '',
  hoverHiddenSites: [],
  inputEnabled: true,
  inputTrigger: 'space',
  inputRepeats: 3,
  inputTarget: 'default',
  inputInstanceId: '',
  subtitleEnabled: true,
  subtitleAuto: false,
  subtitleShortcut: true,
  subtitleMode: 'bilingual',
  subtitleOrder: 'source-first',
  subtitleScale: 1,
  subtitleInstanceId: '',
  inputSlash: false,
  inputTripleSpace: true,
  inputHiddenSites: [],
  aiContext: false,
  subtitleMergeFragments: true,
  subtitleDialogueOnly: false,
  privacyMask: false,
};

export interface BrowserPrefs {
  selectionIcon: boolean;
  contextMenu: boolean;
  pageScope: PageScope;
  displayMode: DisplayMode;
  theme: ThemeMode;
  /** 禁用规则：主机名。禁用不等于撤销站点授权。 */
  disabledSites: string[];
  reading: ReadingStyle;
  autoTranslate: boolean;
  alwaysLanguages: string[];
  neverLanguages: string[];
  siteRules: SiteRule[];
  pageScene: ScenePick;
  selectionScene: ScenePick;
  behavior: PageBehavior;
}

export const DEFAULT_PREFS: BrowserPrefs = {
  selectionIcon: true,
  contextMenu: true,
  pageScope: 'page',
  displayMode: 'bilingual',
  theme: 'system',
  disabledSites: [],
  reading: DEFAULT_READING,
  autoTranslate: false,
  alwaysLanguages: [],
  neverLanguages: [],
  siteRules: [],
  pageScene: EMPTY_SCENE,
  selectionScene: EMPTY_SCENE,
  behavior: DEFAULT_BEHAVIOR,
};

export type ConnectionPhase =
  | 'unconfigured'
  | 'connected'
  | 'offline'
  | 'unauthorized'
  | 'forbidden'
  | 'incompatible'
  | 'error';

export interface ConnectionStatus {
  phase: ConnectionPhase;
  message: string;
  clientVersion?: string;
  connectionId?: string;
  scopes?: string[];
  configRevision?: string;
  canWriteSettings: boolean;
  canTranslate: boolean;
}

/** 本次任务覆盖，不改共享默认。 */
export interface TaskOverrides {
  sourceLang?: string;
  targetLang?: string;
  instanceId?: string;
  expertId?: string;
  glossaryIds?: string[];
}

export interface OptionLite {
  id: string;
  name: string;
}

/** popup 与内容脚本可见的摘要，不含 Prompt 正文、术语内容与任何密钥。 */
export interface SummaryState {
  connection: ConnectionStatus;
  providers: (OptionLite & { isDefault: boolean })[];
  experts: OptionLite[];
  glossaries: OptionLite[];
  defaults: {
    targetLang: string;
    sourceLang: string;
    instanceId: string;
    expertId: string;
    glossaryIds: string[];
  };
  prefs: BrowserPrefs;
  prefsRevision?: string;
}

export interface PageProgress {
  state: 'idle' | 'running' | 'stopped' | 'done' | 'interrupted';
  total: number;
  translated: number;
  failed: number;
  truncated: boolean;
  chars: number;
  notice?: string;
  displayMode: DisplayMode;
}

export interface PageMeasure {
  segments: number;
  chars: number;
  truncated: boolean;
}

export type FailureCode =
  | 'forbidden_sender'
  | 'bad_request'
  | 'not_connected'
  | 'busy'
  | 'restricted_page'
  | 'no_selection'
  | 'stale'
  | 'indeterminate'
  | 'rate_limited'
  | string;

export interface Failure {
  ok: false;
  code: FailureCode;
  message: string;
  currentRevision?: string;
  status?: number;
}
export type Reply<T> = ({ ok: true } & T) | Failure;

export interface CreateRequestPayload {
  kind: 'selection' | 'page';
  requestId: string;
  pageSessionId: string;
  overrides: TaskOverrides;
  context?: string;
  segments: { id: string; text: string; textVersion: number }[];
}

export interface ContentConfig {
  iconEnabled: boolean;
  theme: ThemeMode;
  displayMode: DisplayMode;
  pageScope: PageScope;
  reading: ReadingStyle;
  behavior: PageBehavior;
  excludeSelectors?: string[];
  summary: SummaryState;
}

export type ExtensionUpdateStatus = 'idle' | 'no_update' | 'update_available' | 'error';
export type ExtensionUpdateAction = 'download' | 'download_and_open' | 'extensions' | 'release';

export interface ExtensionUpdateInfo {
  status: ExtensionUpdateStatus;
  currentVersion: string;
  latestVersion?: string;
  downloadUrl?: string;
  releaseUrl: string;
  checkedAt?: number;
  message?: string;
}

/** 内部消息白名单。 */
export type Message =
  // 内容脚本 → 后台
  | { type: 'content/config' }
  | { type: 'task/create'; payload: CreateRequestPayload }
  | { type: 'task/poll'; taskId: string; afterCursor?: string }
  | { type: 'task/cancel'; taskId: string }
  | { type: 'page/progress'; progress: PageProgress }
  | { type: 'content/auto-start' }
  | { type: 'content/send-side'; text: string }
  | { type: 'content/open-reading' }
  | { type: 'content/open-float' }
  | { type: 'content/float-move'; top: number; side?: FloatSide }
  | { type: 'client/show-selection'; text: string }
  // popup → 后台
  | { type: 'popup/state'; tabId: number }
  | { type: 'popup/measure'; tabId: number; scope: PageScope }
  | {
      type: 'popup/page-start';
      tabId: number;
      scope: PageScope;
      displayMode: DisplayMode;
      overrides: TaskOverrides;
    }
  | { type: 'popup/page-stop'; tabId: number }
  | { type: 'popup/page-restore'; tabId: number }
  | { type: 'popup/page-display'; tabId: number; displayMode: DisplayMode }
  | { type: 'popup/page-retry'; tabId: number }
  | { type: 'popup/open-options'; section?: 'connection' | 'browser' | 'reading' | 'providers' }
  | { type: 'popup/open-side-panel' }
  | { type: 'popup/load-document'; truncated?: boolean }
  | { type: 'popup/site-grant-changed'; origin: string }
  | { type: 'popup/prefs-set'; prefs: BrowserPrefs; baseRevision: string }
  | { type: 'popup/update-status' }
  | { type: 'popup/update-open'; action: ExtensionUpdateAction; version?: string }
  // options → 后台（可信）
  | { type: 'options/connection-state' }
  | { type: 'options/settings-get'; kind: SettingsKind; cursor?: string; limit?: number }
  | { type: 'options/settings-patch'; patch: BrowserSettingsPatch; baseRevision: string }
  | { type: 'options/settings-revision'; known: string }
  | { type: 'options/prefs-get' }
  | { type: 'options/prefs-set'; prefs: BrowserPrefs; baseRevision: string }
  | { type: 'options/sites-list' }
  | { type: 'options/site-revoke'; origin: string }
  | { type: 'options/commands' }
  | { type: 'options/update-status' }
  | { type: 'options/update-check' }
  | { type: 'options/update-open'; action: ExtensionUpdateAction; version?: string }
  | {
      type: 'options/provider-test';
      instanceId?: string;
      value?: import('./contract').JsonObject;
      secretOperations?: Record<string, import('./contract').SecretOperation>;
    }
  | { type: 'sidepanel/state'; refresh?: boolean }
  | { type: 'sidepanel/open-options'; section?: 'connection' | 'providers' }
  | { type: 'sidepanel/translate'; text?: string; stored?: boolean; overrides: TaskOverrides }
  | { type: 'sidepanel/load-document'; truncated?: boolean }
  | {
      type: 'sidepanel/load-file';
      title: string;
      text?: string;
      stored?: boolean;
      truncated?: boolean;
    }
  | { type: 'sidepanel/retry-failed'; overrides: TaskOverrides }
  | { type: 'sidepanel/confirm-image-ocr' }
  | { type: 'sidepanel/cancel-image-ocr' }
  | { type: 'sidepanel/stop' };

/** 后台 → 内容脚本。 */
export type ContentMessage =
  | { type: 'menu/translate-selection'; text: string }
  | {
      type: 'menu/page-start';
      scope: PageScope;
      displayMode: DisplayMode;
      overrides: TaskOverrides;
    }
  | { type: 'page/stop' }
  | { type: 'page/restore' }
  | { type: 'page/display'; displayMode: DisplayMode }
  | { type: 'page/retry-failed' }
  | { type: 'page/measure'; scope: PageScope }
  | { type: 'page/status' }
  | { type: 'page/toggle-mask' }
  | { type: 'config/changed' }
  | { type: 'hover/translate' }
  | { type: 'input/translate' };

export type TaskPollResult = { snapshot: BrowserTaskSnapshot };
export type SettingsReply = { snapshot: BrowserSettingsSnapshot };
export type { JsonObject };
