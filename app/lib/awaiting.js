// Which agent of a window waits for an answer, and whether a key typed into it answers it (lib/hub.js awaiting).
'use strict';

// The agent panes the last agent read named in a window (win: a tree window, { agents: [{ pane }] }).
const agentPanes = (win) => [...new Set(((win && win.agents) || []).map((a) => a.pane).filter((p) => /^%\d+$/.test(String(p))))];

// Which waiting agent the window stands for. entries: the window's waiting notices [{ key, pane, event, at, app }];
// pane is the id the hook named (newer hooks), null for an older line. A named pane wins: the active one of them, or
// the only one. An older line is taken only while the window has exactly one agent pane (with two, the line does not
// say which one asked). -> { key, pane, event, at, app } or null when it cannot be told.
function target(entries, win) {
  const list = (entries || []).filter(Boolean);
  const known = list.filter((e) => /^%\d+$/.test(String(e.pane)));
  if (known.length) return known.find((e) => e.pane === (win && win.activePane)) || (known.length === 1 ? known[0] : null);
  if (!list.length) return null;
  const panes = agentPanes(win);
  if (panes.length !== 1) return null;
  const last = list.reduce((a, b) => (b.at > a.at ? b : a));
  return { ...last, pane: panes[0] };
}

// A key the user typed into a terminal (not a mouse or focus report, nor xterm's answer to a query): the agent
// was answered. Escape sequences are taken out; anything left (text, Enter, Ctrl+C, a paste) counts. A lone
// Escape does not: it leaves a prompt or stops a turn without answering.
const SEQ = /\x1b\[M[\s\S]{3}|\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bO[\s\S]|\x1bP[^\x1b]*\x1b\\|\x1b[\s\S]?/g;
function isReply(data) {
  return String(data || '').replace(SEQ, '').length > 0;
}

module.exports = { agentPanes, target, isReply };
