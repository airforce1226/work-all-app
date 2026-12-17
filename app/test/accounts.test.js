'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const accounts = require('../lib/accounts');

const fakeSsh = path.join(__dirname, 'fake-ssh');

test('checkName follows wa-account: lower-case start, 2-32 of a-z 0-9 _, no reserved names', () => {
  for (const bad of ['Kim', '1abc', 'a', 'admin', 'wa-admin', 'a;b', 'docker', 'root', 'sudo', 'wheel', 'wa-user', 'lxd', 'incus', 'libvirt', 'kvm', 'disk', 'adm', 'shadow', 'staff', 'x'.repeat(33), '', null]) {
    assert.throws(() => accounts.checkName(bad), undefined, String(bad));
  }
  assert.strictEqual(accounts.checkName('newbie'), 'newbie');
  assert.strictEqual(accounts.checkName('kim_2'), 'kim_2');
});

test('RESERVED is the same list as server/wa-account and bootstrap.sh', () => {
  const server = path.join(__dirname, '..', '..', 'server');
  const words = (file) => {
    const m = /^RESERVED=" ([^"]*) "$/m.exec(fs.readFileSync(path.join(server, file), 'utf8'));
    assert.ok(m, file);
    return m[1].split(' ').sort();
  };
  assert.deepStrictEqual([...accounts.RESERVED].sort(), words('wa-account'));
  assert.deepStrictEqual(words('bootstrap.sh'), words('wa-account'));
});

test('parsePassword reads the password= line of create / passwd, nothing from an older wa-account', () => {
  assert.strictEqual(accounts.parsePassword('password=Ab3dEfGh7kMn\ncreated kim\n'), 'Ab3dEfGh7kMn');
  assert.strictEqual(accounts.parsePassword('password=1234\ncreated kim\n'), '1234');
  assert.strictEqual(accounts.parsePassword('created kim\n'), '');
  assert.strictEqual(accounts.parsePassword('password=a;rm -rf /\n'), '');
});

test('parseAdmin: a password prompt means not admin', () => {
  assert.strictEqual(accounts.parseAdmin({ code: 1, err: 'sudo: a password is required\n' }), false);
  assert.strictEqual(accounts.parseAdmin({ code: 1, err: 'sudo: /usr/local/sbin/wa-account: command not found' }), false);
  assert.strictEqual(accounts.parseAdmin({ code: 255, err: 'Permission denied' }), false);
  assert.strictEqual(accounts.parseAdmin({ code: 0, err: '' }), true);
});

test('parseList keeps well-formed lines with safe names', () => {
  const text = 'kim\t1005\tkim,docker,workshare,users\t0\nlee\t1002\tlee,sudo\t1\nbad line\nx;y\t1\ta\t0\n';
  assert.deepStrictEqual(accounts.parseList(text), [
    { name: 'kim', uid: 1005, groups: ['kim', 'docker', 'workshare', 'users'], protected: false, status: null, left: null },
    { name: 'lee', uid: 1002, groups: ['lee', 'sudo'], protected: true, status: null, left: null },
  ], 'an older wa-account: four columns');
  assert.deepStrictEqual(accounts.parseList('a1\t1500\ta1\t0\tpending:3600\nb1\t1501\tb1\t0\tlocked\nc1\t1502\tc1\t0\tchanged\nd1\t1503\td1\t0\twhat\n')
    .map((r) => [r.name, r.status, r.left]), [['a1', 'pending', 3600], ['b1', 'locked', null], ['c1', 'changed', null], ['d1', null, null]]);
});

test('parseAgentStatus reads the versions and whether setup.sh is there', () => {
  assert.deepStrictEqual(accounts.parseAgentStatus('WA_NODE=v24.21.0\nWA_CLAUDE=2.1.314 (Claude Code)\nWA_CODEX=\nWA_SETUP=1\n'),
    { node: 'v24.21.0', claude: '2.1.314 (Claude Code)', codex: '', setup: true });
  assert.deepStrictEqual(accounts.parseAgentStatus(''), { node: '', claude: '', codex: '', setup: false });
});

test('agentSetupScript opens agent-setup in session claude with the chosen tools', () => {
  const s = accounts.agentSetupScript(['codex', 'claude', 'codex']);
  assert.match(s, /-n agent-setup/);
  assert.match(s, /'bash \/srv\/work-all\/agent\/setup\.sh claude codex'/, 'sorted, once each');
  assert.match(s, /WA_WIN=/);
  assert.doesNotMatch(s, /"/);
  assert.throws(() => accounts.agentSetupScript(['x']));
  assert.throws(() => accounts.agentSetupScript([]));
  assert.match(s, /^\(tmux has-session/);
  assert.match(s, /\)\n$/, 'a subshell: its exit must not end the control channel');
});

test('loginWindowScript opens login-<folder> in session claude with the fixed login of that folder', () => {
  const c = accounts.loginWindowScript('claude');
  assert.match(c, /-n login-claude /);
  assert.match(c, /-l 'claude auth login'/, 'no CLAUDE_CONFIG_DIR for ~/.claude');
  assert.match(accounts.loginWindowScript('claude', '.claude'), /-l 'claude auth login'/);
  const c2 = accounts.loginWindowScript('claude', '.claude-2');
  assert.match(c2, /-n login-claude-2 /);
  assert.match(c2, /-l 'CLAUDE_CONFIG_DIR="\$HOME\/\.claude-2" claude auth login'/);
  assert.match(accounts.loginWindowScript('codex'), /-n login-codex .*\n.*\n.*-l 'codex login --device-auth'/);
  assert.match(accounts.loginWindowScript('codex', '.codex-work'), /-l 'CODEX_HOME="\$HOME\/\.codex-work" codex login --device-auth'/);
  for (const s of [c, c2]) {
    assert.match(s, /^\(tmux has-session -t '=claude' 2>\/dev\/null \|\| tmux new-session -d -s claude -n shell -c ~\n/);
    assert.match(s, /WA_WIN=/);
    assert.match(s, /\)\n$/, 'a subshell');
  }
  for (const bad of ['..', 'x', '.a;b', ".a'b", '.a b', '../.claude'])
    assert.throws(() => accounts.loginWindowScript('claude', bad), /config folder/, bad);
  assert.throws(() => accounts.loginWindowScript('shell'), /claude or codex/);
});

test('agentFolderScript links a second Claude folder to ~/.claude instead of copying the template', () => {
  const { spawnSync } = require('child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-folder-share-'));
  try {
    const home = path.join(root, 'home');
    const template = path.join(root, 'template');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'my rules\n');
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"model": "sonnet"}\n');
    fs.mkdirSync(path.join(template, 'claude'), { recursive: true });
    fs.writeFileSync(path.join(template, 'claude', 'CLAUDE.md'), 'team rules\n');
    const hook = path.join(__dirname, '..', '..', 'server', 'install-notify-hook.sh');
    const r = spawnSync('sh', ['-c', accounts.agentFolderScript('claude', '.claude-2', { template, hook })], { encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin' } });
    assert.match(r.stdout, /WA_DIR=ok/, r.stdout + r.stderr);
    const d = path.join(home, '.claude-2');
    for (const f of ['CLAUDE.md', 'settings.json']) assert.ok(fs.lstatSync(path.join(d, f)).isSymbolicLink(), f);
    assert.strictEqual(fs.readFileSync(path.join(d, 'CLAUDE.md'), 'utf8'), 'my rules\n', 'the account\'s own rules, not the template');
    assert.ok(!fs.existsSync(path.join(d, 'wa-share-backup')), 'nothing copied only to be backed up');
    const st = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    assert.strictEqual(st.model, 'sonnet');
    assert.ok(st.hooks.SessionStart[0].hooks[0].command.includes('share-claude.py'));
    assert.ok(fs.existsSync(path.join(home, '.claude', 'hooks', 'share-claude.py')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('agentFolderScript makes a second account folder with the team defaults and its notify hook', () => {
  const { spawnSync } = require('child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-folder-'));
  try {
    const home = path.join(root, 'home');
    const template = path.join(root, 'template');
    fs.mkdirSync(home);
    fs.mkdirSync(path.join(template, 'claude'), { recursive: true });
    fs.writeFileSync(path.join(template, 'claude', 'CLAUDE.md'), 'team rules\n');
    fs.writeFileSync(path.join(template, 'claude', 'settings.json'), '{"model": "opus"}\n');
    const hook = path.join(__dirname, '..', '..', 'server', 'install-notify-hook.sh');
    // WA_HOOK_NO_SHARE: the folder's own files (the sharing with ~/.claude is the next test).
    const run = (s) => spawnSync('sh', ['-c', s], { encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin', WA_HOOK_NO_SHARE: '1' } });
    const s = accounts.agentFolderScript('claude', '.claude-2', { template, hook });
    assert.match(s, /^\(d="\$HOME\/\.claude-2"\n/);
    assert.match(s, /\)\n$/, 'a subshell');
    let r = run(s);
    assert.match(r.stdout, /WA_DIR=ok/, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /WA_HOOK=failed/);
    const d = path.join(home, '.claude-2');
    assert.strictEqual(fs.readFileSync(path.join(d, 'CLAUDE.md'), 'utf8'), 'team rules\n');
    const settings = JSON.parse(fs.readFileSync(path.join(d, 'settings.json'), 'utf8'));
    assert.strictEqual(settings.model, 'opus', 'the template is kept');
    assert.strictEqual(settings.tui, 'fullscreen', 'the fullscreen renderer (mouse clicks on choices)');
    assert.deepStrictEqual(Object.keys(settings.hooks).sort(), ['Notification', 'Stop']);
    assert.strictEqual(settings.hooks.Stop[0].hooks[0].command, 'python3 "$HOME/.claude/hooks/toast-log.py"', 'the one hook and notify.log');
    assert.ok(fs.existsSync(path.join(home, '.claude', 'hooks', 'toast-log.py')));
    assert.ok(!fs.existsSync(path.join(home, '.claude', 'settings.json')), '~/.claude is not registered for the second folder');
    // Again: a file of the user's is kept, the hook is not added twice.
    fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'mine');
    r = run(s);
    assert.match(r.stdout, /WA_DIR=ok/);
    assert.strictEqual(fs.readFileSync(path.join(d, 'CLAUDE.md'), 'utf8'), 'mine');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(d, 'settings.json'), 'utf8')).hooks.Stop.length, 1);
    // Codex: no template there, no hook script: just the folder; its hooks.json is registered when the hook exists.
    assert.match(run(accounts.agentFolderScript('codex', '.codex-2', { template, hook: path.join(root, 'none.sh') })).stdout, /WA_DIR=ok/);
    assert.deepStrictEqual(fs.readdirSync(path.join(home, '.codex-2')), []);
    run(accounts.agentFolderScript('codex', '.codex-2', { template, hook }));
    assert.ok(JSON.parse(fs.readFileSync(path.join(home, '.codex-2', 'hooks.json'), 'utf8')).hooks.PermissionRequest);
    // A hook install that fails is reported; the folder is still made.
    const bad = path.join(root, 'bad-hook.sh');
    fs.writeFileSync(bad, 'exit 3\n');
    const rb = run(accounts.agentFolderScript('claude', '.claude-3', { template, hook: bad }));
    assert.match(rb.stdout, /WA_HOOK=failed\nWA_DIR=ok/);
    assert.ok(fs.existsSync(path.join(home, '.claude-3', 'CLAUDE.md')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  assert.match(accounts.agentFolderScript('codex', '.codex-2'), /for f in AGENTS\.md config\.toml; do .*'\/srv\/work-all\/agent\/template\/codex\//);
  assert.match(accounts.agentFolderScript('claude', '.claude-2'), /CLAUDE_CONFIG_DIR="\$HOME\/\.claude-2" bash '\/srv\/work-all\/hook\/install-notify-hook\.sh'/);
  assert.throws(() => accounts.agentFolderScript('claude', '.claude'), /default folder/);
  assert.throws(() => accounts.agentFolderScript('claude', ''), /default folder/);
  assert.throws(() => accounts.agentFolderScript('claude', '../x'), /config folder/);
  assert.throws(() => accounts.agentFolderScript('shell', '.x'), /claude or codex/);
});

test('run sends the password on stdin, never in the command line', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-accounts-'));
  try {
    fs.mkdirSync(path.join(home, 'bin'));
    // Stands in for sudo: records its arguments and its stdin.
    fs.writeFileSync(path.join(home, 'bin', 'sudo'), '#!/bin/sh\nprintf "%s " "$@" > "$HOME/argv"\ncat > "$HOME/stdin"\necho created\n', { mode: 0o755 });
    process.env.WA_TEST_HOME = home;
    const profile = { ssh: { host: 'localhost', user: 'tester', port: 22 } };
    const r = await accounts.run(fakeSsh, profile, ['create', 'newbie'], { input: 'pw12345678\n' });
    assert.deepStrictEqual([r.code, r.out.trim()], [0, 'created']);
    const argv = fs.readFileSync(path.join(home, 'argv'), 'utf8');
    assert.strictEqual(argv.trim(), '-n /usr/local/sbin/wa-account create newbie');
    assert.strictEqual(fs.readFileSync(path.join(home, 'stdin'), 'utf8'), 'pw12345678\n');
    assert.throws(() => accounts.run(fakeSsh, profile, ['create', 'a;b']), /계정 이름/, 'checked before ssh');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('delete waits long enough to archive a big home; the rest stay short', () => {
  assert.ok(accounts.timeoutOf('delete') >= 30 * 60 * 1000);
  assert.strictEqual(accounts.timeoutOf('list'), 20000);
});

test('list asks sudo only in a login that holds wa-admin (no "NOT in sudoers" lines for everyone else)', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-accounts-'));
  try {
    fs.mkdirSync(path.join(home, 'bin'));
    fs.writeFileSync(path.join(home, 'bin', 'sudo'), '#!/bin/sh\ntouch "$HOME/sudo-called"\nprintf "a\\t1001\\ta,wa-user\\t0\\n"\n', { mode: 0o755 });
    process.env.WA_TEST_HOME = home;
    const profile = { ssh: { host: 'localhost', user: 'tester', port: 22 } };
    // Stands in for id: the groups of this login.
    const groups = (g) => fs.writeFileSync(path.join(home, 'bin', 'id'), `#!/bin/sh\necho ${g}\n`, { mode: 0o755 });
    groups('tester docker');
    const no = await accounts.run(fakeSsh, profile, ['list']);
    assert.strictEqual(accounts.parseAdmin(no), false);
    assert.ok(!fs.existsSync(path.join(home, 'sudo-called')), 'sudo not run');
    groups('tester wa-admin');
    const yes = await accounts.run(fakeSsh, profile, ['list']);
    assert.strictEqual(accounts.parseAdmin(yes), true);
    assert.strictEqual(accounts.parseList(yes.out)[0].name, 'a');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('wa-account commands for the requests: ids checked, list and requests only for wa-admin logins', () => {
  assert.strictEqual(accounts.command(['requests']), 'id -nG | grep -qw wa-admin && sudo -n /usr/local/sbin/wa-account requests');
  assert.strictEqual(accounts.command(['approve', '0123456789abcdef']), 'sudo -n /usr/local/sbin/wa-account approve 0123456789abcdef');
  assert.strictEqual(accounts.command(['approve', '0123456789abcdef', 'expire']), 'sudo -n /usr/local/sbin/wa-account approve 0123456789abcdef expire');
  assert.strictEqual(accounts.command(['delete', 'kimtest', 'force']), 'sudo -n /usr/local/sbin/wa-account delete kimtest force');
  assert.throws(() => accounts.command(['delete', 'kimtest', 'expire']), /unknown/);
  assert.throws(() => accounts.command(['passwd', 'kimtest', 'force']), /unknown/);
  for (const bad of [['approve'], ['approve', '0123; id'], ['reject', '../x'], ['gate-request'], ['approve', '0123456789abcdef', 'x'], ['reject', '0123456789abcdef', 'expire']]) {
    assert.throws(() => accounts.command(bad), /요청 번호|unknown/, bad.join(' '));
  }
  const rows = accounts.parseRequests([
    '{"id":"0123456789abcdef","name":"김신입","user":"kimnew","from":"192.0.2.5","created":1800000000,"state":"pending"}',
    '{"id":"bad","user":"x","state":"pending"}', 'DRY: logger', '{"id":"fedcba9876543210","name":"이\\u0007","user":"leenew","created":1,"state":"rejected","decided":2,"by":"admin1","reason":"자리 없음"}',
  ].join('\n'));
  assert.deepStrictEqual(rows.map((r) => [r.user, r.state, r.name]), [['kimnew', 'pending', '김신입'], ['leenew', 'rejected', '이 ']]);
  assert.deepStrictEqual(accounts.parseRequestsScript('WA_REQ=no\n'), { admin: false });
  assert.deepStrictEqual(accounts.parseRequestsScript('WA_REQ=ok\n' + '{"id":"0123456789abcdef","name":"a","user":"kimnew","created":1,"state":"pending"}\n').requests.length, 1);
  assert.deepStrictEqual(accounts.parseRequestsScript(''), { admin: true, requests: null });
});
