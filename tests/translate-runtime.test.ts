// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ProductTranslateRuntime,
  applyOcrCleanup,
  applyProgress,
  buildProductSnapshot,
  cleanLineBreaks,
  historyItemFromInstance,
  pruneHistory,
  shouldUseSecondaryTarget,
  type TranslateProgressEvent,
} from '../src/session/productTranslate';
import { prepareSegmentsForTranslation } from '../src/session/productChunkTranslate';
import { expandPromptTemplate } from '../src/session/promptTemplate';
import type { HistoryItem, ProviderConfig, TranslationSnapshot } from '../src/types/ui';

const invokeMock = vi.hoisted(() => vi.fn());
const listenMock = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}));

const openai: ProviderConfig = {
  id: 'oa-1',
  type: 'openai',
  name: 'OpenAI',
  enabled: true,
  status: 'ready',
  apiKey: 'sk-test',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
};

describe('product translation helpers', () => {
  it('builds guidance only when no enabled instance exists', () => {
    const empty = buildProductSnapshot({
      sourceText: 'hello',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      providers: [{ ...openai, enabled: false }],
    });
    expect(empty.guidance).toBe('no-enabled-instances');
    const ready = buildProductSnapshot({
      sourceText: 'hello',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      providers: [openai],
    });
    expect(ready.guidance).toBeNull();
    expect(ready.instanceResults?.[0]?.instanceId).toBe('oa-1');
  });

  it('drops stale progress from another session', () => {
    const snapshot = buildProductSnapshot({
      sourceText: 'hello',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      providers: [openai],
    });
    const next = applyProgress(snapshot, {
      sessionId: 'other',
      requestId: snapshot.revision,
      runId: 1,
      instanceId: 'oa-1',
      instanceName: 'OpenAI',
      instanceType: 'openai',
      status: 'success',
      text: '你好',
    });
    expect(next.instanceResults?.[0]?.status).toBe('pending');
    const applied = applyProgress(snapshot, {
      sessionId: snapshot.sessionId!,
      requestId: snapshot.revision,
      runId: 1,
      instanceId: 'oa-1',
      instanceName: 'OpenAI',
      instanceType: 'openai',
      status: 'success',
      text: '你好',
    });
    expect(applied.openaiResult).toBe('你好');
  });

  it('cleans breaks and prunes unstarred history only', () => {
    expect(cleanLineBreaks('foo-\nbar\nbaz')).toBe('foobar baz');
    expect(applyOcrCleanup('a b\nc', { removeLineBreaks: true, removeSpaces: true })).toBe('abc');
    const items: HistoryItem[] = [
      {
        id: 'old',
        timestamp: new Date(Date.now() - 40 * 86400000).toISOString(),
        sourceText: 'a',
        targetText: 'b',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        provider: 'OpenAI',
        isStarred: false,
      },
      {
        id: 'star',
        timestamp: new Date(Date.now() - 40 * 86400000).toISOString(),
        sourceText: 'c',
        targetText: 'd',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        provider: 'OpenAI',
        isStarred: true,
      },
    ];
    const kept = pruneHistory(items, 30);
    expect(kept.map((item) => item.id)).toEqual(['star']);
  });

  it('keeps history ids unique per instance and run', () => {
    const snapshot = buildProductSnapshot({
      sourceText: 'hello',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      providers: [openai, { ...openai, id: 'oa-2', name: 'OpenAI B' }],
    });
    const withA = applyProgress(snapshot, {
      sessionId: snapshot.sessionId!,
      requestId: snapshot.revision,
      runId: 1,
      instanceId: 'oa-1',
      instanceName: 'OpenAI',
      instanceType: 'openai',
      status: 'success',
      text: 'A-RESULT',
    });
    const withBoth = applyProgress(withA, {
      sessionId: snapshot.sessionId!,
      requestId: snapshot.revision,
      runId: 1,
      instanceId: 'oa-2',
      instanceName: 'OpenAI B',
      instanceType: 'openai',
      status: 'success',
      text: 'B-RESULT',
    });
    const first = historyItemFromInstance(withBoth, 'oa-1');
    const second = historyItemFromInstance(withBoth, 'oa-2');
    expect(first?.targetText).toBe('A-RESULT');
    expect(second?.targetText).toBe('B-RESULT');
    expect(first?.id).not.toBe(second?.id);
  });

  it('drops cancelled-run success and switches secondary target', () => {
    const snapshot = buildProductSnapshot({
      sourceText: '中文',
      sourceLang: 'auto',
      targetLang: 'zh-CN',
      providers: [openai],
    });
    const cancelled = applyProgress(snapshot, {
      sessionId: snapshot.sessionId!,
      requestId: snapshot.revision,
      runId: 1,
      instanceId: 'oa-1',
      instanceName: 'OpenAI',
      instanceType: 'openai',
      status: 'cancelled',
      error: '已取消',
    });
    expect(cancelled.instanceResults?.[0]?.status).toBe('error');
    const late = applyProgress(cancelled, {
      sessionId: snapshot.sessionId!,
      requestId: snapshot.revision,
      runId: 1,
      instanceId: 'oa-1',
      instanceName: 'OpenAI',
      instanceType: 'openai',
      status: 'success',
      text: 'CANCELLED-RESULT',
    });
    expect(late.instanceResults?.[0]?.text).toBeUndefined();
    expect(
      shouldUseSecondaryTarget({
        sourceText: '中文原文',
        sourceLang: 'auto',
        targetLang: 'zh-CN',
        primary: 'zh-CN',
        secondary: 'en',
      }),
    ).toBe(true);
    expect(
      expandPromptTemplate('keep {{text}}', { text: 'literal {{to}}', from: 'EN', to: 'JA' }),
    ).toBe('keep literal {{to}}');
  });

  it('ignores a mismatched run and does not write truncated text as history', () => {
    const snapshot = buildProductSnapshot({
      sourceText: 'hello',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      providers: [openai],
    });
    const otherRun = applyProgress(snapshot, {
      sessionId: snapshot.sessionId!,
      requestId: snapshot.revision,
      runId: 2,
      instanceId: 'oa-1',
      instanceName: 'OpenAI',
      instanceType: 'openai',
      status: 'success',
      text: 'RUN2',
    });
    expect(otherRun.instanceResults?.[0]?.text).toBeUndefined();
    const success = applyProgress(snapshot, {
      sessionId: snapshot.sessionId!,
      requestId: snapshot.revision,
      runId: 1,
      instanceId: 'oa-1',
      instanceName: 'OpenAI',
      instanceType: 'openai',
      status: 'success',
      text: '完整译文',
    });
    const afterError = applyProgress(success, {
      sessionId: snapshot.sessionId!,
      requestId: snapshot.revision,
      runId: 1,
      instanceId: 'oa-1',
      instanceName: 'OpenAI',
      instanceType: 'openai',
      status: 'error',
      error: '输出被长度截断，未作为完整译文',
    });
    expect(afterError.instanceResults?.[0]?.status).toBe('success');
    expect(afterError.instanceResults?.[0]?.text).toBe('完整译文');
    const failed = applyProgress(snapshot, {
      sessionId: snapshot.sessionId!,
      requestId: snapshot.revision,
      runId: 1,
      instanceId: 'oa-1',
      instanceName: 'OpenAI',
      instanceType: 'openai',
      status: 'error',
      error: '输出被长度截断，未作为完整译文',
    });
    expect(historyItemFromInstance(failed, 'oa-1')).toBeNull();
  });
});

function snapshotForRuntime(revision = 7) {
  return buildProductSnapshot({
    sourceText: 'hello',
    sourceLang: 'en',
    targetLang: 'zh-CN',
    providers: [openai],
    revision,
  });
}

describe('ProductTranslateRuntime production command path', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    listenMock.mockReset();
    listenMock.mockResolvedValue(() => undefined);
    invokeMock.mockResolvedValue({ sessionId: 's', requestId: 7, runId: 1, instanceIds: ['oa-1'] });
  });

  it('retires only the same session/request/instance/run and keeps the next default run', async () => {
    const runtime = new ProductTranslateRuntime();
    const first = snapshotForRuntime(7);
    await runtime.start(first);
    await runtime.cancel();
    const second = snapshotForRuntime(8);
    await runtime.start(second);
    const events: string[] = [];
    await runtime.attach((event) => events.push(`${event.requestId}:${event.runId}:${event.text}`));
    const handler = listenMock.mock.calls[0]?.[1] as (event: { payload: unknown }) => void;
    handler({
      payload: {
        sessionId: first.sessionId,
        requestId: 7,
        runId: 1,
        instanceId: 'oa-1',
        instanceName: 'OpenAI',
        instanceType: 'openai',
        status: 'success',
        text: 'OLD-A',
      },
    });
    handler({
      payload: {
        sessionId: second.sessionId,
        requestId: 8,
        runId: 1,
        instanceId: 'oa-1',
        instanceName: 'OpenAI',
        instanceType: 'openai',
        status: 'success',
        text: 'NEW-B',
      },
    });
    expect(events).toEqual([`${second.revision}:1:NEW-B`]);
    runtime.dispose();
  });

  it('does not let an older cancel clear a newer binding', async () => {
    const runtime = new ProductTranslateRuntime();
    const first = snapshotForRuntime(1);
    await runtime.start(first);
    const cancelA = runtime.cancel();
    const third = snapshotForRuntime(3);
    await runtime.start(third);
    await cancelA;
    expect(invokeMock.mock.calls.some((call) => call[0] === 'start_translate')).toBe(true);
    const events: string[] = [];
    await runtime.attach((event) => events.push(String(event.requestId)));
    const handler = listenMock.mock.calls[0]?.[1] as (event: { payload: unknown }) => void;
    handler({
      payload: {
        sessionId: third.sessionId,
        requestId: 3,
        runId: 1,
        instanceId: 'oa-1',
        instanceName: 'OpenAI',
        instanceType: 'openai',
        status: 'success',
        text: 'C',
      },
    });
    expect(events).toEqual(['3']);
    runtime.dispose();
  });

  it('binds retry run before start_translate and uses the started snapshot on catch', async () => {
    const runtime = new ProductTranslateRuntime();
    const first = snapshotForRuntime(4);
    await runtime.start(first);
    const bound: number[] = [];
    invokeMock.mockImplementation(async (cmd: string, args?: { request?: { runId?: number } }) => {
      if (cmd === 'start_translate' && args?.request?.runId === 2) {
        throw new Error('retry-failed');
      }
      return {
        sessionId: first.sessionId,
        requestId: 4,
        runId: args?.request?.runId ?? 1,
        instanceIds: ['oa-1'],
      };
    });
    await expect(
      runtime.retry(first, 'oa-1', {
        onBound: (runId) => bound.push(runId),
      }),
    ).rejects.toThrow('retry-failed');
    expect(bound).toEqual([2]);
    const startOrder = invokeMock.mock.calls
      .filter((call) => call[0] === 'start_translate')
      .map((call) => (call[1] as { request: { runId: number } }).request.runId);
    expect(startOrder.at(-1)).toBe(2);
    const failed = runtime.markCommandFailed(first, 'retry-failed', {
      instanceId: 'oa-1',
      runId: 2,
    });
    expect(failed[0]?.runId).toBe(2);
    const next = applyProgress(
      { ...first, instanceResults: first.instanceResults?.map((item) => ({ ...item, runId: 2 })) },
      failed[0]!,
    );
    expect(next.instanceResults?.[0]?.status).toBe('error');
    expect(runtime.ownsRun(first, 'oa-1', 2)).toBe(true);
    runtime.dispose();
  });

  it('does not treat a cancelled run as owned after cancelLocally', async () => {
    const runtime = new ProductTranslateRuntime();
    const first = snapshotForRuntime(6);
    await runtime.start(first);
    runtime.cancelLocally('oa-1');
    await runtime.cancel('oa-1');
    expect(runtime.ownsSnapshot(first)).toBe(true);
    expect(runtime.ownsRun(first, 'oa-1', 1)).toBe(false);
    const cancelled = applyProgress(first, runtime.cancelLocally('oa-1')[0]!);
    const late = runtime.markCommandFailed(first, 'LATE-CANCELLED-START-ERROR', {
      instanceId: 'oa-1',
      runId: 1,
    })[0]!;
    expect(applyProgress(cancelled, late).instanceResults?.[0]?.error).toBe('已取消');
    runtime.dispose();
  });

  it('rejects bindRetry after the snapshot is replaced by another session', async () => {
    const runtime = new ProductTranslateRuntime();
    const first = snapshotForRuntime(4);
    await runtime.start(first);
    const second = snapshotForRuntime(5);
    await runtime.start(second);
    expect(() => runtime.bindRetry(first, 'oa-1')).toThrow('重试目标已不是当前任务');
    expect(runtime.ownsSnapshot(first)).toBe(false);
    runtime.dispose();
  });

  it('freezes a manual-only task without executing it, then appends its frozen instance', async () => {
    const runtime = new ProductTranslateRuntime();
    const manual = buildProductSnapshot({
      sourceText: 'manual text',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      providers: [],
    });
    manual.guidance = 'only-on-demand';
    const events: string[] = [];
    await runtime.attach((event) => events.push(event.text ?? ''));
    await runtime.start(manual, [], {
      freezeInstanceIds: ['manual-1'],
      expertId: 'expert-1',
      glossaryIds: ['g1'],
    });
    expect(invokeMock).toHaveBeenCalledWith(
      'start_translate',
      expect.objectContaining({
        request: expect.objectContaining({ instanceIds: [], freezeInstanceIds: ['manual-1'] }),
      }),
    );
    expect(runtime.ownsSnapshot(manual)).toBe(true);
    const run = await runtime.append(manual, 'manual-1');
    expect(run).toBeGreaterThan(0);
    expect(invokeMock).toHaveBeenLastCalledWith(
      'start_translate',
      expect.objectContaining({
        request: expect.objectContaining({ instanceIds: ['manual-1'], useStartSnapshot: true }),
      }),
    );
    const handler = listenMock.mock.calls[0]?.[1] as (event: { payload: unknown }) => void;
    handler({
      payload: {
        sessionId: manual.sessionId,
        requestId: manual.revision,
        runId: run,
        instanceId: 'manual-1',
        instanceName: 'Manual',
        instanceType: 'openai',
        status: 'success',
        text: '手动结果',
      },
    });
    expect(events).toEqual(['手动结果']);
    runtime.dispose();
  });

  it('waits for initial freezing before sending an append and keeps other running instances', async () => {
    const runtime = new ProductTranslateRuntime();
    const task = snapshotForRuntime();
    let release!: () => void;
    const freeze = new Promise<void>((resolve) => {
      release = resolve;
    });
    invokeMock.mockImplementation((command: string) =>
      command === 'start_translate' &&
      invokeMock.mock.calls.filter((call) => call[0] === 'start_translate').length === 1
        ? freeze
        : Promise.resolve({}),
    );
    const starting = runtime.start(task, ['oa-1'], { freezeInstanceIds: ['oa-1', 'manual-1'] });
    const appending = runtime.append(task, 'manual-1');
    await Promise.resolve();
    expect(invokeMock.mock.calls.filter((call) => call[0] === 'start_translate')).toHaveLength(1);
    release();
    await starting;
    const run = await appending;
    expect(runtime.ownsRun(task, 'oa-1', 1)).toBe(true);
    expect(runtime.ownsRun(task, 'manual-1', run)).toBe(true);
    expect(invokeMock.mock.calls.some((call) => call[0] === 'cancel_translate')).toBe(false);
    runtime.dispose();
  });

  it.each([
    ['retry', 'retry'],
    ['append', 'retry'],
    ['retry', 'append'],
    ['append', 'append'],
  ] as const)(
    'keeps independent %s and %s starts valid while IPC replies overlap',
    async (firstAction, secondAction) => {
      const runtime = new ProductTranslateRuntime();
      const task = buildProductSnapshot({
        sourceText: 'hello',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        providers: [openai, { ...openai, id: 'oa-2' }],
      });
      await runtime.start(task);
      const releases = new Map<string, () => void>();
      invokeMock.mockImplementation(
        (command: string, args?: { request?: { instanceIds?: string[] } }) =>
          command === 'start_translate'
            ? new Promise<void>((resolve) => {
                releases.set(args?.request?.instanceIds?.[0] ?? '', resolve);
              })
            : Promise.resolve(),
      );
      let current = task;
      const run = (action: 'retry' | 'append', id: string) =>
        runtime[action](task, id, {
          onBound: (runId) => {
            current = {
              ...current,
              instanceResults: current.instanceResults?.map((row) =>
                row.instanceId === id
                  ? { ...row, runId, status: 'pending', text: undefined, error: undefined }
                  : row,
              ),
            };
          },
        }).catch((error) => {
          const runId = current.instanceResults?.find((row) => row.instanceId === id)?.runId ?? 0;
          if (runtime.ownsRun(task, id, runId)) {
            current = applyProgress(
              current,
              runtime.markCommandFailed(task, String(error), { instanceId: id, runId })[0]!,
            );
          }
          throw error;
        });
      const first = run(firstAction, 'oa-1');
      const second = run(secondAction, 'oa-2');
      releases.get('oa-2')!();
      const secondRun = await second;
      releases.get('oa-1')!();
      const firstRun = await first;
      for (const [id, runId] of [
        ['oa-1', firstRun],
        ['oa-2', secondRun],
      ] as const) {
        expect(runtime.ownsRun(task, id, runId)).toBe(true);
        current = applyProgress(current, {
          sessionId: task.sessionId!,
          requestId: task.revision,
          instanceId: id,
          runId,
          instanceName: id,
          instanceType: 'openai',
          status: 'success',
          text: `result-${id}`,
        });
      }
      expect(current.instanceResults?.map((row) => [row.status, row.text])).toEqual([
        ['success', 'result-oa-1'],
        ['success', 'result-oa-2'],
      ]);
      runtime.dispose();
    },
  );

  it('does not let an older whole-task cancel clear a newer instance binding', async () => {
    const runtime = new ProductTranslateRuntime();
    const task = snapshotForRuntime();
    await runtime.start(task);
    let release!: () => void;
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const cancelling = runtime.cancel();
    const runId = await runtime.retry(task, 'oa-1');
    release();
    await cancelling;
    expect(runtime.ownsRun(task, 'oa-1', runId)).toBe(true);
    runtime.dispose();
  });

  it('does not replace the task binding when retry starts before initial IPC replies', async () => {
    const runtime = new ProductTranslateRuntime();
    const task = snapshotForRuntime();
    let release!: () => void;
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const starting = runtime.start(task);
    const runId = await runtime.retry(task, 'oa-1');
    release();
    await starting;
    expect(runtime.ownsRun(task, 'oa-1', runId)).toBe(true);
    runtime.dispose();
  });

  it('still rejects a replaced or cancelled run while its IPC reply is pending', async () => {
    const runtime = new ProductTranslateRuntime();
    const task = snapshotForRuntime();
    await runtime.start(task);
    let release!: () => void;
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const older = runtime.retry(task, 'oa-1');
    const rejected = expect(older).rejects.toThrow('重试已被更新任务替换');
    await runtime.retry(task, 'oa-1');
    release();
    await rejected;
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const pending = runtime.append(task, 'oa-1');
    const cancelled = expect(pending).rejects.toThrow('追加已被更新任务替换');
    await runtime.cancel('oa-1');
    release();
    await cancelled;
    runtime.dispose();
  });

  it('unlistens immediately when attach finishes after dispose', async () => {
    const runtime = new ProductTranslateRuntime();
    let released = false;
    listenMock.mockImplementation(async () => () => {
      released = true;
    });
    const pending = runtime.attach(() => undefined);
    runtime.dispose();
    await pending;
    expect(released).toBe(true);
  });
});

describe('production chunk translation route', () => {
  const chunkOpenai: ProviderConfig = {
    id: 'oa',
    type: 'openai',
    name: 'AI',
    enabled: true,
    status: 'ready',
    apiKey: 'test',
    baseUrl: 'https://example.test/v1',
    model: 'test',
  };
  const deepl: ProviderConfig = {
    id: 'dp',
    type: 'deepl',
    name: 'DeepL',
    enabled: true,
    status: 'ready',
    authKey: 'test',
    apiType: 'free',
    formality: 'default',
  };
  const longText = 'A'.repeat(1800) + '\r\n\r\n' + 'B'.repeat(1800);
  let deliver: (event: TranslateProgressEvent) => void;

  function chunkSnapshot(text = longText, providers = [chunkOpenai]): TranslationSnapshot {
    return buildProductSnapshot({
      sourceText: text,
      sourceLang: 'en',
      targetLang: 'zh-CN',
      providers,
      revision: 3,
    });
  }

  function event(task: TranslationSnapshot, instanceId = 'oa', runId = 1): TranslateProgressEvent {
    return {
      sessionId: task.sessionId!,
      requestId: task.revision,
      runId,
      instanceId,
      instanceName: instanceId,
      instanceType: instanceId === 'dp' ? 'deepl' : 'openai',
      status: 'running',
    };
  }

  function segment(
    task: TranslationSnapshot,
    index: number,
    text: string,
    instanceId = 'oa',
    runId = 1,
  ): TranslateProgressEvent {
    const chunks = prepareSegmentsForTranslation(task.sourceText);
    const chunk = chunks[index]!;
    return {
      ...event(task, instanceId, runId),
      text,
      chunkIndex: index,
      chunkTotal: chunks.length,
      chunkId: chunk.id,
      chunkSeparator: chunk.separator,
      chunkPrefix: chunk.prefix,
    };
  }

  beforeEach(() => {
    invokeMock.mockReset().mockResolvedValue({});
    listenMock
      .mockReset()
      .mockImplementation(
        (_name: string, handler: (value: { payload: TranslateProgressEvent }) => void) => {
          deliver = (value) => handler({ payload: value });
          return Promise.resolve(() => {});
        },
      );
  });

  it('rejects oversized Unicode input before IPC, including retry and bound append', async () => {
    const runtime = new ProductTranslateRuntime();
    const huge = chunkSnapshot('😀'.repeat(20001));
    await expect(runtime.start(huge)).rejects.toThrow('超出最大长度限制');
    await expect(runtime.retry(huge, 'oa')).rejects.toThrow('超出最大长度限制');
    expect(invokeMock).not.toHaveBeenCalled();
    const small = chunkSnapshot('short');
    await runtime.start(small);
    invokeMock.mockClear();
    await expect(runtime.append({ ...small, sourceText: huge.sourceText }, 'dp')).rejects.toThrow(
      '超出最大长度限制',
    );
    expect(invokeMock).not.toHaveBeenCalled();
    runtime.dispose();
  });

  it('sends bounded emoji segments through the actual runtime at the 20k limit', async () => {
    const runtime = new ProductTranslateRuntime();
    const task = chunkSnapshot('😀'.repeat(20000));
    await runtime.start(task);
    const request = invokeMock.mock.calls.find((call) => call[0] === 'start_translate')?.[1]
      .request;
    expect(request.segments).toHaveLength(10);
    for (const chunk of request.segments) {
      expect(Array.from(chunk.text).length).toBe(2000);
      expect(chunk.text).not.toMatch(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/);
    }
    runtime.dispose();
  });

  it('requires native final success and reassembles out-of-order segments with original CRLF', async () => {
    const runtime = new ProductTranslateRuntime();
    const seen: TranslateProgressEvent[] = [];
    const task = chunkSnapshot();
    await runtime.attach((value) => seen.push(value));
    await runtime.start(task);
    deliver(segment(task, 1, 'Second'));
    deliver(segment(task, 0, 'First'));
    expect(seen.every((value) => value.status === 'running')).toBe(true);
    deliver({ ...event(task), status: 'success', text: 'First\r\n\r\nSecond' });
    expect(seen.at(-1)).toMatchObject({ status: 'success', text: 'First\r\n\r\nSecond' });
    const count = seen.length;
    deliver(segment(task, 1, 'LATE'));
    expect(seen).toHaveLength(count);
    runtime.dispose();
  });

  it('does not turn missing or conflicting segment results into success', async () => {
    const runtime = new ProductTranslateRuntime();
    const seen: TranslateProgressEvent[] = [];
    const task = chunkSnapshot();
    await runtime.attach((value) => seen.push(value));
    await runtime.start(task);
    deliver(segment(task, 0, 'First'));
    deliver({ ...event(task), status: 'success', text: 'incomplete' });
    expect(seen.at(-1)?.status).toBe('error');
    const count = seen.length;
    deliver(segment(task, 1, 'Second'));
    expect(seen).toHaveLength(count);
    runtime.dispose();
  });

  it('rejects metadata changed from the submitted source snapshot', async () => {
    const runtime = new ProductTranslateRuntime();
    const seen: TranslateProgressEvent[] = [];
    const task = chunkSnapshot();
    await runtime.attach((value) => seen.push(value));
    await runtime.start(task);
    deliver({ ...segment(task, 0, 'First'), chunkSeparator: 'wrong delimiter' });
    expect(seen.at(-1)).toMatchObject({ status: 'error', errorKind: 'protocol' });
    runtime.dispose();
  });

  it('isolates a failed instance and allows an explicit new retry without reviving the old run', async () => {
    const runtime = new ProductTranslateRuntime();
    const seen: TranslateProgressEvent[] = [];
    const task = chunkSnapshot(longText, [chunkOpenai, deepl]);
    await runtime.attach((value) => seen.push(value));
    await runtime.start(task);
    deliver({ ...event(task), status: 'error', error: 'offline' });
    const count = seen.length;
    deliver(segment(task, 0, 'late failure result'));
    expect(seen).toHaveLength(count);
    deliver(segment(task, 0, 'D1', 'dp'));
    deliver(segment(task, 1, 'D2', 'dp'));
    deliver({ ...event(task, 'dp'), status: 'success', text: 'D1\r\n\r\nD2' });
    expect(seen.at(-1)).toMatchObject({ instanceId: 'dp', status: 'success' });
    const runId = await runtime.retry(task, 'oa');
    deliver(segment(task, 0, 'stale old run'));
    deliver(segment(task, 1, 'A2', 'oa', runId));
    deliver(segment(task, 0, 'A1', 'oa', runId));
    deliver({ ...event(task, 'oa', runId), status: 'success', text: 'A1\r\n\r\nA2' });
    expect(seen.at(-1)).toMatchObject({
      instanceId: 'oa',
      runId,
      status: 'success',
      text: 'A1\r\n\r\nA2',
    });
    runtime.dispose();
  });

  it('cancels the native instance and drops all of its later queued events', async () => {
    const runtime = new ProductTranslateRuntime();
    const seen: TranslateProgressEvent[] = [];
    const task = chunkSnapshot();
    await runtime.attach((value) => seen.push(value));
    await runtime.start(task);
    await runtime.cancel('oa');
    expect(invokeMock).toHaveBeenCalledWith('cancel_translate', {
      request: expect.objectContaining({
        sessionId: task.sessionId,
        requestId: 3,
        instanceId: 'oa',
        runId: 1,
      }),
    });
    deliver(segment(task, 0, 'late'));
    deliver({ ...event(task), status: 'success', text: 'late' });
    expect(seen).toEqual([]);
    runtime.dispose();
  });

  it('preserves the normal single-chunk result path', async () => {
    const runtime = new ProductTranslateRuntime();
    const seen: TranslateProgressEvent[] = [];
    const task = chunkSnapshot('short');
    await runtime.attach((value) => seen.push(value));
    await runtime.start(task);
    expect(invokeMock).toHaveBeenCalledWith('start_translate', {
      request: expect.objectContaining({ segments: [] }),
    });
    const completed = { ...event(task), status: 'success' as const, text: '译文' };
    deliver(completed);
    expect(applyProgress(task, completed).instanceResults?.[0]?.text).toBe('译文');
    expect(seen.at(-1)?.text).toBe('译文');
    runtime.dispose();
  });
});
