// Where this PC keeps the work server's address and host keys: userData/site-server.json
// { "host": "...", "port": 22, "hostKeys": ["ssh-ed25519 AAAA..."] }. The checks are edition.js's.
'use strict';
const fs = require('fs');
const path = require('path');
const { HOST_RE, HOSTKEY_RE } = require('./edition');

const FILE = 'site-server.json';

function normalize(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('site-server: not an object');
  const host = String(raw.host || '');
  if (!HOST_RE.test(host) || host.startsWith('-')) throw new Error('site-server: host is not a host name');
  const port = raw.port == null ? 22 : Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('site-server: port is out of range');
  const keys = raw.hostKeys;
  if (!Array.isArray(keys) || !keys.length || keys.length > 5 || keys.some((k) => typeof k !== 'string' || !HOSTKEY_RE.test(k.trim()))) {
    throw new Error('site-server: hostKeys must list 1-5 host keys');
  }
  return { host, port, hostKeys: keys.map((k) => k.trim()) };
}

function load(dir) {
  try { return normalize(JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8').replace(/^﻿/, ''))); } catch { return null; }
}

function save(dir, info) {
  const clean = normalize(info);
  const file = path.join(dir, FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp';
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
}

// The last SSO verdict for this PC: userData/site-route.json {"route":"local"|"server"}, overwritten by each SSO
// login. It outlives 처음 설정으로 돌아가기, so a PC sent to local mode still offers 내 PC에서 쓰기.
const ROUTE_FILE = 'site-route.json';
const ROUTES = ['local', 'server'];

function loadRoute(dir) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, ROUTE_FILE), 'utf8').replace(/^\uFEFF/, ''));
    return v && ROUTES.includes(v.route) ? v.route : '';
  } catch { return ''; }
}

function saveRoute(dir, route) {
  if (!ROUTES.includes(route)) throw new Error('site-route: route must be local or server');
  const file = path.join(dir, ROUTE_FILE);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify({ route }) + '\n');
  fs.renameSync(file + '.tmp', file);
}

function knownHostsText(info) {
  const host = info.port === 22 ? info.host : `[${info.host}]:${info.port}`;
  return info.hostKeys.map((k) => `${host} ${k}\n`).join('');
}

function knownHostsFile(info, dir) {
  const file = path.join(dir, 'site_known_hosts');
  const text = knownHostsText(info);
  let same = false;
  try { same = fs.readFileSync(file, 'utf8') === text; } catch { /* missing */ }
  if (!same) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file + '.tmp', text);
    fs.renameSync(file + '.tmp', file);
  }
  return file;
}

// Builds before 2026-12-15 carried the work server themselves and pinned its host keys in
// userData/gate_known_hosts ("host key" or "[host]:port key" lines, rewritten at each connection). Builds since
// then know the server only from site-server.json, which an SSO login writes; a PC that came from such a build
// without logging in again had none. -> the site server for the first saved profile whose host:port has
// lines there, or null. Only lines this app wrote: no hashed names, no host lists.
const GATE_HOSTS = 'gate_known_hosts';
function fromGateHosts(dir, profiles) {
  let text;
  try { text = fs.readFileSync(path.join(dir, GATE_HOSTS), 'utf8'); } catch { return null; }
  const lines = text.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((f) => f.length === 3);
  for (const p of profiles || []) {
    const host = p && p.ssh && String(p.ssh.host || '');
    if (!host) continue;
    const port = Number(p.ssh.port) || 22;
    const name = port === 22 ? host : `[${host}]:${port}`;
    const hostKeys = [...new Set(lines.filter((f) => f[0] === name).map((f) => `${f[1]} ${f[2]}`))];
    if (!hostKeys.length) continue;
    try { return normalize({ host, port, hostKeys }); } catch { /* not a usable host or key */ }
  }
  return null;
}

// Forget the work server (a PC the SSO login sent to local mode): site-server.json, site_known_hosts and an
// older build's gate_known_hosts go (fromGateHosts must not bring it back), site-route.json stays. Missing
// files are fine.
function clear(dir) {
  for (const f of [FILE, 'site_known_hosts', GATE_HOSTS]) fs.rmSync(path.join(dir, f), { force: true });
}

module.exports = { FILE, ROUTE_FILE, normalize, load, save, clear, fromGateHosts, loadRoute, saveRoute, knownHostsText, knownHostsFile };
