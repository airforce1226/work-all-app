// 운영 호스트 (배포 현황's read-only view; main.js wa:ophosts, lib/ophosts.js): per project, where production really
// deploys: the GitLab project's production CI variables, with the repo's .gitlab-ci.yml value greyed beside them
// when it differs (repo YAML still carries old hosts). 컨테이너 확인 runs docker ps on a registered 모니터링 서버
// whose host is that PROD_HOST.
/* global keepText, wa, el, errText, localTime */
'use strict';

const OPH_KEYS = ['PROD_HOST', 'PROD_DOCKER_NAME', 'PROD_COMPOSE_FILE', 'DEPLOY_DIR'];
const OPH_STATE = { secret: '마스킹된 변수 (값을 보이지 않음)', denied: '권한 없음', none: '변수 없음', empty: '빈 값', error: '조회 실패' };

// One key's cell: the variable (or why there is none) and, greyed, the repo default when it is not the same.
function opHostsCell(k, row) {
  const td = el('td', 'oph-cell');
  if (!k) { td.textContent = '—'; return td; }
  const v = k.variable || {};
  const main = el('div', v.state === 'set' ? 'oph-val' : 'oph-none', v.state === 'set' ? v.value : OPH_STATE[v.state] || v.state);
  td.appendChild(main);
  // Not scoped to this project's production environment: shown on the cell, not only on hover.
  if (v.state === 'set' && (v.scope === '*' || row.scopeDefault)) {
    const badge = el('span', 'oph-badge', v.scope === '*' ? '범위 * — 확인 필요' : `범위 ${row.scope}(기본값) — 확인 필요`);
    badge.title = v.scope === '*' ? `운영 환경(${row.scope}) 전용 변수가 없어 모든 환경(*)에 쓰는 값을 보여 줍니다.`
      : '배포 목록에 운영 환경 이름이 없어 production으로 보고 읽었습니다.';
    td.appendChild(badge);
  }
  if (k.repo && k.compare !== 'same') {
    const d = el('div', 'oph-def', `저장소 기본값: ${k.repo.value}`);
    d.title = `${k.repo.file || '.gitlab-ci.yml'} · ${k.repo.where === 'global' ? '전역 variables' : `${k.repo.where} 작업의 variables`}` +
      (k.compare === 'differs' ? '\n운영 CI 변수와 다릅니다. 실제 배포는 CI 변수 값을 씁니다.' : '\n운영 CI 변수가 없어 이 값이 쓰일 수 있습니다.');
    td.appendChild(d);
  }
  if (k.compare === 'differs') td.classList.add('oph-differs');
  return td;
}

// Fills `body` with the view. ctx: { back(), alive(), notConnected(err) -> bool, reconnect(err) }.
function opHostsView(body, ctx) {
  const box = el('div', 'deploy-sub ophosts');
  const top = el('div', 'sub-head');
  const bBack = el('button', null, '← 프로젝트 목록');
  bBack.addEventListener('click', () => ctx.back());
  top.append(el('h2', null, '운영 호스트 (읽기 전용)'), bBack);
  const summary = el('div', 'sub-summary', '운영 호스트를 읽는 중입니다…');
  const controls = el('div', 'sub-controls buttons');
  const bRefresh = el('button', null, '새로고침');
  bRefresh.title = 'GitLab의 운영 CI 변수와 저장소 기본값을 다시 읽습니다';
  controls.appendChild(bRefresh);
  const note = el('div', 'muted sub-note', '실제 운영 배포 대상은 GitLab 프로젝트의 운영(production) CI 변수입니다. 저장소 .gitlab-ci.yml의 값은 예전 호스트일 수 있어 다를 때만 회색 "저장소 기본값"으로 함께 보여 줍니다.\n'
    + 'PROD_HOST, PROD_DOCKER_NAME, PROD_COMPOSE_FILE, DEPLOY_DIR 네 변수만 하나씩 읽고, 마스킹된 변수는 값을 보이지 않습니다. 이 화면은 조회만 하며 아무것도 바꾸지 않습니다.\n'
    + '컨테이너 확인은 PROD_HOST가 설정 > 모니터링 서버에 등록된 서버일 때만 나오고, 그 서버에서 docker ps(읽기)만 실행합니다.');
  const wrap = el('div', 'sub-table');
  box.append(top, summary, controls, wrap, note);
  body.replaceChildren(box);

  let data = null;
  const render = () => {
    const rows = data.rows;
    const targets = rows.filter((r) => r.target);
    const differs = targets.filter((r) => OPH_KEYS.some((k) => r.keys[k] && r.keys[k].compare === 'differs')).length;
    summary.textContent = `운영 배포 대상 ${targets.length}개 / 전체 ${rows.length}개 · 저장소 기본값과 다른 프로젝트 ${differs}개 · ${new Date(data.at).toTimeString().slice(0, 8)} 확인`;
    const t = el('table');
    const hr = el('tr');
    for (const x of ['프로젝트', ...OPH_KEYS, '마지막 운영 배포', '컨테이너']) hr.appendChild(el('th', null, x));
    t.appendChild(hr);
    for (const r of rows) {
      const tr = el('tr');
      tr.appendChild(keepText(el('td', 'oph-name', r.name)));
      if (!r.target || r.error) {
        const td = el('td', 'muted', r.error || '운영 배포 대상이 아닙니다');
        td.colSpan = OPH_KEYS.length + 2;
        tr.appendChild(td);
        t.appendChild(tr);
        continue;
      }
      if (r.repoError) tr.firstChild.title = `저장소 기본값: ${r.repoError}`;
      for (const k of OPH_KEYS) tr.appendChild(opHostsCell(r.keys[k], r));
      const d = r.lastDeploy;
      const dep = el('td', 'oph-deploy');
      if (d) {
        dep.append(el('div', null, localTime(d.at)), el('div', 'oph-def', [d.sha ? d.sha.slice(0, 12) : '', d.job || ''].filter(Boolean).join(' · ')));
        if (d.web_url) { dep.title = '두 번 클릭하면 배포 작업을 GitLab에서 엽니다'; dep.addEventListener('dblclick', () => wa.openUrl(d.web_url)); }
      } else dep.textContent = '이력 없음';
      tr.appendChild(dep);
      const ct = el('td', 'oph-ct');
      if (r.servers.length) {
        for (const s of r.servers) {
          const b = el('button', null, r.servers.length > 1 ? `컨테이너 확인 · ${s.name}` : '컨테이너 확인');
          b.title = `${s.name}에서 docker ps로 ${r.path.split('/').pop()} 컨테이너를 봅니다 (읽기 전용)`;
          b.addEventListener('click', async () => {
            b.disabled = true;
            b.textContent = '확인하는 중…';
            try { r.containers = await wa.opHostsContainers(r.name, s.id); } catch (err) { r.containers = { error: errText(err), server: s.name }; }
            if (ctx.alive()) render();
          });
          ct.appendChild(b);
        }
      } else {
        ct.appendChild(el('span', 'muted', '모니터링 서버에 없음'));
        ct.title = '설정 > 모니터링 서버에 이 호스트를 추가하면 여기서 컨테이너를 확인할 수 있습니다';
      }
      tr.appendChild(ct);
      t.appendChild(tr);
      if (r.containers) t.appendChild(opHostsContainerRow(r.containers));
    }
    wrap.replaceChildren(t);
  };
  const read = async (fresh) => {
    bRefresh.disabled = true;
    if (fresh) summary.textContent = '운영 호스트를 다시 읽는 중입니다…';
    try {
      const r = await wa.opHosts(fresh);
      if (!ctx.alive()) return;
      data = r;
      render();
    } catch (err) {
      if (!ctx.alive()) return;
      if (ctx.notConnected(err)) { ctx.reconnect(err); return; }
      summary.textContent = '운영 호스트를 읽지 못했습니다: ' + errText(err);
    } finally { bRefresh.disabled = false; }
  };
  bRefresh.addEventListener('click', () => read(true));
  read(false);
}

function opHostsContainerRow(c) {
  const tr = el('tr', 'oph-containers');
  const td = el('td');
  td.colSpan = OPH_KEYS.length + 3;
  if (c.error) td.appendChild(el('div', 'oph-err', `${c.server}: ${c.error}`));
  else {
    td.appendChild(el('div', 'oph-def', `${c.server} · ${new Date(c.at).toTimeString().slice(0, 8)} 확인 · 이름이 ${c.prefix}로 시작하는 컨테이너 ${c.list.length}개`));
    if (c.list.length) {
      const t = el('table', 'oph-ctable');
      const hr = el('tr');
      for (const x of ['이름', '상태', '이미지', '생성']) hr.appendChild(el('th', null, x));
      t.appendChild(hr);
      for (const x of c.list) {
        const r = el('tr', /^Up\b/.test(x.status) ? 'up' : 'down');
        for (const v of [x.name, x.status, x.image, x.created]) r.appendChild(el('td', null, v));
        t.appendChild(r);
      }
      td.appendChild(t);
    }
  }
  tr.appendChild(td);
  return tr;
}
