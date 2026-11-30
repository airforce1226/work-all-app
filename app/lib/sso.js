// SSO로 로그인 (internal builds with an edition.json sso block): the PC half of the authorization-code flow with
// PKCE. The browser signs in at Authentik and comes back to a one-shot listener on 127.0.0.1; the code goes to the
// work server's gate (server/wa-gate `sso`), which exchanges it with the client secret only the server holds,
// checks the person's group and makes or links the account. The PC never sees a token or the secret.
'use strict';

const crypto = require('crypto');
const http = require('http');

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// { verifier, challenge, state }: 64 random bytes for the verifier (86 characters), S256 challenge, a state.
function pkce() {
  const verifier = b64url(crypto.randomBytes(64));
  return { verifier, challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), state: b64url(crypto.randomBytes(24)) };
}

// A sign-in older than this is asked again. Below the gate's FRESH (600 s, server/wa-account), which checks
// auth_time, so the code exchange after it never makes a just-accepted sign-in too old.
const MAX_AGE_S = 300;

// Authentik's endpoints sit at fixed paths under the server: /application/o/authorize/ for every application.
// No prompt=login: Authentik 2026.8 then asks for the password twice when the browser had no SSO session (it forces
// a second login after the first). max_age=0 is no substitute, Authentik reads 0 as unset. A positive max_age
// re-authenticates an older session once and lets a sign-in made seconds ago through.
function authorizeUrl(sso, { redirect, challenge, state }) {
  const u = new URL('/application/o/authorize/', sso.issuer);
  u.search = new URLSearchParams({ response_type: 'code', client_id: sso.clientId, redirect_uri: redirect, scope: 'openid profile email groups department',
    code_challenge: challenge, code_challenge_method: 'S256', state, max_age: String(MAX_AGE_S) }).toString();
  return u.toString();
}

const PAGE = (title, text) => `<!doctype html><meta charset="utf-8"><title>work-all</title>
<body style="font-family:'Malgun Gothic',sans-serif;background:#1e1e1e;color:#ddd;display:grid;place-items:center;height:90vh">
<div style="text-align:center"><h2 style="color:#fff">${title}</h2><p>${text}</p></div>`;

// Listens once on 127.0.0.1 (a free port) for /callback. -> { redirect, wait(): Promise<code>, close(), cancel(message) }.
// wait() rejects on an error answer, a wrong state or after timeoutMs; any other path gets 404 and is ignored.
function listen(state, { timeoutMs = 5 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    let done, fail;
    const result = new Promise((res, rej) => { done = res; fail = rej; });
    result.catch(() => {}); // handled by wait()'s caller
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (req.method !== 'GET' || u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
      const q = u.searchParams;
      // Not this login's answer (another page or process poking the port): ignored, the real one may still come.
      if (q.get('state') !== state) { res.writeHead(400); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      if (q.get('error')) {
        res.end(PAGE('로그인하지 못했습니다', 'work-all로 돌아가 안내를 확인하세요.'));
        fail(new Error(q.get('error') === 'access_denied' ? '이 SSO 계정은 work-all을 쓸 수 없습니다. 관리자에게 계정 요청을 이용하세요'
          : `SSO 로그인이 끝나지 않았습니다(${String(q.get('error')).slice(0, 60)})`));
        return;
      }
      const code = q.get('code') || '';
      if (!/^[A-Za-z0-9._~-]{8,1024}$/.test(code)) { res.end(PAGE('로그인하지 못했습니다', 'work-all로 돌아가 다시 시도하세요.')); fail(new Error('SSO 로그인 응답을 읽지 못했습니다')); return; }
      res.end(PAGE('로그인했습니다', '이 창을 닫고 work-all로 돌아가세요.'));
      done(code);
    });
    const timer = setTimeout(() => fail(new Error('SSO 로그인을 기다리다 시간이 지났습니다. 다시 눌러 주세요')), timeoutMs);
    const close = () => { clearTimeout(timer); server.close(); server.closeAllConnections(); };
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const redirect = `http://127.0.0.1:${server.address().port}/callback`;
      // cancel(message): wait() rejects with it (the login window was closed, a second click).
      resolve({ redirect, wait: () => result.finally(close), close, cancel: (message) => { fail(new Error(message)); close(); } });
    });
  });
}

// What the gate sends back for a finished SSO login: { user, name, created }.
function checkAnswer(v, userRe) {
  if (!v || typeof v !== 'object' || typeof v.user !== 'string' || !userRe.test(v.user)) throw new Error('서버의 답을 읽지 못했습니다');
  return { user: v.user, name: typeof v.name === 'string' ? v.name.slice(0, 60) : '', created: v.created === true };
}

module.exports = { pkce, authorizeUrl, listen, checkAnswer };
