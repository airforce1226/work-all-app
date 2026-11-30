// lib/rdpproxy.js against a fake RDP server: TCP, X.224 Connection Request/Confirm, then TLS (a throwaway
// self-signed certificate made with the openssl CLI) and an echo of what arrives over it.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const WebSocket = require('ws');
const P = require('../lib/rdcleanpath');
const { createProxy, appOrigin, startTls, keyUsageRefused } = require('../lib/rdpproxy');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-rdpproxy-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

// A certificate like the one Windows makes for its RDP listener: RSA, its key for encipherment only.
function makeWindowsRdpCert(name) {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${name}`,
    '-addext', 'keyUsage=critical,keyEncipherment,dataEncipherment', '-addext', 'extendedKeyUsage=serverAuth',
    '-keyout', path.join(dir, name + '.key'), '-out', path.join(dir, name + '.crt')], { stdio: 'ignore' });
  return { key: fs.readFileSync(path.join(dir, name + '.key')), cert: fs.readFileSync(path.join(dir, name + '.crt')) };
}
function makeCert(name) {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', `/CN=${name}`, '-keyout', path.join(dir, name + '.key'), '-out', path.join(dir, name + '.crt')], { stdio: 'ignore' });
  const cert = fs.readFileSync(path.join(dir, name + '.crt'));
  return { key: fs.readFileSync(path.join(dir, name + '.key')), cert, der: new crypto.X509Certificate(cert).raw };
}
let openssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { openssl = false; }
const skip = openssl ? false : 'openssl not found';

// X.224 Connection Request as IronRDP sends it (TPKT + CR TPDU + RDP_NEG_REQ asking for TLS|CredSSP), and the
// server's Confirm: RDP_NEG_RSP selecting PROTOCOL_HYBRID, or RDP_NEG_FAILURE 5 (HYBRID_REQUIRED_BY_SERVER).
const CR = Buffer.from([0x03, 0x00, 0x00, 0x13, 0x0e, 0xe0, 0, 0, 0, 0, 0, 0x01, 0x00, 0x08, 0x00, 0x03, 0, 0, 0]);
const CC_OK = Buffer.from([0x03, 0x00, 0x00, 0x13, 0x0e, 0xd0, 0, 0, 0x12, 0x34, 0x00, 0x02, 0x1f, 0x08, 0x00, 0x02, 0, 0, 0]);
const CC_FAIL = Buffer.from([0x03, 0x00, 0x00, 0x13, 0x0e, 0xd0, 0, 0, 0x12, 0x34, 0x00, 0x03, 0x00, 0x08, 0x00, 0x05, 0, 0, 0]);

// The fake server: answers `cc`, then TLS with `cred`, echoing what it receives. got: the requests and app data.
function fakeServer(cred, cc = CC_OK) {
  const got = { requests: [], data: [], conns: 0 };
  const srv = net.createServer((sock) => {
    got.conns++;
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length < 4 || buf.length < buf.readUInt16BE(2)) return;
      sock.off('data', onData);
      got.requests.push(buf);
      sock.write(cc);
      if (cc[11] === 0x03) { sock.end(); return; }
      const s = new tls.TLSSocket(sock, { isServer: true, key: cred.key, cert: cred.cert });
      s.on('data', (x) => { got.data.push(x); s.write(Buffer.concat([Buffer.from('echo:'), x])); });
      s.on('error', () => {});
    };
    sock.on('data', onData);
    sock.on('error', () => {});
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, got })));
}

// Opens the WebSocket and sends the request in two messages (the proxy reads a byte stream); resolves with the
// decoded answer and the socket.
function request(url, pdu, headers) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => reject(new Error('HTTP ' + res.statusCode)));
    ws.once('open', () => {
      const der = P.encode(pdu);
      ws.send(der.subarray(0, 5));
      ws.send(der.subarray(5));
    });
    ws.once('message', (d) => resolve({ answer: P.decode(Buffer.from(d)), ws }));
  });
}
const nextMessage = (ws) => new Promise((resolve) => ws.once('message', (d) => resolve(Buffer.from(d))));
const closed = (ws) => new Promise((resolve) => { if (ws.readyState === ws.CLOSED) resolve(); else ws.once('close', resolve); });

async function setup(cred, cc, askAnswer = true, extra = {}) {
  const server = await fakeServer(cred, cc);
  const asked = [];
  const ends = [];
  const knownFile = path.join(dir, `known-${crypto.randomUUID()}.json`);
  const proxy = createProxy({ knownFile, ask: async (info, signal) => { asked.push(info); return typeof askAnswer === 'function' ? askAnswer(info, signal) : askAnswer; },
    allowOrigin: (o) => !/^https?:/i.test(o || ''), ...extra });
  await proxy.listen();
  const issue = (extra = {}) => proxy.issue({ sid: 'ses-1', name: '테스트 서버', host: 'rdp.example.local', port: 3389,
    connect: { host: '127.0.0.1', port: server.port }, onEnd: () => ends.push(Date.now()), ...extra });
  const done = () => { proxy.close(); server.srv.close(); };
  return { server, proxy, asked, ends, knownFile, issue, done };
}

test('a good token connects to its own target (not the destination), answers RDCleanPath and relays over TLS', { skip }, async () => {
  const cred = makeCert('rdp-one.example.local');
  const s = await setup(cred);
  try {
    const token = s.issue();
    const { answer, ws } = await request(s.proxy.url(), { destination: '203.0.113.9:3389', proxyAuth: token, x224: CR });
    assert.strictEqual(answer.error, undefined);
    assert.deepStrictEqual(answer.x224, CC_OK);
    assert.deepStrictEqual(answer.certChain, [cred.der], 'the self-signed leaf only');
    assert.strictEqual(answer.serverAddr, `127.0.0.1:${s.server.port}`);
    assert.deepStrictEqual(s.server.got.requests, [CR], 'the X.224 request went to the token\'s target');
    assert.strictEqual(s.asked.length, 1);
    const x509 = new crypto.X509Certificate(cred.cert);
    assert.deepStrictEqual(s.asked[0], { sid: 'ses-1', name: '테스트 서버', host: 'rdp.example.local', port: 3389, subject: 'rdp-one.example.local',
      issuer: 'rdp-one.example.local', fingerprint: x509.fingerprint256, fingerprint1: x509.fingerprint, validTo: x509.validTo, changed: false, unverified: false });
    // after the answer: plaintext both ways, the proxy doing the TLS
    ws.send(Buffer.from('TSRequest'));
    assert.strictEqual((await nextMessage(ws)).toString(), 'echo:TSRequest');
    assert.strictEqual(Buffer.concat(s.server.got.data).toString(), 'TSRequest');
    const known = JSON.parse(fs.readFileSync(s.knownFile, 'utf8'));
    assert.strictEqual(known['ses-1|rdp.example.local:3389'].fp, s.asked[0].fingerprint);
    ws.close();
    await closed(ws);
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(s.ends.length, 1, 'onEnd once the connection is over');
    assert.strictEqual(s.proxy.connections(), 0);

    // the same certificate again: no question
    const second = await request(s.proxy.url(), { destination: 'x', proxyAuth: s.issue(), x224: CR });
    assert.strictEqual(second.answer.error, undefined);
    assert.strictEqual(s.asked.length, 1);
    second.ws.close();
  } finally { s.done(); }
});

test('unknown and used tokens are refused with an error PDU, and nothing is connected', { skip }, async () => {
  const s = await setup(makeCert('rdp-two.example.local'));
  try {
    const bad = await request(s.proxy.url(), { destination: 'x', proxyAuth: 'not-a-token', x224: CR });
    assert.deepStrictEqual(bad.answer.error, { code: P.ERR.GENERAL, http: 401 });
    await closed(bad.ws);
    const token = s.issue();
    const first = await request(s.proxy.url(), { destination: 'x', proxyAuth: token, x224: CR });
    assert.strictEqual(first.answer.error, undefined);
    const again = await request(s.proxy.url(), { destination: 'x', proxyAuth: token, x224: CR });
    assert.deepStrictEqual(again.answer.error, { code: P.ERR.GENERAL, http: 401 }, 'one-time');
    assert.strictEqual(s.server.got.conns, 1);
    first.ws.close();
    // not a PDU at all
    const junk = await new Promise((resolve) => {
      const ws = new WebSocket(s.proxy.url());
      ws.once('open', () => ws.send(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05])));
      ws.once('message', (d) => resolve(P.decode(Buffer.from(d))));
    });
    assert.deepStrictEqual(junk.error, { code: P.ERR.GENERAL, http: 400 });
  } finally { s.done(); }
});

test('a token not used in time expires and ends its target (the tunnel goes)', { skip }, async () => {
  const server = await fakeServer(makeCert('rdp-three.example.local'));
  const ends = [];
  const proxy = createProxy({ knownFile: path.join(dir, 'k3.json'), ask: async () => true, timeouts: { token: 80 } });
  await proxy.listen();
  try {
    const token = proxy.issue({ sid: 's', name: 'n', host: 'h', port: 1, connect: { host: '127.0.0.1', port: server.port }, onEnd: () => ends.push(1) });
    assert.strictEqual(proxy.pending(), 1);
    await new Promise((r) => setTimeout(r, 200));
    assert.deepStrictEqual(ends, [1]);
    assert.strictEqual(proxy.pending(), 0);
    const late = await request(proxy.url(), { destination: 'x', proxyAuth: token, x224: CR });
    assert.deepStrictEqual(late.answer.error, { code: P.ERR.GENERAL, http: 401 });
  } finally { proxy.close(); server.srv.close(); }
});

test('a negotiation failure goes back to the client with the server\'s Confirm', { skip }, async () => {
  const s = await setup(makeCert('rdp-four.example.local'), CC_FAIL);
  try {
    const { answer, ws } = await request(s.proxy.url(), { destination: 'x', proxyAuth: s.issue(), x224: CR });
    assert.deepStrictEqual(answer.error, { code: P.ERR.NEGOTIATION });
    assert.deepStrictEqual(answer.x224, CC_FAIL);
    await closed(ws);
    assert.strictEqual(s.asked.length, 0);
  } finally { s.done(); }
});

test('a refused certificate ends the connection; a changed one is asked about as changed', { skip }, async () => {
  const cred = makeCert('rdp-five.example.local');
  let yes = false;
  const s = await setup(cred, CC_OK, () => yes);
  try {
    const refused = await request(s.proxy.url(), { destination: 'x', proxyAuth: s.issue(), x224: CR });
    assert.deepStrictEqual(refused.answer.error, { code: P.ERR_CERT_REFUSED });
    await closed(refused.ws);
    assert.ok(!fs.existsSync(s.knownFile), 'nothing kept');
    fs.writeFileSync(s.knownFile, JSON.stringify({ 'ses-1|rdp.example.local:3389': { fp: 'AA:BB' } }));
    yes = true;
    const changed = await request(s.proxy.url(), { destination: 'x', proxyAuth: s.issue(), x224: CR });
    assert.strictEqual(changed.answer.error, undefined);
    assert.strictEqual(s.asked[1].changed, true);
    assert.strictEqual(JSON.parse(fs.readFileSync(s.knownFile, 'utf8'))['ses-1|rdp.example.local:3389'].fp, s.asked[1].fingerprint);
    changed.ws.close();
    // another session on the same server has a record of its own
    const other = await request(s.proxy.url(), { destination: 'x', proxyAuth: s.issue({ sid: 'ses-2' }), x224: CR });
    assert.strictEqual(other.answer.error, undefined);
    assert.strictEqual(s.asked.length, 3);
    assert.strictEqual(s.asked[2].changed, false);
    other.ws.close();
  } finally { s.done(); }
});

test('an unreachable target is reported as such, and a page of a web site cannot connect', { skip }, async () => {
  const s = await setup(makeCert('rdp-six.example.local'));
  try {
    const free = await new Promise((r) => { const x = net.createServer(); x.listen(0, '127.0.0.1', () => { const p = x.address().port; x.close(() => r(p)); }); });
    const { answer } = await request(s.proxy.url(), { destination: 'x', proxyAuth: s.issue({ connect: { host: '127.0.0.1', port: free } }), x224: CR });
    assert.deepStrictEqual(answer.error, { code: P.ERR.TARGET_UNREACHABLE, wsa: 10061 });
    await assert.rejects(request(s.proxy.url(), { destination: 'x', proxyAuth: s.issue(), x224: CR }, { Origin: 'https://evil.example' }), /HTTP 401/);
    await assert.rejects(request(s.proxy.url().replace('/rdp', '/other'), { destination: 'x', proxyAuth: s.issue(), x224: CR }), /HTTP 400/);
  } finally { s.done(); }
});

test('only the app page\'s origin (file://, or opaque null) is let in', () => {
  assert.ok(appOrigin('file://'));
  assert.ok(appOrigin('null'));
  for (const o of [undefined, '', 'http://127.0.0.1', 'https://evil.example', 'file:///C:/x', 'FILE://']) assert.ok(!appOrigin(o), String(o));
});

test('a preconnection blob and an oversized request are refused', { skip }, async () => {
  const s = await setup(makeCert('rdp-seven.example.local'));
  try {
    const pcb = await request(s.proxy.url(), { destination: 'x', proxyAuth: s.issue(), pcb: 'blob', x224: CR });
    assert.deepStrictEqual(pcb.answer.error, { code: P.ERR.GENERAL, http: 400 });
    assert.strictEqual(s.server.got.conns, 0, 'nothing was connected');
    const big = await new Promise((resolve) => {
      const ws = new WebSocket(s.proxy.url());
      ws.once('open', () => { const der = P.encode({ proxyAuth: 'x'.repeat(70000), x224: CR }); ws.send(der.subarray(0, 40000)); ws.send(der.subarray(40000)); });
      ws.once('message', (d) => resolve(P.decode(Buffer.from(d))));
    });
    assert.deepStrictEqual(big.error, { code: P.ERR.GENERAL, http: 400 });
  } finally { s.done(); }
});

test('cancel drops an unused token (its tunnel goes) and ends a connection, aborting its certificate question', { skip }, async () => {
  let aborted = null;
  const s = await setup(makeCert('rdp-eight.example.local'), CC_OK, (info, signal) => new Promise((resolve) => {
    signal.addEventListener('abort', () => { aborted = info; resolve(false); });
  }));
  try {
    const unused = s.issue();
    s.proxy.cancel(unused);
    assert.strictEqual(s.ends.length, 1);
    assert.strictEqual(s.proxy.pending(), 0);
    const late = await request(s.proxy.url(), { destination: 'x', proxyAuth: unused, x224: CR });
    assert.deepStrictEqual(late.answer.error, { code: P.ERR.GENERAL, http: 401 });

    const token = s.issue();
    const ws = new WebSocket(s.proxy.url());
    await new Promise((r) => ws.once('open', r));
    ws.send(P.encode({ destination: 'x', proxyAuth: token, x224: CR }));
    for (let i = 0; i < 100 && !s.asked.length; i++) await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(s.asked.length, 1, 'waiting on the question');
    s.proxy.cancel(token);
    await closed(ws);
    assert.strictEqual(aborted && aborted.sid, 'ses-1', 'the question was aborted');
    assert.strictEqual(s.ends.length, 2);
    assert.strictEqual(s.proxy.connections(), 0);
  } finally { s.done(); }
});

test('an unreadable certificate record is moved aside and every certificate is asked about as unconfirmed', { skip }, async () => {
  const s = await setup(makeCert('rdp-nine.example.local'));
  try {
    fs.writeFileSync(s.knownFile, '{ not json');
    const r = await request(s.proxy.url(), { destination: 'x', proxyAuth: s.issue(), x224: CR });
    assert.strictEqual(r.answer.error, undefined);
    assert.strictEqual(s.asked[0].changed, true);
    assert.strictEqual(s.asked[0].unverified, true);
    assert.strictEqual(fs.readFileSync(s.knownFile + '.bad', 'utf8'), '{ not json', 'kept aside');
    assert.ok(JSON.parse(fs.readFileSync(s.knownFile, 'utf8'))['ses-1|rdp.example.local:3389'], 'a fresh record');
    r.ws.close();
  } finally { s.done(); }
});

test('at most 16 connections wait for a token at once', { skip }, async () => {
  const s = await setup(makeCert('rdp-ten.example.local'));
  const open = [];
  try {
    for (let i = 0; i < 16; i++) {
      const ws = new WebSocket(s.proxy.url());
      await new Promise((r) => ws.once('open', r));
      open.push(ws);
    }
    const extra = new WebSocket(s.proxy.url());
    await new Promise((resolve) => { extra.once('close', resolve); extra.once('error', resolve); });
    assert.notStrictEqual(extra.readyState, WebSocket.OPEN);
    open.pop().close();
    await new Promise((r) => setTimeout(r, 50));
    const r = await request(s.proxy.url(), { destination: 'x', proxyAuth: s.issue(), x224: CR });
    assert.strictEqual(r.answer.error, undefined, 'room again once one went');
    r.ws.close();
  } finally { for (const ws of open) ws.close(); s.done(); }
});

// Electron's BoringSSL refuses a key-encipherment-only certificate in an ECDHE_RSA handshake; Node's OpenSSL here does
// not, so the first TLS attempt stands in for BoringSSL's refusal and the second is the real one.
test('a certificate refused for its key usage is connected again from the start with RSA key exchange only', { skip }, async () => {
  const cred = makeWindowsRdpCert('rdp-ku.example.local');
  const tries = [];
  const lines = [];
  const connectTls = async (sock, host, ms, rsaKex) => {
    tries.push(rsaKex);
    if (!rsaKex) {
      sock.destroy();
      const e = new Error('TLS 연결에 실패했습니다: ERR_SSL_KEY_USAGE_BIT_INCORRECT');
      e.rdcp = { code: P.ERR.TLS_HANDSHAKE_FAILED };
      e.keyUsage = true;
      throw e;
    }
    const sec = await startTls(sock, host, ms, true);
    tries.push(sec.getCipher().name, sec.getProtocol());
    return sec;
  };
  const s = await setup(cred, CC_OK, true, { connectTls, log: (l) => lines.push(l) });
  try {
    const { answer, ws } = await request(s.proxy.url(), { destination: 'x', proxyAuth: s.issue(), x224: CR });
    assert.strictEqual(answer.error, undefined);
    assert.deepStrictEqual(answer.x224, CC_OK);
    assert.strictEqual(s.server.got.conns, 2, 'a second TCP connection');
    assert.deepStrictEqual(s.server.got.requests, [CR, CR], 'the X.224 request sent again');
    assert.strictEqual(tries[0], false);
    assert.strictEqual(tries[1], true);
    assert.match(tries[2], /^AES(128|256)-(GCM-SHA(256|384)|SHA)$/, 'an RSA key exchange suite');
    assert.strictEqual(tries[3], 'TLSv1.2');
    assert.ok(lines.some((l) => /connecting again with RSA key exchange/.test(l)));
    ws.send(Buffer.from('TSRequest'));
    assert.strictEqual((await nextMessage(ws)).toString(), 'echo:TSRequest');
    ws.close();
  } finally { s.done(); }
});

test('another TLS failure is not retried', { skip }, async () => {
  const cred = makeCert('rdp-tlsfail.example.local');
  let calls = 0;
  const connectTls = async (sock) => {
    calls++;
    sock.destroy();
    const e = new Error('TLS 연결에 실패했습니다: ECONNRESET');
    e.rdcp = { code: P.ERR.TLS_HANDSHAKE_FAILED };
    e.keyUsage = false;
    throw e;
  };
  const s = await setup(cred, CC_OK, true, { connectTls });
  try {
    const { answer, ws } = await request(s.proxy.url(), { destination: 'x', proxyAuth: s.issue(), x224: CR });
    assert.strictEqual(answer.error.code, P.ERR.TLS_HANDSHAKE_FAILED);
    assert.strictEqual(calls, 1);
    assert.strictEqual(s.server.got.conns, 1);
    ws.close();
  } finally { s.done(); }
});

test('the key usage refusal is told apart by its code or message', () => {
  assert.ok(keyUsageRefused({ code: 'ERR_SSL_KEY_USAGE_BIT_INCORRECT', message: 'x' }));
  assert.ok(keyUsageRefused(new Error('error:1000013b:SSL routines:OPENSSL_internal:KEY_USAGE_BIT_INCORRECT')));
  assert.ok(!keyUsageRefused({ code: 'ECONNRESET', message: 'socket hang up' }));
  assert.ok(!keyUsageRefused(undefined));
});
