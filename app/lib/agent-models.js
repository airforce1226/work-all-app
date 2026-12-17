// Read the active pane's account catalog and apply a selection without asking the user to operate the terminal.
'use strict';

const { shellQuote } = require('./files');
const { CONFIG_PY, MODEL: FLOW_MODEL } = require('./ai-flow');

const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._:/@\[\]-]{0,127}$/;
const LEVELS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const STAMP = /^\d+:\d+:\d+$/;
// GPT-5.4 is available through AI Flow after newer Codex builds stopped listing it in the native picker.
const FLOW_CODEX_EFFORTS = { 'gpt-5.4': ['none', 'low', 'medium', 'high', 'xhigh'] };

const PY = String.raw`
import json, os, re, signal, subprocess, sys, time, unicodedata

action, tty, pane, kind, packed = sys.argv[1:]
options = json.loads(packed)
root = os.path.expanduser('~')
esc = re.compile(r'\x1b\[[0-9;:]*m')

class Held(Exception): pass

${CONFIG_PY}

def tmux(*args):
    return subprocess.check_output(['tmux', *args], stderr=subprocess.DEVNULL, text=True, timeout=2)

def stat(pid):
    with open('/proc/%s/stat' % pid) as f:
        return f.read().rsplit(')', 1)[1].split()

def binding(stamp=None):
    clients = tmux('list-clients', '-F', '#{client_tty} #{pane_id}').splitlines()
    if tty + ' ' + pane not in clients:
        raise Held()
    data = tmux('display-message', '-p', '-t', pane, '#{pane_id} #{pane_pid} #{pane_active} #{pane_in_mode} #{pane_synchronized} #{pane_dead} #{pane_current_command}').split()
    if len(data) != 7 or data[0] != pane or data[2:6] != ['1','0','0','0']:
        raise Held()
    if not re.fullmatch(r'(codex|node)' if kind == 'codex' else r'(claude|\d+\.\d+\.\d+.*)', data[6]):
        raise Held()
    with_pgrp = stat(data[1])
    pid = with_pgrp[5]
    if not pid.isdecimal() or not int(pid):
        raise Held()
    version = data[1] + ':' + pid + ':' + stat(pid)[19]
    if stamp is not None and version != stamp:
        raise Held()
    return version, pid

def process_env(pid):
    with open('/proc/%s/environ' % pid, 'rb') as f:
        return dict(os.fsdecode(v).split('=', 1) for v in f.read(1048576).split(b'\0') if b'=' in v)

def check_flow(pid, environ):
    account_var = 'CODEX_HOME' if kind == 'codex' else 'CLAUDE_CONFIG_DIR'
    if not is_ai_flow_config(environ.get(account_var), kind, root):
        raise Held()
    keys = ('WA_AI_FLOW_SESSION_TOKEN', 'APS_AI_FLOW_TOKEN') if kind == 'codex' else ('ANTHROPIC_AUTH_TOKEN',)
    if not any(environ.get(key) for key in keys):
        raise Held()
    model = environ.get('WA_AI_FLOW_MODEL') or (environ.get('ANTHROPIC_MODEL') if kind == 'claude' else None)
    if not model:
        with open('/proc/%s/cmdline' % pid, 'rb') as f:
            args = [os.fsdecode(arg) for arg in f.read(1048576).split(b'\0')]
        model = next((arg[8:] if arg.startswith('--model=') else args[i + 1]
                      for i, arg in enumerate(args[:-1]) if arg in ('--model', '-m') or arg.startswith('--model=')), None)
    if model != options['flowModel']:
        raise Held()

def protocol(pid):
    # Match the process's account, provider, cwd and project configuration. Raw SDK output never leaves the server.
    environ = process_env(pid)
    environ.setdefault('HOME', root)
    environ['PATH'] = root + '/.local/bin:' + root + '/.local/share/node/bin:' + environ.get('PATH', os.defpath)
    for name in ('TMUX', 'TMUX_PANE', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_THREAD_ID'):
        environ.pop(name, None)
    account_var = 'CODEX_HOME' if kind == 'codex' else 'CLAUDE_CONFIG_DIR'
    flow_model = options.get('flowModel')
    if flow_model:
        check_flow(pid, environ)
    else:
        account = os.path.realpath(environ.get(account_var) or os.path.join(root, '.' + kind))
        if account != os.path.realpath(os.path.join(root, options['folder'])):
            raise Held()
    if kind == 'codex':
        args = ['codex', 'app-server']
        commands = [
            dict(method='initialize', id=0, params=dict(clientInfo=dict(name='work-all', version='1'))),
            dict(method='initialized'),
            dict(method='model/list', id=1, params=dict(includeHidden=bool(flow_model))),
        ]
    else:
        args = ['claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
                '--verbose', '--no-session-persistence']
        commands = [dict(type='control_request', request_id='init', request=dict(subtype='initialize'))]
    p = subprocess.Popen(args, cwd=os.readlink('/proc/%s/cwd' % pid), env=environ, stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL, stdin=subprocess.PIPE, start_new_session=True)
    try:
        p.stdin.write(('\n'.join(map(json.dumps, commands)) + '\n').encode())
        p.stdin.flush()
        for _ in range(64):
            line = p.stdout.readline(2097153)
            if not line or len(line) > 2097152:
                break
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if kind == 'codex' and event.get('id') == 1:
                return (event.get('result') or {}).get('data')
            response = event.get('response') or {}
            if kind == 'claude' and response.get('request_id') == 'init':
                return (response.get('response') or {}).get('models')
    finally:
        if p.poll() is None:
            os.killpg(p.pid, signal.SIGKILL)
        p.wait()

def clean(s):
    return ' '.join(s.split())[:120] if isinstance(s, str) else ''

def catalog():
    stamp, pid = binding()
    flow_model = options.get('flowModel')
    known = (${JSON.stringify(FLOW_CODEX_EFFORTS)}).get(flow_model) if kind == 'codex' else None
    if known:
        check_flow(pid, process_env(pid))
        binding(stamp)
        return dict(stamp=stamp, models=[dict(id=flow_model, label=flow_model, levels=known)])
    source = protocol(pid)
    binding(stamp)
    if not isinstance(source, list):
        raise Held()
    rows = []
    for model in source[:150]:
        if not isinstance(model, dict):
            continue
        ident = clean(model.get('id' if kind == 'codex' else 'value'))
        label = clean(model.get('displayName'))
        if not ident or not label:
            continue
        if kind == 'codex':
            levels = [e.get('reasoningEffort') for e in model.get('supportedReasoningEfforts', []) if isinstance(e, dict)]
            default = model.get('defaultReasoningEffort')
        else:
            levels = model.get('supportedEffortLevels', [])
            default = None
        if flow_model:
            if ident != (flow_model if kind == 'codex' else 'default'):
                continue
            ident = label = flow_model
        rows.append(dict(id=ident, label=label, levels=levels, default=default))
    return dict(stamp=stamp, models=rows)

def plain(s): return esc.sub('', s)

def divide(line, start):
    # x is in terminal cells, including wide characters in the Command Center's left pane.
    col, at = 0, 0
    while col < start and at < len(line):
        code = esc.match(line, at)
        if code:
            at = code.end()
            continue
        ch = line[at]
        if not unicodedata.combining(ch) and unicodedata.category(ch) != 'Cf':
            col += 2 if unicodedata.east_asian_width(ch) in ('W', 'F') else 1
        at += 1
    return line[:at], line[at:]

def capture(*args):
    return tmux('capture-pane', '-p', '-t', pane, *args)

def press(*args):
    binding(options['stamp'])
    tmux('send-keys', '-t', pane, *args)

def await_state(fn):
    for _ in range(24):
        binding(options['stamp'])
        result = fn()
        if result:
            return result
        time.sleep(0.04)
    raise Held()

prompt = '› ' if kind == 'codex' else '❯\xa0'

def cursor():
    return tuple(map(int, tmux('display-message', '-p', '-t', pane, '#{cursor_x} #{cursor_y}').split()))

def submit(command):
    binding(options['stamp'])
    x, y = cursor()
    width = int(tmux('display-message', '-p', '-t', pane, '#{pane_width}'))
    if x < 2 or (kind == 'claude' and x != 2) or y < 1 or x + len(command) + 1 >= width:
        raise Held()
    start = x - 2
    lines = capture('-e', '-S', str(y-1), '-E', str(y+1)).split('\n')
    before, row = divide(lines[1], start)
    if start and not re.search(r'[│┃║]\s*$', plain(before)):
        raise Held()
    placeholder = False
    if kind == 'codex':
        # Only remove the editor's own dim placeholder, leaving an actual draft visible.
        text = plain(row.split('\x1b[2m', 1)[0] if '\x1b[0m' in row else row)
        ready = not plain(divide(lines[2], start)[1]).strip() and text.rstrip() == '›'
    else:
        text = plain(row)
        placeholder = text.startswith(prompt + 'Try "') and text.endswith('"')
        ready = plain(lines[0]).startswith('───') and plain(lines[2]).startswith('───') and (text.rstrip() == '❯' or placeholder)
    prior = capture('-S', str(max(0, y-6)), '-E', str(y-1))
    if start:
        prior = '\n'.join(divide(line, start)[1] for line in prior.splitlines())
    if not ready or re.search(r'^\s*[•◦✶✽✻✢✳·*].*esc to interrupt', prior, re.I | re.M):
        raise Held()
    if lines != capture('-e', '-S', str(y-1), '-E', str(y+1)).split('\n'):
        raise Held()
    def composer():
        cx, cy = cursor()
        return cx, divide(capture('-S', str(cy), '-E', str(cy)).rstrip('\n'), start)[1]
    if placeholder:
        # An unstyled Claude suggestion can look like a draft positioned at Home. A reversible slash
        # distinguishes them: its suggestion disappears, but it remains in front of real typed text.
        original = prompt + '/' + text[len(prompt):]
        press('-l', '/')
        result = await_state(lambda: ck if (ck := composer())[0] == x + 1 and ck[1] in (prompt + '/', original) else None)
        if result[1] == original:
            if composer() == result:
                press('BSpace')
            raise Held()
        press('-l', command[1:])
    else:
        press('-l', command)
    def typed():
        return composer() == (x + len(command), prompt + command)
    await_state(typed)
    press('Enter')
    return start

def model_menu():
    tail = capture().rsplit('\n  Select model\n', 1)
    if len(tail) != 2 or 'esc to cancel' not in tail[1]:
        return None
    rows = []
    for line in tail[1].splitlines():
        row = re.match(r'^\s*(❯)?\s*(?:(\d+)\.\s+(.+?)\s{2,}(?:\S.*)?|(▸|▾)\s+More models)\s*$', line)
        if not row:
            # Accounts with no descriptions omit the trailing spaces in capture-pane.
            row = re.match(r'^\s*(❯)?\s*(\d+)\.\s+(.+?)()$', line)
        if row:
            current, number, label, more = row.groups()
            label = re.split(r'\s{2,}', label or '', 1)[0].removesuffix(' ✔').strip()
            rows.append((number or more, label, bool(current)))
    return rows if any(row[2] for row in rows) else None

def effort_menu():
    tail = capture().rsplit('\n  Effort\n', 1)
    if len(tail) != 2 or 'to use this session only' not in tail[1]:
        return None
    lines = tail[1].splitlines()
    graph = next((i for i, line in enumerate(lines[:-1]) if '▲' in line), None)
    if graph is None:
        return None
    labels = list(re.finditer(r'\b(none|minimal|low|medium|high|xhigh|max|ultra)\b', lines[graph + 1]))
    if not labels:
        return None
    active = min(range(len(labels)), key=lambda i: abs((labels[i].start() + labels[i].end()) / 2 - lines[graph].index('▲')))
    return [(m[0], m[0], i == active) for i, m in enumerate(labels)]

def choose(read, wanted, keys):
    for _ in range(32):
        rows = await_state(read)
        at = next(i for i, row in enumerate(rows) if row[2])
        if wanted(rows[at]):
            return rows[at]
        target = next((i for i, row in enumerate(rows) if wanted(row)), None)
        if target is None:
            break
        before = rows[at][0]
        press(keys[int(target > at)])
        await_state(lambda: (r := read()) and any(row[2] and row[0] != before for row in r))
    raise Held()

def apply():
    model, level = options.get('model'), options.get('level')
    if options.get('flowModel'):
        _, pid = binding(options['stamp'])
        check_flow(pid, process_env(pid))
    if kind == 'codex':
        start = submit('/model' + (' ' + model if model else '') + (' --reasoning=' + level if level else ''))
        def updated():
            screen = [divide(line, start)[1] for line in capture().splitlines()]
            footer = next((line.strip().split(' · ', 1)[0] for line in reversed(screen[-6:])
                           if ' · ' in line and not line.strip().startswith('←')), '')
            if not footer:
                return False
            last = footer.rsplit(' ', 1)
            shown = last[1].lower() if len(last) == 2 and last[1].lower() in ('none','minimal','low','medium','high','xhigh','max','ultra') else None
            if level and level != (shown or 'none'):
                return False
            name = last[0] if shown else footer
            normalize = lambda s: re.sub(r'[^a-z0-9]', '', s.lower())
            return not model or normalize(name) in (normalize(model), normalize(options.get('label', '')))
        await_state(updated)
        return {'applied': True}
    read = effort_menu if level else model_menu
    label = (options.get('label') or '').casefold()
    def chosen(row): return row[1].casefold() == (level or label)
    opened = False
    try:
        submit('/effort' if level else '/model')
        opened = True
        rows = await_state(read)
        if not level and not any(chosen(row) for row in rows) and any(row[0] == '▸' for row in rows):
            choose(read, lambda row: row[0] == '▸', ('Up', 'Down'))
            press('Enter')
            await_state(lambda: (rows := read()) and any(row[0] == '▾' for row in rows))
        choose(read, chosen, ('Left', 'Right') if level else ('Up', 'Down'))
        screen = capture()
        if 's to use this session only' in screen:
            press('s')
        elif level == 'max' and 'enter to use this session only' in screen:
            # Claude only offers Max as a session setting, and Enter is its only confirmation here.
            press('Enter')
        else:
            raise Held()
        await_state(lambda: not read())
        return {'applied': True}
    except Held:
        if opened and read():
            press('Escape')
        raise

def deadline(*args): raise Held()
signal.signal(signal.SIGALRM, deadline)
signal.alarm(11)
try:
    print('WA_MODELS=' + json.dumps(catalog() if action == 'catalog' else apply()))
except (Held, ValueError, OSError, subprocess.SubprocessError, IndexError, StopIteration):
    print('WA_MODELS=null')
`;

function command(action, tty, pane, kind, options) {
  if (!/^\/dev\/[A-Za-z0-9/]+$/.test(tty) || !/^%\d+$/.test(pane) || !['claude', 'codex'].includes(kind)) {
    throw new Error('invalid model picker target');
  }
  if (options.flowModel !== undefined && (typeof options.flowModel !== 'string' || !FLOW_MODEL.test(options.flowModel) ||
    (action === 'apply' && (kind !== 'claude' || options.model || !options.level)))) {
    throw new Error('invalid AI Flow effort selection');
  }
  if (action === 'catalog') {
    if (!options.flowModel && !/^\.[A-Za-z0-9._-]{1,120}$/.test(options.folder)) throw new Error('invalid agent folder');
  } else if (action !== 'apply' || !STAMP.test(options.stamp) ||
    (options.model && !MODEL.test(options.model)) || (options.level && !LEVELS.has(options.level)) ||
    (!options.model && !options.level) || (options.label && typeof options.label !== 'string')) {
    throw new Error('invalid model selection');
  }
  return 'python3 -c ' + [PY, action, tty, pane, kind, JSON.stringify(options)].map(shellQuote).join(' ');
}

function result(out) {
  const match = /^WA_MODELS=(.+)$/m.exec(out);
  if (!match) return null;
  try {
    const data = JSON.parse(match[1]);
    if (data?.applied === true) return { applied: true };
    if (!STAMP.test(data?.stamp) || !Array.isArray(data.models)) return null;
    return { stamp: data.stamp, models: data.models.filter((m) => MODEL.test(m?.id) && typeof m.label === 'string' && m.label)
      .map((m) => ({ id: m.id, label: m.label, levels: Array.isArray(m.levels) ? m.levels.filter((v) => LEVELS.has(v)) : [],
        default: LEVELS.has(m.default) ? m.default : null })) };
  } catch { return null; }
}

module.exports = { command, result };
