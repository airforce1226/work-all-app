// lib/phone.js 파일 ops: the phone's uploads (chunks over the socket, checked, handed to the PC's own upload) and
// downloads (a file the list has, fetched by the PC, streamed to the phone), against the real server on 127.0.0.1.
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

const keys = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const spki = (k) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const signText = (k, text) => crypto.sign('sha256', Buffer.from(text), k.privateKey).toString('base64');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

// A socket that reads messages in order; binary ones come as { bin }.
const open = (port) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const queue = [];
  const waiting = [];
  ws.on('message', (d, binary) => { const m = binary ? { bin: d } : JSON.parse(String(d)); if (waiting.length) waiting.shift()(m); else queue.push(m); });
  ws.next = () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiting.push(r)));
  ws.closed = new Promise((r) => ws.on('close', (c) => r(c)));
  ws.on('open', () => resolve(ws));
  ws.on('error', reject);
});

// A paired, connected phone: { link, ws, port, dir }; its first state message is read.
async function phone(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phonefiles-'));
  const link = new P.PhoneLink({ dir, host: '127.0.0.1', port: 0, name: 'MY-PC', log: () => {}, getState: async () => ({}),
    screen: async () => '', act: async () => ({ ok: true }), apk: () => null, ...extra });
  t.after(async () => { await link.stop(); rmTree(dir); });
  const st = await link.start();
  const qr = link.startPairing();
  const k = keys();
  const asked = new Promise((r) => link.once('pair-request', r));
  const res = fetch(`http://127.0.0.1:${st.port}/pair`, { method: 'POST', body: JSON.stringify({ code: qr.code, name: 'Pixel', key: spki(k) }) });
  await asked;
  link.answerPairing(true);
  const { id } = await (await res).json();
  const connect = async () => {
    const ws = await open(st.port);
    const hello = await ws.next();
    ws.send(JSON.stringify({ t: 'auth', id, sig: signText(k, P.authText(hello.pc, qr.host, qr.port, hello.nonce)) }));
    assert.strictEqual((await ws.next()).t, 'state');
    let n = 0;
    ws.req = async (op, body = {}) => {
      const rid = 1000 + ++n;
      ws.send(JSON.stringify({ t: 'req', id: rid, op, ...body }));
      for (;;) { const m = await ws.next(); if (m.t === 'res' && m.id === rid) return m; ws.later = [...(ws.later || []), m]; }
    };
    return ws;
  };
  return { link, ws: await connect(), connect, dir };
}

// The next 'xfer' push, skipping 'recv'/'server' progress unless asked for.
async function xfer(ws, { progress = false } = {}) {
  for (;;) {
    const m = (ws.later && ws.later.length) ? ws.later.shift() : await ws.next();
    if (m.t !== 'xfer') continue;
    if (!progress && (m.state === 'recv' || m.state === 'server')) continue;
    return m;
  }
}

const leftovers = (dir) => { try { return fs.readdirSync(path.join(dir, 'phone-xfer')); } catch { return []; } };

test('xferName: one plain name; no folder parts, .., hidden, Windows-reserved or control characters, length capped', () => {
  for (const ok of ['photo.jpg', '회의 메모 v2.pdf', 'a-b_c (1).txt']) assert.strictEqual(P.xferName(ok), ok);
  for (const bad of ['', 'a/b.txt', 'a\\b.txt', '..', '../x', 'a..b', '.bashrc', 'con.txt', 'x:y.txt', 'a?.txt', 'name.', 'a\nb',
    'evil‮gpj.exe', 'x'.repeat(121), null, 5]) assert.strictEqual(P.xferName(bad), null, String(bad));
  assert.strictEqual(P.shellWord('/home/u/screenshots/clip-1.png'), '/home/u/screenshots/clip-1.png');
  assert.strictEqual(P.shellWord("/home/u/inbox/it's me.txt"), "'/home/u/inbox/it'\\''s me.txt'");
});

test('upload: chunks reassembled, checked, handed to the PC upload as a clip name; paths come back as the PC pastes them', async (t) => {
  const got = [];
  const { link, ws, dir } = await phone(t, {
    upload: async ({ path: p, signal }) => {
      got.push({ name: path.basename(p), data: fs.readFileSync(p), signal });
      return { paths: [path.basename(p).startsWith('clip-') ? `/home/u/screenshots/${path.basename(p)}` : `/home/u/inbox/${path.basename(p)}`] };
    },
  });
  const data = crypto.randomBytes(P.XFER_CHUNK * 2 + 1234);
  const r = await ws.req('upload', { name: 'IMG_0001.JPG', kind: 'image', size: data.length, sha256: sha(data) });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.data.chunk, P.XFER_CHUNK);
  assert.match(r.data.name, /^clip-\d{8}-\d{6}\.jpg$/, 'named like a pasted screenshot, its image type kept');
  for (let off = 0; off < data.length; off += P.XFER_CHUNK) ws.send(data.subarray(off, off + P.XFER_CHUNK));
  const done = await xfer(ws);
  assert.deepStrictEqual([done.way, done.state], ['up', 'done']);
  assert.deepStrictEqual(done.paths, [`/home/u/screenshots/${r.data.name}`]);
  assert.strictEqual(done.text, `/home/u/screenshots/${r.data.name} `);
  assert.ok(got[0].data.equals(data));
  assert.ok(got[0].signal instanceof AbortSignal);
  assert.deepStrictEqual(leftovers(dir), [], 'the temp file is gone');
  assert.strictEqual(link.xfers.size, 0);

  // A second photo in the same second gets its own name; a plain file keeps its own.
  const small = Buffer.from('hello');
  const r2 = await ws.req('upload', { name: 'a.png', kind: 'image', size: 5, sha256: sha(small) });
  ws.send(small);
  await xfer(ws);
  const r3 = await ws.req('upload', { name: 'b.png', kind: 'image', size: 5, sha256: sha(small) });
  ws.send(small);
  await xfer(ws);
  assert.notStrictEqual(r2.data.name, r3.data.name);
  const r4 = await ws.req('upload', { name: "it's 메모.txt", kind: 'file', size: 5, sha256: sha(small) });
  assert.strictEqual(r4.data.name, "it's 메모.txt");
  ws.send(small);
  const d4 = await xfer(ws);
  assert.strictEqual(d4.text, "'/home/u/inbox/it'\\''s 메모.txt' ");
});

test('upload: progress acknowledged every MB and at the end', async (t) => {
  const { ws } = await phone(t, { upload: async () => ({ paths: ['/home/u/inbox/big.bin'] }) });
  const data = crypto.randomBytes(2 * 1024 * 1024 + 10);
  await ws.req('upload', { name: 'big.bin', kind: 'file', size: data.length, sha256: sha(data) });
  for (let off = 0; off < data.length; off += P.XFER_CHUNK) ws.send(data.subarray(off, off + P.XFER_CHUNK));
  const seen = [];
  for (;;) { const m = await xfer(ws, { progress: true }); seen.push(m.state === 'recv' ? m.got : m.state); if (m.state === 'done' || m.state === 'error') break; }
  assert.deepStrictEqual(seen, [1024 * 1024, 2 * 1024 * 1024, data.length, 'server', 'done']);
});

test('upload: a sha256 mismatch or extra bytes are refused and never reach the server', async (t) => {
  let calls = 0;
  const { link, ws, dir } = await phone(t, { upload: async () => { calls++; return { paths: ['x'] }; } });
  const data = Buffer.from('the real bytes');
  await ws.req('upload', { name: 'a.txt', kind: 'file', size: data.length, sha256: sha(Buffer.from('other bytes!!!')) });
  ws.send(data);
  const e = await xfer(ws);
  assert.deepStrictEqual([e.state, e.error], ['error', '받은 파일이 보낸 것과 다릅니다 (sha256)']);
  await ws.req('upload', { name: 'b.txt', kind: 'file', size: 4, sha256: sha(Buffer.from('abcd')) });
  ws.send(Buffer.from('abcdef'));
  assert.strictEqual((await xfer(ws)).error, '보낸 크기가 알린 크기와 다릅니다');
  assert.strictEqual(calls, 0);
  assert.deepStrictEqual(leftovers(dir), []);
  assert.strictEqual(link.xfers.size, 0);
});

test('upload: names, kinds, sizes and sha256 checked before anything is written', async (t) => {
  const { ws, dir } = await phone(t, { upload: async () => ({ paths: ['x'] }) });
  const h = sha(Buffer.from('x'));
  const err = async (body) => { const r = await ws.req('upload', body); assert.strictEqual(r.ok, false, JSON.stringify(body)); return r.error; };
  assert.strictEqual(await err({ name: '../etc/passwd', kind: 'file', size: 1, sha256: h }), '파일 이름이 올바르지 않습니다');
  assert.strictEqual(await err({ name: 'a/b', kind: 'file', size: 1, sha256: h }), '파일 이름이 올바르지 않습니다');
  assert.strictEqual(await err({ name: 'a.txt', kind: 'exe', size: 1, sha256: h }), '파일 이름이 올바르지 않습니다');
  assert.strictEqual(await err({ name: 'a.png', kind: 'image', size: P.MAX_IMAGE + 1, sha256: h }), '사진은 25 MB까지 보낼 수 있습니다');
  assert.strictEqual(await err({ name: 'a.zip', kind: 'file', size: P.MAX_FILE + 1, sha256: h }), '파일은 200 MB까지 보낼 수 있습니다');
  assert.strictEqual(await err({ name: 'a.zip', kind: 'file', size: 0, sha256: h }), '빈 파일은 보낼 수 없습니다');
  assert.strictEqual(await err({ name: 'a.zip', kind: 'file', size: 1.5, sha256: h }), '빈 파일은 보낼 수 없습니다');
  assert.strictEqual(await err({ name: 'a.zip', kind: 'file', size: 1, sha256: 'abc' }), '파일 확인값(sha256)이 없습니다');
  assert.strictEqual(await err({ name: 'a.txt', kind: 'image', size: 1, sha256: h }), '사진 파일이 아닙니다');
  assert.deepStrictEqual(leftovers(dir), []);
});

test('one transfer per device; a cancel ends it and later chunks are ignored; a closed socket cleans up', async (t) => {
  let calls = 0;
  const { link, ws, connect, dir } = await phone(t, {
    upload: async () => { calls++; return { paths: ['x'] }; },
    files: async () => ({ files: [{ name: 'r.md', size: 3, mtime: 1, dir: false }], labels: {} }),
    download: async () => {},
  });
  const data = Buffer.alloc(100, 7);
  assert.strictEqual((await ws.req('upload', { name: 'a.bin', kind: 'file', size: 100, sha256: sha(data) })).ok, true);
  ws.send(data.subarray(0, 40));
  await tick(30);
  assert.deepStrictEqual(await ws.req('upload', { name: 'b.bin', kind: 'file', size: 100, sha256: sha(data) }), { t: 'res', id: 1002, ok: false, error: '다른 파일을 주고받는 중입니다' });
  assert.strictEqual((await ws.req('download', { area: 'outbox', name: 'r.md' })).error, '다른 파일을 주고받는 중입니다');
  assert.deepStrictEqual((await ws.req('xfer-cancel')).data, { canceled: true });
  assert.deepStrictEqual([(await xfer(ws)).state, link.xfers.size], ['error', 0]);
  ws.send(data.subarray(40)); // too late: nothing to add it to
  await tick(30);
  assert.strictEqual(calls, 0);
  assert.deepStrictEqual(leftovers(dir), []);

  // A socket that goes away mid-upload: its transfer and temp file go with it.
  assert.strictEqual((await ws.req('upload', { name: 'c.bin', kind: 'file', size: 100, sha256: sha(data) })).ok, true);
  ws.send(data.subarray(0, 10));
  await tick(30);
  assert.strictEqual(leftovers(dir).length, 1);
  ws.close();
  await ws.closed;
  for (let i = 0; i < 100 && link.xfers.size; i++) await tick();
  assert.strictEqual(link.xfers.size, 0);
  assert.deepStrictEqual(leftovers(dir), []);
  const ws2 = await connect();
  assert.strictEqual((await ws2.req('upload', { name: 'c.bin', kind: 'file', size: 100, sha256: sha(data) })).ok, true, 'free again');
  ws2.close();
});

test('files: the area checked, labels and rows as the PC lists them', async (t) => {
  const asked = [];
  const { ws } = await phone(t, { files: async (area) => { asked.push(area); return { files: [{ name: 'a.md', size: 3, mtime: 5, owner: 'u', dir: false, extra: 1 }], labels: { outbox: '~/outbox' } }; } });
  const r = await ws.req('files', { area: 'shared' });
  assert.deepStrictEqual(r.data, { area: 'shared', labels: { outbox: '~/outbox' }, files: [{ name: 'a.md', size: 3, mtime: 5, owner: 'u', dir: false }] });
  await ws.req('files', { area: '../../etc' });
  await ws.req('files', { area: 'images' });
  assert.deepStrictEqual(asked, ['shared', 'outbox', 'outbox'], 'the image folder is not a list the phone gets');
});

test('download: only a listed file, fetched by the PC then streamed in tagged chunks with size and sha256', async (t) => {
  const content = crypto.randomBytes(P.XFER_CHUNK * 3 + 77);
  const fetched = [];
  const { link, ws, dir } = await phone(t, {
    files: async () => ({ files: [{ name: 'report.md', size: content.length, mtime: 9, dir: false }, { name: 'sub', size: 0, mtime: 1, dir: true },
      { name: 'huge.iso', size: P.MAX_DOWN + 1, mtime: 1, dir: false }], labels: {} }),
    download: async ({ area, file, dest, signal, onBytes }) => {
      fetched.push([area, file.name, signal instanceof AbortSignal]);
      fs.writeFileSync(dest, content);
      onBytes(content.length);
    },
  });
  assert.strictEqual((await ws.req('download', { area: 'outbox', name: '../../etc/passwd' })).error, '목록에 없는 파일입니다. 목록을 새로 읽어 주세요');
  assert.strictEqual((await ws.req('download', { area: 'outbox', name: 'sub' })).error, '목록에 없는 파일입니다. 목록을 새로 읽어 주세요', 'not a folder');
  assert.strictEqual((await ws.req('download', { area: 'outbox', name: 'huge.iso' })).error, '200 MB보다 큰 파일은 폰으로 받을 수 없습니다');
  const r = await ws.req('download', { area: 'inbox', name: 'report.md' });
  assert.deepStrictEqual(r.data, { name: 'report.md', size: content.length, mtime: 9 });
  const parts = [];
  let end;
  for (;;) {
    const m = (ws.later && ws.later.length) ? ws.later.shift() : await ws.next();
    if (m.bin) { assert.strictEqual(m.bin[0], 1, 'tagged as a download chunk'); parts.push(m.bin.subarray(1)); continue; }
    if (m.t === 'xfer' && (m.state === 'done' || m.state === 'error')) { end = m; break; }
  }
  assert.deepStrictEqual(end, { t: 'xfer', way: 'down', state: 'done', name: 'report.md', size: content.length, sha256: sha(content) });
  assert.ok(Buffer.concat(parts).equals(content));
  assert.deepStrictEqual(fetched, [['inbox', 'report.md', true]]);
  for (let i = 0; i < 100 && link.xfers.size; i++) await tick();
  assert.deepStrictEqual(leftovers(dir), []);
});
