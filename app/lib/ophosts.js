// 운영 호스트 지도 (read-only): where each project of the deploy list really deploys to production. The production
// CI variables of the GitLab project win over the repo's .gitlab-ci.yml defaults, which still carry old hosts, so
// both are shown. Only the non-secret keys below are ever asked for, one key per request; a variable GitLab marks
// masked or hidden (or a file variable) is dropped at once and shown only as such.
'use strict';
const { ReleaseError } = require('./gitlab');
const { projectApi, mapLimit } = require('./deploy');

const KEYS = Object.freeze(['PROD_HOST', 'PROD_DOCKER_NAME', 'PROD_COMPOSE_FILE', 'DEPLOY_DIR']);
const SCOPE = 'production';
const CI_FILE = '.gitlab-ci.yml';
const MAX_INCLUDES = 5;
const REF = 'main'; // the production branch (lib/deploy.js BRANCHES.production)

function checkKey(key) {
  if (!KEYS.includes(key)) throw new Error(`읽을 수 없는 변수입니다: ${String(key).slice(0, 40)}`);
  return key;
}

// GET /projects/:id/variables/:key with filter[environment_scope]; the key must be on the allowlist.
function variableRequest(project, key, scope = SCOPE) {
  checkKey(key);
  if (!/^[A-Za-z0-9*_.-]{1,64}$/.test(scope)) throw new Error('invalid scope');
  return { path: `${projectApi(project)}/variables/${key}`, query: { 'filter[environment_scope]': scope } };
}

// A shown value: one line, no control characters, at most 200 characters.
const clean = (v) => String(v).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200);

// GitLab's variable -> { state, value?, scope? }: 'set' with the value, or 'secret' (masked, hidden or a file
// variable: the value is never kept), 'empty'.
function parseVariable(body, key) {
  if (!body || typeof body !== 'object' || body.key !== key) return { state: 'error', error: '응답 형식이 다릅니다' };
  const scope = typeof body.environment_scope === 'string' ? clean(body.environment_scope) : null;
  if (body.masked === true || body.hidden === true || body.masked_and_hidden === true || body.variable_type === 'file') return { state: 'secret', scope };
  if (body.value == null || body.value === '') return { state: 'empty', scope };
  return { state: 'set', value: clean(body.value), scope };
}

// One key: the variable scoped to the production environment (its name in the deploy list, default 'production'),
// else the one for every environment ('*'). 404 = not set; 403 = the token
// may not read variables (Maintainer needed).
async function readVariable(api, project, key, envName = SCOPE) {
  for (const scope of [...new Set([envName || SCOPE, '*'])]) {
    const { path, query } = variableRequest(project, key, scope);
    try {
      return parseVariable(await api.get(path, query), key);
    } catch (err) {
      const msg = String(err && err.message);
      if (/HTTP 404/.test(msg)) continue;
      if (/HTTP 403/.test(msg)) return { state: 'denied' };
      return { state: 'error', error: err instanceof ReleaseError ? msg : '조회 실패' };
    }
  }
  return { state: 'none' };
}

const unquote = (s) => {
  let v = String(s).trim();
  if (/^"/.test(v)) { const m = /^"((?:[^"\\]|\\.)*)"/.exec(v); return m ? m[1].replace(/\\(.)/g, '$1') : v; }
  if (/^'/.test(v)) { const m = /^'((?:[^']|'')*)'/.exec(v); return m ? m[1].replace(/''/g, "'") : v; }
  return v.replace(/\s+#.*$/, '').trim();
};
const indentOf = (line) => /^ */.exec(line)[0].length;

// The allowlisted keys' values in `variables:` blocks of a CI YAML text: { KEY: { value, where } } where is
// 'global' (top-level variables) or the job name. A global value wins over a job's; the first job wins otherwise.
// Also the expanded form (KEY:\n  value: x). Not a YAML parser: anchors, merges and multi-line values are skipped.
function yamlDefaults(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const found = {};
  let job = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(#|$)/.test(line)) continue;
    const ind = indentOf(line);
    if (ind === 0) { const m = /^([^\s:#][^:]*):/.exec(line); job = m ? m[1].trim() : null; }
    const vm = /^(\s*)variables:\s*(#.*)?$/.exec(line);
    if (!vm) continue;
    const blockInd = vm[1].length;
    const where = blockInd === 0 ? 'global' : job;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (/^\s*(#|$)/.test(l)) continue;
      const li = indentOf(l);
      if (li <= blockInd) break;
      const km = /^\s*([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(l);
      if (!km || !KEYS.includes(km[1])) continue;
      let raw = km[2];
      if (raw === '' || /^#/.test(raw)) { // expanded: KEY:\n  value: x
        for (let k = j + 1; k < lines.length && indentOf(lines[k]) > li; k++) {
          const sm = /^\s*value:\s*(.*)$/.exec(lines[k]);
          if (sm) { raw = sm[1]; break; }
        }
      }
      if (/^[|>&*!]/.test(raw.trim()) || raw === '') continue;
      const value = clean(unquote(raw));
      if (!value) continue;
      const prev = found[km[1]];
      if (!prev || (where === 'global' && prev.where !== 'global')) found[km[1]] = { value, where };
    }
  }
  return found;
}

// Local files the CI file includes (include: path, include: [path], - local: path), at most MAX_INCLUDES, plain
// repository paths only (no wildcard, no '..', no URL).
function localIncludes(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const out = [];
  const add = (p) => {
    const v = unquote(p).replace(/^\/+/, '');
    if (/^[A-Za-z0-9._/-]{1,200}$/.test(v) && !v.split('/').includes('..') && /\.ya?ml$/.test(v) && !out.includes(v)) out.push(v);
  };
  for (let i = 0; i < lines.length; i++) {
    const m = /^include:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    if (m[1] && !/^#/.test(m[1])) {
      const inline = m[1].trim();
      if (/^\[/.test(inline)) inline.replace(/^\[|\]$/g, '').split(',').forEach((x) => { if (!/:/.test(x)) add(x); });
      else if (!/[{:]/.test(inline)) add(inline);
      continue;
    }
    let skipBelow = -1; // inside a `- project:` item: its file: entries are another project's files
    for (let j = i + 1; j < lines.length && (lines[j] === '' || /^\s/.test(lines[j])); j++) {
      if (lines[j].trim() === '') continue;
      const ind = indentOf(lines[j]);
      if (skipBelow >= 0 && (ind > skipBelow || (ind === skipBelow && !/^\s*-/.test(lines[j])))) continue;
      skipBelow = -1;
      if (/^\s*-\s*(project|remote|template|component):/.test(lines[j])) { skipBelow = ind; continue; }
      const lm = /^\s*-?\s*local:\s*(.+)$/.exec(lines[j]) || /^\s*-\s*(['"]?[^\s:'"]+['"]?)\s*$/.exec(lines[j]);
      if (lm) add(lm[1]);
    }
  }
  return out.slice(0, MAX_INCLUDES);
}

async function readFile(api, project, file) {
  const doc = await api.get(`${projectApi(project)}/repository/files/${encodeURIComponent(file)}`, { ref: REF });
  return doc && doc.content ? Buffer.from(doc.content, 'base64').toString('utf8') : '';
}

// The repo's defaults: .gitlab-ci.yml on main and the local files it includes. { values, error? }.
async function repoDefaults(api, project) {
  let main;
  try { main = await readFile(api, project, CI_FILE); } catch (err) {
    return { values: {}, error: /HTTP 404/.test(String(err && err.message)) ? `${REF}에 ${CI_FILE} 없음` : '조회 실패' };
  }
  const values = yamlDefaults(main);
  for (const f of localIncludes(main)) {
    if (KEYS.every((k) => values[k] && values[k].where === 'global')) break;
    let text;
    try { text = await readFile(api, project, f); } catch { continue; }
    const more = yamlDefaults(text);
    for (const k of KEYS) {
      if (more[k] && (!values[k] || (more[k].where === 'global' && values[k].where !== 'global'))) values[k] = { ...more[k], file: f };
    }
  }
  return { values };
}

// How the variable and the repo default stand: same, differs, variable only, repo only, or neither.
function compare(variable, repo) {
  const v = variable && variable.state === 'set' ? variable.value : null;
  const r = repo ? repo.value : null;
  if (v != null && r != null) return v === r ? 'same' : 'differs';
  if (v != null) return 'variable';
  if (r != null) return 'repo';
  return 'none';
}

const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^\[?[0-9A-Fa-f:]{2,45}\]?$/;
// The host a PROD_HOST value names (user@host:port forms tolerated), or null when it does not look like one.
function hostOf(value) {
  if (!value) return null;
  let v = String(value).trim().replace(/^[A-Za-z0-9._-]+@/, '');
  if (/^[^:]+:\d+$/.test(v)) v = v.replace(/:\d+$/, '');
  const b = /^\[([0-9A-Fa-f:.]+)\](?::\d+)?$/.exec(v); // [IPv6] or [IPv6]:port
  if (b) v = b[1];
  return HOST_RE.test(v) ? v.toLowerCase() : null;
}

// Registered servers (lib/registry.js) whose host is the production host.
function matchServers(servers, host) {
  const h = hostOf(host);
  if (!h) return [];
  return (servers || []).filter((s) => s && typeof s.host === 'string' && s.host.trim().toLowerCase() === h);
}

// The container name prefix of a project: the last part of its GitLab path (<project>-<role>[-<slot>]).
function containerPrefix(project) {
  const name = String((project && project.path) || '').split('/').pop();
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(name) ? name : null;
}

// docker ps (read-only) of the containers named <prefix> or <prefix>-…, on a registered server.
function containersScript(prefix) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(String(prefix))) throw new Error('invalid container name');
  return `command -v docker >/dev/null 2>&1 || { echo WA_DOCKER=missing; exit 0; }
out=$(docker ps -a --filter 'name=${prefix}' --format '{{.Names}}\t{{.Status}}\t{{.Image}}\t{{.CreatedAt}}' 2>&1) || { echo WA_DOCKER=denied; printf '%s\\n' "$out" | tail -n 1 | sed 's/^/WA_ERR /'; exit 0; }
echo WA_DOCKER=ok
printf '%s\\n' "$out" | sed 's/^/WA_C\t/'
`;
}

function parseContainers(out, prefix) {
  const text = String(out || '');
  const st = /WA_DOCKER=(ok|missing|denied)/.exec(text);
  if (!st) throw new Error('컨테이너 목록을 읽지 못했습니다');
  if (st[1] === 'missing') throw new Error('그 서버에 docker가 없습니다');
  if (st[1] === 'denied') {
    const e = /^WA_ERR (.*)$/m.exec(text);
    throw new Error('docker ps를 실행하지 못했습니다' + (e ? `: ${clean(e[1]).slice(0, 160)}` : ''));
  }
  return text.split('\n').filter((l) => l.startsWith('WA_C\t')).map((l) => l.split('\t').slice(1))
    .filter((f) => f.length >= 4 && (f[0] === prefix || f[0].startsWith(prefix + '-')))
    .map(([name, status, image, created]) => ({ name: clean(name), status: clean(status), image: clean(image), created: clean(created) }));
}

// The production environment's name in the deploy list; dflt: not named there, 'production' assumed.
function prodEnv(prod) {
  const n = prod && typeof prod.environment === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(prod.environment) ? prod.environment : null;
  return { name: n || SCOPE, dflt: !n };
}

// The last successful production deployment (the same read as 전체 배포 현황): { sha, at, status, web_url } or null.
async function lastDeploy(api, project, prod) {
  const env = prodEnv(prod).name;
  const rows = await api.get(`${projectApi(project)}/deployments`, { environment: env, ref: REF, status: 'success', order_by: 'id', sort: 'desc', per_page: 1 });
  const d = rows && rows[0];
  if (!d) return null;
  const sha = /^[0-9a-f]{7,64}$/.test(String(d.sha || '')) ? d.sha : null;
  return { sha, at: d.updated_at || d.created_at || null, status: d.status || null, web_url: (d.deployable || {}).web_url || null,
    job: (d.deployable || {}).name ? clean(d.deployable.name) : null, pipeline: ((d.deployable || {}).pipeline || {}).id || null };
}

// One project's row: the four variables, the repo defaults and their comparison.
async function projectRow(api, name, project) {
  const prod = (project.environments || {}).production;
  const row = { name, path: project.path, target: !!prod && !project.template_only && !(prod && prod.unavailable_reason), keys: {} };
  if (!row.target) return row;
  const repo = await repoDefaults(api, project);
  row.repoError = repo.error || null;
  row.lastDeploy = await lastDeploy(api, project, prod).catch(() => null);
  const env = prodEnv(prod);
  row.scope = env.name;
  row.scopeDefault = env.dflt; // the deploy list names no environment: 'production' is a guess
  for (const key of KEYS) {
    const variable = await readVariable(api, project, key, env.name);
    const r = repo.values[key] || null;
    row.keys[key] = { variable, repo: r, compare: compare(variable, r) };
  }
  return row;
}

async function hostMap(api, projects) {
  return mapLimit(Object.entries(projects || {}), 4, ([name, project]) => projectRow(api, name, project).catch(() => ({ name, path: project.path, target: true, keys: {}, error: '조회 실패' })));
}

module.exports = {
  KEYS, SCOPE, checkKey, variableRequest, parseVariable, readVariable, yamlDefaults, localIncludes, repoDefaults, compare, lastDeploy, prodEnv,
  hostOf, matchServers, containerPrefix, containersScript, parseContainers, projectRow, hostMap,
};
