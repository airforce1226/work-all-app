// lib/phone.js: the PC's end of the Android app. Pairing with a one-use code, the signed challenge, requests and pushes,
// against the real HTTP/WebSocket server on 127.0.0.1 (the Tailscale address in real use).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const rmTree = require('./rmtree');
const P = require('../lib/phone');

test('tailscaleAddress: the IPv4 in 100.64.0.0/10 only', () => {
  assert.strictEqual(P.tailscaleAddress({ eth: [{ family: 'IPv4', address: '192.168.0.5' }], ts: [{ family: 'IPv6', address: 'fd7a::1' }, { family: 'IPv4', address: '100.101.2.3' }] }), '100.101.2.3');
  assert.strictEqual(P.tailscaleAddress({ a: [{ family: 'IPv4', address: '100.63.0.1' }, { family: 4, address: '100.128.0.1' }] }), null);
  assert.strictEqual(P.tailscaleAddress({}), null);
});

test('safeName: one short line without control or direction characters', () => {
  assert.strictEqual(P.safeName('Pixel‮ 8\n'), 'Pixel 8');
  assert.strictEqual(P.safeName(''), '폰');
  assert.strictEqual(P.safeName('x'.repeat(99)).length, 40);
});

const keys = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const spki = (k) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const signText = (k, text) => crypto.sign('sha256', Buffer.from(text), k.privateKey).toString('base64');

test('parseKey, verify and fingerprint: P-256 SPKI only; signatures bound to the PC, its address and the nonce', () => {
  const k = keys();
  assert.ok(P.parseKey(spki(k)));
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  assert.strictEqual(P.parseKey(rsa), null);
  assert.strictEqual(P.parseKey('not a key'), null);
  const text = P.authText('pc1', '100.64.0.1', 47861, 'n1');
  assert.strictEqual(text, 'work-all-phone-auth:pc1:100.64.0.1:47861:n1');
  assert.ok(P.verify(spki(k), text, signText(k, text)));
  assert.ok(!P.verify(spki(k), P.authText('pc1', '100.64.0.2', 47861, 'n1'), signText(k, text)), 'another address: a relayed signature');
  assert.ok(!P.verify(spki(k), P.authText('pc1', '100.64.0.1', 47861, 'n2'), signText(k, text)), 'another nonce');
  assert.ok(!P.verify(spki(keys()), text, signText(k, text)), 'another key');
  assert.match(P.fingerprint(spki(k)), /^[0-9a-f]{4} [0-9a-f]{4}$/);
  assert.notStrictEqual(P.fingerprint(spki(k)), P.fingerprint(spki(keys())));
});

const makeLink = (dir, extra = {}) => new P.PhoneLink({ dir, host: '127.0.0.1', port: 0, name: 'MY-PC', log: () => {},
  getState: async () => ({ projects: [{ name: 'alpha' }] }), screen: async ({ session, window, pane }) => `screen of ${session}:${window}${pane ? ` ${pane}` : ''}`,
  act: async () => ({ ok: true }), apk: () => null, ...extra });

// A socket that reads messages in order.
const open = (port) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const queue = [];
  const waiting = [];
  ws.on('message', (d) => { const m = JSON.parse(String(d)); if (waiting.length) waiting.shift()(m); else queue.push(m); });
  ws.next = () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiting.push(r)));
  ws.closed = new Promise((r) => ws.on('close', (c) => r(c)));
  ws.on('open', () => resolve(ws));
  ws.on('error', reject);
});

// Pairs a new key: posts the code, says yes at the PC when asked. -> { k, id, qr }
async function pairNew(link, port, name = 'Pixel 8') {
  const qr = link.startPairing();
  const k = keys();
  const asked = new Promise((r) => link.once('pair-request', r));
  const res = fetch(`http://127.0.0.1:${port}/pair`, { method: 'POST', body: JSON.stringify({ code: qr.code, name, key: spki(k) }) });
  const req = await asked;
  assert.deepStrictEqual(req, { name, fp: P.fingerprint(spki(k)) });
  link.answerPairing(true);
  const r = await res;
  assert.strictEqual(r.status, 200);
  return { k, id: (await r.json()).id, qr };
}

// Connects as the device: checks the PC's signature with the pk from the QR first.
async function connect(port, qr, k, id, { host = qr.host, sigPort = qr.port } = {}) {
  const ws = await open(port);
  const hello = await ws.next();
  assert.ok(P.verify(qr.pk, P.helloText(qr.pc, qr.host, qr.port, hello.nonce), hello.psig), 'the PC proves itself with its own key');
  ws.send(JSON.stringify({ t: 'auth', id, sig: signText(k, P.authText(hello.pc, host, sigPort, hello.nonce)) }));
  return ws;
}

test('pairing: one-use code, the PC person says yes or no, byte-safe code check', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const link = makeLink(dir);
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  assert.deepStrictEqual([st.on, st.address, st.error], [true, '127.0.0.1', null]);
  const base = `http://127.0.0.1:${st.port}`;
  const post = (body) => fetch(base + '/pair', { method: 'POST', body: JSON.stringify(body) }).then(async (r) => [r.status, await r.json()]);
  assert.deepStrictEqual(await (await fetch(base + '/ping')).json(), { app: 'work-all', v: 1 }, 'nothing about the PC to strangers');
  assert.strictEqual((await fetch(base + '/app.apk')).status, 404);
  assert.deepStrictEqual(await post({ code: 'x' }), [403, { error: 'nopairing' }]);

  const qr = link.startPairing();
  assert.deepStrictEqual([qr.v, qr.host, qr.port, qr.name], [1, '127.0.0.1', st.port, 'MY-PC']);
  assert.ok(P.parseKey(qr.pk), 'the PC public key is in the QR');
  assert.deepStrictEqual(await post({ code: 'é' + qr.code.slice(1), key: spki(keys()) }), [403, { error: 'badcode' }], 'same length in UTF-16, not in bytes: refused, no crash');
  assert.deepStrictEqual((await post({ code: qr.code, key: 'bad' }))[0], 400);
  const k = keys();
  const asked = new Promise((r) => link.once('pair-request', r));
  const res = post({ code: qr.code, name: 'Stranger', key: spki(k) });
  await asked;
  assert.deepStrictEqual(link.status().pairing.asked, { name: 'Stranger', fp: P.fingerprint(spki(k)) });
  assert.deepStrictEqual(await post({ code: qr.code, key: spki(keys()) }), [403, { error: 'nopairing' }], 'used up while it waits');
  link.answerPairing(false);
  assert.deepStrictEqual(await res, [403, { error: 'denied' }]);
  assert.deepStrictEqual(link.status().devices, []);
  assert.strictEqual(link.status().pairing, null);
  assert.deepStrictEqual(await post({ code: 'y' }), [429, { error: 'wait' }], 'five attempts a minute, right or wrong');
  link.fails.clear(); // a minute later
  const ok = await pairNew(link, st.port);
  assert.deepStrictEqual(link.status().devices.map((d) => d.name), ['Pixel 8']);
  assert.ok(ok.id);
  assert.strictEqual(fs.statSync(path.join(dir, 'phone-devices.json')).mode & 0o777, 0o600);
});

test('connecting: both sign; relayed or foreign signatures refused; requests, pushes, limits; removal is immediate', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const acts = [];
  let release = null;
  const link = makeLink(dir, { act: async (req) => { acts.push(req); if (req.hold) await new Promise((r) => { release = r; }); return { ok: true, message: '보냈습니다' }; } });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);

  const relayed = await connect(st.port, qr, k, id, { host: '100.70.0.9' });
  assert.strictEqual(await relayed.closed, 1006, 'a signature made for another address: dropped');
  const foreign = await connect(st.port, qr, keys(), id);
  assert.strictEqual(await foreign.closed, 1006, 'a signature by another key');

  const ws = await connect(st.port, qr, k, id);
  assert.deepStrictEqual(await ws.next(), { t: 'state', state: { projects: [{ name: 'alpha' }] } });
  ws.send(JSON.stringify({ t: 'req', id: 7, op: 'screen', session: 'alpha', window: 2 }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 7, ok: true, data: 'screen of alpha:2' });
  ws.send(JSON.stringify({ t: 'req', id: 72, op: 'screen', session: 'alpha', window: 2, pane: '%5', since: '' }));
  assert.strictEqual((await ws.next()).data.text, 'screen of alpha:2 %5', 'one agent of the window, named by the phone');
  ws.send(JSON.stringify({ t: 'req', id: 70, op: 'screen', session: 'alpha', window: 2, since: '' }));
  const first = await ws.next();
  assert.strictEqual(first.data.text, 'screen of alpha:2');
  assert.match(first.data.h, /^[0-9a-f]{16}$/);
  ws.send(JSON.stringify({ t: 'req', id: 71, op: 'screen', session: 'alpha', window: 2, since: first.data.h }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 71, ok: true, data: { h: first.data.h, same: true } }, 'unchanged: no text');
  ws.send(JSON.stringify({ t: 'req', id: 8, op: 'act', req: { verb: 'send', pane: '%1', text: '이어서', hold: true } }));
  await new Promise((r) => setTimeout(r, 50));
  ws.send(JSON.stringify({ t: 'req', id: 9, op: 'act', req: { verb: 'send' } }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 9, ok: false, error: 'busy' }, 'one act at a time');
  release();
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 8, ok: true, data: { ok: true, message: '보냈습니다' } });
  assert.strictEqual(acts.length, 1);
  ws.send(JSON.stringify({ t: 'req', id: 10, op: 'rm' }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 10, ok: false, error: 'unknown' });
  link.alert({ kind: 'agent', body: 'done' });
  assert.deepStrictEqual(await ws.next(), { t: 'alert', alert: { kind: 'agent', body: 'done' } });
  link.changed();
  assert.strictEqual((await ws.next()).t, 'state', 'a change goes out within a second');
  for (let i = 0; i < 12; i++) ws.send(JSON.stringify({ t: 'req', id: 100 + i, op: 'state' }));
  const answers = [];
  for (let i = 0; i < 12; i++) answers.push(await ws.next());
  assert.ok(answers.some((m) => m.error === 'busy'), 'ten requests a second');
  assert.ok(link.status().devices[0].last > 0);

  link.removeDevice(id);
  assert.strictEqual(await ws.closed, 1006, 'a removed phone is cut at once');
  const again = await connect(st.port, qr, k, id);
  assert.strictEqual(await again.closed, 1006, 'and cannot come back');
});

test('too many pairing attempts from one address: it waits a minute', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const link = makeLink(dir);
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  link.startPairing();
  const post = () => fetch(`http://127.0.0.1:${st.port}/pair`, { method: 'POST', body: JSON.stringify({ code: 'guess' }) }).then((r) => r.status);
  const got = [];
  for (let i = 0; i < 6; i++) got.push(await post());
  assert.deepStrictEqual(got, [403, 403, 403, 403, 403, 429]);
});

test('unauthenticated sockets: three per address at a time', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const link = makeLink(dir);
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const socks = [];
  for (let i = 0; i < 3; i++) socks.push(await open(st.port));
  await assert.rejects(open(st.port), 'the fourth is refused');
  for (const s of socks) s.terminate();
});

test('trimScreen drops the agent input box and what is under it', () => {
  const rule = '─'.repeat(40);
  const claude = ['● 답했습니다.', '', '✻ Churned for 16s', '', rule, '❯ ', rule, '  branch:dev', '  ⏵⏵ auto mode on (shift+tab to cycle)', '', '  ● main'].join('\n');
  assert.strictEqual(P.trimScreen(claude), ['● 답했습니다.', '', '✻ Churned for 16s'].join('\n'));
  const typed = ['hello', rule, '❯ 쓰는 중', rule].join('\n');
  assert.strictEqual(P.trimScreen(typed), 'hello');
  const codex = ['• 끝났습니다', '', '› Ask Codex to do anything', '', '  ⏎ send   ⌃J newline', '  100% context left'].join('\n');
  assert.strictEqual(P.trimScreen(codex), '• 끝났습니다');
  const plain = '$ ls\na b\n';
  assert.strictEqual(P.trimScreen(plain), '$ ls\na b', 'no box: only trailing blank lines go');
  const quoted = ['❯ 예전 질문', ...Array(40).fill('본문')].join('\n');
  assert.strictEqual(P.trimScreen(quoted), quoted, 'a prompt far above the end is conversation');
});

test('talkScreen keeps what the agent says and drops its tool calls', () => {
  const screen = [
    '      23  // a diff line cut at the top',
    '          +wrapped',
    '● 빌드가 성공했습니다. 이어서',
    '  PC 쪽을 확인합니다.',
    '',
    '  Ran 2 shell commands',
    '  ⎿  $ cd ~/x && ls',
    '',
    '● Bash(cd ~/x && npm test)',
    '  ⎿  ok 5',
    '     … +12 lines',
    '● Update(lib/a.js)',
    '  ⎿  Updated lib/a.js with 1 addition',
    '       10 +const a = 1;',
    '● oh-my-claudecode:executor(Android update)',
    '  ⎿  Backgrounded agent',
    '❯ 폰에서 보낸 말',
    '',
    '● 테스트가 통과했습니다.',
    '',
    '✻ Churned for 16s',
    '',
    '· Seasoning… (7s · ↓ 562 tokens)',
  ].join('\n');
  assert.strictEqual(P.talkScreen(screen), [
    '● 빌드가 성공했습니다. 이어서', '  PC 쪽을 확인합니다.', '',
    '❯ 폰에서 보낸 말', '', '● 테스트가 통과했습니다.', '', '· Seasoning… (7s · ↓ 562 tokens)',
  ].join('\n'));
  const codex = ['• 고쳤습니다.', '• Ran npm test', '  └ ok', '• Explored', '  └ Read a.js', '› 다음'].join('\n');
  assert.strictEqual(P.talkScreen(codex), ['• 고쳤습니다.', '› 다음'].join('\n'));
  assert.strictEqual(P.talkScreen('$ ls\na b'), '$ ls\na b', 'a shell stays');
});

test('menuOf: permission prompts and AskUserQuestion menus as buttons, typing options marked, multi-select told apart', () => {
  for (const f of require('./menu-fixtures')) {
    const m = P.menuOf(f.screen);
    if (!f.menu) { assert.strictEqual(m, null, f.name); continue; }
    const { start, ...menu } = m;
    assert.deepStrictEqual(menu, f.menu, f.name);
    assert.strictEqual(start, f.start, f.name);
  }
  const ask = require('./menu-fixtures')[1].screen;
  assert.strictEqual(P.menuOf(ask.replace('Enter to select · ↑/↓ to navigate · Esc to cancel', '')), null, 'no footer: no menu');
  assert.strictEqual(P.menuOf(ask.replace('  2. 422', '  5. 422')), null, 'options out of order');
  assert.strictEqual(P.menuOf(`${ask}\n● later\n● more\n● and more\n● lines`), null, 'a footer far above the end is history');
  assert.strictEqual(P.menuOf(ask.split('\n').slice(2).join('\n')), null, 'its start not on screen');
});

test('screen: an open menu goes as menu, cut from the text, and counts in the hash', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const fx = require('./menu-fixtures');
  let screen = fx[1].screen;
  const link = makeLink(dir, { screen: async () => screen });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  ws.send(JSON.stringify({ t: 'req', id: 1, op: 'screen', session: 'alpha', window: 2, since: '' }));
  const a = (await ws.next()).data;
  assert.strictEqual(a.text.trimEnd(), '● 두 가지 방법이 있습니다. · summary', 'the menu block is not in the text');
  assert.deepStrictEqual(a.menu, fx[1].menu);
  screen = fx[1].screen.replace('❯ 1. 400', '  1. 400').replace('  2. 422', '❯ 2. 422');
  ws.send(JSON.stringify({ t: 'req', id: 2, op: 'screen', session: 'alpha', window: 2, since: a.h }));
  assert.deepStrictEqual((await ws.next()).data, { h: a.h, same: true }, 'the cursor moving at the PC changes nothing here');
  screen = fx[1].screen.replace('400 Bad Request', '401 Unauthorized');
  ws.send(JSON.stringify({ t: 'req', id: 3, op: 'screen', session: 'alpha', window: 2, since: a.h }));
  const b = (await ws.next()).data;
  assert.notStrictEqual(b.h, a.h, 'another option: another hash');
  assert.strictEqual(b.menu.options[0].label, '401 Unauthorized');
  screen = fx.find((f) => !f.menu).screen;
  ws.send(JSON.stringify({ t: 'req', id: 4, op: 'screen', session: 'alpha', window: 2, since: b.h }));
  const c = (await ws.next()).data;
  assert.strictEqual(c.menu, null);
  assert.strictEqual(c.text, '● 끝났습니다. 다음 순서를 고르세요:\n  1. 테스트\n  2. 리뷰');
});

test('menuOf: a rule inside the command starts the menu as shown; lasting grants and typing options are not buttons', () => {
  const fx = require('./menu-fixtures');
  const hidden = P.menuOf(fx.find((f) => f.name === 'a rule inside the command').screen);
  assert.strictEqual(hidden.title, 'echo done', 'display only: assistact.js checks from the tool line above');
  const perm = P.menuOf(fx[0].screen);
  assert.deepStrictEqual(perm.options.map((o) => !!(o.pc || o.typing)), [false, true, false]);
});
