/**
 * FR-30 原图覆盖译文：OKLab 感知色空间背景采样聚类、对比度选色与自适应排版渲染。
 */

export interface OcrBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OcrLineBox {
  text: string;
  quad: [[number, number], [number, number], [number, number], [number, number]];
  confidence: number;
  paragraphHint?: number;
}

export interface OcrParagraphBox {
  id: number;
  lineIndices: number[];
  text: string;
  bounds: OcrBounds;
  orientation: 'horizontal' | 'vertical' | string;
}

export interface SampledRegionStyle {
  bgRgb: [number, number, number];
  bgCss: string;
  textColor: string;
  isDark: boolean;
}

function srgbToLinear(channel: number): number {
  const v = channel / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

export function rgbToOklab(r: number, g: number, b: number): [number, number, number] {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function oklabDistSq(a: [number, number, number], b: [number, number, number]): number {
  const dl = a[0] - b[0];
  const da = a[1] - b[1];
  const db = a[2] - b[2];
  return dl * dl + da * da + db * db;
}

export function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

/**
 * 对段落边界周围环带与内部网格采样，在 OKLab 空间聚类主背景色并选出高对比度文字颜色。
 */
export function sampleParagraphBackground(
  pixels: Uint8ClampedArray,
  imgW: number,
  imgH: number,
  bounds: OcrBounds,
): SampledRegionStyle {
  const samples: Array<{
    rgb: [number, number, number];
    lab: [number, number, number];
    w: number;
  }> = [];

  const pushPixel = (px: number, py: number, weight: number) => {
    const x = Math.min(imgW - 1, Math.max(0, Math.round(px)));
    const y = Math.min(imgH - 1, Math.max(0, Math.round(py)));
    const idx = (y * imgW + x) * 4;
    if (idx + 3 >= pixels.length) return;
    const r = pixels[idx] ?? 255;
    const g = pixels[idx + 1] ?? 255;
    const b = pixels[idx + 2] ?? 255;
    const alpha = pixels[idx + 3] ?? 255;
    if (alpha < 16) return;
    const rgb: [number, number, number] = [r, g, b];
    samples.push({ rgb, lab: rgbToOklab(rgb[0], rgb[1], rgb[2]), w: weight });
  };

  const pad = Math.min(6, Math.max(2, Math.round(bounds.height * 0.15)));
  const steps = 16;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = bounds.x + bounds.width * t;
    const y = bounds.y + bounds.height * t;
    // 环带样本权重更高（主要反映文字周围真实底色）
    pushPixel(x, bounds.y - pad, 3);
    pushPixel(x, bounds.y + bounds.height + pad, 3);
    pushPixel(bounds.x - pad, y, 3);
    pushPixel(bounds.x + bounds.width + pad, y, 3);
  }
  // 稀疏内部网格作为补充
  for (let gx = 1; gx <= 5; gx++) {
    for (let gy = 1; gy <= 5; gy++) {
      pushPixel(bounds.x + (bounds.width * gx) / 6, bounds.y + (bounds.height * gy) / 6, 1);
    }
  }

  const firstSample = samples[0];
  if (!firstSample) {
    return {
      bgRgb: [255, 255, 255],
      bgCss: 'rgba(255, 255, 255, 0.94)',
      textColor: '#111827',
      isDark: false,
    };
  }

  // 在 OKLab 半径内找出权重最大的主色簇
  const radiusSq = 0.045 * 0.045;
  let bestClusterWeight = -1;
  let bestRgb: [number, number, number] = firstSample.rgb;

  // 均匀挑选最多 16 个种子加速聚类
  const seedStride = Math.max(1, Math.floor(samples.length / 16));
  for (let i = 0; i < samples.length; i += seedStride) {
    const seed = samples[i];
    if (!seed) continue;
    let wSum = 0;
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    for (const s of samples) {
      if (oklabDistSq(seed.lab, s.lab) <= radiusSq) {
        wSum += s.w;
        rSum += s.rgb[0] * s.w;
        gSum += s.rgb[1] * s.w;
        bSum += s.rgb[2] * s.w;
      }
    }
    if (wSum > bestClusterWeight) {
      bestClusterWeight = wSum;
      bestRgb = [Math.round(rSum / wSum), Math.round(gSum / wSum), Math.round(bSum / wSum)];
    }
  }

  const lum = relativeLuminance(bestRgb[0], bestRgb[1], bestRgb[2]);
  const isDark = lum < 0.36;
  return {
    bgRgb: bestRgb,
    bgCss: `rgba(${bestRgb[0]}, ${bestRgb[1]}, ${bestRgb[2]}, 0.95)`,
    textColor: isDark ? '#F8FAFC' : '#111827',
    isDark,
  };
}

export function wrapTextLines(
  measureWidth: (text: string) => number,
  text: string,
  maxWidth: number,
): string[] {
  const safeWidth = Math.max(20, maxWidth);
  const rawParagraphs = text.split(/\r?\n/);
  const out: string[] = [];

  for (const para of rawParagraphs) {
    if (!para.trim()) {
      out.push('');
      continue;
    }
    // 按空格拆英文词，同时允许 CJK 逐字换行
    const tokens = para.match(
      /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]|[^\s\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+|\s+/g,
    ) ?? [para];
    const pushOverlong = (word: string): string => {
      let rest = word;
      while (rest.length > 1 && measureWidth(rest) > safeWidth) {
        let cut = rest.length - 1;
        while (cut > 1 && measureWidth(rest.slice(0, cut)) > safeWidth) {
          cut -= 1;
        }
        out.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      return rest;
    };

    let current = '';
    for (const token of tokens) {
      const candidate = current + token;
      if (current && measureWidth(candidate.trimEnd()) > safeWidth) {
        out.push(current.trimEnd());
        current = pushOverlong(token.trimStart());
      } else if (!current && measureWidth(token.trimEnd()) > safeWidth) {
        current = pushOverlong(token.trimStart());
      } else {
        current = candidate;
      }
    }
    if (current.trimEnd()) {
      out.push(current.trimEnd());
    }
  }
  return out;
}

export function renderTranslatedImageToCanvas(
  canvas: HTMLCanvasElement,
  image: HTMLImageElement,
  paragraphs: OcrParagraphBox[],
  translations: Record<number, string>,
): string {
  const imgW = image.naturalWidth || image.width;
  const imgH = image.naturalHeight || image.height;
  canvas.width = imgW;
  canvas.height = imgH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('无法初始化图像渲染画布');
  }
  ctx.drawImage(image, 0, 0, imgW, imgH);
  const imageData = ctx.getImageData(0, 0, imgW, imgH);

  for (const para of paragraphs) {
    const translated = (translations[para.id] ?? '').trim();
    if (!translated) continue;
    const { x, y, width, height } = para.bounds;
    if (width <= 2 || height <= 2) continue;

    const style = sampleParagraphBackground(imageData.data, imgW, imgH, para.bounds);
    const expand = Math.min(4, Math.max(1, Math.round(height * 0.08)));
    const rx = Math.max(0, x - expand);
    const ry = Math.max(0, y - expand);
    const rw = Math.min(imgW - rx, width + expand * 2);
    const rh = Math.min(imgH - ry, height + expand * 2);
    const radius = Math.min(6, Math.max(2, Math.round(Math.min(rw, rh) * 0.14)));

    // 柔和圆角覆盖原文区域
    ctx.save();
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(rx, ry, rw, rh, radius);
    } else {
      ctx.rect(rx, ry, rw, rh);
    }
    ctx.fillStyle = style.bgCss;
    ctx.fill();
    ctx.clip();

    // 二分寻找最大不溢出字号
    const padX = Math.min(6, Math.max(2, rw * 0.04));
    const padY = Math.min(4, Math.max(1, rh * 0.04));
    const innerW = Math.max(16, rw - padX * 2);
    const innerH = Math.max(12, rh - padY * 2);

    let low = 9;
    let high = Math.min(72, Math.max(12, Math.round(innerH * 0.85)));
    let bestSize = low;
    ctx.font = `500 ${bestSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`;
    let bestLines: string[] = wrapTextLines((s) => ctx.measureText(s).width, translated, innerW);

    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      ctx.font = `500 ${mid}px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`;
      const lines = wrapTextLines((s) => ctx.measureText(s).width, translated, innerW);
      const lineHeight = mid * 1.24;
      if (lines.length * lineHeight <= innerH + 2) {
        bestSize = mid;
        bestLines = lines;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    ctx.font = `500 ${bestSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`;
    ctx.fillStyle = style.textColor;
    ctx.textBaseline = 'top';
    const lineHeight = bestSize * 1.24;
    const totalTextH = bestLines.length * lineHeight;
    const startY = ry + padY + Math.max(0, (innerH - totalTextH) / 2);

    for (let i = 0; i < bestLines.length; i++) {
      ctx.fillText(bestLines[i] ?? '', rx + padX, startY + i * lineHeight, innerW);
    }
    ctx.restore();
  }

  return canvas.toDataURL('image/png');
}
