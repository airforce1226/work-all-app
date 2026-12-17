// lib/switch.js: a window's Claude moved to another account. The python's pure parts run through python3;
// the whole switch runs against a private tmux (test/fake-ssh) with a stub claude.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fakeAgent } = require('./fake-agent');
const rmTree = require('./rmtree');
const { execFileSync } = require('child_process');
const sw = require('../lib/switch');
const remote = require('../lib/remote');
const { ControlChannel } = require('../lib/control');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-switch-'));
test.after(() => rmTree(tmp));
const pyFile = path.join(tmp, 'wa_switch.py');
fs.writeFileSync(pyFile, sw.PY);

// Calls one function of the switch python with JSON arguments; returns its JSON result.
function py(fn, ...args) {
  const code = 'import importlib.util, json, sys\n' +
    `spec = importlib.util.spec_from_file_location('m', ${JSON.stringify(pyFile)}); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\n` +
    `print(json.dumps(getattr(m, ${JSON.stringify(fn)})(*json.loads(sys.stdin.read()))))`;
  return JSON.parse(execFileSync('python3', ['-c', code], { input: JSON.stringify(args), encoding: 'utf8' }));
}

const RULE = '─'.repeat(40);
const screen = (input, below = []) => ['● done', '', RULE, `❯ ${input}`, RULE, '  ⏵⏵ auto mode on', ...below].join('\n') + '\n';

test('resume line: the original options with --resume <id>; a prompt or session flag never comes back', () => {
  const id = '8a8dddb6-a594-410d-8ee9-7893b5e9f85d';
  const r = (...argv) => py('resume_args', argv, id).join(' ');
  assert.strictEqual(r('claude'), `claude --resume ${id}`);
  assert.strictEqual(r('claude', '--dangerously-skip-permissions', '배포해줘'), `claude --dangerously-skip-permissions --resume ${id}`,
    'a prompt after a flag without a value is not resent');
  assert.strictEqual(r('/x/claude', '--dangerously-skip-permissions', '--model', 'opus', '-c'), `claude --dangerously-skip-permissions --model opus --resume ${id}`);
  assert.strictEqual(r('claude', '--resume', 'old-id', '--fork-session', 'fix the bug'), `claude --resume ${id}`);
  assert.strictEqual(r('claude', '-r', 'old', '-p', '--session-id=abc', 'x'), `claude --resume ${id}`);
  assert.strictEqual(r('claude', '--add-dir', 'a', 'b', '--model=opus', 'do it'), `claude --add-dir a b --model=opus --resume ${id}`, 'a variadic option keeps its words');
  assert.strictEqual(r('claude', '-n', 'work', '--verbose', 'hi'), `claude -n work --verbose --resume ${id}`);
  assert.deepStrictEqual(py('resume_args', ['claude', '--model', 'opus', '-c', 'hi'], null), ['claude', '--model', 'opus'], 'no id: a fresh start, no --resume');
  assert.strictEqual(r('claude', '--debug', 'api', 'hello'), `claude --debug --resume ${id}`, 'an optional value is not guessed');
  assert.strictEqual(r('claude', '--model', 'opus', '--', '--model', 'x'), `claude --model opus --resume ${id}`, 'after -- only prompts');
  assert.strictEqual(py('command_line', 'env -u CLAUDE_CONFIG_DIR ', ['claude', '--append-system-prompt', "it's", '--resume', id]),
    `env -u CLAUDE_CONFIG_DIR claude --append-system-prompt 'it'\\''s' --resume ${id}`);
});

test('the screen and the session record decide whether a switch may run now', () => {
  assert.strictEqual(py('screen_blocker', screen('')), null);
  assert.strictEqual(py('screen_blocker', screen(' ')), null, 'the box\'s no-break space is empty');
  assert.strictEqual(py('screen_blocker', ['', RULE, '❯ \x1b[2mTry "fix lint"\x1b[0m', RULE].join('\n')), null, 'a greyed suggestion is not typed');
  assert.strictEqual(py('screen_blocker', screen('hello')), 'typed');
  assert.strictEqual(py('screen_blocker', ['', RULE, '❯ line one', '  line two', RULE].join('\n')), 'typed', 'multi-line input');
  assert.strictEqual(py('screen_blocker', 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n'), 'dialog');
  // Claude Code 2.1.318's footer pills (strings of its binary).
  for (const [pill, why] of [['  ◯ explore agent · 12s', 'agents'], ['  1 local agent · ↓ to view', 'agents'], ['  2 local agents', 'agents'], ['  1 team', 'agents'],
    ['  2 shells · ↓ to view', 'shells'], ['  1 shell', 'shells'], ['  1 monitor', 'background'], ['  3 MCP tasks', 'background'],
    ['  1 cloud session', 'background'], ['  ultraplan ready', 'background'], ['  2 background dynamic workflows', 'background']]) {
    assert.strictEqual(py('screen_blocker', screen('', [pill])), why, pill);
  }
  assert.strictEqual(py('input_box', screen('/exit'))[0], '/exit');
  assert.strictEqual(py('session_blocker', { sessionId: 'x', status: 'idle' }, '%3'), null);
  assert.strictEqual(py('session_blocker', { sessionId: 'x', status: 'idle', tmux: 'proj-a:@60.%179' }, '%179'), null);
  assert.strictEqual(py('session_blocker', { sessionId: 'x', status: 'idle', tmux: 'proj-a:@60.%179' }, '%5'), 'otherpane');
  assert.strictEqual(py('session_blocker', { sessionId: 'x', status: 'busy' }, '%3'), 'busy');
  assert.strictEqual(py('session_blocker', { sessionId: 'x', status: 'shell' }, '%3'), 'busy');
  // Forced: only a turn or a permission prompt is busy; a background shell's status is not (a token limit leaves it so).
  assert.strictEqual(py('session_blocker', { sessionId: 'x', status: 'shell' }, '%3', true), null);
  assert.strictEqual(py('session_blocker', { sessionId: 'x', status: 'busy' }, '%3', true), 'busy');
  assert.strictEqual(py('session_blocker', { sessionId: 'x', status: 'waiting' }, '%3', true), 'busy');
  assert.strictEqual(py('session_blocker', { sessionId: 'x', status: 'shell', tmux: 'a:@1.%9' }, '%3'), 'otherpane', 'another pane before busy');
  assert.strictEqual(py('session_blocker', { status: 'idle' }, '%3'), 'nosession');
  assert.strictEqual(py('session_blocker', null, '%3'), 'nosession');
});

test('a target copy of the transcript may only be a byte prefix of the current one', () => {
  const src = path.join(tmp, 'src.jsonl');
  const dst = path.join(tmp, 'dst.jsonl');
  fs.writeFileSync(src, 'a\nb\nc\n');
  assert.strictEqual(py('copy_blocker', src, dst), null, 'no copy yet');
  for (const [d, want] of [['a\nb\n', null], ['a\nb\nc\n', null], ['a\nX\n', 'diverged'], ['a\nb\nc\nd\n', 'diverged'], ['', null]]) {
    fs.writeFileSync(dst, d);
    assert.strictEqual(py('copy_blocker', src, dst), want, JSON.stringify(d));
  }
});

test('switchScript validates its target and parse names the reason', () => {
  assert.throws(() => sw.switchScript("x';rm", 1, '', 'check'), /tmux session name/);
  assert.throws(() => sw.switchScript('p', '1', '', 'check'), /window index/);
  assert.throws(() => sw.switchScript('p', 1, '../x', 'check'), /config folder/);
  assert.throws(() => sw.switchScript('p', 1, '.claude', 'check'), /config folder/, 'the default is the empty folder');
  assert.throws(() => sw.switchScript('p', 1, '', 'rm'), /unknown mode/);
  assert.match(sw.switchScript('p', 3, '.claude-2', 'fresh'), /'\.claude-2' 'fresh' 'claude' <<'WA_PY'/);
  assert.throws(() => sw.switchScript('p', 3, '.claude-2', 'other'), /unknown mode/);
  const s = sw.switchScript('p', 3, '.claude-2', 'switch');
  assert.match(s, /^\(command -v python3/);
  assert.match(s, /python3 - '=p:3' '\.claude-2' 'switch' 'claude' <<'WA_PY'\n/);
  assert.match(s, /\nWA_PY\nexit 0\)\n$/, 'a subshell that always ends 0 and with a newline');
  assert.deepStrictEqual(sw.parse('WA_SWITCH\tcurrent\t.claude\nWA_SWITCH\terr\tbusy\n'),
    { ok: false, current: '.claude', reason: 'busy', message: sw.REASONS.busy, line: null, started: false, force: false, nudge: null });
  assert.deepStrictEqual(sw.parse('WA_SWITCH\tcurrent\t.claude\nWA_SWITCH\ttyped\tclaude --resume x\nWA_SWITCH\tok\tstarted\n'),
    { ok: true, current: '.claude', reason: null, message: null, line: 'claude --resume x', started: true, force: false, nudge: null });
  assert.match(sw.parse('WA_SWITCH\terr\tnoshell\tclaude --resume x').message, /직접 입력하세요: claude --resume x$/);
  assert.strictEqual(sw.parse('garbage').reason, 'failed');
  assert.match(sw.switchScript('p', 3, '.claude-2', 'force'), /'\.claude-2' 'force' 'claude' <<'WA_PY'/);
  assert.match(sw.switchScript('p', 3, '.claude-2', 'check', '%12'), /python3 - '%12' '\.claude-2' 'check' 'claude' <<'WA_PY'/, 'a pane the phone names');
  assert.match(sw.switchScript('p', 3, '.codex-2', 'force', null, 'codex'), /'\.codex-2' 'force' 'codex' <<'WA_PY'/);
  assert.match(sw.switchScript('p', 3, '', 'check'), /python3 - '=p:3' '' 'check'/, 'else the window');
  assert.throws(() => sw.switchScript('p', 3, '', 'check', "%1';x"), /pane id/);
  assert.throws(() => sw.switchScript('x;y', 3, '', 'check', '%1'), /tmux session name/, 'the window is checked all the same');
  const soft = sw.parse('WA_SWITCH\tcurrent\t.claude\nWA_SWITCH\terr\tbusy\tforce\n');
  assert.deepStrictEqual([soft.reason, soft.force, soft.message], ['busy', true, sw.REASONS.busy]);
  assert.strictEqual(sw.parse('WA_SWITCH\terr\ttyped\n').force, false);
  const nudged = sw.parse('WA_SWITCH\ttyped\tclaude --resume x\nWA_SWITCH\tnudge\tsent\nWA_SWITCH\tok\tstarted\n');
  assert.deepStrictEqual([nudged.ok, nudged.nudge, nudged.nudgeMessage], [true, 'sent', undefined]);
  assert.match(sw.parse('WA_SWITCH\tnudge\tnoprompt\nWA_SWITCH\tok\tstarted\n').nudgeMessage, /40초/);
  assert.strictEqual(sw.REASONS.diverged, '대상 계정에 더 긴 대화 사본이 있어 바꾸지 않았습니다.');
});

// The stub claude: a python binary copied under the name claude (/proc comm and pane_current_command say
// claude) running stub.py. Like Claude Code it keeps <config>/sessions/<pid>.json (with the pane in "tmux"),
// reads keys raw and draws its own input box, logs how it was started, and on /exit appends a line to its
// transcript before it ends. STUB_DIVERGE: a file it fills with a diverged copy on the way out; STUB_LOCK: it
// makes its transcript unreadable on the way out; ~/stub-slow: the first key of a line is drawn 0.9 s late.
// A lone Escape is counted in ~/stub-esc and ends a turn (status busy -> idle), as Claude's interrupt does;
// every other line sent with Enter is appended to ~/stub-sent.
const STUB = String.raw`
import codecs, json, os, select, sys, termios, time, tty
cfg = os.environ.get('CLAUDE_CONFIG_DIR') or os.path.expanduser('~/.claude')
args = sys.argv[1:]
sid = args[args.index('--resume') + 1] if '--resume' in args else 'sess-1'
os.makedirs(os.path.join(cfg, 'sessions'), exist_ok=True)
rec = os.path.join(cfg, 'sessions', '%d.json' % os.getpid())
json.dump({'pid': os.getpid(), 'sessionId': sid, 'status': 'idle', 'tmux': 's:@1.' + os.environ.get('TMUX_PANE', '')}, open(rec, 'w'))
with open(os.path.expanduser('~/launched.log'), 'a') as f:
    f.write(json.dumps({'cfg': os.environ.get('CLAUDE_CONFIG_DIR', ''), 'args': args}) + '\n')
rule = '─' * 30
line = ''
dec = codecs.getincrementaldecoder('utf-8')()
def draw():
    sys.stdout.write('\x1b[4;1H\x1b[2K❯ ' + line + '\x1b[4;%dH' % (3 + len(line)))
    sys.stdout.flush()
    open(os.path.expanduser('~/stub-line'), 'w').write(line)
sys.stdout.write('\x1b[2J\x1b[H● ready\n\n' + rule + '\n\n' + rule + '\n  status\n')
draw()
old = termios.tcgetattr(0)
tty.setraw(0)
try:
    while True:
        c = dec.decode(os.read(0, 1))
        if not c:
            continue  # inside a multi-byte character
        if c == '\x1b' and not select.select([0], [], [], 0.1)[0]:  # a lone Escape
            n = os.path.expanduser('~/stub-esc')
            open(n, 'a').write('x')
            r = json.load(open(rec))
            if r.get('status') == 'busy':
                r['status'] = 'idle'
                json.dump(r, open(rec, 'w'))
            continue
        if c == '\x1b':  # a key's escape sequence (End): the cursor is always at the end here
            k = os.read(0, 1)
            while k in (b'[', b'O') or k.isdigit() or k == b';':
                k = os.read(0, 1)
            continue
        if not line and os.path.exists(os.path.expanduser('~/stub-slow')):
            time.sleep(0.9)
        if c == '/' and not line and os.path.exists(os.path.expanduser('~/stub-race')):
            line = 'x'  # the user's key that arrived first
        if c in ('\r', '\n'):
            if line == '/exit':
                break
            if line:
                open(os.path.expanduser('~/stub-sent'), 'a').write(line + '\n')
            line = ''
        elif c == '\x7f':
            line = line[:-1]
        elif c == '\x15':
            line = ''
        else:
            line += c
        draw()
finally:
    termios.tcsetattr(0, termios.TCSADRAIN, old)
for d in os.listdir(os.path.join(cfg, 'projects')):
    f = os.path.join(cfg, 'projects', d, sid + '.jsonl')
    if os.path.exists(f):
        open(f, 'a').write('{"exit":"%s"}\n' % os.path.basename(cfg))
if os.environ.get('STUB_LOCK'):
    for d in os.listdir(os.path.join(cfg, 'projects')):
        f = os.path.join(cfg, 'projects', d, sid + '.jsonl')
        if os.path.exists(f):
            os.chmod(f, 0)
if os.environ.get('STUB_DIVERGE'):
    open(os.environ['STUB_DIVERGE'], 'w').write('{"other":1}\n')
sys.stdout.write('\r\n')
`;

test('a switch types /exit, copies the conversation once Claude is gone and starts it under the target account', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-switch-live-'));
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(async () => {
    await ch.run('tmux kill-server 2>/dev/null').catch(() => {});
    ch.close();
    rmTree(home);
  });
  const H = (...x) => path.join(home, ...x);
  for (const d of ['bin', 'stub', 'stub2', '.claude', '.claude-2', '.claude-3']) fs.mkdirSync(H(d));
  fs.copyFileSync(fs.realpathSync(execFileSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).trim()), H('stub', 'claude'));
  fs.chmodSync(H('stub', 'claude'), 0o755);
  fakeAgent(H('stub2', 'claude')); // another "claude" under the shell, in the background
  fs.writeFileSync(H('stub', 'stub.py'), STUB);
  fs.writeFileSync(H('bin', 'claude'), `#!/bin/sh\nexec "${home}/stub/claude" "${home}/stub/stub.py" "$@"\n`, { mode: 0o755 });
  for (const d of ['.claude', '.claude-2']) fs.writeFileSync(H(d, '.credentials.json'), '{}');
  const proj = (d, ...x) => H(d, 'projects', '-home-x-p', ...x);
  fs.mkdirSync(proj('.claude', 'sess-1', 'subagents'), { recursive: true });
  fs.writeFileSync(proj('.claude', 'sess-1.jsonl'), '{"n":1}\n{"n":2}\n');
  fs.writeFileSync(proj('.claude', 'sess-1', 'subagents', 'a.jsonl'), 'sub\n');
  // The session's state outside the transcript; the target already has a newer file-history entry.
  for (const [rel, body] of [['file-history/sess-1/f@v1', 'old-a'], ['file-history/sess-1/g@v1', 'g'], ['session-env/sess-1/env', 'e'],
    ['tasks/session-sess-1/1.json', 't'], ['file-history/other/x', 'not this session']]) {
    fs.mkdirSync(path.dirname(H('.claude', rel)), { recursive: true });
    fs.writeFileSync(H('.claude', rel), body);
    fs.utimesSync(H('.claude', rel), new Date(1000), new Date(1000));
  }
  fs.mkdirSync(H('.claude-2', 'file-history', 'sess-1'), { recursive: true });
  fs.writeFileSync(H('.claude-2', 'file-history', 'sess-1', 'f@v1'), 'newer-in-target');

  const log = () => (fs.existsSync(H('launched.log')) ? fs.readFileSync(H('launched.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await pause(100); } throw new Error('timed out'); };
  const stubLine = () => fs.readFileSync(H('stub-line'), 'utf8');
  await ch.run(`tmux new-session -d -s p -x 100 -y 20 -c "$HOME" 'bash --noprofile --norc' && tmux new-session -d -s q -c "$HOME" 'bash --noprofile --norc'`);
  const win = Number((await ch.run("tmux display -p -t '=p:' '#{window_index}'")).out.trim()); // /etc/tmux.conf may say base-index 1
  const pane = `'=p:${win}'`;
  const run = async (folder, mode) => sw.parse((await ch.run(sw.switchScript('p', win, folder, mode), 60000)).out);
  const keys = (...k) => ch.run(`tmux send-keys -t ${pane} ${k.join(' ')}`);
  // A background "claude" first (not the pane's foreground job), then the real one with ~/.claude exported in
  // the shell, which plain `claude` would inherit.
  await keys(`'"$HOME/stub2/claude" 600 &' Enter`);
  await pause(300);
  await keys(`'clear; export CLAUDE_CONFIG_DIR="$HOME/.claude"; claude --dangerously-skip-permissions --model opus "do the thing"' Enter`);
  await until(() => log().length === 1);
  await pause(400);
  const recs = () => fs.readdirSync(H('.claude', 'sessions')).map((f) => H('.claude', 'sessions', f));
  const rec = recs()[0];
  const edit = (patch) => fs.writeFileSync(rec, JSON.stringify({ ...JSON.parse(fs.readFileSync(rec, 'utf8')), ...patch }));

  // Refusals: nothing touched.
  const check = await run('', 'check');
  assert.deepStrictEqual([check.reason, check.current], ['same', '.claude']);
  assert.strictEqual((await run('.claude-3', 'check')).reason, 'nologin');
  edit({ status: 'busy' });
  assert.strictEqual((await run('.claude-2', 'switch')).reason, 'busy');
  const realPane = JSON.parse(fs.readFileSync(rec, 'utf8')).tmux;
  edit({ status: 'idle', tmux: 's:@1.%999' });
  assert.strictEqual((await run('.claude-2', 'switch')).reason, 'otherpane');
  edit({ tmux: realPane });
  assert.strictEqual((await run('.claude-2', 'check')).ok, true, 'the background claude does not count');
  const qwin = Number((await ch.run("tmux display -p -t '=q:' '#{window_index}'")).out.trim());
  const checkQ = () => ch.run(sw.switchScript('q', qwin, '.claude-2', 'check')).then((r) => sw.parse(r.out));
  assert.strictEqual((await checkQ()).reason, 'noclaude');
  await ch.run(`tmux send-keys -t '=q:${qwin}' 'CLAUDE_CONFIG_DIR="$HOME/.work-all/ai-flow/${'d'.repeat(24)}/claude" "$HOME/stub2/claude" 600' Enter`);
  let flow = await checkQ();
  for (let i = 0; flow.reason === 'noclaude' && i < 10; i++) {
    await pause(100);
    flow = await checkQ();
  }
  assert.strictEqual(flow.reason, 'ai_flow', 'AI Flow cannot switch to a registered subscription');
  await keys("-l 'hello'");
  await until(() => stubLine() === 'hello');
  assert.strictEqual((await run('.claude-2', 'switch')).reason, 'typed');
  await keys('C-u');
  await until(() => stubLine() === '');
  // A key of the user's that lands with /exit: Enter is not pressed and only our five characters go.
  fs.writeFileSync(H('stub-race'), '');
  assert.strictEqual((await run('.claude-2', 'switch')).reason, 'exitline');
  await until(() => stubLine() === 'x');
  fs.rmSync(H('stub-race'));
  await keys('C-u');
  await until(() => stubLine() === '');
  fs.mkdirSync(proj('.claude-2'), { recursive: true });
  fs.writeFileSync(proj('.claude-2', 'sess-1.jsonl'), '{"n":1}\n{"n":9}\n');
  assert.strictEqual((await run('.claude-2', 'switch')).reason, 'diverged');
  assert.strictEqual(fs.readFileSync(proj('.claude-2', 'sess-1.jsonl'), 'utf8'), '{"n":1}\n{"n":9}\n', 'the diverged copy is kept');
  assert.strictEqual(log().length, 1, 'no restart by a refusal');
  fs.writeFileSync(proj('.claude-2', 'sess-1.jsonl'), '{"n":1}\n'); // a shorter prefix: brought up to date

  // A → B. Claude's own last line (written on /exit) is in the copy.
  const done = await run('.claude-2', 'switch');
  assert.deepStrictEqual([done.ok, done.started, done.reason], [true, true, null], JSON.stringify(done));
  assert.strictEqual(done.line, 'CLAUDE_CONFIG_DIR="$HOME/.claude-2" claude --dangerously-skip-permissions --model opus --resume sess-1');
  await until(() => log().length === 2);
  assert.deepStrictEqual(log()[1], { cfg: H('.claude-2'), args: ['--dangerously-skip-permissions', '--model', 'opus', '--resume', 'sess-1'] }, 'the prompt is not sent again');
  const a1 = '{"n":1}\n{"n":2}\n{"exit":".claude"}\n';
  assert.strictEqual(fs.readFileSync(proj('.claude', 'sess-1.jsonl'), 'utf8'), a1, 'the original stays (with Claude\'s own last line)');
  assert.strictEqual(fs.readFileSync(proj('.claude-2', 'sess-1.jsonl'), 'utf8'), a1, 'the copy has it all');
  assert.strictEqual(fs.readFileSync(proj('.claude-2', 'sess-1', 'subagents', 'a.jsonl'), 'utf8'), 'sub\n', 'with its folder');
  assert.strictEqual(fs.readFileSync(H('.claude-2', 'file-history', 'sess-1', 'f@v1'), 'utf8'), 'newer-in-target', 'a newer file is not overwritten');
  for (const rel of ['file-history/sess-1/g@v1', 'session-env/sess-1/env', 'tasks/session-sess-1/1.json']) assert.ok(fs.existsSync(H('.claude-2', rel)), rel);
  assert.ok(!fs.existsSync(H('.claude-2', 'file-history', 'other')), 'only this session\'s state');
  const temps = execFileSync('sh', ['-c', `find "${home}/.claude-2" -name '*.wa-tmp*' | wc -l`], { encoding: 'utf8' }).trim();
  assert.strictEqual(temps, '0', 'no temp names left');
  await pause(400);

  // B → A, although the shell exports CLAUDE_CONFIG_DIR: unset for ~/.claude. A's copy is a prefix of B's.
  const back = await run('', 'switch');
  assert.strictEqual(back.ok, true, JSON.stringify(back));
  assert.strictEqual(back.line, 'env -u CLAUDE_CONFIG_DIR claude --dangerously-skip-permissions --model opus --resume sess-1');
  await until(() => log().length === 3);
  assert.strictEqual(log()[2].cfg, '');
  const b1 = a1 + '{"exit":".claude-2"}\n';
  assert.strictEqual(fs.readFileSync(proj('.claude', 'sess-1.jsonl'), 'utf8'), b1, 'the round trip loses nothing');
  await pause(400);

  // The copy cannot be made after the exit (the target diverged meanwhile): Claude comes back on its own account.
  await keys('-l /exit', '&&', `tmux send-keys -t ${pane} Enter`);
  await pause(500);
  await keys(`'clear; STUB_DIVERGE="$HOME/.claude-2/projects/-home-x-p/sess-1.jsonl" claude --model opus' Enter`);
  await until(() => log().length === 4);
  await pause(400);
  const kept = await run('.claude-2', 'switch');
  assert.strictEqual(kept.reason, 'kept', JSON.stringify(kept));
  assert.match(kept.message, /원래 계정으로 다시 시작했습니다/);
  assert.strictEqual(kept.line, 'env -u CLAUDE_CONFIG_DIR claude --model opus --resume sess-1');
  await until(() => log().length === 5);
  assert.strictEqual(log()[4].cfg, '', 'the same account again');
  assert.strictEqual(fs.readFileSync(proj('.claude-2', 'sess-1.jsonl'), 'utf8'), '{"other":1}\n', 'the target copy is left as it is');
  await pause(400);

  // Any error in the copy (here the transcript turns unreadable on the way out, so even the prefix check
  // fails) still starts Claude again on its own account.
  fs.writeFileSync(proj('.claude-2', 'sess-1.jsonl'), '{"n":1}\n');
  await keys('-l /exit', '&&', `tmux send-keys -t ${pane} Enter`);
  await pause(500);
  await keys(`'clear; STUB_LOCK=1 claude --model opus' Enter`);
  await until(() => log().length === 6);
  await pause(400);
  const locked = await run('.claude-2', 'switch');
  fs.chmodSync(proj('.claude', 'sess-1.jsonl'), 0o644);
  assert.strictEqual(locked.reason, 'kept', JSON.stringify(locked));
  assert.match(locked.message, /PermissionError/);
  await until(() => log().length === 7);
  assert.strictEqual(log()[6].cfg, '');
  await pause(400);

  // A slow redraw: /exit shows only after the first look; the later looks find it and the switch goes on.
  fs.writeFileSync(H('stub-slow'), '');
  const slow = await run('.claude-2', 'switch');
  fs.rmSync(H('stub-slow'));
  assert.strictEqual(slow.ok, true, JSON.stringify(slow));
  await until(() => log().length === 8);
  assert.strictEqual(log()[7].cfg, H('.claude-2'));
  await pause(400);

  // No conversation record (a Claude with nothing said yet): check names notranscript, and a fresh switch,
  // agreed to by the user, starts the target without --resume. A record present means fresh is refused.
  assert.strictEqual((await run('', 'fresh')).reason, 'hastranscript', 'a conversation exists: fresh would drop it');
  assert.strictEqual(log().length, 8, 'no restart by that refusal');
  fs.renameSync(H('.claude-2', 'projects'), H('.claude-2', 'projects.aside'));
  t.after(() => { if (fs.existsSync(H('.claude-2', 'projects.aside'))) fs.renameSync(H('.claude-2', 'projects.aside'), H('.claude-2', 'projects')); });
  assert.strictEqual((await run('', 'check')).reason, 'notranscript');
  // Fresh passes over that one reason only: any other blocker still refuses, with no restart.
  fs.renameSync(H('.claude', '.credentials.json'), H('.claude', '.credentials.aside'));
  assert.strictEqual((await run('', 'fresh')).reason, 'nologin', 'a target that is not logged in still refuses');
  fs.renameSync(H('.claude', '.credentials.aside'), H('.claude', '.credentials.json'));
  // The running Claude is the .claude-2 one now: its newest session record.
  const rec2 = fs.readdirSync(H('.claude-2', 'sessions')).map((f) => H('.claude-2', 'sessions', f)).sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs)[0];
  const edit2 = (patch) => fs.writeFileSync(rec2, JSON.stringify({ ...JSON.parse(fs.readFileSync(rec2, 'utf8')), ...patch }));
  edit2({ status: 'busy' });
  assert.strictEqual((await run('', 'fresh')).reason, 'busy', 'a working Claude still refuses');
  edit2({ status: 'idle' });
  assert.strictEqual(log().length, 8, 'no restart by those refusals');
  const projectsBefore = execFileSync('sh', ['-c', `cd "${home}" && find .claude/projects .claude-2 -path '*projects*' -type f | sort | xargs -r md5sum`], { encoding: 'utf8' });
  assert.strictEqual((await run('', 'switch')).reason, 'notranscript', 'a plain switch still refuses');
  const before = log()[7].args;
  const opts = before.filter((x, i) => x !== '--resume' && before[i - 1] !== '--resume'); // its options, no session
  assert.ok(before.includes('--resume') && opts.length, JSON.stringify(before));
  const fresh = await run('', 'fresh');
  assert.deepStrictEqual([fresh.ok, fresh.started], [true, true], JSON.stringify(fresh));
  assert.strictEqual(fresh.line, ['env -u CLAUDE_CONFIG_DIR claude', ...opts].join(' '));
  await until(() => log().length === 9);
  assert.deepStrictEqual(log()[8], { cfg: '', args: opts }, 'started without --resume');
  const projectsAfter = execFileSync('sh', ['-c', `cd "${home}" && find .claude/projects .claude-2 -path '*projects*' -type f | sort | xargs -r md5sum`], { encoding: 'utf8' });
  assert.strictEqual(projectsAfter, projectsBefore, 'no transcript copied or changed by a fresh switch');
  fs.renameSync(H('.claude-2', 'projects.aside'), H('.claude-2', 'projects'));
  await pause(400);

  // A Claude still at work (here in a turn): check and switch name the reason with force set and touch nothing;
  // a forced switch sends Escape, then switches, and once it runs on the target tells it to go on.
  const sent = () => (fs.existsSync(H('stub-sent')) ? fs.readFileSync(H('stub-sent'), 'utf8') : '');
  const escs = () => (fs.existsSync(H('stub-esc')) ? fs.readFileSync(H('stub-esc'), 'utf8').length : 0);
  const newest = (d) => fs.readdirSync(H(d, 'sessions')).map((f) => H(d, 'sessions', f)).sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs)[0];
  const patch = (f, p) => fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), ...p }));
  const rec3 = newest('.claude');
  patch(rec3, { status: 'busy' });
  const busyCheck = await run('.claude-2', 'check');
  assert.deepStrictEqual([busyCheck.reason, busyCheck.force], ['busy', true]);
  assert.deepStrictEqual([(await run('.claude-2', 'switch')).reason, escs(), log().length], ['busy', 0, 9], 'a plain switch refuses, no key sent');
  await keys("-l 'draft'");
  await until(() => stubLine() === 'draft');
  assert.deepStrictEqual([(await run('.claude-2', 'force')).reason, log().length], ['typed', 9], 'unsent text still refuses a forced switch');
  await keys('C-u');
  await until(() => stubLine() === '');
  const forced = await run('.claude-2', 'force');
  assert.deepStrictEqual([forced.ok, forced.started, forced.nudge], [true, true, 'sent'], JSON.stringify(forced));
  assert.strictEqual(escs(), 1, 'one Escape ended the turn');
  assert.deepStrictEqual(log()[9], { cfg: H('.claude-2'), args: [...opts, '--resume', 'sess-1'] });
  const continueText = JSON.parse(sw.PY.match(/^CONTINUE = (.+)$/m)[1]);
  await until(() => sent() === continueText + '\n');
  assert.match(fs.readFileSync(proj('.claude-2', 'sess-1.jsonl'), 'utf8'), /\{"exit":"\.claude"\}\n$/, 'the conversation is carried');
  await pause(400);

  // Held only by a background shell's status (the token-limit case: the box is empty, the record says shell):
  // no Escape is sent (twice at an empty box opens Claude's rewind menu), the switch goes on and is told to go on.
  patch(newest('.claude-2'), { status: 'shell' });
  assert.strictEqual((await run('', 'check')).force, true);
  const held = await run('', 'force');
  assert.deepStrictEqual([held.ok, held.nudge, escs()], [true, 'sent', 1], JSON.stringify(held));
  await until(() => log().length === 11 && sent().split('\n').length === 3);
  assert.strictEqual(log()[10].cfg, '');
  // Nothing to stop any more: force is a plain switch (no go-on message).
  await pause(400);
  const plain = await run('.claude-2', 'force');
  assert.deepStrictEqual([plain.ok, plain.nudge], [true, null], JSON.stringify(plain));
  await until(() => log().length === 12);
  assert.strictEqual(sent().split('\n').length, 3, 'no message after a plain switch');
});

// A fake codex: `login status` succeeds when the folder has auth.json; `app-server` answers the import of the one
// session it is given (recording what it read under the isolated HOME), or refuses it while ~/codex-fail exists;
// anything else is the interactive start, recorded and kept in the foreground.
const FAKE_CODEX = String.raw`
import json, os, sys, time
out = os.environ['WA_FAKE_CODEX_OUT']
args = sys.argv[1:]
if args[:2] == ['login', 'status']:
    sys.exit(0 if os.path.exists(os.path.join(os.environ.get('CODEX_HOME', ''), 'auth.json')) else 1)
if args[:1] == ['app-server']:
    for raw in sys.stdin:
        msg = json.loads(raw)
        if msg.get('id') == 0:
            print(json.dumps({'id': 0, 'result': {}}), flush=True)
        if msg.get('id') == 1:
            if os.path.exists(os.path.join(out, 'codex-fail')):
                print(json.dumps({'id': 1, 'error': {'message': 'no'}}), flush=True)
                continue
            path = msg['params']['migrationItems'][0]['details']['sessions'][0]['path']
            with open(os.path.join(out, 'imported.log'), 'a') as f:
                f.write(json.dumps({'home': os.environ['HOME'], 'codex': os.environ.get('CODEX_HOME'), 'inHome': path.startswith(os.environ['HOME'] + '/.claude/projects/'), 'text': open(path).read()}) + '\n')
            print(json.dumps({'id': 1, 'result': {'importId': 'imp-1'}}), flush=True)
            print(json.dumps({'method': 'externalAgentConfig/import/completed', 'params': {'importId': 'imp-1', 'itemTypeResults': [
                {'itemType': 'SESSIONS', 'successes': [{'source': path, 'target': '01a27274-428f-71a3-a881-42786d57864a'}], 'failures': []}]}}), flush=True)
    sys.exit(0)
with open(os.path.join(out, 'codex.log'), 'a') as f:
    f.write(json.dumps({'codex': os.environ.get('CODEX_HOME', ''), 'args': args}) + '\n')
time.sleep(60)
`;

test('a Codex card on a Claude window hands the conversation over: imported into that Codex folder, resumed in the pane', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-handoff-live-'));
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(async () => {
    await ch.run('tmux kill-server 2>/dev/null').catch(() => {});
    ch.close();
    rmTree(home);
  });
  const H = (...x) => path.join(home, ...x);
  for (const d of ['bin', 'stub', '.claude', '.codex-2']) fs.mkdirSync(H(d));
  const python = fs.realpathSync(execFileSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).trim());
  fs.copyFileSync(python, H('stub', 'claude'));
  fs.chmodSync(H('stub', 'claude'), 0o755);
  fs.writeFileSync(H('stub', 'stub.py'), STUB);
  fs.writeFileSync(H('stub', 'codex.py'), FAKE_CODEX);
  fs.writeFileSync(H('bin', 'claude'), `#!/bin/sh\nexec "${home}/stub/claude" "${home}/stub/stub.py" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(H('bin', 'codex'), `#!/bin/sh\nWA_FAKE_CODEX_OUT="${home}" exec "${python}" "${home}/stub/codex.py" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(H('.claude', '.credentials.json'), '{}');
  const proj = (...x) => H('.claude', 'projects', '-home-x-p', ...x);
  fs.mkdirSync(proj(), { recursive: true });
  fs.writeFileSync(proj('sess-1.jsonl'), '{"n":1}\n');
  const read = (f) => (fs.existsSync(H(f)) ? fs.readFileSync(H(f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await pause(100); } throw new Error('timed out'); };
  await ch.run(`tmux new-session -d -s p -x 100 -y 20 -c "$HOME" 'bash --noprofile --norc'`);
  const win = Number((await ch.run("tmux display -p -t '=p:' '#{window_index}'")).out.trim());
  const pane = `'=p:${win}'`;
  const run = async (mode, folder = '.codex-2') => sw.parse((await ch.run(sw.switchScript('p', win, folder, mode, null, 'codex'), 90000)).out);
  const keys = (...k) => ch.run(`tmux send-keys -t ${pane} ${k.join(' ')}`);
  const startClaude = async (n) => {
    await keys(`'clear; claude --dangerously-skip-permissions' Enter`);
    await until(() => read('launched.log').length === n);
    await pause(400);
  };
  await startClaude(1);

  assert.throws(() => sw.switchScript('p', win, '.claude-2', 'check', null, 'codex'), /Codex folder/);
  assert.throws(() => sw.switchScript('p', win, '.codex', 'check', null, 'gemini'), /unknown agent kind/);
  assert.strictEqual((await run('check')).reason, 'nocodexlogin', 'a Codex folder without a login refuses');
  fs.writeFileSync(H('.codex-2', 'auth.json'), '{}');
  assert.strictEqual((await run('check')).ok, true);
  assert.deepStrictEqual([read('launched.log').length, read('imported.log').length], [1, 0], 'a check touches nothing');

  // The import fails: Claude starts again on its own account with its conversation, nothing typed for Codex.
  fs.writeFileSync(H('codex-fail'), '');
  const failed = await run('switch');
  fs.rmSync(H('codex-fail'));
  assert.strictEqual(failed.reason, 'codexkept', JSON.stringify(failed));
  assert.match(failed.message, /Codex로 대화를 가져오지 못해/);
  await until(() => read('launched.log').length === 2);
  assert.deepStrictEqual(read('launched.log')[1].args, ['--dangerously-skip-permissions', '--resume', 'sess-1']);
  assert.strictEqual(read('codex.log').length, 0);
  await pause(400);

  // Handed over: Claude ends (its last line is in what Codex imports), Codex resumes the imported thread here.
  const done = await run('switch');
  assert.deepStrictEqual([done.ok, done.started], [true, true], JSON.stringify(done));
  const [imp] = read('imported.log').slice(-1);
  assert.deepStrictEqual([imp.codex, imp.inHome, imp.home === home], [H('.codex-2'), true, false], 'imported into the card\'s folder from an isolated HOME');
  assert.match(imp.text, /\{"exit":"\.claude"\}\n$/, 'with Claude\'s own last line');
  await until(() => read('codex.log').length === 1);
  assert.deepStrictEqual(read('codex.log')[0], { codex: H('.codex-2'),
    args: ['resume', '--dangerously-bypass-approvals-and-sandbox', '--cd', home, '01a27274-428f-71a3-a881-42786d57864a'] });
  assert.strictEqual(done.line, `CODEX_HOME="$HOME/.codex-2" ${H('bin', 'codex')} resume --dangerously-bypass-approvals-and-sandbox --cd ${home} 01a27274-428f-71a3-a881-42786d57864a`, 'the codex binary found, by its path');
  assert.strictEqual(fs.readFileSync(proj('sess-1.jsonl'), 'utf8'), '{"n":1}\n{"exit":".claude"}\n{"exit":".claude"}\n', 'the Claude transcript stays');
  await keys('C-c');
  await pause(500);

  // A Claude at work: refused with force set; forced, it is stopped and Codex gets the go-on prompt. ~/.codex: unset.
  fs.mkdirSync(H('.codex'));
  fs.writeFileSync(H('.codex', 'auth.json'), '{}');
  await startClaude(3);
  const rec = fs.readdirSync(H('.claude', 'sessions')).map((f) => H('.claude', 'sessions', f)).sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs)[0];
  fs.writeFileSync(rec, JSON.stringify({ ...JSON.parse(fs.readFileSync(rec, 'utf8')), status: 'busy' }));
  const busy = await run('switch', '.codex');
  assert.deepStrictEqual([busy.reason, busy.force], ['busy', true]);
  const forced = await run('force', '.codex');
  assert.deepStrictEqual([forced.ok, forced.started], [true, true], JSON.stringify(forced));
  await until(() => read('codex.log').length === 2);
  const last = read('codex.log')[1];
  assert.strictEqual(last.codex, '', 'CODEX_HOME unset for ~/.codex');
  assert.strictEqual(last.args[last.args.length - 1], sw.CODEX_CONTINUE_TEXT);
  assert.match(forced.line, /^env -u CODEX_HOME \S+\/bin\/codex resume /);
  await keys('C-c');
  await pause(500);

  // Codex ends at once (here it exits on its own): Claude is started again on its own account.
  fs.writeFileSync(H('stub', 'codex.py'), FAKE_CODEX.replace('time.sleep(60)', 'time.sleep(0.5)'));
  await startClaude(4);
  const quick = await run('switch', '.codex');
  assert.strictEqual(quick.reason, 'codexexit', JSON.stringify(quick));
  await until(() => read('launched.log').length === 5);
  assert.deepStrictEqual(read('launched.log')[4].args, ['--dangerously-skip-permissions', '--resume', 'sess-1']);
});
