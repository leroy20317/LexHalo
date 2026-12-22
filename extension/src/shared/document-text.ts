export const DOCUMENT_CHAR_LIMIT = 200_000;
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const CHUNK_CHARS = 4000;
const PARAGRAPH_LIMIT = 2000;

export function limitDocument(text: string): { text: string; truncated: boolean } {
  const chars = [...text];
  if (chars.length <= DOCUMENT_CHAR_LIMIT) return { text, truncated: false };
  return { text: chars.slice(0, DOCUMENT_CHAR_LIMIT).join(''), truncated: true };
}

export function splitDocument(text: string, limit = CHUNK_CHARS): string[] {
  const chunks: string[] = [];
  let buf = '';
  const push = (piece: string) => {
    const chars = [...piece];
    if (chars.length <= limit) {
      if (piece.trim()) chunks.push(piece);
      return;
    }
    for (let index = 0; index < chars.length; index += limit) {
      const slice = chars.slice(index, index + limit).join('');
      if (slice.trim()) chunks.push(slice);
    }
  };
  for (const para of text.split('\n')) {
    const next = buf ? `${buf}\n${para}` : para;
    if ([...next].length > limit) {
      if (buf) push(buf);
      buf = '';
      push(para);
    } else {
      buf = next;
    }
  }
  if (buf.trim()) chunks.push(buf);
  return chunks;
}

export async function extractDocument(name: string, bytes: Uint8Array): Promise<string> {
  if (bytes.byteLength === 0) throw new Error('文件是空的');
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw new Error('文件超过 10MB');
  const ext = name.toLowerCase().split('.').pop() ?? '';
  const known = [
    'txt',
    'md',
    'markdown',
    'csv',
    'json',
    'srt',
    'vtt',
    'log',
    'html',
    'htm',
    'docx',
    'epub',
    'pdf',
  ];
  if (!known.includes(ext) && !isZip(bytes) && !isPdf(bytes)) {
    throw new Error('只能打开文本、网页、Word、EPUB 或含文字的 PDF');
  }
  const text = (await sourceText(ext, bytes)).split('\0').join('').trim();
  if (!text) throw new Error('这份文件没有可提取的文字');
  return text;
}

async function sourceText(ext: string, bytes: Uint8Array): Promise<string> {
  if (ext === 'docx') return docxText(await unzip(bytes));
  if (ext === 'epub') return epubText(await unzip(bytes));
  if (ext === 'pdf' || isPdf(bytes)) return pdfText(bytes);
  if (ext === 'html' || ext === 'htm') return htmlToText(decodeUtf8(bytes));
  if (isZip(bytes)) {
    const files = await unzip(bytes);
    return files.has('word/document.xml') ? docxText(files) : epubText(files);
  }
  return decodeUtf8(bytes);
}

function isZip(bytes: Uint8Array): boolean {
  return bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
}

function isPdf(bytes: Uint8Array): boolean {
  return (
    bytes.length > 4 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46
  );
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function decodeLatin1(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return out;
}

async function unzip(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const files = new Map<string, Uint8Array>();
  let offset = 0;
  while (offset + 30 <= bytes.length) {
    if (view.getUint32(offset, true) !== 0x04034b50) break;
    const method = view.getUint16(offset + 8, true);
    const compSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    if (dataStart + compSize > bytes.length) break;
    const name = new TextDecoder().decode(bytes.subarray(nameStart, nameStart + nameLen));
    const compressed = bytes.subarray(dataStart, dataStart + compSize);
    if (!name.endsWith('/') && compSize > 0) {
      if (method === 0) files.set(name, compressed);
      else if (method === 8) {
        try {
          files.set(name, await inflate(compressed, false));
        } catch {
          try {
            files.set(name, await inflate(compressed, true));
          } catch {
            /* 跳过无法解压的条目 */
          }
        }
      }
    }
    offset = dataStart + compSize;
  }
  if (files.size === 0) throw new Error('无法读取压缩包');
  return files;
}

async function inflate(bytes: Uint8Array, raw: boolean): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy])
    .stream()
    .pipeThrough(new DecompressionStream(raw ? 'deflate-raw' : 'deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function docxText(files: Map<string, Uint8Array>): string {
  const xml = files.get('word/document.xml');
  if (!xml) throw new Error('这份文档没有正文');
  const marked = decodeUtf8(xml)
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:br\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n');
  return htmlToText(marked);
}

function epubText(files: Map<string, Uint8Array>): string {
  const names = epubOrder(files);
  const parts = names.map((name) => htmlToText(decodeUtf8(files.get(name) ?? new Uint8Array())));
  const text = parts.filter(Boolean).join('\n\n').trim();
  if (!text) throw new Error('这份电子书没有可提取的文字');
  return text;
}

function epubOrder(files: Map<string, Uint8Array>): string[] {
  const fallback = [...files.keys()]
    .filter((name) => /\.(xhtml|html|htm)$/i.test(name) && !/(^|\/)(nav|toc)\b/i.test(name))
    .sort();
  const container = files.get('META-INF/container.xml');
  if (!container) return fallback;
  const full = decodeUtf8(container).match(/full-path="([^"]+)"/)?.[1];
  const opf = full ? files.get(full) : undefined;
  if (!full || !opf) return fallback;
  const opfText = decodeUtf8(opf);
  const base = full.includes('/') ? full.slice(0, full.lastIndexOf('/') + 1) : '';
  const manifest = new Map<string, string>();
  for (const tag of opfText.match(/<item\b[^>]*>/g) ?? []) {
    const id = tag.match(/\bid="([^"]+)"/)?.[1];
    const href = tag.match(/\bhref="([^"]+)"/)?.[1];
    if (id && href) manifest.set(id, decodeURIComponent(href));
  }
  const ordered: string[] = [];
  for (const tag of opfText.match(/<itemref\b[^>]*>/g) ?? []) {
    const id = tag.match(/\bidref="([^"]+)"/)?.[1];
    const href = id ? manifest.get(id) : undefined;
    if (!href) continue;
    const path = `${base}${href}`.replace(/^\.\//, '');
    if (files.has(path)) ordered.push(path);
  }
  return ordered.length > 0 ? ordered : fallback;
}

export function htmlToText(value: string): string {
  const stripped = value
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<\/(p|div|h[1-6]|li|tr|br|w:p)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(stripped)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => safeChar(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num: string) => safeChar(Number(num)));
}

function safeChar(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
  return String.fromCodePoint(code);
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  const pieces: string[] = [];
  const latin = decodeLatin1(bytes);
  const direct = extractPdfStreamText(latin);
  if (direct) pieces.push(direct);

  const marker = /\/FlateDecode[\s\S]{0,120}?stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = marker.exec(latin))) {
    const start = match.index + match[0].length;
    const end = latin.indexOf('endstream', start);
    if (end < 0) break;
    let stop = end;
    if (bytes[stop - 1] === 0x0a) stop -= 1;
    if (bytes[stop - 1] === 0x0d) stop -= 1;
    const compressed = bytes.subarray(start, Math.max(start, stop));
    let decoded: Uint8Array | null = null;
    try {
      decoded = await inflate(compressed, false);
    } catch {
      try {
        decoded = await inflate(compressed, true);
      } catch {
        /* 跳过无法解压的内容流 */
      }
    }
    if (decoded) {
      const part = extractPdfStreamText(decodeLatin1(decoded));
      if (part) pieces.push(part);
    }
  }
  return pieces
    .join('\n\n')
    .replace(/[^\S\n]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeHexPdfString(hexRaw: string): string {
  const hex = hexRaw.replace(/\s+/g, '');
  if (hex.length < 2 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return '';
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i]! << 8) | bytes[i + 1]!;
      if (code >= 0x20 || code === 0x0a || code === 0x0d || code === 0x09) {
        out += String.fromCharCode(code);
      }
    }
    return out;
  }
  const text = new TextDecoder('latin1').decode(bytes);
  return /^[\t\r\n\x20-\x7e\u00a0-\u00ff]*$/.test(text) ? text : '';
}

function readPdfLiteral(source: string, openParenIndex: number): { text: string; end: number } {
  let cursor = openParenIndex + 1;
  let depth = 1;
  let buf = '';
  while (cursor < source.length && depth > 0) {
    const ch = source[cursor];
    if (ch === '\\') {
      const next = source[cursor + 1] ?? '';
      if (next === 'n') buf += '\n';
      else if (next === 'r') buf += '\r';
      else if (next === 't') buf += '\t';
      else if (next === '(' || next === ')' || next === '\\') buf += next;
      else if (next >= '0' && next <= '7') {
        const octal = source.slice(cursor + 1, cursor + 4).match(/^[0-7]{1,3}/)?.[0] ?? next;
        buf += String.fromCharCode(Number.parseInt(octal, 8));
        cursor += 1 + octal.length;
        continue;
      } else buf += next;
      cursor += 2;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      buf += ch;
      cursor += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) break;
      buf += ch;
      cursor += 1;
      continue;
    }
    buf += ch;
    cursor += 1;
  }
  return { text: buf, end: cursor };
}

function isPdfDelimiter(ch: string | undefined): boolean {
  return ch === undefined || /[\s[\]()<>/{}%]/.test(ch);
}

function extractPdfStreamText(source: string): string {
  const blocks: string[] = [];
  let inBlock = false;
  let blockStart = 0;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '(') {
      i = readPdfLiteral(source, i).end;
      continue;
    }
    if (ch === '<') {
      if (source[i + 1] === '<') {
        i += 1;
        continue;
      }
      const close = source.indexOf('>', i + 1);
      if (close > i) {
        i = close;
        continue;
      }
    }
    if (ch === '%') {
      const nl = source.indexOf('\n', i + 1);
      i = nl < 0 ? source.length : nl;
      continue;
    }
    if (
      !inBlock &&
      ch === 'B' &&
      source[i + 1] === 'T' &&
      isPdfDelimiter(source[i - 1]) &&
      isPdfDelimiter(source[i + 2])
    ) {
      inBlock = true;
      blockStart = i + 2;
      i += 1;
      continue;
    }
    if (
      inBlock &&
      ch === 'E' &&
      source[i + 1] === 'T' &&
      isPdfDelimiter(source[i - 1]) &&
      isPdfDelimiter(source[i + 2])
    ) {
      const lines = parsePdfTextBlock(source.slice(blockStart, i));
      if (lines) blocks.push(lines);
      inBlock = false;
      i += 1;
    }
  }
  return blocks.join('\n\n').trim();
}

function pushPdfChunk(chunks: string[], raw: string): void {
  const clean = raw.replace(/[^\S\n]+/g, ' ').trim();
  if (clean && /[\p{L}\p{N}]/u.test(clean)) chunks.push(clean);
}

function parsePdfTextBlock(block: string): string {
  const out: string[] = [];
  let line = '';
  const flushLine = (doubleBreak = false) => {
    const clean = line.replace(/[^\S\n]+/g, ' ').trim();
    if (clean && /[\p{L}\p{N}]/u.test(clean)) {
      out.push(clean);
      if (doubleBreak) out.push('');
    }
    line = '';
  };

  for (let i = 0; i < block.length; i += 1) {
    const ch = block[i];
    if (ch === '(') {
      const lit = readPdfLiteral(block, i);
      const after = block.slice(lit.end + 1, lit.end + 16);
      if (/^\s*(Tj|'|")/.test(after)) {
        line += (line ? ' ' : '') + lit.text;
        if (/^\s*['"]/.test(after)) flushLine(false);
      }
      i = lit.end;
      continue;
    }
    if (ch === '<' && block[i + 1] !== '<') {
      const close = block.indexOf('>', i + 1);
      if (close > i) {
        const after = block.slice(close + 1, close + 16);
        if (/^\s*(Tj|'|")/.test(after)) {
          const decoded = decodeHexPdfString(block.slice(i + 1, close));
          if (decoded) line += (line ? ' ' : '') + decoded;
          if (/^\s*['"]/.test(after)) flushLine(false);
        }
        i = close;
        continue;
      }
    }
    if (ch === '[') {
      let cursor = i + 1;
      let combined = '';
      while (cursor < block.length && block[cursor] !== ']') {
        if (block[cursor] === '(') {
          const lit = readPdfLiteral(block, cursor);
          combined += lit.text;
          cursor = lit.end + 1;
        } else if (block[cursor] === '<') {
          const close = block.indexOf('>', cursor + 1);
          if (close < 0) break;
          combined += decodeHexPdfString(block.slice(cursor + 1, close));
          cursor = close + 1;
        } else {
          cursor += 1;
        }
      }
      const after = block.slice(cursor + 1, cursor + 16);
      if (/^\s*TJ/.test(after) && combined) {
        line += (line ? ' ' : '') + combined;
      }
      i = cursor;
      continue;
    }
    if (ch === 'T' && (block[i + 1] === '*' || block[i + 1] === 'd' || block[i + 1] === 'D')) {
      const prev = i > 0 ? (block[i - 1] ?? ' ') : ' ';
      const next = block[i + 2] ?? ' ';
      if (/\s/.test(prev) && /\s/.test(next)) {
        if (block[i + 1] === '*') {
          flushLine(false);
        } else {
          const nums = block
            .slice(Math.max(0, i - 32), i)
            .trim()
            .split(/\s+/);
          const dy = Number(nums[nums.length - 1]);
          if (Number.isFinite(dy) && Math.abs(dy) >= 20) flushLine(true);
          else if (Number.isFinite(dy) && Math.abs(dy) >= 6) flushLine(false);
        }
        i += 1;
      }
    }
  }
  flushLine(false);
  const chunks: string[] = [];
  for (const item of out) {
    if (item === '') {
      if (chunks.length > 0 && chunks[chunks.length - 1] !== '') chunks.push('');
    } else {
      pushPdfChunk(chunks, item);
    }
  }
  return chunks
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function splitParagraphs(text: string, limit = PARAGRAPH_LIMIT): string[] {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];
  const rawBlocks = /\n\s*\n/.test(normalized)
    ? normalized.split(/\n\s*\n+/)
    : normalized.split('\n');
  const out: string[] = [];
  for (const block of rawBlocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    if ([...trimmed].length <= limit) {
      out.push(trimmed);
    } else {
      out.push(...splitDocument(trimmed, limit));
    }
  }
  return out;
}

export function formatBilingualMarkdown(
  title: string,
  pairs: { source: string; translation: string }[],
): string {
  const safeTitle = title.trim() || '文档双语阅读';
  const lines = [`# ${safeTitle}`, ''];
  for (const pair of pairs) {
    lines.push(pair.source.trim(), '');
    const translated = pair.translation.trim();
    if (translated) {
      const quoted = translated
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      lines.push(quoted, '');
    }
  }
  return lines.join('\n').trim() + '\n';
}

export function formatTranslationText(pairs: { translation: string }[]): string {
  return (
    pairs
      .map((pair) => pair.translation.trim())
      .filter(Boolean)
      .join('\n\n') + '\n'
  );
}
