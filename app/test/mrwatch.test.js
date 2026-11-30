// lib/mrwatch.js: 내 MR pipeline watch against a fake GitLab (no network).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const M = require('../lib/mrwatch');

const HOST = 'git.example';
const url = (p) => `https://${HOST}/${p}`;

// A fake GitLab: open MRs, their details and the pipelines of a ref + sha, changed by the test between rounds.
function fakeApi() {
  const st = { me: 'me', open: [], details: new Map(), pipes: new Map(), calls: [], fail: null };
  const api = {
    host: HOST,
    async get(path, query) {
      st.calls.push(path);
      if (st.fail) throw new Error(st.fail);
      if (path === '/user') return { username: st.me };
      if (path === '/merge_requests') {
        assert.deepStrictEqual({ scope: query.scope, state: query.state }, { scope: 'created_by_me', state: 'opened' });
        return st.open;
      }
      let m = /^\/projects\/(\d+)\/merge_requests\/(\d+)$/.exec(path);
      if (m) return st.details.get(`${m[1]}!${m[2]}`) || null;
      m = /^\/projects\/(\d+)\/pipelines$/.exec(path);
      if (m) return st.pipes.get(`${m[1]}:${query.ref}:${query.sha}`) || [];
      throw new Error('unexpected ' + path);
    },
  };
  return { st, api };
}

const mr = (pid, iid, sha, extra = {}) => ({ project_id: pid, iid, sha, title: `MR ${iid}`, source_branch: `feature/ID-${iid}`, target_branch: 'dev',
  web_url: url(`g/p/-/merge_requests/${iid}`), references: { full: `g/p!${iid}` }, ...extra });
const pipe = (id, status, extra = {}) => ({ id, status, sha: 'a'.repeat(40), web_url: url(`g/p/-/pipelines/${id}`), ...extra });

function watch(api, clock = { t: 0 }) {
  const notes = [];
  const states = [];
  const w = new M.MrWatch({ api: () => api, notify: (n) => notes.push(n), onState: (s) => states.push(s), now: () => clock.t, setTimer: () => null, clearTimer: () => {} });
  return { w, notes, states, clock };
}

test('the delay: 60 s while something runs, slower when idle, a backoff on errors', () => {
  assert.strictEqual(M.nextDelay({ active: true }), 60000);
  assert.strictEqual(M.nextDelay({ idle: 1 }), 120000);
  assert.strictEqual(M.nextDelay({ idle: 2 }), 240000);
  assert.strictEqual(M.nextDelay({ idle: 3 }), 480000);
  assert.strictEqual(M.nextDelay({ idle: 9 }), M.IDLE_MAX_MS);
  assert.strictEqual(M.nextDelay({ active: true, errors: 1 }), 120000, 'errors win over active');
  assert.strictEqual(M.nextDelay({ errors: 30 }), M.ERROR_MAX_MS);
});

test('page links: https on the GitLab host only', () => {
  assert.strictEqual(M.safeUrl(url('a/-/pipelines/1'), HOST), url('a/-/pipelines/1'));
  for (const bad of ['http://git.example/a', 'https://evil.example/a', 'https://u:p@git.example/a', 'javascript:alert(1)', null]) {
    assert.strictEqual(M.safeUrl(bad, HOST), null, String(bad));
  }
});

test('a pipeline that ends is announced once; ones over at the first look are only remembered', async () => {
  const { st, api } = fakeApi();
  st.open = [mr(1, 10, 's1'), mr(1, 11, 't1')];
  st.details.set('1!10', { head_pipeline: pipe(100, 'success') });
  st.details.set('1!11', { head_pipeline: pipe(101, 'running') });
  const { w, notes, states } = watch(api);
  await w.round();
  assert.deepStrictEqual(notes, [], 'the first look announces nothing');
  assert.strictEqual(states.at(-1).active, true);
  assert.strictEqual(w.delay(), 60000);
  // Next round: only the running one is asked again (the ended one has the same head commit).
  st.calls = [];
  st.details.set('1!11', { head_pipeline: pipe(101, 'failed') });
  await w.round();
  assert.deepStrictEqual(st.calls, ['/merge_requests', '/projects/1/merge_requests/11']);
  assert.deepStrictEqual(notes.map((n) => [n.pipelineId, n.status, n.kind, n.branch, n.url]), [[101, 'failed', 'mr', 'feature/ID-11', url('g/p/-/pipelines/101')]]);
  assert.strictEqual(states.at(-1).unseen, 1);
  await w.round();
  assert.strictEqual(notes.length, 1, 'not again');
  assert.strictEqual(w.delay(), 240000, 'nothing runs: idle backoff');
  w.seen();
  assert.strictEqual(states.at(-1).unseen, 0);
});

test('a new push to an MR: its new head pipeline is read and announced, even when it ended between two rounds', async () => {
  const { st, api } = fakeApi();
  st.open = [mr(1, 10, 's1')];
  st.details.set('1!10', { head_pipeline: pipe(100, 'success') });
  const { w, notes } = watch(api);
  await w.round();
  st.open = [mr(1, 10, 's2')];
  st.details.set('1!10', { head_pipeline: pipe(105, 'canceled') });
  await w.round();
  assert.deepStrictEqual(notes.map((n) => [n.pipelineId, n.status]), [[105, 'canceled']]);
});

test('a merge made by me: the push pipeline of the merge commit on the target branch', async () => {
  const { st, api } = fakeApi();
  const clock = { t: 0 };
  st.open = [mr(2, 20, 's1')];
  st.details.set('2!20', { head_pipeline: pipe(200, 'success') });
  const { w, notes, states } = watch(api, clock);
  await w.round();
  st.open = [];
  st.details.set('2!20', { state: 'merged', merged_by: { username: 'me' }, merge_commit_sha: null, squash_commit_sha: 'b'.repeat(40), target_branch: 'dev' });
  await w.round();
  assert.strictEqual(states.at(-1).rows[0].kind, 'merged');
  assert.strictEqual(w.delay(), 60000, 'awaiting the push pipeline');
  st.pipes.set(`2:dev:${'b'.repeat(40)}`, [pipe(300, 'running')]);
  await w.round();
  st.pipes.set(`2:dev:${'b'.repeat(40)}`, [pipe(300, 'success')]);
  await w.round();
  assert.deepStrictEqual(notes.map((n) => [n.pipelineId, n.status, n.kind, n.branch]), [[300, 'success', 'merged', 'dev']]);
  st.calls = [];
  await w.round();
  assert.deepStrictEqual(st.calls, ['/merge_requests'], 'an ended push pipeline is not asked again');
  clock.t += M.MERGED_KEEP_MS + 1;
  await w.round();
  assert.deepStrictEqual(states.at(-1).rows, [], 'dropped an hour later');
});

test('merged by someone else, or closed: not followed; a push pipeline that never comes is given up', async () => {
  const { st, api } = fakeApi();
  const clock = { t: 0 };
  st.open = [mr(3, 30, 's1'), mr(3, 31, 's2'), mr(3, 32, 's3')];
  const { w, states } = watch(api, clock);
  await w.round();
  st.open = [];
  st.details.set('3!30', { state: 'merged', merged_by: { username: 'other' }, merge_commit_sha: 'c'.repeat(40) });
  st.details.set('3!31', { state: 'closed' });
  st.details.set('3!32', { state: 'merged', merged_by: { username: 'me' }, merge_commit_sha: 'd'.repeat(40), target_branch: 'dev' });
  await w.round();
  assert.deepStrictEqual(states.at(-1).rows.map((r) => r.key), ['3!32']);
  clock.t += M.PUSH_WAIT_MS + 1;
  await w.round();
  assert.deepStrictEqual(states.at(-1).rows, []);
});

test('errors back off and keep the list; a reset forgets everything', async () => {
  const { st, api } = fakeApi();
  st.open = [mr(1, 10, 's1')];
  st.details.set('1!10', { head_pipeline: pipe(100, 'running') });
  const { w, states } = watch(api);
  await w.round();
  st.fail = 'GitLab GET returned HTTP 429';
  await w.round();
  assert.strictEqual(states.at(-1).error, 'GitLab GET returned HTTP 429');
  assert.strictEqual(states.at(-1).rows.length, 1);
  assert.strictEqual(w.delay(), 120000);
  await w.round();
  assert.strictEqual(w.delay(), 240000);
  w.reset();
  assert.deepStrictEqual(w.state().rows, []);
  assert.strictEqual(w.delay(), M.IDLE_MS);
});

test('details per round are capped; links outside the GitLab host are dropped', async () => {
  const { st, api } = fakeApi();
  st.open = Array.from({ length: 15 }, (_, i) => mr(1, i + 1, 's'));
  st.open[0].web_url = 'https://evil.example/x';
  const { w, states } = watch(api);
  await w.round();
  assert.strictEqual(st.calls.filter((c) => /merge_requests\/\d+$/.test(c)).length, M.DETAIL_CAP);
  assert.strictEqual(states.at(-1).rows[0].url, null);
  st.calls = [];
  await w.round();
  assert.strictEqual(st.calls.filter((c) => /merge_requests\/\d+$/.test(c)).length, M.DETAIL_CAP, 'the rest (no pipeline yet) next');
});

test('not connected: nothing is asked, the timer keeps going slowly', async () => {
  const notes = [];
  const w = new M.MrWatch({ api: () => null, notify: (n) => notes.push(n), setTimer: () => null, clearTimer: () => {} });
  await w.round();
  assert.deepStrictEqual(w.state().rows, []);
  assert.strictEqual(w.state().error, null);
});

test('more open MRs than DETAIL_CAP at the start: their old pipelines are not announced a round later', async () => {
  const { st, api } = fakeApi();
  st.open = Array.from({ length: 15 }, (_, i) => mr(1, i + 1, 's'));
  for (let i = 1; i <= 15; i++) st.details.set(`1!${i}`, { head_pipeline: pipe(500 + i, 'success') });
  const { w, notes } = watch(api);
  await w.round();
  await w.round();
  await w.round();
  assert.deepStrictEqual(notes, []);
  // A real change after the baseline still is news.
  st.open[14] = mr(1, 15, 's2');
  st.details.set('1!15', { head_pipeline: pipe(600, 'failed') });
  await w.round();
  assert.deepStrictEqual(notes.map((n) => n.pipelineId), [600]);
});

test('a 401 stops the watch until a new connection', async () => {
  const { st, api } = fakeApi();
  let timers = 0;
  const w = new M.MrWatch({ api: () => api, setTimer: () => { timers++; return null; }, clearTimer: () => {} });
  w.start();
  st.fail = 'GitLab GET returned HTTP 401';
  await w.tick();
  assert.strictEqual(w.state().auth, true);
  assert.strictEqual(w.running, false);
  const before = timers;
  w.kick();
  assert.strictEqual(timers, before, 'no next round');
  w.reset();
  assert.strictEqual(w.state().auth, false);
});

test('a reset during a round: no second round meanwhile, and the new connection\'s round follows at once', async () => {
  const { st, api } = fakeApi();
  let release;
  const gate = new Promise((r) => { release = r; });
  let calls = 0;
  const slow = { host: HOST, get: async (p, q) => { calls++; if (calls === 1) await gate; return api.get(p, q); } };
  const delays = [];
  const w = new M.MrWatch({ api: () => slow, setTimer: (fn, ms) => { delays.push(ms); return null; }, clearTimer: () => {} });
  st.open = [];
  w.running = true;
  const t1 = w.tick();
  w.reset();
  w.running = true;
  const second = w.round();
  assert.strictEqual(second, w.busy, 'the running round is handed out, none started beside it');
  const t2 = w.tick();
  release();
  await Promise.all([t1, t2]);
  assert.deepStrictEqual(delays, [0], 'the new connection asks right after the old round ends');
});
