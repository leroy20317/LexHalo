import { type MutableRefObject, useCallback, useEffect, useRef } from 'react';
import { AlertTriangle } from 'lucide-react';
import {
  DEFAULT_EDITOR_FOCUS_SELECTOR,
  isSurvivingFocusTarget,
  restoreSurvivingFocus,
} from '../session/leaveGuard';
import {
  AlertDialog,
  Button,
  WINDOW_OVERLAY_BACKDROP_CLASS,
  WINDOW_OVERLAY_CONTAINER_CLASS,
  isOverlayPortalReady,
} from './ui';

interface UnsavedLeaveModalProps {
  isOpen: boolean;
  onContinueEdit: () => void;
  onDiscard: () => void;
  onSaveAndContinue: () => void;
  isSaveDisabled?: boolean;
  portalContainer?: HTMLElement | null;
  restoreFocusRef?: MutableRefObject<HTMLElement | null>;
  fallbackFocusSelector?: string;
}

/**
 * D03-F18: 统一未保存离开拦截确认框 (单层对话框，无嵌套遮罩与白边)
 * 固定三选项：继续编辑 (默认焦点 / Esc)、放弃修改、保存并继续
 */
export function UnsavedLeaveModal({
  isOpen,
  onContinueEdit,
  onDiscard,
  onSaveAndContinue,
  isSaveDisabled = false,
  portalContainer,
  restoreFocusRef,
  fallbackFocusSelector = DEFAULT_EDITOR_FOCUS_SELECTOR,
}: UnsavedLeaveModalProps) {
  const continueBtnRef = useRef<HTMLButtonElement>(null);
  const previousActiveElement = useRef<HTMLElement | null>(null);
  const ignoreDismissRef = useRef(false);
  const pendingRestoreRef = useRef(false);
  const portalReady = isOverlayPortalReady(portalContainer);
  const shouldOpen = isOpen && portalReady;

  // 关闭期间记录存活编辑焦点；忽略即将卸载的确认层与 BODY
  useEffect(() => {
    if (shouldOpen) return;
    const onFocusIn = (event: FocusEvent) => {
      if (isSurvivingFocusTarget(event.target)) {
        previousActiveElement.current = event.target;
      }
    };
    document.addEventListener('focusin', onFocusIn, true);
    return () => document.removeEventListener('focusin', onFocusIn, true);
  }, [shouldOpen]);

  const scheduleRestore = useCallback(() => {
    const run = () =>
      restoreSurvivingFocus(
        restoreFocusRef?.current ?? previousActiveElement.current,
        fallbackFocusSelector,
      );
    run();
    window.setTimeout(run, 0);
    window.setTimeout(run, 50);
  }, [restoreFocusRef, fallbackFocusSelector]);

  const handleContinueEdit = useCallback(() => {
    pendingRestoreRef.current = true;
    onContinueEdit();
    scheduleRestore();
  }, [onContinueEdit, scheduleRestore]);

  useEffect(() => {
    if (shouldOpen || !pendingRestoreRef.current) return;
    pendingRestoreRef.current = false;
    scheduleRestore();
  }, [shouldOpen, scheduleRestore]);

  useEffect(() => {
    if (!shouldOpen) return;
    ignoreDismissRef.current = false;
    const timer = window.setTimeout(() => {
      continueBtnRef.current?.focus();
    }, 50);
    return () => window.clearTimeout(timer);
  }, [shouldOpen]);

  useEffect(() => {
    if (!shouldOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      handleContinueEdit();
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [shouldOpen, handleContinueEdit]);

  const handleDiscard = () => {
    ignoreDismissRef.current = true;
    onDiscard();
  };

  const handleSaveAndContinue = () => {
    ignoreDismissRef.current = true;
    onSaveAndContinue();
  };

  if (!shouldOpen) return null;

  return (
    <AlertDialog
      isOpen={shouldOpen}
      onOpenChange={(open) => {
        if (!open) {
          if (ignoreDismissRef.current) {
            ignoreDismissRef.current = false;
            return;
          }
          handleContinueEdit();
        }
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
            aria-labelledby="unsaved-leave-title"
            aria-describedby="unsaved-leave-desc"
            className="w-full max-w-[400px] rounded-2xl border border-hairline-strong bg-surface p-5 shadow-2xl outline-none"
          >
            <AlertDialog.Header className="p-0">
              <div className="flex items-start gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-warning-soft text-warning">
                  <AlertTriangle size={18} />
                </span>
                <div className="space-y-1">
                  <AlertDialog.Heading
                    id="unsaved-leave-title"
                    className="text-sm font-semibold text-ink"
                  >
                    未保存修改确认
                  </AlertDialog.Heading>
                  <p id="unsaved-leave-desc" className="text-xs leading-relaxed text-ink-secondary">
                    您当前在配置页面有尚未保存的修改，直接离开将导致草稿丢失。请选择后续操作：
                  </p>
                </div>
              </div>
            </AlertDialog.Header>

            <AlertDialog.Footer className="mt-5 flex flex-col-reverse gap-2 p-0 sm:flex-row sm:justify-end">
              <Button
                ref={continueBtnRef}
                size="sm"
                variant="ghost"
                onPress={handleContinueEdit}
                className="h-8 rounded-lg border border-hairline-strong bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:bg-subtle focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent data-[focus-visible]:ring-2 data-[focus-visible]:ring-accent"
              >
                继续编辑
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onPress={handleDiscard}
                className="h-8 rounded-lg border border-danger/30 bg-danger-soft px-3 py-1.5 text-xs font-semibold text-danger hover:opacity-90 focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger data-[focus-visible]:ring-2 data-[focus-visible]:ring-danger"
              >
                放弃修改
              </Button>
              <Button
                size="sm"
                variant="ghost"
                isDisabled={isSaveDisabled}
                onPress={handleSaveAndContinue}
                className={`h-8 rounded-lg px-3 py-1.5 text-xs font-semibold shadow-xs focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent data-[focus-visible]:ring-2 data-[focus-visible]:ring-accent ${
                  isSaveDisabled
                    ? 'cursor-not-allowed bg-subtle text-ink-muted'
                    : 'bg-accent text-accent-fg hover:bg-accent-hover'
                }`}
              >
                保存并继续
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
    </AlertDialog>
  );
}
