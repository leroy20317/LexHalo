import { useState } from 'react';
import type {
  DisplayMode,
  FloatSide,
  HoverKey,
  HoverMode,
  InputTarget,
  InputTrigger,
  PageScope,
  ReadingStyle,
  SubtitleMode,
  SubtitleOrder,
} from '../shared/messages';
import brandSvg from '../../icons/icon.svg?raw';
import {
  READING_SAMPLE_SOURCE,
  READING_SAMPLE_TARGET,
  readingPreviewStyle,
  readingSampleClass,
} from '../shared/reading-style';

const ORIGINAL = 'm-0 text-[15px] leading-7 text-[var(--lh-text-primary)] ';
const TARGET = 'm-0 text-[15px] leading-7 text-[var(--lh-text-secondary)] ';
const STAGE =
  'relative overflow-hidden rounded-xl border border-[#e2e8f0] bg-[var(--lh-surface)] dark:border-[#334155] dark:bg-[#0f172a]';

const HARBOUR_SOURCE = '岸边只剩下渔船的灯，一盏一盏灭了。';
const HARBOUR_TARGET = 'The lights on the fishing boats went out one by one.';

export function ReadingPreview({ reading }: { reading: ReadingStyle }) {
  return (
    <div className="grid gap-2 text-[15px] leading-7">
      <p className="m-0 text-[var(--lh-text-primary)]">{READING_SAMPLE_SOURCE}</p>
      <p className="m-0" style={{ marginTop: `${reading.paragraphGap}em` }}>
        <span
          className={readingSampleClass(reading.emphasis)}
          style={readingPreviewStyle({ ...reading, paragraphGap: 0 })}
        >
          {READING_SAMPLE_TARGET}
        </span>
      </p>
    </div>
  );
}

export function InteractionStage({
  selectionIcon,
  displayMode,
}: {
  selectionIcon: boolean;
  displayMode: DisplayMode;
}) {
  const bilingual = displayMode === 'bilingual';
  return (
    <div className="relative min-h-[440px] overflow-hidden rounded-xl border border-[#e2e8f0] bg-[var(--lh-surface)] dark:border-[#334155] dark:bg-[#0f172a]">
      <article className="max-w-[640px] px-6 py-8 pb-20 sm:px-8">
        <h2 className="m-0 text-xl leading-7 font-bold text-[var(--lh-text-primary)]">
          港口的早晨
        </h2>
        {bilingual ? (
          <p className={`${ORIGINAL} mt-5`}>
            岸边只剩下
            <span className="relative mx-0.5 rounded bg-[#edf2f7] px-1 dark:bg-[#162032]">
              渔船的灯
              {selectionIcon ? (
                <span
                  className="absolute -top-3 -right-3 inline-flex size-6 [&_svg]:size-full"
                  dangerouslySetInnerHTML={{ __html: brandSvg }}
                />
              ) : null}
            </span>
            ，一盏一盏灭了。
          </p>
        ) : (
          <p className="m-0 mt-5 text-[15px] leading-7 text-[var(--lh-text-secondary)]">
            The lights on the fishing boats went out one by one.
          </p>
        )}
        {bilingual ? (
          <p className="m-0 mt-3 text-[15px] leading-7 text-[var(--lh-text-secondary)]">
            The lights on the fishing boats went out one by one.
          </p>
        ) : null}
        <p className="m-0 mt-6 text-[15px] leading-7 text-[var(--lh-text-muted)]">
          面包店先开门，热气从木门缝里出来。
        </p>
        <p className="m-0 mt-2 text-sm text-[var(--lh-text-muted)]">这一段还没有译文。</p>
      </article>
      <aside className="absolute top-[22%] right-8 rounded-lg border border-[#e2e8f0] bg-[var(--lh-surface)] px-3 py-2 text-xs text-[var(--lh-text-secondary)] max-md:static max-md:mx-4 max-md:mt-2 dark:border-[#334155] dark:bg-[#0f172a]">
        划词后打开客户端翻译浮窗
      </aside>
      <div className="absolute right-4 bottom-4 left-4 flex flex-wrap items-center justify-between gap-2 rounded-full bg-[#1d5bd6] px-3.5 py-2 text-xs text-white max-md:static max-md:mx-4 max-md:mt-3 max-md:mb-4 dark:bg-[#2563eb] dark:text-white">
        <span>{bilingual ? '双语对照' : '仅译文'} · 已译 4 · 失败 1 · 待处理 7</span>
        <span className="inline-flex gap-2 font-semibold">
          <span>{bilingual ? '双语' : '仅译文'}</span>
          <span>停止</span>
          <span>恢复原文</span>
          <span>阅读设置</span>
        </span>
      </div>
    </div>
  );
}

function hoverKeyLabel(key: HoverKey): string {
  if (key === 'off') return '已关闭';
  if (key === 'ctrl') return '按住 Ctrl';
  if (key === 'shift') return '按住 Shift';
  if (key === 'direct') return '直接停留';
  return '按住 Alt';
}

function triggerKeys(trigger: InputTrigger, repeats: number): string {
  const name = trigger === 'enter' ? '回车' : trigger === 'slash' ? '/' : '空格';
  return Array.from({ length: repeats }, () => name).join(' · ');
}

function inputTargetLabel(target: InputTarget): string {
  if (target === 'page') return '译成当前网页的语言';
  if (target === 'nearby') return '译成输入框上方文字的语言';
  return '译成默认目标语言';
}

export function GeneralStage({
  displayMode,
  pageScope,
  autoTranslate,
  contextMenu,
}: {
  displayMode: DisplayMode;
  pageScope: PageScope;
  autoTranslate: boolean;
  contextMenu: boolean;
}) {
  const bilingual = displayMode === 'bilingual';
  const wholePage = pageScope === 'page';
  return (
    <div data-testid="feature-stage" data-feature="general" className={`${STAGE} min-h-[360px]`}>
      <article className="max-w-[640px] px-6 py-8 pb-20 sm:px-8">
        <p className="m-0 text-xs text-[var(--lh-text-muted)]">{wholePage ? '整页' : '仅正文'}</p>
        <h2
          className={`${bilingual || !wholePage ? ORIGINAL : TARGET} mt-2 text-xl leading-7 font-bold`}
        >
          {wholePage && !bilingual ? 'Morning at the harbour' : '港口的早晨'}
        </h2>
        {wholePage && bilingual ? (
          <p className={`${TARGET} mt-1 text-sm`}>Morning at the harbour</p>
        ) : null}
        <p
          className={`m-0 mt-4 text-sm ${wholePage && !bilingual ? 'text-[var(--lh-text-secondary)] ' : 'text-[var(--lh-text-muted)]'}`}
        >
          {wholePage && !bilingual ? 'Home · Routes · Tides' : '首页 · 航线 · 潮汐'}
        </p>
        {wholePage && bilingual ? (
          <p className={`${TARGET} mt-1 text-sm`}>Home · Routes · Tides</p>
        ) : null}
        {bilingual ? <p className={`${ORIGINAL} mt-5`}>{HARBOUR_SOURCE}</p> : null}
        <p className={`${TARGET} mt-3`}>{HARBOUR_TARGET}</p>
      </article>
      {contextMenu ? (
        <ul className="absolute top-16 right-6 m-0 list-none rounded-lg border border-[#e2e8f0] bg-[var(--lh-surface)] p-1 text-xs text-[var(--lh-text-secondary)] shadow-sm dark:border-[#334155] dark:bg-[#0f172a]">
          <li className="px-3 py-1.5">翻译所选原文</li>
          <li className="px-3 py-1.5">翻译当前网页</li>
          <li className="px-3 py-1.5">恢复原文</li>
        </ul>
      ) : null}
      <div className="absolute right-4 bottom-4 left-4 flex flex-wrap items-center justify-between gap-2 rounded-full bg-[#1d5bd6] px-3.5 py-2 text-xs text-white dark:bg-[#2563eb] dark:text-white">
        <span>{autoTranslate ? '打开网页后自动翻译' : '打开网页后不自动翻译'}</span>
        <span>{bilingual ? '双语对照' : '仅译文'}</span>
      </div>
    </div>
  );
}

export function HoverStage({
  hoverKey,
  hoverMode,
  hoverDelay,
  hoverToggle,
}: {
  hoverKey: HoverKey;
  hoverMode: HoverMode;
  hoverDelay: number;
  hoverToggle: boolean;
}) {
  const closed = hoverKey === 'off';
  const bilingual = !closed && hoverMode === 'bilingual';
  return (
    <div data-testid="feature-stage" data-feature="hover" className={`${STAGE} min-h-[280px]`}>
      <article className="max-w-[640px] px-6 py-8 sm:px-8">
        <div className="mb-4 inline-flex rounded-full bg-[#edf2f7] px-3 py-1 text-xs text-[var(--lh-text-secondary)] dark:bg-[#162032]">
          {hoverKeyLabel(hoverKey)}
          {closed ? '' : ` · 停留 ${hoverDelay} 毫秒`}
        </div>
        <p className={ORIGINAL}>面包店先开门，热气从木门缝里出来。</p>
        <div className="mt-5 rounded bg-[#edf2f7] px-2 py-1 dark:bg-[#162032]">
          {bilingual || closed ? <p className={ORIGINAL}>{HARBOUR_SOURCE}</p> : null}
          {closed ? null : (
            <p className={`${TARGET} ${bilingual ? 'mt-2' : ''}`}>{HARBOUR_TARGET}</p>
          )}
        </div>
        {hoverToggle && !closed ? (
          <p className="m-0 mt-3 text-xs text-[var(--lh-text-muted)]">再停一次，这一段回到原文。</p>
        ) : null}
      </article>
    </div>
  );
}

export function InputStage({
  enabled,
  trigger,
  repeats,
  target,
}: {
  enabled: boolean;
  trigger: InputTrigger;
  repeats: number;
  target: InputTarget;
}) {
  return (
    <div
      data-testid="feature-stage"
      data-feature="input"
      className="overflow-hidden rounded-xl border border-[#e2e8f0] bg-[#edf2f7] dark:border-[#334155] dark:bg-[#162032]"
    >
      <div className="flex items-center gap-1.5 px-4 py-3">
        <span className="size-2 rounded-full bg-[#c5d0dc]" />
        <span className="size-2 rounded-full bg-[#c5d0dc]" />
        <span className="size-2 rounded-full bg-[#c5d0dc]" />
      </div>
      <div className="mx-6 mb-6 flex flex-col items-center gap-4 rounded-t-xl bg-[var(--lh-surface)] px-6 py-8 shadow-sm sm:mx-10 dark:bg-[#0f172a]">
        <p className="m-0 w-full rounded-lg border border-[#e2e8f0] bg-[#f4f6f9] px-4 py-3 text-center text-sm leading-6 text-[var(--lh-text-primary)] dark:border-[#334155] dark:bg-[#090d16]">
          {HARBOUR_TARGET}
        </p>
        {enabled ? (
          <>
            <p className="m-0 rounded-lg border border-[#e2e8f0] bg-[var(--lh-surface)] px-5 py-2 text-sm text-[var(--lh-text-primary)] shadow-[0_3px_2px_#e2e8f0] dark:border-[#334155] dark:bg-[#0f172a] dark:shadow-none">
              {triggerKeys(trigger, repeats)}
            </p>
            <div className="w-full rounded-lg border border-[#e2e8f0] px-4 py-3 dark:border-[#334155]">
              <p className="m-0 text-sm leading-6 text-[var(--lh-text-primary)]">
                {HARBOUR_SOURCE}
              </p>
              <div className="mt-3 flex items-center justify-between gap-3">
                <span className="text-xs text-[var(--lh-text-muted)]">
                  {inputTargetLabel(target)}
                </span>
                <span className="rounded-md bg-[#1d5bd6] px-3 py-1 text-xs font-semibold text-white dark:bg-[#2563eb] dark:text-white">
                  写入
                </span>
              </div>
            </div>
          </>
        ) : (
          <p className="m-0 text-sm text-[var(--lh-text-muted)]">输入框翻译已关闭</p>
        )}
      </div>
    </div>
  );
}

export function FloatStage({
  enabled,
  side,
  mini,
  top,
}: {
  enabled: boolean;
  side: FloatSide;
  mini: boolean;
  top: number;
}) {
  const [hover, setHover] = useState(true);
  const open = enabled && (!mini || hover);
  const tucked = Boolean(mini && !hover);
  return (
    <div data-testid="feature-stage" data-feature="float" className={`${STAGE} min-h-[320px]`}>
      <div className="relative m-4 min-h-[280px] max-w-[680px] overflow-hidden rounded-lg border border-[#e2e8f0] bg-[#f4f6f9] dark:border-[#334155] dark:bg-[#090d16]">
        <article className="max-w-[460px] px-6 py-8">
          <h2 className="m-0 text-xl leading-7 font-bold text-[var(--lh-text-primary)]">
            港口的早晨
          </h2>
          <p className={`${ORIGINAL} mt-5`}>{HARBOUR_SOURCE}</p>
          {!enabled ? (
            <p className="m-0 mt-4 text-xs text-[var(--lh-text-muted)]">悬浮球已关闭</p>
          ) : null}
        </article>
        {enabled ? (
          <div
            data-testid="float-preview-ball"
            data-side={side}
            data-mini={mini ? 'true' : 'false'}
            data-open={open ? 'true' : 'false'}
            className={`absolute box-border inline-flex h-[28px] items-center gap-[6px] border-0 ${tucked ? 'bg-transparent shadow-none' : 'bg-[var(--lh-surface)] shadow-[0_0_0_1px_#e2e8f0,0_1px_3px_rgba(15,23,42,0.06)] dark:bg-[#151922] dark:shadow-[0_0_0_1px_#334155,0_1px_3px_rgba(2,6,23,0.45)]'} ${side === 'left' ? 'left-2' : 'right-2 flex-row-reverse'}`}
            style={{
              top: `${Math.min(72, Math.max(18, Math.round((top / 640) * 100)))}%`,
              width: tucked ? 28 : 'max-content',
              padding: tucked ? 0 : side === 'left' ? '0 6px 0 0' : '0 0 0 6px',
              borderRadius: 6,
              opacity: tucked ? 0.4 : 1,
            }}
            onMouseEnter={() => setHover(true)}
            onMouseLeave={() => setHover(false)}
          >
            <span className="relative inline-flex size-[28px] shrink-0 overflow-hidden rounded-[6px]">
              <span
                className="block [&_svg]:block [&_svg]:size-full"
                style={{ width: '114.2857%', height: '114.2857%', margin: '-7.1429%' }}
                dangerouslySetInnerHTML={{ __html: brandSvg }}
              />
            </span>
            <span className={tucked ? 'hidden' : 'contents'}>
              <span className="inline-flex h-[24px] items-center rounded-[6px] border border-[#1d5bd6] bg-[#1d5bd6] px-[10px] text-[13px] leading-[18px] whitespace-nowrap text-white dark:border-[#2563eb] dark:bg-[#2563eb]">
                翻译此页
              </span>
              <span className="inline-flex h-[24px] items-center rounded-[6px] border border-[#e2e8f0] px-[10px] text-[13px] leading-[18px] whitespace-nowrap text-[#0f172a] dark:border-[#334155] dark:text-[#f1f5f9]">
                插件设置
              </span>
              <span className="inline-flex h-[24px] items-center rounded-[6px] border border-[#e2e8f0] px-[10px] text-[13px] leading-[18px] whitespace-nowrap text-[#0f172a] dark:border-[#334155] dark:text-[#f1f5f9]">
                双语
              </span>
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function SubtitleStage({
  enabled,
  shortcut,
  mode,
  pageMode,
  order,
  scale,
}: {
  enabled: boolean;
  shortcut: boolean;
  mode: SubtitleMode;
  pageMode: DisplayMode;
  order: SubtitleOrder;
  scale: number;
}) {
  const source = 'The harbour was still dark.';
  const target = '港口还是暗的。';
  const shown = mode === 'inherit' ? pageMode : mode;
  const lines =
    shown === 'translation'
      ? [target]
      : order === 'target-first'
        ? [target, source]
        : [source, target];
  return (
    <div data-testid="feature-stage" data-feature="subtitle" className={STAGE}>
      <div className="relative mx-4 my-4 aspect-video overflow-hidden rounded-lg bg-[#1c2430] sm:mx-6">
        {enabled ? (
          <div className="absolute bottom-12 left-1/2 -translate-x-1/2">
            <div
              data-testid="subtitle-preview-lines"
              className="w-max max-w-[86vw] rounded-sm bg-black/75 px-2 py-0.5 text-center font-medium text-white"
              style={{ fontSize: `${Math.round(16 * scale)}px`, lineHeight: 1.35 }}
            >
              {lines.map((line) => (
                <p key={line} className="m-0">
                  {line}
                </p>
              ))}
            </div>
          </div>
        ) : (
          <p className="absolute inset-x-8 bottom-12 m-0 text-center text-sm text-white/70">
            字幕翻译已关闭
          </p>
        )}
        <div className="absolute inset-x-0 bottom-0 flex h-10 items-center justify-between bg-black/55 px-3 text-white">
          <span className="text-xs leading-10 text-white/70">00:12</span>
          <span className="inline-flex h-full items-center gap-3 text-xs leading-10">
            {enabled && shortcut ? (
              <span
                data-testid="subtitle-preview-control"
                className="inline-flex h-full items-center"
              >
                <span
                  className="inline-flex size-[22px] [&_svg]:size-full"
                  dangerouslySetInnerHTML={{ __html: brandSvg }}
                />
              </span>
            ) : null}
            <span>清晰度</span>
          </span>
        </div>
      </div>
    </div>
  );
}
