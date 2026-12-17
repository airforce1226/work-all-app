'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ss = require('../lib/siteserver');

const K = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'siteserver-'));

test('save then load returns the same info', () => {
  const d = tmp();
  const info = { host: '192.0.2.10', port: 22, hostKeys: [K] };
  ss.save(d, info);
  assert.deepStrictEqual(ss.load(d), info);
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(path.join(d, 'site-server.json')).mode & 0o777, 0o600);
});

test('load is null when missing or broken', () => {
  const d = tmp();
  assert.strictEqual(ss.load(d), null);
  fs.writeFileSync(path.join(d, 'site-server.json'), '{nope');
  assert.strictEqual(ss.load(d), null);
});

test('bad values: load null, save throws', () => {
  const bad = [
    { host: '192.0.2.10', port: 0, hostKeys: [K] },
    { host: '192.0.2.10', port: 22, hostKeys: [] },
    { host: '192.0.2.10', port: 22, hostKeys: [K, K, K, K, K, K] },
    { host: '-oProxyCommand=x', port: 22, hostKeys: [K] },
    { host: '192.0.2.10', port: 22, hostKeys: ['not a key'] },
  ];
  for (const b of bad) {
    const d = tmp();
    assert.throws(() => ss.save(d, b));
    fs.writeFileSync(path.join(d, 'site-server.json'), JSON.stringify(b));
    assert.strictEqual(ss.load(d), null);
  }
});

test('knownHostsText / knownHostsFile', () => {
  assert.strictEqual(ss.knownHostsText({ host: '192.0.2.10', port: 2222, hostKeys: [K] }), `[192.0.2.10]:2222 ${K}\n`);
  assert.strictEqual(ss.knownHostsText({ host: '192.0.2.10', port: 22, hostKeys: [K] }), `192.0.2.10 ${K}\n`);
  const d = tmp();
  const f = ss.knownHostsFile({ host: '192.0.2.10', port: 22, hostKeys: [K] }, d);
  assert.strictEqual(path.basename(f), 'site_known_hosts');
  assert.strictEqual(fs.readFileSync(f, 'utf8'), `192.0.2.10 ${K}\n`);
});

test('saveRoute then loadRoute; a new SSO verdict overwrites the old one', () => {
  const d = tmp();
  ss.saveRoute(d, 'local');
  assert.strictEqual(ss.loadRoute(d), 'local');
  ss.saveRoute(d, 'server');
  assert.strictEqual(ss.loadRoute(d), 'server');
  assert.throws(() => ss.saveRoute(d, 'other'));
  assert.strictEqual(ss.loadRoute(d), 'server', 'a refused value leaves the saved one');
});

test('loadRoute is empty when missing, broken or another value', () => {
  const d = tmp();
  assert.strictEqual(ss.loadRoute(d), '');
  for (const text of ['{nope', '"local"', '{"route":"remote"}', '{"route":["local"]}', 'null']) {
    fs.writeFileSync(path.join(d, 'site-route.json'), text);
    assert.strictEqual(ss.loadRoute(d), '', text);
  }
});

test('clear removes site-server.json and site_known_hosts; missing files are fine', () => {
  const d = tmp();
  const info = { host: '192.0.2.10', port: 22, hostKeys: [K] };
  ss.save(d, info);
  ss.knownHostsFile(info, d);
  ss.saveRoute(d, 'local');
  ss.clear(d);
  assert.ok(!fs.existsSync(path.join(d, 'site-server.json')));
  assert.ok(!fs.existsSync(path.join(d, 'site_known_hosts')));
  assert.strictEqual(ss.load(d), null);
  assert.strictEqual(ss.loadRoute(d), 'local', 'the verdict stays');
  ss.clear(d);
  ss.clear(path.join(d, 'not-there'));
});

test('fromGateHosts rebuilds the site server from an earlier build\'s pinned keys for a saved profile', () => {
  const d = tmp();
  const K2 = 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYexample';
  assert.strictEqual(ss.fromGateHosts(d, [{ ssh: { host: '192.0.2.10' } }]), null); // no file
  fs.writeFileSync(path.join(d, 'gate_known_hosts'), `192.0.2.10 ${K}\r\n192.0.2.10 ${K2}\n192.0.2.10 ${K}\n[192.0.2.20]:2222 ${K}\n`);
  assert.deepStrictEqual(ss.fromGateHosts(d, [null, { ssh: { host: '192.0.2.10', port: 22 } }]), { host: '192.0.2.10', port: 22, hostKeys: [K, K2] });
  assert.deepStrictEqual(ss.fromGateHosts(d, [{ ssh: { host: '192.0.2.20', port: '2222' } }]), { host: '192.0.2.20', port: 2222, hostKeys: [K] });
  assert.strictEqual(ss.fromGateHosts(d, [{ ssh: { host: '192.0.2.20' } }]), null); // port 22 has no lines
  assert.strictEqual(ss.fromGateHosts(d, [{ ssh: { host: '198.51.100.1' } }, { name: 'local' }]), null);
  fs.writeFileSync(path.join(d, 'gate_known_hosts'), '192.0.2.10 ssh-ed25519 not*base64\n');
  assert.strictEqual(ss.fromGateHosts(d, [{ ssh: { host: '192.0.2.10' } }]), null);
});

test('clear also drops an earlier build\'s gate_known_hosts', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'gate_known_hosts'), `192.0.2.10 ${K}\n`);
  ss.clear(d);
  assert.strictEqual(fs.existsSync(path.join(d, 'gate_known_hosts')), false);
  assert.strictEqual(ss.fromGateHosts(d, [{ ssh: { host: '192.0.2.10' } }]), null);
});
