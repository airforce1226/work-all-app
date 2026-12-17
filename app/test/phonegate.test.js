// lib/phonegate.js and its wiring: the phone link and everything Tailscale only for the server accounts listed in
// /srv/work-all/phone-users (until Headscale replaces Tailscale); everyone else neither sees nor gets them.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const G = require('../lib/phonegate');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('parseList: comments, blank lines, CRLF, surrounding whitespace and # after a name', () => {
  const text = '# phone users\r\n\r\n  alice  \r\nbob # team lead\r\n\t#ignored\r\nbad name\r\n;rm -rf\r\nalice\r\n';
  assert.deepStrictEqual(G.parseList(text), ['alice', 'bob']);
  assert.deepStrictEqual(G.parseList(''), []);
  assert.deepStrictEqual(G.parseList(null), []);
  assert.deepStrictEqual(G.parseList('#only\n\n'), []);
});

test('parseAnswer: the login account and the list, or null names when the file is missing or unreadable', () => {
  assert.deepStrictEqual(G.parseAnswer('user=alice\nWA_LIST\nalice\r\nbob\n'), { user: 'alice', names: ['alice', 'bob'], marker: 'WA_LIST' });
  assert.deepStrictEqual(G.parseAnswer('user=alice\r\nWA_LIST\r\n'), { user: 'alice', names: [], marker: 'WA_LIST' });
  assert.deepStrictEqual(G.parseAnswer('user=alice\nWA_NOLIST\n'), { user: 'alice', names: null, marker: 'WA_NOLIST' });
  assert.deepStrictEqual(G.parseAnswer(''), { user: '', names: null, marker: '' });
  assert.match(G.command(), /id -un/);
  assert.ok(G.command().includes(G.FILE));
  assert.ok(!G.command().includes('"'), 'no double quotes: Windows ssh mangles them');
});

test('parseAnswer: login-shell noise before the answer does not deny a listed user; the log says what was missing', () => {
  const noise = 'Welcome to the server\r\nuser=nobody-from-bashrc\nWA_LISTING soon\n\n';
  const a = G.parseAnswer(`${noise}user=alice\r\nWA_LIST\r\nbob\r\nalice\r\n`);
  assert.deepStrictEqual(a, { user: 'alice', names: ['bob', 'alice'], marker: 'WA_LIST' });
  assert.strictEqual(G.decide(a), true);
  assert.strictEqual(G.reason(a), 'alice allowed');
  assert.strictEqual(G.decide(G.parseAnswer(`${noise}user=alice\nWA_NOLIST\n`)), false);
  assert.match(G.reason(G.parseAnswer('noise\nWA_LIST\nalice\n')), /^denied: no user= line/);
  assert.match(G.reason(G.parseAnswer('noise\nuser=alice\n')), /^alice denied: no WA_LIST\/WA_NOLIST line/);
  assert.match(G.reason(G.parseAnswer('user=alice\nWA_NOLIST\n')), /^alice denied: .* missing or unreadable$/);
  assert.match(G.reason(G.parseAnswer('user=alice\nWA_LIST\n')), /^alice denied: .* names nobody$/);
  assert.match(G.reason(G.parseAnswer('user=carol\nWA_LIST\nalice\n')), /^carol denied: not listed in /);
});

test('gateKey: profile name, host, port and configured user; different ssh targets never share an answer', () => {
  const p = (name, host, port, user) => ({ name, ssh: { host, port, user } });
  const k = G.gateKey(p('main', 'srv', 22, 'alice'));
  assert.strictEqual(typeof k, 'string');
  assert.strictEqual(G.gateKey(p('main', 'srv', undefined, 'alice')), k, 'port 22 by default');
  for (const other of [p('work', 'srv', 22, 'alice'), p('main', 'srv2', 22, 'alice'), p('main', 'srv', 2222, 'alice'), p('main', 'srv', 22, 'bob'), p('main', 'srv', 22, '')]) {
    assert.notStrictEqual(G.gateKey(other), k);
  }
  assert.notStrictEqual(G.gateKey(p('a', 'b:c', 22, '')), G.gateKey(p('a:b', 'c', 22, '')), 'no field runs into another');
  assert.strictEqual(G.gateKey({ name: 'local', kind: 'local', wsl: { user: 'alice' } }), null, 'local mode has no gate');
  assert.strictEqual(G.gateKey(null), null);
});

test('decide: allowed only for a listed account; not listed, an empty list and a missing file allow nobody', () => {
  assert.strictEqual(G.decide({ user: 'alice', names: ['bob', 'alice'] }), true);
  assert.strictEqual(G.decide({ user: 'carol', names: ['bob', 'alice'] }), false);
  assert.strictEqual(G.decide({ user: 'alice', names: [] }), false);
  assert.strictEqual(G.decide({ user: 'alice', names: null }), false);
  assert.strictEqual(G.decide({ user: '', names: [''] }), false);
});

test('PhoneGate: one read per five minutes, force reads at once, a failed read keeps the last answer', async () => {
  let now = 1000;
  let answer = 'user=alice\nWA_LIST\nalice\n';
  let fail = false;
  let reads = 0;
  const g = new G.PhoneGate({ now: () => now, read: async () => { reads++; if (fail) throw new Error('down'); return answer; } });
  assert.strictEqual(g.allowed(), false, 'nobody before the first answer');
  assert.strictEqual(await g.check(), true);
  assert.strictEqual(await g.check(), true);
  assert.strictEqual(reads, 1, 'cached');
  answer = 'user=alice\nWA_NOLIST\n';
  now += G.TTL_MS - 1;
  assert.strictEqual(await g.check(), true);
  assert.strictEqual(reads, 1);
  now += 2;
  assert.strictEqual(await g.check(), false, 'the file went away: nobody');
  answer = 'user=alice\nWA_LIST\nalice\n';
  assert.strictEqual(await g.check({ force: true }), true);
  fail = true;
  assert.strictEqual(await g.check({ force: true }), true, 'server not reached: the last answer stays');
  const lines = [];
  const quiet = new G.PhoneGate({ now: () => now, log: (l) => lines.push(l), read: async () => 'motd\nuser=alice\nWA_LIST\nalice\n' });
  await quiet.check();
  await quiet.check({ force: true });
  assert.deepStrictEqual(lines, ['phone gate: alice allowed'], 'one line until the answer changes');
  const fresh = new G.PhoneGate({ now: () => now, read: async () => { throw new Error('down'); } });
  assert.strictEqual(await fresh.check(), false, 'never read: nobody');
});

test('PhoneGate: failed reads keep the last answer for 15 minutes in a row at most, then deny until a read works', async () => {
  let now = 0;
  let fail = false;
  const lines = [];
  const g = new G.PhoneGate({ now: () => now, log: (l) => lines.push(l), read: async () => { if (fail) throw new Error('down'); return 'user=alice\nWA_LIST\nalice\n'; } });
  assert.strictEqual(await g.check(), true);
  fail = true;
  now = 60 * 60 * 1000;
  assert.strictEqual(await g.check({ force: true }), true, 'the first failure keeps it');
  now += G.STALE_MS - 1;
  assert.strictEqual(await g.check({ force: true }), true, 'still within 15 minutes of failures');
  now += 1;
  assert.strictEqual(await g.check({ force: true }), false, '15 minutes of failures: nobody');
  assert.ok(lines.some((l) => /denied: not read for 15 min/.test(l)));
  now += 60 * 60 * 1000;
  assert.strictEqual(await g.check({ force: true }), false, 'stays denied while reads fail');
  fail = false;
  assert.strictEqual(await g.check({ force: true }), true, 'a read that works allows again');
  fail = true;
  now += G.STALE_MS - 1;
  assert.strictEqual(await g.check({ force: true }), true, 'the count starts again at the next failure');
  now += G.STALE_MS - 1;
  assert.strictEqual(await g.check({ force: true }), true);
});

test('main.js: phoneAllowed is the one gate; local mode and other accounts never start the link', () => {
  const src = read('main.js');
  const fn = /function phoneAllowed\(\) \{\n  return ([^\n]+);\n\}/.exec(src);
  assert.ok(fn, 'phoneAllowed()');
  assert.match(fn[1], /!isLocalHub\(\)/);
  assert.match(fn[1], /phoneGate\.gate\.allowed\(\)/);
  assert.match(fn[1], /gateKey\(hub\.profile\)/, 'an answer for another connection does not count');
  // An account, profile or mode switch stops a running link at once and reads the new connection's gate.
  assert.match(src, /function startHub\(\) \{[\s\S]*?agentChatKeepRuns\(\);\n    phoneHubChanged\(\);\n    return;[\s\S]*?hub\.start\(\); else mrStart\(\);\n  phoneHubChanged\(\);/);
  assert.match(src, /function phoneHubChanged\(\) \{[\s\S]*?phone = null;[\s\S]*?old\.stop\(\)[\s\S]*?startPhone\(\)/);
  assert.match(src, /async function phoneGateCheck\(force = false\) \{[\s\S]*?!isLocalHub\(\) && userMode\(\) === 'tmux'[\s\S]*?send\('wa:phone-allowed', ok\);/);
  // The link: the gate is read before it starts, and a closed gate stops a running one. The internal edition never
  // runs it (its phones use company SSO over the company VPN).
  assert.match(src, /async function startPhone\(\) \{\n  await phoneGateCheck\(\);\n  if \(internalPhone\(\) \|\| !phoneAllowed\(\) \|\| [^\n]*\{ if \(phone\) \{ await phone\.stop\(\); phone = null;/);
  assert.match(src, /setInterval\(\(\) => \{ if \(phone\) phone\.heartbeat\(\); startPhone\(\)/, 'the gate is read again even while no link runs');
  // Not allowed: the state says hidden and carries nothing.
  assert.match(src, /function phoneStatus\(\) \{\n  if \(!phoneAllowed\(\)\) return \{ allowed: false, enabled: false, on: false,[^\n]*devices: \[\][^\n]*apk: null \};/);
  // The APK cache.
  assert.match(src, /function apkCheck\(\) \{\n  if \([^\n]*!phoneAllowed\(\)/);
  // No iPhone install over Tailscale any more (IPA cache, `tailscale cert`, the HTTPS server): the internal edition's
  // 아이폰 설치 QR comes from the work server, like the Android one.
  assert.doesNotMatch(src, /ipaCheck|ipacache|iosHttps|serveIos|phoneIosUpdate|wa:phone-ios-consent/);
  assert.match(src, /ipcMain\.handle\('wa:phone-ios-qr', async \(event\) => \{\n  fromMain\(event\);[\s\S]*?phoneOnly\(\);[\s\S]*?edition\(\)\.edition !== 'internal'[\s\S]*?const server = siteServer\(\);\n  if \(!server\) throw new Error\(NO_SITE_SERVER\);\n  if \(!A\.qrServer\(h\.profile, server\)\)[\s\S]*?pinned\(h\.profile\), A\.iosQrCommand\(\)[\s\S]*?if \(hub !== h\) throw new Error\(PHONE_REFUSED\);\n  phoneOnly\(\);/);
});

test('main.js: every phone and Tailscale ipc handler checks the gate', () => {
  const src = read('main.js');
  const re = /ipcMain\.(?:handle|on)\('wa:((?:phone|tailscale)-[\w-]+)'/g;
  const seen = [];
  for (let m; (m = re.exec(src));) {
    const name = m[1];
    seen.push(name);
    const end = src.indexOf('\nipcMain.', re.lastIndex);
    const body = src.slice(m.index, end === -1 ? undefined : end);
    if (name === 'phone-status') { assert.match(body, /=> phoneStatus\(\)\);/); continue; } // phoneStatus itself says hidden
    if (name === 'phone-allowed') { assert.match(body, /phoneGateCheck\(\)/); continue; }
    assert.match(body, /(?:phoneOnly|legacyPhoneOnly|phoneAllowed)\(\)/, `wa:${name} checks the gate`);
  }
  for (const n of ['phone-enable', 'phone-pair', 'phone-pair-cancel', 'phone-install-qr', 'phone-install-cancel', 'phone-ios-qr',
    'phone-pair-answer', 'phone-remove', 'phone-order', 'tailscale-status', 'tailscale-install', 'tailscale-login']) assert.ok(seen.includes(n), n);
  assert.match(src, /function phoneOnly\(\) \{ if \(!phoneAllowed\(\)\) throw new Error\(PHONE_REFUSED\); \}/);
  assert.match(src, /function legacyPhoneOnly\(\) \{\n  phoneOnly\(\);\n  if \(internalPhone\(\)\) throw new Error\(PHONE_REFUSED\);/);
  assert.match(src, /const PHONE_REFUSED = '이 계정에서는 폰 연결을 쓸 수 없습니다';/);
});

test('the page: the gate comes over ipc and hides every 폰 연결 and Tailscale card until allowed', () => {
  const pre = read('preload.js');
  assert.match(pre, /phoneAllowed: \(\) => ipcRenderer\.invoke\('wa:phone-allowed'\)/);
  assert.match(pre, /onPhoneAllowed: \(fn\) => on\('wa:phone-allowed', fn\)/);
  const ph = read('renderer/phone.js');
  assert.ok(!/PHONE_READY/.test(ph), 'no static flag');
  assert.match(ph, /let phoneShown = false;/);
  assert.match(ph, /wa\.onPhoneAllowed\(set\);\n  wa\.phoneAllowed\(\)\.then\(set\)/);
  assert.match(ph, /!phoneShown \? \[\] : appEdition === 'internal'\s+\? \[wrap\(androidVpnCard\(\)\)\]\s+: \[wrap\(phoneSettingsCard\(\)\), wrap\(tailscaleGuideCard\(\)\)\]/);
  const r = read('renderer/renderer.js');
  assert.ok(!/PHONE_READY/.test(r));
  assert.ok(!/phoneSettingsCard\(\)|tailscaleGuideCard\(\)/.test(r), 'the cards come only through phoneCardsBox');
  assert.match(r, /const phoneBox = mode === 'tmux' \? phoneCardsBox\(serverCard\) : null;[^\n]*\n  if \(phoneBox\) page\.appendChild\(phoneBox\);/);
  assert.match(ph, /box\.release = \(\) => phoneShownFns\.delete\(fn\);/);
  assert.match(r, /tab\.onClose = \(\) => \{ if \(phoneBox\) phoneBox\.release\(\);[^\n]*\};/, 'the listener goes when 설정 closes');
  assert.match(r, /if \(mode === 'tmux'\) phoneGateSetup\(\);/);
  for (const m of r.matchAll(/'[^'\n]*폰에도 같은 이름[^'\n]*'/g)) assert.match(r.slice(m.index - 14, m.index), /phoneShown \? $/, 'the phone is named only to allowed accounts');
});

test('the phone-order push from the page is ignored while not allowed', () => {
  const src = read('main.js');
  assert.match(src, /ipcMain\.on\('wa:phone-order', \(_e, x\) => \{\n  if \(!phoneAllowed\(\)\) return;/);
});
