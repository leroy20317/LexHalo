import type { CSSProperties } from 'react';
import type { ReadingEmphasis, ReadingStyle } from './messages';

export const READING_SAMPLE_SOURCE = '雾还贴在岸边，渔船的灯一盏一盏灭了。';
export const READING_SAMPLE_TARGET =
  'The fog still held the shore, and the fishing boats put their lights out one by one.';

export const READING_THEMES: { id: ReadingEmphasis; label: string }[] = [
  { id: 'natural', label: '无' },
  { id: 'dashed', label: '虚线下划线' },
  { id: 'thinDashed', label: '细虚线下划线' },
  { id: 'underline', label: '直线下划线' },
  { id: 'dotted', label: '点状下划线' },
  { id: 'wavy', label: '波浪线' },
  { id: 'dashedBorder', label: '虚线边框' },
  { id: 'solidBorder', label: '实线边框' },
  { id: 'mask', label: '模糊' },
  { id: 'opacity', label: '透明' },
  { id: 'divider', label: '分割线' },
  { id: 'highlight', label: '高亮' },
  { id: 'marker', label: '马克笔' },
  { id: 'marker2', label: '粗马克笔' },
  { id: 'sideline', label: '引用' },
  { id: 'muted', label: '弱化' },
  { id: 'grey', label: '黑灰' },
  { id: 'paper', label: '白纸' },
  { id: 'bold', label: '加粗' },
  { id: 'background', label: '背景' },
];

const THEME_IDS = new Set<string>(READING_THEMES.map((item) => item.id));

export function isReadingEmphasis(value: unknown): value is ReadingEmphasis {
  return typeof value === 'string' && THEME_IDS.has(value);
}

const LINE = '#1d5bd6';

function underline(
  style: CSSProperties,
  kind: 'solid' | 'dashed' | 'dotted' | 'wavy',
  thickness?: string,
) {
  style.textDecorationLine = 'underline';
  style.textDecorationStyle = kind;
  style.textDecorationColor = LINE;
  style.textUnderlineOffset = '0.18em';
  if (thickness) style.textDecorationThickness = thickness;
}

export function readingSampleClass(
  emphasis: ReadingEmphasis,
  hover: 'self' | 'group' = 'self',
): string {
  const base = 'inline-block max-w-full text-slate-800 dark:text-slate-100';
  if (emphasis === 'mask') {
    const clear =
      hover === 'group' ? 'group-hover:blur-none group-focus-within:blur-none' : 'hover:blur-none';
    return `${base} blur-[5px] transition-[filter] duration-200 ${clear}`;
  }
  if (emphasis === 'opacity') {
    const clear =
      hover === 'group'
        ? 'group-hover:opacity-100 group-focus-within:opacity-100'
        : 'hover:opacity-100';
    return `${base} opacity-[0.16] transition-opacity duration-200 ${clear}`;
  }
  return base;
}

export function readingPreviewStyle(reading: ReadingStyle): CSSProperties {
  const style: CSSProperties = {
    marginTop: `${reading.paragraphGap}em`,
    fontSize: `${reading.fontScale}em`,
    lineHeight: reading.lineHeight,
    fontWeight:
      reading.emphasis === 'bold' || reading.emphasis === 'marker2' ? 700 : reading.fontWeight,
    fontStyle: reading.italic ? 'italic' : 'normal',
    color: reading.textColor || undefined,
    fontFamily: reading.fontFamily || undefined,
  };
  if (reading.emphasis === 'dashed') underline(style, 'dashed');
  else if (reading.emphasis === 'thinDashed') underline(style, 'dashed', '1px');
  else if (reading.emphasis === 'underline') underline(style, 'solid');
  else if (reading.emphasis === 'dotted') underline(style, 'dotted');
  else if (reading.emphasis === 'wavy') underline(style, 'wavy');
  else if (reading.emphasis === 'highlight') {
    style.backgroundColor = '#f6e7a1';
    style.borderRadius = 2;
    style.paddingInline = '0.15em';
    style.boxDecorationBreak = 'clone';
  } else if (reading.emphasis === 'marker') {
    style.backgroundImage =
      'linear-gradient(transparent 58%, rgba(232, 196, 74, 0.9) 58% 86%, transparent 86%)';
    style.boxDecorationBreak = 'clone';
  } else if (reading.emphasis === 'marker2') {
    style.textShadow =
      '0.3rem 0 0.25rem rgba(244, 217, 93, 0.72), -0.25rem 0.05rem 0.4rem rgba(244, 217, 93, 0.6)';
  } else if (reading.emphasis === 'grey' && !reading.textColor) {
    style.color = '#64748b';
  } else if (reading.emphasis === 'paper') {
    style.backgroundColor = '#ffffff';
    style.borderRadius = 3;
    style.padding = '0.45rem 0.9rem';
    style.boxShadow = '0 3px 8px rgba(0, 0, 0, 0.24)';
  } else if (reading.emphasis === 'background') {
    style.backgroundColor = 'rgba(29, 91, 214, 0.1)';
    style.borderRadius = 4;
    style.padding = '0.35rem 0.6rem';
  } else if (reading.emphasis === 'sideline') {
    style.borderLeft = `4px solid ${LINE}`;
    style.paddingLeft = '0.75rem';
  } else if (reading.emphasis === 'muted') {
    style.opacity = 0.62;
  } else if (reading.emphasis === 'solidBorder') {
    style.border = `1px solid ${LINE}`;
    style.borderRadius = 4;
    style.padding = '0.35rem 0.6rem';
  } else if (reading.emphasis === 'dashedBorder') {
    style.border = `1px dashed ${LINE}`;
    style.borderRadius = 4;
    style.padding = '0.35rem 0.6rem';
  } else if (reading.emphasis === 'divider') {
    style.borderTop = `1px dashed ${LINE}`;
    style.paddingTop = '0.55rem';
  }
  return style;
}

export const READING_EMPHASIS_CSS = `
  [data-lexhalo-node="translation"][data-emphasis="dashed"] {
    text-decoration: underline dashed #1d5bd6;
    text-underline-offset: 0.18em;
  }
  [data-lexhalo-node="translation"][data-emphasis="thinDashed"] {
    text-decoration: underline dashed #1d5bd6;
    text-decoration-thickness: 1px;
    text-underline-offset: 0.18em;
  }
  [data-lexhalo-node="translation"][data-emphasis="underline"] {
    text-decoration: underline solid #1d5bd6;
    text-underline-offset: 0.18em;
  }
  [data-lexhalo-node="translation"][data-emphasis="dotted"] {
    text-decoration: underline dotted #1d5bd6;
    text-underline-offset: 0.18em;
  }
  [data-lexhalo-node="translation"][data-emphasis="wavy"] {
    text-decoration: underline wavy #1d5bd6;
    text-underline-offset: 0.18em;
  }
  [data-lexhalo-node="translation"][data-emphasis="highlight"] {
    background: #f6e7a1;
    border-radius: 2px;
    padding-inline: 0.15em;
    box-decoration-break: clone;
  }
  [data-lexhalo-node="translation"][data-emphasis="marker"] {
    background-image: linear-gradient(transparent 58%, rgba(232, 196, 74, 0.9) 58% 86%, transparent 86%);
    box-decoration-break: clone;
  }
  [data-lexhalo-node="translation"][data-emphasis="marker2"] {
    font-weight: 700;
    text-shadow: 0.3rem 0 0.25rem rgba(244, 217, 93, 0.72), -0.25rem 0.05rem 0.4rem rgba(244, 217, 93, 0.6);
  }
  [data-lexhalo-node="translation"][data-emphasis="grey"] {
    color: var(--lh-color, #64748b);
  }
  [data-lexhalo-node="translation"][data-emphasis="paper"] {
    background: #ffffff;
    border-radius: 3px;
    padding: 0.45rem 0.9rem;
    box-shadow: 0 3px 8px rgba(0, 0, 0, 0.24);
  }
  [data-lexhalo-node="translation"][data-emphasis="background"] {
    background: rgba(29, 91, 214, 0.1);
    border-radius: 4px;
    padding: 0.35rem 0.6rem;
  }
  [data-lexhalo-node="translation"][data-emphasis="mask"] {
    filter: blur(5px);
    transition: filter 0.2s;
  }
  [data-lexhalo-node="translation"][data-emphasis="mask"]:hover {
    filter: none;
  }
  [data-lexhalo-node="translation"][data-emphasis="sideline"] {
    padding-left: 0.75rem;
    border-left: 4px solid #1d5bd6;
  }
  [data-lexhalo-node="translation"][data-emphasis="muted"] {
    opacity: 0.62;
  }
  [data-lexhalo-node="translation"][data-emphasis="opacity"] {
    opacity: 0.16;
    transition: opacity 0.2s;
  }
  [data-lexhalo-node="translation"][data-emphasis="opacity"]:hover {
    opacity: 1;
  }
  [data-lexhalo-node="translation"][data-emphasis="solidBorder"] {
    border: 1px solid #1d5bd6;
    border-radius: 4px;
    padding: 0.35rem 0.6rem;
  }
  [data-lexhalo-node="translation"][data-emphasis="dashedBorder"] {
    border: 1px dashed #1d5bd6;
    border-radius: 4px;
    padding: 0.35rem 0.6rem;
  }
  [data-lexhalo-node="translation"][data-emphasis="divider"] {
    border-top: 1px dashed #1d5bd6;
    padding-top: 0.55rem;
  }
  [data-lexhalo-node="translation"][data-emphasis="bold"] {
    font-weight: 700;
  }
`;
