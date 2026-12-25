import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cancelCapture,
  createCaptureRuntime,
  getCaptureIdentity,
} from '../../src/capture/useCaptureFlow.ts';

const png = 'data:image/png;base64,AQID';

function createHarness(invokeImpl, extraHandlers = {}) {
  const active = new Map();
  const captured = new Map();
  const invokes = [];
  const io = {
    invoke: async (cmd, args) => {
      invokes.push({ cmd, args });
      if (typeof invokeImpl === 'function') return invokeImpl(cmd, args, invokes);
      if (cmd === 'recognize_image') {
        return {
          session_id: args.sessionId,
          request_id: args.requestId,
          run_id: args.runId,
          intent: 'ocr',
          ok: true,
          class: 'ok',
          text: 'rerun',
        };
      }
      return undefined;
    },
    listen: async (event, handler) => {
      captured.set(event, handler);
      active.set(event, handler);
      return () => {
        if (active.get(event) === handler) active.delete(event);
      };
    },
    emit(event, payload) {
      const handler = active.get(event);
      if (handler) handler({ payload });
    },
    replay(event, payload) {
      const handler = captured.get(event);
      if (handler) handler({ payload });
    },
    invokes,
  };
  const complete = [];
  const cancel = [];
  const error = [];
  const runtime = createCaptureRuntime({
    invoke: io.invoke,
    listen: io.listen,
  });
  const detach = runtime.attachCaptureListeners({
    onComplete: (result) => complete.push(result),
    onCancel: () => cancel.push(true),
    onError: (message) => error.push(message),
    ...extraHandlers,
  });
  return { runtime, io, complete, cancel, error, detach };
}

async function waitFor(predicate, label = 'condition') {
  for (let i = 0; i < 40; i += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function bindCrop(harness, { sessionId, intent = 'ocr' }) {
  await harness.runtime.startCapture(intent);
  const identity = harness.runtime.getCaptureIdentity();
  harness.io.emit('capture-session', {
    session_id: sessionId,
    request_id: identity.requestId,
  });
  harness.io.emit('overlay-result', {
    session_id: sessionId,
    data_url: png,
    width: 2,
    height: 2,
    x: 0,
    y: 0,
  });
  await waitFor(
    () => harness.runtime.lastCaptureCrop()?.session_id === sessionId,
    `crop session ${sessionId}`,
  );
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
  return harness.runtime.getCaptureIdentity();
}

function finished(identity, text = 'OLD-A') {
  return {
    session_id: identity.sessionId,
    request_id: identity.requestId,
    run_id: identity.ocrRunId,
    intent: 'ocr',
    ok: true,
    class: 'ok',
    text,
  };
}

test('exported cancelCapture and getCaptureIdentity stay available', () => {
  assert.equal(typeof cancelCapture, 'function');
  assert.equal(typeof getCaptureIdentity, 'function');
  assert.equal(typeof getCaptureIdentity().inflight, 'boolean');
});

test('cancelCapture then stale A ocr-finished does not complete', async () => {
  const harness = createHarness();
  const a = await bindCrop(harness, { sessionId: 11 });
  await harness.runtime.cancelCapture();
  assert.equal(
    harness.io.invokes.some((item) => item.cmd === 'cancel_capture'),
    true,
  );
  assert.equal(harness.runtime.lastCaptureCrop(), null);
  assert.equal(harness.runtime.getCaptureIdentity().inflight, false);
  harness.io.emit('ocr-finished', finished(a, 'OLD-A'));
  assert.deepEqual(harness.complete, []);
});

test('stale A ocr-finished after B started does not complete or release B', async () => {
  const harness = createHarness();
  const a = await bindCrop(harness, { sessionId: 21 });
  await harness.runtime.cancelCapture();
  await harness.runtime.startCapture('translate');
  const b = harness.runtime.getCaptureIdentity();
  assert.equal(b.inflight, true);
  assert.notEqual(b.requestId, a.requestId);
  harness.io.emit('ocr-finished', finished(a, 'OLD-A'));
  assert.deepEqual(harness.complete, []);
  assert.equal(harness.runtime.getCaptureIdentity().inflight, true);
  await assert.rejects(harness.runtime.startCapture('ocr'), /已有截图任务进行中/);
});

test('queued ocr-finished after listener cleanup does not complete', async () => {
  const harness = createHarness();
  const a = await bindCrop(harness, { sessionId: 31 });
  harness.detach();
  assert.equal(harness.runtime.getCaptureIdentity().gone, true);
  harness.io.replay('ocr-finished', finished(a, 'queued'));
  assert.deepEqual(harness.complete, []);
});

test('ocr-finished applies when capture identities match', async () => {
  const harness = createHarness();
  const a = await bindCrop(harness, { sessionId: 41 });
  assert.equal(a.ocrRunId, 1);
  harness.io.emit('ocr-finished', finished(a, 'recognized'));
  assert.equal(harness.complete.length, 1);
  assert.equal(harness.complete[0].text, 'recognized');
  assert.equal(harness.complete[0].crop.session_id, 41);
  assert.equal(harness.complete[0].ocrClass, 'ok');
  assert.equal(harness.runtime.getCaptureIdentity().inflight, false);
});

test('rerecognize increments run and failed invoke does not release a newer capture', async () => {
  const harness = createHarness(async (cmd) => {
    if (cmd === 'recognize_image') throw new Error('ocr down');
    return undefined;
  });
  const a = await bindCrop(harness, { sessionId: 51 });
  harness.io.emit('ocr-finished', finished(a, 'first'));
  assert.equal(harness.complete.length, 1);
  await assert.rejects(harness.runtime.rerecognizeLastCrop(['en']), /ocr down/);
  await harness.runtime.startCapture('ocr');
  assert.equal(harness.runtime.getCaptureIdentity().inflight, true);
  await assert.rejects(harness.runtime.rerecognizeLastCrop(['en']), /没有可重新识别的截图/);
  const after = harness.runtime.getCaptureIdentity();
  assert.equal(after.inflight, true);
  assert.equal(after.ocrRunId, 0);
  await assert.rejects(harness.runtime.startCapture('ocr'), /已有截图任务进行中/);
});

test('overlay-cancelled with request_id 0 still clears inflight', async () => {
  const harness = createHarness();
  await harness.runtime.startCapture('ocr');
  const identity = harness.runtime.getCaptureIdentity();
  harness.io.emit('capture-session', {
    session_id: 61,
    request_id: identity.requestId,
  });
  harness.io.emit('overlay-cancelled', {
    session_id: 61,
    request_id: 0,
  });
  assert.equal(harness.cancel.length, 1);
  assert.equal(harness.runtime.getCaptureIdentity().inflight, false);
  await harness.runtime.startCapture('ocr');
  assert.equal(harness.runtime.getCaptureIdentity().inflight, true);
});

test('capture-hotkey uses currentLangs and currentSnapshot for the real OCR snapshot', async () => {
  const harness = createHarness(undefined, {
    currentLangs: () => ['ja-JP'],
    currentSnapshot: () => ({ languageId: 'ja', instanceId: 'local-native' }),
  });
  await Promise.resolve();
  await Promise.resolve();
  harness.io.emit('capture-hotkey', { intent: 'ocr' });
  await waitFor(
    () => harness.io.invokes.some((item) => item.cmd === 'capture_monitor'),
    'hotkey capture_monitor',
  );
  const call = harness.io.invokes.find((item) => item.cmd === 'capture_monitor');
  assert.deepEqual(call.args.langs, ['ja-JP']);
  const identity = harness.runtime.getCaptureIdentity();
  harness.io.emit('capture-session', {
    session_id: 91,
    request_id: identity.requestId,
  });
  harness.io.emit('overlay-result', {
    session_id: 91,
    data_url: png,
    width: 2,
    height: 2,
    x: 0,
    y: 0,
  });
  await waitFor(() => harness.runtime.lastCaptureCrop()?.session_id === 91, 'hotkey crop');
  harness.io.emit('ocr-finished', {
    session_id: 91,
    request_id: identity.requestId,
    run_id: 1,
    intent: 'ocr',
    ok: true,
    class: 'ok',
    text: 'HOTKEY-JA',
  });
  await waitFor(() => harness.complete.length === 1, 'hotkey complete');
  assert.equal(harness.complete[0].languageId, 'ja');
  assert.equal(harness.complete[0].instanceId, 'local-native');
});

test('stale A capture_monitor reject does not clear B inflight', async () => {
  let rejectA;
  const harness = createHarness(async (cmd) => {
    if (cmd === 'capture_monitor') {
      if (!rejectA) {
        await new Promise((_, reject) => {
          rejectA = reject;
        });
      }
      return undefined;
    }
    return undefined;
  });
  const startA = harness.runtime.startCapture('ocr');
  await waitFor(() => harness.runtime.getCaptureIdentity().inflight === true, 'A inflight');
  await harness.runtime.cancelCapture();
  const startB = harness.runtime.startCapture('translate');
  await waitFor(() => harness.runtime.getCaptureIdentity().inflight === true, 'B inflight');
  rejectA(new Error('monitor-failed'));
  await startA.catch(() => undefined);
  assert.equal(harness.runtime.getCaptureIdentity().inflight, true);
  await assert.rejects(harness.runtime.startCapture('ocr'), /已有截图任务进行中/);
  assert.deepEqual(harness.error, []);
  await startB;
});

test('stale rerecognize run2 does not roll run3 backward', async () => {
  const recognize = [];
  const harness = createHarness(async (cmd, args) => {
    if (cmd === 'recognize_image') {
      return new Promise((resolve, reject) => {
        recognize.push({ args, resolve, reject });
      });
    }
    return undefined;
  });
  const a = await bindCrop(harness, { sessionId: 81 });
  harness.io.emit('ocr-finished', finished(a, 'first'));
  assert.equal(harness.complete.length, 1);

  const run2 = harness.runtime.rerecognizeLastCrop(['en']);
  await waitFor(() => harness.runtime.getCaptureIdentity().ocrRunId === 2, 'run2 started');
  const run3 = harness.runtime.rerecognizeLastCrop(['ja']);
  await waitFor(() => harness.runtime.getCaptureIdentity().ocrRunId === 3, 'run3 started');
  assert.equal(recognize.length, 2);
  assert.equal(recognize[0].args.runId, 2);
  assert.equal(recognize[1].args.runId, 3);

  recognize[0].reject(new Error('ocr-cancelled'));
  await assert.rejects(run2, /ocr-cancelled|识别结果已过期/);
  assert.equal(harness.runtime.getCaptureIdentity().ocrRunId, 3);

  recognize[1].resolve({
    session_id: a.sessionId,
    request_id: a.requestId,
    run_id: 3,
    intent: 'ocr',
    ok: true,
    class: 'ok',
    text: 'RUN3',
  });
  const result = await run3;
  assert.equal(result.text, 'RUN3');
  assert.equal(harness.runtime.getCaptureIdentity().ocrRunId, 3);
  assert.equal(harness.complete.at(-1)?.text, 'first');
});

test('stale rerecognize success does not apply or roll a newer run', async () => {
  const recognize = [];
  const harness = createHarness(async (cmd) => {
    if (cmd === 'recognize_image') {
      return new Promise((resolve, reject) => {
        recognize.push({ resolve, reject });
      });
    }
    return undefined;
  });
  const a = await bindCrop(harness, { sessionId: 82 });
  harness.io.emit('ocr-finished', finished(a, 'first'));
  const run2 = harness.runtime.rerecognizeLastCrop(['en']);
  await waitFor(() => harness.runtime.getCaptureIdentity().ocrRunId === 2, 'run2 started');
  const run3 = harness.runtime.rerecognizeLastCrop(['ja']);
  await waitFor(() => harness.runtime.getCaptureIdentity().ocrRunId === 3, 'run3 started');
  recognize[0].resolve({
    session_id: a.sessionId,
    request_id: a.requestId,
    run_id: 2,
    intent: 'ocr',
    ok: true,
    class: 'ok',
    text: 'STALE-2',
  });
  await assert.rejects(run2, /识别结果已过期/);
  assert.equal(harness.runtime.getCaptureIdentity().ocrRunId, 3);
  recognize[1].resolve({
    session_id: a.sessionId,
    request_id: a.requestId,
    run_id: 3,
    intent: 'ocr',
    ok: true,
    class: 'ok',
    text: 'RUN3',
  });
  assert.equal((await run3).text, 'RUN3');
  assert.equal(harness.runtime.getCaptureIdentity().ocrRunId, 3);
});

test('hotkey stale start error does not notify the current UI', async () => {
  let rejectA;
  const harness = createHarness(async (cmd) => {
    if (cmd === 'capture_monitor') {
      if (!rejectA) {
        await new Promise((_, reject) => {
          rejectA = reject;
        });
      }
      return undefined;
    }
    return undefined;
  });
  await Promise.resolve();
  await Promise.resolve();
  harness.io.emit('capture-hotkey', { intent: 'ocr' });
  await waitFor(() => harness.runtime.getCaptureIdentity().inflight === true, 'hotkey A inflight');
  await harness.runtime.cancelCapture();
  await harness.runtime.startCapture('translate');
  rejectA(new Error('monitor-failed'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(harness.error, []);
  assert.equal(harness.runtime.getCaptureIdentity().inflight, true);
});

test('gone stale start error does not complete', async () => {
  let rejectStart;
  const harness = createHarness(async (cmd) => {
    if (cmd === 'capture_monitor') {
      await new Promise((_, reject) => {
        rejectStart = reject;
      });
    }
    return undefined;
  });
  const startA = harness.runtime.startCapture('ocr');
  await waitFor(() => harness.runtime.getCaptureIdentity().inflight === true, 'start inflight');
  harness.detach();
  assert.equal(harness.runtime.getCaptureIdentity().gone, true);
  rejectStart(new Error('monitor-failed'));
  await startA.catch(() => undefined);
  assert.deepEqual(harness.complete, []);
  assert.deepEqual(harness.error, []);
});

test('cancel without B keeps late monitor error silent', async () => {
  let rejectA;
  const harness = createHarness(async (cmd) => {
    if (cmd === 'capture_monitor') {
      await new Promise((_, reject) => {
        rejectA = reject;
      });
    }
    return undefined;
  });
  const startA = harness.runtime.startCapture('ocr');
  await waitFor(() => harness.runtime.getCaptureIdentity().inflight === true, 'A inflight');
  await harness.runtime.cancelCapture();
  rejectA(new Error('OLD-A monitor failed'));
  await startA.catch(() => undefined);
  assert.deepEqual(harness.error, []);
  assert.deepEqual(harness.complete, []);
  assert.equal(harness.runtime.getCaptureIdentity().inflight, false);
});

test('cancel-only late hotkey monitor error does not notify', async () => {
  let rejectA;
  const harness = createHarness(async (cmd) => {
    if (cmd === 'capture_monitor') {
      await new Promise((_, reject) => {
        rejectA = reject;
      });
    }
    return undefined;
  });
  await Promise.resolve();
  await Promise.resolve();
  harness.io.emit('capture-hotkey', { intent: 'ocr' });
  await waitFor(() => harness.runtime.getCaptureIdentity().inflight === true, 'hotkey A inflight');
  await harness.runtime.cancelCapture();
  rejectA(new Error('OLD-A monitor failed'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(harness.error, []);
  assert.equal(harness.runtime.getCaptureIdentity().inflight, false);
});

test('failed current run stays monotonic and is not reused', async () => {
  const runIds = [];
  const harness = createHarness(async (cmd, args) => {
    if (cmd === 'recognize_image') {
      runIds.push(args.runId);
      throw new Error('ocr down');
    }
    return undefined;
  });
  const a = await bindCrop(harness, { sessionId: 83 });
  harness.io.emit('ocr-finished', finished(a, 'first'));
  await assert.rejects(harness.runtime.rerecognizeLastCrop(['en']), /ocr down/);
  assert.equal(harness.runtime.getCaptureIdentity().ocrRunId, 2);
  await assert.rejects(harness.runtime.rerecognizeLastCrop(['ja']), /ocr down/);
  assert.deepEqual(runIds, [2, 3]);
  assert.equal(harness.runtime.getCaptureIdentity().ocrRunId, 3);
});

test('ocr-finished during crop decode still completes', async () => {
  const harness = createHarness();
  await harness.runtime.startCapture('ocr');
  const identity = harness.runtime.getCaptureIdentity();
  harness.io.emit('capture-session', {
    session_id: 71,
    request_id: identity.requestId,
  });
  harness.io.emit('overlay-result', {
    session_id: 71,
    data_url: png,
    width: 2,
    height: 2,
    x: 0,
    y: 0,
  });
  harness.io.emit('ocr-finished', {
    session_id: 71,
    request_id: identity.requestId,
    run_id: 1,
    intent: 'ocr',
    ok: true,
    class: 'ok',
    text: 'FAST-OCR',
  });
  await waitFor(() => harness.complete.length === 1, 'fast ocr complete');
  assert.equal(harness.complete[0].text, 'FAST-OCR');
  assert.equal(harness.runtime.getCaptureIdentity().inflight, false);
});

test('upload-required keeps inflight and drops stale session', async () => {
  const uploads = [];
  const harness = createHarness(undefined, {
    onUploadRequired: (info) => uploads.push(info),
  });
  await bindCrop(harness, { sessionId: 81, intent: 'translate' });
  const identity = harness.runtime.getCaptureIdentity();
  harness.io.emit('ocr-upload-required', {
    sessionId: 81,
    requestId: identity.requestId,
    runId: 1,
    instanceId: 'cloud-1',
    intent: 'translate',
  });
  await waitFor(() => uploads.length === 1, 'current upload');
  assert.equal(uploads[0].instanceId, 'cloud-1');
  assert.equal(uploads[0].sessionId, 81);
  assert.equal(harness.runtime.getCaptureIdentity().inflight, true);

  harness.io.emit('ocr-upload-required', {
    sessionId: 80,
    requestId: identity.requestId - 1,
    runId: 1,
    instanceId: 'stale',
    intent: 'translate',
  });
  assert.equal(uploads.length, 1);
  assert.equal(harness.runtime.getCaptureIdentity().inflight, true);
  harness.detach();
});

test('rejecting a capture retires inflight so the next start can run', async () => {
  const harness = createHarness();
  await harness.runtime.startCapture('ocr');
  assert.equal(harness.runtime.getCaptureIdentity().inflight, true);
  await harness.runtime.cancelCapture();
  assert.equal(harness.runtime.getCaptureIdentity().inflight, false);
  assert.equal(
    harness.io.invokes.some((item) => item.cmd === 'cancel_capture'),
    true,
  );
  await harness.runtime.startCapture('ocr');
  assert.equal(harness.runtime.getCaptureIdentity().inflight, true);
  harness.detach();
});

test('rerecognize forwards confirmUpload to recognize_image', async () => {
  const harness = createHarness();
  await bindCrop(harness, { sessionId: 91, intent: 'ocr' });
  await harness.runtime.rerecognizeLastCrop(['zh-Hans'], {
    provider: 'tencent-cloud',
    instanceId: 'cloud-1',
    confirmUpload: true,
  });
  const recognize = harness.io.invokes.find((item) => item.cmd === 'recognize_image');
  assert.equal(recognize.args.confirmUpload, true);
  assert.equal(recognize.args.instanceId, 'cloud-1');
  assert.equal(recognize.args.provider, 'tencent-cloud');
  harness.detach();
});

test('onScanning reports silent=false for translate and silent=true for silent ocr', async () => {
  const translateEvents = [];
  const translateHarness = createHarness(undefined, {
    onScanning: (info) => translateEvents.push(info),
  });
  await bindCrop(translateHarness, { sessionId: 101, intent: 'translate' });
  await waitFor(() => translateEvents.length === 1, 'translate onScanning');
  assert.deepEqual(translateEvents[0], { silent: false });
  translateHarness.detach();

  const silentEvents = [];
  const silentHarness = createHarness(undefined, {
    onScanning: (info) => silentEvents.push(info),
  });
  await silentHarness.runtime.startCapture('ocr', [], {
    languageId: 'zh-en',
    instanceId: 'local-1',
    ocrPreferences: {
      autoCopyOcrText: true,
      silentOcr: true,
      removeLineBreaks: false,
      removeSpaces: false,
    },
  });
  const identity = silentHarness.runtime.getCaptureIdentity();
  silentHarness.io.emit('capture-session', {
    session_id: 102,
    request_id: identity.requestId,
  });
  silentHarness.io.emit('overlay-result', {
    session_id: 102,
    data_url: png,
    width: 2,
    height: 2,
    x: 0,
    y: 0,
  });
  await waitFor(() => silentEvents.length === 1, 'silent ocr onScanning');
  assert.deepEqual(silentEvents[0], { silent: true });
  silentHarness.detach();
});
