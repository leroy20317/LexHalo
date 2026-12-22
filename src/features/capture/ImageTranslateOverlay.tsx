import { useEffect, useRef, useState } from 'react';
import { Copy, Eye, Languages, Loader2, Pin, RotateCw, X } from 'lucide-react';
import { api } from '../../services/client';
import { copyPngImage } from '../../desktop/desktopSettings';
import { renderTranslatedImageToCanvas, type OcrParagraphBox } from './oklabOverlay';
import { markSelfCopiedText } from '../automation/useClipboardListener';

export interface ImageTranslateOverlayProps {
  imageDataUrl: string;
  ocrLangs?: string[];
  sourceLang?: string;
  targetLang?: string;
  onClose: () => void;
}

type ViewMode = 'translated' | 'original' | 'paragraphs';

const EMPTY_OCR_LANGS: string[] = [];

export function ImageTranslateOverlay({
  imageDataUrl,
  ocrLangs = EMPTY_OCR_LANGS,
  sourceLang = 'auto',
  targetLang = 'zh-CN',
  onClose,
}: ImageTranslateOverlayProps) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'no-layout' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [paragraphs, setParagraphs] = useState<OcrParagraphBox[]>([]);
  const [translations, setTranslations] = useState<Record<number, string>>({});
  const [imageSize, setImageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [translatedDataUrl, setTranslatedDataUrl] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('translated');
  const [notice, setNotice] = useState<string | null>(null);
  const [runSeq, setRunSeq] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const flashNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice((cur) => (cur === msg ? null : cur)), 1600);
  };

  const langsKey = ocrLangs.join('\0');

  useEffect(() => {
    let active = true;
    const langs = langsKey ? langsKey.split('\0') : EMPTY_OCR_LANGS;

    const run = async () => {
      try {
        const layout = await api.recognizeImageLayout(imageDataUrl, langs);
        if (!active) return;
        if (!layout.ok || !layout.paragraphs || layout.paragraphs.length === 0) {
          setStatus('no-layout');
          setErrorMsg(
            layout.error || '当前图片未识别到可定位文本块，请使用普通文本 OCR 视图查看。',
          );
          return;
        }
        setParagraphs(layout.paragraphs);
        setImageSize({ width: layout.imageWidth, height: layout.imageHeight });

        const texts = layout.paragraphs.map((p) => p.text);
        const translatedList = await api.translateImageParagraphs({
          texts,
          sourceLang,
          targetLang,
        });
        if (!active) return;
        const map: Record<number, string> = {};
        layout.paragraphs.forEach((p, idx) => {
          map[p.id] = translatedList[idx] ?? '';
        });
        setTranslations(map);

        const img = new Image();
        img.src = imageDataUrl;
        await img.decode();
        if (!active) return;
        const naturalW = img.naturalWidth || layout.imageWidth || 1;
        const naturalH = img.naturalHeight || layout.imageHeight || 1;
        setImageSize({ width: naturalW, height: naturalH });

        const offscreen = canvasRef.current ?? document.createElement('canvas');
        const rendered = renderTranslatedImageToCanvas(offscreen, img, layout.paragraphs, map);
        if (!active) return;
        setTranslatedDataUrl(rendered);
        setStatus('ready');
      } catch (err) {
        if (!active) return;
        setStatus('error');
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    };

    void run();
    return () => {
      active = false;
    };
  }, [imageDataUrl, langsKey, sourceLang, targetLang, runSeq]);

  const handleCopyParagraph = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    markSelfCopiedText(trimmed);
    try {
      await api.writeClipboardText(trimmed);
    } catch {
      await navigator.clipboard?.writeText(trimmed).catch(() => undefined);
    }
    flashNotice('已复制段落');
  };

  const handleCopyImage = async () => {
    const targetUrl =
      viewMode === 'translated' && translatedDataUrl ? translatedDataUrl : imageDataUrl;
    try {
      await copyPngImage(targetUrl);
      flashNotice('已复制译文图片');
    } catch {
      flashNotice('复制图片失败');
    }
  };

  const handlePin = async () => {
    try {
      const sourceText = paragraphs.map((p) => p.text).join('\n\n');
      const translatedText = paragraphs
        .map((p) => translations[p.id] || '')
        .filter(Boolean)
        .join('\n\n');
      await api.openPinnedImage({
        originalDataUrl: imageDataUrl,
        translatedDataUrl: translatedDataUrl ?? undefined,
        sourceText,
        translatedText,
        width: imageSize.width || 640,
        height: imageSize.height || 480,
      });
      flashNotice('已置顶贴图');
    } catch (err) {
      flashNotice(err instanceof Error ? err.message : '贴图置顶失败');
    }
  };

  const activeImg = viewMode === 'original' ? imageDataUrl : (translatedDataUrl ?? imageDataUrl);

  return (
    <div
      data-testid="image-translate-overlay"
      className="flex flex-col gap-2 rounded-xl border border-hairline bg-surface p-2.5 text-xs text-ink"
    >
      <canvas ref={canvasRef} className="hidden" />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setViewMode('translated')}
            className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
              viewMode === 'translated'
                ? 'bg-accent text-accent-fg'
                : 'bg-subtle text-ink-secondary hover:text-ink'
            }`}
          >
            <Languages className="mr-1 inline h-3 w-3" />
            译文覆盖
          </button>
          <button
            type="button"
            onClick={() => setViewMode('original')}
            className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
              viewMode === 'original'
                ? 'bg-accent text-accent-fg'
                : 'bg-subtle text-ink-secondary hover:text-ink'
            }`}
          >
            <Eye className="mr-1 inline h-3 w-3" />
            原图
          </button>
          <button
            type="button"
            onClick={() => setViewMode('paragraphs')}
            className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
              viewMode === 'paragraphs'
                ? 'bg-accent text-accent-fg'
                : 'bg-subtle text-ink-secondary hover:text-ink'
            }`}
          >
            段落对照 ({paragraphs.length})
          </button>
        </div>

        <div className="flex items-center gap-1">
          {notice ? <span className="text-[11px] text-accent">{notice}</span> : null}
          <button
            type="button"
            onClick={() => {
              setStatus('loading');
              setErrorMsg(null);
              setTranslatedDataUrl(null);
              setRunSeq((n) => n + 1);
            }}
            disabled={status === 'loading'}
            className="rounded p-1 text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-40"
            title="重新识别并翻译"
          >
            <RotateCw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void handleCopyImage()}
            disabled={status !== 'ready'}
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-40"
            title="复制当前译文图片"
          >
            <Copy className="h-3 w-3" />
            复制译图
          </button>
          <button
            type="button"
            onClick={() => void handlePin()}
            disabled={status !== 'ready'}
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-40"
            title="作为轻量贴图置顶到屏幕"
          >
            <Pin className="h-3 w-3" />
            贴图置顶
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭原图覆盖译文"
            className="rounded p-1 text-ink-secondary hover:bg-subtle hover:text-ink"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {status === 'loading' ? (
        <div className="flex items-center justify-center gap-2 rounded-lg bg-canvas py-10 text-ink-secondary">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>正在识别位置并生成原图覆盖译文...</span>
        </div>
      ) : null}

      {status === 'no-layout' || status === 'error' ? (
        <div className="rounded-lg border border-hairline bg-subtle p-3 text-xs text-ink-secondary">
          {errorMsg}
        </div>
      ) : null}

      {status === 'ready' && viewMode !== 'paragraphs' ? (
        <div className="flex justify-center overflow-hidden rounded-lg bg-canvas">
          <div className="relative inline-block max-w-full">
            <img
              src={activeImg}
              alt={viewMode === 'translated' ? '原图覆盖译文' : '原图预览'}
              className="block h-auto max-h-[340px] w-auto max-w-full"
            />
            {imageSize.width > 0 && imageSize.height > 0 ? (
              <div className="pointer-events-none absolute inset-0">
                {paragraphs.map((para) => {
                  const leftPct = (para.bounds.x / imageSize.width) * 100;
                  const topPct = (para.bounds.y / imageSize.height) * 100;
                  const widthPct = (para.bounds.width / imageSize.width) * 100;
                  const heightPct = (para.bounds.height / imageSize.height) * 100;
                  const copyText =
                    viewMode === 'translated' ? translations[para.id] || para.text : para.text;
                  return (
                    <button
                      key={para.id}
                      type="button"
                      onClick={() => void handleCopyParagraph(copyText)}
                      style={{
                        left: `${leftPct}%`,
                        top: `${topPct}%`,
                        width: `${widthPct}%`,
                        height: `${heightPct}%`,
                      }}
                      title="点击复制该段文本"
                      className="pointer-events-auto absolute rounded border border-transparent transition-colors hover:border-accent/70 hover:bg-accent/10"
                    />
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {status === 'ready' && viewMode === 'paragraphs' ? (
        <div className="max-h-[300px] space-y-2 overflow-y-auto pr-1">
          {paragraphs.map((para) => (
            <div
              key={para.id}
              className="space-y-1 rounded-lg border border-hairline bg-subtle/60 p-2 text-xs"
            >
              <div className="flex items-start justify-between gap-2 text-ink-secondary">
                <span>{para.text}</span>
                <button
                  type="button"
                  onClick={() => void handleCopyParagraph(para.text)}
                  className="shrink-0 text-[10px] text-accent hover:underline"
                >
                  复制原文
                </button>
              </div>
              <div className="flex items-start justify-between gap-2 border-t border-hairline/70 pt-1 text-ink">
                <span>{translations[para.id] || '—'}</span>
                <button
                  type="button"
                  onClick={() => void handleCopyParagraph(translations[para.id] || '')}
                  className="shrink-0 text-[10px] text-accent hover:underline"
                >
                  复制译文
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
