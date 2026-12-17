'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { freshTestDir } = require('../lib/testdir');

const busy = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });

test('freshTestDir empties the folder when it can', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-td-'));
  fs.mkdirSync(path.join(base, 'ft', 'userData'), { recursive: true });
  fs.writeFileSync(path.join(base, 'ft', 'userData', 'x'), 'x');
  assert.strictEqual(freshTestDir(base, 'ft'), path.join(base, 'ft'));
  assert.ok(!fs.existsSync(path.join(base, 'ft')));
  fs.rmSync(base, { recursive: true, force: true });
});

test('freshTestDir takes a fresh folder beside a locked one, after a few tries, and tidies old ones away', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-td-'));
  for (const d of ['ft', 'ft-100', 'ft-200', 'ft-x', 'other']) fs.mkdirSync(path.join(base, d));
  let tries = 0;
  const rm = (p, o) => { if (p === path.join(base, 'ft')) { tries++; throw busy(); } return fs.rmSync(p, o); };
  const dir = freshTestDir(base, 'ft', { rm, now: () => 300, pause: () => {} });
  assert.strictEqual(dir, path.join(base, 'ft-300'));
  assert.strictEqual(tries, 5);
  assert.deepStrictEqual(fs.readdirSync(base).sort(), ['ft', 'ft-x', 'other']);
  fs.rmSync(base, { recursive: true, force: true });
});

test('freshTestDir: a missing parent folder is no error', () => {
  const base = path.join(os.tmpdir(), `wa-td-none-${process.pid}`);
  assert.strictEqual(freshTestDir(base, 'ft'), path.join(base, 'ft'));
});
