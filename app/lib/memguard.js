// 서버 메모리 가드: MemAvailable and swap of the work server and this account's biggest processes, read over the
// control channel every 20 s, judged by the team's runaway-process rule. Kill now: MemAvailable below 6 GB, swap
// above 80 % while MemAvailable is also short (below twice its line), or one own work process above 16 GB RSS. Warn and ask: a work process at 8–16 GB that keeps
// growing. Nothing is killed on its own: 종료 is the user's click, and only for this account's work processes
// (pytest, python, node/vitest, npm run, dev servers), never claude, codex, tmux, sshd, btop or a shell.
'use strict';

const INTERVAL_MS = 20000;
const TOP = 12; // processes read per sample, biggest RSS first
const GB = 1024 * 1024; // kB per GiB (meminfo and ps report kB)
const GROW_KB = 32 * 1024; // a sample this much above the previous one counts as growing

const DEFAULTS = Object.freeze({ memAvailGb: 6, swapPct: 80, rssKillGb: 16, rssWarnGb: 8 });
// Hysteresis: an alert clears only past these margins, so a value hovering at a threshold warns once.
const MEM_CLEAR_GB = 1;
const SWAP_CLEAR_PCT = 5;
const RSS_CLEAR = 0.9;
// A full swap alone is not danger: idle pages pushed out long ago stay there while plenty of memory is free (seen
// on the work server: swap 99 %, 42 GB available, nothing swapping). It counts only while MemAvailable is below
// SWAP_MEM_FACTOR times the memory line, where the next spike has nowhere to go.
const SWAP_MEM_FACTOR = 2;

const num = (v, lo, hi, def) => {
  const n = v === '' || v == null ? NaN : Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n * 10) / 10)) : def;
};

// config ui.memGuard -> { memAvailGb, swapPct, rssKillGb, rssWarnGb }; the warn band stays below the kill line.
function normalizeSettings(v) {
  const x = v || {};
  const memAvailGb = num(x.memAvailGb, 0.5, 256, DEFAULTS.memAvailGb);
  const swapPct = num(x.swapPct, 10, 100, DEFAULTS.swapPct);
  const rssKillGb = num(x.rssKillGb, 0.2, 1024, DEFAULTS.rssKillGb);
  let rssWarnGb = num(x.rssWarnGb, 0.1, 1024, DEFAULTS.rssWarnGb);
  if (rssWarnGb >= rssKillGb) rssWarnGb = Math.max(0.1, Math.round(rssKillGb * 5) / 10);
  return { memAvailGb, swapPct, rssKillGb, rssWarnGb };
}

const PATH_RE = /^\/[A-Za-z0-9._/-]{1,200}$/;

// The sample, over the control channel (sh, Linux /proc). Only this account's processes (ps -u <own uid>),
// each checked again by the owner of /proc/<pid>. Two forks per process (readlink, cksum); comm and the start
// time are read with the shell's own `read`. A folder or command line could hold a tab or a newline: the folder's
// become '?', and the whole line goes through tr so a newline can never start a forged row; a line that still has
// more fields than it should is dropped by parse. meminfo: a test-only file in place of /proc/meminfo (fake-ssh runs).
// top: how many of the biggest processes to read (TOP; a test that needs its own process listed reads more).
function script({ meminfo = '/proc/meminfo', top = TOP } = {}) {
  if (!PATH_RE.test(meminfo) || meminfo.includes('..')) throw new Error('invalid meminfo path');
  if (!Number.isInteger(top) || top < 1 || top > 10000) throw new Error('invalid top');
  return `u=$(id -u)
printf 'WA_UID=%s\\n' "$u"
grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' '${meminfo}' 2>/dev/null | sed 's/^/WA_M /'
set -f
ps -u "$u" -o pid=,uid=,rss=,etimes=,args= --sort=-rss 2>/dev/null | head -n ${top} | while read -r p o r e a; do
  [ "$o" = "$u" ] || continue
  read -r s < "/proc/$p/stat" 2>/dev/null || continue
  s=\${s##*) }
  set -- $s
  st=\${20}
  c=''
  read -r c < "/proc/$p/comm" 2>/dev/null
  d=$(readlink -n "/proc/$p/cwd" 2>/dev/null | tr '\\t\\n\\r' '???')
  k=$(cksum < "/proc/$p/cmdline" 2>/dev/null | cut -d' ' -f1,2 | tr ' ' '-')
  printf 'WA_P\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s' "$p" "$o" "$r" "$e" "$st" "$k" "$c" "$d" "$a" | tr '\\n\\r' '??'
  echo
done
`;
}

// /proc/meminfo lines -> kB values, or null without MemAvailable.
function parseMeminfo(lines) {
  const v = {};
  for (const line of lines) {
    const m = /^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+)\s*kB/.exec(line);
    if (m) v[m[1]] = Number(m[2]);
  }
  if (v.MemAvailable == null) return null;
  const swapTotal = v.SwapTotal || 0;
  const swapUsed = Math.max(0, swapTotal - (v.SwapFree || 0));
  return { totalKb: v.MemTotal || 0, availKb: v.MemAvailable, swapTotalKb: swapTotal, swapUsedKb: swapUsed,
    swapPct: swapTotal ? Math.round((swapUsed / swapTotal) * 1000) / 10 : 0 };
}

const base = (p) => String(p || '').replace(/\/+$/, '').split('/').pop() || String(p || '');

// A command line as shown: values of token/password-like options and variables, and URL credentials, become ***.
function redact(args) {
  return String(args || '')
    .replace(/(^|\s)(-p)(?=[^\s-])\S+/g, '$1$2***')
    .replace(/(--?[A-Za-z0-9_-]*(?:token|password|passwd|secret|api[-_]?key|auth)[A-Za-z0-9_-]*(?:=|\s+))\S+/gi, '$1***')
    .replace(/\b([A-Za-z0-9_]*(?:TOKEN|PASSWORD|PASSWD|SECRET|API_?KEY)[A-Za-z0-9_]*=)[^\s&]+/gi, '$1***')
    .replace(/(\/\/[^\s/:@]+:)[^\s/@]+@/g, '$1***@')
    .replace(/\b(Bearer|Basic|token)(\s+)[^\s'"]+/gi, '$1$2***')
    .replace(/([?&][A-Za-z0-9_]*(?:token|key|secret|password|passwd|sig)[A-Za-z0-9_]*=)[^\s&]+/gi, '$1***');
}

// The script's output -> { uid, mem, procs }. A process line of another uid is dropped (the script checks too).
function parse(out) {
  const lines = String(out || '').split('\n');
  const uidLine = lines.find((l) => /^WA_UID=\d+$/.test(l));
  if (!uidLine) throw new Error('메모리 정보를 읽지 못했습니다');
  const uid = Number(uidLine.slice(7));
  const mem = parseMeminfo(lines.filter((l) => l.startsWith('WA_M ')).map((l) => l.slice(5)));
  const procs = [];
  const seen = new Map(); // pid -> times listed: a pid listed twice is a forged row, both are dropped
  for (const l of lines) {
    if (!l.startsWith('WA_P\t')) continue;
    const f = l.split('\t');
    if (f.length !== 10 || f.some((x) => /[\x00-\x1f\x7f]/.test(x))) continue; // a tab or control character inside a field
    const [pid, o, rss, et, start] = f.slice(1, 6).map(Number);
    const sum = f[6];
    if (![pid, o, rss, et, start].every((n) => Number.isInteger(n) && n >= 0) || pid < 2 || o !== uid || !/^\d+-\d+$/.test(sum)) continue;
    seen.set(pid, (seen.get(pid) || 0) + 1);
    const args = f[9].trim();
    procs.push({ pid, uid: o, rssKb: rss, elapsedS: et, start, sum, comm: f[7].slice(0, 64), cwd: f[8].slice(0, 400), cwdBase: base(f[8]), args: redact(args).slice(0, 2000) });
  }
  return { uid, mem, procs: procs.filter((p) => seen.get(p.pid) === 1) };
}

// Programs the guard never offers to end: agents, the terminal multiplexer, ssh, monitors, shells.
const NEVER = /^(claude|codex|opencode|omo|tmux.*|sshd.*|ssh|btop|htop|top|bash|sh|dash|zsh|fish|ksh|login|sudo|su|systemd.*|dbus.*|screen|mosh.*|code|cursor)$/;
// Agent and editor files node runs (a node process whose script is one of these is not a work process).
const NEVER_NODE = /(claude|codex|gemini|opencode|@anthropic-ai|@openai|@google|\.vscode-server|\.cursor-server|copilot|mcp|modelcontextprotocol)/i;
const DEV = /^(vitest|jest|vite|next|next-server|nuxt|webpack|webpack-dev-server|nodemon|ts-node|tsx|uvicorn|gunicorn|flask|hypercorn|daphne|celery|react-scripts|playwright|karma|mocha)$/;
const PKG = /^(npm|npx|pnpm|yarn|bun)$/;

// What kind of work process this is ('pytest', 'python', 'node', 'npm', a dev-server name), or null when it
// must never be offered for 종료. Judged by the program (comm and the first word) and, for an interpreter, the
// script it runs.
function workKind(p) {
  const words = String(p.args || '').split(/\s+/).filter(Boolean);
  const exe = base(words[0] || p.comm).toLowerCase();
  const comm = String(p.comm || '').toLowerCase();
  if (NEVER.test(exe) || NEVER.test(comm.split(' ')[0]) || NEVER.test(comm)) return null;
  const rest = words.slice(1);
  // The words that are not options and not an option's number (--max-old-space-size 4096): the script an
  // interpreter runs is the first. One naming an agent, an editor server or an MCP server anywhere rules it out,
  // whatever runs it (node, npx, pnpm dlx, python), since such a process can keep the name node or python.
  const plain = rest.filter((w) => !w.startsWith('-') && !/^\d+$/.test(w));
  if (plain.some((w) => NEVER_NODE.test(w)) || NEVER_NODE.test(exe)) return null;
  const scriptArg = plain[0] || '';
  const script = base(scriptArg).toLowerCase();
  if (/^python(\d+(\.\d+)*)?$/.test(exe) || /^python/.test(comm)) {
    if (rest[0] === '-') return null; // python3 - (a script on stdin: work-all's own helpers)
    if (rest.includes('pytest') && rest[rest.indexOf('pytest') - 1] === '-m') return 'pytest';
    if (/^(py\.test|pytest)/.test(script)) return 'pytest';
    if (DEV.test(script)) return script;
    if (NEVER.test(script)) return null;
    return 'python';
  }
  if (/^(py\.test|pytest)/.test(exe)) return 'pytest';
  if (exe === 'node' || exe === 'nodejs' || comm === 'node' || comm === 'mainthread') {
    if (NEVER.test(script)) return null;
    if (PKG.test(script) || /(^|\/)(npm|npx|pnpm|yarn)-cli\.js$/.test(scriptArg)) return 'npm';
    if (DEV.test(script)) return script;
    return 'node';
  }
  if (PKG.test(exe) || /^npm (run|test|exec|start)/.test(comm)) return 'npm';
  if (DEV.test(exe)) return exe;
  return null;
}

// The command in a few words: program names without their folders, cut to `max` characters.
function shortCmd(p, max = 80) {
  const words = String(p.args || p.comm || '').split(/\s+/).filter(Boolean);
  const out = words.map((w, i) => (i < 2 && w.includes('/') && !w.startsWith('-') ? base(w) : w)).join(' ');
  return out.length > max ? out.slice(0, max - 1) + '…' : out || String(p.comm || '');
}

const pkey = (p) => `${p.pid}:${p.start}`;
const gb = (kb) => Math.round((kb / GB) * 10) / 10;

// One sample through the rule. state: the previous return's `state` (or null). Returns
// { state, level: 'ok'|'warn'|'kill', alerts, fresh }: alerts are the active ones, fresh the ones raised by this
// sample (a Windows notification each); an alert stays raised until its value is back past the hysteresis margin.
function step(state, sample, settings) {
  const s = normalizeSettings(settings);
  const prev = state || { active: new Set(), rss: new Map() };
  const active = new Set();
  const alerts = [];
  const raise = (key, level, kind, text, p) => {
    active.add(key);
    alerts.push({ key, level, kind, text, ...(p ? { pid: p.pid, start: p.start } : {}) });
  };
  const was = (key) => prev.active.has(key);
  const m = sample.mem;
  if (m) {
    const availGb = m.availKb / GB;
    if (availGb < s.memAvailGb || (was('mem') && availGb < s.memAvailGb + MEM_CLEAR_GB)) {
      raise('mem', 'kill', 'mem', `사용 가능 메모리 ${gb(m.availKb)} GB (기준 ${s.memAvailGb} GB 미만)`);
    }
    const swapMemGb = s.memAvailGb * SWAP_MEM_FACTOR;
    const swapShort = availGb < swapMemGb || (was('swap') && availGb < swapMemGb + MEM_CLEAR_GB);
    if (m.swapTotalKb && swapShort && (m.swapPct > s.swapPct || (was('swap') && m.swapPct > s.swapPct - SWAP_CLEAR_PCT))) {
      raise('swap', 'kill', 'swap', `스왑 ${m.swapPct}% 사용, 사용 가능 메모리 ${gb(m.availKb)} GB (스왑 ${s.swapPct}% 초과이면서 메모리 ${swapMemGb} GB 미만)`);
    }
  }
  const rss = new Map();
  for (const p of sample.procs || []) {
    const k = pkey(p);
    rss.set(k, p.rssKb);
    if (!workKind(p)) continue; // the rule is about work processes; an agent or shell is never the one to end
    const g = p.rssKb / GB;
    const name = `${shortCmd(p, 40)} (PID ${p.pid})`;
    if (g > s.rssKillGb || (was('rss:' + k) && g > s.rssKillGb * RSS_CLEAR)) {
      raise('rss:' + k, 'kill', 'rss', `${name} 메모리 ${gb(p.rssKb)} GB (기준 ${s.rssKillGb} GB 초과)`, p);
      continue;
    }
    const before = prev.rss.get(k);
    const growing = before != null && p.rssKb - before >= GROW_KB;
    if ((g >= s.rssWarnGb && growing) || (was('grow:' + k) && g >= s.rssWarnGb * RSS_CLEAR)) {
      raise('grow:' + k, 'warn', 'grow', `${name} 메모리 ${gb(p.rssKb)} GB, 계속 늘어남 (기준 ${s.rssWarnGb}~${s.rssKillGb} GB)`, p);
    }
  }
  const fresh = alerts.filter((a) => !was(a.key));
  const level = alerts.some((a) => a.level === 'kill') ? 'kill' : alerts.length ? 'warn' : 'ok';
  return { state: { active, rss }, level, alerts, fresh };
}

// The rows the page shows: each process with its kind and whether 종료 is offered (this account's work process).
function view(sample) {
  return (sample.procs || []).map((p) => {
    const kind = workKind(p);
    return { pid: p.pid, start: p.start, sum: p.sum, rssKb: p.rssKb, elapsedS: p.elapsedS, comm: p.comm, cwd: p.cwd, cwdBase: p.cwdBase,
      cmd: shortCmd(p), args: p.args.slice(0, 400), kind, killable: !!kind && p.uid === sample.uid };
  });
}

// The process 종료 may act on: in the latest sample, the same pid, start time and command line, and a work process
// of this account. Returns it or throws with the reason the page shows.
function killTarget(sample, pid, start, sum) {
  if (!sample) throw new Error('메모리 정보를 아직 읽지 못했습니다');
  const p = (sample.procs || []).find((x) => x.pid === Number(pid));
  if (!p || p.start !== Number(start) || p.sum !== String(sum)) throw new Error('그 프로세스가 바뀌었거나 끝났습니다. 목록을 다시 읽으세요');
  if (p.uid !== sample.uid || !workKind(p)) throw new Error('이 계정의 작업 프로세스만 종료할 수 있습니다');
  return p;
}

const COMM_RE = /^[A-Za-z0-9 ._:+()\[\]-]{1,15}$/;

// Ends one process: checked again right before each signal (owner = this account, the same start time and command
// line and program name, so a reused PID is never hit), TERM, up to 5 s, then KILL. Prints WA_KILL=<result>:
// changed (not the same process any more), denied (kill refused), term (ended after TERM), killed, alive.
function killScript(p) {
  const pid = Number(p.pid), start = Number(p.start);
  if (!Number.isInteger(pid) || pid < 2 || !Number.isInteger(start) || start < 0 || !/^\d+-\d+$/.test(String(p.sum))) throw new Error('invalid process');
  // The program name sampled (and judged a work process) must still be the one in /proc/<pid>/comm.
  if (!COMM_RE.test(String(p.comm)) || !workKind(p)) throw new Error('invalid process');
  return `p=${pid}
same() {
  [ -r /proc/$p/stat ] || return 1
  [ "$(stat -c %u /proc/$p 2>/dev/null)" = "$(id -u)" ] || return 1
  s=$(sed 's/.*) //' /proc/$p/stat 2>/dev/null | cut -d' ' -f20)
  [ "$s" = '${start}' ] || return 1
  [ "$(cksum < /proc/$p/cmdline 2>/dev/null | cut -d' ' -f1,2 | tr ' ' '-')" = '${p.sum}' ] || return 1
  c=''
  read -r c < /proc/$p/comm 2>/dev/null
  [ "$c" = '${p.comm}' ] || return 1
}
if ! same; then echo WA_KILL=changed; exit 0; fi
kill -TERM $p 2>/dev/null || { echo WA_KILL=denied; exit 0; }
i=0
while [ $i -lt 5 ]; do sleep 1; same || { echo WA_KILL=term; exit 0; }; i=$((i+1)); done
same || { echo WA_KILL=term; exit 0; }
kill -KILL $p 2>/dev/null
sleep 1
if same; then echo WA_KILL=alive; else echo WA_KILL=killed; fi
`;
}

const KILL_TEXT = {
  changed: '그 사이 프로세스가 끝났거나 다른 프로세스로 바뀌어 아무것도 하지 않았습니다.',
  denied: '종료 신호를 보내지 못했습니다(권한 없음).',
  term: '종료했습니다(TERM).',
  killed: 'TERM 뒤 5초 안에 끝나지 않아 강제로 종료했습니다(KILL).',
  alive: 'KILL을 보냈지만 아직 남아 있습니다. 잠시 뒤 다시 확인하세요.',
};

function parseKill(out) {
  const m = /WA_KILL=(changed|denied|term|killed|alive)/.exec(String(out || ''));
  if (!m) throw new Error('종료 결과를 확인하지 못했습니다');
  return { result: m[1], ok: m[1] === 'term' || m[1] === 'killed', text: KILL_TEXT[m[1]] };
}

module.exports = {
  INTERVAL_MS, DEFAULTS, normalizeSettings, script, parseMeminfo, redact, parse, workKind, shortCmd, step, view, killTarget, killScript, parseKill,
};
