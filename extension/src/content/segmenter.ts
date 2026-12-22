import { MAX_PAGE_CHARS, MAX_PAGE_SEGMENTS, MAX_SEGMENT_CHARS } from '../shared/contract';
import type { PageScope } from '../shared/messages';
import { isExcludedRulePath, matchBuiltinPageRule } from './page-rules';

export const ATTR = {
  node: 'data-lexhalo-node',
  hidden: 'data-lexhalo-hidden',
  inner: 'data-lexhalo-inner',
  segment: 'data-lexhalo-for',
} as const;

const SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'CODE',
  'PRE',
  'KBD',
  'SAMP',
  'TEXTAREA',
  'INPUT',
  'SELECT',
  'OPTION',
  'BUTTON',
  'SVG',
  'CANVAS',
  'VIDEO',
  'AUDIO',
  'OBJECT',
  'EMBED',
  'TEMPLATE',
  'HEAD',
  'TITLE',
  'META',
  'LINK',
  'MATH',
  'TIME',
  'RELATIVE-TIME',
  'RP',
  'RT',
  'MJX-CONTAINER',
  'MATH-RENDERER',
]);

const GLOBAL_EXCLUDE_SELECTORS = [
  '.prism-code',
  '.enlighter-code',
  '.rc-CodeBlock',
  '[role="code"]',
  'table.highlight',
  '.blob-code',
  'div[class^="codeBlockContent"]',
  'div[class^="codeBlockLines"]',
  'div[class^="token-line"]',
  '.cm-editor',
  '.CodeMirror',
  '#ace-editor',
  'div.jp-CodeCell',
  'div[data-paste-markdown-skip]',
  '.katex',
  '.MathJax',
  '.MathJax_Display',
  '.MathJax_Preview',
  '.MathJax_SVG',
  '.MathJax_CHTML',
  '.math-block',
  '.math-container',
  '.mwe-math-element',
  '.ltx_Math',
  '.material-icons',
  '.material-symbols-outlined',
  '.material-symbols-rounded',
  'span[class^="material-symbols-"]',
  '.google-symbols',
  'i.fa',
  'i[class^="fa-"]',
  '.Counter',
  '.countdown',
  '.breadcrumbs',
  '[data-testid^="breadcrumbs"]',
  '.social-share',
  '.share-nav',
  '[data-toolbar="share"]',
  '.visuallyhidden',
  '.sr-only',
];

/** 本身作为分段单元的块级标签。 */
const BLOCK_TAGS = new Set([
  'P',
  'LI',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'TD',
  'TH',
  'BLOCKQUOTE',
  'DD',
  'DT',
  'FIGCAPTION',
  'SUMMARY',
  'CAPTION',
  'LEGEND',
]);

/** 只承载子块的容器标签；无块级子节点时自身作为单元。 */
const CONTAINER_TAGS = new Set([
  'DIV',
  'SECTION',
  'ARTICLE',
  'ASIDE',
  'MAIN',
  'HEADER',
  'FOOTER',
  'NAV',
  'FORM',
  'FIELDSET',
  'FIGURE',
  'UL',
  'OL',
  'DL',
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
  'TR',
  'DETAILS',
  'BODY',
  'HTML',
  'ADDRESS',
  'HGROUP',
]);

export const INNER_TAGS = new Set(['LI', 'TD', 'TH', 'DT', 'DD', 'SUMMARY', 'CAPTION']);

const MAX_ELEMENTS = 30_000;
const MAX_FRAME_DEPTH = 2;
const MAX_FRAMES = 20;

export interface Candidate {
  el: Element;
  text: string;
}

export interface ScanResult {
  candidates: Candidate[];
  truncated: boolean;
}

export function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function isOwnNode(el: Element): boolean {
  return el.hasAttribute(ATTR.node);
}

function tagOf(el: Element): string {
  return el.tagName.toUpperCase();
}

function isHidden(el: Element): boolean {
  if (el.hasAttribute('hidden')) return true;
  const view = el.ownerDocument.defaultView;
  if (!view) return false;
  const style = view.getComputedStyle(el);
  return style.display === 'none' || style.visibility === 'hidden';
}

export function shouldSkip(el: Element): boolean {
  if (isOwnNode(el)) return true;
  if (SKIP_TAGS.has(tagOf(el))) return true;
  const editable = el.getAttribute('contenteditable');
  if (editable !== null && editable !== 'false') return true;
  if ((el.getAttribute('translate') ?? '').toLowerCase() === 'no') return true;
  if (el.classList.contains('notranslate')) return true;
  return isHidden(el);
}

function hasBlockChild(el: Element): boolean {
  for (const child of Array.from(el.children)) {
    const tag = tagOf(child);
    if (BLOCK_TAGS.has(tag) || CONTAINER_TAGS.has(tag)) {
      if (!SKIP_TAGS.has(tag) && !isOwnNode(child)) return true;
    }
  }
  return false;
}

/** 横向弹性盒、网格和 contents 只负责排列，译文写进其中的文字节点。 */
function isFlowContainer(el: Element): boolean {
  const view = el.ownerDocument.defaultView;
  if (!view) return false;
  const display = view.getComputedStyle(el).display;
  return (
    display === 'flex' ||
    display === 'inline-flex' ||
    display === 'grid' ||
    display === 'inline-grid' ||
    display === 'contents'
  );
}

/** 单元自身可读文本：跳过扩展节点、代码、不翻译与隐藏的行内子树。 */
export function ownText(el: Element): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        parts.push(child.nodeValue ?? '');
      } else if (child.nodeType === 1) {
        const element = child as Element;
        const tag = tagOf(element);
        if (shouldSkip(element) && tag !== 'CODE' && tag !== 'KBD' && tag !== 'SAMP') continue;
        walk(element);
      }
    }
  };
  walk(el);
  return normalizeText(parts.join(''));
}

const CORE_PROSE_TAGS = new Set(['P', 'H1', 'BLOCKQUOTE', 'FIGCAPTION', 'DD', 'CAPTION']);
const SUB_HEADING_TAGS = new Set(['H2', 'H3', 'H4', 'H5', 'H6']);
const TABLE_CELL_TAGS = new Set(['TD', 'TH']);

const CHROME_TAGS = new Set(['NAV', 'HEADER', 'FOOTER']);

const CHROME_ROLES = new Set([
  'navigation',
  'banner',
  'contentinfo',
  'button',
  'tab',
  'menuitem',
  'toolbar',
  'menu',
  'complementary',
]);

function inChrome(el: Element, allowAside = false): boolean {
  let node: Element | null = el;
  while (node) {
    const tag = tagOf(node);
    if (CHROME_TAGS.has(tag)) return true;
    if (
      !allowAside &&
      tag === 'ASIDE' &&
      !node.classList.contains('note') &&
      !node.classList.contains('callout')
    ) {
      return true;
    }
    const role = (node.getAttribute('role') ?? '').toLowerCase();
    if (CHROME_ROLES.has(role) && !(allowAside && role === 'complementary')) return true;
    if (node.getAttribute('aria-hidden') === 'true') return true;
    const current: Element = node;
    node = current.parentElement;
  }
  return false;
}

const NO_TRANSLATE_PATTERNS = [
  /^\d+\s+(?:sec(?:ond)?|min(?:ute)?|hour|hr|day|week|month|year)s?\s+ago$/i,
  /^(?:just now|yesterday|last\s+(?:week|month|year))$/i,
  /^\d+\s+min\s+read$/i,
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/,
  /^(?:https?:\/\/\S+|\/[A-Za-z0-9._/-]+)$/,
  /^v?\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9.-]+)?$/i,
  // 常见 API Key、Token、JWT 与 PEM 头部
  /^(?:sk|pk|rk|ak)-[A-Za-z0-9_-]{16,}$/,
  /^(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}$/,
  /^github_pat_[A-Za-z0-9_]{20,}$/,
  /^AKIA[0-9A-Z]{16}$/,
  /^xox[baprs]-[A-Za-z0-9-]{16,}$/,
  /^AIza[0-9A-Za-z_-]{30,}$/,
  /^Bearer\s+[A-Za-z0-9._~+/-]+=*$/,
  /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/,
  /^-----BEGIN [A-Z0-9 ]+-----/,
  // UUID 与含数字的十六进制哈希摘要
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^(?:sha(?:1|256|384|512)[-:])?(?=[0-9a-f]*\d)[0-9a-f]{16,128}$/i,
  // 单行裸 Shell 提示符与高频 CLI 命令（严格区分大小写，避免误伤大写开头的英文句子）
  /^\$\s+[a-z0-9._/-]+(?:\s+\S+)+$/,
  /^(?:npm|pnpm|yarn|bun|pip|pip3|cargo|brew|apt|apt-get)\s+(?:install|add|remove|uninstall|update|upgrade|run|build|test|init|create|dlx|exec|publish)\b/,
  /^(?:npx|bunx|uvx)\s+[@a-z0-9._/-]+/,
  /^(?:curl|wget|docker|kubectl|git|chmod|ssh)\s+(?:-[A-Za-z-]+\s+|(?:clone|checkout|pull|push|commit|rebase|merge|run|compose|build|exec|apply|logs)\s+)\S+/,
  /^export\s+[A-Z_][A-Z0-9_]*=\S+/,
];

const TABLE_CELL_SKIP_PATTERNS = [
  /^[A-Z0-9\-_.+#/:]+$/,
  /^[0-9,]+\s+tokens$/i,
  /^Up to [a-zA-Z]*\s+\d*$/i,
  /^[a-z0-9._-]+-\d+[bBmMkK]\*?$/i,
  /^(?:feat|fix|chore|docs|refactor|test|build|ci|perf|style|revert)(?:\([^)]+\))?!?:\s+/i,
];

const COUNTER_HEADING_RE = /^[A-Za-z][A-Za-z\s-]{1,20}\s+\d+\+?$/;

/** 驼峰、下划线这类单个标识不翻译。 */
function isIdentifier(text: string): boolean {
  if (/\s/.test(text) || text.length > 48) return false;
  return /^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(text) && /[a-z][A-Z]|_/.test(text);
}

function meetsBlockProseThreshold(text: string, words: string[], cjk: number): boolean {
  if (words.length >= 4 && text.length >= 24) return true;
  if (cjk >= 12) return true;
  return cjk >= 8 && /[，。！？；：、]/.test(text);
}

/** 段落翻译短句；按钮、标签、侧栏计数与非正文碎片不翻译。 */
function isTranslatable(el: Element, text: string, explicitTarget = false): boolean {
  if (text.length < 2 || !/\p{L}/u.test(text)) return false;
  if (inChrome(el, explicitTarget) || isIdentifier(text)) return false;
  if (NO_TRANSLATE_PATTERNS.some((pattern) => pattern.test(text))) return false;
  const tag = tagOf(el);
  const words = text.split(/\s+/).filter(Boolean);
  const cjk = text.match(/\p{Script=Han}/gu)?.length ?? 0;

  if (TABLE_CELL_TAGS.has(tag)) {
    if (TABLE_CELL_SKIP_PATTERNS.some((pattern) => pattern.test(text))) return false;
    return explicitTarget
      ? words.length >= 2 || cjk >= 4
      : meetsBlockProseThreshold(text, words, cjk);
  }
  if (CORE_PROSE_TAGS.has(tag)) return true;
  if (explicitTarget) return true;
  if (SUB_HEADING_TAGS.has(tag)) {
    if (COUNTER_HEADING_RE.test(text)) return false;
    if (el.closest('article, main, .markdown-body')) return true;
    return words.length >= 3 || cjk >= 4;
  }
  if (tag === 'LI') {
    if (el.closest('article, main, .markdown-body')) {
      return words.length >= 2 || cjk >= 4;
    }
    return meetsBlockProseThreshold(text, words, cjk);
  }
  return meetsBlockProseThreshold(text, words, cjk);
}

const NON_CONTENT_RE =
  /\b(nav|header|footer|sidebar|aside|menu|comment|comments|modal|popup|banner|cookie|breadcrumb|related|recommend|ad|ads|advert)\b/i;

function validExcludeSelectors(doc: Document, selectors: string[]): string[] {
  const valid: string[] = [];
  for (const sel of selectors) {
    const trimmed = sel.trim();
    if (!trimmed) continue;
    try {
      doc.querySelector(trimmed);
      valid.push(trimmed);
    } catch {
      // 忽略语法无效的 CSS 选择器。
    }
  }
  return valid;
}

function hasSkippedAncestor(el: Element): boolean {
  let parent = el.parentElement;
  while (parent) {
    if (shouldSkip(parent)) return true;
    parent = parent.parentElement;
  }
  return false;
}

function insideExcludedAncestor(el: Element, selectors: string[]): boolean {
  for (const sel of selectors) {
    try {
      if (el.closest(sel)) return true;
    } catch {
      // 忽略无效选择器。
    }
  }
  return false;
}

function matchesAnySelector(el: Element, selectors: string[]): boolean {
  for (const sel of selectors) {
    try {
      if (el.matches(sel)) return true;
    } catch {
      // 忽略无效选择器。
    }
  }
  return false;
}

function scoreRoot(el: Element): number {
  if (shouldSkip(el) || inChrome(el)) return -1;
  const marker = `${el.id} ${typeof el.className === 'string' ? el.className : ''}`;
  const blocks = el.querySelectorAll('p, h1, h2, h3, h4, h5, h6, li, blockquote');
  let proseLen = 0;
  let punct = 0;
  if (blocks.length > 0) {
    for (const block of Array.from(blocks)) {
      if (shouldSkip(block) || inChrome(block)) continue;
      let insideNoise = false;
      let parent: Element | null = block.parentElement;
      while (parent && parent !== el) {
        const pm = `${parent.id} ${typeof parent.className === 'string' ? parent.className : ''}`;
        if (NON_CONTENT_RE.test(pm)) {
          insideNoise = true;
          break;
        }
        parent = parent.parentElement;
      }
      if (insideNoise) continue;
      const t = ownText(block);
      if (t.length < 2) continue;
      proseLen += t.length;
      punct += (t.match(/[.!?。！？；;]/g) ?? []).length;
    }
  } else {
    const t = ownText(el);
    proseLen = t.length;
    punct = (t.match(/[.!?。！？；;]/g) ?? []).length;
  }
  if (proseLen === 0) return 0;
  let linkChars = 0;
  for (const link of Array.from(el.querySelectorAll('a'))) {
    linkChars += (link.textContent ?? '').trim().length;
  }
  const linkRatio = linkChars / Math.max(1, proseLen);
  let score = proseLen + punct * 20;
  if (NON_CONTENT_RE.test(marker)) score *= 0.15;
  if (linkRatio > 0.55) score *= 0.25;
  return score;
}

export function pickRoot(doc: Document, scope: PageScope): ParentNode | null {
  if (scope === 'main') {
    const semantic = Array.from(doc.querySelectorAll('article, main, [role="main"]'));
    if (semantic.length > 0) {
      let best: Element | null = null;
      let bestScore = -1;
      for (const el of semantic) {
        const s = scoreRoot(el);
        if (s > bestScore) {
          bestScore = s;
          best = el;
        }
      }
      if (best && (bestScore >= 80 || semantic.length === 1)) return best;
    }
    if (doc.body) {
      const containers = Array.from(doc.body.querySelectorAll('div, section')).slice(0, 400);
      let best: Element | null = null;
      let bestScore = 0;
      for (const el of containers) {
        const s = scoreRoot(el);
        if (s < 120) continue;
        if (!best || s > bestScore || (best.contains(el) && s >= bestScore * 0.95)) {
          best = el;
          bestScore = s;
        }
      }
      if (best) return best;
    }
  }
  return doc.body;
}

function dedupeRoots(elements: Element[]): Element[] {
  const unique = Array.from(new Set(elements));
  return unique.filter((el) => !unique.some((other) => other !== el && other.contains(el)));
}

function isRootNoTranslate(el: Element | null): boolean {
  if (!el) return false;
  if ((el.getAttribute('translate') ?? '').toLowerCase() === 'no') return true;
  return el.classList.contains('notranslate');
}

export function scanDocument(
  doc: Document,
  scope: PageScope,
  excludeSelectors: string[] = [],
  pageUrl?: string,
): ScanResult {
  if (isRootNoTranslate(doc.documentElement) || isRootNoTranslate(doc.body)) {
    return { candidates: [], truncated: false };
  }
  const url = pageUrl ?? (doc.defaultView?.location?.href || doc.URL);
  const rule = matchBuiltinPageRule(url, doc);
  if (rule && (rule.skipPage || isExcludedRulePath(rule, url))) {
    return { candidates: [], truncated: false };
  }

  const candidates: Candidate[] = [];
  let visited = 0;
  let frames = 0;
  const seen = new Set<Element>();
  const excludes = validExcludeSelectors(doc, [
    ...GLOBAL_EXCLUDE_SELECTORS,
    ...(rule?.excludeSelectors ?? []),
    ...excludeSelectors,
  ]);

  const visit = (el: Element, frameDepth: number, explicitTarget: boolean): void => {
    if (visited++ > MAX_ELEMENTS) return;
    if (seen.has(el)) return;
    seen.add(el);
    if (shouldSkip(el)) return;
    if (excludes.length > 0 && matchesAnySelector(el, excludes)) return;
    const tag = tagOf(el);

    if (tag === 'IFRAME' || tag === 'FRAME') {
      if (frameDepth >= MAX_FRAME_DEPTH || frames >= MAX_FRAMES) return;
      frames += 1;
      try {
        const inner = (el as HTMLIFrameElement).contentDocument;
        if (inner?.body) visit(inner.body, frameDepth + 1, false);
      } catch {
        // 跨源框架不可访问。
      }
      return;
    }

    const shadow = (el as HTMLElement).shadowRoot;
    if (shadow) {
      for (const child of Array.from(shadow.children)) visit(child, frameDepth, explicitTarget);
    }

    if (isFlowContainer(el)) {
      if (el.childElementCount === 0) {
        const flowText = ownText(el);
        if (isTranslatable(el, flowText, explicitTarget)) {
          candidates.push({ el, text: flowText });
        }
      } else {
        for (const child of Array.from(el.children)) visit(child, frameDepth, explicitTarget);
      }
      return;
    }
    if (hasBlockChild(el)) {
      for (const child of Array.from(el.children)) visit(child, frameDepth, explicitTarget);
      return;
    }
    const text = ownText(el);
    if (isTranslatable(el, text, explicitTarget)) candidates.push({ el, text });
    for (const child of Array.from(el.children)) {
      const childTag = tagOf(child);
      if (childTag === 'IFRAME' || (child as HTMLElement).shadowRoot) {
        visit(child, frameDepth, false);
      }
    }
  };

  if (rule?.selectors?.length) {
    const matched: Element[] = [];
    for (const sel of rule.selectors) {
      try {
        matched.push(...Array.from(doc.querySelectorAll(sel)));
      } catch {
        // 忽略无效选择器。
      }
    }
    for (const target of dedupeRoots(matched)) {
      if (hasSkippedAncestor(target)) continue;
      if (excludes.length > 0 && insideExcludedAncestor(target, excludes)) continue;
      visit(target, 0, true);
    }
    return { candidates, truncated: false };
  }

  const root = pickRoot(doc, scope);
  if (root) {
    if (root instanceof Element) visit(root, 0, false);
    else for (const child of Array.from(root.children)) visit(child, 0, false);
  }
  return { candidates, truncated: false };
}

export interface Limited {
  accepted: Candidate[];
  chars: number;
  truncated: boolean;
}

/** 应用每页 1,000 段 / 200,000 字符限制。 */
export function applyPageLimits(
  candidates: Candidate[],
  used: { segments: number; chars: number } = { segments: 0, chars: 0 },
): Limited {
  const accepted: Candidate[] = [];
  let segments = used.segments;
  let chars = used.chars;
  let truncated = false;
  for (const candidate of candidates) {
    const length = [...candidate.text].length;
    if (
      segments >= MAX_PAGE_SEGMENTS ||
      chars + Math.min(length, MAX_SEGMENT_CHARS) > MAX_PAGE_CHARS
    ) {
      truncated = true;
      break;
    }
    accepted.push(candidate);
    segments += 1;
    chars += length;
  }
  return { accepted, chars: chars - used.chars, truncated };
}
