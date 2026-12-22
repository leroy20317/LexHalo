/** Decode overlay crops locally. Do not fetch data: URLs (blocked by connect-src). */

export const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';

export function connectSrcTokens(csp) {
  if (typeof csp !== 'string') return [];
  const match = csp
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('connect-src'));
  if (!match) return ["'self'"];
  return match.slice('connect-src'.length).trim().split(/\s+/).filter(Boolean);
}

export function cspAllowsDataUrlConnect(csp) {
  const tokens = connectSrcTokens(csp);
  return tokens.includes('data:') || tokens.includes('*');
}

export function decodePngDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
    throw new Error('裁剪结果不是 PNG data URL');
  }
  const payload = dataUrl.slice(PNG_DATA_URL_PREFIX.length);
  if (!payload) throw new Error('裁剪结果为空');
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function pngDataUrlToBlob(dataUrl) {
  return new Blob([decodePngDataUrl(dataUrl)], { type: 'image/png' });
}

export function overlayCommitStillCurrent({
  payload,
  sessionId,
  epoch,
  ticket,
  isGone,
  isAborted,
}) {
  return !(
    isGone() ||
    isAborted() ||
    epoch() !== ticket ||
    Number(payload?.session_id) !== Number(sessionId())
  );
}

export async function commitOverlayResult({
  payload,
  sessionId,
  epoch,
  ticket,
  isGone,
  isAborted,
}) {
  const reject = () =>
    !overlayCommitStillCurrent({
      payload,
      sessionId,
      epoch,
      ticket,
      isGone,
      isAborted,
    });
  if (reject()) return { status: 'ignored', payload };
  await Promise.resolve();
  if (reject()) return { status: 'ignored', payload };
  try {
    const bytes = decodePngDataUrl(payload.data_url);
    await Promise.resolve();
    if (reject()) return { status: 'ignored', payload };
    return {
      status: 'ready',
      blob: new Blob([bytes], { type: 'image/png' }),
      payload,
    };
  } catch (error) {
    await Promise.resolve();
    if (reject()) return { status: 'ignored', payload };
    return { status: 'error', error, payload };
  }
}

export function applyOverlayConsumer(result, checks, actions) {
  const payload = result.payload;
  if (result.status === 'ignored') return 'ignored';
  if (
    !overlayCommitStillCurrent({
      payload: payload ?? { session_id: checks.sessionId() },
      sessionId: checks.sessionId,
      epoch: checks.epoch,
      ticket: checks.ticket,
      isGone: checks.isGone,
      isAborted: checks.isAborted,
    })
  ) {
    return 'ignored';
  }
  if (result.status === 'error') {
    actions.setError(result.error instanceof Error ? result.error.message : '无法读取裁剪结果');
    actions.setPhase('error');
    return 'error';
  }
  if (result.status !== 'ready' || result.blob == null) return 'ignored';
  actions.clearCrop();
  const url = actions.createObjectURL(result.blob);
  actions.setCropUrl(url);
  actions.setCrop({
    url,
    blob: result.blob,
    bounds: {
      x: payload.x,
      y: payload.y,
      width: payload.width,
      height: payload.height,
    },
    width: payload.width,
    height: payload.height,
  });
  actions.setPhase('ready');
  return 'ready';
}

export async function consumeOverlayResult(input, actions) {
  const result = await commitOverlayResult(input);
  return applyOverlayConsumer(result, input, actions);
}
