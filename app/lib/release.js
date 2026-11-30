// Deployment execution, ported function for function from an earlier deploy tool (Journal,
// process_lease, project_lock, reconcile_completed_runs, run_jobs, deploy_requested, deploy, resume).
// The rules are kept as they are; what changes on Windows/Electron:
// - The journal is a JSON file (one app instance writes it; the single-instance lock guarantees that)
//   with the same "one running row per project" rule as the SQLite unique index.
// - The live-monitor lease is an in-process set: only this process can run a work-all deployment.
// That tool is retired: deployments run from work-all, GitLab's manual jobs or the API, and every run
// checks the remote job states and commits, so nothing is shared with its state folder.
// Writes to GitLab are never repeated automatically: the intent is saved before each one.
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ReleaseError } = require('./gitlab');
const d = require('./deploy');
const site = require('./site');

const ACTIVE = ['running', 'pending', 'created', 'preparing', 'waiting_for_resource', 'scheduled'];
const TERMINAL = ['success', 'failed', 'canceled', 'skipped'];
const nowIso = () => new Date().toISOString();
const hashName = (project) => crypto.createHash('sha256').update(project).digest('hex');
const clone = (x) => JSON.parse(JSON.stringify(x));

// --- journal -----------------------------------------------------------------------------------------

class Journal {
  constructor(file) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  }

  read() {
    let j;
    try {
      j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return { nextId: 1, runs: [] };
      throw new ReleaseError('배포 이력 파일을 읽을 수 없습니다: ' + this.file); // never guess over a broken journal
    }
    if (!j || !Array.isArray(j.runs) || !Number.isInteger(j.nextId)) throw new ReleaseError('배포 이력 파일 형식이 올바르지 않습니다: ' + this.file);
    return j;
  }

  // Keeps every running row (an unresolved run must never fall off) and the newest 300 others.
  // Written through an fd with fsync, then renamed over the old file (retried while Windows antivirus
  // or an indexer holds it); the previous version stays as .bak.
  write(j) {
    const running = j.runs.filter((r) => r.state === 'running');
    const rest = j.runs.filter((r) => r.state !== 'running').slice(-300);
    j.runs = [...rest, ...running].sort((a, b) => a.id - b.id);
    const tmp = this.file + '.tmp';
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, JSON.stringify(j, null, 1)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.copyFileSync(this.file, this.file + '.bak'); } catch { /* first write */ }
    const until = performance.now() + 5000;
    for (;;) {
      try { fs.renameSync(tmp, this.file); return; } catch (err) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || performance.now() > until) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); // a short synchronous pause
      }
    }
  }

  start(project, environment, detail) {
    const j = this.read();
    if (j.runs.some((r) => r.project === project && r.state === 'running')) {
      throw new ReleaseError('This project has an active run. Check status before starting another');
    }
    const id = j.nextId++;
    j.runs.push({ id, project, environment, state: 'running', detail: clone(detail) });
    this.write(j);
    return id;
  }

  save(id, detail, state = 'running') {
    const j = this.read();
    const row = j.runs.find((r) => r.id === id);
    if (!row) throw new ReleaseError('배포 이력에서 실행을 찾을 수 없습니다');
    row.state = state;
    row.detail = clone(detail);
    this.write(j);
  }

  get(id) { return this.read().runs.find((r) => r.id === id) || null; }
  activeRows() { return this.read().runs.filter((r) => r.state === 'running').reverse(); }
  rows() { return this.read().runs.slice(-100).reverse(); }
  allNewestFirst() { return this.read().runs.slice().reverse(); }
}

// --- leases and markers ---------------------------------------------------------------------------

const leases = new Set(); // projects this process is deploying or monitoring right now

async function withLease(project, fn) {
  if (leases.has(project)) throw new ReleaseError('Project lock exists; deployment monitor is still active');
  leases.add(project);
  try { return await fn(); } finally { leases.delete(project); }
}

const markerIn = (dir, project) => path.join(dir, 'locks', hashName(project) + '.lock');

function createMarker(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, 'wx', 0o600); // O_CREAT | O_EXCL (CREATE_NEW on Windows)
  try { fs.writeSync(fd, content); } catch (err) { fs.closeSync(fd); fs.rmSync(file, { force: true }); throw err; }
  fs.closeSync(fd);
}

// state: { dir } (work-all's state folder)
async function projectLock(state, project, fn) {
  return withLease(project, async () => {
    const own = markerIn(state.dir, project);
    try { createMarker(own, `work-all ${process.pid} ${nowIso()}\n`); } catch (err) {
      if (err.code === 'EEXIST') throw new ReleaseError('Project lock exists; inspect the previous run before removing its lock');
      throw err;
    }
    try { return await fn(); } finally { fs.rmSync(own, { force: true }); }
  });
}

// --- reconcile ------------------------------------------------------------------------------------

// Reads remote receipts and closes only proven terminal runs. Never plays or creates jobs.
async function reconcileCompletedRuns(api, projects, state, activePaths = [], environment = null) {
  const journal = new Journal(path.join(state.dir, 'runs.json'));
  if (!fs.existsSync(journal.file)) return [];
  const configured = new Map(Object.values(projects).map((p) => [p.path, p]));
  const active = new Set(activePaths);
  const reports = [];
  const seen = new Set();
  for (const row of journal.allNewestFirst()) {
    const p = row.project;
    if (seen.has(p) || active.has(p) || !configured.has(p)) continue;
    let record = row.detail;
    seen.add(p);
    if (record.gitlab_url !== api.url) continue;
    if (environment !== null && row.environment !== environment) continue;
    const marker = markerIn(state.dir, p);
    if (row.state !== 'running' && !fs.existsSync(marker)) continue;
    if (!record.pipeline_id || !record.sha) continue; // an unknown request receipt must stay blocked
    if (leases.has(p)) continue; // a live monitor in this process
    try {
      await withLease(p, async () => {
        const latest = journal.get(row.id);
        if (!latest || (latest.state !== 'running' && !fs.existsSync(marker))) return;
        record = clone(latest.detail);
        const root = d.projectApi(configured.get(p));
        const pipeline = await api.get(root + `/pipelines/${record.pipeline_id}`);
        const ref = record.ref || d.BRANCHES[row.environment];
        if (pipeline.sha !== record.sha || pipeline.ref !== ref || (record.mode === 'requested' && pipeline.source !== 'api')) return;
        const terminalPipeline = TERMINAL.includes(pipeline.status);
        const jobs = await api.pages(root + `/pipelines/${record.pipeline_id}/jobs`, { include_retried: 'false' });
        if (!jobs.length) return;
        const activeJobs = jobs.some((j) => ACTIVE.includes(j.status));
        const byName = Object.fromEntries(jobs.map((j) => [j.name, j]));
        let names = record.job_names;
        const policy = record.policy || {};
        let state2 = null;
        let detail = null;
        if ((!names || !names.length) && record.mode === 'requested') {
          const entry = (((policy.environments || {})[row.environment]) || {}).jobs || [];
          if (!entry.length) return;
          if (!entry.some((n) => n in byName)) {
            if (!terminalPipeline || activeJobs) return;
            state2 = 'failed';
            detail = '원격 파이프라인 종료 · 요청한 배포 작업이 생성되지 않았습니다.';
            names = [];
          } else {
            names = d.requestedJobNames(policy, row.environment, new Set(Object.keys(byName)));
          }
        }
        if (names && names.length) {
          if (names.some((n) => !(n in byName))) return;
          const selected = names.map((n) => byName[n]);
          const ids = record.job_ids || {};
          if (selected.some((j) => ((j.commit || {}).id) !== record.sha || (ids[j.name] != null && ids[j.name] !== j.id))) return;
          const submitted = new Set([...(record.submitted_jobs || []), record.play_intent]);
          if (selected.some((j) => submitted.has(j.id) && j.status === 'manual')) return; // a lost play receipt is unresolved
          if (selected.every((j) => j.status === 'success')) { state2 = 'success'; detail = '원격 배포 완료 확인'; }
          else if (!terminalPipeline || activeJobs) return;
          else if (selected.some((j) => ['failed', 'canceled', 'skipped'].includes(j.status))) {
            state2 = 'failed';
            detail = '원격 파이프라인 종료 · ' + selected.filter((j) => j.status !== 'success').map((j) => `${j.name}: ${j.status}`).join(', ');
          } else return;
        } else if (!(record.mode === 'requested' && policy.environments)) return;
        delete record.attention_required;
        Object.assign(record, { reconciled_at: nowIso(), remote_pipeline_status: pipeline.status, terminal_detail: detail });
        journal.save(row.id, record, state2);
        fs.rmSync(marker, { force: true });
        reports.push({ run_id: row.id, project: p, environment: row.environment, sha: record.sha, pipeline_id: record.pipeline_id, state: state2, detail });
      });
    } catch { /* preserve unknown states and live leases */ }
  }
  return reports;
}

// --- running jobs ---------------------------------------------------------------------------------

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Plays the configured jobs one by one, each only after every earlier one succeeded; never retries a
// failed or skipped job (that could repeat a database migration).
async function runJobs(api, root, pipelineId, sha, jobNames, journal, runId, record, opts = {}) {
  const { timeoutMs = 7200000, pollMs = 5000, sleep = realSleep, progress, signal } = opts;
  const deadline = performance.now() + timeoutMs; // monotonic: a clock change cannot move it
  const played = new Set(record.submitted_jobs || []);
  for (;;) {
    const jobs = await api.pages(root + `/pipelines/${pipelineId}/jobs`, { include_retried: 'false' });
    const byName = Object.fromEntries(jobs.map((j) => [j.name, j]));
    if (jobNames.some((n) => !(n in byName))) throw new ReleaseError('Configured deployment jobs are absent from this pipeline');
    for (const name of jobNames) {
      const job = byName[name];
      const ids = record.job_ids || {};
      if ((name in ids ? ids[name] : job.id) !== job.id) throw new ReleaseError('배포 작업이 재생성되었습니다. 기존 배포를 자동 재실행하지 않습니다.');
      if (((job.commit || {}).id) !== sha) throw new ReleaseError('Deployment job commit differs from the release snapshot');
      if (['failed', 'canceled', 'skipped'].includes(job.status)) throw new ReleaseError(`Deployment job ${name} is ${job.status}`);
    }
    const pending = jobNames.map((n) => byName[n]).filter((j) => j.status !== 'success');
    record.jobs = jobNames.map((n) => ({ id: byName[n].id, name: n, status: byName[n].status, web_url: byName[n].web_url || null }));
    journal.save(runId, record);
    if (progress) progress(clone(record));
    if (!pending.length) return;
    const job = pending[0];
    if (job.status === 'manual' && !played.has(job.id)) {
      // Only the configured sequence, after every earlier job succeeded. The intent is saved first.
      record.play_intent = job.id;
      played.add(job.id);
      record.submitted_jobs = [...played].sort((a, b) => a - b);
      journal.save(runId, record);
      await api.post(root + `/jobs/${job.id}/play`, {});
    }
    if (performance.now() >= deadline) throw new ReleaseError('Deployment is still pending; check status. No job was canceled');
    if (signal && signal.aborted) throw new ReleaseError('배포 감시를 멈췄습니다. 원격 작업은 그대로 진행될 수 있으니 ‘배포 이어보기’로 확인하세요.');
    await sleep(pollMs);
  }
}

// --- deploy ---------------------------------------------------------------------------------------

async function deployRequested(api, project, environment, current, journal, opts, targetInfo = { target: 'head' }) {
  const policy = current.deploy_policy;
  d.requestedJobNames(policy, environment);
  const root = d.projectApi(project);
  const pipeline = current.pipeline;
  const jobs = pipeline ? await api.pages(root + `/pipelines/${pipeline.id}/jobs`, { include_retried: 'false' }) : [];
  const errors = d.deploymentGateProblems(current, jobs);
  if (errors.length) throw new ReleaseError(errors.join('; '));
  const record = {
    ...targetInfo, sha: current.sha, ref: current.ref, mode: 'requested', source_pipeline_id: pipeline.id, policy,
    gitlab_url: api.url, pipeline_intent: true, started_at: nowIso(), jobs: [], app: 'work-all',
  };
  const runId = journal.start(project.path, environment, record);
  if (opts.onStart) opts.onStart(runId);
  try {
    // The intent is saved before this non-idempotent write: a lost response never causes a second
    // pipeline, even when no job IDs were received.
    const created = await api.post(root + '/pipeline', {
      ref: current.ref, variables: [
        // The variable names the site's pipelines read (lib/site.js pipelineVars).
        { key: site.get().pipelineVars.request, value: environment },
        { key: site.get().pipelineVars.commit, value: current.sha },
        { key: 'CONFIRM_MIGRATE', value: 'no' },
      ],
    });
    Object.assign(record, { pipeline_id: created.id, pipeline_url: created.web_url || null });
    journal.save(runId, record);
    if (created.sha !== current.sha || created.ref !== current.ref || created.source !== 'api') {
      throw new ReleaseError('요청 도중 브랜치가 변경되었습니다. 새 커밋으로 배포를 다시 검토하세요.');
    }
    const remote = await api.pages(root + `/pipelines/${created.id}/jobs`, { include_retried: 'false' });
    const byName = Object.fromEntries(remote.map((j) => [j.name, j]));
    // A policy without its job table is not a confirmed absence (Python raises KeyError there and the
    // run stays active): keep it running for a check instead of closing it as failed.
    if (!policy.jobs || typeof policy.jobs !== 'object' || !Object.keys(policy.jobs).length) {
      throw new ReleaseError('배포 정책에 작업 목록(jobs)이 없습니다. GitLab에서 파이프라인을 확인하세요.');
    }
    if (!Object.keys(policy.jobs).some((n) => n in byName)) {
      // A paused environment creates validation jobs alone: a confirmed absence of runtime jobs must
      // not leave an active lock that blocks a later, enabled release.
      record.no_runtime_jobs = true;
      throw new ReleaseError('배포 작업이 생성되지 않았습니다. 프로젝트의 배포 중지 플래그를 확인하세요.');
    }
    const names = d.requestedJobNames(policy, environment, new Set(Object.keys(byName)));
    Object.assign(record, { job_names: names, job_ids: Object.fromEntries(names.map((n) => [n, byName[n].id])) });
    journal.save(runId, record);
    await runJobs(api, root, created.id, current.sha, names, journal, runId, record, opts);
  } catch (err) {
    record.attention_required = true;
    journal.save(runId, record, record.no_runtime_jobs ? 'failed' : 'running');
    throw err;
  }
  journal.save(runId, record, 'success');
  return { run_id: runId, state: 'success', ...record };
}

// opts.target 'last_mr' deploys the latest merged MR's commit (opts.mrIid, planned against branch head
// opts.headSha) instead of the head; every other check is the head's.
async function deploy(api, project, environment, expectedSha, state, opts = {}) {
  const lastMr = opts.target === 'last_mr';
  const targetInfo = lastMr ? { target: 'last_mr', mr_iid: opts.mrIid } : { target: 'head' };
  const target = d.deploymentTarget(project, environment);
  const names = target.jobs || [];
  const gates = target.gates || [];
  if (!names.length) throw new ReleaseError('Configure explicit deployment jobs and CI gate jobs before deploying');
  await reconcileCompletedRuns(api, { selected: project }, state);
  const journal = new Journal(path.join(state.dir, 'runs.json'));
  return projectLock(state, project.path, async () => {
    let current;
    if (lastMr) {
      // The MR shown when planning must still be the latest, with the same commit, on the same branch head.
      const mr = await d.latestMergedMr(api, project, target.ref);
      if (!mr || mr.iid !== opts.mrIid || mr.sha !== expectedSha) throw new ReleaseError('마지막 MR이 바뀌었습니다. 다시 확인하세요');
      current = await d.snapshot(api, project, environment, { sha: expectedSha });
      if (current.head_sha !== opts.headSha) throw new ReleaseError('Branch changed after planning; review a new plan');
      if (!current.reachable) throw new ReleaseError('마지막 MR의 커밋이 브랜치 최신 커밋에 포함되지 않습니다.');
      // The page's rules again, under the lock, so a direct call decides as the page does: an older commit
      // is never deployed through the legacy job path or past a head that already has a deploy policy.
      const problems = d.releaseProblems(project, environment, current, await d.jobsOf(api, project, current.pipeline));
      if (problems.length) throw new ReleaseError(problems.join('; '));
    } else {
      current = await d.snapshot(api, project, environment);
      if (current.sha !== expectedSha) throw new ReleaseError('Branch changed after planning; review a new plan');
    }
    if ((current.last_deployment || {}).sha === expectedSha) throw new ReleaseError('The selected commit is already deployed');
    if (environment === 'production' && !current.protected) throw new ReleaseError('Production requires a protected branch');
    if (current.deploy_policy) {
      // The requested pipeline is created on the branch and runs at its head.
      if (current.sha !== current.head_sha) throw new ReleaseError('배포 정책 방식 프로젝트는 브랜치 최신 커밋만 배포할 수 있습니다.');
      return deployRequested(api, project, environment, current, journal, opts, targetInfo);
    }
    if (!gates.length) throw new ReleaseError('Configure explicit deployment jobs and CI gate jobs before deploying');
    const pipeline = current.pipeline;
    if (!pipeline) throw new ReleaseError('No branch push pipeline exists for this SHA');
    const root = d.projectApi(project);
    const jobs = await api.pages(root + `/pipelines/${pipeline.id}/jobs`, { include_retried: 'false' });
    const byName = Object.fromEntries(jobs.map((j) => [j.name, j]));
    for (const name of gates) {
      const job = byName[name] || {};
      if (job.status !== 'success' || ((job.commit || {}).id) !== expectedSha) throw new ReleaseError(`CI gate ${name} has not succeeded for the selected SHA`);
    }
    for (const name of names) {
      if ((byName[name] || {}).status !== 'manual') throw new ReleaseError(`Job ${name} must be waiting for manual deployment; check CI configuration`);
    }
    const record = {
      sha: expectedSha, pipeline_id: pipeline.id, pipeline_url: pipeline.web_url || null, job_names: [...names],
      job_ids: Object.fromEntries(names.map((n) => [n, byName[n].id])), gitlab_url: api.url, started_at: nowIso(), jobs: [], app: 'work-all',
      ...targetInfo,
    };
    const runId = journal.start(project.path, environment, record);
    if (opts.onStart) opts.onStart(runId);
    try {
      await runJobs(api, root, pipeline.id, expectedSha, names, journal, runId, record, opts);
    } catch (err) {
      // Keep the active record: the remote job may still be changing the environment.
      record.attention_required = true;
      journal.save(runId, record);
      throw err;
    }
    journal.save(runId, record, 'success');
    return { run_id: runId, state: 'success', ...record };
  });
}

// --- resume ---------------------------------------------------------------------------------------

async function resume(api, project, environment, state, opts = {}) {
  const target = d.deploymentTarget(project, environment);
  const reports = await reconcileCompletedRuns(api, { selected: project }, state);
  const terminal = reports.find((r) => r.environment === environment);
  if (terminal) {
    if (terminal.state === 'success') return terminal;
    throw new ReleaseError(terminal.detail + ' · 종료된 배포를 실패로 정리했습니다. 자동 재실행하지 않습니다.');
  }
  const journal = new Journal(path.join(state.dir, 'runs.json'));
  const rows = journal.rows().filter((r) => r.project === project.path && r.environment === environment && r.state === 'running');
  if (!rows.length) throw new ReleaseError('이 프로젝트·환경에 진행 중인 배포 이력이 없습니다.');
  const row = rows[0];
  const record = clone(row.detail);
  if (record.gitlab_url !== api.url) throw new ReleaseError('이 배포 이력은 다른 GitLab 서버에서 생성되었습니다. 원래 서버에 연결하세요.');
  if (record.pipeline_intent && !record.pipeline_id) {
    throw new ReleaseError('파이프라인 생성 요청의 접수 여부를 확인할 수 없습니다. GitLab에서 확인하세요. 자동 재요청하지 않습니다.');
  }
  let names = record.job_names;
  if ((!names || !names.length) && record.mode !== 'requested') throw new ReleaseError('이전 버전의 이력입니다. GitLab에서 배포 상태를 확인하세요.');
  return projectLock(state, project.path, async () => {
    const root = d.projectApi(project);
    const pipeline = await api.get(root + `/pipelines/${record.pipeline_id}`);
    if (pipeline.sha !== record.sha || pipeline.ref !== target.ref) throw new ReleaseError('저장된 배포와 원격 파이프라인의 커밋이 다릅니다.');
    if (record.mode === 'requested' && pipeline.source !== 'api') throw new ReleaseError('저장된 파이프라인이 API 배포 요청이 아닙니다.');
    const remote = await api.pages(root + `/pipelines/${record.pipeline_id}/jobs`, { include_retried: 'false' });
    const byName = Object.fromEntries(remote.map((j) => [j.name, j]));
    if (!names || !names.length) {
      names = d.requestedJobNames(record.policy, environment, new Set(Object.keys(byName)));
      Object.assign(record, { job_names: names, job_ids: Object.fromEntries(names.map((n) => [n, byName[n].id])) });
      journal.save(row.id, record);
    }
    const selected = names.map((n) => byName[n] || {});
    if (selected.some((j) => ['failed', 'canceled'].includes(j.status))) {
      if (!selected.some((j) => ACTIVE.includes(j.status))) journal.save(row.id, record, 'failed');
      throw new ReleaseError('원격 배포 작업이 실패 또는 취소되었습니다. 자동으로 다시 실행하지 않습니다.');
    }
    const submitted = new Set(record.submitted_jobs || []);
    if (selected.some((j) => submitted.has(j.id) && j.status === 'manual')) {
      throw new ReleaseError('이전 실행 요청의 접수 여부를 확인할 수 없습니다. GitLab에서 해당 작업을 확인하세요.');
    }
    await runJobs(api, root, record.pipeline_id, record.sha, names, journal, row.id, record, opts);
    delete record.attention_required;
    journal.save(row.id, record, 'success');
    return { run_id: row.id, state: 'success', ...record };
  });
}

// Projects with a deployment in progress or needing a check (a running journal row). A pending project
// cannot be deployed in either environment (project_is_pending in the earlier tool).
function pendingProjects(state) {
  const out = new Map();
  const journal = new Journal(path.join(state.dir, 'runs.json'));
  for (const r of journal.activeRows()) if (!out.has(r.project)) out.set(r.project, { source: 'work-all', environment: r.environment, row: r });
  return out;
}

module.exports = {
  Journal, projectLock, withLease, reconcileCompletedRuns, runJobs, deployRequested, deploy, resume, pendingProjects,
  markerIn, leases,
};
