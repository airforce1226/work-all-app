// Cells of the main area as a binary split tree, without the DOM (renderer.js draws it; test/layout.test.js).
// A node is a cell { type: 'cell', id } (renderer.js keeps what it shows on the same object, so cells keep
// their identity through every change) or a split { type: 'split', id, dir, ratio, a, b }: dir 'row' puts
// a left of b, 'col' puts a above b, and ratio is a's share of the room.
'use strict';
const WaLayout = (() => {
  const MIN_RATIO = 0.05;

  const cell = (id) => ({ type: 'cell', id });

  // Cells left to right, top to bottom.
  function cells(node) {
    if (!node) return [];
    return node.type === 'cell' ? [node] : [...cells(node.a), ...cells(node.b)];
  }

  function find(node, id) {
    if (!node) return null;
    if (node.id === id) return node;
    return node.type === 'split' ? find(node.a, id) || find(node.b, id) : null;
  }

  // The node beside `id` under the same split, or null for the root.
  function sibling(node, id) {
    if (!node || node.type !== 'split') return null;
    if (node.a.id === id) return node.b;
    if (node.b.id === id) return node.a;
    return sibling(node.a, id) || sibling(node.b, id);
  }

  // The tree with node `id` replaced by fn(node).
  function replace(node, id, fn) {
    if (!node) return node;
    if (node.id === id) return fn(node);
    if (node.type !== 'split') return node;
    const a = replace(node.a, id, fn);
    const b = replace(node.b, id, fn);
    return a === node.a && b === node.b ? node : { ...node, a, b };
  }

  // Splits cell `id` in two; `fresh` goes to `side` ('left', 'right', 'top' or 'bottom') of it, half each.
  function split(root, id, side, fresh, splitId) {
    if (!['left', 'right', 'top', 'bottom'].includes(side)) throw new Error('bad side ' + side);
    const target = find(root, id);
    if (!target || target.type !== 'cell') throw new Error('no cell ' + id);
    if (find(root, fresh.id) || find(root, splitId)) throw new Error('id in use');
    const dir = side === 'left' || side === 'right' ? 'row' : 'col';
    const first = side === 'left' || side === 'top';
    return replace(root, id, (c) => ({ type: 'split', id: splitId, dir, ratio: 0.5, a: first ? fresh : c, b: first ? c : fresh }));
  }

  // The tree without cell `id`: its sibling takes the split's place. null when it was the only cell.
  function remove(root, id) {
    if (!root) return null;
    if (root.id === id) return root.type === 'cell' ? null : root;
    const walk = (node) => {
      if (node.type !== 'split') return node;
      if (node.a.id === id && node.a.type === 'cell') return node.b;
      if (node.b.id === id && node.b.type === 'cell') return node.a;
      const a = walk(node.a);
      const b = walk(node.b);
      return a === node.a && b === node.b ? node : { ...node, a, b };
    };
    return walk(root);
  }

  const clampRatio = (r) => Math.min(1 - MIN_RATIO, Math.max(MIN_RATIO, Number.isFinite(r) ? r : 0.5));

  function setRatio(root, splitId, ratio) {
    return replace(root, splitId, (s) => (s.type === 'split' ? { ...s, ratio: clampRatio(ratio) } : s));
  }

  // Ratio for a divider dragged to (x, y) in a split's box, keeping each side at least minPx wide/high.
  function ratioAt(rect, dir, x, y, minPx = 0) {
    const size = dir === 'row' ? rect.width : rect.height;
    if (!(size > 0)) return 0.5;
    const pos = dir === 'row' ? x - rect.left : y - rect.top;
    const lo = Math.min(0.5, minPx / size);
    return clampRatio(Math.min(1 - lo, Math.max(lo, pos / size)));
  }

  // Where a tab dropped at (x, y) on a cell's box goes: an edge band (edge = share of the width or height)
  // splits that way, the middle shows the tab in the cell. Near a corner the closer edge wins.
  function zoneAt(rect, x, y, edge = 0.25) {
    if (!(rect.width > 0 && rect.height > 0)) return 'center';
    const fx = (x - rect.left) / rect.width;
    const fy = (y - rect.top) / rect.height;
    const near = [['left', fx], ['right', 1 - fx], ['top', fy], ['bottom', 1 - fy]].filter(([, d]) => d < edge);
    if (!near.length) return 'center';
    return near.sort((p, q) => p[1] - q[1])[0][0];
  }

  // The part of a cell's box the drop indicator covers for a zone (same units as rect).
  function zoneRect(rect, zone) {
    const { left, top, width, height } = rect;
    if (zone === 'left') return { left, top, width: width / 2, height };
    if (zone === 'right') return { left: left + width / 2, top, width: width / 2, height };
    if (zone === 'top') return { left, top, width, height: height / 2 };
    if (zone === 'bottom') return { left, top: top + height / 2, width, height: height / 2 };
    return { left, top, width, height };
  }

  return { cell, cells, find, sibling, split, remove, setRatio, clampRatio, ratioAt, zoneAt, zoneRect, MIN_RATIO };
})();
if (typeof module !== 'undefined') module.exports = WaLayout;
