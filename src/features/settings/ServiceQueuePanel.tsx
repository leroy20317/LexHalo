import { ArrowDown, ArrowUp, Boxes, Star, Trash2 } from 'lucide-react';
import type { ProviderConfig } from '../../types/ui';
import { isChatConfig, isKeylessBuiltin } from '../../content/catalog';
import { ProviderIcon } from '../../components/ProviderIcon';
import {
  Button,
  CompactSwitch,
  RankBadge,
  ServiceOrderPreviewBar,
  StatusBadge,
  Tooltip,
} from '../../components/ui';
import { ProviderDragGrip, ProviderDragList, SortableProviderItem } from '../providerDrag';
import { MAX_ENABLED_PROVIDERS, partitionQueueByEnabled } from './queueUtils';

function credentialMissing(value: unknown): boolean {
  return typeof value !== 'string';
}

function modelSummaryLabel(p: ProviderConfig): string {
  if (isChatConfig(p) || p.type === 'ollama') return p.model || '尚未选择模型';
  switch (p.type) {
    case 'deepl':
      return 'DeepL 翻译';
    case 'deeplx':
      return 'DeepLX 翻译';
    case 'google-free':
      return '谷歌翻译';
    case 'microsoft-free':
      return '微软翻译';
    case 'bilibili':
      return p.model || '哔哩翻译';
    default:
      return '百度翻译';
  }
}

function sourceBadgeInfo(p: ProviderConfig): {
  label: string;
  tone: 'local' | 'builtin' | 'api';
} {
  if (p.type === 'ollama') return { label: '本机离线', tone: 'local' };
  if (isKeylessBuiltin(p.type)) return { label: '内置免密', tone: 'builtin' };
  if (isChatConfig(p)) return { label: 'AI 模型', tone: 'api' };
  return { label: '官方接口', tone: 'api' };
}

export interface ServiceQueuePanelProps {
  providers: ProviderConfig[];
  isOrderingProviders: boolean;
  onReorderProvider: (activeId: string, targetId: string, after?: boolean) => void;
  onToggleProvider: (id: string, enabled: boolean) => void;
  onEditProvider: (provider: ProviderConfig) => void;
  onRequestDeleteProvider: (id: string) => void;
}

export function ServiceQueuePanel({
  providers,
  isOrderingProviders,
  onReorderProvider,
  onToggleProvider,
  onEditProvider,
  onRequestDeleteProvider,
}: ServiceQueuePanelProps) {
  if (providers.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-hairline-strong bg-surface p-8 text-center text-xs text-ink-secondary">
        <Boxes size={28} className="mb-2 text-accent" />
        <p className="font-bold text-ink">尚未配置任何翻译服务</p>
        <p className="mt-1 text-ink-secondary">添加一个服务，即可开始翻译。</p>
      </div>
    );
  }

  const ordered = partitionQueueByEnabled(providers);
  const enabledList = ordered.filter((item) => item.enabled);
  const disabledList = ordered.filter((item) => !item.enabled);
  const firstEnabledId = enabledList[0]?.id;
  const reachedEnabledLimit = enabledList.length >= MAX_ENABLED_PROVIDERS;

  return (
    <div className="space-y-3">
      <ServiceOrderPreviewBar providers={ordered} />

      <div role="list" aria-label="翻译服务列表" className="space-y-2">
        {isOrderingProviders ? (
          <p role="status" className="px-1 text-xs text-ink-muted">
            正在保存…
          </p>
        ) : null}

        <ProviderDragList
          ids={ordered.map((item) => item.id)}
          names={Object.fromEntries(ordered.map((item) => [item.id, item.name]))}
          disabled={isOrderingProviders}
          onReorder={(activeId, overId, after) => {
            onReorderProvider(activeId, overId, after);
          }}
        >
          {ordered.map((p, idx) => {
            const rank = p.enabled ? enabledList.findIndex((item) => item.id === p.id) + 1 : 0;
            const isFirstEnabled = firstEnabledId === p.id;
            const isFirstDisabled = !p.enabled && idx === enabledList.length;
            const keyless = isKeylessBuiltin(p.type);
            const expectedSecret = isChatConfig(p)
              ? p.apiKey
              : p.type === 'deepl'
                ? p.authKey
                : p.type === 'baidu'
                  ? p.secretKey
                  : undefined;
            const hasCredentialIssue =
              p.type === 'ollama' || p.type === 'deeplx' || keyless
                ? false
                : credentialMissing(expectedSecret);
            const modelLabel = modelSummaryLabel(p);
            const modeDesc = p.requestMode === 'manual' ? '在比较译文中手动选择' : '随翻译自动使用';
            const sourceBadge = sourceBadgeInfo(p);
            const prevCandidate = idx > 0 ? ordered[idx - 1] : undefined;
            const nextCandidate = idx < ordered.length - 1 ? ordered[idx + 1] : undefined;
            const prevItem = prevCandidate?.enabled === p.enabled ? prevCandidate : undefined;
            const nextItem = nextCandidate?.enabled === p.enabled ? nextCandidate : undefined;

            return (
              <div key={p.id} className="space-y-2">
                {isFirstDisabled ? (
                  <div
                    role="presentation"
                    data-testid="disabled-services-divider"
                    className="flex items-center gap-2 pt-2 text-[11px] font-semibold text-ink-muted"
                  >
                    <span>未启用服务</span>
                    <span className="h-px flex-1 bg-hairline" />
                    <span>不参与浮窗翻译队列</span>
                  </div>
                ) : null}
                <SortableProviderItem
                  id={p.id}
                  disabled={isOrderingProviders}
                  role="listitem"
                  aria-label={`翻译服务 ${p.name}`}
                  data-provider-id={p.id}
                  className={`relative flex flex-col gap-2 rounded-xl border px-3.5 py-2.5 transition-colors sm:grid sm:grid-cols-[24px_36px_minmax(0,1fr)_auto] sm:items-center sm:gap-x-2.5 sm:gap-y-1 ${
                    p.enabled
                      ? 'border-hairline bg-surface shadow-2xs'
                      : 'border-hairline bg-surface-2 text-ink-muted opacity-80'
                  }`}
                >
                  <div className="flex items-center gap-2 sm:contents">
                    <div className="sm:col-start-1 sm:row-span-2 sm:row-start-1 sm:self-center">
                      <ProviderDragGrip
                        disabled={isOrderingProviders}
                        label={`拖动排序 ${p.name}`}
                        onKeyDown={(event) => {
                          if (!['ArrowUp', 'ArrowDown', 'Home'].includes(event.key)) return;
                          event.preventDefault();
                          const target =
                            event.key === 'Home'
                              ? p.enabled
                                ? enabledList[0]
                                : disabledList[0]
                              : event.key === 'ArrowUp'
                                ? prevItem
                                : nextItem;
                          if (target && target.id !== p.id) {
                            onReorderProvider(p.id, target.id, event.key === 'ArrowDown');
                          }
                        }}
                      />
                    </div>

                    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-subtle text-ink sm:col-start-2 sm:row-span-2 sm:row-start-1 sm:self-center">
                      <ProviderIcon
                        providerType={p.type}
                        presetId={p.presetId}
                        name={p.name}
                        size={22}
                      />
                    </span>

                    <div className="flex min-h-7 min-w-0 flex-1 flex-wrap items-center gap-1.5 sm:col-start-3 sm:row-start-1">
                      {rank > 0 ? <RankBadge rank={rank} isPreferred={isFirstEnabled} /> : null}
                      <span title={p.name} className="truncate text-[13px] font-semibold text-ink">
                        {p.name}
                      </span>
                      <StatusBadge tone={sourceBadge.tone}>{sourceBadge.label}</StatusBadge>
                      {keyless ? <span className="sr-only">内置</span> : null}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-1.5 sm:col-start-4 sm:row-start-1">
                    <div className="flex items-center gap-1">
                      <Button
                        isIconOnly
                        variant="ghost"
                        size="sm"
                        isDisabled={isOrderingProviders || !prevItem}
                        aria-label={`上移 ${p.name}`}
                        onPress={() => {
                          if (prevItem) onReorderProvider(p.id, prevItem.id, false);
                        }}
                        className="size-7 min-h-7 min-w-7 rounded-md border border-hairline bg-surface text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-35"
                      >
                        <ArrowUp size={13} />
                      </Button>
                      <Button
                        isIconOnly
                        variant="ghost"
                        size="sm"
                        isDisabled={isOrderingProviders || !nextItem}
                        aria-label={`下移 ${p.name}`}
                        onPress={() => {
                          if (nextItem) onReorderProvider(p.id, nextItem.id, true);
                        }}
                        className="size-7 min-h-7 min-w-7 rounded-md border border-hairline bg-surface text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-35"
                      >
                        <ArrowDown size={13} />
                      </Button>
                    </div>

                    {isFirstEnabled ? (
                      <span
                        aria-label="当前首选"
                        data-preferred-badge=""
                        className="inline-flex h-7 items-center gap-1 rounded-md bg-accent-soft px-2 text-[11px] font-semibold text-accent-ink"
                      >
                        <Star size={12} className="fill-current" />
                        首选
                      </span>
                    ) : p.enabled ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        isDisabled={isOrderingProviders}
                        aria-label="设为首选"
                        onPress={() => {
                          const first = enabledList[0] ?? ordered[0];
                          if (first) onReorderProvider(p.id, first.id, false);
                        }}
                        className="inline-flex h-7 min-h-7 items-center gap-1 rounded-md border border-hairline-strong bg-surface px-2 text-[11px] font-semibold text-accent-ink hover:bg-accent-soft"
                      >
                        <Star size={12} />
                        设为首选
                      </Button>
                    ) : null}
                  </div>

                  <div className="flex min-w-0 items-center gap-2 text-[11px] sm:col-start-3 sm:row-start-2">
                    <p
                      title={`${modelLabel} · ${modeDesc}`}
                      className="min-w-0 truncate text-xs text-ink-secondary"
                    >
                      {modelLabel} · {modeDesc}
                    </p>
                    {p.enabled && p.status === 'ready' && Number.isFinite(p.latencyMs) ? (
                      <span
                        title={`上次测试 ${p.latencyMs} ms`}
                        className="shrink-0 rounded bg-success-soft px-1.5 py-0.5 font-mono text-[10px] font-medium text-success tabular-nums"
                      >
                        {p.latencyMs} ms
                      </span>
                    ) : null}
                    {!p.enabled ? <span className="shrink-0 text-ink-muted">已停用</span> : null}
                  </div>

                  <div className="flex h-7 flex-wrap items-center justify-end gap-1.5 sm:col-start-4 sm:row-start-2">
                    <CompactSwitch
                      isDisabled={isOrderingProviders || (!p.enabled && reachedEnabledLimit)}
                      isSelected={p.enabled}
                      onChange={(selected) => onToggleProvider(p.id, selected)}
                      layout="inline"
                    >
                      {p.enabled ? '启用' : '停用'}
                    </CompactSwitch>
                    {!keyless ? (
                      <>
                        <Button
                          variant="ghost"
                          size="sm"
                          isDisabled={isOrderingProviders}
                          onPress={() => onEditProvider(p)}
                          aria-label="配置参数"
                          className="h-7 min-h-7 shrink-0 rounded-lg border border-hairline px-2.5 text-xs text-ink-secondary hover:bg-subtle hover:text-ink"
                        >
                          设置
                        </Button>
                        <Tooltip delay={350}>
                          <Tooltip.Trigger role="presentation" className="inline-flex">
                            <Button
                              variant="ghost"
                              size="sm"
                              isIconOnly
                              isDisabled={isOrderingProviders}
                              onPress={() => onRequestDeleteProvider(p.id)}
                              aria-label="删除服务实例"
                              className="size-7 min-w-7 text-ink-muted hover:bg-danger-soft hover:text-danger"
                            >
                              <Trash2 size={14} />
                            </Button>
                          </Tooltip.Trigger>
                          <Tooltip.Content>删除</Tooltip.Content>
                        </Tooltip>
                      </>
                    ) : null}
                  </div>

                  {hasCredentialIssue ? (
                    <p
                      data-testid="missing-credential-notice"
                      role="status"
                      className="mt-1 text-[11px] leading-4 text-warning sm:col-span-2 sm:col-start-3"
                    >
                      凭据缺失，请重新填写
                    </p>
                  ) : null}
                </SortableProviderItem>
              </div>
            );
          })}
        </ProviderDragList>
      </div>
    </div>
  );
}
