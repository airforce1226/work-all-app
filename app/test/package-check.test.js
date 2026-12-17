'use strict';
// tools/check-no-server.sh (internal builds must not carry the work server's address or keys),
// tools/publish.sh --installer, and the build-win.sh wiring (source shape: it only runs on a build host).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const app = path.join(__dirname, '..');
const check = path.join(app, 'tools', 'check-no-server.sh');
const SECRET = '192.0.2.10';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-pc-')); }
function run(args, opts = {}) { return spawnSync('bash', args, { encoding: 'utf8', timeout: 30000, ...opts }); }

test('check-no-server: a folder or a tar.gz holding a listed string fails, naming list line and file, never the value', () => {
  const d = tmp();
  try {
    fs.writeFileSync(path.join(d, 'list.txt'), `# comment\n\nother.example.test\n${SECRET}\n`);
    const clean = path.join(d, 'clean'); fs.mkdirSync(clean);
    fs.writeFileSync(path.join(clean, 'a.js'), 'nothing here');
    assert.strictEqual(run([check, path.join(d, 'list.txt'), clean]).status, 0);

    const dirty = path.join(d, 'dirty'); fs.mkdirSync(path.join(dirty, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dirty, 'sub', 'edition.json'), `{"host":"${SECRET}"}`);
    let r = run([check, path.join(d, 'list.txt'), dirty]);
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /list line 4: .*edition\.json/);
    assert.ok(!(r.stdout + r.stderr).includes(SECRET), 'the value is not printed');

    const tgz = path.join(d, 'app.tar.gz');
    assert.strictEqual(spawnSync('tar', ['-czf', tgz, '-C', dirty, '.']).status, 0);
    r = run([check, path.join(d, 'list.txt'), tgz]);
    assert.strictEqual(r.status, 1);
    assert.ok(!(r.stdout + r.stderr).includes(SECRET));
    const cleanTgz = path.join(d, 'clean.tar.gz');
    spawnSync('tar', ['-czf', cleanTgz, '-C', clean, '.']);
    assert.strictEqual(run([check, path.join(d, 'list.txt'), cleanTgz]).status, 0);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('check-no-server: zip, nested archive and unreadable archive', () => {
  const d = tmp();
  try {
    const list = path.join(d, 'list.txt'); fs.writeFileSync(list, `${SECRET}\n`);
    const src = path.join(d, 'src'); fs.mkdirSync(src); fs.writeFileSync(path.join(src, 'x.txt'), `a ${SECRET} b`);
    const zip = path.join(d, 'a.zip');
    spawnSync('python3', ['-c', 'import sys,zipfile;z=zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED);z.write(sys.argv[2],"x.txt");z.close()', zip, path.join(src, 'x.txt')]);
    let r = run([check, list, zip]);
    assert.strictEqual(r.status, 1); assert.ok(!(r.stdout + r.stderr).includes(SECRET));
    // a tar.gz holding that zip, inside a folder
    const inner = path.join(d, 'inner'); fs.mkdirSync(inner); fs.copyFileSync(zip, path.join(inner, 'a.zip'));
    const folder = path.join(d, 'folder'); fs.mkdirSync(folder);
    spawnSync('tar', ['-czf', path.join(folder, 'o.tar.gz'), '-C', inner, '.']);
    assert.strictEqual(run([check, list, folder]).status, 1);
    // corrupt archives: error, not a pass
    fs.writeFileSync(path.join(d, 'bad.zip'), 'not a zip');
    fs.writeFileSync(path.join(d, 'bad.tar.gz'), 'not a tar');
    for (const f of ['bad.zip', 'bad.tar.gz']) {
      r = run([check, list, path.join(d, f)]);
      assert.strictEqual(r.status, 2, f); assert.match(r.stderr, /cannot unpack/);
    }
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('check-no-server: a bad list or path is an error, not a pass', () => {
  assert.strictEqual(run([check, '/nonexistent-list', '/tmp']).status, 2);
  assert.strictEqual(run([check]).status, 2);
});

test('publish.sh --installer writes the exe and installer.json, keeping the newest two', () => {
  const d = tmp();
  try {
    const dist = path.join(d, 'dist'); fs.mkdirSync(dist);
    const dest = path.join(d, 'dest');
    const sums = {};
    for (const b of ['20261201000000', '20261202000000', '20261203000000']) {
      fs.writeFileSync(path.join(dist, `work-all-Setup-${b}.exe`), `exe ${b}`);
      const r = run([path.join(app, 'tools', 'publish.sh'), '--installer', dest], { env: { ...process.env, WA_DIST: dist } });
      assert.strictEqual(r.status, 0, r.stderr + r.stdout);
      // only the newest is published at each step, as build-win.sh leaves just one exe in dist
      fs.rmSync(path.join(dist, `work-all-Setup-${b}.exe`));
      sums[b] = true;
      const j = JSON.parse(fs.readFileSync(path.join(dest, 'installer', 'installer.json'), 'utf8'));
      assert.strictEqual(j.build, b);
      assert.strictEqual(j.file, `work-all-Setup-${b}.exe`);
      assert.strictEqual(j.size, `exe ${b}`.length);
      assert.match(j.sha256, /^[0-9a-f]{64}$/);
    }
    const left = fs.readdirSync(path.join(dest, 'installer')).filter((f) => f.endsWith('.exe')).sort();
    assert.deepStrictEqual(left, ['work-all-Setup-20261202000000.exe', 'work-all-Setup-20261203000000.exe']);
    assert.ok(!fs.readdirSync(path.join(dest, 'installer')).some((f) => f.endsWith('.tmp')));
    // no exe: a clear error
    fs.rmSync(path.join(d, 'dist'), { recursive: true }); fs.mkdirSync(path.join(d, 'dist'));
    assert.strictEqual(run([path.join(app, 'tools', 'publish.sh'), '--installer', dest], { env: { ...process.env, WA_DIST: dist } }).status, 1);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('build-win.sh checks the stage folder, the update tar.gz, the package folder and zip, all before makensis', () => {
  const s = fs.readFileSync(path.join(app, 'tools', 'build-win.sh'), 'utf8');
  assert.match(s, /tools\/site\/edition\.json/);
  assert.match(s, /tools\/site\/no-server\.txt/);
  assert.match(s, /check-no-server\.sh[^\n]*\$STAGE/);
  assert.match(s, /check-no-server\.sh[^\n]*app-\$BUILD\.tar\.gz/);
  assert.match(s, /check-no-server\.sh[^\n]*"\$OUT"\n/);
  assert.match(s, /check-no-server\.sh[^\n]*\$OUT\.zip/);
  // the installer is solid lzma (grep cannot read it): every check comes before makensis, so no failed check can
  // leave an unchecked exe; an old exe goes before the package is built, and a failed makensis removes its output
  const makensis = s.indexOf('makensis -V2');
  assert.ok(makensis > 0);
  assert.ok(!s.slice(makensis).includes('check-no-server.sh'), 'no check after makensis');
  assert.ok(s.indexOf('rm -f dist/work-all-Setup-*.exe') < s.indexOf('rm -rf "$OUT" "$OUT.zip"'));
  assert.match(s.slice(makensis), /\|\| \{ rm -f "dist\/work-all-Setup-\$BUILD\.exe"; exit 1; \}/);
  assert.strictEqual(spawnSync('bash', ['-n', path.join(app, 'tools', 'build-win.sh')]).status, 0);
  // the manifest is signed right after it is written; a missing key stops the build before the long steps
  assert.match(s, /> "\$REL\/manifest\.json"\n\[ "\$SIGN" = 0 \] \|\| WA_RELEASE_SIGNING_KEY="\$SIGNKEY" node tools\/sign-manifest\.js "\$REL\/manifest\.json"\n/);
  // only an internal build is signed, its manifest says so, and its key is checked before staging
  const internal = s.indexOf('if [ -f tools/site/edition.json ]; then\n  SIGN=1');
  assert.ok(internal > 0 && internal < s.indexOf('bash tools/stage.sh'), 'the key is checked before staging');
  assert.match(s.slice(internal), /^if \[ -f tools\/site\/edition\.json \]; then\n  SIGN=1\n  EDITION_FIELD=', "edition": "internal"'\n  WA_RELEASE_SIGNING_KEY="\$SIGNKEY" node tools\/sign-manifest\.js --check\nfi\n/);
  assert.strictEqual((s.match(/SIGN=1/g) || []).length, 1, 'never signed otherwise');
  assert.match(s, /"electron": "%s"%s \}\\n' \\\n[^\n]*"\$EDITION_FIELD" > "\$REL\/manifest\.json"/);
});

test('sign-manifest.js signs the exact manifest bytes with a 0600 key matching lib/release-key.js, and stops otherwise', () => {
  // a copy of the script next to a temp lib/release-key.js, so the checkout's empty placeholder (and no real key) is used
  const d = tmp();
  try {
    const crypto = require('crypto');
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const a = path.join(d, 'app');
    fs.mkdirSync(path.join(a, 'tools'), { recursive: true });
    fs.mkdirSync(path.join(a, 'lib'));
    fs.copyFileSync(path.join(app, 'tools', 'sign-manifest.js'), path.join(a, 'tools', 'sign-manifest.js'));
    const builtKey = (pem) => fs.writeFileSync(path.join(a, 'lib', 'release-key.js'), `module.exports = { RELEASE_PUBLIC_KEY: ${JSON.stringify(pem)} };\n`);
    const key = path.join(d, 'k.pem');
    fs.writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const m = path.join(d, 'manifest.json');
    fs.writeFileSync(m, '{ "build": 1, "edition": "internal" }\n');
    const sign = (args, env = {}) => spawnSync(process.execPath, [path.join(a, 'tools', 'sign-manifest.js'), ...args],
      { env: { ...process.env, WA_RELEASE_SIGNING_KEY: key, ...env }, encoding: 'utf8' });
    builtKey('');
    let r = sign([m]);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /lib\/release-key\.js has no public key.*tools\/release-key\.sh/, 'an empty placeholder stops an internal build');
    assert.ok(!fs.existsSync(m + '.sig'));
    builtKey(publicKey.export({ type: 'spki', format: 'pem' }));
    r = sign(['--check']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(m + '.sig'), '--check signs nothing');
    r = sign([m]);
    assert.strictEqual(r.status, 0, r.stderr);
    const line = fs.readFileSync(m + '.sig', 'utf8');
    assert.match(line, /^[A-Za-z0-9+/]{86}==\n$/);
    assert.ok(crypto.verify(null, fs.readFileSync(m), publicKey, Buffer.from(line.trim(), 'base64')));
    assert.ok(!r.stderr.includes('PRIVATE KEY'));
    fs.rmSync(m + '.sig');
    r = sign([m], { WA_RELEASE_SIGNING_KEY: path.join(d, 'none.pem') });
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /release signing key .*none\.pem is missing.*tools\/release-key\.sh/);
    if (process.platform !== 'win32') {
      fs.chmodSync(key, 0o644);
      r = sign(['--check']);
      assert.strictEqual(r.status, 1);
      assert.match(r.stderr, /mode 644; it must be 600/);
      fs.chmodSync(key, 0o600);
    }
    const other = path.join(d, 'other.pem');
    fs.writeFileSync(other, crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    assert.match(sign(['--check'], { WA_RELEASE_SIGNING_KEY: other }).stderr, /does not match the public key/);
    const ec = path.join(d, 'ec.pem');
    fs.writeFileSync(ec, crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    assert.match(sign([m], { WA_RELEASE_SIGNING_KEY: ec }).stderr, /not Ed25519/);
    assert.ok(!fs.existsSync(m + '.sig'));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('publish.sh checks the tarball against tools/site/no-server.txt before publishing anything', () => {
  // a copy of the app's tools in a temp app folder, so the checkout's own tools/site is never touched
  const d = tmp();
  try {
    const a = path.join(d, 'app');
    fs.mkdirSync(path.join(a, 'tools', 'site'), { recursive: true });
    for (const f of ['publish.sh', 'check-no-server.sh']) fs.copyFileSync(path.join(app, 'tools', f), path.join(a, 'tools', f));
    const rel = path.join(a, 'dist', 'release'); fs.mkdirSync(rel, { recursive: true });
    const pack = (content) => {
      const src = path.join(d, 'src'); fs.rmSync(src, { recursive: true, force: true }); fs.mkdirSync(path.join(src, 'site'), { recursive: true });
      fs.writeFileSync(path.join(src, 'site', 'edition.json'), content);
      const file = 'app-20261215120000.tar.gz';
      assert.strictEqual(spawnSync('tar', ['-czf', path.join(rel, file), '-C', src, '.']).status, 0);
      fs.writeFileSync(path.join(rel, 'manifest.json'), JSON.stringify({ build: 20261215120000, file }));
      fs.writeFileSync(path.join(rel, 'manifest.json.sig'), 'c2ln\n'); // tools/sign-manifest.js's (not checked here)
    };
    const publish = (dest) => run([path.join(a, 'tools', 'publish.sh'), dest]);
    pack(`{"edition":"internal","server":{"host":"${SECRET}"}}`);
    // no list: published as before (public builds have no tools/site)
    let r = publish(path.join(d, 'nolist'));
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(d, 'nolist', 'manifest.json')));
    // list present and a hit: stops, nothing published, the value never printed
    fs.writeFileSync(path.join(a, 'tools', 'site', 'no-server.txt'), `${SECRET}\n`);
    r = publish(path.join(d, 'hit'));
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /not published/);
    assert.ok(!(r.stdout + r.stderr).includes(SECRET));
    assert.ok(!fs.existsSync(path.join(d, 'hit')));
    // a clean tarball is published
    pack('{"edition":"internal","siteOrigin":"https://example.test"}');
    r = publish(path.join(d, 'clean'));
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(fs.readdirSync(path.join(d, 'clean')).sort(), ['app-20261215120000.tar.gz', 'manifest.json', 'manifest.json.sig']);
    // an internal build's unsigned dist/release (or a signature older than its manifest) is not published
    fs.rmSync(path.join(rel, 'manifest.json.sig'));
    fs.rmSync(path.join(a, 'tools', 'site', 'no-server.txt'));
    r = publish(path.join(d, 'public-unsigned'));
    assert.strictEqual(r.status, 0, 'a public build needs no signature');
    fs.writeFileSync(path.join(a, 'tools', 'site', 'edition.json'), '{"edition":"internal"}');
    r = publish(path.join(d, 'unsigned'));
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /no current dist\/release\/manifest\.json\.sig/);
    assert.ok(!fs.existsSync(path.join(d, 'unsigned')));
    fs.writeFileSync(path.join(rel, 'manifest.json.sig'), 'c2ln\n');
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(path.join(rel, 'manifest.json.sig'), old, old);
    assert.strictEqual(publish(path.join(d, 'stale')).status, 1, 'a signature older than the manifest');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('stage.sh no longer reads edition.server', () => {
  const s = fs.readFileSync(path.join(app, 'tools', 'stage.sh'), 'utf8');
  assert.doesNotMatch(s, /e\.server/);
});

test('stage.sh accepts the site update channel in tools/site/update.json', () => {
  const s = fs.readFileSync(path.join(app, 'tools', 'stage.sh'), 'utf8');
  const line = s.split('\n').find((l) => l.includes('tools/site/update.json: channel must be'));
  assert.ok(line, 'stage.sh checks tools/site/update.json');
  assert.match(line, /"site"/);
});

test('release-key.sh makes the signing key once (0600) and prints its public half, never overwriting it', () => {
  const d = tmp();
  try {
    const key = path.join(d, 'keys', 'release-signing.pem');
    const make = () => spawnSync('bash', [path.join(app, 'tools', 'release-key.sh')], { env: { ...process.env, WA_RELEASE_SIGNING_KEY: key }, encoding: 'utf8' });
    const first = make();
    assert.strictEqual(first.status, 0, first.stderr);
    assert.match(first.stdout, /^-----BEGIN PUBLIC KEY-----\n[\s\S]+-----END PUBLIC KEY-----\n$/);
    assert.ok(!first.stdout.includes('PRIVATE'));
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(key).mode & 0o777, 0o600);
    const before = fs.readFileSync(key, 'utf8');
    const again = make();
    assert.strictEqual(again.stdout, first.stdout, 'the same key, printed again');
    assert.strictEqual(fs.readFileSync(key, 'utf8'), before);
    assert.strictEqual(require('crypto').createPublicKey(first.stdout).asymmetricKeyType, 'ed25519');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
