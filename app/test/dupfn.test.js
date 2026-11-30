// A script's top-level function declared twice is not an error: the later one silently replaces the earlier
// everywhere (main.js once got a second saveUi, and 채팅 알림 끄기 wrote to the wrong file).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const files = ['main.js', 'preload.js', 'boot.js', ...['renderer', 'lib'].flatMap((d) =>
  fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith('.js')).map((f) => `${d}/${f}`))];

test('no top-level function is declared twice in a file', () => {
  const dups = [];
  for (const f of files) {
    const seen = new Map();
    fs.readFileSync(path.join(root, f), 'utf8').split('\n').forEach((line, i) => {
      const m = /^(?:async\s+)?function\s*\*?\s*([\w$]+)\s*\(/.exec(line);
      if (!m) return;
      if (seen.has(m[1])) dups.push(`${f}: ${m[1]} (lines ${seen.get(m[1])} and ${i + 1})`);
      else seen.set(m[1], i + 1);
    });
  }
  assert.deepStrictEqual(dups, []);
});
