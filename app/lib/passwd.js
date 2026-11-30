// A server account's password change over ssh on a pty, answering PAM's prompts: the forced change of an
// expired password (a new account's initial password, an admin reset: `chage -d 0`), which sshd runs before any command,
// and `passwd` asked for by the user (도구 > 비밀번호 변경). Passwords are typed into the pty only: never an
// argument, never logged; server lines shown to the user have them masked.
'use strict';
const remote = require('./remote');
const { isPasswordPrompt, plainText } = require('./sessions');

// sshd / PAM saying the password must be changed before anything runs (with a terminal it then asks; without
// one, a key login ends with "Password change required but no TTY available").
const EXPIRED_RE = /You are required to change your password immediately|Your password has expired|Password change required but no TTY available|You must change your password now/i;
const isExpired = (text) => EXPIRED_RE.test(plainText(text));

const OK_RE = /password updated successfully|all authentication tokens updated successfully/i;
// passwd / pam_unix / pam_pwquality refusals, shown as the server wrote them.
const FAIL_RE = /BAD PASSWORD|Authentication token manipulation error|Password unchanged|You must choose a longer password|do not match|maximum number of retries|password change failed|Authentication failure|is too (?:similar|simple|short)|too short|palindrome|case changes only|dictionary/i;

// What the last line of the output asks for: 'current', 'new', 'retype' (PAM), 'login' (ssh's own password
// prompt for `target`), or null.
function promptKind(text, target) {
  const last = plainText(text).split(/[\r\n]/).pop().trim();
  if (/^(?:\(current\) UNIX password|Current password):$/i.test(last)) return 'current';
  if (/^(?:Enter )?new (?:UNIX )?password:$/i.test(last)) return 'new';
  if (/^Retype new (?:UNIX )?password:$/i.test(last)) return 'retype';
  if (isPasswordPrompt(text, target)) return 'login';
  return null;
}

// -> { ok, error?, detail }. error: 'refused' (PAM said no: detail has its lines), 'login' (the login password
// was refused), 'hostkey' | 'unreachable', 'failed' (no answer either way). secrets are masked in detail.
function parseResult(out, { secrets = [], repeated = null, exitCode = null } = {}) {
  const text = plainText(out);
  const mask = (s) => secrets.filter(Boolean).reduce((x, p) => x.split(p).join('***'), s);
  const lines = text.split(/[\r\n]+/).map((x) => x.trim()).filter(Boolean).map(mask);
  if (OK_RE.test(text)) return { ok: true, detail: lines.filter((l) => OK_RE.test(l)).pop() || '' };
  const fails = [...new Set(lines.filter((l) => FAIL_RE.test(l)))];
  if (repeated === 'login') return { ok: false, error: 'login', detail: '' };
  if (fails.length || repeated) return { ok: false, error: 'refused', detail: fails.join(' / ') };
  const kind = remote.classifySshError(text);
  if (kind === 'nokey') return { ok: false, error: 'login', detail: '' };
  if (kind && kind !== 'expired') return { ok: false, error: kind, detail: lines.pop() || '' };
  return { ok: false, error: 'failed', detail: lines.pop() || (exitCode != null ? `exit ${exitCode}` : '') };
}

// An ssh output handler typing the answer to each prompt once: `login` at ssh's password prompt, `current`,
// then `next` twice (new, retype). A prompt asked a second time (PAM refused the new one and asks again, or a
// wrong login) stops it: onStop(kind) kills the connection. -> handler(data)
function conversation({ login, current, next }, write, target, onStop) {
  const answers = { login, current, new: next, retype: next };
  const asked = new Set();
  let seen = '';
  let stopped = false;
  return (d) => {
    if (stopped) return;
    seen = (seen + d).slice(-400);
    const kind = promptKind(seen, target);
    if (!kind) return;
    seen = '';
    if (asked.has(kind) || answers[kind] == null) { stopped = true; onStop(kind); return; }
    asked.add(kind);
    write(answers[kind] + '\r');
  };
}

// The change itself. command: what runs after the login ('true' when only the forced change of an expired
// password is wanted, 'LC_ALL=C passwd' to change it on request). login: the password for ssh's prompt (when
// no key works yet). -> parseResult's { ok, error?, detail }
function change(sshPath, profile, { login, current, next, command = 'true', spawnPty, timeoutMs = 45000 }) {
  let args;
  try { args = remote.sshArgs(profile, { tty: true }); } catch (err) { return Promise.resolve({ ok: false, error: 'invalid', detail: err.message }); }
  const target = args.pop();
  args.push('-o', 'NumberOfPasswordPrompts=1', target, command);
  const who = { user: profile.ssh.user, host: profile.ssh.host };
  return new Promise((resolve) => {
    let t;
    try { t = spawnPty(sshPath, args, { name: 'xterm-256color', cols: 160, rows: 30 }); } catch (err) {
      resolve({ ok: false, error: 'nossh', detail: err.message });
      return;
    }
    let out = '';
    let repeated = null;
    const kill = () => { try { t.kill(); } catch { /* gone */ } };
    const timer = setTimeout(kill, timeoutMs);
    const talk = conversation({ login, current, next }, (x) => t.write(x), who, (kind) => { repeated = kind; setTimeout(kill, 300); });
    t.onData((d) => { out = (out + d).slice(-8000); talk(d); });
    // ConPTY may hand over the last output after the exit: judge a moment later.
    t.onExit(({ exitCode }) => setTimeout(() => {
      clearTimeout(timer);
      resolve(parseResult(out, { secrets: [login, current, next], repeated, exitCode }));
    }, 150));
  });
}

// A new password the prompts can take: not empty, one line, printable.
function checkNew(pw) {
  if (typeof pw !== 'string' || !pw) throw new Error('새 비밀번호를 입력하세요');
  if ([...pw].length > 128) throw new Error('비밀번호는 128자 이내여야 합니다');
  if (/[\x00-\x1f\x7f]/.test(pw)) throw new Error('비밀번호에 줄바꿈이나 제어 문자는 쓸 수 없습니다');
  return pw;
}

const ERRORS = {
  login: '현재 비밀번호로 서버에 로그인하지 못했습니다. 현재 비밀번호를 확인하세요.',
  refused: '서버가 새 비밀번호를 받지 않았습니다.',
  hostkey: '서버의 호스트 키가 바뀌었거나 확인할 수 없습니다.',
  unreachable: '서버에 접속하지 못했습니다.',
  nossh: 'OpenSSH 클라이언트를 실행하지 못했습니다.',
  invalid: '서버 접속 정보가 올바르지 않습니다.',
  failed: '비밀번호를 바꾸지 못했습니다.',
};
// The message for a failed change: ours, then the server's own lines as they are.
const message = (r) => (ERRORS[r.error] || ERRORS.failed) + (r.detail ? ` 서버: ${r.detail}` : '');

// The passwords kept on this PC for one account (user, host; any port): credentials.json keys
// ("user@host:port") and saved SSH sessions holding one. samePort: the account's own port (another port may
// be another sshd, so the page leaves those unticked). -> [{ id: 'cred:<key>' | 'ses:<id>', label, samePort }]
function copiesFor(user, host, port, credKeys, sessions) {
  const h = String(host).toLowerCase();
  const own = Number(port) || 22;
  const copies = [];
  for (const k of credKeys) {
    const m = /^(.*)@([^@:]+):(\d+)$/.exec(k);
    if (m && m[1] === user && m[2].toLowerCase() === h) copies.push({ id: 'cred:' + k, label: `서버 접속·업데이트 계정 (${k})`, samePort: Number(m[3]) === own });
  }
  for (const s of sessions) {
    if (s.kind !== 'rdp' && s.password && s.user === user && String(s.host).toLowerCase() === h) {
      const p = Number(s.port) || 22;
      copies.push({ id: 'ses:' + s.id, label: `SSH 세션 ${s.folder ? s.folder + '/' : ''}${s.name} (포트 ${p})`, samePort: p === own });
    }
  }
  return copies;
}

module.exports = { copiesFor, isExpired, promptKind, parseResult, conversation, change, checkNew, message, EXPIRED_RE };
