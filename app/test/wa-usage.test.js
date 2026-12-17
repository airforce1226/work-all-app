'use strict';
// server/wa-usage against temporary homes with synthetic transcripts (--home, --state-dir, --now: no root,
// no real accounts).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const zlib = require('zlib');

const script = path.join(__dirname, '..', '..', 'server', 'wa-usage');

// usage.json (shared logins) and users/*.json (personal logins) of a state dir as one view in the shape the
// older tests use, {hours|days: {key: {user: {folder: {model: [6 numbers]}}}}}, summed over AIs and logins.
function readAll(state) {
  const docs = [JSON.parse(fs.readFileSync(path.join(state, 'usage.json'), 'utf8'))];
  const udir = path.join(state, 'users');
  for (const f of fs.existsSync(udir) ? fs.readdirSync(udir) : []) docs.push(JSON.parse(fs.readFileSync(path.join(udir, f), 'utf8')));
  const out = { version: docs[0].version, generated_at: docs[0].generated_at, tz: docs[0].tz, hours: {}, days: {} };
  for (const d of docs) {
    for (const kind of ['hours', 'days']) {
      for (const [k, ais] of Object.entries(d[kind])) {
        for (const logins of Object.values(ais)) {
          for (const users of Object.values(logins)) {
            for (const [u, folders] of Object.entries(users)) {
              for (const [f, models] of Object.entries(folders)) {
                for (const [m, v] of Object.entries(models)) {
                  const t = (((out[kind][k] ||= {})[u] ||= {})[f] ||= {})[m] ||= [0, 0, 0, 0, 0, 0];
                  v.forEach((x, i) => { t[i] += x; });
                }
              }
            }
          }
        }
      }
    }
  }
  return out;
}
const NOW = Date.parse('2026-11-06T03:00:00Z') / 1000; // 12:00 KST

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const homes = {};
  const last = { err: '' }; // stderr of the last run
  const run = (now = NOW, extra = []) => {
    const args = [script, '--state-dir', state, '--now', String(now), ...extra];
    for (const [u, h] of Object.entries(homes)) args.push('--home', `${u}=${h}`);
    const r = spawnSync('python3', args, { encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(r.status, 0, r.stderr);
    last.err = r.stderr;
    return readAll(state);
  };
  const home = (user) => {
    homes[user] = path.join(root, user);
    fs.mkdirSync(homes[user], { recursive: true });
    return homes[user];
  };
  // Writes a transcript under <home>/<folder>/projects/<proj>/<name>.
  const file = (h, folder, name, lines, proj = '-home-x-project-a') => {
    const p = path.join(h, folder, 'projects', proj, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, lines.join(''));
    return p;
  };
  return { root, state, run, home, file, last };
}

const usage = (o = {}) => ({ input_tokens: 2, cache_creation_input_tokens: 300, cache_read_input_tokens: 1000, output_tokens: 50,
  cache_creation: { ephemeral_1h_input_tokens: 300, ephemeral_5m_input_tokens: 0 }, ...o });
const line = (id, ts = '2026-11-06T01:32:49.551Z', model = 'claude-opus-5-5', u = usage(), req = `req_${id}`) =>
  JSON.stringify({ type: 'assistant', timestamp: ts, requestId: req, message: { id: `msg_${id}`, model, usage: u, content: [{ type: 'text', text: 'secret words' }] } }) + '\n';
const userLine = (text) => JSON.stringify({ type: 'user', timestamp: '2026-11-06T01:00:00Z', message: { role: 'user', content: text } }) + '\n';

// Sum of [msgs, input, output, cacheRead, cw5m, cw1h] over a bucket map, for one user (and folder).
function total(buckets, user, folder) {
  const s = [0, 0, 0, 0, 0, 0];
  for (const b of Object.values(buckets)) {
    for (const [f, models] of Object.entries((b[user]) || {})) {
      if (folder && f !== folder) continue;
      for (const v of Object.values(models)) v.forEach((x, i) => { s[i] += x; });
    }
  }
  return s;
}

test('one response written over several lines, files and config folders counts once, for the folder seen first', (t) => {
  const s = setup(t);
  const h = s.home('alice');
  s.file(h, '.claude', 'a.jsonl', [userLine('hi'), line('A'), line('A'), line('B')]);
  const copy = s.file(h, '.claude-2', 'a.jsonl', [line('A'), line('B'), line('C')]);
  fs.utimesSync(copy, new Date(1e12), new Date(1e12)); // stopped changing first: wins the tie of a first run
  s.file(h, '.claude-2', 'sub.jsonl', [line('C')], '-home-x-project-a/abc/subagents');
  fs.writeFileSync(path.join(h, '.claude-secrets.env'), 'X=1\n');
  fs.writeFileSync(path.join(h, '.claude.json'), '{}');
  fs.mkdirSync(path.join(h, '.claudeish', 'projects'), { recursive: true });
  fs.writeFileSync(path.join(h, '.claudeish', 'projects', 'x.jsonl'), line('Z'));
  const out = s.run();
  assert.deepStrictEqual(total(out.days, 'alice'), [3, 6, 150, 3000, 0, 900]);
  assert.strictEqual(total(out.days, 'alice', '.claude-2')[0], 3, 'the older copy owns all three');

  // A later run: a response that appears only now in another folder stays with the folder that had it first.
  s.file(h, '.claude-3', 'a.jsonl', [line('A'), line('D')]);
  const out2 = s.run(NOW + 600);
  assert.strictEqual(total(out2.days, 'alice')[0], 4);
  assert.strictEqual(total(out2.days, 'alice', '.claude-3')[0], 1, 'only D is new to .claude-3');
  const text = JSON.stringify(readAll(s.state)) + fs.readFileSync(path.join(s.state, 'state.json'), 'utf8');
  assert.doesNotMatch(text, /secret words|msg_A|req_A/, 'no content and no raw ids are kept');
  assert.doesNotMatch(JSON.stringify(readAll(s.state)), /project-a/, 'no project names in the output');
});

test('a second run reads only what was appended; a partial last line waits for its newline', (t) => {
  const s = setup(t);
  const h = s.home('bob');
  const pad = userLine('x'.repeat(5000)); // keeps AA out of the bytes the fingerprint looks at
  const p = s.file(h, '.claude', 's.jsonl', [pad, line('AA'), pad, line('BB')]);
  assert.strictEqual(total(s.run().days, 'bob')[0], 2);
  // Rewrite AA in place (same length, other id): only a whole re-read would find it.
  const text = fs.readFileSync(p, 'utf8');
  fs.writeFileSync(p, text.replace(/AA/g, 'XX'));
  const half = line('CC');
  fs.appendFileSync(p, half.slice(0, 40));
  assert.strictEqual(total(s.run().days, 'bob')[0], 2, 'the partial line is not read yet, the old part not again');
  fs.appendFileSync(p, half.slice(40) + line('BB'));
  assert.deepStrictEqual(total(s.run().days, 'bob'), [3, 6, 150, 3000, 0, 900], 'CC counted, BB not twice, XX never read');
});

test('a replaced or shrunk file is read whole again and keeps the responses it had', (t) => {
  const s = setup(t);
  const h = s.home('carol');
  const p = s.file(h, '.claude', 's.jsonl', [line('A1'), line('A2')]);
  s.run();
  const tmp = p + '.new';
  fs.writeFileSync(tmp, line('A1') + line('A3'));
  fs.renameSync(tmp, p); // new inode
  assert.strictEqual(total(s.run().days, 'carol')[0], 3);
  fs.writeFileSync(p, line('A4')); // shorter than the offset
  assert.strictEqual(total(s.run().days, 'carol')[0], 4);
  // Same size, other bytes before the offset (cp over the file): the fingerprint sends it to a whole read.
  const a5 = line('A5');
  fs.writeFileSync(p, a5);
  assert.strictEqual(total(s.run().days, 'carol')[0], 5);
  fs.unlinkSync(p); // Claude Code cleans up old transcripts: the usage stays until it ages out
  assert.strictEqual(total(s.run().days, 'carol')[0], 5);
});

test('<synthetic>, all-zero usage, other line types and broken lines are skipped; cache writes split 5m/1h', (t) => {
  const s = setup(t);
  const h = s.home('dave');
  const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  s.file(h, '.claude', 's.jsonl', [
    line('S', undefined, '<synthetic>'),
    line('Z', undefined, 'claude-opus-5-5', zero),
    '{not json\n',
    userLine('"usage" "assistant"'),
    line('M5', undefined, 'claude-sonnet-4-6', { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 70 }),
    line('MX', undefined, 'claude-sonnet-4-6', usage({ cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 30 } })),
  ]);
  const out = s.run();
  assert.deepStrictEqual(out.days['2026-11-06'].dave['.claude']['claude-sonnet-4-6'], [2, 12, 51, 1000, 90, 30]);
  assert.deepStrictEqual(Object.keys(out.days['2026-11-06'].dave['.claude']), ['claude-sonnet-4-6']);
});

test('times are bucketed in KST; hours keep 48 h, days 90; output shape and file modes', (t) => {
  const s = setup(t);
  const h = s.home('erin');
  s.file(h, '.claude', 's.jsonl', [
    line('K1', '2026-11-05T15:30:00Z'), // 2026-11-06 00:30 KST
    line('K2', '2026-11-05T14:59:59.999Z'), // 2026-11-05 23:59 KST
    line('OLD10', '2026-10-27T03:00:00Z'), // 10 days ago: days only
    line('OLD100', '2026-07-29T03:00:00Z'), // 100 days ago: gone
  ]);
  const out = s.run();
  assert.deepStrictEqual(Object.keys(out).sort(), ['days', 'generated_at', 'hours', 'tz', 'version']);
  assert.strictEqual(out.version, 2);
  assert.strictEqual(out.tz, 'Asia/Seoul');
  assert.strictEqual(out.generated_at, NOW);
  assert.deepStrictEqual(Object.keys(out.hours), ['2026-11-05T23', '2026-11-06T00']);
  assert.deepStrictEqual(Object.keys(out.days), ['2026-10-27', '2026-11-05', '2026-11-06']);
  assert.deepStrictEqual(out.hours['2026-11-06T00'].erin['.claude']['claude-opus-5-5'], [1, 2, 50, 1000, 0, 300]);
  const mode = (f) => fs.statSync(path.join(s.state, f)).mode & 0o777;
  assert.strictEqual(mode('usage.json'), 0o644);
  assert.strictEqual(mode('state.json'), 0o600);
  const st = JSON.parse(fs.readFileSync(path.join(s.state, 'state.json'), 'utf8'));
  assert.strictEqual(st.version, 4);
  assert.strictEqual(zlib.inflateSync(Buffer.from(st.users.erin.recs, 'base64')).length, 3 * 36, 'three packed records: the 100-day one never kept');
  // An account that is no longer listed drops out of the state and the output.
  const r = spawnSync('python3', [script, '--state-dir', s.state, '--now', String(NOW), '--home', `frank=${s.home('frank')}`], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(readAll(s.state).days, {});
  assert.deepStrictEqual(fs.readdirSync(path.join(s.state, 'users')), [], 'the personal file of an account no longer listed is removed');
});

test('symlinks and fifos are not read; an unreadable file does not stop the run', (t) => {
  const s = setup(t);
  const h = s.home('gina');
  const other = path.join(s.root, 'elsewhere.jsonl');
  fs.writeFileSync(other, line('L1'));
  s.file(h, '.claude', 'ok.jsonl', [line('G1')]);
  fs.symlinkSync(other, path.join(h, '.claude', 'projects', '-home-x-project-a', 'link.jsonl'));
  const bad = s.file(h, '.claude', 'bad.jsonl', [line('G2')]);
  fs.chmodSync(bad, 0);
  spawnSync('mkfifo', [path.join(h, '.claude', 'projects', '-home-x-project-a', 'pipe.jsonl')]);
  const lnDir = path.join(s.root, 'cfg');
  fs.mkdirSync(path.join(lnDir, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(lnDir, 'projects', 'x.jsonl'), line('L2'));
  fs.symlinkSync(lnDir, path.join(h, '.claude-link'));
  const out = s.run();
  const expect = process.getuid && process.getuid() === 0 ? 2 : 1; // root reads a 0000 file
  assert.strictEqual(total(out.days, 'gina')[0], expect);
});

test('refuses getent mode without root, bad --home and a non-numeric clock', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (args, env = {}) => spawnSync('python3', [script, '--state-dir', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  let r;
  if (!(process.getuid && process.getuid() === 0)) {
    r = run([]);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /run as root/);
  }
  r = run(['--home', 'nopath']);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /USER=PATH/);
  r = run(['--home', `x=${dir}`], { WA_USAGE_NOW: 'soon' });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /not a number/);
});

// --- review regressions: hostile or odd input must not stop runs or grow without bound -----------------

const runWith = (s, env, now = NOW) => {
  const args = [script, '--state-dir', s.state, '--now', String(now)];
  for (const u of fs.readdirSync(s.root).filter((x) => x !== 'state' && fs.statSync(path.join(s.root, x)).isDirectory() && !x.startsWith('_'))) {
    args.push('--home', `${u}=${path.join(s.root, u)}`);
  }
  const r = spawnSync('python3', args, { encoding: 'utf8', timeout: 30000, env: { ...process.env, ...env } });
  assert.strictEqual(r.status, 0, r.stderr);
  return { out: readAll(s.state), err: r.stderr };
};

test('deep JSON, years 9999, huge and odd numbers are dropped line by line; the next run works too', (t) => {
  const s = setup(t);
  const h = s.home('hank');
  const deep = `{"type":"assistant","model":1,"usage":${'['.repeat(10000)}${']'.repeat(10000)}}\n`;
  const big = line('BIG').replace('"input_tokens":2', `"input_tokens":${'9'.repeat(4300)}`);
  s.file(h, '.claude', 's.jsonl', [
    deep,
    line('Y1', '9999-12-31T23:59:59Z'),
    line('Y2', '9999-12-31T23:59:59-23:59'),
    line('Y3', '1999-12-31T23:59:59Z'),
    big,
    line('F1', undefined, 'claude-opus-5-5', usage({ output_tokens: 1.5 })),
    line('F2', undefined, 'claude-opus-5-5', usage({ output_tokens: 1e9 })),
    line('F3', undefined, 'claude-opus-5-5', usage({ output_tokens: true })),
    line('F4', undefined, 'claude-opus-5-5', usage({ output_tokens: -1 })),
    line('OK'),
  ]);
  assert.deepStrictEqual(total(s.run().days, 'hank'), [1, 2, 50, 1000, 0, 300]);
  s.file(h, '.claude', 't.jsonl', [line('OK2')]);
  assert.strictEqual(total(s.run(NOW + 600).days, 'hank')[0], 2);
});

test('a symlinked projects dir and a symlinked dir inside projects are not followed', (t) => {
  const s = setup(t);
  const h = s.home('ivan');
  const outside = path.join(s.root, '_outside');
  fs.mkdirSync(path.join(outside, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'sub', 'x.jsonl'), line('O1'));
  fs.mkdirSync(path.join(h, '.claude-2'), { recursive: true });
  fs.symlinkSync(outside, path.join(h, '.claude-2', 'projects')); // the projects dir itself
  s.file(h, '.claude', 'ok.jsonl', [line('I1')]);
  fs.symlinkSync(path.join(outside, 'sub'), path.join(h, '.claude', 'projects', 'linked')); // a dir inside it
  const out = s.run();
  assert.strictEqual(total(out.days, 'ivan')[0], 1);
  assert.deepStrictEqual(Object.keys(out.days['2026-11-06'].ivan), ['.claude']);
});

test('a sparse file is skipped; a read cap resumes from the offset on the next run', (t) => {
  const s = setup(t);
  const h = s.home('judy');
  const sparse = s.file(h, '.claude', 'sparse.jsonl', [line('SP')]);
  fs.truncateSync(sparse, 64 << 20);
  const lines = [];
  for (let i = 0; i < 10; i++) lines.push(line(`R${i}`));
  s.file(h, '.claude', 'r.jsonl', lines);
  const env = { WA_USAGE_TEST_LIMITS: JSON.stringify({ judy: { READ_FILE_CAP: 1000 } }) };
  const per = lines[0].length;
  const first = runWith(s, env);
  assert.match(first.err, /skipped judy:\.claude\/projects\/-home-x-project-a\/sparse\.jsonl: sparse file/);
  const n1 = total(first.out.days, 'judy')[0];
  assert.strictEqual(n1, Math.ceil(1000 / per));
  const n2 = total(runWith(s, env).out.days, 'judy')[0];
  assert.strictEqual(n2, 2 * n1, 'the second run goes on where the first stopped');
  for (let i = 0; i < 10; i++) runWith(s, env);
  assert.strictEqual(total(runWith(s, env).out.days, 'judy')[0], 10);
});

test('an over-long line is dropped up to its newline, also when its end comes in a later run', (t) => {
  const s = setup(t);
  const h = s.home('kate');
  const p = s.file(h, '.claude', 'l.jsonl', ['x'.repeat(4 << 20)]);
  s.run();
  fs.appendFileSync(p, line('TAIL') + line('U1'));
  assert.deepStrictEqual(Object.keys(s.run(NOW + 600).days['2026-11-06'].kate['.claude']), ['claude-opus-5-5']);
  assert.strictEqual(total(s.run(NOW + 1200).days, 'kate')[0], 1, 'only U1: the tail of the long line is not a line');
});

test('model and folder names are normalized and capped; haiku 5.5 long prompts are recorded as @long', (t) => {
  const s = setup(t);
  const h = s.home('liam');
  const lines = [line('BAD', undefined, 'evil model <b>'), line('LONG', undefined, 'claude-haiku-5-5', usage({ input_tokens: 99000, cache_read_input_tokens: 2000 })),
    line('SHORT', undefined, 'claude-haiku-5-5', usage({ input_tokens: 10, cache_read_input_tokens: 10 }))];
  for (let i = 0; i < 40; i++) lines.push(line(`M${i}`, undefined, `claude-x-${i}`));
  s.file(h, '.claude', 'm.jsonl', lines);
  for (let i = 0; i < 20; i++) s.file(h, `.claude-${i}`, 'f.jsonl', [line(`D${i}`)]);
  fs.mkdirSync(path.join(h, '.claude-bad name', 'projects', 'p'), { recursive: true });
  fs.writeFileSync(path.join(h, '.claude-bad name', 'projects', 'p', 'b.jsonl'), line('BN'));
  const day = s.run().days['2026-11-06'].liam;
  const folders = Object.keys(day);
  assert.ok(folders.length <= 16 && folders.includes('other'), folders.join(','));
  assert.ok(!folders.includes('.claude-bad name'));
  const models = new Set(Object.values(day).flatMap((m) => Object.keys(m)));
  assert.ok(models.size <= 32 && models.has('other'), [...models].join(','));
  assert.ok(models.has('claude-haiku-5-5@long') && models.has('claude-haiku-5-5'));
  assert.ok(![...models].some((m) => /[ <]/.test(m)));
  assert.strictEqual(total(s.run().days, 'liam')[0], 3 + 40 + 20 + 1, 'nothing is lost by folding names');
});

test('records are pruned on both sides: before the 90-day window and beyond a day ahead', (t) => {
  const s = setup(t);
  const h = s.home('mona');
  s.file(h, '.claude', 'p.jsonl', [line('SOON', '2026-11-06T15:00:00Z'), line('FAR', '2026-11-09T00:00:00Z')]);
  const out = s.run();
  assert.deepStrictEqual(Object.keys(out.days), ['2026-11-07'], 'FAR (3 days ahead) is dropped');
  // A run with a clock 30 days ahead keeps FAR; back on the right clock it is pruned from the state.
  s.run(NOW + 30 * 86400);
  assert.deepStrictEqual(Object.keys(s.run(NOW).days), ['2026-11-07']);
  assert.deepStrictEqual(s.run(NOW + 100 * 86400).days, {}, '90 days later both are gone');
});

test('a reader that crashes, runs too long or sends too much loses nothing of the other accounts or its own past', (t) => {
  const cases = [
    [{ TEST_EXIT_AFTER: 1 }, /nina: reader exited with 3/, 3], // dies after a.jsonl: NA2 is kept, b.jsonl waits
    [{ PIPE_CAP: 10 }, /nina: reader sent over 10 bytes/, 2],
    [{ CHILD_WALL: 0 }, /nina: reader ran over 0 s/, 2],
    [{ CHILD_AS: 1 << 20 }, /skipped nina:.*MemoryError/, 2], // no memory: each file is skipped, the run goes on
  ];
  for (const [lim, re, n] of cases) {
    const s = setup(t);
    const a = s.home('nina');
    const b = s.home('omar');
    const old = new Date(1e12); // a.jsonl is read first
    const na = s.file(a, '.claude', 'a.jsonl', [line('NA1')]);
    const nb = s.file(a, '.claude', 'b.jsonl', [line('NB1')]);
    const ob = s.file(b, '.claude', 'b.jsonl', [line('OB1')]);
    fs.utimesSync(na, old, old);
    s.run();
    fs.appendFileSync(na, line('NA2'));
    fs.utimesSync(na, old, old);
    fs.appendFileSync(nb, line('NB2'));
    fs.appendFileSync(ob, line('OB2'));
    const r = runWith(s, { WA_USAGE_TEST_LIMITS: JSON.stringify({ nina: lim }) }, NOW + 600);
    const what = JSON.stringify(lim);
    assert.match(r.err, re, what);
    assert.strictEqual(total(r.out.days, 'nina')[0], n, `${what}: nina keeps what it had`);
    assert.strictEqual(total(r.out.days, 'omar')[0], 2, `${what}: omar is read`);
    assert.strictEqual(total(s.run(NOW + 1200).days, 'nina')[0], 4, `${what}: the next normal run catches up`);
  }
});

test('--exclude leaves an account out', (t) => {
  const s = setup(t);
  s.file(s.home('pia'), '.claude', 'a.jsonl', [line('P1')]);
  s.file(s.home('quin'), '.claude', 'a.jsonl', [line('Q1')]);
  const out = s.run(NOW, ['--exclude', 'quin']);
  assert.deepStrictEqual(Object.keys(out.days['2026-11-06']), ['pia']);
});

test('a response is keyed by message.id, by requestId only when the id is missing', (t) => {
  const s = setup(t);
  const h = s.home('rita');
  const noId = (req) => JSON.stringify({ type: 'assistant', timestamp: '2026-11-06T01:00:00Z', requestId: req, message: { model: 'claude-opus-5-5', usage: usage() } }) + '\n';
  s.file(h, '.claude', 'k.jsonl', [line('K1', undefined, undefined, undefined, 'req_a'), line('K1', undefined, undefined, undefined, 'req_b'),
    noId('req_c'), noId('req_c'), noId('req_d')]);
  assert.strictEqual(total(s.run().days, 'rita')[0], 3);
});

test('a reader that cannot be stopped (no CAP_KILL) or is stopped from outside does not stop the run', (t) => {
  for (const [lim, re] of [[{ TEST_KILL_FAILS: 1, PIPE_CAP: 10 }, /sara: reader \d+ could not be stopped .*left behind/],
    [{ TEST_STOP_SELF: 1 }, /sara: reader was stopped from outside; given up/]]) {
    const s = setup(t);
    s.file(s.home('sara'), '.claude', 'a.jsonl', [line('S1')]);
    s.file(s.home('tom'), '.claude', 'a.jsonl', [line('T1')]);
    const t0 = Date.now();
    const r = runWith(s, { WA_USAGE_TEST_LIMITS: JSON.stringify({ sara: lim }) });
    assert.ok(Date.now() - t0 < 10000, `${JSON.stringify(lim)}: took ${Date.now() - t0} ms`);
    assert.match(r.err, re);
    assert.strictEqual(total(r.out.days, 'tom')[0], 1, 'the other account is read and usage.json written');
    assert.strictEqual(total(r.out.days, 'sara')[0], 0);
    assert.strictEqual(total(s.run(NOW + 600).days, 'sara')[0], 1, 'the next run reads it');
  }
});

test('over the record cap the oldest responses go and new ones are always kept', (t) => {
  const s = setup(t);
  const h = s.home('uma');
  const at = (i) => new Date(Date.parse('2026-11-01T00:00:00Z') + i * 3600000).toISOString();
  const lines = [];
  for (let i = 0; i < 8; i++) lines.push(line(`C${i}`, at(i)));
  const p = s.file(h, '.claude', 'c.jsonl', lines);
  const env = { WA_USAGE_TEST_LIMITS: JSON.stringify({ uma: { MAX_RECORDS: 5 } }) };
  const hoursOf = (out) => Object.keys(out.days).length && Object.values(out.days).reduce((n, d) => n + ((d.uma && d.uma['.claude']['claude-opus-5-5'][0]) || 0), 0);
  const r1 = runWith(s, env);
  assert.strictEqual(hoursOf(r1.out), 5);
  assert.match(r1.err, /uma: over 5 records; the oldest 3 dropped/);
  fs.appendFileSync(p, line('NEW', '2026-11-06T02:00:00Z'));
  const r2 = runWith(s, env, NOW + 600);
  assert.strictEqual(hoursOf(r2.out), 5);
  assert.strictEqual(r2.out.days['2026-11-06'].uma['.claude']['claude-opus-5-5'][0], 1, 'the newest is kept');
  assert.strictEqual(r2.out.days['2026-11-01'].uma['.claude']['claude-opus-5-5'][0], 4, 'C3..C7 of 11-01 KST minus the oldest');
});

test('the reader sends at most RUN_RECORDS new responses per run and goes on next run; big files go in chunks', (t) => {
  const s = setup(t);
  const h = s.home('vera');
  const lines = [];
  for (let i = 0; i < 12000; i++) lines.push(line(`V${i}`));
  s.file(h, '.claude', 'v.jsonl', lines);
  const env = { WA_USAGE_TEST_LIMITS: JSON.stringify({ vera: { RUN_RECORDS: 7000 } }) };
  const r1 = runWith(s, env);
  assert.strictEqual(total(r1.out.days, 'vera')[0], 7000);
  assert.match(r1.err, /vera: 7000 new responses this run; the rest comes next run/);
  assert.strictEqual(total(runWith(s, env, NOW + 600).out.days, 'vera')[0], 12000);
});

test('a response whose lines straddle a chunk boundary keeps its largest numbers (sent again, merged by max)', (t) => {
  const s = setup(t);
  const h = s.home('yuri');
  const lines = [];
  // Every response twice, the later line with the final output count, offset so pairs cross the 5000-row chunks.
  lines.push(line('Y0', undefined, undefined, usage({ output_tokens: 1 })));
  for (let i = 1; i < 12000; i++) {
    lines.push(line(`Y${i}`, undefined, undefined, usage({ output_tokens: 1 })));
    lines.push(line(`Y${i - 1}`, undefined, undefined, usage({ output_tokens: 10 })));
  }
  lines.push(line('Y11999', undefined, undefined, usage({ output_tokens: 10 })));
  s.file(h, '.claude', 'y.jsonl', lines);
  const sum = total(runWith(s, {}).out.days, 'yuri');
  assert.strictEqual(sum[0], 12000);
  assert.strictEqual(sum[2], 120000, 'every response counted with output 10, none stuck at 1');
});

test('@long also for an @date model id; skipped files are logged 20 times, then counted', (t) => {
  const s = setup(t);
  const h = s.home('will');
  s.file(h, '.claude', 'a.jsonl', [line('VX', undefined, 'claude-haiku-5-5@20260601', usage({ input_tokens: 200000 }))]);
  for (let i = 0; i < 25; i++) fs.chmodSync(s.file(h, '.claude', `bad${String(i).padStart(2, '0')}.jsonl`, [line(`B${i}`)]), 0);
  const r = runWith(s, {});
  assert.deepStrictEqual(Object.keys(r.out.days['2026-11-06'].will['.claude']), ['claude-haiku-5-5@20260601@long']);
  if (!(process.getuid && process.getuid() === 0)) {
    assert.strictEqual((r.err.match(/skipped will:/g) || []).length, 20);
    assert.match(r.err, /will: 25 files skipped in all \(5 not listed\)/);
  }
});

test('a state dir it creates is 0755 even under umask 077', (t) => {
  const s = setup(t);
  s.file(s.home('xena'), '.claude', 'a.jsonl', [line('X1')]);
  const r = spawnSync('sh', ['-c', 'umask 077; exec python3 "$0" --state-dir "$1" --now "$2" --home "xena=$3"', script, s.state, String(NOW), path.join(s.root, 'xena')], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.statSync(s.state).mode & 0o777, 0o755);
  assert.strictEqual(fs.statSync(path.join(s.state, 'usage.json')).mode & 0o777, 0o644);
  assert.strictEqual(fs.statSync(path.join(s.state, 'state.json')).mode & 0o777, 0o600);
});

// --- Codex, AI logins and who sees what --------------------------------------------------------------

const SID = '01a166cd-cd98-7e00-b2a6-6a7ce075c384';
const cx = (type, payload, ts = '2026-11-06T01:00:00Z') => JSON.stringify({ timestamp: ts, type, payload }) + '\n';
const usageCx = (input, cached, out, total, write = 0) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: write,
  output_tokens: out, reasoning_output_tokens: 0, total_tokens: input + out });
const tokenCount = (last, total, ts) => cx('event_msg', { type: 'token_count', info: { total_token_usage: { ...last, total_tokens: total }, last_token_usage: last, model_context_window: 1 },
  rate_limits: { primary: { used_percent: 1 } } }, ts);
const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jwt = (claims) => `${b64url({ alg: 'none' })}.${b64url(claims)}.c2lnbmF0dXJl`;
const SECRETS = /SECRET|Secret Person|acct-123/;
function codexAuth(dir, email, extra = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, last_refresh: 'x',
    tokens: { id_token: jwt({ email, name: 'Secret Person', sub: 'acct-123' }), access_token: 'SECRET-ACCESS', refresh_token: 'SECRET-REFRESH', account_id: 'acct-123' }, ...extra }));
}
const claudeLogin = (file, email) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: email, accountUuid: 'acct-123', displayName: 'Secret Person' }, userID: 'SECRET-ID' })); };
const raw = (s, f) => JSON.parse(fs.readFileSync(path.join(s.state, f), 'utf8'));
const allText = (s) => [fs.readFileSync(path.join(s.state, 'state.json'), 'utf8'), fs.readFileSync(path.join(s.state, 'usage.json'), 'utf8'),
  ...fs.readdirSync(path.join(s.state, 'users')).map((f) => fs.readFileSync(path.join(s.state, 'users', f), 'utf8'))].join('\n');

test('Codex: token_count events with the model of the turn before, cached input taken out, repeats and copies once', (t) => {
  const s = setup(t);
  const h = s.home('cody');
  codexAuth(path.join(h, '.codex'), 'Cody@Example.com');
  const rel = `sessions/2026/11/06/rollout-2026-11-06T10-00-00-${SID}.jsonl`;
  const p = path.join(h, '.codex', rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const e1 = usageCx(15396, 12032, 148, 15544, 7);
  fs.writeFileSync(p, cx('session_meta', { id: SID, cwd: '/x', base_instructions: { text: 'secret words' } })
    + cx('turn_context', { model: 'gpt-6.1-sol', cwd: '/x' })
    + cx('event_msg', { type: 'token_count', info: null, rate_limits: {} })
    + tokenCount(e1, 15544) + tokenCount(e1, 15544) // the same event twice
    + cx('response_item', { type: 'message', content: [{ text: '"token_count" "turn_context"' }] }));
  const out1 = s.run();
  assert.deepStrictEqual(out1.days['2026-11-06'].cody['.codex'], { 'gpt-6.1-sol': [1, 15396 - 12032, 148, 12032, 7, 0] });
  // A resumed read: no turn_context in the new part, the model comes from the file's saved context.
  fs.appendFileSync(p, tokenCount(usageCx(100, 150, 5, 105), 15649));
  const out2 = s.run(NOW + 60);
  assert.deepStrictEqual(out2.days['2026-11-06'].cody['.codex']['gpt-6.1-sol'], [2, 3364, 153, 12182, 7, 0], 'input never below 0');
  // Archived (moved) and copied into another Codex home: the same session's events count once.
  const arch = path.join(h, '.codex', 'archived_sessions', path.basename(p));
  fs.mkdirSync(path.dirname(arch), { recursive: true });
  fs.renameSync(p, arch);
  fs.mkdirSync(path.join(h, '.codex-2', 'sessions'), { recursive: true });
  fs.copyFileSync(arch, path.join(h, '.codex-2', 'sessions', path.basename(p)));
  const out3 = s.run(NOW + 120);
  assert.strictEqual(total(out3.days, 'cody')[0], 2);
  // No session_meta: the uuid of the file name is the session.
  const other = path.join(h, '.codex', 'sessions', 'rollout-x-11111111-2222-3333-4444-555555555555.jsonl');
  fs.writeFileSync(other, cx('turn_context', { model: 'gpt-6.1-mini' }) + tokenCount(usageCx(10, 0, 1, 11), 11));
  assert.deepStrictEqual(s.run(NOW + 180).days['2026-11-06'].cody['.codex']['gpt-6.1-mini'], [1, 10, 1, 0, 0, 0]);
  assert.doesNotMatch(allText(s), /secret words|SECRET|Secret Person/);
});

test('AI logins: Claude from ~/.claude.json or <folder>/.claude.json, Codex from the id_token e-mail, API key; odd files are unknown', (t) => {
  const s = setup(t);
  const h = s.home('lena');
  claudeLogin(path.join(h, '.claude.json'), 'Lena@Work.Example');
  claudeLogin(path.join(h, '.claude-2', '.claude.json'), 'lena2@work.example');
  s.file(h, '.claude', 'a.jsonl', [line('L1')]);
  s.file(h, '.claude-2', 'a.jsonl', [line('L2')]);
  s.file(h, '.claude-3', 'a.jsonl', [line('L3')]); // no login file: none
  s.file(h, '.claude-4', 'a.jsonl', [line('L4')]);
  fs.writeFileSync(path.join(h, '.claude-4', '.claude.json'), '{not json'); // unknown
  s.file(h, '.claude-5', 'a.jsonl', [line('L5')]);
  fs.symlinkSync(path.join(h, '.claude.json'), path.join(h, '.claude-5', '.claude.json')); // symlink: unknown
  s.file(h, '.claude-6', 'a.jsonl', [line('L6')]);
  fs.writeFileSync(path.join(h, '.claude-6', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'x@y.example' }, pad: 'p'.repeat(5 << 20) })); // too big
  s.file(h, '.claude-7', 'a.jsonl', [line('L7')]);
  claudeLogin(path.join(h, '.claude-7', '.claude.json'), 'not an e-mail <b>');
  const sess = (dir, n) => { const f = path.join(h, dir, 'sessions', `r-${n}0000000-0000-0000-0000-000000000000.jsonl`); fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, cx('turn_context', { model: 'gpt-6.1-sol' }) + tokenCount(usageCx(5, 0, 1, 6), 6, `2026-11-06T01:0${n}:00Z`)); };
  codexAuth(path.join(h, '.codex'), 'lena@chat.example');
  sess('.codex', 1);
  fs.mkdirSync(path.join(h, '.codex-key'), { recursive: true });
  fs.writeFileSync(path.join(h, '.codex-key', 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'SECRET-KEY' }));
  sess('.codex-key', 2);
  fs.mkdirSync(path.join(h, '.codex-prof'), { recursive: true });
  fs.writeFileSync(path.join(h, '.codex-prof', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: jwt({ 'https://api.openai.com/profile': { email: 'prof@chat.example' } }), access_token: 'SECRET-A' } }));
  sess('.codex-prof', 3);
  s.run(NOW, ['--shared-login', 'nobody@example.com']);
  const mine = raw(s, 'users/lena.json');
  const logins = (ai) => Object.fromEntries(Object.entries(mine.days['2026-11-06'][ai]).map(([l, u]) => [l, Object.keys(u.lena).sort()]));
  assert.deepStrictEqual(logins('claude'), { 'lena@work.example': ['.claude'], 'lena2@work.example': ['.claude-2'], none: ['.claude-3'],
    unknown: ['.claude-4', '.claude-5', '.claude-6', '.claude-7'] });
  assert.deepStrictEqual(logins('codex'), { 'lena@chat.example': ['.codex'], 'API key': ['.codex-key'], 'prof@chat.example': ['.codex-prof'] });
  assert.doesNotMatch(allText(s), SECRETS, 'nothing but the e-mail is taken from login files');
  assert.doesNotMatch(s.last.err, SECRETS);
  assert.doesNotMatch(s.last.err, /@/, 'no e-mail in the log either');
});

test('shared logins go to usage.json, personal ones only to their account\'s own users/<account>.json', (t) => {
  const s = setup(t);
  const a = s.home('alice');
  const b = s.home('bob');
  claudeLogin(path.join(a, '.claude.json'), 'team@example.com');
  claudeLogin(path.join(a, '.claude-2', '.claude.json'), 'alice@example.com');
  claudeLogin(path.join(b, '.claude.json'), 'team@example.com');
  codexAuth(path.join(b, '.codex'), 'bob@example.com');
  s.file(a, '.claude', 'a.jsonl', [line('A1')]);
  s.file(a, '.claude-2', 'a.jsonl', [line('A2'), line('A3')]);
  s.file(b, '.claude', 'b.jsonl', [line('B1')]);
  const f = path.join(b, '.codex', 'sessions', `r-${SID}.jsonl`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, cx('turn_context', { model: 'gpt-6.1-sol' }) + tokenCount(usageCx(5, 0, 1, 6), 6));
  // The logins are first seen two hours before the transcripts' times: their records may be shared.
  s.run(NOW - 7200, ['--shared-login', 'Team@Example.com']);
  s.run(NOW, ['--shared-login', 'Team@Example.com']);
  const shared = raw(s, 'usage.json');
  assert.strictEqual(shared.version, 2);
  assert.deepStrictEqual(Object.keys(shared.days['2026-11-06']), ['claude']);
  assert.deepStrictEqual(Object.keys(shared.days['2026-11-06'].claude), ['team@example.com']);
  assert.deepStrictEqual(Object.keys(shared.days['2026-11-06'].claude['team@example.com']).sort(), ['alice', 'bob']);
  const al = raw(s, 'users/alice.json');
  const bo = raw(s, 'users/bob.json');
  assert.strictEqual(al.user, 'alice');
  assert.deepStrictEqual(al.days['2026-11-06'], { claude: { 'alice@example.com': { alice: { '.claude-2': { 'claude-opus-5-5': [2, 4, 100, 2000, 0, 600] } } } } });
  assert.deepStrictEqual(Object.keys(bo.days['2026-11-06'].codex), ['bob@example.com']);
  assert.ok(!bo.days['2026-11-06'].claude, 'bob has no personal Claude usage');
  for (const [file, other] of [['usage.json', /alice@example\.com|bob@example\.com/], ['users/bob.json', /alice@example\.com|team@/], ['users/alice.json', /bob@example\.com|team@/]]) {
    assert.doesNotMatch(fs.readFileSync(path.join(s.state, file), 'utf8'), other, `${file} holds no one else's personal usage`);
  }
  const mode = (x) => fs.statSync(path.join(s.state, x)).mode & 0o777;
  assert.deepStrictEqual([mode('usage.json'), mode('users'), mode('users/alice.json'), mode('users/bob.json')], [0o644, 0o711, 0o400, 0o400]);
  // An account left out loses its file; a leftover temp file is cleared too.
  fs.writeFileSync(path.join(s.state, 'users', '.bob.json.tmp1'), 'x');
  s.run(NOW + 60, ['--shared-login', 'team@example.com', '--exclude', 'bob']);
  assert.deepStrictEqual(fs.readdirSync(path.join(s.state, 'users')), ['alice.json']);
  assert.deepStrictEqual(Object.keys(raw(s, 'users/alice.json').days['2026-11-06'].claude), ['alice@example.com']);
  // Without --shared-login every login is personal: usage.json is empty.
  s.run(NOW + 120);
  assert.deepStrictEqual(raw(s, 'usage.json').days, {});
  assert.deepStrictEqual(fs.readdirSync(path.join(s.state, 'users')).sort(), ['alice.json', 'bob.json']);
  // No personal usage left (aged out): no file.
  s.run(NOW + 100 * 86400);
  assert.deepStrictEqual(fs.readdirSync(path.join(s.state, 'users')), []);
});

test('--shared-login takes e-mail addresses only', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const bad of ['unknown', 'API key', 'none', 'not-an-email', 'a@b']) {
    const r = spawnSync('python3', [script, '--state-dir', dir, '--home', `x=${dir}`, '--shared-login', bad], { encoding: 'utf8' });
    assert.strictEqual(r.status, 1, bad);
    assert.match(r.stderr, /--shared-login wants an e-mail address/);
  }
});

// A record is shared only when written after wa-usage first saw that (shared) login on its folder.
const at = (sec) => new Date((NOW + sec) * 1000).toISOString();
const loginsIn = (doc, user) => {
  const out = {};
  for (const ais of Object.values(doc.days)) {
    for (const [ai, logins] of Object.entries(ais)) {
      for (const [l, users] of Object.entries(logins)) if (users[user]) out[`${ai}:${l}`] = (out[`${ai}:${l}`] || 0) + Object.values(users[user]).reduce((n, m) => n + Object.values(m).reduce((k, v) => k + v[0], 0), 0);
    }
  }
  return out;
};

test('a shared login gets only records written after it was first seen on the folder; earlier ones stay with the owner', (t) => {
  const s = setup(t);
  const h = s.home('alice');
  const cj = path.join(h, '.claude.json');
  const p = s.file(h, '.claude', 'a.jsonl', [line('OLD', at(-9000))]); // before wa-usage ever ran
  claudeLogin(cj, 'team@example.com');
  const sh = ['--shared-login', 'team@example.com'];
  s.run(NOW - 7200, sh); // fresh install: team@ first seen at NOW-7200
  assert.deepStrictEqual(raw(s, 'usage.json').days, {});
  assert.deepStrictEqual(loginsIn(raw(s, 'users/alice.json'), 'alice'), { 'claude:unknown': 1 }, 'pre-install history: the owner\'s alone');
  fs.appendFileSync(p, line('NEW1', at(-6000)));
  s.run(NOW - 5400, sh);
  assert.deepStrictEqual(loginsIn(raw(s, 'usage.json'), 'alice'), { 'claude:team@example.com': 1 });
  // The folder switches to a personal login, then back: since starts again each time.
  claudeLogin(cj, 'alice@example.com');
  s.run(NOW - 3600, sh);
  fs.appendFileSync(p, line('MINE', at(-3000)));
  claudeLogin(cj, 'team@example.com');
  s.run(NOW - 1800, sh); // MINE is read now, under team@, but was written before team@ came back (since NOW-1800)
  fs.appendFileSync(p, line('NEW2', at(-600)));
  s.run(NOW, sh);
  assert.deepStrictEqual(loginsIn(raw(s, 'usage.json'), 'alice'), { 'claude:team@example.com': 2 }, 'NEW1 and NEW2');
  assert.deepStrictEqual(loginsIn(raw(s, 'users/alice.json'), 'alice'), { 'claude:unknown': 2 }, 'OLD and MINE');
});

test('a folder changing from a personal to a shared login keeps its old records personal', (t) => {
  const s = setup(t);
  const h = s.home('bob');
  const cj = path.join(h, '.claude.json');
  claudeLogin(cj, 'bob@example.com');
  const p = s.file(h, '.claude', 'a.jsonl', [line('P1', at(-8000))]);
  const sh = ['--shared-login', 'team@example.com'];
  s.run(NOW - 7200, sh);
  claudeLogin(cj, 'team@example.com');
  s.run(NOW - 3600, sh);
  fs.appendFileSync(p, line('S1', at(-1000)));
  s.run(NOW, sh);
  assert.deepStrictEqual(loginsIn(raw(s, 'users/bob.json'), 'bob'), { 'claude:bob@example.com': 1 });
  assert.deepStrictEqual(loginsIn(raw(s, 'usage.json'), 'bob'), { 'claude:team@example.com': 1 });
  // A shared folder whose login file turns unreadable is reported, without the address.
  fs.writeFileSync(cj, '{broken');
  s.run(NOW + 60, sh);
  assert.match(s.last.err, /bob: \.claude had a shared login and now has "unknown"/);
  assert.doesNotMatch(s.last.err, /@/);
});

test('an account recreated under the same name (another uid) starts from scratch and keeps no old usage file', (t) => {
  const s = setup(t);
  const h = s.home('carl');
  const p = s.file(h, '.claude', 'a.jsonl', [line('C1')]);
  const as = (uid) => ({ WA_USAGE_TEST_LIMITS: JSON.stringify({ carl: { TEST_UID: uid } }) });
  runWith(s, as(5000));
  fs.unlinkSync(p); // the old account's transcript is gone; its record stays while the account is the same
  assert.strictEqual(total(runWith(s, as(5000), NOW + 60).out.days, 'carl')[0], 1);
  const r = runWith(s, as(5001), NOW + 120);
  assert.match(r.err, /carl: uid or home changed; reading this account from scratch/);
  assert.strictEqual(total(r.out.days, 'carl')[0], 0);
  assert.deepStrictEqual(fs.readdirSync(path.join(s.state, 'users')), []);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(s.state, 'state.json'), 'utf8')).users.carl.uid, 5001);
});

test('Codex: an event left for the next run because the run had no room is counted then, not skipped', (t) => {
  const s = setup(t);
  const h = s.home('erin');
  codexAuth(path.join(h, '.codex'), 'erin@chat.example');
  const dir = path.join(h, '.codex', 'sessions', '2026', '11', '06');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-a-${SID}.jsonl`), cx('session_meta', { id: SID }) + cx('turn_context', { model: 'gpt-6.1-sol' })
    + tokenCount(usageCx(100, 0, 1, 101), 101, at(-3600)) + tokenCount(usageCx(200, 0, 1, 201), 302, at(-3000))
    + tokenCount(usageCx(300, 0, 1, 301), 603, at(-2400)));
  const env = { WA_USAGE_TEST_LIMITS: JSON.stringify({ erin: { RUN_RECORDS: 1 } }) };
  let out;
  for (let i = 0; i < 4; i++) out = runWith(s, env, NOW + i * 60).out;
  assert.deepStrictEqual(out.days['2026-11-06'].erin['.codex']['gpt-6.1-sol'].slice(0, 2), [3, 600]);
});

test('Codex: a repeated event (same total, later time) is skipped; a fork or resume copy under another id counts once', (t) => {
  const s = setup(t);
  const h = s.home('dana');
  codexAuth(path.join(h, '.codex'), 'dana@chat.example');
  const dir = path.join(h, '.codex', 'sessions', '2026', '11', '06');
  fs.mkdirSync(dir, { recursive: true });
  const e1 = tokenCount(usageCx(100, 0, 10, 110), 110, at(-3600));
  const e2 = tokenCount(usageCx(200, 50, 20, 220), 330, at(-3000));
  fs.writeFileSync(path.join(dir, `rollout-a-${SID}.jsonl`), cx('session_meta', { id: SID }) + cx('turn_context', { model: 'gpt-6.1-sol' })
    + e1 + tokenCount(usageCx(100, 0, 10, 110), 110, at(-3500)) + e2);
  const other = '22222222-3333-4444-5555-666666666666';
  fs.writeFileSync(path.join(dir, `rollout-b-${other}.jsonl`), cx('session_meta', { id: other }) + cx('turn_context', { model: 'gpt-6.1-sol' })
    + e1 + e2 + tokenCount(usageCx(10, 0, 1, 11), 341, at(-100))); // a fork: the shared prefix, then its own event
  assert.deepStrictEqual(s.run().days['2026-11-06'].dana['.codex']['gpt-6.1-sol'], [3, 100 + 150 + 10, 31, 50, 0, 0]);
});

test('times with 1, 2 or 9 fraction digits count too (Python 3.9 on RHEL 9 parses only 3 or 6 by itself)', (t) => {
  const s = setup(t);
  const h = s.home('erin');
  s.file(h, '.claude', 'f.jsonl', [line('F1', '2026-11-06T01:32:49.5Z'), line('F2', '2026-11-06T01:32:49.55Z'),
    line('F9', '2026-11-06T01:32:49.551234567+00:00'), line('F0', '2026-11-06T01:32:49Z')]);
  assert.strictEqual(s.run().days['2026-11-06'].erin['.claude']['claude-opus-5-5'][0], 4);
});

// omo (omo-ai on senpi): ~/.omo/agent/sessions/--<cwd>--/<ts>_<id>.jsonl (~/.omo/sessions in the flat layout).
const omoMsg = (o = {}) => JSON.stringify({ type: 'message', id: o.id || 'e1', parentId: null, timestamp: o.ts || '2026-11-06T01:00:00.000Z',
  message: { role: 'assistant', content: [{ type: 'text', text: 'secret words' }], api: 'x', provider: o.provider || 'anthropic',
    model: o.model || 'claude-opus-5-5', responseId: o.rid, timestamp: o.mts ?? 1793926800000, stopReason: 'stop',
    usage: { input: 10, output: 20, cacheRead: 300, cacheWrite: 40, totalTokens: 370, cost: { total: 0 }, ...o.usage } } }) + '\n';

test('omo: assistant entries of ~/.omo/agent/sessions and ~/.omo/sessions by model (Claude, Codex, other), login unknown, copies once', (t) => {
  const s = setup(t);
  const h = s.home('ej');
  const dir = path.join(h, '.omo', 'agent', 'sessions', '--home-ej-project-a--');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(h, '.omo', 'auth.json'), JSON.stringify({ anthropic: { type: 'oauth', access: 'SECRET-TOKEN' } }));
  const p = path.join(dir, '2026-11-06T01-00-00-000Z_s1.jsonl');
  fs.writeFileSync(p, JSON.stringify({ type: 'session', id: 's1', timestamp: '2026-11-06T01:00:00Z', cwd: '/secret/cwd' }) + '\n'
    + JSON.stringify({ type: 'message', id: 'u1', timestamp: '2026-11-06T01:00:00Z', message: { role: 'user', content: 'secret words' } }) + '\n'
    + omoMsg({ rid: 'msg_1', usage: { cacheWrite: 40, cacheWrite1h: 30 } })
    + omoMsg({ id: 'e2', provider: 'openai-codex', model: 'gpt-6.1-sol', rid: 'resp_1' })
    + omoMsg({ id: 'e3', provider: 'github-copilot', model: 'claude-sonnet-5-5', mts: 1793926800001 })
    + omoMsg({ id: 'e4', provider: 'openrouter', model: 'moonshotai/kimi-k3', mts: 1793926800002 })
    + omoMsg({ id: 'e7', provider: 'amazon-bedrock', model: 'us.anthropic.claude-sonnet-5-5-20261001-v1:0', rid: 'b1' })
    + omoMsg({ id: 'e8', provider: 'github-copilot', model: 'claude-sonnet-5.5', mts: 1793926800003 })
    + omoMsg({ id: 'e9', provider: 'local', model: 'qwen9', rid: 'same', mts: 1793926800004 })
    + omoMsg({ id: 'e10', provider: 'local', model: 'qwen9', rid: 'same', mts: 1793926800005 }) // a gateway that repeats its id
    + omoMsg({ id: 'e5', rid: 'msg_0', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }) // aborted: no usage
    + JSON.stringify({ type: 'message', id: 't1', timestamp: '2026-11-06T01:00:00Z', message: { role: 'toolResult', usage: { input: 5 } } }) + '\n');
  s.run();
  const days = raw(s, 'users/ej.json').days['2026-11-06'];
  assert.deepStrictEqual(Object.keys(days).sort(), ['claude', 'codex', 'other']);
  assert.deepStrictEqual(days.claude.unknown.ej['.omo'], { 'claude-opus-5-5': [1, 10, 20, 300, 10, 30], 'claude-sonnet-5-5': [2, 20, 40, 600, 80, 0], 'claude-sonnet-5-5-20261001-v1:0': [1, 10, 20, 300, 40, 0] });
  assert.deepStrictEqual(days.codex.unknown.ej['.omo'], { 'gpt-6.1-sol': [1, 10, 20, 300, 40, 0] });
  assert.deepStrictEqual(days.other.unknown.ej['.omo'], { 'kimi-k3': [1, 10, 20, 300, 40, 0], qwen9: [2, 20, 40, 600, 80, 0] });
  // A fork copies the entries into a new session file: each response still counts once; appended ones count.
  fs.copyFileSync(p, path.join(dir, '2026-11-06T02-00-00-000Z_s2.jsonl'));
  fs.appendFileSync(p, omoMsg({ id: 'e6', rid: 'msg_2' }));
  const out = s.run(NOW + 60);
  assert.strictEqual(total(out.days, 'ej', '.omo')[0], 9);
  const flat = path.join(h, '.omo', 'sessions', '--x--');
  fs.mkdirSync(flat, { recursive: true });
  fs.writeFileSync(path.join(flat, 'f.jsonl'), omoMsg({ id: 'f1', rid: 'msg_flat' }));
  assert.strictEqual(total(s.run(NOW + 120).days, 'ej', '.omo')[0], 10);
  // A symlinked ~/.omo/agent is not followed.
  const elsewhere = path.join(s.root, 'elsewhere');
  fs.mkdirSync(path.join(elsewhere, 'sessions', '--y--'), { recursive: true });
  fs.writeFileSync(path.join(elsewhere, 'sessions', '--y--', 'y.jsonl'), omoMsg({ id: 'y1', rid: 'msg_link' }));
  const h2 = s.home('ej2');
  fs.mkdirSync(path.join(h2, '.omo'));
  fs.symlinkSync(elsewhere, path.join(h2, '.omo', 'agent'));
  assert.deepStrictEqual(total(s.run(NOW + 180).days, 'ej2'), [0, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual(raw(s, 'usage.json').days, {}, 'omo is never a shared login');
  assert.doesNotMatch(allText(s), /secret words|SECRET|secret\/cwd/);
});

// omo's subscription logins (~/.omo/agent/auth.json): ChatGPT's from its access token, Claude's from its accounts'
// profile; only the e-mail is taken. A response counts for the login of its provider; other providers stay unknown.
const omoAuth = (home, o) => {
  fs.mkdirSync(path.join(home, '.omo', 'agent'), { recursive: true });
  fs.writeFileSync(path.join(home, '.omo', 'agent', 'auth.json'), JSON.stringify(o));
};
const omoAnthropic = (...emails) => ({ type: 'oauth', access: 'SECRET-A', refresh: 'SECRET-R', expires: 1,
  accounts: emails.map((e, i) => ({ name: `a${i}`, source: 'login', profile: { email: e, orgName: `${e}'s Organization` } })) });

test('omo: a subscription provider\'s responses count for its login, shared from when it was first seen', (t) => {
  const s = setup(t);
  const h = s.home('ej');
  omoAuth(h, { 'chatgpt-subscription': { type: 'oauth', access: jwt({ 'https://api.openai.com/profile': { email: 'Team@Example.com' } }), refresh: 'SECRET-R', expires: 1, accountId: 'SECRET-ID' },
    'anthropic-subscription': omoAnthropic('team@example.com', 'TEAM@example.com') });
  const dir = path.join(h, '.omo', 'agent', 'sessions', '--a--');
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 's.jsonl');
  fs.writeFileSync(p, omoMsg({ id: 'o1', provider: 'chatgpt-subscription', model: 'gpt-6.1-sol', rid: 'r_old', ts: at(-9000) }));
  const sh = ['--shared-login', 'team@example.com'];
  s.run(NOW - 7200, sh);
  assert.deepStrictEqual(raw(s, 'usage.json').days, {}, 'written before the login was first seen: personal');
  fs.appendFileSync(p, omoMsg({ id: 'o2', provider: 'chatgpt-subscription', model: 'gpt-6.1-sol', rid: 'r1', ts: at(-3000) })
    + omoMsg({ id: 'o3', provider: 'anthropic-subscription', model: 'claude-opus-5-5', rid: 'r2', ts: at(-3000) })
    + omoMsg({ id: 'o4', provider: 'openai', model: 'gpt-6.1-sol', rid: 'r3', ts: at(-3000) })
    + omoMsg({ id: 'o5', provider: 'github-copilot', model: 'claude-sonnet-5-5', rid: 'r4', ts: at(-3000) }));
  s.run(NOW, sh);
  assert.deepStrictEqual(loginsIn(raw(s, 'usage.json'), 'ej'), { 'codex:team@example.com': 1, 'claude:team@example.com': 1 });
  assert.deepStrictEqual(loginsIn(raw(s, 'users/ej.json'), 'ej'), { 'codex:unknown': 2, 'claude:unknown': 1 }, 'the old one, an API key provider, Copilot');
  // Claude accounts of different e-mails: the response's account is not known.
  omoAuth(h, { 'anthropic-subscription': omoAnthropic('team@example.com', 'me@example.com') });
  fs.appendFileSync(p, omoMsg({ id: 'o6', provider: 'anthropic-subscription', model: 'claude-opus-5-5', rid: 'r5', ts: at(30) }));
  s.run(NOW + 60, sh);
  assert.strictEqual(loginsIn(raw(s, 'usage.json'), 'ej')['claude:team@example.com'], 1);
  assert.strictEqual(loginsIn(raw(s, 'users/ej.json'), 'ej')['claude:unknown'], 2);
  assert.doesNotMatch(allText(s), /SECRET|Organization/);
});

test('--extra-home: a container home inside the account\'s home counts for it; one outside is not read', (t) => {
  const s = setup(t);
  const h = s.home('ej');
  const box = path.join(h, 'project', '.orca-server', 'state', 'home');
  const sess = path.join(box, '.omo', 'agent', 'sessions', '--home-ej-project-a--');
  fs.mkdirSync(sess, { recursive: true });
  fs.writeFileSync(path.join(sess, 'a.jsonl'), omoMsg({ id: 'x1', rid: 'msg_box' }));
  s.file(box, '.claude', 'b.jsonl', [line('BOX')]);
  claudeLogin(path.join(box, '.claude.json'), 'box@example.com');
  // The same relative path in the account's own home is another file.
  const own = path.join(h, '.omo', 'agent', 'sessions', '--home-ej-project-a--');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'a.jsonl'), omoMsg({ id: 'x2', rid: 'msg_own' }));
  const outside = path.join(s.root, 'elsewhere');
  fs.mkdirSync(path.join(outside, '.claude', 'projects', 'p'), { recursive: true });
  fs.writeFileSync(path.join(outside, '.claude', 'projects', 'p', 'c.jsonl'), line('OUT'));
  const out = s.run(NOW, ['--extra-home', `ej=${box}`, '--extra-home', `ej=${outside}`]);
  assert.deepStrictEqual(total(out.days, 'ej', '.omo').slice(0, 1), [2]);
  assert.deepStrictEqual(total(out.days, 'ej', '.claude').slice(0, 1), [1]);
  assert.match(s.last.err, /an --extra-home outside .* is not read/);
  assert.ok(raw(s, 'users/ej.json').days['2026-11-06'].claude['box@example.com'], 'the container folder has its own login');
  const keys = () => Object.keys(raw(s, 'state.json').users.ej.files).filter((f) => f.startsWith('@'));
  assert.ok(keys().length === 2 && keys().every((f) => /^@[0-9a-f]{8}\/\.(omo|claude)\//.test(f)), keys().join());
  // Appended later, and another extra home listed first: the box keeps its @<id>/ files and reads on.
  const before = keys().sort();
  fs.appendFileSync(path.join(sess, 'a.jsonl'), omoMsg({ id: 'x3', rid: 'msg_box2' }));
  const other = path.join(h, 'other-box');
  fs.mkdirSync(other);
  assert.strictEqual(total(s.run(NOW + 60, ['--extra-home', `ej=${other}`, '--extra-home', `ej=${box}`]).days, 'ej', '.omo')[0], 3);
  assert.deepStrictEqual(keys().sort(), before);
  // Odd ones are logged and left out; the run goes on (exit 0) and still reads the account.
  s.run(NOW + 120, ['--extra-home', 'ej=relative/path', '--extra-home', 'ej', '--extra-home', 'ej=/a/../b', '--extra-home', `ej=${box}`]);
  assert.strictEqual((s.last.err.match(/left out/g) || []).length, 3);
  // A symlink as the extra home is not followed.
  const s2 = setup(t);
  const h2 = s2.home('ej');
  fs.symlinkSync(box, path.join(h2, 'link'));
  assert.deepStrictEqual(total(s2.run(NOW, ['--extra-home', `ej=${path.join(h2, 'link')}`]).days, 'ej'), [0, 0, 0, 0, 0, 0]);
  assert.match(s2.last.err, /is not a directory; not read/);
});

test('the server Python scripts parse as Python 3.9 (RHEL 9)', () => {
  const dir = path.join(__dirname, '..', '..', 'server');
  for (const f of ['wa-usage', 'wa-audit', 'wa-shared-login', 'statusline.py', 'toast-log.py', 'codex_fallback.py']) {
    const r = spawnSync('python3', ['-I', '-c', 'import ast, sys; ast.parse(open(sys.argv[1], encoding="utf-8").read(), feature_version=(3, 9))',
      path.join(dir, f)], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `${f}: ${r.stderr}`);
  }
});
