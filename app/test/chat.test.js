'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const rmTree = require('./rmtree');
const { spawn } = require('child_process');
const chat = require('../lib/chat');
const { ControlChannel } = require('../lib/control');
const remote = require('../lib/remote');

test('chat appends stamped messages to the shared folder and follows them', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-chat-'));
  t.after(() => rmTree(home));
  process.env.WA_TEST_HOME = home;
  const shared = path.join(home, 'share');
  fs.mkdirSync(shared);
  const profile = { ssh: { host: 'localhost', user: 'tester' }, files: { shared } };
  const fake = path.join(__dirname, 'fake-ssh');

  const follower = spawn(fake, [...remote.sshArgs(profile, { tty: false }), chat.followCommand(profile, 'general')], { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { follower.stdin.end(); setTimeout(() => follower.kill(), 500).unref(); });
  const got = [];
  let buf = '';
  follower.stdout.setEncoding('utf8');
  follower.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = chat.parseLine(buf.slice(0, i)); buf = buf.slice(i + 1); if (m) got.push(m); } });
  await new Promise((r) => setTimeout(r, 400));

  const ch = new ControlChannel(fake, remote.sshArgs(profile, { tty: false }));
  t.after(() => ch.close());
  const tricky = "it's \"quoted\"\n$(rm -rf ~) `x` 한글";
  const r = await ch.run(chat.sendScript(profile, 'general', tricky));
  assert.strictEqual(r.code, 0, r.out);
  await ch.run(chat.sendScript(profile, 'general', '두 번째'));
  const start = Date.now();
  while (got.length < 2 && Date.now() - start < 5000) await new Promise((res) => setTimeout(res, 50));
  assert.deepStrictEqual(got.map((m) => m.text), [tricky, '두 번째'], 'text arrives exactly, nothing runs');
  assert.strictEqual(got[0].user, os.userInfo().username, 'the server stamps the sender');
  assert.ok(fs.existsSync(path.join(home, '.')), 'home intact');
  assert.strictEqual(fs.statSync(chat.roomFile(profile, 'general')).mode & 0o060, 0o060, 'group can read and append');
  assert.throws(() => chat.sendScript(profile, 'general', '   '), /보낼 내용/);
  assert.throws(() => chat.roomFile(profile, '../x'), /bad room/);
  assert.strictEqual(chat.parseLine('{"ts":1,"user":"u","text":5}'), null);
});

// A 1x1 JPEG and PNG, as data URLs (real file headers).
const JPEG = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]).toString('base64');
const PNG = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]).toString('base64');

test('cleanNick and cleanAvatar keep a short one-line nickname and only real image data URLs', () => {
  assert.strictEqual(chat.cleanNick('  홍길동\n‮ '), '홍길동');
  assert.strictEqual(chat.cleanNick(null), '');
  assert.throws(() => chat.cleanNick('가'.repeat(chat.MAX_NICK + 1)), /20자/);
  assert.strictEqual(chat.cleanAvatar(JPEG), JPEG);
  assert.strictEqual(chat.cleanAvatar(PNG), PNG);
  assert.strictEqual(chat.cleanAvatar(''), '');
  assert.throws(() => chat.cleanAvatar('data:image/svg+xml;base64,PHN2Zz4='), /형식/);
  assert.throws(() => chat.cleanAvatar('data:image/png;base64,' + Buffer.from('<script>alert(1)</script>').toString('base64')), /형식/, 'the bytes must be a PNG');
  assert.throws(() => chat.cleanAvatar('javascript:alert(1)'), /형식/);
  assert.throws(() => chat.cleanAvatar('data:image/jpeg;base64,' + 'A'.repeat(70000)), /큽니다/);
});

test('parseProfiles keeps a file only when its owner is the account it is named after', () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
  const text = [
    `P\tkim\tkim\t${b64({ nick: '김철수', avatar: JPEG })}`,
    `P\tmallory\tkim_2\t${b64({ nick: '사칭' })}`, // made ahead under another account's name
    `P\tlee\tlee\t${b64({ nick: '', avatar: '' })}`, // empty: left out
    `P\tpark\tpark\t${b64({ nick: '박', avatar: 'data:image/svg+xml;base64,PHN2Zz4=' })}`, // bad photo: whole file out
    'P\tbad name\tbad name\tx', 'WA_END',
  ].join('\n');
  assert.deepStrictEqual(chat.parseProfiles(text), { kim: { nick: '김철수', avatar: JPEG } });
});

test('a profile is written by its account to the shared folder and read back, nothing in it runs', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-chatp-'));
  t.after(() => rmTree(home));
  process.env.WA_TEST_HOME = home;
  const shared = path.join(home, 'share');
  fs.mkdirSync(shared);
  const profile = { ssh: { host: 'localhost', user: 'tester' }, files: { shared } };
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs(profile, { tty: false }));
  t.after(() => ch.close());
  const nick = "it's $(touch pw)`x`";
  let r = await ch.run(chat.profileWriteScript(profile, { nick, avatar: JPEG }));
  assert.match(r.out, /WA_OK/, r.out);
  const me = os.userInfo().username;
  const file = path.join(shared, '.work-all-chat', 'profiles', me + '.json');
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o644, 'others in the group can read, not write');
  assert.strictEqual(fs.statSync(path.dirname(file)).mode & 0o1000, 0o1000, 'sticky: nobody replaces another account\'s file');
  r = await ch.run(chat.profilesScript(profile));
  assert.deepStrictEqual(chat.parseProfiles(r.out), { [me]: { nick, avatar: JPEG } });
  assert.ok(!fs.existsSync(path.join(home, 'pw')), 'nothing ran');
  r = await ch.run(chat.profileWriteScript(profile, { nick: '', avatar: '' }));
  assert.match(r.out, /WA_OK/);
  assert.ok(!fs.existsSync(file), 'clearing both removes the file');
  assert.deepStrictEqual(chat.parseProfiles((await ch.run(chat.profilesScript(profile))).out), {});
});
