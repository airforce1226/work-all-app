'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createMobileMr } = require('../lib/mobile-mr');

const origin = 'https://git.example.test';
const group = 'team';
const ref = 'team/project!15';
const project = { project_id: 12, iid: 15, references: { full: ref }, title: 'Update fixture',
  state: 'opened', source_branch: 'update', target_branch: 'main', web_url: origin + '/team/project/-/merge_requests/15' };
const pipeline = { id: 77, status: 'running', ref: 'update', sha: '0123456789abcdef0123456789abcdef01234567' };

const response = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('direct GitLab views use the SSH account credential only for same-origin reads', async (t) => {
  const calls = [];
  let resolved = 0;
  const token = 'fixture-value';
  const mr = createMobileMr({
    home: '/home/work-all-fixture',
    resolve: async ({ home }) => {
      assert.equal(home, '/home/work-all-fixture');
      resolved++;
      return { url: origin + '/gitlab/', group, token };
    },
    fetch: async (url, options) => {
      const u = new URL(url);
      assert.equal(u.origin, origin);
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'manual');
      assert.equal(options.headers['PRIVATE-TOKEN'], token);
      assert(u.pathname.startsWith('/gitlab/api/v4/'));
      const route = u.pathname.slice('/gitlab'.length);
      calls.push(route);
      if (route === '/api/v4/user') return response({ username: 'fixture' });
      if (route === '/api/v4/merge_requests') {
        assert.equal(u.searchParams.get('scope'), 'created_by_me');
        return response([project]);
      }
      if (route === '/api/v4/groups/team/merge_requests') {
        return response(u.searchParams.get('state') === 'opened' ? [project] : []);
      }
      if (route === '/api/v4/projects/12') return response({ default_branch: 'main' });
      if (route === '/api/v4/projects/12/merge_requests/15') return response({ ...project, head_pipeline: pipeline });
      if (route === '/api/v4/projects/12/pipelines/77/jobs') return response([{ name: 'checks', stage: 'test', status: 'running' }]);
      assert.fail('Unexpected GitLab route');
    },
  });
  t.after(mr.close);
  assert.deepEqual(mr.state(), { connected: false, rows: [] });
  assert.equal(resolved, 0, 'connecting SSH does not invoke GitLab authentication');
  const [mine, all] = await Promise.all([mr.mrs(), mr.groupMrs()]);
  assert.equal(mine.rows[0].pipeline.status, 'running');
  assert.equal(all.items[0].ref, ref);
  assert.equal(all.items[0].defaultTarget, true);
  const detail = await mr.mrPipeline({ ref });
  assert.equal(detail.jobs[0].name, 'checks');
  assert.equal(detail.pipeline.status, 'running');
  const reads = calls.length;
  await assert.rejects(mr.mrPipeline({ ref: 'team/project!999' }), /목록에 없는 MR/);
  await mr.mrs({ refresh: true });
  assert.equal(calls.length, reads, 'repeat requests use the cache and unknown refs do not reach GitLab');
  assert.equal(resolved, 1, 'the two lists use one configured server connection');
  assert(!JSON.stringify({ mine, all, detail, state: mr.state() }).includes(token));
});

test('direct MR views report configuration and expired credentials without exposing them', async (t) => {
  let time = 0;
  let token = null;
  let fetched = 0;
  const mr = createMobileMr({
    now: () => time,
    resolve: async () => {
      if (!token) throw Object.assign(new Error('GitLab 인증 정보를 먼저 설정해 주세요.'), { code: 'MOBILE_GITLAB_CONFIG' });
      return { url: origin, group, token };
    },
    fetch: async (url, options) => {
      fetched++;
      if (options.headers['PRIVATE-TOKEN'] === 'expired-fixture') return response({}, 401);
      if (new URL(url).pathname.endsWith('/user')) return response({ username: 'fixture' });
      return response([]);
    },
  });
  t.after(mr.close);
  await assert.rejects(mr.mrs(), /인증 정보를 먼저 설정/);
  assert.match((await mr.groupMrs()).note, /인증 정보를 먼저 설정/);
  assert.equal(fetched, 0);
  time += 11_000;
  token = 'expired-fixture';
  await assert.rejects(mr.mrs(), /토큰이 만료됐거나/);
  assert.match((await mr.groupMrs()).note, /토큰이 만료됐거나/);
  assert.deepEqual(mr.state(), { connected: false, rows: [] });
  assert.equal(fetched, 1);
  time += 11_000;
  token = 'renewed-fixture';
  assert.equal((await mr.mrs()).connected, true, 'rotating the account credential restores access');
});
