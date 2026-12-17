// lib/netinfo.js: this PC's addresses and network names for the right panel's footer.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const N = require('../lib/netinfo');

test('the profiles PowerShell reports: default route first, only connections with an IPv4', () => {
  const out = JSON.stringify([
    { name: 'vEthernet', alias: 'vEthernet (WSL)', metric: 999999, ip: ['172.20.0.1'] },
    { name: '사무실 Wi-Fi', alias: 'Wi-Fi', metric: 35, ip: ['192.0.2.34'] },
    { name: 'corp.example', alias: '이더넷', metric: 25, ip: ['198.51.100.7', '169.254.1.2'] },
    { name: 'down', alias: 'x', metric: 1, ip: [] },
  ]);
  assert.deepStrictEqual(N.parse(out), [
    { name: 'corp.example', alias: '이더넷', ips: ['198.51.100.7'] },
    { name: '사무실 Wi-Fi', alias: 'Wi-Fi', ips: ['192.0.2.34'] },
    { name: 'vEthernet', alias: 'vEthernet (WSL)', ips: ['172.20.0.1'] },
  ]);
});

test('one profile, a lone address, junk and control characters are handled', () => {
  assert.deepStrictEqual(N.parse('{"name":"Home","alias":"Wi-Fi","metric":5,"ip":"192.0.2.9"}'), [{ name: 'Home', alias: 'Wi-Fi', ips: ['192.0.2.9'] }]);
  assert.deepStrictEqual(N.parse(''), []);
  assert.strictEqual(N.parse('not json'), null);
  assert.deepStrictEqual(N.parse('[{"name":"a\\u001b[31mb","alias":"c","ip":["999.1.1.1","192.0.2.1"]}]'), [{ name: 'a[31mb', alias: 'c', ips: ['192.0.2.1'] }]);
  assert.deepStrictEqual(N.parse('[null, 3, {"ip":["192.0.2.2"]}]'), [{ name: '', alias: '', ips: ['192.0.2.2'] }]);
});

test('the footer omits Tailscale and keeps other adapters even in the same IP range', () => {
  const profiles = [
    { name: 'Unidentified network', alias: 'Tailscale', ip: '100.101.1.1' },
    { name: 'Tailscale', alias: 'Wi-Fi', ip: '192.0.2.20' },
    { name: 'Office VPN', alias: 'Sophos', ip: '100.101.1.2' },
  ];
  assert.deepStrictEqual(N.parse(JSON.stringify(profiles)).map((n) => n.alias), ['Wi-Fi', 'Sophos']);
  const address = { family: 'IPv4', internal: false, address: '100.101.1.1' };
  assert.deepStrictEqual(N.fromInterfaces({ tailscale0: [address], sophos: [address] }).map((n) => n.alias), ['sophos']);
});

test('without PowerShell: the interfaces\' external IPv4 addresses', () => {
  const ifaces = {
    lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    eth0: [{ family: 'IPv4', internal: false, address: '192.0.2.10' }, { family: 'IPv6', internal: false, address: 'fe80::1' }],
    wlan0: [{ family: 4, internal: false, address: '169.254.3.3' }],
  };
  assert.deepStrictEqual(N.fromInterfaces(ifaces), [{ name: '', alias: 'eth0', ips: ['192.0.2.10'] }]);
});

test('the PowerShell script keeps a single profile an array and writes UTF-8', () => {
  assert.match(N.PS, /ConvertTo-Json -Compress -Depth 4 -InputObject \(\[pscustomobject\]@\{ profiles=\$r; wlan=/);
  assert.ok(N.PS.indexOf('netsh wlan show interfaces') < N.PS.indexOf('OutputEncoding'), 'netsh is read before the switch to UTF-8');
  assert.match(N.PS, /OutputEncoding=\[Text\.Encoding\]::UTF8/);
});

test('the address fingerprint changes with the addresses only', () => {
  const a = { eth0: [{ family: 'IPv4', internal: false, address: '192.0.2.10' }], lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }] };
  const b = { eth0: [{ family: 'IPv4', internal: false, address: '192.0.2.11' }] };
  assert.strictEqual(N.fingerprint(a), 'eth0=192.0.2.10');
  assert.notStrictEqual(N.fingerprint(a), N.fingerprint(b));
  assert.strictEqual(N.fingerprint({}), '');
});

const NETSH_EN = `
There is 1 interface on the system:

    Name                   : Wi-Fi
    Description            : Intel(R) Wi-Fi 6 AX201 160MHz
    GUID                   : 00000000-0000-0000-0000-000000000000
    Physical address       : aa:bb:cc:dd:ee:ff
    State                  : connected
    SSID                   : APS_WORK
    AP BSSID               : 11:22:33:44:55:66
    Network type           : Infrastructure
    Profile                : APS_WORK

    Hosted network status  : Not available
`;
const NETSH_KO = [
  '',
  '시스템에 2 인터페이스가 있습니다:',
  '',
  '    이름                   : Wi-Fi 2',
  '    상태                   : 연결 끊김',
  '',
  '    이름                   : Wi-Fi',
  '    상태                   : 연결됨',
  '    SSID                   : 사무실 와이파이',
  '    BSSID                  : 11:22:33:44:55:66',
  '',
].join('\r\n');

test('netsh: each Wi-Fi adapter\'s SSID, English or Korean output', () => {
  assert.deepStrictEqual(N.wlanSsids(NETSH_EN), { 'Wi-Fi': 'APS_WORK' });
  assert.deepStrictEqual(N.wlanSsids(NETSH_KO), { 'Wi-Fi': '사무실 와이파이' }, 'a disconnected adapter has none');
  assert.deepStrictEqual(N.wlanSsids('The Wireless AutoConfig Service (wlansvc) is not running.'), {});
  assert.deepStrictEqual(N.wlanSsids(''), {});
  assert.deepStrictEqual(N.wlanSsids('There is 1 interface on the system:\n    Name : Wi-Fi\n    SSID : X'), { 'Wi-Fi': 'X' }, 'a header right before the block');
});

test('a Wi-Fi connection on a domain network shows its SSID, not the domain\'s profile name', () => {
  const out = JSON.stringify({ wlan: NETSH_EN, profiles: [
    { name: 'corp.example', alias: 'Wi-Fi', metric: 30, ip: ['192.0.2.34'] },
    { name: 'corp.example', alias: '이더넷', metric: 20, ip: ['198.51.100.7'] },
  ] });
  assert.deepStrictEqual(N.parse(out), [
    { name: 'corp.example', alias: '이더넷', ips: ['198.51.100.7'] },
    { name: 'APS_WORK', alias: 'Wi-Fi', ips: ['192.0.2.34'], wifi: true },
  ]);
  // No SSID (netsh needs location access on Windows 11): the profile name stays.
  assert.deepStrictEqual(N.parse(JSON.stringify({ wlan: '', profiles: [{ name: 'corp.example', alias: 'Wi-Fi', ip: ['192.0.2.34'] }] })),
    [{ name: 'corp.example', alias: 'Wi-Fi', ips: ['192.0.2.34'] }]);
  assert.deepStrictEqual(N.parse(JSON.stringify({ wlan: NETSH_EN, profiles: { name: 'x', alias: 'Wi-Fi', ip: '192.0.2.5' } })),
    [{ name: 'APS_WORK', alias: 'Wi-Fi', ips: ['192.0.2.5'], wifi: true }], 'one profile comes as an object');
});

test('Wi-Fi rows: adapters from Get-NetAdapter or netsh are marked; unconnected ones show only while no Wi-Fi is connected', () => {
  const out = JSON.stringify({ wlan: NETSH_KO, wifi: ['Wi-Fi', 'Wi-Fi 3'], profiles: [
    { name: '사무실 와이파이', alias: 'Wi-Fi', metric: 30, ip: ['192.0.2.34'] },
    { name: 'corp.example', alias: '이더넷', metric: 20, ip: ['198.51.100.7'] },
  ] });
  assert.deepStrictEqual(N.parse(out), [
    { name: 'corp.example', alias: '이더넷', ips: ['198.51.100.7'] },
    { name: '사무실 와이파이', alias: 'Wi-Fi', ips: ['192.0.2.34'], wifi: true },
  ], 'Wi-Fi is connected: the unconnected Wi-Fi 3 and Wi-Fi 2 are left out');
  const none = JSON.stringify({ wlan: NETSH_KO, wifi: ['Wi-Fi', 'Wi-Fi 3'], profiles: [{ name: 'corp.example', alias: '이더넷', metric: 20, ip: ['198.51.100.7'] }] });
  assert.deepStrictEqual(N.parse(none).map((r) => [r.alias, r.ips.length, !!r.wifi]), [['이더넷', 1, false], ['Wi-Fi', 0, true], ['Wi-Fi 3', 0, true], ['Wi-Fi 2', 0, true]],
    'no Wi-Fi connected: every adapter stays, so the switcher opens from it');
  // One adapter comes as a string; the hosted-network block of `show interfaces` is not an adapter.
  assert.deepStrictEqual(N.parse(JSON.stringify({ wlan: NETSH_EN, wifi: 'Wi-Fi', profiles: [] })), [{ name: '', alias: 'Wi-Fi', ips: [], wifi: true }]);
  assert.deepStrictEqual(N.wlanInterfaces(NETSH_EN).map((i) => [i.name, i.ssid, i.profile]), [['Wi-Fi', 'APS_WORK', 'APS_WORK']]);
});

test('the location-permission message of netsh names no adapter', () => {
  const msg = 'Network shell commands need location permission to access WLAN information. Turn on Location services on the Location page in Privacy & security settings.\n\nHere is the URI for the Location page in the Settings app:\nms-settings:privacy-location\nTo open the Location page in the Settings app, hold down the Ctrl key and select the link, or run the following command:\nstart ms-settings:privacy-location\n';
  assert.ok(N.locationBlocked(msg));
  assert.ok(N.locationBlocked('네트워크 셸 명령에서 WLAN 정보에 액세스하려면 위치 권한이 필요합니다.'));
  assert.ok(!N.locationBlocked(NETSH_EN));
  assert.deepStrictEqual(N.wlanInterfaces(msg), []);
  assert.deepStrictEqual(N.parse(JSON.stringify({ wlan: msg, wifi: [], profiles: [] })), []);
});

test('the PowerShell script lists the Wi-Fi adapters by interface type', () => {
  assert.match(N.PS, /InterfaceType -eq 71/);
  assert.match(N.PS, /wifi=\$wa/);
});

test('locationBlocked looks only at netsh\'s message lines, never at a data line or output with data', () => {
  assert.ok(!N.locationBlocked('SSID 1 : ms-settings:privacy-location\n    Signal : 50%'));
  assert.ok(!N.locationBlocked('    Name : Wi-Fi\n    SSID : 위치 권한 필요'));
  assert.ok(!N.locationBlocked(`${NETSH_EN}\nms-settings:privacy-location`), 'adapter blocks were parsed');
  assert.ok(N.locationBlocked('Here is the URI for the Location page in the Settings app:\nms-settings:privacy-location'));
});
