// Mirrors the earlier deploy tool's Python tests for the read-only rules (test_deployment_availability.py,
// test_desktop_support.py, test_deployctl.py, test_deployment_overview.py merge rules).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const d = require('../lib/deploy');
const { GitLab, ReleaseError } = require('../lib/gitlab');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const POLICY = { protocol: 1, environments: { development: { jobs: ['deploy'] }, production: { jobs: ['deploy'] } } };

// A GitLab double answering by path; `state` changes the answers between calls.
function fakeApi(state) {
  const reads = [];
  return {
    reads,
    async get(path, query = {}) {
      reads.push([path, query]);
      if (state.fail && path.includes(state.fail.path)) throw new ReleaseError(state.fail.error);
      if (path.includes('/repository/branches/')) return { commit: { id: state.sha }, protected: state.protected !== false };
      if (path.endsWith('/pipelines')) return state.pipeline === null ? [] : [{ id: 1, source: 'push', status: state.pipelineStatus || 'success' }];
      if (path.endsWith('/deployments')) return state.deployed ? [{ id: 9, sha: state.deployed, ref: 'dev', status: 'success' }] : [];
      if (path.includes('/repository/files/')) {
        if (state.policy === null) throw new ReleaseError('GitLab GET returned HTTP 404');
        return { content: b64(state.policy || POLICY) };
      }
      if (path.endsWith('/repository/compare')) return { commits: [{ id: 'c1', title: 'feat', author_name: 'a', committed_date: 't', web_url: 'u' }], compare_timeout: !!state.timeout };
      if (path.endsWith('/merge_requests')) return state.mrs || [];
      throw new Error('unexpected ' + path);
    },
    async pages(path) {
      reads.push([path, {}]);
      return state.jobs || [{ name: 'deploy:policy-test', status: 'success', commit: { id: state.sha } }];
    },
  };
}

const project = (name, extra = {}) => ({
  path: 'team/' + name,
  environments: { development: { ref: 'dev', environment: 'development', jobs: ['deploy'], gates: ['build'], ...extra } },
});

test('availability counts only undeployed passing projects and reports failures', async () => {
  const projects = { ready: project('ready'), deployed: project('deployed'), failed: project('failed'), denied: project('denied'),
    unsupported: project('unsupported', { unavailable_reason: '검증 전용' }), tmpl: { ...project('tmpl'), template_only: true } };
  const api = {
    reads: [],
    async get(path, q) {
      const name = path.split('%2F')[1].split('/')[0];
      const s = { sha: 'a', deployed: name === 'deployed' ? 'a' : null, pipelineStatus: name === 'failed' ? 'failed' : 'success',
        fail: name === 'denied' ? { path: '/branches/', error: 'GitLab GET returned HTTP 403' } : null };
      return fakeApi(s).get(path, q);
    },
    async pages() { return [{ name: 'deploy:policy-test', status: 'success', commit: { id: 'a' } }]; },
  };
  const rows = await d.availability(api, projects, 'development');
  assert.deepStrictEqual(rows.filter((r) => r.ready).map((r) => r.name), ['ready']);
  assert.strictEqual(rows.filter((r) => r.query_failed).length, 1);
  assert.match(rows.find((r) => r.name === 'denied').problems[0], /HTTP 403/);
  assert.strictEqual(rows.find((r) => r.name === 'unsupported').unavailable, true);
  assert.deepStrictEqual(rows.find((r) => r.name === 'tmpl').problems, ['자체 배포가 꺼진 공통 템플릿 프로젝트입니다.']);
  assert.ok(rows.find((r) => r.name === 'deployed').problems.includes('현재 커밋은 이미 배포되어 있습니다.'));
});

test('policy cache is pinned to the commit and job status is always read again', async () => {
  const state = { sha: 'a' };
  const api = fakeApi(state);
  const projects = { example: { path: 'team/example', environments: { development: { ref: 'dev', environment: 'development' } } } };
  const cache = new Map();
  assert.strictEqual((await d.availability(api, projects, 'development', cache))[0].ready, true);
  state.jobs = [{ name: 'deploy:policy-test', status: 'failed', commit: { id: 'a' } }];
  assert.strictEqual((await d.availability(api, projects, 'development', cache))[0].ready, false);
  state.sha = 'b';
  state.jobs = null;
  assert.strictEqual((await d.availability(api, projects, 'development', cache))[0].ready, true);
  assert.deepStrictEqual(api.reads.filter(([p]) => p.includes('/repository/files/')).map(([, q]) => q.ref), ['a', 'b']);
});

test('gate problems: pipeline state, policy test on this commit, every non-manual job', () => {
  const cur = { sha: 'a', pipeline: { id: 1, status: 'success' } };
  assert.deepStrictEqual(d.deploymentGateProblems({ sha: 'a', pipeline: null }, []), ['현재 커밋의 브랜치 파이프라인이 없습니다.']);
  assert.deepStrictEqual(d.deploymentGateProblems(cur, [
    { name: 'deploy:policy-test', status: 'success', commit: { id: 'a' } },
    { name: 'deploy-dev', status: 'manual' }, { name: 'lint', status: 'failed', allow_failure: true, commit: { id: 'a' } },
    { name: 'skip', status: 'skipped' },
  ]), []);
  assert.deepStrictEqual(d.deploymentGateProblems({ ...cur, pipeline: { id: 1, status: 'canceled' } }, [
    { name: 'deploy:policy-test', status: 'success', commit: { id: 'old' } }, { name: 'build', status: 'running', commit: { id: 'a' } },
  ]), ['현재 커밋의 브랜치 파이프라인이 실패·취소·생략 상태입니다.', '배포 정책 검증이 완료되지 않았습니다.',
    '검증 미완료: deploy:policy-test', '검증 미완료: build']);
});

test('release problems: branch, protection, deployed commit, legacy projects without a policy', () => {
  const p = { path: 'team/x', environments: { production: { ref: 'dev', environment: 'production', jobs: ['deploy'], gates: ['build'] } } };
  const cur = { sha: 'a', protected: false, pipeline: { id: 1, status: 'success' }, last_deployment: { sha: 'a' }, deploy_policy: null };
  const problems = d.releaseProblems(p, 'production', cur, [{ name: 'build', status: 'success', commit: { id: 'a' } }]);
  assert.ok(problems.some((e) => e.includes('main')), 'production must use main');
  assert.ok(problems.includes('운영 배포는 보호 브랜치에서만 실행할 수 있습니다.'));
  assert.ok(problems.includes('현재 커밋은 이미 배포되어 있습니다.'));
  assert.ok(problems.includes('프로젝트의 배포 분리 설정이 아직 반영되지 않았습니다.'), 'no policy never enables the button');
  assert.ok(problems.includes('수동 배포 대기 상태가 아닙니다: deploy'));
  const cyclic = { protocol: 1, environments: { development: { jobs: ['a'] } }, dependencies: { a: ['b'], b: ['a'] } };
  assert.throws(() => d.requestedJobNames(cyclic, 'development'), /순환/);
  assert.deepStrictEqual(d.requestedJobNames({ protocol: 1, environments: { development: { jobs: ['deploy'] } },
    dependencies: { deploy: ['prepare', { job: 'notify', optional: true }] } }, 'development'), ['prepare', 'deploy']);
});

test('detail: changes need a deployment baseline; labels follow the deploy view', async () => {
  const p = project('x');
  const none = await d.detail(fakeApi({ sha: 'b', deployed: null }), p, 'development');
  assert.strictEqual(none.changes.baseline_missing, true);
  assert.strictEqual(none.note, '성공 배포 이력이 없어 변경 범위를 계산할 수 없습니다.');
  const ready = await d.detail(fakeApi({ sha: 'b', deployed: 'a' }), p, 'development');
  assert.deepStrictEqual([ready.check, ready.ready, ready.changes.commits.length], ['배포 준비 완료', true, 1]);
  assert.strictEqual(ready.note, '이미 병합된 미배포 커밋 1개');
  const deployed = await d.detail(fakeApi({ sha: 'a', deployed: 'a' }), p, 'development');
  assert.strictEqual(deployed.check, '이미 배포됨');
  const failed = await d.detail(fakeApi({ sha: 'b', deployed: 'a', pipelineStatus: 'failed' }), p, 'development');
  assert.strictEqual(failed.check, '검증 실패');
  assert.match(failed.notice, /^배포 대기 · /);
  const legacy = await d.detail(fakeApi({ sha: 'b', deployed: 'a', policy: null }), p, 'development');
  assert.ok(legacy.problems.includes('프로젝트의 배포 분리 설정이 아직 반영되지 않았습니다.'), '404 policy means legacy');
});

// Branch head 'h'; the latest MR (iid 5) merged at s.mr. Push pipelines and their jobs per commit.
function mrApi(s) {
  const pipelineOf = { h: 1, m: 2 };
  return {
    async get(path, q = {}) {
      if (path.includes('/repository/branches/')) return { commit: { id: 'h' }, protected: s.protected !== false };
      if (path.endsWith('/merge_requests')) return [{ iid: 5, title: 'feat: x', web_url: 'u', merged_at: 't', merge_commit_sha: s.mr }];
      if (path.includes('/repository/merge_base')) return { id: s.base || s.mr };
      if (path.endsWith('/pipelines')) return s.noPipeline === q.sha ? [] : [{ id: pipelineOf[q.sha], source: 'push', status: 'success' }];
      if (path.endsWith('/deployments')) return s.deployed ? [{ id: 9, sha: s.deployed, ref: 'dev', status: 'success' }] : [];
      if (path.includes('/repository/files/')) return { content: b64(POLICY) };
      if (path.endsWith('/repository/compare')) return q.from === 'm' ? { commits: [{ id: 'h' }, { id: 'x' }] } : { commits: [] };
      throw new Error('unexpected ' + path);
    },
    async pages(path) {
      const sha = path.includes('/pipelines/2/') ? 'm' : 'h';
      return [{ name: 'deploy:policy-test', status: sha === s.failAt ? 'failed' : 'success', commit: { id: sha } }];
    },
  };
}

test('detail: last MR at the head has exactly the head result', async () => {
  for (const s of [{ mr: 'h', deployed: 'a' }, { mr: 'h', deployed: 'h' }, { mr: 'h', failAt: 'h' }]) {
    const r = await d.detail(mrApi(s), project('x'), 'development');
    assert.deepStrictEqual([r.last_mr_ready, r.last_mr_problems], [r.ready, r.problems]);
    assert.deepStrictEqual([r.last_mr.iid, r.last_mr.sha, r.last_mr.head_sha, r.last_mr.behind], [5, 'h', 'h', 0]);
  }
  const none = await d.detail(fakeApi({ sha: 'b', deployed: 'a' }), project('x'), 'development');
  assert.deepStrictEqual([none.last_mr, none.last_mr_ready, none.last_mr_problems], [null, false, ['dev에 병합된 MR이 없습니다.']]);
});

test('detail: an older last MR is checked at its own commit and counts the commits it leaves out', async () => {
  const older = await d.detail(mrApi({ mr: 'm', deployed: 'a' }), project('x'), 'development');
  assert.deepStrictEqual([older.last_mr_ready, older.last_mr_problems, older.last_mr.behind], [false, ['배포 정책 방식 프로젝트는 브랜치 최신 커밋만 배포할 수 있습니다.'], 2]);
  assert.strictEqual(older.ready, true, 'the head view is unchanged');
  const notOnBranch = await d.detail(mrApi({ mr: 'm', base: 'z' }), project('x'), 'development');
  assert.ok(notOnBranch.last_mr_problems.includes('선택한 커밋이 브랜치 최신 커밋에 포함되지 않습니다.'));
  assert.strictEqual(notOnBranch.last_mr.behind, null);
  const deployed = await d.detail(mrApi({ mr: 'm', deployed: 'm' }), project('x'), 'development');
  assert.ok(deployed.last_mr_problems.includes('현재 커밋은 이미 배포되어 있습니다.'));
  const noPipeline = await d.detail(mrApi({ mr: 'm', noPipeline: 'm' }), project('x'), 'development');
  assert.ok(noPipeline.last_mr_problems.includes('현재 커밋의 브랜치 파이프라인이 없습니다.'));
  const failed = await d.detail(mrApi({ mr: 'm', failAt: 'm' }), project('x'), 'development');
  assert.ok(failed.last_mr_problems.includes('배포 정책 검증이 완료되지 않았습니다.'), 'the gate is read at the MR commit');
  assert.strictEqual(failed.ready, true);
});

test('mergeProjectDefaults adds projects, keeps operator settings and explicit template_only false', () => {
  const defaults = { gitlab_url: 'https://git.example', projects: { a: { path: 'team/a', template_only: true }, b: { path: 'team/b' } } };
  assert.deepStrictEqual(d.mergeProjectDefaults(null, defaults), defaults);
  const merged = d.mergeProjectDefaults({ gitlab_url: 'https://git.example/', projects: { a: { path: 'team/a', jobs: ['x'] }, c: { path: 'team/c' } } }, defaults);
  assert.deepStrictEqual(Object.keys(merged.projects).sort(), ['a', 'b', 'c']);
  assert.strictEqual(merged.projects.a.template_only, true);
  assert.deepStrictEqual(merged.projects.a.jobs, ['x']);
  const kept = d.mergeProjectDefaults({ gitlab_url: 'https://git.example', projects: { a: { path: 'team/a', template_only: false } } }, defaults);
  assert.strictEqual(kept.projects.a.template_only, false);
  const other = d.mergeProjectDefaults({ gitlab_url: 'https://other', projects: {} }, defaults);
  assert.deepStrictEqual(other.projects, {}, 'another server gets no default projects');
});

test('GitLab client: https only, redirects refused, HTTP errors without bodies, paging', async () => {
  assert.throws(() => new GitLab('http://git.example', 't'), /HTTPS/);
  assert.throws(() => new GitLab('https://u:p@git.example', 't'), /HTTPS/);
  const calls = [];
  const respond = (status, body, headers = {}) => ({
    status, ok: status >= 200 && status < 300, type: 'basic',
    headers: { get: (k) => (k in headers ? headers[k] : null) }, text: async () => (body === undefined ? '' : JSON.stringify(body)),
  });
  const queue = [respond(200, [1, 2], { 'X-Next-Page': '2' }), respond(200, [3], { 'X-Next-Page': '' }), respond(302), respond(500, { message: 'secret var' })];
  const api = new GitLab('https://git.example/', 'tok', async (url, init) => { calls.push([url, init]); return queue.shift(); });
  assert.deepStrictEqual(await api.pages('/projects/team%2Fx/jobs', { scope: 'running' }), [1, 2, 3]);
  assert.strictEqual(calls[0][0], 'https://git.example/api/v4/projects/team%2Fx/jobs?scope=running&per_page=100&page=1');
  assert.strictEqual(calls[0][1].headers['PRIVATE-TOKEN'], 'tok');
  assert.strictEqual(calls[0][1].redirect, 'manual');
  await assert.rejects(api.get('/user'), /redirect refused/);
  await assert.rejects(api.get('/user'), (e) => e.message === 'GitLab GET returned HTTP 500');
  assert.match(d.friendlyError('GitLab GET returned HTTP 401'), /인증이 만료/);
  assert.match(d.friendlyError('GitLab connection failed (ENOTFOUND); check status before repeating a write'), /닿지 못했습니다 \(ENOTFOUND\)/);
  assert.match(d.friendlyError('GitLab connection failed; check status before repeating a write'), /닿지 못했습니다\. /);
});

test('배포 현황 shows for group docker or a saved token; unknown groups hide it; the SSH-session user keeps it', () => {
  const v = (mode, docker, token) => d.deployVisible({ mode, docker, token });
  assert.strictEqual(v('tmux', null, false), false, 'hidden until the groups are read');
  assert.strictEqual(v('tmux', false, false), false);
  assert.strictEqual(v('tmux', true, false), true);
  assert.strictEqual(v('tmux', false, true), true);
  assert.strictEqual(v('tmux', null, true), true);
  assert.strictEqual(v('ssh', null, false), true);
  assert.strictEqual(v('ssh', false, true), true);
  // Connected in this run without saving the token: the page just used must not lose its row.
  assert.strictEqual(d.deployVisible({ mode: 'tmux', docker: false, token: false, connected: true }), true);
  assert.strictEqual(d.deployVisible({ mode: 'tmux', docker: null, token: false, connected: false }), false);
  // A local profile (this PC's WSL) has no work-server account to deploy with: hidden whatever else says.
  assert.strictEqual(d.deployVisible({ mode: 'tmux', docker: true, token: true, connected: true, local: true }), false);
  assert.strictEqual(d.deployVisible({ mode: 'tmux', docker: true, token: false, local: false }), true);
});

test('the saved GitLab token is per work-server account; the old PC-wide one goes only to a docker member or the SSH-session user', () => {
  const al = d.accountKey({ ssh: { user: 'alice', host: 'work.example', port: 22 } });
  const bo = d.accountKey({ ssh: { user: 'bob', host: 'work.example' } });
  assert.strictEqual(al, 'alice@work.example:22');
  assert.strictEqual(bo, 'bob@work.example:22');
  assert.strictEqual(d.accountKey({ ssh: { user: 'alice', host: ' Work.Example ', port: '2222' } }), 'alice@work.example:2222', 'host without case');
  assert.strictEqual(d.accountKey({ ssh: { user: '', host: '' } }), 'local');
  assert.strictEqual(d.accountKey(null), 'local');

  const allowed = (mode, docker) => d.legacyAllowed({ mode, docker });
  assert.strictEqual(allowed('tmux', true), true);
  assert.strictEqual(allowed('tmux', false), false);
  assert.strictEqual(allowed('tmux', null), false, 'not before the groups are read');
  assert.strictEqual(allowed('ssh', null), true, 'the SSH-session user has no groups to read');

  // Before: one { gitlab_url, token } for the PC. bob (not docker) must not get alice's token.
  const legacy = { gitlab_url: 'https://git.example', token: 'enc-al' };
  assert.deepStrictEqual(d.savedFor(legacy, bo, false), {});
  assert.strictEqual(d.claimNeeded(legacy, bo, false), false);
  assert.deepStrictEqual(d.savedFor(legacy, al, true), legacy);
  assert.deepStrictEqual(d.savedFor(legacy, 'local', allowed('ssh', null)), legacy);
  assert.strictEqual(d.deployVisible({ mode: 'tmux', docker: false, token: !!d.savedFor(legacy, bo, false).token }), false);

  // alice (docker) claims it: it becomes al's entry and the PC-wide one is gone.
  assert.strictEqual(d.claimNeeded(legacy, al, true), true);
  const claimed = d.withSaved(legacy, al, d.savedFor(legacy, al, true), { claim: true });
  assert.deepStrictEqual(claimed, { accounts: { [al]: legacy } });
  assert.strictEqual(d.claimNeeded(claimed, al, true), false);
  assert.deepStrictEqual(d.savedFor(claimed, bo, true), {}, 'claimed: another docker member does not get it either');

  // bob saves a token of their own: al's stays; bob forgetting theirs keeps al's.
  const both = d.withSaved(claimed, bo, { gitlab_url: 'https://git.example', token: 'enc-bo' });
  assert.strictEqual(d.savedFor(both, bo, false).token, 'enc-bo');
  assert.strictEqual(d.savedFor(both, al, true).token, 'enc-al');
  assert.deepStrictEqual(d.withSaved(both, bo, null), claimed);

  // A non-docker account saving before the old entry was claimed leaves it for a docker member.
  const early = d.withSaved(legacy, bo, { gitlab_url: 'https://git.example' }, { claim: d.claimNeeded(legacy, bo, false) });
  assert.strictEqual(early.token, 'enc-al');
  assert.strictEqual(d.savedFor(early, al, true).token, 'enc-al');
  assert.strictEqual(d.savedFor(early, bo, false).token, undefined);

  // A docker member with an entry of its own does not use the old one, so its disconnect leaves it.
  const ownAndOld = { ...legacy, accounts: { [al]: { gitlab_url: 'https://git.example', token: 'enc-al-new' } } };
  assert.strictEqual(d.claimNeeded(ownAndOld, al, true), false);
  assert.deepStrictEqual(d.withSaved(ownAndOld, al, null, { claim: false }), { accounts: {}, ...legacy });
  assert.deepStrictEqual(d.savedFor(null, al, true), {});
  assert.deepStrictEqual(d.savedFor({}, al, true), {});
  assert.strictEqual(d.claimNeeded(null, al, true), false);
});

test('inDockerGroup reads id -nG from GROUPS_SCRIPT', () => {
  assert.strictEqual(d.inDockerGroup('WA_GROUPS=lee sudo docker users\n'), true);
  assert.strictEqual(d.inDockerGroup('motd\nWA_GROUPS=docker\r\n'), true);
  assert.strictEqual(d.inDockerGroup('WA_GROUPS=lee workshare users\n'), false);
  assert.strictEqual(d.inDockerGroup('WA_GROUPS=dockerusers docker-ro\n'), false, 'whole names only');
  assert.strictEqual(d.inDockerGroup('WA_GROUPS=\n'), false);
  assert.strictEqual(d.inDockerGroup('sh: id: not found\n'), null);
  const { execFileSync } = require('child_process');
  const out = execFileSync('sh', ['-c', d.GROUPS_SCRIPT], { encoding: 'utf8' });
  const mine = execFileSync('id', ['-nG'], { encoding: 'utf8' }).trim().split(/\s+/);
  assert.strictEqual(d.inDockerGroup(out), mine.includes('docker'));
});
