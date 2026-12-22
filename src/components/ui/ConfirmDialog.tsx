import { type ReactNode, useEffect, useRef } from 'react';
import { AlertDialog, Button } from '@heroui/react';
import {
  WINDOW_OVERLAY_BACKDROP_CLASS,
  WINDOW_OVERLAY_CONTAINER_CLASS,
  isOverlayPortalReady,
} from './windowOverlay';

export interface ConfirmDialogProps {
  isOpen: boolean;
  title: string;
  description: ReactNode;
  extra?: ReactNode;
  cancelLabel: string;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
  isBusy?: boolean;
  confirmVariant?: 'danger' | 'primary';
  'aria-label'?: string;
  portalContainer?: HTMLElement | null;
}

/**
 * HeroUI 3 AlertDialog used for product confirmation layers.
 * Esc and backdrop click map to cancel (not confirm). Initial focus is cancel.
 * Overlay portals into the supplied window container and remains within its bounds.
 */
export function ConfirmDialog({
  isOpen,
  title,
  description,
  extra,
  cancelLabel,
  confirmLabel,
  onCancel,
  onConfirm,
  confirmVariant = 'danger',
  isBusy = false,
  'aria-label': ariaLabel,
  portalContainer,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const portalReady = isOverlayPortalReady(portalContainer);
  const shouldOpen = isOpen && portalReady;

  useEffect(() => {
    if (!shouldOpen) return;
    const timer = window.setTimeout(() => cancelRef.current?.focus(), 40);
    return () => window.clearTimeout(timer);
  }, [shouldOpen]);

  useEffect(() => {
    if (!shouldOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (!isBusy) onCancel();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [shouldOpen, onCancel, isBusy]);

  if (!portalReady) return null;

  return (
    <AlertDialog
      isOpen={shouldOpen}
      onOpenChange={(open) => {
        if (!open && !isBusy) onCancel();
      }}
    >
      <AlertDialog.Backdrop
        isDismissable={false}
        isKeyboardDismissDisabled
        variant="blur"
        UNSTABLE_portalContainer={portalContainer ?? undefined}
        className={WINDOW_OVERLAY_BACKDROP_CLASS}
      >
        <AlertDialog.Container
          placement="center"
          size="sm"
          className={WINDOW_OVERLAY_CONTAINER_CLASS}
        >
          <AlertDialog.Dialog
            aria-label={ariaLabel ?? title}
            className="w-full max-w-[400px] rounded-2xl border border-hairline-strong bg-surface p-5 shadow-2xl outline-none"
          >
            <AlertDialog.Header className="p-0">
              <AlertDialog.Heading className="text-sm font-bold text-ink">
                {title}
              </AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body className="mt-1.5 p-0 text-xs text-ink-secondary">
              {description}
              {extra}
            </AlertDialog.Body>
            <AlertDialog.Footer className="mt-4 flex justify-end gap-2 p-0">
              <Button
                ref={cancelRef}
                variant="ghost"
                size="sm"
                isDisabled={isBusy}
                onPress={onCancel}
                className="rounded-lg border border-hairline-strong bg-surface px-3 py-1 text-xs font-semibold text-ink hover:bg-subtle"
              >
                {cancelLabel}
              </Button>
              <Button
                variant={confirmVariant === 'danger' ? 'danger' : 'primary'}
                size="sm"
                isDisabled={isBusy}
                onPress={onConfirm}
                className={
                  confirmVariant === 'danger'
                    ? 'rounded-lg bg-danger px-3 py-1 text-xs font-semibold text-white hover:opacity-90'
                    : 'rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover'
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
