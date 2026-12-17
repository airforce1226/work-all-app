// 비용 효과 (renderer/costfly.js): the dots' curve and the places they start from.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { costFlyPath, costFlyPlaces, COST_FLY_PLACES } = require('../renderer/costfly');

test('the path starts at the place, ends at the cost and bows upward', () => {
  const a = { x: 100, y: 500 };
  const b = { x: 900, y: 120 };
  const pts = costFlyPath(a, b, 10);
  assert.strictEqual(pts.length, 11);
  assert.deepStrictEqual(pts[0], a);
  assert.ok(Math.abs(pts[10].x - b.x) < 1e-9 && Math.abs(pts[10].y - b.y) < 1e-9);
  // above the straight line between them at the middle
  const mid = pts[5];
  const lineY = a.y + (b.y - a.y) * ((mid.x - a.x) / (b.x - a.x));
  assert.ok(mid.y < lineY, `${mid.y} not above ${lineY}`);
  // a level flight arcs up, at most 160 px
  const flat = costFlyPath({ x: 0, y: 300 }, { x: 1200, y: 300 }, 2);
  assert.ok(flat[1].y < 300 && flat[1].y >= 300 - 160);
  // a row at the top of the window: the bend stays inside it
  assert.ok(costFlyPath({ x: 100, y: 20 }, { x: 1100, y: 40 }, 8).every((p) => p.y >= 8));
  // the same point does not divide by zero
  assert.ok(costFlyPath(a, a, 4).every((p) => p.x === a.x && p.y === a.y));
});

test('places: no two within 12 px, no broken points, at most COST_FLY_PLACES', () => {
  assert.deepStrictEqual(costFlyPlaces(null), []);
  assert.deepStrictEqual(costFlyPlaces([{ x: 10, y: 10 }, { x: 15, y: 14 }, null, { x: NaN, y: 1 }, { x: 40, y: 10 }]),
    [{ x: 10, y: 10 }, { x: 40, y: 10 }]);
  const many = Array.from({ length: 9 }, (_, i) => ({ x: i * 50, y: 0 }));
  assert.strictEqual(costFlyPlaces(many).length, COST_FLY_PLACES);
});
