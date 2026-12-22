import type { SettingsKind } from '../shared/contract';
import type {
  ContentConfig,
  Failure,
  Message,
  PageScope,
  DisplayMode,
  TaskOverrides,
} from '../shared/messages';
import { isRevision } from '../shared/validate';
import type { GuardContext, SenderIdentity, SenderLike } from './guard';
import {
  asMessage,
  classifySender,
  isMessageAllowed,
  isHttpUrl,
  messageWithinLimit,
} from './guard';
import { setRestoreVisible } from './menus';
import {
  clearNotice,
  ensureContent,
  injectTabFrames,
  loadProgress,
  saveProgress,
  sendToContent,
  takeNotice,
} from './pages';
import { autoStartFor, isPrefsShape, loadPrefs, loadPrefsState, savePrefs } from './prefs';
import {
  grantedSites,
  hasSiteGrant,
  hostOfPattern,
  originPattern,
  reconcileSites,
  revokeSite,
} from './sites';
import {
  applyPatch,
  checkRevision,
  fetchSettingsPage,
  getConnection,
  getSummary,
  invalidateCaches,
  loadAllSettings,
  toFailure,
  validatePatch,
} from './settings';
import {
  cancelPendingImageOcr,
  confirmPendingImageOcr,
  loadDocumentSession,
  loadStoredDocument,
  openSidePanel,
  rememberSideText,
  retryFailedSideParagraphs,
  sideState,
  stopSide,
  translateSide,
} from './sidepanel';
import {
  cancelAllTasks,
  cancelTabTasks,
  cancelTask,
  createTask,
  pollTask,
  probeInstance,
  showClientSelection,
} from './tasks';
import {
  checkExtensionUpdate,
  getExtensionUpdateStatus,
  openExtensionUpdateAction,
} from './updater';

type Content = Extract<SenderIdentity, { role: 'content' }>;
const KINDS: SettingsKind[] = ['all', 'providers', 'experts', 'glossaries', 'preferences'];
const CURSOR_RE = /^[A-Za-z0-9_.~%=-]{1,512}$/;
const UPDATE_ACTIONS = new Set(['download', 'download_and_open', 'extensions', 'release']);

function isUpdateAction(
  value: unknown,
): value is 'download' | 'download_and_open' | 'extensions' | 'release' {
  return typeof value === 'string' && UPDATE_ACTIONS.has(value);
}

function bad(message = '请求无效'): Failure {
  return { ok: false, code: 'bad_request', message };
}

function validOverrides(value: unknown): value is TaskOverrides {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  for (const key of ['sourceLang', 'targetLang', 'instanceId', 'expertId']) {
    const item = row[key];
    if (item !== undefined && (typeof item !== 'string' || item.length > 128)) return false;
  }
  const ids = row.glossaryIds;
  return (
    ids === undefined ||
    (Array.isArray(ids) &&
      ids.length <= 50 &&
      ids.every((id) => typeof id === 'string' && id.length <= 128))
  );
}

async function validTab(tabId: unknown): Promise<number | null> {
  if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) return null;
  try {
    await chrome.tabs.get(tabId);
    return tabId;
  } catch {
    return null;
  }
}

export async function handleMessage(
  raw: unknown,
  sender: SenderLike,
  ctx: GuardContext,
): Promise<unknown> {
  const identity = classifySender(sender, ctx);
  const message = asMessage(raw);
  if (!identity || !message || !isMessageAllowed(identity.role, message.type)) {
    return { ok: false, code: 'forbidden_sender', message: '消息来源不被允许' } satisfies Failure;
  }
  if (!messageWithinLimit(message)) return bad('消息过大');
  if (identity.role === 'content') return handleContent(identity, message);
  if (identity.role === 'popup') return handlePopup(message);
  if (identity.role === 'sidepanel') return handleSide(message);
  return handleOptions(message);
}

async function persistBrowserPrefs(prefs: unknown, baseRevision: string) {
  if (!isPrefsShape(prefs)) return bad('偏好格式无效');
  try {
    const saved = await savePrefs(prefs, baseRevision);
    return { ok: true as const, ...saved };
  } catch (error) {
    return toFailure(error);
  }
}

async function handleContent(identity: Content, message: Message): Promise<unknown> {
  switch (message.type) {
    case 'content/config': {
      const [summary, prefs] = await Promise.all([getSummary(), loadPrefs()]);
      let host = '';
      let hostDisabled: boolean;
      try {
        host = new URL(identity.url).hostname;
        hostDisabled = prefs.disabledSites.includes(host);
      } catch {
        hostDisabled = true;
      }
      const siteRule = host ? prefs.siteRules.find((rule) => rule.host === host) : undefined;
      const config: ContentConfig = {
        iconEnabled: prefs.selectionIcon && !hostDisabled,
        theme: prefs.theme,
        displayMode: prefs.displayMode,
        pageScope: prefs.pageScope,
        reading: prefs.reading,
        behavior: prefs.behavior,
        excludeSelectors: siteRule?.excludeSelectors ?? [],
        summary,
      };
      return { ok: true, config };
    }
    case 'content/auto-start': {
      if (identity.frameId !== 0) return { ok: true, start: false };
      const [prefs, connection] = await Promise.all([loadPrefs(), getConnection()]);
      let host: string;
      let granted: boolean;
      try {
        host = new URL(identity.url).hostname;
        granted = await hasSiteGrant(identity.url);
      } catch {
        return { ok: true, start: false };
      }
      return { ok: true, ...autoStartFor(prefs, host, granted, connection.canTranslate) };
    }
    case 'content/send-side': {
      if (typeof message.text !== 'string' || !message.text.trim()) return bad('没有可发送的原文');
      return rememberSideText(identity.tabId, message.text.trim());
    }
    case 'content/open-reading': {
      if (typeof chrome.tabs?.create === 'function') {
        await chrome.tabs.create({ url: chrome.runtime.getURL('options.html#reading') });
      } else {
        await chrome.runtime.openOptionsPage();
      }
      return { ok: true };
    }
    case 'content/open-float': {
      if (typeof chrome.tabs?.create === 'function') {
        await chrome.tabs.create({ url: chrome.runtime.getURL('options.html#float') });
      } else {
        await chrome.runtime.openOptionsPage();
      }
      return { ok: true };
    }
    case 'content/float-move': {
      if (identity.frameId !== 0) return { ok: true };
      if (typeof message.top !== 'number' || !Number.isFinite(message.top)) return bad();
      if (message.side !== undefined && message.side !== 'left' && message.side !== 'right') {
        return bad();
      }
      const floatTop = Math.min(2400, Math.max(16, Math.round(message.top)));
      const state = await loadPrefsState();
      const floatSide = message.side ?? state.prefs.behavior.floatSide;
      if (
        state.prefs.behavior.floatTop !== floatTop ||
        state.prefs.behavior.floatSide !== floatSide
      ) {
        const result = await persistBrowserPrefs(
          { ...state.prefs, behavior: { ...state.prefs.behavior, floatTop, floatSide } },
          state.configRevision ?? '',
        );
        if (!result.ok) return result;
      }
      return { ok: true, floatTop, floatSide };
    }
    case 'client/show-selection':
      return showClientSelection(message.text);
    case 'task/create':
      return createTask(identity, message.payload);
    case 'task/poll':
      return typeof message.taskId === 'string'
        ? pollTask(identity, message.taskId, message.afterCursor)
        : bad();
    case 'task/cancel':
      return typeof message.taskId === 'string' ? cancelTask(identity, message.taskId) : bad();
    case 'page/progress': {
      if (identity.frameId !== 0) return bad();
      const p = message.progress;
      if (
        !p ||
        typeof p.total !== 'number' ||
        typeof p.translated !== 'number' ||
        typeof p.failed !== 'number'
      ) {
        return bad();
      }
      await saveProgress(identity.tabId, p);
      await setRestoreVisible(p.state !== 'idle' && p.translated > 0);
      return { ok: true };
    }
    default:
      return bad();
  }
}

async function handlePopup(message: Message): Promise<unknown> {
  switch (message.type) {
    case 'popup/state': {
      const tabId = await validTab(message.tabId);
      if (tabId === null) return bad('标签页不可用');
      const tab = await chrome.tabs.get(tabId);
      const supported = isHttpUrl(tab.url);
      const [summary, siteGranted] = await Promise.all([
        getSummary(),
        supported ? hasSiteGrant(tab.url as string) : Promise.resolve(false),
        supported ? injectTabFrames(tabId) : Promise.resolve(),
      ]);
      return {
        ok: true,
        summary,
        supported,
        host: supported ? new URL(tab.url as string).hostname : '',
        siteGranted,
        progress: await loadProgress(tabId),
        notice: await takeNotice(tabId),
      };
    }
    case 'popup/measure': {
      const tabId = await validTab(message.tabId);
      if (tabId === null || (message.scope !== 'page' && message.scope !== 'main')) return bad();
      const injected = await ensureContent(tabId, 0);
      if (!injected.ok) return injected;
      return sendToContent(tabId, 0, injected.documentId, {
        type: 'page/measure',
        scope: message.scope as PageScope,
      });
    }
    case 'popup/page-start': {
      const tabId = await validTab(message.tabId);
      const scope = message.scope as PageScope;
      const mode = message.displayMode as DisplayMode;
      if (
        tabId === null ||
        !['page', 'main'].includes(scope) ||
        !['bilingual', 'translation'].includes(mode)
      )
        return bad();
      if (!validOverrides(message.overrides)) return bad();
      const injected = await ensureContent(tabId, 0);
      if (!injected.ok) return injected;
      await clearNotice(tabId);
      return sendToContent(tabId, 0, injected.documentId, {
        type: 'menu/page-start',
        scope,
        displayMode: mode,
        overrides: message.overrides,
      });
    }
    case 'popup/page-stop':
    case 'popup/page-restore': {
      const tabId = await validTab(message.tabId);
      if (tabId === null) return bad();
      const type = message.type === 'popup/page-stop' ? 'page/stop' : 'page/restore';
      return sendToContent(tabId, 0, undefined, { type });
    }
    case 'popup/page-display': {
      const tabId = await validTab(message.tabId);
      const mode = message.displayMode;
      if (tabId === null || (mode !== 'bilingual' && mode !== 'translation')) return bad();
      return sendToContent(tabId, 0, undefined, { type: 'page/display', displayMode: mode });
    }
    case 'popup/page-retry': {
      const tabId = await validTab(message.tabId);
      if (tabId === null) return bad();
      return sendToContent(tabId, 0, undefined, { type: 'page/retry-failed' });
    }
    case 'popup/open-options': {
      const section = message.section;
      const hashes = new Set(['connection', 'browser', 'reading', 'providers']);
      if (section !== undefined && !hashes.has(section)) return bad();
      if (section && typeof chrome.tabs?.create === 'function') {
        await chrome.tabs.create({ url: chrome.runtime.getURL(`options.html#${section}`) });
      } else {
        await chrome.runtime.openOptionsPage();
      }
      return { ok: true };
    }
    case 'popup/open-side-panel':
      return openSidePanel();
    case 'popup/load-document':
      return loadStoredDocument(message.truncated === true);
    case 'popup/site-grant-changed':
      await reconcileSites();
      return { ok: true };
    case 'popup/prefs-set':
      return persistBrowserPrefs(message.prefs, message.baseRevision);
    case 'popup/update-status':
      return { ok: true, update: await getExtensionUpdateStatus({ refreshIfStale: true }) };
    case 'popup/update-open': {
      if (!isUpdateAction(message.action)) return bad();
      if (
        message.version !== undefined &&
        (typeof message.version !== 'string' || message.version.length > 32)
      ) {
        return bad();
      }
      return openExtensionUpdateAction(message.action, message.version);
    }
    default:
      return bad();
  }
}

async function handleOptions(message: Message): Promise<unknown> {
  switch (message.type) {
    case 'options/connection-state': {
      invalidateCaches();
      const connection = await getConnection(0);
      return { ok: true, connection };
    }
    case 'options/settings-get': {
      if (!KINDS.includes(message.kind)) return bad();
      if (message.cursor !== undefined && !CURSOR_RE.test(message.cursor)) return bad();
      const limit = message.limit;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200))
        return bad();
      try {
        const snapshot =
          message.kind === 'all' && !message.cursor
            ? await loadAllSettings()
            : await fetchSettingsPage(message.kind, message.cursor, limit);
        return { ok: true, snapshot };
      } catch (error) {
        return toFailure(error);
      }
    }
    case 'options/settings-patch': {
      if (!validatePatch(message.patch)) return bad('修改内容无效');
      const outcome = await applyPatch(message.patch, message.baseRevision);
      if (outcome.ok) return { ok: true, result: outcome.result };
      return outcome;
    }
    case 'options/settings-revision':
      return isRevision(message.known) ? checkRevision(message.known) : bad();
    case 'options/prefs-get':
      return { ok: true, ...(await loadPrefsState()) };
    case 'options/prefs-set':
      return persistBrowserPrefs(message.prefs, message.baseRevision);
    case 'options/sites-list': {
      const prefs = await loadPrefs();
      const sites = (await grantedSites()).map((pattern) => ({
        pattern,
        host: hostOfPattern(pattern),
        disabled: prefs.disabledSites.includes(hostOfPattern(pattern).replace(/:\d+$/, '')),
      }));
      return { ok: true, sites };
    }
    case 'options/site-revoke': {
      if (typeof message.origin !== 'string' || !(await grantedSites()).includes(message.origin))
        return bad();
      await cancelAllTasks().catch(() => undefined);
      const removed = await revokeSite(message.origin);
      return removed
        ? { ok: true }
        : { ok: false, code: 'revoke_failed', message: '无法撤销该站点授权' };
    }
    case 'options/provider-test': {
      const hasId = typeof message.instanceId === 'string' && message.instanceId.trim().length > 0;
      const hasDraft =
        typeof message.value === 'object' &&
        message.value !== null &&
        !Array.isArray(message.value);
      if (!hasId && !hasDraft) return bad();
      return probeInstance({
        instanceId: hasId ? message.instanceId : undefined,
        value: hasDraft ? message.value : undefined,
        secretOperations: message.secretOperations,
      });
    }
    case 'options/commands': {
      const commands = await chrome.commands.getAll();
      return {
        ok: true,
        commands: commands.map((item) => ({
          name: item.name ?? '',
          description: item.description ?? '',
          shortcut: item.shortcut ?? '',
        })),
      };
    }
    case 'options/update-status':
      return { ok: true, update: await getExtensionUpdateStatus({ refreshIfStale: true }) };
    case 'options/update-check':
      return { ok: true, update: await checkExtensionUpdate({ force: true }) };
    case 'options/update-open': {
      if (!isUpdateAction(message.action)) return bad();
      if (
        message.version !== undefined &&
        (typeof message.version !== 'string' || message.version.length > 32)
      ) {
        return bad();
      }
      return openExtensionUpdateAction(message.action, message.version);
    }
    default:
      return bad();
  }
}

async function handleSide(message: Message): Promise<unknown> {
  switch (message.type) {
    case 'sidepanel/state':
      return sideState(message.refresh === true);
    case 'sidepanel/open-options': {
      const section = message.section;
      const hashes = new Set(['connection', 'providers']);
      if (section !== undefined && !hashes.has(section)) return bad();
      if (section && typeof chrome.tabs?.create === 'function') {
        await chrome.tabs.create({ url: chrome.runtime.getURL(`options.html#${section}`) });
      } else {
        await chrome.runtime.openOptionsPage();
      }
      return { ok: true };
    }
    case 'sidepanel/load-document':
      return loadStoredDocument(message.truncated === true);
    case 'sidepanel/load-file': {
      const title = typeof message.title === 'string' ? message.title.trim().slice(0, 120) : '';
      let text = typeof message.text === 'string' ? message.text : '';
      if (message.stored === true) {
        const stored = await chrome.storage.session.get('lexhaloDocument');
        text = typeof stored.lexhaloDocument === 'string' ? stored.lexhaloDocument : '';
        await chrome.storage.session.remove('lexhaloDocument');
      }
      return loadDocumentSession(title || '文档阅读', text, message.truncated === true);
    }
    case 'sidepanel/retry-failed':
      if (!validOverrides(message.overrides)) return bad();
      return retryFailedSideParagraphs(message.overrides);
    case 'sidepanel/confirm-image-ocr':
      return confirmPendingImageOcr();
    case 'sidepanel/cancel-image-ocr':
      return cancelPendingImageOcr();
    case 'sidepanel/translate': {
      if (!validOverrides(message.overrides)) return bad();
      let text = typeof message.text === 'string' ? message.text : '';
      if (message.stored === true) {
        const stored = await chrome.storage.session.get('lexhaloDraft');
        text = typeof stored.lexhaloDraft === 'string' ? stored.lexhaloDraft : '';
        await chrome.storage.session.remove('lexhaloDraft');
      }
      return translateSide(text, message.overrides);
    }
    case 'sidepanel/stop':
      return stopSide();
    default:
      return bad();
  }
}

export async function onTabNavigated(tabId: number): Promise<void> {
  await cancelTabTasks(tabId).catch(() => undefined);
}

export { originPattern };
