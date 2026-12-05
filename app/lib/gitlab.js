// GitLab REST client, ported from an earlier deploy tool (class GitLab): HTTPS only, redirects refused,
// 30 s timeout, error bodies never shown (they can carry submitted variables), X-Next-Page paging.
'use strict';

class ReleaseError extends Error {}

class GitLab {
  constructor(url, token, fetchImpl = globalThis.fetch) {
    let u;
    try { u = new URL(url); } catch { u = null; }
    if (!u || u.protocol !== 'https:' || !u.hostname || u.username || u.password || u.search || u.hash) {
      throw new ReleaseError('gitlab_url must be an HTTPS URL without credentials');
    }
    if (!token) throw new ReleaseError('GitLab 토큰이 없습니다. 배포 화면의 GitLab 연결에서 입력하세요.');
    this.url = String(url).replace(/\/+$/, '');
    this.host = u.host;
    this.token = token;
    this.fetch = fetchImpl;
  }

  // data: a JSON body (writes). A write is never retried here: callers save their intent first.
  async request(method, path, query, data) {
    let url = this.url + '/api/v4' + path;
    if (query && Object.keys(query).length) url += '?' + new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]));
    let res;
    try {
      res = await this.fetch(url, {
        method, redirect: 'manual', signal: AbortSignal.timeout(30000),
        headers: { 'PRIVATE-TOKEN': this.token, 'Content-Type': 'application/json' },
        body: data === undefined || data === null ? undefined : JSON.stringify(data),
      });
    } catch (err) {
      // The cause's code (ENOTFOUND, ECONNREFUSED, a certificate error, ERR_PROXY_…) tells a network problem apart;
      // the message itself is not shown (it can carry the URL with a query).
      const c = err && (err.cause && (err.cause.code || err.cause.name) || err.code || /net::[A-Z_]+/.exec(String(err.message || ''))?.[0]
        || (!['TypeError', 'Error'].includes(err.name) && err.name));
      throw new ReleaseError(`GitLab connection failed${c ? ` (${String(c).slice(0, 60)})` : ''}; check status before repeating a write`);
    }
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new ReleaseError('GitLab redirect refused; check gitlab_url');
    }
    if (!res.ok) throw new ReleaseError(`GitLab ${method} returned HTTP ${res.status}`);
    const text = await res.text();
    return { body: text ? JSON.parse(text) : null, headers: res.headers };
  }

  async get(path, query) {
    return (await this.request('GET', path, query)).body;
  }

  async post(path, data) {
    return (await this.request('POST', path, null, data || {})).body;
  }

  async pages(path, query = {}) {
    let page = 1;
    const rows = [];
    for (;;) {
      const { body, headers } = await this.request('GET', path, { ...query, per_page: 100, page });
      rows.push(...body);
      const next = headers.get('X-Next-Page');
      if (next === '' || (next === null && body.length < 100)) return rows;
      page = next ? Number(next) : page + 1;
    }
  }
}

module.exports = { GitLab, ReleaseError };
