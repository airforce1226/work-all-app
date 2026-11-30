'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const St = require('../lib/stats');

const frame = (busy, total, extra = '/:1000000:500000;') => `WA_STAT,1,${busy},${total},4,8388608,4194304,2097152,2097152,0.52,${extra},WA_END\r\n`;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const target = { user: 'u', host: 'h' };
const until = async (ok) => { for (let i = 0; i < 400 && !ok(); i++) await delay(1); assert.ok(ok(), 'timed out'); };

function fakePty() {
  const p = { written: [], killed: 0, write(t) { p.written.push(t); }, kill() { p.killed++; },
    onData(f) { p.data = f; }, onExit(f) { p.exit = f; } };
  return p;
}
function rig(password = null, opts = {}) {
  const ptys = [];
  const got = [];
  let reads = 0;
  const w = St.watch({ start: () => { const p = fakePty(); ptys.push(p); return p; }, password: () => { reads++; return password; }, target,
    onStats: (s) => got.push(s), quietMs: 5, pollMs: 2, frameWaitMs: 200, retryMs: 10, ...opts });
  return { w, ptys, got, reads: () => reads };
}

test('the script on this machine prints frames the parser reads, through the command as ssh runs it', async () => {
  const p = spawn('sh', ['-c', St.command()], { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
  const text = await new Promise((resolve) => {
    let out = '';
    p.stdout.on('data', (d) => { out += d; if (out.includes('WA_END')) resolve(out); });
  });
  process.kill(-p.pid); // the whole pipeline, as the pty's hangup does on a server
  p.stdout.destroy();
  const { frames } = St.parseFrames(text);
  assert.strictEqual(frames.length, 1, text);
  const f = frames[0];
  assert.ok(f.memTotalKb > 0 && f.memFreeKb > 0 && f.memFreeKb <= f.memTotalKb, text);
  assert.ok(f.cpuTotal > f.cpuBusy && f.cpus > 0, text);
  assert.ok(f.disks.some((d) => d.mount === '/' && d.totalKb > 0), text);
  assert.doesNotMatch(text.match(/WA_STAT.*WA_END/)[0], / /, 'no spaces: ConPTY may turn them into cursor moves');
});

test('parseFrames finds frames among ConPTY repaints and split chunks, and keeps a partial one', () => {
  const a = St.parseFrames(`banner\x1b[?25l\x1b[1;1H${frame(10, 100)}\x1b[KWA_STAT,2,20`);
  assert.strictEqual(a.frames.length, 1);
  assert.strictEqual(a.frames[0].memFreeKb, 4194304);
  assert.deepStrictEqual(a.frames[0].disks, [{ mount: '/', totalKb: 1000000, freeKb: 500000 }]);
  const b = St.parseFrames(a.rest + ',200,4,8388608,4194304,0,0,1.00,,WA_END');
  assert.strictEqual(b.frames.length, 1);
  assert.strictEqual(b.frames[0].cpuTotal, 200);
  assert.deepStrictEqual(b.frames[0].disks, []);
  assert.strictEqual(St.parseFrames('WA_STAT,1,x,WA_END').frames.length, 0, 'not numbers');
  assert.strictEqual(a.frames[0].seq, 1);
});

test('summary shows free room, the CPU since the last frame, and warns when it runs out', () => {
  const [f0] = St.parseFrames(frame(100, 1000)).frames;
  const [f1] = St.parseFrames(frame(180, 1100, '/:1000000:50000;/data:4294967296:2147483648;/boot:1000:10;/var/lib/docker:9999999999:1;')).frames;
  const first = St.summary(f0, null);
  assert.strictEqual(first.parts[0].value, '…', 'no CPU figure from one frame');
  const s = St.summary(f1, f0);
  const by = (l) => s.parts.find((p) => p.label === l);
  assert.deepStrictEqual(by('CPU'), { label: 'CPU', value: '80%', warn: false });
  assert.deepStrictEqual(by('램 여유'), { label: '램 여유', value: '4.0G / 8.0G', warn: false });
  assert.deepStrictEqual(by('디스크 여유 /'), { label: '디스크 여유 /', value: '49M / 977M', warn: true });
  assert.strictEqual(by('디스크 여유 /data').value, '2.0T / 4.0T');
  assert.ok(!by('디스크 여유 /boot') && !by('디스크 여유 /var/lib/docker'), 'mounts of no use are left out');
  assert.strictEqual(s.parts[2].label, '디스크 여유 /', '/ comes first');
  assert.strictEqual(by('스왑 여유').value, '2.0G / 2.0G');
  assert.strictEqual(by('부하').warn, false);
  assert.match(s.title, /스왑 여유: 2\.0G/);
  assert.match(s.title, /디스크 여유 \/data: 2\.0T/);
  const noSwap = St.parseFrames('WA_STAT,1,1,2,2,100,5,0,0,3.50,,WA_END').frames[0];
  const n = St.summary(noSwap, null);
  assert.ok(!n.parts.some((p) => p.label === '스왑 여유'));
  assert.strictEqual(n.parts.find((p) => p.label === '램 여유').warn, true);
  assert.strictEqual(n.parts.find((p) => p.label === '부하').warn, true);
});

test('fmtKb', () => {
  assert.strictEqual(St.fmtKb(512), '512K');
  assert.strictEqual(St.fmtKb(2048), '2.0M');
  assert.strictEqual(St.fmtKb(50 * 1024 * 1024), '50G');
});

test('no stats connection before the tab has logged in; a key login then shows figures', async () => {
  const { w, ptys, got } = rig();
  await delay(30);
  assert.strictEqual(ptys.length, 0, 'nothing printed yet');
  w.mainData("u@h's password:");
  await delay(30);
  assert.strictEqual(ptys.length, 0, 'still at the password prompt');
  w.mainData('\r\nWelcome\r\n$ ');
  await delay(30);
  assert.strictEqual(ptys.length, 1);
  ptys[0].data(frame(1, 2));
  assert.strictEqual(got.length, 1);
  assert.ok(got[0].parts);
  assert.ok(!got.some((g) => JSON.stringify(g).includes('WA_STAT')));
  w.stop();
  assert.strictEqual(ptys[0].killed, 1, 'stop ends the connection');
});

test('the stored password goes into the stats login, once', async () => {
  const { w, ptys, got } = rig('secret');
  w.mainData("u@h's password:");
  w.mainTyped();
  w.mainData('\r\nWelcome\r\n$ ');
  await delay(30);
  const p = ptys[0];
  p.data("u@h's password:");
  assert.deepStrictEqual(p.written, ['secret\r']);
  assert.strictEqual(p.killed, 0);
  assert.strictEqual(w.passwordVerified('secret'), false, 'not before the figures prove it');
  p.data('\r\n');
  p.data(frame(1, 2));
  assert.ok(got[0].parts);
  assert.strictEqual(w.passwordVerified('secret'), true);
  assert.strictEqual(w.passwordVerified('edited'), false, 'a password edited since is not proven');
  assert.strictEqual(w.passwordVerified(null), false);
  w.stop();
  assert.strictEqual(w.passwordVerified('secret'), false, 'not after the tab is gone');
});

test('a stored password the tab login refused is not tried again', async () => {
  let refusals = 0;
  const { w, ptys, got, reads } = rig('wrong', { onRefused: () => refusals++ });
  w.mainData("u@h's password:");
  assert.strictEqual(refusals, 0, 'the first prompt is not a refusal');
  w.mainTyped();
  w.mainData("\r\nPermission denied, please try again.\r\nu@h's password:");
  w.mainData("u@h's password:"); // a repaint of the same prompt
  assert.strictEqual(refusals, 1, 'the refusal is told once');
  w.mainData('\r\nWelcome\r\n$ '); // the user typed the right one
  await delay(30);
  assert.strictEqual(reads(), 0, 'password not even read');
  ptys[0].data("u@h's password:");
  assert.deepStrictEqual(ptys[0].written, []);
  assert.strictEqual(ptys[0].killed, 1);
  assert.strictEqual(got.pop().note, St.NOTES.refused);
  await delay(30);
  assert.strictEqual(ptys.length, 1, 'no retry');
  w.stop();
});

test('while the server is still checking the typed password nothing connects, then a refusal keeps it out', async () => {
  const { w, ptys } = rig('wrong');
  w.mainData("u@h's password:");
  w.mainTyped();
  w.mainData('\r\n');
  await delay(30); // PAM's delay: only an echoed line break so far
  assert.strictEqual(ptys.length, 0);
  w.mainData('Permission denied (publickey,password).\r\n');
  await delay(30); // ssh printed its refusal and is about to end
  assert.strictEqual(ptys.length, 0);
  w.stop();
});

test('a banner before a slow password prompt costs no password, and the figures come once the tab logged in', async () => {
  const { w, ptys, got, reads } = rig('secret');
  w.mainData("Warning: Permanently added 'h' to the list of known hosts.\r\n");
  await delay(30);
  assert.strictEqual(ptys.length, 1, 'could be a key login');
  assert.strictEqual(reads(), 0);
  ptys[0].data("u@h's password:");
  assert.deepStrictEqual(ptys[0].written, [], 'no password sent while the tab has not logged in');
  w.mainData("u@h's password:");
  w.mainTyped();
  w.mainData('\r\nWelcome\r\n$ ');
  await delay(30);
  assert.strictEqual(ptys.length, 2);
  ptys[1].data("u@h's password:");
  assert.deepStrictEqual(ptys[1].written, ['secret\r']);
  ptys[1].data(frame(1, 2));
  assert.ok(got.pop().parts);
  w.stop();
});

test('a login typed by hand (the typer stopped) never sends the stored password, which may be stale', async () => {
  const { w, ptys, reads } = rig('stale');
  w.mainData("u@h's password:");
  w.mainData('\r\nWelcome\r\n$ ');
  await delay(30);
  ptys[0].data("u@h's password:");
  assert.strictEqual(reads(), 0);
  assert.deepStrictEqual(ptys[0].written, []);
  w.stop();
});

test('a kill that never reports an exit still ends the attempt with its note', async () => {
  const { w, ptys, got } = rig();
  w.mainData('$ ');
  await delay(30);
  ptys[0].data("u@h's password:"); // the fake pty reports no exit on kill
  assert.strictEqual(got.pop().note, St.NOTES.nokey);
  w.stop();
});

test('frames that stop arriving count as a drop; ConPTY repaints do not repeat a frame', async () => {
  const { w, ptys, got } = rig(null, { frameWaitMs: 15, retryMs: 5 });
  w.mainData('$ ');
  await until(() => ptys.length === 1);
  const f = (n, b, t) => `WA_STAT,${n},${b},${t},4,100,50,0,0,0.1,/:100:50;,WA_END\r\n`;
  ptys[0].data(f(1, 1, 2));
  ptys[0].data(f(2, 2, 4) + f(1, 1, 2));
  assert.strictEqual(got.length, 2);
  await until(() => ptys.length >= 2);
  assert.ok(ptys[0].killed >= 1, 'the silent connection is ended and replaced');
  w.stop();
});

test('retries stop after a few failures, and a retry that fails does not end them at once', async () => {
  const { w, ptys, got } = rig(null, { retryMs: 2, frameWaitMs: 5 });
  w.mainData('$ ');
  await until(() => ptys.length === 1);
  ptys[0].data(frame(1, 2));
  await until(() => got[got.length - 1].note === St.NOTES.failed);
  assert.strictEqual(ptys.length, 6, 'the first and five retries');
  assert.strictEqual(got.pop().note, St.NOTES.failed);
  const n = ptys.length;
  await delay(30);
  assert.strictEqual(ptys.length, n);
  w.stop();
});

test('no password stored: the prompt ends the attempt and says what would help, with no retry', async () => {
  const { w, ptys, got } = rig();
  w.mainData('$ ');
  await delay(30);
  ptys[0].data("u@h's password:");
  assert.strictEqual(ptys[0].killed, 1);
  assert.strictEqual(got.pop().note, St.NOTES.nokey);
  await delay(40);
  assert.strictEqual(ptys.length, 1);
  w.stop();
});

test('a server that sends no frame (a router, not Linux) is given up on, with no retry', async () => {
  const { w, ptys, got } = rig(null, { frameWaitMs: 15 });
  w.mainData('router> ');
  await delay(50);
  assert.strictEqual(ptys.length, 1);
  assert.strictEqual(ptys[0].killed, 1);
  assert.strictEqual(got.pop().note, St.NOTES.failed);
  w.stop();
});

test('a connection that gave figures and dropped reconnects while the tab lives, and not after stop', async () => {
  const { w, ptys, got } = rig();
  w.mainData('$ ');
  await delay(30);
  ptys[0].data(frame(1, 2));
  ptys[0].exit({ exitCode: 255 });
  assert.strictEqual(got.pop().note, St.NOTES.dropped);
  await delay(30);
  assert.strictEqual(ptys.length, 2);
  ptys[1].data(frame(1, 2));
  ptys[1].exit({ exitCode: 255 });
  w.stop();
  await delay(30);
  assert.strictEqual(ptys.length, 2);
});

test('a key login that gives figures does not vouch for a password', async () => {
  const { w, ptys } = rig('secret');
  w.mainData('\r\nWelcome\r\n$ ');
  await until(() => ptys.length === 1);
  ptys[0].data(frame(1, 2));
  assert.strictEqual(w.passwordVerified('secret'), false, 'figures with no password typed prove nothing');
  w.stop();
});
