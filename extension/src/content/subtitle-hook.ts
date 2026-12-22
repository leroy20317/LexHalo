import { shouldSkipFrame } from './frame-guard';
import { isInterestingSubtitleUrl } from './subtitle-rules';

const FLAG = '__LEXHALO_SUBTITLE_HOOK__';
const SOURCE = 'lexhalo-subtitle-document';
const PULL = 'lexhalo-subtitle-pull';
const ARM = 'lexhalo-subtitle-arm';
const REWRITE_REQUEST = 'lexhalo-subtitle-rewrite-request';
const REWRITE_RESULT = 'lexhalo-subtitle-rewrite-result';

function interesting(url: string): boolean {
  return isInterestingSubtitleUrl(url);
}

let last = '';
let armed = false;
let sequence = 0;

function publish(text: string): void {
  if (!text || text.length > 1_500_000) return;
  last = text;
  window.postMessage({ source: SOURCE, text }, '*');
}

function readXhr(xhr: XMLHttpRequest): string {
  try {
    if (xhr.responseType === '' || xhr.responseType === 'text') return xhr.responseText || '';
    if (xhr.responseType === 'json')
      return xhr.response == null ? '' : JSON.stringify(xhr.response);
    if (xhr.responseType === 'arraybuffer' && xhr.response instanceof ArrayBuffer)
      return new TextDecoder().decode(xhr.response);
  } catch {
    return '';
  }
  return '';
}

async function readBlob(xhr: XMLHttpRequest): Promise<string> {
  if (xhr.responseType === 'blob' && xhr.response instanceof Blob) {
    try {
      return await xhr.response.text();
    } catch {
      return '';
    }
  }
  return readXhr(xhr);
}

function waitRewrite(text: string): Promise<string> {
  if (!armed) return Promise.resolve(text);
  const id = String(++sequence);
  return new Promise((resolve) => {
    let onResult: (event: MessageEvent) => void = () => undefined;
    const timer = window.setTimeout(() => {
      window.removeEventListener('message', onResult);
      resolve(text);
    }, 45000);
    onResult = (event: MessageEvent) => {
      if (event.source !== window) return;
      const data = event.data as { source?: string; id?: string; text?: string } | null;
      if (!data || data.source !== REWRITE_RESULT || data.id !== id) return;
      window.clearTimeout(timer);
      window.removeEventListener('message', onResult);
      resolve(typeof data.text === 'string' && data.text ? data.text : text);
    };
    window.addEventListener('message', onResult);
    window.postMessage({ source: REWRITE_REQUEST, id, text }, '*');
  });
}

function replaceResponse(xhr: XMLHttpRequest, text: string): void {
  try {
    Object.defineProperty(xhr, 'responseText', { configurable: true, get: () => text });
    const json = xhr.responseType === 'json' ? JSON.parse(text) : text;
    Object.defineProperty(xhr, 'response', { configurable: true, get: () => json });
  } catch {
    return;
  }
}

function install(): void {
  if (shouldSkipFrame(window)) return;
  const host = window as Window & { [FLAG]?: boolean };
  if (host[FLAG]) return;
  host[FLAG] = true;
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data as { source?: string; on?: boolean } | null;
    if (!data) return;
    if (data.source === PULL && last) publish(last);
    if (data.source === ARM) armed = data.on === true;
  });
  const urls = new WeakMap<XMLHttpRequest, string>();
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await originalFetch(input, init);
    let url: string;
    try {
      url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    } catch {
      return response;
    }
    if (!interesting(url)) return response;
    let text: string;
    try {
      text = await response.clone().text();
    } catch {
      return response;
    }
    if (text) publish(text);
    if (!armed || !text) return response;
    const next = await waitRewrite(text);
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    return new Response(next, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null,
  ) {
    const href = String(url);
    urls.set(this, href);
    if (interesting(href)) holdXhr(this);
    return originalOpen.call(this, method, url, async ?? true, username, password);
  };
  XMLHttpRequest.prototype.send = function (body?: Document | XMLHttpRequestBodyInit | null) {
    return originalSend.call(this, body);
  };

  function holdXhr(xhr: XMLHttpRequest): void {
    const held = xhr as XMLHttpRequest & { __lexHold?: boolean };
    if (held.__lexHold) return;
    held.__lexHold = true;
    const queued: [
      string,
      EventListenerOrEventListenerObject,
      boolean | AddEventListenerOptions | undefined,
    ][] = [];
    const originalAdd = xhr.addEventListener.bind(xhr);
    xhr.addEventListener = (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (type === 'load' || type === 'loadend' || type === 'readystatechange') {
        queued.push([type, listener, options]);
        return;
      }
      originalAdd(type, listener, options);
    };
    let onload: ((this: XMLHttpRequest, ev: ProgressEvent) => unknown) | null = null;
    let onready: ((this: XMLHttpRequest, ev: Event) => unknown) | null = null;
    try {
      Object.defineProperty(xhr, 'onload', {
        configurable: true,
        get: () => onload,
        set: (fn) => {
          onload = fn;
        },
      });
      Object.defineProperty(xhr, 'onreadystatechange', {
        configurable: true,
        get: () => onready,
        set: (fn) => {
          onready = fn;
        },
      });
    } catch {
      xhr.addEventListener = originalAdd;
      return;
    }
    const callListener = (listener: EventListenerOrEventListenerObject, event: Event) => {
      if (typeof listener === 'function') listener.call(xhr, event);
      else listener.handleEvent(event);
    };
    const deliver = () => {
      if (typeof onload === 'function') onload.call(xhr, new ProgressEvent('load'));
      if (typeof onready === 'function') onready.call(xhr, new Event('readystatechange'));
      for (const [type, listener] of queued) callListener(listener, new Event(type));
      queued.length = 0;
    };
    originalAdd('error', () => {
      if (typeof onready === 'function') onready.call(xhr, new Event('readystatechange'));
      for (const [type, listener] of queued) {
        if (type === 'load') continue;
        callListener(listener, new Event(type));
      }
      queued.length = 0;
    });
    originalAdd('load', () => {
      const text = readXhr(xhr);
      if (text) publish(text);
      if (!armed) {
        deliver();
        if (!text && xhr.responseType === 'blob') {
          void readBlob(xhr).then((value) => {
            if (value) publish(value);
          });
        }
        return;
      }
      void (async () => {
        const body = text || (await readBlob(xhr));
        if (body && body !== text) publish(body);
        const next = body ? await waitRewrite(body) : body;
        if (next && body && next !== body) replaceResponse(xhr, next);
        deliver();
      })();
    });
  }
}

install();

export {};
