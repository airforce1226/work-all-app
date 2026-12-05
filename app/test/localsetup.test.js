'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LocalSetup, STEPS, MESSAGES, bundleVersion, needsRebootstrap, serverBundleDir } = require('../lib/localsetup');

const u16 = (s) => Buffer.from(s, 'utf16le');
const VERSION = u16('WSL 버전: 2.4.8.0\r\n커널 버전: 5.15.167.4-1\r\nWSLg 버전: 1.0.65\r\nWindows 버전: 10.0.19045.5131\r\n');
const LIST = u16('  NAME      STATE   VERSION\r\n* Ubuntu    Running 2\r\n  work-all  Stopped 2\r\n');
const LIST_NONE = u16('  NAME      STATE   VERSION\r\n* Ubuntu    Running 2\r\n');

// handlers: array of [predicate(argvString), result]; first match wins, default code 0 with empty output
function fake(handlers = []) {
  const calls = [];
  const run = async (file, args, opts = {}) => {
    calls.push({ file, args, input: opts.input, timeoutMs: opts.timeoutMs });
    const key = args.join(' ');
    for (const [re, res] of handlers) if (re.test(key)) return { code: 0, out: Buffer.alloc(0), err: Buffer.alloc(0), ...res };
    return { code: 0, out: Buffer.alloc(0), err: Buffer.alloc(0) };
  };
  return { run, calls };
}

function make(t, handlers, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'localsetup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = fake(handlers);
  const elevated = [];
  const opts = {
    run: f.run, elevate: async (file, args) => { elevated.push([file, args]); return { code: 0 }; },
    stateFile: path.join(dir, 'local-setup.json'), bundleDir: 'C:\\app\\server',
    wslconfigPath: path.join(dir, '.wslconfig'), windowsUser: 'Lee JH', windowsBuild: 22631, arch: 'x64',
    location: 'C:\\Users\\x\\AppData\\Local\\work-all\\wsl', ...extra,
  };
  return { ...f, elevated, opts, dir, setup: new LocalSetup(opts) };
}

const OK_WSL = [[/^--status$/, {}], [/^--version$/, { out: VERSION }]];

test('fresh PC without WSL: check, wsl needs admin, elevate, reboot needs reboot', async (t) => {
  const m = make(t, [[/^--status$/, { code: 1, out: u16('not installed') }]]);
  let s = await m.setup.next();
  assert.deepStrictEqual([s.step, s.needs], ['wsl', 'admin']);
  assert.strictEqual(m.elevated.length, 0);
  s = await m.setup.next();
  assert.deepStrictEqual([s.step, s.needs], ['reboot', 'reboot']);
  assert.deepStrictEqual(m.elevated, [['wsl.exe', ['--install', '--no-distribution']]]);
  s = await m.setup.next(); // still not restarted
  assert.deepStrictEqual([s.step, s.needs], ['reboot', 'reboot']);
});

test('UAC cancel returns to needs admin with code cancelled', async (t) => {
  const m = make(t, [[/^--status$/, { code: 1 }]]);
  m.opts.elevate = async () => ({ code: 1223 });
  const s0 = new LocalSetup(m.opts);
  await s0.next();
  const s = await s0.next();
  assert.strictEqual(s.needs, 'admin');
  assert.strictEqual(s.error.code, 'cancelled');
  assert.strictEqual(s.error.message, MESSAGES.cancelled);
});

test('a new instance on the same state file resumes after the reboot', async (t) => {
  const m = make(t, [[/^--status$/, { code: 1 }]]);
  await m.setup.next(); await m.setup.next();
  const handlers = [...OK_WSL, [/^-l -v$/, { out: LIST }]];
  const r2 = fake(handlers);
  const again = new LocalSetup({ ...m.opts, run: r2.run });
  assert.deepStrictEqual([again.status().step, again.status().needs], ['reboot', 'reboot']);
  const s = await again.next();
  assert.deepStrictEqual([s.step, s.needs], ['user', 'password']); // existing distro skipped
  assert.ok(!r2.calls.some((c) => c.args.includes('--install')));
});

test('old WSL is updated once; still old gives code update', async (t) => {
  const old = u16('WSL 버전: 2.0.9.0\r\n커널 버전: 5.15.0\r\nWSLg 버전: 1.0.0\r\nWindows 버전: 10.0.19045.1\r\n');
  const m = make(t, [[/^--status$/, {}], [/^--version$/, { out: old }]]);
  const s = await m.setup.next();
  assert.strictEqual(s.error.code, 'update');
  assert.strictEqual(m.calls.filter((c) => c.args[0] === '--update').length, 1);
  assert.strictEqual(m.calls.find((c) => c.args[0] === '--update').timeoutMs, 10 * 60 * 1000);
});

test('unsupported Windows build or arch', async (t) => {
  for (const extra of [{ windowsBuild: 19044 }, { arch: 'arm64' }]) {
    const m = make(t, OK_WSL, extra);
    const s = await m.setup.next();
    assert.strictEqual(s.error.code, 'unsupported');
    assert.strictEqual(s.step, 'check');
  }
});

test('missing distro is installed by name; exists counts as installed', async (t) => {
  const m = make(t, [...OK_WSL, [/^-l -v$/, { out: LIST_NONE }]]);
  const s = await m.setup.next();
  assert.strictEqual(s.needs, 'password');
  const inst = m.calls.find((c) => c.args[0] === '--install');
  assert.deepStrictEqual(inst.args, ['--install', 'Ubuntu-24.04', '--name', 'work-all', '--location', m.opts.location, '--no-launch']);
  assert.strictEqual(inst.timeoutMs, 30 * 60 * 1000);
  const e = make(t, [...OK_WSL, [/^-l -v$/, { out: LIST_NONE }], [/^--install/, { code: 1, out: u16('ERROR_ALREADY_EXISTS') }]]);
  assert.strictEqual((await e.setup.next()).needs, 'password');
});

test('install failure maps virtualization to a Korean message', async (t) => {
  const m = make(t, [...OK_WSL, [/^-l -v$/, { out: LIST_NONE }], [/^--install/, { code: 1, out: u16('HCS_E_HYPERV_NOT_INSTALLED') }]]);
  const s = await m.setup.next();
  assert.strictEqual(s.error.code, 'virtualization');
  assert.match(s.error.message, /가상화/);
  assert.match(s.error.detail, /HCS_E/);
  assert.strictEqual(s.step, 'distro');
});

const AT_USER = [...OK_WSL, [/^-l -v$/, { out: LIST }], [/id -u/, { code: 1 }]];

test('user step: short password rejected; the password only travels through input', async (t) => {
  const pw = `p'w"$x-long`;
  const m = make(t, AT_USER);
  await m.setup.next();
  let s = await m.setup.next({ password: 'short' });
  assert.deepStrictEqual([s.needs, s.error.code], ['password', 'password']);
  s = await m.setup.next({ password: pw });
  assert.strictEqual(s.step, 'done');
  assert.ok(!m.calls.some((c) => c.args.some((a) => a.includes(pw))));
  assert.ok(!fs.readFileSync(m.opts.stateFile, 'utf8').includes(pw));
  const ch = m.calls.find((c) => c.args.includes('chpasswd'));
  assert.strictEqual(ch.input, `leejh:${pw}\n`);
  const add = m.calls.find((c) => c.args.includes('useradd'));
  assert.deepStrictEqual(add.args.slice(-6), ['-m', '-s', '/bin/bash', '-G', 'sudo', 'leejh']);
  const conf = m.calls.find((c) => c.args.join(' ').includes('/etc/wsl.conf'));
  assert.strictEqual(conf.input, '[user]\ndefault=leejh\n\n[boot]\nsystemd=false\n\n[interop]\nenabled=true\nappendWindowsPath=false\n');
  const names = m.calls.map((c) => c.args.join(' '));
  assert.ok(names.indexOf('--terminate work-all') > names.findIndex((n) => n.includes('chpasswd')));
  assert.deepStrictEqual(s.profile, { name: 'local', kind: 'local', wsl: { distro: 'work-all', user: 'leejh' }, paths: {} });
});

test('an existing user skips useradd but still gets the password', async (t) => {
  const m = make(t, [...OK_WSL, [/^-l -v$/, { out: LIST }], [/id -u/, { code: 0 }]]);
  await m.setup.next();
  await m.setup.next({ password: 'longenough1' });
  assert.ok(!m.calls.some((c) => c.args.includes('useradd')));
  assert.ok(m.calls.some((c) => c.args.includes('chpasswd')));
});

test('bootstrap copies the bundle to a root-owned dir then runs it', async (t) => {
  const m = make(t, AT_USER);
  await m.setup.next();
  await m.setup.next({ password: 'longenough1' });
  const args = m.calls.map((c) => c.args);
  const cp = args.find((a) => a.join(' ').includes('wslpath'));
  assert.deepStrictEqual(cp.slice(0, 4), ['-d', 'work-all', '-u', 'root']);
  assert.strictEqual(cp[cp.length - 1], 'C:\\app\\server');
  const run = m.calls.find((c) => c.args.includes('/root/work-all-server/bootstrap.sh'));
  assert.deepStrictEqual(run.args.slice(-3), ['/root/work-all-server/bootstrap.sh', '--local', 'leejh']);
  assert.strictEqual(run.timeoutMs, 20 * 60 * 1000);
  assert.ok(args.indexOf(cp) < args.indexOf(run.args));
});

test('bootstrap failure is reported with the output tail and retried on next()', async (t) => {
  const lines = Array.from({ length: 15 }, (_, i) => `line${i}`).join('\n');
  const m = make(t, [...AT_USER, [/bootstrap\.sh/, { code: 2, out: Buffer.from(lines) }]]);
  await m.setup.next();
  const s = await m.setup.next({ password: 'longenough1' });
  assert.strictEqual(s.step, 'bootstrap');
  assert.strictEqual(s.error.code, 'failed');
  assert.strictEqual(s.error.detail.split('\n').length, 10);
  assert.match(s.error.detail, /line14/);
});

test('.wslconfig: autoMemoryReclaim is added only when absent', async (t) => {
  const a = make(t, AT_USER);
  await a.setup.next(); await a.setup.next({ password: 'longenough1' });
  assert.match(fs.readFileSync(a.opts.wslconfigPath, 'utf8'), /\[experimental\]\nautoMemoryReclaim=gradual/);
  const b = make(t, AT_USER);
  const orig = '[experimental]\nautoMemoryReclaim=dropcache\n';
  fs.writeFileSync(b.opts.wslconfigPath, orig);
  const before = fs.statSync(b.opts.wslconfigPath).mtimeMs;
  await b.setup.next(); await b.setup.next({ password: 'longenough1' });
  assert.strictEqual(fs.readFileSync(b.opts.wslconfigPath, 'utf8'), orig);
  assert.strictEqual(fs.statSync(b.opts.wslconfigPath).mtimeMs, before);
});

test('bundle helpers', (t) => {
  assert.strictEqual(needsRebootstrap('20261201', '20261205'), true);
  assert.strictEqual(needsRebootstrap('20261205', '20261205'), false);
  assert.strictEqual(needsRebootstrap('', '20261205'), true);
  assert.strictEqual(needsRebootstrap('x', ''), false);
  assert.strictEqual(serverBundleDir('/a/app'), path.join('/a/app', 'server'));
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  assert.strictEqual(bundleVersion(d), '');
  fs.writeFileSync(path.join(d, 'VERSION'), 'layout=1\nrelease=20261205\n');
  assert.strictEqual(bundleVersion(d), '20261205');
  assert.deepStrictEqual(STEPS, ['check', 'wsl', 'reboot', 'distro', 'user', 'bootstrap', 'memory', 'done']);
});

test('wsl.exe UTF-16 errors from an in-distro call are decoded: notfound with readable detail', async (t) => {
  const m = make(t, [...OK_WSL, [/^-l -v$/, { out: LIST }], [/id -u/, { code: 1, out: u16('WSL_E_DISTRO_NOT_FOUND\r\nThe distro was not found') }], [/useradd/, { code: 1, out: u16('WSL_E_DISTRO_NOT_FOUND\r\nThe distro was not found') }]]);
  await m.setup.next();
  const s = await m.setup.next({ password: 'longenough1' });
  assert.strictEqual(s.error.code, 'notfound');
  assert.match(s.error.detail, /The distro was not found/);
  assert.ok(!s.error.detail.includes('\0'));
});

// --- re-bootstrap on update, the installed VERSION, the spawn and elevation wrappers main hands in ---
const L = require('../lib/localsetup');

test('versionOf reads release= from VERSION text (CRLF too); the script reads the installed one', () => {
  assert.strictEqual(L.versionOf('layout=1\r\nrelease=20261205010203\r\n'), '20261205010203');
  assert.strictEqual(L.versionOf(''), '');
  assert.strictEqual(L.versionOf(undefined), '');
  assert.match(L.INSTALLED_VERSION_SCRIPT, /\/srv\/work-all\/VERSION/);
});

test('rebootstrap runs the bundle copy and bootstrap.sh again and keeps the step at done', async (t) => {
  // wsl.conf already has [interop] (that part: the final review fixes' test)
  const m = make(t, [[/cat \/etc\/wsl\.conf$/, { out: Buffer.from(require('../lib/wsl').wslConf('leejh')) }]]);
  fs.writeFileSync(m.opts.stateFile, JSON.stringify({ step: 'done', user: 'leejh', admin: false }));
  const s = new LocalSetup(m.opts);
  const r = await s.rebootstrap();
  assert.deepStrictEqual(r, { ok: true });
  assert.strictEqual(s.status().step, 'done');
  assert.strictEqual(JSON.parse(fs.readFileSync(m.opts.stateFile, 'utf8')).step, 'done');
  const args = m.calls.map((c) => c.args.join(' '));
  assert.ok(args[0].endsWith('cat /etc/wsl.conf'), args[0]);
  assert.ok(args[1].includes('wslpath') && args[1].endsWith('C:\\app\\server'), args[1]);
  assert.ok(args[2].endsWith('/root/work-all-server/bootstrap.sh --local leejh'), args[2]);
  assert.strictEqual(m.calls.length, 3);
  // the profile's user when given (the state file may be gone); a bad name runs nothing
  await s.rebootstrap({ user: 'kim' });
  assert.ok(m.calls[5].args.join(' ').endsWith('bootstrap.sh --local kim'));
  assert.strictEqual((await s.rebootstrap({ user: 'a b' })).ok, false);
  assert.strictEqual(m.calls.length, 6);
});

test('rebootstrap failure: the error with the output tail, the step stays done', async (t) => {
  const m = make(t, [[/bootstrap\.sh/, { code: 1, out: Buffer.from('step 2 failed\n') }]]);
  fs.writeFileSync(m.opts.stateFile, JSON.stringify({ step: 'done', user: 'leejh' }));
  const s = new LocalSetup(m.opts);
  const r = await s.rebootstrap();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error.code, 'failed');
  assert.match(r.error.detail, /step 2 failed/);
  assert.strictEqual(s.status().step, 'done');
});

test('makeRun: stdout and stderr as Buffers, stdin from input, a timeout ends it, a missing program is code -1', async () => {
  const run = L.makeRun(require('child_process').spawn);
  const a = await run('bash', ['-c', 'cat; printf err >&2; exit 3'], { input: '안녕' });
  assert.strictEqual(a.code, 3);
  assert.ok(Buffer.isBuffer(a.out) && Buffer.isBuffer(a.err));
  assert.strictEqual(a.out.toString('utf8'), '안녕');
  assert.strictEqual(a.err.toString('utf8'), 'err');
  const started = Date.now();
  const b = await run('bash', ['-c', 'sleep 20'], { timeoutMs: 300 });
  assert.notStrictEqual(b.code, 0);
  assert.ok(Date.now() - started < 10000);
  const c = await run('/nonexistent/wa-no-such-program', []);
  assert.strictEqual(c.code, -1);
  const d = await run('bash', ['-c', 'echo ok'], {});
  assert.strictEqual(d.out.toString(), 'ok\n');
});

test('elevateScript: Start-Process -Verb RunAs -Wait -PassThru with the exit code; quotes doubled', () => {
  const s = L.elevateScript('C:\\Windows\\System32\\wsl.exe', ['--install', "it's"]);
  assert.match(s, /Start-Process -FilePath 'C:\\Windows\\System32\\wsl\.exe' -ArgumentList '--install','it''s' -Verb RunAs -Wait -PassThru/);
  assert.match(s, /exit \$p\.ExitCode/);
  assert.match(s, /catch \{ exit 1223 \}/, 'a refused UAC prompt is the cancelled exit code');
});

// --- final review fixes ---
const AT_DISTRO_OK = [...OK_WSL, [/^-l -v$/, { out: LIST }]];
const NOTFOUND = { code: 1, out: u16('WSL_E_DISTRO_NOT_FOUND\r\nThe distro was not found') };
const stateOf = (m) => JSON.parse(fs.readFileSync(m.opts.stateFile, 'utf8'));

test('a vanished distro at the user step moves the setup back to the distro step, and the next run installs it', async (t) => {
  const m = make(t, [...OK_WSL, [/^-l -v$/, { out: LIST }], [/id -u/, NOTFOUND], [/useradd/, NOTFOUND]]);
  await m.setup.next();
  const s = await m.setup.next({ password: 'longenough1' });
  assert.deepStrictEqual([s.step, s.needs, s.error.code], ['distro', null, 'notfound']);
  assert.strictEqual(stateOf(m).step, 'distro');
  assert.match(s.error.message, /다시 시도하면/);
  // the distro is gone from the list too: the retry installs it, then asks for the password again
  const r2 = fake([...OK_WSL, [/^-l -v$/, { out: LIST_NONE }]]);
  const again = new LocalSetup({ ...m.opts, run: r2.run });
  const s2 = await again.next();
  assert.deepStrictEqual([s2.step, s2.needs, s2.error], ['user', 'password', null]);
  assert.ok(r2.calls.some((c) => c.args[0] === '--install'));
});

test('a vanished distro at the bootstrap step moves the setup back to the distro step too', async (t) => {
  const m = make(t, [...AT_USER, [/wslpath/, NOTFOUND]]);
  await m.setup.next();
  const s = await m.setup.next({ password: 'longenough1' });
  assert.deepStrictEqual([s.step, s.error.code], ['distro', 'notfound']);
  // rebootstrap (after an update) keeps its step: only the error comes back
  const d = make(t, [[/wslpath/, NOTFOUND]]);
  fs.writeFileSync(d.opts.stateFile, JSON.stringify({ step: 'done', user: 'leejh' }));
  const ds = new LocalSetup(d.opts);
  assert.strictEqual((await ds.rebootstrap()).error.code, 'notfound');
  assert.strictEqual(ds.status().step, 'done');
});

test('chpasswd hitting a vanished distro goes back to the distro step without showing its output', async (t) => {
  const m = make(t, [...OK_WSL, [/^-l -v$/, { out: LIST }], [/id -u/, { code: 0, out: Buffer.from('1000\n') }], [/chpasswd/, NOTFOUND]]);
  await m.setup.next();
  const s = await m.setup.next({ password: 'longenough1' });
  assert.deepStrictEqual([s.step, s.error.code, s.error.detail], ['distro', 'notfound', '']);
});

test('elevated install exit codes: 1223 cancelled, 3010/1641/0x80070BC2 a restart, others a failure with the code', async (t) => {
  for (const code of [3010, 1641, 0x80070BC2, 0x80070BC2 | 0]) {
    const m = make(t, [[/^--status$/, { code: 1 }]]);
    m.opts.elevate = async () => ({ code });
    const s0 = new LocalSetup(m.opts);
    await s0.next();
    const s = await s0.next();
    assert.deepStrictEqual([s.step, s.needs, s.error], ['reboot', 'reboot', null], `exit ${code}`);
  }
  const c = make(t, [[/^--status$/, { code: 1 }]]);
  c.opts.elevate = async () => ({ code: 1223 });
  const sc = new LocalSetup(c.opts);
  await sc.next();
  const s1 = await sc.next();
  assert.deepStrictEqual([s1.step, s1.needs, s1.error.code], ['wsl', 'admin', 'cancelled']);
  for (const code of [5, 1, -1]) {
    const f = make(t, [[/^--status$/, { code: 1 }]]);
    f.opts.elevate = async () => ({ code });
    const sf = new LocalSetup(f.opts);
    await sf.next();
    const s = await sf.next();
    assert.deepStrictEqual([s.step, s.needs, s.error.code, s.error.detail], ['wsl', 'admin', 'failed', `exit ${code}`]);
    assert.strictEqual(s.error.message, MESSAGES.install);
  }
});

test('after the elevated install, a WSL that already works goes on without asking for a restart', async (t) => {
  let installed = false;
  const m = make(t, []);
  const handlers = [[/^--status$/, () => ({ code: installed ? 0 : 1 })], [/^--version$/, () => (installed ? { out: VERSION } : { code: 1 })], [/^-l -v$/, () => ({ out: LIST })]];
  const run = async (file, args) => {
    const key = args.join(' ');
    for (const [re, res] of handlers) if (re.test(key)) return { code: 0, out: Buffer.alloc(0), err: Buffer.alloc(0), ...res() };
    return { code: 0, out: Buffer.alloc(0), err: Buffer.alloc(0) };
  };
  const s0 = new LocalSetup({ ...m.opts, run, elevate: async () => { installed = true; return { code: 0 }; } });
  assert.strictEqual((await s0.next()).needs, 'admin');
  const s = await s0.next();
  assert.deepStrictEqual([s.step, s.needs, s.error], ['user', 'password', null]);
});

test('--status failing but --version answering counts as installed (wsl step and reboot step)', async (t) => {
  const h = [[/^--status$/, { code: 1, out: u16('Error code: Wsl/Service/0x8007273d') }], [/^--version$/, { out: VERSION }], [/^-l -v$/, { out: LIST }]];
  const m = make(t, h);
  const s = await m.setup.next();
  assert.deepStrictEqual([s.step, s.needs], ['user', 'password']);
  assert.strictEqual(m.elevated.length, 0);
  const r = make(t, h);
  fs.writeFileSync(r.opts.stateFile, JSON.stringify({ step: 'reboot', user: 'leejh', installedAt: 1 }));
  const rs = await new LocalSetup(r.opts).next();
  assert.deepStrictEqual([rs.step, rs.needs], ['user', 'password']);
});

test('reboot step: virtualization or a missing feature after a restart is shown; before the restart it still asks for one', async (t) => {
  const virt = [[/^--status$/, { code: 1, out: u16('Please enable virtualization in the BIOS. HCS_E_HYPERV_NOT_INSTALLED') }], [/^--version$/, { code: 1 }]];
  const feat = [[/^--status$/, { code: 1, out: u16('WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED') }], [/^--version$/, { code: 1 }]];
  const installedAt = 5000000;
  for (const [h, code] of [[virt, 'virtualization'], [feat, 'feature']]) {
    const after = make(t, h, { bootTime: installedAt + 60000 });
    fs.writeFileSync(after.opts.stateFile, JSON.stringify({ step: 'reboot', user: 'leejh', installedAt }));
    const s = await new LocalSetup(after.opts).next();
    assert.deepStrictEqual([s.step, s.needs, s.error && s.error.code], ['reboot', null, code]);
    const before = make(t, h, { bootTime: installedAt - 60000 });
    fs.writeFileSync(before.opts.stateFile, JSON.stringify({ step: 'reboot', user: 'leejh', installedAt }));
    const b = await new LocalSetup(before.opts).next();
    assert.deepStrictEqual([b.step, b.needs, b.error], ['reboot', 'reboot', null]);
  }
  // right after the elevated install (no restart yet) the same answer asks for the restart
  const m = make(t, virt, { bootTime: Date.now() - 3600000 });
  await m.setup.next();
  const s = await m.setup.next();
  assert.deepStrictEqual([s.step, s.needs, s.error], ['reboot', 'reboot', null]);
  assert.ok(stateOf(m).installedAt > 0);
});

test('wsl.conf: interop stays on without the Windows PATH (Linux agents are not shadowed)', async (t) => {
  const m = make(t, AT_USER);
  await m.setup.next();
  await m.setup.next({ password: 'longenough1' });
  const conf = m.calls.find((c) => c.args.join(' ').includes('cat > /etc/wsl.conf'));
  assert.match(conf.input, /\[interop\]\nenabled=true\nappendWindowsPath=false\n/);
});

test('rebootstrap gives an existing distro the interop setting once; it restarts the distro only with no tmux session', async (t) => {
  const OLD = Buffer.from('[user]\ndefault=leejh\n\n[boot]\nsystemd=false\n');
  // no session (tmux has-session exits 1): written, then the distro is restarted
  const a = make(t, [[/cat \/etc\/wsl\.conf$/, { out: OLD }], [/has-session/, { code: 1 }]]);
  fs.writeFileSync(a.opts.stateFile, JSON.stringify({ step: 'done', user: 'leejh' }));
  assert.deepStrictEqual(await new LocalSetup(a.opts).rebootstrap(), { ok: true });
  const keys = a.calls.map((c) => c.args.join(' '));
  const write = a.calls.find((c) => c.args.join(' ').includes('cat > /etc/wsl.conf'));
  assert.strictEqual(write.input, require('../lib/wsl').wslConf('leejh'));
  assert.ok(keys.includes('-d work-all -u leejh -e tmux has-session'), keys.join('\n'));
  assert.ok(keys.indexOf('--terminate work-all') > keys.findIndex((k) => k.includes('cat > /etc/wsl.conf')));
  assert.ok(keys.findIndex((k) => k.includes('bootstrap.sh')) > keys.indexOf('--terminate work-all'));
  // sessions running: written, never restarted (it applies when the distro next starts)
  const b = make(t, [[/cat \/etc\/wsl\.conf$/, { out: OLD }], [/has-session/, { code: 0 }]]);
  fs.writeFileSync(b.opts.stateFile, JSON.stringify({ step: 'done', user: 'leejh' }));
  assert.strictEqual((await new LocalSetup(b.opts).rebootstrap()).ok, true);
  assert.ok(b.calls.some((c) => c.args.join(' ').includes('cat > /etc/wsl.conf')));
  assert.ok(!b.calls.some((c) => c.args[0] === '--terminate'));
  // a tmux check that cannot say (wsl.exe or tmux missing): never restarted
  const e = make(t, [[/cat \/etc\/wsl\.conf$/, { out: OLD }], [/has-session/, { code: 127 }]]);
  fs.writeFileSync(e.opts.stateFile, JSON.stringify({ step: 'done', user: 'leejh' }));
  await new LocalSetup(e.opts).rebootstrap();
  assert.ok(!e.calls.some((c) => c.args[0] === '--terminate'));
  // already set: nothing written, nothing restarted
  const c = make(t, [[/cat \/etc\/wsl\.conf$/, { out: Buffer.from(require('../lib/wsl').wslConf('leejh')) }]]);
  fs.writeFileSync(c.opts.stateFile, JSON.stringify({ step: 'done', user: 'leejh' }));
  assert.strictEqual((await new LocalSetup(c.opts).rebootstrap()).ok, true);
  assert.ok(!c.calls.some((x) => x.args.join(' ').includes('cat > /etc/wsl.conf') || x.args[0] === '--terminate' || x.args.includes('has-session')));
});

test('a Linux user name taken by a system account falls back to work, then workall', async (t) => {
  const sys = { code: 0, out: Buffer.from('998\n') };
  const a = make(t, [...AT_DISTRO_OK, [/id -u leejh$/, sys], [/id -u work$/, { code: 1 }]], { windowsUser: 'leejh' });
  await a.setup.next();
  const s = await a.setup.next({ password: 'longenough1' });
  assert.strictEqual(s.step, 'done');
  assert.strictEqual(s.profile.wsl.user, 'work');
  assert.deepStrictEqual(a.calls.find((c) => c.args.includes('useradd')).args.slice(-1), ['work']);
  assert.strictEqual(a.calls.find((c) => c.args.includes('chpasswd')).input, 'work:longenough1\n');
  assert.strictEqual(stateOf(a).user, 'work');
  const b = make(t, [...AT_DISTRO_OK, [/id -u leejh$/, sys], [/id -u work$/, { code: 0, out: Buffer.from('999\n') }], [/id -u workall$/, { code: 1 }]], { windowsUser: 'leejh' });
  await b.setup.next();
  assert.strictEqual((await b.setup.next({ password: 'longenough1' })).profile.wsl.user, 'workall');
  // the person's own account (uid 1000) is used as it is
  const c = make(t, [...AT_DISTRO_OK, [/id -u leejh$/, { code: 0, out: Buffer.from('1000\n') }]], { windowsUser: 'leejh' });
  await c.setup.next();
  assert.strictEqual((await c.setup.next({ password: 'longenough1' })).profile.wsl.user, 'leejh');
  assert.ok(!c.calls.some((x) => x.args.includes('useradd')));
  // every name a system account: a failure, nothing changed
  const d = make(t, [...AT_DISTRO_OK, [/id -u /, sys]], { windowsUser: 'leejh' });
  await d.setup.next();
  const sd = await d.setup.next({ password: 'longenough1' });
  assert.deepStrictEqual([sd.step, sd.error.code], ['user', 'failed']);
  assert.ok(!d.calls.some((x) => x.args.includes('useradd') || x.args.includes('chpasswd')));
});

test('a .wslconfig in UTF-16 (or holding NUL bytes) is left untouched and logged', async (t) => {
  for (const bytes of [Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('[wsl2]\r\nmemory=8GB\r\n', 'utf16le')]), Buffer.from('[wsl2]\0\n')]) {
    const logs = [];
    const m = make(t, AT_USER, { log: (s) => logs.push(s) });
    fs.writeFileSync(m.opts.wslconfigPath, bytes);
    await m.setup.next();
    const s = await m.setup.next({ password: 'longenough1' });
    assert.deepStrictEqual([s.step, s.error], ['done', null]);
    assert.ok(fs.readFileSync(m.opts.wslconfigPath).equals(bytes));
    assert.ok(logs.some((l) => /\.wslconfig/.test(l)), logs.join('\n'));
  }
});

test('needsRebootstrap: only a bundled release newer than the installed one (never a downgrade)', () => {
  assert.strictEqual(needsRebootstrap('20261205010203', '20261201000000'), false);
  assert.strictEqual(needsRebootstrap('20261201000000', '20261205010203'), true);
  assert.strictEqual(needsRebootstrap(' 20261205 ', '20261205'), false);
  assert.strictEqual(needsRebootstrap('', '20261205'), true);
  assert.strictEqual(needsRebootstrap('9', '10'), true, 'compared as numbers');
});

test('windowsArch: an ARM64 PC is not x64 even when the app runs as x64 under emulation', () => {
  assert.strictEqual(L.windowsArch('x64', {}), 'x64');
  assert.strictEqual(L.windowsArch('x64', { PROCESSOR_ARCHITECTURE: 'AMD64' }), 'x64');
  assert.strictEqual(L.windowsArch('x64', { PROCESSOR_ARCHITECTURE: 'ARM64' }), 'arm64');
  assert.strictEqual(L.windowsArch('ia32', { PROCESSOR_ARCHITECTURE: 'x86', PROCESSOR_ARCHITEW6432: 'ARM64' }), 'arm64');
  assert.strictEqual(L.windowsArch('arm64', {}), 'arm64');
});

test('a distro install refused for a pending restart goes back to the reboot step instead of a misleading error', async (t) => {
  const installedAt = 5000000;
  const virt = [...OK_WSL, [/^-l -v$/, { out: LIST_NONE }], [/^--install/, { code: 1, out: u16('HCS_E_HYPERV_NOT_INSTALLED') }]];
  const before = make(t, virt, { bootTime: installedAt - 1000 });
  fs.writeFileSync(before.opts.stateFile, JSON.stringify({ step: 'distro', user: 'leejh', installedAt }));
  const b = await new LocalSetup(before.opts).next();
  assert.deepStrictEqual([b.step, b.needs, b.error], ['reboot', 'reboot', null]);
  // after the restart the same answer is the real problem
  const after = make(t, virt, { bootTime: installedAt + 1000 });
  fs.writeFileSync(after.opts.stateFile, JSON.stringify({ step: 'distro', user: 'leejh', installedAt }));
  const a = await new LocalSetup(after.opts).next();
  assert.deepStrictEqual([a.step, a.error.code], ['distro', 'virtualization']);
  // WSL saying a restart is needed: asked for before the restart; after it, a failure with its output kept (the
  // reboot pattern is broad, so a lasting failure that mentions a restart must not loop on 'restart the PC')
  const rb = [...OK_WSL, [/^-l -v$/, { out: LIST_NONE }], [/^--install/, { code: 1, out: u16('Install failed. Please restart and try again. Error: 0x80004005') }]];
  const r = make(t, rb, { bootTime: installedAt - 1000 });
  fs.writeFileSync(r.opts.stateFile, JSON.stringify({ step: 'distro', user: 'leejh', installedAt }));
  const rs = await new LocalSetup(r.opts).next();
  assert.deepStrictEqual([rs.step, rs.needs, rs.error], ['reboot', 'reboot', null]);
  const ra = make(t, rb, { bootTime: installedAt + 1000 });
  fs.writeFileSync(ra.opts.stateFile, JSON.stringify({ step: 'distro', user: 'leejh', installedAt }));
  const ras = await new LocalSetup(ra.opts).next();
  assert.deepStrictEqual([ras.step, ras.needs, ras.error.code], ['distro', null, 'reboot']);
  assert.match(ras.error.detail, /0x80004005/);
  // no elevated install recorded (WSL was already there): the same, shown with its output
  const rn = make(t, rb);
  const rns = await rn.setup.next();
  assert.deepStrictEqual([rns.step, rns.error.code], ['distro', 'reboot']);
  assert.match(rns.error.detail, /Please restart/);
});

test('distroGone: after a failed unregister, 처음부터 다시 still resets when the distro is not there', () => {
  const list = (names, code = 0) => ({ code, text: names.join('\n') });
  // the list answers: gone exactly when work-all is not in it
  assert.strictEqual(L.distroGone({ list: list(['Ubuntu']), step: 'distro' }), true);
  assert.strictEqual(L.distroGone({ list: list(['Ubuntu', 'work-all']), step: 'wsl' }), false);
  assert.strictEqual(L.distroGone({ list: list(['work-all']), step: 'done' }), false);
  // no answer (WSL not installed or not running yet): gone only when the setup never got to installing it
  for (const step of ['check', 'wsl', 'reboot']) assert.strictEqual(L.distroGone({ list: list([], -1), step }), true, step);
  for (const step of ['distro', 'user', 'bootstrap', 'memory', 'done']) assert.strictEqual(L.distroGone({ list: list([], -1), step }), false, step);
  assert.strictEqual(L.distroGone({ list: null, step: 'reboot' }), true);
});
