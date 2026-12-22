import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runBrowserCommand } from '../src/background/commands';
import { initStorageAccess } from '../src/background/client';
import { classifySender, isMessageAllowed } from '../src/background/guard';
import { MENU_IDS, handleMenuClick, rebuildMenus } from '../src/background/menus';
import { handleMessage } from '../src/background/router';
import { validateCreate } from '../src/background/tasks';
import { invalidateCaches } from '../src/background/settings';
import { reconcileSites } from '../src/background/sites';
import {
  UPDATE_CACHE_KEY,
  buildExtensionZipUrl,
  checkExtensionUpdate,
  clearExtensionUpdateCache,
  compareVersions,
  extensionsPageUrl,
  extractReleaseTagFromUrl,
  normalizeReleaseTag,
  parseVersion,
} from '../src/background/updater';
import { DEFAULT_PREFS, type BrowserPrefs } from '../src/shared/messages';

interface MockStorageArea {
  data: Record<string, unknown>;
  accessLevel?: string;
  get: (key?: string | string[]) => Promise<Record<string, unknown>>;
  set: (items: Record<string, unknown>) => Promise<void>;
  remove: (keys: string | string[]) => Promise<void>;
  setAccessLevel: (opts: { accessLevel: string }) => Promise<void>;
}

function createStorageArea(): MockStorageArea {
  const area: MockStorageArea = {
    data: {},
    async get(key) {
      if (!key) return { ...area.data };
      if (typeof key === 'string') return { [key]: area.data[key] };
      const out: Record<string, unknown> = {};
      for (const k of key) out[k] = area.data[k];
      return out;
    },
    async set(items) {
      Object.assign(area.data, items);
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete area.data[k];
    },
    async setAccessLevel(opts) {
      area.accessLevel = opts.accessLevel;
    },
  };
  return area;
}

const EXT_ID = 'lexhalo-test-ext-id';
const BASE_URL = `chrome-extension://${EXT_ID}/`;
const GUARD_CTX = { extensionId: EXT_ID, baseUrl: BASE_URL };
const VALID_REV = 'rev_20261104_abcdef123456';
const NEXT_REV = 'rev_20261104_abcdef654321';

let localArea: MockStorageArea;
let sessionArea: MockStorageArea;
let createdMenus: chrome.contextMenus.CreateProperties[];
let badges: Record<number, string>;

beforeEach(() => {
  localArea = createStorageArea();
  sessionArea = createStorageArea();
  createdMenus = [];
  badges = {};
  invalidateCaches();
  void clearExtensionUpdateCache();

  const chromeMock = {
    runtime: {
      id: EXT_ID,
      lastError: undefined,
      getManifest: () => ({ version: '1.7.2' }),
      getURL: (p: string) => `${BASE_URL}${p.replace(/^\//, '')}`,
      openOptionsPage: vi.fn(async () => undefined),
    },
    storage: {
      local: localArea,
      session: sessionArea,
    },
    permissions: {
      getAll: vi.fn(async () => ({ origins: ['https://example.com/*'] })),
      contains: vi.fn(async ({ origins }: { origins?: string[] }) =>
        Boolean(origins?.[0]?.startsWith('https://example.com')),
      ),
      remove: vi.fn(async () => true),
    },
    scripting: {
      getRegisteredContentScripts: vi.fn(async () => []),
      registerContentScripts: vi.fn(async () => undefined),
      unregisterContentScripts: vi.fn(async () => undefined),
      executeScript: vi.fn(async () => [{ documentId: 'doc-main-1' }]),
    },
    tabs: {
      create: vi.fn(async (props: { url?: string }) => ({ id: 88, url: props.url })),
      get: vi.fn(async (tabId: number) => ({
        id: tabId,
        url: tabId === 99 ? 'chrome://extensions' : 'https://example.com/article',
      })),
      query: vi.fn(async () => []),
      sendMessage: vi.fn(async () => ({ ok: true })),
    },
    action: {
      setBadgeText: vi.fn(async ({ tabId, text }: { tabId: number; text: string }) => {
        badges[tabId] = text;
      }),
      setBadgeBackgroundColor: vi.fn(async () => undefined),
      setTitle: vi.fn(async () => undefined),
    },
    contextMenus: {
      removeAll: vi.fn(async () => {
        createdMenus = [];
      }),
      create: vi.fn((props: chrome.contextMenus.CreateProperties, cb?: () => void) => {
        createdMenus.push(props);
        cb?.();
      }),
      update: vi.fn((_id: string, _props: unknown, cb?: () => void) => {
        cb?.();
      }),
    },
  };
  vi.stubGlobal('chrome', chromeMock);
});

function mockBrowserPrefsClient(
  initial: BrowserPrefs = structuredClone(DEFAULT_PREFS),
  scopes = ['settings:read', 'settings:write', 'translate'],
) {
  let prefs = initial;
  let revision = VALID_REV;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/capabilities')) {
      return Response.json({
        protocolVersion: 1,
        clientVersion: '1.0.0',
        connectionId: 'conn_1',
        scopes,
        configRevision: revision,
      });
    }
    if (url.endsWith('/settings') && init?.method === 'PATCH') {
      const patch = JSON.parse(String(init.body));
      if ((init.headers as Record<string, string>)['If-Match'] !== `"${revision}"`) {
        return Response.json(
          {
            error: {
              code: 'revision_conflict',
              message: '配置已变化，请重新读取',
              currentRevision: revision,
            },
          },
          { status: 412 },
        );
      }
      prefs = patch.value.browserPrefs;
      revision = NEXT_REV;
      return Response.json({
        mutationId: patch.mutationId,
        configRevision: revision,
        status: 'applied',
        entity: { browserPrefs: prefs },
      });
    }
    if (url.includes('/settings?')) {
      return Response.json({
        configRevision: revision,
        providers: [],
        experts: [],
        glossaries: [],
        translatePrefs: {},
        scenePrefs: {},
        browserPrefs: prefs,
      });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  localArea.data.connectionToken = 'lh_valid_token_1234567890';
  return {
    fetchMock,
    current: () => prefs,
    restore: (next: BrowserPrefs) => {
      prefs = next;
      revision = NEXT_REV;
    },
  };
}

describe('background storage, sender guard, and settings/task security', () => {
  it('accepts multiple subtitle lines as one page batch', () => {
    const segments = [
      { id: 'sub-0', text: 'The harbour was still dark.', textVersion: 1 },
      { id: 'sub-1', text: 'The boats were quiet.', textVersion: 1 },
    ];
    const base = {
      requestId: 'req_subtitle_batch_01',
      pageSessionId: 'sb_subtitle_page_01',
      overrides: { targetLang: 'zh-CN' },
      segments,
    };
    expect(validateCreate({ ...base, kind: 'page' })).toBe(true);
    expect(validateCreate({ ...base, kind: 'selection' })).toBe(false);
  });

  it('injects content.js into already open http pages', async () => {
    (
      chrome.tabs.query as unknown as { mockResolvedValueOnce: (tabs: chrome.tabs.Tab[]) => void }
    ).mockResolvedValueOnce([{ id: 5, url: 'https://example.com/article' } as chrome.tabs.Tab]);
    await reconcileSites();
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 5, allFrames: true },
      files: ['content.js'],
    });
  });

  it('locks local and session storage access level to TRUSTED_CONTEXTS', async () => {
    await initStorageAccess();
    expect(localArea.accessLevel).toBe('TRUSTED_CONTEXTS');
    expect(sessionArea.accessLevel).toBe('TRUSTED_CONTEXTS');
  });

  it('classifies options, popup, and content senders and blocks untrusted or cross-role messages', async () => {
    const optionsSender = { id: EXT_ID, url: `${BASE_URL}options.html` };
    const popupSender = { id: EXT_ID, url: `${BASE_URL}popup.html` };
    const contentSender = {
      id: EXT_ID,
      url: 'https://example.com/post',
      frameId: 0,
      documentId: 'doc-1',
      tab: { id: 1, url: 'https://example.com/post' },
    };
    const foreignSender = { id: 'other-extension', url: `${BASE_URL}options.html` };
    const chromePageSender = {
      id: EXT_ID,
      url: 'chrome://settings',
      frameId: 0,
      documentId: 'doc-2',
      tab: { id: 2, url: 'chrome://settings' },
    };

    expect(classifySender(optionsSender, GUARD_CTX)).toEqual({ role: 'options' });
    expect(classifySender(popupSender, GUARD_CTX)).toEqual({ role: 'popup' });
    expect(classifySender(contentSender, GUARD_CTX)?.role).toBe('content');
    expect(classifySender(foreignSender, GUARD_CTX)).toBeNull();
    expect(classifySender(chromePageSender, GUARD_CTX)).toBeNull();

    expect(isMessageAllowed('content', 'content/float-move')).toBe(true);
    expect(isMessageAllowed('content', 'content/open-float')).toBe(true);
    expect(isMessageAllowed('popup', 'content/float-move')).toBe(false);
    expect(isMessageAllowed('content', 'options/settings-patch')).toBe(false);
    expect(isMessageAllowed('popup', 'options/settings-patch')).toBe(false);
    expect(isMessageAllowed('options', 'options/settings-patch')).toBe(true);
    expect(isMessageAllowed('options', 'options/connection-state')).toBe(true);

    const denied = await handleMessage(
      { type: 'options/settings-patch', patch: {}, baseRevision: VALID_REV },
      contentSender,
      GUARD_CTX,
    );
    expect(denied).toMatchObject({ ok: false, code: 'forbidden_sender' });
  });

  it('reads client browser preferences, saves them with the displayed revision, and caches only after success', async () => {
    const client = mockBrowserPrefsClient({ ...DEFAULT_PREFS, theme: 'dark' });
    localArea.data.browserPrefs = { ...DEFAULT_PREFS, theme: 'light' };
    const sender = { id: EXT_ID, url: `${BASE_URL}options.html` };
    const loaded = await handleMessage({ type: 'options/prefs-get' }, sender, GUARD_CTX);
    expect(loaded).toMatchObject({ ok: true, prefs: { theme: 'dark' }, configRevision: VALID_REV });
    const next = { ...DEFAULT_PREFS, theme: 'dark' as const, contextMenu: false };
    const saved = await handleMessage(
      { type: 'options/prefs-set', prefs: next, baseRevision: VALID_REV },
      sender,
      GUARD_CTX,
    );
    expect(saved).toMatchObject({ ok: true, configRevision: NEXT_REV, prefs: next });
    expect(client.current()).toEqual(next);
    expect(localArea.data.browserPrefs).toEqual(next);
    const patchCall = client.fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({
      kind: 'preferences',
      operation: 'set',
      value: { browserPrefs: next },
    });
  });

  it('uses client defaults when browser preferences have not been configured', async () => {
    const client = mockBrowserPrefsClient({} as BrowserPrefs);
    localArea.data.browserPrefs = { ...DEFAULT_PREFS, theme: 'dark', contextMenu: false };
    const loaded = await handleMessage(
      { type: 'options/prefs-get' },
      { id: EXT_ID, url: `${BASE_URL}options.html` },
      GUARD_CTX,
    );
    expect(loaded).toMatchObject({ ok: true, prefs: DEFAULT_PREFS, configRevision: VALID_REV });
    expect(localArea.data.browserPrefs).toEqual(DEFAULT_PREFS);
    expect(client.fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });

  it('keeps preferences on revision conflict and reads restored client preferences', async () => {
    const client = mockBrowserPrefsClient();
    const sender = { id: EXT_ID, url: `${BASE_URL}options.html` };
    await handleMessage({ type: 'options/prefs-get' }, sender, GUARD_CTX);
    client.restore({ ...DEFAULT_PREFS, contextMenu: false, theme: 'dark' });
    const conflict = await handleMessage(
      {
        type: 'options/prefs-set',
        prefs: { ...DEFAULT_PREFS, theme: 'light' },
        baseRevision: VALID_REV,
      },
      sender,
      GUARD_CTX,
    );
    expect(conflict).toMatchObject({
      ok: false,
      code: 'revision_conflict',
      currentRevision: NEXT_REV,
    });
    expect(client.current().theme).toBe('dark');
    expect(localArea.data.browserPrefs).toEqual(DEFAULT_PREFS);
    const loaded = await handleMessage({ type: 'options/prefs-get' }, sender, GUARD_CTX);
    expect(loaded).toMatchObject({
      ok: true,
      configRevision: NEXT_REV,
      prefs: { contextMenu: false, theme: 'dark' },
    });
  });

  it('rejects offline preference writes and preserves the last cached preferences', async () => {
    const client = mockBrowserPrefsClient();
    const sender = { id: EXT_ID, url: `${BASE_URL}popup.html` };
    localArea.data.browserPrefs = structuredClone(DEFAULT_PREFS);
    client.fetchMock.mockRejectedValue(new Error('offline'));
    const saved = await handleMessage(
      {
        type: 'popup/prefs-set',
        prefs: { ...DEFAULT_PREFS, theme: 'dark' },
        baseRevision: VALID_REV,
      },
      sender,
      GUARD_CTX,
    );
    expect(saved).toMatchObject({ ok: false });
    expect(localArea.data.browserPrefs).toEqual(DEFAULT_PREFS);
  });

  it('saves the float ball offset from the top frame and opens float settings', async () => {
    mockBrowserPrefsClient();
    const sender = {
      id: EXT_ID,
      url: 'https://example.com/post',
      frameId: 0,
      documentId: 'doc-1',
      tab: { id: 1, url: 'https://example.com/post' },
    };
    const moved = await handleMessage(
      { type: 'content/float-move', top: 480.4 },
      sender,
      GUARD_CTX,
    );
    expect(moved).toMatchObject({ ok: true, floatTop: 480 });
    const stored = localArea.data.browserPrefs as { behavior: { floatTop: number } };
    expect(stored.behavior.floatTop).toBe(480);
    const frame = await handleMessage(
      { type: 'content/float-move', top: 80 },
      { ...sender, frameId: 1 },
      GUARD_CTX,
    );
    expect(frame).toMatchObject({ ok: true });
    expect(stored.behavior.floatTop).toBe(480);
    const rejected = await handleMessage(
      { type: 'content/float-move', top: Number.NaN },
      sender,
      GUARD_CTX,
    );
    expect(rejected).toMatchObject({ ok: false });
    await handleMessage({ type: 'content/open-float' }, sender, GUARD_CTX);
    expect(chrome.tabs.create).toHaveBeenCalledWith({ url: `${BASE_URL}options.html#float` });
  });

  it('connects automatically without a token, never leaks prompt secrets to content, and does not cache offline status', async () => {
    let online = false;
    const fetchMock = vi.fn(async (url: string) => {
      if (!online) throw new TypeError('Failed to fetch');
      if (url.endsWith('/capabilities')) {
        return new Response(
          JSON.stringify({
            protocolVersion: 1,
            clientVersion: '0.1.0',
            connectionId: 'browser-auto',
            scopes: ['settings:read', 'settings:write', 'translate', 'tasks:read', 'tasks:write'],
            configRevision: VALID_REV,
          }),
          { status: 200 },
        );
      }
      if (url.includes('/settings?')) {
        return new Response(
          JSON.stringify({
            configRevision: VALID_REV,
            providers: [
              {
                id: 'openai-1',
                name: 'OpenAI 主力',
                type: 'openai',
                enabled: true,
                isDefault: true,
                secretFields: { apiKey: true },
              },
            ],
            experts: [
              { id: 'exp-1', name: '技术专家', enabled: true, systemPrompt: 'secret-prompt' },
            ],
            glossaries: [{ id: 'gls-1', name: '核心术语', enabled: true, entries: [] }],
            translatePrefs: { primaryTargetLang: 'zh-CN', autoDetectSource: true },
            scenePrefs: { defaultExpertId: 'exp-1', defaultGlossaryIds: ['gls-1'] },
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const optionsSender = { id: EXT_ID, url: `${BASE_URL}options.html` };
    const contentSender = {
      id: EXT_ID,
      url: 'https://example.com/news',
      frameId: 0,
      documentId: 'doc-news',
      tab: { id: 5, url: 'https://example.com/news' },
    };

    // First call while desktop client is still starting returns offline and is NOT cached
    const initialCfg = (await handleMessage(
      { type: 'content/config' },
      contentSender,
      GUARD_CTX,
    )) as { ok: boolean; config: { summary: { connection: { phase: string } } } };
    expect(initialCfg.ok).toBe(true);
    expect(initialCfg.config.summary.connection.phase).toBe('offline');

    // Once desktop client comes online, next request immediately connects without waiting 30s
    online = true;
    const contentCfg = (await handleMessage(
      { type: 'content/config' },
      contentSender,
      GUARD_CTX,
    )) as { ok: boolean; config: { summary: { connection: { phase: string } } } };
    expect(contentCfg.ok).toBe(true);
    expect(contentCfg.config.summary.connection.phase).toBe('connected');
    expect(JSON.stringify(contentCfg)).not.toContain('secret-prompt');

    // Simulate desktop toggle turned off (403 browser_disabled)
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'browser_disabled',
              message: '浏览器插件连接未开启，请在 LexHalo 客户端「浏览器与接口」中开启',
            },
          }),
          { status: 403 },
        ),
    );
    const afterDisable = (await handleMessage(
      { type: 'options/connection-state' },
      optionsSender,
      GUARD_CTX,
    )) as { ok: boolean; connection: { phase: string; message: string } };
    expect(afterDisable.connection.phase).toBe('forbidden');
    expect(afterDisable.connection.message).toContain('浏览器插件连接未开启');
  });

  it('sends If-Match on PATCH /settings and surfaces 412 revision conflict with currentRevision', async () => {
    let capturedIfMatch = '';
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/capabilities')) {
        return new Response(
          JSON.stringify({
            protocolVersion: 1,
            clientVersion: '0.1.0',
            connectionId: 'conn_1',
            scopes: ['settings:write', 'translate'],
            configRevision: VALID_REV,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/settings') && init?.method === 'PATCH') {
        capturedIfMatch = (init.headers as Record<string, string>)['If-Match'] ?? '';
        return new Response(
          JSON.stringify({
            error: {
              code: 'revision_conflict',
              message: '配置已被其他端修改',
              currentRevision: NEXT_REV,
            },
          }),
          { status: 412 },
        );
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const optionsSender = { id: EXT_ID, url: `${BASE_URL}options.html` };
    const patchRes = (await handleMessage(
      {
        type: 'options/settings-patch',
        baseRevision: VALID_REV,
        patch: {
          mutationId: 'mut_1234567890',
          kind: 'providerOrder',
          operation: 'reorder',
          value: ['openai-1'],
        },
      },
      optionsSender,
      GUARD_CTX,
    )) as { ok: boolean; code: string; status: number; currentRevision?: string };

    expect(capturedIfMatch).toBe(`"${VALID_REV}"`);
    expect(patchRes.ok).toBe(false);
    expect(patchRes.status).toBe(412);
    expect(patchRes.currentRevision).toBe(NEXT_REV);
  });

  it('binds tasks to tab/frame/documentId and blocks cross-document polling or cancellation', async () => {
    await localArea.set({ connectionToken: 'lh_valid_token_1234567890' });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/capabilities')) {
        return new Response(
          JSON.stringify({
            protocolVersion: 1,
            clientVersion: '0.1.0',
            connectionId: 'conn_1',
            scopes: ['translate'],
            configRevision: VALID_REV,
          }),
          { status: 200 },
        );
      }
      if (url.includes('/settings?')) {
        return new Response(
          JSON.stringify({
            configRevision: VALID_REV,
            providers: [{ id: 'p1', name: 'OpenAI', enabled: true, isDefault: true }],
            experts: [],
            glossaries: [],
            translatePrefs: { primaryTargetLang: 'zh-CN' },
            scenePrefs: {},
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/translation') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({
            taskId: 'task_abc',
            pageSessionId: body.pageSessionId,
            requestId: body.requestId,
          }),
          { status: 200 },
        );
      }
      if (url.includes('/tasks/task_abc')) {
        return new Response(
          JSON.stringify({
            taskId: 'task_abc',
            pageSessionId: 'ps_123456789',
            documentId: 'doc-owner',
            requestId: 'req_123456789',
            state: 'done',
            segments: [{ id: 'sel-0', textVersion: 1, status: 'done', text: '你好世界' }],
            nextCursor: 'cur_1',
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const ownerSender = {
      id: EXT_ID,
      url: 'https://example.com/a',
      frameId: 0,
      documentId: 'doc-owner',
      tab: { id: 10, url: 'https://example.com/a' },
    };
    const otherDocSender = {
      id: EXT_ID,
      url: 'https://example.com/b',
      frameId: 0,
      documentId: 'doc-intruder',
      tab: { id: 10, url: 'https://example.com/b' },
    };

    const created = (await handleMessage(
      {
        type: 'task/create',
        payload: {
          kind: 'selection',
          requestId: 'req_123456789',
          pageSessionId: 'ps_123456789',
          overrides: { targetLang: 'zh-CN' },
          segments: [{ id: 'sel-0', text: 'Hello world', textVersion: 1 }],
        },
      },
      ownerSender,
      GUARD_CTX,
    )) as { ok: boolean; taskId: string };
    expect(created).toEqual({
      ok: true,
      taskId: 'task_abc',
      requestId: 'req_123456789',
      pageSessionId: 'ps_123456789',
    });

    // Cross-document sender must be rejected
    const intrudePoll = await handleMessage(
      { type: 'task/poll', taskId: 'task_abc' },
      otherDocSender,
      GUARD_CTX,
    );
    expect(intrudePoll).toMatchObject({ ok: false, code: 'stale' });

    // Owner sender succeeds
    const ownerPoll = (await handleMessage(
      { type: 'task/poll', taskId: 'task_abc' },
      ownerSender,
      GUARD_CTX,
    )) as { ok: boolean; snapshot: { segments: { text: string }[] } };
    expect(ownerPoll.ok).toBe(true);
    expect(ownerPoll.snapshot.segments[0]?.text).toBe('你好世界');
  });

  it('registers stable native context menus and handles restricted or empty selection safely', async () => {
    await rebuildMenus();
    expect(createdMenus.map((m) => m.id)).toEqual([
      MENU_IDS.root,
      MENU_IDS.selection,
      MENU_IDS.image,
      MENU_IDS.page,
      MENU_IDS.restore,
      MENU_IDS.sidepanel,
      MENU_IDS.options,
    ]);

    // Restricted chrome:// page sets badge notice and does not inject
    await handleMenuClick(
      { menuItemId: MENU_IDS.page, editable: false, pageUrl: 'chrome://extensions' },
      {
        id: 99,
        url: 'chrome://extensions',
        index: 0,
        pinned: false,
        highlighted: false,
        windowId: 1,
        active: true,
        incognito: false,
        selected: false,
        discarded: false,
        autoDiscardable: false,
        frozen: false,
        groupId: -1,
        lastAccessed: 0,
      },
    );
    expect(badges[99]).toBe('!');
  });

  it('verifies capabilities automatically with X-LexHalo-Extension-Id and opens #connection from popup', async () => {
    let seenHeaders: Record<string, string> | undefined;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/capabilities')) {
        seenHeaders = init?.headers as Record<string, string> | undefined;
        return new Response(
          JSON.stringify({
            protocolVersion: 1,
            clientVersion: '0.1.0',
            connectionId: 'browser-auto',
            scopes: ['settings:read', 'settings:write', 'translate', 'tasks:read', 'tasks:write'],
            configRevision: VALID_REV,
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const optionsSender = { id: EXT_ID, url: `${BASE_URL}options.html#connection` };
    const popupSender = { id: EXT_ID, url: `${BASE_URL}popup.html` };

    const openConn = (await handleMessage(
      { type: 'popup/open-options', section: 'connection' },
      popupSender,
      GUARD_CTX,
    )) as { ok: boolean };
    expect(openConn.ok).toBe(true);
    expect(chrome.tabs.create).toHaveBeenCalledWith({
      url: `${BASE_URL}options.html#connection`,
    });

    const stateRes = (await handleMessage(
      { type: 'options/connection-state' },
      optionsSender,
      GUARD_CTX,
    )) as {
      ok: boolean;
      connection: { phase: string; connectionId: string };
    };

    expect(stateRes.ok).toBe(true);
    expect(stateRes.connection.phase).toBe('connected');
    expect(stateRes.connection.connectionId).toBe('browser-auto');
    expect(seenHeaders?.['X-LexHalo-Extension-Id']).toBe(EXT_ID);
    expect(seenHeaders?.Authorization).toBeUndefined();
  });
});

describe('quick browser commands toggle-mask and cycle-provider', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends page/toggle-mask and cycles active page provider across enabled instances', async () => {
    invalidateCaches();
    let prefs = structuredClone(DEFAULT_PREFS);
    let revision = VALID_REV;
    const sentToTab: unknown[] = [];
    const localData: Record<string, unknown> = { connectionToken: 'lh_valid_token_1234567890' };
    const sessionData: Record<string, unknown> = {};

    vi.stubGlobal('chrome', {
      runtime: { id: 'ext-1', lastError: undefined },
      storage: {
        local: {
          get: vi.fn(async (k?: string) => (k ? { [k]: localData[k] } : { ...localData })),
          set: vi.fn(async (items: Record<string, unknown>) => Object.assign(localData, items)),
          remove: vi.fn(async () => undefined),
        },
        session: {
          get: vi.fn(async (k?: string) => (k ? { [k]: sessionData[k] } : { ...sessionData })),
          set: vi.fn(async (items: Record<string, unknown>) => Object.assign(sessionData, items)),
          remove: vi.fn(async () => undefined),
        },
      },
      tabs: {
        query: vi.fn(async () => [{ id: 7, url: 'https://example.com/post' }]),
        get: vi.fn(async (id: number) => ({ id, url: 'https://example.com/post' })),
        sendMessage: vi.fn(async (_tabId: number, msg: unknown) => {
          sentToTab.push(msg);
          return { ok: true };
        }),
      },
      scripting: {
        executeScript: vi.fn(async () => [{ documentId: 'doc-1' }]),
      },
      action: {
        setBadgeText: vi.fn(async () => undefined),
        setBadgeBackgroundColor: vi.fn(async () => undefined),
        setTitle: vi.fn(async () => undefined),
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/capabilities')) {
          return Response.json({
            protocolVersion: 1,
            clientVersion: '1.2.2',
            connectionId: 'conn-1',
            scopes: ['settings:read', 'settings:write', 'translate'],
            configRevision: revision,
          });
        }
        if (url.endsWith('/settings') && init?.method === 'PATCH') {
          const patch = JSON.parse(String(init.body));
          prefs = patch.value.browserPrefs;
          revision = NEXT_REV;
          return Response.json({
            mutationId: patch.mutationId,
            configRevision: revision,
            status: 'applied',
            entity: { browserPrefs: prefs },
          });
        }
        if (url.includes('/settings?')) {
          return Response.json({
            configRevision: revision,
            providers: [
              { id: 'prov-1', name: 'OpenAI', enabled: true, isDefault: true },
              { id: 'prov-2', name: 'DeepL', enabled: true, isDefault: false },
            ],
            experts: [],
            glossaries: [],
            translatePrefs: {},
            scenePrefs: {},
            browserPrefs: prefs,
          });
        }
        return new Response(null, { status: 404 });
      }),
    );

    await runBrowserCommand('toggle-mask');
    expect(sentToTab).toContainEqual({ type: 'page/toggle-mask' });

    await runBrowserCommand('cycle-provider');
    expect(prefs.pageScene.instanceId).toBe('prov-2');
    expect(sentToTab).toContainEqual({ type: 'config/changed' });
    expect(sessionData['notice:7']).toBe('已切换网页翻译服务：DeepL');
  });

  it('forwards options/provider-test for both saved instances and unsaved drafts', async () => {
    const calls: { url: string; method?: string; body?: unknown }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, method: init?.method, body: parsedBody });
        if (url.endsWith('/capabilities')) {
          return Response.json({
            protocolVersion: 1,
            clientVersion: '1.7.0',
            connectionId: 'conn-test',
            scopes: ['settings:read', 'settings:write', 'translate'],
            configRevision: VALID_REV,
          });
        }
        if (url === 'http://127.0.0.1:60830/v1/browser/provider-test' && init?.method === 'POST') {
          return Response.json({
            ok: true,
            text: '你好',
            latencyMs: 128,
          });
        }
        return new Response(null, { status: 404 });
      }),
    );

    const sender = { id: EXT_ID, url: `${BASE_URL}options.html` };
    const draftRes = await handleMessage(
      {
        type: 'options/provider-test',
        value: {
          type: 'gemini',
          name: 'Gemini',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-2.5-flash',
        },
        secretOperations: { apiKey: 'set' },
      },
      sender,
      GUARD_CTX,
    );
    expect(draftRes).toEqual({ ok: true, text: '你好', latencyMs: 128 });

    const savedRes = await handleMessage(
      {
        type: 'options/provider-test',
        instanceId: 'prov-1',
      },
      sender,
      GUARD_CTX,
    );
    expect(savedRes).toEqual({ ok: true, text: '你好', latencyMs: 128 });

    const testCalls = calls.filter(
      (call) => call.url === 'http://127.0.0.1:60830/v1/browser/provider-test',
    );
    expect(testCalls).toHaveLength(2);
    expect(testCalls[0]).toMatchObject({
      method: 'POST',
      body: {
        value: {
          type: 'gemini',
          name: 'Gemini',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-2.5-flash',
        },
        secretOperations: { apiKey: 'set' },
      },
    });
    expect(testCalls[1]).toMatchObject({
      method: 'POST',
      body: { instanceId: 'prov-1' },
    });
  });

  it('parses versions, release tags, zip URLs, and browser extensions page URL', () => {
    expect(parseVersion('1.7.2')).toEqual([1, 7, 2]);
    expect(parseVersion('1.7.2-beta')).toBeNull();
    expect(normalizeReleaseTag(' v1.8.0 ')).toBe('1.8.0');
    expect(normalizeReleaseTag('vv1.8.0')).toBeNull();
    expect(
      extractReleaseTagFromUrl('https://github.com/leroy20317/LexHalo/releases/tag/v1.8.0?x=1#top'),
    ).toBe('1.8.0');
    expect(
      extractReleaseTagFromUrl('https://github.com/leroy20317/LexHalo/releases/latest'),
    ).toBeNull();
    expect(compareVersions('1.7.2', '1.8.0')).toBe(1);
    expect(compareVersions('1.7.2', '1.7.2.0')).toBe(0);
    expect(compareVersions('1.8.0', '1.7.9')).toBe(-1);
    expect(compareVersions('1.7.2', 'invalid')).toBeNull();
    expect(buildExtensionZipUrl('v1.8.0')).toBe(
      'https://github.com/leroy20317/LexHalo/releases/download/v1.8.0/LexHalo_1.8.0_browser.zip',
    );
    expect(extensionsPageUrl('Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36')).toBe(
      'chrome://extensions/',
    );
    expect(extensionsPageUrl('Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0')).toBe(
      'edge://extensions/',
    );
  });

  it('checks updates via HEAD redirect, caches results, and invalidates stale version cache', async () => {
    await clearExtensionUpdateCache();
    const fetchMock = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input);
      expect(url).toBe('https://github.com/leroy20317/LexHalo/releases/latest');
      expect(init?.method).toBe('HEAD');
      return {
        url: 'https://github.com/leroy20317/LexHalo/releases/tag/v1.8.0',
        ok: true,
        status: 200,
      } as Response;
    });

    const first = await checkExtensionUpdate({ fetchImpl: fetchMock, now: 1_000 });
    expect(first).toMatchObject({
      status: 'update_available',
      currentVersion: '1.7.2',
      latestVersion: '1.8.0',
      downloadUrl:
        'https://github.com/leroy20317/LexHalo/releases/download/v1.8.0/LexHalo_1.8.0_browser.zip',
      releaseUrl: 'https://github.com/leroy20317/LexHalo/releases/tag/v1.8.0',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const cached = await checkExtensionUpdate({ fetchImpl: fetchMock, now: 2_000 });
    expect(cached).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Simulate user installing the new version: stale cache for 1.7.2 must be ignored
    localArea.data[UPDATE_CACHE_KEY] = { ...first, currentVersion: '1.7.1' };
    const afterUpgrade = await checkExtensionUpdate({ fetchImpl: fetchMock, now: 3_000 });
    expect(afterUpgrade.currentVersion).toBe('1.7.2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('falls back to GitHub REST API and handles rate limits and prereleases', async () => {
    await clearExtensionUpdateCache();
    const apiRateLimit = vi.fn(async (url: string) => {
      if (url.includes('api.github.com')) {
        return new Response(JSON.stringify({ message: 'rate limit' }), { status: 429 });
      }
      return { url, ok: true, status: 200 } as Response;
    });
    const rateRes = await checkExtensionUpdate({
      force: true,
      fetchImpl: apiRateLimit as unknown as typeof fetch,
    });
    expect(rateRes.status).toBe('error');
    expect(rateRes.message).toBe('更新检查请求过于频繁，请稍后重试');

    const apiPrerelease = vi.fn(async (url: string) => {
      if (url.includes('api.github.com')) {
        return Response.json({ tag_name: 'v2.0.0', draft: false, prerelease: true });
      }
      return { url, ok: true, status: 200 } as Response;
    });
    const preRes = await checkExtensionUpdate({
      force: true,
      fetchImpl: apiPrerelease as unknown as typeof fetch,
    });
    expect(preRes.status).toBe('error');

    const apiValid = vi.fn(async (url: string) => {
      if (url.includes('api.github.com')) {
        return Response.json({ tag_name: 'v1.7.2', draft: false, prerelease: false });
      }
      return { url, ok: true, status: 200 } as Response;
    });
    const sameRes = await checkExtensionUpdate({
      force: true,
      fetchImpl: apiValid as unknown as typeof fetch,
    });
    expect(sameRes.status).toBe('no_update');
    expect(sameRes.message).toBe('当前已是最新版本');
  });

  it('restricts update messages from content scripts and opens download + extensions tabs', async () => {
    const contentSender = {
      id: EXT_ID,
      url: 'https://example.com/page',
      frameId: 0,
      documentId: 'doc-1',
      tab: { id: 1, url: 'https://example.com/page' },
    };
    const forbiddenCheck = await handleMessage(
      { type: 'options/update-check' },
      contentSender,
      GUARD_CTX,
    );
    expect(forbiddenCheck).toMatchObject({ ok: false, code: 'forbidden_sender' });

    const forbiddenOpen = await handleMessage(
      { type: 'popup/update-open', action: 'download_and_open', version: '1.8.0' },
      contentSender,
      GUARD_CTX,
    );
    expect(forbiddenOpen).toMatchObject({ ok: false, code: 'forbidden_sender' });

    const popupSender = { id: EXT_ID, url: `${BASE_URL}popup.html` };
    const openRes = await handleMessage(
      { type: 'popup/update-open', action: 'download_and_open', version: '1.8.0' },
      popupSender,
      GUARD_CTX,
    );
    expect(openRes).toEqual({
      ok: true,
      openedUrl:
        'https://github.com/leroy20317/LexHalo/releases/download/v1.8.0/LexHalo_1.8.0_browser.zip',
    });

    const createTabMock = chrome.tabs.create as ReturnType<typeof vi.fn>;
    expect(createTabMock).toHaveBeenNthCalledWith(1, {
      url: 'https://github.com/leroy20317/LexHalo/releases/download/v1.8.0/LexHalo_1.8.0_browser.zip',
      active: false,
    });
    expect(createTabMock).toHaveBeenNthCalledWith(2, {
      url: extensionsPageUrl(),
      active: true,
    });
  });
});
