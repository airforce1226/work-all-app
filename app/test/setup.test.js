'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../lib/config');
const setup = require('../lib/setup');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-setup-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('loadProfile asks for setup when no config exists, then reads the app\'s own file', () => {
  const own = path.join(dir, 'own', 'config.json');
  const saved = process.env.WORK_ALL_DATA;
  process.env.WORK_ALL_DATA = path.join(dir, 'no-launcher'); // the launcher is not installed
  try {
    assert.throws(() => config.loadProfile([], own), config.SetupNeeded);
    const p = config.newProfile({ host: 'server.example', user: 'me', port: '2222' });
    assert.deepStrictEqual([p.name, p.ssh.port, p.paths.work], ['main', 2222, '/usr/local/bin/work']);
    config.saveOwn(own, [p], p.name);
    const loaded = config.loadProfile([], own);
    assert.strictEqual(loaded.file, own);
    assert.strictEqual(loaded.profile.ssh.host, 'server.example');
    assert.throws(() => config.loadProfile(['--profile', 'nope'], own), /프로필이 없습니다: nope/);
    // An explicit --config never falls back to another file.
    assert.throws(() => config.loadProfile(['--config', path.join(dir, 'missing.json')], own), /설정 파일이 없습니다/);
  } finally {
    if (saved === undefined) delete process.env.WORK_ALL_DATA; else process.env.WORK_ALL_DATA = saved;
  }
});

test('the app\'s own config wins over the launcher\'s once it exists', () => {
  const launcherDir = path.join(dir, 'launcher');
  const own = path.join(dir, 'own2', 'config.json');
  config.saveOwn(path.join(launcherDir, 'config.json'), [config.newProfile({ name: 'pc', host: 'a', user: 'u' })]);
  config.saveOwn(own, [config.newProfile({ host: 'b', user: 'u' })]);
  const saved = process.env.WORK_ALL_DATA;
  process.env.WORK_ALL_DATA = launcherDir;
  try {
    assert.strictEqual(config.loadProfile([], path.join(dir, 'none.json')).profile.ssh.host, 'a', 'launcher when no own file');
    assert.strictEqual(config.loadProfile([], own).profile.ssh.host, 'b');
  } finally {
    if (saved === undefined) delete process.env.WORK_ALL_DATA; else process.env.WORK_ALL_DATA = saved;
  }
});

test('an empty launcher config does not hide the app\'s own file', () => {
  const launcherDir = path.join(dir, 'empty-launcher');
  fs.mkdirSync(launcherDir);
  fs.writeFileSync(path.join(launcherDir, 'config.json'), JSON.stringify({ version: 1, profiles: [] }));
  const own = path.join(dir, 'own3', 'config.json');
  const saved = process.env.WORK_ALL_DATA;
  process.env.WORK_ALL_DATA = launcherDir;
  try {
    assert.throws(() => config.loadProfile([], path.join(dir, 'none3.json')), config.SetupNeeded);
    config.saveOwn(own, [config.newProfile({ host: 'c', user: 'u' })]);
    assert.strictEqual(config.loadProfile([], own).profile.ssh.host, 'c');
  } finally {
    if (saved === undefined) delete process.env.WORK_ALL_DATA; else process.env.WORK_ALL_DATA = saved;
  }
});

test('keyPath expands ~ and anchors relative paths at home', () => {
  const home = os.homedir();
  assert.strictEqual(setup.keyPath({ ssh: {} }), path.join(home, '.ssh', 'id_ed25519'));
  assert.strictEqual(setup.keyPath({ ssh: { identityFile: '~/.ssh/work' } }), path.join(home, '.ssh', 'work'));
  assert.strictEqual(setup.keyPath({ ssh: { identityFile: 'keys/id' } }), path.join(home, 'keys', 'id'));
  assert.strictEqual(setup.keyPath({ ssh: { identityFile: '/abs/key' } }), '/abs/key');
});

test('importProfiles keeps profiles and drops secrets', () => {
  const file = path.join(dir, 'import.json');
  fs.writeFileSync(file, '﻿' + JSON.stringify({
    version: 1, defaultProfile: 'b',
    profiles: [{ name: 'a', ssh: { host: 'h', user: 'u' }, sudoPassword: 'dpapi...' }, { name: 'b', ssh: { host: 'h2', user: 'u' } }, { name: 'broken' }],
  }));
  const r = config.importProfiles(file);
  assert.deepStrictEqual(r.profiles.map((p) => p.name), ['a', 'b']);
  const checked = config.importProfiles(file, (p) => { if (p.ssh.host === 'h2') throw new Error('bad host'); });
  assert.deepStrictEqual(checked.profiles.map((p) => p.name), ['a'], 'profiles failing the check are left out');
  assert.strictEqual(r.defaultProfile, 'b');
  assert.ok(!('sudoPassword' in r.profiles[0]));
});

test('testScript and parseTest report what the server has', () => {
  const s = setup.testScript({ paths: { work: '/usr/local/bin/work', btop: "/x';y" } });
  assert.match(s, /\[ -x '\/usr\/local\/bin\/work' \]/);
  assert.doesNotMatch(s, /x';y/);
  // No btop path (a server from the settings page): PATH and /snap/bin are still checked.
  assert.match(setup.testScript({ paths: {} }), /command -v btop .*\[ -x \/snap\/bin\/btop \]; \} && echo btop=1/);
  const old = setup.parseTest(0, 'WA_OK\ntmux=1\nwork=1\n', '');
  assert.deepStrictEqual([old.ok, old.tmux, old.work, old.btop], [true, true, true, false], 'the fields callers use are unchanged');
  assert.deepStrictEqual(setup.parseTest(255, '', 'me@h: Permission denied (publickey).\r\n'),
    { ok: false, error: 'nokey', detail: 'me@h: Permission denied (publickey).' });
});

test('registerCommand quotes only key characters', () => {
  const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB+/= first.last@PC-01';
  const c = setup.registerCommand(key + '\n');
  assert.match(c, /grep -qxF 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB\+\/= first\.last@PC-01'/);
  assert.match(c, /echo WA_KEY_OK$/);
  assert.ok(!c.includes('"'));
  // A comment with odd characters is dropped rather than quoted.
  assert.match(setup.registerCommand("ssh-ed25519 AAAA x'y"), /'ssh-ed25519 AAAA'/);
  assert.throws(() => setup.registerCommand("ssh-ed25519 AA'AA"));
  assert.throws(() => setup.registerCommand('not a key'));
});

test('ensureKey makes a key once and testConnection talks to the server', async () => {
  const file = path.join(dir, 'ssh', 'id_ed25519');
  const pub = await setup.ensureKey('ssh-keygen', file);
  assert.match(pub, /^ssh-ed25519 /);
  assert.strictEqual(await setup.ensureKey('ssh-keygen', file), pub, 'an existing key is reused');

  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  process.env.WA_TEST_HOME = home;
  const r = await setup.testConnection(path.join(__dirname, 'fake-ssh'),
    { ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: { work: '/nonexistent/work', btop: '' } });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.work, false);
  const bad = await setup.testConnection('ssh', { ssh: { host: 'bad host', user: 'u' }, paths: {} });
  assert.deepStrictEqual([bad.ok, bad.error], [false, 'invalid']);
});

// registerWithPassword against an ssh stand-in on a real pty: it asks for the password like OpenSSH and
// runs the remote command (the key registration) only when the password is right.
test('registerWithPassword registers the key with the password, and says when the password is wrong', { skip: process.platform === 'win32' }, async () => {
  const pty = require('@lydell/node-pty');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const setup = require('../lib/setup');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-reg-'));
  const ssh = path.join(dir, 'ssh');
  const args = path.join(dir, 'args');
  fs.writeFileSync(ssh, `#!/usr/bin/env bash
printf '%s\\n' "$@" > '${args}'
printf "admin@192.0.2.51's password: "; IFS= read -rs pw; echo
[ "$pw" = 'pw-ok' ] || { echo 'admin@192.0.2.51: Permission denied (publickey,password).' >&2; exit 255; }
HOME='${dir}' bash -c "\${@: -1}"
`, { mode: 0o755 });
  const profile = { ssh: { host: '192.0.2.51', user: 'admin', port: 22 } };
  const pub = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest pc@WIN';
  const ok = await setup.registerWithPassword(ssh, profile, pub, 'pw-ok', { spawnPty: pty.spawn, timeoutMs: 10000 });
  assert.deepStrictEqual(ok, { ok: true });
  assert.match(fs.readFileSync(path.join(dir, '.ssh', 'authorized_keys'), 'utf8'), /AAAAITest pc@WIN/);
  const sent = fs.readFileSync(args, 'utf8').split('\n');
  assert.ok(sent.includes('NumberOfPasswordPrompts=1') && sent.includes('PubkeyAuthentication=no'), 'asks once, offers no keys');
  assert.ok(sent.indexOf('admin@192.0.2.51') > sent.indexOf('NumberOfPasswordPrompts=1'), 'options before the host');
  const bad = await setup.registerWithPassword(ssh, profile, pub, 'nope', { spawnPty: pty.spawn, timeoutMs: 10000 });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.error, 'password');
  // Logged in, but authorized_keys cannot be written: not a wrong password.
  fs.chmodSync(path.join(dir, '.ssh', 'authorized_keys'), 0o444);
  const other = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOther pc@WIN2';
  const ro = await setup.registerWithPassword(ssh, profile, other, 'pw-ok', { spawnPty: pty.spawn, timeoutMs: 10000 });
  assert.strictEqual(ro.error, 'remote', JSON.stringify(ro));
  assert.match(ro.detail, /Permission denied/);
  // A server that takes keys only: no prompt, refused at once.
  const keysOnly = path.join(dir, 'ssh-keys-only');
  fs.writeFileSync(keysOnly, "#!/usr/bin/env bash\necho 'admin@192.0.2.51: Permission denied (publickey).' >&2; exit 255\n", { mode: 0o755 });
  const na = await setup.registerWithPassword(keysOnly, profile, pub, 'pw-ok', { spawnPty: pty.spawn, timeoutMs: 10000 });
  assert.strictEqual(na.error, 'noauth');
  // A second prompt after the password (keyboard-interactive, then password) ends at once, not at the timeout.
  const twice = path.join(dir, 'ssh-twice');
  fs.writeFileSync(twice, `#!/usr/bin/env bash
printf "(admin@192.0.2.51) Password: "; IFS= read -rs pw; echo
printf "admin@192.0.2.51's password: "; IFS= read -rs pw; echo; exit 255
`, { mode: 0o755 });
  const t0 = Date.now();
  const tw = await setup.registerWithPassword(twice, profile, pub, 'nope', { spawnPty: pty.spawn, timeoutMs: 10000 });
  assert.strictEqual(tw.error, 'password');
  assert.ok(Date.now() - t0 < 5000, 'no wait for the timeout');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the 도구 list offers btop only when turned on and local unless turned off; an old ssh tool setting is ignored', () => {
  assert.deepStrictEqual(config.enabledTools(config.newProfile({ host: 'h', user: 'u' })), ['local'], 'a new profile: 서버 모니터링 off');
  assert.deepStrictEqual(config.enabledTools({ tabs: { btop: true, shell: true, local: true, tmux: true } }), ['btop', 'local'], 'saved on stays on');
  assert.deepStrictEqual(config.enabledTools({ tabs: { btop: false, shell: true } }), ['local']);
  assert.deepStrictEqual(config.enabledTools({ tabs: { local: false } }), [], 'btop never saved: off');
  assert.deepStrictEqual(config.enabledTools(null), ['local']);
  assert.ok(!('shell' in config.newProfile({ host: 'h', user: 'u' }).tabs));
});

test('서버 모니터링 goes off once for a profile saved while it was on by default; turned on again it stays on', () => {
  const cfg = { profiles: [
    { name: 'old', tabs: { btop: true, local: false, tmux: true }, btopAtStart: true },
    { name: 'bare' },
    config.newProfile({ name: 'new', host: 'h', user: 'u' }),
    null,
  ] };
  assert.strictEqual(config.monitorOffOnce(cfg), true);
  assert.deepStrictEqual(cfg.profiles[0], { name: 'old', tabs: { btop: false, local: false, tmux: true }, btopAtStart: false, monitorOff: 1 },
    'off, the other tools kept');
  assert.deepStrictEqual(cfg.profiles[1], { name: 'bare', tabs: { btop: false }, btopAtStart: false, monitorOff: 1 });
  assert.strictEqual(cfg.profiles[2].btopAtStart, undefined, 'a profile made off is left as it is');
  assert.deepStrictEqual(config.enabledTools(cfg.profiles[0]), []);
  cfg.profiles[0].tabs.btop = true; // turned on again in 설정
  cfg.profiles[0].btopAtStart = true;
  assert.strictEqual(config.monitorOffOnce(cfg), false, 'nothing changes the second time');
  assert.deepStrictEqual(config.enabledTools(cfg.profiles[0]), ['btop']);
  assert.strictEqual(cfg.profiles[0].btopAtStart, true);
  assert.strictEqual(config.monitorOffOnce({}), false);
  assert.strictEqual(config.monitorOffOnce(null), false);
});

// What the test script prints on a server set up by server/bootstrap.sh (an account in wa-admin).
const FULL = ['WA_OK', 'tmux=1', 'work=1', 'btop=1', 'tmuxv=tmux 3.4', 'tmuxconf=managed', 'agent=1', 'hook=1', 'waaccount=1', 'waadmin=1',
  'usage=1', 'usagefresh=1', 'version=1', 'layout=1', 'release=2026.11.10', 'os_ID=ubuntu', 'os_VERSION_ID="24.04"', ''].join('\n');
const without = (...keys) => FULL.split('\n').filter((l) => !keys.some((k) => l.startsWith(k + '='))).join('\n');
const byLabel = (rep) => Object.fromEntries(rep.items.map((i) => [i.label, i]));

test('testScript: the server probes are read-only, sudo-free, without double quotes, and still validate paths', () => {
  const s = setup.testScript({ paths: { work: '/usr/local/bin/work', btop: '/usr/bin/btop' } });
  assert.doesNotMatch(s, /"/, 'no double quotes (Windows ssh)');
  assert.doesNotMatch(s, /\bsudo\b|>\s*\/(etc|srv|var)/, 'nothing is written, nothing runs as root');
  for (const x of ['tmux -V', "grep -qxF '# managed by work-all'", '/srv/work-all/agent/setup.sh', '/srv/work-all/hook/install-notify-hook.sh',
    '/usr/local/sbin/wa-account', 'id -nG', '/var/lib/wa-usage/usage.json -mmin', '/srv/work-all/VERSION', '/etc/os-release']) assert.ok(s.includes(x), x);
  assert.match(s, /\[ -x '\/usr\/bin\/btop' \] \|\| command -v btop/);
  const bad = setup.testScript({ paths: { work: "/x';rm -rf ~;'", btop: '/y z' } });
  assert.doesNotMatch(bad, /rm -rf|\/y z/, 'unsafe paths never reach the shell');
  assert.doesNotMatch(bad, /echo work=1/);
  // It runs under a POSIX sh and prints only key=value lines after WA_OK.
  const out = require('child_process').execFileSync('sh', [], { input: s }).toString();
  assert.match(out, /^WA_OK\n/);
  assert.ok(out.split('\n').filter(Boolean).slice(1).every((l) => /^[A-Za-z_]+=/.test(l)), out);
});

test('parseTest: an old server that prints only tmux/work/btop', () => {
  const r = setup.parseTest(0, 'WA_OK\ntmux=1\nwork=1\nbtop=1\n', '');
  assert.deepStrictEqual([r.ok, r.tmux, r.work, r.btop], [true, true, true, true]);
  assert.deepStrictEqual(r.server, { tmuxVersion: '', tmuxConf: null, agent: false, hook: false, waAccount: false, waAdmin: false, usage: null, version: null, os: null });
  const items = byLabel(r.report);
  assert.deepStrictEqual(r.report.items.map((i) => i.group), ['필수', '권장', '권장', '권장', '권장', '선택'], 'no 관리 rows for an account outside wa-admin');
  assert.strictEqual(items.tmux.text, '있음');
  assert.strictEqual(items['AI agent 설치본'].text, 'AI agent 설치본 없음: 설정 > AI 프로그램 설치를 쓸 수 없습니다');
  assert.strictEqual(r.report.missing, 3, 'tmux.conf, agent, hook');
  assert.deepStrictEqual(r.report.fix, setup.fixCommands());
  assert.strictEqual(r.report.old, '', 'no VERSION: no version nag');
});

test('parseTest: a server set up by bootstrap.sh has everything, no fix commands', () => {
  const r = setup.parseTest(0, FULL, '');
  assert.deepStrictEqual(r.server, { tmuxVersion: 'tmux 3.4', tmuxConf: 'managed', agent: true, hook: true, waAccount: true, waAdmin: true, usage: 'fresh',
    version: { layout: 1, release: '2026.11.10' }, os: { id: 'ubuntu', versionId: '24.04' } });
  assert.ok(r.report.items.every((i) => i.ok), JSON.stringify(r.report.items));
  assert.deepStrictEqual(r.report.items.map((i) => i.label),
    ['tmux', 'tmux 공용 설정', 'work', 'AI agent 설치본', '알림 훅', 'btop', '계정 관리 도구', '사용량 수집']);
  assert.strictEqual(byLabel(r.report).tmux.text, 'tmux 3.4');
  assert.deepStrictEqual([r.report.missing, r.report.fix, r.report.old], [0, null, '']);
  assert.deepStrictEqual([r.report.os, r.report.version], ['ubuntu 24.04', 'layout 1 · release 2026.11.10']);
});

test('parseTest: a partial server (no agent, no hook, a wa-admin member without wa-usage)', () => {
  const r = setup.parseTest(0, without('agent', 'hook', 'usage', 'usagefresh', 'btop'), '');
  const items = byLabel(r.report);
  assert.strictEqual(items['알림 훅'].text, '알림 훅 없음: 응답 대기 표시·알림·자동 compact가 동작하지 않습니다');
  assert.strictEqual(items['사용량 수집'].text, '사용량 수집 없음: 사용량 현황에 서버 집계가 나오지 않습니다');
  assert.strictEqual(items.btop.ok, false);
  assert.strictEqual(r.report.missing, 3, 'agent, hook, usage; btop (선택) does not count');
  assert.deepStrictEqual(r.report.fix, setup.fixCommands());
  const stale = setup.parseTest(0, without('usagefresh'), '');
  assert.match(byLabel(stale.report)['사용량 수집'].text, /^사용량 수집이 멈췄습니다: usage\.json이 10분 넘게/);
  // Only btop missing: informed, no fix block.
  const noBtop = setup.parseTest(0, without('btop'), '');
  assert.deepStrictEqual([noBtop.report.missing, noBtop.report.fix], [0, null]);
  // No tmux: the one item that blocks.
  const noTmux = setup.parseTest(0, without('tmux', 'tmuxv'), '');
  assert.strictEqual(noTmux.tmux, false);
  assert.match(byLabel(noTmux.report).tmux.text, /^tmux 없음: /);
  // A hand-made /etc/tmux.conf counts as there.
  const own = byLabel(setup.parseTest(0, FULL.replace('tmuxconf=managed', 'tmuxconf=own'), '').report)['tmux 공용 설정'];
  assert.deepStrictEqual([own.ok, own.text], [true, '직접 만든 /etc/tmux.conf (work-all 설정으로 바뀌지 않음)']);
});

test('parseTest: a layout older than this build expects asks for the rerun; a hand-built server without VERSION is not nagged', () => {
  assert.strictEqual(setup.SERVER_LAYOUT, 1);
  const old = setup.parseTest(0, FULL.replace('layout=1', 'layout=0'), '');
  assert.deepStrictEqual([old.report.missing, old.report.old], [0, '서버 구성이 오래됐습니다. 아래 명령을 다시 실행하면 갱신됩니다']);
  assert.deepStrictEqual(old.report.fix, setup.fixCommands());
  const noLayout = setup.parseTest(0, without('layout'), '');
  assert.ok(noLayout.report.old, 'a VERSION without a layout line is older than layout 1');
  const hand = setup.parseTest(0, without('version', 'layout', 'release'), '');
  assert.deepStrictEqual([hand.report.missing, hand.report.old, hand.report.fix, hand.report.version], [0, '', null, '']);
});

test('fixCommands: download and check the server bundle from the release, then run bootstrap.sh as root', () => {
  assert.deepStrictEqual(setup.fixCommands('https://example.com/rel'), [
    'curl -fLO https://example.com/rel/work-all-server.tar.gz && curl -fLO https://example.com/rel/SHA256SUMS',
    'sha256sum -c --ignore-missing SHA256SUMS && tar xzf work-all-server.tar.gz',
    'sudo bash work-all-server/bootstrap.sh --admin <관리자 계정>',
  ]);
  assert.ok(setup.fixCommands()[0].includes(`${require('../lib/update').GITHUB_RELEASES}/work-all-server.tar.gz`), 'the update channel base');
});

test('btop: no path by default, and the command tries the set path, PATH, then /snap/bin', () => {
  const remote = require('../lib/remote');
  assert.strictEqual(config.newProfile({ host: 'h', user: 'u' }).paths.btop, '', 'apt/dnf put btop in /usr/bin, snap in /snap/bin: looked up');
  assert.strictEqual(remote.btopCommand(''), 'command -v btop >/dev/null 2>&1 && exec btop || exec /snap/bin/btop');
  assert.strictEqual(remote.btopCommand('/snap/bin/btop'), "[ -x '/snap/bin/btop' ] && exec '/snap/bin/btop'; command -v btop >/dev/null 2>&1 && exec btop || exec /snap/bin/btop",
    'an old default path that is not there falls through to PATH');
  assert.strictEqual(remote.btopCommand("/x';y"), remote.btopCommand(''), 'an unsafe path is ignored');
});

test('loadProfile reads an own config whose only profile is a local one (no ssh block)', () => {
  const own = path.join(dir, 'own-local', 'config.json');
  const local = { name: 'local', kind: 'local', wsl: { distro: 'work-all', user: 'leejh' }, paths: {} };
  config.saveOwn(own, [local], 'local', { ui: { mode: 'tmux' } });
  const saved = process.env.WORK_ALL_DATA;
  process.env.WORK_ALL_DATA = path.join(dir, 'no-launcher-here');
  try {
    const loaded = config.loadProfile([], own);
    assert.strictEqual(loaded.file, own);
    assert.deepStrictEqual(loaded.profile, local);
    assert.strictEqual(loaded.cfg.ui.mode, 'tmux');
  } finally {
    if (saved === undefined) delete process.env.WORK_ALL_DATA; else process.env.WORK_ALL_DATA = saved;
  }
});
