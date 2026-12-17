// 서버 메모리 가드 (main.js memGuard, lib/memguard.js): the compact line in the sidebar footer, the 도구 row's
// count, the side-panel tab (MemAvailable, swap, this account's biggest processes, 종료 for its work processes)
// and its card in 설정. main.js reads every 20 s and warns once per crossing; nothing is ended without a click.
/* global wa, el, errText, askYes, flash, showPage, pageCloser, sub, activateSub, render, card, field */
'use strict';

let memGuardLast = null; // the last state from main.js (wa:memguard)
let memGuardLevel = 'ok';

const memGuardGb = (kb) => (kb / 1048576).toFixed(1);
const MEM_LEVEL_TEXT = { ok: '정상', warn: '주의', kill: '위험' };

function memGuardAge(s) {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d}일 ${h}시간`;
  if (h) return `${h}시간 ${m}분`;
  return m ? `${m}분` : `${s}초`;
}

const memGuardClock = (ms) => new Date(ms).toTimeString().slice(0, 8);

// The sidebar footer line: always there once a first read came in.
function memGuardIndicator() {
  const ind = document.getElementById('memguard-ind');
  if (!ind) return;
  const v = memGuardLast;
  if (!v || (!v.mem && !v.error)) { ind.hidden = true; return; }
  ind.hidden = false;
  ind.className = 'lvl-' + (v.mem ? v.level : 'unknown');
  if (!v.mem) {
    ind.textContent = '서버 메모리: 읽지 못함';
    ind.title = `${v.error || ''}\n누르면 서버 메모리 가드를 엽니다`;
    return;
  }
  const m = v.mem;
  ind.textContent = `메모리 ${memGuardGb(m.availKb)}G 남음 · 스왑 ${Math.round(m.swapPct)}%` + (v.alerts.length ? ` · ${MEM_LEVEL_TEXT[v.level]}` : '');
  ind.title = `작업 서버 ${v.host} · ${memGuardClock(v.at)} 확인\n사용 가능 ${memGuardGb(m.availKb)} / ${memGuardGb(m.totalKb)} GB · 스왑 ${memGuardGb(m.swapUsedKb)} / ${memGuardGb(m.swapTotalKb)} GB`
    + (v.alerts.length ? '\n' + v.alerts.map((a) => a.text).join('\n') : '') + '\n누르면 서버 메모리 가드를 엽니다';
}

// The 도구 row's count of active warnings (null when there are none).
function memGuardBadge() {
  const n = memGuardLast && memGuardLast.mem ? memGuardLast.alerts.length : 0;
  return n ? el('span', 'count mg-' + memGuardLast.level, String(n)) : null;
}

function memGuardSetup() {
  const ind = document.getElementById('memguard-ind');
  if (ind) ind.addEventListener('click', () => openMemGuard());
  wa.onMemGuard((v) => {
    memGuardLast = v;
    memGuardIndicator();
    memGuardRenderPage();
    const level = v.mem ? v.level + ':' + v.alerts.length : 'none';
    if (level !== memGuardLevel) { memGuardLevel = level; render(); } // the 도구 row's count
  });
  wa.onMemGuardOpen(() => openMemGuard());
  wa.memGuardGet(false).then((v) => { if (!memGuardLast) { memGuardLast = v; memGuardIndicator(); } }).catch(() => {});
}

function openMemGuard() {
  if (sub.open.has('memguard')) { activateSub('memguard'); return; }
  const page = el('div', 'page memguard');
  const head = el('div', 'page-head');
  const bRefresh = el('button', null, '새로 읽기');
  const bClose = el('button', null, '닫기');
  const right = el('div', 'head-right');
  right.append(bRefresh, bClose);
  head.append(el('h1', null, '서버 메모리 가드'), right);
  page.append(head, el('div', 'mg-body'));
  showPage(page, 'memguard');
  const close = pageCloser(page);
  bClose.addEventListener('click', close);
  page.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  const refresh = async () => {
    bRefresh.disabled = true;
    try { memGuardLast = await wa.memGuardGet(true); memGuardIndicator(); memGuardRenderPage(); } catch (err) { flash('읽지 못했습니다: ' + errText(err)); } finally { bRefresh.disabled = false; }
  };
  bRefresh.addEventListener('click', refresh);
  memGuardRenderPage();
  refresh();
}

function memGuardRenderPage() {
  const body = document.querySelector('.page.memguard .mg-body');
  if (!body) return;
  const v = memGuardLast;
  if (!v || (!v.mem && !v.error)) { body.replaceChildren(el('div', 'muted', '읽는 중입니다…')); return; }
  const parts = [];
  parts.push(el('div', 'muted mg-status', v.mem ? `작업 서버 ${v.host} · ${memGuardClock(v.at)} 확인 · 20초마다 다시 읽습니다` + (v.error ? ` · 마지막 읽기 실패: ${v.error}` : '')
    : `읽지 못했습니다: ${v.error}`));
  if (v.mem) {
    const s = v.settings;
    const m = v.mem;
    const metrics = el('div', 'metrics');
    const metric = (label, value, subText, cls) => {
      const x = el('div', 'metric');
      x.append(el('div', 'label', label), el('div', 'value ' + (cls || ''), value), el('div', 'sub', subText));
      return x;
    };
    const low = v.alerts.some((a) => a.kind === 'mem');
    const swapHigh = v.alerts.some((a) => a.kind === 'swap');
    metrics.append(
      metric('사용 가능 메모리', `${memGuardGb(m.availKb)} GB`, `전체 ${memGuardGb(m.totalKb)} GB · 기준 ${s.memAvailGb} GB 미만이면 위험`, low ? 'error' : 'ok'),
      metric('스왑 사용', m.swapTotalKb ? `${m.swapPct}%` : '스왑 없음', m.swapTotalKb ? `${memGuardGb(m.swapUsedKb)} / ${memGuardGb(m.swapTotalKb)} GB · ${s.swapPct}% 초과이면서 사용 가능 메모리가 ${s.memAvailGb * 2} GB 미만이면 위험` : '',
        swapHigh ? 'error' : 'ok'),
      metric('상태', MEM_LEVEL_TEXT[v.level], v.alerts.length ? `경고 ${v.alerts.length}건` : '경고 없음', { ok: 'ok', warn: 'wait', kill: 'error' }[v.level]),
    );
    parts.push(metrics);
    if (v.alerts.length) {
      const biggest = v.procs.find((p) => p.killable);
      const hint = v.alerts.some((a) => a.kind === 'mem' || a.kind === 'swap') && biggest
        ? `\n팀 규칙: 가장 큰 작업 프로세스부터 종료합니다. 지금은 PID ${biggest.pid} ${biggest.cmd} (${memGuardGb(biggest.rssKb)} GB)입니다.` : '';
      parts.push(el('div', 'notice mg-' + v.level, v.alerts.map((a) => (a.level === 'kill' ? '[위험] ' : '[주의] ') + a.text).join('\n') + hint
        + (v.alerts.some((a) => a.level === 'warn') ? '\n주의 단계(계속 늘어나는 프로세스)는 바로 끄지 말고 그 작업을 시작한 사람에게 먼저 물어보세요.' : '')));
    }
    parts.push(el('h2', 'mg-h', '내 계정의 프로세스 (메모리 많이 쓰는 순)'));
    const t = el('table', 'mg-procs');
    const hr = el('tr');
    for (const x of ['PID', '메모리', '실행 시간', '명령', '폴더', '']) hr.appendChild(el('th', null, x));
    t.appendChild(hr);
    for (const p of v.procs) {
      const tr = el('tr');
      const alert = v.alerts.find((a) => a.pid === p.pid && a.start === p.start);
      if (alert) tr.className = 'mg-' + alert.level;
      const cmd = el('td', 'mg-cmd', p.cmd);
      cmd.title = p.args;
      const dir = el('td', null, p.cwdBase || '—');
      dir.title = p.cwd || '읽을 수 없음';
      const act = el('td');
      if (p.killable) {
        const b = el('button', null, '종료');
        b.title = `${p.kind} 작업 프로세스: 확인 뒤 TERM, 5초 뒤에도 남으면 KILL`;
        b.addEventListener('click', () => memGuardKill(p, b));
        act.appendChild(b);
      } else {
        act.appendChild(el('span', 'muted', '—'));
        act.title = 'Claude·Codex, tmux, ssh, btop, 셸처럼 작업 프로세스가 아닌 것은 여기서 끄지 않습니다';
      }
      tr.append(el('td', null, String(p.pid)), el('td', null, `${memGuardGb(p.rssKb)} GB`), el('td', null, memGuardAge(p.elapsedS)), cmd, dir, act);
      t.appendChild(tr);
    }
    const wrap = el('div', 'mg-wrap'); // the table scrolls on its own in a narrow panel, not the page
    wrap.appendChild(t);
    parts.push(v.procs.length ? wrap : el('div', 'muted', '읽은 프로세스가 없습니다.'));
    parts.push(el('p', 'muted mg-note', `기준: 사용 가능 메모리 ${s.memAvailGb} GB 미만, 메모리가 ${s.memAvailGb * 2} GB 미만인데 스왑 ${s.swapPct}% 초과, 작업 프로세스 하나가 ${s.rssKillGb} GB 초과면 위험(바로 종료 대상), `
      + `${s.rssWarnGb}~${s.rssKillGb} GB에서 계속 늘어나면 주의입니다. 메모리가 넉넉하면 스왑이 차 있어도 위험이 아닙니다(오래 안 쓴 내용이 옮겨져 있을 뿐입니다). 기준을 넘을 때 한 번 알림을 띄웁니다. 설정 > 서버 메모리 가드에서 바꿉니다.\n`
      + '자동으로 종료하지 않습니다. 종료는 이 계정의 작업 프로세스(pytest, python, node·vitest, npm run, 개발 서버)에만 있고, Claude·Codex·tmux·sshd·btop과 다른 계정의 프로세스는 목록에 없거나 끌 수 없습니다.'));
  }
  body.replaceChildren(...parts);
}

async function memGuardKill(p, button) {
  const ok = await askYes(`이 프로세스를 종료할까요?\nPID ${p.pid} · ${p.kind}\n명령: ${p.args}\n폴더: ${p.cwd || '알 수 없음'}\n메모리 ${memGuardGb(p.rssKb)} GB · 실행 ${memGuardAge(p.elapsedS)}\n\n`
    + '보내기 직전에 서버에서 같은 프로세스인지(계정, 시작 시각, 명령줄) 다시 확인합니다. TERM을 보내고, 5초 뒤에도 남아 있으면 KILL을 보냅니다.', '종료', '취소', { safe: true });
  if (!ok) return;
  button.disabled = true;
  button.textContent = '종료하는 중…';
  try {
    const r = await wa.memGuardKill(p.pid, p.start, p.sum);
    flash(`PID ${p.pid}: ${r.text}`, r.ok ? 'info' : undefined);
  } catch (err) {
    flash(`PID ${p.pid}을 종료하지 못했습니다: ${errText(err)}`);
    button.disabled = false;
    button.textContent = '종료';
  }
}

// 설정 > 서버 메모리 가드: { el, values() } (values go with the settings save).
function memGuardSettingsCard(cur) {
  const s = { memAvailGb: 6, swapPct: 80, rssKillGb: 16, rssWarnGb: 8, ...(cur || {}) };
  const form = el('form', 'grid');
  form.addEventListener('submit', (e) => e.preventDefault());
  form.append(field('남은 메모리 (GB 미만 위험)', 'memAvailGb', s.memAvailGb, '기본 6', 'number'),
    field('스왑 (% 초과 + 메모리 부족 시 위험)', 'memSwapPct', s.swapPct, '기본 80', 'number'),
    field('내 작업 하나 (GB 초과 위험)', 'memRssKillGb', s.rssKillGb, '기본 16', 'number'),
    field('늘어나는 내 작업 (GB 이상 주의)', 'memRssWarnGb', s.rssWarnGb, '기본 8', 'number'));
  form.classList.add('grid-2');
  const c = card('서버 메모리 가드', el('p', 'muted', '작업 서버의 메모리가 기준을 넘으면 알려 줍니다.\n기본값(팀 규칙)을 권합니다.'), form,
    more('남은 메모리와 스왑, 내 계정의 큰 작업을 20초마다 확인하고, 기준을 넘으면 한 번 알립니다.\n'
      + '작업 서버는 운영 서비스와 메모리를 같이 쓰기 때문입니다. 자동으로 끄지는 않습니다.'));
  // fill(): the saved values back into the fields (main.js normalizes them), the one being typed in left alone.
  const fill = (v) => {
    if (!v) return;
    for (const [name, key] of [['memAvailGb', 'memAvailGb'], ['memSwapPct', 'swapPct'], ['memRssKillGb', 'rssKillGb'], ['memRssWarnGb', 'rssWarnGb']]) {
      const i = form.querySelector(`input[name=${name}]`);
      if (i && document.activeElement !== i && v[key] != null) i.value = String(v[key]);
    }
  };
  return { el: c, values: () => Object.fromEntries(new FormData(form).entries()), fill };
}
