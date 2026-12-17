// 대화형: Claude Code or Codex run once per message in a project folder on the work server, over an ssh
// exec of its own (no tty, BatchMode), with the agent's JSON event stream turned into display events for
// the page. The message goes in on stdin, never on the command line; the next message continues the same
// conversation by its session id (claude --resume, codex exec resume).
'use strict';
const { EventEmitter } = require('events');
const { isSafeName } = require('./remote');

const AGENTS = ['claude', 'codex'];
const MAX_PROMPT = 100000;
const MAX_FIELD = 4000;  // a tool's input or output as the page shows it
const MAX_LINE = 16 * 1024 * 1024; // one JSON line (a big Read result); more without a newline is dropped

const isAgent = (a) => AGENTS.includes(a);
// The resumed conversation is not there (deleted, another account's): claude 2.1 says so in its result's
// errors and on stderr, codex 0.167 only on stderr.
const GONE = /No conversation found with session ID|no rollout found for thread id/i;
// Claude's session ids are UUIDs, Codex's thread ids too (01a217b9-b6a1-73d2-…); nothing else goes on the line.
const isSessionId = (s) => typeof s === 'string' && /^[0-9A-Za-z][0-9A-Za-z-]{7,63}$/.test(s);
const quote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

// The agent's command line. Both skip their permission prompts: nobody could answer one here, and the
// terminal windows the app starts run them the same way (remote.AGENT_COMMANDS).
function agentCommand(agent, sessionId) {
  if (!isAgent(agent)) throw new Error('unknown agent');
  if (sessionId != null && !isSessionId(sessionId)) throw new Error('bad session id');
  if (agent === 'claude') {
    return 'claude -p --output-format stream-json --verbose --dangerously-skip-permissions' + (sessionId ? ` --resume ${sessionId}` : '');
  }
  // `-`: the prompt is stdin. --skip-git-repo-check: a plain project folder is fine too.
  return `codex exec${sessionId ? ' resume' : ''} --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox${sessionId ? ' ' + sessionId : ''} -`;
}

// The remote command. The ssh's stdin brings "<byte length>\n<prompt>" and then stays open: the prompt goes
// to the agent through a private temp file (removed once the agent has it open), and the rest of stdin is
// the run's lifeline. When it ends (중지 closes it, the app quits, the PC's ssh dies) a watcher sends TERM
// to the agent's process group (setsid), KILL 3 s later: without a terminal nothing there gets SIGHUP. A
// dead network ends it only once sshd notices the client is gone (ClientAliveInterval, TCP keepalive),
// which without such server settings can take hours. The group gets the same when the agent ends by itself
// (tools it left in the background). A process that makes a group or session of its own (setsid) is not in
// it: the agents end their tools on TERM, but after a KILL those could stay.
// A login over ssh without a terminal reads no profile, hence the PATH of a user install. Background jobs
// of a non-interactive sh read /dev/null unless told otherwise, hence the explicit redirections.
function runCommand(dir, agent, sessionId) {
  if (!isSafeName(dir) || !dir.startsWith('/')) throw new Error('path has characters outside the safe set');
  const cmd = agentCommand(agent, sessionId);
  const script = 'export PATH="$HOME/.local/bin:$HOME/.local/share/node/bin:$PATH"\n' +
    `cd ${quote(dir)} 2>/dev/null || { echo WA_ERR=nodir; exit 1; }\n` +
    `command -v ${agent} >/dev/null 2>&1 || { echo WA_ERR=nobin; exit 127; }\n` +
    'command -v setsid >/dev/null 2>&1 || { echo WA_ERR=nosetsid; exit 127; }\n' +
    'IFS= read -r n || exit 1\n' +
    "case $n in ''|*[!0-9]*) exit 1 ;; esac\n" +
    't=$(umask 077; mktemp "${TMPDIR:-/tmp}/wa-chat.XXXXXX") || exit 1\n' +
    'head -c "$n" > "$t"\n' +
    '[ "$(($(wc -c < "$t")))" -eq "$n" ] || { rm -f "$t"; exit 1; }\n' + // stdin ended inside the prompt
    'me=$$; pg=\n' +
    "trap 'kill -TERM -$pg 2>/dev/null; { sleep 3; kill -0 -$pg 2>/dev/null && kill -KILL -$pg; } >/dev/null 2>&1 &' USR1\n" +
    'exec 3<&0\n' +
    // Not a group leader (no job control), so setsid makes this very process the group's leader: $! is the group.
    `(exec setsid sh -c ${quote(`rm -f "$1"; exec ${cmd}`)} sh "$t") < "$t" 3<&- &\n` +
    'pg=$!\n' +
    `(exec setsid sh -c ${quote('cat >/dev/null; kill -USR1 "$1" 2>/dev/null')} sh "$me") <&3 >/dev/null 2>&1 &\n` +
    'w=$!\n' +
    'exec 3<&-\n' +
    // wait returns early (over 128) for the trap: wait again while the agent is there. A status of 128 or
    // less is its own exit: no kill -0, which a reused pid would keep answering.
    'while :; do wait "$pg"; rc=$?; [ "$rc" -gt 128 ] || break; kill -0 "$pg" 2>/dev/null || break; done\n' +
    // The prompt file, if a stop came before the agent removed it (its < had the file open already).
    'rm -f "$t"\n' +
    // In the background with no hold on the ssh's output: the run's end is not held up by the timer.
    "{ kill -TERM -\"$pg\" && { sleep 3; kill -0 -\"$pg\" && kill -KILL -\"$pg\"; }; } >/dev/null 2>&1 &\n" +
    'kill -TERM -"$w" 2>/dev/null\n' +
    'exit "$rc"';
  return `sh -c ${quote(script)}`;
}

// What goes on the run's stdin first: the prompt's length in bytes, a newline, the prompt.
const promptFrame = (text) => { const b = Buffer.from(text, 'utf8'); return Buffer.concat([Buffer.from(b.length + '\n'), b]); };

const cut = (s, n = MAX_FIELD) => { const t = String(s == null ? '' : s); return t.length > n ? t.slice(0, n) + `\n… (${t.length - n}자 더)` : t; };
const oneLine = (s, n = 120) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

// One line for a tool call: what it works on (the command, the file, the pattern), else its first string.
function toolSummary(name, input) {
  if (!input || typeof input !== 'object') return oneLine(input);
  for (const k of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt', 'skill']) {
    if (typeof input[k] === 'string' && input[k]) return oneLine(input[k]);
  }
  if (Array.isArray(input.todos)) return `할 일 ${input.todos.length}개`;
  const first = Object.values(input).find((v) => typeof v === 'string' && v);
  return first ? oneLine(first) : '';
}

const pretty = (v) => { try { return cut(typeof v === 'string' ? v : JSON.stringify(v, null, 2)); } catch { return ''; } };

// A tool_result's content: a string, or blocks of which the text ones count.
function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (b && b.type === 'text' ? b.text : b && b.type === 'image' ? '[이미지]' : '')).filter(Boolean).join('\n');
  return '';
}

// Display events, the page's whole vocabulary:
//   { type: 'session', id }                    the conversation's id (to continue it next time)
//   { type: 'text', text }                     the agent's answer (markdown)
//   { type: 'tool', id, name, summary, detail } a tool call; detail: its input
//   { type: 'tool-result', id, text, error }   that call's output
//   { type: 'error', text }
//   { type: 'done', ok, ms, cost, turns }      the turn ended
// One claude stream-json line (already parsed) -> display events. system/hook lines, rate limits and the
// echo of the prompt are not shown.
function claudeEvents(o) {
  if (!o || typeof o !== 'object') return [];
  if (o.type === 'system' && o.subtype === 'init' && isSessionId(o.session_id)) return [{ type: 'session', id: o.session_id }];
  if (o.type === 'assistant' && o.message && Array.isArray(o.message.content)) {
    if (o.parent_tool_use_id) return []; // a subagent's own steps: its Task call already shows
    const out = [];
    for (const b of o.message.content) {
      if (!b) continue;
      if (b.type === 'text' && b.text && b.text.trim()) out.push({ type: 'text', text: b.text });
      else if (b.type === 'tool_use') out.push({ type: 'tool', id: String(b.id || ''), name: String(b.name || 'tool'), summary: toolSummary(b.name, b.input), detail: pretty(b.input) });
    }
    return out;
  }
  if (o.type === 'user' && o.message && Array.isArray(o.message.content)) {
    if (o.parent_tool_use_id) return [];
    return o.message.content.filter((b) => b && b.type === 'tool_result')
      .map((b) => ({ type: 'tool-result', id: String(b.tool_use_id || ''), text: cut(resultText(b.content)), error: b.is_error === true }));
  }
  if (o.type === 'result') {
    const out = [];
    const ok = o.is_error !== true && (o.subtype == null || o.subtype === 'success');
    const errs = Array.isArray(o.errors) ? o.errors.join(' ') : '';
    if (!ok) out.push({ type: 'error', text: oneLine(o.result || errs || o.subtype || '실패했습니다', 600) });
    if (!ok && GONE.test(errs + ' ' + (typeof o.result === 'string' ? o.result : ''))) out.push({ type: 'gone' });
    out.push({ type: 'done', ok, ms: Number(o.duration_ms) || null, cost: Number.isFinite(o.total_cost_usd) ? o.total_cost_usd : null, turns: Number(o.num_turns) || null });
    if (isSessionId(o.session_id)) out.unshift({ type: 'session', id: o.session_id });
    return out;
  }
  return [];
}

// One `codex exec --json` line -> display events.
function codexEvents(o) {
  if (!o || typeof o !== 'object') return [];
  if (o.type === 'thread.started' && isSessionId(o.thread_id)) return [{ type: 'session', id: o.thread_id }];
  if (o.type === 'turn.completed') return [{ type: 'done', ok: true, ms: null, cost: null, turns: null }];
  if (o.type === 'turn.failed') return [{ type: 'error', text: oneLine((o.error && o.error.message) || '실패했습니다', 600) }, { type: 'done', ok: false, ms: null, cost: null, turns: null }];
  if (o.type === 'error') return [{ type: 'error', text: oneLine(o.message || '오류', 600) }];
  const it = o.item;
  if (!it || typeof it !== 'object' || !/^item\.(started|updated|completed)$/.test(o.type)) return [];
  const id = String(it.id || '');
  const done = o.type === 'item.completed';
  switch (it.type) {
    case 'agent_message': return done && it.text && it.text.trim() ? [{ type: 'text', text: it.text }] : [];
    case 'command_execution':
      if (o.type === 'item.started') return [{ type: 'tool', id, name: 'Shell', summary: oneLine(it.command), detail: cut(it.command) }];
      return done ? [{ type: 'tool-result', id, text: cut(it.aggregated_output), error: it.exit_code != null && it.exit_code !== 0 }] : [];
    case 'file_change':
      return done ? [{ type: 'tool', id, name: '파일 변경', summary: oneLine((it.changes || []).map((c) => `${c.kind || ''} ${c.path || ''}`.trim()).join(', ')), detail: pretty(it.changes) }] : [];
    case 'mcp_tool_call': {
      if (!done) return [];
      const result = it.result || {};
      const output = it.error ? cut(it.error.message || it.error) : cut(resultText(result.content) || pretty(result.structured_content));
      return [{ type: 'tool', id, name: `${it.server || 'mcp'}.${it.tool || ''}`, summary: toolSummary(it.tool, it.arguments), detail: pretty(it.arguments) },
        { type: 'tool-result', id, text: output, error: !!it.error || it.status === 'failed' }];
    }
    case 'web_search': return done ? [{ type: 'tool', id, name: '웹 검색', summary: oneLine(it.query), detail: cut(it.query) }] : [];
    case 'error': return done ? [{ type: 'error', text: oneLine(it.message, 600) }] : [];
    default: return []; // reasoning, todo_list: not shown
  }
}

// Collects ssh output into lines without copying a long line again for every chunk: only the new chunk is
// searched for '\n', the pieces of an unfinished line wait in a list. A line over MAX_LINE is dropped.
class LineSplitter {
  constructor() { this.parts = []; this.size = 0; this.skip = false; }
  push(chunk) {
    const out = [];
    let from = 0;
    let i;
    while ((i = chunk.indexOf('\n', from)) >= 0) {
      const piece = chunk.slice(from, i);
      if (!this.skip) out.push(this.parts.length ? this.parts.join('') + piece : piece);
      this.parts = []; this.size = 0; this.skip = false;
      from = i + 1;
    }
    if (from < chunk.length && !this.skip) {
      this.parts.push(chunk.slice(from));
      this.size += chunk.length - from;
      if (this.size > MAX_LINE) { this.parts = []; this.size = 0; this.skip = true; }
    }
    return out;
  }
  end() { const rest = this.skip ? '' : this.parts.join(''); this.parts = []; this.size = 0; return rest ? [rest] : []; }
}

// Lines of a run -> display events. state.json: a JSON line was seen; the wrapper's WA_ERR lines count only
// before that, so nothing the agent prints can pass for one.
function parseLines(agent, lines, state) {
  const events = [];
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '');
    if (!state.json) {
      if (line === 'WA_ERR=nodir') { events.push({ type: 'error', text: '프로젝트 폴더가 서버에 없습니다' }); continue; }
      if (line === 'WA_ERR=nobin') { events.push({ type: 'error', text: `서버에서 ${agent} 명령을 찾지 못했습니다. 설정 > AI 프로그램 설치에서 설치하세요.` }); continue; }
      if (line === 'WA_ERR=nosetsid') { events.push({ type: 'error', text: '서버에 setsid 명령이 없어 대화형을 쓸 수 없습니다' }); continue; }
    }
    if (!line.startsWith('{')) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    state.json = true;
    events.push(...(agent === 'claude' ? claudeEvents(o) : codexEvents(o)));
  }
  return events;
}

function checkPrompt(text) {
  const t = String(text == null ? '' : text).replace(/\r\n/g, '\n').trim();
  if (!t) throw new Error('보낼 내용이 없습니다');
  if (t.length > MAX_PROMPT) throw new Error(`메시지는 ${MAX_PROMPT.toLocaleString()}자까지 보낼 수 있습니다`);
  return t;
}

// The runs of this PC, one per project at most. spawn: child_process.spawn; sshPath, sshArgs(): the ssh
// binary and its options for the current account (BatchMode, no tty), taken at the start of each run, so a
// run lives on through a reconnect of the same account. Emits 'events' (key, events) and
// 'end' (key, { code, stopped, started, gone }): started, the agent printed something (not an ssh failure
// or a WA_ERR); gone, it said the conversation to resume does not exist (only then is its id dropped).
class AgentRuns extends EventEmitter {
  // launch(): { file, args } that reach the work server (lib/remote.launch); the older sshPath + sshArgs() pair still works.
  constructor({ spawn, sshPath, sshArgs, launch }) {
    super();
    this.spawn = spawn;
    this.sshPath = sshPath;
    this.sshArgs = sshArgs;
    this.launch = launch || (() => ({ file: this.sshPath, args: this.sshArgs() }));
    this.runs = new Map(); // key -> { proc, agent, stopped, gotDone, gone, timer }
  }

  running() { return [...this.runs.entries()].map(([key, r]) => ({ key, agent: r.agent })); }

  start(key, dir, agent, sessionId, text) {
    if (this.runs.has(key)) throw new Error('이 프로젝트의 대화가 아직 진행 중입니다');
    const prompt = checkPrompt(text);
    const L = this.launch();
    const args = [...L.args, runCommand(dir, agent, sessionId || null)];
    const p = this.spawn(L.file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const run = { proc: p, agent, stopped: false, gotDone: false, gone: false, timer: null };
    this.runs.set(key, run);
    const lines = new LineSplitter();
    const state = { json: false };
    let err = '';
    const take = (events) => {
      if (events.some((e) => e.type === 'done')) run.gotDone = true;
      if (events.some((e) => e.type === 'gone')) run.gone = true;
      const shown = events.filter((e) => e.type !== 'gone');
      if (shown.length) this.emit('events', key, shown);
    };
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    p.stdout.on('data', (d) => take(parseLines(agent, lines.push(d), state)));
    p.stderr.on('data', (d) => { err = (err + d).slice(-4096); });
    p.on('error', (e) => { err = e.message; });
    p.on('close', (code) => {
      clearTimeout(run.timer);
      if (this.runs.get(key) === run) this.runs.delete(key);
      const tail = parseLines(agent, lines.end(), state).filter((e) => { if (e.type === 'gone') run.gone = true; return e.type !== 'gone'; });
      if (tail.some((e) => e.type === 'done')) run.gotDone = true;
      if (sessionId && GONE.test(err)) run.gone = true;
      if (run.stopped) tail.push({ type: 'error', text: '중지했습니다' });
      else if (!run.gotDone) {
        const last = err.trim().split('\n').pop() || '';
        tail.push({ type: 'error', text: `응답 없이 끝났습니다 (종료 코드 ${code})${last ? ': ' + oneLine(last, 300) : ''}` });
      }
      if (tail.length) this.emit('events', key, tail);
      try { p.stdin.destroy(); } catch { /* gone */ }
      this.emit('end', key, { code, stopped: run.stopped, started: state.json || run.gone, gone: run.gone && !!sessionId });
    });
    p.stdin.on('error', () => {});
    p.stdin.write(promptFrame(prompt)); // stdin stays open: closing it stops the run on the server
  }

  // 중지: closing the run's stdin makes the server end the agent's group (runCommand). The ssh then ends
  // by itself; one that does not within 10 s (a dead connection) is killed here.
  stop(key) {
    const run = this.runs.get(key);
    if (!run) return false;
    if (run.stopped) return true;
    run.stopped = true;
    try { run.proc.stdin.end(); } catch { /* gone */ }
    run.timer = setTimeout(() => { try { run.proc.kill(); } catch { /* gone */ } }, 10000);
    return true;
  }

  stopAll() { for (const key of [...this.runs.keys()]) this.stop(key); }

  // Resolves once every run has ended, or after ms.
  idle(ms) {
    if (!this.runs.size) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.off('end', check); resolve(false); }, ms);
      const check = () => { if (!this.runs.size) { clearTimeout(timer); this.off('end', check); resolve(true); } };
      this.on('end', check);
    });
  }
}

// The connection a run or a conversation belongs to: user@host:port of the profile; user@local for the local mode's
// WSL distro (no ssh block).
const connectionId = (profile) => {
  if (profile && profile.kind === 'local') return `${(profile.wsl || {}).user || ''}@local`;
  const ssh = (profile && profile.ssh) || {};
  return `${ssh.user || ''}@${ssh.host || ''}:${Number(ssh.port || 22)}`;
};

// --- conversations kept on this PC: one JSON file per connection and project under dir --------------------

const MAX_CONV_BYTES = 1024 * 1024; // one file
const MAX_CONV_FILES = 200;         // all of them: the least recently saved go first

const convFile = (dir, conn, key) => require('path').join(dir, require('crypto').createHash('sha256').update(`${conn}\n${key}`).digest('hex').slice(0, 32) + '.json');

// A conversation as the page may store it: { agent, claude: { session, items }, codex: {...} }, within
// MAX_CONV_BYTES (the oldest items of the longer log go first).
function cleanConv(v) {
  const c = { agent: v && AGENTS.includes(v.agent) ? v.agent : 'claude' };
  for (const a of AGENTS) {
    const x = (v && v[a]) || {};
    c[a] = { session: isSessionId(x.session) ? x.session : null, items: Array.isArray(x.items) ? x.items.filter((it) => it && typeof it === 'object' && typeof it.k === 'string') : [] };
  }
  while (Buffer.byteLength(JSON.stringify(c)) > MAX_CONV_BYTES) {
    const a = c.claude.items.length >= c.codex.items.length ? 'claude' : 'codex';
    if (!c[a].items.length) break;
    c[a].items.splice(0, Math.max(1, Math.ceil(c[a].items.length / 10)));
  }
  return c;
}

// null when there is none yet; a file that cannot be read or parsed throws, so the page keeps it unloaded
// and never saves over it. (Another connection's or project's file under the same name counts as none.)
function readConv(dir, conn, key) {
  const fs = require('fs');
  let text;
  try { text = fs.readFileSync(convFile(dir, conn, key), 'utf8'); } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  const v = JSON.parse(text);
  return v && v.conn === conn && v.key === key ? cleanConv(v.conv) : null;
}

function writeConv(dir, conn, key, conv) {
  const fs = require('fs');
  const path = require('path');
  fs.mkdirSync(dir, { recursive: true });
  const file = convFile(dir, conn, key);
  const fresh = !fs.existsSync(file);
  fs.writeFileSync(file + '.tmp', JSON.stringify({ conn, key, conv: cleanConv(conv) }));
  fs.renameSync(file + '.tmp', file);
  if (!fresh) return; // the count only grows with a new file
  const all = fs.readdirSync(dir).filter((f) => /^[0-9a-f]{32}\.json$/.test(f))
    .map((f) => { try { return { f, t: fs.statSync(path.join(dir, f)).mtimeMs }; } catch { return null; } }).filter(Boolean);
  if (all.length > MAX_CONV_FILES) {
    all.sort((a, b) => a.t - b.t);
    for (const x of all.slice(0, all.length - MAX_CONV_FILES)) { try { fs.unlinkSync(path.join(dir, x.f)); } catch { /* gone */ } }
  }
}

module.exports = { AGENTS, MAX_PROMPT, MAX_LINE, MAX_CONV_BYTES, MAX_CONV_FILES, isAgent, isSessionId, agentCommand, runCommand, promptFrame, toolSummary, claudeEvents, codexEvents,
  LineSplitter, parseLines, checkPrompt, AgentRuns, connectionId, cleanConv, readConv, writeConv, convFile };
