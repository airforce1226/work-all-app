'use strict';
const test = require('node:test');
const assert = require('node:assert');
const R = require('../lib/rdp');
const S = require('../lib/sessions');
const remote = require('../lib/remote');

test('an rdp session from the edit form: defaults, accounts with a domain, and what is refused', () => {
  const s = S.validate({ id: 'ses-1', kind: 'rdp', host: ' 192.0.2.30 ', user: 'CORP\\admin', port: '' });
  assert.deepStrictEqual(s, { id: 'ses-1', kind: 'rdp', name: '192.0.2.30 (CORP\\admin)', folder: '', host: '192.0.2.30', port: 3389,
    user: 'CORP\\admin', via: '', size: 'full', multimon: false });
  assert.strictEqual(S.validate({ id: 'a', kind: 'rdp', host: 'h', user: 'u@corp.local', size: '1366x768', via: 'ses-x' }).size, '1366x768');
  assert.strictEqual(S.validate({ id: 'a', kind: 'rdp', host: 'h', size: '9999x1' }).size, 'full');
  assert.throws(() => S.validate({ id: 'a', kind: 'rdp', host: '' }), /서버 주소/);
  assert.throws(() => S.validate({ id: 'a', kind: 'rdp', host: 'h;calc' }), /쓸 수 없는/);
  assert.throws(() => S.validate({ id: 'a', kind: 'rdp', host: 'h', user: 'a\nfull address:s:evil' }), /계정/);
  assert.throws(() => S.validate({ id: 'a', kind: 'rdp', host: 'h', port: 70000 }), /포트/);
  assert.throws(() => S.validate({ id: 'a', kind: 'rdp', host: 'h', via: '../x' }), /터널/);
  assert.ok(!S.isSsh(s) && S.isSsh({ host: 'h' }));
});

test('mstsc opens the address on its command line (no .rdp file, so no unsigned-file warning)', () => {
  const base = S.validate({ id: 'a', kind: 'rdp', host: 'h', user: 'CORP\\admin' });
  assert.deepStrictEqual(R.mstscArgs(base, 'h:3389'), ['/v:h:3389', '/f']);
  assert.deepStrictEqual(R.mstscArgs({ ...base, multimon: true }, 'h:3389'), ['/v:h:3389', '/f', '/multimon']);
  assert.deepStrictEqual(R.mstscArgs({ ...base, size: '1600x900', multimon: true }, '127.9.1.2:50123'), ['/v:127.9.1.2:50123', '/w:1600', '/h:900']);
});

test('the credential mstsc reads is TERMSRV/<host>, without the port', () => {
  assert.strictEqual(R.credTarget('192.0.2.30:3389'), 'TERMSRV/192.0.2.30');
  assert.strictEqual(R.credTarget('127.0.0.1:50123'), 'TERMSRV/127.0.0.1');
});

test('the tunnel: ssh with no terminal or command, the forward, the destination last', () => {
  const ssh = remote.sshArgs({ ssh: { host: '192.0.2.20', port: 22, user: 'root' } }, { tty: true });
  const a = R.tunnelArgs(ssh, 50123, '198.51.100.40', 3389);
  assert.strictEqual(a[0], '-N');
  assert.ok(!a.includes('-t'));
  assert.strictEqual(a[a.length - 1], 'root@192.0.2.20');
  const i = a.indexOf('-L');
  assert.strictEqual(a[i + 1], '127.0.0.1:50123:198.51.100.40:3389');
  assert.ok(a.includes('ExitOnForwardFailure=yes'));
  assert.deepStrictEqual(ssh.slice(1, -1), a.slice(1, ssh.length - 1), 'the session\'s own options kept');
  assert.throws(() => R.tunnelArgs(ssh, 1, '-oProxyCommand=x', 3389));
  const b = R.tunnelArgs(ssh, 50123, 'w', 3389, R.loopbackFor('ses-1'));
  assert.strictEqual(b[b.indexOf('-L') + 1], `${R.loopbackFor('ses-1')}:50123:w:3389`);
  assert.throws(() => R.tunnelArgs(ssh, 1, 'w', 3389, '0.0.0.0'), /loopback/);
});

test('each tunneled session has a loopback address of its own, the same every time', () => {
  const a = R.loopbackFor('ses-1');
  assert.match(a, /^127\.\d+\.\d+\.\d+$/);
  assert.strictEqual(a, R.loopbackFor('ses-1'));
  assert.notStrictEqual(a, R.loopbackFor('ses-2'));
  assert.ok(Number(a.split('.')[3]) >= 2 && Number(a.split('.')[3]) <= 251);
  assert.match(R.CRED_SCRIPT, /\$null -eq \$j\.p/, 'a null password deletes the credential');
});

test('the btop list and the like skip rdp sessions', () => {
  const list = [{ id: 'a', name: 'lin', host: 'h1', port: 22, user: 'u', folder: '' }, { id: 'b', kind: 'rdp', name: 'win', host: 'h2', port: 3389, user: 'u', folder: '' }];
  assert.deepStrictEqual(S.btopChoices([], list).map((x) => x.id), ['ssh:a']);
});

test('the in-app client gets DOMAIN\\user split, a UPN and a plain name whole', () => {
  assert.deepStrictEqual(R.splitAccount('EXAMPLE\\admin'), { username: 'admin', domain: 'EXAMPLE' });
  assert.deepStrictEqual(R.splitAccount(' admin@example.local '), { username: 'admin@example.local', domain: '' });
  assert.deepStrictEqual(R.splitAccount('Administrator'), { username: 'Administrator', domain: '' });
  assert.deepStrictEqual(R.splitAccount(''), { username: '', domain: '' });
  assert.deepStrictEqual(R.splitAccount('\\admin'), { username: '\\admin', domain: '' }, 'no domain before the backslash');
});
