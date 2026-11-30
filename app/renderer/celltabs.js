// Which cell's tab bar each main-area tab sits on while the area is split, without the DOM (renderer.js
// draws the bars; test/celltabs.test.js). A tab is { kind: 'window', session, window }, { kind: 'ssh', id } or
// { kind: 'rdp', id } (a remote desktop);
// a cell is { id, tab } (tab: what it shows, or null). homes maps a tab's key to the id of the cell it was
// last shown in, so a split area keeps each tab on the bar of its own part, like browser windows side by side.
'use strict';
const WaCellTabs = (() => {
  const key = (t) => (t.kind === 'window' ? `win:${t.session}:${t.window}` : `${t.kind}:${t.id}`);
  const same = (a, b) => !!a && !!b && key(a) === key(b);

  // The id of the cell a tab belongs to: the cell showing it, else its home while that cell is there,
  // else fallbackId.
  function owner(tab, cells, homes, fallbackId) {
    const shown = cells.find((c) => same(c.tab, tab));
    if (shown) return shown.id;
    const home = homes.get(key(tab));
    return cells.some((c) => c.id === home) ? home : fallbackId;
  }

  // Sets the home of every tab to the cell it belongs to now (owner), so a tab with no home, or whose cell
  // went, stays where it is when the focus moves. Returns homes.
  function pin(tabs, cells, homes, fallbackId) {
    for (const t of tabs) homes.set(key(t), owner(t, cells, homes, fallbackId));
    return homes;
  }

  // cell id -> its tabs, in the order of `tabs` (every cell has an entry, maybe empty).
  function strips(tabs, cells, homes, fallbackId) {
    const out = new Map(cells.map((c) => [c.id, []]));
    for (const t of tabs) {
      const id = owner(t, cells, homes, fallbackId);
      if (out.has(id)) out.get(id).push(t);
    }
    return out;
  }

  // Moves every tab whose home is cell `fromId` to cell `toId` (a cell that closes hands its tabs over).
  function rehome(homes, fromId, toId) {
    for (const [k, v] of homes) if (v === fromId) homes.set(k, toId);
    return homes;
  }

  // The tab a cell goes to when `gone` leaves its bar (strip: the bar before it went): the next tab of the
  // same kind after it, else before it, else the nearest of the other kind after it, else before. null when
  // it was the only one.
  function nextIn(strip, gone) {
    const i = strip.findIndex((t) => same(t, gone));
    const rest = strip.filter((t) => !same(t, gone));
    if (!rest.length) return null;
    const at = i < 0 ? rest.length : i; // the index in `rest` of what came right after it
    const kind = gone.kind;
    const after = rest.slice(at);
    const before = rest.slice(0, at).reverse();
    return after.find((t) => t.kind === kind) || before.find((t) => t.kind === kind) || after[0] || before[0];
  }

  return { key, same, owner, pin, strips, rehome, nextIn };
})();
if (typeof module !== 'undefined') module.exports = WaCellTabs;
