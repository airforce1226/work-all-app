// Server File Drop inside work-all (port of pc-tools/server-image-drop.ps1): uploads go as one tar
// stream per server folder through one ssh and the server unpacks them with `tar -x`; images go to
// the image folder (screenshots/), other files and folders to ~/inbox. "서버에서 받기" lists ~/outbox
// and streams files back through `ssh cat`. The tar stream is written here because Windows tar.exe
// stores non-ASCII names in the ANSI code page; a pax 'path' record carries them as UTF-8.
'use strict';
const { spawn } = require('child_process');
const { once } = require('events');
const fs = require('fs');
const path = require('path');
const remote = require('./remote');

const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.tif', '.tiff', '.heic'];
const DEFAULTS = { images: 'screenshots', inbox: 'inbox', outbox: 'outbox' };
// Folder every account in the server's workshare group uses (setgid + sticky: readable by the group,
// each account deletes only its own files).
const SHARED_DEFAULT = '/srv/share';
// Folders the files page lists: two under the own home and the shared one.
const AREAS = ['outbox', 'inbox', 'shared'];

const shellQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

// Server folders from the profile, checked: they reach a shell command. images/inbox/outbox are
// relative to home; shared is absolute.
function folders(profile) {
  const f = { ...DEFAULTS, ...((profile && profile.files) || {}) };
  for (const k of Object.keys(DEFAULTS)) {
    const v = String(f[k] || '').replace(/\/+$/, '');
    if (v.startsWith('/')) throw new Error(`files.${k}: 홈 기준 상대 경로만 쓸 수 있습니다`);
    if (!v || !remote.isSafeName(v) || v.split('/').includes('..')) throw new Error(`files.${k} is not a safe folder name`);
    f[k] = v;
  }
  const shared = String(f.shared || SHARED_DEFAULT).replace(/\/+$/, '');
  if (!shared.startsWith('/') || !remote.isSafeName(shared) || shared.split('/').includes('..')) {
    throw new Error('files.shared must be an absolute path in the safe set');
  }
  f.shared = shared;
  return f;
}

// Shell word for a listed area: ~/outbox, ~/inbox (own home) or the shared folder; 'images' (the image folder, not
// one the files page or the phone lists) only for freePath.
function areaDir(profile, area) {
  if (!AREAS.includes(area) && area !== 'images') throw new Error('unknown area');
  const f = folders(profile);
  if (area === 'images') return '~/' + f.images;
  return area === 'shared' ? shellQuote(f.shared) : '~/' + (area === 'inbox' ? f.inbox : f.outbox);
}

// The path prefixes the terminal may offer to receive from, as [prefix, area]: ~/<folder>/ and /home/<user>/<folder>/
// for the two folders under the home, <shared>/ for the shared one (not in local mode: the PC's own Linux has no
// team shared folder).
function areaPrefixes(profile, user) {
  const f = folders(profile);
  const out = [];
  for (const [area, dir] of [['outbox', f.outbox], ['inbox', f.inbox]]) {
    out.push([`~/${dir}/`, area]);
    if (user && remote.isSafeName(user)) out.push([`/home/${user}/${dir}/`, area]);
  }
  if (!remote.isLocal(profile)) out.push([`${f.shared}/`, 'shared']);
  return out;
}

// A path printed in the terminal -> { area, name } when it is a file directly in an area folder, else null.
// Exact prefix, no '/' or '..' or control characters in the name, at most 4096 characters.
function areaFileOf(profile, user, p) {
  if (typeof p !== 'string' || p.length > 4096) return null;
  let prefixes;
  try { prefixes = areaPrefixes(profile, user); } catch { return null; }
  for (const [prefix, area] of prefixes) {
    if (!p.startsWith(prefix)) continue;
    const name = p.slice(prefix.length);
    if (!name || name === '.' || name === '..' || name.includes('/') || /[\x00-\x1f]/.test(name)) return null;
    return { area, name };
  }
  return null;
}

// The file of an area listing a clicked path names: the same name, or else the longest listed file name with an
// extension that the clicked name starts with, when what follows it starts with neither a letter (한글 aside), a digit
// nor '.', '_', '-' and holds no '.'.
// Claude writes a Korean particle right after a path ("…/a.md에 썼습니다"), and a path broken at the edge may take
// the next row's first word along; a name cut short is never guessed, nor one a longer listed name starts with.
// -> the entry or null
function listedFile(list, name) {
  const same = list.find((f) => f.name === name);
  if (same) return same;
  // A longer listed name starting with it: the clicked name may be that one cut short.
  if (list.some((f) => !f.dir && f.name.length > name.length && f.name.startsWith(name))) return null;
  let best = null;
  for (const f of list) {
    if (f.dir || f.name.length >= name.length || !name.startsWith(f.name) || !/\.[A-Za-z0-9]{1,8}$/.test(f.name)) continue;
    if (/[\p{L}\p{N}._-]/u.test(name[f.name.length]) && !/[\uac00-\ud7a3\u3131-\u318e]/.test(name[f.name.length])) continue;
    if (name.slice(f.name.length).includes('.')) continue; // another file name (보고서.md최종.md), not a particle
    if (!best || f.name.length > best.name.length) best = f;
  }
  return best;
}

// --- tar writer ------------------------------------------------------------------------------------

function octal(b, off, width, value) {
  b.write(value.toString(8).padStart(width - 1, '0'), off, width - 1, 'ascii');
}

// One 512-byte ustar header; name must be printable ASCII.
function tarBlock(name, size, type, mtime) {
  const b = Buffer.alloc(512);
  b.write(name.slice(0, 100), 0, 100, 'ascii');
  octal(b, 100, 8, type === '5' ? 0o755 : 0o644);
  octal(b, 108, 8, 0);
  octal(b, 116, 8, 0);
  octal(b, 124, 12, size);
  octal(b, 136, 12, mtime);
  b.fill(32, 148, 156);
  b.write(type, 156, 1, 'ascii');
  b.write('ustar', 257, 'ascii');
  b.write('00', 263, 'ascii');
  let sum = 0;
  for (const x of b) sum += x;
  b.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  b[154] = 0;
  return b;
}

// "<len> key=value\n", where len counts the whole record including its own digits.
function paxRecord(key, value) {
  const body = Buffer.from(` ${key}=${value}\n`, 'utf8');
  let len = body.length + 1;
  while (len !== String(len).length + body.length) len = String(len).length + body.length;
  return Buffer.concat([Buffer.from(String(len), 'ascii'), body]);
}

const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);

// Header block(s) for one entry. A name that is not plain ASCII or is longer than 100 bytes, or a
// file of 8 GiB or more, gets a pax header first (UTF-8 path, exact size).
function tarHeader(name, size, type, mtime) {
  const plain = /^[\x20-\x7E]{1,100}$/.test(name);
  const big = size >= 8 * 1024 ** 3;
  const parts = [];
  if (!plain || big) {
    const data = Buffer.concat([...(plain ? [] : [paxRecord('path', name)]), ...(big ? [paxRecord('size', String(size))] : [])]);
    parts.push(tarBlock('PaxHeader', data.length, 'x', mtime), data, pad(data.length));
  }
  parts.push(tarBlock(name.replace(/[^\x20-\x7E]/g, '_').slice(0, 100), big ? 0 : size, type, mtime));
  return Buffer.concat(parts);
}

// --- what to send ----------------------------------------------------------------------------------

const isImage = (p) => IMAGE_EXT.includes(path.extname(p).toLowerCase());
const aborted = (signal) => !!(signal && signal.aborted);
const canceled = () => new Error('취소됨');

// A real symbolic link or junction (skipped: a link loop would never end). Windows also reports cloud
// placeholders (OneDrive) as reparse points, but they cannot be read as links, so they are walked.
function isLink(full) {
  try { fs.readlinkSync(full); return true; } catch { return false; }
}

// Entries under a folder, the folder included, named top/...; unreadable folders go to `skipped`.
// Async, so a big folder keeps the window responsive and can be canceled.
async function walk(root, top, skipped, signal) {
  const out = [];
  const stack = [{ dir: root, name: top }];
  const seen = new Set(); // two names that differ only in their Unicode form would land on one server name
  let links = 0;
  while (stack.length) {
    if (aborted(signal)) throw canceled();
    const cur = stack.pop();
    out.push({ isDir: true, name: cur.name, path: cur.dir });
    let children;
    try { children = await fs.promises.readdir(cur.dir, { withFileTypes: true }); } catch { skipped.push(cur.name); continue; }
    for (const c of children) {
      const full = path.join(cur.dir, c.name);
      const name = cur.name + '/' + c.name.normalize('NFC'); // a Mac lists 한글 names decomposed (NFD)
      if (seen.has(name)) { skipped.push(name); continue; }
      seen.add(name);
      if (c.isSymbolicLink() && isLink(full)) { links++; continue; }
      let st;
      try { st = c.isSymbolicLink() ? await fs.promises.stat(full) : null; } catch { skipped.push(name); continue; }
      if ((st && st.isDirectory()) || (!st && c.isDirectory())) stack.push({ dir: full, name });
      else if ((st && st.isFile()) || (!st && c.isFile())) out.push({ isDir: false, name, path: full });
    }
  }
  if (links) skipped.push(`${top}: 링크 ${links}개`);
  return out;
}

// Local paths -> { groups: { [server folder]: { entries, tops } }, skipped, count, bytes, roots }.
// Sizes are taken again when each file is opened; `bytes` here is for the "this is big" question.
async function plan(paths, profile, signal) {
  const f = folders(profile);
  const groups = {};
  const skipped = [];
  let bytes = 0;
  let count = 0;
  const roots = [];
  for (const p of paths) {
    let st;
    try { st = await fs.promises.stat(p); } catch { skipped.push(path.basename(p) || p); continue; }
    if (!st.isDirectory() && !st.isFile()) { skipped.push(path.basename(p) || p); continue; }
    if (path.parse(p).root === p) roots.push(p);
    const dest = st.isDirectory() ? f.inbox : isImage(p) ? f.images : f.inbox;
    const g = (groups[dest] = groups[dest] || { entries: [], tops: [] });
    // A drive root such as D:\ has no base name; use the letter.
    const top = (path.basename(p) || p.replace(/[\\/:]/g, '')).trim().normalize('NFC'); // NFD from a Mac's Finder
    if (g.tops.includes(top)) continue; // the same name twice would only overwrite itself
    const before = skipped.length;
    const entries = st.isDirectory() ? await walk(p, top, skipped, signal) : [{ isDir: false, name: top, path: p }];
    if (st.isDirectory() && skipped.slice(before).includes(top)) continue; // the folder itself was unreadable
    for (const e of entries) {
      if (e.isDir) continue;
      count++;
      try { bytes += (await fs.promises.stat(e.path)).size; } catch { /* reported when sent */ }
    }
    g.entries.push(...entries);
    g.tops.push(top);
  }
  return { groups, skipped, count, bytes, roots };
}

// --- transfers -------------------------------------------------------------------------------------

function sshSpawn(sshPath, profile, command, stdin) {
  const L = remote.launch(sshPath, profile, { tty: false });
  const p = spawn(L.file, [...L.args, command],
    { stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
  p.stderr.setEncoding('utf8');
  return p;
}

const alive = (p) => p.exitCode === null && p.signalCode === null;

// Collects stdout as text (decoded across chunks) and resolves it when ssh exits 0.
function finished(p) {
  let out = '';
  let err = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  return new Promise((resolve, reject) => {
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim().split('\n').pop() || `ssh exited ${code}`))));
  });
}

// Writes to ssh's stdin and waits for room. Ends with an error when ssh goes away instead of waiting
// for a 'drain' that will never come.
async function write(s, buf) {
  if (s.destroyed || s.writableEnded) throw new Error('ssh 연결이 끊겼습니다');
  if (s.write(buf)) return;
  await new Promise((resolve, reject) => {
    const finish = (e) => { s.off('drain', ok); s.off('close', gone); s.off('error', finish); if (e) reject(e); else resolve(); };
    const ok = () => finish();
    const gone = () => finish(new Error('ssh 연결이 끊겼습니다'));
    s.on('drain', ok);
    s.on('close', gone);
    s.on('error', finish);
  });
}

const CHUNK = 1024 * 1024;
const ZEROS = Buffer.alloc(CHUNK);

// One file into the tar stream: opened first (a file that cannot be opened is skipped, as File Drop
// did), its size taken at that moment, read in 1 MB chunks; a file that shrinks while read is padded
// with zeros, one that grows is cut at the size in its header.
async function sendFile(stdin, e, now, { signal, onBytes, skipped }) {
  let fh;
  try { fh = await fs.promises.open(e.path, 'r'); } catch { skipped.push(e.name); return; }
  try {
    const size = (await fh.stat()).size;
    await write(stdin, tarHeader(e.name, size, '0', now));
    const buf = Buffer.alloc(Math.min(CHUNK, Math.max(1, size)));
    let sent = 0;
    while (sent < size) {
      if (aborted(signal)) throw canceled();
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - sent), null);
      if (!bytesRead) break;
      await write(stdin, buf.subarray(0, bytesRead));
      sent += bytesRead;
      if (onBytes) onBytes(bytesRead);
    }
    if (sent < size) skipped.push(`${e.name} (읽는 중 크기가 바뀜)`);
    while (sent < size) {
      if (aborted(signal)) throw canceled();
      const n = Math.min(CHUNK, size - sent);
      await write(stdin, ZEROS.subarray(0, n));
      sent += n;
    }
    await write(stdin, pad(size));
  } finally {
    await fh.close();
  }
}

// Sends entries to one server folder as a single tar stream. Resolves the server's $HOME.
async function sendBatch(sshPath, profile, dest, entries, { onBytes, signal, skipped }) {
  if (aborted(signal)) throw canceled();
  const q = shellQuote(dest);
  // A folder under home is created private when missing; the shared folder must already exist (its
  // group and modes are set up on the server).
  const prep = dest.startsWith('/') ? `cd -- ${q}` : `cd ~ && mkdir -p -m 700 -- ${q}`;
  const p = sshSpawn(sshPath, profile, `${prep} && printf 'WA_HOME=%s\\n' "$HOME" && exec tar -xmf - -C ${q}`, true);
  const done = finished(p);
  done.catch(() => {}); // awaited below; never left unobserved
  const abort = () => { if (alive(p)) p.kill(); };
  if (signal) signal.addEventListener('abort', abort, { once: true });
  const now = Math.floor(Date.now() / 1000);
  const stdin = p.stdin;
  stdin.on('error', () => {}); // ssh gone: `done` or write() reports why
  let writeErr = null;
  try {
    for (const e of entries) {
      if (aborted(signal)) throw canceled();
      if (e.isDir) await write(stdin, tarHeader(e.name + '/', 0, '5', now));
      else await sendFile(stdin, e, now, { signal, onBytes, skipped });
    }
    await write(stdin, Buffer.alloc(1024));
  } catch (err) {
    writeErr = err;
    if (alive(p)) p.kill();
  } finally {
    stdin.end();
  }
  let out = null;
  let sshErr = null;
  try { out = await done; } catch (err) { sshErr = err; } finally {
    if (signal) signal.removeEventListener('abort', abort);
  }
  // What happened first decides the message: a cancel, then ssh's own reason, then the write error.
  if (aborted(signal)) throw canceled();
  if (sshErr) throw sshErr;
  if (writeErr) throw writeErr;
  const m = /^WA_HOME=(.+)$/m.exec(out);
  if (!m) throw new Error('서버의 홈 폴더를 알 수 없습니다');
  return m[1].trim();
}

// Uploads local paths; resolves { paths: server paths of the top entries, skipped, failed, total }.
// Each server folder is its own batch: one that fails does not take the other's result with it.
// target 'shared': everything goes to the shared folder (no image/inbox split).
async function upload(sshPath, profile, paths, { onProgress, signal, planned, target } = {}) {
  const p0 = planned || await plan(paths, profile, signal);
  let { groups } = p0;
  const { skipped } = p0;
  if (target === 'shared') {
    const all = { entries: [], tops: [] };
    for (const g of Object.values(groups)) { all.entries.push(...g.entries); all.tops.push(...g.tops.filter((t) => !all.tops.includes(t))); }
    groups = { [folders(profile).shared]: all };
  }
  let total = 0;
  for (const g of Object.values(groups)) {
    for (const e of g.entries) if (!e.isDir) { try { total += (await fs.promises.stat(e.path)).size; } catch { /* skipped later */ } }
  }
  let done = 0;
  const out = [];
  const failed = [];
  for (const [dest, g] of Object.entries(groups)) {
    if (aborted(signal)) throw canceled();
    try {
      const home = await sendBatch(sshPath, profile, dest, g.entries, {
        signal, skipped, onBytes: (n) => { done += n; if (onProgress) onProgress(done, total); },
      });
      for (const t of g.tops) out.push(dest.startsWith('/') ? `${dest}/${t}` : `${home}/${dest}/${t}`);
    } catch (err) {
      if (aborted(signal)) throw canceled();
      failed.push({ dest, error: err.message });
    }
  }
  if (!out.length && failed.length) throw new Error(failed[0].error);
  return { paths: out, skipped, failed, total };
}

// Entries directly in an area (~/outbox, ~/inbox or the shared folder), newest first, without dot
// entries (the app's own .work-all-app in the shared folder, an old .work-all-chat):
// [{ name, size, mtime (ms), owner, dir }]. Folders (uploads to ~/inbox) are listed but not fetched.
// NUL-separated, so a file name with a newline cannot fake a row.
async function listOutbox(sshPath, profile, area = 'outbox') {
  const p = sshSpawn(sshPath, profile,
    `cd ${areaDir(profile, area)} 2>/dev/null || exit 0; find . -mindepth 1 -maxdepth 1 ! -name '.*' \\( -type f -o -type d \\) -printf '%T@\\t%s\\t%u\\t%y\\t%f\\0'`);
  const out = await finished(p);
  const list = [];
  for (const rec of out.split('\0')) {
    const m = /^([0-9.]+)\t(\d+)\t([^\t]*)\t([fd])\t([^]+)$/.exec(rec.replace(/^\n/, ''));
    if (!m || m[5].includes('/')) continue;
    list.push({ name: m[5], size: m[4] === 'd' ? 0 : Number(m[2]), mtime: Math.round(Number(m[1]) * 1000), owner: m[3], dir: m[4] === 'd' });
  }
  return list.sort((a, b) => b.mtime - a.mtime);
}

// Which of these absolute server paths are still files under the server's home folder (the image folder, where upload
// puts images, lies in it), one ssh for all: a list of booleans in the same order. A path outside the home is false.
async function filesExist(sshPath, profile, paths) {
  if (!paths.length) return [];
  const p = sshSpawn(sshPath, profile,
    `for f in ${paths.map(shellQuote).join(' ')}; do case "$f" in "$HOME"/*) [ -f "$f" ] && { echo Y; continue; } ;; esac; echo N; done`);
  const out = (await finished(p)).split('\n').filter(Boolean);
  return paths.map((_, i) => out[i] === 'Y');
}

// Deletes the named files directly in an area. Only files in the current listing are accepted, each
// quoted after `--`; nothing outside the folder can be named (no '/'), folders are never removed. In
// the shared folder the sticky bit lets each account delete only its own files; others are reported.
async function deleteOutbox(sshPath, profile, names, area = 'outbox') {
  const listed = new Set((await listOutbox(sshPath, profile, area)).filter((x) => !x.dir).map((x) => x.name));
  const gone = names.filter((n) => listed.has(n) && !n.includes('/'));
  if (!gone.length) return { deleted: 0, failed: [] };
  const p = sshSpawn(sshPath, profile,
    `cd ${areaDir(profile, area)} && for f in ${gone.map(shellQuote).join(' ')}; do rm -f -- "$f" 2>/dev/null || printf 'WA_FAIL\\t%s\\0' "$f"; done; exit 0`);
  const out = await finished(p);
  const failed = [...out.matchAll(/WA_FAIL\t([^\0]*)\0/g)].map((m) => m[1]);
  return { deleted: gone.length - failed.length, failed };
}

// name, or name (2).ext, name (3).ext, ... : the first one not in taken (a Set).
function freeName(name, taken) {
  if (!taken.has(name)) return name;
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let n = 2; ; n++) {
    const c = `${base} (${n})${ext}`;
    if (!taken.has(c)) return c;
  }
}

// A file about to be uploaded that must not replace one on the server (the tar stream overwrites): renamed in its own
// folder to the first name its server folder (the image folder or ~/inbox, as upload sends it) does not have yet, by
// the same listing as the files page. -> its path, renamed or not
async function freePath(sshPath, profile, file) {
  const taken = new Set((await listOutbox(sshPath, profile, isImage(file) ? 'images' : 'inbox')).map((x) => x.name));
  const name = freeName(path.basename(file), taken);
  if (name === path.basename(file)) return file;
  const to = path.join(path.dirname(file), name);
  fs.renameSync(file, to);
  return to;
}

// A pasted screenshot's name in the image folder, like File Drop: clip-yyyyMMdd-HHmmss.png (ext: another image type).
function clipName(d = new Date(), ext = '.png') {
  const two = (n) => String(n).padStart(2, '0');
  return `clip-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}${ext}`;
}

// A server file name that Windows accepts (reserved characters and device names such as con.md).
function localName(name) {
  let n = String(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i.test(n)) n = '_' + n;
  return n || '_';
}

// Whether a received file may be opened with its default app: not a type Windows (or a Mac) would run or install.
// name is the local name; case and trailing dots/spaces (which Windows drops) do not matter.
const RUNNABLE = new Set(['exe', 'bat', 'cmd', 'com', 'lnk', 'ps1', 'psm1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta', 'msi', 'msp', 'scr', 'cpl', 'jar', 'url', 'reg', 'pif', 'appref-ms']);
function opensDirectly(name) {
  const n = String(name).replace(/[. ]+$/, '').toLowerCase();
  const i = n.lastIndexOf('.');
  return i < 0 || !RUNNABLE.has(n.slice(i + 1));
}

// Where a server file goes in the receive folder, without ever overwriting a different file: the first of
// name, name (2).ext, ... that is free (-> fresh: true) or already holds this very file (same size, mtime within
// 2 s: downloadOne sets the server's mtime -> fresh: false). names: the folder's entries; statOf(name) ->
// { size, mtimeMs } | null. The folder is taken as case-insensitive, as Windows' is.
function pickLocal(entry, names, statOf) {
  const base = localName(entry.name);
  const lower = new Map(names.map((n) => [n.toLowerCase(), n]));
  for (let n = 1; ; n++) {
    const c = n === 1 ? base : nth(base, n);
    const have = lower.get(c.toLowerCase());
    if (!have) return { name: c, fresh: true };
    const st = statOf(have);
    if (st && st.size === entry.size && Math.abs(st.mtimeMs - entry.mtime) <= 2000) return { name: have, fresh: false };
    if (n > 1000) throw new Error('too many copies');
  }
}
const nth = (name, n) => { const ext = path.extname(name); return `${name.slice(0, name.length - ext.length)} (${n})${ext}`; };

// Streams one file of an area into a temp file next to dest, checks the size, then renames it to dest.
async function downloadOne(sshPath, profile, file, dest, { onBytes, signal, area = 'outbox' } = {}) {
  if (aborted(signal)) throw canceled();
  const part = `${dest}.${process.pid}-${Date.now()}.wa-part`;
  const p = sshSpawn(sshPath, profile, `cd ${areaDir(profile, area)} && cat -- ${shellQuote(file.name)}`);
  const abort = () => { if (alive(p)) p.kill(); };
  if (signal) signal.addEventListener('abort', abort, { once: true });
  const out = fs.createWriteStream(part);
  const closed = new Promise((r) => out.once('close', r));
  let got = 0;
  let err = '';
  p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  try {
    await new Promise((resolve, reject) => {
      out.on('error', reject);
      p.on('error', reject);
      p.stdout.on('data', (d) => { got += d.length; if (onBytes) onBytes(d.length); if (!out.write(d)) { p.stdout.pause(); out.once('drain', () => p.stdout.resume()); } });
      p.on('close', (code) => out.end(() => (code === 0 ? resolve() : reject(new Error(err.trim().split('\n').pop() || `ssh exited ${code}`)))));
    });
    await closed; // Windows: rename only after the handle is really closed
    if (aborted(signal)) throw canceled();
    if (got !== file.size) throw new Error(`크기 불일치 (서버 ${file.size} B, 받은 것 ${got} B)`);
    fs.renameSync(part, dest);
    try { fs.utimesSync(dest, new Date(), new Date(file.mtime)); } catch { /* keep the download time */ }
  } catch (e) {
    if (alive(p)) p.kill(); // a local write error must not leave ssh and the server's cat behind
    if (!out.closed) out.destroy(); // Windows cannot delete a file that is still open
    await closed;
    throw aborted(signal) ? canceled() : e;
  } finally {
    if (signal) signal.removeEventListener('abort', abort);
    fs.rmSync(part, { force: true });
  }
}

module.exports = { IMAGE_EXT, DEFAULTS, SHARED_DEFAULT, AREAS, areaDir, shellQuote, folders, tarHeader, plan, upload, listOutbox, filesExist, deleteOutbox, freeName, areaPrefixes, areaFileOf, listedFile, pickLocal, opensDirectly, freePath, clipName, localName, downloadOne };
