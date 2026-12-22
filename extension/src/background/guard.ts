import type { Message } from '../shared/messages';

export interface SenderLike {
  id?: string;
  url?: string;
  frameId?: number;
  documentId?: string;
  tab?: { id?: number; url?: string };
}

export type SenderIdentity =
  | { role: 'options' }
  | { role: 'sidepanel' }
  | { role: 'popup' }
  | { role: 'content'; tabId: number; frameId: number; documentId: string; url: string };

export interface GuardContext {
  extensionId: string;
  /** chrome.runtime.getURL('') 形式，以 / 结尾。 */
  baseUrl: string;
}

function pagePath(url: string | undefined, base: string, file: string): boolean {
  if (!url) return false;
  const full = `${base}${file}`;
  if (!url.startsWith(full)) return false;
  const rest = url.slice(full.length);
  return rest === '' || rest.startsWith('?') || rest.startsWith('#');
}

export function isHttpUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function classifySender(sender: SenderLike, ctx: GuardContext): SenderIdentity | null {
  if (!sender || sender.id !== ctx.extensionId) return null;
  if (pagePath(sender.url, ctx.baseUrl, 'options.html')) return { role: 'options' };
  if (
    pagePath(sender.url, ctx.baseUrl, 'translate.html') ||
    pagePath(sender.url, ctx.baseUrl, 'sidepanel.html')
  )
    return { role: 'sidepanel' };
  if (pagePath(sender.url, ctx.baseUrl, 'popup.html')) return { role: 'popup' };
  const tabId = sender.tab?.id;
  if (
    typeof tabId === 'number' &&
    typeof sender.frameId === 'number' &&
    typeof sender.documentId === 'string' &&
    sender.documentId.length > 0 &&
    isHttpUrl(sender.url)
  ) {
    return {
      role: 'content',
      tabId,
      frameId: sender.frameId,
      documentId: sender.documentId,
      url: sender.url,
    };
  }
  return null;
}

const CONTENT_TYPES = new Set([
  'content/config',
  'content/auto-start',
  'content/send-side',
  'task/create',
  'task/poll',
  'task/cancel',
  'page/progress',
  'content/open-reading',
  'content/open-float',
  'content/float-move',
  'client/show-selection',
]);
const POPUP_TYPES = new Set([
  'popup/state',
  'popup/measure',
  'popup/page-start',
  'popup/page-stop',
  'popup/page-restore',
  'popup/page-display',
  'popup/page-retry',
  'popup/open-options',
  'popup/open-side-panel',
  'popup/load-document',
  'popup/site-grant-changed',
  'popup/prefs-set',
  'popup/update-status',
  'popup/update-open',
]);
const SIDE_TYPES = new Set([
  'sidepanel/state',
  'sidepanel/open-options',
  'sidepanel/translate',
  'sidepanel/stop',
  'sidepanel/load-document',
  'sidepanel/load-file',
  'sidepanel/retry-failed',
  'sidepanel/confirm-image-ocr',
  'sidepanel/cancel-image-ocr',
]);
const OPTIONS_TYPES = new Set([
  'options/connection-state',
  'options/settings-get',
  'options/settings-patch',
  'options/settings-revision',
  'options/prefs-get',
  'options/prefs-set',
  'options/sites-list',
  'options/site-revoke',
  'options/commands',
  'options/provider-test',
  'options/update-status',
  'options/update-check',
  'options/update-open',
]);

export function isMessageAllowed(role: SenderIdentity['role'], type: unknown): boolean {
  if (typeof type !== 'string') return false;
  if (role === 'content') return CONTENT_TYPES.has(type);
  if (role === 'popup') return POPUP_TYPES.has(type);
  if (role === 'sidepanel') return SIDE_TYPES.has(type);
  return OPTIONS_TYPES.has(type);
}

export const MAX_MESSAGE_BYTES = 200 * 1024;

export function messageWithinLimit(message: unknown): boolean {
  try {
    const text = JSON.stringify(message);
    return (
      typeof text === 'string' && new TextEncoder().encode(text).byteLength <= MAX_MESSAGE_BYTES
    );
  } catch {
    return false;
  }
}

export function asMessage(raw: unknown): Message | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const type = (raw as { type?: unknown }).type;
  return typeof type === 'string' ? (raw as Message) : null;
}
