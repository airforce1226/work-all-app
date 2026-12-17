// 비서, step 2 (the hands): the only two things the assistant does, run on the work server as the user over an ssh of
// their own. The assistant never does the work itself: it gives it to an agent.
//   dispatch: a new tmux window ("assist") in a project's folder, starting Claude or Codex with an instruction;
//   send:     an instruction typed into a running Claude, or a manual reply to an idle Codex in a scoped pane;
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
//     The person's own send finding text already in the box gets it back (typed) and may ask again with onTyped:
//     'clear' (that text, still the same as expect, is erased first and the send goes on) or 'submit' (that text is
//     sent as it is, by Enter, instead of theirs);
//   - a person's own text starting with paths of files on the server (an upload's paths as the phone puts them, which
//     Claude would read as a slash command) goes with the paths moved to its end (paths_last);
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
const { PY: CODEX_REPLY_PY } = require('./codex-reply');

const MAX_TEXT = 1500; // dispatch: the instruction goes in as an argument
const MAX_SEND = 400; // send: typed, then read back from the screen, which a long text would scroll past
const MAX_TYPE = 1000; // type: a '!' command clicked in the PC terminal (renderer/links.js BANG_MAX)
const KINDS = ['claude', 'codex'];

const PY = String.raw`
import base64, json, os, re, subprocess, sys, time, unicodedata

HOME = os.path.expanduser('~')
OUT = os.path.join(HOME, '.work-all', 'assistant')
AGENT = json.loads(AGENT_JSON)
MAX_TEXT = MAX_TEXT_N
MAX_SEND = MAX_SEND_N
MAX_TYPE = MAX_TYPE_N
LOG_MAX = 1 << 20
MAX_ASSIST_WINDOWS = 3
# A written answer to a text box option: longer, it wraps past the lines a menu's options may be apart (parse_menu).
MAX_WRITE = 400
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


LEAD_PATH = re.compile(r"(/[^\s']+|'/[^']*')(\s+|$)")


def paths_last(text):
    """Leading paths of existing files with an extension (an upload's) moved to the end ("/x/a.png 이거 봐줘" -> "이거 봐줘 /x/a.png"); alone, they follow
    a short lead-in. Anything else (a real slash command, a path that does not exist) is left as it was."""
    rest, paths = text, []
    while True:
        m = LEAD_PATH.match(rest)
        p = m.group(1).strip("'") if m else ''
        if not m or not re.search(r'\.[A-Za-z0-9]{1,8}$', p) or not os.path.isfile(p):  # a file with an extension, as an upload
            break
        paths.append(m.group(1))
        rest = rest[m.end():]
    if not paths:
        return text
    rest = rest.strip()
    return (rest + ' ' if rest else '첨부한 파일: ') + ' '.join(paths)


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


def box_all(text, marks=('❯',)):
    """Everything in Claude's input box on a captured screen (one line or several), or None without a box. marks: what
    its first line may start with ('!' in Claude's shell mode)."""
    raw = text.rstrip('\n').split('\n')
    lines = [SGR.sub('', line) for line in raw]
    for i in range(len(lines) - 1, 0, -1):
        if lines[i].startswith(marks) and RULE.match(lines[i - 1]):
            break
    else:
        return None
    for j in range(i + 1, len(lines)):
        if RULE.match(lines[j]):
            return ''.join(SGR.sub('', DIM.sub('', raw[k])) for k in range(i, j))[1:]
    return None


def box_all_now(pane, marks=('❯',)):
    c, screen = tmux('capture-pane', '-p', '-e', '-t', pane)
    return box_all(screen, marks) if not c else None


def restore(pane, typed, left):
    """The PC text erased for the phone's send put back when that send did not go (left: what the box holds now)."""
    if left is None or norm(left) == norm(typed):  # unreadable: nothing typed blind; or already back
        return
    if norm(left):
        tmux('send-keys', '-t', pane, 'End')
        tmux('send-keys', '-t', pane, *(['BSpace'] * (len(left or '') + 8)))
    tmux('send-keys', '-t', pane, '-l', '--', typed + (';' if typed.endswith(';') else ''))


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
    cleared = None
    if box[0]:
        full = box_all(screen)
        # Shown to the person only when the whole box is on screen and short enough to show whole; acted on only then.
        typed = full.replace('\xa0', ' ').strip() if full is not None else ''
        if not typed or len(typed) > 2000:
            return 'typed', {}
        multi = box[0] == '\n'  # over several lines: End reaches only the cursor's line, so no erasing
        how = req.get('onTyped') if mode == 'manual' else None
        if how not in ('clear', 'submit') or norm(typed) != norm(str(req.get('expect', ''))) or (how == 'clear' and multi):
            return 'typed', {'typed': typed, 'clearable': not multi}  # the person sees it and may ask again (onTyped)
        if how == 'submit':  # their PC text goes as it is, instead of the phone's
            tmux('send-keys', '-t', pane, 'Enter')
            # Taken: Claude started, or the box let go of the text (queued); a box still or otherwise full (a
            # completion popup took Enter) is not.
            def taken():
                if st == 'idle' and status() not in ('idle', None):
                    return True
                now = box_all_now(pane)
                return now is not None and norm(now) == ''
            started = wait(taken, 6)
            if not started:
                return 'notsubmitted', {'typed': typed}
            return None, {'started': True, 'submitted': typed[:MAX_TEXT]}
        tmux('send-keys', '-t', pane, 'End')
        tmux('send-keys', '-t', pane, *(['BSpace'] * (len(typed) + 8)))
        left = None
        for _ in range(5):
            time.sleep(0.3)
            left = box_all_now(pane)
            if left is not None and not norm(left):
                break
        if left is None or norm(left):
            restore(pane, typed, left)
            return 'notcleared', {'typed': typed}
        cleared = typed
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
        if cleared:
            restore(pane, cleared, shown())
        return 'unverified', {'cleared': cleared} if cleared else {}
    tmux('send-keys', '-t', pane, 'Enter')
    if st == 'idle':
        started = wait(lambda: status() not in ('idle', None), 6)
    else:  # already working (or the record lags): taken when the box let go of the text (Claude queues it)
        started = wait(lambda: (lambda a: a is not None and norm(a) != norm(text))(shown()), 6)
    if not started:
        after = shown()
        if after is not None and norm(after) == norm(text):  # Enter did not submit it (a popup took it)
            erase()
            if cleared:
                restore(pane, cleared, shown())
            return 'notsent', {'cleared': cleared} if cleared else {}
    return None, {'started': started, **({'cleared': cleared} if cleared else {})}


def type_in(req):
    """(the PC terminal) A '!' command Claude suggested, clicked: typed into the input box of the Claude in the pane at
    column x, row y of the window, Enter left to the person. Only into an empty box (no menu, no dialog, nothing typed),
    not in copy mode, and only when the command is on that pane's screen; what was typed is read back, or taken out."""
    ses, win, x, y = req.get('session', ''), req.get('window'), req.get('x'), req.get('y')
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,80}', str(ses)) or not all(type(v) is int and 0 <= v < 10000 for v in (win, x, y)):
        return 'badrequest', {}
    c, out = tmux('display', '-p', '-t', '=%s:%d' % (ses, win), '#{window_id}\t#{window_zoomed_flag}\t#{status}\t#{status-position}')
    if c or out.count('\t') != 3:
        return 'nopane', {}
    window, zoomed, status, position = out.rstrip('\n').split('\t')
    if position == 'top' and status != 'off':  # the status line above the panes
        y -= int(status) if status.isdigit() else 1
    c, out = tmux('list-panes', '-t', window, '-F', '#{pane_id}\t#{pane_left}\t#{pane_top}\t#{pane_width}\t#{pane_height}\t#{pane_active}')
    pane = None
    for p in ([] if c else [line.split('\t') for line in out.split('\n')]):
        if len(p) == 6 and all(v.isdigit() for v in p[1:]) and (zoomed != '1' or p[5] == '1'):
            left, top, w, h = (int(v) for v in p[1:5])
            if left <= x < left + w and top <= y < top + h:
                pane = p[0]
    if not pane:
        return 'nopane', {}
    req['pane'] = pane
    code, out = tmux('display', '-p', '-t', pane, '#{pane_pid}\t#{pane_current_command}\t#{pane_in_mode}\t#{synchronize-panes}')
    if code or out.count('\t') != 3:
        return 'nopane', {}
    shell, command, in_mode, sync = out.rstrip('\n').split('\t')
    if sync == '1':
        return 'sync', {}
    if command != 'claude':
        return 'noclaude', {}
    pid, why = pick_claude(int(shell))
    if not pid:
        return why, {}
    if in_mode == '1':
        return 'copymode', {}
    # Only into an idle Claude: a working one may open a menu meanwhile, and the keys would answer it.
    record = os.path.join(proc_env(pid, 'CLAUDE_CONFIG_DIR') or os.path.join(HOME, '.claude'), 'sessions', '%d.json' % pid)
    try:
        st = json.load(open(record)).get('status')
    except (OSError, ValueError, AttributeError):
        st = None
    if st != 'idle':
        return ('busy' if st else 'nosession'), {}
    text = req['text']
    c, screen = tmux('capture-pane', '-p', '-e', '-t', pane)
    if c:
        return 'nopane', {}
    if norm(text) not in norm(SGR.sub('', screen)):
        return 'nocmd', {}
    box = input_box(screen)
    if box is None:  # a box already in shell mode holds what the person typed ('!' at least)
        return ('typed' if box_all(screen, ('!',)) is not None else 'dialog'), {}
    if box[0]:
        return 'typed', {}
    tmux('send-keys', '-t', pane, '-l', '!')  # alone, as a key of its own: Claude Code turns to its shell mode
    time.sleep(0.3)
    now = box_all_now(pane, ('!',))
    if now is None or norm(now):  # not an empty shell-mode box (a menu came up?): '!' taken out, nothing more typed
        tmux('send-keys', '-t', pane, 'BSpace')
        return 'dialog', {}
    rest = text[1:].lstrip()
    tmux('send-keys', '-t', pane, '-l', '--', rest + (';' if rest.endswith(';') else ''))
    for _ in range(6):
        time.sleep(0.4)
        seen = box_all_now(pane, ('❯', '!'))  # '! rest' in shell mode, '❯ !rest' without it
        if seen is not None and norm(seen) in (norm(rest), norm(text)):
            return None, {}
    tmux('send-keys', '-t', pane, 'End')  # the box was empty: backspaces past the text (and out of shell mode) do nothing
    tmux('send-keys', '-t', pane, *(['BSpace'] * (len(text) + 2)))
    return 'unverified', {}


# A Claude Code choice menu at the end of a captured screen (capture-pane -p -J): the same reading as lib/phone.js
# menuOf, which the phone's buttons come from (test/menu-fixtures.js keeps the two in step), plus the option the cursor
# (❯) is on and, for the guards, everything from the last message or tool line of Claude above the block (a line
# starting with ●) to the footer ('guard'; None when no such line is in the capture: the block may run past it). Not
# from the block's own rule: a rule can also be part of the command or plan it asks about.
MENU_FOOT = re.compile(r'Enter to (?:select|submit)|^\s*Esc to cancel|to navigate\b.*\besc to cancel', re.I)
MENU_OPT = re.compile(r'^\s{0,4}(?:❯\s*)?(\d{1,2})\.\s+(.*)$')
MENU_TYPING = re.compile(r'^(Type something(?: else)?[.…]?|Chat about this|Other)$')
# The typing options that are a text box in place (Claude Code 2.1.347, seen live): the cursor on one takes every key
# as text, a digit too; what is typed shows as the option's label (wrapping onto the lines under it) and Enter answers
# with it. 'Chat about this' is not one: it leaves the question for the conversation.
MENU_WRITE = re.compile(r'^(Type something(?: else)?[.…]?|Other)$')
MENU_BOX = re.compile(r'^(\[[ x×✔]\]|[☐☒✔◻◼])\s')
MENU_TICKED = re.compile(r'^(\[[x×✔]\]|[☒✔◼])\s')
# A multi-select's own Submit line, under its last checkbox: not a numbered option, not a hint (❯ on it: the cursor).
MENU_SUBMIT = re.compile(r'^\s*(❯\s*)?(Submit|Next)\s*$')
MENU_RULE = re.compile(r'^\s*[─━]{10,}\s*$')
# Options that grant more than this one call: the same list as lib/phone.js MENU_PERSIST.
MENU_PERSIST = re.compile(r"don['’]?t ask|always allow|allow all|auto-accept|bypass|this session|keep allowing|remember|auto mode|"
                          r"no further prompts|and allow|from this project|unattended|default permission", re.I)
MENU_ABOVE = 40
MENU_REVIEW = 'Review your answers'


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
    review = foot < 0  # a multi-question AskUserQuestion's review screen: no footer (menuOf)
    if review:
        if not lines or not MENU_OPT.match(lines[-1]):
            return None
        foot = len(lines)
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
        hint = ' '.join(l.strip() for l in lines[i + 1:end] if re.match(r'\s', l) and l.strip() and not MENU_RULE.match(l) and not MENU_SUBMIT.match(l))
        o = {'n': k + 1, 'label': label, 'hint': hint}
        if MENU_TYPING.match(MENU_BOX.sub('', label)):
            o['typing'] = True
        elif MENU_PERSIST.search(label + ' ' + hint):  # a long label wraps onto the hint line
            o['pc'] = True
        options.append(o)
        if lines[i].lstrip().startswith('❯'):
            cursor = k + 1
    if cursor is None and any(MENU_SUBMIT.match(l) and l.lstrip().startswith('❯') for l in lines[at[0]:foot]):
        cursor = 'submit'
    head = [l for l in lines[start + 1:at[0]] if l.strip()]
    review_at = next((k for k, l in enumerate(head) if l.strip() == MENU_REVIEW), -1)
    if review and (review_at < 0 or cursor is None):
        return None
    title = MENU_REVIEW if review else ''
    if head and not review:
        title = re.sub(r'^[☐☒✔□■]\s*', '', re.sub(r'[\s→]+$', '', re.sub(r'^[←\s]+', '', head[0].strip())))
    question, bar = '', False
    for l in head[review_at + 1 if review else 1:]:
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


def working(screen):
    """Claude Code at work: its footer, the last lines of the screen, offers 'esc to interrupt'."""
    return any('esc to interrupt' in l.lower() for l in [x for x in screen.split('\n') if x.strip()][-4:])


def stop(req):
    """Stops the Claude working in a pane, as Esc at the PC does: only while its screen shows it at work and no menu
    is open there (Esc would answer the menu instead)."""
    pane = req.get('pane', '')
    if req.get('mode') == 'auto':  # the person's own tap only, never the assistant's
        return 'manualonly', {}
    if not re.fullmatch(r'%\d+', pane):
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

    def screen():  # None: the pane could not be read
        c, s = tmux('capture-pane', '-p', '-J', '-t', pane)
        return None if c else s
    s = screen()
    if s is None:
        return 'nopane', {}
    if parse_menu(s) is not None:
        return 'dialog', {}
    if not working(s):
        return 'idle', {}
    s = screen()  # once more right before the key: a menu that opened meanwhile is answered at the PC, not by Esc
    if s is None or parse_menu(s) is not None or not working(s):
        return 'changed', {}
    tmux('send-keys', '-t', pane, 'Escape')
    return None, {'stopped': wait(lambda: (lambda x: x is not None and not working(x))(screen()), 5)}


def choose(req):
    """Answers the choice menu open in a Claude pane with option n, while it is still the menu the phone showed: the
    same title, question and option labels in order (req title, question, labels)."""
    pane, n, label = req.get('pane', ''), req.get('n'), req.get('label')
    title, question, labels = req.get('title'), req.get('question'), req.get('labels')
    ns = req.get('ns')  # a multi-select: every option to leave ticked (the rest unticked), then Submit
    if ns is not None:
        if not isinstance(ns, list) or not 1 <= len(ns) <= 9 or not all(type(x) is int and 1 <= x <= 9 for x in ns) or len(set(ns)) != len(ns):
            return 'badrequest', {}
        n = ns[0]
    if not re.fullmatch(r'%\d+', pane) or type(n) is not int or not 1 <= n <= 9 or not isinstance(label, str) or not label or len(label) > 400 \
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
    if ns is not None:
        return choose_many(req, pane, sorted(ns), m, menu)
    if m['multi']:
        return 'multi', {}
    opt = next((o for o in m['options'] if o['n'] == n), None)
    if opt is None or opt['label'] != label or m['title'] != title or m['question'] != question or [o['label'] for o in m['options']] != labels:
        return 'changed', {}
    answer = req.get('text') or ''
    if opt.get('typing') or answer:  # a written answer: the person's own, into a text box option only
        if not answer or not opt.get('typing') or not MENU_WRITE.match(opt['label']) or req.get('mode') == 'auto':
            return 'typing', {}
        return write_in(pane, n, m, menu, same, still, answer)
    if req.get('mode') == 'auto':  # the person's own pick is their approval; the assistant's is not
        if opt.get('pc'):
            return 'persist', {}
        if m['guard'] is None:
            return 'toolong', {}
        if menu_blocked(m['guard']):
            return 'blocked', {}
    if not still(m['cursor']):
        return 'changed', {}
    if not off_box(pane, m, menu, same):
        return 'notsent', {}
    tmux('send-keys', '-t', pane, str(n))
    after = m
    for _ in range(8):  # until the screen shows the digit: the cursor on n, the menu gone or changed
        time.sleep(0.2)
        after = menu()
        if after is not False and (not same(after, m) or after['cursor'] == n):
            break
    if after and after['title'] == m['title'] and after['question'] == m['question'] and \
            [o['n'] for o in after['options']] == [o['n'] for o in m['options']] and \
            sum(a['label'] != b['label'] for a, b in zip(after['options'], m['options'])) == 1:
        # The same menu with one label changed: the digit was written into a text box with text in it (the cursor
        # rested there, which off_box cannot tell by its label). Taken out again; nothing is answered.
        tmux('send-keys', '-t', pane, 'BSpace')
        return 'notsent', {}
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


def in_box(m):
    """The cursor rests on a text box option (MENU_WRITE): a digit would be written into it, not move the cursor."""
    o = next((o for o in m['options'] if o['n'] == m['cursor']), None)
    return bool(o and o.get('typing') and MENU_WRITE.match(o['label']))


def off_box(pane, m, menu, same):
    """Takes the cursor out of a text box option it rests on with ↑ (m's cursor then one up), so a digit moves it.
    False when the screen does not show that."""
    if not in_box(m):
        return True
    if type(m['cursor']) is not int or m['cursor'] < 2:
        return False
    tmux('send-keys', '-t', pane, 'Up')
    if not wait(lambda: (lambda x: bool(x) and same(x, m) and x['cursor'] == m['cursor'] - 1)(menu()), 2):
        return False
    m['cursor'] -= 1
    return True


def write_in(pane, n, m, menu, same, still, text):
    """Option n, a text box (MENU_WRITE), answered with text: the cursor taken there (its digit), the text typed and
    read back as the option's label (with the lines it wraps onto), the other options as they were, then Enter, and
    the menu checked gone. A text that does not read back is taken out again and nothing is answered."""
    if m['cursor'] != n:
        if in_box(m) or not still(m['cursor']):  # a digit would go into the other box
            return 'changed', {}
        tmux('send-keys', '-t', pane, str(n))
        if not wait(lambda: (lambda x: bool(x) and same(x, m) and x['cursor'] == n)(menu()), 2):
            return 'notsent', {}
    elif not still(n):
        return 'changed', {}
    others = [o for o in m['options'] if o['n'] != n]

    def shown():  # the menu with the text in option n, everything else as it was; None: not (yet)
        x = menu()
        if not x or x['title'] != m['title'] or x['question'] != m['question'] or x['cursor'] != n or len(x['options']) != len(m['options']):
            return None
        o = x['options'][n - 1]
        return x if [y for y in x['options'] if y['n'] != n] == others and norm(o['label'] + o['hint']) == norm(text) else None

    def erase():
        x = menu()
        if x and x['title'] == m['title'] and x['question'] == m['question'] and x['cursor'] == n:  # still in the box
            tmux('send-keys', '-t', pane, 'End')
            tmux('send-keys', '-t', pane, *(['BSpace'] * (len(text) + 8)))
        elif x is None:  # the menu closed first: the text went into Claude's input box; out only if it ends with it
            now = box_all_now(pane)
            if now is not None and now.rstrip().endswith(text):
                tmux('send-keys', '-t', pane, 'End')
                tmux('send-keys', '-t', pane, *(['BSpace'] * len(text)))
    # '--': a text starting with '-' is not an option of send-keys; a final ';' is a tmux command separator, doubled.
    tmux('send-keys', '-t', pane, '-l', '--', text + (';' if text.endswith(';') else ''))
    if not wait(lambda: shown() is not None, 3):
        erase()
        return 'unverified', {}
    if shown() is None:
        return 'changed', {}
    tmux('send-keys', '-t', pane, 'Enter')
    if not wait(lambda: shown() is None and menu() is not False, 3):
        return 'notsent', {}
    return None, {'written': True}


def bare(label):
    return MENU_BOX.sub('', label)


def menu_shape(x):  # a multi-select as it stays while its boxes are ticked: the labels without their boxes
    return (x['title'], x['question'], x['multi'], [(o['n'], bare(o['label']), o['hint'], bool(o.get('typing')), bool(o.get('pc'))) for o in x['options']])


def ticks(x):
    return [bool(MENU_TICKED.match(o['label'])) for o in x['options']]


def choose_many(req, pane, ns, m, menu):
    """A multi-select (Claude Code 2.1: a digit ticks or unticks its option and leaves the cursor; ↓ past the last box is
    the Submit line, where Enter submits): ticks exactly ns, then Submit. Every key is sent only while the screen is
    still that menu with the boxes and the cursor where the last key left them; anything else stops it before Submit
    (boxes it ticked stay ticked, nothing is answered). What follows Submit (the review screen, the next question) is
    a menu of its own."""
    if req.get('mode') == 'auto':  # only the person's own picks
        return 'multi', {}
    if not m['multi'] or m['title'] != req['title'] or m['question'] != req['question'] or \
            [bare(o['label']) for o in m['options']] != [bare(x) for x in req['labels']]:
        return 'changed', {}
    boxes = [o for o in m['options'] if MENU_BOX.match(o['label'])]
    if not boxes or ns[-1] > len(m['options']):
        return 'changed', {}
    if any(not MENU_BOX.match(m['options'][n - 1]['label']) or m['options'][n - 1].get('typing') for n in ns) or \
            any(o.get('typing') and MENU_TICKED.match(o['label']) for o in boxes):  # a written answer: at the PC
        return 'typing', {}
    cursor, last = m['cursor'], boxes[-1]['n']
    if cursor != 'submit' and (type(cursor) is not int or cursor > last):
        return 'changed', {}
    if cursor != 'submit' and m['options'][cursor - 1].get('typing'):  # a text box may take the digits as text
        return 'typing', {}
    state = {'m': m}

    def key(k, cur=None, tick=None):  # k only while the screen is as the last key left it; then until it shows cur and tick
        x = menu()
        if not x or menu_shape(x) != menu_shape(m) or x['cursor'] != state['m']['cursor'] or ticks(x) != ticks(state['m']):
            return 'changed'
        tmux('send-keys', '-t', pane, k)
        if tick is None:
            return None

        def shown():
            y = menu()
            if y and menu_shape(y) == menu_shape(m) and y['cursor'] == cur and ticks(y) == tick:
                state['m'] = y
                return True
            return False
        return None if wait(shown, 2) else 'notsent'
    for o in boxes:
        t = ticks(state['m'])
        if t[o['n'] - 1] != (o['n'] in ns):
            t[o['n'] - 1] = not t[o['n'] - 1]
            why = key(str(o['n']), cursor, t)
            if why:
                return why, {}
    want = ticks(state['m'])
    for c in ([] if cursor == 'submit' else list(range(cursor + 1, last + 1)) + ['submit']):
        why = key('Down', c, want)
        if why:
            return why, {}
    if [i + 1 for i, v in enumerate(want) if v] != ns:
        return 'changed', {}
    why = key('Enter')  # sent while still as checked; then the menu goes or turns into the next one
    if why:
        return why, {}
    if not wait(lambda: (lambda y: y is not False and (y is None or menu_shape(y) != menu_shape(m)))(menu()), 3):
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
    if mode == 'manual' and verb in ('send', 'dispatch'):
        req['text'] = paths_last(req['text'])
    entry = {'at': int(time.time() * 1000), 'verb': verb, 'mode': mode, 'text': req['text'][:MAX_TEXT],
             'pane': req.get('pane'), 'session': req.get('session'), 'dir': req.get('dir'), 'kind': req.get('kind'),
             'label': str(req.get('label', ''))[:80]}
    if verb == 'choose':  # the option's label stands for the text, unless a written answer (a text box option) goes in
        entry.update({'n': req.get('n'), 'text': req['text'][:MAX_TEXT] if req['text'] else str(req.get('label', ''))[:200]})
        if req.get('ns') is not None:
            entry['ns'] = req.get('ns')
    if verb == 'stop':
        entry['text'] = '작업 중지'
    why = (None if verb in ('send', 'dispatch', 'choose', 'type', 'stop') else 'badrequest') or \
        (('long' if len(req['text']) > MAX_WRITE else None) if verb == 'choose' else None if verb == 'stop' else text_blocker(req['text'], MAX_SEND if verb == 'send' else MAX_TEXT, mode == 'auto') if verb != 'type' else
         'empty' if not req['text'] else 'long' if len(req['text']) > MAX_TYPE else None if req['text'].startswith('!') else 'badrequest')
    extra = {}
    if not why:
        try:
            why, extra = {'send': send, 'dispatch': dispatch, 'choose': choose, 'type': type_in, 'stop': stop}[verb](req)
        except Exception as e:
            why, extra = 'failed', {'error': type(e).__name__ + ': ' + str(e)[:200]}
    entry.update(extra)
    entry['ok'] = not why
    entry['reason'] = why
    if verb != 'type':  # the person's own click in a terminal, like a key they type: not one of 최근 맡긴 일
        log(entry)
    print('WA_ACT ' + json.dumps(entry, ensure_ascii=True))


if __name__ == '__main__':
    main(REQ)
`;

const SESSION_RE = /^[A-Za-z0-9_-]{1,80}$/; // tmux makes '.' and ':' in a session name '_'

// The script for one request: { verb: 'send', pane, text, mode?, label? }, a manual Codex send with
// { kind: 'codex', session, window, windowId } added, { verb: 'dispatch', session, dir, kind,
// text, mode?, label? }, { verb: 'stop', pane } (Esc to the Claude at work there) or { verb: 'choose', pane, n, label, title, question, labels } (the option's label and the
// menu's title, question and every option label, as the phone showed them); a multi-select's answer has ns (the
// options to leave ticked, then Submit) instead of n, and label the chosen labels joined. Checked here as well, so a malformed one never leaves the PC. Prints one WA_ACT line.
function script(req) {
  const r = { ...req, mode: req.mode === 'auto' ? 'auto' : 'manual', text: String(req.text || '') };
  const codexReply = r.verb === 'send' && r.kind === 'codex';
  if (r.verb === 'choose') {
    if (!/^%\d+$/.test(String(r.pane))) throw new Error('pane id must look like %12');
    if (r.ns !== undefined) {
      if (!Array.isArray(r.ns) || !r.ns.length || r.ns.length > 9 || !r.ns.every((x) => Number.isInteger(x) && x >= 1 && x <= 9) ||
        new Set(r.ns).size !== r.ns.length) throw new Error('options must be 1 to 9, each once');
      delete r.n;
    } else if (!Number.isInteger(r.n) || r.n < 1 || r.n > 9) throw new Error('option number must be 1 to 9');
    if (typeof r.label !== 'string' || !r.label || r.label.length > (r.ns ? 400 : 200)) throw new Error('bad option label');
    // The menu the phone showed, compared whole on the server.
    if (typeof r.title !== 'string' || r.title.length > 200 || typeof r.question !== 'string' || r.question.length > 2000) throw new Error('bad menu');
    if (!Array.isArray(r.labels) || !r.labels.length || r.labels.length > 9 || !r.labels.every((x) => typeof x === 'string' && x.length <= 200)) throw new Error('bad menu');
  } else if (r.verb === 'stop') {
    if (!/^%\d+$/.test(String(r.pane))) throw new Error('pane id must look like %12');
  } else if (r.verb === 'send') {
    if (!/^%\d+$/.test(String(r.pane))) throw new Error('pane id must look like %12');
    if (codexReply && (req.mode !== 'manual' || r.onTyped !== undefined || !SESSION_RE.test(String(r.session)) ||
      !Number.isInteger(r.window) || r.window < 0 || r.window >= 10000 || !/^@\d+$/.test(String(r.windowId)))) {
      throw new Error('bad Codex reply target');
    }
    if (r.onTyped !== undefined && !(['clear', 'submit'].includes(r.onTyped) && r.mode === 'manual' && typeof r.expect === 'string' && r.expect.length <= 4000)) {
      throw new Error('bad onTyped');
    }
  } else if (r.verb === 'type') {
    if (!SESSION_RE.test(String(r.session))) throw new Error('bad session name');
    for (const k of ['window', 'x', 'y']) if (!Number.isInteger(r[k]) || r[k] < 0 || r[k] >= 10000) throw new Error('bad position');
    if (!r.text.startsWith('!')) throw new Error('not a ! command');
  } else if (r.verb === 'dispatch') {
    if (!SESSION_RE.test(String(r.session))) throw new Error('bad session name');
    if (!KINDS.includes(r.kind)) throw new Error('unknown agent');
    if (typeof r.dir !== 'string' || !r.dir.startsWith('/') || !remote.isSafeName(r.dir)) throw new Error('bad folder');
  } else throw new Error('unknown action');
  if (r.verb !== 'choose' && r.verb !== 'stop' && !r.text.trim()) throw new Error('지시가 비었습니다');
  const limit = r.verb === 'send' ? MAX_SEND : r.verb === 'type' ? MAX_TYPE : MAX_TEXT;
  if (r.text.length > limit) throw new Error(`지시가 너무 깁니다 (${limit}자까지)`);
  const b64 = Buffer.from(JSON.stringify(r), 'utf8').toString('base64');
  const entry = "if __name__ == '__main__':\n    main(REQ)";
  const py = PY.replace('AGENT_JSON', () => JSON.stringify(JSON.stringify(remote.AGENT_COMMANDS)))
    .replace('MAX_TEXT_N', () => String(MAX_TEXT)).replace('MAX_SEND_N', () => String(MAX_SEND)).replace('MAX_TYPE_N', () => String(MAX_TYPE))
    .replace(entry, () => codexReply ? CODEX_REPLY_PY + entry.replace('main(REQ)', `main_codex('${b64}')`) : entry.replace('REQ', `'${b64}'`));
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
  notsubmitted: 'Enter가 먹히지 않아 PC 입력창의 글이 그대로 있습니다. 창을 열어 확인해 주세요',
  notcleared: 'PC 입력창의 글을 다 지우지 못해 원래대로 돌려 두었습니다. PC에서 확인해 주세요',
  notmux: '프로젝트의 작업 세션을 만들지 못했습니다',
  blocked: '배포, 운영, main 머지, sudo, docker 같은 일은 비서가 맡기지 않습니다',
  nopane: '그 창을 찾지 못했습니다',
  noclaude: '그 창에서 Claude가 돌고 있지 않습니다',
  nocodex: '그 창에서 Codex가 실행 중인지 확인해 주세요',
  codexbusy: 'Codex가 작업 중입니다. 작업이 끝나면 다시 보내 주세요',
  codexdialog: '작업 창에서 Codex 입력 상태를 확인해 주세요',
  codexdraft: 'Codex 입력창에 쓰던 글이 있습니다. 작업 창에서 확인해 주세요',
  codexpending: '이 Codex 창에 메시지를 보내는 중입니다',
  codexunverified: '메시지 전송을 확인하지 못했습니다. 작업 창의 입력 상태를 확인해 주세요',
  ambiguous: '그 창에 Claude가 여러 개 있어 어느 쪽인지 모릅니다',
  nosession: 'Claude의 세션 기록을 찾지 못했습니다',
  busy: 'Claude가 아직 일하는 중입니다',
  copymode: '그 창이 스크롤(복사) 모드입니다',
  dialog: 'Claude 화면에 메뉴나 확인 창이 떠 있습니다',
  typed: 'PC 입력창에 쓰다 만 글이 있습니다',
  recent: '방금 그 창에서 입력한 흔적이 있어 기다립니다',
  unverified: '입력한 글이 화면에서 확인되지 않아 보내지 않았습니다',
  nodir: '작업 폴더를 찾지 못했습니다',
  toomany: '비서가 연 창이 이미 3개입니다. 끝난 창을 닫고 다시 해 주세요',
  nowindow: '새 창을 열지 못했습니다',
  nopython: '작업 서버에 python3가 없습니다',
  failed: '실행 중 오류가 났습니다',
  nomenu: '화면에 선택 창이 없습니다',
  changed: '선택 창이 바뀌었습니다. 다시 확인해 주세요',
  typing: '이 항목은 폰에서 글로 답할 수 없습니다. PC에서 답해 주세요',
  multi: '여러 개를 고르는 창은 PC에서 답해 주세요',
  persist: '다시 묻지 않게 하는 항목은 PC에서 골라 주세요',
  toolong: '확인할 내용이 길어 PC에서 답해 주세요',
  nocmd: '그 명령이 그 칸 화면에서 보이지 않아 넣지 않았습니다',
  idle: 'Claude가 지금 일하고 있지 않습니다',
  manualonly: '중지는 사람이 직접 눌러야 합니다',
};

// What a logged entry means, for the page.
function describe(r) {
  if (r.ok) {
    if (r.verb === 'type') return '입력창에 넣었습니다. 확인하고 Enter를 누르세요';
    if (r.verb === 'choose') return r.written ? `폰에서 입력: ${r.text || ''}` : `폰에서 선택: ${r.label || r.text || ''}`;
    if (r.verb === 'stop') return r.stopped ? '작업을 멈췄습니다' : '멈추라고 보냈습니다 (멈춘 것을 아직 확인하지 못했습니다)';
    if (r.verb === 'send' && r.submitted) return r.started ? 'PC 입력창의 글을 보냈습니다' : 'PC 입력창의 글을 보냈습니다 (Claude가 받았는지 아직 확인하지 못했습니다)';
    if (r.verb === 'send' && r.kind === 'codex' && !r.started) return '보냈습니다 (Codex가 받았는지 아직 확인하지 못했습니다)';
    return r.verb === 'send' ? (r.started ? '보냈습니다' : '보냈습니다 (Claude가 받았는지 아직 확인하지 못했습니다)')
      : `새 창 #${r.window}에 맡겼습니다${r.started ? '' : ' (시작을 아직 확인하지 못했습니다)'}`;
  }
  if (r.kind === 'codex' && r.reason === 'leading') return '슬래시 명령이나 터미널 단축키는 작업 창에서 입력해 주세요';
  // A clicked '!' command on the PC: the box it was to go into is the PC's own, and nothing is ever sent.
  const own = r.verb === 'type' && { typed: '입력창에 쓰던 글이 있어 넣지 않았습니다', unverified: '넣은 글이 화면에서 확인되지 않아 지웠습니다' }[r.reason];
  return (own || REASONS[r.reason] || r.reason || '실패했습니다') + (r.error ? `: ${r.error}` : '');
}

// -> the logged entry: { ok, reason, verb, mode, text, ..., started?, session?, window? }, with `message` for the page.
function parse(out) {
  const m = /^WA_ACT (\{.*\})\s*$/m.exec(String(out));
  if (!m) throw new Error('서버의 답을 알아보지 못했습니다: ' + String(out).trim().split('\n').pop());
  const r = JSON.parse(m[1]);
  r.message = describe(r);
  return r;
}

module.exports = { PY, MAX_TEXT, MAX_SEND, MAX_TYPE, KINDS, script, parse, describe, REASONS };
