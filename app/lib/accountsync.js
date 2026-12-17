// A person's work-all data kept with their work server account, so every PC that connects to it shows the same
// notes, to-do lists, registered servers and agents, saved sessions and everyday settings. The work server keeps
// them in ~/.work-all/account (one file each, the names in NAME_RE); each PC keeps its own files as before, as a
// copy it works from while the server cannot be reached, and remembers per account the server text it last agreed
// on (the base). A sync compares the three: a side that moved from the base wins, both moved -> merged by kind
// (merge): lists item by item (the later change, by each item's m stamp, when both changed one item), objects key
// by key, a note line by line (a part both changed: the server's lines, then this PC's between marked lines). Writes are compare-and-swap on
// the file's sha256 under a lock, so two PCs saving at once cannot drop each other's change.
// Fields that belong to one PC (a key file path, a stored password) never go to the server: the PC's adapter
// (docs in AccountSync) leaves them out when it reads and puts its own back when it writes.
'use strict';

const crypto = require('node:crypto');

const DIR = '.work-all/account';
const KEY = '[A-Za-z0-9._-]{1,100}';
const NAME_RE = new RegExp(`^(notes/${KEY}\\.md|todos/${KEY}\\.json|registry\\.json|sessions\\.json|settings\\.json)$`);
const nameOk = (n) => typeof n === 'string' && NAME_RE.test(n) && !/\/\.+\.(md|json)$/.test(n);
const MAX_BYTES = 2 * 1024 * 1024; // a file larger than this (in bytes) is not synced (a pasted log in a note)
const tooBig = (t) => t != null && Buffer.byteLength(String(t), 'utf8') > MAX_BYTES;

const sha = (text) => crypto.createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex');

// --- remote scripts (sh on the work server, through the control channel) -------------------------------------
// Every name is checked by nameOk before it reaches a script, so it needs no quoting beyond the single quotes.

// -> lines 'WA_SHA <sha> <name>' for each account file, between WA_LIST and WA_LIST_END; WA_LIST_NONE when the
// folder is not there, WA_LIST_FAIL when it could not be read (then nothing may be taken as deleted).
const listScript = () => `echo WA_LIST; if [ -d ~/${DIR} ]; then wa_l=$(cd ~/${DIR} && find . -type f \\( -name '*.md' -o -name '*.json' \\) ! -name '*.tmp.*' -exec sha256sum {} +) || echo WA_LIST_FAIL; printf '%s\\n' "$wa_l" | sed -n 's#^\\([0-9a-f]\\{64\\}\\)  \\./#WA_SHA \\1 #p'; else echo WA_LIST_NONE; fi; echo WA_LIST_END\n`;

// listScript's output -> { files: Map name -> sha (names not ours left out), none: no folder on the server }.
function parseList(out) {
  const lines = String(out || '').split('\n');
  const start = lines.indexOf('WA_LIST');
  const end = lines.indexOf('WA_LIST_END');
  if (start < 0 || end < start || lines.includes('WA_LIST_FAIL')) throw new Error('작업 서버의 계정 데이터 목록을 읽지 못했습니다');
  const files = new Map();
  for (const l of lines.slice(start + 1, end)) {
    const m = /^WA_SHA ([0-9a-f]{64}) (.+)$/.exec(l);
    if (m && nameOk(m[2])) files.set(m[2], m[1]);
  }
  return { files, none: lines.includes('WA_LIST_NONE') };
}

// -> 'WA_FILE <name>' and the content in base64 on the next line, or 'WA_GONE <name>'.
function readScript(names) {
  const list = names.filter(nameOk);
  if (!list.length) return 'echo WA_READ_END\n';
  return `(cd ~/${DIR} 2>/dev/null || { echo WA_READ_FAIL; exit 0; }; for f in ${list.map((n) => `'${n}'`).join(' ')}; do if [ -f "$f" ]; then printf 'WA_FILE %s\\n' "$f"; base64 -w0 < "$f"; echo; else printf 'WA_GONE %s\\n' "$f"; fi; done); echo WA_READ_END\n`;
}

// readScript's output -> Map name -> { text, sha (of the bytes as stored), utf8 (the bytes are UTF-8 text) } or
// null (the file is gone).
function parseRead(out) {
  const lines = String(out || '').split('\n');
  if (!lines.includes('WA_READ_END') || lines.includes('WA_READ_FAIL')) throw new Error('작업 서버의 계정 데이터를 읽지 못했습니다');
  const map = new Map();
  for (let i = 0; i < lines.length; i++) {
    let m = /^WA_FILE (.+)$/.exec(lines[i]);
    if (m && nameOk(m[1])) {
      const bytes = Buffer.from(lines[i + 1] || '', 'base64');
      const text = bytes.toString('utf8');
      map.set(m[1], { text, sha: crypto.createHash('sha256').update(bytes).digest('hex'), utf8: Buffer.from(text, 'utf8').equals(bytes) });
      i++;
      continue;
    }
    m = /^WA_GONE (.+)$/.exec(lines[i]);
    if (m && nameOk(m[1])) map.set(m[1], null);
  }
  return map;
}

// Writes (text) or removes (null) one file if it still has the sha the PC expects (expect: null = no file).
// -> WA_OK, or WA_CONFLICT when another PC changed it meanwhile. The lock (flock, where the server has it) keeps
// the check and the rename of two PCs from interleaving.
function writeScript(name, text, expect) {
  if (!nameOk(name)) throw new Error('bad account file name');
  const exp = expect || 'none';
  if (!/^([0-9a-f]{64}|none)$/.test(exp)) throw new Error('bad sha');
  // A lock not taken in 10 s reads as another PC's write (the caller lists again).
  const lock = `if command -v flock >/dev/null 2>&1; then exec 9>.lock && flock -w 10 9 || { echo WA_CONFLICT; exit 0; }; fi`;
  const head = `(umask 077; { mkdir -p ~/${DIR}/notes ~/${DIR}/todos && cd ~/${DIR}; } || { echo WA_FAIL; exit 0; }; ${lock}; f='${name}'; `
    + `if [ -f "$f" ]; then cur=$(sha256sum < "$f" | cut -c1-64); else cur=none; fi; `
    + `if [ "$cur" != '${exp}' ]; then echo WA_CONFLICT; `;
  if (text == null) return `${head}else rm -f "$f" && echo WA_OK; fi)\n`;
  const b64 = (Buffer.from(String(text), 'utf8').toString('base64').match(/.{1,76}/g) || []).join('\n');
  return `${head}else t="$f.tmp.$$"; base64 -d > "$t" <<'WA_B64' && mv -f "$t" "$f" && echo WA_OK\n${b64}\nWA_B64\nfi)\n`;
}
function parseWrite(out) {
  const s = String(out || '');
  if (/^WA_CONFLICT$/m.test(s)) return 'conflict';
  if (/^WA_OK$/m.test(s)) return 'ok';
  throw new Error(`작업 서버에 계정 데이터를 쓰지 못했습니다${s.trim() ? `: ${s.trim().split('\n').pop().slice(0, 200)}` : ''}`);
}

// --- merges -------------------------------------------------------------------------------------------------

// Equal values whatever the order of their keys (a file written by the sync and one saved by 설정 put the same
// fields in another order).
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const stampOf = (x) => (x && Number.isFinite(Number(x.m)) ? Number(x.m) : 0);

// One value three ways: the side that moved from the base, the same change on both, or pick(local, remote) when
// both moved apart. undefined = absent.
function three(base, local, remote, pick) {
  if (same(local, remote)) return local;
  if (same(local, base)) return remote;
  if (same(remote, base)) return local;
  return pick(local, remote);
}

// Both sides changed one item: the later stamp, this PC's on a tie. An item deleted on one side and changed on
// the other stays (the change is newer than the delete's base).
const later = (l, r) => {
  if (l === undefined) return r;
  if (r === undefined) return l;
  return stampOf(r) > stampOf(l) ? r : l;
};

// The order of the merged ids: the side whose order of shared ids moved from the base leads (this PC's when both
// moved); items only the other side has come right after the item before them there, or last when they were last.
function mergeOrder(baseIds, localIds, remoteIds, keep) {
  const common = (a, b) => a.filter((id) => b.includes(id));
  const moved = (side) => !same(common(side, baseIds), common(baseIds, side));
  const [lead, other] = moved(localIds) || !moved(remoteIds) ? [localIds, remoteIds] : [remoteIds, localIds];
  const out = lead.filter((id) => keep.has(id));
  other.forEach((id, i) => {
    if (!keep.has(id) || out.includes(id)) return;
    // Last there (nothing shared after it): last here too.
    if (!other.slice(i + 1).some((x) => keep.has(x) && lead.includes(x))) { out.push(id); return; }
    let at = 0;
    for (let j = i - 1; j >= 0; j--) { const k = out.indexOf(other[j]); if (k >= 0) { at = k + 1; break; } }
    // After the lead side's own new items there too: each side's additions stay together.
    while (at < out.length && !baseIds.includes(out[at]) && !other.includes(out[at])) at++;
    out.splice(at, 0, id);
  });
  for (const id of keep) if (!out.includes(id)) out.push(id);
  return out;
}

// Lists of objects with an id, item by item. base may be null (a first sync: every item of either side stays).
function mergeList(base, local, remote, idOf = (x) => x && x.id) {
  const arr = (v) => (Array.isArray(v) ? v.filter((x) => idOf(x) != null && idOf(x) !== '') : []);
  const B = new Map(arr(base).map((x) => [idOf(x), x]));
  const L = new Map(arr(local).map((x) => [idOf(x), x]));
  const R = new Map(arr(remote).map((x) => [idOf(x), x]));
  const result = new Map();
  for (const id of new Set([...L.keys(), ...R.keys()])) {
    const v = three(B.get(id), L.get(id), R.get(id), later);
    if (v !== undefined) result.set(id, v);
  }
  const ids = mergeOrder([...B.keys()], [...L.keys()], [...R.keys()], new Set(result.keys()));
  return ids.map((id) => result.get(id));
}

// A list of strings as a set (removedDefaults).
function mergeSet(base, local, remote) {
  const wrap = (v) => (Array.isArray(v) ? v.map((s) => ({ id: String(s) })) : v);
  return mergeList(wrap(base), wrap(local), wrap(remote)).map((x) => x.id);
}

// Objects key by key; both changed one key -> this PC's (fields: { key: merge(base, local, remote) } for keys
// that are themselves merged, e.g. lists).
function mergeObject(base, local, remote, fields = {}) {
  const o = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const b = o(base), l = o(local), r = o(remote);
  const out = {};
  for (const k of new Set([...Object.keys(l), ...Object.keys(r)])) {
    const v = fields[k] ? fields[k](base == null ? null : b[k], l[k], r[k]) : three(b[k], l[k], r[k], (x) => x);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// The matched lines of a and b (a longest common subsequence) as [i, j] pairs in order; null when the texts
// are too large to compare line by line here.
function matchLines(a, b) {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const n = a.length - pre - suf, m = b.length - pre - suf;
  if (n * m > 4e6) return null;
  const w = m + 1;
  const T = new Uint32Array((n + 1) * w); // T[i][j]: the LCS length of a[pre+i..] and b[pre+j..]
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      T[i * w + j] = a[pre + i] === b[pre + j] ? T[(i + 1) * w + j + 1] + 1 : Math.max(T[(i + 1) * w + j], T[i * w + j + 1]);
    }
  }
  const pairs = [];
  for (let k = 0; k < pre; k++) pairs.push([k, k]);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[pre + i] === b[pre + j]) { pairs.push([pre + i, pre + j]); i++; j++; } else if (T[(i + 1) * w + j] >= T[i * w + j + 1]) i++; else j++;
  }
  for (let k = suf; k > 0; k--) pairs.push([a.length - k, b.length - k]);
  return pairs;
}

const stampText = (pc, when) => {
  const pad = (n) => String(n).padStart(2, '0');
  return `── ${pc}에서 쓴 내용 (${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}) ──`;
};

// A note changed on both sides, line by line from the base (diff3): a part changed on one side only takes that
// change, so edits in different places of a note both stay. A part both sides changed differently keeps the
// server's lines, then this PC's between marked lines (nothing is lost; the person tidies it). Without a base
// (a PC's first sync), or for texts too large to compare, the server's text comes first and this PC's below a
// marked line, unless one already holds the other.
function mergeText(base, local, remote, { pc = 'PC', when = new Date() } = {}) {
  const l = local == null ? '' : String(local);
  const r = remote == null ? '' : String(remote);
  const b = base == null ? null : String(base);
  if (l === r) return l;
  if (b !== null && l === b) return r;
  if (b !== null && r === b) return l;
  if (!r.trim()) return l;
  if (!l.trim()) return r;
  const whole = () => {
    if (r.includes(l)) return r;
    if (l.includes(r)) return l;
    return `${r.replace(/\s+$/, '')}\n\n${stampText(pc, when)}\n${l}`;
  };
  if (b === null) return whole();
  const B = b.split('\n'), L = l.split('\n'), R = r.split('\n');
  const pl = matchLines(B, L), pr = matchLines(B, R);
  if (!pl || !pr) return whole();
  const toL = new Int32Array(B.length).fill(-1), toR = new Int32Array(B.length).fill(-1);
  for (const [i, j] of pl) toL[i] = j;
  for (const [i, j] of pr) toR[i] = j;
  const same = (x, y) => x.length === y.length && x.every((v, k) => v === y[k]);
  const out = [];
  let bi = 0, li = 0, ri = 0;
  for (let i = 0; i <= B.length; i++) {
    const end = i === B.length;
    if (!end && (toL[i] < 0 || toR[i] < 0)) continue; // a line kept on both sides ends a part
    const lj = end ? L.length : toL[i], rj = end ? R.length : toR[i];
    const pb = B.slice(bi, i), pL = L.slice(li, lj), pR = R.slice(ri, rj);
    if (same(pL, pb)) out.push(...pR);
    else if (same(pR, pb) || same(pL, pR)) out.push(...pL);
    else out.push(...pR, stampText(pc, when), ...pL, '── 여기까지 ──');
    if (!end) out.push(B[i]);
    bi = i + 1; li = lj + 1; ri = rj + 1;
  }
  return out.join('\n');
}

const parseJson = (t) => { if (t == null) return null; try { return JSON.parse(t); } catch { return null; } };
const toJson = (v) => `${JSON.stringify(v, null, 1)}\n`;

// The merge of one file's three texts (base may be null) -> the text both sides keep.
function mergeFile(name, base, local, remote, opts) {
  if (name.endsWith('.md')) return mergeText(base, local, remote, opts);
  const b = parseJson(base), l = parseJson(local), r = parseJson(remote);
  if (l == null) return remote;
  if (r == null) return local;
  if (name.startsWith('todos/')) return toJson(mergeList(b, l, r));
  if (name === 'registry.json') return toJson(mergeObject(b, l, r, { servers: mergeList, agents: mergeList, removedDefaults: mergeSet }));
  if (name === 'sessions.json') {
    return toJson(mergeObject(b, l, r, { sessions: mergeList, folders: (x, y, z) => mergeList(x, y, z, (f) => f && `${f.kind}\t${f.path}`) }));
  }
  // settings.json: a PC's first sync takes the server's values (another PC's choices), keeping only what the server
  // has no value for; later, key by key.
  if (b == null) return toJson({ ...l, ...r });
  return toJson(mergeObject(b, l, r));
}

// The m stamps of a list being saved: an item new or changed since prev (compared without m and the fields in
// `ignore`) gets `now`, an unchanged one keeps its stamp.
function stamp(prev, next, now = Date.now(), ignore = []) {
  const strip = (x) => { const c = { ...x }; delete c.m; for (const k of ignore) delete c[k]; return c; };
  const before = new Map((Array.isArray(prev) ? prev : []).map((x) => [x && x.id, x]));
  return (Array.isArray(next) ? next : []).map((x) => {
    const p = before.get(x && x.id);
    if (p && same(strip(p), strip(x))) return stampOf(p) ? { ...x, m: stampOf(p) } : (() => { const c = { ...x }; delete c.m; return c; })();
    return { ...x, m: now };
  });
}

// --- the sync -----------------------------------------------------------------------------------------------

// run(script, timeoutMs) -> Promise<{ out }>: the control channel of the account.
// docs: the PC's side (lib/accountdocs.js) — list() -> names it has, has(name) -> whether it keeps that file, read(name)
// -> text in the server's form or null (throws: left alone this time), write(name, text or null) -> applies the
// server's form (keeping its own per-PC fields), changed(names) after writes, backup(label) before a switch of
// accounts replaces this PC's files.
// state: { load() -> object, save(object) }: the bases, per account.
// alive() -> false once this sync's connection was replaced: it stops at the next step.
class AccountSync {
  constructor({ run, docs, state, account, pc, log = () => {}, now = () => new Date(), alive = () => true }) {
    Object.assign(this, { run, docs, store: state, account, pc, log, now, alive });
    this.chain = Promise.resolve();
    this.queued = null;
    this.skipped = new Map(); // name -> the server sha of a file left out (too large, not UTF-8): not read again
    this.backedUp = false; // a switch of accounts makes one backup, also when its pass runs again
  }

  // One sync at a time; calls while one runs share the one queued after it (a save made meanwhile is pushed).
  sync() {
    if (this.queued) return this.queued;
    const run = this.chain.catch(() => {}).then(() => { this.queued = null; return this.once(); });
    this.queued = run;
    this.chain = run;
    return run;
  }

  async once() {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await this.pass()) return;
    }
    throw new Error('다른 PC와 동시에 저장되어 계정 데이터를 맞추지 못했습니다. 잠시 뒤 다시 맞춥니다');
  }

  async call(script, ms) {
    if (!this.alive()) throw new Error('connection replaced');
    const r = await this.run(script, ms);
    if (!this.alive()) throw new Error('connection replaced');
    return r;
  }

  // One pass; false when a file changed under it (another PC's write, a save on this PC): the caller runs it again.
  async pass() {
    const all = this.store.load() || {};
    const accounts = all.accounts && typeof all.accounts === 'object' ? all.accounts : {};
    const mine = accounts[this.account];
    const files = { ...((mine && mine.files) || {}) };
    const before = JSON.stringify(mine ? { [this.account]: mine } : accounts);
    const listed = parseList((await this.call(listScript(), 20000)).out);
    const remote = listed.files;
    // Never synced with this account, but with another one before, and this account has data: this PC's files are
    // the other account's, so the server's copy replaces them (kept in a backup first). An account with no data
    // yet (a new server of the same person) gets this PC's files, as on a first sync.
    const handled = (n) => nameOk(n) && (!this.docs.has || this.docs.has(n)); // a file of a later version: left alone
    const adopt = !mine && Object.keys(accounts).length > 0 && [...remote.keys()].some(handled);
    // No folder on the server (never made, or removed by hand): nothing there was deleted by another PC, so the
    // bases go and this PC's files are offered again.
    if (listed.none) for (const k of Object.keys(files)) delete files[k];
    const names = [...new Set([...remote.keys(), ...this.docs.list(), ...Object.keys(files)])].filter(handled).sort();
    const skip = (n) => this.skipped.has(n) && this.skipped.get(n) === remote.get(n);
    const toRead = names.filter((n) => remote.has(n) && !(files[n] && files[n].sha === remote.get(n)) && !skip(n));
    const fetched = toRead.length ? parseRead((await this.call(readScript(toRead), 30000)).out) : new Map();
    if (adopt && this.docs.backup && !this.backedUp) { this.docs.backup(Object.keys(accounts)[0] || 'account'); this.backedUp = true; }
    const changed = [];
    let pushed = 0;
    let clean = true;
    for (const name of names) {
      if (skip(name)) continue;
      const base = files[name] || null;
      const baseText = base ? base.text : null;
      const rSha = remote.has(name) ? remote.get(name) : null;
      let r = null;
      if (remote.has(name)) {
        const f = fetched.has(name) ? fetched.get(name) : (base && base.sha === rSha ? { text: baseText, sha: rSha, utf8: true } : null);
        if (!f || f.sha !== rSha) { clean = false; continue; } // gone or changed between the list and the read
        if (!f.utf8 || tooBig(f.text)) { this.skipped.set(name, rSha); this.log(`account sync: ${name} left out (${f.utf8 ? 'too large' : 'not UTF-8'})`); continue; }
        r = f.text;
      }
      let local;
      try { local = this.docs.read(name); } catch (err) { this.log(`account sync: ${name} skipped: ${err.message}`); continue; } // unreadable here: left as it is
      if (tooBig(local)) continue; // too large to sync: left as it is on both
      if (adopt) {
        if (local !== r) { this.docs.write(name, r); changed.push(name); }
        if (r === null) delete files[name]; else files[name] = { sha: rSha, text: r };
        continue;
      }
      const localMoved = local !== baseText;
      const remoteMoved = r !== baseText;
      let next = r;
      if (localMoved && !remoteMoved) next = local;
      else if (localMoved && remoteMoved) next = local === r ? r : mergeFile(name, baseText, local, r, { pc: this.pc, when: this.now() });
      if (next !== r) {
        const res = parseWrite((await this.call(writeScript(name, next, rSha), 30000)).out);
        if (res === 'conflict') { clean = false; continue; }
        pushed++;
      }
      if (next === null) delete files[name]; else files[name] = { sha: sha(next), text: next };
      // A save on this PC while the write ran: its change goes on top of what the server has now (next pass).
      let now = local;
      try { now = this.docs.read(name); } catch { /* read above; left as it is */ }
      if (now !== local) {
        const mine2 = now == null || next == null ? now : mergeFile(name, local, now, next, { pc: this.pc, when: this.now() });
        if (mine2 !== now) { this.docs.write(name, mine2); changed.push(name); }
        clean = false;
        continue;
      }
      if (next !== local) { this.docs.write(name, next); changed.push(name); }
    }
    // Only the current account's bases are kept: the files on this PC follow one account at a time. A switch of
    // accounts that did not finish keeps the old state, so the next pass takes the server's copy again.
    if (!(adopt && !clean)) {
      const next = { [this.account]: { files } };
      if (JSON.stringify(next) !== before) this.store.save({ accounts: next });
    }
    if (changed.length) this.docs.changed([...new Set(changed)]);
    if (changed.length || pushed) this.log(`account sync: ${changed.length} to this PC, ${pushed} to the server${adopt ? ' (another account before: took the server copy)' : ''}`);
    return clean;
  }
}

module.exports = { same, matchLines, DIR, NAME_RE, nameOk, sha, listScript, parseList, readScript, parseRead, writeScript, parseWrite,
  mergeList, mergeSet, mergeObject, mergeText, mergeFile, mergeOrder, stamp, toJson, parseJson, AccountSync };
