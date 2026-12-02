'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const T = require('../lib/temp');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok) => { for (let i = 0; i < 400 && !ok(); i++) await delay(1); assert.ok(ok(), 'timed out'); };
const target = { user: 'u', host: 'h' };

// A fake /sys under a temp folder: { 'class/hwmon/hwmon0/name': 'coretemp', ... }.
function fakeSys(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-temp-'));
  for (const [rel, text] of Object.entries(files)) {
    const f = path.join(root, 'sys', rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text + '\n');
  }
  return root;
}
// The first frame the script prints, through the command as ssh runs it.
async function firstFrame(root) {
  const p = spawn('sh', ['-c', T.command(root)], { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
  const text = await new Promise((resolve) => {
    let out = '';
    p.stdout.on('data', (d) => { out += d; if (out.includes('WA_TEND')) resolve(out); });
  });
  try { process.kill(-p.pid); } catch { /* ended */ }
  p.stdout.destroy();
  fs.rmSync(root, { recursive: true, force: true });
  return text;
}

test('the script reads the CPU package sensors only, from hwmon or its device folder, with no spaces in the frame', async () => {
  const text = await firstFrame(fakeSys({
    'class/hwmon/hwmon0/name': 'coretemp',
    'class/hwmon/hwmon0/temp1_label': 'Package id 0',
    'class/hwmon/hwmon0/temp1_input': '61000',
    'class/hwmon/hwmon0/temp2_label': 'Core 0',
    'class/hwmon/hwmon0/temp2_input': '58000',
    'class/hwmon/hwmon1/name': 'nvme',
    'class/hwmon/hwmon1/temp1_input': '40000',
    'class/hwmon/hwmon2/device/name': 'coretemp',
    'class/hwmon/hwmon2/device/temp1_label': 'Package id 1',
    'class/hwmon/hwmon2/device/temp1_input': '72500',
  }));
  const { frames } = T.parseFrames(text);
  assert.strictEqual(frames.length, 1, text);
  assert.deepStrictEqual(frames[0].sensors, [{ name: 'coretemp/Package id 0', c: 61 }, { name: 'coretemp/Package id 1', c: 72.5 }]);
  assert.doesNotMatch(text.match(/WA_TEMP.*WA_TEND/)[0], / /, 'no spaces: ConPTY may turn them into cursor moves');
});

test('the script takes every sensor of a CPU chip with no package one, else the CPU thermal zones, else says none', async () => {
  const amd = T.parseFrames(await firstFrame(fakeSys({
    'class/hwmon/hwmon3/name': 'cpu_thermal',
    'class/hwmon/hwmon3/temp1_input': '48000',
  }))).frames[0];
  assert.deepStrictEqual(amd.sensors, [{ name: 'cpu thermal/temp1', c: 48 }]);
  const zone = T.parseFrames(await firstFrame(fakeSys({
    'class/thermal/thermal_zone0/type': 'acpitz',
    'class/thermal/thermal_zone0/temp': '27800',
    'class/thermal/thermal_zone1/type': 'x86_pkg_temp',
    'class/thermal/thermal_zone1/temp': '66000',
  }))).frames[0];
  assert.deepStrictEqual(zone.sensors, [{ name: 'x86 pkg temp', c: 66 }]);
  const none = T.parseFrames(await firstFrame(fakeSys({ 'class/thermal/thermal_zone0/type': 'acpitz', 'class/thermal/thermal_zone0/temp': '27800' })));
  assert.deepStrictEqual(none.frames, [{ none: true }]);
});

test('parseFrames finds frames among ConPTY repaints and split chunks, and drops values that are no temperature', () => {
  const a = T.parseFrames('banner\x1b[?25l\x1b[1;1HWA_TEMP,1,k10temp/Tctl:55125;zone:47;bad:x;hot:999000;,WA_TEND\x1b[KWA_TEMP,2,k10');
  assert.deepStrictEqual(a.frames, [{ seq: 1, sensors: [{ name: 'k10temp/Tctl', c: 55.125 }, { name: 'zone', c: 47 }] }]);
  const b = T.parseFrames(a.rest + 'temp/Tctl:56000;,WA_TEND');
  assert.deepStrictEqual(b.frames, [{ seq: 2, sensors: [{ name: 'k10temp/Tctl', c: 56 }] }]);
});

test('summary shows the hottest sensor and its level', () => {
  const s = (...c) => T.summary({ sensors: c.map((x, i) => ({ name: `s${i}`, c: x })) });
  assert.deepStrictEqual(s(50.4, 61.6), { c: 62, level: 'ok', sensors: [{ name: 's0', c: 50 }, { name: 's1', c: 62 }] });
  assert.strictEqual(s(T.WARN).level, 'warn');
  assert.strictEqual(s(40, T.HOT).level, 'hot');
  assert.strictEqual(s(), null);
});

function fakePty() {
  const p = { written: [], killed: 0, write(t) { p.written.push(t); }, kill() { p.killed++; },
    onData(f) { p.data = f; }, onExit(f) { p.exit = f; } };
  return p;
}
function rig(password = null, opts = {}) {
  const ptys = [];
  const states = [];
  const outcomes = [];
  const calls = { login: 0, end: 0 };
  const w = T.watch({ start: () => { const p = fakePty(); ptys.push(p); return p; }, password: () => password, target,
    onState: (s) => states.push(s), outcome: (k) => outcomes.push(k), onLogin: () => calls.login++, onEnd: () => calls.end++,
    loginMs: 200, frameWaitMs: 200, retryMs: 10, maxRetryMs: 40, busyMs: 5, reconnectMs: 5, ...opts });
  return { w, ptys, states, outcomes, calls };
}
const frame = (seq, milli = 64000) => `WA_TEMP,${seq},coretemp/Package_id_0:${milli};,WA_TEND\r\n`;

test('a key login shows each new frame and skips repainted ones', async () => {
  const r = rig();
  await until(() => r.ptys.length === 1);
  assert.deepStrictEqual(r.states[0], { note: T.NOTES.waiting });
  r.ptys[0].data(frame(1));
  r.ptys[0].data(frame(1)); // a repaint
  r.ptys[0].data(frame(2, 71000));
  const temps = r.states.filter((s) => s.temp).map((s) => [s.temp.c, s.temp.level]);
  assert.deepStrictEqual(temps, [[64, 'ok'], [71, 'warn']]);
  assert.strictEqual(r.calls.login, 1);
  r.w.stop();
  assert.strictEqual(r.ptys[0].killed, 1);
});

test('a stored password goes in once; a second prompt stops the badge as refused, with no retry', async () => {
  const r = rig('pw');
  await until(() => r.ptys.length === 1);
  r.ptys[0].data("u@h's password:");
  assert.deepStrictEqual(r.ptys[0].written, ['pw\r']);
  r.ptys[0].data("\r\nPermission denied, please try again.\r\nu@h's password:");
  assert.deepStrictEqual(r.outcomes, ['refused']);
  assert.strictEqual(r.calls.end, 1);
  await delay(40);
  assert.strictEqual(r.ptys.length, 1, 'never tried again');
});

test('a prompt with no password to type stops as nopass; a login that broke off after the password is unproven', async () => {
  const a = rig();
  await until(() => a.ptys.length === 1);
  a.ptys[0].data("u@h's password:");
  assert.deepStrictEqual(a.outcomes, ['nopass']);
  assert.deepStrictEqual(a.ptys[0].written, []);
  const b = rig('pw');
  await until(() => b.ptys.length === 1);
  b.ptys[0].data("u@h's password:");
  b.ptys[0].exit({ exitCode: 255 });
  assert.deepStrictEqual(b.outcomes, ['unproven']);
  await delay(40);
  assert.strictEqual(b.ptys.length, 1);
});

test('a connection that fails before any login is retried later with what ssh said; one that dropped reconnects', async () => {
  const r = rig();
  await until(() => r.ptys.length === 1);
  r.ptys[0].data('ssh: connect to host h port 22: Connection timed out\r\n');
  r.ptys[0].exit({ exitCode: 255 });
  assert.match(r.states.at(-1).note, /Connection timed out/);
  await until(() => r.ptys.length === 2);
  r.ptys[1].data(frame(1));
  r.ptys[1].exit({ exitCode: 0 });
  assert.strictEqual(r.states.at(-1).note, T.NOTES.dropped);
  await until(() => r.ptys.length === 3);
  assert.deepStrictEqual(r.outcomes, []);
  r.w.stop();
});

test('a server with no sensor stops with a note; a busy account waits for its turn', async () => {
  const a = rig();
  await until(() => a.ptys.length === 1);
  a.ptys[0].data('WA_TNONE,WA_TEND\r\n');
  assert.deepStrictEqual(a.states.at(-1), { note: T.NOTES.nosensor, stopped: true });
  await delay(40);
  assert.strictEqual(a.ptys.length, 1);
  let busy = true;
  const b = rig('pw', { busy: () => busy });
  await delay(30);
  assert.strictEqual(b.ptys.length, 0);
  busy = false;
  await until(() => b.ptys.length === 1);
  b.w.stop();
});

test('no frame for a while counts as a drop once the login is over', async () => {
  const r = rig(null, { frameWaitMs: 20 });
  await until(() => r.ptys.length === 1);
  r.ptys[0].data(frame(1));
  await until(() => r.ptys[0].killed === 1);
  assert.strictEqual(r.states.at(-1).note, T.NOTES.dropped);
  r.w.stop();
});

test('stop() during a password login ends the attempt and counts it as unproven; after the login it is just a stop', async () => {
  const a = rig('pw');
  await until(() => a.ptys.length === 1);
  a.ptys[0].data("u@h's password:");
  a.w.stop();
  assert.strictEqual(a.calls.end, 1, 'the account is let go');
  assert.deepStrictEqual(a.outcomes, ['unproven']);
  a.w.stop();
  assert.strictEqual(a.calls.end, 1);
  const b = rig('pw');
  await until(() => b.ptys.length === 1);
  b.ptys[0].data("u@h's password:");
  b.ptys[0].data(frame(1));
  b.w.stop();
  assert.deepStrictEqual(b.outcomes, []);
  assert.strictEqual(b.calls.end, 1);
});

test('a spawn that fails asks for no password and backs off', async () => {
  let reads = 0;
  let tries = 0;
  const states = [];
  const w = T.watch({ start: () => { tries++; throw new Error('no ssh'); }, password: () => { reads++; return 'pw'; }, target,
    onState: (s) => states.push(s), outcome: () => {}, retryMs: 10, maxRetryMs: 40 });
  await until(() => tries >= 3);
  w.stop();
  assert.strictEqual(reads, 0);
  assert.match(states.at(-1).note, /no ssh/);
});

test('a connection that drops soon after its login backs off instead of reconnecting at once', async () => {
  const r = rig(null, { reconnectMs: 0, retryMs: 30, maxRetryMs: 30, stableMs: 1000 });
  await until(() => r.ptys.length === 1);
  r.ptys[0].data(frame(1));
  r.ptys[0].exit({ exitCode: 0 });
  await delay(10);
  assert.strictEqual(r.ptys.length, 1, 'waits the back-off');
  await until(() => r.ptys.length === 2);
  r.w.stop();
});
