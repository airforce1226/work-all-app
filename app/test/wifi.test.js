// lib/wifi.js: saved Wi-Fi profiles, networks in range, and connecting to a saved profile (Windows netsh).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const W = require('../lib/wifi');

const PROFILES_EN = `
Profiles on interface Wi-Fi:

Group policy profiles (read only)
---------------------------------
    <None>

User profiles
-------------
    All User Profile     : APS_WORK
    All User Profile     : Home 5G
    All User Profile     : cafe:guest
`;
const PROFILES_KO = [
  '',
  'Wi-Fi 인터페이스의 프로필:',
  '',
  '그룹 정책 프로필(읽기 전용)',
  '---------------------------------',
  '    <없음>',
  '',
  '사용자 프로필',
  '-------------',
  '    모든 사용자 프로필     : APS_WORK',
  '    모든 사용자 프로필     : 우리집 와이파이',
  '',
  'Wi-Fi 2 인터페이스의 프로필:',
  '',
  '사용자 프로필',
  '-------------',
  '    모든 사용자 프로필     : 회의실',
  '',
].join('\r\n');

const NETWORKS_EN = `
Interface name : Wi-Fi
There are 3 networks currently visible.

SSID 1 : APS_WORK
    Network type            : Infrastructure
    Authentication          : WPA2-Enterprise
    Encryption              : CCMP
    BSSID 1                 : 11:22:33:44:55:66
         Signal             : 62%
         Radio type         : 802.11ax
         Channel            : 36
    BSSID 2                 : 11:22:33:44:55:67
         Signal             : 91%
         Radio type         : 802.11ac

SSID 2 : Neighbor
    Network type            : Infrastructure
    Authentication          : WPA2-Personal
    Encryption              : CCMP
    BSSID 1                 : aa:bb:cc:00:11:22
         Signal             : 40%

SSID 3 :
    Network type            : Infrastructure
    BSSID 1                 : aa:bb:cc:00:11:23
         Signal             : 80%
`;
const NETWORKS_KO = [
  '',
  '인터페이스 이름 : Wi-Fi',
  '현재 2개의 네트워크를 볼 수 있습니다.',
  '',
  'SSID 1 : 우리집 와이파이',
  '    네트워크 종류           : 인프라',
  '    인증                    : WPA2-개인',
  '    BSSID 1                 : 11:22:33:44:55:66',
  '         신호               : 77%',
  '         채널 사용률        : 10 (3 %)',
  '',
  'SSID 2 : 옆집',
  '    BSSID 1                 : 11:22:33:44:55:68',
  '         신호               : 30%',
  '',
  '인터페이스 이름 : Wi-Fi 2',
  '현재 1개의 네트워크를 볼 수 있습니다.',
  '',
  'SSID 1 : 회의실',
  '    BSSID 1                 : 11:22:33:44:55:69',
  '         신호               : 55%',
  '',
].join('\r\n');

const IFACES_EN = `
There is 1 interface on the system:

    Name                   : Wi-Fi
    Description            : Intel(R) Wi-Fi 6 AX201 160MHz
    State                  : connected
    SSID                   : APS_WORK
    AP BSSID               : 11:22:33:44:55:66
    Signal                 : 91%
    Profile                : APS_WORK
    QoS MSCS Configured    : 0

    Hosted network status  : Not available
`;
const IFACES_KO = [
  '',
  '시스템에 2 인터페이스가 있습니다:',
  '',
  '    이름                   : Wi-Fi 2',
  '    설명                   : USB Wi-Fi',
  '    상태                   : 연결 끊김',
  '',
  '    이름                   : Wi-Fi',
  '    설명                   : Intel(R) Wi-Fi 6',
  '    상태                   : 연결됨',
  '    SSID                   : 우리집 와이파이',
  '    BSSID                  : 11:22:33:44:55:66',
  '    프로필                 : 우리집 와이파이',
  '',
].join('\r\n');

const LOCATION_EN = 'Network shell commands need location permission to access WLAN information. Turn on Location services on the Location page in Privacy & security settings.\n\nHere is the URI for the Location page in the Settings app:\nms-settings:privacy-location\nTo open the Location page in the Settings app, hold down the Ctrl key and select the link, or run the following command:\nstart ms-settings:privacy-location\n';
const LOCATION_KO = '네트워크 셸 명령에서 WLAN 정보에 액세스하려면 위치 권한이 필요합니다. 개인 정보 및 보안 설정의 위치 페이지에서 위치 서비스를 켜세요.\n\n설정 앱의 위치 페이지 URI는 다음과 같습니다.\nms-settings:privacy-location\n';

test('saved profiles: English and Korean netsh, the adapter of each section', () => {
  assert.deepStrictEqual(W.parseProfiles(PROFILES_EN, ['Wi-Fi']), [
    { name: 'APS_WORK', iface: 'Wi-Fi' }, { name: 'Home 5G', iface: 'Wi-Fi' }, { name: 'cafe:guest', iface: 'Wi-Fi' },
  ]);
  assert.deepStrictEqual(W.parseProfiles(PROFILES_EN), [
    { name: 'APS_WORK', iface: 'Wi-Fi' }, { name: 'Home 5G', iface: 'Wi-Fi' }, { name: 'cafe:guest', iface: 'Wi-Fi' },
  ], 'the English header names the adapter without a list');
  assert.deepStrictEqual(W.parseProfiles(PROFILES_KO, ['Wi-Fi', 'Wi-Fi 2']), [
    { name: 'APS_WORK', iface: 'Wi-Fi' }, { name: '우리집 와이파이', iface: 'Wi-Fi' }, { name: '회의실', iface: 'Wi-Fi 2' },
  ], 'the longest adapter name in the header wins');
  assert.deepStrictEqual(W.parseProfiles(PROFILES_KO).map((p) => p.iface), ['', '', ''], 'unknown adapters: netsh picks');
  assert.deepStrictEqual(W.parseProfiles('The Wireless AutoConfig Service (wlansvc) is not running.'), []);
});

test('networks in range: best BSSID signal, hidden networks left out, adapters', () => {
  assert.deepStrictEqual(W.parseNetworks(NETWORKS_EN, ['Wi-Fi']), [
    { ssid: 'APS_WORK', iface: 'Wi-Fi', signal: 91 }, { ssid: 'Neighbor', iface: 'Wi-Fi', signal: 40 },
  ]);
  assert.deepStrictEqual(W.parseNetworks(NETWORKS_KO, ['Wi-Fi', 'Wi-Fi 2']), [
    { ssid: '우리집 와이파이', iface: 'Wi-Fi', signal: 77 }, { ssid: '옆집', iface: 'Wi-Fi', signal: 30 }, { ssid: '회의실', iface: 'Wi-Fi 2', signal: 55 },
  ], 'channel utilization (10 (3 %)) is no signal');
  assert.deepStrictEqual(W.parseNetworks(LOCATION_EN), []);
  assert.deepStrictEqual(W.parseNetworks(LOCATION_KO), []);
});

const listJson = (o) => JSON.stringify({ cp: 949, profiles: PROFILES_EN, profilesCode: 0, networks: NETWORKS_EN, networksCode: 0, interfaces: IFACES_EN, adapters: ['Wi-Fi'], connections: [], ...o });

test('the list: current first, in range by signal, then out of range; unsaved networks apart', () => {
  const l = W.parseList(listJson());
  assert.strictEqual(l.location, false);
  assert.strictEqual(l.cp, 949);
  assert.deepStrictEqual(l.adapters, ['Wi-Fi']);
  assert.deepStrictEqual(l.saved, [
    { name: 'APS_WORK', iface: 'Wi-Fi', current: true, inRange: true, signal: 91 },
    { name: 'cafe:guest', iface: 'Wi-Fi', current: false, inRange: false, signal: null },
    { name: 'Home 5G', iface: 'Wi-Fi', current: false, inRange: false, signal: null },
  ]);
  assert.deepStrictEqual(l.others, [{ ssid: 'Neighbor', iface: 'Wi-Fi', signal: 40 }]);
  assert.strictEqual(l.error, '');
});

test('the list in Korean with two adapters: each profile is matched on its own adapter', () => {
  const l = W.parseList(listJson({ profiles: PROFILES_KO, networks: NETWORKS_KO, interfaces: IFACES_KO, adapters: ['Wi-Fi', 'Wi-Fi 2'] }));
  assert.deepStrictEqual(l.saved, [
    { name: '우리집 와이파이', iface: 'Wi-Fi', current: true, inRange: true, signal: 77 },
    { name: '회의실', iface: 'Wi-Fi 2', current: false, inRange: true, signal: 55 },
    { name: 'APS_WORK', iface: 'Wi-Fi', current: false, inRange: false, signal: null },
  ]);
  assert.deepStrictEqual(l.others, [{ ssid: '옆집', iface: 'Wi-Fi', signal: 30 }]);
  // The adapters come from netsh too when Get-NetAdapter gave none.
  assert.deepStrictEqual(W.parseList(listJson({ profiles: PROFILES_KO, networks: NETWORKS_KO, interfaces: IFACES_KO, adapters: null })).adapters, ['Wi-Fi 2', 'Wi-Fi']);
});

test('without location access: saved profiles still list, current guessed from the connection profile', () => {
  for (const msg of [LOCATION_EN, LOCATION_KO]) {
    const l = W.parseList(listJson({ networks: msg, networksCode: 1, interfaces: msg, connections: [{ alias: 'Wi-Fi', name: 'Home 5G' }, { alias: '이더넷', name: 'APS_WORK' }] }));
    assert.strictEqual(l.location, true);
    assert.deepStrictEqual(l.others, []);
    assert.deepStrictEqual(l.saved.map((p) => [p.name, p.current, p.inRange]), [['Home 5G', true, false], ['APS_WORK', false, false], ['cafe:guest', false, false]],
      'an Ethernet connection profile named like a Wi-Fi profile is not it');
  }
  // One connection profile comes as an object.
  assert.ok(W.parseList(listJson({ networks: LOCATION_EN, interfaces: LOCATION_EN, connections: { alias: 'Wi-Fi', name: 'APS_WORK' } })).saved[0].current);
});

test('the list: netsh errors, junk', () => {
  const l = W.parseList(listJson({ profiles: '\nThe Wireless AutoConfig Service (wlansvc) is not running.\n', profilesCode: 1, networks: '', interfaces: '', adapters: [] }));
  assert.deepStrictEqual(l.saved, []);
  assert.strictEqual(l.error, 'The Wireless AutoConfig Service (wlansvc) is not running.');
  assert.strictEqual(W.parseList(listJson({ profiles: '', profilesCode: 1 })).error, 'netsh가 Wi-Fi 프로필을 주지 않았습니다');
  assert.strictEqual(W.parseList('not json'), null);
  assert.strictEqual(W.parseList('[]'), null);
  assert.strictEqual(W.parseList(''), null);
  assert.deepStrictEqual(W.parseList(listJson({ profiles: '    All User Profile : a\u001b[31mb\n' })).saved.map((p) => p.name), ['a[31mb']);
});

test('names that may go to netsh: no quotes, control characters, edge spaces; one argument each', () => {
  for (const ok of ['APS_WORK', 'Home 5G', '우리집 와이파이', 'cafe:guest', 'a&b|c^%x%', 'x'.repeat(256)]) assert.ok(W.validName(ok), ok);
  for (const bad of ['', ' lead', 'trail ', 'a"b', 'a\nb', 'a\u0007', 'x'.repeat(257), null, 3]) assert.ok(!W.validName(bad), JSON.stringify(bad));
  assert.deepStrictEqual(W.connectArgs('Home 5G', 'Wi-Fi 2'), ['wlan', 'connect', 'name=Home 5G', 'interface=Wi-Fi 2']);
  assert.deepStrictEqual(W.connectArgs('우리집', ''), ['wlan', 'connect', 'name=우리집']);
  assert.throws(() => W.connectArgs('a" interface="x', 'Wi-Fi'));
  assert.throws(() => W.connectArgs('ok', 'Wi-Fi"'));
});

test('netsh output in the console code page: cp949 Korean, UTF-8, unknown code pages', () => {
  const cp949 = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]); // 한글
  assert.strictEqual(W.decodeOem(cp949, 949), '한글');
  assert.strictEqual(W.decodeOem(Buffer.from('한글 OK', 'utf8'), 949), '한글 OK');
  assert.strictEqual(W.decodeOem(Buffer.from('plain'), 437), 'plain');
  assert.strictEqual(W.decodeOem(Buffer.from([0xe9]), 0), 'é');
});

test('the state after a connect request', () => {
  const nics = { 'Wi-Fi': [{ family: 'IPv4', internal: false, address: '192.0.2.34' }] };
  assert.strictEqual(W.connectState(IFACES_EN, 'APS_WORK', 'Wi-Fi', nics), 'connected');
  assert.strictEqual(W.connectState(IFACES_EN, 'APS_WORK', 'Wi-Fi', { 'Wi-Fi': [{ family: 'IPv4', address: '169.254.1.1' }] }), 'associated');
  assert.strictEqual(W.connectState(IFACES_EN, 'APS_WORK', '', nics), 'connected', 'no adapter given: the one on that profile');
  assert.strictEqual(W.connectState(IFACES_EN, 'Home 5G', 'Wi-Fi', nics), 'pending');
  assert.strictEqual(W.connectState(IFACES_KO, '우리집 와이파이', 'Wi-Fi', { 'Wi-Fi': [{ family: 4, address: '192.0.2.5' }] }), 'connected');
  assert.strictEqual(W.connectState(IFACES_KO, '우리집 와이파이', 'Wi-Fi 2', nics), 'pending', 'on another adapter');
  assert.strictEqual(W.connectState(LOCATION_KO, 'APS_WORK', 'Wi-Fi', nics), 'unknown');
});

// A fake netsh: the connect answer, then `show interfaces` texts one by one (the last repeats).
function fakeRun(connectCode, connectOut, states) {
  const calls = [];
  let i = 0;
  const run = async (args, ms) => {
    calls.push(args);
    run.limits.push(ms);
    if (args[1] === 'connect') return { code: connectCode, out: connectOut };
    return { code: 0, out: Buffer.from(states[Math.min(i++, states.length - 1)]) };
  };
  run.limits = [];
  return { run, calls };
}
// A fake clock: sleeping moves it on.
let clock = 0;
const now = () => clock;
const sleep = async (ms) => { clock += ms; };

test('connect: netsh gets the profile and adapter as arguments; connected once the adapter has an address', async () => {
  const f = fakeRun(0, Buffer.from('Connection request was completed successfully.'), ['', IFACES_EN]);
  let n = 0;
  const nics = () => (++n < 3 ? {} : { 'Wi-Fi': [{ family: 'IPv4', address: '192.0.2.34' }] });
  assert.deepStrictEqual(await W.connect({ name: 'APS_WORK', iface: 'Wi-Fi', cp: 949, run: f.run, nics, sleep, now }), { state: 'connected' });
  assert.deepStrictEqual(f.calls[0], ['wlan', 'connect', 'name=APS_WORK', 'interface=Wi-Fi']);
  assert.strictEqual(f.calls.length, 4, 'connect, then show interfaces: not on it, on it without an address, connected');
});

test('connect: a refusal comes back with netsh\'s reason in Korean; timeouts; no SSID to check', async () => {
  const reason = Buffer.from([0xc7, 0xc1, 0xb7, 0xce, 0xc7, 0xca]); // 프로필 in cp949
  let r = await W.connect({ name: 'x', iface: 'Wi-Fi', cp: 949, run: fakeRun(1, reason, []).run, sleep, now });
  assert.deepStrictEqual(r, { state: 'failed', reason: '프로필' });
  r = await W.connect({ name: 'x', iface: 'Wi-Fi', cp: 949, run: fakeRun(1, Buffer.alloc(0), []).run, sleep, now });
  assert.deepStrictEqual(r, { state: 'failed', reason: 'netsh가 실패했습니다(코드 1)' });
  const f = fakeRun(0, Buffer.from('ok'), [IFACES_EN]);
  r = await W.connect({ name: 'Home 5G', iface: 'Wi-Fi', cp: 949, run: f.run, nics: () => ({}), sleep, now, timeoutMs: 6000, stepMs: 1500 });
  assert.deepStrictEqual(r, { state: 'failed', reason: '6초 안에 연결되지 않았습니다' });
  assert.strictEqual(f.calls.length, 4, 'polls at 1.5, 3 and 4.5 s, none at the deadline');
  r = await W.connect({ name: 'APS_WORK', iface: 'Wi-Fi', cp: 949, run: fakeRun(0, Buffer.from('ok'), [IFACES_EN]).run, nics: () => ({}), sleep, now, timeoutMs: 3000 });
  assert.deepStrictEqual(r, { state: 'failed', reason: '네트워크에는 붙었지만 IP 주소를 받지 못했습니다' });
  r = await W.connect({ name: 'APS_WORK', iface: 'Wi-Fi', cp: 949, run: fakeRun(0, Buffer.from('ok'), [LOCATION_EN]).run, sleep, now });
  assert.deepStrictEqual(r, { state: 'requested' });
  const bad = fakeRun(0, Buffer.from('ok'), []);
  r = await W.connect({ name: 'a"b', iface: 'Wi-Fi', cp: 949, run: bad.run, sleep, now });
  assert.strictEqual(r.state, 'failed');
  assert.strictEqual(bad.calls.length, 0, 'an invalid name never reaches netsh');
});

test('the PowerShell script reads netsh before the switch to UTF-8 and keeps arrays arrays', () => {
  const utf8 = W.LIST_PS.indexOf('OutputEncoding=');
  for (const c of ['netsh wlan show profiles', 'netsh wlan show networks mode=bssid', 'netsh wlan show interfaces', 'OutputEncoding.CodePage']) {
    assert.ok(W.LIST_PS.indexOf(c) >= 0 && W.LIST_PS.indexOf(c) < utf8, c);
  }
  assert.match(W.LIST_PS, /ConvertTo-Json -Compress -Depth 4 -InputObject/);
  assert.match(W.LIST_PS, /InterfaceType -eq 71/);
});

test('connect: the wait is wall-clock; a hung netsh gets only the time left and cannot stretch it', async () => {
  clock = 0;
  const calls = [];
  const limits = [];
  const run = async (args, ms) => {
    calls.push(args);
    limits.push(ms);
    if (args[1] === 'connect') return { code: 0, out: Buffer.from('ok') };
    clock += ms; // hangs until execFile kills it at its limit
    return { code: -1, out: Buffer.alloc(0) };
  };
  const r = await W.connect({ name: 'APS_WORK', iface: 'Wi-Fi', cp: 949, run, sleep, now, timeoutMs: 20000, stepMs: 1500 });
  assert.deepStrictEqual(r, { state: 'failed', reason: '20초 안에 연결되지 않았습니다' });
  assert.strictEqual(clock, 20000, 'done at the deadline, not after 15 s per poll');
  assert.deepStrictEqual(limits, [15000, 18500], 'the poll is limited to the time left');
});

test('a network or profile named like the location message does not hide the list (review repro)', () => {
  const networks = NETWORKS_EN.replace('SSID 2 : Neighbor', 'SSID 2 : ms-settings:privacy-location')
    .replace('SSID 3 :', 'SSID 3 : 위치 권한 location permission');
  const interfaces = IFACES_EN.replace(/APS_WORK/g, 'ms-settings:privacy-location');
  const l = W.parseList(listJson({ networks, interfaces, profiles: PROFILES_EN + '    All User Profile     : ms-settings:privacy-location\n' }));
  assert.strictEqual(l.location, false);
  assert.deepStrictEqual(l.others.map((o) => o.ssid), ['위치 권한 location permission']);
  assert.deepStrictEqual(l.saved[0], { name: 'ms-settings:privacy-location', iface: 'Wi-Fi', current: true, inRange: true, signal: 40 });
  assert.strictEqual(W.connectState(interfaces, 'ms-settings:privacy-location', 'Wi-Fi', { 'Wi-Fi': [{ family: 'IPv4', address: '192.0.2.3' }] }), 'connected');
  // The message itself still counts, also after an `Interface name` line without networks.
  assert.ok(W.parseList(listJson({ networks: `Interface name : Wi-Fi\n${LOCATION_EN}`, interfaces: LOCATION_KO })).location);
});

test('allowed: only the exact [iface, name] pair of the last list, a valid name, and one connect at a time', () => {
  const last = { cp: 949, saved: [['Wi-Fi', 'APS_WORK'], ['Wi-Fi 2', '회의실'], ['', 'Solo']] };
  assert.strictEqual(W.allowed(last, 'APS_WORK', 'Wi-Fi', false), '');
  assert.strictEqual(W.allowed(last, '회의실', 'Wi-Fi 2', false), '');
  assert.strictEqual(W.allowed(last, 'Solo', '', false), '');
  assert.strictEqual(W.allowed(last, 'Solo', undefined, false), '', 'no adapter is the empty one');
  const notListed = '목록에 없는 네트워크입니다. 목록을 다시 열어 주세요';
  assert.strictEqual(W.allowed(last, 'APS_WORK', 'Wi-Fi 2', false), notListed, 'a listed name on another adapter');
  assert.strictEqual(W.allowed(last, '회의실', 'Wi-Fi', false), notListed);
  assert.strictEqual(W.allowed(last, 'APS_WORK', '', false), notListed, 'the adapter is not dropped');
  assert.strictEqual(W.allowed(last, 'Other', 'Wi-Fi', false), notListed);
  assert.strictEqual(W.allowed(null, 'APS_WORK', 'Wi-Fi', false), notListed, 'no list read yet');
  assert.strictEqual(W.allowed({ saved: 'x' }, 'APS_WORK', 'Wi-Fi', false), notListed);
  assert.strictEqual(W.allowed(last, 'APS_WORK', 'Wi-Fi', true), '다른 Wi-Fi 연결을 진행하고 있습니다');
  for (const [n, i] of [['a"b', 'Wi-Fi'], ['APS_WORK', 'Wi-Fi"'], ['', 'Wi-Fi'], [' APS_WORK', 'Wi-Fi'], [3, 'Wi-Fi']]) {
    assert.strictEqual(W.allowed({ saved: [[i, n]] }, n, i, false), 'Wi-Fi 이름이 올바르지 않습니다', JSON.stringify([n, i]));
  }
});

test('decodeOem without the code page\'s decoder: windows-1252, then latin1', () => {
  const cp949 = Buffer.from([0xc7, 0xd1, 0x41]);
  class NoKorean extends TextDecoder { constructor(label, o) { if (label === 'euc-kr') throw new RangeError('no euc-kr'); super(label, o); } }
  assert.strictEqual(W.decodeOem(cp949, 949, NoKorean), new TextDecoder('windows-1252').decode(cp949));
  class Nothing { constructor() { throw new RangeError('no decoders'); } }
  assert.strictEqual(W.decodeOem(cp949, 949, Nothing), cp949.toString('latin1'));
  assert.strictEqual(W.decodeOem(Buffer.from('ok'), 949, Nothing), 'ok');
});

test('virtual Wi-Fi adapters (Mobile Hotspot, Wi-Fi Direct) are left out in both scripts', () => {
  const N = require('../lib/netinfo');
  for (const ps of [W.LIST_PS, N.PS]) {
    assert.match(ps, /InterfaceType -eq 71 -and \$_\.Virtual -ne \$true -and \[string\]\$_\.InterfaceDescription -notmatch 'Wi-Fi Direct\|Virtual'/);
  }
});

test('the scripts: the wlanapi type first, the scan and its wait only in the scan script, before netsh lists the networks', () => {
  for (const s of [W.LIST_PS, W.SCAN_LIST_PS]) {
    assert.ok(s.indexOf('Add-Type') < s.indexOf('netsh wlan show networks'));
    assert.ok(s.indexOf('[WaWlan]::Networks()') > s.indexOf('OutputEncoding=[Text.Encoding]::UTF8'));
    const lines = s.split('\n');
    assert.ok(lines.some((l) => /@'$/.test(l)) && lines.some((l) => l.startsWith("'@")), 'here-string opens at a line end and closes at a line start');
  }
  assert.ok(!W.LIST_PS.includes('::Scan()'));
  const scan = W.SCAN_LIST_PS;
  assert.ok(scan.indexOf('[WaWlan]::Scan()') < scan.indexOf('netsh wlan show networks'));
  assert.ok(scan.indexOf('Start-Sleep -Milliseconds 4000') < scan.indexOf('netsh wlan show networks'));
});

// WaWlan.Networks() lines: GUID, flags (1 connected, 2 has profile), signal, auth, security, BSS type, SSID hex, profile.
const hex = (t) => Buffer.from(t, 'utf8').toString('hex').toUpperCase();
const G1 = '0f1e2d3c-aaaa-bbbb-cccc-001122334455';
const wl = (ssid, { flags = 0, q = 50, auth = 7, bss = 1, profile = '', guid = G1 } = {}) => [guid, flags, q, auth, 1, bss, hex(ssid), profile].join('\t');
const GUIDS = [{ name: 'Wi-Fi', guid: G1 }];

test('wlanapi networks: per SSID and security type, the profile entry wins, hidden and ad hoc left out', () => {
  const n = W.parseWlan([
    wl('Office', { flags: 3, q: 99, auth: 6, profile: 'Office' }),
    wl('Office', { q: 99, auth: 6 }), // the same network without its profile
    wl('Office', { q: 80, auth: 7 }), // the same SSID, another security type: Windows' "Office 2"
    wl('', { q: 70 }), // hidden
    wl('adhoc', { bss: 2 }),
    wl('우리집', { q: 40, auth: 1 }),
    'ERR\t5',
  ], GUIDS);
  assert.deepStrictEqual(n, [
    { ssid: 'Office', iface: 'Wi-Fi', signal: 99, auth: 'WPA2-Enterprise', authId: 6, profile: 'Office', connected: true },
    { ssid: 'Office', iface: 'Wi-Fi', signal: 80, auth: 'WPA2-Personal', authId: 7, profile: '', connected: false },
    { ssid: '우리집', iface: 'Wi-Fi', signal: 40, auth: 'Open', authId: 1, profile: '', connected: false },
  ]);
  assert.strictEqual(W.parseWlan(null, GUIDS), null, 'the type did not compile');
  assert.strictEqual(W.parseWlan(['ERR\t5'], GUIDS), null, 'no location access: netsh decides');
  assert.deepStrictEqual(W.parseWlan([], GUIDS), [], 'nothing in range');
  assert.strictEqual(W.parseWlan([wl('x', { guid: 'ffffffff-0000-0000-0000-000000000000' })], GUIDS)[0].iface, '');
});

test('the list from wlanapi: the taskbar\'s networks, a second security type of a saved SSID apart, netsh\'s networks unused', () => {
  const l = W.parseList(listJson({
    networks: NETWORKS_EN, guids: GUIDS,
    wlan: [
      wl('APS_WORK', { flags: 2, q: 60, auth: 7, profile: 'APS_WORK' }),
      wl('Home 5G', { flags: 3, q: 95, auth: 7, profile: 'Home 5G' }),
      wl('Home 5G', { q: 88, auth: 9 }),
      wl('APS_GUEST', { q: 90, auth: 7 }),
    ],
  }));
  assert.strictEqual(l.location, false);
  assert.deepStrictEqual(l.saved, [
    { name: 'Home 5G', iface: 'Wi-Fi', current: true, inRange: true, signal: 95 },
    { name: 'APS_WORK', iface: 'Wi-Fi', current: false, inRange: true, signal: 60 },
    { name: 'cafe:guest', iface: 'Wi-Fi', current: false, inRange: false, signal: null },
  ], 'the connected flag beats netsh\'s interfaces (APS_WORK there)');
  assert.deepStrictEqual(l.others, [
    { ssid: 'APS_GUEST', iface: 'Wi-Fi', signal: 90, auth: 'WPA2-Personal' },
    { ssid: 'Home 5G', iface: 'Wi-Fi', signal: 88, auth: 'WPA3-Personal' },
  ]);
  // wlanapi refused (no location access): netsh as before.
  assert.deepStrictEqual(W.parseList(listJson({ wlan: ['ERR\t5'], guids: GUIDS })).others, [{ ssid: 'Neighbor', iface: 'Wi-Fi', signal: 40 }]);
});

test('switchFor offers the Wi-Fi a remote desktop needs only when a Wi-Fi adapter is on another one', () => {
  const wired = { name: 'corp.example', alias: 'Ethernet', ips: ['192.0.2.5'] };
  const on = (name) => ({ name, alias: 'Wi-Fi', ips: ['198.51.100.7'], wifi: true });
  const idle = { name: '', alias: 'Wi-Fi', ips: [], wifi: true };
  assert.strictEqual(W.switchFor('', [on('Guest')]), null, 'no SSID set');
  assert.strictEqual(W.switchFor('Office', null), null);
  assert.strictEqual(W.switchFor('Office', [wired]), null, 'no Wi-Fi adapter');
  assert.strictEqual(W.switchFor('Office', [on('Office')]), null, 'already on it');
  assert.strictEqual(W.switchFor('Office', [wired, on('Office')]), null);
  assert.deepStrictEqual(W.switchFor('Office', [on('Guest')]), { want: 'Office', current: 'Guest' });
  assert.deepStrictEqual(W.switchFor('Office', [wired, idle]), { want: 'Office', current: '' }, 'a Wi-Fi adapter with no network');
  assert.deepStrictEqual(W.switchFor('Office', [{ ...on('Office'), ips: [] }]), { want: 'Office', current: '' }, 'a name without an address is not connected');
});
