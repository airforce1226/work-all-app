// 전체 MR for the tablet: every open MR of the team's GitLab group (all authors), newest update first, as GitLab's group
// page lists them, read with 배포 현황's connection (lib/gitlab.js), read-only. The group is the top namespace most of
// 배포 현황's projects live in (groupOf), not a name in the code.
//   - the list: GET /groups/<group>/merge_requests?state=opened, by updated_at, 50 a page, at most MAX_ITEMS;
//   - its pipeline: the list has none, so each MR's detail (head_pipeline), read again only when the MR's updated_at or
//     head commit (sha) changed, its pipeline had not ended yet, or the ended one was read DONE_MS ago (a retried
//     pipeline does not touch the MR), DETAIL_CONCURRENCY at a time;
//   - whether the target is the project's default branch: the project's default_branch, once per project.
//   - 머지됨 · 파이프라인 진행 중: the MRs merged in the last MERGED_HOURS (MERGED_PER_PAGE, newest update first) whose
//     pipeline on the merge result (the merge commit, else the squash commit: a fast-forward with squash, else the head
//     commit: a plain fast-forward; the target branch's push pipeline runs on its new head) on the target branch, never
//     another ref (the source branch's pipeline is not the merge's), still runs or waits; read again by the same rules
//     as above (a new sha, not ended, or ended DONE_MS ago), dropped once it ended. None found yet: asked again after
//     NONE_MS, and no more once the merge is NONE_GIVE_UP_MS old. They come as `merged`, beside `items` (the open MRs, as before), in the same reads and concurrency.
// pipeline(ref): the pipeline of one MR of the last read (its head pipeline; a merged one: the merge result's, as above)
// with its jobs, for the tablet's MR detail: only the open MRs and the merges of the last MERGED_HOURS that read found
// (so an open MR shown before its merge still opens), one read per MR reused for DETAIL_FRESH_MS, at most JOBS jobs.
// One read serves every device: a read under FRESH_MS old is reused, a device's refresh reads again unless the last read
// is under REFRESH_MS old. Reads never overlap.
'use strict';

const { safeUrl } = require('./mrwatch');
const { mapLimit } = require('./deploy');

const PER_PAGE = 50;
const MAX_ITEMS = 100;
const DETAIL_CONCURRENCY = 10;
const FRESH_MS = 60 * 1000;
const REFRESH_MS = 10 * 1000;
const DONE_MS = 5 * 60 * 1000;
const MERGED_PER_PAGE = 20;
const MERGED_HOURS = 12;
const GOING = new Set(['running', 'pending']);
const NONE_MS = 60 * 1000;
const DETAIL_FRESH_MS = 8 * 1000;
const JOBS = 100;
const NONE_GIVE_UP_MS = 10 * 60 * 1000;
const NOT_CONNECTED = 'PC의 배포 현황에서 GitLab에 연결하면 보입니다.';
const NO_GROUP = 'GitLab 그룹을 알 수 없습니다. PC의 배포 현황에 프로젝트가 있으면 보입니다.';
const DONE = new Set(['success', 'warning', 'failed', 'canceled', 'skipped']);

// A failed read in plain Korean for the MR list (lib/gitlab.js errors carry the HTTP status or the connection's cause).
function errorText(message, group) {
  const m = String(message);
  const code = Number((/HTTP (\d{3})/.exec(m) || [])[1]);
  if (code === 401) return 'GitLab 토큰이 만료됐거나 올바르지 않습니다. PC의 배포 현황에서 다시 연결해 주세요.';
  if (code === 403) return 'GitLab 토큰으로 이 그룹의 MR을 볼 권한이 없습니다.';
  if (code === 404) return `GitLab에서 ${group} 그룹을 찾지 못했습니다.`;
  if (code === 429) return 'GitLab이 요청이 많다고 잠시 막았습니다. 조금 뒤 다시 읽습니다.';
  if (code >= 500) return 'GitLab 서버가 지금 답하지 못합니다. 조금 뒤 다시 읽습니다.';
  if (m.startsWith('GitLab connection failed')) {
    const cause = (/\(([^)]+)\)/.exec(m) || [])[1];
    return `이 PC에서 GitLab에 닿지 못했습니다${cause ? ` (${cause})` : ''}. 사내망이나 VPN 연결을 확인해 주세요.`;
  }
  return 'GitLab에서 MR 목록을 읽지 못했습니다.';
}

// The group: the first path part most of the projects share (ties: the first in name order). -> path or null
function groupOf(projects) {
  const n = new Map();
  for (const p of Object.values(projects || {})) {
    const top = p && typeof p.path === 'string' ? p.path.split('/')[0].trim() : '';
    if (/^[A-Za-z0-9_.-]{1,100}$/.test(top)) n.set(top, (n.get(top) || 0) + 1);
  }
  let best = null;
  for (const [g, c] of [...n].sort((a, b) => a[0].localeCompare(b[0]))) if (!best || c > n.get(best)) best = g;
  return best;
}

// A GitLab pipeline status as the phone's icons know it (GitLab's own icon groups): success (with warnings: warning),
// failed, running, pending (everything still waiting), canceled, skipped, manual; null without a pipeline.
function pipelineOf(p) {
  if (!p || typeof p.status !== 'string') return null;
  const s = p.status;
  if (s === 'success') return p.detailed_status && p.detailed_status.group === 'success-with-warnings' ? 'warning' : 'success';
  if (['failed', 'running', 'canceled', 'skipped', 'manual'].includes(s)) return s;
  if (['created', 'waiting_for_resource', 'preparing', 'pending', 'scheduled'].includes(s)) return 'pending';
  return null;
}

const text = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n);
const time = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };
// The MR's assignees' names (담당자), at most five; none: [].
const people = (a) => (Array.isArray(a) ? a : []).slice(0, 5).map((u) => text(u && (u.name || u.username), 100)).filter(Boolean);
// A Renovate MR: it carries the GitLab label renovate (any case; the label Renovate's config puts on its MRs). Only the
// label counts: a person's branch named renovate/... is not one.
const renovate = (labels) => Array.isArray(labels) && labels.some((l) => String(l && typeof l === 'object' ? l.name : l).toLowerCase() === 'renovate');
// detailed_merge_status as GitLab writes it (lower case and _), or null.
const mergeWord = (v) => (typeof v === 'string' && /^[a-z_]{1,40}$/.test(v) ? v : null);

// A job's status as the icons know it (pipelineOf's words); a failed job allowed to fail: warning.
function jobStatus(j) {
  if (j.status === 'failed' && j.allow_failure) return 'warning';
  return pipelineOf(j) || 'pending';
}

function pipeView(p, host) {
  return {
    id: p.id, status: pipelineOf(p), ref: text(p.ref, 200), sha: text(p.sha, 40).slice(0, 8), source: text(p.source, 40),
    created: time(p.created_at), started: time(p.started_at), finished: time(p.finished_at),
    duration: Number.isFinite(p.duration) ? Math.round(p.duration) : null, url: safeUrl(p.web_url, host),
  };
}

// Jobs in stage order (a stage's place: its first job's id, as GitLab creates them stage by stage), then by id.
function jobsView(jobs) {
  const first = new Map();
  for (const j of jobs) {
    const st = text(j.stage, 100);
    const id = Number.isInteger(j.id) ? j.id : Infinity;
    if (!first.has(st) || id < first.get(st)) first.set(st, id);
  }
  const id = (j) => (Number.isInteger(j.id) ? j.id : Infinity);
  return [...jobs].sort((a, b) => first.get(text(a.stage, 100)) - first.get(text(b.stage, 100)) || id(a) - id(b)).slice(0, JOBS).map((j) => ({
    name: text(j.name, 200), stage: text(j.stage, 100), status: jobStatus(j),
    started: time(j.started_at), finished: time(j.finished_at), duration: Number.isFinite(j.duration) ? Math.round(j.duration) : null,
  }));
}

// opts: { api() -> GitLab connection or null, group() -> path or null, now, log }.
class GroupMrs {
  constructor({ api, group, now = Date.now, log = () => {} }) {
    Object.assign(this, { apiOf: api, groupOf: group, now, log });
    this.reset(null);
  }

  reset(api) {
    this.gen = (this.gen || 0) + 1; // a read of before writes nothing (read)
    this.api = api;
    this.group = null;
    this.at = null;      // when the last read ended well
    this.tried = null;   // when the last read started
    this.items = [];
    this.merged = [];
    this.error = null;
    this.details = new Map();  // 'project!iid' -> { updated, sha, pipeline, at }
    this.mergedPipes = new Map(); // 'project!iid' of a merged MR -> { sha, pipeline, url, at }
    this.defaults = new Map(); // project id -> default branch (null: not read)
    this.where = new Map();    // ref of a listed MR -> the GitLab MR (project_id, iid, target_branch, merged)
    this.pipes = new Map();    // ref -> { at, v }: pipeline() read lately
    this.busy = null;
  }

  // -> Promise<{ group, at, connected, note, error, items, merged }>
  async get({ refresh = false } = {}) {
    const api = this.apiOf();
    if (api !== this.api) this.reset(api); // another connection (or account): nothing of the old one is kept
    const group = this.groupOf();
    if (!api) return this.view(group, NOT_CONNECTED);
    if (!group) return this.view(group, NO_GROUP);
    if (group !== this.group) { this.reset(api); this.group = group; }
    const age = this.tried === null ? Infinity : this.now() - this.tried;
    if (!this.busy && age >= (refresh ? REFRESH_MS : FRESH_MS)) {
      const run = this.read(api, group).finally(() => { if (this.busy === run) this.busy = null; });
      this.busy = run;
    }
    if (this.busy) await this.busy;
    return this.view(group, null);
  }

  view(group, note) {
    return { group: group || null, at: this.at, connected: !!this.api, note, error: note ? null : this.error, items: note ? [] : this.items,
      merged: note ? [] : this.merged };
  }

  async read(api, group) {
    const gen = this.gen;
    const defaults = this.defaults;
    this.tried = this.now();
    try {
      const mrs = [];
      for (let page = 1; mrs.length < MAX_ITEMS; page++) {
        const rows = await api.get(`/groups/${encodeURIComponent(group)}/merge_requests`,
          { state: 'opened', order_by: 'updated_at', sort: 'desc', per_page: PER_PAGE, page });
        if (!Array.isArray(rows)) break;
        mrs.push(...rows);
        if (rows.length < PER_PAGE) break;
      }
      const valid = (m) => m && Number.isInteger(m.project_id) && Number.isInteger(m.iid);
      const list = mrs.slice(0, MAX_ITEMS).filter(valid);
      let merged = null; // null: not read this time (the last list stays)
      try {
        const rows = await api.get(`/groups/${encodeURIComponent(group)}/merge_requests`, { state: 'merged', order_by: 'updated_at', sort: 'desc',
          per_page: MERGED_PER_PAGE, updated_after: new Date(this.now() - MERGED_HOURS * 3600 * 1000).toISOString() });
        const since = this.now() - MERGED_HOURS * 3600 * 1000; // updated_after also matches a comment on an old merge
        merged = (Array.isArray(rows) ? rows : []).slice(0, MERGED_PER_PAGE).filter((m) => valid(m) && time(m.merged_at) >= since);
      } catch (err) { this.log(`group mrs: merged not read: ${err.message}`); }
      const keep = new Map();
      const mergedKeep = new Map();
      const projects = [...new Set([...list, ...(merged || [])].map((m) => m.project_id))].filter((id) => !defaults.has(id));
      const jobs = [...list, ...(merged || []).map((m) => ({ merged: m })), ...projects];
      await mapLimit(jobs, DETAIL_CONCURRENCY, async (x) => {
        if (typeof x === 'number') {
          try { defaults.set(x, ((await api.get(`/projects/${x}`)) || {}).default_branch || null); } catch { defaults.set(x, null); }
          return;
        }
        if (x.merged) { await this.mergedPipe(api, x.merged, mergedKeep); return; }
        const key = `${x.project_id}!${x.iid}`;
        const old = this.details.get(key);
        if (old && old.updated === x.updated_at && old.sha === (x.sha || null) && DONE.has(old.pipeline) && this.now() - old.at < DONE_MS) {
          keep.set(key, old);
          return;
        }
        try {
          const d = await api.get(`/projects/${x.project_id}/merge_requests/${x.iid}`);
          keep.set(key, { updated: x.updated_at, sha: x.sha || null, pipeline: pipelineOf(d && (d.head_pipeline || d.pipeline)), at: this.now() });
        } catch (err) {
          this.log(`group mrs: ${key} not read: ${err.message}`);
          keep.set(key, { updated: null, sha: null, pipeline: old ? old.pipeline : null, at: 0 }); // read again next time
        }
      });
      if (this.gen !== gen) return; // another connection or group meanwhile
      this.details = keep;
      if (merged) {
        this.mergedPipes = mergedKeep;
        this.merged = merged.filter((m) => GOING.has((mergedKeep.get(`${m.project_id}!${m.iid}`) || {}).pipeline)).map((m) => {
          const p = mergedKeep.get(`${m.project_id}!${m.iid}`);
          const def = defaults.get(m.project_id);
          return {
            title: text(m.title, 300), draft: false, merged: true, renovate: renovate(m.labels),
            ref: text(m.references && m.references.full, 200) || `${m.project_id}!${m.iid}`,
            author: text(m.author && (m.author.name || m.author.username), 100), assignees: people(m.assignees),
            created: time(m.created_at), updated: time(m.updated_at), mergedAt: time(m.merged_at),
            target: text(m.target_branch, 200), defaultTarget: def == null ? null : m.target_branch === def,
            pipeline: p.pipeline, url: p.url || safeUrl(m.web_url, api.host),
          };
        });
      }
      this.items = list.map((m) => {
        const def = defaults.get(m.project_id);
        const d = keep.get(`${m.project_id}!${m.iid}`);
        return {
          title: text(m.title, 300).replace(/^(Draft:|\[Draft\]|\(Draft\))\s*/i, ''),
          draft: !!(m.draft || m.work_in_progress),
          renovate: renovate(m.labels),
          ref: text(m.references && m.references.full, 200) || `${m.project_id}!${m.iid}`,
          author: text(m.author && (m.author.name || m.author.username), 100),
          assignees: people(m.assignees),
          // GitLab's own word for why it cannot be merged yet (conflict, not_approved, ...), the list carries it.
          mergeStatus: m.has_conflicts ? 'conflict' : mergeWord(m.detailed_merge_status),
          created: time(m.created_at),
          updated: time(m.updated_at),
          target: text(m.target_branch, 200),
          defaultTarget: def == null ? null : m.target_branch === def,
          pipeline: d ? d.pipeline : null,
          url: safeUrl(m.web_url, api.host),
        };
      });
      const where = new Map();
      for (const m of list) where.set(text(m.references && m.references.full, 200) || `${m.project_id}!${m.iid}`, { m, merged: false });
      for (const m of merged || []) where.set(text(m.references && m.references.full, 200) || `${m.project_id}!${m.iid}`, { m, merged: true });
      if (!merged) for (const [k, v] of this.where) if (v.merged && !where.has(k)) where.set(k, v); // merged not read this time
      this.where = where;
      this.at = this.now();
      this.error = null;
    } catch (err) {
      if (this.gen !== gen) return;
      this.error = errorText(err.message, group);
      this.log(`group mrs: ${err.message}`);
    }
  }

  // -> Promise<{ ref, pipeline: { id, status, ref, sha, source, created, started, finished, duration, url } | null,
  //    jobs: [{ name, stage, status, started, finished, duration }] (in stage order, then by start), at }>
  async pipeline(ref) {
    const api = this.apiOf();
    if (!api) throw new Error(NOT_CONNECTED);
    if (api !== this.api) await this.get(); // another connection since the list: read it first (the refs are its)
    if (api !== this.api || !this.where.size) throw new Error('목록을 새로 읽은 뒤 다시 눌러 주세요.');
    const gen = this.gen;
    const w = this.where.get(String(ref || ''));
    if (!w) throw new Error('목록에 없는 MR입니다. 목록을 새로 읽은 뒤 다시 눌러 주세요.');
    const old = this.pipes.get(ref);
    if (old && this.now() - old.at < DETAIL_FRESH_MS) return old.v;
    const { m } = w;
    let p = null;
    try {
      const d = await api.get(`/projects/${m.project_id}/merge_requests/${m.iid}`);
      if (w.merged) {
        const sha = String((d && (d.merge_commit_sha || d.squash_commit_sha || d.sha)) || m.merge_commit_sha || m.squash_commit_sha || m.sha || '');
        if (sha && m.target_branch) {
          const rows = await api.get(`/projects/${m.project_id}/pipelines`, { sha, ref: m.target_branch, per_page: 1 });
          const hit = (Array.isArray(rows) ? rows : []).find((x) => x && x.ref === m.target_branch);
          if (hit && Number.isInteger(hit.id)) p = await api.get(`/projects/${m.project_id}/pipelines/${hit.id}`);
        }
      } else {
        p = d && (d.head_pipeline || d.pipeline);
      }
      let jobs = [];
      if (p && Number.isInteger(p.id)) {
        const rows = await api.get(`/projects/${m.project_id}/pipelines/${p.id}/jobs`, { per_page: JOBS });
        jobs = (Array.isArray(rows) ? rows : []).filter((j) => j && typeof j.name === 'string');
      }
      if (this.gen !== gen) throw Object.assign(new Error('GitLab 연결이 바뀌었습니다. 목록을 새로 읽은 뒤 다시 눌러 주세요.'), { plain: true });
      const v = { ref, pipeline: p && Number.isInteger(p.id) ? pipeView(p, api.host) : null, jobs: jobsView(jobs), at: this.now() };
      this.pipes.set(ref, { at: this.now(), v });
      for (const [k, x] of this.pipes) if (this.now() - x.at > 10 * DETAIL_FRESH_MS) this.pipes.delete(k);
      return v;
    } catch (err) {
      this.log(`group mrs: ${ref} pipeline not read: ${err.message}`);
      if (err.plain) throw err;
      const code = Number((/HTTP (\d{3})/.exec(String(err.message)) || [])[1]);
      throw new Error(code === 404 ? 'GitLab에서 이 MR이나 파이프라인을 찾지 못했습니다.' : errorText(err.message, this.group).replace('MR 목록을', '파이프라인을'));
    }
  }

  // The pipeline of a merged MR's merge result into keep (see the top): the last one kept while its sha is the same
  // and it ended under DONE_MS ago.
  async mergedPipe(api, m, keep) {
    const key = `${m.project_id}!${m.iid}`;
    const sha = String(m.merge_commit_sha || m.squash_commit_sha || m.sha || '');
    const old = this.mergedPipes.get(key);
    const age = this.now() - (old ? old.at : 0);
    if (old && old.sha === sha && DONE.has(old.pipeline) && age < DONE_MS) { keep.set(key, old); return; }
    if (old && old.sha === sha && old.pipeline === null && old.at > 0
      && (age < NONE_MS || this.now() - (time(m.merged_at) || 0) > NONE_GIVE_UP_MS)) { keep.set(key, old); return; }
    if (!sha || !m.target_branch) { keep.set(key, { sha, pipeline: null, url: null, at: this.now() }); return; }
    try {
      const rows = await api.get(`/projects/${m.project_id}/pipelines`, { sha, ref: m.target_branch, per_page: 1 });
      const p = (Array.isArray(rows) ? rows : []).find((x) => x && x.ref === m.target_branch) || null;
      keep.set(key, { sha, pipeline: pipelineOf(p), url: p ? safeUrl(p.web_url, api.host) : null, at: this.now() });
    } catch (err) {
      this.log(`group mrs: ${key} merge pipeline not read: ${err.message}`);
      keep.set(key, old ? { ...old, at: 0 } : { sha, pipeline: null, url: null, at: 0 });
    }
  }
}

module.exports = { GroupMrs, groupOf, pipelineOf, errorText, people, mergeWord, renovate, jobsView, DETAIL_FRESH_MS, JOBS, DONE_MS, NONE_MS, NONE_GIVE_UP_MS, MERGED_PER_PAGE, MERGED_HOURS, PER_PAGE, MAX_ITEMS, DETAIL_CONCURRENCY, FRESH_MS, REFRESH_MS, NOT_CONNECTED, NO_GROUP };
