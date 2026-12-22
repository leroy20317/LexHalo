export interface SubtitleCue {
  start: number;
  end: number;
  text: string;
}

const SOUND_MARKER_RE =
  /\[(?:music|applause|laughter|cheering|singing|sound|sfx|音乐|掌声|笑声|音效|背景音乐)[^\]]*\]|\((?:music|applause|laughter|cheering|singing|sound|sfx|音乐|掌声|笑声|音效)\)|【[^】]{1,16}(?:音乐|掌声|笑声|音效)[^】]*】|（[^）]{1,16}(?:音乐|掌声|笑声|音效)[^）]*）|♪[^♪\n]{0,40}♪?/gi;

export function stripSoundAnnotations(text: string): string {
  return text.replace(SOUND_MARKER_RE, ' ').replace(/\s+/g, ' ').trim();
}

/** 可选过滤非对白音效标注，保留有效台词。 */
export function filterDialogueCues<T extends SubtitleCue>(cues: T[], dialogueOnly: boolean): T[] {
  if (!dialogueOnly) return cues;
  const out: T[] = [];
  for (const cue of cues) {
    const cleaned = stripSoundAnnotations(cue.text);
    if (!cleaned) continue;
    out.push({ ...cue, text: cleaned });
  }
  return out;
}

function endsWithSentencePunct(text: string): boolean {
  return /[.!?。！？…]$/.test(text.trim());
}

function joinSegments(left: string, right: string): string {
  const a = left.trim();
  const b = right.trim();
  if (!a) return b;
  if (!b) return a;
  const cjkEdge = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u;
  const lastChar = [...a].at(-1) ?? '';
  const firstChar = [...b][0] ?? '';
  if (cjkEdge.test(lastChar) && cjkEdge.test(firstChar)) return `${a}${b}`;
  return `${a} ${b}`;
}

/** 将缺乏句末标点且时间紧邻的自动字幕碎片合并为完整语句。 */
export function mergeFragmentCues<T extends SubtitleCue>(
  cues: T[],
  enabled: boolean,
): SubtitleCue[] {
  if (!enabled || cues.length <= 1) {
    return cues.map((cue) => ({ start: cue.start, end: cue.end, text: cue.text }));
  }
  const merged: SubtitleCue[] = [];
  for (const cue of cues) {
    const current = merged.at(-1);
    if (!current) {
      merged.push({ start: cue.start, end: cue.end, text: cue.text });
      continue;
    }
    const gap = cue.start - current.end;
    const combined = joinSegments(current.text, cue.text);
    const span = cue.end - current.start;
    if (
      !endsWithSentencePunct(current.text) &&
      gap >= -0.2 &&
      gap <= 0.65 &&
      [...combined].length <= 120 &&
      span <= 6.5
    ) {
      current.end = Math.max(current.end, cue.end);
      current.text = combined;
    } else {
      merged.push({ start: cue.start, end: cue.end, text: cue.text });
    }
  }
  return merged;
}

function cueDistance(cue: SubtitleCue, time: number): number {
  if (time >= cue.start && time < cue.end) return 0;
  return Math.min(Math.abs(time - cue.start), Math.abs(time - cue.end));
}

/** 按当前播放时间构建滑动窗口内的待译台词列表。 */
export function windowPendingTexts(
  cues: SubtitleCue[],
  currentTime: number,
  dict: Map<string, string>,
  lookbackSec = 15,
  lookaheadSec = 180,
  limit = 120,
): string[] {
  const minTime = currentTime - lookbackSec;
  const maxTime = currentTime + lookaheadSec;
  const inWindow = cues.filter((cue) => cue.end >= minTime && cue.start <= maxTime);
  const pool = inWindow.some((cue) => !dict.has(cue.text))
    ? inWindow
    : cues.filter((cue) => cue.end >= currentTime);
  const ranked = [...pool].sort(
    (a, b) => cueDistance(a, currentTime) - cueDistance(b, currentTime),
  );
  const cap = inWindow.some((cue) => !dict.has(cue.text)) ? limit : Math.min(24, limit);
  const seen = new Set<string>();
  const texts: string[] = [];
  for (const cue of ranked) {
    if (seen.has(cue.text) || dict.has(cue.text)) continue;
    seen.add(cue.text);
    texts.push(cue.text);
    if (texts.length >= cap) break;
  }
  return texts;
}
