import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyOverlayConsumer,
  commitOverlayResult,
  consumeOverlayResult,
  cspAllowsDataUrlConnect,
  decodePngDataUrl,
  pngDataUrlToBlob,
} from '../../src/capture/overlay-result.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const png = 'data:image/png;base64,AQID';

function recorder() {
  const log = [];
  return {
    log,
    actions: {
      setError: (message) => log.push(`error:${message}`),
      setPhase: (phase) => log.push(phase),
      clearCrop: () => log.push('clear'),
      createObjectURL: () => 'blob:controlled',
      setCropUrl: () => {},
      setCrop: () => log.push('crop'),
    },
  };
}

test('CSP connect-src does not allow fetch(data:) and the crop path does not use fetch', () => {
  const conf = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
  assert.equal(cspAllowsDataUrlConnect(conf.app.security.csp), false);
  const source = readFileSync(join(root, 'src/capture/useCaptureFlow.ts'), 'utf8');
  assert.match(source, /consumeOverlayResult/);
  assert.match(source, /applyIncomingResult/);
  assert.doesNotMatch(source, /fetch\(crop/);
  const blocked = () => {
    throw new Error('fetch blocked by connect-src');
  };
  const previous = globalThis.fetch;
  globalThis.fetch = blocked;
  try {
    const bytes = decodePngDataUrl(png);
    assert.deepEqual(Array.from(bytes), [1, 2, 3]);
    const blob = pngDataUrlToBlob(png);
    assert.equal(blob.type, 'image/png');
    assert.equal(blob.size, 3);
  } finally {
    globalThis.fetch = previous;
  }
});

test('late overlay-result after cancel cannot revive success or an old error', async () => {
  const state = {
    session: 2,
    epoch: 2,
    gone: false,
    abort: false,
  };
  const late = commitOverlayResult({
    payload: { session_id: 1, data_url: png },
    sessionId: () => state.session,
    epoch: () => state.epoch,
    ticket: 1,
    isGone: () => state.gone,
    isAborted: () => state.abort,
  });
  state.abort = true;
  state.epoch = 3;
  assert.equal((await late).status, 'ignored');

  const cancelledDuringDecode = commitOverlayResult({
    payload: { session_id: 2, data_url: png },
    sessionId: () => state.session,
    epoch: () => state.epoch,
    ticket: 3,
    isGone: () => state.gone,
    isAborted: () => state.abort,
  });
  state.abort = true;
  state.epoch = 4;
  assert.equal((await cancelledDuringDecode).status, 'ignored');

  state.abort = false;
  const broken = commitOverlayResult({
    payload: { session_id: 2, data_url: 'not-a-png' },
    sessionId: () => state.session,
    epoch: () => state.epoch,
    ticket: 4,
    isGone: () => false,
    isAborted: () => state.abort,
  });
  state.abort = true;
  assert.equal((await broken).status, 'ignored');
});

test('consumer rechecks after helper final check for success, error, cancel, replace, and unmount', async () => {
  for (const [name, dataUrl] of [
    ['success', png],
    ['error', 'not-a-png'],
  ]) {
    const state = {
      session: 7,
      epoch: 10,
      gone: false,
      abort: false,
    };
    const checks = {
      payload: { session_id: 7, data_url: dataUrl, width: 1, height: 1, x: 0, y: 0 },
      sessionId: () => state.session,
      epoch: () => state.epoch,
      ticket: 10,
      isGone: () => state.gone,
      isAborted: () => state.abort,
    };
    const helper = await commitOverlayResult(checks);
    assert.equal(helper.status, name === 'success' ? 'ready' : 'error');

    const cancelled = recorder();
    state.abort = true;
    state.epoch = 11;
    cancelled.actions.setPhase('cancelled');
    assert.equal(applyOverlayConsumer(helper, checks, cancelled.actions), 'ignored');
    assert.equal(cancelled.log.at(-1), 'cancelled');
    assert.equal(cancelled.log.includes('crop'), false);
    assert.equal(cancelled.log.includes('error:裁剪结果不是 PNG data URL'), false);

    state.abort = false;
    state.epoch = 10;
    const replaced = recorder();
    state.session = 8;
    assert.equal(applyOverlayConsumer(helper, checks, replaced.actions), 'ignored');
    assert.deepEqual(replaced.log, []);

    state.session = 7;
    const unmounted = recorder();
    state.gone = true;
    assert.equal(applyOverlayConsumer(helper, checks, unmounted.actions), 'ignored');
    assert.deepEqual(unmounted.log, []);

    state.gone = false;
    const applied = recorder();
    const status = applyOverlayConsumer(helper, checks, applied.actions);
    assert.equal(status, name === 'success' ? 'ready' : 'error');
    if (name === 'success') {
      assert.deepEqual(applied.log, ['clear', 'crop', 'ready']);
    } else {
      assert.equal(applied.log[0].startsWith('error:'), true);
      assert.equal(applied.log.at(-1), 'error');
    }
  }
});

test('consumeOverlayResult is the actual event consumer used by main.tsx', async () => {
  const source = readFileSync(join(root, 'src/capture/useCaptureFlow.ts'), 'utf8');
  assert.match(source, /consumeOverlayResult/);
  assert.doesNotMatch(source, /nativeSession\.current = 0/);
  const applied = recorder();
  const status = await consumeOverlayResult(
    {
      payload: { session_id: 3, data_url: png, width: 4, height: 5, x: 1, y: 2 },
      sessionId: () => 3,
      epoch: () => 1,
      ticket: 1,
      isGone: () => false,
      isAborted: () => false,
    },
    applied.actions,
  );
  assert.equal(status, 'ready');
  assert.deepEqual(applied.log, ['clear', 'crop', 'ready']);
});
