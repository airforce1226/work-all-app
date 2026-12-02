// 컴퓨터 절전 방지 (main.js keepAwake, per PC): while work-all runs, the PC does not go to sleep ('system'), or the
// screen does not turn off and the screen saver does not start either ('display'). The sidebar footer shows it and
// switches it with a click; 설정 has the same choice. A screen lock forced by company policy may still come.
/* global wa, el, showMenu, flash, errText, card, more */
'use strict';

const AWAKE_TEXT = { off: '끔', system: '절전만 막기', display: '화면까지 켜 두기' };
const AWAKE_HELP = {
  off: 'Windows 설정대로 절전하고 화면을 끕니다.',
  system: 'PC가 잠들지 않습니다. 화면은 Windows 설정대로 꺼집니다.',
  display: 'PC가 잠들지 않고, 화면도 꺼지지 않으며 화면 보호기도 뜨지 않습니다.',
};
let awakeMode = 'off';
const awakeSelects = new Set(); // 설정's select, kept in step with the footer

function awakeShow() {
  const b = document.getElementById('awake-ind');
  if (b) {
    b.textContent = awakeMode === 'off' ? '절전 방지 꺼짐' : `절전 방지: ${AWAKE_TEXT[awakeMode]}`;
    b.className = awakeMode === 'off' ? 'off' : 'on';
    b.title = `${AWAKE_HELP[awakeMode]}\nwork-all이 켜져 있는 동안만 적용됩니다. 누르면 바꿉니다.`;
  }
  for (const s of awakeSelects) { if (!s.isConnected) awakeSelects.delete(s); else s.value = awakeMode; }
}

async function awakeSet(mode) {
  try { awakeMode = await wa.keepAwake(mode); awakeShow(); } catch (err) { flash('절전 방지를 바꾸지 못했습니다: ' + errText(err)); }
}

function awakeSetup() {
  const b = document.getElementById('awake-ind');
  if (b) {
    b.addEventListener('click', (e) => showMenu(e, Object.keys(AWAKE_TEXT).map((m) => ({
      label: (m === awakeMode ? '✓ ' : '　') + AWAKE_TEXT[m], title: AWAKE_HELP[m], run: () => awakeSet(m) }))));
  }
  wa.onKeepAwake((m) => { awakeMode = m; awakeShow(); });
  wa.keepAwake().then((m) => { awakeMode = m; awakeShow(); }).catch(() => {});
}

// 설정 > 컴퓨터 절전 방지: saved and applied on change.
function awakeSettingsCard() {
  const sel = el('select');
  for (const m of Object.keys(AWAKE_TEXT)) { const o = el('option', null, AWAKE_TEXT[m]); o.value = m; sel.appendChild(o); }
  sel.value = awakeMode;
  awakeSelects.add(sel);
  const help = el('p', 'muted', AWAKE_HELP[awakeMode]);
  sel.addEventListener('change', async (e) => {
    e.stopPropagation(); // not one of the settings form's values
    await awakeSet(sel.value);
    help.textContent = AWAKE_HELP[awakeMode];
  });
  const row = el('label', 'field');
  row.append(el('span', null, '절전 방지'), sel);
  return card('컴퓨터 절전 방지', el('p', 'muted', 'work-all이 켜져 있는 동안 PC가 잠들거나 화면이 꺼지지 않게 합니다.'), row, help,
    more('앱을 끄면 Windows 설정대로 돌아갑니다. 사이드바 아래쪽의 절전 방지 글자를 눌러서도 바꿀 수 있습니다.\n'
      + '회사 정책으로 정해진 화면 잠금은 막지 못할 수 있습니다.'));
}
