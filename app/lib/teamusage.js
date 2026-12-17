// 도구 > 사용량 현황: Claude, Codex and other (omo's other providers) token usage per AI login (the Claude / ChatGPT account a config
// folder is logged in with) and server account, from the files the root timer wa-usage (server/wa-usage,
// installed by server/install-usage.sh) writes. Shared logins (named by the admin) are in usage.json, which
// every account reads; every other login is personal and is in users/<account>.json, which only that
// account can read. Cost is an estimate at API prices, only to compare: Claude's Max subscription is not
// priced per token, and Codex has no price table here (tokens only).
'use strict';

const DIR = '/var/lib/wa-usage';
const FILE = `${DIR}/usage.json`;
const MAX_BYTES = 8 << 20; // a bigger file is refused: the shared control channel must not stall on it
// omo responses go by model: Claude models to claude, OpenAI models to codex, the rest (Kimi, GLM ...) to other.
const AIS = { claude: 'Claude', codex: 'Codex', other: '기타' };

// One file gzip+base64 between WA_<tag>_BEGIN/END, or WA_<tag>=none|unreadable|toolarge.
const block = (tag, file) => `f=${file}
if [ ! -e "$f" ]; then echo WA_${tag}=none
elif [ ! -r "$f" ]; then echo WA_${tag}=unreadable
elif [ "$(wc -c <"$f")" -gt ${MAX_BYTES} ]; then echo WA_${tag}=toolarge
else echo WA_${tag}_BEGIN; head -c ${MAX_BYTES} <"$f" | gzip -c | base64; echo WA_${tag}_END; fi`;
const quote = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;

// The shared file and the caller's own users/<account>.json (missing: no personal usage). In a subshell:
// the control channel is one long-lived sh, which an exit would end.
const script = (dir = DIR) => `(${block('TEAM_USAGE', quote(`${dir}/usage.json`))}
${block('MY_USAGE', `${quote(`${dir}/users/`)}"$(id -un)".json`)})`;
const SCRIPT = script();

// One block: null (none), the parsed document, or an error.
function parseBlock(s, tag, name) {
  if (new RegExp(`^WA_${tag}=none\\r?$`, 'm').test(s)) return null;
  if (new RegExp(`^WA_${tag}=unreadable\\r?$`, 'm').test(s)) throw new Error(`${name}를 읽을 수 없습니다(권한 확인)`);
  if (new RegExp(`^WA_${tag}=toolarge\\r?$`, 'm').test(s)) {
    throw new Error(`${name}가 ${MAX_BYTES >> 20}MB보다 커서 읽지 않았습니다. 관리자가 서버의 wa-usage를 확인해야 합니다`);
  }
  const m = new RegExp(`^WA_${tag}_BEGIN\\r?\\n([\\s\\S]*?)^WA_${tag}_END\\r?$`, 'm').exec(s);
  if (!m) throw new Error('사용량 정보를 읽지 못했습니다');
  let data;
  try {
    data = JSON.parse(require('zlib').gunzipSync(Buffer.from(m[1].replace(/\s+/g, ''), 'base64')).toString('utf8'));
  } catch {
    throw new Error('사용량 파일이 깨졌습니다');
  }
  if (!data || !data.hours || typeof data.hours !== 'object' || !data.days || typeof data.days !== 'object') {
    throw new Error('사용량 파일 형식을 알 수 없습니다');
  }
  return data;
}

// { installed: false } | { installed: true, outdated: true } (a server still on the version-1 file) |
// { installed: true, data, mine } with data = both files merged, data.personal = the caller's personal
// logins, mine = 'ok' | 'none' (no personal usage) | 'error' (own file unreadable, too big or broken:
// the shared part still shows, the page says so).
function parse(out) {
  const s = String(out);
  const shared = parseBlock(s, 'TEAM_USAGE', FILE);
  if (!shared) return { installed: false };
  if (shared.version !== 2) {
    if (shared.version === 1) return { installed: true, outdated: true };
    throw new Error('사용량 파일 형식을 알 수 없습니다');
  }
  let mine = null;
  let state = 'none';
  try {
    mine = parseBlock(s, 'MY_USAGE', 'users/<계정>.json');
    if (mine) state = 'ok';
  } catch {
    state = 'error';
  }
  if (mine && mine.version !== 2) { mine = null; state = 'error'; }
  return { installed: true, data: merge(shared, mine), mine: state };
}

// {hours, days, generated_at, personal: [logins]}: the caller's personal logins added to the shared ones.
function merge(shared, mine) {
  const out = { generated_at: shared.generated_at, hours: {}, days: {}, personal: [] };
  const personal = new Set();
  for (const [doc, own] of [[shared, false], [mine, true]]) {
    if (!doc) continue;
    for (const kind of ['hours', 'days']) {
      for (const [k, ais] of Object.entries(doc[kind] || {})) {
        for (const [ai, logins] of Object.entries(ais || {})) {
          for (const [login, users] of Object.entries(logins || {})) {
            if (own) personal.add(`${ai}\t${login}`);
            for (const [user, folders] of Object.entries(users || {})) {
              for (const [folder, models] of Object.entries(folders || {})) {
                for (const [model, v] of Object.entries(models || {})) {
                  if (!Array.isArray(v) || v.length !== 6) continue;
                  const t = ((((((out[kind][k] ||= {})[ai] ||= {})[login] ||= {})[user] ||= {})[folder] ||= {})[model] ||= [0, 0, 0, 0, 0, 0]);
                  v.forEach((x, i) => { t[i] += Number(x) || 0; });
                }
              }
            }
          }
        }
      }
    }
  }
  out.personal = [...personal];
  return out;
}

// USD per 1M tokens: [input, output, cache read]. Cache writes: 5 minutes 1.25x input, 1 hour 2x input.
// Matched by prefix (longest first) so dated ids like claude-haiku-4-5-20251001 map. wa-usage records a
// Haiku 5.5 response whose prompt (input + cache read + cache writes) is over 100k tokens as
// '<model>@long': its long-context price is $0.50 in / $2.50 out; cache read is assumed at 0.1x that
// input ($0.05), cache writes scale from it like everywhere else.
const PRICES = {
  'claude-haiku-5-5@long': [0.50, 2.50, 0.05],
  'claude-fable-5-1': [10, 50, 0.25],
  'claude-fable-5': [10, 50, 1.00],
  'claude-opus-5-5': [4, 20, 0.20],
  'claude-opus-5': [5, 25, 0.50],
  'claude-opus-4-8': [5, 25, 0.50],
  'claude-opus-4-7': [5, 25, 0.50],
  'claude-opus-4-6': [5, 25, 0.50],
  'claude-opus-4-5': [5, 25, 0.50],
  'claude-sonnet-5-5': [2, 10, 0.20],
  'claude-sonnet-5': [2, 10, 0.20],
  'claude-sonnet-4-6': [3, 15, 0.30],
  'claude-sonnet-4-5': [3, 15, 0.30],
  'claude-haiku-5-5': [0.10, 0.50, 0.01],
  'claude-haiku-4-5': [1, 5, 0.10],
};
const PREFIXES = Object.keys(PRICES).sort((a, b) => b.length - a.length);

// [input, output, cacheRead] of a model id, or null (no price: tokens count, cost does not).
function priceOf(model) {
  let m = String(model || '');
  const long = m.endsWith('@long');
  if (long) m = m.slice(0, -5);
  const p = PREFIXES.find((k) => !k.includes('@') && (m === k || m.startsWith(k + '-') || m.startsWith(k + '@')));
  if (!p) return null;
  return (long && PRICES[p + '@long']) || PRICES[p];
}

// USD of [msgs, input, output, cacheRead, cw5m, cw1h] for one model; null without a price.
function costOf(model, v) {
  const p = priceOf(model);
  if (!p) return null;
  const [pin, pout, pcr] = p;
  return (v[1] * pin + v[2] * pout + v[3] * pcr + v[4] * pin * 1.25 + v[5] * pin * 2) / 1e6;
}

const PERIODS = {
  '5h': '최근 5시간',
  today: '오늘',
  '7d': '최근 7일',
  '30d': '최근 30일',
};

const KST_MS = 9 * 3600 * 1000;
const hourKey = (ms) => new Date(ms + KST_MS).toISOString().slice(0, 13);
const dayKey = (ms) => new Date(ms + KST_MS).toISOString().slice(0, 10);

// The buckets of a period, newest included: the last 5 hours (usage.json keeps 48), or 1 / 7 / 30 KST days.
function bucketsOf(data, period, now) {
  if (period === '5h') {
    const from = hourKey(now - 4 * 3600000);
    return Object.entries(data.hours || {}).filter(([k]) => k >= from && k <= hourKey(now)).map(([, v]) => v);
  }
  const from = dayKey(now - ({ today: 0, '7d': 6, '30d': 29 })[period] * 86400000);
  return Object.entries(data.days || {}).filter(([k]) => k >= from && k <= dayKey(now)).map(([, v]) => v);
}

const zero = () => ({ msgs: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, tokens: 0, cost: 0, unpriced: 0 });
function addTo(t, model, v) {
  t.msgs += v[0];
  t.input += v[1];
  t.output += v[2];
  t.cacheRead += v[3];
  t.cacheWrite += v[4] + v[5];
  t.tokens += v[1] + v[2] + v[3] + v[4] + v[5];
  const c = costOf(model, v);
  if (c === null) t.unpriced += v[0]; else t.cost += c;
}
// Claude: by API-price cost; Codex (no prices): by tokens.
const metricOf = (ai) => (ai === 'claude' ? 'cost' : 'tokens');
const sorter = (ai) => (a, b) => b[metricOf(ai)] - a[metricOf(ai)] || b.msgs - a.msgs;

// The two ways to group: by AI login (> server accounts that used it), or by server account, i.e. the tmux
// user (> the AI logins it used). Below both: config folders > models.
const GROUPS = { login: 'AI 로그인별', user: '서버 계정별' };

// Rows of one AI for a period, with shares measured against each login's total in the login view
// and against the AI's total in the server account view. Below each row: the other level > folders > models.
// A login row has users: [{user, folders}]; an account row has logins: [{login, personal, folders}].
// series: per day and row over the last 30 days (USD for Claude, tokens for Codex), for the chart.
function summarize(data, ai, period, now = Date.now(), group = 'login') {
  if (!AIS[ai]) throw new Error(`unknown AI ${ai}`);
  if (!PERIODS[period]) throw new Error(`unknown period ${period}`);
  if (!Object.hasOwn(GROUPS, group)) throw new Error(`unknown group ${group}`);
  const personal = new Set((data.personal || []).filter((x) => x.startsWith(ai + '\t')).map((x) => x.slice(ai.length + 1)));
  const byUser = group === 'user';
  const rowsMap = new Map();
  const at = (map, key, make) => { if (!map.has(key)) map.set(key, make()); return map.get(key); };
  const loginNode = (login) => ({ login, personal: personal.has(login), ...zero() });
  for (const bucket of bucketsOf(data, period, now)) {
    for (const [login, users] of Object.entries((bucket || {})[ai] || {})) {
      for (const [user, folders] of Object.entries(users)) {
        const top = byUser
          ? at(rowsMap, user, () => ({ user, ...zero(), kids: new Map() }))
          : at(rowsMap, login, () => ({ ...loginNode(login), kids: new Map() }));
        const mid = byUser
          ? at(top.kids, login, () => ({ ...loginNode(login), folders: new Map() }))
          : at(top.kids, user, () => ({ user, ...zero(), folders: new Map() }));
        for (const [folder, models] of Object.entries(folders)) {
          const f = at(mid.folders, folder, () => ({ folder, ...zero(), models: new Map() }));
          for (const [model, v] of Object.entries(models)) {
            const m = at(f.models, model, () => ({ model, priced: !!priceOf(model), ...zero() }));
            for (const x of [top, mid, f, m]) addTo(x, model, v);
          }
        }
      }
    }
  }
  const total = zero();
  for (const r of rowsMap.values()) for (const k of Object.keys(total)) total[k] += r[k];
  const key = metricOf(ai);
  const percentOf = (x, base, field) => (base[field] > 0 ? (x[field] / base[field]) * 100 : 0);
  const by = sorter(ai);
  const rows = [...rowsMap.values()].map(({ kids, ...r }) => {
    // Use requests for shares within a row when its metric is zero, e.g. for unpriced Claude models.
    const partKey = r[key] > 0 ? key : 'msgs';
    const shareBase = byUser ? total : r;
    const shareKey = byUser ? key : partKey;
    const share = (x) => percentOf(x, shareBase, shareKey);
    return {
      ...r, share: share(r),
      [byUser ? 'logins' : 'users']: [...kids.values()].map((k) => ({
        ...k, share: share(k), part: percentOf(k, r, partKey),
        folders: [...k.folders.values()].map((f) => ({ ...f, share: share(f), models: [...f.models.values()].sort(by) })).sort(by),
      })).sort(by),
    };
  }).sort(by);
  return { ai, label: PERIODS[period], period, group, metric: key, rows, total, series: series(data, ai, now, byUser) };
}

// keys: the logins (or accounts, byUser) of the last 30 days, biggest first; values[key][day].
function series(data, ai, now, byUser = false) {
  const days = [];
  for (let i = 29; i >= 0; i--) days.push(dayKey(now - i * 86400000));
  const values = {};
  days.forEach((d, i) => {
    for (const [login, users] of Object.entries(((data.days || {})[d] || {})[ai] || {})) {
      for (const [user, folders] of Object.entries(users)) {
        const k = byUser ? user : login;
        if (!values[k]) values[k] = new Array(days.length).fill(0);
        for (const models of Object.values(folders)) {
          for (const [model, v] of Object.entries(models)) {
            values[k][i] += ai === 'claude' ? costOf(model, v) || 0 : v[1] + v[2] + v[3] + v[4] + v[5];
          }
        }
      }
    }
  });
  const sum = (k) => values[k].reduce((a, b) => a + b, 0);
  const keys = Object.keys(values).sort((a, b) => sum(b) - sum(a) || a.localeCompare(b));
  return { days, keys, values, metric: metricOf(ai) };
}

// generated_at of usage.json in ms, or null when it is missing or not a sane time (the page warns).
const generatedAt = (data) => (Number.isFinite(data.generated_at) && data.generated_at > 0 ? data.generated_at * 1000 : null);

module.exports = { DIR, FILE, MAX_BYTES, AIS, SCRIPT, script, parse, merge, PRICES, priceOf, costOf, PERIODS, GROUPS, summarize, generatedAt, hourKey, dayKey };
