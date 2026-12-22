/** Convert component CSS bounds to actual source pixels, never using browser DPR. */
export function sourceBounds(bounds, view, source) {
  const values = [
    bounds.x,
    bounds.y,
    bounds.width,
    bounds.height,
    view.width,
    view.height,
    source.width,
    source.height,
  ];
  if (
    values.some((n) => !Number.isFinite(n)) ||
    view.width <= 0 ||
    view.height <= 0 ||
    source.width <= 0 ||
    source.height <= 0 ||
    bounds.width <= 0 ||
    bounds.height <= 0
  ) {
    throw new Error('请选择有效的截图范围');
  }
  const sx = source.width / view.width;
  const sy = source.height / view.height;
  const left = Math.max(0, Math.min(source.width, Math.floor(bounds.x * sx)));
  const top = Math.max(0, Math.min(source.height, Math.floor(bounds.y * sy)));
  const right = Math.max(left, Math.min(source.width, Math.ceil((bounds.x + bounds.width) * sx)));
  const bottom = Math.max(top, Math.min(source.height, Math.ceil((bounds.y + bounds.height) * sy)));
  if (right === left || bottom === top) throw new Error('所选范围位于图片之外');
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Place the capture action bar near the selection while clamping strictly inside the viewport. */
export function computeActionBarPosition(bounds, view, barSize, margin = 8, gap = 10) {
  const maxWidth = Math.max(240, view.width - margin * 2);
  const barWidth = Math.min(Math.max(1, barSize.width), maxWidth);
  const barHeight = Math.max(1, barSize.height);

  const preferredLeft = bounds.x + bounds.width - barWidth;
  const maxLeft = Math.max(margin, view.width - barWidth - margin);
  const left = Math.round(Math.max(margin, Math.min(preferredLeft, maxLeft)));

  const belowTop = bounds.y + bounds.height + gap;
  const aboveTop = bounds.y - gap - barHeight;
  const maxTop = Math.max(margin, view.height - barHeight - margin);

  let top;
  if (belowTop + barHeight <= view.height - margin) {
    top = belowTop;
  } else if (aboveTop >= margin) {
    top = aboveTop;
  } else {
    top = Math.max(margin, Math.min(bounds.y + bounds.height - barHeight - gap, maxTop));
  }
  return { left, top: Math.round(top), maxWidth };
}
