/** Shared empty-selection gate for the browser shell and native overlay. */

export function hasUserSelection(host) {
  const canvas = host?.querySelector?.('.screenshots-canvas');
  if (!canvas || typeof canvas.getBoundingClientRect !== 'function') return false;
  const box = canvas.getBoundingClientRect();
  return box.width >= 1 && box.height >= 1;
}

export function rejectEmptySelectionDoubleClick(event) {
  const host = event?.currentTarget;
  if (!hasUserSelection(host)) event?.stopPropagation?.();
}

export function acceptConfirmBounds(host, bounds) {
  if (!hasUserSelection(host)) return false;
  if (!bounds) return false;
  const width = Number(bounds.width);
  const height = Number(bounds.height);
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
}

/** The installed react-screenshots 0.5.22 empty-bounds double-click fallback. */
export function libraryEmptyBoundsFallback(view) {
  return { x: 0, y: 0, width: view.width, height: view.height };
}

/** Keep selection chrome outside the crop where space permits, in CSS pixels. */
export function watchSelectionChrome(host) {
  const view = host.ownerDocument.defaultView;
  const gap = 8;
  const set = (element, name, value) => {
    if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value);
  };
  const sync = () => {
    const root = host.querySelector('.screenshots');
    const canvas = host.querySelector('.screenshots-canvas');
    const label = host.querySelector('.screenshots-canvas-size');
    const tools = host.querySelector('.screenshots-operations');
    if (!root || !canvas || !label || !tools) return;
    const viewport = root.getBoundingClientRect();
    const crop = canvas.getBoundingClientRect();
    if (!(crop.width > 0 && crop.height > 0)) return;
    const box = {
      x: crop.left - viewport.left,
      y: crop.top - viewport.top,
      right: crop.right - viewport.left,
      bottom: crop.bottom - viewport.top,
    };
    const toolbar = tools.getBoundingClientRect();
    const size = label.getBoundingClientRect();
    const clamp = (value, length, limit) => Math.max(gap, Math.min(value, limit - length - gap));
    const tx = clamp(box.right - toolbar.width, toolbar.width, viewport.width);
    const ty =
      box.bottom + gap + toolbar.height <= viewport.height - gap
        ? box.bottom + gap
        : clamp(box.y - gap - toolbar.height, toolbar.height, viewport.height);
    set(tools, '--capture-tools-x', `${tx}px`);
    set(tools, '--capture-tools-y', `${ty}px`);
    const lx = clamp(box.x, size.width, viewport.width);
    const candidates = [
      { x: lx, y: box.y - gap - size.height },
      { x: lx, y: ty - gap - size.height },
      { x: box.right + gap, y: clamp(box.y, size.height, viewport.height) },
      { x: box.x - gap - size.width, y: clamp(box.y, size.height, viewport.height) },
      { x: lx, y: box.bottom + gap },
      { x: lx, y: ty + toolbar.height + gap },
    ];
    const overlaps = (a, b) =>
      a.x < b.right && a.x + size.width > b.x && a.y < b.bottom && a.y + size.height > b.y;
    const position = candidates.find(
      (point) =>
        point.x >= gap &&
        point.y >= gap &&
        point.x + size.width <= viewport.width - gap &&
        point.y + size.height <= viewport.height - gap &&
        !overlaps(point, box) &&
        !overlaps(point, { x: tx, y: ty, right: tx + toolbar.width, bottom: ty + toolbar.height }),
    ) ?? { x: lx, y: clamp(box.y + gap, size.height, viewport.height) };
    set(label, 'left', `${position.x - box.x}px`);
    set(label, 'top', `${position.y - box.y}px`);
    set(label, 'bottom', 'auto');
    set(label, 'transform', 'none');
  };
  const observer = new view.MutationObserver(sync);
  observer.observe(host, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['style'],
  });
  view.addEventListener('resize', sync);
  sync();
  return () => {
    observer.disconnect();
    view.removeEventListener('resize', sync);
  };
}
