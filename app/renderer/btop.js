// The btop window: one terminal on the hub's 'btop' pty, sized on its own.
'use strict';
/* global Terminal, FitAddon, wa, WA_TERM_THEME, waTheme, setupLinks */

const term = new Terminal({
  fontFamily: '"D2Coding", "Cascadia Mono", Consolas, Menlo, "Malgun Gothic", "Apple SD Gothic Neo", monospace',
  fontSize: 13, cursorBlink: false, scrollback: 0, theme: WA_TERM_THEME,
});
const fit = new FitAddon.FitAddon();
term.loadAddon(fit);
term.open(document.getElementById('term'));
term.onData((d) => wa.input('btop', d));
setupLinks(term, (url) => wa.openExternal(url)); // Ctrl+click on a URL opens the browser, links.js

function resize() {
  const dims = fit.proposeDimensions();
  if (!dims || !dims.cols || !dims.rows) return;
  if (term.cols !== dims.cols || term.rows !== dims.rows) term.resize(dims.cols, dims.rows);
  wa.resize(dims.cols, dims.rows, 'btop');
}
new ResizeObserver(resize).observe(document.getElementById('term'));

const pick = document.getElementById('server');

// Starts (or switches to) btop on the chosen server; the choice is kept for next time.
function start() {
  document.getElementById('ended').hidden = true;
  term.reset();
  resize();
  wa.btopStart(pick.value || 'main').catch((err) => {
    document.getElementById('ended-text').textContent = String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    document.getElementById('ended').hidden = false;
  });
  term.focus();
}

function fillServers(servers, current) {
  pick.replaceChildren(...servers.map((s) => { const o = document.createElement('option'); o.value = s.id; o.textContent = s.name; return o; }));
  pick.value = servers.some((s) => s.id === current) ? current : 'main';
}
pick.addEventListener('change', start);
wa.onRegistry((r) => { const cur = pick.value; fillServers(r.servers, cur); });

wa.onData((id, d) => { if (id === 'btop') term.write(d); });
wa.onExit((id, info) => {
  if (id !== 'btop') return;
  if (info.reconnect) { term.write('\r\n\x1b[90m[연결이 끊겼습니다. 3초 뒤 다시 연결합니다.]\x1b[0m\r\n'); return; }
  document.getElementById('ended-text').textContent = info.error ? '다시 연결하지 못했습니다: ' + info.error : '서버 모니터링(btop)이 종료되었습니다.';
  document.getElementById('ended').hidden = false;
});
document.getElementById('again').addEventListener('click', start);
document.getElementById('add').addEventListener('click', () => { wa.btopNew(); term.focus(); });
wa.btopServers().then((s) => { fillServers(s.servers, s.current); start(); });
// The colour scheme chosen in the settings (and changes to it).
wa.ui().then((u) => { if (u.termTheme) term.options.theme = waTheme(u.termTheme); });
wa.onTheme((name) => { term.options.theme = waTheme(name); });
window.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !document.getElementById('ended').hidden) start(); });
