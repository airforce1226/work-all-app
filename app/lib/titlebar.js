// 제목 표시줄 자동 숨김 (설정, per PC in ui.json titleBarAutoHide): on Windows and Linux the main window is made
// without the system frame and the page draws its own bar (renderer/titlebar.js), which slides down while the mouse
// is at the top of the window. macOS keeps its own title bar. A window cannot change its frame once made: a changed
// setting applies from the next start (다시 시작).
'use strict';

const available = (os) => os !== 'darwin';
// On unless turned off: the user expected the bar hidden.
const wanted = (ui) => !(ui && ui.titleBarAutoHide === false);
const frameless = (os, ui) => available(os) && wanted(ui);

// The bar's buttons on the window that asked. Closing goes through close(), so the window's close guards
// (deploys running, unsaved MD text) ask exactly as for the system X.
function windowAction(w, action) {
  if (!w || w.isDestroyed()) return false;
  if (action === 'minimize') w.minimize();
  else if (action === 'maximize') { if (w.isMaximized()) w.unmaximize(); else w.maximize(); }
  else if (action === 'close') w.close();
  else return false;
  return true;
}

// Is the mouse (screen point) on the bar: within the window's width and the top `height` px of its content, or on
// the resize edge just above it (as nearTop), so the bar brought down from there does not go straight up again.
function onBar(point, content, height) {
  if (!point || !content) return false;
  const x = point.x - content.x;
  const y = point.y - content.y;
  return x >= 0 && x < content.width && y >= -4 && y < height;
}

// Is the mouse (screen point) at the top of the window (its outer bounds): within its width, from a few px above
// its top edge (the resize edge of a window that is not maximized can sit just outside) to `zone` px below it.
function nearTop(point, bounds, zone) {
  if (!point || !bounds) return false;
  const x = point.x - bounds.x;
  const y = point.y - bounds.y;
  return x >= 0 && x < bounds.width && y >= -4 && y < zone;
}

module.exports = { available, wanted, frameless, windowAction, onBar, nearTop };
