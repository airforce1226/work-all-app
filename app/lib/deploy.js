// Read-only deployment view, ported function for function from an earlier deploy tool written in Python, so
// the rules stay the same: deployment_target,
// snapshot, merged_changes, requested_job_names, deployment_gate_problems, release_problems,
// deployment_availability, deployment_overview, runner_status, merge_project_defaults, friendly_release_error.
// Nothing here writes to GitLab.
// `api` is a GitLab (lib/gitlab.js) or a test double with get(path, query) and pages(path, query).
'use strict';
const { ReleaseError } = require('./gitlab');
const site = require('./site');

const BRANCHES = { development: 'dev', production: 'main' };
const ENV_LABEL = { development: '개발', production: '운영' };
const STATUS = {
  success: '성공', failed: '실패', running: '진행 중', pending: '대기', manual: '실행 대기', created: '생성됨',
  skipped: '생략', canceled: '취소', blocked: '실행 대기', preparing: '준비 중', waiting_for_resource: '배포 순서 대기',
  scheduled: '예약',
};
const TEMPLATE = '자체 배포가 꺼진 공통 템플릿 프로젝트입니다.';
const CONFIGURE = '프로젝트 설정에서 배포 작업과 필수 검증 작업을 지정하세요.';
const POLICY_FILE = '.gitlab/ci/managed-deploy.json';
const NOT_ON_BRANCH = '선택한 커밋이 브랜치 최신 커밋에 포함되지 않습니다.';
// A requested deployment creates its pipeline on the branch, so it always runs at the branch head.
const POLICY_HEAD_ONLY = '배포 정책 방식 프로젝트는 브랜치 최신 커밋만 배포할 수 있습니다.';

const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k] === undefined ? null : o[k]]));
const projectApi = (project) => '/projects/' + encodeURIComponent(project.path);

function deploymentTarget(project, environment) {
  if (project.template_only) throw new ReleaseError(TEMPLATE);
  const target = project.environments[environment];
  if (target.ref !== BRANCHES[environment]) throw new ReleaseError('개발 배포는 dev, 운영 배포는 main 브랜치만 사용할 수 있습니다.');
  if (target.unavailable_reason) throw new ReleaseError(target.unavailable_reason);
  return target;
}

// `sha` evaluates pipeline and policy at that commit instead of the head (head_sha still reports the
// branch head; reachable says whether that commit is the head or one of its ancestors).
async function snapshot(api, project, environment, { includeOpenMrs = false, sha: at = null } = {}) {
  const target = deploymentTarget(project, environment);
  const root = projectApi(project);
  const branch = await api.get(root + '/repository/branches/' + encodeURIComponent(target.ref));
  const head = branch.commit.id;
  const sha = at || head;
  let reachable = true;
  if (sha !== head) {
    // On the branch when it is the merge base of itself and the head.
    const query = new URLSearchParams([['refs[]', sha], ['refs[]', head]]).toString();
    const common = await api.get(root + '/repository/merge_base?' + query);
    reachable = !!common && common.id === sha;
  }
  const pipelines = await api.get(root + '/pipelines', { ref: target.ref, sha, source: 'push', order_by: 'id', sort: 'desc', per_page: 1 });
  // MR pipelines are not branch integration evidence.
  const pipeline = (pipelines || []).find((p) => p.source === 'push') || null;
  const mrs = includeOpenMrs ? await api.pages(root + '/merge_requests', { state: 'opened', target_branch: target.ref }) : [];
  const deployments = await api.get(root + '/deployments', {
    environment: target.environment, status: 'success', order_by: 'id', sort: 'desc', per_page: 1,
  });
  const last = deployments && deployments.length ? pick(deployments[0], ['id', 'sha', 'ref', 'status', 'created_at', 'updated_at']) : null;
  let policy = null;
  try {
    const doc = await api.get(root + '/repository/files/' + encodeURIComponent(POLICY_FILE), { ref: sha });
    if (doc && doc.content) {
      policy = JSON.parse(Buffer.from(doc.content, 'base64').toString('utf8'));
      if (policy.protocol !== 1) throw new ReleaseError('지원하지 않는 배포 정책입니다. 프로그램을 업데이트하세요.');
    }
  } catch (err) {
    if (!(err instanceof ReleaseError) || !String(err.message).includes('HTTP 404')) throw err;
  }
  return {
    ref: target.ref, sha, head_sha: head, reachable, protected: branch.protected, deploy_policy: policy, pipeline, last_deployment: last,
    merge_requests: mrs.map((m) => pick(m, ['iid', 'title', 'sha', 'draft', 'detailed_merge_status', 'web_url'])),
    jobs: target.jobs || [],
  };
}

// Only commits reachable between the deployed and the selected branch heads.
async function mergedChanges(api, project, current) {
  const last = current.last_deployment;
  if (!last) return { commits: [], baseline_missing: true, incomplete: false };
  if (last.sha === current.sha) return { commits: [], baseline_missing: false, incomplete: false };
  const cmp = await api.get(projectApi(project) + '/repository/compare', { from: last.sha, to: current.sha, straight: 'true' });
  return {
    commits: (cmp.commits || []).map((c) => pick(c, ['id', 'title', 'author_name', 'committed_date', 'web_url'])),
    baseline_missing: false, incomplete: !!cmp.compare_timeout,
  };
}

// Repository-owned entry points, then only their required DAG ancestors.
function requestedJobNames(policy, environment, available = null) {
  const selected = (((policy.environments || {})[environment]) || {}).jobs || [];
  if (!selected.length) throw new ReleaseError('이 브랜치에 지원되는 배포 작업이 없습니다.');
  const dependencies = policy.dependencies || {};
  const result = [];
  const visiting = new Set();
  const visit = (name) => {
    if (result.includes(name)) return;
    if (visiting.has(name)) throw new ReleaseError('배포 작업 의존성이 순환합니다.');
    visiting.add(name);
    for (const edge of dependencies[name] || []) {
      const dep = typeof edge === 'string' ? edge : edge.job;
      if (typeof edge === 'object' && edge.optional) continue;
      if (available === null || available.has(dep)) visit(dep);
    }
    visiting.delete(name);
    result.push(name);
  };
  for (const name of selected) {
    if (available !== null && !available.has(name)) {
      throw new ReleaseError(`배포 작업 ${name}이 없습니다. 배포 중지 플래그와 프로젝트 설정을 확인하세요.`);
    }
    visit(name);
  }
  return result;
}

// Integration checks; manual release preparation stays in the API DAG.
function deploymentGateProblems(current, jobs) {
  if (!current.pipeline) return ['현재 커밋의 브랜치 파이프라인이 없습니다.'];
  const errors = [];
  if (['failed', 'canceled', 'skipped'].includes(current.pipeline.status)) errors.push('현재 커밋의 브랜치 파이프라인이 실패·취소·생략 상태입니다.');
  const byName = Object.fromEntries(jobs.map((j) => [j.name, j]));
  const policyJob = byName[site.get().policyJob] || {}; // the job checking the deploy policy (site settings)
  if (policyJob.status !== 'success' || ((policyJob.commit || {}).id) !== current.sha) errors.push('배포 정책 검증이 완료되지 않았습니다.');
  for (const job of jobs) {
    if (['manual', 'skipped'].includes(job.status)) continue;
    if (job.allow_failure && ['failed', 'canceled'].includes(job.status)) continue;
    if (job.status !== 'success' || ((job.commit || {}).id) !== current.sha) errors.push(`검증 미완료: ${job.name}`);
  }
  return errors;
}

function releaseProblems(project, environment, current, jobs) {
  const target = project.environments[environment];
  let errors = [];
  if (project.template_only) errors.push(TEMPLATE);
  if (target.ref !== BRANCHES[environment]) errors.push('개발은 dev, 운영은 main 브랜치만 배포할 수 있습니다.');
  if (target.unavailable_reason) errors.push(target.unavailable_reason);
  if (!(target.jobs && target.jobs.length) || !(target.gates && target.gates.length)) errors.push(CONFIGURE);
  if (environment === 'production' && !current.protected) errors.push('운영 배포는 보호 브랜치에서만 실행할 수 있습니다.');
  if (!current.pipeline) errors.push('현재 커밋의 브랜치 파이프라인이 없습니다.');
  if ((current.last_deployment || {}).sha === current.sha) errors.push('현재 커밋은 이미 배포되어 있습니다.');
  if (current.head_sha && current.sha !== current.head_sha) {
    if (!current.reachable) errors.push(NOT_ON_BRANCH);
    if (current.deploy_policy) errors.push(POLICY_HEAD_ONLY);
  }
  if (current.deploy_policy) {
    // The repository policy supersedes stale local job/gate lists after update.
    errors = errors.filter((e) => e !== CONFIGURE);
    try { requestedJobNames(current.deploy_policy, environment); } catch (err) {
      if (!(err instanceof ReleaseError)) throw err;
      errors.push(err.message);
    }
    return errors.concat(deploymentGateProblems(current, jobs));
  }
  errors.push('프로젝트의 배포 분리 설정이 아직 반영되지 않았습니다.');
  const byName = Object.fromEntries(jobs.map((j) => [j.name, j]));
  for (const name of target.gates || []) {
    const job = byName[name] || {};
    if (job.status !== 'success' || ((job.commit || {}).id) !== current.sha) errors.push(`검증 미완료: ${name}`);
  }
  for (const name of target.jobs || []) {
    const job = byName[name] || {};
    if (job.status !== 'manual' || ((job.commit || {}).id) !== current.sha) errors.push(`수동 배포 대기 상태가 아닙니다: ${name}`);
  }
  return errors;
}

const jobsOf = (api, project, pipeline) => (pipeline
  ? api.pages(projectApi(project) + `/pipelines/${pipeline.id}/jobs`, { include_retried: 'false' }) : Promise.resolve([]));

// Runs fn over items, at most `limit` at a time, keeping order (ThreadPoolExecutor(max_workers=4).map).
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// The same checks as the deploy button for every project; never submits a pipeline or job. Policy files
// are cached per commit (immutable); pipelines and jobs are always read fresh.
async function availability(api, projects, environment, policyCache = null) {
  const reader = {
    get: async (path, query) => {
      if (policyCache && path.includes('/repository/files/')) {
        const key = path + '@' + ((query || {}).ref || '');
        if (!policyCache.has(key)) policyCache.set(key, api.get(path, query));
        try { return await policyCache.get(key); } catch (err) { policyCache.delete(key); throw err; }
      }
      return api.get(path, query);
    },
    pages: (path, query) => api.pages(path, query),
  };
  return mapLimit(Object.entries(projects), 4, async ([name, project]) => {
    try {
      const target = (project.environments || {})[environment] || null;
      if (project.template_only) return { name, ready: false, problems: [TEMPLATE], unavailable: true };
      if (!target || target.unavailable_reason) {
        return { name, ready: false, problems: [(target && target.unavailable_reason) || '지원되지 않는 환경'], unavailable: true };
      }
      const current = await snapshot(reader, project, environment);
      const jobs = await jobsOf(api, project, current.pipeline);
      const problems = releaseProblems(project, environment, current, jobs);
      return { name, ready: !problems.length, problems, current, jobs };
    } catch (err) {
      const detail = err instanceof ReleaseError ? err.message : '프로젝트 조회에 실패했습니다.';
      return { name, ready: false, problems: [detail], query_failed: true };
    }
  });
}

// The latest MR merged into ref and the commit it left there (the overview's rule).
async function latestMergedMr(api, project, ref) {
  const mrs = await api.get(projectApi(project) + '/merge_requests', { state: 'merged', target_branch: ref, order_by: 'merged_at', sort: 'desc', per_page: 1 });
  if (!mrs || !mrs.length) return null;
  return { ...pick(mrs[0], ['iid', 'title', 'web_url', 'merged_at']), sha: mrs[0].merge_commit_sha || mrs[0].squash_commit_sha || null };
}

// 마지막 MR 배포: the head's rules, evaluated at the latest merged MR's commit. behind = commits on the
// branch after it (null when unknown); they would not be deployed.
async function lastMrDetail(api, project, environment, current, jobs, errors) {
  const out = { last_mr: null, last_mr_problems: [], last_mr_current: null };
  try {
    const mr = await latestMergedMr(api, project, current.ref);
    if (!mr) return { ...out, last_mr_problems: [`${current.ref}에 병합된 MR이 없습니다.`] };
    out.last_mr = { ...mr, head_sha: current.sha, behind: 0 };
    if (!mr.sha) return { ...out, last_mr_problems: ['MR 병합 커밋 정보가 없습니다.'] };
    if (mr.sha === current.sha) return { ...out, last_mr_current: current, last_mr_problems: errors };
    const at = await snapshot(api, project, environment, { sha: mr.sha });
    out.last_mr_current = at;
    out.last_mr_problems = releaseProblems(project, environment, at, await jobsOf(api, project, at.pipeline));
    out.last_mr.head_sha = at.head_sha;
    out.last_mr.behind = null;
    if (at.reachable) {
      const cmp = await api.get(projectApi(project) + '/repository/compare', { from: mr.sha, to: at.head_sha, straight: 'true' });
      if (!cmp.compare_timeout) out.last_mr.behind = (cmp.commits || []).length;
    }
  } catch (err) {
    // Only this button is affected: an old commit's broken policy file must not fail the head's view.
    out.last_mr_problems = [err instanceof ReleaseError ? err.message : 'MR 정보를 조회하지 못했습니다.'];
  }
  return out;
}

// What the deploy view shows for one project.
async function detail(api, project, environment) {
  const current = await snapshot(api, project, environment);
  const changes = await mergedChanges(api, project, current);
  const jobs = await jobsOf(api, project, current.pipeline);
  const errors = releaseProblems(project, environment, current, jobs);
  let check = errors.length ? '검증 대기' : '배포 준비 완료';
  if (['failed', 'canceled'].includes((current.pipeline || {}).status)) check = '검증 실패';
  else if ((current.last_deployment || {}).sha === current.sha) check = '이미 배포됨';
  const note = changes.baseline_missing ? '성공 배포 이력이 없어 변경 범위를 계산할 수 없습니다.'
    : changes.incomplete ? 'GitLab 변경 비교가 시간 초과되어 일부 변경만 표시될 수 있습니다.'
      : `이미 병합된 미배포 커밋 ${changes.commits.length}개`;
  const notice = errors.length ? '배포 대기 · ' + [...new Set(errors)].join(' / ') : '배포 준비 완료 · 선택한 버전을 배포할 수 있습니다.';
  const mr = await lastMrDetail(api, project, environment, current, jobs, errors);
  return {
    current, changes, check, notice, note, ready: !errors.length, problems: errors,
    ...mr, last_mr_ready: !!(mr.last_mr && mr.last_mr_current) && !mr.last_mr_problems.length,
    jobs: jobs.map((j) => ({ ...pick(j, ['id', 'name', 'stage', 'status', 'web_url']), label: STATUS[j.status] || j.status })),
  };
}

const MR_DEPLOY_STATUS = {
  deployed: '배포 포함', not_deployed: '미배포', no_history: '배포 이력 없음', no_mr: '병합 MR 없음', unknown: '확인 필요', not_target: '배포 대상 아님',
};

// 전체 배포 현황 (deployment_overview): the latest merged target MR compared with the last successful
// target deployment. `cache` (a Map) keeps merge_base answers per (project, merge, deployed) commit pair;
// a pair's ancestry never changes, and a rollback is a new pair, so it is never hidden.
async function overview(api, projects, environment, cache = null) {
  return mapLimit(Object.entries(projects), 4, async ([name, project]) => {
    const target = (project.environments || {})[environment] || {};
    const ref = BRANCHES[environment];
    const row = { name, ref, environment, state: 'unknown', mr: null, open_mr: null, last_success: null, last_attempt: null, head: '', detail: '' };
    try {
      const root = projectApi(project);
      const mrs = await api.get(root + '/merge_requests', { state: 'merged', target_branch: ref, order_by: 'merged_at', sort: 'desc', per_page: 1 });
      if (mrs && mrs.length) row.mr = pick(mrs[0], ['iid', 'title', 'merged_at', 'web_url', 'merge_commit_sha', 'squash_commit_sha']);
      const opened = await api.get(root + '/merge_requests', { state: 'opened', target_branch: ref, order_by: 'created_at', sort: 'desc', per_page: 1 });
      row.open_mr = opened && opened.length ? pick(opened[0], ['iid', 'title', 'web_url']) : null;
      const envName = 'environment' in target ? target.environment : environment;
      // ref filter: a deployment of another branch to this environment is not evidence for this one.
      const successful = await api.get(root + '/deployments', { environment: envName, ref, status: 'success', order_by: 'id', sort: 'desc', per_page: 1 });
      const attempts = await api.get(root + '/deployments', { environment: envName, ref, order_by: 'id', sort: 'desc', per_page: 1 });
      const publicDeployment = (x) => ({ ...pick(x, ['id', 'sha', 'ref', 'status', 'created_at', 'updated_at']), web_url: (x.deployable || {}).web_url || null });
      row.last_success = successful && successful.length ? publicDeployment(successful[0]) : null;
      row.last_attempt = attempts && attempts.length ? publicDeployment(attempts[0]) : null;
      if (project.template_only || !Object.keys(target).length || target.unavailable_reason) {
        row.state = 'not_target';
        row.detail = project.template_only ? '자체 배포를 꺼둔 공통 템플릿 저장소입니다.' : target.unavailable_reason || '지원되지 않는 배포 환경입니다.';
        return row;
      }
      row.head = (await api.get(root + '/repository/branches/' + encodeURIComponent(ref))).commit.id;
      if (!row.mr) return Object.assign(row, { state: 'no_mr', detail: `${ref}에 병합된 MR이 없습니다.` });
      if (!row.last_success) return Object.assign(row, { state: 'no_history', detail: '성공 배포 이력이 없어 최근 병합 MR의 배포 여부를 확인할 수 없습니다.' });
      if (row.last_success.ref !== ref) return Object.assign(row, { detail: '성공 배포 이력의 브랜치가 선택한 환경과 다릅니다.' });
      const mergeSha = row.mr.merge_commit_sha || row.mr.squash_commit_sha;
      const deployedSha = row.last_success.sha;
      if (!mergeSha || !deployedSha) return Object.assign(row, { detail: 'MR 병합 커밋 또는 배포 커밋 정보가 없습니다.' });
      let included;
      if (mergeSha === deployedSha) included = true;
      else {
        const key = JSON.stringify([root, mergeSha, deployedSha]);
        if (cache && cache.has(key)) included = cache.get(key);
        else {
          // The merge commit is in the deployed version when it is their merge base.
          const query = new URLSearchParams([['refs[]', mergeSha], ['refs[]', deployedSha]]).toString();
          const common = await api.get(root + '/repository/merge_base?' + query);
          if (!common.id) throw new ReleaseError('커밋 포함 관계를 확인하지 못했습니다.');
          included = common.id === mergeSha;
          if (cache) cache.set(key, included);
        }
      }
      Object.assign(row, included
        ? { state: 'deployed', detail: '최근 병합 MR의 커밋이 마지막 성공 배포 버전에 포함됩니다.' }
        : { state: 'not_deployed', detail: '최근 병합 MR의 커밋이 마지막 성공 배포 버전에 포함되지 않습니다.' });
    } catch (err) {
      Object.assign(row, { state: 'unknown', detail: err instanceof ReleaseError ? err.message : '배포 현황 조회에 실패했습니다.' });
    }
    return row;
  });
}

// Runner 상태 (runner_status): runners assigned to the project and the project's own running jobs. Only
// project-scoped endpoints, so no admin rights are needed; what a token may not read stays unknown
// (details_unavailable, project_jobs null) instead of showing as 0 or offline.
async function runnerStatus(api, project) {
  const root = projectApi(project);
  const runners = await api.pages(root + '/runners');
  let jobs = [];
  let jobsError = false;
  try { jobs = await api.pages(root + '/jobs', { scope: 'running' }); } catch (err) {
    if (!(err instanceof ReleaseError)) throw err;
    jobsError = true;
  }
  const rows = await mapLimit(runners, 4, async (runner) => {
    const result = pick(runner, ['id', 'description', 'status', 'online', 'paused', 'job_execution_status']);
    try { Object.assign(result, pick(await api.get(`/runners/${runner.id}`), ['tag_list', 'run_untagged', 'access_level'])); } catch (err) {
      if (!(err instanceof ReleaseError)) throw err;
      result.details_unavailable = true;
    }
    result.project_jobs = jobsError ? null : jobs.filter((j) => (j.runner || {}).id === runner.id).length;
    return result;
  });
  return { runners: rows, jobs_error: jobsError };
}

// Adds newly supported projects on update while keeping operator settings (merge_project_defaults).
function mergeProjectDefaults(stored, defaults) {
  const clone = (x) => JSON.parse(JSON.stringify(x));
  if (!stored) return clone(defaults);
  const result = clone(stored);
  const strip = (u) => String(u || '').replace(/\/+$/, '');
  if (strip(result.gitlab_url) === strip(defaults.gitlab_url)) {
    result.projects = result.projects || {};
    for (const [name, project] of Object.entries(defaults.projects || {})) {
      if (!(name in result.projects)) result.projects[name] = clone(project);
      const existing = result.projects[name];
      if (existing.path === project.path && project.template_only && !('template_only' in existing)) existing.template_only = true;
    }
  }
  return result;
}

function friendlyError(message) {
  const text = String(message);
  if (text.includes('HTTP 401')) return 'GitLab 인증이 만료됐거나 토큰이 올바르지 않습니다(HTTP 401). GitLab 연결 설정에서 확인해 주세요.';
  if (text.startsWith('GitLab connection failed')) {
    const code = (/\(([^)]+)\)/.exec(text) || [])[1];
    return `이 PC에서 GitLab에 닿지 못했습니다${code ? ` (${code})` : ''}. 브라우저로 GitLab이 열리는지, 사내망·VPN 연결을 확인해 주세요.`;
  }
  if (text.includes('HTTP 403')) return '이 배포 정보를 조회할 권한이 없습니다(HTTP 403). GitLab 토큰과 프로젝트 접근 권한을 확인해 주세요.';
  return text;
}

// 배포 현황 in the 도구 list: for an account in group docker on the work server (it deploys there), with a
// GitLab token saved here or connected to GitLab in this run (without saving). docker null: not known yet
// (hidden until then). The SSH-session user has no work server to ask and keeps it.
const GROUPS_SCRIPT = "printf 'WA_GROUPS=%s\\n' \"$(id -nG 2>/dev/null)\"\n";

// true / false from GROUPS_SCRIPT's output; null when the line is missing (ask again).
function inDockerGroup(out) {
  const m = /^WA_GROUPS=(.*?)\r?$/m.exec(String(out));
  return m ? m[1].trim().split(/\s+/).includes('docker') : null;
}

function deployVisible({ mode, docker, token, connected, local }) {
  if (local) return false; // this PC's WSL (local mode): no work-server account to deploy with
  return mode === 'ssh' || !!token || !!connected || docker === true;
}

// The saved GitLab connection belongs to the work-server account that made it: deploy.json is
// { accounts: { 'user@host:port': { gitlab_url, token } } }. Before that it held one { gitlab_url, token }
// for the whole PC, so another account logged in on the same PC used that token (and saw 배포 현황).
// That old entry goes only to an account allowed to deploy without a token of its own (legacyAllowed: group
// docker, or the SSH-session user), which then keeps it. The host is compared without case.
function accountKey(profile) {
  const s = (profile && profile.ssh) || {};
  const host = String(s.host || '').trim().toLowerCase();
  return s.user && host ? `${s.user}@${host}:${Number(s.port) || 22}` : 'local';
}

const legacyAllowed = ({ mode, docker }) => mode === 'ssh' || docker === true;

const legacyEntry = (file) => (file && (file.token || file.gitlab_url) ? { gitlab_url: file.gitlab_url, token: file.token } : null);

// This account's { gitlab_url?, token? } ({} when none). allowed: legacyAllowed for this account.
function savedFor(file, key, allowed) {
  const own = file && file.accounts && file.accounts[key];
  if (own) return { ...own };
  const old = legacyEntry(file);
  return old && allowed ? old : {};
}

// Whether this account is using the old PC-wide entry now (no entry of its own, and allowed): then it takes
// it over on its next write, and only then.
function claimNeeded(file, key, allowed) {
  return !!(allowed && legacyEntry(file) && !(file.accounts && file.accounts[key]));
}

// The file with this account's entry set (entry) or removed (null). The old single entry is dropped once
// its account has taken it (claim, from claimNeeded) and otherwise kept for one.
function withSaved(file, key, entry, { claim = false } = {}) {
  const old = legacyEntry(file);
  const accounts = { ...((file && file.accounts) || {}) };
  if (entry) accounts[key] = entry;
  else delete accounts[key];
  const out = { accounts };
  if (old && !claim) Object.assign(out, old);
  return out;
}

module.exports = {
  GROUPS_SCRIPT, inDockerGroup, deployVisible, accountKey, legacyAllowed, savedFor, claimNeeded, withSaved,
  BRANCHES, ENV_LABEL, STATUS, ReleaseError, projectApi, deploymentTarget, snapshot, mergedChanges, requestedJobNames,
  deploymentGateProblems, releaseProblems, availability, detail, mergeProjectDefaults, friendlyError, mapLimit,
  MR_DEPLOY_STATUS, overview, runnerStatus, latestMergedMr, jobsOf,
};
