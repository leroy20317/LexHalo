import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bindCaptureSession,
  boundSessionId,
  createCaptureBinding,
  expectCaptureRequest,
  ingestOverlayCancelled,
  ingestOverlayResult,
  loadOverlayFrame,
  matchesBoundSession,
  resetBinding,
} from '../../src/capture/capture-session.mjs';
import { consumeOverlayResult } from '../../src/capture/overlay-result.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const png = 'data:image/png;base64,AQID';

test('main.tsx binds capture-session to the in-flight request and never uses a 0 wildcard', () => {
  const source = [
    readFileSync(join(root, 'src/capture/useCaptureFlow.ts'), 'utf8'),
    readFileSync(join(root, 'src/capture/CaptureOverlayApp.tsx'), 'utf8'),
  ].join('\n');
  assert.match(source, /listen<\{ session_id: number; request_id: number }>/);
  assert.match(source, /expectCaptureRequest/);
  assert.match(source, /bindCaptureSession/);
  assert.match(source, /requestId/);
  assert.match(source, /ingestOverlayCancelled/);
  assert.match(source, /loadOverlayFrame/);
  assert.doesNotMatch(source, /nativeSession\.current = 0/);
  assert.doesNotMatch(source, /nativeSession\.current !== 0 &&/);
});

test('unbound cancel is not a wildcard and stale A cancel cannot consume B', () => {
  const binding = createCaptureBinding();
  expectCaptureRequest(binding, 2);
  assert.equal(boundSessionId(binding), null);
  assert.equal(matchesBoundSession(binding, 1), false);
  assert.equal(matchesBoundSession(binding, 0), false);

  assert.equal(ingestOverlayCancelled(binding, 1).kind, 'stashed');
  const early = bindCaptureSession(binding, 2, 2);
  assert.equal(early.ignored, false);
  assert.equal(early.cancel, false);
  assert.equal(early.result, null);
  assert.equal(boundSessionId(binding), 2);
  assert.equal(ingestOverlayCancelled(binding, 1).kind, 'ignored');
  assert.equal(ingestOverlayCancelled(binding, 2).kind, 'apply');
});

test('late A handshake cannot bind while B is waiting or already bound', () => {
  const waiting = createCaptureBinding();
  expectCaptureRequest(waiting, 2);
  const late = bindCaptureSession(waiting, 1, 1);
  assert.equal(late.ignored, true);
  assert.equal(boundSessionId(waiting), null);
  assert.equal(ingestOverlayCancelled(waiting, 1).kind, 'stashed');
  const bound = bindCaptureSession(waiting, 2, 2);
  assert.equal(bound.ignored, false);
  assert.equal(bound.cancel, false);
  assert.equal(boundSessionId(waiting), 2);

  const rebound = bindCaptureSession(waiting, 1, 1);
  assert.equal(rebound.ignored, true);
  assert.equal(boundSessionId(waiting), 2);
  assert.equal(ingestOverlayCancelled(waiting, 1).kind, 'ignored');
});

test('legal overlay-result that arrives before bind is applied after matching handshake', async () => {
  const binding = createCaptureBinding();
  expectCaptureRequest(binding, 4);
  const payload = {
    session_id: 4,
    data_url: png,
    width: 8,
    height: 6,
    x: 1,
    y: 2,
  };
  assert.equal(ingestOverlayResult(binding, payload).kind, 'stashed');
  const early = bindCaptureSession(binding, 4, 4);
  assert.equal(early.result?.session_id, 4);
  const log = [];
  const status = await consumeOverlayResult(
    {
      payload: early.result,
      sessionId: () => boundSessionId(binding),
      epoch: () => 1,
      ticket: 1,
      isGone: () => false,
      isAborted: () => false,
    },
    {
      setError: (message) => log.push(`error:${message}`),
      setPhase: (phase) => log.push(phase),
      clearCrop: () => log.push('clear'),
      createObjectURL: () => 'blob:controlled',
      setCropUrl: () => {},
      setCrop: () => log.push('crop'),
    },
  );
  assert.equal(status, 'ready');
  assert.deepEqual(log, ['clear', 'crop', 'ready']);
});

test('stale A result is dropped when B binds', () => {
  const binding = createCaptureBinding();
  expectCaptureRequest(binding, 2);
  ingestOverlayResult(binding, {
    session_id: 1,
    data_url: png,
    width: 1,
    height: 1,
    x: 0,
    y: 0,
  });
  const early = bindCaptureSession(binding, 2, 2);
  assert.equal(early.result, null);
  assert.equal(ingestOverlayResult(binding, { session_id: 1, data_url: png }).kind, 'ignored');
  assert.equal(ingestOverlayResult(binding, { session_id: 2, data_url: png }).kind, 'apply');
});

test('resetBinding does not accept a handshake without an expected request', () => {
  const binding = createCaptureBinding();
  resetBinding(binding);
  const ignored = bindCaptureSession(binding, 3, 3);
  assert.equal(ignored.ignored, true);
  assert.equal(boundSessionId(binding), null);
});

test('loadOverlayFrame retries until the session/frame handshake is ready', async () => {
  let calls = 0;
  const frame = {
    data_url: png,
    width: 10,
    height: 10,
    monitor: { name: 'controlled' },
  };
  const result = await loadOverlayFrame({
    invoke: async () => {
      calls += 1;
      if (calls < 3) throw new Error('没有待框选的静态帧');
      return frame;
    },
    sessionId: 9,
    isGone: () => false,
    epoch: () => 1,
    ticket: 1,
    retries: 5,
    delay: () => Promise.resolve(),
  });
  assert.equal(result.status, 'ready');
  assert.equal(calls, 3);
  assert.equal(result.frame.monitor.name, 'controlled');

  const gone = await loadOverlayFrame({
    invoke: async () => {
      throw new Error('没有待框选的静态帧');
    },
    sessionId: 9,
    isGone: () => true,
    epoch: () => 1,
    ticket: 1,
    retries: 3,
    delay: () => Promise.resolve(),
  });
  assert.equal(gone.status, 'ignored');
});
