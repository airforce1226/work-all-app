// 비용 효과: when the AI Flow cost goes up, blue dots fly from where an AI Flow agent worked (its pane on screen, or
// its row in the sidebar) to 사용량's cost line; when the first lands the amount counts up with a little hop and a
// "+n원" rises above it. renderer.js picks the places and the moment (aiFlowCountTo); this file only draws. The
// switch beside the AI Flow title turns it off (wa.costFly in localStorage, on by default). Nothing moves under
// prefers-reduced-motion.
/* global document, matchMedia */
'use strict';

const COST_FLY_DOTS = 5; // dots per place
const COST_FLY_GAP_MS = 55; // between two dots of a place
const COST_FLY_MS = 700; // one dot's flight; the first lands then and the count starts
const COST_FLY_PLACES = 4; // at most this many places fly at once
const COST_FLY_STEPS = 14;

// Points of a curve from a to b ({ x, y }, page pixels) bowed upward by a third of the distance (at most 160 px), so
// a flight across the window arcs over it instead of crossing it in a line; the bend stays at or below `top` (a
// row at the top of the sidebar does not fly off the window). steps + 1 points, a first and b last.
function costFlyPath(a, b, steps = COST_FLY_STEPS, top = 8) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const bow = Math.min(160, len / 3);
  let nx = -dy / len;
  let ny = dx / len;
  if (ny > 0) { nx = -nx; ny = -ny; } // the side that goes up
  const c = { x: (a.x + b.x) / 2 + nx * bow, y: Math.max((a.y + b.y) / 2 + ny * bow, Math.min(top, a.y, b.y)) };
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    pts.push({ x: u * u * a.x + 2 * u * t * c.x + t * t * b.x, y: u * u * a.y + 2 * u * t * c.y + t * t * b.y });
  }
  return pts;
}

// The places to fly from, without two within 12 px of each other (several panes of a folded project share its row),
// at most COST_FLY_PLACES.
function costFlyPlaces(points) {
  const out = [];
  for (const p of points || []) {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if (out.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 12)) continue;
    out.push(p);
    if (out.length === COST_FLY_PLACES) break;
  }
  return out;
}

function costFlyLayer() {
  let layer = document.getElementById('cost-fly');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'cost-fly';
    layer.setAttribute('aria-hidden', 'true');
    document.body.appendChild(layer);
  }
  return layer;
}

const costFlyCalm = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

// Flies the dots from each of `from` (points) to the middle of `target`'s box. -> ms until the first lands, or
// null when nothing flew: no place, the window hidden, the target not on screen (scrolled away or covered: the
// point is not its own), reduced motion, no Web Animations.
function costFly(from, target) {
  const places = costFlyPlaces(from);
  if (!places.length || !target || !target.isConnected || document.hidden || costFlyCalm()) return null;
  const r = target.getBoundingClientRect();
  if (!r.width || !r.height || typeof target.animate !== 'function') return null;
  const to = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  const hit = document.elementFromPoint(to.x, to.y);
  if (!hit || !(hit === target || target.contains(hit))) return null;
  const layer = costFlyLayer();
  for (const a of places) {
    for (let i = 0; i < COST_FLY_DOTS; i++) {
      const jitter = { x: a.x + (Math.random() - 0.5) * 14, y: a.y + (Math.random() - 0.5) * 10 };
      const pts = costFlyPath(jitter, to);
      const dot = document.createElement('span');
      dot.className = 'cost-fly-dot';
      layer.appendChild(dot);
      const size = 1 - i * 0.12; // the leading dot largest, the tail thinning out
      const anim = dot.animate(pts.map((p, k) => ({
        transform: `translate(${p.x}px, ${p.y}px) scale(${(size * (1 - 0.45 * k / pts.length)).toFixed(3)})`,
        opacity: k === 0 ? 0 : k === pts.length - 1 ? 0.35 : 1,
      })), { duration: COST_FLY_MS, delay: i * COST_FLY_GAP_MS, easing: 'cubic-bezier(.5, 0, .8, .45)', fill: 'both' });
      anim.onfinish = () => dot.remove();
      anim.oncancel = () => dot.remove();
    }
  }
  return COST_FLY_MS;
}

// The landing: the amount hops, and `plus` (e.g. "+12원", '' for none) rises over it and fades.
function costFlyLand(target, plus) {
  if (!target || !target.isConnected || costFlyCalm() || typeof target.animate !== 'function') return;
  target.animate([
    { transform: 'translateY(0) scale(1)' },
    { transform: 'translateY(-4px) scale(1.18)', offset: 0.3 },
    { transform: 'translateY(1px) scale(0.97)', offset: 0.65 },
    { transform: 'translateY(0) scale(1)' },
  ], { duration: 480, easing: 'ease-out' });
  if (!plus) return;
  const r = target.getBoundingClientRect();
  const tag = document.createElement('span');
  tag.className = 'cost-fly-plus';
  tag.textContent = plus;
  costFlyLayer().appendChild(tag);
  const x = r.left + r.width / 2;
  const anim = tag.animate([
    { transform: `translate(${x}px, ${r.top}px) translate(-50%, 0)`, opacity: 0 },
    { transform: `translate(${x}px, ${r.top - 8}px) translate(-50%, 0)`, opacity: 1, offset: 0.25 },
    { transform: `translate(${x}px, ${r.top - 22}px) translate(-50%, 0)`, opacity: 0 },
  ], { duration: 1100, easing: 'ease-out', fill: 'both' });
  anim.onfinish = () => tag.remove();
  anim.oncancel = () => tag.remove();
}

if (typeof module !== 'undefined') module.exports = { costFlyPath, costFlyPlaces, COST_FLY_PLACES };
