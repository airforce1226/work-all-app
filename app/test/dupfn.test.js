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

// The page scripts (classic <script> tags, not modules) share one global scope: a top-level function, const, let or
// class with the name of one in an earlier script replaces it for every caller (links.js once declared a
// paneSpans that took over common.js's, and an agent pane's drag selection copied nothing).
test('no two scripts of a page declare the same top-level name', () => {
  const clashes = [];
  for (const page of fs.readdirSync(path.join(root, 'renderer')).filter((f) => f.endsWith('.html')).map((f) => `renderer/${f}`)) {
    const scripts = [...fs.readFileSync(path.join(root, page), 'utf8').matchAll(/<script src="([^"]+)"/g)]
      .map((m) => m[1]).filter((src) => !src.includes('node_modules'));
    const owner = new Map();
    for (const src of scripts) {
      const file = path.join(root, 'renderer', src);
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const m = /^(?:async\s+)?(?:function\s*\*?\s*|const\s+|let\s+|var\s+|class\s+)([\w$]+)/.exec(line);
        if (!m) continue;
        if (owner.has(m[1]) && owner.get(m[1]) !== src) clashes.push(`${page}: ${m[1]} in ${owner.get(m[1])} and ${src}`);
        else owner.set(m[1], src);
      }
    }
  }
  assert.deepStrictEqual(clashes, []);
});
