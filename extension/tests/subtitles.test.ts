import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isInterestingSubtitleUrl } from '../src/content/subtitle-rules';
import {
  filterDialogueCues,
  mergeFragmentCues,
  windowPendingTexts,
} from '../src/content/subtitle-utils';
import {
  SubtitleTranslator,
  parseSubtitleDocument,
  rewriteSubtitleDocument,
} from '../src/content/subtitles';
import {
  DEFAULT_BEHAVIOR,
  DEFAULT_PREFS,
  DEFAULT_READING,
  type ContentConfig,
  type Reply,
} from '../src/shared/messages';

const nativeFetch = window.fetch.bind(window);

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

beforeEach(() => {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  [...document.documentElement.children].forEach((node) => {
    if (node !== document.head && node !== document.body) node.remove();
  });
});

async function rewrittenFetch(id: string, translation: string): Promise<string> {
  const pending = window.fetch(`https://aisubtitle.hdslb.com/bfs/subtitle.json?id=${id}`);
  const request = await new Promise<{ id?: string }>((resolve) => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { source?: string; id?: string } | null;
      if (data?.source !== 'lexhalo-subtitle-rewrite-request' || data.id !== id) return;
      window.removeEventListener('message', onMessage);
      resolve(data);
    };
    window.addEventListener('message', onMessage);
  });
  const rewritten = JSON.stringify({ body: [{ from: 0, to: 2, content: translation }] });
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { source: 'lexhalo-subtitle-rewrite-result', id: request.id, text: rewritten },
      source: window,
    }),
  );
  const response = await pending;
  expect(await response.text()).toBe(rewritten);
  return rewritten;
}

describe('subtitle response rewrite', () => {
  afterAll(() => {
    window.fetch = nativeFetch;
  });

  it('returns the rewritten subtitle body while publishing the original', async () => {
    const seen: { source?: string; text?: string; id?: string }[] = [];
    window.addEventListener('message', (event) => {
      const data = event.data as { source?: string; text?: string; id?: string } | null;
      if (
        data?.source === 'lexhalo-subtitle-document' ||
        data?.source === 'lexhalo-subtitle-rewrite-request'
      )
        seen.push(data);
    });
    window.fetch = async () =>
      new Response(JSON.stringify({ body: [{ from: 0, to: 2, content: '你好' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    await import('../src/content/subtitle-hook');
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { source: 'lexhalo-subtitle-arm', on: true },
        source: window,
      }),
    );
    const first = await rewrittenFetch('1', '你好\nHello');
    const second = await rewrittenFetch('2', '下一句\nNext');
    expect(first).toContain('Hello');
    expect(second).toContain('Next');
    expect(
      seen.some(
        (item) =>
          item.source === 'lexhalo-subtitle-document' &&
          item.text?.includes('你好') &&
          !item.text?.includes('Hello'),
      ),
    ).toBe(true);
  });
});

describe('subtitle documents and video subtitle rules', () => {
  it('reads webvtt, a timed body, and timedtext events', () => {
    expect(
      parseSubtitleDocument(
        'WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nThe harbour was still dark.\n',
      ),
    ).toEqual([{ start: 1, end: 2.5, text: 'The harbour was still dark.' }]);
    const body = parseSubtitleDocument(
      JSON.stringify({
        body: [{ from: 0, to: 2, content: 'logo会发光的MacBook Pro终于又回来了' }],
      }),
    );
    expect(body?.[0]).toEqual({ start: 0, end: 2, text: 'logo会发光的MacBook Pro终于又回来了' });
    expect(
      parseSubtitleDocument(
        JSON.stringify({
          events: [
            { tStartMs: 500, dDurationMs: 1500, segs: [{ utf8: 'The harbour was still dark.' }] },
          ],
        }),
      ),
    ).toEqual([{ start: 0.5, end: 2, text: 'The harbour was still dark.' }]);
    expect(parseSubtitleDocument('<text start="1.5" dur="2">The boats were quiet.</text>')).toEqual(
      [{ start: 1.5, end: 3.5, text: 'The boats were quiet.' }],
    );
    expect(parseSubtitleDocument(JSON.stringify({ title: 'notes' }))).toBeNull();
    const raw = JSON.stringify({
      body: [{ from: 0, to: 2, content: 'logo会发光的MacBook Pro终于又回来了' }],
    });
    const dict = new Map([
      ['logo会发光的MacBook Pro终于又回来了', 'The glowing-logo MacBook Pro is back.'],
    ]);
    const rewritten = rewriteSubtitleDocument(raw, dict, 'bilingual', 'source-first');
    expect(JSON.parse(rewritten ?? '{}').body[0].content).toBe(
      'logo会发光的MacBook Pro终于又回来了\nThe glowing-logo MacBook Pro is back.',
    );
    expect(rewriteSubtitleDocument(raw, new Map(), 'bilingual', 'source-first')).toBe(raw);
  });

  it('filters sound annotations, merges ASR fragments, and scales past 400 cues', () => {
    const rawCues = [
      { start: 0, end: 1.5, text: '[Music]' },
      { start: 1.6, end: 3.0, text: 'Hello everyone' },
      { start: 3.2, end: 4.5, text: 'welcome back to the channel.' },
      { start: 4.6, end: 5.5, text: '♪ applause ♪' },
    ];
    const dialogue = filterDialogueCues(rawCues, true);
    expect(dialogue).toHaveLength(2);
    const merged = mergeFragmentCues(dialogue, true);
    expect(merged).toEqual([
      { start: 1.6, end: 4.5, text: 'Hello everyone welcome back to the channel.' },
    ]);

    const longVtt = [
      'WEBVTT',
      ...Array.from({ length: 500 }, (_, i) => {
        const s = i * 5;
        const e = s + 4;
        const fmt = (sec: number) => {
          const h = String(Math.floor(sec / 3600)).padStart(2, '0');
          const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
          const r = String(sec % 60).padStart(2, '0');
          return `${h}:${m}:${r}.000`;
        };
        return `\n${fmt(s)} --> ${fmt(e)}\nLine number ${i}.`;
      }),
    ].join('\n');
    const parsed = parseSubtitleDocument(longVtt);
    expect(parsed).toHaveLength(500);

    const dict = new Map<string, string>();
    const firstWindow = windowPendingTexts(parsed!, 0, dict);
    expect(firstWindow[0]).toBe('Line number 0.');
    expect(firstWindow.length).toBeLessThanOrEqual(120);
    const laterWindow = windowPendingTexts(parsed!, 2400, dict);
    expect(laterWindow[0]).toBe('Line number 480.');

    expect(isInterestingSubtitleUrl('https://aisubtitle.hdslb.com/bfs/subtitle.json')).toBe(true);
    expect(isInterestingSubtitleUrl('https://www.youtube.com/api/timedtext?lang=en')).toBe(true);
    expect(isInterestingSubtitleUrl('https://cdn.vimeo.com/subtitles/en.vtt')).toBe(true);
    expect(isInterestingSubtitleUrl('https://www.coursera.org/api/subtitle/v1/en')).toBe(true);
    expect(isInterestingSubtitleUrl('https://www.coursera.org/api/courses')).toBe(false);
    expect(isInterestingSubtitleUrl('https://www.udemy.com/api-2.0/users/me/')).toBe(false);
    expect(isInterestingSubtitleUrl('https://i0.hdslb.com/bfs/archive/cover.jpg')).toBe(false);
    expect(isInterestingSubtitleUrl('https://skyfire.vimeocdn.com/video/segment-1.m4s')).toBe(
      false,
    );
    expect(isInterestingSubtitleUrl('data:text/plain;base64,SGVsbG8=')).toBe(false);
    expect(isInterestingSubtitleUrl('blob:https://example.com/123')).toBe(false);
  });
});

describe('SubtitleTranslator player controls and track cues', () => {
  it('mounts a live subtitle control and paints track cues from a page batch', async () => {
    const page = document.createElement('div');
    const player = document.createElement('div');
    const video = document.createElement('video');
    player.append(video);
    page.append(player);
    document.body.append(page);
    const frame = (node: HTMLElement, width: number, height: number, top = 0) => {
      node.getBoundingClientRect = () =>
        ({
          x: 0,
          y: top,
          left: 0,
          top,
          width,
          height,
          right: width,
          bottom: top + height,
          toJSON: () => ({}),
        }) as DOMRect;
    };
    frame(video, 640, 360);
    frame(player, 640, 360);
    frame(page, 1280, 1600);
    const cues = [
      { startTime: 0, endTime: 2, text: 'The harbour was still dark.' },
      { startTime: 2, endTime: 4, text: 'The boats were quiet.' },
    ];
    const track = {
      kind: 'subtitles',
      mode: 'hidden' as TextTrackMode,
      cues: { length: cues.length, 0: cues[0], 1: cues[1] },
    };
    Object.defineProperty(video, 'textTracks', {
      configurable: true,
      value: {
        length: 1,
        0: track,
        *[Symbol.iterator]() {
          yield track;
        },
        addEventListener: () => undefined,
      },
    });
    let now = 0.5;
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => now });

    const sent: { kind?: string; segments?: { text: string }[] }[] = [];
    const send = vi.fn(async (msg: unknown): Promise<Reply<Record<string, unknown>>> => {
      const message = msg as {
        type: string;
        payload?: { kind: string; segments: { text: string }[] };
      };
      if (message.type === 'task/create' && message.payload) {
        sent.push(message.payload);
        return { ok: true, taskId: 'task_sub_1' };
      }
      if (message.type === 'task/poll') {
        return {
          ok: true,
          snapshot: {
            taskId: 'task_sub_1',
            pageSessionId: 'ps_sub',
            documentId: 'doc_sub',
            requestId: 'req_sub',
            state: 'done',
            segments: [
              { id: 'sub-0', textVersion: 1, status: 'done', text: '港口还是暗的。' },
              { id: 'sub-1', textVersion: 1, status: 'done', text: '船还安静。' },
            ],
          },
        };
      }
      return { ok: true };
    });
    new SubtitleTranslator(send as never).apply(makeConfig());
    const control = document.querySelector('[aria-label="开启双语字幕"]');
    expect(control?.parentElement).toBe(player);
    expect((control as HTMLElement).style.left).toBe('8px');
    expect((control as HTMLElement).style.top).toBe('8px');
    expect((control as HTMLElement).textContent).toContain('翻译');
    control?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await vi.waitFor(() => {
      expect(document.documentElement.textContent).toContain('The harbour was still dark.');
      expect(document.documentElement.textContent).toContain('…');
    });
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
      expect(sent[0]?.kind).toBe('page');
      expect(sent[0]?.segments?.map((item) => item.text)).toEqual([
        'The harbour was still dark.',
        'The boats were quiet.',
      ]);
      expect(document.documentElement.textContent).toContain('港口还是暗的。');
      expect(document.querySelector('[aria-label="关闭双语字幕"]')).not.toBeNull();
    });
    now = 2.5;
    video.dispatchEvent(new Event('timeupdate'));
    expect(document.documentElement.textContent).toContain('船还安静。');
    expect(document.documentElement.textContent).toContain('The boats were quiet.');
  });

  it('returns bilingual subtitle text to the player and leaves its caption line alone', async () => {
    const page = document.createElement('div');
    const player = document.createElement('div');
    const wrap = document.createElement('div');
    const video = document.createElement('video');
    const bar = document.createElement('div');
    bar.className = 'bpx-player-control-bottom-right';
    bar.innerHTML =
      '<div class="bpx-player-ctrl-quality">4K 超高清</div><div>倍速</div><div>字幕</div>';
    const caption = document.createElement('div');
    caption.className = 'bpx-player-subtitle-panel-text';
    caption.textContent = 'logo会发光的MacBook Pro终于又回来了';
    wrap.append(video);
    player.append(wrap, bar, caption);
    page.append(player);
    document.body.append(page);
    const frame = (node: HTMLElement, width: number, height: number, top = 0, left = 0) => {
      node.getBoundingClientRect = () =>
        ({
          x: left,
          y: top,
          left,
          top,
          width,
          height,
          right: left + width,
          bottom: top + height,
          toJSON: () => ({}),
        }) as DOMRect;
    };
    Object.defineProperty(video, 'textTracks', {
      configurable: true,
      value: {
        length: 0,
        *[Symbol.iterator]() {},
        addEventListener: () => undefined,
      },
    });
    frame(video, 960, 540, 80);
    frame(wrap, 960, 540, 80);
    frame(player, 960, 540, 80);
    frame(page, 1280, 2400);
    frame(bar, 320, 36, 584, 620);
    frame(caption, 420, 28, 540, 270);
    const sent: { text?: string }[] = [];
    const send = vi.fn(async (msg: unknown): Promise<Reply<Record<string, unknown>>> => {
      const message = msg as { type: string; payload?: { segments: { text: string }[] } };
      if (message.type === 'task/create' && message.payload) {
        sent.push({ text: message.payload.segments[0]?.text });
        return { ok: true, taskId: 'task_live_1' };
      }
      if (message.type === 'task/poll') {
        return {
          ok: true,
          snapshot: {
            taskId: 'task_live_1',
            pageSessionId: 'ps_live',
            documentId: 'doc_live',
            requestId: 'req_live',
            state: 'done',
            segments: [
              {
                id: 'sub-0',
                textVersion: 1,
                status: 'done',
                text: 'The glowing-logo MacBook Pro is back.',
              },
            ],
          },
        };
      }
      return { ok: true };
    });
    const translator = new SubtitleTranslator(send as never);
    translator.apply(makeConfig());
    const raw = JSON.stringify({
      body: [
        { from: 0, to: 2, content: 'logo会发光的MacBook Pro终于又回来了' },
        { from: 2, to: 4, content: '下一句' },
      ],
    });
    const results: { id?: string; text?: string }[] = [];
    window.addEventListener('message', (event) => {
      const data = event.data as { source?: string; id?: string; text?: string } | null;
      if (data?.source === 'lexhalo-subtitle-rewrite-result') results.push(data);
    });
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { source: 'lexhalo-subtitle-document', text: raw },
        source: window,
      }),
    );
    const control = document.querySelector('[aria-label="开启双语字幕"]');
    expect(control?.parentElement).toBe(bar);
    expect(control?.nextElementSibling?.classList.contains('bpx-player-ctrl-quality')).toBe(true);
    expect((control as HTMLElement).style.height).toBe('22px');
    expect((control as HTMLElement).style.alignSelf).toBe('');
    control?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { source: 'lexhalo-subtitle-rewrite-request', id: 'r1', text: raw },
        source: window,
      }),
    );
    await vi.waitFor(() => {
      expect(sent[0]?.text).toBe('logo会发光的MacBook Pro终于又回来了');
      const rewritten = JSON.parse(results.find((item) => item.id === 'r1')?.text ?? '{}') as {
        body?: { content?: string }[];
      };
      expect(rewritten.body?.[0]?.content).toContain('logo会发光的MacBook Pro终于又回来了');
      expect(rewritten.body?.[0]?.content).toContain('The glowing-logo MacBook Pro is back.');
      expect(document.querySelector('[aria-label="关闭双语字幕"]')).not.toBeNull();
    });
    expect(caption.textContent).toBe('logo会发光的MacBook Pro终于又回来了');
    expect(caption.style.visibility).not.toBe('hidden');
    document
      .querySelector('[aria-label="关闭双语字幕"]')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(caption.textContent).toBe('logo会发光的MacBook Pro终于又回来了');
    expect(document.querySelector('[aria-label="开启双语字幕"]')).not.toBeNull();
  });

  it('aligns the in-bar subtitle icon vertically with the reference player control', () => {
    const player = document.createElement('div');
    const video = document.createElement('video');
    const bar = document.createElement('div');
    bar.className = 'bpx-player-control-bottom-right';
    const quality = document.createElement('div');
    quality.className = 'bpx-player-ctrl-quality';
    quality.style.paddingBottom = '10px';
    const qualityLabel = document.createElement('div');
    qualityLabel.className = 'bpx-player-ctrl-quality-result';
    qualityLabel.textContent = '4K 超高清';
    quality.append(qualityLabel);
    bar.append(quality);
    player.append(video, bar);
    document.body.append(player);
    const frame = (node: Element, width: number, height: number, top: number, left = 0) => {
      node.getBoundingClientRect = () =>
        ({
          x: left,
          y: top,
          left,
          top,
          width,
          height,
          right: left + width,
          bottom: top + height,
          toJSON: () => ({}),
        }) as DOMRect;
    };
    Object.defineProperty(video, 'textTracks', {
      configurable: true,
      value: {
        length: 0,
        *[Symbol.iterator]() {
          /* empty */
        },
        addEventListener: () => undefined,
      },
    });
    frame(video, 960, 540, 0);
    frame(bar, 320, 36, 504, 620);
    frame(quality, 64, 32, 504, 680);
    frame(qualityLabel, 64, 22, 504, 680);

    const translator = new SubtitleTranslator(vi.fn(async () => ({ ok: true })) as never);
    translator.apply(makeConfig());
    const control = document.querySelector('[aria-label="开启双语字幕"]') as HTMLButtonElement;
    expect(control).not.toBeNull();
    expect(control.style.height).toBe('32px');
    expect(control.style.paddingBottom).toBe('10px');

    const svg = control.querySelector('svg');
    expect(svg).not.toBeNull();
    frame(svg!, 22, 22, 511, 650);
    video.dispatchEvent(new Event('timeupdate'));
    expect(control.style.transform).toBe('translateY(-7px)');
    video.dispatchEvent(new Event('timeupdate'));
    expect(control.style.transform).toBe('translateY(-7px)');
  });

  it('omits the player shortcut when that setting is off', () => {
    const player = document.createElement('div');
    const video = document.createElement('video');
    player.append(video);
    document.body.append(player);
    Object.defineProperty(video, 'textTracks', {
      configurable: true,
      value: {
        length: 0,
        *[Symbol.iterator]() {
          /* empty */
        },
        addEventListener: () => undefined,
      },
    });
    new SubtitleTranslator(vi.fn(async () => ({ ok: true })) as never).apply({
      ...makeConfig(),
      behavior: { ...DEFAULT_BEHAVIOR, subtitleShortcut: false },
    });
    expect(document.querySelector('[aria-label="开启双语字幕"]')).toBeNull();
  });

  it('preserves subtitle error label and applies cooldown across rapid timeupdate events', async () => {
    document.body.innerHTML = '<div class="video-host"><video></video></div>';
    const video = document.querySelector('video') as HTMLVideoElement;
    video.getBoundingClientRect = () =>
      ({
        width: 640,
        height: 360,
        top: 0,
        left: 0,
        right: 640,
        bottom: 360,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    Object.defineProperty(video, 'readyState', { value: 2, configurable: true });
    Object.defineProperty(video, 'currentTime', { value: 2, configurable: true });
    const track = {
      kind: 'subtitles',
      mode: 'hidden' as TextTrackMode,
      cues: {
        length: 1,
        0: { startTime: 0, endTime: 10, text: 'Line to translate in failure test' },
      },
    };
    Object.defineProperty(video, 'textTracks', {
      configurable: true,
      value: {
        length: 1,
        0: track,
        *[Symbol.iterator]() {
          yield track;
        },
        addEventListener: vi.fn(),
      },
    });

    let createCalls = 0;
    const translator = new SubtitleTranslator(async (msg) => {
      const m = msg as { type: string };
      if (m.type === 'task/create') {
        createCalls += 1;
        return { ok: false, code: 'provider_error', message: '服务失败' } as Reply<never>;
      }
      return { ok: true } as Reply<Record<string, unknown>>;
    });

    translator.apply({
      ...makeConfig(),
      behavior: { ...DEFAULT_BEHAVIOR, subtitleEnabled: true, subtitleAuto: true },
    });

    const control = document.querySelector('button[aria-label="开启双语字幕"]');
    expect(control).toBeTruthy();
    control?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await vi.waitFor(() => {
      const btn = document.querySelector('button[aria-label="字幕翻译失败"]');
      expect(btn).toBeTruthy();
    });
    const callsAfterFail = createCalls;

    video.dispatchEvent(new Event('timeupdate'));
    video.dispatchEvent(new Event('timeupdate'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createCalls).toBe(callsAfterFail);
    expect(document.querySelector('button[aria-label="字幕翻译失败"]')).toBeTruthy();
  });
});
