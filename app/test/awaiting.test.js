// lib/awaiting.js: which waiting agent a window stands for, and which typed keys answer it.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const W = require('../lib/awaiting');

test('which waiting agent the window stands for: the pane the notice named, never a guess', () => {
  const two = { agents: [{ pane: '%3' }, { pane: '%4' }], activePane: '%4' };
  const one = { agents: [{ pane: '%3' }, { pane: '%3' }], activePane: '%1' };
  const e = (pane, event, at) => ({ key: pane || '', pane, event, at });
  // B (%4, active) asks, A (%3) ended its turn: the active B, and B is at a prompt.
  assert.deepStrictEqual(W.target([e('%3', 'stop', 2), e('%4', 'prompt', 1)], two), e('%4', 'prompt', 1));
  assert.deepStrictEqual(W.target([e('%3', 'stop', 2), e('%4', 'prompt', 1)], { ...two, activePane: '%9' }), null, 'two named, none active');
  assert.deepStrictEqual(W.target([e('%3', 'stop', 2)], two), e('%3', 'stop', 2), 'the only one named');
  // An older line without a pane: only with exactly one agent pane in the window.
  assert.deepStrictEqual(W.target([e(null, 'stop', 1)], one), { ...e(null, 'stop', 1), pane: '%3' });
  assert.strictEqual(W.target([e(null, 'stop', 1)], two), null);
  assert.strictEqual(W.target([e(null, 'stop', 1)], { agents: [] }), null);
  assert.strictEqual(W.target([], one), null);
  assert.deepStrictEqual(W.agentPanes({ agents: [{ pane: '3; rm' }, { pane: '%2' }] }), ['%2']);
});

test('typed keys answer the agent; mouse, focus and query replies do not', () => {
  for (const d of ['a', '\r', '\x03', '한', '\x1b[200~text\x1b[201~', '\x1b[A\r']) assert.strictEqual(W.isReply(d), true, JSON.stringify(d));
  for (const d of ['', '\x1b', '\x1b[I', '\x1b[O', '\x1b[<0;10;5M', '\x1b[<64;3;4m', '\x1b[M a!', '\x1b[?1;2c', '\x1b[12;40R', '\x1b]11;rgb:0000/0000/0000\x07', '\x1b[A', '\x1bOB']) {
    assert.strictEqual(W.isReply(d), false, JSON.stringify(d));
  }
});
