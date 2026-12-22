import type { Key } from 'react';
import { Description, FieldError, Label, ListBox, Select } from '@heroui/react';

export interface CompactSelectItem {
  id: string;
  label: string;
  isDisabled?: boolean;
}

export type CompactSelectDensity = 'compact' | 'form';

export interface CompactSelectProps {
  selectedKey: string;
  onSelectionChange: (key: string) => void;
  items: CompactSelectItem[];
  'aria-label'?: string;
  label?: string;
  description?: string;
  error?: string;
  placeholder?: string;
  isDisabled?: boolean;
  isRequired?: boolean;
  density?: CompactSelectDensity;
  className?: string;
  triggerClassName?: string;
  popoverClassName?: string;
}

const DENSITY_VALUE: Record<CompactSelectDensity, string> = {
  compact: 'leading-5',
  form: 'leading-5',
};

const DENSITY_INDICATOR: Record<CompactSelectDensity, string> = {
  compact: 'size-3.5',
  form: 'size-4',
};

const TRIGGER_CHROME =
  'box-border flex w-full min-w-0 items-center overflow-hidden rounded-lg border border-hairline-strong bg-surface font-medium text-ink shadow-none outline-none';

/**
 * Product-density HeroUI 3 Select.
 * Value text uses the density line-height; list options keep leading-5.
 * Indicator occupies a reserved column; long values truncate before the arrow.
 * compact = 32px toolbars/float; form = 40px settings/editor. Geometry lives in index.css.
 */
export function CompactSelect({
  selectedKey,
  onSelectionChange,
  items,
  'aria-label': ariaLabel,
  label,
  description,
  error,
  placeholder,
  isDisabled = false,
  isRequired = false,
  density = 'form',
  className,
  triggerClassName,
  popoverClassName,
}: CompactSelectProps) {
  const isInvalid = Boolean(error);

  return (
    <Select
      selectedKey={selectedKey}
      onSelectionChange={(key: Key | null) => {
        if (key == null) return;
        onSelectionChange(String(key));
      }}
      aria-label={ariaLabel}
      placeholder={placeholder}
      isDisabled={isDisabled}
      isRequired={isRequired}
      isInvalid={isInvalid}
      className={['min-w-0', density === 'form' ? 'gap-1.5' : 'gap-1', className]
        .filter(Boolean)
        .join(' ')}
    >
      {label ? <Label className="p-0 text-xs font-medium leading-5 text-ink">{label}</Label> : null}
      <Select.Trigger
        data-selected-key={selectedKey}
        data-compact-select-trigger=""
        data-density={density}
        className={[TRIGGER_CHROME, triggerClassName].filter(Boolean).join(' ')}
      >
        <Select.Value
          data-compact-select-value=""
          className={`min-w-0 flex-1 truncate whitespace-nowrap text-left ${DENSITY_VALUE[density]}`}
        >
          {({ selectedText, isPlaceholder }: { selectedText: string; isPlaceholder: boolean }) => (
            <span
              data-compact-select-value-text=""
              className={`block min-w-0 truncate whitespace-nowrap ${DENSITY_VALUE[density]}`}
            >
              {isPlaceholder ? (placeholder ?? '') : selectedText}
            </span>
          )}
        </Select.Value>
        <Select.Indicator
          data-compact-select-indicator=""
          className={`shrink-0 opacity-70 ${DENSITY_INDICATOR[density]}`}
        />
      </Select.Trigger>
      {description ? (
        <Description className="p-0 text-[11px] leading-4 text-ink-secondary">
          {description}
        </Description>
      ) : null}
      {error ? <FieldError className="text-[11px] text-danger">{error}</FieldError> : null}
      <Select.Popover
        placement="bottom start"
        className={[
          'z-[400] max-h-60 min-w-[var(--trigger-width)] overflow-y-auto overflow-x-hidden rounded-lg border border-hairline-strong bg-surface p-1 shadow-lg',
          popoverClassName,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <ListBox items={items} className="outline-none">
          {(item) => (
            <ListBox.Item
              id={item.id}
              textValue={item.label}
              isDisabled={item.isDisabled}
              className="cursor-pointer rounded-md px-2 py-1.5 text-xs text-ink outline-none data-[disabled=true]:cursor-not-allowed data-[disabled=true]:opacity-40 data-[focused=true]:bg-accent-soft data-[hovered=true]:bg-subtle data-[selected=true]:bg-accent-soft data-[selected=true]:font-semibold data-[selected=true]:text-accent-ink"
            >
              <span
                data-compact-select-option=""
                className="block max-w-[360px] whitespace-normal break-words leading-5"
              >
                {item.label}
              </span>
            </ListBox.Item>
          )}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}
