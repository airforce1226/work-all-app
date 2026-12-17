// 대화형: a project's Claude or Codex as a chat in a main-area tab ({ kind: 'agentchat', id: <project key> }),
// for users who would rather not work in a terminal. Each message runs the agent once on the server in the
// project folder (lib/agentchat.js); the next one continues the conversation by its session id. The
// conversation (session id and what the page showed) is kept on this PC per project and agent.
// The pure part (WaAgentChat) is tested in test/agentchat-view.test.js; the rest uses renderer.js's
// cells and tabs (loaded after this file, called only at run time).
'use strict';
/* global keepText, el, errText, wa, markdown, DOMPurify, $, tree, current, activeCell, same, cellOf, allCells, pinTabs, stripOf,
   tabHome, WaCellTabs, showNextInCell, render, syncCells, placeholder, mainTabs, tabWin, windowBeforeSsh, selectWindow, selectSesTab,
   askYes, icon, showMenu, splitDragButton, clickTab, dot, row, expanded, toggle, flash, card, mode, questionRefineAvailable, REFINE_MAX_CHARS */

const WaAgentChat = (() => {
  const AGENTS = ['claude', 'codex'];
  const LABEL = { claude: 'Claude', codex: 'Codex' };
  const MAX_ITEMS = 300;
  const MAX_BYTES = 400 * 1024; // one conversation in localStorage

  const emptyLog = () => ({ session: null, items: [] });
  const empty = () => ({ agent: 'claude', claude: emptyLog(), codex: emptyLog() });

  // A stored conversation as it was saved, or a fresh one (an older or broken value is not trusted).
  function normalize(v) {
    const c = empty();
    if (!v || typeof v !== 'object') return c;
    if (AGENTS.includes(v.agent)) c.agent = v.agent;
    for (const a of AGENTS) {
      const x = v[a];
      if (!x || typeof x !== 'object') continue;
      if (typeof x.session === 'string' && /^[0-9A-Za-z][0-9A-Za-z-]{7,63}$/.test(x.session)) c[a].session = x.session;
      if (Array.isArray(x.items)) c[a].items = x.items.filter((it) => it && typeof it.k === 'string');
    }
    return c;
  }

  const secs = (ms) => (ms >= 60000 ? `${Math.floor(ms / 60000)}분 ${Math.round((ms % 60000) / 1000)}초` : `${(ms / 1000).toFixed(1)}초`);
  // The line under a finished turn: 완료 · 5.1초 · $0.29 · 2턴 (what the agent reported).
  function doneText(ev) {
    const parts = [ev.ok ? '완료' : '실패'];
    if (ev.ms) parts.push(secs(ev.ms));
    if (ev.cost != null) parts.push('$' + ev.cost.toFixed(ev.cost < 1 ? 3 : 2));
    if (ev.turns) parts.push(`${ev.turns}턴`);
    return parts.join(' · ');
  }

  // Adds a display event (lib/agentchat.js) to the agent's log. Returns { added } or { changed } (the item
  // the page must draw), or null when nothing shows (the session id).
  function apply(conv, agent, ev) {
    const log = conv[agent];
    if (!log || !ev) return null;
    const push = (it) => { log.items.push(it); return { added: it }; };
    switch (ev.type) {
      case 'session': log.session = ev.id; return null;
      case 'user': return push({ k: 'user', text: String(ev.text), at: ev.at || Date.now() });
      case 'text': return push({ k: 'text', text: String(ev.text) });
      case 'tool': return push({ k: 'tool', id: ev.id, name: ev.name, summary: ev.summary || '', detail: ev.detail || '', result: null, error: false });
      case 'tool-result': {
        for (let i = log.items.length - 1; i >= 0; i--) {
          const it = log.items[i];
          if (it.k === 'tool' && it.id === ev.id && it.result == null) { it.result = ev.text || ''; it.error = !!ev.error; return { changed: it }; }
        }
        return push({ k: 'tool', id: ev.id, name: '결과', summary: '', detail: '', result: ev.text || '', error: !!ev.error });
      }
      case 'error': return push({ k: 'error', text: String(ev.text) });
      case 'done': return push({ k: 'done', ok: !!ev.ok, text: doneText(ev) });
      default: return null;
    }
  }

  // Keeps a log within MAX_ITEMS and MAX_BYTES, dropping the oldest items (the session id stays).
  function trim(log) {
    if (log.items.length > MAX_ITEMS) log.items.splice(0, log.items.length - MAX_ITEMS);
    while (log.items.length > 1 && JSON.stringify(log.items).length > MAX_BYTES) log.items.splice(0, Math.ceil(log.items.length / 10));
    return log;
  }

  // Tool calls still waiting for their output when a run ended (stopped, cut off) are marked so.
  function settle(conv, agent) {
    for (const it of conv[agent].items) if (it.k === 'tool' && it.result == null) { it.result = ''; it.error = true; }
  }

  // A run ended. run: { resumed } as sent; info: { stopped, gone } from lib/agentchat.js. Only when the agent
  // itself said the conversation to resume is not there (deleted on the server, another account's) does the
  // id go, so the next message starts a new one; an ssh failure, a missing folder or a reboot keep it.
  // Returns the notice item to draw, or null.
  function finish(conv, agent, run, info) {
    settle(conv, agent);
    if (!run || !run.resumed || !info || info.stopped || !info.gone || !conv[agent].session) return null;
    conv[agent].session = null;
    const it = { k: 'note', text: '이전 대화를 이어 가지 못했습니다. 다음 메시지는 새 대화로 시작합니다.' };
    conv[agent].items.push(it);
    return it;
  }

  function commandQuery(draft, agent) {
    const match = /^[ \t]*([/$])([^\s/$]*)$/.exec(draft);
    return match && (match[1] === '/' || agent === 'codex') ? match[2] : null;
  }

  function commandDraft(name, draft, agent) {
    if (commandQuery(draft, agent) !== null) return name + ' ';
    if (draft === name || draft.startsWith(name + ' ')) return draft;
    return name + ' ' + draft.trimStart();
  }

  return { AGENTS, LABEL, MAX_ITEMS, MAX_BYTES, empty, normalize, doneText, apply, trim, settle, finish, commandQuery, commandDraft };
})();
if (typeof module !== 'undefined') module.exports = WaAgentChat;

// --- the page side ------------------------------------------------------------------------------------------

let agentChatView = 'terminal';      // 설정 > 화면 방식 (config ui.agentView)
const agentChatTabs = [];            // [{ tid: project key, name }] in the order opened; not kept across starts
const agentChatConvs = new Map();    // project key -> conversation (WaAgentChat.normalize), once read from main
const agentChatLoads = new Map();    // project key -> the promise of that read
const agentChatPanes = new Map();    // project key -> { pane, log, input, send, stop, fresh, agentSel, status }
const agentChatBusy = new Map();     // project key -> { agent, since, resumed } while its run is on
const agentChatSaveTimers = new Map();
const agentChatUnread = new Set();   // project keys whose saved conversation could not be read: never saved over
let agentChatSaveWarned = false;

// The conversation as far as it is read: an empty one until main's file (per account and project, in
// userData, not localStorage, whose quota the other settings share) has been read.
const agentChatConv = (key) => agentChatConvs.get(key) || WaAgentChat.empty();
// Resolves once the conversation is read; everything that changes it waits for this, in order.
function agentChatReady(key) {
  if (!agentChatLoads.has(key)) {
    agentChatLoads.set(key, wa.agentChatLoad(key).then((v) => { agentChatConvs.set(key, WaAgentChat.normalize(v)); }, (err) => {
      // The file is there but unreadable: work on in an empty one, and leave the file as it is.
      agentChatUnread.add(key);
      agentChatConvs.set(key, WaAgentChat.empty());
      flash('저장된 대화 기록을 읽지 못해 이번에는 기록을 저장하지 않습니다: ' + errText(err));
    }).then(() => agentChatRedraw(key)));
  }
  return agentChatLoads.get(key);
}
// Saved at most every 2 s while a run streams, at once when asked (a run's end, 새 대화).
function agentChatSave(key, now) {
  clearTimeout(agentChatSaveTimers.get(key));
  const write = () => {
    agentChatSaveTimers.delete(key);
    const c = agentChatConvs.get(key);
    if (!c || agentChatUnread.has(key)) return; // never an unread one over the file
    for (const a of WaAgentChat.AGENTS) WaAgentChat.trim(c[a]);
    wa.agentChatSave(key, c).catch((err) => {
      if (!agentChatSaveWarned) flash('대화 기록을 저장하지 못했습니다: ' + errText(err));
      agentChatSaveWarned = true;
    });
  };
  if (now) write(); else agentChatSaveTimers.set(key, setTimeout(write, 2000));
}

const agentChatTab = (key) => ({ kind: 'agentchat', id: key });
const agentChatProject = (key) => tree.find((p) => p.key === key) || null;

// At start: the saved 화면 방식, the events of the runs, and runs still on from before a page reload.
function agentChatSetup(info) {
  agentChatView = info.ui && info.ui.agentView === 'chat' ? 'chat' : 'terminal';
  wa.onAgentChat((key, events) => agentChatReady(key).then(() => {
    const b = agentChatBusy.get(key);
    const conv = agentChatConv(key);
    const agent = b ? b.agent : conv.agent;
    for (const ev of events) {
      // Codex reports no duration: the page's own count since the send.
      const r = WaAgentChat.apply(conv, agent, ev.type === 'done' && !ev.ms && b ? { ...ev, ms: Date.now() - b.since } : ev);
      if (r) agentChatDraw(key, agent, r);
    }
    agentChatSave(key, false);
  }));
  wa.onAgentChatEnd((key, info) => agentChatReady(key).then(() => {
    const b = agentChatBusy.get(key);
    const conv = agentChatConv(key);
    WaAgentChat.finish(conv, b ? b.agent : conv.agent, b, info);
    agentChatBusy.delete(key);
    agentChatSave(key, true);
    agentChatRedraw(key);
    render();
  }));
  wa.agentChatRunning().then((list) => { for (const r of list) agentChatBusy.set(r.key, { agent: r.agent, since: Date.now() }); if (list.length) render(); }).catch(() => {});
}

// Opens the project's chat (or goes to its tab). In 대화형 it takes the focused cell; otherwise it opens
// beside the terminal like a session tab.
function agentChatOpen(p) {
  if (!p || !p.main) { flash('프로젝트 폴더가 없는 작업 공간은 대화형으로 쓸 수 없습니다'); return; }
  if (!agentChatTabs.some((x) => x.tid === p.key)) agentChatTabs.push({ tid: p.key, name: p.name });
  agentChatPaneOf(p.key);
  selectSesTab(agentChatTab(p.key), { here: agentChatView === 'chat' });
}

// A project row's click in 대화형: its chat, unless that is on screen already (then the row folds as before).
function agentChatHeadClick(p) {
  if (agentChatView !== 'chat' || !p.main || same(current, agentChatTab(p.key))) return false;
  if (!expanded.has(p.key)) toggle(expanded, p.key, 'wa.expanded');
  agentChatOpen(p);
  return true;
}

// The 대화 row at the top of an open project (always in 대화형, in 터미널 while its tab is open).
function agentChatRow(p) {
  if (!p.main || (agentChatView !== 'chat' && !agentChatTabs.some((x) => x.tid === p.key))) return null;
  const tab = agentChatTab(p.key);
  const b = agentChatBusy.get(p.key);
  const conv = agentChatConv(p.key);
  return row(same(current, tab) ? 'win active' : cellOf(tab) ? 'win in-cell' : 'win', [
    dot(b ? 'claude' : ''), icon('chat'), el('span', 'name', '대화'), el('span', 'hint', WaAgentChat.LABEL[b ? b.agent : conv.agent]),
  ], () => agentChatOpen(p), b ? `${WaAgentChat.LABEL[b.agent]}가 일하는 중입니다` : '대화형으로 Claude·Codex에게 일을 시킵니다');
}

// Every chat pane sits in the cell showing its tab (or waits hidden), as the remote desktops do.
function agentChatPlace() {
  for (const x of agentChatTabs) {
    const v = agentChatPaneOf(x.tid);
    const c = cellOf(agentChatTab(x.tid));
    const parent = c ? c.body : $('panes');
    if (v.pane.parentNode !== parent) parent.appendChild(v.pane);
    v.pane.classList.toggle('shown', !!c);
  }
}

function agentChatFocus(key) {
  const v = agentChatPanes.get(key);
  if (v && !v.input.disabled) v.input.focus();
}

function agentChatTabButton(x, split) {
  const tab = agentChatTab(x.tid);
  const on = split ? !!cellOf(tab) : same(current, tab);
  const busy = agentChatBusy.has(x.tid);
  const b = el('button', 'agentchat' + (on ? ' on' : cellOf(tab) ? ' in-cell' : ''));
  b.title = `${x.name} 대화 (~/project 폴더에서 Claude·Codex)` + (busy ? ' · 일하는 중' : '');
  b.append(busy ? dot('claude') : icon('chat'), el('span', 'label', `${x.name} 대화`));
  const close = el('span', 'x', '×');
  close.title = '탭 닫기 (대화 기록은 남습니다)';
  close.addEventListener('click', (e) => { e.stopPropagation(); agentChatAskClose(x); });
  b.appendChild(close);
  b.addEventListener('click', () => clickTab(tab));
  b.addEventListener('auxclick', (e) => { if (e.button === 1) agentChatAskClose(x); });
  b.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    showMenu(e, [
      ...(busy ? [{ label: '중지', run: () => agentChatStop(x.tid) }] : []),
      { label: '탭 닫기', run: () => agentChatAskClose(x) },
    ]);
  });
  splitDragButton(b, tab);
  return b;
}

async function agentChatAskClose(x) {
  if (agentChatBusy.has(x.tid)) {
    if (!await askYes(`${x.name} 대화가 아직 진행 중입니다. 멈추고 탭을 닫을까요?`, '멈추고 닫기')) return;
    agentChatStop(x.tid);
  }
  if (agentChatTabs.includes(x)) agentChatCloseTab(x);
}

// Drops the tab and its pane (the conversation stays saved); the screen moves on as closeRdpTab's.
function agentChatCloseTab(x) {
  const i = agentChatTabs.indexOf(x);
  if (i < 0) return;
  const tab = agentChatTab(x.tid);
  pinTabs();
  const strip = allCells().length > 1 && cellOf(tab) ? stripOf(cellOf(tab)) : null; // before it leaves
  agentChatTabs.splice(i, 1);
  tabHome.delete(WaCellTabs.key(tab));
  const v = agentChatPanes.get(x.tid);
  if (v) {
    if (v.pane.contains(document.activeElement)) document.activeElement.blur();
    clearInterval(v.timer);
    v.pane.remove();
    agentChatPanes.delete(x.tid);
  }
  const c = cellOf(tab);
  if (c && strip) { showNextInCell(c, strip, tab); return; }
  if (!c) { render(); return; }
  const next = agentChatTabs[i] || agentChatTabs[i - 1];
  if (next) { selectSesTab(agentChatTab(next.tid), { here: true }); return; }
  const w = [windowBeforeSsh, ...mainTabs.slice().reverse()].find((y) => y && mainTabs.some((z) => same(tabWin(z), tabWin(y))));
  if (w) { selectWindow(w.session, w.window); return; }
  c.tab = null;
  syncCells(false);
  placeholder(agentChatView === 'chat' ? '왼쪽에서 프로젝트를 고르면 대화를 시작합니다' : '왼쪽에서 창이나 SSH 세션을 고르세요', false);
}

// A chat link opens in the browser; any other link in an answer does nothing (the page must not navigate).
function agentChatLinks(e) {
  const a = e.target instanceof Element ? e.target.closest('a') : null;
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute('href') || '';
  if (/^https?:\/\//i.test(href)) wa.openExternal(href);
}

function setupAgentCommands(key, v, form, buttons) {
  const trigger = v.commandButton = el('button', null, '명령');
  trigger.title = '설치된 스킬, 명령, MCP 도구 보기';
  trigger.setAttribute('aria-expanded', 'false');
  const panel = el('div', 'ac-commands');
  panel.hidden = true;
  const search = el('input', 'ac-command-search');
  search.type = 'search';
  search.placeholder = '스킬, 명령, MCP 도구 검색';
  search.setAttribute('aria-label', search.placeholder);
  const status = el('p', 'ac-command-status');
  status.setAttribute('role', 'status');
  const list = el('div', 'ac-command-list');
  panel.append(search, status, list);
  form.appendChild(panel);
  buttons.appendChild(trigger);
  let view = null;

  function close() {
    view = null;
    panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
  }
  v.closeCommands = close;

  const query = () => WaAgentChat.commandQuery(v.input.value, v.agentSel.value);
  const first = () => list.querySelector('button');

  function draw() {
    const { catalog, error, manual } = view;
    list.replaceChildren();
    search.hidden = !manual;
    status.hidden = false;
    status.textContent = error || '명령 목록을 불러오는 중…';
    if (!catalog) return;
    const term = (manual ? search.value.trim().replace(/^[/$]/, '') : query() || '').toLowerCase();
    const matches = (...values) => values.some((s) => s && s.toLowerCase().includes(term));
    const header = (text, translate = true) => {
      const node = el('h4', null, text);
      if (!translate) node.translate = false;
      list.appendChild(node);
    };
    const row = (name, hint, description, insert) => {
      const button = el('button', 'ac-command');
      button.type = 'button';
      button.translate = false;
      const label = el('span', 'ac-command-name', name);
      if (hint) label.appendChild(el('small', null, ' ' + hint));
      button.appendChild(label);
      if (description) button.appendChild(el('span', 'ac-command-description', description));
      button.addEventListener('click', () => {
        v.input.value = insert();
        agentChatDraftChanged(key, v);
        close();
        v.input.focus();
        v.input.setSelectionRange(v.input.value.length, v.input.value.length);
      });
      list.appendChild(button);
    };
    const commands = (catalog.commands || []).filter((c) => matches(c.name, c.description) || (term === 'mcp' && c.mcp));
    if (commands.length) header('스킬 및 명령');
    for (const c of commands) {
      row(c.name, c.hint, c.description, () => WaAgentChat.commandDraft(c.name, v.input.value, v.agentSel.value));
    }
    const servers = (catalog.servers || []).map((s) => ({ ...s,
      tools: s.tools.filter((t) => term === 'mcp' || matches(s.name, t.name, t.description)),
    })).filter((s) => s.tools.length || term === 'mcp' || matches(s.name));
    if (servers.length) header('MCP 서버 및 도구');
    const states = { connected: '연결됨', failed: '연결 실패', 'needs-auth': '인증 필요', pending: '연결 중', disabled: '꺼짐' };
    for (const s of servers) {
      const title = el('h4');
      const name = el('span', null, s.name);
      name.translate = false;
      title.appendChild(name);
      if (states[s.status]) title.appendChild(el('small', null, ' · ' + states[s.status]));
      list.appendChild(title);
      for (const tool of s.tools) {
        row(tool.name, '', tool.description, () => {
          const draft = query() === null ? v.input.value.trim() : '';
          return `Use the MCP tool ${JSON.stringify(tool.name)} from server ${JSON.stringify(s.name)} for the following task.\n${draft}`;
        });
      }
    }
    const missing = catalog.commands === null || catalog.servers === null;
    status.hidden = !missing && list.hasChildNodes();
    status.textContent = catalog.commands === null ? '스킬 및 명령을 읽지 못했습니다'
      : catalog.servers === null ? 'MCP 목록을 읽지 못했습니다' : '일치하는 항목이 없습니다';
  }

  async function open(manual) {
    if (agentChatBusy.has(key)) return;
    if (view) {
      view.manual = manual;
      draw();
      if (manual) search.focus();
      return;
    }
    search.value = '';
    const request = { manual };
    view = request;
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    draw();
    if (manual) search.focus();
    try {
      request.catalog = await wa.agentChatCommands(key, v.agentSel.value);
    } catch (err) {
      request.error = errText(err);
    }
    if (view === request) draw();
  }

  trigger.addEventListener('click', () => { if (view?.manual) close(); else open(true); });
  search.addEventListener('input', () => { if (view) draw(); });
  v.input.addEventListener('input', (e) => {
    if (e.isComposing) return;
    if (query() === null) close();
    else open(false);
  });
  form.addEventListener('focusout', (e) => { if (!form.contains(e.relatedTarget)) close(); });
  form.addEventListener('keydown', (e) => {
    if (view && !e.isComposing && e.key === 'Escape') {
      e.preventDefault();
      close();
      v.input.focus();
    }
  });
  v.input.addEventListener('keydown', (e) => {
    if (!view || view.manual || e.isComposing || e.shiftKey || !first()) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); first().focus(); }
    if (e.key === 'Tab') { e.preventDefault(); first().click(); }
  });
  search.addEventListener('keydown', (e) => {
    if (!e.isComposing && e.key === 'ArrowDown' && first()) { e.preventDefault(); first().focus(); }
  });
}

function agentChatPaneOf(key) {
  if (agentChatPanes.has(key)) return agentChatPanes.get(key);
  const p = agentChatProject(key);
  const name = p ? p.name : key;
  const v = { pane: el('div', 'agentchat-pane'), timer: null };
  const head = el('div', 'ac-head');
  v.title = el('span', 'ac-title', `${name} 대화`);
  v.title.title = p && p.main ? p.main : '';
  v.agentSel = el('select', 'ac-agent');
  v.agentSel.title = '대화할 agent (대화는 agent마다 따로 이어집니다)';
  for (const a of WaAgentChat.AGENTS) { const o = el('option', null, WaAgentChat.LABEL[a]); o.value = a; v.agentSel.appendChild(o); }
  v.status = el('span', 'ac-status');
  v.fresh = el('button', null, '새 대화');
  v.fresh.title = '이 agent와의 대화를 처음부터 다시 시작합니다';
  head.append(v.title, v.agentSel, v.status, v.fresh);
  v.log = el('div', 'ac-log');
  v.log.addEventListener('click', agentChatLinks);
  const form = el('div', 'ac-form');
  v.input = el('textarea');
  v.input.rows = 3;
  v.input.placeholder = '할 일을 적으세요. Enter 보내기, Shift+Enter 줄 바꿈';
  v.send = el('button', 'primary', '보내기');
  v.stop = el('button', null, '중지');
  const btns = el('div', 'ac-btns');
  setupAgentCommands(key, v, form, btns);
  if (questionRefineAvailable()) {
    v.refine = el('button', null, '질문 다듬기 (사내 AI)');
    v.undoRefine = el('button', null, '원래대로');
    v.refine.addEventListener('click', () => agentChatRefine(key, v));
    v.undoRefine.addEventListener('click', () => {
      if (!v.undo || v.input.value !== v.undo.refined) return;
      v.input.value = v.undo.original;
      v.undo = null;
      agentChatRefineButtons(key, v);
      v.input.focus();
    });
    v.input.addEventListener('input', () => agentChatDraftChanged(key, v));
    v.input.addEventListener('compositionstart', () => { v.refineRequest = null; });
    btns.append(v.refine, v.undoRefine);
  }
  btns.append(v.send, v.stop);
  form.append(v.input, btns);
  v.pane.append(head, v.log, form);
  v.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); agentChatSend(key); }
  });
  v.send.addEventListener('click', () => agentChatSend(key));
  v.stop.addEventListener('click', () => agentChatStop(key));
  v.agentSel.addEventListener('change', async () => {
    v.closeCommands();
    v.undo = null;
    v.refineRequest = null;
    await agentChatReady(key);
    agentChatConv(key).agent = v.agentSel.value;
    agentChatSave(key, true);
    agentChatRedraw(key);
    render();
  });
  v.fresh.addEventListener('click', async () => {
    await agentChatReady(key);
    const conv = agentChatConv(key);
    const a = conv.agent;
    if (conv[a].items.length && !await askYes(`${WaAgentChat.LABEL[a]}와 새 대화를 시작할까요?\n지금 대화의 기록은 이 화면에서 지워집니다. 서버의 대화 기록은 남아서 터미널에서 claude --resume / codex resume으로 이어 갈 수 있습니다.`, '새 대화')) return;
    if (agentChatBusy.has(key)) return;
    v.undo = null;
    v.refineRequest = null;
    conv[a] = { session: null, items: [] };
    agentChatSave(key, true);
    agentChatRedraw(key);
    agentChatFocus(key);
  });
  agentChatPanes.set(key, v);
  agentChatRedraw(key);
  agentChatReady(key);
  return v;
}

// One log item as the page shows it.
function agentChatItem(it) {
  if (it.k === 'user') return el('div', 'ac-msg user', it.text);
  if (it.k === 'text') {
    const d = el('div', 'ac-msg agent markdown-body');
    d.innerHTML = DOMPurify.sanitize(markdown().render(it.text), { USE_PROFILES: { html: true } });
    return d;
  }
  if (it.k === 'tool') {
    const d = el('details', 'ac-tool' + (it.error ? ' error' : '') + (it.result == null ? ' running' : ''));
    const s = el('summary');
    s.append(el('span', 'ac-tool-name', it.name), keepText(el('span', 'ac-tool-sum', it.summary)));
    d.appendChild(s);
    if (it.detail) d.appendChild(el('pre', 'ac-tool-in', it.detail));
    if (it.result) d.appendChild(el('pre', 'ac-tool-out', it.result));
    return d;
  }
  if (it.k === 'error') return el('div', 'ac-error', it.text);
  if (it.k === 'done') return el('div', 'ac-done' + (it.ok ? '' : ' fail'), it.text);
  if (it.k === 'note') return el('div', 'ac-done', it.text);
  return null;
}

const agentChatAtBottom = (log) => log.scrollHeight - log.scrollTop - log.clientHeight < 48;

// Draws one change of the conversation in its open pane (if it shows that agent).
function agentChatDraw(key, agent, r) {
  const v = agentChatPanes.get(key);
  if (!v || agentChatConv(key).agent !== agent) return;
  const bottom = agentChatAtBottom(v.log);
  v.log.querySelector('.ac-empty')?.remove();
  if (r.added) { const n = agentChatItem(r.added); if (n) { n.waItem = r.added; v.log.appendChild(n); } }
  if (r.changed) {
    const old = [...v.log.children].find((n) => n.waItem === r.changed);
    const n = agentChatItem(r.changed);
    if (old && n) { n.waItem = r.changed; if (old.open) n.open = true; old.replaceWith(n); }
  }
  if (bottom) v.log.scrollTop = v.log.scrollHeight;
}

// Redraws a pane: the chosen agent's whole log and the buttons for the busy state.
function agentChatRedraw(key) {
  const v = agentChatPanes.get(key);
  if (!v) return;
  const conv = agentChatConv(key);
  const a = conv.agent;
  if (v.agentSel.value !== a) v.closeCommands();
  v.agentSel.value = a;
  const nodes = [];
  for (const it of conv[a].items) { const n = agentChatItem(it); if (n) { n.waItem = it; nodes.push(n); } }
  if (!nodes.length) {
    const p = agentChatProject(key);
    const hint = el('div', 'ac-empty');
    hint.append(el('strong', null, `${WaAgentChat.LABEL[a]}에게 일을 시켜 보세요`),
      el('span', null, `${p && p.main ? p.main : '프로젝트 폴더'}에서 실행합니다. 파일을 읽고 고치고 명령을 실행할 수 있으며, 터미널 창처럼 권한을 묻지 않습니다.`),
      el('span', null, conv[a].session ? '이전 대화에 이어서 보냅니다.' : '보내면 새 대화가 시작되고, 다음 메시지는 같은 대화에 이어집니다.'));
    nodes.push(hint);
  }
  v.log.replaceChildren(...nodes);
  v.log.scrollTop = v.log.scrollHeight;
  agentChatButtons(key);
}

function agentChatButtons(key) {
  const v = agentChatPanes.get(key);
  if (!v) return;
  const b = agentChatBusy.get(key);
  v.send.disabled = !!b;
  v.stop.disabled = !b;
  v.agentSel.disabled = !!b;
  v.fresh.disabled = !!b;
  v.commandButton.disabled = !!b;
  if (b) v.closeCommands();
  agentChatRefineButtons(key, v);
  clearInterval(v.timer);
  v.timer = null;
  v.pane.classList.toggle('busy', !!b);
  const tick = () => { v.status.textContent = b ? `${WaAgentChat.LABEL[b.agent]}가 일하는 중… ${Math.round((Date.now() - b.since) / 1000)}초` : ''; };
  tick();
  if (b) v.timer = setInterval(tick, 1000);
}

function agentChatDraftChanged(key, v) {
  v.undo = null;
  v.refineRequest = null;
  agentChatRefineButtons(key, v);
}

function agentChatRefineButtons(key, v) {
  if (!v.refine) return;
  const long = v.input.value.length > REFINE_MAX_CHARS;
  const busy = !!v.refining || agentChatBusy.has(key);
  v.refine.disabled = busy || long || !v.input.value.trim();
  v.refine.title = long ? '질문은 4,000자까지 다듬을 수 있습니다.' : '사내 모델로 초안을 다듬습니다.';
  v.refine.textContent = v.refining ? '다듬는 중…' : '질문 다듬기 (사내 AI)';
  v.refine.setAttribute('aria-busy', String(!!v.refining));
  v.undoRefine.hidden = !v.undo || v.input.value !== v.undo.refined;
  v.undoRefine.disabled = busy;
}

async function agentChatRefine(key, v) {
  if (v.refine.disabled) return;
  v.closeCommands();
  const original = v.input.value;
  const request = {};
  const agent = v.agentSel.value;
  v.refineRequest = request;
  v.refining = true;
  agentChatRefineButtons(key, v);
  try {
    const refined = await wa.refineQuestion(original);
    if (agentChatPanes.get(key) !== v || v.refineRequest !== request || v.agentSel.value !== agent
      || v.input.value !== original || agentChatBusy.has(key)) return;
    v.input.value = refined;
    v.undo = { original, refined };
    if (document.activeElement === v.refine) v.input.focus();
  } catch (err) {
    if (v.refineRequest === request) flash(errText(err));
  } finally {
    v.refineRequest = null;
    v.refining = false;
    agentChatRefineButtons(key, v);
  }
}

async function agentChatSend(key) {
  const v = agentChatPanes.get(key);
  if (!v || agentChatBusy.has(key)) return;
  const text = v.input.value.trim();
  if (!text) return;
  v.undo = null;
  v.refineRequest = null;
  agentChatBusy.set(key, { agent: v.agentSel.value, since: Date.now(), resumed: false }); // no second send meanwhile
  await agentChatReady(key);
  const conv = agentChatConv(key);
  const a = conv.agent;
  agentChatBusy.set(key, { agent: a, since: Date.now(), resumed: !!conv[a].session });
  agentChatDraw(key, a, WaAgentChat.apply(conv, a, { type: 'user', text }));
  v.input.value = '';
  agentChatButtons(key);
  render();
  try {
    await wa.agentChatSend(key, a, text, conv[a].session);
  } catch (err) {
    agentChatBusy.delete(key);
    agentChatDraw(key, a, WaAgentChat.apply(conv, a, { type: 'error', text: '보내지 못했습니다: ' + errText(err) }));
    agentChatButtons(key);
    render();
  }
  agentChatSave(key, true);
}

function agentChatStop(key) {
  if (!agentChatBusy.has(key)) return;
  const v = agentChatPanes.get(key);
  if (v) { v.stop.disabled = true; v.status.textContent = '멈추는 중…'; clearInterval(v.timer); }
  wa.agentChatStop(key).catch((err) => flash('멈추지 못했습니다: ' + errText(err)));
}

// 설정 > 화면 방식: applies at once (no 저장 needed); the sidebar and a project's click follow it.
function agentChatSettingsCard() {
  const f = el('form', 'mode-choice');
  f.addEventListener('submit', (e) => e.preventDefault());
  for (const [value, title, desc] of [
    ['terminal', '터미널', 'Claude·Codex를 터미널 창에서 씁니다(기본).'],
    ['chat', '대화형', '프로젝트를 누르면 채팅 화면이 열립니다. 터미널 창도 그대로 쓸 수 있습니다.'],
  ]) {
    const l = el('label', 'mode-opt');
    const r = el('input');
    r.type = 'radio';
    r.name = 'agentView';
    r.value = value;
    r.checked = agentChatView === value;
    r.addEventListener('change', () => {
      if (!r.checked) return;
      wa.setAgentView(value).then((v) => { agentChatView = v === 'chat' ? 'chat' : 'terminal'; render(); })
        .catch((err) => flash('화면 방식을 저장하지 못했습니다: ' + errText(err)));
    });
    const text = el('div');
    text.append(el('strong', null, title), el('span', 'muted', desc));
    l.append(r, text);
    f.appendChild(l);
  }
  return card('화면 방식', f, more('프로젝트의 + 메뉴나 오른쪽 클릭 메뉴의 "대화로 열기"는 어느 방식에서나 쓸 수 있습니다.'));
}
