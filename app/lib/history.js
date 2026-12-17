// 폰의 "대화만" 보기: the conversation of an AI pane from its own transcript, so
// the phone can scroll back past the last screenful. Runs on the work server as the user (hub.control.run).
// The pane's claude is found as the 비서 finds it (lib/switch.js PANE_PY pick_claude), its session record
// <CLAUDE_CONFIG_DIR or ~/.claude>/sessions/<pid>.json names the sessionId, and the transcript is
// <config>/projects/*/<sessionId>.jsonl. Codex's transcript is its own live rollout, or the local app-server thread
// whose text is confirmed in the foreground pane. Only what was said is kept: the person's prompts and AI text,
// without tool calls, their results, thinking, side chains (agents), meta entries,
// command output or <system-reminder> blocks. The file is read from the end in growing chunks (transcripts reach tens
// of MB); a message's id `i` is the byte offset of its first line, so a page of older ones is asked by `before`.
'use strict';

const { PANE_PY } = require('./switch');

const PAGE = 40;
const MAX_CHARS = 6000; // one message
const MAX_PAGE_CHARS = 120000; // one page: the oldest are left for the next page beyond this

const PY = String.raw`
import base64, glob, json, os, re, sqlite3, stat as statmod, subprocess, sys, time, unicodedata
from datetime import datetime
from pathlib import Path

HOME = os.path.expanduser('~')
PAGE = PAGE_N
MAX_CHARS = MAX_CHARS_N
MAX_PAGE_CHARS = MAX_PAGE_CHARS_N
MAX_READ = 32 << 20  # bytes read for one page at most
${PANE_PY}

REMINDER = re.compile(r'<system-reminder>.*?</system-reminder>', re.S)
# What Claude Code records as the person's turn but is not something they wrote: slash commands and their output,
# ! shell commands, notifications of background tasks, messages from other sessions or agents.
NOISE = re.compile(r'^(<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|'
                   r'local-command-caveat|bash-input|bash-stdout|bash-stderr|task-notification|agent-message|'
                   r'cross-session[\w-]*|user-prompt-submit-hook)\b|\[Request interrupted by user)')
WANTED = (b'"type":"user"', b'"type":"assistant"', b'"queued_command"')
CODEX_WANTED = (b'"response_item"', b'"user_message"')
CODEX_ID = r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
ROLLOUT = re.compile(r'rollout-.*-(' + CODEX_ID + r')\.jsonl\Z')
CODEX_NOISE = re.compile(r'^<(?:environment_context|permissions instructions|user_instructions|'
                         r'collaboration_mode|subagent_notification|user_shell_command|system-reminder)\b')
VISIBLE_CHARS = 32
MAX_CANDIDATES = 24
MATCH_READ = 1 << 20


def texts(content):
    if isinstance(content, str):
        return [content]
    if not isinstance(content, list):
        return []
    return [p['text'] for p in content if isinstance(p, dict) and p.get('type') == 'text' and isinstance(p.get('text'), str)]


def user_text(content):
    parts = []
    for t in texts(content):
        t = REMINDER.sub('', t).strip()
        if t and not NOISE.match(t):
            parts.append(t)
    return '\n\n'.join(parts)


def millis(ts):
    try:
        return int(datetime.fromisoformat(str(ts).replace('Z', '+00:00')).timestamp() * 1000)
    except (ValueError, TypeError):
        return 0


def entry(e):
    """(role, message id, text, at) of one transcript line, or None when it says nothing to show."""
    if not isinstance(e, dict) or e.get('isSidechain') or e.get('isMeta') or e.get('isCompactSummary') or e.get('isVisibleInTranscriptOnly'):
        return None
    kind, m = e.get('type'), e.get('message')
    if kind == 'user' and isinstance(m, dict):
        text = user_text(m.get('content'))
        return ('me', None, text, millis(e.get('timestamp'))) if text else None
    if kind == 'assistant' and isinstance(m, dict) and m.get('model') != '<synthetic>':
        text = '\n\n'.join(t.strip() for t in texts(m.get('content')) if t.strip())
        return ('ai', m.get('id') or None, text, millis(e.get('timestamp'))) if text else None
    a = e.get('attachment')
    if kind == 'attachment' and isinstance(a, dict) and a.get('type') == 'queued_command' and a.get('commandMode') == 'prompt' and not a.get('isMeta'):
        text = user_text(a.get('prompt'))  # typed while Claude worked: recorded only like this
        return ('me', None, text, millis(a.get('timestamp') or e.get('timestamp'))) if text else None
    return None


def codex_entry(e):
    if not isinstance(e, dict) or not isinstance(e.get('payload'), dict):
        return None
    p = e['payload']
    kind, at = e.get('type'), millis(e.get('timestamp'))
    if kind == 'event_msg' and p.get('type') == 'user_message':
        text = p.get('message')  # legacy Codex records the actual prompt separately from conversation context
        if isinstance(text, str) and text.strip() and not CODEX_NOISE.match(text.lstrip()):
            return 'me', None, text.strip(), at
    if kind != 'response_item' or p.get('type') != 'message' or not isinstance(p.get('content'), list):
        return None
    content, role = p['content'], p.get('role')
    if role == 'user':
        md = p.get('internal_chat_message_metadata_passthrough')
        labels = md.get('content_item_kinds') if isinstance(md, dict) else None
        if not isinstance(labels, list):
            return None  # legacy input above; otherwise user-role context can contain AGENTS.md or other injections
        text = '\n\n'.join(part['text'].strip() for part, label in zip(content, labels)
                           if label == 'user.text' and isinstance(part, dict) and part.get('type') == 'input_text'
                           and isinstance(part.get('text'), str) and part['text'].strip()
                           and not CODEX_NOISE.match(part['text'].lstrip()))
        return ('me', None, text, at) if text else None
    if role == 'assistant' and p.get('phase') in (None, 'commentary', 'final_answer'):
        text = '\n\n'.join(part['text'].strip() for part in content if isinstance(part, dict)
                           and part.get('type') == 'output_text' and isinstance(part.get('text'), str)
                           and part['text'].strip() and not CODEX_NOISE.match(part['text'].lstrip()))
        return ('ai', p.get('id') or None, text, at) if text else None
    return None


def merge(entries):
    """Entries (offset, role, id, text, at), oldest first -> messages; the text parts of one assistant message
    (one line each) become one, at the offset of its first."""
    out = []
    for off, role, key, text, at in entries:
        last = out[-1] if out else None
        if role == 'ai' and key and last and last['role'] == 'ai' and last.get('key') == key:
            last['text'] += '\n\n' + text
            continue
        out.append({'i': off, 'role': role, 'key': key, 'text': text, 'at': at})
    return out


def page(path, before=None, kind='claude'):
    """The last PAGE messages starting before byte offset before (the newest without it): (messages, more)."""
    size = os.path.getsize(path)
    end = size if before is None else max(0, min(int(before), size))
    parse_entry, wanted = (codex_entry, CODEX_WANTED) if kind == 'codex' else (entry, WANTED)
    found = []  # newest first
    msgs, pos, tail, chunk, read = [], end, b'', 256 << 10, 0
    with (open_codex_file(path) if kind == 'codex' else open(path, 'rb')) as f:
        while pos > 0:
            n = min(chunk, pos)
            start = pos - n
            f.seek(start)
            data = f.read(n) + tail
            lines = data.split(b'\n')
            if start > 0:  # the first piece may be the end of a longer line: read with the next chunk
                tail = lines.pop(0)
                off = start + len(tail) + 1
            else:
                tail, off = b'', 0
            offs = []
            for line in lines:
                offs.append(off)
                off += len(line) + 1
            for line, o in zip(reversed(lines), reversed(offs)):
                if not any(w in line for w in wanted):
                    continue
                try:
                    r = parse_entry(json.loads(line))
                except ValueError:  # a line still being written
                    continue
                if r:
                    found.append((o,) + r)
            pos, read, chunk = start, read + n, min(chunk * 2, 8 << 20)
            msgs = merge(reversed(found))
            if len(msgs) > PAGE + 1 or read >= MAX_READ:
                break  # one more than the page: the oldest kept may lack its first part
    more = len(msgs) > PAGE or pos > 0
    msgs = msgs[-PAGE:]
    total = 0
    for k in range(len(msgs) - 1, -1, -1):
        m = msgs[k]
        if len(m['text']) > MAX_CHARS:
            m['text'] = m['text'][:MAX_CHARS] + '…'
        total += len(m['text'])
        if total > MAX_PAGE_CHARS and k < len(msgs) - 1:
            msgs, more = msgs[k + 1:], True
            break
    for m in msgs:
        m.pop('key', None)
    return msgs, more


def locate_claude(shell):
    pid, _ = pick_claude(shell)
    if not pid:
        return None
    cfg = os.path.expanduser(proc_env(pid, 'CLAUDE_CONFIG_DIR') or os.path.join(HOME, '.claude'))
    try:
        sid = json.load(open(os.path.join(cfg, 'sessions', '%d.json' % pid))).get('sessionId')
    except (OSError, ValueError, AttributeError):
        return None
    if not isinstance(sid, str) or not re.fullmatch(r'[A-Za-z0-9-]{8,80}', sid):
        return None
    files = glob.glob(os.path.join(glob.escape(cfg), 'projects', '*', sid + '.jsonl'))
    return (max(files, key=os.path.getmtime), sid) if files else None


def codex_pids(shell):
    """Codex processes under this pane's foreground job (the npm wrapper and its native child can both match)."""
    procs = {}
    for name in os.listdir('/proc'):
        if name.isdigit():
            try:
                if os.stat('/proc/' + name).st_uid == os.getuid():
                    procs[int(name)] = stat(int(name))
            except (OSError, IndexError, ValueError):
                pass
    if shell not in procs:
        return []

    def under(p):
        while p in procs and p > 1:
            if p == shell:
                return True
            p = procs[p][0]
        return False

    pids = []
    for p, (_, group, _) in procs.items():
        if group != procs[shell][2] or not under(p):
            continue
        try:
            args = open('/proc/%d/cmdline' % p, 'rb').read().decode('utf-8', 'replace').rstrip('\0').split('\0')
        except OSError:
            continue
        command = os.path.basename(args[0])
        if command.startswith('node') and len(args) > 1 and os.path.basename(args[1]) in ('codex', 'codex.js'):
            args = args[1:]
            command = 'codex'
        if command == 'codex' and args[1:2] not in (['exec'], ['e'], ['review'], ['login'], ['logout'], ['app-server']):
            pids.append(p)
    return pids


def inside(path, root):
    return os.path.isabs(path) and os.path.commonpath((path, root)) == root


def open_codex_file(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    st = os.fstat(fd)
    if st.st_uid != os.getuid() or not statmod.S_ISREG(st.st_mode):
        os.close(fd)
        raise OSError('invalid Codex record')
    return os.fdopen(fd, 'rb')


def codex_rollout(path, sessions):
    """Confirm an owned interactive rollout and its id, within this Codex account's sessions directory."""
    m = ROLLOUT.fullmatch(os.path.basename(path))
    if not m or not inside(path, sessions) or os.path.realpath(path) != path:
        return None
    try:
        with open_codex_file(path) as f:
            meta = json.loads(f.readline(4 << 20))
    except (OSError, ValueError):
        return None
    p = meta.get('payload') if isinstance(meta, dict) and meta.get('type') == 'session_meta' else None
    if not isinstance(p, dict) or (p.get('id') or p.get('session_id')) != m[1]:
        return None
    source = p.get('source', 'cli')
    if not isinstance(source, str) or source == 'exec' or p.get('thread_source', 'user') != 'user' or p.get('parent_thread_id'):
        return None
    return path, m[1]


def open_rollouts(pids):
    for pid in pids:
        base = '/proc/%d' % pid
        try:
            fds = os.listdir(base + '/fd')
        except OSError:
            continue
        for fd in fds:
            try:
                path = os.readlink(base + '/fd/' + fd)
                if not ROLLOUT.fullmatch(os.path.basename(path)):
                    continue
                with open(base + '/fdinfo/' + fd) as f:
                    flags = next((line.split()[1] for line in f if line.startswith('flags:')), '0')
                if int(flags, 8) & os.O_ACCMODE:  # a TUI may temporarily read an unrelated rollout in the picker
                    yield path
            except (OSError, ValueError):
                continue


def codex_candidates(home, cwd, title):
    """Read only this Codex account's known interactive threads in the pane's working directory."""
    db = os.path.join(home, 'state_5.sqlite')
    if os.path.realpath(db) != db:
        return []
    try:
        st = os.stat(db)
        if st.st_uid != os.getuid() or not statmod.S_ISREG(st.st_mode):
            return []
        conn = sqlite3.connect(Path(db).as_uri() + '?mode=ro', uri=True, timeout=0.2)
        try:
            params = (cwd, title, title, MAX_CANDIDATES + 1)
            rows = conn.execute('SELECT rollout_path, name FROM threads '
                                "WHERE cwd = ? AND archived = 0 AND COALESCE(thread_source, 'user') = 'user' "
                                "AND (? = '' OR name = ?) AND source <> 'exec' LIMIT ?", params).fetchall()
        finally:
            conn.close()
    except (OSError, sqlite3.Error):
        return []
    return rows if len(rows) <= MAX_CANDIDATES else []


def fingerprint(s):
    return ''.join(c for c in unicodedata.normalize('NFKC', s).casefold() if c.isalnum())


def screen_fingerprints(screen):
    prompts, replies = set(), set()
    lines = screen.splitlines()
    for i, line in enumerate(lines):
        prompt = re.match(r'^\s*›\s+(.*)', line)
        if prompt and i > 0 and RULE.match(lines[i - 1].lstrip()):
            continue  # Codex's current input box, which can contain a draft
        value = fingerprint(prompt[1] if prompt else re.sub(r'^\s*[•→▸]\s+', '', line))
        if len(value) >= VISIBLE_CHARS:
            (prompts if prompt else replies).add(value[:96])
    return prompts, replies


def matches_screen(path, prompts, replies, named=False):
    matched_prompt, matched_reply = named, False
    try:
        with open_codex_file(path) as f:
            size = os.fstat(f.fileno()).st_size
            if size > MATCH_READ:
                f.seek(size - MATCH_READ)
                f.readline(MATCH_READ)
            for line in f.read(MATCH_READ).split(b'\n'):
                if len(line) > MATCH_READ or not any(w in line for w in CODEX_WANTED):
                    continue
                try:
                    row = codex_entry(json.loads(line))
                except ValueError:
                    continue
                if not row:
                    continue
                role, _, text, _ = row
                value = fingerprint(text)
                if role == 'me' and not matched_prompt:
                    matched_prompt = any(value.startswith(p) for p in prompts)
                if role == 'ai' and not matched_reply:
                    matched_reply = any(r in value for r in replies)
                if matched_prompt and matched_reply:
                    return True
    except OSError:
        pass
    return False


def match_app_server(candidates, sessions, screen, named=False):
    prompts, replies = screen_fingerprints(screen)
    if not replies or (not named and not prompts):
        return None
    found = set()
    for path, _ in candidates:
        rollout = codex_rollout(path, sessions) if isinstance(path, str) else None
        if rollout and matches_screen(path, prompts, replies, named):
            found.add(rollout)
            if len(found) > 1:
                return None
    return next(iter(found), None)


def locate_codex(pane, shell):
    pids = codex_pids(shell)
    if not pids:
        return None
    homes = {os.path.realpath(proc_env(pid, 'CODEX_HOME') or os.path.join(HOME, '.codex')) for pid in pids}
    if len(homes) != 1:
        return None
    home = homes.pop()
    sessions = os.path.realpath(os.path.join(home, 'sessions'))
    if not inside(home, os.path.realpath(HOME)) or not inside(sessions, home):
        return None
    active = {row for path in open_rollouts(pids) if (row := codex_rollout(path, sessions))}
    if len(active) == 1:
        return active.pop()

    # A shared Codex app-server owns the rollout FD. The TUI puts its task name in the pane title. Use the
    # name only when it identifies one local thread AND its response text is visible in this pane. If the name
    # is unavailable or reused, require both a visible prompt and response to agree with one local thread.
    code, details = tmux('display', '-p', '-t', pane, '#{pane_current_path}\t#{pane_title}')
    if code or '\t' not in details:
        return None
    cwd, title_text = details.rstrip('\n').split('\t', 1)
    task, _, folder = title_text.rpartition(' | ')
    title = re.sub(r'^[\u2800-\u28ff] ', '', task) if folder == os.path.basename(cwd.rstrip('/')) else ''
    code, screen = tmux('capture-pane', '-p', '-J', '-t', pane)
    if code:
        return None
    if title:
        named = codex_candidates(home, cwd, title)
        if len(named) == 1:
            found = match_app_server(named, sessions, screen, named=True)
            if found:
                return found
    return match_app_server(codex_candidates(home, cwd, ''), sessions, screen)


def answer(req):
    pane = req.get('pane', '')
    if not re.fullmatch(r'%\d+', str(pane)):
        return {'none': True}
    code, out = tmux('display', '-p', '-t', pane, '#{pane_pid}')
    if code or not out.strip().isdigit():
        return {'none': True}
    shell = int(out.strip())
    kind = req.get('kind', 'claude')
    found = locate_codex(pane, shell) if kind == 'codex' else locate_claude(shell)
    if not found:
        return {'none': True}
    path, sid = found
    size = os.path.getsize(path)
    before = req.get('before')
    if before is None and req.get('sid') == sid and req.get('size') == size:
        return {'sid': sid, 'size': size, 'same': True}  # nothing written since the PC's copy
    msgs, more = page(path, before if isinstance(before, int) else None, kind)
    return {'sid': sid, 'size': size, 'messages': msgs, 'more': more}


def main(b64):
    try:
        res = answer(json.loads(base64.b64decode(b64).decode('utf-8')))
    except Exception as e:
        res = {'error': type(e).__name__ + ': ' + str(e)[:200]}
    # UTF-8 bytes whatever the server's locale: Korean as is, a third of \u escapes' size.
    sys.stdout.buffer.write(('WA_HIST ' + json.dumps(res, ensure_ascii=False) + '\n').encode('utf-8', 'replace'))


if __name__ == '__main__':
    main(REQ)
`;

// The script for one request { pane, kind?, before?, sid?, size? } (sid, size: the newest page the PC already has, answered
// { same: true } while the transcript has not grown). Prints one WA_HIST line.
function script(req) {
  const r = { pane: String(req.pane || '') };
  if (!/^%\d+$/.test(r.pane)) throw new Error('pane id must look like %12');
  if (req.kind === 'codex') r.kind = 'codex';
  if (Number.isInteger(req.before) && req.before >= 0) r.before = req.before;
  else if (typeof req.sid === 'string' && Number.isInteger(req.size)) Object.assign(r, { sid: req.sid, size: req.size });
  const b64 = Buffer.from(JSON.stringify(r), 'utf8').toString('base64');
  const py = PY.replace('PAGE_N', () => String(PAGE)).replace('MAX_CHARS_N', () => String(MAX_CHARS))
    .replace('MAX_PAGE_CHARS_N', () => String(MAX_PAGE_CHARS)).replace('main(REQ)', () => `main('${b64}')`);
  return `(command -v python3 >/dev/null 2>&1 || { echo 'WA_HIST {"none":true}'; exit 0; }\n` +
    `python3 - <<'WA_PY'\n${py}\nWA_PY\nexit 0)\n`;
}

// -> { none: true } | { sid, size, same: true } | { sid, size, messages: [{ i, role: 'me' | 'ai', text, at }], more }.
function parse(out) {
  const m = /^WA_HIST (\{.*\})\s*$/m.exec(String(out));
  if (!m) throw new Error('서버의 답을 알아보지 못했습니다: ' + String(out).trim().split('\n').pop());
  const r = JSON.parse(m[1]);
  if (r.error) throw new Error('대화 기록을 읽지 못했습니다: ' + r.error);
  return r;
}

module.exports = { PY, PAGE, MAX_CHARS, MAX_PAGE_CHARS, script, parse };
