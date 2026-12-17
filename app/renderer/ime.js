// IME composition (한글) in a terminal. Loaded by index.html before renderer.js, which calls setupIme(term, el)
// for each xterm; uses the IME helpers of common.js. app/test/ime-harness replays tmux output against it in a
// real browser.
'use strict';
/* global compositionAt, cursorRest, restPlace, restUpdate, paneTail, echoAhead, echoAt, echoPending, compositionCells */

// xterm puts its preview (.composition-view) and the hidden textarea the IME candidate window follows at the
// parser's cursor x and y times the cell size, on every render and again in a setTimeout(0). Two things go
// wrong with that here:
// - On the PC the cursor is drawn after "❯ " while x * cell width lands elsewhere (glyph widths differ), so the
//   place is taken from the drawn cursor cell (.xterm-cursor) instead.
// - An agent's spinner redraw moves the cursor to its status row and back, and over ssh one tmux update can be
//   split across chunks, so a render caught mid-update finds the cursor (parser and drawn) on another row or
//   column. The place is therefore read only once output pauses for 50 ms (cursorRest): the parser's cursor
//   cell with the box it is drawn in, once that output has been drawn. A late chunk can make such a pause fall
//   mid-update too, so a new place counts once the next pause finds it again, when output stays quiet for
//   300 ms, or at the first pause after a key that is not part of a composition (restUpdate). The echo of a
//   syllable just typed, where it was expected (echoAhead), counts at once.
//   While composing, every placement of xterm's is put back at once (a MutationObserver runs before the browser
//   paints, so a misplaced frame never shows).
// AI Flow Claude can leave its hardware cursor hidden at the input position. tmux can then leave the client's
// cursor on its status bar. Read the pane's cursor from tmux for this case, with a cached starting position.
// Other programs with a hidden cursor and scrolled-back terminals use xterm's placement.
// Typing in the middle of a line (after Left): the preview shows the composed text in the cursor's colours, then
// the pane row's text after the caret (paneTail: up to a tmux pane border or a gap) on the terminal background,
// so that text looks pushed right instead of hidden under the preview. The textarea keeps the composed text's
// width, so the IME candidate window stays by it.
// Typing on: a Korean IME commits a syllable as the next one starts, and the echo of the committed one comes a
// round trip later (tens of ms over ssh). Until then the preview starts with the text typed but not echoed yet
// (echoPending), drawn like the row's text, so the new syllable shows after the last one instead of on its cell
// and the last one does not vanish. Its echo, where expected, moves the rest there (refresh) and the text goes
// from the preview; with no echo where expected for 1 s (the program drew it elsewhere, or nothing) it goes too
// and the pause rules above take over.
// Idle cost: a DOM read each time output pauses (50 ms, and again at 300 ms); nothing per render.
function setupIme(term, el, trackHiddenCursor = () => false, readHiddenCursor = null) {
  let composing = false;
  let text = ''; // what is being composed
  let textWidth = 0; // its width in px, for the textarea
  let rest = null; // { x, y, at }: the cursor's resting cell (viewport row) and its drawn box, or null
  let pending; // a new place read at one pause, waiting for the next (restUpdate)
  let echo = []; // where the cursor lands once text typed since the rest is echoed (echoAhead)
  let expire = null; // the timer that drops `echo` once no echo has come for a while
  let committing = ''; // a syllable just committed, until xterm sends it (onData) a task later
  // px of the not yet echoed text the preview starts with: the composed text is after it
  let aheadWidth = 0;
  let drawnRow = null; // { x, y, cells }: the rest row's cells after the caret, read while the output was drawn
  let answer = false; // a key (not composing) was pressed since the last pause: what follows is its answer
  let drawn = true; // the last output parsed has been rendered: the drawn cursor shows the parser's
  let deferred = null; // a pause that came before its output was drawn: settled on the next render
  let hidden = null; // the active pane's logical cursor, in terminal cells
  let hiddenSource = null; // identity of the window and pane whose cursor was read
  let composition = 0;
  let reading = false;
  let readAgain = false;
  const view = el.querySelector('.composition-view');
  const screen = () => el.querySelector('.xterm-screen');
  const live = () => { const b = term.buffer.active; return b.viewportY === b.baseY; };
  const parser = () => { const b = term.buffer.active; return { x: b.cursorX, y: b.cursorY }; };
  const readLogical = () => {
    const source = readHiddenCursor ? trackHiddenCursor() || null : null;
    if (source !== hiddenSource) {
      hiddenSource = source;
      hidden = rest = null;
      pending = undefined;
      echo = [];
    }
    return !!source;
  };
  const cursor = () => readLogical() ? hidden : parser();
  const cellWidth = () => (term.cols ? (screen()?.getBoundingClientRect().width || 0) / term.cols : 0);
  const cursorBox = (cur, allowHidden = true) => {
    const c = el.querySelector('.xterm-rows .xterm-cursor');
    const bounds = screen()?.getBoundingClientRect();
    const at = compositionAt(c?.getBoundingClientRect(), bounds);
    const parsed = readLogical() ? parser() : cur;
    if (at && parsed.x === cur.x && parsed.y === cur.y) {
      const row = Array.prototype.indexOf.call(c.parentElement.parentElement.children, c.parentElement);
      if (row === cur.y || !readLogical()) return { at, row };
    }
    if (!allowHidden || !trackHiddenCursor() || !bounds?.width || !term.cols) return null;
    const row = el.querySelector('.xterm-rows')?.children[cur.y]?.getBoundingClientRect();
    if (!row?.height) return null;
    const left = Math.min(cur.x, term.cols - 1) * bounds.width / term.cols;
    return { at: { left: Math.round(left), top: Math.round(row.top - bounds.top), height: Math.round(row.height) }, row: cur.y };
  };
  // While composing, with the output drawn: the echo of a syllable just sent moved the cursor where it was
  // expected (the new rest, now rather than once output settles), or the cursor is on the rest cell (its box
  // is read again: a font size change moves it).
  // The cursor shown somewhere else while an echo is awaited: the program put the text elsewhere (its input box
  // wraps before the pane's edge, say), so the text shown ahead goes at once, or it would show twice, and the
  // next pause takes the new place as a key's answer. Only a drawn cursor can signal this off-row echo:
  // tmux also hides the cursor mid-update, and cursorBox falls back to the parser cell for AI Flow Claude.
  const refresh = () => {
    if (!drawn) return;
    const cur = cursor();
    if (!cur) return;
    const i = echoAt(echo, cur);
    if (i < 0 && !(rest && rest.x === cur.x && rest.y === cur.y)) {
      if (echo.length && restPlace(cur, cursorBox(cur, false))) { echo = []; committing = ''; answer = true; expiry(); fill(); }
      return;
    }
    const r = restPlace(cur, cursorBox(cur));
    if (!r) return;
    const moved = !rest || r.x !== rest.x || r.y !== rest.y || r.at.left !== rest.at.left || r.at.top !== rest.at.top;
    rest = r;
    if (i >= 0) { echo = echo.slice(i + 1); expiry(); }
    if (moved) fill();
  };
  const place = () => {
    if (!composing || !live()) return;
    refresh();
    const cur = cursor();
    const at = rest ? rest.at : cur ? cursorBox(cur)?.at : null;
    view.classList.toggle('ime-awaiting-cursor', !at && readLogical());
    if (!at) return;
    for (const [x, left] of [[view, at.left], [term.textarea, at.left + (rest ? aheadWidth : 0)]]) {
      if (x.style.left !== left + 'px') x.style.left = left + 'px';
      if (x.style.top !== at.top + 'px') x.style.top = at.top + 'px';
    }
    // xterm gives the textarea the view's width, which the tail widens.
    if (textWidth && term.textarea.style.width !== textWidth + 'px') term.textarea.style.width = textWidth + 'px';
  };
  // The preview's content: the text typed but not echoed yet, the composed text, then (mid-line) the pane row's
  // text after the caret, each character in its own cells so the row keeps its grid.
  // The rest row's cells from the caret on, [chars, width] (width-0 cells left out); [] without a rest.
  const rowAfter = () => {
    const b = term.buffer.active;
    const line = rest && live() ? b.getLine(b.baseY + rest.y) : null;
    const cells = [];
    for (let x = rest ? rest.x : term.cols; line && x < term.cols; x++) {
      const c = line.getCell(x);
      if (c && c.getWidth() > 0) cells.push([c.getChars(), c.getWidth()]);
    }
    return cells;
  };
  const fill = () => {
    if (!composing) return;
    const theme = term.options.theme || {};
    const cell = cellWidth();
    const b = term.buffer.active;
    const line = rest && live() ? b.getLine(b.baseY + rest.y) : null;
    // Output parsed but not drawn yet (a key's compositionupdate between the two) may hold the echo of the text
    // shown ahead: the row as last drawn is used then, or it would show twice.
    let cells = [];
    if (line && !drawn && drawnRow && drawnRow.x === rest.x && drawnRow.y === rest.y) cells = drawnRow.cells;
    else if (line) {
      cells = rowAfter();
      drawnRow = drawn ? { x: rest.x, y: rest.y, cells } : null;
    }
    const p = paneTail(cells);
    const pend = line ? echoPending(echo, rest) : '';
    const c = compositionCells(text, p.tail, p.room, line && !(echo.length && !pend) ? pend + committing : '');
    const span = ([ch, w], cls, fg, bg) => {
      const e = document.createElement('span');
      e.className = cls;
      e.textContent = ch;
      if (cell) e.style.width = w * cell + 'px';
      e.style.color = fg;
      if (bg) e.style.background = bg;
      return e;
    };
    view.replaceChildren(
      ...c.ahead.map((x) => span(x, 'ime-ahead', theme.foreground || '#ffffff')),
      ...c.text.map((x) => span(x, 'ime-text', theme.background || '#000000', theme.cursor || '#ffffff')),
      ...c.tail.map((x) => span(x, 'ime-tail', theme.foreground || '#ffffff')),
    );
    view.style.background = theme.background || '#000000';
    const cellsOf = (list) => list.reduce((n, [, w]) => n + w, 0);
    textWidth = cell ? Math.max(1, cellsOf(c.text) * cell) : 0;
    aheadWidth = cellsOf(c.ahead) * cell;
    // With a tail the preview covers the original text after the caret too (the tail moved right by the
    // composed text), up to the pane's edge.
    const all = cellsOf(c.ahead) + cellsOf(c.text) + cellsOf(c.tail);
    view.style.width = (c.tail.length || c.ahead.length) && cell ? Math.min(p.room, all) * cell + 'px' : '';
  };
  const watch = new MutationObserver(place);
  // Output paused: the cursor's resting place. Scrolled back, the last rest stays. Not drawn yet (rAF held
  // back in a hidden window): the drawn box would be an old one, so it waits for the next render.
  const settle = (cur, sure) => {
    if (!live()) return;
    if (!drawn) { deferred = { sure: sure || (deferred ? deferred.sure : false) }; return; }
    deferred = null;
    const cell = readLogical() ? hidden : cur || parser();
    const r = restUpdate(rest, pending, restPlace(cell, cell ? cursorBox(cell) : null), sure);
    rest = r.rest;
    pending = r.pending;
    echo = rest ? echo.filter((e) => e.y === rest.y && e.x > rest.x) : [];
    if (composing) { fill(); place(); }
  };
  const requestHidden = () => {
    if (!composing || !live() || !readLogical()) return;
    if (reading) { readAgain = true; return; }
    reading = true;
    const started = composition;
    const source = hiddenSource;
    Promise.resolve().then(() => readHiddenCursor(true)).then((cell) => {
      if (started !== composition || !composing || !live() || !readLogical() || hiddenSource !== source) return;
      hidden = cell;
      settle(null, true);
    }).catch(() => {}).finally(() => {
      reading = false;
      if (!readAgain) return;
      readAgain = false;
      requestHidden();
    });
  };
  const read = () => (live() ? parser() : null);
  const quick = cursorRest(read, () => { const sure = answer; answer = false; settle(quick.at(), sure); requestHidden(); });
  const slow = cursorRest(read, () => settle(slow.at(), true), 300);
  term.onWriteParsed(() => { drawn = false; deferred = null; quick.wrote(); slow.wrote(); }); // newer output: a deferred pause is stale
  term.onRender(() => {
    drawn = true;
    if (deferred) settle(null, deferred.sure); // the parser's cursor now, as it is drawn
    else if (composing) {
      place(); // an echo, or with no rest the drawn cursor, may have moved
      // The rest row redrawn since the last fill (no move): the tail is read again.
      if (rest && live() && (!drawnRow || drawnRow.x !== rest.x || drawnRow.y !== rest.y
        || JSON.stringify(rowAfter()) !== JSON.stringify(drawnRow.cells))) fill();
    }
  });
  // Text typed: where its echo should leave the cursor. xterm's own replies (DA, DSR, focus, mouse reports)
  // and control keys carry ESC or control characters and expect nothing.
  // An echo still to come is dropped once none has come for 1 s; a timer only while one is awaited.
  const expiry = () => {
    clearTimeout(expire);
    expire = echo.length ? setTimeout(() => { expire = null; echo = []; if (composing) { fill(); place(); } }, 1000) : null;
  };
  // A syllable committed while the next is composed (xterm sends it in a setTimeout after compositionend):
  // the preview now starts with it.
  term.onData((d) => {
    committing = '';
    const had = echo.length;
    echo = echoAhead(echo, rest, d);
    if (echo.length || had) expiry();
    if (composing) { fill(); place(); }
  });
  // A real key outside a composition (arrows, Backspace, Enter, Latin text...): its answer is trusted at the
  // next pause. Keys of a composition (keyCode 229) are covered by echoAhead; xterm's replies are no keys.
  // Capture: xterm's own (capture) listener stops the event for every key it handles, before bubbling.
  term.textarea.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229 || ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'HangulMode', 'HanjaMode'].includes(e.key)) return;
    answer = true;
  }, true);
  // Another size: cells move, so the place is read again at the next pause.
  term.onResize(() => { rest = null; hidden = null; pending = undefined; echo = []; composition++; expiry(); requestHidden(); });
  term.textarea.addEventListener('compositionstart', () => {
    composing = true;
    text = '';
    textWidth = 0;
    aheadWidth = 0;
    watch.observe(view, { attributes: true, attributeFilter: ['style'] });
    watch.observe(term.textarea, { attributes: true, attributeFilter: ['style'] });
    if (readLogical()) {
      hidden = readHiddenCursor(false);
      settle(null, true);
      requestHidden();
    }
    place();
  });
  // After xterm's own listener, which put the composed text in the view as plain text.
  term.textarea.addEventListener('compositionupdate', (e) => { text = e.data || ''; fill(); place(); });
  const end = () => {
    composing = false;
    composition++;
    readAgain = false;
    watch.disconnect();
    view.classList.remove('ime-awaiting-cursor');
    view.style.width = '';
  };
  // The syllable committed counts at once: the next composition starts in the same task, before xterm sends it.
  term.textarea.addEventListener('compositionend', (e) => {
    end();
    committing = e.data || '';
    if (committing) setTimeout(() => { if (committing) { committing = ''; if (composing) { fill(); place(); } } });
  });
  term.textarea.addEventListener('blur', end);
}

if (typeof module !== 'undefined') module.exports = { setupIme };
