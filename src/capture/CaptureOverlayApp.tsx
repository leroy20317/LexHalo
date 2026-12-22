import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import Screenshots from 'react-screenshots';
import 'react-screenshots/lib/style.css';
import { invoke } from '@tauri-apps/api/core';
import { computeActionBarPosition, sourceBounds } from './geometry.mjs';
import { loadOverlayFrame } from './capture-session.mjs';
import {
  acceptConfirmBounds,
  rejectEmptySelectionDoubleClick,
  watchSelectionChrome,
} from './selection.mjs';
import './overlay.css';

export type OverlayCaptureAction = 'translate' | 'ocr' | 'silent-copy' | 'formula' | 'qr';

interface Size {
  width: number;
  height: number;
}
interface Bounds extends Size {
  x: number;
  y: number;
}
interface Frame extends Size {
  url: string;
  label: string;
  monitorId?: number;
  intent?: string;
  silentOcr?: boolean;
}
interface NativeFrame {
  session_id: number;
  data_url: string;
  width: number;
  height: number;
  monitor: { name: string; id?: number };
  intent?: string;
  silent_ocr?: boolean;
}

export function confirmLabelForIntent(intent?: string, silentOcr?: boolean): string {
  if (intent === 'translate') return '截图翻译';
  if (intent === 'ocr') return silentOcr ? '静默复制' : '截图识字';
  return '确认';
}

export interface WindowSnapRect {
  windowId: number;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  zOrder: number;
}

interface OverlaySnapPayload {
  snapToWindow: boolean;
  windows: WindowSnapRect[];
}

export function hitTestWindowSnap(
  windows: WindowSnapRect[],
  normX: number,
  normY: number,
): WindowSnapRect | null {
  if (!Number.isFinite(normX) || !Number.isFinite(normY)) return null;
  for (const win of windows) {
    if (
      normX >= win.x &&
      normX <= win.x + win.width &&
      normY >= win.y &&
      normY <= win.y + win.height
    ) {
      return win;
    }
  }
  return null;
}

export function windowSnapToBounds(win: WindowSnapRect, view: Size): Bounds {
  return {
    x: Math.round(win.x * view.width),
    y: Math.round(win.y * view.height),
    width: Math.max(1, Math.round(win.width * view.width)),
    height: Math.max(1, Math.round(win.height * view.height)),
  };
}

const overlayWindow = window as Window & {
  __LEXHALO_CAPTURE_OVERLAY?: boolean;
  __LEXHALO_CAPTURE_SESSION?: number;
};
export const overlayMode = Boolean(overlayWindow.__LEXHALO_CAPTURE_OVERLAY);

function overlaySessionId(): number {
  return Number(overlayWindow.__LEXHALO_CAPTURE_SESSION || 0);
}

async function loadImage(url: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

function readCanvasSelectionBounds(root: HTMLElement | null): Bounds | null {
  const selected = root?.querySelector<HTMLElement>('.screenshots-canvas');
  if (!selected) return null;
  const width = Number.parseFloat(selected.style.width);
  const height = Number.parseFloat(selected.style.height);
  if (!(width > 0 && height > 0)) return null;
  const rawTransform = getComputedStyle(selected).transform;
  let x: number;
  let y: number;
  if (rawTransform && rawTransform !== 'none' && typeof DOMMatrixReadOnly === 'function') {
    const transform = new DOMMatrixReadOnly(rawTransform);
    x = transform.m41;
    y = transform.m42;
  } else {
    x = Number.parseFloat(selected.style.left) || 0;
    y = Number.parseFloat(selected.style.top) || 0;
  }
  return { x, y, width, height };
}

export interface CaptureActionBarProps {
  bounds: Bounds;
  view: Size;
  monitorLabel?: string;
  confirmLabel?: string;
  onConfirm: () => void;
  onReselect: () => void;
  onCancel: () => void;
}

export function CaptureActionBar({
  bounds,
  view,
  monitorLabel,
  confirmLabel = '确认',
  onConfirm,
  onReselect,
  onCancel,
}: CaptureActionBarProps): ReactElement {
  const barRef = useRef<HTMLDivElement>(null);
  const [barSize, setBarSize] = useState<Size>({ width: 220, height: 40 });

  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setBarSize((prev) =>
        Math.abs(prev.width - rect.width) < 1 && Math.abs(prev.height - rect.height) < 1
          ? prev
          : { width: rect.width, height: rect.height },
      );
    }
  }, [view.width, view.height, confirmLabel]);

  const pos = computeActionBarPosition(bounds, view, barSize);
  const sizeLabel = `${Math.round(bounds.width)} × ${Math.round(bounds.height)} px${monitorLabel ? ` · ${monitorLabel}` : ''}`;

  return (
    <>
      <div
        data-testid="capture-size-badge"
        style={{
          left: Math.max(8, Math.min(bounds.x, view.width - 180)),
          top: bounds.y >= 34 ? bounds.y - 28 : Math.min(bounds.y + 8, view.height - 32),
        }}
        className="capture-size-badge"
      >
        {sizeLabel}
      </div>
      <div
        ref={barRef}
        data-testid="capture-action-bar"
        role="toolbar"
        aria-label="截图动作条"
        style={{
          left: pos.left,
          top: pos.top,
          maxWidth: pos.maxWidth,
        }}
        className="capture-action-bar"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <button type="button" className="capture-action-btn" onClick={onReselect}>
          重选
        </button>
        <button type="button" className="capture-action-btn" onClick={onCancel}>
          取消
        </button>
        <span className="capture-action-sep" aria-hidden="true" />
        <button
          type="button"
          data-testid="capture-confirm-btn"
          className="capture-action-btn capture-action-btn--primary"
          onClick={onConfirm}
        >
          <svg
            className="capture-action-icon"
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M3.2 8.4L6.5 11.6L12.8 4.6"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          {confirmLabel}
        </button>
      </div>
    </>
  );
}

export function CaptureOverlayApp(): ReactElement {
  const [frame, setFrame] = useState<Frame | null>(null);
  const [phase, setPhase] = useState<'selecting' | 'loading' | 'error'>('loading');
  const [error, setError] = useState('');
  const [dragBounds, setDragBounds] = useState<Bounds | null>(null);
  const [snappedBounds, setSnappedBounds] = useState<Bounds | null>(null);
  const selectionBounds = dragBounds ?? snappedBounds;
  const [snapWindows, setSnapWindows] = useState<WindowSnapRect[]>([]);
  const [snapEnabled, setSnapEnabled] = useState(true);
  const [hoveredSnap, setHoveredSnap] = useState<WindowSnapRect | null>(null);
  const [altSuppressed, setAltSuppressed] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);
  const isDraggingRef = useRef(false);
  const submittingRef = useRef(false);
  const [hostSize, setHostSize] = useState<Size>({
    width: window.innerWidth,
    height: window.innerHeight,
  });
  const host = useRef<HTMLDivElement>(null);
  const epoch = useRef(0);

  useLayoutEffect(() => {
    document.documentElement.classList.add('overlay-shell');
    const onResize = (): void => {
      setHostSize({ width: window.innerWidth, height: window.innerHeight });
    };
    onResize();
    window.addEventListener('resize', onResize);
    const later = window.setTimeout(onResize, 50);
    return () => {
      window.removeEventListener('resize', onResize);
      window.clearTimeout(later);
    };
  }, []);

  useLayoutEffect(() => {
    const rootEl = host.current;
    if (!rootEl) return;
    const stopChrome = watchSelectionChrome(rootEl);
    const syncBounds = (): void => {
      const next = readCanvasSelectionBounds(rootEl);
      setDragBounds((prev) => {
        if (!prev && !next) return prev;
        if (
          prev &&
          next &&
          prev.x === next.x &&
          prev.y === next.y &&
          prev.width === next.width &&
          prev.height === next.height
        ) {
          return prev;
        }
        return next;
      });
    };
    const observer = new MutationObserver(syncBounds);
    observer.observe(rootEl, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['style'],
    });
    syncBounds();
    return () => {
      observer.disconnect();
      stopChrome?.();
    };
  }, [resetKey]);

  useEffect(() => {
    const ticket = ++epoch.current;
    let gone = false;
    void loadOverlayFrame({
      invoke: (command: string, args: { sessionId: number }) => invoke<NativeFrame>(command, args),
      sessionId: overlaySessionId(),
      isGone: () => gone,
      epoch: () => epoch.current,
      ticket,
      retries: 12,
      delay: () => Promise.resolve(),
    }).then(async (result) => {
      if (result.status === 'ready') {
        await loadImage(result.frame.data_url);
        if (gone || ticket !== epoch.current) return;
        setFrame({
          url: result.frame.data_url,
          width: result.frame.width,
          height: result.frame.height,
          label: result.frame.monitor.name,
          monitorId: result.frame.monitor.id,
          intent: result.frame.intent,
          silentOcr: Boolean(result.frame.silent_ocr),
        });
        setPhase('selecting');
        void invoke<OverlaySnapPayload>('list_overlay_windows', {
          sessionId: overlaySessionId(),
        })
          .then((payload) => {
            if (gone || ticket !== epoch.current) return;
            setSnapEnabled(Boolean(payload.snapToWindow));
            setSnapWindows(Array.isArray(payload.windows) ? payload.windows : []);
          })
          .catch(() => undefined);
      } else if (result.status === 'error') {
        if (gone || ticket !== epoch.current) return;
        setError(String(result.error));
        setPhase('error');
      }
    });
    return () => {
      gone = true;
    };
  }, []);

  const view = { width: hostSize.width, height: hostSize.height };

  const finish = async (bounds: Bounds, action?: OverlayCaptureAction): Promise<void> => {
    if (!frame || submittingRef.current) return;
    submittingRef.current = true;
    const ticket = ++epoch.current;
    try {
      const rect = sourceBounds(bounds, view, frame);
      if (ticket !== epoch.current) {
        submittingRef.current = false;
        return;
      }
      await invoke('overlay_ok', {
        crop: {
          session_id: overlaySessionId(),
          data_url: '',
          width: rect.width,
          height: rect.height,
          x: rect.x,
          y: rect.y,
          monitor_id: frame.monitorId,
          ...(action ? { action } : {}),
        },
      });
    } catch (cause) {
      submittingRef.current = false;
      if (ticket !== epoch.current) return;
      setError(cause instanceof Error ? cause.message : '裁剪失败');
      setPhase('error');
    }
  };

  const cancel = (): void => {
    submittingRef.current = false;
    epoch.current += 1;
    void invoke('overlay_cancel', { sessionId: overlaySessionId() });
  };

  useLayoutEffect(() => {
    if (phase === 'loading') return;
    let frameId = 0;
    let nestedId = 0;
    frameId = window.requestAnimationFrame(() => {
      nestedId = window.requestAnimationFrame(() => {
        void invoke('overlay_ready', { sessionId: overlaySessionId() }).catch(() => undefined);
      });
    });
    return () => {
      window.cancelAnimationFrame(frameId);
      window.cancelAnimationFrame(nestedId);
    };
  }, [phase, frame]);

  const keyHandlerRef = useRef<{
    phase: 'selecting' | 'loading' | 'error';
    frame: Frame | null;
    selectionBounds: Bounds | null;
    finish: (bounds: Bounds, action?: OverlayCaptureAction) => Promise<void>;
    cancel: () => void;
  }>({ phase, frame, selectionBounds, finish, cancel });
  useLayoutEffect(() => {
    keyHandlerRef.current = { phase, frame, selectionBounds, finish, cancel };
  });

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key === 'Alt') {
        setAltSuppressed(true);
        setHoveredSnap(null);
        return;
      }
      const cur = keyHandlerRef.current;
      if (event.key === 'Escape') {
        event.preventDefault();
        cur.cancel();
        return;
      }
      if (event.key !== 'Enter' || cur.phase !== 'selecting' || !cur.frame) return;
      if (cur.selectionBounds && cur.selectionBounds.width > 0 && cur.selectionBounds.height > 0) {
        event.preventDefault();
        void cur.finish(cur.selectionBounds);
        return;
      }
      const selected = host.current?.querySelector<HTMLElement>('.screenshots-canvas');
      if (!selected) return;
      const width = Number.parseFloat(selected.style.width);
      const height = Number.parseFloat(selected.style.height);
      if (!(width > 0 && height > 0)) return;
      const transform = new DOMMatrixReadOnly(getComputedStyle(selected).transform);
      event.preventDefault();
      void cur.finish({ x: transform.m41, y: transform.m42, width, height });
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      if (event.key === 'Alt') {
        setAltSuppressed(false);
      }
    };
    const resetPointer = (): void => {
      pointerDownRef.current = null;
      isDraggingRef.current = false;
    };
    const onBlur = (): void => {
      resetPointer();
      setAltSuppressed(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('mouseup', resetPointer);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('mouseup', resetPointer);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  const activeSnapBounds =
    snapEnabled && !altSuppressed && !selectionBounds && hoveredSnap
      ? windowSnapToBounds(hoveredSnap, view)
      : null;

  return (
    <div className="app overlay-mode" ref={host}>
      {phase === 'selecting' && frame && (
        <div
          className={`capture-surface overlay-surface${selectionBounds ? ' has-capture-action-bar' : ''}`}
          style={{ width: view.width, height: view.height }}
          onDoubleClickCapture={rejectEmptySelectionDoubleClick}
          onMouseDownCapture={(event) => {
            if (event.button !== 0) return;
            if (
              event.target instanceof HTMLElement &&
              event.target.closest('[data-testid="capture-action-bar"]')
            ) {
              return;
            }
            pointerDownRef.current = { x: event.clientX, y: event.clientY };
            isDraggingRef.current = false;
          }}
          onMouseMoveCapture={(event) => {
            if (pointerDownRef.current) {
              const dx = Math.abs(event.clientX - pointerDownRef.current.x);
              const dy = Math.abs(event.clientY - pointerDownRef.current.y);
              if (dx > 4 || dy > 4) {
                isDraggingRef.current = true;
                if (hoveredSnap) setHoveredSnap(null);
                if (snappedBounds) setSnappedBounds(null);
              }
              return;
            }
            if (!snapEnabled || altSuppressed || selectionBounds || snapWindows.length === 0) {
              if (hoveredSnap) setHoveredSnap(null);
              return;
            }
            if (view.width <= 0 || view.height <= 0) return;
            const normX = event.clientX / view.width;
            const normY = event.clientY / view.height;
            const hit = hitTestWindowSnap(snapWindows, normX, normY);
            if (hit?.windowId !== hoveredSnap?.windowId) {
              setHoveredSnap(hit);
            }
          }}
          onMouseUpCapture={(event) => {
            if (event.button !== 0) return;
            const down = pointerDownRef.current;
            pointerDownRef.current = null;
            const wasDrag = isDraggingRef.current;
            isDraggingRef.current = false;
            if (
              down &&
              !wasDrag &&
              !selectionBounds &&
              snapEnabled &&
              !altSuppressed &&
              hoveredSnap &&
              !(event.target instanceof HTMLElement && event.target.closest('button'))
            ) {
              const snapped = windowSnapToBounds(hoveredSnap, view);
              setHoveredSnap(null);
              setSnappedBounds(snapped);
            }
          }}
        >
          <Screenshots
            key={resetKey}
            url={frame.url}
            width={view.width}
            height={view.height}
            onOk={(_blob: Blob, bounds: Bounds) => {
              if (!acceptConfirmBounds(host.current, bounds)) return;
              void finish(bounds);
            }}
            onCancel={cancel}
          />
          {activeSnapBounds ? (
            <div
              data-testid="capture-window-snap-box"
              className="capture-window-snap-box"
              style={{
                left: activeSnapBounds.x,
                top: activeSnapBounds.y,
                width: activeSnapBounds.width,
                height: activeSnapBounds.height,
              }}
            >
              {hoveredSnap?.title ? (
                <span className="capture-window-snap-title">{hoveredSnap.title}</span>
              ) : null}
            </div>
          ) : null}
          {snappedBounds && !dragBounds ? (
            <div
              data-testid="capture-window-snap-locked"
              className="capture-window-snap-box capture-window-snap-box--locked"
              style={{
                left: snappedBounds.x,
                top: snappedBounds.y,
                width: snappedBounds.width,
                height: snappedBounds.height,
              }}
            />
          ) : null}
          {selectionBounds ? (
            <CaptureActionBar
              bounds={selectionBounds}
              view={view}
              monitorLabel={frame.label}
              confirmLabel={confirmLabelForIntent(frame.intent, frame.silentOcr)}
              onConfirm={() => void finish(selectionBounds)}
              onReselect={() => {
                setDragBounds(null);
                setSnappedBounds(null);
                setHoveredSnap(null);
                setResetKey((k) => k + 1);
              }}
              onCancel={cancel}
            />
          ) : null}
          <div className="capture-hint">
            <span className="hint-dot" />
            {snapEnabled && snapWindows.length > 0
              ? '单击吸附窗口 · 拖动自由框选 · 按住 Alt 关闭吸附'
              : '拖动选择范围'}
            <span className="hint-sep" />
            <kbd>Enter</kbd>或点击确认<kbd>Esc</kbd>取消
          </div>
        </div>
      )}
      {phase === 'error' && (
        <div className="overlay-empty">
          <h1>无法开始框选</h1>
          <p>{error}</p>
          <button type="button" onClick={cancel}>
            取消
          </button>
        </div>
      )}
    </div>
  );
}
