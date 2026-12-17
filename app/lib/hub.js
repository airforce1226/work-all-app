// Everything behind the window, without Electron: session polling, notify.log watcher and the
// terminals (tmux clients switched with switch-client, plus btop/local). Terminal 'tmux' is the client
// every window shares while the main area is one cell; each further cell of a split area shows its window
// through a client of its own, 'tmux-2', 'tmux-3'..., on grouped sessions (lib/remote.js groupName).
// Events: 'tree' (projects with their tmux windows and worktrees), 'status' ({ ok, error }), 'data' (id, text),
// 'exit' (id, { code, reconnect }), 'notify' (entry), 'compact' ({ sent, reason?, session, window, project, percent, ... }),
// 'context-warning' ({ session, window, pane, project, name, sessionId, used }) once a Claude conversation passes
// CONTEXT_WARN_TOKENS (warnContexts),
// 'log' (a line for the app log). Each tree window carries `agents`: the logins of its claude/codex (lib/agents.js),
// per pane, and `activePane`: the id of its active pane (remote.parseProbe), whose agent the 사용량 cards mark;
// an agent there carries `menu` (true/false) and `menuAt` once its screen was read for a Claude menu (readMenus);
// `awaiting`: { app, at, event, pane, count } while an agent there ended its turn (or asks) and nobody answered it:
// pane and event are those of the one the window stands for (lib/awaiting.js target), null when that cannot be told.
// A Claude's ended turn is left out while its session record says it still works (stopState).
// `waiting` / `done`: the notice text while nobody looked at the window since: `waiting` for a question or an older
// hook's line (응답 대기), `done` for a turn that just ended (Stop: 작업 종료, shown more quietly).
'use strict';
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const os = require('os');
const crypto = require('crypto');
const pty = require('@lydell/node-pty');
const remote = require('./remote');
const platform = require('./platform').current;
const projnames = require('./projnames');
const accounts = require('./accounts');
const { ControlChannel } = require('./control');
const compact = require('./compact');
const agents = require('./agents');
const agentModels = require('./agent-models');
const codex = require('./codex-reply');
const prompts = require('./prompts');
const awaiting = require('./awaiting');

const RECONNECT_MS = 3000;
const SSH_FAILED = 255;          // ssh's own exit code; anything else came from the remote command
const FIRST_POLL_MS = 120000;    // the first probe may run `work all`, which creates every session
const FIND_CLIENT_MS = 20000;
const SCAN_MS = 30000;           // worktrees come and go slowly; panes are polled every pollMs
const COMPACT_RETRY_MS = 3000;   // Claude may still say busy right after its Stop hook
const COMPACT_TRIES = 3;
const COMPACT_WAIT_MS = 2 * 60 * 60 * 1000; // a /compact put off for a busy Claude is dropped after this
const COMPACT_FRESH_MS = 45 * 1000; // ...or when the agent read finds it idle for longer than this (a prompt may be typed)
const AGENTS_MS = 15000;         // logins of the windows' agents: they change only with a new agent
const AGENTS_FAILS = 3;          // reads failed in a row before the logins shown are dropped
const STOP_HOLD_MS = 15000;      // a Claude's ended turn waits at most this long for an agent read made after it
const STOP_STALE_MS = 2000;      // a read sooner after it may still find the record busy from that same turn
const MENUS_MS = 3000;           // the screens of the Claudes not at work are read for a menu at most this often
const MENUS_AGAIN_MS = 15000;    // a screen whose session record did not change is read again after this
const MENUS_MAX = 12;            // screens per read
const MENUS_LINES = 60;          // the last lines of each that leave the server
const MOBILE_STATE_MS = 5000;   // agent and screen reads share this budget after the first pane probe
const CODEX_ACTIVITY_MS = 3000; // the live status changes independently of the agent login records
const CODEX_ACTIVITY_STALE_MS = 3 * CODEX_ACTIVITY_MS;
const CONTEXT_WARN_TOKENS = 210000; // a Claude conversation above this warns once (warnContexts)
const MANUAL_COMPACT_MS = 60 * 1000; // 210k 넘은 세션's compact 처리하기: one /compact a minute per conversation

// One automatic /compact check at a time per Claude: its pane when the hook named it, else its window.
const compactKey = (entry) => (/^%\d+$/.test(String(entry.pane || ''))
  ? `${entry.session}:${entry.window}:${entry.pane}` : `${entry.session}:${entry.window}`);

const isTmuxId = (id) => id === 'tmux' || /^tmux-\d{1,3}$/.test(String(id));

class Hub extends EventEmitter {
  // server: false for the SSH-session user, whose profile is only the update account (maybe not given yet):
  // nothing here runs on it, so it is not checked.
  constructor(profile, { sshPath = 'ssh', wslPath = process.env.WA_WSL || platform.wslPath, pollMs = 3000, localShell,
    autoCompact, compactDelayMs = 2000, server = true, primeMobileState = false, probeConnection, connectTimeout, contextWarnings } = {}) {
    super();
    this.profile = profile;
    this.sshPath = sshPath;
    this.wslPath = wslPath;
    this.pollMs = pollMs;
    this.probeConnection = probeConnection;
    this.connectTimeout = connectTimeout;
    this.pollRunning = false;
    this.pollTimer = null;
    this.retryPoll = false;
    this.localShell = localShell || platform.localShell;
    this.localShellArgs = localShell ? [] : platform.localShellArgs; // a Mac's zsh as a login shell (PATH)
    const L = server ? this.launch(false) : { file: sshPath, args: [] };
    this.control = new ControlChannel(L.file, L.args);
    this.panes = [];          // parseProbe: sessions with their windows
    this.dirs = [];           // parseProjects: folders under ~/project and their repo
    this.root = null;         // ~/project, resolved (parseProjectRoot)
    this.lastScan = 0;
    this.waiting = new Map(); // 'session:window' (or 'session' for old hooks) -> notify body of a question
    this.done = new Map();    // 'session:window' -> notify body of a finished turn (Stop), nobody looked since
    this.agentAt = new Map(); // session -> when an agent there last ended a turn or asked (ms), for the 활동순 order
    // 'session:window' -> Map(key -> { key, pane, app, event, at }): an agent ended its turn ('stop') or asks
    // ('prompt', null: an older hook), and was not answered since (watched or not, unlike `waiting`). key is the pane
    // id the hook named, '' for an older line without it. A key typed into the window clears its active pane's entry
    // (and the unnamed one); the app's own /compact clears the pane it went to.
    this.awaiting = new Map();
    this.terms = new Map();   // id -> { pty }
    this.clients = new Map(); // terminal id ('tmux', 'tmux-2', ...) -> { session, window, id, tty, ready }
    this.tmux = this.client('tmux'); // the first client: shared by every window while the area is one cell
    this.selectGen = 0;       // bumped per selection; polls started before it do not override it
    this.size = { cols: 120, rows: 30 };
    this.ownSize = new Map(); // id -> { cols, rows } for terminals in their own window (btop)
    this.visible = new Set(); // terminal ids shown in the main window's cells
    this.focused = false;
    this.timers = new Set();
    this.opening = new Map(); // worktree dir -> openWorktree in progress
    this.closed = false;
    this.firstPoll = true;
    this.primeMobileState = primeMobileState;
    this.autoCompact = compact.normalizeSettings(autoCompact);
    this.compactDelayMs = compactDelayMs; // lets Claude settle at its prompt after the Stop hook
    this.compacted = new Map();  // Claude session id (or pane id) -> when /compact was typed
    this.compacting = new Set(); // compactKey being checked
    this.compactWaits = new Map(); // pane -> { entry, at, set, sessionId }: over the threshold but busy (retryCompactWaits)
    this.agents = new Map();     // 'session\twindow' -> agent process and model facts (lib/agents.js)
    this.agentModelChoices = new Map(); // terminal id -> latest verified catalog and one-time selection token
    this.agentsAt = 0;           // when the last agents read started
    this.agentsKey = null;       // the windows with claude/codex at that read
    this.agentsSeen = new Map(); // 'session\twindow' -> { claude, codex }: the probe's flags at that read
    this.agentsBusy = false;
    this.agentsFails = 0;        // reads failed in a row
    // pane -> the Claude conversation id already warned above CONTEXT_WARN_TOKENS; main.js passes the one it keeps
    // between app starts, and 'context-warnings' says when it changed.
    this.contextWarnings = contextWarnings instanceof Map ? contextWarnings : new Map();
    this.paneNames = new Map();  // pane -> { at, name }: names set here, kept over an agents read that started before
    // pane -> { on, at, readAt, sig }: a Claude menu on its screen at the last read (on), since when (at), when it was
    // read and the session record's status:statusAt then (sig)
    this.menus = new Map();
    this.menusAt = 0;            // when the last screen read started
    this.menusBusy = false;
    this.codexActivity = new Map(); // pane -> { status, at } from the last recognized Codex composer
    this.codexActivityAt = 0;
    this.codexActivityReading = false;
  }

  start() {
    this.poll();
    if (!this.probeConnection) this.watchNotify();
  }

  // The tmux client behind terminal `id` (made on first use).
  client(id) {
    let c = this.clients.get(id);
    if (!c) { c = { session: null, window: null, id: null, tty: null, ready: null }; this.clients.set(id, c); }
    return c;
  }

  later(fn, ms) {
    const t = setTimeout(() => { this.timers.delete(t); if (!this.closed) fn(); }, ms);
    this.timers.add(t);
  }

  async poll() {
    if (this.closed || this.pollRunning) return;
    clearTimeout(this.pollTimer);
    this.pollRunning = true;
    let connected = false;
    try {
      if (this.probeConnection && (this.firstPoll || !this.control.proc)) {
        const reachable = await this.probeConnection();
        if (this.closed) return;
        if (!reachable) { this.emit('status', { ok: false, error: 'work-server-offline' }); return; }
      }
      await this.refresh();
      if (this.closed) return;
      connected = true;
      this.emit('status', { ok: true });
      if (this.probeConnection && !this.notifyProc) this.watchNotify();
    } catch (err) {
      if (this.closed) return;
      const kind = remote.classifySshError(this.control.stderr);
      this.emit('status', { ok: false, error: kind || 'unreachable', detail: String(err.message || err) });
    } finally {
      this.pollRunning = false;
      if (!this.closed) this.pollTimer = setTimeout(() => this.poll(), this.retryPoll && !connected ? 0 : this.pollMs);
      this.retryPoll = false;
    }
  }

  retryConnection() {
    if (this.pollRunning) { this.retryPoll = true; return; }
    return this.poll();
  }

  // One round trip: panes, the current window of our client and, every SCAN_MS, the project folders.
  async refresh({ scan = false } = {}) {
    const gen = this.selectGen;
    scan = scan || Date.now() - this.lastScan > SCAN_MS;
    let script = remote.probeScript(this.profile, { withWorkAll: this.firstPoll });
    if (this.firstPoll) script += remote.groupCleanupScript(); // groups an earlier run left unattached
    // Follow moves made inside tmux (prefix s, prefix n, kill-session) as well. list-clients, not
    // display-message -c: that one reads the most recently active client's window, whichever -c names.
    if ([...this.clients.values()].some((c) => c.tty)) script += "tmux list-clients -F 'WA_CUR=#{client_tty}=#{session_name}:#{window_index}' 2>/dev/null\n";
    if (scan) script += remote.projectsScript(remote.isLocal(this.profile) ? { links: '/mnt/' } : {}); // local: Windows folder links
    const r = await this.control.run(script, this.firstPoll ? FIRST_POLL_MS : 15000);
    this.firstPoll = false;
    this.panes = remote.parseProbe(r.out);
    if (scan) { this.dirs = remote.parseProjects(r.out); this.root = remote.parseProjectRoot(r.out); this.lastScan = Date.now(); }
    for (const cur of r.out.matchAll(/^WA_CUR=(\/dev\/[A-Za-z0-9/]+)=(\S+):(\d+)$/gm)) {
      const [tid, c] = [...this.clients].find(([, x]) => x.tty === cur[1]) || [];
      // A client on a grouped session shows that session's window: name the project's own session.
      if (!c || !remote.isSafeName(cur[2]) || gen !== this.selectGen) continue;
      c.session = remote.realSession(cur[2]);
      c.window = Number(cur[3]);
      // A group that is not this client's own: tmux put it there (detach-on-destroy off when its session
      // ended, prefix s, prefix ( and )). Back to the project's session, or to its own group, so two cells
      // never share one current window.
      const own = tid !== 'tmux' && c.id && cur[2].endsWith(remote.groupSuffix(c.id));
      if (remote.isGroup(cur[2]) && !own && (tid === 'tmux' || c.id)) {
        try {
          const fix = tid === 'tmux' ? remote.switchCommand(c.tty, c.session, c.window) : remote.groupSwitchScript(c.tty, c.session, c.window, c.id);
          this.control.run(fix).catch(() => {});
        } catch { /* a name outside the safe set: left where it is */ }
      }
    }
    // An extra cell whose project's session is gone (killed): its group would keep the windows alive and
    // hidden. End that client, which removes the group too.
    if (gen === this.selectGen) {
      for (const [tid, c] of [...this.clients]) {
        if (tid === 'tmux' || !this.terms.has(tid) || !c.session || this.panes.some((s) => s.session === c.session)) continue;
        this.kill(tid);
        this.emit('exit', tid, { code: 0, reconnect: false });
      }
    }
    const alive = new Set(this.panes.flatMap((s) => [s.session, ...s.windows.map((w) => `${s.session}:${w.index}`)]));
    for (const k of this.waiting.keys()) if (!alive.has(k)) this.waiting.delete(k);
    for (const k of this.done.keys()) if (!alive.has(k)) this.done.delete(k);
    for (const k of this.agentAt.keys()) if (!alive.has(k)) this.agentAt.delete(k);
    // Gone with its window, or with its agent (no claude/codex in the probe and none in the last login read).
    const withAgent = new Set(this.panes.flatMap((s) => s.windows.filter((w) => w.claude || w.codex || (this.agents.get(`${s.session}\t${w.index}`) || []).length)
      .map((w) => `${s.session}:${w.index}`)));
    for (const k of this.awaiting.keys()) if (!withAgent.has(k)) this.awaiting.delete(k);
    // A named pane the agent read no longer lists (its agent ended, the pane closed), once that read is fresh.
    for (const [k, m] of this.awaiting) {
      const list = this.agents.get(k.replace(/:(\d+)$/, '\t$1'));
      if (!list || !(this.agentsFrom > Math.max(...[...m.values()].map((e) => e.at)))) continue;
      for (const [pk, e] of m) if (e.pane && !list.some((a) => a.pane === e.pane)) m.delete(pk);
      if (!m.size) this.awaiting.delete(k);
    }
    for (const c of this.clients.values()) {
      if (this.isWatching(c.session, c.window)) { this.waiting.delete(`${c.session}:${c.window}`); this.done.delete(`${c.session}:${c.window}`); }
    }
    if (this.primeMobileState) {
      const deadline = Date.now() + MOBILE_STATE_MS;
      await this.readAgents(MOBILE_STATE_MS);
      const remaining = deadline - Date.now();
      if (remaining > 0) await this.readCodexActivity(remaining);
      // The first mobile snapshot already has each pane's agent and actual screen menu. Later polls
      // keep the ordinary cadence, and the initial reads cannot indefinitely hold the connection.
      const candidates = [...this.menuPanes()];
      for (let i = 0; i < candidates.length && !this.closed; i += MENUS_MAX) {
        const timeoutMs = deadline - Date.now();
        if (timeoutMs <= 0) break;
        await this.readMenus({ initial: candidates.slice(i, i + MENUS_MAX), timeoutMs });
      }
      this.primeMobileState = false;
    } else {
      const activity = this.readCodexActivity();
      this.readAgents(); // first: it drops agents that ended before this tree goes out
      this.readMenus();
      if (this.profile.kind === 'server-process') await activity;
      else activity.then((updated) => { if (updated && !this.closed) this.emitTree(); });
    }
    if (this.closed) return;
    this.emitTree();
  }

  // 응답 대기 from the screen: a question form (AskUserQuestion) or a permission prompt may stand there without any
  // hook saying so, while the session record reads idle or waiting. The screens of the Claudes whose record does not
  // say busy (a background shell may run under a question), all in one run on the channel, at most every MENUS_MS:
  // a pane whose record changed since its last read (or never read) at once, the others every MENUS_AGAIN_MS, at
  // most MENUS_MAX of them, the longest unread first; MENUS_LINES lines each. lib/phone.js menuOf tells a menu, as
  // for the phone's 답할 것. A pane that works again or is gone drops out.
  readMenus({ initial = null, timeoutMs = 15000 } = {}) {
    const cands = this.menuPanes();
    for (const p of [...this.menus.keys()]) if (!cands.has(p)) this.menus.delete(p); // before the tree refresh() sends
    const now = Date.now();
    if (!cands.size || this.closed || this.menusBusy || (!initial && now - this.menusAt < MENUS_MS)) return null;
    const stale = (p, sig) => { const m = this.menus.get(p); return !m || m.sig !== sig; };
    const readAt = (p) => (this.menus.get(p) || {}).readAt || 0;
    const due = initial ? initial.filter(([p, sig]) => cands.get(p) === sig)
      : [...cands].filter(([p, sig]) => stale(p, sig) || now - readAt(p) >= MENUS_AGAIN_MS)
        .sort(([a, sa], [b, sb]) => stale(b, sb) - stale(a, sa) || readAt(a) - readAt(b)).slice(0, MENUS_MAX);
    if (!due.length) return null;
    this.menusAt = now;
    this.menusBusy = true;
    const P = require('./phone');
    const nonce = crypto.randomBytes(6).toString('hex');
    return this.control.run(P.pendingScript(due.map(([p]) => p), nonce, MENUS_LINES, { tail: MENUS_LINES }), timeoutMs).then((r) => {
      if (this.closed) return;
      const found = P.screenMenus(r.out, nonce);
      const live = this.menuPanes(); // busy since the read started: its screen is history
      let changed = false;
      for (const [p, sig] of due) {
        const was = this.menus.get(p);
        if (!live.has(p) || !found.has(p)) { if (was) { this.menus.delete(p); changed = true; } continue; }
        const on = found.get(p);
        this.menus.set(p, { on, at: on ? (was && was.on ? was.at : Date.now()) : null, readAt: Date.now(), sig });
        if (!was || was.on !== on) changed = true;
      }
      if (changed) this.emitTree();
    }).catch(() => { /* kept as read last; the next probe tries again */ }).finally(() => { this.menusBusy = false; });
  }

  // The Claude panes whose screen may hold a menu: Map pane -> its record's 'status:statusAt'.
  menuPanes() {
    const out = new Map();
    for (const list of this.agents.values()) {
      for (const a of list) if (a.kind === 'claude' && /^%\d+$/.test(String(a.pane)) && a.status !== 'busy') out.set(a.pane, `${a.status}:${a.statusAt}`);
    }
    return out;
  }

  codexPanes() {
    const panes = new Set();
    for (const list of this.agents.values()) {
      for (const a of list) if (a.kind === 'codex' && /^%\d+$/.test(a.pane)) panes.add(a.pane);
    }
    return panes;
  }

  async readCodexActivity(timeoutMs = CODEX_ACTIVITY_MS) {
    const panes = this.codexPanes();
    const at = Date.now();
    // One unreadable frame or a slow poll should not paint a working pane idle.
    for (const [pane, activity] of this.codexActivity) {
      if (!panes.has(pane) || at - activity.at >= CODEX_ACTIVITY_STALE_MS) this.codexActivity.delete(pane);
    }
    if (!panes.size || this.closed || this.codexActivityReading || at - this.codexActivityAt < CODEX_ACTIVITY_MS) return;
    this.codexActivityAt = at;
    this.codexActivityReading = true;
    try {
      const r = await this.control.run(codex.activityScript([...panes], timeoutMs), timeoutMs);
      if (this.closed) return;
      const live = this.codexPanes();
      let updated = false;
      for (const [pane, status] of codex.parseActivity(r.out) || []) {
        if (!panes.has(pane) || !live.has(pane)) continue;
        this.codexActivity.set(pane, { status, at });
        updated = true;
      }
      return updated;
    } catch {
      // The next poll retries the probe and expires old observations.
    } finally {
      this.codexActivityReading = false;
    }
  }

  // The agents' logins, every AGENTS_MS and as soon as a window starts or ends claude/codex; one read at a
  // time, after the probe on the same channel. A failed read keeps the last result, AGENTS_FAILS in a row
  // clear it. An agent the probe no longer sees (its window's claude/codex flag went off since the read) goes
  // at once; a Codex run through node never sets the flag, so it stays until the next read.
  readAgents(timeoutMs = 15000) {
    const key = this.panes.flatMap((s) => s.windows.filter((w) => w.claude || w.codex)
      .map((w) => `${s.session}:${w.index}:${w.claudePanes}c${w.codexPanes}x`)).join(' ');
    const alive = new Set();
    for (const s of this.panes) {
      for (const w of s.windows) {
        const k = `${s.session}\t${w.index}`;
        alive.add(k);
        const seen = this.agentsSeen.get(k);
        const list = this.agents.get(k);
        if (!seen || !list) continue;
        const keep = list.filter((a) => !(seen[a.kind] && !w[a.kind]));
        if (keep.length !== list.length) this.agents.set(k, keep);
      }
    }
    for (const m of [this.agents, this.agentsSeen]) for (const k of m.keys()) if (!alive.has(k)) m.delete(k); // windows gone
    if (this.closed || this.agentsBusy || (key === this.agentsKey && Date.now() - this.agentsAt < AGENTS_MS)) return null;
    this.agentsKey = key;
    this.agentsAt = Date.now();
    const started = this.agentsAt;
    this.agentsBusy = true;
    const seen = new Map(this.panes.flatMap((s) => s.windows.map((w) => [`${s.session}\t${w.index}`, { claude: w.claude, codex: w.codex }])));
    return this.control.run(agents.SCRIPT, timeoutMs).then((r) => {
      const m = agents.parse(r.out, started);
      if (!m) {
        const cls = agents.errorOf(r.out);
        throw new Error(cls ? `the script stopped on ${cls}` : 'no python3 or tmux did not answer');
      }
      // A name set after this read started (setPaneName) stays: the read may have seen the pane before it.
      for (const list of m.values()) for (const a of list) { const n = this.paneNames.get(a.pane); if (n && n.at >= started) a.name = n.name; }
      for (const [pane, n] of this.paneNames) if (n.at < started) this.paneNames.delete(pane);
      this.agents = m;
      this.agentsFrom = started; // what this.agents shows was read after this
      this.agentsSeen = seen;
      this.agentsFails = 0;
      if (!this.closed) { this.warnContexts(); this.retryCompactWaits(); this.emitTree(); }
    }).catch((err) => {
      if (this.closed) return;
      if (!this.agentsFails) this.emit('log', `agent logins not read: ${err.message || err}`);
      if (++this.agentsFails === AGENTS_FAILS) { this.agents = new Map(); this.emitTree(); }
    }).finally(() => { this.agentsBusy = false; });
  }

  // The logins again at the next probe (an account switch restarts a Claude faster than a probe may notice).
  readAgentsSoon() { this.agentsAt = 0; }

  // After each agent read: a Claude whose conversation (its context, lib/agents.js) holds more than
  // CONTEXT_WARN_TOKENS gets one 'context-warning', whether or not automatic /compact is on and whether or not
  // its window is watched. It stays quiet while the same conversation stays above; compacting below the line or
  // another conversation in the pane rearms it. A pane whose context could not be read keeps what it had.
  warnContexts() {
    const before = JSON.stringify([...this.contextWarnings]);
    const alive = new Set();
    for (const s of this.panes) for (const w of s.windows) {
      for (const a of this.agents.get(`${s.session}\t${w.index}`) || []) {
        if (a.kind !== 'claude') continue;
        alive.add(a.pane);
        const c = a.context;
        if (!c) continue;
        if (c.used <= CONTEXT_WARN_TOKENS) { this.contextWarnings.delete(a.pane); continue; }
        if (this.contextWarnings.get(a.pane) === c.sessionId) continue;
        this.contextWarnings.set(a.pane, c.sessionId);
        const pr = (this.tree || []).find((p) => p.session === s.session);
        this.emit('context-warning', { session: s.session, window: w.index, pane: a.pane,
          project: pr ? pr.name : s.session, name: a.name, sessionId: c.sessionId, used: c.used });
      }
    }
    for (const pane of this.contextWarnings.keys()) if (!alive.has(pane)) this.contextWarnings.delete(pane);
    if (JSON.stringify([...this.contextWarnings]) !== before) this.emit('context-warnings', this.contextWarnings);
  }

  emitTree() {
    const tree = remote.buildTree(this.panes, this.dirs, this.root);
    for (const pr of tree) {
      pr.waiting = this.waiting.get(pr.session) || null; // from a hook that does not name the window
      pr.agentAt = this.agentAt.get(pr.session) || 0;
      for (const w of pr.windows) {
        w.waiting = null; // after w.awaiting, below
        w.awaiting = null; // after w.agents, below
        // clients: the terminals whose tmux client is on this window; active: the first one is.
        w.clients = [...this.clients].filter(([tid, c]) => this.terms.has(tid) && c.session === pr.session && c.window === w.index).map(([tid]) => tid);
        w.active = pr.session === this.tmux.session && w.index === this.tmux.window;
        w.agents = (this.agents.get(`${pr.session}\t${w.index}`) || []).map((a) => {
          const activity = a.kind === 'codex' && this.codexActivity.get(a.pane);
          if (activity) return { ...a, status: activity.status, statusAt: activity.at };
          const m = this.menus.get(a.pane);
          return m ? { ...a, menu: m.on, menuAt: m.at } : a;
        });
        w.awaiting = this.awaitingOf(pr.session, w);
        w.waiting = this.waiting.get(`${pr.session}:${w.index}`) || null; // awaitingOf may have let a held notice out
        w.done = this.doneOf(pr.session, w); // after awaitingOf: it drops the Stops of a new turn
        delete w.paths;
      }
    }
    this.tree = tree;
    this.emit('tree', tree);
  }

  // True when the user is looking at this window right now, in any cell (badge and toast are not needed).
  isWatching(session, window) {
    if (!this.focused) return false;
    for (const [tid, c] of this.clients) {
      if (this.visible.has(tid) && c.session === session && (window == null || c.window === window)) return true;
    }
    return false;
  }

  // The program and arguments that reach the work server (ssh, or wsl.exe for a local profile); the caller adds the command.
  launch(tty) { return remote.launch(this.sshPath, this.profile, { tty, wslPath: this.wslPath, connectTimeout: this.connectTimeout }); }

  watchNotify() {
    if (this.closed) return;
    // ssh -T gives no SIGHUP on disconnect: tail would live on until the next write. cat ends on
    // stdin EOF (ssh gone) and takes tail with it.
    const cmd = "sh -c 'tail -n 0 -F ~/.claude/notify.log 2>/dev/null & p=$!; cat >/dev/null; kill $p'";
    const L = this.launch(false);
    const p = spawn(L.file, [...L.args, cmd], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.notifyProc = p;
    let buf = '';
    p.stdin.on('error', () => {});
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const entry = remote.parseNotifyLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (entry) this.onNotify(entry);
      }
    });
    p.on('error', () => {});
    p.on('close', () => { if (this.notifyProc === p) this.later(() => this.watchNotify(), 5000); });
  }

  // One notify.log line. A Claude's ended turn that stopState holds (a background shell or agent may still run)
  // keeps its notice on its awaiting entry: awaitingOf lets it out once the entry shows, and it goes unsent with
  // the entry (a new turn, an answer, a later notice of the same pane).
  onNotify(entry) {
    // A session this server does not have (an agent's test Claude in a tmux server of its own, a project folder
    // without a running session): no window to go to, so no toast, 알림 기록 or phone notice that only says the window is gone.
    // Before the first poll every notice still goes out.
    if (this.tree && !this.tree.some((p) => p.session === entry.session && p.windows.length)) {
      this.emit('log', `notify skipped: no session ${entry.session}`);
      return;
    }
    this.agentAt.set(entry.session, Date.now()); // also when watched: it is the agent's activity, not the user's
    // A handoff to Codex (or why it failed) is news, not a turn to answer: no awaiting entry, no /compact; the
    // new Codex pane shows at the next agent read.
    if (entry.event === 'handoff') {
      this.readAgentsSoon();
      this.notice(entry);
      return;
    }
    if (entry.window != null) this.noteAwaiting(entry);
    const e = entry.window != null && entry.event === 'stop' && entry.app === 'Claude'
      && this.awaiting.get(`${entry.session}:${entry.window}`).get(entry.pane || '');
    if (e && this.stopState(e, { agents: this.agents.get(`${entry.session}\t${entry.window}`) || [] }) !== 'show') e.notice = entry;
    else this.notice(entry);
    this.emitTree();
    if (entry.event === 'stop' && entry.app === 'Claude' && entry.window != null) this.scheduleCompact(entry);
  }

  // A notice goes out: the window's (or session's) waiting mark unless watched, and 'notify' (toast, 알림 기록, phone).
  notice(entry) {
    entry.watching = this.isWatching(entry.session, entry.window);
    if (!entry.watching && entry.event !== 'handoff') {
      const k = entry.window == null ? entry.session : `${entry.session}:${entry.window}`;
      // A turn that ended is 작업 종료, not 응답 대기; it also means an earlier question there was answered.
      if (entry.event === 'stop' && entry.window != null) { this.done.set(k, entry.body); this.waiting.delete(k); }
      else { this.waiting.set(k, entry.body); this.done.delete(k); }
    }
    this.emit('notify', entry);
  }

  // A finished Claude turn: after a moment, type /compact into that window when its context is over the
  // threshold (lib/compact.js decide). One check per window at a time.
  scheduleCompact(entry, attempt = 0) {
    const key = compactKey(entry);
    if (!this.autoCompact.enabled || (attempt === 0 && this.compacting.has(key))) return;
    this.compacting.add(key);
    this.later(() => {
      this.tryCompact(entry, attempt).catch((err) => this.emitCompact(entry, { sent: false, reason: String(err.message || err) }))
        .then((again) => { if (again) this.scheduleCompact(entry, attempt + 1); else this.compacting.delete(key); });
    }, attempt ? COMPACT_RETRY_MS : this.compactDelayMs);
  }

  // Resolves true when it should be asked again (Claude still busy).
  async tryCompact(entry, attempt) {
    const r = await this.control.run(compact.contextScript({ session: entry.session, window: entry.window }), 20000);
    const d = compact.decide({ entry, rows: compact.parse(r.out), settings: this.autoCompact,
      watching: this.isWatching(entry.session, entry.window), last: this.compacted });
    if (!d.send) {
      if (d.retry && attempt + 1 < COMPACT_TRIES) return true;
      if (d.row && d.wait) {
        // at: first put off, for the COMPACT_WAIT_MS cap; set: this check, which found it busy.
        const was = this.compactWaits.get(d.row.pane);
        const sessionId = d.row.sessionId || null;
        const now = Date.now();
        this.compactWaits.set(d.row.pane, { entry: { ...entry, pane: d.row.pane }, set: now, sessionId,
          at: was && was.sessionId === sessionId ? was.at : now });
      } else if (d.row) this.compactWaits.delete(d.row.pane);
      this.emitCompact(entry, { sent: false, reason: d.reason, row: d.row });
      return false;
    }
    this.compactWaits.delete(d.row.pane);
    const s = await this.control.run(compact.sendScript(d.row.pane));
    if (!/WA_SENT/.test(s.out)) {
      this.emitCompact(entry, { sent: false, reason: 'pane changed', row: d.row });
      return false;
    }
    this.compacted.set(d.row.sessionId || d.row.pane, Date.now());
    this.answered(entry.session, entry.window, d.row.pane); // /compact went in: no longer waiting for the user
    this.emitCompact(entry, { sent: true, row: d.row });
    return false;
  }

  // After each agent read: a /compact put off because Claude was busy (a background agent, a long tool run) is
  // tried as a Stop would be: when the read finds that Claude turned idle after the check that found it busy,
  // and only just (COMPACT_FRESH_MS: idle for longer, the person may be typing the next prompt). decide checks
  // the rest again (threshold, watched window, cooldown). Dropped when the pane has no Claude or another
  // conversation, when its idle turn was missed, after COMPACT_WAIT_MS, or when automatic /compact is off.
  retryCompactWaits() {
    if (!this.compactWaits.size) return;
    const claude = new Map();
    for (const list of this.agents.values()) for (const a of list) if (a.kind === 'claude') claude.set(a.pane, a);
    const now = Date.now();
    const readAt = this.agentsFrom || now;
    for (const [pane, w] of this.compactWaits) {
      const a = claude.get(pane);
      const other = a && w.sessionId && a.context && a.context.sessionId && a.context.sessionId !== w.sessionId;
      if (!this.autoCompact.enabled || !a || !a.status || other || now - w.at > COMPACT_WAIT_MS) { this.compactWaits.delete(pane); continue; }
      if (a.status !== 'idle' || a.statusAt == null || a.statusAt < w.set) continue; // still at work, or idle from before
      if (readAt - a.statusAt > COMPACT_FRESH_MS) { this.compactWaits.delete(pane); continue; }
      if (this.compacting.has(compactKey(w.entry))) continue;
      this.compactWaits.delete(pane);
      this.scheduleCompact(w.entry);
    }
  }

  emitCompact(entry, { sent, reason, row }) {
    if (this.closed) return;
    const pr = (this.tree || []).find((p) => p.session === entry.session);
    const r = row || {};
    this.emit('compact', { sent, reason: reason || null, session: entry.session, window: entry.window,
      project: pr ? pr.name : entry.session, pane: r.pane || null, percent: r.percent ?? null, used: r.used ?? null, size: r.size ?? null });
  }

  // Opens (or reuses) terminal `id`: 'tmux', 'tmux-N' (another cell's client), 'btop' or 'local'.
  open(id) {
    if (this.closed || this.terms.has(id)) return;
    let file, args;
    if (id === 'local') {
      file = this.localShell; args = this.localShellArgs;
    } else if (isTmuxId(id)) {
      const c = this.client(id);
      if (!c.session) return; // attaches to the session's current window (selectWindow set it)
      const cid = crypto.randomBytes(8).toString('hex');
      // The first client attaches through the work script like attach.cmd; the others go straight to a
      // grouped session showing their window.
      const cmd = id === 'tmux' ? remote.attachCommand(this.profile, c.session, cid) : remote.attachGroupCommand(c.session, c.window, cid);
      const L = this.launch(true);
      file = L.file; args = [...L.args, cmd];
      c.id = cid;
      c.tty = null;
      c.ready = null;
      this.clientTty(id).catch(() => {}); // start looking now; selectWindow reports a failure
    } else if (id === 'btop') {
      const L = this.launch(true);
      file = L.file; args = [...L.args, remote.btopCommand(this.profile.paths && this.profile.paths.btop)];
    } else {
      throw new Error('unknown terminal ' + id);
    }
    const size = this.ownSize.get(id) || this.size;
    const t = pty.spawn(file, args, {
      name: 'xterm-256color', cols: size.cols, rows: size.rows,
      cwd: id === 'local' ? os.homedir() : undefined, env: id === 'local' ? platform.localShellEnv(process.env) : process.env,
    });
    const term = { pty: t };
    this.terms.set(id, term);
    t.onData((d) => this.emit('data', id, d));
    t.onExit(({ exitCode }) => {
      if (this.terms.get(id) !== term) return;
      this.terms.delete(id);
      if (isTmuxId(id)) { const c = this.client(id); c.id = null; c.tty = null; c.ready = null; }
      // Only a dropped connection reconnects (like attach.cmd). q in btop, exit, prefix d or a killed
      // session close the pane; a click opens it again.
      const reconnect = !this.closed && id !== 'local' && exitCode === SSH_FAILED;
      this.emit('exit', id, { code: exitCode, reconnect });
      // A cell closed meanwhile (kill dropped its client) is not reconnected.
      if (reconnect) this.later(() => { if (!isTmuxId(id) || id === 'tmux' || this.clients.has(id)) this.open(id); }, RECONNECT_MS);
    });
  }

  // tty of the tmux client of terminal `id`. A failed search is not cached, so the next call looks again.
  clientTty(id = 'tmux') {
    const c = this.client(id);
    if (c.tty) return Promise.resolve(c.tty);
    if (!c.id) return Promise.reject(new Error('tmux client is not connected'));
    if (!c.ready) {
      const ready = this.findClient(c, c.id);
      c.ready = ready;
      ready.catch(() => { if (c.ready === ready) c.ready = null; });
    }
    return c.ready;
  }

  // Waits until the tmux client started with WA_ID=cid shows up and records its tty.
  async findClient(c, cid) {
    const deadline = Date.now() + FIND_CLIENT_MS;
    let last = null;
    while (Date.now() < deadline) {
      if (this.closed || c.id !== cid) throw new Error('tmux client closed');
      try {
        const r = await this.control.run(remote.findClientScript(cid), Math.max(1000, deadline - Date.now()));
        const m = /WA_TTY=(\/dev\/[A-Za-z0-9/]+)/.exec(r.out);
        if (m && c.id === cid) { c.tty = m[1]; return m[1]; }
      } catch (err) {
        last = err; // a control channel hiccup: keep trying until the deadline
      }
      await new Promise((res) => setTimeout(res, 250));
    }
    throw new Error('tmux client did not attach' + (last ? ` (${last.message})` : ''));
  }

  // Shows one tmux window in terminal `id` ('tmux', or another cell's 'tmux-N').
  async selectWindow(session, window, id = 'tmux') {
    if (!isTmuxId(id)) throw new Error('not a tmux terminal: ' + id);
    const ses = this.panes.find((x) => x.session === session);
    if (!ses || !ses.windows.some((w) => w.index === window)) throw new Error(`unknown window ${session}:${window}`);
    this.waiting.delete(session);
    this.waiting.delete(`${session}:${window}`);
    this.done.delete(`${session}:${window}`);
    this.selectGen++;
    const c = this.client(id);
    c.session = session;
    c.window = window;
    this.emitTree();
    if (!this.terms.has(id)) {
      if (id === 'tmux') await this.control.run(remote.selectWindowCommand(session, window));
      this.open(id);
      return;
    }
    // switch-client is idempotent, so always send it: the client may sit elsewhere after a failed switch.
    const tty = await this.clientTty(id);
    const r = await this.control.run(id === 'tmux' ? remote.switchCommand(tty, session, window) : remote.groupSwitchScript(tty, session, window, c.id));
    if (r.code !== 0) throw new Error('switch-client failed: ' + r.out.trim());
  }

  // The pane terminal `id` shows: { pane: '%12', panes: count in its window, command: what runs in it }.
  async paneInfo(id = 'tmux') {
    if (!isTmuxId(id)) throw new Error('not a tmux terminal: ' + id);
    const r = await this.control.run(remote.paneInfoCommand(await this.clientTty(id)));
    const m = /WA_PANE=(%\d+) (\d+) ?(.*)/.exec(r.out);
    if (r.code !== 0 || !m) throw new Error('display-message failed: ' + r.out.trim());
    return { pane: m[1], panes: Number(m[2]), command: m[3].trim() };
  }

  // Where the panes of the window terminal `id` shows sit (lib/remote.js parsePaneLayout), read on a held press.
  async paneLayout(id = 'tmux') {
    if (!isTmuxId(id)) throw new Error('not a tmux terminal: ' + id);
    const r = await this.control.run(remote.paneLayoutCommand(await this.clientTty(id)));
    const layout = remote.parsePaneLayout(r.out);
    if (r.code !== 0 || !layout) throw new Error('list-panes failed: ' + r.out.trim());
    return layout;
  }

  async scrollPane(id, window, pane, offset) {
    if (!isTmuxId(id)) throw new Error('not a tmux terminal');
    const command = remote.scrollPaneCommand(await this.clientTty(id), window, pane, offset);
    const r = await this.control.run(command);
    const m = r.code === 0 && /^WA_SCROLL=(\d+) (\d+) ([a-z-]+)$/m.exec(r.out);
    return m ? { history: Number(m[1]), offset: Number(m[2]), mode: m[3] } : null;
  }

  async movePaneDivider(id, window, pane, axis, edge, at, topology) {
    if (!isTmuxId(id)) throw new Error('not a tmux terminal');
    const command = remote.movePaneDividerCommand(await this.clientTty(id), window, pane, axis, edge, at, topology);
    const r = await this.control.run(command);
    return r.code === 0 && /^WA_RESIZED$/m.test(r.out);
  }

  // 요청 기록 of the pane terminal `id` shows: what was asked of its agent and before in its folder (lib/prompts.js).
  async paneHistory(id = 'tmux') {
    const { pane } = await this.paneInfo(id);
    const r = await this.control.run(prompts.historyScript(pane), 30000);
    return prompts.parse(r.out);
  }

  // Splits the pane terminal `id` shows: 'h' left/right, 'v' top/bottom.
  async splitPane(id = 'tmux', dir) {
    if (!isTmuxId(id)) throw new Error('not a tmux terminal: ' + id);
    const r = await this.control.run(remote.splitPaneScript(await this.clientTty(id), dir));
    if (/no space for new pane|pane too small/i.test(r.out)) throw new Error('화면이 너무 작아 더 나눌 수 없습니다');
    if (r.code !== 0) throw new Error('split-window failed: ' + r.out.trim());
  }

  async applyPaneLayout(id, window, layout) {
    if (!isTmuxId(id)) throw new Error('not a tmux terminal: ' + id);
    const r = await this.control.run(remote.selectPaneLayoutCommand(await this.clientTty(id), window, layout));
    if (/^WA_WINDOW_CHANGED$/m.test(r.out)) throw new Error('선택한 창이 바뀌었습니다. 다시 골라 주세요');
    if (/^WA_SINGLE_PANE$/m.test(r.out)) throw new Error('나눈 화면이 없습니다');
    if (r.code !== 0) throw new Error('분할 배치를 바꾸지 못했습니다: ' + r.out.trim());
  }

  // The phone's AI 칸 추가: Claude, Codex or a shell in a new pane of window session:window (remote.agentPaneScript),
  // with the account's config folder configDir (empty: the default). Resolves the new pane's id ('%31').
  async addAgentPane(session, window, kind, configDir) {
    const r = await this.control.run(remote.agentPaneScript(session, window, kind, configDir));
    if (/WA_ERR=gone/.test(r.out)) throw new Error('창이 닫혔습니다');
    if (/WA_ERR=full/.test(r.out)) throw new Error(`한 창에는 칸을 ${remote.MAX_PANES}개까지 둘 수 있습니다`);
    if (/WA_ERR=small/.test(r.out)) throw new Error('창이 너무 작아 더 나눌 수 없습니다');
    const m = /WA_PANE=(%\d+)/.exec(r.out);
    if (!m) throw new Error('칸을 만들지 못했습니다: ' + r.out.trim().slice(0, 200));
    this.readAgentsSoon();
    await this.refresh();
    return m[1];
  }

  // Clears the input box of the agent in pane `pane` of the window terminal `id` shows (renderer.js setupPromptSelect,
  // lib/remote.js clearInputCommand) -> true when sent, false when tmux held the keys back (not the active pane any more,
  // synchronised, copy mode).
  async clearInput(id = 'tmux', pane, n) {
    if (!isTmuxId(id)) throw new Error('not a tmux terminal: ' + id);
    const r = await this.control.run(remote.clearInputCommand(pane, n));
    if (/^WA_SENT$/m.test(r.out)) return true;
    if (/^WA_HELD$/m.test(r.out)) return false;
    throw new Error('send-keys failed: ' + r.out.trim().slice(0, 200));
  }

  async replaceInput(id, pane, n, text) {
    if (!isTmuxId(id)) throw new Error('not a tmux terminal');
    const buffer = 'wa-refine-' + require('crypto').randomBytes(8).toString('hex');
    const command = remote.replaceInputCommand(await this.clientTty(id), pane, n, text, buffer);
    const r = await this.control.run(command);
    if (r.code === 0 && /^WA_SENT$/m.test(r.out)) return true;
    if (r.code === 0 && /^WA_HELD$/m.test(r.out)) return false;
    throw new Error('터미널에 다듬은 질문을 넣지 못했습니다.');
  }

  async agentModelList(id, pane, kind, effortOnly = false) {
    if (!isTmuxId(id)) throw new Error('not a tmux terminal');
    const { session, window } = this.client(id);
    const find = () => this.agents.get(session + '\t' + window)?.find((a) =>
      a.pane === pane && a.kind === kind && (a.provider === 'ai-flow') === effortOnly);
    const agent = find();
    if (!agent || (effortOnly ? !agent.model : !agent.folder)) return null;
    const choice = { at: Date.now(), token: crypto.randomBytes(12).toString('hex'), session, window, pane, kind,
      folder: agent.folder, login: agent.login, effortOnly };
    this.agentModelChoices.set(id, choice);
    const args = effortOnly ? { flowModel: agent.model } : { folder: agent.folder };
    const r = await this.control.run(agentModels.command('catalog', await this.clientTty(id), pane, kind, args));
    const list = r.code === 0 && agentModels.result(r.out);
    const now = find();
    if (this.agentModelChoices.get(id) !== choice) return null;
    const c = this.client(id);
    if (!list?.models.length || !now || now.folder !== choice.folder || now.login !== choice.login ||
      c.session !== session || c.window !== window || (effortOnly && now.model !== args.flowModel)) {
      this.agentModelChoices.delete(id);
      return null;
    }
    const key = (v) => (v || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^claude/, '');
    const label = require('../renderer/common').modelLabel(now.model || '');
    const current = list.models.find((row) => row.id === now.model || key(row.label) === key(label));
    Object.assign(choice, list, { current: current?.id || null, activeModel: now.model });
    return { token: choice.token, models: list.models, current: choice.current, effort: now.effort || null };
  }

  async applyAgentModel(id, token, model, level, changeModel) {
    if (!isTmuxId(id)) throw new Error('not a tmux terminal');
    const choice = this.agentModelChoices.get(id);
    if (!choice?.models || choice.token !== token || Date.now() - choice.at > 120000) return false;
    if (choice.effortOnly && (changeModel || choice.kind !== 'claude')) return false;
    const c = this.client(id);
    if (c.session !== choice.session || c.window !== choice.window) return false;
    const agent = this.agents.get(c.session + '\t' + c.window)?.find((a) =>
      a.pane === choice.pane && a.kind === choice.kind && (a.provider === 'ai-flow') === choice.effortOnly);
    if (!agent || agent.folder !== choice.folder || agent.login !== choice.login || (!changeModel && agent.model !== choice.activeModel)) return false;
    const row = choice.models.find((m) => m.id === model);
    if (!row || (level != null && !row.levels.includes(level)) ||
      (!changeModel && (!level || choice.current !== row.id)) || (level && changeModel && choice.kind === 'claude')) return false;
    this.agentModelChoices.delete(id);
    const args = { stamp: choice.stamp, model: changeModel ? row.id : null, label: row.label, level };
    if (choice.effortOnly) args.flowModel = choice.activeModel;
    const r = await this.control.run(agentModels.command('apply', await this.clientTty(id), choice.pane, choice.kind, args));
    const applied = r.code === 0 && agentModels.result(r.out)?.applied === true;
    if (applied) { this.readAgentsSoon(); this.refresh().catch(() => {}); }
    return applied;
  }

  // Closes pane `pane` if terminal `id` still shows it and its window keeps another pane.
  async killPane(id = 'tmux', pane) {
    const now = await this.paneInfo(id);
    if (now.pane !== pane) throw new Error('선택된 화면이 바뀌었습니다. 다시 눌러 주세요');
    if (now.panes < 2) throw new Error('나눈 화면이 없습니다');
    const r = await this.control.run(remote.killPaneCommand(pane));
    if (/WA_LAST/.test(r.out)) throw new Error('나눈 화면이 없습니다');
    if (r.code !== 0) throw new Error('kill-pane failed: ' + r.out.trim());
  }

  // 210k 넘은 세션 (renderer): the Claude agent of pane `pane` in window `session`:`window`, or an error the page shows.
  claudeAgent(session, window, pane) {
    if (!/^%\d+$/.test(String(pane))) throw new Error('pane id must look like %12');
    const a = (this.agents.get(`${session}\t${window}`) || []).find((x) => x.pane === pane && x.kind === 'claude');
    if (!a) throw new Error('그 Claude 창이 없습니다. 목록을 다시 확인해 주세요');
    return a;
  }

  // compact 처리하기: types /compact into that Claude (compact.sendScript: only while Claude runs there and the pane
  // is not in copy mode), as automatic /compact does only at an idle prompt, read fresh (compact.contextScript): not
  // while it answers (the line would queue behind the turn) nor at a permission or question prompt (its Enter would
  // answer it); once a minute per conversation at most. -> 'sent' | 'busy' | 'waiting' | 'recent' | 'skipped'
  async compactPane(session, window, pane) {
    const a = this.claudeAgent(session, window, pane);
    const key = (a.context && a.context.sessionId) || pane;
    if (Date.now() - (this.compacted.get(key) || 0) < MANUAL_COMPACT_MS) return 'recent';
    const row = compact.parse((await this.control.run(compact.contextScript({ session, window }), 20000)).out).find((x) => x.pane === pane);
    if (!row) return 'skipped';
    if (row.status === 'busy') return 'busy';
    if (row.status != null && row.status !== 'idle') return 'waiting';
    const r = await this.control.run(compact.sendScript(pane), 15000);
    if (!/WA_SENT/.test(r.out)) return 'skipped';
    this.compacted.set(key, Date.now());
    this.answered(session, window, pane);
    this.readAgentsSoon();
    return 'sent';
  }

  // 세션 끝내기: ends that Claude by closing its pane, or its window when the pane is the window's only one.
  // -> 'pane' | 'window'
  async endClaude(session, window, pane) {
    this.claudeAgent(session, window, pane);
    const r = await this.control.run(remote.endPaneScript(pane), 15000);
    const m = /WA_ENDED=(pane|window)/.exec(r.out);
    if (/WA_ERR=(missing|notclaude)/.test(r.out)) throw new Error('그 화면에서 Claude가 이미 끝났습니다. 목록을 다시 확인해 주세요');
    if (!m) throw new Error('창을 닫지 못했습니다: ' + (r.out.trim() || r.code));
    this.readAgentsSoon();
    await this.refresh().catch(() => {});
    return m[1];
  }

  // Makes `pane` the active pane of window `session`:`window`: only a pane the window's agents list (lib/agents.js).
  async selectPane(session, window, pane) {
    if (!/^%\d+$/.test(String(pane))) throw new Error('pane id must look like %12');
    if (!(this.agents.get(`${session}\t${window}`) || []).some((a) => a.pane === pane)) throw new Error(`no agent in pane ${pane} of ${session}:${window}`);
    const r = await this.control.run(remote.selectPaneCommand(pane));
    if (r.code !== 0) throw new Error('select-pane failed: ' + r.out.trim());
  }

  // 이 AI 이름 바꾸기: names agent pane `pane` of window `session`:`window` (one its agents list, as selectPane);
  // an empty name clears it (back to "Claude N"). Shown at once; the next agents read confirms it.
  async setPaneName(session, window, pane, name) {
    const list = this.agents.get(`${session}\t${window}`) || [];
    if (!/^%\d+$/.test(String(pane)) || !list.some((a) => a.pane === pane)) throw new Error('이 AI 칸을 찾지 못했습니다');
    const clean = remote.paneName(name);
    const r = await this.control.run(remote.paneNameCommand(pane, clean), 15000);
    if (r.code !== 0) {
      this.emit('log', `pane name ${pane}: set-option failed: ${r.out.trim()}`); // tmux's words: the log only
      throw new Error('서버에서 이름을 저장하지 못했습니다');
    }
    this.paneNames.set(pane, { at: Date.now(), name: clean || null });
    for (const a of list) if (a.pane === pane) a.name = clean || null;
    this.readAgentsSoon();
    if (!this.closed) this.emitTree();
    return true;
  }

  // Starts Claude, Codex or a shell in a new window of a project (its folder, or one of its worktrees)
  // and shows it in terminal `id`. configDir: the account's config folder ('.claude-2'), empty for the
  // default. Resolves { session, window }.
  async startAgent(projectKey, kind, dir, id = 'tmux', configDir) {
    const { pr, where } = this.agentLocation(projectKey, dir);
    const r = await this.control.run(remote.agentWindowScript(pr.session, pr.main, where, kind, configDir));
    if (/WA_ERR=gone/.test(r.out)) throw new Error(`작업 공간 ${pr.session}이(가) 이미 닫혔습니다`);
    const m = /WA_WIN=(\d+)/.exec(r.out);
    if (!m) throw new Error('new-window failed: ' + r.out.trim());
    return this.showAgentWindow(pr.session, Number(m[1]), id);
  }

  agentLocation(projectKey, dir) {
    const pr = (this.tree || []).find((p) => p.key === projectKey);
    if (!pr) throw new Error('unknown project ' + projectKey);
    // A session with no project folder: the window opens in the session's start folder.
    const where = pr.main ? dir || pr.main : null;
    if (!pr.main && dir) throw new Error('unknown folder ' + dir);
    if (pr.main && where !== pr.main && !pr.worktrees.some((w) => w.dir === where)) throw new Error('unknown folder ' + where);
    return { pr, where };
  }

  async showAgentWindow(session, window, id) {
    await this.refresh();
    await this.selectWindow(session, window, id);
    return { session, window };
  }

  async startAiFlowAgent(projectKey, kind, dir, id, connection, sessionToken, model, modelName) {
    const { pr, where } = this.agentLocation(projectKey, dir);
    return this.openAiFlowWindow(id, connection, sessionToken, {
      session: pr.session, main: pr.main, directory: where, kind, model, modelName,
    });
  }

  // 사용량's AI Flow card on a window at a plain shell: the agent starts in that window's active pane.
  // -> { ok } or { ok: false, busy: '<command>' } (lib/ai-flow.js hereResult).
  async runAiFlowHere(session, window, connection, sessionToken, kind, model, modelName) {
    const flow = require('./ai-flow');
    const L = this.launch(false);
    const script = flow.launchScript({ session, here: window, kind, model, modelName, origin: connection.origin,
      token: sessionToken, profile: flow.profileKey(connection) });
    const out = await require('./registry').runVia({ file: L.file, args: [...L.args, 'sh'] }, script, 30000)
      .catch(() => { throw new Error('작업 서버에서 AI Flow에 연결할 수 없습니다'); });
    const r = flow.hereResult(out);
    if (r.ok) this.readAgentsSoon();
    return r;
  }

  async aiFlowModelSource(id, pane, kind) {
    if (!isTmuxId(id)) throw new Error('not a tmux terminal');
    const c = this.client(id);
    const { session, window } = c;
    const agent = this.agents.get(session + '\t' + window)?.find((a) => a.pane === pane && a.kind === kind && a.provider === 'ai-flow');
    if (!agent) throw new Error('선택한 AI Flow 작업 창을 다시 확인해 주세요');
    const tty = await this.clientTty(id);
    return { session, window, pane, tty };
  }

  async openAiFlowWindow(id, connection, sessionToken, options) {
    const flow = require('./ai-flow');
    const L = this.launch(false);
    const script = flow.launchScript({ ...options, origin: connection.origin, token: sessionToken, profile: flow.profileKey(connection) });
    const out = await require('./registry').runVia({ file: L.file, args: [...L.args, 'sh'] }, script, 25000)
      .catch(() => { throw new Error('작업 서버에서 AI Flow에 연결할 수 없습니다'); });
    const window = flow.windowIndex(out);
    this.readAgentsSoon();
    // id null: no terminal shows it (the phone's 새 대화 on the work server's mobile runtime).
    if (id == null) {
      await this.refresh();
      return { session: options.session, window };
    }
    return this.showAgentWindow(options.session, window, id);
  }

  // The phone's AI 칸 추가 on AI Flow: the agent in a new pane split from the active one of session:window
  // (lib/ai-flow.js launchScript split). Resolves the new pane's id ('%31').
  async addAiFlowPane(session, window, connection, sessionToken, kind, model, modelName) {
    const flow = require('./ai-flow');
    const L = this.launch(false);
    const script = flow.launchScript({ session, split: window, kind, model, modelName, origin: connection.origin,
      token: sessionToken, profile: flow.profileKey(connection) });
    const out = await require('./registry').runVia({ file: L.file, args: [...L.args, 'sh'] }, script, 25000)
      .catch(() => { throw new Error('작업 서버에서 AI Flow에 연결할 수 없습니다'); });
    const pane = flow.paneOf(out);
    this.readAgentsSoon();
    await this.refresh();
    return pane;
  }

  // 프로젝트 추가: a new folder ~/project/<name> with a tmux session of the same name, shown in terminal
  // `id`. Never touches a folder or session that is already there. Resolves { session, window }.
  async addProject(name, id = 'tmux') {
    if (!remote.isProjectName(name)) throw new Error('프로젝트 이름은 영문·숫자로 시작하고 영문·숫자·_·- 64자 이내여야 합니다(-wt- 제외).');
    const r = await this.control.run(remote.newProjectScript(name));
    if (/WA_ERR=exists/.test(r.out)) throw new Error(`이미 있는 이름입니다: ${name} (서버의 프로젝트 폴더나 작업 공간)`);
    const m = /WA_WIN=(\d+)/.exec(r.out);
    if (!m) throw new Error('프로젝트를 만들지 못했습니다: ' + r.out.trim());
    await this.refresh({ scan: true });
    await this.selectWindow(name, Number(m[1]), id);
    return { session: name, window: Number(m[1]) };
  }

  // 삭제…: moves a plain project folder (right under ~/project, no git, no worktrees) to ~/.wa-trash and ends
  // its tmux session. Resolves { trash } (the folder's new path).
  async deleteProject(key) {
    const pr = (this.tree || []).find((p) => p.key === key);
    if (!pr || !pr.main) throw new Error('알 수 없는 프로젝트입니다: ' + key);
    if (pr.git || pr.worktrees.length) throw new Error('git 저장소나 worktree가 있는 프로젝트는 삭제하지 않습니다.');
    if (!pr.deletable || pr.main.split('/').pop() !== key) throw new Error('~/project 바로 아래의 폴더만 삭제할 수 있습니다.');
    const r = await this.control.run(remote.deleteProjectScript(key), 60000);
    if (/WA_ERR=missing/.test(r.out)) throw new Error(`~/project/${key} 폴더가 없거나 심볼릭 링크입니다.`);
    if (/WA_ERR=git/.test(r.out)) throw new Error(`~/project/${key}에 .git이 있어 삭제하지 않았습니다.`);
    if (/WA_ERR=exists/.test(r.out)) throw new Error('휴지통에 같은 이름이 있습니다. 잠시 뒤 다시 하세요.');
    if (/WA_ERR=xdev/.test(r.out)) throw new Error('휴지통이 다른 디스크에 있어 옮기지 않았습니다.');
    const m = /^WA_TRASH=(\/.+)$/m.exec(r.out);
    if (!m) throw new Error('휴지통으로 옮기지 못했습니다: ' + r.out.trim());
    // Its session just ended: the clients on it go now (their pty's exit is then ignored: kill drops the terminal first).
    this.dropClientsOf(key);
    this.setProjectName(key, '').catch(() => {}); // a later folder of that name must not take the old 표시 이름
    await this.refresh({ scan: true }).catch(() => {}); // the folder is moved already; the next poll shows it
    return { trash: m[1] };
  }

  // The app's own clients on `session` end before it changes (as deleteProject does): the next pick opens a
  // fresh one instead of a switch-client through a tty that is gone.
  dropClientsOf(session) {
    for (const [tid, c] of [...this.clients]) {
      if (c.session !== session) continue;
      this.kill(tid);
      if (tid === 'tmux') { c.session = null; c.window = null; }
    }
  }

  // 세션 종료…: ends the tmux session of a list row (its folder, if any, stays). Resolves true.
  async killSession(key) {
    const pr = (this.tree || []).find((p) => p.key === key);
    if (!pr || !pr.windows.length) throw new Error('열린 창이 없습니다: ' + key);
    const script = remote.killSessionScript(pr.session); // throws for a name tmux cannot have
    this.dropClientsOf(pr.session);
    const r = await this.control.run(script, 30000);
    if (/WA_ERR=missing/.test(r.out)) throw new Error('이미 닫혔습니다.');
    if (!/WA_OK/.test(r.out)) throw new Error('닫지 못했습니다: ' + r.out.trim());
    await this.refresh({ scan: true }).catch(() => {});
    return true;
  }

  // 창 이름 변경… / 창 닫기… (the sidebar's window rows): by the window's tmux id, checked to be in `session`.
  async renameWindow(session, id, name) {
    const r = await this.control.run(remote.renameWindowScript(session, id, name), 15000);
    if (/WA_ERR=missing/.test(r.out)) throw new Error('창이 이미 닫혔습니다.');
    if (!/WA_OK/.test(r.out)) throw new Error('창 이름을 바꾸지 못했습니다: ' + r.out.trim());
    await this.refresh().catch(() => {});
    return true;
  }

  async killWindow(session, id) {
    const r = await this.control.run(remote.killWindowScript(session, id), 15000);
    if (/WA_ERR=missing/.test(r.out)) throw new Error('창이 이미 닫혔습니다.');
    if (!/WA_OK/.test(r.out)) throw new Error('창을 닫지 못했습니다: ' + r.out.trim());
    await this.refresh().catch(() => {});
    return true;
  }

  // 세션 이름 변경…: renames a tmux session that has no project folder (a folder's session is named after it,
  // so renaming it would split it off its folder). The new name may not be another row's. Resolves the name.
  async renameSession(key, to) {
    const pr = (this.tree || []).find((p) => p.key === key);
    if (!pr || !pr.windows.length) throw new Error('열린 작업 공간이 없습니다: ' + key);
    if (pr.main) throw new Error('프로젝트는 폴더 이름을 따르므로 여기서 이름을 바꿀 수 없습니다.');
    const name = String(to || '').trim();
    if (!/^[A-Za-z0-9_-]{1,50}$/.test(name)) throw new Error('작업 공간 이름은 영문, 숫자, -, _ 로 50자까지 씁니다.');
    if (name === pr.session) return name;
    if ((this.tree || []).some((p) => p.key === name || p.session === name)) throw new Error(`이미 ${name} 이름이 있습니다.`);
    const script = remote.renameSessionScript(pr.session, name);
    this.dropClientsOf(pr.session);
    const r = await this.control.run(script, 30000);
    if (/WA_ERR=missing/.test(r.out)) throw new Error('작업 공간이 이미 닫혔습니다.');
    if (/WA_ERR=exists/.test(r.out)) throw new Error(`이미 ${name} 작업 공간이 있습니다.`);
    if (!/WA_OK/.test(r.out)) throw new Error('이름을 바꾸지 못했습니다: ' + r.out.trim());
    await this.refresh({ scan: true }).catch(() => {});
    return name;
  }

  // 프로젝트 표시 이름 (lib/projnames.js): the account's map { folder: label } on the work server.
  async projectNames() {
    const r = await this.control.run(projnames.readScript(), 15000);
    return projnames.parseRead(r.out).map;
  }

  // Sets (or with an empty label clears) one project's label; read, change and write back, one change at a time.
  // A names file that cannot be read is left alone (writing would drop every other label). -> the new map.
  setProjectName(key, label) {
    const run = async () => {
      if (!projnames.KEY_RE.test(String(key))) throw new Error('프로젝트 폴더 이름이 올바르지 않습니다: ' + key);
      const read = projnames.parseRead((await this.control.run(projnames.readScript(), 15000)).out);
      if (!read.ok) throw new Error(`서버의 ~/${projnames.FILE}을 읽지 못해 바꾸지 않았습니다. 파일을 고치거나 지운 뒤 다시 하세요.`);
      const map = read.map;
      const clean = projnames.cleanLabel(label);
      if (clean && clean !== key) map[key] = clean;
      else if (key in map) delete map[key];
      else return map; // nothing to change
      const r = await this.control.run(projnames.writeScript(map), 15000);
      if (!/WA_OK/.test(r.out)) throw new Error('표시 이름을 저장하지 못했습니다: ' + r.out.trim());
      return map;
    };
    const next = (this.namesChain || Promise.resolve()).catch(() => {}).then(run);
    this.namesChain = next;
    return next;
  }

  // 설정 > AI agent: a window agent-setup in session claude running setup.sh for `kinds`, shown in terminal
  // `id`. Resolves { session, window }.
  async openAgentSetup(kinds, id = 'tmux') {
    return this.claudeWindow(accounts.agentSetupScript(kinds), id);
  }

  // 재인증: a window login-<folder> in session claude typing the login of one config folder (kind claude or
  // codex, dir '.claude-2' or empty for the default), shown in terminal `id`. Resolves { session, window }.
  async openLogin(kind, dir, id = 'tmux') {
    return this.claudeWindow(accounts.loginWindowScript(kind, dir), id);
  }

  // A second account just registered: its config folder (made, team template, notify hook), then its login.
  // Resolves { session, window, hookFailed }: a failed hook install still opens the login.
  async openNewAccount(kind, dir, id = 'tmux') {
    const r = await this.control.run(accounts.agentFolderScript(kind, dir), 30000);
    if (!/WA_DIR=ok/.test(r.out)) throw new Error('설정 폴더를 만들지 못했습니다: ' + r.out.trim());
    return { ...(await this.openLogin(kind, dir, id)), hookFailed: /WA_HOOK=failed/.test(r.out) };
  }

  async claudeWindow(script, id) {
    const r = await this.control.run(script);
    const m = /WA_WIN=(\d+)/.exec(r.out);
    if (!m) throw new Error('new-window failed: ' + r.out.trim());
    await this.refresh();
    await this.selectWindow('claude', Number(m[1]), id);
    return { session: 'claude', window: Number(m[1]) };
  }

  // Goes to the window already working in a worktree, or opens a shell window there.
  // in terminal `id`. Resolves { session, window }. A second click while the first is running waits for it.
  openWorktree(dir, id = 'tmux') {
    if (!this.opening.has(dir)) {
      const p = this.openWorktreeOnce(dir, id).finally(() => this.opening.delete(dir));
      this.opening.set(dir, p);
    }
    return this.opening.get(dir);
  }

  async openWorktreeOnce(dir, id) {
    const pr = (this.tree || []).find((p) => p.worktrees.some((w) => w.dir === dir));
    if (!pr) throw new Error('unknown worktree ' + dir);
    const wt = pr.worktrees.find((w) => w.dir === dir);
    if (wt.window != null && this.panes.some((s) => s.session === pr.session && s.windows.some((w) => w.index === wt.window))) {
      await this.selectWindow(pr.session, wt.window, id);
      return { session: pr.session, window: wt.window };
    }
    const r = await this.control.run(remote.newWindowScript(pr.session, pr.main, dir, wt.label));
    const m = /WA_WIN=(\d+)/.exec(r.out);
    if (!m) throw new Error('new-window failed: ' + r.out.trim());
    const win = Number(m[1]);
    // The tree links a worktree to its window by the panes' folder, which tmux can read only once the shell
    // runs: refresh until the link shows (about 1 s at most), or the next click would open a second window.
    for (let i = 0; i < 10; i++) {
      await this.refresh();
      const p = (this.tree || []).find((x) => x.session === pr.session);
      if (p && p.worktrees.some((w) => w.dir === dir && w.window === win)) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    await this.selectWindow(pr.session, win, id);
    return { session: pr.session, window: win };
  }

  noteAwaiting(entry) {
    const k = `${entry.session}:${entry.window}`;
    if (!this.awaiting.has(k)) this.awaiting.set(k, new Map());
    const key = entry.pane || '';
    this.awaiting.get(k).set(key, { key, pane: entry.pane || null, app: entry.app, event: entry.event, at: Date.now() });
    if (entry.event === 'stop' && entry.app === 'Claude') this.readAgentsSoon(); // its record status: stopState
  }

  // Claude Code ends a turn (Stop) also while a background shell or agent still runs, and goes on by itself
  // when that ends. So a Claude's 'stop' shows only once an agent read made after it finds the pane's session
  // record (lib/agents.js status) idle or waiting, or finds no record. -> 'show'; 'hide' while the record says
  // it still works (shell, busy, ...) or no read after the Stop came yet (at most STOP_HOLD_MS, and only while
  // the reads work); 'drop' once it went busy after the Stop (a new turn: it ends with a Stop of its own).
  stopState(e, w) {
    if (e.event !== 'stop') return 'show';
    if (e.app === 'Codex') {
      const codexes = (w.agents || []).filter((a) => a.kind === 'codex');
      const pane = e.pane || (codexes.length === 1 ? codexes[0].pane : null);
      const activity = pane && this.codexActivity.get(pane);
      return activity?.status === 'busy' && activity.at > e.at ? 'drop' : 'show';
    }
    if (e.app !== 'Claude') return 'show';
    const panes = awaiting.agentPanes(w);
    const pane = e.pane || (panes.length === 1 ? panes[0] : null);
    const a = pane && (w.agents || []).find((x) => x.pane === pane && x.kind === 'claude');
    if (!a || a.status == null) return 'show';
    if (a.status === 'busy' && a.statusAt != null && a.statusAt > e.at) return 'drop';
    if (this.agentsFrom > e.at + (a.status === 'busy' ? STOP_STALE_MS : 0)) return a.status === 'idle' || a.status === 'waiting' ? 'show' : 'hide';
    if (this.agentsFails || Date.now() - e.at > STOP_HOLD_MS) return 'show';
    this.readAgentsSoon();
    return 'hide';
  }

  // The window's 작업 종료 text for the tree, or null: hidden as its Stop is (stopState) while the agent still works.
  doneOf(session, w) {
    const k = `${session}:${w.index}`;
    const body = this.done.get(k);
    if (!body) return null;
    const m = this.awaiting.get(k);
    const stops = m ? [...m.values()].filter((e) => e.event === 'stop') : [];
    return stops.length && !stops.some((e) => this.stopState(e, w) === 'show') ? null : body;
  }

  // The window's waiting state for the tree (w: its tree window, with agents and activePane), or null.
  awaitingOf(session, w) {
    const k = `${session}:${w.index}`;
    const m = this.awaiting.get(k);
    if (!m || !m.size) return null;
    for (const [pk, e] of m) if (this.stopState(e, w) === 'drop') { m.delete(pk); this.done.delete(k); }
    if (!m.size) { this.awaiting.delete(k); return null; }
    const list = [...m.values()].filter((e) => this.stopState(e, w) === 'show');
    for (const e of list) if (e.notice) { const n = e.notice; delete e.notice; this.notice(n); }
    if (!list.length) return null;
    const last = list.reduce((a, b) => (b.at > a.at ? b : a));
    const t = awaiting.target(list, w);
    return { app: (t || last).app, at: last.at, event: t ? t.event : null, pane: t ? t.pane : null, key: t ? t.key : null, count: list.length };
  }

  write(id, data) {
    const t = this.terms.get(id);
    if (t) t.pty.write(data);
    const c = t && isTmuxId(id) && this.clients.get(id);
    if (!c || !c.session || !awaiting.isReply(data)) return;
    // The keys go to the window's active pane: its screen is read again at the next probe (a menu may be answered);
    // its awaiting entry and an unnamed one go; with no active pane known, all.
    const s = this.panes.find((x) => x.session === c.session);
    const active = s && (s.windows.find((x) => x.index === c.window) || {}).activePane;
    if (active && this.menus.has(active)) this.menus.get(active).readAt = 0;
    const m = this.awaiting.get(`${c.session}:${c.window}`);
    if (!m) return;
    if (active) { m.delete(active); m.delete(''); } else m.clear();
    if (!m.size) this.awaiting.delete(`${c.session}:${c.window}`);
    this.emitTree();
  }

  // The agent in `pane` of the window was answered (the app's /compact): its entry goes, and an
  // unnamed one when that was the one answered (key '').
  answered(session, window, key) {
    const k = `${session}:${window}`;
    const m = this.awaiting.get(k);
    if (!m) return;
    if (key == null) m.clear();
    else { m.delete(key); for (const [pk, e] of m) if (e.pane === key) m.delete(pk); }
    if (!m.size) this.awaiting.delete(k);
    this.emitTree();
  }

  // Without an id, every terminal that has no size of its own gets this one. With an id (a cell of the
  // main area, a side-panel terminal), that terminal keeps its own size.
  resize(cols, rows, id) {
    if (!(cols > 1 && rows > 1)) return;
    if (id) {
      this.ownSize.set(id, { cols, rows });
      const t = this.terms.get(id);
      if (t) { try { t.pty.resize(cols, rows); } catch { /* exiting */ } }
      return;
    }
    this.size = { cols, rows };
    for (const [k, t] of this.terms) {
      if (this.ownSize.has(k)) continue;
      try { t.pty.resize(cols, rows); } catch { /* exiting */ }
    }
  }

  // Ends one terminal on purpose (its window or cell closed): no reconnect. Another cell's client takes its
  // grouped sessions along: tmux would remove them once the client is gone, this does not wait for that.
  kill(id) {
    this.agentModelChoices.delete(id);
    const t = this.terms.get(id);
    if (t) {
      this.terms.delete(id);
      try { t.pty.kill(); } catch { /* gone */ }
    }
    // A cell's client between a dropped connection and its reconnect has no terminal but still a client.
    if (!isTmuxId(id) || (!t && (id === 'tmux' || !this.clients.has(id)))) return;
    const c = this.client(id);
    if (id !== 'tmux' && c.id) this.control.run(remote.groupCleanupScript(c.id)).catch(() => {});
    c.id = null; c.tty = null; c.ready = null;
    if (id !== 'tmux') this.clients.delete(id);
    this.emitTree();
  }

  setFocused(f) { this.focused = f; }

  // The main-area terminals on screen: one id, or a list for a split area.
  setVisible(ids) { this.visible = new Set([].concat(ids || []).map(String)); }

  close() {
    this.closed = true;
    clearTimeout(this.pollTimer);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (this.notifyProc) {
      const p = this.notifyProc;
      this.notifyProc = null;
      // EOF lets the remote `cat` end and kill tail; kill ssh only after that had a moment.
      try { p.stdin.end(); } catch { /* gone */ }
      setTimeout(() => p.kill(), 1000).unref();
    }
    this.control.close();
    for (const t of this.terms.values()) { try { t.pty.kill(); } catch { /* gone */ } }
    this.terms.clear();
  }
}

module.exports = { Hub, isTmuxId };
