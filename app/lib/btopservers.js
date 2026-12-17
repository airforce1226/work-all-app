// 모니터 (the Android app as a desk monitor) on the PC's other registered servers. The phone talks to the work server
// itself (lib/mobile-server.js), not to the PC, so a btop on another server runs from the work server: ssh from its
// account with a key of its own, ~/.ssh/work-all-monitor, which each server's authorized_keys lets run btop only
// (restrict,pty,command=btop). The PC keeps the list on the work server in ~/.work-all/btop-servers.json:
// [{ id, name, host, port, user, key }], never a password or a key file of the PC; key: the key is on that server
// and the work server reached it with it (설정 > 서버, 폰 모니터 키 등록). Saved SSH sessions are not offered.
'use strict';

const path = require('node:path');
const remote = require('./remote');

const FILE = '.work-all/btop-servers.json';
const KEY = '.ssh/work-all-monitor';
const MAX = 50;
const idOk = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(s);
const PUB_RE = /^ssh-ed25519 [A-Za-z0-9+/]+={0,3}$/;

// One entry as stored, or null: a name of one line, a safe host and account, a port in range.
function cleanEntry(x) {
  if (!x || typeof x !== 'object' || !idOk(x.id) || x.id === 'main') return null;
  const name = String(x.name == null ? '' : x.name).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60);
  const host = String(x.host || '').trim();
  const user = String(x.user || '').trim();
  const port = Number(x.port || 22);
  if (!name || !remote.isSafeHost(host) || !remote.isSafeName(user) || user.startsWith('-')) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { id: x.id, name, host, port, user, key: x.key === true };
}

function clean(list) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    const e = cleanEntry(x);
    if (e && !out.some((o) => o.id === e.id)) out.push(e);
    if (out.length >= MAX) break;
  }
  return out;
}

// The file's text -> its entries; anything that is not a list of good entries reads as none.
function parse(text) {
  try { return clean(JSON.parse(String(text || '').trim() || '[]')); } catch { return []; }
}

const sameTarget = (a, b) => a.host === b.host && a.port === b.port && a.user === b.user;

// The list for the work server from the PC's registered servers (lib/registry.js resolve: main and a local one are not
// offered here, the phone has main already). key stays only while the server's address, port and account are the same.
function fromRegistry(servers, previous) {
  const before = clean(previous);
  return clean((Array.isArray(servers) ? servers : []).filter((s) => s && !s.builtIn && s.id !== 'main' && !s.local)
    .map((s) => {
      const e = cleanEntry({ ...s, key: false });
      const old = e && before.find((p) => p.id === e.id);
      return e && { ...e, key: !!(old && old.key && sameTarget(old, e)) };
    }));
}

const sameList = (a, b) => JSON.stringify(clean(a)) === JSON.stringify(clean(b));

// Remote scripts (sh, on the work server). The list goes base64-encoded, so no name reaches the shell as text.
const readScript = () => `cat ~/${FILE} 2>/dev/null; true\n`;
function writeScript(list) {
  const b64 = Buffer.from(JSON.stringify(clean(list), null, 1) + '\n', 'utf8').toString('base64');
  return `(umask 077; mkdir -p ~/.work-all && t=~/${FILE}.$$ && printf '%s' '${b64}' | base64 -d > "$t" && mv -f "$t" ~/${FILE} && echo WA_OK)\n`;
}

// The work server's monitor key, made on first use (ed25519, no passphrase: the mobile service uses it unattended).
// A key whose .pub went missing gets it back from the key.
const keyScript = () => `(umask 077; mkdir -p ~/.ssh && { [ -f ~/${KEY} ] || ssh-keygen -q -t ed25519 -N '' -C work-all-monitor -f ~/${KEY} </dev/null >/dev/null; } && { [ -f ~/${KEY}.pub ] || ssh-keygen -y -f ~/${KEY} > ~/${KEY}.pub; } && echo WA_PUB && cat ~/${KEY}.pub)\n`;
// keyScript's output -> 'ssh-ed25519 AAAA…' (the comment dropped); throws when there is no key.
function parsePub(out) {
  const lines = String(out || '').split('\n');
  const at = lines.indexOf('WA_PUB');
  const pub = at < 0 ? '' : String(lines[at + 1] || '').trim().split(/\s+/).slice(0, 2).join(' ');
  if (!PUB_RE.test(pub)) throw new Error('작업 서버에 모니터 키를 만들지 못했습니다');
  return pub;
}

// The authorized_keys line for a server: this key may only open btop, in a pty, with no forwarding of any kind.
function authorizedLine(pub) {
  if (!PUB_RE.test(pub)) throw new Error('bad key');
  return `restrict,pty,command="${remote.btopCommand()}" ${pub} work-all-monitor`;
}

// Run on the registered server (over the PC's own ssh to it): adds the line unless that exact line is there already,
// on a line of its own even when the file does not end with a newline.
function installScript(pub) {
  const b64 = Buffer.from(authorizedLine(pub), 'utf8').toString('base64');
  return `(umask 077; mkdir -p ~/.ssh && f=~/.ssh/authorized_keys && touch "$f" && l=$(printf '%s' '${b64}' | base64 -d) && [ -n "$l" ] && `
    + `{ grep -qxF -- "$l" "$f" || { if [ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ]; then echo >> "$f"; fi; printf '%s\\n' "$l" >> "$f"; }; } && echo WA_OK)\n`;
}

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
// Run on the work server: does its key reach that server? ssh's own failures (no route, refused, key not taken) end with
// 255, and 126/127 is the server without btop; anything else means btop started there (without a terminal it just ends,
// or runs until the timeout).
function reachScript(srv) {
  const e = cleanEntry(srv);
  if (!e) throw new Error('서버 정보가 올바르지 않습니다');
  const args = ['-T', '-p', String(e.port), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'IdentitiesOnly=yes'].map(q).join(' ');
  return `out=$(timeout 20 ssh ${args} -i "$HOME/${KEY}" ${q(`${e.user}@${e.host}`)} </dev/null 2>&1 >/dev/null); echo "WA_RC=$?"; printf '%s\\n' "$out" | tail -n 1\n`;
}
// reachScript's output -> { ok, detail }
function parseReach(out) {
  const lines = String(out || '').split('\n');
  const at = lines.findIndex((l) => l.startsWith('WA_RC='));
  if (at < 0) return { ok: false, detail: '확인하지 못했습니다' };
  const rc = Number(lines[at].slice(6));
  if (rc === 126 || rc === 127) return { ok: false, detail: '그 서버에 btop이 없습니다' };
  return { ok: rc !== 255, detail: String(lines[at + 1] || '').trim().slice(0, 200) };
}

// The mobile service's side (lib/mobile-server.js): the servers offered and the btop pty on one. home: the account's
// home; mainName: what the phone calls the work server; spawn: node-pty's.
function mobileBtop({ home, mainName, spawn, read }) {
  const list = () => {
    try { return parse(read(path.join(home, FILE))); } catch { return []; }
  };
  return {
    servers: () => [{ id: 'main', name: mainName },
      ...list().map((s) => ({ id: s.id, name: s.key ? s.name : `${s.name} · PC에서 키 등록 필요` }))],
    btop({ cols, rows, server = 'main' }) {
      const opts = { name: 'xterm-256color', cols, rows, cwd: home };
      if (server === 'main') return spawn('/bin/sh', ['-c', remote.btopCommand()], opts);
      const srv = list().find((s) => s.id === server);
      if (!srv) throw new Error('그 서버를 찾지 못했습니다. 모니터 설정에서 다시 골라 주세요');
      if (!srv.key) throw new Error(`${srv.name}: PC의 설정 > 서버에서 '폰 모니터 키 등록'을 먼저 눌러 주세요`);
      const args = remote.sshArgs({ ssh: { host: srv.host, port: srv.port, user: srv.user, identityFile: path.join(home, KEY) } }, { tty: true });
      args.splice(args.length - 1, 0, '-o', 'BatchMode=yes');
      return spawn('ssh', [...args, remote.btopCommand()], opts);
    },
  };
}

module.exports = { FILE, KEY, parse, clean, sameTarget, fromRegistry, sameList, readScript, writeScript, keyScript, parsePub, authorizedLine,
  installScript, reachScript, parseReach, mobileBtop };
