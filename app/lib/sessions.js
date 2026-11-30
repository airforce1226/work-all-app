// Saved ssh sessions (userData\sessions.json), like MobaXterm's "User sessions": any server and account,
// kept per PC. Each opens a terminal tab of its own over the PC's ssh. A password, when one is kept, is
// stored DPAPI-encrypted by main.js and never reaches the page; it is typed once into ssh's login prompt.
'use strict';
const os = require('os');
const path = require('path');
const remote = require('./remote');

const idOk = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(s);
// Folder path like MobaXterm's sub folders: names joined by '/', no empty parts.
const cleanFolder = (s) => String(s || '').split(/[\\/]+/).map((x) => x.trim()).filter(Boolean).join('/').slice(0, 120);

// The profile shape lib/remote.sshArgs wants.
const sessionProfile = (s) => ({ name: s.name, ssh: { host: s.host, port: s.port, user: s.user, identityFile: s.identityFile || '' }, paths: {} });

// Checks what the edit form sends; throws with a message the page can show. The password is not part
// of a session here (main.js keeps it apart).
function validate(input) {
  const s = input || {};
  if (s.kind === 'rdp') return require('./rdp').validate(s); // a Windows remote desktop session (lib/rdp.js)
  const out = { id: String(s.id || ''), name: String(s.name || '').trim().slice(0, 80), folder: cleanFolder(s.folder),
    host: String(s.host || '').trim(), port: Number(s.port) || 22, user: String(s.user || '').trim(), identityFile: String(s.identityFile || '').trim() };
  if (!idOk(out.id)) throw new Error('세션 id가 올바르지 않습니다');
  if (!out.name) out.name = out.user && out.host ? `${out.host} (${out.user})` : out.host;
  if (!out.name) throw new Error('서버 주소를 입력하세요');
  try { remote.sshArgs(sessionProfile(out), { tty: true }); } catch (err) { throw new Error(`${out.name}: ${err.message}`); }
  return out;
}

// What the page sees: no password, only whether one is kept.
function toPublic(s) {
  const { password, ...rest } = s;
  return { ...rest, hasPassword: !!password };
}

// Sessions ordered for the sidebar: by folder, then the order dragged in the sidebar (reorder), then name
// (numbers in names compare as numbers). A session never placed by a drag comes after the placed ones.
function sorted(list) {
  const cmp = (a, b) => a.localeCompare(b, 'ko', { numeric: true });
  const at = (s) => (Number.isInteger(s.order) ? s.order : Infinity);
  return [...list].sort((a, b) => cmp(a.folder || '', b.folder || '') || (at(a) - at(b) || 0) || cmp(a.name, b.name));
}

// The sessions with ids placed in that order (a drag in the sidebar sends the whole folder's ids). Sessions of
// the same folder left out (the page's list was older) follow in their current order, so no two share a place.
// folder (a string): the folder the ids are in now, for a session dragged in from another folder.
function reorder(list, ids, folder) {
  if (!Array.isArray(ids) || ids.length > 5000 || !ids.every((id) => typeof id === 'string') || new Set(ids).size !== ids.length) {
    throw new Error('세션 순서가 올바르지 않습니다');
  }
  if (typeof folder === 'string') {
    const f = cleanFolder(folder);
    const set = new Set(ids);
    list = list.map((s) => (set.has(s.id) && (s.folder || '') !== f ? { ...s, folder: f } : s));
  }
  const at = new Map(ids.map((id, i) => [id, i]));
  const folders = new Set(list.filter((s) => at.has(s.id)).map((s) => s.folder || ''));
  for (const s of sorted(list)) if (folders.has(s.folder || '') && !at.has(s.id)) at.set(s.id, at.size);
  return list.map((s) => (at.has(s.id) ? { ...s, order: at.get(s.id) } : s));
}

// Folders made in the sidebar, kept while empty too: [{ kind: 'ssh' | 'rdp', path }] beside the sessions in
// sessions.json. A folder shows in its kind's tab; one that holds sessions shows anyway.
const kindOf = (s) => (s && s.kind === 'rdp' ? 'rdp' : 'ssh');
const KINDS = ['ssh', 'rdp'];
function cleanFolders(folders) {
  const out = [];
  for (const f of Array.isArray(folders) ? folders.slice(0, 2000) : []) {
    const path = cleanFolder(f && f.path);
    if (f && KINDS.includes(f.kind) && path && !out.some((x) => x.kind === f.kind && x.path === path)) out.push({ kind: f.kind, path });
  }
  return out;
}
const isUnder = (f, path) => f === path || f.startsWith(path + '/');
const parentOf = (path) => path.split('/').slice(0, -1).join('/');

// A folder change from the sidebar -> { list, folders }. op.kind: the tab's kind; only its sessions and folders
// change. Throws with a message the page can show.
// - add { path }: a new (empty) folder.
// - move { from, to }: the folder and what is under it get the path to (a rename is a move beside it); a
//   folder of that path already there is merged. Not into itself.
// - delete { from }: the folder goes; what was in it moves one level up (sessions are never deleted here).
// - sessions { ids, to }: those sessions go into folder to ('' is the top), last there.
function folderOp(list, folders, op) {
  const o = op || {};
  if (!KINDS.includes(o.kind)) throw new Error('폴더 종류가 올바르지 않습니다');
  let fs = cleanFolders(folders);
  const mine = (s) => kindOf(s) === o.kind;
  const ensure = (path) => { if (path && !fs.some((x) => x.kind === o.kind && x.path === path)) fs.push({ kind: o.kind, path }); };
  // keep(folder): whether a session of that folder keeps its dragged order (its folder moved as a whole), else it
  // goes last in its new folder. A path over cleanFolder's length is refused rather than cut.
  const relocate = (map, keep) => {
    const long = [...list.filter((s) => mine(s) && s.folder).map((s) => s.folder), ...fs.filter((x) => x.kind === o.kind).map((x) => x.path)]
      .map(map).find((f) => f.length > 120);
    if (long) throw new Error('폴더 경로가 너무 깁니다 (120자까지)');
    list = list.map((s) => {
      if (!mine(s) || !s.folder) return s;
      const f = map(s.folder);
      if (f === s.folder) return s;
      if (keep(s.folder)) return { ...s, folder: f };
      const { order, ...rest } = s;
      return { ...rest, folder: f };
    });
    fs = cleanFolders(fs.map((x) => (x.kind === o.kind ? { kind: x.kind, path: map(x.path) } : x)));
  };
  if (o.op === 'add') {
    const path = cleanFolder(o.path);
    if (!path) throw new Error('폴더 이름을 입력하세요');
    ensure(path);
  } else if (o.op === 'move') {
    const from = cleanFolder(o.from);
    const to = cleanFolder(o.to);
    if (!from || !to) throw new Error('폴더 이름을 입력하세요');
    if (to !== from && isUnder(to, from)) throw new Error('폴더를 자기 안으로 옮길 수 없습니다');
    if (to !== from) relocate((f) => (isUnder(f, from) ? to + f.slice(from.length) : f), () => true);
    ensure(to);
  } else if (o.op === 'delete') {
    const from = cleanFolder(o.from);
    if (!from) throw new Error('폴더가 올바르지 않습니다');
    const up = parentOf(from);
    // Its own sessions go last in the folder above; its sub folders move up whole, in their order.
    relocate((f) => (isUnder(f, from) ? [up, f.slice(from.length + 1)].filter(Boolean).join('/') : f), (f) => f !== from);
  } else if (o.op === 'sessions') {
    if (!Array.isArray(o.ids) || o.ids.length > 5000) throw new Error('세션이 올바르지 않습니다');
    const ids = new Set(o.ids.map(String));
    const to = cleanFolder(o.to);
    list = list.map((s) => {
      if (!ids.has(s.id) || !mine(s) || (s.folder || '') === to) return s;
      const { order, ...rest } = s;
      return { ...rest, folder: to };
    });
    ensure(to);
  } else throw new Error('알 수 없는 폴더 작업입니다');
  return { list, folders: fs };
}

// Text of a MobaXterm.ini: UTF-8 when it decodes as such, else the Korean ANSI code page.
function decodeIni(buf) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, ''); } catch { return new TextDecoder('euc-kr').decode(buf); }
}

// A MobaXterm private key path on this PC, or '' when OpenSSH cannot use it (PuTTY .ppk, unknown macro).
function mobaKey(v) {
  let f = String(v || '').trim();
  if (!f) return '';
  f = f.replace(/_ProfileDir_/g, os.homedir()).replace(/_CurrentDrive_/g, 'C:');
  if (/\.ppk$/i.test(f) || /_[A-Za-z]+_/.test(f)) return '';
  return path.normalize(f);
}

// SSH bookmarks of a MobaXterm.ini: [Bookmarks], [Bookmarks_1]... hold `SubRep=<folder>` and one
// `<name>=#109#0%host%port%user%...` line per ssh session (109 is ssh; RDP, VNC etc. are skipped).
// -> { sessions: [{ name, folder, host, port, user, identityFile }], skipped: [names] }
function parseMobaIni(text) {
  const sessions = [];
  const skipped = [];
  let inBookmarks = false;
  let folder = '';
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) { inBookmarks = /^Bookmarks(_\d+)?$/i.test(sec[1]); folder = ''; continue; }
    if (!inBookmarks || !line.includes('=')) continue;
    const eq = line.indexOf('=');
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1);
    if (key === 'SubRep') { folder = cleanFolder(value); continue; }
    if (key === 'ImgNum' || !value.startsWith('#')) continue;
    const parts = value.split('#');
    if (parts[1] !== '109') continue;
    const f = String(parts[2] || '').split('%');
    const s = { name: key.slice(0, 80) || `${(f[1] || '').trim()} (${(f[3] || '').trim()})`, folder, host: (f[1] || '').trim(), port: Number(f[2]) || 22, user: (f[3] || '').trim(), identityFile: mobaKey(f[14]) };
    try { remote.sshArgs(sessionProfile(s), { tty: true }); } catch { skipped.push(key); continue; }
    sessions.push(s);
  }
  return { sessions, skipped };
}

// An ssh session (the rest are kind 'rdp': lib/rdp.js).
const isSsh = (s) => !!s && s.kind !== 'rdp';

// Same session already saved: same address, port and account.
const sameTarget = (a, b) => a.host.toLowerCase() === b.host.toLowerCase() && Number(a.port) === Number(b.port) && a.user === b.user;

// Terminal output as plain lines: Windows ConPTY repaints with escape sequences, ending a prompt with
// e.g. ESC[?25h and starting lines with a cursor move instead of CR LF. A cursor move becomes a line break.
function plainText(text) {
  return String(text)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')     // OSC (window title)
    .replace(/\x1b\[\d*(?:;1)?[Hf]/g, '\n')                  // cursor to column 1: a new line
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')                // other CSI
    .replace(/\x1b[()][0-9A-Za-z]|\x1b[=>78]/g, '');
}

// The last line of the output so far asks for the login password (OpenSSH "user@host's password:",
// keyboard-interactive "(user@host) Password:" or a bare "Password:"). Not sudo's prompt. With `target`
// ({ user, host }), a prompt naming another account or host (a ProxyJump host in ~/.ssh/config) is not it.
function isPasswordPrompt(text, target) {
  const last = plainText(text).split(/[\r\n]/).pop().trimEnd();
  if (!/password:$/i.test(last) || /\[sudo\]/i.test(last)) return false;
  const named = /([^\s@()]+)@([^\s@()']+)(?:'s|\))\s*password:$/i.exec(last);
  if (!named || !target) return true;
  return named[1] === target.user && named[2].toLowerCase() === String(target.host).toLowerCase();
}

// An ssh output handler that types `password` into the first login prompt (of `target`, see isPasswordPrompt)
// of the first `ms`, once: a second
// prompt means it was wrong, and a later one (sudo, su) is not ssh's. typer.stop() ends it early (main.js
// calls it on the user's first key: by then they are answering prompts themselves).
function passwordTyper(password, write, target, ms = 30000) {
  let pw = password || null;
  let seen = '';
  const until = Date.now() + ms;
  const typer = (d) => {
    if (pw == null) return;
    if (Date.now() > until) { pw = null; return; }
    seen = (seen + d).slice(-300);
    if (isPasswordPrompt(seen, target)) { const p = pw; pw = null; write(p + '\r'); }
  };
  typer.stop = () => { pw = null; };
  return typer;
}

// The btop window's server list: the registered servers, then the saved sessions (id ssh:<session id>) other
// than ones reaching the same account on the same server. Names only: this goes to the page.
function btopChoices(servers, sessions) {
  const extra = sorted(sessions.filter(isSsh)).filter((x) => !servers.some((srv) => sameTarget(srv, x)));
  return [...servers.map((srv) => ({ id: srv.id, name: srv.name })),
    ...extra.map((x) => ({ id: `ssh:${x.id}`, name: x.folder ? `${x.folder}/${x.name}` : x.name }))];
}
const btopSessionId = (id) => (String(id).startsWith('ssh:') ? String(id).slice(4) : null);

module.exports = { cleanFolders, folderOp, isSsh, btopChoices, btopSessionId, sessionProfile, validate, toPublic, sorted, reorder, decodeIni, parseMobaIni, sameTarget, isPasswordPrompt, passwordTyper, plainText, cleanFolder };
