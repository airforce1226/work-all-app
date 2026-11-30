// lib/projnames.js: 프로젝트 표시 이름 (labels on the work server, folder names made from them).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const pn = require('../lib/projnames');
const { isSafeName } = require('../lib/remote');

test('folderFor romanizes Hangul, keeps ASCII, and always gives a safe folder name', () => {
  const cases = [['주간 보고 2026', 'jugan-bogo-2026'], ['2026 예산', '2026-yesan'], ['Weekly Report', 'weekly-report'], ['한글', 'hangeul'],
    ['my-app', 'my-app'], ['a-wt-b', 'a-b'], ['x wt wt y', 'x-y'], ['!!!', 'project'], ['', 'project'], ['__wa x', 'wa-x'], ['日本語', 'project'], ['꿈', 'kkum'], ['닭', 'dak']];
  for (const [label, want] of cases) assert.strictEqual(pn.folderFor(label), want, label);
  for (const label of ['주간 보고 2026', '가'.repeat(80), '-x-', 'É', ' ', '1']) {
    const f = pn.folderFor(label);
    assert.ok(isSafeName(f) && /^[A-Za-z0-9]/.test(f) && f.length <= 64 && !f.includes('-wt-') && !f.includes('__wa'), `${label} -> ${f}`);
  }
});

test('freeFolder adds -2, -3 … past the names in use, never making -wt-', () => {
  assert.strictEqual(pn.freeFolder('a', new Set()), 'a');
  assert.strictEqual(pn.freeFolder('a', new Set(['a', 'a-2'])), 'a-3');
  const base = 'x'.repeat(57) + '-wt';
  assert.ok(!pn.freeFolder(base, new Set([base])).includes('-wt-'));
});

test('parseRead tells no file from a file it cannot read', () => {
  assert.deepStrictEqual(pn.parseRead('WA_NONE\n'), { map: {}, ok: true });
  assert.deepStrictEqual(pn.parseRead('WA_NAMES\n{"a-b":"가"}\n'), { map: { 'a-b': '가' }, ok: true });
  assert.strictEqual(pn.parseRead('WA_NAMES\n{"a-b": broken').ok, false);
  assert.strictEqual(pn.parseRead('WA_NAMES\n[1]').ok, false);
  assert.strictEqual(pn.parseRead('ssh: connection lost').ok, false);
});

test('cleanLabel keeps one tidy line of at most 40 characters', () => {
  assert.strictEqual(pn.cleanLabel('  주간\n보고​  2026 '), '주간 보고 2026');
  assert.strictEqual(pn.cleanLabel('‮악성'), '악성');
  assert.strictEqual(Array.from(pn.cleanLabel('가'.repeat(50))).length, 40);
  assert.strictEqual(pn.cleanLabel(null), '');
});

test('parse keeps folder keys with a label that differs from the folder', () => {
  assert.deepStrictEqual(pn.parse('{"jugan-bogo":"주간 보고","../x":"a","b":"b","c":"","d":5,"e":" 이름\\n "}'), { 'jugan-bogo': '주간 보고', e: '이름' });
  assert.deepStrictEqual(pn.parse('not json'), {});
  assert.deepStrictEqual(pn.parse('[1]'), {});
});

test('writeScript and readScript round-trip through sh with any label, nothing of it reaching the shell', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-pn-'));
  try {
    const map = { 'jugan-bogo': "주간 '보고' $(touch pwned) `x`", other: '2026 예산; rm -rf ~' };
    const out = execFileSync('sh', ['-c', pn.writeScript(map)], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    assert.match(out, /WA_OK/);
    assert.ok(!fs.existsSync(path.join(home, 'pwned')) && !fs.existsSync('pwned'));
    const back = execFileSync('sh', ['-c', pn.readScript()], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    assert.deepStrictEqual(pn.parseRead(back), { map, ok: true });
    assert.strictEqual(fs.statSync(path.join(home, pn.FILE)).mode & 0o777, 0o600);
    assert.deepStrictEqual(pn.parseRead(execFileSync('sh', ['-c', pn.readScript()], { env: { ...process.env, HOME: path.join(home, 'none') }, encoding: 'utf8' })), { map: {}, ok: true });
    assert.deepStrictEqual(fs.readdirSync(path.join(home, '.work-all')), ['project-names.json'], 'no temp file left');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
