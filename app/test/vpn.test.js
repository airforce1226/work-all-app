// lib/vpn.js: Sophos Connect (sccli) arguments, results and the connection list.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const V = require('../lib/vpn');

test('sccli.exe is looked for under both Program Files folders', () => {
  const l = V.scclis({ 'ProgramFiles(x86)': 'D:\\PF86', ProgramFiles: 'D:\\PF' });
  assert.strictEqual(l[0], 'D:\\PF86\\Sophos\\Connect\\sccli.exe');
  assert.ok(l.includes('D:\\PF\\Sophos\\Connect\\sccli.exe'));
  assert.ok(l.includes('C:\\Program Files (x86)\\Sophos\\Connect\\sccli.exe'));
  assert.strictEqual(new Set(V.scclis({})).size, V.scclis({}).length);
});

test('enable appends the code to the password', () => {
  assert.deepStrictEqual(V.enableArgs({ connection: 'Office VPN', user: 'alice', password: 'p@ss "w"', code: '123456' }),
    ['enable', '-n', 'Office VPN', '-u', 'alice', '-p', 'p@ss "w"123456']);
  assert.deepStrictEqual(V.disableArgs('Office VPN'), ['disable', '-n', 'Office VPN']);
});

test('bad input is refused before sccli runs', () => {
  const ok = { connection: 'Office', user: 'u', password: 'p', code: '123456' };
  assert.throws(() => V.enableArgs({ ...ok, code: '12a456' }), /2차 인증/);
  assert.throws(() => V.enableArgs({ ...ok, code: '' }), /2차 인증/);
  assert.throws(() => V.enableArgs({ ...ok, password: '' }), /비밀번호/);
  assert.throws(() => V.enableArgs({ ...ok, password: 'a\nb' }), /비밀번호/);
  assert.throws(() => V.enableArgs({ ...ok, user: '-p' }), /계정/);
  assert.throws(() => V.enableArgs({ ...ok, user: 'a b' }), /계정/);
  assert.throws(() => V.enableArgs({ ...ok, connection: '-n' }), /연결 이름/);
  assert.throws(() => V.enableArgs({ ...ok, connection: 'a"b' }), /연결 이름/);
  assert.throws(() => V.disableArgs(''), /연결 이름/);
  assert.ok(V.userOk('CORP\\alice') && V.userOk('alice@example.com'));
});

test('cleanAccount trims and checks', () => {
  assert.deepStrictEqual(V.cleanAccount({ connection: ' Office ', user: ' u ', password: 'x' }), { connection: 'Office', user: 'u' });
  assert.throws(() => V.cleanAccount({ connection: '', user: 'u' }), /연결 이름/);
  assert.throws(() => V.cleanAccount(null), /연결 이름/);
});

test('results: exit codes in words, secrets masked, timeouts', () => {
  assert.deepStrictEqual(V.result({ code: 0, out: '' }), { ok: true });
  const auth = V.result({ code: 1101, out: 'Authentication failed for pw123456\n' }, ['pw123456']);
  assert.strictEqual(auth.ok, false);
  assert.match(auth.reason, /인증에 실패/);
  assert.ok(!auth.detail.includes('pw123456') && auth.detail.includes('***'));
  assert.match(V.result({ code: 4294967295, out: '' }).reason, /코드 -1/); // Windows' unsigned -1
  assert.match(V.result({ code: 1024, out: '' }).reason, /연결이 없습니다/);
  assert.match(V.result({ code: null, out: '' }).reason, /제한 시간/);
  assert.strictEqual(V.result({ code: 77, out: 'something odd\nmore' }).reason, 'something odd more');
  assert.match(V.result({ code: 77, out: '' }).reason, /코드 77/);
});

test('the list gives connection names, without headers and rules', () => {
  const out = 'Connections:\r\n------------\r\nName              State\r\nOffice_SSLVPN        Disabled\r\nHome IPsec\tEnabled\r\n\r\n';
  assert.deepStrictEqual(V.parseList(out), ['Office_SSLVPN', 'Home IPsec']);
  assert.deepStrictEqual(V.parseList('No connections found\n'), []);
  assert.deepStrictEqual(V.parseList(''), []);
});

// `sccli list -d`, laid out as the Sophos Connect guide's example (the names and values here are made up).
const DETAILS = `Connections:
  office
    Display Name: office
    Gateway: 203.0.113.10
    Auto-Connect: not available, not enabled
    IKE version: 2
    Last connect time: 2026-11-26 09:00:00
    Last connect result: 0
    IKE state: off
  backup
    Display Name: Backup VPN
    Last connect result: 1101
    IKE state: established
`;

test('parseDetails splits list -d into one block per connection with lower-cased keys', () => {
  const b = V.parseDetails(DETAILS);
  assert.deepStrictEqual(b.map((x) => x.name), ['office', 'backup']);
  assert.strictEqual(b[0].fields['ike state'], 'off');
  assert.strictEqual(b[0].fields.gateway, '203.0.113.10');
  assert.strictEqual(b[0].fields['last connect time'], '2026-11-26 09:00:00');
  assert.deepStrictEqual(V.parseDetails(''), []);
});

test('findDetails matches the name or the display name, any case', () => {
  const b = V.parseDetails(DETAILS);
  assert.strictEqual(V.findDetails(b, 'OFFICE').name, 'office');
  assert.strictEqual(V.findDetails(b, 'backup vpn').name, 'backup');
  assert.strictEqual(V.findDetails(b, 'nope'), null);
});

test('stateOf: off is down, established is up, an unknown or missing state is unknown, never up', () => {
  const b = V.parseDetails(DETAILS);
  assert.deepStrictEqual(V.stateOf(b[0]), { state: 'down', said: 'ike state: off', last: 0 });
  assert.deepStrictEqual(V.stateOf(b[1]), { state: 'up', said: 'ike state: established', last: 1101 });
  assert.strictEqual(V.stateOf({ name: 'x', fields: { 'ike state': 'connecting' }, lines: [] }).state, 'unknown');
  assert.strictEqual(V.stateOf({ name: 'x', fields: { 'ssl state': 'Connected' }, lines: [] }).state, 'up');
  assert.strictEqual(V.stateOf({ name: 'x', fields: { 'ike state': 'not connected' }, lines: [] }).state, 'down');
  assert.strictEqual(V.stateOf({ name: 'x', fields: { connected: '0' }, lines: [] }).state, 'down');
  assert.strictEqual(V.stateOf({ name: 'x', fields: { gateway: 'g' }, lines: [] }).state, 'unknown');
  assert.strictEqual(V.stateOf(null).state, 'unknown');
  assert.strictEqual(V.stateOf({ name: 'x', fields: { 'last connect result': '4294967295' }, lines: [] }).last, -1);
});

test('lastText names a failing last connect result and says nothing for 0', () => {
  assert.strictEqual(V.lastText(0), '');
  assert.strictEqual(V.lastText(null), '');
  assert.match(V.lastText(1101), /인증에 실패했습니다.*코드 1101/);
  assert.strictEqual(V.lastText(77), '마지막 연결 결과 코드 77');
});
