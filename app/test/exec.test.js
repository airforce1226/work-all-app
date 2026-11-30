'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const X = require('../lib/exec');

const target = { user: 'u', host: 'h' };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// The command line as ssh hands it to the account's shell, run by sh on this machine.
function runHere(cmd) {
  return new Promise((resolve) => {
    const p = spawn('sh', ['-c', X.command(cmd)], { env: { ...process.env, SHELL: '/bin/sh' } });
    const chunks = [];
    p.stdout.on('data', (d) => chunks.push(d));
    p.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
  });
}
function decode(text) {
  const r = X.reader();
  const out = Buffer.concat(r.feed(text));
  return { r, out: out.toString('utf8'), raw: out };
}

test('a command runs in the account\'s shell: output with stderr, its exit code, quotes and Korean intact', async () => {
  const text = await runHere(`echo "it's  two  spaces"; printf '한글\\n' >&2; exit 3`);
  const { r, out } = decode(text);
  assert.ok(r.started && r.done, text);
  assert.strictEqual(r.code, 3);
  assert.strictEqual(out, "it's  two  spaces\n한글\n");
  assert.strictEqual(r.gap, false);
  for (const line of text.split('\n').filter((l) => l.startsWith('WA_'))) assert.doesNotMatch(line, / /, 'no spaces: ConPTY may turn them into cursor moves');
});

test('a long output comes whole in frames that fit a 1000-column ConPTY line', async () => {
  const text = await runHere('seq 1 50000');
  const { r, out } = decode(text);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(out, Array.from({ length: 50000 }, (_, i) => i + 1).join('\n') + '\n');
  assert.ok(Math.max(...text.split('\n').map((l) => l.length)) < 1000);
});

test('output past the limit is cut (one byte past it read, to tell) and the command ends', async () => {
  const text = await runHere(`head -c ${X.LIMIT + 1000} /dev/zero; echo never`);
  const { r, raw } = decode(text);
  assert.ok(r.done);
  assert.strictEqual(raw.length, X.LIMIT + 1);
  const exact = decode(await runHere(`head -c ${X.LIMIT} /dev/zero`));
  assert.strictEqual(exact.r.bytes, X.LIMIT, 'exactly the limit is whole');
});

test('a command has no terminal: sudo asking for a password fails at once instead of waiting', async (t) => {
  const { spawnSync } = require('child_process');
  if (spawnSync('sh', ['-c', 'setsid -w true']).status !== 0) { t.skip('no setsid -w here'); return; }
  // Inside a pty, as ssh -t runs it: without setsid the prompt would go to the terminal and wait.
  let pty;
  try { pty = require('@lydell/node-pty'); } catch { t.skip('no node-pty'); return; }
  const p = pty.spawn('sh', ['-c', X.command('tty; echo rc=$?')], { cols: 1000, rows: 100, env: { ...process.env, SHELL: '/bin/sh' } });
  let text = '';
  p.onData((d) => { text += d; });
  await new Promise((r) => p.onExit(r));
  const { out } = decode(text);
  assert.match(out, /not a tty/);
  assert.match(out, /rc=1/);
});

test('the command gets no input and does not wait for any', async () => {
  const { r, out } = decode(await runHere('cat; echo done'));
  assert.strictEqual(out, 'done\n');
  assert.strictEqual(r.code, 0);
});

test('reader: frames split across chunks and ConPTY repaints, a missing frame marked', () => {
  const b = (s) => Buffer.from(s).toString('base64');
  const r = X.reader();
  const got = [];
  for (const chunk of ['ssh banner\r\nWA_XS,WA_E\r\nWA_X,1,', `${b('ab')},WA_E\r\n\x1b[H`, `WA_X,1,${b('ab')},WA_E\r\nWA_X,3,${b('cd')},WA_E\r\nWA_XR,0,WA_E\r\n`]) got.push(...r.feed(chunk));
  assert.strictEqual(Buffer.concat(got).toString(), 'abcd');
  assert.ok(r.gap);
  assert.strictEqual(r.code, 0);
  assert.match(r.before, /ssh banner/);
});

test('cleanOutput drops escape sequences and carriage returns', () => {
  assert.strictEqual(X.cleanOutput('\x1b[31mred\x1b[0m\r\nx\ry\x1b]0;t\x07'), 'red\nxy');
});

test('an escape sequence or CR+LF split between frames is still dropped whole', () => {
  const got = [];
  const out = X.outputCleaner((t) => got.push(t));
  for (const part of ['a\x1b[3', '1mred\r', '\nb\x1b', ']0;title\x07c']) out(part);
  out('', true);
  assert.strictEqual(got.join(''), 'ared\nbc');
});

function fakePty() {
  const p = { written: [], killed: 0, write(t) { p.written.push(t); }, kill() { p.killed++; },
    onData(f) { p.data = f; }, onExit(f) { p.exit = f; } };
  return p;
}
const frames = (text, code) => `WA_XS,WA_E\r\nWA_X,1,${Buffer.from(text).toString('base64')},WA_E\r\nWA_XR,${code},WA_E\r\n`;

function rig(password = null) {
  const ptys = [];
  const out = [];
  const lines = [];
  const x = X.run({ cmd: 'uptime', password, target, onOut: (t) => out.push(t), loginMs: 50,
    start: (line) => { lines.push(line); const p = fakePty(); ptys.push(p); return p; } });
  return { x, p: ptys[0], out, lines };
}

test('run: the output and exit code come back and the ssh is closed', async () => {
  const { x, p, out, lines } = rig();
  assert.strictEqual(lines[0], X.command('uptime'));
  p.data(frames('up 3 days\n', 0));
  const r = await x.done;
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.error, null);
  assert.strictEqual(out.join(''), 'up 3 days\n');
  assert.strictEqual(p.killed, 1);
});

test('run: a proven password goes into the login prompt once; a second prompt means it was refused', async () => {
  const { x, p } = rig('secret');
  p.data("u@h's password: ");
  assert.deepStrictEqual(p.written, ['secret\r']);
  p.data("\r\nPermission denied, please try again.\r\nu@h's password: ");
  const r = await x.done;
  assert.strictEqual(r.error, X.MESSAGES.refused);
  assert.strictEqual(r.reason, 'refused');
  assert.strictEqual(r.typed, true);
  assert.strictEqual(r.started, false);
  assert.deepStrictEqual(p.written, ['secret\r']);
});

test('run: stopped while the server checks the typed password: typed, never started (main holds the password then)', async () => {
  const { x, p } = rig('secret');
  p.data("u@h's password: ");
  x.stop();
  const r = await x.done;
  assert.deepStrictEqual([r.typed, r.started, r.reason, r.error], [true, false, null, '중지했습니다']);
});

test('run: with no proven password a prompt ends the run, nothing typed', async () => {
  const { x, p } = rig(null);
  p.data("u@h's password: ");
  const r = await x.done;
  assert.strictEqual(r.error, X.MESSAGES.nopass);
  assert.strictEqual(r.reason, 'nopass');
  assert.deepStrictEqual(p.written, []);
});

test('run: a password prompt in the command\'s output (after the start) is just output', async () => {
  const { x, p, out } = rig('secret');
  p.data(frames('Password:', 1));
  const r = await x.done;
  assert.strictEqual(r.code, 1);
  assert.deepStrictEqual([r.typed, r.started], [false, true]);
  assert.strictEqual(out.join(''), 'Password:');
  assert.deepStrictEqual(p.written, []);
});

test('run: ssh failing before the start says why; no start in time is a timeout; stop ends it', async () => {
  let t = rig();
  t.p.data('ssh: connect to host h port 22: Connection refused\r\n');
  t.p.exit({ exitCode: 255 });
  assert.match((await t.x.done).error, /Connection refused/);

  t = rig();
  assert.strictEqual((await t.x.done).error, X.MESSAGES.timeout);
  assert.strictEqual(t.p.killed, 1);

  t = rig();
  t.p.data('WA_XS,WA_E\r\n');
  await delay(80); // past loginMs: a started run has no time limit
  t.x.stop();
  const r = await t.x.done;
  assert.strictEqual(r.error, '중지했습니다');
  assert.strictEqual(t.p.killed, 1);
});

test('run: a dropped connection after the start is reported, with the output so far', async () => {
  const { x, p, out } = rig();
  p.data(`WA_XS,WA_E\r\nWA_X,1,${Buffer.from('part').toString('base64')},WA_E\r\n`);
  p.exit({ exitCode: 255 });
  const r = await x.done;
  assert.strictEqual(r.error, '연결이 끊겼습니다');
  assert.strictEqual(out.join(''), 'part');
});

test('cleanOutput keeps the colors when asked (the page draws them) and drops every other sequence', () => {
  const s = '\x1b[01;34mdir\x1b[0m \x1b[2K\x1b[?25l\x1b]0;title\x07ok\r\n';
  assert.strictEqual(X.cleanOutput(s, true), '\x1b[01;34mdir\x1b[0m ok\n');
  assert.strictEqual(X.cleanOutput(s), 'dir ok\n');
  let got = '';
  const out = X.outputCleaner((t) => { got += t; }, { keepSgr: true });
  out('a\x1b[3');
  out('1mred\x1b[0m', true);
  assert.strictEqual(got, 'a\x1b[31mred\x1b[0m');
});
