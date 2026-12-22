export interface RankBadgeProps {
  rank: number;
  isPreferred?: boolean;
  className?: string;
}

export function RankBadge({ rank, isPreferred = rank === 1, className }: RankBadgeProps) {
  return (
    <span
      className={[
        'inline-flex h-5 min-w-6 items-center justify-center rounded-md px-1.5 font-mono text-[11px] font-semibold tabular-nums shrink-0',
        isPreferred ? 'bg-accent text-accent-fg' : 'bg-subtle text-ink-secondary',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      #{rank}
    </span>
  );
}
