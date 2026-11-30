'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const o = require('../lib/ophosts');
const { ReleaseError } = require('../lib/gitlab');

const b64 = (s) => Buffer.from(s).toString('base64');
const project = { path: 'team/web-portal', environments: { production: { ref: 'main', environment: 'production' } } };

// A GitLab double: variables by key and scope, files by path; records every read.
function fakeApi({ vars = {}, files = {}, deny = false, deployments = null } = {}) {
  const reads = [];
  return {
    reads,
    async get(p, q = {}) {
      reads.push([p, q]);
      let m = /\/variables\/([^/?]+)$/.exec(p);
      if (m) {
        if (deny) throw new ReleaseError('GitLab GET returned HTTP 403');
        const v = vars[`${m[1]}@${q['filter[environment_scope]']}`];
        if (!v) throw new ReleaseError('GitLab GET returned HTTP 404');
        return { key: m[1], variable_type: 'env_var', protected: true, masked: false, environment_scope: q['filter[environment_scope]'], ...v };
      }
      if (p.endsWith('/deployments')) return deployments || [];
      m = /\/repository\/files\/([^/?]+)$/.exec(p);
      if (m) {
        const f = files[decodeURIComponent(m[1])];
        if (f == null) throw new ReleaseError('GitLab GET returned HTTP 404');
        return { content: b64(f) };
      }
      throw new Error('unexpected ' + p);
    },
  };
}

test('only the four non-secret keys can be asked for, one per request, production scope', () => {
  assert.deepStrictEqual([...o.KEYS], ['PROD_HOST', 'PROD_DOCKER_NAME', 'PROD_COMPOSE_FILE', 'DEPLOY_DIR']);
  const r = o.variableRequest(project, 'PROD_HOST');
  assert.strictEqual(r.path, '/projects/team%2Fweb-portal/variables/PROD_HOST');
  assert.deepStrictEqual(r.query, { 'filter[environment_scope]': 'production' });
  for (const k of ['PROD_PASSWORD', 'DEPLOY_TOKEN', 'prod_host', 'PROD_HOST/../x', '']) assert.throws(() => o.variableRequest(project, k), /읽을 수 없는 변수/);
  assert.throws(() => o.variableRequest(project, 'PROD_HOST', 'prod&x=1'), /invalid scope/);
});

test('parseVariable drops masked, hidden and file values', () => {
  assert.deepStrictEqual(o.parseVariable({ key: 'PROD_HOST', value: '198.51.100.22\n', environment_scope: 'production' }, 'PROD_HOST'), { state: 'set', value: '198.51.100.22', scope: 'production' });
  for (const extra of [{ masked: true }, { hidden: true }, { masked_and_hidden: true }, { variable_type: 'file' }]) {
    const r = o.parseVariable({ key: 'PROD_HOST', value: 'secret-value', ...extra }, 'PROD_HOST');
    assert.strictEqual(r.state, 'secret');
    assert.ok(!JSON.stringify(r).includes('secret-value'));
  }
  assert.strictEqual(o.parseVariable({ key: 'OTHER', value: 'x' }, 'PROD_HOST').state, 'error');
  assert.strictEqual(o.parseVariable({ key: 'PROD_HOST', value: '' }, 'PROD_HOST').state, 'empty');
});

test('readVariable: production first, then *, 404 = none, 403 = denied', async () => {
  const api = fakeApi({ vars: { 'PROD_HOST@*': { value: '198.51.100.20' } } });
  assert.deepStrictEqual(await o.readVariable(api, project, 'PROD_HOST'), { state: 'set', value: '198.51.100.20', scope: '*' });
  assert.deepStrictEqual(api.reads.map((r) => r[1]['filter[environment_scope]']), ['production', '*']);
  assert.deepStrictEqual(await o.readVariable(api, project, 'DEPLOY_DIR'), { state: 'none' });
  assert.deepStrictEqual(await o.readVariable(fakeApi({ deny: true }), project, 'PROD_HOST'), { state: 'denied' });
  await assert.rejects(o.readVariable(api, project, 'SECRET_KEY'), /읽을 수 없는 변수/);
});

test('yamlDefaults reads the allowlisted keys from variables blocks; global wins', () => {
  const y = [
    'stages: [build, deploy]',
    'variables:',
    '  PROD_HOST: "192.0.2.50"   # old',
    '  DEPLOY_DIR: /srv/deploy/web-portal # comment',
    '  SECRET: hunter2',
    '  PROD_COMPOSE_FILE:',
    '    value: \'docker-compose.prod.yml\'',
    '    description: compose file',
    'deploy_prod:',
    '  stage: deploy',
    '  variables:',
    '    PROD_HOST: 192.0.2.20',
    '    PROD_DOCKER_NAME: docker-host-1.example',
    '  script:',
    '    - echo $PROD_HOST',
  ].join('\n');
  assert.deepStrictEqual(o.yamlDefaults(y), {
    PROD_HOST: { value: '192.0.2.50', where: 'global' },
    DEPLOY_DIR: { value: '/srv/deploy/web-portal', where: 'global' },
    PROD_COMPOSE_FILE: { value: 'docker-compose.prod.yml', where: 'global' },
    PROD_DOCKER_NAME: { value: 'docker-host-1.example', where: 'deploy_prod' },
  });
  assert.deepStrictEqual(o.yamlDefaults('variables:\n  PROD_HOST: *anchor\n  DEPLOY_DIR: |\n    x\n'), {});
});

test('localIncludes lists plain local CI files only', () => {
  assert.deepStrictEqual(o.localIncludes('include:\n  - local: .gitlab/ci/deploy.yml\n  - project: team/ci\n    file: x.yml\n  - remote: https://x/y.yml\n  - \'/ci/b.yml\'\n  - local: ../evil.yml\nstages: []'),
    ['.gitlab/ci/deploy.yml', 'ci/b.yml']);
  assert.deepStrictEqual(o.localIncludes('include: .gitlab/ci/a.yml\n'), ['.gitlab/ci/a.yml']);
  assert.deepStrictEqual(o.localIncludes("include: ['a.yml', 'b.yml']\n"), ['a.yml', 'b.yml']);
});

test('compare and projectRow: variable vs repo default, with included files', async () => {
  assert.strictEqual(o.compare({ state: 'set', value: 'a' }, { value: 'a' }), 'same');
  assert.strictEqual(o.compare({ state: 'set', value: 'a' }, { value: 'b' }), 'differs');
  assert.strictEqual(o.compare({ state: 'secret' }, { value: 'b' }), 'repo');
  assert.strictEqual(o.compare({ state: 'set', value: 'a' }, null), 'variable');
  assert.strictEqual(o.compare({ state: 'none' }, null), 'none');
  const api = fakeApi({
    vars: { 'PROD_HOST@production': { value: '198.51.100.22' }, 'PROD_DOCKER_NAME@production': { value: 'docker-host-1.example' },
      'DEPLOY_DIR@production': { value: 'leaked', masked: true } },
    deployments: [{ id: 7, sha: 'a'.repeat(40), status: 'success', updated_at: '2026-11-20T01:00:00Z', deployable: { name: 'deploy_prod', web_url: 'https://git.example/j/1', pipeline: { id: 55 } } }],
    files: { '.gitlab-ci.yml': 'include:\n  - local: .gitlab/ci/deploy.yml\n', '.gitlab/ci/deploy.yml': 'variables:\n  PROD_HOST: 192.0.2.50\n  DEPLOY_DIR: /srv/x\n' },
  });
  const row = await o.projectRow(api, 'web-portal', project);
  assert.strictEqual(row.keys.PROD_HOST.compare, 'differs');
  assert.deepStrictEqual(row.keys.PROD_HOST.repo, { value: '192.0.2.50', where: 'global', file: '.gitlab/ci/deploy.yml' });
  assert.strictEqual(row.keys.PROD_DOCKER_NAME.compare, 'variable');
  assert.deepStrictEqual(row.lastDeploy, { sha: 'a'.repeat(40), at: '2026-11-20T01:00:00Z', status: 'success', web_url: 'https://git.example/j/1', job: 'deploy_prod', pipeline: 55 });
  const dq = api.reads.find(([p]) => p.endsWith('/deployments'))[1];
  assert.deepStrictEqual(dq, { environment: 'production', ref: 'main', status: 'success', order_by: 'id', sort: 'desc', per_page: 1 });
  assert.strictEqual(row.keys.DEPLOY_DIR.variable.state, 'secret');
  assert.ok(!JSON.stringify(row).includes('leaked'));
  assert.ok(api.reads.every(([p]) => !/variables\/?$/.test(p)), 'never the list endpoint');
  assert.ok(api.reads.filter(([p]) => p.includes('/variables/')).every(([p]) => o.KEYS.includes(p.split('/').pop())));
  const none = await o.projectRow(fakeApi(), 'tmpl', { path: 'a/tmpl', template_only: true, environments: { production: {} } });
  assert.strictEqual(none.target, false);
  const noCi = await o.projectRow(fakeApi(), 'x', project);
  assert.match(noCi.repoError, /없음/);
});

test('hostOf and matchServers find the registered server of a production host', () => {
  assert.strictEqual(o.hostOf('198.51.100.22'), '198.51.100.22');
  assert.strictEqual(o.hostOf('deployer@198.51.100.22:22'), '198.51.100.22');
  assert.strictEqual(o.hostOf('$(id)'), null);
  assert.strictEqual(o.hostOf(''), null);
  const servers = [{ id: 'main', host: '192.0.2.51' }, { id: 'p1', host: '198.51.100.22' }, { id: 'p2', host: 'OTHER' }];
  assert.deepStrictEqual(o.matchServers(servers, '198.51.100.22').map((s) => s.id), ['p1']);
  assert.deepStrictEqual(o.matchServers(servers, 'other').map((s) => s.id), ['p2']);
  assert.deepStrictEqual(o.matchServers(servers, '192.0.2.20'), []);
  assert.strictEqual(o.containerPrefix(project), 'web-portal');
  assert.strictEqual(o.containerPrefix({ path: "a/b'c" }), null);
});

test('containersScript runs docker ps read-only (fake docker) and keeps only the project\'s names', () => {
  assert.throws(() => o.containersScript("x'; rm -rf ~"), /invalid/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-oph-'));
  try {
    fs.writeFileSync(path.join(dir, 'docker'), '#!/bin/sh\necho "$@" > "$(dirname "$0")/args"\n' +
      'printf "web-portal-fe-blue\\tUp 3 days\\tregistry/x/fe:1\\t2026-11-20 10:00:00 +0900 KST\\n"\n' +
      'printf "web-portal-be-green\\tExited (0) 1 hour ago\\tregistry/x/be:1\\t2026-11-20\\n"\n' +
      'printf "other-web-portal\\tUp\\tx\\ty\\n"\n', { mode: 0o755 });
    const out = execFileSync('sh', ['-c', o.containersScript('web-portal')], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    assert.deepStrictEqual(o.parseContainers(out, 'web-portal'), [
      { name: 'web-portal-fe-blue', status: 'Up 3 days', image: 'registry/x/fe:1', created: '2026-11-20 10:00:00 +0900 KST' },
      { name: 'web-portal-be-green', status: 'Exited (0) 1 hour ago', image: 'registry/x/be:1', created: '2026-11-20' },
    ]);
    assert.match(fs.readFileSync(path.join(dir, 'args'), 'utf8'), /^ps -a --filter name=web-portal --format /);
    fs.writeFileSync(path.join(dir, 'docker'), '#!/bin/sh\necho "permission denied while trying to connect" >&2\nexit 1\n', { mode: 0o755 });
    const denied = execFileSync('sh', ['-c', o.containersScript('web-portal')], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    assert.throws(() => o.parseContainers(denied, 'web-portal'), /permission denied/);
    assert.throws(() => o.parseContainers('WA_DOCKER=missing', 'x'), /docker가 없습니다/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the variable scope follows the deploy list\'s production environment, and a guessed one is marked', async () => {
  const named = { path: 'team/web-portal', environments: { production: { ref: 'main', environment: 'prod-k8s' } } };
  const api = fakeApi({ vars: { 'PROD_HOST@prod-k8s': { value: '198.51.100.22' }, 'PROD_DOCKER_NAME@*': { value: 'docker-host-1.example' } } });
  const row = await o.projectRow(api, 'web-portal', named);
  assert.deepStrictEqual(row.keys.PROD_HOST.variable, { state: 'set', value: '198.51.100.22', scope: 'prod-k8s' });
  assert.strictEqual(row.keys.PROD_DOCKER_NAME.variable.scope, '*');
  assert.strictEqual(row.scope, 'prod-k8s');
  assert.strictEqual(row.scopeDefault, false);
  assert.ok(api.reads.filter(([p]) => p.includes('/variables/PROD_HOST')).every(([, q]) => q['filter[environment_scope]'] === 'prod-k8s'));
  assert.strictEqual(api.reads.find(([p]) => p.endsWith('/deployments'))[1].environment, 'prod-k8s');
  const guessed = await o.projectRow(fakeApi(), 'x', { path: 'team/x', environments: { production: { ref: 'main' } } });
  assert.deepStrictEqual([guessed.scope, guessed.scopeDefault], ['production', true]);
  assert.deepStrictEqual(o.prodEnv({ environment: "x'; id" }), { name: 'production', dflt: true });
});

test('hostOf strips IPv6 brackets; a project include\'s file entries are not this repo\'s files', () => {
  assert.strictEqual(o.hostOf('[2001:db8::22]'), '2001:db8::22');
  assert.strictEqual(o.hostOf('deployer@[2001:db8::22]:22'), '2001:db8::22');
  assert.deepStrictEqual(o.matchServers([{ id: 'v6', host: '2001:db8::22' }], '[2001:db8::22]').map((s) => s.id), ['v6']);
  assert.deepStrictEqual(o.localIncludes([
    'include:',
    '  - project: team/ci',
    '    ref: main',
    '    file:',
    '      - /templates/deploy.yml',
    '      - other.yml',
    '  - project: team/ci2',
    '    file: /x.yml',
    '  - local: /ci/own.yml',
    '  - remote: https://x/y.yml',
    '  - mine.yml',
  ].join('\n')), ['ci/own.yml', 'mine.yml']);
});
