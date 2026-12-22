import {
  MAX_ACTIVE_PAGE_BATCHES,
  MAX_PAGE_CHARS,
  MAX_PAGE_SEGMENTS,
  MAX_REQUEST_BYTES,
  MAX_SEGMENT_CHARS,
} from '../shared/contract';
import { DEFAULT_BEHAVIOR, DEFAULT_READING } from '../shared/messages';
import { READING_EMPHASIS_CSS } from '../shared/reading-style';
import type {
  CreateRequestPayload,
  DisplayMode,
  PageMeasure,
  PageProgress,
  PageBehavior,
  PageScope,
  ReadingStyle,
  Reply,
  TaskOverrides,
  TaskPollResult,
} from '../shared/messages';
import { fitHost, releaseHost } from './layout';
import { detectLanguage } from './lang-detect';
import { ATTR, INNER_TAGS, applyPageLimits, isOwnNode, ownText, scanDocument } from './segmenter';

const STYLE_ID = 'lexhalo-page-style';
const BATCH_MAX_SEGMENTS = 24;
const BATCH_SOFT_BYTES = MAX_REQUEST_BYTES - 8 * 1024;

const PAGE_CSS = `
  [${ATTR.node}="break"] {
    display: none;
  }
  [${ATTR.node}="translation"] {
    display: block;
    margin-top: 0.35em;
    font-size: calc(var(--lh-orig-size, 1em) * var(--lh-scale, 1));
    line-height: var(--lh-leading, inherit);
    color: var(--lh-color, inherit);
    font-weight: var(--lh-weight, inherit);
    font-style: var(--lh-style, normal);
    font-family: var(--lh-font, inherit);
    word-break: break-word;
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  [${ATTR.node}="loading"][data-loading="spinner"] {
    display: block;
    width: 0.8em;
    height: 0.8em;
    margin-top: 0.45em;
    border: 2px solid #e2e8f0;
    border-top-color: #1d5bd6;
    border-radius: 999px;
    animation: lexhalo-spin 0.7s linear infinite;
  }
  [${ATTR.node}="loading"][data-loading="text"] {
    display: block;
    margin-top: 0.35em;
    color: #64748b;
  }
  [${ATTR.node}="loading"][data-loading="skeleton"] {
    display: block;
    width: 42%;
    height: 0.85em;
    margin-top: 0.45em;
    border-radius: 6px;
    background: linear-gradient(90deg, #e2e8f0 0%, #f8fafc 45%, #e2e8f0 100%);
    background-size: 200% 100%;
    animation: lexhalo-shimmer 1.1s linear infinite;
  }
  @keyframes lexhalo-spin {
    to { transform: rotate(360deg); }
  }
  @keyframes lexhalo-shimmer {
    from { background-position: 100% 0; }
    to { background-position: -100% 0; }
  }
  [data-lexhalo-hover-mode="translation"] {
    font-size: 0;
    line-height: 0;
  }
  [data-lexhalo-hover-mode="translation"] > [${ATTR.node}="hover"] {
    font-size: 1rem;
    line-height: 1.55;
  }
  [${ATTR.node}="hover"] {
    display: inline;
    border-left: 2px solid #1d5bd6;
    padding-left: 0.45em;
    margin-left: 0.15em;
    font-size: 0.92em;
    line-height: 1.55;
    white-space: pre-wrap;
    word-break: break-word;
  }
  ${READING_EMPHASIS_CSS}
  [${ATTR.node}="translation"][data-mode="translation"] {
    margin-top: 0;
  }
  [${ATTR.hidden}="1"] {
    font-size: 0 !important;
    line-height: 0 !important;
    color: transparent !important;
  }
  [${ATTR.hidden}="1"] > :not([${ATTR.node}]) {
    display: none !important;
  }
  [${ATTR.node}="seg-error"] {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-top: 6px;
    padding: 3px 9px;
    border-radius: 8px;
    border: 1px solid rgba(220, 38, 38, 0.25);
    background: rgba(254, 242, 242, 0.95);
    color: #991b1b;
    font-size: 12px;
    line-height: 1.45;
  }
  [${ATTR.node}="seg-retry"] {
    border: 1px solid rgba(153, 27, 27, 0.3);
    background: #ffffff;
    color: #991b1b;
    border-radius: 6px;
    padding: 1px 7px;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
  }
  [${ATTR.node}="seg-retry"]:hover {
    background: #fef2f2;
  }
`;

export interface ManagedSegment {
  id: string;
  el: Element;
  text: string;
  textVersion: number;
  status: 'queued' | 'running' | 'done' | 'error';
  sourceLang?: string;
  translation?: string;
  error?: string;
}

function randomId(prefix: string): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  const token = Array.from(bytes, (b) => b.toString(36).padStart(2, '0'))
    .join('')
    .slice(0, 14);
  return `${prefix}_${token}`;
}

export function guessLang(text: string): string {
  return detectLanguage(text);
}

function breakLines(text: string, max: number): string {
  if ([...text].length <= max) return text;
  return text.replace(/([.!?。！？])\s+/g, '$1\n');
}

function isInViewport(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  const vh = window.innerHeight || 800;
  return rect.bottom >= -160 && rect.top <= vh + 320;
}

export function buildPageContext(doc: Document): string {
  const parts: string[] = [];
  const title = doc.title.trim();
  if (title) parts.push(`Title: ${title}`);
  const meta = doc.querySelector('meta[name="description"]')?.getAttribute('content')?.trim() ?? '';
  if (meta) parts.push(`Description: ${meta}`);
  const heading = doc.querySelector('h1')?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  if (heading && heading !== title) parts.push(`Heading: ${heading}`);
  const joined = parts.join('\n').trim();
  if (!joined) return '';
  return [...joined].slice(0, 400).join('');
}

export class FullPageController {
  private segments = new Map<string, ManagedSegment>();
  private elementToId = new WeakMap<Element, string>();
  private nextSeq = 1;
  private state: PageProgress['state'] = 'idle';
  private engaged = false;
  private scope: PageScope = 'page';
  private displayMode: DisplayMode = 'bilingual';
  private reading: ReadingStyle = DEFAULT_READING;
  private behavior: PageBehavior = DEFAULT_BEHAVIOR;
  private targetLang = 'zh-CN';
  private neverLanguages: string[] = [];
  private excludeSelectors: string[] = [];
  private maskActive = false;
  private overrides: TaskOverrides = {};
  private scrollPump: (() => void) | null = null;
  private io: IntersectionObserver | null = null;
  private visibleEls = new WeakSet<Element>();
  private pageSessionId = randomId('ps');
  private runToken = 0;
  private activeTaskIds = new Set<string>();
  private pollTimers = new Set<number>();
  private totalChars = 0;
  private truncated = false;
  private notice: string | undefined;
  private observer: MutationObserver | null = null;
  private mutationTimer: number | null = null;

  constructor(
    private readonly send: <T>(msg: unknown) => Promise<Reply<T>>,
    private readonly onProgress: (progress: PageProgress) => void,
  ) {}

  measure(scope: PageScope): PageMeasure {
    const scanned = scanDocument(document, scope, this.excludeSelectors);
    const limited = applyPageLimits(scanned.candidates);
    return {
      segments: limited.accepted.length,
      chars: limited.chars,
      truncated: limited.truncated,
    };
  }

  getProgress(): PageProgress {
    let translated = 0;
    let failed = 0;
    for (const seg of this.segments.values()) {
      if (seg.status === 'done') translated += 1;
      else if (seg.status === 'error') failed += 1;
    }
    return {
      state: this.state,
      total: this.segments.size,
      translated,
      failed,
      truncated: this.truncated,
      chars: this.totalChars,
      displayMode: this.displayMode,
      ...(this.notice ? { notice: this.notice } : {}),
    };
  }

  async start(
    scope: PageScope,
    displayMode: DisplayMode,
    overrides: TaskOverrides,
  ): Promise<PageProgress> {
    await this.cancelActiveBatches();
    this.runToken += 1;
    const token = this.runToken;
    this.scope = scope;
    this.displayMode = displayMode;
    this.overrides = overrides;
    this.pageSessionId = randomId('ps');
    this.notice = undefined;
    this.ensureStyle();
    for (const seg of this.segments.values()) {
      if (seg.status === 'running') {
        this.removeSegmentNodes(seg);
        seg.status = 'queued';
      }
    }

    // 重新扫描页面；已存在同原文译文段直接复用或更新显示模式，无重复节点。
    const scanned = scanDocument(document, scope, this.excludeSelectors);
    const firstViewport: typeof scanned.candidates = [];
    const restOrder: typeof scanned.candidates = [];
    for (const item of scanned.candidates) {
      if (isInViewport(item.el)) firstViewport.push(item);
      else restOrder.push(item);
    }
    const ordered = [...firstViewport, ...restOrder];
    const limited = applyPageLimits(ordered);
    this.truncated = limited.truncated;

    for (const candidate of limited.accepted) {
      this.registerCandidate(candidate.el, candidate.text);
    }
    const title = document.querySelector('title');
    if (this.behavior.translateTitle && title && document.title.trim()) {
      this.registerCandidate(title, document.title.trim());
    }
    this.applyModeToAll();

    if (this.segments.size === 0) {
      this.engaged = false;
      this.state = 'idle';
      this.notice = '当前页面未检测到可翻译的正文段落';
      const snap = this.getProgress();
      this.emitProgress(snap);
      return snap;
    }

    this.engaged = true;
    this.state = 'running';
    if (this.behavior.continueOnSite) {
      try {
        sessionStorage.setItem('lexhalo-continue', location.hostname);
      } catch {
        /* 会话存储不可用时不延续到站内下一页 */
      }
    }
    this.startObserver(token);
    this.emitProgress(this.getProgress());
    void this.pumpQueue(token);
    return this.getProgress();
  }

  private isSegmentReady(seg: ManagedSegment): boolean {
    return (
      this.behavior.translateToEnd ||
      seg.el.tagName === 'TITLE' ||
      this.visibleEls.has(seg.el) ||
      isInViewport(seg.el)
    );
  }

  private observeSegment(seg: ManagedSegment): void {
    if (this.io && seg.el.tagName !== 'TITLE' && seg.status === 'queued') {
      this.io.observe(seg.el);
    }
  }

  private resumeIfNeeded(token: number): void {
    if (token !== this.runToken || !this.engaged) return;
    const ready = Array.from(this.segments.values()).some(
      (seg) => seg.status === 'queued' && this.isSegmentReady(seg),
    );
    if (!ready) return;
    if (this.state === 'done') {
      this.state = 'running';
      this.emitProgress(this.getProgress());
    }
    if (this.state === 'running') {
      void this.pumpQueue(token);
    }
  }

  private registerCandidate(el: Element, rawText: string): ManagedSegment | null {
    const text =
      [...rawText].length > MAX_SEGMENT_CHARS
        ? [...rawText].slice(0, MAX_SEGMENT_CHARS).join('')
        : rawText;
    const existingId = this.elementToId.get(el);
    if (existingId) {
      const existing = this.segments.get(existingId);
      if (existing) {
        if (existing.text !== text) {
          existing.text = text;
          existing.sourceLang = guessLang(text);
          existing.textVersion += 1;
          existing.status = 'queued';
          delete existing.translation;
          delete existing.error;
          this.removeSegmentNodes(existing);
        } else if (existing.status === 'error') {
          existing.status = 'queued';
          delete existing.error;
          this.removeSegmentNodes(existing);
        }
        return existing;
      }
    }
    const charLen = [...text].length;
    if (charLen < this.behavior.minChars) return null;
    const guessed = guessLang(text);
    if (guessed && this.neverLanguages.includes(guessed)) return null;
    if (this.behavior.sameLanguageNotice && guessed && guessed === this.targetLang) {
      this.notice = '目标语言与部分原文相同，这些段落已跳过';
      return null;
    }
    if (this.segments.size >= MAX_PAGE_SEGMENTS || this.totalChars + charLen > MAX_PAGE_CHARS) {
      this.truncated = true;
      return null;
    }
    const id = `seg-${this.nextSeq++}`;
    const seg: ManagedSegment = {
      id,
      el,
      text,
      textVersion: 1,
      status: 'queued',
      sourceLang: guessed,
    };
    this.segments.set(id, seg);
    this.elementToId.set(el, id);
    this.totalChars += charLen;
    return seg;
  }

  private async pumpQueue(token: number): Promise<void> {
    if (token !== this.runToken || this.state !== 'running') return;
    while (
      token === this.runToken &&
      this.state === 'running' &&
      this.activeTaskIds.size < MAX_ACTIVE_PAGE_BATCHES
    ) {
      const batch = this.takeNextBatch();
      if (batch.length === 0) break;
      await this.dispatchBatch(token, batch);
    }
    this.checkCompletion();
  }

  private takeNextBatch(): ManagedSegment[] {
    const batch: ManagedSegment[] = [];
    let bytes = 512;
    for (const seg of this.segments.values()) {
      if (seg.status !== 'queued') continue;
      if (!this.isSegmentReady(seg)) {
        continue;
      }
      if (!seg.el.isConnected) {
        this.segments.delete(seg.id);
        continue;
      }
      // 发送前再次核对源文本是否被页面动态改动。
      const latest = ownText(seg.el);
      if (latest && latest !== seg.text) {
        seg.text = [...latest].slice(0, MAX_SEGMENT_CHARS).join('');
        seg.textVersion += 1;
      }
      const itemBytes =
        new TextEncoder().encode(
          JSON.stringify({ id: seg.id, text: seg.text, textVersion: seg.textVersion }),
        ).byteLength + 16;
      if (
        batch.length > 0 &&
        (batch.length >= BATCH_MAX_SEGMENTS || bytes + itemBytes > BATCH_SOFT_BYTES)
      ) {
        break;
      }
      seg.status = 'running';
      this.renderLoading(seg);
      batch.push(seg);
      bytes += itemBytes;
    }
    return batch;
  }

  private async dispatchBatch(token: number, batch: ManagedSegment[]): Promise<void> {
    const context = this.behavior.aiContext ? buildPageContext(document) : '';
    const payload: CreateRequestPayload = {
      kind: 'page',
      requestId: randomId('req'),
      pageSessionId: this.pageSessionId,
      overrides: this.overrides,
      ...(context ? { context } : {}),
      segments: batch.map((s) => ({ id: s.id, text: s.text, textVersion: s.textVersion })),
    };
    const placeholder = `creating:${payload.requestId}`;
    this.activeTaskIds.add(placeholder);
    const created = await this.send<{ taskId: string; requestId: string; pageSessionId: string }>({
      type: 'task/create',
      payload,
    });
    this.activeTaskIds.delete(placeholder);
    if (token !== this.runToken) {
      if (created.ok) void this.send({ type: 'task/cancel', taskId: created.taskId });
      return;
    }

    if (!created.ok) {
      if (created.code === 'busy') {
        for (const seg of batch) if (seg.status === 'running') seg.status = 'queued';
        const timer = window.setTimeout(() => {
          this.pollTimers.delete(timer);
          void this.pumpQueue(token);
        }, 450);
        this.pollTimers.add(timer);
        return;
      }
      for (const seg of batch) {
        seg.status = 'error';
        seg.error = created.message;
        this.renderSegmentError(seg);
      }
      if (
        created.code === 'not_connected' ||
        created.code === 'offline' ||
        created.code === 'indeterminate'
      ) {
        this.engaged = false;
        this.stopObserver();
        this.state = 'interrupted';
        this.notice = created.message;
      }
      this.emitProgress(this.getProgress());
      return;
    }

    const taskId = created.taskId;
    this.activeTaskIds.add(taskId);
    this.pollBatch(token, taskId, batch);
  }

  private pollBatch(token: number, taskId: string, batch: ManagedSegment[], cursor?: string): void {
    const step = async () => {
      if (token !== this.runToken || !this.activeTaskIds.has(taskId)) return;
      const res = await this.send<TaskPollResult>({
        type: 'task/poll',
        taskId,
        afterCursor: cursor,
      });
      if (token !== this.runToken || !this.activeTaskIds.has(taskId)) return;

      if (!res.ok) {
        this.activeTaskIds.delete(taskId);
        for (const seg of batch) {
          if (seg.status === 'running') {
            seg.status = 'error';
            seg.error = res.message;
            this.renderSegmentError(seg);
          }
        }
        if (res.code === 'expired' || res.code === 'offline' || res.code === 'not_connected') {
          this.engaged = false;
          this.stopObserver();
          this.state = 'interrupted';
          this.notice = res.message;
        }
        this.emitProgress(this.getProgress());
        void this.pumpQueue(token);
        return;
      }

      const { snapshot } = res;
      for (const item of snapshot.segments) {
        const seg = this.segments.get(item.id);
        if (!seg || seg.textVersion !== item.textVersion) continue;
        if (item.status === 'done' && typeof item.text === 'string') {
          seg.status = 'done';
          seg.translation = item.text;
          delete seg.error;
          this.renderSegmentTranslation(seg);
        } else if (item.status === 'error') {
          seg.status = 'error';
          seg.error = item.error ?? '该段翻译失败';
          this.renderSegmentError(seg);
        } else if (item.status === 'cancelled') {
          if (seg.status !== 'done') seg.status = 'error';
        }
      }

      if (
        snapshot.state === 'done' ||
        snapshot.state === 'error' ||
        snapshot.state === 'cancelled'
      ) {
        this.activeTaskIds.delete(taskId);
        for (const seg of batch) {
          if (seg.status === 'running') {
            seg.status = 'error';
            seg.error = snapshot.state === 'cancelled' ? '任务已停止' : '未返回该段结果';
            this.renderSegmentError(seg);
          }
        }
        this.emitProgress(this.getProgress());
        void this.pumpQueue(token);
        return;
      }

      this.emitProgress(this.getProgress());
      const timer = window.setTimeout(() => {
        this.pollTimers.delete(timer);
        this.pollBatch(token, taskId, batch, snapshot.nextCursor);
      }, 260);
      this.pollTimers.add(timer);
    };
    void step();
  }

  private checkCompletion(): void {
    if (this.state !== 'running') return;
    const hasPending = Array.from(this.segments.values()).some(
      (s) => s.status === 'running' || (s.status === 'queued' && this.isSegmentReady(s)),
    );
    if (!hasPending && this.activeTaskIds.size === 0) {
      this.state = 'done';
      this.emitProgress(this.getProgress());
    }
  }

  private ensureStyle(): void {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.setAttribute(ATTR.node, 'style');
    style.textContent = PAGE_CSS;
    (document.head ?? document.documentElement).appendChild(style);
  }

  private renderSegmentTranslation(seg: ManagedSegment): void {
    if (!seg.el.isConnected || typeof seg.translation !== 'string') return;
    if (this.io) this.io.unobserve(seg.el);
    this.removeSegmentNodes(seg);
    const doc = seg.el.ownerDocument;
    const span = doc.createElement('span');
    span.setAttribute(ATTR.node, 'translation');
    span.setAttribute(ATTR.segment, seg.id);
    const mode =
      seg.sourceLang && this.behavior.onlyTranslationLanguages.includes(seg.sourceLang)
        ? 'translation'
        : this.displayMode;
    span.setAttribute('data-mode', mode);
    span.setAttribute('data-emphasis', this.maskActive ? 'mask' : this.reading.emphasis);
    span.style.setProperty('--lh-scale', String(this.reading.fontScale));
    span.style.setProperty('--lh-leading', String(this.reading.lineHeight));
    span.style.setProperty('--lh-gap', `${this.reading.paragraphGap}em`);
    span.style.setProperty('--lh-weight', String(this.reading.fontWeight));
    span.style.setProperty('--lh-style', this.reading.italic ? 'italic' : 'normal');
    if (this.reading.textColor) span.style.setProperty('--lh-color', this.reading.textColor);
    if (this.reading.fontFamily) span.style.setProperty('--lh-font', this.reading.fontFamily);
    span.textContent = this.behavior.lineBreak
      ? breakLines(seg.translation, this.behavior.lineBreakMax)
      : seg.translation;
    if (seg.el.tagName === 'TITLE') {
      if (!seg.el.getAttribute('data-lexhalo-title')) {
        seg.el.setAttribute('data-lexhalo-title', seg.el.textContent ?? '');
      }
      document.title = span.textContent;
      return;
    }

    const view = doc.defaultView;
    if (view) {
      const cs = view.getComputedStyle(seg.el);
      span.style.setProperty('--lh-orig-size', cs.fontSize || '1rem');
      span.style.setProperty('--lh-orig-lh', cs.lineHeight || '1.5');
      span.style.setProperty('--lh-orig-color', cs.color || 'inherit');
    }

    if (mode === 'translation') {
      seg.el.setAttribute(ATTR.hidden, '1');
    } else {
      seg.el.removeAttribute(ATTR.hidden);
    }
    if (INNER_TAGS.has(seg.el.tagName.toUpperCase())) {
      seg.el.setAttribute(ATTR.inner, '1');
    }
    const line = doc.createElement('br');
    line.setAttribute(ATTR.node, 'break');
    line.setAttribute(ATTR.segment, seg.id);
    fitHost(seg.el);
    if (this.behavior.translationFirst) {
      seg.el.insertBefore(line, seg.el.firstChild);
      seg.el.insertBefore(span, line);
    } else {
      seg.el.append(line, span);
    }
  }

  private renderLoading(seg: ManagedSegment): void {
    if (this.behavior.loading === 'none' || !seg.el.isConnected || seg.el.tagName === 'TITLE')
      return;
    this.removeSegmentNodes(seg);
    const mark = seg.el.ownerDocument.createElement('span');
    mark.setAttribute(ATTR.node, 'loading');
    mark.setAttribute(ATTR.segment, seg.id);
    const loading =
      this.behavior.loading === 'text' || this.behavior.loading === 'skeleton'
        ? this.behavior.loading
        : 'spinner';
    mark.setAttribute('data-loading', loading);
    if (loading === 'text') mark.textContent = '…';
    const line = seg.el.ownerDocument.createElement('br');
    line.setAttribute(ATTR.node, 'break');
    line.setAttribute(ATTR.segment, seg.id);
    fitHost(seg.el);
    if (this.behavior.translationFirst) {
      seg.el.insertBefore(line, seg.el.firstChild);
      seg.el.insertBefore(mark, line);
    } else {
      seg.el.append(line, mark);
    }
  }

  private renderSegmentError(seg: ManagedSegment): void {
    if (!seg.el.isConnected) return;
    this.removeSegmentNodes(seg);
    seg.el.removeAttribute(ATTR.hidden);
    const doc = seg.el.ownerDocument;
    const box = doc.createElement('span');
    box.setAttribute(ATTR.node, 'seg-error');
    box.setAttribute(ATTR.segment, seg.id);
    const text = doc.createElement('span');
    text.textContent = seg.error || '翻译失败';
    const retry = doc.createElement('button');
    retry.type = 'button';
    retry.setAttribute(ATTR.node, 'seg-retry');
    retry.textContent = '重试';
    retry.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void this.retrySegment(seg.id);
    });
    box.append(text, retry);
    fitHost(seg.el);
    seg.el.appendChild(box);
  }

  private removeSegmentNodes(seg: ManagedSegment): void {
    const existing = seg.el.querySelectorAll(`[${ATTR.segment}="${seg.id}"]`);
    existing.forEach((node) => node.remove());
    seg.el.removeAttribute(ATTR.hidden);
    seg.el.removeAttribute(ATTR.inner);
    releaseHost(seg.el);
  }

  private applyModeToAll(): void {
    for (const seg of this.segments.values()) {
      if (seg.status === 'done' && typeof seg.translation === 'string') {
        this.renderSegmentTranslation(seg);
      }
    }
  }

  applyRuntime(
    behavior: PageBehavior,
    targetLang: string,
    neverLanguages: string[],
    excludeSelectors: string[] = [],
  ): void {
    this.behavior = behavior;
    this.targetLang = targetLang || 'zh-CN';
    this.neverLanguages = neverLanguages;
    this.excludeSelectors = excludeSelectors;
    this.applyModeToAll();
    if (this.engaged && this.behavior.translateToEnd) {
      this.resumeIfNeeded(this.runToken);
    }
  }

  toggleMask(): void {
    this.maskActive = !this.maskActive;
    const emphasis = this.maskActive ? 'mask' : this.reading.emphasis;
    document
      .querySelectorAll(`[${ATTR.node}="translation"]`)
      .forEach((node) => node.setAttribute('data-emphasis', emphasis));
  }

  applyReading(style: ReadingStyle): void {
    this.reading = style;
    for (const seg of this.segments.values()) {
      if (seg.status === 'done' && typeof seg.translation === 'string')
        this.renderSegmentTranslation(seg);
    }
  }

  setDisplayMode(mode: DisplayMode): PageProgress {
    if (this.displayMode !== mode) {
      this.displayMode = mode;
      this.applyModeToAll();
    }
    const progress = this.getProgress();
    this.emitProgress(progress);
    return progress;
  }

  toggleDisplayMode(): void {
    this.setDisplayMode(this.displayMode === 'bilingual' ? 'translation' : 'bilingual');
  }

  async retrySegment(segmentId: string): Promise<void> {
    const seg = this.segments.get(segmentId);
    if (!seg || !seg.el.isConnected) return;
    this.removeSegmentNodes(seg);
    seg.status = 'queued';
    delete seg.error;
    this.state = 'running';
    this.emitProgress(this.getProgress());
    void this.pumpQueue(this.runToken);
  }

  async retryFailedSegments(): Promise<PageProgress> {
    let any = false;
    for (const seg of this.segments.values()) {
      if (seg.status === 'error') {
        this.removeSegmentNodes(seg);
        seg.status = 'queued';
        delete seg.error;
        any = true;
      }
    }
    if (!any) return this.getProgress();
    if (!this.engaged) {
      this.engaged = true;
      this.startObserver(this.runToken);
    }
    this.state = 'running';
    const progress = this.getProgress();
    this.emitProgress(progress);
    void this.pumpQueue(this.runToken);
    return progress;
  }

  async stop(): Promise<PageProgress> {
    if (!this.engaged && this.segments.size === 0 && this.state === 'idle') {
      return this.getProgress();
    }
    this.engaged = false;
    this.stopObserver();
    await this.cancelActiveBatches();
    for (const seg of this.segments.values()) {
      if (seg.status === 'queued' || seg.status === 'running') {
        if (seg.status === 'running') this.removeSegmentNodes(seg);
        seg.status = 'error';
        seg.error = '已停止后续翻译';
      }
    }
    this.state = this.segments.size === 0 ? 'idle' : 'stopped';
    const progress = this.getProgress();
    this.emitProgress(progress);
    return progress;
  }

  async restore(clearContinue = true): Promise<PageProgress> {
    if (clearContinue) {
      try {
        sessionStorage.removeItem('lexhalo-continue');
      } catch {
        /* 忽略存储访问限制 */
      }
    }
    this.engaged = false;
    this.stopObserver();
    await this.cancelActiveBatches();
    for (const seg of this.segments.values()) {
      this.removeSegmentNodes(seg);
    }
    document
      .querySelectorAll(
        `[${ATTR.node}="translation"], [${ATTR.node}="seg-error"], [${ATTR.node}="loading"]`,
      )
      .forEach((node) => node.remove());
    document
      .querySelectorAll(`[${ATTR.hidden}]`)
      .forEach((node) => node.removeAttribute(ATTR.hidden));
    document
      .querySelectorAll(`[${ATTR.inner}]`)
      .forEach((node) => node.removeAttribute(ATTR.inner));
    const titled = document.querySelector('title');
    const originalTitle = titled?.getAttribute('data-lexhalo-title') ?? null;
    if (titled && originalTitle !== null) {
      titled.textContent = originalTitle;
      titled.removeAttribute('data-lexhalo-title');
    }
    const style = document.getElementById(STYLE_ID);
    if (style) style.remove();
    this.segments.clear();
    this.elementToId = new WeakMap();
    this.totalChars = 0;
    this.truncated = false;
    this.maskActive = false;
    this.notice = undefined;
    this.state = 'idle';
    const progress = this.getProgress();
    this.emitProgress(progress);
    return progress;
  }

  private async cancelActiveBatches(): Promise<void> {
    this.runToken += 1;
    for (const timer of this.pollTimers) clearTimeout(timer);
    this.pollTimers.clear();
    const tasks = Array.from(this.activeTaskIds).filter((id) => !id.startsWith('creating:'));
    this.activeTaskIds.clear();
    await Promise.allSettled(tasks.map((taskId) => this.send({ type: 'task/cancel', taskId })));
  }

  private startObserver(token: number): void {
    this.stopObserver();
    if (typeof IntersectionObserver !== 'undefined') {
      this.io = new IntersectionObserver(
        (entries) => {
          if (token !== this.runToken || !this.engaged) return;
          let hit = false;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            this.visibleEls.add(entry.target);
            hit = true;
          }
          if (hit) this.resumeIfNeeded(token);
        },
        { rootMargin: '240px 0px 480px 0px' },
      );
      for (const seg of this.segments.values()) {
        this.observeSegment(seg);
      }
    }
    if (typeof MutationObserver !== 'undefined' && document.body) {
      this.observer = new MutationObserver((records) => {
        if (token !== this.runToken || !this.engaged || this.truncated) return;
        let relevant = false;
        for (const rec of records) {
          if (rec.target instanceof Element && isOwnNode(rec.target)) continue;
          for (const added of Array.from(rec.addedNodes)) {
            if (added.nodeType === 1 && !isOwnNode(added as Element)) {
              relevant = true;
              break;
            }
          }
          if (relevant) break;
        }
        if (!relevant || this.mutationTimer !== null) return;
        this.mutationTimer = window.setTimeout(() => {
          this.mutationTimer = null;
          if (token !== this.runToken || !this.engaged) return;
          const scanned = scanDocument(document, this.scope, this.excludeSelectors);
          let addedAny = false;
          for (const item of scanned.candidates) {
            if (this.elementToId.has(item.el)) continue;
            const reg = this.registerCandidate(item.el, item.text);
            if (this.truncated) break;
            if (!reg) continue;
            this.observeSegment(reg);
            addedAny = true;
          }
          if (addedAny) {
            this.resumeIfNeeded(token);
          }
        }, 320);
      });
      this.observer.observe(document.body, { childList: true, subtree: true });
    }
    this.scrollPump = () => {
      if (token !== this.runToken || !this.engaged || this.behavior.translateToEnd) return;
      this.resumeIfNeeded(token);
    };
    window.addEventListener('scroll', this.scrollPump, { passive: true });
  }

  private stopObserver(): void {
    if (this.scrollPump) {
      window.removeEventListener('scroll', this.scrollPump);
      this.scrollPump = null;
    }
    if (this.io) {
      this.io.disconnect();
      this.io = null;
    }
    this.visibleEls = new WeakSet();
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.mutationTimer !== null) {
      clearTimeout(this.mutationTimer);
      this.mutationTimer = null;
    }
  }

  private emitProgress(progress: PageProgress): void {
    this.onProgress(progress);
    void this.send({ type: 'page/progress', progress }).catch(() => undefined);
  }
}
