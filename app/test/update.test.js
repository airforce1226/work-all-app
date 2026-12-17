'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const versions = require('../lib/versions');
const update = require('../lib/update');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-update-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const fakeSsh = path.join(__dirname, 'fake-ssh');
// The fake server's home, not the real shared folder.
const profile = { ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: {}, update: { path: '~/.work-all-app/release' } };

function makeApp(dir, build, electron = '38') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'main.js'), '// app\n');
  if (build) fs.writeFileSync(path.join(dir, 'build.json'), JSON.stringify({ build, electron }));
}

// Puts a release on the fake server: <home>/.work-all-app/release/{app-<build>.tar.gz,manifest.json}.
function publish(home, build, { electron = '38', corrupt = false } = {}) {
  const src = path.join(root, `src-${build}`);
  makeApp(src, build, electron);
  const rel = path.join(home, '.work-all-app', 'release');
  fs.mkdirSync(rel, { recursive: true });
  const file = `app-${build}.tar.gz`;
  execFileSync('tar', ['-czf', path.join(rel, file), '-C', src, '.']);
  const data = fs.readFileSync(path.join(rel, file));
  const sha = crypto.createHash('sha256').update(data).digest('hex');
  fs.writeFileSync(path.join(rel, 'manifest.json'), JSON.stringify({
    build, file, sha256: corrupt ? '0'.repeat(64) : sha, size: data.length, electron,
  }));
}

test('pick starts the installed build only when it is newer, good and for this Electron', () => {
  const dir = path.join(root, 'pick');
  const bundled = path.join(root, 'bundled');
  makeApp(bundled, 100);
  assert.strictEqual(versions.pick(bundled, '38.8.6', dir), bundled, 'nothing installed');
  makeApp(path.join(dir, '200'), 200);
  versions.writeJson(path.join(dir, 'current.json'), { build: 200 });
  assert.strictEqual(versions.pick(bundled, '38.8.6', dir), path.join(dir, '200'));
  assert.strictEqual(versions.pick(bundled, '39.0.0', dir), bundled, 'other Electron major');
  makeApp(bundled, 300);
  assert.strictEqual(versions.pick(bundled, '38.8.6', dir), bundled, 'the bundled build is newer');
  makeApp(bundled, 100);
  versions.markBad(200, dir);
  assert.strictEqual(versions.pick(bundled, '38.8.6', dir), bundled, 'marked bad');
  fs.writeFileSync(path.join(dir, 'bad.json'), 'null');
  assert.strictEqual(versions.pick(bundled, '38.8.6', dir), path.join(dir, '200'), 'a broken bad.json is ignored');
  const dev = path.join(root, 'dev');
  makeApp(dev, 0);
  assert.strictEqual(versions.pick(dev, '38.8.6', dir), dev, 'a dev checkout runs its own code');
});

test('releaseDir and parseManifest validate what reaches the shell and the disk', () => {
  assert.strictEqual(update.releaseDir({}), "'/srv/work-all/release'");
  assert.deepStrictEqual(update.releaseDirs({}), ["'/srv/work-all/release'", "'/srv/share/.work-all-app/release'"], 'the public folder first');
  assert.deepStrictEqual(update.releaseDirs({ update: { path: '~/rel' } }), ['$HOME/rel'], 'a set path alone');
  assert.doesNotMatch(update.manifestsCommand({}), /"/, 'no double quotes (Windows)');
  const m = (b) => JSON.stringify({ build: b, file: `app-${b}.tar.gz`, sha256: 'a'.repeat(64), size: 10, electron: '38' });
  const picked = update.pickManifest(`WA_DIR=/srv/work-all/release\n${m(5)}\nWA_DIR=/srv/share/.work-all-app/release\n${m(7)}\n`);
  assert.deepStrictEqual([picked.build, picked.dir], [7, '/srv/share/.work-all-app/release'], 'the newest build wins');
  assert.throws(() => update.pickManifest(''), /no readable manifest/);
  assert.throws(() => update.pickManifest(`WA_DIR=/x';y\n${m(5)}\n`), /no readable manifest/, 'an unsafe folder is skipped');
  assert.strictEqual(update.releaseDir({ update: { path: '~/.work-all-app/release' } }), '$HOME/.work-all-app/release');
  assert.strictEqual(update.releaseDir({ update: { path: '/srv/work-all' } }), "'/srv/work-all'");
  assert.throws(() => update.releaseDir({ update: { path: "/x';y" } }));
  assert.throws(() => update.releaseDir({ update: { path: 'relative' } }));
  assert.throws(() => update.parseManifest('{"build":1,"file":"../evil","sha256":"' + '0'.repeat(64) + '","size":1}'));
  assert.throws(() => update.parseManifest('not json'));
});

test('channelOf: the work server only for the tmux user who picked it, GitHub otherwise', () => {
  const on = (channel) => ({ ssh: { host: '192.0.2.20', user: 'kim' }, update: { channel } });
  assert.strictEqual(update.channelOf(on('server'), 'tmux'), 'server');
  assert.strictEqual(update.channelOf(on('server'), 'ssh'), 'github', 'the SSH-session user always uses GitHub');
  assert.strictEqual(update.channelOf(on('github'), 'tmux'), 'github');
  assert.strictEqual(update.channelOf(on(undefined), 'tmux'), 'github', 'the default');
  assert.strictEqual(update.channelOf(on('nightly'), 'tmux'), 'github', 'an unknown value');
  assert.strictEqual(update.channelOf({ ssh: {}, update: { user: 'admin' } }, 'ssh'), 'github', 'an old update.user is ignored');
  assert.strictEqual(update.channelOf(null, 'tmux'), 'github');
});

test('channelOf: an internal build defaults to the work server; a pick and the SSH-session mode still win', (t) => {
  t.after(() => update.useDefaultChannel(undefined));
  const on = (channel) => ({ ssh: { host: 'h', user: 'u' }, update: { channel } });
  update.useDefaultChannel('server');
  assert.strictEqual(update.channelOf(on(undefined), 'tmux'), 'server', 'no pick: the build default');
  assert.strictEqual(update.channelOf({ ssh: {} }, 'tmux'), 'server', 'a profile from a build before the channels');
  assert.strictEqual(update.channelOf(on('nightly'), 'tmux'), 'server', 'an unknown value: the build default');
  assert.strictEqual(update.channelOf(on('github'), 'tmux'), 'github', 'a pick of GitHub stays');
  assert.strictEqual(update.channelOf(on(undefined), 'ssh'), 'github', 'the SSH-session user always uses GitHub');
  update.useDefaultChannel('weird');
  assert.strictEqual(update.channelOf(on(undefined), 'tmux'), 'github', 'an unknown default: GitHub');
});

test('channelOf: an internal build with the company site updates from it; a tmux pick of the work server stays', (t) => {
  t.after(() => { update.useSite(''); update.useDefaultChannel(undefined); });
  const on = (channel) => ({ ssh: { host: '192.0.2.10', user: 'kim' }, update: { channel } });
  const local = { kind: 'local', wsl: { user: 'kim' }, update: { channel: 'server' } };
  update.useSite('https://example.test');
  update.useDefaultChannel('site');
  assert.strictEqual(update.channelOf(on(undefined), 'tmux'), 'site', 'no pick: the site');
  assert.strictEqual(update.channelOf({ ssh: {} }, 'tmux'), 'site', 'a profile from a build before the channels');
  assert.strictEqual(update.channelOf(on('site'), 'tmux'), 'site');
  assert.strictEqual(update.channelOf(on('github'), 'tmux'), 'site', 'an older pick of 정식: the site, not GitHub');
  assert.strictEqual(update.channelOf(on('server'), 'tmux'), 'server', 'a team member who picked 개발');
  assert.strictEqual(update.channelOf(on('server'), 'ssh'), 'site', 'the SSH-session mode never uses the work server');
  assert.strictEqual(update.channelOf(on(undefined), 'ssh'), 'site');
  assert.strictEqual(update.channelOf(local, 'tmux'), 'site', 'a local profile: the site');
  assert.strictEqual(update.channelOf(null, 'tmux'), 'site');
  update.useDefaultChannel('server');
  assert.strictEqual(update.channelOf(on(undefined), 'tmux'), 'server', 'a build default of server still holds for tmux');
  assert.strictEqual(update.channelOf(on(undefined), 'ssh'), 'site');

  update.useSite('');
  update.useDefaultChannel('site');
  assert.strictEqual(update.channelOf(on(undefined), 'tmux'), 'github', 'no site: GitHub as before');
  assert.strictEqual(update.channelOf(local, 'tmux'), 'github', 'no site: a local profile uses GitHub');
  assert.strictEqual(update.channelOf(on('server'), 'tmux'), 'server');
  update.useSite('http://example.test');
  assert.strictEqual(update.channelOf(on(undefined), 'tmux'), 'github', 'a site that is not https is not used');
  update.useSite('https://example.test/');
  assert.strictEqual(update.siteOrigin(), 'https://example.test', 'the origin without a trailing slash');
});

test('channelOf: an internal Mac build has no site channel; a site default or pick means the work server, as before', (t) => {
  const plat = require('../lib/platform').current;
  const tag = plat.updateTag;
  t.after(() => { plat.updateTag = tag; update.useSite(''); update.useDefaultChannel(undefined); });
  const on = (channel) => ({ ssh: { host: '192.0.2.10', user: 'kim' }, update: { channel } });
  plat.updateTag = 'darwin-arm64';
  update.useSite('https://example.test');
  update.useDefaultChannel('site');
  assert.strictEqual(update.siteOrigin(), '', 'settings offer 개발 / 정식 as before');
  assert.strictEqual(update.channelOf(on(undefined), 'tmux'), 'server', 'no pick: the work server, as before');
  assert.strictEqual(update.channelOf({ ssh: {} }, 'tmux'), 'server');
  assert.strictEqual(update.channelOf(on('site'), 'tmux'), 'server', 'a site pick carried over: the work server');
  assert.strictEqual(update.channelOf(on('server'), 'tmux'), 'server');
  assert.strictEqual(update.channelOf(on('github'), 'tmux'), 'github', 'a pick of 정식 stays');
  assert.strictEqual(update.channelOf(on(undefined), 'ssh'), 'github', 'the SSH-session mode: GitHub, as before');
  plat.updateTag = '';
  assert.strictEqual(update.channelOf(on(undefined), 'tmux'), 'site', 'the Windows build of the same site: the site');
  assert.strictEqual(update.siteOrigin(), 'https://example.test');
});

test('site channel: reads <origin>/release/manifest.json; its failures name 사내 서버', async (t) => {
  t.after(() => update.useSite(''));
  update.useSite('https://example.test');
  const urls = [];
  const m = { build: 20261215120000, file: 'app-20261215120000.tar.gz', sha256: 'a'.repeat(64), size: 10, electron: '38' };
  const ok = async (url) => { urls.push(url); return new Response(JSON.stringify(m), { status: 200 }); };
  assert.deepStrictEqual(await update.latest({ channel: 'site', fetch: ok, tag: '' }), m);
  assert.deepStrictEqual(urls, ['https://example.test/release/manifest.json'], 'no query string');

  const down = async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); };
  await assert.rejects(update.latest({ channel: 'site', fetch: down, tag: '' }),
    (e) => e.stage === 'manifest' && /^사내 서버에 연결하지 못했습니다/.test(e.message) && !/GitHub/.test(e.message));
  const none = async () => new Response('Not Found', { status: 404 });
  await assert.rejects(update.latest({ channel: 'site', fetch: none, tag: '' }), (e) => /^사내 서버에 아직 릴리스가 없습니다/.test(e.message));
  const busy = async () => new Response('x', { status: 503 });
  await assert.rejects(update.latest({ channel: 'site', fetch: busy, tag: '' }), (e) => /^사내 서버가 manifest 요청에 HTTP 503/.test(e.message));
  await assert.rejects(update.latest({ channel: 'github', fetch: down, tag: '' }), (e) => /^GitHub에 연결하지 못했습니다/.test(e.message), 'GitHub keeps its name');

  update.useSite('');
  await assert.rejects(update.latest({ channel: 'site', fetch: ok, tag: '' }), (e) => e.stage === 'manifest' && /사내 서버/.test(e.message),
    'a site channel without a site fails instead of going to GitHub');
});

test('verdict: a build for another Electron from the site says to get the installer from the company site', (t) => {
  t.after(() => update.useSite(''));
  update.useSite('https://example.test');
  const v = update.verdict({ build: 30, electron: '99' }, 10, '38.8.6', 'site');
  assert.strictEqual(v.state, 'runtime');
  assert.match(v.error, /https:\/\/example\.test/);
  assert.doesNotMatch(v.error, /github/i);
});

test('checkAndInstall downloads, verifies, installs and keeps two builds', async () => {
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  process.env.WA_TEST_HOME = home;
  const vdir = path.join(root, 'versions');
  process.env.WA_VERSIONS_DIR = vdir;
  const steps = [];
  const run = (currentBuild, electronVersion = '38.8.6') => update.checkAndInstall({ tag: '',
    channel: 'server', sshPath: fakeSsh, profile, currentBuild, electronVersion, tarExe: 'tar', tmpDir: path.join(root, 'tmp'),
    onStep: (s) => steps.push(s),
  });
  try {
    const none = await run(5);
    assert.deepStrictEqual([none.state, none.stage], ['failed', 'manifest'], 'no release on the server yet');
    assert.match(none.error, /작업 서버 localhost의 릴리스 폴더\(\$HOME\/\.work-all-app\/release\)/, 'names the server and the folder');

    publish(home, 10);
    assert.deepStrictEqual(await run(5), { state: 'installed', build: 10 });
    assert.ok(steps.includes('download') && steps.includes('install'));
    assert.deepStrictEqual(versions.readJson(path.join(vdir, 'current.json')), { build: 10 });
    assert.ok(fs.existsSync(path.join(vdir, '10', 'main.js')));
    assert.deepStrictEqual(await run(10), { state: 'none' }, 'up to date');

    publish(home, 11, { electron: '39' });
    const rt = await run(10);
    assert.deepStrictEqual([rt.state, rt.build], ['runtime', 11]);
    assert.match(rt.error, /Electron 39.*작업 서버 관리자에게 새 설치 파일을 받아/, 'the server channel: no GitHub page');

    publish(home, 12, { corrupt: true });
    const bad = await run(10);
    assert.deepStrictEqual([bad.state, bad.stage], ['failed', 'verify']);
    assert.match(bad.error, /SHA-256이 manifest와 다릅니다/);
    assert.deepStrictEqual(versions.readJson(path.join(vdir, 'current.json')), { build: 10 }, 'unchanged');

    // A build that failed to start here is not installed again.
    publish(home, 13);
    versions.markBad(13, vdir);
    assert.deepStrictEqual(await run(10).then((r) => [r.state, r.build]), ['bad', 13]);
    assert.deepStrictEqual(versions.readJson(path.join(vdir, 'current.json')), { build: 10 });
    assert.deepStrictEqual(await update.checkAndInstall({ tag: '', channel: 'server', sshPath: fakeSsh, profile, currentBuild: 10, tarExe: path.join(root, 'no', 'tar'),
      tmpDir: path.join(root, 'tmp') }).then((r) => r.state), 'bad');

    publish(home, 15);
    assert.deepStrictEqual((await update.checkAndInstall({ tag: '', channel: 'server', sshPath: fakeSsh, profile, currentBuild: 10, tarExe: path.join(root, 'no', 'tar'),
      tmpDir: path.join(root, 'tmp') })).state, 'notar', 'no download without tar');
    publish(home, 13);
    fs.writeFileSync(path.join(vdir, 'bad.json'), '[]');
    await run(10);
    publish(home, 14);
    await run(13);
    assert.ok(!fs.readdirSync(path.join(root, 'tmp')).some((n) => n.endsWith('.tar.gz')), 'tarballs removed after install');
    assert.deepStrictEqual(fs.readdirSync(vdir).filter((n) => /^\d+$/.test(n)).sort(), ['13', '14'], 'older builds removed');
    // The running build is kept even when it is not among the newest two.
    for (const b of ['7', '8', '9']) fs.mkdirSync(path.join(vdir, b), { recursive: true });
    await update.prune(vdir, [8]);
    assert.deepStrictEqual(fs.readdirSync(vdir).filter((n) => /^\d+$/.test(n)).sort(), ['13', '14', '8'], 'the running build stays');
  } finally {
    delete process.env.WA_VERSIONS_DIR;
  }
});

// A tarball of build `build` and its manifest, as the GitHub release holds them.
function release(build, { electron = '38', bulk = 0 } = {}) {
  const src = path.join(root, `gh-src-${build}`);
  makeApp(src, build, electron);
  if (bulk) fs.writeFileSync(path.join(src, 'bulk.bin'), crypto.randomBytes(bulk)); // more than a write buffer
  const tgz = path.join(root, `gh-${build}.tar.gz`);
  execFileSync('tar', ['-czf', tgz, '-C', src, '.']);
  const data = fs.readFileSync(tgz);
  const manifest = { build, file: `app-${build}.tar.gz`, sha256: crypto.createHash('sha256').update(data).digest('hex'), size: data.length, electron };
  return { data, manifest };
}

// Stands in for GitHub: /rel/<name> on one port answers 302 to /assets/<name> on another, which serves `files`.
async function fakeGithub() {
  const http = require('http');
  const files = {};
  const hits = [];
  const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)); });
  const assets = await listen((req, res) => {
    hits.push(`assets ${req.url}`);
    const f = files[req.url.replace(/^\/assets\//, '')];
    if (f === undefined) { res.writeHead(404); res.end('Not Found'); return; }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(f);
  });
  const front = await listen((req, res) => {
    hits.push(`front ${req.url}`);
    res.writeHead(302, { Location: `http://127.0.0.1:${assets.address().port}/assets/${req.url.replace(/^\/rel\//, '')}` });
    res.end();
  });
  return {
    files, hits, base: `http://127.0.0.1:${front.address().port}/rel`,
    close: () => Promise.all([front, assets].map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); }))),
  };
}

test('github channel: manifest and tarball through a redirect, then installed', async () => {
  const gh = await fakeGithub();
  const vdir = path.join(root, 'gh-versions');
  process.env.WA_VERSIONS_DIR = vdir;
  const opts = { tag: '', channel: 'github', fetch: globalThis.fetch, githubBase: gh.base, allowHttp: true, currentBuild: 10, electronVersion: '38.8.6',
    tarExe: 'tar', tmpDir: path.join(root, 'gh-tmp') };
  try {
    const { data, manifest } = release(20, { bulk: 4 * 1024 * 1024 });
    gh.files['manifest.json'] = JSON.stringify(manifest);
    gh.files['app-20.tar.gz'] = data;
    assert.strictEqual((await update.latest(opts)).build, 20, 'latest reads the manifest only');
    gh.hits.length = 0;
    const steps = [];
    const logs = [];
    assert.deepStrictEqual(await update.checkAndInstall({ ...opts, onStep: (st) => steps.push(st), log: (l) => logs.push(l) }), { state: 'installed', build: 20 });
    assert.deepStrictEqual(gh.hits, ['front /rel/manifest.json', 'assets /assets/manifest.json', 'front /rel/app-20.tar.gz', 'assets /assets/app-20.tar.gz'],
      'each request followed one redirect to the other port');
    assert.deepStrictEqual([...new Set(steps)], ['check', 'download', 'install']);
    assert.deepStrictEqual(versions.readJson(path.join(vdir, 'current.json')), { build: 20 });
    assert.ok(fs.existsSync(path.join(vdir, '20', 'main.js')));
    assert.ok(logs.some((l) => /installed 20/.test(l)));
    assert.deepStrictEqual(await update.checkAndInstall({ ...opts, currentBuild: 20 }), { state: 'none' }, 'up to date');
  } finally {
    delete process.env.WA_VERSIONS_DIR;
    await gh.close();
  }
});

test('github channel: every failure names its stage and says what to do', async () => {
  const gh = await fakeGithub();
  const vdir = path.join(root, 'gh-fail-versions');
  process.env.WA_VERSIONS_DIR = vdir;
  const logs = [];
  const opts = { tag: '', channel: 'github', fetch: globalThis.fetch, githubBase: gh.base, allowHttp: true, currentBuild: 10, electronVersion: '38.8.6',
    tarExe: 'tar', tmpDir: path.join(root, 'gh-fail-tmp'), log: (l) => logs.push(l) };
  const run = (o = {}) => update.checkAndInstall({ ...opts, ...o });
  const put = (manifest, data) => { gh.files['manifest.json'] = typeof manifest === 'string' ? manifest : JSON.stringify(manifest); gh.files[manifest.file] = data; };
  const failed = async (stage, re, o) => {
    const r = await run(o);
    assert.deepStrictEqual([r.state, r.stage], ['failed', stage], JSON.stringify(r));
    assert.match(r.error, re);
    assert.doesNotMatch(r.detail, /\n/, 'the detail is one line');
    return r;
  };
  try {
    await failed('manifest', /GitHub에 아직 릴리스가 없습니다/);
    assert.ok(logs.some((l) => /^update: manifest failed: HTTP 404/.test(l)), 'the log names the stage');

    gh.files['manifest.json'] = '{"build": 21,';
    await failed('manifest', /manifest 형식이 올바르지 않습니다/);
    gh.files['manifest.json'] = JSON.stringify({ build: 21, file: '../evil', sha256: '0'.repeat(64), size: 1 });
    await failed('manifest', /manifest 형식이 올바르지 않습니다 \(manifest: bad file name\)/);
    gh.files['manifest.json'] = ' '.repeat(70 * 1024);
    await failed('manifest', /64 KB보다 큼/);

    const closed = await new Promise((resolve) => { const s = require('http').createServer(); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); }); });
    const refused = await failed('manifest', /GitHub에 연결하지 못했습니다\. 인터넷·프록시·방화벽을 확인하세요 \(ECONNREFUSED\)/, { githubBase: `http://127.0.0.1:${closed}/rel` });
    assert.strictEqual(refused.detail, 'ECONNREFUSED');
    await failed('manifest', /https가 아닙니다/, { allowHttp: false });
    // undici turns a real 407 into a network error (fetch spec), Chromium may too: both forms are covered.
    const proxy = (name) => async (url, init) => (url.endsWith(name) ? new Response(null, { status: 407 }) : globalThis.fetch(url, init));
    await failed('manifest', /^프록시 인증이 필요합니다\. 프록시 설정을 확인하세요$/, { fetch: proxy('manifest.json') });
    const authErr = async () => { throw new Error('net::ERR_PROXY_AUTH_UNSUPPORTED'); };
    await failed('manifest', /^프록시 인증이 필요합니다/, { fetch: authErr });

    const { data, manifest } = release(21);
    put({ ...manifest, size: data.length - 10 }, data);
    await failed('download', /manifest에 적힌 크기\(\d+ 바이트\)보다 커서 받기를 멈췄습니다/);
    put({ ...manifest, size: data.length + 10 }, data);
    await failed('download', /받은 파일 크기가 manifest와 다릅니다/);
    put(manifest, undefined);
    await failed('download', /업데이트 파일을 받지 못했습니다 \(HTTP 404\)/);
    put(manifest, data);
    await failed('download', /^프록시 인증이 필요합니다/, { fetch: proxy('app-21.tar.gz') });
    const notDir = path.join(root, 'gh-not-a-dir');
    fs.writeFileSync(notDir, '');
    await failed('download', /ENOTDIR|EEXIST/, { tmpDir: path.join(notDir, 'tmp') });
    assert.ok(!fs.readdirSync(opts.tmpDir).length, 'no partial file is left');

    put({ ...manifest, sha256: 'f'.repeat(64) }, data);
    await failed('verify', /받은 파일의 SHA-256이 manifest와 다릅니다\. 설치하지 않았습니다/);
    assert.ok(!fs.existsSync(path.join(opts.tmpDir, manifest.file)), 'the bad file is removed');

    const junk = Buffer.from('not a tarball at all');
    put({ ...manifest, sha256: crypto.createHash('sha256').update(junk).digest('hex'), size: junk.length }, junk);
    await failed('install', /^설치하지 못했습니다 \(/);
    assert.ok(!fs.existsSync(path.join(vdir, 'current.json')), 'nothing installed');

    put({ ...manifest, electron: '39' }, data);
    const rt = await run();
    assert.deepStrictEqual([rt.state, rt.build], ['runtime', 21]);
    assert.match(rt.error, /github\.com\/airforce1226\/work-all-releases\/releases\/latest에서 새 설치 프로그램/);

    await assert.rejects(update.latest({ ...opts, githubBase: `http://127.0.0.1:${closed}/rel` }), (e) => e.stage === 'manifest');
  } finally {
    delete process.env.WA_VERSIONS_DIR;
    await gh.close();
  }
});

test('github channel: a download that stops sending is dropped after the idle time', async () => {
  const http = require('http');
  const { data, manifest } = release(22);
  // Sends the headers and part of the file, then nothing (the connection stays open).
  const server = await new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (req.url.endsWith('manifest.json')) { res.end(JSON.stringify(manifest)); return; }
      res.writeHead(200, { 'Content-Length': data.length });
      res.write(data.subarray(0, 100));
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const tmpDir = path.join(root, 'gh-idle-tmp');
  const opts = { tag: '', channel: 'github', githubBase: `http://127.0.0.1:${server.address().port}/rel`, allowHttp: true, idleMs: 300,
    currentBuild: 10, electronVersion: '38.8.6', tarExe: 'tar', tmpDir };
  try {
    const t0 = Date.now();
    const r = await update.checkAndInstall({ ...opts, fetch: globalThis.fetch });
    assert.deepStrictEqual([r.state, r.stage], ['failed', 'download'], JSON.stringify(r));
    assert.match(r.error, /300ms 동안 받은 데이터가 없습니다/);
    assert.ok(Date.now() - t0 < 5000, 'dropped at once, not after the total timeout');
    assert.ok(!fs.existsSync(path.join(tmpDir, manifest.file)), 'the partial file is removed');

    // A fetch whose body ignores the abort (as Electron's net.fetch might): the read is given up all the same.
    const deaf = async (url) => (url.endsWith('manifest.json') ? new Response(JSON.stringify(manifest))
      : new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(data.subarray(0, 100))); }, pull: () => new Promise(() => {}) })));
    const r2 = await update.checkAndInstall({ ...opts, fetch: deaf });
    assert.deepStrictEqual([r2.state, r2.stage], ['failed', 'download'], JSON.stringify(r2));
    assert.match(r2.error, /받은 데이터가 없습니다/);
  } finally {
    await new Promise((r) => { server.closeAllConnections(); server.close(r); });
  }
});

test('autoApply: restarts into the ready build only when on, idle long enough and nothing local would be lost', () => {
  const idle = update.AUTO_IDLE_MS;
  const base = { enabled: true, ready: 42, cancelled: null, idleMs: idle, open: { local: 0, ssh: 0, rdp: 0, transfer: 0, deploy: 0, unsaved: 0 } };
  assert.deepStrictEqual(update.autoApply(base), { act: 'apply', build: 42 });
  assert.deepStrictEqual(update.autoApply({ ...base, enabled: false }), { act: 'off' });
  assert.deepStrictEqual(update.autoApply({ ...base, ready: null }), { act: 'wait', reason: 'none' });
  assert.deepStrictEqual(update.autoApply({ ...base, cancelled: 42 }), { act: 'wait', reason: 'cancelled' });
  // A cancel holds only that build: a newer one goes ahead.
  assert.deepStrictEqual(update.autoApply({ ...base, ready: 43, cancelled: 42 }), { act: 'apply', build: 43 });
  assert.deepStrictEqual(update.autoApply({ ...base, idleMs: idle - 1 }), { act: 'wait', reason: 'active' });
  assert.deepStrictEqual(update.autoApply({ ...base, idleMs: undefined }), { act: 'wait', reason: 'active' });
  assert.deepStrictEqual(update.autoApply({ ...base, open: { ...base.open, ssh: 2, transfer: 1 } }), { act: 'wait', reason: 'busy', what: ['ssh', 'transfer'] });
  // Something open outweighs a confirmed restart; a confirmed one ignores the idle time.
  assert.deepStrictEqual(update.autoApply({ ...base, idleMs: Infinity, open: { unsaved: 1 } }), { act: 'wait', reason: 'busy', what: ['unsaved'] });
  assert.deepStrictEqual(update.autoApply({ ...base, idleMs: Infinity }), { act: 'apply', build: 42 });
  assert.deepStrictEqual(update.autoApply({ ...base, idleMs: 1000, idleNeedMs: 500 }), { act: 'apply', build: 42 });
  // The page's unsaved MD tab holds it for a while, then it asks again.
  assert.deepStrictEqual(update.autoApply({ ...base, now: 1000, holdUntil: 2000 }), { act: 'wait', reason: 'held' });
  assert.deepStrictEqual(update.autoApply({ ...base, now: 2000, holdUntil: 2000 }), { act: 'apply', build: 42 });
});

test('autoShouldInstall: once per build, retried after a while, never for a ready, cancelled or given-up build', () => {
  const base = { available: 42, ready: null, cancelled: null, givenUp: null, tried: null, now: 1e9 };
  assert.strictEqual(update.autoShouldInstall(base), true);
  assert.strictEqual(update.autoShouldInstall({ ...base, available: null }), false);
  assert.strictEqual(update.autoShouldInstall({ ...base, ready: 42 }), false);
  assert.strictEqual(update.autoShouldInstall({ ...base, cancelled: 42 }), false);
  assert.strictEqual(update.autoShouldInstall({ ...base, givenUp: 42 }), false);
  assert.strictEqual(update.autoShouldInstall({ ...base, givenUp: 41, ready: 41 }), true, 'a newer build goes ahead');
  assert.strictEqual(update.autoShouldInstall({ ...base, tried: { build: 42, at: base.now - 1000 } }), false);
  assert.strictEqual(update.autoShouldInstall({ ...base, tried: { build: 42, at: base.now - update.AUTO_RETRY_MS } }), true);
  assert.strictEqual(update.autoShouldInstall({ ...base, tried: { build: 41, at: base.now } }), true);
});

test('another OS reads its own update files; Windows keeps the names every installed PC reads', () => {
  const mac = 'darwin-arm64';
  assert.strictEqual(update.manifestName(''), 'manifest.json');
  assert.strictEqual(update.manifestName(mac), 'manifest-darwin-arm64.json');
  assert.throws(() => update.manifestName("x';y"), /bad update tag/);
  assert.strictEqual(update.manifestsCommand({}),
    "for d in '/srv/work-all/release' '/srv/share/.work-all-app/release'; do [ -r $d/manifest.json ] && { echo WA_DIR=$d; cat $d/manifest.json; echo; }; done; exit 0",
    'the Windows command, unchanged');
  assert.deepStrictEqual(update.releaseDirs({}, mac), ["'/srv/work-all/release'/darwin-arm64", "'/srv/share/.work-all-app/release'/darwin-arm64"]);
  assert.deepStrictEqual(update.releaseDirs({ update: { path: '~/rel' } }, mac), ['$HOME/rel/darwin-arm64']);
  const m = (file) => JSON.stringify({ build: 5, file, sha256: 'a'.repeat(64), size: 10, electron: '38' });
  assert.strictEqual(update.parseManifest(m('app-5-darwin-arm64.tar.gz'), mac).file, 'app-5-darwin-arm64.tar.gz');
  assert.throws(() => update.parseManifest(m('app-5.tar.gz'), mac), /bad file name/, 'a Mac refuses the Windows bundle');
  assert.throws(() => update.parseManifest(m('app-5-darwin-arm64.tar.gz')), /bad file name/, 'Windows refuses the Mac bundle');
  assert.throws(() => update.parseManifest(m('app-5-win32-x64.tar.gz'), mac), /bad file name/);
  const picked = update.pickManifest(`WA_DIR=/srv/work-all/release/darwin-arm64\n${m('app-5-darwin-arm64.tar.gz')}\n`, mac);
  assert.deepStrictEqual([picked.build, picked.dir], [5, '/srv/work-all/release/darwin-arm64']);
});

test('a Mac updates from <folder>/darwin-arm64 on the work server and manifest-darwin-arm64.json on GitHub', async () => {
  const mac = 'darwin-arm64';
  const home = path.join(root, 'mac-home');
  fs.mkdirSync(home);
  process.env.WA_TEST_HOME = home;
  process.env.WA_VERSIONS_DIR = path.join(root, 'mac-versions');
  const gh = await fakeGithub();
  const base = { currentBuild: 10, electronVersion: '38.8.6', tarExe: 'tar', tag: mac };
  try {
    const none = await update.checkAndInstall({ ...base, channel: 'server', sshPath: fakeSsh, profile, tmpDir: path.join(root, 'mac-tmp') });
    assert.deepStrictEqual([none.state, none.stage], ['failed', 'manifest'], 'no Mac build yet');
    assert.match(none.error, /\.work-all-app\/release\/darwin-arm64/, 'names the Mac folder');
    publish(home, 20); // a Windows build next to it is not taken
    assert.strictEqual((await update.checkAndInstall({ ...base, channel: 'server', sshPath: fakeSsh, profile, tmpDir: path.join(root, 'mac-tmp') })).state, 'failed');

    const { data, manifest } = release(21);
    const file = 'app-21-darwin-arm64.tar.gz';
    const rel = path.join(home, '.work-all-app', 'release', mac);
    fs.mkdirSync(rel, { recursive: true });
    fs.writeFileSync(path.join(rel, file), data);
    fs.writeFileSync(path.join(rel, 'manifest.json'), JSON.stringify({ ...manifest, file }));
    assert.deepStrictEqual(await update.checkAndInstall({ ...base, channel: 'server', sshPath: fakeSsh, profile, tmpDir: path.join(root, 'mac-tmp') }), { state: 'installed', build: 21 });

    const r22 = release(22);
    gh.files['manifest.json'] = JSON.stringify(manifest); // the Windows one
    gh.files['manifest-darwin-arm64.json'] = JSON.stringify({ ...r22.manifest, file: 'app-22-darwin-arm64.tar.gz' });
    gh.files['app-22-darwin-arm64.tar.gz'] = r22.data;
    gh.hits.length = 0;
    assert.deepStrictEqual(await update.checkAndInstall({ ...base, currentBuild: 21, channel: 'github', fetch: globalThis.fetch, githubBase: gh.base, allowHttp: true,
      tmpDir: path.join(root, 'mac-gh-tmp') }), { state: 'installed', build: 22 });
    assert.deepStrictEqual(gh.hits.filter((h) => h.startsWith('front')), ['front /rel/manifest-darwin-arm64.json', 'front /rel/app-22-darwin-arm64.tar.gz']);
  } finally {
    delete process.env.WA_TEST_HOME;
    delete process.env.WA_VERSIONS_DIR;
    await gh.close();
  }
});

test('channelOf: a local profile (the work-all WSL distro) always updates from GitHub', (t) => {
  t.after(() => update.useDefaultChannel(undefined));
  const local = { kind: 'local', wsl: { distro: 'work-all', user: 'leejh' }, update: { channel: 'server' } };
  assert.strictEqual(update.channelOf(local, 'tmux'), 'github');
  update.useDefaultChannel('server');
  assert.strictEqual(update.channelOf({ ...local, update: undefined }, 'tmux'), 'github', 'an internal build\'s default too');
});

// --- outside the company network: the site through AI Flow's relay, signed (viaRelay) ----------------------------
const signingKeys = () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, pem: publicKey.export({ type: 'spki', format: 'pem' }) };
};
const sigOf = (bytes, key) => crypto.sign(null, Buffer.from(bytes), key).toString('base64') + '\n';

test('manifestSignature: the Ed25519 signature over the exact manifest bytes, nothing else', () => {
  const { privateKey, pem } = signingKeys();
  const key = update.releaseKeyOf(pem);
  const raw = Buffer.from('{ "build": 20 }\n');
  assert.doesNotThrow(() => update.manifestSignature(raw, Buffer.from(sigOf(raw, privateKey)), key));
  assert.throws(() => update.manifestSignature(Buffer.from('{ "build": 21 }\n'), Buffer.from(sigOf(raw, privateKey)), key),
    (e) => e.stage === 'manifest' && /서명이 맞지 않아 설치하지 않습니다/.test(e.message), 'one changed byte');
  assert.throws(() => update.manifestSignature(raw, Buffer.from(sigOf(raw, signingKeys().privateKey)), key), /서명이 맞지 않아/, 'another key');
  for (const bad of ['', 'not base64', sigOf(raw, privateKey).replace(/==\n$/, '\n'), Buffer.alloc(65).toString('base64')]) {
    assert.throws(() => update.manifestSignature(raw, Buffer.from(bad), key), /서명의 형식이 올바르지 않아/, JSON.stringify(bad));
  }
  for (const none of ['', 'x', crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' })]) {
    assert.throws(() => update.releaseKeyOf(none), (e) => e.stage === 'manifest' && /^업데이트 서명 키가 설정되지 않았습니다/.test(e.message));
  }
  // The committed key is a usable Ed25519 public key, so relay updates are not refused for want of one.
  assert.doesNotThrow(() => update.releaseKeyOf(require('../lib/release-key').RELEASE_PUBLIC_KEY));
});

// The site (https://site.test, unreachable unless `siteUp`) and AI Flow (https://flow.test) as one fetch.
function outsideNet({ files = {}, siteUp = false, relayStatus = 200 } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, auth: (init.headers || {}).Authorization || '', redirect: init.redirect });
    if (url.startsWith('https://site.test/')) {
      if (!siteUp) throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
      return new Response('x', { status: 503 });
    }
    const prefix = `https://flow.test${update.RELAY_PATH}/`;
    if (!url.startsWith(prefix)) throw new Error(`unexpected ${url}`);
    if (relayStatus !== 200) return new Response('{}', { status: relayStatus });
    const f = files[url.slice(prefix.length)];
    return f === undefined ? new Response('Not Found', { status: 404 }) : new Response(f, { status: 200 });
  };
  return { fetch, calls };
}

test('site channel: an unreachable site falls back to AI Flow\'s relay with the Bearer credential, signed, then installs', async (t) => {
  t.after(() => update.useSite(''));
  update.useSite('https://site.test');
  const { privateKey, pem } = signingKeys();
  const { data, manifest } = release(30);
  const text = JSON.stringify({ ...manifest, edition: 'internal' });
  const files = { 'manifest.json': text, 'manifest.json.sig': sigOf(text, privateKey), 'app-30.tar.gz': data };
  const net = outsideNet({ files });
  const vdir = path.join(root, 'relay-versions');
  process.env.WA_VERSIONS_DIR = vdir;
  const relay = () => ({ origin: 'https://flow.test', token: 'aps_workall_signin_abc' });
  const opts = { tag: '', channel: 'site', fetch: net.fetch, relay, releaseKey: pem, currentBuild: 10, electronVersion: '38.8.6', tarExe: 'tar',
    tmpDir: path.join(root, 'relay-tmp') };
  try {
    assert.deepStrictEqual(await update.checkAndInstall(opts), { state: 'installed', build: 30 });
    const base = `https://flow.test${update.RELAY_PATH}`;
    assert.deepStrictEqual(net.calls.map((c) => c.url), ['https://site.test/release/manifest.json', `${base}/manifest.json`, `${base}/manifest.json.sig`, `${base}/app-30.tar.gz`]);
    assert.strictEqual(net.calls[0].auth, '', 'the site never gets the AI Flow credential');
    assert.ok(net.calls.slice(1).every((c) => c.auth === 'Bearer aps_workall_signin_abc'), 'every relay request carries the Bearer');
    assert.ok(net.calls.slice(1).every((c) => c.redirect === 'error'), 'and never follows a redirect');
    assert.strictEqual(net.calls[0].redirect, undefined, 'the site path is unchanged');
    assert.deepStrictEqual(versions.readJson(path.join(vdir, 'current.json')), { build: 30 });
  } finally { delete process.env.WA_VERSIONS_DIR; }
});

test('site channel: the relay refuses a manifest whose signature is missing, wrong or not checkable', async (t) => {
  t.after(() => update.useSite(''));
  update.useSite('https://site.test');
  const { privateKey, pem } = signingKeys();
  const text = JSON.stringify({ build: 31, file: 'app-31.tar.gz', sha256: 'a'.repeat(64), size: 10, electron: '38', edition: 'internal' });
  const relay = () => ({ origin: 'https://flow.test', token: 't' });
  const latest = (files, releaseKey = pem) => update.latest({ tag: '', channel: 'site', fetch: outsideNet({ files }).fetch, relay, releaseKey, sigRetryMs: 0 });
  const fails = (re) => (e) => e.stage === 'manifest' && /^사내 서버에 연결하지 못해 AI Flow로 받으려 했지만 받지 못했습니다/.test(e.message) && re.test(e.message);
  assert.strictEqual((await latest({ 'manifest.json': text, 'manifest.json.sig': sigOf(text, privateKey) })).build, 31);
  await assert.rejects(latest({ 'manifest.json': text }), fails(/AI Flow에서 받은 업데이트에 서명이 없어/));
  await assert.rejects(latest({ 'manifest.json': text.replace('31', '32').replace('31', '32'), 'manifest.json.sig': sigOf(text, privateKey) }), fails(/서명이 맞지 않아/));
  await assert.rejects(latest({ 'manifest.json': text, 'manifest.json.sig': 'x'.repeat(2000) }), fails(/서명의 형식이 올바르지 않아/));
  const publicOne = JSON.stringify({ build: 31, file: 'app-31.tar.gz', sha256: 'a'.repeat(64), size: 10, electron: '38' });
  await assert.rejects(latest({ 'manifest.json': publicOne, 'manifest.json.sig': sigOf(publicOne, privateKey) }), fails(/사내용 빌드가 아니라 설치하지 않습니다/),
    'a signed manifest without "edition": "internal" (a public build) is refused on the relay');
  const net = outsideNet({ files: { 'manifest.json': text, 'manifest.json.sig': sigOf(text, privateKey) } });
  await assert.rejects(update.latest({ tag: '', channel: 'site', fetch: net.fetch, relay, releaseKey: '' }), fails(/업데이트 서명 키가 설정되지 않았습니다/));
  assert.deepStrictEqual(net.calls.map((c) => c.url), ['https://site.test/release/manifest.json'], 'no key: AI Flow is not even asked');
});

test('site channel: only a site that never answered goes to the relay, and only with a credential', async (t) => {
  t.after(() => update.useSite(''));
  update.useSite('https://site.test');
  const { privateKey, pem } = signingKeys();
  const text = JSON.stringify({ build: 33, file: 'app-33.tar.gz', sha256: 'a'.repeat(64), size: 10, electron: '38', edition: 'internal' });
  const files = { 'manifest.json': text, 'manifest.json.sig': sigOf(text, privateKey) };
  const relay = () => ({ origin: 'https://flow.test', token: 't' });
  const answered = outsideNet({ files, siteUp: true });
  await assert.rejects(update.latest({ tag: '', channel: 'site', fetch: answered.fetch, relay, releaseKey: pem }), /: 사내 서버가 manifest 요청에 HTTP 503/);
  assert.strictEqual(answered.calls.length, 1, 'an HTTP answer from the site is believed');
  const proxy = async () => { throw new TypeError('fetch failed', { cause: { message: 'net::ERR_PROXY_AUTH_REQUESTED' } }); };
  await assert.rejects(update.latest({ tag: '', channel: 'site', fetch: proxy, relay, releaseKey: pem }), /: 프록시 인증이 필요합니다/, 'the proxy asking for a login is not an outside network');
  for (const none of [() => null, () => ({ origin: 'https://flow.test', token: '' }), () => ({ origin: 'http://flow.test', token: 't' }), () => { throw new Error('x'); }]) {
    const net = outsideNet({ files });
    await assert.rejects(update.latest({ tag: '', channel: 'site', fetch: net.fetch, relay: none, releaseKey: pem }), /: 사내 서버에 연결하지 못했습니다/);
    assert.strictEqual(net.calls.length, 1);
  }
  const net = outsideNet({ files });
  await assert.rejects(update.latest({ tag: '', channel: 'site', fetch: net.fetch, releaseKey: pem }), /: 사내 서버에 연결하지 못했습니다/, 'no relay given: the site as before');
  assert.strictEqual(net.calls.length, 1);
});

test('site channel: a 401 or 403 from the relay says to sign in to AI Flow again; only a 401 drops the credential', async (t) => {
  t.after(() => update.useSite(''));
  update.useSite('https://site.test');
  const { pem } = signingKeys();
  for (const status of [401, 403]) {
    let dropped = 0;
    const relay = () => ({ origin: 'https://flow.test', token: 't', refused: () => { dropped++; } });
    await assert.rejects(update.latest({ tag: '', channel: 'site', fetch: outsideNet({ relayStatus: status }).fetch, relay, releaseKey: pem }),
      (e) => new RegExp(`설정 › 업데이트에서 AI Flow 로그인을 누르세요 \\(HTTP ${status}\\)`).test(e.message) && e.detail.includes(`relay: HTTP ${status}`));
    assert.strictEqual(dropped, status === 401 ? 1 : 0, 'a 403 may be a proxy\'s or a firewall\'s: the token stays');
  }
  let dropped = 0;
  const relay = () => ({ origin: 'https://flow.test', token: 't', refused: () => { dropped++; } });
  await assert.rejects(update.latest({ tag: '', channel: 'site', fetch: outsideNet({ relayStatus: 502 }).fetch, relay, releaseKey: pem }), /AI Flow가 manifest 요청에 HTTP 502/);
  assert.strictEqual(dropped, 0, 'another failure keeps the credential');
});

test('site channel: a refused device credential is tried once more with the stored sign-in token', async (t) => {
  t.after(() => update.useSite(''));
  update.useSite('https://site.test');
  const { privateKey, pem } = signingKeys();
  const text = JSON.stringify({ build: 34, file: 'app-34.tar.gz', sha256: 'a'.repeat(64), size: 10, electron: '38', edition: 'internal' });
  const files = { 'manifest.json': text, 'manifest.json.sig': sigOf(text, privateKey) };
  const net = outsideNet({ files });
  const fetch = async (url, init) => (/Bearer aps_agent_device_/.test((init.headers || {}).Authorization || '') ? (net.calls.push({ url, auth: init.headers.Authorization }), new Response('{}', { status: 403 })) : net.fetch(url, init));
  let dropped = 0;
  const relay = () => [{ origin: 'https://flow.test', token: 'aps_agent_device_1' }, { origin: 'https://flow.test', token: 'aps_workall_signin_2', refused: () => { dropped++; } }];
  assert.strictEqual((await update.latest({ tag: '', channel: 'site', fetch, relay, releaseKey: pem })).build, 34);
  assert.deepStrictEqual(net.calls.slice(1).map((c) => c.auth), ['Bearer aps_agent_device_1', 'Bearer aps_workall_signin_2', 'Bearer aps_workall_signin_2']);
  assert.strictEqual(dropped, 0);
  // Both refused: reported once, pointing to 설정 › 업데이트; a failure other than 401/403 does not try the next one.
  const both = outsideNet({ relayStatus: 401 });
  await assert.rejects(update.latest({ tag: '', channel: 'site', fetch: both.fetch, relay, releaseKey: pem }), /설정 › 업데이트에서 AI Flow 로그인/);
  assert.strictEqual(both.calls.length, 3, 'the site, then each credential once');
  assert.strictEqual(dropped, 1, 'only the sign-in token is dropped');
  const down = outsideNet({ relayStatus: 502 });
  await assert.rejects(update.latest({ tag: '', channel: 'site', fetch: down.fetch, relay, releaseKey: pem }), /HTTP 502/);
  assert.strictEqual(down.calls.length, 2);
});

test('site channel: the start-up check leaves a site that ran out of time to the background check (relayAfterTimeout)', async (t) => {
  t.after(() => update.useSite(''));
  update.useSite('https://site.test');
  const { privateKey, pem } = signingKeys();
  const text = JSON.stringify({ build: 35, file: 'app-35.tar.gz', sha256: 'a'.repeat(64), size: 10, electron: '38', edition: 'internal' });
  const files = { 'manifest.json': text, 'manifest.json.sig': sigOf(text, privateKey) };
  const relay = () => ({ origin: 'https://flow.test', token: 't' });
  // A site request that never answers. A real one holds its socket open, which keeps the process alive until the
  // timeout aborts it; AbortSignal.timeout's own timer does not (unref'd), so on Node 22 a bare pending promise let
  // the event loop empty and the test runner cancelled the test (CI only: Node 24 here kept it alive). The interval
  // stands in for the socket.
  const hang = (inner) => async (url, init) => (url.startsWith('https://site.test/')
    ? new Promise((_, reject) => {
      const socket = setInterval(() => {}, 1000);
      init.signal.addEventListener('abort', () => { clearInterval(socket); reject(init.signal.reason); }, { once: true });
    }) : inner(url, init));
  const slow = outsideNet({ files });
  await assert.rejects(update.latest({ tag: '', channel: 'site', fetch: hang(slow.fetch), relay, releaseKey: pem, manifestTimeoutMs: 30, relayAfterTimeout: false }),
    /사내 서버가 0초 안에 답하지 않았습니다/);
  assert.strictEqual(slow.calls.length, 0, 'no relay at start-up after a timeout');
  assert.strictEqual((await update.latest({ tag: '', channel: 'site', fetch: hang(slow.fetch), relay, releaseKey: pem, manifestTimeoutMs: 30 })).build, 35, 'the background check does');
  const gone = outsideNet({ files });
  assert.strictEqual((await update.latest({ tag: '', channel: 'site', fetch: gone.fetch, relay, releaseKey: pem, relayAfterTimeout: false })).build, 35,
    'a site that cannot be reached at all goes to the relay at start-up too');
});

test('site channel: a signature that does not match is fetched once more with its manifest (a publish under way)', async (t) => {
  t.after(() => update.useSite(''));
  update.useSite('https://site.test');
  const { privateKey, pem } = signingKeys();
  const old = JSON.stringify({ build: 36, file: 'app-36.tar.gz', sha256: 'a'.repeat(64), size: 10, electron: '38', edition: 'internal' });
  const next = JSON.stringify({ build: 37, file: 'app-37.tar.gz', sha256: 'b'.repeat(64), size: 10, electron: '38', edition: 'internal' });
  const files = { 'manifest.json': old, 'manifest.json.sig': sigOf(next, privateKey) }; // the new sig is there, the manifest not yet
  const net = outsideNet({ files });
  const fetch = async (url, init) => {
    const res = await net.fetch(url, init);
    if (url.endsWith('/manifest.json.sig')) files['manifest.json'] = next; // the publish goes on meanwhile
    return res;
  };
  const relay = () => ({ origin: 'https://flow.test', token: 't' });
  assert.strictEqual((await update.latest({ tag: '', channel: 'site', fetch, relay, releaseKey: pem, sigRetryMs: 0 })).build, 37);
  assert.deepStrictEqual(net.calls.slice(1).map((c) => c.url.split('/').pop()), ['manifest.json', 'manifest.json.sig', 'manifest.json', 'manifest.json.sig']);
  const stuck = outsideNet({ files: { 'manifest.json': old, 'manifest.json.sig': sigOf(next, privateKey) } });
  await assert.rejects(update.latest({ tag: '', channel: 'site', fetch: stuck.fetch, relay, releaseKey: pem, sigRetryMs: 0 }), /서명이 맞지 않아/);
  assert.strictEqual(stuck.calls.length, 5, 'the site, then two tries of manifest and signature');
});
