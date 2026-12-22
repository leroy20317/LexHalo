import academicRules from './rules/academic.json';
import developerRules from './rules/developer.json';
import frameworkRules from './rules/frameworks.json';
import mediaRules from './rules/media.json';
import socialRules from './rules/social.json';
import webappsRules from './rules/webapps.json';

export type PageRuleCategory =
  'webapps' | 'developer' | 'academic' | 'social' | 'media' | 'frameworks';

export interface RawBuiltinPageRule {
  id: string;
  hosts?: string[];
  detectSelectors?: string[];
  pathPrefixes?: string[];
  excludePaths?: string[];
  skipPage?: boolean;
  selectors?: string[];
  excludeSelectors?: string[];
}

export interface BuiltinPageRule extends RawBuiltinPageRule {
  category: PageRuleCategory;
  excludePathRegexes?: RegExp[];
}

export const PAGE_RULE_GROUPS: Record<PageRuleCategory, RawBuiltinPageRule[]> = {
  webapps: webappsRules,
  developer: developerRules,
  academic: academicRules,
  social: socialRules,
  media: mediaRules,
  frameworks: frameworkRules,
};

// 将路径通配符（如 /pricing*、/submit）编译为路径匹配正则。
export function compilePathPattern(rawPattern: string): RegExp {
  const pattern = rawPattern.trim();
  const hasSubtreeWildcard = pattern.endsWith('/*');
  const hasTrailingPrefixWildcard = !hasSubtreeWildcard && pattern.endsWith('*');
  const base = hasSubtreeWildcard
    ? pattern.slice(0, -2)
    : hasTrailingPrefixWildcard
      ? pattern.slice(0, -1)
      : pattern.replace(/\/+$/, '');
  const escaped = base
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\/+/g, '[^/]+/')
    .replace(/\*/g, '[^/]*');
  if (hasSubtreeWildcard) {
    return new RegExp(`^${escaped}(?:\\/.*)?$`);
  }
  if (hasTrailingPrefixWildcard) {
    return new RegExp(`^${escaped}.*$`);
  }
  return new RegExp(`^${escaped || '\\/'}\\/?$`);
}

const RULE_CATEGORIES: readonly PageRuleCategory[] = [
  'webapps',
  'developer',
  'academic',
  'social',
  'media',
  'frameworks',
];

export const BUILTIN_PAGE_RULES: BuiltinPageRule[] = RULE_CATEGORIES.flatMap((category) =>
  PAGE_RULE_GROUPS[category].map((rule) => ({
    ...rule,
    category,
    ...(rule.excludePaths?.length
      ? { excludePathRegexes: rule.excludePaths.map(compilePathPattern) }
      : {}),
  })),
);

function hostMatches(hostname: string, pattern: string): boolean {
  const host = hostname.toLowerCase();
  const target = pattern.toLowerCase();
  if (target.startsWith('*.') && target.endsWith('.*')) {
    const middle = target.slice(1, -1);
    const idx = host.indexOf(middle);
    return idx > 0 && idx + middle.length < host.length;
  }
  if (target.startsWith('*.')) {
    const suffix = target.slice(1);
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  if (target.endsWith('.*')) {
    const prefix = target.slice(0, -1);
    return host.startsWith(prefix) && host.length > prefix.length;
  }
  return host === target;
}

function parseHttpUrl(rawUrl: string | undefined): URL | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed;
  } catch {
    // 非标准 URL 仅允许继续尝试文档特征匹配。
  }
  return null;
}

function matchesDocSelectors(doc: Document | undefined, selectors: string[]): boolean {
  if (!doc) return false;
  for (const sel of selectors) {
    try {
      if (doc.querySelector(sel)) return true;
    } catch {
      // 忽略无效选择器。
    }
  }
  return false;
}

export function matchBuiltinPageRule(
  rawUrl: string | undefined,
  doc?: Document,
): BuiltinPageRule | null {
  const parsed = parseHttpUrl(rawUrl);
  for (const rule of BUILTIN_PAGE_RULES) {
    const hasHosts = Boolean(rule.hosts?.length);
    const hasDetect = Boolean(rule.detectSelectors?.length);
    if (!hasHosts && !hasDetect) continue;

    if (hasHosts) {
      if (!parsed || !rule.hosts!.some((pattern) => hostMatches(parsed.hostname, pattern))) {
        continue;
      }
      if (
        rule.pathPrefixes?.length &&
        !rule.pathPrefixes.some((prefix) => parsed.pathname.startsWith(prefix))
      ) {
        continue;
      }
    }

    if (hasDetect && !matchesDocSelectors(doc, rule.detectSelectors!)) {
      continue;
    }

    return rule;
  }
  return null;
}

export function isExcludedRulePath(rule: BuiltinPageRule, rawUrl: string | undefined): boolean {
  const patterns =
    rule.excludePathRegexes ??
    (rule.excludePaths?.length ? rule.excludePaths.map(compilePathPattern) : undefined);
  if (!patterns?.length || !rawUrl) return false;
  try {
    const { pathname } = new URL(rawUrl);
    return patterns.some((pattern) => pattern.test(pathname));
  } catch {
    return false;
  }
}
