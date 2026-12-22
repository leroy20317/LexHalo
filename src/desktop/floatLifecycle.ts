import { getCurrentWindow } from '@tauri-apps/api/window';
import { hideProductWindow, isDesktopProduct, productSurface } from './productShell';

const HIDE_DELAY_MS = 180;

export interface FloatLifecycleOptions {
  autoHideOnBlur: () => boolean;
  alwaysOnTop: () => boolean;
  isSuppressed: () => boolean;
}

export function attachFloatLifecycle(options: FloatLifecycleOptions): () => void {
  if (!isDesktopProduct() || productSurface() !== 'main') {
    return () => undefined;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unlistenFocus: (() => void) | undefined;
  let unlistenMove: (() => void) | undefined;
  let unlistenOutsideClick: (() => void) | undefined;
  let seenFocus = false;
  let cancelled = false;
  const generation = Symbol('float-lifecycle');
  let owner = generation;

  const clearHide = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const scheduleHide = () => {
    clearHide();
    if (cancelled || owner !== generation) return;
    if (!options.autoHideOnBlur() || options.alwaysOnTop() || options.isSuppressed()) return;
    timer = setTimeout(() => {
      timer = null;
      if (cancelled || owner !== generation) return;
      if (options.autoHideOnBlur() && !options.alwaysOnTop() && !options.isSuppressed()) {
        void hideProductWindow();
      }
    }, HIDE_DELAY_MS);
  };

  void (async () => {
    try {
      const current = await getCurrentWindow();
      if (cancelled || owner !== generation) return;
      if (typeof current.onFocusChanged === 'function') {
        const handle = await current.onFocusChanged(({ payload: focused }) => {
          if (cancelled || owner !== generation) return;
          if (focused) {
            seenFocus = true;
            clearHide();
            return;
          }
          if (!seenFocus) return;
          scheduleHide();
        });
        if (cancelled || owner !== generation) {
          handle();
          return;
        }
        unlistenFocus = handle;
      }
      if (cancelled || owner !== generation) return;
      if (typeof current.onMoved === 'function') {
        const handle = await current.onMoved(() => {
          if (cancelled || owner !== generation) return;
          clearHide();
        });
        if (cancelled || owner !== generation) {
          handle();
          return;
        }
        unlistenMove = handle;
      }
      if (cancelled || owner !== generation) return;
      if (typeof current.listen === 'function') {
        const handle = await current.listen('float-outside-click', () => {
          if (cancelled || owner !== generation) return;
          if (!options.autoHideOnBlur() || options.alwaysOnTop() || options.isSuppressed()) return;
          clearHide();
          void hideProductWindow();
        });
        if (cancelled || owner !== generation) {
          handle();
          return;
        }
        unlistenOutsideClick = handle;
      }
    } catch {
      /* tests or incomplete window API must not reject */
    }
  })();

  return () => {
    cancelled = true;
    owner = Symbol('float-lifecycle-dead');
    clearHide();
    unlistenFocus?.();
    unlistenMove?.();
    unlistenOutsideClick?.();
    unlistenFocus = undefined;
    unlistenMove = undefined;
    unlistenOutsideClick = undefined;
  };
}
