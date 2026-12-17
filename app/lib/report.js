// 오류 신고 (internal builds): what the PC sends to the company site (POST <siteOrigin>/site/report) and the report
// token that says who sent it. The token comes with every SSO login's answer (/site/sso) or, for a PC signed in
// before this build or whose token ran out, from POST <siteOrigin>/site/report-token after a fresh SSO login. It is
// signed by the work server (server/wa-account, HMAC with a key only root holds); the PC only reads its payload to
// show who it names and until when, and keeps it in userData/report-token.json.
// Everything that leaves the PC goes through scrub() first and is what the dialog's 보낼 내용 보기 shows.
'use strict';
const fs = require('fs');
const path = require('path');

const FILE = 'report-token.json';
const TOKEN_RE = /^v1\.[A-Za-z0-9_-]{16,2048}\.[A-Za-z0-9_-]{43}$/;
const ID_RE = /^R-[0-9]{8}-[0-9a-f]{6}$/;
const MAX_REPORT = 5 * 1024 * 1024; // the site refuses a larger body (server/android-download.py)
// The company's HTTPS proxy in front of the site may cap a body at 1 MB: a report is made to fit under this first.
const FIT = 1000 * 1000;
const TOO_BIG = '신고가 너무 큽니다. 스크린샷이나 로그를 빼고 다시 보내 주세요.';
// The header the report token goes in: the site checks it before it reads the body.
const TOKEN_HEADER = 'X-Report-Token';
const MAX_TEXT = 4000;
const MAX_LOG = 200 * 1024; // the last ~200 KB of the app's log
const MAX_INFO = 16 * 1024;
const MAX_SHOT = 3 * 1024 * 1024; // a PNG, after scaling down (main.js keeps it under 2.5 MB): as base64 4 MB, leaving room for the log
const LEEWAY_S = 60;
const HIDDEN = '[가림]';

const b64urlJson = (s) => { try { return JSON.parse(Buffer.from(s, 'base64url').toString('utf8')); } catch { return null; } };

// The token's payload, read without checking the signature (only the server can): { sub, username, name, iat, exp }
// or null for anything that is not one.
function decodeToken(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const p = b64urlJson(token.split('.')[1]);
  if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.sub !== 'string' || !Number.isFinite(p.exp)) return null;
  return { sub: p.sub, username: typeof p.username === 'string' ? p.username.slice(0, 255) : '', name: typeof p.name === 'string' ? p.name.slice(0, 40) : '',
    iat: Number(p.iat) || 0, exp: p.exp };
}

// Still good for a minute at least (the server checks again).
const tokenUsable = (token, nowMs = Date.now()) => { const p = decodeToken(token); return !!p && p.exp * 1000 > nowMs + LEEWAY_S * 1000; };

// userData/report-token.json -> { token, username, name, exp } while usable, else null.
function loadToken(dir, nowMs = Date.now()) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8').replace(/^﻿/, ''));
    if (!v || !tokenUsable(v.token, nowMs)) return null;
    const p = decodeToken(v.token);
    return { token: v.token, username: p.username, name: p.name, exp: p.exp };
  } catch { return null; }
}

// Kept only for its owner (0600; Windows: main.js narrows the ACL as for the SSH key). A malformed token is refused.
function saveToken(dir, token) {
  if (!decodeToken(token)) throw new Error('report token: not a token');
  const file = path.join(dir, FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp';
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, JSON.stringify({ token }) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
  return file;
}

const clearToken = (dir) => fs.rmSync(path.join(dir, FILE), { force: true });

// Secrets out of a log before it leaves the PC. server/wa-account runs the very same rules (scrub there; a test
// compares the two), so what 보낼 내용 보기 shows is what the server keeps. Line by line, so a private key block is
// cut out whole. Every pattern is bounded and starts only at a word boundary: a 5 MB line built to make a regex
// backtrack still scrubs in linear time (test/report.test.js, test/report-gate.test.js).
//   1 private key blocks          5 GitLab/GitHub/API keys            9 <name>=<value>, <name>: "<value>", for a name
//   2 URL userinfo ://u:pw@       6 Cookie / Set-Cookie: whole line     holding token, secret, password, passwd,
//   3 report tokens               7 Authorization: [scheme] value       pwd, api key, private key, credential,
//   4 JWTs                        8 Bearer / Basic credentials          verifier or key (accessToken, DB_PASSWORD,
//                                                                       AWS_SECRET_ACCESS_KEY ...), and code, state
//                                                                       and session values of 6 characters or more
const B = '(?<![A-Za-z0-9_-])'; // a word start: no letter, digit, _ or - before it
const SCRUB_RULES = [
  [/(?<=[A-Za-z0-9+.-])(:\/\/[^ \t\r\n\f\v/@:]{1,256}:)[^ \t\r\n\f\v/@]{1,256}(?=@)/g, (_m, head) => head + HIDDEN],
  [new RegExp(`(?<![A-Za-z0-9_.-])v1\\.[A-Za-z0-9_-]{16,2048}\\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])`, 'g'), () => HIDDEN],
  [new RegExp(`${B}eyJ[A-Za-z0-9_-]{1,4096}\\.[A-Za-z0-9_-]{1,8192}\\.[A-Za-z0-9_-]{0,1024}`, 'g'), () => HIDDEN],
  [new RegExp(`${B}(?:glpat-[A-Za-z0-9_-]{10,512}|gh[pousr]_[A-Za-z0-9]{20,512}|sk-[A-Za-z0-9_-]{20,512})`, 'g'), () => HIDDEN],
  [new RegExp(`${B}((?:set-)?cookie["']?[ \\t]{0,8}[:=][ \\t]{0,8})[^\\r\\n]{1,65536}`, 'gi'), (_m, head) => head + HIDDEN],
  [new RegExp(`${B}((?:proxy-)?authorization["']?[ \\t]{0,8}[:=][ \\t]{0,8}["']?)(?:(bearer|basic|token|negotiate|digest)[ \\t]{1,8})?[^ \\t\\r\\n\\f\\v"',;]{1,8192}`, 'gi'),
    (_m, head, scheme) => `${head}${scheme ? scheme + ' ' : ''}${HIDDEN}`],
  [new RegExp(`${B}(bearer|basic)[ \\t]{1,8}[A-Za-z0-9._~+/=-]{6,8192}`, 'gi'), (_m, scheme) => `${scheme} ${HIDDEN}`],
  // The name: a lookahead finds the secret word in it, then the whole name is taken at once (a lookahead and its
  // backreference: no backtracking into it, in JavaScript and Python alike).
  [new RegExp(`${B}(?=[A-Za-z0-9_-]{0,40}?(?:token|secret|passw(?:or)?d|pwd|api[_-]?key|private[_-]?key|credential|verifier|key)|(?:code|state|session)(?![A-Za-z0-9_-]))`
    + `(?=([A-Za-z0-9_-]{1,81}))\\1(["']?[ \\t]{0,8}[:=][ \\t]{0,8})("[^"\\r\\n]{0,8192}"|'[^'\\r\\n]{0,8192}'|[^ \\t\\r\\n\\f\\v"'&,;}<>]{1,8192})`, 'gi'),
  (m, name, sep, value) => {
    const q = value[0] === '"' || value[0] === "'" ? value[0] : '';
    const inner = q ? value.slice(1, -1) : value;
    // code, state and session also name ordinary things ("exit code: 255"): from 6 characters on only
    if (/^(code|state|session)$/i.test(name) && inner.length < 6) return m;
    return name + sep + q + HIDDEN + q;
  }],
];
function scrub(text) {
  const out = [];
  let inKey = false;
  for (const line of String(text == null ? '' : text).split('\n')) {
    if (inKey) { if (/-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/.test(line)) inKey = false; continue; }
    if (/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/.test(line)) {
      out.push('[가림: 개인키]');
      inKey = !/-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/.test(line);
      continue;
    }
    let s = line;
    for (const [re, to] of SCRUB_RULES) s = s.replace(re, to);
    out.push(s);
  }
  return out.join('\n');
}

// The last `max` bytes of `text`, starting at a whole line.
function tail(text, max = MAX_LOG) {
  const buf = Buffer.from(String(text), 'utf8');
  if (buf.length <= max) return buf.toString('utf8');
  const s = buf.subarray(buf.length - max).toString('utf8');
  const nl = s.indexOf('\n');
  return nl >= 0 && nl < s.length - 1 ? s.slice(nl + 1) : s;
}

// The app's recent log: the end of app.log, with the end of app.log.1 before it when app.log is still short.
function readAppLog(logDir, max = MAX_LOG) {
  const read = (f) => { try { return fs.readFileSync(path.join(logDir, f), 'utf8'); } catch { return ''; } };
  const cur = read('app.log');
  const before = Buffer.byteLength(cur) < max ? read('app.log.1') : '';
  return tail(before + cur, max);
}

const oneLine = (v, n) => String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, n);

// 기본 정보: build, edition, way of working, local setup step and its last error, OS and Electron versions.
function buildInfo({ build, version, edition, mode, route, screen, local, os: osText, electron, chrome, node, locale } = {}) {
  const info = {
    build: oneLine(build, 20), version: oneLine(version, 20), edition: oneLine(edition, 20), mode: oneLine(mode, 20),
    route: oneLine(route, 10), screen: oneLine(screen, 40), os: oneLine(osText, 120), electron: oneLine(electron, 30),
    chrome: oneLine(chrome, 30), node: oneLine(node, 30), locale: oneLine(locale, 20),
  };
  if (local && typeof local === 'object') {
    info.local = { step: oneLine(local.step, 20), needs: oneLine(local.needs, 20) };
    if (local.error) info.local.error = { code: oneLine(local.error.code, 40), message: scrub(oneLine(local.error.message, 300)) };
  }
  for (const k of Object.keys(info)) if (info[k] === '') delete info[k];
  return info;
}

// The request body for /site/report from what the person kept checked (the token goes in TOKEN_HEADER, not here).
// -> { body, size } or throws (no text, too big). screenshot: a JPEG or PNG as base64 (already scaled down); log:
// text (scrubbed here again, so nothing unscrubbed can go).
function buildPayload({ text, info, screenshot, log }) {
  const t = String(text == null ? '' : text).trim();
  if (!t) throw new Error('무슨 일이 있었는지 적어 주세요');
  const body = { text: t.slice(0, MAX_TEXT) };
  if (info) {
    const s = JSON.stringify(info);
    if (Buffer.byteLength(s) > MAX_INFO) throw new Error('기본 정보가 너무 큽니다');
    body.info = info;
  }
  if (screenshot) {
    if (!/^[A-Za-z0-9+/]+=*$/.test(screenshot) || Buffer.from(screenshot, 'base64').length > MAX_SHOT) throw new Error('스크린샷이 너무 큽니다. 스크린샷을 빼고 보내세요');
    body.screenshot = screenshot;
  }
  if (log) body.log = tail(scrub(log), MAX_LOG);
  const size = Buffer.byteLength(JSON.stringify(body));
  if (size > MAX_REPORT) throw new Error('보낼 내용이 5MB를 넘습니다. 스크린샷이나 로그를 빼고 보내세요');
  return { body, size };
}

// The body made to fit under `limit` (FIT): as kept first, then with each smaller screenshot of `shots` (base64,
// largest first) and a shorter log (its last 100 KB, then 30 KB). -> { body, size, step } (step 0: as kept) or
// throws TOO_BIG when even the smallest does not fit.
function fitPayload({ text, info, shots = [], log = '' }, limit = FIT) {
  const steps = [[0, Infinity], [1, 100 * 1000], [2, 30 * 1000]];
  for (const [i, [shot, logMax]] of steps.entries()) {
    const screenshot = shots.length ? shots[Math.min(shot, shots.length - 1)] : '';
    const r = buildPayload({ text, info, screenshot, log: log && logMax < Infinity ? tail(log, logMax) : log });
    if (r.size <= limit) return { ...r, step: i };
  }
  throw new Error(TOO_BIG);
}

// What a screenshot is, from its first bytes: 'image/jpeg', 'image/png' or '' for anything else.
function imageType(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return '';
}

// The site's answers.
function checkReportAnswer(a) {
  if (!a || typeof a !== 'object' || !ID_RE.test(String(a.id))) throw new Error('사내 서버의 답을 이해하지 못했습니다');
  return a.id;
}
function checkTokenAnswer(a) {
  if (!a || typeof a !== 'object' || !decodeToken(a.reportToken)) throw new Error('사내 서버의 답을 이해하지 못했습니다');
  return a.reportToken;
}

// --- the team's list (wa-admin members, over ssh: sudo wa-account reports / report-file / report-ack) ------------

// wa-account reports: one JSON object a line, newest first -> rows the page shows. Anything malformed is left out.
function parseReports(text) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    if (!line.startsWith('{')) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || !ID_RE.test(String(r.id))) continue;
    const acked = r.acked && typeof r.acked === 'object' ? { by: oneLine(r.acked.by, 32), at: Number(r.acked.at) || 0 } : null;
    rows.push({ id: r.id, at: Number(r.at) || 0, username: oneLine(r.username, 255), name: oneLine(r.name, 40), from: oneLine(r.from, 45),
      text: String(typeof r.text === 'string' ? r.text : '').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ' ').slice(0, MAX_TEXT),
      info: r.info && typeof r.info === 'object' && !Array.isArray(r.info) ? r.info : {},
      screenshot: r.screenshot === true, log: r.log === true, size: Number(r.size) || 0, acked });
  }
  return rows.sort((a, b) => b.at - a.at);
}

// A script for the control channel (5-minute poll): the list when this login holds wa-admin, else WA_REP=no.
const SCRIPT = '/usr/local/sbin/wa-account';
const REPORTS_SCRIPT = `(if id -nG | grep -qw wa-admin; then r=$(sudo -n ${SCRIPT} reports 2>/dev/null) && echo WA_REP=ok && printf '%s\\n' "$r"; else echo WA_REP=no; fi)\n`;
function parseReportsScript(out) {
  const s = String(out);
  if (/^WA_REP=no$/m.test(s)) return { admin: false };
  const m = /^WA_REP=ok\r?\n/m.exec(s);
  return { admin: true, reports: m ? parseReports(s.slice(m.index + m[0].length)) : null };
}

// report-file's one line of base64 -> a Buffer, or throws.
function parseFile(out) {
  const s = String(out).trim();
  if (!s || !/^[A-Za-z0-9+/\r\n]+=*$/.test(s)) throw new Error('파일을 읽지 못했습니다');
  return Buffer.from(s.replace(/\s+/g, ''), 'base64');
}

// The site's answer when all its report slots are taken (wa-site-sso BUSY, sent with an HTTP 400): the report is sent
// once more after a few seconds, then the person is told.
const BUSY = '지금 요청이 많습니다';
const BUSY_WAIT_MS = 3000;
const isBusy = (err) => !!err && typeof err.message === 'string' && err.message.startsWith(BUSY);
async function retryBusy(fn, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
  try { return await fn(); } catch (err) {
    if (!isBusy(err)) throw err;
    await wait(BUSY_WAIT_MS);
    return fn();
  }
}

// Outside the company network the site cannot be reached: AI Flow relays the report
// (POST <aiFlowOrigin>/api/v1/code-agents/work-all/report) for a Bearer AI Flow credential and adds the report token
// itself, so this way never needs an SSO login. `list`: main.js updateRelay(), [{ origin, token, refused? }], the device
// link first; a 401 runs refused() and tries the next one, a 403 tries the next one; any other failure stops there.
// The body is the one /site/report takes. -> the report id, or throws with the server's own words ({"error"} passed
// on from the site, AI Flow's {"detail"}; RELAY_REFUSED for a bare 401/403, TOO_BIG for a 413) and err.status, never
// err.code. A redirect is refused (the credential must not follow one).
// User-Agent: Cloudflare in front of AI Flow refuses some default ones (error 1010).
const RELAY_REPORT_PATH = '/api/v1/code-agents/work-all/report';
const RELAY_UNREACHABLE = 'AI Flow에도 연결하지 못했습니다. 회사 네트워크나 인터넷 연결을 확인하세요';
const RELAY_NO_ANSWER = 'AI Flow가 답하지 않았습니다. 잠시 뒤 다시 보내 주세요';
const RELAY_REFUSED = 'AI Flow 로그인이 만료됐거나 받아들여지지 않았습니다. 설정 › 업데이트에서 AI Flow 로그인을 누르세요';
const MAX_RELAY_ANSWER = 64 * 1024;
async function sendViaRelay(list, body, { fetch, timeoutMs = 120000, allowHttp = false } = {}) {
  const origin = (r) => (r && typeof r === 'object' ? String(r.origin || '').replace(/\/+$/, '') : '');
  const usable = (r) => !!(r && r.token && (/^https:\/\/[^/?#\s]+$/.test(origin(r)) || (allowHttp && /^http:\/\/[^/?#\s]+$/.test(origin(r)))));
  const creds = (Array.isArray(list) ? list : []).filter(usable);
  if (!creds.length) throw new Error(RELAY_REFUSED);
  const once = async (r) => {
    const ac = new AbortController();
    let timer;
    // Electron's net.fetch may not end on an abort: the timer rejects on its own as well.
    const late = new Promise((_, reject) => { timer = setTimeout(() => { ac.abort(); reject(new Error(RELAY_NO_ANSWER)); }, timeoutMs); });
    const run = async () => {
      let res;
      try {
        res = await fetch(origin(r) + RELAY_REPORT_PATH, { method: 'POST', redirect: 'manual', signal: ac.signal, body: JSON.stringify(body),
          headers: { Authorization: `Bearer ${r.token}`, 'Content-Type': 'application/json', 'User-Agent': 'work-all' } });
      } catch (err) {
        const e = new Error(ac.signal.aborted ? RELAY_NO_ANSWER : RELAY_UNREACHABLE);
        e.cause = err;
        throw e;
      }
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        throw Object.assign(new Error('AI Flow가 다른 주소로 보내려 해서 신고를 보내지 않았습니다'), { status: res.status });
      }
      let text;
      try { text = await res.text(); } catch { throw new Error(ac.signal.aborted ? RELAY_NO_ANSWER : RELAY_UNREACHABLE); }
      let v = null;
      if (text.length <= MAX_RELAY_ANSWER) { try { v = JSON.parse(text); } catch { v = null; } }
      const obj = v && typeof v === 'object' && !Array.isArray(v) ? v : null;
      if (res.status === 200) return checkReportAnswer(obj);
      if (res.status === 413) throw Object.assign(new Error(TOO_BIG), { status: 413 });
      const said = obj && [obj.error, obj.detail].find((s) => typeof s === 'string' && s.trim());
      const plain = res.status === 401 || res.status === 403 ? RELAY_REFUSED : `AI Flow가 신고를 전하지 못했습니다 (HTTP ${res.status})`;
      throw Object.assign(new Error(said ? said.trim().slice(0, 300) : plain), { status: res.status });
    };
    try { return await Promise.race([run(), late]); } finally { clearTimeout(timer); }
  };
  let last = null;
  for (const r of creds) {
    try { return await once(r); } catch (err) {
      last = err;
      if (err.status === 401 && typeof r.refused === 'function') { try { r.refused(); } catch { /* only a cleanup */ } }
      if (err.status !== 401 && err.status !== 403) throw err; // only a refused credential tries the next one
    }
  }
  throw last; // every credential refused: the last refusal, in AI Flow's words
}

module.exports = { BUSY, BUSY_WAIT_MS, isBusy, retryBusy, RELAY_REPORT_PATH, RELAY_UNREACHABLE, RELAY_NO_ANSWER, RELAY_REFUSED, sendViaRelay, FILE, TOKEN_RE, ID_RE, MAX_REPORT, MAX_TEXT, MAX_LOG, MAX_SHOT, HIDDEN, FIT, TOO_BIG, TOKEN_HEADER, fitPayload, imageType, decodeToken, tokenUsable, loadToken, saveToken, clearToken,
  scrub, tail, readAppLog, buildInfo, buildPayload, checkReportAnswer, checkTokenAnswer, parseReports, REPORTS_SCRIPT, parseReportsScript, parseFile };
