'use strict';
// The % of 내 PC에서 쓰기 (lib/localsetup.js progress): step weights, never going back, the measured part of a step.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../lib/localsetup');

const u16 = (s) => Buffer.from(s, 'utf16le');

test('overallPercent: 0 at the start, rises with each step, 99 at most before done, 100 at done', () => {
  for (const withAgents of [false, true]) {
    const order = L.stepOrder(withAgents);
    const ps = order.map((step) => L.overallPercent({ order, step }));
    assert.strictEqual(ps[0], 0);
    assert.strictEqual(ps[ps.length - 1], 100);
    for (let i = 1; i < ps.length; i++) assert.ok(ps[i] > ps[i - 1], `${order[i]} ${ps}`);
    assert.ok(ps.slice(0, -1).every((p) => p <= 99));
  }
  const order = L.stepOrder(false);
  assert.strictEqual(L.overallPercent({ order, step: 'reboot' }), L.overallPercent({ order, step: 'wsl' }));
  assert.strictEqual(L.overallPercent({ order, step: 'agents' }), 0); // not in the public build's order
  const a = L.overallPercent({ order, step: 'distro' });
  const b = L.overallPercent({ order, step: 'user' });
  assert.ok(L.overallPercent({ order, step: 'distro', sub: 0.5 }) > a && L.overallPercent({ order, step: 'distro', sub: 1 }) <= b);
  assert.strictEqual(L.overallPercent({ order, step: 'memory', sub: 1 }), 99);
});

test('stepOrder matches the weights: every step but done has one', () => {
  for (const s of L.stepOrder(true).filter((x) => x !== 'done')) assert.ok(L.STEP_WEIGHTS[s] > 0, s);
});

test('wslInstallFraction: the last % of the download bar, as the download share of the step; null without one', () => {
  assert.strictEqual(L.wslInstallFraction('Downloading: Ubuntu 24.04 LTS\n'), null);
  assert.strictEqual(L.wslInstallFraction(''), null);
  const f = L.wslInstallFraction('Downloading: Ubuntu\r[====   10.0%   ]\r[=========   45.5%   ]');
  assert.ok(Math.abs(f - 0.455 * 0.8) < 1e-9, String(f));
  assert.strictEqual(L.wslInstallFraction('[==== 100.0% ====]'), 0.8);
  assert.strictEqual(L.wslInstallFraction('use 250% more'), null);
});

test('bootstrapFraction: the steps before the last "[k/N]" bootstrap.sh announced', () => {
  assert.strictEqual(L.bootstrapFraction('copying\n'), null);
  assert.strictEqual(L.bootstrapFraction('\n[1/12] 점검\n'), 0);
  assert.strictEqual(L.bootstrapFraction('\n[1/12] 점검\nok\n\n[4/12] 폴더\n-- 있어서 건너뜀: x\n'), 3 / 12);
  assert.strictEqual(L.bootstrapFraction('   [3/12] not at a line start'), null);
});

test('liveLine: the latest real output line, escape codes and bare bars left out, cut at 120', () => {
  assert.strictEqual(L.liveLine('Downloading: Ubuntu 24.04 LTS\r[====   45.0%   ]\r'), 'Downloading: Ubuntu 24.04 LTS');
  assert.strictEqual(L.liveLine('\x1b[1mget\x1b[0m pkg\n\n'), 'get pkg');
  assert.strictEqual(L.liveLine(''), '');
  assert.strictEqual(L.liveLine('x'.repeat(200)).length, 120);
});

function setup(t, run, agents = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'localprogress-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new L.LocalSetup({ run, elevate: async () => ({ code: 0 }), stateFile: path.join(dir, 's.json'), bundleDir: 'C:\\app\\server',
    wslconfigPath: path.join(dir, '.wslconfig'), windowsUser: 'lee.jh', windowsBuild: 19045, arch: 'x64', location: 'C:\\wsl', bootTime: 0, agents });
}

test('while the distro installs, status().progress has the download %, the time so far and the last line; then it never goes back', async (t) => {
  let s;
  const seen = [];
  const run = async (file, args, opts = {}) => {
    if (args[0] === '-l') return { code: 0, out: u16('  NAME STATE VERSION\r\n* Ubuntu Running 2\r\n'), err: Buffer.alloc(0) };
    if (args[0] === '--install') {
      opts.onData(u16('Downloading: Ubuntu 24.04 LTS\r\n[====  '), 'out');
      opts.onData(u16(' 50.0%   ]'), 'out');
      seen.push(s.status().progress);
      return { code: 0, out: Buffer.alloc(0), err: Buffer.alloc(0) };
    }
    return { code: 0, out: Buffer.alloc(0), err: Buffer.alloc(0) };
  };
  s = setup(t, run);
  s.state.step = 'distro';
  const before = s.status().progress;
  assert.deepStrictEqual(Object.keys(before).sort(), ['percent', 'sub']); // not running: no time, no line
  await s.next();
  const p = seen[0];
  assert.strictEqual(p.sub, 0.4);
  assert.strictEqual(p.line, 'Downloading: Ubuntu 24.04 LTS');
  assert.ok(p.elapsedMs >= 0);
  const order = L.stepOrder(false);
  assert.strictEqual(p.percent, L.overallPercent({ order, step: 'distro', sub: 0.4 }));
  assert.ok(p.percent > before.percent);
  const after = s.status();
  assert.strictEqual(after.step, 'user');
  assert.ok(after.progress.percent >= p.percent);
  assert.strictEqual(after.progress.line, undefined);
  s.state.step = 'distro'; // a vanished distro sends the setup back: the % stays
  assert.strictEqual(s.status().progress.percent, after.progress.percent);
});

test('bootstrap: the numbered steps bootstrap.sh printed so far measure the step', async (t) => {
  let s;
  let mid;
  const run = async (file, args, opts = {}) => {
    if (args.includes('/root/work-all-server/bootstrap.sh')) {
      opts.onData(Buffer.from('\n[1/12] 점검\nok\n\n[6/12] agent·훅\n'), 'out');
      mid = s.status().progress;
    }
    return { code: 0, out: Buffer.alloc(0), err: Buffer.alloc(0) };
  };
  s = setup(t, run);
  s.state.step = 'bootstrap';
  await s.next();
  assert.strictEqual(mid.sub, 5 / 12);
  assert.strictEqual(mid.line, '[6/12] agent·훅');
  const st = s.status();
  assert.strictEqual(st.step, 'done');
  assert.strictEqual(st.progress.percent, 100);
});

test('agents: no measurable %, only the time so far and the last line', async (t) => {
  let s;
  let mid;
  const run = async (file, args, opts = {}) => {
    if (args.join(' ').includes('agent/setup.sh')) { opts.onData(Buffer.from('== Claude Code 설치\ninstalling 42%\n'), 'out'); mid = s.status().progress; }
    return { code: 0, out: Buffer.alloc(0), err: Buffer.alloc(0) };
  };
  s = setup(t, run, ['claude']);
  s.state.step = 'agents';
  await s.next();
  assert.strictEqual(mid.sub, null);
  assert.strictEqual(mid.line, 'installing 42%');
  assert.strictEqual(mid.percent, L.overallPercent({ order: L.stepOrder(true), step: 'agents' }));
});

test('makeRun passes the output to onData as it comes', async () => {
  const run = L.makeRun(require('child_process').spawn);
  const got = [];
  const r = await run(process.execPath, ['-e', 'process.stdout.write("a"); process.stderr.write("b")'], { onData: (d, s) => got.push(s + ':' + d) });
  assert.strictEqual(r.code, 0);
  assert.deepStrictEqual(got.sort(), ['err:b', 'out:a']);
});
