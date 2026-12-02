// The CPU temperature badge at the button bar's right end: one saved SSH session, picked from its menu, read
// every few seconds over an ssh of its own, with no tab open. Like lib/stats.js it runs in a pty (a password
// login needs one), so on Windows the frames pass through ConPTY, which repaints: frames have no spaces and
// are found by their markers. lib/exec.js is no use here: its output comes through base64 in blocks, late.
// A stored password goes in unless the server refused it before; a refusal (or a login that broke off after
// the password went in) stops the badge, so a wrong password costs one failed login, never one per retry.
'use strict';
const { isPasswordPrompt, passwordTyper, plainText } = require('./sessions');

const INTERVAL = 10;
// The loop ends by itself after six hours and is reconnected (a server without ClientAlive keeps a dead one).
const MAX_FRAMES = (6 * 3600) / INTERVAL;
const MAX_SENSORS = 16; // a frame stays on one line of the 1000 columns wide pty
const WARN = 70;
const HOT = 85;

// The sensors are found once: CPU hwmon chips (Intel coretemp, AMD k10temp/zenpower, ARM cpu/soc thermal), the
// package/die ones only when there are any (not one per core); else the CPU thermal zones. Values in m°C.
// Names keep [A-Za-z0-9/._-] only (no spaces, commas, colons or semicolons in a frame). `root` is for tests.
function script(root = '') {
  return `export LC_ALL=C
R='${String(root).replace(/'/g, '')}'
P=
A=
clean() { printf '%s' "$1" | tr -c 'A-Za-z0-9/._-' '_'; }
for h in "$R"/sys/class/hwmon/hwmon*; do
  d=$h
  [ -r "$d/name" ] || d=$h/device
  [ -r "$d/name" ] || continue
  read -r nm <"$d/name" || continue
  case "$nm" in coretemp|k10temp|zenpower|cpu_thermal|cpu-thermal|soc_thermal|soc-thermal) ;; *) continue ;; esac
  for f in "$d"/temp*_input; do
    [ -r "$f" ] || continue
    l=
    [ -r "\${f%_input}_label" ] && read -r l <"\${f%_input}_label"
    [ -n "$l" ] || { l=\${f##*/}; l=\${l%_input}; }
    case "$l" in
      Package*|Tctl|Tdie|Tccd*) P="$P$f $(clean "$nm/$l")
" ;;
      *) A="$A$f $(clean "$nm/$l")
" ;;
    esac
  done
done
[ -n "$P" ] || P=$A
if [ -z "$P" ]; then
  for z in "$R"/sys/class/thermal/thermal_zone*; do
    [ -r "$z/type" ] && [ -r "$z/temp" ] || continue
    read -r ty <"$z/type" || continue
    case "$ty" in x86_pkg_temp|*cpu*|*CPU*|*soc*) P="$P$z/temp $(clean "$ty")
" ;; esac
  done
fi
if [ -z "$P" ]; then printf 'WA_TNONE,WA_TEND\\n'; sleep 2; exit 0; fi
P=$(printf '%s' "$P" | head -n ${MAX_SENSORS})
n=0
while [ "$n" -lt ${MAX_FRAMES} ]; do
  n=$((n+1))
  t=
  while read -r f l; do
    v=
    read -r v 2>/dev/null <"$f"
    case "$v" in ''|*[!0-9-]*) continue ;; esac
    t="$t$l:$v;"
  done <<WA_EOF
$P
WA_EOF
  printf 'WA_TEMP,%s,%s,WA_TEND\\n' "$n" "$t"
  sleep ${INTERVAL}
done
`;
}

// Base64 keeps the login shell (bash, csh, ...) and Windows' command line quoting away from the script.
const command = (root) => `echo ${Buffer.from(script(root)).toString('base64')} | base64 -d | sh`;

const FRAME = /WA_TEMP,(\d+),([^,\s]*),WA_TEND|WA_TNONE,WA_TEND/g;

// Complete frames in `text` -> { frames: [{ seq, sensors: [{ name, c }] } | { none: true }], rest }.
function parseFrames(text) {
  const plain = plainText(text);
  const frames = [];
  let end = 0;
  FRAME.lastIndex = 0;
  for (let m = FRAME.exec(plain); m; m = FRAME.exec(plain)) {
    end = m.index + m[0].length;
    if (m[1] == null) { frames.push({ none: true }); continue; }
    const sensors = m[2].split(';').filter(Boolean).map((x) => {
      const i = x.lastIndexOf(':');
      const v = Number(x.slice(i + 1));
      // m°C; a few thermal zones give whole degrees.
      return { name: x.slice(0, i).replace(/_/g, ' '), c: Math.abs(v) >= 1000 ? v / 1000 : v };
    }).filter((s) => s.name && Number.isFinite(s.c) && s.c > -40 && s.c < 150);
    frames.push({ seq: Number(m[1]), sensors });
  }
  return { frames, rest: plain.slice(end).slice(-4000) };
}

// What the badge shows: the hottest sensor, its level, and every sensor for the tooltip.
function summary(f) {
  if (!f.sensors.length) return null;
  const c = Math.round(Math.max(...f.sensors.map((s) => s.c)));
  return { c, level: c >= HOT ? 'hot' : c >= WARN ? 'warn' : 'ok', sensors: f.sensors.map((s) => ({ name: s.name, c: Math.round(s.c) })) };
}

const NOTES = {
  waiting: '온도를 읽는 중입니다',
  nosensor: '이 서버에서 CPU 온도 센서를 찾지 못했습니다.\n가상 서버에는 보통 없습니다',
  dropped: '연결이 끊겨 다시 연결합니다',
  failed: '서버에 접속하지 못해 잠시 뒤 다시 시도합니다',
};

// Keeps one connection for the badge. start() -> a pty for `ssh ... command()`; password() -> the stored
// password to type, or null (asked anew before each login: another tab may have found it wrong meanwhile);
// busy() -> true while another password login to the same account is under way (it waits);
// onState({ temp } | { note, stopped }) as things change. outcome(kind) for a login that ends the badge:
// 'refused' (the typed password was), 'unproven' (it went in and the login broke off before the script ran,
// stop() included: the server may have counted it), 'nopass' (a prompt with nothing to type).
// onLogin() once the login is over (the first frame) and onEnd() whenever an attempt ends, stop() included,
// so the caller may let other password logins to the account in.
// A connection that dropped after `stableMs` reconnects at once; a shorter one backs off like a failure.
function watch({ start, password, busy = () => false, target, onState, onLogin, onEnd, outcome,
  loginMs = 30000, frameWaitMs = INTERVAL * 3000, retryMs = 30000, maxRetryMs = 600000, busyMs = 5000,
  reconnectMs = 2000, stableMs = 60000 }) {
  let stopped = false;
  let pty = null;
  let timer = null;
  let wait = retryMs;
  let attempt = null; // the attempt under way: { typed, got }
  const later = (fn, ms) => { clearTimeout(timer); timer = setTimeout(fn, ms); };
  const say = (note, end = false) => { if (!stopped) onState(end ? { note, stopped: true } : { note }); };
  const backoff = () => { const ms = wait; wait = Math.min(maxRetryMs, wait * 2); later(connect, ms); };
  function connect() {
    timer = null;
    if (stopped) return;
    if (busy()) { later(connect, busyMs); return; }
    let p;
    try { p = start(); } catch (err) { say(`${NOTES.failed}\n${err.message || err}`); backoff(); return; }
    let pw = password(); // after the spawn: a failed one holds no login
    pty = p;
    const a = { typed: false, got: false };
    attempt = a;
    let buf = '';
    let gotAt = 0;
    let lastSeq = 0;
    let promptTail = '';
    let before = '';
    // This attempt is over (only once): `kind` says why.
    const finish = (kind) => {
      if (stopped || pty !== p) return;
      pty = null;
      attempt = null;
      clearTimeout(timer);
      try { p.kill(); } catch { /* gone */ }
      if (onEnd) onEnd();
      if (!a.got && !a.typed && kind !== 'nopass' && kind !== 'none') kind = 'failed';
      if (!a.got && a.typed && kind !== 'refused') kind = 'unproven';
      if (kind === 'refused' || kind === 'unproven' || kind === 'nopass') { stopped = true; outcome(kind); return; }
      if (kind === 'none') { stopped = true; onState({ note: NOTES.nosensor, stopped: true }); return; }
      if (kind === 'dropped') {
        say(NOTES.dropped);
        if (Date.now() - gotAt >= stableMs) { wait = retryMs; later(connect, reconnectMs); } else backoff();
        return;
      }
      const why = plainText(before).split(/[\r\n]+/).map((x) => x.trim()).filter(Boolean).slice(-2).join(' / ');
      say(why ? `${NOTES.failed}\n${why}` : NOTES.failed);
      backoff();
    };
    const armWatchdog = (ms) => later(() => finish(a.got ? 'dropped' : 'failed'), ms);
    const typer = passwordTyper(pw, (text) => { a.typed = true; p.write(text); promptTail = ''; }, target);
    pw = null;
    armWatchdog(loginMs);
    p.onData((d) => {
      if (stopped || pty !== p) return;
      if (!a.got) {
        before = (before + d).slice(-2000);
        promptTail = (promptTail + d).slice(-300);
        typer(d);
        if (isPasswordPrompt(promptTail, target)) { finish(a.typed ? 'refused' : 'nopass'); return; }
      }
      const r = parseFrames(buf + d);
      buf = r.rest;
      for (const f of r.frames) {
        if (!a.got) { a.got = true; gotAt = Date.now(); typer.stop(); if (onLogin) onLogin(); }
        if (f.none) { finish('none'); return; }
        if (f.seq <= lastSeq) continue; // ConPTY repainted its screen
        lastSeq = f.seq;
        armWatchdog(frameWaitMs);
        const s = summary(f);
        if (s) onState({ temp: { ...s, at: Date.now() } });
        else say(NOTES.nosensor);
      }
    });
    p.onExit(() => finish('dropped'));
  }
  say(NOTES.waiting);
  later(connect, 0);
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      const p = pty;
      const a = attempt;
      pty = null;
      attempt = null;
      if (!p) return;
      try { p.kill(); } catch { /* gone */ }
      if (onEnd) onEnd();
      if (a.typed && !a.got) outcome('unproven');
    },
  };
}

module.exports = { INTERVAL, WARN, HOT, script, command, parseFrames, summary, watch, NOTES };
