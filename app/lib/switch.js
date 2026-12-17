// 사용량 card click: the Claude running in a tmux window moves to another account (config folder) and keeps
// its conversation. Like ~/.local/bin/claude-reload: only an idle Claude with an empty input box and no
// background work. /exit is typed and read back before Enter; once Claude is gone (it writes its last lines
// on the way out) the transcript and the session's state are copied to the target folder, and the original
// command line runs again with --resume <session id> under the target's CLAUDE_CONFIG_DIR (unset for
// ~/.claude). A copy that cannot be made starts it again on the original account instead: nothing is lost.
// Mode force (the user agreed): a Claude still at work, or held by a background job or an open menu (a token
// limit leaves it so), is stopped first: Escape only while it answers or shows a menu, then the same /exit and
// copy; once it runs on the target it is told to go on with its work (CONTINUE).
// Every tmux call after the first names the pane by its id. The python runs over an ssh of its own.
'use strict';
const remote = require('./remote');
const { PROC_PY } = require('./agents'); // proc_env, stat, is_claude
const CONTINUE_TEXT = '계정을 바꿔 다시 시작했습니다. 하던 작업을 이어서 진행하세요.';
// The first prompt of a Codex that took over a Claude stopped at work (force).
const CODEX_CONTINUE_TEXT = 'Claude Code에서 넘겨받은 대화입니다. 하던 작업을 이어서 진행하세요. 수정하기 전에 지금 작업 폴더의 상태와 바뀐 내용을 먼저 확인하세요.';
const CODEX_COMMAND = ['codex', '--dangerously-bypass-approvals-and-sandbox']; // as remote.AGENT_COMMANDS.codex

// Pane helpers shared with lib/assistact.js: Claude's input box on a captured screen, tmux, the claude of a pane, wait.
const PANE_PY = String.raw`
RULE = re.compile(r'^─{8,}')
DIM = re.compile(r'\x1b\[2m.*?(?=\x1b\[(?:0|22)?m|$)')  # greyed suggestion text in the input box
SGR = re.compile(r'\x1b\[[0-9;:]*m')


def input_box(text):
    """(typed text, lines below the box) of Claude's input box in a captured pane (capture-pane -e), or None
    when no single-line box is on screen (a dialog, a menu, multi-line input)."""
    raw = text.rstrip('\n').split('\n')
    lines = [SGR.sub('', line) for line in raw]
    for i in range(len(lines) - 1, 0, -1):
        if lines[i].startswith('❯') and RULE.match(lines[i - 1]):
            break
    else:
        return None
    if i + 1 >= len(lines) or not RULE.match(lines[i + 1]):
        return ('\n', [])  # input over several lines
    return (SGR.sub('', DIM.sub('', raw[i]))[1:].replace(' ', ' ').strip(), lines[i + 2:])


def tmux(*args):
    try:
        r = subprocess.run(['tmux', *args], capture_output=True, text=True, timeout=5)
    except subprocess.TimeoutExpired:
        return -1, ''
    return r.returncode, r.stdout


${PROC_PY}

def pick_claude(shell):
    """The claude of the pane: below its shell, in the terminal's foreground process group, not a child of
    another such claude. (pid, None), or (None, 'noclaude' / 'ambiguous')."""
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
        return None, 'noclaude'
    def under(p):
        seen = set()
        while p in procs and p not in seen:
            seen.add(p)
            p = procs[p][0]
            if p == shell:
                return True
        return False
    found = [p for p, (pp, pg, _) in procs.items() if pg == fg and under(p) and is_claude(p)]
    top = [p for p in found if procs[p][0] not in found]
    if not top:
        return None, 'noclaude'
    if len(top) > 1:
        return None, 'ambiguous'
    return top[0], None


def wait(cond, seconds):
    for _ in range(int(seconds * 2)):
        if cond():
            return True
        time.sleep(0.5)
    return cond()
`;

const PY = String.raw`
import json, os, re, shutil, subprocess, sys, time

HOME = os.path.expanduser('~')
${PANE_PY}
# The footer's pills for work that goes on without the input box (Claude Code 2.1.318's own wording).
AGENT = re.compile(r'^\s+◯ |\b\d+ (?:local agents?|teams?)\b')
SHELLS = re.compile(r'\b\d+ shells?\b')
BACKGROUND = re.compile(r'\b\d+ (?:monitors?|remote dynamic workflows?|background dynamic workflows?|cloud sessions?|'
                        r'Artifact comment monitors?|MCP tasks?)\b|\bultraplan\b')
RESUME_FLAGS = {'-c', '--continue', '--fork-session', '--no-session-persistence', '-p', '--print'}
RESUME_ARG_FLAGS = {'-r', '--resume', '--session-id', '--from-pr', '--teleport'}
# Options of claude 2.1.318 (claude --help) that take a value: one word, or every word up to the next option.
VALUE = {'--agent', '--agents', '--append-system-prompt', '--append-system-prompt-file', '--autocompact', '--debug-file',
         '--effort', '--environment', '--fallback-model', '--input-format', '--json-schema', '--max-budget-usd', '--model',
         '-n', '--name', '--output-format', '--permission-mode', '--permission-prompts', '--plugin-dir', '--plugin-url',
         '--remote-control-session-name-prefix', '--setting-sources', '--settings', '--system-prompt',
         '--system-prompt-file', '--system-prompt-snapshot'}
VARIADIC = {'--add-dir', '--allowedTools', '--allowed-tools', '--betas', '--disallowedTools', '--disallowed-tools',
            '--file', '--mcp-config', '--tools'}
SHELLS_OK = {'bash', 'sh', 'zsh', 'dash', 'fish', 'ksh'}
# Reasons a forced switch passes over (work it stops); every other reason still refuses.
SOFT = ('busy', 'dialog', 'agents', 'shells', 'background')
WORKING = ('busy', 'waiting')  # record statuses of a Claude in a turn or at a permission prompt
CONTINUE = ${JSON.stringify(CONTINUE_TEXT)}
CODEX_CONTINUE = ${JSON.stringify(CODEX_CONTINUE_TEXT)}
CODEX_COMMAND = ${JSON.stringify(CODEX_COMMAND)}
UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', re.I)


# Claude -> Codex (a Codex card clicked on a Claude window): the conversation is imported into the card's Codex
# folder by codex app-server (externalAgentConfig/import, as server/codex_fallback.py does) from a copy under an
# isolated HOME, so the importer sees only this transcript, and Codex resumes the imported thread in the pane.
def codex_bin():
    path = os.pathsep.join([os.path.join(HOME, '.local', 'bin'), os.path.join(HOME, '.local', 'share', 'node', 'bin'),
                            os.environ.get('PATH', '')])
    return shutil.which('codex', path=path), path


def codex_logged_in(codex, env):
    try:
        return subprocess.run([codex, 'login', 'status'], env=env, cwd=HOME, stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def codex_import(codex, env, src, cwd):
    """The imported thread's id; raises when Codex did not import the conversation within 30 s."""
    import select, tempfile
    with tempfile.TemporaryDirectory(prefix='wa-codex-import-') as home:
        path = os.path.join(home, '.claude', 'projects', os.path.basename(os.path.dirname(src)), os.path.basename(src))
        os.makedirs(os.path.dirname(path))
        shutil.copyfile(src, path)
        items = [{'cwd': None, 'itemType': 'SESSIONS', 'description': 'Import Claude Code conversation',
                  'details': {'sessions': [{'path': path, 'cwd': cwd, 'title': None}]}}]
        messages = [
            {'id': 0, 'method': 'initialize', 'params': {'clientInfo': {'name': 'work-all', 'version': '1'},
                                                         'capabilities': {'experimentalApi': True}}},
            {'method': 'initialized'},
            {'id': 1, 'method': 'externalAgentConfig/import', 'params': {'source': 'claude-code', 'migrationItems': items}},
        ]
        proc = subprocess.Popen([codex, 'app-server'], env=dict(env, HOME=home), cwd=cwd, stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            proc.stdin.write(''.join(json.dumps(m) + '\n' for m in messages).encode())
            proc.stdin.flush()
            deadline, buf, import_id = time.time() + 30, b'', None
            while time.time() < deadline:
                if not select.select([proc.stdout], [], [], max(0, deadline - time.time()))[0]:
                    break
                chunk = os.read(proc.stdout.fileno(), 65536)
                if not chunk:
                    break
                buf += chunk
                while b'\n' in buf:
                    raw, buf = buf.split(b'\n', 1)
                    try:
                        msg = json.loads(raw)
                    except ValueError:
                        continue
                    if not isinstance(msg, dict):
                        continue
                    if 'error' in msg and msg.get('id') in (0, 1):
                        raise RuntimeError('import refused')
                    if msg.get('id') == 1:
                        import_id = (msg.get('result') or {}).get('importId')
                    params = msg.get('params') if isinstance(msg.get('params'), dict) else {}
                    if import_id and msg.get('method') == 'externalAgentConfig/import/completed' and params.get('importId') == import_id:
                        for group in params.get('itemTypeResults') or []:
                            for item in (group or {}).get('successes') or []:
                                thread = (item or {}).get('target')
                                if (item or {}).get('source') == path and isinstance(thread, str) and UUID.fullmatch(thread):
                                    return thread
                        raise RuntimeError('not imported')
            raise RuntimeError('import timed out')
        finally:
            if proc.poll() is None:
                proc.kill()
            proc.wait()


def codex_prefix(folder_path):
    """As env_for, for CODEX_HOME: unset for ~/.codex."""
    real = os.path.realpath(folder_path)
    if real == os.path.realpath(os.path.join(HOME, '.codex')):
        return 'env -u CODEX_HOME '
    if os.path.dirname(real) == os.path.realpath(HOME):
        return 'CODEX_HOME="$HOME/%s" ' % os.path.basename(real)
    return 'CODEX_HOME=%s ' % quote(folder_path)


def screen_blocker(text):
    """Why the captured pane says not to switch now, or None."""
    box = input_box(text)
    if box is None:
        return 'dialog'
    typed, below = box
    if typed:
        return 'typed'
    if any(AGENT.search(line) for line in below):
        return 'agents'
    if any(SHELLS.search(line) for line in below):
        return 'shells'
    if any(BACKGROUND.search(line) for line in below):
        return 'background'
    return None


def session_blocker(info, pane, force=False):
    """Why the session record says not to switch now, or None. force: only a Claude in a turn or at a
    permission prompt is busy (a status such as shell, kept by a background job, is not)."""
    if not info or not info.get('sessionId'):
        return 'nosession'
    t = info.get('tmux')
    if t and pane and str(t).rsplit('.', 1)[-1] != pane:
        return 'otherpane'  # the record says it runs in another pane
    if (info.get('status') in WORKING) if force else (info.get('status') != 'idle'):
        return 'busy'
    return None


def quote(arg):
    return arg if re.fullmatch(r'[\w@%+=:,./-]+', arg) else "'" + arg.replace("'", "'\\''") + "'"


def resume_args(argv, session_id):
    """claude <argv[1:]> with its session-picking arguments replaced by --resume <id> (none without an id: a fresh
    start, for a Claude that has no conversation yet). A bare word stays only as
    the value of an option that takes one (--model opus, --add-dir a b); every other one (an initial prompt,
    claude "fix X") goes, so nothing is sent again."""
    keep, takes, i, args = [], 0, 0, argv[1:]
    while i < len(args):
        arg = args[i]
        i += 1
        if arg == '--':
            break  # only prompts follow
        if not arg.startswith('-') or arg == '-':
            if takes:
                keep.append(arg)
                takes = takes - 1 if takes > 0 else takes
            continue
        name = arg.split('=', 1)[0]
        takes = 0
        if name in RESUME_FLAGS:
            continue
        if name in RESUME_ARG_FLAGS:
            if '=' not in arg and i < len(args) and not args[i].startswith('-'):
                i += 1  # its value
            continue
        keep.append(arg)
        if '=' not in arg:
            takes = 1 if name in VALUE else -1 if name in VARIADIC else 0
    return ['claude', *keep, '--resume', session_id] if session_id else ['claude', *keep]


def command_line(env, args):
    return env + ' '.join(quote(a) for a in args)


def env_for(folder_path):
    """The prefix that starts claude on the folder: none set for ~/.claude (also unset when the shell exports one)."""
    if os.path.realpath(folder_path) == os.path.realpath(os.path.join(HOME, '.claude')):
        return 'env -u CLAUDE_CONFIG_DIR '
    real = os.path.realpath(folder_path)
    if os.path.dirname(real) == os.path.realpath(HOME):
        return 'CLAUDE_CONFIG_DIR="$HOME/%s" ' % os.path.basename(real)
    return 'CLAUDE_CONFIG_DIR=%s ' % quote(folder_path)


def copy_blocker(src, dst):
    """'diverged' when dst holds this session's transcript and it is longer than src or not a byte prefix of it."""
    if not os.path.exists(dst):
        return None
    n = os.path.getsize(dst)
    if n > os.path.getsize(src):
        return 'diverged'
    with open(src, 'rb') as a, open(dst, 'rb') as b:
        while n > 0:
            x, y = a.read(min(n, 1 << 20)), b.read(min(n, 1 << 20))
            if x != y or not x:
                return 'diverged'
            n -= len(x)
    return None


def copy_file(src, dst):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = dst + '.wa-tmp'
    try:
        shutil.copy2(src, tmp)
        os.replace(tmp, dst)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def merge_dir(src, dst):
    """Every file of src into dst that dst lacks or has older; nothing in dst is removed or made older."""
    for root, dirs, files in os.walk(src):
        rel = os.path.relpath(root, src)
        for f in files:
            s, d = os.path.join(root, f), os.path.normpath(os.path.join(dst, rel, f))
            if os.path.islink(s):
                continue
            if not os.path.exists(d) or os.path.getmtime(s) > os.path.getmtime(d):
                copy_file(s, d)


def session_state(folder, sid):
    """The session's state outside its transcript, as relative paths: file-history/<id>, session-env/<id>,
    tasks/session-<first 8>."""
    return [p for p in ('file-history/' + sid, 'session-env/' + sid, 'tasks/session-' + sid[:8]) if os.path.isdir(os.path.join(folder, p))]


def copy_session(src, dst_folder, cur, sid):
    """The transcript (byte prefix rule checked by the caller), its <id>/ folder and the session's state."""
    dst = os.path.join(dst_folder, 'projects', os.path.basename(os.path.dirname(src)), sid + '.jsonl')
    copy_file(src, dst)
    if os.path.isdir(src[:-len('.jsonl')]):
        merge_dir(src[:-len('.jsonl')], dst[:-len('.jsonl')])
    for rel in session_state(cur, sid):
        merge_dir(os.path.join(cur, rel), os.path.join(dst_folder, rel))


def find_transcript(folder, sid):
    """<folder>/projects/<slug>/<sid>.jsonl (the slug as Claude Code made it), or None."""
    base = os.path.join(folder, 'projects')
    try:
        slugs = sorted(os.listdir(base))
    except OSError:
        return None
    for slug in slugs:
        f = os.path.join(base, slug, sid + '.jsonl')
        if os.path.isfile(f):
            return f
    return None


def say(*parts):
    print('\t'.join(['WA_SWITCH'] + [str(x).replace('\t', ' ').replace('\n', ' ') for x in parts]))
    sys.stdout.flush()


def main(target, folder, mode, kind='claude'):
    codex = kind == 'codex'
    code, out = tmux('display', '-p', '-t', target, '#{pane_id}\t#{pane_pid}\t#{pane_current_command}\t#{pane_in_mode}')
    if code or out.count('\t') != 3:
        return say('err', 'nopane')
    pane, shell, command, in_mode = out.rstrip('\n').split('\t')  # pane: %N, used for everything from here
    if command != 'claude':
        return say('err', 'noclaude')
    pid, why = pick_claude(int(shell))
    if not pid:
        return say('err', why)
    cur = proc_env(pid, 'CLAUDE_CONFIG_DIR') or os.path.join(HOME, '.claude')
    if is_ai_flow_config(cur, 'claude', HOME):
        return say('err', 'ai_flow')
    dst = os.path.join(HOME, folder) if folder else os.path.join(HOME, '.codex' if codex else '.claude')
    real = os.path.realpath(cur)
    say('current', os.path.basename(real) if os.path.dirname(real) == os.path.realpath(HOME) else '')
    if not codex and real == os.path.realpath(dst):
        return say('err', 'same')
    record = os.path.join(cur, 'sessions', '%d.json' % pid)

    def info():
        try:
            return json.load(open(record))
        except (OSError, ValueError):
            return None

    def capture():
        c, text = tmux('capture-pane', '-p', '-e', '-t', pane)
        return None if c else text

    def blocker():
        """(reason that refuses, reason only a forced switch passes over (SOFT), record)."""
        i = info()
        why = session_blocker(i, pane)
        if why and why != 'busy':
            return why, None, i
        soft = why
        if tmux('display', '-p', '-t', pane, '#{pane_in_mode}')[1].strip() == '1':
            return 'copymode', None, i
        text = capture()
        if text is None:
            return 'nopane', None, i
        why = screen_blocker(text)
        if why == 'typed':
            return why, None, i
        return None, soft or why, i

    def settle():
        """Forced: Escape while Claude answers or shows a menu (never at an empty idle box: twice there opens
        its rewind menu), until its box is empty and it is not in a turn. None, or why it could not."""
        why, sent = None, False
        for n in range(11):
            i = info()
            why = session_blocker(i, pane, True)
            if not why:
                text = capture()
                if text is None:
                    return 'nopane'
                box = input_box(text)
                why = 'dialog' if box is None else 'typed' if box[0] else None
            if why not in ('busy', 'dialog') or n == 10:
                break
            tmux('send-keys', '-t', pane, 'Escape')
            sent = True
            time.sleep(1.5)
        if why == 'typed' and sent:
            return 'interrupted'  # stopped, but Claude put text back in its box
        return 'nointerrupt' if why in ('busy', 'dialog') else why

    why, soft, i = blocker()
    force = mode == 'force'
    codex_exe = codex_env = None
    if codex and not why:
        codex_exe, path = codex_bin()
        codex_env = dict(os.environ, CODEX_HOME=dst, PATH=path)
        why = 'nocodex' if not codex_exe else None if codex_logged_in(codex_exe, codex_env) else 'nocodexlogin'
    if not codex and not why and not os.path.isfile(os.path.join(dst, '.credentials.json')):
        why = 'nologin'
    sid = i['sessionId'] if i else ''
    src = find_transcript(cur, sid) if not why else None
    if not why and not src:
        why = 'notranscript'
    # fresh: the user agreed to start over on the target because no conversation record was found. Only that
    # reason may be passed over; a record that appeared meanwhile means there is a conversation to carry now.
    fresh = mode == 'fresh'
    if soft and (why == 'notranscript' or fresh):
        why = soft  # no conversation to carry while it works: wait (a fresh start does not stop it)
    if fresh:
        if not why:
            return say('err', 'hastranscript')
        if why != 'notranscript':
            return say('err', why)
        why = None
    target_copy = os.path.join(dst, 'projects', os.path.basename(os.path.dirname(src)), sid + '.jsonl') if src and not codex else None
    if not why and not fresh and not codex:
        why = copy_blocker(src, target_copy)
    if why:
        return say('err', why)
    if soft and not force:
        return say('err', soft, 'force')  # a forced switch may stop it
    if mode == 'check':
        return say('ok', 'check')
    stopping = bool(soft)  # force, and there was work to stop (otherwise a plain switch)
    if stopping:
        why = settle()
        if why:
            return say('err', why)
    try:
        born = open('/proc/%d/stat' % pid).read().rsplit(')', 1)[1].split()[19]
    except (OSError, IndexError):
        born = None
    try:
        argv = [a.decode('utf-8', 'replace') for a in open('/proc/%d/cmdline' % pid, 'rb').read().split(b'\0') if a]
    except OSError:
        argv = ['claude']
    args = resume_args(argv, None if fresh else sid)
    back = command_line(env_for(cur), args)  # the same account again, should the copy fail
    line = command_line(env_for(dst), args)
    try:
        cwd = os.readlink('/proc/%d/cwd' % pid)
    except OSError:
        cwd = (i or {}).get('cwd') or HOME

    # /exit typed, then read back before Enter: only an idle Claude whose input line is exactly that goes.
    # A slow redraw gets a few looks (about 1.5 s) before it counts as not shown.
    tmux('send-keys', '-t', pane, '-l', '/exit')
    for _ in range(4):
        time.sleep(0.4)
        c, text = tmux('capture-pane', '-p', '-e', '-t', pane)
        box = input_box(text) if not c else None
        i = info()
        if session_blocker(i, pane, stopping) or (box and box[0] == '/exit'):
            break
    why = session_blocker(i, pane, stopping) or (None if box and box[0] == '/exit' else 'exitline')
    if why:
        if box and box[0].endswith('/exit'):
            tmux('send-keys', '-t', pane, 'End')  # the cursor to the end first, then only what was typed here
            tmux('send-keys', '-t', pane, *(['BSpace'] * 5))
        return say('err', why)
    tmux('send-keys', '-t', pane, 'Enter')
    gone = lambda: not os.path.exists('/proc/%d' % pid)
    if not wait(gone, 15) and stopping:
        try:  # the same process still (its start time), told to end the way a terminal close would
            if open('/proc/%d/stat' % pid).read().rsplit(')', 1)[1].split()[19] == born:
                os.kill(pid, 15)
        except (OSError, IndexError):
            pass
    if not wait(gone, 10 if stopping else 0):
        return say('err', 'noexit')
    # Claude wrote its last lines on the way out: the copy is made now, still under the prefix rule.
    # Any failure here still ends in the relaunch below (on the original account): nothing is lost.
    try:
        if codex:
            copy_error = None
            thread = None if fresh else codex_import(codex_exe, codex_env, src, cwd)
            # The binary found (as for the login check and the import): the pane's shell may not have it on PATH.
            run_args = ([codex_exe, 'resume'] + CODEX_COMMAND[1:] + ['--cd', cwd, thread] + ([CODEX_CONTINUE] if stopping else [])
                        if thread else [codex_exe] + CODEX_COMMAND[1:] + ['--cd', cwd])
            line = command_line(codex_prefix(dst), run_args)
        else:
            copy_error = None if fresh else copy_blocker(src, target_copy)
            if not fresh and not copy_error:
                copy_session(src, dst, cur, sid)
    except Exception as e:
        copy_error = '%s: %s: %s' % ('importfailed' if codex else 'copyfailed', type(e).__name__, e)
    shell_back = wait(lambda: tmux('display', '-p', '-t', pane, '#{pane_current_command}')[1].strip() in SHELLS_OK, 8)
    run = line if not copy_error else back
    if not shell_back:
        return say('err', 'noshell', run, copy_error or '')
    time.sleep(0.3)
    tmux('send-keys', '-t', pane, '-l', run)
    tmux('send-keys', '-t', pane, 'Enter')
    say('typed', run)
    if codex and not copy_error:  # the codex launcher may show as node: anything but the shell has started
        at_shell = lambda: tmux('display', '-p', '-t', pane, '#{pane_current_command}')[1].strip() in SHELLS_OK
        started = wait(lambda: not at_shell(), 12)
        time.sleep(2)
        if started and at_shell():  # Codex ended right away (a bad thread or setting): Claude comes back as it was
            tmux('send-keys', '-t', pane, '-l', back)
            tmux('send-keys', '-t', pane, 'Enter')
            return say('err', 'codexexit')
        return say('ok', 'started' if started else 'timeout')
    started = wait(lambda: tmux('display', '-p', '-t', pane, '#{pane_current_command}')[1].strip() == 'claude', 12)
    if copy_error:
        return say('err', 'codexkept' if codex else 'kept', copy_error)
    if stopping and started:
        try:
            said = nudge(dst, int(shell), pane)
        except Exception:  # the switch is done: only the go-on message is missing
            said = 'nudgeline'
        say('nudge', said)
    say('ok', 'started' if started else 'timeout')


def nudge(folder, shell, pane):
    """The restarted Claude (on folder) is told to go on: CONTINUE typed once its record says it is not in a
    turn and its box is empty, read back, then Enter. 'sent', or why not (nothing is left in the box then)."""
    def ready():
        pid, _ = pick_claude(shell)
        if not pid:
            return False
        try:
            i = json.load(open(os.path.join(folder, 'sessions', '%d.json' % pid)))
        except (OSError, ValueError):
            return False
        c, text = tmux('capture-pane', '-p', '-e', '-t', pane)
        box = input_box(text) if not c else None
        return i.get('status') not in WORKING and box is not None and box[0] == ''
    if not wait(ready, 40):
        return 'noprompt'
    time.sleep(1)  # the resumed conversation draws once more
    tmux('send-keys', '-t', pane, '-l', CONTINUE)
    box = None
    for _ in range(4):
        time.sleep(0.4)
        c, text = tmux('capture-pane', '-p', '-e', '-t', pane)
        box = input_box(text) if not c else None
        if box and box[0] == CONTINUE:
            break
    if not box or box[0] != CONTINUE:
        if box and box[0].endswith(CONTINUE):
            tmux('send-keys', '-t', pane, 'End')
            tmux('send-keys', '-t', pane, *(['BSpace'] * len(CONTINUE)))
        return 'nudgeline'
    tmux('send-keys', '-t', pane, 'Enter')
    return 'sent'


if __name__ == '__main__':
    try:
        main(sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] if len(sys.argv) > 4 else 'claude')
    except Exception as e:
        say('err', 'failed', type(e).__name__ + ': ' + str(e))
`;

// The script for window `window` of session `session`; folder: the target config folder ('.claude-2'), empty
// for ~/.claude. mode 'check' only answers whether it could switch now (and the current folder); 'switch'
// does it; 'fresh' does it without a conversation to carry, only when the one reason was notranscript; 'force'
// does it also when Claude is at work (a refusal with force set), stopping it first and telling it to go on
// afterwards. Prints WA_SWITCH<TAB>... lines (parse). Always exits 0: the reasons are in the output.
// pane: one pane of that window by its id ('%12', the phone's choice among the window's Claudes; the caller checks it
// is one), else the window's active pane. kind 'codex': folder is a Codex folder ('.codex', '.codex-2') and the
// conversation moves to Codex instead (imported, then resumed there; force sends CODEX_CONTINUE as its first prompt).
function switchScript(session, window, folder, mode, pane = null, kind = 'claude') {
  let target = remote.checkTarget(session, window);
  if (pane != null) {
    if (!/^%\d+$/.test(String(pane))) throw new Error('pane must be a tmux pane id');
    target = String(pane);
  }
  if (kind === 'codex') {
    if (!/^\.codex(-[A-Za-z0-9._-]{1,40})?$/.test(folder || '')) throw new Error('config folder is not a Codex folder under the home');
  } else if (kind !== 'claude') throw new Error('unknown agent kind');
  else if (folder && (!remote.isConfigDir(folder) || folder === remote.DEFAULT_DIRS.claude)) throw new Error('config folder is not a folder name under the home');
  if (!['check', 'switch', 'fresh', 'force'].includes(mode)) throw new Error('unknown mode');
  return `(command -v python3 >/dev/null 2>&1 || { printf 'WA_SWITCH\\terr\\tnopython\\n'; exit 0; }\n` +
    `python3 - '${target}' '${folder || ''}' '${mode}' '${kind}' <<'WA_PY'\n${PY}\nWA_PY\nexit 0)\n`;
}

const REASONS = {
  nopane: '그 창을 찾지 못했습니다.',
  noclaude: '이 창에서 Claude가 실행 중이 아닙니다.',
  ai_flow: 'AI Flow Code Agent는 구독 계정으로 전환할 수 없습니다.',
  same: '이 창은 이미 그 계정으로 실행 중입니다.',
  nosession: 'Claude의 세션 기록(sessions/<pid>.json)이 없어 바꾸지 않았습니다.',
  busy: 'Claude가 작업 중입니다. 응답이 끝난 뒤 다시 하세요.',
  copymode: '창이 복사 모드입니다. q로 나온 뒤 다시 하세요.',
  dialog: 'Claude에 열린 대화 상자나 선택 화면이 있습니다. 닫은 뒤 다시 하세요.',
  typed: '입력창에 보내지 않은 글이 있습니다. 보내거나 지운 뒤 다시 하세요.',
  agents: '백그라운드 agent나 팀이 실행 중입니다. 끝난 뒤 다시 하세요.',
  shells: '백그라운드 셸이 실행 중입니다. 끝난 뒤 다시 하세요.',
  background: '백그라운드 작업(모니터, 워크플로, 클라우드 세션, MCP 작업 등)이 있습니다. 끝난 뒤 다시 하세요.',
  otherpane: 'Claude의 세션 기록이 다른 창을 가리켜 바꾸지 않았습니다.',
  ambiguous: '이 창에 Claude가 둘 이상 떠 있어 어느 것을 바꿀지 알 수 없습니다.',
  exitline: '/exit 입력이 입력창에 그대로 보이지 않아 Enter를 누르지 않았습니다. 입력창을 확인하세요.',
  kept: '대화 사본을 대상 계정에 만들지 못해 원래 계정으로 다시 시작했습니다.',
  nologin: '바꿀 계정이 로그인되어 있지 않습니다(.credentials.json 없음). 사용량 카드의 재인증으로 먼저 로그인하세요.',
  notranscript: '이 대화의 기록 파일을 찾지 못해 바꾸지 않았습니다.',
  hastranscript: '그사이 대화 기록이 생겼습니다. 계정 카드를 다시 누르면 대화를 이어서 바꿉니다.',
  diverged: '대상 계정에 더 긴 대화 사본이 있어 바꾸지 않았습니다.',
  noexit: 'Claude가 /exit 뒤 15초 안에 끝나지 않았습니다.',
  interrupted: 'Claude의 응답은 멈췄지만 입력창에 보내지 않은 글이 돌아와 바꾸지 않았습니다. 글을 보내거나 지운 뒤 다시 하세요.',
  nointerrupt: 'Esc를 보내도 Claude가 응답을 멈추거나 선택 화면을 닫지 않아 바꾸지 않았습니다. 창을 확인하세요.',
  noshell: 'Claude는 끝났지만 셸 프롬프트가 돌아오지 않았습니다.',
  nopython: '서버에 python3가 없습니다.',
  failed: '바꾸는 중 오류가 났습니다.',
  nocodex: '작업 서버에서 Codex를 찾지 못했습니다. Codex를 먼저 설치하세요.',
  nocodexlogin: '이 Codex 계정은 로그인되어 있지 않습니다. 사용량 카드를 오른쪽 클릭해 먼저 로그인하세요.',
  codexkept: 'Codex로 대화를 가져오지 못해 Claude를 원래 계정으로 다시 시작했습니다.',
  codexexit: 'Codex가 시작하자마자 끝나 Claude를 원래 계정으로 다시 시작했습니다. 창에 남은 Codex 오류를 확인하세요.',
};

const NUDGE = {
  noprompt: '다시 시작한 Claude의 입력창이 40초 안에 준비되지 않아 이어서 진행하라는 말을 보내지 못했습니다.',
  nudgeline: '이어서 진행하라는 말이 입력창에 그대로 보이지 않아 Enter를 누르지 않았습니다.',
};

// -> { ok, current, reason, message, line, started, force, nudge }. current: the folder the window's Claude uses
// ('.claude', '.claude-2'; '' outside the home). line: the command typed for the restart. force: the refusal is
// work a forced switch would stop. nudge: after a forced switch, 'sent' or why the go-on message was not sent
// (nudgeMessage says it).
function parse(out) {
  const res = { ok: false, current: null, reason: null, message: null, line: null, started: false, force: false, nudge: null };
  for (const raw of String(out).split('\n')) {
    const f = raw.replace(/\r$/, '').split('\t');
    if (f[0] !== 'WA_SWITCH') continue;
    if (f[1] === 'current') res.current = f[2] || '';
    else if (f[1] === 'typed') res.line = f.slice(2).join('\t');
    else if (f[1] === 'ok') { res.ok = true; res.started = f[2] === 'started'; }
    else if (f[1] === 'nudge') { res.nudge = f[2] || 'failed'; if (res.nudge !== 'sent') res.nudgeMessage = NUDGE[res.nudge] || NUDGE.nudgeline; }
    else if (f[1] === 'err') {
      res.reason = f[2] || 'failed';
      res.message = REASONS[res.reason] || REASONS.failed;
      res.force = f[3] === 'force';
      if (res.reason === 'noshell' && f[3]) {
        res.line = f[3];
        res.message += ' 직접 입력하세요: ' + f[3];
        if (f[4]) res.message += ` (대화 사본을 만들지 못해 원래 계정 명령입니다: ${f[4]})`;
      }
      if ((res.reason === 'failed' || res.reason === 'kept' || res.reason === 'codexkept') && f[3]) res.message += ' (' + (f[3] === 'diverged' ? '대상 계정에 더 긴 대화 사본이 생김' : f[3]) + ')';
    }
  }
  if (!res.ok && !res.reason) { res.reason = 'failed'; res.message = REASONS.failed; }
  return res;
}

module.exports = { PY, PANE_PY, switchScript, parse, REASONS, CODEX_CONTINUE_TEXT };
