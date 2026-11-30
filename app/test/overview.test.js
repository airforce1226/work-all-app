// Mirrors the earlier deploy tool's tests/test_deployment_overview.py and tests/test_runner_status.py, test for test.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const d = require('../lib/deploy');
const release = require('../lib/release');
const { ReleaseError } = require('../lib/gitlab');

const [A, B, C] = ['a', 'b', 'c'].map((x) => x.repeat(40));

// The Python API double: answers by project name (the last part of the encoded path) and case flags.
function api(cases) {
  const calls = [];
  return {
    calls,
    async get(path, query = {}) {
      calls.push([path, query]);
      const name = decodeURIComponent(path.split('/')[2]).split('/').pop();
      const c = cases[name];
      if (c.denied) throw new ReleaseError('HTTP 403');
      if (path.endsWith('/merge_requests')) {
        if (query.state === 'opened') return c.open ? [{ iid: 99, title: 'Still open', web_url: 'https://git.example/mr/99' }] : [];
        if (c.no_mr) return [];
        return [{ iid: 5, title: 'Latest merged', merge_commit_sha: 'merge' in c ? c.merge : B, squash_commit_sha: c.squash,
          merged_at: '2026-10-24T00:00:00Z', web_url: 'https://git.example/mr/5' }];
      }
      if (path.endsWith('/deployments')) {
        if (c.no_history && query.status === 'success') return [];
        return [{ id: 10, sha: c.deployed || B, ref: c.ref || query.ref, status: query.status ? 'success' : c.attempt || 'success',
          created_at: '2026-10-24T00:00:00Z', deployable: { web_url: 'https://git.example/job/10' } }];
      }
      if (path.includes('/repository/branches/')) return { commit: { id: C } };
      if (path.includes('/repository/merge_base?')) {
        if (c.base_error) throw new ReleaseError('HTTP 404');
        return { id: c.base || A };
      }
      throw new Error('unexpected ' + path);
    },
    async pages(path) { throw new Error('unexpected ' + path); },
  };
}

const project = (name) => ({ path: 'team/' + name, environments: {
  development: { ref: 'dev', environment: 'development' }, production: { ref: 'main', environment: 'production' } } });
const byName = (rows) => Object.fromEntries(rows.map((r) => [r.name, r]));

test('equal, descendant, rollback and failure states are distinct', async () => {
  const cases = { equal: {}, descendant: { merge: A, base: A }, rollback: { merge: C, deployed: A, base: A },
    failed_later: { attempt: 'failed' }, running_new: { merge: C, deployed: A, base: A, attempt: 'running' },
    no_history: { no_history: true }, no_mr: { no_mr: true, open: true }, denied: { denied: true },
    unknown_commit: { merge: null }, base_error: { merge: A, base_error: true }, squash: { merge: null, squash: B } };
  const fake = api(cases);
  const rows = byName(await d.overview(fake, Object.fromEntries(Object.keys(cases).map((n) => [n, project(n)])), 'development'));
  for (const name of ['equal', 'descendant', 'failed_later', 'squash']) assert.strictEqual(rows[name].state, 'deployed', name);
  for (const name of ['rollback', 'running_new']) assert.strictEqual(rows[name].state, 'not_deployed', name);
  assert.strictEqual(rows.failed_later.last_attempt.status, 'failed');
  assert.strictEqual(rows.running_new.last_attempt.status, 'running');
  assert.strictEqual(rows.no_history.state, 'no_history');
  assert.strictEqual(rows.no_mr.state, 'no_mr');
  assert.strictEqual(rows.no_mr.open_mr.iid, 99);
  for (const name of ['denied', 'unknown_commit', 'base_error']) assert.strictEqual(rows[name].state, 'unknown', name);
  for (const [path, query] of fake.calls) {
    if (path.endsWith('/merge_requests')) {
      assert.strictEqual(query.target_branch, 'dev');
      if (query.state === 'merged') assert.strictEqual(query.order_by, 'merged_at');
    }
  }
  assert.strictEqual(rows.equal.last_attempt.web_url, 'https://git.example/job/10');
  assert.ok(fake.calls.some(([p]) => p.endsWith(`/repository/merge_base?refs%5B%5D=${C}&refs%5B%5D=${A}`)), 'both refs[] are sent');
});

test('ancestry cache does not hide a later rollback', async () => {
  const cases = { example: { merge: A, deployed: B, base: A } };
  const fake = api(cases);
  const cache = new Map();
  const projects = { example: project('example') };
  const bases = () => fake.calls.filter(([p]) => p.includes('/merge_base?')).length;
  for (let i = 0; i < 2; i++) assert.strictEqual((await d.overview(fake, projects, 'development', cache))[0].state, 'deployed');
  assert.strictEqual(bases(), 1);
  Object.assign(cases.example, { merge: A, deployed: C, base: B });
  assert.strictEqual((await d.overview(fake, projects, 'development', cache))[0].state, 'not_deployed');
  assert.strictEqual(bases(), 2);
});

test('production queries main and its configured environment', async () => {
  const fake = api({ example: {} });
  const p = project('example');
  p.environments.production.environment = 'live';
  assert.strictEqual((await d.overview(fake, { example: p }, 'production'))[0].state, 'deployed');
  for (const [path, query] of fake.calls) {
    if (path.endsWith('/merge_requests')) assert.strictEqual(query.target_branch, 'main');
    if (path.endsWith('/deployments')) assert.deepStrictEqual([query.environment, query.ref], ['live', 'main']);
  }
});

test('wrong deployment ref is unknown', async () => {
  const fake = api({ example: { ref: 'main' } });
  assert.strictEqual((await d.overview(fake, { example: project('example') }, 'development'))[0].state, 'unknown');
});

test('template is visible but cannot create deployment pipelines', async () => {
  const p = { ...project('starter'), template_only: true };
  assert.strictEqual((await d.overview(api({ starter: {} }), { starter: p }, 'development'))[0].state, 'not_target');
  const calls = [];
  const writer = { get: async (...a) => { calls.push(a); }, pages: async (...a) => { calls.push(a); } }; // no post: a write would throw
  const rows = await d.availability(writer, { starter: p }, 'development');
  assert.strictEqual(rows[0].ready, false);
  await assert.rejects(release.deploy(writer, p, 'development', B, { dir: '/nonexistent' }, { timeoutMs: 5 }), /템플릿/);
  assert.deepStrictEqual(calls, [], 'nothing is read or written');
});

test('update migrates template role without overwriting explicit configuration', () => {
  const defaults = { gitlab_url: 'https://git.example', projects: { starter: { ...project('starter'), template_only: true } } };
  const stored = JSON.parse(JSON.stringify(defaults));
  delete stored.projects.starter.template_only;
  stored.projects.starter.environments.development.jobs = ['custom'];
  const merged = d.mergeProjectDefaults(stored, defaults);
  assert.strictEqual(merged.projects.starter.template_only, true);
  assert.deepStrictEqual(merged.projects.starter.environments.development.jobs, ['custom']);
  stored.projects.starter.template_only = false;
  assert.strictEqual(d.mergeProjectDefaults(stored, defaults).projects.starter.template_only, false);
});

test('project jobs and runner tags are read without global admin endpoints', async () => {
  const calls = [];
  const fake = {
    async pages(path, query = {}) {
      calls.push(['pages', path]);
      if (path.endsWith('/runners')) return [{ id: 1, online: true, paused: false }, { id: 2, online: false, paused: true }];
      assert.ok(path.endsWith('/projects/team%2Fexample/jobs'));
      assert.deepStrictEqual(query, { scope: 'running' });
      return [{ id: 10, runner: { id: 1 } }, { id: 11, runner: { id: 1 } }];
    },
    async get(path) { calls.push(['get', path]); return { tag_list: ['dood-dev'], access_level: 'ref_protected', run_untagged: false }; },
  };
  const result = await d.runnerStatus(fake, { path: 'team/example' });
  assert.deepStrictEqual(result.runners.map((r) => r.project_jobs), [2, 0]);
  assert.deepStrictEqual(result.runners[0].tag_list, ['dood-dev']);
  assert.strictEqual(result.jobs_error, false);
  assert.deepStrictEqual(calls.filter(([k]) => k === 'get').map(([, p]) => p).sort(), ['/runners/1', '/runners/2']);
});

test('missing permissions are unknown instead of zero or offline', async () => {
  const fake = {
    async pages(path) {
      if (path.endsWith('/runners')) return [{ id: 1, online: true, paused: false }];
      throw new ReleaseError('HTTP 403');
    },
    async get() { throw new ReleaseError('HTTP 403'); },
  };
  const result = await d.runnerStatus(fake, { path: 'team/example' });
  assert.strictEqual(result.jobs_error, true);
  assert.strictEqual(result.runners[0].project_jobs, null);
  assert.strictEqual(result.runners[0].online, true);
  assert.strictEqual(result.runners[0].details_unavailable, true);
});
