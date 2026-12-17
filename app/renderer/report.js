// 오류 신고 (internal builds; main.js wa:report-*, lib/report.js). A red button at the bottom of the side bar, shown
// from the SSO login on (also on the first-run screens and 내 PC에서 시작하기, its errors included), opens a dialog: what
// happened, and the current window's screenshot, the recent log and 기본 정보, each kept or left out. 보낼 내용 보기
// shows exactly what goes; main took it before the dialog opened, so the dialog is not in the screenshot.
// The team's side (wa-admin members): 설정 > 오류 신고, newest first, with the screenshot, the log and 확인함.
'use strict';

let reportStatus = { available: false, signedIn: false, who: null };

function reportButton() {
  let b = document.getElementById('report-btn');
  if (b) return b;
  b = el('button', 'report-btn', '오류 신고');
  b.id = 'report-btn';
  b.type = 'button';
  b.title = '문제가 생겼을 때 관리자에게 알립니다. 화면과 로그를 함께 보낼 수 있습니다';
  b.hidden = true;
  b.addEventListener('click', () => openReportDialog());
  const foot = document.querySelector('#side footer');
  if (foot) foot.prepend(b);
  return b;
}

// Asks main again (after an SSO login, at start). Never throws.
async function reportRefresh() {
  try { reportStatus = await wa.report.status(); } catch { reportStatus = { available: false }; }
  reportButton().hidden = !(reportStatus.available && reportStatus.signedIn);
}

const reportSize = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`);

let reportOpen = false;
async function openReportDialog() {
  if (reportOpen) return;
  reportOpen = true;
  let draft;
  try { draft = await wa.report.begin(); } catch (err) { reportOpen = false; flash('오류 신고를 열지 못했습니다: ' + errText(err)); return; }
  const before = document.activeElement;
  const back = el('div', 'modal-back');
  const box = el('div', 'modal report-dialog');
  box.append(el('h2', null, '오류 신고'));
  box.append(el('p', 'muted', draft.who ? `보내는 사람: ${draft.who.name || draft.who.username}${draft.who.name && draft.who.username ? ` (${draft.who.username})` : ''}`
    : draft.viaAiFlow ? 'AI Flow 계정으로 보냅니다.' : '보낼 때 회사 계정(SSO)으로 한 번 더 로그인합니다.'));
  const label = el('label', 'field');
  const text = el('textarea');
  text.rows = 5;
  text.maxLength = 4000;
  text.placeholder = '예: 내 PC에서 시작하기 3단계에서 멈췄습니다';
  label.append(el('span', null, '무슨 일이 있었나요?'), text);
  const checks = el('div', 'report-checks');
  const box3 = (name, title, on, note) => {
    const l = el('label', 'check');
    const i = el('input');
    i.type = 'checkbox';
    i.name = name;
    i.checked = on;
    i.disabled = !on;
    l.append(i, el('span', null, title + (note ? ` ${note}` : '')));
    checks.append(l);
    return i;
  };
  const cShot = box3('screenshot', '현재 창 스크린샷', !!draft.screenshot, draft.screenshot ? '' : '(찍지 못했습니다)');
  const cLog = box3('log', '최근 로그', !!draft.log, draft.log ? '' : '(없습니다)');
  const cInfo = box3('info', '기본 정보', true);
  // The screenshot stays on by default; what a terminal shows in it is not scrubbed.
  const warn = el('p', 'report-warn', '터미널에 비밀번호나 토큰이 보이면 스크린샷을 빼 주세요.');
  warn.hidden = !draft.screenshot;
  // 보낼 내용 보기: the very text and picture that go, following the boxes.
  const bView = el('button', 'link', '보낼 내용 보기');
  bView.type = 'button';
  const view = el('div', 'report-view');
  view.hidden = true;
  const drawView = () => {
    const parts = [];
    const body = text.value.trim();
    parts.push(el('h3', null, '내용'), keepText(el('pre', 'report-pre', body || '(아직 적지 않았습니다)')));
    if (cInfo.checked) parts.push(el('h3', null, '기본 정보'), keepText(el('pre', 'report-pre', JSON.stringify(draft.info, null, 2))));
    if (cLog.checked && draft.log) parts.push(el('h3', null, `최근 로그 (${reportSize(new Blob([draft.log]).size)})`), keepText(el('pre', 'report-pre report-log', draft.log)));
    if (cShot.checked && draft.screenshot) {
      const img = el('img', 'report-shot');
      img.src = draft.screenshot;
      img.alt = '현재 창 스크린샷';
      parts.push(el('h3', null, '현재 창 스크린샷'), img);
    }
    view.replaceChildren(...parts);
  };
  bView.addEventListener('click', () => { view.hidden = !view.hidden; bView.textContent = view.hidden ? '보낼 내용 보기' : '보낼 내용 닫기'; if (!view.hidden) drawView(); });
  for (const c of [cShot, cLog, cInfo]) c.addEventListener('change', () => { if (!view.hidden) drawView(); });
  text.addEventListener('input', () => { bSend.disabled = !text.value.trim(); if (!view.hidden) drawView(); });
  const result = el('div', 'result');
  const buttons = el('div', 'buttons');
  const bSend = el('button', 'primary', '보내기');
  const bClose = el('button', null, '취소');
  bSend.disabled = true;
  buttons.append(bSend, bClose);
  box.append(label, checks, warn, bView, view, more('로그에 있는 비밀번호·토큰 같은 값은 [가림]으로 바꿔 보냅니다.\n스크린샷에는 work-all 창만 담깁니다. 보내지 않을 항목은 체크를 끄세요.'), result, buttons);
  back.append(box);
  document.body.append(back);
  text.focus();
  let sending = false;
  let sent = false;
  const close = () => {
    if (sending) return;
    back.remove();
    reportOpen = false;
    if (!sent) wa.report.cancel().catch(() => {});
    if (before && before.isConnected && before !== document.body) before.focus();
  };
  const say = (t, cls) => { result.textContent = t; result.className = 'result ' + (cls || ''); };
  bClose.addEventListener('click', close);
  back.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); close(); } });
  bSend.addEventListener('click', async () => {
    if (!text.value.trim() || sending) return;
    sending = true;
    bSend.disabled = bClose.disabled = true;
    say(draft.who ? '보내는 중입니다…' : '로그인 창에서 회사 계정으로 로그인하세요. 그다음 보냅니다…', 'busy');
    try {
      const r = await wa.report.send(text.value, { screenshot: cShot.checked, log: cLog.checked, info: cInfo.checked });
      sent = true;
      result.className = 'result ok';
      result.replaceChildren(el('span', null, '보냈습니다. 신고 번호 '), keepText(el('code', null, r.id)));
      bSend.hidden = true;
      bClose.textContent = '닫기';
      text.readOnly = true;
      reportRefresh();
    } catch (err) {
      say('보내지 못했습니다: ' + errText(err), 'error');
      bSend.disabled = false;
    } finally {
      sending = false;
      bClose.disabled = false;
    }
  });
}

// --- 설정 > 오류 신고 (wa-admin members) -------------------------------------------------------------------------
function reportsAdminCard() {
  const list = el('div', 'report-list');
  const result = el('div', 'result');
  const c = card('오류 신고', el('p', 'muted', '사용자가 보낸 오류 신고입니다. 새 신고가 위에 옵니다.'), list, result,
    more('신고는 서버에 90일 동안 남고 그 뒤 지워집니다.\n확인함을 누르면 다른 관리자 화면에서도 확인한 것으로 보입니다.\n새 신고는 5분마다 확인해 알림으로 알려 줍니다.'));
  c.id = 'reports-card';
  c.hidden = true;
  const say = (t, cls) => { result.textContent = t; result.className = 'result ' + (cls || ''); };
  const when = (sec) => (sec ? new Date(sec * 1000).toLocaleString(WA_LOCALE, { dateStyle: 'short', timeStyle: 'short' }) : '');
  let shown = 30;
  let rows = [];
  async function load() {
    try {
      const r = await wa.report.list();
      if (!r.admin) return;
      rows = r.reports;
      c.hidden = false;
      draw();
    } catch (err) { if (!c.hidden) say('불러오지 못했습니다: ' + errText(err), 'error'); }
  }
  const showFile = async (q, kind, b) => {
    b.disabled = true;
    try {
      const data = await wa.report.file(q.id, kind);
      const m = modalBox(`${q.id} ${kind === 'screenshot' ? '스크린샷' : '로그'}`);
      m.box.classList.add('report-file');
      if (kind === 'screenshot') { const img = el('img', 'report-shot'); img.src = data; m.box.append(img); } else m.box.append(keepText(el('pre', 'report-pre report-log', data)));
      const row = el('div', 'buttons');
      const bOk = el('button', null, '닫기');
      bOk.addEventListener('click', m.close);
      row.append(bOk);
      m.box.append(row);
      bOk.focus();
    } catch (err) { say('열지 못했습니다: ' + errText(err), 'error'); } finally { b.disabled = false; }
  };
  function draw() {
    list.replaceChildren();
    const open = rows.filter((q) => !q.acked).length;
    c.querySelector('h2').textContent = open ? `오류 신고 · 새 신고 ${open}건` : '오류 신고';
    if (!rows.length) { list.append(el('p', 'muted', '아직 받은 신고가 없습니다.')); return; }
    for (const q of rows.slice(0, shown)) {
      const item = el('div', 'report-item' + (q.acked ? ' acked' : ''));
      const head = el('div', 'report-head');
      if (!q.acked) head.append(el('span', 'report-new', '새 신고'));
      head.append(keepText(el('strong', null, q.name || q.username || '?')));
      if (q.name && q.username) head.append(keepText(el('span', 'muted', q.username)));
      head.append(el('span', 'muted', when(q.at)), keepText(el('span', 'muted', q.id)));
      if (q.from) head.lastChild.title = `보낸 곳 ${q.from}`;
      const body = keepText(el('p', 'report-text', q.text));
      const acts = el('div', 'report-acts');
      if (q.screenshot) { const b = el('button', 'mini', '스크린샷'); b.addEventListener('click', () => showFile(q, 'screenshot', b)); acts.append(b); }
      if (q.log) { const b = el('button', 'mini', '로그'); b.addEventListener('click', () => showFile(q, 'log', b)); acts.append(b); }
      const info = keepText(el('pre', 'report-pre', JSON.stringify(q.info, null, 2)));
      info.hidden = true;
      if (Object.keys(q.info).length) {
        const b = el('button', 'mini', '기본 정보');
        b.addEventListener('click', () => { info.hidden = !info.hidden; });
        acts.append(b);
      }
      if (q.acked) acts.append(el('span', 'muted', `확인함 · ${q.acked.by} · ${when(q.acked.at)}`));
      else {
        const b = el('button', 'mini primary', '확인함');
        b.addEventListener('click', async () => {
          b.disabled = true;
          try { await wa.report.ack(q.id); q.acked = { by: '', at: Math.floor(Date.now() / 1000) }; await load(); } catch (err) { b.disabled = false; say('표시하지 못했습니다: ' + errText(err), 'error'); }
        });
        acts.append(b);
      }
      item.append(head, body, acts, info);
      list.append(item);
    }
    if (rows.length > shown) {
      const b = el('button', 'link', `더 보기 (${rows.length - shown}건)`);
      b.addEventListener('click', () => { shown += 30; draw(); });
      list.append(b);
    }
  }
  return { el: c, load };
}
