// lib/passwd.js: PAM's password change over ssh on a pty, against test/fake-passwd-ssh (no real account).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const pty = require('@lydell/node-pty');
const pw = require('../lib/passwd');
const remote = require('../lib/remote');
const setup = require('../lib/setup');

const who = { user: 'tester', host: 'localhost' };

test('the prompts of an expired password and of passwd are told apart from the login prompt', () => {
  assert.strictEqual(pw.promptKind("tester@localhost's password: ", who), 'login');
  assert.strictEqual(pw.promptKind('Changing password for tester.\r\nCurrent password: ', who), 'current');
  assert.strictEqual(pw.promptKind('(current) UNIX password: ', who), 'current');
  assert.strictEqual(pw.promptKind('New password: ', who), 'new');
  assert.strictEqual(pw.promptKind('Enter new UNIX password: ', who), 'new');
  assert.strictEqual(pw.promptKind('Retype new password: ', who), 'retype');
  assert.strictEqual(pw.promptKind('[sudo] password for tester: ', who), null);
  assert.strictEqual(pw.promptKind('passwd: password updated successfully\r\n', who), null);
  assert.ok(pw.isExpired('WARNING: Your password has expired.\r\nYou must change your password now and login again!'));
  assert.ok(pw.isExpired('You are required to change your password immediately (administrator enforced)'));
  assert.ok(!pw.isExpired('Last login: Mon Nov  3'));
  assert.strictEqual(remote.classifySshError('Password change required but no TTY available.\nConnection closed'), 'expired');
  assert.strictEqual(remote.classifySshError('me@h: Permission denied (publickey).'), 'nokey');
});

test('the result: success, the server\'s own reasons, a refused login, never a password', () => {
  assert.deepStrictEqual(pw.parseResult('Current password: \r\nNew password: \r\nRetype new password: \r\npasswd: password updated successfully\r\n'),
    { ok: true, detail: 'passwd: password updated successfully' });
  const bad = pw.parseResult('New password: \r\nBAD PASSWORD: The password is shorter than 8 characters\r\nNew password: ', { repeated: 'new' });
  assert.deepStrictEqual(bad, { ok: false, error: 'refused', detail: 'BAD PASSWORD: The password is shorter than 8 characters' });
  assert.strictEqual(pw.parseResult('Sorry, passwords do not match.\r\npasswd: Authentication token manipulation error\r\npasswd: password unchanged\r\n').detail,
    'Sorry, passwords do not match. / passwd: Authentication token manipulation error / passwd: password unchanged');
  assert.strictEqual(pw.parseResult('tester@h: Permission denied (publickey,password).').error, 'login');
  assert.strictEqual(pw.parseResult("tester@h's password: ", { repeated: 'login' }).error, 'login');
  assert.strictEqual(pw.parseResult('BAD PASSWORD: it contains hunter2xx', { secrets: ['hunter2xx'] }).detail, 'BAD PASSWORD: it contains ***');
  assert.match(pw.message({ ok: false, error: 'refused', detail: 'BAD PASSWORD: x' }), /^서버가 새 비밀번호를 받지 않았습니다\. 서버: BAD PASSWORD: x$/);
});

test('the conversation answers each prompt once and stops at a repeated one', () => {
  const typed = [];
  let stopped = null;
  const talk = pw.conversation({ login: 'L', current: 'C', next: 'N' }, (x) => typed.push(x), who, (k) => { stopped = k; });
  for (const d of ["tester@localhost's pass", 'word: ', '\r\nCurrent password: ', '\r\nNew password: ', '\r\nRetype new password: ', '\r\nNew password: ']) talk(d);
  assert.deepStrictEqual(typed, ['L\r', 'C\r', 'N\r', 'N\r']);
  assert.strictEqual(stopped, 'new');
  let none = null;
  pw.conversation({ current: 'C', next: 'N' }, () => {}, who, (k) => { none = k; })("tester@localhost's password: ");
  assert.strictEqual(none, 'login', 'no login password to give: stop instead of guessing');
});

test('checkNew takes one printable line', () => {
  assert.strictEqual(pw.checkNew('새 비밀번호 1'), '새 비밀번호 1');
  for (const bad of ['', 'a\nb', 'a\rb', 'x'.repeat(129), null]) assert.throws(() => pw.checkNew(bad), undefined, JSON.stringify(bad));
});

test('a change over ssh: the forced one of an expired password, passwd on request, and refusals', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-passwd-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.WA_TEST_HOME = home;
  const ssh = path.join(__dirname, 'fake-passwd-ssh');
  const profile = { ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: {} };
  const state = (password, { expired = false, nokey = false } = {}) => {
    fs.writeFileSync(path.join(home, 'password'), password);
    for (const [f, on] of [['expired', expired], ['nokey', nokey]]) { if (on) fs.writeFileSync(path.join(home, f), ''); else fs.rmSync(path.join(home, f), { force: true }); }
  };
  const now = () => fs.readFileSync(path.join(home, 'password'), 'utf8');
  const change = (o) => pw.change(ssh, profile, { spawnPty: pty.spawn, timeoutMs: 15000, ...o });

  // A new account: the key registration with its initial password sees the expiry instead of taking "Current password:" for a
  // second login prompt.
  state('Kx7mPq2vRt9w', { expired: true, nokey: true });
  const reg = await setup.registerWithPassword(ssh, profile, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample test', 'Kx7mPq2vRt9w', { spawnPty: pty.spawn, timeoutMs: 15000 });
  assert.strictEqual(reg.error, 'expired', JSON.stringify(reg));

  // The forced change with the login password, then the new one works.
  assert.deepStrictEqual(await change({ login: 'Kx7mPq2vRt9w', current: 'Kx7mPq2vRt9w', next: 'Better-pass-9' }), { ok: true, detail: 'passwd: password updated successfully' });
  assert.strictEqual(now(), 'Better-pass-9');
  assert.ok(!fs.existsSync(path.join(home, 'expired')));

  // Refusals: a short one (asked again: stopped), a wrong current one, a wrong login; nothing changes.
  state('Kx7mPq2vRt9w', { expired: true, nokey: true });
  const short = await change({ login: 'Kx7mPq2vRt9w', current: 'Kx7mPq2vRt9w', next: 'a1b2' });
  assert.deepStrictEqual([short.ok, short.error, short.detail], [false, 'refused', 'BAD PASSWORD: The password is shorter than 8 characters']);
  state('Kx7mPq2vRt9w', { expired: true });
  const wrong = await change({ current: '9999', next: 'Better-pass-9' }); // a key login: no login prompt
  assert.strictEqual(wrong.error, 'refused');
  assert.match(wrong.detail, /Authentication token manipulation error/);
  state('Kx7mPq2vRt9w', { nokey: true });
  assert.strictEqual((await change({ login: 'nope', current: 'nope', next: 'Better-pass-9', command: 'LC_ALL=C passwd' })).error, 'login');
  assert.strictEqual(now(), 'Kx7mPq2vRt9w');

  // passwd on request (도구 > 비밀번호 변경), with a key.
  state('Old-pass-123');
  const asked = await change({ current: 'Old-pass-123', next: 'New-pass-456', command: 'LC_ALL=C passwd' });
  assert.strictEqual(asked.ok, true, JSON.stringify(asked));
  assert.strictEqual(now(), 'New-pass-456');
});

test('the copies on this PC of one account: same user and host, any port, only sessions holding a password', () => {
  const creds = ['kim@192.0.2.51:22', 'kim@192.0.2.51:2222', 'lee@192.0.2.51:22', 'kim@other:22'];
  const sessions = [
    { id: 's1', kind: 'ssh', name: 'dev', folder: 'IH', host: '192.0.2.51', user: 'kim', password: 'enc' },
    { id: 's2', name: 'nopw', host: '192.0.2.51', user: 'kim' },
    { id: 's3', name: 'other user', host: '192.0.2.51', user: 'lee', password: 'enc' },
    { id: 's4', kind: 'rdp', name: 'win', host: '192.0.2.51', user: 'kim', password: 'enc' },
  ];
  const got = pw.copiesFor('kim', '192.0.2.51', 22, creds, [...sessions, { id: 's5', name: 'alt', host: '192.0.2.51', port: 2222, user: 'kim', password: 'enc' }]);
  assert.deepStrictEqual(got.map((c) => [c.id, c.samePort]),
    [['cred:kim@192.0.2.51:22', true], ['cred:kim@192.0.2.51:2222', false], ['ses:s1', true], ['ses:s5', false]], 'another port: listed, not ticked');
  assert.strictEqual(got[2].label, 'SSH 세션 IH/dev (포트 22)');
  assert.strictEqual(got[1].label, '서버 접속·업데이트 계정 (kim@192.0.2.51:2222)');
  assert.deepStrictEqual(pw.copiesFor('nobody', 'x', 22, creds, sessions), []);
});
