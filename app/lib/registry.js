// Servers and agents registered in the app (userData\registry.json). The profile's own server is always
// there as 'main'. Agents are a kind (claude or codex) on a server account; their usage is read there.
'use strict';
const remote = require('./remote');

const KINDS = ['claude', 'codex'];
const idOk = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(s);

// local: the profile is local mode's (the work-all WSL distro), reached through the hub's wsl.exe line, not ssh.
function mainServer(profile) {
  const s = profile.ssh || {};
  return { id: 'main', name: `${profile.name || 'main'} (기본)`, host: s.host, port: s.port || 22, user: s.user, identityFile: s.identityFile || '', builtIn: true,
    local: remote.isLocal(profile) };
}

// The profile shape lib/remote.sshArgs wants, for a registered server.
const serverProfile = (srv) => ({ name: srv.name, ssh: { host: srv.host, port: srv.port, user: srv.user, identityFile: srv.identityFile || '' }, paths: {} });

// The folder an agent's account lives in: its dir, or ~/.claude / ~/.codex.
const configDir = (ag) => ag.dir || remote.DEFAULT_DIRS[ag.kind];

// implicit: not added by the user. Its card shows only once the agent is logged in or used (lib/usage.js
// cardShown), and 설정 lists it only then, so a new user sees no Claude or Codex they never set up. It is
// never stored: resolve adds it while the user's list has no agent of its kind and folder on the main server
// and the user did not delete it (removedDefaults).
// claude-shared, -2, -3: ~/.claude-shared(-2, -3) (server/wa-shared-login MAX_LOGINS), the work server's shared Claude logins (server/wa-shared-login)
// an account has in no folder of its own, as more accounts; each shows once the server made it. codex-shared, -2, -3:
// ~/.codex-shared(-2, -3), the same for its shared Codex (ChatGPT) logins.
function defaultAgents() {
  return [{ id: 'claude-main', name: 'Claude', kind: 'claude', server: 'main', implicit: true }, { id: 'codex-main', name: 'Codex', kind: 'codex', server: 'main', implicit: true },
    { id: 'claude-shared', name: '공용 Claude', kind: 'claude', server: 'main', dir: '.claude-shared', implicit: true },
    { id: 'claude-shared-2', name: '공용 Claude 2', kind: 'claude', server: 'main', dir: '.claude-shared-2', implicit: true },
    { id: 'claude-shared-3', name: '공용 Claude 3', kind: 'claude', server: 'main', dir: '.claude-shared-3', implicit: true },
    { id: 'codex-shared', name: '공용 Codex', kind: 'codex', server: 'main', dir: '.codex-shared', implicit: true },
    { id: 'codex-shared-2', name: '공용 Codex 2', kind: 'codex', server: 'main', dir: '.codex-shared-2', implicit: true },
    { id: 'codex-shared-3', name: '공용 Codex 3', kind: 'codex', server: 'main', dir: '.codex-shared-3', implicit: true }];
}
// The defaults there were before removedDefaults was kept: an older file deleted only those.
const OLD_DEFAULTS = ['claude-main', 'codex-main'];

// Checks what the settings page sends; throws with a message the page can show.
function validate(input) {
  const servers = [];
  for (const s of Array.isArray(input && input.servers) ? input.servers : []) {
    if (s.id === 'main' || s.builtIn) continue; // the profile's server is not stored here
    const srv = { id: String(s.id || ''), name: String(s.name || '').trim().slice(0, 60), host: String(s.host || '').trim(),
      port: Number(s.port) || 22, user: String(s.user || '').trim(), identityFile: String(s.identityFile || '').trim() };
    if (!idOk(srv.id)) throw new Error('서버 id가 올바르지 않습니다');
    if (!srv.name) throw new Error('서버 이름을 입력하세요');
    try { remote.sshArgs(serverProfile(srv), { tty: false }); } catch (err) { throw new Error(`${srv.name}: ${err.message}`); }
    if (servers.some((x) => x.id === srv.id)) throw new Error('같은 서버 id가 두 번 있습니다');
    servers.push(srv);
  }
  const ids = new Set(['main', ...servers.map((s) => s.id)]);
  const agents = [];
  for (const a of Array.isArray(input && input.agents) ? input.agents : []) {
    if (a && a.implicit === true) continue; // a default the page did not change stays one (resolve adds it)
    const ag = { id: String(a.id || ''), name: String(a.name || '').trim().slice(0, 60), kind: String(a.kind || ''), server: String(a.server || ''),
      dir: String(a.dir || '').trim() };
    if (!idOk(ag.id)) throw new Error('agent id가 올바르지 않습니다');
    if (!ag.name) throw new Error('agent 이름을 입력하세요');
    if (!KINDS.includes(ag.kind)) throw new Error(`${ag.name}: 종류는 Claude 또는 Codex입니다`);
    if (!ids.has(ag.server)) throw new Error(`${ag.name}: 등록되지 않은 서버입니다`);
    // A config folder under the account's home: ~/.claude-work for a second Claude account (CLAUDE_CONFIG_DIR),
    // ~/.codex-x for another CODEX_HOME. Empty = the default (~/.claude, ~/.codex).
    if (ag.dir.startsWith('~/')) ag.dir = ag.dir.slice(2);
    if (ag.dir && !remote.isConfigDir(ag.dir)) throw new Error(`${ag.name}: 설정 폴더는 홈 아래의 .으로 시작하는 폴더 이름입니다 (예: .claude-work)`);
    if (!ag.dir) delete ag.dir;
    if (agents.some((x) => x.id === ag.id)) throw new Error('같은 agent id가 두 번 있습니다');
    // One account per config folder: a second subscription needs a folder of its own.
    const folder = configDir(ag);
    if (agents.some((x) => x.server === ag.server && x.kind === ag.kind && configDir(x) === folder)) {
      throw new Error(`${ag.name}: 같은 서버 계정에 ~/${folder}를 쓰는 ${ag.kind === 'claude' ? 'Claude' : 'Codex'}가 이미 있습니다. 다른 설정 폴더(예: ${folder}-2)를 넣으세요`);
    }
    agents.push(ag);
  }
  return { servers, agents };
}

// The default agents the user deleted. A file from before removedDefaults with a list of its own had no
// defaults then (they came only with an empty list), so it counts as having deleted them all.
function removedDefaults(stored) {
  if (stored && Array.isArray(stored.removedDefaults)) return stored.removedDefaults.map(String);
  return stored && Array.isArray(stored.agents) && stored.agents.length ? OLD_DEFAULTS.slice() : [];
}

// What the app works with: main + stored servers; the stored agents and the defaults (implicit) the user's
// list does not cover (same id, or the same kind and folder on the main server) and did not delete. Agents
// whose server was removed are dropped.
function resolve(stored, profile) {
  const servers = [mainServer(profile), ...((stored && Array.isArray(stored.servers)) ? stored.servers : [])];
  const ids = new Set(servers.map((s) => s.id));
  const list = stored && Array.isArray(stored.agents) ? stored.agents : [];
  const removed = new Set(removedDefaults(stored));
  const defs = defaultAgents().filter((d) => !removed.has(d.id) &&
    !list.some((a) => a.id === d.id || (a.server === 'main' && a.kind === d.kind && configDir(a) === configDir(d))));
  const agents = [...list, ...defs].filter((a) => ids.has(a.server));
  return { servers, agents };
}

// The registry file after a save: the validated lists and removedDefaults, the earlier ones plus the default
// ids the page deleted (`removed`), less any the user's list now holds itself.
function toStore(prev, valid, removed = []) {
  const defIds = defaultAgents().map((d) => d.id);
  const gone = new Set([...removedDefaults(prev), ...(Array.isArray(removed) ? removed.map(String) : [])]);
  return { servers: valid.servers, agents: valid.agents, removedDefaults: defIds.filter((id) => gone.has(id) && !valid.agents.some((a) => a.id === id)) };
}

// The program and arguments that run a script (on stdin) on a registered server: the main server of a local profile
// through localLaunch() (the hub's wsl.exe line), every other server over ssh (BatchMode).
function serverLaunch(srv, profile, { sshPath, localLaunch }) {
  if (srv && srv.id === 'main' && remote.isLocal(profile)) {
    const L = localLaunch();
    return { file: L.file, args: [...L.args, 'sh'] };
  }
  return { file: sshPath, args: [...remote.sshArgs(serverProfile(srv), { tty: false }), 'sh'] };
}

// Runs `script` through a serverLaunch result. -> stdout; rejects with the last stderr line on a non-zero exit.
function runVia(L, script, timeoutMs = 20000, spawn = require('child_process').spawn) {
  return new Promise((resolve, reject) => {
    const p = spawn(L.file, L.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => { clearTimeout(timer); if (code === 0) resolve(out); else reject(new Error(err.trim().split('\n').pop() || `ssh exited ${code}`)); });
    p.stdin.on('error', () => {});
    p.stdin.end(script);
  });
}

module.exports = { KINDS, mainServer, serverProfile, defaultAgents, configDir, validate, resolve, removedDefaults, toStore, serverLaunch, runVia };
