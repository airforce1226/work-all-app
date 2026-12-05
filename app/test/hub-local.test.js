// A local profile (the work-all WSL distro): Hub reaches the work server through wsl.exe (test/fake-wsl), not ssh.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const nodePty = require('@lydell/node-pty');
const rmTree = require('./rmtree');
const { Hub } = require('../lib/hub');

const fakeWsl = path.join(__dirname, 'fake-wsl');
const profile = () => ({ name: 'local', kind: 'local', wsl: { distro: 'work-all', user: 'tester' }, paths: {} });

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-hubl-'));
  for (const d of ['tmux', 'bin', '.claude', 'project']) fs.mkdirSync(path.join(home, d), { recursive: true });
  const sock = path.join(home, 'tmux', `tmux-${process.getuid()}`, 'default');
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
  const env = { ...process.env, HOME: home, TMUX_TMPDIR: path.join(home, 'tmux') };
  delete env.TMUX;
  const tmux = (...a) => execFileSync('tmux', ['-S', sock, '-f', '/dev/null', ...a], { env, encoding: 'utf8' });
  const saved = { WA_WSL: process.env.WA_WSL, WA_TEST_HOME: process.env.WA_TEST_HOME, DELAY: process.env.WA_FAKE_WSL_DELAY };
  process.env.WA_WSL = fakeWsl;
  process.env.WA_TEST_HOME = home;
  t.after(() => {
    for (const [k, v] of [['WA_WSL', saved.WA_WSL], ['WA_TEST_HOME', saved.WA_TEST_HOME], ['WA_FAKE_WSL_DELAY', saved.DELAY]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    try { tmux('kill-server'); } catch { /* already gone */ }
    rmTree(home);
  });
  return { home, tmux, env };
}

const until = (fn, ms = 8000) => new Promise((resolve, reject) => {
  const start = Date.now();
  const tick = () => {
    let v; try { v = fn(); } catch { v = null; }
    if (v) return resolve(v);
    if (Date.now() - start > ms) return reject(new Error('timed out'));
    setTimeout(tick, 50);
  };
  tick();
});

test('local profile: tree, control channel and a terminal attach all go through wsl.exe', async (t) => {
  const { tmux } = setup(t);
  execFileSync('tmux', ['-S', path.join(process.env.WA_TEST_HOME, 'tmux', `tmux-${process.getuid()}`, 'default'), '-f', '/dev/null', 'new-session', '-d', '-s', 'work', '-x', '100', '-y', '30'],
    { env: { ...process.env, HOME: process.env.WA_TEST_HOME, TMUX_TMPDIR: path.join(process.env.WA_TEST_HOME, 'tmux'), TMUX: '' }, stdio: 'ignore' });
  const spawned = [];
  const orig = nodePty.spawn;
  nodePty.spawn = (file, args, opts) => { spawned.push(file); return orig(file, args, opts); };
  const hub = new Hub(profile(), { sshPath: path.join(__dirname, 'no-such-ssh'), pollMs: 200 });
  t.after(() => { nodePty.spawn = orig; hub.close(); });
  let tree = [];
  hub.on('tree', (x) => { tree = x; });
  hub.start();
  await until(() => tree.some((p) => p.session === 'work'));
  const r = await hub.control.run('echo ok');
  assert.strictEqual(r.out, 'ok\n');
  assert.strictEqual(r.code, 0);
  await hub.selectWindow('work', 0);
  await until(() => hub.tmux && hub.tmux.tty);
  assert.ok(spawned.some((f) => f.endsWith('fake-wsl')), `attach spawned ${spawned.join(',')}`);
  assert.ok(!spawned.some((f) => f.endsWith('no-such-ssh')));
  assert.ok(tmux('list-clients').includes('work'));
});

test('local profile: a cold WSL start (8 s before the first reply) still connects', { timeout: 60000 }, async (t) => {
  setup(t);
  process.env.WA_FAKE_WSL_DELAY = '8';
  const hub = new Hub(profile(), { sshPath: path.join(__dirname, 'no-such-ssh'), pollMs: 200 });
  t.after(() => hub.close());
  const statuses = [];
  hub.on('status', (s) => statuses.push(s));
  hub.start();
  await until(() => statuses.some((s) => s.ok === true), 30000);
});
