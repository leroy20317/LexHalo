#!/usr/bin/env node
/**
 * 从权威矢量母版导出完整桌面图标及托盘菜单资源。
 *
 * 依赖说明：
 * - 仅调用本地已安装的 @tauri-apps/cli 二进制脚本，不发起网络请求、不安装新依赖。
 * - 临时产物置于操作系统临时目录，验证数据头与图形尺寸后替换目标，脚本退出时清理。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const ICONS_DIR = path.join(REPO_ROOT, 'src-tauri', 'icons');
const MASTER_SVG = path.join(ICONS_DIR, 'icon.svg');
const TAURI_CLI = path.join(REPO_ROOT, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function runTauriIcon(args) {
  execFileSync(process.execPath, [TAURI_CLI, 'icon', ...args], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
}

function parsePngHeader(buf) {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('无效的 PNG 签名头');
  }
  const type = buf.subarray(12, 16).toString('ascii');
  if (type !== 'IHDR') {
    throw new Error('未找到 PNG IHDR 首块');
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return { width, height };
}

function verifyPureBlackRgb(buf, expectedWidth, expectedHeight) {
  parsePngHeader(buf);
  if (buf[24] !== 8 || buf[25] !== 6 || buf[26] !== 0 || buf[27] !== 0 || buf[28] !== 0) {
    throw new Error('模板 PNG 必须使用非交错的 8-bit RGBA 格式');
  }
  let offset = 8;
  const idatChunks = [];
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    if (type === 'IDAT') {
      idatChunks.push(buf.subarray(offset + 8, offset + 8 + len));
    }
    offset += 12 + len;
  }
  const decompressed = zlib.inflateSync(Buffer.concat(idatChunks));
  const bpp = 4;
  const rowLen = expectedWidth * bpp;
  if (decompressed.length !== expectedHeight * (rowLen + 1)) {
    throw new Error('模板 PNG 像素数据长度错误');
  }
  const pixels = Buffer.alloc(expectedWidth * expectedHeight * 4);
  let srcPos = 0;
  for (let y = 0; y < expectedHeight; y++) {
    const filter = decompressed[srcPos++];
    if (filter > 4) throw new Error('模板 PNG 滤波类型无效');
    const prevRow = (y - 1) * rowLen;
    const currRow = y * rowLen;
    for (let x = 0; x < rowLen; x++) {
      let val = decompressed[srcPos++];
      const a = x >= bpp ? pixels[currRow + x - bpp] : 0;
      const b = y > 0 ? pixels[prevRow + x] : 0;
      const c = y > 0 && x >= bpp ? pixels[prevRow + x - bpp] : 0;
      if (filter === 1) val = (val + a) & 0xff;
      else if (filter === 2) val = (val + b) & 0xff;
      else if (filter === 3) val = (val + Math.floor((a + b) / 2)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = (val + pr) & 0xff;
      }
      pixels[currRow + x] = val;
    }
  }

  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    if (r !== 0 || g !== 0 || b !== 0) {
      throw new Error(`检测到非纯黑像素: (${r}, ${g}, ${b})`);
    }
  }
  return pixels;
}

function verifyTemplateSeparation(buf, size) {
  const pixels = verifyPureBlackRgb(buf, size, size);
  const remaining = new Set();
  for (let i = 0; i < size * size; i++) {
    if (pixels[i * 4 + 3] >= 128) remaining.add(i);
  }
  let components = 0;
  while (remaining.size > 0) {
    components++;
    const seed = remaining.values().next().value;
    remaining.delete(seed);
    const stack = [seed];
    while (stack.length > 0) {
      const current = stack.pop();
      const x = current % size;
      const y = Math.floor(current / size);
      for (const [nx, ny] of [
        [x - 1, y],
        [x + 1, y],
        [x, y - 1],
        [x, y + 1],
      ]) {
        if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
        const next = ny * size + nx;
        if (remaining.delete(next)) stack.push(next);
      }
    }
  }
  if (components !== 2) throw new Error(`${size}px 模板未保留两片分离图形`);
}

function verifyIco(buf) {
  if (buf.length < 6) throw new Error('ICO 文件过小');
  const reserved = buf.readUInt16LE(0);
  const type = buf.readUInt16LE(2);
  const count = buf.readUInt16LE(4);
  if (reserved !== 0 || type !== 1 || count < 6) {
    throw new Error(`无效的 ICO 文件头 (count=${count})`);
  }
  const sizes = new Set();
  for (let i = 0; i < count; i++) {
    const entryOffset = 6 + i * 16;
    const w = buf[entryOffset] || 256;
    const h = buf[entryOffset + 1] || 256;
    if (w === h) sizes.add(w);
  }
  const required = [16, 24, 32, 48, 64, 256];
  for (const s of required) {
    if (!sizes.has(s)) {
      throw new Error(`ICO 缺失必要尺寸: ${s}`);
    }
  }
}

function verifyIcns(buf) {
  if (buf.length < 8) throw new Error('ICNS 文件过小');
  const magic = buf.subarray(0, 4).toString('ascii');
  if (magic !== 'icns') {
    throw new Error('无效的 ICNS 魔数');
  }
  const len = buf.readUInt32BE(4);
  if (len !== buf.length) {
    throw new Error(`ICNS 长度不匹配: 头部记录 ${len}, 实际 ${buf.length}`);
  }
}

function canonicalizeIcns(buf) {
  verifyIcns(buf);
  const chunks = [];
  let offset = 8;
  while (offset < buf.length) {
    if (offset + 8 > buf.length) throw new Error('ICNS 子图头不完整');
    const length = buf.readUInt32BE(offset + 4);
    if (length < 8 || offset + length > buf.length) throw new Error('ICNS 子图长度无效');
    chunks.push(buf.subarray(offset, offset + length));
    offset += length;
  }
  chunks.sort(Buffer.compare);
  return Buffer.concat([buf.subarray(0, 8), ...chunks]);
}

function main() {
  if (!fs.existsSync(MASTER_SVG)) {
    throw new Error(`权威母版未找到: ${MASTER_SVG}`);
  }
  if (!fs.existsSync(TAURI_CLI)) {
    throw new Error(`Tauri CLI 未找到: ${TAURI_CLI}`);
  }

  const masterContent = fs.readFileSync(MASTER_SVG, 'utf8');
  const brandMarkMatch = masterContent.match(/<g id="brand-mark"[\s\S]*?<\/g>/);
  if (!brandMarkMatch) {
    throw new Error('未在 icon.svg 中提取到 id="brand-mark" 分组');
  }
  const brandMarkGroup = brandMarkMatch[0];

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lexhalo-icons-'));

  try {
    const defaultOut = path.join(tmpRoot, 'default');
    const pngOut = path.join(tmpRoot, 'png');
    const tmplOut = path.join(tmpRoot, 'template');
    const menuOut = path.join(tmpRoot, 'menu');
    fs.mkdirSync(defaultOut, { recursive: true });
    fs.mkdirSync(pngOut, { recursive: true });
    fs.mkdirSync(tmplOut, { recursive: true });
    fs.mkdirSync(menuOut, { recursive: true });

    // 1. 导出完整 macOS ICNS、Windows ICO 及默认应用 PNG
    runTauriIcon([MASTER_SVG, '-o', defaultOut]);

    // 2. 导出全部标准正方形应用 PNG 尺寸及 1024px icon.png
    runTauriIcon([MASTER_SVG, '-o', pngOut, '--png', '16,24,32,48,64,128,512,1024']);

    // 3. 派生 mark.svg 与 mark-light.svg
    const markBlack = brandMarkGroup.replace(/fill="#[A-Fa-f0-9]+"/g, 'fill="#000000"');
    const markWhite = brandMarkGroup.replace(/fill="#[A-Fa-f0-9]+"/g, 'fill="#FFFFFF"');
    const markSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">\n  ${markBlack}\n</svg>\n`;
    const markLightSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">\n  ${markWhite}\n</svg>\n`;

    // 4. 小尺寸模板保持两处断口，图形轮廓不变。
    let segmentIndex = 0;
    const offsets = [
      [-20, -12],
      [20, 12],
    ];
    const templateMark = markBlack.replace(/<path\b[^>]*\/>/g, (segment) => {
      const offset = offsets[segmentIndex++];
      if (!offset) throw new Error('品牌母版超过两片图形');
      return `<g transform="translate(${offset[0]} ${offset[1]})">${segment}</g>`;
    });
    if (segmentIndex !== 2) throw new Error('品牌母版必须包含两片图形');
    const templateSvgPath = path.join(tmpRoot, 'status-template-source.svg');
    const templateSvgContent = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <g transform="translate(512 512) scale(1.14) translate(-512 -512)">
    ${templateMark}
  </g>
</svg>\n`;
    fs.writeFileSync(templateSvgPath, templateSvgContent, 'utf8');
    runTauriIcon([templateSvgPath, '-o', tmplOut, '--png', '16,18,24,32,72']);
    for (const size of [16, 18, 24, 32, 72]) {
      verifyTemplateSeparation(fs.readFileSync(path.join(tmplOut, `${size}x${size}.png`)), size);
    }

    // 5. 导出菜单项 PNG。
    const menuNames = [
      'menu-input',
      'menu-selection',
      'menu-screenshot',
      'menu-ocr',
      'menu-settings',
      'menu-clipboard-translate',
      'menu-file-ocr',
      'menu-clipboard-ocr',
      'menu-silent-ocr',
      'menu-ocr-window',
    ];
    for (const name of menuNames) {
      const svgPath = path.join(ICONS_DIR, `${name}.svg`);
      if (!fs.existsSync(svgPath)) {
        throw new Error(`菜单母版未找到: ${svgPath}`);
      }
      const singleOut = path.join(menuOut, name);
      fs.mkdirSync(singleOut, { recursive: true });
      runTauriIcon([svgPath, '-o', singleOut, '--png', '36']);
      fs.copyFileSync(path.join(singleOut, '36x36.png'), path.join(menuOut, `${name}.png`));
    }

    // 校验与组装最终交付清单
    const targets = [];

    // 应用级 PNG
    const pngSizes = [
      { name: '16x16.png', size: 16, src: path.join(pngOut, '16x16.png') },
      { name: '24x24.png', size: 24, src: path.join(pngOut, '24x24.png') },
      { name: '32x32.png', size: 32, src: path.join(pngOut, '32x32.png') },
      { name: '48x48.png', size: 48, src: path.join(pngOut, '48x48.png') },
      { name: '64x64.png', size: 64, src: path.join(pngOut, '64x64.png') },
      { name: '128x128.png', size: 128, src: path.join(pngOut, '128x128.png') },
      { name: '128x128@2x.png', size: 256, src: path.join(defaultOut, '128x128@2x.png') },
      { name: '512x512.png', size: 512, src: path.join(pngOut, '512x512.png') },
      { name: 'icon.png', size: 1024, src: path.join(pngOut, '1024x1024.png') },
    ];

    for (const p of pngSizes) {
      const buf = fs.readFileSync(p.src);
      const { width, height } = parsePngHeader(buf);
      if (width !== p.size || height !== p.size) {
        throw new Error(
          `PNG 尺寸错误: ${p.name} 期望 ${p.size}x${p.size}, 实际 ${width}x${height}`,
        );
      }
      targets.push({ file: p.name, buf });
    }

    // ICO 与 ICNS
    const icoBuf = fs.readFileSync(path.join(defaultOut, 'icon.ico'));
    verifyIco(icoBuf);
    targets.push({ file: 'icon.ico', buf: icoBuf });

    const icnsBuf = canonicalizeIcns(fs.readFileSync(path.join(defaultOut, 'icon.icns')));
    verifyIcns(icnsBuf);
    targets.push({ file: 'icon.icns', buf: icnsBuf });

    // 托盘彩色与模板
    const statusColorBuf = fs.readFileSync(path.join(pngOut, '32x32.png'));
    const statusColorHeader = parsePngHeader(statusColorBuf);
    if (statusColorHeader.width !== 32 || statusColorHeader.height !== 32) {
      throw new Error('status-color.png 尺寸错误');
    }
    targets.push({ file: 'status-color.png', buf: statusColorBuf });

    const statusTemplateBuf = fs.readFileSync(path.join(tmplOut, '72x72.png'));
    const tmplHeader = parsePngHeader(statusTemplateBuf);
    if (tmplHeader.width !== 72 || tmplHeader.height !== 72) {
      throw new Error('status-template.png 尺寸错误');
    }
    verifyPureBlackRgb(statusTemplateBuf, 72, 72);
    targets.push({ file: 'status-template.png', buf: statusTemplateBuf });

    // 菜单图标
    for (const name of menuNames) {
      const file = `${name}.png`;
      const buf = fs.readFileSync(path.join(menuOut, file));
      const { width, height } = parsePngHeader(buf);
      if (width !== 36 || height !== 36) {
        throw new Error(`菜单图标尺寸错误: ${file}`);
      }
      verifyPureBlackRgb(buf, 36, 36);
      targets.push({ file, buf });
    }

    // 写入矢量派生产物
    fs.writeFileSync(path.join(ICONS_DIR, 'mark.svg'), markSvg, 'utf8');
    fs.writeFileSync(path.join(ICONS_DIR, 'mark-light.svg'), markLightSvg, 'utf8');
    fs.writeFileSync(path.join(ICONS_DIR, 'status-template.svg'), templateSvgContent, 'utf8');

    // 写入所有已校验二进制资源
    for (const t of targets) {
      fs.writeFileSync(path.join(ICONS_DIR, t.file), t.buf);
    }

    console.log(`图标生成完毕，已更新 ${targets.length} 项二进制资源及派生矢量母版。`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main();
