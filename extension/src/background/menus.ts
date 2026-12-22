import { MAX_SEGMENT_CHARS } from '../shared/contract';
import type { BrowserPrefs } from '../shared/messages';
import { isHttpUrl } from './guard';
import { ensureContent, sendToContent, setNotice } from './pages';
import { loadPrefs } from './prefs';
import { openSidePanel, recognizeImageInSidePanel } from './sidepanel';

export const MENU_IDS = {
  root: 'lexhalo-root',
  selection: 'lexhalo-selection',
  image: 'lexhalo-image',
  page: 'lexhalo-page',
  restore: 'lexhalo-restore',
  sidepanel: 'lexhalo-sidepanel',
  options: 'lexhalo-options',
} as const;

const PATTERNS = ['http://*/*', 'https://*/*'];
let building: Promise<void> = Promise.resolve();

function create(props: chrome.contextMenus.CreateProperties): Promise<void> {
  return new Promise((resolve) => {
    chrome.contextMenus.create(props, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

/** 重建稳定 ID 菜单；串行执行，重启与重复事件不产生重复项。 */
export function rebuildMenus(prefs?: BrowserPrefs): Promise<void> {
  building = building.then(async () => {
    const current = prefs ?? (await loadPrefs());
    await chrome.contextMenus.removeAll();
    if (!current.contextMenu) return;
    const base = { documentUrlPatterns: PATTERNS };
    await create({
      id: MENU_IDS.root,
      title: 'LexHalo',
      contexts: ['page', 'selection', 'image'],
      ...base,
    });
    await create({
      id: MENU_IDS.selection,
      parentId: MENU_IDS.root,
      title: '翻译所选原文',
      contexts: ['selection'],
      ...base,
    });
    await create({
      id: MENU_IDS.image,
      parentId: MENU_IDS.root,
      title: '识别并翻译图片文字',
      contexts: ['image'],
      ...base,
    });
    await create({
      id: MENU_IDS.page,
      parentId: MENU_IDS.root,
      title: '翻译当前网页',
      contexts: ['page', 'selection'],
      ...base,
    });
    await create({
      id: MENU_IDS.restore,
      parentId: MENU_IDS.root,
      title: '恢复原文',
      contexts: ['page', 'selection'],
      visible: false,
      ...base,
    });
    await create({
      id: MENU_IDS.sidepanel,
      parentId: MENU_IDS.root,
      title: '文本与文档翻译',
      contexts: ['page', 'selection'],
      ...base,
    });
    await create({
      id: MENU_IDS.options,
      parentId: MENU_IDS.root,
      title: '插件设置',
      contexts: ['page', 'selection'],
      ...base,
    });
  });
  return building;
}

export async function setRestoreVisible(visible: boolean): Promise<void> {
  await new Promise<void>((resolve) => {
    chrome.contextMenus.update(MENU_IDS.restore, { visible }, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

let lastClick = { key: '', at: 0 };

export async function handleMenuClick(
  info: chrome.contextMenus.OnClickData,
  tab?: chrome.tabs.Tab,
): Promise<void> {
  const id = String(info.menuItemId);
  if (id === MENU_IDS.options) {
    await chrome.runtime.openOptionsPage();
    return;
  }
  const tabId = tab?.id;
  if (typeof tabId !== 'number') return;
  if (id === MENU_IDS.sidepanel) {
    const opened = await openSidePanel(tabId);
    if (!opened.ok) await setNotice(tabId, opened.message);
    return;
  }
  const pageUrl = info.frameUrl ?? info.pageUrl ?? tab?.url;
  if (!isHttpUrl(pageUrl) || !isHttpUrl(tab?.url)) {
    await setNotice(tabId, '当前页面不支持翻译');
    return;
  }
  const frameId = typeof info.frameId === 'number' ? info.frameId : 0;
  const key = `${id}:${tabId}:${frameId}:${info.selectionText ?? ''}`;
  const now = Date.now();
  if (key === lastClick.key && now - lastClick.at < 600) return;
  lastClick = { key, at: now };

  if (id === MENU_IDS.selection) {
    const text = (info.selectionText ?? '').trim();
    if (!text) {
      await setNotice(tabId, '未获得有效选区，请重新选择');
      return;
    }
    if ([...text].length > MAX_SEGMENT_CHARS) {
      await setNotice(tabId, `所选文本超过 ${MAX_SEGMENT_CHARS} 字符，请缩小选区`);
      return;
    }
    const injected = await ensureContent(tabId, frameId);
    if (!injected.ok) {
      await setNotice(tabId, injected.message);
      return;
    }
    const reply = await sendToContent<{ ok: boolean; message?: string }>(
      tabId,
      frameId,
      injected.documentId,
      {
        type: 'menu/translate-selection',
        text,
      },
    );
    if (!reply.ok) await setNotice(tabId, reply.message ?? '无法在此页面显示结果');
    return;
  }

  if (id === MENU_IDS.image) {
    const srcUrl = (info.srcUrl ?? '').trim();
    const isDataImage = srcUrl.startsWith('data:image/');
    if (!srcUrl || (!isDataImage && !isHttpUrl(srcUrl))) {
      await setNotice(tabId, '当前图片地址不支持识别');
      return;
    }
    const opened = await openSidePanel(tabId);
    if (!opened.ok) {
      await setNotice(tabId, opened.message);
      return;
    }
    await recognizeImageInSidePanel(srcUrl);
    return;
  }

  if (id === MENU_IDS.page) {
    const prefs = await loadPrefs();
    const injected = await ensureContent(tabId, 0);
    if (!injected.ok) {
      await setNotice(tabId, injected.message);
      return;
    }
    const reply = await sendToContent<{ ok: boolean; message?: string }>(
      tabId,
      0,
      injected.documentId,
      {
        type: 'menu/page-start',
        scope: prefs.pageScope,
        displayMode: prefs.displayMode,
        overrides: {},
      },
    );
    if (!reply.ok) await setNotice(tabId, reply.message ?? '无法开始网页翻译');
    return;
  }

  if (id === MENU_IDS.restore) {
    const reply = await sendToContent<{ ok: boolean }>(tabId, 0, undefined, {
      type: 'page/restore',
    });
    if (!reply.ok) await setNotice(tabId, '当前页面没有可恢复的译文');
  }
}
