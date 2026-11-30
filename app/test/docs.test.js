'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const docs = require('../lib/docs');

const fakeSsh = path.join(__dirname, 'fake-ssh');
const profile = { ssh: { host: 'localhost', user: 'tester', port: 22 } };

test('pathWord keeps ~ outside the quotes and refuses relative or odd paths', () => {
  assert.strictEqual(docs.pathWord('~/project/a b/README.md'), "~/'project/a b/README.md'");
  assert.strictEqual(docs.pathWord("/srv/share/it's.md"), "'/srv/share/it'\\''s.md'");
  assert.throws(() => docs.pathWord('relative.md'), /\/ 또는 ~\//);
  assert.throws(() => docs.pathWord('/x\ny'));
});

test('list, read and save markdown on the server with a conflict check', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-docs-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.WA_TEST_HOME = home;
  const proj = path.join(home, 'project', 'p');
  fs.mkdirSync(path.join(proj, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'README.md'), '# 제목\n');
  fs.writeFileSync(path.join(proj, 'docs', '설계 문서.md'), 'a');
  fs.writeFileSync(path.join(proj, 'node_modules', 'x', 'README.md'), 'dep');
  fs.chmodSync(path.join(proj, 'README.md'), 0o640);

  const l = await docs.list(fakeSsh, profile, '~/project/p');
  assert.deepStrictEqual(l.files.map((f) => f.path).sort(), ['README.md', 'docs/설계 문서.md']);
  assert.strictEqual(l.root, proj);
  await assert.rejects(docs.list(fakeSsh, profile, '~/nope'), /폴더를 열 수 없습니다/);

  const r = await docs.read(fakeSsh, profile, '~/project/p/README.md');
  assert.strictEqual(r.text, '# 제목\n');
  const w = await docs.write(fakeSsh, profile, '~/project/p/README.md', '# 바뀐 제목\n', r.mtime);
  assert.strictEqual(w.ok, true);
  assert.strictEqual(fs.readFileSync(path.join(proj, 'README.md'), 'utf8'), '# 바뀐 제목\n');
  assert.strictEqual(fs.statSync(path.join(proj, 'README.md')).mode & 0o777, 0o640, 'mode is kept');

  // Someone else changed it after we read it.
  fs.utimesSync(path.join(proj, 'README.md'), new Date(), new Date(Date.now() + 5000));
  const c = await docs.write(fakeSsh, profile, '~/project/p/README.md', 'mine', w.mtime);
  assert.strictEqual(c.conflict, true);
  assert.strictEqual(fs.readFileSync(path.join(proj, 'README.md'), 'utf8'), '# 바뀐 제목\n', 'not overwritten');

  const n = await docs.write(fakeSsh, profile, '~/project/p/new.md', '새 파일', 0);
  assert.strictEqual(n.ok, true);
  await assert.rejects(docs.read(fakeSsh, profile, '~/project/p/missing.md'), /파일이 없습니다/);
});
