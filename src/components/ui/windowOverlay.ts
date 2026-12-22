/**
 * HeroUI AlertDialog Backdrop/Container default to
 * `position:fixed` + `height: var(--visual-viewport-height)`.
 * Product confirm layers must fill the 420×640 / 760×520 window instead.
 */
export const WINDOW_OVERLAY_BACKDROP_CLASS =
  '!absolute inset-0 z-50 flex !h-full !max-h-full !min-h-0 w-full items-center justify-center bg-black/60 p-4 backdrop-blur-xs';

export const WINDOW_OVERLAY_CONTAINER_CLASS =
  '!flex !h-full !max-h-full !min-h-0 w-full min-w-0 max-w-none items-center justify-center p-4 sm:!w-full sm:!p-4';

export const WINDOW_OVERLAY_HOST_CLASS =
  'pointer-events-none absolute inset-0 z-50 isolate overflow-hidden [&>*]:pointer-events-auto';

export function isOverlayPortalReady(portalContainer?: HTMLElement | null): boolean {
  return portalContainer === undefined || portalContainer instanceof HTMLElement;
}
