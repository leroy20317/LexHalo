import { Button, Switch } from '@heroui/react';
import { ColorField } from '@heroui/react/color-field';
import { ColorPicker } from '@heroui/react/color-picker';
import { ColorSlider } from '@heroui/react/color-slider';
import { ColorSwatch } from '@heroui/react/color-swatch';
import { Radio } from '@heroui/react/radio';
import { RadioGroup } from '@heroui/react/radio-group';
import { Slider } from '@heroui/react/slider';
import { useEffect, useRef, useState } from 'react';
import type { BrowserPrefs, ReadingStyle } from '../shared/messages';
import { DEFAULT_READING } from '../shared/messages';
import {
  READING_SAMPLE_TARGET,
  READING_THEMES,
  readingPreviewStyle,
  readingSampleClass,
} from '../shared/reading-style';
import { ExtControlSlot, ExtSelect, ExtTextField, sendRuntimeMessage } from '../ui/controls';
import { ReadingPreview } from './scenes';

interface LocalPageProps {
  prefs: BrowserPrefs;
  baseRevision?: string;
  onPrefsChanged: (next: BrowserPrefs, configRevision: string) => void;
}

export function ReadingSection({ prefs, baseRevision = '', onPrefsChanged }: LocalPageProps) {
  const initialReading = prefs.reading ?? DEFAULT_READING;
  const [note, setNote] = useState<string | null>(null);
  const [draftReading, setDraftReading] = useState<ReadingStyle>(initialReading);
  const revisionRef = useRef(baseRevision);
  const prefsRef = useRef(prefs);
  const draftReadingRef = useRef(initialReading);
  const pendingPatchRef = useRef<Partial<ReadingStyle> | null>(null);
  const savingRef = useRef(false);

  useEffect(() => {
    revisionRef.current = baseRevision;
    prefsRef.current = prefs;
    if (!savingRef.current && pendingPatchRef.current === null) {
      const next = prefs.reading ?? DEFAULT_READING;
      draftReadingRef.current = next;
      setDraftReading(next);
    }
  }, [baseRevision, prefs]);

  const flush = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setNote('正在保存…');
    try {
      while (pendingPatchRef.current !== null) {
        const patch = pendingPatchRef.current;
        pendingPatchRef.current = null;
        const basePrefs = prefsRef.current;
        const next = {
          ...basePrefs,
          reading: { ...(basePrefs.reading ?? DEFAULT_READING), ...patch },
        };
        const res = await sendRuntimeMessage<{ prefs: BrowserPrefs; configRevision: string }>({
          type: 'options/prefs-set',
          prefs: next,
          baseRevision: revisionRef.current,
        });
        if (!res.ok) {
          pendingPatchRef.current = null;
          draftReadingRef.current = basePrefs.reading ?? DEFAULT_READING;
          setDraftReading(draftReadingRef.current);
          setNote(res.message);
          return;
        }
        revisionRef.current = res.configRevision;
        prefsRef.current = res.prefs;
        onPrefsChanged(res.prefs, res.configRevision);
        if (pendingPatchRef.current === null) {
          draftReadingRef.current = res.prefs.reading ?? DEFAULT_READING;
          setDraftReading(draftReadingRef.current);
          setNote('已保存至客户端，已打开网页里的译文会跟着改变');
        } else {
          setNote('正在保存…');
        }
      }
    } catch {
      pendingPatchRef.current = null;
      draftReadingRef.current = prefsRef.current.reading ?? DEFAULT_READING;
      setDraftReading(draftReadingRef.current);
      setNote('保存失败，请重试');
    } finally {
      savingRef.current = false;
    }
  };

  const update = (patch: Partial<ReadingStyle>) => {
    const next = { ...draftReadingRef.current, ...patch };
    draftReadingRef.current = next;
    setDraftReading(next);
    pendingPatchRef.current = { ...(pendingPatchRef.current ?? {}), ...patch };
    void flush();
  };

  return (
    <div className="grid items-start gap-6 min-[1200px]:grid-cols-[minmax(0,1fr)_340px]">
      <section className="rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] min-[1200px]:col-start-1">
        <div className="border-b border-[var(--lh-border)] px-5 py-4">
          <ExtSelect
            label="译文样式"
            description="网页中的译文使用这一样式。"
            selectedKey={draftReading.emphasis}
            onSelectionChange={(key) => {
              const match = READING_THEMES.find((item) => item.id === key);
              if (match) update({ emphasis: match.id });
            }}
            items={READING_THEMES}
          />
        </div>

        <div className="border-b border-[#e2e8f0] px-5 py-4 dark:border-[#334155]">
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-[var(--lh-text-primary)]">译文颜色</span>
            <div className="flex flex-wrap items-center gap-2">
              <ColorPicker
                aria-label="译文颜色"
                value={draftReading.textColor || '#1d5bd6'}
                onChange={(color) => {
                  const next = hexOf(color.toString('hex'));
                  if (next && next !== draftReading.textColor.toLowerCase())
                    update({ textColor: next });
                }}
              >
                <ColorPicker.Trigger
                  aria-label="打开取色器"
                  className="inline-flex size-10 items-center justify-center rounded-[10px] border border-[var(--lh-border)] bg-[var(--lh-surface)]"
                >
                  {draftReading.textColor ? (
                    <ColorSwatch color={draftReading.textColor} className="size-6 rounded-md" />
                  ) : (
                    <span className="size-6 rounded-md border border-dashed border-[var(--lh-border-strong)]" />
                  )}
                </ColorPicker.Trigger>
                <ColorPicker.Popover
                  placement="bottom start"
                  className="flex w-56 flex-col gap-3 p-3"
                >
                  <ColorSlider channel="hue" colorSpace="hsb" aria-label="色相">
                    <ColorSlider.Track>
                      <ColorSlider.Thumb />
                    </ColorSlider.Track>
                  </ColorSlider>
                  <ColorSlider channel="saturation" colorSpace="hsb" aria-label="饱和度">
                    <ColorSlider.Track>
                      <ColorSlider.Thumb />
                    </ColorSlider.Track>
                  </ColorSlider>
                  <ColorSlider channel="brightness" colorSpace="hsb" aria-label="明度">
                    <ColorSlider.Track>
                      <ColorSlider.Thumb />
                    </ColorSlider.Track>
                  </ColorSlider>
                  <ColorField aria-label="色值" className="w-full">
                    <ColorField.Group className="w-full">
                      <ColorField.Input />
                    </ColorField.Group>
                  </ColorField>
                </ColorPicker.Popover>
              </ColorPicker>
              {draftReading.textColor ? (
                <Button size="sm" variant="ghost" onPress={() => update({ textColor: '' })}>
                  跟随网页
                </Button>
              ) : null}
            </div>
            <p className="m-0 text-xs leading-5 text-[var(--lh-text-muted)]">
              在取色器中点选或填写色值。未设置时跟随网页。
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-3 border-b border-[#e2e8f0] px-5 py-4 dark:border-[#334155]">
          <MetricRow
            label="译文大小"
            min={50}
            max={200}
            step={5}
            digits={0}
            suffix="%"
            value={Math.round(draftReading.fontScale * 100)}
            onChange={(percent) => update({ fontScale: percent / 100 })}
          />
          <MetricRow
            label="行距"
            min={1.2}
            max={2.4}
            step={0.1}
            digits={1}
            suffix="倍"
            value={Number(draftReading.lineHeight.toFixed(1))}
            onChange={(lineHeight) => update({ lineHeight })}
          />
          <MetricRow
            label="段落间距"
            min={0}
            max={200}
            step={5}
            digits={0}
            suffix="%"
            value={Math.round(draftReading.paragraphGap * 100)}
            onChange={(percent) => update({ paragraphGap: percent / 100 })}
          />
        </div>

        <div className="grid items-start gap-4 border-b border-[#e2e8f0] px-5 py-4 sm:grid-cols-2 dark:border-[#334155]">
          <ExtSelect
            label="字体粗细"
            selectedKey={String(draftReading.fontWeight)}
            onSelectionChange={(key) => update({ fontWeight: Number(key) })}
            items={[
              { id: '400', label: '常规' },
              { id: '500', label: '中等' },
              { id: '600', label: '半粗' },
              { id: '700', label: '粗体' },
            ]}
          />
          <ExtControlSlot label="斜体">
            <Switch
              aria-label="斜体"
              size="sm"
              isSelected={draftReading.italic}
              onChange={(italic) => update({ italic })}
            >
              <Switch.Control>
                <Switch.Thumb />
              </Switch.Control>
            </Switch>
          </ExtControlSlot>
        </div>

        <div className="flex flex-col gap-3 px-5 py-4">
          <FontNameField
            key={draftReading.fontFamily}
            value={draftReading.fontFamily}
            onCommit={(fontFamily) => {
              if (fontFamily !== draftReading.fontFamily) update({ fontFamily });
            }}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button size="sm" variant="ghost" onPress={() => update(DEFAULT_READING)}>
              恢复默认
            </Button>
            {note ? <p className="m-0 text-xs text-[var(--lh-text-muted)]">{note}</p> : null}
          </div>
        </div>
      </section>

      <aside className="rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] p-5 min-[1200px]:sticky min-[1200px]:top-4 min-[1200px]:col-start-2 min-[1200px]:row-span-2 min-[1200px]:row-start-1">
        <h2 className="m-0 text-sm font-medium text-[var(--lh-text-primary)]">样式示意</h2>
        <div className="mt-4">
          <ReadingPreview reading={draftReading} />
        </div>
      </aside>

      <section className="overflow-hidden rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] min-[1200px]:col-start-1">
        <h2 className="m-0 px-5 pt-4 pb-1 text-sm font-medium text-[var(--lh-text-primary)]">
          全部样式
        </h2>
        <RadioGroup
          aria-label="全部样式"
          value={draftReading.emphasis}
          onChange={(value) => {
            const match = READING_THEMES.find((item) => item.id === value);
            if (match) update({ emphasis: match.id });
          }}
          className="[&_[data-slot=radio]]:!mt-0"
        >
          {READING_THEMES.map((theme) => (
            <Radio
              key={theme.id}
              value={theme.id}
              className="group !mt-0 w-full border-t border-[var(--lh-border)] hover:bg-[var(--lh-accent-soft)]/50 data-[selected]:bg-[var(--lh-accent-soft)] data-[selected]:shadow-[inset_3px_0_0_var(--lh-accent)]"
            >
              <Radio.Content className="!flex !h-auto !min-h-24 !w-full !min-w-0 !flex-col !items-start !justify-start !gap-1.5 !px-5 !py-4 !text-left !font-normal !whitespace-normal">
                <span className="text-[0.85rem] font-semibold text-[var(--lh-text-primary)] group-data-[selected]:text-[var(--lh-accent-soft-ink)]">
                  {theme.label}
                </span>
                <span className="block w-full min-w-0 text-[0.95rem] leading-[1.7] font-normal break-words whitespace-normal">
                  <span
                    className={readingSampleClass(theme.id, 'group')}
                    style={readingPreviewStyle({
                      ...draftReading,
                      emphasis: theme.id,
                      paragraphGap: 0,
                    })}
                  >
                    {READING_SAMPLE_TARGET}
                  </span>
                </span>
              </Radio.Content>
            </Radio>
          ))}
        </RadioGroup>
      </section>
    </div>
  );
}

function hexOf(value: string): string {
  const raw = value.trim().toLowerCase();
  const next = raw.startsWith('#') ? raw : `#${raw}`;
  return /^#[0-9a-f]{6}$/.test(next) ? next : '';
}

function MetricRow({
  label,
  value,
  min,
  max,
  step,
  digits,
  suffix,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  digits: number;
  suffix: string;
  onChange: (value: number) => void;
}) {
  return (
    <div className="grid grid-cols-[5.5rem_11rem_auto] items-center gap-3">
      <span className="text-sm font-medium text-[var(--lh-text-primary)]">{label}</span>
      <Slider
        aria-label={label}
        className="!w-44 !gap-0"
        minValue={min}
        maxValue={max}
        step={step}
        value={value}
        onChange={(next) => {
          const resolved = Array.isArray(next) ? next[0] : next;
          if (typeof resolved !== 'number') return;
          const snapped = Number(resolved.toFixed(digits));
          if (snapped !== value) onChange(snapped);
        }}
      >
        <Slider.Track>
          <Slider.Fill />
          <Slider.Thumb />
        </Slider.Track>
      </Slider>
      <MetricValue
        key={`${label}-${value}`}
        label={label}
        value={value}
        min={min}
        max={max}
        step={step}
        digits={digits}
        suffix={suffix}
        onCommit={onChange}
      />
    </div>
  );
}

function MetricValue({
  label,
  value,
  min,
  max,
  step,
  digits,
  suffix,
  onCommit,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  digits: number;
  suffix: string;
  onCommit: (value: number) => void;
}) {
  const shown = value.toFixed(digits);
  const [text, setText] = useState(shown);
  return (
    <div className="flex items-center gap-1.5">
      <div className="w-16">
        <ExtTextField
          label=""
          ariaLabel={label}
          density="form"
          type="number"
          min={min}
          max={max}
          step={step}
          value={text}
          onChange={setText}
          onBlur={() => {
            const parsed = Number(text);
            if (!Number.isFinite(parsed)) {
              setText(shown);
              return;
            }
            const clamped = Math.min(max, Math.max(min, parsed));
            const snapped = Number((Math.round(clamped / step) * step).toFixed(digits));
            setText(snapped.toFixed(digits));
            if (snapped !== value) onCommit(snapped);
          }}
        />
      </div>
      <span className="w-4 text-xs text-[var(--lh-text-muted)]">{suffix}</span>
    </div>
  );
}

function FontNameField({ value, onCommit }: { value: string; onCommit: (value: string) => void }) {
  const [text, setText] = useState(value);
  return (
    <ExtTextField
      label="字体"
      description="填写本机已安装的字体名称。留空时跟随网页。"
      value={text}
      placeholder="例如 Noto Sans SC"
      onChange={setText}
      onBlur={() => onCommit(text)}
    />
  );
}
