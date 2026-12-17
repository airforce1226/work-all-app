// lib/groupmrs.js: 전체 MR (every open MR of the GitLab group) against a fake GitLab (no network): paging and its cap,
// the pipeline read per MR only when it can have changed, the concurrency bound, the shared read and its rate limit,
// the not-connected note.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const G = require('../lib/groupmrs');

const HOST = 'git.example';

function fakeApi({ total = 3, delay = 0 } = {}) {
  const st = { total, calls: [], live: 0, peak: 0, pipes: new Map(), updated: new Map(), shas: new Map(), fail: null, defaults: { 1: 'main', 2: 'dev' }, gate: null,
    merged: [], mergePipes: new Map(), queries: [] };
  const mr = (i) => ({ project_id: 1 + (i % 2), iid: 100 + i, title: i === 0 ? 'Draft: wip' : `MR ${i}`, draft: i === 0,
    references: { full: `g/p${1 + (i % 2)}!${100 + i}` }, author: { name: `사람${i}`, username: `u${i}` },
    created_at: '2026-12-03T00:00:00Z', updated_at: st.updated.get(i) || '2026-12-03T01:00:00Z', sha: st.shas.get(i) || 'a'.repeat(40),
    target_branch: i % 3 === 0 ? 'main' : 'dev', web_url: `https://${HOST}/g/p/-/merge_requests/${100 + i}`,
    ...(i === 1 ? { assignees: [{ name: '담당 하나', username: 'a1' }, { username: 'a2' }, null], detailed_merge_status: 'not_approved' } : {}),
    ...(i === 2 ? { has_conflicts: true, detailed_merge_status: 'mergeable', labels: ['dependencies', 'Renovate'] } : {}),
    ...(i === 1 ? { labels: ['bug'], source_branch: 'renovate/by-hand' } : {}) });
  const api = {
    host: HOST,
    async get(path, query) {
      st.calls.push(query && query.state === 'merged' ? path + '?merged' : path);
      st.queries.push([path, query]);
      st.live++;
      st.peak = Math.max(st.peak, st.live);
      try {
        if (delay) await new Promise((r) => setTimeout(r, delay));
        if (st.gate) await st.gate;
        if (st.fail) throw new Error(st.fail);
        if (path === '/groups/g/merge_requests' && query.state === 'merged') {
          assert.deepStrictEqual([query.order_by, query.sort, query.per_page], ['updated_at', 'desc', G.MERGED_PER_PAGE]);
          assert.ok(Number.isFinite(Date.parse(query.updated_after)));
          return st.merged;
        }
        if (path === '/groups/g/merge_requests') {
          assert.deepStrictEqual([query.state, query.order_by, query.sort, query.per_page], ['opened', 'updated_at', 'desc', G.PER_PAGE]);
          const from = (query.page - 1) * G.PER_PAGE;
          return Array.from({ length: Math.max(0, Math.min(G.PER_PAGE, st.total - from)) }, (_, k) => mr(from + k));
        }
        let m = /^\/projects\/(\d+)$/.exec(path);
        if (m) return { default_branch: st.defaults[m[1]] };
        m = /^\/projects\/(\d+)\/pipelines$/.exec(path);
        if (m) return st.mergePipes.get(`${query.sha}:${query.ref || '*'}`) || [];
        m = /^\/projects\/(\d+)\/merge_requests\/(\d+)$/.exec(path);
        if (m) {
          const s = st.pipes.get(Number(m[2]) - 100);
          return { iid: Number(m[2]), head_pipeline: s === undefined ? { status: 'success' } : s };
        }
        throw new Error('unexpected ' + path);
      } finally { st.live--; }
    },
  };
  return { st, api };
}

const details = (st) => st.calls.filter((c) => /merge_requests\/\d+$/.test(c)).length;

test('groupOf: the top namespace most projects share, never a fixed name', () => {
  assert.strictEqual(G.groupOf({ a: { path: 'team/a' }, b: { path: 'team/b' }, c: { path: 'other/c' } }), 'team');
  assert.strictEqual(G.groupOf({ a: { path: 'x/a' }, b: { path: 'w/b' } }), 'w', 'a tie: the first by name');
  assert.strictEqual(G.groupOf({}), null);
  assert.strictEqual(G.groupOf(null), null);
});

test('pipelineOf: GitLab statuses as the icons know them', () => {
  assert.strictEqual(G.pipelineOf({ status: 'success' }), 'success');
  assert.strictEqual(G.pipelineOf({ status: 'success', detailed_status: { group: 'success-with-warnings' } }), 'warning');
  assert.strictEqual(G.pipelineOf({ status: 'waiting_for_resource' }), 'pending');
  assert.strictEqual(G.pipelineOf({ status: 'running' }), 'running');
  assert.strictEqual(G.pipelineOf(null), null);
});

test('the list: rows as the GitLab page shows them, default target known per project, links on the GitLab host only', async () => {
  const { st, api } = fakeApi({ total: 3 });
  st.pipes.set(1, { status: 'failed' });
  st.pipes.set(2, null);
  const g = new G.GroupMrs({ api: () => api, group: () => 'g', now: () => 0 });
  const v = await g.get();
  assert.strictEqual(v.group, 'g');
  assert.strictEqual(v.connected, true);
  assert.strictEqual(v.items.length, 3);
  assert.deepStrictEqual(v.items[0], { title: 'wip', draft: true, renovate: false, ref: 'g/p1!100', author: '사람0', assignees: [], mergeStatus: null, created: Date.parse('2026-12-03T00:00:00Z'),
    updated: Date.parse('2026-12-03T01:00:00Z'), target: 'main', defaultTarget: true, pipeline: 'success', url: `https://${HOST}/g/p/-/merge_requests/100` });
  assert.deepStrictEqual(v.items.map((r) => [r.target, r.defaultTarget, r.pipeline]), [['main', true, 'success'], ['dev', true, 'failed'], ['dev', false, null]]);
  assert.strictEqual(st.calls.filter((c) => /^\/projects\/\d+$/.test(c)).length, 2, 'each project once');
});

test('assignees and GitLab\'s merge status: names (or usernames) of the assignees, a conflict over the rest, odd words dropped', async () => {
  const { api } = fakeApi({ total: 3 });
  const g = new G.GroupMrs({ api: () => api, group: () => 'g', now: () => 0 });
  const v = await g.get();
  assert.deepStrictEqual(v.items.map((r) => [r.assignees, r.mergeStatus]), [[[], null], [['담당 하나', 'a2'], 'not_approved'], [[], 'conflict']]);
  assert.deepStrictEqual(G.people(Array.from({ length: 9 }, (_, i) => ({ name: `n${i}` }))).length, 5);
  assert.deepStrictEqual([G.mergeWord('need_rebase'), G.mergeWord('Bad Word'), G.mergeWord(3)], ['need_rebase', null, null]);
});

test('paging: 50 a page, at most 100 MRs', async () => {
  const { st, api } = fakeApi({ total: 180 });
  const g = new G.GroupMrs({ api: () => api, group: () => 'g', now: () => 0 });
  const v = await g.get();
  assert.strictEqual(v.items.length, G.MAX_ITEMS);
  assert.strictEqual(st.calls.filter((c) => c === '/groups/g/merge_requests').length, 2);
  const s2 = fakeApi({ total: 30 });
  await new G.GroupMrs({ api: () => s2.api, group: () => 'g', now: () => 0 }).get();
  assert.strictEqual(s2.st.calls.filter((c) => c === '/groups/g/merge_requests').length, 1, 'a short page is the last');
});

test('details: at most ten at a time', async () => {
  const { st, api } = fakeApi({ total: 40, delay: 5 });
  await new G.GroupMrs({ api: () => api, group: () => 'g', now: () => 0 }).get();
  assert.strictEqual(details(st), 40);
  assert.ok(st.peak <= G.DETAIL_CONCURRENCY && st.peak > 1, `peak ${st.peak}`);
});

test('the pipeline is read again only when the MR changed or its pipeline had not ended', async () => {
  const clock = { t: 0 };
  const { st, api } = fakeApi({ total: 4 });
  st.pipes.set(1, { status: 'running' });
  const g = new G.GroupMrs({ api: () => api, group: () => 'g', now: () => clock.t });
  await g.get();
  assert.strictEqual(details(st), 4);
  st.calls.length = 0;
  st.updated.set(2, '2026-12-03T02:00:00Z');
  st.pipes.set(1, { status: 'success' });
  clock.t += G.FRESH_MS;
  const v = await g.get();
  assert.deepStrictEqual(st.calls.filter((c) => /merge_requests\/\d+$/.test(c)).sort(), ['/projects/1/merge_requests/102', '/projects/2/merge_requests/101'],
    'the running one and the updated one');
  assert.strictEqual(v.items[1].pipeline, 'success');
  assert.ok(!st.calls.some((c) => /^\/projects\/\d+$/.test(c)), 'default branches are kept');
});

test('one read for every device: reused for a minute, a refresh reads again unless the last read is under ten seconds old', async () => {
  const clock = { t: 0 };
  const { st, api } = fakeApi({ total: 2, delay: 5 });
  const g = new G.GroupMrs({ api: () => api, group: () => 'g', now: () => clock.t });
  const lists = () => st.calls.filter((c) => c === '/groups/g/merge_requests').length;
  await Promise.all([g.get(), g.get(), g.get({ refresh: true })]);
  assert.strictEqual(lists(), 1, 'reads never overlap');
  clock.t += 5000;
  await g.get({ refresh: true });
  assert.strictEqual(lists(), 1, 'a refresh within ten seconds');
  clock.t += 6000;
  await g.get();
  assert.strictEqual(lists(), 1, 'under a minute: the last read');
  await g.get({ refresh: true });
  assert.strictEqual(lists(), 2, 'a refresh after ten seconds');
  clock.t += G.FRESH_MS;
  await g.get();
  assert.strictEqual(lists(), 3);
});

test('not connected, no group, a failed read, another connection', async () => {
  let api = null;
  let group = 'g';
  const clock = { t: 0 };
  const g = new G.GroupMrs({ api: () => api, group: () => group, now: () => clock.t });
  assert.deepStrictEqual(await g.get(), { group: 'g', at: null, connected: false, note: G.NOT_CONNECTED, error: null, items: [], merged: [] });
  const a = fakeApi({ total: 2 });
  api = a.api;
  group = null;
  assert.strictEqual((await g.get()).note, G.NO_GROUP);
  group = 'g';
  const ok = await g.get();
  assert.strictEqual(ok.items.length, 2);
  a.st.fail = 'GitLab GET returned HTTP 401';
  clock.t += G.FRESH_MS;
  const bad = await g.get();
  assert.match(bad.error, /토큰이 만료/);
  assert.strictEqual(bad.items.length, 2, 'the last list stays with the error');
  api = fakeApi({ total: 1 }).api;
  const other = await g.get();
  assert.strictEqual(other.items.length, 1, 'another connection reads its own list at once');
  assert.strictEqual(other.error, null);
});

test('a finished pipeline is read again when the head commit changed or after five minutes (a retry does not touch the MR)', async () => {
  const clock = { t: 0 };
  const { st, api } = fakeApi({ total: 3 });
  st.pipes.set(0, { status: 'failed' });
  const g = new G.GroupMrs({ api: () => api, group: () => 'g', now: () => clock.t });
  await g.get();
  st.calls.length = 0;
  st.shas.set(1, 'b'.repeat(40));
  clock.t += G.FRESH_MS;
  await g.get();
  assert.deepStrictEqual(st.calls.filter((c) => /merge_requests\/\d+$/.test(c)), ['/projects/2/merge_requests/101'], 'only the one with a new head commit');
  st.calls.length = 0;
  st.pipes.set(0, { status: 'success' }); // the failed pipeline retried: the MR itself unchanged
  clock.t += G.DONE_MS;
  const v = await g.get();
  assert.strictEqual(details(st), 3, 'every ended pipeline is read again after five minutes');
  assert.strictEqual(v.items[0].pipeline, 'success');
});

test('a read of a group (or connection) left meanwhile writes nothing', async () => {
  const { st, api } = fakeApi({ total: 2 });
  let group = 'g';
  let open;
  st.gate = new Promise((r) => { open = r; });
  const g = new G.GroupMrs({ api: () => api, group: () => group, now: () => 0 });
  const first = g.get();
  await new Promise((r) => setTimeout(r, 5));
  group = 'h';
  st.gate = null;
  const other = g.get(); // another group: its own read
  open();
  await first;
  await other.catch(() => {});
  assert.strictEqual(g.group, 'h');
  assert.ok(!g.items.some((r) => r.ref.startsWith('g/')), 'the old group\'s rows are not in the new group\'s state');
});

test('errors in plain Korean for the MR list, never English', () => {
  assert.match(G.errorText('GitLab GET returned HTTP 403', 'g'), /권한이 없습니다/);
  assert.match(G.errorText('GitLab GET returned HTTP 404', 'g'), /g 그룹을 찾지 못했습니다/);
  assert.match(G.errorText('GitLab GET returned HTTP 502', 'g'), /서버가 지금 답하지 못합니다/);
  assert.match(G.errorText('GitLab connection failed (ENOTFOUND); check status', 'g'), /닿지 못했습니다 \(ENOTFOUND\)/);
  for (const m of ['GitLab redirect refused; check gitlab_url', 'Unexpected token < in JSON', 'GitLab GET returned HTTP 418']) {
    const t = G.errorText(m, 'g');
    assert.ok(!/[A-Za-z]{4,}/.test(t.replace('GitLab', '')), t);
  }
});

const mergedMr = (iid, extra = {}) => ({ project_id: 1, iid, title: `merged ${iid}`, references: { full: `g/p1!${iid}` }, author: { name: '머지한 사람' },
  created_at: '2026-12-02T00:00:00Z', updated_at: '2026-12-03T01:00:00Z', merged_at: '2026-12-03T01:00:00Z', target_branch: 'main',
  sha: 'h'.repeat(40), merge_commit_sha: null, squash_commit_sha: null, web_url: `https://${HOST}/g/p1/-/merge_requests/${iid}`, ...extra });
const pl = (id, status, ref = 'main') => [{ id, status, ref, web_url: `https://${HOST}/g/p1/-/pipelines/${id}` }];

test('merged: the merge result\'s pipeline (merge commit, else squash, else head sha) on the target branch only, only running or waiting ones kept', async () => {
  const { st, api } = fakeApi({ total: 2 });
  st.merged = [
    mergedMr(1, { squash_commit_sha: 's1', merge_commit_sha: 'm1' }),
    mergedMr(2, { merge_commit_sha: 'm2' }),
    mergedMr(3),
    mergedMr(4, { merge_commit_sha: 'm4' }),
    mergedMr(5, { merge_commit_sha: 'm5' }),
    mergedMr(6), // a fast-forward: the head commit on the target branch
  ];
  st.merged[5].sha = 'f6';
  st.mergePipes.set('m1:main', pl(11, 'running'));
  st.mergePipes.set('m2:main', pl(12, 'pending'));
  st.mergePipes.set(`${'h'.repeat(40)}:main`, pl(13, 'success'));
  st.mergePipes.set('m4:main', pl(14, 'failed'));
  st.mergePipes.set('m5:main', pl(15, 'running', 'feature/x')); // another ref's pipeline is not the merge's
  st.mergePipes.set('f6:main', pl(16, 'running'));
  const g = new G.GroupMrs({ api: () => api, group: () => 'g', now: () => Date.parse('2026-12-03T02:00:00Z') });
  const v = await g.get();
  assert.strictEqual(v.items.length, 2, 'items: the open MRs, as before');
  assert.ok(v.items.every((r) => !r.merged));
  assert.deepStrictEqual(v.merged.map((r) => [r.ref, r.pipeline, r.url]), [
    ['g/p1!1', 'running', `https://${HOST}/g/p1/-/pipelines/11`], ['g/p1!2', 'pending', `https://${HOST}/g/p1/-/pipelines/12`],
    ['g/p1!6', 'running', `https://${HOST}/g/p1/-/pipelines/16`]]);
  assert.deepStrictEqual([v.merged[0].merged, v.merged[0].mergedAt, v.merged[0].author], [true, Date.parse('2026-12-03T01:00:00Z'), '머지한 사람']);
  const shas = st.queries.filter(([p]) => /pipelines$/.test(p)).map(([, q]) => `${q.sha}:${q.ref || '*'}`);
  assert.ok(shas.includes('m1:main') && !shas.includes('s1:main'), 'the merge commit first: the target branch\'s push pipeline runs on it');
  assert.ok(shas.every((x) => x.endsWith(':main')), 'always on the target branch, never any ref');
  const after = st.queries.find(([, q]) => q && q.state === 'merged')[1].updated_after;
  assert.strictEqual(after, '2026-12-02T14:00:00.000Z', 'the last twelve hours');
});

test('merged: an ended pipeline is not read again (until the TTL) and leaves the list; a running one is read each time', async () => {
  const clock = { t: Date.parse('2026-12-03T02:00:00Z') };
  const { st, api } = fakeApi({ total: 0 });
  st.merged = [mergedMr(1, { merge_commit_sha: 'a1' }), mergedMr(2, { merge_commit_sha: 'a2' })];
  st.mergePipes.set('a1:main', pl(1, 'running'));
  st.mergePipes.set('a2:main', pl(2, 'success'));
  const g = new G.GroupMrs({ api: () => api, group: () => 'g', now: () => clock.t });
  const pipeReads = () => st.queries.filter(([p]) => /pipelines$/.test(p)).map(([, q]) => q.sha);
  assert.deepStrictEqual((await g.get()).merged.map((r) => r.ref), ['g/p1!1']);
  st.queries.length = 0;
  st.mergePipes.set('a1:main', pl(1, 'success'));
  clock.t += G.FRESH_MS;
  const v = await g.get();
  assert.deepStrictEqual(pipeReads(), ['a1'], 'the ended one is kept');
  assert.deepStrictEqual(v.merged, [], 'ended: out of the section');
  st.queries.length = 0;
  clock.t += G.FRESH_MS;
  await g.get();
  assert.deepStrictEqual(pipeReads(), [], 'both ended: nothing read');
  st.mergePipes.set('a2:main', pl(3, 'running')); // retried
  clock.t += G.DONE_MS;
  const w = await g.get();
  assert.deepStrictEqual(w.merged.map((r) => r.ref), ['g/p1!2'], 'after the TTL a retried pipeline shows again');
});

test('merged: a failed merged read keeps the open list and the last merged list', async () => {
  const { st, api } = fakeApi({ total: 1 });
  st.merged = [mergedMr(1, { merge_commit_sha: 'b1' })];
  st.mergePipes.set('b1:main', pl(1, 'running'));
  const clock = { t: 0 };
  const g = new G.GroupMrs({ api: () => api, group: () => 'g', now: () => clock.t });
  assert.strictEqual((await g.get()).merged.length, 1);
  st.merged = null; // not a list
  const orig = api.get;
  api.get = async (p, q) => { if (q && q.state === 'merged') throw new Error('GitLab GET returned HTTP 500'); return orig(p, q); };
  clock.t += G.FRESH_MS;
  const v = await g.get();
  assert.strictEqual(v.items.length, 1);
  assert.strictEqual(v.error, null);
  assert.strictEqual(v.merged.length, 1);
});

test('merged: no pipeline yet is asked again after a minute, not after the merge is ten minutes old; merges over twelve hours old are left out', async () => {
  const merged = Date.parse('2026-12-03T01:00:00Z');
  const clock = { t: merged + 60 * 1000 };
  const { st, api } = fakeApi({ total: 0 });
  st.merged = [mergedMr(1, { merge_commit_sha: 'n1' }), mergedMr(2, { merge_commit_sha: 'o2', merged_at: '2026-12-02T12:00:00Z' })];
  const g = new G.GroupMrs({ api: () => api, group: () => 'g', now: () => clock.t });
  const reads = () => st.queries.filter(([p]) => /pipelines$/.test(p)).map(([, q]) => q.sha);
  await g.get();
  assert.deepStrictEqual(reads(), ['n1'], 'the one merged thirteen hours ago (only commented on since) is not read');
  st.queries.length = 0;
  clock.t += 10 * 1000;
  await g.get({ refresh: true });
  assert.deepStrictEqual(reads(), [], 'none found: not asked again within a minute');
  clock.t += G.NONE_MS;
  await g.get();
  assert.deepStrictEqual(reads(), ['n1'], 'after a minute: asked again');
  st.queries.length = 0;
  clock.t = merged + G.NONE_GIVE_UP_MS + G.NONE_MS * 2;
  await g.get();
  assert.deepStrictEqual(reads(), [], 'ten minutes after the merge with none found: no more reads');
});

// pipeline(ref): the tablet's MR detail.
function pipeApi() {
  const st = { calls: [] };
  const open = { project_id: 1, iid: 5, title: 'o', references: { full: 'g/p!5' }, target_branch: 'dev', updated_at: '2026-12-03T01:00:00Z', sha: 'b'.repeat(40) };
  const done = { project_id: 1, iid: 6, title: 'm', references: { full: 'g/p!6' }, target_branch: 'dev', merged_at: new Date(1000).toISOString(),
    updated_at: '2026-12-03T01:00:00Z', merge_commit_sha: 'c'.repeat(40) };
  const api = {
    host: HOST,
    async get(path, query) {
      st.calls.push(path);
      if (path === '/groups/g/merge_requests') return query.state === 'merged' ? [done] : [open];
      if (path === '/projects/1') return { default_branch: 'dev' };
      if (path === '/projects/1/merge_requests/5') return { head_pipeline: { id: 70, status: 'running', ref: 'feature/x', sha: 'b'.repeat(40), source: 'merge_request_event',
        created_at: '2026-12-03T01:00:00Z', started_at: '2026-12-03T01:01:00Z', duration: 12.4, web_url: `https://${HOST}/g/p/-/pipelines/70` } };
      if (path === '/projects/1/merge_requests/6') return { merge_commit_sha: 'c'.repeat(40) };
      if (path === '/projects/1/pipelines') return query.sha === 'c'.repeat(40) && query.ref === 'dev' ? [{ id: 80, ref: 'dev', status: 'running' }] : [];
      if (path === '/projects/1/pipelines/80') return { id: 80, status: 'running', ref: 'dev', sha: 'c'.repeat(40), web_url: 'https://evil.example/x' };
      if (/^\/projects\/1\/pipelines\/(70|80)\/jobs$/.test(path)) {
        assert.strictEqual(query.per_page, G.JOBS);
        if (st.onJobs) st.onJobs();
        return [
          { id: 12, name: 'deploy', stage: 'deploy', status: 'manual' },
          { id: 11, name: 'lint', stage: 'test', status: 'failed', allow_failure: true, duration: 3.6 },
          { id: 10, name: 'unit', stage: 'test', status: 'running', started_at: '2026-12-03T01:02:00Z' },
          { id: 9, name: 'image', stage: 'build', status: 'success', duration: 40 },
          { id: 13, name: 'later', stage: 'build', status: 'created' },
        ];
      }
      throw new Error('unexpected ' + path);
    },
  };
  return { st, api };
}

test('pipeline: a listed open MR\'s head pipeline with its jobs in stage order, a merged one\'s merge-result pipeline, links on the GitLab host only', async () => {
  const { st, api } = pipeApi();
  let now = 2000;
  const g = new G.GroupMrs({ api: () => api, group: () => 'g', now: () => now });
  await g.get();
  const v = await g.pipeline('g/p!5');
  assert.deepStrictEqual(v.pipeline, { id: 70, status: 'running', ref: 'feature/x', sha: 'bbbbbbbb', source: 'merge_request_event',
    created: Date.parse('2026-12-03T01:00:00Z'), started: Date.parse('2026-12-03T01:01:00Z'), finished: null, duration: 12, url: `https://${HOST}/g/p/-/pipelines/70` });
  assert.deepStrictEqual(v.jobs.map((j) => [j.stage, j.name, j.status]), [
    ['build', 'image', 'success'], ['build', 'later', 'pending'], ['test', 'unit', 'running'], ['test', 'lint', 'warning'], ['deploy', 'deploy', 'manual']]);
  const m = await g.pipeline('g/p!6');
  assert.deepStrictEqual([m.pipeline.id, m.pipeline.ref, m.pipeline.url], [80, 'dev', null]);
  const n = st.calls.length;
  await g.pipeline('g/p!5');
  assert.strictEqual(st.calls.length, n, 'read again only after DETAIL_FRESH_MS');
  now += G.DETAIL_FRESH_MS;
  await g.pipeline('g/p!5');
  assert.ok(st.calls.length > n);
  await assert.rejects(g.pipeline('g/other!1'), /목록에 없는 MR/);
  await assert.rejects(new G.GroupMrs({ api: () => null, group: () => 'g' }).pipeline('g/p!5'), /연결하면/);
});

test('pipeline: a new connection reads the list first; a connection changed meanwhile keeps and answers nothing', async () => {
  const one = pipeApi();
  let api = one.api;
  const g = new G.GroupMrs({ api: () => api, group: () => 'g', now: () => 2000 });
  await g.get();
  const two = pipeApi();
  api = two.api;
  const v = await g.pipeline('g/p!5');
  assert.strictEqual(v.pipeline.id, 70);
  assert.ok(two.st.calls.includes('/groups/g/merge_requests'), 'the list read on the new connection');
  const three = pipeApi();
  three.st.onJobs = () => g.reset(three.api);
  api = three.api;
  await g.get();
  await assert.rejects(g.pipeline('g/p!6'), /연결이 바뀌었습니다/);
  assert.strictEqual(g.pipes.size, 0);
});

test('renovate: only the GitLab label renovate (any case) marks a Renovate MR, never a branch name', async () => {
  const { st, api } = fakeApi({ total: 3 });
  st.merged = [mergedMr(7, { labels: ['renovate'] }), mergedMr(8)];
  st.mergePipes.set(`${'h'.repeat(40)}:main`, pl(17, 'running'));
  const g = new G.GroupMrs({ api: () => api, group: () => 'g', now: () => Date.parse('2026-12-03T02:00:00Z') });
  const v = await g.get();
  assert.deepStrictEqual(v.items.map((r) => r.renovate), [false, false, true]);
  assert.deepStrictEqual(v.merged.map((r) => [r.ref, r.renovate]), [['g/p1!7', true], ['g/p1!8', false]]);
  assert.deepStrictEqual([G.renovate([{ name: 'renovate' }]), G.renovate(['renovated']), G.renovate(null), G.renovate([null])], [true, false, false, false]);
});
