import type { ReactNode } from 'react';
import { Star } from 'lucide-react';

export function ExtSectionHeader({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <h2 className="m-0 text-base font-bold text-[var(--lh-text-primary)]">{title}</h2>
        {description ? (
          <p className="m-0 mt-1 text-xs leading-5 text-[var(--lh-text-secondary)]">
            {description}
          </p>
        ) : null}
      </div>
      {action ? <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div> : null}
    </div>
  );
}

export function ExtSectionCard({
  title,
  description,
  headerAction,
  className,
  children,
}: {
  title?: string;
  description?: string;
  headerAction?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      className={[
        'rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface)] p-4 shadow-2xs',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {title || headerAction ? (
        <div className="mb-3 flex flex-wrap items-start justify-between gap-3 border-b border-[var(--lh-border)] pb-3">
          <div className="min-w-0 flex-1">
            {title ? (
              <h3 className="m-0 text-sm font-bold text-[var(--lh-text-primary)]">{title}</h3>
            ) : null}
            {description ? (
              <p className="m-0 mt-0.5 text-xs leading-5 text-[var(--lh-text-secondary)]">
                {description}
              </p>
            ) : null}
          </div>
          {headerAction ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">{headerAction}</div>
          ) : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function ExtRankBadge({
  rank,
  isPreferred = rank === 1,
}: {
  rank: number;
  isPreferred?: boolean;
}) {
  return (
    <span
      className={`inline-flex h-5 min-w-6 shrink-0 items-center justify-center rounded-md px-1.5 font-mono text-[11px] font-semibold tabular-nums ${
        isPreferred
          ? 'bg-[var(--lh-accent)] text-[var(--lh-accent-fg)]'
          : 'bg-[var(--lh-group)] text-[var(--lh-text-secondary)]'
      }`}
    >
      #{rank}
    </span>
  );
}

export type ExtStatusTone = 'local' | 'builtin' | 'api' | 'cloud' | 'danger' | 'neutral';

const EXT_STATUS_STYLES: Record<ExtStatusTone, string> = {
  local: 'bg-[var(--lh-success-soft)] text-[var(--lh-success)]',
  builtin: 'bg-[var(--lh-info-soft)] text-[var(--lh-info)]',
  api: 'bg-[var(--lh-accent-soft)] text-[var(--lh-accent-ink)]',
  cloud: 'bg-[var(--lh-warning-soft)] text-[var(--lh-warning)]',
  danger: 'bg-[var(--lh-danger-soft)] text-[var(--lh-danger)]',
  neutral: 'bg-[var(--lh-group)] text-[var(--lh-text-secondary)]',
};

export function ExtStatusBadge({
  tone = 'neutral',
  children,
}: {
  tone?: ExtStatusTone;
  children: ReactNode;
}) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${EXT_STATUS_STYLES[tone]}`}
    >
      {children}
    </span>
  );
}

export function ExtSegmented({
  items,
  activeId,
  onChange,
  ariaLabel,
}: {
  items: ReadonlyArray<{ id: string; label: string }>;
  activeId: string;
  onChange: (id: string) => void;
  ariaLabel: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className="inline-flex flex-wrap items-center gap-1 rounded-[10px] border border-[var(--lh-border)] bg-[var(--lh-group)] p-1"
    >
      {items.map((item) => {
        const selected = activeId === item.id;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onChange(item.id)}
            className={`h-7 cursor-pointer rounded-[7px] px-3 text-xs font-medium whitespace-nowrap transition-[background-color,color,box-shadow,transform] duration-150 active:scale-[0.98] ${
              selected
                ? 'bg-[var(--lh-surface)] font-semibold text-[var(--lh-text-primary)] shadow-2xs'
                : 'text-[var(--lh-text-secondary)] hover:text-[var(--lh-text-primary)]'
            }`}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

export function ExtServiceOrderPreviewBar({
  providers,
  maxEnabled = 8,
}: {
  providers: ReadonlyArray<{
    id: string;
    name: string;
    enabled: boolean;
    requestMode?: 'auto' | 'manual';
  }>;
  maxEnabled?: number;
}) {
  const enabled = providers.filter((p) => p.enabled);
  const autoItems = enabled.filter((p) => p.requestMode !== 'manual');
  const manualItems = enabled.filter((p) => p.requestMode === 'manual');
  const overLimit = enabled.length > maxEnabled;
  const atLimit = enabled.length >= maxEnabled;

  return (
    <div
      data-testid="ext-service-order-preview"
      className="rounded-xl border border-[var(--lh-border)] bg-[var(--lh-surface-2)] px-3.5 py-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="shrink-0 font-semibold text-[var(--lh-text-secondary)]">
              浮窗自动展开
            </span>
            {autoItems.length === 0 ? (
              <span className="text-[var(--lh-text-muted)]">暂无自动展开服务</span>
            ) : (
              autoItems.map((item, idx) => {
                const rank = enabled.findIndex((p) => p.id === item.id) + 1;
                return (
                  <span key={item.id} className="inline-flex items-center gap-1">
                    {idx > 0 ? <span className="text-[var(--lh-text-muted)]">→</span> : null}
                    <span
                      className={
                        rank === 1
                          ? 'inline-flex items-center gap-1 rounded-md bg-[var(--lh-accent)] px-2 py-0.5 text-[11px] font-semibold text-[var(--lh-accent-fg)]'
                          : 'inline-flex items-center gap-1 rounded-md border border-[var(--lh-border)] bg-[var(--lh-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--lh-text-primary)]'
                      }
                    >
                      <span className="font-mono tabular-nums">#{rank}</span>
                      {rank === 1 ? <Star className="size-2.5 fill-current" /> : null}
                      <span className="max-w-[140px] truncate">{item.name}</span>
                    </span>
                  </span>
                );
              })
            )}
          </div>

          {manualItems.length > 0 ? (
            <div className="flex min-w-0 flex-wrap items-center gap-1.5 border-l border-[var(--lh-border)] pl-3 max-sm:border-l-0 max-sm:pl-0">
              <span className="shrink-0 font-semibold text-[var(--lh-text-secondary)]">
                浮窗按需追加
              </span>
              {manualItems.map((item) => (
                <span
                  key={item.id}
                  className="inline-flex items-center gap-1 rounded-md border border-dashed border-[var(--lh-border-strong)] bg-[var(--lh-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--lh-text-secondary)]"
                >
                  + {item.name}
                </span>
              ))}
            </div>
          ) : null}
        </div>

        <span
          data-testid="ext-service-enabled-limit"
          className={`shrink-0 text-[11px] font-medium tabular-nums ${
            overLimit
              ? 'text-[var(--lh-danger)]'
              : atLimit
                ? 'text-[var(--lh-warning)]'
                : 'text-[var(--lh-text-muted)]'
          }`}
        >
          {overLimit
            ? `已启用 ${enabled.length}/${maxEnabled}（已超上限，请停用多余服务）`
            : `已启用 ${enabled.length}/${maxEnabled}（最多同时启用 ${maxEnabled} 个）`}
        </span>
      </div>
    </div>
  );
}
