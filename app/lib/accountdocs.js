// The PC's side of the account data (lib/accountsync.js): which of its files in userData are account files and
// their text in the server's form. Fields that belong to this PC stay here: a server's or a session's key file
// path, a session's stored password (DPAPI, opens on this PC only) and whether it was refused. Writing the
// server's form back puts this PC's own values in again, by id (a password only while the session still points at
// the same server and account).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const A = require('./accountsync');

const KEY_RE = /^[A-Za-z0-9._-]{1,100}$/;
const keyOk = (k) => KEY_RE.test(k) && !/^\.+$/.test(k);

// A session's fields of this PC only.
const SESSION_LOCAL = ['password', 'passwordRefused', 'identityFile'];
const sameTarget = (a, b) => !!a && !!b && (a.kind || '') === (b.kind || '') && typeof a.host === 'string' && typeof b.host === 'string'
  && require('./sessions').sameTarget(a, b);
const BACKUPS = 5;

// dir: userData. A JSON file that does not parse is not offered or overwritten (read throws: the sync leaves it).
function accountDocs(dir, { settings } = {}) {
  const file = (name) => path.join(dir, ...name.split('/'));
  const readText = (name) => { try { return fs.readFileSync(file(name), 'utf8'); } catch (err) { if (err.code === 'ENOENT') return null; throw err; } };
  const readJson = (name) => {
    const t = readText(name);
    if (t == null) return null;
    try { return JSON.parse(t); } catch { throw new Error(`${name}: not JSON`); }
  };
  const writeText = (name, text) => {
    const f = file(name);
    if (text == null) { fs.rmSync(f, { force: true }); return; }
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f + '.tmp', text);
    fs.renameSync(f + '.tmp', f);
  };
  const listDir = (sub, ext) => {
    try {
      return fs.readdirSync(path.join(dir, sub)).filter((f) => f.endsWith(ext) && keyOk(f.slice(0, -ext.length))).map((f) => `${sub}/${f}`);
    } catch { return []; }
  };
  const without = (x, keys) => { const c = { ...x }; for (const k of keys) delete c[k]; return c; };

  const kinds = {
    note: {
      read: (name) => readText(name),
      write: (name, text) => writeText(name, text),
    },
    todos: {
      read: (name) => { const v = readJson(name); return v == null ? null : A.toJson(Array.isArray(v) ? v : []); },
      write: (name, text) => writeText(name, text == null ? null : JSON.stringify(A.parseJson(text) || [], null, 1)),
    },
    registry: {
      read: (name) => {
        const v = readJson(name);
        if (v == null) return null;
        return A.toJson({ servers: (Array.isArray(v.servers) ? v.servers : []).map((s) => without(s, ['identityFile'])),
          agents: Array.isArray(v.agents) ? v.agents : [], removedDefaults: Array.isArray(v.removedDefaults) ? v.removedDefaults : [] });
      },
      write: (name, text) => {
        if (text == null) { writeText(name, null); return; }
        let mine = null;
        try { mine = readJson(name); } catch { /* replaced */ }
        const keys = new Map(((mine && mine.servers) || []).map((s) => [s.id, s.identityFile || '']));
        const v = A.parseJson(text) || {};
        const servers = (Array.isArray(v.servers) ? v.servers : []).map((s) => ({ ...s, identityFile: keys.get(s.id) || '' }));
        writeText(name, JSON.stringify({ ...v, servers }, null, 2));
      },
    },
    sessions: {
      read: (name) => {
        const v = readJson(name);
        if (v == null) return null;
        return A.toJson({ sessions: (Array.isArray(v.sessions) ? v.sessions : []).map((s) => without(s, SESSION_LOCAL)),
          folders: Array.isArray(v.folders) ? v.folders : [] });
      },
      write: (name, text) => {
        if (text == null) { writeText(name, null); return; }
        let mine = null;
        try { mine = readJson(name); } catch { /* replaced */ }
        const before = new Map(((mine && mine.sessions) || []).map((s) => [s.id, s]));
        const v = A.parseJson(text) || {};
        const sessions = (Array.isArray(v.sessions) ? v.sessions : []).map((s) => {
          const p = before.get(s.id);
          const out = without(s, SESSION_LOCAL);
          if (p && p.identityFile) out.identityFile = p.identityFile;
          if (p && p.password && sameTarget(p, s)) { out.password = p.password; if (p.passwordRefused) out.passwordRefused = true; }
          return out;
        });
        writeText(name, JSON.stringify({ sessions, folders: Array.isArray(v.folders) ? v.folders : [] }, null, 2));
      },
    },
    // The everyday settings (settings: { read() -> object or null, write(object) }, main.js: they live in config.json).
    settings: {
      read: () => { const v = settings ? settings.read() : null; return v == null ? null : A.toJson(v); },
      write: (name, text) => { if (settings && text != null) settings.write(A.parseJson(text) || {}); },
    },
  };
  const kindOf = (name) => {
    if (!A.nameOk(name)) return null;
    if (name.startsWith('notes/')) return kinds.note;
    if (name.startsWith('todos/')) return kinds.todos;
    if (name === 'registry.json') return kinds.registry;
    if (name === 'sessions.json') return kinds.sessions;
    if (name === 'settings.json') return settings && settings.read() != null ? kinds.settings : null; // none while not loaded: never a delete
    return null;
  };
  // A copy of this PC's account files (userData/account-backup/<time>-<account>/), the newest BACKUPS kept: made
  // before a switch of accounts replaces them with the other account's.
  const backup = (label) => {
    const root = path.join(dir, 'account-backup');
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const to = path.join(root, `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${String(d.getMilliseconds()).padStart(3, '0')}-${String(label).replace(/[^A-Za-z0-9._@-]/g, '_').slice(0, 80)}`);
    fs.mkdirSync(to, { recursive: true });
    for (const n of ['notes', 'todos', 'registry.json', 'sessions.json']) {
      if (fs.existsSync(path.join(dir, n))) fs.cpSync(path.join(dir, n), path.join(to, n), { recursive: true, force: false, errorOnExist: true });
    }
    const all = fs.readdirSync(root).sort();
    for (const old of all.slice(0, Math.max(0, all.length - BACKUPS))) fs.rmSync(path.join(root, old), { recursive: true, force: true });
    return to;
  };
  return {
    backup,
    has: (name) => !!kindOf(name),
    list: () => [...listDir('notes', '.md'), ...listDir('todos', '.json'),
      ...['registry.json', 'sessions.json'].filter((n) => fs.existsSync(file(n))), ...(kindOf('settings.json') ? ['settings.json'] : [])],
    read: (name) => { const k = kindOf(name); return k ? k.read(name) : null; },
    write: (name, text) => { const k = kindOf(name); if (k) k.write(name, text); },
  };
}

module.exports = { accountDocs, SESSION_LOCAL, keyOk };
