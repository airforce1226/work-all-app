// Web links in a terminal. Loaded by index.html and btop.html before the page's script, which calls
// setupLinks(term, open) for each xterm. http(s) URLs in the text (a link provider) and OSC 8 hyperlinks (the
// terminal's linkHandler) open in the PC's default browser on Ctrl+click only; open() goes to the main process
// ('wa:open-external'), which takes http and https only as well. A plain click or a drag stays xterm's (selection,
// or a mouse report to tmux). tmux redraws a long line as separate rows, so xterm's isWrapped is often not set on
// its continuation: a row whose last column holds a URL character is joined with the next row when that one goes
// on with a URL character from column 0 (rowJoins), up to LINK_ROWS rows and LINK_MAX characters. A server file
// path also goes on after Claude's indentation, and past a wide character that ends at (or, not fitting, stopped one
// short of) the last column.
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
// punctuation, CJK punctuation and unbalanced closing brackets after it are not part of it. A name with spaces
// ("보고서 20261209 v3.0.pptx") goes on over single spaces while it has no file extension yet and a word within
// NAME_WORDS more gives it one (spacedName); its cuts at those spaces go to the receiver as alternatives.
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

const NAME_WORDS = 4; // words after the first that a name with spaces may take
// A file extension with a letter in it: '.pptx', '.md', not the '.0' of 'v3.0'.
const hasExt = (name) => /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(name);

// The first word `word` of a name ended at `pos` in `text`: when it has no extension, the name over single spaces
// up to the first word that gives it one: { name (trimmed), rawEnd, cuts: the shorter names at each space, longest
// first, the first word last }. null when it does not go on.
function spacedName(text, pos, word) {
  if (hasExt(trimName(word)) || trimName(word) !== word) return null;
  let raw = word;
  const cuts = [trimName(word)];
  for (let k = 0; k < NAME_WORDS; k++) {
    if (text[pos] !== ' ' || text[pos + 1] === ' ') return null;
    PATH_RUN_RE.lastIndex = pos + 1;
    const m = PATH_RUN_RE.exec(text);
    if (!m || text[PATH_RUN_RE.lastIndex] === '/') return null;
    raw += ' ' + m[0];
    pos = PATH_RUN_RE.lastIndex;
    const name = trimName(raw);
    if (hasExt(name)) return { name, rawEnd: pos, cuts: cuts.filter(Boolean).reverse() };
    if (name !== raw) return null; // a word ending a sentence ('data. See a.md'): the name does not go on past it
    cuts.push(name);
  }
  return null;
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
      const spaced = spacedName(text, PATH_RUN_RE.lastIndex, m[0]);
      const name = spaced ? spaced.name : trimName(m[0]);
      if (!name || name === '.' || name === '..' || name.length + prefix.length > LINK_MAX) continue;
      const end = at + prefix.length + name.length;
      if (out.some((o) => at < o.end && end > o.start)) continue; // two prefixes on one path
      const p = { start: at, end, rawEnd: spaced ? spaced.rawEnd : at + prefix.length + m[0].length, url: text.slice(at, end) };
      if (spaced) p.cuts = spaced.cuts.map((n) => text.slice(at, at + prefix.length) + n);
      out.push(p);
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

// What a kind of link looks for: URLs, or the paths under `prefixes`.
const urlKind = { chars: linkChar, find: findUrls };
const pathKind = (prefixes) => ({ chars: pathChar, indent: true, find: (text) => findAreaPaths(text, prefixes) });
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

// A row is { text, starts, end, wrapped }: starts[i] is the 0-based column of text[i] (one per cell, so the text's
// index when left out; a wide character takes two cells), end the last column read (with starts), wrapped is
// xterm's isWrapped (it goes on from the row before).
const colOf = (row, i) => (row.starts ? row.starts[i] : i);

// Whether row b goes on from row a, as the number of b's leading characters left out of the run (0: all of b), or
// false. URLs: xterm says so, or a's last column holds a URL character and b starts with one at column 0.
// Server file paths (indent: true) also cover what Claude does to a long Korean file name: it breaks the name at the
// edge mid-word and indents the rest like the line above (up to PATH_INDENT columns), and a wide character either
// fills the last two columns or, not fitting in the last one, leaves it blank and starts the next row. The rest is
// joined from its first character; a row that starts a new item (a bullet, Claude's marks, a numbered line) is not.
const PATH_INDENT = 8;
const cellWidth = (row, k) => (k + 1 < row.text.length ? colOf(row, k + 1) : row.starts ? row.end + 1 : k + 1) - colOf(row, k);
function rowJoins(a, b, cols, chars = linkChar, indent = false) {
  if (!a || !b) return false;
  if (b.wrapped) return 0;
  if (!indent) {
    const k = a.text.length - 1;
    return k >= 0 && colOf(a, k) === cols - 1 && chars(a.text[k]) && colOf(b, 0) === 0 && chars(b.text[0]) ? 0 : false;
  }
  let k = a.text.length - 1;
  while (k >= 0 && a.text[k] === ' ') k--;
  let f = 0;
  while (f < b.text.length && b.text[f] === ' ') f++;
  if (k < 0 || f >= b.text.length || !chars(a.text[k]) || !chars(b.text[f]) || colOf(b, f) > PATH_INDENT) return false;
  if (/^([⏺●❯•─│┌└├]|[-*] |\d+[.)] )/.test(b.text.slice(f, f + 4))) return false;
  const end = colOf(a, k) + cellWidth(a, k) - 1;
  return end === cols - 1 || (end === cols - 2 && cellWidth(b, f) === 2) ? f : false;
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
    let skip = 0; // leading characters of this row left out (Claude's indentation of a continued path)
    const breaks = []; // text index where each joined row starts
    for (;;) {
      if (n) breaks.push(text.length);
      const row = rows[i + n];
      const next = rows[i + n + 1];
      const j = rowJoins(row, next, cols, kind.chars, kind.indent);
      // A row going on into the next ends at its last character: the blank a wide character left goes.
      const len = j === false || !kind.indent ? row.text.length : row.text.trimEnd().length;
      for (let k = skip; k < len; k++) at.push([i + n, colOf(row, k)]);
      text += row.text.slice(skip, len);
      n++;
      if (j === false) break;
      if (n >= LINK_ROWS || text.length + next.text.length > LINK_MAX) { cut = true; break; }
      skip = j;
    }
    const run = [];
    for (const u of kind.find(text)) {
      if (cut && u.rawEnd === text.length) continue;
      const s = at[u.start];
      const e = at[u.end - 1];
      const link = { url: u.url, range: { start: { x: s[1] + 1, y: first + s[0] + 1 }, end: { x: e[1] + 1, y: first + e[0] + 1 } } };
      // A path joined over rows may have taken words that only follow it (an indented line of prose): the path
      // cut at each row start inside it, longest first, for the receiver to try when the whole name is not listed.
      if (kind.indent) {
        // A name with spaces adds its cuts at them (findAreaPaths); all of them longest first.
        const cuts = breaks.filter((b) => b > u.start + 1 && b < u.end).map((b) => text.slice(u.start, b));
        const alts = [...new Set([...cuts, ...(u.cuts || [])])].sort((a, b) => b.length - a.length).slice(0, LINK_ROWS);
        if (alts.length) link.alts = alts;
      }
      run.push(link);
    }
    // A row joined to the one before may hide a path of its own (a word at the edge, then an indented path): each
    // row's own paths count where no joined link covers them.
    if (kind.indent && n > 1) {
      const pos = (p) => p.y * 1e6 + p.x;
      const covered = (r) => run.some((l) => pos(r.start) <= pos(l.range.end) && pos(r.end) >= pos(l.range.start));
      for (let r = i; r < i + n; r++) {
        const row = rows[r];
        for (const u of kind.find(row.text)) {
          const range = { start: { x: colOf(row, u.start) + 1, y: first + r + 1 }, end: { x: colOf(row, u.end - 1) + 1, y: first + r + 1 } };
          if (!covered(range)) run.push(u.cuts ? { url: u.url, range, alts: u.cuts } : { url: u.url, range });
        }
      }
      run.sort((a, b) => pos(a.range.start) - pos(b.range.start));
    }
    links.push(...run);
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
  while (first > 0 && y - first < LINK_ROWS - 1 && rowJoins(rowAt(first - 1), rowAt(first), cols, kind.chars, kind.indent) !== false) first--;
  const rows = [rowAt(first)];
  while (rows.length < y - first + LINK_ROWS) {
    const next = rowAt(first + rows.length);
    if (rowJoins(rows[rows.length - 1], next, cols, kind.chars, kind.indent) === false) break;
    rows.push(next);
  }
  return findLinks(rows, cols, first, kindArg).filter((l) => l.range.start.y <= y + 1 && l.range.end.y >= y + 1);
}

// --- in the page --------------------------------------------------------------------------------------------

// One row of the xterm buffer as findLinks reads it.
function termRow(line, cols, cell) {
  let text = '';
  const starts = [];
  let end = -1; // the last column read (the second cell of a wide character included)
  for (let x = 0; x < cols; x++) {
    if (!line.getCell(x, cell)) break;
    end = x;
    if (cell.getWidth() === 0) continue; // the second cell of a wide character
    const ch = cell.getChars() || ' ';
    for (let i = 0; i < ch.length; i++) starts.push(x);
    text += ch;
  }
  return { text, starts, end, wrapped: line.isWrapped };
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
// The clicks a link took (a URL, an OSC 8 hyperlink, a server file path, a '!' command): the one-line copy, a
// listener that runs after xterm's link handling, leaves them alone.
const linkClicks = new WeakSet();

function setupLinks(term, open, files) {
  const activate = (e, url) => {
    linkClicks.add(e);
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
        activate: (e) => { linkClicks.add(e); if (!(e.ctrlKey || e.metaKey)) return; linkTipHide(); files.open(l.alts ? [l.url, ...l.alts] : l.url); },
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
const newItem = (cells, f, e) => /^(! |[⏺●❯⎿•─│┌└├]|[-*] |\d+[.)] )/.test(segText(cells, f, Math.min(e, f + 3)));

// The panes of a row: [{ s, e }], the runs of columns between tmux's borders.
function rowPanes(cells) {
  const out = [];
  let s = 0;
  for (let x = 0; x <= cells.length; x++) {
    if (x < cells.length && !BANG_BORDER.test(cells[x])) continue;
    out.push({ s, e: x - 1 });
    s = x + 1;
  }
  return out;
}

// The column after the mark of Claude's message line (⏺ or ●) at column a, or a.
function afterMark(cells, a, e) {
  if (a < 0 || (cells[a] !== '⏺' && cells[a] !== '●')) return a;
  a++;
  while (a <= e && (cells[a] === '' || cells[a] === ' ')) a++;
  return a;
}

// The commands starting on a row: [{ at, s, e }], `at` the column of '!', s..e the pane's columns.
function bangStarts(cells) {
  const out = [];
  for (const { s, e } of rowPanes(cells)) {
    const a = afterMark(cells, firstCol(cells, s, e), e);
    if (a >= 0 && a + 2 <= e && a - s <= 12 && cells[a] === '!' && cells[a + 1] === ' ' && cells[a + 2] !== ' ') out.push({ at: a, s, e });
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

// rowAt for a link provider asked about xterm row y (1-based): rows of the live screen only (where tmux's panes
// are), never xterm's own scrollback, so null when y is not on it or the view is scrolled back.
function liveRows(term, y) {
  const buf = term.buffer.active;
  const base = buf.baseY;
  if (y - 1 < base || buf.viewportY !== base) return null;
  const cell = buf.getNullCell();
  const rows = new Map();
  return (i) => {
    if (i < base) return null;
    if (!rows.has(i)) { const line = buf.getLine(i); rows.set(i, line ? termCells(line, term.cols, cell) : null); }
    return rows.get(i);
  };
}

// xterm underlines only the hovered row of a link; a line wrapped over several rows gets every row underlined
// here (each row's own columns only, so the gutter and a pane beside it stay clear), until the pointer leaves it.
function rowMarks(term) {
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
  return { mark, unmark };
}

// Whether a release is a click: the left button, pressed and released within 3 px (a drag selects to copy).
function clickWatch(term) {
  let down = null;
  term.element.addEventListener('mousedown', (e) => { down = e.button === 0 ? { x: e.clientX, y: e.clientY } : null; }, true);
  return (e) => e.button === 0 && !!down && Math.abs(e.clientX - down.x) <= 3 && Math.abs(e.clientY - down.y) <= 3 && !term.hasSelection();
}

// run(text, x, y): the command clicked, with the column and the screen row (0-based) of its start on the clicked row.
// A click only: a drag that starts or ends on the line (selecting it to copy) does nothing, and one command at a
// time. copy(text, rows), when given: Ctrl+click (Cmd+click on a Mac) copies the command without its "! " as one line.
function setupBangLinks(term, run, copy) {
  let busy = false;
  const marks = rowMarks(term);
  const isClick = clickWatch(term);
  const activate = (e, text, x, y, n) => {
    linkClicks.add(e);
    if (!isClick(e) || e.shiftKey || e.altKey) return;
    if (e.ctrlKey || e.metaKey) {
      if (copy) { linkTipHide(); copy(text.replace(/^! /, ''), n); }
      return;
    }
    if (busy) return;
    linkTipHide();
    busy = true;
    Promise.resolve().then(() => run(text, x, y)).catch(() => {}).finally(() => { busy = false; });
  };
  term.registerLinkProvider({
    provideLinks(y, callback) {
      const rowAt = liveRows(term, y);
      const found = rowAt ? bangAt(rowAt, y - 1) : [];
      const base = term.buffer.active.baseY;
      callback(found.length ? found.map((c) => ({
        range: { start: { x: c.start + 1, y }, end: { x: c.end + 1, y } }, text: c.text, decorations: { underline: true, pointerCursor: true },
        activate: (e) => activate(e, c.text, c.start, y - 1 - base, c.rows.length),
        hover: (e) => { linkTip(e, copy ? `${BANG_HINT} · ${LINE_HINT}` : BANG_HINT); marks.mark(c.rows); }, leave: () => { linkTipHide(); marks.unmark(); },
      })) : undefined);
    },
  });
}

// --- one line ------------------------------------------------------------------------------------------------
// Claude wraps a long line into rows of its own (a command in a code block too, indented like its first row), so a
// selection copies it with the row breaks and that indentation, and pasted into a shell it runs as two commands.
// Ctrl+click (Cmd+click on a Mac) on the line copies it as one line instead. The line is found with the rules of a
// '!' command (bangCommand): from the topmost row above that joins down to the clicked one, starting after a list
// mark or Claude's marks. Only the clicked pane's columns; tmux terminals only (renderer.js). A line that would join
// past the caps is not cut to its tail: nothing is copied. Rules cannot tell two commands apart when the first one's
// last row left fewer free columns than the second's first word: they come out as one line (the notice shows it).
// On a Mac Ctrl+click is a right click (the context menu pastes): Cmd+click there, Ctrl+click elsewhere.
const LINE_MAC = /^Mac/.test(String((typeof navigator !== 'undefined' && navigator.platform) || ''));
const LINE_HINT = `${LINE_MAC ? '⌘+' : 'Ctrl+'}클릭하면 한 줄로 복사합니다`;
const LINE_BOX = /[─━│┃║═┌┐└┘├┤┬┴┼╭╮╰╯]/; // a table, a box or a tmux border: no line starts or goes on there

// The column a line's text starts at, its first column f holding a list mark or one of Claude's marks.
function lineStart(cells, f, e) {
  if (cells[f] === '❯' || cells[f] === '⎿') { let a = f + 1; while (a <= e && (cells[a] === '' || cells[a] === ' ')) a++; return a; }
  const a = afterMark(cells, f, e);
  if (a !== f) return a;
  const m = /^([-*•] |\d+[.)] )/.exec(segText(cells, f, Math.min(e, f + 5)));
  return m ? f + m[0].length : f;
}

// The lines on buffer row y (0-based), one per pane with text, including those that start on a row above it:
// [{ text, start, end, rows }], start and end the 0-based columns of the line on row y, rows every row's columns.
function linesAt(rowAt, y) {
  const cells = rowAt(y);
  if (!cells) return [];
  const out = [];
  for (const { s, e } of rowPanes(cells)) {
    let best = null;
    for (let r = y; r >= 0 && r >= y - BANG_ROWS; r--) {
      const row = rowAt(r);
      if (!row) break;
      const f = firstCol(row, s, e);
      if (f < 0 || LINE_BOX.test(row[f])) break; // a blank row or a rule: nothing above goes on past it
      const run = bangCommand(rowAt, r, { at: lineStart(row, f, e), s, e });
      if (!run) { best = null; break; } // the line through y runs past the caps: no tail of it
      if (run.text.trim() && r + run.rows.length > y) best = { r, run };
      if (newItem(row, f, e)) break; // a line of its own starts here
    }
    if (!best) continue;
    const { r, run } = best;
    const w = run.rows[y - r];
    // Where rows were joined: the last word of a row and the first of the next, the spot to check.
    const joins = run.rows.slice(1).map((v, i) => {
      const above = rowAt(r + i);
      const end = run.rows[i].b;
      const below = rowAt(r + i + 1);
      return [segText(above, end - wordLeft(above, end, s) + 1, end), segText(below, v.a, v.a + wordRight(below, v.a, e) - 1)];
    });
    out.push({ text: run.text, start: w.a, end: w.b, rows: run.rows.map((v, i) => ({ y: r + i, a: v.a, b: v.b })), joins });
  }
  return out;
}

// copy(text, rows, joins): the line Ctrl+clicked (Cmd+clicked on a Mac), the number of rows it was drawn on and
// where they were joined ([[last word, next first word]]). A click
// listener on the screen, added after xterm's own, not a link provider: a provider's link stays current while the
// pointer moves within its range and would take the click from a URL on the same row (xterm Linkifier), and on a
// Mac a right click selects the current link. The rows joined are underlined for a moment.
function setupLineCopy(term, copy) {
  const marks = rowMarks(term);
  const isClick = clickWatch(term);
  const screen = term.element && term.element.querySelector('.xterm-screen');
  if (!screen) return;
  let timer = null;
  screen.addEventListener('mouseup', (e) => {
    if (!(LINE_MAC ? e.metaKey : e.ctrlKey) || e.shiftKey || e.altKey || linkClicks.has(e) || !isClick(e) || !term.cols || !term.rows) return;
    const r = screen.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const x = Math.floor(((e.clientX - r.left) / r.width) * term.cols);
    const v = Math.floor(((e.clientY - r.top) / r.height) * term.rows);
    if (x < 0 || x >= term.cols || v < 0 || v >= term.rows) return;
    const y = term.buffer.active.viewportY + v;
    const rowAt = liveRows(term, y + 1);
    const hit = rowAt && linesAt(rowAt, y).find((c) => x >= c.start && x <= c.end);
    if (!hit) return;
    linkTipHide();
    copy(hit.text, hit.rows.length, hit.joins);
    marks.mark(hit.rows);
    clearTimeout(timer);
    timer = setTimeout(marks.unmark, 1200);
  });
}

if (typeof module !== 'undefined') module.exports = { findAreaPaths, findUrls, findLinks, linksAround, webUrl, LINK_MAX, LINK_ROWS, bangAt, linesAt, setupBangLinks, setupLineCopy, BANG_MAX, BANG_ROWS };
