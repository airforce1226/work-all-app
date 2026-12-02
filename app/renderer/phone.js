// 설정 > 폰 연결 (main.js phone, lib/phone.js): on or off for this PC, whether Tailscale is up, the QR code that pairs
// the Android app, the paired phones with 삭제. Work-server (tmux) mode only.
/* global wa, el, card, more, flash, errText, askYes, qrcode */
'use strict';

// 설정 shows the card (main.js never starts the link unless it was switched on there). false hides it again.
const PHONE_READY = true;

const PHONE_ERRORS = {
  notailscale: '이 PC에서 Tailscale이 꺼져 있습니다. Tailscale을 켜고 로그인하면 30초 안에 열립니다.',
  inuse: '연결에 쓰는 포트를 다른 프로그램이 쓰고 있습니다.',
};
// The main process's pushes, subscribed once (preload's on() cannot unsubscribe): to the card and dialog shown now.
let phoneDraw = null;
let phonePaired = null;
let phoneAsked = null;
let phoneHooked = false;
function phoneHook() {
  if (phoneHooked) return;
  phoneHooked = true;
  wa.onPhone((s) => { if (phoneDraw) phoneDraw(s); });
  wa.onPhonePaired((d) => { if (phonePaired) phonePaired(d); });
  wa.onPhonePairRequest((d) => { if (phoneAsked) phoneAsked(d); else wa.phonePairAnswer(false).catch(() => {}); });
}
const phoneWhen = (ms) => (ms ? new Date(ms).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '없음');

function phoneSettingsCard() {
  const box = el('div');
  const on = el('input');
  on.type = 'checkbox';
  const onLabel = el('label', 'check');
  onLabel.append(on, el('span', null, '폰에서 이 PC의 work-all 쓰기'));
  const state = el('p', 'muted');
  const bPair = el('button', null, '폰 연결하기');
  const list = el('div', 'ph-list');
  box.append(onLabel, state, bPair, list);
  let st = null;
  const draw = (s) => {
    st = s;
    on.checked = !!s.enabled;
    bPair.disabled = !s.on;
    state.textContent = !s.enabled ? '꺼져 있습니다.'
      : s.on ? `열려 있습니다 · Tailscale ${s.address}:${s.port} · 지금 연결된 폰 ${s.connected.length}대`
        : PHONE_ERRORS[s.error] || (s.error ? `열지 못했습니다: ${s.error}` : '여는 중입니다…');
    list.replaceChildren(...s.devices.map((d) => {
      const r = el('div', 'ph-row');
      const del = el('button', 'mini', '삭제');
      del.addEventListener('click', async () => {
        if (!(await askYes(`${d.name}의 연결을 지울까요?\n그 폰은 다시 QR로 연결해야 합니다.`, '지우기', '취소'))) return;
        try { draw(await wa.phoneRemove(d.id)); } catch (err) { flash(errText(err)); }
      });
      const live = s.connected.includes(d.id);
      r.append(el('span', 'ph-dot' + (live ? ' on' : '')), el('span', 'ph-name', d.name), el('span', 'muted', `등록 ${phoneWhen(d.at)} · 마지막 접속 ${live ? '지금' : phoneWhen(d.last)}`), del);
      return r;
    }));
  };
  on.addEventListener('change', async (e) => {
    e.stopPropagation();
    on.disabled = true;
    try { draw(await wa.phoneEnable(on.checked)); } catch (err) { flash(errText(err)); } finally { on.disabled = false; }
  });
  bPair.addEventListener('click', () => phonePairDialog());
  phoneHook();
  phoneDraw = (s) => { if (box.isConnected) draw(s); };
  wa.phoneStatus().then(draw).catch(() => {});
  return card('폰 연결', el('p', 'muted', '안드로이드 앱에서 AI 창 상태를 보고 답하고, 비서에게 일을 맡기고, 알림을 받습니다.\n폰은 이 PC를 거쳐 서버에 닿습니다. PC가 켜져 있어야 합니다.'),
    box, more('PC와 폰 모두 Tailscale에 같은 계정으로 로그인해 두어야 합니다. 이 PC의 Tailscale 주소에서만 열리고, QR로 연결한 폰만 들어옵니다.\n'
      + '폰에서 보내는 말과 확인 창의 답은 PC에서 직접 한 것과 같이 그대로 갑니다.\n'
      + '처음 켤 때 Windows 방화벽이 허용을 물으면 허용을 눌러 주세요. 폰을 잃어버리면 여기서 삭제하세요.'));
}

// The QR code: good for five minutes and one phone. Closes by itself once a phone is paired.
async function phonePairDialog() {
  let payload;
  try { payload = await wa.phonePair(); } catch (err) { flash(errText(err)); return; }
  const back = el('div', 'modal-back');
  const box = el('div', 'modal ph-pair');
  const qr = qrcode(0, 'M');
  qr.addData(payload, 'Byte');
  qr.make();
  const pic = el('div', 'ph-qr');
  pic.innerHTML = qr.createSvgTag({ cellSize: 5, margin: 3, scalable: true }); // the library's own SVG, from our payload only
  const left = el('p', 'muted');
  const bClose = el('button', null, '닫기');
  bClose.type = 'button';
  const steps = el('ol', 'ph-steps');
  for (const s of ['폰에 Tailscale을 설치하고 PC와 같은 계정으로 로그인합니다.', '폰에 work-all 앱을 설치합니다.', '앱에서 PC 연결을 누르고 이 QR을 찍습니다.']) steps.appendChild(el('li', null, s));
  const buttons = el('div', 'buttons');
  buttons.append(bClose);
  // A phone that used the code waits here for a yes: its name and key fingerprint, which the app shows too.
  const ask = el('div', 'ph-ask');
  ask.hidden = true;
  box.append(el('h2', null, '폰 연결하기'), steps, pic, left, ask, buttons);
  back.appendChild(box);
  document.body.appendChild(back);
  const until = Date.now() + 5 * 60 * 1000;
  const tick = () => {
    const s = Math.max(0, Math.round((until - Date.now()) / 1000));
    left.textContent = s ? `${Math.floor(s / 60)}분 ${s % 60}초 동안 쓸 수 있습니다. 한 번 쓰면 사라집니다.` : '시간이 지났습니다. 닫고 다시 눌러 주세요.';
    if (!s) pic.classList.add('expired');
  };
  tick();
  const timer = setInterval(tick, 1000);
  phoneHook();
  phonePaired = (d) => { flash(`${d.name}이(가) 연결됐습니다`, 'info'); done(); };
  phoneAsked = (d) => {
    clearInterval(timer);
    pic.classList.add('expired');
    left.textContent = '';
    const yes = el('button', 'primary', '연결');
    const no = el('button', null, '거절');
    for (const b of [yes, no]) b.type = 'button';
    const row = el('div', 'buttons');
    row.append(yes, no);
    ask.replaceChildren(el('p', null, `${d.name}이(가) 연결을 요청합니다.`), el('p', 'ph-fp', `키 지문 ${d.fp}`),
      el('p', 'muted', '폰 화면의 지문과 같을 때만 연결을 누르세요. 다르면 다른 기기입니다.'), row);
    ask.hidden = false;
    yes.addEventListener('click', () => { yes.disabled = no.disabled = true; wa.phonePairAnswer(true).catch((err) => flash(errText(err))); });
    no.addEventListener('click', () => { wa.phonePairAnswer(false).catch(() => {}); done(); });
    no.focus(); // a stray Enter must not let an unknown device in
  };
  function done() { clearInterval(timer); phonePaired = null; phoneAsked = null; back.remove(); wa.phonePairCancel().catch(() => {}); }
  bClose.addEventListener('click', done);
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape') done(); });
  bClose.focus();
}
