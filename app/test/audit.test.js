'use strict';
// lib/audit.js: the checked requests, and the fixed reader run over the control channel (fake-ssh: a local
// shell) on a temporary state folder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const a = require('../lib/audit');
const { ControlChannel } = require('../lib/control');
const remote = require('../lib/remote');

test('checkDay accepts names, dates, IPs and plain text only', () => {
  assert.deepStrictEqual(a.checkDay({ account: 'opsadm', date: '2026-11-09', ip: '192.0.2.5', q: ' docker ', root: 1, offset: 500 }),
    { account: 'opsadm', date: '2026-11-09', ip: '192.0.2.5', q: 'docker', root: true, offset: 500, known: '' });
  assert.strictEqual(a.checkDay({ account: 'opsadm', date: '2026-11-09', known: '12:345' }).known, '12:345');
  assert.throws(() => a.checkDay({ account: 'opsadm', date: '2026-11-09', known: '12;id' }));
  assert.deepStrictEqual(a.checkDay({ account: 'opsadm', date: '2026-11-09', ip: '-' }).ip, '-');
  assert.strictEqual(a.checkDay({ account: 'opsadm', date: '2026-11-09', q: "it's $(rm -rf /)" }).q, "it's $(rm -rf /)", 'text goes quoted, not refused');
  for (const bad of [{ account: '../etc', date: '2026-11-09' }, { account: 'Root', date: '2026-11-09' }, { account: 'opsadm', date: '2026-11-9' },
    { account: 'opsadm', date: '2026-11-09/../x' }, { account: 'opsadm', date: '2026-11-09', ip: '1.2.3.4;id' },
    { account: 'opsadm', date: '2026-11-09', q: 'a\nb' }, { account: 'opsadm', date: '2026-11-09', q: 'x'.repeat(201) },
    { account: 'opsadm', date: '2026-11-09', offset: -1 }, { account: 'opsadm', date: '2026-11-09', offset: 1.5 },
    { account: 'opsadm', date: '2026-11-09', offset: a.MAX_OFFSET + 1 }, null]) {
    assert.throws(() => a.checkDay(bad), Error, JSON.stringify(bad));
  }
  // A quote in the text ends up as one argument of the script.
  assert.match(a.dayScript({ account: 'opsadm', date: '2026-11-09', q: "a'b" }), /'a'\\''b'/);
});

test('access, accounts, days and broken answers', () => {
  assert.strictEqual(a.parseAccess('noise\nWA_AUDIT_GROUP=session\n'), 'session');
  assert.strictEqual(a.parseAccess('WA_AUDIT_GROUP=member\r\n'), 'member');
  assert.strictEqual(a.parseAccess('WA_AUDIT_GROUP=no\n'), 'no');
  assert.strictEqual(a.parseAccess('WA_AUDIT_GROUP=root\n'), null);
  const st = { users: [{ name: 'opsadm', uid: 1000 }, { name: '../x' }], days: { opsadm: [{ date: '2026-11-08', size: 1 }, { date: '2026-11-09', size: 2 }, { date: 'x' }], old: [] } };
  assert.deepStrictEqual(a.accountsOf(st), ['opsadm', 'old']);
  assert.deepStrictEqual(a.daysOf(st, 'opsadm').map((d) => d.date), ['2026-11-09', '2026-11-08']);
  assert.deepStrictEqual(a.daysOf(st, 'nobody'), []);
  assert.strictEqual(a.todayKst(Date.parse('2026-11-09T15:30:00Z')), '2026-11-10');
  assert.throws(() => a.parse('WA_AUDIT_NOPY\n'), /python3/);
  assert.throws(() => a.parse('nothing'), /읽지 못했습니다/);
  assert.throws(() => a.parse('WA_AUDIT_BEGIN\nnot-zlib\nWA_AUDIT_END\n'), /깨졌습니다/);
});

test('the reader over the control channel: not installed, status, a day with filters and pages, unreadable files', async (tt) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-audit-app-'));
  tt.after(() => { fs.chmodSync(home, 0o700); fs.rmSync(home, { recursive: true, force: true }); });
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  tt.after(() => ch.close());
  const dir = path.join(home, "it's wa-audit");
  const run = async (script) => { const r = await ch.run(script, 30000); assert.strictEqual(r.code, 0, r.out); return a.parse(r.out); };
  let r = await run(a.statusScript(dir));
  assert.strictEqual(r.state, 'none');
  assert.ok(['session', 'member', 'no'].includes(r.group));
  fs.mkdirSync(path.join(dir, 'opsadm'), { recursive: true });
  assert.strictEqual((await run(a.statusScript(dir))).state, 'nostatus');
  const status = { version: 1, generated_at: 1762650000, users: [{ name: 'opsadm', uid: 1000 }], days: { opsadm: [{ date: '2026-11-09', size: 9 }] } };
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(status));
  r = await run(a.statusScript(dir));
  assert.deepStrictEqual([r.state, r.status], ['ok', status]);

  const DOCKER = 'docker compose "up" 한글';
  const lines = [
    { t: 1, type: 'login', ses: 5, ip: '192.0.2.5', via: 'ssh', method: 'publickey' },
    { t: 2, type: 'login_failed', ip: '192.0.2.7', via: 'ssh' },
  ];
  for (let i = 0; i < 1200; i++) {
    lines.push({ t: 10 + i, type: 'exec', ses: i % 3 ? 5 : null, ip: i % 3 ? '192.0.2.5' : null, via: i % 3 ? 'ssh' : null, tty: 'pts1', cwd: '/srv/app',
      exe: '/usr/bin/x', cmd: i === 700 ? DOCKER : `cmd-${i}`, argc: 1, pid: i, ppid: 1, uid: 1000, euid: i % 100 === 0 ? 0 : 1000,
      euser: i % 100 === 0 ? 'root' : 'opsadm' });
  }
  lines.push({ t: 5000, type: 'logout', ses: 5, ip: '192.0.2.5' });
  // A line over 64 KB is skipped (the collector writes far shorter ones), the partial last one waits.
  fs.writeFileSync(path.join(dir, 'opsadm', '2026-11-09.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
    + JSON.stringify({ t: 9000, type: 'exec', ip: null, cmd: 'z'.repeat(70000) }) + '\n{"t":9999,"type":"exec","cmd":"half');
  const day = async (req) => { const x = await run(a.dayScript({ account: 'opsadm', date: '2026-11-09', ...req }, dir)); assert.strictEqual(x.state, 'ok'); return x.day; };
  let d = await day({});
  assert.deepStrictEqual([d.exists, d.total, d.matched, d.execs.length, d.execs[0].cmd, d.execs[499].cmd], [true, 1200, 1200, 500, 'cmd-1199', DOCKER]);
  assert.deepStrictEqual(d.logins.map((l) => l.type), ['logout', 'login_failed', 'login'], 'newest first, the half line left out');
  assert.deepStrictEqual(d.ips, { '192.0.2.5': 800, '-': 400 });
  d = await day({ offset: 1000 });
  assert.deepStrictEqual([d.execs.length, d.execs[0].cmd, d.execs[199].cmd], [200, 'cmd-199', 'cmd-0']);
  d = await day({ ip: '-' });
  assert.deepStrictEqual([d.matched, d.execs.every((e) => e.ip === null), d.logins.length], [400, true, 0]);
  d = await day({ ip: '192.0.2.5', root: true });
  assert.deepStrictEqual(d.execs.map((e) => e.cmd), ['cmd-1100', 'cmd-1000', 'cmd-800', DOCKER, 'cmd-500', 'cmd-400', 'cmd-200', 'cmd-100']);
  // Text: in the command, folder, program or tty only (a key name like "exe" or "type" matches nothing more).
  assert.deepStrictEqual((await day({ q: 'COMPOSE "UP" 한' })).execs.map((e) => e.pid), [700]);
  assert.strictEqual((await day({ q: 'type' })).matched, 0);
  assert.strictEqual((await day({ q: '/srv/app' })).matched, 1200);
  assert.strictEqual((await day({ q: "it's $(touch x)" })).matched, 0);
  assert.ok(!fs.existsSync(path.join(home, 'x')));
  assert.deepStrictEqual(await day({ date: '2026-11-01' }), { exists: false, logins: [], execs: [], total: 0, matched: 0, ips: {}, size: 0 });
  // The same file (size and mtime) again: not read again.
  const first = await day({});
  assert.match(first.stamp, /^\d+:\d+$/);
  const again = await run(a.dayScript({ account: 'opsadm', date: '2026-11-09', known: first.stamp }, dir));
  assert.deepStrictEqual([again.state, again.unchanged, again.day], ['ok', true, undefined]);
  fs.appendFileSync(path.join(dir, 'opsadm', '2026-11-09.jsonl'), '"}\n');
  const changed = await run(a.dayScript({ account: 'opsadm', date: '2026-11-09', known: first.stamp }, dir));
  assert.deepStrictEqual([changed.unchanged, changed.day.total], [undefined, 1201]);
  // Permissions decide: a file or folder this account cannot read is reported, not guessed.
  fs.chmodSync(path.join(dir, 'opsadm', '2026-11-09.jsonl'), 0);
  if (process.getuid() !== 0) {
    assert.strictEqual((await run(a.dayScript({ account: 'opsadm', date: '2026-11-09' }, dir))).state, 'unreadable');
    fs.chmodSync(path.join(dir, 'status.json'), 0);
    assert.strictEqual((await run(a.statusScript(dir))).state, 'unreadable');
  }
  assert.match(a.statusScript(), /'\/var\/lib\/wa-audit'/);
});
