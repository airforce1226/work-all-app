// lib/tailscale.js: the Tailscale 준비 guide (exe paths, status, login link).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const T = require('../lib/tailscale');

test('tailscale.exe is looked for in Program Files, then in absolute PATH folders only', () => {
  const l = T.exeCandidates({ ProgramFiles: 'D:\\PF', PATH: 'C:\\Tools;"C:\\Quoted Dir";relative\\bin;;C:\\Tools' });
  assert.strictEqual(l[0], 'D:\\PF\\Tailscale\\tailscale.exe');
  assert.ok(l.includes('C:\\Program Files\\Tailscale\\tailscale.exe'));
  assert.ok(l.includes('C:\\Tools\\tailscale.exe'));
  assert.ok(l.includes('C:\\Quoted Dir\\tailscale.exe'));
  assert.ok(!l.some((f) => f.startsWith('relative')));
  assert.strictEqual(new Set(l).size, l.length);
  assert.deepStrictEqual(T.exeCandidates({}), ['C:\\Program Files\\Tailscale\\tailscale.exe']);
});

test('status --json gives the state, the IPv4 address, the account and the tailnet', () => {
  const j = {
    BackendState: 'Running',
    Self: { UserID: 123, TailscaleIPs: ['fd7a:115c:a1e0::1', '100.101.102.103'] },
    User: { 123: { LoginName: 'someone@example.com', DisplayName: 'Some One' } },
    CurrentTailnet: { Name: 'example.com' },
    AuthURL: '',
  };
  assert.deepStrictEqual(T.parseStatus(JSON.stringify(j)),
    { state: 'Running', ip: '100.101.102.103', account: 'someone@example.com', tailnet: 'example.com', authUrl: null });
});

test('a logged-out PC: NeedsLogin with the pending login link, no address or account', () => {
  const s = T.parseStatus(JSON.stringify({ BackendState: 'NeedsLogin', Self: { UserID: 0, TailscaleIPs: null }, User: null, AuthURL: 'https://login.tailscale.com/a/abc123' }));
  assert.deepStrictEqual(s, { state: 'NeedsLogin', ip: null, account: null, tailnet: null, authUrl: 'https://login.tailscale.com/a/abc123' });
});

test('output that is not JSON (the service is not running) reads as an unknown state', () => {
  for (const t of ['failed to connect to local Tailscale service', '', null, '"x"']) {
    assert.deepStrictEqual(T.parseStatus(t), { state: null, ip: null, account: null, tailnet: null, authUrl: null });
  }
});

test('the login link is taken from a tailscale.com host only', () => {
  assert.strictEqual(T.loginUrl('\nTo authenticate, visit:\n\n\thttps://login.tailscale.com/a/1a2b3c4d\n\n'), 'https://login.tailscale.com/a/1a2b3c4d');
  assert.strictEqual(T.loginUrl('see https://login.tailscale.com/a/xyz.'), 'https://login.tailscale.com/a/xyz');
  assert.strictEqual(T.loginUrl('visit https://evil.example/tailscale.com/a/1 or https://tailscale.com.evil.example/a'), null);
  assert.strictEqual(T.loginUrl('http://login.tailscale.com/a/1'), null);
  assert.strictEqual(T.loginUrl(null), null);
});

test('version, last line and exit code for people', () => {
  assert.strictEqual(T.versionOf('1.76.6\n  tailscale commit: abc\n'), '1.76.6');
  assert.strictEqual(T.versionOf(''), null);
  assert.strictEqual(T.lastLine('Found Tailscale\r\n  -\r  \\\r  |\r ██▒▒ 10 MB / 30 MB\rSuccessfully installed\r\n'), 'Successfully installed');
  assert.strictEqual(T.lastLine(''), '');
  assert.strictEqual(T.exitText(null), '시간 초과');
  assert.strictEqual(T.exitText(1), '1');
  assert.strictEqual(T.exitText(-1978335189), '0x8A15002B');
});

test('winget installs exactly the Tailscale package, agreeing to the source and package terms', () => {
  assert.deepStrictEqual(T.WINGET_ARGS, ['install', '--id', 'Tailscale.Tailscale', '-e', '--accept-source-agreements', '--accept-package-agreements']);
  assert.strictEqual(T.DOWNLOAD_URL, 'https://tailscale.com/download/windows');
});

test('streaming output: a login link counts only once whitespace follows it (not one cut between chunks)', () => {
  assert.strictEqual(T.loginUrl('To authenticate, visit:\n\n\thttps://login.tailscale.com/a/1a2', true), null);
  assert.strictEqual(T.loginUrl('To authenticate, visit:\n\n\thttps://login.tailscale.com/a/1a2b3c\n', true), 'https://login.tailscale.com/a/1a2b3c');
  assert.strictEqual(T.loginUrl('visit https://login.tailscale.com/a/xyz \r\n', true), 'https://login.tailscale.com/a/xyz');
  assert.strictEqual(T.loginUrl('https://evil.example/a \n', true), null);
});

test('a failed tailscale up is told in Korean, never in its English text', () => {
  const tray = '작업 표시줄의 Tailscale 아이콘에서 로그인해 주세요.';
  assert.strictEqual(T.loginError('failed to connect to local Tailscale service; is Tailscale running?'), 'Tailscale 서비스가 꺼져 있습니다. Tailscale을 실행해 주세요.');
  assert.ok(T.loginError("Error: changing settings via 'tailscale up' requires mentioning all\nnon-default flags. To proceed, either re-run your command with --reset or\nuse the command below to explicitly mention the current value of\nall non-default settings:\n\n\ttailscale up --exit-node=100.64.0.1").endsWith(tray));
  assert.ok(T.loginError('Access denied: prefs write access denied').startsWith('이 Windows 계정에는'));
  assert.strictEqual(T.loginError('something else went wrong'), `로그인하지 못했습니다. ${tray}`);
  assert.strictEqual(T.loginError(''), `로그인하지 못했습니다. ${tray}`);
  for (const t of ['failed to connect', 'non-default flags', 'Access denied', 'boom']) assert.ok(!/[A-Za-z]{4,}/.test(T.loginError(t).replace(/Tailscale|Windows/g, '')));
});

test('a winget run that left no tailscale.exe: what to say and whether to open the download page', () => {
  assert.deepStrictEqual(T.installFailure({ spawnErr: 'ENOENT' }), { reason: '이 PC에 winget이 없습니다', download: true });
  assert.deepStrictEqual(T.installFailure({ spawnErr: 'EACCES', code: null }), { reason: 'winget을 실행하지 못했습니다 (EACCES)', download: true });
  assert.deepStrictEqual(T.installFailure({ code: null, timedOut: true }), { reason: '설치가 아직 끝나지 않았을 수 있습니다. 잠시 뒤 다시 확인을 눌러 주세요', download: false });
  for (const code of [-1978335189, 0x8A15002B]) assert.deepStrictEqual(T.installFailure({ code }), { reason: 'Tailscale이 이미 설치되어 있지만 위치를 찾지 못했습니다', download: false });
  assert.deepStrictEqual(T.installFailure({ code: 1 }), { reason: 'winget으로 설치하지 못했습니다 (1)', download: true });
  assert.strictEqual(T.installFailure({ code: null }).reason.includes('시간 초과'), true); // killed without our timer: still told as such
});

test('certDomain: this PC\'s name when the tailnet has HTTPS certificates on, else null', () => {
  const j = { Self: { DNSName: 'my-pc.tail1234.ts.net.' }, CertDomains: ['other.tail1234.ts.net', 'my-pc.tail1234.ts.net'] };
  assert.strictEqual(T.certDomain(JSON.stringify(j)), 'my-pc.tail1234.ts.net');
  assert.strictEqual(T.certDomain(JSON.stringify({ ...j, Self: {} })), 'other.tail1234.ts.net');
  for (const t of [JSON.stringify({ Self: j.Self, CertDomains: null }), JSON.stringify({ Self: j.Self }), JSON.stringify({ CertDomains: ['bad name;x'] }), 'not json', '']) {
    assert.strictEqual(T.certDomain(t), null, t);
  }
});

test('certFailure: certificates off, no permission, or anything else', () => {
  assert.strictEqual(T.certFailure('500 Internal Server Error: your Tailscale account does not support getting TLS certs'), 'nohttps');
  assert.strictEqual(T.certFailure('invalid domain "x"; must be one of ["a.ts.net"]'), 'nohttps');
  assert.strictEqual(T.certFailure('Access denied: cert access denied'), 'denied');
  assert.strictEqual(T.certFailure('context deadline exceeded'), 'failed');
  assert.match(T.HTTPS_ADMIN_URL, /^https:\/\/login\.tailscale\.com\/admin\/dns$/);
});
