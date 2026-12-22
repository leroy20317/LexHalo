import test from 'node:test';
import assert from 'node:assert/strict';
import { computeActionBarPosition, sourceBounds } from '../../src/capture/geometry.mjs';

test('Retina source pixels come from frame dimensions, not browser DPR', () => {
  assert.deepEqual(
    sourceBounds(
      { x: 50, y: 25, width: 150, height: 75 },
      { width: 800, height: 500 },
      { width: 1600, height: 1000 },
    ),
    { x: 100, y: 50, width: 300, height: 150 },
  );
});
test('fractional scale and edge clipping retain all selected pixels', () => {
  assert.deepEqual(
    sourceBounds(
      { x: 799.2, y: -0.5, width: 5, height: 10 },
      { width: 800, height: 500 },
      { width: 1200, height: 750 },
    ),
    { x: 1198, y: 0, width: 2, height: 15 },
  );
});
test('fullscreen overlay maps CSS bounds through the actual image size', () => {
  assert.deepEqual(
    sourceBounds(
      { x: 100, y: 50, width: 200, height: 100 },
      { width: 1920, height: 1080 },
      { width: 3840, height: 2160 },
    ),
    { x: 200, y: 100, width: 400, height: 200 },
  );
});
test('reject empty, outside and invalid bounds', () => {
  const view = { width: 800, height: 500 };
  const source = { width: 1600, height: 1000 };
  for (const rect of [
    { x: 0, y: 0, width: 0, height: 10 },
    { x: 900, y: 0, width: 10, height: 10 },
    { x: NaN, y: 0, width: 10, height: 10 },
  ]) {
    assert.throws(() => sourceBounds(rect, view, source));
  }
});

test('action bar stays clamped inside viewport on left edge, bottom edge, and fullscreen', () => {
  const view = { width: 1440, height: 900 };
  const bar = { width: 540, height: 40 };

  const leftEdge = computeActionBarPosition({ x: 20, y: 100, width: 180, height: 80 }, view, bar);
  assert.equal(leftEdge.left, 8);
  assert.equal(leftEdge.top, 190);

  const bottomEdge = computeActionBarPosition(
    { x: 400, y: 780, width: 400, height: 110 },
    view,
    bar,
  );
  assert.equal(bottomEdge.left, 260);
  assert.equal(bottomEdge.top, 730);

  const fullscreen = computeActionBarPosition({ x: 0, y: 0, width: 1440, height: 900 }, view, bar);
  assert.equal(fullscreen.left, 892);
  assert.equal(fullscreen.top, 850);
  assert.ok(fullscreen.left + bar.width <= view.width - 8);
  assert.ok(fullscreen.top + bar.height <= view.height - 8);
});
