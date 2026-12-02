// 비서, step 2 (the hands): the only two things the assistant does, run on the work server as the user over an ssh of
// their own. The assistant never does the work itself: it gives it to an agent.
//   dispatch: a new tmux window ("assist") in a project's folder, starting Claude or Codex with an instruction;
//   send:     an instruction typed into the input box of a Claude already running in a pane;
//   choose:   (the phone) an option of the choice menu open in a Claude pane, by its number and label.
// The guards live here, in the code that acts, not in the page or in whatever proposes the action:
//   - mode 'auto' (the assistant acting on its own, step 3): an instruction about deploying, production,
//     main/release merges, sudo, docker, force pushes, hard resets or rm -rf is refused (BLOCK), and a dispatched one
//     carries FOOTER. What the person sends or picks themselves (mode 'manual': the 비서 page, the phone) is their own
//     approval and is not held back by it (user, 2026-12-02: the phone must be able to answer "dev 배포" too);
//   - send: only to a Claude with an empty input box on screen (no menu, no dialog, nothing typed), not in copy
//     mode; mode 'auto' only while it is idle (its session record), while the person's own text also goes to a Claude
//     still working, which queues it (user, 2026-12-02); mode 'auto' (step 3) also waits while a client showing that window
//     had a key within QUIET_S; what was typed is read back from the screen before Enter, or taken out again;
//   - dispatch: in a folder under the home, at most MAX_ASSIST_WINDOWS assist windows open at a time;
//   - choose: a single-select menu that is still the one the phone showed (title, question, every option label), an
//     option that does not open a text box; in mode 'auto' also no option granting more than this call (don't ask
//     again, this session, auto mode …) and nothing from Claude's last line above the menu to its footer matching
//     BLOCK, as shown or with wrapped lines joined; the menu read again right before each key.
// Every request, done or refused, is a line of ~/.work-all/assistant/actions.jsonl (0600). The request travels in
// the script's text (base64), not on ssh's or python's command line. A dispatched instruction does end up on the
// agent's own command line (claude "<instruction>"), which other accounts of the server can read in ps while it
// runs: the instructions are about the user's git work, and the page says so.
'use strict';

const remote = require('./remote');
const { PANE_PY } = require('./switch');

const MAX_TEXT = 1500; // dispatch: the instruction goes in as an argument
const MAX_SEND = 400; // send: typed, then read back from the screen, which a long text would scroll past
const KINDS = ['claude', 'codex'];

const PY = String.raw`
import base64, json, os, re, subprocess, sys, time, unicodedata

HOME = os.path.expanduser('~')
OUT = os.path.join(HOME, '.work-all', 'assistant')
AGENT = json.loads(AGENT_JSON)
MAX_TEXT = MAX_TEXT_N
MAX_SEND = MAX_SEND_N
LOG_MAX = 1 << 20
MAX_ASSIST_WINDOWS = 3
QUIET_S = 180
# Word edges are ASCII ones: Hangul counts as a word character for \b, so "main에" or "sudo로" would slip through.
# The text is NFKC-normalised first (full-width letters). False refusals ("배포하지 마세요") are accepted: the user
# can always type into the agent directly.
A, Z = r'(?<![A-Za-z0-9_])', r'(?![A-Za-z0-9_])'
BRANCH = r'(main|master)'
BLOCK = re.compile(r'배포|deploy|디플로이|릴리스|릴리즈|release|운영|프로덕션|' + A + r'prod(uction)?' + Z + r'|' + A + r'sudo' + Z + r'|docker|도커|'
                   r'rm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r\s+-f|-f\s+-r)|--force|' + A + r'-f' + Z + r'|reset\s+--hard|'
                   r'[+:]' + BRANCH + Z + r'|refs/heads/' + BRANCH + Z + r'|' + A + BRANCH + Z + r'.{0,20}(머지|병합|merge|push|푸시)|(머지|병합|merge|push|푸시).{0,20}' + A + BRANCH + Z, re.I)
# What Claude Code reads as something else than an instruction at the start of its box: a slash command, a shell
# command (!), a memory note (#), the help (?), a background command (&).
LEADING = ('/', '!', '#', '?', '&')
FOOTER = '\n\n(비서가 맡긴 일입니다. 배포, main·release 브랜치 머지, sudo, docker 명령은 하지 말고, 필요하면 보고만 해 주세요.)'
${PANE_PY}

def clean(text, lines=False):
    # Control and format characters out (a zero-width space cannot split "deploy"); line breaks kept for a dispatched
    # instruction only (lines), a typed one is one line.
    t = unicodedata.normalize('NFKC', str(text))
    keep = '\n' if lines else ''
    t = ''.join(c if c in keep else ' ' if c in '\r\n\t' else c for c in t if c in '\r\n\t' or unicodedata.category(c)[0] != 'C')
    t = re.sub(r'[ ]{2,}', ' ', t)
    return re.sub(r'\n{3,}', '\n\n', '\n'.join(x.strip() for x in t.split('\n'))).strip()


def text_blocker(text, limit=None, auto=True):
    if not text:
        return 'empty'
    if len(text) > (limit or MAX_TEXT):
        return 'long'
    if text.startswith(LEADING):
        return 'leading'
    if auto and BLOCK.search(text):
        return 'blocked'
    return None


def log(entry):
    try:
        os.makedirs(OUT, mode=0o700, exist_ok=True)
        path = os.path.join(OUT, 'actions.jsonl')
        if os.path.exists(path) and os.path.getsize(path) > LOG_MAX:  # the newer half kept
            with open(path, 'rb') as f:
                f.seek(-(LOG_MAX // 2), 2)
                tail = f.read().split(b'\n', 1)[-1]
            with open(path, 'wb') as f:
                f.write(tail)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, 'a') as f:
            f.write(json.dumps(entry, ensure_ascii=True) + '\n')
    except Exception:
        pass


def norm(s):
    return re.sub(r'\s+', '', s.replace(' ', ' '))


def box_all(text):
    """Everything in Claude's input box on a captured screen (one line or several), or None without a box."""
    raw = text.rstrip('\n').split('\n')
    lines = [SGR.sub('', line) for line in raw]
    for i in range(len(lines) - 1, 0, -1):
        if lines[i].startswith('❯') and RULE.match(lines[i - 1]):
            break
    else:
        return None
    for j in range(i + 1, len(lines)):
        if RULE.match(lines[j]):
            return ''.join(SGR.sub('', DIM.sub('', raw[k])) for k in range(i, j))[1:]
    return None


def send(req):
    pane, mode = req.get('pane', ''), req.get('mode')
    if not re.fullmatch(r'%\d+', pane):
        return 'badrequest', {}
    code, out = tmux('display', '-p', '-t', pane, '#{pane_id}\t#{pane_pid}\t#{pane_current_command}\t#{pane_in_mode}\t#{window_id}\t#{synchronize-panes}')
    if code or out.count('\t') != 5:
        return 'nopane', {}
    _, shell, command, in_mode, window, sync = out.rstrip('\n').split('\t')
    if sync == '1':
        return 'sync', {}  # every key would go to each pane of the window too, none of them checked
    if command != 'claude':
        return 'noclaude', {}
    pid, why = pick_claude(int(shell))
    if not pid:
        return why, {}
    record = os.path.join(proc_env(pid, 'CLAUDE_CONFIG_DIR') or os.path.join(HOME, '.claude'), 'sessions', '%d.json' % pid)

    def status():
        try:
            return json.load(open(record)).get('status')
        except (OSError, ValueError, AttributeError):
            return None
    st = status()
    if st is None:
        return 'nosession', {}
    if st != 'idle' and mode == 'auto':
        return 'busy', {}
    if in_mode == '1':
        return 'copymode', {}
    c, screen = tmux('capture-pane', '-p', '-e', '-t', pane)
    box = input_box(screen) if not c else None
    if box is None:
        return 'dialog', {}
    if box[0]:
        return 'typed', {}
    if mode == 'auto':
        c, clients = tmux('list-clients', '-F', '#{client_activity}\t#{window_id}')
        if c:
            return 'recent', {}  # cannot tell: wait
        now = time.time()
        for line in clients.split('\n'):
            p = line.split('\t')
            if len(p) == 2 and p[1] == window and p[0].isdigit() and now - int(p[0]) < QUIET_S:
                return 'recent', {}
    text = req['text']

    def shown():
        c, screen = tmux('capture-pane', '-p', '-e', '-t', pane)
        return box_all(screen) if not c else None

    def erase():
        # The box was empty before typing: backspaces past the text do nothing, so any mismatch is taken out whole.
        tmux('send-keys', '-t', pane, 'End')
        tmux('send-keys', '-t', pane, *(['BSpace'] * (len(text) + 2)))

    # '--': a text starting with '-' is not an option of send-keys; a final ';' is a tmux command separator, doubled.
    tmux('send-keys', '-t', pane, '-l', '--', text + (';' if text.endswith(';') else ''))
    seen = None
    for _ in range(6):
        time.sleep(0.4)
        seen = shown()
        if seen is not None and norm(seen) == norm(text):
            break
    if seen is None or norm(seen) != norm(text):
        erase()
        return 'unverified', {}
    tmux('send-keys', '-t', pane, 'Enter')
    if st == 'idle':
        started = wait(lambda: status() not in ('idle', None), 6)
    else:  # already working (or the record lags): taken when the box let go of the text (Claude queues it)
        started = wait(lambda: (lambda a: a is not None and norm(a) != norm(text))(shown()), 6)
    if not started:
        after = shown()
        if after is not None and norm(after) == norm(text):  # Enter did not submit it (a popup took it)
            erase()
            return 'notsent', {}
    return None, {'started': started}


# A Claude Code choice menu at the end of a captured screen (capture-pane -p -J): the same reading as lib/phone.js
# menuOf, which the phone's buttons come from (test/menu-fixtures.js keeps the two in step), plus the option the cursor
# (❯) is on and, for the guards, everything from the last message or tool line of Claude above the block (a line
# starting with ●) to the footer ('guard'; None when no such line is in the capture: the block may run past it). Not
# from the block's own rule: a rule can also be part of the command or plan it asks about.
MENU_FOOT = re.compile(r'Enter to select|^\s*Esc to cancel')
MENU_OPT = re.compile(r'^\s{0,4}(?:❯\s*)?(\d{1,2})\.\s+(.*)$')
MENU_TYPING = re.compile(r'^(Type something[.…]?|Chat about this|Other)$')
MENU_BOX = re.compile(r'^(\[[ x×✔]\]|[☐☒✔◻◼])\s')
MENU_RULE = re.compile(r'^\s*[─━]{10,}\s*$')
# Options that grant more than this one call: the same list as lib/phone.js MENU_PERSIST.
MENU_PERSIST = re.compile(r"don['’]?t ask|always allow|allow all|auto-accept|bypass|this session|keep allowing|remember|auto mode|"
                          r"no further prompts|and allow|from this project|unattended|default permission", re.I)
MENU_ABOVE = 40


def parse_menu(text):
    lines = [l.rstrip() for l in str(text or '').split('\n')]
    while lines and not lines[-1]:
        lines.pop()
    foot, seen = -1, 0
    for i in range(len(lines) - 1, -1, -1):
        if not lines[i]:
            continue
        seen += 1
        if MENU_FOOT.search(lines[i]):
            foot = i
            break
        if seen >= 4:
            break
    if foot < 0:
        return None
    at, want, gap = [], None, 0
    i = foot - 1
    while i >= 0 and want != 0:
        m = MENU_OPT.match(lines[i])
        if not m:
            gap += 1
            if gap > 8:
                return None
        else:
            n = int(m.group(1))
            if want is not None and n != want:
                return None
            at.insert(0, i)
            want, gap = n - 1, 0
        i -= 1
    if want != 0:
        return None
    start = next((i for i in range(at[0] - 1, max(0, at[0] - MENU_ABOVE) - 1, -1) if MENU_RULE.match(lines[i])), -1)
    if start < 0:
        return None
    options, cursor = [], None
    for k, i in enumerate(at):
        label = MENU_OPT.match(lines[i]).group(2).strip()
        end = at[k + 1] if k + 1 < len(at) else foot
        hint = ' '.join(l.strip() for l in lines[i + 1:end] if re.match(r'\s', l) and l.strip() and not MENU_RULE.match(l))
        o = {'n': k + 1, 'label': label, 'hint': hint}
        if MENU_TYPING.match(MENU_BOX.sub('', label)):
            o['typing'] = True
        elif MENU_PERSIST.search(label + ' ' + hint):  # a long label wraps onto the hint line
            o['pc'] = True
        options.append(o)
        if lines[i].lstrip().startswith('❯'):
            cursor = k + 1
    head = [l for l in lines[start + 1:at[0]] if l.strip()]
    title = ''
    if head:
        title = re.sub(r'^[☐☒✔□■]\s*', '', re.sub(r'[\s→]+$', '', re.sub(r'^[←\s]+', '', head[0].strip())))
    question, bar = '', False
    for l in head[1:]:
        is_bar = bool(re.match(r'\s*│', l))
        s = re.sub(r'^\s*│', '', l).strip()
        question += ((' ' if is_bar and bar else '\n') + s) if question else s
        bar = is_bar
    multi = any(MENU_BOX.match(o['label']) or MENU_BOX.sub('', o['label']) == 'Type something' for o in options) or \
        any(re.search(r'Select all that apply|to toggle', l) for l in lines[start:foot + 1])
    header = next((i for i in range(start - 1, -1, -1) if lines[i].startswith('●')), -1)
    return {'title': title, 'question': question, 'options': options, 'multi': multi, 'start': start, 'cursor': cursor,
            'guard': '\n'.join(lines[header:foot + 1]) if header >= 0 else None}


def menu_blocked(guard):
    # Claude Code breaks a long token (a URL, an env assignment) over lines itself, which -J does not join: checked as
    # shown and once more with every line break and the indentation or border after it taken out.
    return bool(BLOCK.search(clean(guard)) or BLOCK.search(clean(re.sub(r'\n[\s│]*', '', guard))))


def choose(req):
    """Answers the choice menu open in a Claude pane with option n, while it is still the menu the phone showed: the
    same title, question and option labels in order (req title, question, labels)."""
    pane, n, label = req.get('pane', ''), req.get('n'), req.get('label')
    title, question, labels = req.get('title'), req.get('question'), req.get('labels')
    if not re.fullmatch(r'%\d+', pane) or type(n) is not int or not 1 <= n <= 9 or not isinstance(label, str) or not label or len(label) > 200 \
            or not isinstance(title, str) or len(title) > 200 or not isinstance(question, str) or len(question) > 2000 \
            or not isinstance(labels, list) or not 1 <= len(labels) <= 9 or not all(isinstance(x, str) and len(x) <= 200 for x in labels):
        return 'badrequest', {}
    code, out = tmux('display', '-p', '-t', pane, '#{pane_id}\t#{pane_pid}\t#{pane_current_command}\t#{pane_in_mode}\t#{window_id}\t#{synchronize-panes}')
    if code or out.count('\t') != 5:
        return 'nopane', {}
    _, shell, command, in_mode, window, sync = out.rstrip('\n').split('\t')
    if sync == '1':
        return 'sync', {}
    if command != 'claude':
        return 'noclaude', {}
    pid, why = pick_claude(int(shell))
    if not pid:
        return why, {}
    if in_mode == '1':
        return 'copymode', {}

    def menu():  # False: the pane could not be read
        c, screen = tmux('capture-pane', '-p', '-J', '-t', pane, '-S', '-80')
        return parse_menu(screen) if not c else False

    def same(a, b):  # an unreadable pane counts as unchanged: never taken for an answer
        return a is False or (a is not None and all(a[k] == b[k] for k in ('title', 'question', 'options', 'multi')))

    def still(cursor):  # read again right before a key: the same menu, its cursor where expected
        x = menu()
        return bool(x) and same(x, m) and x['cursor'] == cursor
    m = menu()
    if not m:
        return 'nomenu', {}
    if m['multi']:
        return 'multi', {}
    opt = next((o for o in m['options'] if o['n'] == n), None)
    if opt is None or opt['label'] != label or m['title'] != title or m['question'] != question or [o['label'] for o in m['options']] != labels:
        return 'changed', {}
    if opt.get('typing'):
        return 'typing', {}
    if req.get('mode') == 'auto':  # the person's own pick is their approval; the assistant's is not
        if opt.get('pc'):
            return 'persist', {}
        if m['guard'] is None:
            return 'toolong', {}
        if menu_blocked(m['guard']):
            return 'blocked', {}
    if not still(m['cursor']):
        return 'changed', {}
    tmux('send-keys', '-t', pane, str(n))
    time.sleep(0.4)
    after = menu()
    if same(after, m):  # the digit only moved the cursor (or nothing yet): Enter, on that option only
        if after is False or after['cursor'] != n:
            return 'notsent', {}
        if still(n):
            tmux('send-keys', '-t', pane, 'Enter')
    # Gone, or the next question of the same menu.
    if not wait(lambda: not same(menu(), m), 3):
        return 'notsent', {}
    c, screen = tmux('capture-pane', '-p', '-e', '-t', pane)
    box = input_box(screen) if not c and parse_menu(SGR.sub('', screen)) is None else None
    if box is not None and box[0] == str(n):  # the menu had gone before the key: it went into the input box
        tmux('send-keys', '-t', pane, 'BSpace')
        return 'notsent', {}
    return None, {}


def dispatch(req):
    session, kind = req.get('session', ''), req.get('kind')
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,80}', session) or not AGENT.get(kind):
        return 'badrequest', {}
    d = os.path.realpath(os.path.expanduser(str(req.get('dir', ''))))
    if not d.startswith(os.path.realpath(HOME) + '/') or not os.path.isdir(d):
        return 'nodir', {}
    c, names = tmux('list-windows', '-a', '-F', '#{window_name}')
    if sum(1 for n in names.split('\n') if n == 'assist') >= MAX_ASSIST_WINDOWS:
        return 'toomany', {}
    cwd = d.replace('#', '##')  # -c is expanded as a tmux format: '#(cmd)' in a folder name would run cmd
    if tmux('has-session', '-t', '=' + session)[0]:
        if tmux('new-session', '-d', '-s', session, '-n', 'shell', '-c', cwd)[0]:
            return 'notmux', {}
    code, out = tmux('new-window', '-d', '-P', '-F', '#{window_index}\t#{pane_id}', '-t', '=' + session + ':', '-n', 'assist', '-c', cwd)
    if code or '\t' not in out:
        return 'nowindow', {}
    # The instruction reaches the agent through a file the shell reads (and removes) when it starts it: nothing of
    # it is typed into the shell. A leading '-' would read as an option of the agent; a space keeps it an argument.
    os.makedirs(os.path.join(OUT, 'prompts'), mode=0o700, exist_ok=True)
    pf = os.path.join(OUT, 'prompts', '%d-%d.txt' % (int(time.time() * 1000), os.getpid()))
    fd = os.open(pf, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write((' ' if req['text'].startswith('-') else '') + req['text'] + (FOOTER if req.get('mode') == 'auto' else ''))
    index, pane = out.strip().split('\t')
    q = "'" + pf.replace("'", "'\\''") + "'"
    line = '%s "$(cat %s; rm -f %s)"' % (AGENT[kind], q, q)
    time.sleep(0.3)
    tmux('send-keys', '-t', pane, '-l', line)
    tmux('send-keys', '-t', pane, 'Enter')
    up = wait(lambda: tmux('display', '-p', '-t', pane, '#{pane_current_command}')[1].strip() not in START_SHELLS, 10)
    return None, {'session': session, 'window': int(index), 'started': up}


START_SHELLS = {'bash', 'sh', 'zsh', 'dash', 'fish', 'ksh', ''}


def main(b64):
    req = json.loads(base64.b64decode(b64).decode('utf-8'))
    verb, mode = req.get('verb'), req.get('mode') if req.get('mode') in ('manual', 'auto') else 'manual'
    req['mode'] = mode
    req['text'] = clean(req.get('text', ''), lines=verb == 'dispatch')
    entry = {'at': int(time.time() * 1000), 'verb': verb, 'mode': mode, 'text': req['text'][:MAX_TEXT],
             'pane': req.get('pane'), 'session': req.get('session'), 'dir': req.get('dir'), 'kind': req.get('kind'),
             'label': str(req.get('label', ''))[:80]}
    if verb == 'choose':  # nothing is typed: the option's label stands for the text
        entry.update({'n': req.get('n'), 'text': str(req.get('label', ''))[:200]})
    why = (None if verb in ('send', 'dispatch', 'choose') else 'badrequest') or \
        (None if verb == 'choose' else text_blocker(req['text'], MAX_SEND if verb == 'send' else MAX_TEXT, mode == 'auto'))
    extra = {}
    if not why:
        try:
            why, extra = {'send': send, 'dispatch': dispatch, 'choose': choose}[verb](req)
        except Exception as e:
            why, extra = 'failed', {'error': type(e).__name__ + ': ' + str(e)[:200]}
    entry.update(extra)
    entry['ok'] = not why
    entry['reason'] = why
    log(entry)
    print('WA_ACT ' + json.dumps(entry, ensure_ascii=True))


if __name__ == '__main__':
    main(REQ)
`;

const SESSION_RE = /^[A-Za-z0-9_-]{1,80}$/; // tmux makes '.' and ':' in a session name '_'

// The script for one request: { verb: 'send', pane, text, mode?, label? }, { verb: 'dispatch', session, dir, kind,
// text, mode?, label? } or { verb: 'choose', pane, n, label, title, question, labels } (the option's label and the
// menu's title, question and every option label, as the phone showed them). Checked here as well, so a malformed one never leaves the PC. Prints one WA_ACT line.
function script(req) {
  const r = { ...req, mode: req.mode === 'auto' ? 'auto' : 'manual', text: String(req.text || '') };
  if (r.verb === 'choose') {
    if (!/^%\d+$/.test(String(r.pane))) throw new Error('pane id must look like %12');
    if (!Number.isInteger(r.n) || r.n < 1 || r.n > 9) throw new Error('option number must be 1 to 9');
    if (typeof r.label !== 'string' || !r.label || r.label.length > 200) throw new Error('bad option label');
    // The menu the phone showed, compared whole on the server.
    if (typeof r.title !== 'string' || r.title.length > 200 || typeof r.question !== 'string' || r.question.length > 2000) throw new Error('bad menu');
    if (!Array.isArray(r.labels) || !r.labels.length || r.labels.length > 9 || !r.labels.every((x) => typeof x === 'string' && x.length <= 200)) throw new Error('bad menu');
  } else if (r.verb === 'send') {
    if (!/^%\d+$/.test(String(r.pane))) throw new Error('pane id must look like %12');
  } else if (r.verb === 'dispatch') {
    if (!SESSION_RE.test(String(r.session))) throw new Error('bad session name');
    if (!KINDS.includes(r.kind)) throw new Error('unknown agent');
    if (typeof r.dir !== 'string' || !r.dir.startsWith('/') || !remote.isSafeName(r.dir)) throw new Error('bad folder');
  } else throw new Error('unknown action');
  if (r.verb !== 'choose' && !r.text.trim()) throw new Error('지시가 비었습니다');
  const limit = r.verb === 'send' ? MAX_SEND : MAX_TEXT;
  if (r.text.length > limit) throw new Error(`지시가 너무 깁니다 (${limit}자까지)`);
  const b64 = Buffer.from(JSON.stringify(r), 'utf8').toString('base64');
  const py = PY.replace('AGENT_JSON', () => JSON.stringify(JSON.stringify(remote.AGENT_COMMANDS)))
    .replace('MAX_TEXT_N', () => String(MAX_TEXT)).replace('MAX_SEND_N', () => String(MAX_SEND)).replace('main(REQ)', () => `main('${b64}')`);
  return `(command -v python3 >/dev/null 2>&1 || { echo 'WA_ACT {"ok":false,"reason":"nopython"}'; exit 0; }\n` +
    `python3 - <<'WA_PY'\n${py}\nWA_PY\nexit 0)\n`;
}

const REASONS = {
  badrequest: '요청을 알아보지 못했습니다',
  empty: '지시가 비었습니다',
  long: `지시가 너무 깁니다 (창에 넣는 지시는 ${MAX_SEND}자, 새 창은 ${MAX_TEXT}자까지)`,
  leading: '/, !, #, ?, & 로 시작하는 지시는 Claude가 명령으로 읽어서 보내지 않습니다',
  sync: '그 창은 동시 입력이 켜져 있어 다른 칸에도 들어가므로 보내지 않습니다',
  notsent: 'Enter가 먹히지 않아 넣은 글을 지웠습니다. 창을 열어 확인해 주세요',
  notmux: '프로젝트의 작업 세션을 만들지 못했습니다',
  blocked: '배포, 운영, main 머지, sudo, docker 같은 일은 비서가 맡기지 않습니다',
  nopane: '그 창을 찾지 못했습니다',
  noclaude: '그 창에서 Claude가 돌고 있지 않습니다',
  ambiguous: '그 창에 Claude가 여러 개 있어 어느 쪽인지 모릅니다',
  nosession: 'Claude의 세션 기록을 찾지 못했습니다',
  busy: 'Claude가 아직 일하는 중입니다',
  copymode: '그 창이 스크롤(복사) 모드입니다',
  dialog: 'Claude 화면에 메뉴나 확인 창이 떠 있습니다',
  typed: '입력창에 쓰다 만 글이 있습니다',
  recent: '방금 그 창에서 입력한 흔적이 있어 기다립니다',
  unverified: '입력한 글이 화면에서 확인되지 않아 보내지 않았습니다',
  nodir: '작업 폴더를 찾지 못했습니다',
  toomany: '비서가 연 창이 이미 3개입니다. 끝난 창을 닫고 다시 해 주세요',
  nowindow: '새 창을 열지 못했습니다',
  nopython: '작업 서버에 python3가 없습니다',
  failed: '실행 중 오류가 났습니다',
  nomenu: '화면에 선택 창이 없습니다',
  changed: '선택 창이 바뀌었습니다. 다시 확인해 주세요',
  typing: '글을 써야 하는 항목은 PC에서 답해 주세요',
  multi: '여러 개를 고르는 창은 PC에서 답해 주세요',
  persist: '다시 묻지 않게 하는 항목은 PC에서 골라 주세요',
  toolong: '확인할 내용이 길어 PC에서 답해 주세요',
};

// What a logged entry means, for the page.
function describe(r) {
  if (r.ok) {
    if (r.verb === 'choose') return `폰에서 선택: ${r.label || r.text || ''}`;
    return r.verb === 'send' ? (r.started ? '보냈습니다' : '보냈습니다 (Claude가 받았는지 아직 확인하지 못했습니다)')
      : `새 창 #${r.window}에 맡겼습니다${r.started ? '' : ' (시작을 아직 확인하지 못했습니다)'}`;
  }
  return (REASONS[r.reason] || r.reason || '실패했습니다') + (r.error ? `: ${r.error}` : '');
}

// -> the logged entry: { ok, reason, verb, mode, text, ..., started?, session?, window? }, with `message` for the page.
function parse(out) {
  const m = /^WA_ACT (\{.*\})\s*$/m.exec(String(out));
  if (!m) throw new Error('서버의 답을 알아보지 못했습니다: ' + String(out).trim().split('\n').pop());
  const r = JSON.parse(m[1]);
  r.message = describe(r);
  return r;
}

module.exports = { PY, MAX_TEXT, MAX_SEND, KINDS, script, parse, describe, REASONS };
