// Mirrors the earlier deploy tool's Python tests (deployctl, requested deployment, reconcile runs).
// Each test keeps the original's name in its title; the rule it asserts is the same.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ReleaseError } = require('../lib/gitlab');
const r = require('../lib/release');
const d = require('../lib/deploy');

const SHA = 'a'.repeat(40);
const clone = (x) => JSON.parse(JSON.stringify(x));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const noSleep = () => Promise.resolve();

function tmpState(t, withLegacy = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir: path.join(dir, 'state'), legacyDir: withLegacy ? path.join(dir, 'legacy') : null, root: dir };
}
const journalOf = (state) => new r.Journal(path.join(state.dir, 'runs.json'));

// --- test_deployctl.py ---------------------------------------------------------------------------

class FakeAPI {
  constructor() {
    this.url = 'https://git.example';
    this.writes = [];
    this.jobs = [
      { id: 1, name: 'test', status: 'success', commit: { id: SHA } },
      { id: 2, name: 'deploy', status: 'manual', commit: { id: SHA } },
    ];
    this.protected = true;
  }
  async pages(p) { if (p.endsWith('/jobs')) return clone(this.jobs); return []; }
  async get(p) {
    if (p.endsWith('/pipelines')) return [{ id: 7, source: 'push', sha: SHA }];
    if (p.endsWith('/deployments')) return [];
    if (p.includes('/repository/files/')) throw new ReleaseError('GitLab GET returned HTTP 404');
    if (p.endsWith('/pipelines/7')) return { sha: SHA, ref: 'main' };
    return { commit: { id: SHA }, protected: this.protected };
  }
  async post(p, data) {
    this.writes.push(['POST', p, data]);
    const id = Number(p.split('/').slice(-2)[0]);
    for (const j of this.jobs) if (j.id === id) j.status = 'success';
    return {};
  }
}

const legacyProject = () => ({ path: 'team/example', environments: {
  production: { ref: 'main', environment: 'production', jobs: ['deploy'], gates: ['test'] } } });
const run = (api, project, state, sha = SHA) => r.deploy(api, project, 'production', sha, state, { timeoutMs: 1000, sleep: noSleep });

test('deployctl: success is recorded only after remote job succeeds', async (t) => {
  const state = tmpState(t);
  const api = new FakeAPI();
  const res = await run(api, legacyProject(), state);
  assert.strictEqual(res.state, 'success');
  assert.strictEqual(api.writes.length, 1);
  assert.strictEqual(journalOf(state).rows()[0].state, 'success');
  assert.ok(!fs.existsSync(r.markerIn(state.dir, 'team/example')), 'the marker is removed after the run');
});

test('deployctl: changed branch cannot deploy', async (t) => {
  const api = new FakeAPI();
  await assert.rejects(run(api, legacyProject(), tmpState(t), 'b'.repeat(40)), /Branch changed/);
  assert.deepStrictEqual(api.writes, []);
});

test('deployctl: wrong commit test success is not a gate; failed gate cannot be ignored', async (t) => {
  const api = new FakeAPI();
  api.jobs[0].commit.id = 'b'.repeat(40);
  await assert.rejects(run(api, legacyProject(), tmpState(t)), /CI gate/);
  const api2 = new FakeAPI();
  api2.jobs[0].status = 'failed';
  await assert.rejects(run(api2, legacyProject(), tmpState(t)), /CI gate/);
  assert.deepStrictEqual([...api.writes, ...api2.writes], []);
});

test('deployctl: already running deploy is not repeated', async (t) => {
  const api = new FakeAPI();
  api.jobs[1].status = 'running';
  await assert.rejects(run(api, legacyProject(), tmpState(t)), /waiting for manual/);
  assert.deepStrictEqual(api.writes, []);
});

test('deployctl: missing configuration and unprotected production cannot deploy', async (t) => {
  const p = legacyProject();
  p.environments.production.gates = [];
  await assert.rejects(run(new FakeAPI(), p, tmpState(t)), /explicit/);
  const api = new FakeAPI();
  api.protected = false;
  await assert.rejects(run(api, legacyProject(), tmpState(t)), /protected branch/);
});

test('deployctl: journal blocks same project across environments', async (t) => {
  const state = tmpState(t);
  journalOf(state).start('team/example', 'development', {});
  const api = new FakeAPI();
  await assert.rejects(run(api, legacyProject(), state), /active run/);
  assert.deepStrictEqual(api.writes, []);
});

test('deployctl: lock blocks parallel process (lease and marker)', async (t) => {
  const state = tmpState(t);
  await r.projectLock(state, 'team/example', async () => {
    await assert.rejects(r.projectLock(state, 'team/example', async () => assert.fail('entered an occupied lock')), /lock exists/);
    assert.ok(fs.existsSync(r.markerIn(state.dir, 'team/example')));
  });
  assert.ok(!fs.existsSync(r.markerIn(state.dir, 'team/example')));
  // A marker left by a crashed run blocks until reconcile proves the remote state.
  fs.mkdirSync(path.join(state.dir, 'locks'), { recursive: true });
  fs.writeFileSync(r.markerIn(state.dir, 'team/example'), 'work-all 1 x');
  await assert.rejects(r.projectLock(state, 'team/example', async () => assert.fail('entered')), /inspect the previous run/);
});

test('journal: running rows are never trimmed, a broken or malformed file is refused', (t) => {
  const state = tmpState(t);
  const j = journalOf(state);
  const keep = j.start('team/a', 'production', { sha: 'x' });
  for (let i = 0; i < 320; i++) { const id = j.start('team/b' + i, 'development', {}); j.save(id, {}, 'success'); }
  assert.ok(j.read().runs.some((x) => x.id === keep && x.state === 'running'), 'the unresolved run survives 320 later runs');
  assert.ok(j.read().runs.length <= 301);
  assert.ok(fs.existsSync(j.file + '.bak'));
  fs.writeFileSync(j.file, JSON.stringify({ runs: {} }));
  assert.throws(() => j.read(), /형식/);
  fs.writeFileSync(j.file, '{broken');
  assert.throws(() => j.start('team/c', 'development', {}), /읽을 수 없습니다/);
});

test('deployctl: failed migration does not play switch', async (t) => {
  const state = tmpState(t);
  const api = new FakeAPI();
  api.jobs = [{ id: 1, name: 'migrate', status: 'failed', commit: { id: SHA } }, { id: 2, name: 'switch', status: 'manual', commit: { id: SHA } }];
  const j = journalOf(state);
  const id = j.start('team/example', 'production', {});
  await assert.rejects(r.runJobs(api, '/projects/1', 7, SHA, ['migrate', 'switch'], j, id, {}, { pollMs: 0, timeoutMs: 50, sleep: noSleep }), /migrate is failed/);
  assert.deepStrictEqual(api.writes, []);
});

test('deployctl: production cannot use dev even if config is edited', async (t) => {
  const p = legacyProject();
  p.environments.production.ref = 'dev';
  const api = new FakeAPI();
  await assert.rejects(run(api, p, tmpState(t)), /main/);
  assert.deepStrictEqual(api.writes, []);
});

test('deployctl: recovery observes finished deploy without replaying', async (t) => {
  const state = tmpState(t);
  const id = journalOf(state).start('team/example', 'production', { sha: SHA, pipeline_id: 7, job_names: ['deploy'], submitted_jobs: [2], gitlab_url: 'https://git.example' });
  const api = new FakeAPI();
  api.jobs[1].status = 'success';
  const res = await r.resume(api, legacyProject(), 'production', state, { timeoutMs: 0, sleep: noSleep });
  assert.strictEqual(res.state, 'success');
  assert.strictEqual(res.run_id, id);
  assert.deepStrictEqual(api.writes, []);
});

test('deployctl: ambiguous submitted manual job is not submitted twice', async (t) => {
  const state = tmpState(t);
  journalOf(state).start('team/example', 'production', { sha: SHA, pipeline_id: 7, job_names: ['deploy'], submitted_jobs: [2], gitlab_url: 'https://git.example' });
  const api = new FakeAPI();
  await assert.rejects(r.resume(api, legacyProject(), 'production', state, { timeoutMs: 0, sleep: noSleep }), /접수 여부/);
  assert.deepStrictEqual(api.writes, []);
});

test('deployctl: recreated job is not treated as original deployment', async (t) => {
  const state = tmpState(t);
  const j = journalOf(state);
  const record = { job_ids: { deploy: 99 } };
  const id = j.start('team/example', 'production', record);
  const api = new FakeAPI();
  await assert.rejects(r.runJobs(api, '/projects/1', 7, SHA, ['deploy'], j, id, record, { timeoutMs: 0, sleep: noSleep }), /재생성/);
  assert.deepStrictEqual(api.writes, []);
});

test('deployctl: recovery refuses a different GitLab server', async (t) => {
  const state = tmpState(t);
  journalOf(state).start('team/example', 'production', { sha: SHA, pipeline_id: 7, job_names: ['deploy'], gitlab_url: 'https://another.example' });
  const api = new FakeAPI();
  await assert.rejects(r.resume(api, legacyProject(), 'production', state, { timeoutMs: 0, sleep: noSleep }), /다른 GitLab/);
  assert.deepStrictEqual(api.writes, []);
});

test('deployctl: remote error keeps active record to prevent duplicate deploy', async (t) => {
  const state = tmpState(t);
  const api = new FakeAPI();
  api.post = async () => { throw new ReleaseError('connection lost after submitting play'); };
  await assert.rejects(run(api, legacyProject(), state), /connection lost/);
  const row = journalOf(state).rows()[0];
  assert.strictEqual(row.state, 'running');
  assert.strictEqual(row.detail.attention_required, true);
  assert.strictEqual(row.detail.play_intent, 2);
});

// --- test_requested_deployment.py ----------------------------------------------------------------

const POLICY = { protocol: 1, jobs: { deploy: {}, rollback: {} }, environments: { production: { jobs: ['deploy'] } },
  dependencies: { deploy: ['prepare'], prepare: ['deploy:policy-test'] } };

class ReqAPI {
  constructor() {
    this.url = 'https://git.example';
    this.writes = [];
    this.sha = SHA;
    this.failCreation = false;
    this.pipelineStatus = undefined;
    this.branchJobs = [{ id: 1, name: 'deploy:policy-test', status: 'success', commit: { id: SHA } }];
    this.releaseJobs = [
      { id: 2, name: 'deploy:policy-test', status: 'success', commit: { id: SHA } },
      { id: 3, name: 'prepare', status: 'manual', commit: { id: SHA } },
      { id: 4, name: 'deploy', status: 'manual', commit: { id: SHA } },
      { id: 5, name: 'rollback', status: 'manual', commit: { id: SHA } }];
  }
  async get(p) {
    if (p.includes('/repository/branches/')) return { commit: { id: SHA }, protected: true };
    if (p.includes('/repository/files/')) return { content: b64(POLICY) };
    if (p.endsWith('/pipelines')) return [{ id: 7, sha: SHA, source: 'push', ...(this.pipelineStatus ? { status: this.pipelineStatus } : {}) }];
    if (p.endsWith('/deployments')) return [];
    throw new Error(p);
  }
  async pages(p) {
    if (p.endsWith('/pipelines/7/jobs')) return clone(this.branchJobs);
    if (p.endsWith('/pipelines/8/jobs')) return clone(this.releaseJobs);
    return [];
  }
  async post(p, data) {
    this.writes.push(['POST', p, data]);
    if (p.endsWith('/pipeline')) {
      if (this.failCreation) throw new ReleaseError('lost response');
      return { id: 8, sha: this.sha, ref: 'main', source: 'api' };
    }
    const id = Number(p.split('/').slice(-2)[0]);
    this.releaseJobs.find((j) => j.id === id).status = 'success';
    return {};
  }
}
// A stale local list must not override the repository's current release DAG.
const reqProject = () => ({ path: 'team/example', environments: { production: { ref: 'main', environment: 'production', jobs: ['old'], gates: [] } } });
const runReq = (api, state) => r.deploy(api, reqProject(), 'production', SHA, state, { timeoutMs: 5000, sleep: noSleep });

test('requested: new pipeline pins sha and plays only the dependency sequence', async (t) => {
  const api = new ReqAPI();
  const res = await runReq(api, tmpState(t));
  assert.strictEqual(res.state, 'success');
  assert.strictEqual(res.pipeline_id, 8);
  assert.deepStrictEqual(api.writes.slice(1).map((w) => w[1].split('/').slice(-2)[0]), ['3', '4']);
  const vars = Object.fromEntries(api.writes[0][2].variables.map((v) => [v.key, v.value]));
  assert.deepStrictEqual(vars, { DEPLOY_COMMIT: SHA, DEPLOY_REQUEST: 'production', CONFIRM_MIGRATE: 'no' });
  assert.strictEqual(api.releaseJobs[3].status, 'manual', 'rollback is never played');
});

test('requested: failed validation prevents pipeline creation', async (t) => {
  const api = new ReqAPI();
  api.branchJobs[0].status = 'failed';
  await assert.rejects(runReq(api, tmpState(t)), ReleaseError);
  assert.deepStrictEqual(api.writes, []);
});

test('requested: canceled pipeline cannot qualify with only a completed policy test', async (t) => {
  const api = new ReqAPI();
  api.pipelineStatus = 'canceled';
  await assert.rejects(runReq(api, tmpState(t)), /취소/);
  assert.deepStrictEqual(api.writes, []);
});

test('requested: race to a new commit never plays deployment', async (t) => {
  const api = new ReqAPI();
  api.sha = 'b'.repeat(40);
  await assert.rejects(runReq(api, tmpState(t)), /브랜치가 변경/);
  assert.strictEqual(api.writes.length, 1);
});

test('requested: lost creation response cannot create a second pipeline', async (t) => {
  const state = tmpState(t);
  const api = new ReqAPI();
  api.failCreation = true;
  await assert.rejects(runReq(api, state), /lost response/);
  assert.strictEqual(journalOf(state).rows()[0].detail.pipeline_intent, true);
  await assert.rejects(runReq(api, state), /active run/);
  await assert.rejects(r.resume(api, reqProject(), 'production', state, { sleep: noSleep }), /접수 여부/);
  assert.strictEqual(api.writes.length, 1);
});

test('requested: missing or paused deployment is not replaced by rollback', () => {
  assert.throws(() => d.requestedJobNames(POLICY, 'production', new Set(['rollback'])), /배포 작업 deploy/);
});

test('requested: paused environment without runtime jobs does not leave an active lock', async (t) => {
  const state = tmpState(t);
  const api = new ReqAPI();
  api.releaseJobs = api.releaseJobs.slice(0, 1);
  await assert.rejects(runReq(api, state), /배포 중지 플래그/);
  assert.strictEqual(journalOf(state).rows()[0].state, 'failed');
  assert.strictEqual(api.writes.length, 1);
});

// --- test_reconcile_runs.py ----------------------------------------------------------------------

const RPROJECT = { path: 'team/example', environments: { development: { ref: 'dev', environment: 'development' } } };

class RecAPI {
  constructor() {
    this.url = 'https://git.example';
    this.pipeline = { id: 10, sha: SHA, ref: 'dev', source: 'api', status: 'failed' };
    this.jobs = [{ id: 1, name: 'build', status: 'success', commit: { id: SHA } }, { id: 2, name: 'deploy', status: 'skipped', commit: { id: SHA } }];
    this.reads = [];
    this.writes = [];
    this.error = false;
  }
  async get(p) { this.reads.push(p); if (this.error) throw new ReleaseError('HTTP 403'); return clone(this.pipeline); }
  async pages(p) { this.reads.push(p); return clone(this.jobs); }
  async post(p) { this.writes.push(p); throw new Error('Reconciliation must never submit work'); }
}

function recSetup(t) {
  const state = tmpState(t);
  const api = new RecAPI();
  const journal = journalOf(state);
  const record = { gitlab_url: api.url, pipeline_id: 10, sha: SHA, ref: 'dev', mode: 'requested', attention_required: true,
    job_names: ['build', 'deploy'], job_ids: { build: 1, deploy: 2 } };
  const runId = journal.start(RPROJECT.path, 'development', record);
  const marker = r.markerIn(state.dir, RPROJECT.path);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, 'work-all');
  const reconcile = async (active = []) => {
    const out = await r.reconcileCompletedRuns(api, { example: RPROJECT }, state, active);
    assert.deepStrictEqual(api.writes, []);
    return out;
  };
  return { state, api, journal, record, runId, marker, reconcile };
}

test('reconcile: terminal failed run clears stale marker and preserves failure evidence', async (t) => {
  const s = recSetup(t);
  const res = await s.reconcile();
  assert.strictEqual(res[0].state, 'failed');
  assert.ok(!fs.existsSync(s.marker));
  assert.deepStrictEqual(s.journal.activeRows(), []);
  assert.match(s.journal.rows()[0].detail.terminal_detail, /deploy: skipped/);
});

test('reconcile: completed deployment is recovered as success without replaying', async (t) => {
  const s = recSetup(t);
  s.api.pipeline.status = 'success';
  s.api.jobs[1].status = 'success';
  assert.strictEqual((await s.reconcile())[0].state, 'success');
  assert.strictEqual(s.journal.rows()[0].state, 'success');
});

test('reconcile: finished requested jobs do not wait for unrelated manual jobs', async (t) => {
  const s = recSetup(t);
  s.api.pipeline.status = 'blocked';
  s.api.jobs[1].status = 'success';
  s.api.jobs.push({ id: 9, name: 'optional-rollback', status: 'manual', commit: { id: SHA } });
  assert.strictEqual((await s.reconcile())[0].state, 'success');
  assert.ok(!fs.existsSync(s.marker));
});

test('reconcile: running or inconsistent remote work stays blocked', async (t) => {
  const s = recSetup(t);
  for (const [ps, js] of [['running', 'skipped'], ['failed', 'running'], ['blocked', 'manual']]) {
    s.api.pipeline.status = ps;
    s.api.jobs[1].status = js;
    assert.deepStrictEqual(await s.reconcile(), []);
    assert.ok(fs.existsSync(s.marker));
    assert.strictEqual(s.journal.rows()[0].state, 'running');
  }
});

test('reconcile: missing receipt or permission error never unblocks', async (t) => {
  const s = recSetup(t);
  s.api.error = true;
  assert.deepStrictEqual(await s.reconcile(), []);
  s.api.error = false;
  delete s.record.pipeline_id;
  s.journal.save(s.runId, s.record);
  assert.deepStrictEqual(await s.reconcile(), []);
  assert.ok(fs.existsSync(s.marker));
});

test('reconcile: wrong commit, ref, source or retried job id stays blocked', async (t) => {
  const s = recSetup(t);
  for (const [field, value] of [['sha', 'b'.repeat(40)], ['ref', 'main'], ['source', 'push']]) {
    const old = s.api.pipeline[field];
    s.api.pipeline[field] = value;
    assert.deepStrictEqual(await s.reconcile(), []);
    s.api.pipeline[field] = old;
  }
  s.api.jobs[1].id = 99;
  assert.deepStrictEqual(await s.reconcile(), []);
  assert.ok(fs.existsSync(s.marker));
});

test('reconcile: unconfirmed play receipt is not treated as failure', async (t) => {
  const s = recSetup(t);
  Object.assign(s.record, { play_intent: 2, submitted_jobs: [2] });
  s.journal.save(s.runId, s.record);
  s.api.jobs[1].status = 'manual';
  assert.deepStrictEqual(await s.reconcile(), []);
  assert.ok(fs.existsSync(s.marker));
});

test('reconcile: a live lease cannot be cleared even with terminal remote state', async (t) => {
  const s = recSetup(t);
  await r.withLease(RPROJECT.path, async () => {
    assert.deepStrictEqual(await s.reconcile(), []);
    assert.deepStrictEqual(s.api.reads, []);
  });
  assert.ok(fs.existsSync(s.marker));
});

test('reconcile: active UI monitor is excluded before any API call', async (t) => {
  const s = recSetup(t);
  assert.deepStrictEqual(await s.reconcile([RPROJECT.path]), []);
  assert.deepStrictEqual(s.api.reads, []);
  assert.ok(fs.existsSync(s.marker));
});

test('reconcile: terminal record with a leftover lock is also recovered', async (t) => {
  const s = recSetup(t);
  s.journal.save(s.runId, s.record, 'failed');
  assert.strictEqual((await s.reconcile())[0].state, 'failed');
  assert.ok(!fs.existsSync(s.marker));
});

test('reconcile: pipeline without runtime jobs is closed as failed', async (t) => {
  const s = recSetup(t);
  delete s.record.job_names;
  delete s.record.job_ids;
  s.record.policy = { environments: { development: { jobs: ['deploy'] } } };
  s.journal.save(s.runId, s.record);
  s.api.pipeline.status = 'success';
  s.api.jobs = s.api.jobs.slice(0, 1);
  assert.strictEqual((await s.reconcile())[0].state, 'failed');
  assert.ok(!fs.existsSync(s.marker));
});

test('reconcile: the newest request of another server cannot have its marker reclaimed', async (t) => {
  const s = recSetup(t);
  s.journal.save(s.runId, s.record, 'failed');
  s.journal.start(RPROJECT.path, 'development', { ...s.record, gitlab_url: 'https://other.example' });
  assert.deepStrictEqual(await s.reconcile(), []);
  assert.deepStrictEqual(s.api.reads, []);
  assert.ok(fs.existsSync(s.marker));
});

test('requested: a policy without its jobs table keeps the run active', async (t) => {
  const state = tmpState(t);
  const api = new ReqAPI();
  const noJobs = { ...POLICY };
  delete noJobs.jobs;
  api.get = async (p) => (p.includes('/repository/files/') ? { content: b64(noJobs) } : ReqAPI.prototype.get.call(api, p));
  await assert.rejects(runReq(api, state), /작업 목록/);
  const row = journalOf(state).rows()[0];
  assert.strictEqual(row.state, 'running');
  assert.strictEqual(row.detail.attention_required, true);
});

// --- 마지막 MR 배포 (last_mr target) -----------------------------------------------------------------

const OLD = 'c'.repeat(40);

// Branch head SHA; the latest MR (iid 5) merged at mrSha. Push pipelines per commit: 7 at SHA, 6 at OLD.
class MrAPI {
  constructor(mrSha = OLD) {
    this.url = 'https://git.example';
    this.writes = [];
    this.mrSha = mrSha;
    this.iid = 5;
    this.base = mrSha; // merge_base(mrSha, head): mrSha itself when it is on the branch
    this.protected = true;
    this.deployed = null;
    this.policy = null;
    this.pipelines = { [SHA]: 7, [OLD]: 6 };
    this.jobs = {
      7: [{ id: 1, name: 'test', status: 'success', commit: { id: SHA } }, { id: 2, name: 'deploy', status: 'manual', commit: { id: SHA } }],
      6: [{ id: 11, name: 'test', status: 'success', commit: { id: OLD } }, { id: 12, name: 'deploy', status: 'manual', commit: { id: OLD } }],
    };
  }
  async get(p, q = {}) {
    if (p.includes('/repository/branches/')) return { commit: { id: SHA }, protected: this.protected };
    if (p.endsWith('/merge_requests')) return [{ iid: this.iid, title: 'feat: x', merge_commit_sha: this.mrSha, squash_commit_sha: null }];
    if (p.includes('/repository/merge_base')) return { id: this.base };
    if (p.endsWith('/pipelines')) return this.pipelines[q.sha] ? [{ id: this.pipelines[q.sha], source: 'push', sha: q.sha }] : [];
    if (p.endsWith('/deployments')) return this.deployed ? [{ id: 9, sha: this.deployed, ref: 'main', status: 'success' }] : [];
    if (p.includes('/repository/files/')) {
      if (!this.policy) throw new ReleaseError('GitLab GET returned HTTP 404');
      return { content: b64(this.policy) };
    }
    const m = p.match(/\/pipelines\/(\d+)$/);
    if (m) return { id: Number(m[1]), sha: Number(m[1]) === 6 ? OLD : SHA, ref: 'main' };
    throw new Error(p);
  }
  async pages(p) { return clone(this.jobs[Number(p.split('/pipelines/')[1].split('/')[0])] || []); }
  async post(p, data) {
    this.writes.push(['POST', p, data]);
    const id = Number(p.split('/').slice(-2)[0]);
    for (const list of Object.values(this.jobs)) for (const j of list) if (j.id === id) j.status = 'success';
    return {};
  }
}
const runMr = (api, state, project = legacyProject(), over = {}) => r.deploy(api, project, 'production', over.sha || api.mrSha, state,
  { target: 'last_mr', mrIid: 5, headSha: SHA, timeoutMs: 1000, sleep: noSleep, ...over });
const played = (api) => api.writes.map((w) => w[1].split('/').slice(-2)[0]);

// A policy project whose latest MR (iid 5) merged at the branch head.
class MrReqAPI extends ReqAPI {
  constructor() {
    super();
    this.deployed = null;
    this.protected = true;
  }
  async get(p, q) {
    if (p.endsWith('/merge_requests')) return [{ iid: 5, title: 'feat: x', merge_commit_sha: SHA, squash_commit_sha: null }];
    if (p.includes('/repository/branches/')) return { commit: { id: SHA }, protected: this.protected };
    if (p.endsWith('/deployments')) return this.deployed ? [{ id: 9, sha: this.deployed, ref: 'main', status: 'success' }] : [];
    return super.get(p, q);
  }
}
const runMrReq = (api, state, over = {}) => r.deploy(api, reqProject(), 'production', SHA, state,
  { target: 'last_mr', mrIid: 5, headSha: SHA, timeoutMs: 5000, sleep: noSleep, ...over });

test('last MR: equal to the head deploys exactly like the head deploy', async (t) => {
  const head = new ReqAPI();
  const viaHead = await runReq(head, tmpState(t));
  const api = new MrReqAPI();
  const state = tmpState(t);
  const res = await runMrReq(api, state);
  assert.deepStrictEqual([res.state, res.sha, res.pipeline_id, api.writes.map((w) => w[1])], [viaHead.state, viaHead.sha, viaHead.pipeline_id, head.writes.map((w) => w[1])]);
  assert.deepStrictEqual([viaHead.target, res.target, res.mr_iid, res.mode], ['head', 'last_mr', 5, 'requested']);
  assert.strictEqual(journalOf(state).rows()[0].detail.target, 'last_mr');
});

test('last MR: an older commit is refused before any write, as the page refuses it', async (t) => {
  // Legacy job path: the page never offers it (no deploy policy yet), and a direct call decides the same.
  const api = new MrAPI();
  await assert.rejects(runMr(api, tmpState(t)), /배포 분리 설정/);
  // Policy project: its deploy pipeline is created on the branch and runs at the head.
  const api2 = new MrAPI();
  api2.policy = POLICY;
  await assert.rejects(runMr(api2, tmpState(t), reqProject()), /최신 커밋만/);
  assert.deepStrictEqual([...api.writes, ...api2.writes], []);
});

test('last MR: a commit not reachable from the head is refused', async (t) => {
  const api = new MrAPI();
  api.base = 'd'.repeat(40);
  await assert.rejects(runMr(api, tmpState(t)), /포함되지 않습니다/);
  assert.deepStrictEqual(api.writes, []);
});

test('last MR: a different latest MR or commit than planned is refused', async (t) => {
  const api = new MrAPI();
  api.iid = 6;
  await assert.rejects(runMr(api, tmpState(t)), /마지막 MR이 바뀌었습니다/);
  const api2 = new MrAPI();
  await assert.rejects(runMr(api2, tmpState(t), legacyProject(), { sha: SHA }), /마지막 MR이 바뀌었습니다/);
  const api3 = new MrAPI();
  await assert.rejects(runMr(api3, tmpState(t), legacyProject(), { headSha: 'e'.repeat(40) }), /Branch changed/);
  assert.deepStrictEqual([...api.writes, ...api2.writes, ...api3.writes], []);
});

test('last MR: already deployed and unprotected production are refused', async (t) => {
  const api = new MrReqAPI();
  api.deployed = SHA;
  await assert.rejects(runMrReq(api, tmpState(t)), /이미 배포/);
  const api2 = new MrReqAPI();
  api2.protected = false;
  await assert.rejects(runMrReq(api2, tmpState(t)), /보호 브랜치/);
  assert.deepStrictEqual([...api.writes, ...api2.writes], []);
});

test('last MR: a failed gate or a failed branch pipeline at the MR commit is refused', async (t) => {
  const api = new MrReqAPI();
  api.branchJobs[0].status = 'failed';
  await assert.rejects(runMrReq(api, tmpState(t)), /배포 정책 검증/);
  const api2 = new MrReqAPI();
  api2.pipelineStatus = 'failed';
  await assert.rejects(runMrReq(api2, tmpState(t)), /실패·취소·생략/);
  assert.deepStrictEqual([...api.writes, ...api2.writes], []);
});

test('last MR: an interrupted run stays active and keeps its target', async (t) => {
  const state = tmpState(t);
  const api = new MrReqAPI();
  const post = api.post.bind(api);
  api.post = async (p, data) => { const out = await post(p, data); if (!p.endsWith('/pipeline')) throw new ReleaseError('connection lost after submitting play'); return out; };
  await assert.rejects(runMrReq(api, state), /connection lost/);
  const row = journalOf(state).rows()[0];
  assert.deepStrictEqual([row.state, row.detail.target, row.detail.mr_iid, row.detail.mode, row.detail.attention_required], ['running', 'last_mr', 5, 'requested', true]);
});
