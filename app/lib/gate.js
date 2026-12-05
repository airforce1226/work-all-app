// 관리자에게 계정 요청 (internal builds): the form's checks and the calls to the work server's account-less
// gate (server/wa-gate, the forced command of account wa-gate) over BatchMode ssh with the build's gate key.
// The PC sends its name, the chosen ID, the SHA-512 hash of the chosen password (lib/shacrypt.js) and its own
// public key; the password itself stays on the PC. The server checks everything again (wa-gate, then wa-account).
'use strict';
const { spawn } = require('child_process');
const crypto = require('crypto');
const remote = require('./remote');
const platform = require('./platform').current;
// This PC's ed25519 key file, as people know its path on this OS.
const keyHint = `${platform.sshDirHint}${platform.isWindows ? '\\' : '/'}id_ed25519`;

// The account name rule and the company-id mapping are shared with the page (renderer/common.js).
const { ACCOUNT_RE: USER_RE, accountName } = require('../renderer/common');
// Same as server/wa-account's RESERVED plus the system names it refuses for requests.
const RESERVED = new Set(['root', 'admin', 'sudo', 'wheel', 'docker', 'workshare', 'users', 'wa-admin', 'wa-user', 'lxd', 'incus', 'libvirt',
  'kvm', 'disk', 'adm', 'shadow', 'staff', 'nobody', 'daemon', 'bin', 'sys', 'sync', 'games', 'man', 'lp', 'mail', 'news', 'uucp', 'proxy',
  'backup', 'list', 'irc', 'operator', 'administrator', 'guest', 'test', 'git', 'gitlab', 'postgres', 'mysql']);
const MIN_PASSWORD = 8;
const VERBS = ['request', 'status', 'sso'];
const ID_RE = /^[0-9a-f]{16}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

// The request form -> { name, user, password }. Throws the reason (Korean) for the page.
function checkForm(f) {
  const name = String((f && f.name) || '').trim();
  const user = String((f && f.user) || '').trim();
  const password = String((f && f.password) || '');
  if (!name || [...name].length > 40 || /[\x00-\x1f\x7f<>]/.test(name)) throw new Error('이름은 1~40자로 입력하세요');
  if (!USER_RE.test(user)) throw new Error('ID는 영문 소문자로 시작하고 소문자·숫자·_ 2~32자여야 합니다');
  if (RESERVED.has(user)) throw new Error(`쓸 수 없는 ID입니다: ${user}`);
  if ([...password].length < MIN_PASSWORD) throw new Error(`비밀번호는 ${MIN_PASSWORD}자 이상이어야 합니다`);
  if ([...password].length > 128) throw new Error('비밀번호는 128자 이내여야 합니다');
  if (/[\x00-\x1f\x7f]/.test(password)) throw new Error('비밀번호에 줄바꿈이나 제어 문자는 쓸 수 없습니다');
  if (f.password2 != null && String(f.password2) !== password) throw new Error('비밀번호 확인이 다릅니다');
  if (password.toLowerCase().includes(user)) throw new Error('비밀번호에 ID를 넣지 마세요');
  return { name, user, password };
}

// This PC's public key as the gate takes it: an ssh-ed25519 line, its comment kept only when plain (a
// Windows user name in Korean would not pass).
function pubkeyLine(pub) {
  const m = /^(ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43})(?:\s+(\S.*))?$/.exec(String(pub).trim());
  if (!m) throw new Error(`이 PC의 SSH 키가 ed25519가 아닙니다. ${keyHint} 키가 필요합니다`);
  return m[1] + (m[2] && /^[A-Za-z0-9@._+-]{1,64}$/.test(m[2]) ? ' ' + m[2] : '');
}

// The confirmation code of a public key: the first 12 hex digits of its SHA-256 fingerprint in groups of four
// (server/wa-account computes the same). The requester's 승인 대기 중 screen and the admin's 요청 list show it,
// so the admin can check by phone that the request came from that person's PC.
function confirmCode(pub) {
  const m = /^ssh-ed25519 ([A-Za-z0-9+/]+=*)/.exec(String(pub).trim());
  if (!m) return '';
  const h = crypto.createHash('sha256').update(Buffer.from(m[1], 'base64')).digest('hex').slice(0, 12).toUpperCase();
  return h.match(/.{4}/g).join('-');
}

// The ssh arguments of one gate call: the edition's host and port, only its pinned host keys (knownHosts, the
// file lib/edition.js knownHostsFile writes), the gate account and key, the verb last.
function gateArgs(ed, keyFile, verb, knownHosts) {
  if (!VERBS.includes(verb)) throw new Error('unknown gate verb');
  if (!knownHosts) throw new Error('the gate needs the pinned host keys');
  const ssh = { host: ed.server.host, port: ed.server.port, user: ed.gate.user, identityFile: keyFile, knownHostsFile: knownHosts };
  return [...remote.sshArgs({ ssh }, { tty: false }), verb];
}

const SSH_ERRORS = {
  unreachable: '작업 서버에 접속하지 못했습니다. 회사 네트워크(VPN)에 연결돼 있는지 확인하세요',
  hostkey: '작업 서버가 이 빌드에 적힌 서버 키와 다릅니다. 다른 서버로 연결됐을 수 있으니 진행하지 말고 관리자에게 알려 주세요',
  nokey: '작업 서버가 계정 요청 창구를 받지 않았습니다. 관리자에게 알려 주세요(wa-gate 설치 확인)',
};

// The gate's one JSON line -> its object; its {"error"} or no answer -> an Error with the reason.
function parseAnswer(code, out, err) {
  const line = String(out).split(/\r?\n/).reverse().find((l) => l.startsWith('{'));
  let v = null;
  if (line) { try { v = JSON.parse(line); } catch { v = null; } }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    if (typeof v.error === 'string') throw new Error(v.error.slice(0, 300));
    if (code === 0) return v;
  }
  const kind = remote.classifySshError(err);
  if (code === 127 || /ENOENT/.test(String(err))) throw new Error('OpenSSH 클라이언트가 없습니다. 설정 > 앱 > 선택적 기능에서 OpenSSH 클라이언트를 추가하세요');
  throw new Error(SSH_ERRORS[kind] || SSH_ERRORS.unreachable);
}

// One gate call: `body` as JSON on stdin. -> the answer object, or throws the reason.
function call(sshPath, ed, keyFile, knownHosts, verb, body, timeoutMs = 30000) {
  const args = gateArgs(ed, keyFile, verb, knownHosts);
  return new Promise((resolve, reject) => {
    const p = spawn(sshPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.stdout.on('data', (d) => { out = (out + d).slice(-16000); });
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.on('error', (e) => { clearTimeout(timer); reject(new Error(e.code === 'ENOENT' ? 'OpenSSH 클라이언트가 없습니다. 설정 > 앱 > 선택적 기능에서 OpenSSH 클라이언트를 추가하세요' : e.message)); });
    p.on('close', (code) => {
      clearTimeout(timer);
      try { resolve(parseAnswer(code, out, err)); } catch (e) { e.sshError = String(err).slice(-600); reject(e); } // for the app log
    });
    p.stdin.on('error', () => {});
    p.stdin.end(JSON.stringify(body));
  });
}

// What the PC keeps of a pending request (userData\account-request.json; token and password encrypted by
// the caller) -> the same fields checked, or null for a file that is not one.
function checkSaved(r) {
  if (!r || typeof r !== 'object' || !ID_RE.test(String(r.id || '')) || !USER_RE.test(String(r.user || ''))) return null;
  if (typeof r.token !== 'string' || !r.token || typeof r.host !== 'string' || !Number.isInteger(r.port)) return null;
  return r;
}

// The gate's status answer -> { state, reason, user } (state pending | approved | rejected).
function checkStatus(v) {
  const state = ['pending', 'approved', 'rejected'].includes(v && v.state) ? v.state : null;
  if (!state) throw new Error('서버의 답을 읽지 못했습니다');
  return { state, reason: typeof v.reason === 'string' ? v.reason.slice(0, 200) : '', user: typeof v.user === 'string' ? v.user : '' };
}

module.exports = { USER_RE, accountName, confirmCode, ID_RE, TOKEN_RE, MIN_PASSWORD, checkForm, pubkeyLine, gateArgs, parseAnswer, call, checkSaved, checkStatus };
