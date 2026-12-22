// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_INPUT_CHARS,
  convertNamingFormat,
  countCodePoints,
  extractWords,
  formatParagraphs,
  reassembleChunks,
  splitLongTextIntoChunks,
  validateChunks,
} from '../src/session/textProcessing';
import {
  INPUT_DEBOUNCE_MS,
  applyFormatParagraphs,
  formatAndCopyNaming,
  normalizeTranslatePrefs,
  shouldProcessClipboardText,
  shouldTriggerAutoTranslate,
  undoFormatParagraphs,
} from '../src/session/textAutomation';
import {
  clearSelfCopiedTextsForTest,
  isSelfCopiedText,
  markSelfCopiedText,
} from '../src/features/automation/useClipboardListener';

describe('textProcessing', () => {
  describe('formatParagraphs', () => {
    it('un-hyphenates words at line breaks in normal text', () => {
      const input = 'This is an inter-\nnational organization with multi-\nple branches.';
      const res = formatParagraphs(input);
      expect(res.formatted).toBe('This is an international organization with multiple branches.');
      expect(res.changed).toBe(true);
    });

    it('preserves code blocks and inline code exactly', () => {
      const input = `Here is some normal text with a-\nbreak.

\`\`\`typescript
const my-code = 123;
function test() {
  return "hello";
}
\`\`\`

And an inline code \`var x-1 = 0;\` should not be modified.`;

      const res = formatParagraphs(input);
      expect(res.formatted).toContain('const my-code = 123;');
      expect(res.formatted).toContain('`var x-1 = 0;`');
      expect(res.formatted).toContain('Here is some normal text with abreak.');
    });

    it('merges soft wraps while keeping separate paragraphs', () => {
      const input = 'First line\nsecond line in same para.\n\nSecond paragraph\nsecond line.';
      const res = formatParagraphs(input);
      expect(res.formatted).toBe(
        'First line second line in same para.\n\nSecond paragraph second line.',
      );
    });

    it('preserves tilde (~~~) fenced code blocks and 4+ backtick fences untouched', () => {
      const input = `Normal text before.

~~~python
def calculate_hyphenated-value():
    # this-comment-should-not-be-unhyphenated
    return 42
~~~

\`\`\`\`markdown
\`\`\`js
console.log("nested-fence");
\`\`\`
\`\`\`\`

Normal text after.`;

      const res = formatParagraphs(input);
      expect(res.formatted).toContain('calculate_hyphenated-value()');
      expect(res.formatted).toContain('# this-comment-should-not-be-unhyphenated');
      expect(res.formatted).toContain('console.log("nested-fence");');
      expect(res.formatted).toContain('Normal text before.');
      expect(res.formatted).toContain('Normal text after.');
    });

    it('preserves indented code blocks (4 spaces / 1 tab) untouched', () => {
      const input = `Here is some intro text.

    // Indented code block
    function my-indented-func() {
      const a-1 = 10;
      return a-1;
    }

And regular closing text with soft-\nwrap.`;

      const res = formatParagraphs(input);
      expect(res.formatted).toContain('    // Indented code block');
      expect(res.formatted).toContain('    function my-indented-func() {');
      expect(res.formatted).toContain('      const a-1 = 10;');
      expect(res.formatted).toContain('And regular closing text with softwrap.');
    });

    it('preserves markdown tables without collapsing lines or altering hyphens in cells', () => {
      const table = `| Column A | Column B | Column C |
| :--- | :---: | ---: |
| inter- | national | item-1 |
| multi- | ple | item-2 |`;

      const input = `Intro paragraph.

${table}

Outro paragraph.`;

      const res = formatParagraphs(input);
      expect(res.formatted).toContain(table);
      expect(res.formatted).toContain('Intro paragraph.');
      expect(res.formatted).toContain('Outro paragraph.');
    });

    it('preserves bullet lists, numbered lists, and blockquotes', () => {
      const input = `Notes:
* Item 1
* Item 2
  continuation line

1. First ordered
2. Second ordered

> Blockquote line 1
> Blockquote line 2`;

      const res = formatParagraphs(input);
      expect(res.formatted).toContain('* Item 1\n* Item 2\n  continuation line');
      expect(res.formatted).toContain('1. First ordered\n2. Second ordered');
      expect(res.formatted).toContain('> Blockquote line 1\n> Blockquote line 2');
    });

    it('preserves CRLF line breaks in formatted output', () => {
      const input =
        'First line\r\nsecond line in same para.\r\n\r\nSecond paragraph\r\nsecond line.';
      const res = formatParagraphs(input);
      expect(res.formatted).toBe(
        'First line second line in same para.\r\n\r\nSecond paragraph second line.',
      );
      expect(res.changed).toBe(true);
    });

    it('returns changed: false when input requires no formatting', () => {
      const input = 'Single already formatted paragraph.\n\nSecond clean paragraph.';
      const res = formatParagraphs(input);
      expect(res.formatted).toBe(input);
      expect(res.changed).toBe(false);
    });

    it('handles empty string and whitespace-only text gracefully', () => {
      expect(formatParagraphs('')).toEqual({ formatted: '', changed: false });
      expect(formatParagraphs('   \n\n  ')).toEqual({ formatted: '   \n\n  ', changed: false });
    });
  });

  describe('convertNamingFormat', () => {
    const input = 'user account profile';

    it('converts to camelCase', () => {
      expect(convertNamingFormat(input, 'camel')).toBe('userAccountProfile');
    });

    it('converts to PascalCase', () => {
      expect(convertNamingFormat(input, 'pascal')).toBe('UserAccountProfile');
    });

    it('converts to snake_case', () => {
      expect(convertNamingFormat(input, 'snake')).toBe('user_account_profile');
    });

    it('converts to kebab-case', () => {
      expect(convertNamingFormat(input, 'kebab')).toBe('user-account-profile');
    });

    it('converts to CONSTANT_CASE', () => {
      expect(convertNamingFormat(input, 'constant')).toBe('USER_ACCOUNT_PROFILE');
    });

    it('handles acronyms and mixed separators correctly', () => {
      expect(extractWords('getHTTPRequest')).toEqual(['get', 'http', 'request']);
      expect(convertNamingFormat('getHTTPRequest', 'kebab')).toBe('get-http-request');
      expect(convertNamingFormat('api_v2_user-profile.data', 'pascal')).toBe(
        'ApiV2UserProfileData',
      );
    });

    it('returns empty string on empty input', () => {
      expect(convertNamingFormat('', 'camel')).toBe('');
      expect(convertNamingFormat('   ', 'snake')).toBe('');
    });
  });

  describe('Unicode code point handling and limits', () => {
    it('accurately counts Unicode code points with surrogate pairs', () => {
      expect(countCodePoints('hello')).toBe(5);
      expect('😀'.length).toBe(2);
      expect(countCodePoints('😀')).toBe(1);
      expect(countCodePoints('😀😁😂')).toBe(3);
      expect('𠮷'.length).toBe(2);
      expect(countCodePoints('𠮷')).toBe(1);
    });

    it('allows 10,001 Unicode code points represented by 20,002 UTF-16 code units', () => {
      const emojiText = '😀'.repeat(10_001);
      expect(emojiText.length).toBe(20_002);
      expect(countCodePoints(emojiText)).toBe(10_001);

      const chunks = splitLongTextIntoChunks(emojiText, 2000);
      expect(chunks.length).toBeGreaterThan(1);
      expect(reassembleChunks(chunks)).toBe(emojiText);
    });

    it('throws error when Unicode code points exceed 20,000 limit', () => {
      const oversized = 'a'.repeat(MAX_INPUT_CHARS + 1);
      expect(() => splitLongTextIntoChunks(oversized)).toThrow('超出最大长度限制');

      const oversizedEmoji = '😀'.repeat(MAX_INPUT_CHARS + 1);
      expect(() => splitLongTextIntoChunks(oversizedEmoji)).toThrow('超出最大长度限制');
    });

    it('never splits surrogate pairs when chunking long surrogate sequences', () => {
      const emojis = '😀😁😂😃😄'.repeat(100);
      const chunks = splitLongTextIntoChunks(emojis, 33);
      for (const chunk of chunks) {
        expect(chunk.text).not.toMatch(/[\uD800-\uDBFF]$/);
        expect(chunk.text).not.toMatch(/^[\uDC00-\uDFFF]/);
        expect(countCodePoints(chunk.text)).toBeLessThanOrEqual(33);
      }
      expect(reassembleChunks(chunks)).toBe(emojis);
    });
  });

  describe('splitLongTextIntoChunks - parameter validation', () => {
    it('throws error on illegal maxChunkChars values', () => {
      expect(() => splitLongTextIntoChunks('test', 0)).toThrow('maxChunkChars');
      expect(() => splitLongTextIntoChunks('test', -10)).toThrow('maxChunkChars');
      expect(() => splitLongTextIntoChunks('test', NaN)).toThrow('maxChunkChars');
      expect(() => splitLongTextIntoChunks('test', 1.5)).toThrow('maxChunkChars');
      expect(() => splitLongTextIntoChunks('test', '100' as unknown as number)).toThrow(
        'maxChunkChars',
      );
    });

    it('returns empty array on empty or blank string', () => {
      expect(splitLongTextIntoChunks('')).toEqual([]);
    });

    it('throws TypeError if text is not a string', () => {
      expect(() => splitLongTextIntoChunks(null as unknown as string)).toThrow('text 必须为字符串');
    });
  });

  describe('splitLongTextIntoChunks - bounded single paragraph splitting', () => {
    it('splits a single continuous paragraph exceeding maxChunkChars into bounded chunks', () => {
      const singleLongPara = 'Word '.repeat(1000).trim();
      const maxChunk = 1500;
      const chunks = splitLongTextIntoChunks(singleLongPara, maxChunk);

      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(countCodePoints(chunk.text)).toBeLessThanOrEqual(maxChunk);
      }
      expect(reassembleChunks(chunks)).toBe(singleLongPara);
    });

    it('splits a single long paragraph without spaces (hard boundary)', () => {
      const continuous = 'x'.repeat(3500);
      const chunks = splitLongTextIntoChunks(continuous, 1000);
      expect(chunks.length).toBe(4);
      for (const chunk of chunks) {
        expect(chunk.charCount).toBeLessThanOrEqual(1000);
      }
      expect(reassembleChunks(chunks)).toBe(continuous);
    });

    it('splits sentence boundaries cleanly within a long paragraph', () => {
      const sentences =
        'This is sentence one. This is sentence two. This is sentence three. This is sentence four.';
      const chunks = splitLongTextIntoChunks(sentences, 45);
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(chunk.charCount).toBeLessThanOrEqual(45);
      }
      expect(reassembleChunks(chunks)).toBe(sentences);
    });
  });

  describe('splitLongTextIntoChunks - delimiter preservation & reassembly', () => {
    it('returns a single chunk if text is below maxChunkChars', () => {
      const chunks = splitLongTextIntoChunks('Short paragraph.', 100);
      expect(chunks.length).toBe(1);
      expect(chunks[0]!.text).toBe('Short paragraph.');
      expect(reassembleChunks(chunks)).toBe('Short paragraph.');
    });

    it('splits by paragraph boundaries with stable IDs and reassembles', () => {
      const p1 = 'Paragraph 1 is here.';
      const p2 = 'Paragraph 2 is here.';
      const p3 = 'Paragraph 3 is here.';
      const text = `${p1}\n\n${p2}\n\n${p3}`;

      const chunks = splitLongTextIntoChunks(text, 25);
      expect(chunks.length).toBe(3);
      expect(chunks[0]!.id).toBe('chunk-0');
      expect(chunks[1]!.id).toBe('chunk-1');
      expect(chunks[2]!.id).toBe('chunk-2');
      expect(reassembleChunks(chunks)).toBe(text);
    });

    it('preserves CRLF delimiters exactly across split and reassemble', () => {
      const text = 'Paragraph 1\r\n\r\nParagraph 2\r\n\r\nParagraph 3';
      const chunks = splitLongTextIntoChunks(text, 20);
      expect(chunks.length).toBe(3);
      const reassembled = reassembleChunks(chunks);
      expect(reassembled).toBe(text);
      expect(reassembled).toContain('\r\n\r\n');
    });

    it('preserves multi-line blank gaps and spaces on blank lines', () => {
      const text = 'Header\n\n\n\nBody paragraph\n  \nFooter';
      const chunks = splitLongTextIntoChunks(text, 15);
      expect(reassembleChunks(chunks)).toBe(text);
    });

    it('preserves leading and trailing blank lines', () => {
      const text = '\n\nInitial notes.\n\nFinal notes.\n\n';
      const chunks = splitLongTextIntoChunks(text, 20);
      expect(reassembleChunks(chunks)).toBe(text);
    });

    it('generates completely stable IDs and orders across repeated calls on same input', () => {
      const text = 'First section\n\nSecond section\n\nThird section';
      const run1 = splitLongTextIntoChunks(text, 20);
      const run2 = splitLongTextIntoChunks(text, 20);

      expect(run1).toEqual(run2);
      expect(run1.map((c) => ({ id: c.id, order: c.order }))).toEqual([
        { id: 'chunk-0', order: 0 },
        { id: 'chunk-1', order: 1 },
        { id: 'chunk-2', order: 2 },
      ]);
    });
  });

  describe('reassembleChunks - order, validation, and error boundaries', () => {
    it('restores correct text when chunks return out of order', () => {
      const text = 'First paragraph.\n\nSecond paragraph.\n\nThird paragraph.';
      const chunks = splitLongTextIntoChunks(text, 25);
      expect(chunks.length).toBe(3);

      const scrambled = [chunks[2]!, chunks[0]!, chunks[1]!];
      expect(reassembleChunks(scrambled)).toBe(text);
    });

    it('throws error on duplicate chunk orders in strict mode', () => {
      const chunks = [
        { id: 'chunk-0', order: 0, text: 'Hello' },
        { id: 'chunk-0-dup', order: 0, text: 'Hello again' },
      ];
      expect(() => reassembleChunks(chunks)).toThrow('duplicate chunk order 0');
    });

    it('throws error on duplicate chunk IDs in strict mode', () => {
      const chunks = [
        { id: 'chunk-0', order: 0, text: 'Hello' },
        { id: 'chunk-0', order: 1, text: 'World' },
      ];
      expect(() => reassembleChunks(chunks)).toThrow('duplicate chunk id "chunk-0"');
    });

    it('throws error on missing chunks in sequence in strict mode', () => {
      const chunks = [
        { id: 'chunk-0', order: 0, text: 'Hello' },
        { id: 'chunk-2', order: 2, text: 'World' },
      ];
      expect(() => reassembleChunks(chunks)).toThrow('missing chunk at order 1');
    });

    it('throws error when totalChunks is not met', () => {
      const chunks = [
        { id: 'chunk-0', order: 0, text: 'Hello', totalChunks: 3 },
        { id: 'chunk-1', order: 1, text: 'World', totalChunks: 3 },
      ];
      expect(() => reassembleChunks(chunks)).toThrow('expected 3 chunks but received 2');
    });

    it('allows partial reassembly when strict option is false', () => {
      const chunks = [
        { id: 'chunk-0', order: 0, text: 'Hello' },
        { id: 'chunk-2', order: 2, text: 'World' },
      ];
      expect(reassembleChunks(chunks, { strict: false })).toBe('Hello\n\nWorld');
    });

    it('falls back to default separator for legacy chunks without separator metadata', () => {
      const legacyChunks = [
        { order: 0, text: 'Section A' },
        { order: 1, text: 'Section B' },
      ];
      expect(reassembleChunks(legacyChunks)).toBe('Section A\n\nSection B');
    });

    it('validateChunks returns comprehensive diagnostic result', () => {
      const invalid = [
        { id: 'c0', order: 0, text: 'a', totalChunks: 3 },
        { id: 'c0', order: 0, text: 'dup', totalChunks: 3 },
        { id: 'c2', order: 2, text: 'c', totalChunks: 3 },
      ];
      const diag = validateChunks(invalid);
      expect(diag.valid).toBe(false);
      expect(diag.errors.length).toBeGreaterThan(0);
      expect(diag.duplicateOrders).toContain(0);
      expect(diag.missingOrders).toContain(1);

      const valid = [
        { id: 'c0', order: 0, text: 'a', totalChunks: 2 },
        { id: 'c1', order: 1, text: 'b', totalChunks: 2 },
      ];
      expect(validateChunks(valid).valid).toBe(true);
    });
  });

  describe('text preservation boundaries', () => {
    it('round-trips whitespace and leading spaces at minimum chunk sizes', () => {
      const inputs = ['   ', ' a b c', '\n\n', '\r\n\r\n', '\n\na\n\n', '😀 a\t b\n'];
      for (const text of inputs)
        for (let limit = 1; limit <= 8; limit++) {
          const chunks = splitLongTextIntoChunks(text, limit);
          expect(reassembleChunks(chunks)).toBe(text);
          expect(chunks.every((chunk) => countCodePoints(chunk.text) <= limit)).toBe(true);
        }
    });

    it('preserves adjacent, unclosed, and longer closing code fences', () => {
      for (const text of [
        'before\n```ts\na-\nb\n```\nafter',
        '```ts\na-\nb\n```\nafter',
        '```js\na-\nb',
        '~~~js\na-\nb\n~~~~\nafter',
        '<div>\na-\nb\n</div>',
        'Title\n---\nbody',
        'first  \nsecond',
        '[ref]: https://example.test\n    title',
      ])
        expect(formatParagraphs(text).formatted).toBe(text);
    });
  });
});

describe('Text Automation & Preferences Module', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearSelfCopiedTextsForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('偏好规范化与默认关闭', () => {
    it('旧配置缺少 inputAutoTranslate 和 clipboardListen 时默认填充 false，且不丢失已有偏好', () => {
      const normalized = normalizeTranslatePrefs({
        primaryTargetLang: 'ja',
        secondaryTargetLang: 'fr',
        cleanLineBreaks: false,
        autoCopyTranslation: true,
      });

      expect(normalized.inputAutoTranslate).toBe(false);
      expect(normalized.clipboardListen).toBe(false);
      expect(normalized.primaryTargetLang).toBe('ja');
      expect(normalized.secondaryTargetLang).toBe('fr');
      expect(normalized.cleanLineBreaks).toBe(false);
      expect(normalized.autoCopyTranslation).toBe(true);
    });

    it('空偏好或未提供时，两开关默认为 false', () => {
      const emptyNormalized = normalizeTranslatePrefs({});
      expect(emptyNormalized.inputAutoTranslate).toBe(false);
      expect(emptyNormalized.clipboardListen).toBe(false);

      const nullNormalized = normalizeTranslatePrefs(null);
      expect(nullNormalized.inputAutoTranslate).toBe(false);
      expect(nullNormalized.clipboardListen).toBe(false);
    });

    it('显式配置为 true 时正确保留', () => {
      const activePrefs = normalizeTranslatePrefs({
        inputAutoTranslate: true,
        clipboardListen: true,
      });
      expect(activePrefs.inputAutoTranslate).toBe(true);
      expect(activePrefs.clipboardListen).toBe(true);
    });
  });

  describe('输入防抖与组合输入', () => {
    it('防抖时间常数确认为 800 毫秒', () => {
      expect(INPUT_DEBOUNCE_MS).toBe(800);
    });

    it('默认关闭、组合输入中、空文本及相同文本均不触发自动翻译', () => {
      expect(
        shouldTriggerAutoTranslate({
          enabled: false,
          isComposing: false,
          sourceText: 'hello world',
          lastSubmittedText: '',
        }),
      ).toBe(false);
      expect(
        shouldTriggerAutoTranslate({
          enabled: true,
          isComposing: true,
          sourceText: 'nihao',
          lastSubmittedText: '',
        }),
      ).toBe(false);
      expect(
        shouldTriggerAutoTranslate({
          enabled: true,
          isComposing: false,
          sourceText: '',
          lastSubmittedText: '',
        }),
      ).toBe(false);
      expect(
        shouldTriggerAutoTranslate({
          enabled: true,
          isComposing: false,
          sourceText: '   \n  \t ',
          lastSubmittedText: '',
        }),
      ).toBe(false);
      expect(
        shouldTriggerAutoTranslate({
          enabled: true,
          isComposing: false,
          sourceText: 'hello world',
          lastSubmittedText: 'hello world',
        }),
      ).toBe(false);
      expect(
        shouldTriggerAutoTranslate({
          enabled: true,
          isComposing: false,
          sourceText: 'new text to translate',
          lastSubmittedText: 'old text',
        }),
      ).toBe(true);
    });

    it('防抖计时器行为：输入连续变化时不触发，停止输入 800ms 后才触发', () => {
      vi.useFakeTimers();
      const mockTranslate = vi.fn();

      let timer: ReturnType<typeof setTimeout> | null = null;
      const onInputChange = (text: string, isComposing: boolean) => {
        if (timer) clearTimeout(timer);
        if (
          !shouldTriggerAutoTranslate({
            enabled: true,
            isComposing,
            sourceText: text,
            lastSubmittedText: '',
          })
        ) {
          return;
        }
        timer = setTimeout(() => {
          mockTranslate(text);
        }, INPUT_DEBOUNCE_MS);
      };

      onInputChange('a', false);
      vi.advanceTimersByTime(300);
      expect(mockTranslate).not.toHaveBeenCalled();

      onInputChange('ab', false);
      vi.advanceTimersByTime(300);
      expect(mockTranslate).not.toHaveBeenCalled();

      onInputChange('abc', false);
      vi.advanceTimersByTime(799);
      expect(mockTranslate).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(mockTranslate).toHaveBeenCalledTimes(1);
      expect(mockTranslate).toHaveBeenCalledWith('abc');
    });

    it('输入组合期间不计时，确认选词 (isComposing: false) 后开始 800ms 计时', () => {
      vi.useFakeTimers();
      const mockTranslate = vi.fn();

      let timer: ReturnType<typeof setTimeout> | null = null;
      const simulateInputState = (text: string, isComposing: boolean) => {
        if (timer) clearTimeout(timer);
        if (
          !shouldTriggerAutoTranslate({
            enabled: true,
            isComposing,
            sourceText: text,
            lastSubmittedText: '',
          })
        ) {
          return;
        }
        timer = setTimeout(() => {
          mockTranslate(text);
        }, INPUT_DEBOUNCE_MS);
      };

      simulateInputState('ceshi', true);
      vi.advanceTimersByTime(1000);
      expect(mockTranslate).not.toHaveBeenCalled();

      simulateInputState('测试', false);
      vi.advanceTimersByTime(799);
      expect(mockTranslate).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(mockTranslate).toHaveBeenCalledTimes(1);
      expect(mockTranslate).toHaveBeenCalledWith('测试');
    });
  });

  describe('剪贴板决策与自复制标记', () => {
    it('pure 决策函数 shouldProcessClipboardText 在暂停、关闭或自复制时拦截', () => {
      expect(
        shouldProcessClipboardText({
          enabled: false,
          isPaused: false,
          rawText: 'some text',
          lastText: '',
          isSelfCopied: () => false,
        }).shouldProcess,
      ).toBe(false);

      expect(
        shouldProcessClipboardText({
          enabled: true,
          isPaused: true,
          rawText: 'some text',
          lastText: '',
          isSelfCopied: () => false,
        }).shouldProcess,
      ).toBe(false);

      expect(isSelfCopiedText('LexHalo copied text')).toBe(false);
      markSelfCopiedText('LexHalo copied text');
      expect(isSelfCopiedText('LexHalo copied text')).toBe(true);

      markSelfCopiedText('internal result text');
      expect(
        shouldProcessClipboardText({
          enabled: true,
          isPaused: false,
          rawText: 'internal result text',
          lastText: '',
          isSelfCopied: isSelfCopiedText,
        }).shouldProcess,
      ).toBe(false);
    });
  });

  describe('整理段落与撤销', () => {
    it('整理段落合并软换行与修复行尾连字符，并保存撤销原文', () => {
      const rawText = 'This is an inter-\nnational docu-\nment with\nsoft wraps.';
      const result = applyFormatParagraphs(rawText);

      expect(result.changed).toBe(true);
      expect(result.formattedText).toBe('This is an international document with soft wraps.');
      expect(result.undoOriginalText).toBe(rawText);

      expect(undoFormatParagraphs(result.undoOriginalText)).toBe(rawText);
    });

    it('文本无需整理时 changed 为 false，undoOriginalText 为 null', () => {
      const cleanText = 'Clean single paragraph.';
      const result = applyFormatParagraphs(cleanText);

      expect(result.changed).toBe(false);
      expect(result.formattedText).toBe(cleanText);
      expect(result.undoOriginalText).toBeNull();
    });

    it('保护 Markdown 代码块与行内代码不被破坏', () => {
      const markdown = '```js\nconst a = 1;\nconst b = 2;\n```\nHere is `inline code`.';
      const result = applyFormatParagraphs(markdown);

      expect(result.formattedText).toContain('const a = 1;');
      expect(result.formattedText).toContain('`inline code`');
    });
  });

  describe('命名复制与自复制标记', () => {
    it('转换文本为 camelCase 并自动标记为自复制，同时写入剪贴板', () => {
      const mockClipboard = vi.fn();
      const result = formatAndCopyNaming('hello world user profile', 'camel', mockClipboard);

      expect(result.success).toBe(true);
      expect(result.formattedName).toBe('helloWorldUserProfile');
      expect(mockClipboard).toHaveBeenCalledWith('helloWorldUserProfile');
      expect(isSelfCopiedText('helloWorldUserProfile')).toBe(true);
    });

    it('支持 snake_case、pascal、kebab、constant 格式', () => {
      expect(formatAndCopyNaming('user id token', 'snake').formattedName).toBe('user_id_token');
      expect(formatAndCopyNaming('user id token', 'pascal').formattedName).toBe('UserIdToken');
      expect(formatAndCopyNaming('user id token', 'kebab').formattedName).toBe('user-id-token');
      expect(formatAndCopyNaming('user id token', 'constant').formattedName).toBe('USER_ID_TOKEN');
    });

    it('空文本不会调用剪贴板且返回 success: false', () => {
      const mockClipboard = vi.fn();
      const result = formatAndCopyNaming('   ', 'camel', mockClipboard);

      expect(result.success).toBe(false);
      expect(result.formattedName).toBe('');
      expect(mockClipboard).not.toHaveBeenCalled();
    });
  });
});
