// 내 MR: the app (not the agents) watches the pipelines of the user's own work on GitLab, read-only, with the
// connection of 배포 현황 (lib/gitlab.js). Scope, nothing more:
//   - the head pipeline of every open MR the token's user created (scope=created_by_me), and
//   - after such an MR is merged by that user, the push pipeline of the merge commit on its target branch.
// A pipeline that ends (success, failed, canceled) is announced once (notify), by pipeline id. What had already ended
// at an MR's first detail read (its baseline) is only remembered, so a start does not repeat old news; a 401 stops
// the watch until the next connection. Polling is polite:
// every ACTIVE_MS while one of them runs, otherwise slower and slower up to IDLE_MAX_MS, and on errors (429
// included) a backoff up to ERROR_MAX_MS. Only one round at a time; a round asks for MR details only where
// something can have changed (a new head commit, a pipeline still running), at most DETAIL_CAP of them.
'use strict';

const ACTIVE = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled']);
const FINISHED = new Set(['success', 'failed', 'canceled']);
const ACTIVE_MS = 60 * 1000;
const IDLE_MS = 2 * 60 * 1000;
const IDLE_MAX_MS = 10 * 60 * 1000;
const ERROR_MAX_MS = 15 * 60 * 1000;
const DETAIL_CAP = 10;
const MR_LIMIT = 50;
const PUSH_WAIT_MS = 15 * 60 * 1000;   // a merge whose push pipeline never shows up is dropped after this
const MERGED_KEEP_MS = 60 * 60 * 1000; // a merged MR stays on the list this long after its pipeline ended
const NOTIFIED_KEEP = 500;

// The wait before the next round. active: a watched pipeline runs (or a push pipeline is awaited);
// idle: rounds in a row with nothing running; errors: failed rounds in a row.
function nextDelay({ active = false, idle = 0, errors = 0 } = {}) {
  if (errors > 0) return Math.min(ERROR_MAX_MS, ACTIVE_MS * 2 ** Math.min(errors, 10));
  if (active) return ACTIVE_MS;
  return Math.min(IDLE_MAX_MS, IDLE_MS * 2 ** Math.max(0, Math.min(idle, 10) - 1));
}

// A page link to show or open: https on the GitLab host only, else null.
function safeUrl(url, host) {
  let u;
  try { u = new URL(String(url)); } catch { return null; }
  return u.protocol === 'https:' && u.host === host && !u.username && !u.password ? u.toString() : null;
}

function pipelineOf(p, host) {
  if (!p || !Number.isInteger(p.id) || typeof p.status !== 'string') return null;
  return { id: p.id, status: p.status, url: safeUrl(p.web_url, host), sha: typeof p.sha === 'string' ? p.sha.slice(0, 40) : null };
}

const text = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n);
const projectPath = (mr) => text((mr.references && mr.references.full ? mr.references.full.replace(/!\d+$/, '') : '') || mr.project_id, 200);

class MrWatch {
  // api(): the GitLab connection now (null: not connected); notify(alert): a pipeline ended; onState(state): the list
  // changed. now / setTimer / clearTimer: for tests.
  constructor({ api, notify = () => {}, onState = () => {}, log = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    Object.assign(this, { apiOf: api, notifyFn: notify, onState, log, now, setTimer, clearTimer });
    this.reset();
  }

  // Forgets everything (another account, another connection): the next round is a first look again.
  reset() {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    this.running = false;
    this.gen = (this.gen || 0) + 1;
    this.me = null;
    this.mrs = new Map();       // 'project!iid' -> row (open MRs)
    this.pushes = new Map();    // 'project!iid' -> row (merged by me, its push pipeline awaited or shown)
    this.notified = new Set();  // pipeline ids announced (or already over at the first look)
    this.first = true;
    this.idle = 0;
    this.errors = 0;
    this.error = null;
    this.updatedAt = null;
    this.unseen = 0;
    this.auth = false;          // GitLab answered 401: no more rounds until a new connection (reset)
    this.busy = this.busy || null; // a round of the old connection may still run: it ends on its own (gen)
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  stop() {
    this.running = false;
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
  }

  schedule(ms) {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    if (!this.running) return;
    this.timer = this.setTimer(() => { this.timer = null; this.tick(); }, ms);
    if (this.timer && this.timer.unref) this.timer.unref();
  }

  // The next round soon (a new connection, the 내 MR tab opened), unless one runs.
  kick() { if (this.running && !this.busy) this.schedule(0); }

  async tick() {
    if (!this.running) return;
    const gen = this.gen;
    const p = this.round();
    const stale = this.busyGen !== gen; // a round of the connection before a reset: this one's comes right after
    await p;
    if (gen === this.gen) this.schedule(stale ? 0 : this.delay());
  }

  active() {
    for (const r of [...this.mrs.values(), ...this.pushes.values()]) {
      if (r.pipeline && ACTIVE.has(r.pipeline.status)) return true;
      if (r.kind === 'merged' && !r.pipeline) return true;
    }
    return false;
  }

  delay() { return nextDelay({ active: this.active(), idle: this.idle, errors: this.errors }); }

  // One round at a time, also across a reset: a second ask gets the running one.
  round() {
    if (this.busy) return this.busy;
    const p = this.roundOnce().finally(() => { if (this.busy === p) this.busy = null; });
    this.busy = p;
    this.busyGen = this.gen;
    return p;
  }

  async roundOnce() {
    const api = this.apiOf();
    if (!api) { this.error = null; return; }
    const gen = this.gen;
    try {
      if (!this.me) this.me = (await api.get('/user') || {}).username || null;
      const list = await api.get('/merge_requests', { scope: 'created_by_me', state: 'opened', per_page: MR_LIMIT, order_by: 'updated_at' });
      if (gen !== this.gen) return;
      const seen = new Set();
      const ended = [];
      let details = 0;
      for (const mr of Array.isArray(list) ? list : []) {
        if (!Number.isInteger(mr.project_id) || !Number.isInteger(mr.iid)) continue;
        const key = `${mr.project_id}!${mr.iid}`;
        seen.add(key);
        const old = this.mrs.get(key);
        const row = {
          key, kind: 'mr', projectId: mr.project_id, iid: mr.iid, project: projectPath(mr), title: text(mr.title, 200),
          branch: text(mr.source_branch, 200), target: text(mr.target_branch, 200), url: safeUrl(mr.web_url, api.host),
          sha: typeof mr.sha === 'string' ? mr.sha : null, pipeline: old ? old.pipeline : null, at: old ? old.at : this.now(),
        };
        row.based = !!(old && old.based);
        const stale = !old || old.sha !== row.sha || !old.pipeline || ACTIVE.has(old.pipeline.status);
        if (stale && details < DETAIL_CAP) {
          details++;
          const d = await api.get(`/projects/${mr.project_id}/merge_requests/${mr.iid}`);
          if (gen !== this.gen) return;
          row.pipeline = pipelineOf(d && d.head_pipeline, api.host);
          // An MR's first detail read is its baseline: what had ended by then is only remembered, so a start with
          // more open MRs than DETAIL_CAP does not announce old pipelines a round later.
          if (row.pipeline) ended.push({ row, quiet: !row.based });
          row.based = true;
        }
        this.mrs.set(key, row);
      }
      // MRs gone from the open list: merged by me -> its push pipeline is watched; closed or merged by another -> dropped.
      for (const [key, old] of [...this.mrs]) {
        if (seen.has(key)) continue;
        this.mrs.delete(key);
        if (this.first) continue;
        const d = await api.get(`/projects/${old.projectId}/merge_requests/${old.iid}`);
        if (gen !== this.gen) return;
        if (!d || d.state !== 'merged' || !d.merged_by || !this.me || d.merged_by.username !== this.me) continue;
        const sha = d.merge_commit_sha || d.squash_commit_sha || d.sha;
        if (typeof sha !== 'string' || !/^[0-9a-f]{7,64}$/.test(sha)) continue;
        this.pushes.set(key, { ...old, kind: 'merged', sha, ref: text(d.target_branch, 200) || old.target, pipeline: null, at: this.now(), endedAt: null });
      }
      for (const [key, p] of [...this.pushes]) {
        if (p.pipeline && !ACTIVE.has(p.pipeline.status)) {
          if (this.now() - (p.endedAt || p.at) > MERGED_KEEP_MS) this.pushes.delete(key);
          continue;
        }
        const rows = await api.get(`/projects/${p.projectId}/pipelines`, { ref: p.ref, sha: p.sha, per_page: 1 });
        if (gen !== this.gen) return;
        const pl = pipelineOf(Array.isArray(rows) ? rows[0] : null, api.host);
        if (!pl) { if (this.now() - p.at > PUSH_WAIT_MS) this.pushes.delete(key); continue; }
        p.pipeline = pl;
        if (!ACTIVE.has(pl.status)) p.endedAt = this.now();
        ended.push({ row: p, quiet: false }); // a merge seen here: its push pipeline is always news
      }
      for (const e of ended) this.announce(e.row, e.quiet);
      this.first = false;
      this.errors = 0;
      this.error = null;
      this.idle = this.active() ? 0 : this.idle + 1;
      this.updatedAt = this.now();
    } catch (err) {
      if (gen !== this.gen) return;
      this.errors++;
      this.error = String(err && err.message || err);
      this.log(`mr watch: ${this.error}`);
      // The token was revoked or expired: asking again would only fail again. 다시 연결 starts a new watch.
      if (/HTTP 401\b/.test(this.error)) { this.auth = true; this.stop(); }
    }
    if (gen === this.gen) this.onState(this.state());
  }

  // One notice per pipeline id that ended; quiet: one that had ended at its MR's baseline read is only remembered.
  announce(row, quiet) {
    const p = row.pipeline;
    if (!p || !FINISHED.has(p.status) || this.notified.has(p.id)) return;
    this.notified.add(p.id);
    if (this.notified.size > NOTIFIED_KEEP) this.notified.delete(this.notified.values().next().value);
    if (quiet) return;
    this.unseen++;
    this.notifyFn({ kind: row.kind, project: row.project, iid: row.iid, title: row.title, branch: row.kind === 'merged' ? row.ref : row.branch,
      status: p.status, pipelineId: p.id, url: p.url || row.url });
  }

  seen() { this.unseen = 0; this.onState(this.state()); }

  // What the 내 MR tab shows: open MRs first (newest first as GitLab listed them), then merged ones.
  state() {
    const rows = [...this.mrs.values(), ...this.pushes.values()].map((r) => ({
      key: r.key, kind: r.kind, project: r.project, iid: r.iid, title: r.title, branch: r.kind === 'merged' ? r.ref : r.branch,
      url: r.url, pipeline: r.pipeline ? { id: r.pipeline.id, status: r.pipeline.status, url: r.pipeline.url } : null,
    }));
    return { rows, updatedAt: this.updatedAt, error: this.error, auth: this.auth, unseen: this.unseen, active: this.active(), user: this.me };
  }
}

module.exports = { MrWatch, nextDelay, safeUrl, ACTIVE, FINISHED, ACTIVE_MS, IDLE_MS, IDLE_MAX_MS, ERROR_MAX_MS, DETAIL_CAP, PUSH_WAIT_MS, MERGED_KEEP_MS };
