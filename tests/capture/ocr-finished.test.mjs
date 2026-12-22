import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyOcrOutcome,
  consumeOcrFinished,
  ocrFinishedStillCurrent,
} from '../../src/capture/ocr-finished.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

function current(overrides = {}) {
  const state = {
    session: 4,
    request: 7,
    run: 1,
    epoch: 3,
    ticket: 3,
    gone: false,
    abort: false,
    crop: 4,
    ...overrides,
  };
  return {
    state,
    input: {
      payload: {
        session_id: 4,
        request_id: 7,
        run_id: 1,
        intent: 'ocr',
        ok: true,
        class: 'ok',
        text: 'hello',
      },
      sessionId: () => state.session,
      requestId: () => state.request,
      runId: () => state.run,
      epoch: () => state.epoch,
      ticket: state.ticket,
      isGone: () => state.gone,
      isAborted: () => state.abort,
      cropSessionId: () => state.crop,
    },
  };
}

test('useCaptureFlow consumes the shared ocr-finished gate before releasing inflight', () => {
  const source = readFileSync(join(root, 'src/capture/useCaptureFlow.ts'), 'utf8');
  assert.match(source, /consumeOcrFinished/);
  assert.match(source, /createCaptureRuntime/);
  assert.match(source, /ocrRunId/);
  assert.doesNotMatch(
    source,
    /listen<OcrFinishedPayload>\('ocr-finished', \(event\) => \{\s*const crop = pendingCrop;\s*inflight = false;/,
  );
});

test('matching identities apply and stale fields are ignored', () => {
  const { input, state } = current();
  assert.equal(ocrFinishedStillCurrent(input), true);
  assert.equal(consumeOcrFinished(input).kind, 'apply');

  state.gone = true;
  assert.equal(consumeOcrFinished(input).kind, 'ignored');
  state.gone = false;

  state.abort = true;
  assert.equal(consumeOcrFinished(input).kind, 'ignored');
  state.abort = false;

  state.epoch = 4;
  assert.equal(consumeOcrFinished(input).kind, 'ignored');
  state.epoch = 3;

  state.session = 9;
  assert.equal(consumeOcrFinished(input).kind, 'ignored');
  state.session = 4;

  state.crop = 9;
  assert.equal(consumeOcrFinished(input).kind, 'ignored');
  state.crop = 4;

  state.request = 1;
  assert.equal(consumeOcrFinished(input).kind, 'ignored');
  state.request = 7;

  state.run = 2;
  assert.equal(consumeOcrFinished(input).kind, 'ignored');
  state.run = 1;

  assert.equal(consumeOcrFinished(input).kind, 'apply');
});

test('missing run_id matches only the first automatic run, never a cancelled 0', () => {
  const { input, state } = current();
  delete input.payload.run_id;
  state.run = 2;
  assert.equal(consumeOcrFinished(input).kind, 'ignored');

  state.run = 0;
  assert.equal(consumeOcrFinished(input).kind, 'ignored');

  state.run = 1;
  assert.equal(consumeOcrFinished(input).kind, 'apply');
});

test('cancelled identities with request/run 0 never apply', () => {
  const { input, state } = current();
  state.request = 0;
  assert.equal(consumeOcrFinished(input).kind, 'ignored');
  state.request = 7;
  state.run = 0;
  assert.equal(consumeOcrFinished(input).kind, 'ignored');
});

test('classifyOcrOutcome keeps empty text out of failure copy', () => {
  assert.equal(classifyOcrOutcome({ class: 'no_text', text: '' }).kind, 'empty');
  assert.equal(classifyOcrOutcome({ class: 'ok', text: 'done' }).kind, 'success');
  assert.equal(classifyOcrOutcome({ class: 'error', text: '', error: 'boom' }).kind, 'failed');
});
