export interface SubtitleSiteRule {
  id: string;
  urlMatchers: string[];
  barSelectors: string[];
  insertBeforeSelectors: string[];
  nativeSubtitleSelectors: string[];
  captionTextSelectors: string[];
}

export const SUBTITLE_SITE_RULES: SubtitleSiteRule[] = [
  {
    id: 'bilibili',
    urlMatchers: ['aisubtitle.hdslb.com', 'hdslb.com'],
    barSelectors: [
      '.bpx-player-control-bottom-right',
      '.bilibili-player-video-control-bottom-right',
    ],
    insertBeforeSelectors: ['.bpx-player-ctrl-quality', '.bpx-player-ctrl-subtitle'],
    nativeSubtitleSelectors: [
      '.bpx-player-subtitle-wrap',
      '.bpx-player-subtitle-panel',
      '.bilibili-player-video-subtitle',
    ],
    captionTextSelectors: ['.bpx-player-subtitle-panel-text', '.bilibili-player-video-subtitle'],
  },
  {
    id: 'youtube',
    urlMatchers: ['timedtext'],
    barSelectors: ['.ytp-right-controls'],
    insertBeforeSelectors: ['.ytp-settings-button'],
    nativeSubtitleSelectors: ['.ytp-caption-window-container'],
    captionTextSelectors: [],
  },
  {
    id: 'vimeo',
    urlMatchers: ['vimeocdn.com'],
    barSelectors: ['.vp-controls'],
    insertBeforeSelectors: ['.vp-prefs'],
    nativeSubtitleSelectors: ['.vp-captions'],
    captionTextSelectors: [],
  },
  {
    id: 'coursera',
    urlMatchers: ['coursera.org'],
    barSelectors: ['.rc-VideoControlsContainer'],
    insertBeforeSelectors: [],
    nativeSubtitleSelectors: ['.vjs-text-track-display'],
    captionTextSelectors: [],
  },
  {
    id: 'udemy',
    urlMatchers: ['udemy.com'],
    barSelectors: ['[data-purpose="video-controls"]'],
    insertBeforeSelectors: [],
    nativeSubtitleSelectors: ['[data-purpose="captions-cue-text"]'],
    captionTextSelectors: [],
  },
  {
    id: 'netflix',
    urlMatchers: ['nflxvideo.net'],
    barSelectors: ['.watch-video--bottom-controls-container'],
    insertBeforeSelectors: [],
    nativeSubtitleSelectors: ['.player-timedtext'],
    captionTextSelectors: [],
  },
  {
    id: 'generic',
    urlMatchers: ['.vtt', '.srt'],
    barSelectors: ['.vjs-control-bar', '.plyr__controls'],
    insertBeforeSelectors: [],
    nativeSubtitleSelectors: ['.vjs-text-track-display', '.plyr__captions'],
    captionTextSelectors: [],
  },
];

export const BAR_SELECTORS = Array.from(
  new Set(SUBTITLE_SITE_RULES.flatMap((rule) => rule.barSelectors)),
);

export const INSERT_BEFORE_SELECTOR = Array.from(
  new Set(SUBTITLE_SITE_RULES.flatMap((rule) => rule.insertBeforeSelectors)),
).join(', ');

export const NATIVE_SUBTITLE_SELECTOR = Array.from(
  new Set(SUBTITLE_SITE_RULES.flatMap((rule) => rule.nativeSubtitleSelectors)),
).join(', ');

export const CAPTION_TEXT_SELECTOR = Array.from(
  new Set(SUBTITLE_SITE_RULES.flatMap((rule) => rule.captionTextSelectors)),
).join(', ');

/** 判断网络请求 URL 是否可能是播放器字幕文件或接口。 */
const DIRECT_SUBTITLE_HINTS = [
  'aisubtitle.hdslb.com',
  'timedtext',
  '.vtt',
  '.srt',
  '.ttml',
  '.dfxp',
];

const SUBTITLE_PATH_HINTS = [
  'subtitle',
  'caption',
  'transcript',
  'timedtext',
  '.vtt',
  '.srt',
  '.ttml',
  '.dfxp',
];

export function isInterestingSubtitleUrl(url: string): boolean {
  const value = url.toLowerCase();
  if (
    !value ||
    value.startsWith('data:') ||
    value.startsWith('blob:') ||
    value.startsWith('chrome-extension:')
  ) {
    return false;
  }
  if (DIRECT_SUBTITLE_HINTS.some((hint) => value.includes(hint))) {
    return true;
  }
  const hasSubtitlePath = SUBTITLE_PATH_HINTS.some((hint) => value.includes(hint));
  if (!hasSubtitlePath) {
    return false;
  }
  return (
    SUBTITLE_SITE_RULES.some((rule) =>
      rule.urlMatchers.some((matcher) => value.includes(matcher)),
    ) ||
    value.includes('.json') ||
    value.includes('/bfs/') ||
    value.includes('vtt')
  );
}
