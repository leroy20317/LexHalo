import { useEffect, useState } from 'react';
import { Button } from '@heroui/react';
import type { JsonObject } from '../shared/contract';
import { TARGET_LANGUAGES } from '../shared/languages';
import type { BrowserPrefs, SiteRule } from '../shared/messages';
import { ExtAlignedAction, ExtTextField, sendRuntimeMessage } from '../ui/controls';
import { ExtSectionCard, ExtStatusBadge } from '../ui/primitives';

interface GrantedSiteItem {
  pattern: string;
  host: string;
  disabled: boolean;
}

const HOST_RE = /^[a-z0-9.\-[\]:]{1,255}$/;

function splitTopLevelSelectors(raw: string): string[] {
  const result: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: '"' | "'" | null = null;
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']' && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const item = raw.slice(start, i).trim();
      if (item) result.push(item);
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail) result.push(tail);
  return result;
}

function blankRule(host: string): SiteRule {
  return {
    host,
    autoTranslate: false,
    paused: false,
    scope: '',
    displayMode: '',
    sourceLang: '',
    targetLang: '',
    instanceId: '',
    expertId: '',
    glossaryIds: [],
  };
}

function writeRule(prefs: BrowserPrefs, host: string, patch: Partial<SiteRule>): BrowserPrefs {
  const prev = prefs.siteRules.find((item) => item.host === host) ?? blankRule(host);
  const next = { ...prev, ...patch, host };
  const rest = prefs.siteRules.filter((item) => item.host !== host);
  const unused =
    !next.autoTranslate &&
    !next.paused &&
    !next.scope &&
    !next.displayMode &&
    !next.sourceLang &&
    !next.targetLang &&
    !next.instanceId &&
    !next.expertId &&
    next.glossaryIds.length === 0 &&
    (next.excludeSelectors?.length ?? 0) === 0;
  return { ...prefs, siteRules: unused ? rest : [...rest, next] };
}

export interface SiteRulesAndAuthSectionProps {
  prefs: BrowserPrefs;
  baseRevision?: string;
  providers?: JsonObject[];
  experts?: JsonObject[];
  onPrefsChanged: (next: BrowserPrefs, configRevision: string) => void;
}

export function SiteRulesAndAuthSection({
  prefs,
  baseRevision = '',
  providers = [],
  experts = [],
  onPrefsChanged,
}: SiteRulesAndAuthSectionProps) {
  const [hostInput, setHostInput] = useState('');
  const [alwaysInput, setAlwaysInput] = useState('');
  const [neverInput, setNeverInput] = useState('');
  const [selectorHostInput, setSelectorHostInput] = useState('');
  const [selectorInput, setSelectorInput] = useState('');
  const [sites, setSites] = useState<GrantedSiteItem[]>([]);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [revokingOrigin, setRevokingOrigin] = useState<string | null>(null);

  const loadSites = async () => {
    const res = await sendRuntimeMessage<{ sites: GrantedSiteItem[] }>({
      type: 'options/sites-list',
    });
    if (res.ok && Array.isArray(res.sites)) {
      setSites(res.sites);
    }
  };

  useEffect(() => {
    let active = true;
    void sendRuntimeMessage<{ sites: GrantedSiteItem[] }>({
      type: 'options/sites-list',
    }).then((res) => {
      if (active && res.ok && Array.isArray(res.sites)) {
        setSites(res.sites);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const savePrefs = async (next: BrowserPrefs, note?: string) => {
    const res = await sendRuntimeMessage<{ prefs: BrowserPrefs; configRevision: string }>({
      type: 'options/prefs-set',
      prefs: next,
      baseRevision,
    });
    if (!res.ok) {
      setFeedback(res.message);
      return;
    }
    onPrefsChanged(res.prefs, res.configRevision);
    if (note) setFeedback(note);
  };

  const toggleLanguage = (key: 'alwaysLanguages' | 'neverLanguages', id: string) => {
    const current = prefs[key];
    const nextList = current.includes(id)
      ? current.filter((item) => item !== id)
      : [...current, id];
    void savePrefs({ ...prefs, [key]: nextList });
  };

  const normalizeHost = (raw: string) =>
    raw
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/:\d+$/, '');

  const handleRevoke = async (origin: string) => {
    setRevokingOrigin(origin);
    setFeedback(null);
    const res = await sendRuntimeMessage({ type: 'options/site-revoke', origin });
    setRevokingOrigin(null);
    if (!res.ok) {
      setFeedback(res.message);
      return;
    }
    setFeedback(`已撤销 ${origin} 的站点权限`);
    await loadSites();
  };

  const providerName = (id: string) => String(providers.find((item) => item.id === id)?.name ?? id);
  const expertName = (id: string) => String(experts.find((item) => item.id === id)?.name ?? id);

  return (
    <div className="flex flex-col gap-4">
      {feedback ? (
        <div
          role="status"
          className="rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] px-4 py-2.5 text-xs font-medium text-[var(--lh-text-primary)] shadow-2xs"
        >
          {feedback}
        </div>
      ) : null}

      <ExtSectionCard title="语言策略" description="打开网页检测到对应语种时，自动翻译或始终跳过。">
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <span className="text-xs font-semibold text-[var(--lh-text-primary)]">
              总是自动翻译的语言
            </span>
            <div className="flex flex-wrap gap-1.5">
              {TARGET_LANGUAGES.map((item) => {
                const active = prefs.alwaysLanguages.includes(item.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleLanguage('alwaysLanguages', item.id)}
                    className={`h-8 rounded-lg border px-2.5 text-xs font-medium transition-colors ${
                      active
                        ? 'border-[var(--lh-accent)] bg-[var(--lh-accent-soft)] text-[var(--lh-accent)]'
                        : 'border-[var(--lh-border)] bg-transparent text-[var(--lh-text-secondary)]'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-col gap-2 border-t border-[var(--lh-border)] pt-3">
            <span className="text-xs font-semibold text-[var(--lh-text-primary)]">
              永不自动翻译的语言
            </span>
            <div className="flex flex-wrap gap-1.5">
              {TARGET_LANGUAGES.map((item) => {
                const active = prefs.neverLanguages.includes(item.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleLanguage('neverLanguages', item.id)}
                    className={`h-8 rounded-lg border px-2.5 text-xs font-medium transition-colors ${
                      active
                        ? 'border-[var(--lh-accent)] bg-[var(--lh-accent-soft)] text-[var(--lh-accent)]'
                        : 'border-[var(--lh-border)] bg-transparent text-[var(--lh-text-secondary)]'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </ExtSectionCard>

      <ExtSectionCard
        title="按域名站点规则"
        description="单独配置网站是否自动翻译；停用自动翻译仅影响自动触发，不撤销主机访问授权。"
      >
        <div className="mb-4 grid grid-cols-1 gap-3 min-[900px]:grid-cols-2">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
            <ExtTextField
              label="总是翻译域名"
              value={alwaysInput}
              onChange={setAlwaysInput}
              placeholder="docs.python.org"
            />
            <ExtAlignedAction>
              <Button
                size="sm"
                variant="ghost"
                className="h-[38px] rounded-[10px] border border-[var(--lh-border-strong)] px-3 text-xs font-semibold"
                onPress={() => {
                  const host = normalizeHost(alwaysInput);
                  if (!host) return;
                  setAlwaysInput('');
                  void savePrefs(writeRule(prefs, host, { autoTranslate: true, paused: false }));
                }}
              >
                添加
              </Button>
            </ExtAlignedAction>
          </div>

          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
            <ExtTextField
              label="不自动翻译域名"
              value={neverInput}
              onChange={setNeverInput}
              placeholder="localhost"
            />
            <ExtAlignedAction>
              <Button
                size="sm"
                variant="ghost"
                className="h-[38px] rounded-[10px] border border-[var(--lh-border-strong)] px-3 text-xs font-semibold"
                onPress={() => {
                  const host = normalizeHost(neverInput);
                  if (!host) return;
                  setNeverInput('');
                  void savePrefs(writeRule(prefs, host, { autoTranslate: false, paused: true }));
                }}
              >
                添加
              </Button>
            </ExtAlignedAction>
          </div>
        </div>

        <div className="mb-4 grid grid-cols-1 gap-3 min-[900px]:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto] items-start">
          <ExtTextField
            label="排除区域域名"
            value={selectorHostInput}
            onChange={setSelectorHostInput}
            placeholder="github.com"
          />
          <ExtTextField
            label="排除 CSS 选择器"
            value={selectorInput}
            onChange={setSelectorInput}
            placeholder=".sidebar, .comment-reactions"
          />
          <ExtAlignedAction>
            <Button
              size="sm"
              variant="ghost"
              className="h-[38px] rounded-[10px] border border-[var(--lh-border-strong)] px-3 text-xs font-semibold"
              onPress={() => {
                const host = normalizeHost(selectorHostInput);
                const raw = selectorInput.trim();
                if (!host || !HOST_RE.test(host)) {
                  setFeedback('请输入有效的站点域名（如 github.com）');
                  return;
                }
                if (!raw) return;
                const existing =
                  prefs.siteRules.find((item) => item.host === host)?.excludeSelectors ?? [];
                const added = splitTopLevelSelectors(raw);
                if (added.length === 0) return;
                const merged = Array.from(new Set([...existing, ...added])).slice(0, 20);
                setSelectorInput('');
                void savePrefs(
                  writeRule(prefs, host, { excludeSelectors: merged }),
                  `已更新 ${host} 的排除选择器`,
                );
              }}
            >
              添加排除选择器
            </Button>
          </ExtAlignedAction>
        </div>

        <div className="overflow-x-auto rounded-lg border border-[var(--lh-border)]">
          <table className="w-full min-w-[540px] border-collapse text-left text-xs">
            <thead className="bg-[var(--lh-surface-2)] text-[11px] font-semibold text-[var(--lh-text-secondary)]">
              <tr>
                <th className="border-b border-[var(--lh-border)] px-3 py-2">域名</th>
                <th className="border-b border-[var(--lh-border)] px-3 py-2">自动策略</th>
                <th className="border-b border-[var(--lh-border)] px-3 py-2">范围 / 样式</th>
                <th className="border-b border-[var(--lh-border)] px-3 py-2">指定服务 / 专家</th>
                <th className="border-b border-[var(--lh-border)] px-3 py-2 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--lh-border)]">
              {prefs.siteRules.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-[var(--lh-text-muted)]">
                    暂无站点定制规则
                  </td>
                </tr>
              ) : (
                prefs.siteRules.map((rule) => (
                  <tr key={rule.host} className="hover:bg-[var(--lh-surface-2)]">
                    <td className="px-3 py-2 font-mono font-medium text-[var(--lh-text-primary)]">
                      {rule.host}
                    </td>
                    <td className="px-3 py-2">
                      {rule.autoTranslate ? (
                        <ExtStatusBadge tone="local">总是自动翻译</ExtStatusBadge>
                      ) : rule.paused ? (
                        <ExtStatusBadge tone="cloud">暂不自动翻译</ExtStatusBadge>
                      ) : (
                        <ExtStatusBadge tone="neutral">按默认规则</ExtStatusBadge>
                      )}
                    </td>
                    <td className="px-3 py-2 text-[var(--lh-text-secondary)]">
                      {(rule.scope === 'main'
                        ? '仅正文'
                        : rule.scope === 'page'
                          ? '整页'
                          : '默认范围') +
                        ' · ' +
                        (rule.displayMode === 'translation'
                          ? '仅译文'
                          : rule.displayMode === 'bilingual'
                            ? '双语对照'
                            : '默认样式') +
                        (rule.excludeSelectors?.length
                          ? ` · 排除 ${rule.excludeSelectors.length} 项`
                          : '')}
                    </td>
                    <td className="px-3 py-2 text-[var(--lh-text-secondary)]">
                      {rule.instanceId ? providerName(rule.instanceId) : '默认服务'}
                      {rule.expertId ? ` · ${expertName(rule.expertId)}` : ''}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <button
                        type="button"
                        onClick={() =>
                          void savePrefs({
                            ...prefs,
                            siteRules: prefs.siteRules.filter((item) => item.host !== rule.host),
                          })
                        }
                        className="rounded px-2 py-1 text-[11px] font-semibold text-[var(--lh-danger)] hover:bg-[var(--lh-danger-soft)]"
                      >
                        移除规则
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </ExtSectionCard>

      <ExtSectionCard
        title="已授权站点与主机权限"
        description="管理扩展已被授予访问权限的站点来源；关闭划词或自动翻译不等于撤销站点权限。"
      >
        <div className="mb-3 grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
          <ExtTextField
            label="划词禁用域名"
            value={hostInput}
            onChange={setHostInput}
            placeholder="example.com"
          />
          <ExtAlignedAction>
            <Button
              size="sm"
              variant="ghost"
              className="h-[38px] rounded-[10px] border border-[var(--lh-border-strong)] px-3 text-xs font-semibold"
              onPress={() => {
                const host = normalizeHost(hostInput);
                if (!host || prefs.disabledSites.includes(host)) return;
                setHostInput('');
                void savePrefs(
                  { ...prefs, disabledSites: [...prefs.disabledSites, host] },
                  `已将 ${host} 加入划词禁用列表`,
                );
              }}
            >
              添加禁用域名
            </Button>
          </ExtAlignedAction>
        </div>

        <div className="space-y-2">
          {sites.length === 0 ? (
            <p className="m-0 text-xs text-[var(--lh-text-muted)]">
              当前未读取到单独授予的站点源，或扩展使用清单默认权限。
            </p>
          ) : (
            sites.map((site) => (
              <div
                key={site.pattern}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--lh-border)] bg-[var(--lh-surface-2)] px-3 py-2 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-mono font-medium text-[var(--lh-text-primary)]">
                    {site.pattern}
                  </span>
                  {site.disabled ? (
                    <span className="ml-2 text-[11px] text-[var(--lh-text-muted)]">
                      已禁用划词图标
                    </span>
                  ) : null}
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  isDisabled={revokingOrigin === site.pattern}
                  onPress={() => void handleRevoke(site.pattern)}
                  className="h-7 rounded-md border border-[var(--lh-danger)]/30 px-2.5 text-[11px] font-semibold text-[var(--lh-danger)] hover:bg-[var(--lh-danger-soft)]"
                >
                  {revokingOrigin === site.pattern ? '撤销中…' : '撤销授权'}
                </Button>
              </div>
            ))
          )}
        </div>
      </ExtSectionCard>
    </div>
  );
}
