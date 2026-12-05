// First-run setup: connection test and SSH key registration (same steps as the launcher's
// "SSH 키 설정": make a key if missing, append the public key to the server's authorized_keys).
'use strict';
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const remote = require('./remote');

// The key file: ~ is expanded and a relative path is taken from the home folder (not the app's cwd).
function keyPath(profile) {
  const f = String((profile.ssh && profile.ssh.identityFile) || '').trim();
  if (!f) return path.join(os.homedir(), '.ssh', 'id_ed25519');
  const expanded = /^~[\\/]/.test(f) ? path.join(os.homedir(), f.slice(2)) : f;
  return path.isAbsolute(expanded) ? expanded : path.join(os.homedir(), expanded);
}

// The server layout this build expects in /srv/work-all/VERSION (server/bootstrap.sh, tools/server-bundle.sh).
const SERVER_LAYOUT = 1;
const MARKER = '# managed by work-all';

// Prints WA_OK plus one line per thing found on the server, read-only and without sudo. No double quotes
// (Windows ssh mangles them); only paths from the safe set reach the shell. Globbing is off, so the
// unquoted echo of a value only folds its spaces.
function testScript(profile) {
  const p = profile.paths || {};
  let s = 'echo WA_OK\nset -f\ncommand -v tmux >/dev/null 2>&1 && echo tmux=1\n';
  if (p.work && remote.isSafeName(p.work)) s += `[ -x '${p.work}' ] && echo work=1\n`;
  // A server registered in the settings has no btop path: look on PATH and in /snap/bin (not on the PATH
  // of a non-interactive ssh), which is also where the btop window looks.
  const own = p.btop && remote.isSafeName(p.btop) ? `[ -x '${p.btop}' ] || ` : '';
  s += `{ ${own}command -v btop >/dev/null 2>&1 || [ -x /snap/bin/btop ]; } && echo btop=1\n`;
  // What server/bootstrap.sh sets up (its --check sees more, as root).
  s += 'v=$(tmux -V 2>/dev/null) && echo tmuxv=$v\n'
    + `if [ -e /etc/tmux.conf ]; then if head -n 5 /etc/tmux.conf 2>/dev/null | grep -qxF '${MARKER}'; then echo tmuxconf=managed; else echo tmuxconf=own; fi; fi\n`
    + '[ -f /srv/work-all/agent/setup.sh ] && echo agent=1\n'
    + '[ -f /srv/work-all/hook/install-notify-hook.sh ] && echo hook=1\n'
    + '[ -x /usr/local/sbin/wa-account ] && echo waaccount=1\n'
    + "id -nG 2>/dev/null | tr ' ' '\\n' | grep -qx wa-admin && echo waadmin=1\n"
    + '[ -e /var/lib/wa-usage/usage.json ] && echo usage=1\n'
    + 'find /var/lib/wa-usage/usage.json -mmin -11 2>/dev/null | grep -q . && echo usagefresh=1\n'
    + "[ -r /srv/work-all/VERSION ] && echo version=1 && grep -E '^(layout|release)=' /srv/work-all/VERSION\n"
    + "grep -E '^(ID|VERSION_ID)=' /etc/os-release 2>/dev/null | sed 's/^/os_/'\n"
    + 'exit 0\n';
  return s;
}

// The probes' key=value lines -> the `server` object of parseTest. Keys a server did not print are absent
// things (an old server prints none of them).
function parseServer(out) {
  const kv = {};
  for (const line of String(out).split(/\r?\n/)) {
    const m = /^([a-z_A-Z]+)=(.*)$/.exec(line.trim());
    if (m && !(m[1] in kv)) kv[m[1]] = m[2].replace(/^['"]|['"]$/g, '').trim().slice(0, 80);
  }
  const has = (k) => kv[k] === '1';
  const layout = Number.parseInt(kv.layout, 10);
  return {
    tmuxVersion: kv.tmuxv || '',
    tmuxConf: kv.tmuxconf === 'managed' || kv.tmuxconf === 'own' ? kv.tmuxconf : null,
    agent: has('agent'),
    hook: has('hook'),
    waAccount: has('waaccount'),
    waAdmin: has('waadmin'),
    usage: has('usagefresh') ? 'fresh' : has('usage') ? 'stale' : null,
    version: has('version') ? { layout: Number.isInteger(layout) ? layout : 0, release: kv.release || '' } : null,
    os: kv.os_ID ? { id: kv.os_ID, versionId: kv.os_VERSION_ID || '' } : null,
  };
}

// The three lines the server administrator runs as root to set the server up or bring it up to date.
function fixCommands(base = require('./update').GITHUB_RELEASES) {
  return [
    `curl -fLO ${base}/work-all-server.tar.gz && curl -fLO ${base}/SHA256SUMS`,
    'sha256sum -c --ignore-missing SHA256SUMS && tar xzf work-all-server.tar.gz',
    'sudo bash work-all-server/bootstrap.sh --admin <관리자 계정>',
  ];
}

// The connection test's checklist: { items, missing, version, fix }. items: { group, label, ok, text } where
// group is 필수 (tmux: without it the tmux mode cannot work), 권장, 선택 or 관리 (wa-admin members only).
// A missing 필수, 권장 or 관리 item, or a layout older than SERVER_LAYOUT, brings the fix commands; btop
// (선택) alone does not. A server without VERSION whose items are all there (set up by hand) is not nagged.
function serverReport(r) {
  const s = r.server || parseServer('');
  const items = [];
  const add = (group, label, ok, okText, missingText) => items.push({ group, label, ok, text: ok ? okText : missingText });
  add('필수', 'tmux', r.tmux, s.tmuxVersion || '있음', 'tmux 없음: 작업 서버 방식으로 쓸 수 없습니다. 서버에 tmux를 설치해야 합니다');
  add('권장', 'tmux 공용 설정', !!s.tmuxConf, s.tmuxConf === 'own' ? '직접 만든 /etc/tmux.conf (work-all 설정으로 바뀌지 않음)' : '/etc/tmux.conf',
    'tmux 공용 설정 없음: 마우스 스크롤·오른쪽 클릭 붙여넣기 등이 work-all과 맞지 않습니다');
  add('권장', 'work', r.work, '있음', 'work 없음: tmux에 바로 붙습니다(세션 이름 정리가 안 됨)');
  add('권장', 'AI agent 설치본', s.agent, '/srv/work-all/agent', 'AI agent 설치본 없음: 설정 > AI 프로그램 설치를 쓸 수 없습니다');
  add('권장', '알림 훅', s.hook, '/srv/work-all/hook', '알림 훅 없음: 응답 대기 표시·알림·자동 compact가 동작하지 않습니다');
  add('선택', 'btop', r.btop, '있음', 'btop 없음: btop 도구 창이 열리지 않습니다');
  if (s.waAdmin) {
    add('관리', '계정 관리 도구', s.waAccount, '/usr/local/sbin/wa-account', '계정 관리 도구 없음: 설정 > 계정 관리를 쓸 수 없습니다');
    add('관리', '사용량 수집', s.usage === 'fresh', '10분 안에 갱신됨', s.usage === 'stale'
      ? '사용량 수집이 멈췄습니다: usage.json이 10분 넘게 갱신되지 않았습니다(서버의 wa-usage.timer 확인)'
      : '사용량 수집 없음: 사용량 현황에 서버 집계가 나오지 않습니다');
  }
  const missing = items.filter((i) => !i.ok && i.group !== '선택').length;
  const old = !!s.version && s.version.layout < SERVER_LAYOUT;
  return {
    items, missing,
    version: s.version ? `layout ${s.version.layout}${s.version.release ? ` · release ${s.version.release}` : ''}` : '',
    os: s.os ? `${s.os.id} ${s.os.versionId}`.trim() : '',
    old: old ? '서버 구성이 오래됐습니다. 아래 명령을 다시 실행하면 갱신됩니다' : '',
    fix: missing || old ? fixCommands() : null,
  };
}

function parseTest(code, out, err) {
  if (!/^WA_OK$/m.test(out)) {
    return { ok: false, error: remote.classifySshError(err) || 'unreachable', detail: (err.trim().split('\n').pop() || `exit ${code}`) };
  }
  const r = { ok: true, tmux: /^tmux=1$/m.test(out), work: /^work=1$/m.test(out), btop: /^btop=1$/m.test(out), server: parseServer(out) };
  r.report = serverReport(r);
  return r;
}

// -> { ok, error?, detail?, tmux, work, btop, server?, report? }. Never prompts (BatchMode).
function testConnection(sshPath, profile, timeoutMs = 20000) {
  let file;
  let args;
  try { const L = remote.launch(sshPath, profile, { tty: false }); file = L.file; args = [...L.args, 'sh']; } catch (err) {
    return Promise.resolve({ ok: false, error: 'invalid', detail: err.message });
  }
  return new Promise((resolve) => {
    const p = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { p.kill(); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: 'nossh', detail: e.message }); });
    p.on('close', (code) => { clearTimeout(timer); resolve(parseTest(code, out, err)); });
    p.stdin.on('error', () => {});
    p.stdin.end(testScript(profile));
  });
}

// Creates the key pair when the private key file does not exist yet; returns the public key line.
function ensureKey(keygenPath, file) {
  return new Promise((resolve, reject) => {
    const done = () => {
      try { resolve(fs.readFileSync(file + '.pub', 'utf8').trim()); } catch (e) { reject(new Error('공개키를 읽을 수 없습니다: ' + file + '.pub')); }
    };
    if (fs.existsSync(file)) return done();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    execFile(keygenPath, ['-q', '-t', 'ed25519', '-N', '', '-f', file], { windowsHide: true }, (e) => (e ? reject(e) : done()));
  });
}

// Remote command that appends the key once. The key goes inside single quotes, so it may only hold
// the characters of a key line (no quotes; the comment is dropped when it has anything else).
function registerCommand(pub) {
  const m = /^((?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+) [A-Za-z0-9+/=]+)(?:\s+(.*))?$/.exec(String(pub).trim());
  if (!m) throw new Error('공개키 형식을 알 수 없습니다');
  const line = m[1] + (m[2] && /^[A-Za-z0-9@._+-]+$/.test(m[2]) ? ' ' + m[2] : '');
  return "umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && " +
    `{ grep -qxF '${line}' ~/.ssh/authorized_keys || echo '${line}' >> ~/.ssh/authorized_keys; } && echo WA_KEY_OK`;
}

// Registers `pub` with the account's password instead of a key, without a terminal for the user: one ssh
// on a pty (OpenSSH reads a password only from a terminal) that offers no keys, asks once
// (NumberOfPasswordPrompts=1) and gets the password typed by lib/sessions.passwordTyper. The remote side
// prints WA_AUTH_OK first, so a failure after logging in (authorized_keys not writable) is not taken for a
// wrong password. -> { ok, error?, detail? } with error:
//   'password'  the server refused the password   'noauth'  it does not take passwords (publickey only)
//   'remote'    logged in, but the registration failed   'hostkey' | 'unreachable' | 'nossh' | 'invalid'
//   'expired'   the password is right but must be changed first (lib/passwd.js change)
function registerWithPassword(sshPath, profile, pub, password, { spawnPty, timeoutMs = 30000 }) {
  const { passwordTyper, isPasswordPrompt, plainText } = require('./sessions');
  const { isExpired } = require('./passwd');
  let args;
  try { args = remote.sshArgs(profile, { tty: true }); } catch (err) { return Promise.resolve({ ok: false, error: 'invalid', detail: err.message }); }
  const target = args.pop(); // user@host stays last: options after it would be taken as the command
  args.push('-o', 'PreferredAuthentications=keyboard-interactive,password', '-o', 'PubkeyAuthentication=no',
    '-o', 'NumberOfPasswordPrompts=1', target, 'echo WA_AUTH_OK; ' + registerCommand(pub));
  const who = { user: profile.ssh.user, host: profile.ssh.host };
  return new Promise((resolve) => {
    let out = '';
    let typed = false;
    let again = false; // a prompt after the password was typed: wrong (keyboard-interactive, then password)
    let expired = false; // PAM wants a new password first: its "Current password:" is not a second login prompt
    let t;
    try { t = spawnPty(sshPath, args, { name: 'xterm-256color', cols: 160, rows: 30 }); } catch (err) {
      resolve({ ok: false, error: 'nossh', detail: err.message });
      return;
    }
    let tail = null; // the output since the password was typed
    const typer = passwordTyper(password, (x) => { typed = true; tail = ''; t.write(x); }, who, timeoutMs);
    const kill = () => { try { t.kill(); } catch { /* gone */ } };
    const timer = setTimeout(kill, timeoutMs);
    t.onData((d) => {
      out = (out + d).slice(-4000);
      if (!expired && isExpired(out)) { expired = true; kill(); return; }
      if (tail != null && !again && !expired) {
        tail = (tail + d).slice(-300);
        if (isPasswordPrompt(tail, who)) { again = true; kill(); }
      }
      typer(d);
    });
    // ConPTY may hand over the last output after the exit: judge a moment later.
    t.onExit(({ exitCode }) => setTimeout(() => {
      clearTimeout(timer);
      const authed = /WA_AUTH_OK/.test(out);
      if (/WA_KEY_OK/.test(out) || (authed && exitCode === 0)) { resolve({ ok: true }); return; }
      if (expired) { resolve({ ok: false, error: 'expired', detail: '' }); return; }
      const lines = plainText(out).split(/[\r\n]+/).map((x) => x.trim()).filter((x) => x && !/WA_AUTH_OK/.test(x));
      const detail = (lines.pop() || '').split(password).join('***').slice(0, 300); // never the password, even if echoed
      if (authed) { resolve({ ok: false, error: 'remote', detail }); return; }
      const kind = remote.classifySshError(out);
      const error = again || (kind === 'nokey' && typed) ? 'password' : kind === 'nokey' ? 'noauth' : kind || (typed ? 'password' : 'unreachable');
      resolve({ ok: false, error, detail });
    }, 150));
  });
}

module.exports = { SERVER_LAYOUT, keyPath, testScript, parseServer, serverReport, fixCommands, parseTest, testConnection, ensureKey, registerCommand, registerWithPassword };
