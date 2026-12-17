// The manual Codex reply executed by assistact on the work server. The terminal is read before
// pasting and again before submission. A failed check leaves any draft alone.
'use strict';

const COMPOSER_PY = String.raw`
CODEX_SGR = r'\x1b\[[0-9;:]*m'
CODEX_PROMPT = re.compile(r'^(?:%s)*\x1b\[(?:[0-9;:]*;)?1m(?:%s)*›(?:%s)+(?: |$)' %
                          (CODEX_SGR, CODEX_SGR, CODEX_SGR))
CODEX_PLACEHOLDER = re.compile(r'^\x1b\[(?:[0-9;:]*;)?2mAsk Codex to do anything(?:\x1b\[[0-9;:]*m)?$')
CODEX_RULE = re.compile(r'(?:%s)+─{10,}(?:%s)*' % (CODEX_SGR, CODEX_SGR))
CODEX_FOOT = re.compile(r'^  \S+(?: \S+){0,2} · (?:~/|~(?= · |$)|/|\.{1,2}(?:/|$))')
CODEX_MENU = re.compile(r'\benter (?:to )?(?:select|confirm|continue|submit)\b', re.I)
CODEX_BUSY = re.compile(r'^\s*[•·◦]\s.*\([^)]*\b\d+[hms]\s+[•·]\s+esc to interrupt\b', re.I)
CODEX_QUEUE = re.compile(r'\btab to queue message\b', re.I)


def codex_box(screen, x, y, width=None):
    """Return the editor rows and refusal reason after checking the cursor, prompt and footer."""
    raw = screen.splitlines()
    lines = [re.sub(CODEX_SGR, '', row) for row in raw]

    def rule(i):
        return i >= 0 and len(lines[i]) == width and CODEX_RULE.fullmatch(raw[i]) is not None

    end = len(lines) - 1
    while end >= 0 and not lines[end].strip():
        end -= 1
    gap = end
    while gap >= 0 and lines[gap].strip() and not rule(gap):
        gap -= 1
    footer = lines[gap + 1:end + 1]
    if gap <= y or not footer or len(footer) > 3 or not CODEX_FOOT.match(footer[0]):
        return None, 'codexdialog'
    if any(not row.startswith('  ') or CODEX_MENU.search(row) for row in footer):
        return None, 'codexdialog'
    start = gap - 1
    while start >= 0 and (not lines[start].strip() or lines[start].startswith('  ')):
        start -= 1
    if not 0 <= start <= y or x < 2 or not CODEX_PROMPT.match(raw[start]):
        return None, 'codexdialog'
    # An editor can appear between two complete rules or in the older space-separated layout.
    if rule(gap) != rule(start - 1):
        return None, 'codexdialog'
    first = CODEX_PROMPT.sub('', raw[start], count=1)
    if CODEX_PLACEHOLDER.fullmatch(first):
        if y != start or x != 2 or start != gap - 1:
            return None, 'codexdialog'
        rows = []
    else:
        rows = [row[2:].rstrip() for row in lines[start:gap]]
    if (any(CODEX_BUSY.search(row) for row in lines[max(0, start - 12):start]) or
            any(CODEX_QUEUE.search(row) for row in footer)):
        return None, 'codexbusy'
    return rows, None
`;

const PY = String.raw`
import fcntl
${COMPOSER_PY}

CODEX_STATE = ('pane_id', 'window_id', 'pane_pid', 'pane_current_command', 'pane_dead',
               'pane_input_off', 'pane_in_mode', 'synchronize-panes', 'cursor_x', 'cursor_y', 'pane_width')


def clean_codex_reply(text):
    text = text.replace('\r\n', '\n').replace('\r', '\n').expandtabs(4)
    text = ''.join(c for c in text if c == '\n' or unicodedata.category(c)[0] != 'C')
    return '\n'.join(line.rstrip() for line in text.split('\n')).strip('\n')


def codex_width(text):
    return sum(0 if unicodedata.category(c) in ('Mn', 'Me') else 2 if unicodedata.east_asian_width(c) in ('W', 'F') else 1 for c in text)


def codex_rows_match(rows, text, width):
    """Match each logical line against the rows Codex wraps it into."""
    if rows is None or width < 4:
        return False
    inner = width - 3  # Codex leaves the two prompt cells and one margin when wrapping.
    index = 0
    for line in text.split('\n'):
        while index < len(rows):
            row = rows[index]
            index += 1
            if row == line:
                break
            if not row or not line.startswith(row):
                return False
            line = line[len(row):]
            word = line.lstrip(' ').split(' ', 1)[0]
            if line.startswith(' '):
                if codex_width(row + ' ' + word) <= inner:
                    return False  # it would have fitted, so this is not a visual wrap
                line = line[1:]
            elif codex_width(row) < inner - 1 and (not row.endswith(('/', '-')) or codex_width(row + word) <= inner):
                return False
        else:
            return False
    return index == len(rows)


def codex_process(shell):
    """Find one native Codex in the pane's foreground process group and identify its lifetime."""
    try:
        group = stat(shell)[2]
    except (OSError, IndexError, ValueError):
        return None
    if group <= 0:
        return None
    found = []
    for p in os.listdir('/proc'):
        if not p.isdigit():
            continue
        pid = int(p)
        try:
            if stat(pid)[1] != group:
                continue
            exe = '/proc/%d/exe' % pid
            name = os.path.basename(os.readlink(exe))
            # Linux keeps an already-running executable open after a CLI update replaces its file.
            if name == 'codex (deleted)' and os.stat(exe).st_nlink == 0:
                name = 'codex'
            if name != 'codex':
                continue
            ancestor, visited = pid, set()
            while ancestor > 1 and ancestor != shell and ancestor not in visited:
                visited.add(ancestor)
                ancestor = stat(ancestor)[0]
            if ancestor == shell:
                with open('/proc/%d/stat' % pid) as info:
                    started = info.read().rsplit(')', 1)[1].split()[19]
                found.append((pid, started))
        except (OSError, IndexError, ValueError):
            continue
    return found[0] if len(found) == 1 else None


def codex_state(pane, target, window_id):
    c, ids = tmux('list-panes', '-t', target, '-F', '#{pane_id}\t#{window_id}')
    if c or pane + '\t' + window_id not in ids.splitlines():
        return None, 'nopane'
    c, out = tmux('display', '-p', '-t', pane, '\t'.join('#{' + prop + '}' for prop in CODEX_STATE))
    if c or out.count('\t') != len(CODEX_STATE) - 1:
        return None, 'nopane'
    p = dict(zip(CODEX_STATE, out.rstrip('\n').split('\t')))
    if p['pane_id'] != pane or p['window_id'] != window_id:
        return None, 'nopane'
    if p['pane_dead'] != '0' or p['pane_input_off'] != '0' or p['pane_current_command'] != 'codex':
        return None, 'nocodex'
    if p['synchronize-panes'] != '0':
        return None, 'sync'
    if p['pane_in_mode'] != '0':
        return None, 'copymode'
    pid = codex_process(int(p['pane_pid']))
    return ((p, pid), None) if pid else (None, 'nocodex')


def codex_key(pane, state, command):
    # tmux checks its state in the same command queue that will deliver the key or paste.
    terms = ['#{==:#{%s},%s}' % (key, value) for key, value in state.items()]
    guard = terms[0]
    for term in terms[1:]:
        guard = '#{&&:%s,%s}' % (guard, term)
    c, out = tmux('if-shell', '-F', '-t', pane, guard, command + ' ; display -p WA_CODEX_KEY')
    return not c and out.strip() == 'WA_CODEX_KEY'


def send_codex(req):
    pane, session, window, window_id = (req.get(k) for k in ('pane', 'session', 'window', 'windowId'))
    if req.get('mode') != 'manual' or 'onTyped' in req or not re.fullmatch(r'%\d+', pane or '') or \
            not re.fullmatch(r'[A-Za-z0-9_-]{1,80}', session or '') or type(window) is not int or not 0 <= window < 10000 or \
            not re.fullmatch(r'@\d+', window_id or ''):
        return 'badrequest', {}
    target = '=%s:%d' % (session, window)
    text = req['text']

    def snapshot():
        state, why = codex_state(pane, target, window_id)
        if why:
            return None, None, why
        p, _ = state
        c, screen = tmux('capture-pane', '-p', '-e', '-t', pane)
        if c:
            return None, None, 'nopane'
        rows, why = codex_box(screen, int(p['cursor_x']), int(p['cursor_y']), int(p['pane_width']))
        return state, rows, why

    os.makedirs(OUT, mode=0o700, exist_ok=True)
    path = os.path.join(OUT, 'reply-' + window_id[1:] + '-' + pane[1:] + '.lock')
    with os.fdopen(os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600), 'r+') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 'codexpending', {}
        first, rows, why = snapshot()
        if why:
            return why, {}
        if rows:
            return 'codexdraft', {}
        name = 'wa-codex-' + os.urandom(10).hex()
        try:
            loaded = subprocess.run(['tmux', 'load-buffer', '-b', name, '-'], input=text, text=True, capture_output=True, timeout=5)
            if loaded.returncode:
                return 'failed', {}
            ready, rows, why = snapshot()
            if why or ready != first or rows != []:
                return why or 'codexdialog', {}
            # -p brackets the paste, and -r keeps LF rather than translating it to Enter.
            if not codex_key(pane, ready[0], 'paste-buffer -dpr -b %s -t %s' % (name, pane)):
                return 'codexdialog', {}
        finally:
            tmux('delete-buffer', '-b', name)

        for _ in range(10):
            time.sleep(0.1)
            ready, rows, why = snapshot()
            if not ready or ready[1] != first[1] or why == 'codexbusy':
                return why or 'codexunverified', {}
            if codex_rows_match(rows, text, int(ready[0]['pane_width'])):
                break
        else:
            return 'codexunverified', {}

        final, rows, why = snapshot()
        if why or final != ready or not codex_rows_match(rows, text, int(final[0]['pane_width'])):
            return why or 'codexunverified', {}
        if not codex_key(pane, final[0], 'send-keys -t %s Enter' % pane):
            return 'codexunverified', {}

        for _ in range(10):
            time.sleep(0.1)
            next_state, rows, why = snapshot()
            if not next_state or next_state[1] != first[1]:
                return None, {'started': False}
            if why == 'codexbusy' or rows == []:
                return None, {'started': True}
        if codex_rows_match(rows, text, int(next_state[0]['pane_width'])):
            return 'codexunverified', {}
        return None, {'started': False}


def main_codex(b64):
    req = json.loads(base64.b64decode(b64).decode('utf-8'))
    req['text'] = paths_last(clean_codex_reply(req['text']))
    guard_text = unicodedata.normalize('NFKC', req['text']).lstrip()
    why = 'long' if len(req['text']) > MAX_SEND else text_blocker(guard_text, MAX_SEND, auto=False)
    extra = {}
    if not why:
        try:
            why, extra = send_codex(req)
        except (OSError, ValueError, subprocess.SubprocessError):
            why = 'failed'
    entry = {key: req.get(key) for key in ('verb', 'mode', 'text', 'pane', 'session', 'kind')}
    entry.update(at=int(time.time() * 1000), ok=not why, reason=why, label=str(req.get('label', ''))[:80], **extra)
    log(entry)
    print('WA_ACT ' + json.dumps(entry, ensure_ascii=True))

`;

// The status reader does not need the cursor in the composer. The Command Center can hold the cursor
// in its task list while the agent to its right works. No screen text leaves this read-only probe.
const ACTIVITY_PY = String.raw`import re, subprocess, sys, time, unicodedata
${COMPOSER_PY}

LIVE_FOOT = re.compile(r'^\s*(?:gpt|codex|o[0-9])[A-Za-z0-9._:/-]{0,60}'
                       r'(?: (?:default|none|minimal|low|medium|high|xhigh|max|ultra))?\s+·\s+', re.I)
LIVE_PROMPT = re.compile(r'^\s*›(?:\s|$)')
LIVE_WORKING = re.compile(r'^\s*(?:[•◦·]\s+)?\S.*?\((?:\d+[hms]\s*)+\s*[•·]\s*esc to interrupt\)'
                          r'(?=\s*(?:[·•]|$))', re.I)
LIVE_DIVIDER = re.compile(r'[│┃║]')
LIVE_RULE = re.compile(r'^\s*[─━]{6,}\s*$')
LIVE_BACKGROUND = re.compile(r'^\s*(?:[•◦·]\s*)?\d+ background terminals? running\b', re.I)
LIVE_DETAILS = re.compile(r'^(\s*)└\s+')


def live_footer(line):
    return LIVE_FOOT.match(line) or CODEX_FOOT.match('  ' + line.lstrip())


def terminal_columns(text):
    return sum(2 if unicodedata.east_asian_width(c) in ('F', 'W') else 1 for c in text
               if not unicodedata.combining(c) and unicodedata.category(c) != 'Cf')


def codex_content(lines):
    for line in reversed(lines[-8:]):
        if live_footer(line):
            return lines
        for divider in LIVE_DIVIDER.finditer(line):
            if live_footer(line[divider.end():]):
                column = terminal_columns(line[:divider.start()])
                return [next((row[d.end():] for d in LIVE_DIVIDER.finditer(row)
                              if terminal_columns(row[:d.start()]) == column), '') for row in lines]
    return lines


def live_status(screen):
    lines = codex_content([re.sub(CODEX_SGR, '', row) for row in screen.rstrip().splitlines()])
    end = len(lines) - 1
    footer = next((i for i in range(end, max(-1, end - 8), -1) if live_footer(lines[i])), None)
    if footer is None:
        return None
    composer = next((i for i in range(footer - 1, max(-1, footer - 15), -1) if LIVE_PROMPT.match(lines[i])), None)
    if composer is None:
        return None
    if any(CODEX_QUEUE.search(row) for row in lines[footer:]):
        return 'busy'
    # A historical timer or a background-terminal count alone does not imply a running turn.
    nearby = [row for row in lines[max(0, composer - 8):composer]
              if row.strip() and not LIVE_RULE.fullmatch(row) and not LIVE_BACKGROUND.match(row)]
    details = None
    continuation = ''
    for i, row in enumerate(nearby):
        if match := LIVE_DETAILS.match(row):
            if details is None:
                details = i
            continuation = ' ' * (len(match[1]) + 2)
        elif details is not None and (not row.startswith(continuation) or LIVE_WORKING.match(row)):
            details = None
    if details is not None:
        nearby = nearby[:details]
    if nearby:
        status_line = nearby[-1]
        if LIVE_WORKING.match(status_line):
            return 'busy'
        if len(nearby) > 1 and re.search(r'esc to interrupt\)', status_line, re.I):
            if LIVE_WORKING.match(nearby[-2].rstrip() + ' ' + status_line.lstrip()):
                return 'busy'
    return 'idle'


deadline = time.monotonic() + int(sys.argv[1]) / 1000


def tmux_read(*args):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError
    return subprocess.check_output(['tmux', *args], stderr=subprocess.DEVNULL, timeout=min(1, remaining),
                                   encoding='utf-8', errors='replace')


for pane in sys.argv[2:]:
    if time.monotonic() >= deadline:
        break
    try:
        cmd, dead, x, y, width = tmux_read('display-message', '-p', '-t', pane,
            '#{pane_current_command} #{pane_dead} #{cursor_x} #{cursor_y} #{pane_width}').split()
        if cmd not in ('codex', 'node') or dead != '0':
            continue
        screen = tmux_read('capture-pane', '-p', '-e', '-t', pane)
        status = live_status(screen)
        if status is None:
            _, reason = codex_box(screen, int(x), int(y), int(width))
            status = 'idle' if reason is None else 'busy' if reason == 'codexbusy' else None
        if status is not None:
            print('WA_CODEX_ACTIVITY\t%s\t%s' % (pane, status))
    except (OSError, ValueError, subprocess.SubprocessError):
        continue
print('WA_CODEX_ACTIVITY_END')
`;

function activityScript(panes, timeoutMs = 3000) {
  const targets = panes.filter((pane) => /^%\d+$/.test(pane));
  const budgetMs = Math.max(0, Math.min(2500, Math.floor(timeoutMs) - 200));
  return `python3 - ${budgetMs} ${targets.join(' ')} <<'WA_CODEX_STATUS'\n${ACTIVITY_PY}\nWA_CODEX_STATUS\n`;
}

function parseActivity(out) {
  if (!/^WA_CODEX_ACTIVITY_END\s*$/m.test(out)) return null;
  return new Map([...out.matchAll(/^WA_CODEX_ACTIVITY\t(%\d+)\t(busy|idle)$/gm)].map((m) => [m[1], m[2]]));
}

module.exports = { PY, activityScript, parseActivity };
