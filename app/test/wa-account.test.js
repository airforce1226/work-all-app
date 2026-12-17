'use strict';
// server/wa-account in its dry mode: the checks run for real (getent, id, pgrep on this host), the
// commands that change the system are only printed.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawnSync } = require('child_process');
const os = require('os');

// The account running the tests: a real one on this host, outside the personal-account group, so protected.
const ME = os.userInfo().username;
const UID = process.getuid();

const script = path.join(__dirname, '..', '..', 'server', 'wa-account');
const run = (args, input = '', env = {}) => {
  const r = spawnSync('bash', [script, ...args], {
    input, encoding: 'utf8', env: { ...process.env, WA_ACCOUNT_DRY: '1', SUDO_USER: ME, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test('list prints the personal accounts with their groups and whether they are protected', () => {
  const r = run(['list']);
  assert.strictEqual(r.code, 0, r.err);
  const me = r.out.split('\n').find((l) => l.startsWith(`${ME}\t${UID}\t`));
  assert.ok(me, r.out);
  assert.strictEqual(me.split('\t').length, 5);
  assert.strictEqual(me.split('\t')[3], '1', 'not a personal account (or an admin): protected');
  assert.strictEqual(me.split('\t')[4], 'changed', 'no 24 h record');
  assert.ok(!/^nobody\t/m.test(r.out), 'no system accounts');
});

test('create rejects an existing user', () => {
  const r = run(['create', ME], 'longenough1\n');
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /이미 있는 계정/);
  assert.doesNotMatch(r.out, /DRY: useradd/);
});

test('create rejects names outside the rule and reserved names', () => {
  for (const name of ['Kim', '1abc', 'a', 'admin', 'wa-admin', 'a;b', 'docker', 'sudo', 'wheel', 'wa-user', 'lxd', 'incus', 'libvirt', 'kvm', 'disk', 'adm', 'shadow', 'staff', 'x'.repeat(33)]) {
    const r = run(['create', name], 'longenough1\n');
    assert.ok(r.code === 1 || r.code === 2, `${name}: ${r.code}`);
    assert.doesNotMatch(r.out, /DRY: useradd/, name);
  }
  assert.strictEqual(run(['create'], 'longenough1\n').code, 2, 'no name');
  assert.strictEqual(run(['frob', 'newbie']).code, 2, 'unknown command');
});

test('create gives the default password, to be changed at the first login, and starts the 24 h window', () => {
  for (const input of ['', 'longenough1\n', 'x:y\n']) { // what an older work-all sends on stdin is ignored
    const r = run(['create', 'newbie'], input, { WA_ACCOUNT_NOW: '1800000000' });
    assert.strictEqual(r.code, 0, r.err);
    assert.match(r.out, /^DRY: useradd -m -d \/home\/newbie -K HOME_MODE=0750 -s \/bin\/bash -G workshare,users,wa-user newbie$/m);
    assert.match(r.out, /^DRY: chpasswd$/m);
    assert.match(r.out, /^DRY: chage -d 0 newbie$/m);
    assert.match(r.out, /^DRY: record newbie start=1800000000$/m);
    assert.ok(r.out.indexOf('DRY: chpasswd') < r.out.indexOf('DRY: chage -d 0'), 'expired after it is set');
    for (const d of ['project', 'outbox', 'inbox', 'screenshots']) assert.match(r.out, new RegExp(`/home/newbie/${d}`));
    assert.match(r.out, new RegExp(`^DRY: logger -t wa-account ${ME} create newbie$`, 'm'));
  }
});

test('passwd and delete refuse protected, missing and own accounts', () => {
  for (const name of [ME, 'root', 'nosuchuser']) {
    assert.strictEqual(run(['passwd', name], 'longenough1\n').code, 1, `passwd ${name}`);
    const d = run(['delete', name]);
    assert.strictEqual(d.code, 1, `delete ${name}`);
    assert.doesNotMatch(d.out, /DRY: userdel/);
  }
  const self = run(['delete', 'newbie'], '', { SUDO_USER: 'newbie' });
  assert.strictEqual(self.code, 1);
  assert.match(self.err, /자기 계정/);
});

// Review fixes. WA_ACCOUNT_DRY_USERS (dry mode only) adds accounts as name:uid:groups:home lines; an empty
// groups field stands for a failed group lookup.
const fs = require('fs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-account-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const homes = path.join(tmp, 'home');
fs.mkdirSync(path.join(homes, 'kimtest'), { recursive: true });
fs.writeFileSync(path.join(homes, 'kimtest', 'data'), Buffer.alloc(200 * 1024));
const fake = {
  WA_ACCOUNT_DRY_USERS: `kimtest:1500:kimtest,workshare,wa-user:${homes}/kimtest\nghost:1501::${homes}/ghost\n`
    + `svcrunner:1502:svcrunner:${homes}/svcrunner\n`,
  WA_ACCOUNT_HOME_ROOT: homes, WA_ACCOUNT_BACKUP_DIR: path.join(tmp, 'backups'),
};

// A service account (gitlab-runner on the work server) is a fake here: CI runners have none.
test('passwd and delete refuse accounts wa-account did not make (service accounts)', () => {
  assert.strictEqual(run(['passwd', 'svcrunner'], 'longenough1\n', fake).code, 1, 'passwd');
  assert.strictEqual(run(['delete', 'svcrunner'], '', fake).code, 1, 'delete');
  const r = run(['list'], '', fake);
  const line = r.out.split('\n').find((l) => l.startsWith('svcrunner\t'));
  assert.ok(line, r.out);
  assert.strictEqual(line.split('\t')[3], '1', 'listed as protected');
});

test('create gives the wa-user marker group', () => {
  const r = run(['create', 'newbie'], 'longenough1\n');
  assert.match(r.out, /^DRY: useradd -m -d \/home\/newbie -K HOME_MODE=0750 -s \/bin\/bash -G workshare,users,wa-user newbie$/m);
});

test('a failed group lookup counts as protected', () => {
  assert.strictEqual(run(['passwd', 'ghost'], 'longenough1\n', fake).code, 1);
});

test('delete backs up a managed account, then deletes it', () => {
  const r = run(['delete', 'kimtest'], '', { ...fake, WA_ACCOUNT_AVAIL_KB: String(100 * 1024 * 1024) });
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /DRY: tar -C .* -czf .*kimtest-\d{14}\.tar\.gz\.partial kimtest/);
  assert.match(r.out, /DRY: userdel -r kimtest/);
  assert.match(r.out, /^backup=.*kimtest-\d{14}\.tar\.gz$/m);
});

test('delete stops with exit 4 and says what runs when the account is busy; force logs it out before the backup', () => {
  const env = { ...fake, WA_ACCOUNT_AVAIL_KB: String(100 * 1024 * 1024), WA_ACCOUNT_DRY_BUSY: 'kimtest' };
  const busy = run(['delete', 'kimtest'], '', env);
  assert.strictEqual(busy.code, 4, busy.err);
  assert.match(busy.err, /kimtest 계정이 로그인해 있거나 프로그램이 돌고 있습니다: claude 1, bash 1/);
  assert.doesNotMatch(busy.out, /DRY: (usermod|pkill|tar|userdel)/, 'nothing happens without force');
  const forced = run(['delete', 'kimtest', 'force'], '', env);
  assert.strictEqual(forced.code, 0, forced.err);
  const order = ['DRY: usermod -L -e 1 kimtest', 'DRY: loginctl terminate-user kimtest', 'DRY: pkill -TERM -u', 'DRY: pkill -KILL -u', 'DRY: tar -C', 'DRY: userdel -r kimtest'].map((x) => forced.out.indexOf(x));
  assert.ok(order.every((i) => i >= 0), forced.out);
  assert.deepStrictEqual([...order].sort((a, b) => a - b), order, 'locked, logged out, then archived and deleted');
  const idle = run(['delete', 'kimtest', 'force'], '', { ...env, WA_ACCOUNT_DRY_BUSY: '' });
  assert.strictEqual(idle.code, 0, idle.err);
  assert.doesNotMatch(idle.out, /DRY: (usermod|pkill)/, 'force on an idle account logs nobody out');
});

test('delete force checks the backup space before logging anyone out, and takes no other third word', () => {
  const env = { ...fake, WA_ACCOUNT_AVAIL_KB: '1', WA_ACCOUNT_DRY_BUSY: 'kimtest' };
  const r = run(['delete', 'kimtest', 'force'], '', env);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /백업할 공간이 부족합니다/);
  assert.doesNotMatch(r.out, /DRY: (usermod|pkill)/, 'a refusal leaves the account untouched');
  assert.strictEqual(run(['delete', 'kimtest', 'now'], '', env).code, 2);
});

test('a changing command finishes when its reader goes away (the app closed during a delete), and still answers normally', () => {
  const state = fs.mkdtempSync(path.join(tmp, 'gone-'));
  fs.writeFileSync(path.join(state, 'kimtest'), 'start=1\n');
  // The reader exits at once: every write of the command meets a closed pipe. The record is dropped by the
  // last step of delete, so it is gone only when the command ran to its end.
  const env = { ...process.env, WA_ACCOUNT_DRY: '1', SUDO_USER: ME, ...fake, WA_ACCOUNT_AVAIL_KB: String(100 * 1024 * 1024), WA_ACCOUNT_STATE_DIR: state };
  const r = spawnSync('bash', ['-c', `bash '${script}' delete kimtest 2>&1 | true; echo "rc=\${PIPESTATUS[0]}"`], { encoding: 'utf8', env });
  assert.match(r.stdout, /^rc=0$/m, r.stdout + r.stderr);
  assert.ok(!fs.existsSync(path.join(state, 'kimtest')), 'delete ran to its end');
  const ok = run(['delete', 'kimtest'], '', { ...fake, WA_ACCOUNT_AVAIL_KB: String(100 * 1024 * 1024) });
  assert.match(ok.out, /^backup=/m, 'output still comes once the command ends');
  const bad = run(['delete', 'root']);
  assert.strictEqual(bad.code, 1);
  assert.match(bad.err, /^wa-account: /m, 'errors still go to stderr');
});

test('delete refuses when the home does not fit next to the backups with 5 GB to spare', () => {
  const r = run(['delete', 'kimtest'], '', { ...fake, WA_ACCOUNT_AVAIL_KB: String(5 * 1024 * 1024 + 100) });
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /공간/);
  assert.doesNotMatch(r.out, /DRY: (tar|userdel)/);
});

test('create starts the agent setup in the new account, as that account and without the logins', () => {
  const r = run(['create', 'newbie'], 'longenough1\n', { WA_ACCOUNT_AGENT_SETUP: path.join(__dirname, '..', '..', 'server', 'agent', 'setup.sh') });
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /^DRY: setsid -f runuser -u newbie -- bash \S+\/server\/agent\/setup\.sh claude codex \(WA_AGENT_NO_LOGIN=1\)$/m);
  assert.match(r.out, /^agent-setup=started$/m);
  assert.ok(r.out.indexOf('agent-setup=started') < r.out.indexOf('created newbie'), 'started before the reply');
  const none = run(['create', 'newbie'], 'longenough1\n', { WA_ACCOUNT_AGENT_SETUP: '/nonexistent/setup.sh' });
  assert.strictEqual(none.code, 0, none.err);
  assert.match(none.out, /^agent-setup=skipped$/m);
  assert.doesNotMatch(none.out, /setsid -f runuser/);
});

test('create puts the new account on the phone list (once, on a line of its own) and starts the shared logins now', () => {
  const fs = require('fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-account-phone-'));
  try {
    const list = path.join(dir, 'phone-users');
    fs.writeFileSync(list, '# who may use the phone\nalpha\nbeta  # note');
    const r = run(['create', 'newbie'], '', { WA_ACCOUNT_PHONE_USERS: list });
    assert.strictEqual(r.code, 0, r.err);
    assert.match(r.out, /^phone=allowed$/m);
    assert.match(r.out, /^DRY: systemctl start --no-block wa-shared-login\.service$/m);
    assert.strictEqual(fs.readFileSync(list, 'utf8'), '# who may use the phone\nalpha\nbeta  # note\nnewbie\n');
    fs.writeFileSync(list, 'newbie # already\n');
    const again = run(['create', 'newbie'], '', { WA_ACCOUNT_PHONE_USERS: list });
    assert.strictEqual(again.code, 0, again.err);
    assert.doesNotMatch(again.out, /phone=allowed/);
    assert.strictEqual(fs.readFileSync(list, 'utf8'), 'newbie # already\n');
    const missing = run(['create', 'newbie'], '', { WA_ACCOUNT_PHONE_USERS: path.join(dir, 'none') });
    assert.strictEqual(missing.code, 0, missing.err);
    assert.ok(!fs.existsSync(path.join(dir, 'none')), 'no list is made where the server keeps none');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// The 24 h window: records in a test folder, a fake shadow file and clock.
test('passwd resets to the default, expires and unlocks it, with a new window on disk', () => {
  const state = fs.mkdtempSync(path.join(tmp, 'state-'));
  const r = run(['passwd', 'kimtest'], '', { ...fake, WA_ACCOUNT_STATE_DIR: state, WA_ACCOUNT_NOW: '1800000000' });
  assert.strictEqual(r.code, 0, r.err);
  const lines = r.out.split('\n');
  assert.deepStrictEqual(lines.filter((l) => l.startsWith('DRY: ')), ['DRY: chpasswd', 'DRY: chage -d 0 kimtest', 'DRY: usermod -U kimtest', `DRY: logger -t wa-account ${ME} passwd kimtest`]);
  assert.match(r.out, /^password reset for kimtest$/m);
  assert.strictEqual(fs.readFileSync(path.join(state, 'kimtest'), 'utf8'), 'start=1800000000\n');
  assert.strictEqual(fs.statSync(path.join(state, 'kimtest')).mode & 0o777, 0o600);
});

test('sweep: a changed password clears the record, a fresh one waits, an old one is locked, others are left alone', () => {
  const state = fs.mkdtempSync(path.join(tmp, 'state-'));
  const now = 1800000000;
  const users = ['kim1:1601:kim1,wa-user:/h/kim1', 'kim2:1602:kim2,wa-user:/h/kim2', 'kim3:1603:kim3,wa-user:/h/kim3',
    'boss:1604:boss,wa-user,sudo:/h/boss'].join('\n');
  const env = { WA_ACCOUNT_DRY_USERS: users, WA_ACCOUNT_STATE_DIR: state, WA_ACCOUNT_NOW: String(now),
    WA_ACCOUNT_DRY_SHADOW: 'kim1:20400\nkim2:0\nkim3:0\nboss:0' };
  for (const [n, start] of [['kim1', now - 100], ['kim2', now - 3600], ['kim3', now - 90000], ['boss', now - 90000], ['gone', now - 90000]]) {
    fs.writeFileSync(path.join(state, n), `start=${start}\n`);
  }
  fs.writeFileSync(path.join(state, 'Bad;name'), 'start=1\n');
  const status = () => Object.fromEntries(run(['list'], '', env).out.split('\n').filter((l) => /^(kim[123]|boss)\t/.test(l)).map((l) => [l.split('\t')[0], l.split('\t')[4]]));
  assert.deepStrictEqual(status(), { kim1: 'changed', kim2: `pending:${86400 - 3600}`, kim3: 'pending:0', boss: 'pending:0' });

  const r = run(['sweep'], '', env);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /^DRY: usermod -L kim3$/m);
  assert.doesNotMatch(r.out, /usermod -L (kim1|kim2|boss)/);
  assert.match(r.out, /^DRY: logger -t wa-account sweep kim1: password changed$/m);
  assert.match(r.out, /^DRY: logger -t wa-account sweep boss: protected now, record removed, left alone$/m);
  assert.ok(!fs.existsSync(path.join(state, 'kim1')), 'changed: record removed');
  assert.ok(!fs.existsSync(path.join(state, 'gone')), 'no such account: record removed');
  assert.strictEqual(fs.readFileSync(path.join(state, 'kim2'), 'utf8'), `start=${now - 3600}\n`);
  assert.strictEqual(fs.readFileSync(path.join(state, 'kim3'), 'utf8'), `start=${now - 90000}\nlocked=${now}\n`);
  assert.ok(!fs.existsSync(path.join(state, 'boss')), 'protected now: its record goes (no hourly log), the account is not touched');
  assert.ok(fs.existsSync(path.join(state, 'Bad;name')), 'a file that is no account name is not touched');
  assert.deepStrictEqual(status(), { kim2: `pending:${86400 - 3600}`, kim3: 'locked', boss: 'changed', kim1: 'changed' });

  const again = run(['sweep'], '', env);
  assert.strictEqual(again.code, 0, again.err);
  assert.doesNotMatch(again.out, /usermod/, 'idempotent');
  // A reset of the locked account: unlocked and a new window.
  const reset = run(['passwd', 'kim3'], '', env);
  assert.match(reset.out, /^DRY: usermod -U kim3$/m);
  assert.strictEqual(fs.readFileSync(path.join(state, 'kim3'), 'utf8'), `start=${now}\n`);
  assert.strictEqual(status().kim3, 'pending:86400');
});

test('sweep needs root outside the dry mode', () => {
  const r = spawnSync('bash', [script, 'sweep'], { encoding: 'utf8', env: { ...process.env, WA_ACCOUNT_DRY: '' } });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /root/);
});

test('a dry run never acts as root, and the clock override takes digits only', () => {
  const src = fs.readFileSync(script, 'utf8');
  assert.match(src, /^\[ -z "\$DRY" \] \|\| \[ "\$EUID" -ne 0 \] \|\| die /m, 'the dry mode refuses root');
  assert.match(src, /^if \[ -n "\$DRY" \]; then\n(?:  .*\n)*  STATE_DIR=\$\{WA_ACCOUNT_STATE_DIR:-\}\n  NOW=\$\{WA_ACCOUNT_NOW:-\$NOW\}\n  FAKE_SHADOW=/m, 'the overrides are read in the dry mode only');
  for (const bad of ['1800000000; rm -rf /', '-1', 'x']) {
    const r = run(['list'], '', { WA_ACCOUNT_NOW: bad });
    assert.strictEqual(r.code, 1, bad);
    assert.match(r.err, /WA_ACCOUNT_NOW/);
  }
});

test('accounts in an admin group (sudo, wheel, admin), a group that reaches root (docker, lxd, incus, libvirt, disk) or reads the logs or hashes (adm, shadow) are protected', () => {
  for (const g of ['docker', 'lxd', 'incus', 'incus-admin', 'libvirt', 'disk', 'adm', 'shadow', 'sudo', 'wheel', 'admin', 'wa-admin']) {
    const env = { WA_ACCOUNT_DRY_USERS: `risky:1700:risky,wa-user,${g}:/h/risky` };
    const r = run(['passwd', 'risky'], '', env);
    assert.strictEqual(r.code, 1, g);
    assert.match(r.err, /보호된 계정/, g);
    assert.strictEqual(run(['list'], '', env).out.split('\n').find((l) => l.startsWith('risky\t')).split('\t')[3], '1', g);
  }
  assert.strictEqual(run(['passwd', 'risky'], '', { WA_ACCOUNT_DRY_USERS: 'risky:1700:risky,wa-user,workshare,users:/h/risky' }).code, 0);
});

test('the status comes from the password itself: a change wins over a lock flag, a lock made elsewhere counts', () => {
  const state = fs.mkdtempSync(path.join(tmp, 'state-'));
  const now = 1800000000;
  const env = { WA_ACCOUNT_DRY_USERS: 'kim5:1605:kim5,wa-user:/h/kim5\nkim6:1606:kim6,wa-user:/h/kim6', WA_ACCOUNT_STATE_DIR: state,
    WA_ACCOUNT_NOW: String(now), WA_ACCOUNT_DRY_SHADOW: 'kim5:0:L\nkim6:20400:L' };
  fs.writeFileSync(path.join(state, 'kim5'), `start=${now - 100}\n`);
  fs.writeFileSync(path.join(state, 'kim6'), `start=${now - 90000}\nlocked=${now - 100}\n`);
  const st = Object.fromEntries(run(['list'], '', env).out.split('\n').filter((l) => /^kim[56]\t/.test(l)).map((l) => [l.split('\t')[0], l.split('\t')[4]]));
  assert.deepStrictEqual(st, { kim5: 'locked', kim6: 'changed' });
  const r = run(['sweep'], '', env);
  assert.doesNotMatch(r.out, /usermod -L/);
  assert.ok(!fs.existsSync(path.join(state, 'kim6')), 'changed: record removed although it said locked');
});

test('changing commands wait for each other on the lock file', () => {
  const state = fs.mkdtempSync(path.join(tmp, 'state-'));
  const holder = require('child_process').spawn('flock', [path.join(state, '.lock'), 'sleep', '1.5'], { stdio: 'ignore' });
  const t0 = Date.now();
  spawnSync('sleep', ['0.2']);
  const r = run(['sweep'], '', { WA_ACCOUNT_STATE_DIR: state });
  holder.kill();
  assert.strictEqual(r.code, 0, r.err);
  assert.ok(Date.now() - t0 >= 1200, 'sweep waited for the lock');
  assert.ok(fs.existsSync(path.join(state, '.lock')));
});

test('create and passwd set the initial password 1234 through chpasswd and print it on stdout only', () => {
  const env = { WA_ACCOUNT_DRY_USERS: 'kim7:1607:kim7,wa-user:/h/kim7' };
  for (const args of [['create', 'newbie'], ['passwd', 'kim7']]) {
    const r = run(args, '', env);
    assert.strictEqual(r.code, 0, r.err);
    const lines = r.out.split('\n').filter((l) => l.startsWith('password='));
    assert.deepStrictEqual(lines, ['password=1234'], r.out);
    assert.ok(!r.out.split('\n').some((l) => l.startsWith('DRY: ') && l.includes('1234')), 'not on any command line (logger, chpasswd)');
    assert.ok(!r.err.includes('1234'));
    assert.match(r.out, /^DRY: chpasswd$/m);
  }
});

test('an account with a sudo rule of its own is protected; sudo saying it may not run anything leaves it open', () => {
  const fakeSudo = path.join(tmp, 'fake-sudo');
  fs.writeFileSync(fakeSudo, '#!/bin/sh\n[ "$1 $2 $3" = "-n -l -U" ] || exit 9\ncase "$4" in\n'
    + '  ruled) printf "User ruled may run the following commands on host:\\n    (root) /usr/bin/systemctl\\n" ;;\n'
    + '  broken) echo "sudo: unable to resolve host" >&2; exit 1 ;;\n'
    + '  *) echo "User $4 is not allowed to run sudo on host." ;;\nesac\n', { mode: 0o755 });
  const users = 'ruled:1701:ruled,wa-user:/h/ruled\nplain:1702:plain,wa-user:/h/plain\nbroken:1703:broken,wa-user:/h/broken';
  const env = { WA_ACCOUNT_DRY_USERS: users, WA_ACCOUNT_SUDO: fakeSudo };
  const list = run(['list'], '', env).out.split('\n');
  const prot = (n) => list.find((l) => l.startsWith(`${n}\t`)).split('\t')[3];
  assert.deepStrictEqual(['ruled', 'plain', 'broken'].map(prot), ['1', '0', '1'], 'a failed check counts as a rule');
  const r = run(['passwd', 'ruled'], '', env);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /보호된 계정/);
  assert.strictEqual(run(['passwd', 'plain'], '', env).code, 0);
});

// --- account requests (관리자에게 계정 요청) through the gate ------------------------------------------------
const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIR4U1b4aP3oYmOCULh5x9PCk3ykgKBWnoPTtWoViGDP me@pc';
const HASH = '$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1';
const reqEnv = (dir, extra = {}) => ({ WA_ACCOUNT_REQ_DIR: dir, WA_ACCOUNT_STATE_DIR: path.join(dir, '..', 'pending-' + path.basename(dir)), WA_ACCOUNT_NOW: '1800000000', ...extra });
const gate = (verb, body, dir, extra = {}) => run([verb], JSON.stringify(body), reqEnv(dir, { SUDO_USER: 'wa-gate', ...extra }));
// The one JSON line (the dry mode also prints its DRY: lines).
const json = (out) => JSON.parse(out.split('\n').find((l) => l.startsWith('{')));
const ask = (dir, over = {}, env = {}) => gate('gate-request', { name: '김신입', user: 'kimnew', pwhash: HASH, pubkey: PUB, from: '192.0.2.33', ...over }, dir, env);

test('gate-request stores a pending request with only the token\'s hash, and gate-status answers with the token', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'req-'));
  const r = ask(dir);
  assert.strictEqual(r.code, 0, r.err);
  const { id, token } = json(r.out);
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.ok(token.length >= 24);
  const file = path.join(dir, `${id}.json`);
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual([saved.state, saved.user, saved.name, saved.from, saved.created], ['pending', 'kimnew', '김신입', '192.0.2.33', 1800000000]);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(token), 'only the hash of the token is kept');
  assert.strictEqual(saved.pubkey, PUB);
  const st = gate('gate-status', { id, token }, dir);
  assert.strictEqual(st.code, 0, st.err);
  assert.deepStrictEqual(JSON.parse(st.out), { state: 'pending', user: 'kimnew', created: 1800000000 });
  for (const bad of [{ id, token: 'wrong' }, { id: 'ffffffffffffffff', token }, { id: '../x', token }]) {
    const b = gate('gate-status', bad, dir);
    assert.strictEqual(b.code, 1);
    assert.match(b.err, /요청을 찾을 수 없습니다/);
  }
});

test('gate-request refuses bad fields, existing and reserved ids, a second pending request for an id and more than 30 pending', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'req-'));
  const bad = [
    [{ user: 'Kim' }, /ID는/], [{ user: 'a;b' }, /ID는/], [{ user: 'kim.new' }, /ID는/], [{ user: ME }, /이미 있는 ID/], [{ user: 'nobody' }, /쓸 수 없는 ID|이미 있는 ID/],
    [{ user: 'docker' }, /쓸 수 없는 ID|이미 있는 ID/], [{ name: '' }, /이름은/], [{ name: 'x'.repeat(41) }, /이름은/], [{ name: '<b>' }, /이름은/],
    [{ pwhash: 'plain-password' }, /비밀번호 정보/], [{ pwhash: '$1$abc$def' }, /비밀번호 정보/],
    [{ pubkey: 'ssh-rsa AAAAB3NzaC1yc2E me' }, /공개키/], [{ pubkey: `${PUB}\nssh-ed25519 AAAA x` }, /공개키/],
  ];
  for (const [over, re] of bad) {
    const r = ask(dir, over);
    assert.strictEqual(r.code, 1, JSON.stringify(over));
    assert.match(r.err, re, JSON.stringify(over));
  }
  assert.strictEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.')).length, 0);
  assert.strictEqual(run(['gate-request'], 'not json', reqEnv(dir, { SUDO_USER: 'wa-gate' })).code, 1);
  assert.strictEqual(ask(dir).code, 0);
  const again = ask(dir, { name: '다른 사람' });
  assert.strictEqual(again.code, 1);
  assert.match(again.err, /이미 있습니다/);
  for (let i = 1; i < 30; i++) assert.strictEqual(ask(dir, { user: `kimnew${i}`, from: `192.0.2.${100 + i}` }).code, 0);
  const full = ask(dir, { user: 'kimnew30', from: '192.0.2.200' });
  assert.strictEqual(full.code, 1);
  assert.match(full.err, /많아/);
});

test('only wa-gate runs the gate commands, and wa-gate runs nothing else', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'req-'));
  const mine = run(['gate-request'], '{}', reqEnv(dir));
  assert.strictEqual(mine.code, 1);
  assert.match(mine.err, /wa-gate 계정만/);
  for (const args of [['list'], ['requests'], ['create', 'kimx'], ['approve', '0123456789abcdef'], ['sweep']]) {
    const r = run(args, '', reqEnv(dir, { SUDO_USER: 'wa-gate' }));
    assert.strictEqual(r.code, 1, args.join(' '));
    assert.match(r.err, /계정 요청만/);
    assert.doesNotMatch(r.out, /DRY: useradd/);
  }
});

test('approve makes the account with the requested hash and key, not expired and outside the 24 h window; reject keeps a reason', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'req-'));
  const env = reqEnv(dir);
  const { id, token } = json(ask(dir).out);
  const second = json(ask(dir, { user: 'leenew', name: '이신입' }).out);
  const list = run(['requests'], '', env);
  assert.strictEqual(list.code, 0, list.err);
  const rows = list.out.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(rows.map((x) => [x.user, x.state]), [['kimnew', 'pending'], ['leenew', 'pending']]);
  assert.ok(!list.out.includes('$6$') && !list.out.includes('ssh-ed25519') && !list.out.includes('tokenHash'), 'no hash, key or token for the page');

  const a = run(['approve', id], '', env);
  assert.strictEqual(a.code, 0, a.err);
  assert.match(a.out, /^DRY: useradd -m -d \/home\/kimnew -K HOME_MODE=0750 -s \/bin\/bash -G workshare,users,wa-user kimnew$/m);
  assert.match(a.out, /^DRY: chpasswd -e$/m);
  assert.doesNotMatch(a.out, /chage -d 0|record kimnew|password=/, 'not expired, no 24 h window, no initial password');
  assert.ok(!a.out.split('\n').some((l) => l.startsWith('DRY: ') && l.includes('$6$')), 'the hash is on no command line');
  assert.match(a.out, /^DRY: runuser -u kimnew -- mkdir -m 0750 \/home\/kimnew\/project \/home\/kimnew\/outbox \/home\/kimnew\/inbox \/home\/kimnew\/screenshots$/m);
  assert.ok(a.out.includes(`DRY: runuser -u kimnew -- authorized_keys ${PUB}`), 'written as the account, not by root');
  assert.match(a.out, new RegExp(`^DRY: logger -t wa-account ${ME} approve ${id}: created kimnew$`, 'm'));
  assert.ok(!fs.existsSync(path.join(env.WA_ACCOUNT_STATE_DIR, 'kimnew')), 'no 24 h record: the sweep leaves it alone');
  assert.deepStrictEqual(JSON.parse(gate('gate-status', { id, token }, dir).out), { state: 'approved', user: 'kimnew', created: 1800000000, decided: 1800000000 });
  const twice = run(['approve', id], '', env);
  assert.strictEqual(twice.code, 1);
  assert.match(twice.err, /이미 처리한/);

  const rj = run(['reject', second.id], '자리 배정 후 다시 요청하세요\n\x07', env);
  assert.strictEqual(rj.code, 0, rj.err);
  assert.deepStrictEqual(JSON.parse(gate('gate-status', second, dir).out),
    { state: 'rejected', user: 'leenew', created: 1800000000, decided: 1800000000, reason: '자리 배정 후 다시 요청하세요' });
  assert.match(run(['approve', second.id], '', env).err, /이미 처리한/);
  const after = run(['requests'], '', env).out.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(after.map((x) => [x.user, x.state, x.by]), [['kimnew', 'approved', ME], ['leenew', 'rejected', ME]]);
  // Decided requests go after 30 days.
  const later = run(['requests'], '', { ...env, WA_ACCOUNT_NOW: String(1800000000 + 31 * 86400) });
  assert.strictEqual(later.out.trim(), '');
  assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.')), []);
});

test('approve checks the id again: one taken meanwhile is refused and the request stays pending', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'req-'));
  const { id } = json(ask(dir).out);
  const r = run(['approve', id], '', reqEnv(dir, { WA_ACCOUNT_DRY_USERS: 'kimnew:1650:kimnew,wa-user:/home/kimnew' }));
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /이미 있는 계정입니다: kimnew/);
  assert.doesNotMatch(r.out, /DRY: useradd/);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')).state, 'pending');
  for (const bad of ['../../etc', 'ABCDEF0123456789', '1']) assert.match(run(['approve', bad], '', reqEnv(dir)).err, /요청 번호/);
});

test('every field must match as a whole: a trailing newline, a chosen rounds= or a second key line is refused', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'req-'));
  const rounds = '$6$rounds=999999999$saltstring$' + HASH.split('$')[3];
  const bad = [
    [{ user: 'postgres\n' }, /ID는/], [{ user: 'kimnew\n' }, /ID는/], [{ pwhash: HASH + '\n' }, /비밀번호 정보/], [{ pwhash: rounds }, /비밀번호 정보/],
    [{ pubkey: PUB + '\n' }, /공개키/], [{ name: '김신입\n' }, /이름은/],
  ];
  for (const [over, re] of bad) {
    const r = ask(dir, over);
    assert.strictEqual(r.code, 1, JSON.stringify(over));
    assert.match(r.err, re, JSON.stringify(over));
  }
  assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.')), [], 'nothing stored');
  const { id, token } = json(ask(dir).out);
  for (const body of [{ id: id + '\n', token }, { id, token: token + '\n' }]) {
    const r = gate('gate-status', body, dir);
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /^wa-account: 요청을 찾을 수 없습니다$/m);
  }
});

test('gate-status answers unknown ids and wrong tokens alike, and logs the refusal without the token', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'req-'));
  const { id, token } = json(ask(dir).out);
  const wrong = gate('gate-status', { id, token: 'x'.repeat(32) }, dir);
  const unknown = gate('gate-status', { id: 'ffffffffffffffff', token }, dir);
  assert.strictEqual(wrong.err, unknown.err);
  assert.match(wrong.out, new RegExp(`^DRY: logger -t wa-account gate status refused for request ${id}: wrong token$`, 'm'));
  assert.match(unknown.out, /gate status refused for request ffffffffffffffff: no such request/);
  assert.ok(!wrong.out.includes('x'.repeat(32)) && !unknown.out.includes(token), 'no token in the log');
});

test('at most 2 pending requests from one address and 3 stored a minute per address', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'req-'));
  assert.strictEqual(ask(dir, { user: 'src_a1', from: '192.0.2.7' }).code, 0);
  assert.strictEqual(ask(dir, { user: 'src_a2', from: '192.0.2.7' }).code, 0);
  const third = ask(dir, { user: 'src_a3', from: '192.0.2.7' });
  assert.strictEqual(third.code, 1);
  assert.match(third.err, /이 PC에서 보낸 요청이 아직 승인을/);
  const fourth = ask(dir, { user: 'src_a4', from: '192.0.2.7' });
  assert.strictEqual(fourth.code, 1);
  assert.match(fourth.err, /너무 잦습니다/, 'the fourth attempt in a minute');
  const rate = JSON.parse(fs.readFileSync(path.join(dir, '.rate.json'), 'utf8'));
  assert.strictEqual(rate['192.0.2.7'].length, 3);
  assert.strictEqual(fs.statSync(path.join(dir, '.rate.json')).mode & 0o777, 0o600);
  // A minute later the address may try again (its pending limit still holds).
  const later = gate('gate-request', { name: 'x', user: 'src_a5', pwhash: HASH, pubkey: PUB, from: '192.0.2.7' }, dir, { WA_ACCOUNT_NOW: String(1800000000 + 61) });
  assert.match(later.err, /이 PC에서 보낸 요청이 아직 승인을/);
  assert.strictEqual(ask(dir, { user: 'src_b1', from: '192.0.2.8' }).code, 0, 'another address is not held up');
});

test('a free id with a leftover /home folder is refused at the request and at the approval', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'req-'));
  const homeRoot = fs.mkdtempSync(path.join(tmp, 'homes-'));
  fs.mkdirSync(path.join(homeRoot, 'leftover'));
  fs.symlinkSync('/etc', path.join(homeRoot, 'linked'));
  for (const user of ['leftover', 'linked']) {
    const r = ask(dir, { user }, { WA_ACCOUNT_HOME_ROOT: homeRoot });
    assert.strictEqual(r.code, 1, user);
    assert.match(r.err, /이미 있는 ID/);
  }
  const { id } = json(ask(dir, { user: 'later_home' }).out);
  fs.mkdirSync(path.join(homeRoot, 'later_home'));
  const a = run(['approve', id], '', reqEnv(dir, { WA_ACCOUNT_HOME_ROOT: homeRoot }));
  assert.strictEqual(a.code, 1);
  assert.match(a.err, /이미 있습니다/);
  assert.doesNotMatch(a.out, /DRY: useradd/);
});

test('approve takes the new account back when a sudo rule already names it, and expire makes the first login change it', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'req-'));
  const fakeSudo = path.join(tmp, 'fake-sudo-approve');
  fs.writeFileSync(fakeSudo, '#!/bin/sh\ncase "$4" in\n  ruledreq) printf "User ruledreq may run the following commands on host:\\n    (root) ALL\\n" ;;\n'
    + '  *) echo "User $4 is not allowed to run sudo on host." ;;\nesac\n', { mode: 0o755 });
  const ruled = json(ask(dir, { user: 'ruledreq', from: '192.0.2.61' }).out);
  const r = run(['approve', ruled.id], '', reqEnv(dir, { WA_ACCOUNT_SUDO: fakeSudo }));
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^DRY: userdel -r ruledreq$/m);
  assert.doesNotMatch(r.out, /chpasswd|authorized_keys/);
  assert.match(r.err, /sudo 규칙/);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, `${ruled.id}.json`), 'utf8')).state, 'pending');
  const plain = json(ask(dir, { user: 'plainreq', from: '192.0.2.62' }).out);
  const e = run(['approve', plain.id, 'expire'], '', reqEnv(dir, { WA_ACCOUNT_SUDO: fakeSudo }));
  assert.strictEqual(e.code, 0, e.err);
  assert.match(e.out, /^DRY: chage -d 0 plainreq$/m);
  assert.match(e.out, /approve [0-9a-f]{16}: created plainreq \(password expired\)$/m);
  assert.strictEqual(run(['approve', plain.id, 'other'], '', reqEnv(dir)).code, 2, 'only expire');
});

test('requests carry the confirmation code of the request\'s key, the same the app shows', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'req-'));
  json(ask(dir).out);
  const row = JSON.parse(run(['requests'], '', reqEnv(dir)).out.trim().split('\n').find((l) => l.startsWith('{')));
  assert.match(row.code, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
  const h = require('crypto').createHash('sha256').update(Buffer.from(PUB.split(' ')[1], 'base64')).digest('hex').slice(0, 12).toUpperCase();
  assert.strictEqual(row.code, `${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8)}`, 'the first 12 hex digits of the key\'s SHA-256');
});

test('create and approve set the password last, after every write in the home, and root writes nothing under it', () => {
  const dryLines = (out) => out.split('\n').filter((l) => l.startsWith('DRY: '));
  const check = (lines, user, passwordRe) => {
    const add = lines.findIndex((l) => l.startsWith('DRY: useradd '));
    const pw = lines.findIndex((l) => passwordRe.test(l));
    assert.ok(add >= 0 && pw > add, lines.join('\n'));
    for (const [i, l] of lines.entries()) {
      if (i <= add || !l.includes(`/home/${user}`)) continue;
      assert.ok(l.startsWith(`DRY: runuser -u ${user} -- `), `as the account, not root: ${l}`);
      assert.ok(i < pw, `before the password: ${l}`);
    }
    assert.ok(lines.findIndex((l) => l.includes('authorized_keys') || l.includes('mkdir')) < pw);
  };
  const c = run(['create', 'newbie'], '');
  assert.strictEqual(c.code, 0, c.err);
  check(dryLines(c.out), 'newbie', /^DRY: chpasswd$/);
  const dir = fs.mkdtempSync(path.join(tmp, 'req-'));
  const { id } = json(ask(dir).out);
  const a = run(['approve', id, 'expire'], '', reqEnv(dir));
  assert.strictEqual(a.code, 0, a.err);
  const lines = dryLines(a.out);
  check(lines, 'kimnew', /^DRY: chpasswd -e$/);
  assert.ok(lines.findIndex((l) => l === 'DRY: chage -d 0 kimnew') > lines.indexOf('DRY: chpasswd -e'));
});

test('approve removes the account it made when a later step fails, and the request stays pending', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'req-'));
  const { id } = json(ask(dir).out);
  const r = run(['approve', id], '', reqEnv(dir, { WA_ACCOUNT_DRY_FAIL: 'chpasswd' }));
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^DRY: useradd /m);
  assert.match(r.out, /^DRY: userdel -r kimnew$/m);
  assert.match(r.err, /승인을 마치지 못해 만든 계정 kimnew를 다시 지웠습니다/);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')).state, 'pending');
  const ok = run(['approve', id], '', reqEnv(dir));
  assert.strictEqual(ok.code, 0, ok.err);
  assert.doesNotMatch(ok.out, /userdel/, 'a finished approval keeps its account');
});
