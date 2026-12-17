'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const files = require('../lib/files');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-files-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const fakeSsh = path.join(__dirname, 'fake-ssh');
const profile = { ssh: { host: 'localhost', user: 'tester', port: 22 } };

test('tarHeader writes names GNU tar reads back, Korean and long ones included', () => {
  const now = Math.floor(Date.now() / 1000);
  const long = 'x'.repeat(120) + '.txt';
  const parts = [];
  for (const [name, data] of [['보고서/', null], ['보고서/결과 요약.md', '안녕'], [long, 'long']]) {
    if (data == null) { parts.push(files.tarHeader(name, 0, '5', now)); continue; }
    const buf = Buffer.from(data);
    parts.push(files.tarHeader(name, buf.length, '0', now), buf, Buffer.alloc((512 - (buf.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  const tarFile = path.join(root, 't.tar');
  fs.writeFileSync(tarFile, Buffer.concat(parts));
  const listed = execFileSync('tar', ['-tf', tarFile], { encoding: 'utf8' }).trim().split('\n');
  assert.deepStrictEqual(listed, ['보고서/', '보고서/결과 요약.md', long]);
  const out = path.join(root, 'x');
  fs.mkdirSync(out);
  execFileSync('tar', ['-xf', tarFile, '-C', out]);
  assert.strictEqual(fs.readFileSync(path.join(out, '보고서', '결과 요약.md'), 'utf8'), '안녕');
});

test('folders rejects unsafe server folders', () => {
  assert.deepStrictEqual(files.folders({}), { ...files.DEFAULTS, shared: '/srv/share' });
  assert.throws(() => files.folders({ files: { shared: 'relative/x' } }), /absolute/);
  assert.throws(() => files.areaDir({}, '../x'), /unknown area/);
  assert.throws(() => files.folders({ files: { inbox: "in'box" } }));
  assert.throws(() => files.folders({ files: { inbox: '../etc' } }));
});

test('filesExist: files under the server home only, in the order asked, one ssh for all', async () => {
  const home = path.join(root, 'home-exists');
  fs.mkdirSync(path.join(home, 'screenshots'), { recursive: true });
  process.env.WA_TEST_HOME = home;
  fs.writeFileSync(path.join(home, 'screenshots', "it's (2).png"), 'x');
  const outside = path.join(root, 'outside.png');
  fs.writeFileSync(outside, 'x');
  assert.deepStrictEqual(await files.filesExist(fakeSsh, profile, [
    path.join(home, 'screenshots', "it's (2).png"), path.join(home, 'screenshots', 'gone.png'), path.join(home, 'screenshots'), outside,
  ]), [true, false, false, false]);
  assert.deepStrictEqual(await files.filesExist(fakeSsh, profile, []), []);
});

test('upload sends images and other files to their folders; outbox lists and downloads', async () => {
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  process.env.WA_TEST_HOME = home;
  const src = path.join(root, 'src');
  fs.mkdirSync(path.join(src, '폴더', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(src, 'clip-20261026-120000.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(src, 'notes.txt'), 'hello');
  fs.writeFileSync(path.join(src, '폴더', 'sub', '한글.txt'), 'x'.repeat(70000));
  const progress = [];
  const r = await files.upload(fakeSsh, profile, [
    path.join(src, 'clip-20261026-120000.png'), path.join(src, 'notes.txt'), path.join(src, '폴더'), path.join(src, 'missing'),
  ], { onProgress: (d, t) => progress.push([d, t]) });
  assert.deepStrictEqual(r.paths.sort(), [`${home}/inbox/notes.txt`, `${home}/inbox/폴더`, `${home}/screenshots/clip-20261026-120000.png`].sort());
  assert.deepStrictEqual(r.skipped, ['missing']);
  assert.strictEqual(fs.readFileSync(path.join(home, 'inbox', '폴더', 'sub', '한글.txt'), 'utf8').length, 70000);
  assert.strictEqual(fs.readFileSync(path.join(home, 'inbox', 'notes.txt'), 'utf8'), 'hello');
  assert.deepStrictEqual(progress[progress.length - 1], [70009, 70009]);

  fs.mkdirSync(path.join(home, 'outbox'));
  fs.writeFileSync(path.join(home, 'outbox', '보고서-20261026.md'), '# 보고서\n');
  fs.writeFileSync(path.join(home, 'outbox', 'a:b.txt'), 'colon');
  const list = await files.listOutbox(fakeSsh, profile);
  assert.deepStrictEqual(list.map((x) => x.name).sort(), ['a:b.txt', '보고서-20261026.md']);
  const dl = path.join(root, 'dl');
  fs.mkdirSync(dl);
  for (const f of list) await files.downloadOne(fakeSsh, profile, f, path.join(dl, files.localName(f.name)));
  assert.strictEqual(fs.readFileSync(path.join(dl, '보고서-20261026.md'), 'utf8'), '# 보고서\n');
  assert.strictEqual(fs.readFileSync(path.join(dl, 'a_b.txt'), 'utf8'), 'colon');
  await assert.rejects(files.downloadOne(fakeSsh, profile, { name: 'gone.txt', size: 1, mtime: 0 }, path.join(dl, 'gone.txt')));
  assert.ok(!fs.existsSync(path.join(dl, 'gone.txt.part')), 'no partial file left');
});

test('a failing server command ends the upload instead of hanging', async () => {
  const home = path.join(root, 'home-fail');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'inbox'), 'a file where the folder should be'); // mkdir -p fails at once
  process.env.WA_TEST_HOME = home;
  const big = path.join(root, 'big.bin');
  fs.writeFileSync(big, Buffer.alloc(4 * 1024 * 1024, 7));
  const started = Date.now();
  await assert.rejects(files.upload(fakeSsh, profile, [big]), /File exists|Already exists|Not a directory|exited/);
  assert.ok(Date.now() - started < 10000);
});

test('cancel stops an upload as 취소됨; a file gone after planning is skipped alone', async () => {
  const home = path.join(root, 'home-cancel');
  fs.mkdirSync(home);
  process.env.WA_TEST_HOME = home;
  const big = path.join(root, 'huge.bin');
  fs.writeFileSync(big, Buffer.alloc(64 * 1024 * 1024, 1));
  const ctrl = new AbortController();
  const p = files.upload(fakeSsh, profile, [big], { signal: ctrl.signal, onProgress: (d) => { if (d > 1024 * 1024) ctrl.abort(); } });
  await assert.rejects(p, /취소됨/);

  const a = path.join(root, 'keep.txt');
  const b = path.join(root, 'vanish.txt');
  fs.writeFileSync(a, 'keep');
  fs.writeFileSync(b, 'gone');
  const planned = await files.plan([a, b], profile);
  fs.rmSync(b);
  const r = await files.upload(fakeSsh, profile, [a, b], { planned });
  assert.deepStrictEqual(r.skipped, ['vanish.txt']);
  assert.strictEqual(fs.readFileSync(path.join(home, 'inbox', 'keep.txt'), 'utf8'), 'keep');
});

test('download into a folder that cannot be written fails cleanly; names are made safe', async () => {
  const home = path.join(root, 'home-dl');
  fs.mkdirSync(path.join(home, 'outbox'), { recursive: true });
  fs.writeFileSync(path.join(home, 'outbox', 'r.txt'), 'x'.repeat(300000));
  fs.writeFileSync(path.join(home, 'outbox', 'two\nlines.txt'), 'n');
  process.env.WA_TEST_HOME = home;
  const list = await files.listOutbox(fakeSsh, profile);
  assert.deepStrictEqual(list.map((f) => f.name).sort(), ['r.txt', 'two\nlines.txt'], 'a newline in a name is one file, not two rows');
  const ro = path.join(root, 'readonly');
  fs.mkdirSync(ro);
  fs.chmodSync(ro, 0o500);
  try {
    await assert.rejects(files.downloadOne(fakeSsh, profile, list.find((f) => f.name === 'r.txt'), path.join(ro, 'r.txt')));
  } finally { fs.chmodSync(ro, 0o700); }
  assert.deepStrictEqual(fs.readdirSync(ro), []);
  const del = await files.deleteOutbox(fakeSsh, profile, ['r.txt', '../escape', 'not-there.txt']);
  assert.strictEqual(del.deleted, 1, 'only listed names are deleted');
  assert.deepStrictEqual((await files.listOutbox(fakeSsh, profile)).map((f) => f.name), ['two\nlines.txt']);
  assert.strictEqual(files.localName('con.md'), '_con.md');
  assert.strictEqual(files.localName('COM1'), '_COM1');
  assert.strictEqual(files.localName('console.log'), 'console.log');
  assert.throws(() => files.folders({ files: { images: '/srv/shots' } }), /상대 경로/);
});

test('inbox lists folders too; the shared folder takes uploads, shows owners and deletes only listed files', async () => {
  const home = path.join(root, 'home-share');
  const shared = path.join(root, 'shared-dir');
  fs.mkdirSync(path.join(home, 'inbox', 'a-folder'), { recursive: true });
  fs.writeFileSync(path.join(home, 'inbox', 'note.txt'), 'n');
  fs.mkdirSync(shared);
  process.env.WA_TEST_HOME = home;
  const prof = { ...profile, files: { shared } };
  const inbox = await files.listOutbox(fakeSsh, prof, 'inbox');
  assert.deepStrictEqual(inbox.map((x) => [x.name, x.dir]).sort(), [['a-folder', true], ['note.txt', false]]);
  assert.strictEqual((await files.deleteOutbox(fakeSsh, prof, ['a-folder'], 'inbox')).deleted, 0, 'folders are never removed');

  const src = path.join(root, '공유할.png');
  fs.writeFileSync(src, 'img');
  const r = await files.upload(fakeSsh, prof, [src], { target: 'shared' });
  assert.deepStrictEqual(r.paths, [`${shared}/공유할.png`], 'an image goes to the shared folder, not screenshots');
  const list = await files.listOutbox(fakeSsh, prof, 'shared');
  assert.deepStrictEqual(list.map((x) => [x.name, x.owner]), [['공유할.png', require('os').userInfo().username]]);
  const dl = path.join(root, 'dl-share');
  fs.mkdirSync(dl);
  await files.downloadOne(fakeSsh, prof, list[0], path.join(dl, 'x.png'), { area: 'shared' });
  assert.strictEqual(fs.readFileSync(path.join(dl, 'x.png'), 'utf8'), 'img');
  assert.deepStrictEqual(await files.deleteOutbox(fakeSsh, prof, ['공유할.png'], 'shared'), { deleted: 1, failed: [] });
});

test('freeName and freePath: a phone upload never replaces a server file; the next free " (n)" name in its folder', async () => {
  assert.strictEqual(files.freeName('a.txt', new Set(['b.txt'])), 'a.txt');
  assert.strictEqual(files.freeName('a.txt', new Set(['a.txt', 'a (2).txt'])), 'a (3).txt');
  assert.strictEqual(files.freeName('README', new Set(['README'])), 'README (2)');
  assert.strictEqual(files.freeName('x.tar.gz', new Set(['x.tar.gz'])), 'x.tar (2).gz');
  const home = path.join(root, 'home-free');
  fs.mkdirSync(path.join(home, 'inbox'), { recursive: true });
  fs.mkdirSync(path.join(home, 'screenshots'));
  fs.writeFileSync(path.join(home, 'inbox', '메모.txt'), 'old');
  fs.writeFileSync(path.join(home, 'inbox', '메모 (2).txt'), 'old');
  fs.writeFileSync(path.join(home, 'screenshots', 'clip-1.png'), 'old');
  process.env.WA_TEST_HOME = home;
  const src = path.join(root, 'free-src');
  fs.mkdirSync(src);
  for (const n of ['메모.txt', 'clip-1.png', 'new.txt']) fs.writeFileSync(path.join(src, n), 'new');
  assert.strictEqual(await files.freePath(fakeSsh, profile, path.join(src, '메모.txt')), path.join(src, '메모 (3).txt'));
  assert.strictEqual(await files.freePath(fakeSsh, profile, path.join(src, 'clip-1.png')), path.join(src, 'clip-1 (2).png'), 'images: the image folder is looked at');
  assert.strictEqual(await files.freePath(fakeSsh, profile, path.join(src, 'new.txt')), path.join(src, 'new.txt'));
  const r = await files.upload(fakeSsh, profile, [path.join(src, '메모 (3).txt'), path.join(src, 'clip-1 (2).png')]);
  assert.deepStrictEqual(r.paths.sort(), [`${home}/inbox/메모 (3).txt`, `${home}/screenshots/clip-1 (2).png`].sort());
  assert.strictEqual(fs.readFileSync(path.join(home, 'inbox', '메모.txt'), 'utf8'), 'old', 'the old file is kept');
  assert.deepStrictEqual(fs.readdirSync(path.join(home, 'inbox')).sort(), ['메모 (2).txt', '메모 (3).txt', '메모.txt']);
});

test('a 한글 name a Mac gives decomposed (NFD) goes to the server composed (NFC)', async () => {
  const dir = path.join(root, 'nfd');
  const nfd = '보고서'.normalize('NFD');
  fs.mkdirSync(path.join(dir, '자료'.normalize('NFD')), { recursive: true });
  fs.writeFileSync(path.join(dir, `${nfd}.txt`), 'a');
  fs.writeFileSync(path.join(dir, '자료'.normalize('NFD'), `${nfd}.md`), 'b');
  const planned = await files.plan([path.join(dir, `${nfd}.txt`), path.join(dir, '자료'.normalize('NFD'))], profile);
  const names = Object.values(planned.groups).flatMap((g) => g.entries.map((e) => e.name)).sort();
  assert.deepStrictEqual(names, ['보고서.txt', '자료', '자료/보고서.md'].map((n) => n.normalize('NFC')).sort());
  for (const n of names) assert.strictEqual(n, n.normalize('NFC'));
});

test('two names that differ only in their Unicode form upload once, the other is listed as skipped', async () => {
  const dir = path.join(root, 'twins', '자료');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '보고서.md'.normalize('NFC')), 'a');
  fs.writeFileSync(path.join(dir, '보고서.md'.normalize('NFD')), 'b'); // Linux and Windows can hold both
  const planned = await files.plan([dir], profile);
  const names = Object.values(planned.groups).flatMap((g) => g.entries.map((e) => e.name));
  assert.deepStrictEqual(names.filter((n) => n === '자료/보고서.md'), ['자료/보고서.md'], 'one entry, not one overwriting the other');
  assert.deepStrictEqual(planned.skipped, ['자료/보고서.md']);
});

test('areaPrefixes lists the folders the files page can receive from, for ~ and /home/<user>', () => {
  assert.deepStrictEqual(files.areaPrefixes(profile, 'tester'), [
    ['~/outbox/', 'outbox'], ['/home/tester/outbox/', 'outbox'], ['~/inbox/', 'inbox'], ['/home/tester/inbox/', 'inbox'], ['/srv/share/', 'shared'],
  ]);
  const custom = { ssh: { user: 'u' }, files: { outbox: 'out/x', inbox: 'in', shared: '/data/share/' } };
  assert.deepStrictEqual(files.areaPrefixes(custom, 'u').map((p) => p[0]), ['~/out/x/', '/home/u/out/x/', '~/in/', '/home/u/in/', '/data/share/']);
});

test('areaPrefixes and areaFileOf in local mode: the home folders only (no shared folder there)', () => {
  const local = { name: 'local', kind: 'local', wsl: { distro: 'work-all', user: 'leejh' }, paths: {} };
  assert.deepStrictEqual(files.areaPrefixes(local, 'leejh'), [
    ['~/outbox/', 'outbox'], ['/home/leejh/outbox/', 'outbox'], ['~/inbox/', 'inbox'], ['/home/leejh/inbox/', 'inbox'],
  ]);
  assert.deepStrictEqual(files.areaFileOf(local, 'leejh', '/home/leejh/outbox/a.md'), { area: 'outbox', name: 'a.md' });
  assert.strictEqual(files.areaFileOf(local, 'leejh', '/srv/share/a.md'), null);
});

test('areaFileOf maps a path in a file area to { area, name } and refuses everything else', () => {
  const of = (p) => files.areaFileOf(profile, 'tester', p);
  assert.deepStrictEqual(of('~/outbox/보고서-20261205.docx'), { area: 'outbox', name: '보고서-20261205.docx' });
  assert.deepStrictEqual(of('/home/tester/outbox/a (1).md'), { area: 'outbox', name: 'a (1).md' });
  assert.deepStrictEqual(of('~/inbox/x.png'), { area: 'inbox', name: 'x.png' });
  assert.deepStrictEqual(of('/home/tester/inbox/x.png'), { area: 'inbox', name: 'x.png' });
  assert.deepStrictEqual(of('/srv/share/team.xlsx'), { area: 'shared', name: 'team.xlsx' });
  assert.strictEqual(of('/home/other/outbox/x.md'), null); // another user's home
  assert.strictEqual(of('~/outbox/sub/x.md'), null); // nested
  assert.strictEqual(of('~/outbox/../.ssh/id'), null);
  assert.strictEqual(of('~/outbox/..'), null);
  assert.strictEqual(of('~/outbox/.'), null);
  assert.strictEqual(of('~/outbox/'), null);
  assert.strictEqual(of('~/outbox2/x.md'), null);
  assert.strictEqual(of('/srv/share/../etc/passwd'), null);
  assert.strictEqual(of('/etc/passwd'), null);
  assert.strictEqual(of('~/outbox/a\0b'), null);
  assert.strictEqual(of(42), null);
  assert.strictEqual(of('~/outbox/' + 'x'.repeat(5000)), null);
});

test('pickLocal reuses an identical local copy, never overwrites a different one', () => {
  const entry = { name: 'a.docx', size: 10, mtime: 1_700_000_000_000 };
  const stats = { 'a.docx': { size: 10, mtimeMs: 1_700_000_001_500 }, 'a (2).docx': { size: 11, mtimeMs: 1 } };
  const pick = (names, st) => files.pickLocal(entry, names, (n) => st[n] || null);
  assert.deepStrictEqual(pick([], {}), { name: 'a.docx', fresh: true }); // nothing local: receive under the plain name
  assert.deepStrictEqual(pick(['a.docx'], stats), { name: 'a.docx', fresh: false }); // same size, mtime within 2 s
  assert.deepStrictEqual(pick(['a.docx'], { 'a.docx': { size: 10, mtimeMs: 1_700_000_005_000 } }), { name: 'a (2).docx', fresh: true }); // other mtime
  assert.deepStrictEqual(pick(['a.docx'], { 'a.docx': { size: 9, mtimeMs: entry.mtime } }), { name: 'a (2).docx', fresh: true }); // other size
  assert.deepStrictEqual(pick(['a.docx', 'a (2).docx'], { 'a.docx': { size: 9, mtimeMs: 1 }, 'a (2).docx': { size: 10, mtimeMs: entry.mtime } }), { name: 'a (2).docx', fresh: false }); // an earlier copy
  assert.deepStrictEqual(pick(['a.docx', 'a (2).docx'], { 'a.docx': { size: 9, mtimeMs: 1 }, 'a (2).docx': { size: 11, mtimeMs: 1 } }), { name: 'a (3).docx', fresh: true });
  assert.deepStrictEqual(files.pickLocal({ ...entry, name: 'con.md' }, [], () => null), { name: '_con.md', fresh: true }); // Windows name
  assert.deepStrictEqual(pick(['A.DOCX'], { 'A.DOCX': { size: 9, mtimeMs: 1 } }), { name: 'a (2).docx', fresh: true }); // case-insensitive local folder
});

test('opensDirectly is false for file types the OS would run, true for documents', () => {
  for (const n of ['a.exe', 'A.BAT', 'x.cmd', 'x.com', 'x.lnk', 'x.ps1', 'x.psm1', 'x.vbs', 'x.vbe', 'x.js', 'x.jse', 'x.wsf', 'x.wsh', 'x.hta', 'x.msi', 'x.msp', 'x.scr', 'x.cpl', 'x.jar', 'x.url', 'x.reg', 'x.pif', 'x.appref-ms', 'report.docx.exe', 'x.exe.', 'x.exe ', 'x.Exe']) {
    assert.strictEqual(files.opensDirectly(n), false, n);
  }
  for (const n of ['보고서.docx', 'a.pdf', 'a.md', 'a.xlsx', 'a.png', 'noext', 'exe', 'a.exe.txt', 'a.json']) assert.strictEqual(files.opensDirectly(n), true, n);
});

test('listedFile: the clicked name, or a listed file it starts with followed by a Korean particle or punctuation', () => {
  const list = [
    { name: '보고서-20261207.md', dir: false }, { name: 'a.md', dir: false }, { name: 'a.md.bak', dir: false },
    { name: 'notes', dir: false }, { name: 'sub.md', dir: true },
  ];
  const got = (n) => (files.listedFile(list, n) || {}).name || null;
  assert.strictEqual(got('a.md'), 'a.md');
  assert.strictEqual(got('a.md.bak'), 'a.md.bak');
  assert.strictEqual(got('보고서-20261207.md에'), '보고서-20261207.md');
  assert.strictEqual(got('보고서-20261207.md를'), '보고서-20261207.md');
  assert.strictEqual(got('a.md에서'), 'a.md');
  assert.strictEqual(got('a.md,'), 'a.md');
  assert.strictEqual(got('a.mdx'), null, 'a letter after it: another name');
  assert.strictEqual(got('a.md2'), null);
  assert.strictEqual(got('a.md.old'), null);
  assert.strictEqual(got('a.m'), null, 'a name cut short is not guessed');
  assert.strictEqual(got('notes에'), null, 'only names with an extension');
  assert.strictEqual(got('a.md최종.md'), null, 'another file name, not a particle');
  assert.strictEqual(got('sub.md에'), null, 'never a folder');
  // review: a name cut short that a longer listed name starts with is not taken for the shorter file
  const two = [{ name: '회의록.md', dir: false }, { name: '회의록.md최종본.docx', dir: false }];
  assert.strictEqual(files.listedFile(two, '회의록.md최종본'), null);
  assert.strictEqual(files.listedFile(two, '회의록.md').name, '회의록.md');
  assert.strictEqual(files.listedFile(two, '회의록.md최종본.docx').name, '회의록.md최종본.docx');
  assert.strictEqual(files.listedFile([{ name: 'a.md', dir: false }, { name: 'a.md최종', dir: true }], 'a.md에').name, 'a.md', 'a folder is not a longer name');
});
