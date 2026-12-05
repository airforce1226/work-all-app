// Sidebar (projects > tmux windows, worktrees; tools) and terminals.
// Terminal ids: 'tmux' (one client shared by every window), 'tmux-2'... (the own clients of further cells of a
// split main area), 'btop', 'local', 'ssh-…' (saved sessions).
'use strict';
/* global Terminal, FitAddon, wa, askYesBox, localHidden, setLocalMode, isLocalMode, WaAttention, memGuardSetup, memGuardBadge, openMemGuard, memGuardSettingsCard, awakeSetup, awakeSettingsCard, phoneSettingsCard, tailscaleGuideCard, PHONE_READY, assistantSetup, assistantBadge, assistantChanged, openAssistant, opHostsView, WA_TERM_THEME, WA_THEMES, WA_THEME_DEFAULT, waTheme, WaLayout, el, load, save, errText, fmtSize, fmtTime, isAppMouse, resetClock, holdsPress, dragStarts, paneAt, rowsShift, virtualSpans, virtualText, pressInit, setupIme, setupSecret, setupLinks, setupBangLinks, docsView */

const TOOL_LABELS = { btop: '서버 모니터링 (새 창)', local: '내 PC 터미널' };
const SUB_LABELS = { notes: '메모', todo: '할 일', chat: '채팅', local: '내 PC 터미널', files: '파일', deploy: '배포', docs: 'MD', multi: '일괄 명령', tmuxhelp: '단축키 도움말', teamusage: '사용량 현황', audit: '접속·명령 기록', memguard: '서버 메모리', assistant: '비서', mr: '내 MR', alerts: '알림 기록' };
const STATUS_TEXT = {
  nokey: 'SSH 키가 등록되지 않았습니다. 설정 > 접속 > SSH 키 설정',
  hostkey: '서버의 호스트 키가 바뀌었거나 확인할 수 없습니다. known_hosts를 확인하세요.',
  unreachable: '서버에 접속할 수 없습니다. 다시 시도하는 중입니다.',
  expired: '서버 계정의 비밀번호를 바꿔야 연결됩니다(처음 로그인이거나 관리자가 재설정함). 여기를 눌러 새 비밀번호를 정하세요.',
};

const terms = new Map(); // id -> { term, fit, el, gate, drag }
let tree = [];
let tools = [];
// 도구 표시 설정: ids of the 도구 rows the user hid (localStorage wa.hiddenTools, this PC only); shownTools: the rows
// the last render could offer, for the settings dialog. A row that is not offered now (another mode) keeps its mark.
let shownTools = [];
const hiddenTools = () => new Set((load('wa.hiddenTools', []) || []).filter((x) => typeof x === 'string'));
function setToolHidden(id, hide) {
  const h = hiddenTools();
  if (hide) h.add(id); else h.delete(id);
  save('wa.hiddenTools', [...h]);
  render();
}
function toolsDialog() {
  const { box, close } = modalBox('도구 표시 설정');
  box.append(el('p', 'muted', '오른쪽 도구 목록에 보일 항목을 고릅니다. 이 PC에만 저장됩니다. 항목을 오른쪽 클릭해도 숨길 수 있습니다.'));
  const list = el('div', 'tools-pick');
  const h = hiddenTools();
  const boxes = shownTools.map((t) => {
    const l = el('label', 'check');
    const c = el('input');
    c.type = 'checkbox';
    c.checked = !h.has(t.id);
    l.append(c, el('span', null, t.label));
    list.append(l);
    return [t.id, c];
  });
  const buttons = el('div', 'buttons');
  const bAll = el('button', null, '모두 보이기');
  const bOk = el('button', 'primary', '저장');
  const bNo = el('button', null, '취소');
  bAll.addEventListener('click', () => { for (const [, c] of boxes) c.checked = true; });
  bOk.addEventListener('click', () => {
    const next = hiddenTools();
    for (const [id, c] of boxes) if (c.checked) next.delete(id); else next.add(id);
    save('wa.hiddenTools', [...next]);
    close();
    render();
  });
  bNo.addEventListener('click', close);
  buttons.append(bAll, bOk, bNo);
  box.append(list, buttons);
  bOk.focus();
}
let webLinks = []; // 도구 > 바로가기: [{ label, url }] from the site settings (main.js wa:web-links)
let current = null;      // the focused cell's tab: { kind: 'window', session, window } | { kind: 'ssh', id }
let loaded = false;      // the first tree has arrived
let fontSize = 14;       // settings: terminal font size
const TERM_FONT = '"D2Coding", "Cascadia Mono", Consolas, Menlo, "Malgun Gothic", "Apple SD Gothic Neo", monospace';
let ready = false;       // connected view (not setup or error): uploads are possible
// 'tmux': the server's tmux sessions (projects, Claude windows); 'ssh': saved ssh sessions only, like
// MobaXterm (the server's tmux is never touched). Chosen in the first-run setup and the settings.
let mode = 'tmux';
// 'internal': a build for the in-house team (lib/edition.js), whose words never ask anyone to know tmux; 'external'.
let appEdition = 'external';
let deployShown = false; // 배포 현황 in the 도구 list (main.js deployShown): group docker or a saved GitLab token
let deployRestore = false; // its tab was open last time and comes back once it shows
let localVscode = false; // local mode: VS Code was found on this PC (main.js wa:local-status), for 'VS Code에서 열기'
// The 도구 rows that local mode hides (renderer/common.js localHidden): row id -> feature key.
const TOOL_LOCAL_FEATURE = { chat: 'team-chat', teamusage: 'team-usage', memguard: 'memory-guard', audit: 'audit-log' };
const toolLocalHidden = (id) => !!TOOL_LOCAL_FEATURE[id] && localHidden(TOOL_LOCAL_FEATURE[id]);
let auditGroup = null; // 접속·명령 기록 (main.js wa:audit-access): 'session' | 'member' (wa-admin) | 'no', null until known
let folderNames = { images: 'screenshots', inbox: 'inbox', outbox: 'outbox' }; // server folders (settings)
const recent = [];       // server paths uploaded in this session, newest first
const expanded = new Set(load('wa.expanded', []));    // project keys
const expandedWt = new Set(load('wa.expandedWt', [])); // project keys with the worktree list open
const favorites = new Set(load('wa.favorites', []));   // starred project keys, on top in the name/activity orders
// Project key -> when an agent there last ended a turn or asked for an answer (ms, the hub's agentAt from
// the notify hook), for the 활동순 order. Not the user's clicks: Ctrl+Shift+Down into the next project would
// lift it to the top and the keys would bounce between two projects. Not tmux's window_activity either:
// that moves with every line of output, so working agents would reshuffle the list all the time.
const activity = load('wa.agentActivity', {});
let listColors = load('wa.listColors', {}); // project key -> LIST_COLORS id (right click > 색상 변경), common.js
// 프로젝트 표시 이름 (lib/projnames.js, on the work server): folder -> the name shown; the folder name otherwise.
let projectLabels = {};
const projLabel = (p) => (p && projectLabels[p.key]) || (p && p.name) || '';
let labelsRead = 0, labelsReading = false;
function loadProjectLabels(force) {
  if (mode !== 'tmux' || labelsReading || (force !== true && Date.now() - labelsRead < 30000)) return; // focus: at most every 30 s
  labelsReading = true;
  wa.projectNames().then((m) => {
    labelsRead = Date.now();
    const next = m || {};
    if (JSON.stringify(next) !== JSON.stringify(projectLabels)) { projectLabels = next; render(); }
  }).catch(() => {}).finally(() => { labelsReading = false; });
}

const $ = (id) => document.getElementById(id);

// GitLab and journal times in the PC's time zone, 'YYYY-MM-DD HH:MM' (a time without an offset is UTC).
function localTime(v) {
  if (!v) return '—';
  const t = new Date(/(Z|[+-]\d\d:?\d\d)$/i.test(v) ? v : v + 'Z');
  if (isNaN(t)) return String(v);
  const two = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${two(t.getMonth() + 1)}-${two(t.getDate())} ${two(t.getHours())}:${two(t.getMinutes())}`;
}


const SELF_SIZED = new Set(['setup', 'local']);

// Ctrl+wheel (Cmd+wheel on a Mac, whose pinch is a Ctrl wheel): every terminal's font, one step per notch (a touchpad sends many small deltas), kept in the settings.
let fontDelta = 0;
let fontSaveTimer = null;
function fontWheel(e) {
  if (!appMod(e)) return;
  e.preventDefault();
  e.stopPropagation();
  fontDelta += e.deltaY;
  if (Math.abs(fontDelta) < 50) return;
  const next = Math.min(24, Math.max(10, fontSize + (fontDelta < 0 ? 1 : -1)));
  fontDelta = 0;
  if (next !== fontSize) setFontSize(next);
}

function setFontSize(n) {
  fontSize = n;
  for (const t of terms.values()) t.term.options.fontSize = n;
  fitAll();
  for (const [id, t] of terms) {
    if (!SELF_SIZED.has(id) || !t.el.classList.contains('shown')) continue;
    t.fit.fit();
    wa.resize(t.term.cols, t.term.rows, id);
  }
  flash(`글꼴 크기 ${n}`);
  const field = document.querySelector('input[name=fontSize]'); // 설정 open: its 저장 must not put the old size back
  if (field) field.value = n;
  clearTimeout(fontSaveTimer);
  fontSaveTimer = setTimeout(() => wa.setFontSize(n).catch((err) => flash('글꼴 크기를 저장하지 못했습니다: ' + errText(err))), 400);
}

// A plain left press while the program asked for mouse reports (common.js holdsPress) may be held on the terminal's
// box, above xterm, until it turns out a click or a drag. A click (released within 4 px) is replayed as it was
// and its release goes on, so clicks, double clicks, links and tmux's pane focus reach the program as before.
// In a tmux terminal what a drag does depends on the pane under the press, read from the server on the press
// (layout(): hub.paneLayout, kept 2 s for the presses after it; a drag waits at most LAYOUT_WAIT for it, then takes
// the last one read if it is younger than LAYOUT_LAST). Over a pane whose program takes the mouse (an agent's
// full-screen mode) work-all selects within that pane, drawn over the screen and copied on release, since xterm's
// selection runs over whole rows and would take the pane beside it. The selection follows the text as the agent
// streams and its text scrolls up: each write the pane's rows are read again and matched against the last read
// (common.js rowsShift), the rows are numbered as the text moves (virtualSpans) and the selected ones kept while
// dragging, so what scrolled off the top is still copied; with the pointer held on the pane's top row or below its
// text the selection keeps reaching that row. When the move cannot be told (a full redraw, /clear) the selection
// stays where it is and keeps the text already read. Anywhere else (a shell, copy mode, a border, no layout) the press goes on untouched and
// tmux selects in copy mode. In other terminals a drag is xterm's own selection, the press replayed with Shift
// (which xterm selects for and does not report), copied on select like a Shift+drag. Replays go to the screen
// element: the row the press hit may have been redrawn meanwhile.
// -> { text(): the copied selection drawn now, or '', clear() }.
const LAYOUT_TTL = 2000;
const LAYOUT_WAIT = 400;
const LAYOUT_LAST = 15000;
function setupDragSelect(term, box, layout = null) {
  const screen = term.element.querySelector('.xterm-screen');
  const marks = document.createElement('div');
  marks.className = 'drag-marks';
  screen.appendChild(marks);
  let held = null; // { e, at: cell, pane: undefined while the layout is read, null outside tmux, av, drag: cell moved to, up }
  let sel = null; // { a, b: virtual cells, live: the button still held, text: once released }
  let track = null; // { p: the pane, off: virtual row of its top row, prev: its rows' text, rows: Map v -> cells (null once released), lost, skip }
  let pointer = null; // the last move of a live selection
  let replaying = false;
  let cache = null; // { key, at, layout }
  const cellOf = (e) => {
    const r = screen.getBoundingClientRect();
    const fit = (v, n) => Math.min(Math.max(Math.floor(v * n), 0), n - 1);
    return { x: fit((e.clientX - r.left) / r.width, term.cols), y: fit((e.clientY - r.top) / r.height, term.rows) };
  };
  const replay = (e, over, type = 'mousedown') => {
    replaying = true;
    try { screen.dispatchEvent(new MouseEvent(type, pressInit(e, over))); } finally { replaying = false; }
  };
  // A screen row of the pane as text (for matching) or as cells across its columns ('' after a wide character).
  const rowText = (p, y) => term.buffer.active.getLine(term.buffer.active.viewportY + y)?.translateToString(true, p.left, p.left + p.width) || '';
  const rowCells = (p, y) => {
    const line = term.buffer.active.getLine(term.buffer.active.viewportY + y);
    const cell = term.buffer.active.getNullCell();
    const cells = [];
    for (let x = p.left; x < p.left + p.width; x++) cells.push(!line || !line.getCell(x, cell) ? ' ' : cell.getWidth() === 0 ? '' : cell.getChars() || ' ');
    return cells;
  };
  const paneText = (p) => Array.from({ length: p.height }, (_, i) => rowText(p, p.top + i));
  const follow = (p) => { track = { p, off: 0, prev: paneText(p), rows: new Map(), lost: false, skip: Math.min(6, Math.floor(p.height / 3)) }; };
  // The virtual rows the selection (or the press still held) covers, or null.
  const range = () => (sel ? [Math.min(sel.a.v, sel.b.v), Math.max(sel.a.v, sel.b.v)] : held && held.av ? [held.av.v, held.av.v] : null);
  // Rows of the selection kept as cells, so what scrolls off the top can still be copied: those on screen read
  // (again when `fresh`, never once the shift is lost: the screen may show other text there), the rest dropped.
  const keep = (fresh) => {
    const r = range();
    if (!r || !track.rows) return;
    for (const v of [...track.rows.keys()]) if (v < r[0] || v > r[1]) track.rows.delete(v);
    const p = track.p;
    for (let v = Math.max(r[0], track.off); v <= Math.min(r[1], track.off + p.height - 1); v++) {
      if ((fresh && !track.lost) || !track.rows.has(v)) track.rows.set(v, rowCells(p, v - track.off + p.top));
    }
  };
  // The pane read again after output: how far its text moved (rows). Lost (common.js rowsShift's null): the rows stay
  // where they were and the selection stops following.
  const resync = () => {
    if (track.lost) return 0;
    const now = paneText(track.p);
    if (now.every((t, i) => t === track.prev[i])) return 0;
    const k = rowsShift(track.prev, now, track.skip);
    if (k === null) { track.lost = true; return 0; }
    track.off += k;
    track.prev = now;
    keep(true);
    return k;
  };
  const vOf = (cell) => { // a screen cell as a virtual one, its row held to the pane
    const p = track.p;
    return { x: cell.x, v: Math.min(Math.max(cell.y, p.top), p.top + p.height - 1) - p.top + track.off };
  };
  const draw = () => {
    const p = track.p;
    const r = screen.getBoundingClientRect();
    const w = r.width / term.cols;
    const h = r.height / term.rows;
    const bg = (term.options.theme && term.options.theme.selectionBackground) || 'rgba(128, 128, 128, 0.4)';
    const shown = virtualSpans(p, sel.a, sel.b).map((s) => ({ ...s, y: s.y - track.off + p.top })).filter((s) => s.y >= p.top && s.y < p.top + p.height);
    marks.replaceChildren(...shown.map((s) => {
      const d = document.createElement('div');
      d.style.cssText = `left:${s.x0 * w}px;top:${s.y * h}px;width:${(s.x1 - s.x0) * w}px;height:${h}px;background:${bg}`;
      return d;
    }));
  };
  const clear = () => { sel = null; marks.replaceChildren(); if (!held) track = null; };
  const unlisten = () => {
    window.removeEventListener('mousemove', move, true);
    window.removeEventListener('mouseup', up, true);
  };
  const done = () => { held = null; unlisten(); if (!sel) track = null; };
  const start = (h, cell) => { held = null; sel = { a: h.av, b: vOf(cell), live: true, text: null }; keep(false); draw(); };
  const finish = () => { // the drag is over: what is selected goes to the clipboard, as copy on select does
    resync();
    keep(false);
    sel.live = false;
    sel.text = virtualText(track.p, sel.a, sel.b, (v) => track.rows.get(v));
    track.rows = null; // only the place is followed from now on
    draw();
    if (sel.text) wa.writeClipboard(sel.text);
  };
  // The end of a live selection taken to the pointer; held on the pane's top row it does not give back the rows
  // already swept above the screen.
  const toPointer = (e) => {
    const c = cellOf(e);
    const b = vOf(c);
    if (!(c.y <= track.p.top && sel.b.v < b.v)) sel.b = b;
  };
  const known = (h, p) => { h.pane = p; follow(p); h.av = vOf(h.at); keep(false); };
  // The layout now, or the last one read (within LAYOUT_LAST) when it does not come within LAYOUT_WAIT; null without.
  const read = () => {
    const key = layout.key();
    const last = cache && cache.key === key && Date.now() - cache.at < LAYOUT_LAST ? cache.layout : null;
    const ask = Promise.resolve().then(layout.fetch).then((l) => { cache = { key, at: Date.now(), layout: l }; return l; });
    return Promise.race([ask, new Promise((res) => setTimeout(res, LAYOUT_WAIT))]).then((l) => l || last, () => last);
  };
  const decide = (h, l) => {
    if (held !== h) return; // released (a click) or pressed again meanwhile
    const p = paneAt(l, h.at.x, h.at.y);
    if (!p || !p.mouse) { // tmux takes it: a move under way goes on as its drag, a release already made is replayed
      done();
      replay(h.e);
      if (h.up) { replay(h.up, { button: 0, buttons: 1 }, 'mousemove'); replay(h.up, {}, 'mouseup'); } // press, motion, release
      return;
    }
    known(h, p);
    if (h.drag) start(h, h.drag);
    if (h.up) { finish(); done(); }
  };
  function move(e) {
    if (!(e.buttons & 1)) { if (sel && !held) finish(); done(); return; } // released where no mouseup reached the window
    if (sel && !held) { pointer = e; toPointer(e); keep(false); draw(); return; }
    if (!held) return; // the drawn selection was cleared while dragging (a resize)
    if (!held.drag && !dragStarts({ x: held.e.clientX, y: held.e.clientY }, { x: e.clientX, y: e.clientY })) return;
    held.drag = cellOf(e);
    pointer = e;
    if (held.pane === null) { const h = held; done(); replay(h.e, { shiftKey: true }); return; }
    if (held.pane) start(held, held.drag);
  }
  function up(e) {
    if (e.button !== 0) return;
    if (sel && !held) {
      toPointer(e);
      finish();
    } else if (held && held.drag && held.pane === undefined) { // a quick drag released before the layout came
      held.drag = cellOf(e);
      held.up = e;
      unlisten();
      return;
    } else if (held) replay(held.e);
    done();
  }
  box.addEventListener('mousedown', (e) => {
    if (replaying || e.button === 2) return; // the right button copies what is drawn (getTerm's contextmenu)
    clear();
    if (!screen || !(e.target instanceof Node) || !screen.contains(e.target) || !holdsPress(e, term.modes.mouseTrackingMode !== 'none')) return;
    const at = cellOf(e);
    let p = null;
    if (layout) {
      const l = cache && cache.key === layout.key() && Date.now() - cache.at < LAYOUT_TTL ? cache.layout : null;
      if (l) { p = paneAt(l, at.x, at.y); if (!p || !p.mouse) return; } else p = undefined;
    }
    e.stopImmediatePropagation();
    e.preventDefault();
    term.focus();
    done();
    const h = { e, at, pane: p, drag: null };
    held = h;
    if (p) known(h, p);
    window.addEventListener('mousemove', move, true);
    window.addEventListener('mouseup', up, true);
    if (p === undefined) read().then((l) => decide(h, l));
  }, true);
  // Output: the pane's text may have moved under the selection (or under the press still held).
  term.onWriteParsed(() => {
    if (!track || track.lost) return;
    const k = resync();
    if (!k || !sel) return;
    const p = track.p;
    if (sel.live && pointer) { // held on the pane's top row or below its text: the selection reaches that row again
      const c = cellOf(pointer);
      const last = p.top + p.height - 1 - track.skip; // the last row compared (the agent's input box is below)
      if (c.y <= p.top && sel.b.v > track.off) sel.b = { x: c.x, v: track.off };
      else if (c.y >= last && sel.b.v < track.off + last - p.top) sel.b = { x: c.x, v: track.off + last - p.top };
      keep(false);
    }
    draw();
  });
  term.onResize(() => { done(); clear(); }); // the panes moved: a press held is dropped too
  return { text: () => (sel && sel.text) || '', clear };
}

// A press outside a terminal ends the selection drawn in it (the right button copies it instead).
window.addEventListener('mousedown', (e) => { if (e.button !== 2) for (const t of terms.values()) if (!t.el.contains(e.target)) t.drag?.clear(); }, true);

function getTerm(id, parent = $('panes')) {
  let t = terms.get(id);
  if (t) return t;
  const el = document.createElement('div');
  el.className = 'pane';
  parent.appendChild(el);
  const term = new Terminal({
    fontFamily: TERM_FONT,
    fontSize, cursorBlink: true, scrollback: 5000, allowProposedApi: true,
    theme: window.WA_TERM_THEME,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(el);
  let secret = null;
  term.onData((d) => {
    if (secret?.muted() && (d === '\x1b[I' || d === '\x1b[O')) return; // a focus report of secret.js's own focus move
    if (!t.gate || t.gate(d)) { wa.input(id, d); fanOut(id, d); } // gate: a saved session's tab may hold keys back
  });
  term.attachCustomKeyEventHandler((e) => keyHandler(term, e, id));
  el.addEventListener('wheel', fontWheel, { capture: true, passive: false }); // before xterm scrolls or tmux gets it
  // Capture on the container, above xterm's own element: a right button press never becomes a mouse report.
  // preventDefault and focus stand in for what xterm's mousedown handler did.
  for (const type of ['mousedown', 'mouseup']) {
    el.addEventListener(type, (e) => {
      if (!isAppMouse(e)) return;
      e.stopPropagation();
      if (type === 'mousedown') { e.preventDefault(); term.focus(); }
    }, true);
  }
  // A plain drag selects even while the program takes the mouse; in tmux within the pane under it.
  const drag = setupDragSelect(term, el, isTmux(id) ? { key: () => { const tab = tabOfTerm(id); return tab ? `${tab.session}:${tab.window}` : ''; }, fetch: () => wa.paneLayout(id) } : null);
  // A key pressed (not a modifier alone; 한글 too) ends it, after keyHandler's Ctrl+C has copied it; mouse reports and
  // the terminal's own replies do not. Capture, after xterm's own: xterm stops the keys it sends.
  term.textarea.addEventListener('keydown', (e) => { if (!['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) drag.clear(); }, true);
  term.textarea.addEventListener('compositionstart', () => drag.clear());
  // A copy inside tmux (mouse drag in copy mode, set-clipboard on) arrives as OSC 52; xterm.js drops it
  // by itself. Writes only: a query ('?') is not answered, so the server cannot read the PC clipboard.
  term.parser.registerOscHandler(52, (data) => {
    const b64 = data.slice(data.indexOf(';') + 1);
    if (!b64 || b64 === '?' || b64.length > 4 * 1024 * 1024) return true;
    try { wa.writeClipboard(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))); } catch { /* not base64 */ }
    return true;
  });
  setupIme(term, el); // IME composition (한글), ime.js
  secret = setupSecret(term, el, (e) => keyHandler(term, e, id)); // password prompts: no 한글, secret.js
  // Ctrl+click on a URL opens the browser; in a tmux terminal a server file path in an area folder is received and opened, links.js
  setupLinks(term, (url) => wa.openExternal(url), isTmux(id) ? { prefixes: () => fileAreaPrefixes, open: receiveOpenFile } : undefined);
  if (isTmux(id)) setupBangLinks(term, (text, x, y) => typeCommand(id, text, x, y)); // a click on Claude's '! command' line, links.js
  // Copy on select, like Windows Terminal's copyOnSelect: a mouse selection goes to the clipboard.
  let copyTimer = null;
  term.onSelectionChange(() => {
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { if (term.hasSelection()) wa.writeClipboard(term.getSelection()); }, 120);
  });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (term.hasSelection()) { wa.writeClipboard(term.getSelection()); term.clearSelection(); } else if (drag.text()) { wa.writeClipboard(drag.text()); drag.clear(); } else paste(term, id, false);
  });
  // Fires when the pane turns visible too, once xterm can measure its cells. Terminals outside the main
  // area (key registration, local in the side panel) size themselves; the main ones share a size.
  new ResizeObserver(() => {
    if (!el.classList.contains('shown')) return;
    if (!SELF_SIZED.has(id)) { fitAll(); return; }
    const dims = fit.proposeDimensions();
    if (!dims || !dims.cols || !dims.rows) return;
    if (term.cols !== dims.cols || term.rows !== dims.rows) term.resize(dims.cols, dims.rows);
    wa.resize(term.cols, term.rows, id);
  }).observe(el);
  t = { term, fit, el, gate: null, drag };
  terms.set(id, t);
  return t;
}

// A '!' command clicked in a tmux terminal goes into the input box of the Claude in that pane, Enter left to the person.
// x, y: where the command is on the cell's screen, which the server maps to the pane (lib/assistact.js 'type', with
// its guards: a Claude, an empty box, the command on that pane's screen).
async function typeCommand(id, text, x, y) {
  const c = cellOfTerm(id);
  const tab = c && c.tab;
  if (!tab || tab.kind !== 'window') return;
  try {
    const r = await wa.typeCommand(tab.session, tab.window, x, y, text);
    flash(r.message, r.ok ? 'info' : undefined);
  } catch (err) {
    flash('명령을 입력창에 넣지 못했습니다: ' + errText(err));
  }
}

// Text pastes as text. With Ctrl+V (not a right click), a screenshot (no text) on a server terminal is
// uploaded and its server path pasted, so Claude Code on the server can open it.
async function paste(term, id, images = true) {
  const text = await wa.readClipboard();
  if (text) { term.paste(text); return; }
  if (!images || !ready || mode !== 'tmux' || id === 'local' || id === 'setup' || id.startsWith('ssh-')) return; // uploads go to the main server
  const at = tabOfTerm(id);
  try {
    const r = await wa.uploadClipboard();
    if (r.none) return;
    deliver(r.paths, id, at);
  } catch { /* the transfer box shows the error */ }
}

// Returns false for keys the app handles itself, so xterm does not send them on.
function keyHandler(term, e, id) {
  if (e.isComposing || e.keyCode === 229) return true; // IME composition (한글) stays untouched
  // The app's keys are Ctrl+… (Cmd+… on a Mac, whose Ctrl keys all go to the terminal).
  const ctrl = appMod(e);
  if (ctrl && e.shiftKey && e.code === 'KeyM') {
    // In the side panel's local the document listener closes the panel (setupNotes).
    if (e.type === 'keydown' && !$('notes').contains(term.element)) { e.preventDefault(); toggleNotes(); }
    return false;
  }
  // Ctrl+W in the main terminal closes its tab, like the tool tabs; the tmux window keeps running.
  if (ctrl && !e.shiftKey && e.code === 'KeyW' && isTmux(id)) {
    const tab = tabOfTerm(id);
    if (e.type === 'keydown' && tab && tab.kind === 'window') { e.preventDefault(); closeMainTab(tab); }
    return false;
  }
  // In a saved session's tab it ends the ssh (asking while connected); in the side panel's local it closes
  // the tab like its ×. preventDefault tells the panel's own Ctrl+W listener it was handled.
  if (ctrl && !e.shiftKey && e.code === 'KeyW' && (id.startsWith('ssh-') || id === 'local')) {
    if (e.type === 'keydown') {
      e.preventDefault();
      if (!e.repeat) {
        const tab = sshTabs.find((x) => x.tid === id);
        if (tab) askCloseSsh(tab); else askCloseSub(id);
      }
    }
    return false;
  }
  if (ctrl && e.shiftKey && (e.code === 'ArrowUp' || e.code === 'ArrowDown')) {
    if (e.type === 'keydown') move(e.code === 'ArrowUp' ? -1 : 1);
    return false;
  }
  // 다음 대기 창으로 (setupAttention); preventDefault: the document's listener for the same key leaves it.
  if (ctrl && e.shiftKey && e.code === 'KeyU') {
    if (e.type === 'keydown') { e.preventDefault(); if (!e.repeat && mode === 'tmux') gotoNextWaiting(); }
    return false;
  }
  if (ctrl && e.code === 'KeyC' && term.hasSelection()) {
    if (e.type === 'keydown') { e.preventDefault(); wa.writeClipboard(term.getSelection()); term.clearSelection(); }
    return false;
  }
  const drawn = terms.get(id)?.drag;
  if (ctrl && e.code === 'KeyC' && drawn && drawn.text()) { // a selection work-all drew in a tmux pane (setupDragSelect)
    if (e.type === 'keydown') { e.preventDefault(); wa.writeClipboard(drawn.text()); drawn.clear(); }
    return false;
  }
  // Shift+Enter: a new line in Claude Code and Codex instead of sending the prompt. xterm.js would send
  // a plain Enter; LF (Ctrl+J) is the line break both take. The local PowerShell handles Shift+Enter itself.
  if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && id !== 'local') {
    if (e.type === 'keydown') wa.input(id, '\n');
    return false;
  }
  if (ctrl && e.code === 'KeyV') {
    // preventDefault: otherwise the browser's own paste event pastes a second time.
    if (e.type === 'keydown') { e.preventDefault(); if (!e.repeat) paste(term, id); }
    return false;
  }
  return true;
}

function same(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind === 'window' ? a.session === b.session && a.window === b.window : a.id === b.id;
}

// What Ctrl+Shift+Up/Down walks through: windows of open projects, then the tools.
// Sidebar order: 'custom' (dragged, kept in wa.projectOrder), 'name', or 'activity' (the latest agent
// turn end or question first). New projects go to the end of a custom order, by name. Starred projects come
// first in the name and activity orders; a dragged custom order is shown as dragged, stars or not (pinning
// them there would undo a drop across the starred ones). Before the first drag (no saved order) they still
// come first, and the first drag saves that layout around the moved project.
function ordered(t) {
  const sorted = sortedBy(t);
  if (load('wa.projectSort', 'custom') === 'custom' && load('wa.projectOrder', []).length) return sorted;
  return [...sorted.filter((p) => favorites.has(p.key)), ...sorted.filter((p) => !favorites.has(p.key))];
}

function sortedBy(t) {
  const mode = load('wa.projectSort', 'custom');
  const byName = (a, b) => projLabel(a).localeCompare(projLabel(b), 'ko');
  if (mode === 'name') return [...t].sort(byName);
  if (mode === 'activity') return [...t].sort((a, b) => (activity[b.key] || 0) - (activity[a.key] || 0) || byName(a, b));
  const pos = new Map(load('wa.projectOrder', []).map((k, i) => [k, i]));
  const at = (p) => (pos.has(p.key) ? pos.get(p.key) : Infinity);
  return [...t].sort((a, b) => at(a) - at(b) || byName(a, b));
}

// Moves project `key` before or after `target` and switches the sidebar to the custom order.
function moveProject(key, target, after) {
  if (key === target) return;
  const keys = ordered(tree).map((p) => p.key).filter((k) => k !== key);
  const i = keys.indexOf(target);
  if (i < 0) return;
  keys.splice(after ? i + 1 : i, 0, key);
  save('wa.projectOrder', keys);
  save('wa.projectSort', 'custom');
  $('sort').value = 'custom';
  render();
}

function items() {
  const list = [];
  for (const p of ordered(tree)) {
    if (!expanded.has(p.key)) continue;
    for (const w of p.windows) list.push({ kind: 'window', session: p.session, window: w.index });
  }
  for (const t of sshTabs) list.push({ kind: 'ssh', id: t.tid });
  for (const t of rdpTabs) list.push({ kind: 'rdp', id: t.tid });
  for (const t of agentChatTabs) list.push({ kind: 'agentchat', id: t.tid }); // renderer/agentchat.js
  for (const id of tools) if (id !== 'btop') list.push({ kind: 'tool', id }); // btop opens a window; not on the keys
  return list;
}

function move(delta) {
  const list = items();
  if (!list.length) return;
  const i = list.findIndex((x) => same(x, current));
  // Not in the list (e.g. its project is collapsed): start from the first or the last item.
  const next = i < 0 ? list[delta > 0 ? 0 : list.length - 1] : list[(i + delta + list.length) % list.length];
  if (next.kind === 'window') selectWindow(next.session, next.window); else if (next.kind === 'tool') selectTool(next.id); else selectSesTab(next);
}

// --- main area cells: the area is one cell, or split into several (renderer/layout.js) --------------------
// Each cell shows one tab: a tmux window, a saved ssh session's terminal or a remote desktop. Sidebar and
// tab-bar picks go to the focused cell (current is its tab); a tab already on screen in another cell focuses
// that cell instead. The first cell to show a window uses the 'tmux' client, the others a client of their own
// ('tmux-2'...), so several windows of one session can be on screen at once (lib/hub.js). Not kept across starts.
// While the area is split each cell has a tab bar of its own, like browser windows side by side: a tab sits
// on the bar of the cell it was last shown in (tabHome, renderer/celltabs.js), a pick of a tab on another
// cell's bar shows it in that cell, closing a cell hands its tabs to the cell that takes its room.

const isTmux = (id) => id === 'tmux' || /^tmux-\d+$/.test(String(id));
let layout = WaLayout.cell('c0'); // cells carry { tab, term, el, head, tabs, body } besides their layout id
let activeCell = layout; // the focused cell
let layoutSeq = 0;
const allCells = () => WaLayout.cells(layout);
const cellOf = (tab) => (tab ? allCells().find((c) => same(c.tab, tab)) : null);
const tabHome = new Map(); // tab key -> id of the cell whose bar it sits on
const allTabs = () => [...mainTabs.map(tabWin), ...sshTabs.map((x) => ({ kind: 'ssh', id: x.tid })), ...rdpTabs.map((x) => ({ kind: 'rdp', id: x.tid })),
  ...agentChatTabs.map((x) => ({ kind: 'agentchat', id: x.tid }))];
// Every tab gets a home now (a tab with none goes to the focused cell), so moving the focus moves no tab.
const pinTabs = () => WaCellTabs.pin(allTabs(), allCells(), tabHome, activeCell.id);
const stripOf = (c) => WaCellTabs.strips(allTabs(), allCells(), tabHome, activeCell.id).get(c.id) || [];
// The cell whose bar a tab sits on, while the area is split; null when it is not or the tab has no home yet.
function homeOf(tab) {
  const list = allCells();
  if (list.length < 2) return null;
  const id = tabHome.get(WaCellTabs.key(tab));
  return list.find((c) => c.id === id) || null;
}
const cellOfTerm = (id) => allCells().find((c) => c.term === id) || null;
const tabOfTerm = (id) => { const c = id && cellOfTerm(id); return c && c.tab ? { ...c.tab } : null; };

// A window's tooltip: what it waits for, then the login of each agent in it, one per line ('' for neither).
const windowTitle = (w) => [w.waiting || w.done, ...agentTitles(w.agents)].filter(Boolean).join('\n');

// The cell's DOM: a header (only while the area is split: the cell's tab bar and an × that un-splits) and
// the body its terminal sits in.
function cellEl(c) {
  if (c.el) return c.el;
  c.el = el('div', 'cell');
  c.head = el('div', 'cell-head');
  c.tabs = el('div', 'tabbar cell-tabs');
  const x = el('span', 'x', '×');
  x.title = '나누기 해제 (이 칸의 탭은 옆 칸으로 옮깁니다)';
  x.addEventListener('click', (e) => { e.stopPropagation(); closeCell(c); });
  c.head.append(c.tabs, x);
  c.body = el('div', 'cell-body');
  c.bar = el('div', 'cell-stats');
  c.bar.hidden = true;
  c.el.append(c.head, c.body, c.bar);
  // Not from a tab of its bar: focusing re-renders the bars, and a button replaced between mousedown and
  // mouseup gets no click (nor a drag). A tab's click focuses its cell itself (selectWindow, selectSsh).
  const onBar = (e) => e.target instanceof Element && !!e.target.closest('.cell-tabs button');
  c.el.addEventListener('mousedown', (e) => { if (activeCell !== c && !onBar(e)) focusCell(c, false); }, true);
  c.el.addEventListener('focusin', (e) => { if (activeCell !== c && !onBar(e)) focusCell(c, false); });
  return c.el;
}

// Rebuilds the split boxes and dividers around the cells (the cells and their terminals are kept).
function drawLayout() {
  let root = $('cells');
  if (!root) { root = el('div'); root.id = 'cells'; $('panes').prepend(root); }
  const build = (node) => {
    if (node.type === 'cell') return cellEl(node);
    const box = el('div', 'split ' + node.dir);
    const a = build(node.a);
    const b = build(node.b);
    a.style.flex = `${node.ratio} 1 0`;
    b.style.flex = `${1 - node.ratio} 1 0`;
    const bar = el('div', 'divider');
    bar.addEventListener('mousedown', (e) => dragDivider(e, node.id, box, a, b));
    box.append(a, bar, b);
    return box;
  };
  const top = build(layout);
  top.style.flex = '1 1 0';
  root.replaceChildren(top);
}

// Drag a divider to share the room differently; the terminals refit as their cells change size.
function dragDivider(e, splitId, box, a, b) {
  if (e.button !== 0) return;
  e.preventDefault();
  const node = WaLayout.find(layout, splitId);
  $('panes').classList.add('resizing');
  const move = (ev) => {
    const r = WaLayout.ratioAt(box.getBoundingClientRect(), node.dir, ev.clientX, ev.clientY, 80);
    layout = WaLayout.setRatio(layout, splitId, r);
    a.style.flex = `${r} 1 0`;
    b.style.flex = `${1 - r} 1 0`;
  };
  const up = () => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    $('panes').classList.remove('resizing');
    focusTerminal();
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}

// Puts every main-area terminal in the cell showing it (the rest wait hidden), marks the focused cell and
// tells the hub which terminals are on screen. focusTerm: keyboard focus to the focused cell's terminal.
function syncCells(focusTerm = true) {
  const list = allCells();
  current = activeCell.tab ? { ...activeCell.tab } : null;
  for (const [id, t] of terms) {
    if (SELF_SIZED.has(id)) continue;
    const c = cellOfTerm(id);
    const parent = c ? c.body : $('panes');
    if (t.el.parentNode !== parent) parent.appendChild(t.el);
    t.el.classList.toggle('shown', !!c);
  }
  // A remote desktop has no terminal: its pane (toolbar and screen) goes to the cell showing its tab. A move is
  // one appendChild, so the IronRDP element is never out of the page long enough to be torn down.
  for (const x of rdpTabs) {
    const c = cellOf({ kind: 'rdp', id: x.tid });
    const parent = c ? c.body : $('panes');
    if (x.pane.parentNode !== parent) parent.appendChild(x.pane);
    x.pane.classList.toggle('shown', !!c);
    rdpClip(x, !!c);
  }
  agentChatPlace(); // a chat's pane, the same way
  if (activeCell.term || (activeCell.tab && (activeCell.tab.kind === 'rdp' || activeCell.tab.kind === 'agentchat'))) $('panes').querySelector('.placeholder')?.remove();
  renderCellStats(); // before the fit: the line takes room from the terminal
  wa.visible(list.map((c) => c.term).filter(Boolean));
  fitAll();
  requestAnimationFrame(fitAll);
  render();
  if (focusTerm) focusTerminal();
}

// The line under a saved session's terminal: the server's figures (lib/stats.js) or a note. It stays while
// the ssh lives, so the terminal is not resized in the middle of a login when the first figures arrive.
function renderCellStats() {
  for (const c of allCells()) {
    const s = c.term && sshStats.get(c.term);
    cellEl(c);
    c.bar.hidden = !s;
    if (!s) continue;
    c.bar.title = s.title || '';
    c.bar.replaceChildren(...(s.parts || []).map((p) => {
      const part = el('span', 'part' + (p.warn ? ' warn' : ''));
      part.append(el('span', 'label', p.label + ' '), p.value);
      return part;
    }));
    if (s.note) c.bar.append(el('span', 'note', s.note));
    c.bar.prepend(cmdToggle(c.term)); // first: a narrow cell clips the line's end
  }
  for (const c of allCells()) placeCmdPanel(c);
}

// Headers of a split area (their tab bars are renderMainTabs'); the focused cell is marked.
function renderCellHeads() {
  const list = allCells();
  const split = list.length > 1;
  for (const c of list) {
    cellEl(c).classList.toggle('focused', split && c === activeCell);
    c.head.hidden = !split;
  }
}

function focusCell(c, focusTerm = true) {
  if (!allCells().includes(c)) return;
  activeCell = c;
  syncCells(focusTerm);
}

// A tmux terminal for a cell: its own when it has one, else the first client while no cell uses it.
function tmuxTermFor(c) {
  if (isTmux(c.term)) return c.term;
  const used = new Set(allCells().map((x) => x.term));
  if (!used.has('tmux')) return 'tmux';
  let n = 2;
  while (used.has('tmux-' + n) || terms.has('tmux-' + n)) n++;
  return 'tmux-' + n;
}

// A cell lets go of its terminal. Another cell's tmux client ends (and its grouped session with it); the
// first client stays for the next window, a saved session's terminal stays with its tab.
function releaseTerm(c) {
  const id = c.term;
  c.term = null;
  if (!isTmux(id) || id === 'tmux') return;
  const t = terms.get(id);
  if (t) { t.term.dispose(); t.el.remove(); terms.delete(id); }
  wa.closeTerm(id);
}

// A cell's tab changes; the one it showed is kept as c.prev, what the cell goes back to when its own tab
// is split off into a new cell.
// The tab moves to the cell's bar too.
function setCellTab(c, tab) {
  if (c.tab && tab && !same(c.tab, tab)) c.prev = { ...c.tab };
  c.tab = tab ? { ...tab } : null;
  if (tab) tabHome.set(WaCellTabs.key(tab), c.id);
}

// Shows `tab` in cell `c`. Resolves once the window is switched (wa.select rejects on failure).
async function showTab(c, tab) {
  if (tab.kind === 'rdp' || tab.kind === 'agentchat') {
    if (isTmux(c.term)) releaseTerm(c);
    setCellTab(c, tab);
    c.term = null;
    syncCells(c === activeCell);
    return;
  }
  if (tab.kind === 'ssh') {
    if (isTmux(c.term)) releaseTerm(c);
    setCellTab(c, tab);
    c.term = tab.id;
    getTerm(tab.id);
    syncCells(c === activeCell);
    return;
  }
  const id = tmuxTermFor(c);
  setCellTab(c, tab);
  c.term = id;
  getTerm(id).drag.clear(); // drawn over the window shown before
  syncCells(c === activeCell);
  await wa.select(tab.session, tab.window, id);
}

const showIn = (c, tab) => showTab(c, tab).catch((err) => flash('창을 바꾸지 못했습니다: ' + errText(err)));

// Cell `c` stops showing `gone` (closed, or moved to another cell): it goes on to the next tab of its bar
// (strip: the bar before `gone` left it), or closes when that was its last tab and the area is split. False
// when neither (a single cell with no tab left).
function showNextInCell(c, strip, gone) {
  const next = WaCellTabs.nextIn(strip, gone);
  if (next) { c.tab = null; showIn(c, next); return true; }
  if (allCells().length > 1) { closeCell(c); return true; }
  return false;
}

// Runs a pick that finds or makes its window on the server (a worktree, a new agent window) in the focused
// cell; run(term) resolves { session, window }.
// While one runs, a tree arriving with no window shown must not pick a window of its own (onTree's first
// window): the new window is on its way, and the shell window of a session made for it would win the race.
let picking = 0;
async function pickInCell(run) {
  const c = activeCell;
  const id = tmuxTermFor(c);
  getTerm(id); // output arrives as soon as the client attaches
  picking++;
  let at;
  try { at = await run(id); } finally { picking--; }
  if (!allCells().includes(c)) { // the cell closed meanwhile: a client of its own goes too
    if (!cellOfTerm(id)) releaseTerm({ term: id });
    return at;
  }
  setCellTab(c, { kind: 'window', session: at.session, window: at.window });
  c.term = id;
  syncCells(c === activeCell);
  return at;
}

// Un-splits: cell `c` goes, its tabs move to the bar of the cell beside it, which takes the room (and the
// focus).
function closeCell(c) {
  if (allCells().length < 2 || !allCells().includes(c)) return;
  const near = WaLayout.cells(WaLayout.sibling(layout, c.id))[0];
  pinTabs();
  WaCellTabs.rehome(tabHome, c.id, near.id);
  if (isTmux(c.term)) releaseTerm(c); else c.term = null;
  layout = WaLayout.remove(layout, c.id);
  if (activeCell === c || !allCells().includes(activeCell)) activeCell = near;
  drawLayout();
  syncCells();
}

// Moves a tab onto cell c's bar and shows it there (a split area: dropped on the middle of the cell or on its
// bar). The cell it was shown in goes on to the next tab of its own bar, or closes when it has none left.
function moveTabTo(tab, c) {
  if (!allCells().includes(c)) return;
  pinTabs();
  const from = cellOf(tab);
  if (from === c) { focusCell(c); return; }
  tabHome.set(WaCellTabs.key(tab), c.id);
  activeCell = c;
  if (!from) { selectTab(tab, { here: true }); return; }
  const strip = stripOf(from); // still holds tab: from shows it
  from.tab = null;
  if (tab.kind === 'ssh') from.term = null; // the session's terminal goes with it; a tmux client stays
  showIn(c, tab);
  if (!showNextInCell(from, strip, tab)) syncCells();
}

// A tab dropped on a cell in split mode: zone 'center' moves it to that cell (moveTabTo), an edge splits the
// cell with the tab in the new half (moved from the cell it was in, with its terminal) and on its bar.
function dropTab(tab, c, zone) {
  if (zone === 'center') { moveTabTo(tab, c); return; }
  pinTabs();
  const from = cellOf(tab);
  const fresh = WaLayout.cell('c' + ++layoutSeq);
  const splitId = 's' + layoutSeq;
  if (from === c) {
    // The cell's own tab moves over; the cell goes back to the tab it showed before when that is on its bar,
    // else to the next tab of its bar.
    const strip = stripOf(c);
    const filler = strip.find((t) => same(t, c.prev) && !same(t, tab)) || WaCellTabs.nextIn(strip, tab);
    if (!filler) { flash('이 칸에 나눠서 보여 줄 다른 탭이 없습니다', 'info'); return; }
    fresh.tab = c.tab; fresh.term = c.term;
    c.prev = c.tab; c.tab = null; c.term = null; // its own tab, now beside it, becomes what it showed before
    tabHome.set(WaCellTabs.key(tab), fresh.id);
    layout = WaLayout.split(layout, c.id, zone, fresh, splitId);
    drawLayout();
    activeCell = fresh;
    showIn(c, filler);
    syncCells();
    return;
  }
  if (from) {
    const strip = stripOf(from);
    fresh.tab = from.tab; fresh.term = from.term;
    from.tab = null; from.term = null;
    tabHome.set(WaCellTabs.key(tab), fresh.id);
    layout = WaLayout.split(layout, c.id, zone, fresh, splitId);
    activeCell = fresh;
    const next = WaCellTabs.nextIn(strip, tab);
    if (next) {
      drawLayout();
      showIn(from, next);
    } else {
      layout = WaLayout.remove(layout, from.id); // its only tab left: it goes
      drawLayout();
    }
    syncCells();
    return;
  }
  tabHome.set(WaCellTabs.key(tab), fresh.id);
  layout = WaLayout.split(layout, c.id, zone, fresh, splitId);
  activeCell = fresh;
  drawLayout();
  selectTab(tab);
}

function selectTab(tab, opts) {
  if (tab.kind === 'window') selectWindow(tab.session, tab.window);
  else selectSesTab(tab, tab.kind === 'agentchat' && agentChatView === 'chat' ? { ...opts, here: true } : opts); // 대화형: a chat takes the cell
}

// Any tab of the bar drags onto the terminal area: an edge of a cell splits it, its middle shows the tab there.
// The drag is split mode (the hint, Esc, the drop or its end close it); a click without a drag picks the tab.
const TAB_MIME = 'application/x-wa-tab';
let splitTab = null;   // the tab being dragged
let tabDrag = false;   // a tab is being dragged: render() waits, as for projects (a new button would end the drag)

function clickTab(tab) {
  selectTab(tab);
}

function endSplitMode() {
  $('split-hint').hidden = true;
  if (!splitTab) return;
  splitTab = null;
  tabDrag = false;
  if (renderAfterDrag) { renderAfterDrag = false; render(); } else renderMainTabs();
}

function splitDragButton(b, tab) {
  b.draggable = true;
  b.dataset.group = tab.kind === 'window' ? 'win' : tab.kind;
  b.title = (b.title ? b.title + '\n' : '') + '끌어서 탭 막대에 놓으면 순서 바꾸기(다른 칸의 탭 막대면 그 칸으로 옮기기), 터미널 영역에 놓으면 가장자리는 나누기, 가운데는 그 칸으로 옮기기 (Esc: 취소)';
  b.addEventListener('dragstart', (e) => {
    splitTab = { ...tab };
    tabDrag = true;
    b.classList.add('split');
    e.dataTransfer.setData(TAB_MIME, '1');
    e.dataTransfer.effectAllowed = 'move';
  });
  b.addEventListener('dragend', () => { b.classList.remove('split'); endSplitMode(); });
}

// The cell under a drag and the zone the pointer is in.
function dropTarget(e) {
  const node = e.target instanceof Element ? e.target.closest('.cell') : null;
  const c = node && allCells().find((x) => x.el === node);
  return c ? { c, zone: WaLayout.zoneAt(c.el.getBoundingClientRect(), e.clientX, e.clientY) } : null;
}

function setupSplit() {
  drawLayout();
  const panes = $('panes');
  const hint = $('split-hint');
  const isTab = (e) => splitTab && e.dataTransfer && [...e.dataTransfer.types].includes(TAB_MIME);
  panes.addEventListener('dragover', (e) => {
    if (!isTab(e)) return;
    if (tabBarAt(e)) { hint.hidden = true; return; } // a cell's tab bar: setupTabReorder's
    const at = dropTarget(e);
    if (!at) { hint.hidden = true; return; }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const base = panes.getBoundingClientRect();
    const r = WaLayout.zoneRect(at.c.el.getBoundingClientRect(), at.zone);
    Object.assign(hint.style, { left: r.left - base.left + 'px', top: r.top - base.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    hint.classList.toggle('center', at.zone === 'center');
    hint.hidden = false;
  });
  panes.addEventListener('dragleave', (e) => { if (isTab(e) && !panes.contains(e.relatedTarget)) hint.hidden = true; });
  panes.addEventListener('drop', (e) => {
    if (!isTab(e) || tabBarAt(e)) return;
    e.preventDefault();
    const at = dropTarget(e);
    const tab = splitTab;
    endSplitMode();
    if (at) dropTab(tab, at.c, at.zone);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && splitTab) { e.preventDefault(); e.stopPropagation(); endSplitMode(); }
  }, true);
  setupTabReorder(isTab);
}

// The same drag over a tab bar reorders: before or after the tab under the pointer (its left or right
// half), past the last tab is the end. tmux tabs move among tmux tabs, session tabs among session tabs and
// remote desktops among remote desktops (a bar shows the three lists one after the other). Near either end of
// an overflowing bar it scrolls. In a split area a tab dropped on another cell's bar moves to that cell
// (moveTabTo), at the spot when there is one.
const tabBarAt = (e) => (e.target instanceof Element ? e.target.closest('.tabbar') : null);

function setupTabReorder(isTab) {
  const main = $('main');
  const clear = () => {
    for (const x of main.querySelectorAll('.drop-before, .drop-after')) x.classList.remove('drop-before', 'drop-after');
    for (const x of main.querySelectorAll('.tabbar.drop-into')) x.classList.remove('drop-into');
  };
  const listOf = (tab) => (tab.kind === 'ssh' ? sshTabs : tab.kind === 'rdp' ? rdpTabs : tab.kind === 'agentchat' ? agentChatTabs : mainTabs);
  const indexOf = (tab) => (tab.kind === 'window' ? mainTabs.findIndex((x) => same(tabWin(x), tab)) : listOf(tab).findIndex((x) => x.tid === tab.id));
  const tabOf = (b) => allTabs().find((t) => WaCellTabs.key(t) === b.dataset.key) || null;
  // The cell a bar belongs to: the top bar is the single cell's.
  const cellOfBar = (bar) => (bar.id === 'main-tabs' ? activeCell : allCells().find((c) => c.tabs === bar) || null);
  // Whether the dragged tab would change cells dropped on this bar.
  const moving = (c) => WaCellTabs.owner(splitTab, allCells(), tabHome, activeCell.id) !== c.id;
  // -> { b, after, from, to } for the pointer (indexes in the tab's list), or null where it can't go.
  const spot = (e, bar) => {
    const group = splitTab.kind === 'window' ? 'win' : splitTab.kind;
    const all = [...bar.children].filter((x) => x.tagName === 'BUTTON');
    let b = e.target instanceof Element ? e.target.closest('.tabbar > button') : null;
    let after;
    if (b) { const r = b.getBoundingClientRect(); after = e.clientX > r.left + r.width / 2; } else {
      b = all[all.length - 1];
      if (!b || e.clientX < b.getBoundingClientRect().right) return null;
      after = true;
    }
    if (b.dataset.group !== group) return null;
    const target = tabOf(b);
    const from = indexOf(splitTab);
    let to = target ? indexOf(target) + (after ? 1 : 0) : -1;
    if (from < 0 || to < 0) return null;
    if (from < to) to--;
    return { b, after, from, to };
  };
  main.addEventListener('dragover', (e) => {
    if (!isTab(e)) return;
    const bar = tabBarAt(e);
    const c = bar && cellOfBar(bar);
    if (!c) { clear(); return; }
    const r = bar.getBoundingClientRect();
    const edge = Math.min(40, r.width / 6);
    if (e.clientX < r.left + edge) bar.scrollLeft -= 24; else if (e.clientX > r.right - edge) bar.scrollLeft += 24;
    clear();
    const move = moving(c);
    const at = spot(e, bar);
    if (!at && !move) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (at && (move || at.from !== at.to)) at.b.classList.add(at.after ? 'drop-after' : 'drop-before');
    else if (move) bar.classList.add('drop-into');
  });
  main.addEventListener('dragleave', (e) => { if (isTab(e) && !main.contains(e.relatedTarget)) clear(); });
  main.addEventListener('drop', (e) => {
    if (!isTab(e)) return;
    const bar = tabBarAt(e);
    const c = bar && cellOfBar(bar);
    if (!c) return;
    e.preventDefault();
    const tab = splitTab;
    const move = moving(c);
    const at = spot(e, bar);
    clear();
    if (at && at.from !== at.to) {
      const list = listOf(tab);
      list.splice(at.to, 0, list.splice(at.from, 1)[0]);
      if (list === mainTabs) save('wa.mainTabs', mainTabs);
    }
    endSplitMode();
    if (move) moveTabTo(tab, c);
  });
}

// Every shown main-area terminal fits its own cell.
function fitAll() {
  for (const c of allCells()) {
    const t = c.term && terms.get(c.term);
    if (!t || !t.el.classList.contains('shown')) continue;
    const dims = t.fit.proposeDimensions();
    if (!dims || !dims.cols || !dims.rows) continue;
    if (t.term.cols !== dims.cols || t.term.rows !== dims.rows) t.term.resize(dims.cols, dims.rows);
    wa.resize(dims.cols, dims.rows, c.term);
  }
}

// 사용 중 자동 업데이트 (main.js autoUpdateTick): the countdown before the restart into a ready build. Main owns the
// deadline and restarts by itself; this box only shows the time left and answers 'now' or 'cancel' (취소, Esc:
// this build waits for the next start). Unsaved text in the MD editor tab answers 'busy'. A newer prompt or main's
// close takes the old box away without an answer. In the page, not a native dialog (IME).
let autoBox = null; // { id, ctrl } of the box on screen
function closeAutoBox(id) {
  if (!autoBox || (id !== undefined && autoBox.id !== id)) return;
  const b = autoBox;
  autoBox = null;
  b.ctrl.abort();
}
async function autoUpdatePrompt({ id, build, deadline }) {
  closeAutoBox();
  const docs = sub.open.get('docs');
  if (docs && docs.unsaved && docs.unsaved()) { wa.autoUpdateAnswer(id, 'busy'); return; }
  const me = { id, ctrl: new AbortController() };
  autoBox = me;
  const line = () => {
    const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    return left ? `${left}초 뒤 다시 시작합니다. 서버의 tmux 창은 그대로 남습니다.` : '다시 시작하는 중입니다.';
  };
  const asked = askYesBox(`새 버전(build ${build})으로 다시 시작합니다\n${line()}`, '지금 다시 시작', '취소', null, { safe: true, signal: me.ctrl.signal });
  const boxes = document.querySelectorAll('.modal-back');
  const text = boxes.length ? boxes[boxes.length - 1].querySelector('p.muted') : null;
  const timer = setInterval(() => { if (text) text.textContent = line(); }, 500);
  const yes = await asked;
  clearInterval(timer);
  if (autoBox !== me) return; // closed by main or by a newer prompt
  autoBox = null;
  if (!yes) flash('이번 새 버전은 다음에 앱을 열 때 적용합니다', 'info');
  wa.autoUpdateAnswer(id, yes ? 'now' : 'cancel');
}

// The server folders whose file paths in a terminal can be received (main 'wa:file-areas'); asked again when the
// connection changes.
let fileAreaPrefixes = [];
async function loadFileAreas() {
  try { fileAreaPrefixes = (await wa.fileAreas()).prefixes || []; } catch { fileAreaPrefixes = []; }
}
async function receiveOpenFile(p) {
  try {
    const r = await wa.receiveOpen(p);
    if (!r.ok) flash(r.reason);
  } catch (err) { flash('파일을 받지 못했습니다: ' + errText(err)); }
}

function flash(text, kind) {
  const b = $('banner');
  b.textContent = text;
  b.className = kind === 'info' ? 'info' : '';
  b.onclick = null; // the expired-password status's click is not this message's
  b.dataset.kind = 'flash';
  b.hidden = false;
  clearTimeout(flash.timer);
  flash.timer = setTimeout(() => { if (b.dataset.kind === 'flash') b.hidden = true; }, 4000);
}


function projectOf(session) {
  return tree.find((p) => p.session === session);
}

// Pages (settings, files, deployments) lie over the terminals. Choosing anything in the sidebar closes
// them, so the choice shows at once; the open page's sidebar row is marked active.
const openPage = () => { const p = $('panes').querySelector('.page[data-kind]'); return p ? p.dataset.kind : null; };

function closePages() {
  const pages = $('panes').querySelectorAll('.page[data-kind]');
  if (!pages.length) return;
  for (const p of pages) { if (p.onClose) p.onClose(); p.remove(); }
  render();
}

function focusTerminal() {
  if (activeCell.tab && activeCell.tab.kind === 'rdp') { const x = rdpTabs.find((y) => y.tid === activeCell.tab.id); if (x) rdpFocus(x); return; }
  if (activeCell.tab && activeCell.tab.kind === 'agentchat') { agentChatFocus(activeCell.tab.id); return; }
  const t = activeCell.term && terms.get(activeCell.term);
  if (t) t.term.focus();
}

// Settings lie over the main area; files, deployments and the MD editor open as side-panel tabs.
function showPage(page, kind) {
  if (kind !== 'settings') { addSub(kind, page); return; }
  closePages();
  page.dataset.kind = kind;
  $('panes').appendChild(page);
  render();
}

function pageCloser(page, cleanup) {
  page.onClose = cleanup || null;
  if (page.dataset.sub) { sub.open.get(page.dataset.sub).onClose = () => { if (page.onClose) page.onClose(); }; return () => closeSub(page.dataset.sub); }
  return () => { if (page.onClose) page.onClose(); page.remove(); render(); focusTerminal(); };
}

// Shows a window in the focused cell, or focuses the cell already showing it.
async function selectWindow(session, window) {
  closePages();
  const tab = { kind: 'window', session, window };
  const p = projectOf(session);
  if (p && !expanded.has(p.key)) { expanded.add(p.key); save('wa.expanded', [...expanded]); }
  const other = cellOf(tab);
  if (other && other !== activeCell) { focusCell(other); return; }
  const home = !other && homeOf(tab); // on another cell's bar: it shows there
  if (home) activeCell = home;
  try {
    await showTab(activeCell, tab);
    save('wa.last', { session, window });
  } catch (err) {
    flash('창을 바꾸지 못했습니다: ' + errText(err));
  }
}

// A Claude (or Codex) row under a split window: shows the window as its row does, then makes that pane the active one.
async function selectAgentPane(session, window, pane) {
  await selectWindow(session, window);
  try {
    await wa.selectPane(session, window, pane);
  } catch (err) {
    flash('그 칸으로 가지 못했습니다: ' + errText(err));
  }
}

async function openWorktree(dir) {
  closePages();
  const p = tree.find((x) => x.worktrees.some((w) => w.dir === dir));
  const wt = p && p.worktrees.find((w) => w.dir === dir);
  const other = wt && wt.window != null && cellOf({ kind: 'window', session: p.session, window: wt.window });
  if (other && other !== activeCell) { focusCell(other); return; }
  try {
    save('wa.last', await pickInCell((term) => wa.worktree(dir, term)));
  } catch (err) {
    flash('worktree 창을 열지 못했습니다: ' + errText(err));
  }
}

// The 도구 panel folds to a strip holding only its button; the terminals get the room (their ResizeObserver refits).
function setRightShut(shut) {
  $('right').classList.toggle('shut', shut);
  $('right-toggle').textContent = shut ? '‹' : '›';
  $('right-toggle').title = shut ? '도구 패널 보이기' : '도구 패널 숨기기';
}

function selectTool(id) {
  if (id === 'btop') { wa.openBtop(); return; } // btop has a window of its own
  openSubTerm(id);                                // local opens in the side panel
}

// --- saved ssh sessions (left sidebar, under the projects): any server and account, kept on this PC -----
// Like MobaXterm's user sessions. A session opens in a tab of its own over the main area, beside the tmux
// tabs; its ssh runs on the PC. A click goes to the session's open tab or opens one; the menu opens more.

let sessions = [];       // from main.js: { id, name, folder, host, port, user, identityFile, hasPassword }
let canSavePassword = false;
const sshTabs = [];      // [{ tid, sid, name, ended }] in the order opened; not kept across starts
const sshStats = new Map(); // terminal id -> what its line under the terminal shows, while its ssh lives
const sshFoldersShut = new Set(load('wa.sshFoldersShut', []));
let sshSeq = 0;
let sessionsLoaded = Promise.resolve(); // the first read of the saved sessions (the SSH-session user's first screen)
let rdpOpenIds = new Set(); // rdp sessions whose remote desktop window (and tunnel) main.js still follows
let sesFolders = [];        // folders made in the sidebar, kept while empty: [{ kind: 'ssh' | 'rdp', path }]
const isRdp = (s) => !!s && s.kind === 'rdp';

const sesTarget = (s) => `${s.user}@${s.host}${Number(s.port) === 22 ? '' : ':' + s.port}`;
const newSesId = () => 'ses-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

function setSessions(r) {
  sessions = r.sessions;
  sesFolders = Array.isArray(r.folders) ? r.folders : [];
  canSavePassword = r.canSavePassword;
  for (const t of [...sshTabs, ...rdpTabs]) { const s = sessions.find((x) => x.id === t.sid); if (s) t.name = s.name; }
  for (const id of [...multiSel]) if (!sessions.some((x) => x.id === id)) multiSel.delete(id);
  saveMultiSel();
  render();
  renderMultiPick();
}

function renderSessions() {
  if (!ready) return;
  if (projectDrag) { renderAfterDrag = true; return; } // a new row would end the drag (dragSesRow)
  const list = $('ssh-sessions');
  const shut = load('wa.sshShut', false);
  const tab = sesTab();
  const shown = sessions.filter((s) => sesKind(s) === tab); // the tab's kind only: SSH sessions or remote desktops
  $('ssh-head').hidden = false;
  $('ssh-toggle').textContent = shut ? '▸' : '▾';
  renderSesTabs(tab, shut);
  $('ssh-multi').hidden = tab !== 'ssh'; // 일괄 명령 goes to SSH sessions only
  list.hidden = shut;
  if (shut) return;
  const paths = sesFolderPaths(tab);
  if (!shown.length && !paths.length) {
    list.replaceChildren(row('empty', [el('span', 'name', tab === 'rdp' ? '+로 RDP 세션을 추가하세요' : IS_WINDOWS ? '+로 세션을 추가하거나 MobaXterm에서 가져오세요' : '+로 세션을 추가하세요')]));
    return;
  }
  const top = list.scrollTop;
  const checking = sub.open.has('multi'); // 일괄 명령 is open: a box on each session picks its targets
  const rowOf = (s) => {
    if (isRdp(s)) return dragSesRow(rdpRow(s), s);
    const open = sshTabs.filter((t) => t.sid === s.id);
    const active = current && current.kind === 'ssh' && open.some((t) => t.tid === current.id);
    const pw = s.passwordRefused ? ' · 저장한 비밀번호가 거부됨' : s.hasPassword ? ' · 비밀번호 저장됨' : '';
    const r = row('ses' + (active ? ' active' : ''), [checking ? sesCheck([s.id]) : null, icon('key'), keepText(el('span', 'name', s.name)), open.length ? el('span', 'hint', String(open.length)) : null],
      () => openSsh(s.id), `${sesTarget(s)}${pw}\n누르면 접속, 오른쪽 클릭은 메뉴`);
    r.addEventListener('contextmenu', (e) => { e.preventDefault(); sessionMenu(e, s); });
    return dragSesRow(r, s);
  };
  // A tree like MobaXterm's: at each level its sessions, then its folders (sub folders are joined by '/').
  const kids = (parent) => paths.filter((p) => sesParent(p) === parent);
  const folderLi = (f) => {
    const open = !sshFoldersShut.has(f);
    const li = el('li');
    const sshIds = shown.filter((s) => s.folder && sesUnder(s.folder, f) && !isRdp(s)).map((s) => s.id);
    const r = row('ses-folder', [el('span', 'caret', open ? '▾' : '▸'), checking && sshIds.length ? sesCheck(sshIds) : null,
      icon(open ? 'folderOpen' : 'folder'), el('span', 'name', f.split('/').pop())],
      () => toggle(sshFoldersShut, f, 'wa.sshFoldersShut'), `${f}\n오른쪽 클릭은 메뉴 (새 폴더, 이름 바꾸기 등). 세션이나 폴더를 끌어 놓으면 이 폴더로 옮깁니다`);
    r.addEventListener('contextmenu', (e) => { e.preventDefault(); sesFolderMenu(e, f, tab); });
    li.appendChild(dragSesFolder(r, f, tab));
    if (open) {
      const ul = el('ul', 'ses-children');
      ul.append(...shown.filter((s) => (s.folder || '') === f).map(rowOf), ...kids(f).map(folderLi));
      li.appendChild(ul);
    }
    return li;
  };
  list.replaceChildren(...shown.filter((s) => !s.folder).map(rowOf), ...kids('').map(folderLi));
  list.scrollTop = top;
}

// The tabs over the list: SSH sessions and remote desktops (RDP) apart, the tab shown kept on this PC
// (wa.sesTab), their order dragged by hand (wa.sesTabOrder; common.js sesTabOrder, default SSH then RDP). A
// click on the shown tab folds the list, as the caret does. Saving or importing a session shows its tab.
const sesKind = (s) => (isRdp(s) ? 'rdp' : 'ssh');
const sesTabs = () => sesTabOrder(load('wa.sesTabOrder', null));
const sesTab = () => { const t = load('wa.sesTab', null); return SES_TABS.includes(t) ? t : sesTabs()[0]; };
const SES_TAB_LABEL = { ssh: 'SSH', rdp: 'RDP' };
const SESTAB_MIME = 'application/x-wa-sestab';
let sesTabDrag = null; // the kind of the tab being dragged

function showSesTab(kind) {
  save('wa.sesTab', kind);
  save('wa.sshShut', false);
}

function renderSesTabs(tab, shut) {
  const box = $('ses-tabs');
  const clear = () => { for (const x of box.querySelectorAll('.drop-before, .drop-after')) x.classList.remove('drop-before', 'drop-after'); };
  box.replaceChildren(...sesTabs().map((k) => {
    const n = sessions.filter((s) => sesKind(s) === k).length;
    const b = el('span', 'ses-tab' + (k === tab ? ' on' : ''), SES_TAB_LABEL[k] + (n ? ' ' + n : ''));
    b.title = `${k === tab ? (shut ? '누르면 펼치기' : '누르면 접기') : SES_TAB_LABEL[k] + ' 세션 보기'}\n끌어서 탭 순서 바꾸기`;
    b.draggable = true;
    b.addEventListener('click', () => {
      if (k === tab) save('wa.sshShut', !shut); else showSesTab(k);
      render();
    });
    b.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData(SESTAB_MIME, k);
      e.dataTransfer.effectAllowed = 'move';
      sesTabDrag = k;
      projectDrag = true; // render() waits: a new tab would end the drag
      edgeRun++; // a sleeping edge-scroll loop of an earlier drag stays asleep (it wakes on projectDrag)
      b.classList.add('dragging');
    });
    b.addEventListener('dragend', () => {
      b.classList.remove('dragging');
      clear();
      sesTabDrag = null;
      projectDrag = false;
      if (renderAfterDrag) { renderAfterDrag = false; render(); }
    });
    b.addEventListener('dragover', (e) => {
      if (!sesTabDrag || ![...e.dataTransfer.types].includes(SESTAB_MIME)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      clear();
      if (k === sesTabDrag) return;
      const r = b.getBoundingClientRect();
      b.classList.add(e.clientX > r.left + r.width / 2 ? 'drop-after' : 'drop-before');
    });
    b.addEventListener('drop', (e) => {
      if (!sesTabDrag || ![...e.dataTransfer.types].includes(SESTAB_MIME)) return;
      e.preventDefault();
      const after = b.classList.contains('drop-after');
      clear();
      if (k === sesTabDrag) return;
      save('wa.sesTab', tab); // the list shown stays: a new order alone would show its first tab
      save('wa.sesTabOrder', sesTabMove(sesTabs(), sesTabDrag, k, after));
      renderAfterDrag = true; // dragend draws the new order
    });
    return b;
  }));
}

// Folders of a tab: those of its sessions and those made in the sidebar (empty ones too), with every folder above
// them, sorted by name (a sub folder after its parent).
const sesParent = (p) => p.split('/').slice(0, -1).join('/');
const sesUnder = (f, p) => f === p || f.startsWith(p + '/');
function sesFolderPaths(kind) {
  const all = new Set();
  const add = (p) => { for (let q = p; q; q = sesParent(q)) all.add(q); };
  for (const x of sessions) if (sesKind(x) === kind && x.folder) add(x.folder);
  for (const f of sesFolders) if (f.kind === kind) add(f.path);
  return [...all].sort((a, b) => a.localeCompare(b, 'ko', { numeric: true }));
}

// Drags in the session list (sesDrag: what is dragged; dragover can't read the payload):
// - a session onto another session: before or after it (upper or lower half), into that session's folder when
//   it was in another (main.js keeps the order: lib/sessions.js reorder);
// - a session or a folder onto a folder row: into that folder (lib/sessions.js folderOp), a folder not into itself;
// - either onto the list's empty space below the rows: to the top level.
const SESSION_MIME = 'application/x-wa-session';
const SESFOLDER_MIME = 'application/x-wa-sesfolder';
let sesDrag = null; // { type: 'session', id, folder } | { type: 'folder', path }
const sesDropClear = () => {
  for (const x of document.querySelectorAll('#ssh-sessions .drop-before, #ssh-sessions .drop-after, #ssh-sessions .drop-into')) x.classList.remove('drop-before', 'drop-after', 'drop-into');
  $('ssh-sessions').classList.remove('drop-into');
  $('ssh-head').classList.remove('drop-into');
};
const isSesDrag = (e) => !!sesDrag && [...e.dataTransfer.types].some((t) => t === SESSION_MIME || t === SESFOLDER_MIME);
// A folder op; a moved folder keeps its folded state (and that of its sub folders) under its new path.
function sesFolderDo(op) {
  return wa.sessionsFolder({ kind: sesTab(), ...op }).then(() => sesShutMoved(op)).catch((err) => flash('폴더를 바꾸지 못했습니다: ' + errText(err)));
}
function sesShutMoved(op) {
  if (op.op !== 'move' || !op.from || op.from === op.to) return;
  const to = String(op.to).split(/[\\/]+/).map((x) => x.trim()).filter(Boolean).join('/');
  for (const f of [...sshFoldersShut]) if (sesUnder(f, op.from)) { sshFoldersShut.delete(f); sshFoldersShut.add(to + f.slice(op.from.length)); }
  save('wa.sshFoldersShut', [...sshFoldersShut]);
  renderSessions();
}

function sesDragStart(e, r, what, mime, key) {
  e.stopPropagation();
  e.dataTransfer.setData(mime, key);
  e.dataTransfer.effectAllowed = 'move';
  sesDrag = what;
  r.classList.add('dragging');
  projectDrag = true;
  edgeScroll($('ssh-sessions'));
}
function sesDragEnd(r) {
  r.classList.remove('dragging');
  sesDropClear();
  sesDrag = null;
  projectDrag = false;
  if (renderAfterDrag) { renderAfterDrag = false; render(); }
}

function dragSesRow(r, s) {
  const folder = s.folder || '';
  r.draggable = true;
  // dragstart fires at the row, wherever it was grabbed: a press on the 일괄 명령 box (sesCheck) is no drag.
  let onBox = false;
  r.addEventListener('pointerdown', (e) => { onBox = !!e.target.closest('input'); });
  r.addEventListener('dragstart', (e) => {
    if (onBox) { e.stopPropagation(); e.preventDefault(); return; }
    sesDragStart(e, r, { type: 'session', id: s.id, folder }, SESSION_MIME, s.id);
  });
  r.addEventListener('dragend', () => sesDragEnd(r));
  r.addEventListener('dragover', (e) => {
    if (!isSesDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    sesDropClear();
    if (sesDrag.type !== 'session') { e.dataTransfer.dropEffect = 'none'; return; } // a folder goes onto a folder row
    e.dataTransfer.dropEffect = 'move';
    const b = r.getBoundingClientRect();
    if (sesDrag.id !== s.id) r.classList.add(e.clientY > b.top + b.height / 2 ? 'drop-after' : 'drop-before');
  });
  r.addEventListener('drop', (e) => {
    if (!isSesDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (sesDrag.type !== 'session') { sesDropClear(); return; }
    const after = r.classList.contains('drop-after');
    const { id, folder: from } = sesDrag;
    sesDropClear();
    if (id === s.id) return;
    const ids = sessions.filter((x) => (x.folder || '') === folder && x.id !== id).map((x) => x.id);
    const at = ids.indexOf(s.id);
    if (at < 0) return;
    ids.splice(after ? at + 1 : at, 0, id);
    wa.sessionsOrder(ids, from === folder ? undefined : folder).catch((err) => flash('순서를 저장하지 못했습니다: ' + errText(err)));
  });
  return r;
}

// A folder row: dragged into another folder or to the top; sessions and folders dropped on it go into it.
function dragSesFolder(r, path, kind) {
  r.draggable = true;
  r.addEventListener('pointerdown', (e) => { r.dataset.onBox = e.target.closest('input') ? '1' : ''; });
  r.addEventListener('dragstart', (e) => {
    if (r.dataset.onBox) { e.stopPropagation(); e.preventDefault(); return; }
    sesDragStart(e, r, { type: 'folder', path }, SESFOLDER_MIME, path);
  });
  r.addEventListener('dragend', () => sesDragEnd(r));
  const fits = () => (sesDrag.type === 'folder' ? !sesUnder(path, sesDrag.path) && sesParent(sesDrag.path) !== path
    : (sessions.find((x) => x.id === sesDrag.id) || {}).folder !== path);
  r.addEventListener('dragover', (e) => {
    if (!isSesDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    sesDropClear();
    if (!fits()) { e.dataTransfer.dropEffect = 'none'; return; }
    e.dataTransfer.dropEffect = 'move';
    r.classList.add('drop-into');
  });
  r.addEventListener('drop', (e) => {
    if (!isSesDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    sesDropClear();
    if (!fits()) return;
    if (sesDrag.type === 'folder') sesFolderDo({ op: 'move', from: sesDrag.path, to: `${path}/${sesDrag.path.split('/').pop()}` });
    else sesFolderDo({ op: 'sessions', ids: [sesDrag.id], to: path });
  });
  return r;
}

// The top level: the list's own empty space below the rows, or the title row with the tabs (always in sight).
function setupSesListDrop() {
  const list = $('ssh-sessions');
  const head = $('ssh-head');
  const fits = () => (sesDrag.type === 'folder' ? sesDrag.path.includes('/') : !!sesDrag.folder);
  const here = (e) => isSesDrag(e) && (e.currentTarget === head || e.target === list || !!e.target.closest('#ssh-sessions .row.empty'));
  for (const box of [list, head]) {
    box.addEventListener('dragover', (e) => {
      if (!here(e)) { if (isSesDrag(e)) box.classList.remove('drop-into'); return; }
      e.preventDefault();
      sesDropClear();
      if (!fits()) { e.dataTransfer.dropEffect = 'none'; return; }
      e.dataTransfer.dropEffect = 'move';
      box.classList.add('drop-into');
    });
    box.addEventListener('dragleave', (e) => { if (!box.contains(e.relatedTarget)) box.classList.remove('drop-into'); });
    box.addEventListener('drop', (e) => {
      if (!here(e)) return;
      e.preventDefault();
      sesDropClear();
      if (!fits()) return;
      if (sesDrag.type === 'folder') sesFolderDo({ op: 'move', from: sesDrag.path, to: sesDrag.path.split('/').pop() });
      else sesFolderDo({ op: 'sessions', ids: [sesDrag.id], to: '' });
    });
  }
}

// The edit dialogs' 폴더 field suggests the folders of its kind.
function sesFolderSuggest(input, kind) {
  const list = el('datalist');
  list.id = 'ses-folders-' + Math.random().toString(36).slice(2, 8);
  list.append(...sesFolderPaths(kind).map((p) => Object.assign(el('option'), { value: p })));
  input.setAttribute('list', list.id);
  input.after(list);
  return input;
}

// 새 폴더 (parent: '' for the top), from the + menu or a folder's menu.
async function newSesFolder(parent, kind = sesTab()) {
  const r = await formDialog({ title: parent ? `${parent} 안에 새 폴더` : '새 폴더', okText: '만들기', note: kind === 'rdp' ? 'RDP 목록에 만듭니다' : 'SSH 목록에 만듭니다',
    fields: [{ label: '이름', ph: '예: 운영 (하위 폴더는 / 로)' }], enable: ([v]) => !!v.trim(),
    submit: ([v]) => wa.sessionsFolder({ kind, op: 'add', path: parent ? `${parent}/${v}` : v }).then(() => true) });
  if (!r) return; // canceled
  // In sight: its tab, the list unfolded, the folder it was made in open.
  showSesTab(kind);
  for (let p = parent; p; p = sesParent(p)) sshFoldersShut.delete(p);
  save('wa.sshFoldersShut', [...sshFoldersShut]);
  render();
}

function sesFolderMenu(e, path, kind) {
  const name = path.split('/').pop();
  const parent = sesParent(path);
  const inside = sessions.filter((x) => sesKind(x) === kind && x.folder && sesUnder(x.folder, path)).length;
  showMenu(e, [
    { label: kind === 'rdp' ? '여기에 새 RDP 세션' : '여기에 새 SSH 세션',
      run: () => (kind === 'rdp' ? editRdp({ ...newRdpValues(), folder: path }) : editSession({ ...newSesValues(), folder: path })) },
    { label: '새 하위 폴더…', run: () => newSesFolder(path, kind) },
    { label: '이름 바꾸기…', run: () => formDialog({ title: '폴더 이름 바꾸기', okText: '바꾸기', note: path,
      fields: [{ label: '이름', ph: name, value: name }], enable: ([v]) => !!v.trim(),
      submit: ([v]) => wa.sessionsFolder({ kind, op: 'move', from: path, to: parent ? `${parent}/${v}` : v })
        .then(() => sesShutMoved({ op: 'move', from: path, to: parent ? `${parent}/${v}` : v })) }) },
    { label: '폴더 삭제…', run: async () => {
      const where = parent ? `${parent} 폴더` : '맨 위';
      if (inside && !(await askYes(`${name} 폴더를 지울까요?\n안의 세션 ${inside}개는 지우지 않고 ${where}로 옮깁니다.`, '지우기', '취소'))) return;
      wa.sessionsFolder({ kind, op: 'delete', from: path }).catch((err) => flash('폴더를 지우지 못했습니다: ' + errText(err)));
    } },
  ]);
}

function addMenu(e) {
  showMenu(e, [
    { label: '새 SSH 세션', run: () => editSession(null) },
    { label: '새 RDP 세션 (원격 데스크톱)', run: () => editRdp(null) },
    { label: '새 폴더…', run: () => newSesFolder(''), title: '지금 보고 있는 탭(SSH 또는 RDP)에 폴더를 만듭니다. 세션을 끌어 넣을 수 있습니다' },
    ...(IS_WINDOWS ? [{ label: 'MobaXterm 세션 가져오기', run: importSessions, title: 'MobaXterm.ini의 SSH 세션을 폴더째 가져옵니다 (비밀번호는 가져오지 않습니다)' }] : []),
  ]);
}

function sessionMenu(e, s) {
  if (isRdp(s)) { rdpMenu(e, s); return; }
  showMenu(e, [
    { label: '접속', run: () => openSsh(s.id) },
    { label: '새 탭으로 열기', run: () => openSsh(s.id, { fresh: true }) },
    { label: 'SSH 키 등록', run: () => openSsh(s.id, { key: true }),
      title: '이 PC의 공개키를 서버 계정의 ~/.ssh/authorized_keys에 넣습니다. 다음부터 비밀번호 없이 접속합니다' },
    { label: '일괄 명령에 추가', run: () => { multiSel.add(s.id); saveMultiSel(); openMulti(); },
      title: '체크한 여러 세션에 같은 명령을 보내고 서버마다 결과를 봅니다' },
    tempBadge.sid === s.id
      ? { label: 'CPU 온도 표시 끄기', run: () => wa.tempSet(null).catch((err) => flash('온도 표시를 끄지 못했습니다: ' + errText(err))) }
      : { label: 'CPU 온도 표시', title: '오른쪽 패널의 도구 옆에 이 서버의 CPU 온도를 띄웁니다.\n탭을 열지 않아도 10초마다 읽습니다',
        run: () => wa.tempSet(s.id).catch((err) => flash('온도 표시를 켜지 못했습니다: ' + errText(err))) },
    { label: '편집', run: () => editSession(s) },
    { label: '복제', run: () => editSession({ ...s, id: null, name: s.name + ' 복사본', hasPassword: false }) },
    { label: '삭제', run: () => deleteSession(s) },
  ]);
}

async function importSessions() {
  try {
    const r = await wa.sessionsImport();
    if (r.canceled) return;
    showSesTab('ssh');
    render();
    const same = r.total - r.added;
    flash(`MobaXterm SSH 세션 ${r.total}개 중 ${r.added}개를 추가했습니다` + (same ? ` (${same}개는 이미 있습니다)` : '') +
      (r.skipped.length ? `\n주소나 계정이 맞지 않아 건너뜀: ${r.skipped.join(', ')}` : ''), 'info');
  } catch (err) { flash('가져오지 못했습니다: ' + errText(err)); }
}

async function deleteSession(s) {
  if (!await askYes(`${s.name} 세션을 지울까요?${s.hasPassword ? '\n저장한 비밀번호도 함께 지워집니다.' : ''}`, '지우기')) return;
  try { await wa.sessionDelete(s.id); } catch (err) { flash('지우지 못했습니다: ' + errText(err)); }
}

// New, edit and copy (s.id null) in one dialog. The password field is never filled in: a stored password
// stays in main.js, and is replaced only when something is typed (or forgotten with the check box).
const newSesValues = () => ({ id: null, name: '', folder: '', host: '', port: 22, user: '', identityFile: '', hasPassword: false });
function editSession(s) {
  const v = s || newSesValues();
  const back = el('div', 'modal-back');
  const box = el('div', 'modal');
  const form = el('form', 'ses-form');
  const input = (label, value, ph, cls, type = 'text', hint = null) => {
    const l = el('label', cls || null);
    const i = el('input');
    i.type = type;
    i.value = value == null ? '' : String(value);
    i.placeholder = ph || '';
    i.spellcheck = false;
    l.append(el('span', null, label), i);
    if (hint) l.appendChild(el('small', 'hint-text', hint));
    form.appendChild(l);
    return i;
  };
  const host = input('서버 주소', v.host, '192.0.2.20');
  const port = input('포트', v.port || 22, '', null, 'number');
  const user = input('계정', v.user, 'root', 'wide');
  const name = input('표시 이름 (선택)', v.name, '', 'wide', 'text', '사이드바 목록과 탭에 보이는 이름입니다. 접속에는 쓰이지 않습니다.');
  // The name used when this stays empty, from what is typed above (validate() in lib/sessions.js).
  const namePlaceholder = () => {
    const h = host.value.trim();
    const u = user.value.trim();
    name.placeholder = h ? `비우면 ${u ? `${h} (${u})` : h}로 보입니다 · 예: IH-INTERNAL-1` : '예: IH-INTERNAL-1 (비우면 주소와 계정으로 보입니다)';
  };
  host.addEventListener('input', namePlaceholder);
  user.addEventListener('input', namePlaceholder);
  namePlaceholder();
  const folder = sesFolderSuggest(input('폴더', v.folder, '비우면 맨 위. 하위 폴더는 / 로 (예: IH/DB)', 'wide'), 'ssh');
  const key = input('키 파일', v.identityFile, `비우면 기본 키 (${SSH_DIR}id_ed25519 등)`, 'wide');
  const pw = input('비밀번호', '', v.hasPassword ? '저장되어 있습니다. 바꿀 때만 입력하세요 (주소·계정·포트를 바꾸면 지워집니다)' : canSavePassword ? '저장하지 않으려면 비워 두세요' : '이 PC에서는 저장할 수 없습니다', 'wide', 'password');
  pw.autocomplete = 'new-password';
  pw.disabled = !canSavePassword;
  let forget = null;
  if (v.hasPassword) {
    const l = el('label', 'check wide');
    forget = el('input');
    forget.type = 'checkbox';
    forget.addEventListener('change', () => { pw.disabled = forget.checked; });
    l.append(forget, el('span', null, '저장한 비밀번호 지우기'));
    form.appendChild(l);
  }
  const error = el('p', 'ses-error');
  const buttons = el('div', 'buttons');
  const bConnect = el('button', 'primary', '저장 후 접속');
  const bSave = el('button', null, '저장');
  const bNo = el('button', null, '취소');
  for (const b of [bConnect, bSave, bNo]) b.type = 'button';
  buttons.append(bConnect, bSave, bNo);
  box.append(el('h2', null, v.id ? '세션 편집' : '새 SSH 세션'), form,
    el('p', 'muted', '비밀번호는 이 PC에만 암호화해 저장합니다.\n세션을 오른쪽 클릭 > SSH 키 등록을 하면 비밀번호 없이 접속합니다.'),
    error, buttons);
  back.appendChild(box);
  document.body.appendChild(back);
  host.focus();
  const close = () => { back.remove(); focusTerminal(); };
  const id = v.id || newSesId(); // once: a second Enter while saving updates the same session
  let saving = false;
  async function submit(connect) {
    if (saving) return;
    saving = true;
    error.textContent = '';
    const password = forget && forget.checked ? '' : pw.value ? pw.value : null;
    try {
      const saved = await wa.sessionSave({ id, name: name.value, folder: folder.value, host: host.value,
        port: port.value, user: user.value, identityFile: key.value }, password);
      showSesTab('ssh');
      setSessions(await wa.sessionsGet());
      back.remove();
      if (connect) openSsh(saved.id); else focusTerminal();
    } catch (err) { error.textContent = errText(err); } finally { saving = false; }
  }
  bConnect.addEventListener('click', () => submit(true));
  bSave.addEventListener('click', () => submit(false));
  bNo.addEventListener('click', close);
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(true); });
  // Enter in any field connects (a form with several fields does not submit on Enter by itself).
  form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(true); } });
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
}

// Goes to the session's last open tab, or opens a new one (fresh: always a new one; key: a new tab that
// registers the PC's key instead of opening a shell).
function openSsh(sid, { fresh = false, key = false } = {}) {
  const s = sessions.find((x) => x.id === sid);
  if (!s) return;
  if (isRdp(s)) { openRdpTab(s.id, { fresh }); return; }
  if (!fresh && !key) {
    const open = sshTabs.filter((t) => t.sid === sid).pop();
    if (open) { selectSsh(open.tid); return; }
  }
  const tab = { tid: 'ssh-' + Date.now().toString(36) + (sshSeq++).toString(36), sid, name: key ? `${s.name} · 키 등록` : s.name, ended: false, quietUntil: 0, key: !!key, loggedIn: false };
  sshTabs.push(tab);
  // After the connection ends, Enter connects again (a plain shell, also after a key registration); other
  // keys go nowhere. A second Enter right after would land in the new ssh's password prompt: held back.
  getTerm(tab.tid).gate = (d) => {
    if (tab.ended) {
      if (d === '\r') { tab.name = s.name; tab.quietUntil = Date.now() + 1500; startSsh(tab, false); }
      return false;
    }
    return !(d === '\r' && Date.now() < tab.quietUntil);
  };
  selectSsh(tab.tid);
  startSsh(tab, key);
}

function startSsh(tab, key) {
  const t = terms.get(tab.tid);
  if (!t) return;
  tab.ended = false;
  tab.loggedIn = false; // 동시 입력 waits for this login again
  hl.delete(tab.tid);    // a new connection starts on the normal screen
  renderMainTabs();
  const s = sessions.find((x) => x.id === tab.sid);
  t.term.write(`\x1b[90m[${s ? sesTarget(s) : tab.name}에 ${key ? '키를 등록하러 ' : ''}접속합니다]\x1b[0m\r\n`);
  if (!key) { sshStats.set(tab.tid, { note: '서버 지표를 읽는 중입니다' }); renderCellStats(); }
  wa.sshOpen(tab.tid, tab.sid, key).catch((err) => {
    tab.ended = true;
    sshStats.delete(tab.tid);
    renderCellStats();
    t.term.write(`\x1b[31m[${errText(err)}]\x1b[0m\r\n`);
    renderMainTabs();
  });
}

let windowBeforeSsh = null; // the tmux window shown before the session tabs: closing the last goes back there

// here: show it in the focused cell as it is (a drop on a cell's middle). Otherwise a session tab (ssh or
// remote desktop) no cell shows, picked while the focused cell shows a tmux window, goes beside it: to a cell
// already showing a session tab, else to a new cell split off to the right, so the tmux window stays in view.
function selectSsh(tid, opts) { selectSesTab({ kind: 'ssh', id: tid }, opts); }
function selectRdp(tid, opts) { selectSesTab({ kind: 'rdp', id: tid }, opts); }
function selectSesTab(tab, { here = false } = {}) {
  closePages();
  const other = cellOf(tab);
  if (other && other !== activeCell) { focusCell(other); return; }
  const home = !other && homeOf(tab); // on a cell's bar in a split area: it shows in that cell
  if (home) activeCell = home;
  // A single cell showing a window: the session opens beside it. A split area keeps a new tab in the
  // focused cell, on its bar.
  else if (!other && !here && allCells().length < 2 && activeCell.tab && activeCell.tab.kind === 'window') {
    const beside = allCells().filter((c) => c.tab && c.tab.kind !== 'window').pop();
    if (beside) { activeCell = beside; showTab(beside, tab); return; }
    const fresh = WaLayout.cell('c' + ++layoutSeq);
    layout = WaLayout.split(layout, activeCell.id, 'right', fresh, 's' + layoutSeq);
    activeCell = fresh;
    drawLayout();
    showTab(fresh, tab);
    return;
  }
  const was = activeCell.tab;
  if (was && was.kind === 'window') windowBeforeSsh = { session: was.session, window: was.window };
  showTab(activeCell, tab);
}

function sshEnded(tid, x) {
  const tab = sshTabs.find((t) => t.tid === tid);
  const t = terms.get(tid);
  if (!tab || !t) return;
  tab.ended = true;
  sshStats.delete(tid);
  renderCellStats();
  const msg = !x.key ? `접속이 끝났습니다 (종료 코드 ${x.code}). Enter를 누르면 다시 접속합니다.`
    : x.code === 0 ? 'SSH 키를 등록했습니다. 다음부터 비밀번호 없이 접속합니다. Enter를 누르면 접속합니다.'
      : `SSH 키를 등록하지 못했습니다 (종료 코드 ${x.code}). Enter를 누르면 그냥 접속합니다.`;
  t.term.write(`\r\n\x1b[90m[${msg}]\x1b[0m\r\n`);
  renderMainTabs();
}

function sshTabButton(x, split) {
  const tab = { kind: 'ssh', id: x.tid };
  const on = split ? !!cellOf(tab) : same(current, tab);
  const b = el('button', 'ssh' + (on ? ' on' : cellOf(tab) ? ' in-cell' : '') + (x.ended ? ' ended' : '') + (inBroadcast(x) ? ' bcast' : ''));
  b.addEventListener('contextmenu', (e) => { e.preventDefault(); sshTabMenu(e, x); });
  const s = sessions.find((y) => y.id === x.sid);
  b.title = (s ? sesTarget(s) : x.name) + (x.ended ? ' · 연결 끝남 (Enter로 다시 접속)' : '');
  b.append(icon('key'), keepText(el('span', 'label', x.name)));
  const close = el('span', 'x', '×');
  close.title = x.ended ? '탭 닫기' : '접속을 끊고 탭 닫기';
  close.addEventListener('click', (e) => { e.stopPropagation(); askCloseSsh(x); });
  b.appendChild(close);
  b.addEventListener('click', () => clickTab(tab));
  b.addEventListener('auxclick', (e) => { if (e.button === 1) askCloseSsh(x); }); // middle click
  splitDragButton(b, tab);
  return b;
}

async function askCloseSsh(x) {
  if (x.ended || await askYes(`${x.name} 접속을 끊고 탭을 닫을까요?`, '끊고 닫기')) { if (sshTabs.includes(x)) closeSshTab(x); }
}

// Ends the tab's ssh and drops its terminal. In a split area the cell that showed it goes on to the next tab
// of its bar, or closes when it had no other; otherwise the screen moves to the next session tab, else a tmux
// tab.
function closeSshTab(x) {
  const i = sshTabs.indexOf(x);
  if (i < 0) return;
  const tab = { kind: 'ssh', id: x.tid };
  pinTabs();
  const strip = allCells().length > 1 && cellOf(tab) ? stripOf(cellOf(tab)) : null; // before it leaves
  sshTabs.splice(i, 1);
  tabHome.delete(WaCellTabs.key(tab));
  sshStats.delete(x.tid);
  broadcast.off.delete(x.tid);
  broadcast.added.delete(x.tid);
  hl.delete(x.tid);
  dropCmdPanel(x.tid);
  const c = cellOf(tab);
  const t = terms.get(x.tid);
  // Focus leaves the terminal before it goes: removing the focused textarea (or the password input of a
  // prompt, where Chromium turned the IME off) can leave the IME off in the terminal focused next.
  if (t && t.el.contains(document.activeElement)) document.activeElement.blur();
  if (t) { t.term.dispose(); t.el.remove(); terms.delete(x.tid); }
  wa.closeTerm(x.tid);
  if (c) c.term = null;
  if (c && strip) { showNextInCell(c, strip, tab); return; }
  if (!c) { render(); return; }
  const next = sshTabs[i] || sshTabs[i - 1];
  if (next) { selectSsh(next.tid); return; }
  if (rdpTabs.length) { selectRdp(rdpTabs[rdpTabs.length - 1].tid); return; }
  const w = [windowBeforeSsh, ...mainTabs.slice().reverse()].find((y) => y && mainTabs.some((z) => same(tabWin(z), tabWin(y))));
  if (w) { selectWindow(w.session, w.window); return; }
  c.tab = null;
  syncCells(false);
  emptyMain();
}

// --- commands to a session: the panel under its terminal ------------------------------------------------
// 명령 on the line under a session's terminal opens a panel: a command typed there runs over an ssh of its
// own (lib/exec.js, not in the terminal's shell, no input), and its output, exit code and time show as one
// block per run. Up/Down walk the session's earlier commands (kept on this PC, the last 50).

const sshCmd = new Map(); // terminal id -> { open, el, input, out, runs: [{ id, block, pre, state, running }] }
const CMD_HIST_MAX = 50;
const CMD_RUNS_MAX = 30;
let cmdSeq = 0;
const cmdRuns = new Map(); // run id -> its run, for the output that streams in

function cmdToggle(tid) {
  const st = sshCmd.get(tid);
  const b = el('button', 'cmd-toggle' + (st && st.open ? ' on' : ''), '명령');
  b.title = '이 세션의 서버에 명령을 보내고 결과를 봅니다 (별도 ssh, 터미널과 따로)';
  b.addEventListener('click', (e) => { e.stopPropagation(); toggleCmdPanel(tid); });
  return b;
}

function toggleCmdPanel(tid, open) {
  const st = cmdState(tid);
  st.open = open == null ? !st.open : open;
  renderCellStats();
  fitAll();
  requestAnimationFrame(fitAll);
  if (st.open) st.input.focus(); else focusTerminal();
}

// The panel goes under the terminal of the cell showing its tab, while it is open.
function placeCmdPanel(c) {
  const st = c.term && sshCmd.get(c.term);
  const want = st && st.open ? st.el : null;
  for (const x of c.el.querySelectorAll(':scope > .cmd-panel')) if (x !== want) x.remove();
  if (want && want.parentNode !== c.el) {
    const typing = document.activeElement === st.input; // moving the panel to another cell blurs its input
    c.el.insertBefore(want, c.bar);
    if (typing) st.input.focus();
  }
}

function dropCmdPanel(tid) {
  const st = sshCmd.get(tid);
  if (!st) return;
  for (const r of st.runs) if (r.running) wa.sshExecStop(r.id);
  st.el.remove();
  sshCmd.delete(tid);
}

function cmdHistory(sid) { return (load('wa.sshCmdHist', {})[sid] || []); }
function pushCmdHistory(sid, cmd) {
  const all = load('wa.sshCmdHist', {});
  all[sid] = [...(all[sid] || []).filter((x) => x !== cmd), cmd].slice(-CMD_HIST_MAX);
  save('wa.sshCmdHist', all);
}

function cmdState(tid) {
  let st = sshCmd.get(tid);
  if (st) return st;
  const tab = () => sshTabs.find((t) => t.tid === tid);
  const box = el('div', 'cmd-panel');
  const out = el('div', 'cmd-out');
  out.append(el('div', 'cmd-empty', '명령은 이 세션 설정으로 ssh를 하나 더 열어 계정의 셸에서 실행합니다. 터미널의 현재 폴더나 sudo 상태는 이어지지 않고, 입력을 기다리는 명령은 입력 없이 끝납니다. 비밀번호를 묻는 sudo는 실패하니 sudo -n으로 되는 명령만 보내세요. 출력은 4MB까지 받습니다.'));
  const input = el('input', 'cmd-input');
  input.placeholder = '명령을 입력하고 Enter (↑↓ 이전 명령, Esc 터미널로)';
  input.spellcheck = false;
  const bSend = el('button', null, '보내기');
  const bStop = el('button', null, '중지');
  const bClear = el('button', null, '지우기');
  const bClose = el('button', 'x', '×');
  bStop.disabled = true;
  bClose.title = '닫기 (결과는 남습니다)';
  const row = el('div', 'cmd-row');
  row.append(el('span', 'cmd-prompt', '$'), input, bSend, bStop, bClear, bClose);
  box.append(out, row);
  st = { open: false, el: box, input, out, runs: [], hist: -1, draft: '' };
  sshCmd.set(tid, st);

  const busy = () => st.runs.some((r) => r.running);
  const sync = () => { bStop.disabled = !busy(); };
  const send = () => {
    const cmd = input.value.trim();
    const t = tab();
    if (!cmd || !t) return;
    pushCmdHistory(t.sid, cmd);
    st.hist = -1;
    input.value = '';
    runCmd(tid, st, cmd).finally(sync);
    sync();
  };
  bSend.addEventListener('click', send);
  bStop.addEventListener('click', () => { for (const r of st.runs) if (r.running) wa.sshExecStop(r.id); input.focus(); });
  bClear.addEventListener('click', () => {
    st.runs = st.runs.filter((r) => r.running);
    out.replaceChildren(...st.runs.map((r) => r.block));
    input.focus();
  });
  bClose.addEventListener('click', () => toggleCmdPanel(tid, false));
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const t = tab();
    if (e.key === 'Enter') { e.preventDefault(); send(); return; }
    if (e.key === 'Escape') { e.preventDefault(); focusTerminal(); return; }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && t) {
      const h = cmdHistory(t.sid);
      if (!h.length) return;
      e.preventDefault();
      if (st.hist < 0) st.draft = input.value;
      const i = e.key === 'ArrowUp' ? (st.hist < 0 ? h.length - 1 : Math.max(0, st.hist - 1)) : st.hist < 0 ? -1 : st.hist + 1;
      st.hist = i >= h.length ? -1 : i;
      input.value = st.hist < 0 ? st.draft : h[st.hist];
      input.setSelectionRange(input.value.length, input.value.length);
    }
  });
  return st;
}

async function runCmd(tid, st, cmd) {
  const id = 'run-' + Date.now().toString(36) + (cmdSeq++).toString(36);
  const block = el('div', 'cmd-run');
  const head = el('div', 'cmd-head');
  const state = el('span', 'cmd-state running', '실행 중');
  const copy = el('button', 'cmd-copy', '복사');
  const pre = el('pre', 'cmd-text term-out');
  head.append(keepText(el('span', 'cmd-line', '$ ' + cmd)), state, copy);
  block.append(head, pre);
  copy.addEventListener('click', () => { wa.writeClipboard(pre.textContent); flash('출력을 복사했습니다', 'info'); });
  const run = { id, block, pre, state, running: true };
  st.out.querySelector('.cmd-empty')?.remove();
  st.runs.push(run);
  while (st.runs.length > CMD_RUNS_MAX) { const old = st.runs.findIndex((r) => !r.running); if (old < 0) break; st.runs[old].block.remove(); st.runs.splice(old, 1); }
  st.out.append(block);
  st.out.scrollTop = st.out.scrollHeight;
  cmdRuns.set(id, run);
  const t0 = Date.now();
  const tick = setInterval(() => { state.textContent = `실행 중 ${Math.round((Date.now() - t0) / 1000)}초`; }, 1000);
  try {
    const r = await wa.sshExec(tid, id, cmd);
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    const notes = [r.truncated ? `출력이 ${fmtSize(r.bytes)}를 넘어 잘랐습니다` : '', r.gap ? '출력 일부가 빠졌을 수 있습니다' : ''].filter(Boolean);
    if (r.error) { state.className = 'cmd-state error'; state.textContent = r.error; } else {
      state.className = 'cmd-state ' + (r.code === 0 ? 'ok' : 'error');
      state.textContent = `종료 코드 ${r.code == null ? '?' : r.code} · ${secs}초`;
    }
    if (notes.length) state.textContent += ' · ' + notes.join(', ');
    if (!r.error && !pre.textContent) pre.append(el('span', 'cmd-none', waTr('(출력 없음)')));
  } catch (err) {
    state.className = 'cmd-state error';
    state.textContent = errText(err);
  } finally {
    clearInterval(tick);
    run.running = false;
    cmdRuns.delete(id);
  }
}

function onCmdOut(id, text) {
  const run = cmdRuns.get(id);
  if (!run || !text) return;
  const out = run.scroll || run.block.parentNode;
  const atEnd = out && out.scrollHeight - out.scrollTop - out.clientHeight < 24;
  ansiAppend(run.pre, text, run.ansi || (run.ansi = {}));
  if (atEnd && run.follow !== false) out.scrollTop = out.scrollHeight; // a server's card stays at its first lines
}

// Command output with its SGR colors (lib/exec.js keeps only those) drawn as spans in the terminal's colors,
// and the keywords of 터미널 설정 painted where no background is set. Text only: nothing is parsed as HTML.
const ANSI_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
function ansiColor(n) {
  const t = window.WA_TERM_COLORS || {};
  if (n < 16) { const k = ANSI_NAMES[n % 8]; return (n < 8 ? t[k] : t['bright' + k[0].toUpperCase() + k.slice(1)]) || null; }
  if (n < 232) { const v = n - 16; const c = (x) => (x ? 55 + x * 40 : 0); return `rgb(${c(Math.floor(v / 36))},${c(Math.floor(v / 6) % 6)},${c(v % 6)})`; }
  const g = 8 + (n - 232) * 10;
  return `rgb(${g},${g},${g})`;
}
function ansiSgr(st, params) {
  const p = params === '' ? [0] : params.split(/[;:]/).map((x) => Number(x) || 0);
  for (let i = 0; i < p.length; i++) {
    const n = p[i];
    if (n === 0) { for (const k of Object.keys(st)) delete st[k]; } else if (n === 1) st.bold = true;
    else if (n === 2) st.dim = true; else if (n === 3) st.italic = true; else if (n === 4) st.under = true;
    else if (n === 7) st.inverse = true; else if (n === 22) { st.bold = false; st.dim = false; } else if (n === 23) st.italic = false;
    else if (n === 24) st.under = false; else if (n === 27) st.inverse = false;
    else if (n >= 30 && n <= 37) { st.fg = ansiColor(n - 30); st.fgN = n - 30; } else if (n >= 90 && n <= 97) { st.fg = ansiColor(n - 82); st.fgN = null; }
    else if (n >= 40 && n <= 47) st.bg = ansiColor(n - 40); else if (n >= 100 && n <= 107) st.bg = ansiColor(n - 92);
    else if (n === 39) { st.fg = null; st.fgN = null; } else if (n === 49) st.bg = null;
    else if (n === 38 || n === 48) {
      let c = null;
      if (p[i + 1] === 5) { c = ansiColor(p[i + 2] || 0); i += 2; } else if (p[i + 1] === 2) { c = `rgb(${p[i + 2] || 0},${p[i + 3] || 0},${p[i + 4] || 0})`; i += 4; }
      if (n === 38) { st.fg = c; st.fgN = null; } else st.bg = c;
    }
  }
}
function ansiAppend(pre, text, st) {
  const c = hlSettings();
  const frag = document.createDocumentFragment();
  const put = (t) => {
    if (!t) return;
    const styled = st.fg || st.bg || st.bold || st.dim || st.italic || st.under || st.inverse;
    const parts = [];
    if (c.on && hlRe && !st.bg && !st.inverse) {
      let last = 0;
      t.replace(hlRe, (w, at) => { parts.push([t.slice(last, at), null], [w, c.color.get(w.toLowerCase()) || 'red']); last = at + w.length; return w; });
      parts.push([t.slice(last), null]);
    } else parts.push([t, null]);
    for (const [x, kw] of parts) {
      if (!x) continue;
      if (!styled && !kw) { frag.appendChild(document.createTextNode(x)); continue; }
      const span = el('span', kw ? 'kw kw-' + kw : null, x);
      const base = st.bold && st.fgN != null ? ansiColor(st.fgN + 8) : st.fg; // bold in the bright color, as xterm draws it
      const fg = st.inverse ? (st.bg || 'var(--term-bg)') : base;
      const bg = st.inverse ? (st.fg || 'var(--term-fg)') : st.bg;
      if (fg) span.style.color = fg;
      if (bg) span.style.background = bg;
      if (st.bold) span.style.fontWeight = '700';
      if (st.dim) span.style.opacity = '.7';
      if (st.italic) span.style.fontStyle = 'italic';
      if (st.under) span.style.textDecoration = 'underline';
      frag.appendChild(span);
    }
  };
  const re = /\x1b\[([0-9;:]*)m/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) { put(text.slice(last, m.index)); ansiSgr(st, m[1]); last = m.index + m[0].length; }
  put(text.slice(last));
  pre.appendChild(frag);
}

// --- terminal tools, like SecureCRT's: a button bar, typing into several session tabs at once, keyword colors --
// The bar (under the tabs) holds saved commands: a click types one into the focused terminal. 동시 입력 sends
// what is typed (or pasted, or a button) in one open SSH tab to every other live one in the group too; a tab
// leaves the group from its menu. Keywords (error, denied...) get a background color in SSH tabs, on their
// way into the terminal; full-screen programs (vim, top: the alternate screen) are left alone.

// A tab joins once its login is over (its server figures came: a key registration or a password prompt never
// gets keys typed elsewhere), or when the user adds it from its menu; off: ids left out by the user.
const broadcast = { on: false, off: new Set(), added: new Set() };
const liveSshTabs = () => sshTabs.filter((x) => !x.ended && !x.key);
const inBroadcast = (x) => broadcast.on && !x.ended && !x.key && !broadcast.off.has(x.tid) && (x.loggedIn || broadcast.added.has(x.tid));
// What xterm answers by itself (mouse and focus reports, cursor position, device attributes, OSC/DCS
// replies) belongs to its own terminal only.
const TERM_REPORT = /^(?:\x1b\[(?:<[\d;]*[Mm]|M[\s\S]{3}|[IO]|\d+;\d+R|[?>=][\d;]*c|\??[\d;]*[n$]y?|\d+;\d+;\d+t)|\x1b[\]P][\s\S]*)$/;

function fanOut(id, d) {
  if (!broadcast.on || !id.startsWith('ssh-') || TERM_REPORT.test(d)) return;
  const from = sshTabs.find((x) => x.tid === id);
  if (!from || !inBroadcast(from)) return;
  for (const x of sshTabs) {
    if (x === from || !inBroadcast(x)) continue;
    const t = terms.get(x.tid);
    if (t && (!t.gate || t.gate(d))) wa.input(x.tid, d);
  }
}

function setBroadcast(on) {
  broadcast.on = on;
  renderMainTabs();
  focusTerminal();
}

function sshTabMenu(e, x) {
  const items = [{ label: '탭 닫기', run: () => askCloseSsh(x) }];
  if (broadcast.on && !x.ended && !x.key) items.unshift(inBroadcast(x)
    ? { label: '동시 입력에서 빼기', run: () => { broadcast.off.add(x.tid); broadcast.added.delete(x.tid); renderMainTabs(); } }
    : { label: x.loggedIn ? '동시 입력에 넣기' : '동시 입력에 넣기 (로그인이 끝났을 때만)', run: () => { broadcast.off.delete(x.tid); broadcast.added.add(x.tid); renderMainTabs(); },
      title: x.loggedIn ? '' : '서버 지표가 아직 없어 로그인이 끝났는지 모릅니다. 비밀번호를 묻는 중이면 다른 탭의 입력이 그 프롬프트에 들어갑니다' });
  showMenu(e, items);
}

// Saved buttons: { label, text, enter } in this PC's storage. Each line of text is typed as one command.
const loadButtons = () => load('wa.buttons', []);
const saveButtons = (list) => { save('wa.buttons', list); renderToolBar(); };
const buttonData = (b) => b.text.replace(/\r\n?/g, '\n').split('\n').join('\r') + (b.enter ? '\r' : '');

function sendButton(b) {
  const id = activeCell && activeCell.term;
  const t = id && terms.get(id);
  if (!t) { flash('명령을 보낼 터미널이 없습니다'); return; }
  const tab = sshTabs.find((x) => x.tid === id);
  if (tab && tab.ended) { flash('연결이 끝난 탭입니다. Enter로 다시 접속하세요'); return; }
  const d = buttonData(b);
  wa.input(id, d);
  fanOut(id, d);
  t.term.focus();
}

function setToolBar(on) { save('wa.toolBar', on); render(); requestAnimationFrame(fitAll); }

// tmux pane splits from the button bar, for users who do not know tmux's keys: the pane the focused cell's
// tmux terminal shows. dir: 'h' left/right, 'v' top/bottom. One at a time (a double click splits once); the
// terminal gets the keys back unless another cell was chosen meanwhile.
let paneBusy = false;
async function paneAction(run) {
  const id = activeCell && activeCell.term;
  if (!isTmux(id)) { flash('작업 서버의 창에서만 쓸 수 있습니다'); return; }
  if (paneBusy) return;
  paneBusy = true;
  try { await run(id); } catch (err) { flash(errText(err)); } finally { paneBusy = false; }
  if (activeCell && activeCell.term === id) terms.get(id)?.term.focus();
}

const splitPane = (dir) => paneAction(async (id) => {
  try { await wa.splitPane(id, dir); } catch (err) { throw new Error('화면을 나누지 못했습니다: ' + errText(err)); }
});

const closePane = () => paneAction(async (id) => {
  try {
    const p = await wa.paneInfo(id);
    if (p.panes < 2) { flash('나눈 화면이 없습니다'); return; }
    if (!await askYes(`선택된 화면을 닫을까요?\n그 안에서 실행 중인 ${p.command || '프로그램'}도 끝납니다.`, '닫기')) return;
    await wa.killPane(id, p.pane);
  } catch (err) { throw new Error('화면을 닫지 못했습니다: ' + errText(err)); }
});

// 요청 기록 (lib/prompts.js): the requests made to the agent of the pane the focused cell shows, the conversation
// now first and open, then the folder's earlier ones, newest first; each request can be copied.
let historyBusy = false;
async function showHistory() {
  const id = activeCell && activeCell.term;
  if (!isTmux(id)) { flash('작업 서버의 창에서만 쓸 수 있습니다'); return; }
  if (historyBusy) return;
  historyBusy = true;
  try { historyBox(await wa.paneHistory(id)); } catch (err) { flash('요청 기록을 읽지 못했습니다: ' + errText(err)); } finally { historyBusy = false; }
}

// 남은 일 요약 (main.js paneSummary, lib/summary.js): a Claude pane's transcript summarised on the server by a separate
// claude -p, nothing typed into that Claude. summaryPane: the window's Claude to summarise (its active pane when that runs
// Claude, else its first Claude), null without one (a Codex has no transcript to read).
function summaryPane(w) {
  const cl = ((w && w.agents) || []).filter((a) => a.kind === 'claude');
  if (!cl.length) return null;
  return (cl.find((a) => a.pane === w.activePane) || cl[0]).pane;
}
// The focused cell's window and its Claude, for the button bar; null when it shows no Claude.
function summaryTarget() {
  const t = activeCell && activeCell.tab;
  if (!t || t.kind !== 'window') return null;
  const p = projectOf(t.session);
  const w = p && p.windows.find((x) => x.index === t.window);
  const pane = summaryPane(w);
  return pane ? { session: t.session, window: t.window, pane, label: w.name } : null;
}
const summaryOpen = new Set(); // panes whose dialog is open: a second click does not open another
function showSummary(session, window, pane, label) {
  if (summaryOpen.has(pane)) return;
  summaryOpen.add(pane);
  const { box, close } = modalBox('남은 일 요약');
  box.classList.add('summary');
  box.tabIndex = -1;
  const body = el('div', 'sum-body');
  const buttons = el('div', 'buttons');
  const again = el('button', null, '새로 요약');
  again.title = '지금까지의 대화로 다시 요약합니다';
  const bClose = el('button', 'primary', '닫기');
  buttons.append(again, bClose);
  box.append(el('p', 'muted', label || ''), body, buttons);
  bClose.addEventListener('click', close);
  let gone = false; // closed (닫기, Escape): a late answer is dropped
  new MutationObserver((_m, obs) => { if (!box.isConnected) { gone = true; summaryOpen.delete(pane); obs.disconnect(); } }).observe(document.body, { childList: true });
  const load = async (fresh) => {
    again.disabled = true;
    body.replaceChildren(el('p', 'muted', '요약하는 중입니다… 보통 10~40초 걸립니다.'));
    try {
      const r = await wa.paneSummary(session, window, pane, fresh);
      if (gone) return;
      if (r.none) { body.replaceChildren(el('p', 'muted', '이 칸에서 Claude의 대화 기록을 찾지 못했습니다.')); return; }
      const parts = [];
      if (r.status) parts.push(el('p', 'sum-status', r.status));
      for (const [key, title] of [['done', '한 일'], ['todo', '남은 일'], ['mine', '내가 할 일']]) {
        parts.push(el('h3', 'sum-head' + (key === 'mine' && r.mine.length ? ' mine' : ''), title));
        if (!r[key].length) parts.push(el('p', 'muted', '없음'));
        else { const ul = el('ul', 'sum-list'); for (const t of r[key]) ul.append(el('li', null, t)); parts.push(ul); }
      }
      parts.push(el('p', 'muted', `${historyWhen(r.at)}에 요약${r.cached ? ' (그 뒤로 대화가 없어 그대로 보여 줍니다)' : ''}`));
      body.replaceChildren(...parts);
    } catch (err) {
      if (!gone) body.replaceChildren(el('p', 'ses-error', '요약하지 못했습니다: ' + errText(err)));
    } finally { again.disabled = false; }
  };
  again.addEventListener('click', () => load(true));
  bClose.focus();
  load(false);
}

const AGENT_NAMES = { claude: 'Claude', codex: 'Codex' };
function historyWhen(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function historyBox(r) {
  const { box, close } = modalBox('요청 기록');
  box.classList.add('history');
  box.tabIndex = -1; // a click on the text keeps the focus in the box, so Escape still closes it
  box.append(el('p', 'muted', (r.agent ? `${AGENT_NAMES[r.agent]} · ` : '') + (r.folder || '')
    + (r.agent ? '' : '\n이 화면에는 Claude·Codex가 돌고 있지 않아 이 폴더에서 한 요청만 보여 줍니다.')));
  const list = el('div', 'hist-list');
  if (!r.sessions.length) list.append(el('p', 'muted', '이 폴더에서 한 요청 기록이 없습니다.'));
  for (const s of r.sessions) {
    const d = el('details', 'hist-ses' + (s.current ? ' current' : ''));
    const sum = el('summary');
    const first = s.prompts.find((p) => !p.text.startsWith('/')) || s.prompts[0];
    const title = s.current ? (r.guess ? '지금 대화 (추정)' : '지금 대화') : (s.name || (first ? first.text.split('\n')[0] : '(요청 없음)'));
    sum.append(el('span', 'hist-agent', AGENT_NAMES[s.agent] || s.agent), el('span', 'hist-when', historyWhen(s.last)),
      el('span', 'hist-title', title), el('span', 'hist-count', `${s.count}개`));
    sum.title = `${AGENT_NAMES[s.agent] || s.agent} 대화 ${s.id}` + (s.current && r.guess
      ? '\nCodex는 어느 대화를 열고 있는지 알리지 않아, 이 프로세스가 시작된 뒤 이 폴더에서 가장 최근에 쓰인 대화를 지금 대화로 봅니다' : '');
    d.append(sum);
    // Drawn on first opening: a folder may hold thousands of requests.
    const fill = () => {
      if (d.dataset.filled) return;
      d.dataset.filled = '1';
      if (!s.prompts.length) d.append(el('p', 'muted', '아직 요청이 없습니다.'));
      if (s.count > s.prompts.length) d.append(el('p', 'muted', `최근 ${s.prompts.length}개만 보입니다.`));
      for (const p of s.prompts) {
        const item = el('div', 'hist-item');
        const b = el('button', 'hist-copy', '복사');
        b.addEventListener('click', () => { wa.writeClipboard(p.text); flash('요청을 복사했습니다', 'info'); });
        item.append(el('div', 'hist-head', historyWhen(p.ts)), b, keepText(el('div', 'hist-text', p.text)));
        d.append(item);
      }
    };
    d.addEventListener('toggle', () => { if (d.open) fill(); });
    if (s.current || (!r.current && s === r.sessions[0])) { d.open = true; fill(); }
    list.append(d);
  }
  const buttons = el('div', 'buttons');
  const bClose = el('button', null, '닫기');
  bClose.addEventListener('click', close);
  buttons.append(bClose);
  box.append(list, buttons);
  bClose.focus();
  const cur = list.querySelector('details[open]');
  if (cur) cur.lastElementChild.scrollIntoView({ block: 'end' });
}

// The CPU temperature of one saved session beside the right panel's 도구 title (main.js startTemp, lib/temp.js);
// the panel is narrow, so the server's name is in the tooltip.
let tempBadge = { sid: null };
function tempBadgeEl() {
  const x = tempBadge;
  const t = x.temp;
  const fresh = t && !x.note && !x.stopped;
  const b = el('span', 'tb-temp ' + (fresh ? t.level : 'off'));
  b.append(icon('thermo'), el('span', 'tb-temp-val', t ? `${t.c}°C` : '–'));
  const lines = [`${x.name} (${x.host}) CPU 온도`];
  if (t) {
    lines.push(...t.sensors.map((y) => `${y.name}: ${y.c}°C`));
    lines.push(`10초마다 갱신, 마지막 ${new Date(t.at).toLocaleTimeString(WA_LOCALE, { hour12: false })}`);
  }
  if (x.note) lines.push('', x.note);
  lines.push('', '오른쪽 클릭: 다시 읽기, 끄기');
  b.title = lines.join('\n');
  const menu = (e) => {
    e.preventDefault();
    showMenu(e, [
      { label: '다시 읽기', run: () => wa.tempRestart().catch((err) => flash('온도를 다시 읽지 못했습니다: ' + errText(err))), title: '서버에 다시 접속해 온도를 읽습니다' },
      { label: '온도 표시 끄기', run: () => wa.tempSet(null).catch((err) => flash('온도 표시를 끄지 못했습니다: ' + errText(err))) },
    ]);
  };
  b.addEventListener('contextmenu', menu);
  b.addEventListener('click', menu);
  return b;
}
function setTempBadge(x) {
  tempBadge = x || { sid: null };
  const box = $('tools-temp');
  if (box) box.replaceChildren(...(tempBadge.sid ? [tempBadgeEl()] : []));
}

function renderToolBar() {
  const bar = $('tool-bar');
  if (!bar) return;
  bar.hidden = !ready || !load('wa.toolBar', true);
  if (bar.hidden) return;
  const live = liveSshTabs();
  const group = live.filter(inBroadcast).length;
  const bc = el('button', 'tb-bcast' + (broadcast.on ? ' on' : ''), broadcast.on ? `동시 입력 켬 · ${group}개 탭` : '동시 입력');
  bc.title = broadcast.on ? '끄기. 탭을 오른쪽 클릭하면 동시 입력에서 빼거나 넣습니다' : '로그인이 끝난 SSH 탭 모두에 같은 키 입력을 보냅니다 (탭 오른쪽 클릭으로 뺄 수 있습니다)';
  bc.disabled = !broadcast.on && live.filter((x) => x.loggedIn).length < 2;
  bc.addEventListener('click', () => setBroadcast(!broadcast.on));
  const list = loadButtons();
  const btns = list.map((b, i) => {
    const x = keepText(el('button', 'tb-btn', b.label));
    x.title = b.text + (b.enter ? '\n(끝에 Enter)' : '') + '\n오른쪽 클릭: 편집, 옮기기, 삭제';
    x.addEventListener('click', () => sendButton(b));
    x.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const move = (to) => { const l = loadButtons(); const [y] = l.splice(i, 1); l.splice(to, 0, y); saveButtons(l); };
      showMenu(e, [
        { label: '편집', run: () => editButton(i) },
        ...(i > 0 ? [{ label: '왼쪽으로', run: () => move(i - 1) }] : []),
        ...(i < list.length - 1 ? [{ label: '오른쪽으로', run: () => move(i + 1) }] : []),
        { label: '삭제', run: async () => { if (await askYes(`'${b.label}' 버튼을 지울까요?`, '지우기')) { const l = loadButtons(); l.splice(i, 1); saveButtons(l); } } },
      ]);
    });
    return x;
  });
  const add = el('button', 'tb-add', '+ 버튼');
  add.title = '자주 쓰는 명령을 버튼으로 저장합니다';
  add.addEventListener('click', () => editButton(null));
  const gear = el('button', 'tb-gear', '⚙');
  gear.title = '키워드 강조, 세션 로그';
  gear.addEventListener('click', () => termSettings());
  // Splits only where the focused cell shows a tmux window of the work server.
  // Icons; the tooltip says what each does.
  const panes = mode === 'tmux' && isTmux(activeCell && activeCell.term) ? [
    ['splitH', '좌우 분할: 선택된 화면을 왼쪽·오른쪽으로 나눕니다 (단축키 Ctrl+b 다음 |)', () => splitPane('h')],
    ['splitV', '상하 분할: 선택된 화면을 위·아래로 나눕니다 (단축키 Ctrl+b 다음 -)', () => splitPane('v')],
    ['paneClose', '분할 닫기: 선택된 화면을 닫습니다. 나눈 화면 사이는 마우스 클릭으로 옮기고 경계선을 끌어 크기를 바꿉니다', () => closePane()],
    ['history', '요청 기록: 선택된 화면의 Claude·Codex에게 한 요청을 봅니다. 같은 폴더의 이전 대화도 함께 보입니다', () => showHistory()],
    ...(summaryTarget() ? [['summary', '남은 일 요약: 선택된 화면의 Claude가 한 일, 남은 일, 내가 할 일을 짧게 정리해 봅니다. Claude에게 입력하지 않습니다', () => { const x = summaryTarget(); if (x) showSummary(x.session, x.window, x.pane, x.label); }]] : []),
  ].map(([name, title, run]) => {
    const b = el('button', 'tb-pane');
    b.append(icon(name));
    b.title = title;
    b.setAttribute('aria-label', title.slice(0, title.indexOf(':')));
    b.addEventListener('click', run);
    return b;
  }) : [];
  // The focused tmux window's folder (its active pane's, else its project's) at the bar's left end.
  const t = activeCell && activeCell.tab;
  const proj = t && t.kind === 'window' ? projectOf(t.session) : null;
  const win = proj && proj.windows.find((w) => w.index === t.window);
  const dirPath = (win && win.dir) || (proj && proj.main) || '';
  const dir = dirPath ? el('span', 'tb-dir') : null;
  if (dir) {
    dir.append(icon('folder'), el('span', null, dirPath.split('/').filter(Boolean).pop() || dirPath));
    dir.title = dirPath;
  }
  bar.replaceChildren(...(dir ? [dir, el('span', 'tb-sep')] : []), bc, el('span', 'tb-sep'), ...btns, add, el('span', 'tb-fill'), ...panes, ...(panes.length ? [el('span', 'tb-sep')] : []), gear);
  bar.oncontextmenu = (e) => { if (e.target === bar || e.target.classList.contains('tb-fill')) { e.preventDefault(); showMenu(e, [{ label: '버튼 바 숨기기', run: () => setToolBar(false), title: '도구 패널의 "버튼 바 보이기"로 다시 켭니다' }]); } };
}

function modalBox(title) {
  const back = el('div', 'modal-back');
  const box = el('div', 'modal');
  box.appendChild(el('h2', null, title));
  back.appendChild(box);
  document.body.appendChild(back);
  const close = () => { back.remove(); focusTerminal(); };
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  return { box, close };
}

// A yes/no question in the page (common.js askYesBox, not window.confirm); focus goes back where it was, else
// to the focused cell's terminal unless settings lie over it (keys would go to a terminal not in view).
const askYes = (text, yes, no, opts) => askYesBox(text, yes, no, () => { if (!$('panes').querySelector('.page[data-kind]')) focusTerminal(); }, opts);

function editButton(i) {
  const list = loadButtons();
  const b = i == null ? { label: '', text: '', enter: true } : list[i];
  const { box, close } = modalBox(i == null ? '새 버튼' : '버튼 편집');
  const form = el('div', 'ses-form');
  const lab = (text, control, cls) => { const l = el('label', cls || 'wide'); l.append(el('span', null, text), control); form.appendChild(l); return control; };
  const label = lab('버튼 이름', Object.assign(el('input'), { value: b.label, placeholder: '예: 디스크' }));
  const text = lab('보낼 명령 (여러 줄이면 줄마다 하나씩)', Object.assign(el('textarea', 'tb-text'), { value: b.text, placeholder: 'df -h', spellcheck: false }));
  const l = el('label', 'check wide');
  const enter = Object.assign(el('input'), { type: 'checkbox', checked: b.enter !== false });
  l.append(enter, el('span', null, '끝에 Enter (바로 실행)'));
  form.appendChild(l);
  const error = el('p', 'ses-error');
  const buttons = el('div', 'buttons');
  const ok = el('button', 'primary', '저장');
  const no = el('button', null, '취소');
  buttons.append(ok, no);
  box.append(form, el('p', 'muted', '누르면 지금 보고 있는 터미널에 입력합니다. 동시 입력이 켜져 있으면 그룹의 SSH 탭 모두에 들어갑니다.\n버튼은 이 PC에 저장됩니다. 비밀번호 같은 값은 넣지 마세요.'), error, buttons);
  label.focus();
  ok.addEventListener('click', () => {
    const v = { label: label.value.trim().slice(0, 40), text: text.value.replace(/\s+$/, ''), enter: enter.checked };
    if (!v.text) { error.textContent = '보낼 명령을 입력하세요'; return; }
    if (!v.label) v.label = v.text.split('\n')[0].slice(0, 20);
    const l2 = loadButtons();
    if (i == null) l2.push(v); else l2[i] = v;
    saveButtons(l2);
    close();
  });
  no.addEventListener('click', close);
}

// 프로젝트 추가: a folder ~/project/<name> and a tmux session for work outside git, shown in the active cell.
// The same rule as remote.isProjectName, checked here first so the dialog can say what is wrong.
const PROJECT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// after(name): runs once the project is made (the guide's next step, AI 연결).
// 프로젝트 추가: one name to type, anything (한글, digits, spaces). The server folder is made from it (lib/projnames.js
// folderFor: Hangul romanized, a free name) and shown under it; 바꾸기 lets it be typed instead. A name that is not
// the folder name is kept as the project's 표시 이름.
function addProjectDialog(after) {
  const { box, close } = modalBox('프로젝트 추가');
  const form = el('div', 'ses-form');
  const l = el('label', 'wide');
  const name = Object.assign(el('input'), { placeholder: '예: 주간 보고, 2026 예산', spellcheck: false, maxLength: 40 });
  l.append(el('span', null, '이름'), name);
  const folderLine = el('div', 'pj-folder muted');
  const folderText = el('code');
  const bFolder = el('button', 'link', '바꾸기');
  bFolder.type = 'button';
  folderLine.append(el('span', null, '서버 폴더 '), folderText, bFolder);
  const fl = el('label', 'wide');
  const folder = Object.assign(el('input'), { placeholder: '영문·숫자·_·- (예: weekly-report)', spellcheck: false, maxLength: 64 });
  fl.append(el('span', null, '서버 폴더 이름'), folder);
  fl.hidden = true;
  form.append(l, folderLine, fl);
  const error = el('p', 'ses-error');
  const buttons = el('div', 'buttons');
  const fromGitLab = el('button', 'left', 'GitLab에서 가져오기');
  fromGitLab.title = 'GitLab 프로젝트를 골라 서버의 내 프로젝트 폴더(~/project)로 받습니다';
  const ok = el('button', 'primary', '만들기');
  const no = el('button', null, '취소');
  buttons.append(fromGitLab, ok, no);
  fromGitLab.addEventListener('click', () => { if (!busy) { close(); gitlabImportDialog(); } });
  if (isLocalMode()) { // the work-all Linux on this PC: a Windows folder may be a project too
    const fromWindows = el('button', 'left', 'Windows 폴더 추가');
    fromWindows.title = '이 PC에 있는 폴더를 프로젝트로 씁니다';
    fromWindows.addEventListener('click', () => { if (!busy) { close(); addWindowsFolder(); } });
    buttons.insertBefore(fromWindows, ok);
  }
  box.append(form, el('p', 'muted', '서버에 빈 폴더를 만들고 바로 엽니다.\n이름은 한글·숫자·띄어쓰기 모두 되고, 나중에 오른쪽 클릭 > 이름 변경으로 바꿀 수 있습니다.'), error, buttons);
  name.focus();
  let busy = false, custom = false, seq = 0;
  // The suggested folder for the name as typed (main.js checks the names in use).
  const suggest = async () => {
    if (custom) return;
    const n = ++seq;
    const v = name.value.trim();
    const f = v ? await wa.projectFolderFor(v).catch(() => '') : '';
    if (n !== seq || custom) return;
    folder.value = f;
    folderText.textContent = f || '(이름을 넣으면 정해집니다)';
  };
  suggest();
  name.addEventListener('input', suggest);
  bFolder.addEventListener('click', () => { custom = true; folderLine.hidden = true; fl.hidden = false; folder.focus(); folder.select(); });
  // While making it, Escape would close the dialog and hide the result: modalBox's handler bubbles after this one.
  box.addEventListener('keydown', (e) => { if (busy && e.key === 'Escape') e.stopPropagation(); }, true);
  async function submit() {
    if (busy) return;
    const label = name.value.trim().replace(/\s+/g, ' ');
    if (!label) { error.textContent = '이름을 넣으세요.'; name.focus(); return; }
    const same = tree.find((p) => projLabel(p).toLowerCase() === label.toLowerCase());
    if (same) { error.textContent = `이미 같은 이름의 프로젝트가 있습니다(서버 폴더 ${same.key}). 다른 이름을 쓰세요.`; name.focus(); return; }
    busy = true; // from here on: one submit at a time, the dialog's buttons off
    ok.disabled = no.disabled = true;
    if (!custom) await suggest();
    const v = folder.value.trim();
    if (!PROJECT_NAME_RE.test(v) || v.includes('-wt-') || v.includes('__wa')) {
      busy = false;
      ok.disabled = no.disabled = false;
      error.textContent = '서버 폴더 이름은 영문·숫자로 시작하고 영문·숫자·_·-만 씁니다(64자 이내).';
      if (!custom) bFolder.click(); else folder.focus();
      return;
    }
    ok.textContent = '만드는 중입니다…';
    error.textContent = '';
    try {
      await pickInCell((term) => wa.addProject(v, term));
      // Always: a label left from an earlier folder of that name goes (label === v clears it).
      if (label !== v || projectLabels[v]) {
        try { projectLabels = await wa.setProjectName(v, label); } catch (err) { flash('표시 이름을 저장하지 못했습니다: ' + errText(err)); }
      }
      expanded.add(v);
      save('wa.expanded', [...expanded]);
      close();
      render();
      if (after) after(v);
    } catch (err) {
      error.textContent = errText(err);
      ok.textContent = '만들기';
      if (/이미|exists/.test(errText(err)) && !custom) bFolder.click(); // a folder the list did not know: type another
    } finally { busy = false; ok.disabled = no.disabled = false; }
  }
  ok.addEventListener('click', submit);
  for (const i of [name, folder]) i.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) submit(); });
  no.addEventListener('click', close);
}

// 이름 변경 (a project with a folder): only the name shown changes (~/.work-all/project-names.json); the folder,
// its git and its tmux session keep theirs. Empty goes back to the folder name.
async function projectLabelDialog(p) {
  const r = await formDialog({ title: '이름 변경', okText: '바꾸기',
    note: `목록에 보이는 이름만 바뀝니다. 서버 폴더(${p.key})는 그대로입니다.\n비우면 폴더 이름으로 돌아갑니다.`,
    fields: [{ label: '이름', ph: projLabel(p), value: projectLabels[p.key] || '' }], enable: () => true,
    submit: ([v]) => wa.setProjectName(p.key, v) });
  if (r) { projectLabels = r; render(); }
}

// GitLab에서 가져오기: the GitLab projects this user is a member of, through the GitLab connection of 배포 현황
// (its connect form when there is none), cloned into ~/project/<path> with a tmux session each (lib/clone.js),
// one after another. A project whose folder (or a clone of it) is there already cannot be picked. The last one
// cloned is shown in the focused cell; every picked one gets its result on its row.
function gitlabImportDialog() {
  const { box, close } = modalBox('GitLab에서 가져오기');
  box.classList.add('gl-import');
  const who = el('p', 'muted');
  const main = el('div');
  box.append(who, main);
  let busy = false;
  box.addEventListener('keydown', (e) => { if (busy && e.key === 'Escape') e.stopPropagation(); }, true);
  const open = () => document.body.contains(box);
  const notConnected = (err) => /GitLab에 연결되어 있지 않습니다|HTTP 401/.test(errText(err));
  const closeRow = () => { const b = el('div', 'buttons'); const no = el('button', null, '닫기'); no.addEventListener('click', close); b.appendChild(no); return b; };

  async function start(message) {
    who.textContent = 'GitLab 연결을 확인하는 중입니다…';
    main.replaceChildren();
    let status;
    try { status = await wa.deployStatus(); } catch (err) {
      if (!open()) return;
      who.textContent = '';
      main.replaceChildren(el('p', 'ses-error', errText(err)), closeRow());
      return;
    }
    if (!open()) return;
    if (!status.connected || message) {
      who.textContent = '배포 현황과 같은 GitLab 연결을 씁니다. 여기서 연결하면 배포 현황에서도 쓸 수 있습니다.';
      main.replaceChildren(...gitlabConnectForm(status, message || status.error, () => { if (open()) start(); }), closeRow());
      return;
    }
    who.textContent = `${status.user} · ${status.url.replace(/^https:\/\//, '')}`;
    showList();
  }

  function showList() {
    const search = Object.assign(el('input'), { placeholder: '프로젝트 검색 (이름, 그룹)', spellcheck: false, maxLength: 100 });
    const list = el('ul', 'gl-list');
    const more = el('button', 'gl-more', '더 보기');
    more.hidden = true;
    const note = el('p', 'muted gl-note');
    const error = el('p', 'ses-error');
    const buttons = el('div', 'buttons');
    const count = el('span', 'muted left');
    const ok = el('button', 'primary', '가져오기');
    const no = el('button', null, '닫기');
    buttons.append(count, ok, no);
    main.replaceChildren(search, list, more, note, error, buttons);
    search.focus();

    const chosen = new Map(); // id -> project, kept across searches
    const shown = new Map(); // id -> { pick, state, result, label } of the row on the list now
    const done = new Set(); // ids cloned in this dialog
    const sync = () => {
      count.textContent = chosen.size ? `${chosen.size}개 선택` : '';
      ok.disabled = busy || !chosen.size;
    };
    sync();

    function row(p) {
      const li = el('li');
      const label = el('label', 'gl-row');
      const pick = Object.assign(el('input'), { type: 'checkbox', checked: chosen.has(p.id) });
      const text = el('div', 'gl-text');
      text.appendChild(el('div', 'gl-name', p.path_with_namespace));
      if (p.description) text.appendChild(el('div', 'gl-desc', p.description));
      const result = el('div', 'gl-result');
      result.hidden = true;
      text.appendChild(result);
      const side = el('div', 'gl-side');
      const state = el('span', 'gl-state');
      side.append(state, el('span', null, agoText(Date.parse(p.last_activity_at))));
      label.append(pick, text, side);
      li.appendChild(label);
      const off = (badge, title) => { pick.disabled = true; pick.checked = false; label.classList.add('off'); state.textContent = badge; label.title = title; };
      if (done.has(p.id) || p.present) { chosen.delete(p.id); off('있음', `~/project/${p.present || p.path}에 있습니다`); }
      else if (p.blocked) off('이름 불가', `${p.path}: 폴더 이름은 영문·숫자로 시작하고 영문·숫자·_·-만 씁니다(64자 이내, -wt- 제외)`);
      pick.disabled = pick.disabled || busy;
      pick.addEventListener('change', () => { if (pick.checked) chosen.set(p.id, p); else chosen.delete(p.id); sync(); });
      shown.set(p.id, { pick, state, result, label });
      return li;
    }

    let gen = 0;
    let next = null;
    async function load(reset) {
      if (busy) return; // while cloning, the rows carry its progress
      if (reset) { gen++; next = null; }
      const my = gen;
      const page = reset ? 1 : next;
      if (!page) return;
      more.disabled = true;
      error.textContent = '';
      note.textContent = '불러오는 중입니다…';
      try {
        const r = await wa.gitlabProjects(search.value.trim(), page);
        if (my !== gen || !open()) return;
        if (reset) { list.replaceChildren(); shown.clear(); }
        list.append(...r.rows.map(row));
        sync();
        next = r.next;
        more.hidden = !next;
        note.textContent = list.children.length ? '' : search.value.trim() ? '찾는 프로젝트가 없습니다.' : '가져올 프로젝트가 없습니다.';
      } catch (err) {
        if (my !== gen || !open()) return;
        if (notConnected(err)) { start(errText(err)); return; }
        note.textContent = '';
        error.textContent = errText(err);
      } finally { if (my === gen) more.disabled = busy; }
    }
    let typing = null;
    search.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => load(true), 300); });
    search.addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(typing); load(true); } });
    more.addEventListener('click', () => load(false));
    no.addEventListener('click', close);

    const setState = (id, badge, kind, text) => {
      const r = shown.get(id);
      if (!r) return;
      r.state.textContent = badge;
      r.state.className = 'gl-state ' + kind;
      r.result.className = 'gl-result ' + kind;
      r.result.textContent = text || '';
      r.result.hidden = !text;
    };

    ok.addEventListener('click', async () => {
      if (busy || !chosen.size) return;
      busy = true;
      clearTimeout(typing); // a search due now would rebuild the rows and drop their results
      gen++; // and so would one already asked
      sync();
      search.disabled = no.disabled = more.disabled = true;
      for (const r of shown.values()) r.pick.disabled = true;
      error.textContent = '';
      note.textContent = '';
      const items = [...chosen.values()];
      let last = null;
      let stored = false;
      let failed = 0;
      for (const [i, p] of items.entries()) {
        ok.textContent = `가져오는 중… (${i + 1}/${items.length})`;
        setState(p.id, '받는 중', 'busy');
        try {
          const r = await wa.gitlabClone(p.id, null);
          if (r.window != null) last = r;
          stored = stored || r.stored;
          done.add(p.id);
          chosen.delete(p.id);
          expanded.add(r.session);
          if (r.warning) setState(p.id, '받음', 'warn', r.warning); else setState(p.id, '완료', 'ok', `~/project/${r.session}`);
        } catch (err) {
          failed++;
          setState(p.id, '실패', 'error', errText(err));
        }
      }
      save('wa.expanded', [...expanded]);
      if (last && open()) {
        try { await pickInCell(async (term) => { await wa.select(last.session, last.window, term); return last; }); } catch (err) { error.textContent = errText(err); }
      }
      busy = false;
      ok.textContent = '가져오기';
      search.disabled = no.disabled = false;
      more.disabled = false;
      for (const [id, r] of shown) {
        if (done.has(id)) { r.pick.checked = false; r.label.classList.add('off'); } else if (!r.label.classList.contains('off')) r.pick.disabled = false;
      }
      sync();
      const got = items.length - failed;
      note.textContent = (got ? `${got}개를 가져왔습니다.` : '') + (failed ? ` ${failed}개는 가져오지 못했습니다.` : '') +
        (stored ? '\nGitLab 토큰을 서버 계정의 ~/.git-credentials에 저장했습니다. 터미널에서 pull·push할 때 다시 묻지 않습니다.' : '');
    });

    load(true);
  }

  start();
}

// 삭제…: a plain project folder (lib/remote.js deleteProjectScript) goes to ~/.wa-trash after a confirmation
// that names the tmux windows it closes. Its tabs and cells go, and its saved sidebar state.
function deleteProjectDialog(p) {
  const { box, close } = modalBox('프로젝트 삭제');
  const agents = p.windows.filter((w) => w.claude || w.codex).length;
  // A name with '.' has no tmux session of its own (lib/remote.js deleteProjectScript leaves sessions alone).
  const windows = p.key.includes('.') ? '이름에 .이 있어 열린 창은 그대로 둡니다.' : `창 ${p.windows.length}개가 닫힙니다.`;
  box.appendChild(el('p', null, `${projLabel(p)} 프로젝트를 휴지통으로 옮길까요?\n${windows}`));
  if (agents) box.appendChild(el('p', 'warn', `그중 Claude/Codex 실행 중 ${agents}개`));
  box.appendChild(el('p', 'muted', `폴더는 ~/.wa-trash/${p.key}-<시각>으로 옮겨지고, mv로 되살릴 수 있습니다.`));
  const error = el('p', 'ses-error');
  const buttons = el('div', 'buttons');
  const ok = el('button', 'danger', '삭제');
  const no = el('button', null, '취소');
  buttons.append(ok, no);
  box.append(error, buttons);
  no.focus();
  let busy = false;
  box.addEventListener('keydown', (e) => { if (busy && e.key === 'Escape') e.stopPropagation(); }, true);
  ok.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    ok.disabled = no.disabled = true;
    ok.textContent = '옮기는 중입니다…';
    error.textContent = '';
    try {
      const r = await wa.deleteProject(p.key);
      forgetProject(p);
      close();
      flash('휴지통으로 옮겼습니다: ' + r.trash, 'info');
    } catch (err) {
      error.textContent = errText(err);
      ok.textContent = '삭제';
    } finally { busy = false; ok.disabled = no.disabled = false; }
  });
  no.addEventListener('click', close);
}

// 세션 종료…: ends the row's tmux session after a confirmation that counts its windows and running agents;
// its tabs go. A project folder stays (opening the project again starts a new session).
function killSessionDialog(p) {
  const { box, close } = modalBox(p.main ? '프로젝트 작업 닫기' : '작업 공간 닫기');
  const agents = p.windows.filter((w) => w.claude || w.codex).length;
  box.appendChild(el('p', null, `${p.main ? `${projLabel(p)} 프로젝트의 창을 모두` : `${p.name} 작업 공간을`} 닫을까요?\n창 ${p.windows.length}개가 닫히고, 그 안에서 돌던 작업도 끝납니다.`));
  if (agents) box.appendChild(el('p', 'warn', `그중 Claude/Codex 실행 중 ${agents}개`));
  if (p.main) box.appendChild(el('p', 'muted', `서버의 프로젝트 폴더(~/project/${p.key})와 파일은 그대로 남습니다. 프로젝트를 다시 열면 새로 시작합니다.`));
  const error = el('p', 'ses-error');
  const buttons = el('div', 'buttons');
  const ok = el('button', 'danger', '닫기');
  const no = el('button', null, '취소');
  buttons.append(ok, no);
  box.append(error, buttons);
  no.focus();
  let busy = false;
  box.addEventListener('keydown', (e) => { if (busy && e.key === 'Escape') e.stopPropagation(); }, true);
  ok.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    ok.disabled = no.disabled = true;
    error.textContent = '';
    try {
      await wa.killSession(p.key);
      if (p.main) dropProjectTabs(p); else forgetProject(p);
      close();
      flash(p.main ? `${projLabel(p)} 프로젝트의 창을 모두 닫았습니다` : `${p.name} 작업 공간을 닫았습니다`, 'info');
    } catch (err) { error.textContent = errText(err); } finally { busy = false; ok.disabled = no.disabled = false; }
  });
  no.addEventListener('click', close);
}

// 세션 이름 변경…: a tmux session without a project folder gets a new name; its tabs close (they name the old
// session) and its star, colour, order and open state move to the new name.
function renameSessionDialog(p) {
  const { box, close } = modalBox('작업 공간 이름 변경');
  const input = Object.assign(el('input'), { value: p.session, spellcheck: false, maxLength: 50 });
  input.placeholder = '영문, 숫자, -, _';
  const field = el('label', 'field');
  field.append(el('span', null, '새 이름 (영문, 숫자, -, _)'), input);
  const error = el('p', 'ses-error');
  const buttons = el('div', 'buttons');
  const ok = el('button', 'primary', '바꾸기');
  const no = el('button', null, '취소');
  buttons.append(ok, no);
  box.append(field, error, buttons);
  input.focus();
  input.select();
  let busy = false;
  const submit = async () => {
    if (busy) return;
    const to = input.value.trim();
    if (!/^[A-Za-z0-9_-]{1,50}$/.test(to)) { error.textContent = '작업 공간 이름은 영문, 숫자, -, _ 로 50자까지 씁니다.'; input.focus(); return; }
    if (to === p.session) { close(); return; }
    busy = true;
    ok.disabled = no.disabled = true;
    error.textContent = '';
    try {
      const keep = { fav: favorites.has(p.key), open: expanded.has(p.key), color: listColor(listColors, p.key), order: load('wa.projectOrder', []) };
      await wa.renameSession(p.key, to);
      forgetProject(p);
      if (keep.fav) { favorites.add(to); save('wa.favorites', [...favorites]); }
      if (keep.open) { expanded.add(to); save('wa.expanded', [...expanded]); }
      if (keep.color) { listColors = setListColor(listColors, to, keep.color); save('wa.listColors', listColors); }
      if (keep.order.includes(p.key)) save('wa.projectOrder', keep.order.map((k) => (k === p.key ? to : k)));
      render();
      close();
      flash(`작업 공간 이름을 ${to}(으)로 바꿨습니다`, 'info');
    } catch (err) { error.textContent = errText(err); busy = false; ok.disabled = no.disabled = false; }
  };
  ok.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); } });
  no.addEventListener('click', close);
}

// A deleted project: its tabs go (the tree may have dropped them already), a split cell showing one of its
// windows goes on to another tab of its bar (or closes when none is left), the last cell moves to another
// tab; its key leaves the saved sidebar state. All its tabs go first: closeMainTab one by one could move a
// cell to the next tab of the same project.
function forgetProject(p) {
  dropProjectTabs(p);
  for (const [set, key] of [[expanded, 'wa.expanded'], [expandedWt, 'wa.expandedWt'], [favorites, 'wa.favorites']]) {
    if (set.delete(p.key)) save(key, [...set]);
  }
  const order = load('wa.projectOrder', []);
  if (order.includes(p.key)) save('wa.projectOrder', order.filter((k) => k !== p.key));
  if (p.key in activity) { delete activity[p.key]; save('wa.agentActivity', activity); }
  if (listColor(listColors, p.key)) { listColors = setListColor(listColors, p.key, null); save('wa.listColors', listColors); }
  render();
}

// The tabs of p's session go (a closed or renamed session): as forgetProject, but the row's saved state stays.
function dropProjectTabs(p) {
  const gone = (t) => t.kind === 'window' && t.session === p.session;
  pinTabs();
  const bars = new Map(allCells().map((c) => [c, stripOf(c)])); // before its tabs leave
  for (const y of mainTabs) if (y.session === p.session) tabHome.delete(WaCellTabs.key(tabWin(y)));
  mainTabs = mainTabs.filter((y) => y.session !== p.session);
  save('wa.mainTabs', mainTabs);
  for (const c of allCells().filter((x) => x.tab && gone(x.tab))) {
    if (!allCells().includes(c)) continue;
    if (allCells().length > 1) { showNextInCell(c, bars.get(c).filter((t) => !gone(t) || same(t, c.tab)), c.tab); continue; }
    const next = mainTabs[mainTabs.length - 1];
    if (next) { selectWindow(next.session, next.window); continue; }
    if (isTmux(c.term)) releaseTerm(c);
    c.tab = null;
    syncCells(false);
    emptyMain();
  }
  render();
}

// Keyword colors: { on, red: [...], yellow: [...], green: [...] }, words matched whole and ignoring case.
const HL_DEFAULT = { on: true, red: ['error', 'failed', 'failure', 'fatal', 'denied', 'refused', 'critical', 'panic', 'exception'], yellow: ['warning', 'warn', 'timeout', 'timed out'], green: ['success', 'succeeded', 'passed'] };
const HL_BG = { red: '\x1b[48;5;52m', yellow: '\x1b[48;5;58m', green: '\x1b[48;5;22m' };
let hlConf = null;
let hlRe = null;
const hl = new Map(); // terminal id -> { held: unfinished escape, str: inside an OSC/DCS string, bg: a background is set, alt }
function hlSettings() {
  if (hlConf) return hlConf;
  hlConf = { ...HL_DEFAULT, ...load('wa.keywords', {}) };
  const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const words = [];
  for (const c of ['red', 'yellow', 'green']) for (const w of hlConf[c] || []) if (w.trim()) words.push([w.trim().toLowerCase(), c]);
  words.sort((a, b) => b[0].length - a[0].length);
  hlConf.color = new Map(words);
  hlRe = words.length ? new RegExp(`(?<![A-Za-z0-9_])(?:${words.map(([w]) => esc(w)).join('|')})(?![A-Za-z0-9_])`, 'gi') : null;
  return hlConf;
}
const ESC_SEQ = /\x1b(?:\[[0-9;?<>=!]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[()*+][0-9A-Za-z]|[\x20-\x7e])/g;
const ESC_PART = /\x1b(?:\[[0-9;?<>=!]*[ -/]*|\][^\x07\x1b]*\x1b?|[PX^_][^\x1b]*\x1b?|[()*+])?$/;

// SGR parameters -> whether a background (or reverse video) is on after them.
function sgrBg(params, bg) {
  const p = params === '' ? [0] : params.split(/[;:]/).map((x) => Number(x) || 0);
  for (let i = 0; i < p.length; i++) {
    const n = p[i];
    if (n === 0 || n === 49 || n === 27) bg = false;
    else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107) || n === 7) bg = true;
    else if (n === 48) { bg = true; i += p[i + 1] === 2 ? 4 : 2; } else if (n === 38 || n === 58) i += p[i + 1] === 2 ? 4 : 2;
  }
  return bg;
}

// Paints keywords in text outside escape sequences, only where no background is set (its end, \x1b[49m, would
// clear one) and not on the alternate screen, followed through the stream itself (xterm parses later).
function highlight(id, term, d) {
  const c = hlSettings();
  let st = hl.get(id);
  if (!st) { st = { held: '', str: false, bg: false, alt: term.buffer.active.type === 'alternate' }; hl.set(id, st); }
  let s = st.held + d;
  st.held = '';
  let out = '';
  if (st.str) { // the rest of an OSC/DCS flushed unfinished: raw up to its end
    const m = /\x07|\x1b\\/.exec(s);
    if (!m) return s;
    out = s.slice(0, m.index + m[0].length);
    s = s.slice(m.index + m[0].length);
    st.str = false;
  }
  const part = ESC_PART.exec(s);
  if (part && part[0]) {
    st.held = part[0];
    s = s.slice(0, part.index);
    setTimeout(() => { // never held long; an unfinished string goes on raw in the next chunk
      if (!st.held || hl.get(id) !== st) return;
      const rest = st.held;
      st.held = '';
      if (/^\x1b[\]PX^_]/.test(rest)) st.str = true;
      term.write(rest);
    }, 40);
  }
  const paint = (text) => (!c.on || !hlRe || st.bg || st.alt ? text
    : text.replace(hlRe, (w) => `${HL_BG[c.color.get(w.toLowerCase())] || HL_BG.red}${w}\x1b[49m`));
  let last = 0;
  ESC_SEQ.lastIndex = 0;
  for (let e = ESC_SEQ.exec(s); e; e = ESC_SEQ.exec(s)) {
    out += paint(s.slice(last, e.index)) + e[0];
    last = e.index + e[0].length;
    const q = /^\x1b\[([0-9;:]*)m$/.exec(e[0]);
    if (q) st.bg = sgrBg(q[1], st.bg);
    const a = /^\x1b\[\?([\d;]+)([hl])$/.exec(e[0]);
    if (a && a[1].split(';').some((n) => n === '1049' || n === '47' || n === '1047')) st.alt = a[2] === 'h';
    if (e[0] === '\x1bc') { st.bg = false; st.alt = false; } // full reset
  }
  return out + paint(s.slice(last));
}

// 터미널 설정: keyword colors (this PC's storage) and the session log (main.js writes it).
async function termSettings() {
  const c = hlSettings();
  const log = await wa.sshLogGet().catch(() => ({ on: false, dir: '', stamp: true }));
  const { box, close } = modalBox('SSH 터미널 설정');
  const form = el('div', 'ses-form');
  const check = (text, on) => { const l = el('label', 'check wide'); const i = Object.assign(el('input'), { type: 'checkbox', checked: !!on }); l.append(i, el('span', null, text)); form.appendChild(l); return i; };
  const area = (text, words) => { const l = el('label'); const t = Object.assign(el('textarea', 'tb-text'), { value: (words || []).join('\n'), spellcheck: false }); l.append(el('span', null, text), t); form.appendChild(l); return t; };
  form.appendChild(el('h3', 'wide', '키워드 강조 (SSH 탭)'));
  const on = check('켜기 (전체 화면 프로그램 안에서는 칠하지 않습니다)', c.on);
  const red = area('빨강', c.red);
  const yellow = area('노랑', c.yellow);
  const green = area('초록', c.green);
  form.appendChild(el('small', 'hint-text wide', '한 줄에 단어 하나. 대소문자는 가리지 않고 단어 전체가 맞을 때만 칠합니다.'));
  form.appendChild(el('h3', 'wide', '세션 로그'));
  const logOn = check('SSH 탭의 출력을 파일로 저장 (탭마다 접속 시각으로 파일 하나)', log.on);
  const stamp = check('줄마다 시각 붙이기', log.stamp);
  const dirRow = el('label', 'wide');
  const dir = Object.assign(el('input'), { value: log.dir || '', readOnly: true });
  const pick = el('button', null, '폴더 고르기');
  const open = el('button', null, '폴더 열기');
  pick.type = open.type = 'button';
  const dirLine = el('div', 'tb-dir');
  dirLine.append(dir, pick, open);
  dirRow.append(el('span', null, '저장 폴더'), dirLine);
  form.appendChild(dirRow);
  pick.addEventListener('click', async () => { const r = await wa.sshLogPickDir(); if (r) dir.value = r; });
  open.addEventListener('click', () => wa.sshLogOpenDir(dir.value).catch((err) => flash(errText(err))));
  const error = el('p', 'ses-error');
  const buttons = el('div', 'buttons');
  const ok = el('button', 'primary', '저장');
  const reset = el('button', null, '키워드 기본값');
  const no = el('button', null, '취소');
  buttons.append(ok, reset, no);
  box.classList.add('wide-modal');
  box.append(form, el('p', 'muted', '로그는 색 코드를 뺀 글자만 남기고, 새로 여는 탭부터 적용됩니다. 화면에 보인 그대로라 비밀번호 입력은 남지 않지만, 출력에 비밀 값이 있으면 그대로 저장됩니다.'), error, buttons);
  const words = (t) => t.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 100);
  reset.addEventListener('click', () => { red.value = HL_DEFAULT.red.join('\n'); yellow.value = HL_DEFAULT.yellow.join('\n'); green.value = HL_DEFAULT.green.join('\n'); });
  ok.addEventListener('click', async () => {
    try {
      await wa.sshLogSet({ on: logOn.checked, dir: dir.value, stamp: stamp.checked });
      save('wa.keywords', { on: on.checked, red: words(red), yellow: words(yellow), green: words(green) });
      hlConf = null;
      close();
    } catch (err) { error.textContent = errText(err); }
  });
  no.addEventListener('click', close);
}

// --- Windows remote desktop sessions (lib/rdp.js): in the session list's RDP tab, opened in a main-area tab or in mstsc -------
// A click opens the session in a tab of the main area, like a saved ssh session: IronRDP (Devolutions' web RDP
// client, a web component and its wasm) draws the remote screen in the page and reaches the server through
// main.js's local RDCleanPath proxy (lib/rdpproxy.js), which also opens the session's ssh tunnel. The menu opens
// more tabs, or the PC's own Remote Desktop Connection window (mstsc) as before.

const rdpTabs = []; // [{ tid, sid, name, state: 'connecting' | 'on' | 'ended', pane, screen, el, ui, real, ... }]; not kept across starts
let rdpSeq = 0;
let ironRdp = null; // the IronRDP modules, loaded on the first remote desktop tab

function rdpRow(s) {
  const via = s.via && sessions.find((x) => x.id === s.via);
  const tabs = rdpTabs.filter((t) => t.sid === s.id);
  const active = current && current.kind === 'rdp' && tabs.some((t) => t.tid === current.id);
  const hint = [tabs.length ? String(tabs.length) : '', rdpOpenIds.has(s.id) ? '외부 창' : ''].filter(Boolean).join(' · ');
  const r = row('ses rdp' + (active ? ' active' : ''), [icon('screen'), keepText(el('span', 'name', s.name)), hint ? el('span', 'hint', hint) : null],
    () => openRdpTab(s.id), `RDP ${s.user ? s.user + '@' : ''}${s.host}:${s.port}${s.via ? ` · ${via ? via.name : '(없는 세션)'} 경유` : ''}${s.hasPassword ? ' · 비밀번호 저장됨' : ''}\n누르면 앱 안의 탭으로 엽니다 (열려 있으면 그 탭으로 갑니다). 오른쪽 클릭은 메뉴 (외부 창으로 열기 등)`);
  r.addEventListener('contextmenu', (e) => { e.preventDefault(); sessionMenu(e, s); });
  return r;
}

function rdpMenu(e, s) {
  showMenu(e, [
    { label: '앱 안에서 열기', run: () => openRdpTab(s.id), title: '열려 있는 탭이 있으면 그 탭으로 갑니다' },
    { label: '새 탭으로 하나 더 열기', run: () => openRdpTab(s.id, { fresh: true }) },
    ...(IS_WINDOWS ? [{ label: '외부 창(mstsc)으로 열기', run: () => openRdp(s.id), title: 'Windows 원격 데스크톱 연결 창으로 엽니다 (드라이브·여러 모니터는 이쪽에서)' }] : []),
    ...(rdpOpenIds.has(s.id) ? [{ label: s.via ? '외부 창의 터널 닫기' : '외부 창 열림 표시 지우기', run: () => wa.rdpClose(s.id),
      title: s.via ? 'SSH 터널을 닫습니다. 열려 있는 원격 데스크톱 창은 연결이 끊깁니다' : '원격 데스크톱 창을 닫았는데 열림으로 보일 때' }] : []),
    { label: '편집', run: () => editRdp(s) },
    { label: '복제', run: () => editRdp({ ...s, id: null, name: s.name + ' 복사본', hasPassword: false }) },
    { label: '삭제', run: () => deleteSession(s) },
  ]);
}

// Before a remote desktop: when the build names the Wi-Fi it needs (edition.json rdpWifi) and the PC is on
// another one, asks to switch (main.js wa:rdp-wifi) and switches to that saved Wi-Fi on 네 (wa:wifi-connect).
// -> false: stop (the switch failed); true: go on (switched, nothing to switch, or 아니요: connect as it is).
async function rdpWifiOk(s) {
  let need = null;
  try { need = await wa.rdpWifi(s.id); } catch { return true; }
  if (!need) return true;
  const now = need.current ? `지금은 ${need.current}에 연결돼 있습니다.` : '지금은 Wi-Fi에 연결돼 있지 않습니다.';
  const yes = await askYesBox(`${need.want} Wi-Fi로 바꾸시겠습니까?\n원격 데스크톱은 ${need.want} Wi-Fi에서만 연결됩니다. ${now}`, '네', '아니요');
  if (!yes) return true;
  flash(`${need.want}에 연결하는 중입니다`, 'info');
  let r;
  try {
    const list = await wa.wifiList(false);
    const p = list && (list.saved || []).find((x) => x.name === need.want);
    if (!p) {
      flash(list && list.error ? `Wi-Fi 목록을 읽지 못했습니다: ${list.error}` : `${need.want} Wi-Fi가 이 PC에 저장돼 있지 않습니다. 오른쪽 패널 아래의 Wi-Fi 목록에서 한 번 연결해 두면 다음부터 바로 바꿉니다`);
      return false;
    }
    r = await wa.wifiConnect(p.name, p.iface);
  } catch (err) { r = { state: 'failed', reason: errText(err) }; }
  renderNetInfo(true);
  setTimeout(() => renderNetInfo(true), 4000); // DHCP and the connection profile can lag behind
  if (r.state === 'failed') { flash(`${need.want}에 연결하지 못했습니다: ${r.reason || '알 수 없는 오류'}`); return false; }
  flash(`${need.want}에 연결했습니다`, 'info');
  return true;
}

// The PC's mstsc (main.js wa:rdp-open).
async function openRdp(sid) {
  const s = sessions.find((x) => x.id === sid);
  if (!s) return;
  if (!(await rdpWifiOk(s))) return;
  flash(`${s.name}: 원격 데스크톱 창을 엽니다${s.via ? ' (SSH 터널을 여는 중)' : ''}`, 'info');
  try {
    const r = await wa.rdpOpen(sid);
    if (r && r.note) flash(`${s.name}: ${r.note}`, 'info');
  } catch (err) { flash(`${s.name}: ${errText(err)}`); }
}

// Goes to the session's last tab, or opens a new one (fresh: always a new one).
function openRdpTab(sid, { fresh = false } = {}) {
  const s = sessions.find((x) => x.id === sid);
  if (!s) return;
  if (!fresh) {
    const open = rdpTabs.filter((t) => t.sid === sid).pop();
    if (open) { selectRdp(open.tid); return; }
  }
  const x = { tid: 'rdp-' + Date.now().toString(36) + (rdpSeq++).toString(36), sid, name: s.name, state: 'connecting', real: false,
    gen: 0, el: null, ui: null, login: null };
  rdpPane(x);
  rdpTabs.push(x);
  selectRdp(x.tid);
  connectRdp(x);
}

// The tab's pane: a thin toolbar, the screen (the IronRDP element) and a message over it while not connected.
function rdpPane(x) {
  x.pane = el('div', 'rdp-pane');
  const bar = el('div', 'rdp-bar');
  x.status = el('span', 'rdp-status');
  const button = (label, title, run) => {
    const b = el('button', null, label);
    b.type = 'button';
    b.title = title;
    b.addEventListener('mousedown', (e) => e.preventDefault()); // the keyboard stays with the remote screen
    b.addEventListener('click', (e) => { e.stopPropagation(); run(); });
    return b;
  };
  x.keys = [
    button('Ctrl+Alt+Del', '원격 컴퓨터에 Ctrl+Alt+Del을 보냅니다 (이 PC는 받지 않습니다)', () => { x.ui?.ctrlAltDel(); rdpFocus(x); }),
    button('Windows 키', '원격 컴퓨터에 Windows 키를 보냅니다', () => { x.ui?.metaKey(); rdpFocus(x); }),
  ];
  x.bScale = button('', '', () => { x.real = !x.real; rdpBar(x); rdpLayout(x); if (!x.real) rdpResize(x); rdpFocus(x); });
  x.bAgain = button('다시 연결', '연결을 새로 엽니다', () => connectRdp(x));
  x.bEnd = button('연결 끊기', '원격 데스크톱 연결을 끊습니다 (탭은 남습니다)', () => disconnectRdp(x));
  bar.append(x.status, el('span', 'rdp-fill'), ...x.keys, x.bScale, x.bAgain, x.bEnd);
  x.screen = el('div', 'rdp-screen');
  x.msg = el('div', 'rdp-msg');
  x.msg.tabIndex = -1; // takes the focus (and the app's keys) while there is no screen
  x.pane.append(bar, x.screen, x.msg);
  $('panes').appendChild(x.pane);
  // The remote screen follows the tab's size (맞춤): the resize goes out once the size stays put for a moment.
  x.ro = new ResizeObserver(() => { rdpLayout(x); clearTimeout(x.resizeTimer); x.resizeTimer = setTimeout(() => rdpResize(x), 300); });
  x.ro.observe(x.screen);
  // While the remote screen has the keyboard, IronRDP sends every key on (its listener is the window's). The
  // app's own keys (Ctrl+Shift+Up/Down between tabs, Ctrl+Shift+M for the side panel) stay the app's: taken here,
  // before it. The Ctrl and Shift already sent as down are let go on the remote side first (a key-up IronRDP
  // sends on while the screen still has the focus), or they would stay down there.
  // A Mac's Cmd never reaches the remote side: IronRDP would send it as the Windows key (Cmd+C as Win+C, and a
  // Cmd pressed alone opens the Start menu there). Cmd+… is the app's or nothing.
  const MODS = { ControlLeft: 'Control', ControlRight: 'Control', ShiftLeft: 'Shift', ShiftRight: 'Shift' };
  const CMD = IS_MAC ? new Set(['MetaLeft', 'MetaRight']) : new Set();
  const down = new Set();
  x.pane.addEventListener('keyup', (e) => {
    down.delete(e.code);
    if (CMD.has(e.code) && x.el && e.target === x.el) e.stopPropagation();
  }, true);
  // The same keys work while the tab is not connected (the focus on its message or a button).
  x.pane.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const onScreen = !!x.el && e.target === x.el;
    if (onScreen && CMD.has(e.code)) { e.stopPropagation(); return; }
    if (onScreen && MODS[e.code]) { down.add(e.code); return; }
    const ctrl = appMod(e);
    const tabKey = ctrl && e.shiftKey && (e.code === 'ArrowUp' || e.code === 'ArrowDown');
    const notesKey = ctrl && e.shiftKey && e.code === 'KeyM';
    if (!tabKey && !notesKey) {
      if (onScreen && IS_MAC && e.metaKey) { e.preventDefault(); e.stopPropagation(); } // Cmd+… is not the remote's
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (onScreen) for (const code of down) window.dispatchEvent(new KeyboardEvent('keyup', { code, key: MODS[code] }));
    down.clear();
    if (e.repeat) return;
    if (tabKey) move(e.code === 'ArrowUp' ? -1 : 1); else toggleNotes($('notes').hidden ? undefined : false);
  }, true);
  rdpBar(x);
}

// The toolbar and the message for the tab's state.
function rdpBar(x) {
  const on = x.state === 'on';
  x.status.textContent = x.state === 'on' ? `${x.name} · 연결됨` : x.state === 'connecting' ? `${x.name} · 연결하는 중` : `${x.name} · 연결 끊김`;
  x.status.className = 'rdp-status ' + x.state;
  for (const b of x.keys) b.disabled = !on;
  x.bScale.textContent = x.real ? '크기: 실제' : '크기: 맞춤';
  x.bScale.title = x.real ? '원격 화면을 한 픽셀씩 그대로 보입니다 (넘치면 스크롤). 누르면 탭 크기에 맞춥니다'
    : '원격 화면 해상도를 탭 크기에 맞춥니다. 누르면 실제 크기(지금 해상도 그대로)로 바꿉니다';
  x.bEnd.disabled = x.state === 'ended';
}

// The message over the screen: text, with 다시 연결 and 탭 닫기 once the connection is over; null hides it.
function rdpMessage(x, text, { error = false, spin = false, again = false } = {}) {
  x.msg.hidden = text == null;
  if (text == null) return;
  x.msg.className = 'rdp-msg' + (error ? ' error' : '');
  const line = el('div', 'rdp-text');
  if (spin) line.append(el('span', 'spin'));
  line.append(el('span', null, text));
  const parts = [line];
  if (again) {
    const buttons = el('div', 'rdp-buttons');
    const a = el('button', 'primary', '다시 연결');
    const c = el('button', null, '탭 닫기');
    a.addEventListener('click', () => connectRdp(x));
    c.addEventListener('click', () => closeRdpTab(x));
    buttons.append(a, c);
    parts.push(buttons);
  }
  x.msg.replaceChildren(...parts);
}

function rdpState(x, state, text, opts) {
  x.state = state;
  rdpBar(x);
  rdpMessage(x, text, opts);
  renderMainTabs();
  renderSessions();
}

function rdpFocus(x) {
  if (x.el && x.state === 'on') x.el.focus({ preventScroll: true });
  else (x.msg.querySelector('button') || x.msg).focus({ preventScroll: true });
}

// Every remote screen lets go of the keys and mouse buttons it holds down (IronRDP does this when the window
// loses the focus), before something else takes the keyboard.
const rdpReleaseKeys = () => window.dispatchEvent(new Event('blur'));

// The clipboard follows only the tab on screen: IronRDP polls the PC's clipboard while the window has the focus
// and offers what changed to its server. Its setEnableClipboard counts only when connecting, so the gate is the
// pause its file transfer uses (onUploadStarted/onUploadFinished of a provider that transfers nothing).
function rdpClip(x, on) {
  if (!x.clip || x.clipOn === on) return;
  x.clipOn = on;
  if (on) x.clip.onUploadFinished(); else x.clip.onUploadStarted();
}

// The tab lets go of its connection in main.js (an unused token, a proxy connection, the tunnel, a certificate
// question), when it closes or connects anew.
function rdpDrop(x) {
  if (x.token) { wa.rdpCancel(x.token).catch(() => {}); x.token = null; }
}

function loadIronRdp() {
  if (!ironRdp) {
    ironRdp = (async () => {
      try {
        await import('../node_modules/@devolutions/iron-remote-desktop/iron-remote-desktop.js'); // defines <iron-remote-desktop>
        const rdp = await import('../node_modules/@devolutions/iron-remote-desktop-rdp/iron-remote-desktop-rdp.js');
        await rdp.init('OFF'); // the wasm, inlined in the module as a data: URL
        return rdp;
      } catch (err) {
        throw new Error(`앱 안의 원격 데스크톱을 불러오지 못했습니다.${IS_WINDOWS ? ' 오른쪽 클릭 > 외부 창(mstsc)으로 열기를 쓰세요' : ''} (${errText(err)})`);
      }
    })();
    ironRdp.catch(() => { ironRdp = null; });
  }
  return ironRdp;
}

// The element draws in its own shadow DOM and sizes itself from the window, not its container; these rules size
// it from the tab instead (rdpLayout sets --wa-w/--wa-h): the screen, scaled to fit or 1:1, centred, scrolling
// when it is larger.
const RDP_SHADOW_CSS = `
div:has(> .screen-wrapper) { width: 100%; height: 100%; display: flex; overflow: auto; }
.screen-wrapper:not(.hidden) { flex: none; margin: auto; width: auto !important; height: auto !important; overflow: visible !important; }
.screen-wrapper:not(.hidden) > .screen-viewer { width: var(--wa-w) !important; height: var(--wa-h) !important;
  min-width: var(--wa-w) !important; max-width: var(--wa-w) !important; min-height: var(--wa-h) !important; max-height: var(--wa-h) !important; }
`;

// A fresh IronRDP element in the tab (an earlier one goes, with its session) -> its UserInteraction once ready.
function rdpElement(x, mod) {
  if (x.ui) { try { x.ui.shutdown(); } catch { /* over */ } }
  x.el = null;
  x.ui = null;
  x.canvas = null;
  x.clip = null;
  x.screen.replaceChildren(); // also one an abandoned attempt left before it was ready
  const e = document.createElement('iron-remote-desktop');
  e.setAttribute('scale', 'fit');
  e.setAttribute('flexcenter', 'false');
  e.setAttribute('verbose', 'false');
  e.module = mod.Backend;
  x.screen.appendChild(e);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { e.remove(); reject(new Error('원격 데스크톱 화면을 준비하지 못했습니다')); }, 15000);
    e.addEventListener('ready', (ev) => {
      clearTimeout(timer);
      if (!e.isConnected) { reject(new Error('다른 연결로 바뀌었습니다')); return; } // a newer attempt took the screen
      // After the component's own nodes: it finds its root as the shadow root's first element.
      const style = document.createElement('style');
      style.textContent = RDP_SHADOW_CSS;
      e.shadowRoot.appendChild(style);
      x.canvas = e.shadowRoot.querySelector('canvas');
      if (x.canvas) new MutationObserver(() => rdpLayout(x)).observe(x.canvas, { attributes: true, attributeFilter: ['width', 'height'] });
      x.el = e;
      x.ui = ev.detail.irgUserInteraction;
      resolve(x.ui);
    }, { once: true });
  });
}

// The tab's size in device pixels for the remote desktop: even widths, within what RDP takes.
function rdpSize(x) {
  const r = x.screen.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  if (r.width < 50 || r.height < 50) return null;
  const w = Math.max(640, Math.min(8192, Math.floor((r.width * dpr) / 2) * 2));
  const h = Math.max(480, Math.min(8192, Math.floor(r.height * dpr)));
  return { width: w, height: h };
}
const rdpScale = () => Math.max(100, Math.min(500, Math.round((window.devicePixelRatio || 1) * 100)));

// The screen's size on the page: the remote desktop scaled into the tab (맞춤), or one remote pixel per device pixel.
function rdpLayout(x) {
  if (!x.el || !x.canvas) return;
  const r = x.screen.getBoundingClientRect();
  const cw = x.canvas.width;
  const ch = x.canvas.height;
  if (!cw || !ch || r.width < 1 || r.height < 1) return;
  const dpr = window.devicePixelRatio || 1;
  const k = x.real ? 1 / dpr : Math.min(r.width / cw, r.height / ch);
  x.el.style.setProperty('--wa-w', Math.floor(cw * k) + 'px');
  x.el.style.setProperty('--wa-h', Math.floor(ch * k) + 'px');
}

// 맞춤: asks the server for the tab's size (Display Control; a server without it keeps its size and is scaled).
function rdpResize(x) {
  if (x.real || x.state !== 'on' || !x.ui || !x.canvas) return;
  const size = rdpSize(x);
  if (!size || (size.width === x.canvas.width && size.height === x.canvas.height)) return;
  const dpr = window.devicePixelRatio || 1;
  try { x.ui.resize(size.width, size.height, dpr > 1 ? rdpScale() : undefined); } catch { /* the session ended meanwhile */ }
}

const isIronError = (err) => !!err && typeof err === 'object' && typeof err.kind === 'function' && typeof err.backtrace === 'function';

// What went wrong, for the message in the tab (wasOn: the session had been up).
function rdpErrorText(err, wasOn) {
  if (!isIronError(err)) return errText(err);
  switch (err.kind()) {
    case 1: return '비밀번호가 맞지 않습니다';
    case 2: return '로그인하지 못했습니다. 계정과 비밀번호를 확인하세요';
    case 3: return '이 계정은 원격 데스크톱으로 접속할 권한이 없습니다';
    case 4: {
      const d = (err.rdcleanpathDetails && err.rdcleanpathDetails()) || {};
      if (d.errorCode === 0x4001) return '서버 인증서를 신뢰하지 않아 연결하지 않았습니다';
      if (d.errorCode === 103) {
        const why = { 10061: '연결 거부: 포트가 닫혀 있거나 원격 데스크톱이 꺼져 있습니다', 10060: '시간 초과', 10065: '경로 없음', 10051: '네트워크에 닿지 않음' }[d.wsaErrorCode];
        return `서버에 연결하지 못했습니다${why ? ` (${why})` : ''}`;
      }
      if (d.errorCode === 104) return '서버 주소를 찾지 못했습니다';
      if (d.errorCode === 105) return `서버와 TLS 연결을 맺지 못했습니다${d.tlsAlertCode != null ? ` (TLS alert ${d.tlsAlertCode})` : ''}`;
      if (d.httpStatusCode === 401) return '연결 허가가 만료되었습니다. 다시 연결하세요';
      return `연결을 중계하지 못했습니다 (코드 ${d.errorCode ?? '?'}${d.wsaErrorCode ? `, WSA ${d.wsaErrorCode}` : ''})`;
    }
    case 5: return '앱 안의 연결 중계에 닿지 못했습니다';
    case 6: return '서버와 보안 방식(NLA·TLS)을 맞추지 못했습니다. 서버의 원격 데스크톱 보안 설정을 확인하세요';
    default: return `${wasOn ? '연결이 끊겼습니다' : '연결하지 못했습니다'} (${String(err.backtrace()).split('\n')[0].slice(0, 200)})`;
  }
}

// The password (and the account, when the session has none) for a session without a saved password. Kept in the
// tab's memory for 다시 연결 only, never on disk; a refused one is forgotten.
async function askRdpLogin(s) {
  const fields = [...(s.user ? [] : [{ label: '계정', ph: 'Administrator 또는 DOMAIN\\user' }]), { label: '비밀번호', type: 'password' }];
  const r = await formDialog({
    title: `${s.name}: 로그인`, okText: '접속', fields,
    note: `${s.user ? s.user + '@' : ''}${s.host}의 원격 데스크톱에 로그인합니다. 이 비밀번호는 저장하지 않습니다 (탭을 닫으면 잊습니다).`,
    enable: (v) => v.every((x) => x !== ''), submit: async (v) => v,
  });
  if (!r) return null;
  return s.user ? { user: null, password: r[0] } : { user: r[0], password: r[1] };
}

async function connectRdp(x) {
  const gen = ++x.gen;
  const stale = () => gen !== x.gen || !rdpTabs.includes(x);
  const s = sessions.find((y) => y.id === x.sid);
  if (!s) { rdpState(x, 'ended', '세션이 지워졌습니다', { error: true }); return; }
  x.name = s.name;
  rdpDrop(x);
  x.lastSaved = false;
  if (x.ui) { try { x.ui.shutdown(); } catch { /* over */ } }
  rdpState(x, 'connecting', `${s.name}에 연결하는 중입니다${s.via ? ' (SSH 터널을 여는 중)' : ''}`, { spin: true });
  try {
    const wifiOk = await rdpWifiOk(s);
    if (stale()) return;
    if (!wifiOk) { rdpState(x, 'ended', 'Wi-Fi를 바꾸지 못해 연결하지 않았습니다', { again: true }); return; }
    const mod = await loadIronRdp();
    if (stale()) return;
    if (!x.login && (!s.hasPassword || s.passwordRefused || !s.user)) {
      const login = await askRdpLogin(s);
      if (stale()) return;
      if (!login) { rdpState(x, 'ended', '로그인 정보를 넣지 않아 연결하지 않았습니다', { again: true }); return; }
      x.login = login;
    }
    const info = await wa.rdpEmbed(s.id, x.login && x.login.user);
    if (stale()) { wa.rdpCancel(info.token).catch(() => {}); return; } // closed while the tunnel opened
    x.token = info.token;
    let password = x.login ? x.login.password : info.password;
    const saved = !x.login && info.password != null;
    if (password == null) { // saved, but this Windows account cannot read it
      const login = await askRdpLogin({ ...s, user: info.username });
      if (stale()) return;
      if (!login) { rdpState(x, 'ended', '비밀번호를 넣지 않아 연결하지 않았습니다', { again: true }); return; }
      x.login = { user: null, password: login.password };
      password = login.password;
    }
    const ui = await rdpElement(x, mod);
    if (stale()) return;
    ui.setEnableClipboard(true);
    x.clip = ui.enableFileTransfer({ getBuilderExtensions: () => [], setSession: () => {}, dispose: () => {} });
    x.clipOn = true;
    rdpClip(x, x.pane.classList.contains('shown'));
    const size = rdpSize(x) || { width: 1280, height: 720 };
    const b = ui.configBuilder()
      .withUsername(info.username).withPassword(password).withDestination(info.destination)
      .withProxyAddress(info.url).withAuthToken(info.token).withDesktopSize(size)
      .withExtension(mod.displayControl(true)).withExtension(mod.clientName('work-all'));
    if (info.domain) b.withServerDomain(info.domain);
    x.lastSaved = saved;
    if ((window.devicePixelRatio || 1) > 1) b.withExtension(mod.desktopScaleFactor(rdpScale()));
    const session = await ui.connect(b.build());
    if (stale()) { try { ui.shutdown(); } catch { /* over */ } return; }
    ui.setVisibility(true);
    rdpState(x, 'on', null);
    rdpLayout(x);
    if (activeCell.tab && same(activeCell.tab, { kind: 'rdp', id: x.tid })) rdpFocus(x);
    const end = await session.run();
    if (stale()) return;
    const reason = end && typeof end.reason === 'function' ? end.reason() : '';
    rdpState(x, 'ended', `연결이 끝났습니다${reason ? ` (${reason})` : ''}`, { again: true });
  } catch (err) {
    if (stale()) return;
    let text = rdpErrorText(err, x.state === 'on');
    if (isIronError(err)) {
      if ([1, 2].includes(err.kind())) {
        // A refused password is asked again: a typed one at once, a saved one until the session is edited
        // (main.js keeps it from the page from now on, as for ssh).
        if (x.login) x.login = null;
        else if (x.lastSaved) {
          const ses = sessions.find((y) => y.id === x.sid);
          if (ses) ses.passwordRefused = true; // until the sessions list comes back from main.js
          try { await wa.rdpRefused(x.sid); } catch { /* the next try asks anyway */ }
          text = '저장한 비밀번호가 맞지 않습니다. 세션 편집에서 고치기 전까지는 접속할 때 비밀번호를 묻습니다';
        }
      }
      try { wa.rdpLog(x.sid, `${err.kind()}: ${err.backtrace()}`); } catch { /* no detail */ }
    }
    if (stale()) return;
    rdpState(x, 'ended', text, { error: true, again: true });
  }
  if (activeCell.tab && same(activeCell.tab, { kind: 'rdp', id: x.tid }) && x.state === 'ended') rdpFocus(x);
}

function disconnectRdp(x) {
  x.gen++;
  rdpDrop(x);
  if (x.ui) { try { x.ui.shutdown(); } catch { /* over */ } }
  rdpState(x, 'ended', '연결을 끊었습니다', { again: true });
}

function rdpTabButton(x, split) {
  const tab = { kind: 'rdp', id: x.tid };
  const on = split ? !!cellOf(tab) : same(current, tab);
  const b = el('button', 'rdp' + (on ? ' on' : cellOf(tab) ? ' in-cell' : '') + (x.state === 'ended' ? ' ended' : ''));
  const s = sessions.find((y) => y.id === x.sid);
  b.title = `RDP ${s ? `${s.user ? s.user + '@' : ''}${s.host}:${s.port}` : x.name}` + (x.state === 'ended' ? ' · 연결 끊김' : x.state === 'connecting' ? ' · 연결하는 중' : '');
  b.append(icon('screen'), keepText(el('span', 'label', x.name)));
  const close = el('span', 'x', '×');
  close.title = x.state === 'ended' ? '탭 닫기' : '연결을 끊고 탭 닫기';
  close.addEventListener('click', (e) => { e.stopPropagation(); askCloseRdp(x); });
  b.appendChild(close);
  b.addEventListener('click', () => clickTab(tab));
  b.addEventListener('auxclick', (e) => { if (e.button === 1) askCloseRdp(x); }); // middle click
  b.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showMenu(e, [
      ...(x.state === 'ended' ? [] : [{ label: '연결 끊기', run: () => disconnectRdp(x) }]),
      { label: '다시 연결', run: () => connectRdp(x) },
      { label: '새 탭으로 하나 더 열기', run: () => openRdpTab(x.sid, { fresh: true }) },
      ...(IS_WINDOWS ? [{ label: '외부 창(mstsc)으로 열기', run: () => openRdp(x.sid) }] : []),
      { label: '탭 닫기', run: () => askCloseRdp(x) },
    ]);
  });
  splitDragButton(b, tab);
  return b;
}

async function askCloseRdp(x) {
  if (x.state === 'ended' || await askYes(`${x.name} 원격 데스크톱 연결을 끊고 탭을 닫을까요?`, '끊고 닫기')) { if (rdpTabs.includes(x)) closeRdpTab(x); }
}

// Ends the tab's connection (its tunnel closes with it) and drops its pane; the screen moves on as closeSshTab's.
function closeRdpTab(x) {
  const i = rdpTabs.indexOf(x);
  if (i < 0) return;
  const tab = { kind: 'rdp', id: x.tid };
  pinTabs();
  const strip = allCells().length > 1 && cellOf(tab) ? stripOf(cellOf(tab)) : null; // before it leaves
  x.gen++;
  rdpDrop(x);
  if (x.ui) { try { x.ui.shutdown(); } catch { /* over */ } }
  rdpTabs.splice(i, 1);
  tabHome.delete(WaCellTabs.key(tab));
  clearTimeout(x.resizeTimer);
  x.ro.disconnect();
  if (x.pane.contains(document.activeElement) || document.activeElement === x.el) document.activeElement.blur();
  x.pane.remove();
  const c = cellOf(tab);
  if (c && strip) { showNextInCell(c, strip, tab); return; }
  if (!c) { render(); return; }
  const next = rdpTabs[i] || rdpTabs[i - 1];
  if (next) { selectRdp(next.tid); return; }
  if (sshTabs.length) { selectSsh(sshTabs[sshTabs.length - 1].tid); return; }
  const w = [windowBeforeSsh, ...mainTabs.slice().reverse()].find((y) => y && mainTabs.some((z) => same(tabWin(z), tabWin(y))));
  if (w) { selectWindow(w.session, w.window); return; }
  c.tab = null;
  syncCells(false);
  emptyMain();
}

// A server certificate main.js's proxy has not seen for the session, or one that changed: the user decides.
// It pops up by itself a moment after a click, so it starts on 연결 안 함 and ignores Enter and Space at first
// (askYesBox's safe), and the remote screens let go of their keys before it takes the keyboard.
function setupRdpCerts() {
  const open = new Map(); // question id -> AbortController of its dialog
  wa.onRdpCert(async (id, info) => {
    const where = `${info.host}:${info.port}`;
    const head = info.unverified ? `${info.name}: 서버 인증서를 확인할 수 없습니다`
      : info.changed ? `${info.name}: 서버 인증서가 바뀌었습니다` : `${info.name}: 처음 보는 서버 인증서입니다`;
    const body = info.unverified
      ? '주의: 전에 신뢰한 인증서 기록 파일을 읽을 수 없어(손상되어 .bad로 옮김) 이 인증서가 전과 같은지 확인하지 못했습니다. 지문이 서버의 인증서와 같은지 확인한 뒤에만 연결하세요.'
      : info.changed
        ? '주의: 이 세션이 전에 신뢰한 인증서와 다릅니다. 서버를 다시 설치했거나 인증서를 새로 만든 것이 아니라면 누군가 연결을 가로채고 있을 수 있습니다. 확실하지 않으면 연결하지 마세요.'
        : '원격 데스크톱 서버는 보통 스스로 서명한 인증서를 씁니다. 지문이 서버의 인증서와 같은지 확인한 뒤 신뢰하세요. 신뢰하면 다음부터는 묻지 않고, 인증서가 바뀌면 다시 묻습니다.';
    const detail = `서버: ${where}\n주체: ${info.subject || '-'} · 발급자: ${info.issuer || '-'}${info.validTo ? `\n만료: ${info.validTo}` : ''}`
      + `\nSHA-256: ${info.fingerprint}${info.fingerprint1 ? `\nSHA-1 (Windows의 지문): ${info.fingerprint1}` : ''}`;
    const ac = new AbortController();
    open.set(id, ac);
    rdpReleaseKeys();
    const yes = await askYes(`${head}\n${body}\n\n${detail}`, info.changed ? '그래도 연결' : '신뢰하고 연결', '연결 안 함', { safe: true, signal: ac.signal });
    open.delete(id);
    if (!ac.signal.aborted) wa.rdpCertAnswer(id, yes);
  });
  // No answer in time, or the connection ended (its tab closed or connects anew): the question goes.
  wa.onRdpCertDone((id) => { open.get(id)?.abort(); });
}

const newRdpValues = () => ({ id: null, kind: 'rdp', name: '', folder: '', host: '', port: 3389, user: '', via: '', size: 'full', multimon: false, hasPassword: false });
function editRdp(s) {
  const v = s || newRdpValues();
  const back = el('div', 'modal-back');
  const box = el('div', 'modal');
  const form = el('form', 'ses-form');
  const field = (label, control, cls, hint) => {
    const l = el('label', cls || null);
    l.append(el('span', null, label), control);
    if (hint) l.appendChild(el('small', 'hint-text', hint));
    form.appendChild(l);
    return control;
  };
  const text = (value, ph, type = 'text') => { const i = el('input'); i.type = type; i.value = value == null ? '' : String(value); i.placeholder = ph || ''; i.spellcheck = false; return i; };
  const select = (value, options) => {
    const x = el('select');
    for (const [k, label] of options) { const o = el('option', null, label); o.value = k; x.appendChild(o); }
    x.value = value;
    return x;
  };
  const check = (label, on) => {
    const l = el('label', 'check wide');
    const i = el('input');
    i.type = 'checkbox';
    i.checked = !!on;
    l.append(i, el('span', null, label));
    form.appendChild(l);
    return i;
  };
  const host = field('서버 주소', text(v.host, '192.0.2.30'));
  const port = field('포트', text(v.port || 3389, '', 'number'));
  const user = field('계정', text(v.user, 'Administrator 또는 DOMAIN\\user'), 'wide');
  const name = field('표시 이름 (선택)', text(v.name, '비우면 주소와 계정으로 보입니다'), 'wide');
  const folder = sesFolderSuggest(field('폴더', text(v.folder, '비우면 맨 위. 하위 폴더는 / 로 (예: IH/Windows)'), 'wide'), 'rdp');
  const pw = field('비밀번호', text('', v.hasPassword ? '저장되어 있습니다. 바꿀 때만 입력하세요' : canSavePassword ? '저장하지 않으려면 비워 두세요 (접속할 때 묻습니다)' : '이 PC에서는 저장할 수 없습니다', 'password'), 'wide');
  pw.autocomplete = 'new-password';
  pw.disabled = !canSavePassword;
  let forget = null;
  if (v.hasPassword) {
    forget = check('저장한 비밀번호 지우기', false);
    forget.addEventListener('change', () => { pw.disabled = forget.checked; });
  }
  const sshList = sessions.filter((x) => !isRdp(x));
  const via = field('경유 (SSH 터널)', select(v.via || '', [['', '직접 접속 (PC에서 바로)'], ...sshList.map((x) => [x.id, `${x.folder ? x.folder + '/' : ''}${x.name} (${sesTarget(x)})`])]), 'wide',
    'PC에서 이 서버의 RDP 포트에 바로 닿지 않을 때, 고른 SSH 세션의 서버를 거쳐 접속합니다(ssh -L). 그 서버에서 이 주소로 RDP 포트가 열려 있어야 합니다.');
  const size = field('외부 창 화면 (mstsc)', select(v.size || 'full', [['full', '전체 화면'], ['1920x1080', '창 1920×1080'], ['1600x900', '창 1600×900'], ['1366x768', '창 1366×768'], ['1280x720', '창 1280×720']]), 'wide');
  const multimon = check('모니터 여러 대 모두 쓰기 (외부 창을 전체 화면으로 열 때)', v.multimon);
  // The external window (mstsc) is Windows only: its fields stay (the saved values kept) but hidden.
  if (!IS_WINDOWS) for (const c of [size, multimon]) c.closest('label').hidden = true;
  const error = el('p', 'ses-error');
  const buttons = el('div', 'buttons');
  const bConnect = el('button', 'primary', '저장 후 접속');
  const bSave = el('button', null, '저장');
  const bNo = el('button', null, '취소');
  for (const b of [bConnect, bSave, bNo]) b.type = 'button';
  buttons.append(bConnect, bSave, bNo);
  box.append(el('h2', null, v.id ? 'RDP 세션 편집' : '새 RDP 세션'), form,
    el('p', 'muted', `누르면 앱 안의 탭으로 엽니다. 복사·붙여넣기를 함께 씁니다.\n${IS_WINDOWS ? '드라이브 공유나 여러 모니터는 오른쪽 클릭 > 외부 창(mstsc)으로 여세요.\n' : ''}비밀번호는 이 PC에만 암호화해 저장하고, 비우면 접속할 때 묻습니다.`),
    error, buttons);
  back.appendChild(box);
  document.body.appendChild(back);
  host.focus();
  const close = () => { back.remove(); focusTerminal(); };
  const id = v.id || newSesId();
  let saving = false;
  async function submit(connect) {
    if (saving) return;
    saving = true;
    error.textContent = '';
    const password = forget && forget.checked ? '' : pw.value ? pw.value : null;
    try {
      const saved = await wa.sessionSave({ id, kind: 'rdp', name: name.value, folder: folder.value, host: host.value, port: port.value, user: user.value,
        via: via.value, size: size.value, multimon: multimon.checked }, password);
      showSesTab('rdp');
      setSessions(await wa.sessionsGet());
      back.remove();
      if (connect) openRdpTab(saved.id); else focusTerminal();
    } catch (err) { error.textContent = errText(err); } finally { saving = false; }
  }
  bConnect.addEventListener('click', () => submit(true));
  bSave.addEventListener('click', () => submit(false));
  bNo.addEventListener('click', close);
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(true); });
  form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.target.tagName === 'INPUT') { e.preventDefault(); submit(true); } });
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
}

// --- 일괄 명령: one command to several saved sessions at once ----------------------------------------------
// A side-panel tab; while it is open the SSH session list has a box on each session (and folder) to pick the
// targets. Each session runs the command over an ssh of its own (lib/exec.js, as the panel under a terminal),
// no tab needed, a few at a time; each send is a block with one row per server: state, exit code, time, output.

const multiSel = new Set(load('wa.multiSel', [])); // session ids checked in the list, kept on this PC
const MULTI_PARALLEL = 8;   // sshs at once; the rest wait their turn
const MULTI_BATCHES_MAX = 10;
let multi = null;           // the open tab: { page, input, out, pick, bSend, bStop, batches, running }

const saveMultiSel = () => save('wa.multiSel', [...multiSel]);

// A box for some sessions (one, or a folder's): checked when all are, half when some are.
function sesCheck(ids) {
  const b = el('input', 'ses-check');
  b.type = 'checkbox';
  const n = ids.filter((id) => multiSel.has(id)).length;
  b.checked = ids.length > 0 && n === ids.length;
  b.indeterminate = n > 0 && n < ids.length;
  b.title = ids.length > 1 ? '이 폴더의 세션을 모두 고르기/빼기' : '일괄 명령 대상으로 고르기';
  b.addEventListener('click', (e) => e.stopPropagation());
  b.addEventListener('change', () => {
    for (const id of ids) if (b.checked) multiSel.add(id); else multiSel.delete(id);
    saveMultiSel();
    renderSessions();
    renderMultiPick();
  });
  return b;
}

const multiTargets = () => sessions.filter((s) => multiSel.has(s.id) && !isRdp(s));

function renderMultiPick() {
  if (!multi) return;
  const list = multiTargets();
  multi.count.textContent = `대상 ${list.length}개`;
  if (!list.length) {
    multi.pick.replaceChildren(el('span', 'muted', '왼쪽 SSH 세션 목록에서 명령을 보낼 세션을 체크하세요. 폴더를 체크하면 그 안의 세션이 모두 골라집니다.'));
  } else {
    multi.pick.replaceChildren(...list.map((s) => {
      const c = el('span', 'multi-chip' + (s.passwordRefused ? ' warn' : ''), s.name);
      c.title = sesTarget(s) + (s.passwordRefused ? ' · 저장한 비밀번호가 거부됨 (세션 편집에서 고치세요)' : '');
      const x = el('span', 'x', '×');
      x.title = '대상에서 빼기';
      x.addEventListener('click', () => { multiSel.delete(s.id); saveMultiSel(); renderSessions(); renderMultiPick(); });
      c.appendChild(x);
      return c;
    }));
  }
  syncMulti();
}

function syncMulti() {
  if (!multi) return;
  multi.bSend.disabled = multi.running || !multiTargets().length;
  multi.bStop.disabled = !multi.running;
  for (const b of multi.batches) if (b.retry) b.retry.disabled = multi.running || !b.items.some((it) => it.status === 'fail');
}

function openMulti() {
  if (sesTab() !== 'ssh') { showSesTab('ssh'); renderSessions(); } // its targets are picked in the SSH tab
  if (sub.open.has('multi')) { activateSub('multi'); multi.input.focus(); return; }
  const page = el('div', 'page multi');
  const head = el('div', 'page-head');
  const count = el('span', 'muted who');
  const bAll = el('button', null, '전체 선택');
  const bNone = el('button', null, '선택 해제');
  const bClose = el('button', null, '닫기');
  const right = el('div', 'head-right');
  right.append(count, bAll, bNone, bClose);
  head.append(el('h1', null, '일괄 명령'), right);
  const pick = el('div', 'multi-pick');
  const input = el('input', 'cmd-input');
  input.placeholder = '체크한 세션에 보낼 명령을 입력하고 Enter (↑↓ 이전 명령)';
  input.spellcheck = false;
  const bSend = el('button', null, '보내기');
  const bStop = el('button', null, '중지');
  const bClear = el('button', null, '지우기');
  const cmdRow = el('div', 'cmd-row multi-row');
  cmdRow.append(el('span', 'cmd-prompt', '$'), input, bSend, bStop, bClear);
  // One send at a time on screen: its chip in this row; the view (stacked or side by side) beside them.
  const bar = el('div', 'multi-bar');
  const chips = el('div', 'multi-chips');
  const view = el('div', 'seg multi-view');
  const views = [['list', '목록'], ['grid', '격자']].map(([k, label]) => {
    const x = el('button', null, label);
    x.title = k === 'grid' ? '서버 결과를 나란히 (각자 스크롤)' : '서버 결과를 위아래로';
    x.addEventListener('click', () => { save('wa.multiView', k); applyView(); });
    view.appendChild(x);
    return [k, x];
  });
  bar.append(chips, view);
  const out = el('div', 'multi-out');
  out.append(el('div', 'cmd-empty', '세션마다 그 설정으로 ssh를 따로 열어 계정의 셸에서 실행합니다(탭을 열지 않아도 됩니다). 입력을 기다리는 명령은 입력 없이 끝나고, 비밀번호를 묻는 sudo는 실패하니 sudo -n으로 되는 명령만 보내세요. ' +
    `한 번에 ${MULTI_PARALLEL}개 서버씩 실행하고 서버마다 출력은 4MB까지 받습니다. 저장한 비밀번호가 서버에서 거부되면 그 세션은 비밀번호를 고칠 때까지 다시 넣지 않습니다(계정 잠김 방지).\n` +
    '명령이 색을 내면(ls --color=always 등) 그 색으로, error·denied 같은 단어는 터미널 설정(버튼 바 ⚙)의 키워드 색으로 보입니다.'));
  page.append(head, pick, cmdRow, bar, out);
  multi = { page, input, out, pick, count, bSend, bStop, chips, batches: [], shown: null, running: false, hist: -1, draft: '' };
  const applyView = () => {
    const v = load('wa.multiView', 'list');
    out.classList.toggle('gridview', v === 'grid');
    for (const [k, x] of views) x.classList.toggle('on', k === v);
  };
  applyView();
  showPage(page, 'multi');
  const st = multi;
  pageCloser(page, () => { for (const b of st.batches) stopBatch(b); multi = null; });
  bClose.addEventListener('click', () => closeSub('multi'));
  bAll.addEventListener('click', () => { for (const s of sessions) if (!isRdp(s)) multiSel.add(s.id); saveMultiSel(); renderSessions(); renderMultiPick(); });
  bNone.addEventListener('click', () => { multiSel.clear(); saveMultiSel(); renderSessions(); renderMultiPick(); });
  const sendIt = () => {
    const cmd = input.value.trim();
    if (!cmd || st.running || !multiTargets().length) return;
    pushCmdHistory('_multi', cmd);
    st.hist = -1;
    input.value = '';
    runMulti(st, cmd, multiTargets());
  };
  bSend.addEventListener('click', sendIt);
  bStop.addEventListener('click', () => { for (const b of st.batches) stopBatch(b); input.focus(); });
  bClear.addEventListener('click', () => {
    for (const x of st.batches) if (!x.running) { x.block.remove(); x.chip.remove(); }
    st.batches = st.batches.filter((x) => x.running);
    showBatch(st, st.batches[st.batches.length - 1] || null);
    input.focus();
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); sendIt(); return; }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const h = cmdHistory('_multi');
      if (!h.length) return;
      e.preventDefault();
      if (st.hist < 0) st.draft = input.value;
      const i = e.key === 'ArrowUp' ? (st.hist < 0 ? h.length - 1 : Math.max(0, st.hist - 1)) : st.hist < 0 ? -1 : st.hist + 1;
      st.hist = i >= h.length ? -1 : i;
      input.value = st.hist < 0 ? st.draft : h[st.hist];
      input.setSelectionRange(input.value.length, input.value.length);
    }
  });
  render(); // the boxes in the session list
  renderMultiPick();
  input.focus();
}

// Shows one send's results (the others stay, behind their chips).
function showBatch(st, b) {
  st.shown = b;
  for (const x of st.batches) { x.block.hidden = x !== b; x.chip.classList.toggle('on', x === b); }
  st.chips.parentNode.hidden = !st.batches.length;
  if (b) b.chip.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  st.out.scrollTop = 0;
}

function stopBatch(b) {
  for (const it of b.items) {
    if (it.status === 'wait') { it.status = 'fail'; setItemState(it, 'error', '보내지 않음'); it.pre.append(el('span', 'cmd-err', '중지해서 이 서버에는 보내지 않았습니다\n')); }
    else if (it.status === 'run') wa.sshExecStop(it.id);
  }
  renderBatchSum(b);
}

function setItemState(it, cls, text) {
  it.state.className = 'cmd-state ' + cls;
  it.state.textContent = text;
  it.el.className = 'multi-item st-' + it.status;
}

function renderBatchSum(b) {
  const n = (k) => b.items.filter((it) => it.status === k).length;
  const parts = [`${b.items.length}개 중 성공 ${n('ok')}`, `실패 ${n('fail')}`];
  if (n('run')) parts.push(`실행 중 ${n('run')}`);
  if (n('wait')) parts.push(`대기 ${n('wait')}`);
  b.sum.textContent = parts.join(' · ');
  const cls = b.running ? 'running' : n('fail') ? 'error' : 'ok';
  b.sum.className = 'cmd-state ' + cls;
  b.chip.className = 'multi-chipb ' + cls + (b.chip.classList.contains('on') ? ' on' : '');
  b.chipCount.textContent = b.running ? `${n('ok') + n('fail')}/${b.items.length}` : n('fail') ? `실패 ${n('fail')}` : `${n('ok')}개 성공`;
  if (b.failOnly) b.failOnly.disabled = !n('fail') && !b.list.classList.contains('only-fail');
}

// The whole output of one server, large (a copy of what it showed when opened).
function openOutputView(it) {
  const { box, close } = modalBox(`${it.s.name} · ${sesTarget(it.s)}`);
  box.classList.add('out-modal');
  const pre = it.pre.cloneNode(true);
  pre.className = 'cmd-text term-out out-full';
  pre.hidden = false;
  const buttons = el('div', 'buttons');
  const copy = el('button', null, '복사');
  const ok = el('button', 'primary', '닫기');
  copy.addEventListener('click', () => { wa.writeClipboard(pre.textContent); flash(`${it.s.name} 출력을 복사했습니다`, 'info'); });
  ok.addEventListener('click', close);
  buttons.append(ok, copy);
  box.append(el('p', 'muted', `$ ${it.cmd} · ${it.state.textContent}`), pre, buttons);
  ok.focus();
}

async function runMulti(st, cmd, targets) {
  const block = el('div', 'multi-batch');
  const head = el('div', 'multi-bhead');
  const sum = el('span', 'cmd-state running');
  const retry = el('button', 'cmd-copy', '실패만 다시');
  const failOnly = el('button', 'cmd-copy', '실패만 보기');
  const fold = el('button', 'cmd-copy', '모두 접기');
  const copy = el('button', 'cmd-copy', '전체 복사');
  head.append(el('span', 'cmd-line', '$ ' + cmd), sum, retry, failOnly, fold, copy);
  const list = el('div', 'multi-items');
  block.append(head, list);
  const chip = el('button', 'multi-chipb running');
  const chipCount = el('span', 'n');
  chip.append(el('span', 'c', cmd), chipCount);
  chip.title = cmd;
  const b = { cmd, block, sum, retry, failOnly, list, chip, chipCount, items: [], running: true };
  chip.addEventListener('click', () => showBatch(st, b));
  for (const s of targets) {
    const id = 'run-' + Date.now().toString(36) + (cmdSeq++).toString(36);
    const ihead = el('div', 'multi-ihead');
    const caret = el('span', 'caret', '▾');
    const state = el('span', 'cmd-state', '대기');
    const big = el('button', 'cmd-copy', '⤢');
    big.title = '크게 보기';
    const icopy = el('button', 'cmd-copy', '복사');
    ihead.append(caret, el('span', 'dot'), keepText(el('span', 'multi-name', s.name)), keepText(el('span', 'multi-target', sesTarget(s))), state, big, icopy);
    const pre = el('pre', 'cmd-text term-out multi-text');
    const item = el('div', 'multi-item st-wait');
    item.append(ihead, pre);
    list.appendChild(item);
    const it = { id, s, cmd, el: item, pre, state, status: 'wait', block: item, scroll: pre, running: false, follow: false };
    ihead.addEventListener('click', () => { pre.hidden = !pre.hidden; caret.textContent = pre.hidden ? '▸' : '▾'; item.classList.toggle('shut', pre.hidden); });
    big.addEventListener('click', (e) => { e.stopPropagation(); openOutputView(it); });
    icopy.addEventListener('click', (e) => { e.stopPropagation(); wa.writeClipboard(pre.textContent); flash(`${s.name} 출력을 복사했습니다`, 'info'); });
    b.items.push(it);
  }
  retry.addEventListener('click', () => {
    const failed = b.items.filter((it) => it.status === 'fail').map((it) => sessions.find((s) => s.id === it.s.id)).filter(Boolean);
    if (failed.length && !st.running && multi === st) runMulti(st, cmd, failed);
  });
  failOnly.addEventListener('click', () => {
    const on = list.classList.toggle('only-fail');
    failOnly.textContent = on ? '모두 보기' : '실패만 보기';
    renderBatchSum(b);
  });
  fold.addEventListener('click', () => {
    const shut = fold.dataset.shut !== '1'; // not read back from the text: an English screen shows other words
    fold.dataset.shut = shut ? '1' : '';
    for (const it of b.items) { it.pre.hidden = shut; it.el.querySelector('.caret').textContent = shut ? '▸' : '▾'; it.el.classList.toggle('shut', shut); }
    fold.textContent = shut ? '모두 펼치기' : '모두 접기';
  });
  copy.addEventListener('click', () => {
    wa.writeClipboard(b.items.map((it) => `### ${it.s.name} (${sesTarget(it.s)}) · ${it.state.textContent}\n${it.pre.textContent.replace(/\n?$/, '\n')}`).join('\n'));
    flash('모든 서버의 출력을 복사했습니다', 'info');
  });
  st.out.querySelector('.cmd-empty')?.remove();
  st.batches.push(b);
  while (st.batches.length > MULTI_BATCHES_MAX) {
    const old = st.batches.findIndex((x) => !x.running);
    if (old < 0) break;
    st.batches[old].block.remove();
    st.batches[old].chip.remove();
    st.batches.splice(old, 1);
  }
  st.out.append(block);
  st.chips.append(chip);
  st.running = true;
  showBatch(st, b);
  renderBatchSum(b);
  syncMulti();

  const one = async (it) => {
    if (it.status !== 'wait') return; // stopped before its turn
    it.status = 'run';
    it.running = true;
    cmdRuns.set(it.id, it);
    const t0 = Date.now();
    setItemState(it, 'running', '실행 중');
    renderBatchSum(b);
    const tick = setInterval(() => { it.state.textContent = `실행 중 ${Math.round((Date.now() - t0) / 1000)}초`; }, 1000);
    try {
      const r = await wa.sessionExec(it.s.id, it.id, cmd);
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      const notes = [r.truncated ? `출력이 ${fmtSize(r.bytes)}를 넘어 잘랐습니다` : '', r.gap ? '출력 일부가 빠졌을 수 있습니다' : ''].filter(Boolean);
      if (r.error) { it.status = 'fail'; setItemState(it, 'error', '실패'); it.pre.append(el('span', 'cmd-err', waTr(r.error) + '\n')); } else {
        it.status = r.code === 0 ? 'ok' : 'fail';
        setItemState(it, r.code === 0 ? 'ok' : 'error', `종료 코드 ${r.code == null ? '?' : r.code} · ${secs}초`);
      }
      if (notes.length) it.state.textContent += ' · ' + notes.join(', ');
      if (!r.error && !it.pre.textContent) it.pre.append(el('span', 'cmd-none', waTr('(출력 없음)')));
    } catch (err) {
      it.status = 'fail';
      setItemState(it, 'error', '실패');
      it.pre.append(el('span', 'cmd-err', waTr(errText(err)) + '\n'));
    } finally {
      clearInterval(tick);
      it.running = false;
      cmdRuns.delete(it.id);
      renderBatchSum(b);
    }
  };
  const queue = [...b.items];
  await Promise.all(Array.from({ length: Math.min(MULTI_PARALLEL, queue.length) }, async () => {
    while (queue.length) await one(queue.shift());
  }));
  b.running = false;
  st.running = false;
  renderBatchSum(b);
  syncMulti();
}

function setupSessions() {
  $('ssh-toggle').addEventListener('click', () => { save('wa.sshShut', !load('wa.sshShut', false)); render(); });
  $('ssh-add').addEventListener('click', (e) => { e.stopPropagation(); addMenu(e); });
  setupSesListDrop();
  $('ssh-multi').addEventListener('click', (e) => { e.stopPropagation(); if (subActive() === 'multi') closeSub('multi'); else openMulti(); });
  wa.onSessions(setSessions);
  wa.onRdpState((ids) => { rdpOpenIds = new Set(ids); renderSessions(); });
  setupRdpCerts();
  sessionsLoaded = wa.sessionsGet().then(setSessions).catch((err) => flash('SSH 세션을 읽지 못했습니다: ' + errText(err)));
}


function row(cls, parts, onClick, title) {
  const r = el('li', 'row ' + (cls || ''));
  for (const p of parts) if (p) r.appendChild(p);
  if (title) r.title = title;
  if (onClick) r.addEventListener('click', onClick);
  return r;
}

const dot = (kind) => el('span', 'dot ' + (kind || ''));
const badge = (text, kind) => (text ? el('span', 'badge' + (kind ? ' ' + kind : ''), text) : null);
const winDot = (w) => dot(winState(w)); // winState: renderer/common.js
const winBadge = (w) => (w.waiting ? badge('대기') : w.done ? badge('종료', 'done') : null);

// Line icons (inline SVG in currentColor) so project, window and worktree rows read apart at a glance.
const ICONS = {
  folder: 'M1.5 13V3.5h4.5l1.5 1.5h7v8z',
  folderOpen: 'M1.5 13V3.5h4.5l1.5 1.5h6v2M1.5 13l2-6h11l-2 6z',
  folderEdit: 'M1.5 13V3.5h4.5l1.5 1.5h7v2.5M1.5 13h6M9 14.5l.4-2.1 4.2-4.2 1.7 1.7-4.2 4.2z', // 파일 주고받기: choose the receive folder
  term: 'M2 3h12v10H2zM4.5 6.5l2 1.5-2 1.5M8 10h3.5',
  branch: 'M6.5 3.5a1.5 1.5 0 1 1-3 0a1.5 1.5 0 1 1 3 0M6.5 12.5a1.5 1.5 0 1 1-3 0a1.5 1.5 0 1 1 3 0M12.5 4.5a1.5 1.5 0 1 1-3 0a1.5 1.5 0 1 1 3 0M5 5v6M11 6c0 3-6 2-6 5',
  key: 'M13.5 5.5a3 3 0 1 1-6 0a3 3 0 1 1 6 0M8.4 7.6 2.5 13.5M4 12l1.5 1.5M5.5 10.5 7 12',
  screen: 'M1.5 2.5h13v9h-13zM5.5 14h5M8 11.5V14',
  chat: 'M2 3h12v8H7l-3 2.5V11H2z', // 대화형: a speech bubble
  splitH: 'M1.5 2.5h13v11h-13zM8 2.5v11', // tmux pane split left/right
  splitV: 'M1.5 2.5h13v11h-13zM1.5 8h13', // top/bottom
  paneClose: 'M1.5 2.5h13v11h-13zM5.5 5.5l5 5M10.5 5.5l-5 5',
  history: 'M2.3 5.2A6 6 0 1 1 2 8M2 2.5v3h3M8 5v3.2l2.2 1.3', // 요청 기록: a clock turning back
  summary: 'M2.5 2.5h11v11h-11zM5 5.5h6M5 8h6M5 10.5h3.5', // 남은 일 요약: a page of lines
  download: 'M8 2v8M4.5 6.5 8 10l3.5-3.5M2.5 13.5h11', // 파일 주고받기: get the chosen files
  refresh: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9M12 1.5v2.8H9.2',
  trash: 'M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.8 6.5v4.5M9.2 6.5v4.5',
  uploadFile: 'M3.5 1.5h6l3 3v10h-9zM9.5 1.5v3h3M8 12V7.5M6 9.5l2-2 2 2', // send files / a folder into the shared folder
  uploadDir: 'M1.5 13V3.5h4.5l1.5 1.5h7v8zM8 11.5V7M6 9l2-2 2 2',
  pencil: 'M10.8 2.7l2.5 2.5L5.6 12.9 2.5 13.5l.6-3.1zM9.3 4.2l2.5 2.5', // 할 일: edit the title or the detail
  todoOpen: 'M14 8A6 6 0 1 1 2 8a6 6 0 1 1 12 0', // 할 일: not done yet (press to finish)
  todoDone: 'M14 8A6 6 0 1 1 2 8a6 6 0 1 1 12 0M5.3 8.2l1.9 1.9 3.6-4', // 할 일: done (press to reopen)
  flag: 'M3.5 14.5V1.8M3.5 2.5h8.5l-2 3 2 3H3.5', // 할 일: 우선순위
  thermo: 'M6.5 9.3V3a1.5 1.5 0 0 1 3 0v6.3a2.8 2.8 0 1 1-3 0zM8 6v5', // CPU 온도
};
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(ns, 'svg');
  s.setAttribute('class', 'ico ico-' + name);
  s.setAttribute('viewBox', '0 0 16 16');
  s.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', ICONS[name]);
  s.appendChild(path);
  return s;
}
// A button showing only an icon; the tooltip and the accessible name carry its text.
function iconButton(name, label, cls) {
  const b = el('button', 'ib' + (cls ? ' ' + cls : ''));
  b.append(icon(name));
  iconLabel(b, label);
  return b;
}
function iconLabel(b, label) { b.title = label; b.setAttribute('aria-label', label); }

function toggle(set, key, storeKey) {
  if (set.has(key)) set.delete(key); else set.add(key);
  save(storeKey, [...set]);
  render();
}

// A small menu at the pointer: [{ label, run }]. Closes on a choice, a click elsewhere or Escape.
function showMenu(e, items) {
  const m = el('div', 'ctx-menu');
  for (const it of items) {
    if (it.sep) m.appendChild(el('div', 'ctx-sep'));
    const b = el('button', null, it.label);
    if (it.title) b.title = it.title;
    b.addEventListener('click', () => { m.remove(); it.run(); });
    m.appendChild(b);
  }
  placeMenu(e, m);
  m.querySelector('button')?.focus();
}

// Shows a .ctx-menu element at the pointer, in the window (the one open before goes), closing on a click
// elsewhere or Escape. Returns a function that keeps it in the window after its content changed size.
function placeMenu(e, m) {
  document.querySelector('.ctx-menu')?.remove();
  document.body.appendChild(m);
  const fit = () => {
    const r = m.getBoundingClientRect();
    m.style.left = Math.max(6, Math.min(e.clientX, window.innerWidth - r.width - 6)) + 'px';
    m.style.top = Math.max(6, Math.min(e.clientY, window.innerHeight - r.height - 6)) + 'px';
  };
  fit();
  const off = (ev) => { if (!m.isConnected || !m.contains(ev.target)) { m.remove(); document.removeEventListener('mousedown', off, true); } };
  setTimeout(() => document.addEventListener('mousedown', off, true));
  m.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') m.remove(); });
  return fit;
}

// Claude / Codex / shell in a new window of the project (or of one of its worktrees). With two or more
// registered accounts of a kind on the main server, one item per account (its config folder).
const AGENT_DIR_ENV = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };
function agentMenu(e, p, wt) {
  const where = wt ? ` · ${wt.label}` : '';
  const start = (kind, agentId) => async () => {
    try { await pickInCell((term) => wa.startAgent(p.key, kind, wt ? wt.dir : undefined, term, agentId)); } catch (err) { flash('창을 열지 못했습니다: ' + errText(err)); }
  };
  const items = [];
  for (const [kind, label, cmd] of [['claude', 'Claude', 'claude --dangerously-skip-permissions'], ['codex', 'Codex', 'codex --dangerously-bypass-approvals-and-sandbox']]) {
    const mine = registeredAgents.filter((a) => a.server === 'main' && a.kind === kind);
    if (mine.length < 2) { items.push({ label: `${label} 시작${where}`, run: start(kind), title: cmd }); continue; }
    for (const a of mine) {
      const env = a.dir && a.dir !== `.${kind}` ? `${AGENT_DIR_ENV[kind]}="$HOME/${a.dir}" ` : '';
      items.push({ label: `${label} 시작 · ${a.name}${where}`, run: start(kind, a.id), title: env + cmd });
    }
  }
  items.push({ label: `셸 창${where}`, run: start('shell') });
  if (!wt && p.main) items.push({ label: '대화로 열기', run: () => agentChatOpen(p), title: '채팅 화면에서 Claude·Codex에게 일을 시킵니다 (설정 > 화면 방식)' });
  // Local mode, right click: the folder in Windows Explorer and in VS Code (only when VS Code is on this PC).
  const dir = wt ? wt.dir : p.main;
  if (isLocalMode() && dir && e.type === 'contextmenu') {
    items.push({ label: '탐색기에서 열기', sep: true, run: () => openLocalFolder('explorer', dir), title: 'Windows 탐색기로 이 폴더를 엽니다' });
    if (localVscode) items.push({ label: 'VS Code에서 열기', run: () => openLocalFolder('vscode', dir), title: 'VS Code로 이 폴더를 엽니다' });
  }
  // Right click on the project row only (not its + button or a worktree): its colour, and a plain folder may go to the trash.
  if (!wt && e.type === 'contextmenu') items.push({ label: '색상 변경…', sep: true, run: () => colorMenu(e, p), title: p.main ? '목록에서 이 프로젝트의 이름과 아이콘 색' : '목록에서 이 작업 공간의 이름과 아이콘 색' });
  // A row with an open tmux session: a session of its own (no project folder) can be renamed; any can be closed.
  if (!wt && e.type === 'contextmenu' && p.windows.length) {
    if (!p.main) items.push({ label: '작업 공간 이름 변경…', sep: true, run: () => renameSessionDialog(p), title: `작업 공간 ${p.session}의 이름을 바꿉니다` });
    else if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(p.key)) items.push({ label: '이름 변경…', sep: true, run: () => projectLabelDialog(p), title: '목록에 보이는 이름만 바꿉니다. 서버 폴더 이름은 그대로입니다' });
    items.push({ label: p.main ? '프로젝트 작업 닫기…' : '작업 공간 닫기…', sep: !!p.main, run: () => killSessionDialog(p), title: p.main ? `이 프로젝트의 창을 모두 닫습니다. 서버의 ${p.key} 폴더와 파일은 그대로 둡니다` : `작업 공간 ${p.session}과 그 창을 모두 닫습니다` });
  }
  if (!wt && e.type === 'contextmenu' && p.main && !p.windows.length && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(p.key)) items.push({ label: '이름 변경…', sep: true, run: () => projectLabelDialog(p), title: '목록에 보이는 이름만 바꿉니다. 서버 폴더 이름은 그대로입니다' });
  if (!wt && e.type === 'contextmenu' && p.deletable) items.push({ label: '삭제…', sep: true, run: () => deleteProjectDialog(p), title: `서버의 ${p.key} 폴더를 휴지통(~/.wa-trash)으로 옮기고 이 프로젝트의 창을 모두 닫습니다` });
  showMenu(e, items);
}

// Local mode: a folder of the work-all Linux in Explorer (\\wsl.localhost\work-all\...) or VS Code (main.js checks it).
async function openLocalFolder(kind, dir) {
  try {
    const r = await (kind === 'vscode' ? wa.openInVscode(dir) : wa.openInExplorer(dir));
    if (!r.ok) flash('열지 못했습니다: ' + (r.reason || ''));
  } catch (err) { flash('열지 못했습니다: ' + errText(err)); }
}

// Local mode's Windows 폴더 추가 (main.js wa:local-add-folder): a folder on this PC's drives shows as a project. The
// note about speed comes first, once, before the folder picker.
async function addWindowsFolder() {
  if (!(await askYes('Windows 폴더를 프로젝트로 추가할까요?\nWindows 폴더에서는 git·npm·빌드가 몇 배 느립니다.\n자주 빌드하는 프로젝트는 새로 만들거나 GitLab에서 가져오세요.', '폴더 고르기', '취소'))) return;
  try {
    const r = await wa.local.addFolder();
    if (r.ok) flash(`${r.name} 폴더를 프로젝트로 추가했습니다`, 'info');
  } catch (err) { flash('폴더를 추가하지 못했습니다: ' + errText(err)); }
}

// The colours of LIST_COLORS at the same spot as the menu before, the current one checked; 기본 색상 drops it.
// Kept on this PC (localStorage, like the stars), by the project key: the folder's name, or the tmux session's.
function colorMenu(e, p) {
  colorPicker(e, listColor(listColors, p.key), (id) => { listColors = setListColor(listColors, p.key, id); save('wa.listColors', listColors); render(); });
}
// The eight colours and 기본 색상 as a small menu; pick(id or null).
function colorPicker(e, now, onPick) {
  const m = el('div', 'ctx-menu color-menu');
  const pick = (id) => { m.remove(); onPick(id); };
  for (const c of LIST_COLORS) {
    const b = el('button', 'color-item' + (now && now.id === c.id ? ' current' : ''));
    const sw = el('span', 'color-swatch');
    sw.style.background = c.hex;
    b.append(el('span', 'color-mark', now && now.id === c.id ? '✓' : ''), sw, el('span', null, c.label));
    b.addEventListener('click', () => pick(c.id));
    m.appendChild(b);
  }
  m.appendChild(el('div', 'ctx-sep'));
  const reset = el('button', 'color-item' + (now ? '' : ' current'));
  reset.append(el('span', 'color-mark', now ? '' : '✓'), el('span', 'color-swatch none'), el('span', null, '기본 색상'));
  reset.addEventListener('click', () => pick(null));
  m.appendChild(reset);
  placeMenu(e, m);
  (m.querySelector('.color-item.current') || m.querySelector('button'))?.focus();
}

// --- the window rows under a project: order (this PC), colour (this PC), 이름 변경 and 닫기 (the server) ---------
// Keyed by tmux's window id ('@7'), which stays with a window whatever its index (renumber-windows moves indices).
// The order is the sidebar's only: the windows keep their tmux indices, so open tabs and split cells stay put.
let winOrder = load('wa.winOrder', {});   // session -> [window ids] as dragged
let winColors = load('wa.winColors', {}); // window id -> LIST_COLORS id
const winKey = (w) => w.id || '';
function orderedWindows(p) {
  const order = winOrder[p.session];
  if (!Array.isArray(order) || !order.length) return p.windows;
  const pos = new Map(order.map((id, i) => [id, i]));
  return [...p.windows].sort((a, b) => (pos.has(a.id) ? pos.get(a.id) : 1e6 + a.index) - (pos.has(b.id) ? pos.get(b.id) : 1e6 + b.index));
}
function moveWindowRow(p, fromId, toId, after) {
  if (!fromId || fromId === toId) return;
  const ids = orderedWindows(p).map((w) => w.id).filter(Boolean).filter((id) => id !== fromId);
  const at = ids.indexOf(toId);
  if (at < 0) return;
  ids.splice(after ? at + 1 : at, 0, fromId);
  winOrder = { ...winOrder, [p.session]: ids };
  save('wa.winOrder', winOrder);
  render();
}
const WINDOW_MIME = 'application/x-wa-window';
function dragWindowRow(r, p, w) {
  if (!w.id) return;
  const clear = () => { for (const x of document.querySelectorAll('#projects .row.win.drop-before, #projects .row.win.drop-after')) x.classList.remove('drop-before', 'drop-after'); };
  r.draggable = true;
  r.dataset.wid = w.id;
  r.addEventListener('dragstart', (e) => {
    e.stopPropagation();
    e.dataTransfer.setData(WINDOW_MIME, `${p.session}\t${w.id}`);
    e.dataTransfer.setData(`application/x-wa-window-${p.session.toLowerCase()}`, '1'); // which session, readable during dragover
    e.dataTransfer.effectAllowed = 'move';
    r.classList.add('dragging');
    projectDrag = true;
  });
  r.addEventListener('dragend', () => {
    r.classList.remove('dragging');
    clear();
    projectDrag = false;
    if (renderAfterDrag) { renderAfterDrag = false; render(); }
  });
  r.addEventListener('dragover', (e) => {
    if (![...e.dataTransfer.types].includes(`application/x-wa-window-${p.session.toLowerCase()}`)) return; // another project's window
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    const b = r.getBoundingClientRect();
    clear();
    r.classList.add(e.clientY > b.top + b.height / 2 ? 'drop-after' : 'drop-before');
  });
  r.addEventListener('drop', (e) => {
    const v = e.dataTransfer.getData(WINDOW_MIME);
    if (!v) return;
    e.preventDefault();
    e.stopPropagation();
    const [session, id] = v.split('\t');
    const after = r.classList.contains('drop-after');
    clear();
    if (session === p.session) moveWindowRow(p, id, w.id, after);
  });
}
function windowMenu(e, p, w) {
  const sp = summaryPane(w);
  const items = [
    ...(sp ? [{ label: '남은 일 요약', run: () => showSummary(p.session, w.index, sp, w.name), title: '이 창의 Claude가 한 일, 남은 일, 내가 할 일을 짧게 정리해 봅니다. Claude에게 입력하지 않습니다' }] : []),
    { label: '이름 변경…', run: () => renameWindowDialog(p, w), title: '서버의 창 이름을 바꿉니다' },
    ...((w.agents || []).length === 1 ? [{ label: '이 AI 이름 바꾸기…', run: () => renamePaneDialog(p, w, w.agents[0].pane, w.agents[0].kind === 'codex' ? 'Codex' : 'Claude'), title: '이 창의 AI에 이름을 붙입니다. 폰에도 같은 이름으로 보입니다' }] : []),
    { label: '색상 변경…', run: () => colorPicker(e, listColor(winColors, winKey(w)), (id) => { winColors = setListColor(winColors, winKey(w), id); save('wa.winColors', winColors); render(); }) },
    { label: '창 닫기…', sep: true, run: () => killWindowDialog(p, w), title: '이 창과 그 안에서 돌던 작업을 끝냅니다' },
  ];
  if (!w.id) for (const x of items) x.run = () => flash('서버 정보를 아직 읽는 중입니다. 잠시 뒤 다시 하세요', 'info'); // an older probe line without the id
  showMenu(e, items);
}
async function renameWindowDialog(p, w) {
  const r = await formDialog({ title: '창 이름 변경', okText: '바꾸기', note: `${projLabel(p)}의 창 #${w.index}`,
    fields: [{ label: '이름', ph: w.name, value: w.name }], enable: ([v]) => !!v.trim(),
    submit: ([v]) => wa.renameWindow(p.session, w.id, v) });
  if (r) flash('창 이름을 바꿨습니다', 'info');
}
// 이 AI 이름 바꾸기: the name of one agent pane (lib/remote.js paneName), kept on the server, so the phone shows it
// too; empty goes back to `num` ("Claude 2").
async function renamePaneDialog(p, w, pane, num) {
  const a = (w.agents || []).find((x) => x.pane === pane);
  const r = await formDialog({ title: '이 AI 이름 바꾸기', okText: '바꾸기', note: `${projLabel(p)}의 창 #${w.index} · ${num}. 비우면 원래 이름으로 돌아갑니다`,
    fields: [{ label: '이름 (30자까지)', ph: num, value: (a && a.name) || '' }], enable: ([v]) => Array.from(v.trim()).length <= 30,
    submit: ([v]) => wa.paneName(p.session, w.index, pane, v) });
  if (r) flash('이름을 바꿨습니다', 'info');
}
async function killWindowDialog(p, w) {
  const busy = [w.claude && 'Claude', w.codex && 'Codex'].filter(Boolean);
  const text = `${w.name} 창을 닫을까요?\n${busy.length ? `이 창에서 ${busy.join('·')}가 실행 중입니다. 닫으면 작업이 끝납니다.` : '창 안에서 돌던 작업도 끝납니다.'}`;
  if (!(await askYes(text, '닫기', '취소', { safe: true }))) return;
  try {
    await wa.killWindow(p.session, w.id);
    if (w.id && winColors[w.id]) { winColors = setListColor(winColors, w.id, null); save('wa.winColors', winColors); }
    flash(`${w.name} 창을 닫았습니다`, 'info');
  } catch (err) { flash(errText(err)); }
}

// Drag a project (by its header) onto another to put it before or after it (upper or lower half).
// The header is the drag source: dragstart fires at the draggable element, so a draggable <li> could not
// tell a header grab from a window row. While a drag is on, render() waits (the 3 s tree poll would replace
// the dragged row and end the drag) and runs once at dragend.
const PROJECT_MIME = 'application/x-wa-project';
let projectDrag = false;
let renderAfterDrag = false;
function dragProject(li, head) {
  const clear = () => { for (const x of document.querySelectorAll('.project.drop-before, .project.drop-after')) x.classList.remove('drop-before', 'drop-after'); };
  head.draggable = true;
  head.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData(PROJECT_MIME, li.dataset.key);
    e.dataTransfer.effectAllowed = 'move';
    li.classList.add('dragging');
    projectDrag = true;
    edgeScroll($('projects'));
  });
  head.addEventListener('dragend', () => {
    li.classList.remove('dragging');
    clear();
    projectDrag = false;
    if (renderAfterDrag) { renderAfterDrag = false; render(); }
  });
  li.addEventListener('dragover', (e) => {
    if (![...e.dataTransfer.types].includes(PROJECT_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const r = li.getBoundingClientRect();
    const after = e.clientY > r.top + Math.min(r.height, 30) / 2;
    clear();
    li.classList.add(after ? 'drop-after' : 'drop-before');
  });
  li.addEventListener('drop', (e) => {
    const key = e.dataTransfer.getData(PROJECT_MIME);
    if (!key) return;
    e.preventDefault();
    e.stopPropagation();
    const after = li.classList.contains('drop-after');
    clear();
    moveProject(key, li.dataset.key, after);
  });
}

// While a project is dragged, holding the pointer near the top or bottom edge of the list scrolls it, faster
// the closer to the edge; above or below the list (still over the sidebar) it scrolls at full speed. The wheel
// can't do this: Chromium delivers no wheel events during a drag on Windows, and its own edge scroll is a
// slow few pixels. dragover keeps firing (~50 ms) while the pointer rests, so its last position drives a
// frame loop; the loop stops at dragend or once dragover goes quiet (the pointer left the window).
const EDGE_ZONE = 48;   // px from the edge where scrolling starts
const EDGE_SPEED = 1000; // px per second at the edge (per second, not per frame: a 144 Hz screen is no faster)
// Each drag gets its own run number, so a loop left from the drag before ends instead of doubling the speed;
// the loop sleeps while dragover is quiet and the next dragover wakes it, so a lost dragend costs nothing.
let edgeRun = 0;
function edgeScroll(box) {
  const run = ++edgeRun;
  let x = 0, y = 0, seen = 0, last = 0, carry = 0, running = false;
  const stale = () => !projectDrag || run !== edgeRun;
  const track = (e) => {
    if (stale()) { document.removeEventListener('dragover', track, true); return; }
    x = e.clientX; y = e.clientY; seen = performance.now();
    if (!running) { running = true; last = seen; carry = 0; requestAnimationFrame(step); }
  };
  document.addEventListener('dragover', track, true);
  const step = (now) => {
    if (stale()) { running = false; document.removeEventListener('dragover', track, true); return; }
    if (now - seen > 300) { running = false; return; }
    const dt = Math.min(50, Math.max(0, now - last));
    last = now;
    const side = $('side').getBoundingClientRect();
    let px = 0;
    if (x >= side.left && x <= side.right) {
      const r = box.getBoundingClientRect();
      const zone = Math.min(EDGE_ZONE, r.height / 4);
      const into = y < r.top + zone ? -(r.top + zone - y) : y > r.bottom - zone ? y - (r.bottom - zone) : 0;
      px = Math.sign(into) * EDGE_SPEED * Math.min(1, Math.abs(into) / zone) * dt / 1000;
    }
    carry = px ? carry + px : 0; // scrollTop takes whole pixels; keep the rest so a slow scroll still moves
    const whole = Math.trunc(carry);
    if (whole) { box.scrollTop += whole; carry -= whole; }
    requestAnimationFrame(step);
  };
}

let hintClash = new Set(); // render(): login name parts shared by different e-mails (agentHint)

function renderProject(p) {
  const open = expanded.has(p.key);
  const claude = p.windows.filter((w) => w.claude).length;
  const waiting = p.waiting || p.windows.some((w) => w.waiting);
  const attn = p.windows.some(askingOf);
  const finished = !waiting && !attn && p.windows.some(finishedOf);
  const li = el('li', 'project');
  li.dataset.key = p.key;
  // Every project has it, a tmux session with no folder under ~/project too (its window opens where the session started).
  const plus = el('span', 'plus', '+');
  plus.title = p.main ? 'Claude, Codex 또는 셸을 새 창에서 시작' : 'Claude, Codex 또는 셸을 이 작업 공간의 새 창에서 시작 (작업 공간을 시작한 폴더에서)';
  plus.addEventListener('click', (e) => { e.stopPropagation(); agentMenu(e, p); });
  const fav = favorites.has(p.key);
  const star = el('span', 'star' + (fav ? ' on' : ''), fav ? '★' : '☆');
  star.title = fav ? '즐겨찾기에서 빼기' : '즐겨찾기 (이름순·활동순에서 맨 위에 고정)';
  star.addEventListener('click', (e) => { e.stopPropagation(); toggle(favorites, p.key, 'wa.favorites'); });
  const head = row('head' + (waiting ? ' wait' : ''), [
    el('span', 'caret', open ? '▾' : '▸'),
    icon(open ? 'folderOpen' : 'folder'),
    keepText(el('span', 'name', projLabel(p))),
    claude ? el('span', 'count', String(claude)) : null,
    waiting ? badge('대기') : finished && p.windows.some((w) => w.done) ? badge('종료', 'done') : null,
    !open && (attn || finished) ? dot(attn ? 'attn' : 'done') : null,
    star,
    plus,
  ], () => { launchKey = p.key; save('wa.launchKey', launchKey); agentChatHeadClick(p) || toggle(expanded, p.key, 'wa.expanded'); }, projectLabels[p.key] ? `서버 폴더: ${p.session}` : p.session !== p.name ? `서버에서 쓰는 이름: ${p.session}` : '');
  const color = listColor(listColors, p.key);
  if (color) { head.classList.add('colored'); head.style.setProperty('--row-color', color.hex); }
  head.addEventListener('contextmenu', (e) => { e.preventDefault(); agentMenu(e, p); });
  dragProject(li, head);
  li.appendChild(head);
  if (!open) return li;

  const ul = el('ul', 'children');
  const chatRow = agentChatRow(p);
  if (chatRow) ul.appendChild(chatRow);
  // No window yet: a click offers what the + offers (Claude, Codex or a shell).
  if (!p.windows.length) {
    const r = row('empty start', [el('span', 'name', '아직 창이 없습니다 · 눌러서 시작')]);
    r.addEventListener('click', (e) => { e.stopPropagation(); agentMenu(e, p); });
    ul.appendChild(r);
  }
  for (const w of orderedWindows(p)) {
    const tab = { kind: 'window', session: p.session, window: w.index };
    const active = same(current, tab);
    const login = agentHint(w.agents, hintClash);
    const wr = row((active ? 'win active' : cellOf(tab) ? 'win in-cell' : 'win') + (askingOf(w) ? ' attn' : ''), [
      winDot(w),
      icon('term'),
      keepText(el('span', 'name', w.name)),
      winBadge(w),
      (w.agents || []).length === 1 && w.agents[0].name ? el('span', 'hint', w.agents[0].name) : null, // its one AI's name
      login ? el('span', 'hint login', login) : null,
      el('span', 'hint idx', `#${w.index}`),
    ], () => selectWindow(p.session, w.index), windowTitle(w) || (w.claude ? 'claude 실행 중' : `#${w.index}`));
    const wc = w.id && listColor(winColors, w.id);
    if (wc) { wr.classList.add('colored'); wr.style.setProperty('--row-color', wc.hex); }
    wr.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); windowMenu(e, p, w); });
    dragWindowRow(wr, p, w);
    ul.appendChild(wr);
    // Several agents in the window (split panes): a row each, as on the phone; a click goes to that pane.
    for (const x of agentPaneRows(w)) {
      ul.appendChild(row('agent-pane' + (x.state === 'attn' ? ' attn' : ''), [dot(x.state), keepText(el('span', 'name', x.label))],
        () => selectAgentPane(p.session, w.index, x.pane), x.title));
      const claude = (w.agents || []).some((a) => a.pane === x.pane && a.kind === 'claude');
      ul.lastChild.addEventListener('contextmenu', (e) => {
        e.preventDefault(); e.stopPropagation();
        showMenu(e, [
          ...(claude ? [{ label: '남은 일 요약', run: () => showSummary(p.session, w.index, x.pane, `${w.name} · ${x.label}`), title: '이 칸의 Claude가 한 일, 남은 일, 내가 할 일을 짧게 정리해 봅니다' }] : []),
          { label: '이 AI 이름 바꾸기…', run: () => renamePaneDialog(p, w, x.pane, x.num), title: '이 칸의 AI에 이름을 붙입니다. 폰에도 같은 이름으로 보입니다' },
        ]);
      });
    }
  }
  if (p.worktrees.length) {
    const wtOpen = expandedWt.has(p.key);
    ul.appendChild(row('wt-head', [el('span', 'caret', wtOpen ? '▾' : '▸'), icon('branch'), el('span', 'name', `worktree ${p.worktrees.length}`)],
      () => toggle(expandedWt, p.key, 'wa.expandedWt')));
    if (wtOpen) {
      for (const wt of p.worktrees) {
        ul.appendChild(row('wt', [
          keepText(el('span', 'name', wt.label)),
          wt.window != null ? el('span', 'hint', `#${wt.window}`) : null,
        ], () => openWorktree(wt.dir), wt.window != null ? `${wt.dir} (창 #${wt.window})` : `${wt.dir}: 누르면 셸 창을 엽니다`));
        ul.lastChild.addEventListener('contextmenu', (e) => { e.preventDefault(); agentMenu(e, p, wt); });
      }
    }
  }
  li.appendChild(ul);
  return li;
}

// Everything waiting for an answer, in sidebar order. Older hooks name no window and mark the whole
// project; those go to the project's first claude window, as wa.onGoto does.
function waitingList() {
  const list = [];
  for (const p of ordered(tree)) {
    if (p.waiting) list.push({ p, w: p.windows.find((x) => x.claude) || p.windows[0], text: p.waiting, whole: true });
    for (const w of p.windows) if (w.waiting) list.push({ p, w, text: w.waiting });
  }
  return list;
}

function renderWaiting() {
  const list = waitingList();
  $('waiting-box').hidden = !list.length;
  $('waiting-count').textContent = String(list.length);
  $('waiting').replaceChildren(...list.map(({ p, w, text, whole }) => {
    const name = el('span', 'name');
    keepText(name).append(el('span', 'wp', p.name), whole ? '' : ` · ${w.name}`);
    const active = !whole && same(current, { kind: 'window', session: p.session, window: w.index });
    return row('wait-item' + (active ? ' active' : '') + (w ? '' : ' none'), [
      dot('wait'),
      name,
      el('span', 'hint', whole ? '창 미상' : `#${w.index}`),
    ], w ? () => selectWindow(p.session, w.index) : null,
    !whole ? text : `${text}\n창 번호가 없는 알림입니다. ${w ? '누르면 이 프로젝트의 claude 창으로 갑니다.' : '이 프로젝트에 열린 창이 없습니다.'}`);
  }));
}

// Tabs over the main terminal: the tmux windows shown there (picked in the sidebar or followed inside tmux),
// in the order first shown. × takes a window off the bar only; the tmux window keeps running. The window on
// screen always has a tab, so its × shows only while other tabs are left to go to. While the area is split
// every cell has a bar of its own above it with the tabs of that cell (renderer/celltabs.js) and the top bar
// hides; there every tab has its ×, and closing a cell's last tab closes the cell.
let mainTabs = load('wa.mainTabs', []); // [{ session, window }]
const tabWin = (x) => ({ kind: 'window', session: x.session, window: x.window });

// In a split area the cell that showed the tab goes on to the next tab of its bar, or closes when it had no
// other (the last cell stays and moves on to the next tab).
function closeMainTab(x) {
  const tab = tabWin(x);
  const i = mainTabs.findIndex((y) => same(tabWin(y), tab));
  if (i < 0) return;
  pinTabs();
  const c = cellOf(tab);
  const strip = c && allCells().length > 1 ? stripOf(c) : null; // before it leaves
  mainTabs.splice(i, 1);
  save('wa.mainTabs', mainTabs);
  tabHome.delete(WaCellTabs.key(tab));
  if (c && strip) { showNextInCell(c, strip, tab); return; }
  const next = mainTabs[i] || mainTabs[i - 1];
  if (c && next) selectWindow(next.session, next.window); else renderMainTabs();
}

function winTabButton(x, split) {
  const tab = tabWin(x);
  const p = projectOf(x.session);
  const w = p && p.windows.find((v) => v.index === x.window);
  const on = split ? !!cellOf(tab) : same(tab, current);
  const b = el('button', (on ? 'on' : cellOf(tab) ? 'in-cell' : '') + (askingOf(w) ? ' attn' : ''));
  b.title = (w && windowTitle(w)) || `${x.session} · 창 #${x.window}`;
  b.append(winDot(w), el('span', 'label', `${p ? p.name : x.session} · ${w ? w.name : '#' + x.window}`));
  if (split || !on || mainTabs.length > 1) {
    const close = el('span', 'x', '×');
    close.title = '탭만 닫습니다. 서버에서 하던 작업은 계속됩니다';
    close.addEventListener('click', (e) => { e.stopPropagation(); closeMainTab(x); });
    b.appendChild(close);
  }
  b.addEventListener('click', () => clickTab(tab));
  b.addEventListener('auxclick', (e) => { if (e.button === 1) closeMainTab(x); }); // middle click
  splitDragButton(b, tab);
  return b;
}

// Brings a bar's shown tab into view when it changed since the last time.
function scrollTabOn(bar) {
  const b = bar.querySelector('button.on');
  const key = b ? b.dataset.key : '';
  if (bar.dataset.on === key) return;
  bar.dataset.on = key;
  if (b) b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function renderMainTabs() {
  if (tabDrag) { renderAfterDrag = true; return; } // a new button would end the drag
  let added = false;
  for (const c of allCells()) {
    const t = c.tab;
    if (t && t.kind === 'window' && !mainTabs.some((x) => same(tabWin(x), t))) { mainTabs.push({ session: t.session, window: t.window }); added = true; }
  }
  if (added) save('wa.mainTabs', mainTabs);
  renderToolBar();
  pinTabs();
  const split = allCells().length > 1;
  const button = (t) => {
    const b = t.kind === 'ssh' ? sshTabButton(sshTabs.find((y) => y.tid === t.id), split)
      : t.kind === 'rdp' ? rdpTabButton(rdpTabs.find((y) => y.tid === t.id), split)
        : t.kind === 'agentchat' ? agentChatTabButton(agentChatTabs.find((y) => y.tid === t.id), split) : winTabButton(t, split);
    b.dataset.key = WaCellTabs.key(t);
    return b;
  };
  const bar = $('main-tabs');
  if (!split) {
    const all = allTabs();
    bar.replaceChildren(...all.map(button));
    bar.hidden = !all.length;
    scrollTabOn(bar);
    return;
  }
  bar.replaceChildren();
  bar.hidden = true;
  delete bar.dataset.on;
  const strips = WaCellTabs.strips(allTabs(), allCells(), tabHome, activeCell.id);
  for (const c of allCells()) {
    cellEl(c);
    const list = strips.get(c.id);
    c.tabs.replaceChildren(...(list.length ? list.map(button) : [el('span', 'empty', '비어 있음')]));
    scrollTabOn(c.tabs);
  }
}

function render() {
  if (projectDrag || tabDrag) { renderAfterDrag = true; return; }
  if (subActive() === 'notes') renderNoteTabs();
  renderWaiting();
  renderMainTabs();
  renderCellHeads();
  renderAttention();
  const list = $('projects');
  const top = list.scrollTop;
  const empty = loaded ? row('empty', [el('span', 'name', '프로젝트가 없습니다')])
    : row('empty', [el('span', 'spin'), el('span', 'name', '불러오는 중입니다')]);
  hintClash = hintClashes(tree.flatMap((p) => p.windows.flatMap((w) => w.agents || [])));
  list.replaceChildren(...(tree.length ? ordered(tree).map(renderProject) : [empty]));
  list.scrollTop = top;
  const launcher = $('panes').querySelector('.placeholder[data-launcher]');
  if (launcher) renderLauncher(launcher);
  renderSessions();
  const on = (id) => (subActive() === id ? 'active' : '');
  // The SSH-session user's work server only gives updates: no btop, files or MD editor.
  const server = mode === 'tmux';
  // Each entry: [id, row]; the ids the user hid (도구 표시 설정, kept on this PC) are left out.
  const entries = [
    ...tools.filter((id) => server || id === 'local').map((id) => [id, row(on(id), [el('span', 'name', TOOL_LABELS[id] || id)], () => selectTool(id))]),
    ...(ready && server ? [['files', row(on('files'), [el('span', 'name', '파일 주고받기')], () => openFiles(), localHidden('shared-folder') ? '서버로 보내기, ~/outbox·~/inbox' : '서버로 보내기, ~/outbox·~/inbox·공유 폴더')]] : []),
    ...(ready ? [
      ...(server ? [['assistant', row(on('assistant'), [el('span', 'name', '비서'), assistantBadge()], () => openAssistant(),
        '내 프로젝트에서 하다 만 일: push 안 한 커밋, 오래 둔 변경, 머지 뒤 남은 작업 폴더, 오래 기다리는 AI')]] : []),
      ...(deployShown ? [['deploy', row(on('deploy'), [el('span', 'name', '배포 현황')], () => openDeploy(), 'GitLab 배포 가능 프로젝트, 미배포 변경, 파이프라인')]] : []),
      ...(deployShown || mrSt.connected ? [['mr', row(on('mr'), [el('span', 'name', '내 MR'), mrSt.unseen ? el('span', 'count', String(mrSt.unseen)) : null], () => openMr(),
        '내가 올린 MR과 병합 뒤 파이프라인 (읽기 전용). 끝나면 알림')]] : []),
      ...(server ? [['alerts', row(on('alerts'), [el('span', 'name', '알림 기록'), alertsUnread ? el('span', 'count', String(alertsUnread)) : null], () => openAlerts(),
        `최근 알림: AI 응답 대기와 확인 요청, 파이프라인 결과 (${keyLabel('Shift+U')}: 다음 대기 창)`)]] : []),
      ['multi', row(on('multi'), [el('span', 'name', '일괄 명령')], () => openMulti(), '체크한 여러 SSH 세션에 같은 명령을 보내고 서버마다 결과를 봅니다')],
      ...(load('wa.toolBar', true) ? [] : [['toolbar', row('', [el('span', 'name', '버튼 바 보이기')], () => setToolBar(true), '자주 쓰는 명령 버튼과 동시 입력')]]),
      ...(server ? [['docs', row(on('docs'), [el('span', 'name', 'MD 편집/조회')], () => openDocs(), '서버의 마크다운 파일 편집과 미리보기')]] : []),
      ...webLinks.map((l) => ['web:' + l.url, row('', [keepText(el('span', 'name', l.label))], () => wa.openWeb(l.url).catch((err) => flash(errText(err))),
        `${l.url}\n새 창에서 엽니다. 처음 한 번 로그인하면 다음에도 유지됩니다 (F5 새로고침, Alt+← 뒤로)`)]),
      ['notes', row(on('notes'), [el('span', 'name', '메모')], () => openNotes(), `메모 (${keyLabel('Shift+M')})`)],
      ['todo', row(on('todo'), [el('span', 'name', '할 일')], () => openTodo(), '할 일 목록: 공통과 프로젝트별')],
      ...(mode === 'tmux' ? [['chat', row(on('chat'), [el('span', 'name', '채팅'), chatUnread ? el('span', 'count', String(chatUnread)) : null], () => openChat(), '이 서버의 work-all 사용자끼리')]] : []),
      ...(server ? [['passwd', row('', [el('span', 'name', '비밀번호 변경')], () => changePasswordDialog(), '작업 서버 계정의 비밀번호를 바꿉니다')],
        ['tmuxhelp', row(on('tmuxhelp'), [el('span', 'name', '단축키 도움말')], () => openTmuxHelp(), '작업 서버의 창(터미널)에서 쓰는 단축키와 work-all 전용 동작')],
        ['teamusage', row(on('teamusage'), [el('span', 'name', '사용량 현황')], () => openTeamUsage(), 'AI 로그인·서버 계정별 Claude·Codex·omo 토큰 사용량')],
        ['memguard', row(on('memguard'), [el('span', 'name', '서버 메모리 가드'), memGuardBadge()], () => openMemGuard(), '작업 서버의 남은 메모리·스왑과 내 계정의 큰 프로세스, 작업 프로세스 종료')],
        ...(auditGroup === 'session' || auditGroup === 'member'
          ? [['audit', row(on('audit'), [el('span', 'name', '접속·명령 기록')], () => openAudit(), '관리자(wa-admin): 지정한 계정의 접속 IP와 실행한 명령')]] : [])] : [])] : []),
  ].filter(([id]) => !toolLocalHidden(id) && !(id === 'passwd' && isLocalMode())); // local mode: no team server (main.js refuses these too)
  shownTools = entries.map(([id, r]) => ({ id, label: r.querySelector('.name').textContent }));
  const hidden = hiddenTools();
  const visible = entries.filter(([id]) => !hidden.has(id));
  for (const [id, r] of visible) {
    r.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      showMenu(e, [{ label: '목록에서 숨기기', run: () => setToolHidden(id, true) }, { label: '도구 표시 설정…', run: () => toolsDialog() }]);
    });
  }
  const nHidden = entries.length - visible.length;
  $('tools').replaceChildren(...visible.map(([, r]) => r),
    ...(nHidden && !visible.length ? [row('muted', [el('span', 'name', `숨긴 도구 ${nHidden}개`)], () => toolsDialog(), '누르면 표시할 도구를 고릅니다')] : []));
  if (subShown()) renderSubTabs();
  markUsage(); // the pane's agent may be another card's now (tree, tab or cell changed)
}

// First window to show: the last one used, else the first window running claude, else any.
function firstWindow() {
  const last = load('wa.last', null);
  const has = (s, i) => tree.some((p) => p.session === s && p.windows.some((w) => w.index === i));
  if (last && has(last.session, last.window)) return last;
  for (const p of tree) for (const w of p.windows) if (w.claude) return { session: p.session, window: w.index };
  const p = tree.find((x) => x.windows.length);
  return p ? { session: p.session, window: p.windows[0].index } : null;
}

// Centered message in the terminal area until the first terminal shows (spinner while waiting).
function placeholder(text, spinning) {
  let p = $('panes').querySelector('.placeholder');
  if (!p) { p = el('div', 'placeholder'); $('panes').appendChild(p); }
  delete p.dataset.launcher;
  delete p.dataset.sig;
  p.replaceChildren(...(spinning ? [el('span', 'spin')] : []), el('span', null, text));
}

// The main area with no window in it, in the tmux mode: a guide in big centred steps, so nobody has to know
// about terminals or type `claude` (both editions; no word about tmux or scripts):
//   1. no project yet: 프로그램 안내 (what this is, what it helps with) and 프로젝트 만들기 (addProjectDialog)
//   2. a project with no AI window: AI 연결, Claude / Codex / 나중에 (connectAgent: login first if needed)
//   3. a project with AI windows: 이어서 하기 for them, or another one
// The project is the one last clicked in the sidebar (launchKey), else the first in the list.
let launchKey = load('wa.launchKey', null);
const guideLater = new Set(); // projects whose AI step got 나중에 (this run only)
function emptyMain() {
  if (mode === 'ssh') { placeholder('왼쪽에서 SSH 세션을 고르세요', false); return; }
  let p = $('panes').querySelector('.placeholder');
  if (!p) { p = el('div', 'placeholder'); $('panes').appendChild(p); }
  p.dataset.launcher = '1';
  renderLauncher(p);
}

function launcherTarget() {
  const list = ordered(tree);
  return list.find((x) => x.key === launchKey) || list[0] || null;
}

// The AI step's login hand-over: the guided login (agentLoginFlow) of the default account of that kind on the
// main server, the same dialog as 사용량's AI 연결 and 재인증. A default not in the user's list is added on
// success (main.js registerLogin). -> true once logged in.
function aiLogin(kind) {
  return agentLoginFlow(kind);
}

// Claude or Codex in project `p`: installed and logged in, it starts in a new window of the project; not logged
// in, the guided login comes first and the agent starts after it; not installed yet (a new account
// installs them in the background for a few minutes), it says so. -> a message for the guide, or ''.
async function connectAgent(p, kind) {
  const st = await wa.agentAuth(kind).catch(() => 'unknown');
  if (st === 'missing') return `${AGENT_NAMES[kind]}가 아직 설치되지 않았습니다. 새 계정은 처음 몇 분 동안 자동으로 설치합니다. 잠시 뒤 다시 눌러 주세요.`;
  // Not logged in: the login first, and once it succeeded the agent starts here as it would have.
  if (st === 'login' && !(await aiLogin(kind))) return `${AGENT_NAMES[kind]} 로그인을 마치지 않았습니다. 다시 누르면 로그인부터 이어서 안내합니다.`;
  await pickInCell((term) => wa.startAgent(p.key, kind, undefined, term));
  return '';
}

// The guide's step after 프로젝트 만들기: the new project's window is on screen, so AI 연결 asks over it.
function aiStepDialog(name) {
  const { box, close } = modalBox('AI 연결');
  box.appendChild(el('p', 'muted', `${name} 프로젝트를 만들었습니다. 함께 일할 AI 도우미를 고르세요. 처음이면 로그인부터 안내합니다.`));
  const error = el('p', 'ses-error');
  const buttons = el('div', 'buttons');
  const pick = (kind, label, primary) => {
    const b = el('button', primary ? 'primary' : null, label);
    b.addEventListener('click', async () => {
      for (const x of buttons.querySelectorAll('button')) x.disabled = true;
      error.textContent = '';
      try {
        const msg = await connectAgent({ key: name }, kind);
        if (!msg) { close(); return; }
        error.textContent = msg;
      } catch (err) { error.textContent = errText(err); }
      for (const x of buttons.querySelectorAll('button')) x.disabled = false;
    });
    return b;
  };
  const later = el('button', null, '나중에');
  later.addEventListener('click', close);
  buttons.append(pick('claude', 'Claude', true), pick('codex', 'Codex', false), later);
  box.append(error, buttons);
  buttons.querySelector('button').focus();
}

// Drawn again only when what it shows changed (render() runs on every poll; a redraw would close an open list).
function renderLauncher(box) {
  const list = ordered(tree);
  const target = launcherTarget();
  const agents = target ? target.windows.filter((w) => w.claude || w.codex).slice(0, 4) : [];
  const later = !!target && guideLater.has(target.key);
  const sig = JSON.stringify([loaded, list.map((x) => x.key), target && target.key, later, agents.map((w) => [w.index, w.name, w.claude])]);
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  if (!loaded) { box.replaceChildren(el('span', 'spin'), el('span', null, '불러오는 중입니다')); return; }
  const wrap = el('div', 'launcher');
  const say = el('p', 'ln-error');
  const busy = (on) => { for (const b of wrap.querySelectorAll('button, select')) b.disabled = on; };
  const bigButton = (title, desc, primary, run) => {
    const b = el('button', 'ln-big' + (primary ? ' primary' : ''));
    b.append(el('strong', null, title), ...(desc ? [el('span', null, desc)] : []));
    b.addEventListener('click', async () => {
      busy(true);
      say.textContent = '';
      try { say.textContent = (await run()) || ''; } catch (err) { say.textContent = errText(err); }
      busy(false);
    });
    return b;
  };
  const newProject = (cls) => {
    const b = el('button', cls, '프로젝트 만들기');
    b.addEventListener('click', () => addProjectDialog((name) => aiStepDialog(name)));
    return b;
  };

  if (!target) { // 1. 프로그램 안내
    const intro = el('div', 'ln-intro');
    intro.append(el('h2', null, 'work-all은 이런 프로그램입니다'));
    const lines = el('ul', 'ln-lines');
    for (const t of ['회사 서버에 있는 내 작업 공간을 이 창에서 씁니다.', '프로젝트는 일 하나를 담는 폴더입니다.',
      'AI 도우미(Claude, Codex)에게 말로 일을 시킬 수 있습니다.', '내 PC를 꺼도 서버에서 하던 일은 그대로 남습니다.']) lines.appendChild(el('li', null, t));
    intro.appendChild(lines);
    intro.append(el('h3', null, '이런 일을 도와줍니다'), el('p', 'muted', '보고서·문서 초안 쓰기 · 코드 작성과 수정 · 서버 작업 확인'));
    const go = newProject('ln-big primary ln-center');
    wrap.append(intro, go, el('p', 'muted', '먼저 프로젝트를 하나 만들고, 그다음 AI 도우미를 연결합니다.'));
    box.replaceChildren(wrap);
    go.focus();
    return;
  }

  const where = el('div', 'ln-where');
  if (list.length > 1) {
    const sel = el('select');
    for (const x of list) {
      const o = el('option', null, projLabel(x));
      o.value = x.key;
      o.selected = x.key === target.key;
      sel.appendChild(o);
    }
    sel.addEventListener('change', () => { launchKey = sel.value; save('wa.launchKey', launchKey); emptyMain(); });
    where.append(el('span', 'muted', '프로젝트'), sel);
  } else where.append(el('span', 'muted', '프로젝트'), el('strong', null, projLabel(target)));

  if (!agents.length && later) { // 나중에: a quiet line, the step one click away
    const bBack = el('button', 'ln-new', 'AI 연결');
    bBack.addEventListener('click', () => { guideLater.delete(target.key); emptyMain(); });
    wrap.append(where, el('p', 'muted', '왼쪽에서 프로젝트를 펼쳐 창을 고르세요. 프로젝트 줄의 +로 언제든 AI 도우미를 연결할 수 있습니다.'), bBack);
    box.replaceChildren(wrap);
    return;
  }

  const big = el('div', 'ln-buttons');
  if (!agents.length) { // 2. AI 연결
    wrap.append(el('h2', null, 'AI 연결'), where, el('p', 'muted', `${projLabel(target)}에서 함께 일할 AI 도우미를 고르세요. 처음이면 로그인부터 안내합니다.`));
    big.append(bigButton('Claude', 'Anthropic의 AI 도우미', true, () => connectAgent(target, 'claude')),
      bigButton('Codex', 'OpenAI의 AI 도우미', false, () => connectAgent(target, 'codex')));
    const bLater = el('button', 'ln-new', '나중에');
    bLater.addEventListener('click', () => { guideLater.add(target.key); emptyMain(); });
    wrap.append(big, say, bLater);
  } else { // 3. back to the AI already at work, or one more
    wrap.append(el('h2', null, '이어서 할까요?'), where);
    const open = el('div', 'ln-open');
    for (const w of agents) {
      const b = el('button', 'primary', `${w.claude ? 'Claude' : 'Codex'} · ${w.name}`);
      b.addEventListener('click', () => selectWindow(target.session, w.index));
      open.appendChild(b);
    }
    big.append(bigButton('Claude 새로 시작', '', false, () => connectAgent(target, 'claude')),
      bigButton('Codex 새로 시작', '', false, () => connectAgent(target, 'codex')));
    wrap.append(open, big, say, newProject('ln-new'));
  }
  box.replaceChildren(wrap);
}

function onTree(t) {
  if (!loaded) wa.shown(); // the first tree: the windows are there, the splash can go
  tree = t;
  loaded = true;
  if (mode === 'tmux') assistantChanged(); // renderer/assistant.js: AI waiting long, names from the tree
  // A cell's client may have moved inside tmux (prefix s/n); follow it in its cell and the sidebar.
  let moved = false;
  for (const c of allCells()) {
    if (!c.tab || c.tab.kind !== 'window' || !isTmux(c.term)) continue;
    let at = null;
    for (const p of t) for (const w of p.windows) if ((w.clients || []).includes(c.term)) at = { kind: 'window', session: p.session, window: w.index };
    if (at && !same(at, c.tab)) { setCellTab(c, at); moved = true; }
  }
  if (moved) syncCells(false);
  let busier = false;
  for (const p of t) if (p.agentAt > (activity[p.key] || 0)) { activity[p.key] = p.agentAt; busier = true; }
  if (busier) save('wa.agentActivity', activity);
  // Tabs of windows that are gone (closed in tmux, or of another server's profile) go too.
  const alive = mainTabs.filter((x) => t.some((p) => p.session === x.session && p.windows.some((w) => w.index === x.window)));
  if (alive.length !== mainTabs.length) {
    for (const y of mainTabs) if (!alive.includes(y)) tabHome.delete(WaCellTabs.key(tabWin(y))); // a window index may come back
    mainTabs = alive;
    save('wa.mainTabs', mainTabs);
  }
  if (!current && !picking) {
    const first = firstWindow();
    if (first) { selectWindow(first.session, first.window); return; }
    emptyMain();
  }
  render();
}

function onStatus(s, info) {
  if (!s.ok && !loaded) wa.shown(); // the reason it cannot connect shows in the window
  const b = $('banner');
  if (s.ok) { if (b.dataset.kind === 'status') b.hidden = true; return; }
  b.className = '';
  const text = STATUS_TEXT[s.error] || STATUS_TEXT.unreachable;
  b.dataset.kind = 'status';
  b.textContent = text;
  b.hidden = false;
  b.classList.toggle('action', s.error === 'expired');
  b.onclick = s.error === 'expired' ? () => expiredDialog({ who: info.host, target: { kind: 'main' } }) : null;
  if (!loaded) placeholder(`${text}\n${info.host} · 설정 파일: ${info.configFile}`, s.error === 'unreachable');
}

// 도구 > 비밀번호 변경: passwd on the work server's account over ssh (main.js wa:password-change), then the
// copies of the old password kept on this PC for that account, picked in a list (all on by default).
async function changePasswordDialog() {
  let next = null;
  let copies = [];
  const r = await formDialog({
    title: '비밀번호 변경', okText: '바꾸기',
    note: '작업 서버 계정의 비밀번호를 바꿉니다. 규칙은 서버가 정하고, 받지 않으면 서버가 알려 준 이유가 아래에 나옵니다.',
    fields: [{ label: '현재 비밀번호', type: 'password' }, { label: '새 비밀번호', type: 'password' }, { label: '새 비밀번호 확인', type: 'password' }],
    enable: ([c, n, n2]) => !!c && !!n && n === n2,
    submit: async ([c, n]) => {
      const res = await wa.passwordChange({ kind: 'main' }, c, n, 'change');
      if (!res.ok) throw new Error(res.message);
      next = n;
      copies = res.copies || [];
      return true;
    },
  });
  if (r) offerCopies({ kind: 'main' }, copies, next);
}

// After a change: the copies of the old password kept on this PC for the account (main.js passwordCopies),
// those of its own port ticked; another port may be another sshd, so it is listed but left unticked.
function offerCopies(target, copies, next) {
  if (!copies.length) { flash('비밀번호를 바꿨습니다.', 'info'); return; }
  const { box, close } = modalBox('저장된 비밀번호도 바꾸기');
  box.appendChild(el('p', 'muted', '이 PC에 저장된 같은 계정의 비밀번호입니다. 고른 것을 새 비밀번호로 바꿉니다.\n포트가 다른 것은 다른 서버일 수 있어 기본으로 고르지 않았습니다.'));
  const list = el('div', 'ses-form');
  const boxes = copies.map((c) => {
    const l = el('label', 'check wide');
    const i = Object.assign(el('input'), { type: 'checkbox', checked: c.samePort !== false });
    l.append(i, el('span', null, c.label));
    list.appendChild(l);
    return [c.id, i];
  });
  const error = el('p', 'ses-error');
  const buttons = el('div', 'buttons');
  const ok = el('button', 'primary', '바꾸기');
  const no = el('button', null, '그대로 두기');
  buttons.append(ok, no);
  box.append(list, error, buttons);
  ok.focus();
  ok.addEventListener('click', async () => {
    ok.disabled = no.disabled = true;
    try {
      const u = await wa.passwordCopiesUpdate(target, boxes.filter(([, i]) => i.checked).map(([id]) => id), next);
      close();
      flash(`비밀번호를 바꿨습니다. 저장된 비밀번호 ${u.updated}개도 바꿨습니다.`, 'info');
    } catch (err) { error.textContent = errText(err); ok.disabled = no.disabled = false; }
  });
  no.addEventListener('click', () => { close(); flash('비밀번호를 바꿨습니다. 저장된 비밀번호는 그대로 두었습니다.', 'info'); });
}

// An expired password (a new account's initial one, an admin reset): PAM wants a new one before anything runs. The
// change goes over ssh (main.js wa:password-change); current: the password just given, asked when not known.
// -> the new password once the server took it, or null.
// currentPh: what the current password is, when not the one an admin handed out.
async function expiredDialog({ who, target, current, currentPh = '관리자가 알려 준 처음 비밀번호' }) {
  const fields = [...(current ? [] : [{ label: '현재 비밀번호', type: 'password', ph: currentPh }]),
    { label: '새 비밀번호', type: 'password' }, { label: '새 비밀번호 확인', type: 'password' }];
  const split = (v) => (current ? [current, ...v] : v);
  let chosen = null;
  let copies = [];
  const r = await formDialog({
    title: '새 비밀번호 정하기', okText: '바꾸기',
    note: `처음 로그인입니다. 서버 계정의 새 비밀번호를 정하세요.\n${who}\n규칙은 서버가 정하고, 받지 않으면 서버가 알려 준 이유가 아래에 나옵니다.`,
    fields,
    enable: (v) => { const [c, n, n2] = split(v); return !!c && !!n && n === n2; },
    submit: async (v) => {
      const [c, n] = split(v);
      const res = await wa.passwordChange(target, c, n, 'expired');
      if (!res.ok) throw new Error(res.message);
      chosen = n;
      copies = res.copies || [];
      return true;
    },
  });
  if (r) offerCopies(target, copies, chosen); // saved SSH sessions of the same account, if any
  return r ? chosen : null;
}

async function main() {
  wa.onTemp(setTempBadge);
  wa.tempGet().then(setTempBadge, () => {});
  wa.onData((id, d) => { const t = terms.get(id); if (t) t.term.write(id.startsWith('ssh-') ? highlight(id, t.term, d) : d); });
  wa.onSshStats((id, s) => {
    const tab = sshTabs.find((x) => x.tid === id);
    if (!tab || tab.ended) return;
    sshStats.set(id, s);
    if (s.parts && s.parts.length && !tab.loggedIn) { tab.loggedIn = true; if (broadcast.on) renderMainTabs(); } // figures: the login is over
    renderCellStats();
  });
  wa.onSshExecOut(onCmdOut);
  wa.onSetupKeyDone((r) => { if (keyDone) keyDone(r); });
  const info = await wa.init();
  appEdition = info.edition === 'internal' ? 'internal' : 'external';
  setLocalMode(!!info.local);
  if (info.local) wa.local.status().then((st) => { localVscode = !!st.vscode; }).catch(() => {});
  // index.html's fixed key hints: Cmd on a Mac.
  if (IS_MAC) for (const n of [$('notes-close'), ...document.querySelector('footer').childNodes]) {
    if (n.nodeType === Node.TEXT_NODE) n.textContent = n.textContent.replace(/Ctrl\+/g, '⌘');
    else if (n.title) n.title = n.title.replace(/Ctrl\+/g, '⌘');
  }
  if (info.setup) { if (appEdition === 'internal') internalSetupScreen(info); else await setupScreen(info.defaults); wa.shown(); return; }
  if (info.error) {
    wa.shown();
    placeholder(info.error, false);
    const b = el('button', 'redo', '설정 다시 하기');
    b.addEventListener('click', () => wa.resetSetup());
    $('panes').querySelector('.placeholder').appendChild(b);
    return;
  }
  mode = info.ui && info.ui.mode === 'ssh' ? 'ssh' : 'tmux';
  document.body.classList.toggle('mode-ssh', mode === 'ssh');
  if (mode === 'ssh') mainTabs = []; // tmux tabs of the other mode (not saved: switching back keeps them)
  // The header is just the app's name; the profile and account@server show on hover.
  $('profile').title = `${info.profile} · ${info.host}`;
  if (info.build) $('version').textContent = `build ${info.build}`;
  deployShown = !!info.deployShown;
  // An open 배포 현황 tab stays when the row goes (its page is where a token is entered again).
  wa.onDeployShown((v) => {
    deployShown = !!v;
    if (deployShown && deployRestore) {
      deployRestore = false;
      const active = sub.active;
      const shown = subShown();
      openDeploy();
      if (active && sub.open.has(active)) activateSub(active);
      if (!shown) showSubPanel(false);
    }
    render();
  });
  setupUpdateButton();
  if (mode === 'tmux' && !localHidden('memory-guard')) memGuardSetup(); // renderer/memguard.js: the footer line, warnings, the 도구 row's count
  if (mode === 'tmux') assistantSetup(); // renderer/assistant.js: 비서, the 도구 row's count
  awakeSetup(); // renderer/awake.js: 컴퓨터 절전 방지, the footer switch
  // Restarted into a new build: what changed since the one this PC ran before.
  wa.updateNews().then((n) => { if (n) showChanges('새 버전으로 업데이트했습니다', n.items, `${buildLabel(n.from)} 버전 이후 달라진 점입니다.`, '닫은 뒤에도 설정 > 업데이트 > 업데이트 내역에서 다시 볼 수 있습니다.'); }).catch(() => {});
  if (info.ui && info.ui.fontSize) fontSize = info.ui.fontSize;
  if (mode === 'tmux') agentChatSetup(info);
  if (info.ui && info.ui.termTheme) window.WA_TERM_THEME = waTheme(info.ui.termTheme);
  if (info.folders) {
    $('drop').querySelector('small').innerHTML = '';
    $('drop').querySelector('small').append(`이미지 → ~/${info.folders.images} · 그 밖의 파일과 폴더 → ~/${info.folders.inbox}`, el('br'), '터미널 위에 놓으면 서버 경로를 입력줄에 넣습니다');
    folderNames = info.folders;
  }
  $('gear').hidden = false;
  $('gear').addEventListener('click', () => openSettings());
  // wa-admin members: the pending 계정 요청 count on the gear (main.js checks every 5 minutes).
  const gearCount = (n) => {
    $('gear').querySelector('.gear-count')?.remove();
    if (n > 0) $('gear').appendChild(el('span', 'gear-count', String(n)));
    $('gear').title = n > 0 ? `설정 · 계정 요청 ${n}건` : '설정';
  };
  wa.onAccountRequests(gearCount);
  if (!localHidden('account-requests')) wa.accountRequestsCount().then(gearCount).catch(() => {});
  wa.onAccountRequestsOpen(() => openSettings('accounts'));
  $('right').hidden = false;
  setRightShut(load('wa.rightShut', false));
  $('tools-edit').addEventListener('click', () => toolsDialog());
  $('tools').addEventListener('contextmenu', (e) => {
    if (e.target !== $('tools')) return; // a row has its own menu
    e.preventDefault();
    showMenu(e, [{ label: '도구 표시 설정…', run: () => toolsDialog() }]);
  });
  $('right-toggle').addEventListener('click', () => {
    setRightShut(!$('right').classList.contains('shut'));
    save('wa.rightShut', $('right').classList.contains('shut'));
    if (!$('right').classList.contains('shut')) renderNetInfo(false); // skipped while it was shut
    focusTerminal();
  });
  if (mode === 'tmux') setupUsage();
  // This PC's network in the right panel's footer: at start, every minute, and when the PC goes on or offline.
  renderNetInfo(false);
  setInterval(() => { if (!$('right').classList.contains('shut')) renderNetInfo(false); }, 60000);
  for (const ev of ['online', 'offline']) window.addEventListener(ev, () => setTimeout(() => renderNetInfo(true), 1500));
  $('sort').hidden = false;
  $('sort').value = load('wa.projectSort', 'custom');
  $('sort').addEventListener('change', () => { save('wa.projectSort', $('sort').value); render(); });
  $('project-add').hidden = mode !== 'tmux';
  $('project-add').addEventListener('click', (e) => { e.stopPropagation(); addProjectDialog(); });
  setupNotes();
  ready = true;
  loadProjectLabels(true);
  window.addEventListener('focus', loadProjectLabels); // another PC may have renamed one
  tools = info.tools;
  wa.webLinks().then((l) => { webLinks = Array.isArray(l) ? l : []; if (webLinks.length) render(); }).catch(() => {});
  setupSessions();
  setupSplit();
  setupAttention();
  wa.onExit((id, x) => {
    if (x.ssh) { sshEnded(id, x); return; }
    if (!terms.has(id)) return; // a closed cell's client that ended on its own just before
    const msg = x.reconnect ? '연결이 끊겼습니다. 3초 뒤 다시 연결합니다.'
      : isTmux(id) ? '터미널이 닫혔습니다. 사이드바에서 창을 누르면 다시 엽니다.'
        : '종료되었습니다. 사이드바에서 다시 누르면 새로 엽니다.';
    getTerm(id).term.write(`\r\n\x1b[90m[${msg}]\x1b[0m\r\n`);
  });
  wa.onCompact((text) => flash(text, 'info'));
  if (mode === 'ssh') { // no tmux tree, status or notifications in this mode
    sessionsLoaded.finally(() => wa.shown());
    loaded = true;
    placeholder(`왼쪽 SSH 세션에서 접속할 서버를 고르세요.\n+로 세션을 추가${IS_WINDOWS ? '하거나 MobaXterm 세션을 가져올 수 있습니다' : '하세요'}.`, false);
    render();
    return;
  }
  placeholder(`서버에 연결하는 중입니다 (${info.host})`, true);
  render();
  if (!localHidden('audit-log')) probeAudit();

  wa.onTree(onTree);
  wa.onStatus((s) => { onStatus(s, info); if (s.ok) loadFileAreas(); });
  loadFileAreas();
  if (info.status) onStatus(info.status, info);
  if (info.tree) onTree(info.tree);
  wa.onGoto((session, window) => {
    const p = projectOf(session);
    if (!p) return;
    const w = window != null && p.windows.some((x) => x.index === window) ? window : (p.windows.find((x) => x.claude) || p.windows[0] || {}).index;
    if (w != null) selectWindow(session, w);
  });
}

// 도구 > 접속·명령 기록 shows only to wa-admin members; asked again until the server answers (it may still be
// connecting).
function probeAudit(tries = 0) {
  wa.auditAccess().then((r) => {
    auditGroup = r.group;
    if (auditGroup !== 'no') render();
  }).catch(() => { if (tries < 40) setTimeout(() => probeAudit(tries + 1), 15000); });
}

// --- server connection form: first-run setup and settings ------------------------------------------

const SETUP_ERRORS = {
  nokey: '서버가 로그인을 거부했습니다. 먼저 계정 이름({user})이 서버 계정과 같은지 확인하세요. 계정이 맞다면 SSH 키가 등록되지 않은 것이니 비밀번호를 입력하고 다시 [연결 테스트]를 누르세요(키를 자동으로 등록합니다).',
  password: '비밀번호가 맞지 않습니다. 계정({user})과 비밀번호를 확인하세요.',
  noauth: '서버가 이 계정의 비밀번호 로그인을 허용하지 않습니다. 관리자에게 키 등록을 요청하세요.',
  keyrefused: 'SSH 키를 등록했지만 서버가 여전히 키를 거부합니다. 키 파일(암호가 걸린 키인지)과 서버의 ~/.ssh 권한을 확인하세요.',
  remote: '서버에 로그인했지만 키를 등록하지 못했습니다. 서버의 ~/.ssh/authorized_keys 권한을 확인하세요.',
  hostkey: `서버의 호스트 키가 바뀌었거나 확인할 수 없습니다. ${SSH_DIR}known_hosts에서 그 서버 줄을 지우세요.`,
  unreachable: '서버에 접속할 수 없습니다. 주소, 포트, 네트워크(VPN)를 확인하세요.',
  nossh: 'OpenSSH 클라이언트가 없습니다. 설정 > 앱 > 선택적 기능에서 OpenSSH 클라이언트를 추가하세요.',
  expired: '서버 계정의 비밀번호를 먼저 바꿔야 합니다. 새 비밀번호를 정하는 창에서 바꾼 뒤 다시 [연결 테스트]를 누르세요.',
};
let keyDone = null; // the open form's handler for the end of a key registration

function field(label, name, value, placeholderText, type = 'text') {
  const wrap = el('label', 'field');
  wrap.appendChild(el('span', null, label));
  const input = el('input');
  input.name = name;
  input.type = type;
  input.value = value == null ? '' : String(value);
  if (placeholderText) input.placeholder = placeholderText;
  input.spellcheck = false;
  wrap.appendChild(input);
  return wrap;
}

// 설정 > 로컬 Linux (local mode only): the work-all Linux on this PC, with 로컬 에이전트 멈추기 (its tmux ends, every
// agent with it), 처음 설정으로 돌아가기 (main.js wa:reset-setup: the first-run screen, where a work server can be set
// up; the Linux and its projects stay, and 내 PC에서 쓰기 there picks them up again) and 로컬 Linux 지우기
// (wsl --unregister; the window goes back to the first-run screen), each asked first.
function localLinuxCard(p) {
  const w = p.wsl || {};
  const result = el('div', 'result');
  const detail = el('div');
  const say = (text, kind) => { result.textContent = text; result.className = 'result ' + (kind || ''); detail.replaceChildren(); };
  const bStop = el('button', null, '로컬 에이전트 멈추기');
  const bReset = el('button', null, '처음 설정으로 돌아가기');
  const bRemove = el('button', 'danger', '로컬 Linux 지우기');
  const row = el('div', 'buttons');
  row.append(bStop, bReset, bRemove);
  bReset.addEventListener('click', async () => {
    if (!(await askYes('처음 설정으로 돌아갈까요?\n로컬 Linux와 프로젝트는 그대로 둡니다. 작업 서버를 연결하거나 내 PC에서 쓰기로 다시 이어 쓸 수 있습니다.', '돌아가기', '취소'))) return;
    wa.resetSetup(); // main reloads the window into the first-run screen
  });
  bStop.addEventListener('click', async () => {
    if (!(await askYes('로컬 에이전트를 모두 멈출까요?\n열려 있는 Claude·Codex 창과 셸이 모두 닫힙니다. 파일은 그대로 남습니다.', '멈추기', '취소'))) return;
    bStop.disabled = true;
    say('멈추는 중입니다…', 'busy');
    try { const r = await wa.local.stop(); say(r.ok ? '멈췄습니다.' : '멈추지 못했습니다.', r.ok ? 'ok' : 'error'); } catch (err) { say('멈추지 못했습니다: ' + errText(err), 'error'); } finally { bStop.disabled = false; }
  });
  bRemove.addEventListener('click', async () => {
    if (!(await askYes('로컬 Linux를 지울까요?\n그 안의 프로젝트와 파일이 모두 지워지고 되돌릴 수 없습니다.', '지우기', '취소', { safe: true }))) return;
    bStop.disabled = bRemove.disabled = true;
    say('지우는 중입니다…', 'busy');
    try {
      const r = await wa.local.remove(); // done: main reloads the window into the first-run screen
      if (!r.ok) {
        say((r.error && r.error.message) || '지우지 못했습니다.', 'error');
        if (r.error && r.error.detail) { const d = more(r.error.detail); keepText(d.querySelector('p')); detail.append(d); }
      }
    } catch (err) { say('지우지 못했습니다: ' + errText(err), 'error'); } finally { bStop.disabled = bRemove.disabled = false; }
  });
  const c = card('로컬 Linux',
    el('p', null, `이 PC의 WSL 안에 있는 work-all 전용 Linux를 씁니다 (계정 ${w.user || ''}).\nPC를 끄거나 절전하면 에이전트도 멈춥니다.`),
    row, result, detail,
    more('멈추기는 열려 있는 Claude·Codex 창과 셸을 모두 닫고, 그만큼 PC 메모리를 돌려줍니다. 프로젝트와 파일은 그대로 남습니다.\n'
      + '지우기는 이 Linux와 그 안의 파일을 모두 지웁니다. Windows 폴더 추가로 쓰던 PC의 폴더는 그대로 남습니다.'));
  c.classList.add('local-card');
  return c;
}

// 언어 (lib/lang.js): saved on change, used from the next start. The language names stay in their own
// language, so a person who landed in the wrong one still finds theirs.
async function languageCard() {
  const cur = await wa.language().catch(() => ({ pref: 'auto', lang: WA_LANG }));
  const form = el('form', 'grid');
  const f = el('label', 'field');
  const sel = el('select');
  for (const [v, t] of [['auto', '자동 (시스템 언어를 따름)'], ['ko', '한국어'], ['en', 'English']]) {
    const o = el('option', null, t);
    o.value = v;
    if (v !== 'auto') o.setAttribute('translate', 'no');
    sel.appendChild(o);
  }
  sel.value = cur.pref || 'auto';
  f.append(el('span', null, '화면 언어'), sel);
  form.append(f);
  const note = el('p', 'muted', '');
  const row = el('div', 'buttons');
  const restart = el('button', 'primary', '지금 다시 시작');
  restart.hidden = true;
  restart.addEventListener('click', (e) => { e.preventDefault(); wa.relaunch(); });
  row.append(restart);
  sel.addEventListener('change', async () => {
    try {
      const r = await wa.setLanguage(sel.value);
      note.textContent = r.changed ? '다시 시작하면 바뀝니다.' : '저장했습니다.';
      restart.hidden = !r.changed;
    } catch (err) { note.textContent = '저장하지 못했습니다: ' + errText(err); }
  });
  return card('언어 · Language', form, note, row);
}

function check(label, name, checked) {
  const wrap = el('label', 'check');
  const input = el('input');
  input.type = 'checkbox';
  input.name = name;
  input.checked = !!checked;
  wrap.append(input, el('span', null, label));
  return wrap;
}

// A longer explanation folded under 자세히, so a card reads in a line or two.
function more(text) {
  const d = el('details', 'more');
  d.append(el('summary', null, '자세히'), el('p', 'muted', text));
  return d;
}

function card(title, ...children) {
  const c = el('section', 'card');
  c.appendChild(el('h2', null, title));
  c.append(...children);
  return c;
}

// Host, port, user and key file with [연결 테스트] and [SSH 키 등록]. Returns
// { el, values(), tested(), say(text, kind), busy(on) } for the page around it.
// 사용 방식: the two kinds of users, for the first-run setup and the settings. Its 'mode' value goes with
// the form values that are saved. local: the first-run setup offers 내 PC에서 쓰기 too (main.js wa:local-status available).
function modeChoice(current, { local = false } = {}) {
  const f = el('form', 'mode-choice');
  f.addEventListener('submit', (e) => e.preventDefault());
  for (const [value, title, desc] of [
    ['tmux', '작업 서버에서 프로젝트별로 일하기 (권장)', '프로젝트마다 Claude·Codex 창을 열어 일합니다.\n앱을 닫아도 서버에서 하던 일은 계속됩니다.'],
    ...(local ? [['local', '내 PC에서 쓰기 (서버 없음)', '이 PC의 WSL 안에 work-all 전용 Linux를 만들어 씁니다.\nPC를 끄거나 절전하면 하던 일도 멈춥니다.']] : []),
    ['ssh', 'SSH 접속만 쓰기', '여러 서버의 접속 정보를 저장해 두고 탭으로 접속합니다(MobaXterm처럼).'],
  ]) {
    const l = el('label', 'mode-opt');
    const r = el('input');
    r.type = 'radio';
    r.name = 'mode';
    r.value = value;
    r.checked = (current === 'ssh' || (current === 'local' && local) ? current : 'tmux') === value;
    const text = el('div');
    text.append(el('strong', null, title), el('span', 'muted', desc));
    l.append(r, text);
    f.appendChild(l);
  }
  f.value = () => new FormData(f).get('mode') || 'tmux';
  return f;
}

// needTmux(): whether the chosen way of working needs tmux on the server (the test says so when missing).
function connectionSection(v, keyFile, { needTmux = () => true } = {}) {
  const form = el('form', 'grid');
  form.addEventListener('submit', (e) => e.preventDefault());
  form.append(
    field('서버 주소', 'host', v.host, '서버 이름 또는 IP'),
    field('포트', 'port', v.port || 22, '', 'number'),
    field('계정', 'user', v.user, '서버 계정'),
    field('키 파일', 'identityFile', v.identityFile, `비우면 ${keyFile}`),
    field('비밀번호', 'password', '', v.hasPassword ? '저장되어 있습니다. 바꿀 때만 입력하세요' : '키가 없으면 입력하세요. 키를 자동으로 등록합니다', 'password'),
  );
  form.querySelector('input[name=password]').autocomplete = 'new-password';
  const bTest = el('button', null, '연결 테스트');
  const bKey = el('button', null, 'SSH 키 등록');
  const buttons = el('div', 'buttons');
  buttons.append(bTest, bKey);
  const result = el('div', 'result');
  const checkBox = el('div', 'server-check'); // the tmux mode's server checklist (lib/setup.js serverReport)
  checkBox.hidden = true;
  const termWrap = el('div', 'setup-term');
  termWrap.hidden = true;
  const extra = [];
  let tested = null; // last successful test: which of tmux/work/btop the server has
  const values = () => Object.fromEntries(new FormData(form).entries());
  form.addEventListener('input', () => { tested = null; }); // a result for another host must not be saved
  const say = (text, kind) => { result.textContent = text; result.className = 'result ' + (kind || ''); };
  const busy = (on) => { for (const b of [bTest, bKey, ...extra]) b.disabled = on; };

  async function test() {
    const f = values();
    if (!f.host || !f.user) { say('서버 주소와 계정을 입력하세요.', 'error'); return; }
    busy(true);
    say('연결을 확인하는 중입니다…', 'busy');
    checkBox.hidden = true;
    try {
      let r = await wa.setupTest(f);
      if (!r.ok && r.error === 'expired') {
        // First login: a new password, then the same test (and key registration) with it.
        say('처음 로그인입니다. 새 비밀번호를 정하세요.', 'busy');
        const next = await expiredDialog({ who: `${f.user}@${f.host}`, target: { kind: 'form', form: f }, current: f.password || undefined });
        if (next) {
          form.querySelector('input[name=password]').value = next;
          say('새 비밀번호로 다시 연결하는 중입니다…', 'busy');
          r = await wa.setupTest({ ...f, password: next });
        }
      }
      if (!r.ok) { tested = null; say((SETUP_ERRORS[r.error] || r.detail || '연결하지 못했습니다.').replace('{user}', f.user), 'error'); return; }
      tested = r;
      if (!needTmux()) { say('연결됐습니다.' + (r.registered ? ' SSH 키를 등록했습니다.' : ''), 'ok'); return; }
      say('연결됐습니다.' + (r.registered ? ' SSH 키를 등록했습니다.' : '') + (r.tmux ? '' : ' 서버에 tmux가 없어 작업 서버 방식으로 쓸 수 없습니다.'), r.tmux ? 'ok' : 'error');
      if (r.report) { checkBox.replaceChildren(...serverChecklist(r.report)); checkBox.hidden = false; }
    } finally { busy(false); }
  }

  bTest.addEventListener('click', test);
  bKey.addEventListener('click', async () => {
    const f = values();
    if (!f.host || !f.user) { say('서버 주소와 계정을 입력하세요.', 'error'); return; }
    termWrap.hidden = false;
    const t = getTerm('setup', termWrap);
    if (t.el.parentNode !== termWrap) termWrap.appendChild(t.el);
    t.el.classList.add('shown');
    t.term.reset();
    t.fit.fit();
    wa.resize(t.term.cols, t.term.rows, 'setup');
    t.term.focus();
    busy(true);
    say('아래 터미널에 서버 비밀번호를 입력하세요. work-all은 비밀번호를 저장하지 않습니다.', 'busy');
    keyDone = async (r) => {
      busy(false);
      if (!r.ok) { say(`키 등록이 끝나지 않았습니다(종료 코드 ${r.code}). 비밀번호를 확인하고 다시 누르세요.`, 'error'); return; }
      say('키를 등록했습니다. 연결을 다시 확인합니다.', 'ok');
      await test();
    };
    try {
      const r = await wa.setupKey(f, t.term.cols, t.term.rows);
      t.term.write(`\x1b[90m[키 파일: ${r.keyFile}]\x1b[0m\r\n`);
    } catch (err) {
      busy(false);
      say('키를 등록하지 못했습니다: ' + errText(err), 'error');
    }
  });

  const box = el('div');
  box.append(form, buttons, result, checkBox, termWrap);
  return { el: box, values, tested: () => tested, say, busy, buttons, addButton: (b) => { extra.push(b); buttons.appendChild(b); } };
}

// The connection test's server checklist: one row per item (필수, 권장, 선택, 관리), the server's OS and layout,
// and for anything missing (or an old layout) the commands the server administrator runs, with a copy button.
function serverChecklist(rep) {
  const list = el('ul', 'sc-items');
  for (const i of rep.items) {
    const li = el('li', i.ok ? 'ok' : i.group === '선택' ? 'opt' : 'missing');
    li.append(el('span', 'sc-mark', i.ok ? '✓' : '✗'), el('span', 'sc-group', i.group), el('span', null, i.ok ? `${i.label}: ${i.text}` : i.text));
    list.appendChild(li);
  }
  const out = [list];
  const about = [rep.os && `OS ${rep.os}`, rep.version && `서버 구성 ${rep.version}`].filter(Boolean).join(' · ');
  if (about) out.push(el('p', 'muted', about));
  if (rep.old) out.push(el('p', 'sc-warn', rep.old));
  if (rep.fix) {
    const cmd = rep.fix.join('\n');
    const bCopy = el('button', null, '명령 복사');
    bCopy.type = 'button';
    bCopy.addEventListener('click', () => { wa.writeClipboard(cmd + '\n'); bCopy.textContent = '복사했습니다'; setTimeout(() => { bCopy.textContent = '명령 복사'; }, 2000); });
    const row = el('div', 'buttons');
    row.append(bCopy);
    out.push(el('p', null, rep.missing ? '빠진 것을 채우려면 서버 관리자가 root 권한으로 아래 세 줄을 실행합니다.' : '서버 관리자가 root 권한으로 아래 세 줄을 실행합니다.'),
      el('pre', 'sc-cmd', cmd), row,
      el('p', 'muted', '다시 실행하면 이미 끝난 단계는 건너뜁니다. 서버에서 bash work-all-server/bootstrap.sh --check를 실행하면 서버 쪽 점검 결과를 봅니다.'));
  }
  return out;
}

// 내 PC에서 쓰기 (main.js wa:local-*, lib/localsetup.js): the step in plain words, one wa.local.next() at a time (it runs
// until a step needs the person, fails or all are done); while it runs the status is read every 2 s for the step it
// is on. Done: main saves the local profile and reloads the window.
const LOCAL_STEP_TEXT = {
  check: 'PC를 확인하는 중입니다', wsl: 'Windows의 WSL을 준비하는 중입니다', reboot: 'PC를 다시 시작했는지 확인하는 중입니다',
  distro: 'work-all 전용 Linux를 설치하는 중입니다. 몇 분 걸립니다', user: 'Linux 계정을 만드는 중입니다',
  bootstrap: '작업 환경을 설치하는 중입니다. 몇 분 걸립니다', memory: '메모리 설정을 확인하는 중입니다', done: '준비를 마쳤습니다. 연결하는 중입니다',
};
const LOCAL_STEP_ORDER = ['check', 'wsl', 'distro', 'user', 'bootstrap', 'memory', 'done']; // reboot counts as wsl's
const LOCAL_FIX_MORE = {
  virtualization: 'PC를 다시 시작하면서 F2나 Del 키로 BIOS/UEFI 설정에 들어가 Intel VT-x 또는 AMD-V(SVM)를 켜고 저장합니다.\n키와 메뉴 이름은 PC 제조사마다 다릅니다. 회사 PC라면 담당자에게 부탁하세요.',
};
const LOCAL_MIN_PASSWORD = 8; // lib/localsetup.js MIN_PASSWORD

function localSetupSection(first) {
  const box = el('div', 'local-setup');
  const stepLine = el('p', 'local-step');
  const body = el('div');
  box.append(el('p', 'muted', 'WSL 안에 work-all 전용 Linux를 만들고 작업 환경을 설치합니다.\nPC의 다른 WSL Linux는 건드리지 않습니다.'), stepLine, body,
    more('PC의 WSL 전체에 적용되는 메모리 반환 설정을 그 값이 없을 때만 더합니다.'));
  let cur = first;
  let running = false;
  let removing = false; // 처음부터 다시 is removing the Linux
  let finished = false; // a run ended done: main saves the profile and reloads (a 'done' left from before still asks)
  const button = (text, run, cls = 'primary') => {
    const b = el('button', cls, text);
    b.type = 'button';
    b.addEventListener('click', run);
    const r = el('div', 'buttons');
    r.append(b);
    return r;
  };
  const drawStep = () => {
    const i = LOCAL_STEP_ORDER.indexOf(cur.step === 'reboot' ? 'wsl' : cur.step);
    // done but not connecting (처음 설정으로 돌아가기 left it so): ready, 이어서 진행 connects
    const text = cur.step === 'done' && !running && !finished ? '준비를 마쳤습니다' : LOCAL_STEP_TEXT[cur.step];
    stepLine.textContent = i < 0 ? '' : `단계 ${i + 1}/${LOCAL_STEP_ORDER.length} · ${text}`;
  };
  function passwordForm() {
    const form = el('form', 'grid');
    const f1 = field('비밀번호', 'pw1', '', `${LOCAL_MIN_PASSWORD}자 이상`, 'password');
    const f2 = field('비밀번호 확인', 'pw2', '', '한 번 더 입력하세요', 'password');
    const [p1, p2] = [f1, f2].map((f) => { const i = f.querySelector('input'); i.autocomplete = 'new-password'; return i; });
    const hint = el('p', 'result');
    const row = button('계정 만들기', () => submit());
    const ok = row.querySelector('button');
    const check = () => {
      const msg = p1.value && p1.value.length < LOCAL_MIN_PASSWORD ? `비밀번호는 ${LOCAL_MIN_PASSWORD}자 이상이어야 합니다.`
        : p2.value && p1.value !== p2.value ? '두 비밀번호가 다릅니다.' : '';
      hint.textContent = msg;
      hint.className = 'result' + (msg ? ' error' : '');
      ok.disabled = !!msg || !p1.value || p1.value !== p2.value;
    };
    const submit = () => { check(); if (!ok.disabled) go(p1.value); };
    form.addEventListener('input', check);
    form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
    form.append(f1, f2);
    check();
    setTimeout(() => p1.focus(), 0);
    return [el('p', null, `Linux 계정 ${cur.user || ''}의 비밀번호를 정하세요.\nLinux 안에서 관리자 권한이 필요할 때 씁니다. work-all은 저장하지 않습니다.`), form, hint, row];
  }
  function draw() {
    drawStep();
    const parts = [];
    if (running) parts.push(el('p', 'local-busy', ''), el('p', 'muted', '창을 닫지 말고 기다려 주세요.'));
    else if (finished) parts.push(el('p', 'result ok', '준비를 마쳤습니다. 연결하는 중입니다…'));
    else {
      if (cur.error) {
        parts.push(el('p', 'result error', cur.error.message || '설치 중 문제가 생겼습니다.'));
        if (LOCAL_FIX_MORE[cur.error.code]) parts.push(more(LOCAL_FIX_MORE[cur.error.code]));
        if (cur.error.detail) { const d = more(cur.error.detail); keepText(d.querySelector('p')); parts.push(d); }
      }
      if (cur.needs === 'password') parts.push(...passwordForm());
      else if (cur.needs === 'admin') parts.push(el('p', null, 'Windows에 WSL 기능을 설치합니다.\n관리자 권한을 묻는 창이 뜨면 [예]를 누르세요.'), button('설치 시작', () => go()));
      else if (cur.needs === 'reboot') parts.push(el('p', null, 'WSL 설치를 마치려면 PC를 다시 시작해야 합니다.\n재부팅한 뒤 work-all을 다시 열면 이어서 진행합니다.'), button('다시 확인', () => go(), null));
      else parts.push(button(cur.error ? '다시 시도' : cur.step === 'check' ? '시작' : '이어서 진행', () => go()));
      if (cur.error && cur.step !== 'check') parts.push(button('처음부터 다시', () => restart(), 'link')); // nothing to undo before the first step
    }
    body.replaceChildren(...parts);
    if (running) { const b = body.querySelector('.local-busy'); b.append(el('span', 'spin'), el('span', null, removing ? '지우는 중입니다…' : LOCAL_STEP_TEXT[cur.step] || '')); }
  }
  // 처음부터 다시: the work-all Linux (if any) and the setup state go (main.js wa:local-remove), then the steps start over.
  async function restart() {
    if (running) return;
    if (!(await askYes('처음부터 다시 설치할까요?\nwork-all 전용 Linux를 지우고 첫 단계부터 다시 진행합니다. PC의 다른 WSL Linux는 그대로 둡니다.', '처음부터 다시', '취소', { safe: true }))) return;
    running = removing = true;
    draw();
    try {
      const r = await wa.local.remove(); // done: main reloads the window into the first-run screen
      cur = r.ok ? await wa.local.status() : { ...cur, error: r.error };
    } catch (err) {
      cur = { ...cur, error: { code: 'failed', message: '지우지 못했습니다: ' + errText(err) } };
    } finally {
      running = removing = false;
    }
    draw();
  }
  async function go(password) {
    if (running) return;
    running = true;
    draw();
    const poll = setInterval(() => {
      wa.local.status().then((st) => { if (running && st.step !== cur.step) { cur = { ...cur, step: st.step }; draw(); } }).catch(() => {});
    }, 2000);
    try {
      cur = await wa.local.next(password === undefined ? {} : { password });
    } catch (err) {
      cur = { ...cur, error: { code: 'failed', message: '설치하지 못했습니다: ' + errText(err) } };
    } finally {
      running = false;
      clearInterval(poll);
    }
    finished = cur.step === 'done' && !cur.error;
    draw();
  }
  draw();
  return { el: box };
}

async function setupScreen(defaults) {
  $('projects').replaceChildren(row('empty', [el('span', 'name', '설정을 마치면 프로젝트가 나옵니다')]));
  const local = await wa.local.status().catch(() => null);
  const canLocal = !!(local && local.available);
  // A local setup begun before (a restart in between) opens on that choice, where it left off.
  const begun = canLocal && (local.step !== 'check' || !!local.needs);
  const page = el('div', 'page');
  page.appendChild(el('h1', null, 'work-all 처음 설정'));
  page.appendChild(el('p', 'muted', '사용 방식을 고르세요. 작업 서버에서 프로젝트별로 일하려면 작업 서버 접속 정보를 입력하고, 다른 PC에서 쓰던 work-all 설정 파일(config.json)을 가져올 수도 있습니다.'));
  // Windows user names here look like first.last; the server accounts like first_last.
  const modeForm = modeChoice(begun ? 'local' : 'tmux', { local: canLocal });
  page.appendChild(card('사용 방식', modeForm));
  const localCard = canLocal ? card('내 PC에서 쓰기', localSetupSection(local).el) : null;
  if (localCard) page.appendChild(localCard);
  const conn = connectionSection({ user: String(defaults.user || '').replace(/\./g, '_'), port: defaults.port }, defaults.keyFile,
    { needTmux: () => modeForm.value() === 'tmux' });
  const connCard = card('서버 접속', conn.el);
  page.appendChild(connCard);
  // The SSH-session user gives no server here: updates come from GitHub.
  const sshNote = card('업데이트', el('p', 'muted', 'work-all 새 버전은 GitHub에서 받습니다.\nSSH 세션은 시작한 뒤 왼쪽 + 버튼으로 추가합니다.'));
  page.appendChild(sshNote);
  const bSave = el('button', 'primary', '저장 후 연결');
  const bImport = el('button', 'link', '기존 설정 파일 가져오기');
  conn.addButton(bSave);
  conn.addButton(bImport);
  const sshButtons = el('div', 'buttons');
  const bStart = el('button', 'primary', '시작');
  const sshResult = el('div', 'result');
  sshButtons.append(bStart);
  sshNote.append(sshButtons, sshResult);
  const showMode = () => {
    const m = modeForm.value();
    connCard.hidden = m !== 'tmux';
    sshNote.hidden = m !== 'ssh';
    if (localCard) localCard.hidden = m !== 'local';
  };
  modeForm.addEventListener('change', showMode);
  showMode();
  $('panes').replaceChildren(page);

  bStart.addEventListener('click', async () => {
    bStart.disabled = true;
    try {
      await wa.setupSave({ mode: 'ssh' }); // the window reloads into the normal view
    } catch (err) {
      bStart.disabled = false;
      sshResult.textContent = '저장하지 못했습니다: ' + errText(err);
      sshResult.className = 'result error';
    }
  });
  bSave.addEventListener('click', async () => {
    const v = conn.values();
    if (!v.host || !v.user) { conn.say('서버 주소와 계정을 입력하세요.', 'error'); return; }
    const t = conn.tested();
    if (t) { if (!t.work) v.work = ''; if (!t.btop) v.btop = ''; }
    v.mode = modeForm.value();
    conn.busy(true);
    try {
      await wa.setupSave(v); // the window reloads into the normal view
    } catch (err) {
      conn.busy(false);
      conn.say('저장하지 못했습니다: ' + errText(err), 'error');
    }
  });
  bImport.addEventListener('click', async () => {
    conn.busy(true);
    try {
      await wa.setupImport(modeForm.value());
    } catch (err) {
      conn.say('가져오지 못했습니다: ' + errText(err), 'error');
    } finally { conn.busy(false); }
  });
  if (!connCard.hidden) page.querySelector('input[name=host]').focus();
}

// --- first run of an internal build (lib/edition.js): no server address, no ways of working to pick --------
// Two ways in: SSO (on when the edition has an sso block; ssoLogin) and 관리자에게 계정 요청 (main.js wa:account-request: an ID and a password the
// person picks; a wa-admin member approves it in 설정 > 계정 관리). A small link covers a person who already
// has an account (a new PC). The server's tmux never comes up in these words.
let requestPoll = null; // the 30 s status check of the waiting screen

function internalSetupScreen(info) {
  clearInterval(requestPoll);
  $('projects').replaceChildren(row('empty', [el('span', 'name', '시작하면 프로젝트가 나옵니다')]));
  const d = info.defaults;
  if (d.request) { requestWaitScreen(info, d.request); return; }
  const page = el('div', 'page onboard');
  page.append(el('h1', null, 'work-all 시작하기'),
    el('p', 'muted', '회사 작업 서버에서 Claude, Codex와 함께 일하는 앱입니다. 처음 한 번만 계정을 준비하면 됩니다.'));
  const choice = (title, desc, primary) => {
    const b = el('button', 'ob-choice' + (primary ? ' primary' : ''));
    b.type = 'button';
    b.append(el('strong', null, title), el('span', null, desc));
    return b;
  };
  const bSso = choice('SSO로 로그인', info.ssoReady ? '회사 SSO 계정으로 바로 시작합니다.' : '준비 중입니다. 지금은 관리자에게 계정을 요청하세요.', info.ssoReady);
  bSso.disabled = !info.ssoReady;
  const bReq = choice('관리자에게 계정 요청', '쓸 ID와 비밀번호를 정해 요청합니다. 관리자가 승인하면 그 비밀번호로 바로 시작합니다.', !info.ssoReady);
  const choices = el('div', 'ob-choices');
  choices.append(bSso, bReq);
  const result = el('div', 'result');
  const bHave = el('button', 'link', '이미 작업 서버 계정이 있습니다');
  page.append(choices, result, bHave);
  $('panes').replaceChildren(page);
  bSso.addEventListener('click', () => ssoLogin(info, result, bSso));
  bReq.addEventListener('click', () => requestFormScreen(info));
  bHave.addEventListener('click', () => existingAccountScreen(info));
  (info.ssoReady ? bSso : bReq).focus();
}

// SSO로 로그인 (main.js wa:sso-login, lib/sso.js): a work-all window opens the company sign-in; once back, the
// work server makes (or links) the account and the app connects. A bar shows the step, its share of the way and
// the seconds spent in it, so a slow step is not taken for a stuck one; a failure says what to do.
let ssoStepSeen = false;
let ssoProgress = null; // (step) => void of the login under way
const SSO_STEPS = {
  start: [3, '시작하는 중'],
  key: [8, '이 PC의 접속 키 준비 중'],
  browser: [15, '로그인 창에서 회사 SSO로 로그인하세요'],
  account: [55, '작업 서버 계정 준비 중 (최대 1분)'],
  connect: [85, '작업 서버에 연결하는 중'],
};
function ssoProgressView(result) {
  const bar = el('div', 'sso-bar');
  const fill = el('div', 'sso-fill');
  bar.append(fill);
  const text = el('div', 'sso-text');
  result.className = 'result busy';
  result.replaceChildren(bar, text);
  let step = 'start';
  let since = Date.now();
  const paint = () => {
    const [pct, label] = SSO_STEPS[step];
    const n = Object.keys(SSO_STEPS).indexOf(step);
    const secs = Math.floor((Date.now() - since) / 1000);
    fill.style.width = pct + '%';
    text.textContent = `${pct}% · ${n + 1}/${Object.keys(SSO_STEPS).length} ${label}${secs >= 3 ? ` (${secs}초)` : ''}`;
  };
  const timer = setInterval(paint, 1000);
  paint();
  return {
    set(s) { if (SSO_STEPS[s] && s !== step) { step = s; since = Date.now(); paint(); } },
    stop() { clearInterval(timer); },
  };
}
async function ssoLogin(info, result, button) {
  if (!ssoStepSeen) { ssoStepSeen = true; wa.onSsoStep((step) => { if (ssoProgress) ssoProgress(step); }); }
  const view = ssoProgressView(result);
  ssoProgress = (step) => view.set(step);
  if (button) button.disabled = true;
  try {
    await wa.ssoLogin(); // the window reloads into the connected app
  } catch (err) {
    view.stop();
    result.className = 'result error';
    result.textContent = errText(err);
  } finally {
    ssoProgress = null;
    view.stop();
    if (button) button.disabled = false;
  }
}

function onboardPage(title, note) {
  const page = el('div', 'page onboard');
  page.append(el('h1', null, title), el('p', 'muted', note));
  $('panes').replaceChildren(page);
  return page;
}

function obField(label, type = 'text', value = '', ph = '') {
  const l = el('label', 'field');
  const i = el('input');
  i.type = type;
  i.value = value;
  i.placeholder = ph;
  i.spellcheck = false;
  if (type === 'password') i.autocomplete = 'new-password';
  l.append(el('span', null, label), i);
  return { el: l, input: i };
}

function requestFormScreen(info) {
  const page = onboardPage('관리자에게 계정 요청', '작업 서버에서 쓸 계정을 요청합니다. 관리자가 승인하면 여기서 정한 ID와 비밀번호로 바로 로그인합니다.\n'
    + '비밀번호는 이 PC 밖으로 보내지 않고, 서버에는 확인용 값(해시)만 갑니다.');
  const name = obField('이름', 'text', '', '예: 홍길동');
  // Windows user names here look like first.last; the server accounts like first_last (accountName, common.js).
  const guess = accountName(info.defaults.user);
  const user = obField('ID', 'text', ACCOUNT_RE.test(guess) ? guess : '', '예: hong_gd');
  const idNote = el('span', 'ob-note', 'ID는 영문 소문자로 시작하고 소문자·숫자·_만 씁니다(2~32자). 회사 ID의 .이나 -는 _로 바꿉니다.');
  user.el.appendChild(idNote);
  const pw = obField('비밀번호', 'password', '', '8자 이상');
  const pw2 = obField('비밀번호 확인', 'password');
  const form = el('form', 'ob-form');
  form.addEventListener('submit', (e) => e.preventDefault());
  form.append(name.el, user.el, pw.el, pw2.el);
  // A company-style id (hong.gd) becomes the account name it maps to when the field is left, with a note the
  // person reads before sending; the value sent is always what the field shows.
  let fixedAt = 0;
  const fixId = () => {
    const typed = user.input.value.trim();
    const mapped = accountName(typed);
    if (!typed || mapped === typed) return false;
    fixedAt = Date.now();
    const bad = [typed.includes('.') && '.', typed.includes('-') && '-'].filter(Boolean);
    user.input.value = mapped;
    idNote.className = 'ob-note warn';
    idNote.textContent = bad.length
      ? `서버 계정 이름에는 ${bad.join('과 ')}${bad.length === 2 || bad[0] === '-' ? '를' : '을'} 쓸 수 없어 ${mapped}로 만듭니다. 다르게 하려면 고쳐 쓰세요.`
      : `서버 계정 이름은 소문자만 써서 ${mapped}로 만듭니다. 다르게 하려면 고쳐 쓰세요.`;
    return true;
  };
  user.input.addEventListener('blur', fixId);
  const result = el('div', 'result');
  const buttons = el('div', 'buttons');
  const bSend = el('button', 'primary', '요청 보내기');
  const bBack = el('button', null, '뒤로');
  buttons.append(bSend, bBack);
  page.append(card('계정 정보', form, buttons, result));
  const say = (text, kind) => { result.textContent = text; result.className = 'result ' + (kind || ''); };
  bBack.addEventListener('click', () => internalSetupScreen(info));
  const send = async () => {
    // Converted just now (Enter in the field, or the click on this button that left it): shown first, sent on
    // the next press.
    if (fixId() || Date.now() - fixedAt < 1500) {
      fixedAt = 0;
      say('ID를 서버 계정 이름에 맞게 바꿨습니다. 확인한 뒤 다시 누르세요.', 'error');
      user.input.focus();
      return;
    }
    const v = { name: name.input.value.trim(), user: user.input.value.trim(), password: pw.input.value, password2: pw2.input.value };
    if (!v.name) { say('이름을 입력하세요.', 'error'); name.input.focus(); return; }
    if (!ACCOUNT_RE.test(v.user)) { say('ID는 영문 소문자로 시작하고 소문자·숫자·_ 2~32자여야 합니다.', 'error'); user.input.focus(); return; }
    if ([...v.password].length < 8) { say('비밀번호는 8자 이상이어야 합니다.', 'error'); pw.input.focus(); return; }
    if (v.password !== v.password2) { say('비밀번호 확인이 다릅니다.', 'error'); pw2.input.focus(); return; }
    bSend.disabled = bBack.disabled = true;
    say('요청을 보내는 중입니다…', 'busy');
    try {
      const req = await wa.accountRequest(v);
      requestWaitScreen(info, req);
    } catch (err) {
      bSend.disabled = bBack.disabled = false;
      say('요청하지 못했습니다: ' + errText(err), 'error');
    }
  };
  bSend.addEventListener('click', send);
  form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); send(); } });
  name.input.focus();
}

// 승인 대기 중: who and when, a check every 30 s and on 다시 확인. Approved: main.js saves the account and the
// window reloads into the normal view. Rejected: the reason and a new request.
function requestWaitScreen(info, req) {
  clearInterval(requestPoll);
  if (req.state === 'rejected') { requestRejectedScreen(info, req, req.reason); return; }
  const at = req.at ? new Date(req.at).toLocaleString(WA_LOCALE, { dateStyle: 'medium', timeStyle: 'short' }) : '';
  const page = onboardPage('승인 대기 중', '관리자가 요청을 확인하고 있습니다. 승인되면 자동으로 시작합니다. 이 창을 닫았다가 다시 열어도 이어서 기다립니다.');
  const who = el('p', null);
  who.append(el('strong', null, `${req.name} (${req.user})`), el('span', 'muted', at ? ` · ${at}에 요청` : ''));
  // The confirmation code (lib/gate.js confirmCode): the admin sees the same one and may ask for it by phone.
  const code = el('p', 'ob-code');
  if (req.code) code.append(el('span', 'muted', '확인 코드 '), el('strong', null, req.code), el('span', 'muted', ' · 관리자가 물어보면 이 코드를 불러 주세요'));
  const status = el('div', 'result busy', '확인하는 중입니다…');
  const buttons = el('div', 'buttons');
  const bCheck = el('button', 'primary', '다시 확인');
  const bCancel = el('button', null, '요청 취소');
  buttons.append(bCheck, bCancel);
  page.append(card('요청', who, ...(req.code ? [code] : []), status, buttons,
    el('p', 'muted', '요청 취소는 이 PC에서만 요청을 잊습니다. 급하면 관리자에게 승인을 부탁하세요.')));
  let busy = false;
  const check = async () => {
    if (busy) return;
    busy = true;
    bCheck.disabled = true;
    try {
      const r = await wa.accountRequestStatus();
      if (r.state === 'none') { clearInterval(requestPoll); internalSetupScreen({ ...info, defaults: { ...info.defaults, request: null } }); return; }
      if (r.state === 'rejected') { requestRejectedScreen(info, req, r.reason); return; }
      if (r.state === 'approved') {
        if (r.error) { status.className = 'result error'; status.textContent = r.error; return; }
        if (r.expired) {
          // The admin made the first login change the password: the current one is the one chosen here.
          status.className = 'result busy';
          status.textContent = '승인됐습니다. 관리자가 첫 접속 때 비밀번호를 바꾸도록 했습니다. 새 비밀번호를 정하세요.';
          const srv = info.defaults.server;
          const next = await expiredDialog({ who: r.user, target: { kind: 'form', form: { host: srv.host, port: srv.port, user: r.user, identityFile: info.defaults.keyFile } },
            currentPh: '계정을 요청할 때 정한 비밀번호' });
          if (next) { busy = false; await check(); }
          return;
        }
        clearInterval(requestPoll);
        status.className = 'result ok';
        status.textContent = '승인됐습니다. 작업 서버에 연결하는 중입니다…';
        bCancel.disabled = true;
        return; // finishSetup reloads the window
      }
      status.className = 'result busy';
      status.textContent = `아직 승인을 기다리고 있습니다 · ${new Date().toLocaleTimeString(WA_LOCALE, { timeStyle: 'short' })}에 확인`;
    } catch (err) {
      status.className = 'result error';
      status.textContent = '확인하지 못했습니다: ' + errText(err) + '\n30초 뒤 다시 확인합니다.';
    } finally { busy = false; bCheck.disabled = false; }
  };
  bCheck.addEventListener('click', check);
  bCancel.addEventListener('click', async () => {
    if (!await askYes('요청을 취소할까요?\n이 PC에서 요청을 잊습니다. 새로 요청하려면 다시 보내야 합니다.', '요청 취소', '계속 기다리기')) return;
    clearInterval(requestPoll);
    await wa.accountRequestCancel();
    internalSetupScreen({ ...info, defaults: { ...info.defaults, request: null } });
  });
  requestPoll = setInterval(check, 30000);
  check();
}

function requestRejectedScreen(info, req, reason) {
  clearInterval(requestPoll);
  const page = onboardPage('요청이 반려됐습니다', `${req.name} (${req.user}) 계정 요청을 관리자가 반려했습니다.`);
  const buttons = el('div', 'buttons');
  const bNew = el('button', 'primary', '새로 요청');
  buttons.append(bNew);
  page.append(card('반려 이유', el('p', null, reason || '이유를 적지 않았습니다. 궁금하면 관리자에게 물어보세요.'), buttons));
  bNew.addEventListener('click', async () => {
    await wa.accountRequestCancel();
    requestFormScreen({ ...info, defaults: { ...info.defaults, request: null } });
  });
}

// A person with an account already (a new PC): ID and password on the build's server. The password logs in
// once to register this PC's key (main.js wa:setup-test, as on the external setup screen) and is kept for
// key repairs. A first login with an initial password asks for a new one first.
function existingAccountScreen(info) {
  const page = onboardPage('계정으로 시작', '작업 서버 계정의 ID와 비밀번호를 입력하세요.');
  const user = obField('ID', 'text', accountName(info.defaults.user));
  const pw = obField('비밀번호', 'password');
  const form = el('form', 'ob-form');
  form.addEventListener('submit', (e) => e.preventDefault());
  form.append(user.el, pw.el);
  const result = el('div', 'result');
  const buttons = el('div', 'buttons');
  const bGo = el('button', 'primary', '시작');
  const bBack = el('button', null, '뒤로');
  buttons.append(bGo, bBack);
  page.append(card('계정', form, buttons, result));
  const say = (text, kind) => { result.textContent = text; result.className = 'result ' + (kind || ''); };
  bBack.addEventListener('click', () => internalSetupScreen(info));
  const go = async () => {
    const srv = info.defaults.server;
    const f = { host: srv.host, port: srv.port, user: user.input.value.trim(), password: pw.input.value, identityFile: '' };
    if (!f.user || !f.password) { say('ID와 비밀번호를 입력하세요.', 'error'); return; }
    bGo.disabled = bBack.disabled = true;
    say('연결하는 중입니다…', 'busy');
    try {
      let r = await wa.setupTest(f);
      if (!r.ok && r.error === 'expired') {
        say('처음 로그인입니다. 새 비밀번호를 정하세요.', 'busy');
        const next = await expiredDialog({ who: f.user, target: { kind: 'form', form: f }, current: f.password });
        if (next) { f.password = next; pw.input.value = next; r = await wa.setupTest(f); }
      }
      if (!r.ok) { say((SETUP_ERRORS[r.error] || r.detail || '연결하지 못했습니다.').replace('{user}', f.user), 'error'); return; }
      if (!r.tmux) { say('작업 서버 준비가 끝나지 않았습니다. 관리자에게 알려 주세요.', 'error'); return; }
      say('연결됐습니다. 시작하는 중입니다…', 'ok');
      if (!r.work) f.work = '';
      if (!r.btop) f.btop = '';
      await wa.setupSave({ ...f, mode: 'tmux' }); // the window reloads into the normal view
    } catch (err) {
      say('시작하지 못했습니다: ' + errText(err), 'error');
    } finally { bGo.disabled = bBack.disabled = false; }
  };
  bGo.addEventListener('click', go);
  form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); go(); } });
  user.input.focus();
}

// --- servers and agents (settings page) ------------------------------------------------------------

// Two editable lists with their own save: servers (btop, agents) and agents (usage in the right panel).
async function registryCards() {
  const reg = await wa.registryGet();
  let servers = reg.servers.map((x) => ({ ...x }));
  // A default agent the user has not set up (logged in or used) is not listed: AI 연결 adds it.
  let agents = reg.agents.filter((a) => !(reg.unset || []).includes(a.id)).map((x) => ({ ...x }));
  let removed = []; // ids deleted here: a deleted default stays gone (removedDefaults)
  const newId = (p) => p + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const wrap = el('div');
  const sList = el('div', 'reg-list');
  const aList = el('div', 'reg-list');
  const result = el('div', 'result');
  // Saved by itself: a field once it is left (change), a list or a delete at once. A server without its address
  // or account waits until it has them.
  const dirty = () => { clearTimeout(persistTimer); persistTimer = setTimeout(persist, 150); };
  let persistTimer = null;
  const input = (val, ph, on, type = 'text') => {
    const i = el('input'); i.type = type; i.value = val == null ? '' : String(val); i.placeholder = ph; i.spellcheck = false; i.title = ph;
    i.addEventListener('input', () => on(i.value));
    i.addEventListener('change', dirty);
    return i;
  };

  function drawServers() {
    sList.replaceChildren(...servers.map((srv) => {
      const r = el('div', 'reg-row');
      if (srv.builtIn) return null; // the work server (서버 접속) is always there; this list holds the added ones
      const test = el('button', null, '연결 테스트');
      const del = el('button', 'danger', '삭제');
      const msg = el('span', 'reg-msg');
      test.addEventListener('click', async () => {
        msg.textContent = '확인 중…'; msg.className = 'reg-msg';
        try {
          const t = await wa.serverTest(srv);
          msg.textContent = t.ok ? `연결됨${t.btop ? ' · 모니터링 프로그램(btop) 있음' : ' · 모니터링 프로그램(btop) 없음'}` : (SETUP_ERRORS[t.error] || t.detail || '연결하지 못했습니다').replace('{user}', srv.user);
          msg.className = 'reg-msg ' + (t.ok ? 'ok' : 'error');
        } catch (err) { msg.textContent = errText(err); msg.className = 'reg-msg error'; }
      });
      del.addEventListener('click', () => { servers = servers.filter((x) => x !== srv); agents = agents.filter((a) => a.server !== srv.id); drawServers(); drawAgents(); persist(); });
      r.append(input(srv.name, '이름', (v) => { srv.name = v; drawAgentsSoon(); }), input(srv.host, '주소', (v) => { srv.host = v; }),
        input(srv.port, '포트', (v) => { srv.port = v; }, 'number'), input(srv.user, '계정', (v) => { srv.user = v; }),
        input(srv.identityFile, '키 파일 (비우면 기본 키)', (v) => { srv.identityFile = v; }), test, del, msg);
      r.classList.add('server');
      return r;
    }).filter(Boolean));
    if (!sList.childNodes.length) sList.append(el('p', 'muted', '추가한 서버가 없습니다.'));
  }
  let soon = null;
  const drawAgentsSoon = () => { clearTimeout(soon); soon = setTimeout(drawAgents, 300); };

  function drawAgents() {
    aList.replaceChildren(...agents.map((ag) => {
      const r = el('div', 'reg-row agent');
      const kind = el('select');
      for (const [v, t] of [['claude', 'Claude'], ['codex', 'Codex']]) { const o = el('option', null, t); o.value = v; kind.appendChild(o); }
      kind.value = ag.kind;
      // A default (implicit) row the user changes becomes theirs; unchanged it is not stored (lib/registry.js).
      const mine = () => { delete ag.implicit; };
      kind.addEventListener('change', () => { ag.kind = kind.value; mine(); dirty(); });
      const srvSel = el('select');
      for (const sv of servers) { const o = el('option', null, sv.name || sv.host); o.value = sv.id; srvSel.appendChild(o); }
      srvSel.value = ag.server;
      srvSel.addEventListener('change', () => { ag.server = srvSel.value; mine(); dirty(); });
      const del = el('button', 'danger', '삭제');
      del.addEventListener('click', () => { agents = agents.filter((x) => x !== ag); removed.push(ag.id); drawAgents(); persist(); });
      r.append(input(ag.name, '이름 (예: Claude · 개발 서버)', (v) => { ag.name = v; mine(); }), kind, srvSel,
        input(ag.dir, '설정 폴더 (비우면 기본)', (v) => { ag.dir = v; mine(); }), del);
      if ((reg.hidden || []).includes(ag.id)) {
        // Hidden here, not lost: its folder and login can be made from this row.
        const make = el('button', null, '폴더 만들고 로그인');
        make.title = `이 서버 계정에 ~/${ag.dir}를 만들고(팀 기본 설정, 알림 훅) 브라우저로 로그인합니다`;
        make.addEventListener('click', async () => {
          make.disabled = true;
          try { await agentLoginFlow(ag.kind, ag.id, { newFolder: true }); } finally { make.disabled = false; }
        });
        r.append(el('span', 'muted', '이 서버 계정에는 폴더 없음 (사용량·메뉴에 안 보임)'), make);
      }
      return r;
    }));
  }

  const bAddServer = el('button', null, '서버 추가');
  bAddServer.addEventListener('click', () => { servers.push({ id: newId('srv'), name: '', host: '', port: 22, user: '', identityFile: '' }); drawServers(); drawAgents(); }); // saved once filled in
  const bAddAgent = el('button', null, 'Agent 추가');
  bAddAgent.addEventListener('click', () => { agents.push({ id: newId('ag'), name: '', kind: 'claude', server: 'main' }); drawAgents(); }); // saved once named
  let persisting = false, persistAgain = false;
  // What a row still needs before the list can be saved (lib/registry.js validate checks it all again).
  const missing = () => {
    const blank = (x) => !String(x || '').trim();
    if (servers.some((x) => !x.builtIn && (blank(x.name) || blank(x.host) || blank(x.user)))) return '서버 이름·주소·계정을 넣으면 저장됩니다';
    if (agents.some((a) => blank(a.name))) return 'Agent 이름을 넣으면 저장됩니다';
    return '';
  };
  let unsaved = false;
  async function persist() {
    unsaved = true;
    const need = missing();
    if (need) { result.textContent = need; result.className = 'result busy'; return; }
    if (persisting) { persistAgain = true; return; }
    persisting = true;
    result.textContent = '저장하는 중…'; result.className = 'result busy';
    const sent = removed.slice();
    try {
      // The rows on screen stay as they are (redrawing would drop the field being typed in).
      await wa.registrySave({ servers, agents, removed: sent });
      removed = removed.filter((id) => !sent.includes(id));
      unsaved = persistAgain;
      result.textContent = '저장됨'; result.className = 'result ok';
    } catch (err) { result.textContent = '저장하지 못했습니다: ' + errText(err); result.className = 'result error'; } finally {
      persisting = false;
      if (persistAgain) { persistAgain = false; persist(); }
    }
  }
  drawServers();
  drawAgents();
  const sBtns = el('div', 'buttons');
  sBtns.append(bAddServer);
  const aBtns = el('div', 'buttons');
  aBtns.append(bAddAgent);
  aBtns.append(result);
  wrap.unsaved = () => unsaved; // 설정's 닫기 asks while the list could not be saved yet
  wrap.append(
    card('모니터링 서버', el('p', 'muted', '서버 모니터링 창에서 CPU·메모리를 더 볼 서버입니다.\n작업 서버는 추가하지 않아도 늘 보입니다.'), sList, sBtns),
    card('AI 계정 (사용량)', el('p', 'muted', '오른쪽 사용량 칸에 보일 AI 계정입니다.\n로그인한 Claude·Codex는 저절로 나오니, 보통은 그대로 두면 됩니다.'), aList, aBtns,
      more('구독 계정을 둘 이상 쓰거나 다른 서버의 사용량도 볼 때만 추가합니다.\n사용량은 서버의 기록 파일에서 읽으므로 AI 사용량을 쓰지 않습니다.')),
  );
  return wrap;
}

// --- settings page: shown over the terminals, which keep running ------------------------------------

// A small form dialog: `fields` [{ label, type, ph }]; 확인 is on while enable(values) holds, and submit(values)
// runs with the dialog busy. -> submit's result, or null when cancelled.
function formDialog({ title, note, fields, okText = '확인', enable = () => true, submit }) {
  return new Promise((resolve) => {
    const back = el('div', 'modal-back');
    const box = el('div', 'modal');
    const form = el('form', 'ses-form');
    const inputs = fields.map((f) => {
      const l = el('label', 'wide');
      const i = el('input');
      i.type = f.type || 'text';
      i.placeholder = f.ph || '';
      if (f.value) i.value = f.value;
      i.spellcheck = false;
      if (i.type === 'password') i.autocomplete = 'new-password';
      l.append(el('span', null, f.label), i);
      form.appendChild(l);
      return i;
    });
    const error = el('p', 'ses-error');
    const buttons = el('div', 'buttons');
    const bOk = el('button', 'primary', okText);
    const bCancel = el('button', null, '취소');
    for (const b of [bOk, bCancel]) b.type = 'button';
    buttons.append(bOk, bCancel);
    box.append(el('h2', null, title), el('p', 'muted', note || ''), form, error, buttons);
    back.appendChild(box);
    document.body.appendChild(back);
    const values = () => inputs.map((i) => i.value);
    const refresh = () => { bOk.disabled = busy || !enable(values()); };
    let busy = false;
    const done = (r) => { back.remove(); resolve(r); };
    async function ok() {
      if (busy || !enable(values())) return;
      busy = true;
      refresh();
      bCancel.disabled = true;
      error.textContent = '';
      try { done(await submit(values())); } catch (err) { error.textContent = errText(err); } finally { busy = false; bCancel.disabled = false; refresh(); }
    }
    for (const i of inputs) i.addEventListener('input', refresh);
    bOk.addEventListener('click', ok);
    bCancel.addEventListener('click', () => done(null));
    form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); ok(); } });
    box.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !busy) done(null); });
    refresh();
    if (inputs[0]) inputs[0].focus();
  });
}

// 승인 of an account request: name, ID and the confirmation code to check with the person (phone, messenger)
// before anything is made, and whether the first login must change the password the requester chose.
// -> { expire } or null.
function approveDialog(q) {
  return new Promise((resolve) => {
    const { box, close } = modalBox(`${q.name} (${q.user}) 계정 승인`);
    const done = (v) => { close(); resolve(v); };
    box.appendChild(el('p', 'muted', '이름과 ID는 요청한 사람이 적은 것입니다. 승인하기 전에 그 사람에게 전화나 메신저로 화면의 확인 코드를 물어, '
      + '아래 코드와 같은지 확인하세요. 다르면 다른 사람이 보낸 요청이니 반려하세요.'));
    const code = el('p', 'acc-code-big', q.code || '(확인 코드 없음: 이 요청은 서버의 이전 버전으로 받았습니다)');
    const l = el('label', 'check');
    const expire = Object.assign(el('input'), { type: 'checkbox' });
    l.append(expire, el('span', null, '첫 접속 때 비밀번호 바꾸게 하기'));
    box.append(code, el('p', 'muted', '비밀번호는 요청한 사람이 정했습니다. 앱은 8자 이상이고 ID가 들어가지 않는지만 확인합니다. '
      + '그룹과 폴더는 새 계정과 같고, sudo와 docker는 받지 않습니다.'), l);
    const buttons = el('div', 'buttons');
    const bOk = el('button', 'primary', '코드를 확인했습니다. 승인');
    const bNo = el('button', null, '취소');
    buttons.append(bOk, bNo);
    box.appendChild(buttons);
    bOk.addEventListener('click', () => done({ expire: expire.checked }));
    bNo.addEventListener('click', () => done(null));
    box.addEventListener('keydown', (e) => { if (e.key === 'Escape') resolve(null); });
    bNo.focus();
  });
}

// 설정 > 계정 관리: the work server's personal accounts through server/wa-account, for wa-admin members only
// (the card stays hidden until `list` succeeds). The server checks everything again.
function adminCard(serverHost) {
  const table = el('table');
  const reqBox = el('div', 'acc-requests'); // 계정 요청 from internal builds (showRequests), hidden while there are none
  reqBox.hidden = true;
  const result = el('div', 'result');
  const form = el('form', 'acc-new');
  form.addEventListener('submit', (e) => { e.preventDefault(); bCreate.click(); });
  const name = el('input');
  name.type = 'text';
  name.placeholder = '새 계정 ID (영문 소문자·숫자·_)';
  name.spellcheck = false;
  const bCreate = el('button', 'primary', '만들기');
  bCreate.type = 'button';
  form.append(name, bCreate);
  // 처음 화면 시험: a second work-all with temp settings, to try the first screen (SSO, 계정 요청) as a new PC.
  const bFresh = el('button', 'mini', '처음 화면 시험');
  bFresh.type = 'button';
  bFresh.title = '지금 설정은 그대로 두고, 새 PC처럼 첫 화면부터 시작하는 work-all 창을 하나 더 엽니다';
  bFresh.addEventListener('click', () => wa.firstRunTest().then(() => flash('처음 화면 시험 창을 여는 중입니다', 'info')).catch((err) => flash(errText(err))));
  const freshRow = el('div', 'acc-fresh muted');
  freshRow.append(el('span', null, '새 사용자가 보는 첫 화면(SSO 로그인, 계정 요청)을 이 PC에서 시험합니다. '), bFresh);
  const c = card('계정 관리', el('p', 'muted', '작업 서버의 개인 계정을 만들고 관리합니다.\n처음 비밀번호는 1234이고, 첫 로그인 때 새 비밀번호로 바꿉니다.'),
    reqBox, table, form, result, freshRow,
    more('새 계정은 sudo와 docker 권한 없이 만들어집니다(docker는 운영 컨테이너까지 다룰 수 있어서입니다).\n'
      + '1234로 로그인한 뒤 24시간 안에 바꾸지 않으면 잠깁니다. 잠기면 [초기화]로 다시 풉니다.\n'
      + '관리자·sudo 계정은 \'보호됨\'으로 표시되며 여기서 바꾸거나 지울 수 없습니다.\n'
      + '계정 요청은 사내용 work-all에서 본인이 ID와 비밀번호를 정해 보낸 것입니다. 승인하면 그 비밀번호로 바로 만들어집니다.\n'
      + '처음 화면 시험 창은 따로 둔 설정과 SSH 키를 쓰고, 열 때마다 비워집니다. 시험으로 만든 계정은 여기서 지우세요.'));
  c.id = 'admin-card';
  const say = (text, cls = '') => { result.textContent = text; result.className = 'result ' + cls; };
  // The initial password wa-account printed; an older wa-account without the password= line sets 1234 too.
  const showPassword = (text, pw, after) => {
    pw = pw || '1234';
    result.className = 'result';
    result.replaceChildren(el('span', null, text + ' '));
    const b = el('button', null, '복사');
    b.addEventListener('click', () => { wa.writeClipboard(pw); flash('처음 비밀번호를 복사했습니다', 'info'); });
    result.append(el('span', null, '처음 비밀번호: '), el('code', null, pw), ' ', b,
      el('p', 'muted', '첫 로그인 때 새 비밀번호로 바꿔야 하고, 24시간 안에 바꾸지 않으면 잠깁니다.\n' + after));
  };
  const statusText = (a) => (a.protected ? '보호됨' : a.status === 'locked' ? '잠김'
    : a.status === 'pending' ? `첫 로그인 대기 · ${a.left >= 3600 ? Math.floor(a.left / 3600) + '시간' : Math.max(1, Math.ceil(a.left / 60)) + '분'}` : '사용 중');
  // The groups that matter to an admin, as short badges; the full list stays in the row's tooltip.
  const ROLE_GROUPS = [['wa-admin', '관리자'], ['sudo', 'sudo'], ['docker', 'docker']];
  const reload = async () => { const r = await wa.accountsList(); if (r.admin) show(r.accounts); };
  function show(list) {
    table.replaceChildren();
    const head = el('tr');
    for (const h of ['계정', '권한', '상태', '']) head.appendChild(el('th', null, h));
    table.appendChild(head);
    for (const a of list) {
      const tr = el('tr');
      tr.title = `uid ${a.uid} · 그룹 ${a.groups.join(', ')}`;
      const roles = el('td', 'acc-roles');
      const badges = ROLE_GROUPS.filter(([g]) => a.groups.includes(g));
      if (badges.length) for (const [, label] of badges) roles.appendChild(el('span', 'acc-badge', label));
      else roles.appendChild(el('span', 'muted', '일반'));
      tr.append(keepText(el('td', 'acc-name', a.name)), roles,
        el('td', a.status === 'locked' ? 'warn' : a.protected || !a.status ? 'muted' : null, statusText(a)));
      const td = el('td', 'acc-actions');
      if (!a.protected) {
        const bPw = el('button', 'mini', '초기화');
        bPw.title = '비밀번호를 1234로 되돌리고 잠금을 풉니다';
        const bDel = el('button', 'mini danger', '삭제');
        bPw.addEventListener('click', async () => {
          const r = await formDialog({ title: `${a.name} 비밀번호 초기화`, okText: '초기화',
            note: '비밀번호를 1234로 되돌리고 잠금을 풉니다.\n본인이 다음 로그인 때 새 비밀번호로 바꿔야 합니다(24시간 안에 안 바꾸면 다시 잠김).',
            fields: [], enable: () => true, submit: () => wa.accountPasswd(a.name) });
          if (r) { showPassword(`${a.name} 비밀번호를 초기화했습니다.`, r.password, '본인에게 전해 주세요.'); reload().catch(() => {}); }
        });
        bDel.addEventListener('click', async () => {
          const r = await formDialog({ title: `${a.name} 계정 삭제`, okText: '삭제',
            note: `홈 폴더를 백업한 뒤 계정과 홈을 지웁니다. 되돌릴 수 없습니다.\n로그인 중이면 무엇이 실행 중인지 보여 주고, 로그아웃시킬지 묻습니다.\n확인하려면 계정 이름(${a.name})을 입력하세요.`,
            fields: [{ label: '계정 이름', ph: a.name }], enable: ([v]) => v === a.name, submit: () => wa.accountDelete(a.name) });
          let done = r && r.ok ? r : null;
          // Busy (logged in, or something of it runs): log it out and delete, once the admin says so.
          if (r && r.busy) {
            if (!await askYes(`로그아웃시키고 삭제할까요?\n${r.message}\n새 로그인을 막고 실행 중인 프로그램(Claude·Codex 포함)을 끝냅니다. 저장하지 않은 작업은 사라집니다.`, '로그아웃시키고 삭제', '취소', { safe: true })) return;
            say(`${a.name} 계정을 로그아웃시키고 백업하는 중입니다…`);
            try { done = await wa.accountDelete(a.name, true); } catch (err) { say(`${a.name} 계정을 지우지 못했습니다: ${errText(err)}`, 'error'); return; }
            if (!done.ok) { say(`${a.name} 계정을 지우지 못했습니다: ${done.message || ''}`, 'error'); return; }
          }
          if (done) { say(`${a.name} 계정을 지웠습니다. 백업: ${done.backup}`); reload().catch(() => {}); }
        });
        td.append(bPw, bDel);
      }
      tr.appendChild(td);
      table.appendChild(tr);
    }
  }
  // 요청: pending requests with 승인 / 반려, then the ones decided in the last 30 days. An approved account gets the
  // password its person chose (wa-account approve); a reason given on 반려 shows on that person's screen.
  const when = (sec) => (sec ? new Date(sec * 1000).toLocaleString(WA_LOCALE, { dateStyle: 'short', timeStyle: 'short' }) : '');
  const reloadRequests = async () => { const r = await wa.accountRequests(); if (r.admin) showRequests(r.requests); };
  function showRequests(list) {
    const pending = list.filter((x) => x.state === 'pending');
    const decided = list.filter((x) => x.state !== 'pending').sort((a, b) => b.decided - a.decided).slice(0, 10);
    reqBox.hidden = !list.length;
    reqBox.replaceChildren();
    if (!list.length) return;
    reqBox.appendChild(el('h3', null, pending.length ? `계정 요청 ${pending.length}건` : '계정 요청'));
    if (pending.length) {
      const t = el('table');
      const head = el('tr');
      for (const h of ['이름', 'ID', '확인 코드', '요청', '']) head.appendChild(el('th', null, h));
      t.appendChild(head);
      for (const q of pending) {
        const tr = el('tr');
        const td = el('td');
        const bOk = el('button', 'mini primary', '승인');
        const bNo = el('button', 'mini', '반려');
        bOk.addEventListener('click', async () => {
          const ok = await approveDialog(q);
          if (!ok) return;
          bOk.disabled = bNo.disabled = true;
          say(`${q.user} 계정을 만드는 중입니다…`, 'busy');
          try {
            await wa.accountApprove(q.id, ok.expire);
            say(`${q.user} 계정을 만들었습니다. 요청한 PC가 30초 안에 연결합니다. Claude Code와 Codex는 뒤에서 설치됩니다.`, 'ok');
          } catch (err) { say('승인하지 못했습니다: ' + errText(err), 'error'); }
          reloadRequests().catch(() => {});
          reload().catch(() => {});
        });
        bNo.addEventListener('click', async () => {
          const r = await formDialog({ title: `${q.name} (${q.user}) 요청 반려`, okText: '반려',
            note: '반려 이유를 적으면 요청한 사람의 화면에 그대로 보입니다(적지 않아도 됩니다).',
            fields: [{ label: '반려 이유', ph: '예: 팀 확인 후 다시 요청해 주세요' }], enable: () => true, submit: ([reason]) => wa.accountReject(q.id, reason) });
          if (r) { say(`${q.user} 요청을 반려했습니다.`); reloadRequests().catch(() => {}); }
        });
        td.className = 'acc-actions';
        td.append(bOk, bNo);
        const from = el('td', null, when(q.created));
        if (q.from) from.title = `보낸 곳 ${q.from}`;
        tr.append(el('td', null, q.name), el('td', null, q.user), el('td', 'acc-code', q.code || '-'), from, td);
        t.appendChild(tr);
      }
      reqBox.appendChild(t);
    }
    if (decided.length) {
      const ul = el('ul', 'acc-decided');
      for (const q of decided) {
        ul.appendChild(el('li', null, `${q.state === 'approved' ? '승인' : '반려'} · ${q.name} (${q.user}) · ${when(q.decided)}${q.by ? ` · ${q.by}` : ''}`
          + (q.reason ? ` · ${q.reason}` : '')));
      }
      reqBox.append(el('p', 'muted', '최근 30일에 처리한 요청'), ul);
    }
  }
  bCreate.addEventListener('click', async () => {
    const n = name.value.trim();
    if (!/^[a-z][a-z0-9_]{1,31}$/.test(n)) { say('계정 ID는 영문 소문자로 시작하는 2~32자(소문자·숫자·_)입니다.', 'error'); name.focus(); return; }
    bCreate.disabled = true;
    say('만드는 중입니다…', 'busy');
    try {
      const r = await wa.accountCreate(n);
      name.value = '';
      showPassword(`${n} 계정을 만들었습니다.`, r && r.password, `본인 PC에 work-all을 설치하고, 처음 설정에서 서버 ${serverHost}, 계정 ${n}, 위 비밀번호를 넣게 하세요.\n`
        + '그다음 설정 > AI 프로그램 설치에서 Claude Code·Codex를 설치합니다.');
      reload().catch(() => {});
    } catch (err) { say('만들지 못했습니다: ' + errText(err), 'error'); } finally { bCreate.disabled = false; }
  });
  return { el: c, show, showRequests };
}

// 설정 > AI agent: the account's node, Claude Code and Codex, and a window running /srv/work-all/agent/setup.sh.
function agentCard(onStarted) {
  const status = el('p', 'muted', mode === 'tmux' ? '서버 계정의 도구를 확인하는 중입니다…' : '작업 서버 방식으로 저장해 다시 연결한 뒤에 씁니다.');
  const kinds = el('div', 'agent-kinds'); // not .checks: 저장 sends every .checks box as a setting
  const bSetup = el('button', 'primary', '설치·설정');
  bSetup.disabled = true;
  const row = el('div', 'buttons');
  row.append(bSetup);
  const result = el('div', 'result');
  const c = card('AI 프로그램 설치', el('p', 'muted', 'Claude Code·Codex를 작업 서버의 내 계정에 설치합니다. 처음 한 번만 하면 됩니다.'), status, kinds, row, result,
    more('팀 기본 설정도 함께 받습니다. 이미 있는 설정 파일은 바꾸지 않습니다.\n새 창에서 설치가 진행되고, 이어서 로그인합니다.'));
  async function load() {
    try {
      const st = await wa.agentStatus();
      status.textContent = `Claude Code ${st.claude || '없음'} · Codex ${st.codex || '없음'} · node ${st.node || '없음'}`;
      kinds.replaceChildren(check('Claude Code', 'agentClaude', !st.claude), check('Codex', 'agentCodex', !st.codex));
      bSetup.disabled = !st.setup;
      if (!st.setup) result.textContent = '서버에 설치 파일이 없습니다. 관리자에게 문의하세요.';
    } catch (err) { status.textContent = '확인하지 못했습니다: ' + errText(err); }
  }
  bSetup.addEventListener('click', async () => {
    const chosen = [...kinds.querySelectorAll('input')].filter((i) => i.checked).map((i) => (i.name === 'agentClaude' ? 'claude' : 'codex'));
    if (!chosen.length) { result.textContent = 'Claude Code나 Codex를 하나 이상 고르세요.\n이미 있는 것을 고르면 설정과 로그인만 확인합니다.'; result.className = 'result error'; return; }
    bSetup.disabled = true;
    try { await wa.agentSetup(chosen); onStarted(); } catch (err) { result.textContent = '시작하지 못했습니다: ' + errText(err); result.className = 'result error'; bSetup.disabled = false; }
  });
  return { el: c, load };
}

// focus 'accounts': scrolled to 계정 관리 once it shows (the 계정 요청 notification).
async function openSettings(focus) {
  const toAccounts = () => { const c = document.getElementById('admin-card'); if (c && !c.hidden) c.scrollIntoView({ block: 'start' }); };
  if (openPage() === 'settings') { if (focus === 'accounts') toAccounts(); return; }
  const s = await wa.settingsGet();
  const p = s.profile;
  const page = el('div', 'page settings');
  const head = el('div', 'page-head');
  const bClose = el('button', null, '닫기');
  // Everything but the connection saves as soon as it changes (wa:settings-quick); this says so.
  const saved = el('span', 'save-state muted', '바꾸면 바로 저장됩니다');
  const headRight = el('div', 'head-right');
  headRight.append(saved, bClose);
  head.append(el('h1', null, '설정'), headRight);
  page.appendChild(head);

  // The connection: 사용 방식, 서버 접속 and the server paths. A change here reconnects, so it waits for
  // 다시 연결 in the bar at the bottom (shown once something in them changed).
  const modeForm = modeChoice((s.ui || {}).mode);
  // Local mode: the work-all Linux on this PC instead of 사용 방식 and 서버 접속 (and the other server-only cards).
  const localMode = isLocalMode();
  const localOff = []; // cards local mode never shows
  const modeCard = card('사용 방식', modeForm);
  page.appendChild(modeCard);
  if (localMode) { localOff.push(modeCard); page.appendChild(localLinuxCard(p)); }
  const conn = connectionSection({ ...p.ssh, hasPassword: s.hasPassword }, s.keyFile, { needTmux: () => modeForm.value() === 'tmux' });
  // The work server's cards are for the tmux mode only: hidden for the SSH-session user (their values still go
  // with the save, so they come back when the mode is switched), shown as soon as 서버 tmux 세션 is picked.
  const serverCards = [];
  const serverCard = (c) => { serverCards.push(c); return c; };
  const connCard = serverCard(card('서버 접속', conn.el));
  page.appendChild(connCard);
  if (localMode) localOff.push(connCard);

  const paths = el('form', 'grid');
  paths.append(
    field('work 스크립트', 'work', (p.paths || {}).work, '비우면 바로 엽니다'),
    field('서버 모니터링 프로그램', 'btop', (p.paths || {}).btop, '비우면 기본 위치'),
  );
  // Paths on the work server are for the admin: folded away (고급).
  const advanced = el('details', 'advanced');
  advanced.append(el('summary', null, '서버 경로'), el('p', 'muted', '관리자가 알려 준 경우에만 바꿉니다.'), paths);
  const advancedCard = serverCard(card('고급', advanced)); // placed near the end of the page, below
  if (localMode) localOff.push(advancedCard);

  const tabs = p.tabs || {};
  const opts = el('form', 'checks');
  opts.append(
    check('서버 모니터링', 'tabBtop', tabs.btop !== false),
    check('시작할 때 서버 모니터링 창 열기', 'btopAtStart', p.btopAtStart !== false),
    check('내 PC 터미널', 'tabLocal', tabs.local !== false),
    check('알림', 'notify', !p.notify || p.notify.enabled !== false),
    check('내 MR 파이프라인이 끝나면 알림', 'mrAlerts', !s.ui || s.ui.mrAlerts !== false),
  );
  page.appendChild(serverCard(card('도구와 알림', opts)));

  // Automatic /compact (lib/compact.js); main.js keeps the threshold within 50..95.
  const ac = { enabled: true, threshold: 80, ...((s.ui && s.ui.autoCompact) || {}) };
  // One line: [켜기]  기준 [80] % (50~95).
  const compactChecks = el('form', 'checks');
  const thr = el('label', 'check inline-num');
  const thrInput = el('input');
  thrInput.type = 'number'; thrInput.name = 'compactThreshold'; thrInput.min = '50'; thrInput.max = '95'; thrInput.value = String(ac.threshold);
  thr.append(el('span', null, '기준'), thrInput, el('span', 'muted', '% (권장 80)'));
  compactChecks.append(check('켜기', 'autoCompact', ac.enabled), thr);
  const compactForm = compactChecks;
  page.appendChild(serverCard(card('자동 대화 내용 비우기',
    el('p', 'muted', 'Claude가 기억하는 대화가 기준만큼 차면, 답변이 끝난 뒤 지난 대화를 요약해 자리를 비웁니다.\n하던 작업은 요약을 보고 그대로 이어 갑니다.'),
    compactChecks,
    more('Claude가 한 번에 기억하는 대화 양에는 한도가 있습니다. 한도에 가까우면 느려지거나 앞 내용을 잊습니다.\n'
      + '권장은 80%입니다. 낮으면 자주 비워 세부 내용을 잃고, 높으면 답변 도중 자리가 모자랄 수 있습니다.\n'
      + '답변 중이거나 질문·권한 확인 중에는 하지 않습니다. 같은 대화는 15분에 한 번만, 지금 보고 있는 창은 건너뜁니다.'))));
  const memCard = memGuardSettingsCard(s.ui && s.ui.memGuard); // renderer/memguard.js
  page.appendChild(serverCard(memCard.el));
  if (localHidden('memory-guard')) localOff.push(memCard.el);
  if (mode === 'tmux' && PHONE_READY) { // renderer/phone.js: 폰 연결, and under it Tailscale 준비
    page.appendChild(serverCard(phoneSettingsCard()));
    page.appendChild(serverCard(tailscaleGuideCard()));
  }

  const term = el('form', 'grid');
  const themeField = el('label', 'field');
  const themeSel = el('select');
  themeSel.name = 'termTheme';
  for (const name of Object.keys(WA_THEMES)) { const o = el('option', null, name); o.value = name; themeSel.appendChild(o); }
  themeSel.value = (s.ui && s.ui.termTheme) || WA_THEME_DEFAULT;
  themeSel.addEventListener('change', () => {
    window.WA_TERM_THEME = waTheme(themeSel.value);
    for (const t of terms.values()) t.term.options.theme = window.WA_TERM_THEME;
  });
  themeField.append(el('span', null, '색 구성표'), themeSel);
  term.append(themeField, field('글꼴 크기', 'fontSize', (s.ui && s.ui.fontSize) || 14, '10~24', 'number'));
  const preview = el('div', 'term-preview');
  const drawPreview = () => {
    const size = Number(term.querySelector('input[name=fontSize]').value);
    drawTermPreview(preview, WA_THEMES[themeSel.value] || WA_THEMES[WA_THEME_DEFAULT], size >= 10 && size <= 24 ? size : 14);
  };
  themeSel.addEventListener('change', drawPreview);
  term.querySelector('input[name=fontSize]').addEventListener('input', drawPreview);
  drawPreview();
  page.appendChild(card('터미널', term, preview));
  page.appendChild(awakeSettingsCard()); // renderer/awake.js, saved on change
  page.appendChild(await languageCard());
  page.appendChild(serverCard(agentChatSettingsCard())); // 화면 방식: 터미널 / 대화형 (renderer/agentchat.js)

  // 정식 (GitHub) for everyone; 개발 (the work server's release folders) only in the tmux mode.
  const chanForm = el('form', 'grid');
  const chanField = el('label', 'field');
  const chanSel = el('select');
  chanSel.name = 'updateChannel';
  for (const [v, t] of Object.entries(UPDATE_CHANNELS)) { const o = el('option', null, t); o.value = v; chanSel.appendChild(o); }
  const optServer = chanSel.querySelector('option[value=server]');
  let chosen = s.updateChannel; // kept while the mode is switched to SSH 세션 and back
  chanSel.value = chosen;
  chanField.append(el('span', null, '받을 곳'), chanSel);
  chanForm.append(chanField);
  const chanNote = el('p', 'muted');
  const upd = el('form', 'grid');
  upd.append(field('릴리스 경로 (서버)', 'updatePath', (p.update || {}).path, s.defaultRelease));
  const updChecks = el('form', 'checks');
  updChecks.append(check('시작할 때 자동 업데이트', 'autoUpdate', s.autoUpdate),
    check('사용 중 자동 업데이트', 'updateWhileRunning', !!(s.ui && s.ui.updateWhileRunning)));
  const updWhileNote = more('사용 중 자동 업데이트: 새 버전을 미리 받아 두고, 3분 동안 PC를 쓰지 않을 때 30초 알림 뒤 다시 시작합니다.\n'
    + '내 PC 터미널, SSH 탭, 원격 데스크톱, 파일 전송, 배포, 저장하지 않은 MD 편집이 있으면 기다립니다. 서버의 tmux 창은 그대로 남습니다.');
  const lastLine = el('p', 'muted', lastCheckText(s.lastCheck));
  const bUpdate = el('button', null, '지금 확인');
  const bChanges = el('button', null, '업데이트 내역');
  bChanges.addEventListener('click', openChanges);
  const updResult = el('div', 'result', s.build ? `지금 버전: ${buildLabel(s.build)}` : '개발 실행: 업데이트하지 않습니다');
  const updRow = el('div', 'buttons');
  updRow.append(bUpdate, bChanges);
  const updAdvanced = el('details', 'advanced');
  updAdvanced.append(el('summary', null, '릴리스 경로'), upd);
  page.appendChild(card('업데이트', chanForm, chanNote, updChecks, updWhileNote, updAdvanced, lastLine, updRow, updResult));

  const registry = await registryCards();
  page.appendChild(serverCard(registry));
  // Filled once the server answers; 계정 관리 shows only when wa-account's list ran (a wa-admin member).
  const agent = agentCard(() => leave());
  page.appendChild(serverCard(agent.el));
  page.appendChild(advancedCard);
  const admin = adminCard((p.ssh || {}).host);
  let isAdmin = false;
  page.appendChild(admin.el);

  const files = el('div', 'buttons');
  const bConfig = el('button', null, '설정 폴더 열기');
  const bLogs = el('button', null, '로그 폴더 열기');
  files.append(bConfig, bLogs);
  page.appendChild(card('파일', files, more(`설정 파일: ${s.configFile}` + (s.configFile !== s.ownFile ? `\n저장하면 ${s.ownFile}에 씁니다(기존 런처 설정은 그대로 둡니다).` : ''))));

  // The bar for a changed connection: 다시 연결 saves everything and reconnects (the window reloads).
  const foot = el('div', 'page-foot');
  foot.hidden = true;
  const bSave = el('button', 'primary', '다시 연결');
  const bUndo = el('button', null, '되돌리기');
  const footMsg = el('span', 'result', '서버 접속을 바꿨습니다. 다시 연결해야 적용됩니다.');
  foot.append(bSave, bUndo, footMsg);
  // The cards in a centred body that flows into two columns on a wide window (style.css .settings-body).
  const body = el('div', 'settings-body');
  body.append(...[...page.children].filter((c) => c !== head));
  page.append(body, foot);
  const showMode = () => {
    const server = modeForm.value() === 'tmux';
    for (const c of serverCards) c.hidden = !server;
    optServer.disabled = !server;
    optServer.textContent = server ? UPDATE_CHANNELS.server : `${UPDATE_CHANNELS.server} · 작업 서버 방식에서만`;
    chanSel.value = server ? chosen : 'github';
    chanNote.textContent = !server ? 'SSH 세션 방식은 정식 버전만 받습니다.'
      : chanSel.value === 'server' ? '작업 서버에 올린 최신 버전을 받습니다.' : 'GitHub의 정식 버전을 받습니다.';
    updAdvanced.hidden = !server || chanSel.value !== 'server'; // the release path is the work server's
    admin.el.hidden = !server || !isAdmin;
    chanField.style.display = localHidden('server-update-channel') ? 'none' : ''; // local mode: GitHub only (update.channelOf)
    for (const c of localOff) c.hidden = true;
  };
  chanSel.addEventListener('change', () => { chosen = chanSel.value; showMode(); });
  showMode();
  showPage(page, 'settings');
  if (mode === 'tmux') agent.load();
  if (mode === 'tmux' && !localHidden('accounts')) {
    wa.accountsList().then((r) => {
      if (!r.admin) return;
      isAdmin = true;
      admin.show(r.accounts);
      showMode();
      (localHidden('account-requests') ? Promise.resolve({}) : wa.accountRequests()).then((q) => { if (q.admin) admin.showRequests(q.requests); }).catch(() => {}).finally(() => { if (focus === 'accounts') toAccounts(); });
    }).catch(() => {});
  }

  // Saved at once: one change at a time, the latest values winning (a change during a save saves again).
  const quickForms = [opts, compactChecks, memCard.el, term, chanForm, upd, updChecks];
  const quickValues = () => {
    const v = { ...Object.fromEntries(new FormData(term).entries()), ...Object.fromEntries(new FormData(upd).entries()),
      ...Object.fromEntries(new FormData(chanForm).entries()), ...Object.fromEntries(new FormData(compactForm).entries()), ...memCard.values() };
    for (const f of [opts, compactChecks, updChecks]) for (const box of f.querySelectorAll('input[type=checkbox]')) v[box.name] = box.checked;
    // The select shows 정식 while 사용 방식 says SSH (not applied yet); the choice made for the server mode is sent.
    v.updateChannel = chosen;
    if (mode !== 'tmux') delete v.updateChannel; // the running SSH-session mode keeps the saved choice
    return v;
  };
  let saving = false, again = false;
  const sayState = (text, cls = '') => { saved.textContent = text; saved.className = 'save-state ' + (cls || 'muted'); };
  async function quickSave() {
    if (saving) { again = true; return; }
    saving = true;
    sayState('저장하는 중…');
    try {
      const r = await wa.settingsQuick(quickValues());
      const n = r.ui.fontSize;
      if (n !== fontSize) { fontSize = n; for (const t of terms.values()) t.term.options.fontSize = n; fitAll(); }
      const sizeInput = term.querySelector('input[name=fontSize]');
      if (document.activeElement !== sizeInput) sizeInput.value = n;
      const th = compactForm.querySelector('input[name=compactThreshold]');
      if (document.activeElement !== th) th.value = r.ui.autoCompact.threshold;
      memCard.fill(r.ui.memGuard); // the stored (normalized) thresholds
      tools = r.tools;
      render();
      sayState(`저장됨 ${new Date().toLocaleTimeString(WA_LOCALE, { hour: '2-digit', minute: '2-digit', hour12: false })}`, 'ok');
    } catch (err) {
      sayState('저장하지 못했습니다: ' + errText(err), 'error');
    } finally {
      saving = false;
      if (again) { again = false; quickSave(); }
    }
  }
  // The connection's fields only mark the page; 다시 연결 saves them.
  const connParts = [modeForm, conn.el, paths];
  let connDirty = false;
  const markConn = () => { connDirty = true; foot.hidden = false; };
  page.addEventListener('change', (e) => {
    if (connParts.some((f) => f.contains(e.target))) { markConn(); return; }
    if (quickForms.some((f) => f.contains(e.target))) quickSave();
  });
  for (const f of connParts) f.addEventListener('input', markConn);
  modeForm.addEventListener('change', showMode);
  for (const f of quickForms) f.addEventListener('submit', (e) => { e.preventDefault(); quickSave(); });

  const close = pageCloser(page);
  const leave = async () => {
    if (connDirty && !(await askYes('바꾼 서버 접속을 적용하지 않고 닫을까요?\n적용하려면 [다시 연결]을 누르세요.', '그냥 닫기', '돌아가기'))) return;
    if (!connDirty && registry.unsaved() && !(await askYes('모니터링 서버·AI 계정에 저장되지 않은 변경이 있습니다.\n그대로 닫을까요?', '그냥 닫기', '돌아가기'))) return;
    close();
  };
  bClose.addEventListener('click', leave);
  page.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.defaultPrevented) leave(); });
  bUndo.addEventListener('click', () => { close(); openSettings(); });
  bConfig.addEventListener('click', () => wa.openFolder('config'));
  bLogs.addEventListener('click', () => wa.openFolder('logs'));
  bUpdate.addEventListener('click', async () => {
    bUpdate.disabled = true;
    updResult.textContent = '확인하는 중입니다…';
    try {
      const r = await wa.updateNow(false);
      if (r.lastCheck) lastLine.textContent = lastCheckText(r.lastCheck);
      if (r.state === 'installed') {
        updResult.textContent = '새 버전을 설치했습니다. ';
        const bRestart = el('button', 'primary', '지금 다시 시작');
        bRestart.addEventListener('click', () => wa.relaunch());
        updResult.appendChild(bRestart);
      } else {
        updResult.textContent = r.state === 'failed' ? updateFailure(r)
          : { none: '최신 버전입니다.', dev: '개발 실행에서는 업데이트하지 않습니다.', busy: '업데이트가 이미 진행 중입니다.' }[r.state] || r.error || r.state;
      }
    } finally { bUpdate.disabled = false; }
  });
  bSave.addEventListener('click', async () => {
    const v = { ...quickValues(), ...conn.values(), mode: modeForm.value(), ...Object.fromEntries(new FormData(paths).entries()) };
    if (mode !== 'tmux') v.updateChannel = chanSel.value;
    if (v.mode === 'tmux' && (!v.host || !v.user)) { footMsg.textContent = '서버 주소와 계정을 입력하세요.'; footMsg.className = 'result error'; return; }
    bSave.disabled = bUndo.disabled = true;
    conn.busy(true); // a password check runs before the save: no second test or registration meanwhile
    footMsg.textContent = v.password ? '비밀번호를 확인하고 다시 연결합니다…' : '다시 연결합니다…';
    footMsg.className = 'result busy';
    try {
      await wa.settingsSave(v); // the window reloads with the new settings
    } catch (err) {
      bSave.disabled = bUndo.disabled = false;
      conn.busy(false);
      footMsg.textContent = '연결하지 못했습니다: ' + errText(err);
      footMsg.className = 'result error';
    }
  });
  page.querySelector('input[name=host]').focus();
}

// --- files: drop, transfer status, the files page ---------------------------------------------------


// A server path as one shell word, for typing into a terminal.
function shellWord(p) {
  return /^[A-Za-z0-9._/@%+=:,-]+$/.test(p) ? p : "'" + p.replace(/'/g, "'\\''") + "'";
}

function remember(paths) {
  recent.unshift(...paths);
  recent.splice(20);
  const list = document.querySelector('.page.files .recent');
  if (list) renderRecent(list);
}

// The server terminal under a drop point, if any.
function termAt(node) {
  for (const [id, t] of terms) if (id !== 'setup' && id !== 'local' && !id.startsWith('ssh-') && t.el.classList.contains('shown') && t.el.contains(node)) return id;
  return null;
}

// Puts uploaded server paths where the user asked: pasted (bracketed, so vim or a pager does not take
// them as keys) into the terminal they were dropped on, but only if that terminal still shows the same
// window; otherwise they go to the clipboard.
function deliver(paths, termId, at) {
  if (!paths.length) return;
  remember(paths);
  if (termId && terms.has(termId) && same(at, tabOfTerm(termId))) {
    const t = terms.get(termId).term;
    t.paste(paths.map(shellWord).join(' ') + ' ');
    t.focus();
    return;
  }
  wa.writeClipboard(paths.join('\n'));
  flash(termId ? '그 사이 다른 창으로 옮겨서 경로를 클립보드에 복사했습니다' : '서버 경로를 클립보드에 복사했습니다', 'info');
}

const gb = (n) => (n / 1024 ** 3).toFixed(1) + ' GB';

// Uploads, then delivers the server paths. Big drops (a drive root, >10,000 files, >2 GB) ask first.
async function sendPaths(paths, termId) {
  if (!paths.length) return;
  const at = tabOfTerm(termId);
  try {
    let r = await wa.upload(paths);
    if (r.confirm) {
      const c = r.confirm;
      const what = (c.roots.length ? `드라이브 전체(${c.roots.join(', ')})를 포함합니다.\n` : '') + `파일 ${c.count.toLocaleString()}개, ${gb(c.bytes)}`;
      if (!await askYes(`보낼 양이 많습니다. 그래도 보낼까요?\n${what}`, '보내기')) return;
      r = await wa.upload(paths, true);
    }
    deliver(r.paths, termId, at);
    const notes = [...(r.failed || []).map((f) => `~/${f.dest} 실패: ${f.error}`), ...(r.skipped.length ? ['건너뛴 항목: ' + r.skipped.join(', ')] : [])];
    if (notes.length) flash(notes.join('\n'));
  } catch { /* the transfer box shows the error */ }
}

let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
document.addEventListener('dragenter', (e) => { if (!ready || mode !== 'tmux' || !hasFiles(e)) return; dragDepth++; $('drop').hidden = false; });
document.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('drop').hidden = true; });
document.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = ready && mode === 'tmux' ? 'copy' : 'none'; });
document.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('drop').hidden = true;
  if (!ready || mode !== 'tmux') return;
  const paths = [...e.dataTransfer.files].map((f) => wa.pathFor(f)).filter(Boolean);
  sendPaths(paths, termAt(e.target));
});

wa.onTransfer((s) => {
  const box = $('transfer');
  clearTimeout(box.timer);
  box.hidden = false;
  const verb = s.kind === 'upload' ? '보내는 중' : '받는 중';
  const pct = s.total ? Math.min(100, Math.round((s.done / s.total) * 100)) : 0;
  const label = el('div', 'label', s.finished ? (s.ok ? `${s.kind === 'upload' ? '보냈습니다' : '받았습니다'}: ${s.label}` : `실패: ${s.label}\n${s.error}`)
    : `${verb}: ${s.label}${s.total ? ` (${fmtSize(s.done)} / ${fmtSize(s.total)})` : ''}`);
  const bar = el('div', 'bar');
  const fill = el('div', 'fill');
  fill.style.width = (s.finished ? 100 : pct) + '%';
  bar.appendChild(fill);
  box.className = s.finished ? (s.ok ? 'ok' : 'error') : '';
  const parts = [label, bar];
  if (!s.finished) {
    const b = el('button', null, '취소');
    b.addEventListener('click', () => wa.cancelTransfer());
    parts.push(b);
  }
  box.replaceChildren(...parts);
  if (s.finished) box.timer = setTimeout(() => { box.hidden = true; }, s.ok ? 3000 : 8000);
});

function renderRecent(list) {
  list.replaceChildren(...(recent.length ? recent.map((p) => {
    const li = el('li');
    const b = el('button', null, '복사');
    b.addEventListener('click', () => { wa.writeClipboard(p); flash('경로를 복사했습니다', 'info'); });
    li.append(el('span', 'path', p), b);
    return li;
  }) : [el('li', 'muted', '이번 실행에서 보낸 파일이 여기에 나옵니다.')]));
}

async function openFiles() {
  if (sub.open.has('files')) { activateSub('files'); return; }
  const page = el('div', 'page files');
  const head = el('div', 'page-head');
  head.append(el('h1', null, '파일 주고받기'));
  page.appendChild(head);

  const zone = el('div', 'dropzone', `여기에 파일이나 폴더를 끌어다 놓으세요\n이미지는 ~/${folderNames.images}, 그 밖의 파일과 폴더는 ~/${folderNames.inbox}로 갑니다.\n터미널에 놓거나 터미널에서 ${keyLabel('V')}로 이미지를 붙이면 서버 경로를 입력줄에 넣습니다.`);
  const pickRow = el('div', 'buttons');
  const bFiles = el('button', null, '파일 선택');
  const bDirs = el('button', null, '폴더 선택');
  pickRow.append(bFiles, bDirs);
  const recentList = el('ul', 'recent');
  renderRecent(recentList);
  const sendCard = card('보내기', zone, pickRow, el('h3', null, '보낸 파일'), recentList);

  // Server folders: ~/outbox, ~/inbox and the shared folder (every account in the workshare group).
  const AREA_LABEL = { outbox: `~/${folderNames.outbox}`, inbox: `~/${folderNames.inbox}`, shared: `공유 폴더 ${folderNames.shared || '/srv/share'}` };
  if (localHidden('shared-folder')) delete AREA_LABEL.shared; // local mode: no team server, no shared folder
  let area = load('wa.filesArea', 'outbox');
  if (!AREA_LABEL[area]) area = 'outbox';
  const areaTabs = el('div', 'tabs');
  // Above the list: the folder's note, then at the right the shared folder's send buttons and 새로고침.
  const areaBar = el('div', 'buttons area-bar');
  const areaNote = el('div', 'muted area-note');
  const shareRow = el('span', 'area-share');
  const bShareFiles = iconButton('uploadFile', '공유 폴더로 파일 보내기');
  const bShareDirs = iconButton('uploadDir', '공유 폴더로 폴더 보내기');
  shareRow.append(bShareFiles, bShareDirs);
  const bRefresh = iconButton('refresh', '새로고침');
  areaBar.append(areaNote, shareRow, bRefresh);
  // 파일명 검색: hides the rows whose name lacks any of the words (case ignored); 받기, 삭제 and the header checkbox act on the shown rows only.
  const findRow = el('div', 'buttons find-row');
  const search = el('input', 'search');
  search.type = 'search';
  search.placeholder = `파일명 검색 (${keyLabel('F')})`;
  search.spellcheck = false;
  const findCount = el('span', 'muted');
  findRow.append(search, findCount);
  const tableWrap = el('div', 'outbox');
  // Under the list, one row: the receive folder with 변경 and 폴더 열기, then 받기 and 삭제.
  const getRow = el('div', 'buttons get-row');
  const dirText = el('span', 'path');
  const bDir = iconButton('folderEdit', '받을 폴더 변경');
  const bOpen = iconButton('folderOpen', '받을 폴더 열기');
  const bGet = iconButton('download', '선택한 파일 받기', 'primary');
  const bDel = iconButton('trash', '선택한 파일 삭제', 'danger');
  const result = el('span', 'result');
  getRow.append(el('span', 'muted', '받을 폴더'), dirText, bDir, bOpen, el('span', 'row-sep'), bGet, bDel);
  const serverCard = card('서버 파일', areaTabs, areaBar, findRow, tableWrap, getRow, result);
  serverCard.classList.add('server-files'); // its list takes the height left, so the buttons under it stay in view
  page.append(serverCard, sendCard);
  showPage(page, 'files');

  const close = pageCloser(page);
  page.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') { e.preventDefault(); search.focus(); search.select(); return; }
    if (e.key === 'Escape') close();
  });
  search.addEventListener('input', () => applyFind());
  search.addEventListener('keydown', (e) => { if (e.key === 'Escape' && search.value) { e.stopPropagation(); search.value = ''; applyFind(); } });
  bFiles.addEventListener('click', async () => sendPaths(await wa.pickUpload(false), null));
  bDirs.addEventListener('click', async () => sendPaths(await wa.pickUpload(true), null));
  bDir.addEventListener('click', async () => { dirText.textContent = await wa.pickReceiveDir(); });
  bOpen.addEventListener('click', () => wa.openReceiveDir());

  // Uploads into the shared folder (not the image/inbox split), then reloads the list.
  async function share(paths) {
    if (!paths.length) return;
    try {
      let r = await wa.upload(paths, false, 'shared');
      if (r.confirm && await askYes(`보낼 양이 많습니다. 그래도 보낼까요?\n파일 ${r.confirm.count.toLocaleString()}개, ${gb(r.confirm.bytes)}`, '보내기')) r = await wa.upload(paths, true, 'shared');
      if (r.confirm) return;
      remember(r.paths);
      if (r.skipped.length) flash('건너뛴 항목: ' + r.skipped.join(', '));
      if (area === 'shared') load_();
    } catch { /* the transfer box shows the error */ }
  }
  bShareFiles.addEventListener('click', async () => share(await wa.pickUpload(false)));
  bShareDirs.addEventListener('click', async () => share(await wa.pickUpload(true)));
  // A drop on the list while the shared folder is shown goes to the shared folder.
  tableWrap.addEventListener('drop', (e) => {
    if (area !== 'shared' || !hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepth = 0;
    $('drop').hidden = true;
    share([...e.dataTransfer.files].map((f) => wa.pathFor(f)).filter(Boolean));
  });

  function renderTabs() {
    areaTabs.replaceChildren(...Object.entries(AREA_LABEL).map(([key, label]) => {
      const b = el('button', key === area ? 'on' : '', label);
      b.addEventListener('click', () => { area = key; save('wa.filesArea', area); renderTabs(); load_(); });
      return b;
    }));
    shareRow.hidden = area !== 'shared';
    areaNote.textContent = area === 'shared'
      ? '이 서버의 workshare 그룹 계정이 함께 쓰는 폴더입니다. 누구나 받을 수 있고, 지우기는 자기가 올린 파일만 됩니다. 이 목록에 끌어다 놓아도 공유 폴더로 갑니다.'
      : area === 'inbox' ? '이 PC에서 보낸 파일과 폴더가 있는 곳입니다. 폴더는 목록에만 보이고 받기와 삭제는 파일만 됩니다.'
        : '서버 작업 결과(보고서 등)를 두는 곳입니다.';
    iconLabel(bDel, area === 'shared' ? '내 파일 삭제' : '선택한 파일 삭제');
  }

  // Shows the rows whose name holds every word of the search, and says how many of the list that is.
  function applyFind() {
    const table = tableWrap.querySelector('table');
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    tableWrap.querySelector('.find-none')?.remove();
    findCount.textContent = '';
    if (!table) return;
    const rows = [...table.querySelectorAll('tr[data-name]')];
    let shown = 0;
    for (const tr of rows) {
      const name = tr.dataset.name.toLowerCase();
      tr.hidden = !words.every((w) => name.includes(w));
      if (!tr.hidden) shown++;
    }
    if (!words.length) return;
    findCount.textContent = `${rows.length.toLocaleString()}개 중 ${shown.toLocaleString()}개`;
    if (!shown) tableWrap.appendChild(el('div', 'muted find-none', `'${search.value.trim()}'이(가) 들어간 파일이 없습니다.`));
  }

  let loading = false;
  async function load_() {
    const myArea = area;
    loading = true;
    tableWrap.replaceChildren(el('div', 'muted', '목록을 불러오는 중입니다…'));
    findCount.textContent = '';
    result.textContent = '';
    try {
      const r = await wa.outboxList(myArea);
      if (myArea !== area) return;
      dirText.textContent = r.dir;
      if (!r.files.length) { tableWrap.replaceChildren(el('div', 'muted', `${AREA_LABEL[myArea]}에 파일이 없습니다.`)); return; }
      const table = el('table');
      const all = el('input');
      all.type = 'checkbox';
      const headRow = el('tr');
      const th0 = el('th');
      th0.appendChild(all);
      headRow.append(th0, el('th', null, '이름'), ...(myArea === 'shared' ? [el('th', null, '올린 사람')] : []), el('th', 'num', '크기'), el('th', 'num', '시각'));
      table.appendChild(headRow);
      for (const f of r.files) {
        const tr = el('tr', f.dir ? 'dir' : '');
        tr.dataset.name = f.name;
        const box = el('input');
        box.type = 'checkbox';
        box.value = f.name;
        box.disabled = f.dir;
        const td0 = el('td');
        td0.appendChild(box);
        tr.append(td0, keepText(el('td', 'name', f.dir ? f.name + '/' : f.name)), ...(myArea === 'shared' ? [el('td', null, f.owner)] : []),
          el('td', 'num', f.dir ? '폴더' : fmtSize(f.size)), el('td', 'num', fmtTime(f.mtime)));
        if (!f.dir) tr.addEventListener('click', (e) => { if (e.target !== box) box.checked = !box.checked; });
        table.appendChild(tr);
      }
      all.addEventListener('change', () => { for (const b of table.querySelectorAll('tr:not([hidden]) td input:not(:disabled)')) b.checked = all.checked; });
      tableWrap.replaceChildren(table);
      applyFind();
    } catch (err) {
      if (myArea !== area) return;
      tableWrap.replaceChildren(el('div', 'result error', '목록을 받지 못했습니다: ' + errText(err)));
    } finally {
      if (myArea === area) loading = false;
    }
  }

  const checked = () => [...tableWrap.querySelectorAll('tr:not([hidden]) td input:checked')].map((b) => b.value);
  bRefresh.addEventListener('click', load_);
  bGet.addEventListener('click', async () => {
    const names = checked();
    if (!names.length) { result.textContent = '받을 파일을 고르세요.'; result.className = 'result error'; return; }
    bGet.disabled = true;
    result.textContent = '';
    try {
      let r = await wa.outboxGet(names, undefined, area);
      if (r.conflicts) {
        const shown = r.conflicts.slice(0, 5).join('\n') + (r.conflicts.length > 5 ? `\n… 외 ${r.conflicts.length - 5}개` : '');
        const overwrite = await askYes(`받을 폴더에 같은 이름의 파일이 ${r.conflicts.length}개 있습니다.\n${shown}`, '덮어쓰기', '그 파일은 건너뛰기');
        r = await wa.outboxGet(names, overwrite, area);
      }
      const extra = [r.skipped ? `건너뜀 ${r.skipped}개` : '', ...r.failed.map((f) => `${f.name}: ${f.error}`)].filter(Boolean);
      result.textContent = `${r.received}개를 받았습니다.` + (extra.length ? '\n' + extra.join('\n') : '');
      result.className = 'result ' + (r.failed.length ? 'error' : 'ok');
    } catch (err) {
      result.textContent = '받지 못했습니다: ' + errText(err);
      result.className = 'result error';
    } finally { bGet.disabled = false; }
  });
  bDel.addEventListener('click', async () => {
    const names = checked();
    if (!names.length) { result.textContent = '삭제할 파일을 고르세요.'; result.className = 'result error'; return; }
    const shown = names.slice(0, 8).join('\n') + (names.length > 8 ? `\n… 외 ${names.length - 8}개` : '');
    if (!await askYes(`서버 ${AREA_LABEL[area]}에서 ${names.length}개 파일을 지울까요? 되돌릴 수 없습니다.\n${shown}`, '지우기')) return;
    bDel.disabled = true;
    try {
      const r = await wa.outboxDelete(names, area);
      result.textContent = `${r.deleted}개를 지웠습니다.` + (r.failed.length ? `\n다른 사람이 올린 파일이라 지우지 못함: ${r.failed.join(', ')}` : '');
      result.className = 'result ' + (r.failed.length ? 'error' : 'ok');
      await load_();
    } catch (err) {
      result.textContent = '지우지 못했습니다: ' + errText(err);
      result.className = 'result error';
    } finally { bDel.disabled = false; }
  });
  renderTabs();
  load_();
  // Chosen again (its tab, the tool's row, the panel opened): the list is read again, unless a read is under way.
  sub.open.get('files').onActivate = () => { if (!loading) load_(); };
}

// 설정 > 터미널: a few lines of shell output and the 16 colours in a scheme, at the chosen font size.
function drawTermPreview(box, t, size) {
  const seg = (text, color, bold) => {
    const sp = el('span', null, text);
    if (color) sp.style.color = t[color];
    if (bold) sp.style.fontWeight = 'bold';
    return sp;
  };
  const prompt = () => [seg('user@work', 'brightGreen', true), seg(':'), seg('~/project', 'brightBlue', true), seg('$ ')];
  const lines = [
    [...prompt(), seg('ls')],
    [seg('app', 'brightBlue', true), seg('  '), seg('build.sh', 'brightGreen', true), seg('  README.md  '), seg('logs.tar.gz', 'brightRed', true), seg('  '), seg('latest', 'brightCyan', true)],
    [...prompt(), seg('git status -s')],
    [seg(' M ', 'red'), seg('app/main.js')],
    [seg('A  ', 'green'), seg('app/renderer/links.js')],
    [seg('?? ', 'red'), seg('notes.txt')],
    [seg('warning: ', 'yellow', true), seg('LF will be replaced by CRLF')],
    [seg('error: ', 'brightRed', true), seg('connection refused')],
    [seg('[INFO] ', 'cyan'), seg('server started on '), seg('http://localhost:3000', 'magenta')],
    [...prompt(), seg('█', 'cursor')],
  ];
  const names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
  const swatches = (bright) => {
    const row = el('div', 'tp-swatches');
    for (const n of names) {
      const key = bright ? 'bright' + n[0].toUpperCase() + n.slice(1) : n;
      const c = el('span');
      c.style.background = t[key];
      c.title = `${key} ${t[key]}`;
      row.appendChild(c);
    }
    return row;
  };
  box.style.background = t.background;
  box.style.color = t.foreground;
  box.style.fontFamily = TERM_FONT;
  box.style.fontSize = size + 'px';
  box.replaceChildren(...lines.map((l) => { const d = el('div', 'tp-line'); d.append(...l); return d; }), swatches(false), swatches(true));
  box.lastChild.previousSibling.style.marginTop = '8px';
}

// --- deployments: read-only view and runs ----------------------------------------------------------------

const ENV_LABEL = { development: '개발', production: '운영' };
const STATUS_LABEL = { success: '성공', failed: '실패', running: '진행 중', pending: '대기', manual: '실행 대기', created: '생성됨', skipped: '생략',
  canceled: '취소', blocked: '실행 대기', preparing: '준비 중', waiting_for_resource: '배포 순서 대기', scheduled: '예약' };

// Asks before a deployment. Production needs the project name typed in (like a GitLab delete).
// mr: the latest merged MR being deployed instead of the head (head = branch head, behind = later commits).
function confirmDeploy({ name, env, sha, ref, commits, plan, mr = null, head = sha, behind = null }) {
  const host = document.body;
  return new Promise((resolve) => {
    const prod = env === 'production';
    const back = el('div', 'modal-back');
    const box = el('div', 'modal' + (prod ? ' prod' : ''));
    box.append(el('h2', null, `${ENV_LABEL[env]} 배포`),
      el('p', null, `${name}의 ${ref} 브랜치를 ${ENV_LABEL[env]} 환경에 배포합니다.\n커밋 ${sha}` +
        (mr ? `\n마지막 MR !${mr.iid} ${mr.title}` : '') +
        (plan.length ? `\n작업: ${plan.join(' → ')}` : '') +
        (commits === null ? '' : `\n미배포 커밋 ${commits}개가 함께 반영됩니다.`) +
        '\n이미 실행 요청한 작업은 다시 보내지 않고, 실패한 작업은 자동으로 다시 실행하지 않습니다.'));
    // An older commit than the head leaves the later ones undeployed (a rollback for them).
    if (sha !== head) {
      box.appendChild(el('p', 'warn', `브랜치 최신 커밋(${head.slice(0, 12)})보다 이전 버전입니다.` +
        (behind === null ? ' 이후 커밋은 배포되지 않습니다.' : ` 이후 커밋 ${behind}개는 배포되지 않습니다.`)));
    }
    let input = null;
    if (prod) {
      box.appendChild(el('p', 'warn', `운영 배포입니다. 확인을 위해 프로젝트 이름(${name})을 입력하세요.`));
      input = el('input');
      input.spellcheck = false;
      input.placeholder = name;
      box.appendChild(input);
    }
    const buttons = el('div', 'buttons');
    const bOk = el('button', 'primary', prod ? '운영에 배포' : '배포');
    const bNo = el('button', null, '취소');
    buttons.append(bOk, bNo);
    box.appendChild(buttons);
    back.appendChild(box);
    host.appendChild(back);
    const done = (v) => { back.remove(); resolve(v); };
    if (input) {
      bOk.disabled = true;
      input.addEventListener('input', () => { bOk.disabled = input.value.trim() !== name; });
      input.focus();
    } else bNo.focus();
    bOk.addEventListener('click', () => done(true));
    bNo.addEventListener('click', () => done(false));
    back.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(false); } });
  });
}
const DEPLOYED = '현재 커밋은 이미 배포되어 있습니다.';

function badgeFor(r) {
  if (r.pending) return ['busy', r.pending.live ? '배포 중' : '확인 필요'];
  if (r.ready) return ['ok', '배포 가능'];
  if (r.query_failed) return ['error', '조회 실패'];
  if (r.unavailable) return ['off', '대상 아님'];
  if (r.problems.includes(DEPLOYED)) return ['off', '배포됨'];
  return ['wait', '대기'];
}

// The GitLab connection form (address and token, or the one an earlier deploy tool saved: status.legacy) of
// 배포 현황, also shown by GitLab에서 가져오기: one connection for both. connected() runs once it is made.
// -> the nodes to put in place.
function gitlabConnectForm(status, message, connected) {
  const form = el('form', 'grid');
  form.addEventListener('submit', (e) => e.preventDefault());
  form.append(field('GitLab 주소', 'url', status.url, 'https://git.example'), el('div'),
    field('개인 액세스 토큰 (권한: read_api와 read_repository, 또는 api)', 'token', '', 'glpat-…', 'password'));
  const keep = check('이 PC에 암호화 저장(다음부터 자동 연결)', 'remember', true);
  if (!status.canSave) keep.hidden = true;
  const buttons = el('div', 'buttons');
  const bGo = el('button', 'primary', '연결');
  buttons.appendChild(bGo);
  let bLegacy = null;
  if (status.legacy) { bLegacy = el('button', null, `${status.legacy.name} 설정 가져오기`); buttons.appendChild(bLegacy); }
  const result = el('div', 'result' + (message ? ' error' : ''), message || '');
  const busy = (on) => { bGo.disabled = on; if (bLegacy) bLegacy.disabled = on; };
  const done = async (p) => {
    busy(true);
    result.className = 'result busy';
    result.textContent = '연결하는 중입니다…';
    try {
      const r = await p;
      if (r && r.saved === false) flash('GitLab에 연결했지만 토큰을 저장하지 못했습니다. 다음 실행 때 다시 입력해야 합니다.', 'error');
      connected();
    } catch (err) { result.className = 'result error'; result.textContent = errText(err); } finally { busy(false); }
  };
  bGo.addEventListener('click', () => {
    const v = Object.fromEntries(new FormData(form).entries());
    done(wa.deployConnect(v.url, v.token, keep.querySelector('input').checked));
  });
  if (bLegacy) bLegacy.addEventListener('click', () => done(wa.deployImportLegacy()));
  return [form, keep, buttons, result];
}

async function openDeploy() {
  if (sub.open.has('deploy')) { activateSub('deploy'); return; }
  const page = el('div', 'page deploy');
  const head = el('div', 'page-head');
  const envSeg = el('div', 'seg');
  const who = el('span', 'muted who');
  const bConn = el('button', null, '연결 바꾸기');
  const bClose = el('button', null, '닫기');
  const bOverview = el('button', null, '전체 배포 현황');
  const bRunners = el('button', null, 'Runner');
  bRunners.title = '선택한 프로젝트의 Runner 현황';
  const bHosts = el('button', null, '운영 호스트');
  bHosts.title = '프로젝트별 실제 운영 배포 대상(운영 CI 변수)과 저장소 기본값 (읽기 전용)';
  const right = el('div', 'head-right');
  right.append(who, bOverview, bRunners, bHosts, bConn, bClose);
  head.append(el('h1', null, '배포 현황'), envSeg, right);
  page.appendChild(head);
  const body = el('div', 'deploy-body');
  page.appendChild(body);
  showPage(page, 'deploy');

  let env = load('wa.deployEnv', 'development');
  let selected = load('wa.deployProject', null);
  let rows = [];
  let timer = null;
  let gen = 0; // bumps on environment or view change: answers for the old one are dropped
  let view = null; // null: the project list; 'overview' | 'runners': a read-only view in its place
  const close = pageCloser(page, () => clearInterval(timer));
  bClose.addEventListener('click', close);
  page.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

  for (const key of ['development', 'production']) {
    const b = el('button', key === env ? 'on' : '', ENV_LABEL[key]);
    b.addEventListener('click', () => {
      if (env === key) return;
      env = key;
      save('wa.deployEnv', env);
      gen++;
      rows = [];
      for (const x of envSeg.children) x.classList.toggle('on', x === b);
      switchView(view);
    });
    envSeg.appendChild(b);
  }

  // Not connected: GitLab address and token (or the one an earlier deploy tool saved, status.legacy).
  function showConnect(status, message) {
    clearInterval(timer);
    view = null;
    bOverview.classList.remove('on');
    bRunners.classList.remove('on');
    bHosts.classList.remove('on');
    who.textContent = '';
    body.replaceChildren(card('GitLab 연결', el('p', 'muted', '배포 정보는 GitLab API로 조회합니다. 조회만 하고 배포를 실행하지는 않습니다.'),
      ...gitlabConnectForm(status, message, showView)));
  }

  const list = el('ul', 'deploy-list');
  const summary = el('div', 'muted summary');
  const detailBox = el('div', 'deploy-detail');

  async function showView() {
    const myGen = gen;
    const status = await wa.deployStatus();
    if (myGen !== gen) return; // another view was opened meanwhile
    if (!status.connected) { showConnect(status, status.error); return; }
    who.textContent = `${status.user} · ${status.url.replace(/^https:\/\//, '')}`;
    const left = el('div', 'deploy-left');
    left.append(summary, list);
    body.replaceChildren(left, detailBox);
    summary.textContent = '프로젝트를 조회하는 중입니다…';
    list.replaceChildren();
    detailBox.replaceChildren(el('div', 'muted pad', '왼쪽에서 프로젝트를 고르세요.'));
    clearInterval(timer);
    await refresh();
    if (myGen !== gen) return;
    timer = setInterval(() => { if (document.body.contains(page)) refresh(); else clearInterval(timer); }, 5000);
  }

  let refreshing = false;
  async function refresh() {
    if (refreshing || view) return;
    refreshing = true;
    const myGen = gen;
    try {
      const r = await wa.deployAvailability(env);
      if (myGen !== gen) return;
      rows = r;
      renderList();
      const two = (n) => String(n).padStart(2, '0');
      const t = new Date();
      const failed = rows.filter((x) => x.query_failed).length;
      summary.textContent = `${ENV_LABEL[env]} 배포 가능 ${rows.filter((x) => x.ready).length}개 / 전체 ${rows.length}개` +
        (failed ? ` · 조회 실패 ${failed}개` : '') + ` · ${two(t.getHours())}:${two(t.getMinutes())}:${two(t.getSeconds())} 확인 · 5초마다 갱신`;
      if (selected && rows.some((x) => x.name === selected)) await renderDetail(myGen);
    } catch (err) {
      if (myGen !== gen) return;
      if (/GitLab에 연결되어 있지 않습니다|HTTP 401/.test(errText(err))) { showConnect(await wa.deployStatus(), errText(err)); return; }
      summary.textContent = '조회하지 못했습니다: ' + errText(err);
    } finally { refreshing = false; }
  }

  function renderList() {
    const sorted = [...rows].sort((a, b) => (b.ready - a.ready) || a.name.localeCompare(b.name));
    list.replaceChildren(...sorted.map((r) => {
      const [cls, text] = badgeFor(r);
      const li = el('li', r.name === selected ? 'active' : '');
      li.append(keepText(el('span', 'name', r.name)), el('span', 'pill ' + cls, text));
      li.title = r.problems.join('\n');
      li.addEventListener('click', () => {
        selected = r.name;
        save('wa.deployProject', selected);
        renderList();
        detailBox.replaceChildren(el('div', 'muted pad', '조회하는 중입니다…'));
        renderDetail(gen);
      });
      return li;
    }));
  }

  let tab = 'changes';
  async function renderDetail(myGen) {
    const name = selected;
    let d;
    try { d = await wa.deployDetail(name, env); } catch (err) {
      if (myGen === gen && name === selected) detailBox.replaceChildren(el('div', 'result error pad', errText(err)));
      return;
    }
    if (myGen !== gen || name !== selected) return;
    const c = d.current;
    const metrics = el('div', 'metrics');
    const metric = (label, value, sub) => { const m = el('div', 'metric'); m.append(el('div', 'label', label), el('div', 'value', value), el('div', 'sub', sub)); return m; };
    const checkCls = d.ready ? 'ok' : d.check === '검증 실패' ? 'error' : d.check === '이미 배포됨' ? 'off' : 'wait';
    metrics.append(
      metric('현재 배포', c.last_deployment ? c.last_deployment.sha.slice(0, 12) : '없음', `${ENV_LABEL[env]} 환경 마지막 성공`),
      metric('배포할 버전', c.sha.slice(0, 12), `${c.ref} · ${ENV_LABEL[env]} 환경`),
      metric('검증', d.check, c.pipeline ? `파이프라인 #${c.pipeline.id}` : '파이프라인 없음'),
    );
    metrics.lastChild.querySelector('.value').className = 'value ' + checkCls;
    const notice = el('div', 'notice ' + (d.ready ? 'ok' : 'wait'), d.notice + '\n' + d.note);
    const tabs = el('div', 'tabs');
    const panel = el('div', 'tab-panel');
    const tabBtn = (key, text) => {
      const b = el('button', tab === key ? 'on' : '', text);
      b.addEventListener('click', () => { tab = key; for (const x of tabs.children) x.classList.toggle('on', x === b); fill(); });
      return b;
    };
    tabs.append(tabBtn('changes', `미배포 변경 ${d.changes.baseline_missing ? '—' : d.changes.commits.length}`), tabBtn('jobs', `파이프라인 상태 ${d.jobs.length}`),
      tabBtn('history', '배포 이력'));
    const table = (headers, rowsData, url) => {
      const t = el('table');
      const h = el('tr');
      for (const x of headers) h.appendChild(el('th', null, x));
      t.appendChild(h);
      for (const r of rowsData) {
        const tr = el('tr');
        r.cells.forEach((v, k) => tr.appendChild(el('td', r.cls && k === r.clsAt ? r.cls : null, v)));
        if (url(r)) { tr.title = '두 번 클릭하면 GitLab에서 엽니다'; tr.addEventListener('dblclick', () => wa.openUrl(url(r))); }
        t.appendChild(tr);
      }
      return t;
    };
    const fill = () => {
      if (tab === 'changes') {
        panel.replaceChildren(d.changes.commits.length
          ? table(['커밋', '제목', '작성자', '시각'], d.changes.commits.map((x) => ({ cells: [x.id.slice(0, 10), x.title, x.author_name, localTime(x.committed_date)], url: x.web_url })), (r) => r.url)
          : el('div', 'muted pad', d.note));
      } else if (tab === 'jobs') {
        panel.replaceChildren(d.jobs.length
          ? table(['단계', '작업', '상태', 'ID'], d.jobs.map((j) => ({ cells: [j.stage, j.name, j.label, String(j.id)], cls: 'st-' + j.status, clsAt: 2, url: j.web_url })), (r) => r.url)
          : el('div', 'muted pad', '파이프라인 작업이 없습니다.'));
      } else {
        panel.replaceChildren(el('div', 'muted pad', '불러오는 중입니다…'));
        wa.deployHistory().then((h) => {
          if (tab !== 'history') return;
          const STATE = { running: '진행 중·확인 필요', success: '성공', failed: '실패' };
          panel.replaceChildren(h.length
            ? table(['프로젝트', '환경', '커밋', '결과', '시작', '내용'], h.map((x) => ({
              cells: [x.project, ENV_LABEL[x.environment] || x.environment, x.sha || '', STATE[x.state] || x.state,
                localTime(x.started_at), x.detail || ''],
              cls: 'st-' + (x.state === 'running' ? 'manual' : x.state), clsAt: 3, url: x.pipeline_url })), (r) => r.url)
            : el('div', 'muted pad', 'work-all에서 실행한 배포가 아직 없습니다.'));
        });
      }
    };
    fill();

    // Deploying: enabled only when every check passes (the rules lib/deploy.js keeps) and nothing is
    // pending for this project; production asks for the project name.
    const foot = el('div', 'buttons');
    const bDeploy = el('button', 'primary', '선택한 버전 배포');
    const live = runs.get(name) || d.run;
    const running = live && !live.done;
    bDeploy.disabled = !d.ready || running;
    bDeploy.title = d.ready ? `${c.sha.slice(0, 12)}을 ${ENV_LABEL[env]}에 배포합니다` : d.problems.join('\n');
    bDeploy.addEventListener('click', async () => {
      // What was shown when the button was pressed is what gets deployed (not a later refresh's values).
      const at = { name, env, sha: c.sha, ref: c.ref, plan: d.plan || [], commits: d.changes.baseline_missing ? null : d.changes.commits.length };
      const ok = await confirmDeploy(at);
      if (!ok) return;
      bDeploy.disabled = true;
      try { runs.set(at.name, await wa.deployRun(at.name, at.env, at.sha)); renderRun(); } catch (err) { flash('배포를 시작하지 못했습니다: ' + errText(err)); bDeploy.disabled = false; }
    });
    foot.appendChild(bDeploy);
    // 마지막 MR 배포: the latest merged MR's commit, checked with the same rules.
    const m = d.last_mr;
    const bMr = el('button', null, '마지막 MR 배포');
    bMr.disabled = !d.last_mr_ready || running;
    bMr.title = [m ? `!${m.iid} ${m.title} · ${String(m.sha || '').slice(0, 12)}` : '', ...(d.last_mr_ready ? [] : d.last_mr_problems)].filter(Boolean).join('\n');
    bMr.addEventListener('click', async () => {
      const at = { name, env, sha: m.sha, ref: c.ref, plan: d.last_mr_plan || [], commits: m.sha === c.sha && !d.changes.baseline_missing ? d.changes.commits.length : null, mr: m, head: m.head_sha, behind: m.behind };
      const ok = await confirmDeploy(at);
      if (!ok) return;
      bMr.disabled = true;
      try { runs.set(at.name, await wa.deployRun(at.name, at.env, at.sha, { target: 'last_mr', mrIid: m.iid, headSha: m.head_sha })); renderRun(); } catch (err) { flash('배포를 시작하지 못했습니다: ' + errText(err)); bMr.disabled = false; }
    });
    foot.appendChild(bMr);
    if (d.pending && d.pending.source === 'work-all' && d.pending.environment === env && !running) {
      const bResume = el('button', null, '배포 이어보기');
      bResume.title = '진행 중이거나 결과 확인이 필요한 배포를 GitLab에서 다시 확인하고, 이어서 감시합니다. 이미 실행 요청한 작업은 다시 보내지 않습니다.';
      bResume.addEventListener('click', async () => {
        bResume.disabled = true;
        try { runs.set(name, await wa.deployResume(name, env)); renderRun(); } catch (err) { flash('이어보지 못했습니다: ' + errText(err)); bResume.disabled = false; }
      });
      foot.appendChild(bResume);
    }
    const runBox = el('div', 'run-box');
    runBox.dataset.name = name;
    detailBox.replaceChildren(el('h2', null, `${name} · ${ENV_LABEL[env]}`), metrics, notice, runBox, tabs, panel, foot);
    renderRun();
  }

  // The selected project's running or last deployment from this app: jobs as they move.
  const runs = new Map();
  function renderRun() {
    const box = detailBox.querySelector('.run-box');
    if (!box) return;
    const run = runs.get(box.dataset.name);
    if (!run || run.env !== env) { box.replaceChildren(); box.hidden = true; return; }
    box.hidden = false;
    const head = run.done
      ? (run.state === 'success' ? `배포 완료 · ${String(run.sha || '').slice(0, 12)}` : `배포 중단 · ${run.error}`)
      : `${run.kind === 'resume' ? '배포 이어보기' : '배포 중'} · ${run.mr_iid ? `MR !${run.mr_iid} · ` : ''}${String(run.sha || '').slice(0, 12)}${run.pipeline_id ? ` · 파이프라인 #${run.pipeline_id}` : ''}`;
    const list = el('ul', 'run-jobs');
    for (const j of run.jobs || []) {
      const li = el('li', 'st-' + j.status);
      li.append(keepText(el('span', 'name', j.name)), el('span', 'pill', STATUS_LABEL[j.status] || j.status));
      if (j.web_url) { li.title = '두 번 클릭하면 GitLab에서 엽니다'; li.addEventListener('dblclick', () => wa.openUrl(j.web_url)); }
      list.appendChild(li);
    }
    box.className = 'run-box ' + (run.done ? (run.state === 'success' ? 'ok' : 'error') : 'busy');
    box.replaceChildren(el('div', 'run-head', head), ...(run.jobs && run.jobs.length ? [list] : [el('div', 'muted', run.done ? '' : '파이프라인을 준비하는 중입니다…')]));
  }
  wa.onDeployProgress((run) => {
    if (!document.body.contains(page)) return; // a closed deployments tab
    runs.set(run.name, run);
    if (run.name === selected) renderRun();
    if (run.done) { const r = rows.find((x) => x.name === run.name); if (r) refresh(); }
  });
  wa.deployRuns().then((list) => { for (const x of list) runs.set(x.name, x); renderRun(); });

  // 전체 배포 현황 and Runner: read-only views shown in place of the project list,
  // refreshed every 5 s while open; the list's own refresh pauses meanwhile.
  function switchView(next) {
    view = next;
    gen++;
    clearInterval(timer);
    bOverview.classList.toggle('on', next === 'overview');
    bRunners.classList.toggle('on', next === 'runners');
    bHosts.classList.toggle('on', next === 'hosts');
    if (next === 'overview') showOverview(); else if (next === 'runners') showRunners();
    else if (next === 'hosts') { const myGen = gen; opHostsView(body, { back: () => switchView(null), alive: () => myGen === gen && document.body.contains(page), notConnected, reconnect: async (err) => showConnect(await wa.deployStatus(), errText(err)) }); } else showView();
  }
  bOverview.addEventListener('click', () => switchView('overview'));
  bRunners.addEventListener('click', () => switchView('runners'));
  bHosts.addEventListener('click', () => switchView('hosts'));

  const hms = () => new Date().toTimeString().slice(0, 8);
  const notConnected = (err) => /GitLab에 연결되어 있지 않습니다|HTTP 401/.test(errText(err));
  const gridTable = (headers, items, decorate) => {
    const t = el('table');
    const h = el('tr');
    for (const x of headers) h.appendChild(el('th', null, x));
    t.appendChild(h);
    items.forEach((cells, i) => {
      const tr = el('tr');
      for (const v of cells) tr.appendChild(el('td', null, String(v)));
      if (decorate) decorate(tr, i);
      t.appendChild(tr);
    });
    return t;
  };
  function subFrame(title, summaryText, noteText) {
    const box = el('div', 'deploy-sub');
    const top = el('div', 'sub-head');
    const bBack = el('button', null, '← 프로젝트 목록');
    bBack.addEventListener('click', () => switchView(null));
    top.append(el('h2', null, title), bBack);
    const summary = el('div', 'sub-summary', summaryText);
    const note = el('div', 'muted sub-note', noteText);
    const wrap = el('div', 'sub-table');
    box.append(top, summary);
    body.replaceChildren(box);
    return { box, summary, note, wrap };
  }
  // load() now and every 5 s while this view stays open; overlapping or stale ticks are skipped.
  function every5s(load) {
    const myGen = gen;
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try { await load(myGen); } finally { busy = false; }
    };
    tick();
    const id = setInterval(() => { if (myGen !== gen || !document.body.contains(page)) clearInterval(id); else tick(); }, 5000);
    timer = id;
  }

  function showOverview() {
    const { box, summary, note, wrap } = subFrame('전체 프로젝트 배포 현황', `${ENV_LABEL[env]} · 전체 배포 현황 · 조회 대기`,
      '최근 병합 MR이 마지막 성공 배포에 포함되는지 확인합니다. 미병합 MR은 별도 표시합니다. 5초마다 갱신합니다.');
    const filter = check('미배포·확인 필요만', 'pending-only', false);
    const controls = el('div', 'sub-controls');
    controls.appendChild(filter);
    const actions = el('div', 'buttons');
    const bMr = el('button', null, '최근 병합 MR 보기 ↗');
    const bOpen = el('button', null, '미병합 MR 보기 ↗');
    const bJob = el('button', null, '최근 배포 작업 보기 ↗');
    const bProject = el('button', null, '선택 프로젝트 보기');
    actions.append(bMr, bOpen, bJob, bProject);
    box.append(controls, wrap, note, actions);
    let data = null; // { rows, at } of this environment
    let picked = null;
    const pickedRow = () => (data && data.rows.find((r) => r.name === picked)) || null;
    const openOf = (key) => { const r = pickedRow(); const url = r && (r[key] || {}).web_url; if (url) wa.openUrl(url); };
    bMr.addEventListener('click', () => openOf('mr'));
    bOpen.addEventListener('click', () => openOf('open_mr'));
    bJob.addEventListener('click', () => openOf('last_attempt'));
    bProject.addEventListener('click', () => {
      const r = pickedRow();
      if (!r) return;
      selected = r.name;
      save('wa.deployProject', selected);
      switchView(null);
    });
    const showPicked = () => {
      const r = pickedRow();
      if (r) note.textContent = r.detail + (r.open_mr ? ' · 미병합 MR: ' + r.open_mr.title : '') + ' · GitLab 성공 배포 이력과 커밋 포함 관계 기준 · 5초마다 갱신';
    };
    function render() {
      const rows = data ? data.rows : [];
      const n = (state) => rows.filter((r) => r.state === state).length;
      summary.textContent = `${ENV_LABEL[env]} · 전체 ${rows.length}개 · 배포 포함 ${n('deployed')} · 미배포 ${n('not_deployed')}` +
        ` · 이력 없음 ${n('no_history')} · 확인 필요 ${n('unknown')} · 병합 MR 없음 ${n('no_mr')} · 대상 아님 ${n('not_target')}` +
        (data ? ` · ${data.at} 확인` : ' · 조회 대기');
      const only = filter.querySelector('input').checked;
      const shown = rows.filter((r) => !(only && (r.state === 'deployed' || r.state === 'not_target')));
      wrap.replaceChildren(gridTable(['프로젝트', '최근 병합 MR', '최근 미병합 MR', 'MR 배포 포함 여부', '최근 배포 작업', '마지막 성공 SHA',
        '최근 병합 MR 제목', '성공 배포 시각', 'MR 병합 시각', '현재 브랜치 SHA'], shown.map((r) => {
        const mr = r.mr || {};
        const ok = r.last_success || {};
        const attempt = r.last_attempt || {};
        return [r.name, r.mr ? `!${mr.iid}` : '—', r.open_mr ? `!${r.open_mr.iid} (미병합)` : '—', r.label,
          STATUS_LABEL[attempt.status] || attempt.status || '이력 없음', (ok.sha || '').slice(0, 12) || '—', mr.title || '—',
          localTime(ok.updated_at || ok.created_at), localTime(mr.merged_at), (r.head || '').slice(0, 12) || '—'];
      }), (tr, i) => {
        const r = shown[i];
        tr.className = 'ov-' + r.state + (r.name === picked ? ' sel' : '');
        tr.title = '두 번 클릭하면 최근 병합 MR을 GitLab에서 엽니다';
        tr.addEventListener('click', () => {
          picked = r.name;
          for (const x of tr.parentNode.children) x.classList.toggle('sel', x === tr);
          showPicked();
        });
        tr.addEventListener('dblclick', () => { if (r.mr && r.mr.web_url) wa.openUrl(r.mr.web_url); });
      }));
      showPicked();
    }
    filter.querySelector('input').addEventListener('change', render);
    render();
    every5s(async (myGen) => {
      const asked = env;
      let rows;
      try { rows = await wa.deployOverview(asked); } catch (err) {
        if (myGen !== gen || asked !== env) return;
        if (notConnected(err)) { showConnect(await wa.deployStatus(), errText(err)); return; }
        data = null;
        render();
        summary.textContent = '전체 배포 현황 조회 실패 · 다음 5초 주기에 다시 확인합니다.';
        note.textContent = errText(err);
        return;
      }
      if (myGen !== gen || asked !== env) return; // answer for another environment or a closed view
      data = { rows, at: hms() };
      render();
    });
  }

  function showRunners() {
    const name = selected;
    const { box, summary, note, wrap } = subFrame('프로젝트 Runner 현황', name ? `${name} · Runner 조회 대기` : 'Runner를 볼 프로젝트를 목록에서 먼저 고르세요.',
      '5초마다 갱신 · 작업 태그와 보호 브랜치 조건에 맞는 Runner가 작업을 처리합니다.');
    box.append(note, wrap);
    if (!name) return;
    every5s(async (myGen) => {
      let r;
      try { r = await wa.deployRunners(name); } catch (err) {
        if (myGen !== gen) return;
        if (notConnected(err)) { showConnect(await wa.deployStatus(), errText(err)); return; }
        wrap.replaceChildren();
        summary.textContent = `${name} · Runner 조회 실패`;
        note.textContent = errText(err) + ' · 다음 5초 주기에 다시 조회합니다.';
        return;
      }
      if (myGen !== gen) return;
      const online = r.runners.filter((x) => x.online === true && !x.paused).length;
      summary.textContent = `${name} · 온라인·활성 ${online}개 / 전체 ${r.runners.length}개`;
      note.textContent = `${hms()} 확인 · 5초마다 갱신 · 실행 작업 수는 이 프로젝트 기준입니다.` +
        (r.jobs_error ? ' 작업 조회 권한이 없습니다.' : '') + ' 배포 배정은 태그·보호 브랜치 조건을 따릅니다.';
      // Unknown stays unknown: a missing permission never reads as 0 jobs or offline.
      wrap.replaceChildren(gridTable(['Runner', '연결 상태', '일시정지', '작업 상태', '태그', '브랜치 제한', '이 프로젝트 실행 작업'], r.runners.map((x) => [
        x.description || `Runner #${x.id}`,
        x.online === true ? '온라인' : x.online === false ? '오프라인' : '확인 불가',
        x.paused ? '예' : '아니오',
        ({ active: '실행 중', idle: '대기' })[x.job_execution_status] || '확인 불가',
        x.details_unavailable ? '조회 권한 없음' : (x.tag_list || []).join(', ') || '태그 없음',
        x.details_unavailable ? '확인 불가' : x.access_level === 'ref_protected' ? '보호 브랜치만' : '일반',
        x.project_jobs === null || x.project_jobs === undefined ? '확인 불가' : x.project_jobs,
      ])));
    });
  }

  bConn.addEventListener('click', async () => {
    clearInterval(timer);
    await wa.deployDisconnect();
    showConnect(await wa.deployStatus());
  });
  showView();
}

// --- update button ----------------------------------------------------------------------------------

const UPDATE_CHANNELS = { github: '정식 (GitHub)', server: '개발 (작업 서버)' };
const UPDATE_STAGES = { manifest: '확인', download: '받기', verify: '검증', install: '설치' };
// A failed update (lib/update.js): the stage it stopped in and what to do.
const updateFailure = (r) => `업데이트 실패 (${UPDATE_STAGES[r.stage] || '확인'} 단계): ${r.error || r.state}`;
// 설정 > 업데이트's line about the last check of this run (main.js lastCheck).
function lastCheckText(c) {
  if (!c) return '마지막 확인: 이번 실행에서는 아직 없습니다';
  const what = c.state === 'failed' ? updateFailure(c)
    : { none: `최신 버전입니다${c.build ? ` (채널의 build ${c.build})` : ''}`, available: `새 버전 build ${c.build}이 있습니다`, installed: `build ${c.build}을 설치했습니다` }[c.state] || c.error || c.state;
  return `마지막 확인: ${localTime(c.at)} · ${UPDATE_CHANNELS[c.channel] || c.channel} · ${what}`;
}

// 업데이트 내역: the plain-Korean notes (lib/changes.js, release-notes.json), newest first, under a heading per
// day: 새 기능 / 고친 점 / 좋아진 점, the note's line and, when it has one, its longer words below.
const CHANGE_KINDS = { 기능: ['새 기능', 'feat'], 수정: ['고친 점', 'fix'], 개선: ['좋아진 점', 'perf'] };
// A build number (its UTC time, yyyyMMddHHmmss) as this PC's date and time: '11월 27일 00:46'.
function buildLabel(build) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(build || ''));
  if (!m) return '';
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
  return `${d.getMonth() + 1}월 ${d.getDate()}일 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function showChanges(title, items, lead, tail) {
  const { box, close } = modalBox(title);
  box.classList.add('changes');
  if (lead) box.appendChild(el('p', 'muted change-lead', lead));
  const list = el('ul', 'change-list');
  if (!items.length) list.appendChild(el('li', 'muted', '보여 줄 변경 내역이 없습니다.'));
  let day = '';
  for (const c of items) {
    const d = new Date(c.at);
    const label = `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일`;
    if (label !== day) { day = label; list.appendChild(el('li', 'change-day', label)); }
    const [kindText, kindClass] = CHANGE_KINDS[c.kind] || [c.kind, 'perf'];
    const li = el('li');
    const head = el('div', 'change-head');
    head.append(el('span', 'change-kind kind-' + kindClass, kindText), keepText(el('span', 'change-title', c.title)));
    li.appendChild(head);
    if (c.more) li.appendChild(el('div', 'change-more', c.more));
    list.appendChild(li);
  }
  const row = el('div', 'buttons');
  const ok = el('button', 'primary', '닫기');
  ok.addEventListener('click', close);
  if (tail) row.appendChild(el('span', 'muted change-tail', tail));
  row.appendChild(ok);
  box.append(list, row);
  ok.focus();
}
async function openChanges() {
  try {
    const r = await wa.updateChanges();
    if (!r.build) { flash('개발 실행에는 업데이트 내역이 없습니다', 'info'); return; }
    showChanges('업데이트 내역', r.items, `지금 쓰는 버전: ${buildLabel(r.build)} 버전 (build ${r.build})`);
  } catch (err) { flash('업데이트 내역을 읽지 못했습니다: ' + errText(err)); }
}

// Always shown: '업데이트 확인' asks the server now; with a newer build it becomes '업데이트 · build N',
// which installs it and restarts.
function setupUpdateButton() {
  const v = $('version'), icon = $('update-icon'), label = $('update-label');
  let target = null, busy = false;
  const idle = () => {
    busy = false;
    icon.hidden = !target;
    icon.disabled = false;
    icon.classList.remove('busy');
    icon.title = target ? `새 버전 build ${target} · 눌러서 업데이트` : '';
    label.textContent = '';
  };
  const showFor = (next) => { target = next; if (!busy) idle(); };
  const working = (text) => { busy = true; icon.disabled = true; icon.classList.add('busy'); label.textContent = text; icon.title = text; };
  v.title = '눌러서 새 버전이 있는지 지금 확인합니다 · 오른쪽 클릭: 업데이트 내역';
  v.addEventListener('contextmenu', (e) => { e.preventDefault(); showMenu(e, [{ label: '업데이트 내역', run: openChanges }, { label: '새 버전 확인', run: check }]); });
  wa.onUpdateAvailable(showFor);
  wa.updateStatus().then((s) => showFor(s.available));
  wa.onAutoUpdatePrompt(autoUpdatePrompt);
  wa.onAutoUpdateClose(closeAutoBox);
  wa.onUpdateProgress((p) => {
    if (busy) working(p.step === 'download' ? `받는 중 ${Math.round((p.n / (p.total || 1)) * 100)}%` : p.step === 'install' ? '설치 중' : '확인 중');
  });
  const check = async () => {
    if (busy) return;
    busy = true;
    label.textContent = '확인 중';
    try {
      const s = await wa.updateCheck();
      if (s.error) flash(s.stage ? updateFailure(s) : '업데이트를 확인하지 못했습니다: ' + s.error);
      else if (s.note) flash(s.note);
      else if (!s.available) flash(`최신 버전입니다 (build ${s.build})`, 'info');
      busy = false;
      showFor(s.available);
    } catch (err) { flash('업데이트를 확인하지 못했습니다: ' + errText(err)); idle(); }
  };
  v.addEventListener('click', check);
  icon.addEventListener('click', async () => {
    if (busy || !target) return;
    working('받는 중');
    try {
      const r = await wa.updateNow(true);
      if (r.state === 'installed' && r.selected) { working('다시 시작합니다…'); return; }
      if (r.state === 'none') { target = null; idle(); flash('이미 최신 버전입니다', 'info'); return; }
      flash(r.state === 'failed' ? updateFailure(r) : r.error || { busy: '업데이트가 이미 진행 중입니다' }[r.state] || `업데이트하지 못했습니다: ${r.state}`);
      idle();
    } catch (err) {
      flash('업데이트하지 못했습니다: ' + errText(err));
      idle();
    }
  });
}

// --- notepad: a panel on the right, one note shared by all projects and one per project ---------------

const notes = { key: null, saveTimer: null, dirty: false };

function noteKeys() {
  const p = current && current.kind === 'window' ? projectOf(current.session) : null;
  return [{ key: '_common', label: '공통' }, ...(p ? [{ key: p.key, label: p.name }] : [])];
}

async function flushNote() {
  clearTimeout(notes.saveTimer);
  if (!notes.dirty || !notes.key) return;
  notes.dirty = false;
  try {
    await wa.notesWrite(notes.key, $('notes-text').value);
    $('notes-status').textContent = '저장됨';
  } catch (err) {
    notes.dirty = true;
    $('notes-status').textContent = '저장하지 못했습니다: ' + errText(err);
  }
}

async function showNote(key) {
  await flushNote();
  notes.key = key;
  save('wa.noteKey', key);
  renderNoteTabs();
  const ta = $('notes-text');
  ta.value = await wa.notesRead(key);
  $('notes-status').textContent = '자동 저장';
}

function renderNoteTabs() {
  const keys = noteKeys();
  $('notes-tabs').replaceChildren(...keys.map((k) => {
    const b = el('button', k.key === notes.key ? 'on' : '', k.label);
    b.addEventListener('click', () => showNote(k.key));
    return b;
  }));
}

// --- side panel: tabs for 메모, ssh, local, 파일, 배포 and MD, beside the main tmux terminal --------------

const sub = { open: new Map(), active: null }; // id -> { el, onClose }
const subShown = () => !$('notes').hidden;
const subActive = () => (subShown() ? sub.active : null);

function rememberSub() {
  save('wa.subTabs', [...sub.open.keys()]);
  save('wa.subActive', sub.active);
  save('wa.notesOpen', subShown());
}

function showSubPanel(open) {
  $('notes').hidden = !open;
  wa.chatVisible(open && sub.active === 'chat');
  $('notes-resize').hidden = !open;
  rememberSub();
  render();
  if (!open) { flushNote(); focusTerminal(); }
  const v = open && sub.open.get(sub.active);
  if (v && v.onActivate) v.onActivate(); // a tab shown again (panel opened or tab chosen) may want fresh data
}

function renderSubTabs() {
  $('sub-tabs').replaceChildren(...[...sub.open.keys()].map((id) => {
    const b = el('button', id === sub.active ? 'on' : '');
    b.append(el('span', null, SUB_LABELS[id] || id));
    const x = el('span', 'x', '×');
    x.title = '탭 닫기';
    x.addEventListener('click', (e) => { e.stopPropagation(); askCloseSub(id); });
    b.appendChild(x);
    b.addEventListener('click', () => activateSub(id));
    return b;
  }));
}

function activateSub(id) {
  if (!sub.open.has(id)) return;
  sub.active = id;
  wa.chatVisible(id === 'chat');
  if (id === 'chat') { chatUnread = 0; }
  for (const [k, v] of sub.open) v.el.classList.toggle('on', k === id);
  showSubPanel(true);
  renderSubTabs();
  const t = terms.get(id);
  if (t && SELF_SIZED.has(id)) { t.el.classList.add('shown'); requestAnimationFrame(() => { t.fit.fit(); wa.resize(t.term.cols, t.term.rows, id); t.term.focus(); }); }
  if (id === 'notes') {
    const keys = noteKeys();
    const want = load('wa.noteKey', '_common');
    showNote(keys.some((k) => k.key === want) ? want : '_common').then(() => $('notes-text').focus());
  }
}

// Adds a view as a tab (or brings it forward when it is open already).
function addSub(id, view) {
  if (!sub.open.has(id)) {
    view.classList.add('subview');
    view.dataset.sub = id;
    if (!view.parentNode) $('sub-body').appendChild(view);
    sub.open.set(id, { el: view, onClose: null });
  }
  activateSub(id);
}

function closeSub(id) {
  const v = sub.open.get(id);
  if (!v) return;
  if (v.onClose) v.onClose();
  sub.open.delete(id);
  if (id === 'notes') { flushNote(); v.el.classList.remove('on'); } else v.el.remove();
  if (SELF_SIZED.has(id) && terms.has(id)) { terms.get(id).term.dispose(); terms.delete(id); wa.closeTerm(id); }
  if (sub.active === id) sub.active = [...sub.open.keys()].pop() || null;
  if (sub.active) activateSub(sub.active); else showSubPanel(false);
  rememberSub();
  render();
}

// A tab closed by the user (× or Ctrl+W): a tab with unsaved work may say no (canClose, maybe a Promise).
async function askCloseSub(id) {
  const v = sub.open.get(id);
  if (v && (!v.canClose || await v.canClose()) && sub.open.get(id) === v) closeSub(id);
}

function openNotes() { addSub('notes', $('notes-view')); }

// Ctrl+Shift+M and the ✎ button: show the notes, or hide the panel when they are showing.
function toggleNotes(force) {
  const showing = subActive() === 'notes';
  if (force === false || (force === undefined && showing)) { showSubPanel(false); return; }
  openNotes();
}

// local in the side panel, with its own size.
function openSubTerm(id) {
  if (!sub.open.has(id)) {
    const view = el('div', 'subterm');
    addSub(id, view);
    getTerm(id, view);
    wa.open(id).catch((err) => flash(errText(err)));
  }
  activateSub(id);
}

function setupNotes() {
  const panel = $('notes');
  const ta = $('notes-text');
  panel.style.width = load('wa.notesWidth', 520) + 'px';
  $('notes-close').addEventListener('click', () => showSubPanel(false));
  // Ctrl+W closes the tool tab in front (the local terminal closes its own in keyHandler).
  panel.addEventListener('keydown', (e) => {
    if (!appMod(e) || e.shiftKey || e.code !== 'KeyW' || e.isComposing || e.defaultPrevented) return;
    if (!sub.active || SELF_SIZED.has(sub.active)) return;
    e.preventDefault();
    askCloseSub(sub.active);
  });
  ta.addEventListener('input', () => {
    notes.dirty = true;
    $('notes-status').textContent = '입력 중…';
    clearTimeout(notes.saveTimer);
    notes.saveTimer = setTimeout(flushNote, 600);
  });
  // Ctrl+Shift+M outside the main terminal (that one toggles in keyHandler and marks the key handled): in
  // any tool of the side panel, or with the focus on no field, it closes the open panel whichever tab is in
  // front, and opens the notes when the panel is closed.
  document.addEventListener('keydown', (e) => {
    if (!appMod(e) || !e.shiftKey || e.code !== 'KeyM' || e.isComposing || e.defaultPrevented) return;
    e.preventDefault();
    toggleNotes($('notes').hidden ? undefined : false);
  });
  window.addEventListener('beforeunload', () => { if (notes.dirty && notes.key) wa.notesWrite(notes.key, ta.value); });
  // Drag the left edge to resize (up to most of the window: deployments and the editor want room).
  const handle = $('notes-resize');
  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = panel.getBoundingClientRect().width;
    const max = () => Math.round(window.innerWidth * 0.85);
    const move = (ev) => { panel.style.width = Math.min(max(), Math.max(240, startW + (startX - ev.clientX))) + 'px'; };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      save('wa.notesWidth', Math.round(panel.getBoundingClientRect().width));
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
  // The tabs that were open last time come back (terminals start fresh), the panel as it was.
  const openers = { notes: openNotes, todo: () => openTodo(), chat: () => openChat(), local: () => openSubTerm('local'),
    tmuxhelp: () => openTmuxHelp(), teamusage: () => openTeamUsage(), files: () => openFiles(), deploy: () => { if (deployShown) openDeploy(); else deployRestore = true; }, docs: () => openDocs(), multi: () => openMulti(), memguard: () => openMemGuard(),
    assistant: () => openAssistant(), mr: () => openMr(), alerts: () => openAlerts() };
  const tabs = load('wa.subTabs', load('wa.notesOpen', false) ? ['notes'] : []);
  const active = load('wa.subActive', null);
  const wasOpen = load('wa.notesOpen', false);
  Promise.all(tabs.filter((t) => openers[t] && (t !== 'local' || tools.includes(t)) && (mode === 'tmux' || !['chat', 'files', 'docs', 'tmuxhelp', 'teamusage', 'memguard', 'assistant', 'alerts'].includes(t)) && !toolLocalHidden(t))
    .map((t) => openers[t]())).then(() => {
    if (active && sub.open.has(active)) activateSub(active);
    if (!wasOpen && subShown()) showSubPanel(false);
  });
}

// --- agent usage (right sidebar): Claude 5-hour/weekly and Codex limits of the server account --------

function untilText(ms) {
  if (!ms) return '';
  const left = ms - Date.now();
  if (left <= 0) return '초기화됨';
  const m = Math.round(left / 60000);
  if (m < 60) return `${m}분 뒤`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}시간 ${m % 60}분 뒤`;
  return `${Math.floor(h / 24)}일 ${h % 24}시간 뒤`;
}

// --- this PC's network (right panel footer): its IPv4 addresses and network names, default route first ----

async function renderNetInfo(fresh) {
  const box = $('netinfo');
  let list;
  try { list = await wa.netInfo(fresh); } catch { list = null; }
  if (!list) { box.replaceChildren(); return; }
  const rows = list.length ? list.map((n) => {
    const row = el('div', 'net');
    const ip = el('div', 'net-ips');
    for (const a of n.ips) {
      const x = el('span', 'net-ip', a);
      x.title = '누르면 IP를 복사합니다';
      x.addEventListener('click', () => { wa.writeClipboard(a); flash(`IP ${a}을 복사했습니다`, 'info'); });
      ip.append(x, ' ');
    }
    const label = n.name ? `${n.name}${n.alias && n.alias !== n.name ? ` (${n.alias})` : ''}` : n.wifi && !n.ips.length ? `연결 안 됨 (${n.alias})` : n.alias || '';
    const name = el('div', 'net-name', label);
    name.title = label;
    if (n.wifi) { // Windows: the Wi-Fi switcher
      name.classList.add('net-wifi');
      name.tabIndex = 0;
      name.setAttribute('role', 'button');
      name.title = `${label}\n누르면 저장된 Wi-Fi 네트워크로 바꿀 수 있습니다`;
      name.addEventListener('click', (ev) => openWifiMenu(ev, n.alias));
      name.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        ev.preventDefault();
        const r = name.getBoundingClientRect();
        openWifiMenu({ clientX: r.left, clientY: r.top }, n.alias);
      });
    }
    row.append(ip, name);
    return row;
  }) : [el('div', 'net', '연결된 네트워크가 없습니다')];
  const head = el('div', 'net-head');
  head.append(el('span', null, '내 PC'));
  if (vpnAvail) {
    const up = vpnState.state === 'up';
    const b = el('button', `net-vpn${up ? ' up' : ''}`, up ? 'VPN 연결됨' : 'VPN');
    b.title = `Sophos VPN: ${VPN_STATE_TEXT[vpnState.state] || '상태 확인 중'}${vpnState.said ? ` (${vpnState.said})` : ''}\n저장한 계정에 2차 인증 번호만 넣어 연결합니다`;
    b.addEventListener('click', (ev) => openVpnMenu(ev));
    head.append(b);
    refreshVpnState(fresh);
  }
  box.replaceChildren(head, ...rows);
  if (vpnAvail == null) { // once: is Sophos Connect on this PC (Windows only)?
    vpnAvail = false;
    wa.vpnInfo().then((i) => { if (i && i.available) { vpnAvail = true; renderNetInfo(false); } }, () => {});
  }
}

// Sophos Connect VPN (Windows, lib/vpn.js): the connection name, account and password are kept on this PC (the
// password DPAPI-encrypted, never sent back here), so a connect asks only for the one-time code. The account
// fields fold into one line once kept; 변경 opens them. The code goes after the password, as Sophos takes it.
let vpnAvail = null; // null: not checked yet
// The tunnel's real state (main.js vpnState: sccli list -d and the Sophos adapter), whoever connected it; read
// again with the footer, at most every 20 s unless asked fresh. Only 'up' shows 연결됨.
let vpnState = { state: null, said: '', at: 0 };
// The VPN menu's progress while 연결 runs (main.js wa:vpn-connect sends wa:vpn-step): a bar, its %, the step and
// the seconds so far. sccli's own request has no steps of its own, so its share creeps on with time.
let vpnStepFn = null;
let vpnStepSeen = false;
function vpnProgress(name) {
  if (!vpnStepSeen) { vpnStepSeen = true; wa.onVpnStep((s) => { if (vpnStepFn) vpnStepFn(s); }); }
  const box = el('div', 'vpn-progress');
  const bar = el('div', 'vpn-bar');
  const fill = el('div', 'vpn-fill');
  bar.append(fill);
  const text = el('div', 'vpn-ptext');
  box.append(bar, text);
  const t0 = Date.now();
  let step = { phase: 'check' };
  let since = Date.now();
  const paint = () => {
    const secs = Math.floor((Date.now() - since) / 1000);
    let pct;
    let label;
    if (step.phase === 'check') { pct = 5; label = '현재 상태 확인 중'; }
    else if (step.phase === 'request') { pct = Math.min(40, 10 + secs * 2); label = `${name}에 연결 요청 중 (인증 확인)`; }
    else { pct = Math.min(95, 40 + Math.round((step.i / step.n) * 55)); label = `연결됐는지 확인 중 (${step.i}/${step.n}, 최대 45초)`; }
    fill.style.width = pct + '%';
    text.textContent = `${pct}% · ${label} · ${Math.floor((Date.now() - t0) / 1000)}초`;
  };
  vpnStepFn = (s) => { if (s && s.phase && (s.phase !== step.phase || s.i !== step.i)) { if (s.phase !== step.phase) since = Date.now(); step = s; paint(); } };
  const timer = setInterval(paint, 1000);
  paint();
  return {
    el: box,
    stop(ok) { clearInterval(timer); vpnStepFn = null; if (ok) { fill.style.width = '100%'; text.textContent = '100% · 연결했습니다'; } box.remove(); },
  };
}

const VPN_STATE_TEXT = { up: '연결됨', down: '연결 안 됨', unknown: '연결 상태를 확인하지 못했습니다' };
let vpnReading = false;
async function refreshVpnState(fresh) {
  if (vpnReading || vpnBusy || (!fresh && Date.now() - vpnState.at < 20000)) return;
  vpnReading = true;
  try {
    const s = await wa.vpnStatus();
    if (!s) return;
    const changed = s.state !== vpnState.state;
    vpnState = { ...s, at: Date.now() };
    if (changed) renderNetInfo(false);
  } catch { /* the next read tries again */ } finally { vpnReading = false; }
}
let vpnBusy = false;
async function openVpnMenu(e) {
  const m = el('div', 'ctx-menu vpn-menu');
  m.tabIndex = -1;
  const head = el('div', 'wifi-head');
  head.append(el('span', null, 'Sophos VPN'));
  const status = el('div', 'wifi-status');
  const body = el('div', 'vpn-body');
  m.append(head, status, body);
  const fit = placeMenu(e, m);
  m.focus();
  const setStatus = (text, kind) => { status.textContent = text || ''; status.className = `wifi-status${kind ? ` ${kind}` : ''}`; status.hidden = !text; fit(); };
  setStatus(vpnBusy ? '처리하는 중…' : '불러오는 중…', 'busy');
  let info;
  try { info = await wa.vpnInfo(); } catch (err) { info = null; setStatus(`VPN 정보를 읽지 못했습니다: ${errText(err)}`, 'fail'); return; }
  if (!m.isConnected) return;
  if (!info) { m.remove(); return; } // not Windows
  const stateLine = () => (vpnState.state ? `현재 ${VPN_STATE_TEXT[vpnState.state]}${vpnState.said ? ` · ${vpnState.said}` : ''}${vpnState.lastText ? ` · ${vpnState.lastText}` : ''}` : '');
  setStatus(vpnBusy ? '처리하는 중…' : stateLine(), vpnBusy ? 'busy' : vpnState.state === 'up' ? 'ok' : '');
  if (!info.available) {
    body.append(el('div', 'wifi-note', 'Sophos Connect가 설치되어 있지 않습니다(sccli.exe를 찾지 못함).'));
    fit();
    return;
  }

  const field = (label, input) => { const f = el('label', 'vpn-field'); f.append(el('span', null, label), input); return f; };
  const conn = Object.assign(el('input'), { type: 'text', value: info.connection || (info.connections.length === 1 ? info.connections[0] : ''), placeholder: 'Sophos Connect의 연결 이름', spellcheck: false });
  if (info.connections.length) {
    const dl = el('datalist');
    dl.id = 'vpn-connections';
    for (const c of info.connections) dl.append(Object.assign(el('option'), { value: c }));
    body.append(dl);
    conn.setAttribute('list', dl.id);
  }
  const user = Object.assign(el('input'), { type: 'text', value: info.user || '', placeholder: '계정 ID', spellcheck: false, autocomplete: 'off' });
  const pass = Object.assign(el('input'), { type: 'password', placeholder: info.hasPassword ? '저장됨 (바꿀 때만 입력)' : '비밀번호', autocomplete: 'off' });
  const code = Object.assign(el('input'), { type: 'text', inputMode: 'numeric', placeholder: '2차 인증 번호', autocomplete: 'one-time-code', maxLength: 10, spellcheck: false });
  const remember = Object.assign(el('input'), { type: 'checkbox', checked: true });
  const keep = el('label', 'vpn-keep');
  keep.append(remember, el('span', null, info.canStore ? '계정과 비밀번호를 이 PC에 저장' : '이 PC에서는 비밀번호를 암호화해 저장할 수 없습니다'));
  remember.disabled = !info.canStore;
  if (!info.canStore) remember.checked = false;

  const account = el('div', 'vpn-account');
  const kept = !!(info.connection && info.user && info.hasPassword);
  account.hidden = kept;
  account.append(field('연결 이름', conn), field('계정', user), field('비밀번호', pass), keep);
  if (kept) {
    const sum = el('div', 'vpn-summary');
    const change = el('button', 'wifi-link', '변경');
    change.addEventListener('click', () => { sum.remove(); account.hidden = false; fit(); user.focus(); });
    sum.append(el('span', 'vpn-who', `${info.user} · ${info.connection}`), change);
    body.append(sum);
  }
  body.append(account, field('2차 인증 번호', code));

  const go = el('button', 'vpn-go', '연결');
  const stop = el('button', 'vpn-stop', '연결 끊기');
  stop.hidden = !info.connection;
  const actions = el('div', 'vpn-actions');
  actions.append(go, stop);
  body.append(actions);
  // Sophos Connect's own window: some connections only come up from there.
  if (info.client) {
    const open = el('button', 'wifi-link', 'Sophos Connect 열기');
    open.title = 'Sophos Connect 창을 엽니다. 거기서 연결해도 이 표시에 반영됩니다';
    open.addEventListener('click', async () => {
      if (!await wa.vpnOpenClient()) { setStatus('Sophos Connect 창을 열지 못했습니다', 'fail'); return; }
      m.remove();
      // Read the state again while the user connects there.
      for (const t of [15000, 40000, 90000]) setTimeout(() => refreshVpnState(true), t);
    });
    m.append(el('div', 'ctx-sep'), open);
  }
  if (info.connection || info.user || info.hasPassword) {
    const forget = el('button', 'wifi-link', '저장된 계정 지우기');
    forget.addEventListener('click', async () => {
      if (!await askYes('이 PC에 저장한 VPN 계정과 비밀번호를 지울까요?', '지우기')) return;
      await wa.vpnForget();
      m.remove();
      flash('저장된 VPN 계정을 지웠습니다', 'info');
    });
    m.append(el('div', 'ctx-sep'), forget);
  }
  const lock = (on) => { for (const x of [go, stop, conn, user, pass, code]) x.disabled = on; };

  const connect = async () => {
    if (vpnBusy) return;
    const c = code.value.replace(/\s+/g, '');
    if (!/^[0-9]{4,10}$/.test(c)) { setStatus('2차 인증 번호(숫자)를 입력하세요', 'fail'); code.focus(); return; }
    if (!conn.value.trim() || !user.value.trim()) { account.hidden = false; m.querySelector('.vpn-summary')?.remove(); setStatus('연결 이름과 계정을 입력하세요', 'fail'); fit(); (conn.value.trim() ? user : conn).focus(); return; }
    vpnBusy = true;
    lock(true);
    setStatus('', '');
    const bar = vpnProgress(conn.value.trim());
    status.after(bar.el);
    fit();
    let r;
    try {
      r = await wa.vpnConnect({ connection: conn.value.trim(), user: user.value.trim(), password: pass.value, code: c, remember: remember.checked });
    } catch (err) { r = { ok: false, reason: errText(err) }; }
    bar.stop(r && r.ok);
    vpnBusy = false;
    code.value = '';
    pass.value = '';
    if (r.state) vpnState = { state: r.state, said: r.ok ? '' : vpnState.said, at: Date.now() };
    if (r.ok) {
      renderNetInfo(true);
      setTimeout(() => renderNetInfo(true), 4000); // the VPN adapter's address can come a little later
      if (m.isConnected) m.remove();
      flash('VPN에 연결했습니다', 'info');
      return;
    }
    if (!m.isConnected) { flash(`VPN에 연결하지 못했습니다: ${r.reason || '알 수 없는 오류'}`); return; }
    lock(false);
    stop.hidden = false;
    setStatus(`연결하지 못했습니다: ${r.reason || '알 수 없는 오류'}${r.detail ? ` · ${r.detail}` : ''}`, 'fail');
    code.focus();
  };
  const disconnect = async () => {
    if (vpnBusy) return;
    vpnBusy = true;
    lock(true);
    setStatus('연결을 끊는 중…', 'busy');
    let r;
    try { r = await wa.vpnDisconnect(); } catch (err) { r = { ok: false, reason: errText(err) }; }
    vpnBusy = false;
    if (r.ok) { vpnState = { state: 'down', said: '', at: 0 }; renderNetInfo(true); }
    if (!m.isConnected) { flash(r.ok ? 'VPN 연결을 끊었습니다' : `VPN 연결을 끊지 못했습니다: ${r.reason}`, r.ok ? 'info' : undefined); return; }
    lock(false);
    setStatus(r.ok ? 'VPN 연결을 끊었습니다' : `연결을 끊지 못했습니다: ${r.reason || '알 수 없는 오류'}`, r.ok ? 'ok' : 'fail');
  };
  go.addEventListener('click', connect);
  stop.addEventListener('click', disconnect);
  for (const x of [code, pass, user, conn]) x.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); connect(); } });
  code.addEventListener('input', () => { code.value = code.value.replace(/[^0-9]/g, ''); });
  lock(vpnBusy);
  fit();
  (kept ? code : !conn.value ? conn : !user.value ? user : !info.hasPassword ? pass : code).focus();
}

// The Wi-Fi switcher (Windows), laid out like the taskbar's Wi-Fi list: the networks in range by signal (the
// current one first), saved and unsaved together, then the saved networks out of range, folded. It shows the
// last scan at once and reads again after a fresh scan (lib/wifi.js SCAN_LIST_PS). Choosing a saved network runs
// `netsh wlan connect` on its adapter; unsaved ones are listed only: Windows' Wi-Fi settings connect to them
// (this app takes no passwords). Without location access netsh gives no networks: the saved ones are listed.
let wifiBusy = null; // the profile being connected to, while it runs
let wifiMenuDone = null; // the open switcher's refresh, for a connect started from one closed since
let wifiFarOpen = false; // 범위 밖 folded or not, kept between openings
async function openWifiMenu(e, alias) {
  const m = el('div', 'ctx-menu wifi-menu');
  m.tabIndex = -1;
  const head = el('div', 'wifi-head');
  const reload = el('button', 'wifi-reload', '↻');
  reload.title = '주변 네트워크 다시 찾기';
  const scanning = el('span', 'wifi-scanning', '찾는 중…');
  scanning.hidden = true;
  const title = el('span', null, 'Wi-Fi 네트워크');
  title.append(scanning);
  head.append(title, reload);
  const status = el('div', 'wifi-status');
  const body = el('div', 'wifi-body');
  const settings = el('button', 'wifi-settings', 'Windows Wi-Fi 설정 열기');
  settings.title = '저장되지 않은 네트워크(비밀번호 입력)는 Windows 설정에서 연결합니다';
  settings.addEventListener('click', () => { m.remove(); wa.openSettings('network-wifi'); });
  m.append(head, status, body, el('div', 'ctx-sep'), settings);
  const fit = placeMenu(e, m);
  m.focus();
  let data = null;
  const setStatus = (text, kind) => { status.textContent = text || ''; status.className = `wifi-status${kind ? ` ${kind}` : ''}`; status.hidden = !text; fit(); };
  const keepFocus = () => { if (m.isConnected && !m.contains(document.activeElement)) m.focus(); };

  const render = () => {
    const had = m.contains(document.activeElement) && document.activeElement !== m;
    body.replaceChildren();
    if (!data) { body.append(el('div', 'wifi-note muted', '불러오는 중…')); fit(); return; }
    if (data.error && !data.saved.length) body.append(el('div', 'wifi-note', data.error));
    if (data.location) {
      const note = el('div', 'wifi-note', '위치 권한이 꺼져 있어 주변 네트워크와 신호를 볼 수 없습니다. 저장된 네트워크로는 연결할 수 있습니다.');
      const loc = el('button', 'wifi-link', '위치 설정 열기');
      loc.addEventListener('click', () => { m.remove(); wa.openSettings('privacy-location'); });
      body.append(note, loc);
    }
    // The adapter goes with a row only when the rows are on more than one adapter.
    const shown = data.location ? data.saved : [...data.saved.filter((p) => p.current || p.inRange), ...data.others];
    const multi = new Set(shown.map((x) => x.iface).filter(Boolean)).size > 1;
    // One SSID under two security types (the taskbar shows the second as "<SSID> 2"): its security goes with it.
    const seen = new Map();
    for (const x of shown) { const k = x.ssid || x.name; seen.set(k, (seen.get(k) || 0) + 1); }
    const twin = (x) => seen.get(x.ssid || x.name) > 1 && x.auth;
    const savedRow = (p) => {
      const b = el('button', `wifi-item${p.current ? ' current' : ''}${!p.current && !p.inRange && !data.location ? ' far' : ''}`);
      const meta = p.current ? '연결됨' : wifiBusy && wifiBusy.name === p.name && wifiBusy.iface === p.iface ? '연결 중…'
        : data.location || !p.inRange ? '' : p.signal == null ? '' : `${p.signal}%`;
      b.append(el('span', 'wifi-mark', p.current ? '✓' : ''), keepText(el('span', 'wifi-name', p.name)), el('span', 'wifi-meta', [meta, multi && p.iface].filter(Boolean).join(' · ')));
      b.title = p.current ? `지금 연결된 네트워크입니다${p.iface ? ` (${p.iface})` : ''}` : `${p.name}에 연결합니다${p.iface ? ` (${p.iface})` : ''}`;
      b.disabled = p.current || !!wifiBusy;
      b.addEventListener('click', () => choose(p));
      return b;
    };
    const otherRow = (o) => {
      const r = el('div', 'wifi-other');
      r.append(el('span', 'wifi-mark', ''), el('span', 'wifi-name', o.ssid), el('span', 'wifi-meta', [o.signal == null ? '' : `${o.signal}%`, '저장 안 됨', twin(o), multi && o.iface].filter(Boolean).join(' · ')));
      r.title = `${o.ssid}: 저장된 프로필이 없어 Windows Wi-Fi 설정에서 연결합니다`;
      return r;
    };
    if (data.location) {
      body.append(el('div', 'wifi-sec', '저장된 네트워크'));
      if (!data.saved.length && !data.error) body.append(el('div', 'wifi-note muted', '저장된 Wi-Fi 네트워크가 없습니다'));
      for (const p of data.saved) body.append(savedRow(p));
    } else {
      // In range: the current network(s) first (this adapter's first), then by signal as Windows sorts them.
      const rank = (x) => (!x.p?.current ? 0 : !multi || x.p.iface === alias ? 2 : 1);
      const near = [...data.saved.filter((p) => p.current || p.inRange).map((p) => ({ p, signal: p.signal })), ...data.others.map((o) => ({ o, signal: o.signal }))]
        .sort((a, b) => (rank(b) - rank(a)) || ((b.signal ?? -1) - (a.signal ?? -1)));
      body.append(el('div', 'wifi-sec', '주변 네트워크'));
      if (!near.length && !data.error) body.append(el('div', 'wifi-note muted', scanning.hidden ? '주변에 보이는 Wi-Fi 네트워크가 없습니다' : '주변 네트워크를 찾는 중…'));
      for (const x of near) body.append(x.p ? savedRow(x.p) : otherRow(x.o));
      const far = data.saved.filter((p) => !p.current && !p.inRange);
      if (far.length) {
        const t = el('button', 'wifi-fold', `${wifiFarOpen ? '▾' : '▸'} 범위 밖의 저장된 네트워크 ${far.length}`);
        t.title = '저장돼 있지만 지금 보이지 않는 네트워크입니다. 눌러서 연결을 시도할 수 있습니다';
        t.addEventListener('click', () => { wifiFarOpen = !wifiFarOpen; render(); body.querySelector('.wifi-fold')?.focus(); });
        body.append(t);
        if (wifiFarOpen) for (const p of far) body.append(savedRow(p));
      }
    }
    fit();
    keepFocus();
    if (!had) m.querySelector('.wifi-item:not(:disabled)')?.focus();
  };

  // The last scan first (quick), then the same after a fresh scan. A newer load wins over an older one.
  let gen = 0;
  const load = async () => {
    const my = ++gen;
    reload.disabled = true;
    const read = async (scan) => {
      try { return await wa.wifiList(scan); } catch (err) { return { error: `Wi-Fi 목록을 읽지 못했습니다: ${err.message}`, location: false, adapters: [], saved: [], others: [] }; }
    };
    const quick = await read(false);
    if (my !== gen) return;
    if (!quick) { m.remove(); return; } // not Windows
    data = quick;
    if (!m.isConnected) return;
    scanning.hidden = !!quick.location || !!quick.error;
    render();
    if (!scanning.hidden) {
      const fresh = await read(true);
      if (my !== gen) return;
      scanning.hidden = true;
      if (fresh && !(fresh.error && !quick.error)) data = fresh;
      if (m.isConnected) render();
    }
    reload.disabled = false;
  };

  const choose = async (p) => {
    if (wifiBusy) return;
    wifiBusy = { name: p.name, iface: p.iface };
    setStatus(`${p.name}에 연결하는 중…`, 'busy');
    render();
    let r;
    try { r = await wa.wifiConnect(p.name, p.iface); } catch (err) { r = { state: 'failed', reason: err.message }; }
    wifiBusy = null;
    const text = r.state === 'connected' ? `${p.name}에 연결했습니다`
      : r.state === 'requested' ? `${p.name}에 연결을 요청했습니다. 위치 권한이 없어 결과는 확인하지 못했습니다`
        : `${p.name}에 연결하지 못했습니다: ${r.reason || '알 수 없는 오류'}`;
    const kind = r.state === 'failed' ? 'fail' : 'ok';
    renderNetInfo(true);
    setTimeout(() => renderNetInfo(true), 4000); // DHCP and the connection profile can lag behind
    if (m.isConnected) { setStatus(text, kind); data = null; render(); load(); return; }
    flash(text, kind === 'ok' ? 'info' : undefined);
    wifiMenuDone?.(text, kind);
  };

  reload.addEventListener('click', () => { data = null; render(); load(); });
  wifiMenuDone = (text, kind) => { if (!m.isConnected) return; setStatus(text, kind); data = null; render(); load(); };
  setStatus(wifiBusy ? `${wifiBusy.name}에 연결하는 중…` : '', wifiBusy ? 'busy' : '');
  render();
  load();
}

function agoText(ms) {
  if (!ms) return '';
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? '방금' : m < 60 ? `${m}분 전` : m < 1440 ? `${Math.floor(m / 60)}시간 전` : `${Math.floor(m / 1440)}일 전`;
}

function limitRow(label, lim) {
  const r = el('div', 'limit');
  if (!lim) { r.append(el('div', 'lim-head', `${label} · 정보 없음`)); return r; }
  const used = Math.max(0, Math.min(100, Math.round(lim.used)));
  const bar = el('div', 'lim-bar');
  const fill = el('div', 'lim-fill ' + (used >= 90 ? 'hot' : used >= 70 ? 'warm' : ''));
  fill.style.width = used + '%';
  bar.appendChild(fill);
  const head = el('div', 'lim-head');
  head.append(el('span', null, label), el('span', 'lim-pct', `${used}%`));
  const when = resetClock(lim.resetsAt);
  r.append(head, bar, el('div', 'lim-reset', untilText(lim.resetsAt) && `초기화 ${untilText(lim.resetsAt)}`));
  if (when) r.append(el('div', 'lim-reset', when)); // the clock time on a line of its own
  r.title = lim.resetsAt ? `초기화: ${new Date(lim.resetsAt).toLocaleString()}` : '';
  return r;
}

const windowLabel = (min, fallback) => (min === 300 ? '5시간' : min === 10080 ? '주간' : min ? `${Math.round(min / 60)}시간` : fallback);

// Every registered account's usage as cards (only a few accounts, so no picker): Claude 5-hour,
// weekly and per-model weekly limits; Codex windows. The header's + (계정 추가) registers another one in place.
function usageCard(r) {
  const ag = r.agent;
  const c = el('div', 'agent');
  c.dataset.agent = ag.id;
  const head = el('div', 'agent-name');
  const label = el('span', 'agent-label');
  const mark = el('span', 'dot claude');
  const here = el('span', 'agent-here', ' · 이 pane');
  label.append(mark, ag.name, here);
  head.append(label, el('span', 'agent-kind', ag.kind === 'claude' ? 'Claude' : 'Codex'));
  c.appendChild(head);
  // A main-server card acts on the focused cell's window (cardClick): starts its agent at a shell prompt or
  // switches that window's Claude to its account (Agent 전환). The line under its name says which, on hover.
  c.loginState = r.status && r.status.login ? r.status.login.state : null;
  if (ag.server === 'main' && mode === 'tmux') {
    c.classList.add('switchable');
    c.append(el('div', 'agent-action'));
    c.addEventListener('click', (e) => { if (!e.target.closest('button')) cardClick(ag, c); });
  }
  markCard(c, false);
  const st = r.status;
  if (st) {
    const line = el('div', 'agent-state');
    if (st.running > 0) { c.classList.add('running'); line.append(el('span', 'run', `실행 중 ${st.running}`)); }
    const login = st.login;
    if (login && login.state === 'ok') {
      const ok = el('span', 'ok', '연결됨');
      ok.title = login.expiresAt ? `로그인 만료: ${new Date(login.expiresAt).toLocaleString()}` : '로그인되어 있습니다';
      line.append(ok);
    } else if (login && login.state === 'missing') {
      line.append(el('span', 'muted', '설치 안 됨'));
    } else if (login && login.state === 'login') {
      // Used or logged in on this PC before (records, seen): the login ran out. Else never logged in.
      const again = !!(r.data || r.seen);
      line.append(el('span', 'reauth', again ? '재인증 필요' : '로그인 필요'));
      if (ag.server === 'main') {
        const b = el('button', 'reauth-btn', again ? '재인증' : '로그인');
        b.title = '브라우저에서 이 계정으로 로그인합니다';
        b.addEventListener('click', async () => {
          b.disabled = true;
          try { await agentLoginFlow(ag.kind, ag.id); } finally { b.disabled = false; }
        });
        line.append(b);
      } else {
        line.title = '이 서버 계정에 ssh로 들어가 로그인하세요 (여기서는 기본 서버의 agent만 재인증합니다)';
      }
    }
    if (line.childNodes.length) c.appendChild(line);
  }
  // Limit-reset coupons from the last fresh read (lib/limits.js): the badge opens their list.
  const cp = r.coupons;
  if (cp && cp.count > 0) {
    let line = c.querySelector('.agent-state');
    if (!line) { line = el('div', 'agent-state'); c.appendChild(line); }
    const b = el('button', 'coupon-btn', `초기화 쿠폰 ${cp.count}`);
    b.title = '사용량 한도를 초기화하는 쿠폰이 있습니다. 누르면 쿠폰 목록과 사용 버튼이 나옵니다';
    b.addEventListener('click', () => couponDialog(r));
    line.append(b);
  }
  const where = `${r.server}${ag.dir ? ` · ~/${ag.dir}` : ''}`;
  const u = r.data;
  // The app just put work-all's status line and/or the fullscreen renderer into this folder's settings.json.
  if (r.note) c.append(el('div', 'agent-note', r.note));
  if (r.error) { c.append(el('div', 'muted', `${where}: 읽지 못했습니다 (${r.error})`)); return c; }
  if (!u) { c.append(el('div', 'muted', `${where}에 아직 기록이 없습니다`)); return c; }
  if (ag.kind === 'claude') {
    c.append(limitRow('5시간', u.fiveHour), limitRow('주간', u.weekly));
    for (const b of u.buckets || []) c.append(limitRow(`주간 · ${b.label}`, { used: b.used, resetsAt: b.resetsAt }));
  } else {
    c.append(limitRow(windowLabel(u.primary && u.primary.windowMinutes, '기본'), u.primary));
    if (u.secondary) c.append(limitRow(windowLabel(u.secondary.windowMinutes, '보조'), u.secondary));
  }
  c.append(el('div', 'agent-at', `${where}${u.plan ? ` · ${u.plan}` : ''} · ${agoText(u.at)} 기준`));
  return c;
}

// The coupons of one card: each with its uses left, expiry and whether it can be used now, and 사용. Using
// one asks first (it cannot be undone), then the service's answer shows and the cards are read again.
function couponDialog(r) {
  const ag = r.agent;
  const kind = ag.kind === 'claude' ? 'Claude' : 'Codex';
  const where = `${kind} · ${r.server} · ~/${ag.dir || '.' + ag.kind}`;
  const cp = r.coupons;
  const { box, close } = modalBox(`초기화 쿠폰 · ${ag.name}`);
  box.append(el('p', 'muted', `${where}\n쿠폰을 쓰면 이 계정의 사용량 한도가 바로 초기화됩니다. 쓴 쿠폰은 되돌릴 수 없습니다.`));
  if (cp.cooldownUntil && cp.cooldownUntil > Date.now()) box.append(el('p', 'muted', `대기 시간: ${new Date(cp.cooldownUntil).toLocaleString()}까지는 쓸 수 없습니다`));
  const list = el('div', 'coupon-list');
  const error = el('p', 'ses-error');
  const uses = [];
  let busy = false;
  for (const it of cp.items) {
    const row = el('div', 'coupon');
    const info = el('div', 'coupon-info');
    const facts = [it.total ? `남은 횟수 ${it.left}/${it.total}` : `남은 횟수 ${it.left}`];
    if (it.endsAt) facts.push(`${new Date(it.endsAt).toLocaleDateString()}까지`);
    facts.push(it.usable ? '지금 쓸 수 있음' : it.why || '지금은 쓸 수 없음');
    info.append(el('div', 'coupon-title', it.title), el('div', 'muted', facts.join(' · ')));
    if (it.note) info.append(el('div', 'muted', it.note));
    const use = el('button', 'primary', '사용');
    use.disabled = !it.usable;
    uses.push([use, it.usable]);
    use.addEventListener('click', async () => {
      if (busy) return;
      const yes = await askYes(`${ag.name}의 초기화 쿠폰을 쓸까요?\n${it.title}\n${where}\n쓰면 이 계정의 사용량 한도가 초기화됩니다. 되돌릴 수 없습니다.`, '쿠폰 사용', '취소');
      if (!yes || !box.isConnected) return;
      busy = true;
      for (const [b] of uses) b.disabled = true;
      no.disabled = true;
      use.textContent = '쓰는 중…';
      error.textContent = '';
      try {
        const res = await wa.usageClaim(ag.id, it.id);
        close();
        flash(`${ag.name}: ${res.message}`, res.ok ? 'info' : undefined);
        if (usageRefresh) usageRefresh();
      } catch (err) {
        error.textContent = '쿠폰을 쓰지 못했습니다: ' + errText(err);
        use.textContent = '사용';
        for (const [b, ok] of uses) b.disabled = !ok;
        no.disabled = false;
      } finally { busy = false; }
    });
    row.append(info, use);
    list.append(row);
  }
  if (!cp.items.length) list.append(el('p', 'muted', '쿠폰의 자세한 정보를 받지 못했습니다. ↻로 다시 읽어 보세요.'));
  const buttons = el('div', 'buttons');
  const no = el('button', null, '닫기');
  no.addEventListener('click', close);
  buttons.append(no);
  box.append(list, error, buttons);
  box.addEventListener('keydown', (e) => { if (busy && e.key === 'Escape') e.stopPropagation(); }, true);
  no.focus();
}

// The mark on the card of the account the agent in the focused cell's active pane uses: a green dot,
// "· 이 pane" and the current outline.
function markCard(c, on) {
  c.classList.toggle('current', on);
  c.querySelector('.agent-name .dot').hidden = !on;
  c.querySelector('.agent-here').hidden = !on;
}

// The hover line and tooltip of a card for its cardAction in the focused window.
const KIND_LABEL = { claude: 'Claude', codex: 'Codex' };
function cardActionText(ag, act) {
  const k = KIND_LABEL[ag.kind];
  const other = KIND_LABEL[ag.kind === 'claude' ? 'codex' : 'claude'];
  return {
    start: [`누르면 이 창에서 ${k} 시작`, `지금 보고 있는 창이 셸이면 ${k}를 이 계정(${ag.name})으로 시작합니다`],
    switch: ['누르면 Agent 전환', `Agent 전환: 지금 작업 중인 창의 Claude가 쓰는 AI 계정을 ${ag.name}으로 바꿉니다. 대화는 이어집니다`],
    same: ['이 창이 쓰는 계정', `지금 보고 있는 pane의 ${k}가 이 계정을 씁니다`],
    other: [`이 창에서는 ${other}가 실행 중`, `이 창에서는 ${other}가 실행 중입니다. 셸 창을 고르면 ${k}를 시작할 수 있습니다`],
    noswitch: ['Codex는 실행 중에 계정을 못 바꿈', 'Codex는 실행 중에 계정을 바꿀 수 없습니다. 끝낸 뒤 셸에서 이 카드를 누르면 이 계정으로 시작합니다'],
  }[act] || ['', '왼쪽에서 작업 창을 고르면 그 창에서 이 계정으로 시작하거나 바꿀 수 있습니다'];
}

// Moves the mark when the pane's agent (paneAgentCard) is another card's than the marked one; render() calls
// it on every tree, tab and cell change, so it only touches the cards when that changes. force: new cards.
let usageMarked = null; // the marked agent id and the cards' actions, as last drawn
function markUsage(force = false) {
  const tab = activeCell && activeCell.tab;
  const w = tab && tab.kind === 'window' ? projectOf(tab.session)?.windows.find((v) => v.index === tab.window) : null;
  const ags = mode === 'tmux' && lastUsage ? lastUsage.results.map((r) => r.agent) : [];
  const id = ags.length ? paneAgentCard(tab, w, ags, 'main') : null;
  const acts = new Map(ags.map((ag) => [ag.id, cardAction(tab, w, ag, id)]));
  const sig = `${id}|${[...acts.values()].join(',')}`;
  if (sig === usageMarked && !force) return;
  usageMarked = sig;
  for (const c of $('usage').querySelectorAll('.agent[data-agent]')) {
    markCard(c, c.dataset.agent === id);
    const ag = ags.find((a) => a.id === c.dataset.agent);
    const line = c.querySelector('.agent-action');
    if (!ag || !line) continue;
    const [text, title] = cardActionText(ag, acts.get(ag.id));
    line.textContent = text;
    c.title = title;
  }
}

// 사용량 card click in the focused cell's window (cardAction): an agent at a shell prompt starts there with the
// card's account (its command and config folder only, typed by the server after it checked for a shell);
// a Claude moves to the card's account (Agent 전환, switchAccount). An account not logged in logs in first.
async function cardClick(ag, c) {
  const tab = activeCell && activeCell.tab;
  const w = tab && tab.kind === 'window' ? projectOf(tab.session)?.windows.find((v) => v.index === tab.window) : null;
  const marked = lastUsage ? paneAgentCard(tab, w, lastUsage.results.map((r) => r.agent), 'main') : null;
  const act = cardAction(tab, w, ag, marked);
  if (act === 'switch') { switchAccount(ag); return; }
  if (act !== 'start') { flash(act === 'same' ? `이 창은 이미 ${ag.name} 계정입니다` : cardActionText(ag, act)[1], act === 'same' ? 'info' : undefined); return; }
  if (c && c.loginState === 'login') {
    flash(`${ag.name}은(는) 아직 로그인하지 않았습니다. 먼저 로그인합니다`, 'info');
    if (!(await agentLoginFlow(ag.kind, ag.id))) return;
  }
  try {
    const r = await wa.agentRunHere(tab.session, tab.window, ag.id);
    if (!r.ok) { flash(`이 창에서는 다른 프로그램(${r.busy})이 실행 중이라 시작하지 않았습니다. 셸 창을 고르거나 새 창을 여세요`); return; }
    flash(`이 창에서 ${KIND_LABEL[ag.kind]}(${ag.name})를 시작했습니다`, 'info');
    focusTerminal();
  } catch (err) { flash('시작하지 못했습니다: ' + errText(err)); }
}

// 사용량 card click (lib/switch.js): the Claude of the focused cell's window restarts under that account with
// --resume. A check first (nothing touched) gives the reason it cannot, or the folder it uses now. A Claude at
// work (an answer, a menu, background jobs: a token limit leaves it so) can be stopped and moved on agreement
// (mode force); it is told to go on once it runs on the new account. The card mark follows from the agents'
// logins, which the hub reads again after a switch.
const SWITCH_WORK = { busy: '응답 중이거나 백그라운드 작업이 남아 있음', dialog: '선택 화면이나 권한 질문이 열려 있음',
  agents: '백그라운드 agent나 팀이 실행 중', shells: '백그라운드 셸이 실행 중', background: '모니터·워크플로 같은 백그라운드 작업이 있음' };
async function switchAccount(ag) {
  const tab = activeCell && activeCell.tab;
  if (!tab || tab.kind !== 'window') { flash('Agent 전환: 계정을 바꿀 Claude 창을 먼저 고르세요'); return; }
  const w = projectOf(tab.session)?.windows.find((x) => x.index === tab.window);
  if (!w || !w.claude) { flash('이 창에서는 Claude가 실행 중이 아닙니다'); return; }
  let r;
  try { r = await wa.switchAccount(tab.session, tab.window, ag.id, 'check'); } catch (err) { flash('계정을 확인하지 못했습니다: ' + errText(err)); return; }
  if (r.reason === 'same') { flash(`이 창은 이미 ${ag.name} 계정입니다`, 'info'); return; }
  // No conversation record (a Claude just started, nothing said yet): nothing to carry, so ask before a fresh start.
  const fresh = !r.ok && r.reason === 'notranscript';
  const force = !r.ok && r.force;
  if (!r.ok && !fresh && !force) { flash('계정을 바꾸지 않았습니다: ' + r.message); return; }
  const { box, close } = modalBox('Agent 전환');
  box.append(el('p', 'muted', `Agent 전환은 지금 작업 중인 창의 Claude가 쓰는 AI 계정(구독)을 바꿉니다. 한 계정의 사용량이 다 찼을 때 다른 계정으로 이어서 일할 때 씁니다.`));
  if (fresh) {
    box.append(el('p', null, `이 창의 Claude에서 이전 대화 기록을 찾을 수 없습니다. 대화를 이어 가지 않고 ${ag.name} 계정으로 새로 시작해 바꿀까요?`),
      el('p', 'muted', '아직 대화를 하지 않았다면 잃는 것은 없습니다.\n설정·스킬·메모리는 계정을 바꿔도 그대로입니다.'));
  } else if (force) {
    box.append(el('p', null, `이 창의 Claude가 아직 작업 중입니다(${SWITCH_WORK[r.reason] || r.reason}). 멈추고 ${ag.name}으로 바꾼 뒤 대화와 작업을 이어서 진행할까요?`),
      el('p', 'muted', '응답 중이거나 선택 화면이 열려 있으면 Esc로 멈춘 뒤 /exit로 끝냅니다. 실행 중인 백그라운드 agent·셸·모니터도 함께 끝납니다.\n' +
        '새 계정으로 다시 시작하면 "하던 작업을 이어서 진행하세요"를 보내 남은 작업을 잇게 합니다.\n토큰 한도에 걸려 멈춘 Claude를 다른 계정으로 옮길 때 씁니다.\n' +
        'CLAUDE.md·설정·스킬·플러그인·메모리는 기본 계정(~/.claude)과 공유해 그대로입니다(계정에 추가한 MCP 서버와 claude.ai 동기화 항목은 계정마다 따로).'));
  } else {
    box.append(el('p', null, `이 창의 Claude를 ${ag.name}으로 바꿀까요? 대화는 이어집니다.`),
      el('p', 'muted', '바꾼 직후 첫 응답은 조금 느리고 사용량을 더 씁니다.\n설정·스킬·메모리는 계정을 바꿔도 그대로입니다.'));
  }
  const error = el('p', 'ses-error');
  const buttons = el('div', 'buttons');
  const label = force ? '멈추고 바꾸기' : '바꾸기';
  const ok = el('button', 'primary', label);
  const no = el('button', null, '취소');
  buttons.append(ok, no);
  box.append(error, buttons);
  ok.focus();
  let busy = false;
  box.addEventListener('keydown', (e) => { if (busy && e.key === 'Escape') e.stopPropagation(); }, true);
  ok.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    ok.disabled = no.disabled = true;
    ok.textContent = '바꾸는 중입니다…';
    error.textContent = '';
    try {
      const s = await wa.switchAccount(tab.session, tab.window, ag.id, fresh ? 'fresh' : force ? 'force' : 'switch');
      // A conversation began meanwhile: this dialog would only ask for a fresh start again, so it closes and the
      // card click (a plain switch that carries the conversation) is the way on.
      if (!s.ok && s.reason === 'hastranscript') { close(); flash(s.message, 'info'); return; }
      if (!s.ok) { error.textContent = s.message; ok.textContent = label; return; }
      close();
      const how = fresh ? '새로 ' : '다시 ';
      const said = s.nudge === 'sent' ? '. 하던 작업을 이어서 진행하라고 보냈습니다' : s.nudgeMessage ? '. ' + s.nudgeMessage : '';
      flash((s.started ? `${ag.name} 계정으로 ${how}시작했습니다` : `${ag.name} 계정으로 ${how}시작하는 명령을 입력했습니다 (아직 뜨는 중)`) + said,
        s.nudgeMessage ? undefined : 'info');
    } catch (err) {
      error.textContent = errText(err);
      ok.textContent = label;
    } finally { busy = false; ok.disabled = no.disabled = false; }
  });
  no.addEventListener('click', close);
}

let lastUsage = null; // the last usage result: its cards' agents are what markUsage matches
function renderUsage(r) {
  lastUsage = r;
  const box = $('usage');
  const cards = r.results.map(usageCard);
  // Only agents the user set up have cards (main.js, lib/usage.js cardShown); a kind without one on the work
  // server is offered through AI 연결 (one big entry while there is none at all).
  const missing = mode === 'tmux' ? ['claude', 'codex'].filter((k) => !r.results.some((x) => x.agent.server === 'main' && x.agent.kind === k)) : [];
  if (!cards.length) {
    const empty = el('div', 'usage-empty');
    empty.append(el('p', null, '아직 연결한 AI 도우미가 없습니다.'), el('p', 'muted', 'Claude나 Codex에 로그인하면 여기에 사용량이 나옵니다.'));
    if (missing.length) {
      const b = el('button', 'primary', 'AI 연결');
      b.addEventListener('click', () => connectAiDialog(missing));
      empty.append(b);
    }
    cards.push(empty);
  } else if (missing.length) {
    const b = el('button', 'usage-connect', `+ ${missing.map((k) => KIND_LABEL[k]).join(' · ')} 연결`);
    b.title = '브라우저에서 로그인해 이 AI 도우미를 연결합니다';
    b.addEventListener('click', () => connectAiDialog(missing));
    cards.push(b);
  }
  box.replaceChildren(...cards);
  markUsage(true);
}

// 사용량's AI 연결: which AI to log in to (one kind given: straight to its login), in the words of the main
// area guide's AI 연결 step.
function connectAiDialog(kinds) {
  if (kinds.length === 1) { agentLoginFlow(kinds[0]); return; }
  const { box, close } = modalBox('AI 연결');
  box.append(el('p', null, '함께 일할 AI 도우미를 고르세요. 처음이면 로그인부터 안내합니다.'));
  const list = el('div', 'connect-list');
  for (const [k, desc] of [['claude', 'Anthropic의 AI 도우미 · claude.ai 계정'], ['codex', 'OpenAI의 AI 도우미 · ChatGPT 계정']]) {
    if (!kinds.includes(k)) continue;
    const b = el('button', 'connect-opt');
    b.append(el('span', 'name', KIND_LABEL[k]), el('span', 'muted', desc));
    b.addEventListener('click', () => { close(); agentLoginFlow(k); });
    list.append(b);
  }
  const buttons = el('div', 'buttons');
  const no = el('button', null, '취소');
  no.addEventListener('click', close);
  buttons.append(no);
  box.append(list, buttons);
  list.querySelector('button').focus();
}

// Guided login (main.js wa:agent-login-*, lib/login.js): the login runs in a window of session claude out of
// sight, and this dialog shows its steps: the browser opens on the sign-in page by itself (다시 열기 and the
// address to copy, if not), Codex's one-time code to enter there, Claude's code to paste back here; success or
// failure is read from that window. On success the card shows connected at once; closing the dialog closes
// the window (and the session claude when it was made for it). kind: 'claude' / 'codex'; agentId: a registered
// agent of the work server (its config folder), else the kind's default one. opts.newFolder: a second account
// just added, whose folder is made first. Resolves true once logged in. One dialog at a time.
let loginFlow = null; // { key, promise } of the open dialog; key: the kind and config folder it logs in
function agentLoginFlow(kind, agentId, opts = {}) {
  const ag = agentId != null ? registeredAgents.find((a) => a.id === agentId) : null;
  const key = ag ? `${ag.kind}\t${ag.dir || '.' + ag.kind}` : agentId != null ? `id\t${agentId}` : `${kind}\t.${kind}`;
  if (loginFlow) {
    if (loginFlow.key === key) return loginFlow.promise; // the same login: wait for it
    flash('다른 로그인 창이 열려 있습니다. 그 로그인을 끝내거나 닫은 뒤 다시 누르세요');
    return Promise.resolve(false);
  }
  if (mode !== 'tmux') { flash('작업 서버 방식에서만 로그인할 수 있습니다'); return Promise.resolve(false); }
  const promise = new Promise((resolve) => loginDialog(kind, agentId, opts, resolve)).finally(() => { loginFlow = null; });
  loginFlow = { key, promise };
  return promise;
}

function loginDialog(kind, agentId, opts, done) {
  const ag = agentId != null ? registeredAgents.find((a) => a.id === agentId) : null;
  kind = (ag && ag.kind) || kind;
  const label = KIND_LABEL[kind] || 'AI';
  const { box, close } = modalBox(`${label} 로그인${ag && ag.name !== label ? ` · ${ag.name}` : ''}`);
  box.classList.add('login-dialog');
  const status = el('p', 'login-status', '서버에서 로그인을 준비하는 중입니다…');
  const step1 = el('div', 'login-step');
  const step1Note = el('p', 'muted', kind === 'claude'
    ? '브라우저가 열리면 Claude 계정으로 로그인하고 승인(Authorize)을 누르세요.'
    : '브라우저가 열리면 ChatGPT 계정으로 로그인한 뒤 아래 코드를 넣으세요.');
  const codeBox = el('div', 'login-code');
  const codeText = el('span', 'code');
  const codeCopy = el('button', null, '코드 복사');
  codeBox.append(codeText, codeCopy);
  codeBox.hidden = true;
  const urlRow = el('div', 'login-url');
  const urlInput = el('input');
  urlInput.readOnly = true;
  urlInput.spellcheck = false;
  const reopen = el('button', null, '다시 열기');
  const copyUrl = el('button', null, '주소 복사');
  urlRow.append(urlInput, reopen, copyUrl);
  const urlNote = el('p', 'muted', '브라우저가 열리지 않으면 다시 열기를 누르거나, 주소를 복사해 브라우저 주소창에 붙여 넣으세요.');
  step1.append(el('h3', null, '1. 브라우저에서 로그인하세요'), step1Note, codeBox, urlRow, urlNote);
  step1.hidden = true;
  const step2 = el('form', 'login-step');
  const codeInput = el('input');
  codeInput.placeholder = `여기에 코드를 붙여 넣기 (${keyLabel('V')})`;
  codeInput.spellcheck = false;
  codeInput.autocomplete = 'off';
  const send = el('button', 'primary', '확인');
  send.type = 'submit';
  const codeRow = el('div', 'login-url');
  codeRow.append(codeInput, send);
  const codeErr = el('p', 'ses-error');
  step2.append(el('h3', null, '2. 로그인 후 화면에 나온 코드를 붙여 넣으세요'),
    el('p', 'muted', '승인하면 브라우저에 코드(Authentication Code)가 나옵니다. Copy Code로 복사해 아래에 붙여 넣고 확인을 누르세요.'), codeRow, codeErr);
  step2.hidden = true;
  const error = el('p', 'ses-error');
  const buttons = el('div', 'buttons');
  const retry = el('button', 'primary', '다시 시도');
  retry.hidden = true;
  const no = el('button', null, '닫기');
  buttons.append(retry, no);
  box.append(status, step1, step2, error, buttons);
  no.focus();

  let token = null;
  let finished = false;
  let timer = null;
  let opened = false;
  let started = 0;
  const finish = (ok) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (token) wa.agentLoginEnd(token).catch(() => {});
    close();
    done(ok);
  };
  // Esc closes through finish, so the login window goes too (modalBox's own Esc would only drop the box).
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); finish(false); } }, true);
  no.addEventListener('click', () => finish(false));
  const copy = (text, what) => { wa.writeClipboard(text); flash(`${what}를 복사했습니다`, 'info'); };
  codeCopy.addEventListener('click', () => copy(codeText.textContent, '코드'));
  copyUrl.addEventListener('click', () => copy(urlInput.value, '주소'));
  urlInput.addEventListener('focus', () => urlInput.select());
  reopen.addEventListener('click', async () => { if (token && !(await wa.agentLoginOpen(token))) flash('브라우저를 열지 못했습니다. 주소를 복사해 붙여 넣으세요'); });
  step2.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!token || send.disabled) return;
    codeErr.textContent = '';
    send.disabled = codeInput.disabled = true;
    try {
      await wa.agentLoginCode(token, codeInput.value);
      status.textContent = '코드를 확인하는 중입니다…';
    } catch (err) {
      codeErr.textContent = errText(err);
      send.disabled = codeInput.disabled = false;
      codeInput.focus();
    }
  });

  const failed = (text) => {
    clearTimeout(timer);
    status.textContent = '로그인하지 못했습니다.';
    error.textContent = text;
    step2.hidden = true;
    retry.hidden = false;
    retry.focus();
  };
  const poll = async () => {
    if (finished) return;
    let p;
    try { p = await wa.agentLoginPoll(token); } catch (err) { p = null; error.textContent = '로그인 창을 읽지 못했습니다: ' + errText(err); }
    if (finished) return;
    if (p && p.state === 'ok') {
      status.textContent = `${label}에 연결했습니다.`;
      flash(`${label}에 연결했습니다`, 'info');
      if (usageRefresh) usageRefresh({ auth: true });
      finish(true);
      return;
    }
    if (p && p.state === 'fail') { failed(p.message); return; }
    if (p) error.textContent = '';
    if (p && p.url) {
      step1.hidden = false;
      urlInput.value = p.url;
      if (!opened) {
        opened = true;
        status.textContent = '브라우저에서 로그인 화면을 열었습니다.';
        if (!(await wa.agentLoginOpen(token))) status.textContent = '브라우저를 열지 못했습니다. 아래 주소를 복사해 브라우저에 붙여 넣으세요.';
      }
    }
    if (p && p.code) { codeBox.hidden = false; codeText.textContent = p.code; }
    if (p && kind === 'claude' && p.prompt && step2.hidden) { step2.hidden = false; codeInput.focus(); }
    if (Date.now() - started > 16 * 60000) { failed('로그인 시간이 지났습니다. 다시 시도하세요.'); return; }
    timer = setTimeout(poll, 1000);
  };
  const start = async () => {
    retry.hidden = true;
    error.textContent = codeErr.textContent = '';
    step1.hidden = step2.hidden = codeBox.hidden = true;
    codeInput.value = '';
    send.disabled = codeInput.disabled = false;
    opened = false;
    status.textContent = '서버에서 로그인을 준비하는 중입니다…';
    if (token) { const t = token; token = null; await wa.agentLoginEnd(t).catch(() => {}); }
    try {
      const r = await wa.agentLoginStart(kind, agentId == null ? undefined : agentId, opts);
      if (finished) { wa.agentLoginEnd(r.token).catch(() => {}); return; }
      token = r.token;
      if (r.hookFailed) flash(`~/${r.folder}에 알림 훅을 등록하지 못했습니다. 응답 대기 표시와 알림이 오지 않으면 관리자에게 알려 주세요`);
      opts = { ...opts, newFolder: false }; // the folder is there now
      started = Date.now();
      poll();
    } catch (err) { failed('로그인을 시작하지 못했습니다: ' + errText(err)); }
  };
  retry.addEventListener('click', start);
  start();
}

// A small form above the cards (the header's +, which closes it again): name, kind, server account (an existing one or a new account on a
// host) and the config folder. Saved into the same registry as 설정 > 서버/Agent.
async function addAccountForm() {
  const box = $('usage');
  const open = box.querySelector('.usage-form');
  if (open) { open.remove(); return; }
  const reg = await wa.registryGet();
  if (box.querySelector('.usage-form')) return; // a second click while the registry was read
  // A default agent not set up (no card) is not offered as taken. Defaults go back as they came (implicit),
  // which the save does not store: they stay defaults (lib/registry.js).
  reg.agents = reg.agents.filter((a) => !(reg.unset || []).includes(a.id));
  const f = el('form', 'usage-form');
  const name = el('input');
  name.placeholder = '이름 (예: Claude · 업무 계정)';
  const kind = el('select');
  for (const [v, t] of [['claude', 'Claude'], ['codex', 'Codex']]) { const o = el('option', null, t); o.value = v; kind.appendChild(o); }
  const srv = el('select');
  for (const sv of reg.servers) { const o = el('option', null, sv.builtIn ? `${sv.user}@${sv.host} (기본)` : `${sv.name} · ${sv.user}@${sv.host}`); o.value = sv.id; srv.appendChild(o); }
  const o = el('option', null, '새 서버 계정…');
  o.value = '__new';
  srv.appendChild(o);
  const host = el('input');
  host.placeholder = '주소';
  host.value = (reg.servers[0] || {}).host || '';
  const user = el('input');
  user.placeholder = '계정 (서버 로그인 이름)';
  const key = el('input');
  key.placeholder = '키 파일 (비우면 기본 키)';
  const newRow = el('div', 'usage-new');
  newRow.append(host, user, key);
  newRow.hidden = true;
  srv.addEventListener('change', () => { newRow.hidden = srv.value !== '__new'; });
  const dir = el('input');
  dir.placeholder = '설정 폴더 (비우면 ~/.claude 또는 ~/.codex)';
  // One account per config folder: when the kind is already on that server account, the next free folder
  // (.claude-2, .claude-3 ...) is filled in until the field is typed in.
  const folderOf = (k, d) => String(d || '').trim().replace(/^~\//, '') || `.${k}`;
  const taken = () => (srv.value === '__new' ? [] : reg.agents.filter((a) => a.server === srv.value && a.kind === kind.value).map((a) => folderOf(a.kind, a.dir)));
  let dirTyped = false;
  dir.addEventListener('input', () => { dirTyped = true; });
  const suggest = () => {
    if (dirTyped) return;
    const used = taken();
    let n = 2;
    while (used.includes(`.${kind.value}-${n}`)) n++;
    dir.value = used.length ? `.${kind.value}-${n}` : '';
  };
  kind.addEventListener('change', suggest);
  srv.addEventListener('change', suggest);
  suggest();
  const msg = el('div', 'result');
  const bOk = el('button', 'primary', '추가');
  const bNo = el('button', null, '취소');
  const btns = el('div', 'usage-btns');
  btns.append(bOk, bNo);
  for (const x of [name, host, user, key, dir]) x.spellcheck = false;
  f.append(name, kind, srv, newRow, dir, btns, msg);
  box.prepend(f);
  box.scrollTop = 0;
  name.focus();
  bNo.addEventListener('click', (e) => { e.preventDefault(); f.remove(); });
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    const servers = reg.servers.filter((x) => !x.builtIn);
    let server = srv.value;
    if (server === '__new') {
      server = 'srv-' + uid();
      servers.push({ id: server, name: `${user.value.trim()}@${host.value.trim()}`, host: host.value.trim(), port: 22, user: user.value.trim(), identityFile: key.value.trim() });
    }
    const label = kind.value === 'claude' ? 'Claude' : 'Codex';
    const folder = folderOf(kind.value, dir.value);
    if (taken().includes(folder)) {
      msg.textContent = `이 서버 계정에는 ~/${folder}를 쓰는 ${label}가 이미 있습니다. 두 번째 구독 계정은 다른 설정 폴더(예: .${kind.value}-2)에 넣으세요.`;
      msg.className = 'result error';
      return;
    }
    const added = { id: 'ag-' + uid(), name: name.value.trim() || label, kind: kind.value, server, dir: dir.value.trim() };
    const agents = [...reg.agents, added];
    bOk.disabled = true;
    try {
      await wa.registrySave({ servers, agents }); // the registry event refreshes the cards
      f.remove();
    } catch (err) { msg.textContent = errText(err); msg.className = 'result error'; bOk.disabled = false; return; }
    // An account on the main server logs in through the guided dialog; a second one gets its folder with the
    // team defaults and the notify hook first.
    if (server === 'main') {
      registeredAgents = [...registeredAgents.filter((a) => a.id !== added.id), added];
      agentLoginFlow(added.kind, added.id, { newFolder: folder !== `.${kind.value}` });
    }
  });
}

// Reads every minute (files on each server account only: no model call, no tokens). The logins are read on
// the first read, on ↻ and every 10 minutes (they start claude/codex on the server). ↻ shows a loading strip
// until its read ends; the automatic reads stay silent.
const USAGE_AUTH_MS = 10 * 60000;
let registeredAgents = []; // the registry's agents, for the + menu's account choice
let usageRefresh = null; // a silent read of the cards (right after a coupon was used: its card without coupons)
function setupUsage() {
  let last = null;
  let busy = false;
  let again = null; // { auth, manual } of a read asked for while one was running
  let authAt = 0;
  $('usage-add').addEventListener('click', () => addAccountForm());
  const button = $('usage-refresh');
  // ↻ spins (and takes no clicks) while a read asked for with it runs or waits; the automatic ones are silent.
  // The button is outside #usage, so renderUsage leaves it alone.
  const spin = (on) => {
    button.disabled = on;
    button.classList.toggle('spinning', on);
    button.title = on ? '새로 읽는 중…' : '새로 읽기';
  };
  const refresh = async ({ manual = false, auth = false } = {}) => {
    const withAuth = auth || manual || !authAt || Date.now() - authAt >= USAGE_AUTH_MS;
    if (manual) spin(true);
    if (busy) { again = { auth: withAuth || (again && again.auth), manual: manual || (again && again.manual) }; return; } // the running read may predate a registry change
    busy = true;
    try {
      last = await wa.usage(withAuth);
      registeredAgents = last.agents || [];
      if (withAuth) authAt = Date.now();
      if (!$('usage').querySelector('.usage-form')) renderUsage(last);
    } catch (err) {
      $('usage').replaceChildren(el('div', 'muted', '읽지 못했습니다: ' + errText(err)));
    } finally {
      busy = false;
      const next = again;
      again = null;
      if (next) refresh(next);
      else spin(false);
    }
  };
  wa.onRegistry((reg) => {
    // A removed agent leaves the cards now; new ones show after the read.
    if (reg && Array.isArray(reg.agents)) registeredAgents = reg.visibleAgents || reg.agents;
    if (last && reg && Array.isArray(reg.agents)) {
      const ids = new Set((reg.visibleAgents || reg.agents).map((a) => a.id));
      last = { ...last, results: last.results.filter((x) => ids.has(x.agent.id)) };
      if (!$('usage').querySelector('.usage-form')) renderUsage(last);
    }
    refresh();
  });
  button.addEventListener('click', () => refresh({ manual: true }));
  usageRefresh = (opts) => refresh(opts);
  wa.onUsageChanged(() => refresh()); // a card read again after a coupon was used
  refresh();
  setInterval(refresh, 60000);
  setInterval(() => { if (last && !$('usage').querySelector('.usage-form')) renderUsage(last); }, 30000); // keep "n분 뒤" current
}

// --- MD editor (docs.js): a side-panel tab, or moved to a window of its own with 새 창으로 ----------------

async function openDocs(initialFile) {
  if (sub.open.has('docs')) { activateSub('docs'); return; }
  const proj = current && current.kind === 'window' ? projectOf(current.session) : null;
  const places = [
    ...(proj && proj.main ? [[proj.main, `프로젝트 · ${proj.name}`]] : []),
    ['~/outbox', '~/outbox'], ['~/inbox', '~/inbox'], ...(localHidden('shared-folder') ? [] : [[folderNames.shared || '/srv/share', '공유 폴더']]), ['~/project', '~/project 전체'],
  ];
  const view = docsView({
    places,
    onDetach: async (state) => {
      try {
        await wa.docsDetach(state);
        view.forget();
        close();
      } catch (err) { flash('새 창으로 옮기지 못했습니다: ' + errText(err)); }
    },
  });
  showPage(view.page, 'docs');
  const close = pageCloser(view.page);
  sub.open.get('docs').onClose = () => { if (view.dirty()) flash(`${view.file()}에 저장하지 않은 내용을 버렸습니다`); };
  sub.open.get('docs').canClose = view.confirmLeave;
  sub.open.get('docs').unsaved = view.dirty; // 사용 중 자동 업데이트 waits while it has unsaved text
  view.bClose.addEventListener('click', async () => { if (await view.confirmLeave()) close(); });
  view.start(initialFile);
}

// --- to-do lists (side panel tab): one shared list and one per project, like the notes ---------------

// Local calendar day as a sortable number (yyyymmdd), so the groups follow the user's own clock.
function todoDay(t) {
  const d = new Date(t);
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}

// 오늘 / 어제 / 10월 24일 (토); a day from another year carries the year.
function todoDayLabel(t, now = Date.now()) {
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (todoDay(t) === todoDay(now)) return '오늘';
  if (todoDay(t) === todoDay(yesterday)) return '어제';
  const d = new Date(t);
  const md = `${d.getMonth() + 1}월 ${d.getDate()}일 (${weekday(d)})`;
  return d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()}년 ${md}`;
}

// 우선순위 of an item ('high' | 'mid' | 'low', or none), in sort order.
const TODO_PRI = [['high', '높음'], ['mid', '보통'], ['low', '낮음']];
const TODO_SORTS = [['new', '날짜 최신순'], ['old', '날짜 오래된순'], ['pri', '우선순위순']];

// The groups the list shows, each { key, label, items }: by day (newest or oldest day first) or by 우선순위
// (높음, 보통, 낮음, then none). Inside a group the items keep their list order (the user's drag order).
function todoGroups(items, sort = 'new', now = Date.now()) {
  const by = new Map();
  for (const x of items) {
    let g;
    if (sort === 'pri') {
      const i = TODO_PRI.findIndex(([k]) => k === x.pri);
      g = { key: 'p' + (i < 0 ? 9 : i), order: i < 0 ? 9 : i, label: i < 0 ? '우선순위 없음' : `우선순위 ${TODO_PRI[i][1]}` };
    } else {
      const at = Number(x.at) || now; // main.js stamps a missing time with "now" on save, so do the same here
      const day = todoDay(at);
      g = { key: 'd' + day, order: sort === 'old' ? day : -day, label: todoDayLabel(at, now) };
    }
    if (!by.has(g.key)) by.set(g.key, { ...g, items: [] });
    by.get(g.key).items.push(x);
  }
  return [...by.values()].sort((a, b) => a.order - b.order);
}

// Search words, lower-cased; an item matches when each is in its text or its detail.
function todoWords(q) {
  return String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
}

function todoMatch(x, words) {
  if (!words.length) return true;
  const hay = `${x.text}\n${x.note || ''}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

// Text nodes and <mark>s: the parts of s that are search words, marked (as text, never as HTML).
function todoMarked(s, words) {
  if (!words.length) return [s];
  const low = s.toLowerCase();
  if (low.length !== s.length) return [s]; // a letter whose lower case is longer: no marks rather than wrong ones
  const on = new Array(s.length).fill(false);
  for (const w of words) for (let i = low.indexOf(w); i >= 0; i = low.indexOf(w, i + 1)) on.fill(true, i, i + w.length);
  const out = [];
  for (let i = 0; i < s.length;) {
    let j = i;
    while (j < s.length && on[j] === on[i]) j++;
    out.push(on[i] ? el('mark', null, s.slice(i, j)) : s.slice(i, j));
    i = j;
  }
  return out;
}

// 도구 > tmux 단축키: a side tab of help that follows the server's /etc/tmux.conf (prefix Ctrl+b, base-index 1,
// mouse on, vi copy keys, | - c in the current folder, h j k l, T, r) and tmux 3.4's defaults, then what
// work-all itself does with the mouse and keys (renderer.js keyHandler, isAppMouse,
// setupDragSelect, copy on select).
const TMUX_HELP = [
  ['기본', '접두키(prefix)는 Ctrl+b입니다. Ctrl+b를 눌렀다 떼고 다음 키를 누릅니다.', [
    ['prefix ?', '모든 단축키 목록', '여기 없는 키를 찾을 때(q로 닫음)'],
    ['prefix :', 'tmux 명령 입력줄', '명령을 직접 칠 때'],
  ]],
  ['창(window)', '창 번호는 1부터입니다. 창을 닫으면 번호가 다시 매겨집니다.', [
    ['prefix c', '새 창(지금 폴더에서)', '같은 프로젝트에서 셸을 하나 더 열 때'],
    ['prefix n / p', '다음 / 이전 창', ''],
    ['prefix 1 … 9', '그 번호의 창', ''],
    ['prefix w', '세션·창 목록에서 고르기', '창이 많을 때'],
    ['prefix ,', '창 이름 바꾸기', '이름은 자동으로 바뀌지 않습니다'],
    ['prefix &', '창 닫기(확인 후)', '창 안의 프로그램도 끝납니다'],
  ]],
  ['화면 나누기(pane)', '나눈 화면 위쪽 테두리에 번호와 제목(또는 실행 중인 명령)이 보입니다.', [
    ['prefix |', '좌우로 나누기(지금 폴더에서)', '로그를 보며 작업할 때'],
    ['prefix -', '위아래로 나누기(지금 폴더에서)', ''],
    ['prefix h j k l', '왼쪽 / 아래 / 위 / 오른쪽 화면으로', '방향키나 마우스 클릭도 됩니다'],
    ['prefix z', '지금 화면 크게 / 되돌리기', '잠깐 한 화면만 크게 볼 때'],
    ['prefix x', '화면 닫기(확인 후)', '화면 안의 프로그램도 끝납니다'],
    ['prefix T', '화면 제목 정하기', '화면이 여럿일 때 구분'],
    ['prefix Space', '화면 배치 바꾸기', ''],
    ['테두리 끌기', '화면 크기 조절(마우스)', ''],
  ]],
  ['스크롤·복사', '기록은 10만 줄까지 남습니다. 복사 모드 키는 vi 방식입니다.', [
    ['마우스 휠', '위로 굴리면 복사 모드로 스크롤', '지나간 출력 보기(맨 아래로 내리면 끝). 마우스를 쓰는 프로그램(htop 등)에서는 그 프로그램이 받습니다'],
    ['prefix [', '복사 모드', '키보드로 스크롤·선택할 때'],
    ['v / y', '(복사 모드) 선택 시작 / 복사하고 나가기', 'tmux 버퍼에 들어갑니다'],
    ['/ ?', '(복사 모드) 아래로 / 위로 찾기', 'n으로 다음 찾기'],
    ['q', '복사 모드 나가기', ''],
    ['prefix ]', 'tmux 버퍼 붙여넣기', 'tmux 안에서 복사한 것을 넣을 때'],
    ['마우스로 끌기', '셸 화면: tmux가 선택하고 놓으면 PC 클립보드로 복사', 'tmux가 클립보드로 보내 줍니다(set-clipboard)'],
    ['마우스로 끌기(Claude 전체 화면)', '앱이 그 화면 안에서만 선택하고 놓으면 PC 클립보드로 복사', 'Claude가 화면을 다시 그려도 끊기지 않습니다. 옆 화면 글자는 들어가지 않습니다'],
  ]],
  ['세션', '사이드바의 프로젝트와 작업 공간마다 tmux 세션이 하나씩 있습니다.', [
    ['prefix s', '세션 목록에서 고르기', ''],
    ['prefix ( / )', '이전 / 다음 세션', ''],
    ['prefix d', '떼어 내기(detach)', '모두 그대로 돌고, 다시 고르면 이어집니다'],
    ['prefix r', 'tmux 설정 다시 읽기', '/etc/tmux.conf와 ~/.tmux.conf'],
  ]],
  ['work-all 전용', '앱이 먼저 받는 키와 마우스 동작입니다.', [
    ['오른쪽 클릭', '붙여넣기, 선택한 글이 있으면 복사', '서버로는 보내지 않습니다(그래서 tmux의 화면 메뉴는 이 앱에서 열리지 않습니다)'],
    [keyLabel('V'), '붙여넣기', '클립보드에 스크린샷만 있으면 서버로 올리고 그 경로를 넣습니다'],
    ['Shift+끌기', '앱에서 글자 선택(놓으면 PC 클립보드로 복사)', '서버의 프로그램이 마우스를 쓸 때도 됩니다'],
    [keyLabel('C'), '선택한 글이 있으면 복사', IS_MAC ? 'Ctrl+C는 늘 서버로 갑니다(중단)' : '선택이 없으면 그대로 Ctrl+C(중단)'],
    ['Shift+Enter', 'Claude·Codex 입력창에서 줄바꿈', '셸에서는 Enter처럼 실행됩니다'],
    [keyLabel('W'), '탭 닫기', '서버에서 하던 작업은 계속됩니다'],
    [keyLabel('휠'), '터미널 글꼴 크기', '모든 터미널에 같이 적용되고 기억됩니다'],
    [keyLabel('Shift+↑ / ↓'), '펼친 프로젝트의 이전 / 다음 창, 도구', ''],
    ['탭 끌기', '터미널 영역 가장자리에 놓으면 나눠 보기, 가운데는 그 칸에 보기', ''],
  ]],
];
const TMUX_HELP_NOTES = [
  '탭을 닫거나 떼어 내기(prefix d)를 해도 Claude는 멈추지 않습니다. 정말 끝내려면 그 창에서 /exit 하거나 prefix x, prefix &로 닫습니다.',
  'Claude가 일하는 화면에서 prefix x를 누르면 작업 중에 끝나 버립니다.',
  '이 표는 서버 공용 설정(/etc/tmux.conf)을 따릅니다. 각자 ~/.tmux.conf에 단축키를 더했을 수 있습니다(prefix ?로 확인).',
];
function openTmuxHelp() {
  if (sub.open.has('tmuxhelp')) { activateSub('tmuxhelp'); return; }
  const view = el('div', 'tmuxhelp');
  view.appendChild(el('p', 'muted', '작업 서버의 창(터미널) 안에서 쓰는 단축키입니다. 몰라도 괜찮습니다. 화면 나누기·닫기, 탭 닫기 같은 일은 버튼과 메뉴로도 할 수 있습니다.'));
  const keys = (text) => {
    const td = el('td', 'keys');
    for (const [i, part] of text.split(' / ').entries()) {
      if (i) td.append(' / ');
      for (const [j, k] of part.split(' ').entries()) {
        if (j) td.append(' ');
        td.append(/^(prefix|[A-Za-z0-9|,&?:[\]()/+↑↓⇧⌘-]+|Space|…)$/.test(k) && !/[가-힣]/.test(k) ? el('kbd', null, k === 'prefix' ? 'Ctrl+b' : k) : k);
      }
    }
    return td;
  };
  for (const [title, note, rows] of TMUX_HELP) {
    const table = el('table');
    for (const [k, what, when] of rows) {
      const tr = el('tr');
      tr.append(keys(k), el('td', null, what), el('td', 'muted', when));
      table.appendChild(tr);
    }
    view.append(el('h3', null, title), el('p', 'muted', note), table);
  }
  const warn = el('ul', 'tmuxhelp-notes');
  for (const t of TMUX_HELP_NOTES) warn.appendChild(el('li', null, t));
  view.append(el('h3', null, '주의'), warn);
  addSub('tmuxhelp', view);
}

// 도구 > 사용량 현황: Claude and Codex tokens per AI login on the work server (main.js wa:team-usage,
// lib/teamusage.js): shared logins for everyone, personal ones only for their own server account; per AI and
// period, with a 30-day stacked chart. Read again every 60 s while the tab is showing.
const TU_COLORS = ['#3794ff', '#3fb950', '#d29922', '#f85149', '#a371f7', '#39c5cf', '#db61a2'];
const TU_OTHER = '#8b949e';
const fmtTok = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));
const fmtUsd = (c) => `$${c >= 100 ? Math.round(c).toLocaleString('en-US') : c.toFixed(2)}`;

function openTeamUsage() {
  if (sub.open.has('teamusage')) { activateSub('teamusage'); return; }
  const page = el('div', 'page teamusage');
  const head = el('div', 'page-head');
  const aiSeg = el('div', 'seg');
  const seg = el('div', 'seg');
  const groupSeg = el('div', 'seg');
  const controls = el('div', 'tu-controls');
  controls.append(aiSeg, groupSeg, seg);
  const bRefresh = el('button', null, '새로 읽기');
  const bClose = el('button', null, '닫기');
  const right = el('div', 'head-right');
  right.append(bRefresh, bClose);
  head.append(el('h1', null, '사용량 현황'), right);
  const status = el('div', 'muted tu-status');
  const body = el('div', 'tu-body');
  page.append(head, controls, status, body);
  showPage(page, 'teamusage');

  const PERIOD_KEYS = ['5h', 'today', '7d', '30d'];
  const AI_KEYS = ['claude', 'codex', 'other'];
  let period = load('wa.teamUsagePeriod', 'today');
  if (!PERIOD_KEYS.includes(period)) period = 'today';
  let ai = load('wa.teamUsageAi', 'claude');
  if (!AI_KEYS.includes(ai)) ai = 'claude';
  const GROUP_KEYS = ['login', 'user'];
  let group = load('wa.teamUsageGroup', 'login');
  if (!GROUP_KEYS.includes(group)) group = 'login';
  let gen = 0;
  let readAt = 0; // when the last read was asked for
  // Top rows (a login, or a tmux user) start open so who used how much shows at once; closed keeps the ones
  // folded by hand. Second-level rows (an account under a login, a login under an account) start closed.
  const closed = new Set(); // 't\t<group>\t<key>'
  const expanded = new Set(); // 'm\t<group>\t<key>\t<child>'
  const shown = () => subShown() && subActive() === 'teamusage';
  // Every 60 s, only while this tab is showing (its side panel open and this tab chosen); a tab shown again
  // reads at once when it is behind.
  const timer = setInterval(() => {
    if (!document.body.contains(page)) clearInterval(timer);
    else if (shown()) refresh(true);
  }, 60000);
  sub.open.get('teamusage').onActivate = () => { if (readAt && Date.now() - readAt > 60000) refresh(true); };
  const close = pageCloser(page, () => clearInterval(timer));
  bClose.addEventListener('click', close);
  bRefresh.addEventListener('click', () => refresh(true));

  const segment = (box, items, current, pick) => {
    for (const [key, label] of items) {
      const b = el('button', key === current ? 'on' : '', label);
      b.addEventListener('click', () => {
        if (b.classList.contains('on')) return;
        for (const x of box.children) x.classList.toggle('on', x === b);
        pick(key);
        refresh(false);
      });
      box.appendChild(b);
    }
  };
  segment(aiSeg, [['claude', 'Claude'], ['codex', 'Codex'], ['other', '기타']], ai, (k) => { ai = k; save('wa.teamUsageAi', ai); expanded.clear(); closed.clear(); });
  segment(groupSeg, [['login', 'AI 로그인별'], ['user', '서버 계정별']], group, (k) => { group = k; save('wa.teamUsageGroup', group); });
  segment(seg, PERIOD_KEYS.map((k, i) => [k, ['최근 5시간', '오늘', '최근 7일', '최근 30일'][i]]), period, (k) => { period = k; save('wa.teamUsagePeriod', period); });

  // The newest call wins: a period, AI or grouping change while a read runs drops the older answer.
  async function refresh(fresh) {
    const myGen = ++gen;
    readAt = Date.now();
    bRefresh.disabled = true;
    try {
      const r = await wa.teamUsage(period, fresh, ai, group);
      if (myGen !== gen) return;
      if (!r.installed) showMissing(false); else if (r.outdated) showMissing(true); else show(r);
    } catch (err) {
      if (myGen !== gen) return;
      status.className = 'muted tu-status warn';
      status.textContent = `읽지 못했습니다: ${errText(err)}`;
      // Restored at start before the server connects: try again soon rather than in a minute (only while
      // the tab is showing; a hidden one reads when it shows again).
      setTimeout(() => { if (myGen === gen && document.body.contains(page) && shown()) refresh(false); }, 10000);
    } finally {
      if (myGen === gen) bRefresh.disabled = false;
    }
  }

  function showMissing(outdated) {
    status.className = 'muted tu-status';
    status.textContent = '';
    body.replaceChildren(outdated
      ? card('서버 집계를 업데이트해야 합니다',
        el('p', 'muted', '서버의 wa-usage가 예전 버전이라 AI 로그인별 사용량을 만들지 않습니다. 관리자가 work-all 저장소 폴더에서 다시 설치하면 됩니다.'),
        el('code', 'tu-cmd', 'sudo bash server/install-usage.sh'))
      : card('아직 설치되지 않았습니다',
        el('p', 'muted', '작업 서버에 사용량 집계(wa-usage)가 없습니다. 관리자가 work-all 저장소 폴더에서 한 번 실행하면 1분마다 모든 계정의 Claude·Codex 대화 기록에서 토큰 수만 모읍니다.'),
        el('code', 'tu-cmd', 'sudo bash server/install-usage.sh')));
  }

  function show(r) {
    const s = r.summary;
    const stale = r.generatedAt == null || Date.now() - r.generatedAt > 10 * 60000;
    status.className = 'muted tu-status' + (stale ? ' warn' : '');
    status.textContent = (r.generatedAt == null ? '집계 시각을 알 수 없습니다' : `집계 ${fmtTime(r.generatedAt)}`) + (stale
      ? ' · 10분 넘게 바뀌지 않았거나 시각이 없습니다. 서버의 wa-usage.timer가 멈췄을 수 있습니다(systemctl status wa-usage.timer).' : ' · 1분마다 집계');
    const colors = new Map(s.series.keys.slice(0, TU_COLORS.length).map((l, i) => [l, TU_COLORS[i]]));
    const colorOf = (l) => colors.get(l) || TU_OTHER;
    // The own users/<account>.json: missing is normal (no personal login used); anything else is the server's.
    const mineNote = r.mine === 'error'
      ? el('div', 'tu-mine warn', '내 개인 사용량 파일을 읽지 못했습니다 (관리자: sudo bash server/install-usage.sh 다시 실행)')
      : r.mine === 'none' ? el('div', 'tu-mine muted', '개인 로그인 사용량 없음') : null;
    body.replaceChildren(table(s, colorOf), ...(mineNote ? [mineNote] : []), chart(s.series, colorOf, s.group), notes());
  }

  // Claude: API-price USD; Codex: tokens (no price table).
  const usdMode = (s) => s.metric === 'cost';

  function table(s, colorOf) {
    const t = el('table', 'tu-table');
    const hr = el('tr');
    const byUser = s.group === 'user';
    for (const [text, cls] of [[byUser ? '서버 계정' : 'AI 로그인 계정', ''], ['요청', 'num'], ['입력', 'num tok'], ['출력', 'num tok'], ['캐시 쓰기', 'num tok'], ['캐시 읽기', 'num tok'],
      [usdMode(s) ? 'API 환산' : '토큰 합계', 'num'], ['비중', 'share']]) {
      hr.appendChild(el('th', cls, text));
    }
    t.appendChild(hr);
    if (!s.rows.length) {
      const tr = el('tr', 'empty');
      const td = el('td', 'muted', `${s.label} 동안 ${{ codex: 'Codex', other: '기타 AI' }[s.ai] || 'Claude'} 사용 기록이 없습니다.`);
      td.colSpan = 8;
      tr.appendChild(td);
      t.appendChild(tr);
      return t;
    }
    const nums = (x) => [el('td', 'num', x.msgs.toLocaleString('en-US')), el('td', 'num tok', fmtTok(x.input)), el('td', 'num tok', fmtTok(x.output)),
      el('td', 'num tok', fmtTok(x.cacheWrite)), el('td', 'num tok', fmtTok(x.cacheRead))];
    const metric = (x, model) => {
      if (!usdMode(s)) {
        const td = el('td', 'num usd', fmtTok(x.tokens));
        td.title = `${s.ai === 'other' ? '기타 AI' : 'Codex'}는 단가표가 없어 금액 대신 토큰 합계(입력·출력·캐시)를 보여 줍니다`;
        return td;
      }
      if (model && !model.priced) return el('td', 'num usd muted', '단가 없음');
      const td = el('td', 'num usd', fmtUsd(x.cost));
      if (x.unpriced) td.title = `단가 없음 요청 ${x.unpriced}건은 금액에서 뺐습니다`;
      return td;
    };
    const shareCell = (pct, color) => {
      const td = el('td', 'share');
      const bar = el('span', 'tu-bar');
      const fill = el('span');
      fill.style.width = `${Math.min(100, pct).toFixed(1)}%`;
      fill.style.background = color;
      bar.appendChild(fill);
      td.append(bar, el('span', 'pct', `${pct.toFixed(1)}%`));
      return td;
    };
    const toggle = (key) => {
      if (expanded.has(key)) expanded.delete(key); else expanded.add(key);
      body.firstChild.replaceWith(table(s, colorOf));
    };
    const badge = (x) => el('span', 'tu-badge' + (x.personal ? ' personal' : ''), x.personal ? '개인 · 나만 보임' : '공용');
    // part: how much of the row above this one is, e.g. one tmux user's part of a shared Max login.
    const part = (x) => el('span', 'tu-part', byUser ? `이 계정의 ${x.part.toFixed(1)}%` : `이 로그인의 ${x.part.toFixed(1)}%`);
    for (const row of s.rows) {
      const top = byUser ? row.user : row.login;
      const tkey = `t\t${s.group}\t${top}`;
      const open = !closed.has(tkey);
      const tr = el('tr', 'tu-user' + (open ? ' open' : ''));
      const name = el('td', 'name');
      const dot = el('span', 'tu-dot');
      dot.style.background = colorOf(top);
      name.append(el('span', 'caret', open ? '▾' : '▸'), dot, top, ...(byUser ? [] : [badge(row)]));
      name.title = top;
      tr.append(name, ...nums(row), metric(row), shareCell(row.share, colorOf(top)));
      tr.title = byUser ? '눌러서 접기·펴기 (이 계정이 쓴 AI 로그인)' : '눌러서 접기·펴기 (이 로그인을 쓴 서버 계정)';
      tr.addEventListener('click', () => {
        if (closed.has(tkey)) closed.delete(tkey); else closed.add(tkey);
        body.firstChild.replaceWith(table(s, colorOf));
      });
      t.appendChild(tr);
      if (!open) continue;
      for (const k of byUser ? row.logins : row.users) {
        const child = byUser ? k.login : k.user;
        const mkey = `m\t${s.group}\t${top}\t${child}`;
        const ur = el('tr', 'tu-acct' + (expanded.has(mkey) ? ' open' : ''));
        const uname = el('td', 'name');
        uname.append(el('span', 'caret', expanded.has(mkey) ? '▾' : '▸'), child, ...(byUser ? [badge(k)] : []), part(k));
        uname.title = child;
        ur.append(uname, ...nums(k), metric(k), shareCell(k.share, colorOf(top)));
        ur.title = '눌러서 설정 폴더·모델별 보기';
        ur.addEventListener('click', () => toggle(mkey));
        t.appendChild(ur);
        if (!expanded.has(mkey)) continue;
        for (const f of k.folders) {
          const fr = el('tr', 'tu-folder');
          fr.append(el('td', 'name', f.folder), ...nums(f), metric(f), shareCell(f.share, colorOf(top)));
          t.appendChild(fr);
          for (const m of f.models) {
            const mr = el('tr', 'tu-model');
            mr.append(el('td', 'name', m.model), ...nums(m), metric(m, m), el('td', 'share'));
            t.appendChild(mr);
          }
        }
      }
    }
    const tot = el('tr', 'tu-total');
    tot.append(el('td', 'name', '합계'), ...nums(s.total), metric(s.total), el('td', 'share'));
    t.appendChild(tot);
    return t;
  }

  // 30 stacked bars, one per KST day, by login or tmux user (the 7 biggest, the rest as 기타): USD for Claude, tokens for Codex.
  function chart(series, colorOf, group) {
    const usd = series.metric === 'cost';
    const fmt = usd ? fmtUsd : fmtTok;
    const box = el('section', 'tu-chart');
    box.appendChild(el('h3', null, `최근 30일 일별 (${usd ? 'API 환산 USD' : '토큰'}, ${group === 'user' ? '서버 계정별' : '로그인 계정별'})`));
    const totals = series.days.map((_, i) => series.keys.reduce((a, l) => a + series.values[l][i], 0));
    const max = Math.max(...totals, 0);
    if (!max) { box.appendChild(el('p', 'muted', '최근 30일 동안 사용 기록이 없습니다.')); return box; }
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    const W = 300;
    const H = 100;
    const bw = W / series.days.length;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('class', 'tu-svg');
    series.days.forEach((day, i) => {
      let y = H;
      const parts = [];
      for (const l of series.keys) {
        const v = series.values[l][i];
        if (!(v > 0)) continue;
        parts.push(`${l} ${fmt(v)}`);
        const h = (v / max) * H;
        const rect = document.createElementNS(ns, 'rect');
        rect.setAttribute('x', String(i * bw + bw * 0.15));
        rect.setAttribute('width', String(bw * 0.7));
        rect.setAttribute('y', String(y - h));
        rect.setAttribute('height', String(h));
        rect.setAttribute('fill', colorOf(l));
        y -= h;
        svg.appendChild(rect);
      }
      // One hover area per day with the day's numbers.
      const hit = document.createElementNS(ns, 'rect');
      hit.setAttribute('x', String(i * bw));
      hit.setAttribute('width', String(bw));
      hit.setAttribute('y', '0');
      hit.setAttribute('height', String(H));
      hit.setAttribute('fill', 'transparent');
      const title = document.createElementNS(ns, 'title');
      title.textContent = `${day} · 합계 ${fmt(totals[i])}${parts.length ? '\n' + parts.join('\n') : ''}`;
      hit.appendChild(title);
      svg.appendChild(hit);
    });
    const axis = el('div', 'tu-axis');
    const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
    axis.append(el('span', null, md(series.days[0])), el('span', null, md(series.days[15])), el('span', null, '오늘'));
    const plot = el('div', 'tu-plot');
    plot.append(el('span', 'tu-max', fmt(max)), svg);
    const legend = el('div', 'tu-legend');
    const named = series.keys.filter((l) => colorOf(l) !== TU_OTHER);
    for (const l of named) {
      const it = el('span');
      const dot = el('span', 'tu-dot');
      dot.style.background = colorOf(l);
      it.append(dot, l);
      legend.appendChild(it);
    }
    if (named.length < series.keys.length) {
      const it = el('span');
      const dot = el('span', 'tu-dot');
      dot.style.background = TU_OTHER;
      it.append(dot, `기타 ${series.keys.length - named.length}개`);
      legend.appendChild(it);
    }
    box.append(plot, axis, legend);
    return box;
  }

  function notes() {
    const ul = el('ul', 'tu-notes');
    for (const t of [
      'API 환산 금액은 각 모델의 API 단가로 계산한 추정치입니다. 계정끼리 얼마나 쓰는지 비교하는 용도이고, 함께 쓰는 Max 구독의 사용 한도(%)가 아닙니다.',
      '단가표에 없는 모델은 토큰만 세고 금액에서 뺍니다(단가 없음). Codex는 단가표가 없어 토큰만 보여 주고, 입력은 캐시에서 읽은 부분을 뺀 값입니다.',
      'AI 로그인별 보기는 로그인 계정(Claude·ChatGPT 로그인 이메일) 아래에 그 로그인을 쓴 서버 계정과 그 로그인 안에서의 비중을, 서버 계정별 보기는 계정 아래에 그 계정이 쓴 로그인을 보여 줍니다. 둘째 줄을 누르면 설정 폴더와 모델이 나옵니다. 다른 사용자의 개인 로그인 사용량은 어느 보기에서도 보이지 않습니다. 서버가 1분마다 각 계정의 ~/.claude·~/.claude-*·~/.codex·~/.codex-*·~/.omo/agent 기록에서 토큰 수와 로그인 이메일만 모읍니다(대화 내용과 프로젝트 이름은 모으지 않음).',
      'omo 사용량은 응답한 모델에 따라 나눕니다. Claude 모델은 Claude에, OpenAI 모델은 Codex에, 그 밖의 모델(Kimi, GLM 등)은 기타에 ~/.omo 폴더로 잡습니다. omo는 여러 provider에 함께 로그인하므로 로그인은 unknown(개인)으로 보입니다.',
      '공용 로그인은 모든 계정이 봅니다. 그 밖의 개인 로그인 사용량은 그 서버 계정만 봅니다(개인 · 나만 보임). 어느 로그인을 공용으로 둘지는 관리자가 서버에서 정하고, 공용 집계는 서버가 그 폴더에서 그 로그인을 처음 본 뒤의 사용량부터입니다(그 전 사용량은 그 계정에만 unknown으로 보임).',
      '로그인 이메일은 각 서버 계정의 설정 폴더에 남은 로그인 정보에서 읽습니다. 그 계정 스스로 남긴 값이라, 바꿔 적어도 영향은 자기 사용량이 어느 줄에 잡히는지뿐입니다.',
      '시간대는 한국 시간입니다. 최근 5시간은 한 시간 단위(지금 시간대를 포함한 5개)이고, 오늘·7일·30일은 날짜 단위입니다. Haiku 5.5의 10만 토큰이 넘는 프롬프트는 긴 문맥 단가(@long)로 계산합니다.',
    ]) ul.appendChild(el('li', null, t));
    return ul;
  }

  refresh(false);
}

// 도구 > 접속·명령 기록 (wa-admin members): the logins (time, address, method) and commands (time, address,
// folder, command) of one account the server records and one KST day, newest first, from server/wa-audit's
// files (main.js wa:audit-*, lib/audit.js). 500 commands a page; read again every 60 s while the tab shows
// its first page.
// Control and format characters (ESC, RLO, zero-width ...) in recorded text shown as escapes, so a command
// cannot hide or reorder what the page shows.
function visible(text) {
  return String(text).replace(/[\p{Cc}\p{Cf}]/gu, (c) => {
    if (c === '\n') return '\\n';
    if (c === '\t') return '\\t';
    const n = c.codePointAt(0);
    return n < 0x100 ? `\\x${n.toString(16).padStart(2, '0')}` : `\\u${n.toString(16).padStart(4, '0')}`;
  });
}

function openAudit() {
  if (sub.open.has('audit')) { activateSub('audit'); return; }
  const page = el('div', 'page audit');
  const head = el('div', 'page-head');
  const bRefresh = el('button', null, '새로 읽기');
  const bClose = el('button', null, '닫기');
  const right = el('div', 'head-right');
  right.append(bRefresh, bClose);
  head.append(el('h1', null, '접속·명령 기록'), right);
  const selAccount = el('select');
  const selDay = el('select');
  const selIp = el('select');
  const q = el('input');
  q.type = 'text';
  q.placeholder = '명령·폴더·실행 파일 검색';
  q.spellcheck = false;
  q.maxLength = 200;
  const rootOnly = check('root 권한(sudo)만', 'auRoot', false);
  const controls = el('div', 'au-controls');
  controls.append(selAccount, selDay, selIp, q, rootOnly);
  const status = el('div', 'muted au-status');
  const body = el('div', 'au-body');
  page.append(head, controls, status, body);
  showPage(page, 'audit');
  controls.hidden = true;

  let st = null; // status.json of the server
  let account = load('wa.auditAccount', '');
  let date = '';
  let offset = 0;
  let gen = 0;
  let readAt = 0;
  let last = null; // { key, stamp } of the day shown: a timed read of the same file unchanged keeps it
  const shown = () => subShown() && subActive() === 'audit';
  const timer = setInterval(() => {
    if (!document.body.contains(page)) clearInterval(timer);
    else if (shown() && offset === 0) refresh(true);
  }, 60000);
  sub.open.get('audit').onActivate = () => { if (readAt && Date.now() - readAt > 60000 && offset === 0) refresh(true); };
  bClose.addEventListener('click', pageCloser(page, () => clearInterval(timer)));
  bRefresh.addEventListener('click', () => refresh());
  selAccount.addEventListener('change', () => { account = selAccount.value; save('wa.auditAccount', account); date = ''; selIp.value = ''; offset = 0; refresh(); });
  selDay.addEventListener('change', () => { date = selDay.value; selIp.value = ''; offset = 0; refresh(); });
  selIp.addEventListener('change', () => { offset = 0; refresh(); });
  rootOnly.querySelector('input').addEventListener('change', () => { offset = 0; refresh(); });
  let typing = null;
  q.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => { offset = 0; refresh(); }, 400); });

  const fmtClock = (ms) => {
    const d = new Date(ms);
    const two = (x) => String(x).padStart(2, '0');
    return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  };
  const fmtSize = (n) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)}MB` : n >= 1024 ? `${Math.round(n / 1024)}KB` : `${n}B`);
  const say = (text, warn) => { status.className = 'muted au-status' + (warn ? ' warn' : ''); status.textContent = text; };
  const message = (title, ...children) => { controls.hidden = true; body.replaceChildren(card(title, ...children)); };
  const cmdLine = (text) => el('code', 'au-install', text);
  const options = (sel, items, current) => {
    sel.replaceChildren(...items.map(([v, label]) => { const o = el('option', null, label); o.value = v; return o; }));
    sel.value = items.some(([v]) => v === current) ? current : (items[0] || [''])[0];
  };

  // The newest call wins: a change while a read runs drops the older answer.
  async function refresh(timed) {
    const my = ++gen;
    readAt = Date.now();
    bRefresh.disabled = true;
    try {
      const r = await wa.auditStatus();
      if (my !== gen) return;
      if (!statusOk(r)) return;
      st = r.status;
      const accounts = [];
      for (const u of st.users || []) if (u && u.name && !accounts.includes(u.name)) accounts.push(u.name);
      for (const n of Object.keys(st.days || {})) if (!accounts.includes(n)) accounts.push(n);
      if (!accounts.length) { message('기록할 계정이 없습니다', el('p', 'muted', '서버의 wa-audit에 계정이 정해지지 않았습니다.'), cmdLine('sudo bash server/install-audit.sh <계정>')); return; }
      if (!accounts.includes(account)) account = accounts[0];
      options(selAccount, accounts.map((n) => [n, n]), account);
      const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
      const days = ((st.days || {})[account] || []).map((d) => d.date).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse();
      if (!days.includes(today)) days.unshift(today);
      if (!days.includes(date)) date = days[0];
      const sizes = new Map(((st.days || {})[account] || []).map((d) => [d.date, d.size]));
      options(selDay, days.map((d) => [d, `${d}${d === today ? ' (오늘)' : ''}${sizes.has(d) ? ` · ${fmtSize(sizes.get(d))}` : ''}`]), date);
      controls.hidden = false;
      const ip = selIp.value;
      const req = { account, date, ip, q: q.value, root: rootOnly.querySelector('input').checked, offset };
      const key = JSON.stringify(req);
      if (timed && last && last.key === key) req.known = last.stamp;
      const d = await wa.auditDay(req);
      if (my !== gen) return;
      if (d.state === 'unreadable') { unreadable(d.group); return; }
      if (d.state !== 'ok') throw new Error(`서버 응답: ${d.state}`);
      if (d.unchanged) return;
      last = d.day.stamp ? { key, stamp: d.day.stamp } : null;
      show(d.day, ip);
    } catch (err) {
      if (my !== gen) return;
      say(`읽지 못했습니다: ${errText(err)}`, true);
    } finally {
      if (my === gen) bRefresh.disabled = false;
    }
  }

  // false when there is nothing to show yet (the page says why).
  function statusOk(r) {
    if (r.state === 'ok') {
      const s = r.status || {};
      const warn = [];
      const at = Number(s.generated_at) * 1000;
      if (!(at > 0) || Date.now() - at > 5 * 60000) warn.push('수집이 5분 넘게 멈춰 있습니다(systemctl status wa-audit.timer)');
      if (s.auditd === 'missing') warn.push('auditd 로그가 없습니다. auditd가 돌고 있는지 확인하세요(systemctl status auditd)');
      if (s.lost_at) warn.push(`${fmtTime(s.lost_at * 1000)}에 수집이 auditd 로그 보관분을 놓쳐 그 사이 기록이 빠졌을 수 있습니다`);
      for (const w of s.warnings || []) warn.push(visible(String(w)));
      const sp = s.space || {};
      if (sp.low_at && Date.now() - sp.low_at * 1000 < 86400000) {
        warn.push(`${fmtTime(sp.low_at * 1000)}에 디스크 여유가 ${fmtSize(sp.floor || 0)}보다 적어 기록을 쓰지 않았습니다(지금 여유 ${fmtSize(sp.free || 0)})`);
      }
      if (sp.cap_at && Date.now() - sp.cap_at * 1000 < 86400000) warn.push(`${fmtTime(sp.cap_at * 1000)}에 기록 전체 한도(${fmtSize(sp.cap || 0)})를 넘어 기록을 쓰지 않았습니다`);
      if (s.line_errors) warn.push(`마지막 수집에서 읽지 못한 로그 줄 ${s.line_errors}개(journalctl -u wa-audit.service)`);
      const kept = s.retention_days ? ` · ${s.retention_days}일 보관` : '';
      say((at > 0 ? `수집 ${fmtTime(at)} · 1분마다${kept}` : '수집 시각을 알 수 없습니다') + (warn.length ? ` · ${warn.join(' · ')}` : ''), warn.length > 0);
      return true;
    }
    say('');
    if (r.state === 'none') {
      message('아직 설치되지 않았습니다',
        el('p', 'muted', '작업 서버에 접속·명령 기록이 설치되지 않았습니다.\n관리자가 아래 두 명령을 한 번 실행하면, 지정한 계정의 접속 IP와 명령을 1분마다 모읍니다.'),
        cmdLine('sudo NEEDRESTART_MODE=l apt-get install auditd'), el('br'), cmdLine('sudo bash server/install-audit.sh <계정>'));
    } else if (r.state === 'unreadable') {
      unreadable(r.group);
    } else if (r.state === 'nostatus') {
      message('첫 수집을 기다리는 중입니다', el('p', 'muted', '설치는 됐지만 서버가 아직 한 번도 수집하지 않았습니다. 1분쯤 뒤에 새로 읽기를 누르세요(journalctl -u wa-audit.service).'));
    } else {
      message('기록 상태를 읽지 못했습니다', el('p', 'muted', `서버의 /var/lib/wa-audit/status.json을 확인해야 합니다 (${r.state}).`));
    }
    return false;
  }

  function unreadable(group) {
    say('');
    message('기록을 읽을 권한이 없습니다', el('p', 'muted', group === 'member'
      ? '이 계정은 wa-admin 그룹에 들어 있지만, 지금 서버 연결은 그룹에 들기 전에 로그인한 것이라 아직 권한이 붙지 않았습니다. work-all을 다시 시작하면(새 로그인) 읽을 수 있습니다.'
      : '접속·명령 기록은 wa-admin 그룹 구성원만 읽습니다(/var/lib/wa-audit, root:wa-admin 0750). 관리자에게 그룹 추가를 요청하세요. 추가된 뒤에는 work-all을 다시 시작해야 합니다.'));
  }

  const ipText = (r) => r.ip || (r.via === 'cron' ? 'cron' : r.via && r.via !== 'ssh' ? visible(r.via) : '알 수 없음');
  const base = (p) => String(p || '').split('/').pop();
  // The program name as the command gave it (argv[0], the first word of the shell-quoted line).
  const argv0 = (cmd) => {
    const m = /^'((?:[^']|'"'"')*)'/.exec(cmd) || /^(\S+)/.exec(cmd) || [];
    return String(m[1] || '').replace(/'"'"'/g, "'");
  };
  // argv[0] is whatever the caller chose: when it does not name the program run (exe), the exe shows too.
  // The same program: the same file name, or that name with a version suffix (python -> python3, python3 ->
  // python3.12; not python3-x or vim.basic), and a login shell's leading '-' (-bash -> bash).
  const sameProgram = (cmd, exe) => {
    const a = base(argv0(cmd)).replace(/^-/, '');
    const b = base(exe);
    if (!exe || !a) return true;
    return b === a || (b.startsWith(a) && /^\.?\d[\d.]*$/.test(b.slice(a.length)));
  };
  const KIND = { login: '접속', logout: '종료', login_failed: '실패' };

  function show(day, ip) {
    // IP filter: the addresses of the day's commands and logins, most used first.
    const counts = new Map(Object.entries(day.ips || {}));
    for (const l of day.logins) { const k = l.ip || '-'; if (!counts.has(k)) counts.set(k, 0); }
    const ips = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    options(selIp, [['', 'IP 전체'], ...ips.map(([k, n]) => [k, `${k === '-' ? '알 수 없음' : k} (${n})`])], ip);
    const lost = Number(((st && st.dropped) || {})[`${account}/${date}.jsonl`]) || 0;
    const lostNote = lost ? [el('p', 'au-dropped', `이 날 기록 ${lost.toLocaleString('en-US')}건은 쓰지 못했습니다(하루 256MB, 전체 한도 또는 디스크 여유 부족).`)] : [];
    if (!day.exists) {
      body.replaceChildren(...lostNote, el('p', 'muted au-empty', `${date}의 기록이 없습니다.`));
      return;
    }
    const parts = [...lostNote];
    // Logins of the day, newest first. A failure from an sshd that let the same connection in later is marked
    // (a client offering several keys fails on the first ones).
    const okPids = new Set(day.logins.filter((l) => l.type === 'login' && l.pid != null).map((l) => l.pid));
    const lt = el('table', 'au-table');
    const lh = el('tr');
    for (const h of ['시각', '종류', 'IP', '방법', '세션', '터미널']) lh.appendChild(el('th', null, h));
    lt.appendChild(lh);
    for (const l of day.logins.slice(0, 1000)) {
      const tr = el('tr', `au-${l.type}`);
      const kind = KIND[l.type] || l.type;
      const kindCell = el('td', null, kind);
      if (l.type === 'login_failed' && okPids.has(l.pid)) { kindCell.textContent = '실패 → 성공'; kindCell.title = '같은 접속이 다른 인증(예: 다음 키)으로 들어왔습니다'; }
      tr.append(el('td', 'num', fmtClock(l.t)), kindCell, el('td', null, ipText(l) + (l.port ? `:${l.port}` : '')), el('td', null, visible(l.method || '')),
        el('td', 'num', l.ses != null ? String(l.ses) : ''), el('td', null, visible(l.tty || '')));
      lt.appendChild(tr);
    }
    if (!day.logins.length) {
      const tr = el('tr', 'empty');
      const td = el('td', 'muted', ip ? '이 IP의 접속 기록이 없습니다.' : '이 날의 접속 기록이 없습니다(전날 로그인한 세션이나 work-all 창(tmux) 안에서 실행한 명령은 아래에 나옵니다).');
      td.colSpan = 6;
      tr.appendChild(td);
      lt.appendChild(tr);
    }
    parts.push(el('h3', null, `접속 ${day.logins.length}건`), lt);

    const from = day.matched ? offset + 1 : 0;
    const to = offset + day.execs.length;
    const filtered = day.matched !== day.total;
    parts.push(el('h3', null, `명령 ${filtered ? `${day.matched.toLocaleString('en-US')}건 (전체 ${day.total.toLocaleString('en-US')}건 중)` : `${day.total.toLocaleString('en-US')}건`}`));
    const ct = el('table', 'au-table au-cmds');
    const ch = el('tr');
    for (const h of ['시각', 'IP', '세션', '터미널', '실행 계정', '폴더', '명령']) ch.appendChild(el('th', null, h));
    ct.appendChild(ch);
    for (const e of day.execs) {
      const tr = el('tr', e.euid === 0 ? 'au-root' : '');
      const cmd = el('td', 'au-cmd');
      if (!sameProgram(e.cmd || '', e.exe)) cmd.appendChild(el('span', 'au-exe', `[${visible(e.exe)}] `));
      cmd.appendChild(document.createTextNode(visible(e.cmd || '')));
      cmd.title = `${visible(e.exe || '')}${e.trunc ? '\n(잘림: 4096자 또는 인자가 너무 많음)' : ''}\npid ${e.pid} · 부모 ${e.ppid}`;
      if (e.trunc) cmd.appendChild(el('span', 'au-trunc', ' …'));
      const who = e.euser && e.euser !== account ? e.euser : e.euid != null && e.euid !== e.uid ? String(e.euid) : '';
      const cwd = el('td', 'au-cwd', visible(e.cwd || ''));
      cwd.title = visible(e.cwd || '');
      tr.append(el('td', 'num', fmtClock(e.t)), el('td', null, ipText(e)), el('td', 'num', e.ses != null ? String(e.ses) : ''), el('td', null, visible(e.tty || '')),
        el('td', who ? 'au-as' : null, visible(who)), cwd, cmd);
      ct.appendChild(tr);
    }
    if (!day.execs.length) {
      const tr = el('tr', 'empty');
      const td = el('td', 'muted', filtered ? '조건에 맞는 명령이 없습니다.' : '이 날 실행한 명령이 없습니다.');
      td.colSpan = 7;
      tr.appendChild(td);
      ct.appendChild(tr);
    }
    parts.push(ct);
    if (day.matched > day.execs.length) {
      const nav = el('div', 'au-nav');
      const prev = el('button', null, '← 최근');
      const next = el('button', null, '이전 기록 →');
      prev.disabled = offset === 0;
      next.disabled = to >= day.matched || offset + 500 > 20000;
      prev.addEventListener('click', () => { offset = Math.max(0, offset - 500); refresh(); });
      next.addEventListener('click', () => { offset += 500; refresh(); });
      nav.append(prev, el('span', 'muted', `${from.toLocaleString('en-US')}–${to.toLocaleString('en-US')} / ${day.matched.toLocaleString('en-US')}`), next);
      parts.push(nav);
    }
    parts.push(notes());
    body.replaceChildren(...parts);
  }

  function notes() {
    const ul = el('ul', 'tu-notes');
    for (const t of [
      '서버의 auditd가 이 계정으로 로그인한 세션(ssh, 콘솔, cron)에서 시작한 모든 프로그램을 기록하고, 1분마다 계정·날짜(한국 시간)별 파일로 모읍니다. 명령의 IP는 그 프로세스가 속한 로그인 세션의 접속 주소입니다.',
      'work-all 창(tmux)이나 screen 안에서 실행한 명령은 그 tmux를 처음 띄운 로그인의 세션과 IP로 남습니다. 나중에 다른 곳에서 다시 열어도(attach) 바뀌지 않습니다. auditd 설치 전에 열린 세션은 IP를 알 수 없습니다.',
      'sudo로 실행한 명령은 실행 계정이 root로 보입니다(빨간 줄). 컨테이너 안에서 실행된 명령, docker가 띄운 프로세스, 시스템 서비스는 로그인 세션이 아니라서 기록되지 않습니다. docker exec 같은 명령 자체는 남습니다.',
      '명령과 인자만 남기고 환경 변수는 남기지 않습니다. 비밀번호를 명령 인자로 쳤다면 그대로 기록되니 인자로 비밀번호를 넣지 마세요. 명령은 4096자까지 보관합니다.',
      '프로그램 실행만 남습니다. 셸 내장 명령(cd, echo, export 등)과 리다이렉션(>, |의 연결), mysql·python·vim 같은 대화형 프로그램 안에서 입력한 내용, sftp·scp로 주고받은 파일은 남지 않습니다. 명령 앞의 [경로]는 실제로 실행된 파일이 명령에 적힌 이름과 다를 때 붙습니다.',
      '이 기록은 wa-admin 구성원만 읽습니다. sudo 권한이 있는 계정은 auditd나 기록 자체를 멈추거나 지울 수 있으므로, 그런 명령도 실행 전까지는 여기에 남습니다.',
    ]) ul.appendChild(el('li', null, t));
    return ul;
  }

  refresh();
}

function openTodo() {
  if (sub.open.has('todo')) { activateSub('todo'); return; }
  const view = el('div', 'todo-view');
  const tabs = el('div', 'note-tabs');
  const add = el('form', 'todo-add');
  const input = el('input');
  input.placeholder = '할 일을 입력하고 Enter';
  input.spellcheck = false;
  add.appendChild(input);
  // 미완료 / 진행중 / 완료 / 전체, and a search over the text and the detail (every word must appear, any case).
  // 진행중 (doing) is an open item being worked on now; 미완료 counts it too, and checking it done clears it.
  const bar = el('div', 'todo-filter');
  const seg = el('div', 'seg');
  const FILTERS = [['open', '미완료'], ['doing', '진행중'], ['done', '완료'], ['all', '전체']];
  let filter = load('wa.todoFilter', 'open');
  if (!FILTERS.some(([k]) => k === filter)) filter = 'open';
  const fButtons = new Map(FILTERS.map(([k, label]) => {
    const b = el('button');
    b.type = 'button';
    b.append(el('span', null, label), el('span', 'n'));
    b.addEventListener('click', () => { filter = k; save('wa.todoFilter', k); draw(); });
    return [k, b];
  }));
  seg.append(...fButtons.values());
  const search = el('input', 'search');
  search.type = 'search';
  search.placeholder = `검색 (${keyLabel('F')})`;
  search.spellcheck = false;
  search.addEventListener('input', () => draw());
  search.addEventListener('keydown', (e) => { if (e.key === 'Escape' && search.value) { e.stopPropagation(); search.value = ''; draw(); } });
  // 정렬: by day (newest or oldest first) or by 우선순위; kept on this PC.
  const sortSel = el('select', 'sort');
  sortSel.title = '정렬';
  for (const [k, label] of TODO_SORTS) { const o = el('option', null, label); o.value = k; sortSel.appendChild(o); }
  let sort = load('wa.todoSort', 'new');
  if (!TODO_SORTS.some(([k]) => k === sort)) sort = 'new';
  sortSel.value = sort;
  sortSel.addEventListener('change', () => { sort = sortSel.value; save('wa.todoSort', sort); draw(); });
  bar.append(seg, search, sortSel);
  view.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') { e.preventDefault(); search.focus(); search.select(); } });
  const list = el('ul', 'todo-list');
  const foot = el('div', 'todo-foot');
  const count = el('span', 'muted');
  const bClear = el('button', null, '완료 항목 지우기');
  foot.append(count, bClear);
  view.append(tabs, add, bar, list, foot);
  addSub('todo', view);

  let key = null;
  let items = [];
  const persist = () => wa.todosWrite(key, items).catch((err) => flash('할 일을 저장하지 못했습니다: ' + errText(err)));
  const keys = () => noteKeys(); // 공통 + the current project (same as the notes)

  function draw() {
    tabs.replaceChildren(...keys().map((k) => {
      const b = el('button', k.key === key ? 'on' : '', k.label);
      b.addEventListener('click', () => show(k.key));
      return b;
    }));
    const words = todoWords(search.value);
    const found = items.filter((x) => todoMatch(x, words));
    const nDone = found.filter((x) => x.done).length;
    const nDoing = found.filter((x) => x.doing && !x.done).length;
    for (const [k, b] of fButtons) {
      b.className = k === filter ? 'on' : '';
      b.lastChild.textContent = String(k === 'open' ? found.length - nDone : k === 'doing' ? nDoing : k === 'done' ? nDone : found.length);
    }
    const want = (x) => (filter === 'open' ? !x.done : filter === 'doing' ? x.doing && !x.done : filter === 'done' ? x.done : true) && found.includes(x);
    const rows = [];
    for (const g of todoGroups(items, sort)) {
      const shown = g.items.filter(want);
      if (!shown.length) continue; // a group with nothing to show gets no header either
      const left = g.items.filter((x) => !x.done).length;
      const n = el('span', 'n', `${left}/${g.items.length}`);
      n.title = `남은 ${left}개 / 전체 ${g.items.length}개`;
      const head = el('li', 'day');
      head.append(el('span', 'label', g.label), n);
      rows.push(head, ...shown.flatMap((x) => itemRows(x, g.key)));
    }
    const empty = words.length ? '찾는 항목이 없습니다' : !items.length ? '할 일이 없습니다'
      : filter === 'open' ? '모두 끝냈습니다' : filter === 'doing' ? '진행중인 항목이 없습니다' : filter === 'done' ? '완료한 항목이 없습니다' : '할 일이 없습니다';
    list.replaceChildren(...(rows.length ? rows : [el('li', 'muted empty', empty)]));
    const left = items.filter((x) => !x.done).length;
    const doing = items.filter((x) => x.doing && !x.done).length;
    count.textContent = `${left}개 남음` + (doing ? ` (진행중 ${doing}개)` : '') + ` · 완료 ${items.length - left}개`;
  }

  // The dragged item's group (a day or a 우선순위): dragover can't read the payload, and a drop only
  // reorders within one group.
  let dragGroup = null;
  // Items whose detail is shown (a press on the title), and those whose detail is being edited (its pencil);
  // both survive redraws and tab switches.
  const opened = new Set();
  const editing = new Set();

  function toggleDetail(x) {
    if (opened.has(x.id)) { opened.delete(x.id); editing.delete(x.id); } else opened.add(x.id);
    draw();
  }
  function editDetail(x, on) {
    if (on) { opened.add(x.id); editing.add(x.id); } else editing.delete(x.id);
    draw();
    if (on) {
      const ta = list.querySelector(`li.detail[data-id="${CSS.escape(x.id)}"] textarea`);
      if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    }
  }

  // The item row, plus its detail in a row of its own (not draggable, so text selection works): read only,
  // with a pencil to edit it, or the editor (saved as you type; Esc or 완료 ends the editing).
  function itemRows(x, group) {
    const rows = [itemRow(x, group)];
    if (!opened.has(x.id)) return rows;
    const li = el('li', 'detail');
    li.dataset.id = x.id;
    if (editing.has(x.id)) {
      const ta = el('textarea');
      ta.value = x.note || '';
      ta.placeholder = '내용 (Esc로 마치기)';
      ta.spellcheck = false;
      ta.rows = Math.min(12, Math.max(3, ta.value.split('\n').length + 1));
      let timer = null;
      const flush = () => { clearTimeout(timer); timer = null; const v = ta.value.slice(0, 5000); if (v !== (x.note || '')) { x.note = v; persist(); } };
      ta.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(flush, 500); });
      ta.addEventListener('blur', flush);
      ta.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.isComposing) { e.stopPropagation(); flush(); editDetail(x, false); } });
      const bDone = el('button', 'note-done', '완료');
      bDone.title = '내용 수정 마치기 (Esc)';
      bDone.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus: blur would save twice
      bDone.addEventListener('click', () => { flush(); editDetail(x, false); });
      const box = el('div', 'note-edit');
      box.append(ta, bDone);
      li.appendChild(box);
    } else {
      const note = x.note || '';
      const shown = el('div', 'note-view' + (note.trim() ? '' : ' muted'));
      if (note.trim()) shown.append(...todoMarked(note, todoWords(search.value)));
      else shown.textContent = '내용이 없습니다. 연필을 눌러 씁니다.';
      const bEdit = iconButton('pencil', '내용 수정', 'todo-ib');
      bEdit.addEventListener('click', () => editDetail(x, true));
      li.append(shown, bEdit);
    }
    dropOn(li, x, group, 1);
    rows.push(li);
    return rows;
  }

  // 높음 / 보통 / 낮음 / 없음 at the pointer, for x.
  function priMenu(e, x) {
    showMenu(e, [...TODO_PRI.map(([k, label]) => ({ label: (x.pri === k ? '✓ ' : '') + `우선순위 ${label}`, run: () => { x.pri = k; persist(); draw(); } })),
      { label: (x.pri ? '' : '✓ ') + '우선순위 없음', run: () => { delete x.pri; persist(); draw(); } }]);
  }

  // A dragged item dropped on x's row goes before x; on x's open detail row (offset 1), right after x.
  function dropOn(node, x, group, offset) {
    node.addEventListener('dragover', (e) => { if (dragGroup === group && [...e.dataTransfer.types].includes('application/x-wa-todo')) e.preventDefault(); });
    node.addEventListener('drop', (e) => {
      const from = e.dataTransfer.getData('application/x-wa-todo');
      const moving = items.find((y) => y.id === from);
      if (!moving || moving === x || dragGroup !== group) return;
      e.preventDefault();
      e.stopPropagation();
      items = items.filter((y) => y !== moving);
      items.splice(items.indexOf(x) + offset, 0, moving);
      persist();
      draw();
    });
  }

  function itemRow(x, group) {
    const doing = !!x.doing && !x.done;
    const li = el('li', x.done ? 'done' : doing ? 'doing' : '');
    li.draggable = true;
    li.dataset.id = x.id;
    // 완료: an icon button (a circle, ticked when done) in place of a checkbox.
    const bDone = iconButton(x.done ? 'todoDone' : 'todoOpen', x.done ? '완료 취소' : '완료로 표시', 'todo-ib todo-check' + (x.done ? ' on' : ''));
    bDone.addEventListener('click', () => { x.done = !x.done; if (x.done) delete x.doing; persist(); draw(); });
    const words = todoWords(search.value);
    // The title: a press shows or hides the detail; the pencil edits it.
    const text = el('span', 'text');
    const textIn = keepText(el('span')); // the to-do as written; the span's title is ours
    textIn.append(...todoMarked(x.text, words));
    text.append(textIn);
    text.title = opened.has(x.id) ? '눌러서 내용 닫기' : '눌러서 내용 보기';
    text.tabIndex = 0;
    text.addEventListener('click', () => toggleDetail(x));
    text.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleDetail(x); } });
    const editTitle = () => {
      const ed = el('input', 'edit');
      ed.value = x.text;
      text.replaceWith(ed);
      ed.focus();
      ed.select();
      // Swap the span back instead of redrawing: a redraw on blur would eat the click that caused it (≡, ×).
      let closed = false;
      const done = (ok) => {
        if (closed) return;
        closed = true;
        if (ok && ed.value.trim()) { x.text = ed.value.trim().slice(0, 500); persist(); }
        textIn.textContent = x.text;
        ed.replaceWith(text);
      };
      ed.addEventListener('keydown', (e) => { if (e.isComposing) return; if (e.key === 'Enter') done(true); if (e.key === 'Escape') { e.stopPropagation(); done(false); } });
      ed.addEventListener('blur', () => done(true));
    };
    const body = el('div', 'body');
    const line = el('div', 'line');
    const pri = TODO_PRI.find(([k]) => k === x.pri);
    if (pri) {
      const badge = el('span', 'pri-badge pri-' + pri[0], pri[1]);
      badge.title = `우선순위 ${pri[1]} · 눌러서 바꾸기`;
      badge.addEventListener('click', (e) => priMenu(e, x));
      line.appendChild(badge);
    }
    if (doing) line.appendChild(el('span', 'doing-badge', '진행중'));
    line.appendChild(text);
    body.appendChild(line);
    const note = (x.note || '').trim();
    if (note && !opened.has(x.id)) {
      // The detail's first line, or its first line with a search word in it.
      const line = note.split('\n').find((l) => words.some((w) => l.toLowerCase().includes(w))) || note.split('\n')[0];
      const pre = el('div', 'note');
      pre.append(...todoMarked(line, words));
      pre.title = note;
      pre.addEventListener('click', () => toggleDetail(x));
      body.appendChild(pre);
    }
    // ▶: mark the open item as 진행중 or take the mark off (a done item has none).
    const bDoing = el('button', 'x doing-btn' + (doing ? ' on' : ''), '▶');
    bDoing.title = doing ? '진행중 해제' : '진행중으로 표시';
    bDoing.hidden = !!x.done;
    bDoing.addEventListener('click', () => { if (x.doing) delete x.doing; else x.doing = true; persist(); draw(); });
    const bPri = iconButton('flag', '우선순위', 'todo-ib x pri-btn' + (pri ? ' pri-' + pri[0] : ''));
    bPri.addEventListener('click', (e) => priMenu(e, x));
    const bTitle = iconButton('pencil', '제목 수정', 'todo-ib x');
    bTitle.addEventListener('click', editTitle);
    const del = el('button', 'x', '×');
    del.title = '지우기';
    del.addEventListener('click', () => { items = items.filter((y) => y !== x); opened.delete(x.id); editing.delete(x.id); persist(); draw(); });
    // Drag to reorder, within the same group only: another group's rows don't accept the drop.
    li.addEventListener('dragstart', (e) => { e.dataTransfer.setData('application/x-wa-todo', x.id); dragGroup = group; li.classList.add('dragging'); });
    li.addEventListener('dragend', () => { dragGroup = null; li.classList.remove('dragging'); });
    dropOn(li, x, group, 0);
    li.append(bDone, body, bPri, bDoing, bTitle, del);
    return li;
  }

  async function show(k) {
    key = k;
    save('wa.todoKey', k);
    items = await wa.todosRead(k);
    draw();
  }

  add.addEventListener('submit', (e) => {
    e.preventDefault();
    const t = input.value.trim();
    if (!t) return;
    items.unshift({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text: t.slice(0, 500), done: false, at: Date.now() });
    input.value = '';
    // The new item shows: no search hides it, and 완료 moves to 미완료.
    search.value = '';
    if (filter === 'done') { filter = 'open'; save('wa.todoFilter', filter); }
    persist();
    draw();
  });
  bClear.addEventListener('click', async () => {
    const n = items.filter((x) => x.done).length;
    if (!n || !await askYes(`완료 항목 ${n}개를 지울까요?`, '지우기')) return;
    items = items.filter((x) => !x.done);
    persist();
    draw();
  });
  const want = load('wa.todoKey', '_common');
  show(keys().some((k) => k.key === want) ? want : '_common');
  input.focus();
}

// --- chat (side panel tab): messages between the app's users on this server ------------------------

let chatUnread = 0;
// msgs: what the list shows (to draw it again when a nickname or photo changes); profiles: account ->
// { nick, avatar } (main.js loadChatProfiles), the messages keep the account the server stamped.
const chatView = { el: null, list: null, me: null, msgs: [], profiles: {}, meBtn: null };

function chatTime(ts) {
  const d = new Date(ts);
  const two = (n) => String(n).padStart(2, '0');
  const today = new Date().toDateString() === d.toDateString();
  return (today ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + `${two(d.getHours())}:${two(d.getMinutes())}`;
}

const chatNick = (user) => (chatView.profiles[user] && chatView.profiles[user].nick) || '';
// A round photo, or the name's first letter on a colour picked from the account name.
function chatAvatar(user, cls = 'chat-avatar') {
  const pr = chatView.profiles[user];
  if (pr && /^data:image\/(png|jpeg|webp);base64,/.test(pr.avatar || '')) {
    const img = el('img', cls);
    img.src = pr.avatar;
    img.alt = '';
    return img;
  }
  const name = chatNick(user) || user;
  let h = 0;
  for (const c of user) h = (h * 31 + c.charCodeAt(0)) % 360;
  const d = el('span', cls + ' letter', [...name][0] || '?');
  d.style.background = `hsl(${h}, 45%, 38%)`;
  return d;
}

function chatRow(m) {
  const li = el('li', m.user === chatView.me ? 'mine' : '');
  const nick = chatNick(m.user);
  const head = el('div', 'chat-head');
  const who = el('span', 'chat-user', nick || m.user);
  who.title = `계정 ${m.user}`;
  head.append(who);
  if (nick && nick !== m.user) head.append(el('span', 'chat-id', m.user)); // the stamped account, always shown
  head.append(el('span', 'chat-time', chatTime(m.ts)));
  const body = el('div', 'chat-body');
  body.append(head, keepText(el('div', 'chat-text', m.text)));
  li.append(chatAvatar(m.user), body);
  return li;
}

function chatAppend(messages) {
  chatView.msgs.push(...messages);
  chatView.msgs.splice(0, Math.max(0, chatView.msgs.length - 300));
  if (!chatView.list) return;
  const atBottom = chatView.list.scrollHeight - chatView.list.scrollTop - chatView.list.clientHeight < 40;
  chatView.list.querySelector('.empty')?.remove();
  for (const m of messages) chatView.list.appendChild(chatRow(m));
  if (atBottom || messages.some((m) => m.user === chatView.me)) chatView.list.scrollTop = chatView.list.scrollHeight;
}

// Nicknames or photos changed: the rows are drawn again, staying at the bottom when they were.
function chatRedraw() {
  chatMeButton();
  const list = chatView.list;
  if (!list || !chatView.msgs.length) return;
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  list.replaceChildren(...chatView.msgs.map(chatRow));
  if (atBottom) list.scrollTop = list.scrollHeight;
}

function chatMeButton() {
  const b = chatView.meBtn;
  if (!b || !chatView.me) return;
  b.replaceChildren(chatAvatar(chatView.me, 'chat-avatar small'), el('span', null, chatNick(chatView.me) || '내 프로필'));
  b.title = `내 프로필 (계정 ${chatView.me}): 닉네임과 사진을 정합니다`;
}

// A picked image as a 96 px square JPEG (the middle of it), small enough for the shared profile file.
// Read as a data URL: the page's CSP allows data: images, not blob: ones.
function chatPhoto(file) {
  return new Promise((resolve, reject) => {
    if (file.size > 20 * 1024 * 1024) { reject(new Error('20MB보다 큰 사진은 쓸 수 없습니다')); return; }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('사진을 읽지 못했습니다'));
    reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const size = 96;
      const c = document.createElement('canvas');
      c.width = size;
      c.height = size;
      const side = Math.min(img.naturalWidth, img.naturalHeight);
      c.getContext('2d').drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size);
      let q = 0.85;
      let out = c.toDataURL('image/jpeg', q);
      while (out.length > 55000 && q > 0.3) { q -= 0.15; out = c.toDataURL('image/jpeg', q); }
      resolve(out);
    };
    img.onerror = () => reject(new Error('이미지를 읽지 못했습니다'));
    img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// 내 프로필: the nickname and photo others see with this account's messages (the account stays shown too).
function chatProfileDialog() {
  const { box, close } = modalBox('내 프로필');
  const cur = chatView.profiles[chatView.me] || {};
  let avatar = cur.avatar || '';
  const preview = el('div', 'chat-profile-photo');
  const drawPreview = () => {
    preview.replaceChildren();
    if (avatar) { const img = el('img', 'chat-avatar large'); img.src = avatar; img.alt = ''; preview.append(img); } else preview.append(chatAvatar(chatView.me, 'chat-avatar large'));
    bClear.hidden = !avatar;
  };
  const file = Object.assign(el('input'), { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif' });
  file.hidden = true;
  const bPick = el('button', null, '사진 선택');
  const bClear = el('button', null, '사진 지우기');
  bPick.addEventListener('click', () => file.click());
  bClear.addEventListener('click', () => { avatar = ''; drawPreview(); });
  file.addEventListener('change', async () => {
    const f = file.files && file.files[0];
    file.value = '';
    if (!f) return;
    try { avatar = await chatPhoto(f); drawPreview(); } catch (err) { error.textContent = errText(err); }
  });
  const photoRow = el('div', 'chat-profile-row');
  const photoBtns = el('div', 'buttons');
  photoBtns.append(bPick, bClear);
  photoRow.append(preview, photoBtns, file);
  const nick = Object.assign(el('input'), { value: cur.nick || '', maxLength: 20, spellcheck: false, placeholder: chatView.me });
  const field = el('label', 'field');
  field.append(el('span', null, '닉네임 (20자까지, 비우면 계정 이름)'), nick);
  const note = el('p', 'muted', `메시지에는 닉네임과 함께 계정(${chatView.me})이 작게 표시됩니다.`);
  const error = el('p', 'ses-error');
  const buttons = el('div', 'buttons');
  const ok = el('button', 'primary', '저장');
  const no = el('button', null, '취소');
  buttons.append(ok, no);
  box.append(photoRow, field, note, error, buttons);
  drawPreview();
  nick.focus();
  let busy = false;
  const submit = async () => {
    if (busy) return;
    busy = true;
    ok.disabled = true;
    error.textContent = '';
    try {
      chatView.profiles = await wa.chatProfileSet({ nick: nick.value.trim(), avatar });
      chatRedraw();
      close();
      flash('프로필을 저장했습니다', 'info');
    } catch (err) { error.textContent = errText(err); } finally { busy = false; ok.disabled = false; }
  };
  ok.addEventListener('click', submit);
  nick.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); } });
  no.addEventListener('click', close);
}

async function openChat() {
  if (sub.open.has('chat')) { activateSub('chat'); return; }
  const view = el('div', 'chat-view');
  const list = el('ul', 'chat-list');
  const form = el('form', 'chat-form');
  const box = el('textarea');
  box.placeholder = '메시지 입력 (Enter 보내기, Shift+Enter 줄바꿈)';
  box.rows = 2;
  const bSend = el('button', 'primary', '보내기');
  form.append(box, bSend);
  const note = el('div', 'chat-note muted');
  const notify = el('label', 'chat-notify');
  const notifyBox = el('input');
  notifyBox.type = 'checkbox';
  notify.title = '창을 보고 있지 않을 때 새 메시지를 알림으로 띄웁니다. 꺼도 안 읽은 수는 표시됩니다.';
  notify.append(notifyBox, el('span', null, '새 메시지 알림'));
  const meBtn = el('button', 'chat-me');
  meBtn.type = 'button';
  meBtn.addEventListener('click', () => chatProfileDialog());
  chatView.meBtn = meBtn;
  note.append(meBtn, el('span', 'chat-about', '이 서버의 workshare 그룹 사용자끼리 대화합니다(공유 폴더에 저장).'), notify);
  view.append(list, note, form);
  chatView.el = view;
  chatView.list = list;
  addSub('chat', view);
  const h = await wa.chatHistory();
  chatView.me = h.me;
  chatView.profiles = h.profiles || {};
  chatView.msgs = [];
  chatMeButton();
  notifyBox.checked = h.notify !== false;
  notifyBox.addEventListener('change', async () => {
    try {
      notifyBox.checked = await wa.chatNotify(notifyBox.checked);
      flash(notifyBox.checked ? '채팅 알림을 켰습니다' : '채팅 알림을 껐습니다. 안 읽은 수는 계속 표시됩니다', 'info');
    } catch (err) { notifyBox.checked = !notifyBox.checked; flash('알림 설정을 저장하지 못했습니다: ' + errText(err)); }
  });
  list.replaceChildren();
  if (h.error) list.appendChild(el('li', 'empty muted', '채팅을 열 수 없습니다: ' + h.error));
  else if (!h.messages.length) list.appendChild(el('li', 'empty muted', '아직 메시지가 없습니다'));
  chatAppend(h.messages);
  list.scrollTop = list.scrollHeight;
  const sendNow = async () => {
    const text = box.value.trim();
    if (!text) return;
    bSend.disabled = true;
    try { await wa.chatSend(text); box.value = ''; } catch (err) { flash('보내지 못했습니다: ' + errText(err)); } finally { bSend.disabled = false; box.focus(); }
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); sendNow(); });
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendNow(); } });
  box.focus();
}

// --- 주의 표시, 알림 기록, 내 MR -----------------------------------------------------------------------
// A window whose agent asks (tree `awaiting`, lib/hub.js, a question or permission prompt nobody typed into since)
// gets a ring around its cell and an accent dot on its tab and sidebar row; one whose turn just ended (event 'stop',
// 작업 종료) only a quiet dot (askingOf / finishedOf). Ctrl+Shift+U goes to the next waiting window, questions first.
// 알림 기록 lists this run's notices; 내 MR the watched pipelines.

const awaitingOf = (tab) => {
  if (!tab || tab.kind !== 'window') return null;
  const p = projectOf(tab.session);
  const w = p && p.windows.find((x) => x.index === tab.window);
  return askOf(w); // renderer/common.js: a pane showing a menu asks too, as in the sidebar
};

// Rings on the cells whose window waits.
function renderAttention() {
  for (const c of allCells()) {
    cellEl(c);
    const a = awaitingOf(c.tab);
    c.el.classList.toggle('attn', mode === 'tmux' && !!a && a.event !== 'stop'); // a finished turn gets no ring
  }
}

function gotoNextWaiting() {
  const n = WaAttention.next(WaAttention.waiting(tree, askOf), current && current.kind === 'window' ? current : null);
  if (!n) { flash('응답을 기다리는 창이 없습니다', 'info'); return; }
  selectWindow(n.session, n.window);
}

// 알림 기록 (main.js alerts): newest first; a click goes to the window, or opens the pipeline page.
let alertList = [];
let alertsUnread = 0;
let alertsDraw = null; // the open tab's redraw
const ALERT_EVENT = { stop: '답변 끝', prompt: '확인 요청' };

function alertTime(ms) {
  const d = new Date(ms);
  const two = (x) => String(x).padStart(2, '0');
  const today = new Date().toDateString() === d.toDateString();
  return (today ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + `${two(d.getHours())}:${two(d.getMinutes())}`;
}

function alertRow(a) {
  let head;
  let go;
  let cls = 'alert-item';
  if (a.kind === 'pipeline') {
    head = a.title;
    cls += ' pl-' + a.status;
    go = a.url ? () => wa.openUrl(a.url) : null;
  } else {
    const p = projectOf(a.session);
    const w = p && a.window != null && p.windows.find((x) => x.index === a.window);
    head = `${p ? p.name : a.session}${a.window == null ? '' : ` · ${w ? w.name : '#' + a.window}`} · ${a.app} ${ALERT_EVENT[a.event] || '알림'}`;
    cls += a.event === 'prompt' ? ' ag-prompt' : ' ag-stop';
    go = () => {
      const to = w ? a.window : p && (p.windows.find((x) => x.claude) || p.windows[0] || {}).index;
      if (to != null) selectWindow(a.session, to); else flash('그 창은 이제 없습니다');
    };
  }
  const li = el('li', cls);
  const top = el('div', 'alert-top');
  top.append(el('span', 'alert-dot'), el('span', 'alert-head', head), el('span', 'alert-time', alertTime(a.at)));
  li.append(top);
  if (a.body) li.append(keepText(el('div', 'alert-body', a.body)));
  if (go) { li.classList.add('go'); li.title = a.kind === 'pipeline' ? '누르면 파이프라인 페이지를 엽니다' : '누르면 그 창으로 갑니다'; li.addEventListener('click', go); }
  return li;
}

function openAlerts() {
  if (sub.open.has('alerts')) { activateSub('alerts'); return; }
  const page = el('div', 'page alerts');
  const head = el('div', 'page-head');
  const bClear = el('button', null, '모두 지우기');
  const bClose = el('button', null, '닫기');
  const right = el('div', 'head-right');
  right.append(bClear, bClose);
  head.append(el('h1', null, '알림 기록'), right);
  const list = el('ul', 'alert-list');
  page.append(head, el('p', 'muted', 'AI가 답변을 마쳤거나 확인을 묻는 알림, 내 MR 파이프라인 결과입니다. 앱을 끄면 지워집니다. ' + keyLabel('Shift+U') + '는 응답을 기다리는 다음 창으로 갑니다.'), list);
  alertsDraw = () => {
    list.replaceChildren(...(alertList.length ? [...alertList].reverse().map(alertRow) : [el('li', 'muted alert-empty', '알림이 없습니다')]));
  };
  showPage(page, 'alerts');
  const close = pageCloser(page, () => { alertsDraw = null; });
  bClose.addEventListener('click', close);
  bClear.addEventListener('click', async () => { await wa.alertsClear().catch(() => {}); alertList = []; alertsDraw?.(); });
  page.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  sub.open.get('alerts').onActivate = () => { alertsUnread = 0; alertsDraw?.(); render(); };
  alertsUnread = 0;
  alertsDraw();
  wa.alerts().then((l) => { alertList = Array.isArray(l) ? l : []; alertsDraw?.(); }).catch(() => {});
  render();
}

function onAlert(a) {
  alertList.push(a);
  if (alertList.length > 200) alertList.shift();
  if (subActive() === 'alerts') alertsDraw?.(); else { alertsUnread++; render(); }
}

// 내 MR (main.js mrState): read-only; a row opens its pipeline page (or the MR) in the browser.
let mrSt = { rows: [], unseen: 0, on: true, connected: false, error: null, updatedAt: null };
let mrDraw = null;
const PL_WORDS = { success: '성공', failed: '실패', canceled: '취소', running: '실행 중', pending: '대기', created: '생성됨', preparing: '준비 중',
  waiting_for_resource: '자원 대기', scheduled: '예약됨', manual: '수동 실행 대기', skipped: '건너뜀' };

function mrRow(r) {
  const st = r.pipeline ? r.pipeline.status : 'none';
  const li = el('li', 'mr-item pl-' + st);
  const top = el('div', 'alert-top');
  top.append(el('span', 'alert-dot'), keepText(el('span', 'alert-head', `${String(r.project).split('/').pop()} !${r.iid} ${r.title}`)),
    el('span', 'mr-state', r.pipeline ? PL_WORDS[st] || st : '파이프라인 없음'));
  li.append(top, el('div', 'alert-body', r.kind === 'merged' ? `병합됨 · ${r.branch} push 파이프라인` : `${r.branch} · ${r.project}`));
  const url = (r.pipeline && r.pipeline.url) || r.url;
  if (url) { li.classList.add('go'); li.title = r.pipeline && r.pipeline.url ? '누르면 파이프라인 페이지를 엽니다' : '누르면 MR 페이지를 엽니다'; li.addEventListener('click', () => wa.openUrl(url)); }
  return li;
}

function openMr() {
  if (sub.open.has('mr')) { activateSub('mr'); return; }
  const page = el('div', 'page mrs');
  const head = el('div', 'page-head');
  const bRefresh = el('button', null, '새로 읽기');
  const bClose = el('button', null, '닫기');
  const right = el('div', 'head-right');
  right.append(bRefresh, bClose);
  head.append(el('h1', null, '내 MR'), right);
  const status = el('p', 'muted');
  const bAgain = el('button', 'primary', '다시 연결');
  bAgain.title = '배포 현황의 GitLab 연결에서 토큰을 다시 넣습니다';
  bAgain.addEventListener('click', () => openDeploy());
  const list = el('ul', 'alert-list');
  page.append(head, status, bAgain, list);
  mrDraw = () => {
    const s = mrSt;
    bAgain.hidden = !s.auth;
    if (s.auth) { status.textContent = 'GitLab이 토큰을 받지 않아(만료되었거나 취소됨) 확인을 멈췄습니다. 다시 연결하면 이어서 봅니다.'; list.replaceChildren(...s.rows.map(mrRow)); return; }
    const when = s.updatedAt ? ` · 마지막 확인 ${alertTime(s.updatedAt)}` : '';
    status.textContent = !s.on ? '설정 > 도구와 알림에서 GitLab MR 파이프라인 완료 알림을 켜면 봅니다.'
      : !s.connected ? '배포 현황에서 GitLab에 연결하면 내가 올린 MR의 파이프라인을 지켜봅니다.'
        : `내가 올린 열린 MR과 내가 병합한 뒤의 push 파이프라인입니다. 끝나면 알림을 띄웁니다. 실행 중이면 1분마다, 아니면 더 드물게 확인합니다${when}.`
          + (s.error ? `\n확인하지 못했습니다: ${s.error}` : '');
    list.replaceChildren(...(s.rows.length ? s.rows.map(mrRow) : s.on && s.connected ? [el('li', 'muted alert-empty', s.updatedAt ? '열린 MR이 없습니다' : '읽는 중입니다')] : []));
  };
  showPage(page, 'mr');
  const close = pageCloser(page, () => { mrDraw = null; });
  bClose.addEventListener('click', close);
  bRefresh.addEventListener('click', () => wa.mrRefresh().catch((err) => flash(errText(err))));
  page.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  sub.open.get('mr').onActivate = () => { if (mrSt.unseen) wa.mrSeen().catch(() => {}); };
  mrDraw();
  wa.mrState().then(onMr).catch(() => {});
  if (mrSt.unseen) wa.mrSeen().catch(() => {});
}

function onMr(s) {
  if (!s) return;
  mrSt = s;
  if (subActive() === 'mr' && s.unseen) { wa.mrSeen().catch(() => {}); return; } // seen at once; the answer redraws
  mrDraw?.();
  render();
}

function setupAttention() {
  wa.onAlert(onAlert);
  wa.onMr(onMr);
  wa.mrState().then(onMr).catch(() => {});
  wa.alerts().then((l) => { if (Array.isArray(l)) alertList = l; }).catch(() => {});
  // Outside the terminals (a page, the sidebar); inside one, keyHandler takes it and marks it handled.
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || !appMod(e) || !e.shiftKey || e.code !== 'KeyU' || e.isComposing) return;
    e.preventDefault();
    if (!e.repeat && mode === 'tmux') gotoNextWaiting();
  });
}

wa.onChat((messages) => {
  chatAppend(messages);
  if (subActive() !== 'chat') {
    chatUnread += messages.filter((m) => m.user !== chatView.me).length;
    if (chatUnread) render();
  }
});
wa.onChatOpen(() => openChat());
wa.onChatProfiles((p) => { chatView.profiles = p || {}; chatRedraw(); });

main();
