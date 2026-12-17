// The agents running in each tmux window and the login they use: for every pane, the claude / codex process
// under it, its config folder (CLAUDE_CONFIG_DIR / CODEX_HOME, a dot-folder of the home) and that folder's
// login e-mail, read the way server/wa-usage reads it (login_of) — for a Claude session that Claude Code's own
// account switch gave another account, that account's (owner_of) — and for a Claude the status of its session
// record (status_of), the model it uses (claude_facts: its transcript's last answer; codex_model) and a Claude's
// context token count with its conversation id (the context warning). Only the e-mail (or "API key"), that
// status, model metadata and that count leave the server, never a token; only the
// ssh user's own processes and home are read. Runs over the control channel.
'use strict';
const remote = require('./remote');
const flow = require('./ai-flow');

// Process helpers shared with lib/switch.js (its pick_claude uses them).
const PROC_PY = String.raw`
${flow.CONFIG_PY}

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
`;

const PY = String.raw`
import base64, glob, hashlib, json, os, re, stat as statmod, subprocess, time, unicodedata

HOME = os.path.expanduser('~')
UID = os.getuid()
# login_of, shared_login, read_small, norm_login and EMAIL_RE are copies of server/wa-usage's (this runs as the user, not
# root, and ships with the app). One difference: an agent with CLAUDE_CONFIG_DIR set reads that folder's
# .claude.json first, as Claude Code does, even for ~/.claude; wa-usage reads ~/.claude.json for .claude.
CAP = 4 << 20  # a .claude.json / auth.json bigger than this gives "unknown"
EMAIL_RE = re.compile(r'^[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$')
STATUS_RE = re.compile(r'^[a-z_]{1,32}$')
${PROC_PY}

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


def shared_login(path):
    """The e-mail of the work server's shared Claude login (server/wa-shared-login) when the config folder path
    holds it: its wa-shared-login.json names the e-mail and the sha256 of the shared token, which must be the
    hash of the folder's own access token (read only to be hashed, never kept). None otherwise."""
    try:
        raw = read_small(os.path.join(path, 'wa-shared-login.json'))
        mark = json.loads(raw) if raw is not None else None
        if not isinstance(mark, dict) or not isinstance(mark.get('sha256'), str):
            return None
        raw = read_small(os.path.join(path, '.credentials.json'))
        d = json.loads(raw) if raw is not None else None
        o = d.get('claudeAiOauth') if isinstance(d, dict) else None
        tok = o.get('accessToken') if isinstance(o, dict) else None
        if not isinstance(tok, str) or hashlib.sha256(tok.encode()).hexdigest() != mark['sha256']:
            return None
        return norm_login(mark.get('email'))
    except Exception:
        return None


def login_of(kind, folder, explicit):
    """Claude: the shared login's e-mail when the folder holds the work server's shared login (shared_login), else
    oauthAccount.emailAddress of <folder>/.claude.json, or of ~/.claude.json for .claude when the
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
        shared = shared_login(os.path.join(HOME, folder))
        if shared:
            return shared
        d = claude_json(folder, explicit)
        if d is None:
            return 'none'
        acct = d.get('oauthAccount')
        return norm_login(acct.get('emailAddress')) if isinstance(acct, dict) else 'none'
    except Exception:
        return 'unknown'


def claude_json(folder, explicit):
    """The parsed .claude.json login_of reads for a Claude's folder, None when there is none."""
    raw = read_small(os.path.join(HOME, folder, '.claude.json')) if explicit or folder != '.claude' else None
    if raw is None and folder == '.claude':
        raw = read_small(os.path.join(HOME, '.claude.json'))
    return None if raw is None else json.loads(raw)


UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
OWNER_MARK = b'"type":"session-owner"'
ASSISTANT_MARK = b'"type":"assistant"'
COMPACT_MARK = b'"subtype":"compact_boundary"'
CONTEXT_KEYS = ('input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens')
MODEL_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,63}$')
FLOW_MODEL_RE = re.compile(r'${flow.MODEL.source}')
EFFORTS = {'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'}
CODEX_FOOTER = re.compile(r'^\s*((?:gpt|codex|o[0-9])[A-Za-z0-9._:/-]{0,60})(?: (default|none|minimal|low|medium|high|xhigh|max|ultra))?\s+·\s+', re.I)
CODEX_DIVIDER = re.compile(r'[│┃║]')
CLAUDE_EFFORT = re.compile(r'^\s*●\s+(low|medium|high|xhigh|max|ultra)\s+·\s+/effort\s*$', re.I)
CLAUDE_BANNER = re.compile(r'^[▝▜█▀▛▌ ]+(Opus|Sonnet|Haiku|Fable) (\d{1,2}(?:\.\d{1,2})?)(?: with (low|medium|high|xhigh|max|ultra) effort)?\s+·\s+', re.I)
CLAUDE_MODEL_PICK = re.compile(r'^\s*⎿\s+Set model to (Opus|Sonnet|Haiku|Fable) (\d{1,2}(?:\.\d{1,2})?)(?![\d.])(?:\s*(\(1M\)))?', re.I)
CLAUDE_EFFORT_PICK = re.compile(r'^\s*⎿\s+Set effort level to (low|medium|high|xhigh|max|ultra)\b', re.I)


def read_tail(fd, size, span):
    """The lines of the last span bytes of an open file (the first one dropped when cut), and whether that is all."""
    start = max(0, size - span)
    os.lseek(fd, start, os.SEEK_SET)
    buf, want = b'', size - start
    while len(buf) < want:
        b = os.read(fd, want - len(buf))
        if not b:
            break
        buf += b
    lines = buf.split(b'\n')
    return (lines[1:] if start else lines), not start


def transcript_facts(path):
    """(accountUuid of the last session-owner line, model and effort of the last assistant message, context tokens)
    of a Claude transcript, read from its end (256 KB, then 4 MB); None for each not found. '<synthetic>' (Claude
    Code's own error messages) is no model. Context tokens: the prompt of the last main answer (input plus cache
    writes and reads, not its output), or 0 when a compact boundary is newer than any answer."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        st = os.fstat(fd)
        if not statmod.S_ISREG(st.st_mode):
            return None, None, None, None
        owner = model = effort = used = None
        for span in (256 << 10, 4 << 20):
            lines, whole = read_tail(fd, st.st_size, span)  # the longer read looks only for what the first missed
            for line in reversed(lines):
                if owner is None and OWNER_MARK in line:
                    try:
                        d = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(d, dict) or d.get('type') != 'session-owner':
                        continue  # the words inside another line (a tool's input)
                    u = d.get('accountUuid')
                    owner = u if isinstance(u, str) and UUID_RE.match(u) else ''
                elif (model is None or used is None) and (ASSISTANT_MARK in line or COMPACT_MARK in line):
                    try:
                        d = json.loads(line)
                        if not isinstance(d, dict) or d.get('isSidechain'):
                            continue
                        if used is None and d.get('type') == 'system' and d.get('subtype') == 'compact_boundary':
                            used = 0  # compacted after the last answer: the old prompt size is gone
                        msg = d.get('message', {})
                        m = msg.get('model') if d.get('type') == 'assistant' and not d.get('isApiErrorMessage') else None
                    except (ValueError, AttributeError):
                        continue
                    if isinstance(m, str) and MODEL_RE.match(m):
                        if model is None:
                            model = m
                            e = d.get('effort')
                            effort = e if isinstance(e, str) and e in EFFORTS else None
                        u = msg.get('usage')
                        if used is None and isinstance(u, dict) and any(k in u for k in CONTEXT_KEYS):
                            values = [u.get(k, 0) for k in CONTEXT_KEYS]
                            if all(isinstance(n, int) and not isinstance(n, bool) and n >= 0 for n in values):
                                used = sum(values)
                if owner is not None and model is not None and used is not None:
                    break
            if (owner is not None and model is not None and used is not None) or whole:
                break
        return owner or None, model, effort, used
    finally:
        os.close(fd)


def transcript_of(pid, val):
    """A Claude's transcript, <config folder>/projects/<its session record's cwd as a folder name>/<sessionId>.jsonl,
    or None without a usable record."""
    base = val or os.path.join(HOME, '.claude')
    if not os.path.isabs(base):
        return None
    raw = read_small(os.path.join(base, 'sessions', '%d.json' % pid))
    rec = json.loads(raw) if raw is not None else None
    sid = rec.get('sessionId') if isinstance(rec, dict) else None
    cwd = rec.get('cwd') if isinstance(rec, dict) else None
    if not isinstance(sid, str) or not UUID_RE.match(sid) or not isinstance(cwd, str) or not cwd.startswith('/'):
        return None
    return os.path.join(base, 'projects', re.sub(r'[^A-Za-z0-9]', '-', cwd), sid + '.jsonl')


def claude_facts(pid, val):
    """Account, model and effort of the latest main answer in this session, and its context
    ({sessionId, used}, None when not known)."""
    try:
        path = transcript_of(pid, val)
        if not path:
            return None, None, None, None
        owner, model, effort, used = transcript_facts(path)
        context = {'sessionId': os.path.basename(path)[:-6], 'used': used} if used is not None else None
        return owner, model, effort, context
    except Exception:
        return None, None, None, None


def owner_of(uuid, folder, explicit):
    """The e-mail of the account a Claude session belongs to, which may not be its folder's login: Claude Code
    switches accounts itself (/login in a session, a session moved to another account) and keeps the session's
    one in its transcript as session-owner lines (claude_facts gives the last one's uuid), named by the folder's
    .claude.json (oauthAccount or knownAccounts). None when any of that is missing."""
    try:
        if not uuid:
            return None
        d = claude_json(folder, explicit)
        if not isinstance(d, dict):
            return None
        acct = d.get('oauthAccount')
        if isinstance(acct, dict) and acct.get('accountUuid') == uuid:
            email = acct.get('emailAddress')
        else:
            known = d.get('knownAccounts')
            k = known.get(uuid) if isinstance(known, dict) else None
            email = k.get('emailAddress') if isinstance(k, dict) else None
        login = norm_login(email)
        return login if login != 'unknown' else None
    except Exception:
        return None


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


CODEX_MODEL_RE = re.compile(r'^\s*model\s*=\s*"([^"]{1,64})"\s*(#.*)?$')


def model_arg(argv, pattern):
    for i, a in enumerate(argv):
        val = argv[i + 1] if a in ('-m', '--model') and i + 1 < len(argv) else a[8:] if a.startswith('--model=') else None
        if val and pattern.fullmatch(val):
            return val
    return None


def flow_model_of(pid, kind, argv):
    model = proc_env(pid, 'WA_AI_FLOW_MODEL')
    if not model and kind == 'claude':  # Older launchers set the CLI's model directly.
        model = proc_env(pid, 'ANTHROPIC_MODEL')
    return model if model and FLOW_MODEL_RE.fullmatch(model) else model_arg(argv, FLOW_MODEL_RE)


def codex_log_model(f, cwd):
    """The model of the last turn_context of a Codex log whose session_meta is an interactive session (not codex exec,
    not a subagent's thread) in folder cwd: '' when it is one with no turn yet, None when it is not one."""
    fd = os.open(f, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    try:
        st = os.fstat(fd)
        if not statmod.S_ISREG(st.st_mode):
            return None
        meta = json.loads(os.read(fd, 256 << 10).split(b'\n', 1)[0])
        p = meta.get('payload') if isinstance(meta, dict) and meta.get('type') == 'session_meta' else None
        if not isinstance(p, dict) or p.get('cwd') != cwd or p.get('source', 'cli') == 'exec' or not isinstance(p.get('source', 'cli'), str):
            return None
        lines, _ = read_tail(fd, st.st_size, 1 << 20)
    finally:
        os.close(fd)
    for line in reversed(lines):
        if b'"turn_context"' not in line:
            continue
        try:
            d = json.loads(line)
            mo = d.get('payload', {}).get('model') if d.get('type') == 'turn_context' else None
        except (ValueError, AttributeError):
            continue
        if isinstance(mo, str) and MODEL_RE.match(mo):
            return mo
    return ''


def codex_model(pid, val, argv):
    """The model of a Codex session: the last turn of the newest log (<CODEX_HOME>/sessions/Y/M/D/rollout-*.jsonl,
    by the time it was last written: codex resume writes on in an old one) written since the process started for an
    interactive session in its working folder (codex_log_model); before its first turn the -m/--model it was started
    with, else config.toml's top-level model (a profile's is not read), else None. Two Codexes in one folder read as
    the newest one's."""
    try:
        home = val or os.path.join(HOME, '.codex')
        if not os.path.isabs(home):
            return None
        cwd = os.readlink('/proc/%d/cwd' % pid)
        ticks = int(open('/proc/%d/stat' % pid).read().rsplit(')', 1)[1].split()[19])
        btime = next(int(l.split()[1]) for l in open('/proc/stat') if l.startswith('btime '))
        since = btime + ticks / os.sysconf('SC_CLK_TCK') - 5
        logs = []
        for f in glob.glob(os.path.join(home, 'sessions', '[0-9]*', '[0-9]*', '[0-9]*', 'rollout-*.jsonl')):
            try:
                at = os.path.getmtime(f)
            except OSError:
                continue  # gone meanwhile
            if at >= since:
                logs.append((at, f))
        for _, f in sorted(logs, reverse=True)[:12]:
            try:
                mo = codex_log_model(f, cwd)
            except (OSError, ValueError, AttributeError):
                continue
            if mo:
                return mo
            if mo == '':
                break  # its log, no turn yet
        model = model_arg(argv, MODEL_RE)
        if model:
            return model
        raw = read_small(os.path.join(home, 'config.toml'))
        for line in (raw or b'').decode('utf-8', 'replace').split('\n'):
            if line.lstrip().startswith('['):
                break  # a table: what follows is not the top level
            m = CODEX_MODEL_RE.match(line)
            if m and MODEL_RE.match(m.group(1)):
                return m.group(1)
        return None
    except Exception:
        return None


def terminal_columns(text):
    return sum(2 if unicodedata.east_asian_width(c) in ('F', 'W') else 1 for c in text
               if not unicodedata.combining(c) and unicodedata.category(c) != 'Cf')


def codex_content(lines):
    """Read the composer side when the Command Center splits the pane."""
    for line in reversed(lines[-8:]):
        if CODEX_FOOTER.match(line):
            return lines
        for divider in CODEX_DIVIDER.finditer(line):
            if CODEX_FOOTER.match(line[divider.end():]):
                column = terminal_columns(line[:divider.start()])
                return [next((row[d.end():] for d in CODEX_DIVIDER.finditer(row)
                              if terminal_columns(row[:d.start()]) == column), '') for row in lines]
    return lines


def pane_screen_model(pane, kind, model=None, effort=None):
    """The model and effort on the pane, when the CLI displays them."""
    try:
        screen = subprocess.check_output(['tmux', 'capture-pane', '-p', '-t', pane], timeout=0.5)
        lines = screen.decode('utf-8', 'replace').rstrip().splitlines()
        if kind == 'claude':
            lines = [line for line in lines if line.strip()]
            # The CLI confirms a picker change before it writes another assistant answer to the transcript.
            for before, line in zip(lines, lines[1:]):
                if re.match(r'^❯\s+/model(?:\s|$)', before) and (m := CLAUDE_MODEL_PICK.match(line)):
                    model = 'claude-' + m[1].lower() + '-' + m[2].replace('.', '-') + ('[1m]' if m[3] else '')
                if re.match(r'^❯\s+/effort(?:\s|$)', before) and (m := CLAUDE_EFFORT_PICK.match(line)):
                    effort = m[1].lower()
            effort = next((m[1].lower() for line in reversed(lines[-8:]) if (m := CLAUDE_EFFORT.match(line))), effort)
            for line in lines[:5]:
                if (m := CLAUDE_BANNER.match(line)):
                    return model or 'claude-' + m[1].lower() + '-' + m[2].replace('.', '-'), effort or (m[3].lower() if m[3] else None)
            return model, effort
        lines = [line for line in codex_content(lines) if line.strip()]
        for line in reversed(lines[-5:]):
            match = CODEX_FOOTER.match(line)
            if match:
                effort = match[2].lower() if match[2] else None
                return match[1], effort if effort in EFFORTS else None
    except (OSError, subprocess.SubprocessError):
        pass
    return model, effort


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

    by_pane, logins, models, contexts = {}, {}, {}, {}
    for line in lines:
        f = line.split('\t', 4)
        if len(f) != 5 or not f[3].isdigit():
            continue
        session, window, pane, shell, name = f
        if pane not in by_pane:  # a grouped session lists the same panes again
            rows = []
            for pid, kind in agents_of(int(shell)):
                val = proc_env(pid, 'CLAUDE_CONFIG_DIR' if kind == 'claude' else 'CODEX_HOME')
                st, age = status_of(pid, val) if kind == 'claude' else ('', '')
                if is_ai_flow_config(val, kind, HOME):
                    rows.append((kind, '', 'unknown', st, age))
                    model = flow_model_of(pid, kind, procs[pid])
                    effort = claude_facts(pid, val)[2] if kind == 'claude' else None
                    _, effort = pane_screen_model(pane, kind, model, effort)
                    models[(pane, len(rows) - 1)] = json.dumps({
                        'provider': 'ai-flow', 'model': model, 'effort': effort,
                        'displayName': (proc_env(pid, 'WA_AI_FLOW_MODEL_NAME') or '')[:128],
                        # Started with its own cursor (lib/ai-flow.js START_CLI): it types like any Claude.
                        'nativeCursor': proc_env(pid, 'CLAUDE_CODE_NATIVE_CURSOR') == '1',
                    })
                    continue
                folder = folder_of(val) if val else '.' + kind
                key = (kind, folder, bool(val))
                if folder and key not in logins:
                    logins[key] = login_of(*key)
                # Only a config folder of the home's is read for them (folder '' for one elsewhere).
                uuid = model = effort = context = None
                if kind == 'claude' and folder:
                    uuid, model, effort, context = claude_facts(pid, val)
                    model, effort = pane_screen_model(pane, kind, model, effort)
                elif kind == 'codex':
                    model, effort = pane_screen_model(pane, kind)
                    if model is None and folder:
                        model = codex_model(pid, val, procs[pid])
                owner = owner_of(uuid, folder, bool(val)) if kind == 'claude' and folder else None
                rows.append((kind, folder, owner or logins.get(key, 'unknown'), st, age))
                models[(pane, len(rows) - 1)] = json.dumps({'model': model, 'effort': effort}) if effort else model or ''
                contexts[(pane, len(rows) - 1)] = json.dumps(context) if context is not None else ''
            by_pane[pane] = rows
        for i, row in enumerate(by_pane[pane]):
            print('\t'.join(clean(x) for x in ('WA_AGENT', session, window, pane) + row
                             + (name[:200], models.get((pane, i), ''), contexts.get((pane, i), ''))))
    print('WA_AGENTS_END')


try:
    main()
except BaseException as e:  # the class only: a message could carry a path or a file's content
    print('WA_AGENTS_ERR ' + type(e).__name__)
`;

// One WA_AGENT<TAB>session<TAB>window<TAB>pane<TAB>kind<TAB>folder<TAB>login<TAB>status<TAB>age<TAB>name<TAB>model<TAB>context line per
// agent (status and age empty for a Codex or a Claude without a session record; name: the pane's @wa_name as
// remote.paneNameCommand set it, base64, empty without one; model: a model id or a JSON model record; context: a
// Claude's {sessionId, used} JSON, empty when not known), then WA_AGENTS_END
// (WA_AGENTS_ERR <exception class> instead when it failed). Bounded by timeout(1) where there is one. In a
// subshell: the control channel is one long-lived sh, which an exit here would end.
const SCRIPT = `(command -v python3 >/dev/null 2>&1 || exit 0
T=''; command -v timeout >/dev/null 2>&1 && T='timeout 8'
$T python3 - 2>/dev/null <<'WA_PY'
${PY}
WA_PY
)
`;

// The script's MODEL_RE: a model id as the agent logs it (claude-opus-5-5, gpt-6.1-sol).
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,63}$/;
const EFFORT_RE = /^(none|minimal|low|medium|high|xhigh|max|ultra)$/;
const EMAIL_RE = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;
const normLogin = (v) => (v === 'none' || v === 'API key' || EMAIL_RE.test(v) ? v : 'unknown');
const SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The script's context field -> { sessionId, used } or null (none, or not a conversation id and a token count).
function parseContext(raw) {
  try {
    const c = JSON.parse(raw);
    if (c && typeof c.sessionId === 'string' && SESSION_RE.test(c.sessionId)
      && Number.isSafeInteger(c.used) && c.used >= 0 && c.used < 1e9) return { sessionId: c.sessionId, used: c.used };
  } catch { /* no context, or an unfinished record */ }
  return null;
}

// -> Map 'session\twindow' -> [{ pane, kind, folder, login, status, statusAt, name, model?, provider?, modelName?, nativeCursor?, context? }], or null when the script did not
// finish (no python3, tmux hung, an error: errorOf). folder: '' when the config folder is not one of the home's;
// login: an e-mail, 'API key', 'none' (not logged in) or 'unknown'. status: a Claude's session record status
// ('idle', 'busy', 'waiting', 'shell', ...), null for a Codex or without a record; statusAt: when it was set, in
// this clock (at: when the read started, so never later than it was), null when not known. name: the name the
// person gave the pane (이 AI 이름 바꾸기), null without one. context: a Claude's { sessionId, used } (lib/hub.js
// warnContexts), absent when not known. Grouped sessions (another cell's client) are left out.
function parse(text, at = Date.now()) {
  const s = String(text);
  if (!/^WA_AGENTS_END\r?$/m.test(s)) return null;
  const out = new Map();
  for (const raw of s.split('\n')) {
    const p = raw.replace(/\r$/, '').split('\t');
    if (p[0] !== 'WA_AGENT' || p.length < 9 || p.length > 12) continue;
    const [, session, win, pane, kind, folder, login, st, age, b64, mo, ctx] = p;
    if (!remote.isSafeName(session) || remote.isGroup(session) || !/^\d+$/.test(win) || !/^%\d+$/.test(pane) || !Object.hasOwn(remote.DEFAULT_DIRS, kind)) continue;
    const status = kind === 'claude' && /^[a-z_]{1,32}$/.test(st) ? st : null;
    const statusAt = status && /^\d{1,13}$/.test(age) ? at - Number(age) : null;
    const a = { pane, kind, folder: remote.isConfigDir(folder) ? folder : '', login: normLogin(login), status, statusAt, name: remote.decodePaneName(b64) };
    if (mo && MODEL_RE.test(mo)) a.model = mo;
    else if (mo?.startsWith('{')) {
      try {
        const profile = JSON.parse(mo);
        if (profile.provider === 'ai-flow') {
          a.provider = 'ai-flow';
          a.folder = '';
          a.login = 'unknown';
          if (typeof profile.effort === 'string' && EFFORT_RE.test(profile.effort)) a.effort = profile.effort;
          if (profile.nativeCursor === true) a.nativeCursor = true;
          if (typeof profile.model === 'string' && flow.MODEL.test(profile.model)) {
            a.model = profile.model;
            const displayName = flow.modelNameOf(profile.displayName);
            if (displayName) a.modelName = displayName;
          }
        } else if (typeof profile.model === 'string' && MODEL_RE.test(profile.model)) {
          a.model = profile.model;
          if (typeof profile.effort === 'string' && EFFORT_RE.test(profile.effort)) a.effort = profile.effort;
        }
      } catch { /* unfinished model record */ }
    }
    const context = kind === 'claude' && ctx ? parseContext(ctx) : null;
    if (context) a.context = context;
    const key = `${session}\t${Number(win)}`;
    const list = out.get(key) || [];
    if (!list.some((x) => x.pane === a.pane && x.kind === a.kind && x.folder === a.folder && x.login === a.login && x.provider === a.provider)) list.push(a);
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
