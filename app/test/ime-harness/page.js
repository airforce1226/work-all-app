// In-page side of the IME harness: a terminal set up like renderer.js getTerm, with the app's own ime.js.
(() => {
  // Frames: every rAF callback of a frame runs, then the sampler, so a sample is what that frame paints.
  const nativeRaf = window.requestAnimationFrame.bind(window);
  let queue = [];
  let nextId = 1;
  let sampler = null;
  let held = false; // H.hold(true): frames stop, as in a hidden or minimized window
  const tick = () => {
    if (held) { nativeRaf(tick); return; }
    const q = queue; queue = [];
    for (const [, f] of q) { try { f(performance.now()); } catch (e) { console.error(e); } }
    if (sampler) sampler();
    nativeRaf(tick);
  };
  nativeRaf(tick);
  window.requestAnimationFrame = (f) => { const id = nextId++; queue.push([id, f]); return id; };
  window.cancelAnimationFrame = (id) => { queue = queue.filter((x) => x[0] !== id); };

  const H = {};
  window.H = H;
  H.hold = (on) => { held = on; };
  H.setup = () => {
    const el = document.createElement('div');
    el.className = 'pane shown';
    el.style.cssText = 'left:30px;top:20px;width:1500px;height:900px;inset:auto';
    document.body.appendChild(el);
    const term = new Terminal({
      fontFamily: '"D2Coding", "Cascadia Mono", Consolas, "Malgun Gothic", monospace',
      fontSize: 14, cursorBlink: true, scrollback: 5000, allowProposedApi: true, cols: 120, rows: 40,
      theme: window.WA_THEMES['Campbell Powershell'],
    });
    term.open(el);
    setupIme(term, el, () => H.trackHiddenCursor, (fresh) => fresh ? H.readPaneCursor?.() : H.cachedPaneCursor);
    H.sent = [];
    let secret = null; // as renderer.js: focus reports of secret.js's own focus moves are dropped
    term.onData((d) => { if (!(secret?.muted() && (d === '\x1b[I' || d === '\x1b[O'))) H.sent.push(d); });
    if (typeof setupSecret === 'function') secret = setupSecret(term, el, (e) => !(e.ctrlKey && e.code === 'KeyV')); // Ctrl+V: the app's
    H.term = term; H.el = el;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rnd = (seed) => () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

  // records: [[delayMs, Uint8Array]...]. split: cut each record at random offsets, small delays between.
  // compose: { at: ms after start, text: ['ㅎ','하','한'], end: ms }. Returns sample stats.
  H.play = async (b64, tim, opt) => {
    const all = typeof b64 === 'string' ? Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) : Uint8Array.from(b64);
    const records = []; let off = 0;
    for (const [d, n] of tim) { records.push([d * 1000 * (opt.speed || 1), all.subarray(off, off + n)]); off += n; }
    const term = H.term, el = H.el, ta = term.textarea;
    const cell = () => term._core._renderService.dimensions.css.cell;
    const r = rnd(opt.seed || 1);
    let truth = opt.truth || null; // the caret: given, else the cursor cell at the end of a record followed by a pause
    const truths = new Map();
    let composing = false;
    const s = { frames: 0, off: 0, offAtBuffer: 0, offRow: 0, hiddenView: 0, cursorOff: 0, renders: 0, offSamples: [] };
    term.onRender(() => { if (composing) s.renders++; });
    sampler = () => {
      if (!composing || !truth) return;
      const view = el.querySelector('.composition-view');
      const scr = el.querySelector('.xterm-screen').getBoundingClientRect();
      s.frames++;
      if (!view.classList.contains('active')) { s.hiddenView++; return; }
      const v = view.getBoundingClientRect();
      const c = cell();
      const left = v.left - scr.left, top = v.top - scr.top;
      const tl = truth.x * c.width, tt = truth.y * c.height;
      const bad = Math.abs(left - tl) > 1.5 || Math.abs(top - tt) > 1.5;
      if (bad) { s.off++; { const b = term.buffer.active; if (Math.abs(left - Math.min(b.cursorX, term.cols - 1) * c.width) < 1.5 && Math.abs(top - b.cursorY * c.height) < 1.5) s.offAtBuffer++; } if (Math.abs(top - tt) > 1.5) s.offRow++; if (s.offSamples.length < 8) s.offSamples.push({ t: Math.round(performance.now() - t0), row: +(top / c.height).toFixed(2), col: +(left / c.width).toFixed(2), truth: { ...truth } }); }
      const dc = el.querySelector('.xterm-rows .xterm-cursor');
      if (dc) { const d = dc.getBoundingClientRect(); if (Math.abs(d.top - scr.top - tt) > 1.5 || Math.abs(d.left - scr.left - tl) > 1.5) s.cursorOff++; }
    };
    const compose = async () => {
      await reached; // the first screen is drawn (records before it may take long when split finely)
      await sleep(opt.compose.at);
      ta.focus();
      const texts = opt.compose.text;
      ta.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 229, bubbles: true }));
      ta.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
      composing = true;
      for (const t of texts) {
        ta.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 229, bubbles: true }));
        ta.value = t;
        ta.dispatchEvent(new CompositionEvent('compositionupdate', { data: t }));
        ta.dispatchEvent(new InputEvent('input', { data: t, inputType: 'insertCompositionText', isComposing: true }));
        await sleep(opt.compose.step || 150);
      }
    };
    let reach; const reached = new Promise((r) => { reach = r; });
    const t0 = performance.now();
    const composeDone = opt.compose ? compose() : Promise.resolve();
    for (let i = 0; i < records.length; i++) {
      const [delay, bytes] = records[i];
      await sleep(delay);
      if (i === (opt.compose?.afterRecord ?? 0)) reach();
      const parts = [];
      if (opt.split) {
        let p = 0;
        while (p < bytes.length) { const n = 1 + Math.floor(r() * Math.min(bytes.length - p, opt.split)); parts.push(bytes.subarray(p, p + n)); p += n; }
      } else parts.push(bytes);
      const pause = i + 1 < records.length ? records[i + 1][0] : 1000;
      for (let j = 0; j < parts.length; j++) {
        const last = j === parts.length - 1;
        term.write(parts[j], last ? () => {
          const b = term.buffer.active;
          if (pause >= 30 * (opt.speed || 1) && !term._core.coreService.isCursorHidden && b.viewportY === b.baseY) {
            const k = b.cursorX + ',' + b.cursorY; if (!opt.truth) truth = { x: b.cursorX, y: b.cursorY };
            truths.set(k, (truths.get(k) || 0) + 1);
          }
        } : undefined);
        if (!last && opt.splitDelay) await sleep(r() * opt.splitDelay);
      }
    }
    await composeDone;
    await sleep(300);
    composing = false;
    ta.dispatchEvent(new CompositionEvent('compositionend', { data: opt.compose ? opt.compose.text.at(-1) : '' }));
    await sleep(50);
    s.truths = Object.fromEntries(truths);
    return s;
  };
})();
