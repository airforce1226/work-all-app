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
