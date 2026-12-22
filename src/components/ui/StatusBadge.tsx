import type { ReactNode } from 'react';

export type StatusBadgeTone = 'local' | 'builtin' | 'api' | 'cloud' | 'info' | 'danger' | 'neutral';

const TONE_CLASSES: Record<StatusBadgeTone, string> = {
  local: 'bg-success-soft text-success',
  builtin: 'bg-info-soft text-info',
  api: 'bg-accent-soft text-accent-ink',
  cloud: 'bg-warning-soft text-warning',
  info: 'bg-info-soft text-info',
  danger: 'bg-danger-soft text-danger',
  neutral: 'bg-subtle text-ink-secondary',
};

export interface StatusBadgeProps {
  tone?: StatusBadgeTone;
  children: ReactNode;
  className?: string;
}

export function StatusBadge({ tone = 'neutral', children, className }: StatusBadgeProps) {
  return (
    <span
      className={[
        'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium whitespace-nowrap shrink-0',
        TONE_CLASSES[tone],
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {children}
    </span>
  );
}
