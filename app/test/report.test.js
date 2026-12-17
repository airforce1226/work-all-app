// lib/report.js (오류 신고, the PC side): the token store, the scrubber, the payload, the site's answers and the team's
// list; lib/accounts.js's report commands; lib/sitesso.js's call on the report routes.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require('../lib/report');
const accounts = require('../lib/accounts');
const sitesso = require('../lib/sitesso');
const { MORE, HOSTILE } = require('./report-scrub-cases');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wa-report-'));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const SIG = 'S'.repeat(43);
const tokenOf = (claims) => `v1.${b64(claims)}.${SIG}`;
const NOW = 1800000000;
const GOOD = tokenOf({ sub: 'abc123', username: 'hong.gildong@example.test', name: '홍길동', iat: NOW, exp: NOW + 180 * 86400 });

test('decodeToken reads the payload of a well-formed token only', () => {
  assert.deepStrictEqual(R.decodeToken(GOOD), { sub: 'abc123', username: 'hong.gildong@example.test', name: '홍길동', iat: NOW, exp: NOW + 180 * 86400 });
  for (const bad of ['', null, 42, 'v2.' + GOOD.slice(3), GOOD + 'x', GOOD.replace(SIG, 'S'.repeat(42)), `v1.${'A'.repeat(20)}.${SIG}`,
    tokenOf({ username: 'x', exp: NOW }), tokenOf({ sub: 'x' }), `v1.${b64([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])}.${SIG}`]) {
    assert.strictEqual(R.decodeToken(bad), null, String(bad).slice(0, 30));
  }
});

test('tokenUsable: not after exp, with a minute to spare', () => {
  assert.ok(R.tokenUsable(GOOD, NOW * 1000));
  const exp = NOW + 100;
  const t = tokenOf({ sub: 's', exp });
  assert.ok(R.tokenUsable(t, (exp - 61) * 1000));
  assert.ok(!R.tokenUsable(t, (exp - 59) * 1000));
  assert.ok(!R.tokenUsable(t, (exp + 1) * 1000));
});

test('the token store keeps one usable token, owner-only, and refuses anything else', () => {
  const d = tmp();
  try {
    assert.strictEqual(R.loadToken(d), null);
    assert.throws(() => R.saveToken(d, 'not a token'));
    assert.ok(!fs.existsSync(path.join(d, R.FILE)));
    const file = R.saveToken(d, GOOD);
    assert.strictEqual(file, path.join(d, R.FILE));
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepStrictEqual(R.loadToken(d, NOW * 1000), { token: GOOD, username: 'hong.gildong@example.test', name: '홍길동', exp: NOW + 180 * 86400 });
    assert.strictEqual(R.loadToken(d, (NOW + 181 * 86400) * 1000), null, 'expired: as if there were none');
    fs.writeFileSync(file, '{broken');
    assert.strictEqual(R.loadToken(d, NOW * 1000), null);
    R.saveToken(d, GOOD);
    R.clearToken(d);
    assert.strictEqual(R.loadToken(d, NOW * 1000), null);
    R.clearToken(d); // nothing there: fine
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('scrub hides credentials, cookies, the SSO login values, keys and tokens, and keeps the rest', () => {
  const cases = [
    ['Authorization: Bearer abcdefghijkl', 'Authorization: Bearer [가림]'],
    ['authorization=Basic dXNlcjpwYXNz', 'authorization=Basic [가림]'],
    ['got token bearer abcdefghijklmnop', 'got token bearer [가림]'],
    ['GET /callback?code=abc123&state=xyz987 200', 'GET /callback?code=[가림]&state=[가림] 200'],
    ['exit code: 255 state=ok', 'exit code: 255 state=ok'],
    ['{"password": "hunter2", "x": 1}', '{"password": "[가림]", "x": 1}'],
    ['passwd=s3cret pwd: p4ss', 'passwd=[가림] pwd: [가림]'],
    ['client_secret=abc access_token=def refresh_token=ghi id_token=jkl', 'client_secret=[가림] access_token=[가림] refresh_token=[가림] id_token=[가림]'],
    ['code_verifier=aaaa verifier: bbbb', 'code_verifier=[가림] verifier: [가림]'],
    ['api_key=1 api-key=2 apikey=3', 'api_key=[가림] api-key=[가림] apikey=[가림]'],
    ['Cookie: sid=1; theme=dark', 'Cookie: [가림]'],
    ['Set-Cookie: sid=1; Path=/', 'Set-Cookie: [가림]'],
    ['session=abcdef', 'session=[가림]'],
    ['jwt eyJhbGciOi.eyJzdWIiOiIx.c2ln here', 'jwt [가림] here'],
    ['push with glpat-abcdefghijklmnop ok', 'push with [가림] ok'],
    ['gh ghp_abcdefghijklmnopqrstuvwxyz0123', 'gh [가림]'],
    ['key sk-abcdefghijklmnopqrstuvwxyz', 'key [가림]'],
    [`saved ${GOOD} done`, 'saved [가림] done'],
    [`"reportToken":"${GOOD}"`, '"reportToken":"[가림]"'],
    ['2026-12-16T00:00:00Z [123] local setup: bootstrap error failed', '2026-12-16T00:00:00Z [123] local setup: bootstrap error failed'],
  ];
  for (const [input, want] of cases) assert.strictEqual(R.scrub(input), want, input);
  const key = 'before\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\nAAAA\n-----END OPENSSH PRIVATE KEY-----\nafter';
  assert.strictEqual(R.scrub(key), 'before\n[가림: 개인키]\nafter');
  assert.strictEqual(R.scrub('-----BEGIN RSA PRIVATE KEY-----\nMIIE\n(no end)'), '[가림: 개인키]', 'an unterminated block hides the rest');
  assert.strictEqual(R.scrub(null), '');
});

test('tail keeps the last bytes from a whole line; readAppLog adds the rolled-over log while app.log is short', () => {
  assert.strictEqual(R.tail('abc', 10), 'abc');
  assert.strictEqual(R.tail('line one\nline two\nline three\n', 15), 'line three\n');
  const d = tmp();
  try {
    assert.strictEqual(R.readAppLog(d), '');
    fs.writeFileSync(path.join(d, 'app.log.1'), 'old 1\nold 2\n');
    fs.writeFileSync(path.join(d, 'app.log'), 'new 1\n');
    assert.strictEqual(R.readAppLog(d), 'old 1\nold 2\nnew 1\n');
    fs.writeFileSync(path.join(d, 'app.log'), 'x'.repeat(50) + '\n' + 'y'.repeat(10) + '\n');
    assert.strictEqual(R.readAppLog(d, 20), 'y'.repeat(10) + '\n', 'a long app.log: its own end only');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('buildInfo keeps the known fields, one line each, and the local setup step and error', () => {
  const info = R.buildInfo({ build: '20261216120000', version: '0.1.1', edition: 'internal', mode: 'setup', route: 'local', os: 'Windows_NT 10.0.26100 x64',
    electron: '38.8.6', local: { step: 'bootstrap', needs: null, error: { code: 'failed', message: 'bad\nthing password=abc', detail: 'not sent' } }, extra: 'dropped' });
  assert.deepStrictEqual(info, { build: '20261216120000', version: '0.1.1', edition: 'internal', mode: 'setup', route: 'local', os: 'Windows_NT 10.0.26100 x64',
    electron: '38.8.6', local: { step: 'bootstrap', needs: '', error: { code: 'failed', message: 'bad thing password=[가림]' } } });
});

test('buildPayload: text required, what was kept only, log scrubbed again, 5 MB at most', () => {
  assert.throws(() => R.buildPayload({ text: '  ' }), /적어 주세요/);
  const shot = Buffer.from('\x89PNG\r\n\x1a\nxxxx', 'binary').toString('base64');
  const { body, size } = R.buildPayload({ text: ' 멈췄습니다 ', info: { build: '1' }, screenshot: shot, log: 'token=abc\nok' });
  assert.deepStrictEqual(body, { text: '멈췄습니다', info: { build: '1' }, screenshot: shot, log: 'token=[가림]\nok' }, 'no token in the body');
  assert.strictEqual(size, Buffer.byteLength(JSON.stringify(body)));
  const bare = R.buildPayload({ text: 'x', info: null, screenshot: '', log: '' }).body;
  assert.deepStrictEqual(Object.keys(bare), ['text']);
  assert.strictEqual(R.buildPayload({ text: 'y'.repeat(5000) }).body.text.length, R.MAX_TEXT);
  assert.throws(() => R.buildPayload({ text: 'x', screenshot: 'not base64!' }), /스크린샷/);
  assert.throws(() => R.buildPayload({ text: 'x', screenshot: Buffer.alloc(R.MAX_SHOT + 1).toString('base64') }), /스크린샷/);
  assert.throws(() => R.buildPayload({ text: 'x', info: { big: 'z'.repeat(20000) } }), /기본 정보/);
  // A screenshot near its limit and a full log still fit; the total is checked too.
  const near = R.buildPayload({ text: 'x', screenshot: Buffer.alloc(R.MAX_SHOT - 10).toString('base64'), log: 'l'.repeat(R.MAX_LOG * 2) });
  assert.ok(near.size <= R.MAX_REPORT);
  assert.strictEqual(near.body.log.length, R.MAX_LOG);
});

test('fitPayload: under 1 MB as kept, else a smaller screenshot and a shorter log, else too big', () => {
  const b64 = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(n)]).toString('base64');
  const log = Array.from({ length: 4000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
  // A usual report: as it is.
  const small = R.fitPayload({ text: 'x', info: { build: '1' }, shots: [b64(300000), b64(100000), b64(50000)], log });
  assert.strictEqual(small.step, 0);
  assert.strictEqual(small.body.screenshot, b64(300000));
  assert.strictEqual(small.body.log, log);
  // A large screenshot: the next one, with the log's last 100 KB.
  const big = R.fitPayload({ text: 'x', shots: [b64(900000), b64(500000), b64(100000)], log });
  assert.strictEqual(big.step, 1);
  assert.strictEqual(big.body.screenshot, b64(500000));
  assert.ok(Buffer.byteLength(big.body.log) <= 100000 && log.endsWith(big.body.log), 'the end of the same log');
  assert.ok(big.size <= R.FIT);
  const bigger = R.fitPayload({ text: 'x', shots: [b64(900000), b64(800000), b64(400000)], log });
  assert.strictEqual(bigger.step, 2);
  assert.ok(Buffer.byteLength(bigger.body.log) <= 30000);
  assert.throws(() => R.fitPayload({ text: 'x', shots: [b64(900000), b64(900000), b64(900000)] }), (e) => e.message === R.TOO_BIG);
  // Left out: none goes.
  assert.ok(!('screenshot' in R.fitPayload({ text: 'x', shots: [], log: '' }).body));
  assert.strictEqual(R.imageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.strictEqual(R.imageType(Buffer.from('\x89PNG\r\n\x1a\nxx', 'binary')), 'image/png');
  assert.strictEqual(R.imageType(Buffer.from('GIF89a')), '');
});

test('the site answers: a report number and a token, nothing else', () => {
  assert.strictEqual(R.checkReportAnswer({ id: 'R-20261216-0a1b2c' }), 'R-20261216-0a1b2c');
  for (const bad of [null, {}, { id: 'R-2026121-0a1b2c' }, { id: 'R-20261216-0A1B2C' }, { id: 'R-20261216-0a1b2c\n' }]) assert.throws(() => R.checkReportAnswer(bad));
  assert.strictEqual(R.checkTokenAnswer({ reportToken: GOOD, username: 'x' }), GOOD);
  for (const bad of [null, {}, { reportToken: 'v1.x.y' }]) assert.throws(() => R.checkTokenAnswer(bad));
});

test('the team\'s list: newest first, malformed lines left out, control characters out of one-line fields', () => {
  const lines = [
    JSON.stringify({ id: 'R-20261215-aaaaaa', at: 100, username: 'a', name: 'A', text: 'first\nline', info: { build: '1' }, screenshot: true, log: false, size: 10 }),
    'not json',
    JSON.stringify({ id: 'bad', at: 300 }),
    JSON.stringify({ id: 'R-20261216-bbbbbb', at: 200, username: 'b\u0007', name: 'B', text: 'second', screenshot: false, log: true, acked: { by: 'admin1', at: 250 } }),
  ].join('\n');
  const rows = R.parseReports(lines);
  assert.deepStrictEqual(rows.map((r) => r.id), ['R-20261216-bbbbbb', 'R-20261215-aaaaaa']);
  assert.strictEqual(rows[0].username, 'b');
  assert.deepStrictEqual(rows[0].acked, { by: 'admin1', at: 250 });
  assert.deepStrictEqual(rows[0].info, {});
  assert.strictEqual(rows[1].text, 'first\nline', 'the text keeps its lines');
  assert.strictEqual(rows[1].acked, null);
  assert.deepStrictEqual(R.parseReportsScript('WA_REP=no\n'), { admin: false });
  assert.deepStrictEqual(R.parseReportsScript('WA_REP=ok\n' + lines).reports.length, 2);
  assert.deepStrictEqual(R.parseReportsScript('sudo: a password is required\n'), { admin: true, reports: null });
  assert.match(R.REPORTS_SCRIPT, /grep -qw wa-admin/);
  assert.ok(!R.REPORTS_SCRIPT.includes('"') || R.REPORTS_SCRIPT.includes('"$r"'));
  assert.deepStrictEqual(R.parseFile('aGVsbG8=\n'), Buffer.from('hello'));
  assert.throws(() => R.parseFile(''));
  assert.throws(() => R.parseFile('wa-account: 없음'));
});

test('accounts.command takes the report verbs with a checked number and file only', () => {
  assert.strictEqual(accounts.command(['reports']), 'id -nG | grep -qw wa-admin && sudo -n /usr/local/sbin/wa-account reports');
  assert.strictEqual(accounts.command(['report-ack', 'R-20261216-abcdef']), 'sudo -n /usr/local/sbin/wa-account report-ack R-20261216-abcdef');
  assert.strictEqual(accounts.command(['report-file', 'R-20261216-abcdef', 'screenshot']), 'sudo -n /usr/local/sbin/wa-account report-file R-20261216-abcdef screenshot');
  for (const bad of [['reports', 'x'], ['report-ack'], ['report-ack', 'R-20261216-abcdef; rm -rf /'], ['report-ack', 'R-20261216-abcdef', 'force'],
    ['report-file', 'R-20261216-abcdef'], ['report-file', 'R-20261216-abcdef', 'report.json'], ['report-file', '../x', 'log']]) {
    assert.throws(() => accounts.command(bad), undefined, bad.join(' '));
  }
});

test('sitesso.call posts to the report routes and passes an error\'s code on', async () => {
  const calls = [];
  const fake = (status, obj) => async (url, init) => { calls.push({ url, body: JSON.parse(init.body), headers: init.headers }); return { status, text: async () => (typeof obj === 'string' ? obj : JSON.stringify(obj)) }; };
  const id = await sitesso.call('https://site.example.test/', { text: 'x' }, { fetch: fake(200, { id: 'R-20261216-abcdef' }), route: '/site/report',
    headers: { [R.TOKEN_HEADER]: GOOD } });
  assert.deepStrictEqual(id, { id: 'R-20261216-abcdef' });
  assert.strictEqual(calls[0].url, 'https://site.example.test/site/report');
  assert.deepStrictEqual(calls[0].headers, { 'X-Report-Token': GOOD, 'Content-Type': 'application/json' });
  // A proxy's own 413 (an HTML page) comes with its status, for the caller to explain.
  await assert.rejects(sitesso.call('https://site.example.test', {}, { fetch: fake(413, '<html>413 Request Entity Too Large</html>'), route: '/site/report' }),
    (err) => err.status === 413 && /HTTP 413/.test(err.message));
  await assert.rejects(sitesso.call('https://site.example.test', {}, { fetch: fake(400, { error: '신고 권한을 확인하지 못했습니다', code: 'token' }), route: '/site/report' }),
    (err) => err.message === '신고 권한을 확인하지 못했습니다' && err.code === 'token');
  await assert.rejects(sitesso.call('https://site.example.test', {}, { fetch: fake(400, { error: 'x', code: 'NOT A CODE' }), route: '/site/report' }), (err) => err.code === undefined);
  await assert.rejects(sitesso.call('https://site.example.test', {}, { fetch: fake(413, { error: '요청이 너무 큽니다' }), route: '/site/report' }), /요청이 너무 큽니다/);
  await sitesso.call('https://site.example.test', { code: 'c' }, { fetch: fake(200, { reportToken: GOOD }), route: '/site/report-token' });
  assert.strictEqual(calls.at(-1).url, 'https://site.example.test/site/report-token');
  await sitesso.call('https://site.example.test', {}, { fetch: fake(200, { route: 'local' }) });
  assert.strictEqual(calls.at(-1).url, 'https://site.example.test/site/sso', 'the default route stays /site/sso');
});

test('scrub: camelCase and NAME_SECRET names, URL passwords and whole quoted values', () => {
  for (const [input, want] of MORE) assert.strictEqual(R.scrub(input), want, input);
});

test('scrub goes through 5 MB built to make a regex backtrack in under 2 s each', () => {
  for (const text of HOSTILE) {
    const t0 = Date.now();
    R.scrub(text);
    assert.ok(Date.now() - t0 < 2000, `${text.slice(0, 20)}…: ${Date.now() - t0} ms`);
  }
});

test('scrub is idempotent, so the log 보낼 내용 보기 shows is the log that goes', () => {
  const raw = `Authorization: Bearer abcdefghijkl\nCookie: a=1\n?code=x&state=y\ntoken=${GOOD}\n-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\nplain line`;
  const once = R.tail(R.scrub(raw));
  assert.strictEqual(R.scrub(once), once);
  assert.strictEqual(R.buildPayload({ text: 'x', log: once }).body.log, once);
});

test('a busy answer from the site is tried once more after a few seconds, nothing else is', async () => {
  const busy = () => Object.assign(new Error('지금 요청이 많습니다. 잠시 뒤 다시 하세요'), { status: 400 });
  const waits = [];
  const wait = async (ms) => { waits.push(ms); };
  let n = 0;
  assert.strictEqual(await R.retryBusy(async () => { if (++n === 1) throw busy(); return 'ok'; }, wait), 'ok');
  assert.deepStrictEqual(waits, [3000]);
  n = 0;
  await assert.rejects(R.retryBusy(async () => { n++; throw busy(); }, wait), (err) => R.isBusy(err));
  assert.strictEqual(n, 2);
  n = 0;
  await assert.rejects(R.retryBusy(async () => { n++; throw Object.assign(new Error('x'), { code: 'token' }); }, wait), /x/);
  assert.strictEqual(n, 1);
});

// AI Flow's relay (outside the company network): R.sendViaRelay.
const RELAY_ID = 'R-20261217-0a1b2c';
const relayFake = (answers) => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const a = answers[calls.length - 1];
    if (a instanceof Error) throw a;
    const [status, obj, type] = a;
    return { status, type: type || 'basic', text: async () => (typeof obj === 'string' ? obj : JSON.stringify(obj)) };
  };
  return { calls, fetch };
};
const BODY = { text: '멈췄습니다', info: { build: 'b' }, log: 'line' };

test('sendViaRelay posts the body unchanged to AI Flow with the Bearer credential and User-Agent: work-all', async () => {
  const { calls, fetch } = relayFake([[200, { id: RELAY_ID }]]);
  assert.strictEqual(await R.sendViaRelay([{ origin: 'https://ai.example.test/', token: 'tok-1' }], BODY, { fetch }), RELAY_ID);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'https://ai.example.test/api/v1/code-agents/work-all/report');
  assert.strictEqual(calls[0].init.method, 'POST');
  assert.deepStrictEqual(calls[0].init.headers, { Authorization: 'Bearer tok-1', 'Content-Type': 'application/json', 'User-Agent': 'work-all' });
  assert.deepStrictEqual(calls[0].body, BODY);
  assert.strictEqual(calls[0].init.body, JSON.stringify(BODY));
  assert.strictEqual(calls[0].init.redirect, 'manual');
  assert.ok(!Object.keys(calls[0].init.headers).some((h) => h.toLowerCase() === R.TOKEN_HEADER.toLowerCase()), 'no site report token goes to AI Flow');
  // An answer that is not a report id is not taken for one.
  await assert.rejects(R.sendViaRelay([{ origin: 'https://ai.example.test', token: 't' }], BODY, { fetch: relayFake([[200, { id: 'nope' }]]).fetch }), /이해하지 못했습니다/);
});

test('sendViaRelay: a 401 runs refused() and tries the next credential, a 403 tries the next one', async () => {
  let refused = 0;
  const list = [{ origin: 'https://ai.example.test', token: 'link', refused: () => { refused++; } }, { origin: 'https://ai.example.test', token: 'signin' }];
  let f = relayFake([[401, { detail: '로그인이 만료되었습니다' }], [200, { id: RELAY_ID }]]);
  assert.strictEqual(await R.sendViaRelay(list, BODY, { fetch: f.fetch }), RELAY_ID);
  assert.strictEqual(refused, 1);
  assert.deepStrictEqual(f.calls.map((c) => c.init.headers.Authorization), ['Bearer link', 'Bearer signin']);
  refused = 0;
  f = relayFake([[403, { detail: '허용되지 않은 자격 증명입니다' }], [200, { id: RELAY_ID }]]);
  assert.strictEqual(await R.sendViaRelay(list, BODY, { fetch: f.fetch }), RELAY_ID);
  assert.strictEqual(refused, 0, 'a 403 does not drop the credential');
  assert.strictEqual(f.calls.length, 2);
});

test('sendViaRelay: every credential refused -> the last refusal in AI Flow\'s words (detail), else RELAY_REFUSED', async () => {
  const one = [{ origin: 'https://ai.example.test', token: 't' }];
  await assert.rejects(R.sendViaRelay(one, BODY, { fetch: relayFake([[401, { detail: 'AI Flow 로그인이 만료되었습니다' }]]).fetch }),
    (err) => err.message === 'AI Flow 로그인이 만료되었습니다' && err.status === 401 && err.code === undefined);
  await assert.rejects(R.sendViaRelay(one, BODY, { fetch: relayFake([[403, 'error code: 1010']]).fetch }),
    (err) => err.message === R.RELAY_REFUSED && err.status === 403);
  const two = [...one, { origin: 'https://ai.example.test', token: 'u' }];
  const f = relayFake([[403, {}], [401, { detail: '두 번째도 거부' }]]);
  await assert.rejects(R.sendViaRelay(two, BODY, { fetch: f.fetch }), (err) => err.message === '두 번째도 거부' && err.status === 401);
  assert.strictEqual(f.calls.length, 2);
  // No usable credential (none, not https, no token): refused without a request.
  const none = relayFake([]);
  for (const list of [[], null, [{ origin: 'http://ai.example.test', token: 't' }], [{ origin: 'https://ai.example.test' }], [{ origin: 'https://ai.example.test/x', token: 't' }]]) {
    await assert.rejects(R.sendViaRelay(list, BODY, { fetch: none.fetch }), (err) => err.message === R.RELAY_REFUSED);
  }
  assert.strictEqual(none.calls.length, 0);
});

test('sendViaRelay: other failures stop at the first credential with the server\'s message', async () => {
  const list = [{ origin: 'https://ai.example.test', token: 'a' }, { origin: 'https://ai.example.test', token: 'b' }];
  const cases = [
    [[400, { error: '지금 요청이 많습니다. 잠시 뒤 다시 하세요' }], (err) => R.isBusy(err) && err.status === 400],
    [[429, { error: '한 시간에 5건까지 보낼 수 있습니다' }], (err) => err.message === '한 시간에 5건까지 보낼 수 있습니다' && err.status === 429],
    [[413, { detail: 'too big' }], (err) => err.message === R.TOO_BIG && err.status === 413],
    [[413, '<html>413</html>'], (err) => err.message === R.TOO_BIG && err.status === 413],
    [[503, { detail: '사내 서버에 연결하지 못했습니다' }], (err) => err.message === '사내 서버에 연결하지 못했습니다' && err.status === 503],
    [[502, '<html>bad gateway</html>'], (err) => /HTTP 502/.test(err.message) && err.status === 502],
    [[400, { error: 'x', code: 'token' }], (err) => err.message === 'x' && err.code === undefined],
  ];
  for (const [answer, check] of cases) {
    const f = relayFake([answer, [200, { id: RELAY_ID }]]);
    await assert.rejects(R.sendViaRelay(list, BODY, { fetch: f.fetch }), check, JSON.stringify(answer));
    assert.strictEqual(f.calls.length, 1, JSON.stringify(answer));
  }
});

test('sendViaRelay: no connection, no answer in time and a redirect each fail plainly', async () => {
  const list = [{ origin: 'https://ai.example.test', token: 'a' }, { origin: 'https://ai.example.test', token: 'b' }];
  let f = relayFake([new TypeError('fetch failed'), [200, { id: RELAY_ID }]]);
  await assert.rejects(R.sendViaRelay(list, BODY, { fetch: f.fetch }), (err) => err.message === R.RELAY_UNREACHABLE && /회사 네트워크나 인터넷/.test(err.message) && err.status === undefined);
  assert.strictEqual(f.calls.length, 1);
  for (const answer of [[302, ''], [0, '', 'opaqueredirect']]) {
    f = relayFake([answer, [200, { id: RELAY_ID }]]);
    await assert.rejects(R.sendViaRelay(list, BODY, { fetch: f.fetch }), /다른 주소로/);
    assert.strictEqual(f.calls.length, 1);
  }
  // A fetch that never ends (Electron's net.fetch may ignore the abort): the time limit ends it.
  let signal;
  const hang = (url, init) => { signal = init.signal; return new Promise(() => {}); };
  await assert.rejects(R.sendViaRelay(list, BODY, { fetch: hang, timeoutMs: 20 }), (err) => err.message === R.RELAY_NO_ANSWER);
  assert.ok(signal.aborted);
});
