/**
 * Text processing utilities for EXP-02:
 * - Paragraph formatting & line-break hyphenation repair while preserving markdown code blocks,
 *   fenced code (``` and ~~~), indented code, inline code, markdown tables, lists & blockquotes.
 * - Naming format transformations (camelCase, snake_case, PascalCase, kebab-case, CONSTANT_CASE).
 * - Long text chunking with stable IDs, accurate Unicode code point counting (no surrogate splitting),
 *   bounded single-paragraph splitting, lossless delimiter preservation, and strict reassembly.
 */

export const MAX_INPUT_CHARS = 20_000;

/**
 * Counts Unicode code points in a string (treating surrogate pairs as 1 code point).
 */
export function countCodePoints(str: string): number {
  return Array.from(str).length;
}

/**
 * Converts a string into an array of individual Unicode code point strings.
 * Guarantees no surrogate pair is ever split.
 */
export function toCodePoints(str: string): string[] {
  return Array.from(str);
}

/**
 * Helper to process a normal paragraph:
 * 1. Protects inline code (`...` or ``...``) with unique placeholders.
 * 2. Un-hyphenates line-end words: word-\nword -> wordword (supporting Unicode letters & digits).
 * 3. Merges soft-wrapped lines in ordinary text by trimming and single-space joining.
 * 4. Restores inline code placeholders exactly.
 */
function processNormalParagraph(text: string): string {
  if (!text.trim()) return text;

  // Protect inline code spans
  const inlineMap: string[] = [];
  const inlineRegex = /(`+)([\s\S]*?)\1/g;
  let safe = text.replace(inlineRegex, (m) => {
    const idx = inlineMap.length;
    inlineMap.push(m);
    return `\uE001__INLINE_CODE_${idx}__\uE001`;
  });

  // Un-hyphenate line-end words in normal text
  safe = safe.replace(/(?<!-)([\p{L}\p{N}])-[ \t]*\r?\n[ \t]*([\p{L}\p{N}])(?!-)/gu, '$1$2');

  // Merge soft-wrapped lines
  const lines = safe.split(/\r?\n/);
  const merged = lines
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' ');

  // Restore inline code
  return merged.replace(/\uE001__INLINE_CODE_(\d+)__\uE001/g, (_, idStr) => {
    const id = parseInt(idStr, 10);
    return inlineMap[id] ?? '';
  });
}

/**
 * Format paragraphs:
 * 1. Preserves fenced code blocks (```...``` and ~~~...~~~) and indented code (4 spaces / tabs) untouched.
 * 2. Preserves markdown tables, lists (*, -, +, 1.), blockquotes (>), and inline code untouched.
 * 3. Preserves CRLF and blank line separation structure.
 * 4. Un-hyphenates line ends in ordinary paragraphs.
 * 5. Merges soft wraps within ordinary paragraphs.
 */
export function formatParagraphs(text: string): { formatted: string; changed: boolean } {
  if (!text) return { formatted: '', changed: false };
  if (!text.trim()) return { formatted: text, changed: false };

  // Fence boundaries are line based, including an unclosed fence through EOF.
  const lines = text.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g)?.filter(Boolean) ?? [];
  const parts: string[] = [];
  let plain = '';
  let fence: { marker: string; length: number } | undefined;

  const flushPlain = () => {
    if (!plain) return;
    const blocks = plain.split(/(\r?\n(?:[ \t]*\r?\n)+)/);
    parts.push(
      blocks
        .map((block, index) => {
          if (index % 2 || !block.trim()) return block;
          // Conservatively preserve structured Markdown/HTML blocks and code.
          if (
            block
              .split(/\r?\n/)
              .some((line) =>
                /^(?: {4}|\t)|^\s*(?:[*+-]|\d+[.)]|>|#{1,6})\s|^\s*>\s*$|^\s*<\/?[A-Za-z!]|^\s*(?:[-*_]\s*){3,}$|^\s*=+\s*$|^\s*\[[^\]]+\]:|(?: {2}|\\)$|\|/.test(
                  line,
                ),
              )
          )
            return block;
          const leading = block.match(/^(?:\r?\n)+/)?.[0] ?? '';
          const trailing = block.match(/(?:\r?\n)+$/)?.[0] ?? '';
          const body = block.slice(leading.length, trailing ? -trailing.length : undefined);
          return leading + processNormalParagraph(body) + trailing;
        })
        .join(''),
    );
    plain = '';
  };

  for (const line of lines) {
    const body = line.replace(/(?:\r\n|\n|\r)$/, '');
    if (fence) {
      parts.push(line);
      const closing = body.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)?.[1];
      if (closing?.[0] === fence.marker && closing.length >= fence.length) fence = undefined;
      continue;
    }
    const opening = body.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    const opener = opening?.[1];
    if (opener && !(opener.startsWith('`') && (opening?.[2] ?? '').includes('`'))) {
      flushPlain();
      fence = { marker: opener.charAt(0), length: opener.length };
      parts.push(line);
    } else {
      plain += line;
    }
  }
  flushPlain();
  const finalFormatted = parts.join('');

  return {
    formatted: finalFormatted,
    changed: finalFormatted !== text,
  };
}

export type NamingFormat = 'camel' | 'snake' | 'pascal' | 'kebab' | 'constant';

/**
 * Splits input text into constituent words across spaces, underscores, hyphens, and camel boundaries.
 */
export function extractWords(text: string): string[] {
  const cleaned = text.trim();
  if (!cleaned) return [];
  return cleaned
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-./\\#@$%^&*()+=[\]{}|;:'",<>?`~]+/g, ' ')
    .split(/\s+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}

export function convertNamingFormat(text: string, format: NamingFormat): string {
  const words = extractWords(text);
  if (words.length === 0) return '';

  switch (format) {
    case 'camel':
      return words.map((w, i) => (i === 0 ? w : w.charAt(0).toUpperCase() + w.slice(1))).join('');
    case 'pascal':
      return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('');
    case 'snake':
      return words.join('_');
    case 'kebab':
      return words.join('-');
    case 'constant':
      return words.map((w) => w.toUpperCase()).join('_');
    default:
      return text;
  }
}

export interface TextChunk {
  /** Stable chunk identifier (e.g. 'chunk-0', 'chunk-1') */
  id: string;
  /** 0-based sequence order */
  order: number;
  /** The text content of this chunk */
  text: string;
  /**
   * Optional metadata: trailing delimiter / separator following this chunk.
   * Preserves exact blank lines, CRLF, sentence spaces, or empty string between split pieces.
   */
  separator?: string;
  /**
   * Optional metadata: leading prefix before this chunk (e.g. leading newlines in document for chunk 0).
   */
  prefix?: string;
  /**
   * Total number of chunks produced by the split operation.
   */
  totalChunks?: number;
  /**
   * Number of Unicode code points in `text`.
   */
  charCount?: number;
}

interface TextPiece {
  text: string;
  separator: string;
}

/**
 * Splits a single continuous paragraph that exceeds maxChunkChars into bounded sub-pieces,
 * each with code point count <= maxChunkChars.
 * Strictly operates on Unicode code points and never splits surrogate pairs.
 */
function splitLongParagraphIntoPieces(text: string, maxChunkChars: number): TextPiece[] {
  const codePoints = Array.from(text);
  const total = codePoints.length;
  if (total <= maxChunkChars) {
    return [{ text, separator: '' }];
  }

  const pieces: TextPiece[] = [];
  let start = 0;

  while (start < total) {
    const remaining = total - start;
    if (remaining <= maxChunkChars) {
      pieces.push({
        text: codePoints.slice(start, total).join(''),
        separator: '',
      });
      break;
    }

    const maxEnd = start + maxChunkChars;
    // Look for a natural split boundary in codePoints from maxEnd down to minCandidate
    const minCandidate = Math.max(start + 1, start + Math.floor(maxChunkChars * 0.3));
    let splitIndex = -1;
    let separatorLength = 0;
    let separatorStr = '';

    // Priority 1: Soft line break
    for (let i = maxEnd; i >= minCandidate; i--) {
      const ch = codePoints[i - 1];
      if (ch === '\n') {
        splitIndex = i;
        separatorStr = '';
        break;
      }
    }

    // Priority 2: Sentence punctuation
    if (splitIndex === -1) {
      for (let i = maxEnd; i >= minCandidate; i--) {
        const ch = codePoints[i - 1];
        // Chinese / Japanese sentence terminators
        if (ch === '。' || ch === '！' || ch === '？' || ch === '；') {
          splitIndex = i;
          separatorStr = '';
          break;
        }
        // English / Latin sentence terminators: '. ', '! ', '? ', '; '
        if ((ch === '.' || ch === '!' || ch === '?' || ch === ';') && i < total) {
          const next = codePoints[i];
          if (next === ' ' || next === '\t') {
            splitIndex = i; // cut after punctuation
            separatorLength = 1; // consume the space as separator
            separatorStr = next;
            break;
          }
        }
      }
    }

    // Priority 3: Word boundary (whitespace)
    if (splitIndex === -1) {
      for (let i = maxEnd; i >= minCandidate; i--) {
        const ch = codePoints[i - 1];
        if ((ch === ' ' || ch === '\t') && i - 1 > start) {
          splitIndex = i - 1; // text ends before the space
          separatorLength = 1;
          separatorStr = ch;
          break;
        }
      }
    }

    // Priority 4: Hard cut at maxEnd (guaranteed by code points, no surrogate splitting)
    if (splitIndex === -1) {
      splitIndex = maxEnd;
      separatorLength = 0;
      separatorStr = '';
    }

    const chunkText = codePoints.slice(start, splitIndex).join('');
    pieces.push({
      text: chunkText,
      separator: separatorStr,
    });

    start = splitIndex + separatorLength;
  }

  return pieces;
}

/**
 * Splits text into chunks by paragraph boundary, keeping stable chunk IDs.
 * Enforces the 20,000 Unicode character limit (measured in Unicode code points).
 * Rejects illegal maxChunkChars values and performs bounded chunking on single long paragraphs.
 */
export function splitLongTextIntoChunks(text: string, maxChunkChars = 2000): TextChunk[] {
  if (typeof text !== 'string') {
    throw new TypeError('text 必须为字符串');
  }
  if (!text) {
    return [];
  }

  // Validate maxChunkChars
  if (
    typeof maxChunkChars !== 'number' ||
    !Number.isFinite(maxChunkChars) ||
    !Number.isInteger(maxChunkChars) ||
    maxChunkChars <= 0
  ) {
    throw new RangeError(`maxChunkChars 必须为大于 0 的正整数，收到: ${maxChunkChars}`);
  }

  // Enforce Unicode code point limit
  const totalCodePoints = countCodePoints(text);
  if (totalCodePoints > MAX_INPUT_CHARS) {
    throw new Error(
      `文本超出最大长度限制 (${MAX_INPUT_CHARS.toLocaleString()} 字符)，当前 ${totalCodePoints.toLocaleString()} 字符。`,
    );
  }

  if (totalCodePoints <= maxChunkChars) {
    return [
      {
        id: 'chunk-0',
        order: 0,
        text,
        separator: '',
        prefix: '',
        totalChunks: 1,
        charCount: totalCodePoints,
      },
    ];
  }

  // Scan paragraph delimiters (2 or more newlines with optional spaces/tabs)
  const paraRegex = /\r?\n(?:[ \t]*\r?\n)+/g;
  const rawUnits: Array<{ content: string; separator: string }> = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = paraRegex.exec(text)) !== null) {
    rawUnits.push({
      content: text.slice(lastIndex, match.index),
      separator: match[0],
    });
    lastIndex = match.index + match[0].length;
  }
  rawUnits.push({
    content: text.slice(lastIndex),
    separator: '',
  });

  // Handle leading blank lines if any
  let initialPrefix = '';
  const firstUnit = rawUnits[0];
  if (firstUnit?.content === '') {
    initialPrefix = firstUnit.separator;
    rawUnits.shift();
  }

  // Break each paragraph into bounded pieces if it exceeds maxChunkChars
  const pieces: TextPiece[] = [];
  for (const unit of rawUnits) {
    const unitCodePoints = countCodePoints(unit.content);
    if (unitCodePoints > maxChunkChars) {
      const subPieces = splitLongParagraphIntoPieces(unit.content, maxChunkChars);
      for (const [i, piece] of subPieces.entries()) {
        const isLast = i === subPieces.length - 1;
        pieces.push({
          text: piece.text,
          separator: isLast ? unit.separator : piece.separator,
        });
      }
    } else {
      pieces.push({
        text: unit.content,
        separator: unit.separator,
      });
    }
  }

  // Pack pieces into TextChunks without exceeding maxChunkChars
  const chunks: TextChunk[] = [];
  let currentText = '';
  let currentSep = '';
  let currentLeadPrefix = initialPrefix;
  let chunkIdx = 0;

  for (const p of pieces) {
    if (!p.text && !p.separator) continue;

    if (!currentText) {
      currentText = p.text;
      currentSep = p.separator;
    } else {
      // Check if p can be merged into current chunk
      const combined = currentText + currentSep + p.text;
      const combinedCount = countCodePoints(combined);
      if (combinedCount <= maxChunkChars) {
        currentText = combined;
        currentSep = p.separator;
      } else {
        chunks.push({
          id: `chunk-${chunkIdx}`,
          order: chunkIdx,
          text: currentText,
          separator: currentSep,
          prefix: currentLeadPrefix,
          charCount: countCodePoints(currentText),
        });
        chunkIdx++;
        currentLeadPrefix = '';
        currentText = p.text;
        currentSep = p.separator;
      }
    }
  }

  if (currentText || currentLeadPrefix) {
    chunks.push({
      id: `chunk-${chunkIdx}`,
      order: chunkIdx,
      text: currentText,
      separator: currentSep,
      prefix: currentLeadPrefix,
      charCount: countCodePoints(currentText),
    });
  }

  const total = chunks.length;
  for (const c of chunks) {
    c.totalChunks = total;
  }

  return chunks;
}

export interface ReassembleOptions {
  /**
   * When true (default), validates that chunks are not duplicated, not missing,
   * and match totalChunks (if present). Throws an Error if validation fails.
   * When false, reassembles whatever chunks are provided without throwing.
   */
  strict?: boolean;
  /**
   * Fallback delimiter when a chunk does not have `separator` metadata.
   * Default: '\n\n' (preserving legacy behavior).
   */
  fallbackSeparator?: string;
}

export interface ChunkValidationResult {
  valid: boolean;
  errors: string[];
  totalExpected?: number;
  receivedCount: number;
  missingOrders: number[];
  duplicateOrders: number[];
}

/**
 * Validates whether a set of chunks is complete, ordered, and free of duplicates.
 */
export function validateChunks(
  chunks: Array<{ id?: string; order?: number; text: string; totalChunks?: number }>,
): ChunkValidationResult {
  const errors: string[] = [];
  const receivedCount = chunks?.length ?? 0;
  const duplicateOrders: number[] = [];
  const missingOrders: number[] = [];

  if (!chunks || chunks.length === 0) {
    return {
      valid: false,
      errors: ['No chunks provided'],
      receivedCount: 0,
      missingOrders: [],
      duplicateOrders: [],
    };
  }

  const sorted = [...chunks].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const seenOrders = new Set<number>();
  for (const c of sorted) {
    if (c.order !== undefined) {
      if (seenOrders.has(c.order)) {
        duplicateOrders.push(c.order);
        errors.push(`Duplicate chunk order ${c.order}`);
      }
      seenOrders.add(c.order);
    }
  }

  const seenIds = new Set<string>();
  for (const c of sorted) {
    if (c.id) {
      if (seenIds.has(c.id)) {
        errors.push(`Duplicate chunk id "${c.id}"`);
      }
      seenIds.add(c.id);
    }
  }

  const hasOrders = sorted.some((c) => c.order !== undefined);
  if (hasOrders) {
    const maxOrder = Math.max(...Array.from(seenOrders));
    for (let i = 0; i <= maxOrder; i++) {
      if (!seenOrders.has(i)) {
        missingOrders.push(i);
        errors.push(`Missing chunk order ${i}`);
      }
    }
  }

  const expectedTotal = sorted.find((c) => typeof c.totalChunks === 'number')?.totalChunks;
  if (expectedTotal !== undefined && receivedCount !== expectedTotal) {
    errors.push(`Expected ${expectedTotal} chunks, but received ${receivedCount}`);
  }

  return {
    valid: errors.length === 0,
    errors,
    totalExpected: expectedTotal,
    receivedCount,
    missingOrders,
    duplicateOrders,
  };
}

/**
 * Reassembles chunks into full text.
 * - Reconstructs original text verbatim when chunks contain separator/prefix metadata.
 * - Restores correct order even if chunks are passed in out-of-order.
 * - In strict mode (default), rejects duplicate or missing chunks with an Error.
 * - Falls back gracefully to '\n\n' if legacy chunks without separator metadata are provided.
 */
export function reassembleChunks(
  chunks: Array<{
    id?: string;
    order?: number;
    text: string;
    separator?: string;
    prefix?: string;
    totalChunks?: number;
  }>,
  options?: ReassembleOptions,
): string {
  if (!chunks || chunks.length === 0) return '';

  const isStrict = options?.strict !== false;
  const fallbackSep = options?.fallbackSeparator ?? '\n\n';

  // Sort by order
  const sorted = [...chunks].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  if (isStrict) {
    // 1. Check for duplicate orders
    const seenOrders = new Set<number>();
    for (const c of sorted) {
      if (c.order !== undefined) {
        if (seenOrders.has(c.order)) {
          throw new Error(`Reassembly failed: duplicate chunk order ${c.order} detected.`);
        }
        seenOrders.add(c.order);
      }
    }

    // 2. Check for duplicate IDs
    const seenIds = new Set<string>();
    for (const c of sorted) {
      if (c.id) {
        if (seenIds.has(c.id)) {
          throw new Error(`Reassembly failed: duplicate chunk id "${c.id}" detected.`);
        }
        seenIds.add(c.id);
      }
    }

    // 3. Check for missing orders in sequence
    const hasOrders = sorted.some((c) => c.order !== undefined);
    if (hasOrders) {
      for (const [i, chunk] of sorted.entries()) {
        if (chunk.order !== i) {
          throw new Error(
            `Reassembly failed: missing chunk at order ${i} (received order ${chunk.order}).`,
          );
        }
      }
    }

    // 4. Check totalChunks if specified on any chunk
    const expectedTotal = sorted.find((c) => typeof c.totalChunks === 'number')?.totalChunks;
    if (expectedTotal !== undefined && sorted.length !== expectedTotal) {
      throw new Error(
        `Reassembly failed: expected ${expectedTotal} chunks but received ${sorted.length}.`,
      );
    }
  }

  // Assemble text
  let result = '';
  for (const [i, c] of sorted.entries()) {
    const isLast = i === sorted.length - 1;
    const prefix = c.prefix ?? '';
    const sep = c.separator !== undefined ? c.separator : isLast ? '' : fallbackSep;
    result += prefix + c.text + sep;
  }

  return result;
}
