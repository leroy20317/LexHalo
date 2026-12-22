export type SubtitleFormat = 'srt' | 'vtt';
export type SubtitleRenderMode = 'source' | 'target' | 'bilingual';

export interface SubtitleCue {
  id: string;
  order: number;
  startMs: number;
  endMs: number;
  startRaw: string;
  endRaw: string;
  sourceText: string;
  targetText?: string;
}

export interface SubtitleTranslateSegment {
  id: string;
  order: number;
  text: string;
  separator?: string;
  prefix?: string;
  totalChunks?: number;
}
