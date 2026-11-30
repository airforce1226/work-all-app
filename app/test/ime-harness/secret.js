// Password prompts (renderer/secret.js): while the cursor waits after one, keys go to a hidden password input
// (no IME there) and reach the terminal as typed; elsewhere they stay with xterm's textarea. Exits 1 on a failed
// check. Synthetic keys only: whether the PC's IME really stays off in the input is Chromium's, not checked here.
'use strict';
const { launch } = require('./run');

(async () => {
  const { browser, page } = await launch();
  const fails = [];
  const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(detail)}`); if (!ok) fails.push(name); };
  const write = (s) => page.evaluate((x) => new Promise((r) => H.term.write(x, r)), s);
  const pause = (ms = 120) => page.waitForTimeout(ms);
  const state = () => page.evaluate(() => {
    const a = document.activeElement;
    const b = H.el.querySelector('.secret-badge');
    const c = H.el.querySelector('.xterm-rows .xterm-cursor')?.getBoundingClientRect();
    const r = b && !b.hidden ? b.getBoundingClientRect() : null;
    return { focus: a === H.term.textarea ? 'textarea' : a?.className || a?.tagName, badge: r ? b.textContent : null,
      near: !!(r && c && Math.abs(r.top + r.height / 2 - (c.top + c.height / 2)) < c.height && r.left > c.right), sent: H.sent.join('') };
  });
  const clear = () => page.evaluate(() => { H.sent = []; });

  await page.evaluate(() => H.term.focus());
  await write('lee@host:~$ sudo ls\r\n[sudo] password for lee: ');
  await pause();
  let s = await state();
  check('prompt: focus moves to the password input', s.focus === 'secret-input', s);
  check('prompt: badge by the cursor', s.near && /영문/.test(s.badge || ''), s);
  await clear();
  await page.keyboard.type('aB3!');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Control+U');
  await page.keyboard.type('pw');
  s = await state();
  check('typed text and keys reach the terminal', s.sent === 'aB3!\x7f\x15pw', s);
  await page.evaluate(() => H.term.textarea.focus()); // a click on the terminal
  s = await state();
  check('focusing the terminal again lands in the input', s.focus === 'secret-input', s);
  await page.keyboard.press('Enter');
  s = await state();
  check('Enter: sent and back to xterm', s.sent.endsWith('\r') && s.focus === 'textarea' && s.badge === null, s);
  await page.evaluate(() => H.term.textarea.blur());
  await page.evaluate(() => H.term.focus());
  s = await state();
  check('no new output after Enter: stays with xterm', s.focus === 'textarea', s);
  await write('\r\nfile1  file2\r\nlee@host:~$ ');
  await pause();
  await clear();
  await page.keyboard.type('ls');
  s = await state();
  check('shell prompt: xterm types', s.focus === 'textarea' && s.sent === 'ls', s);

  await write('\r\nlee@host:~$ echo 비밀번호: ');
  await pause();
  s = await state();
  check('비밀번호: typed after a shell prompt is no prompt', s.focus === 'textarea' && s.badge === null, s);
  await write('\x1b[2J\x1b[H╭──────╮\r\n│ > 비밀번호: ');
  await pause();
  s = await state();
  check('비밀번호: in an agent input box is no prompt', s.focus === 'textarea' && s.badge === null, s);

  await write("\x1b[2J\x1b[Hlee@10.0.0.5's password: ");
  await pause();
  await page.evaluate(() => H.el.querySelector('.secret-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', bubbles: true, modifierCapsLock: true })));
  s = await state();
  check('Caps Lock on: the badge warns', /Caps Lock/.test(s.badge || '') && s.focus === 'secret-input', s);
  await page.evaluate(() => H.el.querySelector('.secret-input').dispatchEvent(new KeyboardEvent('keyup', { key: 'a', code: 'KeyA', bubbles: true, modifierCapsLock: false })));
  s = await state();
  check('Caps Lock off: no warning', !/Caps Lock/.test(s.badge || ''), s);
  await clear();
  await page.keyboard.press('Control+C');
  s = await state();
  check('Ctrl+C: sent and back to xterm', s.sent === '\x03' && s.focus === 'textarea', s);
  await write('\r\nPassword: ');
  await pause();
  s = await state();
  check('a new prompt after output: input again', s.focus === 'secret-input', s);
  await write('\r\nPermission denied\r\n$ ');
  await pause();
  s = await state();
  check('the prompt gone (output moved on): back to xterm', s.focus === 'textarea' && s.badge === null, s);
  // Right edge: the badge goes left of the cursor and stays inside the pane.
  await write('\r\n' + 'x'.repeat(100) + ' Password: ');
  await pause();
  const edge = await page.evaluate(() => { const p = H.el.getBoundingClientRect(); const b = H.el.querySelector('.secret-badge').getBoundingClientRect(); return { right: b.right, pane: p.right, w: b.width }; });
  check('at the row end the badge stays inside the pane', edge.w > 0 && edge.right <= edge.pane, edge);

  // Text the user types (echoed) ending in "password: " is no prompt; after Enter a real one is.
  await write('\x1b[2J\x1b[H$ ');
  await pause();
  await page.evaluate(() => H.term.focus());
  await page.keyboard.type('note password: ');
  await write('note password: ');
  await pause();
  s = await state();
  check('typed "password: " on the row: xterm keeps the keys', s.focus === 'textarea' && s.badge === null, s);
  await page.keyboard.press('Enter');
  await write('\r\nPassword: ');
  await pause();
  s = await state();
  check('after Enter a prompt counts again', s.focus === 'secret-input', s);
  // Focus reports (DECSET 1004) of the move to the input and back never reach the program.
  await page.keyboard.press('Control+C');
  await write('\r\n$ \x1b[?1004h');
  await pause();
  await page.evaluate(() => { H.term.textarea.blur(); H.term.focus(); });
  await clear();
  await write('\r\nPassword: ');
  await pause();
  await page.evaluate(() => H.term.textarea.focus()); // a click while the input has it
  await page.keyboard.type('pw');
  await page.keyboard.press('Enter');
  s = await state();
  check('no focus report around the password', s.sent === 'pw\r', s);
  await write('\x1b[?1004l');
  // A full-screen program hiding the cursor (xterm internals: an xterm update that drops them fails here).
  await page.keyboard.press('Control+C');
  await write('\r\n\x1b[?25lPassword: ');
  await pause();
  s = await state();
  check('hidden cursor: xterm keeps the keys', s.focus === 'textarea' && s.badge === null, s);
  await write('\x1b[?25h');
  await pause();
  s = await state();
  check('cursor shown again: input', s.focus === 'secret-input', s);
  // A prompt in a hidden pane (a saved session's tab connecting in the background): placed once shown.
  await page.evaluate(() => { H.term.textarea.blur(); H.el.classList.remove('shown'); H.el.style.display = 'none'; });
  await write("\r\nkim@10.0.0.5's password: ");
  await pause();
  await page.evaluate(() => { H.el.style.display = ''; H.el.classList.add('shown'); H.term.refresh(0, H.term.rows - 1); });
  await pause(100);
  s = await state();
  check('hidden when it came: by the cursor once shown', s.near, s);

  await browser.close();
  if (fails.length) { console.log(`${fails.length} failed`); process.exit(1); }
  console.log('all passed');
})().catch((e) => { console.error(e); process.exit(1); });
