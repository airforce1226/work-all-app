// The agents running in each tmux window and the login they use: for every pane, the claude / codex process
// under it, its config folder (CLAUDE_CONFIG_DIR / CODEX_HOME, a dot-folder of the home) and that folder's
// login e-mail, read the way server/wa-usage reads it (login_of), and for a Claude the status of its session
// record (status_of). Only the e-mail (or "API key") and that status leave the server, never a token; only the
// ssh user's own processes and home are read. Runs over the control channel.
'use strict';
const remote = require('./remote');

// Process helpers shared with lib/switch.js (its pick_claude uses them).
const PROC_PY = String.raw`
def proc_env(pid, name):
    try:
        for e in open('/proc/%d/environ' % pid, 'rb').read().split(b'\0'):
            if e.startswith(name.encode() + b'='):
                return e[len(name) + 1:].decode('utf-8', 'replace')
    except OSError:
        pass
    return None


def stat(pid):
    """(ppid, pgrp, tpgid) of a process."""
    f = open('/proc/%d/stat' % pid).read().rsplit(')', 1)[1].split()
    return int(f[1]), int(f[2]), int(f[5])


def is_claude(pid):
    try:
        comm = open('/proc/%d/comm' % pid).read().strip()
    except OSError:
        return False
    try:
        exe = os.readlink('/proc/%d/exe' % pid)
    except OSError:
        exe = ''
    return comm == 'claude' or '/share/claude/versions/' in exe
`;

const PY = String.raw`
import base64, json, os, re, stat as statmod, subprocess, time

HOME = os.path.expanduser('~')
UID = os.getuid()
# login_of, read_small, norm_login and EMAIL_RE are copies of server/wa-usage's (this runs as the user, not
# root, and ships with the app). One difference: an agent with CLAUDE_CONFIG_DIR set reads that folder's
# .claude.json first, as Claude Code does, even for ~/.claude; wa-usage reads ~/.claude.json for .claude.
CAP = 4 << 20  # a .claude.json / auth.json bigger than this gives "unknown"
EMAIL_RE = re.compile(r'^[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$')
STATUS_RE = re.compile(r'^[a-z_]{1,32}$')
${PROC_PY}

def agent_kind(pid, argv):
    """'claude' or 'codex' for an agent session; the logins this app reads and Codex's daemon are none.
    Known gap: a wrapper script named claude that does not exec the real one counts as the agent itself
    (its comm is claude), so a CLAUDE_CONFIG_DIR it sets only for its child is not seen."""
    b0 = os.path.basename(argv[0]) if argv else ''
    if b0 == 'claude' or is_claude(pid):
        kind, sub = 'claude', argv[1:2]
    elif b0 == 'codex':
        kind, sub = 'codex', argv[1:2]
    elif b0.startswith('node') and len(argv) > 1 and os.path.basename(argv[1]) in ('codex', 'codex.js'):
        kind, sub = 'codex', argv[2:3]
    else:
        return None
    return None if sub in (['auth'], ['login'], ['app-server']) else kind


real_home = None
def folder_of(val):
    """The dot-folder of the home that val names by its real path (as lib/usage.js), or ''."""
    global real_home
    if not os.path.isabs(val):
        return ''
    rp = os.path.realpath(val)
    b = os.path.basename(val.rstrip('/'))
    if b.startswith('.') and os.path.realpath(os.path.join(HOME, b)) == rp:
        return b
    if real_home is None:
        real_home = {}
        try:
            for e in sorted(os.listdir(HOME)):
                if e.startswith('.'):
                    real_home.setdefault(os.path.realpath(os.path.join(HOME, e)), e)
        except OSError:
            pass
    return real_home.get(rp, '')


def read_small(path):
    """The bytes of a regular file of at most CAP (no symlink, no fifo); None when missing."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        return None
    try:
        st = os.fstat(fd)
        if not statmod.S_ISREG(st.st_mode) or st.st_size > CAP:
            raise OSError('not a small regular file')
        return os.read(fd, CAP + 1)[:CAP]
    finally:
        os.close(fd)


def norm_login(v):
    if isinstance(v, str):
        v = v.strip().lower()
        if len(v) <= 254 and EMAIL_RE.match(v):
            return v
    return 'unknown'


def login_of(kind, folder, explicit):
    """Claude: oauthAccount.emailAddress of <folder>/.claude.json, or of ~/.claude.json for .claude when the
    agent has no CLAUDE_CONFIG_DIR (explicit false) or the folder has no such file. Codex: the e-mail of
    <folder>/auth.json's id_token, "API key" for a key login. "none" without a login file, "unknown" when it
    cannot be read."""
    try:
        if kind == 'codex':
            raw = read_small(os.path.join(HOME, folder, 'auth.json'))
            if raw is None:
                return 'none'
            d = json.loads(raw)
            tokens = d.get('tokens') if isinstance(d, dict) else None
            if d.get('auth_mode') in ('apikey', 'api_key') or (d.get('OPENAI_API_KEY') and not tokens):
                return 'API key'
            idt = tokens.get('id_token') if isinstance(tokens, dict) else None
            if not isinstance(idt, str) or not 0 < len(idt) <= 65536 or idt.count('.') < 2:
                return 'none' if not tokens else 'unknown'
            part = idt.split('.')[1]
            claims = json.loads(base64.urlsafe_b64decode(part + '=' * (-len(part) % 4)))
            prof = claims.get('https://api.openai.com/profile')
            return norm_login(claims.get('email') or (prof.get('email') if isinstance(prof, dict) else None))
        raw = read_small(os.path.join(HOME, folder, '.claude.json')) if explicit or folder != '.claude' else None
        if raw is None and folder == '.claude':
            raw = read_small(os.path.join(HOME, '.claude.json'))
        if raw is None:
            return 'none'
        acct = json.loads(raw).get('oauthAccount')
        return norm_login(acct.get('emailAddress')) if isinstance(acct, dict) else 'none'
    except Exception:
        return 'unknown'


def status_of(pid, val):
    """(status, ms since it was set) from a Claude's session record, <its config folder>/sessions/<pid>.json, the one
    lib/switch.js reads: idle, busy (in a turn), waiting (a permission prompt), shell (a background shell still runs)...
    ('', '') when there is none or it cannot be read; the age is '' when the record has no statusUpdatedAt."""
    try:
        if val and not os.path.isabs(val):
            return '', ''
        raw = read_small(os.path.join(val or os.path.join(HOME, '.claude'), 'sessions', '%d.json' % pid))
        d = json.loads(raw) if raw is not None else None
        st = d.get('status') if isinstance(d, dict) else None
        if not isinstance(st, str) or not STATUS_RE.match(st):
            return '', ''
        at = d.get('statusUpdatedAt')
        if not isinstance(at, (int, float)) or isinstance(at, bool):
            return st, ''
        return st, str(max(0, int(time.time() * 1000 - at)))
    except Exception:
        return '', ''


def clean(s):
    return str(s).replace('\t', ' ').replace('\n', ' ')


def main():
    r = subprocess.run(['tmux', 'list-panes', '-a', '-F', '#{session_name}\t#{window_index}\t#{pane_id}\t#{pane_pid}\t#{@wa_name}'],
                       capture_output=True, text=True, timeout=5)
    lines = r.stdout.splitlines() if r.returncode == 0 else []  # no server: no agents

    procs, kids = {}, {}
    for p in os.listdir('/proc'):
        if not p.isdigit():
            continue
        pid = int(p)
        try:
            if os.stat('/proc/%d' % pid).st_uid != UID:
                continue
            ppid = stat(pid)[0]
            argv = [x.decode('utf-8', 'replace') for x in open('/proc/%d/cmdline' % pid, 'rb').read().split(b'\0')]
        except (OSError, IndexError, ValueError):
            continue
        procs[pid] = argv
        kids.setdefault(ppid, []).append(pid)

    def agents_of(root):
        """The topmost agent processes of a pane: its own process or below it, not under another agent."""
        found, todo, seen = [], [root], set()
        while todo:
            pid = todo.pop()
            if pid in seen or pid not in procs:
                continue
            seen.add(pid)
            kind = agent_kind(pid, procs[pid])
            if kind:
                found.append((pid, kind))
            else:
                todo.extend(kids.get(pid, ()))
        return sorted(found)

    by_pane, logins = {}, {}
    for line in lines:
        f = line.split('\t', 4)
        if len(f) != 5 or not f[3].isdigit():
            continue
        session, window, pane, shell, name = f
        if pane not in by_pane:  # a grouped session lists the same panes again
            rows = []
            for pid, kind in agents_of(int(shell)):
                val = proc_env(pid, 'CLAUDE_CONFIG_DIR' if kind == 'claude' else 'CODEX_HOME')
                folder = folder_of(val) if val else '.' + kind
                key = (kind, folder, bool(val))
                if folder and key not in logins:
                    logins[key] = login_of(*key)
                st, age = status_of(pid, val) if kind == 'claude' else ('', '')
                rows.append((kind, folder, logins.get(key, 'unknown'), st, age))
            by_pane[pane] = rows
        for row in by_pane[pane]:
            print('\t'.join(clean(x) for x in ('WA_AGENT', session, window, pane) + row + (name[:200],)))
    print('WA_AGENTS_END')


try:
    main()
except BaseException as e:  # the class only: a message could carry a path or a file's content
    print('WA_AGENTS_ERR ' + type(e).__name__)
`;

// One WA_AGENT<TAB>session<TAB>window<TAB>pane<TAB>kind<TAB>folder<TAB>login<TAB>status<TAB>age<TAB>name line per
// agent (status and age empty for a Codex or a Claude without a session record; name: the pane's @wa_name as
// remote.paneNameCommand set it, base64, empty without one), then WA_AGENTS_END
// (WA_AGENTS_ERR <exception class> instead when it failed). Bounded by timeout(1) where there is one. In a
// subshell: the control channel is one long-lived sh, which an exit here would end.
const SCRIPT = `(command -v python3 >/dev/null 2>&1 || exit 0
T=''; command -v timeout >/dev/null 2>&1 && T='timeout 8'
$T python3 - 2>/dev/null <<'WA_PY'
${PY}
WA_PY
)
`;

const EMAIL_RE = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;
const normLogin = (v) => (v === 'none' || v === 'API key' || EMAIL_RE.test(v) ? v : 'unknown');

// -> Map 'session\twindow' -> [{ pane, kind, folder, login, status, statusAt, name }], or null when the script did not
// finish (no python3, tmux hung, an error: errorOf). folder: '' when the config folder is not one of the home's;
// login: an e-mail, 'API key', 'none' (not logged in) or 'unknown'. status: a Claude's session record status
// ('idle', 'busy', 'waiting', 'shell', ...), null for a Codex or without a record; statusAt: when it was set, in
// this clock (at: when the read started, so never later than it was), null when not known. name: the name the
// person gave the pane (이 AI 이름 바꾸기), null without one. Grouped sessions
// (another cell's client) are left out.
function parse(text, at = Date.now()) {
  const s = String(text);
  if (!/^WA_AGENTS_END\r?$/m.test(s)) return null;
  const out = new Map();
  for (const raw of s.split('\n')) {
    const p = raw.replace(/\r$/, '').split('\t');
    if (p[0] !== 'WA_AGENT' || (p.length !== 9 && p.length !== 10)) continue;
    const [, session, win, pane, kind, folder, login, st, age, b64] = p;
    if (!remote.isSafeName(session) || remote.isGroup(session) || !/^\d+$/.test(win) || !/^%\d+$/.test(pane) || !Object.hasOwn(remote.DEFAULT_DIRS, kind)) continue;
    const status = kind === 'claude' && /^[a-z_]{1,32}$/.test(st) ? st : null;
    const statusAt = status && /^\d{1,13}$/.test(age) ? at - Number(age) : null;
    const a = { pane, kind, folder: remote.isConfigDir(folder) ? folder : '', login: normLogin(login), status, statusAt, name: remote.decodePaneName(b64) };
    const key = `${session}\t${Number(win)}`;
    const list = out.get(key) || [];
    if (!list.some((x) => x.pane === a.pane && x.kind === a.kind && x.folder === a.folder && x.login === a.login)) list.push(a);
    out.set(key, list);
  }
  return out;
}

// The exception class the script stopped on, or null.
function errorOf(text) {
  const m = /^WA_AGENTS_ERR ([A-Za-z_][A-Za-z0-9_]{0,63})\r?$/m.exec(String(text));
  return m ? m[1] : null;
}

module.exports = { PROC_PY, SCRIPT, parse, errorOf };
