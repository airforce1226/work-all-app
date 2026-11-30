// The build's edition (app/site/edition.json, from the gitignored tools/site/edition.json; tools/build-win.sh
// checks it with parse() before embedding it). Without the file the build is external: the setup screen asks
// for a server, as always. An internal build knows its work server and the account-less gate:
//   { "edition": "internal", "server": { "host": "192.0.2.10", "port": 22, "hostKeys": ["ssh-ed25519 AAAA..."] },
//     "gate": { "user": "wa-gate", "key": "-----BEGIN OPENSSH PRIVATE KEY-----\n...\n-----END OPENSSH PRIVATE KEY-----\n" },
//     "sso": { "issuer": "https://...", "clientId": "work-all", "group": "..." },   (sso: optional)
//     "rdpWifi": "<SSID>" }   (optional: the Wi-Fi a direct remote desktop needs; opening one on another Wi-Fi
//                              offers to switch to it, lib/wifi.js switchFor)
// The gate key only reaches the server's wa-gate account (authorized_keys: restrict + a forced command), so it
// is no secret worth more than that; still it never goes to the page or the log. hostKeys pins the server's host
// keys (ssh-keyscan -t ed25519 <host>, checked against /etc/ssh/ssh_host_ed25519_key.pub on the server): the
// gate calls and the first logins of a new PC trust only those (knownHostsFile), never a key seen first.
'use strict';
const fs = require('fs');
const path = require('path');

const MAX_BYTES = 64 * 1024;
const HOST_RE = /^[A-Za-z0-9._-]{1,253}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const KEY_RE = /^-----BEGIN OPENSSH PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END OPENSSH PRIVATE KEY-----\s*$/;
const EXTERNAL = Object.freeze({ edition: 'external' });
const HOSTKEY_RE = /^(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,2}$/;

function isHttps(s) {
  if (typeof s !== 'string' || s.length > 2048) return false;
  try { const u = new URL(s); return u.protocol === 'https:' && !!u.hostname && !u.username && !u.password; } catch { return false; }
}

// -> { edition: 'external' } | { edition: 'internal', server: { host, port }, gate: { user, key }, sso: {...} | null, rdpWifi: '' | SSID }.
// Throws on a value of the wrong shape, naming the key.
function normalize(raw) {
  if (raw == null) return EXTERNAL;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('edition.json: not an object');
  if (raw.edition === 'external') return EXTERNAL;
  if (raw.edition !== 'internal') throw new Error('edition.json: edition must be internal or external');
  const s = raw.server || {};
  const port = s.port == null ? 22 : Number(s.port);
  if (!HOST_RE.test(String(s.host || '')) || String(s.host).startsWith('-')) throw new Error('edition.json: server.host is not a host name');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('edition.json: server.port is out of range');
  const hostKeys = s.hostKeys;
  if (!Array.isArray(hostKeys) || !hostKeys.length || hostKeys.length > 5 || hostKeys.some((k) => typeof k !== 'string' || !HOSTKEY_RE.test(k.trim()))) {
    throw new Error('edition.json: server.hostKeys must list the server\'s host keys ("ssh-ed25519 AAAA...", ssh-keyscan)');
  }
  const g = raw.gate || {};
  if (!USER_RE.test(String(g.user || ''))) throw new Error('edition.json: gate.user is not an account name');
  if (typeof g.key !== 'string' || !KEY_RE.test(g.key)) throw new Error('edition.json: gate.key is not an OpenSSH private key');
  let sso = null;
  if (raw.sso != null) {
    const o = raw.sso;
    if (typeof o !== 'object' || !isHttps(o.issuer) || typeof o.clientId !== 'string' || !/^[\w.-]{1,128}$/.test(o.clientId)
      || (o.group != null && (typeof o.group !== 'string' || !o.group.trim() || o.group.length > 128))) {
      throw new Error('edition.json: sso needs an https issuer, a clientId and optionally a group');
    }
    sso = { issuer: o.issuer, clientId: o.clientId, group: o.group == null ? '' : o.group.trim() };
  }
  // An SSID is 1-32 bytes; netsh takes it as one argument without a double quote (lib/wifi.js validName).
  const w = raw.rdpWifi;
  if (w != null && (typeof w !== 'string' || !w || Buffer.byteLength(w, 'utf8') > 32 || /[\u0000-\u001f\u007f"]/.test(w) || w.trim() !== w)) {
    throw new Error('edition.json: rdpWifi is not a Wi-Fi name (SSID)');
  }
  // OpenSSH wants the key file to end with a newline.
  const key = g.key.replace(/\r\n/g, '\n').replace(/\s*$/, '\n');
  return { edition: 'internal', server: { host: String(s.host), port, hostKeys: hostKeys.map((k) => k.trim()) }, gate: { user: String(g.user), key }, sso, rdpWifi: w || '' };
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

// What the page may know: never the gate key. ssoReady: Phase B's SSO login can be offered.
const publicInfo = (ed) => ({ edition: ed.edition, ssoReady: !!(ed.edition === 'internal' && ed.sso) });

// The gate key as a private file in `dir` (userData), written when missing or different. -> its path.
// mode 0600 (on Windows the user's own profile folder keeps it to that user).
function gateKeyFile(ed, dir) {
  if (ed.edition !== 'internal') throw new Error('not an internal build');
  const file = path.join(dir, 'gate_key');
  let same = false;
  try { same = fs.readFileSync(file, 'utf8') === ed.gate.key; } catch { /* missing */ }
  if (!same) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = file + '.tmp';
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, ed.gate.key, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
  if (!lockedDown.has(file)) { // Windows: the user's own folder may still let another account read it (lib/winacl.js)
    try { require('./winacl').ownerOnly(file); lockedDown.add(file); } catch (err) { if (onAclError) onAclError(err); }
  }
  return file;
}
const lockedDown = new Set();
let onAclError = null;
const setAclErrorLog = (fn) => { onAclError = fn; };

// The pinned host keys as a known_hosts text (OpenSSH writes a port other than 22 as [host]:port).
function knownHostsText(ed) {
  const host = ed.server.port === 22 ? ed.server.host : `[${ed.server.host}]:${ed.server.port}`;
  return ed.server.hostKeys.map((k) => `${host} ${k}\n`).join('');
}

// knownHostsText as userData\gate_known_hosts, rewritten when it differs. -> its path (UserKnownHostsFile).
function knownHostsFile(ed, dir) {
  if (ed.edition !== 'internal') throw new Error('not an internal build');
  const file = path.join(dir, 'gate_known_hosts');
  const text = knownHostsText(ed);
  let same = false;
  try { same = fs.readFileSync(file, 'utf8') === text; } catch { /* missing */ }
  if (!same) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file + '.tmp', text);
    fs.renameSync(file + '.tmp', file);
  }
  return file;
}

module.exports = { MAX_BYTES, EXTERNAL, normalize, parse, load, publicInfo, gateKeyFile, setAclErrorLog, knownHostsText, knownHostsFile };
