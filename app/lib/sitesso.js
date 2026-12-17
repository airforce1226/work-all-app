// SSO로 로그인, the company site's half (internal builds): the code, the PKCE verifier, the redirect and this PC's
// public key go over HTTPS to POST <siteOrigin>/site/sso, which exchanges the code with the secret only the server
// holds and checks the group. Its answer is route local (this person works on this PC: no server, no account) or
// route server with the account and the work server's address and host keys (lib/siteserver.js); `existing` marks
// an account made before SSO, which gets no key and signs in with its password.
'use strict';
const siteserver = require('./siteserver');
const platform = require('./platform').current;

const NO_SITE = '사내 서버(workall)에 연결하지 못했습니다. 회사 네트워크나 VPN을 확인하세요';
const NO_ANSWER = '사내 서버(workall)가 답하지 않았습니다. 잠시 뒤 다시 회사 계정(SSO)으로 시작을 누르세요';
const BAD_ANSWER = '사내 서버의 답을 이해하지 못했습니다';
const MAX_ANSWER = 64 * 1024;

// This PC's ed25519 key file, as people know its path on this OS.
const keyHint = `${platform.sshDirHint}${platform.isWindows ? '\\' : '/'}id_ed25519`;

// This PC's public key as the site takes it: an ssh-ed25519 line, its comment kept only when plain (a Windows
// user name in Korean would not pass).
function pubkeyLine(pub) {
  const m = /^(ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43})(?:\s+(\S.*))?$/.exec(String(pub).trim());
  if (!m) throw new Error(`이 PC의 SSH 키가 ed25519가 아닙니다. ${keyHint} 키가 필요합니다`);
  return m[1] + (m[2] && /^[A-Za-z0-9@._+-]{1,64}$/.test(m[2]) ? ' ' + m[2] : '');
}

// One call: `body` as JSON to <origin>/site/sso with `fetch` (Electron's net.fetch in the app). -> the answer
// object, or throws the reason: the site's own {"error"} (a 400, or the 502 of its login helper), else ours. The
// site may take up to ~55 s (its proxy allows 60 s), hence the 70 s default.
// route: another path of the site that answers the same way (/site/report-token, /site/report of 오류 신고). An
// error answer's `code` (e.g. 'token': the report token was refused) comes along as err.code, its HTTP status as
// err.status. headers: more request headers (the report token's).
async function call(origin, body, { fetch, timeoutMs = 70000, route = '/site/sso', headers = {} } = {}) {
  const url = `${String(origin).replace(/\/+$/, '')}${route}`;
  const ac = new AbortController();
  let timer;
  // Electron's net.fetch may not end on an abort: the timer rejects on its own as well.
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => { ac.abort(); reject(new Error(NO_ANSWER)); }, timeoutMs);
  });
  const run = async () => {
    let res;
    try {
      res = await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal, redirect: 'error' });
    } catch (err) {
      if (ac.signal.aborted) throw new Error(NO_ANSWER);
      const e = new Error(NO_SITE);
      e.cause = err;
      throw e;
    }
    let text;
    // answered: the site sent its status before the body broke off, so it may have acted on the request already.
    try { text = await res.text(); } catch { throw Object.assign(new Error(ac.signal.aborted ? NO_ANSWER : NO_SITE), { answered: true }); }
    let v = null;
    if (text.length <= MAX_ANSWER) { try { v = JSON.parse(text); } catch { v = null; } }
    const obj = v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    if (res.status !== 200) {
      if (obj && typeof obj.error === 'string' && obj.error.trim()) {
        const e = new Error(obj.error.trim().slice(0, 300));
        if (typeof obj.code === 'string' && /^[a-z]{1,20}$/.test(obj.code)) e.code = obj.code;
        e.status = res.status;
        throw e;
      }
      const e = new Error(`사내 서버가 요청을 처리하지 못했습니다 (HTTP ${res.status})`);
      e.status = res.status;
      throw e;
    }
    if (!obj) throw new Error(BAD_ANSWER);
    return obj;
  };
  try { return await Promise.race([run(), late]); } finally { clearTimeout(timer); }
}

// The site's answer -> { route: 'local' } or { route: 'server', user, name, created, existing, server }. Any other
// shape throws: a fault must never pass for either route (a local answer that carries a server is one).
function checkAnswer(a, userRe) {
  const bad = () => new Error(BAD_ANSWER);
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw bad();
  if (a.route === 'local') {
    if ('server' in a || 'user' in a) throw bad();
    return { route: 'local' };
  }
  if (a.route !== 'server' || typeof a.user !== 'string' || !userRe.test(a.user)) throw bad();
  if (a.created != null && typeof a.created !== 'boolean') throw bad();
  if (a.existing != null && typeof a.existing !== 'boolean') throw bad();
  if (a.name != null && typeof a.name !== 'string') throw bad();
  let server;
  try { server = siteserver.normalize(a.server); } catch { throw bad(); }
  const existing = a.existing === true;
  return { route: 'server', user: a.user, name: existing ? '' : String(a.name || '').slice(0, 60), created: !existing && a.created === true, existing, server };
}

module.exports = { NO_SITE, NO_ANSWER, BAD_ANSWER, pubkeyLine, call, checkAnswer };
