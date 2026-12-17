// The text typed in the input box of a Claude Code or Codex in a tmux pane, read from xterm's cells, for Ctrl+A in the
// main terminal (renderer.js setupPromptSelect; test/promptbox.test.js). The boxes as they look in 2.1.x and 0.1xx:
//   Claude: a rule of '─' across the pane above and below the input; its first row starts with '❯' and a no-break
//     space ('>' before 2.x, '!' in bash mode), the rows after it are indented two spaces; footer lines below.
//   Codex: no rules; the first row starts with a bold '›' and a space, the rows after it are indented two spaces
//     (an empty line of the input is an empty row), then one blank row and one to three footer rows.
// Dim cells are never typed text: Claude's suggestion and Codex's placeholder ("Ask Codex to do anything").
'use strict';
const WaPromptBox = (() => {
  const RULE = /^─+$/;
  const CLAUDE_PROMPT = /^[❯>!]$/;
  // A choice menu where the box would be (Codex's update and approval menus, a Claude dialog): its footer.
  const MENU_FOOT = /\benter (to )?(select|confirm|continue|submit)\b/i;
  const COPY_MODE = /\[\d+\/\d+\]$/; // tmux copy mode's position, top right: the screen shows the history
  const MAX_KEYS = 20000; // lib/remote.js CLEAR_MAX
  // What Claude shows in place of a long paste or an image: the text behind it is not on screen.
  const PASTED = /\[(Pasted text #\d+|Pasted Content \d+|Image #\d+)/;

  // Pane p ({ left, top, width, height } in the terminal's cells) as find reads it, from an xterm buffer
  // (buffer.active): rows of cells { ch, w, dim } across the pane (w 0 for the second half of a wide character),
  // the cursor in pane cells, and per row the characters just left and right of the pane (null at the terminal's edge).
  // seen: the cursor in terminal cells when xterm's is not where the program types (a hidden cursor: tmux then leaves
  // the client's on its status bar), from tmux's cursor_x/y of the pane; xterm's cursor otherwise.
  function read(buffer, p, cols, seen = null) {
    const cell = buffer.getNullCell();
    const at = (line, x) => (line && line.getCell(x, cell) ? { ch: cell.getChars(), w: cell.getWidth(), dim: !!cell.isDim() } : { ch: '', w: 1, dim: false });
    const rows = [];
    const beside = [];
    for (let y = p.top; y < p.top + p.height; y++) {
      const line = buffer.getLine(buffer.viewportY + y);
      const row = [];
      for (let x = p.left; x < p.left + p.width; x++) row.push(at(line, x));
      rows.push(row);
      beside.push([p.left > 0 ? at(line, p.left - 1).ch : null, p.left + p.width < cols ? at(line, p.left + p.width).ch : null]);
    }
    const cursor = seen ? { x: seen.x - p.left, y: seen.y - p.top }
      : { x: buffer.cursorX - p.left, y: buffer.baseY + buffer.cursorY - buffer.viewportY - p.top };
    return { rows, cursor, beside, width: p.width };
  }

  // A row from column `from` as [ch, cells] pairs, blank cells (and dim ones unless `dim`) as ' ', trailing blanks
  // dropped: { cells, s: its text, w: its width }. The shape of the screen is read with dim text (a footer's key
  // hints are dim), the typed text without.
  function line(row, from = 0, dim = false) {
    const cells = [];
    for (let x = from; x < row.length; x++) {
      const c = row[x];
      if (!c.w) continue;
      if ((c.dim && !dim) || !c.ch || /^\s$/.test(c.ch)) for (let i = 0; i < c.w; i++) cells.push([' ', 1]);
      else cells.push([c.ch, c.w]);
    }
    while (cells.length && cells[cells.length - 1][0] === ' ') cells.pop();
    return { cells, s: cells.map((c) => c[0]).join(''), w: cells.reduce((n, c) => n + c[1], 0) };
  }

  // What joins input row a to the row b after it (both without the prompt and indent). Whether a row was wrapped
  // by the program or ended by the person cannot be read from the screen, so this is a guess: a row is taken as
  // wrapped when b's first word would not have fitted after it (a + space + word > the text width), and as a long
  // word broken across rows (joined without a space) when that word is longer than a row. Claude breaks such a word
  // at the row's end, Codex also after a '/' or '-'. Anything else was a new line.
  function joiner(a, b, inner) {
    if (!a.s || !b.s) return '\n';
    let first = 0;
    for (const [ch, w] of b.cells) { if (ch === ' ') break; first += w; }
    let last = 0;
    for (let i = a.cells.length - 1; i >= 0 && a.cells[i][0] !== ' '; i--) last += a.cells[i][1];
    if (first >= inner - 1) return a.w >= inner - 1 || /[/-]$/.test(a.s) ? '' : '\n';
    if (last + first > inner) return '';
    return a.w + 1 + first > inner ? ' ' : '\n';
  }

  // The input rows top..bottom (pane rows) -> { text, spans: [{ y, x0, x1 }] in pane cells, x1 exclusive }, the
  // 2-cell prompt or indent left out. inner: the width the program wraps the text at.
  function take(rows, top, bottom, inner) {
    const parts = [];
    for (let y = top; y <= bottom; y++) parts.push(line(rows[y], 2));
    let text = parts[0].s;
    for (let i = 1; i < parts.length; i++) text += joiner(parts[i - 1], parts[i], inner) + parts[i].s;
    return { text, inner, spans: parts.map((q, i) => ({ y: top + i, x0: 2, x1: 2 + Math.max(1, q.w) })) };
  }

  const indented = (l) => !l.s || l.s.startsWith('  ');
  const holds = (cursor, top, bottom) => !!cursor && cursor.y >= top && cursor.y <= bottom;

  function ruled(rows, L, cursor, width) {
    const rule = (l) => RULE.test(l.s) && l.w >= width - 2;
    for (let b = L.length - 1; b >= 2; b--) {
      if (!rule(L[b])) continue;
      let t = b - 1;
      while (t >= 0 && !rule(L[t])) t--;
      if (t < 0) return null;
      const first = L[t + 1].cells;
      const mark = first[0]?.[0];
      if (b - t >= 2 && (CLAUDE_PROMPT.test(mark) || mark === '›') && (first.length < 2 || first[1][0] === ' ')
        && L.slice(t + 2, b).every(indented) && holds(cursor, t + 1, b - 1)) {
        if (L.slice(b + 1).some((l) => MENU_FOOT.test(l.s))) return null;
        const kind = mark === '›' ? 'codex' : 'claude';
        return { kind, shell: mark === '!', rows: [t + 1, b - 1], ...take(rows, t + 1, b - 1, width - (kind === 'codex' ? 3 : 4)) };
      }
      b = t + 1; // the next pair down from this rule
    }
    return null;
  }

  function codex(rows, L, cursor, width) {
    let end = L.length - 1;
    while (end >= 0 && !L[end].s) end--;
    let gap = end;
    while (gap >= 0 && L[gap].s) gap--;
    if (gap < 1 || end - gap > 3) return null;
    for (let y = gap + 1; y <= end; y++) if (!L[y].s.startsWith('  ') || MENU_FOOT.test(L[y].s)) return null;
    let bottom = gap - 1;
    while (bottom >= 0 && !L[bottom].s) bottom--;
    let top = bottom;
    while (top >= 0 && !(L[top].cells.length && L[top].cells[0][0] === '›' && (L[top].cells.length < 2 || L[top].cells[1][0] === ' '))) {
      if (!indented(L[top])) return null;
      top--;
    }
    if (top < 0 || !holds(cursor, top, gap - 1)) return null;
    return { kind: 'codex', rows: [top, bottom], ...take(rows, top, bottom, width - 3) };
  }

  // read's view -> { kind: 'claude' | 'codex', rows: [top, bottom] (pane rows), text, spans } or null: no box with
  // typed text in it, the cursor not in it (another pane is active, or a menu took the program's screen), copy mode,
  // or a pane edge that is not a border (the layout read is older than a split or a closed pane).
  function find(view) {
    const { rows, cursor, beside, width } = view;
    if (!rows.length || !width) return null;
    if ((beside || []).some((pair) => pair.some((ch) => ch !== null && (!ch || /^\s$/.test(ch) || ch === '─')))) return null;
    const L = rows.map((r) => line(r, 0, true));
    if (COPY_MODE.test(L[0].s)) return null;
    const box = ruled(rows, L, cursor, width) || codex(rows, L, cursor, width);
    return box && box.text.trim() ? box : null;
  }

  // How many forward deletes, and as many backspaces, clear the box (lib/remote.js clearInputCommand): every cell of its
  // rows and one per row, more than the characters seen, since trailing spaces and empty lines do not show. Extra ones
  // at either end do nothing in either program. At most MAX_KEYS.
  function clearCount(box) {
    const rows = box.rows[1] - box.rows[0] + 1;
    return Math.min(MAX_KEYS, rows * box.inner + rows);
  }

  // Whether the text holds a paste placeholder (PASTED): it cannot be cut, only cleared.
  const pasted = (text) => PASTED.test(String(text));

  return { read, find, clearCount, pasted, MAX_KEYS };
})();
if (typeof module !== 'undefined') module.exports = WaPromptBox;
