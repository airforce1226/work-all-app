// Edge cases of the IME preview. Usage: node cases.js (exit 1 on a failed check)
// - idle cost: getBoundingClientRect calls while a stream plays without composing (one per pause, none per render)
// - scrolled back: the preview is left to xterm
// - cursor hidden at rest: xterm's placement (the buffer cursor)
// - resize: the place is read again (not the old cell's box)
// - frames held back (hidden window) at the pause: the place waits for the render, no stale box
// - xterm's own reply (DA) to the program is no key: a pause mid-update after it does not move the preview
// - a syllable committed with no echo coming: the preview shows it before the next one, and drops it after 1 s
// - Enter after a commit: nothing is shown ahead; at the pane's edge (the echo would wrap) neither
// - the app wraps before the pane's edge: the echo lands on the next row, the text ahead goes at once and the
//   preview follows at the next pause
// - the rest row redrawn without a move while composing: the tail is read again
'use strict';
const h = require('./run');
const synth = require('./synth');

const compose = `(ta) => {
  ta.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
  ta.value = '한'; ta.dispatchEvent(new CompositionEvent('compositionupdate', { data: '한' }));
}`;

(async () => {
  const { browser, page: first } = await h.launch();
  await first.close();
  let failed = 0;
  const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(detail)}`); };
  const near = (p, x, y) => Math.abs(p.col - x) < 0.1 && Math.abs(p.row - y) < 0.1;
  const run = async (fn, arg) => {
    const page = await h.newPage(browser);
    await page.evaluate(`window.compose = ${compose}; window.commit = (ta, done, next) => { ta.dispatchEvent(new CompositionEvent('compositionend', { data: done })); const base = ta.value; ta.dispatchEvent(new CompositionEvent('compositionstart', { data: '' })); ta.value = base + next; ta.dispatchEvent(new CompositionEvent('compositionupdate', { data: next })); }; window.shows = () => { const v = H.el.querySelector('.composition-view'); const c = H.term._core._renderService.dimensions.css.cell; return { text: v.textContent, ta: Math.round(parseFloat(H.term.textarea.style.left) / c.width * 100) / 100 }; }; window.sleep = (ms) => new Promise((r) => setTimeout(r, ms)); window.at = () => { const v = H.el.querySelector('.composition-view'); const c = H.term._core._renderService.dimensions.css.cell; return { col: Math.round(parseFloat(v.style.left) / c.width * 100) / 100, row: Math.round(parseFloat(v.style.top) / c.height * 100) / 100 }; };`);
    const r = await page.evaluate(fn, arg);
    await page.close();
    return r;
  };

  const st = synth(6);
  const idle = await run(async ([b, tim]) => {
    let rects = 0, renders = 0;
    const orig = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () { rects++; return orig.call(this); };
    H.term.onRender(() => renders++);
    const s = await H.play(b, tim, { split: 64, splitDelay: 4, seed: 3 });
    Element.prototype.getBoundingClientRect = orig;
    return { rects, renders, pauses: Object.values(s.truths).reduce((a, n) => a + n, 0) };
  }, [st.bytes, st.tim]);
  check('idle cost', idle.rects <= 2 * idle.pauses + 6, idle); // two reads (screen, cursor) per pause

  const scrolled = await run(async () => {
    const term = H.term;
    term.focus();
    await new Promise((r) => term.write('\r\n'.repeat(80) + 'prompt$ ', r));
    await sleep(80);
    term.scrollLines(-20);
    await sleep(50);
    compose(term.textarea);
    await sleep(80);
    const v = H.el.querySelector('.composition-view');
    return { left: v.style.left, top: v.style.top, scrolled: term.buffer.active.viewportY !== term.buffer.active.baseY };
  });
  check('scrolled back', scrolled.scrolled && !scrolled.left && !scrolled.top, scrolled);

  const hidden = await run(async () => {
    const term = H.term;
    term.focus();
    await new Promise((r) => term.write('\x1b[?25l\x1b[10;5Hhidden', r));
    await sleep(80);
    compose(term.textarea);
    await sleep(80);
    return { ...at(), buffer: [term.buffer.active.cursorX, term.buffer.active.cursorY] };
  });
  check('cursor hidden at rest', near(hidden, ...hidden.buffer), hidden);

  const hiddenClaude = await run(async () => {
    H.trackHiddenCursor = true;
    H.cachedPaneCursor = { x: 2, y: 32 };
    H.readPaneCursor = async () => H.cachedPaneCursor;
    const term = H.term;
    term.focus();
    await new Promise((r) => term.write('\x1b[?25l\x1b[33;1H❯ ', r));
    await sleep(80);
    compose(term.textarea);
    await sleep(50);
    await new Promise((r) => term.write('\x1b[38;117H…', r));
    await sleep(100);
    const v = H.el.querySelector('.composition-view');
    const during = { ...at(), text: v.textContent, visible: v.getBoundingClientRect().width > 0 && v.getBoundingClientRect().height > 0, sent: H.sent.join('') };
    await new Promise((r) => term.write('\x1b[33;3H', r));
    term.textarea.dispatchEvent(new CompositionEvent('compositionend', { data: '한' }));
    await sleep(50);
    return { during, committed: H.sent.join('') };
  });
  check('AI Flow Claude: composition stays at the hidden prompt cursor through a redraw', near(hiddenClaude.during, 2, 32)
    && hiddenClaude.during.visible && hiddenClaude.during.text === '한' && !hiddenClaude.during.sent && hiddenClaude.committed === '한', hiddenClaude);

  const parkedClaude = await run(async () => {
    H.trackHiddenCursor = 'window-1';
    let pending;
    H.readPaneCursor = () => new Promise((resolve) => { pending = resolve; });
    const term = H.term;
    const view = H.el.querySelector('.composition-view');
    term.focus();
    const rule = '─'.repeat(120);
    await new Promise((r) => term.write('\x1b[?1049h\x1b[?25l\x1b[36;1H' + rule + '\x1b[37;1H❯ 한글\x1b[38;1H' + rule + '\x1b[40;117H tm', r));
    await sleep(80);
    compose(term.textarea);
    await sleep(20);
    const waiting = getComputedStyle(view).visibility === 'hidden';
    pending({ x: 4, y: 36 }); // tmux's pane caret is mid-line despite the client's status-bar position
    await sleep(30);
    const correct = { ...at(), ...shows(), client: term.buffer.active.cursorY };
    H.trackHiddenCursor = 'window-2';
    await new Promise((r) => term.write('\x1b[39;117H X', r));
    await sleep(90);
    const switched = getComputedStyle(view).visibility === 'hidden';
    pending({ x: 2, y: 31 });
    await sleep(30);
    const newPlace = at();
    term.textarea.dispatchEvent(new CompositionEvent('compositionend', { data: '한' }));
    await sleep(50);
    return { waiting, correct, switched, newPlace, committed: H.sent.join('') };
  });
  check('AI Flow Claude: tmux logical caret replaces a parked client cursor and is scoped to its pane',
    parkedClaude.waiting && near(parkedClaude.correct, 4, 36) && parkedClaude.correct.client === 39
    && parkedClaude.correct.text === '한글' && Math.abs(parkedClaude.correct.ta - 4) < 0.1
    && parkedClaude.switched && near(parkedClaude.newPlace, 2, 31) && parkedClaude.committed === '한', parkedClaude);

  const resized = await run(async () => {
    const term = H.term;
    term.focus();
    await new Promise((r) => term.write('\x1b[33;1H❯ abc', r));
    await sleep(80);
    term.resize(100, 30);
    await new Promise((r) => term.write('\x1b[2J\x1b[25;1H❯ abcdef', r)); // the program redraws for the new size
    await sleep(80);
    compose(term.textarea);
    await sleep(50);
    return { ...at(), buffer: [term.buffer.active.cursorX, term.buffer.active.cursorY] };
  });
  check('resize', near(resized, ...resized.buffer), resized);

  const held = await run(async () => {
    const term = H.term;
    term.focus();
    await new Promise((r) => term.write('\x1b[33;1H\u276f ', r));
    await sleep(80);
    // A key (End) whose answer moves the caret along the row, while the window draws no frames: the pause comes
    // before the new place is drawn, so the drawn box there is still the old cell's.
    term.textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', keyCode: 35, bubbles: true }));
    H.hold(true);
    await new Promise((r) => term.write('abcdefghijk', r));
    await sleep(120);
    H.hold(false);
    await sleep(50);
    compose(term.textarea);
    await sleep(30);
    return { ...at(), buffer: [term.buffer.active.cursorX, term.buffer.active.cursorY] };
  });
  check('frames held at the pause', near(held, ...held.buffer), held);

  const reply = await run(async () => {
    const term = H.term;
    term.focus();
    const sent = [];
    term.onData((d) => sent.push(d));
    await new Promise((r) => term.write('\x1b[33;1H❯ ', r));
    await sleep(80);
    compose(term.textarea);
    await sleep(50);
    // The program asks for the device attributes (xterm answers through onData), then an update stalls
    // half-way with the cursor on the status row.
    await new Promise((r) => term.write('\x1b[c\x1b[30;1H* Booping… (9s)', r));
    await sleep(120);
    const mid = at();
    await new Promise((r) => term.write('\x1b[33;3H', r));
    await sleep(80);
    return { mid, after: at(), replied: sent.join('').includes('\x1b[?') };
  });
  check('xterm reply is no key', reply.replied && near(reply.mid, 2, 32) && near(reply.after, 2, 32), reply);

  const noEcho = await run(async () => {
    const term = H.term;
    term.focus();
    await new Promise((r) => term.write('\x1b[33;1H❯ ', r));
    await sleep(80);
    compose(term.textarea);
    await sleep(50);
    commit(term.textarea, '한', 'ㄱ'); // nothing echoes it
    await sleep(60);
    const first = { ...at(), ...shows() };
    await sleep(1100);
    return { first, later: { ...at(), ...shows() } };
  });
  check('no echo: shown ahead, then dropped', near(noEcho.first, 2, 32) && noEcho.first.text === '한ㄱ' && Math.round(noEcho.first.ta) === 4
    && near(noEcho.later, 2, 32) && noEcho.later.text === 'ㄱ' && Math.round(noEcho.later.ta) === 2, noEcho);

  const enter = await run(async () => {
    const term = H.term;
    term.focus();
    await new Promise((r) => term.write('\x1b[33;1H❯ ', r));
    await sleep(80);
    compose(term.textarea);
    await sleep(50);
    commit(term.textarea, '한', 'ㄱ');
    await sleep(30);
    term._core.coreService.triggerDataEvent('\r', true); // Enter (or any control key): the echo is unknown
    await sleep(30);
    return { ...at(), ...shows() };
  });
  check('Enter: nothing ahead', near(enter, 2, 32) && enter.text === 'ㄱ', enter);

  const edge = await run(async () => {
    const term = H.term;
    term.focus();
    await new Promise((r) => term.write('\x1b[33;1H❯ \x1b[33;118H', r)); // 3 cells left on the row
    await sleep(80);
    compose(term.textarea);
    await sleep(50);
    commit(term.textarea, '한', 'ㄱ');
    await sleep(60);
    return { ...at(), ...shows() };
  });
  check('pane edge: nothing ahead', near(edge, 117, 32) && edge.text === 'ㄱ', edge);

  const wrap = await run(async () => {
    const term = H.term;
    term.focus();
    // An input box 116 cells wide in a 120-cell pane: the caret at 114, so a wide syllable wraps to the next row.
    await new Promise((r) => term.write('\x1b[33;1H❯ ' + 'a'.repeat(112), r));
    await sleep(80);
    compose(term.textarea);
    await sleep(50);
    commit(term.textarea, '한', 'ㄱ');
    await sleep(30);
    const before = { ...at(), ...shows() };
    term.write('\x1b[?25l\x1b[34;1H  한\x1b[34;5H\x1b[?25h'); // the echo, wrapped by the app
    await sleep(25);
    const echoed = { ...at(), ...shows() };
    await sleep(120);
    return { before, echoed, later: { ...at(), ...shows() } };
  });
  check('app wraps before the edge: no text twice', near(wrap.before, 114, 32) && wrap.before.text === '한ㄱ'
    && wrap.echoed.text === 'ㄱ' && near(wrap.later, 4, 33) && wrap.later.text === 'ㄱ', wrap);

  const redraw = await run(async () => {
    const term = H.term;
    term.focus();
    await new Promise((r) => term.write('\x1b[33;1H❯ 세요\x1b[33;3H', r));
    await sleep(80);
    compose(term.textarea);
    await sleep(50);
    const first = shows().text;
    // The program redraws the row (the text after the caret changes), the cursor back on the same cell.
    await new Promise((r) => term.write('\x1b[?25l\x1b[33;1H\x1b[2K❯ 바꿈\x1b[33;3H\x1b[?25h', r));
    await sleep(40);
    return { first, later: shows().text, ...at() };
  });
  check('row redrawn: tail read again', redraw.first === '한세요' && redraw.later === '한바꿈' && near(redraw, 2, 32), redraw);

  await browser.close();
  process.exit(failed ? 1 : 0);
})();
