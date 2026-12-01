// lib/winplace.js: the place a window opens in next time.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { windowPlace } = require('../lib/winplace');

const restore = { x: 100, y: 100, width: 900, height: 600 }; // Windows' restore rectangle (before a snap)
const actual = { x: 1920, y: 0, width: 960, height: 1040 }; // where the window is now, snapped to half a screen
const win = (state = {}) => ({ isMinimized: () => !!state.min, isMaximized: () => !!state.max, isFullScreen: () => !!state.full,
  getBounds: () => actual, getNormalBounds: () => restore });

test('a shown window, snapped or not, keeps where it is, not its restore rectangle', () => {
  assert.deepStrictEqual(windowPlace(win()), actual);
});

test('maximized or full screen: the restore rectangle (the state is kept apart)', () => {
  assert.deepStrictEqual(windowPlace(win({ max: true })), restore);
  assert.deepStrictEqual(windowPlace(win({ full: true })), restore);
});

test('minimized: the last place seen while shown, else the restore rectangle', () => {
  const last = { x: 1920, y: 520, width: 960, height: 520 };
  assert.deepStrictEqual(windowPlace(win({ min: true }), last), last);
  assert.deepStrictEqual(windowPlace(win({ min: true })), restore);
});

const { placeAgain } = require('../lib/winplace');
const made = (state = {}) => {
  const w = { calls: [], handlers: {}, isDestroyed: () => !!state.gone, isMaximized: () => !!state.max, isMinimized: () => false,
    setBounds: (b) => w.calls.push(b), once: (ev, fn) => { w.handlers[ev] = fn; } };
  return w;
};

test('placeAgain: the place set again on the made window, and once more when it is ready to show', () => {
  const w = made();
  const b = { x: -1280, y: 0, width: 640, height: 800, maximized: false };
  placeAgain(w, b);
  assert.deepStrictEqual(w.calls, [{ x: -1280, y: 0, width: 640, height: 800 }]);
  w.handlers['ready-to-show']();
  assert.strictEqual(w.calls.length, 2);
});

test('placeAgain: nothing for a size without a place, nor for a maximized window', () => {
  const w = made();
  placeAgain(w, { width: 900, height: 600 });
  placeAgain(w, null);
  assert.deepStrictEqual([w.calls, w.handlers], [[], {}]);
  const m = made({ max: true });
  placeAgain(m, { x: 0, y: 0, width: 900, height: 600 });
  assert.deepStrictEqual(m.calls, []);
});
