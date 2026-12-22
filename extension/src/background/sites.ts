import { isHttpUrl } from './guard';
import { injectTabFrames } from './pages';

const SCRIPT_PREFIX = 'lexhalo-site-';
const PATTERN_RE = /^https?:\/\/[A-Za-z0-9.\-[\]:]+\/\*$/;
const BROAD_PATTERNS = ['http://*/*', 'https://*/*'];

export function originPattern(url: string): string | null {
  if (!isHttpUrl(url)) return null;
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.hostname}/*`;
}

export function isSitePattern(pattern: string): boolean {
  if (BROAD_PATTERNS.includes(pattern)) return true;
  return PATTERN_RE.test(pattern) && !pattern.includes('127.0.0.1');
}

export function hostOfPattern(pattern: string): string {
  return pattern.replace(/^https?:\/\//, '').replace(/\/\*$/, '');
}

export async function grantedSites(): Promise<string[]> {
  const all = await chrome.permissions.getAll();
  return Array.from(new Set((all.origins ?? []).filter(isSitePattern)));
}

export async function hasSiteGrant(url: string): Promise<boolean> {
  if (!isHttpUrl(url)) return false;
  try {
    const host = new URL(url).hostname;
    return host !== '127.0.0.1' && host !== 'localhost';
  } catch {
    return false;
  }
}

const WEB_PATTERNS = ['http://*/*', 'https://*/*'] as const;

/** 普通网页由清单内容脚本默认装入。清掉旧的按站注册，并给已经打开的网页补上。 */
export async function reconcileSites(): Promise<void> {
  const registered = await chrome.scripting.getRegisteredContentScripts();
  const ours = registered
    .filter((script) => script.id.startsWith(SCRIPT_PREFIX))
    .map((script) => script.id);
  if (ours.length) await chrome.scripting.unregisterContentScripts({ ids: ours });
  await wakeOpenPages();
}

/** 已经打开的普通网页立刻装上内容脚本。 */
async function wakeOpenPages(): Promise<void> {
  if (typeof chrome.tabs?.query !== 'function') return;
  let tabs: chrome.tabs.Tab[];
  try {
    tabs = await chrome.tabs.query({ url: [...WEB_PATTERNS] });
  } catch {
    return;
  }
  await Promise.all(
    tabs.map((tab) => (typeof tab.id === 'number' ? injectTabFrames(tab.id) : undefined)),
  );
}

export async function revokeSite(pattern: string): Promise<boolean> {
  if (!isSitePattern(pattern)) return false;
  const removed = await chrome.permissions.remove({ origins: [pattern] });
  await reconcileSites();
  return removed;
}
