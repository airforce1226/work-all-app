// lib/btopstream.js: btop's screen as frames of coloured runs from a headless xterm, the stream limits, and the
// phone link's 'btop' op (start, frames, resize, cleanup on stop and disconnect) with a fake pty.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { Terminal } = require('@xterm/headless');
const B = require('../lib/btopstream');

const write = (term, d) => new Promise((r) => term.write(d, r));
const text = (runs) => runs.map((r) => r[0]).join('');

test('palette: the 16 colours, the 6x6x6 cube and the grey ramp', () => {
  assert.strictEqual(B.palette(1), '#c50f1f');
  assert.strictEqual(B.palette(16), '#000000');
  assert.strictEqual(B.palette(196), '#ff0000');
  assert.strictEqual(B.palette(231), '#ffffff');
  assert.strictEqual(B.palette(232), '#080808');
  assert.strictEqual(B.palette(255), '#eeeeee');
});

test('frame: colours resolved to #rrggbb, attributes, box drawing and cursor moves; full first, then changed rows only', async () => {
  const term = new Terminal({ cols: 12, rows: 4, allowProposedApi: true, scrollback: 0 });
  await write(term, '\x1b[?1049h\x1b[H\x1b[38;2;255;128;0m┌──┐\x1b[0m \x1b[1;31mB\x1b[0m\x1b[2mD\x1b[0m\x1b[7mI\x1b[0m'
    + '\x1b[3;3H\x1b[38;5;196;48;5;21m⣿⣀\x1b[0m\x1b[4;1H\x1b[4mu\x1b[0m');
  const sent = [];
  const f = B.frame(term, sent, true);
  assert.strictEqual(f.t, 'btop');
  assert.deepStrictEqual([f.cols, f.rows, f.full, f.fg, f.bg], [12, 4, true, B.DEFAULT_FG, B.DEFAULT_BG]);
  assert.deepStrictEqual(f.lines.map((l) => l[0]), [0, 1, 2, 3]);
  const r0 = f.lines[0][1];
  assert.deepStrictEqual(r0[0], ['┌──┐', '#ff8000', null]);
  assert.deepStrictEqual(r0[1], [' ', null, null]);
  assert.deepStrictEqual(r0[2], ['B', '#e74856', null, 1], 'bold red is drawn bright, as xterm.js does');
  assert.deepStrictEqual(r0[3], ['D', null, null, 2]);
  assert.deepStrictEqual(r0[4], ['I', B.DEFAULT_BG, B.DEFAULT_FG], 'inverse applied with the default colours');
  assert.strictEqual(text(r0).length, 12);
  assert.deepStrictEqual(f.lines[1][1], [[' '.repeat(12), null, null]]);
  assert.deepStrictEqual(f.lines[2][1], [['  ', null, null], ['⣿⣀', '#ff0000', '#0000ff'], [' '.repeat(8), null, null]]);
  assert.deepStrictEqual(f.lines[3][1][0], ['u', null, null, 4]);

  assert.strictEqual(B.frame(term, sent, false), null, 'nothing changed: no frame');
  await write(term, '\x1b[2;5Hok');
  const g = B.frame(term, sent, false);
  assert.ok(!g.full && g.fg === undefined);
  assert.deepStrictEqual(g.lines.map((l) => l[0]), [1], 'only the changed row');
  assert.strictEqual(text(g.lines[0][1]), '    ok      ');
});

test('lineRuns: a wide character takes its two cells as one character', async () => {
  const term = new Terminal({ cols: 6, rows: 1, allowProposedApi: true, scrollback: 0 });
  await write(term, 'a한b');
  const runs = B.lineRuns(term.buffer.active.getLine(0), 6, term.buffer.active.getNullCell());
  assert.deepStrictEqual(runs, [['a한b  ', null, null]]);
});

// A fake pty: what btop would print, and its size.
function fakePty(spawned) {
  return (size) => {
    const p = new EventEmitter();
    Object.assign(p, { size: { ...size }, killed: false,
      onData: (cb) => p.on('data', cb), onExit: (cb) => p.on('exit', cb),
      resize: (c, r) => { p.size = { cols: c, rows: r }; }, kill: () => { p.killed = true; p.emit('exit', { exitCode: 0 }); } });
    spawned.push(p);
    return p;
  };
}
const sink = () => { const s = { got: [], send: (t) => s.got.push(JSON.parse(t)), backlog: () => 0 }; return s; };
const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(f()); };

test('BtopStreams: one per device and slot, four in all; resize; frames throttled; end when btop exits; stop kills', async () => {
  const spawned = [];
  const s = new B.BtopStreams({ spawn: fakePty(spawned), interval: 30 });
  const a = sink();
  assert.deepStrictEqual(s.start('dev-a', a, { cols: 40, rows: 10 }), { cols: 40, rows: 10, slot: 0, server: 'main' });
  assert.deepStrictEqual(s.start('dev-a', a, { cols: 50, rows: 12 }), { cols: 50, rows: 12, slot: 0, server: 'main' }, 'again: a resize, not a second btop');
  assert.strictEqual(spawned.length, 1);
  assert.deepStrictEqual([spawned[0].size.cols, spawned[0].size.rows], [50, 12]);
  assert.deepStrictEqual(s.start('dev-b', sink(), { cols: 9999, rows: 1 }, { slot: 7 }), { cols: B.MAX.cols, rows: B.MIN.rows, slot: 0, server: 'main' },
    'sizes kept in bounds, an unknown slot is 0');
  s.start('dev-b', sink(), { cols: 40, rows: 10 }, { slot: 1, server: 'web' });
  s.start('dev-d', sink(), { cols: 40, rows: 10 }, { slot: 1 });
  assert.throws(() => s.start('dev-c', sink(), { cols: 80, rows: 24 }), /다른 기기/);
  assert.strictEqual(s.count, B.MAX_STREAMS);
  assert.strictEqual(B.MAX_STREAMS, 4);
  assert.ok(s.stop('dev-d'));
  assert.ok(s.stop('dev-b', undefined, 1));
  assert.ok(!spawned[1].killed && spawned[2].killed, 'stop per slot');
  assert.strictEqual(s.count, 2);

  for (let i = 0; i < 20; i++) spawned[0].emit('data', `\x1b[1;1Htick ${i}`);
  await until(() => a.got.length >= 1);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(a.got.length <= 3, `throttled: ${a.got.length} frames for 20 writes`);
  assert.ok(a.got[0].full && a.got[0].lines.length === 12, 'the first frame holds every row');
  assert.ok(a.got.every((f) => f.cols === 50 && f.rows === 12 && f.slot === 0));

  spawned[1].emit('exit', { exitCode: 255 });
  assert.strictEqual(s.count, 1, 'btop ended: the stream is gone and the slot free');
  assert.ok(s.stop('dev-a'));
  assert.ok(spawned[0].killed);
  assert.strictEqual(s.count, 0);
  assert.ok(!a.got.some((f) => f.end), 'a stream stopped from here sends no end');
  const c = sink();
  s.start('dev-c', c, { cols: 30, rows: 6 }, { slot: 1 });
  spawned.at(-1).emit('exit', { exitCode: 255 });
  assert.deepStrictEqual(c.got.pop(), { t: 'btop', slot: 1, end: true, code: 255 });
});

test('BtopStreams: a device\'s two slots run apart, each on its server; another server replaces the slot\'s btop', async () => {
  const spawned = [];
  const s = new B.BtopStreams({ spawn: fakePty(spawned), interval: 10 });
  const a = sink();
  s.start('d', a, { cols: 30, rows: 6 }, { slot: 0, server: 'main' });
  s.start('d', a, { cols: 40, rows: 8 }, { slot: 1, server: 'ssh:x' });
  assert.deepStrictEqual(spawned.map((p) => p.size.server), ['main', 'ssh:x']);
  spawned[1].emit('data', 'one');
  await until(() => a.got.some((f) => f.slot === 1));
  const f = a.got.find((x) => x.slot === 1);
  assert.deepStrictEqual([f.cols, f.rows], [40, 8], 'the frame carries its slot and size');
  assert.ok(!a.got.some((x) => x.slot === 0), 'slot 0 sent nothing yet');
  const r = s.start('d', a, { cols: 40, rows: 8 }, { slot: 1, server: 'web' });
  assert.deepStrictEqual(r, { cols: 40, rows: 8, slot: 1, server: 'web' });
  assert.ok(spawned[1].killed && !spawned[0].killed);
  assert.strictEqual(s.count, 2);
  assert.strictEqual(s.stop('d', undefined, 1, 'ssh:x'), false, 'a late stop for the server just left keeps the new one');
  assert.strictEqual(s.count, 2);
  assert.ok(s.stop('d', undefined, 1, 'web'));
  assert.strictEqual(s.count, 1);
  assert.ok(s.stop('d'), 'without a slot: both');
  assert.strictEqual(s.count, 0);
  assert.throws(() => new B.BtopStreams({ spawn: () => { throw new Error('no server'); } }).start('d', a, { cols: 30, rows: 6 }), /no server/);
});

test('BtopStreams: a socket that is not the stream\'s does not stop it; stopAll', () => {
  const spawned = [];
  const s = new B.BtopStreams({ spawn: fakePty(spawned) });
  const old = sink();
  const now = sink();
  s.start('d', old, { cols: 40, rows: 10 });
  s.start('d', now, { cols: 40, rows: 10 }); // the device reconnected: the new socket takes the stream over
  assert.strictEqual(s.stop('d', old), false);
  assert.strictEqual(s.count, 1);
  s.start('e', sink(), { cols: 40, rows: 10 });
  s.stopAll();
  assert.strictEqual(s.count, 0);
  assert.ok(spawned.every((p) => p.killed));
});
