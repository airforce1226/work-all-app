'use strict';
/* global card, el, errText, keepText, wa */

function skillMarketplaceCard() {
  const list = el('ul', 'skill-market-list');
  const status = el('p', 'result');
  status.setAttribute('role', 'status');
  const refresh = el('button', 'mini', '새로고침');
  const heading = el('div', 'skill-market-heading');
  const panel = card('스킬 마켓', el('p', 'muted', '작업 서버에서 Claude Code와 Codex의 스킬을 설치하고 업데이트합니다.'), list, status);
  heading.append(panel.firstElementChild, refresh);
  panel.prepend(heading);
  let busy = false;

  function versionLabel(version, label) {
    const span = el('span', 'skill-market-version');
    span.title = label;
    span.appendChild(keepText(el('span', null, version)));
    return span;
  }

  function show(skills) {
    list.replaceChildren();
    for (const skill of skills) {
      const item = el('li', 'skill-market-item');
      const name = keepText(el('strong', 'skill-market-name', skill.name));
      name.title = skill.name;
      const title = el('div', 'skill-market-title');
      title.append(name, versionLabel(skill.version, '최신 버전'));
      const description = keepText(el('div', 'skill-market-description', skill.description));
      description.title = skill.description;
      item.append(title, description);

      for (const [agent, label] of [['claude', 'Claude Code'], ['codex', 'Codex']]) {
        const installed = skill.agents[agent];
        if (!installed) continue;
        const row = el('div', 'skill-market-agent');
        const command = keepText(el('code', null, (agent === 'claude' ? '/' : '$') + skill.id));
        row.append(el('span', null, label), command);
        if (installed.version) row.appendChild(versionLabel(installed.version, '설치된 버전'));
        if (installed.status === 'custom') {
          row.appendChild(el('span', 'skill-market-state', '직접 설치됨'));
        } else if (installed.status === 'unavailable') {
          row.appendChild(el('span', 'skill-market-state', '스킬 폴더를 사용할 수 없음'));
        } else if (installed.status === 'installed') {
          row.appendChild(el('span', 'skill-market-state', '설치됨'));
        } else {
          const updating = installed.status === 'update';
          const action = el('button', 'mini', updating ? '업데이트' : '설치');
          action.addEventListener('click', () => request(
            () => wa.skillMarketplaceInstall(skill.id, agent, skill.version),
            updating ? '스킬을 업데이트하는 중입니다…' : '스킬을 설치하는 중입니다…',
            updating ? '스킬을 업데이트했습니다.' : '스킬을 설치했습니다.',
          ));
          row.appendChild(action);
        }
        item.appendChild(row);
      }
      list.appendChild(item);
    }
  }

  async function request(run, pending, done = '') {
    if (busy) return;
    busy = true;
    refresh.disabled = true;
    for (const button of list.querySelectorAll('button')) button.disabled = true;
    list.setAttribute('aria-busy', 'true');
    status.className = 'result';
    status.textContent = pending;
    try {
      const { skills } = await run();
      show(skills);
      status.textContent = skills.length ? done : '마켓에 등록된 스킬이 없습니다.';
    } catch (err) {
      status.className = 'result error';
      status.textContent = errText(err);
    } finally {
      busy = false;
      refresh.disabled = false;
      for (const button of list.querySelectorAll('button')) button.disabled = false;
      list.removeAttribute('aria-busy');
    }
  }

  const load = () => request(() => wa.skillMarketplaceList(), '스킬 목록을 불러오는 중입니다…');
  refresh.addEventListener('click', load);
  return { el: panel, load };
}
