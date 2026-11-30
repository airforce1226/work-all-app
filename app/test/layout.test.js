// renderer/layout.js: the split tree of the main area's cells.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const L = require('../renderer/layout');

// The tree as text: cells by id, splits as dir(a,b).
const shape = (n) => (n.type === 'cell' ? n.id : `${n.dir}(${shape(n.a)},${shape(n.b)})`);

test('split puts the new cell on the asked side and nests', () => {
  const a = L.cell('a');
  let root = L.split(a, 'a', 'right', L.cell('b'), 's1');
  assert.strictEqual(shape(root), 'row(a,b)');
  assert.strictEqual(root.ratio, 0.5);
  assert.strictEqual(root.a, a, 'cells keep their identity');
  root = L.split(root, 'b', 'bottom', L.cell('c'), 's2');
  assert.strictEqual(shape(root), 'row(a,col(b,c))');
  root = L.split(root, 'a', 'top', L.cell('d'), 's3');
  assert.strictEqual(shape(root), 'row(col(d,a),col(b,c))');
  root = L.split(root, 'c', 'left', L.cell('e'), 's4');
  assert.strictEqual(shape(root), 'row(col(d,a),col(b,row(e,c)))');
  assert.deepStrictEqual(L.cells(root).map((c) => c.id), ['d', 'a', 'b', 'e', 'c']);
  assert.throws(() => L.split(root, 's1', 'left', L.cell('f'), 's5'), /no cell/);
  assert.throws(() => L.split(root, 'a', 'left', L.cell('b'), 's5'), /in use/);
  assert.throws(() => L.split(root, 'a', 'middle', L.cell('f'), 's5'), /bad side/);
});

test('remove lets the sibling take the place of the split, also a nested one', () => {
  let root = L.split(L.cell('a'), 'a', 'right', L.cell('b'), 's1');
  root = L.split(root, 'b', 'bottom', L.cell('c'), 's2');
  root = L.setRatio(root, 's1', 0.3);
  assert.strictEqual(L.sibling(root, 'b').id, 'c');
  assert.strictEqual(L.sibling(root, 'a').id, 's2');
  assert.strictEqual(L.sibling(root, 's1'), null);
  const noB = L.remove(root, 'b');
  assert.strictEqual(shape(noB), 'row(a,c)');
  assert.strictEqual(noB.ratio, 0.3, 'the outer split keeps its ratio');
  assert.strictEqual(shape(root), 'row(a,col(b,c))', 'the old tree is untouched');
  assert.strictEqual(shape(L.remove(root, 'a')), 'col(b,c)');
  assert.strictEqual(L.remove(L.cell('a'), 'a'), null, 'the only cell');
  assert.strictEqual(L.remove(root, 's2'), root, 'splits are not removed directly');
  assert.strictEqual(L.remove(root, 'x'), root);
});

test('ratios are clamped, also while a divider is dragged', () => {
  let root = L.split(L.cell('a'), 'a', 'right', L.cell('b'), 's1');
  assert.strictEqual(L.setRatio(root, 's1', 0.7).ratio, 0.7);
  assert.strictEqual(L.setRatio(root, 's1', 2).ratio, 1 - L.MIN_RATIO);
  assert.strictEqual(L.setRatio(root, 's1', NaN).ratio, 0.5);
  assert.strictEqual(L.setRatio(root, 'a', 0.2), root, 'a cell has no ratio');
  const rect = { left: 100, top: 50, width: 1000, height: 400 };
  assert.strictEqual(L.ratioAt(rect, 'row', 350, 0), 0.25);
  assert.strictEqual(L.ratioAt(rect, 'col', 0, 150), 0.25);
  assert.strictEqual(L.ratioAt(rect, 'row', 120, 0, 100), 0.1, 'each side keeps minPx');
  assert.strictEqual(L.ratioAt(rect, 'row', 1090, 0, 100), 0.9);
  assert.strictEqual(L.ratioAt({ left: 0, top: 0, width: 0, height: 0 }, 'row', 5, 5), 0.5);
});

test('zoneAt picks the edge band under the pointer, else the middle', () => {
  const r = { left: 0, top: 0, width: 400, height: 200 };
  assert.strictEqual(L.zoneAt(r, 200, 100), 'center');
  assert.strictEqual(L.zoneAt(r, 20, 100), 'left');
  assert.strictEqual(L.zoneAt(r, 390, 100), 'right');
  assert.strictEqual(L.zoneAt(r, 200, 10), 'top');
  assert.strictEqual(L.zoneAt(r, 200, 195), 'bottom');
  assert.strictEqual(L.zoneAt(r, 5, 40), 'left', 'the closer edge wins in a corner');
  assert.strictEqual(L.zoneAt(r, 60, 4), 'top');
  assert.deepStrictEqual(L.zoneRect(r, 'right'), { left: 200, top: 0, width: 200, height: 200 });
  assert.deepStrictEqual(L.zoneRect(r, 'bottom'), { left: 0, top: 100, width: 400, height: 100 });
  assert.deepStrictEqual(L.zoneRect(r, 'center'), r);
});
