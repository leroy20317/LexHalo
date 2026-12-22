import brandSvg from '../../icons/icon.svg?raw';
import { MAX_SEGMENT_CHARS } from '../shared/contract';
import type {
  ContentConfig,
  CreateRequestPayload,
  DisplayMode,
  HoverMode,
  PageBehavior,
  Reply,
  SubtitleOrder,
  TaskOverrides,
  TaskPollResult,
} from '../shared/messages';
import { DEFAULT_BEHAVIOR } from '../shared/messages';
import {
  BAR_SELECTORS,
  CAPTION_TEXT_SELECTOR,
  INSERT_BEFORE_SELECTOR,
  NATIVE_SUBTITLE_SELECTOR,
} from './subtitle-rules';
import {
  filterDialogueCues,
  mergeFragmentCues,
  windowPendingTexts,
  type SubtitleCue,
} from './subtitle-utils';

const MARK_BAR = brandSvg.replace(
  '<svg ',
  '<svg aria-hidden="true" style="display:block;width:22px;height:22px" ',
);
const MARK_CORNER = brandSvg.replace(
  '<svg ',
  '<svg aria-hidden="true" style="display:block;width:18px;height:18px" ',
);
const IN_BAR =
  'display:inline-flex;align-items:center;justify-content:center;width:auto;height:auto;margin:0 8px;padding:0;border:0;background:transparent;cursor:pointer;flex:none;box-sizing:border-box;line-height:1;vertical-align:top';
const CORNER =
  'position:absolute;z-index:2147483646;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;width:auto;height:auto;padding:6px 8px 5px;border:0;border-radius:8px;background:#183059;cursor:pointer';
const CORNER_FIXED = CORNER.replace('position:absolute', 'position:fixed');
const BOX_STYLE =
  'position:fixed;z-index:2147483646;width:max-content;max-width:min(760px,86vw);transform:translateX(-50%);padding:2px 8px;border-radius:2px;background:rgba(0,0,0,.75);color:#fff;text-align:center;white-space:pre-wrap;line-height:1.35;font-weight:500;pointer-events:none';
export const SUBTITLE_DOCUMENT = 'lexhalo-subtitle-document';

const NATIVE_SUBTITLE = NATIVE_SUBTITLE_SELECTOR;
const CAPTION_TEXT = CAPTION_TEXT_SELECTOR;
const REWRITE_REQUEST = 'lexhalo-subtitle-rewrite-request';
const REWRITE_RESULT = 'lexhalo-subtitle-rewrite-result';

const MAX_LINES = 10_000;
const CHUNK = 24;

export type CueLine = SubtitleCue;

export function cuePlain(text: string): string {
  return text
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clock(value: string): number | null {
  const parts = value.trim().replace(',', '.').split(':');
  if (parts.some((part) => part === '' || Number.isNaN(Number(part)))) return null;
  const nums = parts.map(Number);
  const first = nums[0];
  const second = nums[1];
  const third = nums[2];
  if (first === undefined) return null;
  if (nums.length === 1) return first;
  if (second === undefined) return null;
  if (nums.length === 2) return first * 60 + second;
  if (nums.length === 3 && third !== undefined) return first * 3600 + second * 60 + third;
  return null;
}

function parseVtt(raw: string): CueLine[] {
  const cues: CueLine[] = [];
  const blocks = raw.replace(/\r/g, '').split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block
      .split('\n')
      .filter((line) => line.trim() && !line.startsWith('NOTE') && line.trim() !== 'WEBVTT');
    const timing = lines.findIndex((line) => line.includes('-->'));
    if (timing < 0) continue;
    const pieces = lines[timing]?.split('-->') ?? [];
    const start = clock(pieces[0]?.trim().split(/\s/)[0] ?? '');
    const end = clock(pieces[1]?.trim().split(/\s/)[0] ?? '');
    const text = cuePlain(lines.slice(timing + 1).join(' '));
    if (start === null || end === null || !text || end <= start) continue;
    cues.push({ start, end, text });
  }
  return cues;
}

function parseTimedText(raw: string): CueLine[] {
  const cues: CueLine[] = [];
  for (const match of raw.matchAll(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi)) {
    const attrs = match[1] ?? '';
    const start = Number(/start="([^"]+)"/.exec(attrs)?.[1]);
    const dur = Number(/dur="([^"]+)"/.exec(attrs)?.[1]);
    const line = cuePlain(
      (match[2] ?? '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'"),
    );
    if (!Number.isFinite(start) || !Number.isFinite(dur) || dur <= 0 || !line) continue;
    if ([...line].length > MAX_SEGMENT_CHARS) continue;
    cues.push({ start, end: start + dur, text: line });
  }
  return cues;
}

function parseEvents(data: unknown): CueLine[] | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const events = (data as { events?: unknown }).events;
  if (!Array.isArray(events)) return null;
  const cues: CueLine[] = [];
  for (const row of events) {
    if (!row || typeof row !== 'object') continue;
    const item = row as { tStartMs?: unknown; dDurationMs?: unknown; segs?: { utf8?: unknown }[] };
    if (typeof item.tStartMs !== 'number' || !Array.isArray(item.segs)) continue;
    const line = cuePlain(
      item.segs.map((seg) => (typeof seg?.utf8 === 'string' ? seg.utf8 : '')).join(''),
    );
    const start = item.tStartMs / 1000;
    const end = start + (typeof item.dDurationMs === 'number' ? item.dDurationMs : 0) / 1000;
    if (!line || end <= start || [...line].length > MAX_SEGMENT_CHARS) continue;
    cues.push({ start, end, text: line });
  }
  return cues.length > 0 ? cues : null;
}

export function parseSubtitleDocument(raw: string): CueLine[] | null {
  const text = raw.trim();
  if (!text) return null;
  if (text.startsWith('WEBVTT') || text.includes('-->')) {
    const cues = parseVtt(text);
    return cues.length > 0 ? cues.slice(0, MAX_LINES) : null;
  }
  if (text.includes('<text')) {
    const cues = parseTimedText(text);
    return cues.length > 0 ? cues.slice(0, MAX_LINES) : null;
  }
  if (!text.startsWith('{') && !text.startsWith('[')) return null;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const events = parseEvents(data);
  if (events) return events.slice(0, MAX_LINES);
  const rows = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { body?: unknown }).body)
      ? (data as { body: unknown[] }).body
      : null;
  if (!rows) return null;
  const cues: CueLine[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const item = row as Record<string, unknown>;
    const start = item.from ?? item.start ?? item.startTime;
    const end = item.to ?? item.end ?? item.endTime;
    const line =
      typeof item.content === 'string'
        ? item.content
        : typeof item.text === 'string'
          ? item.text
          : '';
    const plain = cuePlain(line);
    if (typeof start !== 'number' || typeof end !== 'number' || !plain || end <= start) continue;
    if ([...plain].length > MAX_SEGMENT_CHARS) continue;
    cues.push({ start, end, text: plain });
  }
  return cues.length > 0 ? cues.slice(0, MAX_LINES) : null;
}

export function cueDisplay(
  source: string,
  translated: string | undefined,
  mode: HoverMode,
  order: SubtitleOrder,
): string {
  if (!translated) return mode === 'translation' ? '…' : `${source}\n…`;
  if (mode === 'translation') return translated;
  return order === 'target-first' ? `${translated}\n${source}` : `${source}\n${translated}`;
}

export function rewriteSubtitleDocument(
  raw: string,
  dict: Map<string, string>,
  mode: HoverMode,
  order: SubtitleOrder,
): string | null {
  const cues = parseSubtitleDocument(raw);
  if (!cues) return null;
  const originals = new Map<string, string>();
  for (const cue of cues) {
    const translated = dict.get(cue.text);
    if (translated) originals.set(cue.text, cueDisplay(cue.text, translated, mode, order));
  }
  if (originals.size === 0) return raw;
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const data = JSON.parse(trimmed) as unknown;
      writeCueText(data, originals);
      return JSON.stringify(data);
    } catch {
      return null;
    }
  }
  if (trimmed.includes('<text')) {
    return trimmed.replace(
      /<text\b([^>]*)>([\s\S]*?)<\/text>/gi,
      (all, attrs: string, inner: string) => {
        const next = originals.get(cuePlain(inner));
        return next
          ? `<text${attrs}>${next.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</text>`
          : all;
      },
    );
  }
  if (!trimmed.startsWith('WEBVTT') && !trimmed.includes('-->')) return null;
  return trimmed
    .replace(/\r/g, '')
    .split(/\n{2,}/)
    .map((block) => {
      const lines = block.split('\n');
      const timing = lines.findIndex((line) => line.includes('-->'));
      if (timing < 0) return block;
      const source = cuePlain(lines.slice(timing + 1).join(' '));
      const next = originals.get(source);
      if (!next) return block;
      return [...lines.slice(0, timing + 1), next].join('\n');
    })
    .join('\n\n');
}

function writeCueText(value: unknown, originals: Map<string, string>): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item) => writeCueText(item, originals));
    return;
  }
  const item = value as Record<string, unknown>;
  for (const key of ['content', 'text']) {
    if (typeof item[key] === 'string') {
      const next = originals.get(item[key]);
      if (next) item[key] = next;
    }
  }
  if (Array.isArray(item.segs)) {
    const joined = cuePlain(
      item.segs
        .map((seg) =>
          seg && typeof seg === 'object' && typeof (seg as { utf8?: unknown }).utf8 === 'string'
            ? (seg as { utf8: string }).utf8
            : '',
        )
        .join(''),
    );
    const next = originals.get(joined);
    if (next) item.segs = [{ utf8: next }];
  }
  for (const child of Object.values(item)) writeCueText(child, originals);
}

export function linesAt(cues: CueLine[], time: number): CueLine[] {
  return cues.filter((cue) => time >= cue.start && time < cue.end && cue.text);
}

function sameTimeline(left: CueLine[], right: CueLine[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (cue, index) =>
        cue.start === right[index]?.start &&
        cue.end === right[index]?.end &&
        cue.text === right[index]?.text,
    )
  );
}

function barReference(
  bar: HTMLElement,
  button: HTMLElement,
  before: Element | null,
): HTMLElement | null {
  if (before instanceof HTMLElement && before !== button && before.parentElement === bar) {
    const rect = before.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return before;
  }
  for (const child of Array.from(bar.children)) {
    if (!(child instanceof HTMLElement) || child === button) continue;
    const rect = child.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return child;
  }
  return before instanceof HTMLElement && before !== button ? before : null;
}

function isUsableAnchor(candidate: Element, outer: DOMRect): DOMRect | null {
  const style = getComputedStyle(candidate);
  if (style.position === 'absolute' || style.position === 'fixed') return null;
  if (style.display === 'none' || style.visibility === 'hidden') return null;
  const rect = candidate.getBoundingClientRect();
  if (
    rect.width >= 6 &&
    rect.height >= 6 &&
    rect.height <= outer.height + 2 &&
    rect.top >= outer.top - 2 &&
    rect.bottom <= outer.bottom + 2
  ) {
    return rect;
  }
  return null;
}

function visualAnchorRect(element: HTMLElement): DOMRect {
  const outer = element.getBoundingClientRect();
  for (const candidate of element.querySelectorAll(
    'svg, img, .bpx-player-ctrl-quality-result, .bpx-player-ctrl-btn-icon',
  )) {
    const rect = isUsableAnchor(candidate, outer);
    if (rect) return rect;
  }
  for (const candidate of element.querySelectorAll('span, div')) {
    const rect = isUsableAnchor(candidate, outer);
    if (rect && rect.height < outer.height - 1) return rect;
  }
  return outer;
}

function alignBarButton(button: HTMLButtonElement, bar: HTMLElement, before: Element | null): void {
  const isBilibili =
    bar.classList.contains('bpx-player-control-bottom-right') ||
    bar.classList.contains('bilibili-player-video-control-bottom-right');
  const ref = barReference(bar, button, before);
  if (!ref) {
    button.style.height = isBilibili ? '22px' : '100%';
    return;
  }
  const refRect = ref.getBoundingClientRect();
  const refStyle = getComputedStyle(ref);
  if (refRect.height > 0) {
    button.style.height = `${Math.round(refRect.height)}px`;
  } else {
    button.style.height = isBilibili ? '22px' : '100%';
  }
  if (refStyle.paddingTop && refStyle.paddingTop !== '0px') {
    button.style.paddingTop = refStyle.paddingTop;
  }
  if (refStyle.paddingBottom && refStyle.paddingBottom !== '0px') {
    button.style.paddingBottom = refStyle.paddingBottom;
  }
  if (refStyle.marginTop && refStyle.marginTop !== '0px') {
    button.style.marginTop = refStyle.marginTop;
  }
  if (refStyle.marginBottom && refStyle.marginBottom !== '0px') {
    button.style.marginBottom = refStyle.marginBottom;
  }
  if (refStyle.alignSelf && refStyle.alignSelf !== 'auto' && refStyle.alignSelf !== 'normal') {
    button.style.alignSelf = refStyle.alignSelf;
  }
  if (refRect.height > 0) {
    const targetRect = visualAnchorRect(ref);
    const icon = button.firstElementChild ?? button;
    const iconRect = icon.getBoundingClientRect();
    if (targetRect.height > 0 && iconRect.height > 0) {
      const deltaY = Math.round(
        (targetRect.top + targetRect.bottom) / 2 - (iconRect.top + iconRect.bottom) / 2,
      );
      if (deltaY !== 0 && Math.abs(deltaY) <= 24) {
        button.style.transform = `translateY(${deltaY}px)`;
      }
    }
  }
}

function controlBar(video: HTMLVideoElement): HTMLElement | null {
  let node: HTMLElement | null = video.parentElement;
  for (let depth = 0; node && depth < 8; depth += 1) {
    for (const selector of BAR_SELECTORS) {
      const bar = node.querySelector(selector);
      if (bar instanceof HTMLElement && !bar.contains(video)) return bar;
    }
    node = node.parentElement;
  }
  return null;
}

function playerHost(video: HTMLVideoElement): HTMLElement | null {
  let node: HTMLElement | null = video.parentElement;
  let best: HTMLElement | null = null;
  for (let depth = 0; node && node !== document.body && depth < 8; depth += 1) {
    const name = `${node.id} ${typeof node.className === 'string' ? node.className : ''}`;
    if (/bpx-player-container|bilibili-player\b|bpx-player-video-area/.test(name)) return node;
    const hostRect = node.getBoundingClientRect();
    const videoRect = video.getBoundingClientRect();
    if (
      videoRect.width > 48 &&
      hostRect.width >= videoRect.width - 4 &&
      hostRect.width <= videoRect.width + 80 &&
      hostRect.height >= videoRect.height - 4 &&
      hostRect.height <= videoRect.height + 160
    ) {
      best = node;
    }
    node = node.parentElement;
  }
  return best;
}

function cornerShift(video: HTMLVideoElement, videoRect: DOMRect, button: HTMLElement): number {
  const host = playerHost(video) ?? video.parentElement;
  if (!host) return 0;
  const cornerLeft = videoRect.left + 8;
  const cornerTop = videoRect.top + 8;
  for (const node of host.querySelectorAll('button, [role="button"], a')) {
    if (!(node instanceof HTMLElement) || node === button || button.contains(node)) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width < 12 || rect.height < 12) continue;
    const overlap =
      rect.left < cornerLeft + 36 &&
      rect.right > cornerLeft &&
      rect.top < cornerTop + 36 &&
      rect.bottom > cornerTop;
    if (overlap) return Math.max(48, Math.round(rect.right - videoRect.left + 8));
  }
  return 0;
}

function captionTextNode(video: HTMLVideoElement): HTMLElement | null {
  let node: HTMLElement | null = video.parentElement;
  for (let depth = 0; node && depth < 8; depth += 1) {
    const found = node.querySelector(CAPTION_TEXT);
    if (found instanceof HTMLElement && !found.contains(video)) return found;
    node = node.parentElement;
  }
  return null;
}

function nativeNodes(video: HTMLVideoElement): HTMLElement[] {
  const found: HTMLElement[] = [];
  let node: HTMLElement | null = video.parentElement;
  for (let depth = 0; node && depth < 8; depth += 1) {
    if (node.matches(NATIVE_SUBTITLE) && !node.contains(video)) found.push(node);
    node.querySelectorAll(NATIVE_SUBTITLE).forEach((item) => {
      if (item instanceof HTMLElement && !item.contains(video) && !found.includes(item))
        found.push(item);
    });
    node = node.parentElement;
  }
  return found;
}

export function cueChunks(texts: string[], size = CHUNK): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  for (const text of texts) {
    const len = [...text].length;
    if (current.length > 0 && (current.length >= size || chars + len > 4000)) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(text);
    chars += len;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function requestId(prefix: string): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  const token = Array.from(bytes, (item) => item.toString(36).padStart(2, '0'))
    .join('')
    .slice(0, 14);
  return `${prefix}_${token}`;
}

function readCues(track: TextTrack): CueLine[] {
  let list: TextTrackCueList | null;
  try {
    list = track.cues;
  } catch {
    return [];
  }
  if (!list) return [];
  const lines: CueLine[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const cue = list[index];
    if (!cue || !('text' in cue) || typeof cue.text !== 'string') continue;
    const text = cuePlain(cue.text);
    if (!text || [...text].length > MAX_SEGMENT_CHARS) continue;
    lines.push({ start: cue.startTime, end: cue.endTime, text });
  }
  return lines;
}

interface VideoSession {
  button: HTMLButtonElement;
  box: HTMLDivElement;
  track: TextTrack | null;
  trackMode: TextTrackMode | null;
  hiddenNative: { node: HTMLElement; visibility: string }[];
  fromDocument: boolean;
  waiting: boolean;
  cues: CueLine[];
  dict: Map<string, string>;
  run: number;
  busy: boolean;
  on: boolean;
  retryAfter: number;
}

export class SubtitleTranslator {
  private behavior: PageBehavior = DEFAULT_BEHAVIOR;
  private pageMode: DisplayMode = 'bilingual';
  private targetLang = 'zh-CN';
  private instanceId = '';
  private listening = false;
  private scanTimer = 0;
  private latest: CueLine[] = [];
  private readonly dict = new Map<string, string>();
  private chain: Promise<void> = Promise.resolve();
  private readonly sessions = new Map<HTMLVideoElement, VideoSession>();
  private pageSessionId = requestId('sb');
  private submittedSegments = 0;

  constructor(private readonly send: <T>(message: unknown) => Promise<Reply<T>>) {}

  apply(config: ContentConfig): void {
    this.behavior = config.behavior;
    this.pageMode = config.displayMode;
    this.targetLang = config.summary.defaults.targetLang || this.targetLang;
    this.instanceId = config.behavior.subtitleInstanceId;
    this.ensure();
    this.scan();
  }

  private ensure(): void {
    if (this.listening) return;
    this.listening = true;
    document.addEventListener('play', this.onPlay, true);
    window.addEventListener('scroll', this.placeAll, true);
    window.addEventListener('resize', this.placeAll);
    window.addEventListener('message', this.onDocument);
    document.addEventListener('fullscreenchange', this.placeAll);
    window.postMessage({ source: 'lexhalo-subtitle-pull' }, '*');
    const root = document.documentElement;
    if (!root) return;
    const observer = new MutationObserver(() => {
      window.clearTimeout(this.scanTimer);
      this.scanTimer = window.setTimeout(() => this.scan(), 200);
    });
    observer.observe(root, { childList: true, subtree: true });
  }

  private onDocument = (event: MessageEvent): void => {
    if (event.source !== window) return;
    const data = event.data as { source?: string; text?: string; id?: string } | null;
    if (!data) return;
    if (
      data.source === REWRITE_REQUEST &&
      typeof data.id === 'string' &&
      typeof data.text === 'string'
    ) {
      void this.answerRewrite(data.id, data.text);
      return;
    }
    if (data.source !== SUBTITLE_DOCUMENT || typeof data.text !== 'string') return;
    const cues = parseSubtitleDocument(data.text);
    if (!cues || sameTimeline(this.latest, cues)) return;
    this.latest = cues;
    this.sessions.forEach((session, video) => {
      if (session.waiting && !session.on) void this.start(video, session);
      else if (session.on && session.fromDocument) void this.start(video, session);
    });
  };

  private scan(): void {
    if (!this.behavior.subtitleEnabled) {
      this.sessions.forEach((session) => this.remove(session));
      this.sessions.clear();
      return;
    }
    this.sessions.forEach((_session, video) => {
      if (!video.isConnected) this.drop(video);
    });
    document.querySelectorAll('video').forEach((node) => {
      if (node instanceof HTMLVideoElement) this.attach(node);
    });
  }

  private attach(video: HTMLVideoElement): void {
    if (this.sessions.has(video)) {
      this.place(video);
      return;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.innerHTML = MARK_BAR;
    button.style.cssText = CORNER;
    const box = document.createElement('div');
    box.style.cssText = BOX_STYLE;
    box.hidden = true;
    const session: VideoSession = {
      button,
      box,
      track: null,
      trackMode: null,
      hiddenNative: [],
      fromDocument: false,
      waiting: false,
      cues: [],
      dict: this.dict,
      run: 0,
      busy: false,
      on: false,
      retryAfter: 0,
    };
    this.setLabel(session, '开启双语字幕');
    const stop = (event: Event) => {
      event.stopPropagation();
    };
    button.addEventListener('pointerdown', stop, true);
    button.addEventListener('mousedown', stop, true);
    button.addEventListener('click', (event) => {
      event.preventDefault();
      stop(event);
      if (session.on) this.stop(video, session);
      else void this.start(video, session);
    });
    document.documentElement.append(button, box);
    video.addEventListener('timeupdate', () => {
      if (session.on) {
        this.paint(video, session);
        if (
          !session.busy &&
          Date.now() >= session.retryAfter &&
          windowPendingTexts(session.cues, video.currentTime, this.dict, 5, 90, 24).length > 0
        ) {
          void this.translateWindow(video, session, session.run);
        }
      } else {
        this.place(video);
      }
    });
    video.addEventListener('seeked', () => {
      session.retryAfter = 0;
      if (
        session.on &&
        !session.busy &&
        windowPendingTexts(session.cues, video.currentTime, this.dict, 15, 180, 24).length > 0
      ) {
        void this.translateWindow(video, session, session.run);
      }
    });
    video.textTracks.addEventListener('addtrack', () => {
      if (session.on) void this.start(video, session);
    });
    this.sessions.set(video, session);
    this.place(video);
  }

  private onPlay = (event: Event): void => {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement) || !this.behavior.subtitleEnabled) return;
    this.attach(video);
    if (!this.behavior.subtitleAuto) return;
    const session = this.sessions.get(video);
    if (session && !session.on) void this.start(video, session);
  };

  private async start(video: HTMLVideoElement, session: VideoSession): Promise<void> {
    const run = ++session.run;
    session.waiting = true;
    this.arm(true);
    const loaded = await this.loadCues(video);
    if (run !== session.run) return;
    if (loaded.cues.length === 0) {
      session.waiting = false;
      this.setLabel(session, '无字幕');
      this.arm(false);
      return;
    }
    const useMerged = !loaded.fromDocument || !captionTextNode(video);
    const preparedCues = useMerged
      ? mergeFragmentCues(
          filterDialogueCues(loaded.cues, this.behavior.subtitleDialogueOnly),
          this.behavior.subtitleMergeFragments,
        )
      : loaded.cues;
    session.waiting = false;
    session.on = true;
    session.retryAfter = 0;
    session.fromDocument = loaded.fromDocument;
    session.track = loaded.track;
    session.trackMode = loaded.previous;
    session.cues = preparedCues;
    if (loaded.track) loaded.track.mode = 'hidden';
    if (!captionTextNode(video)) this.hideNative(video, session);
    await this.translateWindow(video, session, run);
  }

  private buildSubtitleContext(cues: CueLine[], time: number): string {
    if (!this.behavior.aiContext) return '';
    const parts: string[] = [];
    const title = document.title.trim();
    if (title) parts.push(`Title: ${title}`);
    const recent = cues
      .filter((cue) => cue.end <= time)
      .slice(-2)
      .map((cue) => cue.text)
      .join(' ');
    if (recent) parts.push(`Previous: ${recent}`);
    return [...parts.join('\n').trim()].slice(0, 400).join('');
  }

  private async translateWindow(
    video: HTMLVideoElement,
    session: VideoSession,
    run: number,
  ): Promise<void> {
    if (run !== session.run || !session.on || session.busy) return;
    const pending = windowPendingTexts(session.cues, video.currentTime, this.dict);
    session.busy = pending.length > 0;
    this.setLabel(session, pending.length > 0 ? '正在翻译字幕' : '关闭双语字幕');
    this.paint(video, session);
    if (pending.length === 0) return;
    const context = this.buildSubtitleContext(session.cues, video.currentTime);
    let failed = false;
    await this.enqueue(async () => {
      for (const chunk of cueChunks(pending)) {
        if (run !== session.run || !session.on) return;
        const done = await this.translateChunk(chunk, context);
        if (run !== session.run || !session.on) return;
        if (!done) {
          failed = true;
          session.retryAfter = Date.now() + 8000;
          session.busy = false;
          this.setLabel(session, '字幕翻译失败');
          this.paint(video, session);
          return;
        }
        done.forEach((value, key) => this.dict.set(key, value));
        this.paint(video, session);
      }
    });
    session.busy = false;
    if (run !== session.run || !session.on || failed) return;
    this.setLabel(session, '关闭双语字幕');
    this.paint(video, session);
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.chain.then(task, task);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private arm(on: boolean): void {
    const enabled =
      on || [...this.sessions.values()].some((session) => session.on || session.waiting);
    window.postMessage({ source: 'lexhalo-subtitle-arm', on: enabled }, '*');
  }

  private async answerRewrite(id: string, raw: string): Promise<void> {
    const active = [...this.sessions.entries()].some(
      ([video, session]) => video.isConnected && (session.on || session.waiting),
    );
    if (!active) return;
    let next: string | null = null;
    try {
      const cues = parseSubtitleDocument(raw);
      if (!cues) return;
      await this.enqueue(async () => {
        const pending = [...new Set(cues.map((cue) => cue.text))].filter(
          (text) => !this.dict.has(text),
        );
        for (const chunk of cueChunks(pending)) {
          const done = await this.translateChunk(chunk);
          if (!done) return;
          done.forEach((value, key) => this.dict.set(key, value));
        }
      });
      this.sessions.forEach((session, video) => {
        if (session.on) this.paint(video, session);
      });
      const active = [...this.sessions.entries()].some(
        ([video, session]) => video.isConnected && (session.on || session.waiting),
      );
      next = active
        ? rewriteSubtitleDocument(raw, this.dict, this.shownMode(), this.behavior.subtitleOrder)
        : null;
    } finally {
      this.replyRewrite(id, next ?? raw);
    }
  }

  private replyRewrite(id: string, text: string): void {
    window.postMessage({ source: REWRITE_RESULT, id, text }, '*');
  }

  private async loadCues(video: HTMLVideoElement): Promise<{
    track: TextTrack | null;
    previous: TextTrackMode | null;
    cues: CueLine[];
    fromDocument: boolean;
  }> {
    const tracks = [...video.textTracks].filter(
      (item) => item.kind === 'subtitles' || item.kind === 'captions',
    );
    const track = tracks.find((item) => (item.cues?.length ?? 0) > 0) ?? tracks[0] ?? null;
    const previous = track?.mode ?? null;
    if (track?.mode === 'disabled') track.mode = 'hidden';
    let cues = track ? readCues(track) : [];
    if (cues.length === 0 && track) {
      for (let step = 0; step < 4 && cues.length === 0; step += 1) {
        await new Promise((resolve) => window.setTimeout(resolve, 200));
        cues = readCues(track);
      }
    }
    if (cues.length === 0 && this.latest.length === 0) {
      for (let step = 0; step < 10 && this.latest.length === 0; step += 1) {
        await new Promise((resolve) => window.setTimeout(resolve, 200));
      }
    }
    if (cues.length > 0)
      return { track, previous, cues: cues.slice(0, MAX_LINES), fromDocument: false };
    if (track && previous) track.mode = previous;
    return { track: null, previous: null, cues: this.latest, fromDocument: this.latest.length > 0 };
  }

  private hideNative(video: HTMLVideoElement, session: VideoSession): void {
    const seen = new Set(session.hiddenNative.map((item) => item.node));
    for (const node of nativeNodes(video)) {
      if (seen.has(node)) continue;
      session.hiddenNative.push({ node, visibility: node.style.visibility });
      node.style.visibility = 'hidden';
    }
  }

  private restoreNative(session: VideoSession): void {
    for (const item of session.hiddenNative) item.node.style.visibility = item.visibility;
    session.hiddenNative = [];
    if (session.track && session.trackMode) session.track.mode = session.trackMode;
    session.track = null;
    session.trackMode = null;
  }

  private async translateChunk(texts: string[], context = ''): Promise<Map<string, string> | null> {
    if (this.submittedSegments + texts.length > 800) {
      this.pageSessionId = requestId('sb');
      this.submittedSegments = 0;
    }
    this.submittedSegments += texts.length;
    const overrides: TaskOverrides = {};
    if (this.targetLang) overrides.targetLang = this.targetLang;
    if (this.instanceId) overrides.instanceId = this.instanceId;
    const payload: CreateRequestPayload = {
      kind: 'page',
      requestId: requestId('req'),
      pageSessionId: this.pageSessionId,
      overrides,
      ...(context ? { context } : {}),
      segments: texts.map((text, index) => ({ id: `sub-${index}`, text, textVersion: 1 })),
    };
    let created = await this.send<{ taskId: string }>({ type: 'task/create', payload });
    for (let attempt = 0; !created.ok && created.code === 'busy' && attempt < 3; attempt += 1) {
      await new Promise((resolve) => window.setTimeout(resolve, 300));
      payload.requestId = requestId('req');
      created = await this.send<{ taskId: string }>({ type: 'task/create', payload });
    }
    if (!created.ok) return null;
    for (let step = 0; step < 40; step += 1) {
      await new Promise((resolve) => window.setTimeout(resolve, 220));
      const res = await this.send<TaskPollResult>({ type: 'task/poll', taskId: created.taskId });
      if (!res.ok) return null;
      const segments = res.snapshot.segments;
      const finished = texts.every((_, index) => {
        const seg = segments.find((item) => item.id === `sub-${index}`);
        return seg?.status === 'done' || seg?.status === 'error';
      });
      if (!finished && res.snapshot.state !== 'done' && res.snapshot.state !== 'error') continue;
      const dict = new Map<string, string>();
      texts.forEach((text, index) => {
        const seg = segments.find((item) => item.id === `sub-${index}`);
        if (seg?.status === 'done' && typeof seg.text === 'string' && seg.text.trim())
          dict.set(text, seg.text.trim());
      });
      if (res.snapshot.state === 'error' && dict.size === 0) return null;
      return dict;
    }
    return null;
  }

  private stop(video: HTMLVideoElement, session: VideoSession): void {
    session.run += 1;
    session.on = false;
    session.busy = false;
    session.waiting = false;
    session.fromDocument = false;
    session.box.hidden = true;
    this.restoreNative(session);
    this.arm(false);
    this.setLabel(session, '开启双语字幕');
    this.place(video);
  }

  private setLabel(session: VideoSession, label: string): void {
    session.button.title = label;
    session.button.setAttribute('aria-label', label);
    session.button.setAttribute('aria-pressed', session.on ? 'true' : 'false');
  }

  private paint(video: HTMLVideoElement, session: VideoSession): void {
    if (!session.on || !video.isConnected) {
      session.box.hidden = true;
      if (!video.isConnected) this.drop(video);
      return;
    }
    const active = linesAt(session.cues, video.currentTime);
    const text = active
      .map((cue) =>
        cueDisplay(
          cue.text,
          session.dict.get(cue.text),
          this.shownMode(),
          this.behavior.subtitleOrder,
        ),
      )
      .join('\n');
    if (captionTextNode(video)) {
      session.box.hidden = true;
      this.place(video);
      return;
    }
    if (!text) {
      session.box.hidden = true;
      this.place(video);
      return;
    }
    session.box.textContent = text;
    session.box.hidden = false;
    session.box.style.fontSize = `${Math.round(15 * this.behavior.subtitleScale)}px`;
    this.place(video);
  }

  private placeAll = (): void => {
    this.sessions.forEach((_session, video) => this.place(video));
  };

  private shownMode(): HoverMode {
    return this.behavior.subtitleMode === 'inherit'
      ? this.pageMode
      : this.behavior.subtitleMode === 'translation'
        ? 'translation'
        : 'bilingual';
  }

  private place(video: HTMLVideoElement): void {
    const session = this.sessions.get(video);
    if (!session) return;
    const rect = video.getBoundingClientRect();
    if (!this.behavior.subtitleShortcut) {
      session.button.hidden = true;
      session.button.remove();
      this.placeCaption(session, video, rect);
      return;
    }
    const bar = controlBar(video);
    if (bar) {
      const before = INSERT_BEFORE_SELECTOR ? bar.querySelector(INSERT_BEFORE_SELECTOR) : null;
      if (before && before.parentElement === bar) {
        if (session.button.parentElement !== bar || session.button.nextSibling !== before)
          bar.insertBefore(session.button, before);
      } else if (session.button.parentElement !== bar) bar.prepend(session.button);
      session.button.style.cssText = IN_BAR;
      this.face(session.button, 'bar');
      session.button.hidden = false;
      alignBarButton(session.button, bar, before);
    } else {
      const host = playerHost(video) ?? this.layer(video);
      const fixed = host === document.documentElement || host === document.body;
      const onScreen = rect.width > 48 && rect.bottom > 0 && rect.top < window.innerHeight;
      if (!fixed && getComputedStyle(host).position === 'static') host.style.position = 'relative';
      if (session.button.parentElement !== host) host.append(session.button);
      const origin = fixed ? { left: 0, top: 0 } : host.getBoundingClientRect();
      const shift = cornerShift(video, rect, session.button);
      session.button.style.cssText = fixed ? CORNER_FIXED : CORNER;
      this.face(session.button, 'corner');
      session.button.hidden = !onScreen;
      session.button.style.left = `${rect.left - origin.left + 8 + shift}px`;
      session.button.style.top = `${rect.top - origin.top + 8}px`;
    }
    this.placeCaption(session, video, rect);
  }

  private face(button: HTMLButtonElement, mode: 'bar' | 'corner'): void {
    if (button.dataset.face === mode) return;
    button.dataset.face = mode;
    if (mode === 'bar') {
      button.innerHTML = MARK_BAR;
      return;
    }
    button.innerHTML = `${MARK_CORNER}<span style="display:block;font-size:11px;line-height:1.1;color:#FFFFFF">翻译</span>`;
  }

  private placeCaption(session: VideoSession, video: HTMLVideoElement, rect: DOMRect): void {
    const host = playerHost(video);
    const height = session.box.offsetHeight || 28;
    const bar = controlBar(video);
    const anchor = bar ? bar.getBoundingClientRect().top - 12 : rect.bottom - 40;
    if (host) {
      if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
      if (session.box.parentElement !== host) host.append(session.box);
      const origin = host.getBoundingClientRect();
      session.box.style.position = 'absolute';
      session.box.style.zIndex = '2147483646';
      session.box.style.left = `${rect.left - origin.left + rect.width / 2}px`;
      session.box.style.top = `${Math.max(8, anchor - origin.top - height)}px`;
      return;
    }
    const layer = this.layer(video);
    if (session.box.parentElement !== layer) layer.append(session.box);
    session.box.style.position = 'fixed';
    session.box.style.left = `${rect.left + rect.width / 2}px`;
    session.box.style.top = `${Math.max(rect.top + 8, anchor - height)}px`;
  }

  private layer(video: HTMLVideoElement): HTMLElement {
    const full = document.fullscreenElement;
    if (full instanceof HTMLElement && (full === video || full.contains(video))) return full;
    return document.documentElement;
  }

  private drop(video: HTMLVideoElement): void {
    const session = this.sessions.get(video);
    if (!session) return;
    this.remove(session);
    this.sessions.delete(video);
  }

  private remove(session: VideoSession): void {
    session.run += 1;
    session.on = false;
    this.restoreNative(session);
    session.button.remove();
    session.box.remove();
    this.arm(false);
  }
}
