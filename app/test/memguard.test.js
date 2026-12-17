'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const m = require('../lib/memguard');

const GB = 1024 * 1024;
const meminfo = (availGb, swapTotalGb = 8, swapFreeGb = 8) => [
  `MemTotal:       ${64 * GB} kB`, `MemFree:        ${GB} kB`, `MemAvailable:   ${Math.round(availGb * GB)} kB`,
  `SwapTotal:      ${swapTotalGb * GB} kB`, `SwapFree:       ${Math.round(swapFreeGb * GB)} kB`];
const proc = (pid, rssGb, args, extra = {}) => ({ pid, uid: 1002, rssKb: Math.round(rssGb * GB), elapsedS: 60, start: 1000 + pid, sum: '1-2',
  comm: base(args), cwd: '/home/u/project/alpha', cwdBase: 'alpha', args, ...extra });
const base = (a) => a.split(' ')[0].split('/').pop();
const sample = (availGb, procs = [], swapFreeGb = 8) => ({ uid: 1002, mem: m.parseMeminfo(meminfo(availGb, 8, swapFreeGb)), procs });

test('normalizeSettings: team defaults, ranges, and a warn band below the kill line', () => {
  assert.deepStrictEqual(m.normalizeSettings(undefined), { memAvailGb: 6, swapPct: 80, rssKillGb: 16, rssWarnGb: 8 });
  assert.deepStrictEqual(m.normalizeSettings({ memAvailGb: '4', swapPct: 500, rssKillGb: 'x', rssWarnGb: '' }), { memAvailGb: 4, swapPct: 100, rssKillGb: 16, rssWarnGb: 8 });
  assert.deepStrictEqual(m.normalizeSettings({ rssKillGb: 10, rssWarnGb: 12 }), { memAvailGb: 6, swapPct: 80, rssKillGb: 10, rssWarnGb: 5 });
});

test('parseMeminfo reads MemAvailable and swap use', () => {
  const v = m.parseMeminfo(meminfo(5, 8, 1));
  assert.strictEqual(v.availKb, 5 * GB);
  assert.strictEqual(v.swapPct, 87.5);
  assert.strictEqual(m.parseMeminfo(['MemTotal: 1 kB']), null);
  assert.strictEqual(m.parseMeminfo([...meminfo(5, 0, 0)]).swapPct, 0);
});

test('parse keeps only the own uid and well-formed process lines', () => {
  const out = ['WA_UID=1002', ...meminfo(30).map((l) => 'WA_M ' + l),
    'WA_P\t500\t1002\t2048\t65\t9999\t123-45\tpython3\t/home/u/project/beta\tpython3 -m pytest -x',
    'WA_P\t501\t0\t9999\t65\t9999\t1-2\tsshd\t/\tsshd: u',
    'WA_P\tx\t1002\t1\t1\t1\t1-2\tbad\t/\tbad',
    'noise'].join('\n');
  const s = m.parse(out);
  assert.strictEqual(s.uid, 1002);
  assert.strictEqual(s.mem.availKb, 30 * GB);
  assert.strictEqual(s.procs.length, 1);
  assert.deepStrictEqual({ ...s.procs[0] }, { pid: 500, uid: 1002, rssKb: 2048, elapsedS: 65, start: 9999, sum: '123-45', comm: 'python3',
    cwd: '/home/u/project/beta', cwdBase: 'beta', args: 'python3 -m pytest -x' });
  assert.throws(() => m.parse('garbage'), /읽지 못했습니다/);
});

test('workKind offers only work processes, never agents, tmux, ssh, monitors or shells', () => {
  const k = (args, comm) => m.workKind({ args, comm: comm || base(args) });
  assert.strictEqual(k('/usr/bin/python3 -m pytest -q tests'), 'pytest');
  assert.strictEqual(k('/home/u/.venv/bin/python /home/u/.venv/bin/pytest -x'), 'pytest');
  assert.strictEqual(k('pytest -x', 'pytest'), 'pytest');
  assert.strictEqual(k('python3 manage.py runserver'), 'python');
  assert.strictEqual(k('/home/u/.venv/bin/python /home/u/.venv/bin/uvicorn app:app'), 'uvicorn');
  assert.strictEqual(k('node /home/u/project/x/node_modules/.bin/vitest run'), 'vitest');
  assert.strictEqual(k('node /usr/lib/node_modules/npm/bin/npm-cli.js run dev'), 'npm');
  assert.strictEqual(k('npm run dev', 'npm run dev'), 'npm');
  assert.strictEqual(k('node server.js'), 'node');
  assert.strictEqual(k('node /home/u/project/x/node_modules/.bin/vite'), 'vite');
  for (const [args, comm] of [['claude --resume x'], ['node /home/u/.local/bin/claude', 'claude'], ['node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js', 'node'],
    ['node /usr/lib/node_modules/@openai/codex/bin/codex.js', 'node'], ['codex'], ['tmux new -s x'], ['tmux: server', 'tmux: server'], ['sshd: u@pts/1', 'sshd'],
    ['btop'], ['-bash', 'bash'], ['/bin/sh -c x', 'sh'], ['node /home/u/.vscode-server/bin/x/out/server-main.js', 'node'], ['sleep 100'], ['docker ps']]) {
    assert.strictEqual(k(args, comm), null, args);
  }
});

test('step: kill-now on low MemAvailable, once per crossing, cleared only past the margin', () => {
  let r = m.step(null, sample(5.5), {});
  assert.strictEqual(r.level, 'kill');
  assert.deepStrictEqual(r.fresh.map((a) => a.kind), ['mem']);
  r = m.step(r.state, sample(5.2), {});
  assert.strictEqual(r.fresh.length, 0, 'no second warning while still low');
  r = m.step(r.state, sample(6.5), {});
  assert.strictEqual(r.level, 'kill', 'still raised within the 1 GB margin');
  r = m.step(r.state, sample(7.2), {});
  assert.strictEqual(r.level, 'ok');
  r = m.step(r.state, sample(5.9), {});
  assert.deepStrictEqual(r.fresh.map((a) => a.kind), ['mem'], 'a new crossing warns again');
});

test('step: swap above 80 % while memory is short, and a work process above 16 GB are kill-now; agents never count', () => {
  const procs = [proc(10, 17, 'python3 -m pytest'), proc(11, 20, 'claude', { comm: 'claude' })];
  const r = m.step(null, sample(10, procs, 1), {});
  assert.deepStrictEqual(r.fresh.map((a) => a.kind).sort(), ['rss', 'swap']);
  assert.strictEqual(r.alerts.find((a) => a.kind === 'rss').pid, 10);
  const r2 = m.step(r.state, sample(30, [proc(10, 15, 'python3 -m pytest')], 8), {});
  assert.deepStrictEqual(r2.alerts.map((a) => a.kind), ['rss'], 'RSS 15 GB is still above 90 % of 16');
  const r3 = m.step(r2.state, sample(30, [proc(10, 14, 'python3 -m pytest')], 8), {});
  assert.strictEqual(r3.level, 'ok');
});

test('step: the 8-16 GB band warns only while growing, and once', () => {
  let r = m.step(null, sample(30, [proc(20, 9, 'node server.js')]), {});
  assert.strictEqual(r.level, 'ok', 'no history yet: not known to grow');
  r = m.step(r.state, sample(30, [proc(20, 9.2, 'node server.js')]), {});
  assert.strictEqual(r.level, 'warn');
  assert.deepStrictEqual(r.fresh.map((a) => a.kind), ['grow']);
  r = m.step(r.state, sample(30, [proc(20, 9.2, 'node server.js')]), {});
  assert.strictEqual(r.level, 'warn');
  assert.strictEqual(r.fresh.length, 0);
  r = m.step(r.state, sample(30, [proc(20, 7, 'node server.js')]), {});
  assert.strictEqual(r.level, 'ok');
  // A different process on the same pid (new start time) is a new key.
  r = m.step(r.state, sample(30, [proc(20, 9, 'node server.js', { start: 1 })]), {});
  assert.strictEqual(r.level, 'ok');
});

test('step uses the configured thresholds', () => {
  const r = m.step(null, sample(10, [proc(30, 3, 'npm run dev')]), { memAvailGb: 12, rssKillGb: 2 });
  assert.deepStrictEqual(r.fresh.map((a) => a.kind).sort(), ['mem', 'rss']);
});

test('view and killTarget: 종료 only for the same work process of this account', () => {
  const s = sample(30, [proc(40, 1, 'python3 -m pytest'), proc(41, 1, 'claude', { comm: 'claude' })]);
  const v = m.view(s);
  assert.deepStrictEqual(v.map((x) => [x.pid, x.killable]), [[40, true], [41, false]]);
  assert.strictEqual(m.killTarget(s, 40, 1040, '1-2').pid, 40);
  assert.throws(() => m.killTarget(s, 40, 999, '1-2'), /바뀌었거나/);
  assert.throws(() => m.killTarget(s, 40, 1040, '9-9'), /바뀌었거나/);
  assert.throws(() => m.killTarget(s, 41, 1041, '1-2'), /작업 프로세스만/);
  assert.throws(() => m.killTarget(null, 40, 1040, '1-2'), /아직/);
  assert.throws(() => m.killScript({ pid: '1; rm -rf ~', start: 1, sum: '1-2', comm: 'node', args: 'node x' }), /invalid/);
  assert.throws(() => m.killScript({ pid: 5, start: 1, sum: "1-2'", comm: 'node', args: 'node x' }), /invalid/);
});

test('script reads a test meminfo file and this account\'s processes; the path is checked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-mg-'));
  try {
    const f = path.join(dir, 'meminfo');
    fs.writeFileSync(f, meminfo(3).join('\n') + '\n');
    const s = m.parse(execFileSync('sh', ['-c', m.script({ meminfo: f })], { encoding: 'utf8' }));
    assert.strictEqual(s.uid, process.getuid());
    assert.strictEqual(s.mem.availKb, 3 * GB);
    assert.ok(s.procs.length > 0 && s.procs.every((p) => p.uid === process.getuid()));
    assert.throws(() => m.script({ meminfo: "/x'; id" }), /invalid/);
    assert.throws(() => m.script({ meminfo: '/proc/../etc/passwd' }), /invalid/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('killScript ends the process it was given and leaves a changed one alone', async () => {
  const child = spawn('python3', ['-c', 'import time; time.sleep(60)'], { stdio: 'ignore' });
  const who = { comm: 'python3', args: 'python3 -c import time; time.sleep(60)' };
  try {
    await new Promise((r) => setTimeout(r, 200));
    const s = m.parse(execFileSync('sh', ['-c', `${m.script()}`], { encoding: 'utf8' }));
    // The probe lists only the biggest processes; read this one's start time and command line sum directly.
    const stat = fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8');
    const start = Number(stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19]);
    const sum = execFileSync('sh', ['-c', `cksum < /proc/${child.pid}/cmdline | cut -d' ' -f1,2 | tr ' ' '-'`], { encoding: 'utf8' }).trim();
    assert.ok(s.uid >= 0);
    const changed = m.parseKill(execFileSync('sh', ['-c', m.killScript({ pid: child.pid, start: start + 1, sum, ...who })], { encoding: 'utf8' }));
    assert.strictEqual(changed.result, 'changed');
    assert.strictEqual(child.exitCode, null, 'still running after a mismatch');
    const exited = new Promise((r) => child.on('exit', (code, sig) => r(sig)));
    const done = m.parseKill(execFileSync('sh', ['-c', m.killScript({ pid: child.pid, start, sum, ...who })], { encoding: 'utf8' }));
    assert.strictEqual(done.result, 'term');
    assert.strictEqual(await exited, 'SIGTERM');
  } finally { try { child.kill('SIGKILL'); } catch { /* ended */ } }
});

test('redact hides token and password values in command lines', () => {
  assert.strictEqual(m.redact('python3 run.py --token abc123 --api-key=zz -x'), 'python3 run.py --token *** --api-key=*** -x');
  assert.strictEqual(m.redact('env GITLAB_TOKEN=glpat-1 DB_PASSWORD=pw node a.js'), 'env GITLAB_TOKEN=*** DB_PASSWORD=*** node a.js');
  assert.strictEqual(m.redact('git clone https://oauth2:glpat-x@git.example/a.git'), 'git clone https://oauth2:***@git.example/a.git');
  assert.strictEqual(m.redact('pytest -q tests/test_auth.py'), 'pytest -q tests/test_auth.py');
});

test('parse: a forged row through a newline in a folder, a tab in a field and a duplicate pid are dropped', () => {
  const ok = 'WA_P\t600\t1002\t2048\t65\t9999\t1-2\tnode\t/home/u/p\tnode server.js';
  const out = ['WA_UID=1002', ok,
    // a folder named "a<TAB>pytest": one field too many
    'WA_P\t601\t1002\t2048\t65\t9999\t1-2\tnode\t/home/u/a\tpytest\tnode x.js',
    // a control character inside a field
    'WA_P\t602\t1002\t2048\t65\t9999\t1-2\tnode\t/home/u/\x1bx\tnode x.js',
    // a forged copy of a real pid
    'WA_P\t600\t1002\t99999999\t65\t9999\t1-2\tpython3\t/x\tpython3 -m pytest'].join('\n');
  assert.deepStrictEqual(m.parse(out).procs.map((p) => p.pid), []);
  assert.deepStrictEqual(m.parse(['WA_UID=1002', ok].join('\n')).procs.map((p) => p.pid), [600]);
});

test('script: odd options are refused', () => {
  for (const o of [{ meminfo: '/proc/../etc/shadow' }, { top: 0 }, { top: 1.5 }, { top: '12; id' }, { top: 10001 }]) assert.throws(() => m.script(o), JSON.stringify(o));
  assert.match(m.script(), /head -n 12 /);
});

test('script: a tab or newline in the folder never splits or forges a row (real /proc)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-mg-'));
  const odd = path.join(dir, 'a\tpytest\nWA_P\t1\t1002\t1\t1\t1\t1-1\tx\tnone\tpytest');
  fs.mkdirSync(odd);
  const child = spawn('node', ['-e', 'const b = Buffer.alloc(400 * 1024 * 1024, 1); setTimeout(() => {}, 30000)'], { cwd: odd, stdio: 'ignore' });
  try {
    for (let i = 0; i < 50; i++) { execFileSync('sleep', ['0.1']); if (fs.readFileSync(`/proc/${child.pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)[1] > 300000) break; }
    // Every process of the account: on a host with many big agents the child need not be among the TOP biggest.
    const out = execFileSync('sh', ['-c', m.script({ top: 10000 })], { encoding: 'utf8' });
    assert.ok(!/\nWA_P\t1\t/.test(out), 'no forged row');
    const s = m.parse(out);
    const p = s.procs.find((x) => x.pid === child.pid);
    assert.ok(p, 'the process is still listed');
    assert.ok(p.cwd.endsWith('a?pytest?WA_P?1?1002?1?1?1?1-1?x?none?pytest'), p.cwd);
    assert.strictEqual(m.workKind(p), 'node');
  } finally { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('workKind: agents and MCP servers by their arguments, option values skipped, python3 - is not a work process', () => {
  const k = (args, comm) => m.workKind({ args, comm: comm || base(args) });
  assert.strictEqual(k('node --max-old-space-size 4096 /home/u/.npm/_npx/x/node_modules/@anthropic-ai/claude-code/cli.js', 'node'), null);
  assert.strictEqual(k('node --max-old-space-size 4096 server.js', 'node'), 'node');
  assert.strictEqual(k('npx -y @modelcontextprotocol/server-filesystem /home/u', 'npm exec @model'), null);
  assert.strictEqual(k('pnpm dlx some-mcp-server', 'pnpm'), null);
  assert.strictEqual(k('node /usr/lib/node_modules/@google/gemini-cli/dist/index.js', 'node'), null);
  assert.strictEqual(k('node /home/u/.local/bin/codex', 'node'), null);
  assert.strictEqual(k('python3 -', 'python3'), null);
  assert.strictEqual(k('python3 -m some_mcp_server', 'python3'), null);
  assert.strictEqual(k('npx vitest run', 'npm exec vitest'), 'npm');
});

test('redact: Bearer and Basic values, -pPASSWORD, --password= and token-like URL parameters', () => {
  assert.strictEqual(m.redact("curl -H 'Authorization: Bearer abc.def' https://x/api?private_token=zz&page=2"), "curl -H 'Authorization: Bearer ***' https://x/api?private_token=***&page=2");
  assert.strictEqual(m.redact('mysql -uroot -psecret db'), 'mysql -uroot -p*** db');
  assert.strictEqual(m.redact('app --password=hunter2'), 'app --password=***');
  assert.strictEqual(m.redact('curl https://x/hook?token=abc'), 'curl https://x/hook?token=***');
});

test('killScript checks the program name too and refuses a name it cannot quote', async () => {
  assert.throws(() => m.killScript({ pid: 5, start: 1, sum: '1-2', comm: "x'y", args: 'node x.js' }), /invalid/);
  assert.throws(() => m.killScript({ pid: 5, start: 1, sum: '1-2', comm: 'claude', args: 'claude' }), /invalid/);
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 200));
    const stat = fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8');
    const start = Number(stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19]);
    const sum = execFileSync('sh', ['-c', `cksum < /proc/${child.pid}/cmdline | cut -d' ' -f1,2 | tr ' ' '-'`], { encoding: 'utf8' }).trim();
    // Sampled as a node work process, but /proc/<pid>/comm says sleep: nothing is sent.
    const r = m.parseKill(execFileSync('sh', ['-c', m.killScript({ pid: child.pid, start, sum, comm: 'node', args: 'node x.js' })], { encoding: 'utf8' }));
    assert.strictEqual(r.result, 'changed');
    assert.strictEqual(child.exitCode, null);
  } finally { child.kill('SIGKILL'); }
});

test('step: a full swap with plenty of memory free is not danger', () => {
  const full = 0.08; // 99 % of 8 GB used
  let r = m.step(null, sample(42, [], full), {});
  assert.strictEqual(r.level, 'ok', 'swap 99 %, 42 GB available: old idle pages, nothing to do');
  r = m.step(r.state, sample(11.9, [], full), {});
  assert.deepStrictEqual(r.fresh.map((a) => a.kind), ['swap'], 'below twice the 6 GB line: the next spike has nowhere to go');
  r = m.step(r.state, sample(12.5, [], full), {});
  assert.strictEqual(r.level, 'kill', 'stays raised within the 1 GB margin');
  r = m.step(r.state, sample(13.5, [], full), {});
  assert.strictEqual(r.level, 'ok');
  r = m.step(null, sample(5, [], 8), {});
  assert.deepStrictEqual(r.alerts.map((a) => a.kind), ['mem'], 'memory low with swap empty: only the memory line');
  r = m.step(null, sample(10, [], 0.08), { memAvailGb: 4 });
  assert.strictEqual(r.level, 'ok', 'the swap\'s memory bar follows the memory setting (twice 4 GB)');
});
