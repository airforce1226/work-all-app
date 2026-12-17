// lib/outside-signin.js: 회사 밖에서 시작 (AI Flow 로그인) — the sign-in page URL, the one-shot listener's words and
// the code exchange.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const sso = require('../lib/sso');
const outside = require('../lib/outside-signin');

const get = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); }).on('error', reject);
});
const ORIGIN = 'https://flow.example';
const answer = (over = {}) => ({ access_token: 'aps_workall_signin_' + 'x'.repeat(40), token_type: 'Bearer',
  expires_at: new Date(Date.now() + 30 * 86400e3).toISOString(), username: 'hong', display_name: '홍길동', ...over });

test('signinUrl: AI Flow\'s /work-all/signin with the loopback redirect, the state and an S256 challenge as AI Flow checks them', () => {
  const pk = sso.pkce();
  const u = new URL(outside.signinUrl(ORIGIN, { redirect: 'http://127.0.0.1:51234/callback', challenge: pk.challenge, state: pk.state }));
  assert.strictEqual(u.origin + u.pathname, `${ORIGIN}/work-all/signin`);
  assert.deepStrictEqual(Object.fromEntries(u.searchParams), { redirect_uri: 'http://127.0.0.1:51234/callback', state: pk.state,
    code_challenge: pk.challenge, code_challenge_method: 'S256' });
  // The contract's rules for the page's parameters (aps-ai A.1) and the verifier (A.2).
  assert.match(u.searchParams.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/callback$/);
  assert.match(pk.state, /^[A-Za-z0-9_-]{16,128}$/);
  assert.match(pk.challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.match(pk.verifier, /^[A-Za-z0-9._~-]{43,128}$/);
});

test('listen with AI Flow\'s words: the code for the right state; 취소 on AI Flow (access_denied) says it was cancelled', async () => {
  const l = await sso.listen('state-0123456789ab', { texts: outside.LISTEN_TEXTS });
  const waiting = l.wait();
  assert.strictEqual((await get(`${l.redirect}?code=abcdefgh123&state=other`)).status, 400, 'another state is ignored');
  await get(`${l.redirect}?code=abcdefgh123&state=state-0123456789ab`);
  assert.strictEqual(await waiting, 'abcdefgh123');

  for (const [q, re] of [['error=access_denied', /^AI Flow에서 로그인을 취소했습니다/], ['error=server_error', /AI Flow 로그인이 끝나지 않았습니다\(server_error\)/],
    ['code=a%20b', /AI Flow 로그인 응답을 읽지 못했습니다/]]) {
    const m = await sso.listen('s'.repeat(16), { texts: outside.LISTEN_TEXTS });
    const w = m.wait();
    w.catch(() => {}); // checked below, once the browser's request is answered
    await get(`${m.redirect}?${q}&state=${'s'.repeat(16)}`);
    await assert.rejects(w, (e) => re.test(e.message) && !/SSO/.test(e.message), q);
  }
  const late = await sso.listen('s'.repeat(16), { texts: outside.LISTEN_TEXTS, timeoutMs: 20 });
  await assert.rejects(late.wait(), /AI Flow 로그인을 5분 동안 기다렸지만/);
});

test('listen keeps the SSO words by default', async () => {
  const l = await sso.listen('s');
  const w = l.wait();
  w.catch(() => {});
  await get(`${l.redirect}?error=access_denied&state=s`);
  await assert.rejects(w, /이 SSO 계정은 work-all을 쓸 수 없습니다/);
});

test('exchange: code, verifier and redirect to /signin/token; the token, its expiry and who signed in come back', async () => {
  const seen = [];
  const fetch = async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify(answer()), { status: 200 }); };
  const t = await outside.exchange(ORIGIN, { code: 'c0de', verifier: 'v'.repeat(43), redirect: 'http://127.0.0.1:1/callback' }, { fetch });
  assert.strictEqual(seen[0].url, `${ORIGIN}/api/v1/code-agents/work-all/signin/token`);
  assert.strictEqual(seen[0].init.method, 'POST');
  assert.strictEqual(seen[0].init.headers.Authorization, undefined, 'no auth on the exchange');
  assert.deepStrictEqual(JSON.parse(seen[0].init.body), { code: 'c0de', code_verifier: 'v'.repeat(43), redirect_uri: 'http://127.0.0.1:1/callback' });
  assert.strictEqual(t.token, answer().access_token);
  assert.deepStrictEqual([t.username, t.displayName], ['hong', '홍길동']);
  assert.ok(Date.parse(t.expiresAt) > Date.now());
});

test('exchange: AI Flow\'s Korean detail, a network failure, silence and odd answers each say what to do', async () => {
  const call = (fetch, o) => outside.exchange(ORIGIN, { code: 'c', verifier: 'v', redirect: 'r' }, { fetch, ...o });
  await assert.rejects(call(async () => new Response(JSON.stringify({ detail: '로그인 코드가 만료됐습니다.' }), { status: 400 })),
    (e) => e.message === '로그인 코드가 만료됐습니다.' && e.status === 400);
  await assert.rejects(call(async () => new Response('busy', { status: 429 })), /AI Flow가 로그인을 처리하지 못했습니다 \(HTTP 429\)/);
  await assert.rejects(call(async () => { throw new TypeError('fetch failed'); }), /AI Flow\(flow\.example\)에 연결하지 못했습니다/);
  await assert.rejects(call(() => new Promise(() => {}), { timeoutMs: 20 }), /AI Flow가 답하지 않았습니다/);
  for (const bad of [null, [], answer({ access_token: 'aps_agent_device_' + 'x'.repeat(40) }), answer({ access_token: 'aps_workall_signin_x\ny'.padEnd(60, 'z') }),
    answer({ token_type: 'bearer' }), answer({ expires_at: '2000-01-01T00:00:00Z' }), answer({ expires_at: 'soon' }), answer({ username: '' })]) {
    await assert.rejects(call(async () => new Response(JSON.stringify(bad), { status: 200 })), /AI Flow의 답을 이해하지 못했습니다/, JSON.stringify(bad));
  }
});

test('AI Flow\'s real shapes pass: a JWT code (~400 chars) and aps_workall_signin_ + JWT (up to 256 chars)', async () => {
  const b64 = (n) => 'eyJ' + 'aB3_-'.repeat(Math.ceil(n / 5)).slice(0, n - 3);
  const jwt = (n) => `${b64(36)}.${b64(n - 36 - 44 - 2)}.${b64(44)}`;
  const code = jwt(400);
  const l = await sso.listen('s'.repeat(16), { texts: outside.LISTEN_TEXTS });
  const w = l.wait();
  await get(`${l.redirect}?code=${encodeURIComponent(code)}&state=${'s'.repeat(16)}`);
  assert.strictEqual(await w, code);
  const token = 'aps_workall_signin_' + jwt(256 - 19);
  assert.strictEqual(token.length, 256);
  assert.strictEqual(outside.checkToken(answer({ access_token: token })).token, token);
  await assert.rejects(outside.exchange(ORIGIN, { code, verifier: 'v'.repeat(86), redirect: 'r' },
    { fetch: async () => new Response(JSON.stringify({ detail: [{ msg: 'too long' }] }), { status: 422 }) }), /AI Flow가 로그인을 처리하지 못했습니다 \(HTTP 422\)/,
  'a 422 with a list detail gets our words');
});
