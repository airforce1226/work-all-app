'use strict';
// 오류 신고 on the server side: server/wa-account's report token (issued with site-sso and by report-token), report
// (checks, limits, storage, scrubbing), the team's verbs (reports, report-ack, report-file) and the 90-day purge
// of sweep, all in its dry mode against a fake SSO server, as test/sso-gate.test.js does for the login.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const server = path.join(__dirname, '..', '..', 'server');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-report-'));
const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIR4U1b4aP3oYmOCULh5x9PCk3ykgKBWnoPTtWoViGDP me@pc';
const CLIENT = 'workall-test-client';
const SECRET = 'Sec-ret-0123456789-abcdefghijklmnop';
const GROUP = 'wa-sso-test-group';
const SUB = 'f1e2d3c4b5a6978877665544332211aa';
const CODE = 'authcode-0123456789abcdefABCDEF';
const VERIFIER = 'pkce-verifier_0123456789.abcdefghijklmnopqrstuvwxyz~ABCDEFG';
const ACCESS = 'access-token-ZYXWVUTSRQPONMLKJIHGFEDCBA9876543210';
const REDIRECT = 'http://127.0.0.1:53682/callback';
const NOW = 1800000000;
const KEY = 'a1'.repeat(32);
const TOKEN_RE = /^v1\.[A-Za-z0-9_-]{16,2048}\.[A-Za-z0-9_-]{43}$/;
const ID_RE = /^R-[0-9]{8}-[0-9a-f]{6}$/;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake image data')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake jpeg data')]);

let base = '';
let ISS = '';
let scene = {};
const seen = [];
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims) => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.c2lnbmF0dXJl`;

function reset(over = {}) {
  const now = Math.floor(Date.now() / 1000);
  scene = {
    claims: { iss: ISS, aud: CLIENT, azp: CLIENT, sub: SUB, exp: now + 300, iat: now, auth_time: now },
    userinfo: { sub: SUB, preferred_username: 'Hong.Gil-Dong@aps.example', name: '홍길동', groups: ['others'] },
    ...over,
  };
}

const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url });
    const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && req.url === '/application/o/work-all/.well-known/openid-configuration') {
      return send(200, { issuer: ISS, token_endpoint: `${base}/application/o/token/`, userinfo_endpoint: `${base}/application/o/userinfo/` });
    }
    if (req.method === 'POST' && req.url === '/application/o/token/') {
      return send(200, { access_token: ACCESS, token_type: 'Bearer', expires_in: 300, id_token: jwt(scene.claims) });
    }
    if (req.method === 'GET' && req.url === '/application/o/userinfo/') return send(200, scene.userinfo);
    return send(404, {});
  });
});

test.before(async () => {
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${fake.address().port}`;
  ISS = `${base}/application/o/work-all/`;
});
test.after(() => { fake.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

let n = 0;
function folder({ key = KEY } = {}) {
  const dir = path.join(tmp, `t${++n}`);
  for (const d of ['req', 'state', 'homes']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const conf = path.join(dir, 'sso.json');
  fs.writeFileSync(conf, JSON.stringify({ issuer: ISS, clientId: CLIENT, clientSecret: SECRET, group: GROUP }), { mode: 0o600 });
  const keyFile = path.join(dir, 'report.key');
  if (key != null) { fs.writeFileSync(keyFile, key + '\n', { mode: 0o600 }); fs.chmodSync(keyFile, 0o600); }
  return {
    dir, keyFile, reports: path.join(dir, 'reports'), links: path.join(dir, 'state', 'sso'),
    env: { WA_ACCOUNT_DRY: '1', SUDO_USER: '', WA_ACCOUNT_REQ_DIR: path.join(dir, 'req'), WA_ACCOUNT_STATE_DIR: path.join(dir, 'state'),
      WA_ACCOUNT_HOME_ROOT: path.join(dir, 'homes'), WA_ACCOUNT_SSO_CONFIG: conf, WA_ACCOUNT_AGENT_SETUP: path.join(dir, 'none.sh'),
      WA_ACCOUNT_NOW: String(NOW), WA_ACCOUNT_REPORT_KEY: keyFile, WA_ACCOUNT_REPORT_DIR: path.join(dir, 'reports') },
  };
}

function runp(args, input, env) {
  return new Promise((resolve) => {
    const p = spawn('bash', [path.join(server, 'wa-account'), ...args], { env: { ...process.env, ...env } });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}
const wa = (f, args, input = '', env = {}) => runp(args, input, { ...f.env, ...env });
const login = (over = {}) => JSON.stringify({ code: CODE, verifier: VERIFIER, redirect: REDIRECT, pubkey: PUB, from: '192.0.2.60', ...over });
const objects = (out) => out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));

// The token as the contract defines it, checked here with node's own crypto.
function sign(payload, key = KEY) { return crypto.createHmac('sha256', Buffer.from(key)).update(`v1.${payload}`).digest('base64url'); }
function makeToken(claims, key = KEY) { const p = b64(claims); return `v1.${p}.${sign(p, key)}`; }
function verify(token, key = KEY) {
  assert.match(token, TOKEN_RE);
  const [, p, s] = token.split('.');
  assert.strictEqual(s, sign(p, key), 'signed with the report key');
  return JSON.parse(Buffer.from(p, 'base64url').toString());
}
const good = (over = {}) => makeToken({ sub: SUB, username: 'hong.gil-dong@aps.example', name: '홍길동', iat: NOW, exp: NOW + 86400, ...over });
// stdin as the helper writes it: the address, the token and the body, one line each. The token is taken out of the
// body object (body() below carries one), a string body goes with a good token.
const report = (f, b, { from = '192.0.2.60', env = {} } = {}) => {
  let token = good();
  if (typeof b !== 'string') { ({ token, ...b } = b); b = JSON.stringify(b); }
  return wa(f, ['report'], `${from}\n${token == null ? '' : token}\n${b}`, env);
};
const body = (over = {}) => ({ token: good(), text: '저장 버튼이 안 눌립니다', info: { build: '20261216000000', edition: 'internal', mode: 'local' },
  screenshot: PNG.toString('base64'), log: 'started\nfailed', ...over });

test('site-sso answers carry a report token for every route, signed with the key; no key: no token, the login goes on', async () => {
  const cases = [
    ['local', {}, {}],
    ['server created', { groups: [GROUP] }, {}],
    ['existing', { groups: [GROUP], preferred_username: 'kimsso' },
      { WA_ACCOUNT_DRY_USERS: 'kimsso:1650:kimsso,workshare,users,wa-user:/nonexistent/kimsso', WA_ACCOUNT_DRY_PWFIELD: 'kimsso:$6$salt$hash' }],
  ];
  for (const [what, userinfo, env] of cases) {
    reset();
    scene.userinfo = { ...scene.userinfo, ...userinfo };
    const f = folder();
    const r = await wa(f, ['site-sso'], login(), env);
    assert.strictEqual(r.code, 0, what + r.err);
    const [a] = objects(r.out);
    assert.ok(a.route, what);
    const claims = verify(a.reportToken);
    assert.deepStrictEqual(claims, { sub: SUB, username: scene.userinfo.preferred_username, name: '홍길동', iat: NOW, exp: NOW + 30 * 86400 }, what);
    // Never on a command line: the dry lines (what would run) do not hold it.
    assert.ok(!r.out.split('\n').some((l) => l.startsWith('DRY: ') && l.includes(a.reportToken.split('.')[2])), what);
  }
  for (const key of [null, 'short', undefined]) {
    reset();
    const f = folder({ key: key === undefined ? KEY : key });
    if (key === undefined) fs.chmodSync(f.keyFile, 0o644); // readable by others: not used
    const r = await wa(f, ['site-sso'], login());
    assert.strictEqual(r.code, 0, r.err);
    assert.deepStrictEqual(objects(r.out), [{ route: 'local' }]);
    assert.match(r.out, /DRY: logger -t wa-account site sso: no usable report key, answered without a report token/);
  }
  // gate-sso (wa-gate, the phone) is unchanged: no token.
  reset();
  scene.userinfo = { ...scene.userinfo, groups: [GROUP] };
  const f = folder();
  const g = await wa(f, ['gate-sso'], login(), { SUDO_USER: 'wa-gate' });
  assert.strictEqual(g.code, 0, g.err);
  assert.ok(!('reportToken' in objects(g.out)[0]));
});

test('report-token: a token for anyone who signs in, nothing made, linked or added, counted in the SSO rate limit', async () => {
  reset();
  scene.userinfo = { ...scene.userinfo, groups: [GROUP] }; // a team member: still no account work
  const f = folder();
  const r = await wa(f, ['report-token'], JSON.stringify({ code: CODE, verifier: VERIFIER, redirect: REDIRECT, from: '192.0.2.61' }));
  assert.strictEqual(r.code, 0, r.err);
  const [a] = objects(r.out);
  assert.deepStrictEqual(Object.keys(a).sort(), ['name', 'reportToken', 'username']);
  assert.strictEqual(a.username, 'Hong.Gil-Dong@aps.example');
  assert.strictEqual(verify(a.reportToken).sub, SUB);
  assert.ok(!/DRY: (useradd|usermod|runuser|timeout|userdel|systemctl)/.test(r.out), r.out);
  assert.ok(!fs.existsSync(f.links), 'no SSO link');
  assert.match(r.out, /DRY: logger -t wa-account report token for Hong\.Gil-Dong@aps\.example \(from 192\.0\.2\.61\)/);
  for (const s of [CODE, VERIFIER, ACCESS, SECRET]) assert.ok(!(r.out + r.err).includes(s));
  // The same three tries a minute per address as site-sso, in the same file.
  scene.userinfo.groups = ['others']; // site-sso answers local: no account in the way of a second try
  for (let i = 0; i < 2; i++) assert.strictEqual((await wa(f, ['site-sso'], login({ from: '192.0.2.61' }))).code, 0);
  const fourth = await wa(f, ['report-token'], JSON.stringify({ code: CODE, verifier: VERIFIER, redirect: REDIRECT, from: '192.0.2.61' }));
  assert.strictEqual(fourth.code, 1);
  assert.match(fourth.err, /너무 잦습니다/);
  // A stale sign-in, a bad code, no key: errors.
  reset();
  scene.claims.auth_time -= 900;
  const stale = await wa(folder(), ['report-token'], JSON.stringify({ code: CODE, verifier: VERIFIER, redirect: REDIRECT }));
  assert.strictEqual(stale.code, 1);
  assert.match(stale.err, /SSO 로그인 정보가 올바르지 않습니다/);
  reset();
  const bad = await wa(folder(), ['report-token'], JSON.stringify({ code: 'x', verifier: VERIFIER, redirect: REDIRECT }));
  assert.strictEqual(bad.code, 1);
  const nokey = await wa(folder({ key: null }), ['report-token'], JSON.stringify({ code: CODE, verifier: VERIFIER, redirect: REDIRECT }));
  assert.strictEqual(nokey.code, 1);
  assert.match(nokey.err, /오류 신고가 아직 설정되지 않았습니다/);
});

test('report and report-token are root\'s own: refused through sudo, and wa-gate gets none of the report verbs', async () => {
  const f = folder();
  const from = seen.length;
  for (const who of ['wa-gate', 'someadmin']) {
    for (const verb of ['report-token', 'report']) {
      const r = await wa(f, [verb], verb === 'report' ? `\n${JSON.stringify(body())}` : '{}', { SUDO_USER: who });
      assert.strictEqual(r.code, 1, `${who} ${verb}`);
      assert.match(r.err, /root가 직접 실행할 때만 씁니다/);
    }
  }
  assert.strictEqual(seen.length, from, 'the SSO server was not asked');
  assert.ok(!fs.existsSync(f.reports));
  for (const args of [['reports'], ['report-ack', 'R-20270115-abcdef'], ['report-file', 'R-20270115-abcdef', 'log']]) {
    const r = await wa(f, args, '', { SUDO_USER: 'wa-gate' });
    assert.strictEqual(r.code, 1, args.join(' '));
    assert.match(r.err, /wa-gate 계정은 계정 요청만 할 수 있습니다/);
  }
  if (process.getuid() !== 0) {
    const real = await wa(f, ['report'], `\n{}`, { WA_ACCOUNT_DRY: '' });
    assert.strictEqual(real.code, 1);
    assert.match(real.err, /report는 root가 직접 실행할 때만 씁니다/);
  }
});

test('report: the token must be this server\'s, current and untouched; a bad one answers code token', async () => {
  const f = folder();
  const [, p, s] = good().split('.');
  const otherPayload = b64({ sub: 'someone-else', username: 'x', name: 'x', iat: NOW, exp: NOW + 86400 });
  for (const [what, token] of [
    ['wrong key', makeToken({ sub: SUB, username: 'u', name: 'n', iat: NOW, exp: NOW + 86400 }, 'b2'.repeat(32))],
    ['bad signature', `v1.${p}.${s.slice(0, -1)}${s.endsWith('A') ? 'B' : 'A'}`],
    ['changed payload', `v1.${otherPayload}.${s}`],
    ['expired', good({ exp: NOW })],
    ['issued in the future', good({ iat: NOW + 120 })],
    ['not a token', 'hello'],
    ['missing', undefined],
  ]) {
    const r = await report(f, body({ token: token }));
    assert.strictEqual(r.code, 1, what);
    assert.deepStrictEqual(objects(r.out)[0], { error: '신고 권한을 확인하지 못했습니다. 다시 로그인한 뒤 보내세요', code: 'token' }, what);
  }
  // The token is checked before the body is read: a bad one with a body that is not even JSON answers code token.
  const bad = await wa(f, ['report'], `192.0.2.60\nv1.${'a'.repeat(20)}.${'b'.repeat(43)}\n{{{ not json`);
  assert.deepStrictEqual(objects(bad.out)[0], { error: '신고 권한을 확인하지 못했습니다. 다시 로그인한 뒤 보내세요', code: 'token' });
  assert.ok(!fs.existsSync(f.reports) || fs.readdirSync(f.reports).length === 0, 'nothing stored');
  // A server without the key takes no reports at all.
  const nokey = await report(folder({ key: null }), body());
  assert.strictEqual(nokey.code, 1);
  assert.match(nokey.err, /오류 신고가 아직 설정되지 않았습니다/);
});

test('report: kept under <id>/ with 0750 folders and 0640 files, the log scrubbed, one log line without content', async () => {
  const f = folder();
  const log = 'line one\nAuthorization: Bearer abcdef123456\npassword=hunter22\n';
  const r = await report(f, body({ log, extra: 'dropped' }), { from: '192.0.2.70' });
  assert.strictEqual(r.code, 0, r.err);
  const { id } = objects(r.out)[0];
  assert.match(id, ID_RE);
  assert.ok(id.startsWith('R-20270115-'), 'the UTC day of now');
  const dir = path.join(f.reports, id);
  const mode = (p) => fs.statSync(p).mode & 0o777;
  assert.strictEqual(mode(f.reports), 0o750);
  assert.strictEqual(mode(dir), 0o750);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['log.txt', 'report.json', 'screenshot.png']);
  for (const file of fs.readdirSync(dir)) assert.strictEqual(mode(path.join(dir, file)), 0o640, file);
  assert.deepStrictEqual(fs.readFileSync(path.join(dir, 'screenshot.png')), PNG);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'log.txt'), 'utf8'), 'line one\nAuthorization: Bearer [가림]\npassword=[가림]\n');
  const rec = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'));
  assert.deepStrictEqual(Object.keys(rec).sort(), ['at', 'files', 'from', 'id', 'info', 'name', 'size', 'sub', 'text', 'username']);
  assert.strictEqual(rec.at, NOW);
  assert.strictEqual(rec.from, '192.0.2.70');
  assert.strictEqual(rec.username, 'hong.gil-dong@aps.example');
  assert.strictEqual(rec.text, '저장 버튼이 안 눌립니다');
  assert.deepStrictEqual(rec.files, { screenshot: PNG.length, log: Buffer.byteLength(fs.readFileSync(path.join(dir, 'log.txt'))) });
  assert.ok(rec.size > PNG.length);
  assert.ok(!fs.readdirSync(f.reports).some((x) => x.startsWith('.tmp-')), 'no half report left');
  const logged = r.out.split('\n').filter((l) => l.startsWith('DRY: logger'));
  assert.deepStrictEqual(logged, [`DRY: logger -t wa-account report ${id} from hong.gil-dong@aps.example, ${rec.size} bytes`]);
  // A JPEG is kept as screenshot.jpg.
  const jpeg = await report(f, body({ screenshot: JPEG.toString('base64'), log: '' }), { from: '192.0.2.72' });
  assert.strictEqual(jpeg.code, 0, jpeg.err);
  const jdir = path.join(f.reports, objects(jpeg.out)[0].id);
  assert.deepStrictEqual(fs.readdirSync(jdir).sort(), ['report.json', 'screenshot.jpg']);
  assert.deepStrictEqual(fs.readFileSync(path.join(jdir, 'screenshot.jpg')), JPEG);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(jdir, 'report.json'), 'utf8')).files, { screenshot: JPEG.length });
  // Only the text is needed; screenshot and log are optional.
  const plain = await report(f, { token: good(), text: '  짧게  ' });
  assert.strictEqual(plain.code, 0, plain.err);
  assert.deepStrictEqual(fs.readdirSync(path.join(f.reports, objects(plain.out)[0].id)), ['report.json']);
  // Bad parts are refused with a reason.
  for (const [over, re] of [
    [{ text: '   ' }, /1~4000자/],
    [{ text: 'x'.repeat(4001) }, /1~4000자/],
    [{ screenshot: Buffer.from('GIF89a').toString('base64') }, /JPEG나 PNG가 아닙니다/],
    [{ screenshot: '***' }, /스크린샷을 읽지 못했습니다/],
    [{ info: [1] }, /기본 정보가 올바르지 않습니다/],
    [{ info: { a: 'x'.repeat(17000) } }, /기본 정보가 올바르지 않습니다/],
    [{ log: 'x'.repeat(1024 * 1024 + 1) }, /로그가 너무 큽니다/],
  ]) {
    const bad = await report(folder(), body(over));
    assert.strictEqual(bad.code, 1, JSON.stringify(over).slice(0, 60));
    assert.match(bad.err, re);
  }
  const notJson = await report(folder(), 'not json');
  assert.strictEqual(notJson.code, 1);
});

test('report: more than 5 MB is refused, and 5 an hour per person and 20 per address', async () => {
  const big = await report(folder(), body({ log: 'x'.repeat(5 * 1024 * 1024) }));
  assert.strictEqual(big.code, 1);
  assert.match(big.err, /신고가 너무 큽니다/);
  const f = folder();
  for (let i = 0; i < 5; i++) assert.strictEqual((await report(f, body())).code, 0, `report ${i + 1}`);
  const sixth = await report(f, body());
  assert.strictEqual(sixth.code, 1);
  assert.match(sixth.err, /신고가 너무 잦습니다/);
  // Another person from another address still may; an hour later the first one may again.
  assert.strictEqual((await report(f, body({ token: good({ sub: 'other-person' }) }), { from: '192.0.2.71' })).code, 0);
  assert.strictEqual((await report(f, body(), { env: { WA_ACCOUNT_NOW: String(NOW + 3600) } })).code, 0);
  // Per address: 20 an hour, whoever sends.
  const g = folder();
  for (let i = 0; i < 20; i++) assert.strictEqual((await report(g, body({ token: good({ sub: `p${i}` }) }), { from: '192.0.2.80' })).code, 0, `p${i}`);
  const many = await report(g, body({ token: good({ sub: 'p20' }) }), { from: '192.0.2.80' });
  assert.strictEqual(many.code, 1);
  assert.match(many.err, /신고가 너무 잦습니다/);
  assert.strictEqual(fs.readdirSync(g.reports).length, 20);
});

test('report: reports AI Flow relays (sub aiflow:...) share its address without its limit, each person still limited', async () => {
  const f = folder();
  const relay = '198.51.100.24';
  for (let i = 0; i < 21; i++) {
    const r = await report(f, body({ token: good({ sub: `aiflow:person-${i}` }) }), { from: relay });
    assert.strictEqual(r.code, 0, `aiflow:person-${i}: ${r.err}`);
  }
  // Ordinary senders from that address are counted as before (the relayed ones did not fill its quota either way).
  for (let i = 0; i < 20; i++) assert.strictEqual((await report(f, body({ token: good({ sub: `p${i}` }) }), { from: relay })).code, 0, `p${i}`);
  assert.match((await report(f, body({ token: good({ sub: 'p20' }) }), { from: relay })).err, /신고가 너무 잦습니다/);
  // One relayed person: 5 an hour, as anyone.
  for (let i = 0; i < 4; i++) assert.strictEqual((await report(f, body({ token: good({ sub: 'aiflow:person-0' }) }), { from: relay })).code, 0);
  assert.match((await report(f, body({ token: good({ sub: 'aiflow:person-0' }) }), { from: relay })).err, /신고가 너무 잦습니다/);
});

test('report: 20 a day per person, the reports\' folder size and the free space capped, the lock waited for', async () => {
  const f = folder();
  for (let h = 0; h < 4; h++) {
    for (let i = 0; i < 5; i++) {
      const r = await report(f, body({ screenshot: '', log: '' }), { env: { WA_ACCOUNT_NOW: String(NOW + h * 3600) } });
      assert.strictEqual(r.code, 0, `hour ${h} report ${i}: ${r.err}`);
    }
  }
  const day = await report(f, body(), { env: { WA_ACCOUNT_NOW: String(NOW + 4 * 3600) } });
  assert.strictEqual(day.code, 1);
  assert.match(day.err, /오늘은 신고를 더 보낼 수 없습니다/);
  assert.strictEqual((await report(f, body({ token: good({ exp: NOW + 2 * 86400 }) }), { env: { WA_ACCOUNT_NOW: String(NOW + 86400) } })).code, 0);
  // The folder: at most so many bytes in all, and so much free space left on its filesystem.
  const g = folder();
  assert.strictEqual((await report(g, body())).code, 0);
  const full = await report(g, body({ token: good({ sub: 'other' }) }), { env: { WA_ACCOUNT_REPORT_MAX_TOTAL: '4200' } });
  assert.strictEqual(full.code, 1);
  assert.match(full.err, /신고를 더 둘 곳이 없습니다/);
  const disk = await report(g, body({ token: good({ sub: 'other' }) }), { env: { WA_ACCOUNT_REPORT_MIN_FREE: String(1024 ** 5) } });
  assert.strictEqual(disk.code, 1);
  assert.match(disk.err, /서버 디스크가 부족해/);
  assert.strictEqual(fs.readdirSync(g.reports).filter((x) => !x.startsWith('.')).length, 1, 'nothing else kept');
  // Another wa-account run holding the lock: waited for (here 2 s), and refused only past the wait.
  const lock = path.join(g.dir, 'state', '.lock');
  // -> a promise of its end, once it holds the lock (flock runs sleep in its place: exec, one process to kill)
  const hold = (s) => new Promise((resolve) => {
    const p = spawn('flock', ['--no-fork', lock, 'sleep', String(s)]);
    const done = new Promise((end) => p.on('close', end));
    setTimeout(() => resolve({ p, done }), 300);
  });
  let holder = await hold(2);
  const t0 = Date.now();
  const waited = await report(g, body({ token: good({ sub: 'third' }) }));
  assert.strictEqual(waited.code, 0, waited.err);
  assert.ok(Date.now() - t0 >= 1500, 'it waited for the lock');
  await holder.done;
  holder = await hold(4);
  const late = await report(g, body({ token: good({ sub: 'fourth' }) }), { env: { WA_ACCOUNT_REPORT_LOCK_SECONDS: '1' } });
  assert.strictEqual(late.code, 1);
  assert.match(late.err, /다른 wa-account 작업이 끝나지 않았습니다/);
  holder.p.kill();
  await holder.done;
});

test('the team: reports newest first, report-ack once, report-file in base64, ids checked', async () => {
  const f = folder();
  const ids = [];
  for (const [i, at] of [[0, NOW - 7200], [1, NOW], [2, NOW - 3600]]) {
    const r = await report(f, body({ token: good({ sub: `s${i}`, iat: at }), text: `신고 ${i}` }), { env: { WA_ACCOUNT_NOW: String(at) } });
    assert.strictEqual(r.code, 0, r.err);
    ids.push(objects(r.out)[0].id);
  }
  const admin = { SUDO_USER: 'teamlead' };
  const list = await wa(f, ['reports'], '', admin);
  assert.strictEqual(list.code, 0, list.err);
  const rows = objects(list.out);
  assert.deepStrictEqual(rows.map((x) => x.id), [ids[1], ids[2], ids[0]]);
  assert.deepStrictEqual(Object.keys(rows[0]).sort(), ['at', 'from', 'id', 'info', 'log', 'name', 'screenshot', 'size', 'text', 'username']);
  assert.strictEqual(rows[0].screenshot, true);
  assert.ok(!list.out.includes(SUB) && !/token/.test(list.out), 'no subject or token in the list');
  const ack = await wa(f, ['report-ack', ids[2]], '', admin);
  assert.strictEqual(ack.code, 0, ack.err);
  assert.match(ack.out, new RegExp(`^acked ${ids[2]}$`, 'm'));
  assert.match(ack.out, new RegExp(`DRY: logger -t wa-account teamlead report-ack ${ids[2]}`));
  const json = path.join(f.reports, ids[2], 'report.json');
  assert.strictEqual(fs.statSync(json).mode & 0o777, 0o640);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(json, 'utf8')).acked, { by: 'teamlead', at: NOW });
  // A second 확인함 keeps the first.
  await wa(f, ['report-ack', ids[2]], '', { SUDO_USER: 'other', WA_ACCOUNT_NOW: String(NOW + 5) });
  assert.deepStrictEqual(objects((await wa(f, ['reports'], '', admin)).out).find((x) => x.id === ids[2]).acked, { by: 'teamlead', at: NOW });
  const shot = await wa(f, ['report-file', ids[0], 'screenshot'], '', admin);
  assert.strictEqual(shot.code, 0, shot.err);
  assert.deepStrictEqual(Buffer.from(shot.out.trim(), 'base64'), PNG);
  const log = await wa(f, ['report-file', ids[0], 'log'], '', admin);
  assert.strictEqual(Buffer.from(log.out.trim(), 'base64').toString(), 'started\nfailed');
  for (const args of [['report-ack', '../etc'], ['report-ack', 'R-2027011-abcdef'], ['report-file', ids[0], 'report'], ['report-file', 'R-20270115-zzzzzz', 'log']]) {
    const r = await wa(f, args, '', admin);
    assert.notStrictEqual(r.code, 0, args.join(' '));
  }
  const gone = await wa(f, ['report-ack', 'R-20270115-000000'], '', admin);
  assert.strictEqual(gone.code, 1);
  assert.match(gone.err, /신고를 찾을 수 없습니다/);
});

test('sweep removes reports older than 90 days, keeps younger ones, also without the 24 h records folder', async () => {
  const f = folder();
  const day = 86400;
  const make = async (age) => objects((await report(f, body({ token: good({ sub: `a${age}`, iat: NOW - age * day, exp: NOW - (age - 1) * day }) }),
    { env: { WA_ACCOUNT_NOW: String(NOW - age * day) } })).out)[0].id;
  const old = await make(91);
  const kept = await make(89);
  // A report.json that does not read falls back to the day in its id.
  const broken = 'R-20260101-abcdef';
  fs.mkdirSync(path.join(f.reports, broken));
  fs.writeFileSync(path.join(f.reports, broken, 'report.json'), 'not json');
  fs.rmSync(path.join(f.dir, 'state'), { recursive: true });
  const r = await wa(f, ['sweep'], '', { WA_ACCOUNT_STATE_DIR: path.join(f.dir, 'state') });
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(fs.readdirSync(f.reports).sort(), [kept]);
  assert.match(r.out, new RegExp(`DRY: logger -t wa-account report ${old} purged`));
  assert.match(r.out, new RegExp(`DRY: logger -t wa-account report ${broken} purged`));
});

test('the server scrubs secrets from a log by each rule, and leaves ordinary words', async () => {
  const f = folder();
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nAAAA\n-----END OPENSSH PRIVATE KEY-----';
  const cases = [
    ['Authorization: Bearer abcdefgh123', 'Authorization: Bearer [가림]'],
    ['authorization=Basic dXNlcjpwYXNz', 'authorization=Basic [가림]'],
    ['Authorization: token1234567', 'Authorization: [가림]'],
    ['GET /cb?code=abcdef123456&state=zyxwvu987654 HTTP', 'GET /cb?code=[가림]&state=[가림] HTTP'],
    ['{"access_token": "abc def", "x": 1}', '{"access_token": "[가림]", "x": 1}'],
    ['client_secret=s3cr3t', 'client_secret=[가림]'],
    ['PASSWORD: hunter22', 'PASSWORD: [가림]'],
    ['api-key=XYZ', 'api-key=[가림]'],
    ['Cookie: a=1; b=2', 'Cookie: [가림]'],
    ['set-cookie: sid=abc; Path=/', 'set-cookie: [가림]'],
    ['reportToken: v1.aaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'reportToken: [가림]'],
    ['sent v1.aaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'sent [가림]'],
    ['jwt eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln end', 'jwt [가림] end'],
    ['glpat-abcdefghij12345 ghp_abcdefghijklmnopqrstuv1234 sk-abcdefghijklmnopqrstuvwx', '[가림] [가림] [가림]'],
    [`before\n${pem}\nafter`, 'before\n[가림: 개인키]\nafter'],
    ['verifier=pkce_abc code_verifier=pkce_abc', 'verifier=[가림] code_verifier=[가림]'],
    // ordinary words stay
    ['ssh exited with code: 255, state: ok', 'ssh exited with code: 255, state: ok'],
    ['단계 3/8 · 설치 중', '단계 3/8 · 설치 중'],
  ];
  const text = cases.map(([a]) => a).join('\n');
  const r = await report(f, body({ log: text }));
  assert.strictEqual(r.code, 0, r.err);
  const kept = fs.readFileSync(path.join(f.reports, objects(r.out)[0].id, 'log.txt'), 'utf8');
  assert.deepStrictEqual(kept.split('\n'), cases.map(([, b]) => b).join('\n').split('\n'));
});

// The PC shows the person what it will send (its scrub); the server keeps what its own scrub leaves. The two run
// the same rules, so both give the same output for the same input, ordinary log lines and hostile ones alike.
test('the server\'s scrub and the PC\'s give the same output', () => {
  const R = require('../lib/report');
  const { MORE, HOSTILE } = require('./report-scrub-cases');
  const src = fs.readFileSync(path.join(server, 'wa-account'), 'utf8');
  const block = src.slice(src.indexOf('# --- scrub begin'), src.indexOf('# --- scrub end'));
  assert.ok(block.length > 500, 'the scrub block is marked in wa-account');
  const inputs = [
    ...MORE.map(([a]) => a),
    'Authorization: Bearer abcdefgh123\nauthorization=Basic dXNlcjpwYXNz\nCookie: a=1; b=2\nset-cookie: sid=abc; Path=/',
    'GET /cb?code=abcdef123456&state=zyxwvu987654 HTTP\nexit code: 255, state: ok\nsession=abcdef ses=1',
    '{"access_token": "abc def", "x": 1} client_secret=s3cr3t PASSWORD: hunter22 api-key=XYZ',
    'jwt eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln end eyJonly',
    'glpat-abcdefghij12345 ghp_abcdefghijklmnopqrstuv1234 sk-abcdefghijklmnopqrstuvwx sk-short',
    `sent v1.${'a'.repeat(24)}.${'b'.repeat(43)} and v1.${'a'.repeat(24)}.${'b'.repeat(44)}`,
    'before\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3Bl\n-----END OPENSSH PRIVATE KEY-----\nafter\n-----BEGIN RSA PRIVATE KEY-----\nno end',
    'Token: a TOKEN=b token_type=Bearer x-api-key: 123 Key: "" passphrase=x credentials=c',
    '한글 비밀번호=1234 이름: 홍길동 · ssh://u:p@h/ ftp://a@b http://:x@y',
    ...HOSTILE.map((h) => h.slice(0, 20000)),
  ];
  const py = 'import json, re, sys\nns = {"re": re}\nexec(sys.argv[1], ns)\n'
    + 'sys.stdout.write(json.dumps([ns["scrub"](t) for t in json.load(sys.stdin)]))';
  const r = require('child_process').spawnSync('python3', ['-I', '-c', py, block], { input: JSON.stringify(inputs), maxBuffer: 64 << 20 });
  assert.strictEqual(r.status, 0, String(r.stderr));
  const got = JSON.parse(r.stdout);
  inputs.forEach((t, i) => assert.strictEqual(got[i], R.scrub(t), t.slice(0, 80)));
});
