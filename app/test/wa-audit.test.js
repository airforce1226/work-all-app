'use strict';
// server/wa-audit against fixture audit logs and auth.log in a temporary folder (--state-dir, --audit-dir,
// --auth-log, --now: no root, no real /var/log), and server/install-audit.sh --dry-run.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const script = path.join(__dirname, '..', '..', 'server', 'wa-audit');
const installer = path.join(__dirname, '..', '..', 'server', 'install-audit.sh');

const T0 = Date.parse('2026-11-09T01:00:00Z') / 1000; // 10:00 KST
const hex = (s) => Buffer.from(s).toString('hex').toUpperCase();
let serial = 100;

// Records of one event, like auditd writes them (the enriched part after \x1d included).
function execEvent(sec, { auid = 1000, ses = 5, pid = 200, ppid = 100, uid = auid, euid = uid, args = ['ls'], cwd = '/home/opsadm',
  exe = '/usr/bin/ls', key = '"wa-audit"', success = 'yes', tty = 'pts1', eoe = true, split = false } = {}) {
  const id = `${sec}.250:${++serial}`;
  const h = (type) => `type=${type} msg=audit(${id}): `;
  const enc = (a) => (/^[!#-~]+$/.test(a) && !a.includes('"') ? `"${a}"` : hex(a));
  const lines = [
    `${h('SYSCALL')}arch=c000003e syscall=59 success=${success} exit=0 a0=55d a1=55e a2=55f a3=0 items=2 ppid=${ppid} pid=${pid} auid=${auid} uid=${uid} gid=${uid} euid=${euid} suid=${euid} fsuid=${euid} egid=0 sgid=0 fsgid=0 tty=${tty} ses=${ses} comm="${path.basename(exe)}" exe="${exe}" subj=unconfined key=${key}\x1dARCH=x86_64 SYSCALL=execve AUID="opsadm" UID="opsadm"`,
  ];
  if (split) {
    // A long argument comes in chunks over two EXECVE records, cut at byte 10 (inside a Korean character).
    const long = Buffer.from(args[1]);
    const hx = (b) => b.toString('hex').toUpperCase();
    lines.push(`${h('EXECVE')}argc=${args.length} a0=${enc(args[0])} a1_len=${long.length * 2} a1[0]=${hx(long.subarray(0, 10))}`);
    lines.push(`${h('EXECVE')}a1[1]=${hx(long.subarray(10))}${args.slice(2).map((a, i) => ` a${i + 2}=${enc(a)}`).join('')}`);
  } else {
    lines.push(`${h('EXECVE')}argc=${args.length} ${args.map((a, i) => `a${i}=${enc(a)}`).join(' ')}`);
  }
  lines.push(`${h('CWD')}cwd=${enc(cwd)}`);
  lines.push(`${h('PATH')}item=0 name="${exe}" inode=1 dev=08:01 mode=0100755 ouid=0 ogid=0 rdev=00:00 nametype=NORMAL`);
  lines.push(`${h('PROCTITLE')}proctitle=${hex(args.join('\0'))}`);
  if (eoe) lines.push(`${h('EOE')}`);
  return { id, lines, eoe: `${h('EOE')}` };
}
const loginEvents = (sec, { ses = 5, auid = 1000, acct = 'opsadm', ip = '192.0.2.5', pid = 3000, exe = '/usr/sbin/sshd', terminal = 'ssh' } = {}) => [
  `type=LOGIN msg=audit(${sec}.100:${++serial}): pid=${pid} uid=0 subj=unconfined old-auid=4294967295 auid=${auid} tty=(none) old-ses=4294967295 ses=${ses} res=1\x1dAUID="${acct}"`,
  `type=USER_START msg=audit(${sec}.110:${++serial}): pid=${pid} uid=0 auid=${auid} ses=${ses} subj=unconfined msg='op=PAM:session_open grantors=pam_selinux,pam_loginuid,pam_keyinit,pam_permit,pam_umask,pam_unix,pam_systemd acct="${acct}" exe="${exe}" hostname=${ip || '?'} addr=${ip || '?'} terminal=${terminal} res=success'\x1dUID="root" AUID="${acct}"`,
  `type=USER_LOGIN msg=audit(${sec}.120:${++serial}): pid=${pid} uid=0 auid=${auid} ses=${ses} subj=unconfined msg='op=login id=${auid} exe="${exe}" hostname=? addr=${ip || '?'} terminal=/dev/pts/1 res=success'`,
];

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-audit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const audit = path.join(root, 'audit');
  const auth = path.join(root, 'auth.log');
  fs.mkdirSync(state);
  fs.chmodSync(state, 0o2750); // as the installer leaves it: the account folders take the bit from it
  fs.mkdirSync(audit);
  fs.writeFileSync(auth, '');
  const boot = path.join(root, 'boot_id');
  fs.writeFileSync(boot, 'boot-1\n');
  const log = path.join(audit, 'audit.log');
  const last = { err: '' };
  const argsOf = (now, extra) => [script, '--state-dir', state, '--audit-dir', audit, '--auth-log', auth, '--user', 'opsadm=1000',
    '--boot-id-file', boot, '--min-free-mb', '0', '--now', String(now), ...extra];
  const run = (now = T0 + 60, extra = []) => {
    const r = spawnSync('python3', argsOf(now, extra), { encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(r.status, 0, r.stderr);
    last.err = r.stderr;
    return r;
  };
  const append = (lines, file = log) => fs.appendFileSync(file, lines.map((l) => l + '\n').join(''));
  const day = (date = '2026-11-09', acct = 'opsadm') => {
    const f = path.join(state, acct, `${date}.jsonl`);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  const status = () => JSON.parse(fs.readFileSync(path.join(state, 'status.json'), 'utf8'));
  return { root, state, audit, auth, log, boot, run, argsOf, append, day, status, last };
}

test('logins and commands: ses joins the address, hex and chunked arguments, sudo, other accounts and failures left out', (t) => {
  const s = setup(t);
  fs.writeFileSync(s.auth, `2026-11-09T01:00:00.050000+00:00 docker-prod sshd[3000]: Accepted publickey for opsadm from 192.0.2.5 port 51234 ssh2: ED25519 SHA256:x\n`
    + `2026-11-09T01:00:00.060000+00:00 docker-prod sshd[3999]: Accepted password for lee from 192.0.2.9 port 1 ssh2\n`);
  const a = execEvent(T0 + 1, { args: ['ls', '-la', '/tmp/a b'], cwd: '/home/opsadm/my dir' });
  const b = execEvent(T0 + 2, { args: ['cat', '한글한글한글xx', '한글'], split: true });
  const sudo = execEvent(T0 + 3, { args: ['systemctl', 'restart', 'nginx'], euid: 0, uid: 0, exe: '/usr/bin/systemctl' });
  const other = execEvent(T0 + 4, { auid: 1002, ses: 9, args: ['whoami'] });
  const failed = execEvent(T0 + 5, { args: ['nope'], success: 'no' });
  const otherKey = execEvent(T0 + 6, { args: ['date'], key: '"something"' });
  const noLogin = execEvent(T0 + 7, { ses: 77, args: ['uptime'] });
  s.append([
    ...loginEvents(T0),
    // sudo opens its own PAM session as root inside the login: not a login.
    `type=USER_START msg=audit(${T0 + 3}.000:${++serial}): pid=4000 uid=1000 auid=1000 ses=5 msg='op=PAM:session_open grantors=pam_limits acct="root" exe="/usr/bin/sudo" hostname=? addr=? terminal=/dev/pts/1 res=success'`,
    ...a.lines, ...b.lines, ...sudo.lines, ...other.lines, ...failed.lines, ...otherKey.lines, ...noLogin.lines,
    `type=USER_LOGIN msg=audit(${T0 + 8}.000:${++serial}): pid=5000 uid=0 auid=4294967295 ses=4294967295 msg='op=login acct="opsadm" exe="/usr/sbin/sshd" hostname=? addr=192.0.2.7 terminal=ssh res=failed'`,
    `type=USER_LOGIN msg=audit(${T0 + 8}.500:${++serial}): pid=5001 uid=0 auid=4294967295 ses=4294967295 msg='op=login acct="root" exe="/usr/sbin/sshd" hostname=? addr=192.0.2.7 terminal=ssh res=failed'`,
    `type=USER_END msg=audit(${T0 + 9}.000:${++serial}): pid=3000 uid=0 auid=1000 ses=5 msg='op=PAM:session_close grantors=pam_unix acct="opsadm" exe="/usr/sbin/sshd" hostname=192.0.2.5 addr=192.0.2.5 terminal=ssh res=success'`,
  ]);
  s.run();
  const recs = s.day();
  assert.deepStrictEqual(recs.map((r) => r.type), ['login', 'exec', 'exec', 'exec', 'exec', 'login_failed', 'logout']);
  const [login, e1, e2, e3, e4, bad, out] = recs;
  assert.deepStrictEqual({ ...login, t: undefined, id: undefined }, { t: undefined, type: 'login', ses: 5, ip: '192.0.2.5', via: 'ssh', tty: 'ssh', pid: 3000,
    method: 'publickey', port: 51234, id: undefined });
  assert.strictEqual(login.t, T0 * 1000 + 110);
  assert.strictEqual(e1.cmd, "ls -la '/tmp/a b'");
  assert.deepStrictEqual([e1.ip, e1.ses, e1.via, e1.tty, e1.cwd, e1.exe, e1.argc, e1.uid, e1.euid, e1.euser, e1.id],
    ['192.0.2.5', 5, 'ssh', 'pts1', '/home/opsadm/my dir', '/usr/bin/ls', 3, 1000, 1000, e1.euser, a.id]);
  assert.strictEqual(e2.cmd, 'cat 한글한글한글xx 한글', 'chunks joined before decoding');
  assert.strictEqual(e2.trunc, undefined);
  assert.deepStrictEqual([e3.cmd, e3.euid, e3.euser], ['systemctl restart nginx', 0, 'root']);
  assert.deepStrictEqual([e4.cmd, e4.ip, e4.ses], ['uptime', null, 77], 'a session from before auditd: no address');
  assert.deepStrictEqual([bad.ip, bad.via, bad.pid], ['192.0.2.7', 'ssh', 5000]);
  assert.deepStrictEqual([out.ip, out.ses], ['192.0.2.5', 5]);
  assert.ok(!recs.some((r) => /whoami|nope|date/.test(r.cmd || '')));
  assert.ok(!fs.existsSync(path.join(s.state, 'lee')), 'another account has no folder');
  // Modes: the day files 0640, the account folder 2750 (setgid: wa-admin), the state 0600.
  assert.strictEqual(fs.statSync(path.join(s.state, 'opsadm', '2026-11-09.jsonl')).mode & 0o7777, 0o640);
  assert.strictEqual(fs.statSync(path.join(s.state, 'opsadm')).mode & 0o7777, 0o2750);
  assert.strictEqual(fs.statSync(path.join(s.state, '.state.json')).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(path.join(s.state, 'status.json')).mode & 0o777, 0o640);
  const st = s.status();
  assert.deepStrictEqual([st.version, st.auditd, st.users, st.retention_days, st.days.opsadm.length], [1, 'ok', [{ name: 'opsadm', uid: 1000 }], 180, 1]);
  assert.deepStrictEqual(st.last_run, { login: 1, login_failed: 1, logout: 1, exec: 4 });
  // A second run with nothing new writes nothing again.
  s.run(T0 + 120);
  assert.strictEqual(s.day().length, 7);
});

test('a command in tmux keeps the address of the login that started tmux; a reused ses starts over', (t) => {
  const s = setup(t);
  s.append([...loginEvents(T0, { ses: 5, ip: '192.0.2.5' })]);
  s.run();
  // Later, from another address: a new session 6; tmux's shells still carry ses 5.
  s.append([...loginEvents(T0 + 100, { ses: 6, ip: '198.51.100.9', pid: 3100 }), ...execEvent(T0 + 101, { ses: 5, args: ['vim'] }).lines,
    ...execEvent(T0 + 102, { ses: 6, args: ['tmux', 'attach'] }).lines]);
  s.run(T0 + 200);
  // After a reboot ses 5 is given to another account: its LOGIN drops ours.
  s.append([`type=LOGIN msg=audit(${T0 + 300}.000:${++serial}): pid=1 uid=0 old-auid=4294967295 auid=1002 tty=(none) old-ses=4294967295 ses=5 res=1`,
    ...execEvent(T0 + 301, { ses: 5, args: ['late'] }).lines]);
  s.run(T0 + 400);
  const ex = s.day().filter((r) => r.type === 'exec').map((r) => [r.cmd, r.ip]);
  assert.deepStrictEqual(ex, [['vim', '192.0.2.5'], ['tmux attach', '198.51.100.9'], ['late', null]]);
  // A cron session tags its commands, without a login line.
  s.append([...loginEvents(T0 + 500, { ses: 8, ip: null, exe: '/usr/sbin/cron', terminal: 'cron', pid: 3300 }).slice(0, 2),
    ...execEvent(T0 + 501, { ses: 8, args: ['backup.sh'], tty: '(none)' }).lines]);
  s.run(T0 + 600);
  const recs = s.day();
  assert.strictEqual(recs.filter((r) => r.type === 'login').length, 2);
  const cron = recs.find((r) => r.cmd === 'backup.sh');
  assert.deepStrictEqual([cron.via, cron.ip, cron.tty], ['cron', null, null]);
});

test('a partial last line and an event without its EOE wait for the next run; nothing is written twice', (t) => {
  const s = setup(t);
  const a = execEvent(T0 + 1, { args: ['one'] });
  const b = execEvent(T0 + 2, { args: ['two'], eoe: false });
  const c = execEvent(T0 + 3, { args: ['three'] });
  const half = c.lines.join('\n') + '\n';
  // a complete; b open (no EOE yet); c fully written after b's records; then half of a line of d.
  fs.writeFileSync(s.log, a.lines.join('\n') + '\n' + b.lines.join('\n') + '\n' + half + 'type=SYSCALL msg=audit(17');
  s.run(T0 + 10);
  assert.deepStrictEqual(s.day().map((r) => r.cmd), ['one', 'three']);
  // b's EOE and the rest of the half line come: b once, a and c not again.
  const d = execEvent(T0 + 4, { args: ['four'] });
  const raw = fs.readFileSync(s.log, 'utf8');
  fs.writeFileSync(s.log, raw.slice(0, raw.lastIndexOf('type=SYSCALL msg=audit(17')) + b.eoe + '\n' + d.lines.join('\n') + '\n');
  s.run(T0 + 20);
  assert.deepStrictEqual(s.day().map((r) => r.cmd), ['one', 'three', 'two', 'four']);
  s.run(T0 + 30);
  assert.strictEqual(s.day().length, 4);
  // An event whose EOE never comes is written as it is after 30 s.
  s.append(execEvent(T0 + 40, { args: ['lost-eoe'], eoe: false }).lines);
  s.run(T0 + 45);
  assert.strictEqual(s.day().length, 4);
  s.run(T0 + 100);
  assert.deepStrictEqual(s.day().map((r) => r.cmd).slice(4), ['lost-eoe']);
  s.run(T0 + 160);
  assert.strictEqual(s.day().length, 5);
});

test('rotation: the rest of audit.log.1 and the new audit.log; a lost position is reported; KST days', (t) => {
  const s = setup(t);
  s.append(execEvent(T0 + 1, { args: ['before'] }).lines);
  s.run();
  s.append(execEvent(T0 + 2, { args: ['after-read'] }).lines); // written before the rotation, not yet read
  fs.renameSync(s.log, s.log + '.1');
  s.append(execEvent(T0 + 3, { args: ['new-file'] }).lines);
  s.run(T0 + 120);
  assert.deepStrictEqual(s.day().map((r) => r.cmd), ['before', 'after-read', 'new-file']);
  assert.strictEqual(s.status().lost_at, null);
  // auditd's next rotation shifts .1 to .2 and audit.log to .1: the position moves with its file.
  s.append(execEvent(T0 + 4, { args: ['late-in-old'] }).lines);
  fs.renameSync(s.log + '.1', s.log + '.2');
  fs.renameSync(s.log, s.log + '.1');
  s.append(execEvent(T0 + 5, { args: ['in-new'] }).lines);
  s.run(T0 + 180);
  assert.deepStrictEqual(s.day().map((r) => r.cmd).slice(3), ['late-in-old', 'in-new']);
  assert.strictEqual(s.status().lost_at, null);
  // The file of the read position is gone (the collector stopped longer than the logs last): what is left is
  // read, and the status says records may be missing.
  for (const f of fs.readdirSync(s.audit)) fs.rmSync(path.join(s.audit, f));
  s.append(execEvent(T0 + 6, { args: ['after-gap'] }).lines);
  // 15:30 UTC is the next KST day.
  s.append(execEvent(Date.parse('2026-11-09T15:30:00Z') / 1000, { args: ['next-day'] }).lines);
  s.run(Date.parse('2026-11-09T15:31:00Z') / 1000);
  assert.match(s.last.err, /no longer in the logs/);
  assert.ok(s.status().lost_at > 0);
  assert.deepStrictEqual(s.day().map((r) => r.cmd).slice(5), ['after-gap']);
  assert.deepStrictEqual(s.day('2026-11-10').map((r) => r.cmd), ['next-day']);
  assert.deepStrictEqual(s.status().days.opsadm.map((d) => d.date), ['2026-11-09', '2026-11-10']);
});

test('retention deletes old days; an interrupted run is cut back; bad options are refused; no audit log is reported', (t) => {
  const s = setup(t);
  s.run();
  assert.strictEqual(s.status().auditd, 'missing');
  assert.match(s.last.err, /no audit log/);
  s.append(execEvent(T0 + 1, { args: ['x'] }).lines);
  s.run();
  fs.writeFileSync(path.join(s.state, 'opsadm', '2026-05-01.jsonl'), '{}\n');
  fs.writeFileSync(path.join(s.state, 'opsadm', '2026-05-20.jsonl'), '{}\n');
  s.run(T0 + 120);
  assert.deepStrictEqual(fs.readdirSync(path.join(s.state, 'opsadm')).sort(), ['2026-05-20.jsonl', '2026-11-09.jsonl']);
  s.run(T0 + 180, ['--retention-days', '30']);
  assert.deepStrictEqual(fs.readdirSync(path.join(s.state, 'opsadm')), ['2026-11-09.jsonl']);
  // A run that died after saving its journal: the half-appended bytes go, the events are read again once.
  const f = path.join(s.state, 'opsadm', '2026-11-09.jsonl');
  const st = JSON.parse(fs.readFileSync(path.join(s.state, '.state.json'), 'utf8'));
  st.journal = { [f]: fs.statSync(f).size };
  fs.writeFileSync(path.join(s.state, '.state.json'), JSON.stringify(st));
  fs.appendFileSync(f, '{"t":1,"type":"exec","cmd":"half');
  s.append(execEvent(T0 + 200, { args: ['y'] }).lines);
  s.run(T0 + 240);
  assert.match(s.last.err, /cut back/);
  assert.deepStrictEqual(s.day().map((r) => r.cmd), ['x', 'y']);
  for (const bad of [['--user', 'root=0'], ['--user', 'Bad=1'], ['--user', 'x'], ['--retention-days', '0']]) {
    const r = spawnSync('python3', [script, '--state-dir', s.state, '--audit-dir', s.audit, '--auth-log', s.auth, ...(bad[0] === '--user' ? bad : ['--user', 'a=1000', ...bad])],
      { encoding: 'utf8' });
    assert.notStrictEqual(r.status, 0, bad.join(' '));
  }
  // A long command is cut at 4096 characters and says so.
  s.append(execEvent(T0 + 300, { args: ['echo', 'z'.repeat(5000)] }).lines);
  s.run(T0 + 400);
  const long = s.day().pop();
  assert.deepStrictEqual([long.cmd.length, long.trunc], [4096, true]);
});

test('install-audit.sh: bash -n, and --dry-run writes rules per uid and refuses bad or system accounts', () => {
  assert.strictEqual(spawnSync('bash', ['-n', installer]).status, 0);
  const me = os.userInfo();
  const ok = spawnSync('bash', [installer, '--dry-run', me.username], { encoding: 'utf8' });
  if (me.uid >= 1000) {
    assert.strictEqual(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, new RegExp(`-a always,exit -F arch=b64 -S execve -S execveat -F auid=${me.uid} -F key=wa-audit`));
    assert.match(ok.stdout, new RegExp(`-F arch=b32 -S execve -S execveat -F auid=${me.uid} `));
    assert.match(ok.stdout, new RegExp(`ExecStart=/usr/local/sbin/wa-audit --user ${me.username}=${me.uid} --retention-days 180`));
    assert.match(ok.stdout, /ReadWritePaths=\/var\/lib\/wa-audit/);
    assert.match(ok.stdout, /PrivateNetwork=yes/);
  }
  for (const bad of ['root', 'no_such_user_wa', 'a;b', '$(id)']) {
    const r = spawnSync('bash', [installer, '--dry-run', bad], { encoding: 'utf8' });
    assert.notStrictEqual(r.status, 0, bad);
  }
  const r = spawnSync('bash', [installer, '--dry-run', me.username], { encoding: 'utf8', env: { ...process.env, WA_AUDIT_RETENTION_DAYS: '0' } });
  assert.notStrictEqual(r.status, 0);
  // No default account: none named is an error; WA_AUDIT_USERS names them too.
  const env = { ...process.env };
  delete env.WA_AUDIT_USERS;
  const none = spawnSync('bash', [installer, '--dry-run'], { encoding: 'utf8', env });
  assert.notStrictEqual(none.status, 0);
  assert.match(none.stderr, /name the accounts/);
  if (me.uid >= 1000) {
    const viaEnv = spawnSync('bash', [installer, '--dry-run'], { encoding: 'utf8', env: { ...env, WA_AUDIT_USERS: `${me.username} ${me.username}` } });
    assert.strictEqual(viaEnv.status, 0, viaEnv.stderr);
    assert.strictEqual(viaEnv.stdout.match(/-F arch=b64/g).length, 1, 'a name given twice gets one rule');
  }
});

test('auth.log times with 3 or 9 fraction digits still join the login (Python 3.9 parses only 3 or 6 by itself)', (t) => {
  for (const iso of ['2026-11-09T01:00:00.050Z', '2026-11-09T01:00:00.050000123+00:00']) {
    const s = setup(t);
    fs.writeFileSync(s.auth, `${iso} host sshd[3000]: Accepted publickey for opsadm from 192.0.2.5 port 51234 ssh2\n`);
    s.append(loginEvents(T0, { ses: 5, pid: 3000 }));
    s.run();
    const login = s.day().find((r) => r.type === 'login');
    assert.strictEqual(login && login.method, 'publickey', iso);
  }
});

test('auth.log: only whole sshd Accepted lines of the same pid, account, address and time; odd lines do not stop the run', (t) => {
  const s = setup(t);
  fs.writeFileSync(s.auth, [
    // A 5000-digit port, and an absurd pid: not an Accepted line.
    `2026-11-09T01:00:00.010000+00:00 host sshd[3000]: Accepted publickey for opsadm from 192.0.2.5 port ${'9'.repeat(5000)} ssh2`,
    `2026-11-09T01:00:00.011000+00:00 host sshd[${'1'.repeat(40)}]: Accepted publickey for opsadm from 192.0.2.5 port 22 ssh2`,
    // Forged: an "Accepted" carried inside another sshd message, and one for another address.
    `2026-11-09T01:00:00.020000+00:00 host sshd[3000]: Invalid user x sshd[3000]: Accepted password for opsadm from 192.0.2.5 port 1 ssh2 from 192.0.2.66 port 5`,
    `2026-11-09T01:00:00.030000+00:00 host sshd[3001]: Accepted password for opsadm from 203.0.113.9 port 2222 ssh2`,
    // Port out of range; then binary noise.
    `2026-11-09T01:00:00.040000+00:00 host sshd[3002]: Accepted password for opsadm from 192.0.2.6 port 70000 ssh2`,
    '\u0000ÿ garbage',
  ].join('\n') + '\n');
  s.append([
    ...loginEvents(T0, { ses: 5, pid: 3000 }),
    ...loginEvents(T0 + 1, { ses: 6, pid: 3001 }), // its Accepted line names another address
    ...loginEvents(T0 + 2, { ses: 7, pid: 3002, ip: '192.0.2.6' }),
    'type=USER_START msg=audit(not-a-number', 'type=SYSCALL msg=audit(1.1:1): ' + 'x='.repeat(20000),
  ]);
  s.run();
  const logins = s.day().filter((r) => r.type === 'login');
  assert.deepStrictEqual(logins.map((l) => [l.ses, l.method, l.port]), [[5, undefined, undefined], [6, undefined, undefined], [7, undefined, undefined]]);
  // A second Accepted line for a pid already seen, within the window, does not replace the first.
  fs.appendFileSync(s.auth, '2026-11-09T01:04:59.000000+00:00 host sshd[3100]: Accepted publickey for opsadm from 192.0.2.5 port 40000 ssh2\n');
  // A real line still works afterwards, by pid and address, within two minutes.
  fs.appendFileSync(s.auth, '2026-11-09T01:05:00.000000+00:00 host sshd[3100]: Accepted keyboard-interactive/pam for opsadm from 192.0.2.5 port 50000 ssh2\n'
    + '2026-11-09T01:00:00.000000+00:00 host sshd[3101]: Accepted publickey for opsadm from 192.0.2.5 port 50001 ssh2: ED25519 SHA256:abc\n');
  s.append([...loginEvents(T0 + 300, { ses: 8, pid: 3100 }), ...loginEvents(T0 + 600, { ses: 9, pid: 3101 })]);
  s.run(T0 + 700);
  const more = s.day().filter((r) => r.type === 'login').slice(3);
  assert.deepStrictEqual(more.map((l) => [l.ses, l.method, l.port]), [[8, 'publickey', 40000], [9, undefined, undefined]], 'the first line of pid 3100; ses 9: 10 minutes apart');
});

test('a user-space msg runs to the last quote; a new boot drops the sessions of the last one', (t) => {
  const s = setup(t);
  s.append([`type=LOGIN msg=audit(${T0}.000:${++serial}): pid=3000 uid=0 old-auid=4294967295 auid=1000 tty=(none) old-ses=4294967295 ses=5 res=1`,
    `type=USER_START msg=audit(${T0}.100:${++serial}): pid=3000 uid=0 auid=1000 ses=5 msg='op=PAM:session_open grantors=it's acct="opsadm" exe="/usr/sbin/sshd" hostname=? addr=192.0.2.5 terminal=ssh res=success auid=0 ses=1'`]);
  s.run();
  const login = s.day()[0];
  assert.deepStrictEqual([login.type, login.ip, login.ses], ['login', '192.0.2.5', 5], 'a quote inside, and auid/ses inside msg do not win');
  fs.writeFileSync(s.boot, 'boot-2\n');
  s.append(execEvent(T0 + 100, { ses: 5, args: ['after-reboot'] }).lines);
  s.run(T0 + 200);
  assert.match(s.last.err, /a new boot/);
  assert.strictEqual(s.day().pop().ip, null);
});

test('a huge argv: only the first EXECVE records are held, the command says it was cut', (t) => {
  const s = setup(t);
  const id = `${T0 + 1}.250:${++serial}`;
  const h = (type) => `type=${type} msg=audit(${id}): `;
  const args = Array.from({ length: 400 }, (_, i) => `arg${i}-${'y'.repeat(200)}`);
  const lines = [`${h('SYSCALL')}arch=c000003e syscall=59 success=yes exit=0 items=2 ppid=1 pid=2 auid=1000 uid=1000 gid=1000 euid=1000 suid=1000 fsuid=1000 egid=1000 sgid=1000 fsgid=1000 tty=pts1 ses=5 comm="echo" exe="/usr/bin/echo" key="wa-audit"`];
  for (let i = 0; i < args.length; i += 20) {
    lines.push(`${h('EXECVE')}${i === 0 ? `argc=${args.length} ` : ''}${args.slice(i, i + 20).map((a, j) => `a${i + j}="${a}"`).join(' ')}`);
  }
  lines.push(`${h('CWD')}cwd="/tmp"`, `${h('EOE')}`);
  s.append(lines);
  s.run();
  const e = s.day()[0];
  assert.deepStrictEqual([e.trunc, e.argc, e.cmd.startsWith('arg0-'), e.cmd.length <= 4096], [true, 400, true, true]);
});

test('space: nothing is written under the free-space floor or over the total cap, and the drops are counted', (t) => {
  const s = setup(t);
  s.append(execEvent(T0 + 1, { args: ['one'] }).lines);
  s.run(T0 + 60, ['--min-free-mb', '16777216']);
  assert.deepStrictEqual(s.day(), []);
  let st = s.status();
  assert.deepStrictEqual([st.dropped['opsadm/2026-11-09.jsonl'], st.space.low_at, st.space.floor], [1, T0 + 60, 16777216 * 1024 * 1024]);
  // Over the cap of all day files (1 MB, already full): dropped too.
  fs.mkdirSync(path.join(s.state, 'opsadm'), { recursive: true });
  fs.writeFileSync(path.join(s.state, 'opsadm', '2026-11-08.jsonl'), Buffer.alloc(1 << 20, 10));
  s.append(execEvent(T0 + 2, { args: ['two'] }).lines);
  s.run(T0 + 120, ['--max-total-mb', '1']);
  st = s.status();
  assert.deepStrictEqual([st.dropped['opsadm/2026-11-09.jsonl'], st.space.cap_at, s.day().length], [2, T0 + 120, 0]);
  s.append(execEvent(T0 + 3, { args: ['three'] }).lines);
  s.run(T0 + 180);
  assert.deepStrictEqual(s.day().map((r) => r.cmd), ['three']);
});

test('setgid: the collector never asks for the bit and still works under RestrictSUIDSGID=yes', (t) => {
  const src = fs.readFileSync(script, 'utf8');
  assert.doesNotMatch(src, /os\.(mkdir|chmod|fchmod|open|makedirs)\([^)]*0o[0-7]*[2367][0-7]{3}\b/, 'no setuid/setgid mode in the collector');
  const probe = spawnSync('systemd-run', ['--user', '--wait', '--collect', '--quiet', '-p', 'RestrictSUIDSGID=yes', '/bin/true'], { encoding: 'utf8', timeout: 20000 });
  if (probe.status !== 0) { t.skip('no user systemd (systemd-run --user): only the static check ran'); return; }
  const s = setup(t);
  s.append(execEvent(T0 + 1, { args: ['under-systemd'] }).lines);
  // A user manager cannot set CapabilityBoundingSet (exit 218); an unprivileged account has none anyway.
  const r = spawnSync('systemd-run', ['--user', '--wait', '--collect', '--pipe', '--quiet', '-p', 'RestrictSUIDSGID=yes', '-p', 'NoNewPrivileges=yes',
    '-p', 'UMask=0027', '/usr/bin/python3', ...s.argsOf(T0 + 60, [])], { encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  assert.deepStrictEqual(s.day().map((x) => x.cmd), ['under-systemd']);
  assert.strictEqual(fs.statSync(path.join(s.state, 'opsadm')).mode & 0o7777, 0o2750, 'the bit came from the state dir');
  assert.strictEqual(s.status().warnings.filter((w) => /setgid/.test(w)).length, 0);
});

test('install-audit.sh --dry-run: auditd presence, auditd.conf values, backlog lines; --uninstall needs root', () => {
  const me = os.userInfo();
  if (me.uid < 1000) return;
  const r = spawnSync('bash', [installer, '--dry-run', me.username], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^# auditd: (installed|NOT installed)/m);
  if (/NOT installed/.test(r.stdout)) assert.match(r.stdout, /NEEDRESTART_MODE=l apt-get install auditd/);
  for (const line of ['#   max_log_file = 50', '#   num_logs = 10', '#   log_group = root', '#   max_log_file_action = ROTATE', '-f 1', '-b 16384', '--backlog_wait_time 0', 'MemorySwapMax=0', 'RestrictSUIDSGID=yes']) {
    assert.ok(r.stdout.split('\n').includes(line), line);
  }
  assert.match(r.stdout, /--min-free-mb 10240 --max-total-mb 0/);
  assert.doesNotMatch(fs.readFileSync(installer, 'utf8'), /^[^#\n]*apt-get install -y/m, 'the installer never installs auditd');
  if (me.uid !== 0) assert.notStrictEqual(spawnSync('bash', [installer, '--uninstall'], { encoding: 'utf8' }).status, 0);
});

test('install-audit.sh --dry-run reads the rules files in augenrules order: -f 2 after ours stops it, a later backlog warns', (t) => {
  const me = os.userInfo();
  if (me.uid < 1000) { t.skip('needs an account with uid 1000 or more'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-audit-rules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dry = () => spawnSync('bash', [installer, '--dry-run', me.username], { encoding: 'utf8', env: { ...process.env, WA_AUDIT_RULES_DIR: dir } });
  fs.writeFileSync(path.join(dir, 'audit.rules'), '-D\n-b 8192\n--backlog_wait_time 60000\n-f 1\n');
  fs.writeFileSync(path.join(dir, '99-site.rules'), '-f 2 # sorts before ours: ours wins\n');
  let r = dry();
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /-f 1 \(wa-audit\.rules\), -b 16384 \(wa-audit\.rules\), --backlog_wait_time 0 \(wa-audit\.rules\)/);
  assert.doesNotMatch(r.stderr, /WARNING/);
  fs.writeFileSync(path.join(dir, 'zz-site.rules'), '-b 8192\n--backlog_wait_time=30000\n');
  r = dry();
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /WARNING: zz-site\.rules sets --backlog_wait_time 30000/);
  assert.match(r.stderr, /WARNING: zz-site\.rules sets -b 8192/);
  fs.writeFileSync(path.join(dir, 'zz-site.rules'), '-f 2\n');
  r = dry();
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /zz-site\.rules sets -f 2 \(panic/);
  assert.doesNotMatch(r.stdout, /wa-audit\.service/, 'stops before anything else');
});

test('install-audit.sh: the rules come first and are put back when refused, before auditd.conf, the folder or the units', () => {
  const src = fs.readFileSync(installer, 'utf8');
  const at = (re) => { const m = re.exec(src); assert.ok(m, String(re)); return m.index; };
  const load = at(/^if ! augenrules --load; then$/m);
  assert.ok(at(/^check_effective \/etc\/audit\/rules\.d \|\| exit 1$/m) < load);
  assert.ok(load < at(/^install -o root -g root -m 0640 "\$tmp" "\$conf"$/m));
  assert.ok(load < at(/^  chgrp root \/var\/log\/audit/m));
  assert.ok(load < at(/^install -o root -g root -m 0755 "\$here\/wa-audit"/m));
  assert.ok(load < at(/^printf '%s\\n' "\$service" > /m));
  const tail = src.slice(load, at(/^# 2\. auditd\.conf/m));
  assert.strictEqual((tail.match(/rollback_rules\n  exit 1/g) || []).length, 3, 'refused, not loaded, panic mode: each puts the rules back');
});
