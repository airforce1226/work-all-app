// Typing 한글 syllable after syllable, jamo by jamo, as a Korean IME sends it: the next syllable's composition
// starts in the same task as the last one's compositionend, while the program's echo of that last one comes `rtt`
// ms later (a Claude-like redraw of the input row: cursor hidden, row rewritten, cursor put after the caret).
// Each painted frame while composing is checked against what the user typed:
// - wrong: the row as it looks (the drawn row with the preview over it) is not "❯ " + the syllables committed +
//   the one being composed + the text after the caret (mid);
// - behind: the composed text is left of the caret the user typed up to (committed syllables not echoed yet
//   count): the jump back and forth of the user report;
// - cursor: xterm's drawn cursor block shows left of the preview (not under it).
// Usage: node typing.js [rttMs] [end|mid] [stepMs]   (mid: type before existing text, "세요 end")
'use strict';
const h = require('./run');
(async () => {
  const rtt = +(process.argv[2] || 30);
  const mid = process.argv[3] === 'mid';
  const step = +(process.argv[4] || 80);
  const { browser, page } = await h.launch();
  const r = await page.evaluate(async ([rtt, mid, step]) => {
    const term = H.term, el = H.el, ta = term.textarea, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const after = mid ? '세요 end' : '';
    const Y = 33;
    term.focus();
    await new Promise((r) => term.write(`\x1b[${Y};1H❯ ${after}\x1b[${Y};3H`, r));
    await sleep(100);
    const cellsOf = (s) => [...s].reduce((n, ch) => n + charCells(ch), 0);
    let committed = ''; // committed by the IME (sent)
    let echoed = ''; // drawn by the program
    let composing = '';
    const res = { frames: 0, wrong: 0, behind: 0, cursor: 0, samples: [] };
    const cw = () => el.querySelector('.xterm-screen').getBoundingClientRect().width / term.cols;
    // The drawn row as cells: DOM text, each character in the cells xterm gives it.
    const rowCells = () => {
      const row = el.querySelector('.xterm-rows').children[Y - 1];
      const out = [];
      for (const ch of row.textContent) { const w = charCells(ch); if (w === 0) { if (out.length) out[out.length - 1] += ch; continue; } out.push(ch); for (let i = 1; i < w; i++) out.push(''); }
      return out;
    };
    let stop = false;
    const raf = window.requestAnimationFrame;
    const sample = () => {
      if (stop) return;
      if (composing) {
        res.frames++;
        const s = el.querySelector('.xterm-screen').getBoundingClientRect();
        const view = el.querySelector('.composition-view');
        const cells = rowCells();
        const c = cw();
        // Overlay the preview: its spans, each in its cells (xterm's plain text before ime.js fills it).
        let textCol = null, viewCol = null;
        if (view.classList.contains('active')) {
          const v = view.getBoundingClientRect();
          let col = Math.round((v.left - s.left) / c);
          viewCol = col;
          const spans = [...view.children];
          const parts = spans.length ? spans.map((x) => [x.textContent, Math.round(x.getBoundingClientRect().width / c), x.className]) : [[view.textContent, cellsOf(view.textContent), 'ime-text']];
          for (const [t, w, cls] of parts) {
            if (cls === 'ime-text' && textCol == null) textCol = col;
            for (let i = 0; i < w; i++) cells[col + i] = i === 0 ? t : '';
            col += w;
          }
        }
        const looks = cells.map((x) => (x === undefined ? ' ' : x)).join('').trimEnd();
        const want = ('❯ ' + committed + composing + after).trimEnd();
        const caret = 2 + cellsOf(committed);
        const bad = looks !== want;
        if (bad) res.wrong++;
        if (textCol != null && textCol < caret) res.behind++;
        const dc = el.querySelector('.xterm-rows .xterm-cursor');
        if (dc && viewCol != null) { const d = dc.getBoundingClientRect(); if (d.width > 0 && Math.round((d.left - s.left) / c) < viewCol) res.cursor++; }
        if ((bad || (textCol != null && textCol < caret)) && res.samples.length < 6) res.samples.push({ looks, want, textCol, caret });
      }
      raf(sample);
    };
    raf(sample);
    const sent = []; term.onData((d) => sent.push(d));
    // The program's echo of what it got: the row redrawn with the caret after the text received.
    const echo = (d) => {
      echoed += d;
      const line = '❯ ' + echoed + after;
      term.write(`\x1b[?25l\x1b[${Y};1H\x1b[2K${line}\x1b[${Y};${3 + cellsOf(echoed)}H\x1b[?25h`);
    };
    term.onData((d) => setTimeout(() => echo(d), rtt));
    const syllables = [['ㅎ', '하', '한'], ['ㄱ', '그', '글'], ['ㅇ', '이', '입'], ['ㄹ', '려', '력'], ['ㅌ', '테'], ['ㅅ', '스'], ['ㅌ', '트']];
    let base = '';
    for (let i = 0; i < syllables.length; i++) {
      // Chrome: the last syllable's compositionend, then this one's compositionstart, in one task.
      if (i > 0) {
        const done = syllables[i - 1].at(-1);
        ta.dispatchEvent(new CompositionEvent('compositionend', { data: done }));
        committed += done;
        base = ta.value;
      }
      ta.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 229, bubbles: true }));
      ta.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
      for (const t of syllables[i]) {
        if (t !== syllables[i][0]) ta.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 229, bubbles: true }));
        ta.value = base + t;
        composing = t;
        ta.dispatchEvent(new CompositionEvent('compositionupdate', { data: t }));
        await sleep(step);
      }
    }
    const last = syllables.at(-1).at(-1);
    ta.dispatchEvent(new CompositionEvent('compositionend', { data: last }));
    composing = '';
    committed += last;
    await sleep(rtt + 200);
    stop = true;
    return { ...res, sent: sent.join(''), echoed };
  }, [rtt, mid, step]);
  console.log(JSON.stringify({ rtt, mid, step, ...r }));
  await browser.close();
})();
