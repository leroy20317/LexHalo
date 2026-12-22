/** Shared OCR-finished gate. Do not apply stale A onto B, and never release a new task on ignore. */

function readMaybeNumber(value) {
  if (typeof value === 'function') value = value();
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function readPositive(value) {
  const n = readMaybeNumber(value);
  if (n == null || n <= 0) return null;
  return n;
}

function payloadRunMatches(payload, currentRun) {
  if (!Number.isFinite(currentRun) || currentRun <= 0) return false;
  if (payload == null || payload.run_id == null || payload.run_id === '') {
    return currentRun === 1;
  }
  return Number(payload.run_id) === currentRun;
}

export function ocrFinishedStillCurrent(input) {
  const { payload, sessionId, requestId, runId, epoch, ticket, isGone, isAborted, cropSessionId } =
    input ?? {};
  if (typeof isGone === 'function' && isGone()) return false;
  if (typeof isAborted === 'function' && isAborted()) return false;
  if (typeof epoch === 'function' && typeof ticket === 'number' && epoch() !== ticket) {
    return false;
  }

  const expectedSession = readMaybeNumber(sessionId);
  if (expectedSession == null || Number(payload?.session_id) !== expectedSession) return false;

  if (cropSessionId !== undefined) {
    const cropSession = readMaybeNumber(cropSessionId);
    if (cropSession == null || Number(payload?.session_id) !== cropSession) return false;
  }

  const expectedRequest = readPositive(requestId);
  if (expectedRequest == null || Number(payload?.request_id) !== expectedRequest) return false;

  const currentRun = readPositive(runId);
  if (currentRun == null || !payloadRunMatches(payload, currentRun)) return false;

  return true;
}

export function consumeOcrFinished(input) {
  if (!ocrFinishedStillCurrent(input)) {
    return { kind: 'ignored', payload: input?.payload };
  }
  return { kind: 'apply', payload: input.payload };
}

export function classifyOcrOutcome(payload) {
  const className = String(payload?.class ?? '');
  const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
  const error =
    typeof payload?.error === 'string' && payload.error.trim() ? payload.error.trim() : null;
  if (className === 'cancelled' || error === 'ocr-cancelled') {
    return { kind: 'cancelled', text: '', error: error ?? '已取消识别' };
  }
  if (className === 'no_text' && !error) {
    return { kind: 'empty', text: '', error: null };
  }
  if (className === 'ok' && text) {
    return { kind: 'success', text, error: null };
  }
  if (
    error ||
    className === 'error' ||
    className === 'unsupported' ||
    className === 'language_unsupported' ||
    className === 'system'
  ) {
    return { kind: 'failed', text: '', error: error ?? '识别失败' };
  }
  if (!text) {
    return { kind: 'empty', text: '', error: null };
  }
  return { kind: 'success', text, error: null };
}
