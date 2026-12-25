import { languageLabel } from '../shared/languages';
import type {
  ContentConfig,
  CreateRequestPayload,
  PageProgress,
  Reply,
  TaskOverrides,
  TaskPollResult,
  ThemeMode,
} from '../shared/messages';
import { ATTR } from './segmenter';
import shadowCss from './shadow.css?inline';
import brandSvg from '../../icons/icon.svg?raw';

export interface SelectionBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface SelectionSnapshot {
  token: number;
  text: string;
  rect: SelectionBox;
  /** 选区结束点在起始边界。没有指针时，图标放在该行外侧。 */
  atStart?: boolean;
  /** 松开鼠标时的视口坐标。有指针时，图标放在其右下方。 */
  pointer?: { x: number; y: number };
}

export function pickSelectionRect<T extends { width: number; height: number }>(
  rects: readonly T[],
  atStart: boolean,
): T | null {
  const visible = rects.filter((rect) => rect.width > 0 || rect.height > 0);
  if (visible.length === 0) return null;
  return atStart ? visible[0]! : visible[visible.length - 1]!;
}

export function focusIsRangeStart(
  range: Range,
  focusNode: Node | null,
  focusOffset: number,
): boolean {
  if (!focusNode) return false;
  if (focusNode === range.startContainer && focusOffset === range.startOffset) return true;
  if (focusNode === range.endContainer && focusOffset === range.endOffset) return false;
  try {
    return range.comparePoint(focusNode, focusOffset) < 0;
  } catch {
    return false;
  }
}

/** 图标放在指针右下方，不盖住指针。贴边时收到视口内。 */
export function placeSelectionIconNearPointer(
  point: { x: number; y: number },
  viewport: { width: number; height: number },
  icon: number,
): { left: number; top: number } {
  const gap = 8;
  const margin = 8;
  return {
    left: clamp(point.x + gap, margin, Math.max(margin, viewport.width - icon - margin)),
    top: clamp(point.y + gap, margin, Math.max(margin, viewport.height - icon - margin)),
  };
}

/** 图标贴在结束所在行的外侧，与该行垂直对齐，不盖住该行文字。 */
export function placeSelectionIcon(
  rect: Pick<SelectionBox, 'left' | 'top' | 'right' | 'bottom' | 'height'>,
  viewport: { width: number; height: number },
  icon: number,
  atStart: boolean,
): { left: number; top: number } {
  const gap = 6;
  const margin = 8;
  const aligned = rect.top + (rect.height - icon) / 2;
  const after = rect.right + gap;
  const before = rect.left - gap - icon;
  const fits = (left: number) => left >= margin && left + icon <= viewport.width - margin;
  let left = atStart ? before : after;
  if (!fits(left)) left = atStart ? after : before;
  if (!fits(left)) {
    const above = rect.top - gap - icon;
    const below = rect.bottom + gap;
    return {
      left: clamp(
        atStart ? rect.left : rect.right - icon,
        margin,
        Math.max(margin, viewport.width - icon - margin),
      ),
      top: clamp(
        above >= margin ? above : below,
        margin,
        Math.max(margin, viewport.height - icon - margin),
      ),
    };
  }
  return {
    left,
    top: clamp(aligned, margin, Math.max(margin, viewport.height - icon - margin)),
  };
}

export interface PageBarActions {
  onStop: () => void;
  onRestore: () => void;
  onRetryFailed: () => void;
  onToggleMode: () => void;
}

export interface FloatActions {
  onStart: () => void;
  onStop: () => void;
  onRestore: () => void;
  onToggleMode: () => void;
  onRetryFailed: () => void;
}

const HOST_ID = 'lexhalo-ext-shadow-host';

const HOST_RESET = ':host{all:initial}';

const ROOT =
  'box-border font-sans text-[13px] leading-normal text-[#0f172a] antialiased [&_*]:box-border dark:text-slate-100';
const BRAND_MARK = brandSvg.replace('<svg ', '<svg aria-hidden="true" ');
const TRIGGER =
  'fixed z-[2147483645] inline-flex size-[24px] cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent p-0 shadow-[0_2px_8px_rgba(17,24,39,0.18)] hover:brightness-95 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-[#1d5bd6]';
const DOT =
  'fixed z-[2147483645] size-[8px] cursor-pointer rounded-full border-0 bg-[#1d5bd6] p-0 dark:bg-[#2563eb]';
const FLOAT =
  'fixed z-[2147483646] box-border inline-flex h-[28px] items-center gap-[6px] border-0 bg-white dark:bg-[#141922]';
const FLOAT_BALL =
  'relative inline-flex size-[28px] shrink-0 cursor-grab touch-none items-center justify-center overflow-hidden rounded-[6px] border-0 bg-transparent p-0 select-none hover:brightness-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1d5bd6] active:scale-[0.985] active:cursor-grabbing dark:focus-visible:outline-[#3b82f6]';
const FLOAT_MENU = 'inline-flex items-center gap-[6px]';
const FLOAT_PRIMARY =
  'inline-flex h-[24px] shrink-0 cursor-pointer items-center rounded-[6px] border border-[#1d5bd6] bg-[#1d5bd6] px-[10px] text-[13px] leading-[18px] whitespace-nowrap text-white hover:border-[#174ab3] hover:bg-[#174ab3] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1d5bd6] active:scale-[0.985] dark:border-[#2563eb] dark:bg-[#2563eb] dark:hover:border-[#3b76f6] dark:hover:bg-[#3b76f6] dark:focus-visible:outline-[#3b82f6]';
const FLOAT_ITEM =
  'inline-flex h-[24px] shrink-0 cursor-pointer items-center rounded-[6px] border border-[#e2e8f0] bg-transparent px-[10px] text-[13px] leading-[18px] whitespace-nowrap text-[#111827] hover:bg-[#e6e9ef] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1d5bd6] active:scale-[0.985] dark:border-[#2a3342] dark:text-[#f2f4f8] dark:hover:bg-[#1b222e] dark:focus-visible:outline-[#3b82f6]';
const FLOAT_STATUS =
  'm-0 shrink-0 px-1 text-[13px] leading-[18px] whitespace-nowrap text-[#475569] dark:text-[#cbd5e1]';

function brandMark(frameClass: string): string {
  return `<span data-lexhalo-mark="true" class="${frameClass} inline-flex shrink-0 [&_svg]:size-full">${BRAND_MARK}</span>`;
}

function floatStatusText(progress: PageProgress | null): string {
  if (!progress) return '';
  if (progress.state === 'idle' && progress.translated === 0 && progress.failed === 0) return '';
  const count =
    progress.total > 0 ? `${progress.translated}/${progress.total}` : `${progress.translated}`;
  const fail = progress.failed > 0 ? ` · 失败 ${progress.failed}` : '';
  if (progress.state === 'running') return `正在翻译 ${count}${fail}`;
  if (progress.translated > 0 || progress.failed > 0) return `已译 ${count}${fail}`;
  return '';
}
const CARD =
  'fixed z-[2147483646] flex w-[320px] max-w-[calc(100vw-16px)] max-h-[min(360px,calc(100vh-16px))] flex-col overflow-hidden rounded-2xl border border-[#111827]/12 bg-white text-[#111827] shadow-2xl dark:border-[#e2e8f0]/14 dark:bg-[#171d27] dark:text-[#f2f4f8]';
const HEADER =
  'flex h-10 shrink-0 items-center gap-1 border-b border-[#111827]/9 bg-[#f8f9fb] px-2 dark:border-[#e2e8f0]/10 dark:bg-[#121720]';
const PICKER = 'min-w-0 shrink';
const PICKER_TRIGGER =
  'flex h-7 max-w-[144px] cursor-pointer items-center gap-1 rounded-md border-0 bg-transparent px-1 text-xs font-bold text-[#111827] outline-none hover:bg-[#e6e9ef] dark:text-[#f2f4f8] dark:hover:bg-[#1b222e]';
const PICKER_VALUE = 'min-w-0 overflow-hidden text-ellipsis whitespace-nowrap';
const PICKER_CARET = 'shrink-0 text-[10px] text-[#6b7280] dark:text-[#768294]';
const PICKER_MENU =
  'fixed z-[2147483647] m-0 max-h-[220px] list-none overflow-y-auto rounded-[10px] border border-[#111827]/14 bg-white p-1 shadow-[0_12px_28px_rgba(17,24,39,0.16)] dark:border-[#e2e8f0]/16 dark:bg-[#141922]';
const PICKER_OPTION =
  'block w-full cursor-pointer rounded-[7px] border-0 bg-transparent px-2 py-1.5 text-left text-xs leading-snug text-[#111827] hover:bg-[#e6e9ef] aria-selected:bg-[#ebf2ff] aria-selected:font-semibold aria-selected:text-[#174ab3] dark:text-[#f2f4f8] dark:hover:bg-[#1b222e] dark:aria-selected:bg-[#3b82f6]/18 dark:aria-selected:text-[#8cb8ff]';
const ICON_BTN =
  'inline-flex size-[26px] shrink-0 cursor-pointer items-center justify-center rounded-[7px] border border-transparent bg-transparent p-0 text-[13px] text-[#4b5563] hover:bg-[#e6e9ef] hover:text-[#111827] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#1d5bd6] dark:text-[#a0aab8] dark:hover:bg-[#1b222e] dark:hover:text-[#f2f4f8] dark:focus-visible:outline-[#3b82f6]';
const SOURCE_TEXT =
  'mx-3 mt-2.5 max-h-24 overflow-y-auto rounded-[10px] border border-[#111827]/9 bg-[#f8f9fb] px-2.5 py-2 text-sm leading-[22px] break-words whitespace-pre-wrap text-[#111827] dark:border-[#e2e8f0]/10 dark:bg-[#121720] dark:text-[#f2f4f8]';
const BODY =
  'max-h-48 overflow-y-auto pr-12 text-sm leading-relaxed break-words whitespace-pre-wrap text-slate-900 dark:text-slate-100';
const ERROR =
  'rounded-[10px] border border-red-200 bg-red-50 px-2.5 py-2 text-xs leading-normal text-red-700 dark:border-red-400/40 dark:bg-red-900/30 dark:text-red-300';
const FOOTER = 'absolute top-2 right-2 flex items-center gap-0.5';
const BTN =
  'inline-flex size-7 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent p-0 text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white';
const BTN_TEXT =
  'inline-flex h-7 cursor-pointer items-center rounded-md border-0 bg-transparent px-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800';
const BTN_PRIMARY =
  'inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-[#1d5bd6] bg-[#1d5bd6] px-[11px] text-xs font-semibold text-white transition-colors duration-[120ms] hover:bg-[#174ab3] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#1d5bd6] dark:border-[#2563eb] dark:bg-[#2563eb] dark:text-white dark:hover:bg-[#3b76f6]';
const PROGRESS =
  'fixed right-4 bottom-4 z-[2147483644] inline-flex h-8 items-center gap-[7px] rounded-full border border-[#dbe2ea] bg-white/95 px-2.5 text-xs font-medium text-[#111827] shadow-[0_10px_28px_rgba(17,24,39,0.16)] select-none dark:border-[#2a3342] dark:bg-[#141922]/95 dark:text-[#f2f4f8] dark:shadow-[0_10px_28px_rgba(2,6,23,0.55)]';
const PILL =
  'h-[22px] cursor-pointer rounded-full border border-transparent bg-[#ebf2ff] px-2 text-[11.5px] font-semibold text-[#174ab3] transition-colors duration-[120ms] hover:bg-[#dbeafe] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#1d5bd6] dark:border-[#2a3342] dark:bg-[#1b222e] dark:text-[#8cb8ff] dark:hover:bg-[#253041]';

function isTopFrame(): boolean {
  try {
    return window.top === window;
  } catch {
    return false;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function randomId(prefix: string): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  const token = Array.from(bytes, (b) => b.toString(36).padStart(2, '0'))
    .join('')
    .slice(0, 14);
  return `${prefix}_${token}`;
}

export function isEditableTarget(node: Node | null): boolean {
  let current: Node | null = node;
  while (current) {
    if (current.nodeType === 1) {
      const el = current as Element;
      if (el.hasAttribute(ATTR.node)) return true;
      const tag = el.tagName.toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if ((el as HTMLElement).isContentEditable) return true;
      const ce = el.getAttribute('contenteditable');
      if (ce !== null && ce !== 'false') return true;
    }
    current = current.parentNode;
  }
  return false;
}

export class SelectionOverlay {
  private host: HTMLDivElement | null = null;
  private root: HTMLDivElement | null = null;
  private triggerEl: HTMLButtonElement | null = null;
  private floatEl: HTMLDivElement | null = null;
  private floatActions: FloatActions | null = null;
  private floatProgress: PageProgress | null = null;
  private floatSide: 'left' | 'right' = 'right';
  private floatMini = true;
  private floatTopPx = 160;
  private floatDragLeft: number | null = null;
  private floatOpen = false;
  private floatDragging = false;
  private floatSuppressClick = false;
  private floatPointer: {
    id: number;
    x: number;
    y: number;
    left: number;
    top: number;
    moved: boolean;
    movedX: boolean;
  } | null = null;
  private cleanupFloatDrag: (() => void) | null = null;
  private floatOutsideBound = false;
  private floatCloseTimer: number | null = null;
  private cardEl: HTMLDivElement | null = null;
  private closeOpenPicker: (() => void) | null = null;
  private progressEl: HTMLDivElement | null = null;
  private progressCollapsed = false;
  private progressOffset = { right: 16, bottom: 16 };
  private config: ContentConfig | null = null;
  private snapshot: SelectionSnapshot | null = null;
  private activeRunId = 0;
  private activeTaskId: string | null = null;
  private pollTimer: number | null = null;
  private pageSessionId = randomId('ps');
  private targetLang = 'zh-CN';
  private instanceId = '';
  private pinnedInstance = '';
  private pinnedTarget = '';
  private applyResult: ((text: string) => void) | null = null;
  private remountAt = 0;
  private remountTries = 0;

  constructor(private readonly send: <T>(msg: unknown) => Promise<Reply<T>>) {}

  syncFloat(config: ContentConfig, actions: FloatActions): void {
    this.floatActions = actions;
    let host: string;
    try {
      host = location.hostname;
    } catch {
      host = '';
    }
    const visible =
      isTopFrame() && config.behavior.floatBall && !config.behavior.floatHiddenSites.includes(host);
    if (!visible) {
      this.cleanupFloatDrag?.();
      this.cleanupFloatDrag = null;
      this.floatEl?.remove();
      this.floatEl = null;
      this.floatOpen = false;
      this.floatDragging = false;
      this.floatDragLeft = null;
      this.floatPointer = null;
      return;
    }
    const root = this.ensureRoot();
    let float = this.floatEl;
    if (!float) {
      float = this.createFloat();
      root.append(float);
      this.floatEl = float;
      this.bindFloatOutside();
    }
    this.floatSide = config.behavior.floatSide;
    this.floatMini = config.behavior.floatMini;
    if (!this.floatDragging) {
      this.floatTopPx = config.behavior.floatTop;
      float.style.top = `${this.floatTopPx}px`;
    }
    float.className = FLOAT;
    float.style.bottom = 'auto';
    float.style.transform = '';
    this.paintFloat();
  }

  setFloatProgress(progress: PageProgress): void {
    this.floatProgress = progress;
    this.paintFloat();
  }

  private createFloat(): HTMLDivElement {
    const wrap = document.createElement('div');
    wrap.setAttribute('data-lexhalo-float', 'true');
    const box = document.createElement('div');
    box.setAttribute('data-lexhalo-float-box', 'true');
    box.className = 'relative size-[28px] shrink-0';
    const ring = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    ring.setAttribute('viewBox', '0 0 44 44');
    ring.setAttribute('data-lexhalo-float-ring', 'true');
    ring.setAttribute('aria-hidden', 'true');
    ring.setAttribute('class', 'pointer-events-none absolute inset-0 size-full');
    ring.toggleAttribute('hidden', true);
    const track = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    track.setAttribute('cx', '22');
    track.setAttribute('cy', '22');
    track.setAttribute('r', '19');
    track.setAttribute('fill', 'none');
    track.setAttribute('stroke-width', '2.5');
    track.setAttribute('class', 'stroke-[#dbeafe] dark:stroke-[#2a3342]');
    const arc = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    arc.setAttribute('cx', '22');
    arc.setAttribute('cy', '22');
    arc.setAttribute('r', '19');
    arc.setAttribute('fill', 'none');
    arc.setAttribute('stroke-width', '2.5');
    arc.setAttribute('stroke-linecap', 'round');
    arc.setAttribute('transform', 'rotate(-90 22 22)');
    arc.setAttribute('data-lexhalo-float-arc', 'true');
    arc.setAttribute('class', 'stroke-[#1d5bd6] dark:stroke-[#3b82f6]');
    const reduce =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    arc.style.transition = reduce ? 'none' : 'stroke-dashoffset 150ms ease-out';
    ring.append(track, arc);

    const ball = document.createElement('button');
    ball.type = 'button';
    ball.className = FLOAT_BALL;
    ball.setAttribute('data-lexhalo-float-ball', 'true');
    ball.setAttribute('aria-haspopup', 'true');
    ball.style.touchAction = 'none';
    ball.style.userSelect = 'none';
    ball.insertAdjacentHTML(
      'beforeend',
      `<span data-lexhalo-mark="true" class="pointer-events-none absolute inset-0 overflow-hidden rounded-[6px]"><span class="block [&_svg]:block [&_svg]:size-full" style="width:114.2857%;height:114.2857%;margin:-7.1429%">${BRAND_MARK}</span></span>`,
    );

    const menu = document.createElement('div');
    menu.setAttribute('data-lexhalo-float-menu', 'true');
    const status = document.createElement('p');
    status.setAttribute('data-lexhalo-float-status', 'true');
    status.className = FLOAT_STATUS;
    status.hidden = true;
    const primary = this.floatMenuButton('data-lexhalo-float-primary', FLOAT_PRIMARY, () =>
      this.runFloatPrimary(),
    );
    const restore = this.floatMenuButton('data-lexhalo-float-restore', FLOAT_ITEM, () =>
      this.floatActions?.onRestore(),
    );
    restore.textContent = '恢复原文';
    restore.hidden = true;
    const mode = this.floatMenuButton('data-lexhalo-float-mode', FLOAT_ITEM, () =>
      this.floatActions?.onToggleMode(),
    );
    const retry = this.floatMenuButton('data-lexhalo-float-retry', FLOAT_ITEM, () =>
      this.floatActions?.onRetryFailed(),
    );
    retry.textContent = '重试失败段';
    retry.hidden = true;
    const settings = this.floatMenuButton('data-lexhalo-float-settings', FLOAT_ITEM, () => {
      void this.send({ type: 'content/open-float' });
    });
    settings.textContent = '插件设置';
    menu.append(status, restore, mode, retry, settings, primary);
    ball.append(ring);
    box.append(ball);
    wrap.append(box, menu);
    this.bindFloatPointer(wrap, ball);
    return wrap;
  }

  private floatMenuButton(attr: string, className: string, onClick: () => void): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute(attr, 'true');
    button.className = className;
    button.tabIndex = -1;
    button.style.boxSizing = 'border-box';
    button.style.height = '24px';
    button.style.padding = '0 10px';
    button.style.borderRadius = '6px';
    button.style.fontSize = '13px';
    button.style.lineHeight = '18px';
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
    });
    return button;
  }

  private bindFloatPointer(float: HTMLDivElement, ball: HTMLButtonElement): void {
    float.addEventListener('mouseenter', () => {
      if (this.floatDragging) return;
      this.setFloatOpen(true);
    });
    float.addEventListener('mouseleave', () => {
      if (this.floatDragging) return;
      const rootNode = float.getRootNode();
      const active = rootNode instanceof ShadowRoot ? rootNode.activeElement : null;
      if (active && float.contains(active)) return;
      this.setFloatOpen(false);
    });
    float.addEventListener('focusin', () => {
      if (this.floatDragging) return;
      this.setFloatOpen(true);
    });
    float.addEventListener('focusout', () => {
      if (this.floatDragging) return;
      window.setTimeout(() => {
        if (this.floatDragging) return;
        const rootNode = float.getRootNode();
        const active = rootNode instanceof ShadowRoot ? rootNode.activeElement : null;
        if (active && float.contains(active)) return;
        this.setFloatOpen(false);
      }, 0);
    });
    float.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !this.floatOpen) return;
      event.preventDefault();
      event.stopPropagation();
      this.setFloatOpen(false, true);
      ball.focus();
    });

    const viewportW = () => Math.max(window.innerWidth || 0, 320);
    const viewportH = () => Math.max(window.innerHeight || 0, 200);

    const onMove = (event: PointerEvent) => {
      const drag = this.floatPointer;
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      event.preventDefault();
      drag.moved = true;
      if (Math.abs(dx) >= 4) drag.movedX = true;
      const started = !this.floatDragging;
      this.floatDragging = true;
      const maxTop = Math.max(48, viewportH() - 44);
      const maxLeft = Math.max(8, viewportW() - 36);
      this.floatTopPx = clamp(Math.round(drag.top + dy), 16, maxTop);
      this.floatDragLeft = clamp(Math.round(drag.left + dx), 8, maxLeft);
      if (started) {
        this.floatOpen = false;
        this.placeFloat();
      } else if (this.floatEl) {
        this.floatEl.style.top = `${this.floatTopPx}px`;
        this.floatEl.style.left = `${this.floatDragLeft}px`;
        this.floatEl.style.right = 'auto';
      }
    };

    const endDrag = (event?: PointerEvent) => {
      const drag = this.floatPointer;
      if (!drag) return;
      if (event && event.pointerId !== drag.id) return;
      this.floatPointer = null;
      this.cleanupFloatDrag?.();
      this.cleanupFloatDrag = null;
      if (typeof ball.releasePointerCapture === 'function') {
        try {
          ball.releasePointerCapture(drag.id);
        } catch {
          // 捕获已释放时忽略。
        }
      }
      const dragLeft = this.floatDragLeft;
      this.floatDragLeft = null;
      this.floatDragging = false;
      if (drag.moved) {
        this.floatSuppressClick = true;
        window.setTimeout(() => {
          this.floatSuppressClick = false;
        }, 0);
        let sideChanged = false;
        if (drag.movedX && dragLeft !== null) {
          const nextSide: 'left' | 'right' = dragLeft + 14 < viewportW() / 2 ? 'left' : 'right';
          if (nextSide !== this.floatSide) {
            this.floatSide = nextSide;
            sideChanged = true;
          }
        }
        void this.send(
          sideChanged
            ? { type: 'content/float-move', top: this.floatTopPx, side: this.floatSide }
            : { type: 'content/float-move', top: this.floatTopPx },
        );
      }
      this.placeFloat();
    };

    const onBlur = () => endDrag();

    ball.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      this.cleanupFloatDrag?.();
      const rect = ball.getBoundingClientRect();
      const fallbackLeft = this.floatSide === 'left' ? 8 : Math.max(8, viewportW() - 36);
      const startLeft = rect.width > 0 ? rect.left : fallbackLeft;
      this.floatPointer = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        left: startLeft,
        top: this.floatTopPx,
        moved: false,
        movedX: false,
      };
      this.floatDragging = false;
      this.floatDragLeft = null;
      if (typeof ball.setPointerCapture === 'function') {
        try {
          ball.setPointerCapture(event.pointerId);
        } catch {
          // 无指针捕获时仍通过 window 监听完成拖动。
        }
      }
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', endDrag, true);
      window.addEventListener('pointercancel', endDrag, true);
      window.addEventListener('blur', onBlur);
      this.cleanupFloatDrag = () => {
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', endDrag, true);
        window.removeEventListener('pointercancel', endDrag, true);
        window.removeEventListener('blur', onBlur);
      };
    });
    ball.addEventListener('pointermove', onMove);
    ball.addEventListener('pointerup', endDrag);
    ball.addEventListener('pointercancel', endDrag);
    ball.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (this.floatSuppressClick) {
        this.floatSuppressClick = false;
        return;
      }
      this.runFloatPrimary();
    });
  }

  private bindFloatOutside(): void {
    if (this.floatOutsideBound) return;
    this.floatOutsideBound = true;
    document.addEventListener('pointerdown', (event) => {
      const float = this.floatEl;
      if (!float || !this.floatOpen) return;
      if (event.composedPath().includes(float)) return;
      this.setFloatOpen(false, true);
    });
  }

  private setFloatOpen(open: boolean, immediate = false): void {
    if (open) {
      if (this.floatCloseTimer !== null) {
        window.clearTimeout(this.floatCloseTimer);
        this.floatCloseTimer = null;
      }
      if (this.floatOpen) return;
      this.floatOpen = true;
      this.placeFloat();
      return;
    }
    if (this.floatCloseTimer !== null) {
      window.clearTimeout(this.floatCloseTimer);
      this.floatCloseTimer = null;
    }
    if (!this.floatOpen) return;
    if (!immediate) {
      this.floatCloseTimer = window.setTimeout(() => {
        this.floatCloseTimer = null;
        this.floatOpen = false;
        this.placeFloat();
      }, 80);
      return;
    }
    this.floatOpen = false;
    this.placeFloat();
  }

  private runFloatPrimary(): void {
    const progress = this.floatProgress;
    if (progress?.state === 'running') {
      this.floatActions?.onStop();
      return;
    }
    if ((progress?.translated ?? 0) > 0) {
      this.floatActions?.onRestore();
      return;
    }
    this.floatActions?.onStart();
  }

  private paintFloat(): void {
    const float = this.floatEl;
    if (!float) return;
    const progress = this.floatProgress;
    const running = progress?.state === 'running';
    const translated = (progress?.translated ?? 0) > 0;
    const primary = float.querySelector('[data-lexhalo-float-primary]');
    const restore = float.querySelector('[data-lexhalo-float-restore]');
    const mode = float.querySelector('[data-lexhalo-float-mode]');
    const retry = float.querySelector('[data-lexhalo-float-retry]');
    const status = float.querySelector('[data-lexhalo-float-status]');
    const ball = float.querySelector('[data-lexhalo-float-ball]');
    const primaryLabel = running ? '停止' : translated ? '恢复原文' : '翻译此页';
    if (primary) primary.textContent = primaryLabel;
    if (restore instanceof HTMLButtonElement) restore.hidden = !running;
    if (mode) mode.textContent = progress?.displayMode === 'translation' ? '仅译文' : '双语';
    if (retry instanceof HTMLButtonElement)
      retry.hidden = !(progress && progress.failed > 0 && !running);
    if (status instanceof HTMLElement) {
      const text = floatStatusText(progress);
      status.hidden = text.length === 0;
      status.textContent = text;
    }
    if (ball) {
      ball.setAttribute(
        'aria-label',
        running ? '停止翻译' : translated ? '恢复原文' : '翻译当前页面',
      );
    }
    this.paintFloatRing(progress);
    this.placeFloat();
  }

  private paintFloatRing(progress: PageProgress | null): void {
    const float = this.floatEl;
    if (!float) return;
    const ring = float.querySelector('[data-lexhalo-float-ring]');
    const arc = float.querySelector('[data-lexhalo-float-arc]');
    if (!(ring instanceof SVGElement) || ring.tagName.toLowerCase() !== 'svg') return;
    if (!(arc instanceof SVGElement) || arc.tagName.toLowerCase() !== 'circle') return;
    const total = progress?.total ?? 0;
    const translated = progress?.translated ?? 0;
    const ratio = total > 0 ? Math.min(1, Math.max(0, translated / total)) : 0;
    ring.toggleAttribute('hidden', !(progress?.state === 'running' || ratio > 0));
    const circ = 2 * Math.PI * 19;
    arc.style.strokeDasharray = `${circ}`;
    arc.style.strokeDashoffset = `${circ * (1 - ratio)}`;
  }

  private placeFloat(): void {
    const float = this.floatEl;
    if (!float) return;
    const box = float.querySelector('[data-lexhalo-float-box]');
    const menu = float.querySelector('[data-lexhalo-float-menu]');
    const ball = float.querySelector('[data-lexhalo-float-ball]');
    const shown = !this.floatDragging && (this.floatOpen || !this.floatMini);
    const tucked = !shown;
    float.style.transform = '';
    const visibleTop = Math.min(this.floatTopPx, Math.max(48, (window.innerHeight || 768) - 44));
    float.style.top = `${Math.max(16, visibleTop)}px`;
    const dark = this.root?.classList.contains('dark') ?? false;
    float.style.width = tucked ? '28px' : 'max-content';
    float.style.height = '28px';
    float.style.gap = '6px';
    float.style.overflow = 'visible';
    float.style.justifyContent = 'flex-start';
    float.style.borderRadius = '6px';
    float.style.borderWidth = '0';
    float.style.backgroundColor = tucked ? 'transparent' : '';
    float.style.opacity = this.floatDragging ? '1' : tucked ? '0.4' : '1';
    float.style.boxShadow = tucked
      ? 'none'
      : dark
        ? '0 0 0 1px #334155, 0 1px 3px rgba(2,6,23,0.45)'
        : '0 0 0 1px #e2e8f0, 0 1px 3px rgba(15,23,42,0.06)';
    if (this.floatDragging && this.floatDragLeft !== null) {
      float.style.left = `${this.floatDragLeft}px`;
      float.style.right = 'auto';
      float.style.flexDirection = 'row';
      float.style.padding = '0';
    } else if (this.floatSide === 'left') {
      float.style.left = '8px';
      float.style.right = 'auto';
      float.style.flexDirection = 'row';
      float.style.padding = tucked ? '0' : '0 6px 0 0';
    } else {
      float.style.right = '8px';
      float.style.left = 'auto';
      float.style.flexDirection = 'row-reverse';
      float.style.padding = tucked ? '0' : '0 0 0 6px';
    }
    if (box instanceof HTMLElement && menu instanceof HTMLElement) {
      const status = menu.querySelector('[data-lexhalo-float-status]');
      const primary = menu.querySelector('[data-lexhalo-float-primary]');
      const restore = menu.querySelector('[data-lexhalo-float-restore]');
      const mode = menu.querySelector('[data-lexhalo-float-mode]');
      const retry = menu.querySelector('[data-lexhalo-float-retry]');
      const settings = menu.querySelector('[data-lexhalo-float-settings]');
      const actions = [status, restore, mode, retry, settings, primary].filter(
        (node): node is HTMLElement => node instanceof HTMLElement,
      );
      menu.replaceChildren(...(this.floatSide === 'left' ? actions.reverse() : actions));
      float.replaceChildren(box, menu);
    }
    if (box instanceof HTMLElement) {
      box.style.width = '28px';
      box.style.height = '28px';
      box.style.flex = '0 0 28px';
    }
    if (ball instanceof HTMLElement) {
      ball.setAttribute('aria-expanded', shown ? 'true' : 'false');
      ball.style.position = '';
      ball.style.top = '';
      ball.style.left = '';
      ball.style.right = '';
      ball.style.width = '28px';
      ball.style.height = '28px';
      ball.style.flex = '0 0 28px';
    }
    if (menu instanceof HTMLElement) {
      menu.className = FLOAT_MENU;
      menu.style.gap = '6px';
      menu.hidden = !shown;
      menu.style.position = 'static';
      menu.setAttribute('data-open', shown ? 'true' : 'false');
      for (const button of menu.querySelectorAll('button')) button.tabIndex = shown ? 0 : -1;
    }
  }

  remountSurface(): void {
    if (this.host?.isConnected) {
      this.remountTries = 0;
      return;
    }
    if (!this.config || !this.floatActions) return;
    const now = Date.now();
    if (now - this.remountAt < 300 || this.remountTries > 8) return;
    this.remountAt = now;
    this.remountTries += 1;
    this.host = null;
    this.root = null;
    this.floatEl = null;
    this.floatDragging = false;
    this.floatPointer = null;
    this.floatOpen = false;
    this.triggerEl = null;
    this.cardEl = null;
    this.progressEl = null;
    if (this.config && this.floatActions) this.syncFloat(this.config, this.floatActions);
  }

  setConfig(config: ContentConfig): void {
    this.config = config;
    if (!this.instanceId) this.instanceId = config.summary.defaults.instanceId;
    if (config.summary.defaults.targetLang) this.targetLang = config.summary.defaults.targetLang;
    this.syncTheme(config.theme);
    if (!config.iconEnabled) this.hideTrigger();
  }

  private ensureRoot(): HTMLDivElement {
    if (this.root && this.host?.isConnected) return this.root;
    const existing = document.getElementById(HOST_ID) as HTMLDivElement | null;
    if (existing) existing.remove();
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute(ATTR.node, 'shadow-host');
    host.style.setProperty('display', 'block', 'important');
    host.style.setProperty('visibility', 'visible', 'important');
    host.style.setProperty('opacity', '1', 'important');
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `${HOST_RESET}\n${shadowCss}`;
    const root = document.createElement('div');
    root.className = ROOT;
    shadow.append(style, root);
    (document.documentElement ?? document.body).appendChild(host);
    this.host = host;
    this.root = root;
    this.syncTheme(this.config?.theme ?? 'system');
    return root;
  }

  private syncTheme(theme: ThemeMode): void {
    if (!this.root) return;
    const dark =
      theme === 'dark' ||
      (theme === 'system' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-color-scheme: dark)').matches);
    this.root.classList.toggle('dark', dark);
  }

  isEventInside(target: EventTarget | null): boolean {
    if (!target || !this.host) return false;
    return target === this.host || (target instanceof Node && this.host.contains(target));
  }

  pinInstance(instanceId: string): void {
    this.pinnedInstance = instanceId;
  }

  pinTarget(targetLang: string): void {
    this.pinnedTarget = targetLang;
  }

  showTrigger(snapshot: SelectionSnapshot): void {
    if (!this.config?.iconEnabled) return;
    const trigger = this.config.behavior.selectionTrigger;
    if (trigger === 'instant') {
      void this.openInClient(snapshot.text);
      return;
    }
    this.snapshot = snapshot;
    const root = this.ensureRoot();
    const dot = trigger === 'dot';
    if (this.triggerEl && this.triggerEl.getAttribute('data-mark') !== (dot ? 'dot' : 'icon')) {
      this.triggerEl.remove();
      this.triggerEl = null;
    }
    if (!this.triggerEl) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-mark', dot ? 'dot' : 'icon');
      btn.className = dot ? DOT : TRIGGER;
      btn.setAttribute('aria-label', '使用 LexHalo 翻译所选原文');
      btn.setAttribute('data-lexhalo-trigger', 'true');
      btn.innerHTML = dot ? '' : brandMark('size-full');
      btn.addEventListener('mousedown', (e) => {
        // 保留网页当前选区，不清空原文高亮。
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (this.snapshot) void this.openInClient(this.snapshot.text);
      });
      btn.addEventListener('mouseenter', () => {
        if (this.config?.behavior.selectionOpen !== 'hover' || !this.snapshot) return;
        void this.openInClient(this.snapshot.text);
      });
      btn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          if (this.snapshot) void this.openInClient(this.snapshot.text);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          this.dismissAll();
        }
      });
      root.appendChild(btn);
      this.triggerEl = btn;
    }
    const vw = window.innerWidth || 800;
    const vh = window.innerHeight || 600;
    const icon = dot ? 8 : 24;
    const pointer = this.config?.behavior.selectionIconAt === 'line' ? undefined : snapshot.pointer;
    const placed = pointer
      ? placeSelectionIconNearPointer(pointer, { width: vw, height: vh }, icon)
      : placeSelectionIcon(
          snapshot.rect,
          { width: vw, height: vh },
          icon,
          snapshot.atStart === true,
        );
    this.triggerEl.style.width = `${icon}px`;
    this.triggerEl.style.height = `${icon}px`;
    this.triggerEl.style.left = `${placed.left}px`;
    this.triggerEl.style.top = `${placed.top}px`;
  }

  hideTrigger(): void {
    if (this.triggerEl) {
      this.triggerEl.remove();
      this.triggerEl = null;
    }
  }

  keepInViewport(): void {
    for (const element of [this.triggerEl, this.cardEl]) {
      if (!element) continue;
      const rect = element.getBoundingClientRect();
      element.style.left = `${clamp(rect.left, 8, window.innerWidth - rect.width - 8)}px`;
      element.style.top = `${clamp(rect.top, 8, window.innerHeight - rect.height - 8)}px`;
    }
  }

  async openFromContextMenu(text: string): Promise<void> {
    this.applyResult = null;
    await this.openInClient(text);
  }

  private async openInClient(text: string): Promise<void> {
    const clean = text.trim();
    if (!clean) return;
    this.hideTrigger();
    const res = await this.send({ type: 'client/show-selection', text: clean });
    if (!res.ok) this.showClientNotice(res.message);
  }

  private showClientNotice(message: string): void {
    const root = this.ensureRoot();
    root.querySelector('[data-lexhalo-client-notice]')?.remove();
    const note = document.createElement('div');
    note.className =
      'fixed bottom-4 left-1/2 z-[2147483646] -translate-x-1/2 rounded-lg bg-[#0f172a] px-3 py-2 text-xs text-white';
    note.setAttribute('data-lexhalo-client-notice', 'true');
    note.textContent = message;
    root.append(note);
    window.setTimeout(() => note.remove(), 2600);
  }

  async openDraft(
    text: string,
    apply: (translation: string) => void,
    rect: SelectionSnapshot['rect'],
  ): Promise<void> {
    this.applyResult = apply;
    await this.openText(text, rect);
  }

  private async openText(text: string, rect: SelectionSnapshot['rect'] | null): Promise<void> {
    const clean = text.trim();
    if (!clean) return;
    const snap: SelectionSnapshot = {
      token: Date.now(),
      text: clean,
      rect: rect ??
        this.currentSelectionRect() ?? {
          left: Math.max(16, Math.round(((window.innerWidth || 800) - 340) / 2)),
          top: 48,
          right: 200,
          bottom: 72,
          width: 120,
          height: 24,
        },
    };
    this.snapshot = snap;
    await this.openCardForSelection(snap);
  }

  private currentSelectionRect(): SelectionSnapshot['rect'] | null {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return null;
    const r = sel.getRangeAt(0).getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return null;
    return {
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
    };
  }

  private createPicker(
    label: string,
    items: { id: string; label: string }[],
    value: string,
    onChange: (id: string) => void,
  ): HTMLDivElement {
    const wrap = document.createElement('div');
    wrap.className = PICKER;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = PICKER_TRIGGER;
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-haspopup', 'listbox');
    button.setAttribute('aria-expanded', 'false');
    const valueEl = document.createElement('span');
    valueEl.className = PICKER_VALUE;
    valueEl.textContent = items.find((item) => item.id === value)?.label ?? '请选择';
    const caret = document.createElement('span');
    caret.className = PICKER_CARET;
    caret.innerHTML =
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
    button.append(valueEl, caret);

    let menu: HTMLUListElement | null = null;
    let onPointer: ((event: Event) => void) | null = null;
    const close = () => {
      menu?.remove();
      menu = null;
      if (onPointer) {
        document.removeEventListener('mousedown', onPointer, true);
        onPointer = null;
      }
      button.setAttribute('aria-expanded', 'false');
      if (this.closeOpenPicker === close) this.closeOpenPicker = null;
    };
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (menu) {
        close();
        return;
      }
      this.closeOpenPicker?.();
      const list = document.createElement('ul');
      list.className = PICKER_MENU;
      list.setAttribute('role', 'listbox');
      list.setAttribute('aria-label', label);
      const rect = button.getBoundingClientRect();
      list.style.top = `${rect.bottom + 4}px`;
      list.style.left = `${rect.left}px`;
      list.style.width = `${Math.max(rect.width, 168)}px`;
      for (const item of items) {
        const option = document.createElement('button');
        option.type = 'button';
        option.className = PICKER_OPTION;
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', item.id === value ? 'true' : 'false');
        option.textContent = item.label;
        option.addEventListener('click', (click) => {
          click.preventDefault();
          click.stopPropagation();
          value = item.id;
          valueEl.textContent = item.label;
          onChange(item.id);
          close();
        });
        const row = document.createElement('li');
        row.append(option);
        list.append(row);
      }
      this.root?.append(list);
      menu = list;
      button.setAttribute('aria-expanded', 'true');
      this.closeOpenPicker = close;
      onPointer = (pointer) => {
        const path = pointer.composedPath();
        if (path.includes(button) || path.includes(list)) return;
        close();
      };
      document.addEventListener('mousedown', onPointer, true);
    });
    wrap.append(button);
    return wrap;
  }

  async openCardForSelection(snapshot: SelectionSnapshot): Promise<void> {
    this.hideTrigger();
    await this.cancelInFlight();
    this.snapshot = snapshot;
    this.renderCardShell(snapshot);
    await this.startSelectionTranslation(snapshot);
  }

  private renderCardShell(snapshot: SelectionSnapshot): void {
    const root = this.ensureRoot();
    if (this.cardEl) this.cardEl.remove();
    const card = document.createElement('div');
    card.className = CARD;
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'LexHalo 划词翻译结果');
    card.setAttribute('data-lexhalo-card', 'true');

    const vw = window.innerWidth || 800;
    const vh = window.innerHeight || 600;
    const cardWidth = Math.min(320, vw - 16);
    const left = clamp(snapshot.rect.left, 8, Math.max(8, vw - cardWidth - 8));
    const preferBelow = snapshot.rect.bottom + 8;
    const top =
      preferBelow + 240 <= vh
        ? clamp(preferBelow, 8, vh - 120)
        : clamp(snapshot.rect.top - 220, 8, vh - 120);
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;

    const providers = this.config?.summary.providers ?? [];
    const providerItems =
      providers.length === 0
        ? [{ id: '', label: '默认服务' }]
        : providers.map((item) => ({ id: item.id, label: item.name }));
    const providerValue =
      providerItems.find(
        (item) =>
          item.id ===
          (this.pinnedInstance || this.instanceId || this.config?.summary.defaults.instanceId),
      )?.id ??
      providerItems[0]?.id ??
      '';
    const providerSelect = this.createPicker('翻译服务', providerItems, providerValue, (next) => {
      this.instanceId = next;
      if (this.pinnedInstance) this.pinnedInstance = next;
      if (this.snapshot) void this.restartSelectionTranslation();
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = `${ICON_BTN} ml-auto`;
    closeBtn.setAttribute('aria-label', '关闭翻译卡片');
    closeBtn.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    closeBtn.addEventListener('click', () => this.dismissAll());

    const header = document.createElement('div');
    header.className = HEADER;
    header.append(providerSelect, closeBtn);

    const sourceBox = document.createElement('div');
    sourceBox.className = SOURCE_TEXT;
    sourceBox.setAttribute('data-lexhalo-source', 'true');
    sourceBox.textContent = snapshot.text;

    const result = document.createElement('div');
    result.className =
      'relative mx-3 mt-2 mb-3 rounded-xl border border-[#e3e6ed] bg-white p-3 dark:border-slate-800 dark:bg-slate-900/60';
    const body = document.createElement('div');
    body.className = BODY;
    body.setAttribute('data-lexhalo-card-body', 'true');
    const tools = document.createElement('div');
    tools.className = FOOTER;
    tools.setAttribute('data-lexhalo-card-tools', 'true');
    result.append(body, tools);

    card.append(header, sourceBox, result);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.dismissAll();
      }
    });
    root.appendChild(card);
    this.cardEl = card;
  }

  private async restartSelectionTranslation(): Promise<void> {
    if (!this.snapshot) return;
    await this.cancelInFlight();
    await this.startSelectionTranslation(this.snapshot);
  }

  private async startSelectionTranslation(snapshot: SelectionSnapshot): Promise<void> {
    const runId = ++this.activeRunId;
    this.renderState(
      'running',
      `正在翻译为 ${languageLabel(this.pinnedTarget || this.targetLang)}…`,
    );
    const instance = this.pinnedInstance || this.instanceId;
    const overrides: TaskOverrides = {
      targetLang: this.pinnedTarget || this.targetLang,
      ...(instance ? { instanceId: instance } : {}),
    };
    const payload: CreateRequestPayload = {
      kind: 'selection',
      requestId: randomId('req'),
      pageSessionId: this.pageSessionId,
      overrides,
      segments: [{ id: 'sel-0', text: snapshot.text, textVersion: 1 }],
    };
    const created = await this.send<{ taskId: string; requestId: string; pageSessionId: string }>({
      type: 'task/create',
      payload,
    });
    if (runId !== this.activeRunId || !this.cardEl) return;
    if (!created.ok) {
      this.renderState('error', created.message);
      return;
    }
    this.activeTaskId = created.taskId;
    this.pollSelectionTask(runId, created.taskId);
  }

  private pollSelectionTask(runId: number, taskId: string, cursor?: string): void {
    const step = async () => {
      if (runId !== this.activeRunId || this.activeTaskId !== taskId || !this.cardEl) return;
      const res = await this.send<TaskPollResult>({
        type: 'task/poll',
        taskId,
        afterCursor: cursor,
      });
      if (runId !== this.activeRunId || this.activeTaskId !== taskId || !this.cardEl) return;
      if (!res.ok) {
        this.activeTaskId = null;
        this.renderState('error', res.message);
        return;
      }
      const { snapshot } = res;
      const seg = snapshot.segments.find((item) => item.id === 'sel-0');
      if (seg?.status === 'done' && typeof seg.text === 'string') {
        this.activeTaskId = null;
        this.renderState('done', seg.text);
        return;
      }
      if (seg?.status === 'error' || snapshot.state === 'error') {
        this.activeTaskId = null;
        this.renderState('error', seg?.error || '翻译失败，请重试');
        return;
      }
      if (snapshot.state === 'cancelled' || seg?.status === 'cancelled') {
        this.activeTaskId = null;
        this.renderState('error', '已取消本次翻译');
        return;
      }
      if (snapshot.state === 'done') {
        this.activeTaskId = null;
        this.renderState('done', seg?.text ?? '');
        return;
      }
      this.pollTimer = window.setTimeout(() => void step(), 220);
    };
    void step();
  }

  private renderState(state: 'running' | 'done' | 'error', content: string): void {
    if (!this.cardEl) return;
    const body = this.cardEl.querySelector('[data-lexhalo-card-body]') as HTMLDivElement | null;
    const footer = this.cardEl.querySelector('[data-lexhalo-card-tools]') as HTMLDivElement | null;
    if (!body || !footer) return;
    body.innerHTML = '';
    footer.innerHTML = '';

    if (state === 'running') {
      const span = document.createElement('div');
      span.className = 'inline-flex items-center gap-2 text-sm font-normal text-slate-500';
      span.innerHTML =
        '<span class="inline-block size-3.5 animate-spin rounded-full border-2 border-[#e2e8f0] border-t-[#1d5bd6]"></span>';
      const label = document.createElement('span');
      label.textContent = '正在翻译…';
      span.append(label);
      body.appendChild(span);

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = BTN_TEXT;
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', () => {
        void this.cancelInFlight().then(() => this.renderState('error', '已取消本次翻译'));
      });
      footer.append(cancelBtn);
      this.keepInViewport();
      return;
    }

    if (state === 'error') {
      const err = document.createElement('div');
      err.className = ERROR;
      err.textContent = content;
      body.appendChild(err);

      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = BTN_PRIMARY;
      retryBtn.textContent = '重试';
      retryBtn.addEventListener('click', () => {
        if (this.snapshot) void this.restartSelectionTranslation();
      });
      footer.append(retryBtn);
      this.keepInViewport();
      return;
    }

    body.textContent = content;

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = BTN;
    const copyIcon =
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
    copyBtn.innerHTML = copyIcon;
    copyBtn.setAttribute('aria-label', '复制译文');
    copyBtn.addEventListener('click', () => {
      void navigator.clipboard?.writeText(content).then(
        () => {
          copyBtn.setAttribute('aria-label', '已复制');
          window.setTimeout(() => copyBtn.setAttribute('aria-label', '复制译文'), 1200);
        },
        () => {
          copyBtn.setAttribute('aria-label', '复制失败');
        },
      );
    });
    if (this.applyResult) {
      const writeBtn = document.createElement('button');
      writeBtn.type = 'button';
      writeBtn.className = BTN_PRIMARY;
      writeBtn.textContent = '写入';
      copyBtn.className = BTN;
      writeBtn.addEventListener('click', () => {
        this.applyResult?.(content);
        writeBtn.textContent = '已写入';
      });
      footer.append(writeBtn, copyBtn);
    } else {
      footer.append(copyBtn);
    }
    this.keepInViewport();
  }

  async cancelInFlight(): Promise<void> {
    this.activeRunId += 1;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    const taskId = this.activeTaskId;
    this.activeTaskId = null;
    if (taskId) {
      await this.send({ type: 'task/cancel', taskId }).catch(() => undefined);
    }
  }

  dismissAll(): void {
    this.closeOpenPicker?.();
    this.hideTrigger();
    if (this.cardEl) {
      this.cardEl.remove();
      this.cardEl = null;
    }
    this.snapshot = null;
    this.applyResult = null;
    void this.cancelInFlight();
  }

  renderPageProgress(progress: PageProgress, actions: PageBarActions): void {
    const empty = progress.total === 0 && progress.translated === 0 && progress.failed === 0;
    if (
      empty ||
      (progress.state === 'idle' && progress.translated === 0 && progress.failed === 0) ||
      (progress.state === 'stopped' && progress.translated === 0 && progress.failed === 0)
    ) {
      if (this.progressEl) {
        this.progressEl.remove();
        this.progressEl = null;
      }
      return;
    }
    const root = this.ensureRoot();
    if (!this.progressEl) {
      const bar = document.createElement('div');
      bar.className = PROGRESS;
      bar.setAttribute('data-lexhalo-progress', 'true');
      this.enableDrag(bar);
      root.appendChild(bar);
      this.progressEl = bar;
    }
    const bar = this.progressEl;
    bar.style.right = `${this.progressOffset.right}px`;
    bar.style.bottom = `${this.progressOffset.bottom}px`;
    bar.innerHTML = '';

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = PILL;
    toggleBtn.textContent = this.progressCollapsed
      ? `译 ${progress.translated}/${progress.total}${progress.failed > 0 ? ` · 失败 ${progress.failed}` : ''}`
      : '收起';
    toggleBtn.addEventListener('click', () => {
      this.progressCollapsed = !this.progressCollapsed;
      this.renderPageProgress(progress, actions);
    });
    bar.appendChild(toggleBtn);

    if (this.progressCollapsed) return;

    const label = document.createElement('span');
    const pending = Math.max(0, progress.total - progress.translated - progress.failed);
    const stateLabel =
      progress.state === 'running'
        ? '翻译中'
        : progress.state === 'stopped'
          ? '已停止'
          : progress.state === 'interrupted'
            ? '已中断'
            : '已完成';
    label.textContent = `${stateLabel} 已译 ${progress.translated} · 失败 ${progress.failed} · 待处理 ${pending}${
      progress.truncated ? '（已达页限额）' : ''
    }`;
    bar.appendChild(label);

    const modeBtn = document.createElement('button');
    modeBtn.type = 'button';
    modeBtn.className = PILL;
    modeBtn.textContent = progress.displayMode === 'bilingual' ? '双语' : '仅译文';
    modeBtn.addEventListener('click', actions.onToggleMode);
    bar.appendChild(modeBtn);

    if (progress.state === 'running') {
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = PILL;
      stopBtn.textContent = '停止';
      stopBtn.addEventListener('click', actions.onStop);
      bar.appendChild(stopBtn);
    }

    if (progress.failed > 0 && progress.state !== 'running') {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = PILL;
      retryBtn.textContent = '仅重试失败段';
      retryBtn.addEventListener('click', actions.onRetryFailed);
      bar.appendChild(retryBtn);
    }

    const restoreBtn = document.createElement('button');
    restoreBtn.type = 'button';
    restoreBtn.className = PILL;
    restoreBtn.textContent = '恢复原文';
    restoreBtn.addEventListener('click', actions.onRestore);
    bar.appendChild(restoreBtn);

    const readingBtn = document.createElement('button');
    readingBtn.type = 'button';
    readingBtn.className = PILL;
    readingBtn.textContent = '阅读设置';
    readingBtn.addEventListener('click', () => {
      void this.send({ type: 'content/open-reading' });
    });
    bar.appendChild(readingBtn);

    if (progress.state !== 'running') {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = PILL;
      closeBtn.setAttribute('aria-label', '关闭进度条');
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', () => {
        if (this.progressEl) {
          this.progressEl.remove();
          this.progressEl = null;
        }
      });
      bar.appendChild(closeBtn);
    }
  }

  private enableDrag(bar: HTMLDivElement): void {
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origRight = 16;
    let origBottom = 16;
    bar.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement)?.tagName === 'BUTTON') return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      origRight = this.progressOffset.right;
      origBottom = this.progressOffset.bottom;
    });
    window.addEventListener(
      'mousemove',
      (e) => {
        if (!dragging) return;
        const vw = window.innerWidth || 800;
        const vh = window.innerHeight || 600;
        this.progressOffset.right = clamp(
          origRight - (e.clientX - startX),
          8,
          Math.max(8, vw - 220),
        );
        this.progressOffset.bottom = clamp(
          origBottom - (e.clientY - startY),
          8,
          Math.max(8, vh - 48),
        );
        bar.style.right = `${this.progressOffset.right}px`;
        bar.style.bottom = `${this.progressOffset.bottom}px`;
      },
      { passive: true },
    );
    window.addEventListener('mouseup', () => {
      dragging = false;
    });
  }
}
