import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acceptConfirmBounds,
  hasUserSelection,
  libraryEmptyBoundsFallback,
  rejectEmptySelectionDoubleClick,
} from '../../src/capture/selection.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

function hostWithCanvas(width, height = width) {
  return {
    querySelector(selector) {
      if (selector !== '.screenshots-canvas') return null;
      if (width == null) return null;
      return {
        getBoundingClientRect() {
          return { width, height };
        },
      };
    },
  };
}

test('installed react-screenshots still emits a full-frame onOk when bounds are empty', () => {
  const source = readFileSync(
    join(root, 'node_modules/react-screenshots/lib/react-screenshots.es.js'),
    'utf8',
  );
  assert.match(
    source,
    /width:\s*t,\s*height:\s*s/,
    'library empty-bounds fallback must still construct a full view rectangle',
  );
  assert.deepEqual(libraryEmptyBoundsFallback({ width: 1920, height: 1080 }), {
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
  });
});

test('browser and overlay wrappers share the empty-selection double-click gate', () => {
  for (const host of [hostWithCanvas(null), hostWithCanvas(0, 0)]) {
    let stopped = false;
    rejectEmptySelectionDoubleClick({
      currentTarget: host,
      stopPropagation() {
        stopped = true;
      },
    });
    assert.equal(stopped, true);
    assert.equal(hasUserSelection(host), false);
    assert.equal(
      acceptConfirmBounds(host, libraryEmptyBoundsFallback({ width: 1920, height: 1080 })),
      false,
    );
  }
  const selected = hostWithCanvas(120, 80);
  let stopped = false;
  rejectEmptySelectionDoubleClick({
    currentTarget: selected,
    stopPropagation() {
      stopped = true;
    },
  });
  assert.equal(stopped, false);
  assert.equal(acceptConfirmBounds(selected, { x: 1, y: 2, width: 10, height: 10 }), true);
  assert.equal(acceptConfirmBounds(selected, { x: 0, y: 0, width: 0, height: 10 }), false);
});

test('overlay shell binds the shared empty-selection guard', () => {
  const source = readFileSync(join(root, 'src/capture/CaptureOverlayApp.tsx'), 'utf8');
  assert.equal(
    source.split('onDoubleClickCapture={rejectEmptySelectionDoubleClick}').length - 1,
    1,
  );
  assert.equal(source.split('acceptConfirmBounds(host.current, bounds)').length - 1, 1);
});
