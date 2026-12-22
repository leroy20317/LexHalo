import { useLayoutEffect } from 'react';
import {
  fitFloatWindow,
  isDesktopProduct,
  PRODUCT_FLOAT_SIZE,
  productSurface,
} from './productShell';

const FLOAT_ROOT = '[data-testid="floating-translate-window"]';

let placeOnNextFit = false;
let lastApplied = 0;

export function requestFloatAtCursor() {
  placeOnNextFit = true;
  window.setTimeout(() => {
    const root = floatRoot();
    if (!root || !placeOnNextFit) return;
    void applyMeasuredFloat(root);
  }, 0);
}

export function measureFloatContentHeight(root: HTMLElement): number {
  const body = root.querySelector<HTMLElement>('[data-float-body]');
  const results = root.querySelector<HTMLElement>('[data-testid="floating-results-scroll"]');
  const restore = [
    override(root, {
      height: 'max-content',
      maxHeight: `${PRODUCT_FLOAT_SIZE.height}px`,
      flex: '0 0 auto',
      overflow: 'hidden',
    }),
    override(body, { flex: '0 0 auto', overflow: 'visible' }),
    override(results, { flex: '0 0 auto', overflow: 'visible', maxHeight: 'none' }),
  ];
  const height = Math.ceil(root.getBoundingClientRect().height);
  restore.forEach((undo) => undo());
  return Math.min(PRODUCT_FLOAT_SIZE.height, Math.max(0, height));
}

export function useContentSizedFloat(active: boolean, sourceText: string) {
  useLayoutEffect(() => {
    if (!active || !isDesktopProduct() || productSurface() !== 'main') return;
    const root = floatRoot();
    if (!root) return;
    let frame = 0;
    let alive = true;
    const run = () => {
      if (!alive) return;
      void applyMeasuredFloat(root);
    };
    run();
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(run);
    });
    observer.observe(root, { subtree: true, childList: true, characterData: true });
    const onResize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(run);
    };
    window.addEventListener('resize', onResize);
    return () => {
      alive = false;
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }, [active, sourceText]);
}

function floatRoot(): HTMLElement | null {
  const root = document.querySelector(FLOAT_ROOT);
  return root instanceof HTMLElement ? root : null;
}

async function applyMeasuredFloat(root: HTMLElement) {
  const place = placeOnNextFit;
  const height = measureFloatContentHeight(root);
  if (height < 40) {
    if (!place) return;
    placeOnNextFit = false;
    await fitFloatWindow({
      height: PRODUCT_FLOAT_SIZE.height,
      place: true,
    });
    return;
  }
  placeOnNextFit = false;
  if (!place && Math.abs(height - lastApplied) < 2) return;
  lastApplied = height;
  await fitFloatWindow({ height, place });
}

function override(element: HTMLElement | null, props: Record<string, string>) {
  if (!element) return () => undefined;
  const previous = new Map<string, string>();
  for (const [key, value] of Object.entries(props)) {
    previous.set(key, element.style.getPropertyValue(key));
    element.style.setProperty(key, value);
  }
  return () => {
    for (const [key, value] of previous) {
      if (value) element.style.setProperty(key, value);
      else element.style.removeProperty(key);
    }
  };
}
