import type { SubtitleCue, SubtitleFormat, SubtitleRenderMode } from '../../types/subtitles';

const MAX_CUES = 2000;
const MAX_CUE_CHARS = 2000;

function parseTimestampMs(raw: string): number {
  const normalized = raw.trim().replace(',', '.');
  const parts = normalized.split(':');
  let hours = 0;
  let mins: number;
  let secPart: string;
  if (parts.length === 3) {
    hours = Number(parts[0] ?? '');
    mins = Number(parts[1] ?? '');
    secPart = parts[2] ?? '';
  } else if (parts.length === 2) {
    mins = Number(parts[0] ?? '');
    secPart = parts[1] ?? '';
  } else {
    throw new Error(`时间戳无效：${raw}`);
  }
  const [secsRaw, msRaw = '0'] = secPart.split('.');
  const secs = Number(secsRaw);
  const ms = Number((msRaw + '000').slice(0, 3));
  if (![hours, mins, secs, ms].every(Number.isFinite) || mins >= 60 || secs >= 60) {
    throw new Error(`时间戳无效：${raw}`);
  }
  return (hours * 3600 + mins * 60 + secs) * 1000 + ms;
}

function splitTimeline(line: string): { startRaw: string; endRaw: string } {
  const match = line.match(/^(.+?)\s+-->\s+(\S+)/);
  const startRaw = match?.[1];
  const endRaw = match?.[2];
  if (!startRaw || !endRaw) throw new Error('缺少时间轴');
  return { startRaw: startRaw.trim(), endRaw: endRaw.trim() };
}

export function parseSubtitle(text: string, format: SubtitleFormat): SubtitleCue[] {
  const clean = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
  if (!clean) throw new Error('字幕文件为空');
  const blocks =
    format === 'vtt'
      ? (() => {
          if (!clean.startsWith('WEBVTT')) throw new Error('WebVTT 文件缺少开头标识');
          return clean.split(/\n\n+/).slice(1);
        })()
      : clean.split(/\n\n+/);
  const cues: SubtitleCue[] = [];
  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;
    const timelineIdx = lines.findIndex((line) => line.includes('-->'));
    if (timelineIdx < 0) throw new Error('字幕块缺少时间轴');
    const timeline = lines[timelineIdx];
    if (!timeline) throw new Error('字幕块缺少时间轴');
    const { startRaw, endRaw } = splitTimeline(timeline);
    const sourceText = lines.slice(timelineIdx + 1).join('\n');
    if (!sourceText) throw new Error('字幕文本为空');
    if ([...sourceText].length > MAX_CUE_CHARS) throw new Error('单条字幕超过字数限制');
    const explicitId = timelineIdx > 0 ? lines[0] : undefined;
    cues.push({
      id: explicitId || `cue-${cues.length + 1}`,
      order: cues.length,
      startMs: parseTimestampMs(startRaw),
      endMs: parseTimestampMs(endRaw),
      startRaw,
      endRaw,
      sourceText,
    });
  }
  if (cues.length === 0) throw new Error('字幕文件为空');
  if (cues.length > MAX_CUES) throw new Error('字幕条数超过上限');
  return cues
    .sort((a, b) => a.startMs - b.startMs || a.order - b.order)
    .map((cue, order) => ({ ...cue, order }));
}

function formatStamp(ms: number, comma: boolean): string {
  const hours = Math.floor(ms / 3600000);
  const mins = Math.floor((ms % 3600000) / 60000);
  const secs = Math.floor((ms % 60000) / 1000);
  const millis = ms % 1000;
  const sep = comma ? ',' : '.';
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}${sep}${String(millis).padStart(3, '0')}`;
}

export function renderSubtitle(
  cues: SubtitleCue[],
  format: SubtitleFormat,
  mode: SubtitleRenderMode,
): string {
  const blocks: string[] = [];
  cues.forEach((cue, index) => {
    const text =
      mode === 'source'
        ? cue.sourceText
        : mode === 'target'
          ? cue.targetText
          : cue.targetText
            ? `${cue.sourceText}\n${cue.targetText}`
            : undefined;
    if (!text) throw new Error(`第 ${index + 1} 条缺少译文`);
    const start = formatStamp(cue.startMs, format === 'srt');
    const end = formatStamp(cue.endMs, format === 'srt');
    blocks.push(`${format === 'srt' ? index + 1 : cue.id}\n${start} --> ${end}\n${text}`);
  });
  return `${format === 'vtt' ? 'WEBVTT\n\n' : ''}${blocks.join('\n\n')}\n`;
}

export function detectSubtitleFormat(name: string, text: string): SubtitleFormat {
  if (name.toLowerCase().endsWith('.vtt') || text.trimStart().startsWith('WEBVTT')) return 'vtt';
  return 'srt';
}
