// The MD editor in a window of its own: takes over what 새 창으로 handed to main.js. main.js asks before the
// window closes with unsaved text, so it is told of every change.
'use strict';
/* global wa, docsView, errText, el */

(async () => {
  let state;
  try { state = await wa.docsWindowInit(); } catch (err) { document.body.appendChild(el('p', 'result error', errText(err))); return; }
  const view = docsView({
    places: state.places,
    onChange: (file, dirty) => {
      document.title = (dirty ? '● ' : '') + (file ? `${file} · MD 편집/조회` : 'MD 편집/조회');
      wa.docsDirty(dirty);
    },
  });
  document.body.appendChild(view.page);
  view.bClose.addEventListener('click', () => window.close());
  document.addEventListener('keydown', (e) => {
    if (appMod(e) && !e.shiftKey && e.code === 'KeyW') { e.preventDefault(); window.close(); }
  });
  view.start(null, state);
})();
