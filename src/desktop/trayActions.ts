import { listen } from '@tauri-apps/api/event';
import { isDesktopProduct, productSurface } from './productShell';

export type TrayActionType =
  | 'clipboard-translate'
  | 'silent-screenshot-ocr'
  | 'file-ocr'
  | 'clipboard-ocr'
  | 'show-ocr-window';

export const VALID_TRAY_ACTIONS: ReadonlySet<string> = new Set([
  'clipboard-translate',
  'silent-screenshot-ocr',
  'file-ocr',
  'clipboard-ocr',
  'show-ocr-window',
]);

export interface TrayActionPayload {
  action?: TrayActionType | string;
  type?: TrayActionType | string;
}

export interface ActionContext {
  ticket: number;
  isValid: () => boolean;
}

export interface TrayActionHandlers {
  onClipboardTranslate: (ctx: ActionContext) => Promise<void> | void;
  onSilentScreenshotOcr: (ctx: ActionContext) => Promise<void> | void;
  onFileOcr: (ctx: ActionContext) => Promise<void> | void;
  onClipboardOcr: (ctx: ActionContext) => Promise<void> | void;
  onShowOcrWindow: (ctx: ActionContext) => void;
  onError?: (error: unknown) => void;
}

export async function runTrayAction(
  action: TrayActionType,
  handlers: { current: TrayActionHandlers },
  coordinator: TrayActionCoordinator,
  isAlive: () => boolean = () => true,
): Promise<void> {
  if (!isAlive() || coordinator.isBusy(action)) return;
  coordinator.setBusy(action, true);
  const ticket = coordinator.nextSeq();
  const context: ActionContext = {
    ticket,
    isValid: () => isAlive() && coordinator.currentSeq() === ticket,
  };
  try {
    const callback = {
      'clipboard-translate': handlers.current.onClipboardTranslate,
      'silent-screenshot-ocr': handlers.current.onSilentScreenshotOcr,
      'file-ocr': handlers.current.onFileOcr,
      'clipboard-ocr': handlers.current.onClipboardOcr,
      'show-ocr-window': handlers.current.onShowOcrWindow,
    }[action];
    await callback(context);
  } catch (error) {
    if (context.isValid()) handlers.current.onError?.(error);
  } finally {
    coordinator.setBusy(action, false);
  }
}

export interface TrayActionCoordinator {
  nextSeq: () => number;
  currentSeq: () => number;
  invalidate: () => void;
  isBusy: (action: TrayActionType) => boolean;
  setBusy: (action: TrayActionType, busy: boolean) => void;
}

export function createTrayActionCoordinator(): TrayActionCoordinator {
  let seq = 0;
  const busyMap = new Map<TrayActionType, boolean>();

  return {
    nextSeq: () => {
      seq += 1;
      return seq;
    },
    currentSeq: () => seq,
    invalidate: () => {
      seq += 1;
    },
    isBusy: (action: TrayActionType) => Boolean(busyMap.get(action)),
    setBusy: (action: TrayActionType, busy: boolean) => {
      busyMap.set(action, busy);
    },
  };
}

/**
 * 监听托盘菜单事件。
 * 仅在 main 浮窗表面消费动作，settings 窗口不消费动作。
 * 使用稳定订阅与最新回调引用，父组件重渲染不会清理或重复触发进行中的任务。
 */
export function attachTrayActionListener(
  handlers: { current: TrayActionHandlers },
  coordinator: TrayActionCoordinator = createTrayActionCoordinator(),
): () => void {
  if (!isDesktopProduct() || productSurface() !== 'main') {
    return () => undefined;
  }

  let cancelled = false;
  let unlistenFn: (() => void) | undefined;

  void listen<TrayActionPayload>('tray-action', async (event) => {
    if (cancelled) return;
    const actionRaw = event.payload?.action ?? event.payload?.type;
    if (!actionRaw || !VALID_TRAY_ACTIONS.has(actionRaw)) {
      return;
    }
    const action = actionRaw as TrayActionType;

    await runTrayAction(action, handlers, coordinator, () => !cancelled);
  }).then(
    (unlisten) => {
      if (cancelled) {
        unlisten();
      } else {
        unlistenFn = unlisten;
      }
    },
    (error: unknown) => {
      if (!cancelled) handlers.current.onError?.(error);
    },
  );

  return () => {
    cancelled = true;
    coordinator.invalidate();
    if (unlistenFn) {
      unlistenFn();
      unlistenFn = undefined;
    }
  };
}
