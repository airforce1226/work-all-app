// The build's edition (app/site/edition.json, from the gitignored tools/site/edition.json; tools/build-win.sh
// checks it with parse() before embedding it). Without the file the build is external: the setup screen asks
// for a server, as always. An internal build knows the company's SSO and site, never the work server:
//   { "edition": "internal",
//     "sso": { "issuer": "https://...", "clientId": "work-all", "group": "..." },
//     "siteOrigin": "https://...",   (the company site the SSO first login, the updates and the installer go to)
//     "rdpWifi": "<SSID>",   (optional: the Wi-Fi a direct remote desktop needs; opening one on another Wi-Fi
//                             offers to switch to it, lib/wifi.js switchFor)
//     "aiFlowOrigin": "https://..." }   (optional: the AI Flow address the 설정 > AI Flow field starts with)
// The work server's address and host keys come after the SSO login, into userData/site-server.json
// (lib/siteserver.js); a file that still carries server or gate is refused.
'use strict';
const fs = require('fs');

const MAX_BYTES = 64 * 1024;
const EXTERNAL = Object.freeze({ edition: 'external' });
// Host and host key checks for lib/siteserver.js.
const HOST_RE = /^[A-Za-z0-9._-]{1,253}$/;
const HOSTKEY_RE = /^(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,2}$/;
const NO_SERVER = 'edition.json: server/gate는 더 이상 빌드에 넣지 않습니다 (서버 정보는 SSO 뒤 받습니다)';

function isHttps(s) {
  if (typeof s !== 'string' || s.length > 2048) return false;
  try { const u = new URL(s); return u.protocol === 'https:' && !!u.hostname && !u.username && !u.password; } catch { return false; }
}

// An https origin ("https://host[:port]", a trailing / allowed) -> its origin; anything else throws naming `key`.
function httpsOrigin(value, key) {
  const u = isHttps(value) ? new URL(value) : null;
  if (!u || u.pathname !== '/' || u.search || u.hash) throw new Error(`edition.json: ${key} is not an https origin`);
  return u.origin;
}

// The external edition exposes no internal features or settings.
// Throws on a value of the wrong shape, naming the key.
function normalize(raw) {
  if (raw == null) return EXTERNAL;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('edition.json: not an object');
  if (raw.edition === 'external') return EXTERNAL;
  if (raw.edition !== 'internal') throw new Error('edition.json: edition must be internal or external');
  if (raw.server != null || raw.gate != null) throw new Error(NO_SERVER);
  const o = raw.sso;
  if (!o || typeof o !== 'object' || !isHttps(o.issuer) || typeof o.clientId !== 'string' || !/^[\w.-]{1,128}$/.test(o.clientId)
    || (o.group != null && (typeof o.group !== 'string' || !o.group.trim() || o.group.length > 128))) {
    throw new Error('edition.json: sso needs an https issuer, a clientId and optionally a group');
  }
  const sso = { issuer: o.issuer, clientId: o.clientId, group: o.group == null ? '' : o.group.trim() };
  const siteOrigin = httpsOrigin(raw.siteOrigin, 'siteOrigin');
  // An SSID is 1-32 bytes; netsh takes it as one argument without a double quote (lib/wifi.js validName).
  const w = raw.rdpWifi;
  if (w != null && (typeof w !== 'string' || !w || Buffer.byteLength(w, 'utf8') > 32 || /[\u0000-\u001f\u007f"]/.test(w) || w.trim() !== w)) {
    throw new Error('edition.json: rdpWifi is not a Wi-Fi name (SSID)');
  }
  const aiFlowOrigin = raw.aiFlowOrigin == null ? '' : httpsOrigin(raw.aiFlowOrigin, 'aiFlowOrigin');
  return { edition: 'internal', sso, siteOrigin, rdpWifi: w || '', aiFlowOrigin };
}

function parse(text) {
  const s = String(text);
  if (Buffer.byteLength(s, 'utf8') > MAX_BYTES) throw new Error(`edition.json: larger than ${MAX_BYTES / 1024} KB`);
  let raw;
  try { raw = JSON.parse(s.replace(/^﻿/, '')); } catch (err) { throw new Error(`edition.json: not JSON (${err.message})`); }
  return normalize(raw);
}

// The build's edition from `file`; no file: external. A bad file is reported through onError and counts as
// external (the build checks it, so this is a hand-edited install).
function load(file, onError = () => {}) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return EXTERNAL; }
  try { return parse(text); } catch (err) { onError(err); return EXTERNAL; }
}

// What the page may know: never the SSO settings or the site's address. ssoReady: the SSO login can be offered;
// siteReady: the company site is known; aiFlowReady: 회사 밖에서 시작 (AI Flow 로그인) can be offered.
const publicInfo = (ed) => ({ edition: ed.edition, ssoReady: !!(ed.edition === 'internal' && ed.sso), siteReady: !!ed.siteOrigin,
  aiFlowReady: !!(ed.edition === 'internal' && ed.aiFlowOrigin) });

module.exports = { MAX_BYTES, HOST_RE, HOSTKEY_RE, EXTERNAL, normalize, parse, load, publicInfo };
