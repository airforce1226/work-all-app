'use strict';
// lib/site.js: the site's deploy settings, and lib/deploy.js / lib/release.js using them. Example values only.
const test = require('node:test');
const assert = require('node:assert');
const site = require('../lib/site');
const d = require('../lib/deploy');
const r = require('../lib/release');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXAMPLE = {
  legacyTool: { name: 'Old Deploy', dir: 'Old Deploy' },
  pipelineVars: { request: 'SITE_DEPLOY_REQUEST', commit: 'SITE_DEPLOY_COMMIT' },
  policyJob: 'site:policy-check',
  gitlab_url: 'https://git.example',
  projects: { shop: { path: 'team/shop', environments: { development: { ref: 'dev', environment: 'development' } } } },
};
test.afterEach(() => site.use(null));

test('defaults: no legacy tool, generic variable and job names, an empty project list', () => {
  const s = site.normalize(null);
  assert.deepStrictEqual(s, { legacyTool: null, pipelineVars: { request: 'DEPLOY_REQUEST', commit: 'DEPLOY_COMMIT' },
    policyJob: 'deploy:policy-test', projectList: { gitlab_url: '', projects: {} }, webLinks: [] });
  assert.deepStrictEqual(site.normalize({}), s, 'an empty file is the defaults (a public build embeds {})');
  assert.deepStrictEqual(site.get(), s, 'in use until a site file is found');
});

test('a site file sets the names, variables, job and project list', () => {
  const s = site.parse(JSON.stringify(EXAMPLE));
  assert.deepStrictEqual(s.legacyTool, { name: 'Old Deploy', dir: 'Old Deploy' });
  assert.deepStrictEqual(s.pipelineVars, { request: 'SITE_DEPLOY_REQUEST', commit: 'SITE_DEPLOY_COMMIT' });
  assert.strictEqual(s.policyJob, 'site:policy-check');
  assert.deepStrictEqual(s.projectList, { gitlab_url: 'https://git.example', projects: EXAMPLE.projects });
  assert.deepStrictEqual(site.parse('﻿{"policyJob":"x:y"}').pipelineVars, site.DEFAULTS.pipelineVars, 'keys left out keep their defaults');
});

test('a file of the wrong shape or size is refused, naming the key', () => {
  const bad = (v, re) => assert.throws(() => site.normalize(v), re);
  bad([], /not an object/);
  bad({ legacyTool: { name: 'x', dir: '../up' } }, /legacyTool/);
  bad({ legacyTool: { name: 'x', dir: 'a\\b' } }, /legacyTool/);
  bad({ legacyTool: { name: '', dir: 'x' } }, /legacyTool/);
  bad({ pipelineVars: { request: 'A B', commit: 'C' } }, /pipelineVars/);
  bad({ pipelineVars: { request: 'SAME', commit: 'SAME' } }, /pipelineVars/);
  bad({ policyJob: 'x;rm' }, /policyJob/);
  bad({ gitlab_url: 'http://git.example' }, /https/);
  bad({ projects: [] }, /projects must be an object/);
  bad({ projects: { a: { path: 'x' } } }, /project a needs path and environments/);
  assert.throws(() => site.parse('{'), /not JSON/);
  assert.throws(() => site.parse(' '.repeat(site.MAX_BYTES + 1)), /larger than/);
});

test('the server read: no double quotes, a missing file is normal, the file is parsed', () => {
  assert.doesNotMatch(site.READ_SCRIPT, /"/);
  assert.match(site.READ_SCRIPT, /\/srv\/work-all\/site\/deploy\.json/);
  assert.deepStrictEqual(site.parseRemote('WA_SITE=0\n'), { found: false });
  assert.strictEqual(site.parseRemote(`WA_SITE=1\n${JSON.stringify(EXAMPLE)}`).settings.policyJob, 'site:policy-check');
  assert.throws(() => site.parseRemote(''), /no answer/);
  assert.throws(() => site.parseRemote('WA_SITE=1\n{oops'), /not JSON/);
});

test('the policy job the gates look for: the default, or the site\'s', () => {
  const cur = { sha: 'a', pipeline: { id: 1, status: 'success' } };
  const job = (name) => [{ name, status: 'success', commit: { id: 'a' } }];
  assert.deepStrictEqual(d.deploymentGateProblems(cur, job('deploy:policy-test')), []);
  assert.deepStrictEqual(d.deploymentGateProblems(cur, job('site:policy-check')), ['배포 정책 검증이 완료되지 않았습니다.']);
  site.use(site.normalize(EXAMPLE));
  assert.deepStrictEqual(d.deploymentGateProblems(cur, job('site:policy-check')), []);
  assert.deepStrictEqual(d.deploymentGateProblems(cur, job('deploy:policy-test')), ['배포 정책 검증이 완료되지 않았습니다.']);
});

test('the pipeline variables of a deploy request: the default names, or the site\'s', async (t) => {
  const SHA = 'b'.repeat(40);
  const policy = { protocol: 1, jobs: { deploy: {} }, environments: { production: { jobs: ['deploy'] } } };
  const run = async (policyJob) => {
    const writes = [];
    const api = {
      url: 'https://git.example',
      async get(p) {
        if (p.includes('/repository/branches/')) return { commit: { id: SHA }, protected: true };
        if (p.includes('/repository/files/')) return { content: Buffer.from(JSON.stringify(policy)).toString('base64') };
        if (p.endsWith('/pipelines')) return [{ id: 7, sha: SHA, source: 'push', status: 'success' }];
        if (p.endsWith('/deployments')) return [];
        throw new Error(p);
      },
      async pages(p) {
        if (p.endsWith('/pipelines/7/jobs')) return [{ id: 1, name: policyJob, status: 'success', commit: { id: SHA } }];
        if (p.endsWith('/pipelines/8/jobs')) return [{ id: 4, name: 'deploy', status: writes.length > 1 ? 'success' : 'manual', commit: { id: SHA } }];
        return [];
      },
      async post(p, data) { writes.push([p, data]); return p.endsWith('/pipeline') ? { id: 8, sha: SHA, ref: 'main', source: 'api' } : {}; },
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-site-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const project = { path: 'team/shop', environments: { production: { ref: 'main', environment: 'production', jobs: ['deploy'], gates: [] } } };
    const res = await r.deploy(api, project, 'production', SHA, { dir: path.join(dir, 'state') }, { timeoutMs: 5000, sleep: () => Promise.resolve() });
    assert.strictEqual(res.state, 'success');
    return Object.fromEntries(writes[0][1].variables.map((v) => [v.key, v.value]));
  };
  assert.deepStrictEqual(await run('deploy:policy-test'), { DEPLOY_REQUEST: 'production', DEPLOY_COMMIT: SHA, CONFIRM_MIGRATE: 'no' });
  site.use(site.normalize(EXAMPLE));
  assert.deepStrictEqual(await run('site:policy-check'), { SITE_DEPLOY_REQUEST: 'production', SITE_DEPLOY_COMMIT: SHA, CONFIRM_MIGRATE: 'no' });
});

test('the site\'s project list is merged under an earlier tool\'s saved one as before', () => {
  const list = site.normalize(EXAMPLE).projectList;
  assert.deepStrictEqual(d.mergeProjectDefaults(null, list), list, 'no saved list: the site\'s');
  const saved = { gitlab_url: 'https://git.example/', projects: { old: { path: 'team/old', environments: {} } } };
  assert.deepStrictEqual(Object.keys(d.mergeProjectDefaults(saved, list).projects), ['old', 'shop'], 'new site projects are added');
});

test('webLinks: labelled https pages for 도구 > 바로가기; anything else is refused by its index', () => {
  assert.deepStrictEqual(site.normalize(null).webLinks, []);
  const links = [{ label: ' 게시판 A ', url: 'https://portal.example/Board/List.aspx?fdid=1' }, { label: '메뉴', url: 'https://portal.example/b?x=2' }];
  assert.deepStrictEqual(site.normalize({ webLinks: links }).webLinks,
    [{ label: '게시판 A', url: 'https://portal.example/Board/List.aspx?fdid=1' }, { label: '메뉴', url: 'https://portal.example/b?x=2' }]);
  for (const bad of [{ label: 'x', url: 'http://portal.example/' }, { label: 'x', url: 'javascript:alert(1)' }, { label: 'x', url: 'https://u:p@portal.example/' },
    { label: '', url: 'https://portal.example/' }, { label: '<b>', url: 'https://portal.example/' }, null]) {
    assert.throws(() => site.normalize({ webLinks: [links[0], bad] }), /webLinks\[1\]/, JSON.stringify(bad));
  }
  assert.throws(() => site.normalize({ webLinks: 'x' }), /webLinks must be a list/);
  assert.throws(() => site.normalize({ webLinks: new Array(21).fill(links[0]) }), /at most 20/);
});
