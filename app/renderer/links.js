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
const LINK_HINT = 'Ctrl+클릭으로 브라우저에서 열기';
// What ends a URL: whitespace, quotes, angle brackets, 한글 and other CJK text written right after it (CJK
// punctuation and brackets such as 」 included), box drawing (a tmux pane border).
const LINK_STOP = '\\s"\'`<>\\u2018\\u2019\\u201c\\u201d\\u1100-\\u11ff\\u2500-\\u259f\\u2e80-\\u9fff\\ua960-\\ua97f\\uac00-\\ud7ff\\uf900-\\ufaff\\ufe30-\\ufe4f\\uff00-\\uffef';
const LINK_STOP_RE = new RegExp(`[${LINK_STOP}]`);
const LINK_RE = new RegExp(`(?<![\\w+.-])https?://[^${LINK_STOP}]+`, 'gi');

const linkChar = (ch) => !!ch && !LINK_STOP_RE.test(ch);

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
function rowJoins(a, b, cols) {
  if (!a || !b) return false;
  if (b.wrapped) return true;
  const k = a.text.length - 1;
  return k >= 0 && colOf(a, k) === cols - 1 && linkChar(a.text[k]) && colOf(b, 0) === 0 && linkChar(b.text[0]);
}

// The links in consecutive rows, the first of them buffer row `first` (0-based), joined into runs by rowJoins.
// Ranges as xterm takes them: 1-based, end inclusive, may span rows. A URL reaching the end of a run cut short by
// the caps is left out, since its rest is not known.
function findLinks(rows, cols, first = 0) {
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
      if (!rowJoins(row, next, cols)) break;
      if (n >= LINK_ROWS || text.length + next.text.length > LINK_MAX) { cut = true; break; }
    }
    for (const u of findUrls(text)) {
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
function linksAround(rowAt, y, cols) {
  if (!rowAt(y)) return [];
  let first = y;
  while (first > 0 && y - first < LINK_ROWS - 1 && rowJoins(rowAt(first - 1), rowAt(first), cols)) first--;
  const rows = [rowAt(first)];
  while (rows.length < y - first + LINK_ROWS) {
    const next = rowAt(first + rows.length);
    if (!rowJoins(rows[rows.length - 1], next, cols)) break;
    rows.push(next);
  }
  return findLinks(rows, cols, first).filter((l) => l.range.start.y <= y + 1 && l.range.end.y >= y + 1);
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

function setupLinks(term, open) {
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
}

if (typeof module !== 'undefined') module.exports = { findUrls, findLinks, linksAround, webUrl, LINK_MAX, LINK_ROWS };
