// The Android app's APK, kept on this PC for the paired phones (폰 연결). tools/publish-apk.sh puts the newest signed
// build in /srv/work-all/android on the work server with android.json { code, file, sha256, size, sha } written last;
// this reads that manifest over ssh and, when it names a newer build, downloads the APK into <userData>/android
// (through a .tmp, checked against the manifest's size and SHA-256, then renamed; older copies are removed).
// lib/phone.js serves the file as /app.apk, and the phone learns its code, sha256 and size through the authenticated
// state (main.js phoneState), so it installs only that file. Android itself refuses an update signed by another key.
'use strict';
const fs = require('fs');
const path = require('path');
const { receive, sha256File } = require('./update');

const SERVER_DIR = '/srv/work-all/android';
const MAX_SIZE = 100 * 1024 * 1024;
const MAX_MANIFEST = 4096;
const FILE_RE = /^work-all-\d+\.apk$/;
const LOCAL = 'apk.json'; // the cached build's manifest, beside its file

// Remote commands (a POSIX login shell, no double quotes: see lib/remote.js). No manifest yet prints nothing.
const manifestCommand = () => `[ -r ${SERVER_DIR}/android.json ] && cat ${SERVER_DIR}/android.json; exit 0`;
function fileCommand(file) {
  if (!FILE_RE.test(String(file))) throw new Error('bad APK file name');
  return `cat ${SERVER_DIR}/${file}`;
}

// android.json's text -> { code, file, sha256, size }, or null when there is none. Throws on anything else.
function parseManifest(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t) return null;
  if (t.length > MAX_MANIFEST) throw new Error('android.json: too large');
  let m;
  try { m = JSON.parse(t); } catch { throw new Error('android.json is not JSON'); }
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error('android.json: not an object');
  if (!Number.isSafeInteger(m.code) || m.code <= 0) throw new Error('android.json: bad code');
  if (typeof m.file !== 'string' || !FILE_RE.test(m.file) || m.file !== `work-all-${m.code}.apk`) throw new Error('android.json: bad file name');
  if (typeof m.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.sha256)) throw new Error('android.json: bad sha256');
  if (!Number.isSafeInteger(m.size) || m.size <= 0 || m.size > MAX_SIZE) throw new Error('android.json: bad size');
  return { code: m.code, file: m.file, sha256: m.sha256, size: m.size };
}

// What differs between the cached apps (lib/ipacache.js passes its own for the iPhone app): the log tag, the local
// manifest's name, the manifest check, the build number's field, the files prune removes and what current() tells.
const ANDROID = {
  tag: 'apk', local: LOCAL, parse: (t) => parseManifest(t), key: 'code', junk: /^work-all-\d+\.apk(\.tmp)?$/,
  view: (m) => ({ code: m.code, sha256: m.sha256, size: m.size }),
};

// opts: { dir (<userData>/android), log(line), onChange() (a new APK landed), spec (default ANDROID) }.
class ApkCache {
  constructor(opts) {
    this.o = opts;
    this.dir = opts.dir;
    this.spec = opts.spec || ANDROID;
    this.cur = this.load();
    this.running = null;
  }

  // The build cached before, if its file is still there whole.
  load() {
    try {
      const m = this.spec.parse(fs.readFileSync(path.join(this.dir, this.spec.local), 'utf8'));
      return m && fs.statSync(path.join(this.dir, m.file)).size === m.size ? m : null;
    } catch { return null; }
  }

  // What the phone is told: { code, sha256, size } (spec.view) or null.
  current() { return this.cur ? this.spec.view(this.cur) : null; }

  // The file /app.apk serves, or null.
  file() { return this.cur ? path.join(this.dir, this.cur.file) : null; }

  // src: { read() -> Promise<Buffer|string> (android.json, empty when none), download(m, onData, signal) -> Promise
  // (streams the APK's bytes into onData) }. One check at a time; a second caller shares it. -> current(). Never throws.
  check(src) {
    if (!this.running) this.running = this.run(src).finally(() => { this.running = null; });
    return this.running;
  }

  async run(src) {
    const { tag, key } = this.spec;
    let m;
    try { m = this.spec.parse(await src.read()); } catch (err) {
      this.o.log(`${tag}: manifest: ${err.message}`);
      return this.current();
    }
    if (!m || (this.cur && m[key] <= this.cur[key])) return this.current();
    const dest = path.join(this.dir, m.file);
    const tmp = dest + '.tmp';
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      await receive((onData, signal) => src.download(m, onData, signal), tmp, m.size);
      const sha = await sha256File(tmp);
      if (sha !== m.sha256) throw new Error(`sha256 ${sha.slice(0, 12)} is not the manifest's ${m.sha256.slice(0, 12)}`);
      fs.renameSync(tmp, dest);
      const local = path.join(this.dir, this.spec.local);
      fs.writeFileSync(local + '.tmp', JSON.stringify(m));
      fs.renameSync(local + '.tmp', local);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      this.o.log(`${tag}: ${m.file}: ${err.message}`);
      return this.current();
    }
    this.cur = m;
    this.prune();
    this.o.log(`${tag}: cached ${m.file}`);
    if (this.o.onChange) this.o.onChange();
    return this.current();
  }

  // Removes every other build and leftover .tmp; one a phone is still reading is removed next time.
  prune() {
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return; }
    for (const n of names) {
      if (n === this.cur.file || !this.spec.junk.test(n)) continue;
      try { fs.rmSync(path.join(this.dir, n), { force: true }); } catch { /* next time */ }
    }
  }
}

module.exports = { ApkCache, parseManifest, manifestCommand, fileCommand, SERVER_DIR, MAX_SIZE };
