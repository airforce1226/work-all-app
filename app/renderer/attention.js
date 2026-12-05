// 주의 표시 without the DOM (renderer.js draws it; test/attention.test.js). A tree window's `awaiting`
// (lib/hub.js awaitingOf) is { app, event, at }: its agent ended a turn ('stop') or asks ('prompt'; null: an
// older hook that does not say), and nobody answered it since.
'use strict';
const WaAttention = (() => {
  // The windows waiting for an answer: the questions ('prompt', null) first, then the finished turns ('stop'), each the
  // one waiting longest first: [{ session, window, at, event, app }]. pick(w): a window's wait (renderer/common.js
  // askOf: a pane showing a menu asks too), its `awaiting` by default.
  function waiting(tree, pick = (w) => w.awaiting) {
    const list = [];
    for (const p of tree || []) {
      for (const w of p.windows || []) {
        const a = pick(w);
        if (a) list.push({ session: p.session, window: w.index, at: a.at || 0, event: a.event || null, app: a.app || '' });
      }
    }
    const done = (x) => (x.event === 'stop' ? 1 : 0);
    return list.sort((a, b) => done(a) - done(b) || a.at - b.at || a.session.localeCompare(b.session) || a.window - b.window);
  }

  // 다음 대기 창으로: the one after `current` ({ session, window }) in that order, round; the first when current is
  // not one of them. null when none waits.
  function next(list, current) {
    if (!list.length) return null;
    const i = current ? list.findIndex((x) => x.session === current.session && x.window === current.window) : -1;
    return list[(i + 1) % list.length];
  }

  return { waiting, next };
})();
if (typeof module !== 'undefined') module.exports = WaAttention;
