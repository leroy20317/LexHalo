/** Exact session binding for overlay events. Unbound is null, never a 0 wildcard. */

export function createCaptureBinding() {
  return {
    boundId: null,
    expectedRequest: null,
    stashedResult: null,
    stashedCancel: null,
  };
}

export function resetBinding(binding) {
  binding.boundId = null;
  binding.expectedRequest = null;
  binding.stashedResult = null;
  binding.stashedCancel = null;
}

export function expectCaptureRequest(binding, requestId) {
  const id = Number(requestId);
  resetBinding(binding);
  binding.expectedRequest = Number.isFinite(id) && id > 0 ? id : null;
}

export function boundSessionId(binding) {
  return binding.boundId;
}

export function matchesBoundSession(binding, sessionId) {
  if (binding.boundId == null) return false;
  return Number(binding.boundId) === Number(sessionId);
}

export function bindCaptureSession(binding, sessionId, requestId) {
  const id = Number(sessionId);
  const request = Number(requestId);
  if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(request) || request <= 0) {
    return { result: null, cancel: false, ignored: true };
  }
  if (binding.boundId != null) {
    if (Number(binding.boundId) !== id) {
      return { result: null, cancel: false, ignored: true };
    }
  } else if (binding.expectedRequest == null || Number(binding.expectedRequest) !== request) {
    return { result: null, cancel: false, ignored: true };
  } else {
    binding.boundId = id;
  }
  let result = null;
  let cancel = false;
  if (binding.stashedResult && matchesBoundSession(binding, binding.stashedResult.session_id)) {
    result = binding.stashedResult;
  }
  binding.stashedResult = null;
  if (binding.stashedCancel != null && matchesBoundSession(binding, binding.stashedCancel)) {
    cancel = true;
  }
  binding.stashedCancel = null;
  return { result, cancel, ignored: false };
}

export function ingestOverlayResult(binding, payload) {
  if (binding.boundId == null) {
    binding.stashedResult = payload;
    return { kind: 'stashed' };
  }
  if (!matchesBoundSession(binding, payload?.session_id)) {
    return { kind: 'ignored' };
  }
  return { kind: 'apply', payload };
}

export function ingestOverlayCancelled(binding, sessionId) {
  if (binding.boundId == null) {
    binding.stashedCancel = sessionId;
    return { kind: 'stashed' };
  }
  if (!matchesBoundSession(binding, sessionId)) {
    return { kind: 'ignored' };
  }
  return { kind: 'apply' };
}

export async function loadOverlayFrame({
  invoke,
  sessionId,
  isGone,
  epoch,
  ticket,
  retries = 8,
  delay = () => Promise.resolve(),
}) {
  let lastError;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    if (isGone() || epoch() !== ticket) return { status: 'ignored' };
    try {
      const frame = await invoke('overlay_frame', { sessionId });
      if (isGone() || epoch() !== ticket) return { status: 'ignored' };
      return { status: 'ready', frame };
    } catch (error) {
      lastError = error;
      await delay();
    }
  }
  if (isGone() || epoch() !== ticket) return { status: 'ignored' };
  return { status: 'error', error: lastError };
}
