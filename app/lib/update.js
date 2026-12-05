// Auto-update from one of two channels, each holding manifest.json and the app-<build>.tar.gz it names:
// 정식 ('github', the default) the latest release on GitHub over https; 개발 ('server', tmux users only) the
// release folders on the work server over the profile's ssh (tools/publish.sh writes them). Only the app
// code is updated; the Electron runtime stays, so a build for another Electron major version is skipped.
'use strict';
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const remote = require('./remote');
const versions = require('./versions');

// /srv/work-all is readable by every account on the server (a shared admin account too), so a PC that can only log
// in there still updates; the shared folder (group workshare) is where builds before it looked, kept as the
// fallback. A server without either sets update.path (e.g. ~/.work-all-app/release).
const DEFAULT_RELEASE = '/srv/work-all/release';
const DEFAULT_RELEASES = [DEFAULT_RELEASE, '/srv/share/.work-all-app/release'];
// The 정식 channel: the public releases repo on GitHub. Its latest release carries manifest.json and the
// app-<build>.tar.gz it names, as assets (the URL redirects to the asset's own host).
const GITHUB_RELEASES = 'https://github.com/airforce1226/work-all-releases/releases/latest/download';
const GITHUB_PAGE = 'https://github.com/airforce1226/work-all-releases/releases/latest';
const MANIFEST_MAX = 64 * 1024;

// Each OS has its own update files, so a PC never installs a build for another OS (node-pty is native code).
// Windows ('' tag) keeps the names every installed PC reads; a Mac (tag 'darwin-arm64') reads, on the work
// server, <folder>/darwin-arm64/manifest.json and, on GitHub, manifest-darwin-arm64.json, both naming an
// app-<build>-darwin-arm64.tar.gz.
const thisTag = () => require('./platform').current.updateTag;
function checkTag(tag) {
  if (tag && !/^[a-z0-9]+-[a-z0-9]+$/.test(tag)) throw new Error(`bad update tag ${tag}`);
  return tag || '';
}
const manifestName = (tag) => (checkTag(tag) ? `manifest-${tag}.json` : 'manifest.json');

// The channel updates come from: 'server' (개발, the release folders on the work server, over ssh) only in the
// tmux mode, for a profile that picked it or, when it picked none, in a build whose default is 'server' (an
// internal build: tools/site/update.json); everyone else 'github' (정식).
let defaultChannel = 'github';
function useDefaultChannel(c) { defaultChannel = c === 'server' ? 'server' : 'github'; }
function channelOf(profile, mode) {
  if (remote.isLocal(profile)) return 'github'; // local mode: the work server is this PC's WSL distro
  const c = profile && profile.update && profile.update.channel;
  const picked = c === 'server' || c === 'github' ? c : defaultChannel;
  return mode === 'tmux' && picked === 'server' ? 'server' : 'github';
}

// A failure with the stage it happened in ('manifest' | 'download' | 'verify' | 'install'): `message` is the
// Korean text for the user, `detail` the raw cause on one line.
class UpdateError extends Error {
  constructor(stage, message, detail) {
    super(message);
    this.stage = stage;
    this.detail = detail || '';
  }
}
const oneLine = (v, max = 160) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);
// The cause of a failed fetch: Node's undici hides it in err.cause, Electron's net names it (net::ERR_...).
const fetchDetail = (err) => oneLine((err && err.cause && (err.cause.code || err.cause.message)) || (err && err.message) || err);

// Remote shell word for the release directory ("~/x" -> "$HOME/x").
function releaseDir(profile) {
  const p = String((profile.update && profile.update.path) || DEFAULT_RELEASE);
  // No quotes needed (the safe set has no spaces or globs); remote.js avoids double quotes on Windows.
  if (p.startsWith('~/') && remote.isSafeName(p.slice(2))) return `$HOME/${p.slice(2)}`;
  if (p.startsWith('/') && remote.isSafeName(p)) return `'${p}'`;
  throw new Error('update.path has characters outside the safe set');
}

// The folders to look in, in order: update.path alone, or the defaults; another OS's subfolder of each.
function releaseDirs(profile, tag = '') {
  const dirs = profile.update && profile.update.path ? [releaseDir(profile)] : DEFAULT_RELEASES.map((p) => releaseDir({ update: { path: p } }));
  return checkTag(tag) ? dirs.map((d) => `${d}/${tag}`) : dirs;
}

// Remote command printing every readable release folder's manifest, each after a WA_DIR=<folder> line.
// No double quotes (remote.js: Windows mangles them); the folder words are in the safe set. Needs a POSIX
// login shell (sh, bash), like the rest of the app's remote commands.
function manifestsCommand(profile, tag = '') {
  return `for d in ${releaseDirs(profile, tag).join(' ')}; do [ -r $d/manifest.json ] && { echo WA_DIR=$d; cat $d/manifest.json; echo; }; done; exit 0`;
}

// The newest build among the folders' manifests: a folder a publish skipped must not hold the PC back.
// -> manifest plus `dir`, the folder to download from.
function pickManifest(text, tag = '') {
  let best = null;
  let firstError = null;
  for (const part of String(text).split(/^WA_DIR=/m).slice(1)) {
    const nl = part.indexOf('\n');
    const dir = part.slice(0, nl).trim();
    if (!dir.startsWith('/') || !remote.isSafeName(dir)) continue;
    try {
      const m = parseManifest(part.slice(nl + 1), tag);
      if (!best || m.build > best.build) best = { ...m, dir };
    } catch (err) { firstError = firstError || err; }
  }
  if (!best) throw firstError || new Error('no readable manifest.json in the release folders');
  return best;
}

// `tag`: this OS's (thisTag); a tarball named for another OS is refused.
function parseManifest(text, tag = '') {
  let m;
  try { m = JSON.parse(text); } catch { throw new Error('manifest.json is not JSON'); }
  if (!Number.isInteger(m.build) || m.build <= 0) throw new Error('manifest: bad build');
  if (!new RegExp(`^app-\\d+${checkTag(tag) ? `-${tag}` : ''}\\.tar\\.gz$`).test(m.file)) throw new Error('manifest: bad file name');
  if (!/^[0-9a-f]{64}$/.test(m.sha256)) throw new Error('manifest: bad sha256');
  if (!Number.isInteger(m.size) || m.size <= 0 || m.size > 200 * 1024 * 1024) throw new Error('manifest: bad size');
  return { build: m.build, file: m.file, sha256: m.sha256, size: m.size, electron: String(m.electron || '') };
}

// Runs one command over ssh (BatchMode); resolves stdout as a Buffer, or streams it into `sink`.
// An aborted `signal` ends the ssh. A `sink` returning a promise pauses the output until it settles.
function sshCat(sshPath, profile, command, { timeoutMs, sink, signal } = {}) {
  return new Promise((resolve, reject) => {
    const L = remote.launch(sshPath, profile, { tty: false });
    const p = spawn(L.file, [...L.args, command], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const chunks = [];
    let err = '';
    let timedOut = false;
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; p.kill(); }, timeoutMs) : null;
    const stop = () => p.kill();
    if (signal) signal.addEventListener('abort', stop, { once: true });
    const done = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', stop); };
    p.stdout.on('data', (d) => {
      if (!sink) { chunks.push(d); return; }
      const wait = sink(d); // a promise: the writer is full, pause until it drains
      if (wait && wait.then) { p.stdout.pause(); wait.then(() => p.stdout.resume()); }
    });
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.on('error', (e) => { done(); reject(e); });
    p.on('close', (code) => {
      done();
      if (code === 0) resolve(Buffer.concat(chunks));
      else if (timedOut) reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`));
      else reject(new Error(`ssh exited ${code}: ${err.trim().split('\n').pop() || ''}`));
    });
  });
}

// Short: the start-up waits for it, and an unreachable server must not hold the splash long.
function fetchManifest(sshPath, profile, timeoutMs = 4000, tag = '') {
  return sshCat(sshPath, profile, manifestsCommand(profile, tag), { timeoutMs })
    .then((buf) => pickManifest(buf.toString('utf8'), tag));
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

// The 개발 channel: the release folders on the work server, over the profile's ssh.
// -> { manifest(timeoutMs), download(manifest, onData, signal) }, both throwing UpdateError.
function serverSource(sshPath, profile, tag = '') {
  const host = (profile && profile.ssh && profile.ssh.host) || '?';
  const where = () => {
    try { return releaseDirs(profile, tag).map((d) => d.replace(/'/g, '')).join(', '); } catch { return String((profile.update || {}).path || ''); }
  };
  return {
    async manifest(timeoutMs = 4000) {
      try { return await fetchManifest(sshPath, profile, timeoutMs, tag); } catch (err) {
        throw new UpdateError('manifest', `작업 서버 ${host}의 릴리스 폴더(${where()})에서 manifest를 읽지 못했습니다 (${oneLine(err.message)})`, err.message);
      }
    },
    async download(m, onData, signal) {
      if (!m.dir || !m.dir.startsWith('/') || !remote.isSafeName(m.dir)) throw new UpdateError('download', '작업 서버의 릴리스 폴더 이름이 올바르지 않습니다', m.dir);
      try {
        await sshCat(sshPath, profile, `cat '${m.dir}'/${m.file}`, { timeoutMs: 10 * 60 * 1000, sink: onData, signal });
      } catch (err) {
        if (signal && signal.aborted) return; // stopped on purpose: receive() has the reason
        throw new UpdateError('download', `작업 서버 ${host}에서 ${m.dir}/${m.file}을 받지 못했습니다 (${oneLine(err.message)})`, err.message);
      }
    },
  };
}

// The 정식 channel over `fetch` (Electron's net.fetch in the app: Chromium's stack follows the system proxy and
// GitHub's redirect to the asset host). Only https, unless a test allows http. Same shape as serverSource.
// A download with no bytes for `idleMs` is dropped (a stalled connection must not hold the splash for the
// whole timeout).
function githubSource(fetch, { base = GITHUB_RELEASES, allowHttp = false, idleMs = 30000, tag = '' } = {}) {
  const root = String(base).replace(/\/+$/, '');
  const headers = { 'Cache-Control': 'no-cache' };
  const checkBase = (stage) => {
    if (typeof fetch !== 'function') throw new UpdateError(stage, '이 실행에서는 GitHub에서 업데이트를 받을 수 없습니다', 'no fetch');
    if (!root.startsWith('https://') && !(allowHttp && root.startsWith('http://'))) throw new UpdateError(stage, '업데이트 주소가 https가 아닙니다', root);
  };
  // Reads the body chunk by chunk; `each` returns (or resolves to) false to stop, the rest is cancelled.
  // An aborted `signal` cancels the body and rejects here itself: Electron's net.fetch may not end it.
  const readBody = async (res, each, signal) => {
    if (!res.body) return;
    const reader = res.body.getReader();
    let onAbort = null;
    const aborted = new Promise((_, reject) => {
      // Rejected before the cancel, which ends a pending read as if the body were complete.
      onAbort = () => { reject(signal.reason || new Error('aborted')); reader.cancel().catch(() => {}); };
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    });
    aborted.catch(() => {}); // rejected after the body ended: nobody waits for it any more
    try {
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), aborted]);
        if (signal.aborted) throw signal.reason || new Error('aborted');
        if (done) return;
        if ((await each(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) === false) { await reader.cancel().catch(() => {}); return; }
      }
    } finally { signal.removeEventListener('abort', onAbort); }
  };
  const proxyAuth = '프록시 인증이 필요합니다. 프록시 설정을 확인하세요';
  const httpError = (stage, status, url, text) => new UpdateError(stage, status === 407 ? proxyAuth : text, `HTTP ${status} ${url}`);
  const isProxyAuth = (err) => /PROXY_AUTH|\b407\b/i.test(fetchDetail(err));
  return {
    async manifest(timeoutMs = 20000) {
      checkBase('manifest');
      const url = `${root}/${manifestName(tag)}`;
      const timeout = AbortSignal.timeout(timeoutMs);
      const unreachable = (err) => new UpdateError('manifest', isProxyAuth(err) ? proxyAuth : timeout.aborted
        ? `GitHub가 ${Math.round(timeoutMs / 1000)}초 안에 답하지 않았습니다. 인터넷·프록시·방화벽을 확인하세요`
        : `GitHub에 연결하지 못했습니다. 인터넷·프록시·방화벽을 확인하세요 (${fetchDetail(err)})`, fetchDetail(err));
      let res;
      try { res = await fetch(url, { signal: timeout, headers }); } catch (err) { throw unreachable(err); }
      if (res.status === 404) throw new UpdateError('manifest', 'GitHub에 아직 릴리스가 없습니다. 릴리스가 올라오면 받습니다', `HTTP 404 ${url}`);
      if (!res.ok) throw httpError('manifest', res.status, url, `GitHub가 manifest 요청에 HTTP ${res.status}로 답했습니다. 잠시 뒤 다시 확인하세요`);
      const tooBig = new UpdateError('manifest', `manifest 형식이 올바르지 않습니다 (${MANIFEST_MAX / 1024} KB보다 큼)`, 'manifest too large');
      if (Number(res.headers.get('content-length')) > MANIFEST_MAX) throw tooBig;
      const chunks = [];
      let n = 0;
      try { await readBody(res, (d) => { n += d.length; chunks.push(d); return n <= MANIFEST_MAX; }, timeout); } catch (err) { throw unreachable(err); }
      if (n > MANIFEST_MAX) throw tooBig;
      try { return parseManifest(Buffer.concat(chunks).toString('utf8'), tag); } catch (err) {
        throw new UpdateError('manifest', `manifest 형식이 올바르지 않습니다 (${err.message})`, err.message);
      }
    },
    async download(m, onData, signal) {
      checkBase('download');
      const url = `${root}/${m.file}`;
      // Generous for a slow proxy: 25 KB/s at least, between 10 and 60 minutes.
      const ms = Math.min(60 * 60 * 1000, Math.max(10 * 60 * 1000, (m.size / 25000) * 1000));
      const timeout = AbortSignal.timeout(ms);
      // Restarted on every chunk: waiting for the answer and for each next chunk counts.
      const idle = new AbortController();
      let idleTimer = null;
      const awake = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => idle.abort(), idleMs); };
      const all = AbortSignal.any([signal, timeout, idle.signal]);
      const idleText = idleMs >= 1000 ? `${Math.round(idleMs / 1000)}초` : `${idleMs}ms`;
      const fail = (err) => {
        const d = idle.signal.aborted ? `${idleText} 동안 받은 데이터가 없습니다. 인터넷·프록시를 확인하세요`
          : timeout.aborted ? `${Math.round(ms / 60000)}분 안에 끝나지 않음` : fetchDetail(err);
        return new UpdateError('download', isProxyAuth(err) ? proxyAuth : `업데이트 파일을 받지 못했습니다 (${d})`, d);
      };
      awake();
      try {
        let res;
        try { res = await fetch(url, { signal: all, headers }); } catch (err) {
          if (signal.aborted) return;
          throw fail(err);
        }
        if (!res.ok) throw httpError('download', res.status, url, `업데이트 파일을 받지 못했습니다 (HTTP ${res.status})`);
        awake();
        try { await readBody(res, async (d) => { awake(); await onData(d); return !signal.aborted; }, all); } catch (err) {
          if (signal.aborted) return; // stopped on purpose: receive() has the reason
          throw fail(err);
        }
      } finally { clearTimeout(idleTimer); }
    },
  };
}

// opts.tag: this OS's update files (thisTag() unless a test names one).
function source({ channel, fetch, githubBase, allowHttp, idleMs, sshPath, profile, tag = thisTag() }) {
  return channel === 'server' ? serverSource(sshPath, profile, tag) : githubSource(fetch, { base: githubBase, allowHttp, idleMs, tag });
}

// Streams a download into `dest` through `start(onData, signal)`: stops once more bytes arrive than the
// manifest says, then checks the final size. Any failure removes the partial file. onData returns a promise
// while the file is full (until 'drain'), for the source to wait on.
async function receive(start, dest, size, onProgress) {
  const ac = new AbortController();
  let n = 0;
  let failed = null;
  const out = fs.createWriteStream(dest);
  const closed = new Promise((resolve) => out.on('close', resolve));
  out.on('error', (e) => {
    if (!failed) failed = new UpdateError('download', `업데이트 파일을 저장하지 못했습니다 (${oneLine(e.message)})`, e.message);
    ac.abort();
  });
  try {
    await start((d) => {
      if (failed) return;
      n += d.length;
      if (n > size) {
        failed = new UpdateError('download', `업데이트 파일이 manifest에 적힌 크기(${size} 바이트)보다 커서 받기를 멈췄습니다`, `more than ${size} bytes`);
        ac.abort();
        return;
      }
      if (onProgress) onProgress(n, size);
      if (!out.write(d)) return new Promise((resolve) => { out.once('drain', resolve); out.once('close', resolve); });
    }, ac.signal);
  } catch (err) { failed = failed || err; }
  out.end();
  await closed;
  if (!failed && n !== size) failed = new UpdateError('download', `받은 파일 크기가 manifest와 다릅니다 (받음 ${n} / manifest ${size} 바이트)`, `${n}/${size} bytes`);
  if (failed) {
    fs.rmSync(dest, { force: true });
    throw failed;
  }
}

// Windows: antivirus scanning fresh .exe/.dll/.node files makes rename and delete fail for a moment.
async function retry(fn, tries = 20, delayMs = 500) {
  for (let i = 1; ; i++) {
    try { return fn(); } catch (err) {
      if (i >= tries || !['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(err.code)) throw err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

// Asynchronous: fs.rmSync's retries sleep on the main thread, and a folder another work-all still runs
// from (Windows keeps its files locked) froze the app for tens of seconds until Windows killed it.
const rmDir = (d, retries = 10) => fs.promises.rm(d, { recursive: true, force: true, maxRetries: retries, retryDelay: 300 });

// Removes builds older than the newest two, except `keep` (the build running now). A folder still in use
// (an older work-all left running) stays for the next install; this waits at most a few seconds for it.
async function prune(dir, keep = []) {
  const builds = fs.readdirSync(dir).filter((n) => /^\d+$/.test(n)).map(Number).sort((a, b) => b - a);
  const old = builds.slice(2).filter((b) => !keep.includes(b));
  const all = Promise.allSettled(old.map((b) => rmDir(path.join(dir, String(b)), 2)));
  await Promise.race([all, new Promise((r) => setTimeout(r, 3000).unref())]);
}

// Unpacks into versions\<build>\ (via a .partial dir), points current.json at it, keeps two builds.
async function install(tarball, build, tarExe, dir = versions.versionsDir(), { keep = [] } = {}) {
  const target = path.join(dir, String(build));
  const partial = target + '.partial';
  await rmDir(partial);
  fs.mkdirSync(partial, { recursive: true });
  // cwd + file name: a "C:\..." argument could be read as host:path by some tar builds.
  await new Promise((resolve, reject) => execFile(tarExe, ['-xzf', path.basename(tarball), '-C', partial],
    { cwd: path.dirname(tarball), windowsHide: true },
    (e, _out, err) => (e ? reject(new Error(oneLine(err) || e.message)) : resolve()))); // tar's own words
  const info = versions.readBuild(partial);
  if (!fs.existsSync(path.join(partial, 'main.js')) || info.build !== build) {
    await rmDir(partial);
    throw new Error('unpacked build does not match the manifest');
  }
  await rmDir(target);
  await retry(() => fs.renameSync(partial, target));
  versions.writeJson(path.join(dir, 'current.json'), { build });
  await prune(dir, keep);
}

// Why build `m` is not installed here, or null when it is: 'none' (not newer), 'bad' (it failed to start on this
// PC before: installing it again would loop download and restart), 'runtime' (another Electron major).
// The runtime message says where the new installer is: the GitHub release page, or the work server's admin.
function verdict(m, currentBuild, electronVersion, channel = 'github') {
  if (m.build <= currentBuild) return { state: 'none' };
  if (versions.isBad(m.build)) {
    return { state: 'bad', build: m.build, error: `build ${m.build}은 이 PC에서 시작하지 못한 적이 있어 설치하지 않습니다. 더 새 빌드를 기다립니다` };
  }
  if (m.electron && electronVersion && m.electron !== versions.major(electronVersion)) {
    return { state: 'runtime', build: m.build, error: `build ${m.build}은 Electron ${m.electron}용이라 지금 설치본(Electron ${versions.major(electronVersion)})에서는 업데이트할 수 없습니다. `
      + (channel === 'server' ? '작업 서버 관리자에게 새 설치 파일을 받아 설치하세요' : `${GITHUB_PAGE}에서 새 설치 프로그램을 받아 설치하세요`) };
  }
  return null;
}

const STAGE_FALLBACK = {
  manifest: (d) => `업데이트를 확인하지 못했습니다 (${d})`,
  download: (d) => `업데이트 파일을 받지 못했습니다 (${d})`,
  verify: (d) => `받은 파일을 확인하지 못했습니다 (${d})`,
  install: (d) => `설치하지 못했습니다 (${d})`,
};
const asUpdateError = (err, stage) => (err instanceof UpdateError ? err
  : new UpdateError(stage, STAGE_FALLBACK[stage](oneLine(err && err.message)), err && err.message));

// The newest build the channel offers, without downloading. Throws UpdateError (stage 'manifest').
// opts: { channel, fetch, githubBase, allowHttp, sshPath, profile, manifestTimeoutMs }.
async function latest(opts) {
  try { return await source(opts).manifest(opts.manifestTimeoutMs); } catch (err) { throw asUpdateError(err, 'manifest'); }
}

// -> { state: 'none' | 'installed' | 'runtime' | 'bad' | 'notar' | 'failed', build?, error?, stage?, detail? }.
// A failure names its stage ('manifest' | 'download' | 'verify' | 'install'), a Korean `error` and the raw
// `detail`. Never throws. opts: latest()'s plus currentBuild, electronVersion, tarExe, tmpDir, onStep, log.
async function checkAndInstall(opts) {
  const { currentBuild, electronVersion, tarExe, tmpDir, onStep, log = () => {} } = opts;
  let stage = 'manifest';
  try {
    if (onStep) onStep('check');
    const src = source(opts);
    const m = await src.manifest(opts.manifestTimeoutMs);
    const why = verdict(m, currentBuild, electronVersion, opts.channel);
    if (why) { log(`update: build ${m.build}: ${why.state} (running ${currentBuild}, Electron ${electronVersion || '?'})`); return why; }
    if (tarExe.includes(path.sep) && !fs.existsSync(tarExe)) {
      log(`update: ${tarExe} not found`);
      return { state: 'notar', build: m.build, error: `업데이트를 풀 ${tarExe}가 없어 설치할 수 없습니다` };
    }
    stage = 'download'; // from here a local file error is the download's, not the manifest's
    const tarball = path.join(tmpDir, m.file);
    fs.mkdirSync(tmpDir, { recursive: true });
    // A file already there that matches is reused: a failed install does not cost a second download.
    if (!(fs.existsSync(tarball) && fs.statSync(tarball).size === m.size && await sha256File(tarball) === m.sha256)) {
      if (onStep) onStep('download', 0, m.size);
      await receive((onData, signal) => src.download(m, onData, signal), tarball, m.size, (n, total) => onStep && onStep('download', n, total));
      stage = 'verify';
      const sha = await sha256File(tarball);
      if (sha !== m.sha256) {
        fs.rmSync(tarball, { force: true });
        throw new UpdateError('verify', '받은 파일의 SHA-256이 manifest와 다릅니다. 설치하지 않았습니다', `sha256 ${sha.slice(0, 12)}, manifest ${m.sha256.slice(0, 12)}`);
      }
    }
    stage = 'install';
    if (onStep) onStep('install');
    await install(tarball, m.build, tarExe, undefined, { keep: [currentBuild] }); // the running build stays
    fs.rmSync(tarball, { force: true }); // kept when install failed, so the next start skips the download
    log(`update: installed ${m.build} (was ${currentBuild})`);
    return { state: 'installed', build: m.build };
  } catch (err) {
    const e = asUpdateError(err, stage);
    log(`update: ${e.stage} failed: ${oneLine(e.detail || e.message, 300)}`);
    return { state: 'failed', stage: e.stage, error: e.message, detail: oneLine(e.detail) };
  }
}

// 사용 중 자동 업데이트 (설정 > 업데이트, off by default): whether the app may restart into `ready`, the build it
// installed while running, right now. -> { act: 'off' } | { act: 'wait', reason, what? } | { act: 'apply', build }.
// reason: 'none' (nothing installed yet), 'cancelled' (this build's countdown was cancelled: not before the next
// start or a newer build), 'busy' (`what`: the keys of `open` with something a restart would lose: local, ssh,
// rdp, transfer, deploy, unsaved), 'held' (now < holdUntil: the page said its MD editor tab has unsaved text),
// 'active' (someone used the PC in the last idleNeedMs). A confirmed restart (지금 다시 시작, or the countdown
// ran out) passes idleMs: Infinity.
const AUTO_IDLE_MS = 3 * 60 * 1000;
function autoApply({ enabled, ready, cancelled, idleMs, open = {}, idleNeedMs = AUTO_IDLE_MS, now = 0, holdUntil = 0 }) {
  if (!enabled) return { act: 'off' };
  if (!ready) return { act: 'wait', reason: 'none' };
  if (ready === cancelled) return { act: 'wait', reason: 'cancelled' };
  if (now < holdUntil) return { act: 'wait', reason: 'held' };
  const what = Object.keys(open).filter((k) => open[k]);
  if (what.length) return { act: 'wait', reason: 'busy', what };
  if (!(idleMs >= idleNeedMs)) return { act: 'wait', reason: 'active' };
  return { act: 'apply', build: ready };
}

// Whether 사용 중 자동 업데이트 should download and install `available` now. tried: { build, at } of the last
// attempt (retried after retryMs); givenUp: a build that failed twice or that boot.js would not start, left alone
// until a newer one appears.
const AUTO_RETRY_MS = 10 * 60 * 1000;
function autoShouldInstall({ available, ready, cancelled, givenUp, tried, now, retryMs = AUTO_RETRY_MS }) {
  if (!available || available === ready || available === cancelled || available === givenUp) return false;
  return !(tried && tried.build === available && now - tried.at < retryMs);
}

module.exports = { AUTO_IDLE_MS, AUTO_RETRY_MS, autoApply, autoShouldInstall, GITHUB_RELEASES, GITHUB_PAGE, UpdateError, channelOf, useDefaultChannel, prune, DEFAULT_RELEASE, DEFAULT_RELEASES, releaseDir, releaseDirs,
  manifestName, manifestsCommand, pickManifest, parseManifest, fetchManifest, verdict, latest, install, checkAndInstall, sshCat, receive, sha256File };
