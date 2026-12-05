// 폰의 "대화만" 보기: the conversation of a Claude pane from Claude Code's own transcript, not from the screen, so
// the phone can scroll back past the last screenful. Runs on the work server as the user (hub.control.run).
// The pane's claude is found as the 비서 finds it (lib/switch.js PANE_PY pick_claude), its session record
// <CLAUDE_CONFIG_DIR or ~/.claude>/sessions/<pid>.json names the sessionId, and the transcript is
// <config>/projects/*/<sessionId>.jsonl. Only what was said is kept: the person's prompts (typed, or queued while
// Claude worked) and Claude's text, never tool calls, their results, thinking, side chains (agents), meta entries,
// command output or <system-reminder> blocks. The file is read from the end in growing chunks (transcripts reach tens
// of MB); a message's id `i` is the byte offset of its first line, so a page of older ones is asked by `before`.
'use strict';

const { PANE_PY } = require('./switch');

const PAGE = 40;
const MAX_CHARS = 6000; // one message
const MAX_PAGE_CHARS = 120000; // one page: the oldest are left for the next page beyond this

const PY = String.raw`
import base64, glob, json, os, re, subprocess, sys, time
from datetime import datetime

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


def page(path, before=None):
    """The last PAGE messages starting before byte offset before (the newest without it): (messages, more)."""
    size = os.path.getsize(path)
    end = size if before is None else max(0, min(int(before), size))
    found = []  # newest first
    msgs, pos, tail, chunk, read = [], end, b'', 256 << 10, 0
    with open(path, 'rb') as f:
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
                if not any(w in line for w in WANTED):
                    continue
                try:
                    r = entry(json.loads(line))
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


def locate(pane):
    """(transcript path, sessionId) of the Claude running in the pane, or None."""
    code, out = tmux('display', '-p', '-t', pane, '#{pane_pid}')
    if code or not out.strip().isdigit():
        return None
    pid, _ = pick_claude(int(out.strip()))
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


def answer(req):
    pane = req.get('pane', '')
    if not re.fullmatch(r'%\d+', str(pane)):
        return {'none': True}
    found = locate(pane)
    if not found:
        return {'none': True}
    path, sid = found
    size = os.path.getsize(path)
    before = req.get('before')
    if before is None and req.get('sid') == sid and req.get('size') == size:
        return {'sid': sid, 'size': size, 'same': True}  # nothing written since the PC's copy
    msgs, more = page(path, before if isinstance(before, int) else None)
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

// The script for one request { pane, before?, sid?, size? } (sid, size: the newest page the PC already has, answered
// { same: true } while the transcript has not grown). Prints one WA_HIST line.
function script(req) {
  const r = { pane: String(req.pane || '') };
  if (!/^%\d+$/.test(r.pane)) throw new Error('pane id must look like %12');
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
