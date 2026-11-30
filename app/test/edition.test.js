'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const edition = require('../lib/edition');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-edition-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ==\n-----END OPENSSH PRIVATE KEY-----';
const HOSTKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIR4U1b4aP3oYmOCULh5x9PCk3ykgKBWnoPTtWoViGDP';
const internal = (over = {}) => ({ edition: 'internal', server: { host: '192.0.2.10', port: 22, hostKeys: [HOSTKEY] }, gate: { user: 'wa-gate', key: KEY }, ...over });

test('no file, or edition external, is the external build', () => {
  assert.deepStrictEqual(edition.load(path.join(dir, 'missing.json')), { edition: 'external' });
  assert.deepStrictEqual(edition.parse('{"edition":"external"}'), { edition: 'external' });
  assert.deepStrictEqual(edition.normalize(null), { edition: 'external' });
});

test('an internal edition keeps its server and gate, the key ending in a newline, sso optional', () => {
  const e = edition.parse(JSON.stringify(internal()));
  assert.deepStrictEqual(e.server, { host: '192.0.2.10', port: 22, hostKeys: [HOSTKEY] });
  assert.strictEqual(e.gate.user, 'wa-gate');
  assert.ok(e.gate.key.endsWith('-----END OPENSSH PRIVATE KEY-----\n'));
  assert.strictEqual(e.sso, null);
  assert.deepStrictEqual(edition.publicInfo(e), { edition: 'internal', ssoReady: false });
  const withSso = edition.normalize(internal({ sso: { issuer: 'https://sso.example/application/o/work-all/', clientId: 'work-all', group: 'IT전략(운영/개발)' } }));
  assert.deepStrictEqual(edition.publicInfo(withSso), { edition: 'internal', ssoReady: true });
  assert.strictEqual(edition.normalize(internal({ server: { host: 'work.example', hostKeys: [HOSTKEY] } })).server.port, 22, 'port defaults to 22');
  assert.strictEqual(e.rdpWifi, '', 'rdpWifi is optional');
  assert.strictEqual(edition.normalize(internal({ rdpWifi: 'Office 5G' })).rdpWifi, 'Office 5G');
  assert.deepStrictEqual(edition.publicInfo(edition.normalize(internal({ rdpWifi: 'Office' }))), { edition: 'internal', ssoReady: false });
});

test('publicInfo never carries the gate key or the server', () => {
  const info = edition.publicInfo(edition.normalize(internal()));
  assert.deepStrictEqual(Object.keys(info).sort(), ['edition', 'ssoReady']);
  assert.ok(!JSON.stringify(info).includes('PRIVATE'));
});

test('a bad edition file is refused with the key named, and load counts it as external', () => {
  const bad = [
    [{ edition: 'beta' }, /edition must be/],
    [internal({ server: { host: '-oProxyCommand=x', hostKeys: [HOSTKEY] } }), /server.host/],
    [internal({ server: { host: 'a b', hostKeys: [HOSTKEY] } }), /server.host/],
    [internal({ server: { host: 'h', port: 70000, hostKeys: [HOSTKEY] } }), /server.port/],
    [internal({ server: { host: 'h' } }), /server.hostKeys/],
    [internal({ server: { host: 'h', hostKeys: [] } }), /server.hostKeys/],
    [internal({ server: { host: 'h', hostKeys: [`${HOSTKEY}\nevil.example ssh-ed25519 AAAA`] } }), /server.hostKeys/],
    [internal({ server: { host: 'h', hostKeys: ['@cert-authority * ssh-ed25519 AAAA'] } }), /server.hostKeys/],
    [internal({ gate: { user: 'Bad User', key: KEY } }), /gate.user/],
    [internal({ gate: { user: 'wa-gate', key: 'ssh-ed25519 AAAA' } }), /gate.key/],
    [internal({ sso: { issuer: 'http://sso.example/', clientId: 'work-all' } }), /sso needs/],
    [internal({ sso: { issuer: 'https://sso.example/', clientId: 'a b' } }), /sso needs/],
    [internal({ rdpWifi: '' }), /rdpWifi/],
    [internal({ rdpWifi: ' Office' }), /rdpWifi/],
    [internal({ rdpWifi: 'a"b' }), /rdpWifi/],
    [internal({ rdpWifi: 'x'.repeat(33) }), /rdpWifi/],
    [internal({ rdpWifi: 5 }), /rdpWifi/],
    [[1], /not an object/],
  ];
  for (const [raw, re] of bad) assert.throws(() => edition.normalize(raw), re, JSON.stringify(raw));
  assert.throws(() => edition.parse('{nope'), /not JSON/);
  assert.throws(() => edition.parse(' '.repeat(edition.MAX_BYTES + 1)), /larger than/);
  const f = path.join(dir, 'bad.json');
  fs.writeFileSync(f, '{"edition":"internal"}');
  const errors = [];
  assert.deepStrictEqual(edition.load(f, (e) => errors.push(e.message)), { edition: 'external' });
  assert.match(errors[0], /server.host/);
});

test('gateKeyFile writes the key once as a private file and rewrites it when it changed', () => {
  const e = edition.normalize(internal());
  const file = edition.gateKeyFile(e, path.join(dir, 'ud'));
  assert.strictEqual(fs.readFileSync(file, 'utf8'), e.gate.key);
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, 'old');
  edition.gateKeyFile(e, path.join(dir, 'ud'));
  assert.strictEqual(fs.readFileSync(file, 'utf8'), e.gate.key);
  assert.throws(() => edition.gateKeyFile(edition.EXTERNAL, dir), /not an internal build/);
});

test('the pinned host keys become a known_hosts file, [host]:port for a port other than 22', () => {
  const e = edition.normalize(internal());
  const file = edition.knownHostsFile(e, path.join(dir, 'kh'));
  assert.strictEqual(fs.readFileSync(file, 'utf8'), `192.0.2.10 ${HOSTKEY}\n`);
  const e2 = edition.normalize(internal({ server: { host: 'work.example', port: 2222, hostKeys: [HOSTKEY, 'ecdsa-sha2-nistp256 AAAAE2VjZHNh'] } }));
  assert.strictEqual(edition.knownHostsText(e2), `[work.example]:2222 ${HOSTKEY}\n[work.example]:2222 ecdsa-sha2-nistp256 AAAAE2VjZHNh\n`);
  assert.throws(() => edition.knownHostsFile(edition.EXTERNAL, dir), /not an internal build/);
});
