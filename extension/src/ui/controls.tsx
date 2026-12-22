import { type ReactNode, useEffect } from 'react';
import type { Key } from 'react';
import {
  AlertDialog,
  Button,
  Description,
  FieldError,
  Input,
  Label,
  ListBox,
  Select,
  Switch,
  TextArea,
  TextField,
} from '@heroui/react';
import type { Message, Reply, ThemeMode } from '../shared/messages';

export function sendRuntimeMessage<T>(message: Message): Promise<Reply<T>> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response: Reply<T> | undefined) => {
        if (chrome.runtime.lastError || !response) {
          resolve({ ok: false, code: 'offline', message: '扩展后台未响应' });
          return;
        }
        resolve(response);
      });
    } catch {
      resolve({ ok: false, code: 'offline', message: '扩展后台连接失败' });
    }
  });
}

export function useThemeEffect(theme: ThemeMode): void {
  useEffect(() => {
    const root = document.documentElement;
    const apply = () => {
      const prefersDark =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-color-scheme: dark)').matches;
      const isDark = theme === 'dark' || (theme === 'system' && prefersDark);
      root.classList.toggle('dark', isDark);
    };
    apply();
    if (theme !== 'system' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const listener = () => apply();
    mql.addEventListener('change', listener);
    return () => mql.removeEventListener('change', listener);
  }, [theme]);
}

export interface SelectOptionItem {
  id: string;
  label: string;
  isDisabled?: boolean;
}

export interface ExtSelectProps {
  label?: string;
  description?: string;
  error?: string;
  selectedKey: string;
  onSelectionChange: (key: string) => void;
  items: SelectOptionItem[];
  placeholder?: string;
  isDisabled?: boolean;
  density?: 'compact' | 'form';
  variant?: 'default' | 'soft';
  'aria-label'?: string;
}

const TRIGGER_CHROME =
  'box-border flex w-full min-w-0 items-center overflow-hidden rounded-[10px] border font-normal text-[var(--lh-text-primary)] shadow-none outline-none';

export function ExtSelect({
  label,
  description,
  error,
  selectedKey,
  onSelectionChange,
  items,
  placeholder,
  isDisabled = false,
  density = 'form',
  variant = 'default',
  'aria-label': ariaLabel,
}: ExtSelectProps) {
  const surfaceClass =
    variant === 'soft'
      ? 'border-transparent bg-[var(--lh-group)]'
      : 'border-[var(--lh-border-strong)] bg-[var(--lh-surface)]';
  const labelClass =
    density === 'compact'
      ? 'm-0 p-0 text-[13px] font-medium text-[var(--lh-text-secondary)]'
      : 'm-0 p-0 text-sm font-medium text-[var(--lh-text-primary)]';

  return (
    <Select
      selectedKey={selectedKey}
      onSelectionChange={(key: Key | null) => {
        if (key == null) return;
        onSelectionChange(String(key));
      }}
      aria-label={ariaLabel ?? label}
      placeholder={placeholder ?? '请选择'}
      isDisabled={isDisabled}
      isInvalid={Boolean(error)}
      className={`flex w-full min-w-0 flex-col ${density === 'form' ? 'gap-1.5' : 'gap-1'}`}
    >
      {label ? <Label className={labelClass}>{label}</Label> : null}
      <Select.Trigger
        data-compact-select-trigger=""
        data-density={density}
        className={`${TRIGGER_CHROME} ${surfaceClass}`}
      >
        <Select.Value
          data-compact-select-value=""
          className="min-w-0 flex-1 truncate text-left leading-5"
        >
          {({ selectedText, isPlaceholder }: { selectedText: string; isPlaceholder: boolean }) => (
            <span data-compact-select-value-text="" className="block min-w-0 truncate leading-5">
              {isPlaceholder ? (placeholder ?? '请选择') : selectedText}
            </span>
          )}
        </Select.Value>
        <Select.Indicator
          data-compact-select-indicator=""
          className={
            density === 'compact' ? 'size-3.5 shrink-0 opacity-70' : 'size-4 shrink-0 opacity-70'
          }
        />
      </Select.Trigger>
      {description ? (
        <Description className="m-0 p-0 text-xs leading-5 text-[var(--lh-text-muted)]">
          {description}
        </Description>
      ) : null}
      {error ? (
        <FieldError className="m-0 p-0 text-xs leading-5 text-red-600 dark:text-red-400">
          {error}
        </FieldError>
      ) : null}
      <Select.Popover
        placement="bottom start"
        offset={4}
        shouldFlip={false}
        className="z-[400] max-h-60 w-(--trigger-width) min-w-(--trigger-width) max-w-(--trigger-width) overflow-x-hidden overflow-y-auto rounded-[10px] border border-[var(--lh-border-strong)] bg-[var(--lh-surface)] p-1 shadow-lg"
      >
        <ListBox items={items} className="outline-none">
          {(item) => (
            <ListBox.Item
              id={item.id}
              textValue={item.label}
              isDisabled={item.isDisabled}
              className={`cursor-pointer rounded-[10px] px-2.5 py-1.5 text-[var(--lh-text-primary)] outline-none data-[disabled=true]:cursor-not-allowed data-[disabled=true]:opacity-40 data-[focused=true]:bg-[var(--lh-accent-soft)] data-[hovered=true]:bg-[var(--lh-group)] data-[selected=true]:bg-[var(--lh-accent-soft)] data-[selected=true]:font-semibold data-[selected=true]:text-[var(--lh-accent)] ${
                density === 'compact' ? 'text-[13px]' : 'text-sm'
              }`}
            >
              {item.label}
            </ListBox.Item>
          )}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}

export interface ExtTextFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  description?: string;
  error?: string;
  type?: 'text' | 'password' | 'url' | 'number';
  isDisabled?: boolean;
  multiline?: boolean;
  rows?: number;
  density?: 'compact' | 'form';
  ariaLabel?: string;
  min?: number;
  max?: number;
  step?: number;
  onBlur?: () => void;
  endAdornment?: ReactNode;
}

export function ExtTextField({
  label,
  value,
  onChange,
  placeholder,
  description,
  error,
  type = 'text',
  isDisabled = false,
  multiline = false,
  rows = 3,
  density = 'form',
  ariaLabel,
  min,
  max,
  step,
  onBlur,
  endAdornment,
}: ExtTextFieldProps) {
  const inputHeightClass =
    density === 'compact' ? 'h-8 px-2.5 text-[13px]' : 'h-[38px] px-3 text-sm';
  const labelClass =
    density === 'compact'
      ? 'm-0 p-0 text-xs font-medium text-[var(--lh-text-secondary)]'
      : 'm-0 p-0 text-sm font-medium text-[var(--lh-text-primary)]';

  return (
    <TextField
      aria-label={ariaLabel ?? label}
      value={value}
      onChange={onChange}
      onBlur={onBlur}
      isDisabled={isDisabled}
      isInvalid={Boolean(error)}
      className="flex min-w-0 flex-col gap-1.5"
    >
      {label ? <Label className={labelClass}>{label}</Label> : null}
      {multiline ? (
        <TextArea
          rows={rows}
          placeholder={placeholder}
          className="w-full rounded-[10px] border border-[var(--lh-border-strong)] bg-[var(--lh-surface)] px-3 py-2.5 text-sm leading-relaxed text-[var(--lh-text-primary)] shadow-none outline-none hover:border-[var(--lh-accent)]"
        />
      ) : endAdornment ? (
        <div className="relative flex w-full items-center">
          <Input
            type={type}
            placeholder={placeholder}
            min={min}
            max={max}
            step={step}
            className={`w-full rounded-[10px] border border-[var(--lh-border-strong)] bg-[var(--lh-surface)] text-[var(--lh-text-primary)] shadow-none outline-none hover:border-[var(--lh-accent)] ${inputHeightClass} pr-10`}
          />
          <div className="absolute right-1.5 flex items-center">{endAdornment}</div>
        </div>
      ) : (
        <Input
          type={type}
          placeholder={placeholder}
          min={min}
          max={max}
          step={step}
          className={`w-full rounded-[10px] border border-[var(--lh-border-strong)] bg-[var(--lh-surface)] text-[var(--lh-text-primary)] shadow-none outline-none hover:border-[var(--lh-accent)] ${inputHeightClass}`}
        />
      )}
      {description ? (
        <Description className="m-0 p-0 text-xs leading-5 text-[var(--lh-text-muted)]">
          {description}
        </Description>
      ) : null}
      {error ? (
        <FieldError className="m-0 p-0 text-xs leading-5 text-red-600 dark:text-red-400">
          {error}
        </FieldError>
      ) : null}
    </TextField>
  );
}

export interface ExtSwitchProps {
  isSelected: boolean;
  onChange: (selected: boolean) => void;
  label: string;
  description?: string;
  isDisabled?: boolean;
  density?: 'compact' | 'form';
}

const FIELD_LABEL = 'text-sm font-medium leading-5 text-[var(--lh-text-primary)] ';

export function ExtControlSlot({
  label,
  description,
  children,
}: {
  label: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className={FIELD_LABEL}>{label}</span>
      <div className="flex h-10 items-center">{children}</div>
      {description ? (
        <p className="m-0 text-xs leading-5 text-[var(--lh-text-muted)]">{description}</p>
      ) : null}
    </div>
  );
}

export function ExtAlignedAction({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="text-sm font-medium leading-5 select-none" aria-hidden>
        &nbsp;
      </span>
      <div className="flex h-10 items-center">{children}</div>
    </div>
  );
}

export function ExtSwitch({
  isSelected,
  onChange,
  label,
  description,
  isDisabled = false,
  density = 'form',
}: ExtSwitchProps) {
  return (
    <Switch
      isSelected={isSelected}
      onChange={onChange}
      isDisabled={isDisabled}
      aria-label={label}
      size="sm"
      className="min-w-0 flex flex-col gap-1"
    >
      <Switch.Content className="flex w-full cursor-pointer items-center justify-between gap-3">
        <span
          className={
            density === 'compact'
              ? 'text-[13px] font-medium text-[var(--lh-text-primary)] '
              : 'text-sm font-medium text-[var(--lh-text-primary)] '
          }
        >
          {label}
        </span>
        <Switch.Control className="shrink-0 data-[selected=true]:bg-accent">
          <Switch.Thumb />
        </Switch.Control>
      </Switch.Content>
      {description ? (
        <Description className="m-0 p-0 text-xs leading-5 text-[var(--lh-text-muted)]">
          {description}
        </Description>
      ) : null}
    </Switch>
  );
}

export interface ExtConfirmDialogProps {
  isOpen: boolean;
  title: string;
  description: ReactNode;
  cancelLabel?: string;
  confirmLabel: string;
  confirmVariant?: 'danger' | 'primary';
  onCancel: () => void;
  onConfirm: () => void;
}

export function ExtConfirmDialog({
  isOpen,
  title,
  description,
  cancelLabel = '取消',
  confirmLabel,
  confirmVariant = 'danger',
  onCancel,
  onConfirm,
}: ExtConfirmDialogProps) {
  if (!isOpen) return null;
  return (
    <AlertDialog
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialog.Backdrop
        isDismissable
        variant="blur"
        className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-4"
      >
        <AlertDialog.Container placement="center" size="sm">
          <AlertDialog.Dialog
            aria-label={title}
            className="w-full max-w-[420px] rounded-[12px] border border-[var(--lh-border)] bg-[var(--lh-surface)] p-5 shadow-2xl outline-none"
          >
            <AlertDialog.Header className="p-0">
              <AlertDialog.Heading className="m-0 text-base font-bold text-[var(--lh-text-primary)]">
                {title}
              </AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body className="mt-2 p-0 text-sm leading-relaxed text-[var(--lh-text-secondary)]">
              {description}
            </AlertDialog.Body>
            <AlertDialog.Footer className="mt-5 flex justify-end gap-2.5 p-0">
              <Button
                variant="ghost"
                size="sm"
                onPress={onCancel}
                className="h-10 rounded-[10px] border border-[var(--lh-border)] bg-[var(--lh-surface)] px-4 text-sm font-medium text-[var(--lh-text-primary)] hover:bg-[var(--lh-group)]"
              >
                {cancelLabel}
              </Button>
              <Button
                variant={confirmVariant === 'danger' ? 'danger' : 'primary'}
                size="sm"
                onPress={onConfirm}
                className={
                  confirmVariant === 'danger'
                    ? 'h-10 rounded-[10px] bg-red-600 px-4 text-sm font-semibold text-white hover:bg-red-700'
                    : 'h-10 rounded-[10px] bg-accent px-4 text-sm font-semibold text-accent-fg hover:bg-accent-hover'
                }
              >
                {confirmLabel}
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
    </AlertDialog>
  );
}
