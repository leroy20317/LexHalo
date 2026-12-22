import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Button } from '../../components/ui';
import { isDesktopProduct } from '../../desktop/productShell';
import type { SubtitleCue, SubtitleFormat, SubtitleRenderMode } from '../../types/subtitles';
import {
  startDesktopSubtitleTranslation,
  type DesktopTranslateSession,
} from './desktopSubtitleTranslate';
import { detectSubtitleFormat, parseSubtitle, renderSubtitle } from './parse';

export interface SubtitleWorkbenchProps {
  onTranslateSegments?: (cues: SubtitleCue[]) => Promise<SubtitleCue[]>;
}

export function SubtitleWorkbench({ onTranslateSegments }: SubtitleWorkbenchProps) {
  const [cues, setCues] = useState<SubtitleCue[]>([]);
  const [fileName, setFileName] = useState('');
  const [format, setFormat] = useState<SubtitleFormat>('srt');
  const [busy, setBusy] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const activeSessionRef = useRef<DesktopTranslateSession | null>(null);
  const cancelledRef = useRef(false);
  const generationRef = useRef(0);

  useEffect(() => {
    return () => {
      if (activeSessionRef.current) {
        void activeSessionRef.current.cancel();
      }
    };
  }, []);

  const doneCount = useMemo(() => cues.filter((cue) => cue.targetText).length, [cues]);

  const loadFile = async (file: File) => {
    const currentGen = ++generationRef.current;
    if (activeSessionRef.current) {
      void activeSessionRef.current.cancel();
      activeSessionRef.current = null;
    }
    setError('');
    setNotice('');
    setBusy(false);
    setCancelled(false);
    cancelledRef.current = false;
    try {
      const text = await file.text();
      if (generationRef.current !== currentGen) return;
      const nextFormat = detectSubtitleFormat(file.name, text);
      setFormat(nextFormat);
      setFileName(file.name);
      setCues(parseSubtitle(text, nextFormat));
      setNotice(`已导入 ${file.name}`);
    } catch (caught) {
      if (generationRef.current !== currentGen) return;
      setCues([]);
      setFileName('');
      setError(caught instanceof Error ? caught.message : '无法解析字幕');
    }
  };

  const translate = async () => {
    if (onTranslateSegments) {
      const taskGen = ++generationRef.current;
      setBusy(true);
      setCancelled(false);
      cancelledRef.current = false;
      setError('');
      try {
        const next = await onTranslateSegments(cues);
        if (taskGen !== generationRef.current) return;
        setCues(next);
        setNotice('字幕翻译已完成');
      } catch (caught) {
        if (taskGen !== generationRef.current) return;
        setError(caught instanceof Error ? caught.message : '字幕翻译失败');
      } finally {
        if (taskGen === generationRef.current) {
          setBusy(false);
        }
      }
      return;
    }

    if (!isDesktopProduct()) {
      setError('当前预览不执行翻译，请在桌面应用中处理字幕');
      return;
    }

    const taskGen = ++generationRef.current;
    setBusy(true);
    setCancelled(false);
    cancelledRef.current = false;
    setError('');
    setNotice('');

    try {
      const session = startDesktopSubtitleTranslation({
        cues,
        generation: taskGen,
        onCueProgress: (cueId, targetText, gen) => {
          const token = gen ?? taskGen;
          if (token !== generationRef.current) return;
          setCues((prev) => prev.map((cue) => (cue.id === cueId ? { ...cue, targetText } : cue)));
        },
      });
      activeSessionRef.current = session;
      await session.promise;
      if (taskGen === generationRef.current && !cancelledRef.current) {
        setNotice('字幕翻译已完成');
      }
    } catch (caught) {
      if (taskGen === generationRef.current && !cancelledRef.current) {
        setError(caught instanceof Error ? caught.message : '字幕翻译失败');
      }
    } finally {
      if (taskGen === generationRef.current) {
        activeSessionRef.current = null;
        setBusy(false);
      }
    }
  };

  const cancel = () => {
    cancelledRef.current = true;
    setCancelled(true);
    setBusy(false);
    setNotice('已取消，已完成的译文仍保留');
    if (activeSessionRef.current) {
      void activeSessionRef.current.cancel();
      activeSessionRef.current = null;
    }
  };

  const download = async (mode: SubtitleRenderMode) => {
    setError('');
    try {
      const body = renderSubtitle(cues, format, mode);
      const defaultName = `lexhalo-${mode}.${format}`;

      if (isDesktopProduct()) {
        try {
          const path = await invoke<string>('save_desktop_text_file', {
            contents: body,
            fileName: defaultName,
          });
          setNotice(`已保存至 ${path}`);
          setError('');
        } catch (caught) {
          const msg =
            caught instanceof Error
              ? caught.message
              : typeof caught === 'string'
                ? caught
                : '导出失败';
          if (msg.includes('取消') || msg.toLowerCase().includes('cancel')) {
            setNotice('已取消保存');
            setError('');
          } else {
            setError(msg);
          }
        }
        return;
      }

      const blob = new Blob([body], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = defaultName;
      link.click();
      URL.revokeObjectURL(url);
      setNotice(mode === 'source' ? '已导出原文' : mode === 'target' ? '已导出译文' : '已导出双语');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '导出失败');
    }
  };

  return (
    <section className="space-y-4" data-testid="subtitle-workbench">
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-semibold text-ink">字幕文件</h4>
          {cues.length > 0 ? (
            <span className="rounded-full bg-subtle px-2.5 py-0.5 text-xs font-medium text-ink-secondary">
              共 {cues.length} 条字幕{doneCount ? ` · 已译 ${doneCount}` : ''}
              {cancelled ? ' · 已取消' : ''}
            </span>
          ) : null}
        </div>
        <p className="mt-0.5 text-xs text-ink-secondary">
          导入本地 SRT / VTT，按时间轴翻译后导出原文、译文或双语。
        </p>
      </div>

      <div className="rounded-xl border border-hairline bg-surface-2 p-3">
        <label className="block">
          <span className="sr-only">选择字幕文件</span>
          <input
            type="file"
            accept=".srt,.vtt,text/vtt"
            aria-label="选择字幕文件"
            onClick={(event) => {
              (event.target as HTMLInputElement).value = '';
            }}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void loadFile(file);
            }}
            className="block w-full text-xs text-ink-secondary file:mr-3 file:rounded-md file:border-0 file:bg-subtle file:px-3 file:py-1.5 file:text-xs file:font-medium"
          />
        </label>
        {fileName ? (
          <p className="mt-2 text-[11px] text-ink-muted truncate" title={fileName}>
            当前文件：{fileName}（格式：{format.toUpperCase()}）
          </p>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="primary"
          isDisabled={busy || cues.length === 0}
          onPress={() => void translate()}
        >
          翻译字幕
        </Button>
        <Button size="sm" variant="secondary" isDisabled={!busy} onPress={cancel}>
          取消
        </Button>
        <Button
          size="sm"
          variant="secondary"
          isDisabled={cues.length === 0 || busy}
          onPress={() => void download('source')}
        >
          导出原文
        </Button>
        <Button
          size="sm"
          variant="secondary"
          isDisabled={cues.length === 0 || busy}
          onPress={() => void download('target')}
        >
          导出译文
        </Button>
        <Button
          size="sm"
          variant="secondary"
          isDisabled={cues.length === 0 || busy}
          onPress={() => void download('bilingual')}
        >
          导出双语
        </Button>
      </div>

      {cues.length > 0 ? (
        <ol className="max-h-56 space-y-2 overflow-y-auto text-xs" aria-label="字幕条目">
          {cues.map((cue) => (
            <li
              key={cue.id}
              className="rounded-lg border border-hairline p-2"
              data-testid={`subtitle-cue-${cue.id}`}
            >
              <div className="font-mono text-[10px] text-ink-muted">
                {cue.startRaw} → {cue.endRaw}
              </div>
              <p className="mt-1 text-ink">{cue.sourceText}</p>
              {cue.targetText ? <p className="mt-1 text-ink-secondary">{cue.targetText}</p> : null}
            </li>
          ))}
        </ol>
      ) : null}

      {notice ? (
        <p role="status" className="text-xs text-emerald-700 dark:text-emerald-400">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="status" className="text-xs text-rose-600 dark:text-rose-400">
          {error}
        </p>
      ) : null}
    </section>
  );
}
