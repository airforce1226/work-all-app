// 제목 표시줄 자동 숨김 (main.js, lib/titlebar.js): on Windows and Linux the main window has no system title bar. A thin
// strip at the very top of the page brings this bar down over the content (the layout does not move): the title and
// 최소화 / 최대화 (이전 크기) / 닫기. It is a drag area, so the window moves and snaps by it, and a double-click on it
// maximizes as on the system bar. Main also brings it down when the mouse rests at the top of the window, as on the
// resize edge of a window that is not maximized, where the strip gets no mouse events. It goes up once the mouse is
// below it. 설정 turns it on and off.
/* global wa, el, card, more, check, errText */
'use strict';

const TITLEBAR_H = 32;
let titleBarState = null; // wa.titleBar(): { available, on, frameless, maximized }

function titleBarSetup() {
  wa.titleBar().then((s) => {
    titleBarState = s;
    if (s && s.frameless) titleBarDraw(s.maximized);
  }).catch(() => {});
}

function titleBarDraw(maximized) {
  const hot = el('div', 'wa-titlebar-hot');
  const bar = el('div', 'wa-titlebar');
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', '창 제목 표시줄');
  const name = el('span', 'wa-titlebar-name', document.title || 'Work-All');
  name.setAttribute('translate', 'no');
  const button = (cls, glyph, action) => {
    const b = el('button', cls, glyph);
    b.type = 'button';
    b.addEventListener('click', (e) => { e.stopPropagation(); b.blur(); wa.windowAction(action).catch(() => {}); });
    return b;
  };
  const bMin = button('wa-tb-min', '–', 'minimize');
  const bMax = button('wa-tb-max', '□', 'maximize');
  const bClose = button('wa-tb-close', '✕', 'close');
  const label = (b, text) => { b.title = text; b.setAttribute('aria-label', text); }; // the glyph alone on screen
  label(bMin, '최소화');
  label(bClose, '닫기');
  const showMax = (on) => { bMax.textContent = on ? '❐' : '□'; label(bMax, on ? '이전 크기' : '최대화'); bar.classList.toggle('max', !!on); };
  showMax(maximized);
  // Not a drag area along the top edge of a window that is not maximized: a press there resizes, never moves.
  bar.append(el('span', 'wa-titlebar-edge'), name, el('span', 'wa-titlebar-fill'), bMin, bMax, bClose);
  document.body.append(hot, bar);

  let shown = false;
  let poll = null;
  let away = 0;
  const hide = () => {
    if (!shown) return;
    shown = false;
    clearInterval(poll);
    bar.classList.remove('shown');
  };
  // Every quarter second while it is out, main says whether the mouse is still on it (over a drag area Windows
  // gives the page no mouse events); once the mouse is below it, or the window left behind, it goes up at once,
  // so it does not keep covering the tabs and buttons at the top of the page.
  const checkHover = async () => {
    let on = false;
    try { on = await wa.titleBarHover(TITLEBAR_H); } catch { /* the window is closing */ }
    away = on ? 0 : away + 1;
    if (away >= 1) hide();
  };
  const show = () => {
    if (shown) return;
    shown = true;
    away = 0;
    bar.classList.add('shown');
    poll = setInterval(checkHover, 250);
  };
  hot.addEventListener('mouseenter', show);
  // Also the top rows of anything under the strip that keeps the mouse to itself.
  window.addEventListener('mousemove', (e) => { if (e.clientY <= 3) show(); }, true);
  window.addEventListener('blur', hide);
  wa.onWindowMaximized(showMax);
  wa.onTitleBarReveal(show); // the mouse rests at the top of the window (main.js), also on a resize edge
}

// 설정 > 제목 표시줄: saved on change, used from the next start (a window cannot drop or get back its frame).
// None on macOS, which keeps its own title bar.
function titleBarSettingsCard() {
  if (!titleBarState || !titleBarState.available) return null;
  const box = check('자동 숨김', '', titleBarState.on);
  const input = box.querySelector('input');
  input.removeAttribute('name');
  const note = el('p', 'muted', '');
  const restart = el('button', 'primary', '지금 다시 시작');
  restart.type = 'button';
  restart.hidden = true;
  restart.addEventListener('click', () => wa.relaunch());
  const row = el('div', 'buttons');
  row.append(restart);
  input.addEventListener('change', async (e) => {
    e.stopPropagation(); // not one of the settings form's values
    try {
      const r = await wa.setTitleBar(input.checked);
      titleBarState.on = r.on;
      note.textContent = r.changed ? '다시 시작하면 적용됩니다.' : '저장했습니다.';
      restart.hidden = !r.changed;
    } catch (err) {
      note.textContent = '저장하지 못했습니다: ' + errText(err);
      input.checked = titleBarState.on;
    }
  });
  return card('제목 표시줄', el('p', 'muted', '마우스를 화면 맨 위에 올리면 최소화·최대화·닫기 버튼이 나타납니다.'), box, note, row,
    more('끄면 시스템의 기본 제목 표시줄이 늘 보입니다. 바꾼 설정은 앱을 다시 시작하면 적용됩니다.\n'
      + '나타난 막대를 끌어 창을 옮기고, 두 번 누르면 최대화하거나 이전 크기로 돌아갑니다.'));
}

titleBarSetup();
