export interface SegmentedItem {
  id: string;
  label: string;
  disabled?: boolean;
}

export interface SegmentedControlProps {
  items: readonly SegmentedItem[];
  activeId: string;
  onChange: (id: string) => void;
  ariaLabel: string;
  size?: 'compact' | 'md';
  fullWidth?: boolean;
  className?: string;
}

export function SegmentedControl({
  items,
  activeId,
  onChange,
  ariaLabel,
  size = 'compact',
  fullWidth = false,
  className,
}: SegmentedControlProps) {
  const trackCls =
    size === 'compact' ? 'min-h-[30px] rounded-[9px] p-[3px]' : 'min-h-[34px] rounded-[10px] p-1';
  const itemCls =
    size === 'compact' ? 'h-6 px-2.5 text-xs rounded-[6px]' : 'h-7 px-3 text-xs rounded-[7px]';

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={[
        'inline-flex flex-wrap items-center gap-0.5 border border-hairline bg-subtle',
        fullWidth ? 'w-full' : '',
        trackCls,
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {items.map((item) => {
        const selected = activeId === item.id;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={selected}
            disabled={item.disabled}
            onClick={() => onChange(item.id)}
            className={[
              'inline-flex cursor-pointer items-center justify-center font-medium whitespace-nowrap transition-[background-color,color,box-shadow,transform] duration-150 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40',
              fullWidth ? 'flex-1' : '',
              itemCls,
              selected
                ? 'bg-surface text-ink shadow-2xs font-semibold'
                : 'text-ink-secondary hover:text-ink',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}
