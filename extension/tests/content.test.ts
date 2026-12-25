import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import manifestJson from '../manifest.json';
import {
  SelectionOverlay,
  isEditableTarget,
  pickSelectionRect,
  placeSelectionIcon,
  placeSelectionIconNearPointer,
} from '../src/content/card';
import { isBlockedFrameUrl, isTinyHiddenSubframe } from '../src/content/frame-guard';
import { blockText, modifierHeld, paragraphOf } from '../src/content/hover';
import { isTripleSpace, slashSource } from '../src/content/input-box';
import { detectLanguage } from '../src/content/lang-detect';
import { FullPageController, buildPageContext } from '../src/content/page';
import { applyPageLimits, pickRoot, scanDocument } from '../src/content/segmenter';
import {
  DEFAULT_BEHAVIOR,
  DEFAULT_PREFS,
  DEFAULT_READING,
  type ContentConfig,
  type PageProgress,
  type Reply,
} from '../src/shared/messages';

function makeConfig(iconEnabled = true): ContentConfig {
  return {
    iconEnabled,
    theme: 'light',
    displayMode: 'bilingual',
    pageScope: 'page',
    reading: DEFAULT_READING,
    behavior: DEFAULT_BEHAVIOR,
    summary: {
      connection: {
        phase: 'connected',
        message: '已连接',
        canTranslate: true,
        canWriteSettings: true,
      },
      providers: [
        { id: 'openai-1', name: 'OpenAI', isDefault: true },
        { id: 'deepl-1', name: 'DeepL', isDefault: false },
      ],
      experts: [],
      glossaries: [],
      defaults: {
        targetLang: 'zh-CN',
        sourceLang: 'auto',
        instanceId: 'openai-1',
        expertId: '',
        glossaryIds: [],
      },
      prefs: { ...DEFAULT_PREFS, selectionIcon: iconEnabled, theme: 'light' },
    },
  };
}

describe('content selection icon, card isolation, and full-page DOM translation', () => {
  beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    [...document.documentElement.children].forEach((node) => {
      if (node !== document.head && node !== document.body) node.remove();
    });
  });

  it('excludes input, textarea, and contenteditable targets from selection trigger', () => {
    document.body.innerHTML = `
      <input id="inp" type="text" value="secret" />
      <textarea id="ta">draft</textarea>
      <div id="ce" contenteditable="true"><span id="ce-child">editable text</span></div>
      <p id="normal">Readable paragraph text</p>
    `;
    expect(isEditableTarget(document.getElementById('inp'))).toBe(true);
    expect(isEditableTarget(document.getElementById('ta'))).toBe(true);
    expect(isEditableTarget(document.getElementById('ce-child'))).toBe(true);
    expect(isEditableTarget(document.getElementById('normal')?.firstChild ?? null)).toBe(false);
  });

  it('places the selection icon beside the line where the selection ends', () => {
    const lines = [
      { left: 10, top: 10, right: 360, bottom: 30, width: 350, height: 20 },
      { left: 48, top: 72, right: 220, bottom: 92, width: 172, height: 20 },
    ];
    const edge = pickSelectionRect(lines, false);
    expect(edge?.right).toBe(220);
    const placed = placeSelectionIcon(edge!, { width: 1200, height: 800 }, 24, false);
    expect(placed.left).toBe(226);
    expect(placed.top).toBe(70);
    expect(placed.left).toBeGreaterThanOrEqual(edge!.right);
    expect(placed.left + 24).toBeLessThanOrEqual(1200);

    const reversed = placeSelectionIcon(
      { left: 80, top: 10, right: 200, bottom: 30, height: 20 },
      { width: 1200, height: 800 },
      24,
      true,
    );
    expect(reversed.left).toBe(50);
    expect(reversed.top).toBe(8);
  });

  it('places the selection icon just below and to the right of the pointer', () => {
    expect(
      placeSelectionIconNearPointer({ x: 100, y: 40 }, { width: 1200, height: 800 }, 24),
    ).toEqual({
      left: 108,
      top: 48,
    });
    expect(
      placeSelectionIconNearPointer({ x: 1190, y: 790 }, { width: 1200, height: 800 }, 24),
    ).toEqual({
      left: 1168,
      top: 768,
    });
  });

  it('does not request translation on icon appear/hover; translates only on click and cancels on close', async () => {
    const messages: unknown[] = [];
    const send = vi.fn(async (msg: unknown): Promise<Reply<Record<string, unknown>>> => {
      messages.push(msg);
      const m = msg as { type: string };
      if (m.type === 'task/create') {
        return {
          ok: true,
          taskId: 'task_sel_1',
          requestId: 'req_1',
          pageSessionId: 'ps_1',
        };
      }
      if (m.type === 'task/poll') {
        return {
          ok: true,
          snapshot: {
            taskId: 'task_sel_1',
            pageSessionId: 'ps_1',
            documentId: 'doc_1',
            requestId: 'req_1',
            state: 'done',
            segments: [{ id: 'sel-0', textVersion: 1, status: 'done', text: '划词译文结果' }],
            nextCursor: 'c1',
          },
        };
      }
      return { ok: true };
    });

    const overlay = new SelectionOverlay(send as never);
    overlay.setConfig(makeConfig(true));
    overlay.showTrigger({
      token: 1,
      text: 'Selected source sentence',
      rect: { left: 40, top: 40, right: 120, bottom: 60, width: 80, height: 20 },
    });

    // Showing trigger must NOT call task/create
    expect(messages).toHaveLength(0);

    const host = document.getElementById('lexhalo-ext-shadow-host');
    const trigger = host?.shadowRoot?.querySelector(
      '[data-lexhalo-trigger]',
    ) as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    expect(trigger?.style.width).toBe('24px');
    expect(trigger?.style.height).toBe('24px');
    expect(host?.shadowRoot?.querySelector('style')?.textContent ?? '').not.toMatch(/\drem\b/);

    trigger?.click();
    await vi.waitFor(() => {
      expect(messages.some((m) => (m as { type: string }).type === 'client/show-selection')).toBe(
        true,
      );
    });
    expect(messages.some((m) => (m as { type: string }).type === 'task/create')).toBe(false);
    expect(host?.shadowRoot?.querySelector('[data-lexhalo-card-body]')).toBeNull();
    const sent = messages.find((m) => (m as { type: string }).type === 'client/show-selection') as {
      text: string;
    };
    expect(sent.text).toBe('Selected source sentence');
  });

  it('translates full page preserving links/events, supports stop/restore and explicit segment retry', async () => {
    document.body.innerHTML = `
      <main>
        <p id="p1">First paragraph with <a id="link1" href="https://example.com">an inline link</a>.</p>
        <p id="p2">Second paragraph to test partial failure and explicit retry.</p>
        <pre id="code1">const skipped = true;</pre>
        <div translate="no" id="notrans">Do not translate this block</div>
      </main>
    `;
    const linkEl = document.getElementById('link1')!;
    let linkClicked = 0;
    linkEl.addEventListener('click', (e) => {
      e.preventDefault();
      linkClicked += 1;
    });

    const scanned = scanDocument(document, 'main');
    expect(scanned.candidates.map((c) => c.el.id)).toEqual(['p1', 'p2']);

    let attemptForP2 = 0;
    const progressUpdates: PageProgress[] = [];

    const send = vi.fn(async (msg: unknown): Promise<Reply<Record<string, unknown>>> => {
      const m = msg as {
        type: string;
        payload?: {
          requestId: string;
          pageSessionId: string;
          segments: { id: string; textVersion: number }[];
        };
        taskId?: string;
      };
      if (m.type === 'task/create' && m.payload) {
        return {
          ok: true,
          taskId: `task_for_${m.payload.segments.map((s) => s.id).join('_')}`,
          requestId: m.payload.requestId,
          pageSessionId: m.payload.pageSessionId,
        };
      }
      if (m.type === 'task/poll') {
        if (m.taskId?.includes('seg-2') && attemptForP2 === 0) {
          attemptForP2 += 1;
          return {
            ok: true,
            snapshot: {
              taskId: m.taskId,
              pageSessionId: 'ps',
              documentId: 'doc',
              requestId: 'req',
              state: 'done',
              segments: [
                { id: 'seg-1', textVersion: 1, status: 'done', text: '第一段带内联链接的译文。' },
                { id: 'seg-2', textVersion: 1, status: 'error', error: '速率限制 429' },
              ],
              nextCursor: 'c1',
            },
          };
        }
        return {
          ok: true,
          snapshot: {
            taskId: m.taskId ?? 'task',
            pageSessionId: 'ps',
            documentId: 'doc',
            requestId: 'req',
            state: 'done',
            segments: [
              { id: 'seg-1', textVersion: 1, status: 'done', text: '第一段带内联链接的译文。' },
              { id: 'seg-2', textVersion: 1, status: 'done', text: '第二段重试成功译文。' },
            ],
            nextCursor: 'c2',
          },
        };
      }
      return { ok: true };
    });

    const controller = new FullPageController(send as never, (p) => progressUpdates.push(p));
    await controller.start('main', 'bilingual', { targetLang: 'zh-CN' });

    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-lexhalo-node="translation"][data-lexhalo-for="seg-1"]')
          ?.textContent,
      ).toBe('第一段带内联链接的译文。');
      expect(document.querySelector('[data-lexhalo-node="seg-error"]')?.textContent).toContain(
        '速率限制 429',
      );
    });

    // Original link node and its event listener remain intact!
    expect(document.getElementById('link1')).toBe(linkEl);
    linkEl.click();
    expect(linkClicked).toBe(1);

    // Explicit retry on failed segment #2 succeeds
    const retryBtn = document.querySelector(
      '[data-lexhalo-node="seg-retry"]',
    ) as HTMLButtonElement | null;
    expect(retryBtn).not.toBeNull();
    retryBtn?.click();

    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-lexhalo-node="translation"][data-lexhalo-for="seg-2"]')
          ?.textContent,
      ).toBe('第二段重试成功译文。');
    });

    // Website dynamic text update on p1 is preserved after restore()
    const p1 = document.getElementById('p1')!;
    const dynamicSpan = document.createElement('span');
    dynamicSpan.id = 'dyn-update';
    dynamicSpan.textContent = ' [live update]';
    p1.insertBefore(dynamicSpan, p1.querySelector('[data-lexhalo-node]'));

    await controller.restore();
    expect(document.querySelectorAll('[data-lexhalo-node="translation"]')).toHaveLength(0);
    expect(document.getElementById('dyn-update')?.textContent).toBe(' [live update]');
    expect(document.getElementById('link1')).toBe(linkEl);
  });

  it('leaves navigation, labels, and identifiers untranslated', () => {
    document.body.innerHTML = `
      <nav><a id="nav">Home</a></nav>
      <header><span id="logo">LexHalo</span></header>
      <div id="chip">ColorPicker</div>
      <button id="save">Save</button>
      <p id="keep">The harbor stays quiet until the boats return.</p>
    `;
    expect(scanDocument(document, 'page').candidates.map((c) => c.el.id)).toEqual(['keep']);
  });

  it('puts a flex-row translation on the next line inside the text', async () => {
    document.body.innerHTML = `<main><div id="row" style="display:flex;flex-wrap:nowrap"><span id="label">The shop opens at dawn near the harbor.</span></div></main>`;
    const send = vi.fn(async (msg: unknown): Promise<Reply<Record<string, unknown>>> => {
      const m = msg as {
        type: string;
        payload?: { requestId: string; pageSessionId: string };
        taskId?: string;
      };
      if (m.type === 'task/create' && m.payload) {
        return {
          ok: true,
          taskId: 'task_row',
          requestId: m.payload.requestId,
          pageSessionId: m.payload.pageSessionId,
        };
      }
      if (m.type === 'task/poll') {
        return {
          ok: true,
          snapshot: {
            taskId: 'task_row',
            pageSessionId: 'ps',
            documentId: 'doc',
            requestId: 'req',
            state: 'done',
            segments: [{ id: 'seg-1', textVersion: 1, status: 'done', text: '商店' }],
            nextCursor: 'c1',
          },
        };
      }
      return { ok: true };
    });
    const controller = new FullPageController(send as never, () => undefined);
    await controller.start('main', 'bilingual', { targetLang: 'zh-CN' });
    await vi.waitFor(() => {
      const label = document.getElementById('label');
      const row = document.getElementById('row');
      expect(row?.getAttribute('data-lexhalo-layout')).toBeNull();
      expect(row?.style.flexWrap).toBe('nowrap');
      expect(label?.querySelector('[data-lexhalo-node="break"]')).not.toBeNull();
      expect(label?.querySelector('[data-lexhalo-node="translation"]')?.textContent).toBe('商店');
    });
    await controller.restore();
    expect(
      document.getElementById('label')?.querySelector('[data-lexhalo-node="translation"]'),
    ).toBeNull();
  });

  it('enforces 1,000 segments and 200,000 characters page limits', () => {
    const fakeEl = document.createElement('p');
    const many = Array.from({ length: 1050 }, (_, i) => ({
      el: fakeEl,
      text: `Paragraph number ${i}`,
    }));
    const limited = applyPageLimits(many);
    expect(limited.accepted).toHaveLength(1000);
    expect(limited.truncated).toBe(true);
  });

  it('expands the float ball into page actions and drags without translating', () => {
    const messages: unknown[] = [];
    const send = vi.fn(async (msg: unknown) => {
      messages.push(msg);
      return { ok: true };
    });
    const actions = {
      onStart: vi.fn(),
      onStop: vi.fn(),
      onRestore: vi.fn(),
      onToggleMode: vi.fn(),
      onRetryFailed: vi.fn(),
    };
    const overlay = new SelectionOverlay(send as never);
    const config = makeConfig();
    overlay.setConfig(config);
    overlay.syncFloat(config, actions);
    const root = document.getElementById('lexhalo-ext-shadow-host')?.shadowRoot;
    const float = root?.querySelector('[data-lexhalo-float]') as HTMLElement;
    const ball = root?.querySelector('[data-lexhalo-float-ball]') as HTMLButtonElement;
    const menu = root?.querySelector('[data-lexhalo-float-menu]') as HTMLElement;
    expect(menu.getAttribute('data-open')).toBe('false');
    expect(float.style.width).toBe('28px');
    expect(float.style.height).toBe('28px');
    expect(float.style.gap).toBe('6px');
    expect(float.style.opacity).toBe('0.4');
    expect(float.style.right).toBe('8px');
    expect(ball.style.width).toBe('28px');
    expect(ball.style.height).toBe('28px');

    float.dispatchEvent(new MouseEvent('mouseenter'));
    expect(menu.getAttribute('data-open')).toBe('true');
    expect(float.style.width).toBe('max-content');
    expect(float.style.opacity).toBe('1');
    expect(float.style.right).toBe('8px');
    expect(float.style.transform).toBe('');
    const primary = root?.querySelector('[data-lexhalo-float-primary]') as HTMLButtonElement;
    expect(primary.style.height).toBe('24px');
    expect(primary.style.padding).toBe('0px 10px');
    expect(primary.style.fontSize).toBe('13px');
    expect(menu.textContent).toContain('翻译此页');
    expect(menu.textContent).toContain('双语');
    expect(menu.textContent).toContain('插件设置');
    ball.click();
    expect(actions.onStart).toHaveBeenCalledTimes(1);

    overlay.setFloatProgress({
      state: 'running',
      total: 40,
      translated: 12,
      failed: 1,
      truncated: false,
      chars: 80,
      displayMode: 'translation',
    });
    expect(ball.getAttribute('aria-label')).toBe('停止翻译');
    expect(root?.querySelector('[data-lexhalo-float-status]')?.textContent).toBe(
      '正在翻译 12/40 · 失败 1',
    );
    expect(root?.querySelector('[data-lexhalo-float-ring]')?.hasAttribute('hidden')).toBe(false);
    expect(root?.querySelector('[data-lexhalo-float-mode]')?.textContent).toBe('仅译文');
    const arc = root?.querySelector('[data-lexhalo-float-arc]') as SVGCircleElement;
    expect(Number(arc.style.strokeDashoffset)).toBeGreaterThan(0);
    ball.click();
    expect(actions.onStop).toHaveBeenCalledTimes(1);
    (root?.querySelector('[data-lexhalo-float-restore]') as HTMLButtonElement).click();
    expect(actions.onRestore).toHaveBeenCalledTimes(1);
    (root?.querySelector('[data-lexhalo-float-mode]') as HTMLButtonElement).click();
    expect(actions.onToggleMode).toHaveBeenCalledTimes(1);
    (root?.querySelector('[data-lexhalo-float-settings]') as HTMLButtonElement).click();
    expect(messages).toContainEqual({ type: 'content/open-float' });

    overlay.setFloatProgress({
      state: 'stopped',
      total: 40,
      translated: 12,
      failed: 1,
      truncated: false,
      chars: 80,
      displayMode: 'bilingual',
    });
    expect(ball.getAttribute('aria-label')).toBe('恢复原文');
    (root?.querySelector('[data-lexhalo-float-retry]') as HTMLButtonElement).click();
    expect(actions.onRetryFailed).toHaveBeenCalledTimes(1);

    ball.dispatchEvent(new PointerEvent('pointerdown', { clientY: 200, pointerId: 1, button: 0 }));
    ball.dispatchEvent(new PointerEvent('pointermove', { clientY: 260, pointerId: 1 }));
    ball.dispatchEvent(new PointerEvent('pointerup', { clientY: 260, pointerId: 1 }));
    expect(float.style.top).toBe('220px');
    expect(messages).toContainEqual({ type: 'content/float-move', top: 220 });
    ball.click();
    expect(actions.onRestore).toHaveBeenCalledTimes(1);

    // 通过 window 快速横向跨屏拖动不脱手，并在松手后自动贴合左侧边缘
    ball.dispatchEvent(
      new PointerEvent('pointerdown', { clientX: 990, clientY: 220, pointerId: 2, button: 0 }),
    );
    window.dispatchEvent(
      new PointerEvent('pointermove', { clientX: 120, clientY: 300, pointerId: 2 }),
    );
    expect(float.style.top).toBe('300px');
    expect(float.style.left).toBe('118px');
    window.dispatchEvent(
      new PointerEvent('pointerup', { clientX: 120, clientY: 300, pointerId: 2 }),
    );
    expect(float.style.left).toBe('8px');
    expect(messages).toContainEqual({ type: 'content/float-move', top: 300, side: 'left' });

    overlay.syncFloat(
      { ...config, behavior: { ...config.behavior, floatSide: 'left', floatMini: false } },
      actions,
    );
    expect(float.style.left).toBe('8px');
    expect(float.style.width).toBe('max-content');
    expect(float.style.flexDirection).toBe('row');
    expect(float.style.transform).toBe('');
  });

  it('resumes queued offscreen segments on scroll and IntersectionObserver after initial viewport finishes', async () => {
    document.body.innerHTML = `
      <main>
        <p id="p1">First visible paragraph in initial viewport.</p>
        <p id="p2">Second offscreen paragraph revealed after scroll.</p>
      </main>
    `;
    const p1 = document.getElementById('p1')!;
    const p2 = document.getElementById('p2')!;
    const setRect = (el: Element, top: number, bottom: number) => {
      el.getBoundingClientRect = () =>
        ({
          x: 0,
          y: top,
          left: 0,
          top,
          width: 600,
          height: bottom - top,
          right: 600,
          bottom,
          toJSON: () => ({}),
        }) as DOMRect;
    };
    setRect(p1, 40, 80);
    setRect(p2, 2400, 2440);

    const requested: string[][] = [];
    const send = vi.fn(async (msg: unknown): Promise<Reply<Record<string, unknown>>> => {
      const m = msg as {
        type: string;
        payload?: {
          requestId: string;
          pageSessionId: string;
          segments: { id: string; text: string; textVersion: number }[];
        };
        taskId?: string;
      };
      if (m.type === 'task/create' && m.payload) {
        requested.push(m.payload.segments.map((s) => s.id));
        return {
          ok: true,
          taskId: `task_${m.payload.segments.map((s) => s.id).join('_')}`,
          requestId: m.payload.requestId,
          pageSessionId: m.payload.pageSessionId,
        };
      }
      if (m.type === 'task/poll') {
        const segId = m.taskId?.replace('task_', '') || 'seg-1';
        return {
          ok: true,
          snapshot: {
            taskId: m.taskId ?? 'task',
            pageSessionId: 'ps',
            documentId: 'doc',
            requestId: 'req',
            state: 'done',
            segments: [{ id: segId, textVersion: 1, status: 'done', text: `译文:${segId}` }],
            nextCursor: 'c1',
          },
        };
      }
      return { ok: true };
    });

    const controller = new FullPageController(send as never, () => undefined);
    await controller.start('main', 'bilingual', { targetLang: 'zh-CN' });

    await vi.waitFor(() => {
      expect(controller.getProgress().state).toBe('done');
      expect(controller.getProgress().translated).toBe(1);
    });
    expect(requested).toEqual([['seg-1']]);

    setRect(p2, 120, 160);
    window.dispatchEvent(new Event('scroll'));

    await vi.waitFor(() => {
      expect(controller.getProgress().state).toBe('done');
      expect(controller.getProgress().translated).toBe(2);
    });
    expect(requested).toEqual([['seg-1'], ['seg-2']]);
    await controller.restore();
  });

  it('preloads offscreen segments when IntersectionObserver reports intersection', async () => {
    const originalIO = globalThis.IntersectionObserver;
    let ioCallback: IntersectionObserverCallback | null = null;
    const observed = new Set<Element>();
    const unobserved = new Set<Element>();
    class MockIO implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '240px 0px 480px 0px';
      readonly thresholds = [0];
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb;
      }
      observe(target: Element): void {
        observed.add(target);
      }
      unobserve(target: Element): void {
        unobserved.add(target);
      }
      disconnect(): void {
        observed.clear();
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;

    try {
      document.body.innerHTML = `
        <main>
          <p id="p1">First visible paragraph.</p>
          <p id="p2">Second offscreen paragraph observed by IO.</p>
        </main>
      `;
      const p1 = document.getElementById('p1')!;
      const p2 = document.getElementById('p2')!;
      p1.getBoundingClientRect = () => ({ top: 40, bottom: 80 }) as DOMRect;
      p2.getBoundingClientRect = () => ({ top: 2400, bottom: 2440 }) as DOMRect;

      const send = vi.fn(async (msg: unknown): Promise<Reply<Record<string, unknown>>> => {
        const m = msg as {
          type: string;
          payload?: {
            requestId: string;
            pageSessionId: string;
            segments: { id: string; textVersion: number }[];
          };
          taskId?: string;
        };
        if (m.type === 'task/create' && m.payload) {
          return {
            ok: true,
            taskId: `task_${m.payload.segments.map((s) => s.id).join('_')}`,
            requestId: m.payload.requestId,
            pageSessionId: m.payload.pageSessionId,
          };
        }
        if (m.type === 'task/poll') {
          const segId = m.taskId?.replace('task_', '') || 'seg-1';
          return {
            ok: true,
            snapshot: {
              taskId: m.taskId ?? 'task',
              pageSessionId: 'ps',
              documentId: 'doc',
              requestId: 'req',
              state: 'done',
              segments: [{ id: segId, textVersion: 1, status: 'done', text: `IO:${segId}` }],
              nextCursor: 'c1',
            },
          };
        }
        return { ok: true };
      });

      const controller = new FullPageController(send as never, () => undefined);
      await controller.start('main', 'bilingual', { targetLang: 'zh-CN' });

      await vi.waitFor(() => {
        expect(controller.getProgress().state).toBe('done');
        expect(controller.getProgress().translated).toBe(1);
      });
      expect(observed.has(p2)).toBe(true);

      ioCallback!(
        [{ target: p2, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );

      await vi.waitFor(() => {
        expect(controller.getProgress().state).toBe('done');
        expect(controller.getProgress().translated).toBe(2);
      });
      expect(unobserved.has(p2)).toBe(true);
      await controller.restore();
    } finally {
      globalThis.IntersectionObserver = originalIO;
    }
  });

  it('continues translating dynamic DOM nodes after done even when earlier appended nodes are skipped, and stops after stop()', async () => {
    document.body.innerHTML = `
      <main id="feed">
        <p id="p1">Initial paragraph already in the feed.</p>
      </main>
    `;
    let createCalls = 0;
    const send = vi.fn(async (msg: unknown): Promise<Reply<Record<string, unknown>>> => {
      const m = msg as {
        type: string;
        payload?: {
          requestId: string;
          pageSessionId: string;
          segments: { id: string; textVersion: number }[];
        };
        taskId?: string;
      };
      if (m.type === 'task/create' && m.payload) {
        createCalls += 1;
        return {
          ok: true,
          taskId: `task_${m.payload.segments.map((s) => s.id).join('_')}`,
          requestId: m.payload.requestId,
          pageSessionId: m.payload.pageSessionId,
        };
      }
      if (m.type === 'task/poll') {
        const segId = m.taskId?.replace('task_', '') || 'seg-1';
        return {
          ok: true,
          snapshot: {
            taskId: m.taskId ?? 'task',
            pageSessionId: 'ps',
            documentId: 'doc',
            requestId: 'req',
            state: 'done',
            segments: [{ id: segId, textVersion: 1, status: 'done', text: `动态:${segId}` }],
            nextCursor: 'c1',
          },
        };
      }
      return { ok: true };
    });

    const controller = new FullPageController(send as never, () => undefined);
    await controller.start('main', 'bilingual', { targetLang: 'zh-CN' });

    await vi.waitFor(() => {
      expect(controller.getProgress().state).toBe('done');
      expect(controller.getProgress().translated).toBe(1);
    });

    const feed = document.getElementById('feed')!;
    const sameLang = document.createElement('p');
    sameLang.id = 'zh-skip';
    sameLang.textContent = '这是一段中文不需要翻译的段落内容。';
    const dynamicEn = document.createElement('p');
    dynamicEn.id = 'en-dyn';
    dynamicEn.textContent = 'Dynamically loaded English paragraph after scroll.';
    feed.append(sameLang, dynamicEn);

    await vi.waitFor(
      () => {
        expect(controller.getProgress().state).toBe('done');
        expect(controller.getProgress().translated).toBe(2);
      },
      { timeout: 1500 },
    );
    expect(dynamicEn.querySelector('[data-lexhalo-node="translation"]')?.textContent).toBe(
      '动态:seg-2',
    );

    const callsBeforeStop = createCalls;
    await controller.stop();

    const afterStop = document.createElement('p');
    afterStop.textContent = 'Appended paragraph after user stopped translation.';
    feed.append(afterStop);
    window.dispatchEvent(new Event('scroll'));
    await new Promise((resolve) => setTimeout(resolve, 420));
    expect(createCalls).toBe(callsBeforeStop);
    expect(document.querySelectorAll('[data-lexhalo-node="loading"]').length).toBe(0);
  });

  it('clears loading indicators on stop() and retries failed segments smoothly', async () => {
    document.body.innerHTML =
      '<main><p id="p1">First paragraph that initially fails during batch dispatch.</p></main>';
    let shouldFail = true;
    const controller = new FullPageController(
      (async (msg: unknown) => {
        const m = msg as {
          type: string;
          payload?: { requestId: string; pageSessionId: string; segments: { id: string }[] };
          taskId?: string;
        };
        if (m.type === 'task/create' && m.payload) {
          if (shouldFail) {
            return { ok: false, code: 'provider_error', message: '暂时失败' };
          }
          return {
            ok: true,
            taskId: 'task_retry_ok',
            requestId: m.payload.requestId,
            pageSessionId: m.payload.pageSessionId,
          };
        }
        if (m.type === 'task/poll') {
          return {
            ok: true,
            snapshot: {
              taskId: m.taskId ?? 'task_retry_ok',
              pageSessionId: 'ps',
              documentId: 'doc',
              requestId: 'req',
              state: 'done',
              segments: [{ id: 'seg-1', textVersion: 1, status: 'done', text: '重试成功' }],
              nextCursor: 'c1',
            },
          };
        }
        return { ok: true };
      }) as never,
      () => undefined,
    );

    await controller.start('main', 'bilingual', { targetLang: 'zh-CN' });
    await vi.waitFor(() => {
      expect(controller.getProgress().failed).toBe(1);
    });

    await controller.stop();
    expect(document.querySelectorAll('[data-lexhalo-node="loading"]').length).toBe(0);

    shouldFail = false;
    await controller.retryFailedSegments();
    await vi.waitFor(() => {
      expect(controller.getProgress().translated).toBe(1);
      expect(controller.getProgress().state).toBe('done');
    });
  });

  it('skips ad/payment/challenge frames, tiny hidden subframes, and registers content.js once', () => {
    expect(isBlockedFrameUrl('https://googleads.g.doubleclick.net/pagead/ads')).toBe(true);
    expect(isBlockedFrameUrl('https://js.stripe.com/v3/controller.html')).toBe(true);
    expect(isBlockedFrameUrl('https://challenges.cloudflare.com/turnstile')).toBe(true);
    expect(isBlockedFrameUrl('https://example.com/cdn-cgi/challenge-platform/h/b')).toBe(true);
    expect(isBlockedFrameUrl('https://example.com/article')).toBe(false);
    expect(isBlockedFrameUrl('https://www.youtube.com/watch?v=1')).toBe(false);
    expect(isBlockedFrameUrl('https://www.bilibili.com/video/BV1')).toBe(false);

    expect(isTinyHiddenSubframe(window)).toBe(false);
    const tinySubframe = {
      top: {},
      document: { readyState: 'complete' },
      frameElement: null,
      innerWidth: 1,
      innerHeight: 1,
    } as unknown as Window;
    expect(isTinyHiddenSubframe(tinySubframe)).toBe(true);

    const contentEntries = manifestJson.content_scripts.filter((entry) =>
      entry.js.includes('content.js'),
    );
    expect(contentEntries).toHaveLength(1);
    expect(contentEntries[0]?.run_at).toBe('document_end');
  });

  it('does not show a stale stopped progress bar on idle pages', async () => {
    const onProgress = vi.fn();
    const controller = new FullPageController(
      vi.fn(async () => ({ ok: true })) as never,
      onProgress,
    );
    const stopped = await controller.stop();
    expect(stopped.state).toBe('idle');
    expect(onProgress).not.toHaveBeenCalled();

    const overlay = new SelectionOverlay(vi.fn(async () => ({ ok: true })) as never);
    overlay.renderPageProgress(
      {
        state: 'stopped',
        total: 0,
        translated: 0,
        failed: 0,
        truncated: false,
        chars: 0,
        displayMode: 'bilingual',
      },
      {
        onStop: () => undefined,
        onRestore: () => undefined,
        onRetryFailed: () => undefined,
        onToggleMode: () => undefined,
      },
    );
    const host = document.querySelector('[data-lexhalo-node="overlay-root"]');
    expect(host?.shadowRoot?.querySelector('[data-lexhalo-progress]')).toBeFalsy();
  });
});

describe('offline language detection, root discovery, exclude selectors, and mask', () => {
  beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('distinguishes major Latin, CJK, and script languages accurately', () => {
    expect(detectLanguage('The quick brown fox jumps over the lazy dog.')).toBe('en');
    expect(detectLanguage('Ceci est un bon livre pour apprendre le français avec nous.')).toBe(
      'fr',
    );
    expect(detectLanguage('Das ist ein gutes Buch für die Entwicklung von Software.')).toBe('de');
    expect(detectLanguage('Este es un buen libro para aprender español con amigos.')).toBe('es');
    expect(detectLanguage('Não é apenas uma questão de tempo para fazer isso.')).toBe('pt');
    expect(detectLanguage('Questo è un ottimo libro per imparare la lingua italiana.')).toBe('it');
    expect(detectLanguage('Đây là một cuốn sách rất hay cho người mới bắt đầu.')).toBe('vi');
    expect(detectLanguage('これは日本語のテスト文章です。')).toBe('ja');
    expect(detectLanguage('이것은 한국어 테스트 문장입니다.')).toBe('ko');
    expect(detectLanguage('Это тестовое предложение на русском языке.')).toBe('ru');
    expect(detectLanguage('هذه جملة اختبار باللغة العربية.')).toBe('ar');
    expect(detectLanguage('这是一段简体中文测试文本，用来确认语言识别效果。')).toBe('zh-CN');
    expect(detectLanguage('這是一段繁體中文測試文本，用來確認語言識別效果。')).toBe('zh-TW');
  });

  it('discovers main content root without semantic tags and applies excludeSelectors safely', () => {
    document.body.innerHTML = `
      <div class="layout">
        <div class="sidebar" id="sidebar">
          <a href="/1">Docs Link One</a>
          <a href="/2">Docs Link Two</a>
          <a href="/3">Docs Link Three</a>
          <p>Short sidebar note.</p>
        </div>
        <div class="post-content" id="article-body">
          <h1 id="title-h1">Understanding Ownership</h1>
          <p id="keep-p">Ownership is Rust's most unique feature, enabling memory safety without garbage collection. It relies on clear compile-time rules.</p>
          <p id="skip-p" class="skip-me">Sponsored callout that should be excluded by selector.</p>
        </div>
      </div>
    `;

    const root = pickRoot(document, 'main');
    expect((root as Element).id).toBe('article-body');

    const scanned = scanDocument(document, 'main', ['.skip-me', '[invalid-selector']);
    expect(scanned.candidates.map((c) => c.el.id)).toEqual(['title-h1', 'keep-p']);
    expect(scanned.candidates.some((c) => c.el.id === 'keep-p')).toBe(true);
    expect(scanned.candidates.some((c) => c.el.id === 'skip-p')).toBe(false);
  });

  it('toggles mask emphasis locally and forwards AI context only when enabled', async () => {
    document.head.innerHTML =
      '<title>Rust Memory Guide</title><meta name="description" content="Borrow checker rules">';
    document.body.innerHTML =
      '<main><h1>Ownership</h1><p id="p1">Borrowing prevents data races.</p></main>';
    expect(buildPageContext(document)).toContain('Title: Rust Memory Guide');

    const contexts: (string | undefined)[] = [];
    const send = vi.fn(async (msg: unknown): Promise<Reply<Record<string, unknown>>> => {
      const m = msg as {
        type: string;
        payload?: { requestId: string; pageSessionId: string; context?: string };
        taskId?: string;
      };
      if (m.type === 'task/create' && m.payload) {
        contexts.push(m.payload.context);
        return {
          ok: true,
          taskId: 'task_ctx_1',
          requestId: m.payload.requestId,
          pageSessionId: m.payload.pageSessionId,
        };
      }
      if (m.type === 'task/poll') {
        return {
          ok: true,
          snapshot: {
            taskId: 'task_ctx_1',
            pageSessionId: 'ps',
            documentId: 'doc',
            requestId: 'req',
            state: 'done',
            segments: [
              { id: 'seg-1', textVersion: 1, status: 'done', text: '借用可防止数据竞争。' },
            ],
            nextCursor: 'c1',
          },
        };
      }
      return { ok: true };
    });

    const controller = new FullPageController(send as never, () => undefined);
    controller.applyRuntime({ ...DEFAULT_BEHAVIOR, aiContext: true }, 'zh-CN', []);
    await controller.start('main', 'bilingual', {});

    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-lexhalo-node="translation"]')?.getAttribute('data-emphasis'),
      ).toBe('sideline');
    });
    expect(contexts[0]).toContain('Title: Rust Memory Guide');

    const callsBeforeMask = send.mock.calls.length;
    controller.toggleMask();
    expect(
      document.querySelector('[data-lexhalo-node="translation"]')?.getAttribute('data-emphasis'),
    ).toBe('mask');
    controller.toggleMask();
    expect(
      document.querySelector('[data-lexhalo-node="translation"]')?.getAttribute('data-emphasis'),
    ).toBe('sideline');
    expect(send.mock.calls.length).toBe(callsBeforeMask);

    await controller.restore();
  });
});

describe('hover and input triggers', () => {
  it('requires the configured modifier and ignores a plain move', () => {
    const plain = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
    expect(modifierHeld(plain, 'alt')).toBe(false);
    expect(modifierHeld(plain, 'off')).toBe(false);
    expect(modifierHeld({ ...plain, altKey: true }, 'alt')).toBe(true);
    expect(modifierHeld(plain, 'direct')).toBe(true);
    expect(modifierHeld({ ...plain, metaKey: true }, 'ctrl')).toBe(true);
  });

  it('reads a paragraph and skips an existing translation node', () => {
    document.body.innerHTML =
      '<div><p id="p">The fog still held the shore.<span data-lexhalo-node="hover">译文</span></p></div>';
    const paragraph = document.getElementById('p');
    expect(paragraphOf(paragraph)?.id).toBe('p');
    expect(blockText(paragraph as HTMLElement)).toBe('The fog still held the shore.');
  });

  it('takes slash and triple-space text without treating a url as source', () => {
    expect(slashSource('/The fog still held the shore.')).toBe('The fog still held the shore.');
    expect(slashSource('/https://example.com')).toBeNull();
    expect(isTripleSpace('The fog still held the shore.  ')).toBe(true);
    expect(isTripleSpace('The fog still held the shore.')).toBe(false);
  });
});
