import { describe, expect, it } from 'vitest';
import {
  rgbToOklab,
  sampleParagraphBackground,
  wrapTextLines,
} from '../src/features/capture/oklabOverlay';

function makeSolidPixels(w: number, h: number, r: number, g: number, b: number) {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    buf[i * 4] = r;
    buf[i * 4 + 1] = g;
    buf[i * 4 + 2] = b;
    buf[i * 4 + 3] = 255;
  }
  return buf;
}

describe('OKLab background sampling and line wrapping', () => {
  it('chooses dark text on light backgrounds and light text on dark backgrounds', () => {
    const white = rgbToOklab(255, 255, 255);
    const black = rgbToOklab(0, 0, 0);
    expect(white[0]).toBeGreaterThan(0.95);
    expect(black[0]).toBeLessThan(0.05);

    const lightSample = sampleParagraphBackground(
      makeSolidPixels(100, 100, 245, 247, 250),
      100,
      100,
      { x: 20, y: 20, width: 60, height: 30 },
    );
    expect(lightSample.isDark).toBe(false);
    expect(lightSample.textColor).toBe('#111827');

    const darkSample = sampleParagraphBackground(makeSolidPixels(100, 100, 24, 35, 48), 100, 100, {
      x: 20,
      y: 20,
      width: 60,
      height: 30,
    });
    expect(darkSample.isDark).toBe(true);
    expect(darkSample.textColor).toBe('#F8FAFC');
  });

  it('wraps CJK, Latin, and overlong single tokens within max width', () => {
    const measure = (s: string) => s.length * 10;
    const lines = wrapTextLines(measure, 'Hello world testing wrap', 120);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const line of lines) {
      expect(measure(line)).toBeLessThanOrEqual(120);
    }

    const cjk = wrapTextLines(measure, '这是一段需要按宽度自动换行的中文译文', 60);
    expect(cjk.length).toBeGreaterThanOrEqual(3);

    const overlongFirst = wrapTextLines(measure, 'Supercalifragilisticexpialidocious', 60);
    expect(overlongFirst.length).toBeGreaterThanOrEqual(5);
    for (const line of overlongFirst) {
      expect(measure(line)).toBeLessThanOrEqual(60);
    }
  });
});
