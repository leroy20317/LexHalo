import { Description, Switch } from '@heroui/react';

export interface CompactSwitchProps {
  isSelected: boolean;
  onChange: (isSelected: boolean) => void;
  children: string;
  description?: string;
  isDisabled?: boolean;
  'aria-label'?: string;
  className?: string;
  layout?: 'inline' | 'row';
}

/**
 * Product-density HeroUI 3 Switch. Replaces native checkbox-as-toggle.
 * Label text lives in Switch.Content; Description is a sibling, per HeroUI.
 */
export function CompactSwitch({
  isSelected,
  onChange,
  children,
  description,
  isDisabled = false,
  'aria-label': ariaLabel,
  className,
  layout = 'row',
}: CompactSwitchProps) {
  const isRow = layout === 'row';

  return (
    <Switch
      isSelected={isSelected}
      onChange={onChange}
      isDisabled={isDisabled}
      aria-label={ariaLabel ?? children}
      size="sm"
      className={[isRow ? 'w-full gap-0.5' : 'w-auto shrink-0', className]
        .filter(Boolean)
        .join(' ')}
    >
      <Switch.Content
        className={
          isRow
            ? 'flex w-full cursor-pointer items-center justify-between gap-3'
            : 'inline-flex cursor-pointer items-center gap-1.5'
        }
      >
        {isRow ? (
          <span className="min-w-0 text-xs font-bold text-ink">{children}</span>
        ) : (
          <span className="whitespace-nowrap text-[11px] font-medium text-ink-secondary">
            {children}
          </span>
        )}
        <Switch.Control className="shrink-0 data-[selected=true]:bg-accent">
          <Switch.Thumb />
        </Switch.Control>
      </Switch.Content>
      {description ? (
        <Description className="block !ps-0 text-[11px] leading-4 text-ink-secondary">
          {description}
        </Description>
      ) : null}
    </Switch>
  );
}
