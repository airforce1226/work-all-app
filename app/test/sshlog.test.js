'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const L = require('../lib/sshlog');

test('a session log keeps the text: no colors or carriage returns, an escape split between chunks still goes', () => {
  let out = '';
  const w = L.logWriter({ write: (t) => { out += t; } });
  w.feed('\x1b[1;32muser@h\x1b[0m:~$ ls\r\n');
  w.feed('a.txt  b.txt\r\n\x1b[');
  w.feed('0m$ ');
  w.end();
  assert.strictEqual(out, 'user@h:~$ ls\na.txt  b.txt\n$ ');
});

test('with stamps each line starts with its time, also a line that comes in pieces', () => {
  let out = '';
  const now = () => new Date(2026, 10, 5, 9, 8, 7);
  const w = L.logWriter({ write: (t) => { out += t; }, stamp: true, now });
  w.feed('one\r\ntw');
  w.feed('o\r\n\r\nthree');
  w.end();
  assert.strictEqual(out, '[09:08:07] one\n[09:08:07] two\n\n[09:08:07] three');
});

test('log files: a folder per session (a name Windows takes), a file per connection', () => {
  const f = L.logFile('/logs', 'IH/DB: 1?', new Date(2026, 0, 2, 3, 4, 5));
  assert.strictEqual(f, path.join('/logs', 'IH_DB_ 1_', '20260102-030405.log'));
  assert.strictEqual(L.safeName('web. '), 'web');
  assert.strictEqual(L.safeName(''), 'session');
});
