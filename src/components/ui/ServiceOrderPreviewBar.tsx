import { Star } from 'lucide-react';
import type { ProviderConfig } from '../../types/ui';
import { MAX_ENABLED_PROVIDERS } from '../../features/settings/queueUtils';

export interface ServiceOrderPreviewBarProps {
  providers: readonly Pick<ProviderConfig, 'id' | 'name' | 'enabled' | 'requestMode'>[];
  className?: string;
}

export function ServiceOrderPreviewBar({ providers, className }: ServiceOrderPreviewBarProps) {
  const enabled = providers.filter((item) => item.enabled);
  const autoItems = enabled.filter((item) => item.requestMode !== 'manual');
  const manualItems = enabled.filter((item) => item.requestMode === 'manual');
  const overLimit = enabled.length > MAX_ENABLED_PROVIDERS;
  const atLimit = enabled.length >= MAX_ENABLED_PROVIDERS;

  return (
    <div
      data-testid="service-order-preview"
      className={['rounded-xl border border-hairline bg-surface-2 px-3.5 py-2.5 text-xs', className]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0 font-semibold text-ink-secondary">浮窗自动展开</span>
            {autoItems.length === 0 ? (
              <span className="text-ink-muted">暂无自动展开服务</span>
            ) : (
              autoItems.map((item, idx) => {
                const rank = enabled.findIndex((p) => p.id === item.id) + 1;
                return (
                  <span key={item.id} className="inline-flex items-center gap-1">
                    {idx > 0 ? <span className="text-ink-muted">→</span> : null}
                    <span
                      className={
                        rank === 1
                          ? 'inline-flex items-center gap-1 rounded-md bg-accent px-2 py-0.5 text-[11px] font-semibold text-accent-fg'
                          : 'inline-flex items-center gap-1 rounded-md border border-hairline bg-surface px-2 py-0.5 text-[11px] font-medium text-ink'
                      }
                    >
                      <span className="font-mono tabular-nums">#{rank}</span>
                      {rank === 1 ? <Star size={10} className="fill-current" /> : null}
                      <span className="max-w-[140px] truncate">{item.name}</span>
                    </span>
                  </span>
                );
              })
            )}
          </div>

          {manualItems.length > 0 ? (
            <div className="flex min-w-0 flex-wrap items-center gap-1.5 border-l border-hairline pl-3 max-sm:border-l-0 max-sm:pl-0">
              <span className="shrink-0 font-semibold text-ink-secondary">浮窗按需追加</span>
              {manualItems.map((item) => (
                <span
                  key={item.id}
                  className="inline-flex items-center gap-1 rounded-md border border-dashed border-hairline-strong bg-surface px-2 py-0.5 text-[11px] font-medium text-ink-secondary"
                >
                  + {item.name}
                </span>
              ))}
            </div>
          ) : null}
        </div>

        <span
          data-testid="service-enabled-limit"
          className={`shrink-0 text-[11px] font-medium tabular-nums ${
            overLimit ? 'text-danger' : atLimit ? 'text-warning' : 'text-ink-muted'
          }`}
        >
          {overLimit
            ? `已启用 ${enabled.length}/${MAX_ENABLED_PROVIDERS}（已超上限，请停用多余服务）`
            : `已启用 ${enabled.length}/${MAX_ENABLED_PROVIDERS}（最多同时启用 ${MAX_ENABLED_PROVIDERS} 个）`}
        </span>
      </div>
    </div>
  );
}
