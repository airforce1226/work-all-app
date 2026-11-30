// The one-line hardware figures under a saved session's terminal: CPU, free RAM, free disk, swap, load.
// They come over a second ssh of the session's own (nothing is ever typed into the user's shell), which
// opens only after the tab's own login: a wrong stored password must not count two failures on the server.
// It runs in a pty because a password login needs one, so on Windows the frames pass through ConPTY, which
// repaints: frames have no spaces (runs of them may become cursor moves) and are found by their markers.
'use strict';
const crypto = require('crypto');
const { isPasswordPrompt, passwordTyper, plainText } = require('./sessions');

const digest = (pw) => crypto.createHash('sha256').update(String(pw)).digest('hex');

const INTERVAL = 5;
// The loop ends by itself after a day (and is reconnected): if the network dies, a server without
// ClientAlive would otherwise keep it until TCP gives up.
const MAX_FRAMES = (24 * 3600) / INTERVAL;
const FAST_FS = 'tmpfs devtmpfs squashfs overlay efivarfs'.split(' ').map((t) => `-x ${t}`).join(' ');
// -l: local file systems only, df on a hung NFS mount would stop the loop.
const SCRIPT = `export LC_ALL=C
[ -r /proc/meminfo ] || exit 3
n=0
while [ "$n" -lt ${MAX_FRAMES} ]; do
  n=$((n+1))
  a=$(awk 'FILENAME=="/proc/stat"{if($1=="cpu"){for(i=2;i<=9&&i<=NF;i++)t+=$i;b=t-$5-$6}else if($1~/^cpu[0-9]/)c++;next}
FILENAME=="/proc/meminfo"{m[$1]=$2;next}
{l=$1}
END{v=m["MemAvailable:"];if(v=="")v=m["MemFree:"]+m["Buffers:"]+m["Cached:"];printf "%.0f,%.0f,%d,%.0f,%.0f,%.0f,%.0f,%s",b,t,c,m["MemTotal:"],v,m["SwapTotal:"],m["SwapFree:"],l}' /proc/stat /proc/meminfo /proc/loadavg)
  d=$(df -Plk ${FAST_FS} 2>/dev/null)
  [ -n "$d" ] || d=$(df -Pk / 2>/dev/null)
  d=$(printf '%s\\n' "$d" | awk 'NR>1&&NF==6&&$2>0&&$6!~/,/&&length($6)<=60&&c++<30{printf "%s:%.0f:%.0f;",$6,$2,$4}')
  printf 'WA_STAT,%s,%s,%s,WA_END\\n' "$n" "$a" "$d"
  sleep ${INTERVAL}
done
`;

// Base64 keeps the login shell (bash, csh, ...) and Windows' command line quoting away from the script.
const command = () => `echo ${Buffer.from(SCRIPT).toString('base64')} | base64 -d | sh`;

const FRAME = /WA_STAT,(\d+),(\d+),(\d+),(\d+),(\d+),(\d+),(\d+),(\d+),([\d.]+),([^,\r\n]*),WA_END/g;

// Complete frames in `text` -> { frames, rest } (rest: what may still become one).
function parseFrames(text) {
  const plain = plainText(text);
  const frames = [];
  let end = 0;
  FRAME.lastIndex = 0;
  for (let m = FRAME.exec(plain); m; m = FRAME.exec(plain)) {
    end = m.index + m[0].length;
    const disks = m[10].split(';').filter(Boolean).map((x) => {
      const f = x.split(':');
      return { mount: f.slice(0, -2).join(':'), totalKb: Number(f[f.length - 2]), freeKb: Number(f[f.length - 1]) };
    }).filter((d) => d.mount.startsWith('/') && d.totalKb > 0 && Number.isFinite(d.freeKb));
    frames.push({ seq: Number(m[1]), cpuBusy: Number(m[2]), cpuTotal: Number(m[3]), cpus: Number(m[4]), memTotalKb: Number(m[5]), memFreeKb: Number(m[6]),
      swapTotalKb: Number(m[7]), swapFreeKb: Number(m[8]), load: m[9], disks });
  }
  return { frames, rest: plain.slice(end).slice(-4000) };
}

function fmtKb(kb) {
  const units = [['T', 1024 ** 3], ['G', 1024 ** 2], ['M', 1024]];
  for (const [u, n] of units) {
    if (kb < n) continue;
    const v = kb / n;
    return (v < 10 ? v.toFixed(1) : String(Math.round(v))) + u;
  }
  return `${Math.round(kb)}K`;
}

// Mounts that say nothing about the room left to work in.
const HIDDEN_MOUNT = /^\/(boot|snap|run|dev|sys|proc|var\/lib\/(docker|kubelet|containers))(\/|$)/;

// `/` first, then the largest.
function shownDisks(disks) {
  return disks.filter((d) => !HIDDEN_MOUNT.test(d.mount))
    .sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : b.totalKb - a.totalKb));
}

const low = (free, total, share) => total > 0 && free / total < share;

// What the page shows for a frame (prev: the frame before, for the CPU's share since then).
// -> { parts: [{ label, value, warn }], title }
function summary(f, prev) {
  const parts = [];
  const dt = prev ? f.cpuTotal - prev.cpuTotal : 0;
  const cpu = dt > 0 ? Math.max(0, Math.min(100, Math.round(((f.cpuBusy - prev.cpuBusy) / dt) * 100))) : null;
  parts.push({ label: 'CPU', value: cpu == null ? '…' : `${cpu}%`, warn: cpu != null && cpu >= 90 });
  parts.push({ label: '램 여유', value: `${fmtKb(f.memFreeKb)} / ${fmtKb(f.memTotalKb)}`, warn: low(f.memFreeKb, f.memTotalKb, 0.1) });
  const disks = shownDisks(f.disks);
  for (const d of disks.slice(0, 3)) parts.push({ label: `디스크 여유 ${d.mount}`, value: `${fmtKb(d.freeKb)} / ${fmtKb(d.totalKb)}`, warn: low(d.freeKb, d.totalKb, 0.1) });
  if (f.swapTotalKb > 0) parts.push({ label: '스왑 여유', value: `${fmtKb(f.swapFreeKb)} / ${fmtKb(f.swapTotalKb)}`, warn: low(f.swapFreeKb, f.swapTotalKb, 0.2) });
  parts.push({ label: '부하', value: f.load, warn: f.cpus > 0 && Number(f.load) >= f.cpus });
  // The tooltip has it all: a narrow cell clips the line, and only three disks fit on it.
  const title = [`코어 ${f.cpus}개, ${INTERVAL}초마다 갱신`, ...parts.filter((p) => !p.label.startsWith('디스크')).map((p) => `${p.label}: ${p.value}`),
    ...disks.map((d) => `디스크 여유 ${d.mount}: ${fmtKb(d.freeKb)} / ${fmtKb(d.totalKb)}`)].join('\n');
  return { parts, title };
}

const NOTES = {
  waiting: '서버 지표를 읽는 중입니다',
  nokey: '서버 지표는 SSH 키를 등록하거나 세션에 비밀번호를 저장하면 보입니다',
  refused: '저장한 비밀번호가 맞지 않아 서버 지표를 읽지 못합니다. 세션 편집에서 고치세요',
  failed: '서버 지표를 읽지 못했습니다 (Linux 서버만 지원합니다)',
  dropped: '서버 지표 연결이 끊겨 곧 다시 연결합니다',
};

const DENIED = /permission denied|access denied|authentication failed/i;
const MAX_RETRIES = 5;

// Follows one tab's login, then keeps a stats connection while the tab lives.
// start() -> a pty for the stats ssh; password() -> the stored password or null.
// The stored password goes to the stats login only after the tab's own login accepted it (a wrong one would
// count two failures per open, and pam_faillock locks accounts). Any other login (a key, one typed by hand)
// connects with no password: a prompt then just ends the attempt, no failure counted.
// A connection that gave figures and dropped is retried a few times; a refused login never is.
function watch({ start, password, target, onStats, onRefused, quietMs = 2000, pollMs = 1000, frameWaitMs = 30000, retryMs = 30000 }) {
  let stopped = false;
  let pty = null;
  let timer = null;
  let tail = '';         // the tab's own output so far (since the password went in, once it has)
  let lastOutput = 0;
  let typed = false;     // the stored password went into the tab's login prompt
  let refused = false;   // ... and was refused: the user answers the prompt themselves
  let waitTyped = false; // gave up on a prompt before the tab's own password went in: try again when it does
  let everGot = false;
  let verified = null;   // digest of the stored password a stats login typed and got figures with
  let retries = 0;

  const say = (kind) => { if (!stopped) onStats({ note: NOTES[kind] }); };
  const later = (fn, ms) => { clearTimeout(timer); timer = setTimeout(fn, ms); };

  function connect() {
    timer = null;
    if (stopped) return;
    const accepted = typed && !refused;
    let pw = accepted ? password() : null;
    const hadPassword = !!pw;
    let p;
    try { p = start(); } catch { say('failed'); return; }
    pty = p;
    let buf = '';
    let got = false;
    let lastSeq = 0;
    let prev = null;
    let promptTail = '';

    // This attempt is over (only once): `kind` says why.
    const finish = (kind) => {
      if (stopped || pty !== p) return;
      pty = null;
      clearTimeout(timer);
      try { p.kill(); } catch { /* gone */ }
      if (kind === 'nokey' && typed && !accepted && !refused) { later(poll, pollMs); return; } // its password went in meanwhile
      if (kind === 'nokey' && !typed && !refused) waitTyped = true;
      if (kind === 'dropped' && retries++ < MAX_RETRIES) { say('dropped'); later(connect, retryMs); return; }
      say(kind === 'dropped' ? 'failed' : kind);
    };
    const lost = () => (everGot ? 'dropped' : 'failed'); // a refused login is not this: it ends at its prompt
    const armWatchdog = () => later(() => finish(lost()), frameWaitMs);

    const pwDigest = pw ? digest(pw) : null;
    let typedHere = false;
    const typer = passwordTyper(pw, (text) => { typedHere = true; p.write(text); promptTail = ''; }, target);
    pw = null;
    armWatchdog();
    p.onData((d) => {
      if (stopped || pty !== p) return;
      if (!got) {
        promptTail = (promptTail + d).slice(-300);
        typer(d);
        if (isPasswordPrompt(promptTail, target)) { finish(hadPassword || refused ? 'refused' : 'nokey'); return; }
      }
      const r = parseFrames(buf + d);
      buf = r.rest;
      for (const f of r.frames) {
        if (f.seq <= lastSeq) continue; // ConPTY repainted its screen
        if (!got) { got = true; everGot = true; retries = 0; typer.stop(); if (typedHere) verified = pwDigest; }
        armWatchdog();
        onStats(summary(f, prev));
        prev = f;
        lastSeq = f.seq;
      }
    });
    p.onExit(() => finish(lost()));
  }

  // The tab's login is over: it printed something, then went quiet, and that is neither a password prompt nor
  // a refusal. Before a stored password has gone in, this may still be wrong (a banner before a slow prompt):
  // that attempt has no password to lose.
  function loginDone() {
    if (!lastOutput || Date.now() - lastOutput < quietMs) return false;
    const text = plainText(tail);
    if (!/\S/.test(text) || isPasswordPrompt(tail, target)) return false;
    return refused || !typed || !DENIED.test(text);
  }

  function poll() {
    timer = null;
    if (stopped || pty) return;
    if (loginDone()) { connect(); return; }
    later(poll, pollMs);
  }
  later(poll, pollMs);

  return {
    mainData(d) { // call before the tab's password typer sees the same output
      if (stopped) return;
      lastOutput = Date.now();
      tail = (tail + d).slice(-300);
      if (typed && !refused && isPasswordPrompt(tail, target)) { refused = true; if (onRefused) onRefused(); }
    },
    mainTyped() {
      typed = true;
      tail = '';
      if (waitTyped && !stopped && !pty) { waitTyped = false; later(poll, pollMs); }
    },
    // `pw` is the password that logged in on a connection of its own (lib/exec.js may then use it too);
    // a password edited since then is not.
    passwordVerified(pw) { return !stopped && !!pw && verified === digest(pw); },
    stop() {
      stopped = true;
      clearTimeout(timer);
      const p = pty;
      pty = null;
      if (p) { try { p.kill(); } catch { /* gone */ } }
    },
  };
}

module.exports = { SCRIPT, command, parseFrames, fmtKb, shownDisks, summary, watch, NOTES };
