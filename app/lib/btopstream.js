// 모니터 (the Android app as a desk monitor): btop on a server, drawn on a tablet. The phone link (lib/phone.js) starts
// up to two streams per device, one per slot ('btop' { cols, rows, slot, server }); this PC runs btop over ssh in a pty
// of that size on that server (main.js gives the spawn: the btop window's own ssh and btop command for that server),
// feeds it into a headless xterm, and sends the screen as rows
// of coloured runs, at most one frame per INTERVAL ms, only the rows that changed since the last frame sent (the first
// frame and the one after a resize hold every row). The device sends nothing to btop: view only.
//
// A frame: { t: 'btop', slot, cols, rows, full?, fg?, bg?, lines: [[y, runs], ...] }; runs: [[text, fg, bg, attr], ...] with
// fg/bg '#rrggbb' or null (the default colours, fg and bg, sent with a full frame), attr 1 bold, 2 dim, 4 underline
// (omitted when 0). Inverse is already applied. A wide character's text is followed by no filler cell, so a run's
// columns are its characters plus one more per wide one. When btop ends (ssh dropped, q): { t: 'btop', slot, end: true, code }.
// lib/phone.js sends these as binary messages, zlib-deflated.
'use strict';

const INTERVAL = 100; // ms between frames (btop at 100 ms updates no faster)
const MAX_STREAMS = 4; // over all devices
const SLOTS = 2; // per device
const BACKLOG = 256 * 1024; // bytes waiting on a socket: frames wait (the rows stay owed) until it drains
const MIN = { cols: 20, rows: 5 };
const MAX = { cols: 300, rows: 120 };

// Windows Terminal's Campbell scheme: the 16 colours btop's palette entries resolve to.
const ANSI16 = ['#0c0c0c', '#c50f1f', '#13a10e', '#c19c00', '#0037da', '#881798', '#3a96dd', '#cccccc',
  '#767676', '#e74856', '#16c60c', '#f9f1a5', '#3b78ff', '#b4009e', '#61d6d6', '#f2f2f2'];
const DEFAULT_FG = '#cccccc';
const DEFAULT_BG = '#0c0c0c';
const hex2 = (n) => n.toString(16).padStart(2, '0');
const rgb = (r, g, b) => `#${hex2(r)}${hex2(g)}${hex2(b)}`;
// The xterm 256-colour palette entry n as #rrggbb.
function palette(n) {
  if (n < 16) return ANSI16[n];
  if (n < 232) {
    const v = [0, 95, 135, 175, 215, 255];
    const i = n - 16;
    return rgb(v[Math.floor(i / 36)], v[Math.floor(i / 6) % 6], v[i % 6]);
  }
  const g = 8 + (n - 232) * 10;
  return rgb(g, g, g);
}
function colour(rgbMode, paletteMode, value) {
  if (rgbMode) return rgb((value >> 16) & 255, (value >> 8) & 255, value & 255);
  if (paletteMode) return palette(value & 255);
  return null;
}

// One buffer line as runs of the same look.
function lineRuns(line, cols, cell) {
  const runs = [];
  let cur = null;
  for (let x = 0; x < cols; x++) {
    const c = line ? line.getCell(x, cell) : null;
    if (c && c.getWidth() === 0) continue; // the right half of a wide character
    let text = ' ';
    let fg = null;
    let bg = null;
    let attr = 0;
    if (c) {
      text = c.isInvisible() ? ' ' : (c.getChars() || ' ');
      fg = colour(c.isFgRGB(), c.isFgPalette(), c.getFgColor());
      bg = colour(c.isBgRGB(), c.isBgPalette(), c.getBgColor());
      // Bold with a palette colour 0-7 is drawn bright, as xterm.js does by default.
      if (c.isBold() && c.isFgPalette() && c.getFgColor() < 8) fg = ANSI16[c.getFgColor() + 8];
      if (c.isInverse()) [fg, bg] = [bg || DEFAULT_BG, fg || DEFAULT_FG];
      attr = (c.isBold() ? 1 : 0) | (c.isDim() ? 2 : 0) | (c.isUnderline() ? 4 : 0);
    }
    if (cur && cur[1] === fg && cur[2] === bg && cur[3] === attr) cur[0] += text;
    else { cur = [text, fg, bg, attr]; runs.push(cur); }
  }
  return runs.map((r) => (r[3] ? r : r.slice(0, 3)));
}

// The screen's rows (the visible part of the active buffer) as runs.
function screenRows(term) {
  const buf = term.buffer.active;
  const cell = buf.getNullCell();
  const out = [];
  for (let y = 0; y < term.rows; y++) out.push(lineRuns(buf.getLine(buf.baseY + y), term.cols, cell));
  return out;
}

// The frame for what changed since `sent` (the rows' JSON as last sent, or null: everything). Updates `sent`.
// -> the frame, or null when nothing changed.
function frame(term, sent, full) {
  const rows = screenRows(term);
  const lines = [];
  rows.forEach((runs, y) => {
    const j = JSON.stringify(runs);
    if (!full && sent[y] === j) return;
    sent[y] = j;
    lines.push([y, runs]);
  });
  sent.length = rows.length;
  if (!full && !lines.length) return null;
  return { t: 'btop', cols: term.cols, rows: term.rows, ...(full ? { full: true, fg: DEFAULT_FG, bg: DEFAULT_BG } : {}), lines };
}

const size = (n, k) => Math.max(MIN[k], Math.min(MAX[k], Number.isInteger(n) ? n : MIN[k]));

const slotOf = (n) => (Number.isInteger(n) && n >= 0 && n < SLOTS ? n : 0);

// opts: { spawn({ cols, rows, server }) -> pty ({ onData(cb), onExit(cb), resize(c, r), kill() }), log(line), max,
//   interval, Terminal (tests) }. Streams are keyed by device and slot; a sink is { send(text), backlog() -> bytes waiting }.
class BtopStreams {
  constructor(opts) {
    this.o = opts;
    this.max = opts.max || MAX_STREAMS;
    this.interval = opts.interval ?? INTERVAL;
    this.streams = new Map(); // 'device#slot' -> { key, device, slot, server, sink, pty, term, sent, full, timer, last }
  }

  get count() { return this.streams.size; }

  // Starts the device's stream in that slot (0 or 1) on that server at that size, or resizes the one it has there (a
  // sink of a newer socket takes it over; another server replaces it). -> { cols, rows, slot, server }; throws when MAX
  // streams already run.
  start(device, sink, want, { slot, server = 'main' } = {}) {
    const cols = size(want && want.cols, 'cols');
    const rows = size(want && want.rows, 'rows');
    const at = slotOf(slot);
    const key = `${device}#${at}`;
    let s = this.streams.get(key);
    if (s && s.server !== server) { this.stopKey(key); s = null; }
    if (s) {
      s.sink = sink;
      if (s.term.cols !== cols || s.term.rows !== rows) {
        try { s.pty.resize(cols, rows); } catch { /* exiting */ }
        s.term.resize(cols, rows);
      }
      s.full = true;
      this.schedule(s);
      return { cols, rows, slot: at, server };
    }
    if (this.streams.size >= this.max) throw new Error('서버 모니터를 이미 다른 기기에서 여럿 보고 있습니다');
    const Terminal = this.o.Terminal || require('@xterm/headless').Terminal;
    const term = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
    let pty;
    try { pty = this.o.spawn({ cols, rows, server }); } catch (err) { term.dispose(); throw err; }
    const st = { key, device, slot: at, server, sink, pty, term, sent: [], full: true, timer: null, last: 0 };
    this.streams.set(key, st);
    pty.onData((d) => { if (this.streams.get(key) === st) term.write(d, () => this.schedule(st)); });
    pty.onExit(({ exitCode } = {}) => {
      if (this.streams.get(key) !== st) return;
      this.drop(key);
      st.sink.send(JSON.stringify({ t: 'btop', slot: at, end: true, code: exitCode ?? null }));
    });
    this.log(`btop stream started for ${device} slot ${at} on ${server} (${cols}x${rows})`);
    return { cols, rows, slot: at, server };
  }

  // The next frame, at most one per interval.
  schedule(st) {
    if (st.timer || this.streams.get(st.key) !== st) return;
    st.timer = setTimeout(() => { st.timer = null; this.flush(st); }, Math.max(0, st.last + this.interval - Date.now()));
  }

  flush(st) {
    if (this.streams.get(st.key) !== st) return;
    if (st.sink.backlog() > BACKLOG) { st.timer = setTimeout(() => { st.timer = null; this.flush(st); }, this.interval); return; }
    const f = frame(st.term, st.sent, st.full);
    st.full = false;
    st.last = Date.now();
    if (f) st.sink.send(JSON.stringify({ slot: st.slot, ...f }));
  }

  // Stops the device's streams (with a slot: only that one; with a server too: only while that slot is still on that
  // server, so a late stop for the server just left does not end the one just picked); with a sink, only those that
  // still send there (a closing old socket). -> whether one stopped
  stop(device, sink, slot, server) {
    let any = false;
    for (const st of [...this.streams.values()]) {
      if (st.device !== device || (slot !== undefined && st.slot !== slot) || (sink && st.sink !== sink)) continue;
      if (server !== undefined && st.server !== server) continue;
      this.stopKey(st.key);
      any = true;
    }
    return any;
  }

  stopKey(key) {
    const st = this.streams.get(key);
    if (!st) return;
    this.drop(key);
    try { st.pty.kill(); } catch { /* gone */ }
    this.log(`btop stream stopped for ${st.device} slot ${st.slot}`);
  }

  stopAll() { for (const k of [...this.streams.keys()]) this.stopKey(k); }

  drop(key) {
    const st = this.streams.get(key);
    if (!st) return;
    this.streams.delete(key);
    clearTimeout(st.timer);
    try { st.term.dispose(); } catch { /* fine */ }
  }

  log(line) { if (this.o.log) this.o.log(line); }
}

module.exports = { BtopStreams, frame, lineRuns, screenRows, palette, DEFAULT_FG, DEFAULT_BG, INTERVAL, MAX_STREAMS, SLOTS, MIN, MAX };
