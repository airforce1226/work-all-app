// lib/limits.js: fresh usage and reset coupons. The server script runs through test/fake-ssh against a fake
// Anthropic API on 127.0.0.1 (WA_LIMITS_TEST_API) and a fake codex app-server: no real service is asked and
// no real coupon is ever used.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const rmTree = require('./rmtree');
const limits = require('../lib/limits');
const remote = require('../lib/remote');

const TOKEN = 'sk-test-token-not-real';
const ORG = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const LATER = Date.now() + 3600e3;

// The script over fake-ssh's sh (like main.js runOn), async so the fake API in this process can answer.
function runOnFake(home, script, env = {}) {
  return new Promise((resolve, reject) => {
    const args = [...remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }), 'sh'];
    const p = spawn(path.join(__dirname, 'fake-ssh'), args, { env: { ...process.env, WA_TEST_HOME: home, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => p.kill(), 60000);
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', reject);
    p.on('close', () => { clearTimeout(timer); resolve(out); });
    p.stdin.end(script);
  });
}

// A codex stand-in: newline-delimited JSON-RPC like `codex app-server --listen stdio://`. It records what it
// was asked (and CODEX_HOME) in $HOME/codex-calls.jsonl.
const FAKE_CODEX = `#!/usr/bin/env python3
import json, os, sys
log = open(os.path.join(os.environ['HOME'], 'codex-calls.jsonl'), 'a')
log.write(json.dumps({'argv': sys.argv[1:], 'codexHome': os.environ.get('CODEX_HOME')}) + '\\n'); log.flush()
def send(o):
    sys.stdout.write(json.dumps(o) + '\\n'); sys.stdout.flush()
send({'jsonrpc': '2.0', 'method': 'remoteControl/status/changed', 'params': {}})
mode = os.environ.get('FAKE_CODEX_MODE', '')
for line in sys.stdin:
    m = json.loads(line)
    log.write(json.dumps({'method': m.get('method'), 'params': m.get('params')}) + '\\n'); log.flush()
    if m.get('method', '').startswith('account/') and mode == 'die':
        sys.exit(1)  # the request was sent, no answer comes
    if m.get('method', '').startswith('account/') and mode == 'touch':
        open(os.path.join(os.environ.get('CODEX_HOME') or os.path.join(os.environ['HOME'], '.codex'), 'auth.json'), 'a').write(' ')
    if m.get('method') == 'initialize':
        send({'id': m['id'], 'result': {'userAgent': 'fake'}})
    elif m.get('method') == 'account/rateLimits/read':
        if os.environ.get('CODEX_HOME', '').endswith('.codex-2'):
            send({'id': m['id'], 'error': {'code': -32600, 'message': 'not logged in with ChatGPT'}})
            continue
        send({'id': m['id'], 'result': {'rateLimits': {'primary': {'usedPercent': 93, 'windowDurationMins': 10080, 'resetsAt': 1795875454}, 'secondary': None, 'planType': 'pro'},
              'rateLimitResetCredits': {'availableCount': 1, 'credits': [{'id': 'RateLimitResetCredit_abc123', 'resetType': 'codexRateLimits', 'status': 'available',
              'grantedAt': 1794523812, 'expiresAt': 1797115812, 'title': 'Full reset', 'description': 'One free reset.'}]}}})
    elif m.get('method') == 'account/rateLimitResetCredit/consume':
        send({'id': m['id'], 'result': {'outcome': 'reset'}})
`;

// A ChatGPT login of Codex: last refreshed `days` ago, its access token valid for `expH` more hours.
const jwt = (claims) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');
const codexAuth = (days, expH) => JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, last_refresh: new Date(Date.now() - days * 86400e3).toISOString().replace('Z', '123Z'),
  tokens: { access_token: jwt({ exp: Math.floor(Date.now() / 1000 + expH * 3600) }), refresh_token: 'rt-not-real', id_token: jwt({}), account_id: 'acct' } });

function makeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-limits-'));
  t.after(() => rmTree(home));
  const H = (...x) => path.join(home, ...x);
  for (const d of ['bin', '.claude', '.claude-2', '.claude-3', '.codex', '.codex-2']) fs.mkdirSync(H(d));
  fs.writeFileSync(H('bin', 'codex'), FAKE_CODEX, { mode: 0o755 });
  fs.writeFileSync(H('bin', 'claude'), '#!/bin/sh\necho "9.9.9 (Claude Code)"\n', { mode: 0o755 });
  const creds = (exp) => JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, refreshToken: 'sk-refresh-not-real', expiresAt: exp } });
  fs.writeFileSync(H('.claude', '.credentials.json'), creds(LATER));
  fs.writeFileSync(H('.claude-2', '.credentials.json'), creds(Date.now() - 1000)); // expired: never sent
  fs.writeFileSync(H('.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: ORG } })); // ~/.claude's
  for (const [d, days, expH] of [['.codex', 2, 190], ['.codex-2', 0, 240], ['.codex-3', 7.5, 60], ['.codex-4', 1, 0.5]]) {
    fs.mkdirSync(H(d), { recursive: true });
    fs.writeFileSync(H(d, 'auth.json'), codexAuth(days, expH));
  }
  return { home, H };
}

// The fake API: records each request; answers from `answer(req, body)` -> [status, json].
async function fakeApi(t, answer) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, beta: req.headers['anthropic-beta'], ua: req.headers['user-agent'], body: body ? JSON.parse(body) : null });
      const [status, json] = answer(req, body);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  return { url: `http://127.0.0.1:${srv.address().port}`, seen };
}

const USAGE = {
  five_hour: { utilization: 42, resets_at: '2026-11-25T10:00:00+00:00' },
  seven_day: { utilization: 11, resets_at: '2026-11-29T20:00:00+00:00' },
  seven_day_opus: null,
  limits: [{ kind: 'weekly_scoped', percent: 3, resets_at: '2026-11-29T20:00:00+00:00', scope: { model: { display_name: 'Fable' } } }],
  spend: { secret: 'not kept' },
  cedar_ember: {
    eligible: true, ineligible_reason: null, at_limit: false, cooldown_until: null, event_props: { tier: 'x' },
    grants: [
      { id: 'full-reset-2611', label: 'One full limit reset', resets_total: 1, resets_left: 1, ends_at: '2026-12-10T22:00:00+00:00', paused: false, usable_now: true, use_requires_limit: false },
      { id: 'launch-2610-fable', label: 'One Fable reset', resets_total: 2, resets_left: 2, ends_at: null, paused: false, usable_now: false, use_requires_limit: true },
      { id: 'paused-one', label: 'Paused', resets_total: 1, resets_left: 1, paused: true, usable_now: false },
      { id: 'used-up', label: 'Used', resets_total: 1, resets_left: 0, usable_now: false },
      { id: 'Bad Id!', label: 'Malformed', resets_total: 1, resets_left: 1, usable_now: true },
    ],
  },
};

test('scripts take only valid folders and coupon ids, quoted, and never a token', () => {
  const s = limits.readScript([{ kind: 'claude', dir: '' }, { kind: 'claude', dir: '.claude' }, { kind: 'codex', dir: '.codex-2' }]);
  assert.match(s, /python3 - 'read' 'claude:\.claude' 'codex:\.codex-2' <<'WA_PY'\n/);
  assert.match(s, /^\(export PATH=/);
  assert.throws(() => limits.readScript([{ kind: 'claude', dir: '../x' }]), /folder/);
  assert.throws(() => limits.readScript([{ kind: 'shell', dir: '' }]), /unknown agent/);
  assert.match(limits.claimScript('claude', '.claude-2', 'full-reset-2611', 'req-1'), /python3 - 'claim' 'claude' '\.claude-2' 'full-reset-2611' 'req-1' <<'WA_PY'/);
  assert.match(limits.claimScript('codex', '', null, 'req-2'), /'claim' 'codex' '\.codex' '-' 'req-2'/);
  assert.throws(() => limits.claimScript('claude', '', "x'; rm -rf ~", 'r'), /coupon id/);
  assert.throws(() => limits.claimScript('claude', '', null, 'r'), /coupon id/);
  assert.throws(() => limits.claimScript('claude', '', 'ok', 'bad id'), /request id/);
});

test('parseRead turns the answers into card numbers and coupons', () => {
  const at = 1795575535.4;
  const out = [
    `WA_LIVE\tclaude\t.claude\t${JSON.stringify({ state: 'ok', at, usage: USAGE })}`,
    `WA_LIVE\tclaude\t.claude-2\t${JSON.stringify({ state: 'expired' })}`,
    `WA_LIVE\tcodex\t.codex\t${JSON.stringify({ state: 'ok', at, rateLimits: { primary: { usedPercent: 93, windowDurationMins: 10080, resetsAt: 1795875454 }, planType: 'pro' }, resetCredits: { availableCount: 2, credits: null } })}`,
    `WA_LIVE\tcodex\t../x\t${JSON.stringify({ state: 'ok' })}`,
    'WA_LIVE\tclaude\t.claude-3\tnot json',
  ].join('\n');
  const r = limits.parseRead(out);
  assert.deepStrictEqual(Object.keys(r).sort(), ['claude\t.claude', 'claude\t.claude-2', 'codex\t.codex']);
  const c = r['claude\t.claude'];
  assert.deepStrictEqual(c.data.fiveHour, { used: 42, resetsAt: Date.parse('2026-11-25T10:00:00Z'), windowMinutes: 300 });
  assert.strictEqual(c.data.weekly.used, 11);
  assert.deepStrictEqual(c.data.buckets, [{ label: 'Fable', used: 3, resetsAt: Date.parse('2026-11-29T20:00:00Z') }]);
  assert.strictEqual(c.data.at, at * 1000);
  assert.strictEqual(c.coupons.count, 3); // 1 + 2; the paused, used-up and malformed grants do not count
  assert.deepStrictEqual(c.coupons.items.map((x) => [x.id, x.usable, x.why]), [
    ['full-reset-2611', true, null], ['launch-2610-fable', false, '한도에 걸렸을 때만 쓸 수 있음'], ['paused-one', false, '일시 중지된 쿠폰']]);
  assert.strictEqual(r['claude\t.claude-2'].state, 'expired');
  assert.strictEqual(r['claude\t.claude-2'].data, null);
  assert.strictEqual(limits.liveNote(r['claude\t.claude-2'], 'claude'), '로그인 만료: 그 계정의 Claude를 한 번 실행하면 갱신됩니다');
  const x = r['codex\t.codex'];
  assert.deepStrictEqual(x.data, { primary: { used: 93, resetsAt: 1795875454000, windowMinutes: 10080 }, secondary: null, plan: 'pro', at: at * 1000 });
  assert.deepStrictEqual(x.coupons.items, [{ id: null, title: '사용량 초기화', note: null, left: 2, total: null, endsAt: null, usable: true, why: null, paused: false }]);
  assert.strictEqual(limits.claudeCoupons(null), null);
  assert.strictEqual(limits.claudeCoupons({ eligible: false, ineligible_reason: 'surface', grants: [] }).count, 0);
  assert.strictEqual(limits.claudeCoupons({ cooldown_until: new Date(LATER).toISOString(), grants: [{ id: 'a', resets_left: 1, usable_now: true }] }).items[0].why, '대기 시간 중');
  const cx = limits.codexCoupons({ availableCount: 1, credits: [{ id: 'C_1', status: 'available', expiresAt: 10 }, { id: 'C_2', status: 'redeemed' }, { id: 'C_3', status: 'redeeming' }] });
  assert.deepStrictEqual(cx.items.map((i) => [i.id, i.usable, i.why, i.endsAt]), [['C_1', true, null, 10000], ['C_3', false, '사용 처리 중', null]]);
});

test('pickData keeps the newer of the file numbers and the fresh read', () => {
  const file = { weekly: { used: 1 }, at: 2000 };
  const live = { data: { weekly: { used: 9 }, at: 3000 } };
  assert.strictEqual(limits.pickData(file, live), live.data);
  assert.strictEqual(limits.pickData({ ...file, at: 4000 }, live).weekly.used, 1);
  assert.strictEqual(limits.pickData(null, live), live.data);
  assert.strictEqual(limits.pickData(file, { state: 'error', data: null }), file);
  assert.strictEqual(limits.pickData(null, null), null);
});

test('parseClaim words every outcome', () => {
  const line = (kind, d) => `noise\nWA_CLAIM\t${kind}\t.x\t${JSON.stringify(d)}\n`;
  assert.deepStrictEqual(limits.parseClaim(line('claude', { result: 'reset', resetsLeft: 0 }), 'claude'),
    { result: 'reset', ok: true, message: '사용량을 초기화했습니다 (남은 쿠폰 0회)', resetsLeft: 0, cooldownUntil: null, authChanged: false });
  assert.strictEqual(limits.parseClaim(line('claude', { result: 'not_limited' }), 'claude').message, '지금은 한도에 걸려 있지 않아 쿠폰을 쓰지 않았습니다');
  assert.strictEqual(limits.parseClaim(line('claude', { result: 'cooldown', cooldownUntil: '2026-11-26T00:00:00Z' }), 'claude').cooldownUntil, Date.parse('2026-11-26T00:00:00Z'));
  assert.strictEqual(limits.parseClaim(line('claude', { result: 'expired' }), 'claude').message, '로그인 만료: 그 계정의 Claude를 한 번 실행하면 갱신됩니다');
  assert.strictEqual(limits.parseClaim(line('codex', { result: 'nothingToReset' }), 'codex').message, '초기화할 사용량이 없어 쿠폰을 쓰지 않았습니다');
  assert.strictEqual(limits.parseClaim(line('codex', { result: 'reset' }), 'codex').ok, true);
  assert.strictEqual(limits.parseClaim(line('claude', { result: 'error', http: 500 }), 'claude').message, '쿠폰을 쓰지 못했습니다 (HTTP 500)');
  assert.strictEqual(limits.parseClaim(line('codex', { result: 'reset' }), 'claude').result, 'noanswer'); // another kind's line
  assert.match(limits.parseClaim('', 'claude').message, /응답을 받지 못했습니다/);
  assert.match(limits.parseClaim('WA_LIVE_NOPYTHON\n', 'codex').message, /python3/);
});

test('the read asks the API with the folder token (none expired) and codex app-server per CODEX_HOME', async (t) => {
  const { home, H } = makeHome(t);
  const api = await fakeApi(t, (req) => (req.url === '/api/oauth/usage?cedar_ember=1&skip_spend=1' ? [200, USAGE] : [404, {}]));
  // A setup-token (the work server's shared login): never asked, many accounts would ask with the same token.
  fs.mkdirSync(H('.claude-4'));
  fs.writeFileSync(H('.claude-4', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-shared', refreshToken: null, expiresAt: null, scopes: ['user:inference'] } }));
  const out = await runOnFake(home, limits.readScript([{ kind: 'claude', dir: '' }, { kind: 'claude', dir: '.claude-2' }, { kind: 'claude', dir: '.claude-3' },
    { kind: 'claude', dir: '.claude-4' }, { kind: 'codex', dir: '' }, { kind: 'codex', dir: '.codex-2' }]), { WA_LIMITS_TEST_API: api.url });
  assert.ok(!out.includes(TOKEN) && !out.includes('sk-refresh'), 'no token in the output');
  assert.ok(!out.includes('not kept') && !out.includes('event_props'), 'only the needed parts are sent');
  assert.strictEqual(api.seen.length, 1, 'the expired folder and the one without a login ask nothing');
  assert.deepStrictEqual(api.seen[0], { method: 'GET', url: '/api/oauth/usage?cedar_ember=1&skip_spend=1', auth: `Bearer ${TOKEN}`, beta: 'oauth-2025-04-20',
    ua: 'claude-cli/9.9.9 (external, cli)', body: null });
  const r = limits.parseRead(out);
  assert.strictEqual(r['claude\t.claude'].state, 'ok');
  assert.strictEqual(r['claude\t.claude'].coupons.count, 3);
  assert.strictEqual(r['claude\t.claude-2'].state, 'expired');
  assert.strictEqual(r['claude\t.claude-3'].state, 'nologin');
  assert.strictEqual(r['claude\t.claude-4'].state, 'shared');
  assert.strictEqual(limits.liveNote(r['claude\t.claude-4'], 'claude'), null, 'no "log in again" on a shared login card');
  assert.strictEqual(r['codex\t.codex'].state, 'ok');
  assert.deepStrictEqual(r['codex\t.codex'].coupons.items.map((i) => [i.id, i.title, i.endsAt]), [['RateLimitResetCredit_abc123', 'Full reset', 1797115812000]]);
  assert.strictEqual(r['codex\t.codex'].data.primary.used, 93);
  assert.deepStrictEqual([r['codex\t.codex-2'].state, r['codex\t.codex-2'].error], ['error', 'not logged in with ChatGPT']);
  const calls = fs.readFileSync(H('codex-calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(calls.filter((c) => c.argv).map((c) => [c.argv.join(' '), c.codexHome]).sort(),
    [['app-server --listen stdio://', null], ['app-server --listen stdio://', H('.codex-2')]]);
  assert.ok(calls.some((c) => c.method === 'initialize' && c.params.clientInfo.name === 'work_all'));
  assert.ok(!calls.some((c) => c.method === 'account/rateLimitResetCredit/consume'), 'a read never uses a coupon');
});

test('a claim posts the grant to the folder login organization, and codex consumes with an idempotency key (fakes only)', async (t) => {
  const { home, H } = makeHome(t);
  let status = 200;
  const api = await fakeApi(t, (req) => (req.method === 'POST' && req.url === `/api/organizations/${ORG}/reset_rate_limits`
    ? [status, { result: 'reset', resets_left: 0, cleared: ['seven_day'], weekly_resets_at: null, cooldown_until: null }] : [404, {}]));
  const env = { WA_LIMITS_TEST_API: api.url };
  let r = limits.parseClaim(await runOnFake(home, limits.claimScript('claude', '', 'full-reset-2611', 'req-1'), env), 'claude');
  assert.deepStrictEqual([r.result, r.ok, r.resetsLeft], ['reset', true, 0]);
  assert.deepStrictEqual(api.seen.map((s) => [s.auth, s.body]), [[`Bearer ${TOKEN}`, { program: 'cedar_ember', grant_id: 'full-reset-2611', request_id: 'req-1' }]]);
  status = 429;
  r = limits.parseClaim(await runOnFake(home, limits.claimScript('claude', '', 'full-reset-2611', 'req-2'), env), 'claude');
  assert.strictEqual(r.result, 'rate_limited');
  status = 401;
  assert.strictEqual(limits.parseClaim(await runOnFake(home, limits.claimScript('claude', '', 'full-reset-2611', 'req-3'), env), 'claude').result, 'auth_error');
  // Expired token, no organization: nothing is sent.
  const before = api.seen.length;
  assert.strictEqual(limits.parseClaim(await runOnFake(home, limits.claimScript('claude', '.claude-2', 'a', 'req-4'), env), 'claude').result, 'expired');
  fs.writeFileSync(H('.claude-3', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, expiresAt: LATER } }));
  assert.strictEqual(limits.parseClaim(await runOnFake(home, limits.claimScript('claude', '.claude-3', 'a', 'req-5'), env), 'claude').result, 'noorg');
  assert.strictEqual(api.seen.length, before);

  const out = await runOnFake(home, limits.claimScript('codex', '.codex', 'RateLimitResetCredit_abc123', 'idem-1'), env);
  assert.ok(!out.includes(TOKEN));
  r = limits.parseClaim(out, 'codex');
  assert.deepStrictEqual([r.result, r.message], ['reset', '사용량을 초기화했습니다']);
  const calls = fs.readFileSync(H('codex-calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(calls.find((c) => c.method === 'account/rateLimitResetCredit/consume').params, { idempotencyKey: 'idem-1', creditId: 'RateLimitResetCredit_abc123' });
});

test('the API override is honoured only on 127.0.0.1', async (t) => {
  const { home } = makeHome(t);
  // Another host: the script keeps the real API, so this test only checks the guard in the source.
  assert.match(limits.PY, /\^http:\/\/127\\\.0\\\.0\\\.1:\\d\{1,5\}\$/);
  const out = await runOnFake(home, limits.readScript([{ kind: 'claude', dir: '.claude-3' }]), { WA_LIMITS_TEST_API: 'http://example.invalid:1' });
  assert.strictEqual(limits.parseRead(out)['claude\t.claude-3'].state, 'nologin');
});

test('codex is not started when its login is due a refresh, and a changed auth.json is reported', async (t) => {
  const { home, H } = makeHome(t);
  fs.mkdirSync(H('.codex-5'));
  fs.writeFileSync(H('.codex-5', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'not-a-jwt' } }));
  let r = limits.parseRead(await runOnFake(home, limits.readScript(['.codex-3', '.codex-4', '.codex-5'].map((dir) => ({ kind: 'codex', dir })))));
  assert.deepStrictEqual(['.codex-3', '.codex-4', '.codex-5'].map((d) => r[`codex\t${d}`].state), ['refresh', 'refresh', 'refresh']);
  assert.ok(!fs.existsSync(H('codex-calls.jsonl')), 'no app-server was started');
  assert.match(limits.parseClaim(await runOnFake(home, limits.claimScript('codex', '.codex-3', null, 'idem-x')), 'codex').message, /갱신할 때/);
  const before = fs.readFileSync(H('.codex', 'auth.json'), 'utf8');
  r = limits.parseRead(await runOnFake(home, limits.readScript([{ kind: 'codex', dir: '' }]), { FAKE_CODEX_MODE: 'touch' }));
  assert.deepStrictEqual([r['codex\t.codex'].state, r['codex\t.codex'].authChanged], ['ok', true]);
  assert.notStrictEqual(fs.readFileSync(H('.codex', 'auth.json'), 'utf8'), before);
  r = limits.parseRead(await runOnFake(home, limits.readScript([{ kind: 'codex', dir: '.codex-2' }])));
  assert.strictEqual(r['codex\t.codex-2'].authChanged, false);
});

test('a claim that may have reached the service is reported as unanswered, not as failed (fakes only)', async (t) => {
  const { home, H } = makeHome(t);
  let answer = [500, {}];
  const api = await fakeApi(t, () => answer);
  const env = { WA_LIMITS_TEST_API: api.url };
  const claim = async (e = env) => limits.parseClaim(await runOnFake(home, limits.claimScript('claude', '', 'full-reset-2611', 'req-9'), e), 'claude').result;
  assert.strictEqual(await claim(), 'noanswer'); // 5xx
  answer = [200, null];
  assert.strictEqual(await claim(), 'noanswer'); // 2xx without a body
  answer = [400, { error: 'bad' }];
  assert.strictEqual(await claim(), 'error'); // a plain refusal
  const closed = http.createServer();
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const port = closed.address().port;
  await new Promise((r) => closed.close(r));
  assert.strictEqual(await claim({ WA_LIMITS_TEST_API: `http://127.0.0.1:${port}` }), 'error'); // never connected
  // A token within a minute of its end is not sent.
  fs.writeFileSync(H('.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, expiresAt: Date.now() + 30000 } }));
  const n = api.seen.length;
  assert.strictEqual(await claim(), 'expired');
  assert.strictEqual(api.seen.length, n);
  // Codex: the app-server ends after the request was sent.
  const r = limits.parseClaim(await runOnFake(home, limits.claimScript('codex', '', 'RateLimitResetCredit_abc123', 'idem-2'), { FAKE_CODEX_MODE: 'die' }), 'codex');
  assert.strictEqual(r.result, 'noanswer');
  assert.match(r.message, /쓰였을 수도/);
});

test('storeLive keeps the read that started last and drops reads started before a coupon use', () => {
  const cache = new Map();
  const claims = new Map();
  const e = (n) => ({ 'claude\t.claude': { state: 'ok', coupons: { count: n } } });
  assert.deepStrictEqual([...limits.storeLive(cache, claims, 'main', e(2), 1000)], ['main\tclaude\t.claude']);
  claims.set('main\tclaude\t.claude', 2000);
  assert.strictEqual(limits.storeLive(cache, claims, 'main', e(1), 3000).size, 1); // the read after the coupon
  assert.strictEqual(limits.storeLive(cache, claims, 'main', e(2), 1500).size, 0); // a long read begun before it ends late
  assert.strictEqual(limits.storeLive(cache, new Map(), 'main', e(5), 2500).size, 0); // older than the cached one
  assert.deepStrictEqual(cache.get('main\tclaude\t.claude'), { state: 'ok', coupons: { count: 1 }, started: 3000 });
});

// A claude stand-in for the shared-login probe: prints recorded stream-json lines by the folder's fake-mode file
// (allowed, rejected, rejected-bare, garbage, timeout, slow) and logs each call to $HOME/claude-calls.jsonl.
// The real claude is never run.
const FAKE_CLAUDE = `#!/usr/bin/env python3
import json, os, sys, time
home = os.environ['HOME']
if '--version' in sys.argv:
    print('9.9.9 (Claude Code)')
    sys.exit(0)
cfg = os.environ.get('CLAUDE_CONFIG_DIR')
with open(os.path.join(home, 'claude-calls.jsonl'), 'a') as log:
    log.write(json.dumps({'argv': sys.argv[1:], 'configDir': cfg, 'cwd': os.getcwd(), 'stdin': os.path.realpath('/proc/self/fd/0'),
                          'env': sorted(k for k in os.environ if k.startswith(('CLAUDE', 'ANTHROPIC_')))}) + '\\n')
try:
    mode = open(os.path.join(cfg or os.path.join(home, '.claude'), 'fake-mode')).read().strip()
except FileNotFoundError:
    mode = 'allowed'
if mode == 'timeout':
    time.sleep(30)
if mode == 'slow':
    time.sleep(1)
    mode = 'allowed'
print(json.dumps({'type': 'system', 'subtype': 'init'}))
reset = int(time.time()) + 3600
if mode == 'garbage':
    print('not json {')
    print(json.dumps({'type': 'rate_limit_event', 'rate_limit_info': {'status': 'weird'}}))
    sys.exit(1)
if mode == 'allowed':
    info = {'status': 'allowed', 'resetsAt': reset, 'rateLimitType': 'seven_day', 'unifiedWindows': {
        'five_hour': {'utilization': 0.42, 'resetsAt': reset - 600, 'status': 'allowed'},
        'seven_day': {'utilization': 0.33, 'resetsAt': reset, 'status': 'allowed'}}}
elif mode == 'rejected-bare':
    info = {'status': 'rejected', 'resetsAt': reset, 'rateLimitType': 'five_hour'}
else:
    info = {'status': 'rejected', 'resetsAt': reset, 'rateLimitType': 'seven_day', 'overageStatus': 'rejected',
            'unifiedWindows': {'seven_day': {'utilization': 1, 'resetsAt': reset, 'status': 'rejected', 'surpassedThreshold': 1}}}
print(json.dumps({'type': 'rate_limit_event', 'rate_limit_info': info}))
if info['status'] == 'rejected':
    print(json.dumps({'type': 'assistant', 'error': 'rate_limit', 'message': {'content': [{'type': 'text', 'text': 'limit'}]}}))
print(json.dumps({'type': 'result', 'subtype': 'success'}))
`;
const SHARED = (tok) => JSON.stringify({ claudeAiOauth: { accessToken: tok, refreshToken: null, expiresAt: null, scopes: ['user:inference'] } });

// A home whose ~/.claude, ~/.claude-4 and ~/.claude-5 hold a shared login (setup-token), each answering as `modes` says.
function sharedHome(t, modes) {
  const { home, H } = makeHome(t);
  fs.writeFileSync(H('bin', 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  for (const [dir, mode] of Object.entries(modes)) {
    fs.mkdirSync(H(dir), { recursive: true });
    fs.writeFileSync(H(dir, '.credentials.json'), SHARED(`sk-ant-oat01-shared${dir}`));
    fs.writeFileSync(H(dir, 'fake-mode'), mode);
  }
  const calls = () => (fs.existsSync(H('claude-calls.jsonl')) ? fs.readFileSync(H('claude-calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { home, H, calls };
}

test('a shared login is probed with the claude CLI, cached for 10 minutes and, while refused, until it opens (fake claude)', async (t) => {
  const { home, H, calls } = sharedHome(t, { '.claude': 'rejected', '.claude-4': 'allowed', '.claude-5': 'garbage' });
  const env = { ANTHROPIC_API_KEY: 'sk-ant-api-not-real', CLAUDE_CODE_OAUTH_TOKEN: 'not-real' };
  const items = ['', '.claude-2', '.claude-3', '.claude-4', '.claude-5'].map((dir) => ({ kind: 'claude', dir }));
  const out = await runOnFake(home, limits.sharedScript([...items, { kind: 'codex', dir: '' }]), env);
  assert.ok(!out.includes('sk-ant-oat01') && !out.includes(TOKEN), 'no token in the output');
  assert.deepStrictEqual(out.trim().split('\n').map((l) => l.split('\t')[2]).sort(), ['.claude', '.claude-4', '.claude-5'], 'personal, expired and missing logins give no line');
  const c = calls();
  assert.strictEqual(c.length, 3);
  for (const x of c) {
    assert.deepStrictEqual(x.argv, ['-p', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config', '--tools', '', '--model', 'haiku',
      '--output-format', 'stream-json', '--verbose', '.']);
    assert.strictEqual(x.cwd, H('.cache', 'work-all'));
    assert.strictEqual(x.stdin, '/dev/null');
    assert.ok(!x.env.some((k) => k.startsWith('ANTHROPIC_') || k === 'CLAUDE_CODE_OAUTH_TOKEN'), `no other login reaches the CLI: ${x.env}`);
  }
  assert.deepStrictEqual(c.map((x) => x.configDir).sort(), [H('.claude-4'), H('.claude-5'), null].sort(), '~/.claude without CLAUDE_CONFIG_DIR');
  const r = limits.parseRead(out);
  const main = r['claude\t.claude'];
  assert.strictEqual(main.state, 'shared');
  assert.ok(main.limited && main.limited.resetsAt > Date.now() + 3500e3, 'refused until its resetsAt');
  assert.deepStrictEqual([main.data.weekly.used, main.data.weekly.resetsAt, main.data.fiveHour], [100, main.limited.resetsAt, null]);
  assert.strictEqual(limits.liveNote(main, 'claude'), null);
  const ok = r['claude\t.claude-4'];
  assert.deepStrictEqual([ok.state, ok.limited, Math.round(ok.data.fiveHour.used), Math.round(ok.data.weekly.used), ok.data.weekly.windowMinutes], ['shared', null, 42, 33, 10080]);
  assert.deepStrictEqual([r['claude\t.claude-5'].state, r['claude\t.claude-5'].data, r['claude\t.claude-5'].limited], ['shared', null, null], 'a failed probe: as before');
  assert.strictEqual(fs.statSync(H('.cache', 'work-all', 'shared-limit-claude-4.json')).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(H('.cache', 'work-all', 'shared-limit-claude-4.json'), 'utf8').includes('sk-ant'), 'no token in the cache');

  // Read again (the fresh read of the cards too): every folder from the cache, nothing probed.
  const again = limits.parseRead(await runOnFake(home, limits.readScript(items)));
  assert.strictEqual(calls().length, 3);
  assert.strictEqual(again['claude\t.claude-4'].data.weekly.used, ok.data.weekly.used);
  assert.ok(again['claude\t.claude'].limited);
  assert.strictEqual(again['claude\t.claude-2'].state, 'expired');

  // Ten minutes on (the allowed one) and past its resetsAt (the refused one): probed once more each.
  const cache = (dir) => H('.cache', 'work-all', `shared-limit-${dir.slice(1)}.json`);
  for (const dir of ['.claude', '.claude-4']) {
    const x = JSON.parse(fs.readFileSync(cache(dir), 'utf8'));
    fs.writeFileSync(cache(dir), JSON.stringify({ ...x, next: Date.now() / 1000 - 1 }));
  }
  fs.writeFileSync(H('.claude', 'fake-mode'), 'allowed');
  const later = limits.parseRead(await runOnFake(home, limits.sharedScript(items)));
  assert.strictEqual(calls().length, 5);
  assert.strictEqual(later['claude\t.claude'].limited, null, 'open again');
  // Another token in the folder (the server handed out another shared login): probed at once.
  fs.writeFileSync(H('.claude-5', '.credentials.json'), SHARED('sk-ant-oat01-another'));
  fs.writeFileSync(H('.claude-5', 'fake-mode'), 'rejected-bare');
  const other = limits.parseRead(await runOnFake(home, limits.sharedScript(items)))['claude\t.claude-5'];
  assert.strictEqual(calls().length, 6);
  assert.deepStrictEqual([other.data.fiveHour.used, other.data.weekly, other.data.fiveHour.resetsAt], [100, null, other.limited.resetsAt], 'a refused window without numbers is used up');
});

test('a hanging probe ends as a plain shared login, and two reads at once probe once (fake claude)', async (t) => {
  const { home, calls } = sharedHome(t, { '.claude-4': 'timeout', '.claude-5': 'slow' });
  const started = Date.now();
  const script = limits.sharedScript([{ kind: 'claude', dir: '.claude-4' }, { kind: 'claude', dir: '.claude-5' }]);
  const [a, b] = await Promise.all([runOnFake(home, script, { WA_LIMITS_TEST_PROBE_S: '2' }), runOnFake(home, script, { WA_LIMITS_TEST_PROBE_S: '2' })]);
  assert.ok(Date.now() - started < 20000, 'the hanging claude was not waited for');
  for (const out of [a, b]) {
    const r = limits.parseRead(out);
    assert.deepStrictEqual([r['claude\t.claude-4'].state, r['claude\t.claude-4'].data], ['shared', null]);
    assert.strictEqual(Math.round(r['claude\t.claude-5'].data.weekly.used), 33, 'the second read waits for the first one\'s probe');
  }
  assert.deepStrictEqual(calls().map((c) => path.basename(c.configDir)).sort(), ['.claude-4', '.claude-5'], 'one probe per folder');
});

test('sharedData: the probe in the card shape; nothing from an unknown answer', () => {
  assert.deepStrictEqual(limits.sharedData(null, 1), { data: null, limited: null });
  assert.deepStrictEqual(limits.sharedData({ status: 'weird' }, 1), { data: null, limited: null });
  assert.deepStrictEqual(limits.sharedData({ status: 'allowed_warning', windows: { seven_day: { utilization: 0.91, resetsAt: 1797339600 } } }, 5),
    { data: { fiveHour: null, weekly: { used: 91, resetsAt: 1797339600000, windowMinutes: 10080 }, buckets: [], at: 5, model: null }, limited: null });
  assert.deepStrictEqual(limits.sharedData({ status: 'rejected', resetsAt: null, type: 'overage', windows: {} }, 5), { data: null, limited: { resetsAt: null } });
});
