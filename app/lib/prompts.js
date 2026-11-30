// 요청 기록: what the user asked the AI in a tmux pane. The agent of the pane (Claude Code or Codex, found as
// lib/switch.js finds Claude: below the pane's shell, in its terminal's foreground process group) names the
// folder and the conversation running now; the requests come from the agents' own prompt histories, which
// keep the folder and the conversation id but not the pane:
//   Claude: <config folder>/history.jsonl ({display, timestamp ms, project, sessionId}) of ~/.claude and every
//     ~/.claude-* account folder (each keeps its own); the conversation now from sessions/<pid>.json.
//   Codex: <CODEX_HOME or ~/.codex>/history.jsonl ({session_id, ts s, text}); a conversation's folder from the
//     session_meta line of its sessions/**/rollout-*-<id>.jsonl, its name from session_index.jsonl. Codex does
//     not say which conversation a process has open: the newest rollout of that folder written since the
//     process started counts as the one now.
// A pane without an agent (a shell) shows the requests made in its folder. Read only; runs as the user.
'use strict';

const { PROC_PY } = require('./agents'); // proc_env, stat, is_claude

const PY = String.raw`
import glob, json, os, re, subprocess, sys

HOME = os.path.expanduser('~')
MAX_SESSIONS = 40      # conversations of the folder, the newest first (the one now always)
MAX_PROMPTS = 400      # of the conversation now, the newest kept
MAX_OLDER = 100        # of an earlier one (the output stays small: the control channel waits for it)
MAX_TEXT = 4000        # characters of one request
MAX_HISTORY = 64 << 20 # a history.jsonl bigger than this is read from its last 64 MB
PASTED = re.compile(r'\[Pasted text #(\d+)(?: \+\d+ lines)?\]')
${PROC_PY}

_norm = {}
def norm(p):
    """The real path of a folder ('' for anything else), once per distinct value: history lines repeat them."""
    if not isinstance(p, str) or not p:
        return ''
    if p not in _norm:
        _norm[p] = os.path.realpath(p)
    return _norm[p]


def millis(v, scale=1):
    try:
        return int(float(v or 0) * scale)
    except (TypeError, ValueError, OverflowError):
        return 0


def tmux(*args):
    try:
        r = subprocess.run(['tmux', *args], capture_output=True, text=True, timeout=5)
    except subprocess.TimeoutExpired:
        return -1, ''
    return r.returncode, r.stdout


def argv_of(pid):
    try:
        return [a.decode('utf-8', 'replace') for a in open('/proc/%d/cmdline' % pid, 'rb').read().split(b'\0') if a]
    except OSError:
        return []


def kind_of(pid):
    """'claude', 'codex' or None (logins and Codex's daemon are not a conversation)."""
    argv = argv_of(pid)
    b0 = os.path.basename(argv[0]) if argv else ''
    if b0 == 'claude' or is_claude(pid):
        sub = argv[1:2]
        kind = 'claude'
    elif b0 == 'codex':
        sub = argv[1:2]
        kind = 'codex'
    elif b0.startswith('node') and len(argv) > 1 and os.path.basename(argv[1]) in ('codex', 'codex.js'):
        sub = argv[2:3]
        kind = 'codex'
    else:
        return None
    return None if sub in (['auth'], ['login'], ['app-server']) else kind


def pick_agent(shell):
    """(pid, kind, all agent pids) of the agent of the pane, or (None, None, []): the top one below its shell in
    the terminal's foreground process group (Codex's node and its native child count once)."""
    procs = {}
    for p in os.listdir('/proc'):
        if p.isdigit():
            try:
                procs[int(p)] = stat(int(p))
            except (OSError, IndexError, ValueError):
                pass
    try:
        fg = stat(shell)[2]
    except (OSError, IndexError, ValueError):
        return None, None, []
    def under(p):
        seen = set()
        while p in procs and p not in seen:
            seen.add(p)
            p = procs[p][0]
            if p == shell:
                return True
        return False
    found = {}
    for p, (pp, pg, _) in procs.items():
        if pg == fg and under(p):
            k = kind_of(p)
            if k:
                found[p] = k
    top = sorted(p for p in found if procs[p][0] not in found)
    return (top[0], found[top[0]], sorted(found)) if top else (None, None, [])


def started_at(pid):
    """The process's start as epoch seconds, or 0."""
    try:
        ticks = int(open('/proc/%d/stat' % pid).read().rsplit(')', 1)[1].split()[19])
        for line in open('/proc/stat'):
            if line.startswith('btime '):
                return int(line.split()[1]) + ticks / os.sysconf('SC_CLK_TCK')
    except (OSError, IndexError, ValueError):
        pass
    return 0


def lines_of(path):
    """The JSON objects of a .jsonl file (bad lines skipped); a huge one from its tail."""
    try:
        f = open(path, 'rb')
    except OSError:
        return
    with f:
        try:
            size = os.fstat(f.fileno()).st_size
            if size > MAX_HISTORY:
                f.seek(size - MAX_HISTORY)
                f.readline()
        except OSError:
            return
        for raw in f:
            try:
                d = json.loads(raw)
            except ValueError:
                continue
            if isinstance(d, dict):
                yield d


def clip(text):
    text = str(text or '').strip()
    return text if len(text) <= MAX_TEXT else text[:MAX_TEXT] + ' …'


def expand(text, pasted, folder):
    """Claude's [Pasted text #N +M lines] with what was pasted: in the entry, or for a long paste in
    <folder>/paste-cache/<contentHash>.txt; left as it is when neither has it (the cache is pruned)."""
    if not isinstance(pasted, dict) or '[Pasted text #' not in text:
        return text
    def one(m):
        p = pasted.get(m.group(1))
        if not isinstance(p, dict):
            return m.group(0)
        if isinstance(p.get('content'), str):
            return p['content']
        h = p.get('contentHash')
        if isinstance(h, str) and re.fullmatch(r'[0-9a-f]{8,64}', h):
            try:
                with open(os.path.join(folder, 'paste-cache', h + '.txt'), encoding='utf-8', errors='replace') as f:
                    return f.read(MAX_TEXT + 1)
            except OSError:
                pass
        return m.group(0)
    return PASTED.sub(one, text)


def claude_folders(extra):
    out, seen = [], set()
    for f in [os.path.join(HOME, '.claude'), extra, *sorted(glob.glob(os.path.join(HOME, '.claude-*')))]:
        if f and os.path.isfile(os.path.join(f, 'history.jsonl')) and norm(f) not in seen:
            seen.add(norm(f))
            out.append(f)
    return out


def claude_prompts(folder_path, extra):
    """{session id: [(ms, text)]} of the requests made in folder_path. An entry found in two account folders
    (copied by an account switch) counts once, expanded from whichever still has its paste."""
    want = norm(folder_path)
    out = {}
    for f in claude_folders(extra):
        for d in lines_of(os.path.join(f, 'history.jsonl')):
            sid, text = d.get('sessionId'), d.get('display')
            if not isinstance(sid, str) or not isinstance(text, str) or not text.strip() or norm(d.get('project')) != want:
                continue
            key = (millis(d.get('timestamp')), text)
            full = clip(expand(text, d.get('pastedContents'), f))
            seen = out.setdefault(sid, {})
            if key not in seen or (seen[key] == clip(text) and full != seen[key]):
                seen[key] = full
    return {k: sorted((ms, t) for (ms, _), t in v.items()) for k, v in out.items()}


def first_line(path):
    try:
        with open(path, 'rb') as f:
            return json.loads(f.readline(4 << 20))
    except (OSError, ValueError):
        return None


def codex_meta(path):
    """(session id, folder) of a rollout file, or (None, None)."""
    d = first_line(path)
    p = d.get('payload') if isinstance(d, dict) and d.get('type') == 'session_meta' else None
    if not isinstance(p, dict):
        return None, None
    return p.get('id') or p.get('session_id'), p.get('cwd') if isinstance(p.get('cwd'), str) else None


def open_rollout(pids):
    """The session id of a rollout-*.jsonl one of the processes holds open (exact, when Codex keeps it open), or None."""
    for pid in pids:
        try:
            fds = os.listdir('/proc/%d/fd' % pid)
        except OSError:
            continue
        for fd in fds:
            try:
                target = os.readlink('/proc/%d/fd/%s' % (pid, fd))
            except OSError:
                continue
            name = os.path.basename(target)
            if name.startswith('rollout-') and name.endswith('.jsonl'):
                return name[:-len('.jsonl')][-36:]
    return None


def codex_prompts(home, folder_path, since):
    """({session id: [(ms, text)]}, {id: name}, id of the conversation now or None) of folder_path."""
    want = norm(folder_path)
    rollouts = {}
    for path in glob.glob(os.path.join(home, 'sessions', '*', '*', '*', 'rollout-*.jsonl')):
        rollouts[os.path.basename(path)[:-len('.jsonl')][-36:]] = path
    hist = {}
    for d in lines_of(os.path.join(home, 'history.jsonl')):
        sid, text = d.get('session_id'), d.get('text')
        if isinstance(sid, str) and isinstance(text, str) and text.strip():
            hist.setdefault(sid, set()).add((millis(d.get('ts'), 1000), clip(text)))
    cwd_of = {}
    def cwd(sid):
        if sid not in cwd_of:
            cwd_of[sid] = codex_meta(rollouts[sid])[1] if sid in rollouts else None
        return cwd_of[sid]
    out = {sid: sorted(v) for sid, v in hist.items() if norm(cwd(sid)) == want}
    now = None
    if since:
        best = 0
        for sid, path in rollouts.items():
            try:
                m = os.path.getmtime(path)
            except OSError:
                continue
            if m >= since - 5 and m > best and norm(cwd(sid)) == want:
                best, now = m, sid
    names = {}
    for d in lines_of(os.path.join(home, 'session_index.jsonl')):
        if isinstance(d.get('id'), str) and isinstance(d.get('thread_name'), str):
            names[d['id']] = d['thread_name']
    return out, names, now


def main(pane):
    code, out = tmux('display', '-p', '-t', pane, '#{pane_pid}\t#{pane_current_path}')
    if code or out.count('\t') != 1:
        return {'error': 'nopane'}
    shell, path = out.rstrip('\n').split('\t', 1)
    pid, kind, pids = pick_agent(int(shell))
    folder, current, claude_dir, codex_home, since, guess = path, None, None, os.path.join(HOME, '.codex'), 0, False
    if kind == 'claude':
        claude_dir = proc_env(pid, 'CLAUDE_CONFIG_DIR') or os.path.join(HOME, '.claude')
        try:
            rec = json.load(open(os.path.join(claude_dir, 'sessions', '%d.json' % pid)))
        except (OSError, ValueError):
            rec = {}
        if not isinstance(rec, dict):
            rec = {}
        current = rec.get('sessionId') if isinstance(rec.get('sessionId'), str) else None
        folder = rec.get('cwd') if isinstance(rec.get('cwd'), str) else None
    elif kind == 'codex':
        codex_home = proc_env(pid, 'CODEX_HOME') or codex_home
        since = started_at(pid)
    if kind and not folder:
        try:
            folder = os.readlink('/proc/%d/cwd' % pid)
        except OSError:
            folder = path
    sessions = []
    for sid, prompts in claude_prompts(folder, claude_dir).items():
        sessions.append({'agent': 'claude', 'id': sid, 'name': '', 'prompts': prompts})
    cx, names, cx_now = codex_prompts(codex_home, folder, since if kind == 'codex' else 0)
    if kind == 'codex':
        current = open_rollout(pids)
        if not current:
            current, guess = cx_now, bool(cx_now)
    for sid, prompts in cx.items():
        sessions.append({'agent': 'codex', 'id': sid, 'name': names.get(sid, ''), 'prompts': prompts})
    if current and not any(s['id'] == current for s in sessions):
        sessions.append({'agent': kind, 'id': current, 'name': names.get(current, '') if kind == 'codex' else '', 'prompts': []})
    for s in sessions:
        s['current'] = s['id'] == current
        s['count'] = len(s['prompts'])
        s['last'] = s['prompts'][-1][0] if s['prompts'] else int(since * 1000)
        s['prompts'] = [{'ts': ms, 'text': t} for ms, t in s['prompts'][-(MAX_PROMPTS if s['current'] else MAX_OLDER):]]
    sessions.sort(key=lambda s: (not s['current'], -s['last']))
    return {'pane': pane, 'agent': kind, 'folder': folder, 'current': current, 'guess': guess, 'sessions': sessions[:MAX_SESSIONS]}


if __name__ == '__main__':
    print('WA_PROMPTS ' + json.dumps(main(sys.argv[1]), ensure_ascii=True))
`;

// The script for pane `pane` ('%12', from hub.paneInfo). Prints one WA_PROMPTS <json> line; exits 0.
function historyScript(pane) {
  if (!/^%\d+$/.test(String(pane))) throw new Error('pane id must look like %12');
  return `(command -v python3 >/dev/null 2>&1 || { echo 'WA_PROMPTS {"error":"nopython"}'; exit 0; }\n` +
    `python3 - '${pane}' <<'WA_PY'\n${PY}\nWA_PY\nexit 0)\n`;
}

const ERRORS = {
  nopython: '작업 서버에 python3가 없습니다',
  nopane: '선택된 화면을 찾지 못했습니다. 다시 눌러 주세요',
};

// -> { agent, folder, current, guess (Codex: current inferred, not seen open), sessions: [{ agent, id, name, current, count, last, prompts: [{ ts, text }] }] }.
function parse(out) {
  const m = /^WA_PROMPTS (\{.*\})\s*$/m.exec(String(out));
  if (!m) throw new Error('서버의 답을 알아보지 못했습니다: ' + String(out).trim().split('\n').pop());
  const r = JSON.parse(m[1]);
  if (r.error) throw new Error(ERRORS[r.error] || r.error);
  return r;
}

module.exports = { PY, historyScript, parse };
