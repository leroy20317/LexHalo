import type { ContentMessage, PageProgress } from '../shared/messages';
import { isHttpUrl } from './guard';

const PROGRESS_PREFIX = 'progress:';
const NOTICE_PREFIX = 'notice:';

export interface Failed {
  ok: false;
  code: string;
  message: string;
}

export const RESTRICTED: Failed = {
  ok: false,
  code: 'restricted_page',
  message: '当前页面无法访问。浏览器内置页、商店页面和内置 PDF 阅读器不支持翻译。',
};

/** 把内容脚本装进已打开的页面。未授权或不可注入时静默跳过。 */
export async function injectTabFrames(tabId: number): Promise<void> {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.url) {
      if (!isHttpUrl(tab.url)) return;
      const host = new URL(tab.url).hostname;
      if (host === '127.0.0.1' || host === 'localhost') return;
    }
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ['content.js'],
      });
    } catch {
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        files: ['content.js'],
      });
    }
  } catch {
    // 站点未授权，或该页不允许注入。
  }
}

export async function ensureContent(
  tabId: number,
  frameId: number,
): Promise<{ ok: true; documentId: string } | Failed> {
  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { ok: false, code: 'no_tab', message: '标签页已关闭' };
  }
  if (!isHttpUrl(tab.url)) return RESTRICTED;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      files: ['content.js'],
    });
    const documentId = results[0]?.documentId;
    if (typeof documentId !== 'string') return RESTRICTED;
    return { ok: true, documentId };
  } catch {
    return {
      ok: false,
      code: 'restricted_page',
      message: '这个页面不允许注入翻译脚本。',
    };
  }
}

export async function sendToContent<T = unknown>(
  tabId: number,
  frameId: number,
  documentId: string | undefined,
  message: ContentMessage,
): Promise<T | Failed> {
  try {
    const options: chrome.tabs.MessageSendOptions = documentId
      ? { frameId, documentId }
      : { frameId };
    return (await chrome.tabs.sendMessage(tabId, message, options)) as T;
  } catch {
    return { ok: false, code: 'no_content', message: '页面尚未启动翻译功能' };
  }
}

export async function saveProgress(tabId: number, progress: PageProgress): Promise<void> {
  await chrome.storage.session.set({ [`${PROGRESS_PREFIX}${tabId}`]: progress });
}

export async function loadProgress(tabId: number): Promise<PageProgress | null> {
  const key = `${PROGRESS_PREFIX}${tabId}`;
  const stored = await chrome.storage.session.get(key);
  return (stored[key] as PageProgress | undefined) ?? null;
}

export async function setNotice(tabId: number, text: string): Promise<void> {
  await chrome.storage.session.set({ [`${NOTICE_PREFIX}${tabId}`]: text });
  try {
    await chrome.action.setBadgeText({ tabId, text: '!' });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#1d5bd6' });
    await chrome.action.setTitle({ tabId, title: `LexHalo：${text}` });
  } catch {
    // 标签页可能已关闭。
  }
}

export async function takeNotice(tabId: number): Promise<string | null> {
  const key = `${NOTICE_PREFIX}${tabId}`;
  const stored = await chrome.storage.session.get(key);
  const value = stored[key];
  if (typeof value !== 'string') return null;
  await clearNotice(tabId);
  return value;
}

export async function clearNotice(tabId: number): Promise<void> {
  await chrome.storage.session.remove(`${NOTICE_PREFIX}${tabId}`);
  try {
    await chrome.action.setBadgeText({ tabId, text: '' });
    await chrome.action.setTitle({ tabId, title: 'LexHalo 翻译' });
  } catch {
    // 标签页可能已关闭。
  }
}

export async function clearTabState(tabId: number): Promise<void> {
  await chrome.storage.session.remove([`${PROGRESS_PREFIX}${tabId}`]);
  await clearNotice(tabId);
}
