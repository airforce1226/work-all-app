// Bug 3 (typing 한글 mid-line hid the text after the caret): composes before existing text and checks what the
// preview shows. Cases: one pane; a left/right tmux split (the right pane must stay out); emoji and combining
// characters after the caret (widths as xterm counts them). Usage: node bug3.js [screenshot-prefix]
'use strict';
const h = require('./run');

const cases = [
  // [name, row text written at row 33, caret column (0-based), expected preview text, must not contain]
  ['one pane', '❯ 안녕하세요 world', 6, '한하세요 world', null],
  ['split pane', '❯ 안녕하세요 world' + ' '.repeat(30) + '│ right pane text', 6, '한하세요 world', 'right'],
  ['split, caret at end', '❯ 안녕' + ' '.repeat(40) + '│ right pane text', 6, '한', 'right'],
  ['emoji and combining', '❯ 😀áb 한️ end  hint', 2, '한😀áb 한️ end', 'hint'],
];

(async () => {
  const shot = process.argv[2];
  const { browser, page: first } = await h.launch();
  await first.close();
  let failed = 0;
  for (const [name, row, caret, want, never] of cases) {
    const page = await h.newPage(browser);
    const r = await page.evaluate(async ([row, caret]) => {
      const term = H.term, el = H.el, ta = term.textarea;
      const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      term.focus();
      await new Promise((res) => term.write(`\x1b[33;1H${row}\x1b[33;${caret + 1}H`, res));
      await sleep(80); // output settles
      ta.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
      ta.value = '한';
      ta.dispatchEvent(new CompositionEvent('compositionupdate', { data: '한' }));
      await sleep(30);
      // a spinner frame while composing
      await new Promise((res) => term.write(`\x1b[30;1H* Booping… (3s)\x1b[33;${caret + 1}H`, res));
      await sleep(100);
      const view = el.querySelector('.composition-view');
      const scr = el.querySelector('.xterm-screen').getBoundingClientRect();
      const v = view.getBoundingClientRect();
      const cw = scr.width / term.cols;
      // Cells the tail spans take vs the buffer's cells for the same characters.
      const tailCells = [...view.querySelectorAll('.ime-tail')].reduce((n, e) => n + Math.round(e.getBoundingClientRect().width / cw), 0);
      const line = term.buffer.active.getLine(term.buffer.active.baseY + 32);
      let bufCells = 0;
      const tailText = [...view.querySelectorAll('.ime-tail')].map((e) => e.textContent).join('');
      // Buffer cells from the caret covering the same text: walk cells until their chars make tailText.
      let acc = '';
      for (let x = caret; x < term.cols && acc.length < tailText.length; x++) {
        const c = line.getCell(x);
        if (c.getWidth() === 0) continue;
        acc += c.getChars() || ' ';
        bufCells += c.getWidth();
      }
      return {
        text: view.textContent, col: +((v.left - scr.left) / cw).toFixed(2), row: Math.round((v.top - scr.top) / 20),
        widthCells: +(v.width / cw).toFixed(2), tailCells, bufCells,
        textareaCells: +(ta.getBoundingClientRect().width / cw).toFixed(2),
      };
    }, [row, caret]);
    const ok = r.text === want && (!never || !r.text.includes(never)) && Math.abs(r.col - caret) < 0.1 && r.row === 32
      && r.tailCells === r.bufCells && r.textareaCells <= 2.05 && r.col + r.widthCells <= 120.01;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(r)}`);
    if (shot) await page.screenshot({ path: `${shot}-${name.replace(/\W+/g, '-')}.png`, clip: { x: 20, y: 20 + 4 + 31 * 20, width: 1500, height: 70 } });
    await page.close();
  }
  await browser.close();
  process.exit(failed ? 1 : 0);
})();
