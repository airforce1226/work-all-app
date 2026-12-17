'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const t = require('../lib/teamusage');
const { ControlChannel } = require('../lib/control');
const remote = require('../lib/remote');

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test('prices match by the longest prefix, dated and @ ids included; unknown models have none', () => {
  assert.deepStrictEqual(t.priceOf('claude-fable-5-1'), [10, 50, 0.25]);
  assert.deepStrictEqual(t.priceOf('claude-fable-5'), [10, 50, 1.00]);
  assert.deepStrictEqual(t.priceOf('claude-fable-5-20260301'), [10, 50, 1.00]);
  assert.deepStrictEqual(t.priceOf('claude-opus-5-5'), [4, 20, 0.20]);
  assert.deepStrictEqual(t.priceOf('claude-opus-5'), [5, 25, 0.50]);
  assert.deepStrictEqual(t.priceOf('claude-opus-4-5-20251101'), [5, 25, 0.50]);
  assert.deepStrictEqual(t.priceOf('claude-opus-4-6@20260101'), [5, 25, 0.50]);
  assert.deepStrictEqual(t.priceOf('claude-sonnet-4-6'), [3, 15, 0.30]);
  assert.deepStrictEqual(t.priceOf('claude-sonnet-5'), [2, 10, 0.20]);
  assert.deepStrictEqual(t.priceOf('claude-haiku-4-5-20251001'), [1, 5, 0.10]);
  assert.deepStrictEqual(t.priceOf('claude-haiku-5-5'), [0.10, 0.50, 0.01]);
  assert.deepStrictEqual(t.priceOf('claude-haiku-5-5@long'), [0.50, 2.50, 0.05]);
  assert.deepStrictEqual(t.priceOf('claude-haiku-5-5-20260601@long'), [0.50, 2.50, 0.05]);
  assert.deepStrictEqual(t.priceOf('claude-haiku-5-5@20260601@long'), [0.50, 2.50, 0.05], 'Vertex-style @date id');
  assert.deepStrictEqual(t.priceOf('claude-haiku-5-5@20260601'), [0.10, 0.50, 0.01]);
  assert.deepStrictEqual(t.priceOf('claude-opus-5-5@long'), [4, 20, 0.20], 'no long price: the base price');
  assert.strictEqual(t.priceOf('mystery@long'), null);
  assert.strictEqual(t.priceOf('claude-opus-4-1'), null);
  assert.strictEqual(t.priceOf('claude-opus-55'), null, 'a prefix must end at a separator');
  assert.strictEqual(t.priceOf('gpt-5'), null);
  assert.strictEqual(t.priceOf(undefined), null);
});

test('cost: input, output, cache read, and cache writes at 1.25x (5 minutes) and 2x (1 hour) input', () => {
  // opus-5-5: 4 / 20 / 0.20
  near(t.costOf('claude-opus-5-5', [1, 1e6, 0, 0, 0, 0]), 4);
  near(t.costOf('claude-opus-5-5', [1, 0, 1e6, 0, 0, 0]), 20);
  near(t.costOf('claude-opus-5-5', [1, 0, 0, 1e6, 0, 0]), 0.2);
  near(t.costOf('claude-opus-5-5', [1, 0, 0, 0, 1e6, 0]), 5);
  near(t.costOf('claude-opus-5-5', [1, 0, 0, 0, 0, 1e6]), 8);
  near(t.costOf('claude-haiku-4-5-20251001', [3, 2e6, 1e6, 1e6, 1e6, 1e6]), 2 + 5 + 0.1 + 1.25 + 2);
  // Haiku 5.5 long prompts: 0.50 in, 2.50 out, 0.05 cache read, writes 1.25x / 2x of 0.50.
  near(t.costOf('claude-haiku-5-5@long', [1, 1e6, 1e6, 1e6, 1e6, 1e6]), 0.5 + 2.5 + 0.05 + 0.625 + 1);
  near(t.costOf('claude-haiku-5-5', [1, 1e6, 1e6, 1e6, 1e6, 1e6]), 0.1 + 0.5 + 0.01 + 0.125 + 0.2);
  assert.strictEqual(t.costOf('mystery-model', [1, 1, 1, 1, 1, 1]), null);
});

// Hourly buckets around 2026-11-06 12:30 KST, and days.
const NOW = Date.parse('2026-11-06T03:30:00Z');
// Per account a..c on the Claude logins a@/b@/c@example.com (shared), in the v2 shape {ai: {login: {account: ...}}}.
const v1 = {
  version: 1, generated_at: NOW / 1000, tz: 'Asia/Seoul',
  hours: {
    '2026-10-30T12': { a: { '.claude': { 'claude-opus-5-5': [1, 1e6, 0, 0, 0, 0] } } }, // 7 days + : out of 7d
    '2026-10-30T13': { a: { '.claude': { 'claude-opus-5-5': [1, 1e6, 0, 0, 0, 0] } } }, // first hour of 7d
    '2026-11-05T23': { b: { '.claude': { 'claude-sonnet-4-6': [2, 0, 1e6, 0, 0, 0] } } }, // yesterday
    '2026-11-06T07': { a: { '.claude': { 'claude-opus-5-5': [1, 0, 0, 0, 0, 1e6] } } }, // today, not in 5h
    '2026-11-06T08': {
      a: { '.claude-2': { 'claude-opus-5-5': [1, 0, 0, 0, 1e6, 0] } },
      c: { '.claude': { 'mystery-model': [4, 9, 9, 9, 9, 9] } },
    },
    '2026-11-06T12': {
      b: {
        '.claude': { 'claude-opus-5-5': [3, 1e6, 0, 2e6, 0, 0] },
        '.claude-2': { 'claude-haiku-4-5-20251001': [1, 1e6, 0, 0, 0, 0] },
      },
    },
  },
  days: {
    '2026-09-01': { a: { '.claude': { 'claude-opus-5-5': [9, 9e6, 0, 0, 0, 0] } } }, // out of 30d
    '2026-10-08': { a: { '.claude': { 'claude-opus-5-5': [1, 1e6, 0, 0, 0, 0] } } }, // first of 30d
    '2026-11-05': { b: { '.claude': { 'claude-sonnet-4-6': [2, 0, 1e6, 0, 0, 0] } } },
    '2026-11-06': {
      a: { '.claude': { 'claude-opus-5-5': [1, 0, 0, 0, 0, 1e6] }, '.claude-2': { 'claude-opus-5-5': [1, 0, 0, 0, 1e6, 0] } },
      b: { '.claude': { 'claude-opus-5-5': [3, 1e6, 0, 2e6, 0, 0] }, '.claude-2': { 'claude-haiku-4-5-20251001': [1, 1e6, 0, 0, 0, 0] } },
      c: { '.claude': { 'mystery-model': [4, 9, 9, 9, 9, 9] } },
    },
  },
};

const login = (u) => `${u}@example.com`;
const wrapBuckets = (b) => Object.fromEntries(Object.entries(b).map(([k, users]) => [k,
  { claude: Object.fromEntries(Object.entries(users).map(([u, f]) => [login(u), { [u]: f }])) }]));
const shared = { version: 2, generated_at: v1.generated_at, tz: v1.tz, hours: wrapBuckets(v1.hours), days: wrapBuckets(v1.days) };
const data = t.merge(shared, null);
const L = (r) => r.login[0];

test('summarize Claude 최근 5시간: the last 5 hourly buckets, rows per login by cost with shares, accounts, folders and models', () => {
  const s = t.summarize(data, 'claude', '5h', NOW);
  assert.strictEqual(s.label, '최근 5시간');
  assert.strictEqual(s.metric, 'cost');
  assert.deepStrictEqual(s.rows.map(L), ['b', 'a', 'c']);
  const [b, a, c] = s.rows;
  near(a.cost, 5); // 1M 5m-write of opus-5-5
  near(b.cost, 4 + 0.4 + 1); // opus input + cache read, haiku input
  assert.strictEqual(c.cost, 0);
  assert.strictEqual(c.unpriced, 4);
  assert.deepStrictEqual([c.msgs, c.input, c.output, c.cacheRead, c.cacheWrite, c.tokens], [4, 9, 9, 9, 18, 45]);
  near(s.total.cost, 10.4);
  assert.deepStrictEqual(s.rows.map((r) => r.share), [100, 100, 100]);
  assert.deepStrictEqual([b.personal, b.users.map((u) => u.user)], [false, ['b']]);
  assert.deepStrictEqual(b.users[0].folders.map((f) => f.folder), ['.claude', '.claude-2']);
  assert.deepStrictEqual(b.users[0].folders[1].models.map((m) => [m.model, m.priced, m.msgs]), [['claude-haiku-4-5-20251001', true, 1]]);
  assert.strictEqual(c.users[0].folders[0].models[0].priced, false);
  assert.strictEqual(s.total.msgs, 9);
  assert.deepStrictEqual(t.summarize(data, 'codex', '5h', NOW).rows, [], 'no Codex in this data');
});

test('summarize 오늘 / 최근 7일 / 최근 30일 pick KST days; an unknown period or AI throws', () => {
  const by = (s, u) => s.rows.find((r) => L(r) === u);
  const today = t.summarize(data, 'claude', 'today', NOW);
  near(by(today, 'a').cost, 8 + 5);
  assert.ok(!by(today, 'b').users[0].folders.some((f) => f.models.some((m) => m.model === 'claude-sonnet-4-6')));
  const week = t.summarize(data, 'claude', '7d', NOW); // calendar days 10-31 .. 11-06 from days, not hours
  near(by(week, 'a').cost, 8 + 5);
  near(by(week, 'b').cost, 15 + 5.4);
  const month = t.summarize(data, 'claude', '30d', NOW);
  near(by(month, 'a').cost, 4 + 8 + 5);
  assert.strictEqual(by(month, 'a').msgs, 3);
  assert.throws(() => t.summarize(data, 'claude', '1y', NOW), /unknown period/);
  assert.throws(() => t.summarize(data, 'gemini', '5h', NOW), /unknown AI/);
  const empty = t.summarize(t.merge({ version: 2, hours: {}, days: {} }, null), 'claude', '5h', NOW);
  assert.deepStrictEqual([empty.rows, empty.total.cost], [[], 0]);
});

test('series: 30 KST days ending today, API-price USD per login, biggest first', () => {
  const { series } = t.summarize(data, 'claude', '5h', NOW);
  assert.strictEqual(series.days.length, 30);
  assert.deepStrictEqual([series.days[0], series.days[29]], ['2026-10-08', '2026-11-06']);
  assert.deepStrictEqual(series.keys, ['b@example.com', 'a@example.com', 'c@example.com']);
  near(series.values['a@example.com'][0], 4);
  near(series.values['a@example.com'][29], 13);
  near(series.values['b@example.com'][28], 15);
  assert.strictEqual(series.values['c@example.com'][29], 0);
  assert.strictEqual(t.dayKey(Date.parse('2026-11-05T15:00:00Z')), '2026-11-06', 'KST midnight');
  assert.strictEqual(t.hourKey(Date.parse('2026-11-05T14:59:59Z')), '2026-11-05T23');
});

test('summarize by tmux user: rows per server account with the logins it used, parts of each row, series per account', () => {
  // One shared Max login used by two accounts, and one account on two logins.
  const doc = { version: 2, generated_at: v1.generated_at, hours: {}, days: {
    '2026-11-06': { claude: {
      'max@example.com': {
        kim: { '.claude': { 'claude-opus-5-5': [3, 3e6, 0, 0, 0, 0] } }, // $12
        lee: { '.claude': { 'claude-opus-5-5': [1, 1e6, 0, 0, 0, 0] } }, // $4
      },
      'other@example.com': { lee: { '.claude-2': { 'claude-sonnet-5-5': [2, 2e6, 0, 0, 0, 0] } } }, // $4
    } },
  } };
  const d = t.merge(doc, null);
  const byLogin = t.summarize(d, 'claude', 'today', NOW, 'login');
  assert.strictEqual(byLogin.group, 'login');
  const max = byLogin.rows.find((r) => r.login === 'max@example.com');
  assert.deepStrictEqual(max.users.map((u) => u.user), ['kim', 'lee']);
  near(max.users[0].part, 75, 'kim used 75% of the Max login');
  assert.deepStrictEqual(max.users.map((u) => u.share), [75, 25]);
  near(max.users[0].folders[0].share, 75);
  near(byLogin.rows.find((r) => r.login === 'other@example.com').users[0].share, 100);
  const s = t.summarize(d, 'claude', 'today', NOW, 'user');
  assert.strictEqual(s.group, 'user');
  assert.deepStrictEqual(s.rows.map((r) => [r.user, r.msgs]), [['kim', 3], ['lee', 3]]);
  near(s.rows[0].cost, 12);
  near(s.rows[1].cost, 8);
  near(s.rows[0].share + s.rows[1].share, 100);
  const lee = s.rows[1];
  // $4 each: the tie goes to more requests.
  assert.deepStrictEqual(lee.logins.map((l) => [l.login, l.personal]), [['other@example.com', false], ['max@example.com', false]]);
  near(lee.logins[1].part, 50);
  near(lee.logins[1].share, 20);
  assert.deepStrictEqual(lee.logins[0].folders.map((f) => [f.folder, f.models.map((m) => m.model)]), [['.claude-2', ['claude-sonnet-5-5']]]);
  near(s.total.cost, byLogin.total.cost);
  assert.deepStrictEqual(s.series.keys, ['kim', 'lee']);
  near(s.series.values.lee[29], 8);
  assert.throws(() => t.summarize(d, 'claude', 'today', NOW, 'folder'), /unknown group/);
  assert.throws(() => t.summarize(d, 'claude', 'today', NOW, 'toString'), /unknown group/);
  // The own personal login shows under its account with its badge; unpriced rows split by requests.
  const mine = { version: 2, hours: {}, days: { '2026-11-06': { claude: { 'me@example.com': { lee: {
    '.claude-3': { 'mystery-model': [3, 1, 1, 1, 1, 1] }, '.claude-4': { 'mystery-model': [1, 1, 1, 1, 1, 1] } } } } } } };
  const own = t.summarize(t.merge(doc, mine), 'claude', 'today', NOW, 'user').rows.find((r) => r.user === 'lee');
  assert.deepStrictEqual(own.logins.find((l) => l.login === 'me@example.com').personal, true);
  const me = t.summarize(t.merge({ version: 2, hours: {}, days: {} }, mine), 'claude', 'today', NOW, 'login').rows[0];
  near(me.users[0].part, 100);
  const split = t.summarize(t.merge({ version: 2, hours: {}, days: {} }, { version: 2, hours: {}, days: { '2026-11-06': { claude: { 'x@example.com': {
    kim: { '.claude': { 'mystery-model': [3, 1, 1, 1, 1, 1] } }, lee: { '.claude': { 'mystery-model': [1, 1, 1, 1, 1, 1] } } } } } } }), 'claude', 'today', NOW).rows[0];
  assert.deepStrictEqual(split.users.map((u) => [u.user, u.part]), [['kim', 75], ['lee', 25]]);
  assert.deepStrictEqual(split.users.map((u) => u.share), [75, 25]);
});

test('personal logins from the own file join the shared ones; Codex rows go by tokens, without prices', () => {
  const mine = { version: 2, generated_at: v1.generated_at, hours: {}, days: {
    '2026-11-06': {
      claude: { 'me@example.com': { b: { '.claude-3': { 'claude-opus-5-5': [2, 1e6, 0, 0, 0, 0] } } } },
      codex: { 'me@chat.example': { b: { '.codex': { 'gpt-6.1-sol': [3, 100, 10, 900, 5, 0] } } }, 'API key': { b: { '.codex-2': { 'gpt-6.1-mini': [1, 2000, 0, 0, 0, 0] } } } },
    },
  } };
  const both = t.merge(shared, mine);
  assert.deepStrictEqual(both.personal.sort(), ['claude\tme@example.com', 'codex\tAPI key', 'codex\tme@chat.example']);
  const cl = t.summarize(both, 'claude', 'today', NOW);
  const me = cl.rows.find((r) => r.login === 'me@example.com');
  assert.deepStrictEqual([me.personal, me.cost, cl.rows.find((r) => r.login === 'a@example.com').personal], [true, 4, false]);
  const cx = t.summarize(both, 'codex', 'today', NOW);
  assert.strictEqual(cx.metric, 'tokens');
  assert.deepStrictEqual(cx.rows.map((r) => [r.login, r.tokens, r.cost, r.unpriced, r.personal]), [['API key', 2000, 0, 1, true], ['me@chat.example', 1015, 0, 3, true]]);
  assert.deepStrictEqual(cx.rows.map((r) => r.share), [100, 100]);
  assert.strictEqual(cx.rows[1].users[0].folders[0].models[0].priced, false);
  assert.deepStrictEqual(cx.series.keys, ['API key', 'me@chat.example']);
  assert.strictEqual(cx.series.values['me@chat.example'][29], 1015);
  // Codex models are never priced (no invented OpenAI prices).
  assert.strictEqual(t.priceOf('gpt-6.1-sol'), null);
});

test('parse: not installed, outdated v1, unreadable, too large, both blocks, and broken output; generatedAt', () => {
  const block = (tag, doc) => `WA_${tag}_BEGIN\r\n${zlib.gzipSync(JSON.stringify(doc)).toString('base64').replace(/(.{76})/g, '$1\n')}\r\nWA_${tag}_END\r\n`;
  assert.deepStrictEqual(t.parse('WA_TEAM_USAGE=none\nWA_MY_USAGE=none\n'), { installed: false });
  assert.deepStrictEqual(t.parse(block('TEAM_USAGE', v1) + 'WA_MY_USAGE=none\n'), { installed: true, outdated: true });
  assert.throws(() => t.parse('WA_TEAM_USAGE=toolarge\n'), /8MB보다 커서/);
  assert.strictEqual(t.generatedAt(data), NOW);
  for (const bad of [undefined, null, 'x', NaN, Infinity, -5, 0]) assert.strictEqual(t.generatedAt({ generated_at: bad }), null, String(bad));
  assert.throws(() => t.parse('WA_TEAM_USAGE=unreadable\n'), /읽을 수 없습니다/);
  assert.deepStrictEqual(t.parse(`noise\r\n${block('TEAM_USAGE', shared)}WA_MY_USAGE=none\n`), { installed: true, data, mine: 'none' });
  const mine = { version: 2, hours: {}, days: { '2026-11-06': { codex: { 'me@chat.example': { u: { '.codex': { m: [1, 1, 1, 1, 1, 0] } } } } } } };
  const r = t.parse(block('TEAM_USAGE', shared) + block('MY_USAGE', mine));
  assert.deepStrictEqual([r.data.personal, r.mine], [['codex\tme@chat.example'], 'ok']);
  // An own file that cannot be used is dropped (the shared part still shows) and reported as 'error'.
  for (const own of ['WA_MY_USAGE_BEGIN\nnot-gzip\nWA_MY_USAGE_END\n', 'WA_MY_USAGE=unreadable\n', 'WA_MY_USAGE=toolarge\n',
    block('MY_USAGE', { version: 1, hours: {}, days: {} }), 'no own block at all\n']) {
    assert.deepStrictEqual(t.parse(block('TEAM_USAGE', shared) + own), { installed: true, data, mine: 'error' }, own.slice(0, 30));
  }
  assert.throws(() => t.parse('nothing'), /읽지 못했습니다/);
  assert.throws(() => t.parse('WA_TEAM_USAGE_BEGIN\nnot-gzip\nWA_TEAM_USAGE_END\n'), /깨졌습니다/);
  assert.throws(() => t.parse(block('TEAM_USAGE', { version: 2 })), /형식/);
  assert.throws(() => t.parse(block('TEAM_USAGE', { version: 7, hours: {}, days: {} })), /형식/);
});

test('the script prints the shared file and the caller\'s own users/<account>.json over the control channel', async (tt) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-teamusage-'));
  tt.after(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  tt.after(() => ch.close());
  const dir = path.join(home, "it's wa-usage");
  fs.mkdirSync(path.join(dir, 'users'), { recursive: true });
  assert.deepStrictEqual(t.parse((await ch.run(t.script(dir))).out), { installed: false });
  // Big enough to arrive in many chunks.
  const big = { ...shared, hours: { ...shared.hours } };
  for (let i = 0; i < 4000; i++) big.hours[`2026-11-0${1 + (i % 5)}T${String(i % 24).padStart(2, '0')}x${i}`] = { claude: { 'u@example.com': { u: { '.claude': { m: [i, i, i, i, i, i] } } } } };
  fs.writeFileSync(path.join(dir, 'usage.json'), JSON.stringify(big));
  let r = await ch.run(t.script(dir), 20000);
  assert.strictEqual(r.code, 0);
  assert.deepStrictEqual(t.parse(r.out), { installed: true, data: t.merge(big, null), mine: 'none' });
  const me = require('os').userInfo().username;
  const mine = { version: 2, hours: {}, days: { '2026-11-06': { claude: { 'me@example.com': { [me]: { '.claude': { 'claude-opus-5-5': [1, 1, 1, 1, 1, 1] } } } } } } };
  fs.writeFileSync(path.join(dir, 'users', `${me}.json`), JSON.stringify(mine));
  fs.writeFileSync(path.join(dir, 'users', 'someone-else.json'), JSON.stringify({ version: 2, hours: {}, days: { x: { claude: { 'other@example.com': {} } } } }));
  r = await ch.run(t.script(dir), 20000);
  const got = t.parse(r.out).data;
  assert.deepStrictEqual(got.personal, ['claude\tme@example.com'], 'only the own file is read');
  assert.ok(!JSON.stringify(got).includes('other@example.com'));
  assert.match(t.SCRIPT, /\/var\/lib\/wa-usage\/usage\.json/);
  assert.match(t.SCRIPT, /\/var\/lib\/wa-usage\/users\/'"\$\(id -un\)"\.json/);
  // Over the size cap: refused before anything is sent.
  fs.writeFileSync(path.join(dir, 'usage.json'), Buffer.alloc(t.MAX_BYTES + 1, 32));
  const r2 = await ch.run(t.script(dir), 20000);
  assert.ok(r2.out.length < 300, r2.out.length);
  assert.throws(() => t.parse(r2.out), /커서 읽지 않았습니다/);
});
