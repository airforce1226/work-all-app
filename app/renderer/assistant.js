// 비서, step 1 (main.js assist, lib/assistant.js): the side-panel tab listing what the user's projects leave undone,
// read only. The server's read (every 5 minutes) gives the git items; agents waiting long for an answer come from the
// sidebar tree, so they follow it at once. The 도구 row counts the warnings. Nothing is done from here but going to
// the folder or window.
/* global isLocalMode, keepText, wa, el, errText, flash, askYes, showPage, pageCloser, sub, activateSub, render, more, tree, projLabel, selectWindow, openWorktree */
'use strict';

// A prompt for an agent in the screen language (renderer/i18n.js waTr; as is in tests).
const promptText = (text) => (typeof waTr === 'function' ? waTr(text) : text);

// The pure part (test/assistant.test.js).
const WaAssistant = (() => {
  const WAIT_AFTER_MS = 30 * 60 * 1000;

  function age(ms) {
    const m = Math.max(1, Math.floor(ms / 60000));
    if (m >= 1440) return `${Math.floor(m / 1440)}일`;
    if (m >= 60) return `${Math.floor(m / 60)}시간`;
    return `${m}분`;
  }

  // Agents waiting for an answer WAIT_AFTER_MS or longer (lib/hub.js `awaiting`, at in ms on this PC):
  // [{ key, kind: 'waiting', level: 'warn', session, window, title, more }], the longest waiting first.
  function waiting(projects, now) {
    const out = [];
    for (const p of projects || []) {
      for (const w of p.windows || []) {
        const a = w.awaiting;
        if (!a || !a.at || now - a.at < WAIT_AFTER_MS) continue;
        out.push({ key: `waiting:${p.session}:${w.index}`, kind: 'waiting', level: 'warn', session: p.session, window: w.index, at: a.at,
          title: `${a.app || 'AI'}가 ${age(now - a.at)}째 답을 기다립니다`,
          more: a.event === 'prompt' ? '확인을 묻고 멈춰 있습니다.' : '할 일을 마치고 다음 지시를 기다립니다.' });
      }
    }
    return out.sort((x, y) => x.at - y.at);
  }

  // The project (sidebar tree) a server item belongs to: the one whose main folder or worktree is the item's folder,
  // else the one of its repo. -> { project, label } (label: the worktree's, '기본 폴더' for the main one) or null.
  function placeOf(projects, item) {
    for (const p of projects || []) {
      if (p.main && p.main === item.dir) return { project: p, label: '기본 폴더' };
      const wt = (p.worktrees || []).find((w) => w.dir === item.dir);
      if (wt) return { project: p, label: wt.label };
    }
    const p = item.repo && (projects || []).find((x) => x.main === item.repo);
    return p ? { project: p, label: null } : null;
  }

  // Items grouped by project for the page: [{ name, items: [{ ...item, where }] }], the groups with warnings first.
  // name(project) gives a group's title; an item outside every project is grouped by its folder's parent name.
  function groups(projects, items, name) {
    const by = new Map();
    for (const it of items) {
      let title, where;
      if (it.kind === 'waiting') {
        const p = (projects || []).find((x) => x.session === it.session);
        const w = p && p.windows.find((x) => x.index === it.window);
        title = p ? name(p) : it.session;
        where = w ? `창 ${w.name || '#' + w.index}` : `창 #${it.window}`;
      } else {
        const pl = placeOf(projects, it);
        const folder = String(it.dir || '').replace(/\/+$/, '').split('/').pop();
        title = pl ? name(pl.project) : folder;
        where = pl && pl.label ? pl.label : folder;
        if (it.branch && where !== it.branch) where += ` · ${it.branch}`;
      }
      if (!by.has(title)) by.set(title, []);
      by.get(title).push({ ...it, where });
    }
    const warn = (g) => g.items.some((i) => i.level === 'warn');
    return [...by].map(([title, list]) => ({ name: title, items: list }))
      .sort((a, b) => (warn(a) === warn(b) ? a.name.localeCompare(b.name) : warn(a) ? -1 : 1));
  }

  // What the assistant can hand to an agent for an item (step 2: only on the user's click):
  // [{ label, verb, tier, text, pane } | { label, verb, tier, text, session, dir, kind }]. tier is for step 3: 'auto'
  // asks only for a look or a nudge, 'approve' changes something. The texts avoid the words lib/assistact.js refuses.
  function suggestions(projects, item) {
    if (item.kind === 'waiting') {
      const p = (projects || []).find((x) => x.session === item.session);
      const w = p && p.windows.find((x) => x.index === item.window);
      const a = w && w.awaiting;
      if (!a || a.event === 'prompt' || a.app !== 'Claude') return []; // a question on screen: the user answers it
      const agents = (w.agents || []).filter((x) => x.pane);
      const pane = a.pane || (agents.length === 1 ? agents[0].pane : null);
      if (!pane) return [];
      return [
        { label: '이어서 진행', verb: 'send', tier: 'auto', pane, text: promptText('이어서 진행해 주세요.') },
        { label: '한 일 정리', verb: 'send', tier: 'auto', pane, text: promptText('지금까지 한 일과 남은 일을 짧게 정리해 주세요.') },
      ];
    }
    const pl = placeOf(projects, item);
    if (!pl) return [];
    const p = pl.project;
    const repo = item.repo || p.main;
    const branch = item.branch ? ` (${item.branch})` : '';
    const at = (dir, label, tier, text) => (dir ? [{ label, verb: 'dispatch', tier, session: p.session, dir, kind: 'claude', text: promptText(text) }] : []);
    switch (item.kind) {
      case 'unpushed': return at(item.dir, '남은 작업 확인', 'auto', `이 작업 폴더${branch}에 원격 어느 브랜치에도 없는 커밋이 있습니다. `
        + 'git log로 그 커밋들을 보고, 같은 내용이 원격 기본 브랜치에 이미 들어갔는지(다른 이름의 브랜치로 squash 머지된 경우 포함) 비교해 주세요. '
        + '남은 작업이면 무엇이 남았는지, 정리해도 되면 그 근거를 짧게 보고해 주세요. push, 삭제, 리셋은 하지 마세요.');
      case 'dirty': return at(item.dir, '변경 내용 확인', 'auto', '이 폴더에 커밋하지 않은 변경이 오래 남아 있습니다. '
        + 'git status와 git diff로 무슨 변경인지 보고, 이어서 할 작업인지 버려도 되는지 근거와 함께 짧게 보고해 주세요. 파일을 바꾸거나 커밋하지 마세요.');
      case 'merged': return at(repo, '작업 폴더 정리', 'approve', `작업 폴더 ${item.dir}의 브랜치${branch}는 원격 브랜치가 지워졌습니다. `
        + '정말 머지됐는지 확인하고, 그 폴더에 커밋하지 않은 변경이나 원격에 없는 커밋이 없으면 git worktree remove로 폴더를 지우고 로컬 브랜치도 지워 주세요. '
        + '남은 것이 있으면 지우지 말고 보고만 해 주세요.');
      case 'merged-main': return at(item.dir, '기본 브랜치로 돌리기', 'approve', `이 폴더가 원격에서 지워진 브랜치${branch}에 머물러 있습니다. `
        + '커밋하지 않은 변경이 없으면 기본 브랜치로 돌아가 git pull --ff-only로 최신을 받아 주세요. 변경이 있으면 바꾸지 말고 보고만 해 주세요.');
      case 'behind': return at(item.dir, '최신으로 받기', 'approve',
        '커밋하지 않은 변경이 없으면 git pull --ff-only로 최신을 받아 주세요. 변경이 있거나 그대로 받을 수 없으면 보고만 해 주세요.');
      case 'missing': return at(repo, '기록 정리', 'approve', 'git worktree prune을 실행하고, 정리된 항목을 보고해 주세요.');
      default: return [];
    }
  }

  return { WAIT_AFTER_MS, age, waiting, placeOf, groups, suggestions };
})();

let assistantLast = null; // the last state from main.js (wa:assistant)
let assistantSig = ''; // what the page and the 도구 row last showed

const assistantClock = (ms) => new Date(ms).toTimeString().slice(0, 5);
const assistantItems = () => [...WaAssistant.waiting(tree, Date.now()), ...((assistantLast && assistantLast.findings) || [])];

// The 도구 row's count of warnings (null when there are none).
function assistantBadge() {
  const n = assistantItems().filter((f) => f.level === 'warn').length;
  return n ? el('span', 'count', String(n)) : null;
}

let assistantCount = 0; // the warnings the 도구 row counted

// Called with every tree and every read: redraws the page only when what it shows changed (names from the tree
// included), the 도구 row when its count did.
function assistantChanged() {
  const items = assistantItems();
  const v = assistantLast || {};
  const sig = WaAssistant.groups(tree, items, projLabel).map((g) => g.name + '\n' + g.items.map((f) => `${f.key}|${f.title}|${f.where}`).join('\n')).join('\n')
    + `\n${v.at || 0}|${v.error}|${v.connected}`;
  if (sig === assistantSig) return;
  assistantSig = sig;
  assistantRenderPage();
  const n = items.filter((f) => f.level === 'warn').length;
  if (n !== assistantCount) { assistantCount = n; render(); }
}

function assistantSetup() {
  wa.onAssistant((v) => { assistantLast = v; assistantChanged(); });
  wa.onAssistantOpen(() => openAssistant());
  wa.assistantGet(false).then((v) => { if (!assistantLast) { assistantLast = v; assistantChanged(); } }).catch(() => {});
  setInterval(assistantChanged, 60000); // a wait crosses 30 minutes without a new tree
}

function openAssistant() {
  if (sub.open.has('assistant')) { activateSub('assistant'); return; }
  const page = el('div', 'page assistant');
  const head = el('div', 'page-head');
  const bRefresh = el('button', null, '새로 읽기');
  const bClose = el('button', null, '닫기');
  const right = el('div', 'head-right');
  right.append(bRefresh, bClose);
  head.append(el('h1', null, '비서'), right);
  page.append(head, el('div', 'as-body'));
  showPage(page, 'assistant');
  const close = pageCloser(page);
  bClose.addEventListener('click', close);
  page.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  const refresh = async () => {
    bRefresh.disabled = true;
    try { assistantLast = await wa.assistantGet(true); assistantSig = ''; assistantChanged(); } catch (err) { flash('읽지 못했습니다: ' + errText(err)); } finally { bRefresh.disabled = false; }
  };
  bRefresh.addEventListener('click', refresh);
  assistantRenderPage();
  if (!assistantLast || !assistantLast.at) refresh();
}

function assistantGo(it) {
  if (it.kind === 'waiting') { selectWindow(it.session, it.window); return; }
  const pl = WaAssistant.placeOf(tree, it);
  if (pl && pl.label !== '기본 폴더' && pl.label != null) { openWorktree(it.dir); return; }
  const p = pl && pl.project;
  if (p && p.windows.length) { selectWindow(p.session, p.windows[0].index); return; }
  flash('열 수 있는 창이 없습니다. 사이드바에서 그 프로젝트를 열어 주세요.');
}

function assistantRenderPage() {
  const body = document.querySelector('.page.assistant .as-body');
  if (!body) return;
  const v = assistantLast;
  const parts = [];
  if (!v || (!v.at && !v.error)) parts.push(el('div', 'muted as-status', v && v.connected === false ? (isLocalMode() ? 'work-all Linux가 켜지면 읽습니다.' : '작업 서버에 연결되면 읽습니다.') : '작업 폴더를 읽는 중입니다…'));
  else {
    parts.push(el('div', 'muted as-status', v.at ? `${assistantClock(v.at)} 확인 · 작업 폴더 ${v.checkouts}개 · 5분마다 다시 읽습니다`
      + (v.partial ? ' · 시간이 걸려 일부만 읽음' : '') + (v.error ? `\n마지막 읽기 실패: ${v.error}` : '') : `읽지 못했습니다: ${v.error}`));
  }
  const items = assistantItems();
  if (v && v.at && !items.length) parts.push(el('div', 'muted as-empty', '지금 확인할 작업이 없습니다.'));
  for (const g of WaAssistant.groups(tree, items, projLabel)) {
    parts.push(keepText(el('h2', 'as-h', g.name)));
    for (const it of g.items) {
      const r = el('div', 'as-row as-' + it.level);
      r.title = it.more || '';
      const go = el('button', 'mini', '열기');
      go.addEventListener('click', () => assistantGo(it));
      r.append(el('span', 'as-dot'), el('span', 'as-title', it.title), keepText(el('span', 'as-where muted', it.where)), go);
      const ideas = WaAssistant.suggestions(tree, it);
      if (ideas.length) {
        const give = el('button', 'mini', '맡기기');
        give.title = 'AI에게 이 일을 맡깁니다: ' + ideas.map((x) => x.label).join(', ');
        give.addEventListener('click', () => assistantGive(it, ideas));
        r.append(give);
      }
      parts.push(r);
    }
  }
  const acts = (v && v.actions) || [];
  if (acts.length) {
    parts.push(el('h2', 'as-h', '최근 맡긴 일'));
    for (const a of acts) {
      const r = el('div', 'as-row as-act' + (a.ok ? '' : ' as-refused'));
      r.title = a.text;
      r.append(el('span', 'as-when muted', assistantClock(a.at)), el('span', 'as-title', a.label || (a.verb === 'send' ? '창에 입력' : '새 창에 맡김')),
        keepText(el('span', 'as-where muted', a.message)));
      parts.push(r);
    }
  }
  parts.push(more((isLocalMode() ? '5분마다 이 PC의 work-all Linux에 있는 내 프로젝트 폴더를 읽고, 하다 만 것으로 보이는 일을 모읍니다.\n'
    : '5분마다 작업 서버의 내 프로젝트 폴더를 읽고, 하다 만 것으로 보이는 일을 모읍니다.\n')
    + 'push하지 않은 커밋(12시간 넘게), 하루 넘게 그대로인 커밋 안 한 변경(새 파일은 빼고), 머지된 브랜치의 작업 폴더, 30분 넘게 답을 기다리는 AI를 봅니다.\n'
    + '새 항목이 생기면 한 번 알림을 띄웁니다. 항목에 마우스를 올리면 자세한 설명이 나옵니다.\n'
    + '맡기기를 누르면 지시를 확인한 뒤 AI에게 넘깁니다. 비서가 직접 고치지는 않습니다.\n'
    + '내가 확인하고 넘긴 지시는 그대로 갑니다. 비서가 혼자 판단할 때만 배포, main 머지, sudo, docker 같은 일을 빼 둡니다.'));
  body.replaceChildren(...parts);
}


// 맡기기: the request shown in full and editable, sent only on the button. The server's guards decide; a refusal keeps
// the dialog open with the reason.
function assistantGive(item, ideas) {
  const back = el('div', 'modal-back');
  const box = el('div', 'modal as-give');
  const target = el('p', 'muted');
  const pick = el('select');
  for (const [i, x] of ideas.entries()) { const o = el('option', null, x.label); o.value = String(i); pick.appendChild(o); }
  const text = el('textarea');
  text.rows = 6;
  text.spellcheck = false;
  const error = el('p', 'ses-error');
  const bOk = el('button', 'primary', '맡기기');
  const bCancel = el('button', null, '취소');
  for (const b of [bOk, bCancel]) b.type = 'button';
  const buttons = el('div', 'buttons');
  buttons.append(bOk, bCancel);
  let shownText = '';
  const show = () => {
    const x = ideas[Number(pick.value)];
    text.value = shownText = x.text;
    target.textContent = x.verb === 'send' ? `${item.where}: 지금 열린 Claude의 입력창에 넣고 보냅니다.`
      : `${item.where}: 이 폴더에 새 창을 열고 Claude에게 맡깁니다.`;
  };
  let last = '0';
  pick.addEventListener('change', async () => {
    // Another suggestion replaces the text: an edit is not dropped without asking.
    if (text.value !== shownText && !(await askYes('고친 지시를 버리고 다른 제안으로 바꿀까요?', '바꾸기', '취소', { safe: true }))) { pick.value = last; return; }
    last = pick.value;
    show();
  });
  box.append(el('h2', null, `비서: ${item.title}`), target, ...(ideas.length > 1 ? [pick] : []), text, error, buttons);
  back.appendChild(box);
  document.body.appendChild(back);
  show();
  let busy = false;
  const done = () => back.remove();
  bCancel.addEventListener('click', () => { if (!busy) done(); });
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.isComposing && !busy) done(); });
  bOk.addEventListener('click', async () => {
    if (busy) return;
    if (!text.value.trim()) { error.textContent = '지시가 비었습니다'; return; }
    busy = true;
    bOk.disabled = bCancel.disabled = pick.disabled = true;
    error.textContent = '';
    const x = ideas[Number(pick.value)];
    try {
      const r = await wa.assistantAct({ ...x, text: text.value });
      if (r.ok) { done(); flash(`비서: ${r.message}`, 'info'); return; }
      error.textContent = r.message;
    } catch (err) {
      error.textContent = errText(err);
    } finally {
      busy = false;
      bOk.disabled = bCancel.disabled = pick.disabled = false;
    }
  });
  text.focus();
}

if (typeof module !== 'undefined') module.exports = WaAssistant;
