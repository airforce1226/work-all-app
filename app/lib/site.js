// The site's deploy settings, kept out of the code (a public build carries none of them):
//   { "legacyTool": { "name": "<earlier deploy tool>", "dir": "<its folder under %LOCALAPPDATA%>" },
//     "pipelineVars": { "request": "<VAR>", "commit": "<VAR>" }, "policyJob": "<job name>",
//     "gitlab_url": "https://...", "projects": { "<name>": { "path": "...", "environments": {...} } },
//     "webLinks": [{ "label": "<button text>", "url": "https://..." }] }   (도구 > 바로가기: pages opened in an app window)
// Every key is optional. First found wins: the work server's /srv/work-all/site/deploy.json (tmux mode, read
// over ssh when the deploy view opens; tools/publish.sh puts it there), the copy embedded in the build
// (app/site/deploy.json, from the gitignored tools/site/deploy.json), then DEFAULTS.
'use strict';

const REMOTE_FILE = '/srv/work-all/site/deploy.json';
const MAX_BYTES = 256 * 1024;
const MAX_PROJECTS = 300;
const DEFAULTS = Object.freeze({
  legacyTool: null, // no import of an earlier tool's token and project list
  pipelineVars: Object.freeze({ request: 'DEPLOY_REQUEST', commit: 'DEPLOY_COMMIT' }),
  policyJob: 'deploy:policy-test',
  projectList: Object.freeze({ gitlab_url: '', projects: Object.freeze({}) }),
  webLinks: Object.freeze([]),
});
const MAX_LINKS = 20;
const LABEL_RE = /^[^\x00-\x1f<>]{1,40}$/;

const VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const JOB_RE = /^[A-Za-z0-9][A-Za-z0-9:._/ -]{0,99}$/;
// A folder name under %LOCALAPPDATA%: no separators, no '..', nothing Windows refuses in a name.
const DIR_RE = /^(?!\.{1,2}$)[^\\/:*?"<>|\x00-\x1f]{1,64}$/;
const NAME_RE = /^[^\x00-\x1f<>]{1,64}$/;

// -> the full settings (DEFAULTS filled in). Throws on a value of the wrong shape, naming the key.
function normalize(raw) {
  if (raw == null) return { ...DEFAULTS };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('site deploy.json: not an object');
  const out = { ...DEFAULTS };
  if (raw.legacyTool != null) {
    const t = raw.legacyTool;
    if (typeof t !== 'object' || !NAME_RE.test(String(t.name || '')) || !DIR_RE.test(String(t.dir || ''))) {
      throw new Error('site deploy.json: legacyTool needs a name and a plain folder name (dir)');
    }
    out.legacyTool = { name: String(t.name).trim(), dir: String(t.dir) };
  }
  if (raw.pipelineVars != null) {
    const v = raw.pipelineVars;
    const request = v.request == null ? DEFAULTS.pipelineVars.request : v.request;
    const commit = v.commit == null ? DEFAULTS.pipelineVars.commit : v.commit;
    if (!VAR_RE.test(String(request)) || !VAR_RE.test(String(commit)) || request === commit) {
      throw new Error('site deploy.json: pipelineVars.request / commit must be two different variable names');
    }
    out.pipelineVars = { request: String(request), commit: String(commit) };
  }
  if (raw.policyJob != null) {
    if (!JOB_RE.test(String(raw.policyJob))) throw new Error('site deploy.json: policyJob is not a job name');
    out.policyJob = String(raw.policyJob);
  }
  if (raw.gitlab_url != null || raw.projects != null) {
    const url = String(raw.gitlab_url || '');
    if (url && !/^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[^\s]*)?$/.test(url)) throw new Error('site deploy.json: gitlab_url must be an https address');
    const projects = raw.projects == null ? {} : raw.projects;
    if (typeof projects !== 'object' || Array.isArray(projects)) throw new Error('site deploy.json: projects must be an object');
    const names = Object.keys(projects);
    if (names.length > MAX_PROJECTS) throw new Error(`site deploy.json: more than ${MAX_PROJECTS} projects`);
    for (const n of names) {
      const p = projects[n];
      if (!p || typeof p !== 'object' || typeof p.path !== 'string' || !p.path || typeof p.environments !== 'object' || !p.environments) {
        throw new Error(`site deploy.json: project ${n.slice(0, 40)} needs path and environments`);
      }
    }
    out.projectList = JSON.parse(JSON.stringify({ gitlab_url: url, projects }));
  }
  if (raw.webLinks != null) {
    const links = raw.webLinks;
    if (!Array.isArray(links) || links.length > MAX_LINKS) throw new Error(`site deploy.json: webLinks must be a list of at most ${MAX_LINKS}`);
    out.webLinks = links.map((l, i) => {
      const label = l && typeof l.label === 'string' ? l.label.trim() : '';
      if (!LABEL_RE.test(label) || !isWebUrl(l.url)) throw new Error(`site deploy.json: webLinks[${i}] needs a label and an https url`);
      return { label, url: String(l.url) };
    });
  }
  return out;
}

// An https address with a host and no credentials in it.
function isWebUrl(s) {
  if (typeof s !== 'string' || s.length > 2048) return false;
  try { const u = new URL(s); return u.protocol === 'https:' && !!u.hostname && !u.username && !u.password; } catch { return false; }
}

// Parses the file's text (size-capped). -> settings, or throws.
function parse(text) {
  const s = String(text);
  if (Buffer.byteLength(s, 'utf8') > MAX_BYTES) throw new Error(`site deploy.json: larger than ${MAX_BYTES / 1024} KB`);
  let raw;
  try { raw = JSON.parse(s.replace(/^﻿/, '')); } catch (err) { throw new Error(`site deploy.json: not JSON (${err.message})`); }
  return normalize(raw);
}

// Remote command: WA_SITE=0 when the file is not there (normal), else WA_SITE=1 and at most MAX_BYTES + 1 bytes
// of it (one more tells an oversized file). No double quotes (Windows ssh).
const READ_SCRIPT = `if [ -f ${REMOTE_FILE} ]; then echo WA_SITE=1; head -c ${MAX_BYTES + 1} ${REMOTE_FILE}; else echo WA_SITE=0; fi\n`;

// READ_SCRIPT's output -> { found: false } | { found: true, settings }. Throws on a bad file or output.
function parseRemote(out) {
  const s = String(out);
  const m = /^WA_SITE=([01])\r?\n/m.exec(s);
  if (!m) throw new Error('site deploy.json: no answer from the server');
  if (m[1] === '0') return { found: false };
  return { found: true, settings: parse(s.slice(m.index + m[0].length)) };
}

// The settings in use in this process (lib/deploy.js and lib/release.js read them).
let current = normalize(null);
const use = (settings) => { current = settings || normalize(null); };
const get = () => current;

module.exports = { REMOTE_FILE, MAX_BYTES, DEFAULTS, READ_SCRIPT, normalize, parse, parseRemote, use, get, isWebUrl };
