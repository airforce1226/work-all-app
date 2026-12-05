// 설정 > 폰 연결 (main.js phone, lib/phone.js): on or off for this PC, whether Tailscale is up, the QR code that pairs
// the app, the paired phones with 삭제, 앱 설치 QR (a download link for an Android phone without the app), 아이폰 설치 QR
// (the itms-services link, main.js wa:phone-ios-qr), and under it the Tailscale 준비 guide (main.js wa:tailscale-*,
// lib/tailscale.js). Work-server (tmux) mode only.
/* global keepText, wa, el, card, more, flash, errText, askYes, qrcode, localHidden */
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
let phoneInstalled = null;
let phoneHooked = false;
let phoneOnBox = null; // 폰 연결's switch: the Tailscale guide's last step points at it
function phoneHook() {
  if (phoneHooked) return;
  phoneHooked = true;
  wa.onPhone((s) => { if (phoneDraw) phoneDraw(s); if (phoneInstalled) phoneInstalled(s); });
  wa.onPhonePaired((d) => { if (phonePaired) phonePaired(d); });
  wa.onPhonePairRequest((d) => { if (phoneAsked) phoneAsked(d); else wa.phonePairAnswer(false).catch(() => {}); });
}
const phoneWhen = (ms) => (ms ? new Date(ms).toLocaleString(typeof WA_LOCALE === 'string' ? WA_LOCALE : 'ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '없음');

function phoneSettingsCard() {
  const box = el('div');
  const on = el('input');
  on.type = 'checkbox';
  const onLabel = el('label', 'check');
  onLabel.append(on, el('span', null, '폰에서 이 PC의 work-all 쓰기'));
  const state = el('p', 'muted');
  const bPair = el('button', null, '폰 연결하기');
  const bInstall = el('button', null, '안드로이드 설치 QR');
  const bIos = el('button', null, '아이폰 설치 QR');
  const list = el('div', 'ph-list');
  const row = el('div', 'buttons');
  row.append(bPair, bInstall, bIos);
  box.append(onLabel, state, row, list);
  let st = null;
  const draw = (s) => {
    st = s;
    on.checked = !!s.enabled;
    bPair.disabled = !s.on;
    bInstall.disabled = !s.on || !s.apk;
    bInstall.title = s.on && !s.apk ? 'PC가 아직 앱 설치 파일을 받지 못했습니다' : '';
    bIos.disabled = !s.on;
    bIos.hidden = (!!s.iosApp && s.iosApp.error === 'windows') || localHidden('phone-apk-cache');
    bInstall.hidden = localHidden('phone-apk-cache'); // local mode: no team server's /srv to cache the apps from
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
      r.append(el('span', 'ph-dot' + (live ? ' on' : '')), keepText(el('span', 'ph-name', d.name)), el('span', 'muted', `등록 ${phoneWhen(d.at)} · 마지막 접속 ${live ? '지금' : phoneWhen(d.last)}`), del);
      return r;
    }));
  };
  on.addEventListener('change', async (e) => {
    e.stopPropagation();
    on.disabled = true;
    try { draw(await wa.phoneEnable(on.checked)); } catch (err) { flash(errText(err)); } finally { on.disabled = false; }
  });
  phoneOnBox = on;
  bPair.addEventListener('click', () => phonePairDialog());
  bInstall.addEventListener('click', () => phoneInstallDialog());
  bIos.addEventListener('click', () => phoneIosDialog());
  phoneHook();
  phoneDraw = (s) => { if (box.isConnected) draw(s); };
  wa.phoneStatus().then(draw).catch(() => {});
  return card('폰 연결', el('p', 'muted', '폰 앱(안드로이드·아이폰)에서 AI 창 상태를 보고 답하고, 비서에게 일을 맡기고, 알림을 받습니다.\n폰은 이 PC를 거쳐 서버에 닿습니다. PC가 켜져 있어야 합니다.'),
    box, more('PC와 폰 모두 Tailscale에 같은 계정으로 로그인해 두어야 합니다. 이 PC의 Tailscale 주소에서만 열리고, QR로 연결한 폰만 들어옵니다.\n'
      + '폰에서 보내는 말과 확인 창의 답은 PC에서 직접 한 것과 같이 그대로 갑니다.\n'
      + '처음 켤 때 방화벽이 허용을 물으면 허용을 눌러 주세요. 폰을 잃어버리면 여기서 삭제하세요.'));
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

// 앱 설치 QR: a phone without the app opens the link in its browser and downloads the APK this PC has. Good for ten
// minutes and three downloads; closing the dialog voids it.
async function phoneInstallDialog() {
  let r;
  try { r = await wa.phoneInstallQr(); } catch (err) { flash(errText(err)); return; }
  const back = el('div', 'modal-back');
  const box = el('div', 'modal ph-pair');
  const qr = qrcode(0, 'M');
  qr.addData(r.url, 'Byte');
  qr.make();
  const pic = el('div', 'ph-qr');
  pic.innerHTML = qr.createSvgTag({ cellSize: 5, margin: 3, scalable: true }); // the library's own SVG, from our URL only
  const left = el('p', 'muted');
  const bClose = el('button', null, '닫기');
  bClose.type = 'button';
  const steps = el('ol', 'ph-steps');
  for (const s of ['폰에 Tailscale을 설치하고 PC와 같은 계정으로 로그인합니다.', '폰 카메라로 이 QR을 찍어 링크를 엽니다.', "내려받은 파일을 열어 설치합니다. '출처를 알 수 없는 앱'을 물으면 허용해 주세요."]) steps.appendChild(el('li', null, s));
  const buttons = el('div', 'buttons');
  buttons.append(bClose);
  box.append(el('h2', null, 'QR로 앱 설치'), steps, pic, el('p', 'muted', `앱 버전 ${r.code} · SHA-256 ${r.sha256.slice(0, 12)}…`), left, buttons);
  back.appendChild(box);
  document.body.appendChild(back);
  let uses = r.left;
  let gone = false;
  const tick = () => {
    const s = Math.max(0, Math.round((r.until - Date.now()) / 1000));
    const over = gone || !s;
    left.textContent = over ? '이 QR은 더 쓸 수 없습니다. 닫고 다시 눌러 주세요.' : `${Math.floor(s / 60)}분 ${s % 60}초 동안, ${uses}번 더 내려받을 수 있습니다.`;
    pic.classList.toggle('expired', over);
  };
  tick();
  const timer = setInterval(tick, 1000);
  phoneHook();
  phoneInstalled = (s) => {
    if (s.install && s.install.until === r.until) uses = s.install.left; else gone = true;
    tick();
  };
  function done() { clearInterval(timer); phoneInstalled = null; back.remove(); wa.phoneInstallCancel().catch(() => {}); }
  bClose.addEventListener('click', done);
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape') done(); });
  bClose.focus();
}

// 아이폰 설치 QR: the iPhone camera opens the itms-services link and iOS installs the app from this PC's Tailscale https
// name. Not ready: what to do instead of a QR (HTTPS certificates off in the tailnet: a button to its admin page).
const IOS_ERRORS = {
  nohttps: 'Tailscale에서 HTTPS 인증서가 꺼져 있습니다. 관리 화면의 DNS에서 HTTPS Certificates를 켜고 다시 확인을 눌러 주세요.',
  notailscale: '이 PC의 Tailscale이 꺼져 있거나 로그인되어 있지 않습니다.',
  denied: '이 Windows 계정으로는 Tailscale 인증서를 받을 수 없습니다.',
  inuse: '아이폰 설치에 쓰는 포트를 다른 프로그램이 쓰고 있습니다.',
  noipa: 'PC가 아직 아이폰 앱을 받지 못했습니다. 잠시 뒤 다시 확인을 눌러 주세요.',
  windows: '아이폰 설치는 Windows PC에서만 됩니다.',
  failed: 'Tailscale 인증서를 받지 못했습니다. 잠시 뒤 다시 확인을 눌러 주세요.',
};
async function phoneIosDialog() {
  const back = el('div', 'modal-back');
  const box = el('div', 'modal ph-pair');
  const body = el('div');
  const bClose = el('button', null, '닫기');
  bClose.type = 'button';
  const buttons = el('div', 'buttons');
  buttons.append(bClose);
  box.append(el('h2', null, '아이폰에 앱 설치'), body, buttons);
  back.appendChild(box);
  document.body.appendChild(back);
  let open = true;
  const load = async () => {
    body.replaceChildren(el('p', 'muted', '준비하는 중입니다… 처음에는 1분쯤 걸릴 수 있습니다.'));
    let r;
    try { r = await wa.phoneIosQr(); } catch (err) { r = { error: 'x', text: errText(err) }; }
    if (!open) return;
    if (r.url) {
      const qr = qrcode(0, 'M');
      qr.addData(r.url, 'Byte');
      qr.make();
      const pic = el('div', 'ph-qr');
      pic.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 3, scalable: true }); // the library's own SVG, from our link only
      const steps = el('ol', 'ph-steps');
      for (const t of ['아이폰에서 Tailscale을 켜고 PC와 같은 계정으로 로그인합니다.', '아이폰 카메라로 이 QR을 찍고 설치를 누릅니다.',
        `설치한 뒤 설정 > 일반 > VPN 및 기기 관리 > ${r.teamName || '앱 개발자 이름'} > 신뢰를 누릅니다.`]) steps.appendChild(el('li', null, t));
      body.replaceChildren(steps, pic, el('p', 'muted', `앱 버전 ${r.version} (${r.build})`));
      return;
    }
    const row = el('div', 'buttons');
    const again = el('button', null, '다시 확인');
    again.type = 'button';
    again.addEventListener('click', load);
    if (r.error === 'nohttps' && r.adminUrl) {
      const admin = el('button', 'primary', '관리 화면 열기');
      admin.type = 'button';
      admin.addEventListener('click', () => wa.openExternal(r.adminUrl).catch(() => {}));
      row.append(admin);
    }
    row.append(again);
    body.replaceChildren(el('p', null, r.text || IOS_ERRORS[r.error] || IOS_ERRORS.failed), row);
  };
  function done() { open = false; back.remove(); }
  bClose.addEventListener('click', done);
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape') done(); });
  bClose.focus();
  load();
}

// Tailscale 준비: 폰 연결 opens only on this PC's Tailscale address, so the PC and the phone need Tailscale with the
// same account. One step at a time: 네 goes on, 아니요 shows how and stays. Windows only (main.js wa:tailscale-*).
const TS_APPS = [['안드로이드', 'https://play.google.com/store/apps/details?id=com.tailscale.ipn'], ['아이폰·아이패드', 'https://apps.apple.com/app/tailscale/id1470499037']];
const TS_STEPS = [null,
  { title: 'PC에 설치', ask: 'PC에 Tailscale을 설치했습니까?', how: '설치를 누르면 Windows가 관리자 권한을 한 번 묻습니다. 예를 눌러 주세요.\n설치가 안 되면 열리는 내려받기 페이지에서 받아 설치하세요.' },
  { title: 'PC에서 로그인', ask: 'PC에서 로그인했습니까?', how: '로그인을 누르면 브라우저에 로그인 화면이 열립니다. 휴대폰에서도 쓸 계정으로 로그인하세요.\n작업 표시줄의 Tailscale 아이콘에서 로그인해도 됩니다.' },
  { title: '휴대폰·태블릿에 설치', ask: '휴대폰에 Tailscale 앱을 설치했습니까?', how: '휴대폰 카메라로 기기에 맞는 QR을 찍으면 앱 스토어가 열립니다.\n스토어에서 Tailscale을 찾아 설치해도 됩니다.' },
  { title: '휴대폰에서 로그인', ask: '휴대폰에서 같은 계정으로 로그인했습니까?', how: 'Tailscale 앱을 열고 로그인을 누른 뒤 PC와 같은 계정을 고르세요.\n로그인한 뒤 연결 스위치를 켜 두세요.' },
  { title: '준비 끝' },
];
const tsStateText = (st) => (st.state === 'Running' ? `연결됨 · ${st.ip || '주소 없음'}${st.account ? ` · ${st.account}` : ''}`
  : st.state === 'NeedsLogin' || st.state === 'NoState' ? '로그인이 필요합니다.'
    : st.state === 'Stopped' ? '로그인되어 있지만 꺼져 있습니다. 로그인을 누르면 켭니다.'
      : st.state === 'NeedsMachineAuth' ? '관리자가 이 기기를 승인해야 합니다. 승인되면 여기에 연결됨이 보입니다.'
        : st.state ? '준비하고 있습니다…' : 'Tailscale 서비스가 꺼져 있습니다. Tailscale을 실행해 주세요.');
// Login applies only here: a running, waiting-for-approval or stopped service has nothing to log in.
const tsCanLogin = (st) => !!st.installed && !!st.state && !['Running', 'NeedsMachineAuth'].includes(st.state);

function tailscaleGuideCard() {
  const box = el('div', 'ts-guide');
  box.append(el('p', 'muted', '확인하는 중입니다…'));
  let step = 0;
  let st = null;
  // Per step (1 설치, 2 로그인): a click still running and the line under the buttons. They outlive draw(), so a
  // reply landing after 이전/네 shows up again when the person comes back to that step.
  const busy = { 1: 0, 2: 0 }; // when it started (ms), 0 = idle
  const notes = { 1: '', 2: '' };
  let info = null; // the shown step's status line, action button and note line
  let act = null;
  let sayEl = null;
  let reading = false;
  let lastErr = null;
  const installing = () => { const t = Math.round((Date.now() - busy[1]) / 1000); return `설치하는 중입니다 · ${t >= 60 ? `${Math.floor(t / 60)}분 ` : ''}${t % 60}초. 관리자 권한을 물으면 예를 눌러 주세요.`; };
  const note = (n, text) => { notes[n] = text; if (step === n && sayEl) sayEl.textContent = text; };
  const paint = () => {
    if (step === 1 && busy[1] && sayEl) sayEl.textContent = installing();
    if (!info) return;
    if (act) act.disabled = !!busy[step];
    if (step === 1) {
      info.textContent = st.installed ? `설치되어 있습니다${st.version ? ` · 버전 ${st.version}` : ''}` : '이 PC에 Tailscale이 없습니다.';
      if (act) act.hidden = !!st.installed;
    } else if (step === 2) {
      info.textContent = st.installed ? tsStateText(st) : '이 PC에 Tailscale이 없습니다. 이전 단계에서 설치하세요.';
      if (act) act.hidden = !tsCanLogin(st);
    }
  };
  const refresh = async () => {
    if (reading) return; // the last read is still going: skip this tick
    reading = true;
    try {
      st = await wa.tailscaleStatus();
      lastErr = null;
    } catch (err) {
      const t = errText(err);
      if (t !== lastErr) flash(t);
      lastErr = t;
      return;
    } finally { reading = false; }
    paint();
  };
  const go = (n) => { step = n; draw(); };
  const button = (text, cls, fn) => {
    const b = el('button', cls, text);
    b.type = 'button';
    b.addEventListener('click', fn);
    return b;
  };
  const urlNote = (url) => `브라우저를 열지 못했습니다. 이 주소를 브라우저에 붙여 넣어 주세요.\n${url}`;
  async function install() {
    if (busy[1]) return;
    busy[1] = Date.now();
    note(1, installing());
    paint();
    let r;
    try { r = await wa.tailscaleInstall(); } catch (err) { r = { ok: false, reason: errText(err) }; }
    busy[1] = 0;
    if (r.ok) {
      st = r.status || st;
      note(1, '');
      flash('PC에 Tailscale을 설치했습니다', 'info');
      if (step === 1) go(2); else paint();
      return;
    }
    note(1, r.url ? `${r.reason}.\n${urlNote(r.url)}` : `${r.reason}.${r.opened ? ' 열린 내려받기 페이지에서 받아 설치해 주세요.' : ''}`);
    paint();
    refresh();
  }
  async function login() {
    if (busy[2]) return;
    busy[2] = Date.now();
    note(2, '로그인 화면을 여는 중입니다…');
    paint();
    let r;
    try { r = await wa.tailscaleLogin(); } catch (err) { r = { ok: false, reason: errText(err) }; }
    busy[2] = 0;
    note(2, !r.ok ? r.reason
      : r.url ? urlNote(r.url)
        : r.opened ? '브라우저에서 로그인해 주세요. 끝나면 여기에 연결됨이 보입니다.'
          : r.waiting ? '로그인 화면을 기다리고 있습니다. 브라우저를 확인해 주세요.' : '');
    paint();
    refresh();
  }
  function draw() {
    info = null;
    act = null;
    const s = TS_STEPS[step];
    const parts = [el('p', 'ts-step', `${step}/5 · ${s.title}`)];
    sayEl = el('p', 'muted', notes[step] || '');
    if (step === 1 || step === 2) {
      info = el('p');
      act = step === 1 ? button('설치', 'primary', install) : button('로그인', 'primary', login);
      const row = el('div', 'buttons');
      row.append(act);
      if (step === 1) row.append(button('다시 확인', null, refresh));
      parts.push(info, row);
    } else if (step === 3) {
      const qrs = el('div', 'ts-qrs');
      for (const [name, url] of TS_APPS) {
        const qr = qrcode(0, 'M');
        qr.addData(url, 'Byte');
        qr.make();
        const pic = el('div', 'ph-qr');
        pic.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 3, scalable: true }); // the library's own SVG, from our fixed URL only
        const one = el('div', 'ts-qr');
        one.append(pic, el('p', 'muted', name));
        qrs.appendChild(one);
      }
      parts.push(qrs);
    } else if (step === 4) {
      parts.push(el('p', 'ts-text', `PC와 같은 계정으로 로그인하세요.${st && st.account ? `\nPC 계정: ${st.account}` : ''}`));
    } else {
      parts.push(el('p', null, '이제 위의 폰 연결을 켜고, 폰 연결하기를 눌러 나온 QR을 work-all 앱으로 찍으세요.'));
      const row = el('div', 'buttons');
      row.append(button('폰 연결로 가기', 'primary', () => {
        if (!phoneOnBox || !phoneOnBox.isConnected) return;
        phoneOnBox.scrollIntoView({ block: 'center', behavior: 'smooth' });
        phoneOnBox.focus();
      }));
      parts.push(row);
    }
    const how = el('p', 'muted ts-how', s.how || '');
    how.hidden = true;
    if (s.ask) {
      const row = el('div', 'buttons ts-ask');
      row.append(el('span', null, s.ask), button('네', 'primary', () => go(step + 1)), button('아니요', null, () => { how.hidden = false; }));
      parts.push(row, how);
    }
    parts.push(sayEl);
    if (step > 1) {
      const nav = el('div', 'buttons');
      nav.append(button('이전', 'mini', () => go(step - 1)));
      parts.push(nav);
    }
    box.replaceChildren(...parts);
    paint();
  }
  let ticks = 0;
  const timer = setInterval(() => { // every second: the install clock; every third: step 2 reads the status again
    if (!box.isConnected) { clearInterval(timer); return; }
    if (step === 1 && busy[1] && sayEl) sayEl.textContent = installing();
    if (step === 2 && ++ticks % 3 === 0) refresh();
  }, 1000);
  wa.tailscaleStatus().then((s) => {
    st = s;
    if (!s.windows) { clearInterval(timer); box.replaceChildren(el('p', 'muted', '이 PC에서는 Tailscale을 직접 설치하고 로그인해 주세요.')); return; }
    go(s.installed ? 2 : 1); // installed already: straight to PC 로그인
  }).catch((err) => { clearInterval(timer); box.replaceChildren(el('p', 'muted', `확인하지 못했습니다: ${errText(err)}`)); });
  return card('Tailscale 준비', el('p', 'muted', '폰 연결은 Tailscale로만 열립니다.\nPC와 휴대폰에 Tailscale을 설치하고 같은 계정으로 로그인합니다.'), box);
}
