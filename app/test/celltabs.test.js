// renderer/celltabs.js: which cell's tab bar each tab sits on in a split main area.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const T = require('../renderer/celltabs');

const win = (w) => ({ kind: 'window', session: 's', window: w });
const ssh = (id) => ({ kind: 'ssh', id });
const rdp = (id) => ({ kind: 'rdp', id });
const ids = (list) => list.map((t) => (t.kind === 'ssh' ? t.id : t.kind === 'rdp' ? 'r:' + t.id : '#' + t.window));

test('a tab belongs to the cell showing it, else to its home, else to the fallback', () => {
  const cells = [{ id: 'a', tab: win(1) }, { id: 'b', tab: ssh('x') }];
  const homes = new Map([[T.key(win(1)), 'b'], [T.key(win(2)), 'b'], [T.key(win(3)), 'gone']]);
  assert.strictEqual(T.owner(win(1), cells, homes, 'a'), 'a', 'shown beats home');
  assert.strictEqual(T.owner(win(2), cells, homes, 'a'), 'b');
  assert.strictEqual(T.owner(win(3), cells, homes, 'a'), 'a', 'a home that closed falls back');
  assert.strictEqual(T.owner(ssh('y'), cells, homes, 'b'), 'b', 'no home falls back');
});

test('strips keep the tab order and give every cell an entry', () => {
  const cells = [{ id: 'a', tab: win(1) }, { id: 'b', tab: win(3) }, { id: 'c', tab: null }];
  const homes = new Map([[T.key(win(2)), 'b'], [T.key(ssh('x')), 'a']]);
  const s = T.strips([win(1), win(2), win(3), win(4), ssh('x')], cells, homes, 'a');
  assert.deepStrictEqual(ids(s.get('a')), ['#1', '#4', 'x']);
  assert.deepStrictEqual(ids(s.get('b')), ['#2', '#3']);
  assert.deepStrictEqual(s.get('c'), []);
});

test('pin fixes each tab to its cell, so a later focus change does not move it', () => {
  const cells = [{ id: 'a', tab: win(1) }, { id: 'b', tab: null }];
  const homes = T.pin([win(1), win(2)], cells, new Map(), 'a');
  assert.strictEqual(homes.get(T.key(win(2))), 'a');
  // focus moved to b: an unpinned tab would follow it, a pinned one stays
  assert.deepStrictEqual(ids(T.strips([win(1), win(2)], cells, homes, 'b').get('a')), ['#1', '#2']);
  // a shown tab's home follows the cell showing it
  cells[1].tab = win(2);
  T.pin([win(1), win(2)], cells, homes, 'a');
  assert.strictEqual(homes.get(T.key(win(2))), 'b');
});

test('rehome hands a closing cell its tabs to another', () => {
  const homes = new Map([['k1', 'a'], ['k2', 'b'], ['k3', 'a']]);
  T.rehome(homes, 'a', 'c');
  assert.deepStrictEqual([...homes], [['k1', 'c'], ['k2', 'b'], ['k3', 'c']]);
});

test('nextIn prefers the same kind after, then before, then the other kind', () => {
  const strip = [win(1), ssh('x'), win(2), win(3), ssh('y')];
  assert.deepStrictEqual(ids([T.nextIn(strip, win(2))]), ['#3']);
  assert.deepStrictEqual(ids([T.nextIn(strip, win(3))]), ['#2']);
  assert.deepStrictEqual(ids([T.nextIn(strip, ssh('x'))]), ['y']);
  assert.deepStrictEqual(ids([T.nextIn(strip, ssh('y'))]), ['x']);
  assert.deepStrictEqual(ids([T.nextIn([win(1), ssh('x')], win(1))]), ['x']);
  assert.deepStrictEqual(ids([T.nextIn([ssh('x'), win(1)], win(1))]), ['x'], 'the other kind before it');
  assert.strictEqual(T.nextIn([win(1)], win(1)), null);
  assert.deepStrictEqual(ids([T.nextIn([win(1), win(2)], win(9))]), ['#2'], 'not on the bar: the last of its kind');
});

test('remote desktop tabs have keys of their own and keep to their kind', () => {
  assert.strictEqual(T.key(rdp('x')), 'rdp:x');
  assert.strictEqual(T.key(ssh('x')), 'ssh:x');
  assert.notStrictEqual(T.key(rdp('x')), T.key(ssh('x')), 'an ssh and an rdp tab with the same id differ');
  assert.ok(!T.same(rdp('x'), ssh('x')));
  const cells = [{ id: 'a', tab: rdp('x') }, { id: 'b', tab: null }];
  const homes = new Map([[T.key(rdp('y')), 'b']]);
  assert.deepStrictEqual(ids(T.strips([win(1), ssh('x'), rdp('x'), rdp('y')], cells, homes, 'a').get('a')), ['#1', 'x', 'r:x']);
  const strip = [win(1), rdp('x'), ssh('s'), rdp('y')];
  assert.deepStrictEqual(ids([T.nextIn(strip, rdp('x'))]), ['r:y'], 'the next remote desktop first');
  assert.deepStrictEqual(ids([T.nextIn([win(1), rdp('x'), ssh('s')], rdp('x'))]), ['s'], 'else the tab after it');
});
