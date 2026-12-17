'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const edition = require('../lib/edition');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-edition-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const HOSTKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIR4U1b4aP3oYmOCULh5x9PCk3ykgKBWnoPTtWoViGDP';
const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ==\n-----END OPENSSH PRIVATE KEY-----';
const SSO = { issuer: 'https://sso.example/application/o/work-all/', clientId: 'work-all', group: '예시팀(운영/개발)' };
const internal = (over = {}) => ({ edition: 'internal', sso: SSO, siteOrigin: 'https://example.test', ...over });

test('no file, or edition external, is the external build', () => {
  assert.deepStrictEqual(edition.load(path.join(dir, 'missing.json')), { edition: 'external' });
  assert.deepStrictEqual(edition.parse('{"edition":"external"}'), { edition: 'external' });
  assert.deepStrictEqual(edition.normalize(null), { edition: 'external' });
});

test('an internal edition carries sso and siteOrigin, never the server or the gate', () => {
  const e = edition.parse(JSON.stringify(internal()));
  assert.deepStrictEqual(e, { edition: 'internal', sso: { ...SSO }, siteOrigin: 'https://example.test', rdpWifi: '', aiFlowOrigin: '' });
  assert.ok(!('server' in e) && !('gate' in e));
  assert.deepStrictEqual(edition.publicInfo(e), { edition: 'internal', ssoReady: true, siteReady: true, aiFlowReady: false });
  assert.strictEqual(edition.publicInfo(edition.normalize(internal({ aiFlowOrigin: 'https://flow.example.com' }))).aiFlowReady, true, '회사 밖에서 시작 needs an AI Flow address');
  assert.strictEqual(edition.normalize(internal({ siteOrigin: 'https://example.test/' })).siteOrigin, 'https://example.test');
  assert.strictEqual(edition.normalize(internal({ sso: { issuer: SSO.issuer, clientId: 'work-all' } })).sso.group, '', 'the sso group is optional');
  assert.strictEqual(edition.normalize(internal({ rdpWifi: 'Office 5G' })).rdpWifi, 'Office 5G');
  assert.strictEqual(edition.normalize(internal({ aiFlowOrigin: 'https://flow.example.com/' })).aiFlowOrigin, 'https://flow.example.com');
  assert.deepStrictEqual(edition.publicInfo(edition.EXTERNAL), { edition: 'external', ssoReady: false, siteReady: false, aiFlowReady: false });
});

test('an internal edition with a server or a gate is refused: the server comes after SSO', () => {
  const server = { host: '192.0.2.10', port: 22, hostKeys: [HOSTKEY] };
  const gate = { user: 'wa-gate', key: KEY };
  const re = /^Error: edition\.json: server\/gate는 더 이상 빌드에 넣지 않습니다 \(서버 정보는 SSO 뒤 받습니다\)$/;
  for (const over of [{ server }, { gate }, { server, gate }]) assert.throws(() => edition.normalize(internal(over)), (err) => re.test(String(err)), JSON.stringify(over));
});

test('the edition module no longer writes gate keys or known_hosts', () => {
  for (const k of ['gateKeyFile', 'knownHostsText', 'knownHostsFile', 'setAclErrorLog']) assert.strictEqual(edition[k], undefined, k);
  assert.ok(edition.HOST_RE instanceof RegExp && edition.HOSTKEY_RE instanceof RegExp, 'lib/siteserver.js still uses them');
});

test('publicInfo never carries the sso settings or the site address', () => {
  const info = edition.publicInfo(edition.normalize(internal({ aiFlowOrigin: 'https://flow.example.com' })));
  assert.deepStrictEqual(Object.keys(info).sort(), ['aiFlowReady', 'edition', 'siteReady', 'ssoReady']);
  assert.ok(!JSON.stringify(info).includes('example'));
});

test('an existing internal build can still load its old question refinement setting', () => {
  assert.deepStrictEqual(edition.normalize(internal({ questionRefineOrigin: 'https://flow.example.test' })), edition.normalize(internal()));
});

test('a bad edition file is refused with the key named, and load counts it as external', () => {
  const bad = [
    [{ edition: 'beta' }, /edition must be/],
    [internal({ sso: undefined }), /sso needs/],
    [internal({ sso: null }), /sso needs/],
    [internal({ sso: { issuer: 'http://sso.example/', clientId: 'work-all' } }), /sso needs/],
    [internal({ sso: { issuer: 'https://sso.example/', clientId: 'a b' } }), /sso needs/],
    [internal({ siteOrigin: undefined }), /siteOrigin/],
    [internal({ siteOrigin: '' }), /siteOrigin/],
    [internal({ siteOrigin: 'http://example.test' }), /siteOrigin/],
    [internal({ siteOrigin: 'https://example.test/site' }), /siteOrigin/],
    [internal({ siteOrigin: 'https://example.test/?a=1' }), /siteOrigin/],
    [internal({ siteOrigin: 'https://user:pw@example.test' }), /siteOrigin/],
    [internal({ rdpWifi: '' }), /rdpWifi/],
    [internal({ aiFlowOrigin: 'http://flow.example.com' }), /aiFlowOrigin/],
    [internal({ aiFlowOrigin: 'https://flow.example.com/api' }), /aiFlowOrigin/],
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
  assert.match(errors[0], /sso needs/);
  fs.writeFileSync(f, JSON.stringify(internal({ server: { host: '192.0.2.10', hostKeys: [HOSTKEY] } })));
  errors.length = 0;
  assert.deepStrictEqual(edition.load(f, (e) => errors.push(e.message)), { edition: 'external' }, 'an old edition file with a server counts as external');
  assert.match(errors[0], /server\/gate/);
});
