// Automatic /compact: context usage of the Claude windows on the server and the decision to type /compact.
// Context used = input + cache_creation + cache_read tokens of the last main-thread assistant message in
// the session transcript (~/.claude/projects/<dir>/<sessionId>.jsonl); the session comes from
// ~/.claude/sessions/<pid>.json of the Claude process running in the pane.
'use strict';
const remote = require('./remote');

const COOLDOWN_MS = 15 * 60 * 1000; // one /compact per Claude session per 15 minutes
const SMALL = 200000;
const LARGE = 1000000;

// { enabled, threshold } from config ui.autoCompact; the threshold is a percent kept within 50..95.
function normalizeSettings(v) {
  const raw = v && v.threshold;
  const t = raw === '' || raw == null ? NaN : Math.round(Number(raw));
  return {
    enabled: !(v && v.enabled === false), // asked for by the user, so on unless turned off
    threshold: Number.isFinite(t) ? Math.min(95, Math.max(50, t)) : 80,
  };
}

// Runs over the control channel (sh). Prints one WA_CTX=<json> line per pane whose command is claude,
// limited to one window when session/window are given. Reads only the tail of big transcripts.
function contextScript({ session, window } = {}) {
  let args = '';
  if (session != null) {
    if (!remote.isSafeName(session) || !Number.isInteger(window) || window < 0) throw new Error('invalid window');
    args = ` '${session}' ${window}`;
  }
  return `command -v python3 >/dev/null 2>&1 || exit 0
python3 -${args} <<'WA_PY'
import glob, json, os, re, subprocess, sys
home = os.path.expanduser('~')
want = sys.argv[1:3]
fmt = '#{session_name}\\t#{window_index}\\t#{pane_id}\\t#{pane_pid}\\t#{pane_current_command}'
try:
    panes = subprocess.run(['tmux', 'list-panes', '-a', '-F', fmt], capture_output=True, text=True, timeout=5).stdout
except Exception:
    panes = ''

ppid = {}  # parent pid -> child pids, from /proc/*/stat (field 4; comm may hold spaces, so split after ')')
for st in glob.glob('/proc/[0-9]*/stat'):
    try:
        f = open(st).read().rsplit(')', 1)[1].split()
        ppid.setdefault(f[1], []).append(st.split('/')[2])
    except Exception:
        pass

def session_of(pid):
    # The pane's own process (claude started as the window command) or a descendant (claude typed into
    # the shell, possibly behind a wrapper): the first with ~/.claude/sessions/<pid>.json.
    todo, seen = [(pid, 0)], set()
    while todo:
        p, depth = todo.pop(0)
        if p in seen:
            continue
        seen.add(p)
        try:
            return p, json.load(open(home + '/.claude/sessions/' + p + '.json'))
        except Exception:
            pass
        if depth < 3:
            todo += [(c, depth + 1) for c in ppid.get(p, [])]
    return None, None

# Context window size the status line reported (OMC HUD cache, newest session per folder), by session id
# and by model id: the transcript only has the bare model id, and e.g. claude-opus-5-5 is 1M without
# saying so there.
hud, hud_model = {}, {}
for f in glob.glob(home + '/project/*/.omc/state/hud-stdin-cache.json') + glob.glob(home + '/.omc/state/hud-stdin-cache.json'):
    try:
        d = json.load(open(f))
        n = int(d['context_window']['context_window_size'])
    except Exception:
        continue
    hud[d.get('session_id')] = n
    mid = (d.get('model') or {}).get('id')
    if mid:
        hud_model[mid] = max(n, hud_model.get(mid, 0))

def last_usage(path):
    # -> (used, model, one_m_beta). Grows the tail until a main-thread assistant message turns up.
    size = os.path.getsize(path)
    for tail in (512 * 1024, 4 * 1024 * 1024, 32 * 1024 * 1024):
        with open(path, 'rb') as h:
            h.seek(max(0, size - tail))
            lines = h.read().split(b'\\n')
        used = model = beta = None
        for line in reversed(lines):
            # Cheap byte tests first; a hit is parsed, so a tool output quoting these words does not count.
            if not (b'compact_boundary' in line or b'"api-request"' in line or (b'"assistant"' in line and b'"usage"' in line)):
                continue
            try:
                d = json.loads(line)
            except Exception:
                continue
            kind = d.get('type')
            if kind == 'system' and d.get('subtype') == 'compact_boundary' and used is None:
                return 0, None, None  # compacted after the last answer: nothing left to compact
            if kind == 'api-request' and beta is None and str(d.get('querySource') or 'repl_main_thread').startswith('repl_main_thread'):
                beta = any('context-1m' in str(b) for b in ((d.get('params') or {}).get('betas') or []))
            if kind == 'assistant' and used is None:
                m = d.get('message') or {}
                u = m.get('usage') or {}
                if d.get('isSidechain') or d.get('isApiErrorMessage') or m.get('model') == '<synthetic>' or not u:
                    continue
                used = sum(int(u.get(k) or 0) for k in ('input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'))
                model = m.get('model') or ''
            if used is not None and beta is not None:
                break
        if used is not None or tail >= size:
            return used, model, beta
    return used, model, beta

for row in panes.splitlines():
    p = row.split('\\t')
    if len(p) != 5 or p[4] != 'claude' or (want and [p[0], p[1]] != want):
        continue
    out = {'session': p[0], 'window': int(p[1]), 'pane': p[2]}
    pid, s = session_of(p[3])
    if s:
        sid = str(s.get('sessionId') or '')
        out.update(pid=int(pid), sessionId=sid, status=s.get('status'), cwd=s.get('cwd'))
        files = glob.glob(home + '/.claude/projects/*/' + sid + '.jsonl') if re.match(r'^[0-9A-Za-z-]+$', sid) else []
        if files:
            try:
                used, model, beta = last_usage(max(files, key=os.path.getmtime))
            except Exception:
                used = model = beta = None
            if used is not None:
                # Size: what the status line reported for this session, else for this model; else the 1M
                # beta on the last API request or a [1m] model id; else a count above 200k only fits a 1M
                # window; else 200k. Guessing 1M wrongly only compacts later, 200k wrongly compacts early.
                if sid in hud:
                    size = hud[sid]
                elif model in hud_model:
                    size = hud_model[model]
                elif beta or '1m' in (model or '').lower() or used > ${SMALL}:
                    size = ${LARGE}
                else:
                    size = ${SMALL}
                out.update(used=used, size=size, percent=round(used * 100 / size), model=model)
    print('WA_CTX=' + json.dumps(out))
WA_PY
`;
}

// -> [{ session, window, pane, pid?, sessionId?, status?, cwd?, used?, size?, percent?, model? }]
function parse(out) {
  const rows = [];
  for (const m of String(out).matchAll(/^WA_CTX=(.*)$/gm)) {
    try {
      const r = JSON.parse(m[1]);
      if (r && remote.isSafeName(r.session) && Number.isInteger(r.window)) rows.push(r);
    } catch { /* a cut line */ }
  }
  return rows;
}

// Whether to type /compact into the window a Stop entry came from. -> { send: true, row } or
// { send: false, reason, retry?, wait? }; retry: Claude still looks busy, ask again in a moment.
function decide({ entry, rows, settings, watching = false, last = new Map(), now = Date.now() }) {
  const s = normalizeSettings(settings);
  if (!s.enabled) return { send: false, reason: 'off' };
  if (!entry || entry.app !== 'Claude' || entry.event !== 'stop' || entry.window == null) return { send: false, reason: 'not a Claude stop' };
  let here = (rows || []).filter((r) => r.session === entry.session && r.window === entry.window);
  // A newer hook names its pane: the one Claude among several in a split window.
  if (/^%\d+$/.test(String(entry.pane || ''))) here = here.filter((r) => r.pane === entry.pane);
  if (!here.length) return { send: false, reason: 'no claude pane' };
  if (here.length > 1) return { send: false, reason: 'several claude panes' }; // an older hook does not say which one
  const row = here[0];
  if (!/^%\d+$/.test(String(row.pane))) return { send: false, reason: 'bad pane id' };
  if (typeof row.percent !== 'number') return { send: false, reason: 'usage unknown' };
  if (row.percent < s.threshold) return { send: false, reason: `below threshold (${row.percent}%)`, row };
  // Only an idle prompt takes /compact: busy = working (or the Stop is not recorded yet), waiting = a
  // permission or question prompt. Older Claude Code versions write no status; the Stop event stands.
  // wait: worth sending later, when the pane turns idle (lib/hub.js retryCompactWaits). A background agent keeps
  // Claude busy long after its Stop hook, and its end may bring no Stop the app sees.
  if (row.status === 'busy') return { send: false, reason: 'busy', retry: true, wait: true, row };
  if (row.status != null && row.status !== 'idle') return { send: false, reason: `status ${row.status}`, row };
  // The user is looking at it and may be typing: /compact would land in the middle of their prompt.
  if (watching) return { send: false, reason: 'watching', row };
  const key = row.sessionId || row.pane;
  if (last.has(key) && now - last.get(key) < COOLDOWN_MS) return { send: false, reason: 'compacted recently', row };
  return { send: true, row };
}

// Types /compact and Enter into the pane, only if it still runs claude and is not in copy mode (keys
// there would scroll and search instead). The pause lets Claude's slash menu settle before Enter. In a subshell:
// the control channel runs scripts in its one long-lived sh, which an `exit` outside one would end.
function sendScript(pane) {
  if (!/^%\d+$/.test(String(pane))) throw new Error('invalid pane id');
  return `([ "$(tmux display-message -p -t '${pane}' '#{pane_current_command} #{pane_in_mode}' 2>/dev/null)" = 'claude 0' ] || { echo WA_SKIP; exit 0; }
tmux send-keys -t '${pane}' -l '/compact' && sleep 0.5 && tmux send-keys -t '${pane}' Enter && echo WA_SENT)
`;
}

module.exports = { COOLDOWN_MS, normalizeSettings, contextScript, parse, decide, sendScript };
