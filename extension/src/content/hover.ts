import { MAX_SEGMENT_CHARS } from '../shared/contract';
import type {
  ContentConfig,
  CreateRequestPayload,
  PageBehavior,
  Reply,
  TaskOverrides,
  TaskPollResult,
} from '../shared/messages';
import { DEFAULT_BEHAVIOR, type HoverKey } from '../shared/messages';
import { isEditableTarget } from './card';
import { fitHost, releaseHost } from './layout';
import { guessLang } from './page';

const BLOCKS = new Set([
  'P',
  'LI',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'BLOCKQUOTE',
  'TD',
  'TH',
  'DD',
  'DT',
  'FIGCAPTION',
]);

export function modifierHeld(
  event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
  key: HoverKey,
): boolean {
  if (key === 'direct') return true;
  if (key === 'alt') return event.altKey && !event.ctrlKey && !event.metaKey;
  if (key === 'ctrl') return (event.ctrlKey || event.metaKey) && !event.altKey;
  if (key === 'shift') return event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
  return false;
}

export function blockText(block: HTMLElement): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? '');
      return;
    }
    if (node instanceof HTMLElement && node.hasAttribute('data-lexhalo-node')) return;
    node.childNodes.forEach(walk);
  };
  walk(block);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

export function paragraphOf(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  if (target.closest('#lexhalo-ext-shadow-host, [data-lexhalo-node]')) return null;
  if (isEditableTarget(target)) return null;
  let current: Element | null = target;
  while (current && current !== document.body && current !== document.documentElement) {
    if (!(current instanceof HTMLElement)) return null;
    const text = blockText(current);
    const length = [...text].length;
    const nested = current.querySelector('p, li, h1, h2, h3, h4, td, blockquote');
    if (BLOCKS.has(current.tagName) && length > 0 && length <= MAX_SEGMENT_CHARS && !nested)
      return current;
    if (current.tagName === 'DIV' && length > 0 && length <= MAX_SEGMENT_CHARS && !nested)
      return current;
    current = current.parentElement;
  }
  return null;
}

function requestId(prefix: string): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  const token = Array.from(bytes, (item) => item.toString(36).padStart(2, '0'))
    .join('')
    .slice(0, 14);
  return `${prefix}_${token}`;
}

export class HoverTranslator {
  private behavior: PageBehavior = DEFAULT_BEHAVIOR;
  private targetLang = 'zh-CN';
  private instanceId = '';
  private host = '';
  private neverLanguages: string[] = [];
  private timer = 0;
  private run = 0;
  private taskId: string | null = null;
  private current: HTMLElement | null = null;
  private pending: HTMLElement | null = null;
  private readonly done = new WeakSet<HTMLElement>();
  private point = { x: 0, y: 0 };
  private listening = false;
  private readonly pageSessionId = requestId('hv');

  constructor(private readonly send: <T>(message: unknown) => Promise<Reply<T>>) {}

  apply(config: ContentConfig): void {
    this.behavior = config.behavior;
    this.targetLang = config.summary.defaults.targetLang || this.targetLang;
    this.instanceId = config.behavior.hoverInstanceId;
    this.neverLanguages = config.summary.prefs.neverLanguages;
    try {
      this.host = location.hostname;
    } catch {
      this.host = '';
    }
    this.ensure();
  }

  translateAtPoint(): void {
    const target = document.elementFromPoint(this.point.x, this.point.y);
    const block = paragraphOf(target);
    if (!block) return;
    this.done.delete(block);
    void this.request(block);
  }

  clear(): void {
    this.run += 1;
    window.clearTimeout(this.timer);
    this.timer = 0;
    this.pending = null;
    void this.cancelTask();
    document.querySelectorAll('[data-lexhalo-node="hover"]').forEach((node) => node.remove());
    document
      .querySelectorAll('[data-lexhalo-hover-mode]')
      .forEach((node) => node.removeAttribute('data-lexhalo-hover-mode'));
    this.current = null;
  }

  private ensure(): void {
    if (this.listening) return;
    this.listening = true;
    document.addEventListener('pointermove', this.onMove, true);
    document.addEventListener('keyup', this.onKey, true);
  }

  private onMove = (event: PointerEvent): void => {
    this.point = { x: event.clientX, y: event.clientY };
    if (!modifierHeld(event, this.behavior.hoverKey)) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    if (this.behavior.hoverHiddenSites.includes(this.host)) return;
    const block = paragraphOf(event.target);
    if (!block) {
      window.clearTimeout(this.timer);
      this.timer = 0;
      this.pending = null;
      return;
    }
    if (this.done.has(block)) {
      if (!this.behavior.hoverToggle) {
        window.clearTimeout(this.timer);
        this.timer = 0;
        this.pending = null;
        return;
      }
      if (block === this.pending) return;
      window.clearTimeout(this.timer);
      this.pending = block;
      this.timer = window.setTimeout(() => {
        this.pending = null;
        if (!block.isConnected) return;
        this.restore(block);
      }, this.behavior.hoverDelay);
      return;
    }
    if (block === this.current || block === this.pending) return;
    window.clearTimeout(this.timer);
    this.pending = block;
    this.timer = window.setTimeout(() => {
      this.pending = null;
      if (!block.isConnected) return;
      void this.request(block);
    }, this.behavior.hoverDelay);
  };

  private onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      this.clear();
      return;
    }
    const released =
      (this.behavior.hoverKey === 'alt' && event.key === 'Alt') ||
      (this.behavior.hoverKey === 'ctrl' && (event.key === 'Control' || event.key === 'Meta')) ||
      (this.behavior.hoverKey === 'shift' && event.key === 'Shift');
    if (!released) return;
    window.clearTimeout(this.timer);
    this.timer = 0;
    this.pending = null;
    if (this.taskId) {
      this.current = null;
      return;
    }
    this.current = null;
  };

  private async request(block: HTMLElement): Promise<void> {
    const text = blockText(block);
    const length = [...text].length;
    if (length < this.behavior.minChars || length > MAX_SEGMENT_CHARS) return;
    const guessed = guessLang(text);
    if (this.behavior.sameLanguageNotice && guessed && guessed === this.targetLang) return;
    if (guessed && this.neverLanguages.includes(guessed)) return;
    if (this.current && this.current !== block)
      this.current.querySelector(':scope > [data-lexhalo-node="hover"]')?.remove();
    await this.cancelTask();
    const run = ++this.run;
    this.current = block;
    this.paint(block, '…');
    const overrides: TaskOverrides = {};
    if (this.targetLang) overrides.targetLang = this.targetLang;
    if (this.instanceId) overrides.instanceId = this.instanceId;
    const payload: CreateRequestPayload = {
      kind: 'selection',
      requestId: requestId('req'),
      pageSessionId: this.pageSessionId,
      overrides,
      segments: [{ id: 'hov-0', text, textVersion: 1 }],
    };
    const created = await this.send<{ taskId: string }>({ type: 'task/create', payload });
    if (run !== this.run || this.current !== block) return;
    if (!created.ok) {
      this.current = null;
      this.paint(block, created.message);
      return;
    }
    this.taskId = created.taskId;
    void this.poll(run, block, created.taskId);
  }

  private async poll(run: number, block: HTMLElement, taskId: string): Promise<void> {
    for (let step = 0; step < 40; step += 1) {
      if (run !== this.run || this.taskId !== taskId) return;
      await new Promise((resolve) => window.setTimeout(resolve, 220));
      if (run !== this.run || this.taskId !== taskId) return;
      const res = await this.send<TaskPollResult>({ type: 'task/poll', taskId });
      if (run !== this.run || this.taskId !== taskId) return;
      if (!res.ok) {
        this.taskId = null;
        this.current = null;
        this.paint(block, res.message);
        return;
      }
      const seg = res.snapshot.segments.find((item) => item.id === 'hov-0');
      if (seg?.status === 'done' && typeof seg.text === 'string') {
        this.taskId = null;
        this.done.add(block);
        this.paint(block, seg.text);
        return;
      }
      if (
        seg?.status === 'error' ||
        res.snapshot.state === 'error' ||
        res.snapshot.state === 'cancelled'
      ) {
        this.taskId = null;
        this.current = null;
        this.paint(
          block,
          seg?.error || (res.snapshot.state === 'cancelled' ? '已取消本次翻译' : '翻译失败'),
        );
        return;
      }
      if (res.snapshot.state === 'done') {
        this.taskId = null;
        this.done.add(block);
        this.paint(block, seg?.text ?? '');
        return;
      }
    }
  }

  private paint(block: HTMLElement, text: string): void {
    let node = block.querySelector(':scope > [data-lexhalo-node="hover"]');
    if (!(node instanceof HTMLElement)) {
      const line = document.createElement('br');
      line.setAttribute('data-lexhalo-node', 'hover-break');
      node = document.createElement('span');
      node.setAttribute('data-lexhalo-node', 'hover');
      fitHost(block);
      block.append(line, node);
    }
    node.textContent = text;
    if (this.behavior.hoverMode === 'translation')
      block.setAttribute('data-lexhalo-hover-mode', 'translation');
    else block.removeAttribute('data-lexhalo-hover-mode');
  }

  private restore(block: HTMLElement): void {
    block.querySelector(':scope > [data-lexhalo-node="hover-break"]')?.remove();
    block.querySelector(':scope > [data-lexhalo-node="hover"]')?.remove();
    block.removeAttribute('data-lexhalo-hover-mode');
    releaseHost(block);
    this.done.delete(block);
    if (this.current === block) this.current = null;
  }

  private async cancelTask(): Promise<void> {
    const taskId = this.taskId;
    this.taskId = null;
    this.run += 1;
    if (!taskId) return;
    await this.send({ type: 'task/cancel', taskId }).catch(() => undefined);
  }
}
