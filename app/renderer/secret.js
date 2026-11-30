// Password prompts in a terminal. Loaded by index.html before renderer.js, which calls setupSecret(term, pane,
// appKey) for each xterm. A prompt echoes nothing, so a 한글 IME left on types 한글 into the password unseen.
// While the cursor sits after such a prompt (secretPrompt, checked once output pauses and when the terminal is
// focused), keys go through a hidden <input type="password"> instead of xterm's textarea: Chromium turns the IME
// off in a password field, so what is typed is the Latin letters of the keys, whatever the IME mode. The text
// and the keys xterm would translate (secretKey) are passed on with term.input, as if typed into xterm, and the
// app's shortcuts (appKey, renderer.js keyHandler) keep working. A badge by the cursor says so, and warns when
// Caps Lock is on. Enter, Ctrl+C or Ctrl+D ends it until the next output; the next pause decides again.
// Not a prompt: the row the user last typed text on (a prompt comes after Enter, on a row of its own; text typed
// into an agent's input or an editor can end in "비밀번호: "), a hidden cursor (a full-screen program).
// Moving focus between the textarea and the input would send focus reports (DECSET 1004) the program could read
// as part of the password: those made by the move are dropped (muted(), renderer.js onData).
'use strict';
/* global cursorRest, secretPrompt, secretKey */

let secretCaps = null; // Caps Lock as the last key or mouse event saw it; null before any
const secretWatchers = new Set(); // badges shown, redrawn when it changes
for (const type of ['keydown', 'keyup', 'mousedown']) {
  window.addEventListener(type, (e) => {
    if (typeof e.getModifierState !== 'function') return;
    const caps = e.getModifierState('CapsLock');
    if (caps !== secretCaps) { secretCaps = caps; for (const f of [...secretWatchers]) f(); }
  }, true);
}

// -> { muted() }: true while a focus move of its own is under way (its focus reports are to be dropped).
function setupSecret(term, pane, appKey) {
  const box = document.createElement('input');
  box.type = 'password';
  box.className = 'secret-input';
  box.autocomplete = 'off';
  box.spellcheck = false;
  box.tabIndex = -1;
  box.setAttribute('aria-label', '비밀번호');
  const badge = document.createElement('div');
  badge.className = 'secret-badge';
  badge.hidden = true;
  pane.append(box, badge);
  let on = false;
  let held = false; // Enter / Ctrl+C / Ctrl+D ended it: no prompt until new output
  let typedRow = null; // buffer row the user last typed text on (not a control key since)
  let moving = false;
  const move = (f) => { moving = true; try { f(); } finally { moving = false; } };

  const row = () => { const b = term.buffer.active; return b.baseY + b.cursorY; };
  // The cursor row left of the cursor, with the rows it wraps on from (a long prompt in a narrow pane).
  const before = () => {
    const b = term.buffer.active;
    let y = row();
    let text = b.getLine(y)?.translateToString(false, 0, b.cursorX) || '';
    for (let n = 0; n < 3 && y > 0 && b.getLine(y)?.isWrapped; n++) text = (b.getLine(--y)?.translateToString(true) || '') + text;
    return text;
  };
  const cursorHidden = () => !!term._core?.coreService?.isCursorHidden; // xterm 5.5 internals; shown if unknown
  const show = () => {
    badge.textContent = '';
    const main = document.createElement('span');
    main.textContent = '비밀번호 입력 중 · 영문으로 입력됩니다';
    badge.append(main);
    if (secretCaps) {
      const caps = document.createElement('span');
      caps.className = 'secret-caps';
      caps.textContent = 'Caps Lock 켜짐';
      badge.append(caps);
    }
  };
  // By the cursor: right of it on its row, or left of it when the row has no room. The input sits on the cursor.
  // Not drawn while the pane is hidden (nothing to measure; the next render places it) or scrolled back.
  const place = () => {
    const p = pane.getBoundingClientRect();
    const scr = pane.querySelector('.xterm-screen')?.getBoundingClientRect();
    const b = term.buffer.active;
    const away = !p.width || !scr?.width || b.viewportY !== b.baseY;
    badge.style.visibility = away ? 'hidden' : '';
    if (away) return;
    const drawn = pane.querySelector('.xterm-rows .xterm-cursor')?.getBoundingClientRect();
    let c = drawn && drawn.width > 0 ? drawn : null;
    if (!c && term.cols && term.rows) {
      const w = scr.width / term.cols; const h = scr.height / term.rows;
      c = { left: scr.left + b.cursorX * w, top: scr.top + b.cursorY * h, right: scr.left + (b.cursorX + 1) * w, height: h };
    }
    if (!c) return;
    box.style.left = `${Math.round(c.left - p.left)}px`;
    box.style.top = `${Math.round(c.top - p.top)}px`;
    const room = p.width - 8;
    let left = c.right - p.left + 12;
    if (left + badge.offsetWidth > room) left = Math.max(4, c.left - p.left - 12 - badge.offsetWidth);
    badge.style.left = `${Math.round(left)}px`;
    badge.style.top = `${Math.round(c.top - p.top + (c.height - badge.offsetHeight) / 2)}px`;
  };
  const refresh = () => {
    if (!pane.isConnected) { secretWatchers.delete(refresh); return; } // the terminal was disposed
    if (on) { show(); place(); }
  };
  const set = (want) => {
    if (want !== on) {
      on = want;
      badge.hidden = !on;
      if (on) {
        secretWatchers.add(refresh);
        if (document.activeElement === term.textarea) move(() => box.focus());
      } else {
        secretWatchers.delete(refresh);
        box.value = '';
        if (document.activeElement === box) move(() => term.focus());
      }
    }
    refresh();
  };
  const want = () => !held && row() !== typedRow && !cursorHidden() && secretPrompt(before());
  const check = () => { if (pane.isConnected) set(want()); };

  const rest = cursorRest(() => null, check);
  term.onWriteParsed(() => { held = false; rest.wrote(); });
  term.onResize(() => { typedRow = null; rest.wrote(); });
  term.onRender(() => { if (on) place(); }); // scrolled, redrawn
  new ResizeObserver(() => { if (on) place(); }).observe(pane); // shown again with nothing new to render
  // Text typed through xterm marks its row; a control key (Enter, Ctrl+B...) means what comes next is new.
  term.onData((d) => {
    if (on) return; // the prompt's answer (typed, pasted), not a row typed on
    if (/^[^\x00-\x1f\x7f]+$/.test(d)) typedRow = row();
    else if (!/^\x1b\[[IO]$/.test(d)) typedRow = null;
  });
  // The terminal being focused (a click, a tab shown, term.focus()) while a prompt waits: its keys go to the box.
  // Capture, before xterm's own focus listener, so the focus report of this short visit is muted too.
  // A focus from elsewhere (a tab or window switched without a key) also forgets the row typed on.
  pane.addEventListener('focus', (e) => {
    if (e.target !== term.textarea || moving) return;
    if (!pane.contains(e.relatedTarget)) typedRow = null;
    check();
    if (!on) return;
    moving = true;
    setTimeout(() => { moving = false; });
  }, true);
  term.textarea.addEventListener('focus', () => { if (on) box.focus(); });

  box.addEventListener('keydown', (e) => {
    if (!on || e.isComposing || e.keyCode === 229) return;
    if (appKey(e) === false) return; // the app's own shortcut (paste, copy, tab moves...)
    const d = secretKey(e, term.modes.applicationCursorKeysMode);
    if (d == null) return; // text: the input event sends it
    e.preventDefault();
    term.input(d, true);
    if (d === '\r' || d === '\x03' || d === '\x04') { held = true; set(false); }
  });
  // Text as typed. A composition (an IME the browser did not turn off here) goes once it is committed.
  const flush = () => {
    const d = box.value;
    box.value = '';
    if (d && on) term.input(d, true);
  };
  box.addEventListener('input', (e) => { if (!e.isComposing) flush(); });
  box.addEventListener('compositionend', flush);
  // Ctrl+V is appKey's (it stops the browser's paste); another paste (Shift+Insert) goes in as xterm's would.
  box.addEventListener('paste', (e) => {
    e.preventDefault();
    const t = e.clipboardData?.getData('text/plain');
    if (t && on) term.paste(t);
  });
  return { muted: () => moving };
}

if (typeof module !== 'undefined') module.exports = { setupSecret };
