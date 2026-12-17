'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const rmTree = require('./rmtree');
const { execFileSync, spawnSync } = require('child_process');
const r = require('../lib/remote');

const profile = { ssh: { host: 'server.example', user: 'me', port: 2222, identityFile: '' }, paths: { work: '/usr/local/bin/work' } };

test('sshArgs builds options, port and target', () => {
  const a = r.sshArgs(profile, { tty: true });
  assert.strictEqual(a[0], '-t');
  assert.deepStrictEqual(a.slice(1, 3), ['-p', '2222']);
  assert.strictEqual(a[a.length - 1], 'me@server.example');
  assert.ok(!a.includes('-i'));
  assert.ok(!a.includes('BatchMode=yes'), 'an interactive tab may still ask for a password');
  const bg = r.sshArgs(profile, { tty: false });
  assert.strictEqual(bg[0], '-T');
  assert.ok(bg.includes('BatchMode=yes'), 'background channels never prompt');
  assert.strictEqual(r.sshArgs({ ...profile, ssh: { ...profile.ssh, host: 'my_alias' } }, { tty: true }).pop(), 'me@my_alias');
  const withKey = r.sshArgs({ ...profile, ssh: { ...profile.ssh, identityFile: 'C:\\Users\\me\\.ssh\\id' } }, { tty: true });
  assert.ok(withKey.includes('C:\\Users\\me\\.ssh\\id'));
});

test('sshArgs rejects unsafe host, user and port', () => {
  assert.throws(() => r.sshArgs({ ssh: { host: '-oProxyCommand=x', user: 'me' } }, { tty: true }));
  assert.throws(() => r.sshArgs({ ssh: { host: 'h', user: 'me;rm' } }, { tty: true }));
  assert.throws(() => r.sshArgs({ ssh: { host: 'h', user: '-Fx' } }, { tty: true }));
  assert.throws(() => r.sshArgs({ ssh: { host: 'h', user: 'me', port: 70000 } }, { tty: true }));
});

test('probeScript runs work all only when asked', () => {
  assert.match(r.probeScript(profile, { withWorkAll: false }), /#\{pane_current_command\}\t#\{pane_active\}\t#\{pane_id\}\t#\{window_id\}\t#\{pane_current_path\}'/);
  assert.match(r.probeScript(profile, { withWorkAll: true }), /'\/usr\/local\/bin\/work' all/);
  assert.doesNotMatch(r.probeScript(profile, { withWorkAll: false }), / all /);
  assert.doesNotMatch(r.probeScript({ paths: { work: "/x';y" } }, { withWorkAll: true }), / all /);
});

test('parseProbe groups panes into sessions and windows', () => {
  const out = r.parseProbe([
    'P\talpha-web\t1\tclaude\tbash\t0\t%1\t/h/project/alpha-web',
    'P\talpha-web\t1\tclaude\tclaude\t1\t%2\t/h/project/alpha-web-wt-ID-1\r',
    'P\talpha-web\t1\tclaude\tclaude\t0\t%3\t/h/project/alpha-web',
    'P\talpha-web\t2\tshell\tbash\t1\t%4\t/h/project/a\tb', // a tab in the path stays in it
    'P\talpha-web\t3\tcodex\tcodex\t1\tx5\t/h/project/alpha-web', // not a pane id: no active pane
    'P\talpha-web\t4\told\tbash\t/h/project/alpha-web', // the format before the pane fields
    'P\talpha-web\t5\t새 창\tbash\t1\t%7\t@12\t/h/project/alpha-web', // with the window id
    'P\tbad name\t1\tx\tbash\t1\t%6\t/h',
    'WA_CUR=alpha-web:1', '',
  ].join('\n'));
  assert.deepStrictEqual(out, [{ session: 'alpha-web', windows: [
    { index: 1, id: null, name: 'claude', claude: true, codex: false, claudePanes: 2, codexPanes: 0, activePane: '%2', dir: '/h/project/alpha-web-wt-ID-1', paths: ['/h/project/alpha-web', '/h/project/alpha-web-wt-ID-1'] },
    { index: 2, id: null, name: 'shell', claude: false, codex: false, claudePanes: 0, codexPanes: 0, activePane: '%4', dir: '/h/project/a\tb', paths: ['/h/project/a\tb'] },
    { index: 3, id: null, name: 'codex', claude: false, codex: true, claudePanes: 0, codexPanes: 1, activePane: null, dir: null, paths: ['/h/project/alpha-web'] },
    { index: 5, id: '@12', name: '새 창', claude: false, codex: false, claudePanes: 0, codexPanes: 0, activePane: '%7', dir: '/h/project/alpha-web', paths: ['/h/project/alpha-web'] },
  ] }]);
});

test('renameWindowScript and killWindowScript: by window id, checked against the session, the name base64 only', () => {
  const s = r.renameWindowScript('alpha-web', '@12', "주간 '보고' $(x)");
  assert.match(s, /tmux display -p -t '@12' '#\{session_name\}'/);
  assert.match(s, /= 'alpha-web' \]/);
  assert.ok(!s.includes('보고') && !s.includes('$(x)'), 'the name never appears as shell text');
  assert.match(s, /automatic-rename off/);
  assert.match(r.killWindowScript('alpha-web', '@3'), /tmux kill-window -t '@3'/);
  for (const bad of [['alpha web', '@1'], ['a', '1'], ['a', '@1;x'], ['a', "@1'"]]) assert.throws(() => r.killWindowScript(...bad), String(bad));
  assert.throws(() => r.renameWindowScript('a', '@1', '  '), /1~40자/);
  assert.throws(() => r.renameWindowScript('a', '@1', '가'.repeat(41)), /1~40자/);
});

test('buildTree groups by repo, names by origin and links worktrees to windows', () => {
  const out = [
    'R\t/h/project',
    'D\t/h/project/beta-api-ci-source-ID-9\t/h/project/beta-api-ci-source-ID-9\thttps://git.example/aps/beta-api.git\t1',
    'D\t/h/project/beta-api-wt-ID-9\t/h/project/beta-api-ci-source-ID-9\thttps://git.example/aps/beta-api.git\t1',
    'D\t/h/project/alpha-web\t/h/project/alpha-web\t\t1',
    'D\t/h/project/alpha-web-wt-ID-2\t/h/project/alpha-web\t\t1',
    'D\t/h/project/notes\t/h/project/notes\t\t0\r',
    'D\t/h/data/elsewhere\t/h/data/elsewhere\t\t0',
    'D\t/h/project/bad dir\t/h/project/bad dir\t\t0',
    'D\t/h/project/old\t/h/project/old\t', // the 4-field line of an older script
    'D\t/h/project/x\t/h/project/x\t\tyes',
  ].join('\n');
  const dirs = r.parseProjects(out);
  assert.strictEqual(dirs.length, 6);
  assert.deepStrictEqual(dirs[4], { dir: '/h/project/notes', main: '/h/project/notes', origin: '', git: false });
  assert.strictEqual(r.parseProjectRoot(out), '/h/project');
  assert.strictEqual(r.parseProjectRoot('D\tx'), null);
  assert.strictEqual(r.parseProjectRoot("R\t/h/pro ject"), null);
  const sessions = [
    { session: 'alpha-web', windows: [{ index: 1, name: 'claude', claude: true, paths: ['/h/project/alpha-web-wt-ID-2'] }] },
    { session: 'misc', windows: [{ index: 1, name: 'shell', claude: false, paths: ['/h'] }] },
  ];
  const tree = r.buildTree(sessions, dirs, '/h/project');
  assert.deepStrictEqual(tree.map((p) => [p.name, p.session, p.git, p.deletable]),
    [['alpha-web', 'alpha-web', true, false], ['beta-api', 'beta-api-ci-source-ID-9', true, false], ['elsewhere', 'elsewhere', false, false],
      ['misc', 'misc', false, false], ['notes', 'notes', false, true]]);
  assert.ok(!r.buildTree([], dirs, null).some((p) => p.deletable), 'nothing is deletable before ~/project is known');
  assert.deepStrictEqual(tree[0].worktrees, [{ dir: '/h/project/alpha-web-wt-ID-2', label: 'ID-2', window: 1 }]);
  assert.deepStrictEqual(tree[1].worktrees, [{ dir: '/h/project/beta-api-wt-ID-9', label: 'ID-9', window: null }]);
  assert.deepStrictEqual(tree[1].windows, []);
  // A name the delete script refuses is never offered; one with '.' is (its script leaves tmux alone).
  const odd = r.buildTree([], r.parseProjects('D\t/h/project/_tmp\t/h/project/_tmp\t\t0\nD\t/h/project/a.b\t/h/project/a.b\t\t0'), '/h/project');
  assert.deepStrictEqual(odd.map((p) => [p.key, p.deletable]).sort(), [['_tmp', false], ['a.b', true]]);
});

test('buildTree: separate clones of one repo make one row, a clone with a tmux session of its own keeps its own row under its folder name', () => {
  const o = 'https://git.example/aps/gamma.git';
  const dirs = r.parseProjects([
    `D\t/h/project/gamma-ci-source-ID-7\t/h/project/gamma-ci-source-ID-7\t${o}\t1`,
    `D\t/h/project/gamma\t/h/project/gamma\t${o}\t1`,
    `D\t/h/project/gamma-wt-ID-3\t/h/project/gamma\t${o}\t1`,
    `D\t/h/project/gamma-copy\t/h/project/gamma-copy\t${o}\t1`,
    `D\t/h/project/gamma-copy-wt-ID-5\t/h/project/gamma-copy\t${o}\t1`,
    'D\t/h/project/delta-a\t/h/project/delta-a\thttps://git.example/aps/delta.git\t1',
    'D\t/h/project/delta-b\t/h/project/delta-b\thttps://git.example/aps/delta.git\t1',
    'D\t/h/project/plain\t/h/project/plain\t\t0',
  ].join('\n'));
  const sessions = [{ session: 'gamma-copy', windows: [{ index: 1, name: 'shell', claude: false, paths: ['/h/project/gamma-copy'] }] }];
  const tree = r.buildTree(sessions, dirs, '/h/project');
  assert.deepStrictEqual(tree.map((p) => [p.name, p.main]), [['delta', '/h/project/delta-a'], ['gamma', '/h/project/gamma'],
    ['gamma-copy', '/h/project/gamma-copy'], ['plain', '/h/project/plain']]);
  assert.deepStrictEqual(tree[1].worktrees.map((w) => [w.label, w.dir]), [['ci-source-ID-7', '/h/project/gamma-ci-source-ID-7'], ['ID-3', '/h/project/gamma-wt-ID-3']]);
  assert.deepStrictEqual(tree[0].worktrees.map((w) => w.label), ['b'], 'no clone named like the project: the first by folder keeps the row');
  assert.deepStrictEqual(tree[2].worktrees.map((w) => w.label), ['ID-5']);
  assert.strictEqual(tree[2].windows.length, 1);
});

test('deleteProjectScript takes a plain folder name and moves it before it ends the session', () => {
  for (const ok of ['notes', 'a.b', 'Notes_2026-x', 'x'.repeat(100)]) assert.ok(r.isFolderName(ok), ok);
  for (const bad of ['', '-x', '.x', '..', 'a/b', '../x', 'a b', "a'b", 'a$b', '보고서', 'x'.repeat(101), null])
    assert.ok(!r.isFolderName(bad), String(bad));
  for (const bad of ['-rf', '..', 'a/b', "x';rm -rf ~;'"]) assert.throws(() => r.deleteProjectScript(bad), /safe set/, bad);
  const s = r.deleteProjectScript('notes-1');
  assert.match(s, /^\(d="\$HOME\/project\/notes-1"\n/);
  assert.match(s, /\)\n$/, 'a subshell: its exit must not end the control channel');
  assert.match(s, /if \[ -L "\$d" \] \|\| \[ ! -d "\$d" \]; then echo WA_ERR=missing; exit 1; fi/);
  assert.match(s, /if \{ \[ -e "\$d\/\.git" \] \|\| \[ -L "\$d\/\.git" \] \|\| \{ \[ -f "\$d\/HEAD" \] && \[ -d "\$d\/objects" \] && \[ -d "\$d\/refs" \]; \} \|\| /);
  assert.match(s, /GIT_CEILING_DIRECTORIES="\$\{d%\/\*\}" git -C "\$d" rev-parse --git-dir >\/dev\/null 2>&1; \}; \}; then echo WA_ERR=git; exit 1; fi/);
  assert.match(s, /t="\$HOME\/\.wa-trash\/notes-1-\$\(date \+%Y%m%d%H%M%S\)"/);
  assert.ok(s.indexOf('mv -T "$d" "$t" || exit 1') < s.indexOf("kill-session -t '=notes-1'"), 'the session ends only after the move');
  assert.match(s, /a=\$\(stat -c %d "\$d"\) && b=\$\(stat -c %d "\$HOME\/\.wa-trash"\) && \[ "\$a" = "\$b" \] \|\| \{ echo WA_ERR=xdev; exit 1; \}/);
  assert.ok(s.indexOf('WA_ERR=xdev') < s.indexOf('mv -T'), 'another file system is refused before anything moves');
  assert.doesNotMatch(r.deleteProjectScript('a.b'), /tmux/, 'no tmux session can have that name');
});

test('attachCommand marks the client and attaches without double quotes', () => {
  const id = '0123456789abcdef';
  const c = r.attachCommand(profile, 'alpha-web', id);
  assert.strictEqual(c, "export WA_ID=0123456789abcdef; exec '/usr/local/bin/work' alpha-web");
  assert.ok(!c.includes('"'));
  assert.strictEqual(r.attachCommand({ paths: {} }, 'x', id), 'export WA_ID=0123456789abcdef; exec tmux new -A -s x');
  assert.throws(() => r.attachCommand(profile, 'a;b', id));
  assert.throws(() => r.attachCommand(profile, 'a', 'x; rm'));
  assert.match(r.findClientScript(id), /grep -qx 'WA_ID=0123456789abcdef'/);
  assert.throws(() => r.findClientScript("x'"));
});

test('switch, select and new-window commands validate their input', () => {
  assert.strictEqual(r.switchCommand('/dev/pts/7', 'alpha-web'), "tmux switch-client -c '/dev/pts/7' -t '=alpha-web'");
  assert.strictEqual(r.switchCommand('/dev/pts/7', 'alpha-web', 4), "tmux switch-client -c '/dev/pts/7' -t '=alpha-web:4'");
  assert.strictEqual(r.selectWindowCommand('alpha-web', 2), "tmux select-window -t '=alpha-web:2'");
  assert.throws(() => r.switchCommand("/dev/pts/7'", 'x'));
  assert.throws(() => r.switchCommand('/dev/pts/7', "x'"));
  assert.throws(() => r.switchCommand('/dev/pts/7', 'x', '1;rm'));
  assert.match(r.newWindowScript('alpha-web', '/h/p/alpha-web', '/h/p/alpha-web-wt-ID-1', 'ID-1'),
    /new-window -d -P -F 'WA_WIN=#\{window_index\}' -t '=alpha-web:' -n 'ID-1' -c '\/h\/p\/alpha-web-wt-ID-1'/);
  assert.throws(() => r.newWindowScript('alpha-web', '/h', "/h/x'y", 'n'));
});

test('a project made from the app takes a tmux-safe name and never reuses a folder or session', () => {
  for (const ok of ['weekly-report', 'a', 'Notes_2026', 'x'.repeat(64)]) assert.ok(r.isProjectName(ok), ok);
  for (const bad of ['', '-x', '_x', 'a.b', 'a:b', 'a b', "a'b", 'a/b', '../x', '보고서', 'alpha-web-wt-ID-1', 'foo__wa0123abcd', 'x'.repeat(65), null])
    assert.ok(!r.isProjectName(bad), String(bad));
  const s = r.newProjectScript('weekly-report');
  assert.match(s, /^\(d="\$HOME\/project\/weekly-report"\n/);
  assert.match(s, /\)\n$/, 'a subshell: its exit must not end the control channel');
  assert.match(s, /if \[ -e "\$d" \] \|\| tmux has-session -t '=weekly-report' 2>\/dev\/null; then echo WA_ERR=exists; exit 1; fi/);
  assert.match(s, /mkdir "\$d" 2>\/dev\/null \|\| \{ echo WA_ERR=exists; exit 1; \}/, 'plain mkdir: a folder made meanwhile is "exists", never reused');
  assert.match(s, /tmux new-session -d -s 'weekly-report' -n shell -c "\$d" \|\| \{ rmdir "\$d"; exit 1; \}/);
  assert.throws(() => r.newProjectScript("x';rm -rf ~;'"));
});

test('parseNotifyLine reads toast-log.py lines, with or without the window and the event kind', () => {
  assert.deepStrictEqual(r.parseNotifyLine('Claude · alpha-web (#4s alpha-web-wt-ID-1)\t작업이 끝났습니다'),
    { app: 'Claude', session: 'alpha-web', window: 4, event: 'stop', pane: null, body: '작업이 끝났습니다' });
  assert.deepStrictEqual(r.parseNotifyLine('Claude · alpha-web (#12n)\t권한 확인 필요: Bash'),
    { app: 'Claude', session: 'alpha-web', window: 12, event: 'prompt', pane: null, body: '권한 확인 필요: Bash' });
  // An older hook: window without the kind, so never a reason to /compact.
  assert.deepStrictEqual(r.parseNotifyLine('Claude · alpha-web (#4 sub-dir)\t작업이 끝났습니다'),
    { app: 'Claude', session: 'alpha-web', window: 4, event: null, pane: null, body: '작업이 끝났습니다' });
  assert.deepStrictEqual(r.parseNotifyLine('Claude · alpha-web (alpha-web-wt-ID-1)\t끝'),
    { app: 'Claude', session: 'alpha-web', window: null, event: null, pane: null, body: '끝' });
  assert.deepStrictEqual(r.parseNotifyLine('Codex · work-all\t권한 확인 필요: shell\r'),
    { app: 'Codex', session: 'work-all', window: null, event: null, pane: null, body: '권한 확인 필요: shell' });
  // A newer hook names its pane after the kind; an older reader of the same line stops at the kind.
  assert.deepStrictEqual(r.parseNotifyLine('Codex · alpha-web (#4s%17 alpha-web-wt-ID-1)\t끝'),
    { app: 'Codex', session: 'alpha-web', window: 4, event: 'stop', pane: '%17', body: '끝' });
  assert.strictEqual(r.parseNotifyLine('Claude · alpha-web (#4n%x)\t끝').pane, null);
  // A Claude turn that went on in Codex (server/codex_fallback.py): kind h.
  assert.deepStrictEqual(r.parseNotifyLine('Codex · alpha-web (#4h%18)\t자동 전환'),
    { app: 'Codex', session: 'alpha-web', window: 4, event: 'handoff', pane: '%18', body: '자동 전환' });
  assert.strictEqual(r.parseNotifyLine('no tab here'), null);
  assert.strictEqual(r.parseNotifyLine('Other · x\tbody'), null);
});

test('grouped sessions of split cells: names, commands, and left out of the probe and notify lines', () => {
  const id = '0123456789abcdef';
  assert.strictEqual(r.groupName('alpha-web', id), 'alpha-web__wa01234567');
  assert.ok(r.isGroup('alpha-web__wa01234567') && !r.isGroup('alpha-web') && !r.isGroup('alpha-web__wa0123'));
  assert.strictEqual(r.realSession('alpha-web__wa01234567'), 'alpha-web');
  assert.strictEqual(r.realSession('alpha-web'), 'alpha-web');
  assert.throws(() => r.groupName('ap.man', id), /valid tmux session name/);
  assert.throws(() => r.groupName('alpha-web', 'xyz'), /16 hex/);
  assert.strictEqual(r.attachGroupCommand('alpha-web', 2, id),
    "export WA_ID=0123456789abcdef; tmux has-session -t '=alpha-web' || exit 1; exec tmux new-session -t '=alpha-web' -s 'alpha-web__wa01234567' \\; " +
    "set-option destroy-unattached on \\; select-window -t '=alpha-web__wa01234567:2'");
  assert.throws(() => r.attachGroupCommand('alpha-web', '2;x', id), /integer/);
  assert.match(r.groupSwitchScript('/dev/pts/3', 'beta-api', 1, id), /switch-client -c '\/dev\/pts\/3' -t '=beta-api__wa01234567:1'/);
  assert.throws(() => r.groupSwitchScript('pts/3', 'beta-api', 1, id), /device path/);
  assert.match(r.groupCleanupScript(id), /__wa01234567\$/);
  assert.match(r.groupCleanupScript(), /\^0 /);
  // The probe lists every pane once per session, groups included: only the real session counts.
  const out = r.parseProbe('P\talpha-web\t1\tclaude\tclaude\t1\t%1\t/h\nP\talpha-web__wa01234567\t1\tclaude\tclaude\t1\t%1\t/h\n');
  assert.deepStrictEqual(out.map((s) => s.session), ['alpha-web']);
  // The hook names the session tmux picks for the pane, which may be a cell's group.
  assert.strictEqual(r.parseNotifyLine('Claude · alpha-web__wa01234567 (#4s)\t끝').session, 'alpha-web');
});

test('classifySshError maps ssh messages', () => {
  assert.strictEqual(r.classifySshError('me@h: Permission denied (publickey).'), 'nokey');
  assert.strictEqual(r.classifySshError('Host key verification failed.'), 'hostkey');
  assert.strictEqual(r.classifySshError('ssh: Could not resolve hostname x'), 'unreachable');
  assert.strictEqual(r.classifySshError(''), null);
});

test('configEnv puts CLAUDE_CONFIG_DIR / CODEX_HOME in front only for a folder other than the default', () => {
  assert.strictEqual(r.configEnv('claude', undefined), '');
  assert.strictEqual(r.configEnv('claude', '.claude'), '', 'never for ~/.claude: it would move ~/.claude.json');
  assert.strictEqual(r.configEnv('codex', '.codex'), '');
  assert.strictEqual(r.configEnv('claude', '.claude-2'), 'CLAUDE_CONFIG_DIR="$HOME/.claude-2" ');
  assert.strictEqual(r.configEnv('codex', '.codex-2'), 'CODEX_HOME="$HOME/.codex-2" ');
  for (const bad of ['..', '.', 'claude-2', '.a/b', ".a'b", '.a b', '.$(x)', '~/.claude-2', '.' + 'x'.repeat(41)])
    assert.throws(() => r.configEnv('claude', bad), /config folder/, bad);
  assert.throws(() => r.configEnv('shell', '.x'), /unknown agent/);
});

test('agentWindowScript runs in a subshell and types the fixed command', () => {
  const s = r.agentWindowScript('alpha-web', '/h/p/alpha-web', '/h/p/alpha-web', 'claude');
  assert.match(s, /^\(tmux has-session/);
  assert.match(s, /\)\n$/, 'a subshell: its exit must not end the control channel');
  assert.match(s, /-l 'claude --dangerously-skip-permissions'/);
  assert.doesNotMatch(r.agentWindowScript('alpha-web', '/h', '/h', 'shell'), /send-keys/);
  // Another account: its config folder in front, only when it is not the default.
  assert.match(r.agentWindowScript('alpha-web', '/h', '/h', 'claude', '.claude-2'), /-l 'CLAUDE_CONFIG_DIR="\$HOME\/\.claude-2" claude --dangerously-skip-permissions'/);
  assert.match(r.agentWindowScript('alpha-web', '/h', '/h', 'claude', '.claude'), /-l 'claude --dangerously-skip-permissions'/);
  assert.match(r.agentWindowScript('alpha-web', '/h', '/h', 'codex', '.codex-work'), /-l 'CODEX_HOME="\$HOME\/\.codex-work" codex --dangerously-bypass-approvals-and-sandbox'/);
  assert.throws(() => r.agentWindowScript('alpha-web', '/h', '/h', 'claude', ".x';rm -rf ~;'"), /config folder/);
  // A session with no project folder: never made again, the window in the session's start folder.
  const lone = r.agentWindowScript('alice', null, null, 'shell');
  assert.match(lone, /\|\| \{ echo WA_ERR=gone; exit 1; \}/);
  assert.doesNotMatch(lone, /new-session/);
  assert.match(lone, /-c '#\{session_path\}'/);
  assert.throws(() => r.agentWindowScript('alice', null, '/h/x', 'shell'), /project folder/);
});

test('the scripts that exit on a failure leave the control channel running', async (t) => {
  const { ControlChannel } = require('../lib/control');
  const accounts = require('../lib/accounts');
  const usage = require('../lib/usage');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sub-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), r.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(() => ch.close());
  // The channel's shell keeps functions: every tmux call fails, and python3 is not found.
  await ch.run('tmux() { return 1; }; command() { return 1; }');
  const proc = ch.proc;
  for (const s of [r.agentWindowScript('x', '/h', '/h', 'claude'), accounts.agentSetupScript(['claude']), accounts.loginWindowScript('codex', '.codex-2'), usage.SCRIPT]) {
    const res = await ch.run(s);
    assert.doesNotMatch(res.out, /WA_WIN=\d/);
    assert.strictEqual(ch.proc, proc, 'the same shell');
  }
  assert.strictEqual((await ch.run('echo alive')).out.trim(), 'alive');
});

test('deleteProjectScript moves a plain folder to ~/.wa-trash, ends its sessions and refuses the rest', async (t) => {
  const { ControlChannel } = require('../lib/control');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-del-'));
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), r.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(async () => {
    await ch.run('tmux kill-server 2>/dev/null').catch(() => {}); // fake-ssh's tmux: the private socket under home
    ch.close();
    rmTree(home);
  });
  const p = (...x) => path.join(home, 'project', ...x);
  fs.mkdirSync(p('notes', 'sub'), { recursive: true });
  fs.writeFileSync(p('notes', 'sub', 'a.txt'), 'kept');
  fs.mkdirSync(p('repo', '.git'), { recursive: true });
  fs.mkdirSync(p('wt'));
  fs.writeFileSync(p('wt', '.git'), 'gitdir: /x/.git/worktrees/wt\n');
  fs.mkdirSync(path.join(home, 'outside'));
  fs.symlinkSync(path.join(home, 'outside'), p('link'));
  // Git without a .git folder: a bare repo with a worktree, a --separate-git-dir checkout and its git dir.
  // The home itself is a repo too (dotfiles): that must not make every folder git.
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, stdio: 'ignore' });
  git(home, 'init', '-q');
  git(p(), 'init', '-q', '--bare', 'foo.git');
  git(p(), 'clone', '-q', 'foo.git', path.join(home, 'seed'));
  git(path.join(home, 'seed'), 'commit', '-q', '--allow-empty', '-m', 'init');
  git(path.join(home, 'seed'), 'push', '-q', 'origin', 'HEAD:main');
  git(p('foo.git'), 'remote', 'add', 'origin', 'https://git.example/team/foo.git');
  git(p('foo.git'), 'worktree', 'add', '-q', p('foo-wt-1'), 'main');
  git(p(), 'init', '-q', '--separate-git-dir', p('sepgit'), 'sep');
  const scan = (await ch.run(r.projectsScript())).out;
  const tree = r.buildTree([], r.parseProjects(scan), r.parseProjectRoot(scan));
  const got = (k) => { const x = tree.find((y) => y.key === k); return x && [x.git, x.deletable, x.worktrees.map((w) => w.label)]; };
  assert.deepStrictEqual(got('foo.git'), [true, false, ['1']], 'a bare repo is git and keeps its worktree (foo-wt-1)');
  assert.strictEqual(tree.find((y) => y.key === 'foo.git').name, 'foo', 'named by the bare repo\'s origin');
  assert.deepStrictEqual(got('sep'), [true, false, []]);
  assert.deepStrictEqual(got('sepgit'), [true, false, []]);
  assert.deepStrictEqual(got('notes'), [false, true, []], 'the repo around ~/project does not count');
  assert.deepStrictEqual(got('repo'), [true, false, []]);
  await ch.run("tmux new-session -d -s notes -c \"$HOME/project/notes\" && tmux new-session -d -t notes -s notes__wa0123abcd && tmux new-session -d -s keep");
  const sessions = async () => (await ch.run("tmux list-sessions -F '#{session_name}'")).out.trim().split('\n').sort();
  assert.deepStrictEqual(await sessions(), ['keep', 'notes', 'notes__wa0123abcd']);
  const proc = ch.proc;

  const res = await ch.run(r.deleteProjectScript('notes'));
  const m = /^WA_TRASH=(.+)$/m.exec(res.out);
  assert.ok(m, res.out);
  assert.match(m[1], new RegExp(`^${home}/\\.wa-trash/notes-\\d{14}$`));
  assert.ok(!fs.existsSync(p('notes')));
  assert.strictEqual(fs.readFileSync(path.join(m[1], 'sub', 'a.txt'), 'utf8'), 'kept');
  assert.deepStrictEqual(await sessions(), ['keep'], 'the session and its split cells\' groups end');

  for (const [name, err] of [['notes', 'missing'], ['repo', 'git'], ['wt', 'git'], ['link', 'missing'], ['none', 'missing'],
    ['foo.git', 'git'], ['foo-wt-1', 'git'], ['sep', 'git'], ['sepgit', 'git']]) {
    assert.match((await ch.run(r.deleteProjectScript(name))).out, new RegExp(`WA_ERR=${err}`), name);
  }
  // Without git on the server, a bare repo is still known by its layout.
  await ch.run('command() { return 1; }');
  assert.match((await ch.run(r.deleteProjectScript('foo.git'))).out, /WA_ERR=git/);
  await ch.run('unset -f command');
  assert.ok(fs.existsSync(p('foo.git', 'HEAD')) && fs.existsSync(p('sepgit', 'HEAD')) && fs.existsSync(p('foo-wt-1', '.git')));
  assert.ok(fs.existsSync(p('repo', '.git')) && fs.existsSync(p('wt', '.git')) && fs.existsSync(path.join(home, 'outside')));
  // A taken trash name (a fixed clock: ~/bin comes first on fake-ssh's PATH): the folder stays.
  fs.mkdirSync(p('busy'));
  fs.mkdirSync(path.join(home, 'bin'));
  fs.writeFileSync(path.join(home, 'bin', 'date'), '#!/bin/sh\necho 20260101000000\n', { mode: 0o755 });
  fs.mkdirSync(path.join(home, '.wa-trash', 'busy-20260101000000'));
  assert.match((await ch.run(r.deleteProjectScript('busy'))).out, /WA_ERR=exists/);
  assert.ok(fs.existsSync(p('busy')));
  assert.strictEqual(ch.proc, proc, 'the same shell');
  assert.strictEqual((await ch.run('echo alive')).out.trim(), 'alive');
});

test('every shell script builder ends with a newline, so scripts can be joined', () => {
  const accounts = require('../lib/accounts');
  const usage = require('../lib/usage');
  const compact = require('../lib/compact');
  const id = '0123456789abcdef';
  const prof = { ssh: { host: 'h', user: 'u' }, paths: { work: '/usr/local/bin/work' } };
  const scripts = {
    probeScript: r.probeScript(prof, { withWorkAll: true }), projectsScript: r.projectsScript(),
    groupSwitchScript: r.groupSwitchScript('/dev/pts/1', 's', 1, id), groupCleanupScript: r.groupCleanupScript(), groupCleanupScriptId: r.groupCleanupScript(id),
    findClientScript: r.findClientScript(id), newWindowScript: r.newWindowScript('s', '/h', '/h', 'n'), newProjectScript: r.newProjectScript('x'),
    deleteProjectScript: r.deleteProjectScript('x'), deleteProjectScriptDot: r.deleteProjectScript('x.y'),
    agentWindowScript: r.agentWindowScript('s', '/h', '/h', 'claude', '.claude-2'),
    agentStatusScript: accounts.agentStatusScript(), agentSetupScript: accounts.agentSetupScript(['claude']),
    loginWindowScript: accounts.loginWindowScript('codex', '.codex-2'), agentFolderScript: accounts.agentFolderScript('claude', '.claude-2'),
    'usage.SCRIPT': usage.SCRIPT, authScript: usage.authScript([{ kind: 'claude' }, { kind: 'codex', dir: '.codex-2' }]),
    contextScript: compact.contextScript({ session: 's', window: 1 }), sendScript: compact.sendScript('%1'),
    'deploy.GROUPS_SCRIPT': require('../lib/deploy').GROUPS_SCRIPT,
  };
  for (const [name, s] of Object.entries(scripts)) assert.ok(s.endsWith('\n'), name);
  assert.match(accounts.agentStatusScript(), /^\(.*exit 0\)\n$/, 'its exit 0 stays in a subshell');
});

test('a nested divider keeps its split while the mouse moves past a size limit', () => {
  const listing = [
    'WA_WIN=@5 0 0 on top',
    'WA_LAYOUT=abcd,120x29,0,0{60x29,0,0,0,59x29,61,0[59x14,61,0,1,59x14,61,15,2]}',
    'WA_LP=%0 0 1 60 28 0 0 0 0',
    'WA_LP=%1 61 1 59 13 0 0 0 0',
    'WA_LP=%2 61 15 59 14 0 0 1 0',
  ];
  const [side, lower] = r.parsePaneLayout(listing.join('\n')).dividers;
  assert.deepStrictEqual([side.pane, side.axis, side.at], ['%0', 'x', 60]);
  assert.deepStrictEqual([lower.pane, lower.axis, lower.at, lower.above], ['%1', 'y', 15, 1]);
  const run = (at, changed = false) => {
    const layout = listing[1].slice('WA_LAYOUT='.length).replace(/,2\]/, changed ? ',3]' : ',2]');
    const script = 'tmux() { case "$1" in list-clients) echo "/dev/pts/7 @5 0 0";; '
      + 'display) printf "%s\\n" "0 116 @5 ' + layout + '";; resize-pane) printf "%s\\n" "$*";; esac; }; ';
    const cmd = r.movePaneDividerCommand('/dev/pts/7', '@5', side.pane, side.axis, side.edge, at, side.topology);
    return execFileSync('sh', ['-c', script + cmd], { encoding: 'utf8' }).trim();
  };
  assert.strictEqual(run(119), 'resize-pane -t %0 -R 3\nWA_RESIZED');
  assert.strictEqual(run(64), 'resize-pane -t %0 -L 52\nWA_RESIZED');
  assert.strictEqual(run(64, true), '');
});

test('all separator geometry is available when tmux must handle an outer split drag', () => {
  const layout = r.parsePaneLayout([
    'WA_WIN=@5 0 0 off bottom',
    'WA_LAYOUT=abcd,83x25,0,0{'
      + '41x25,0,0[41x12,0,0{20x12,0,0,0,20x12,21,0,1},41x12,0,13{20x12,0,13,2,20x12,21,13,3}],'
      + '41x25,42,0[41x12,42,0{20x12,42,0,4,20x12,63,0,5},41x12,42,13{20x12,42,13,6,20x12,63,13,7}]}',
    'WA_LP=%0 0 0 20 12 0 0 1 0',
    'WA_LP=%4 42 0 20 12 0 0 0 0',
  ].join('\n'));
  const [outer] = layout.dividers;
  assert.strictEqual(layout.dividers.length, 7);
  assert.deepStrictEqual([outer.axis, outer.at, outer.start, outer.end], ['x', 41, 0, 25]);
  assert.strictEqual(outer.pane, null);
  assert.strictEqual(outer.edge, null);
});

test('pane scroll requests stay in the visible pane and respect application-owned alternate screens', () => {
  const run = (offset, state, shown = '@5 0') => {
    const script = 'tmux() { case "$1" in list-clients) printf "%s\\n" "/dev/pts/7 ' + shown + '";; '
      + 'display) case "$*" in *WA_SCROLL*) echo WA_SCROLL=130\\ 70\\ copy-mode;; *) echo "' + state + '";; esac;; '
      + '*) printf "%s\\n" "$*";; esac; }; ';
    return execFileSync('sh', ['-c', script + r.scrollPaneCommand('/dev/pts/7', '@5', '%4', offset)], { encoding: 'utf8' }).trim();
  };
  assert.match(run(70, '@5 0 1 130 0 - 0'), /^copy-mode -eH -t %4 ; send-keys -t %4 -X goto-line 70/);
  assert.match(run(180, '@5 0 1 130 0 - 0'), /goto-line 130/);
  assert.match(run(70, '@5 0 1 130 89 copy-mode 0'), /^send-keys -t %4 -X goto-line 70/);
  assert.match(run(0, '@5 0 1 130 70 copy-mode 0'), /^send-keys -t %4 -X cancel/);
  assert.strictEqual(run(70, '@5 0 1 130 0 - 1'), '', 'alternate-screen programs handle their own scrollback');
  assert.strictEqual(run(70, '@5 1 0 130 0 - 0'), '', 'a zoomed-out pane cannot be scrolled');
  assert.strictEqual(run(70, '@6 0 1 130 0 - 0'), '', 'a pane in another window cannot be scrolled');
  assert.strictEqual(run(70, '@5 0 1 130 0 - 0', '@6 0'), '', 'a client showing a different window cannot be scrolled');
  assert.throws(() => r.scrollPaneCommand('/dev/pts/7', '@5', '%4', -1));
});

test('the pane layout of a client\'s window: command and parse', () => {
  const r = require('../lib/remote');
  const cmd = r.paneLayoutCommand('/dev/pts/7');
  assert.ok(cmd.includes("list-clients -F '#{client_tty} #{window_id}"));
  // It runs in the hub's long-lived shell (lib/control.js): its exit and variable stay in a subshell.
  assert.ok(cmd.startsWith('(') && cmd.endsWith(')'), 'a subshell');
  const out = require('child_process').execFileSync('sh', ['-c', `tmux() { return 1; }; ${cmd}; echo "after $?"`], { encoding: 'utf8' });
  assert.strictEqual(out.trim(), 'after 1', 'a failing read ends the subshell only');
  assert.throws(() => r.paneLayoutCommand("/dev/pts/7'; rm -rf ~"));
  const listing = "tmux() { case \"$1\" in list-clients) printf '%s\\n' "
    + "'/dev/pts/70 @9 0 0 on bottom' '/dev/pts/7 @5 0 0 on bottom';; "
    + "list-panes) [ \"$3\" = @5 ] && printf '%s\\n' 'WA_LP=%1 0 0 80 23 0 0 1 0';; esac; }; ";
  const shown = execFileSync('sh', ['-c', listing + cmd], { encoding: 'utf8' });
  assert.strictEqual(r.parsePaneLayout(shown).window, '@5', 'exact client tty, even when another tty shares a prefix');
  const two = 'WA_WIN=@5 0 0 on bottom\nWA_LP=%1 0 1 110 60 1 0 1 0\nWA_LP=%2 111 1 109 60 0 0 0 0\n';
  assert.deepStrictEqual(r.parsePaneLayout(two), { window: '@5', panes: [
    { id: '%1', left: 0, top: 1, width: 110, height: 60, mouse: true, active: true, sync: false },
    { id: '%2', left: 111, top: 1, width: 109, height: 60, mouse: false, active: false, sync: false },
  ] });
  // synchronize-panes on; a tmux without pane_synchronized leaves the field empty: not known
  assert.strictEqual(r.parsePaneLayout('WA_WIN=@5 0 0 on bottom\nWA_LP=%1 0 0 80 23 1 0 1 1').panes[0].sync, true);
  assert.strictEqual(r.parsePaneLayout('WA_WIN=@5 0 0 on bottom\nWA_LP=%1 0 0 80 23 1 0 1 ').panes[0].sync, null);
  // In copy mode tmux takes the drag itself, even over a program that asked for the mouse.
  assert.strictEqual(r.parsePaneLayout('WA_WIN=@5 0 0 on bottom\nWA_LP=%1 0 0 80 23 1 1 1').panes[0].mouse, false);
  assert.deepStrictEqual(r.parsePaneLayout('WA_WIN=@5 0 0 on bottom\nWA_LP=%1 0 0 80 23 1 1 1 0 scroll=300,74,copy-mode,1').panes[0].scroll,
    { history: 300, offset: 74, mode: 'copy-mode', alternate: true });
  assert.strictEqual(r.parsePaneLayout('WA_WIN=@5 0 0 on top\nWA_LP=%1 0 0 80 23 1 0 1').panes[0].top, 1, 'a status line on top');
  assert.strictEqual(r.parsePaneLayout('WA_WIN=@5 0 0 2 top\nWA_LP=%1 0 0 80 22 1 0 1').panes[0].top, 2);
  assert.deepStrictEqual(r.parsePaneLayout('WA_WIN=@5 0 0 2 top\nWA_LP=%2 111 1 109 60 0 0 1 0 scroll=0,0,-,1 cursor=4,56').panes[0].cursor,
    { x: 115, y: 59 }, 'the logical cursor maps to client cells in a split with a top status');
  assert.strictEqual(r.parsePaneLayout('WA_WIN=@5 0 0 on bottom\nWA_LP=%1 0 0 80 23 1 1 1 0 cursor=4,16').panes[0].cursor, undefined, 'copy mode hides the program cursor');
  assert.strictEqual(r.parsePaneLayout('WA_WIN=@5 0 0 on bottom\nWA_LP=%1 0 0 80 23 1 0 1 0 cursor=4,23').panes[0].cursor, undefined, 'invalid coordinates are ignored');
  assert.strictEqual(r.parsePaneLayout('WA_WIN=@5 0 0 off top\nWA_LP=%1 0 0 80 24 1 0 1').panes[0].top, 0);
  assert.deepStrictEqual(r.parsePaneLayout('WA_WIN=@5 1 0 on bottom\nWA_LP=%1 0 0 220 64 1 0 1\nWA_LP=%2 111 1 109 60 0 0 0').panes.map((p) => p.id), ['%1'], 'zoomed: the active pane');
  assert.strictEqual(r.parsePaneLayout('WA_WIN=@5 0 1 on bottom\nWA_LP=%1 0 0 300 80 1 0 1'), null, 'a window bigger than this client');
  assert.strictEqual(r.parsePaneLayout('no server running on /tmp/tmux-1/default'), null);
  assert.strictEqual(r.parsePaneLayout('WA_WIN=@5 0 0 on bottom\n'), null);
});

test('layout presets apply only to the window that the requesting client still shows', () => {
  const tty = '/dev/pts/7';
  const target = '@5';
  const apply = (layout, client) => {
    const fakeTmux = `tmux() {
      case "$1" in
        list-clients) printf '%s\\n' '/dev/pts/70 @5 4' '/dev/pts/9 @5 4' '${client}';;
        select-layout) printf '%s\\n' "$*";;
        *) return 1;;
      esac
    }`;
    return spawnSync('sh', ['-c', `${fakeTmux}\n${r.selectPaneLayoutCommand(tty, target, layout)}`], { encoding: 'utf8' });
  };
  for (const layout of ['even-horizontal', 'even-vertical', 'main-horizontal', 'main-vertical', 'tiled']) {
    const result = apply(layout, '/dev/pts/7 @5 4');
    assert.strictEqual(result.status, 0);
    assert.strictEqual(result.stdout.trim(), `select-layout -t @5 ${layout}`);
  }
  for (const client of ['', '/dev/pts/7 @9 4']) {
    const result = apply('tiled', client);
    assert.strictEqual(result.status, 1);
    assert.strictEqual(result.stdout.trim(), 'WA_WINDOW_CHANGED');
  }
  const single = apply('tiled', '/dev/pts/7 @5 1');
  assert.strictEqual(single.status, 1);
  assert.strictEqual(single.stdout.trim(), 'WA_SINGLE_PANE');
  assert.throws(() => r.selectPaneLayoutCommand(tty, '@5', 'tiled extra'), /invalid layout/);
  assert.throws(() => r.selectPaneLayoutCommand(tty, 'project:1', 'tiled'), /invalid window/);
  assert.throws(() => r.selectPaneLayoutCommand('client', '@5', 'tiled'), /device path/);
});

test('pane split, info and close commands for the button bar', () => {
  const r = require('../lib/remote');
  assert.ok(r.splitPaneScript('/dev/pts/7', 'h').includes('split-window -h -t "$p"'));
  assert.match(r.splitPaneScript('/dev/pts/7', 'v'), /split-window -v /);
  assert.throws(() => r.splitPaneScript('/dev/pts/7', 'x'));
  assert.throws(() => r.splitPaneScript("/dev/pts/7'; rm -rf ~", 'h'));
  assert.ok(r.paneInfoCommand('/dev/pts/7').includes("list-clients -F '#{client_tty} WA_PANE=#{pane_id}"));
  assert.strictEqual(r.killPaneCommand('%12'), "n=$(tmux display-message -p -t '%12' '#{window_panes}') || exit 1; [ \"$n\" -ge 2 ] || { echo WA_LAST; exit 1; }; tmux kill-pane -t '%12'");
  assert.throws(() => r.killPaneCommand("%1'"));
  assert.throws(() => r.killPaneCommand('1'));
  assert.strictEqual(r.selectPaneCommand('%12'), "tmux select-pane -t '%12'");
  assert.throws(() => r.selectPaneCommand("%1'; rm -rf ~"));
  assert.throws(() => r.selectPaneCommand('s:1'));
});

test('paneName: 1–30 characters after trim, no control or bidi characters; empty clears', () => {
  assert.strictEqual(r.paneName('  리뷰 담당  '), '리뷰 담당');
  assert.strictEqual(r.paneName(''), '');
  assert.strictEqual(r.paneName('   '), '', 'only spaces: back to "Claude N"');
  assert.strictEqual(r.paneName(null), '');
  assert.strictEqual(r.paneName('#1'), '#1', 'punctuation and digits show');
  assert.strictEqual(r.paneName('\ud83d\ude00'), '\ud83d\ude00', 'a surrogate pair is one emoji, not a lone half');
  assert.strictEqual(r.paneName('가'.repeat(30)), '가'.repeat(30));
  assert.strictEqual(r.paneName('😀'.repeat(30)), '😀'.repeat(30), 'counted in characters, not UTF-16 units');
  assert.throws(() => r.paneName('a'.repeat(31)), /30자/);
  for (const bad of ['a\nb', 'a\rb', 'a\tb', 'a\u0000b', 'a\u001bb', 'a\u007fb', 'a\u0085b', 'a\u202eb', 'a\u2066b', 'a\u200fb', 'a\u061cb', 'a\u2028b',
    'a\u200bb', 'a\u200cb', 'a\u200db', 'a\u2060b', 'a\ufeffb', '\u3164', 'a\u115fb', 'a\u1160b', // zero-width, fillers
    'a\ud800b', '\udc00', // a lone surrogate: not a well-formed string
    '\u00a0\u0301', '\u00ad']) { // nothing that shows

    assert.throws(() => r.paneName(bad), /쓸 수 없는 글자/, JSON.stringify(bad));
  }
});

test('paneNameCommand: the name reaches tmux as base64 only, so no quote, $, backtick or ; is shell or tmux syntax', () => {
  const b = (s) => Buffer.from(s, 'utf8').toString('base64');
  assert.strictEqual(r.paneNameCommand('%12', ' 리뷰 '), `tmux set-option -p -t '%12' @wa_name '${b('리뷰')}'`);
  assert.strictEqual(r.paneNameCommand('%12', ''), "tmux set-option -p -u -t '%12' @wa_name");
  assert.strictEqual(r.paneNameCommand('%12', '  '), "tmux set-option -p -u -t '%12' @wa_name");
  assert.throws(() => r.paneNameCommand("%1'; rm -rf ~", 'x'), /pane id/);
  assert.throws(() => r.paneNameCommand('s:1', 'x'), /pane id/);
  assert.throws(() => r.paneNameCommand('%1', 'a\nb'));
  // Run by a real sh against a tmux that only prints its arguments: every tricky name comes back whole.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-panename-'));
  try {
    fs.writeFileSync(path.join(dir, 'tmux'), '#!/bin/sh\nfor a in "$@"; do printf \'%s\\n\' "$a"; done\n', { mode: 0o755 });
    for (const name of [`it's "q"`, '$HOME $(id) `id`', 'a;', '; echo hacked', 'two  spaces', '한글 이름 \\ #{pane_id} #[fg=red]', '-x', '*']) {
      const out = execFileSync('sh', ['-c', r.paneNameCommand('%7', name)], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' });
      const argv = out.split('\n').slice(0, -1);
      assert.deepStrictEqual(argv.slice(0, 5), ['set-option', '-p', '-t', '%7', '@wa_name'], name);
      assert.strictEqual(argv.length, 6, name);
      assert.match(argv[5], /^[A-Za-z0-9+/]+=*$/);
      assert.strictEqual(r.decodePaneName(argv[5]), name.trim(), name);
    }
  } finally { rmTree(dir); }
});

test('decodePaneName: only a canonical base64 of a valid name, else null', () => {
  const b = (s) => Buffer.from(s, 'utf8').toString('base64');
  assert.strictEqual(r.decodePaneName(b('리뷰 담당')), '리뷰 담당');
  assert.strictEqual(r.decodePaneName(''), null);
  assert.strictEqual(r.decodePaneName(undefined), null);
  assert.strictEqual(r.decodePaneName('plain name'), null, 'set by hand, not base64');
  assert.strictEqual(r.decodePaneName(b('a\nb')), null);
  assert.strictEqual(r.decodePaneName(b('a'.repeat(31))), null);
  assert.strictEqual(r.decodePaneName(b('   ')), null);
  assert.strictEqual(r.decodePaneName(Buffer.from([0xff, 0xfe, 0x41]).toString('base64')), null, 'not UTF-8');
});

test('clearInputCommand: deletes then backspaces sent by tmux only to an active, unsynchronised pane not in copy mode', (t) => {
  assert.strictEqual(r.clearInputCommand('%12', 40),
    "tmux if -F -t '%12' '#{&&:#{pane_active},#{&&:#{?pane_synchronized,0,1},#{?pane_in_mode,0,1}}}' " +
    "'send-keys -t %12 -N 40 DC ; send-keys -t %12 -N 40 BSpace ; display -p WA_SENT' 'display -p WA_HELD'");
  for (const bad of ["%1'", '1', '%', '%1 ; kill-server', null]) assert.throws(() => r.clearInputCommand(bad, 5), /pane id/, String(bad));
  for (const bad of [0, -1, 1.5, '5', r.CLEAR_MAX + 1, NaN, Infinity]) assert.throws(() => r.clearInputCommand('%1', bad), /key count/, String(bad));
  assert.doesNotThrow(() => r.clearInputCommand('%1', r.CLEAR_MAX));
  assert.strictEqual(r.CLEAR_MAX, 20000);
  // Against a real tmux of its own (-S): a cat in two panes echoes the keys it gets (^[[3~ for a delete).
  const { execFileSync, spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-clear-'));
  const sock = path.join(dir, 'sock');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const real = execFileSync('sh', ['-c', 'PATH=/usr/local/bin:/usr/bin:/bin command -v tmux']).toString().trim();
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\nexec ${real} -S '${sock}' -f /dev/null "$@"\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: dir };
  const run = (script) => spawnSync('sh', ['-c', script], { env, encoding: 'utf8' }).stdout;
  const tmux = (...a) => spawnSync(path.join(bin, 'tmux'), a, { env, encoding: 'utf8' }).stdout;
  t.after(() => { tmux('kill-server'); fs.rmSync(dir, { recursive: true, force: true }); });
  tmux('new-session', '-d', '-s', 'clear', '-x', '80', '-y', '20', 'stty -icanon -echo; cat -v');
  tmux('split-window', '-t', 'clear', 'stty -icanon -echo; cat -v');
  const [a, b] = tmux('list-panes', '-t', 'clear', '-F', '#{pane_id}').trim().split('\n');
  tmux('select-pane', '-t', a);
  assert.match(run(r.clearInputCommand(b, 2)), /^WA_HELD$/m, 'not the active pane');
  tmux('set-option', '-w', '-t', 'clear', 'synchronize-panes', 'on');
  assert.match(run(r.clearInputCommand(a, 2)), /^WA_HELD$/m, 'synchronised');
  tmux('set-option', '-w', '-t', 'clear', 'synchronize-panes', 'off');
  tmux('copy-mode', '-t', a);
  assert.match(run(r.clearInputCommand(a, 2)), /^WA_HELD$/m, 'copy mode');
  tmux('send-keys', '-t', a, '-X', 'cancel');
  assert.match(run(r.clearInputCommand(a, 2)), /^WA_SENT$/m);
  const deadline = Date.now() + 5000;
  let seen = '';
  while (Date.now() < deadline && !/\^\[\[3~\^\[\[3~\^\?\^\?/.test(seen)) seen = tmux('capture-pane', '-p', '-t', a);
  assert.match(seen, /\^\[\[3~\^\[\[3~\^\?\^\?/, 'two deletes then two backspaces');
  assert.doesNotMatch(tmux('capture-pane', '-p', '-t', b), /\^/, 'the other pane got nothing');
});

test('killSessionScript and renameSessionScript take only tmux session names and run against a real tmux', (t) => {
  for (const bad of ['', 'a b', "x';rm -rf ~;'", 'a.b', 'a:b']) {
    assert.throws(() => r.killSessionScript(bad), /valid tmux session name/, bad);
    assert.throws(() => r.renameSessionScript('ok', bad), /valid tmux session name/, bad);
  }
  assert.throws(() => r.renameSessionScript('ok', 'ok__wa0123abcd'), /reserved/);
  const { execFileSync, spawnSync } = require('child_process');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sess-'));
  const sock = path.join(dir, 'sock');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const real = execFileSync('sh', ['-c', 'PATH=/usr/local/bin:/usr/bin:/bin command -v tmux']).toString().trim();
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\nexec ${real} -S '${sock}' -f /dev/null "$@"\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: dir };
  const run = (script) => spawnSync('sh', ['-c', script], { env, encoding: 'utf8' }).stdout;
  const tmux = (...a) => spawnSync(path.join(bin, 'tmux'), a, { env, encoding: 'utf8' }).stdout;
  t.after(() => { tmux('kill-server'); fs.rmSync(dir, { recursive: true, force: true }); });
  tmux('new-session', '-d', '-s', 'scratch');
  tmux('new-session', '-d', '-s', 'other');
  tmux('new-session', '-d', '-t', 'scratch', '-s', 'scratch__wa0123abcd'); // a split cell's grouped session
  const names = () => tmux('list-sessions', '-F', '#{session_name}').trim().split('\n').sort();
  assert.match(run(r.renameSessionScript('scratch', 'other')), /WA_ERR=exists/);
  assert.match(run(r.renameSessionScript('nope', 'x')), /WA_ERR=missing/);
  assert.match(run(r.renameSessionScript('scratch', 'notes')), /WA_OK/);
  assert.deepStrictEqual(names(), ['notes', 'other'], 'renamed, and the grouped session of the old name ended');
  assert.match(run(r.killSessionScript('notes')), /WA_OK/);
  assert.deepStrictEqual(names(), ['other']);
  assert.match(run(r.killSessionScript('notes')), /WA_ERR=missing/);
});

test('sshArgs trusts a server seen first unless the profile pins its host keys (an internal build\'s own server)', () => {
  const p = { ssh: { host: 'h', user: 'me', port: 22 } };
  assert.ok(r.sshArgs(p, { tty: false }).includes('StrictHostKeyChecking=accept-new'));
  // A Windows profile with a space: one quoted value, each backslash doubled (OpenSSH unescapes inside quotes).
  const pinned = r.sshArgs({ ssh: { ...p.ssh, knownHostsFile: 'C:\\Users\\John Smith\\AppData\\Roaming\\work-all-app\\gate_known_hosts' } }, { tty: true });
  assert.ok(pinned.includes('StrictHostKeyChecking=yes'));
  assert.ok(pinned.includes('UserKnownHostsFile="C:\\\\Users\\\\John Smith\\\\AppData\\\\Roaming\\\\work-all-app\\\\gate_known_hosts"'), pinned.join(' '));
  assert.ok(pinned.includes('GlobalKnownHostsFile=none'), 'not the system\'s known hosts either');
  assert.ok(pinned.includes('UpdateHostKeys=no'));
  assert.strictEqual(r.sshConfigPath('/home/a b/kh'), '"/home/a b/kh"');
  for (const bad of ['/x"y', 'a\nb', '']) assert.throws(() => r.sshConfigPath(bad), /cannot take/);
  assert.ok(!pinned.includes('StrictHostKeyChecking=accept-new'));
  assert.strictEqual(pinned[pinned.length - 1], 'me@h');
});

test('runHereScript types the agent into the window only at a shell prompt', () => {
  const s = r.runHereScript('alpha-web', 2, 'claude', '.claude-2');
  assert.match(s, /display-message -p -t '=alpha-web:2' '#\{pane_id\} #\{pane_pid\} #\{pane_in_mode\} #\{pane_current_command\}'/);
  assert.match(s, /'bash'\|'zsh'/);
  assert.match(s, /ps -o uid= -p "\$pid"/);
  assert.match(s, /ps -o tpgid= -p "\$pid"/);
  assert.match(s, /-l 'CLAUDE_CONFIG_DIR="\$HOME\/\.claude-2" claude --dangerously-skip-permissions'/);
  assert.strictEqual((s.match(/send-keys -t "\$p"/g) || []).length, 3, 'every key goes to the pane id read with the checks');
  assert.doesNotMatch(s, /send-keys -t '=/);
  assert.doesNotMatch(r.runHereScript('alpha-web', 2, 'codex'), /CODEX_HOME/);
  assert.throws(() => r.runHereScript('alpha-web', 2, 'shell'), /unknown agent/);
  assert.throws(() => r.runHereScript("a'b", 2, 'claude'), /session name/);
  assert.throws(() => r.runHereScript('alpha-web', '2', 'claude'), /integer/);
  assert.throws(() => r.runHereScript('alpha-web', 2, 'claude', '../x'), /config folder/);
  require('child_process').execFileSync('sh', ['-n'], { input: s });
});

// On a private tmux server (short socket path); the agent command is swapped for an echo, so no claude or
// codex is ever started.
test('runHereScript on a real pane: types at a prompt, refuses a program, a nested shell and copy mode', { skip: !require('child_process').spawnSync('tmux', ['-V']).stdout }, async () => {
  const cp = require('child_process');
  const fs = require('fs');
  const dir = fs.mkdtempSync('/tmp/wa-rh-');
  const sock = dir + '/s';
  const tmux = (...a) => cp.spawnSync('tmux', ['-S', sock, '-f', '/dev/null', ...a], { encoding: 'utf8' }).stdout;
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const run = () => {
    const script = r.runHereScript('rh', 0, 'claude').replace("'claude --dangerously-skip-permissions'", "'echo WA_RAN_HERE'").replace(/tmux /g, `tmux -S ${sock} `);
    return cp.execFileSync('sh', [], { input: script, encoding: 'utf8' }).trim();
  };
  try {
    cp.spawnSync('tmux', ['-S', sock, '-f', '/dev/null', 'new-session', '-d', '-s', 'rh', '-x', '120', '-y', '30', 'env -i PATH=/usr/bin:/bin TERM=xterm bash --norc --noprofile'], { stdio: 'ignore' });
    tmux('set-option', '-t', 'rh', 'base-index', '0');
    await sleep(400);
    tmux('send-keys', '-t', 'rh', '-l', 'half typed');
    assert.strictEqual(run(), 'WA_OK');
    await sleep(400);
    const shown = tmux('capture-pane', '-p', '-t', 'rh');
    assert.match(shown, /^WA_RAN_HERE$/m);
    assert.doesNotMatch(shown, /half typedecho/);
    tmux('send-keys', '-t', 'rh', '-l', 'sleep 30');
    tmux('send-keys', '-t', 'rh', 'Enter');
    await sleep(400);
    assert.strictEqual(run(), 'WA_ERR=busy sleep');
    tmux('send-keys', '-t', 'rh', 'C-c');
    tmux('send-keys', '-t', 'rh', '-l', 'bash --norc --noprofile');
    tmux('send-keys', '-t', 'rh', 'Enter');
    await sleep(400);
    assert.match(run(), /^WA_ERR=busy bash$/, 'a shell started inside the shell (as sudo -i or su would) is not the prompt it checked');
    tmux('send-keys', '-t', 'rh', '-l', 'exit');
    tmux('send-keys', '-t', 'rh', 'Enter');
    await sleep(300);
    tmux('copy-mode', '-t', 'rh');
    assert.strictEqual(run(), 'WA_ERR=busy copy-mode');
  } finally {
    cp.spawnSync('tmux', ['-S', sock, 'kill-server']);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isLocal is true only for a local profile', () => {
  assert.strictEqual(r.isLocal({ kind: 'local' }), true);
  assert.strictEqual(r.isLocal(profile), false);
  assert.strictEqual(r.isLocal(null), false);
  assert.strictEqual(r.isLocal(undefined), false);
});

test('launch uses ssh for a remote profile and wsl.exe for a local one', () => {
  const remoteP = { ssh: { host: 'h', user: 'u' } };
  assert.deepStrictEqual(r.launch('/x/ssh', remoteP, { tty: true }), { file: '/x/ssh', args: r.sshArgs(remoteP, { tty: true }) });
  const local = { kind: 'local', wsl: { distro: 'work-all', user: 'kim' } };
  assert.deepStrictEqual(r.launch('/x/ssh', local, { tty: false, wslPath: 'W' }),
    { file: 'W', args: ['-d', 'work-all', '-u', 'kim', '--cd', '~', '-e', 'bash', '-lc'] });
  assert.strictEqual(r.launch('/x/ssh', local, { tty: false }).file, process.env.WA_WSL || require('../lib/platform').current.wslPath, 'the System32 path on Windows, never a PATH lookup');
  assert.throws(() => r.launch('/x/ssh', { kind: 'local', wsl: { distro: 'a b', user: 'kim' } }, { tty: false }), /wsl\.distro is not a valid name/);
  assert.throws(() => r.launch('/x/ssh', { kind: 'local', wsl: { distro: 'work-all', user: '-x' } }, { tty: false }), /wsl\.user has characters outside the safe set/);
});

test('fake-wsl runs the appended command under the test home and refuses other shapes', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-fakewsl-'));
  try {
    const fake = path.join(__dirname, 'fake-wsl');
    const env = { ...process.env, WA_TEST_HOME: home };
    const local = { kind: 'local', wsl: { distro: 'work-all', user: 'kim' } };
    const { file, args } = r.launch('ssh', local, { tty: false, wslPath: fake });
    const out = execFileSync(file, [...args, "printf '%s' \"a'b $HOME\""], { env, encoding: 'utf8' });
    assert.strictEqual(out, "a'b " + home);
    assert.throws(() => execFileSync(fake, ['-T', 'u@h', 'true'], { env, stdio: 'pipe' }), (e) => e.status === 255);
  } finally { rmTree(home); }
});

test('hostLabel, userOf, accountOf: a local profile has no ssh block', () => {
  const remoteP = { ssh: { host: 'srv', user: 'kim', port: 22 } };
  const local = { kind: 'local', wsl: { distro: 'work-all', user: 'leejh' } };
  assert.strictEqual(r.hostLabel(remoteP), 'srv');
  assert.strictEqual(r.hostLabel(local), '내 PC (WSL)');
  assert.strictEqual(r.hostLabel({}), '');
  assert.strictEqual(r.userOf(remoteP), 'kim');
  assert.strictEqual(r.userOf(local), 'leejh');
  assert.strictEqual(r.userOf(null), '');
  assert.strictEqual(r.accountOf(remoteP), 'kim@srv');
  assert.strictEqual(r.accountOf(local), 'leejh@local');
});

test('projectsScript links (local mode): a ~/project symlink into the prefix lists under its link path, a Hangul/space target included; server mode resolves it as before', () => {
  const { spawnSync } = require('child_process');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-links-')));
  try {
    const mnt = path.join(home, 'mnt');
    const target = path.join(mnt, 'c', '홍길동', "OneDrive - 회사 it's");
    fs.mkdirSync(path.join(target, '.git'), { recursive: true });
    fs.mkdirSync(path.join(home, 'project', 'plain'), { recursive: true });
    fs.mkdirSync(path.join(home, 'elsewhere'));
    fs.symlinkSync(target, path.join(home, 'project', 'proj'));
    fs.symlinkSync(path.join(home, 'elsewhere'), path.join(home, 'project', 'other'));
    const scan = (opts) => spawnSync('sh', ['-c', r.projectsScript(opts)], { encoding: 'utf8', env: { ...process.env, HOME: home } }).stdout;
    const local = scan({ links: `${mnt}/` });
    const dirs = r.parseProjects(local);
    const root = r.parseProjectRoot(local);
    const proj = dirs.find((d) => d.dir === `${home}/project/proj`);
    assert.deepStrictEqual(proj, { dir: `${home}/project/proj`, main: `${home}/project/proj`, origin: '', git: true, link: true });
    assert.ok(dirs.some((d) => d.dir === `${home}/elsewhere` && !d.link), 'a link outside the prefix resolves as before');
    const tree = r.buildTree([], dirs, root);
    const row = tree.find((x) => x.key === 'proj');
    assert.deepStrictEqual([row.session, row.main, row.link, row.deletable], ['proj', `${home}/project/proj`, true, false]);
    assert.strictEqual(tree.find((x) => x.key === 'plain').deletable, true);
    // server mode: the script is the old one; the Windows path resolves and is not listed (its characters)
    assert.strictEqual(r.projectsScript(), r.projectsScript({}));
    assert.doesNotMatch(r.projectsScript(), /printf 'L/);
    const server = r.parseProjects(scan());
    assert.ok(!server.some((d) => d.link || d.dir.endsWith('/proj') || d.dir.includes('회사')));
    assert.ok(server.some((d) => d.dir === `${home}/elsewhere`));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('agentPaneScript: splits the active pane (side by side when wide), starts the agent in the new pane, caps the panes', (t) => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { execFileSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-panes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A fake tmux: display-message prints "%1 <w> <h> <n>" from the info file; split-window prints the new pane; all logged.
  fs.writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh
echo "$*" >> "${dir}/log"
case "$1" in
  display-message) cat "${dir}/info";;
  split-window) echo %9;;
esac
`, { mode: 0o755 });
  const run = (s) => execFileSync('sh', ['-c', s], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' });
  const log = () => { const l = fs.readFileSync(path.join(dir, 'log'), 'utf8'); fs.rmSync(path.join(dir, 'log')); return l; };
  fs.writeFileSync(path.join(dir, 'info'), '%1 200 50 1\n');
  assert.match(run(r.agentPaneScript('alpha', 2, 'claude', '.claude-2')), /WA_PANE=%9/);
  let l = log();
  assert.match(l, /display-message -p -t =alpha:2 /);
  assert.match(l, /split-window -h -d -P -F #\{pane_id\} -t %1 -c #\{pane_current_path\}/, 'wide: side by side');
  assert.match(l, /send-keys -t %9 -l CLAUDE_CONFIG_DIR="\$HOME\/\.claude-2" claude --dangerously-skip-permissions/);
  assert.match(l, /send-keys -t %9 Enter/);
  fs.writeFileSync(path.join(dir, 'info'), '%1 100 50 2\n');
  run(r.agentPaneScript('alpha', 2, 'codex', ''));
  l = log();
  assert.match(l, /split-window -v /, 'narrow: one above the other');
  assert.match(l, /send-keys -t %9 -l codex /);
  run(r.agentPaneScript('alpha', 2, 'shell'));
  assert.doesNotMatch(log(), /send-keys/, 'a shell: nothing typed');
  fs.writeFileSync(path.join(dir, 'info'), `%1 200 50 ${r.MAX_PANES}\n`);
  assert.match(run(r.agentPaneScript('alpha', 2, 'claude')), /WA_ERR=full/);
  assert.doesNotMatch(log(), /split-window/);
  fs.writeFileSync(path.join(dir, 'info'), '');
  assert.match(run(r.agentPaneScript('alpha', 2, 'claude')), /WA_ERR=gone/);
  assert.throws(() => r.agentPaneScript('alpha', 2, 'vim'), /unknown agent/);
  assert.throws(() => r.agentPaneScript("a'b", 2, 'claude'), /session name/);
  assert.throws(() => r.agentPaneScript('alpha', 2, 'claude', '../x'), /config folder/);
});
