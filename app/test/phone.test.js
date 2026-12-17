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
  ws.on('message', (d, binary) => { const m = JSON.parse(String(binary ? require('zlib').inflateSync(d) : d)); if (waiting.length) waiting.shift()(m); else queue.push(m); });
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
  // A finished turn whose shell or agent still runs says so (the PC shows it too); a plain finished one does not.
  assert.strictEqual(P.talkScreen(['● 끝났습니다.', '', '✻ Worked for 2m 30s · done 9:45 PM · 1 shell still running   '].join('\n')),
    ['● 끝났습니다.', '', '✻ Worked for 2m 30s · done 9:45 PM · 1 shell still running'].join('\n'));
  assert.strictEqual(P.talkScreen('✻ Waiting for 1 background agent to finish'), '✻ Waiting for 1 background agent to finish');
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

test('menuOf: without a footer only the review screen of a multi-question AskUserQuestion is a menu', () => {
  const review = require('./menu-fixtures').find((f) => f.name === 'the review screen').screen;
  assert.strictEqual(P.menuOf(review).title, 'Review your answers');
  assert.strictEqual(P.menuOf(review.replace('Review your answers', 'Your answers')), null, 'numbered lines at the end are not enough');
  assert.strictEqual(P.menuOf(review.replace('❯ 1. Submit', '  1. Submit')), null, 'no cursor');
  assert.strictEqual(P.menuOf(`${review}\n  next line`), null, 'the options are the last lines');
});

test('history: the page goes with a hash, same while unchanged; before passed on; none as is; one at a time', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  let page = { sid: 's1', messages: [{ i: 10, role: 'me', text: '안녕', at: 1 }], more: true };
  const asked = [];
  const link = makeLink(dir, { history: async (q) => { asked.push(q); return q.pane === '%9' ? { none: true } : page; } });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  ws.send(JSON.stringify({ t: 'req', id: 1, op: 'history', session: 'alpha', window: 2, pane: '%5', since: '' }));
  const a = (await ws.next()).data;
  assert.deepStrictEqual(a.messages, page.messages);
  assert.strictEqual(a.more, true);
  ws.send(JSON.stringify({ t: 'req', id: 2, op: 'history', session: 'alpha', window: 2, pane: '%5', since: a.h }));
  assert.deepStrictEqual((await ws.next()).data, { h: a.h, same: true });
  page = { ...page, messages: [...page.messages, { i: 20, role: 'ai', text: '네', at: 2 }] };
  ws.send(JSON.stringify({ t: 'req', id: 3, op: 'history', session: 'alpha', window: 2, pane: '%5', since: a.h }));
  const b = (await ws.next()).data;
  assert.notStrictEqual(b.h, a.h);
  assert.strictEqual(b.messages.length, 2);
  ws.send(JSON.stringify({ t: 'req', id: 4, op: 'history', session: 'alpha', window: 2, pane: '%5', before: 10 }));
  await ws.next();
  assert.deepStrictEqual(asked[3], { session: 'alpha', window: 2, pane: '%5', before: 10 });
  assert.strictEqual(asked[0].before, null);
  ws.send(JSON.stringify({ t: 'req', id: 5, op: 'history', session: 'alpha', window: 2, pane: '%9', since: '' }));
  assert.deepStrictEqual((await ws.next()).data, { none: true });
});

test('summary: the request passed on (fresh only when true), the answer as view() has it, none as is', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const asked = [];
  const link = makeLink(dir, { summary: async (q) => { asked.push(q); return q.pane === '%9' ? { none: true } : { status: '중', done: ['a'], todo: [], mine: ['b'], at: 5, cached: false, secret: 'x' }; } });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  ws.send(JSON.stringify({ t: 'req', id: 1, op: 'summary', session: 'alpha', window: 2, pane: '%5', fresh: 'yes' }));
  assert.deepStrictEqual((await ws.next()).data, { status: '중', done: ['a'], todo: [], mine: ['b'], at: 5, cached: false });
  assert.deepStrictEqual(asked[0], { session: 'alpha', window: 2, pane: '%5', fresh: false });
  ws.send(JSON.stringify({ t: 'req', id: 2, op: 'summary', session: 'alpha', window: 2, pane: '%9', fresh: true }));
  assert.deepStrictEqual((await ws.next()).data, { none: true });
  assert.strictEqual(asked[1].fresh, true);
});

test('mrView: what the PC 내 MR page shows of each row, nothing else', () => {
  const v = P.mrView({ on: true, connected: true, auth: false, error: null, updatedAt: 5, unseen: 2, user: 'me',
    rows: [{ key: 'k', kind: 'mr', projectId: 9, project: 'grp/alpha', iid: 12, title: 'feat: x', branch: 'feature/12-x', url: 'https://g/mr/12', sha: 'abc',
      pipeline: { id: 7, status: 'running', url: 'https://g/p/7' } },
    { key: 'm', kind: 'merged', project: 'grp/beta', iid: 3, title: 'fix', branch: 'dev', url: null, pipeline: null }] });
  assert.deepStrictEqual(v, { on: true, connected: true, auth: false, error: null, updatedAt: 5, rows: [
    { kind: 'mr', project: 'grp/alpha', iid: 12, title: 'feat: x', branch: 'feature/12-x', url: 'https://g/mr/12', pipeline: 'running', pipelineUrl: 'https://g/p/7' },
    { kind: 'merged', project: 'grp/beta', iid: 3, title: 'fix', branch: 'dev', url: null, pipeline: null, pipelineUrl: null }] });
  assert.deepStrictEqual(P.mrView(null), { on: true, connected: false, auth: false, error: null, updatedAt: null, rows: [] });
  assert.strictEqual(P.mrView({ on: false }).on, false);
});

test('usageView: per account the card rows (Claude 5시간, 주간, per model; Codex windows), clamped percents', () => {
  const r = { results: [
    { agent: { id: 'a1', name: '기본', kind: 'claude', server: 'main', dir: '' }, server: '작업 서버', error: null,
      status: { running: 2, login: { state: 'ok' } },
      data: { fiveHour: { used: 42.6, resetsAt: 1000 }, weekly: null, buckets: [{ label: 'Opus', used: 120, resetsAt: 2000 }], at: 900 } },
    { agent: { id: 'a2', name: 'codex', kind: 'codex', server: 'main', dir: '.codex-2' }, server: '작업 서버', error: null, status: null,
      data: { primary: { used: 10, resetsAt: 3000, windowMinutes: 300 }, secondary: { used: 0, resetsAt: null, windowMinutes: 10080 }, plan: 'plus', at: 800 } },
    { agent: { id: 'a3', name: '다른 서버', kind: 'claude', server: 's2', dir: '.claude-3' }, server: 'dev', error: '읽지 못함', status: null, data: { fiveHour: { used: 1 } } },
  ] };
  const v = P.usageView({ at: 77, r });
  assert.strictEqual(v.at, 77);
  assert.deepStrictEqual(v.accounts[0], { id: 'a1', name: '기본', kind: 'claude', server: '작업 서버', main: true, dir: '.claude', login: 'ok', running: 2,
    error: null, plan: null, at: 900, limits: [{ label: '5시간', used: 43, resetsAt: 1000 }, { label: '주간', used: null, resetsAt: null }, { label: '주간 · Opus', used: 100, resetsAt: 2000 }] });
  assert.deepStrictEqual(v.accounts[1].limits, [{ label: '5시간', used: 10, resetsAt: 3000 }, { label: '주간', used: 0, resetsAt: null }]);
  assert.strictEqual(v.accounts[1].dir, '.codex-2');
  assert.strictEqual(v.accounts[1].plan, 'plus');
  assert.deepStrictEqual(v.accounts[2].limits, [], 'an account that was not read shows its error only');
  assert.strictEqual(v.accounts[2].main, false);
  assert.deepStrictEqual(P.usageView(null), { at: null, aiFlow: null, accounts: [] });
});

test('mrs, usage and switch ops: passed on, modes checked, one switch at a time, unknown without a handler', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const asked = [];
  let release = null;
  const link = makeLink(dir, {
    mrs: ({ refresh }) => { asked.push(['mrs', refresh]); return { on: true, connected: true, rows: [{ kind: 'mr', project: 'aps/x', iid: 1, title: 't', pipeline: { status: 'failed' } }] }; },
    usage: async () => ({ at: 5, r: { results: [{ agent: { id: 'a', name: 'n', kind: 'claude', server: 'main' }, data: null, status: null }] } }),
    switchAccount: async (q) => { asked.push(['switch', q]); if (q.mode === 'force') await new Promise((r) => { release = r; });
      return { ok: false, reason: 'busy', message: '작업 중', force: true, line: 'claude --resume x', current: '.claude' }; },
  });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  ws.send(JSON.stringify({ t: 'req', id: 1, op: 'mrs', refresh: true }));
  const m = await ws.next();
  assert.strictEqual(m.data.rows[0].pipeline, 'failed');
  assert.deepStrictEqual(asked.shift(), ['mrs', true]);
  ws.send(JSON.stringify({ t: 'req', id: 2, op: 'usage' }));
  const u = await ws.next();
  assert.deepStrictEqual(u.data.accounts.map((a) => [a.id, a.dir, a.limits.length]), [['a', '.claude', 0]]);
  ws.send(JSON.stringify({ t: 'req', id: 3, op: 'switch', session: 'alpha', window: 2, pane: '%5', agent: 'a', mode: 'rm -rf' }));
  const c = await ws.next();
  assert.deepStrictEqual(asked.shift(), ['switch', { session: 'alpha', window: 2, pane: '%5', agent: 'a', mode: 'check' }], 'an unknown mode only checks');
  assert.deepStrictEqual(c.data, { ok: false, reason: 'busy', message: '작업 중', force: true, started: false, current: '.claude', nudge: null, nudgeMessage: null });
  ws.send(JSON.stringify({ t: 'req', id: 4, op: 'switch', session: 'alpha', window: 2, pane: '%5', agent: 'a', mode: 'force' }));
  while (!release) await new Promise((r) => setTimeout(r, 10));
  ws.send(JSON.stringify({ t: 'req', id: 5, op: 'switch', session: 'alpha', window: 2, pane: '%5', agent: 'a', mode: 'switch' }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 5, ok: false, error: 'busy' }, 'one switch at a time');
  release();
  assert.strictEqual((await ws.next()).id, 4);
  assert.strictEqual(asked.length, 1);

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const old = makeLink(dir2);
  t.after(async () => { await old.stop(); rmTree(dir2); });
  const st2 = await old.start();
  const p2 = await pairNew(old, st2.port);
  const ws2 = await connect(st2.port, p2.qr, p2.k, p2.id);
  await ws2.next();
  for (const [i, op] of ['mrs', 'usage', 'switch'].entries()) {
    ws2.send(JSON.stringify({ t: 'req', id: i, op }));
    assert.deepStrictEqual(await ws2.next(), { t: 'res', id: i, ok: false, error: 'unknown' });
  }
  ws.close();
  ws2.close();
});

test('pane-name op: the request passed on as strings, the answer as is, an error as its message, unknown without a handler', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const asked = [];
  const link = makeLink(dir, { paneName: async (q) => { asked.push(q); if (q.name === 'bad') throw new Error('이름에 쓸 수 없는 글자가 있습니다'); return true; } });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  ws.send(JSON.stringify({ t: 'req', id: 1, op: 'pane-name', session: 'alpha', window: 2, pane: '%5', name: '리뷰 담당' }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 1, ok: true, data: true });
  assert.deepStrictEqual(asked.shift(), { session: 'alpha', window: 2, pane: '%5', name: '리뷰 담당' });
  ws.send(JSON.stringify({ t: 'req', id: 2, op: 'pane-name', session: 'alpha', window: 2, pane: 5, name: { x: 1 } }));
  await ws.next();
  assert.deepStrictEqual(asked.shift(), { session: 'alpha', window: 2, pane: '', name: '' }, 'a pane or a name that is no string goes as empty');
  ws.send(JSON.stringify({ t: 'req', id: 3, op: 'pane-name', session: 'alpha', window: 2, pane: '%5', name: 'bad' }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 3, ok: false, error: '이름에 쓸 수 없는 글자가 있습니다' });
  ws.close();

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const old = makeLink(dir2);
  t.after(async () => { await old.stop(); rmTree(dir2); });
  const st2 = await old.start();
  const p2 = await pairNew(old, st2.port);
  const ws2 = await connect(st2.port, p2.qr, p2.k, p2.id);
  await ws2.next();
  ws2.send(JSON.stringify({ t: 'req', id: 1, op: 'pane-name', session: 'alpha', window: 2, pane: '%5', name: 'x' }));
  assert.deepStrictEqual(await ws2.next(), { t: 'res', id: 1, ok: false, error: 'unknown' });
  ws2.close();
});

test('favorite op: the key as a string and on as a boolean passed on, the answer as is, an error as its message, unknown without a handler', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const asked = [];
  const link = makeLink(dir, { favorite: async (q) => { asked.push(q); if (q.key === 'gone') throw new Error('그 프로젝트를 찾지 못했습니다'); return true; } });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  ws.send(JSON.stringify({ t: 'req', id: 1, op: 'favorite', key: 'alpha', on: true }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 1, ok: true, data: true });
  assert.deepStrictEqual(asked.shift(), { key: 'alpha', on: true });
  ws.send(JSON.stringify({ t: 'req', id: 2, op: 'favorite', key: 5, on: 'yes' }));
  await ws.next();
  assert.deepStrictEqual(asked.shift(), { key: '', on: false }, 'a key that is no string goes as empty, on only when true');
  ws.send(JSON.stringify({ t: 'req', id: 3, op: 'favorite', key: 'gone', on: false }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 3, ok: false, error: '그 프로젝트를 찾지 못했습니다' });
  ws.close();

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const old = makeLink(dir2);
  t.after(async () => { await old.stop(); rmTree(dir2); });
  const st2 = await old.start();
  const p2 = await pairNew(old, st2.port);
  const ws2 = await connect(st2.port, p2.qr, p2.k, p2.id);
  await ws2.next();
  ws2.send(JSON.stringify({ t: 'req', id: 1, op: 'favorite', key: 'alpha', on: true }));
  assert.deepStrictEqual(await ws2.next(), { t: 'res', id: 1, ok: false, error: 'unknown' });
  ws2.close();
});

test('pc-update op: restart passed on as a boolean, open as its strings, the answer as is, an error as its message, one at a time per phone, unknown without a handler', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const asked = [];
  let release;
  const link = makeLink(dir, { pcUpdate: async (q) => {
    asked.push(q);
    if (!q.restart) throw new Error('새 버전이 없습니다');
    await new Promise((r) => { release = r; });
    return { ok: true, build: 42 };
  } });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  ws.send(JSON.stringify({ t: 'req', id: 1, op: 'pc-update', restart: 'yes' }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 1, ok: false, error: '새 버전이 없습니다' });
  assert.deepStrictEqual(asked.shift(), { restart: false, open: [] }, 'restart only when true, no open list as none');
  ws.send(JSON.stringify({ t: 'req', id: 2, op: 'pc-update', restart: true, open: ['SSH 탭', 3] }));
  while (!release) await new Promise((r) => setTimeout(r, 10));
  ws.send(JSON.stringify({ t: 'req', id: 3, op: 'pc-update', restart: true }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 3, ok: false, error: '이미 업데이트하는 중입니다' }, 'a second one while the first runs');
  release();
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 2, ok: true, data: { ok: true, build: 42 } });
  assert.deepStrictEqual(asked, [{ restart: true, open: ['SSH 탭'] }]);
  ws.close();

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const old = makeLink(dir2);
  t.after(async () => { await old.stop(); rmTree(dir2); });
  const st2 = await old.start();
  const p2 = await pairNew(old, st2.port);
  const ws2 = await connect(st2.port, p2.qr, p2.k, p2.id);
  await ws2.next();
  ws2.send(JSON.stringify({ t: 'req', id: 1, op: 'pc-update', restart: true }));
  assert.deepStrictEqual(await ws2.next(), { t: 'res', id: 1, ok: false, error: 'unknown' });
  ws2.close();
});

test('pcUpdateOpen: only what is open, in words; SSH tabs counted', () => {
  assert.deepStrictEqual(P.pcUpdateOpen({ local: 0, ssh: 0, rdp: 0, transfer: 0, deploy: 0, unsaved: 0 }), []);
  assert.deepStrictEqual(P.pcUpdateOpen({ local: 1, ssh: 2, rdp: 1, transfer: 1, deploy: 1, unsaved: 3 }),
    ['내 PC 터미널', 'SSH 탭 2개', '원격 데스크톱', '파일 전송', '배포', '저장 안 한 문서']);
  assert.deepStrictEqual(P.pcUpdateOpen({ ssh: 1 }), ['SSH 탭']);
  assert.deepStrictEqual(P.pcUpdateOpen(), []);
});

test('pcUpdateRefusal and pcUpdateFailure: a deploy, a running update, nothing newer and a failed install refused in words', () => {
  assert.strictEqual(P.pcUpdateRefusal({ dev: false, updating: false, deploys: 0 }), null);
  assert.strictEqual(P.pcUpdateRefusal({ dev: false, updating: true, deploys: 1 }), '배포 중에는 다시 시작할 수 없습니다');
  assert.strictEqual(P.pcUpdateRefusal({ dev: false, updating: true, deploys: 0 }), '이미 업데이트하는 중입니다');
  assert.strictEqual(P.pcUpdateRefusal({ dev: true, updating: false, deploys: 0 }), '개발 실행에서는 업데이트하지 않습니다');
  // A transfer always refuses it, whatever the phone confirmed.
  assert.strictEqual(P.pcUpdateRefusal({ dev: false, updating: false, deploys: 0, transfers: 1, open: ['파일 전송'], confirmed: ['파일 전송'] }),
    '파일 전송 중에는 다시 시작할 수 없습니다');
  // What the phone confirmed may still be open; anything opened since refuses it, naming all that is open.
  assert.strictEqual(P.pcUpdateRefusal({ dev: false, updating: false, deploys: 0, open: ['SSH 탭'], confirmed: ['SSH 탭', '원격 데스크톱'] }), null);
  assert.strictEqual(P.pcUpdateRefusal({ dev: false, updating: false, deploys: 0, open: ['내 PC 터미널', 'SSH 탭'], confirmed: ['SSH 탭'] }),
    '그 사이 열린 것이 있어 다시 시작하지 않았습니다. 닫히는 것: 내 PC 터미널, SSH 탭');
  assert.strictEqual(P.pcUpdateRefusal({ dev: false, updating: false, deploys: 0, open: ['SSH 탭 2개'], confirmed: ['SSH 탭'] }),
    '그 사이 열린 것이 있어 다시 시작하지 않았습니다. 닫히는 것: SSH 탭 2개');
  assert.strictEqual(P.pcUpdateFailure(null), '새 버전이 없습니다');
  assert.strictEqual(P.pcUpdateFailure({ state: 'none' }), '새 버전이 없습니다');
  assert.strictEqual(P.pcUpdateFailure({ state: 'failed', error: 'tar 오류' }), '설치하지 못했습니다: tar 오류');
  assert.strictEqual(P.pcUpdateFailure({ state: 'installed', build: 5 }, false), '설치했지만 다시 시작해도 새 버전으로 바뀌지 않습니다');
  assert.strictEqual(P.pcUpdateFailure({ state: 'installed', build: 5 }, true), null);
});

test('main.js PC 업데이트: the op wired, the state carries pcUpdate, the gates run before the install and the restart waits for the answer', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /new PhoneLink\(\{[^}]*pcUpdate: phoneUpdate,/);
  assert.match(src, /pcUpdate: \{ build: build\.build, available: updateAvailable \|\| null, open: require\('\.\/lib\/phone'\)\.pcUpdateOpen\(autoUpdateOpen\(\)\), busy: updating \}/);
  const fn = src.slice(src.indexOf('async function phoneUpdate('), src.indexOf('\n}\n', src.indexOf('async function phoneUpdate(')));
  assert.match(fn, /pcUpdateRefusal\(\{ dev: !build\.build, updating, deploys: deploying\(\)\.length, transfers: transfersPending,\n    open: P\.pcUpdateOpen\(autoUpdateOpen\(\)\), confirmed: open \|\| \[\] \}\)/);
  assert.ok(fn.indexOf('pcUpdateRefusal') < fn.indexOf('updating = true'), 'refused before it marks itself updating');
  assert.match(fn, /log\('update: restart requested from the phone'\)/);
  assert.match(fn, /if \(!updateAvailable\) await checkForUpdate\(\);/);
  assert.match(fn, /const selected = r\.state === 'installed' && bootPicks\(r\.build\);/);
  assert.match(fn, /setTimeout\(relaunchApp, 1000\)/);
  assert.ok(fn.indexOf('pcUpdateFailure(r, selected)') < fn.indexOf('setTimeout(relaunchApp'), 'no restart before the install is known good');
});

test('projectOrder: the phone\'s keys take their own places in the current order, the others stay; unknown keys ignored, known ones missing appended', () => {
  // The phone lists A, B and C only (X and Y have no AI windows) and swaps B and C.
  assert.deepStrictEqual(P.projectOrder(['C', 'B'], ['A', 'B', 'C', 'X', 'Y'], ['A', 'X', 'B', 'Y', 'C']), ['A', 'X', 'C', 'Y', 'B']);
  assert.deepStrictEqual(P.projectOrder(['A', 'C', 'B'], ['A', 'B', 'C', 'X', 'Y'], ['A', 'X', 'B', 'Y', 'C']), ['A', 'X', 'C', 'Y', 'B']);
  assert.deepStrictEqual(P.projectOrder(['b', 'x', 'a', 'b'], ['a', 'b', 'c', 'd'], ['d', 'c', 'a', 'b']), ['d', 'c', 'b', 'a']);
  assert.deepStrictEqual(P.projectOrder([], ['a', 'b'], []), ['a', 'b']);
  assert.deepStrictEqual(P.projectOrder(['b'], ['a', 'b'], ['gone']), ['a', 'b']);
  // A key the current order lacks is appended, then it moves like the others.
  assert.deepStrictEqual(P.projectOrder(['c', 'a'], ['a', 'b', 'c'], ['a', 'b']), ['c', 'b', 'a']);
});

test('existsPath: a pasted shell word made plain; only absolute paths without .. or control characters', () => {
  assert.strictEqual(P.existsPath('/home/u/screenshots/a.png'), '/home/u/screenshots/a.png');
  assert.strictEqual(P.existsPath(P.shellWord("/home/u/screenshots/it's (2).png")), "/home/u/screenshots/it's (2).png");
  assert.strictEqual(P.existsPath(' /home/u/a.png '), '/home/u/a.png');
  for (const bad of ['screenshots/a.png', '~/a.png', '/home/u/../../etc/passwd', '/home/u/a\n.png', '', 7, null]) {
    assert.strictEqual(P.existsPath(bad), null, String(bad));
  }
});

test('exists op: valid paths passed on (at most 10), invalid ones false without asking, the answer as booleans, unknown without a handler', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const asked = [];
  const link = makeLink(dir, { exists: async (q) => { asked.push(q); return q.paths.map((p) => p.endsWith('a.png')); } });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  ws.send(JSON.stringify({ t: 'req', id: 1, op: 'exists', paths: ['/h/a.png', 'rel.png', "'/h/b c.png'", '/h/../a.png', 5, '/h/x/a.png'] }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 1, ok: true, data: [true, false, false, false, false, true] });
  assert.deepStrictEqual(asked.shift(), { paths: ['/h/a.png', '/h/b c.png', '/h/x/a.png'] });
  ws.send(JSON.stringify({ t: 'req', id: 2, op: 'exists', paths: Array.from({ length: 12 }, (_, i) => `/h/${i}a.png`) }));
  assert.strictEqual((await ws.next()).data.length, 10);
  assert.strictEqual(asked.shift().paths.length, 10, 'at most ten');
  ws.send(JSON.stringify({ t: 'req', id: 3, op: 'exists', paths: ['nope'] }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 3, ok: true, data: [false] });
  assert.strictEqual(asked.length, 0, 'none valid: the server is not asked');
  ws.close();

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const old = makeLink(dir2);
  t.after(async () => { await old.stop(); rmTree(dir2); });
  const st2 = await old.start();
  const p2 = await pairNew(old, st2.port);
  const ws2 = await connect(st2.port, p2.qr, p2.k, p2.id);
  await ws2.next();
  ws2.send(JSON.stringify({ t: 'req', id: 1, op: 'exists', paths: ['/h/a.png'] }));
  assert.deepStrictEqual(await ws2.next(), { t: 'res', id: 1, ok: false, error: 'unknown' });
  ws2.close();
});

test('main.js exists: the op wired to filesExist over ssh', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /upload: phoneUpload, exists: phoneExists \}\);/);
  assert.match(src, /function phoneExists\(\{ paths \}\) \{\n  tmuxOnly\(\);\n  return require\('\.\/lib\/files'\)\.filesExist\(sshPath\(\), hub\.profile, paths\);/);
});

test('order op: string keys passed on (others dropped), the answer as is, an error as its message, unknown without a handler', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const asked = [];
  const link = makeLink(dir, { order: async (q) => { asked.push(q); if (q.keys[0] === 'busy') throw new Error('잠시 뒤 다시 시도해 주세요'); return true; } });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  ws.send(JSON.stringify({ t: 'req', id: 1, op: 'order', keys: ['beta', 3, 'alpha', null] }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 1, ok: true, data: true });
  assert.deepStrictEqual(asked.shift(), { keys: ['beta', 'alpha'] });
  ws.send(JSON.stringify({ t: 'req', id: 2, op: 'order', keys: 'alpha' }));
  await ws.next();
  assert.deepStrictEqual(asked.shift(), { keys: [] }, 'keys that are no list go as none');
  ws.send(JSON.stringify({ t: 'req', id: 3, op: 'order', keys: ['busy'] }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 3, ok: false, error: '잠시 뒤 다시 시도해 주세요' });
  ws.close();

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const old = makeLink(dir2);
  t.after(async () => { await old.stop(); rmTree(dir2); });
  const st2 = await old.start();
  const p2 = await pairNew(old, st2.port);
  const ws2 = await connect(st2.port, p2.qr, p2.k, p2.id);
  await ws2.next();
  ws2.send(JSON.stringify({ t: 'req', id: 1, op: 'order', keys: ['alpha'] }));
  assert.deepStrictEqual(await ws2.next(), { t: 'res', id: 1, ok: false, error: 'unknown' });
  ws2.close();
});

test('state push: an order change alone reaches a connected phone with order and favorites at the top of the state', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  let order = null; // as main.js phoneOrder: null until the page sends it
  const link = makeLink(dir, { getState: async () => ({ projects: [{ key: 'a', name: 'a' }, { key: 'b', name: 'b' }], ...(order ? { order: order.order, favorites: order.favorites } : {}) }) });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  const first = await ws.next();
  assert.strictEqual(first.t, 'state');
  assert.ok(!('order' in first.state), 'no order before the page sent one');
  order = { order: ['b', 'a'], favorites: ['b'] }; // wa:phone-order, the tree unchanged
  link.changed();
  const next = await ws.next();
  assert.strictEqual(next.t, 'state');
  assert.deepStrictEqual(next.state.order, ['b', 'a']);
  assert.deepStrictEqual(next.state.favorites, ['b']);
  ws.close();
});

test('main.js and the page: the sidebar order and 즐겨찾기 go to the phone state, a star from the phone back to the page', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /new PhoneLink\(\{[^}]*favorite: phoneFavorite,/);
  assert.match(src, /ipcMain\.on\('wa:phone-order', /);
  assert.match(src, /\.\.\.\(phoneOrder \? \{ order: phoneOrder\.order, favorites: phoneOrder\.favorites \} : \{\}\)/);
  assert.match(src, /function phoneFavorite\(\{ key, on \}\) \{\n  if \(!\(last\.tree \|\| \[\]\)\.some\(\(p\) => p\.key === key\)\) throw new Error/);
  assert.match(src, /send\('wa:phone-favorite', \{ key, on \}\)/);
  assert.match(src, /new PhoneLink\(\{[^}]*order: phoneOrderSet,/);
  assert.match(src, /function phoneOrderSet\(\{ keys \}\) \{[\s\S]{0,200}throw new Error\('잠시 뒤 다시 시도해 주세요'\)[\s\S]{0,200}projectOrder\(keys, known, phoneOrder\.order\);\n  send\('wa:phone-project-order', phoneOrder\.order\);/);
  assert.match(src, /send\('wa:phone-order-ask'\)/);
  assert.match(src, /ipcMain\.on\('wa:phone-order', \(_e, x\) => \{[\s\S]{0,300}if \(phone\) phone\.changed\(\);/, 'an order change alone pushes the state');
  // A page reloading has not subscribed yet: a star is refused until it sends its order again.
  assert.match(src, /if \(!phoneOrder \|\| !phoneOrderLive \|\| !win \|\| win\.isDestroyed\(\)\) throw new Error\('잠시 뒤 다시 시도해 주세요'\)/);
  assert.match(src, /for \(const ev of \['did-start-loading', 'render-process-gone'\]\) win\.webContents\.on\(ev, \(\) => \{ phoneOrderLive = false; \}\);/);
  const pre = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  assert.match(pre, /phoneOrder: \(x\) => ipcRenderer\.send\('wa:phone-order', x\)/);
  assert.match(pre, /onPhoneFavorite: \(fn\) => on\('wa:phone-favorite', fn\)/);
  const ren = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  assert.match(ren, /const shown = ordered\(tree\);[\s\S]{0,200}if \(loaded\) sendPhoneOrder\(shown\);/);
  assert.match(ren, /wa\.onPhoneProjectOrder\(\(keys\) => \{ save\('wa\.projectOrder', keys\); save\('wa\.projectSort', 'custom'\);/);
  assert.match(ren, /wa\.onPhoneOrderAsk\(\(\) => \{ phoneOrderSent = ''; if \(loaded\) sendPhoneOrder\(ordered\(tree\)\); \}\);/);
  assert.match(ren, /wa\.onPhoneFavorite\(\(\{ key, on \}\) => \{ if \(favorites\.has\(key\) !== !!on\) toggle\(favorites, key, 'wa\.favorites'\); \}\);/);
});

test('main.js: pane names go to the renderer (wa:pane-name) and the phone (paneName, agents[].name) through hub.setPaneName', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /new PhoneLink\(\{[^}]*paneName,/);
  assert.match(src, /function paneName\(\{ session, window, pane, name \}\) \{\n  tmuxOnly\(\);\n  return hub\.setPaneName\(/);
  assert.match(src, /ipcMain\.handle\('wa:pane-name', \(_e, x\) => paneName\(/);
  assert.match(src, /agents: \(w\.agents \|\| \[\]\)\.map\(\(x\) => \(\{[^}]*name: x\.name \|\| null \}\)\)/);
  const pre = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  assert.match(pre, /paneName: \(session, window, pane, name\) => ipcRenderer\.invoke\('wa:pane-name', \{ session, window, pane, name \}\)/);
});

test('btop op: a stream per device at its size, frames pushed, stopped by btop-stop and when the socket closes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const ptys = [];
  const link = makeLink(dir, {
    btop: (size) => {
      const p = new (require('events').EventEmitter)();
      Object.assign(p, { size, killed: false, onData: (cb) => p.on('data', cb), onExit: (cb) => p.on('exit', cb),
        resize: (c, r) => { p.size = { cols: c, rows: r }; }, kill: () => { p.killed = true; p.emit('exit', { exitCode: 0 }); } });
      ptys.push(p);
      return p;
    },
  });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  ws.send(JSON.stringify({ t: 'req', id: 1, op: 'btop', cols: 60, rows: 20 }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 1, ok: true, data: { cols: 60, rows: 20, slot: 0, server: 'main' } }, 'an app before slots: slot 0 on main');
  assert.deepStrictEqual(ptys[0].size, { cols: 60, rows: 20, server: 'main' });
  ptys[0].emit('data', '\x1b[2J\x1b[1;1H\x1b[32mcpu\x1b[0m');
  const f = await ws.next();
  assert.deepStrictEqual([f.t, f.full, f.cols, f.rows, f.lines.length], ['btop', true, 60, 20, 20]);
  assert.deepStrictEqual(f.lines[0][1][0], ['cpu', '#13a10e', null]);
  ws.send(JSON.stringify({ t: 'req', id: 2, op: 'btop-stop' }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 2, ok: true, data: { stopped: true } });
  assert.ok(ptys[0].killed);

  ws.send(JSON.stringify({ t: 'req', id: 3, op: 'btop', cols: 80, rows: 24 }));
  assert.strictEqual((await ws.next()).ok, true);
  assert.strictEqual(link.btop.count, 1);
  ws.close();
  await ws.closed;
  for (let i = 0; i < 100 && link.btop.count; i++) await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(link.btop.count, 0, 'a closed socket ends its stream');
  assert.ok(ptys[1].killed);
});

test('btop op with slots and servers: btop-servers lists them, a server not among them is refused, frames carry the slot, stop per slot', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const ptys = [];
  const link = makeLink(dir, {
    btopServers: () => [{ id: 'main', name: '작업 서버' }, { id: 'ssh:s1', name: 'db/web1' }],
    btop: (size) => {
      const p = new (require('events').EventEmitter)();
      Object.assign(p, { size, killed: false, onData: (cb) => p.on('data', cb), onExit: (cb) => p.on('exit', cb),
        resize: (c, r) => { p.size = { ...p.size, cols: c, rows: r }; }, kill: () => { p.killed = true; p.emit('exit', { exitCode: 0 }); } });
      ptys.push(p);
      return p;
    },
  });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  ws.send(JSON.stringify({ t: 'req', id: 1, op: 'btop-servers' }));
  assert.deepStrictEqual((await ws.next()).data, { servers: [{ id: 'main', label: '작업 서버' }, { id: 'ssh:s1', label: 'db/web1' }] });
  ws.send(JSON.stringify({ t: 'req', id: 2, op: 'btop', cols: 60, rows: 20, slot: 1, server: 'ssh:nope' }));
  const no = await ws.next();
  assert.strictEqual(no.ok, false);
  assert.match(no.error, /찾지 못했습니다/);
  assert.strictEqual(ptys.length, 0, 'nothing started for a server not offered');
  ws.send(JSON.stringify({ t: 'req', id: 3, op: 'btop', cols: 60, rows: 20, slot: 0 }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 3, ok: true, data: { cols: 60, rows: 20, slot: 0, server: 'main' } });
  ws.send(JSON.stringify({ t: 'req', id: 4, op: 'btop', cols: 50, rows: 10, slot: 1, server: 'ssh:s1' }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 4, ok: true, data: { cols: 50, rows: 10, slot: 1, server: 'ssh:s1' } });
  assert.deepStrictEqual(ptys.map((p) => p.size.server), ['main', 'ssh:s1']);
  ptys[1].emit('data', 'web');
  const f = await ws.next();
  assert.deepStrictEqual([f.t, f.slot, f.cols, f.rows], ['btop', 1, 50, 10]);
  ws.send(JSON.stringify({ t: 'req', id: 5, op: 'btop-stop', slot: 1 }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 5, ok: true, data: { stopped: true } });
  assert.ok(ptys[1].killed && !ptys[0].killed, 'only that slot');
  assert.strictEqual(link.btop.count, 1);
  ws.send(JSON.stringify({ t: 'req', id: 6, op: 'btop', cols: 50, rows: 10, slot: 1, server: 'ssh:s1' }));
  assert.strictEqual((await ws.next()).ok, true);
  ws.send(JSON.stringify({ t: 'req', id: 8, op: 'btop-stop', slot: '1' }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 8, ok: true, data: { stopped: false } }, 'a slot not 0 or 1 stops nothing');
  ws.send(JSON.stringify({ t: 'req', id: 9, op: 'btop-stop', slot: 1, server: 'main' }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 9, ok: true, data: { stopped: false } }, 'a stop for another server keeps it');
  assert.strictEqual(link.btop.count, 2);
  ws.send(JSON.stringify({ t: 'req', id: 7, op: 'btop-stop' }));
  assert.deepStrictEqual(await ws.next(), { t: 'res', id: 7, ok: true, data: { stopped: true } });
  assert.strictEqual(link.btop.count, 0, 'without a slot: both');
  ws.close();
});

test('group-mrs op: the view bounded, a hash and same while unchanged, refresh passed on, unknown without a handler', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const asked = [];
  let view = { group: 'g', at: 5, connected: true, note: null, error: null,
    items: [{ title: 't', draft: true, renovate: 'yes', ref: 'g/p!1', author: 'a', assignees: ['담당', 7], mergeStatus: 'Not Ok', created: 1, updated: 2, target: 'main', defaultTarget: true, pipeline: 'weird', url: 'https://x/1', extra: 'no' }] };
  const link = makeLink(dir, { groupMrs: async ({ refresh }) => { asked.push(refresh); return view; } });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  ws.send(JSON.stringify({ t: 'req', id: 1, op: 'group-mrs', refresh: true }));
  const a = (await ws.next()).data;
  assert.strictEqual(asked.shift(), true);
  assert.strictEqual(typeof a.h, 'string');
  assert.deepStrictEqual(a.items[0], { title: 't', draft: true, renovate: false, ref: 'g/p!1', author: 'a', assignees: ['담당', '7'], mergeStatus: null, created: 1, updated: 2, target: 'main', defaultTarget: true, pipeline: null, url: 'https://x/1' });
  assert.deepStrictEqual([a.group, a.at, a.connected], ['g', 5, true]);
  assert.deepStrictEqual(a.merged, [], 'a PC view without merged: an empty list');
  ws.send(JSON.stringify({ t: 'req', id: 2, op: 'group-mrs', since: a.h }));
  assert.deepStrictEqual((await ws.next()).data, { h: a.h, same: true });
  assert.strictEqual(asked.shift(), false);
  view = { ...view, merged: [{ title: 'm', renovate: true, ref: 'g/p!2', author: 'b', mergeStatus: 'mergeable', mergedAt: 9, target: 'main', pipeline: 'running', url: 'https://x/p/3', merged: false }] };
  ws.send(JSON.stringify({ t: 'req', id: 4, op: 'group-mrs', since: a.h }));
  const b = (await ws.next()).data;
  assert.notStrictEqual(b.h, a.h);
  assert.deepStrictEqual(b.items, a.items, 'items unchanged: the open MRs');
  assert.deepStrictEqual([b.merged[0].merged, b.merged[0].mergedAt, b.merged[0].pipeline, b.merged[0].url, b.merged[0].mergeStatus, b.merged[0].assignees, b.merged[0].renovate], [true, 9, 'running', 'https://x/p/3', 'mergeable', [], true]);
  asked.shift();
  view = { group: 'g', at: null, connected: false, note: '연결하면 보입니다', items: [] };
  ws.send(JSON.stringify({ t: 'req', id: 3, op: 'group-mrs', since: a.h }));
  const c = (await ws.next()).data;
  assert.deepStrictEqual([c.connected, c.note, c.items.length], [false, '연결하면 보입니다', 0]);
  ws.close();

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const old = makeLink(dir2);
  t.after(async () => { await old.stop(); rmTree(dir2); });
  const st2 = await old.start();
  const p2 = await pairNew(old, st2.port);
  const ws2 = await connect(st2.port, p2.qr, p2.k, p2.id);
  await ws2.next();
  ws2.send(JSON.stringify({ t: 'req', id: 1, op: 'group-mrs' }));
  assert.deepStrictEqual(await ws2.next(), { t: 'res', id: 1, ok: false, error: 'unknown' });
  ws2.close();
});

test('mr-pipeline op: the ref passed on, the view bounded (statuses known, extra fields dropped); unknown without a handler', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const asked = [];
  const link = makeLink(dir, { mrPipeline: async ({ ref }) => { asked.push(ref); return { ref, at: 3, secret: 'no',
    pipeline: { id: 7, status: 'odd', ref: 'dev', sha: 'abcdef0123', source: 'push', created: 1, started: null, finished: null, duration: 4, url: 'https://x/p/7', token: 'no' },
    jobs: [{ name: 'unit', stage: 'test', status: 'running', started: 2, finished: null, duration: null, extra: 1 }, { name: 'x', stage: 's', status: 'weird' }] }; } });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  ws.send(JSON.stringify({ t: 'req', id: 1, op: 'mr-pipeline', ref: 'g/p!5' }));
  const a = (await ws.next()).data;
  assert.deepStrictEqual(asked, ['g/p!5']);
  assert.deepStrictEqual(a, { ref: 'g/p!5', at: 3,
    pipeline: { id: 7, status: null, ref: 'dev', sha: 'abcdef01', source: 'push', created: 1, started: null, finished: null, duration: 4, url: 'https://x/p/7' },
    jobs: [{ name: 'unit', stage: 'test', status: 'running', started: 2, finished: null, duration: null },
      { name: 'x', stage: 's', status: 'pending', started: null, finished: null, duration: null }] });
  ws.send(JSON.stringify({ t: 'req', id: 2, op: 'mr-pipeline', ref: 5 }));
  await ws.next();
  assert.strictEqual(asked[1], '', 'a ref that is not text: empty');
  ws.close();

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const old = makeLink(dir2);
  t.after(async () => { await old.stop(); rmTree(dir2); });
  const st2 = await old.start();
  const p2 = await pairNew(old, st2.port);
  const ws2 = await connect(st2.port, p2.qr, p2.k, p2.id);
  await ws2.next();
  ws2.send(JSON.stringify({ t: 'req', id: 1, op: 'mr-pipeline', ref: 'g/p!5' }));
  assert.deepStrictEqual(await ws2.next(), { t: 'res', id: 1, ok: false, error: 'unknown' });
  ws2.close();
});

test('pending: the list goes with a hash, same while unchanged; unknown on a PC without it; one at a time', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  let items = [{ session: 'alpha', window: 1, pane: '%2', project: 'alpha', name: 'api', label: 'Claude 1', at: 5, menu: null }];
  let calls = 0;
  let hold = null;
  const link = makeLink(dir, { pending: async () => { calls++; if (hold) await hold; return items; } });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  ws.send(JSON.stringify({ t: 'req', id: 1, op: 'pending', since: '' }));
  const a = (await ws.next()).data;
  assert.deepStrictEqual(a.items, items);
  assert.match(a.h, /^[0-9a-f]{16}$/);
  ws.send(JSON.stringify({ t: 'req', id: 2, op: 'pending', since: a.h }));
  assert.deepStrictEqual((await ws.next()).data, { h: a.h, same: true });
  items = [];
  ws.send(JSON.stringify({ t: 'req', id: 3, op: 'pending', since: a.h }));
  const b = (await ws.next()).data;
  assert.deepStrictEqual(b.items, []);
  assert.notStrictEqual(b.h, a.h, 'an answered card goes: another hash');
  let release;
  hold = new Promise((r) => { release = r; });
  ws.send(JSON.stringify({ t: 'req', id: 4, op: 'pending', since: '' }));
  ws.send(JSON.stringify({ t: 'req', id: 5, op: 'pending', since: '' }));
  const busy = await ws.next();
  assert.deepStrictEqual([busy.id, busy.ok, busy.error], [5, false, 'busy']);
  release();
  assert.strictEqual((await ws.next()).id, 4);
  assert.strictEqual(calls, 4);

  const bare = makeLink(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-')));
  const d2 = bare.o.dir;
  t.after(async () => { await bare.stop(); rmTree(d2); });
  const st2 = await bare.start();
  const p2 = await pairNew(bare, st2.port);
  const ws2 = await connect(st2.port, p2.qr, p2.k, p2.id);
  await ws2.next();
  ws2.send(JSON.stringify({ t: 'req', id: 1, op: 'pending', since: '' }));
  assert.deepStrictEqual(await ws2.next(), { t: 'res', id: 1, ok: false, error: 'unknown' });
});

test('앱 설치 QR: a 128-bit link for the cached APK, ten minutes, three downloads, one at a time; everything else 404', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const apkDir = path.join(dir, 'android');
  fs.mkdirSync(apkDir);
  const apk = path.join(apkDir, 'work-all-42.apk');
  const bytes = crypto.randomBytes(300 * 1024); // more than one stream chunk
  fs.writeFileSync(apk, bytes);
  const lines = [];
  let file = apk;
  const link = makeLink(dir, { apk: () => file, log: (l) => lines.push(l) });
  t.after(async () => { await link.stop(); rmTree(dir); });
  assert.throws(() => link.startInstall(), /켜져 있지 않습니다/, 'not before the link is on');
  const st = await link.start();
  const base = `http://127.0.0.1:${st.port}`;
  const get = (p) => fetch(base + p);

  const a = link.startInstall();
  const m = a.url.match(/^http:\/\/127\.0\.0\.1:(\d+)\/install\/([A-Za-z0-9_-]+)\/work-all-42\.apk$/);
  assert.ok(m, a.url);
  assert.strictEqual(Number(m[1]), st.port);
  assert.strictEqual(Buffer.from(m[2], 'base64url').length, 16, '128 random bits');
  assert.deepStrictEqual([a.name, a.left], ['work-all-42.apk', 3]);
  assert.ok(Math.abs(a.until - Date.now() - P.INSTALL_MS) < 2000);
  assert.deepStrictEqual([P.INSTALL_MS, P.INSTALL_USES], [10 * 60 * 1000, 3]);
  assert.deepStrictEqual(link.status().install, { until: a.until, left: 3 });
  assert.ok(lines.some((l) => /install link for work-all-42\.apk/.test(l)));

  // Wrong paths: all the same plain 404.
  const p = new URL(a.url).pathname;
  const other = m[2].slice(0, -1) + (m[2].endsWith('A') ? 'B' : 'A');
  const wrong = [p.slice(0, -1) + 'x', p.replace(m[2], other), p + '?x=1', p + '/',
    `/install/${m[2]}/work-all-41.apk`, '/install/', `/install/${m[2]}`, '/install/x/work-all-42.apk'];
  for (const w of wrong) {
    const r = await get(w);
    assert.deepStrictEqual([r.status, await r.json()], [404, { error: 'notfound' }], w);
  }
  assert.strictEqual((await fetch(base + p, { method: 'POST' })).status, 404, 'GET only');
  assert.strictEqual(link.status().install.left, 3, 'misses use nothing');

  // A real download: streamed bytes and headers.
  const r1 = await get(p);
  assert.strictEqual(r1.status, 200);
  assert.strictEqual(r1.headers.get('content-type'), 'application/vnd.android.package-archive');
  assert.strictEqual(r1.headers.get('content-disposition'), 'attachment; filename="work-all-42.apk"');
  assert.strictEqual(r1.headers.get('content-length'), String(bytes.length));
  assert.strictEqual(r1.headers.get('cache-control'), 'no-store');
  assert.ok(Buffer.from(await r1.arrayBuffer()).equals(bytes));
  assert.strictEqual(link.status().install.left, 2);
  assert.ok(lines.some((l) => /install download 1\/3 of work-all-42\.apk to /.test(l)));
  for (let i = 0; i < 2; i++) { const r = await get(p); assert.strictEqual(r.status, 200); await r.arrayBuffer(); }
  assert.strictEqual(link.status().install, null, 'used up');
  assert.strictEqual((await get(p)).status, 404, 'a fourth download');
  assert.ok(!lines.join('\n').includes(m[2]), 'the token is never logged');

  // A new link voids the previous one; cancelInstall (the dialog closing) voids it too.
  const b = link.startInstall();
  const c = link.startInstall();
  assert.notStrictEqual(b.url, c.url);
  assert.strictEqual((await get(new URL(b.url).pathname)).status, 404, 'the replaced link');
  link.cancelInstall();
  assert.strictEqual(link.status().install, null);
  assert.strictEqual((await get(new URL(c.url).pathname)).status, 404, 'the closed dialog');

  // Expired.
  const d = link.startInstall();
  link.install.until = Date.now() - 1;
  assert.strictEqual(link.status().install, null);
  assert.strictEqual((await get(new URL(d.url).pathname)).status, 404, 'after ten minutes');
  assert.strictEqual(link.install, null, 'dropped');

  // installFor: the exact path only (constant-time compare; a different byte length is simply no match).
  const e = link.startInstall();
  const ep = new URL(e.url).pathname;
  assert.strictEqual(link.installFor(ep), link.install);
  assert.strictEqual(link.installFor(ep.toUpperCase()), null);
  assert.strictEqual(link.installFor(ep + 'x'), null);
  assert.strictEqual(link.installFor('é'.repeat(ep.length)), null, 'same length in UTF-16, not in bytes');

  // The APK went away (a newer one replaced it): 404, nothing used; no APK at all: no link.
  fs.renameSync(apk, apk + '.moved');
  assert.strictEqual((await get(ep)).status, 404);
  assert.strictEqual(link.status().install.left, 3);
  assert.throws(() => link.startInstall(), /앱 설치 파일이 없습니다/);
  file = null;
  assert.throws(() => link.startInstall(), /앱 설치 파일이 없습니다/);

  // Stopping the link drops it.
  fs.renameSync(apk + '.moved', apk);
  file = apk;
  link.startInstall();
  await link.stop();
  assert.strictEqual(link.install, null);
});

test('/app.apk goes only to an address with a signed-in phone socket open', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-apk-'));
  const apkFile = path.join(dir, 'work-all-9.apk');
  fs.writeFileSync(apkFile, 'apk bytes');
  const link = makeLink(dir, { apk: () => apkFile });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const base = `http://127.0.0.1:${st.port}`;
  assert.strictEqual((await fetch(base + '/app.apk')).status, 404, 'nobody signed in: the same 404 as a wrong path');
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // the first state: signed in
  const r = await fetch(base + '/app.apk');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(await r.text(), 'apk bytes');
  ws.close();
  await ws.closed;
  await new Promise((res) => setTimeout(res, 50));
  assert.strictEqual(link.status().connected.length, 0);
  assert.strictEqual((await fetch(base + '/app.apk')).status, 200, 'just reconnecting (back from the lock screen): still served');
  link.recent.get('127.0.0.1').at -= 11 * 60 * 1000;
  assert.strictEqual((await fetch(base + '/app.apk')).status, 404, 'ten minutes after the socket closed: no more');
  const ws2 = await connect(st.port, qr, k, id);
  await ws2.next();
  link.removeDevice(id);
  assert.strictEqual((await fetch(base + '/app.apk')).status, 404, 'a removed device: no more');
});

test('pendingScript reveal: 답할 것 scrolls a hidden question into sight; without reveal (the sidebar) nothing is sent', (t) => {
  const { execFileSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-pend-'));
  t.after(() => rmTree(dir));
  fs.writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh
case "$1" in
  capture-pane) if [ -f "${dir}/scrolled" ]; then cat "${dir}/end"; else cat "${dir}/screen"; fi;;
  send-keys) echo "$*" >> "${dir}/sent"; touch "${dir}/scrolled";;
esac
`, { mode: 0o755 });
  const run = (opts) => execFileSync('sh', ['-c', P.pendingScript(['%12'], 'n1', 80, opts)], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' });
  fs.writeFileSync(path.join(dir, 'end'), '● 배포할까요?\n❯ 1. 지금 배포\n  2. 나중에\n');
  fs.writeFileSync(path.join(dir, 'screen'), 'talk\n  Called 2 tools Waiting for your answer (ctrl+End) ↓\n\n');
  assert.doesNotMatch(run({}), /지금 배포/);
  assert.ok(!fs.existsSync(path.join(dir, 'sent')), 'the sidebar never scrolls the PC view');
  const caps = P.pendingCaptures(run({ reveal: true }), 'n1');
  assert.match(caps.get('%12'), /❯ 1\. 지금 배포/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'sent'), 'utf8'), 'send-keys -t %12 C-End\n');
});

test('screenScript: a question hidden under Claude\'s scrolled view is scrolled into sight (C-End), nothing else is sent', (t) => {
  const { execFileSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-scr-'));
  t.after(() => rmTree(dir));
  const fake = path.join(dir, 'tmux');
  // A fake tmux: capture-pane prints the screen file (after C-End: the end file), send-keys is logged.
  fs.writeFileSync(fake, `#!/bin/sh
case "$1" in
  capture-pane) if [ -f "${dir}/scrolled" ]; then cat "${dir}/end"; else cat "${dir}/screen"; fi;;
  send-keys) echo "$*" >> "${dir}/sent"; touch "${dir}/scrolled";;
esac
`, { mode: 0o755 });
  const run = () => execFileSync('sh', ['-c', P.screenScript('%12')], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' });
  fs.writeFileSync(path.join(dir, 'end'), '● 배포할까요?\n❯ 1. 지금 배포\n  2. 나중에\n');
  fs.writeFileSync(path.join(dir, 'screen'), 'some talk\n\n  Called 2 tools, ran 1 shell comma Waiting for your answer (ctrl+End) ↓\n\n');
  assert.match(run(), /❯ 1\. 지금 배포/, 'the question as the phone gets it');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'sent'), 'utf8'), 'send-keys -t %12 C-End\n');
  fs.rmSync(path.join(dir, 'scrolled'));
  fs.rmSync(path.join(dir, 'sent'));
  fs.writeFileSync(path.join(dir, 'screen'), 'Waiting for your answer (ctrl+End) in the talk\n✻ Working…\n');
  assert.match(run(), /Working/);
  assert.ok(!fs.existsSync(path.join(dir, 'sent')), 'only on the last line: nothing sent');
});

test('AI Flow ops: pane-add and chat-start carry provider and model, the ai-flow ops reach their handlers or say unknown', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phone-'));
  const asked = [];
  const link = makeLink(dir, {
    paneAdd: async (q) => { asked.push(['pane', q]); return '%7'; },
    chatStart: async (q) => { asked.push(['chat', q]); return { key: 'alpha', session: 'alpha', window: 3 }; },
    aiFlowStatus: () => ({ linked: false, origin: 'https://flow.example.test', canLink: true, canUnlink: false, pairing: null, error: null }),
    aiFlowModels: async () => [{ alias: 'sonnet', displayName: 'Claude Sonnet', clients: ['claude'] }],
    aiFlowLink: async ({ origin }) => ({ code: 'ABCD-EFGH', url: `${origin}/me/code-agents?code=ABCD-EFGH` }),
  });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const { k, id, qr } = await pairNew(link, st.port);
  const ws = await connect(st.port, qr, k, id);
  await ws.next(); // state
  const ask = async (n, op, extra = {}) => { ws.send(JSON.stringify({ t: 'req', id: n, op, ...extra })); return ws.next(); };
  assert.deepStrictEqual((await ask(1, 'pane-add', { session: 'alpha', window: 1, kind: 'claude', provider: 'ai-flow', model: 'sonnet' })).data, { pane: '%7' });
  await ask(2, 'pane-add', { session: 'alpha', window: 1, kind: 'codex', provider: 'nope', model: 'sonnet' });
  await ask(3, 'chat-start', { kind: 'claude', key: 'alpha', provider: 'ai-flow', model: 'a b' });
  await ask(4, 'chat-start', { kind: 'codex', key: 'alpha' });
  assert.deepStrictEqual(asked, [
    ['pane', { session: 'alpha', window: 1, kind: 'claude', provider: 'ai-flow', model: 'sonnet' }],
    ['pane', { session: 'alpha', window: 1, kind: 'codex' }],
    ['chat', { kind: 'claude', key: 'alpha', provider: 'ai-flow', model: '' }],
    ['chat', { kind: 'codex', key: 'alpha' }],
  ]);
  assert.strictEqual((await ask(5, 'ai-flow')).data.canLink, true);
  assert.deepStrictEqual((await ask(6, 'ai-flow-models')).data, { models: [{ alias: 'sonnet', name: 'Claude Sonnet', clients: ['claude'] }] });
  assert.deepStrictEqual((await ask(7, 'ai-flow-link', { origin: 'https://flow.example.test' })).data,
    { code: 'ABCD-EFGH', url: 'https://flow.example.test/me/code-agents?code=ABCD-EFGH', warning: null });
  const old = await ask(8, 'ai-flow-unlink');
  assert.deepStrictEqual([old.ok, old.error], [false, 'unknown'], 'a PC without the handler says unknown');
});
