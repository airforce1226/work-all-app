// lib/sso.js: the PC half of SSO로 로그인 (PKCE, the authorize URL, the one-shot 127.0.0.1 listener).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');
const sso = require('../lib/sso');

const get = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); }).on('error', reject);
});

test('pkce: an unreserved verifier of 43-128 characters, its S256 challenge, a fresh state', () => {
  const a = sso.pkce(), b = sso.pkce();
  assert.match(a.verifier, /^[A-Za-z0-9_-]{43,128}$/);
  const want = crypto.createHash('sha256').update(a.verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.strictEqual(a.challenge, want);
  assert.notStrictEqual(a.state, b.state);
  assert.notStrictEqual(a.verifier, b.verifier);
});

test('authorizeUrl: Authentik\'s authorize path on the issuer\'s server, code flow with S256', () => {
  const u = new URL(sso.authorizeUrl({ issuer: 'https://sso.example/application/o/work-all/', clientId: 'work-all' },
    { redirect: 'http://127.0.0.1:5000/callback', challenge: 'c'.repeat(43), state: 's1' }));
  assert.strictEqual(u.origin + u.pathname, 'https://sso.example/application/o/authorize/');
  const q = Object.fromEntries(u.searchParams);
  assert.deepStrictEqual({ ...q, code_challenge: undefined }, { response_type: 'code', client_id: 'work-all', redirect_uri: 'http://127.0.0.1:5000/callback',
    scope: 'openid profile email groups department', code_challenge: undefined, code_challenge_method: 'S256', state: 's1', max_age: '300' });
});

test('authorizeUrl: never prompt=login, and max_age a positive number of seconds below the gate\'s 600 s', () => {
  // Authentik 2026.8 asks for the password twice on prompt=login when the browser had no SSO session, and reads
  // max_age=0 as unset (no re-authentication at all), so freshness comes from a positive max_age alone.
  const q = new URL(sso.authorizeUrl({ issuer: 'https://sso.example/', clientId: 'c' }, { redirect: 'http://127.0.0.1:1/callback', challenge: 'x', state: 's' })).searchParams;
  assert.strictEqual(q.has('prompt'), false);
  const age = Number(q.get('max_age'));
  assert.ok(Number.isInteger(age) && age > 0 && age < 600, `max_age ${q.get('max_age')}`);
});

test('listen: 127.0.0.1 only, 404 elsewhere, the code for the right state, then closed', async () => {
  const l = await sso.listen('st8');
  assert.match(l.redirect, /^http:\/\/127\.0\.0\.1:\d{4,5}\/callback$/);
  assert.strictEqual((await get(l.redirect.replace('/callback', '/x'))).status, 404);
  const waiting = l.wait();
  const r = await get(`${l.redirect}?code=abcdefgh123&state=st8`);
  assert.match(r.body, /로그인했습니다/);
  assert.strictEqual(await waiting, 'abcdefgh123');
  await assert.rejects(get(l.redirect)); // closed: refused or hung up
});

test('listen: a request with another state is ignored and the real answer still counts', async () => {
  const l = await sso.listen('mine');
  const waiting = l.wait();
  assert.strictEqual((await get(`${l.redirect}?code=abcdefgh&state=other`)).status, 400);
  await get(`${l.redirect}?code=realcode123&state=mine`);
  assert.strictEqual(await waiting, 'realcode123');
});

test('listen: an error answer or a bad code rejects with words for the person', async () => {
  for (const [q, re] of [['error=access_denied&state=s', /관리자에게 계정 요청/], ['error=server_error&state=s', /server_error/], ['code=a%20b&state=s', /읽지 못했습니다/]]) {
    const l = await sso.listen('s');
    const waiting = l.wait();
    waiting.catch(() => {}); // checked below, once the browser's request is answered
    await get(`${l.redirect}?${q}`);
    await assert.rejects(waiting, re, q);
  }
});

test('listen: gives up after the time limit', async () => {
  const l = await sso.listen('s', { timeoutMs: 50 });
  await assert.rejects(l.wait(), /시간이 지났습니다/);
});

test('checkAnswer keeps a well-formed user only', () => {
  const re = /^[a-z][a-z0-9_]{1,31}$/;
  assert.deepStrictEqual(sso.checkAnswer({ user: 'hong_gd', name: '홍길동', created: true }, re), { user: 'hong_gd', name: '홍길동', created: true });
  assert.deepStrictEqual(sso.checkAnswer({ user: 'hong_gd' }, re), { user: 'hong_gd', name: '', created: false });
  for (const bad of [null, {}, { user: 'Root' }, { user: '../x' }]) assert.throws(() => sso.checkAnswer(bad, re), /읽지 못했습니다/);
});

test('cancel ends the wait with the given message', async () => {
  const sso = require('../lib/sso');
  const l = await sso.listen('state-x', { timeoutMs: 5000 });
  const waiting = l.wait();
  l.cancel('창을 닫았습니다');
  await assert.rejects(waiting, /창을 닫았습니다/);
});
