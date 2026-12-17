// lib/titlebar.js: 제목 표시줄 자동 숨김 (the main window without the system frame, the page's own bar).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const tb = require('../lib/titlebar');

test('the main window goes frameless on Windows and Linux unless the setting is off; macOS keeps its title bar', () => {
  for (const os of ['win32', 'linux']) {
    assert.strictEqual(tb.available(os), true, os);
    assert.strictEqual(tb.frameless(os, null), true, `${os}: no ui.json yet, on by default`);
    assert.strictEqual(tb.frameless(os, {}), true, `${os}: never set`);
    assert.strictEqual(tb.frameless(os, { titleBarAutoHide: true }), true, os);
    assert.strictEqual(tb.frameless(os, { titleBarAutoHide: false }), false, `${os}: turned off`);
  }
  assert.strictEqual(tb.available('darwin'), false);
  assert.strictEqual(tb.frameless('darwin', {}), false);
  assert.strictEqual(tb.frameless('darwin', { titleBarAutoHide: true }), false);
  assert.strictEqual(tb.wanted({ titleBarAutoHide: 'no' }), true, 'only false turns it off');
});

function fakeWindow(maximized = false) {
  const calls = [];
  return {
    calls,
    isDestroyed: () => false,
    isMaximized: () => maximized,
    minimize: () => calls.push('minimize'),
    maximize: () => { calls.push('maximize'); maximized = true; },
    unmaximize: () => { calls.push('unmaximize'); maximized = false; },
    close: () => calls.push('close'),
  };
}

test('the bar\'s buttons act on the asking window: minimize, maximize and back, close through close()', () => {
  const w = fakeWindow();
  assert.strictEqual(tb.windowAction(w, 'minimize'), true);
  assert.strictEqual(tb.windowAction(w, 'maximize'), true);
  assert.strictEqual(tb.windowAction(w, 'maximize'), true, 'maximized: back to the earlier size');
  assert.strictEqual(tb.windowAction(w, 'close'), true);
  assert.deepStrictEqual(w.calls, ['minimize', 'maximize', 'unmaximize', 'close']);
});

test('an unknown action, no window or a destroyed one does nothing', () => {
  const w = fakeWindow();
  assert.strictEqual(tb.windowAction(w, 'destroy'), false);
  assert.strictEqual(tb.windowAction(w, ''), false);
  assert.deepStrictEqual(w.calls, []);
  assert.strictEqual(tb.windowAction(null, 'close'), false);
  assert.strictEqual(tb.windowAction({ ...w, isDestroyed: () => true }, 'close'), false);
  assert.deepStrictEqual(w.calls, []);
});

test('the bar stays while the mouse is within the top rows of the window and goes once it leaves them', () => {
  const content = { x: 100, y: 50, width: 800, height: 600 };
  assert.strictEqual(tb.onBar({ x: 100, y: 50 }, content, 38), true, 'top left corner');
  assert.strictEqual(tb.onBar({ x: 899, y: 87 }, content, 38), true, 'last row of the bar, right edge');
  assert.strictEqual(tb.onBar({ x: 500, y: 88 }, content, 38), false, 'below it, on the page');
  assert.strictEqual(tb.onBar({ x: 500, y: 47 }, content, 38), true, 'on the resize edge just above it');
  assert.strictEqual(tb.onBar({ x: 500, y: 45 }, content, 38), false, 'above the window');
  assert.strictEqual(tb.onBar({ x: 99, y: 60 }, content, 38), false, 'left of the window');
  assert.strictEqual(tb.onBar({ x: 900, y: 60 }, content, 38), false, 'right of the window');
  assert.strictEqual(tb.onBar(null, content, 38), false);
});

test('nearTop: the top 10 px of the window and its top resize edge bring the bar down', () => {
  const bounds = { x: 100, y: 50, width: 800, height: 600 };
  assert.strictEqual(tb.nearTop({ x: 500, y: 50 }, bounds, 10), true, 'first row');
  assert.strictEqual(tb.nearTop({ x: 500, y: 59 }, bounds, 10), true, 'tenth row');
  assert.strictEqual(tb.nearTop({ x: 500, y: 47 }, bounds, 10), true, 'resize edge just above');
  assert.strictEqual(tb.nearTop({ x: 500, y: 60 }, bounds, 10), false, 'below the zone, on the page');
  assert.strictEqual(tb.nearTop({ x: 500, y: 45 }, bounds, 10), false, 'well above the window');
  assert.strictEqual(tb.nearTop({ x: 99, y: 52 }, bounds, 10), false, 'left of it');
  assert.strictEqual(tb.nearTop({ x: 900, y: 52 }, bounds, 10), false, 'right of it');
  assert.strictEqual(tb.nearTop(null, bounds, 10), false);
});
