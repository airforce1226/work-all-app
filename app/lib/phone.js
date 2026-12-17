// 폰 연결: the work-all Android app talks to this PC's work-all, never to the work server. The PC is online and already
// connected to the server; the phone reaches it over Tailscale. This is the PC's end: an HTTP + WebSocket server
// listening on this PC's Tailscale address only (100.64.0.0/10), never on every interface, on PORT.
//
// Both ends prove who they are. This PC keeps an ECDSA P-256 key of its own (devices.json); its public key is in the QR.
// Pairing: 설정 > 폰 연결 shows a QR code { v, pc, name, host, port, code, pk }, good for PAIR_MS and one use. The app
// makes an ECDSA P-256 key in the Android Keystore (it never leaves the phone) and posts
// { code, name, key: SPKI base64 } to /pair. The request waits (up to ASK_MS) while 설정 asks the person at this PC,
// showing the phone's name and the fingerprint of its key (fingerprint(): the app shows the same), and is answered
// { id, pc } or refused. The device is kept until removed in 설정.
// Connecting: /ws. The PC sends { t: 'hello', v, pc, nonce, psig }: psig signs PC_PREFIX + pc + ':' + host + ':' + port +
// ':' + nonce with the PC's key, so the app (which checks it with the pk from the QR and the address it dialled) talks
// to this PC only. The app answers { t: 'auth', id, sig } within AUTH_MS, sig signing AUTH_PREFIX + pc + ':' + host +
// ':' + port + ':' + nonce with its key: bound to this PC's address, a signature cannot be relayed from elsewhere.
// Signatures are DER ECDSA over SHA-256. Nothing else is read before that. Failures and open unauthenticated sockets
// per address are limited.
// Then, PC -> phone: { t: 'state', state } (on connect and when it changes, at most once a second),
// { t: 'alert', alert } (main.js addAlert), { t: 'res', id, ok, data | error }.
// Phone -> PC: { t: 'req', id, op, ... }: op 'state'; 'screen' { session, window, pane? } (the end of that agent
// pane, else the window's active one, plain text; with since: the answer is { h, text } without the agent's input box and what is under it
// (trimScreen; view 'talk': the conversation only, talkScreen) and menu (a choice menu open at its end, menuOf, cut
// from text; null without one), or { h, same: true } when its hash h is still since, so a phone can ask every second); 'act' { req } (the 비서 executor, lib/assistact.js, with its guards: nothing reaches a pane but
// through it); 'history' { session, window, pane, before?, since? } (a Claude pane's conversation from its transcript,
// lib/history.js: { h, messages: [{ i, role, text, at }], more, sid } — the newest 40, or the 40 before message i
// `before` — or { h, same: true } as for screen, or { none: true } for a Codex pane or no transcript); 'summary'
// { session, window, pane, fresh? } (남은 일 요약 of that Claude pane, lib/summary.js through main.js paneSummary, seconds
// to a minute: -> { status, done, todo, mine, at, cached } or { none: true }; fresh: a new run even when the transcript
// has not changed); 'pending' { since? } (답할 것: the Claude panes waiting on the person, pending() through main.js, one
// capture for all of them: -> { h, items: [{ session, window, pane, project, name, label, at, menu }] } (menu as for
// screen, or null when a question waits without one), or { h, same: true } as for screen, so a phone can ask every
// two seconds); 'pane-name' { session, window, pane, name } (이 AI 이름 바꾸기 of one of that window's agents, main.js
// paneName: 1–30 characters, '' back to "Claude N"; -> true).
// 'favorite' { key, on } (the star on a project of the phone's list: 즐겨찾기 of that project key on or off, the same as
// the PC sidebar's star, main.js phoneFavorite; -> true). The state's order and favorites are the sidebar's project order
// and 즐겨찾기 (project keys), left out until the PC's page has sent them.
// 'order' { keys } (projects dragged into a new order on the phone: the PC sidebar takes it as its custom order, as a
// drag there does, main.js phoneOrderSet; keys go through projectOrder; -> true).
// 'pane-add' { session, window, kind: 'claude'|'codex'|'shell' } (AI 칸 추가: a new pane of that window running that agent,
// main.js phonePaneAdd; one at a time per phone; -> { pane }).
// 'chat-start' { kind: 'claude'|'codex', key } or { kind, name } (새 대화, the work server's mobile runtime only, state
// capabilities.chatStart: that agent in a new window of project key, or of a new project made from name, 1–40 characters
// kept as its 표시 이름 (state projects[].label); one at a time per phone; -> { key, session, window }).
// AI Flow (state capabilities.aiFlow; aiFlowPick): pane-add and chat-start with provider 'ai-flow' and model (an alias of
// 'ai-flow-models') start that agent on AI Flow instead of the account's own login, checked again where it starts.
// 'ai-flow' (-> { linked, origin, canLink, canUnlink, pairing: { code, url } | null, error }: the link the starts use,
// the work server's own (lib/ai-flow-server.js) or, through a PC, the PC's, which the phone cannot make or remove);
// 'ai-flow-models' { fresh? } (-> { models: [{ alias, name, clients }] }); 'ai-flow-link' { origin? } (the device-code
// approval: -> { code, url, warning } at once, the person approves at url, 'ai-flow' says linked when it is saved; the
// approval waits in the server account, so a phone that reconnects sees it again; fixed: the server's own address only);
// 'ai-flow-unlink' (the work server's link removed; -> true). 'usage' also carries aiFlow, this month's AI Flow cost.
// 'pc-update' { restart: true, open } (PC 업데이트 on the phone: this PC's work-all installs the newer build and restarts
// into it, main.js phoneUpdate, the same path as 지금 업데이트; open: what the phone's confirm said a restart closes, the
// state's pcUpdate.open then; one at a time per phone; -> { ok: true, build } about a second before the restart, so the
// link drops and the phone reconnects to the new build; refused in words while a deploy or a file transfer runs, when
// more is open now than the phone confirmed, when there is no newer build or the install failed). The state's pcUpdate { build, available, open, busy } is what
// the phone shows before it asks: this build, the newer one or null, what a restart closes (pcUpdateOpen), updating now.
// 'exists' { paths } (a photo sent before is not sent again while its file is still there: which of these server paths,
// at most 10, as pasted (a shell word), are files under the server's home folder, where the image folder lies; main.js
// phoneExists, one ssh for all; -> [bool] in the same order, false for one that is no absolute path; an older PC
// answers unknown and the phone sends the photos again).
// 'mrs' { refresh? } (내 MR as the PC's page shows it, mrView; refresh: read GitLab again now, like 새로 읽기); 'usage'
// { fresh? } (the 사용량 cards' limits per account, usageView; fresh: a read more than a few seconds old is not reused); 'group-mrs' { refresh?, since? }
// (전체 MR: every open MR of the GitLab group as items, and as merged the merged ones whose pipeline still runs,
// lib/groupmrs.js, groupMrsView; refresh: read again unless read in the last
// ten seconds; { h, same: true } while unchanged); 'switch' { session, window, pane, agent, mode } (Agent 전환 of that Claude
// pane to a registered Claude account, lib/switch.js through main.js: mode 'check' only says whether it could, then
// 'switch', 'fresh' or 'force' as the PC's dialog offers; -> switchView); 'btop-servers' (the servers a btop can run on, as
// the PC's btop window offers them: { servers: [{ id, label }] }); 'btop' { cols, rows, slot?, server? } (모니터: btop on
// that server (default main) streamed to this device at that size in slot 0 or 1, lib/btopstream.js; again with a new
// size resizes it, another server replaces it; -> { cols, rows, slot, server }, then { t: 'btop', slot, ... } frames
// (binary messages: zlib-deflated JSON) until 'btop-stop' { slot?, server? } (without slot: both; with server: only while
// the slot is on it; a slot other than 0 or 1 stops nothing), the socket closes or the link
// stops; two per device, four in all).
// 파일: 'files' { area } (the files page's list of ~/outbox, ~/inbox or the shared folder, lib/files.js listOutbox through
// main.js: -> { area, files: [{ name, size, mtime, owner, dir }], labels }); 'upload' { name, kind: 'image'|'file', size,
// sha256 } (-> { chunk, name }; the phone then sends the file as binary messages of at most chunk bytes, the PC answers
// { t: 'xfer', way: 'up', state: 'recv', got, total } every MB, checks size and sha256 and hands the file to the same
// upload as a drop (main.js uploadPaths: images to the image folder, the rest to ~/inbox; a name already there gets
// " (2)", " (3)", ..., never replacing a file, main.js phoneUpload): state 'server', then 'done'
// { paths, text: the paths as the PC pastes them } or 'error' { error }. kind 'image' is renamed clip-yyyyMMdd-HHmmss
// like a pasted screenshot); 'download' { area, name } (a file the list has, fetched by main.js like 서버에서 받기 into a
// temp file: -> { name, size, mtime }, then { t: 'xfer', way: 'down', state: 'server', got, total }, binary messages
// starting with the byte 1 (btop frames start with zlib's 0x78) carrying the file, and state 'done' { size, sha256 } or
// 'error'); 'xfer-cancel'. One transfer per device; temp files in this PC's userData (phone-xfer), removed when it ends,
// is canceled or the socket closes.
// One act, one switch, one usage, one group-mrs, one mr-pipeline, one files, one summary, one pending, two screens and one history at a time per phone, ten requests a second.
// 'mr-pipeline' { ref } (전체 MR's detail on a tap: the pipeline of that listed MR with its jobs, lib/groupmrs.js
// pipeline, mrPipelineView; one at a time per phone).
// GET /ping answers { app, v }; GET /app.apk serves the APK the PC has (for the app's own updates), when there is one,
// and only to an address with a signed-in socket open right now (a paired phone; anyone else on the tailnet gets 404).
// 앱 설치 QR (startInstall): GET /install/<token>/work-all-<code>.apk serves that APK to a phone that has no app yet,
// so no pairing: token is 128 random bits, compared in constant time, good for INSTALL_MS and INSTALL_USES downloads,
// one at a time (a new one or cancelInstall() voids it). Anything else under /install/ is the same 404 as a wrong path.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const { pipeline } = require('stream');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');
const { BtopStreams } = require('./btopstream');
const files = require('./files');
const { view: summaryView } = require('./summary');
const aiFlow = require('./ai-flow');

const PORT = 47861;
const PAIR_MS = 5 * 60 * 1000;
const INSTALL_MS = 10 * 60 * 1000;
const INSTALL_USES = 3;
const RECENT_MS = 10 * 60 * 1000; // /app.apk stays open to an address this long after its phone's socket closed
const AUTH_MS = 5 * 1000;
const ASK_MS = 2 * 60 * 1000; // a pairing waits this long for the answer at the PC
const AUTH_PREFIX = 'work-all-phone-auth:';
const PC_PREFIX = 'work-all-pc-hello:';
const FAIL_LIMIT = 5; // per address and minute
const PENDING_PER_ADDR = 3; // unauthenticated sockets
const PENDING_ALL = 20;
const RATE = 10; // requests a second per phone
const PER_ADDR_HTTP = 8; // open TCP sockets per address (the phone needs one or two)
const MAX_DEVICES = 10;
const MAX_BODY = 8 * 1024;
const MAX_MSG = 16 * 1024;
const PROTOCOL = 1;
const XFER_CHUNK = 64 * 1024; // an upload's binary messages, at most
const MAX_IN = XFER_CHUNK + 1024; // what the socket reads at most; JSON messages stay under MAX_MSG
const MAX_IMAGE = 25 * 1024 * 1024;
const MAX_FILE = 200 * 1024 * 1024;
const MAX_DOWN = 200 * 1024 * 1024;
const ACK_EVERY = 1024 * 1024;
const SEND_WINDOW = 1024 * 1024; // a download waits while this much is still queued to the phone
const DOWN_TAG = Buffer.from([1]);
const BUSY_XFER = '다른 파일을 주고받는 중입니다';
const MB = 1024 * 1024;

// This PC's Tailscale IPv4 address (the CGNAT range Tailscale uses), or null.
// The end of a window's screen as the phone shows it: the conversation, without the agent's input box and the lines
// under it (status line, mode and key hints, background tasks), which only take room on a phone. Claude Code: from
// the rule right above its last ❯ prompt line; Codex: from its last › prompt line. Looked for only near the end,
// so a ❯ or › in the conversation stays.
const RULE = /^\s*[─━]{10,}\s*$/;
function trimScreen(text) {
  const lines = String(text || '').split('\n');
  const from = Math.max(0, lines.length - 30);
  let cut = -1;
  for (let i = lines.length - 1; i >= from; i--) {
    if (/^\s*❯/.test(lines[i]) && i > 0 && RULE.test(lines[i - 1])) { cut = i - 1; break; }
  }
  if (cut < 0) {
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) if (/^\s*›/.test(lines[i])) { cut = i; break; }
  }
  const kept = cut < 0 ? lines : lines.slice(0, cut);
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  return kept.join('\n');
}
// The conversation only (the phone's default view): what the agent says, what was asked, and what it is doing now,
// without its tool calls, their output and diffs. A screen is cut into blocks at lines starting in column 0:
// Claude Code's ● (a tool call when ● Name( or ● plugin:agent( follows, else its own text), ❯ (a message sent to it),
// its spinner (kept while running: … in it, or while something it started still runs: '1 shell still running',
// 'Waiting for 1 background agent'); Codex's • likewise. Indented lines belong to the block above,
// except Claude's grouped tool lines (Ran 2 shell commands, Read 1 file, Updated x.js …) and ⎿/└ results, which
// are dropped up to the next blank line, and so are numbered diff lines. Indented lines before the first column-0
// line belong to a block that began above the captured part: dropped. Anything else in column 0 (a shell) is kept.
const TOOL_HEAD = /^[●•] [\w.:-]+\(/;
const CODEX_TOOL = /^• (Ran|Explored|Edited|Added|Deleted|Read|Search|Searched|Listed|Waited|Called|Updated Plan|Worked for)\b/;
const GROUPED = /^\s{1,6}(Ran|Read|Reading|Searched|Searching|Listed|Wrote|Writing|Updated|Updating|Edited|Editing|Fetched|Called|Created|Running|Searched for)\b/;
const RESULT = /^\s*[⎿└]/;
const DIFF = /^\s{4,}(\d+ |\.\.\.\s*$|[+-])/;
const SPIN = /^[✻✶✳✢✽*·] /;
const STILL = /still running|background|Waiting for/i;
function talkScreen(text) {
  const out = [];
  let mode = 'block'; // 'keep' | 'block' (dropped to the next column-0 line) | 'para' (dropped to the next blank line)
  for (const line of String(text || '').split('\n')) {
    if (/^\S/.test(line)) {
      if (TOOL_HEAD.test(line) || CODEX_TOOL.test(line)) { mode = 'block'; continue; }
      if (SPIN.test(line)) { mode = 'block'; if (line.includes('…') || STILL.test(line)) out.push(line.trimEnd()); continue; }
      mode = 'keep';
      out.push(line);
      continue;
    }
    if (mode === 'block') continue;
    if (!line.trim()) { if (mode === 'para') mode = 'keep'; out.push(''); continue; }
    if (mode === 'para') continue;
    if (GROUPED.test(line) || RESULT.test(line)) { mode = 'para'; continue; }
    if (DIFF.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
const screenHash = (t) => crypto.createHash('sha256').update(t).digest('hex').slice(0, 16);

// A Claude Code choice menu at the end of a screen (a permission prompt, an AskUserQuestion), for the phone to answer
// with buttons: { title, question, options: [{ n, label, hint, typing? }], multi, start } or null. Found by its footer
// (Enter to select or submit / Esc to cancel) in the last few lines, its numbered options above it (❯ marks the cursor; 1..k
// in order, an indented description line under one is its hint), and the rule its block starts at, at most
// MENU_ABOVE lines above option 1; with no footer, only the review screen of a multi-question AskUserQuestion (its
// options the last lines, a "Review your answers" line in the block: title that, question the answers). title: the first line of the block (a header like "☐ 응답 코드", or "Bash command"),
// question: the rest above the options ("│ " paragraphs joined). typing: an option that opens a text box (Claude Code
// draws these in English whatever the language); pc: one that grants more than this call (MENU_PERSIST). Both are
// answered at the PC. multi: checkboxes. start: the line the block begins at.
// assistact.js parses the same way in Python (parse_menu); test/menu-fixtures.js keeps the two in step.
// Claude Code 2.1.339 also writes "↑/↓ to navigate · Enter to submit · … · Esc to cancel" (a background agent's question),
// and 2.1.347 the same footer in lower case ("↑/↓ to navigate · enter to select · esc to cancel"): case is ignored.
// A multi-select tab of a multi-question AskUserQuestion (2.1.347) has no "enter to" in it:
// "↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel".
const MENU_FOOT = /Enter to (?:select|submit)|^\s*Esc to cancel|to navigate\b.*\besc to cancel/i;
const MENU_OPT = /^\s{0,4}(?:❯\s*)?(\d{1,2})\.\s+(.*)$/;
const MENU_TYPING = /^(Type something(?: else)?[.…]?|Chat about this|Other)$/;
const MENU_BOX = /^(\[[ x×✔]\]|[☐☒✔◻◼])\s/;
// A multi-select's own Submit line, under its last checkbox: not an option, not a hint.
const MENU_SUBMIT = /^\s*(❯\s*)?(Submit|Next)\s*$/;
// Options that grant more than this one call (a rule kept for later, the rest of the session, another permission
// mode): Claude Code 2.1.334's labels such as "Yes, and don't ask again for …", "Yes, and always allow access to …",
// "Yes, for this session", "Yes, auto-accept edits", "Yes, and use auto mode". Answered at the PC only.
const MENU_PERSIST = /don['’]?t ask|always allow|allow all|auto-accept|bypass|this session|keep allowing|remember|auto mode|no further prompts|and allow|from this project|unattended|default permission/i;
const MENU_ABOVE = 40;
const MENU_REVIEW = 'Review your answers';
function menuOf(text) {
  const lines = String(text || '').split('\n').map((l) => l.replace(/\s+$/, ''));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  let foot = -1;
  for (let i = lines.length - 1, seen = 0; i >= 0 && seen < 4; i--) {
    if (!lines[i]) continue;
    seen++;
    if (MENU_FOOT.test(lines[i])) { foot = i; break; }
  }
  // A multi-question AskUserQuestion ends on a review screen without a footer: its options (Submit answers, Cancel)
  // are the last lines, below a "Review your answers" line (checked further down, with the ❯ cursor).
  const review = foot < 0;
  if (review) {
    if (!lines.length || !MENU_OPT.test(lines[lines.length - 1])) return null;
    foot = lines.length;
  }
  const at = []; // option line indexes, bottom up
  let want = null;
  let gap = 0;
  for (let i = foot - 1; i >= 0 && want !== 0; i--) {
    const m = MENU_OPT.exec(lines[i]);
    if (!m) { if (++gap > 8) return null; continue; }
    const n = Number(m[1]);
    if (want !== null && n !== want) return null;
    at.unshift(i);
    want = n - 1;
    gap = 0;
  }
  if (want !== 0) return null;
  let start = -1;
  for (let i = at[0] - 1; i >= Math.max(0, at[0] - MENU_ABOVE); i--) if (RULE.test(lines[i])) { start = i; break; }
  if (start < 0) return null;
  const options = at.map((i, k) => {
    const label = MENU_OPT.exec(lines[i])[2].trim();
    const hint = lines.slice(i + 1, k + 1 < at.length ? at[k + 1] : foot).filter((l) => /^\s/.test(l) && l.trim() && !RULE.test(l) && !MENU_SUBMIT.test(l))
      .map((l) => l.trim()).join(' ');
    const typing = MENU_TYPING.test(label.replace(MENU_BOX, ''));
    return { n: k + 1, label, hint, ...(typing ? { typing: true } : MENU_PERSIST.test(`${label} ${hint}`) ? { pc: true } : {}) };
  });
  const head = lines.slice(start + 1, at[0]).filter((l) => l.trim());
  const reviewAt = head.findIndex((l) => l.trim() === MENU_REVIEW);
  if (review && (reviewAt < 0 || !at.some((i) => /^\s*❯/.test(lines[i])))) return null;
  const title = review ? MENU_REVIEW : head.length ? head[0].trim().replace(/^[←\s]+/, '').replace(/[\s→]+$/, '').replace(/^[☐☒✔□■]\s*/, '') : '';
  let question = '';
  let bar = false;
  for (const l of head.slice(review ? reviewAt + 1 : 1)) {
    const isBar = /^\s*│/.test(l);
    const s = l.replace(/^\s*│/, '').trim();
    question += question ? (isBar && bar ? ' ' : '\n') + s : s;
    bar = isBar;
  }
  const multi = options.some((o) => MENU_BOX.test(o.label) || o.label.replace(MENU_BOX, '') === 'Type something') ||
    lines.slice(start, foot + 1).some((l) => /Select all that apply|to toggle/.test(l));
  return { title, question, options, multi, start };
}

// 답할 것 (the phone's AI 창 > 답할 것): the Claude panes that wait on the person right now, with the menu on their screen.
// Candidates from the sidebar tree: the Claude pane a window's awaiting names while it asks (event not 'stop'; one that
// names no pane stands for every Claude of the window), every Claude whose session record says 'waiting', and every
// Claude the sidebar saw a menu on (menu, lib/hub.js readMenus; at: since when).
// -> [{ session, window, pane, project, name, label: the name the person gave the pane, else 'Claude N' (its place
// among the window's Claudes), at (ms or
// null), asks (a question hook named it, so it is shown even without a menu) }]
function pendingPanes(tree) {
  const out = [];
  for (const p of tree || []) {
    for (const w of p.windows || []) {
      const claudes = (w.agents || []).filter((a) => a.kind === 'claude' && /^%\d+$/.test(String(a.pane)));
      const a = w.awaiting && w.awaiting.event !== 'stop' ? w.awaiting : null;
      claudes.forEach((x, i) => {
        const named = !!a && (a.pane ? a.pane === x.pane : a.app === 'Claude');
        if (!named && x.status !== 'waiting' && x.menu !== true) return;
        // A question that went on to work (busy since) is not shown without its menu.
        const moved = named && x.status === 'busy' && x.statusAt != null && x.statusAt > a.at;
        out.push({ session: p.session, window: w.index, pane: x.pane, project: p.name, name: w.name, label: x.name || `Claude ${i + 1}`,
          at: (named && a.at) || (x.menu === true && x.menuAt) || x.statusAt || null, asks: named && a.pane === x.pane && a.event === 'prompt' && !moved });
      });
    }
  }
  return out;
}
// One shell for every pane's capture (the end of its screen, as phoneScreen reads one: `back` lines of history above
// it), each under a marker line with a nonce, so no screen can fake one. tail: only that many last lines leave the
// server (the sidebar's reads, lib/hub.js readMenus), not the whole screen; blank lines at its end are dropped first.
// Blank lines at the end of a screen (a tall pane not yet full) do not count toward tail.
const DROP_BLANK_END = `awk 'NF{for(;b>0;b--)print "";print;next}{b++}'`;
// reveal (the phone's 답할 것 only, never the sidebar's reads): a question hidden under Claude's scrolled view (HIDDEN_ASK
// on its last line, as screenScript) is scrolled into sight first (C-End), so its menu is read.
function pendingScript(panes, nonce, back = 80, { tail = 0, reveal = false } = {}) {
  const list = panes.filter((p) => /^%\d+$/.test(String(p)));
  const n = Math.max(0, Math.min(80, Math.floor(Number(back)) || 0));
  const t = Math.max(0, Math.min(200, Math.floor(Number(tail)) || 0));
  let cap = `tmux capture-pane -p -J -t "$p" -S -${n} 2>/dev/null || echo WA_NOPANE`;
  if (reveal) {
    cap = `{ out=$(${cap}); last=$(printf '%s\\n' "$out" | grep -v '^[[:space:]]*$' | tail -n 1); ` +
      `case "$last" in *'${HIDDEN_ASK}'*) tmux send-keys -t "$p" C-End && sleep 0.4 && out=$(${cap});; esac; printf '%s\\n' "$out"; }`;
  }
  return `for p in ${list.join(' ')}; do printf 'WA_PANE_${nonce} %s\\n' "$p"; ${t ? `{ ${cap}; } | ${DROP_BLANK_END} | tail -n ${t}` : cap}; done\n`;
}
// -> Map pane -> its screen (last 80 lines, at most 12000 characters); a pane gone is left out.
function pendingCaptures(out, nonce) {
  const caps = new Map();
  const mark = new RegExp(`^WA_PANE_${nonce} (%\\d+)$`);
  let pane = null;
  let lines = [];
  const flush = () => {
    const text = lines.join('\n').replace(/\s+$/, '');
    if (pane && text !== 'WA_NOPANE') caps.set(pane, text.split('\n').slice(-80).join('\n').slice(-12000));
  };
  for (const line of String(out || '').split('\n')) {
    const m = mark.exec(line);
    if (m) { flush(); pane = m[1]; lines = []; } else if (pane) lines.push(line);
  }
  flush();
  return caps;
}
// The sidebar's 응답 대기 from the screens (lib/hub.js readMenus): pane -> whether a Claude menu (menuOf: a permission
// prompt, an AskUserQuestion, its review screen) is open at the end of its screen; a pane gone is left out. Claude
// Code's own pickers the person opened (/model, /resume) do not wait on an answer to Claude: not counted.
const OWN_PICKER = /^(Select model|Resume Session)\b/i;
function screenMenus(out, nonce) {
  return new Map([...pendingCaptures(out, nonce)].map(([pane, text]) => {
    const m = menuOf(text);
    return [pane, !!m && !OWN_PICKER.test(m.title)];
  }));
}
// The list the phone shows: the candidates whose screen has a menu (menuOf, as the window screen sends it), and those a
// question hook named without one (menu null: answered in the window); oldest wait first. run(script) -> its output;
// one run for all panes.
async function pending(tree, run) {
  const cands = pendingPanes(tree);
  if (!cands.length) return [];
  const nonce = crypto.randomBytes(6).toString('hex');
  const caps = pendingCaptures(await run(pendingScript(cands.map((c) => c.pane), nonce, 80, { reveal: true })), nonce);
  const list = [];
  for (const c of cands) {
    const text = caps.get(c.pane);
    if (text == null) continue;
    const found = menuOf(text);
    if (!found && !c.asks) continue;
    list.push({ session: c.session, window: c.window, pane: c.pane, project: c.project, name: c.name, label: c.label, at: c.at,
      menu: found ? { title: found.title, question: found.question, options: found.options, multi: found.multi } : null });
  }
  return list.sort((x, y) => (x.at == null) - (y.at == null) || (x.at || 0) - (y.at || 0) || String(x.project).localeCompare(String(y.project)) ||
    x.window - y.window || x.label.localeCompare(y.label));
}

function tailscaleAddress(ifaces = os.networkInterfaces()) {
  for (const list of Object.values(ifaces || {})) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      const p = String(a.address).split('.').map(Number);
      if (p.length === 4 && p[0] === 100 && p[1] >= 64 && p[1] <= 127) return a.address;
    }
  }
  return null;
}

const safeName = (s) => String(s || '').replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').trim().slice(0, 40) || '폰';

// The device store: devices.json in `dir` (the app's userData), written atomically.
class Devices {
  constructor(file) { this.file = file; this.data = null; }
  load() {
    if (this.data) return this.data;
    let d = null;
    try { d = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* none yet */ }
    if (!d || typeof d.pc !== 'string' || !Array.isArray(d.devices)) d = { pc: crypto.randomBytes(8).toString('hex'), devices: [] };
    d.devices = d.devices.filter((x) => x && typeof x.id === 'string' && typeof x.key === 'string');
    this.data = d;
    if (typeof d.pcKey !== 'string') { // this PC's own key, made once
      d.pcKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'pem', type: 'pkcs8' });
      this.save();
    }
    return d;
  }
  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  get pc() { return this.load().pc; }
  get pcPublic() { return crypto.createPublicKey(this.load().pcKey).export({ format: 'der', type: 'spki' }).toString('base64'); }
  signAsPc(text) { return crypto.sign('sha256', Buffer.from(text), this.load().pcKey).toString('base64'); }
  list() { return this.load().devices.map(({ id, name, at, last }) => ({ id, name, at, last: last || null })); }
  find(id) { return this.load().devices.find((x) => x.id === id) || null; }
  add(name, key) {
    const d = this.load();
    if (d.devices.length >= MAX_DEVICES) throw new Error('toomany');
    const dev = { id: crypto.randomBytes(9).toString('base64url'), name: safeName(name), key, at: Date.now(), last: null };
    d.devices.push(dev);
    this.save();
    return dev;
  }
  remove(id) {
    const d = this.load();
    const n = d.devices.length;
    d.devices = d.devices.filter((x) => x.id !== id);
    if (d.devices.length !== n) this.save();
    return d.devices.length !== n;
  }
  touch(id) { const x = this.find(id); if (x) { x.last = Date.now(); this.save(); } }
}

// A public key as the app sends it (SPKI DER, base64), kept only when it is an EC P-256 key.
function parseKey(b64) {
  if (typeof b64 !== 'string' || b64.length > 400) return null;
  try {
    const k = crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
    return k.asymmetricKeyType === 'ec' && k.asymmetricKeyDetails && k.asymmetricKeyDetails.namedCurve === 'prime256v1' ? k : null;
  } catch { return null; }
}

// The texts each side signs: bound to this PC, its address and the socket's nonce.
const authText = (pc, host, port, nonce) => `${AUTH_PREFIX}${pc}:${host}:${port}:${nonce}`;
const helloText = (pc, host, port, nonce) => `${PC_PREFIX}${pc}:${host}:${port}:${nonce}`;

function verify(keyB64, text, sigB64) {
  const key = parseKey(keyB64);
  if (!key || typeof sigB64 !== 'string' || sigB64.length > 200) return false;
  try { return crypto.verify('sha256', Buffer.from(text), key, Buffer.from(sigB64, 'base64')); } catch { return false; }
}

// What both screens show for a key, to compare at pairing: 8 hex digits of its SHA-256, in two groups.
function fingerprint(keyB64) {
  const h = crypto.createHash('sha256').update(Buffer.from(String(keyB64), 'base64')).digest('hex').slice(0, 8);
  return `${h.slice(0, 4)} ${h.slice(4)}`;
}

// 내 MR for the phone (main.js mrState, lib/mrwatch.js state): what the PC's 내 MR page shows of each row.
function mrView(s) {
  const x = s && typeof s === 'object' ? s : {};
  const rows = (Array.isArray(x.rows) ? x.rows : []).slice(0, 50).map((r) => ({
    kind: r.kind === 'merged' ? 'merged' : 'mr', project: String(r.project || ''), iid: Number.isInteger(r.iid) ? r.iid : null,
    title: String(r.title || ''), branch: String(r.branch || ''), url: typeof r.url === 'string' ? r.url : null,
    pipeline: r.pipeline && typeof r.pipeline.status === 'string' ? r.pipeline.status : null,
    pipelineUrl: r.pipeline && typeof r.pipeline.url === 'string' ? r.pipeline.url : null,
  }));
  return { on: x.on !== false, connected: !!x.connected, auth: !!x.auth, error: x.error ? String(x.error) : null,
    updatedAt: Number.isFinite(x.updatedAt) ? x.updatedAt : null, rows };
}

// 전체 MR for the phone (lib/groupmrs.js GroupMrs.get): only the fields the rows show, bounded.
const PIPELINES = ['success', 'warning', 'failed', 'running', 'pending', 'canceled', 'skipped', 'manual'];
function groupMrsView(g) {
  const x = g && typeof g === 'object' ? g : {};
  const num = (v) => (Number.isFinite(v) ? v : null);
  const row = (r) => ({
    title: String(r.title || ''), draft: !!r.draft, renovate: r.renovate === true, ref: String(r.ref || ''), author: String(r.author || ''),
    assignees: (Array.isArray(r.assignees) ? r.assignees : []).slice(0, 5).map((n) => String(n).slice(0, 100)),
    mergeStatus: typeof r.mergeStatus === 'string' && /^[a-z_]{1,40}$/.test(r.mergeStatus) ? r.mergeStatus : null,
    created: num(r.created), updated: num(r.updated), target: String(r.target || ''),
    defaultTarget: typeof r.defaultTarget === 'boolean' ? r.defaultTarget : null,
    pipeline: PIPELINES.includes(r.pipeline) ? r.pipeline : null, url: typeof r.url === 'string' ? r.url : null,
  });
  // items: the open MRs (as an app before the sections reads them); merged: merged MRs whose pipeline still runs.
  const items = (Array.isArray(x.items) ? x.items : []).slice(0, 100).map(row);
  const merged = (Array.isArray(x.merged) ? x.merged : []).slice(0, 20).map((r) => ({ ...row(r), merged: true, mergedAt: num(r.mergedAt) }));
  return { group: x.group ? String(x.group) : null, at: num(x.at), connected: !!x.connected,
    note: x.note ? String(x.note) : null, error: x.error ? String(x.error) : null, items, merged };
}

// One MR's pipeline for the phone (lib/groupmrs.js pipeline): bounded, statuses as the icons know them.
function mrPipelineView(x) {
  const o = x && typeof x === 'object' ? x : {};
  const num = (v) => (Number.isFinite(v) ? v : null);
  const st = (v) => (PIPELINES.includes(v) ? v : null);
  const p = o.pipeline && typeof o.pipeline === 'object' ? o.pipeline : null;
  return {
    ref: String(o.ref || '').slice(0, 200), at: num(o.at),
    pipeline: p && {
      id: num(p.id), status: st(p.status), ref: String(p.ref || '').slice(0, 200), sha: String(p.sha || '').slice(0, 8),
      source: String(p.source || '').slice(0, 40), created: num(p.created), started: num(p.started), finished: num(p.finished),
      duration: num(p.duration), url: typeof p.url === 'string' ? p.url : null,
    },
    jobs: (Array.isArray(o.jobs) ? o.jobs : []).slice(0, 100).map((j) => ({
      name: String(j.name || '').slice(0, 200), stage: String(j.stage || '').slice(0, 100), status: st(j.status) || 'pending',
      started: num(j.started), finished: num(j.finished), duration: num(j.duration),
    })),
  };
}

// The 사용량 cards for the phone ({ at, r }: main.js readUsage's result and when it was read): per account its limits as
// the PC's card rows (renderer usageCard, limitRow): Claude 5시간, 주간 and the per-model weekly ones; Codex its windows.
// used: percent used (0-100, null: 정보 없음); resetsAt: epoch ms. dir: the config folder as the phone's agents carry
// it (a pane's account is the one whose kind and dir match, as renderer/common.js paneAgentCard).
const windowLabel = (min, fallback) => (min === 300 ? '5시간' : min === 10080 ? '주간' : min ? `${Math.round(min / 60)}시간` : fallback);
// usage's aiFlow (main.js phoneUsage, lib/ai-flow-server.js monthly): { month, amountKrw }, { unavailable: true }, else null.
function aiFlowCostView(c) {
  if (c && c.unavailable === true) return { unavailable: true };
  if (!c || typeof c.month !== 'string' || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(c.month) || !Number.isFinite(c.amountKrw) || c.amountKrw < 0) return null;
  return { month: c.month, amountKrw: c.amountKrw };
}
// What pane-add and chat-start take for AI Flow: provider 'ai-flow' with a model alias, else nothing (the account's
// own login). A model that is no alias stays '' and is refused where the start is checked.
function aiFlowPick(m) {
  if (m.provider !== 'ai-flow') return {};
  return { provider: 'ai-flow', model: typeof m.model === 'string' && aiFlow.MODEL.test(m.model) ? m.model : '' };
}
// 'ai-flow-models' as the phone needs it: the approved models of the agents it can start.
const aiFlowModelsView = (list) => ({ models: (Array.isArray(list) ? list : []).filter((x) => x && aiFlow.MODEL.test(x.alias || ''))
  .map((x) => ({ alias: x.alias, name: String(x.displayName || x.alias).slice(0, 128),
    clients: (Array.isArray(x.clients) ? x.clients : []).filter((k) => k === 'claude' || k === 'codex') }))
  .filter((x) => x.clients.length).slice(0, 50) });
const aiFlowStatusView = (st) => ({ linked: !!(st && st.linked), origin: typeof st?.origin === 'string' ? st.origin : '',
  fixed: !!(st && st.fixed), canLink: !!(st && st.canLink), canUnlink: !!(st && st.canUnlink),
  pairing: st?.pairing && typeof st.pairing.url === 'string' ? { code: String(st.pairing.code || ''), url: st.pairing.url } : null,
  error: st?.error ? String(st.error) : null });

function usageView(u) {
  const results = (u && u.r && Array.isArray(u.r.results)) ? u.r.results : [];
  const lim = (label, l) => ({ label, used: l && Number.isFinite(l.used) ? Math.max(0, Math.min(100, Math.round(l.used))) : null,
    resetsAt: l && Number.isFinite(l.resetsAt) ? l.resetsAt : null });
  return {
    at: (u && u.at) || null,
    aiFlow: aiFlowCostView(u && u.aiFlow),
    accounts: results.filter((x) => x && x.agent).map((x) => {
      const ag = x.agent;
      const d = x.error ? null : x.data;
      const limits = !d ? [] : ag.kind === 'claude'
        ? [lim('5시간', d.fiveHour), lim('주간', d.weekly), ...(Array.isArray(d.buckets) ? d.buckets : []).map((b) => lim(`주간 · ${b.label}`, b))]
        : [lim(windowLabel(d.primary && d.primary.windowMinutes, '기본'), d.primary), ...(d.secondary ? [lim(windowLabel(d.secondary.windowMinutes, '보조'), d.secondary)] : [])];
      return { id: String(ag.id), name: String(ag.name || ''), kind: ag.kind === 'codex' ? 'codex' : 'claude', server: String(x.server || ''),
        main: ag.server === 'main', dir: ag.dir || '.' + ag.kind, login: x.status && x.status.login ? x.status.login.state : null,
        running: (x.status && x.status.running) || 0, error: x.error ? String(x.error) : null, plan: (d && d.plan) || null,
        at: (d && d.at) || null, limits };
    }),
  };
}

// A file name from the phone: one name the PC (Windows: files.localName leaves it as is) and the server take as it is,
// no folder part, no '..', not hidden, no control or direction characters, at most 120 characters. -> the name or null
function xferName(n) {
  if (typeof n !== 'string') return null;
  const s = n.normalize('NFC');
  if (!s || s.length > 120 || s.startsWith('.') || s.includes('..') || /[/\\\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(s)) return null;
  return files.localName(s) === s ? s : null;
}

// A server path as one shell word, as the PC pastes it into a terminal (renderer.js shellWord).
const shellWord = (p) => (/^[A-Za-z0-9._/@%+=:,-]+$/.test(p) ? p : "'" + p.replace(/'/g, "'\\''") + "'");

// An Agent 전환 answer (lib/switch.js parse) as the phone needs it.
const switchView = (r) => ({ ok: !!r.ok, reason: r.reason || null, message: r.message || null, force: !!r.force, started: !!r.started,
  current: r.current ?? null, nudge: r.nudge || null, nudgeMessage: r.nudgeMessage || null });
const SWITCH_MODES = ['check', 'switch', 'fresh', 'force'];

// A server's limits for a phone on Tailscale: the timeouts checked every second (Node's default is 30 s; requestTimeout
// covers reading the request only, not the held /pair answer), and at most PER_ADDR_HTTP sockets per address.
function limitSockets(server) {
  Object.assign(server, { maxConnections: 64, headersTimeout: 5000, requestTimeout: 10000, keepAliveTimeout: 5000 });
  const perAddr = new Map();
  server.on('connection', (sock) => {
    const a = sock.remoteAddress;
    const n = (perAddr.get(a) || 0) + 1;
    perAddr.set(a, n);
    sock.on('close', () => { const m = (perAddr.get(a) || 1) - 1; if (m > 0) perAddr.set(a, m); else perAddr.delete(a); });
    if (n > PER_ADDR_HTTP) sock.destroy();
  });
  return server;
}

// opts: { dir, getState(), screen({ session, window }) -> Promise<string>, act(req) -> Promise<object>, apk() -> path|null,
//   paneName({ session, window, pane, name }) -> Promise<true>,
//   paneAdd({ session, window, kind, provider?, model? }) -> Promise<'%N'> (AI 칸 추가: the new pane's id), favorite({ key, on }) -> true,
//   aiFlowStatus() -> status, aiFlowModels({ fresh }) -> [{ alias, displayName, clients }], aiFlowLink({ origin }) -> Promise<{ code, url }>,
//   aiFlowUnlink() -> true (AI Flow on the phone, see 'ai-flow' above; each optional),
//   pcUpdate({ restart, open }) -> Promise<{ ok, build }> (PC 업데이트: install the newer build and restart a second later),
//   exists({ paths }) -> Promise<[bool]> (absolute paths, checked by existsPath: still files under the server's home),
//   mrs({ refresh }) -> mrState, usage({ fresh }) -> Promise<{ at, r }>, switchAccount({ session, window, pane, agent, mode }) -> Promise<switch result>,
//   groupMrs({ refresh }) -> Promise<GroupMrs view>, mrPipeline({ ref }) -> Promise<GroupMrs pipeline>, btopServers() -> [{ id, name }] (what btop can run on),
//   btop({ cols, rows, server }) -> pty (btop on that server: onData, onExit, resize, kill), btopTerminal (tests: a Terminal class),
//   files(area) -> Promise<{ files, labels }>, download({ area, file, dest, signal, onBytes }) -> Promise (file into dest),
//   upload({ path, signal }) -> Promise<{ paths }> (that file to the server as a drop),
//   log(line), name (this PC, shown in the app), host (tests: listen here instead of the Tailscale address), port }.
// Events: 'change' (status or devices changed: for 설정), 'paired' (device).
class PhoneLink extends EventEmitter {
  constructor(opts) {
    super();
    this.o = opts;
    this.devices = new Devices(path.join(opts.dir, 'phone-devices.json'));
    this.server = null;
    this.wss = null;
    this.address = null;
    this.error = null;
    this.pairing = null; // { code, until, asked: { name, key, fp, answer(ok) } | null }
    this.install = null; // the 앱 설치 QR's link: { path, file, name, until, left }
    this.recent = new Map(); // address -> { id, at }: the last signed-in socket there (signedIn)
    this.pending = new Map(); // address -> unauthenticated sockets
    this.clients = new Set(); // authenticated sockets
    this.fails = new Map(); // address -> [times]
    this.stateTimer = null;
    this.btop = new BtopStreams({ spawn: (size) => this.o.btop(size), log: opts.log, Terminal: opts.btopTerminal });
    this.xfers = new Map(); // device id -> its file transfer
    this.clipBase = '';
    this.clipN = 0;
    fs.rmSync(path.join(opts.dir, 'phone-xfer'), { recursive: true, force: true }); // left by a run that did not end
  }

  status() {
    return { on: !!this.server, address: this.address, port: this.port(), error: this.error, devices: this.devices.list(),
      connected: [...this.clients].map((ws) => ws.deviceId),
      pairing: this.pairing && this.pairing.until > Date.now() ? { until: this.pairing.until, asked: this.pairing.asked ? { name: this.pairing.asked.name, fp: this.pairing.asked.fp } : null } : null,
      install: this.install && this.install.until > Date.now() ? { until: this.install.until, left: this.install.left } : null };
  }

  port() { return this.server ? this.server.address().port : (this.o.port ?? PORT); }

  // Starts listening when the Tailscale address is there (again: call it when it may have changed). -> status()
  async start() {
    const host = this.o.host || tailscaleAddress();
    if (this.server && host === this.address) return this.status();
    await this.stop();
    if (!host) { this.error = 'notailscale'; this.emit('change'); return this.status(); }
    const server = limitSockets(http.createServer({ connectionsCheckingInterval: 1000 }, (req, res) => this.http(req, res)));
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_IN });
    server.on('upgrade', (req, sock, head) => {
      const addr = req.socket.remoteAddress;
      const all = [...this.pending.values()].reduce((a, b) => a + b, 0);
      if (req.url !== '/ws' || this.limited(addr) || (this.pending.get(addr) || 0) >= PENDING_PER_ADDR || all >= PENDING_ALL) { sock.destroy(); return; }
      wss.handleUpgrade(req, sock, head, (ws) => this.connection(ws, addr));
    });
    try {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(this.port(), host, resolve); });
    } catch (err) {
      this.error = err.code === 'EADDRINUSE' ? 'inuse' : err.code === 'EADDRNOTAVAIL' ? 'notailscale' : err.message;
      this.emit('change');
      return this.status();
    }
    Object.assign(this, { server, wss, address: host, error: null });
    this.o.log(`phone: listening on ${host}:${this.port()}`);
    this.emit('change');
    return this.status();
  }

  // Off at once (server and address cleared first), then waits for the sockets.
  async stop() {
    const { server, wss } = this;
    Object.assign(this, { server: null, wss: null, address: null, install: null });
    this.btop.stopAll();
    for (const id of [...this.xfers.keys()]) this.xferStop(id);
    for (const ws of this.clients) ws.terminate();
    this.clients.clear();
    if (wss) wss.close();
    if (server) await new Promise((r) => server.close(() => r()));
  }

  // An address with a signed-in socket of a still paired device open now, or open within RECENT_MS (/app.apk serves only
  // those). The grace: the app's updater may start from the last state it got while its socket is still reconnecting
  // (back from the lock screen), and it tries a version only once per run.
  signedIn(addr) {
    if ([...this.clients].some((ws) => ws.addr === addr && this.alive(ws))) return true;
    const r = this.recent.get(addr);
    return !!r && Date.now() - r.at < RECENT_MS && !!this.devices.find(r.id);
  }

  // A new QR code's content; the previous code is void.
  startPairing() {
    if (!this.server) throw new Error('폰 연결이 켜져 있지 않습니다');
    const code = crypto.randomBytes(18).toString('base64url');
    this.pairing = { code, until: Date.now() + PAIR_MS };
    this.emit('change');
    return { v: PROTOCOL, pc: this.devices.pc, name: safeName(this.o.name), host: this.address, port: this.port(), code, pk: this.devices.pcPublic };
  }

  cancelPairing() {
    if (this.pairing && this.pairing.asked) this.pairing.asked.answer(false);
    this.pairing = null;
    this.emit('change');
  }

  // 앱 설치 QR: a link a new phone's browser downloads the APK from (apk()), without the app or pairing. The previous
  // link is void. -> { url, name, until, left }
  startInstall() {
    if (!this.server) throw new Error('폰 연결이 켜져 있지 않습니다');
    const file = this.o.apk && this.o.apk();
    if (!file || !fs.existsSync(file)) throw new Error('PC에 받아 둔 앱 설치 파일이 없습니다');
    const name = path.basename(file);
    const p = `/install/${crypto.randomBytes(16).toString('base64url')}/${encodeURIComponent(name)}`;
    this.install = { path: p, file, name, until: Date.now() + INSTALL_MS, left: INSTALL_USES };
    this.o.log(`phone: install link for ${name}: ${INSTALL_USES} downloads within ${INSTALL_MS / 60000} min`);
    this.emit('change');
    return { url: `http://${this.address}:${this.port()}${p}`, name, until: this.install.until, left: INSTALL_USES };
  }

  cancelInstall() {
    if (!this.install) return;
    this.install = null;
    this.emit('change');
  }

  // The install link a request path names, while it is good; else null (no link, expired, used up, another path).
  installFor(url) {
    const it = this.install;
    if (!it) return null;
    if (it.until <= Date.now()) { this.install = null; this.emit('change'); return null; }
    const got = Buffer.from(String(url));
    const want = Buffer.from(it.path);
    return got.length === want.length && crypto.timingSafeEqual(got, want) ? it : null;
  }

  // The person at the PC said yes or no to the phone asking (status().pairing.asked).
  answerPairing(ok) {
    const asked = this.pairing && this.pairing.asked;
    if (!asked) return false;
    asked.answer(!!ok);
    return true;
  }

  removeDevice(id) {
    const ok = this.devices.remove(id);
    // At once: a socket closing gracefully still delivers messages for a while.
    for (const ws of this.clients) if (ws.deviceId === id) { this.clients.delete(ws); ws.terminate(); }
    for (const [a, r] of this.recent) if (r.id === id) this.recent.delete(a);
    this.btop.stop(id);
    this.xferStop(id);
    this.emit('change');
    return ok;
  }

  limited(addr) {
    const now = Date.now();
    const list = (this.fails.get(addr) || []).filter((t) => now - t < 60000);
    if (list.length) this.fails.set(addr, list); else this.fails.delete(addr);
    return list.length >= FAIL_LIMIT;
  }

  failed(addr) { this.fails.set(addr, [...(this.fails.get(addr) || []), Date.now()]); }

  http(req, res) {
    const addr = req.socket.remoteAddress;
    const json = (code, body) => { if (res.headersSent) return; res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === '/ping') return json(200, { app: 'work-all', v: PROTOCOL });
    if (req.method === 'GET' && req.url === '/app.apk') {
      if (!this.signedIn(addr)) return json(404, { error: 'notfound' }); // the same answer as a wrong path
      const f = this.o.apk && this.o.apk();
      if (!f || !fs.existsSync(f)) return json(404, { error: 'noapk' });
      res.writeHead(200, { 'content-type': 'application/vnd.android.package-archive', 'content-disposition': 'attachment; filename="work-all.apk"' });
      return pipeline(fs.createReadStream(f), res, () => {});
    }
    if (req.method === 'GET' && req.url.startsWith('/install/')) {
      const it = this.installFor(req.url);
      let fd = null;
      try { if (it) fd = fs.openSync(it.file, 'r'); } catch { /* gone: a newer APK replaced it */ }
      if (fd === null) return json(404, { error: 'notfound' });
      const size = fs.fstatSync(fd).size;
      it.left -= 1;
      if (!it.left) this.install = null;
      this.o.log(`phone: install download ${INSTALL_USES - it.left}/${INSTALL_USES} of ${it.name} to ${addr}`);
      this.emit('change');
      res.writeHead(200, { 'content-type': 'application/vnd.android.package-archive', 'content-length': size, 'cache-control': 'no-store',
        'content-disposition': `attachment; filename="${it.name}"` });
      return pipeline(fs.createReadStream(it.file, { fd }), res, () => {});
    }
    if (req.method === 'POST' && req.url === '/pair') {
      if (this.limited(addr)) return json(429, { error: 'wait' });
      this.failed(addr); // every attempt counts, a right one too: five a minute is plenty for a person
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (d) => { body += d; if (body.length > MAX_BODY) req.destroy(); });
      req.on('end', () => {
        try { this.pair(body, json); } catch (err) { this.o.log(`phone: pair: ${err.message}`); json(400, { error: 'bad' }); }
      });
      return undefined;
    }
    return json(404, { error: 'notfound' });
  }

  pair(body, json) {
    let r = null;
    try { r = JSON.parse(body); } catch { /* below */ }
    const p = this.pairing;
    const fresh = p && p.until > Date.now() && !p.asked;
    const got = Buffer.from(r && typeof r.code === 'string' ? r.code : '', 'utf8');
    const want = Buffer.from(p ? p.code : '', 'utf8');
    if (!fresh || got.length !== want.length || !crypto.timingSafeEqual(got, want)) return json(403, { error: fresh ? 'badcode' : 'nopairing' });
    if (!parseKey(r.key)) return json(400, { error: 'badkey' });
    // The code is used up now; the person at the PC decides.
    const name = safeName(r.name);
    const fp = fingerprint(r.key);
    const timer = setTimeout(() => answer(false, 'timeout'), ASK_MS);
    const answer = (ok, why = 'denied') => {
      clearTimeout(timer);
      if (this.pairing === p) this.pairing = null;
      this.emit('change');
      if (!ok) return json(403, { error: why });
      let dev;
      try { dev = this.devices.add(name, r.key); } catch { return json(409, { error: 'toomany' }); }
      this.o.log(`phone: paired ${dev.name} (${dev.id})`);
      this.emit('paired', { id: dev.id, name: dev.name });
      this.emit('change');
      return json(200, { id: dev.id, pc: this.devices.pc });
    };
    p.asked = { name, key: r.key, fp, answer };
    this.emit('pair-request', { name, fp });
    this.emit('change');
    return undefined;
  }

  connection(ws, addr) {
    this.pending.set(addr, (this.pending.get(addr) || 0) + 1);
    let counted = true;
    const uncount = () => {
      if (!counted) return;
      counted = false;
      const n = (this.pending.get(addr) || 1) - 1;
      if (n > 0) this.pending.set(addr, n); else this.pending.delete(addr);
    };
    ws.on('close', uncount);
    ws.on('error', () => {});
    const nonce = crypto.randomBytes(18).toString('base64url');
    const pc = this.devices.pc;
    const host = this.address;
    const port = this.port();
    const timer = setTimeout(() => { this.failed(addr); ws.terminate(); }, AUTH_MS);
    ws.send(JSON.stringify({ t: 'hello', v: PROTOCOL, pc, nonce, psig: this.devices.signAsPc(helloText(pc, host, port, nonce)) }));
    ws.once('message', (raw, binary) => {
      clearTimeout(timer);
      try {
        let m = null;
        try { m = binary || raw.length > MAX_MSG ? null : JSON.parse(String(raw)); } catch { /* below */ }
        const dev = m && m.t === 'auth' && typeof m.id === 'string' ? this.devices.find(m.id) : null;
        if (!dev || !verify(dev.key, authText(pc, host, port, nonce), m.sig)) { this.failed(addr); ws.terminate(); return; }
        uncount();
        Object.assign(ws, { deviceId: dev.id, addr, isAlive: true, inflight: { act: 0, screen: 0, history: 0, switch: 0, usage: 0, 'group-mrs': 0, 'mr-pipeline': 0, files: 0, summary: 0, pending: 0 }, bucket: { at: Date.now(), n: 0 } });
        this.clients.add(ws);
        this.recent.set(addr, { id: dev.id, at: Date.now() });
        this.devices.touch(dev.id);
        this.o.log(`phone: ${dev.name} connected`);
        this.emit('change');
        ws.on('pong', () => { ws.isAlive = true; });
        ws.on('message', (data, binary) => this.message(ws, data, binary));
        ws.on('close', () => { this.clients.delete(ws); this.recent.set(addr, { id: dev.id, at: Date.now() }); this.btop.stop(dev.id, ws.btopSink); this.xferStop(dev.id, ws); this.emit('change'); });
        this.sendState(ws);
      } catch (err) {
        this.o.log(`phone: connection: ${err.message}`);
        ws.terminate();
      }
    });
  }

  // Still allowed to act: the socket is a client and its device is still paired (removal drops it at once).
  alive(ws) { return this.clients.has(ws) && (this.sshClient === ws || !!this.devices.find(ws.deviceId)); }

  // The mobile SSH gateway has already authenticated this stream as the account running this process.
  attachSshClient(ws) {
    if (this.server || this.sshClient) throw new Error('SSH client requires its own phone link');
    this.sshClient = ws;
    Object.assign(ws, { deviceId: 'ssh', inflight: {}, bucket: { at: Date.now(), n: 0 } });
    this.clients.add(ws);
    ws.on('message', (data, binary) => this.message(ws, data, binary));
    ws.once('close', () => {
      this.clients.delete(ws);
      this.sshClient = null;
      clearTimeout(this.stateTimer);
      this.btop.stopAll();
      this.xferStop(ws.deviceId, ws);
    });
  }

  async message(ws, raw, binary) {
    if (!this.alive(ws)) { ws.terminate(); return; }
    if (binary) { this.upChunk(ws, raw); return; }
    if (raw.length > MAX_MSG) return;
    let m = null;
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (!m || m.t !== 'req') return;
    const reply = (ok, x) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'res', id: m.id, ok, ...(ok ? { data: x } : { error: x }) }));
    const now = Date.now();
    if (now - ws.bucket.at >= 1000) ws.bucket = { at: now, n: 0 };
    if (++ws.bucket.n > RATE) return reply(false, 'busy');
    const kind = ['act', 'screen', 'history', 'switch', 'usage', 'group-mrs', 'mr-pipeline', 'files', 'summary', 'pending',
      'ai-flow-models', 'ai-flow-link'].includes(m.op) ? m.op : null;
    if (kind && (ws.inflight[kind] || 0) >= (kind === 'screen' ? 2 : 1)) return reply(false, 'busy');
    if (kind) ws.inflight[kind] = (ws.inflight[kind] || 0) + 1;
    try {
      if (m.op === 'state') return reply(true, await this.o.getState());
      if (m.op === 'screen') {
        const text = await this.o.screen({ session: String(m.session || ''), window: Number(m.window), pane: typeof m.pane === 'string' ? m.pane : null });
        if (typeof m.since !== 'string') return reply(true, text); // an app before trimScreen
        // An open choice menu goes as buttons (menu), not as terminal text: the screen is cut where its block starts.
        const found = menuOf(text);
        const menu = found && { title: found.title, question: found.question, options: found.options, multi: found.multi };
        const base = found ? String(text).split('\n').slice(0, found.start).join('\n') : text;
        const t = m.view === 'talk' ? talkScreen(trimScreen(base)) : trimScreen(base);
        const h = screenHash(menu ? t + '\n' + JSON.stringify(menu) : t);
        return reply(true, h === m.since ? { h, same: true } : { h, text: t, menu });
      }
      if (m.op === 'history') {
        if (!this.o.history) return reply(false, 'unknown');
        const r = await this.o.history({ session: String(m.session || ''), window: Number(m.window), pane: typeof m.pane === 'string' ? m.pane : null,
          before: Number.isInteger(m.before) && m.before >= 0 ? m.before : null });
        if (r.none) return reply(true, { none: true });
        const h = screenHash(JSON.stringify(r));
        return reply(true, h === m.since ? { h, same: true } : { h, ...r });
      }
      if (m.op === 'pending') {
        if (!this.o.pending) return reply(false, 'unknown');
        const items = await this.o.pending();
        const h = screenHash(JSON.stringify(items));
        return reply(true, h === m.since ? { h, same: true } : { h, items });
      }
      if (m.op === 'summary') {
        if (!this.o.summary) return reply(false, 'unknown');
        return reply(true, summaryView(await this.o.summary({ session: String(m.session || ''), window: Number(m.window),
          pane: typeof m.pane === 'string' ? m.pane : null, fresh: m.fresh === true })));
      }
      if (m.op === 'pane-add') {
        if (!this.o.paneAdd) return reply(false, 'unknown');
        if (!this.alive(ws)) { ws.terminate(); return undefined; }
        if (ws.paneAdding) throw new Error('칸을 만드는 중입니다');
        ws.paneAdding = true;
        try {
          return reply(true, { pane: await this.o.paneAdd({ session: String(m.session || ''), window: Number(m.window),
            kind: ['claude', 'codex', 'shell'].includes(m.kind) ? m.kind : '', ...aiFlowPick(m) }) });
        } finally { ws.paneAdding = false; }
      }
      if (m.op === 'chat-start') {
        if (!this.o.chatStart) return reply(false, 'unknown');
        if (!this.alive(ws)) { ws.terminate(); return undefined; }
        if (ws.chatStarting) throw new Error('새 대화를 시작하는 중입니다');
        ws.chatStarting = true;
        try {
          return reply(true, await this.o.chatStart({ kind: ['claude', 'codex'].includes(m.kind) ? m.kind : '',
            ...(typeof m.name === 'string' ? { name: m.name.slice(0, 200) } : { key: typeof m.key === 'string' ? m.key : '' }), ...aiFlowPick(m) }));
        } finally { ws.chatStarting = false; }
      }
      if (m.op === 'ai-flow') {
        if (!this.o.aiFlowStatus) return reply(false, 'unknown');
        return reply(true, aiFlowStatusView(await this.o.aiFlowStatus()));
      }
      if (m.op === 'ai-flow-models') {
        if (!this.o.aiFlowModels) return reply(false, 'unknown');
        return reply(true, aiFlowModelsView(await this.o.aiFlowModels({ fresh: m.fresh === true })));
      }
      if (m.op === 'ai-flow-link') {
        if (!this.o.aiFlowLink) return reply(false, 'unknown');
        if (!this.alive(ws)) { ws.terminate(); return undefined; }
        const r = await this.o.aiFlowLink({ origin: typeof m.origin === 'string' ? m.origin.slice(0, 2048) : '' });
        return reply(true, { code: String(r.code || ''), url: String(r.url || ''), warning: r.warning ? String(r.warning) : null });
      }
      if (m.op === 'ai-flow-unlink') {
        if (!this.o.aiFlowUnlink) return reply(false, 'unknown');
        if (!this.alive(ws)) { ws.terminate(); return undefined; }
        return reply(true, (await this.o.aiFlowUnlink()) === true);
      }
      if (m.op === 'pane-name') {
        if (!this.o.paneName) return reply(false, 'unknown');
        if (!this.alive(ws)) { ws.terminate(); return undefined; }
        return reply(true, await this.o.paneName({ session: String(m.session || ''), window: Number(m.window),
          pane: typeof m.pane === 'string' ? m.pane : '', name: typeof m.name === 'string' ? m.name : '' }));
      }
      if (m.op === 'pc-update') {
        if (!this.o.pcUpdate) return reply(false, 'unknown');
        if (!this.alive(ws)) { ws.terminate(); return undefined; }
        if (ws.pcUpdating) throw new Error(PC_UPDATE_BUSY);
        ws.pcUpdating = true;
        try {
          return reply(true, await this.o.pcUpdate({ restart: m.restart === true,
            open: Array.isArray(m.open) ? m.open.filter((x) => typeof x === 'string').slice(0, 20) : [] }));
        } finally { ws.pcUpdating = false; }
      }
      if (m.op === 'favorite') {
        if (!this.o.favorite) return reply(false, 'unknown');
        if (!this.alive(ws)) { ws.terminate(); return undefined; }
        return reply(true, await this.o.favorite({ key: typeof m.key === 'string' ? m.key : '', on: m.on === true }));
      }
      if (m.op === 'exists') {
        if (!this.o.exists) return reply(false, 'unknown');
        if (!this.alive(ws)) { ws.terminate(); return undefined; }
        const asked = (Array.isArray(m.paths) ? m.paths : []).slice(0, 10).map(existsPath);
        const valid = asked.filter(Boolean);
        const found = valid.length ? await this.o.exists({ paths: valid }) : [];
        let i = 0;
        return reply(true, asked.map((p) => (p ? found[i++] === true : false)));
      }
      if (m.op === 'order') {
        if (!this.o.order) return reply(false, 'unknown');
        if (!this.alive(ws)) { ws.terminate(); return undefined; }
        return reply(true, await this.o.order({ keys: Array.isArray(m.keys) ? m.keys.filter((k) => typeof k === 'string').slice(0, 2000) : [] }));
      }
      if (m.op === 'act') {
        if (!this.alive(ws)) { ws.terminate(); return undefined; }
        return reply(true, await this.o.act(m.req && typeof m.req === 'object' ? m.req : {}));
      }
      if (m.op === 'mrs') {
        if (!this.o.mrs) return reply(false, 'unknown');
        return reply(true, mrView(await this.o.mrs({ refresh: m.refresh === true })));
      }
      if (m.op === 'usage') {
        if (!this.o.usage) return reply(false, 'unknown');
        return reply(true, usageView(await this.o.usage({ fresh: m.fresh === true })));
      }
      if (m.op === 'group-mrs') {
        if (!this.o.groupMrs) return reply(false, 'unknown');
        const v = groupMrsView(await this.o.groupMrs({ refresh: m.refresh === true }));
        const h = screenHash(JSON.stringify(v));
        return reply(true, h === m.since ? { h, same: true } : { h, ...v });
      }
      if (m.op === 'mr-pipeline') {
        if (!this.o.mrPipeline) return reply(false, 'unknown');
        return reply(true, mrPipelineView(await this.o.mrPipeline({ ref: typeof m.ref === 'string' ? m.ref.slice(0, 200) : '' })));
      }
      if (m.op === 'btop-servers') return reply(true, { servers: this.btopServers() });
      if (m.op === 'btop') {
        if (!this.o.btop) return reply(false, 'unknown');
        const server = m.server === undefined || m.server === null ? 'main' : String(m.server);
        if (!this.btopServers().some((x) => x.id === server)) return reply(false, '그 서버를 찾지 못했습니다. 모니터 설정에서 다시 골라 주세요');
        // Frames go as binary messages, zlib-deflated JSON: btop at 100 ms changes most rows each time (about 25 KB a
        // frame at 120x40 as JSON, a tenth of that deflated).
        if (!ws.btopSink) ws.btopSink = { send: (text) => ws.readyState === 1 && ws.send(zlib.deflateSync(text)), backlog: () => ws.bufferedAmount };
        return reply(true, this.btop.start(ws.deviceId, ws.btopSink, { cols: m.cols, rows: m.rows }, { slot: m.slot, server }));
      }
      if (m.op === 'btop-stop') {
        if (m.slot !== undefined && m.slot !== 0 && m.slot !== 1) return reply(true, { stopped: false });
        return reply(true, { stopped: this.btop.stop(ws.deviceId, ws.btopSink || {}, m.slot,
          typeof m.server === 'string' ? m.server : undefined) });
      }
      if (m.op === 'switch') {
        if (!this.o.switchAccount) return reply(false, 'unknown');
        if (!this.alive(ws)) { ws.terminate(); return undefined; }
        const mode = SWITCH_MODES.includes(m.mode) ? m.mode : 'check';
        return reply(true, switchView(await this.o.switchAccount({ session: String(m.session || ''), window: Number(m.window),
          pane: typeof m.pane === 'string' ? m.pane : null, agent: String(m.agent || ''), mode })));
      }
      if (m.op === 'files') {
        if (!this.o.files) return reply(false, 'unknown');
        const area = files.AREAS.includes(m.area) ? m.area : 'outbox';
        const r = await this.o.files(area);
        return reply(true, { area, labels: r.labels || {}, files: (r.files || []).map((f) => ({ name: String(f.name), size: Number(f.size) || 0,
          mtime: Number(f.mtime) || 0, owner: String(f.owner || ''), dir: !!f.dir })) });
      }
      if (m.op === 'upload') {
        if (!this.o.upload) return reply(false, 'unknown');
        return reply(true, this.upStart(ws, m));
      }
      if (m.op === 'download') {
        if (!this.o.files || !this.o.download) return reply(false, 'unknown');
        const { x, area, f } = await this.downStart(ws, m);
        reply(true, { name: f.name, size: f.size, mtime: f.mtime });
        this.downRun(x, area, f);
        return undefined;
      }
      if (m.op === 'xfer-cancel') return reply(true, { canceled: this.xferStop(ws.deviceId, ws) });
      return reply(false, 'unknown');
    } catch (err) {
      return reply(false, String((err && err.message) || err));
    } finally {
      if (kind) ws.inflight[kind]--;
    }
  }

  // The servers btop may run on (main.js btopChoices): id and label only. Without the handler (a PC before it): main.
  btopServers() {
    let list = [];
    try { list = this.o.btopServers ? this.o.btopServers() : [{ id: 'main', name: 'main' }]; } catch (err) { this.o.log(`phone: btop servers: ${err.message}`); }
    return (Array.isArray(list) ? list : []).filter((x) => x && typeof x.id === 'string')
      .map((x) => ({ id: x.id, label: String(x.name || x.label || x.id) })).slice(0, 100);
  }

  // ---- 파일: one transfer per device (see the top) ----

  push(ws, x) { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'xfer', ...x })); }

  xferDir() {
    const d = path.join(this.o.dir, 'phone-xfer', crypto.randomBytes(9).toString('hex'));
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    return d;
  }

  // A photo's name on the server, as a pasted screenshot's; a second one in the same second gets -2, -3, ...
  clip(ext) {
    const base = files.clipName(new Date(), '');
    this.clipN = base === this.clipBase ? this.clipN + 1 : 1;
    this.clipBase = base;
    return base + (this.clipN > 1 ? `-${this.clipN}` : '') + ext;
  }

  // 'upload': checks what the phone says it sends and opens the temp file its chunks go to. -> { chunk, name }
  upStart(ws, m) {
    if (this.xfers.has(ws.deviceId)) throw new Error(BUSY_XFER);
    const kind = m.kind === 'image' || m.kind === 'file' ? m.kind : null;
    const name = xferName(m.name);
    if (!kind || !name) throw new Error('파일 이름이 올바르지 않습니다');
    const cap = kind === 'image' ? MAX_IMAGE : MAX_FILE;
    if (!Number.isSafeInteger(m.size) || m.size < 1) throw new Error('빈 파일은 보낼 수 없습니다');
    if (m.size > cap) throw new Error(`${kind === 'image' ? '사진은' : '파일은'} ${cap / MB} MB까지 보낼 수 있습니다`);
    if (typeof m.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.sha256)) throw new Error('파일 확인값(sha256)이 없습니다');
    const ext = path.extname(name).toLowerCase();
    if (kind === 'image' && !files.IMAGE_EXT.includes(ext)) throw new Error('사진 파일이 아닙니다');
    const final = kind === 'image' ? this.clip(ext) : name;
    const tmp = this.xferDir();
    const file = path.join(tmp, final);
    let fd;
    try { fd = fs.openSync(file, 'wx', 0o600); } catch (err) { fs.rmSync(tmp, { recursive: true, force: true }); throw err; }
    this.xfers.set(ws.deviceId, { ws, dev: ws.deviceId, way: 'up', stage: 'recv', tmp, file, fd, size: m.size, sha: m.sha256,
      hash: crypto.createHash('sha256'), got: 0, acked: 0, ctrl: new AbortController() });
    return { chunk: XFER_CHUNK, name: final };
  }

  // A binary message: the next chunk of the device's upload (ignored without one, e.g. after a cancel).
  upChunk(ws, data) {
    const x = this.xfers.get(ws.deviceId);
    if (!x || x.ws !== ws || x.way !== 'up' || x.stage !== 'recv' || !Buffer.isBuffer(data)) return;
    if (x.got + data.length > x.size) { this.xferFail(x, '보낸 크기가 알린 크기와 다릅니다'); return; }
    try {
      for (let off = 0; off < data.length;) off += fs.writeSync(x.fd, data, off, data.length - off);
    } catch (err) { this.xferFail(x, `PC에 저장하지 못했습니다: ${err.message}`); return; }
    x.hash.update(data);
    x.got += data.length;
    if (x.got === x.size || x.got - x.acked >= ACK_EVERY) {
      x.acked = x.got;
      this.push(ws, { way: 'up', state: 'recv', got: x.got, total: x.size });
    }
    if (x.got === x.size) this.upFinish(x);
  }

  async upFinish(x) {
    fs.closeSync(x.fd);
    x.fd = null;
    if (x.hash.digest('hex') !== x.sha) { this.xferFail(x, '받은 파일이 보낸 것과 다릅니다 (sha256)'); return; }
    x.stage = 'server';
    this.push(x.ws, { way: 'up', state: 'server' });
    try {
      const r = await this.o.upload({ path: x.file, signal: x.ctrl.signal });
      const paths = ((r && r.paths) || []).map(String);
      if (!paths.length) throw new Error('서버로 보내지 못했습니다');
      this.o.log(`phone: uploaded ${paths.join(' ')}`);
      this.push(x.ws, { way: 'up', state: 'done', paths, text: paths.map(shellWord).join(' ') + ' ' });
    } catch (err) {
      this.push(x.ws, { way: 'up', state: 'error', error: x.ctrl.signal.aborted ? '취소됨' : String((err && err.message) || err) });
    } finally {
      this.xferEnd(x);
    }
  }

  // 'download': only a file (not a folder) the area's list has now, not too big. -> { x, area, f }
  async downStart(ws, m) {
    if (this.xfers.has(ws.deviceId)) throw new Error(BUSY_XFER);
    const area = files.AREAS.includes(m.area) ? m.area : 'outbox';
    const x = { ws, dev: ws.deviceId, way: 'down', stage: 'list', tmp: null, ctrl: new AbortController() };
    this.xfers.set(ws.deviceId, x);
    try {
      const name = typeof m.name === 'string' ? m.name : '';
      const f = (((await this.o.files(area)) || {}).files || []).find((e) => e.name === name && !e.dir);
      if (!f) throw new Error('목록에 없는 파일입니다. 목록을 새로 읽어 주세요');
      if (f.size > MAX_DOWN) throw new Error(`${MAX_DOWN / MB} MB보다 큰 파일은 폰으로 받을 수 없습니다`);
      if (x.ctrl.signal.aborted || !this.alive(ws)) throw new Error('취소됨');
      x.tmp = this.xferDir();
      x.stage = 'server';
      return { x, area, f };
    } catch (err) {
      this.xferEnd(x);
      throw err;
    }
  }

  // The file from the server into the temp file (the PC's own download), then to the phone in chunks, as fast as the
  // socket takes them.
  async downRun(x, area, f) {
    const { signal } = x.ctrl;
    const gone = () => signal.aborted || x.ws.readyState !== 1;
    try {
      const dest = path.join(x.tmp, 'file');
      let got = 0;
      let last = 0;
      await this.o.download({ area, file: f, dest, signal, onBytes: (n) => {
        got += n;
        const now = Date.now();
        if (now - last >= 250) { last = now; this.push(x.ws, { way: 'down', state: 'server', got, total: f.size }); }
      } });
      if (gone()) throw new Error('취소됨');
      x.stage = 'send';
      const hash = crypto.createHash('sha256');
      const fh = await fs.promises.open(dest, 'r');
      let sent = 0;
      try {
        const buf = Buffer.alloc(XFER_CHUNK);
        for (;;) {
          while (!gone() && x.ws.bufferedAmount > SEND_WINDOW) await new Promise((r) => setTimeout(r, 20));
          if (gone()) throw new Error('취소됨');
          const { bytesRead } = await fh.read(buf, 0, buf.length, null);
          if (!bytesRead) break;
          const chunk = buf.subarray(0, bytesRead);
          hash.update(chunk);
          x.ws.send(Buffer.concat([DOWN_TAG, chunk]));
          sent += bytesRead;
        }
      } finally {
        await fh.close();
      }
      if (sent !== f.size) throw new Error(`크기가 맞지 않습니다 (서버 ${f.size} B, 보낸 것 ${sent} B)`);
      this.push(x.ws, { way: 'down', state: 'done', name: f.name, size: sent, sha256: hash.digest('hex') });
    } catch (err) {
      this.push(x.ws, { way: 'down', state: 'error', error: signal.aborted ? '취소됨' : String((err && err.message) || err) });
    } finally {
      this.xferEnd(x);
    }
  }

  xferFail(x, error) {
    x.ctrl.abort();
    this.push(x.ws, { way: x.way, state: 'error', error });
    this.xferEnd(x);
  }

  // Closes and removes what the transfer left; the device may start another.
  xferEnd(x) {
    if (x.fd != null) { try { fs.closeSync(x.fd); } catch { /* closed */ } x.fd = null; }
    if (x.tmp) fs.rmSync(x.tmp, { recursive: true, force: true });
    if (this.xfers.get(x.dev) === x) this.xfers.delete(x.dev);
  }

  // Stops the device's transfer (its cancel, its socket closing, its removal, the link stopping; ws: only if it is that
  // socket's). A transfer still being received ends now; one at the server or being sent ends as its step sees the
  // abort. -> whether there was one.
  xferStop(dev, ws) {
    const x = this.xfers.get(dev);
    if (!x || (ws && x.ws !== ws)) return false;
    x.ctrl.abort();
    if (x.stage === 'recv') { this.push(x.ws, { way: 'up', state: 'error', error: '취소됨' }); this.xferEnd(x); }
    return true;
  }

  async sendState(ws) {
    try {
      const state = await this.o.getState();
      const msg = JSON.stringify({ t: 'state', state });
      for (const c of ws ? [ws] : this.clients) if (c.readyState === 1) c.send(msg);
    } catch (err) { this.o.log(`phone: state: ${err.message}`); }
  }

  // Something the phone shows changed: the state goes out at most once a second.
  changed() {
    if (!this.clients.size || this.stateTimer) return;
    this.stateTimer = setTimeout(() => { this.stateTimer = null; this.sendState(); }, 1000);
  }

  alert(a) {
    const msg = JSON.stringify({ t: 'alert', alert: a });
    for (const c of this.clients) if (c.readyState === 1) c.send(msg);
  }

  // Keepalive: a phone that stopped answering is dropped (its app reconnects).
  heartbeat() {
    for (const ws of this.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }
}

// Claude Code's own view scrolled up while a question waits below it: its last line then says this, the menu is off
// the screen, and neither the phone nor 답할 것 can see or answer it (seen 2026-12-07: an AskUserQuestion hidden that way).
const HIDDEN_ASK = 'Waiting for your answer (ctrl+End)';
// The phone's 'screen' capture of tmux target t (a pane id or session:window, checked by the caller): the last 80 lines,
// and when the last line says HIDDEN_ASK, Claude's view is scrolled back to its end (C-End, a scroll key of Claude
// Code; nothing is typed) and the screen read again, so the question shows on the phone that opened the window.
// Prints WA_NOPANE when there is no such pane. In a subshell.
function screenScript(t) {
  const cap = `tmux capture-pane -p -J -t '${t}' -S -80 2>/dev/null`;
  return `(out=$(${cap}) || { echo WA_NOPANE; exit 0; }\n` +
    'last=$(printf \'%s\\n\' "$out" | grep -v \'^[[:space:]]*$\' | tail -n 1)\n' +
    `case "$last" in *'${HIDDEN_ASK}'*) tmux send-keys -t '${t}' C-End && sleep 0.4 && out=$(${cap});; esac\n` +
    'printf \'%s\\n\' "$out")\n';
}

// A project order from the phone made whole. The phone lists only the projects with AI windows, so its keys (known
// ones, each once) take, in their new order, the places those same keys hold in the current order; every other key
// keeps its place (current: the sidebar's order; known keys it lacks after it).
function projectOrder(keys, known, current = []) {
  const ok = new Set(known);
  const base = [];
  for (const k of [...current, ...known]) if (ok.has(k) && !base.includes(k)) base.push(k);
  const mine = [];
  for (const k of keys) if (ok.has(k) && !mine.includes(k)) mine.push(k);
  const moved = new Set(mine);
  let i = 0;
  return base.map((k) => (moved.has(k) ? mine[i++] : k));
}

// A path the phone asks about ('exists'), as it pasted it: one shell word (quoted when it has other characters,
// shellWord), made plain again. Null unless it is absolute, without '..' or control characters: those are no file
// the phone sent.
function existsPath(p) {
  if (typeof p !== 'string' || p.length > 4096) return null;
  let s = p.trim();
  if (s.length > 1 && s.startsWith("'") && s.endsWith("'")) s = s.slice(1, -1).split("'\\''").join("'");
  if (!s.startsWith('/') || /[\x00-\x1f\x7f]/.test(s) || s.split('/').includes('..')) return null;
  return s;
}

// PC 업데이트 from the phone (op 'pc-update'). Pure, so the tests reach main.js's rules without Electron.
// What a restart of this PC's work-all closes, in words for the phone's confirm (main.js autoUpdateOpen's counts),
// only the ones that are open.
function pcUpdateOpen(open = {}) {
  const n = (k) => Number(open[k]) || 0;
  const out = [];
  if (n('local')) out.push('내 PC 터미널');
  if (n('ssh')) out.push(n('ssh') > 1 ? `SSH 탭 ${n('ssh')}개` : 'SSH 탭');
  if (n('rdp')) out.push('원격 데스크톱');
  if (n('transfer')) out.push('파일 전송');
  if (n('deploy')) out.push('배포');
  if (n('unsaved')) out.push('저장 안 한 문서');
  return out;
}
const PC_UPDATE_BUSY = '이미 업데이트하는 중입니다';
// Before anything runs: why not, in words, or null. A deploy or a file transfer refuses it: the person at the phone
// cannot answer the PC's 배포 중지 confirm, and a restart would cut either off. open: what a restart closes now
// (pcUpdateOpen); confirmed: what the phone's confirm named. Anything opened since is refused, with all that is open.
function pcUpdateRefusal({ dev, updating, deploys, transfers = 0, open = [], confirmed = [] }) {
  if (dev) return '개발 실행에서는 업데이트하지 않습니다';
  if (deploys) return '배포 중에는 다시 시작할 수 없습니다';
  if (transfers > 0) return '파일 전송 중에는 다시 시작할 수 없습니다';
  if (updating) return PC_UPDATE_BUSY;
  if (open.some((x) => !confirmed.includes(x))) return `그 사이 열린 것이 있어 다시 시작하지 않았습니다. 닫히는 것: ${open.join(', ')}`;
  return null;
}
// After the install (runUpdate's answer r, or null when the check found nothing newer; selected: boot.js starts that
// build next): why there is no restart, in words, or null to restart.
function pcUpdateFailure(r, selected) {
  if (!r || r.state === 'none') return '새 버전이 없습니다';
  if (r.state !== 'installed') return `설치하지 못했습니다${r.error ? `: ${r.error}` : ''}`;
  if (!selected) return '설치했지만 다시 시작해도 새 버전으로 바뀌지 않습니다';
  return null;
}

module.exports = { existsPath, pcUpdateOpen, pcUpdateRefusal, pcUpdateFailure, projectOrder, HIDDEN_ASK, screenScript, PhoneLink, Devices, xferName, shellWord, XFER_CHUNK, MAX_IMAGE, MAX_FILE, MAX_DOWN, mrView, groupMrsView, mrPipelineView, usageView, aiFlowPick, aiFlowModelsView, aiFlowStatusView, aiFlowCostView, switchView, trimScreen, talkScreen, menuOf, pendingPanes, pendingScript, pendingCaptures, screenMenus, pending, tailscaleAddress, parseKey, verify, fingerprint, authText, helloText, PORT, PAIR_MS, INSTALL_MS, INSTALL_USES, AUTH_PREFIX, PC_PREFIX, PROTOCOL, safeName };
