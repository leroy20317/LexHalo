import { DEFAULT_BEHAVIOR, DEFAULT_PREFS, DEFAULT_READING } from '../shared/messages';
import type {
  BrowserPrefs,
  DisplayMode,
  FloatSide,
  HoverKey,
  HoverMode,
  InputTarget,
  InputTrigger,
  SubtitleMode,
  SubtitleOrder,
  LoadingStyle,
  SelectionOpen,
  SelectionIconAt,
  SelectionTrigger,
  PageBehavior,
  PageScope,
  ReadingStyle,
  ScenePick,
  SelectionMark,
  SiteRule,
  TaskOverrides,
  ThemeMode,
} from '../shared/messages';
import { isReadingEmphasis } from '../shared/reading-style';
import { isRecord } from '../shared/validate';
import { validateBrowserSettingsPatch } from '../shared/contract';
import type { BrowserSettingsSnapshot } from '../shared/contract';
import { ClientError } from './client';
import { applyPatch, fetchSettingsPage } from './settings';

const PREFS_KEY = 'browserPrefs';
const HOST_RE = /^[a-z0-9.\-[\]:]{1,255}$/;
const LANG_RE = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{2,8})?$/;

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function readingOf(raw: unknown): ReadingStyle {
  const row = isRecord(raw) ? raw : {};
  const color = typeof row.textColor === 'string' ? row.textColor.trim() : '';
  const family = typeof row.fontFamily === 'string' ? row.fontFamily.trim() : '';
  return {
    emphasis: isReadingEmphasis(row.emphasis) ? row.emphasis : DEFAULT_READING.emphasis,
    fontScale: clamp(row.fontScale, 0.5, 2, DEFAULT_READING.fontScale),
    lineHeight: clamp(row.lineHeight, 1.2, 2.4, DEFAULT_READING.lineHeight),
    paragraphGap: clamp(row.paragraphGap, 0, 2, DEFAULT_READING.paragraphGap),
    textColor: /^#[0-9a-fA-F]{6}$/.test(color) ? color : '',
    fontWeight: clamp(row.fontWeight, 400, 700, DEFAULT_READING.fontWeight),
    italic: row.italic === true,
    fontFamily: /^[\p{L}\p{N}\s,-]{0,80}$/u.test(family) ? family : '',
  };
}

function languagesOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(raw.filter((item): item is string => typeof item === 'string' && LANG_RE.test(item))),
  ).slice(0, 40);
}

function idsOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string' && item.length > 0)
    .slice(0, 20);
}

function behaviorOf(raw: unknown): PageBehavior {
  const row = isRecord(raw) ? raw : {};
  const trigger: SelectionTrigger =
    row.selectionTrigger === 'dot' || row.selectionTrigger === 'instant'
      ? row.selectionTrigger
      : row.selectionMark === 'dot'
        ? 'dot'
        : 'icon';
  const mark: SelectionMark = trigger === 'dot' ? 'dot' : 'icon';
  const selectionOpen: SelectionOpen = row.selectionOpen === 'hover' ? 'hover' : 'click';
  const selectionIconAt: SelectionIconAt = row.selectionIconAt === 'line' ? 'line' : 'pointer';
  const loading: LoadingStyle =
    row.loading === 'text' || row.loading === 'none' || row.loading === 'skeleton'
      ? row.loading
      : 'spinner';
  const side: FloatSide = row.floatSide === 'left' ? 'left' : 'right';
  const minChars = clamp(row.minChars, 1, 80, DEFAULT_BEHAVIOR.minChars);
  const lineBreakMax = clamp(row.lineBreakMax, 20, 400, DEFAULT_BEHAVIOR.lineBreakMax);
  const floatTop = clamp(row.floatTop, 16, 2400, DEFAULT_BEHAVIOR.floatTop);
  const hoverDelay = clamp(row.hoverDelay, 200, 1200, DEFAULT_BEHAVIOR.hoverDelay);
  const subtitleScale = clamp(row.subtitleScale, 0.8, 1.6, DEFAULT_BEHAVIOR.subtitleScale);
  const hidden = hostList(row.floatHiddenSites);
  const inputHidden = hostList(row.inputHiddenSites);
  const hoverHidden = hostList(row.hoverHiddenSites);
  const hoverMode: HoverMode = row.hoverMode === 'translation' ? 'translation' : 'bilingual';
  const inputTarget: InputTarget =
    row.inputTarget === 'page' || row.inputTarget === 'nearby' ? row.inputTarget : 'default';
  const subtitleMode: SubtitleMode =
    row.subtitleMode === 'translation' || row.subtitleMode === 'inherit'
      ? row.subtitleMode
      : 'bilingual';
  const subtitleOrder: SubtitleOrder =
    row.subtitleOrder === 'target-first' ? 'target-first' : 'source-first';
  const hoverKey: HoverKey =
    row.hoverKey === 'off' ||
    row.hoverKey === 'ctrl' ||
    row.hoverKey === 'shift' ||
    row.hoverKey === 'alt' ||
    row.hoverKey === 'direct'
      ? row.hoverKey
      : 'alt';
  const inputTrigger: InputTrigger =
    row.inputTrigger === 'enter' || row.inputTrigger === 'slash' || row.inputTrigger === 'space'
      ? row.inputTrigger
      : row.inputSlash === true && row.inputTripleSpace === false
        ? 'slash'
        : 'space';
  const inputRepeats = clamp(row.inputRepeats, 2, 6, 3);
  const instanceId = (value: unknown) =>
    typeof value === 'string' && value.length <= 128 ? value : '';
  return {
    selectionMark: mark,
    selectionTrigger: trigger,
    selectionOpen,
    selectionIconAt,
    selectionSameLanguage: row.selectionSameLanguage !== false,
    minChars,
    translationFirst: row.translationFirst === true,
    translateTitle: row.translateTitle === true,
    sameLanguageNotice: row.sameLanguageNotice !== false,
    loading,
    lineBreak: row.lineBreak === true,
    lineBreakMax,
    translateToEnd: row.translateToEnd === true,
    continueOnSite: row.continueOnSite === true,
    onlyTranslationLanguages: languagesOf(row.onlyTranslationLanguages),
    floatBall: row.floatBall !== false,
    floatSide: side,
    floatMini: row.floatMini !== false,
    floatTop,
    floatHiddenSites: Array.from(new Set(hidden)),
    hoverKey,
    hoverDelay,
    hoverMode,
    hoverToggle: row.hoverToggle !== false,
    hoverInstanceId: instanceId(row.hoverInstanceId),
    hoverHiddenSites: Array.from(new Set(hoverHidden)),
    inputEnabled: row.inputEnabled !== false,
    inputTrigger,
    inputRepeats,
    inputTarget,
    inputInstanceId: instanceId(row.inputInstanceId),
    subtitleEnabled: row.subtitleEnabled !== false,
    subtitleAuto: row.subtitleAuto === true,
    subtitleShortcut: row.subtitleShortcut !== false,
    subtitleMode,
    subtitleOrder,
    subtitleScale,
    subtitleInstanceId: instanceId(row.subtitleInstanceId),
    inputSlash: inputTrigger === 'slash',
    inputTripleSpace: inputTrigger === 'space',
    inputHiddenSites: Array.from(new Set(inputHidden)),
    aiContext: row.aiContext === true,
    subtitleMergeFragments: row.subtitleMergeFragments !== false,
    subtitleDialogueOnly: row.subtitleDialogueOnly === true,
    privacyMask: row.privacyMask === true,
  };
}

function selectorsOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 160 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 20) break;
  }
  return out;
}

function hostList(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw
        .filter((item): item is string => typeof item === 'string' && HOST_RE.test(item))
        .slice(0, 200)
    : [];
}

function sceneOf(raw: unknown): ScenePick {
  const row = isRecord(raw) ? raw : {};
  return {
    instanceId: typeof row.instanceId === 'string' ? row.instanceId : '',
    expertId: typeof row.expertId === 'string' ? row.expertId : '',
    glossaryIds: idsOf(row.glossaryIds),
    sourceLang: typeof row.sourceLang === 'string' ? row.sourceLang : '',
    targetLang: typeof row.targetLang === 'string' ? row.targetLang : '',
  };
}

function siteRuleOf(raw: unknown): SiteRule | null {
  if (!isRecord(raw) || typeof raw.host !== 'string' || !HOST_RE.test(raw.host)) return null;
  const scope: PageScope | '' = raw.scope === 'page' || raw.scope === 'main' ? raw.scope : '';
  const displayMode: DisplayMode | '' =
    raw.displayMode === 'bilingual' || raw.displayMode === 'translation' ? raw.displayMode : '';
  const excludeSelectors = selectorsOf(raw.excludeSelectors);
  return {
    host: raw.host,
    autoTranslate: raw.autoTranslate === true,
    paused: raw.paused === true,
    scope,
    displayMode,
    sourceLang: typeof raw.sourceLang === 'string' ? raw.sourceLang : '',
    targetLang: typeof raw.targetLang === 'string' ? raw.targetLang : '',
    instanceId: typeof raw.instanceId === 'string' ? raw.instanceId : '',
    expertId: typeof raw.expertId === 'string' ? raw.expertId : '',
    glossaryIds: idsOf(raw.glossaryIds),
    ...(excludeSelectors.length > 0 ? { excludeSelectors } : {}),
  };
}

export function normalizePrefs(raw: unknown): BrowserPrefs {
  const row = isRecord(raw) ? raw : {};
  const scope: PageScope = row.pageScope === 'main' ? 'main' : 'page';
  const mode: DisplayMode = row.displayMode === 'translation' ? 'translation' : 'bilingual';
  const theme: ThemeMode = row.theme === 'light' || row.theme === 'dark' ? row.theme : 'system';
  const sites = Array.isArray(row.disabledSites)
    ? row.disabledSites
        .filter((item): item is string => typeof item === 'string' && HOST_RE.test(item))
        .slice(0, 200)
    : [];
  const siteRules = Array.isArray(row.siteRules)
    ? row.siteRules
        .map(siteRuleOf)
        .filter((item): item is SiteRule => item !== null)
        .slice(0, 100)
    : [];
  return {
    selectionIcon:
      typeof row.selectionIcon === 'boolean' ? row.selectionIcon : DEFAULT_PREFS.selectionIcon,
    contextMenu: typeof row.contextMenu === 'boolean' ? row.contextMenu : DEFAULT_PREFS.contextMenu,
    pageScope: scope,
    displayMode: mode,
    theme,
    disabledSites: Array.from(new Set(sites)),
    reading: readingOf(row.reading),
    autoTranslate: row.autoTranslate === true,
    alwaysLanguages: languagesOf(row.alwaysLanguages),
    neverLanguages: languagesOf(row.neverLanguages),
    siteRules,
    pageScene: sceneOf(row.pageScene),
    selectionScene: sceneOf(row.selectionScene),
    behavior: behaviorOf(row.behavior),
  };
}

export function isPrefsShape(raw: unknown): raw is BrowserPrefs {
  if (!isRecord(raw)) return false;
  const normalized = normalizePrefs(raw);
  return (
    typeof raw.selectionIcon === 'boolean' &&
    typeof raw.contextMenu === 'boolean' &&
    (raw.pageScope === 'page' || raw.pageScope === 'main') &&
    (raw.displayMode === 'bilingual' || raw.displayMode === 'translation') &&
    (raw.theme === 'system' || raw.theme === 'light' || raw.theme === 'dark') &&
    Array.isArray(raw.disabledSites) &&
    raw.disabledSites.every((item) => typeof item === 'string' && HOST_RE.test(item)) &&
    JSON.stringify(normalized.reading) === JSON.stringify(readingOf(raw.reading))
  );
}

export function composeOverrides(
  prefs: BrowserPrefs,
  host: string,
  kind: 'page' | 'selection',
  explicit: TaskOverrides,
): TaskOverrides {
  const site = prefs.siteRules.find((rule) => rule.host === host);
  const scene = kind === 'page' ? prefs.pageScene : prefs.selectionScene;
  const next: TaskOverrides = { ...explicit };
  const fill = (
    key: 'sourceLang' | 'targetLang' | 'instanceId' | 'expertId',
    siteValue: string,
    sceneValue: string,
  ) => {
    if (next[key]) return;
    if (site && siteValue) next[key] = siteValue;
    else if (sceneValue) next[key] = sceneValue;
  };
  fill('sourceLang', site?.sourceLang ?? '', scene.sourceLang);
  fill('targetLang', site?.targetLang ?? '', scene.targetLang);
  fill('instanceId', site?.instanceId ?? '', scene.instanceId);
  fill('expertId', site?.expertId ?? '', scene.expertId);
  if (next.glossaryIds === undefined) {
    if (site && site.glossaryIds.length > 0) next.glossaryIds = site.glossaryIds;
    else if (scene.glossaryIds.length > 0) next.glossaryIds = [...scene.glossaryIds];
  }
  return next;
}

export function autoStartFor(
  prefs: BrowserPrefs,
  host: string,
  granted: boolean,
  canTranslate: boolean,
):
  | { start: false }
  | { start: true; scope: PageScope; displayMode: DisplayMode; overrides: TaskOverrides } {
  const rule = prefs.siteRules.find((item) => item.host === host);
  if (!granted || !canTranslate || rule?.paused) return { start: false };
  const enabled = rule?.autoTranslate === true || prefs.autoTranslate;
  if (!enabled) return { start: false };
  if (rule?.sourceLang && prefs.neverLanguages.includes(rule.sourceLang)) return { start: false };
  if (
    rule?.sourceLang &&
    prefs.alwaysLanguages.length > 0 &&
    !prefs.alwaysLanguages.includes(rule.sourceLang)
  ) {
    return { start: false };
  }
  return {
    start: true,
    scope: rule?.scope || prefs.pageScope,
    displayMode: rule?.displayMode || prefs.displayMode,
    overrides: composeOverrides(prefs, host, 'page', {}),
  };
}

export interface PrefsState {
  prefs: BrowserPrefs;
  configRevision?: string;
}

export async function loadCachedPrefs(): Promise<BrowserPrefs> {
  const stored = await chrome.storage.local.get(PREFS_KEY);
  return normalizePrefs(stored[PREFS_KEY]);
}

export async function cachePrefs(
  snapshot: BrowserSettingsSnapshot,
): Promise<BrowserSettingsSnapshot> {
  const prefs = normalizePrefs(snapshot.browserPrefs);
  await chrome.storage.local.set({ [PREFS_KEY]: prefs });
  return snapshot;
}

export async function loadPrefsState(): Promise<PrefsState> {
  try {
    const snapshot = await cachePrefs(await fetchSettingsPage('preferences'));
    return {
      prefs: normalizePrefs(snapshot.browserPrefs),
      configRevision: snapshot.configRevision,
    };
  } catch {
    return { prefs: await loadCachedPrefs() };
  }
}

export async function loadPrefs(): Promise<BrowserPrefs> {
  return (await loadPrefsState()).prefs;
}

export async function savePrefs(
  prefs: BrowserPrefs,
  baseRevision: string,
): Promise<PrefsState & { configRevision: string }> {
  const clean = normalizePrefs(prefs);
  const patch = validateBrowserSettingsPatch({
    mutationId: `browser_prefs_${crypto.randomUUID()}`,
    kind: 'preferences',
    operation: 'set',
    value: { browserPrefs: clean },
  });
  if (!patch.ok) throw new ClientError('bad_request', '浏览器偏好格式无效', 400);
  const outcome = await applyPatch(patch.value, baseRevision);
  if (!outcome.ok) {
    throw new ClientError(
      outcome.code,
      outcome.message,
      outcome.status ?? 0,
      outcome.currentRevision,
    );
  }
  await chrome.storage.local.set({ [PREFS_KEY]: clean });
  return { prefs: clean, configRevision: outcome.result.configRevision };
}
