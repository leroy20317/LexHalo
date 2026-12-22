import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Copy, Eye, Languages, X } from 'lucide-react';

export interface PinnedImagePayload {
  originalDataUrl: string;
  translatedDataUrl?: string | null;
  translatedText: string;
  sourceText: string;
  width: number;
  height: number;
}

const pinWindow = window as Window & { __LEXHALO_PIN_ID?: string };

export function clampPinZoom(next: number): number {
  if (!Number.isFinite(next)) return 1;
  return Math.min(3, Math.max(0.25, Math.round(next * 100) / 100));
}

export function clampPinOpacity(next: number): number {
  if (!Number.isFinite(next)) return 1;
  return Math.min(1, Math.max(0.3, Math.round(next * 100) / 100));
}

export function PinnedImageApp({ initialPayload }: { initialPayload?: PinnedImagePayload }) {
  const [payload, setPayload] = useState<PinnedImagePayload | null>(initialPayload ?? null);
  const [error, setError] = useState<string | null>(null);
  const [showTranslated, setShowTranslated] = useState(Boolean(initialPayload?.translatedDataUrl));
  const [zoom, setZoom] = useState(1);
  const [opacity, setOpacity] = useState(1);
  const [notice, setNotice] = useState<string | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);

  const pinId = pinWindow.__LEXHALO_PIN_ID ?? '';

  useEffect(() => {
    if (initialPayload || !pinId) return;
    let active = true;
    invoke<PinnedImagePayload>('get_pinned_image', { pinId })
      .then((data) => {
        if (!active) return;
        setPayload(data);
        setShowTranslated(Boolean(data.translatedDataUrl));
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [initialPayload, pinId]);

  const handleClose = useCallback(() => {
    if (pinId) {
      void invoke('close_pinned_image', { pinId }).catch(() => {
        void getCurrentWindow()
          .close()
          .catch(() => undefined);
      });
    } else {
      void getCurrentWindow()
        .close()
        .catch(() => undefined);
    }
  }, [pinId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleClose]);

  const flashNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice((cur) => (cur === msg ? null : cur)), 1500);
  };

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const delta = event.deltaY < 0 ? 0.1 : -0.1;
      setZoom((prev) => clampPinZoom(prev + delta));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const activeImageUrl =
    showTranslated && payload?.translatedDataUrl
      ? payload.translatedDataUrl
      : (payload?.originalDataUrl ?? '');

  const handleCopyImage = async () => {
    if (!activeImageUrl) return;
    try {
      await invoke('copy_png_image', { dataUrl: activeImageUrl });
      flashNotice('已复制图片');
    } catch {
      flashNotice('复制图片失败');
    }
  };

  const handleCopyText = async () => {
    const text = (
      showTranslated ? payload?.translatedText || payload?.sourceText : payload?.sourceText
    )?.trim();
    if (!text) return;
    try {
      await invoke('write_clipboard_text', { text });
      flashNotice('已复制文本');
    } catch {
      await navigator.clipboard?.writeText(text).catch(() => undefined);
      flashNotice('已复制文本');
    }
  };

  const startDrag = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.detail !== 1) return;
    try {
      void getCurrentWindow().startDragging();
    } catch {
      // ignore in non-tauri test environment
    }
  };

  if (error) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2 rounded-xl border border-hairline bg-surface p-4 text-xs text-ink">
        <span>{error}</span>
        <button
          type="button"
          onClick={handleClose}
          className="rounded-md bg-accent px-3 py-1 text-accent-fg"
        >
          关闭
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="pinned-image-window"
      style={{ opacity }}
      className="flex h-full w-full flex-col overflow-hidden rounded-xl border border-hairline bg-surface text-ink shadow-xl select-none"
    >
      <div
        onMouseDown={startDrag}
        className="flex h-9 shrink-0 cursor-move items-center justify-between gap-2 border-b border-hairline bg-subtle px-2.5 text-[11px]"
      >
        <div className="flex items-center gap-1.5" onMouseDown={(e) => e.stopPropagation()}>
          {payload?.translatedDataUrl ? (
            <button
              type="button"
              onClick={() => setShowTranslated((prev) => !prev)}
              className="inline-flex items-center gap-1 rounded-md border border-hairline bg-surface px-2 py-0.5 font-medium text-ink hover:bg-subtle"
              title="切换原文 / 译文覆盖"
            >
              {showTranslated ? <Languages className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
              {showTranslated ? '译文覆盖' : '原图'}
            </button>
          ) : (
            <span className="font-medium text-ink-secondary">贴图预览</span>
          )}
          <span className="font-mono text-ink-muted tabular-nums">{Math.round(zoom * 100)}%</span>
          {notice ? <span className="text-accent">{notice}</span> : null}
        </div>

        <div className="flex items-center gap-1.5" onMouseDown={(e) => e.stopPropagation()}>
          <label className="flex items-center gap-1 text-[10px] text-ink-muted" title="调节透明度">
            <span>透明</span>
            <input
              aria-label="贴图透明度"
              type="range"
              min={30}
              max={100}
              value={Math.round(opacity * 100)}
              onChange={(e) => setOpacity(clampPinOpacity(Number(e.target.value) / 100))}
              className="h-1 w-14 accent-accent"
            />
          </label>
          <button
            type="button"
            onClick={() => void handleCopyImage()}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-ink-secondary hover:bg-surface hover:text-ink"
            title="复制当前图片"
          >
            <Copy className="h-3 w-3" />图
          </button>
          {payload?.translatedText || payload?.sourceText ? (
            <button
              type="button"
              onClick={() => void handleCopyText()}
              className="rounded px-1.5 py-0.5 text-ink-secondary hover:bg-surface hover:text-ink"
              title="复制文本"
            >
              文
            </button>
          ) : null}
          <button
            type="button"
            aria-label="关闭贴图"
            onClick={handleClose}
            className="rounded p-1 text-ink-secondary hover:bg-danger-soft hover:text-danger"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div
        ref={viewportRef}
        onDoubleClick={handleClose}
        onMouseDown={startDrag}
        className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-canvas p-1"
      >
        {activeImageUrl ? (
          <img
            src={activeImageUrl}
            alt="贴图预览"
            draggable={false}
            style={{
              transform: `scale(${zoom})`,
              transformOrigin: 'center center',
            }}
            className="max-h-full max-w-full object-contain transition-transform duration-75"
          />
        ) : (
          <span className="text-xs text-ink-muted">正在加载贴图...</span>
        )}
      </div>
    </div>
  );
}
