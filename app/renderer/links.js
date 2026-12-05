// Web links in a terminal. Loaded by index.html and btop.html before the page's script, which calls
// setupLinks(term, open) for each xterm. http(s) URLs in the text (a link provider) and OSC 8 hyperlinks (the
// terminal's linkHandler) open in the PC's default browser on Ctrl+click only; open() goes to the main process
// ('wa:open-external'), which takes http and https only as well. A plain click or a drag stays xterm's (selection,
// or a mouse report to tmux). tmux redraws a long line as separate rows, so xterm's isWrapped is often not set on
// its continuation: a row whose last column holds a URL character is joined with the next row when that one goes
// on with a URL character from column 0 (rowJoins), up to LINK_ROWS rows and LINK_MAX characters.
'use strict';

const LINK_MAX = 2048; // characters in a link, and in a run of joined rows
const LINK_ROWS = 8; // rows joined into one run at most
// A Mac's Ctrl+click is a right click: Cmd+click there (the handler takes either).
// btop.html loads this without common.js: the OS from navigator here.
const LINK_HINT = `${/^Mac/.test(String((typeof navigator !== 'undefined' && navigator.platform) || '')) ? '⌘' : 'Ctrl+'}클릭으로 브라우저에서 열기`;
// What ends a URL: whitespace, quotes, angle brackets, 한글 and other CJK text written right after it (CJK
// punctuation and brackets such as 」 included), box drawing (a tmux pane border).
const LINK_STOP = '\\s"\'`<>\\u2018\\u2019\\u201c\\u201d\\u1100-\\u11ff\\u2500-\\u259f\\u2e80-\\u9fff\\ua960-\\ua97f\\uac00-\\ud7ff\\uf900-\\ufaff\\ufe30-\\ufe4f\\uff00-\\uffef';
const LINK_STOP_RE = new RegExp(`[${LINK_STOP}]`);
const LINK_RE = new RegExp(`(?<![\\w+.-])https?://[^${LINK_STOP}]+`, 'gi');

const linkChar = (ch) => !!ch && !LINK_STOP_RE.test(ch);

// --- server file paths --------------------------------------------------------------------------------------
// A path to a file directly in one of the server's file areas (~/outbox/name, /home/<user>/inbox/name,
// /srv/share/name: the folders the files page receives from) is received to the PC and opened on Ctrl+click.
// The prefixes come from main ('wa:file-areas'); only those paths are underlined. A name is whatever runs on up
// to whitespace, a quote, an angle bracket, box drawing or a '/', 한글 and other letters included; sentence
// punctuation, CJK punctuation and unbalanced closing brackets after it are not part of it.
const FILE_HINT = `${/^Mac/.test(String((typeof navigator !== 'undefined' && navigator.platform) || '')) ? '⌘' : 'Ctrl+'}클릭으로 PC에 받아서 열기`;
const PATH_STOP_RE = /[\s"'`<>\u2018\u2019\u201c\u201d\u2500-\u259f]/;
const PATH_RUN_RE = /[^\s"'`<>\u2018\u2019\u201c\u201d\u2500-\u259f\u3001\u3002\u3009\u300b\u300d\u300f\u3011\uff09\uff3d/]+/y;
const PATH_BEFORE_RE = /[\w./~-]/; // a path starts where no path character comes right before it
const pathChar = (ch) => !!ch && !PATH_STOP_RE.test(ch);

function trimName(s) {
  while (s) {
    const last = s[s.length - 1];
    const open = { ')': '(', ']': '[', '}': '{' }[last];
    const count = (c) => s.split(c).length - 1;
    if (!'.,;:!?'.includes(last) && !/[\u3001-\u3003\u3008-\u3011\uff01\uff09\uff0c\uff0e\uff1a\uff1b\uff1f\uff3d]/.test(last) && !(open && count(last) > count(open))) break;
    s = s.slice(0, -1);
  }
  return s;
}

// The area paths in a text: [{ start, end, rawEnd, url }] (url is the path), end exclusive after trimming.
function findAreaPaths(text, prefixes) {
  const out = [];
  for (const prefix of prefixes) {
    for (let at = text.indexOf(prefix); at >= 0; at = text.indexOf(prefix, at + 1)) {
      if (at > 0 && PATH_BEFORE_RE.test(text[at - 1])) continue;
      PATH_RUN_RE.lastIndex = at + prefix.length;
      const m = PATH_RUN_RE.exec(text);
      if (!m || text[PATH_RUN_RE.lastIndex] === '/') continue; // nothing after the folder, or a deeper path
      const name = trimName(m[0]);
      if (!name || name === '.' || name === '..' || name.length + prefix.length > LINK_MAX) continue;
      const end = at + prefix.length + name.length;
      if (out.some((o) => at < o.end && end > o.start)) continue; // two prefixes on one path
      out.push({ start: at, end, rawEnd: at + prefix.length + m[0].length, url: text.slice(at, end) });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

// What a kind of link looks for: URLs, or the paths under `prefixes`.
const urlKind = { chars: linkChar, find: findUrls };
const pathKind = (prefixes) => ({ chars: pathChar, find: (text) => findAreaPaths(text, prefixes) });
const kindOf = (kind) => (kind ? pathKind(kind.prefixes) : urlKind);

// An http or https URL with a host, at most LINK_MAX long: the only links opened.
function webUrl(s) {
  if (typeof s !== 'string' || s.length > LINK_MAX) return false;
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
  } catch { return false; }
}

// Drops sentence punctuation after a URL and closing brackets without an opening one in it, so
// "(https://x.org/a_(b))." keeps its balanced parentheses.
function trimUrl(s) {
  const count = (c) => s.split(c).length - 1;
  while (s) {
    const last = s[s.length - 1];
    const open = { ')': '(', ']': '[', '}': '{' }[last];
    if (!'.,;:!?'.includes(last) && !(open && count(last) > count(open))) break;
    s = s.slice(0, -1);
  }
  return s;
}

// The web URLs in a text: [{ start, end, rawEnd, url }], end exclusive after trimming, rawEnd before.
function findUrls(text) {
  const out = [];
  for (const m of text.matchAll(LINK_RE)) {
    const url = trimUrl(m[0]);
    if (webUrl(url)) out.push({ start: m.index, end: m.index + url.length, rawEnd: m.index + m[0].length, url });
  }
  return out;
}

// A row is { text, starts, wrapped }: starts[i] is the 0-based column of text[i] (one per cell, so the text's
// index when left out; a wide character takes two cells), wrapped is xterm's isWrapped (it goes on from the row
// before).
const colOf = (row, i) => (row.starts ? row.starts[i] : i);

// Whether row b goes on from row a: xterm says so, or a's last column holds a URL character and b starts with one.
function rowJoins(a, b, cols, chars = linkChar) {
  if (!a || !b) return false;
  if (b.wrapped) return true;
  const k = a.text.length - 1;
  return k >= 0 && colOf(a, k) === cols - 1 && chars(a.text[k]) && colOf(b, 0) === 0 && chars(b.text[0]);
}

// The links in consecutive rows, the first of them buffer row `first` (0-based), joined into runs by rowJoins.
// Ranges as xterm takes them: 1-based, end inclusive, may span rows. A URL reaching the end of a run cut short by
// the caps is left out, since its rest is not known.
function findLinks(rows, cols, first = 0, kindArg) {
  const kind = kindOf(kindArg);
  const links = [];
  for (let i = 0; i < rows.length;) {
    let text = '';
    const at = []; // at[k]: [row index, column] of text[k]
    let n = 0;
    let cut = false;
    for (;;) {
      const row = rows[i + n];
      for (let k = 0; k < row.text.length; k++) at.push([i + n, colOf(row, k)]);
      text += row.text;
      n++;
      const next = rows[i + n];
      if (!rowJoins(row, next, cols, kind.chars)) break;
      if (n >= LINK_ROWS || text.length + next.text.length > LINK_MAX) { cut = true; break; }
    }
    for (const u of kind.find(text)) {
      if (cut && u.rawEnd === text.length) continue;
      const s = at[u.start];
      const e = at[u.end - 1];
      links.push({ url: u.url, range: { start: { x: s[1] + 1, y: first + s[0] + 1 }, end: { x: e[1] + 1, y: first + e[0] + 1 } } });
    }
    i += n;
  }
  return links;
}

// The links on buffer row y (0-based), including those that start or end on rows joined to it. rowAt(i) gives
// row i, or null past the buffer.
function linksAround(rowAt, y, cols, kindArg) {
  const kind = kindOf(kindArg);
  if (!rowAt(y)) return [];
  let first = y;
  while (first > 0 && y - first < LINK_ROWS - 1 && rowJoins(rowAt(first - 1), rowAt(first), cols, kind.chars)) first--;
  const rows = [rowAt(first)];
  while (rows.length < y - first + LINK_ROWS) {
    const next = rowAt(first + rows.length);
    if (!rowJoins(rows[rows.length - 1], next, cols, kind.chars)) break;
    rows.push(next);
  }
  return findLinks(rows, cols, first, kindArg).filter((l) => l.range.start.y <= y + 1 && l.range.end.y >= y + 1);
}

// --- in the page --------------------------------------------------------------------------------------------

// One row of the xterm buffer as findLinks reads it.
function termRow(line, cols, cell) {
  let text = '';
  const starts = [];
  for (let x = 0; x < cols; x++) {
    if (!line.getCell(x, cell)) break;
    if (cell.getWidth() === 0) continue; // the second cell of a wide character
    const ch = cell.getChars() || ' ';
    for (let i = 0; i < ch.length; i++) starts.push(x);
    text += ch;
  }
  return { text, starts, wrapped: line.isWrapped };
}

// One tooltip for every terminal of the page, by the pointer; it takes no mouse events, so selection is untouched.
let linkTipEl = null;
function linkTip(e, text) {
  if (!linkTipEl) {
    linkTipEl = document.createElement('div');
    linkTipEl.className = 'term-link-tip';
    document.body.appendChild(linkTipEl);
  }
  linkTipEl.textContent = text;
  linkTipEl.hidden = false;
  const r = linkTipEl.getBoundingClientRect();
  linkTipEl.style.left = `${Math.max(0, Math.min(e.clientX + 12, window.innerWidth - r.width - 4))}px`;
  linkTipEl.style.top = `${e.clientY + 20 + r.height > window.innerHeight ? Math.max(0, e.clientY - r.height - 8) : e.clientY + 20}px`;
}
function linkTipHide() { if (linkTipEl) linkTipEl.hidden = true; }

// files (optional): { prefixes: () => the area prefixes now, open: (path) => ... } adds the server file paths.
function setupLinks(term, open, files) {
  const activate = (e, url) => {
    if (!(e.ctrlKey || e.metaKey) || !webUrl(url)) return;
    linkTipHide();
    open(url);
  };
  // OSC 8: the text shown may differ from the target, so the tooltip names the target.
  term.options.linkHandler = {
    activate,
    hover: (e, url) => linkTip(e, `${url}\n${LINK_HINT}`),
    leave: linkTipHide,
    allowNonHttpProtocols: false,
  };
  term.registerLinkProvider({
    provideLinks(y, callback) {
      const buf = term.buffer.active;
      const cell = buf.getNullCell();
      const rows = new Map();
      const rowAt = (i) => {
        if (!rows.has(i)) { const line = buf.getLine(i); rows.set(i, line ? termRow(line, term.cols, cell) : null); }
        return rows.get(i);
      };
      const links = linksAround(rowAt, y - 1, term.cols);
      callback(links.length ? links.map((l) => ({
        range: l.range, text: l.url, decorations: { underline: true, pointerCursor: false },
        activate, hover: (e) => linkTip(e, LINK_HINT), leave: linkTipHide,
      })) : undefined);
    },
  });
  if (!files) return;
  term.registerLinkProvider({
    provideLinks(y, callback) {
      const prefixes = files.prefixes();
      if (!prefixes.length) { callback(undefined); return; }
      const buf = term.buffer.active;
      const cell = buf.getNullCell();
      const rows = new Map();
      const rowAt = (i) => {
        if (!rows.has(i)) { const line = buf.getLine(i); rows.set(i, line ? termRow(line, term.cols, cell) : null); }
        return rows.get(i);
      };
      const links = linksAround(rowAt, y - 1, term.cols, { prefixes });
      callback(links.length ? links.map((l) => ({
        range: l.range, text: l.url, decorations: { underline: true, pointerCursor: false },
        activate: (e) => { if (!(e.ctrlKey || e.metaKey)) return; linkTipHide(); files.open(l.url); },
        hover: (e) => linkTip(e, FILE_HINT), leave: linkTipHide,
      })) : undefined);
    },
  });
}

// --- '!' commands -------------------------------------------------------------------------------------------
// Claude Code asks for a command to be run in its shell mode as a line starting with "! ". In a tmux terminal a
// plain click on such a line types the command into the input box of the Claude in that pane, Enter left to the
// person (renderer.js typeCommand, lib/assistact.js 'type' with the guards). Rows are arrays of cells, one string per
// column ('' for the second column of a wide character). A pane is the run of columns between tmux's borders. Claude
// wraps a long line itself: a row goes on with the next one when that one starts at the command's column (or one
// further, the space a full row pushed down), is not a new item, and its first word would not have fitted in what was
// left of the row before. Joined with nothing when the row before was full to the pane's edge, the command's column
// is kept and the word around the break is longer than the row (a path broken mid-word), else with one space.
const BANG_MAX = 1000; // characters in a command
const BANG_ROWS = 12; // rows of one command at most
const BANG_HINT = '클릭하면 이 명령을 Claude 입력창에 넣습니다 (Enter는 직접 누르세요)';
const BANG_BORDER = /^[│┃║]$/;

const segText = (cells, a, b) => cells.slice(a, b + 1).join('');
// The last column holding something in a..b, or a - 1.
const lastCol = (cells, a, b) => { let k = b; while (k >= a && cells[k] === ' ') k--; return k; };
const firstCol = (cells, a, b) => { let k = a; while (k <= b && cells[k] === ' ') k++; return k <= b ? k : -1; };
// Columns of the word starting at a (rightwards) or ending at b (leftwards), within s..e.
const wordRight = (cells, a, e) => { let k = a; while (k <= e && cells[k] !== ' ') k++; return k - a; };
const wordLeft = (cells, b, s) => { let k = b; while (k >= s && cells[k] !== ' ') k--; return b - k; };
// A row that starts something else: another command, a bullet or list item, Claude's marks, a rule or a table.
const newItem = (cells, f, e) => /^(! |[⏺●❯•─│┌└├]|[-*] |\d+[.)] )/.test(segText(cells, f, Math.min(e, f + 3)));

// The commands starting on a row: [{ at, s, e }], `at` the column of '!', s..e the pane's columns.
function bangStarts(cells) {
  const out = [];
  let s = 0;
  for (let x = 0; x <= cells.length; x++) {
    if (x < cells.length && !BANG_BORDER.test(cells[x])) continue;
    const e = x - 1;
    let a = firstCol(cells, s, e);
    if (a >= 0 && (cells[a] === '⏺' || cells[a] === '●')) { // the first line of a message
      a++;
      while (a <= e && (cells[a] === '' || cells[a] === ' ')) a++;
    }
    if (a >= 0 && a + 2 <= e && a - s <= 12 && cells[a] === '!' && cells[a + 1] === ' ' && cells[a + 2] !== ' ') out.push({ at: a, s, e });
    s = x + 1;
  }
  return out;
}

// The command starting at row r (from bangStarts), with each row's columns: { text, rows: [{ a, b }] }, or null
// when it runs past the caps.
function bangCommand(rowAt, r, { at, s, e }) {
  const first = rowAt(r);
  const rows = [{ a: at, b: lastCol(first, at, e) }];
  let text = segText(first, at, rows[0].b);
  for (let k = r + 1; ; k++) {
    const cells = rowAt(k);
    if (!cells) break;
    const f = firstCol(cells, s, e);
    if (f < 0 || f < at || f > at + 1 || newItem(cells, f, e)) break; // a blank row, another indent, a new item
    const prev = rowAt(k - 1);
    const end = rows[rows.length - 1].b;
    const gap = e - end;
    const head = wordRight(cells, f, e);
    if (head < gap) break; // it would have fitted on the row before: a line of its own
    const b = lastCol(cells, f, e);
    const broken = gap === 0 && f === at && wordLeft(prev, end, s) + head > e - at + 1;
    text += (broken ? '' : ' ') + segText(cells, f, b);
    rows.push({ a: f, b });
    if (rows.length > BANG_ROWS || text.length > BANG_MAX) return null;
  }
  return text.length > BANG_MAX ? null : { text, rows };
}

// The commands on buffer row y (0-based), including those that start on a row above it: [{ text, start, end }],
// start and end the 0-based columns of the command on row y. rowAt(i) gives row i, or null where it cannot be read.
// A "! " row right under a rule is Claude's own input box in shell mode, not a suggestion.
function bangAt(rowAt, y) {
  const out = [];
  for (let r = y; r >= 0 && r > y - BANG_ROWS; r--) {
    const cells = rowAt(r);
    if (!cells) break;
    for (const st of bangStarts(cells)) {
      const above = rowAt(r - 1);
      if (above && /^─/.test(segText(above, st.s, st.e).trimStart())) continue;
      const cmd = bangCommand(rowAt, r, st);
      if (!cmd || r + cmd.rows.length <= y) continue;
      const row = cmd.rows[y - r];
      out.push({ text: cmd.text, start: row.a, end: row.b, rows: cmd.rows.map((w, i) => ({ y: r + i, a: w.a, b: w.b })) });
    }
  }
  return out;
}

// One row of the xterm buffer as bangAt reads it.
function termCells(line, cols, cell) {
  const cells = [];
  for (let x = 0; x < cols; x++) cells.push(!line.getCell(x, cell) ? ' ' : cell.getWidth() === 0 ? '' : cell.getChars() || ' ');
  return cells;
}

// run(text, x, y): the command clicked, with the column and the screen row (0-based) of its start on the clicked row.
// Only rows of the live screen (where tmux's panes are), never xterm's own scrollback. A click only: a drag that
// starts or ends on the line (selecting it to copy) does nothing, and one command at a time.
function setupBangLinks(term, run) {
  let down = null;
  let busy = false;
  // xterm underlines only the hovered row of a link; a command wrapped over several rows gets every row underlined
  // here (each row's own columns only, so the gutter and a pane beside it stay clear), until the pointer leaves it.
  let marks = null;
  const unmark = () => { if (marks) { marks.remove(); marks = null; } };
  const mark = (rows) => {
    unmark();
    const screen = term.element && term.element.querySelector('.xterm-screen');
    if (!screen || rows.length < 2 || !term.cols || !term.rows) return;
    const cw = screen.clientWidth / term.cols;
    const ch = screen.clientHeight / term.rows;
    const top = term.buffer.active.viewportY;
    marks = document.createElement('div');
    marks.className = 'bang-marks';
    for (const w of rows) {
      const v = w.y - top;
      if (v < 0 || v >= term.rows) continue;
      const u = document.createElement('div');
      u.style.left = `${w.a * cw}px`;
      u.style.width = `${(w.b - w.a + 1) * cw}px`;
      u.style.top = `${(v + 1) * ch - 1}px`;
      marks.appendChild(u);
    }
    screen.appendChild(marks);
  };
  term.onScroll(unmark);
  term.onResize(unmark);
  term.element.addEventListener('mousedown', (e) => { down = e.button === 0 ? { x: e.clientX, y: e.clientY } : null; }, true);
  const activate = (e, text, x, y) => {
    if (e.button !== 0 || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey || !down || Math.abs(e.clientX - down.x) > 3 || Math.abs(e.clientY - down.y) > 3 || term.hasSelection() || busy) return;
    linkTipHide();
    busy = true;
    Promise.resolve().then(() => run(text, x, y)).catch(() => {}).finally(() => { busy = false; });
  };
  term.registerLinkProvider({
    provideLinks(y, callback) {
      const buf = term.buffer.active;
      const base = buf.baseY;
      if (y - 1 < base || buf.viewportY !== base) { callback(undefined); return; }
      const cell = buf.getNullCell();
      const rows = new Map();
      const rowAt = (i) => {
        if (i < base) return null;
        if (!rows.has(i)) { const line = buf.getLine(i); rows.set(i, line ? termCells(line, term.cols, cell) : null); }
        return rows.get(i);
      };
      const found = bangAt(rowAt, y - 1);
      callback(found.length ? found.map((c) => ({
        range: { start: { x: c.start + 1, y }, end: { x: c.end + 1, y } }, text: c.text, decorations: { underline: true, pointerCursor: true },
        activate: (e) => activate(e, c.text, c.start, y - 1 - base),
        hover: (e) => { linkTip(e, BANG_HINT); mark(c.rows); }, leave: () => { linkTipHide(); unmark(); },
      })) : undefined);
    },
  });
}

if (typeof module !== 'undefined') module.exports = { findAreaPaths, findUrls, findLinks, linksAround, webUrl, LINK_MAX, LINK_ROWS, bangAt, BANG_MAX, BANG_ROWS };
