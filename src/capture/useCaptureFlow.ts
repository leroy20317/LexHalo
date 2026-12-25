import type { OcrPreference } from '../types/ui';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { consumeOverlayResult } from './overlay-result.mjs';
import {
  bindCaptureSession,
  boundSessionId,
  createCaptureBinding,
  expectCaptureRequest,
  ingestOverlayCancelled,
  ingestOverlayResult,
  matchesBoundSession,
} from './capture-session.mjs';
import { classifyOcrOutcome, consumeOcrFinished } from './ocr-finished.mjs';

export type CaptureIntent = 'translate' | 'ocr';

export type OverlayCaptureAction = 'translate' | 'ocr' | 'silent-copy' | 'formula' | 'qr';

export interface OverlayCropPayload {
  session_id: number;
  monitor_id?: number;
  data_url: string;
  width: number;
  height: number;
  x: number;
  y: number;
  action?: OverlayCaptureAction;
}

export interface OcrFinishedPayload {
  session_id: number;
  request_id: number;
  run_id?: number | null;
  intent: CaptureIntent | string;
  ok: boolean;
  class: string;
  text: string;
  error?: string | null;
}

export interface CaptureInstanceSnapshot {
  instanceId: string;
  instanceName?: string;
  instanceType?: string;
  maskedConfig?: string;
  capturedEndpoint?: string;
}

export type CaptureDeliveryPreferences = Pick<
  OcrPreference,
  'autoCopyOcrText' | 'silentOcr' | 'removeLineBreaks' | 'removeSpaces'
>;

export interface CaptureStartSnapshot extends CaptureInstanceSnapshot {
  languageId: string;
  ocrPreferences?: CaptureDeliveryPreferences;
}

export interface CaptureComplete {
  intent: CaptureIntent;
  text: string;
  crop: OverlayCropPayload;
  ocrClass: string;
  error?: string;
  languageId?: string;
  instanceId?: string;
  instanceName?: string;
  instanceType?: string;
  maskedConfig?: string;
  capturedEndpoint?: string;
  ocrPreferences?: CaptureDeliveryPreferences;
}

export const CAPTURE_SUPERSEDED_CODE = 'CAPTURE_SUPERSEDED';

export function isCaptureSupersededError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'CaptureSupersededError' || error.message === CAPTURE_SUPERSEDED_CODE)
  );
}

function captureSupersededError(): Error {
  const error = new Error(CAPTURE_SUPERSEDED_CODE);
  error.name = 'CaptureSupersededError';
  return error;
}

export interface CaptureIdentity {
  epoch: number;
  ticket: number;
  requestId: number;
  sessionId: number | null;
  ocrRunId: number;
  inflight: boolean;
  abort: boolean;
  gone: boolean;
}

export type CaptureHandlers = {
  onStarting?: () => void;
  onSelectionStarting?: () => () => boolean;
  onScanning?: (info?: { silent?: boolean }) => void;
  onComplete: (result: CaptureComplete) => void;
  onCancel: () => void;
  onError: (message: string) => void;
  onSelection?: (text: string) => void;
  onUploadRequired?: (info: {
    instanceId: string;
    intent: CaptureIntent;
    sessionId?: number;
    requestId?: number;
    runId?: number;
    snapshot?: CaptureStartSnapshot;
  }) => void;
  currentLangs?: () => string[];
  currentSnapshot?: () => CaptureStartSnapshot | undefined;
};

export type CaptureInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

export type CaptureListen = <T>(
  event: string,
  handler: (event: { payload: T }) => void,
) => Promise<() => void>;

export function createCaptureRuntime(deps: { invoke: CaptureInvoke; listen: CaptureListen }) {
  const binding = createCaptureBinding();
  let requestSeq = 0;
  let epoch = 0;
  let captureTicket = 0;
  let pendingRequestId = 0;
  let pendingRunId = 0;
  let pendingIntent: CaptureIntent = 'translate';
  let abortCapture = false;
  let pendingCrop: OverlayCropPayload | null = null;
  let inflight = false;
  let listenersGone = false;
  let lastHandlers: CaptureHandlers | null = null;
  let lastStartSnapshot: CaptureStartSnapshot | null = null;
  const snapshotsByRequest = new Map<number, CaptureStartSnapshot>();

  function rememberStartSnapshot(requestId: number, snapshot?: CaptureStartSnapshot) {
    const snap = snapshot ?? lastHandlers?.currentSnapshot?.();
    if (!snap) return;
    lastStartSnapshot = {
      ...snap,
      ocrPreferences: snap.ocrPreferences ? { ...snap.ocrPreferences } : undefined,
    };
    snapshotsByRequest.set(requestId, lastStartSnapshot);
  }

  function snapshotForRequest(
    requestId: number | null | undefined,
  ): CaptureStartSnapshot | undefined {
    const rid = Number(requestId);
    if (Number.isFinite(rid) && rid > 0 && snapshotsByRequest.has(rid)) {
      return snapshotsByRequest.get(rid);
    }
    return lastStartSnapshot ?? undefined;
  }

  function getCaptureIdentity(): CaptureIdentity {
    return {
      epoch,
      ticket: captureTicket,
      requestId: pendingRequestId,
      sessionId: boundSessionId(binding),
      ocrRunId: pendingRunId,
      inflight,
      abort: abortCapture,
      gone: listenersGone,
    };
  }

  function lastCaptureCrop(): OverlayCropPayload | null {
    return pendingCrop;
  }

  async function startCapture(
    intent: CaptureIntent,
    langs: string[] = [],
    snapshot?: CaptureStartSnapshot,
  ): Promise<void> {
    if (inflight) {
      throw new Error('已有截图任务进行中');
    }
    inflight = true;
    abortCapture = false;
    epoch += 1;
    captureTicket = epoch;
    const thisCallTicket = captureTicket;
    pendingCrop = null;
    pendingRunId = 0;
    pendingIntent = intent;
    pendingRequestId = ++requestSeq;
    const thisCallRequestId = pendingRequestId;
    expectCaptureRequest(binding, thisCallRequestId);
    rememberStartSnapshot(thisCallRequestId, snapshot);
    lastHandlers?.onStarting?.();
    try {
      await deps.invoke('capture_monitor', {
        monitorId: null,
        requestId: thisCallRequestId,
        intent,
        langs,
        ocrKind: snapshot?.instanceType ?? lastStartSnapshot?.instanceType ?? 'local-native',
        ocrInstanceId: snapshot?.instanceId ?? lastStartSnapshot?.instanceId ?? '',
        silentOcr: intent === 'ocr' && Boolean(lastStartSnapshot?.ocrPreferences?.silentOcr),
      });
      if (listenersGone || captureTicket !== thisCallTicket || abortCapture) return;
    } catch (error) {
      if (listenersGone || abortCapture) {
        return;
      }
      if (captureTicket !== thisCallTicket) {
        throw captureSupersededError();
      }
      inflight = false;
      throw error;
    }
  }

  async function cancelCapture(): Promise<void> {
    epoch += 1;
    captureTicket = epoch;
    abortCapture = true;
    inflight = false;
    pendingCrop = null;
    pendingRequestId = 0;
    pendingRunId = 0;
    await deps.invoke('cancel_capture');
  }

  async function rerecognizeLastCrop(
    langs: string[] = [],
    options?: {
      provider?: string;
      instanceId?: string;
      confirmUpload?: boolean;
      configRevision?: string;
    },
  ): Promise<OcrFinishedPayload> {
    const crop = pendingCrop;
    if (!crop) throw new Error('没有可重新识别的截图');
    pendingRunId += 1;
    const thisRun = pendingRunId;
    const ticket = captureTicket;
    const requestId = pendingRequestId;
    const sessionId = boundSessionId(binding) ?? crop.session_id;
    try {
      const payload = (await deps.invoke('recognize_image', {
        dataUrl: crop.data_url,
        langs,
        sessionId,
        requestId,
        runId: thisRun,
        provider: options?.provider ?? 'local-native',
        instanceId: options?.instanceId ?? '',
        confirmUpload: options?.confirmUpload ?? false,
        ...(options?.configRevision ? { configRevision: options.configRevision } : {}),
      })) as OcrFinishedPayload;
      const consumed = consumeOcrFinished({
        payload,
        sessionId,
        cropSessionId: crop.session_id,
        requestId,
        runId: thisRun,
        epoch: () => epoch,
        ticket,
        isGone: () => listenersGone,
        isAborted: () => abortCapture,
      });
      if (consumed.kind === 'ignored' || pendingRunId !== thisRun || captureTicket !== ticket) {
        throw new Error('识别结果已过期');
      }
      if (captureTicket === ticket && matchesBoundSession(binding, crop.session_id)) {
        inflight = false;
      }
      return consumed.payload;
    } catch (error) {
      if (
        !(error instanceof Error && error.message === '识别结果已过期') &&
        pendingRunId === thisRun &&
        captureTicket === ticket
      ) {
        inflight = false;
      }
      throw error;
    }
  }

  function attachCaptureListeners(handlers: CaptureHandlers): () => void {
    listenersGone = false;
    lastHandlers = handlers;
    const unlisten: Array<() => void> = [];
    let cancelled = false;

    void deps
      .listen<{ session_id: number; request_id: number }>('capture-session', (event) => {
        const early = bindCaptureSession(
          binding,
          event.payload.session_id,
          event.payload.request_id,
        );
        if (early.cancel) {
          epoch += 1;
          abortCapture = true;
          inflight = false;
          pendingCrop = null;
          pendingRequestId = 0;
          pendingRunId = 0;
          handlers.onCancel();
        }
        if (early.result) {
          void applyIncomingResult(early.result as OverlayCropPayload, handlers);
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten.push(fn);
      });

    void deps
      .listen<OverlayCropPayload>('overlay-result', (event) => {
        const ingested = ingestOverlayResult(binding, event.payload);
        if (ingested.kind === 'apply') {
          void applyIncomingResult(event.payload, handlers);
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten.push(fn);
      });

    void deps
      .listen<{ session_id: number; request_id: number }>('overlay-cancelled', (event) => {
        if (listenersGone || abortCapture || epoch !== captureTicket) return;
        const ingested = ingestOverlayCancelled(binding, event.payload.session_id);
        if (ingested.kind !== 'apply') return;
        const rid = Number(event.payload.request_id);
        if (Number.isFinite(rid) && rid > 0 && rid !== Number(pendingRequestId)) {
          return;
        }
        inflight = false;
        pendingCrop = null;
        pendingRequestId = 0;
        pendingRunId = 0;
        abortCapture = true;
        epoch += 1;
        handlers.onCancel();
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten.push(fn);
      });

    void deps
      .listen<OcrFinishedPayload>('ocr-finished', (event) => {
        const consumed = consumeOcrFinished({
          payload: event.payload,
          sessionId: () => boundSessionId(binding) ?? pendingCrop?.session_id ?? null,
          cropSessionId: () => pendingCrop?.session_id ?? null,
          requestId: () => pendingRequestId,
          runId: () => pendingRunId,
          epoch: () => epoch,
          ticket: captureTicket,
          isGone: () => listenersGone,
          isAborted: () => abortCapture,
        });
        if (consumed.kind === 'ignored') return;
        const crop = pendingCrop;
        if (!crop) return;
        inflight = false;
        const outcome = classifyOcrOutcome(consumed.payload);
        const intent: CaptureIntent = consumed.payload.intent === 'ocr' ? 'ocr' : 'translate';
        const snap = snapshotForRequest(consumed.payload.request_id);
        handlers.onComplete({
          intent,
          text: outcome.text,
          crop,
          ocrClass: String(consumed.payload?.class ?? ''),
          error: outcome.error ?? undefined,
          languageId: snap?.languageId,
          instanceId: snap?.instanceId,
          instanceName: snap?.instanceName,
          instanceType: snap?.instanceType,
          maskedConfig: snap?.maskedConfig,
          capturedEndpoint: snap?.capturedEndpoint,
          ocrPreferences: snap?.ocrPreferences,
        });
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten.push(fn);
      });

    void deps
      .listen<{
        sessionId?: number;
        requestId?: number;
        runId?: number;
        instanceId?: string;
        intent?: string;
      }>('ocr-upload-required', (event) => {
        const consumed = consumeOcrFinished({
          payload: {
            session_id: event.payload.sessionId,
            request_id: event.payload.requestId,
            run_id: event.payload.runId ?? 1,
            class: 'ok',
            text: '',
            intent: event.payload.intent,
          },
          sessionId: () => boundSessionId(binding) ?? pendingCrop?.session_id ?? null,
          cropSessionId: () => pendingCrop?.session_id ?? null,
          requestId: () => pendingRequestId,
          runId: () => pendingRunId || 1,
          epoch: () => epoch,
          ticket: captureTicket,
          isGone: () => listenersGone,
          isAborted: () => abortCapture,
        });
        if (consumed.kind !== 'apply') return;
        handlers.onUploadRequired?.({
          instanceId: event.payload.instanceId ?? '',
          intent: event.payload.intent === 'ocr' ? 'ocr' : 'translate',
          sessionId: event.payload.sessionId,
          requestId: event.payload.requestId,
          runId: event.payload.runId ?? 1,
          snapshot: snapshotForRequest(event.payload.requestId),
        });
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten.push(fn);
      });

    void deps
      .listen<{ intent: CaptureIntent; silentOcr?: boolean; autoCopy?: boolean }>(
        'capture-hotkey',
        (event) => {
          let snapshot = handlers.currentSnapshot?.();
          if (handlers.currentSnapshot && !snapshot) {
            handlers.onError('当前没有可用的 OCR 执行者');
            return;
          }
          if (
            snapshot &&
            (event.payload?.silentOcr !== undefined || event.payload?.autoCopy !== undefined)
          ) {
            snapshot = {
              ...snapshot,
              ocrPreferences: {
                autoCopyOcrText:
                  event.payload.autoCopy ?? Boolean(snapshot.ocrPreferences?.autoCopyOcrText),
                silentOcr: event.payload.silentOcr ?? Boolean(snapshot.ocrPreferences?.silentOcr),
                removeLineBreaks: snapshot.ocrPreferences?.removeLineBreaks ?? false,
                removeSpaces: snapshot.ocrPreferences?.removeSpaces ?? false,
              },
            };
          }
          void startCapture(
            event.payload.intent === 'ocr' ? 'ocr' : 'translate',
            handlers.currentLangs?.() ?? [],
            snapshot,
          ).catch((error) => {
            if (listenersGone || isCaptureSupersededError(error)) return;
            handlers.onError(error instanceof Error ? error.message : String(error));
          });
        },
      )
      .then((fn) => {
        if (cancelled) fn();
        else unlisten.push(fn);
      });

    void deps
      .listen('selection-hotkey', () => {
        const isCurrent = handlers.onSelectionStarting?.() ?? (() => !listenersGone);
        void deps
          .invoke('read_selected_text')
          .then((text) => {
            if (isCurrent() && !listenersGone) handlers.onSelection?.(String(text));
          })
          .catch((error) => {
            if (!isCurrent() || listenersGone) return;
            handlers.onError(error instanceof Error ? error.message : String(error));
          });
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten.push(fn);
      });

    return () => {
      cancelled = true;
      listenersGone = true;
      unlisten.forEach((fn) => fn());
    };
  }

  async function applyIncomingResult(
    payload: OverlayCropPayload,
    handlers: CaptureHandlers,
  ): Promise<void> {
    pendingCrop = payload;
    pendingRunId = 1;
    const snap = snapshotForRequest(pendingRequestId);
    const silent =
      payload.action === 'silent-copy' ||
      (payload.action !== 'translate' &&
        payload.action !== 'ocr' &&
        payload.action !== 'formula' &&
        payload.action !== 'qr' &&
        pendingIntent === 'ocr' &&
        Boolean(snap?.ocrPreferences?.silentOcr));
    await consumeOverlayResult(
      {
        payload,
        sessionId: () => boundSessionId(binding),
        epoch: () => epoch,
        ticket: epoch,
        isGone: () => listenersGone,
        isAborted: () => abortCapture,
      },
      {
        setError: (message: string) => handlers.onError(message),
        setPhase: (next: string) => {
          if (next === 'ready') handlers.onScanning?.({ silent });
        },
        clearCrop: () => {
          pendingCrop = null;
        },
        createObjectURL: () => payload.data_url,
        setCropUrl: () => undefined,
        setCrop: () => {
          pendingCrop = payload;
          pendingRunId = 1;
        },
      },
    );
  }

  return {
    startCapture,
    cancelCapture,
    rerecognizeLastCrop,
    attachCaptureListeners,
    getCaptureIdentity,
    lastCaptureCrop,
  };
}

const defaultRuntime = createCaptureRuntime({
  invoke: (cmd, args) => invoke(cmd, args),
  listen: (event, handler) => listen(event, handler),
});

export function lastCaptureCrop(): OverlayCropPayload | null {
  return defaultRuntime.lastCaptureCrop();
}

export async function startCapture(
  intent: CaptureIntent,
  langs: string[] = [],
  snapshot?: CaptureStartSnapshot,
): Promise<void> {
  if (!isTauri()) {
    throw new Error('请在桌面应用中使用截图。浏览器预览不能采集屏幕。');
  }
  return defaultRuntime.startCapture(intent, langs, snapshot);
}

export async function readSelection(): Promise<string> {
  if (!isTauri()) {
    throw new Error('请在桌面应用中使用划词。浏览器预览不能读取其他应用的选区。');
  }
  return invoke<string>('read_selected_text');
}

export async function cancelCapture(): Promise<void> {
  return defaultRuntime.cancelCapture();
}

export async function rerecognizeLastCrop(
  langs: string[] = [],
  options?: {
    provider?: string;
    instanceId?: string;
    confirmUpload?: boolean;
    configRevision?: string;
  },
): Promise<OcrFinishedPayload> {
  return defaultRuntime.rerecognizeLastCrop(langs, options);
}

export function attachCaptureListeners(handlers: CaptureHandlers): () => void {
  if (!isTauri()) return () => undefined;
  return defaultRuntime.attachCaptureListeners(handlers);
}

export function getCaptureIdentity(): CaptureIdentity {
  return defaultRuntime.getCaptureIdentity();
}
