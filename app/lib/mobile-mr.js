// The direct SSH client's GitLab views, on demand and read-only. The SSH account's configured credential
// only reaches the GitLab origin named by the server's site settings.
'use strict';

const os = require('node:os');
const { GitLab } = require('./gitlab');
const { GroupMrs } = require('./groupmrs');
const { MrWatch } = require('./mrwatch');
const { resolveMobileGitLab } = require('./mobile-gitlab-credential');

const CONFIG_MS = 60_000;
const REFRESH_MS = 10_000;
const MY_MR_MS = 30_000;
const GET_MS = 5_000;
const NEED_CONNECTION = '작업 서버에서 GitLab 연결 정보를 확인해 주세요.';
const EXPIRED = '작업 서버의 GitLab 토큰이 만료됐거나 올바르지 않습니다.';
const NO_GROUP = '작업 서버에 GitLab 그룹이 설정되어 있지 않습니다.';
const CONNECTION_CHANGED = 'GitLab 연결이 바뀌었습니다. 목록을 다시 읽어 주세요.';
const NO_ACCESS = '작업 서버의 GitLab 계정에 이 MR을 볼 권한이 없습니다.';
const UNREACHABLE = '작업 서버에서 GitLab에 닿지 못했습니다.';
const SAFE_ERRORS = new Set([
  'GitLab 토큰으로 이 그룹의 MR을 볼 권한이 없습니다.',
  'GitLab이 요청이 많다고 잠시 막았습니다. 조금 뒤 다시 읽습니다.',
  'GitLab 서버가 지금 답하지 못합니다. 조금 뒤 다시 읽습니다.',
  '목록을 새로 읽은 뒤 다시 눌러 주세요.',
  '목록에 없는 MR입니다. 목록을 새로 읽은 뒤 다시 눌러 주세요.',
  'GitLab 연결이 바뀌었습니다. 목록을 새로 읽은 뒤 다시 눌러 주세요.',
  'GitLab에서 이 MR이나 파이프라인을 찾지 못했습니다.',
]);

function settings(value) {
  const origin = new URL(value?.url);
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.search || origin.hash ||
      typeof value.token !== 'string' || value.token.length > 4096 || !/^[^\x00-\x20\x7f]+$/.test(value.token)) {
    throw new Error(NEED_CONNECTION);
  }
  const group = typeof value.group === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(value.group) &&
    value.group !== '.' && value.group !== '..' ? value.group : null;
  return { url: origin.toString().replace(/\/+$/, ''), token: value.token, group };
}

function serverError(message, fallback) {
  if (SAFE_ERRORS.has(message)) return message;
  if (message.startsWith('이 PC에서 GitLab에 닿지 못했습니다')) return UNREACHABLE;
  return fallback;
}

function myMrError(message) {
  if (/HTTP 403\b/.test(message)) return NO_ACCESS;
  if (/HTTP 429\b/.test(message)) return 'GitLab 요청이 많습니다. 잠시 후 다시 읽어 주세요.';
  if (/^GitLab connection failed/.test(message)) return UNREACHABLE;
  return 'GitLab에서 내 MR을 읽지 못했습니다.';
}

function createMobileMr({ home = os.homedir(), fetch = globalThis.fetch, resolve = resolveMobileGitLab,
  now = Date.now, onState = () => {} } = {}) {
  let connection = null;
  let checking = null;
  let checkedAt = -Infinity;
  let configurationError = NEED_CONNECTION;
  let closed = false;

  function disconnect() {
    if (!connection) return;
    connection.controller.abort();
    connection = null;
  }

  function connect(config) {
    const controller = new AbortController();
    const base = new URL(config.url);
    const prefix = base.pathname.replace(/\/+$/, '') + '/api/v4/';
    const api = new GitLab(config.url, config.token, (target, options) => {
      const url = new URL(target);
      if (options.method !== 'GET' || url.origin !== base.origin || !url.pathname.startsWith(prefix)) {
        throw new Error('Unexpected GitLab request');
      }
      return fetch(target, { ...options, redirect: 'manual',
        signal: AbortSignal.any([options.signal, controller.signal, AbortSignal.timeout(GET_MS)]) });
    });
    const mine = new MrWatch({ api: () => api, now, onState: () => {
      if (!controller.signal.aborted) onState();
    } });
    const all = new GroupMrs({ api: () => api, group: () => config.group, now });
    return { config, controller, mine, all, denied: false, mineTried: -Infinity };
  }

  // Do not contact GitLab or run the credential helper during initial SSH state delivery.
  function ensure() {
    if (closed) return null;
    if (checking) return checking;
    const cacheMs = connection && !connection.denied ? CONFIG_MS : REFRESH_MS;
    if (now() - checkedAt < cacheMs) return connection;
    checking = Promise.resolve().then(() => resolve({ home })).then((value) => {
      if (closed) return null;
      const config = settings(value);
      const previous = connection?.config;
      if (previous?.url !== config.url || previous.token !== config.token || previous.group !== config.group) {
        disconnect();
        connection = connect(config);
      }
      return connection;
    }).catch((err) => {
      configurationError = err?.code === 'MOBILE_GITLAB_CONFIG' ? err.message : NEED_CONNECTION;
      disconnect();
      return null;
    }).finally(() => {
      checkedAt = now();
      checking = null;
      if (!closed) onState();
    });
    return checking;
  }

  function state() {
    if (!connection || connection.denied) return { connected: false, rows: [] };
    const base = connection.mine.state();
    return { ...base, connected: true, error: base.error ? myMrError(base.error) : null };
  }

  function current(session) {
    if (session !== connection) throw new Error(CONNECTION_CHANGED);
    if (session.denied) throw new Error(EXPIRED);
  }

  function retiredToken(session) {
    session.denied = true;
    onState();
    return EXPIRED;
  }

  async function mrs({ refresh = false } = {}) {
    const session = await ensure();
    if (!session) throw new Error(configurationError);
    if (session.denied) throw new Error(EXPIRED);
    if (session.mine.busy) await session.mine.busy;
    else if (now() - session.mineTried >= (refresh ? REFRESH_MS : MY_MR_MS)) {
      session.mineTried = now();
      await session.mine.round();
    }
    current(session);
    if (session.mine.state().auth) throw new Error(retiredToken(session));
    return state();
  }

  async function groupMrs({ refresh = false } = {}) {
    const session = await ensure();
    const note = !session ? configurationError : session.denied ? EXPIRED : !session.config.group ? NO_GROUP : null;
    if (note) return { connected: !!session && !session.denied, note, items: [], merged: [] };
    const group = await session.all.get({ refresh });
    current(session);
    if (group.error?.startsWith('GitLab 토큰이 만료됐거나')) {
      return { connected: false, note: retiredToken(session), items: [], merged: [] };
    }
    return { ...group, error: group.error ? serverError(group.error, 'GitLab에서 MR 목록을 읽지 못했습니다.') : null };
  }

  async function mrPipeline({ ref }) {
    const session = await ensure();
    if (!session) throw new Error(configurationError);
    if (session.denied) throw new Error(EXPIRED);
    try {
      const detail = await session.all.pipeline(ref);
      current(session);
      return detail;
    } catch (err) {
      current(session);
      const message = String(err?.message || '');
      if (message.startsWith('GitLab 토큰이 만료됐거나')) throw new Error(retiredToken(session));
      throw new Error(serverError(message, 'GitLab에서 이 MR의 파이프라인을 읽지 못했습니다.'));
    }
  }

  function close() {
    closed = true;
    disconnect();
  }

  return { state, mrs, groupMrs, mrPipeline, close };
}

module.exports = { createMobileMr };
