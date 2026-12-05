// Helpers shared by the main window (renderer.js) and the MD editor's own window (docs-window.js).
'use strict';

// The day of the week in the screen language (renderer/i18n.js WA_LANG; Korean in tests).
function weekday(d) {
  const en = typeof WA_LANG !== 'undefined' && WA_LANG === 'en';
  return (en ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] : ['일', '월', '화', '수', '목', '금', '토'])[d.getDay()];
}

// Text people, agents or servers wrote (names, titles, messages, output): an English screen (i18n.js)
// leaves it as is, so a project called 배포 is not shown as "Deploy".
function keepText(node) { if (node && node.setAttribute) node.setAttribute('translate', 'no'); return node; }

// macOS from the page's side (navigator.platform is 'MacIntel' on every Mac, Apple Silicon too).
function isMacPlatform(navPlatform) { return /^Mac/.test(String(navPlatform || '')); }
const IS_MAC = typeof navigator !== 'undefined' && isMacPlatform(navigator.platform);

// The app's own shortcut modifier held alone: Cmd on a Mac (its Ctrl keys go to the terminal, as in
// Terminal.app), Ctrl elsewhere. Shift is left to the caller.
function appMod(e, mac = IS_MAC) {
  return mac ? !!e.metaKey && !e.ctrlKey && !e.altKey : !!e.ctrlKey && !e.altKey && !e.metaKey;
}

// Features only a Windows PC has (main.js refuses them elsewhere): the external mstsc window and the
// MobaXterm import. And where ssh keeps its keys, as people know it on this OS.
const IS_WINDOWS = typeof navigator !== 'undefined' && /^Win/.test(String(navigator.platform || ''));
const SSH_DIR = IS_WINDOWS ? '%USERPROFILE%\\.ssh\\' : '~/.ssh/';

// A shortcut's name for people: 'Shift+M' -> 'Ctrl+Shift+M', or '⇧⌘M' on a Mac (its own order, no plus).
function keyLabel(rest, mac = IS_MAC) {
  if (!mac) return `Ctrl+${rest}`;
  return rest.startsWith('Shift+') ? `⇧⌘${rest.slice(6)}` : `⌘${rest}`;
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage blocked */ }
}

function load(key, fallback) {
  try { const v = JSON.parse(localStorage.getItem(key)); return v == null ? fallback : v; } catch { return fallback; }
}

const errText = (err) => String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

const fmtTime = (ms) => { const d = new Date(ms); const two = (x) => String(x).padStart(2, '0'); return `${d.getMonth() + 1}/${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}`; };

// A right click on a terminal is the app's (paste, or copy with a selection): its mousedown and mouseup never
// reach xterm.js, whose mouse reporting would send them on (tmux with mouse on opens its pane menu, and the
// paste then types into that menu, where X kills the pane). contextmenu still fires; other buttons pass.
const isAppMouse = (e) => (e.type === 'mousedown' || e.type === 'mouseup') && e.button === 2;

// A plain left press on a terminal whose program asked for mouse reports (tmux with mouse on, an agent's full-screen
// mode) may be held back until it turns out a click or a drag (renderer.js setupDragSelect): the program's own
// selection breaks off when it redraws (a spinner, streamed text), so work-all selects instead. Other buttons, a press
// with a modifier (Shift+drag: xterm's own selection), and terminals without mouse reports go on as before.
const holdsPress = (e, tracking) => !!tracking && e.type === 'mousedown' && e.button === 0 && !(e.shiftKey || e.ctrlKey || e.altKey || e.metaKey);

// Whether the pointer held down at `start` ({ x, y }, client px) has moved far enough at `now` to be a drag: `px`
// either way. Less stays a click, as the '!' command links count one (links.js setupBangLinks, more than 3 px).
const dragStarts = (start, now, px = 4) => Math.max(Math.abs(now.x - start.x), Math.abs(now.y - start.y)) >= px;

// The pane of a tmux window holding cell x, y of its terminal (0-based; layout as lib/remote.js parsePaneLayout gives
// it, rows counted from the terminal's top), or null: a border, the status line, no layout.
const paneAt = (layout, x, y) => (layout && layout.panes.find((p) => x >= p.left && x < p.left + p.width && y >= p.top && y < p.top + p.height)) || null;

// What a drag from cell a to cell b ({ x, y }) selects in pane p, read on like tmux's copy mode but kept inside the
// pane: [{ y, x0, x1 }], x1 exclusive. b (and a) are held to the pane's edges; the first row runs from a to the
// pane's right edge, the rows between are whole, the last runs from the left edge to b. Either direction.
function paneSpans(p, a, b) {
  const right = p.left + p.width - 1;
  const bottom = p.top + p.height - 1;
  const hold = (q) => ({ x: Math.min(Math.max(q.x, p.left), right), y: Math.min(Math.max(q.y, p.top), bottom) });
  let s = hold(a);
  let e = hold(b);
  if (e.y < s.y || (e.y === s.y && e.x < s.x)) [s, e] = [e, s];
  if (s.y === e.y) return [{ y: s.y, x0: s.x, x1: e.x + 1 }];
  const out = [{ y: s.y, x0: s.x, x1: right + 1 }];
  for (let y = s.y + 1; y < e.y; y++) out.push({ y, x0: p.left, x1: right + 1 });
  out.push({ y: e.y, x0: p.left, x1: e.x + 1 });
  return out;
}

// The text of paneSpans' spans: read(y, x0, x1) gives that part of a row; trailing spaces go, rows join with \n.
const spansText = (spans, read) => spans.map((s) => read(s.y, s.x0, s.x1).replace(/\s+$/, '')).join('\n');

// How far the text of a pane moved up between two reads of its rows (strings, top row first): the k for which
// now[i] === prev[i + k] holds for most rows, negative when it moved down. The bottom `skip` rows are left out (an
// agent redraws its input box, status and spinner there), and only rows found once in `prev` vote: blank rows and
// repeated ones (rules, separators) would match at a wrong k. A k needs 3 votes and half of the rows it compares.
// 0 when nothing changed or no move matches better than none; null when it is lost (a full redraw, a jump too big
// to overlap, /clear), since a guess would move a selection onto other text.
function rowsShift(prev, now, skip = 0) {
  const n = Math.min(prev.length, now.length) - skip;
  if (n <= 0) return 0;
  let same = true;
  for (let i = 0; i < n && same; i++) same = prev[i] === now[i];
  if (same) return 0;
  const count = new Map();
  for (let i = 0; i < n; i++) if (prev[i].trim()) count.set(prev[i], (count.get(prev[i]) || 0) + 1);
  let best = null;
  let bestScore = 0;
  for (let k = 1 - n; k < n; k++) {
    let score = 0;
    let seen = 0;
    for (let i = Math.max(0, -k); i < n && i + k < n; i++) {
      if (!now[i].trim() || count.get(now[i]) > 1) continue;
      seen++;
      if (now[i] === prev[i + k]) score++;
    }
    if (score < 3 || score * 2 < seen) continue;
    if (score > bestScore || (score === bestScore && Math.abs(k) < Math.abs(best))) { best = k; bestScore = score; }
  }
  return best;
}

// A selection that follows the text: rows are numbered v (virtual), the pane's top screen row being v = off, so a
// row keeps its number as the text scrolls. virtualSpans: paneSpans' spans between cells a and b ({ x, v }), the
// columns held to pane p, the rows not (y = v). virtualText: their text, rowAt(v) giving a row's cells across the
// pane's columns ('' after a wide character), or null for a row never read.
function virtualSpans(p, a, b) {
  const top = Math.min(a.v, b.v);
  return paneSpans({ left: p.left, width: p.width, top, height: Math.abs(a.v - b.v) + 1 }, { x: a.x, y: a.v }, { x: b.x, y: b.v });
}
const virtualText = (p, a, b, rowAt) => spansText(virtualSpans(p, a, b), (v, x0, x1) => (rowAt(v) || []).slice(x0 - p.left, x1 - p.left).join(''));

// The MouseEvent init of a press replayed from the held one `e`, at its point and with its click count (detail:
// xterm selects a word on 2 and a row on 3, and needs 1 to start a selection at all); `over` replaces fields.
function pressInit(e, over = {}) {
  const init = { bubbles: true, cancelable: true, composed: true, view: e.view, detail: e.detail };
  for (const k of ['screenX', 'screenY', 'clientX', 'clientY', 'button', 'buttons', 'ctrlKey', 'shiftKey', 'altKey', 'metaKey']) init[k] = e[k];
  return Object.assign(init, over);
}

// Where the text being composed with an IME (한글) goes in a terminal: on the cursor cell as drawn, relative to
// the terminal's screen element; null without a drawn cursor (the cursor is hidden), which leaves xterm's own
// placement. Rects as getBoundingClientRect gives them.
function compositionAt(cursorRect, screenRect) {
  if (!cursorRect || !screenRect || !(cursorRect.width > 0 && cursorRect.height > 0)) return null;
  return { left: Math.round(cursorRect.left - screenRect.left), top: Math.round(cursorRect.top - screenRect.top), height: Math.round(cursorRect.height) };
}

// Where a terminal's cursor rests: `read()` (the parser's cursor, null when there is none to read) once no output
// has been written for `ms`, since a program redrawing a status row (an agent's spinner) moves the cursor there
// and back within one burst of output, and that burst may reach the terminal in several chunks. `wrote()` goes
// on every write; `at()` is the last non-null read, or null before the first; `settled()` runs after each read.
// The timers are called as plain functions (a browser's setTimeout called as a method of another object throws
// "Illegal invocation").
function cursorRest(read, settled, ms = 50, timers = { set: (f, t) => setTimeout(f, t), clear: (id) => clearTimeout(id) }) {
  let at = null;
  let timer = null;
  return {
    wrote() {
      timers.clear(timer);
      timer = timers.set(() => { timer = null; const r = read(); if (r != null) at = r; settled(); }, ms);
    },
    at: () => at,
  };
}

// The IME preview's resting place, read once output has settled: the parser's cursor cell `cur` ({ x, y },
// viewport row) with the box the cursor is drawn in there (compositionAt's), since the drawn cell is where the
// PC shows it (glyph widths can differ from x * cell width). Null when no cursor is drawn on that row: it is
// hidden (a full-screen program), and the preview is not pinned anywhere. `drawn` is { at, row } or null.
function restPlace(cur, drawn) {
  if (!cur || !drawn || !drawn.at || drawn.row !== cur.y) return null;
  return { x: cur.x, y: cur.y, at: drawn.at };
}

// Whether a resting place read at a pause in output (restPlace's, null for none) replaces the current one `cur`.
// Over a slow link a pause can fall in the middle of a redraw (one late chunk), leaving the cursor anywhere, so
// a place other than the current one is taken only when the next pause finds it again (`pending`, the one read
// before; undefined for none), after a long pause (`sure`), or when there is no current one.
// -> { rest, pending }
function restUpdate(cur, pending, next, sure) {
  const same = (a, b) => (a && b ? a.x === b.x && a.y === b.y : a === b);
  if (sure || !cur || same(next, cur) || (pending !== undefined && same(next, pending))) return { rest: next, pending: undefined };
  return { rest: cur, pending: next };
}

// Terminal cells a character of the text being composed takes, as xterm 5.5 counts them (its default Unicode 6
// widths): 2 for East Asian wide ones (한글 syllables, CJK, full-width forms), 0 for combining marks (jamo vowels and
// finals of decomposed 한글, variation selectors, zero-width joiners), else 1 (emoji too). The text already on a
// row is read from xterm's own cells instead.
function charCells(ch) {
  const c = ch.codePointAt(0);
  if (c < 0x20 || (c >= 0x7f && c < 0xa0)) return 0;
  if ((c >= 0x0300 && c <= 0x036f) || (c >= 0x1160 && c <= 0x11ff) || (c >= 0x200b && c <= 0x200f)
    || (c >= 0x20d0 && c <= 0x20ff) || (c >= 0xfe00 && c <= 0xfe0f) || (c >= 0xfe20 && c <= 0xfe2f)
    || (c >= 0xe0100 && c <= 0xe01ef)) return 0;
  return (c >= 0x1100 && c <= 0x115f) || c === 0x2329 || c === 0x232a || (c >= 0x2e80 && c <= 0xa4cf && c !== 0x303f)
    || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe10 && c <= 0xfe19)
    || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6)
    || (c >= 0x20000 && c <= 0x2fffd) || (c >= 0x30000 && c <= 0x3fffd) ? 2 : 1;
}

// `text` as [character, cells] pairs, at most `max` cells in all (a wide character that would not fit is left
// out). Zero-width characters join the character before them.
function cellChars(text, max = Infinity) {
  const out = [];
  let used = 0;
  for (const ch of text) {
    const w = charCells(ch);
    if (w === 0) { if (out.length) out[out.length - 1][0] += ch; continue; }
    if (used + w > max) break;
    out.push([ch, w]);
    used += w;
  }
  return out;
}

// The text of a pane's row after the caret, from xterm's cells ([chars, width] from the caret on, width-0 cells
// left out, '' for a blank cell): up to a tmux pane border (box-drawing characters, so a split's other pane is
// never taken in) and up to the first run of 2+ blank cells, trailing blanks dropped. `room` is the cells from
// the caret to that border (or the row's end). -> { tail: [ch, cells][], room }
function paneTail(cells) {
  const isBorder = (ch) => { const c = ch.codePointAt(0); return c >= 0x2500 && c <= 0x257f; };
  let room = cells.reduce((n, [, w]) => n + w, 0); // cells, not entries: a wide char is one entry of 2
  for (let i = 0; i < cells.length; i++) if (cells[i][0] && isBorder(cells[i][0])) { room = cells.slice(0, i).reduce((n, [, w]) => n + w, 0); cells = cells.slice(0, i); break; }
  const tail = [];
  for (let i = 0; i < cells.length; i++) {
    const blank = !cells[i][0] || cells[i][0] === ' ';
    if (blank && i + 1 < cells.length && (!cells[i + 1][0] || cells[i + 1][0] === ' ')) break;
    tail.push([blank ? ' ' : cells[i][0], cells[i][1]]);
  }
  while (tail.length && tail[tail.length - 1][0] === ' ') tail.pop();
  return { tail, room };
}

// Where the cursor should land when the program echoes what the user typed: each piece of text sent puts one
// more place `cells` further along the row than the last one expected (or than `from`, the resting cell), so a
// render showing the cursor there can be trusted at once instead of waiting for output to settle. Each place
// keeps the text `d` that leads to it (echoPending). Control input (Enter, arrows, Backspace...) moves it in ways
// not known here: nothing is expected then. -> the new list
function echoAhead(list, from, data) {
  if (!from || !data || /[\x00-\x1f\x7f]/.test(data)) return [];
  const last = list.length ? list[list.length - 1] : from;
  const cells = cellChars(data).reduce((n, [, w]) => n + w, 0);
  return [...list, { x: last.x + cells, y: last.y, d: data }].slice(-8);
}

// The expected place `cur` (the parser's cursor cell) is at, or -1: `list.slice(i + 1)` is what is still to come.
const echoAt = (list, cur) => (cur ? list.findIndex((e) => e.x === cur.x && e.y === cur.y) : -1);

// The text typed after the resting cell `rest` whose echo has not come yet (echoAhead's `list`), which the IME
// preview shows before the composed text: a Korean IME commits a syllable as the next one starts, and over ssh
// its echo comes a round trip later, so until then the new syllable would sit where the last one goes. '' when
// the list does not follow on from `rest` along its row (another row, a place dropped from the list).
function echoPending(list, rest) {
  if (!rest || !list || !list.length) return '';
  let x = rest.x;
  let out = '';
  for (const e of list) {
    if (e.y !== rest.y || e.x !== x + cellChars(e.d || '').reduce((n, [, w]) => n + w, 0)) return '';
    x = e.x;
    out += e.d;
  }
  return out;
}

// What the IME preview shows from the resting cell on: `ahead` (echoPending's, text typed but not echoed yet),
// the text being composed, then `tail` (paneTail's, the pane row's text after the caret) moved right by both and
// cut where the pane ends (`room`: cells from the caret to there), so the text after the caret stays visible
// instead of hidden under the preview. `ahead` is left out when it and the composed text do not fit before the
// pane's end (the echo wraps to the next row, where the preview is not). -> { ahead, text, tail }, each
// [ch, cells][]
function compositionCells(text, tail, room, ahead = '') {
  const t = cellChars(text);
  const sum = (list) => list.reduce((n, [, w]) => n + w, 0);
  let a = cellChars(ahead);
  if (a.length && sum(a) + sum(t) > room) a = [];
  let left = room - sum(a) - sum(t);
  const out = [];
  for (const [ch, w] of tail || []) { if (w > left) break; out.push([ch, w]); left -= w; }
  return { ahead: a, text: t, tail: out };
}

// The agents of a tmux window (tree window.agents, lib/agents.js): which login and config folder each uses.
const agentLogin = (a) => (a.login === 'none' ? '로그인 안 됨' : a.login === 'unknown' ? '로그인 알 수 없음' : a.login);
const agentFolder = (a) => a.folder || '홈 밖 폴더';
// Agents of the same kind, folder and login (in several panes) as one { kind, folder, login, count }, in the
// order first seen: the tooltip lists each once.
function agentGroups(agents) {
  const out = [];
  for (const a of agents || []) {
    const g = out.find((x) => x.kind === a.kind && x.folder === a.folder && x.login === a.login);
    if (g) g.count++;
    else out.push({ kind: a.kind, folder: a.folder, login: a.login, count: 1 });
  }
  return out;
}
const agentKind = (g) => (g.count > 1 ? `${g.kind} ×${g.count}` : g.kind);
// Tooltip lines: "claude · user@example.com (.claude-2)", "claude ×3 · ..." for three alike.
const agentTitles = (agents) => agentGroups(agents).map((g) => `${agentKind(g)} · ${agentLogin(g)} (${agentFolder(g)})`);
// One colour per state, the same on the phone (user, 2026-12-02: the colours had stopped telling them apart):
// yellow = an agent asks (a question or permission prompt, or an older hook that does not say) and nobody answered
// (응답 대기; pulsing once seen, a halo while its notice is unread), red = its last turn just ended (작업 종료),
// green = an agent is at work (its session record: busy, or a background shell; an agent without one, such as
// Codex, counts while it runs; it ripples), a green ring = an agent open but idle, grey = no agent (a shell).
// A Claude pane asks by its screen as well: a menu open there (a permission prompt, an AskUserQuestion form or its
// review screen; `menu`, lib/hub.js readMenus), which no hook may have told; before its screen is read, its session
// record saying 'waiting'. A record saying busy wins over a menu read before it.
const paneAsks = (a) => !!a && a.status !== 'busy' && (a.menu != null ? !!a.menu : a.status === 'waiting');
// The hook's question is over once its pane went back to work after it (answered at the PC: no hook says so until the
// turn ends): that pane's record says busy since a time later than the question, and its screen shows no menu.
function hookAsks(w) {
  const aw = w && w.awaiting;
  if (!aw || aw.event === 'stop') return false;
  const agents = (w.agents || []);
  const a = agents.find((x) => x.pane && x.pane === aw.pane) || (agents.length === 1 ? agents[0] : null);
  return !(a && a.status === 'busy' && !a.menu && (a.statusAt || 0) > (aw.at || 0));
}
const askingOf = (w) => !!(w && (hookAsks(w) || (w.agents || []).some(paneAsks)));
// A window's wait as 주의 표시 (the cell ring, Ctrl+Shift+U) and the phone read it, one rule with the sidebar: the
// hook's question; else the first pane that asks (paneAsks) as a question of that pane, at: since its menu showed or
// its record changed (0: not known); else the hook's turn end, or null.
function askOf(w) {
  const aw = (w && w.awaiting) || null;
  if (aw && aw.event !== 'stop' && hookAsks(w)) return aw;
  const a = ((w && w.agents) || []).find(paneAsks);
  if (a) return { app: a.kind === 'codex' ? 'Codex' : 'Claude', event: 'prompt', at: a.menuAt || a.statusAt || (aw && aw.at) || 0, pane: a.pane || null };
  return aw && aw.event === 'stop' ? aw : null;
}
const finishedOf = (w) => !!(w && (w.done || (w.awaiting && w.awaiting.event === 'stop')));
const workingOf = (w) => {
  const known = ((w && w.agents) || []).filter((a) => a.status);
  return known.length ? known.some((a) => a.status === 'busy' || a.status === 'shell') : !!(w && (w.claude || w.codex));
};
const agentOpenOf = (w) => !!(w && (w.claude || w.codex || (w.agents || []).length));
// A window row's (and tab's) dot: 'wait' (an unread question notice), 'attn', 'done', 'claude', 'open' or '' (a shell).
const winState = (w) => (w && w.waiting ? 'wait' : askingOf(w) ? 'attn' : finishedOf(w) ? 'done' : workingOf(w) ? 'claude' : agentOpenOf(w) ? 'open' : '');

// A window running several agents (split panes): a sidebar row each, as on the phone, numbered per kind ('Claude 1',
// 'Claude 2', 'Codex 1'; num), labelled by the name the person gave the pane where there is one (이 AI 이름 바꾸기). state, the dot: 'attn' while that pane is the one asking (awaiting.pane) or shows a menu (paneAsks), 'done' when its
// turn just ended there, 'claude' while its session record says it works (busy, a background shell), else 'open'.
// [] for a window with one agent or none: its own row says it all.
function agentPaneRows(w) {
  const agents = (w && w.agents) || [];
  if (agents.length < 2) return [];
  const aw = w.awaiting;
  const n = { Claude: 0, Codex: 0 };
  return agents.map((a) => {
    const kind = a.kind === 'codex' ? 'Codex' : 'Claude';
    const mine = !!aw && aw.pane === a.pane;
    const state = (mine && aw.event !== 'stop') || paneAsks(a) ? 'attn' : mine ? 'done' : a.status === 'busy' || a.status === 'shell' ? 'claude' : 'open';
    const num = `${kind} ${++n[kind]}`; // counted for every pane, so the unnamed ones keep their numbers
    return { pane: a.pane, label: a.name || num, num, state, title: agentTitles([a])[0] };
  });
}
// The 사용량 card to mark for the pane the user is looking at: the registered agent (an entry of the registry,
// { id, kind, server, dir }) on the main server whose kind and config folder are those of the agent in the
// active pane of tab's window (w, the tree window). dir as the card has it: empty for ~/.claude / ~/.codex.
// Its id, or null: no window tab, no agent in that pane, its folder outside the home, or no such card.
function paneAgentCard(tab, w, registry, server) {
  if (!tab || tab.kind !== 'window' || !w || !w.activePane) return null;
  const a = (w.agents || []).find((x) => x.pane === w.activePane);
  if (!a || !a.folder) return null;
  const hit = (registry || []).find((g) => g.server === server && g.kind === a.kind && (g.dir || '.' + g.kind) === a.folder);
  return hit ? hit.id : null;
}

// What a click on a 사용량 card of the main server does in the focused cell's window: 'start' (its active pane
// is not an agent, so the card's agent starts there; the server checks for a shell prompt first), 'switch'
// (Agent 전환: a Claude card while that pane runs Claude on another account), 'noswitch' (Codex on another
// account: it cannot be switched), 'other' (the pane runs the other kind), 'same' (the pane's agent uses this
// card's account: markedId) or null (no tmux window chosen). Before the windows' logins are read (no agents
// yet) a window with one kind running counts as that kind.
function cardAction(tab, w, ag, markedId) {
  if (!tab || tab.kind !== 'window' || !w || !ag || ag.server !== 'main') return null;
  if (markedId && markedId === ag.id) return 'same';
  const a = (w.agents || []).find((x) => x.pane === w.activePane);
  let kind = a ? a.kind : null;
  if (!a && !(w.agents && w.agents.length) && (w.claude || w.codex)) kind = w.claude ? 'claude' : 'codex';
  if (!kind) return 'start';
  if (kind !== ag.kind) return 'other';
  return kind === 'claude' ? 'switch' : 'noswitch';
}

const localPart = (login) => login.slice(0, login.indexOf('@'));
// The local parts that stand for more than one e-mail among `agents` (every window's): hints spell those out.
function hintClashes(agents) {
  const by = new Map();
  for (const a of agents || []) {
    if (!a.login.includes('@')) continue;
    const l = localPart(a.login);
    if (!by.has(l)) by.set(l, new Set());
    by.get(l).add(a.login);
  }
  return new Set([...by].filter(([, v]) => v.size > 1).map(([l]) => l));
}
// The short hint on the window's row, so windows on different logins read apart: the e-mail's name part (the
// whole address when another login shares it, `clashes`), "API key", 미로그인, or else the folder.
function agentHint(agents, clashes) {
  const parts = [];
  for (const a of agents || []) {
    const h = a.login.includes('@') ? (clashes && clashes.has(localPart(a.login)) ? a.login : localPart(a.login))
      : a.login === 'API key' ? a.login : a.login === 'none' ? '미로그인' : a.folder || '?';
    if (!parts.includes(h)) parts.push(h);
  }
  return parts.join(', ');
}

// When a usage limit resets, as a clock time for the line under its bar (the PC's time zone): 오늘 15:30,
// 내일 03:00, else 11/9(월) 03:00. Empty without a time or once it has passed.
function resetClock(ms, now = Date.now()) {
  if (!ms || ms <= now) return '';
  const d = new Date(ms);
  const n = new Date(now);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(d) - day(n)) / 86400000);
  if (days === 0) return `오늘 ${hm}`;
  if (days === 1) return `내일 ${hm}`;
  return `${d.getMonth() + 1}/${d.getDate()}(${weekday(d)}) ${hm}`;
}

// A terminal asking for a secret it does not echo (ssh, sudo, su, passwd and PAM, ssh-keygen, git, mysql, psql,
// openssl), from `before`, the cursor row's text left of the cursor: a prompt word, then up to the ':' the cursor
// follows (spaces after it, and the '*' sudo's pwfeedback echoes). Only the pane's part (after the last tmux
// border │). A shell command line or an agent's input box ("$ ", "# ", "% ", "> ", "❯ ", "› ", "➜ ", "λ ", a
// powerline arrow) is no prompt: typing 비밀번호: there is just text; nor is an indented row (an agent's input
// on its second row, a YAML key in an editor): prompts start at the pane's left edge.
function secretPrompt(before) {
  const seg = String(before || '').split('│').pop();
  if (seg.length > 160 || /^\s{2}/.test(seg) || /[$#%>❯›➜λ\ue0b0\ue0b1](?:\s|$)/.test(seg)) return false;
  return /(?:password|passphrase|pass phrase|암호|비밀번호)[^\n]{0,100}?:[\s*]*$/i.test(seg);
}

// What a terminal gets for a key xterm would translate (keydown `e`), or null for text (the input event carries
// it) and keys left alone. appCursor: the program asked for application cursor keys (DECCKM). Only what a
// password prompt takes: no Alt / modifier combinations, function or paging keys.
function secretKey(e, appCursor = false) {
  if (e.altKey || e.metaKey) return null;
  if (e.ctrlKey) {
    if (!e.shiftKey && /^Key[A-Z]$/.test(e.code)) return String.fromCharCode(e.code.charCodeAt(3) - 64);
    return e.key === 'Backspace' ? '\x08' : null;
  }
  const arrow = { ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D', Home: 'H', End: 'F' }[e.key];
  if (arrow) return (appCursor ? '\x1bO' : '\x1b[') + arrow;
  const keys = { Enter: '\r', Backspace: '\x7f', Escape: '\x1b', Delete: '\x1b[3~' };
  if (e.key === 'Tab') return e.shiftKey ? '\x1b[Z' : '\t';
  return keys[e.key] ?? null;
}

// A yes/no question in the page, resolving true for yes. Not window.confirm: after Electron's native dialog
// the Windows IME stays off (한글 types nothing) until the window loses and regains focus. The first line is
// the title, the rest the text; Esc answers no. It lies above menus (a menu item may ask) and keeps the keys:
// Tab stays on its two buttons, a click beside it does not take the focus away. Focus goes back where it was,
// else fallback() runs. opts.safe: for a question that pops up by itself (a server certificate): the focus starts
// on the no button and Enter or Space do nothing for the first 600 ms, so keys typed for something else cannot
// answer yes. opts.signal: aborting it answers no and closes the question.
function askYesBox(text, yes = '확인', no = '취소', fallback = null, opts = {}) {
  const before = document.activeElement;
  const [title, ...rest] = String(text).split('\n');
  const back = el('div', 'modal-back');
  back.style.zIndex = '60'; // over .ctx-menu (50)
  const box = el('div', 'modal');
  box.appendChild(el('h2', null, title));
  const body = rest.join('\n').trim();
  if (body) box.appendChild(el('p', 'muted', body));
  const buttons = el('div', 'buttons');
  const ok = el('button', 'primary', yes);
  const cancel = el('button', null, no);
  buttons.append(ok, cancel);
  box.appendChild(buttons);
  back.appendChild(box);
  document.body.appendChild(back);
  (opts.safe ? cancel : ok).focus();
  if (opts.safe) {
    const opened = Date.now();
    const hold = (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && Date.now() - opened < 600) { e.preventDefault(); e.stopPropagation(); }
    };
    for (const type of ['keydown', 'keypress', 'keyup']) back.addEventListener(type, hold, true);
  }
  return new Promise((resolve) => {
    let over = false;
    const done = (v) => {
      if (over) return;
      over = true;
      back.remove();
      if (before && before.isConnected && before !== document.body) before.focus(); else if (fallback) fallback();
      resolve(v);
    };
    ok.addEventListener('click', () => done(true));
    cancel.addEventListener('click', () => done(false));
    if (opts.signal) { if (opts.signal.aborted) done(false); else opts.signal.addEventListener('abort', () => done(false), { once: true }); }
    back.addEventListener('mousedown', (e) => { if (e.target === back || !box.contains(e.target)) e.preventDefault(); });
    back.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); return; }
      if (e.key === 'Tab') { e.preventDefault(); (document.activeElement === ok ? cancel : ok).focus(); }
    });
  });
}

// Colours a sidebar entry may take (right click > 색상 변경): a project's row, a tmux session's with no folder too.
// Kept by id (not hex) in wa.listColors as { <project key>: id }, so a tuned shade reaches saved entries;
// all of them read on the sidebar's dark rows (#252526) and on the hover/active blues.
const LIST_COLORS = [
  { id: 'red', label: '빨강', hex: '#f48771' },
  { id: 'orange', label: '주황', hex: '#f0a35e' },
  { id: 'yellow', label: '노랑', hex: '#e5c07b' },
  { id: 'green', label: '초록', hex: '#89d185' },
  { id: 'teal', label: '청록', hex: '#4ec9b0' },
  { id: 'blue', label: '파랑', hex: '#75beff' },
  { id: 'purple', label: '보라', hex: '#c586c0' },
  { id: 'pink', label: '분홍', hex: '#f4a7c8' },
];

// The colour entry for `key` in a saved map, or null (none, or an id no longer in the list).
function listColor(map, key) {
  if (!map || typeof map !== 'object' || typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(map, key)) return null;
  return LIST_COLORS.find((c) => c.id === map[key]) || null;
}

// A new map with `key` set to colour `id`; an unknown id or null (기본 색상) drops the key. Entries with
// unknown ids or non-string values are left out, so a hand-edited or older store heals on the next change.
function setListColor(map, key, id) {
  const out = {};
  if (map && typeof map === 'object') {
    for (const [k, v] of Object.entries(map)) if (k !== key && LIST_COLORS.some((c) => c.id === v)) out[k] = v;
  }
  if (typeof key === 'string' && key && LIST_COLORS.some((c) => c.id === id)) out[key] = id;
  return out;
}

// Server account names (server/wa-account): a lowercase letter, then lowercase letters, digits and _ (2-32 in
// all); '.' is out also because tmux reads it as a window separator. accountName maps a company-style id to
// that form: lowercase, '.' and '-' become '_', anything from an '@' on is dropped (an e-mail). Used by the
// account request form and, for SSO, on preferred_username; the result may still break the rule (ACCOUNT_RE
// decides), it is never applied without the person seeing it.
const ACCOUNT_RE = /^[a-z][a-z0-9_]{1,31}$/;
function accountName(id) {
  return String(id == null ? '' : id).trim().replace(/@.*$/, '').toLowerCase().replace(/[.-]/g, '_');
}

// The saved-session tabs over the sidebar's session list (renderer.js renderSessions): SSH sessions and
// remote desktops each in a tab of their own, in an order dragged by hand (wa.sesTabOrder). sesTabOrder cleans
// a kept order: unknown or repeated kinds go, missing ones follow in the default order (SSH, then RDP).
// sesTabMove puts kind before or after target (after: dropped on the right half).
const SES_TABS = ['ssh', 'rdp'];
function sesTabOrder(saved) {
  const out = (Array.isArray(saved) ? saved : []).filter((k, i, a) => SES_TABS.includes(k) && a.indexOf(k) === i);
  return [...out, ...SES_TABS.filter((k) => !out.includes(k))];
}
function sesTabMove(order, kind, target, after) {
  const out = sesTabOrder(order).filter((k) => k !== kind);
  const at = out.indexOf(target);
  if (kind === target || at < 0 || !SES_TABS.includes(kind)) return sesTabOrder(order);
  out.splice(after ? at + 1 : at, 0, kind);
  return out;
}

// Local mode (the work-all WSL distro on this PC, no shared server): the features that need a team server are not
// shown, and main.js refuses them too ('로컬 모드에서는 쓰지 않는 기능입니다'). renderer.js sets the mode from wa:init.
const LOCAL_HIDDEN = new Set(['accounts', 'account-requests', 'team-usage', 'audit-log', 'team-chat', 'shared-folder',
  'server-update-channel', 'memory-guard', 'phone-apk-cache']);
let waLocalMode = false;
function setLocalMode(on) { waLocalMode = !!on; }
const isLocalMode = () => waLocalMode;
// Whether the feature is hidden now; an unknown key throws (a typo must not hide or show something by accident).
function localHidden(key) {
  if (!LOCAL_HIDDEN.has(key)) throw new Error('unknown local-mode feature: ' + key);
  return waLocalMode;
}

if (typeof module !== 'undefined') module.exports = { keepText, weekday, isMacPlatform, appMod, keyLabel, SES_TABS, sesTabOrder, sesTabMove, ACCOUNT_RE, accountName, LIST_COLORS, listColor, setListColor, resetClock, isAppMouse, holdsPress, dragStarts, paneAt, paneSpans, spansText, rowsShift, virtualSpans, virtualText, pressInit, compositionAt, cursorRest, restPlace, restUpdate, charCells, cellChars, paneTail, echoAhead, echoAt, echoPending, compositionCells, secretPrompt, secretKey, agentTitles, paneAsks, askingOf, askOf, winState, agentPaneRows, paneAgentCard, cardAction, hintClashes, agentHint, LOCAL_HIDDEN, setLocalMode, isLocalMode, localHidden };
