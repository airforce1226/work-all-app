'use strict';

// AI Flow for the phone on the work server (lib/mobile-server.js): this server account's own AI Flow link, made with
// the same device-code approval as the PC's 'APS-AI로 연결' and kept only in this account's home, in
// ~/.work-all/ai-flow/token.json (0600, the folder 0700). The PC's link never comes here: AI Flow keeps the two as
// separate devices of the person, and linking this one leaves the PC's as it is.
//
// The approval under way is the account's, not one connection's: ~/.work-all/ai-flow/pairing.json (0600) keeps it until
// it is approved, refused or expired (at most 600 s), so a phone that reconnects (a VPN or network change) sees it and
// its new connection goes on waiting. One process at a time asks AI Flow (pid in the file; a closed connection hands it on).
//
// The AI Flow address: the server's /etc/work-all/ai-flow.json { "origin" } when there is one (a regular file owned by
// root; then it is the only one used), else the saved link's, else ~/.work-all/ai-flow/origin.json, which a PC linked to
// AI Flow leaves in its server account (originScript; the address only), else the one the person types on the phone,
// with a warning when its host is not the one the PC uses.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const flow = require('./ai-flow');

const DEVICE_NAME = 'work-all 작업 서버';
const SITE_FILE = '/etc/work-all/ai-flow.json';
const MAX_FILE = 64 * 1024;
const MODELS_MS = 60_000;
const COST_MS = 5 * 60_000;
const COST_FRESH_MS = 10_000;
const PAIR_MAX_MS = 600_000;
const KINDS = ['claude', 'codex'];
const EXPIRED = 'AI Flow 연결 시간이 지났습니다. 다시 연결하세요';

const folder = (home) => path.join(home, '.work-all', 'ai-flow');
const tokenFile = (home) => path.join(folder(home), 'token.json');
const originFile = (home) => path.join(folder(home), 'origin.json');
const pairingFile = (home) => path.join(folder(home), 'pairing.json');
const ownUid = () => (typeof process.getuid === 'function' ? process.getuid() : null);

// A small JSON object in a regular file (not a link) owned by uid (null: any owner); null otherwise.
function readFile(file, uid = ownUid()) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > MAX_FILE || (uid != null && st.uid !== uid)) return null;
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}

const originOr = (value) => { try { return flow.originOf(value); } catch { return ''; } };

// The saved link while it lasts: { origin, token, expiresAt } or null.
function readLink(home, now = Date.now()) {
  const v = readFile(tokenFile(home));
  if (!v || !flow.TOKEN.test(v.token || '') || !(Date.parse(v.expiresAt) > now)) return null;
  const origin = originOr(v.origin);
  return origin ? { origin, token: v.token, expiresAt: v.expiresAt } : null;
}

// ~/.work-all (0700 when made here) and ~/.work-all/ai-flow, always 0700: the agents' profile folders live there too.
function privateFolder(home) {
  fs.mkdirSync(path.join(home, '.work-all'), { recursive: true, mode: 0o700 });
  const dir = folder(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error('AI Flow 연결을 저장할 폴더를 만들 수 없습니다');
  fs.chmodSync(dir, 0o700);
  return dir;
}

// value as JSON in file, 0600, written whole (a temp file renamed over it).
function writePrivate(home, file, value) {
  const dir = privateFolder(home);
  const tmp = path.join(dir, `.${path.basename(file)}-${randomUUID()}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function writeLink(home, { origin, token, expiresAt }) {
  const clean = flow.originOf(origin);
  if (!flow.TOKEN.test(token || '') || !Number.isFinite(Date.parse(expiresAt))) throw new Error('AI Flow 연결 응답을 확인할 수 없습니다');
  writePrivate(home, tokenFile(home), { origin: clean, token, expiresAt });
}

function removeLink(home) { fs.rmSync(tokenFile(home), { force: true }); }

// The server's own address (root's file), '' without one. siteOwner: tests.
const siteOrigin = (siteFile = SITE_FILE, siteOwner = 0) => originOr(readFile(siteFile, siteOwner)?.origin);

function originHint(home, siteFile = SITE_FILE, siteOwner = 0) {
  return siteOrigin(siteFile, siteOwner) || readLink(home)?.origin || originOr(readFile(originFile(home))?.origin);
}

// The shell script a PC linked to AI Flow runs in its server account so the phone's approval starts from the same
// address (origin.json). The address only, never the PC's token. A subshell: the control shell runs scripts in
// { ... }, and its umask must stay as it is.
function originScript(origin) {
  const clean = flow.originOf(origin);
  if (!/^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(clean)) throw new Error('AI Flow의 HTTPS 주소를 입력하세요');
  const body = JSON.stringify({ origin: clean });
  return '(umask 077; d="$HOME/.work-all/ai-flow"; mkdir -p "$d" && chmod 700 "$d" && ' +
    `printf '%s' '${body}' > "$d/.origin.tmp" && mv -f "$d/.origin.tmp" "$d/origin.json")\n`;
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

// One per phone connection. siteFile, siteOwner, fetchImpl, now, wait and pid: tests.
function createServerAiFlow({ home, siteFile = SITE_FILE, siteOwner = 0, fetchImpl, now = Date.now, wait = delay, pid = process.pid } = {}) {
  let polling = null; // { deviceCode, abort }: the approval this process asks AI Flow about
  let failed = null; // { deviceCode, error }: a failure that could not be written to pairing.json
  let models = null; // { at, token, list }
  let cost = null; // { at, token, value }
  const connection = () => readLink(home, now());
  const need = () => {
    const c = connection();
    if (!c) throw new Error('AI Flow를 먼저 연결해 주세요');
    return c;
  };
  const forget = () => { models = null; cost = null; };

  const readPairing = () => {
    const p = readFile(pairingFile(home));
    if (!p || !flow.TOKEN.test(p.deviceCode || '') || typeof p.code !== 'string' || typeof p.url !== 'string' ||
        !Number.isFinite(p.interval) || !Number.isFinite(p.expiresAt) || !originOr(p.origin)) return null;
    return p;
  };
  const removePairing = () => { try { fs.rmSync(pairingFile(home), { force: true }); } catch { /* gone or unreachable */ } };
  const stopLocal = () => {
    if (polling) polling.abort.abort();
    polling = null;
  };
  // The end of an approval that is still the current one: the error for status() to say once.
  const end = (p, error) => {
    const cur = readPairing();
    if (!cur || cur.deviceCode !== p.deviceCode) return;
    try { writePrivate(home, pairingFile(home), { ...cur, pid: 0, error }); } catch { failed = { deviceCode: p.deviceCode, error }; }
  };

  async function waitFor(p, signal) {
    try {
      while (!signal.aborted) {
        await wait(p.interval, undefined, { signal });
        const cur = readPairing();
        if (!cur || cur.deviceCode !== p.deviceCode || cur.error) return; // replaced, removed or ended elsewhere
        if (now() >= p.expiresAt) { end(p, EXPIRED); return; }
        let done = null;
        try {
          done = await flow.pollPair(p.origin, p.deviceCode, { signal, fetchImpl });
        } catch (err) {
          if (signal.aborted) return;
          if (err.denied) { end(p, err.message); return; }
          continue; // AI Flow or the network failing: asked again until the approval expires
        }
        if (!done) continue;
        writeLink(home, { origin: p.origin, ...done });
        forget();
        if (readPairing()?.deviceCode === p.deviceCode) removePairing();
        return;
      }
    } catch (err) {
      if (!signal.aborted) end(p, String((err && err.message) || err));
    } finally {
      if (polling && polling.deviceCode === p.deviceCode) polling = null;
    }
  }

  // This process asks AI Flow about p unless another live connection of the account already does.
  function follow(p) {
    if (polling && polling.deviceCode === p.deviceCode) return;
    if (p.pid && p.pid !== pid && alive(p.pid)) return;
    stopLocal();
    try { writePrivate(home, pairingFile(home), { ...p, pid }); } catch { return; }
    const abort = new AbortController();
    polling = { deviceCode: p.deviceCode, abort };
    waitFor(p, abort.signal).catch(() => {}); // waitFor handles its own failures; never an unhandled rejection
  }

  const api = {
    // { linked, origin, fixed, canLink, canUnlink, pairing: { code, url } | null, error }: error is how an approval ended
    // (refused, expired, not saved), said once. fixed: the server's own address is the only one used.
    status() {
      const c = connection();
      const fixed = siteOrigin(siteFile, siteOwner);
      let p = readPairing();
      let error = null;
      if (failed && (!p || p.deviceCode === failed.deviceCode)) { error = failed.error; failed = null; }
      if (p && !p.error && now() >= p.expiresAt) p = { ...p, error: EXPIRED };
      if (p && p.error) {
        error = error || p.error;
        stopLocal();
        removePairing();
        p = null;
      } else if (error) {
        stopLocal();
        removePairing();
        p = null;
      }
      if (p) follow(p);
      return { linked: !!c, origin: fixed || c?.origin || originHint(home, siteFile, siteOwner), fixed: !!fixed, canLink: true,
        canUnlink: !!c, pairing: p ? { code: p.code, url: p.url } : null, error };
    },
    // Starts an approval and answers with its code and page (warning: the typed address is not the PC's); the wait
    // goes on in the account (see the top) and status() says when the link is saved.
    async link({ origin } = {}) {
      const fixed = siteOrigin(siteFile, siteOwner);
      const start = flow.originOf(fixed || origin || originHint(home, siteFile, siteOwner));
      const pc = originOr(readFile(originFile(home))?.origin) || readLink(home)?.origin || '';
      const warning = !fixed && pc && new URL(pc).host !== new URL(start).host
        ? `PC가 쓰는 AI Flow 주소(${new URL(pc).host})와 다릅니다. 주소를 확인해 주세요` : null;
      stopLocal();
      failed = null;
      const started = await flow.startPair(start, { name: DEVICE_NAME, fetchImpl, now: now() });
      const p = { origin: start, ...started, expiresAt: Math.min(started.expiresAt, now() + PAIR_MAX_MS), pid: 0 };
      writePrivate(home, pairingFile(home), p);
      follow(p);
      return { code: p.code, url: p.url, warning };
    },
    // The connection is gone: this process stops asking, and the approval waits in the account for the next one.
    close() {
      const asked = polling;
      stopLocal();
      const cur = readPairing();
      if (asked && cur && cur.deviceCode === asked.deviceCode && cur.pid === pid) {
        try { writePrivate(home, pairingFile(home), { ...cur, pid: 0 }); } catch { /* the next one waits for this pid to end */ }
      }
    },
    unlink() {
      stopLocal();
      removePairing();
      removeLink(home);
      forget();
      return true;
    },
    // The approved models: [{ alias, displayName, clients }], read again after MODELS_MS (fresh: now).
    async models({ fresh = false } = {}) {
      const c = need();
      if (!fresh && models && models.token === c.token && now() - models.at < MODELS_MS) return models.list;
      const list = await flow.models(c, fetchImpl);
      models = { at: now(), token: c.token, list };
      return list;
    },
    // What a start on AI Flow needs, checked against the approved models of that agent: { connection, model, modelName }.
    async pick(kind, model) {
      if (!KINDS.includes(kind) || typeof model !== 'string' || !flow.MODEL.test(model)) throw new Error('AI Flow 모델을 다시 골라 주세요');
      const c = need();
      let found = (await api.models()).find((m) => m.alias === model && m.clients.includes(kind));
      if (!found) found = (await api.models({ fresh: true })).find((m) => m.alias === model && m.clients.includes(kind));
      if (!found) throw new Error('이 AI Flow 모델은 쓸 수 없습니다. 목록을 새로 읽어 주세요');
      return { connection: c, model: found.alias, modelName: found.displayName };
    },
    // The short-lived session bearer for one start (lib/ai-flow.js session).
    async sessionToken(picked, kind) {
      return (await flow.session(picked.connection, kind, picked.model, fetchImpl)).token;
    },
    // This month's cost for 사용량: { month, amountKrw }, { unavailable: true } when AI Flow did not answer, null unlinked.
    async monthly({ fresh = false } = {}) {
      const c = connection();
      if (!c) return null;
      if (cost && cost.token === c.token && now() - cost.at < (fresh ? COST_FRESH_MS : COST_MS)) return cost.value;
      try {
        const value = await flow.monthlyUsage(c, fetchImpl);
        cost = { at: now(), token: c.token, value };
        return value;
      } catch { return { unavailable: true }; } // not kept: the next read asks again
    },
  };
  return api;
}

module.exports = { DEVICE_NAME, SITE_FILE, tokenFile, originFile, pairingFile, readLink, writeLink, removeLink, originHint, originScript, createServerAiFlow };
