import { forwardRef, type MouseEventHandler, type ReactNode } from 'react';
import { Tooltip } from '@heroui/react';

export interface IconActionButtonProps {
  label: string;
  icon: ReactNode;
  onClick: MouseEventHandler<HTMLButtonElement>;
  pressed?: boolean;
  expanded?: boolean;
  ariaHaspopup?: 'menu' | 'dialog' | 'listbox';
  disabled?: boolean;
  testId?: string;
  className?: string;
}

export const IconActionButton = forwardRef<HTMLButtonElement, IconActionButtonProps>(
  function IconActionButton(
    {
      label,
      icon,
      onClick,
      pressed,
      expanded,
      ariaHaspopup,
      disabled = false,
      testId,
      className = '',
    },
    ref,
  ) {
    return (
      <Tooltip delay={400}>
        <Tooltip.Trigger role="presentation" tabIndex={-1} className="inline-flex shrink-0">
          <button
            ref={ref}
            type="button"
            disabled={disabled}
            data-testid={testId}
            aria-label={label}
            aria-pressed={pressed}
            aria-expanded={expanded}
            aria-haspopup={ariaHaspopup}
            onClick={onClick}
            className={`inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-[background-color,color,transform] duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent ${
              disabled
                ? 'cursor-not-allowed text-ink-muted opacity-40'
                : `cursor-pointer hover:bg-subtle hover:text-ink active:scale-95 ${
                    pressed || expanded ? 'bg-accent-soft text-accent-ink' : 'text-ink-secondary'
                  }`
            } ${className}`}
          >
            {icon}
          </button>
        </Tooltip.Trigger>
        <Tooltip.Content>{label}</Tooltip.Content>
      </Tooltip>
    );
  },
);
