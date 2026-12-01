// 비서, step 1 (main.js assist, lib/assistant.js): the side-panel tab listing what the user's projects leave undone,
// read only. The server's read (every 5 minutes) gives the git items; agents waiting long for an answer come from the
// sidebar tree, so they follow it at once. The 도구 row counts the warnings. Nothing is done from here but going to
// the folder or window.
/* global wa, el, errText, flash, showPage, pageCloser, sub, activateSub, render, more, tree, projLabel, selectWindow, openWorktree */
'use strict';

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

  return { WAIT_AFTER_MS, age, waiting, placeOf, groups };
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
  if (!v || (!v.at && !v.error)) parts.push(el('div', 'muted as-status', v && v.connected === false ? '작업 서버에 연결되면 읽습니다.' : '작업 폴더를 읽는 중입니다…'));
  else {
    parts.push(el('div', 'muted as-status', v.at ? `${assistantClock(v.at)} 확인 · 작업 폴더 ${v.checkouts}개 · 5분마다 다시 읽습니다`
      + (v.partial ? ' · 시간이 걸려 일부만 읽음' : '') + (v.error ? `\n마지막 읽기 실패: ${v.error}` : '') : `읽지 못했습니다: ${v.error}`));
  }
  const items = assistantItems();
  if (v && v.at && !items.length) parts.push(el('div', 'muted as-empty', '지금 확인할 작업이 없습니다.'));
  for (const g of WaAssistant.groups(tree, items, projLabel)) {
    parts.push(el('h2', 'as-h', g.name));
    for (const it of g.items) {
      const r = el('div', 'as-row as-' + it.level);
      r.title = it.more || '';
      const go = el('button', 'mini', '열기');
      go.addEventListener('click', () => assistantGo(it));
      r.append(el('span', 'as-dot'), el('span', 'as-title', it.title), el('span', 'as-where muted', it.where), go);
      parts.push(r);
    }
  }
  parts.push(more('5분마다 작업 서버의 내 프로젝트 폴더를 읽고, 하다 만 것으로 보이는 일을 모읍니다.\n'
    + 'push하지 않은 커밋(12시간 넘게), 하루 넘게 그대로인 커밋 안 한 변경(새 파일은 빼고), 머지된 브랜치의 작업 폴더, 30분 넘게 답을 기다리는 AI를 봅니다.\n'
    + '읽기만 하고 아무것도 바꾸지 않습니다. 새 항목이 생기면 한 번 알림을 띄웁니다. 항목에 마우스를 올리면 자세한 설명이 나옵니다.'));
  body.replaceChildren(...parts);
}

if (typeof module !== 'undefined') module.exports = WaAssistant;
