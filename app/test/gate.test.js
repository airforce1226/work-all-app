'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const gate = require('../lib/gate');
const accounts = require('../lib/accounts');
const { hash } = require('../lib/shacrypt');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-gatecli-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIR4U1b4aP3oYmOCULh5x9PCk3ykgKBWnoPTtWoViGDP';
const ED = { edition: 'internal', server: { host: 'work.example', port: 2222, hostKeys: ['ssh-ed25519 AAAA'] }, gate: { user: 'wa-gate', key: 'k' } };
const fakeGate = path.join(__dirname, 'fake-gate-ssh');

test('checkForm takes a name, an ID by the account rule and a password of 8 or more that matches its confirmation', () => {
  assert.deepStrictEqual(gate.checkForm({ name: ' 김신입 ', user: 'kim_new', password: 'longenough1', password2: 'longenough1' }),
    { name: '김신입', user: 'kim_new', password: 'longenough1' });
  const bad = [
    [{ name: '', user: 'kimnew', password: 'longenough1' }, /이름은/],
    [{ name: '가'.repeat(41), user: 'kimnew', password: 'longenough1' }, /이름은/],
    [{ name: 'a', user: 'Kim', password: 'longenough1' }, /ID는/],
    [{ name: 'a', user: 'kim.new', password: 'longenough1' }, /ID는/],
    [{ name: 'a', user: 'root', password: 'longenough1' }, /쓸 수 없는 ID/],
    [{ name: 'a', user: 'nobody', password: 'longenough1' }, /쓸 수 없는 ID/],
    [{ name: 'a', user: 'kimnew', password: 'short' }, /8자 이상/],
    [{ name: 'a', user: 'kimnew', password: 'longenough1', password2: 'other' }, /확인이 다릅니다/],
    [{ name: 'a', user: 'kimnew', password: 'kimnew1234' }, /ID를 넣지/],
    [{ name: 'a', user: 'kimnew', password: 'line\nbreak12' }, /제어 문자/],
  ];
  for (const [f, re] of bad) assert.throws(() => gate.checkForm(f), re, JSON.stringify(f));
});

test('pubkeyLine keeps an ed25519 key with a plain comment, drops another comment, refuses other keys', () => {
  assert.strictEqual(gate.pubkeyLine(`${PUB} me@PC-01\n`), `${PUB} me@PC-01`);
  assert.strictEqual(gate.pubkeyLine(`${PUB} 김철수@PC`), PUB);
  assert.throws(() => gate.pubkeyLine('ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ me'), /ed25519/);
});

test('gateArgs: BatchMode ssh to the gate account with the gate key only, the pinned host keys only, the verb last', () => {
  const a = gate.gateArgs(ED, '/ud/gate_key', 'request', '/ud/gate_known_hosts');
  assert.deepStrictEqual(a.slice(-2), ['wa-gate@work.example', 'request']);
  for (const o of ['BatchMode=yes', 'IdentitiesOnly=yes', 'StrictHostKeyChecking=yes', 'UserKnownHostsFile="/ud/gate_known_hosts"', 'GlobalKnownHostsFile=none']) assert.ok(a.includes(o), o);
  assert.ok(!a.some((x) => /accept-new/.test(x)), 'never a key seen first');
  assert.throws(() => gate.gateArgs(ED, 'k', 'request'), /pinned host keys/);
  assert.strictEqual(a[a.indexOf('-i') + 1], '/ud/gate_key');
  assert.strictEqual(a[a.indexOf('-p') + 1], '2222');
  assert.throws(() => gate.gateArgs(ED, 'k', 'approve', '/kh'), /unknown gate verb/);
});

test('parseAnswer: the JSON line, the gate\'s error, or the ssh failure in words', () => {
  assert.deepStrictEqual(gate.parseAnswer(0, 'banner\n{"id":"x"}\n', ''), { id: 'x' });
  assert.throws(() => gate.parseAnswer(1, '{"error":"이미 있는 ID입니다"}\n', ''), /이미 있는 ID입니다/);
  assert.throws(() => gate.parseAnswer(255, '', 'ssh: connect to host x port 22: Connection timed out'), /VPN/);
  assert.throws(() => gate.parseAnswer(255, '', 'wa-gate@x: Permission denied (publickey).'), /wa-gate 설치/);
  assert.throws(() => gate.parseAnswer(255, '', 'Host key verification failed.'), /서버 키와 다릅니다/);
});

test('call runs a request and a status through the gate (fake ssh -> wa-gate -> wa-account dry mode)', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'g-'));
  const env = process.env.WA_GATE_TEST_DIR;
  process.env.WA_GATE_TEST_DIR = dir;
  try {
    const f = gate.checkForm({ name: '김신입', user: 'kimnew', password: 'longenough1' });
    const r = await gate.call(fakeGate, ED, '/k', '/kh', 'request', { name: f.name, user: f.user, pwhash: hash(f.password), pubkey: PUB });
    assert.match(r.id, gate.ID_RE);
    assert.match(r.token, gate.TOKEN_RE);
    const st = gate.checkStatus(await gate.call(fakeGate, ED, '/k', '/kh', 'status', { id: r.id, token: r.token }));
    assert.deepStrictEqual(st, { state: 'pending', reason: '', user: 'kimnew' });
    await assert.rejects(gate.call(fakeGate, ED, '/k', '/kh', 'request', { name: 'x', user: 'kimnew', pwhash: hash('longenough1'), pubkey: PUB }), /이미 있습니다/);
    const saved = fs.readFileSync(path.join(dir, 'requests', `${r.id}.json`), 'utf8');
    assert.ok(!saved.includes('longenough1') && !saved.includes(r.token), 'no password or token on the server');
  } finally { if (env == null) delete process.env.WA_GATE_TEST_DIR; else process.env.WA_GATE_TEST_DIR = env; }
});

test('checkSaved and checkStatus keep only well-formed records', () => {
  const ok = { id: '0123456789abcdef', token: 't', user: 'kimnew', host: 'h', port: 22 };
  assert.strictEqual(gate.checkSaved(ok), ok);
  for (const bad of [null, { ...ok, id: '../x' }, { ...ok, user: 'A' }, { ...ok, port: '22' }, { ...ok, token: '' }]) assert.strictEqual(gate.checkSaved(bad), null);
  assert.throws(() => gate.checkStatus({ state: 'done' }), /읽지 못했습니다/);
  assert.deepStrictEqual(gate.checkStatus({ state: 'rejected', reason: '자리 없음', user: 'kimnew' }), { state: 'rejected', reason: '자리 없음', user: 'kimnew' });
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

test('accountName maps a company-style id to a server account name; the rule still decides', () => {
  const { accountName, ACCOUNT_RE } = require('../renderer/common');
  assert.strictEqual(gate.USER_RE, ACCOUNT_RE, 'one rule for the page, lib/gate.js and (by its own copy) wa-account');
  const cases = [['hong.gd', 'hong_gd'], ['Kim-JH', 'kim_jh'], [' Park.Min-Su ', 'park_min_su'], ['hong.gd@corp.example', 'hong_gd'], ['kimnew', 'kimnew'], [null, '']];
  for (const [id, want] of cases) assert.strictEqual(accountName(id), want, String(id));
  for (const id of ['hong.gd', 'Kim-JH', 'a.b-c']) assert.match(accountName(id), ACCOUNT_RE, id);
  for (const id of ['1lee', '김철수', 'a', 'x'.repeat(33)]) assert.doesNotMatch(accountName(id), ACCOUNT_RE, `${id}: still refused, not silently fixed`);
  assert.throws(() => gate.checkForm({ name: 'a', user: 'hong.gd', password: 'longenough1' }), /ID는/, 'the request itself is never converted');
});

test('confirmCode: the first 12 hex digits of the key\'s SHA-256, in groups of four', () => {
  const crypto = require('crypto');
  const want = crypto.createHash('sha256').update(Buffer.from(PUB.split(' ')[1], 'base64')).digest('hex').slice(0, 12).toUpperCase();
  assert.strictEqual(gate.confirmCode(`${PUB} me@pc`), `${want.slice(0, 4)}-${want.slice(4, 8)}-${want.slice(8)}`);
  assert.strictEqual(gate.confirmCode('ssh-rsa AAAA'), '');
});
