// 비서 step 2: lib/assistact.js, the hands. Its python parts by themselves, then send and dispatch end to end against a
// private tmux (test/fake-ssh pins every tmux call to a socket in the test home) with a stub claude.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const rmTree = require('./rmtree');
const act = require('../lib/assistact');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-act-'));
test.after(() => rmTree(tmp));
const pyOf = (req) => /<<'WA_PY'\n([\s\S]*)\nWA_PY/.exec(act.script(req))[1];
const pyFile = path.join(tmp, 'wa_act.py');
fs.writeFileSync(pyFile, pyOf({ verb: 'send', pane: '%1', text: 'x' }));

// Calls one function of the executor's python with JSON arguments; returns its JSON result.
function py(fn, ...args) {
  const code = 'import importlib.util, json, sys\n' +
    `spec = importlib.util.spec_from_file_location('m', ${JSON.stringify(pyFile)}); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\n` +
    `print(json.dumps(getattr(m, ${JSON.stringify(fn)})(*json.loads(sys.stdin.read()))))`;
  return JSON.parse(execFileSync('python3', ['-c', code], { input: JSON.stringify(args), encoding: 'utf8', env: { ...process.env, HOME: tmp } }));
}

test('text: control characters and line breaks flattened; deploys, production, main merges, sudo, docker refused', () => {
  assert.strictEqual(py('clean', '  이어서\n진행해\t주세요\x07  '), '이어서 진행해 주세요');
  assert.strictEqual(py('clean', ' 첫 줄 \n\n\n\n 둘째\u200b 줄 ', true), '첫 줄\n\n둘째 줄', 'a dispatched one keeps its lines');
  assert.strictEqual(py('text_blocker', 'de\u200bploy'), null, 'clean() comes first: see the next line');
  assert.strictEqual(py('text_blocker', py('clean', 'de\u200bploy')), 'blocked');
  assert.strictEqual(py('text_blocker', py('clean', 'ｓｕｄｏ 써 줘')), 'blocked', 'full-width letters');
  for (const lead of ['/clear', '!rm x', '# 기억', '?', '& 백그라운드']) assert.strictEqual(py('text_blocker', lead), 'leading', lead);
  assert.strictEqual(py('text_blocker', 'x'.repeat(401), 400), 'long');
  assert.strictEqual(py('text_blocker', ''), 'empty');
  assert.strictEqual(py('text_blocker', 'x'.repeat(act.MAX_TEXT + 1)), 'long');
  for (const ok of ['이어서 진행해 주세요', 'push하지 않은 커밋을 확인해 주세요', 'git worktree remove로 정리해 주세요', 'domain 모델을 보세요', 'mainBounds를 고쳐 주세요', 'pseudo 코드', 'product 목록', 'origin/main 기준으로 봐 주세요']) {
    assert.strictEqual(py('text_blocker', ok), null, ok);
  }
  for (const bad of ['dev 배포해 줘', 'run deployctl deploy', 'release MR 올려', '운영 서버 확인', 'prod에 올려', 'sudo apt install x',
    'docker compose up', 'rm -rf build', 'git push --force', 'push -f origin', 'git reset --hard', 'main에 머지해', 'merge into main', 'sudo로 설치', 'feature를 main 브랜치에 병합',
    'rm -fr build', 'rm -r -f build', 'git push origin +main', 'push origin dev:main', 'master에 머지', '프로덕션 확인', '도커 재시작', 'push origin HEAD -f', 'git push origin HEAD:refs/heads/main']) {
    assert.strictEqual(py('text_blocker', bad), 'blocked', bad);
  }
});

const RULE = '─'.repeat(30);
test('box_all: the whole input box, over one line or several, without the greyed suggestion', () => {
  assert.strictEqual(py('box_all', `x\n${RULE}\n❯ 안녕 하세요\n${RULE}\n  status\n`), ' 안녕 하세요');
  assert.strictEqual(py('box_all', `x\n${RULE}\n❯ 첫 줄이 길어서\n  둘째 줄로 넘어감\n${RULE}\n`), ' 첫 줄이 길어서  둘째 줄로 넘어감');
  assert.strictEqual(py('box_all', `x\n${RULE}\n❯ \x1b[2m추천 문장\x1b[0m\n${RULE}\n`), ' ');
  assert.strictEqual(py('box_all', 'a menu\n  1. Yes\n  2. No\n'), null);
});

test('script: a malformed request never leaves the PC; the request is inside the script, not on a command line', () => {
  assert.throws(() => act.script({ verb: 'send', pane: '12', text: 'x' }), /pane id/);
  assert.throws(() => act.script({ verb: 'dispatch', session: "a';x", dir: '/h/p', kind: 'claude', text: 'x' }), /session/);
  assert.throws(() => act.script({ verb: 'dispatch', session: 'a', dir: 'rel', kind: 'claude', text: 'x' }), /folder/);
  assert.throws(() => act.script({ verb: 'dispatch', session: 'a', dir: '/h/a#(touch x)', kind: 'claude', text: 'x' }), /folder/);
  assert.throws(() => act.script({ verb: 'dispatch', session: 'a.b', dir: '/h/p', kind: 'claude', text: 'x' }), /session/);
  assert.throws(() => act.script({ verb: 'send', pane: '%1', text: 'x'.repeat(act.MAX_SEND + 1) }), /400자까지/);
  assert.throws(() => act.script({ verb: 'dispatch', session: 'a', dir: '/h/p', kind: 'gemini', text: 'x' }), /agent/);
  assert.throws(() => act.script({ verb: 'kill', text: 'x' }), /unknown action/);
  assert.throws(() => act.script({ verb: 'send', pane: '%1', text: '  ' }), /비었습니다/);
  const s = act.script({ verb: 'send', pane: '%1', text: '비밀 지시 $(rm x)' });
  assert.ok(!s.includes('비밀 지시'), 'the text is only in base64');
  assert.match(s.split('\n')[1], /^python3 - <<'WA_PY'$/);
});

test('parse: messages for done and refused requests', () => {
  assert.strictEqual(act.parse('WA_ACT {"ok":true,"verb":"send","started":true}').message, '보냈습니다');
  assert.strictEqual(act.parse('WA_ACT {"ok":true,"verb":"dispatch","window":4,"started":true}').message, '새 창 #4에 맡겼습니다');
  assert.match(act.parse('WA_ACT {"ok":false,"reason":"blocked"}').message, /비서가 맡기지 않습니다/);
  assert.match(act.parse('WA_ACT {"ok":false,"reason":"failed","error":"OSError: x"}').message, /오류가 났습니다: OSError: x/);
  assert.throws(() => act.parse('nothing'), /알아보지 못했습니다/);
});

// The stub claude: a python binary copied under the name claude (comm and pane_current_command say claude). Like
// Claude Code it keeps ~/.claude/sessions/<pid>.json and draws an input box between two rules; a line sent with Enter
// goes to ~/stub-sent and makes it busy. It logs its arguments to ~/launched.log. A '!' typed into the empty box turns
// it to shell mode (the box starts with '! ', a Backspace on the empty box leaves it); its first line shows $STUB_SAY.
const STUB = String.raw`
import codecs, json, os, sys, termios, tty
cfg = os.path.expanduser('~/.claude')
os.makedirs(os.path.join(cfg, 'sessions'), exist_ok=True)
rec = os.path.join(cfg, 'sessions', '%d.json' % os.getpid())
json.dump({'pid': os.getpid(), 'sessionId': 's1', 'status': 'idle'}, open(rec, 'w'))
open(os.path.expanduser('~/launched.log'), 'a').write(json.dumps({'cwd': os.getcwd(), 'args': sys.argv[1:]}) + '\n')
rule = '─' * 30
line = ''
shell = False
dec = codecs.getincrementaldecoder('utf-8')()
def draw():
    sys.stdout.write('\x1b[4;1H\x1b[2K' + ('! ' if shell else '❯ ') + line)
    sys.stdout.flush()
sys.stdout.write('\x1b[2J\x1b[H● ready ' + os.environ.get('STUB_SAY', '') + '\n\n' + rule + '\n\n' + rule + '\n  status\n')
draw()
tty.setraw(0)
while True:
    c = dec.decode(os.read(0, 1))
    if not c:
        continue
    if c == '\x1b':
        k = os.read(0, 1)
        while k in (b'[', b'O') or k.isdigit() or k == b';':
            k = os.read(0, 1)
        continue
    if c in ('\r', '\n'):
        if line:
            open(os.path.expanduser('~/stub-sent'), 'a').write(('!' if shell else '') + line + '\n')
            json.dump({'pid': os.getpid(), 'sessionId': 's1', 'status': 'busy'}, open(rec, 'w'))
        line = ''
        shell = False
    elif c == '\x7f':
        if not line:
            shell = False
        line = line[:-1]
    elif c == '!' and not line and not shell:
        shell = True
    else:
        line += c
    draw()
`;

test('send and dispatch on a private tmux: guards first, the text read back before Enter, every request logged', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-act-live-'));
  const H = (...x) => path.join(home, ...x);
  const env = { ...process.env, WA_TEST_HOME: home };
  const sh = (script) => execFileSync(path.join(__dirname, 'fake-ssh'), ['-T', 'tester@localhost', 'sh'], { input: script, env, encoding: 'utf8' });
  t.after(() => {
    if (fs.existsSync(H('tmux'))) { try { sh('tmux kill-server 2>/dev/null; true'); } catch { /* gone */ } }
    rmTree(home);
  });
  for (const d of ['bin', 'stub', 'project/alpha']) fs.mkdirSync(H(d), { recursive: true });
  fs.copyFileSync(fs.realpathSync(execFileSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).trim()), H('stub', 'claude'));
  fs.chmodSync(H('stub', 'claude'), 0o755);
  fs.writeFileSync(H('stub', 'stub.py'), STUB);
  fs.writeFileSync(H('bin', 'claude'), `#!/bin/sh\nexec "${home}/stub/claude" "${home}/stub/stub.py" "$@"\n`, { mode: 0o755 });
  const run = (req) => act.parse(sh(act.script(req)));
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await pause(100); } throw new Error('timed out'); };
  const read = (f) => (fs.existsSync(H(f)) ? fs.readFileSync(H(f), 'utf8') : '');

  sh(`tmux new-session -d -s alpha -x 120 -y 20 -c "$HOME/project/alpha" 'bash --noprofile --norc'`);
  const pane = sh("tmux display -p -t '=alpha:' '#{pane_id}'").trim();
  const cmd = () => sh(`tmux display -p -t '${pane}' '#{pane_current_command}'`).trim();
  assert.strictEqual(run({ verb: 'send', pane, text: '이어서 진행해 주세요' }).reason, 'noclaude', 'a shell is not an agent');
  sh(`tmux send-keys -t '${pane}' 'claude' Enter`);
  await until(() => cmd() === 'claude' && read('launched.log'));
  await pause(300);

  assert.strictEqual(run({ verb: 'send', pane, text: 'dev에 배포해 주세요', mode: 'auto' }).reason, 'blocked', 'the assistant on its own does not ask for a deploy');
  sh(`tmux send-keys -t '${pane}' -l 'abc'`);
  await pause(300);
  assert.strictEqual(run({ verb: 'send', pane, text: '이어서 진행해 주세요' }).reason, 'typed', 'something the user typed is never sent along');
  sh(`tmux send-keys -t '${pane}' BSpace BSpace BSpace`);
  await pause(300);
  sh(`tmux set-option -w -t '${pane}' synchronize-panes on`);
  assert.strictEqual(run({ verb: 'send', pane, text: '이어서 진행해 주세요' }).reason, 'sync', 'keys would reach the other panes too');
  sh(`tmux set-option -w -t '${pane}' synchronize-panes off`);
  // A leading '-' is not a send-keys option, a final ';' not a tmux separator.
  const ok = run({ verb: 'send', pane, text: '- 지금까지 한 일과 남은 일을 짧게 정리해 주세요;', label: '요약' });
  assert.deepStrictEqual([ok.ok, ok.started], [true, true], ok.message);
  assert.strictEqual(read('stub-sent'), '- 지금까지 한 일과 남은 일을 짧게 정리해 주세요;\n');
  assert.strictEqual(run({ verb: 'send', pane, text: '하나 더', mode: 'auto' }).reason, 'busy', 'the assistant on its own waits for an idle Claude');
  const queued = run({ verb: 'send', pane, text: '하나 더' });
  assert.deepStrictEqual([queued.ok, queued.started], [true, true], 'the person\'s own text goes to a working Claude too: ' + queued.message);
  assert.strictEqual(read('stub-sent'), '- 지금까지 한 일과 남은 일을 짧게 정리해 주세요;\n하나 더\n');

  const dir = H('project', 'alpha');
  const d = run({ verb: 'dispatch', session: 'alpha', dir, kind: 'claude', text: '-이 폴더의 변경을 확인해 주세요' });
  assert.ok(d.ok, d.message);
  assert.strictEqual(d.started, true);
  await until(() => read('launched.log').trim().split('\n').length === 2);
  const launched = JSON.parse(read('launched.log').trim().split('\n')[1]);
  assert.strictEqual(launched.cwd, fs.realpathSync(dir));
  assert.strictEqual(launched.args[0], '--dangerously-skip-permissions');
  assert.strictEqual(launched.args[1], ' -이 폴더의 변경을 확인해 주세요', 'one argument: a leading - kept off the options; the person\'s own instruction goes as written (FOOTER is for mode auto)');
  await until(() => fs.readdirSync(H('.work-all/assistant/prompts')).length === 0); // the shell removed it once read
  assert.match(sh("tmux list-windows -t '=alpha' -F '#{window_index} #{window_name}'"), new RegExp(`${d.window} assist`));
  assert.strictEqual(run({ verb: 'dispatch', session: 'alpha', dir: '/nonexistent', kind: 'claude', text: 'x' }).reason, 'nodir');
  run({ verb: 'dispatch', session: 'alpha', dir, kind: 'claude', text: '둘째' });
  run({ verb: 'dispatch', session: 'beta', dir, kind: 'claude', text: '셋째, 세션이 없으면 만듭니다' });
  assert.strictEqual(run({ verb: 'dispatch', session: 'alpha', dir, kind: 'claude', text: '넷째' }).reason, 'toomany');

  const log = read('.work-all/assistant/actions.jsonl').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(log.map((e) => `${e.verb} ${e.ok ? 'ok' : e.reason}`), ['send noclaude', 'send blocked', 'send typed', 'send sync', 'send ok', 'send busy', 'send ok',
    'dispatch ok', 'dispatch nodir', 'dispatch ok', 'dispatch ok', 'dispatch toomany']);
  assert.strictEqual(log[4].label, '요약');
  assert.strictEqual(fs.statSync(H('.work-all/assistant/actions.jsonl')).mode & 0o777, 0o600);
});

test('parse_menu: the same menus as phone.js menuOf, with the cursor and what the guards check', () => {
  for (const f of require('./menu-fixtures')) {
    const m = py('parse_menu', f.screen);
    if (!f.menu) { assert.strictEqual(m, null, f.name); continue; }
    const { start, cursor, guard, ...menu } = m;
    assert.deepStrictEqual(menu, f.menu, f.name);
    assert.strictEqual(start, f.start, f.name);
    assert.strictEqual(cursor, 1, f.name);
    if (f.toolong) { assert.strictEqual(guard, null, f.name); continue; }
    assert.match(guard, /^●/, f.name);
    assert.strictEqual(py('menu_blocked', guard), f.blocked, f.name);
  }
  const fx = require('./menu-fixtures');
  const ask = fx[1].screen;
  assert.strictEqual(py('parse_menu', ask.replace('❯ 1. 400', '  1. 400').replace('  2. 422', '❯ 2. 422')).cursor, 2);
  assert.strictEqual(py('parse_menu', ask.replace('  2. 422', '  5. 422')), null, 'options out of order');
  assert.strictEqual(py('parse_menu', ask.split('\n').slice(2).join('\n')), null, 'its start not on screen');
  const named = (name) => fx.find((f) => f.name === name).screen;
  const onSubmit = py('parse_menu', named('multi-select').replace('❯ 1. [ ]', '  1. [ ]').replace('     Submit', '❯    Submit'));
  assert.deepStrictEqual([onSubmit.cursor, onSubmit.options[2].hint], ['submit', ''], 'the cursor on the Submit line');
  const review = named('the review screen');
  assert.strictEqual(py('parse_menu', review.replace('Review your answers', 'Your answers')), null, 'without a footer only the review screen');
  assert.strictEqual(py('parse_menu', review.replace('❯ 1. Submit', '  1. Submit')), null, 'no cursor');
  assert.strictEqual(py('parse_menu', `${review}\n  next line`), null, 'the options are the last lines');
  assert.strictEqual(py('text_blocker', py('clean', py('parse_menu', named('a wrapped deploy token')).guard)), null, 'shown as is, the wrapped token passes BLOCK');
  const hidden = py('parse_menu', named('a rule inside the command'));
  assert.strictEqual(py('text_blocker', py('clean', hidden.guard.split('\n').slice(hidden.start).join('\n'))), null,
    'from the rule inside the command down (the guard starts at the screen\'s first line here), nothing is refused');
});

test('persistent grants: every such option of Claude Code 2.1.334 is answered at the PC only', () => {
  const P = require('../lib/phone');
  const persist = ["Yes, and don't ask again for git status commands in /home/u/p", 'Yes, and don’t ask again for: npm test', 'Yes, and don’t ask again for any Bash command',
    'Yes, and always allow access to docs from this project', 'Yes, allow reading from src/ from this project', 'Yes, allow reading from src/ during this session',
    'Yes, for this session', 'Allow for this session', 'Yes, and remember this directory', 'Yes, auto-accept edits', 'Yes, and switch to auto mode', 'Yes, and use auto mode',
    'Yes, clear context and bypass permissions', 'BYPASS PERMISSIONS (no further prompts)', 'Yes, and keep allowing any reads outside the working directories',
    'Yes, and allow access to github.com', 'Yes, allow unattended commands on this computer', 'Yes, set auto mode as my default permission mode', 'Allow all actions on example.com'];
  const once = ['Yes', 'No', 'Yes, manually approve edits', 'No, and tell Claude what to do differently (esc)', 'Allow once', 'Yes, but ask again next time', '400 Bad Request'];
  const screen = (label) => ['● x', '─'.repeat(30), ' Bash command', '', ' ❯ 1. ' + label, '   2. No', '', ' Esc to cancel'].join('\n');
  for (const l of persist) {
    assert.strictEqual(P.menuOf(screen(l)).options[0].pc, true, l);
    assert.strictEqual(py('parse_menu', screen(l)).options[0].pc, true, l);
  }
  for (const l of once) {
    assert.strictEqual(P.menuOf(screen(l)).options[0].pc, undefined, l);
    assert.strictEqual(py('parse_menu', screen(l)).options[0].pc, undefined, l);
  }
});

test('script: choose takes a pane, an option number 1..9, its label and the menu as the phone showed it', () => {
  const menu = { title: 'Bash command', question: 'Do you want to proceed?', labels: ['Yes', 'No'] };
  assert.throws(() => act.script({ verb: 'choose', pane: '12', n: 1, label: 'Yes', ...menu }), /pane id/);
  for (const n of [0, 10, 1.5, '1', null]) assert.throws(() => act.script({ verb: 'choose', pane: '%1', n, label: 'Yes', ...menu }), /1 to 9/, String(n));
  assert.throws(() => act.script({ verb: 'choose', pane: '%1', n: 1, label: '', ...menu }), /label/);
  assert.throws(() => act.script({ verb: 'choose', pane: '%1', n: 1, label: 'x'.repeat(201), ...menu }), /label/);
  assert.throws(() => act.script({ verb: 'choose', pane: '%1', n: 1, label: 'Yes' }), /bad menu/, 'without the menu');
  assert.throws(() => act.script({ verb: 'choose', pane: '%1', n: 1, label: 'Yes', ...menu, question: 'q'.repeat(2001) }), /bad menu/);
  assert.throws(() => act.script({ verb: 'choose', pane: '%1', n: 1, label: 'Yes', ...menu, labels: Array(10).fill('Yes') }), /bad menu/);
  assert.throws(() => act.script({ verb: 'choose', pane: '%1', n: 1, label: 'Yes', ...menu, labels: ['Yes', 'x'.repeat(201)] }), /bad menu/);
  assert.throws(() => act.script({ verb: 'choose', pane: '%1', n: 1, label: 'Yes', ...menu, labels: ['Yes', 2] }), /bad menu/);
  assert.match(act.script({ verb: 'choose', pane: '%1', n: 2, label: 'Yes', ...menu }), /python3 - <<'WA_PY'/);
  assert.strictEqual(act.parse('WA_ACT {"ok":true,"verb":"choose","label":"Yes"}').message, '폰에서 선택: Yes');
  for (const r of ['nomenu', 'changed', 'typing', 'multi', 'persist', 'toolong']) assert.ok(act.REASONS[r], r);
});

// A Claude showing a choice menu (~/menu.json: { head: lines above the options, options, digit: 'select' | 'move' |
// 'none' | 'vanish' | 'tick', bare: no line of Claude above it, nofoot: no footer }) until one is chosen (~/stub-chosen), then its input box, which
// 'tick': a multi-select as Claude Code 2.1 draws it (seen live): options '[ ] x' / '[✔] x', a digit ticks or unticks
// its option and leaves the cursor, ↓ goes through the options to the Submit line under them, Enter ticks the option
// under the cursor or, on Submit, answers with the ticked labels ('ticked: a, b'); then 'Chat about this' below a rule.
// stuck: its digits tick nothing.
// takes keys; it looks for a new menu.json five times a second. 'vanish': the menu closes just before the digit
// arrives, which then goes into the input box.
const MENU_STUB = String.raw`
import json, os, select, sys, termios, tty
cfg = os.path.expanduser('~/.claude')
os.makedirs(os.path.join(cfg, 'sessions'), exist_ok=True)
json.dump({'pid': os.getpid(), 'sessionId': 's2', 'status': 'idle'}, open(os.path.join(cfg, 'sessions', '%d.json' % os.getpid()), 'w'))
MJ = os.path.expanduser('~/menu.json')
rule = '─' * 40
menu, cur, line, ticked = None, 1, '', set()
def draw():
    out = [] if menu and menu.get('bare') else ['● 물어볼 것이 있습니다.', '']
    if menu and menu.get('digit') == 'tick':
        k = len(menu['options'])
        out += [rule] + menu['head'] + ['']
        out += ['%s %d. [%s] %s' % ('❯' if i + 1 == cur else ' ', i + 1, '✔' if i + 1 in ticked else ' ', o) for i, o in enumerate(menu['options'])]
        out += [('❯' if cur == k + 1 else ' ') + '    Submit', rule, '%s %d. Chat about this' % ('❯' if cur == k + 2 else ' ', k + 1), '', 'Enter to select · ↑/↓ to navigate · Esc to cancel']
    elif menu:
        out += [rule] + menu['head'] + ['']
        out += ['%s %d. %s' % ('❯' if i + 1 == cur else ' ', i + 1, o) for i, o in enumerate(menu['options'])]
        if not menu.get('nofoot'):  # the review screen of a multi-question AskUserQuestion has none
            out += ['', 'Enter to select · ↑/↓ to navigate · Esc to cancel']
    else:
        out += [rule, '❯ ' + line, rule, '  status']
    sys.stdout.write('\x1b[2J\x1b[H' + '\r\n'.join(out))
    sys.stdout.flush()
def pick(n):
    global menu
    open(os.path.expanduser('~/stub-chosen'), 'a').write(menu['options'][n - 1] + '\n')
    menu = None
    os.remove(MJ)
tty.setraw(0)
draw()
while True:
    if menu is None and os.path.exists(MJ):
        menu, cur, ticked = json.load(open(MJ)), 1, set()
        draw()
    if not select.select([0], [], [], 0.2)[0]:
        continue
    c = os.read(0, 1)
    if not menu:
        if c == b'\x7f':
            line = line[:-1]
        elif c.isalnum():
            line += c.decode()
        draw()
        continue
    if menu.get('digit') == 'none':
        continue
    if menu.get('digit') == 'tick':
        k = len(menu['options'])
        if c == b'\x1b':
            c += os.read(0, 2)
        if c == b'\x1b[B':
            cur = min(cur + 1, k + 2)
        elif c == b'\x1b[A':
            cur = max(cur - 1, 1)
        elif c.isdigit() and 1 <= int(c) <= k and not menu.get('stuck'):
            ticked ^= {int(c)}
        elif c in (b'\r', b'\n') and cur <= k:
            ticked ^= {cur}
        elif c in (b'\r', b'\n') and cur == k + 1:
            open(os.path.expanduser('~/stub-chosen'), 'a').write('ticked: ' + ', '.join(menu['options'][i - 1] for i in sorted(ticked)) + '\n')
            menu = None
            os.remove(MJ)
        draw()
        continue
    if c.isdigit() and 1 <= int(c) <= len(menu['options']):
        if menu.get('digit') == 'vanish':
            menu, line = None, line + c.decode()
            os.remove(MJ)
        elif menu.get('digit') == 'select':
            pick(int(c))
        else:
            cur = int(c)
    elif c in (b'\r', b'\n'):
        pick(cur)
    draw()
`;

test('choose on a private tmux: guards first, the option pressed, the menu checked gone, every request logged', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-choose-live-'));
  const H = (...x) => path.join(home, ...x);
  const env = { ...process.env, WA_TEST_HOME: home };
  const sh = (script) => execFileSync(path.join(__dirname, 'fake-ssh'), ['-T', 'tester@localhost', 'sh'], { input: script, env, encoding: 'utf8' });
  t.after(() => {
    if (fs.existsSync(H('tmux'))) { try { sh('tmux kill-server 2>/dev/null; true'); } catch { /* gone */ } }
    rmTree(home);
  });
  for (const d of ['bin', 'stub']) fs.mkdirSync(H(d), { recursive: true });
  fs.copyFileSync(fs.realpathSync(execFileSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).trim()), H('stub', 'claude'));
  fs.chmodSync(H('stub', 'claude'), 0o755);
  fs.writeFileSync(H('stub', 'stub.py'), MENU_STUB);
  fs.writeFileSync(H('bin', 'claude'), `#!/bin/sh\nexec "${home}/stub/claude" "${home}/stub/stub.py" "$@"\n`, { mode: 0o755 });
  const P = require('../lib/phone');
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await pause(100); } throw new Error('timed out'); };
  const read = (f) => (fs.existsSync(H(f)) ? fs.readFileSync(H(f), 'utf8') : '');
  const capture = () => sh(`tmux capture-pane -p -J -t '${pane}'`); // the screen only: cleared screens go to the history
  // What the phone sends: the menu as the PC's menuOf read it (or, without a menu, made up), option n.
  let seen = null;
  const pick = (n, over = {}) => {
    const m = seen || { title: 'x', question: '', options: [{ label: 'Yes' }] };
    const req = { verb: 'choose', pane, n, label: (m.options[n - 1] || { label: 'Chat about this' }).label, title: m.title, question: m.question, labels: m.options.map((o) => o.label), ...over };
    return act.parse(sh(act.script(req)));
  };
  const show = async (menu) => {
    fs.writeFileSync(H('menu.json'), JSON.stringify(menu));
    await until(() => /Enter to select|Review your answers/.test(capture()));
    seen = P.menuOf(sh(`tmux capture-pane -p -J -t '${pane}' -S -80`));
    assert.ok(seen, 'the PC reads it');
  };
  const ASK = { head: [' ☐ 응답 코드', '', '│ 어떤 코드를 쓸까요?'], options: ['400 Bad Request', '422 Unprocessable Entity', 'Type something.'], digit: 'move' };

  sh("tmux new-session -d -s alpha -x 120 -y 30 'bash --noprofile --norc'");
  const pane = sh("tmux display -p -t '=alpha:' '#{pane_id}'").trim();
  assert.strictEqual(pick(1).reason, 'noclaude', 'a shell is not an agent');
  sh(`tmux send-keys -t '${pane}' 'claude' Enter`);
  await until(() => sh(`tmux display -p -t '${pane}' '#{pane_current_command}'`).trim() === 'claude' && /❯ /.test(capture()));
  assert.strictEqual(pick(1).reason, 'nomenu');

  await show(ASK);
  assert.strictEqual(pick(2, { label: '400 Bad Request' }).reason, 'changed', 'option 2 is another one now');
  assert.strictEqual(pick(4).reason, 'changed', 'no option 4');
  assert.strictEqual(pick(2, { question: '어떤 코드를 쓸까요? 지금 바로' }).reason, 'changed', 'the same option label in another question');
  assert.strictEqual(pick(2, { labels: ['400 Bad Request', '422 Unprocessable Entity'] }).reason, 'changed', 'another list of options');
  assert.strictEqual(pick(3).reason, 'typing');
  sh(`tmux copy-mode -t '${pane}'`);
  assert.strictEqual(pick(2).reason, 'copymode');
  sh(`tmux send-keys -t '${pane}' -X cancel`);
  assert.strictEqual(read('stub-chosen'), '', 'nothing pressed so far');
  const ok = pick(2);
  assert.deepStrictEqual([ok.ok, ok.message], [true, '폰에서 선택: 422 Unprocessable Entity'], ok.message);
  assert.strictEqual(read('stub-chosen'), '422 Unprocessable Entity\n', 'the digit moved the cursor, Enter chose it');

  await show({ head: [' Bash command', '', '   git status', '', ' Do you want to proceed?'], options: ['Yes', "Yes, and don't ask again for git status commands", 'No'], digit: 'select' });
  assert.strictEqual(pick(2, { mode: 'auto' }).reason, 'persist', 'the assistant on its own never gives a lasting grant');
  assert.ok(pick(1).ok, 'a digit that selects at once: no Enter after it');
  assert.strictEqual(read('stub-chosen'), '422 Unprocessable Entity\nYes\n');
  await until(() => /❯ \s*$/m.test(capture()));

  const answer = async (key) => { sh(`tmux send-keys -t '${pane}' ${key}`); await until(() => !fs.existsSync(H('menu.json'))); }; // at the PC
  await show({ head: [' Bash command', '', '   python3 run.py --job=dep', '   loy_prod', '', ' Do you want to proceed?'], options: ['Yes', 'No'], digit: 'select' });
  assert.strictEqual(pick(2, { mode: 'auto' }).reason, 'blocked', 'the assistant on its own does not answer a deploy, wrapped or not');
  assert.ok(pick(1).ok, 'the person\'s own pick on the phone is their approval: a deploy goes too');
  await until(() => !fs.existsSync(H('menu.json')));
  await show({ head: [' Bash command', '', '   ./run.sh', '', ' Do you want to proceed?'], options: ['Yes', 'No'], digit: 'select', bare: true });
  sh(`tmux clear-history -t '${pane}'`); // the earlier screens, scrolled away, are not in the capture either
  assert.strictEqual(pick(1, { mode: 'auto' }).reason, 'toolong', 'nothing of Claude above it: the assistant cannot check it whole');
  await answer('2');
  await show({ head: [' ☐ 기능', '', '│ 어떤 기능을 넣을까요?'], options: ['[ ] 로그인', '[ ] 검색'], digit: 'select' });
  assert.strictEqual(pick(1).reason, 'multi', 'one option alone is not how a multi-select is answered');
  await answer('1');
  // A multi-select (keys as Claude Code 2.1 takes them, digit 'tick'): the boxes set to exactly ns, then Submit.
  const many = (ns, over = {}) => pick(1, { n: undefined, ns, label: ns.map((n) => seen.options[n - 1].label.replace(/^\[.\] /, '')).join(', '), ...over });
  const MULTI = { head: ['←  ☐ 기능  ✔ Submit  →', '', '│ 어떤 기능을 넣을까요?'], options: ['로그인', '검색', '알림', 'Type something'], digit: 'tick' };
  await show(MULTI);
  assert.deepStrictEqual(seen.options.map((o) => [o.label, o.hint]), [['[ ] 로그인', ''], ['[ ] 검색', ''], ['[ ] 알림', ''], ['[ ] Type something', ''], ['Chat about this', '']],
    'the Submit line is no hint');
  assert.strictEqual(many([4]).reason, 'typing', 'a written answer: at the PC');
  assert.strictEqual(many([1], { mode: 'auto' }).reason, 'multi', 'the assistant on its own does not tick boxes');
  assert.strictEqual(many([1], { labels: ['로그인', '검색'] }).reason, 'changed', 'another list of options');
  sh(`tmux send-keys -t '${pane}' 2`); // ticked at the PC meanwhile: the phone's picks still decide, box by box
  await until(() => /\[✔\] 검색/.test(capture()));
  const two = many([1, 3]);
  assert.ok(two.ok, two.message);
  assert.strictEqual(two.message, '폰에서 선택: 로그인, 알림');
  assert.match(read('stub-chosen'), /ticked: 로그인, 알림\n$/, '2 unticked, 1 and 3 ticked, then Submit');
  await show({ ...MULTI, head: ['←  ☐ 기능  ✔ Submit  →', '', '│ 무엇을 끌까요?'] });
  sh(`tmux send-keys -t '${pane}' Down`); // the cursor elsewhere: ↓ from where it is
  await until(() => /❯ 2\./.test(capture()));
  seen = P.menuOf(sh(`tmux capture-pane -p -J -t '${pane}' -S -80`));
  const one = many([3]);
  assert.ok(one.ok, one.message);
  assert.match(read('stub-chosen'), /ticked: 알림\n$/);
  await show({ ...MULTI, stuck: true });
  assert.strictEqual(many([2]).reason, 'notsent', 'a box that does not tick: stopped before Submit');
  assert.ok(/❯ 1\. \[ \] 로그인/.test(capture()) && !/ticked: 검색/.test(read('stub-chosen')), 'nothing answered, the cursor not moved');
  await answer('Down Down Down Down Enter');
  await show({ head: ['←  ☒ 첫째  ☒ 둘째  ✔ Submit  →', '', 'Review your answers', '', ' │ ● 첫째 질문?', '   → 예 (Recommended)'],
    options: ['Submit answers', 'Cancel'], digit: 'move', nofoot: true });
  assert.strictEqual(seen.title, 'Review your answers');
  const sub = pick(1);
  assert.ok(sub.ok, sub.message);
  assert.match(read('stub-chosen'), /Submit answers\n$/, 'the review screen without a footer: the digit, then Enter');
  await show({ head: [' Bash command', '', '   ls', '', ' Do you want to proceed?'], options: ['Yes', 'No'], digit: 'vanish' });
  assert.strictEqual(pick(1).reason, 'notsent', 'the menu went before the key, which went into the input box');
  await until(() => /^❯ \s*$/m.test(capture()));
  await show({ ...ASK, digit: 'none' });
  assert.strictEqual(pick(1).reason, 'notsent', 'keys that do nothing: refused, not assumed');
  assert.ok(/응답 코드/.test(capture()), 'and the menu is still there');

  const log = read('.work-all/assistant/actions.jsonl').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(log.map((e) => `${e.verb} ${e.ok ? 'ok' : e.reason}`), ['choose noclaude', 'choose nomenu', 'choose changed', 'choose changed', 'choose changed',
    'choose changed', 'choose typing', 'choose copymode', 'choose ok', 'choose persist', 'choose ok', 'choose blocked', 'choose ok', 'choose toolong', 'choose multi', 'choose typing', 'choose multi', 'choose changed', 'choose ok', 'choose ok', 'choose notsent',
    'choose ok', 'choose notsent', 'choose notsent']);
  assert.deepStrictEqual([log[8].n, log[8].text, log[8].label], [2, '422 Unprocessable Entity', '422 Unprocessable Entity']);
});

test('suggestions: what each item can be handed over as, and none of their texts is refused by the guards', () => {
  const R = require('../renderer/assistant');
  const tree = [{ key: 'alpha', name: 'alpha', session: 'alpha', main: '/h/project/alpha', worktrees: [{ dir: '/h/project/alpha-wt-1', label: 'wt-1' }],
    windows: [{ index: 0, name: 'claude', agents: [{ pane: '%7' }], awaiting: { app: 'Claude', event: 'stop', at: 1 } },
      { index: 1, name: 'ask', agents: [{ pane: '%8' }], awaiting: { app: 'Claude', event: 'prompt', at: 1 } },
      { index: 2, name: 'two', agents: [{ pane: '%9' }, { pane: '%10' }], awaiting: { app: 'Claude', event: 'stop', at: 1 } },
      { index: 3, name: 'cx', agents: [{ pane: '%11' }], awaiting: { app: 'Codex', event: 'stop', at: 1 } }] }];
  const git = (kind, dir = '/h/project/alpha-wt-1') => ({ kind, dir, repo: '/h/project/alpha', branch: 'feature/1-x' });
  const s = (item) => R.suggestions(tree, item);
  const w = (i) => s({ kind: 'waiting', session: 'alpha', window: i });
  assert.deepStrictEqual(w(0).map((x) => [x.verb, x.pane, x.tier]), [['send', '%7', 'auto'], ['send', '%7', 'auto']]);
  assert.deepStrictEqual([w(1), w(2), w(3)], [[], [], []], 'a question on screen, two agents, or Codex: nothing to send');
  assert.deepStrictEqual(s(git('unpushed')).map((x) => [x.verb, x.session, x.dir, x.kind, x.tier]), [['dispatch', 'alpha', '/h/project/alpha-wt-1', 'claude', 'auto']]);
  assert.strictEqual(s(git('merged'))[0].dir, '/h/project/alpha', 'cleaning a worktree runs from its repo');
  assert.strictEqual(s(git('missing', '/elsewhere/x'))[0].dir, '/h/project/alpha');
  assert.deepStrictEqual(s({ kind: 'dirty', dir: '/other', repo: '/other' }), [], 'outside every project: nothing');
  const all = [...w(0), ...['unpushed', 'dirty', 'merged', 'merged-main', 'behind', 'missing'].flatMap((k) => s(git(k)))];
  assert.strictEqual(all.length, 8);
  for (const x of all) assert.strictEqual(py('text_blocker', py('clean', x.text)), null, x.label);
});

test('paths_last: leading paths of existing files go to the end; a slash command or a missing path stays', () => {
  const f = path.join(tmp, 'clip 1.png');
  fs.writeFileSync(f, 'x');
  const g = path.join(tmp, 'b.png');
  fs.writeFileSync(g, 'x');
  assert.strictEqual(py('paths_last', `${g} 이거 봐줘`), `이거 봐줘 ${g}`);
  assert.strictEqual(py('paths_last', `'${f}' ${g} 둘 다`), `둘 다 '${f}' ${g}`);
  assert.strictEqual(py('paths_last', `${g} `), `첨부한 파일: ${g}`);
  assert.strictEqual(py('paths_last', '/compact'), '/compact');
  const bare = path.join(tmp, 'init');
  fs.writeFileSync(bare, 'x');
  assert.strictEqual(py('paths_last', bare), bare, 'a file without an extension may be a command\'s name (/init): left alone');
  assert.strictEqual(py('paths_last', '/nope/x.png 봐줘'), '/nope/x.png 봐줘');
  assert.throws(() => act.script({ verb: 'send', pane: '%1', text: 'x', mode: 'auto', onTyped: 'clear', expect: 'a' }), /onTyped/);
  assert.throws(() => act.script({ verb: 'send', pane: '%1', text: 'x', onTyped: 'drop', expect: 'a' }), /onTyped/);
  assert.match(act.describe({ ok: true, verb: 'send', submitted: 'abc', started: true }), /PC 입력창의 글을 보냈습니다/);
});

test('send on a private tmux: text already in the box comes back, is cleared or sent as it is on request; an upload\'s path goes last', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-act-typed-'));
  const H = (...x) => path.join(home, ...x);
  const env = { ...process.env, WA_TEST_HOME: home };
  const sh = (script) => execFileSync(path.join(__dirname, 'fake-ssh'), ['-T', 'tester@localhost', 'sh'], { input: script, env, encoding: 'utf8' });
  t.after(() => {
    if (fs.existsSync(H('tmux'))) { try { sh('tmux kill-server 2>/dev/null; true'); } catch { /* gone */ } }
    rmTree(home);
  });
  for (const d of ['bin', 'stub', 'project/alpha']) fs.mkdirSync(H(d), { recursive: true });
  fs.copyFileSync(fs.realpathSync(execFileSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).trim()), H('stub', 'claude'));
  fs.chmodSync(H('stub', 'claude'), 0o755);
  fs.writeFileSync(H('stub', 'stub.py'), STUB);
  fs.writeFileSync(H('bin', 'claude'), `#!/bin/sh\nexec "${home}/stub/claude" "${home}/stub/stub.py" "$@"\n`, { mode: 0o755 });
  const run = (req) => act.parse(sh(act.script(req)));
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await pause(100); } throw new Error('timed out'); };
  const read = (f) => (fs.existsSync(H(f)) ? fs.readFileSync(H(f), 'utf8') : '');
  sh(`tmux new-session -d -s alpha -x 120 -y 20 -c "$HOME/project/alpha" 'bash --noprofile --norc'`);
  const pane = sh("tmux display -p -t '=alpha:' '#{pane_id}'").trim();
  sh(`tmux send-keys -t '${pane}' 'claude' Enter`);
  await until(() => sh(`tmux display -p -t '${pane}' '#{pane_current_command}'`).trim() === 'claude' && read('launched.log'));
  await pause(300);

  sh(`tmux send-keys -t '${pane}' -l 'PC에서 쓰던 글'`);
  await pause(300);
  const t1 = run({ verb: 'send', pane, text: '폰 글' });
  assert.deepStrictEqual([t1.reason, t1.typed, t1.clearable], ['typed', 'PC에서 쓰던 글', true]);
  assert.strictEqual(run({ verb: 'send', pane, text: '폰 글', onTyped: 'clear', expect: '다른 글' }).reason, 'typed', 'only the text the person saw is erased');
  const cleared = run({ verb: 'send', pane, text: '폰 글', onTyped: 'clear', expect: 'PC에서 쓰던 글' });
  assert.ok(cleared.ok, cleared.message);
  assert.strictEqual(read('stub-sent'), '폰 글\n');

  await until(() => { const r = sh(`tmux capture-pane -p -t '${pane}'`); return /^❯\s*$/m.test(r); });
  sh(`tmux send-keys -t '${pane}' -l 'PC 둘'`);
  await pause(300);
  const sub = run({ verb: 'send', pane, text: '폰 셋', onTyped: 'submit', expect: 'PC 둘' });
  assert.deepStrictEqual([sub.ok, sub.submitted, sub.started], [true, 'PC 둘', true], sub.message);
  assert.strictEqual(read('stub-sent'), '폰 글\nPC 둘\n', 'the PC text went, not the phone\'s');

  fs.writeFileSync(H('clip.png'), 'x');
  await pause(300);
  const img = run({ verb: 'send', pane, text: `${H('clip.png')} 이거 봐줘` });
  assert.ok(img.ok, img.message);
  assert.strictEqual(read('stub-sent'), `폰 글\nPC 둘\n이거 봐줘 ${H('clip.png')}\n`);
  assert.strictEqual(run({ verb: 'send', pane, text: '/compact' }).reason, 'leading', 'a slash command is still not typed');
});

test('type on a private tmux: a clicked ! command goes into the empty box of the Claude under the click, never with Enter', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-act-type-'));
  const H = (...x) => path.join(home, ...x);
  const env = { ...process.env, WA_TEST_HOME: home };
  const sh = (script) => execFileSync(path.join(__dirname, 'fake-ssh'), ['-T', 'tester@localhost', 'sh'], { input: script, env, encoding: 'utf8' });
  t.after(() => {
    if (fs.existsSync(H('tmux'))) { try { sh('tmux kill-server 2>/dev/null; true'); } catch { /* gone */ } }
    rmTree(home);
  });
  for (const d of ['bin', 'stub']) fs.mkdirSync(H(d), { recursive: true });
  fs.copyFileSync(fs.realpathSync(execFileSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).trim()), H('stub', 'claude'));
  fs.chmodSync(H('stub', 'claude'), 0o755);
  fs.writeFileSync(H('stub', 'stub.py'), STUB);
  fs.writeFileSync(H('bin', 'claude'), `#!/bin/sh\nexec "${home}/stub/claude" "${home}/stub/stub.py" "$@"\n`, { mode: 0o755 });
  const run = (req) => act.parse(sh(act.script(req)));
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await pause(100); } throw new Error('timed out'); };
  const read = (f) => (fs.existsSync(H(f)) ? fs.readFileSync(H(f), 'utf8') : '');

  // A Claude on the left (columns 0..59), a shell on the right.
  sh(`tmux new-session -d -s gamma -x 120 -y 20 -c "$HOME" 'bash --noprofile --norc'`);
  sh(`tmux split-window -h -l 59 -t '=gamma:' 'bash --noprofile --norc'`);
  const window = Number(sh("tmux display -p -t '=gamma:' '#{window_index}'").trim());
  const [left] = sh("tmux list-panes -t '=gamma:' -F '#{pane_id}'").trim().split('\n');
  sh(`tmux send-keys -t '${left}' "STUB_SAY='! echo hi; there' claude" Enter`);
  await until(() => sh(`tmux display -p -t '${left}' '#{pane_current_command}'`).trim() === 'claude' && read('launched.log'));
  await pause(300);
  const top = Number(sh(`tmux display -p -t '${left}' '#{pane_top}'`).trim()); // under a pane border line when it has one
  const type = (x, text) => run({ verb: 'type', session: 'gamma', window, x, y: top, text });

  assert.throws(() => act.script({ verb: 'type', session: 'gamma', window, x: 2, y: 0, text: 'echo hi' }), /not a ! command/);
  assert.strictEqual(type(80, '! echo hi; there').reason, 'noclaude', 'the pane under the click is a shell');
  assert.strictEqual(type(2, '! rm -rf ~').reason, 'nocmd', 'only a command on that pane\'s screen');
  const ok = type(2, '! echo hi; there');
  assert.ok(ok.ok, ok.message);
  assert.strictEqual(ok.message, '입력창에 넣었습니다. 확인하고 Enter를 누르세요');
  const box = sh(`tmux capture-pane -p -t '${left}'`).split('\n')[3];
  assert.strictEqual(box.trimEnd(), '! echo hi; there', 'in shell mode, as typed');
  assert.strictEqual(read('stub-sent'), '', 'never Enter');
  assert.strictEqual(type(2, '! echo hi; there').reason, 'typed', 'not into a box holding text');
  assert.strictEqual(read('.work-all/assistant/actions.jsonl'), '', 'a click in a terminal is not one of the assistant\'s requests');
  sh(`tmux send-keys -t '${left}' Enter`);
  await until(() => read('stub-sent'));
  assert.strictEqual(read('stub-sent'), '!echo hi; there\n', 'the person\'s Enter runs it in shell mode');
});
