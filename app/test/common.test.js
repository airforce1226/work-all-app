// renderer/common.js: helpers shared by the windows' pages.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { isAppMouse } = require('../renderer/common');

test('a terminal keeps the right button for the app and passes every other mouse event to xterm', () => {
  assert.strictEqual(isAppMouse({ type: 'mousedown', button: 2 }), true);
  assert.strictEqual(isAppMouse({ type: 'mouseup', button: 2 }), true);
  for (const e of [
    { type: 'mousedown', button: 0 }, { type: 'mouseup', button: 0 }, // selection by drag, clicks in tmux
    { type: 'mousedown', button: 1 }, { type: 'mouseup', button: 1 }, // middle
    { type: 'contextmenu', button: 2 },                              // the app's paste / copy
    { type: 'mousemove', button: 0 }, { type: 'wheel', button: 0 }, { type: 'auxclick', button: 2 },
  ]) assert.strictEqual(isAppMouse(e), false, `${e.type} ${e.button}`);
});

test('a plain left press is held while the program takes the mouse; other presses and plain terminals pass', () => {
  const { holdsPress } = require('../renderer/common');
  const press = { type: 'mousedown', button: 0 };
  assert.strictEqual(holdsPress(press, true), true);
  assert.strictEqual(holdsPress(press, false), false, 'no mouse reports: xterm selects by itself');
  for (const e of [
    { type: 'mousedown', button: 1 }, { type: 'mousedown', button: 2 }, // middle, the app's right button
    { ...press, shiftKey: true }, { ...press, ctrlKey: true }, { ...press, altKey: true }, { ...press, metaKey: true },
    { type: 'mouseup', button: 0 }, { type: 'mousemove', button: 0 }, { type: 'wheel', button: 0 },
  ]) assert.strictEqual(holdsPress(e, true), false, JSON.stringify(e));
});

test('a held press becomes a drag at 4 px either way; less is a click, as the command links count one', () => {
  const { dragStarts } = require('../renderer/common');
  const at = { x: 100, y: 200 };
  assert.strictEqual(dragStarts(at, at), false);
  assert.strictEqual(dragStarts(at, { x: 103, y: 197 }), false, 'a shaky click');
  assert.strictEqual(dragStarts(at, { x: 104, y: 200 }), true);
  assert.strictEqual(dragStarts(at, { x: 100, y: 196 }), true);
  assert.strictEqual(dragStarts(at, { x: 90, y: 220 }), true);
  assert.strictEqual(dragStarts(at, { x: 102, y: 200 }, 2), true, 'threshold given');
});

test('a cell maps to the tmux pane holding it; borders and the status line map to none', () => {
  const { paneAt } = require('../renderer/common');
  // Two panes side by side as a split window shows them: a border column at 110, pane titles on row 0, status at the bottom.
  const layout = { window: '@1', panes: [
    { id: '%1', left: 0, top: 1, width: 110, height: 60, mouse: true },
    { id: '%2', left: 111, top: 1, width: 109, height: 60, mouse: false },
  ] };
  assert.strictEqual(paneAt(layout, 0, 1).id, '%1');
  assert.strictEqual(paneAt(layout, 109, 60).id, '%1');
  assert.strictEqual(paneAt(layout, 111, 30).id, '%2');
  assert.strictEqual(paneAt(layout, 219, 60).id, '%2');
  assert.strictEqual(paneAt(layout, 110, 30), null, 'the border');
  assert.strictEqual(paneAt(layout, 5, 0), null, 'the title row');
  assert.strictEqual(paneAt(layout, 5, 61), null, 'the status line');
  assert.strictEqual(paneAt(null, 5, 5), null, 'no layout');
});

test('a drag in a pane selects within it, row by row like copy mode, in either direction', () => {
  const { paneSpans } = require('../renderer/common');
  const p = { left: 111, top: 1, width: 109, height: 60 }; // columns 111..219
  assert.deepStrictEqual(paneSpans(p, { x: 120, y: 5 }, { x: 130, y: 5 }), [{ y: 5, x0: 120, x1: 131 }]);
  assert.deepStrictEqual(paneSpans(p, { x: 130, y: 5 }, { x: 120, y: 5 }), [{ y: 5, x0: 120, x1: 131 }], 'backwards on a row');
  const down = [{ y: 5, x0: 120, x1: 220 }, { y: 6, x0: 111, x1: 220 }, { y: 7, x0: 111, x1: 116 }];
  assert.deepStrictEqual(paneSpans(p, { x: 120, y: 5 }, { x: 115, y: 7 }), down);
  assert.deepStrictEqual(paneSpans(p, { x: 115, y: 7 }, { x: 120, y: 5 }), down, 'upwards');
  // Out of the pane: into the pane on the left, above it, past its right edge.
  assert.deepStrictEqual(paneSpans(p, { x: 120, y: 5 }, { x: 40, y: 6 }), [{ y: 5, x0: 120, x1: 220 }, { y: 6, x0: 111, x1: 112 }]);
  assert.deepStrictEqual(paneSpans(p, { x: 120, y: 2 }, { x: 150, y: 0 }), [{ y: 1, x0: 150, x1: 220 }, { y: 2, x0: 111, x1: 121 }]);
  assert.deepStrictEqual(paneSpans(p, { x: 200, y: 3 }, { x: 250, y: 3 }), [{ y: 3, x0: 200, x1: 220 }]);
});

test('the text of a pane selection: each row\'s part, trailing spaces gone, rows joined by newlines', () => {
  const { spansText } = require('../renderer/common');
  const rows = { 5: 'left pane text    │ right one   ', 6: 'more left         │ right two' };
  const read = (y, x0, x1) => rows[y].slice(x0, x1);
  assert.strictEqual(spansText([{ y: 5, x0: 20, x1: 31 }, { y: 6, x0: 20, x1: 29 }], read), 'right one\nright two');
  assert.strictEqual(spansText([{ y: 5, x0: 0, x1: 18 }], read), 'left pane text');
});

test('how far a pane\'s text moved between two reads: up when the agent appends lines, 0 for a spinner redraw', () => {
  const { rowsShift } = require('../renderer/common');
  const screen = (lines, bottom) => [...lines, ...bottom];
  const chat = ['⏺ First answer line', '  second line of it', '', '> my question', '⏺ The sentence I select', '  goes on here', '', '  more text'];
  const box = ['─────', '> ', '─────', '  status'];
  const before = screen(chat, ['✻ Thinking…', ...box]);
  // Claude appends three lines: everything above its input box moves up three rows.
  const after = screen([...chat.slice(3), 'new line one', 'new line two', 'new line three'], ['✢ Thinking…', ...box]);
  assert.strictEqual(rowsShift(before, after, 5), 3);
  assert.strictEqual(after[4 - 3], before[4], 'the selected sentence is three rows higher');
  // Only the spinner and status change: no move.
  assert.strictEqual(rowsShift(before, screen(chat, ['✢ Thinking…', '─────', '> ', '─────', '  status 2']), 5), 0);
  // The text moved down two rows (a line folded away above it).
  const down = screen(['x', 'y', ...chat.slice(0, 6)], ['✻ Thinking…', ...box]);
  assert.strictEqual(rowsShift(before, down, 5), -2);
  // Nothing in common (the screen was redrawn, /clear): lost, not a guess.
  assert.strictEqual(rowsShift(before, screen(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], ['', ...box]), 5), null);
  assert.strictEqual(rowsShift(before, screen(['', '', '', '', '', '', '', ''], ['', ...box]), 5), null);
  assert.strictEqual(rowsShift(['a'], ['a'], 0), 0, 'unchanged');
  assert.strictEqual(rowsShift(['x', 'a', 'b'], ['a', 'b', 'c'], 0), null, 'two rows are not enough to say it moved');
  // A sparse screen with a repeated separator: the two rules would match at k = -2, but repeated rows do not vote.
  const sparse = ['────────', '', '  a', '', '────────', '', '', ''];
  assert.strictEqual(rowsShift(sparse, ['', '', '────────', '', '  b', '', '────────', ''], 0), null);
  assert.strictEqual(rowsShift(sparse, ['────────', '', '  a', '', '────────', '', '  b', ''], 0), null, 'one unique row moved nowhere: not enough');
});

test('a selection in rows numbered as the text scrolls: spans and text, rows that left the screen included', () => {
  const { virtualSpans, virtualText } = require('../renderer/common');
  const p = { left: 41, top: 1, width: 10, height: 5 };
  const cells = (t) => [...t.padEnd(10)].slice(0, 10);
  const rows = new Map([[-2, cells('gone row')], [-1, cells('second one')], [0, cells('on screen')], [1, cells('last')]]);
  // From column 43 of row -2 (scrolled off the top) to column 44 of row 1, columns held to the pane.
  assert.deepStrictEqual(virtualSpans(p, { x: 43, v: -2 }, { x: 44, v: 1 }), [
    { y: -2, x0: 43, x1: 51 }, { y: -1, x0: 41, x1: 51 }, { y: 0, x0: 41, x1: 51 }, { y: 1, x0: 41, x1: 45 }]);
  assert.strictEqual(virtualText(p, { x: 43, v: -2 }, { x: 44, v: 1 }, (v) => rows.get(v)), 'ne row\nsecond one\non screen\nlast');
  assert.strictEqual(virtualText(p, { x: 44, v: 1 }, { x: 43, v: -2 }, (v) => rows.get(v)), 'ne row\nsecond one\non screen\nlast', 'backwards');
  assert.strictEqual(virtualText(p, { x: 0, v: 0 }, { x: 99, v: 0 }, (v) => rows.get(v)), 'on screen', 'columns held to the pane');
  assert.strictEqual(virtualText(p, { x: 41, v: 5 }, { x: 45, v: 5 }, (v) => rows.get(v)), '', 'a row never read');
  const wide = new Map([[0, ['한', '', '글', '', ' ', 'a', ' ', ' ', ' ', ' ']]]);
  assert.strictEqual(virtualText(p, { x: 41, v: 0 }, { x: 46, v: 0 }, (v) => wide.get(v)), '한글 a', 'wide characters by column');
});

test('a replayed press keeps the point, buttons and click count of the held one, with fields replaced', () => {
  const { pressInit } = require('../renderer/common');
  const held = { type: 'mousedown', view: 'win', detail: 2, screenX: 1, screenY: 2, clientX: 30, clientY: 40, button: 0, buttons: 1, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, target: 'span' };
  const init = pressInit(held);
  assert.deepStrictEqual(init, { bubbles: true, cancelable: true, composed: true, view: 'win', detail: 2, screenX: 1, screenY: 2, clientX: 30, clientY: 40, button: 0, buttons: 1, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false });
  assert.strictEqual(pressInit(held, { shiftKey: true }).shiftKey, true, 'Shift: xterm selects and reports nothing');
  assert.strictEqual(held.shiftKey, false, 'the held press is not changed');
});

test('the IME preview goes on the drawn cursor cell, or stays with xterm when no cursor is drawn', () => {
  const { compositionAt } = require('../renderer/common');
  const screen = { left: 106, top: 50, width: 910, height: 620 };
  assert.deepStrictEqual(compositionAt({ left: 130.6, top: 530, width: 12.3, height: 20 }, screen), { left: 25, top: 480, height: 20 });
  assert.strictEqual(compositionAt(null, screen), null);
  assert.strictEqual(compositionAt({ left: 1, top: 1, width: 0, height: 0 }, screen), null, 'a hidden cursor has no box');
  assert.strictEqual(compositionAt({ left: 1, top: 1, width: 5, height: 5 }, null), null);
});

test('the cursor\'s resting place is read once output pauses, not while a redraw passes through another row', () => {
  const { cursorRest } = require('../renderer/common');
  let now = 0;
  const due = new Map(); // id -> { at, fn }
  let next = 1;
  const timers = { set: (fn, ms) => { due.set(next, { at: now + ms, fn }); return next++; }, clear: (id) => due.delete(id) };
  const advance = (ms) => {
    now += ms;
    for (const [id, t] of [...due]) if (t.at <= now) { due.delete(id); t.fn(); }
  };
  let cur = { x: 2, y: 30 }; // the input row's caret
  let settledRuns = 0;
  const rest = cursorRest(() => cur, () => settledRuns++, 50, timers);
  assert.strictEqual(rest.at(), null, 'nothing before output has settled');

  rest.wrote(); advance(50);
  assert.deepStrictEqual(rest.at(), { x: 2, y: 30 });
  assert.strictEqual(settledRuns, 1);

  // A spinner frame in three chunks (ssh): the cursor sits on the status row, then mid-way along the input row,
  // and is back at the caret only after the last one.
  cur = { x: 40, y: 27 };
  rest.wrote(); advance(10);
  assert.deepStrictEqual(rest.at(), { x: 2, y: 30 }, 'mid-burst the rest is unchanged');
  cur = { x: 74, y: 30 };
  rest.wrote(); advance(30);
  assert.deepStrictEqual(rest.at(), { x: 2, y: 30 }, 'on the input row but not at the caret: still unchanged');
  cur = { x: 2, y: 30 };
  rest.wrote(); advance(49);
  assert.strictEqual(settledRuns, 1, 'still in the burst');
  advance(1);
  assert.deepStrictEqual(rest.at(), { x: 2, y: 30 });
  assert.strictEqual(settledRuns, 2);

  cur = null; // scrolled back: the last rest stays
  rest.wrote(); advance(50);
  assert.deepStrictEqual(rest.at(), { x: 2, y: 30 });
  assert.strictEqual(settledRuns, 3);
});

test('cursorRest works with its default timers', async () => {
  const { cursorRest } = require('../renderer/common');
  let settled;
  const done = new Promise((r) => { settled = r; });
  const rest = cursorRest(() => 5, () => settled(), 5);
  rest.wrote();
  await done;
  assert.strictEqual(rest.at(), 5);
});

test('the IME preview rests on the drawn cursor cell of the parser\'s resting row, or nowhere when none is drawn there', () => {
  const { restPlace } = require('../renderer/common');
  const box = { left: 25, top: 660, height: 20 }; // drawn after "❯ ", not at x * cell width
  assert.deepStrictEqual(restPlace({ x: 2, y: 33 }, { at: box, row: 33 }), { x: 2, y: 33, at: box });
  assert.strictEqual(restPlace({ x: 2, y: 33 }, null), null, 'cursor hidden at rest (a full-screen program)');
  assert.strictEqual(restPlace({ x: 2, y: 33 }, { at: null, row: null }), null);
  assert.strictEqual(restPlace({ x: 2, y: 33 }, { at: box, row: 27 }), null, 'drawn on another row: not a rest');
  assert.strictEqual(restPlace(null, { at: box, row: 33 }), null, 'scrolled back before any rest');
});

test('a new resting place counts once a second pause finds it, after a long pause, or with none before', () => {
  const { restUpdate } = require('../renderer/common');
  const at = { left: 25, top: 660, height: 20 };
  const caret = { x: 2, y: 33, at };
  const status = { x: 40, y: 27, at: { left: 490, top: 540, height: 20 } };
  const moved = { x: 4, y: 33, at: { left: 49, top: 660, height: 20 } };
  // None yet: taken at once.
  assert.deepStrictEqual(restUpdate(null, undefined, caret, false), { rest: caret, pending: undefined });
  // The same cell again: kept (with the box read now).
  const again = { x: 2, y: 33, at: { left: 26, top: 660, height: 20 } };
  assert.deepStrictEqual(restUpdate(caret, undefined, again, false), { rest: again, pending: undefined });
  // A pause mid-redraw (a late chunk) finds the cursor on the status row: not taken, only remembered...
  const r1 = restUpdate(caret, undefined, status, false);
  assert.deepStrictEqual(r1, { rest: caret, pending: status });
  // ...and the next pause finds it back at the caret: the status row is forgotten.
  assert.deepStrictEqual(restUpdate(r1.rest, r1.pending, caret, false), { rest: caret, pending: undefined });
  // The caret really moved: the second pause finds it there again.
  const r2 = restUpdate(caret, undefined, moved, false);
  assert.deepStrictEqual(r2, { rest: caret, pending: moved });
  assert.deepStrictEqual(restUpdate(r2.rest, r2.pending, moved, false), { rest: moved, pending: undefined });
  // A long pause, or the first one after keys were sent, is sure.
  assert.deepStrictEqual(restUpdate(caret, undefined, moved, true), { rest: moved, pending: undefined });
  // Hidden at rest (null) likewise only once seen twice.
  const r3 = restUpdate(caret, undefined, null, false);
  assert.deepStrictEqual(r3, { rest: caret, pending: null });
  assert.deepStrictEqual(restUpdate(r3.rest, r3.pending, null, false), { rest: null, pending: undefined });
});

test('the cursor is expected where the echo of each piece of typed text leaves it', () => {
  const { echoAhead, echoAt } = require('../renderer/common');
  const rest = { x: 2, y: 33 };
  let e = echoAhead([], rest, '한');
  assert.deepStrictEqual(e, [{ x: 4, y: 33, d: '한' }]);
  e = echoAhead(e, rest, '글a');
  assert.deepStrictEqual(e, [{ x: 4, y: 33, d: '한' }, { x: 7, y: 33, d: '글a' }], 'from the last expected place, wide 2 + narrow 1');
  assert.strictEqual(echoAt(e, { x: 4, y: 33 }), 0);
  assert.strictEqual(echoAt(e, { x: 7, y: 33 }), 1);
  assert.strictEqual(echoAt(e, { x: 7, y: 30 }), -1, 'another row');
  assert.strictEqual(echoAt(e, null), -1);
  for (const key of ['\r', '\x1b[D', '\x7f', '\t']) assert.deepStrictEqual(echoAhead(e, rest, key), [], JSON.stringify(key));
  assert.deepStrictEqual(echoAhead([], null, '한'), [], 'no rest known');
  let many = [];
  for (let i = 0; i < 12; i++) many = echoAhead(many, rest, 'a');
  assert.strictEqual(many.length, 8, 'only the last few are kept');
  assert.deepStrictEqual(many[7], { x: 14, y: 33, d: 'a' });
});

test('composed characters take the cells xterm 5.5 gives them: wide 2, combining 0, emoji 1', () => {
  const { charCells, cellChars } = require('../renderer/common');
  for (const ch of ['a', ' ', '❯', 'é', '─', '😀', '🙂']) assert.strictEqual(charCells(ch), 1, ch); // Unicode 6 widths
  for (const ch of ['한', '글', 'ㅎ', '漢', 'Ａ', '𠀀']) assert.strictEqual(charCells(ch), 2, ch);
  for (const ch of ['\u1161', '\u11a8', '\u0301', '\ufe0f', '\u200d']) assert.strictEqual(charCells(ch), 0, JSON.stringify(ch));
  assert.deepStrictEqual(cellChars('a한😀'), [['a', 1], ['한', 2], ['😀', 1]]);
  // Decomposed 한 (ᄒ + ᅡ + ᆫ): one wide cell, the vowel and final joined to it.
  assert.deepStrictEqual(cellChars('\u1112\u1161\u11ab'), [['\u1112\u1161\u11ab', 2]]);
  assert.deepStrictEqual(cellChars('ab한c', 3), [['a', 1], ['b', 1]], 'a wide character that would not fit is left out');
  assert.deepStrictEqual(cellChars('', 5), []);
});

test('the text after the caret ends at a tmux pane border or a gap, and the room at the border', () => {
  const { paneTail } = require('../renderer/common');
  const cells = (s) => [...s].map((ch) => (ch === '_' ? ['', 1] : [ch, /[가-힣]/.test(ch) ? 2 : 1]));
  // Left/right split: the right pane is never taken in.
  assert.deepStrictEqual(paneTail(cells('세요 ok___│right pane')), { tail: [['세', 2], ['요', 2], [' ', 1], ['o', 1], ['k', 1]], room: 10 });
  // A gap of 2+ blank cells ends it (right-aligned hints are not moved); a single blank stays.
  assert.deepStrictEqual(paneTail(cells('a b__hint')).tail, [['a', 1], [' ', 1], ['b', 1]]);
  // At the end of the input: nothing.
  assert.deepStrictEqual(paneTail(cells('______│x')), { tail: [], room: 6 });
  assert.deepStrictEqual(paneTail(cells('')), { tail: [], room: 0 });
  assert.deepStrictEqual(paneTail(cells('세요')), { tail: [['세', 2], ['요', 2]], room: 4 }, 'no border: room counts cells, wide chars as 2');
  // Other box-drawing borders (heavy, double) too.
  assert.strictEqual(paneTail(cells('ab┃cd')).room, 2);
  assert.strictEqual(paneTail(cells('ab║cd')).room, 2);
});

test('typing mid-line, the IME preview shows the composed text and then the text after the caret, cut at the pane edge', () => {
  const { compositionCells } = require('../renderer/common');
  const tail = [['세', 2], ['요', 2]];
  assert.deepStrictEqual(compositionCells('한', tail, 10), { ahead: [], text: [['한', 2]], tail });
  assert.deepStrictEqual(compositionCells('한', [], 10), { ahead: [], text: [['한', 2]], tail: [] });
  assert.deepStrictEqual(compositionCells('한', [], 0), { ahead: [], text: [['한', 2]], tail: [] });
  // Near the pane edge the tail is cut there; a wide character that would not fit goes.
  assert.deepStrictEqual(compositionCells('한', [['a', 1], ['b', 1], ['c', 1], ['d', 1]], 5).tail, [['a', 1], ['b', 1], ['c', 1]]);
  assert.deepStrictEqual(compositionCells('한', tail, 5).tail, [['세', 2]]);
  assert.deepStrictEqual(compositionCells('한', tail, 1).tail, []);
});

test('text typed but not echoed yet: what the places still to come carry, when they follow on from the rest', () => {
  const { echoAhead, echoAt, echoPending } = require('../renderer/common');
  const rest = { x: 2, y: 33 };
  let e = echoAhead(echoAhead([], rest, '한'), rest, '글');
  assert.strictEqual(echoPending(e, rest), '한글');
  // The echo of 한 comes: the rest moves there and only 글 is still to come.
  const i = echoAt(e, { x: 4, y: 33 });
  e = e.slice(i + 1);
  assert.strictEqual(echoPending(e, { x: 4, y: 33 }), '글');
  assert.strictEqual(echoPending([], rest), '');
  assert.strictEqual(echoPending(e, null), '');
  assert.strictEqual(echoPending(e, rest), '', 'does not follow on from the rest (한 left out)');
  assert.strictEqual(echoPending(e, { x: 4, y: 30 }), '', 'another row');
  let many = [];
  for (let k = 0; k < 12; k++) many = echoAhead(many, rest, 'a');
  assert.strictEqual(echoPending(many, rest), '', 'places dropped from the list: not known any more');
});

test('the preview starts with the text not echoed yet, unless it and the composed text pass the pane\'s end', () => {
  const { compositionCells } = require('../renderer/common');
  const tail = [['세', 2], ['요', 2]];
  assert.deepStrictEqual(compositionCells('ㄱ', tail, 10, '한'), { ahead: [['한', 2]], text: [['ㄱ', 2]], tail });
  assert.deepStrictEqual(compositionCells('ㄱ', tail, 7, '한').tail, [['세', 2]], 'the tail moves right by both');
  assert.deepStrictEqual(compositionCells('ㄱ', [], 4, '한').ahead, [['한', 2]], 'just fits');
  assert.deepStrictEqual(compositionCells('ㄱ', tail, 3, '한'), { ahead: [], text: [['ㄱ', 2]], tail: [] }, 'the echo wraps: nothing ahead');
  assert.deepStrictEqual(compositionCells('ㄱ', [], 0, '한').ahead, [], 'no row known');
});

test('a usage limit\'s reset shows as a clock time: today, tomorrow, else month/day and weekday', () => {
  const { resetClock } = require('../renderer/common');
  const now = new Date(2026, 10, 7, 15, 0).getTime(); // Sat 2026-11-07 15:00, local time
  assert.strictEqual(resetClock(new Date(2026, 10, 7, 18, 5).getTime(), now), '오늘 18:05');
  assert.strictEqual(resetClock(new Date(2026, 10, 8, 3, 0).getTime(), now), '내일 03:00');
  assert.strictEqual(resetClock(new Date(2026, 10, 9, 2, 30).getTime(), now), '11/9(월) 02:30');
  assert.strictEqual(resetClock(new Date(2027, 0, 1, 0, 0).getTime(), now), '1/1(금) 00:00');
  assert.strictEqual(resetClock(now - 1000, now), '', 'already reset');
  assert.strictEqual(resetClock(null, now), '');
});

test('secretPrompt: prompts that echo nothing, not text typed after a shell or agent prompt', () => {
  const { secretPrompt } = require('../renderer/common.js');
  for (const p of ['[sudo] password for kim: ', '[sudo] kim의 암호: ', "lee@10.0.0.5's password: ", 'Password: ',
    'Current password: ', 'New password: ', 'Retype new password: ', '(current) UNIX password: ',
    "Enter passphrase for key '/home/x/.ssh/id_ed25519': ", 'Enter passphrase (empty for no passphrase): ',
    "Password for 'https://lee@git.example.com': ", 'Enter password: ', 'Enter PEM pass phrase:', '암호: ', '새 암호 재입력: ',
    '비밀번호:', '[sudo] password for lee: ****', 'left pane text  │Password: ']) {
    assert.equal(secretPrompt(p), true, p);
  }
  for (const p of ['', 'Password: abc', 'lee@host:~$ echo 비밀번호: ', 'PS C:\\> Read-Host 암호: ', '│ > 비밀번호: ',
    '❯ 비밀번호: ', '› password: ', 'root@host:~# passwd: ', 'Password changed.', 'password: x │ $ ',
    'x'.repeat(200) + ' password: ', 'host% echo password: ', '➜  ~ git commit -m "비밀번호: ', 'λ 암호: ',
    '  서버 비밀번호: ', '    password: ', null]) {
    assert.equal(secretPrompt(p), false, String(p));
  }
});

test('secretKey: what xterm would send for keys that are no text', () => {
  const { secretKey } = require('../renderer/common.js');
  const k = (key, o = {}) => secretKey({ key, code: o.code || '', ctrlKey: !!o.ctrl, shiftKey: !!o.shift, altKey: !!o.alt, metaKey: false }, o.app);
  assert.equal(k('Enter'), '\r');
  assert.equal(k('Backspace'), '\x7f');
  assert.equal(k('Backspace', { ctrl: true }), '\x08');
  assert.equal(k('c', { ctrl: true, code: 'KeyC' }), '\x03');
  assert.equal(k('u', { ctrl: true, code: 'KeyU' }), '\x15');
  assert.equal(k('C', { ctrl: true, shift: true, code: 'KeyC' }), null);
  assert.equal(k('Tab'), '\t');
  assert.equal(k('Tab', { shift: true }), '\x1b[Z');
  assert.equal(k('ArrowLeft'), '\x1b[D');
  assert.equal(k('ArrowUp', { app: true }), '\x1bOA');
  assert.equal(k('Escape'), '\x1b');
  assert.equal(k('Home'), '\x1b[H');
  assert.equal(k('End', { app: true }), '\x1bOF');
  assert.equal(k('a', { code: 'KeyA' }), null);
  assert.equal(k('A', { shift: true, code: 'KeyA' }), null);
  assert.equal(k('a', { alt: true, code: 'KeyA' }), null);
  assert.equal(k('F5'), null);
});

test('a list entry keeps a colour of the palette by its key, and 기본 색상 or an unknown id drops it', () => {
  const { LIST_COLORS, listColor, setListColor } = require('../renderer/common');
  assert.ok(LIST_COLORS.length >= 8);
  assert.strictEqual(new Set(LIST_COLORS.map((c) => c.id)).size, LIST_COLORS.length, 'ids are unique');
  for (const c of LIST_COLORS) assert.match(c.hex, /^#[0-9a-f]{6}$/, c.id);
  let m = setListColor({}, 'shop-api', 'blue');
  assert.deepStrictEqual(m, { 'shop-api': 'blue' });
  m = setListColor(m, 'scratch', 'red'); // a tmux session with no folder is keyed by its session name
  assert.strictEqual(listColor(m, 'shop-api').hex, LIST_COLORS.find((c) => c.id === 'blue').hex);
  assert.strictEqual(listColor(m, 'scratch').id, 'red');
  assert.strictEqual(listColor(m, 'other'), null);
  const before = { ...m };
  const reset = setListColor(m, 'shop-api', null);
  assert.deepStrictEqual(m, before, 'the old map is not changed');
  assert.deepStrictEqual(reset, { scratch: 'red' });
  assert.deepStrictEqual(setListColor(reset, 'scratch', 'no-such'), {});
});

test('a hand-edited or broken colour store reads as no colour and heals on the next change', () => {
  const { listColor, setListColor } = require('../renderer/common');
  for (const bad of [null, undefined, 'blue', 42, []]) {
    assert.strictEqual(listColor(bad, 'x'), null);
    assert.deepStrictEqual(setListColor(bad, 'x', 'green'), { x: 'green' });
  }
  const stored = { a: 'gone', b: 7, c: 'teal' };
  assert.strictEqual(listColor(stored, 'a'), null);
  assert.strictEqual(listColor(stored, 'toString'), null, 'only own keys count');
  assert.deepStrictEqual(setListColor(stored, 'd', 'pink'), { c: 'teal', d: 'pink' });
  assert.deepStrictEqual(setListColor({}, '', 'red'), {}, 'no empty key');
  assert.deepStrictEqual(setListColor({}, 5, 'red'), {}, 'keys are strings');
});

test('a 사용량 card click starts its agent in a shell pane, switches a Claude, and says why it cannot otherwise', () => {
  const { cardAction } = require('../renderer/common');
  const tab = { kind: 'window', session: 's', window: 1 };
  const claude = { id: 'c1', kind: 'claude', server: 'main' };
  const codex = { id: 'x1', kind: 'codex', server: 'main' };
  const shell = { activePane: '%1', claude: false, codex: false, agents: [] };
  assert.strictEqual(cardAction(tab, shell, claude, null), 'start');
  assert.strictEqual(cardAction(tab, shell, codex, null), 'start');
  const withClaude = { activePane: '%1', claude: true, codex: false, agents: [{ pane: '%1', kind: 'claude', folder: '.claude' }] };
  assert.strictEqual(cardAction(tab, withClaude, claude, null), 'switch');
  assert.strictEqual(cardAction(tab, withClaude, claude, 'c1'), 'same');
  assert.strictEqual(cardAction(tab, withClaude, codex, 'c1'), 'other');
  const withCodex = { activePane: '%1', claude: false, codex: true, agents: [{ pane: '%1', kind: 'codex', folder: '.codex' }] };
  assert.strictEqual(cardAction(tab, withCodex, codex, null), 'noswitch');
  // An agent in another pane of the window: the active pane is the one typed into.
  assert.strictEqual(cardAction(tab, { ...withClaude, activePane: '%2' }, claude, null), 'start');
  // Logins not read yet: the window's kind stands for the pane's.
  assert.strictEqual(cardAction(tab, { activePane: '%1', claude: true, codex: false }, claude, null), 'switch');
  assert.strictEqual(cardAction(null, shell, claude, null), null);
  assert.strictEqual(cardAction({ kind: 'tool', id: 'local' }, shell, claude, null), null);
  assert.strictEqual(cardAction(tab, shell, { ...claude, server: 'srv-1' }, null), null, 'another server\'s agent cannot start here');
});

test('the session tabs keep a dragged order, default SSH then RDP, and survive a broken kept value', () => {
  const { sesTabOrder, sesTabMove } = require('../renderer/common');
  assert.deepStrictEqual(sesTabOrder(undefined), ['ssh', 'rdp']);
  assert.deepStrictEqual(sesTabOrder('rdp'), ['ssh', 'rdp']);
  assert.deepStrictEqual(sesTabOrder(['rdp', 'ssh']), ['rdp', 'ssh']);
  assert.deepStrictEqual(sesTabOrder(['rdp', 'x', 'rdp']), ['rdp', 'ssh']);
  assert.deepStrictEqual(sesTabMove(['ssh', 'rdp'], 'rdp', 'ssh', false), ['rdp', 'ssh']);
  assert.deepStrictEqual(sesTabMove(['ssh', 'rdp'], 'ssh', 'rdp', true), ['rdp', 'ssh']);
  assert.deepStrictEqual(sesTabMove(['ssh', 'rdp'], 'ssh', 'rdp', false), ['ssh', 'rdp']);
  assert.deepStrictEqual(sesTabMove(['rdp', 'ssh'], 'rdp', 'rdp', true), ['rdp', 'ssh']);
  assert.deepStrictEqual(sesTabMove(['ssh', 'rdp'], 'x', 'ssh', false), ['ssh', 'rdp']);
});

test('the app shortcut key is Cmd alone on a Mac and Ctrl alone elsewhere', () => {
  const { appMod } = require('../renderer/common');
  assert.strictEqual(appMod({ ctrlKey: true }, false), true);
  assert.strictEqual(appMod({ ctrlKey: true, shiftKey: true }, false), true);
  assert.strictEqual(appMod({ metaKey: true }, false), false);
  assert.strictEqual(appMod({ ctrlKey: true, altKey: true }, false), false);
  assert.strictEqual(appMod({ metaKey: true }, true), true);
  assert.strictEqual(appMod({ ctrlKey: true }, true), false); // a Mac's Ctrl+C reaches the server
  assert.strictEqual(appMod({ metaKey: true, altKey: true }, true), false);
  assert.strictEqual(appMod({ metaKey: true, ctrlKey: true }, true), false);
});

test('shortcut names follow the OS, and a Mac is told by navigator.platform', () => {
  const { keyLabel, isMacPlatform } = require('../renderer/common');
  assert.strictEqual(keyLabel('Shift+M', false), 'Ctrl+Shift+M');
  assert.strictEqual(keyLabel('W', true), '⌘W');
  assert.strictEqual(keyLabel('Shift+M', true), '⇧⌘M', "a Mac's own order: Shift before Cmd, no plus");
  assert.strictEqual(isMacPlatform('MacIntel'), true);
  assert.strictEqual(isMacPlatform('Win32'), false);
  assert.strictEqual(isMacPlatform('Linux x86_64'), false);
  assert.strictEqual(isMacPlatform(undefined), false);
});

test('local mode hides exactly the server-only features, and nothing while not in local mode', () => {
  const { LOCAL_HIDDEN, localHidden, setLocalMode } = require('../renderer/common');
  const keys = ['accounts', 'account-requests', 'team-usage', 'audit-log', 'team-chat', 'shared-folder', 'server-update-channel', 'memory-guard', 'phone-apk-cache'];
  assert.deepStrictEqual([...LOCAL_HIDDEN].sort(), [...keys].sort());
  try {
    setLocalMode(false);
    for (const k of keys) assert.strictEqual(localHidden(k), false, `${k} outside local mode`);
    setLocalMode(true);
    for (const k of keys) assert.strictEqual(localHidden(k), true, k);
    assert.throws(() => localHidden('files'), /unknown/, 'a key outside the list is a typo, not a feature');
  } finally { setLocalMode(false); }
});
