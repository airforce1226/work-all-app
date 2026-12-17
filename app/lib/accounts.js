// 설정 > 계정 관리 and 설정 > AI agent: server/wa-account run through `sudo -n` over ssh, and the agent
// tools of the work server's account. The server script is the authority; the checks here only save a
// round trip and keep anything unchecked off the command line.
'use strict';
const { spawn } = require('child_process');
const remote = require('./remote');

const NAME_RE = /^[a-z][a-z0-9_]{1,31}$/;
// Same list as server/wa-account's RESERVED and bootstrap.sh's.
const RESERVED = ['root', 'admin', 'sudo', 'wheel', 'docker', 'workshare', 'users', 'wa-admin', 'wa-user', 'lxd', 'incus', 'libvirt', 'kvm', 'disk',
  'adm', 'shadow', 'staff'];
const SCRIPT = '/usr/local/sbin/wa-account';
const SETUP = '/srv/work-all/agent/setup.sh';
const TEMPLATE = '/srv/work-all/agent/template'; // setup.sh's TEMPLATE, published next to it
const HOOK = '/srv/work-all/hook/install-notify-hook.sh';
const TEMPLATE_FILES = { claude: ['CLAUDE.md', 'settings.json'], codex: ['AGENTS.md', 'config.toml'] };
const COMMANDS = ['list', 'create', 'passwd', 'delete', 'requests', 'approve', 'reject', 'reports', 'report-ack', 'report-file'];
// 오류 신고 (lib/report.js): a report's number and the files report-file reads.
const REPORT_ID_RE = /^R-[0-9]{8}-[0-9a-f]{6}$/;
const REPORT_FILES = ['screenshot', 'log'];
// An account request's number (wa-account approve / reject).
const REQUEST_ID_RE = /^[0-9a-f]{16}$/;
const KINDS = ['claude', 'codex'];

function checkName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error('계정 이름은 영문 소문자로 시작하고 소문자·숫자·_ 2~32자여야 합니다');
  if (RESERVED.includes(name)) throw new Error(`쓸 수 없는 이름입니다: ${name}`);
  return name;
}

// delete archives the home first (gigabytes take minutes); killing ssh would not stop it on the server.
const timeoutOf = (cmd) => (cmd === 'delete' ? 30 * 60 * 1000 : cmd === 'report-file' ? 60000 : 20000);

// One `sudo -n wa-account <args>` over BatchMode ssh; `input` goes to its stdin (reject's reason; the others
// read nothing). -> { code, out, err }, never rejects on a non-zero exit (parseAdmin and the callers read it).
// list and requests run sudo only in a login holding wa-admin: for everyone else each 설정 would log "NOT in sudoers".
function run(sshPath, profile, args, { input = '', timeoutMs = timeoutOf(args[0]) } = {}) {
  return runCommand(sshPath, profile, command(args), { input, timeoutMs });
}

// The remote command of `wa-account <args>`, every argument checked.
// approve takes a third word, expire (the first login must change the password); delete takes force (log the
// account out first).
function command(args) {
  const third = args.length === 3 && ((args[0] === 'approve' && args[2] === 'expire') || (args[0] === 'delete' && args[2] === 'force')
    || (args[0] === 'report-file' && REPORT_FILES.includes(args[2])));
  if (!COMMANDS.includes(args[0]) || (args.length > 2 && !third)) throw new Error('unknown wa-account command');
  if (args[0] === 'reports') {
    if (args.length !== 1) throw new Error('unknown wa-account command');
  } else if (['report-ack', 'report-file'].includes(args[0])) {
    if (!REPORT_ID_RE.test(String(args[1])) || args.length !== (args[0] === 'report-file' ? 3 : 2)) throw new Error('신고 번호가 올바르지 않습니다');
  } else if (['approve', 'reject'].includes(args[0])) {
    if (args.length < 2 || !REQUEST_ID_RE.test(String(args[1]))) throw new Error('요청 번호가 올바르지 않습니다');
  } else if (args.length === 2) checkName(args[1]);
  return (['list', 'requests', 'reports'].includes(args[0]) ? 'id -nG | grep -qw wa-admin && ' : '') + `sudo -n ${SCRIPT} ${args.join(' ')}`;
}

function runCommand(sshPath, profile, command, { input, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const L = remote.launch(sshPath, profile, { tty: false });
    const p = spawn(L.file, [...L.args, command], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    p.stdin.on('error', () => {}); // ssh gone before reading it: the exit code tells
    p.stdin.end(input);
  });
}

// `list` succeeded: sudo let this account run wa-account. A password prompt (not in wa-admin, or the group
// not yet in this login), a missing script or a failed ssh all mean "no 계정 관리".
const parseAdmin = (r) => r.code === 0;

// The initial password wa-account create / passwd printed (password=<12 characters>), or '' from an older one.
// Shown to the admin once; never logged.
function parsePassword(out) {
  const m = /^password=([A-Za-z0-9]{4,64})$/m.exec(String(out));
  return m ? m[1] : '';
}

// wa-account requests: one JSON object a line -> [{ id, name, user, from, created, state, decided, by, reason }],
// lines that are not one left out. The page shows these; no hash, key or token is in them.
function parseRequests(text) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    if (!line.startsWith('{')) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || !REQUEST_ID_RE.test(String(r.id)) || !NAME_RE.test(String(r.user)) || !['pending', 'approved', 'rejected'].includes(r.state)) continue;
    const text40 = (v, n) => (typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, n) : '');
    rows.push({ id: r.id, name: text40(r.name, 40), user: r.user, from: text40(r.from, 45), code: /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(r.code) ? r.code : '',
      created: Number(r.created) || 0, state: r.state,
      decided: Number(r.decided) || 0, by: text40(r.by, 32), reason: text40(r.reason, 200) });
  }
  return rows;
}

// A script for the control channel: the requests when this login holds wa-admin, else WA_REQ=no. Prints
// WA_REQ=ok first when they follow (sudo or wa-account may still fail: an older wa-account knows no requests).
// In a subshell: the control channel is one long-lived sh.
const REQUESTS_SCRIPT = `(if id -nG | grep -qw wa-admin; then r=$(sudo -n ${SCRIPT} requests 2>/dev/null) && echo WA_REQ=ok && printf '%s\\n' "$r"; else echo WA_REQ=no; fi)\n`;

// REQUESTS_SCRIPT's output -> { admin: false } | { admin: true, requests } (admin with no answer: requests null).
function parseRequestsScript(out) {
  const s = String(out);
  if (/^WA_REQ=no$/m.test(s)) return { admin: false };
  const m = /^WA_REQ=ok\r?\n/m.exec(s);
  return { admin: true, requests: m ? parseRequests(s.slice(m.index + m[0].length)) : null };
}

// status: 'changed', 'pending' (still on the default password; left: seconds of its 24 h) or 'locked' (24 h
// passed: usermod -L); null from an older wa-account without the column.
function parseList(text) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    const f = line.split('\t');
    if ((f.length !== 4 && f.length !== 5) || !/^[a-z_][a-z0-9_.-]*$/.test(f[0]) || !/^\d+$/.test(f[1])) continue;
    const m = /^(changed|locked|pending)(?::(\d+))?$/.exec(f[4] || '');
    rows.push({ name: f[0], uid: Number(f[1]), groups: f[2].split(',').filter(Boolean), protected: f[3] === '1',
      status: m ? m[1] : null, left: m && m[1] === 'pending' ? Number(m[2] || 0) : null });
  }
  return rows;
}

// The account's tools as its own shell finds them (setup.sh installs into ~/.local). In a subshell: its exit
// and PATH must not reach the control channel's shell.
function agentStatusScript() {
  const v = (tool, key) => `echo WA_${key}=$(${tool} --version 2>/dev/null | head -1)`;
  return '(' + ['export PATH=$HOME/.local/bin:$HOME/.local/share/node/bin:$PATH', v('node', 'NODE'), v('claude', 'CLAUDE'), v('codex', 'CODEX'),
    `[ -r ${SETUP} ] && echo WA_SETUP=1`, 'exit 0'].join('; ') + ')\n';
}

function parseAgentStatus(text) {
  const get = (k) => { const m = new RegExp(`^WA_${k}=(.*)$`, 'm').exec(String(text)); return m ? m[1].trim() : ''; };
  return { node: get('NODE'), claude: get('CLAUDE'), codex: get('CODEX'), setup: get('SETUP') === '1' };
}

// A window agent-setup in session claude (the `work` script's default; made in ~ if missing) that types
// setup.sh into its shell, so the window stays a shell for the logins and afterwards. Prints WA_WIN=<index>.
// In a subshell: the control channel is one long-lived sh, which an exit here would end.
function agentSetupScript(kinds) {
  const list = KINDS.filter((k) => (kinds || []).includes(k));
  if (!list.length || (kinds || []).some((k) => !KINDS.includes(k))) throw new Error('choose claude and/or codex');
  return claudeWindow('agent-setup', `bash ${SETUP} ${list.join(' ')}`);
}

// Typed into a window of session claude (made in ~ if missing), so it stays a shell afterwards.
function claudeWindow(name, cmd) {
  const t = '=claude';
  return `(tmux has-session -t '${t}' 2>/dev/null || tmux new-session -d -s claude -n shell -c ~\n` +
    `w=$(tmux new-window -d -P -F '#{window_index}' -t '${t}:' -n ${name} -c ~) || exit 1\n` +
    'echo WA_WIN=$w\n' +
    `tmux send-keys -t ${t}:$w -l '${cmd}' && tmux send-keys -t ${t}:$w Enter)\n`;
}

// Fixed login commands; a config folder other than the default goes in front as CLAUDE_CONFIG_DIR / CODEX_HOME.
const LOGIN_COMMANDS = { claude: 'claude auth login', codex: 'codex login --device-auth' };

// 재인증: a window login-<folder without the dot> in session claude typing the login of one config folder.
// Prints WA_WIN=<index>.
function loginWindowScript(kind, dir) {
  if (!KINDS.includes(kind)) throw new Error('choose claude or codex');
  const folder = dir || remote.DEFAULT_DIRS[kind];
  if (!remote.isConfigDir(folder)) throw new Error('config folder is not a folder name under the home');
  return claudeWindow(`login-${folder.slice(1)}`, remote.configEnv(kind, folder) + LOGIN_COMMANDS[kind]);
}

// A second account's config folder (~/.claude-2 ...): made when missing, the team template copied where a
// file is missing (as setup.sh does for ~/.claude), then the notify hook registered in that folder. The
// hook still writes the one ~/.claude/notify.log the app reads. A Claude folder, when ~/.claude exists and
// the installer knows WA_HOOK_SHARE, gets no template: the installer links it to ~/.claude's rules,
// settings, skills, plugins and memory instead (share-claude.py), so every login of the account has one
// setup. Prints WA_DIR=ok. In a subshell.
function agentFolderScript(kind, dir, { template = TEMPLATE, hook = HOOK } = {}) {
  if (!KINDS.includes(kind)) throw new Error('choose claude or codex');
  const env = remote.configEnv(kind, dir);
  if (!env) throw new Error('the default folder is set up by setup.sh');
  if (!remote.isSafeName(template) || !remote.isSafeName(hook)) throw new Error('path has characters outside the safe set');
  return `(d="$HOME/${dir}"\n` +
    'mkdir -p "$d" || exit 1\n' +
    (kind === 'claude' ? `share=; [ -d "$HOME/.claude" ] && grep -q WA_HOOK_SHARE '${hook}' 2>/dev/null && [ -f "$(dirname '${hook}')/share-claude.py" ] && share=1\n` : 'share=\n') +
    `[ -n "$share" ] || for f in ${TEMPLATE_FILES[kind].join(' ')}; do [ -e "$d/$f" ] || [ ! -r '${template}/${kind}/'"$f" ] || cp '${template}/${kind}/'"$f" "$d/$f" || exit 1; done\n` +
    `[ ! -r '${hook}' ] || ${env}bash '${hook}' >/dev/null 2>&1 || echo WA_HOOK=failed\n` +
    'echo WA_DIR=ok)\n';
}

module.exports = { NAME_RE, RESERVED, REQUEST_ID_RE, REQUESTS_SCRIPT, checkName, timeoutOf, run, command, parseAdmin, parsePassword, parseList, parseRequests, parseRequestsScript, agentStatusScript, parseAgentStatus, agentSetupScript, loginWindowScript, agentFolderScript };
