// lib/apkcache.js: the phone app's APK cached on the PC. The manifest is checked strictly; a newer build is downloaded
// through a .tmp and kept only when its size and SHA-256 match. A fake source stands in for the work server.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const rmTree = require('./rmtree');
const A = require('../lib/apkcache');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-apkcache-'));
test.after(() => rmTree(root));

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const good = (code, data = Buffer.from(`apk ${code}`)) => ({ code, file: `work-all-${code}.apk`, sha256: sha(data), size: data.length, sha: 'a'.repeat(40) });

test('parseManifest: empty is none; only a whole, well-formed manifest passes', () => {
  assert.strictEqual(A.parseManifest(''), null);
  assert.strictEqual(A.parseManifest(Buffer.from('\n')), null);
  const m = good(7);
  assert.deepStrictEqual(A.parseManifest(JSON.stringify(m)), { code: 7, file: 'work-all-7.apk', sha256: m.sha256, size: m.size });
  const bad = [
    'nope', '[]', 'null', '5',
    { ...m, code: '7' }, { ...m, code: 0 }, { ...m, code: 7.5 }, { ...m, code: 2 ** 60 },
    { ...m, file: 'work-all-8.apk' }, { ...m, file: '../work-all-7.apk' }, { ...m, file: 'work-all-7.apk; rm -rf ~' }, { ...m, file: 7 },
    { ...m, sha256: 'A'.repeat(64) }, { ...m, sha256: 'a'.repeat(63) }, { ...m, sha256: null },
    { ...m, size: 0 }, { ...m, size: -1 }, { ...m, size: '9' }, { ...m, size: A.MAX_SIZE + 1 },
  ];
  for (const b of bad) assert.throws(() => A.parseManifest(typeof b === 'string' ? b : JSON.stringify(b)), Error, JSON.stringify(b));
  assert.throws(() => A.parseManifest(JSON.stringify({ ...m, pad: 'x'.repeat(5000) })), /too large/);
});

test('fileCommand: only an APK name from the manifest reaches the shell', () => {
  assert.strictEqual(A.fileCommand('work-all-12.apk'), `cat ${A.SERVER_DIR}/work-all-12.apk`);
  for (const f of ['x.apk', 'work-all-1.apk ', 'work-all-$(id).apk', '../work-all-1.apk']) assert.throws(() => A.fileCommand(f));
  assert.match(A.manifestCommand(), /android\.json; exit 0$/);
});

test('the VPN QR points only to the work server and binds the token to the published APK', () => {
  const server = { host: '192.0.2.3', port: 22 };
  assert.strictEqual(A.qrServer({ ssh: { host: server.host } }, server), true);
  assert.strictEqual(A.qrServer({ ssh: { host: server.host, port: 2222 } }, server), false);
  assert.strictEqual(A.qrServer({ ssh: { host: 'another-server.example' } }, server), false);
  assert.strictEqual(A.qrServer({}, server), false);
  const apk = good(77);
  const token = 'a'.repeat(43);
  const url = `http://192.0.2.3:47863/android/${token}/${apk.file}`;
  const qr = { ...apk, token, url, until: 10000, left: 3 };
  const answer = (value) => `ssh banner\r\nWA_ANDROID_QR=${JSON.stringify(value)}\r\n`;
  assert.deepStrictEqual(A.parseQr(answer(qr), '192.0.2.3'), {
    ...A.parseManifest(JSON.stringify(apk)), via: 'vpn', url, token, until: 10000, left: 3,
  });
  assert.strictEqual(A.parseQr(answer({ ...qr, url: url.replace('192.0.2.3', '100.64.0.1') }), '192.0.2.3'), null);
  assert.strictEqual(A.parseQr(answer({ ...qr, url: url.replace(':47863', ':80') }), server.host), null);
  assert.strictEqual(A.parseQr(answer({ ...qr, url: url.replace('http://', 'http://user@') }), server.host), null);
  assert.strictEqual(A.parseQr(answer({ ...qr, url: url.replace(apk.file, 'work-all-78.apk') }), '192.0.2.3'), null);
  assert.strictEqual(A.parseQr(answer({ ...qr, left: 4 }), '192.0.2.3'), null);
  assert.strictEqual(A.parseQr(answer({ error: 'denied' }), '192.0.2.3'), null);
  assert.throws(() => A.qrCommand('abc; id'));
  assert.match(A.qrCommand(), /android-download\.py issue$/);
  assert.match(A.qrCommand(token), /android-download\.py revoke [A-Za-z0-9_-]{43}$/);
});

test('the iPhone QR: an itms-services link to an https manifest under the token, bound to the published IPA', () => {
  const token = 'b'.repeat(43);
  const manifest = `https://proxy.example.com/ios/${token}/manifest.plist`;
  const ipa = { version: '0.1.32', build: 32, file: 'work-all-32.ipa', size: 1234, sha256: 'c'.repeat(64) };
  const qr = { ...ipa, token, manifest, url: `itms-services://?action=download-manifest&url=${encodeURIComponent(manifest)}`, until: 20000, left: 3 };
  const answer = (value) => `ssh banner\r\nWA_IOS_QR=${JSON.stringify(value)}\r\n`;
  const want = { ...ipa, url: qr.url, manifest, token, until: 20000, left: 3, teamName: null };
  assert.deepStrictEqual(A.parseIosQr(answer(qr)), want);
  assert.deepStrictEqual(A.parseIosQr(answer({ ...qr, teamName: 'Example Corp' })), { ...want, teamName: 'Example Corp' });
  assert.strictEqual(A.parseIosQr(answer({ ...qr, teamName: '<b>x</b>' })).teamName, null, 'an odd signer name is left out, not shown');
  assert.strictEqual(A.parseIosQr(answer({ ...qr, teamName: '에이피에스 주식회사' })).teamName, '에이피에스 주식회사', 'a Korean signer name is shown');
  // Python's quote(safe='') and a link that encodes differently but names the same manifest: rebuilt the same way.
  assert.strictEqual(A.parseIosQr(answer({ ...qr, url: `itms-services://?action=download-manifest&url=${manifest.replace(/\//g, '%2F').replace(':', '%3A')}` })).url, qr.url);
  for (const [error, exp] of [['denied', 'denied'], ['busy', 'busy'], ['unavailable', 'unavailable'], ['noipa', 'noipa']]) {
    assert.deepStrictEqual(A.parseIosQr(answer({ error })), { error: exp });
  }
  const bad = [
    { error: 'other' },
    { ...qr, manifest: manifest.replace('https://', 'http://'), url: `itms-services://?action=download-manifest&url=${encodeURIComponent(manifest.replace('https://', 'http://'))}` },
    { ...qr, manifest: manifest.replace('.com/', '.com:8443/') },
    { ...qr, manifest: manifest.replace('https://', 'https://user@') },
    { ...qr, manifest: manifest.replace('proxy.example.com', '10.0.0.5') },
    { ...qr, manifest: `${manifest}?x=1` },
    { ...qr, manifest: manifest.replace(token, 'a'.repeat(43)) },
    { ...qr, url: `itms-services://?action=download-manifest&url=${encodeURIComponent(manifest.replace('proxy', 'evil'))}` },
    { ...qr, url: `itms-services://?action=download-manifest&url=${encodeURIComponent(manifest)}&x=1` },
    { ...qr, url: `https://proxy.example.com/?action=download-manifest&url=${encodeURIComponent(manifest)}` },
    { ...qr, file: 'work-all-33.ipa' }, { ...qr, build: 0 }, { ...qr, version: '1.0; id' }, { ...qr, sha256: 'C'.repeat(64) },
    { ...qr, size: A.IOS_MAX_SIZE + 1 }, { ...qr, left: 4 }, { ...qr, left: 0 }, { ...qr, until: '1' }, { ...qr, token: 'short' },
  ];
  for (const b of bad) assert.strictEqual(A.parseIosQr(answer(b)), null, JSON.stringify(b));
  assert.strictEqual(A.parseIosQr(`WA_ANDROID_QR=${JSON.stringify(qr)}`), null);
  assert.strictEqual(A.parseIosQr('no line'), null);
  assert.match(A.iosQrCommand(), /android-download\.py issue-ios$/);
});

// A fake work server: the manifest's text and the files it serves (optionally other bytes than the manifest says).
function source(manifest, files) {
  const calls = { read: 0, download: [] };
  return {
    calls,
    read: async () => { calls.read++; return Buffer.from(typeof manifest === 'string' ? manifest : JSON.stringify(manifest)); },
    download: async (m, onData) => {
      calls.download.push(m.file);
      const data = files[m.file];
      if (!data) throw new Error('no such file');
      for (let i = 0; i < data.length; i += 3) await onData(data.subarray(i, i + 3));
    },
  };
}

function cache(name) {
  const dir = path.join(root, name);
  const lines = [];
  let changes = 0;
  const c = new A.ApkCache({ dir, log: (l) => lines.push(l), onChange: () => { changes++; } });
  return { c, dir, lines, changes: () => changes };
}

test('check: a newer build is downloaded, kept, announced and survives a restart; older ones go', async () => {
  const { c, dir, changes } = cache('newer');
  assert.strictEqual(c.current(), null);
  assert.strictEqual(c.file(), null);
  const d5 = Buffer.from('five'.repeat(50));
  const m5 = good(5, d5);
  assert.deepStrictEqual(await c.check(source(m5, { 'work-all-5.apk': d5 })), { code: 5, sha256: m5.sha256, size: m5.size });
  assert.strictEqual(c.file(), path.join(dir, 'work-all-5.apk'));
  assert.deepStrictEqual(fs.readFileSync(c.file()), d5);
  assert.strictEqual(changes(), 1);

  // The same build again: nothing is downloaded.
  const same = source(m5, { 'work-all-5.apk': d5 });
  await c.check(same);
  assert.deepStrictEqual(same.calls.download, []);
  // An older one neither.
  const older = source(good(4), { 'work-all-4.apk': Buffer.from('apk 4') });
  await c.check(older);
  assert.deepStrictEqual(older.calls.download, []);
  assert.strictEqual(c.current().code, 5);

  fs.writeFileSync(path.join(dir, 'work-all-3.apk.tmp'), 'left over');
  const d6 = Buffer.from('six'.repeat(70));
  await c.check(source(good(6, d6), { 'work-all-6.apk': d6 }));
  assert.strictEqual(c.current().code, 6);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['apk.json', 'work-all-6.apk']);
  assert.strictEqual(changes(), 2);

  // A new start finds it; a file cut short since is not offered.
  assert.strictEqual(new A.ApkCache({ dir, log() {} }).current().code, 6);
  fs.writeFileSync(path.join(dir, 'work-all-6.apk'), 'short');
  assert.strictEqual(new A.ApkCache({ dir, log() {} }).current(), null);
});

test('check: a wrong SHA-256, a wrong size or a failed download keeps the old build and leaves no file', async () => {
  const { c, dir, lines, changes } = cache('bad');
  const d1 = Buffer.from('one');
  await c.check(source(good(1, d1), { 'work-all-1.apk': d1 }));
  const d2 = Buffer.from('two'.repeat(10));
  const cases = [
    { ...good(2, d2), sha256: sha(Buffer.from('other')) }, // other bytes than the manifest names
    { ...good(2, d2), size: d2.length - 1 }, // more bytes than it says
    { ...good(2, d2), size: d2.length + 1 }, // fewer
  ];
  for (const m of cases) {
    assert.strictEqual((await c.check(source(m, { 'work-all-2.apk': d2 }))).code, 1);
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['apk.json', 'work-all-1.apk']);
  }
  assert.strictEqual((await c.check(source(good(2, d2), {}))).code, 1); // the download fails
  assert.strictEqual((await c.check(source('{"code":', {}))).code, 1); // a broken manifest
  assert.strictEqual(c.file(), path.join(dir, 'work-all-1.apk'));
  assert.strictEqual(changes(), 1);
  assert.strictEqual(lines.filter((l) => l.startsWith('apk: work-all-2.apk:')).length, 4);
  assert.ok(lines.some((l) => /apk: manifest: android\.json is not JSON/.test(l)));
});

test('check: nothing published yet is no error; one check at a time', async () => {
  const { c, lines } = cache('none');
  assert.strictEqual(await c.check(source('', {})), null);
  assert.deepStrictEqual(lines, []);
  const d = Buffer.from('x'.repeat(30));
  const src = source(good(9, d), { 'work-all-9.apk': d });
  const [a, b] = await Promise.all([c.check(src), c.check(src)]);
  assert.deepStrictEqual(a, b);
  assert.strictEqual(src.calls.read, 1);
  assert.deepStrictEqual(src.calls.download, ['work-all-9.apk']);
});
