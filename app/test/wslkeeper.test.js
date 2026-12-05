'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const K = require('../lib/wslkeeper');

const LOOP = 'while tmux has-session 2>/dev/null; do sleep 30; done';

test('script: the loop that lasts while the tmux server has a session; WA_KEEPER_SLEEP shortens the sleep', () => {
  const saved = process.env.WA_KEEPER_SLEEP;
  try {
    delete process.env.WA_KEEPER_SLEEP;
    assert.strictEqual(K.script(), LOOP);
    process.env.WA_KEEPER_SLEEP = '1';
    assert.strictEqual(K.script(), 'while tmux has-session 2>/dev/null; do sleep 1; done');
    process.env.WA_KEEPER_SLEEP = 'x; rm -rf /';
    assert.strictEqual(K.script(), LOOP, 'anything but a positive number is the default');
    assert.strictEqual(K.script(5), 'while tmux has-session 2>/dev/null; do sleep 5; done');
  } finally {
    if (saved === undefined) delete process.env.WA_KEEPER_SLEEP; else process.env.WA_KEEPER_SLEEP = saved;
  }
});

// A private tmux server: a tmux wrapper pinned to a socket in the test dir (-S), TMUX unset, so the real
// server (or the pane this test may run in) is never reached.
function privateTmux(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-keeper-'));
  const bin = path.join(dir, 'bin');
  const sock = path.join(dir, 'tmux', 'default');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
  const real = spawnSync('sh', ['-c', 'PATH=/usr/local/bin:/usr/bin:/bin command -v tmux'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\nexec ${real} -f /dev/null -S '${sock}' "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMUX_TMPDIR: path.dirname(sock), HOME: dir, WA_KEEPER_SLEEP: '1' };
  delete env.TMUX;
  delete env.TMUX_PANE;
  const tmux = (...args) => spawnSync(path.join(bin, 'tmux'), args, { env, encoding: 'utf8' });
  t.after(() => { tmux('kill-server'); fs.rmSync(dir, { recursive: true, force: true }); });
  return { env, tmux };
}

const exited = (p, ms) => new Promise((resolve) => {
  if (p.exitCode !== null || p.signalCode !== null) { resolve(true); return; }
  const timer = setTimeout(() => resolve(false), ms);
  p.once('exit', () => { clearTimeout(timer); resolve(true); });
});

test('the keeper runs while a session exists, its check finds it, and it ends by itself after the last session', async (t) => {
  const { env, tmux } = privateTmux(t);
  assert.strictEqual(tmux('new-session', '-d', '-s', 'k', 'sleep 600').status, 0);
  // the same bash -c line start() hands to wsl.exe, sleep from WA_KEEPER_SLEEP=1
  const sleepSec = Number(env.WA_KEEPER_SLEEP);
  const p = spawn('bash', ['-c', K.command(sleepSec)], { env, stdio: 'ignore' });
  t.after(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } });
  assert.strictEqual(await exited(p, 2500), false, 'still running while the session exists');
  const check = spawnSync('sh', ['-c', K.CHECK_SCRIPT], { env, encoding: 'utf8' });
  assert.strictEqual(K.parseCheck(check.stdout), true, check.stdout + check.stderr);
  assert.strictEqual(tmux('kill-server').status, 0);
  assert.strictEqual(await exited(p, 35000), true, 'gone within 35 s of the last session');
  const after = spawnSync('sh', ['-c', K.CHECK_SCRIPT], { env, encoding: 'utf8' });
  assert.strictEqual(K.parseCheck(after.stdout), false, after.stdout + after.stderr);
});

test('the keeper ends at once when the tmux server has no session', async (t) => {
  const { env } = privateTmux(t);
  const p = spawn('bash', ['-c', K.command(1)], { env, stdio: 'ignore' });
  assert.strictEqual(await exited(p, 5000), true);
});

test('parseCheck: 1, 0 or unknown', () => {
  assert.strictEqual(K.parseCheck('WA_KEEPER=1\n'), true);
  assert.strictEqual(K.parseCheck('noise\nWA_KEEPER=0\r\n'), false);
  assert.strictEqual(K.parseCheck(''), null);
  assert.strictEqual(K.parseCheck(undefined), null);
});

function fakeSpawn() {
  const calls = [];
  const fn = (file, args, opts) => {
    const child = { unrefs: 0, unref() { this.unrefs++; }, handlers: {}, on(ev, h) { this.handlers[ev] = h; return this; } };
    calls.push({ file, args, opts, child });
    return child;
  };
  return { fn, calls };
}

test('start: wsl.exe -d <distro> -u <user> --cd ~ -e bash -c "exec -a wa-keeper ...", detached, hidden, unref', () => {
  const saved = process.env.WA_KEEPER_SLEEP;
  delete process.env.WA_KEEPER_SLEEP;
  try {
    const s = fakeSpawn();
    const child = K.start({ wslPath: 'C:\\Windows\\System32\\wsl.exe', distro: 'work-all', user: 'leejh', spawn: s.fn });
    assert.strictEqual(s.calls.length, 1);
    const c = s.calls[0];
    assert.strictEqual(c.file, 'C:\\Windows\\System32\\wsl.exe');
    // started in the Linux home from the PC's home folder: never in the app's folder (an update removes old ones)
    assert.deepStrictEqual(c.args, ['-d', 'work-all', '-u', 'leejh', '--cd', '~', '-e', 'bash', '-c', `exec -a wa-keeper bash -c '${LOOP}'`]);
    assert.deepStrictEqual(c.opts, { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.homedir() });
    assert.strictEqual(c.child.unrefs, 1);
    assert.strictEqual(typeof c.child.handlers.error, 'function', 'a failed spawn never throws later');
    assert.strictEqual(child, c.child);
    assert.throws(() => K.start({ wslPath: 'w', distro: 'a b', user: 'leejh', spawn: s.fn }), /wsl\.distro/);
    assert.throws(() => K.start({ wslPath: 'w', distro: 'work-all', user: "x'y", spawn: s.fn }), /wsl\.user/);
    assert.strictEqual(s.calls.length, 1);
  } finally {
    if (saved !== undefined) process.env.WA_KEEPER_SLEEP = saved;
  }
});

test('ensure: starts one only when the check through the control channel finds none', async () => {
  const opts = { wslPath: 'wsl', distro: 'work-all', user: 'leejh' };
  let s = fakeSpawn();
  const scripts = [];
  assert.strictEqual(await K.ensure({ ...opts, spawn: s.fn, run: async (x) => { scripts.push(x); return { out: 'WA_KEEPER=1\n' }; } }), 'running');
  assert.deepStrictEqual(scripts, [K.CHECK_SCRIPT]);
  assert.strictEqual(s.calls.length, 0);
  assert.strictEqual(await K.ensure({ ...opts, spawn: s.fn, run: async () => ({ out: 'WA_KEEPER=0\n' }) }), 'started');
  assert.strictEqual(s.calls.length, 1);
  s = fakeSpawn();
  assert.strictEqual(await K.ensure({ ...opts, spawn: s.fn, run: async () => { throw new Error('timeout'); } }), 'unknown');
  assert.strictEqual(await K.ensure({ ...opts, spawn: s.fn, run: async () => ({ out: 'garbage' }) }), 'unknown');
  assert.strictEqual(s.calls.length, 0, 'not sure: no second keeper');
});

test('sessionsOf: the projects of a tree that have a tmux session', () => {
  assert.strictEqual(K.sessionsOf([{ windows: [] }, { windows: [{ index: 0 }] }, { windows: [{ index: 0 }, { index: 1 }] }]), 2);
  assert.strictEqual(K.sessionsOf([]), 0);
  assert.strictEqual(K.sessionsOf(null), 0);
});

test('Keeper: checks when sessions appear, not on every tree; again after the sessions went and came back, or later', async () => {
  let now = 1000;
  const results = [];
  let answer = 'started';
  const keeper = new K.Keeper(async () => { results.push(now); return answer; }, { recheckMs: 60000, retryMs: 5000, now: () => now });
  assert.strictEqual(keeper.tree(0), null, 'no session: nothing to keep');
  assert.strictEqual(await keeper.tree(2), 'started');
  assert.strictEqual(keeper.tree(2), null);
  now += 30000;
  assert.strictEqual(keeper.tree(3), null, 'not yet due');
  keeper.tree(0);
  assert.strictEqual(await keeper.tree(1), 'started', 'sessions came back: the old keeper may have ended');
  now += 60000;
  answer = 'unknown';
  assert.strictEqual(await keeper.tree(1), 'unknown', 'due again after recheckMs');
  now += 5000;
  answer = 'running';
  assert.strictEqual(await keeper.tree(1), 'running', 'an unknown answer is retried sooner');
  assert.strictEqual(results.length, 4);
  // one check at a time
  let release;
  const slow = new K.Keeper(() => new Promise((r) => { release = r; }), { now: () => now });
  const first = slow.tree(1);
  slow.tree(0);
  assert.strictEqual(slow.tree(1), null, 'a check is running');
  await new Promise((r) => setImmediate(r));
  release('running');
  assert.strictEqual(await first, 'running');
  const failing = new K.Keeper(async () => { throw new Error('x'); }, { now: () => now });
  assert.strictEqual(await failing.tree(1), 'unknown');
});
