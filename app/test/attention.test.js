// renderer/attention.js: which windows wait for an answer, and the next one to go to.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const A = require('../renderer/attention');

const tree = [
  { session: 'b', windows: [{ index: 1, awaiting: { app: 'Claude', event: 'stop', at: 30 } }, { index: 2 }] },
  { session: 'a', windows: [{ index: 0, awaiting: { app: 'Codex', event: 'prompt', at: 10 } }, { index: 3, awaiting: { app: 'Claude', event: null, at: 30 } }] },
];

test('waiting windows: the longest waiting first, ties by session and window', () => {
  assert.deepStrictEqual(A.waiting(tree).map((x) => `${x.session}:${x.window}`), ['a:0', 'a:3', 'b:1']);
  assert.deepStrictEqual(A.waiting([]), []);
  assert.deepStrictEqual(A.waiting(null), []);
});

test('waiting windows: questions before finished turns (Stop), however long those wait', () => {
  const t = [{ session: 'c', windows: [{ index: 0, awaiting: { app: 'Claude', event: 'stop', at: 1 } }, { index: 1, awaiting: { app: 'Claude', event: 'prompt', at: 50 } }] }];
  assert.deepStrictEqual(A.waiting(t).map((x) => x.window), [1, 0]);
});

test('다음 대기 창: the one after the current, round; the first from elsewhere', () => {
  const list = A.waiting(tree);
  assert.deepStrictEqual(A.next(list, null), list[0]);
  assert.deepStrictEqual(A.next(list, { session: 'zz', window: 9 }), list[0]);
  assert.deepStrictEqual(A.next(list, { session: 'a', window: 0 }), list[1]);
  assert.deepStrictEqual(A.next(list, { session: 'b', window: 1 }), list[0], 'round');
  assert.strictEqual(A.next([], null), null);
});
