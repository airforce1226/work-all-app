// Where a window opens next time. getNormalBounds() is Windows' restore rectangle (WINDOWPLACEMENT.rcNormalPosition),
// which for a window snapped to a screen edge or a Snap layout zone (Win+arrow, dragging to an edge) is where it was
// before the snap: saved that way, the window came back on its monitor but unsnapped, in its old size. A window in
// its normal state is kept where it is (getBounds). Maximized or full screen: the restore rectangle, the state is kept
// apart. Minimized: the last place seen while it was shown (`last`), else the restore rectangle.
'use strict';

function windowPlace(w, last) {
  if (w.isMinimized()) return last || w.getNormalBounds();
  if (w.isMaximized() || w.isFullScreen()) return w.getNormalBounds();
  return w.getBounds();
}

// Puts a just-made window at b again. On Windows, a window made with bounds on a monitor whose scale differs from
// the primary one's lands on that monitor but is sized with the other scale (a half-screen window on a 150% laptop
// screen came back 1.5 times as wide). setBounds on the window that exists converts with the scale of the monitor it
// is on. Once more at ready-to-show, as the scale change can reach the window after it is made. Only for a full place
// (x and y); not while maximized or minimized.
function placeAgain(w, b) {
  if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y) || !(b.width > 0) || !(b.height > 0)) return;
  const want = { x: b.x, y: b.y, width: b.width, height: b.height };
  const set = () => { if (!w.isDestroyed() && !w.isMaximized() && !w.isMinimized()) w.setBounds(want); };
  set();
  w.once('ready-to-show', set);
}

module.exports = { windowPlace, placeAgain };
