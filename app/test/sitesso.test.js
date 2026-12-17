// lib/sitesso.js: the SSO first login's call to the company site (POST <siteOrigin>/site/sso) and the check of
// its answer: route local, or route server with the work server's address and host keys.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const S = require('../lib/sitesso');
const { ACCOUNT_RE } = require('../renderer/common');

const K = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample';
const SERVER = { host: '192.0.2.10', port: 22, hostKeys: [K] };
const BODY = { code: 'c0de', verifier: 'v'.repeat(43), redirect: 'http://127.0.0.1:5000/cb', pubkey: 'ssh-ed25519 AAAA me' };

// A local stand-in for the site: answers every request with `status` and `body` (a string is sent as is).
async function site(status, body) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, type: req.headers['content-type'], body: b });
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { origin: `http://127.0.0.1:${srv.address().port}`, seen, close: () => new Promise((r) => srv.close(r)) };
}

const opts = { fetch: (u, i) => fetch(u, i), timeoutMs: 5000 };
const answer = async (status, body) => {
  const s = await site(status, body);
  try { return S.checkAnswer(await S.call(s.origin, BODY, opts), ACCOUNT_RE); } finally { await s.close(); }
};

test('call POSTs the body as JSON to <origin>/site/sso', async () => {
  const s = await site(200, { route: 'local' });
  try {
    assert.deepStrictEqual(await S.call(`${s.origin}/`, BODY, opts), { route: 'local' });
    assert.strictEqual(s.seen.length, 1);
    assert.deepStrictEqual({ ...s.seen[0], body: JSON.parse(s.seen[0].body) }, { method: 'POST', url: '/site/sso', type: 'application/json', body: BODY });
  } finally { await s.close(); }
});

test('a local answer -> route local', async () => {
  assert.deepStrictEqual(await answer(200, { route: 'local' }), { route: 'local' });
});

test('a server answer -> the account and the work server, existing false', async () => {
  assert.deepStrictEqual(await answer(200, { route: 'server', user: 'hong_gd', name: '홍길동', created: true, server: SERVER }),
    { route: 'server', user: 'hong_gd', name: '홍길동', created: true, existing: false, server: SERVER });
  assert.deepStrictEqual(await answer(200, { route: 'server', user: 'hong_gd', name: '홍길동', created: false, server: { ...SERVER, port: undefined } }),
    { route: 'server', user: 'hong_gd', name: '홍길동', created: false, existing: false, server: SERVER }, 'port 22 by default');
});

test('an existing (password) account: no name or created needed, existing true', async () => {
  assert.deepStrictEqual(await answer(200, { route: 'server', user: 'hong_gd', existing: true, server: SERVER }),
    { route: 'server', user: 'hong_gd', name: '', created: false, existing: true, server: SERVER });
});

test('a 400 rejects with the site\'s own reason and no route', async () => {
  const s = await site(400, { error: '요청이 너무 잦습니다. 잠시 뒤 다시 하세요' });
  try {
    let got;
    await assert.rejects(S.call(s.origin, BODY, opts).then((v) => { got = v; }), (err) => err.message === '요청이 너무 잦습니다. 잠시 뒤 다시 하세요');
    assert.strictEqual(got, undefined, 'no answer, so no route');
  } finally { await s.close(); }
});

test('a 502, a 413, a page that is not JSON and a refused connection all reject', async () => {
  await assert.rejects(answer(502, { error: '작업 서버의 로그인 도우미가 응답하지 않습니다. 관리자에게 알려 주세요' }), /로그인 도우미가 응답하지 않습니다/);
  await assert.rejects(answer(502, '<html>Bad Gateway</html>'), /사내 서버가 요청을 처리하지 못했습니다 \(HTTP 502\)/);
  await assert.rejects(answer(413, '<html>too large</html>'), /HTTP 413/);
  await assert.rejects(answer(200, '<html>login</html>'), /사내 서버의 답을 이해하지 못했습니다/);
  const s = await site(200, {});
  const dead = s.origin;
  await s.close();
  await assert.rejects(S.call(dead, BODY, opts), (err) => err.message === '사내 서버(workall)에 연결하지 못했습니다. 회사 네트워크나 VPN을 확인하세요' && !err.answered);
});

test('a body that breaks off after the status is marked answered (the site may have acted on it)', async () => {
  const srv = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100' });
    res.write('{"id":');
    setTimeout(() => res.destroy(), 20);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(S.call(`http://127.0.0.1:${srv.address().port}`, BODY, opts), (err) => err.message === S.NO_SITE && err.answered === true);
  } finally { srv.closeAllConnections(); await new Promise((r) => srv.close(r)); }
});

test('a site that does not answer in time rejects', async () => {
  const srv = http.createServer(() => {}); // never answers
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(S.call(`http://127.0.0.1:${srv.address().port}`, BODY, { ...opts, timeoutMs: 200 }), /답하지 않았습니다/);
  } finally { srv.closeAllConnections(); await new Promise((r) => srv.close(r)); }
});

test('checkAnswer refuses any other shape', () => {
  const bad = [
    null, [], {}, 'local', { route: 'remote' },
    { route: 'local', server: SERVER }, // local yet carrying the server: never trusted
    { route: 'local', user: 'x' },
    { route: 'server', server: SERVER }, // no user
    { route: 'server', user: 'Root', server: SERVER },
    { route: 'server', user: '../x', server: SERVER },
    { route: 'server', user: 'hong_gd', name: '홍길동', created: true }, // no server
    { route: 'server', user: 'hong_gd', name: '홍길동', created: true, server: { ...SERVER, host: '-oProxyCommand=x' } },
    { route: 'server', user: 'hong_gd', name: '홍길동', created: true, server: { ...SERVER, hostKeys: [] } },
    { route: 'server', user: 'hong_gd', name: '홍길동', created: 'yes', server: SERVER },
    { route: 'server', user: 'hong_gd', existing: 'true', server: SERVER },
    { route: 'server', user: 'hong_gd', existing: 1, server: SERVER },
    { route: 'server', user: 'hong_gd', name: 42, created: true, server: SERVER },
    { route: 'server', user: 'hong_gd', name: ['홍길동'], created: true, server: SERVER },
  ];
  for (const b of bad) assert.throws(() => S.checkAnswer(b, ACCOUNT_RE), (err) => err.message === '사내 서버의 답을 이해하지 못했습니다', JSON.stringify(b));
});

test('checkAnswer keeps a short name only', () => {
  const r = S.checkAnswer({ route: 'server', user: 'hong_gd', name: 'x'.repeat(100), created: true, server: SERVER }, ACCOUNT_RE);
  assert.strictEqual(r.name.length, 60);
});

test('pubkeyLine: an ed25519 line, its comment kept only when plain', () => {
  const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'A'.repeat(43);
  assert.strictEqual(S.pubkeyLine(`${PUB} me@PC-01\n`), `${PUB} me@PC-01`);
  assert.strictEqual(S.pubkeyLine(`${PUB} 김철수@PC`), PUB);
  assert.throws(() => S.pubkeyLine('ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ me'), /ed25519/);
});
