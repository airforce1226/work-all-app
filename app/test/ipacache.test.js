// lib/ipacache.js: the iPhone app's IPA cached on the PC (the APK's cache with ios.json), the itms-services manifest and
// link, and the check of the Tailscale certificate the PC serves them with.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const rmTree = require('./rmtree');
const I = require('../lib/ipacache');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ipacache-'));
test.after(() => rmTree(root));

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const good = (build, data = Buffer.from(`ipa ${build}`), extra = {}) => ({ version: '0.1.' + build, build, bundleId: 'kr.workall.app',
  file: `work-all-${build}.ipa`, sha256: sha(data), size: data.length, sha: 'a'.repeat(40), teamName: 'Example Team Inc.', ...extra });

test('parseManifest: empty is none; only a whole, well-formed ios.json passes; teamName may be missing', () => {
  assert.strictEqual(I.parseManifest(''), null);
  const m = good(10);
  assert.deepStrictEqual(I.parseManifest(JSON.stringify(m)),
    { version: '0.1.10', build: 10, bundleId: 'kr.workall.app', file: 'work-all-10.ipa', sha256: m.sha256, size: m.size, teamName: 'Example Team Inc.' });
  const { teamName, ...old } = m;
  assert.strictEqual(I.parseManifest(JSON.stringify(old)).teamName, null);
  const bad = [
    'nope', '[]', 'null',
    { ...m, version: '' }, { ...m, version: '1.0-beta' }, { ...m, version: 1 },
    { ...m, build: '10' }, { ...m, build: 0 }, { ...m, build: 1.5 },
    { ...m, bundleId: 'app' }, { ...m, bundleId: 'kr.workall.app</string>' }, { ...m, bundleId: null },
    { ...m, file: 'work-all-11.ipa' }, { ...m, file: '../work-all-10.ipa' }, { ...m, file: 'work-all-10.apk' },
    { ...m, sha256: 'A'.repeat(64) }, { ...m, size: 0 }, { ...m, size: I.MAX_SIZE + 1 },
    { ...m, teamName: '' }, { ...m, teamName: 'a\nb' }, { ...m, teamName: 'x'.repeat(101) }, { ...m, teamName: 5 },
  ];
  for (const b of bad) assert.throws(() => I.parseManifest(typeof b === 'string' ? b : JSON.stringify(b)), Error, JSON.stringify(b));
});

test('fileCommand: only an IPA name from the manifest reaches the shell', () => {
  assert.strictEqual(I.fileCommand('work-all-12.ipa'), `cat ${I.SERVER_DIR}/work-all-12.ipa`);
  for (const f of ['x.ipa', 'work-all-1.ipa ', 'work-all-$(id).ipa', '../work-all-1.ipa', 'work-all-1.apk']) assert.throws(() => I.fileCommand(f));
  assert.match(I.manifestCommand(), /\/srv\/work-all\/ios\/ios\.json; exit 0$/);
});

test('the manifest names the IPA, the bundle id and version; the link carries its https address encoded', () => {
  const url = 'https://pc.example.ts.net:47862/ios/work-all.ipa';
  const x = I.manifestPlist({ url, bundleId: 'kr.workall.app', version: '0.1.10' });
  assert.match(x, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(x, /<key>kind<\/key><string>software-package<\/string>\s*<key>url<\/key><string>https:\/\/pc\.example\.ts\.net:47862\/ios\/work-all\.ipa<\/string>/);
  assert.match(x, /<key>bundle-identifier<\/key><string>kr\.workall\.app<\/string>/);
  assert.match(x, /<key>bundle-version<\/key><string>0\.1\.10<\/string>/);
  assert.match(x, /<key>kind<\/key><string>software<\/string>/);
  assert.match(x, /<key>title<\/key><string>work-all<\/string>/);
  assert.match(I.manifestPlist({ url: 'https://a/b?x=1&y=<2>', bundleId: 'a.b', version: '1' }), /https:\/\/a\/b\?x=1&amp;y=&lt;2&gt;/);
  assert.strictEqual(I.baseUrl('pc.example.ts.net', 47862), 'https://pc.example.ts.net:47862');
  assert.strictEqual(I.baseUrl('pc.example.ts.net', 443), 'https://pc.example.ts.net');
  assert.strictEqual(I.installUrl('https://pc.example.ts.net:47862/ios/manifest.plist'),
    'itms-services://?action=download-manifest&url=https%3A%2F%2Fpc.example.ts.net%3A47862%2Fios%2Fmanifest.plist');
});

// A self-signed certificate for pc.example.ts.net, valid 2026-12-04 .. 2126-11-10 (public data only, no key).
const CERT = `-----BEGIN CERTIFICATE-----
MIIBrjCCAVOgAwIBAgIUTdB2SWSjZZ+qmOP2iFcDE4o2l7gwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRcGMuZXhhbXBsZS50cy5uZXQwIBcNMjYxMjA0MDk0NTExWhgP
MjEyNjExMTAwOTQ1MTFaMBwxGjAYBgNVBAMMEXBjLmV4YW1wbGUudHMubmV0MFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEod59NekY97aNJNhBv0OnuViK8yNGvp8h
D2Hre71I301mI9Py19TCbmUgHWug2cwGcWEjJXAMIgpB7a8yWgGNZKNxMG8wHQYD
VR0OBBYEFL1o7TvAtqCzLNsKrGU8zaZPg0V/MB8GA1UdIwQYMBaAFL1o7TvAtqCz
LNsKrGU8zaZPg0V/MA8GA1UdEwEB/wQFMAMBAf8wHAYDVR0RBBUwE4IRcGMuZXhh
bXBsZS50cy5uZXQwCgYIKoZIzj0EAwIDSQAwRgIhAJcxu1tpeikMVCiryvCrxdM5
zgn17aEvWLQEJe/RMY4EAiEAivLGjm36UwCnYpHzYQ1sm3bnXN3OHrIwTXLl9Oad
7N0=
-----END CERTIFICATE-----
`;

test('certCheck: good for its name while valid; fetched again within 30 days of its end', () => {
  const from = Date.parse('2026-12-04T09:45:11Z');
  const until = Date.parse('2126-11-10T09:45:11Z');
  assert.deepStrictEqual(I.certCheck(CERT, 'pc.example.ts.net', from + 1000), { ok: true, until, renew: false });
  assert.deepStrictEqual(I.certCheck(CERT, 'pc.example.ts.net', until - 24 * 3600 * 1000), { ok: true, until, renew: true });
  assert.deepStrictEqual(I.certCheck(CERT, 'pc.example.ts.net', until + 1), { ok: false, until, renew: true });
  assert.deepStrictEqual(I.certCheck(CERT, 'pc.example.ts.net', from - 1000), { ok: false, until, renew: true }, 'not yet valid');
  assert.deepStrictEqual(I.certCheck(CERT, 'other.example.ts.net', from + 1000), { ok: false, until, renew: true }, 'another name');
  assert.deepStrictEqual(I.certCheck('not a certificate', 'pc.example.ts.net'), { ok: false, until: null, renew: true });
});

test('IpaCache: a newer build is downloaded, checked and kept by build number; older ones go', async () => {
  const dir = path.join(root, 'cache');
  const lines = [];
  const c = new I.IpaCache({ dir, log: (l) => lines.push(l) });
  const src = (m, files) => ({
    read: async () => Buffer.from(JSON.stringify(m)),
    download: async (x, onData) => { if (!files[x.file]) throw new Error('no such file'); await onData(files[x.file]); },
  });
  const d10 = Buffer.from('ten'.repeat(40));
  const m10 = good(10, d10);
  assert.deepStrictEqual(await c.check(src(m10, { 'work-all-10.ipa': d10 })),
    { version: '0.1.10', build: 10, bundleId: 'kr.workall.app', sha256: m10.sha256, size: m10.size, teamName: 'Example Team Inc.' });
  assert.strictEqual(c.file(), path.join(dir, 'work-all-10.ipa'));
  await c.check(src({ ...good(11, d10), sha256: sha(Buffer.from('x')) }, { 'work-all-11.ipa': d10 })); // other bytes
  assert.strictEqual(c.current().build, 10);
  assert.ok(lines.some((l) => /^ipa: work-all-11\.ipa: sha256/.test(l)));
  const d12 = Buffer.from('twelve');
  await c.check(src(good(12, d12), { 'work-all-12.ipa': d12 }));
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['ipa.json', 'work-all-12.ipa']);
  assert.strictEqual(new I.IpaCache({ dir, log() {} }).current().build, 12, 'found again after a restart');
});
