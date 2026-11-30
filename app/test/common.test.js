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
