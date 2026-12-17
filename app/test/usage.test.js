'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fakeAgent } = require('./fake-agent');
const usage = require('../lib/usage');
const { ControlChannel } = require('../lib/control');
const remote = require('../lib/remote');

test('usage reads the newest Claude HUD cache and the last Codex rate_limits on the server', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const old = path.join(home, 'project', 'a', '.omc', 'state');
  const fresh = path.join(home, 'project', 'b', '.omc', 'state');
  fs.mkdirSync(old, { recursive: true });
  fs.mkdirSync(fresh, { recursive: true });
  fs.writeFileSync(path.join(old, 'hud-stdin-cache.json'), JSON.stringify({ rate_limits: { five_hour: { used_percentage: 90, resets_at: 1 } } }));
  fs.utimesSync(path.join(old, 'hud-stdin-cache.json'), new Date(1000), new Date(1000));
  fs.writeFileSync(path.join(fresh, 'hud-stdin-cache.json'), JSON.stringify({ model: { display_name: 'Opus' },
    rate_limits: { five_hour: { used_percentage: 38, resets_at: 1792990800 }, seven_day: { used_percentage: 10, resets_at: 1793563200 } } }));
  const sess = path.join(home, '.codex', 'sessions', '2026', '10', '26');
  fs.mkdirSync(sess, { recursive: true });
  fs.writeFileSync(path.join(sess, 'rollout-x.jsonl'), [
    JSON.stringify({ timestamp: '2026-10-26T00:00:00Z', type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 1, window_minutes: 10080, resets_at: 1 } } } }),
    JSON.stringify({ timestamp: '2026-10-26T00:32:22Z', type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 3, window_minutes: 10080, resets_at: 1793513454 }, secondary: null, plan_type: 'pro' } } }),
    JSON.stringify({ timestamp: '2026-10-26T00:33:00Z', type: 'event_msg', payload: { type: 'token_count', rate_limits: null } }),
  ].join('\n') + '\n');
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(() => ch.close());
  const r = usage.parse((await ch.run(usage.SCRIPT, 20000)).out);
  assert.deepStrictEqual(r.claude.fiveHour, { used: 38, resetsAt: 1792990800000, windowMinutes: 300 });
  assert.strictEqual(r.claude.weekly.used, 10);
  assert.strictEqual(r.claude.model, 'Opus');
  assert.deepStrictEqual(r.codex.primary, { used: 3, resetsAt: 1793513454000, windowMinutes: 10080 });
  assert.strictEqual(r.codex.secondary, null);
  assert.strictEqual(r.codex.plan, 'pro');
  assert.deepStrictEqual(usage.parse('nothing here'), { claude: null, codex: null, claudeDirs: {}, claudeLines: {}, codexDirs: {}, claudeAuth: {}, running: { claude: {}, codex: {} }, oldest: { claude: {}, codex: {} }, now: null, folders: null, claudeMissing: {}, codexMissing: {}, hook: null, hookOld: null, hookRules: false, hookShare: false, rulesOld: [] });

  // A second Claude account in its own config folder, with the OMC cache (and model buckets).
  const omc = path.join(home, '.claude-work', 'plugins', 'oh-my-claudecode');
  fs.mkdirSync(omc, { recursive: true });
  fs.writeFileSync(path.join(omc, '.usage-cache-anthropic.json'), JSON.stringify({ timestamp: 1, lastSuccessAt: 1792992069143,
    data: { fiveHourPercent: 3, fiveHourResetsAt: '2026-10-26T10:00:00.040Z', weeklyPercent: 12, weeklyResetsAt: '2026-11-01T20:00:00.040Z',
      scopedWeeklyBuckets: [{ id: 'fable', label: 'Fable', percent: 4, resetsAt: '2026-11-01T20:00:00.040Z' }] } }));
  const r2 = usage.parse((await ch.run(usage.SCRIPT, 20000)).out);
  const work = usage.forAgent(r2, 'claude', '.claude-work');
  assert.deepStrictEqual([work.fiveHour.used, work.weekly.used, work.buckets[0].label, work.buckets[0].used], [3, 12, 'Fable', 4]);
  assert.strictEqual(usage.forAgent(r2, 'claude', '.claude').fiveHour.used, 38, 'the default folder falls back to status-line data');
  assert.strictEqual(usage.forAgent(r2, 'codex', '.codex').primary.used, 3);
  assert.strictEqual(usage.forAgent(r2, 'claude', '.claude-none'), null);
});

const until = (fn, ms = 8000) => new Promise((resolve, reject) => {
  const start = Date.now();
  const tick = async () => {
    let v;
    try { v = await fn(); } catch { v = null; }
    if (v) return resolve(v);
    if (Date.now() - start > ms) return reject(new Error('timed out'));
    setTimeout(tick, 100);
  };
  tick();
});

test('usage counts running claude/codex per config folder and reads OMC auth errors', async (t) => {
  const { spawn } = require('child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-run-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // Folder names of this test only: the account's real sessions count under .claude / .codex.
  const tag = Math.random().toString(36).slice(2, 8);
  const cdir = `.claude-t${tag}`;
  const xdir = `.codex-t${tag}`;
  const procs = [];
  t.after(() => { for (const p of procs) { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* gone */ } } });
  const agent = fakeAgent(path.join(home, 'stand-in')); // run under the argv0 each start names
  const start = (cmd, args, argv0, env) => {
    const p = spawn(cmd, args, { argv0, cwd: home, env: { PATH: process.env.PATH, ...env }, detached: true, stdio: 'ignore' });
    procs.push(p);
  };
  // Two sessions of the second Claude folder (one with a trailing slash), a `claude auth` read that is not one.
  start(agent, ['30'], 'claude', { CLAUDE_CONFIG_DIR: path.join(home, cdir) });
  const versions = path.join(home, '.local', 'share', 'claude', 'versions');
  fs.mkdirSync(versions, { recursive: true });
  fakeAgent(path.join(versions, '9.9.9')); // the native binary, known by its file
  start(path.join(versions, '9.9.9'), ['30'], undefined, { CLAUDE_CONFIG_DIR: path.join(home, cdir) + '/' });
  start(agent, ['auth', '-f'], 'claude', { CLAUDE_CONFIG_DIR: path.join(home, cdir) }); // argv: claude auth -f
  // A symlinked folder counts under its name in home; a folder of the same name elsewhere does not.
  const ldir = `.claude-l${tag}`;
  fs.mkdirSync(path.join(home, 'real-l'));
  fs.symlinkSync(path.join(home, 'real-l'), path.join(home, ldir));
  start(agent, ['30'], 'claude', { CLAUDE_CONFIG_DIR: path.join(home, 'real-l') });
  fs.mkdirSync(path.join(home, 'elsewhere', cdir), { recursive: true });
  start(agent, ['30'], 'claude', { CLAUDE_CONFIG_DIR: path.join(home, 'elsewhere', cdir) });
  const flowDir = path.join(home, '.work-all', 'ai-flow', '1'.repeat(24), 'claude');
  const flowLink = `.claude-flow${tag}`;
  fs.mkdirSync(flowDir, { recursive: true });
  fs.symlinkSync(flowDir, path.join(home, flowLink));
  start(agent, ['30'], 'claude', { CLAUDE_CONFIG_DIR: flowDir });
  // Codex through node: node .../bin/codex and its native child are one session; the daemon and a login are none.
  fs.mkdirSync(path.join(home, 'bin'));
  fs.writeFileSync(path.join(home, 'bin', 'codex'), `require('child_process').spawn(${JSON.stringify(agent)}, ['30'], { argv0: '/v/codex/codex', stdio: 'ignore' }); setTimeout(() => {}, 30000);\n`);
  start(process.execPath, [path.join(home, 'bin', 'codex')], undefined, { CODEX_HOME: path.join(home, xdir) });
  start(agent, ['app-server', '-f'], 'codex', { CODEX_HOME: path.join(home, xdir) });
  start(agent, ['login', '-f'], 'codex', { CODEX_HOME: path.join(home, xdir) });

  const omc = (dir, body) => {
    const d = path.join(home, dir, 'plugins', 'oh-my-claudecode');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, '.usage-cache-anthropic.json'), JSON.stringify(body));
  };
  omc('.claude-gone', { timestamp: 1792992069143, error: true, errorReason: 'auth', data: null });
  omc('.claude-nocred', { timestamp: 1792992069143, error: true, errorReason: 'no_credentials', data: null });
  omc('.claude-busy', { timestamp: 1792992069143, error: true, errorReason: 'rate_limited', data: null });

  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(() => ch.close());
  const r = await until(async () => {
    const x = usage.parse((await ch.run(usage.SCRIPT, 20000)).out);
    return x.running.claude[cdir] === 2 && x.running.codex[xdir] === 1 && x.running.claude[ldir] === 1 ? x : null;
  });
  await new Promise((res) => setTimeout(res, 300));
  const again = usage.parse((await ch.run(usage.SCRIPT, 20000)).out);
  assert.strictEqual(again.running.claude[cdir], 2, 'claude auth and the same-named folder outside home are not counted');
  assert.strictEqual(again.running.claude[ldir], 1, 'by the real path: the symlinked folder');
  assert.strictEqual(again.running.claude['real-l'], undefined);
  assert.strictEqual(again.running.claude[flowLink], undefined, 'AI Flow processes are not counted even through an account symlink');
  assert.strictEqual(again.running.codex[xdir], 1, 'node and its native child once; no daemon, no login');
  // The oldest running agent's start time per folder, on the server's clock, with the server's now.
  const t0 = again.oldest.claude[cdir];
  assert.ok(typeof again.now === 'number' && typeof t0 === 'number' && t0 <= again.now + 1 && again.now - t0 < 600, JSON.stringify({ t0, now: again.now }));
  assert.ok(typeof again.oldest.codex[xdir] === 'number');
  assert.deepStrictEqual(usage.statusFor(r, 'claude', cdir, null), { running: 2, login: null });
  assert.strictEqual(usage.statusFor(r, 'codex', xdir, null).running, 1);
  assert.strictEqual(usage.statusFor(r, 'claude', '.claude-none', null).running, 0);

  assert.deepStrictEqual(Object.keys(r.claudeAuth).sort(), ['.claude-gone', '.claude-nocred']);
  assert.strictEqual(usage.statusFor(r, 'claude', '.claude-gone', null).login.state, 'login', 'an OMC auth error asks for a login');
  const okBefore = { state: 'ok', expiresAt: null, plan: 'max', checkedAt: 1792992000000 };
  const okAfter = { ...okBefore, checkedAt: 1792993000000 };
  assert.strictEqual(usage.statusFor(r, 'claude', '.claude-gone', okBefore).login.state, 'login', 'a login read before the error');
  assert.strictEqual(usage.statusFor(r, 'claude', '.claude-gone', okAfter).login.state, 'ok', 'a login read after the error wins');
  assert.strictEqual(usage.statusFor(r, 'claude', '.claude-busy', null).login, null);
});

test('authScript reads each folder with the fixed commands; parseAuth keeps the state and a Claude login\'s e-mail', () => {
  const s = usage.authScript([{ kind: 'claude' }, { kind: 'claude', dir: '.claude-2' }, { kind: 'codex', dir: '.codex' }, { kind: 'codex', dir: '.codex-2' }]);
  assert.match(s, /^\(export PATH=/);
  assert.match(s, /\)\n$/);
  assert.match(s, /j=\$\(timeout 15 claude auth status --json 2>\/dev\/null\)/, 'no CLAUDE_CONFIG_DIR for ~/.claude');
  assert.match(s, /j=\$\(CLAUDE_CONFIG_DIR="\$HOME\/\.claude-2" timeout 15 claude auth status --json/);
  assert.match(s, /\nelse timeout 15 codex login status/);
  assert.match(s, /CODEX_HOME="\$HOME\/\.codex-2" timeout 15 codex login status/);
  assert.match(s, /elif \[ ! -d "\$HOME\/\.claude-2" \]; then printf 'WA_AUTH\\tclaude\\t\.claude-2\\tnodir/, 'a missing folder is not made by claude');
  assert.throws(() => usage.authScript([{ kind: 'claude', dir: '.a;b' }]), /config folder/);
  assert.throws(() => usage.authScript([{ kind: 'shell' }]), /unknown agent/);

  const now = Date.parse('2026-11-05T00:00:00Z');
  const j = (o) => JSON.stringify(o);
  const out = [
    `WA_AUTH\tclaude\t.claude\t0\t${j({ loggedIn: true, email: 'me@example.com', orgName: 'Example Org', loginExpiresAt: '2026-11-10T00:35:59.319Z', subscriptionType: 'max' })}`,
    `WA_AUTH\tclaude\t.claude-2\t1\t${j({ loggedIn: false, authMethod: 'none', loginExpiresAt: null })}`,
    `WA_AUTH\tclaude\t.claude-3\t0\t${j({ loggedIn: true, loginExpiresAt: '2026-11-01T00:00:00Z' })}`,
    'WA_AUTH\tclaude\t.claude-4\t124\t',
    'WA_AUTH\tclaude\t.claude-5\tnodir\t',
    'WA_AUTH\tclaude\t.claude-6\tmissing\t',
    'WA_AUTH\tcodex\t.codex\t0\t', 'WA_AUTH\tcodex\t.codex-2\t1\t', 'WA_AUTH\tcodex\t.codex-3\t124\t',
    'WA_AUTH\tcodex\t.codex-4\t127\t', 'WA_AUTH\tcodex\t.codex-5\t2\t',
    'WA_AUTH\tshell\t.x\t0\t', 'WA_AUTH\tclaude\t..\t0\t', 'noise',
  ].join('\n');
  const a = usage.parseAuth(out, now);
  assert.deepStrictEqual(a['claude\t.claude'], { state: 'ok', expiresAt: Date.parse('2026-11-10T00:35:59.319Z'), plan: 'max', checkedAt: now, email: 'me@example.com' });
  assert.ok(!JSON.stringify(a).includes('Example Org'), 'no organization');
  assert.strictEqual(a['claude\t.claude-3'].email, null, 'an expired login names no account');
  const odd = usage.parseAuth(`WA_AUTH\tclaude\t.claude\t0\t${j({ loggedIn: true, email: 'Me@Example.com\u001b[2J' })}`, now);
  assert.strictEqual(odd['claude\t.claude'].email, null, 'no e-mail shape: none');
  assert.strictEqual(usage.parseAuth(`WA_AUTH\tclaude\t.claude\t0\t${j({ loggedIn: true, email: ' Me@Example.com ' })}`, now)['claude\t.claude'].email, 'me@example.com');
  assert.deepStrictEqual(Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v.state])), {
    'claude\t.claude': 'ok', 'claude\t.claude-2': 'login', 'claude\t.claude-3': 'login', 'claude\t.claude-4': 'unknown',
    'claude\t.claude-5': 'login', 'claude\t.claude-6': 'missing', 'codex\t.codex': 'ok', 'codex\t.codex-2': 'login', 'codex\t.codex-3': 'unknown',
    'codex\t.codex-4': 'unknown', 'codex\t.codex-5': 'unknown',
  }, 'codex: only exit 1 ("Not logged in") asks for a login; a timeout, a missing or old codex do not');
  // The server's clock of the read, when the script gave it (the OMC cache's time is the server's too).
  assert.strictEqual(usage.parseAuth(`WA_AUTH_AT=1792993000\n${out}`, now)['codex\t.codex'].checkedAt, 1792993000000);
  // Codex: the e-mail auth.json's token names, while codex login status says it is logged in.
  const cx = usage.parseAuth([`WA_AUTH\tcodex\t.codex\t0\t${j({ email: 'Me@Example.com' })}`,
    `WA_AUTH\tcodex\t.codex-2\t1\t${j({ email: 'old@example.com' })}`, `WA_AUTH\tcodex\t.codex-3\t0\t${j({ email: 'a b' })}`].join('\n'), now);
  assert.strictEqual(cx['codex\t.codex'].email, 'me@example.com');
  assert.strictEqual(cx['codex\t.codex-2'].email, null, 'a logged-out codex names no account');
  assert.strictEqual(cx['codex\t.codex-3'].email, null);
  assert.match(s, /c=\$\?; j=\$\(timeout 5 python3 -c '[^']*' "\$HOME\/\.codex-2\/auth\.json" 2>\/dev\/null\)/);
  assert.match(s, /^\(export PATH=[^\n]*\necho WA_AUTH_AT=\$\(date \+%s\)\n/);
});

test('authScript on the server: a missing tool, a missing folder and a stub login', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-auth-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // Stub tools: claude prints a login state per CLAUDE_CONFIG_DIR; no codex anywhere on this PATH.
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'));
  fs.mkdirSync(path.join(home, '.claude-2'));
  fs.writeFileSync(path.join(home, '.local', 'bin', 'claude'), '#!/bin/sh\n[ "$1 $2" = "auth status" ] || exit 9\n' +
    'if [ -n "$CLAUDE_CONFIG_DIR" ]; then echo \'{\'; echo \'"loggedIn": false\'; echo \'}\'; exit 1; fi\n' +
    'echo \'{"loggedIn": true, "subscriptionType": "pro", "email": "x@y"}\'\n', { mode: 0o755 });
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(() => ch.close());
  const script = `PATH=/usr/bin:/bin\n${usage.authScript([{ kind: 'claude' }, { kind: 'claude', dir: '.claude-2' }, { kind: 'claude', dir: '.claude-3' }, { kind: 'codex' }])}`;
  const a = usage.parseAuth((await ch.run(script, 20000)).out);
  assert.deepStrictEqual([a['claude\t.claude'].state, a['claude\t.claude'].plan], ['ok', 'pro']);
  assert.strictEqual(a['claude\t.claude-2'].state, 'login');
  assert.strictEqual(a['claude\t.claude-3'].state, 'login');
  assert.ok(!fs.existsSync(path.join(home, '.claude-3')), 'the folder was not made');
  assert.strictEqual(a['codex\t.codex'].state, 'missing');
});

test('authScript on the server: a Codex login names its account from auth.json, the access token when the ID token has none', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-codex-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local', 'bin', 'codex'), '#!/bin/sh\n[ "$1 $2" = "login status" ] || exit 9\nexit 0\n', { mode: 0o755 });
  const jwt = (claims) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
  const write = (dir, tokens) => { fs.mkdirSync(path.join(home, dir)); fs.writeFileSync(path.join(home, dir, 'auth.json'), JSON.stringify({ tokens })); };
  write('.codex', { id_token: jwt({ email: 'Me@Example.com' }), access_token: jwt({}) });
  write('.codex-2', { id_token: jwt({ sub: 'x' }), access_token: jwt({ 'https://api.openai.com/profile': { email: 'shared@example.com' } }) });
  write('.codex-3', { id_token: 'not a token' });
  fs.mkdirSync(path.join(home, '.codex-4'));
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(() => ch.close());
  const kinds = ['.codex', '.codex-2', '.codex-3', '.codex-4'].map((dir) => ({ kind: 'codex', dir }));
  const out = (await ch.run(`PATH=/usr/bin:/bin\n${usage.authScript(kinds)}`, 20000)).out;
  const a = usage.parseAuth(out);
  assert.deepStrictEqual(kinds.map(({ dir }) => [a[`codex\t${dir}`].state, a[`codex\t${dir}`].email]),
    [['ok', 'me@example.com'], ['ok', 'shared@example.com'], ['ok', null], ['ok', null]]);
  assert.ok(!out.includes('sig'), 'no token in the output');
});

test('the file read and the login read joined in one shell: both answer and the shell lives on', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-join-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.local', 'bin', 'claude'), '#!/bin/sh\necho \'{"loggedIn": true}\'\n', { mode: 0o755 });
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(() => ch.close());
  const proc = (await ch.run('true'), ch.proc);
  const out = (await ch.run(usage.SCRIPT + usage.authScript([{ kind: 'claude' }]), 20000)).out;
  assert.match(out, /^WA_USAGE=\{/m);
  assert.strictEqual(usage.parseAuth(out)['claude\t.claude'].state, 'ok');
  assert.strictEqual(ch.proc, proc, 'the same shell');
  assert.strictEqual((await ch.run('echo ok')).out.trim(), 'ok');
});

// --- without OMC: work-all's own status line (server/statusline.py, installed by install-notify-hook.sh) ---

const { execFileSync, spawnSync } = require('child_process');
const repo = path.join(__dirname, '..', '..');
// The runner's own agent folders (a session started with CLAUDE_CONFIG_DIR) never reach the scripts under
// test: each one gets a temp HOME and only the variables a test sets.
// WA_HOOK_NO_SHARE: these tests look at each folder's own settings; the sharing has its own tests.
const baseEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'WA_HOOK_NO_SWEEP', 'WA_HOOK_ONLY_DEFAULTS', 'WA_HOOK_RULES', 'WA_HOOK_TEMPLATE', 'WA_HOOK_SHARE'].includes(k))), WA_HOOK_NO_SHARE: '1' };
const SAMPLE = { model: { display_name: 'Opus 5.5' }, workspace: { current_dir: '/x' },
  rate_limits: { five_hour: { used_percentage: 12.4, resets_at: 1793000000 }, seven_day: { used_percentage: 79, resets_at: 1793500000 } } };

function statusline(stdin, env) {
  return spawnSync('python3', [path.join(repo, 'server', 'statusline.py')], { input: stdin, env: { ...baseEnv, ...env }, encoding: 'utf8' });
}

test('statusline.py keeps rate_limits in the config folder and prints one short line', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sl-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.claude-2');
  fs.mkdirSync(dir);
  const env = { HOME: home, CLAUDE_CONFIG_DIR: dir, LANG: 'C', LC_ALL: 'C' };
  const r = statusline(JSON.stringify(SAMPLE), env);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '', 'records only: the terminal shows no status line');
  const f = path.join(dir, 'wa-statusline.json');
  const kept = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepStrictEqual(kept.rate_limits, SAMPLE.rate_limits);
  assert.strictEqual(kept.model, 'Opus 5.5');
  assert.ok(Math.abs(kept.at - Date.now() / 1000) < 60);
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  assert.deepStrictEqual(fs.readdirSync(dir), ['wa-statusline.json'], 'no temp file left');

  // ~/.claude without CLAUDE_CONFIG_DIR; no rate_limits: nothing written.
  fs.mkdirSync(path.join(home, '.claude'));
  const bare = statusline(JSON.stringify({ model: { display_name: 'Sonnet' } }), { HOME: home, CLAUDE_CONFIG_DIR: '' });
  assert.deepStrictEqual([bare.status, bare.stdout], [0, '']);
  assert.ok(!fs.existsSync(path.join(home, '.claude', 'wa-statusline.json')));
  const five = statusline(JSON.stringify({ rate_limits: { five_hour: { used_percentage: 3 } } }), { HOME: home, CLAUDE_CONFIG_DIR: '' });
  assert.deepStrictEqual([five.status, five.stdout], [0, '']);
  assert.ok(fs.existsSync(path.join(home, '.claude', 'wa-statusline.json')));
  for (const junk of ['not json', '[1,2]', '{"model": 5, "rate_limits": {"five_hour": {"used_percentage": "x"}}}', '']) {
    const g = statusline(junk, env);
    assert.deepStrictEqual([g.status, g.stderr], [0, ''], junk);
  }
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).rate_limits, SAMPLE.rate_limits, 'garbage never overwrites the last numbers');
  // A rename that fails (a folder in the way) leaves no temp file behind.
  const stuck = path.join(home, '.claude-stuck');
  fs.mkdirSync(path.join(stuck, 'wa-statusline.json'), { recursive: true });
  const s2 = statusline(JSON.stringify(SAMPLE), { HOME: home, CLAUDE_CONFIG_DIR: stuck });
  assert.deepStrictEqual([s2.status, s2.stdout], [0, '']);
  assert.deepStrictEqual(fs.readdirSync(stuck), ['wa-statusline.json']);
  const gone = statusline(JSON.stringify(SAMPLE), { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, 'missing') });
  assert.deepStrictEqual([gone.status, gone.stdout], [0, ''], 'a missing folder only skips the file');
});

test('usage reads wa-statusline.json per Claude folder when there is no OMC cache', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-sl-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const d of ['.claude', '.claude-2']) {
    fs.mkdirSync(path.join(home, d));
    const r = statusline(JSON.stringify({ ...SAMPLE, rate_limits: { ...SAMPLE.rate_limits, five_hour: { used_percentage: d === '.claude' ? 20 : 40, resets_at: 1793000000 } } }),
      { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, d) });
    assert.strictEqual(r.status, 0);
  }
  // .claude-3: OMC's cache wins (it has the per-model buckets) over an older status line.
  fs.mkdirSync(path.join(home, '.claude-3', 'plugins', 'oh-my-claudecode'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude-3', 'wa-statusline.json'), JSON.stringify({ rate_limits: { five_hour: { used_percentage: 1 } }, at: 1 }));
  fs.writeFileSync(path.join(home, '.claude-3', 'plugins', 'oh-my-claudecode', '.usage-cache.json'),
    JSON.stringify({ data: { fiveHourPercent: 66, weeklyPercent: 5 }, lastSuccessAt: 1793000000000 }));
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(() => ch.close());
  const r = usage.parse((await ch.run(usage.SCRIPT, 20000)).out);
  assert.deepStrictEqual(r.claudeDirs['.claude'], undefined, 'no OMC here');
  const one = usage.forAgent(r, 'claude', '');
  assert.deepStrictEqual(one.fiveHour, { used: 20, resetsAt: 1793000000000, windowMinutes: 300 });
  assert.deepStrictEqual(one.weekly, { used: 79, resetsAt: 1793500000000, windowMinutes: 10080 });
  assert.strictEqual(one.model, 'Opus 5.5');
  assert.ok(Math.abs(one.at - Date.now()) < 60000);
  assert.strictEqual(usage.forAgent(r, 'claude', '.claude-2').fiveHour.used, 40);
  assert.strictEqual(usage.forAgent(r, 'claude', '.claude-3').fiveHour.used, 66, 'the OMC cache is newer there');
  const fresh = { ...r, claudeLines: { '.claude-3': { rate_limits: { five_hour: { used_percentage: 2 } }, at: 1793000001 } } };
  assert.strictEqual(usage.forAgent(fresh, 'claude', '.claude-3').fiveHour.used, 2, 'a newer status line wins over an older OMC cache');
  assert.strictEqual(usage.forAgent(r, 'claude', '.claude-9'), null);
  assert.deepStrictEqual(r.folders, ['.claude', '.claude-2', '.claude-3'], 'the config folders of this account, by name');
  assert.deepStrictEqual(usage.parse('WA_USAGE={"folders": [".codex", 3]}').folders, ['.codex']);
  // Without any: the HUD's stdin cache still serves ~/.claude.
  const hud = { claude: { rate_limits: { five_hour: { used_percentage: 7 } }, at: 1 } };
  assert.strictEqual(usage.forAgent(usage.parse('WA_USAGE=' + JSON.stringify(hud)), 'claude').fiveHour.used, 7);
  const both = { ...hud, claudeLines: { '.claude': { rate_limits: { five_hour: { used_percentage: 8 } }, at: 2 } } };
  assert.strictEqual(usage.forAgent(usage.parse('WA_USAGE=' + JSON.stringify(both)), 'claude').fiveHour.used, 8, 'work-all\'s own line before the HUD cache');
});

test('install-notify-hook.sh sets work-all\'s statusLine only where none is set, idempotently', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-inst-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const install = (env = {}) => execFileSync('bash', [path.join(repo, 'server', 'install-notify-hook.sh')], { env: { ...baseEnv, HOME: home, CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', ...env }, encoding: 'utf8' });
  const settings = (d) => JSON.parse(fs.readFileSync(path.join(home, d, 'settings.json'), 'utf8'));
  const script = path.join(home, '.claude', 'hooks', 'statusline.py');
  const want = { type: 'command', command: `python3 ${script}` };

  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark' }));
  assert.match(install(), /statusLine: set/);
  assert.ok(fs.existsSync(script) && fs.existsSync(path.join(home, '.claude', 'hooks', 'toast-log.py')));
  const first = settings('.claude');
  assert.deepStrictEqual(first.statusLine, want);
  assert.strictEqual(first.theme, 'dark');
  assert.strictEqual(first.hooks.Stop.length, 1);
  assert.strictEqual(first.tui, 'fullscreen');
  const again = install();
  assert.match(again, /statusLine: already set, kept/);
  assert.match(again, /tui: already set, kept/);
  assert.deepStrictEqual(settings('.claude'), first, 'a second run changes nothing');
  assert.ok(fs.readdirSync(path.join(home, '.claude')).some((f) => f.startsWith('settings.json.bak-settings-')), 'the file before it was kept');
  // The installed line runs as Claude Code would start it.
  const run = spawnSync('sh', ['-c', want.command], { input: JSON.stringify(SAMPLE), env: { ...baseEnv, HOME: home, CLAUDE_CONFIG_DIR: '' }, encoding: 'utf8' });
  assert.strictEqual(run.stdout, '');
  assert.ok(fs.existsSync(path.join(home, '.claude', 'wa-statusline.json')));

  // Another status line (the OMC HUD) is never replaced.
  const hud = { type: 'command', command: 'node /x/omc-hud.mjs' };
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ statusLine: hud }));
  install();
  assert.deepStrictEqual(settings('.claude').statusLine, hud);

  // A second account's folder: its settings.json gets the same script (the folder comes from CLAUDE_CONFIG_DIR).
  fs.mkdirSync(path.join(home, '.claude-2'));
  install({ CLAUDE_CONFIG_DIR: path.join(home, '.claude-2') });
  assert.deepStrictEqual(settings('.claude-2').statusLine, want);
  assert.strictEqual(settings('.claude-2').tui, 'fullscreen');
  assert.strictEqual(settings('.claude-2').hooks.Notification.length, 1);
});

test('install-notify-hook.sh sets tui fullscreen only where absent and sweeps the other Claude folders of the home', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-inst-tui-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const install = (env = {}) => execFileSync('bash', [path.join(repo, 'server', 'install-notify-hook.sh')], { env: { ...baseEnv, HOME: home, CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', WA_HOOK_NO_SWEEP: '', ...env }, encoding: 'utf8' });
  const p = (d) => path.join(home, d, 'settings.json');
  const settings = (d) => JSON.parse(fs.readFileSync(p(d), 'utf8'));
  const want = { type: 'command', command: `python3 ${path.join(home, '.claude', 'hooks', 'statusline.py')}` };
  const mk = (d, files) => { fs.mkdirSync(path.join(home, d)); for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(home, d, f), v); };
  mk('.claude', { 'settings.json': JSON.stringify({ tui: 'default' }) }); // the user chose the old renderer
  mk('.claude-2', { 'settings.json': JSON.stringify({ model: 'opus' }) }); // made before the status line existed
  mk('.claude-3', { '.claude.json': '{}' }); // logged in, no settings.json yet
  mk('.claude-hud', { 'settings.json': JSON.stringify({ statusLine: { type: 'command', command: 'hud' } }) });
  mk('.claude-bad', { 'settings.json': '{ broken' });
  mk('.claude-junk', { 'notes.txt': 'x' }); // not a Claude folder
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-inst-link-'));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  fs.writeFileSync(path.join(elsewhere, 'settings.json'), '{}');
  fs.symlinkSync(elsewhere, path.join(home, '.claude-link'));
  fs.writeFileSync(path.join(home, '.claude-secrets.env'), 'X=1\n'); // a file, not a folder

  const out = install({ WA_HOOK_NO_SWEEP: '1' });
  assert.match(out, /Claude tui: already set, kept/);
  assert.strictEqual(settings('.claude').tui, 'default', 'an explicit tui is never replaced');
  assert.deepStrictEqual(settings('.claude').statusLine, want);
  assert.deepStrictEqual(settings('.claude-2'), { model: 'opus' }, 'WA_HOOK_NO_SWEEP: only the folder installed for');

  const swept = install();
  assert.match(swept, /~\/\.claude-2 statusLine: set/);
  assert.match(swept, /~\/\.claude-bad: settings\.json not changed/);
  assert.deepStrictEqual(settings('.claude-2'), { model: 'opus', statusLine: want, tui: 'fullscreen' });
  assert.ok(fs.readdirSync(path.join(home, '.claude-2')).some((f) => f.startsWith('settings.json.bak-settings-')), 'backed up first');
  assert.deepStrictEqual(settings('.claude-3'), { statusLine: want, tui: 'fullscreen' });
  assert.deepStrictEqual(settings('.claude-hud'), { statusLine: { type: 'command', command: 'hud' }, tui: 'fullscreen' }, 'another status line is kept');
  assert.strictEqual(fs.readFileSync(p('.claude-bad'), 'utf8'), '{ broken', 'a broken file is left alone');
  assert.ok(!fs.existsSync(p('.claude-junk')));
  assert.strictEqual(fs.readFileSync(path.join(elsewhere, 'settings.json'), 'utf8'), '{}', 'a symlinked folder is not swept');
  assert.strictEqual(settings('.claude-2').hooks, undefined, 'the sweep does not register the notify hook');
  assert.strictEqual(settings('.claude').hooks.Stop.length, 1);
  const before = fs.readdirSync(path.join(home, '.claude-2')).length;
  install();
  assert.strictEqual(fs.readdirSync(path.join(home, '.claude-2')).length, before, 'a run with nothing to add makes no backup');
  // CLAUDE_CONFIG_DIR: that folder only, no sweep.
  mk('.claude-4', { 'settings.json': '{}' });
  install({ CLAUDE_CONFIG_DIR: path.join(home, '.claude-5') });
  assert.deepStrictEqual(settings('.claude-4'), {});
  assert.strictEqual(settings('.claude-5').tui, 'fullscreen');
});

// --- the app's one-time repair of folders whose settings.json lacks statusLine / tui ---

test('the usage read reports the Claude folders lacking statusLine or tui, and the installer', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-miss-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const mk = (d, v) => { fs.mkdirSync(path.join(home, d)); if (v !== undefined) fs.writeFileSync(path.join(home, d, 'settings.json'), v); };
  mk('.claude', JSON.stringify({ statusLine: { type: 'command', command: 'x' }, tui: 'default' }));
  mk('.claude-2', JSON.stringify({ statusLine: { type: 'command', command: 'x' } }));
  mk('.claude-3');
  mk('.claude-bad', 'nope');
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(() => ch.close());
  // No installer here (whatever /srv holds on this host): the rules are then no repair target either.
  const script = usage.SCRIPT.split(usage.HOOKS[0]).join(path.join(home, 'none-a')).split(usage.HOOKS[1]).join(path.join(home, 'none-b'));
  const r = usage.parse((await ch.run(script, 20000)).out);
  assert.deepStrictEqual(r.claudeMissing, { '.claude-2': ['tui'], '.claude-3': ['statusLine', 'tui'] });
  assert.ok(r.hook === null || usage.HOOKS.includes(r.hook));
  const p = usage.parse('WA_USAGE=' + JSON.stringify({ hook: '/tmp/evil.sh', claudeMissing: { '../x': ['tui'], '.claude-2': ['tui', 'rm'], '.c': 'tui', '.d': [] } }));
  assert.strictEqual(p.hook, null, 'only a known installer path');
  assert.deepStrictEqual(p.claudeMissing, { '.claude-2': ['tui'] });
});

test('repairTargets picks registered main-server Claude folders lacking a key, once', () => {
  const parsed = { hook: usage.HOOKS[0], folders: ['.claude', '.claude-2', '.claude-3', '.codex'], claudeMissing: { '.claude': ['tui'], '.claude-2': ['statusLine', 'tui'], '.claude-9': ['tui'] } };
  const ags = [
    { id: 'a', kind: 'claude', server: 'main' },
    { id: 'b', kind: 'claude', server: 'main', dir: '.claude' },
    { id: 'c', kind: 'claude', server: 'main', dir: '.claude-2' },
    { id: 'd', kind: 'claude', server: 'main', dir: '.claude-3' }, // nothing missing
    { id: 'e', kind: 'claude', server: 'main', dir: '.claude-9' }, // folder not in this account
    { id: 'f', kind: 'claude', server: 'other', dir: '.claude-2' },
    { id: 'g', kind: 'codex', server: 'main' },
    { id: 'h', kind: 'claude', server: 'main', dir: '../etc' },
  ];
  assert.deepStrictEqual(usage.repairTargets(parsed, ags), ['.claude', '.claude-2']);
  assert.deepStrictEqual(usage.repairTargets(parsed, ags, new Set(['.claude'])), ['.claude-2'], 'not again in this run');
  assert.deepStrictEqual(usage.repairTargets({ ...parsed, hook: null }, ags), [], 'no installer on the server');
  assert.deepStrictEqual(usage.repairTargets(parsed, ags.filter((a) => a.server !== 'main')), []);
  assert.throws(() => usage.repairScript(['.claude'], '/tmp/x.sh'), /unknown hook installer/);
  assert.throws(() => usage.repairScript(['../x'], usage.HOOKS[0]), /config folder/);
  assert.deepStrictEqual(usage.parseRepair('WA_REPAIR\t.claude-2\t0\tstatusLine,tui\nWA_REPAIR\t../x\t0\ttui\nWA_REPAIR\t.claude\t1\t\r\njunk'),
    { '.claude-2': { code: 0, present: ['statusLine', 'tui'] }, '.claude': { code: 1, present: [] } });
  assert.deepStrictEqual(usage.repairedKeys(['statusLine', 'tui'], { code: 0, present: ['tui'] }), ['tui']);
  assert.deepStrictEqual(usage.repairedKeys(['tui', 'rules'], { code: 1, present: ['tui'] }), ['tui'], 'one part failed: what was written still counts');
  assert.deepStrictEqual(usage.repairedKeys(['rules'], { code: 1, present: [] }), [], 'a failed run that wrote nothing sets nothing');
  assert.deepStrictEqual(usage.repairedKeys(['tui'], undefined), []);
});

test('repairScript runs the installer for each folder in a temp home and reports what is set', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-repair-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.claude'));
  fs.mkdirSync(path.join(home, '.claude-2'));
  fs.mkdirSync(path.join(home, '.claude-other'));
  fs.writeFileSync(path.join(home, '.claude-2', 'settings.json'), JSON.stringify({ tui: 'default' }));
  fs.writeFileSync(path.join(home, '.claude-other', 'settings.json'), '{}');
  const s = usage.repairScript(['.claude', '.claude-2'], usage.HOOKS[0]).split(usage.HOOKS[0]).join(path.join(repo, 'server', 'install-notify-hook.sh'));
  const r = spawnSync('sh', ['-c', s], { encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: path.join(home, '.claude-other') } });
  assert.deepStrictEqual(usage.parseRepair(r.stdout), { '.claude': { code: 0, present: ['statusLine', 'tui'] }, '.claude-2': { code: 0, present: ['statusLine', 'tui'] } }, r.stdout + r.stderr);
  const read = (d) => JSON.parse(fs.readFileSync(path.join(home, d, 'settings.json'), 'utf8'));
  assert.strictEqual(read('.claude-2').tui, 'default', 'the user\'s choice is kept');
  assert.strictEqual(read('.claude').tui, 'fullscreen');
  assert.deepStrictEqual(read('.claude-other'), {}, 'an inherited CLAUDE_CONFIG_DIR is unset, and there is no sweep');
  assert.doesNotMatch(r.stdout, /statusLine: set|done/, 'the installer\'s own output stays out');
  // Defaults only: no notify hook registered or copied, no .bak-toast; statusline.py copied for the new line.
  assert.strictEqual(read('.claude').hooks, undefined);
  assert.strictEqual(read('.claude-2').hooks, undefined);
  assert.deepStrictEqual(fs.readdirSync(path.join(home, '.claude', 'hooks')), ['statusline.py']);
  assert.ok(!fs.readdirSync(path.join(home, '.claude-2')).some((f) => f.includes('.bak-toast-')));
  assert.deepStrictEqual(read('.claude').statusLine, { type: 'command', command: `python3 ${path.join(home, '.claude', 'hooks', 'statusline.py')}` });
});

test('install-notify-hook.sh WA_HOOK_ONLY_DEFAULTS: the defaults of one folder only, written whole with the mode kept', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-inst-only-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const install = (env = {}) => execFileSync('bash', [path.join(repo, 'server', 'install-notify-hook.sh')], { env: { ...baseEnv, HOME: home, CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', ...env }, encoding: 'utf8' });
  fs.mkdirSync(path.join(home, '.claude', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'hooks', 'statusline.py'), '# an older copy, left as it is\n');
  fs.mkdirSync(path.join(home, '.codex'));
  fs.mkdirSync(path.join(home, '.claude-2'));
  fs.writeFileSync(path.join(home, '.claude-2', 'settings.json'), '{"model": "opus"}');
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"theme": "dark"}', { mode: 0o600 });
  fs.chmodSync(path.join(home, '.claude', 'settings.json'), 0o600);
  const out = install({ WA_HOOK_ONLY_DEFAULTS: '1' });
  assert.match(out, /Claude statusLine: set/);
  assert.doesNotMatch(out, /registered/);
  const st = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.deepStrictEqual(Object.keys(st).sort(), ['statusLine', 'theme', 'tui']);
  assert.strictEqual(fs.statSync(path.join(home, '.claude', 'settings.json')).mode & 0o777, 0o600, 'the mode is kept');
  assert.strictEqual(fs.readFileSync(path.join(home, '.claude', 'hooks', 'statusline.py'), 'utf8'), '# an older copy, left as it is\n', 'no hook copied over');
  assert.ok(!fs.existsSync(path.join(home, '.claude', 'hooks', 'toast-log.py')));
  assert.deepStrictEqual(fs.readdirSync(path.join(home, '.codex')), [], 'no Codex hooks');
  assert.strictEqual(fs.readFileSync(path.join(home, '.claude-2', 'settings.json'), 'utf8'), '{"model": "opus"}', 'no sweep');
  assert.ok(!fs.readdirSync(path.join(home, '.claude')).some((f) => f.includes('.bak-toast-') || /^\.settings\.json\./.test(f)), 'no toast backup, no temp file');
  // A symlinked settings.json is written where it points; the link stays.
  const real = path.join(home, 'shared-settings.json');
  fs.writeFileSync(real, '{}');
  fs.rmSync(path.join(home, '.claude-2', 'settings.json'));
  fs.symlinkSync(real, path.join(home, '.claude-2', 'settings.json'));
  install({ WA_HOOK_ONLY_DEFAULTS: '1', CLAUDE_CONFIG_DIR: path.join(home, '.claude-2') });
  assert.ok(fs.lstatSync(path.join(home, '.claude-2', 'settings.json')).isSymbolicLink());
  assert.strictEqual(JSON.parse(fs.readFileSync(real, 'utf8')).tui, 'fullscreen');
  // The installer names its mode, which is what the usage read looks for.
  assert.ok(fs.readFileSync(path.join(repo, 'server', 'install-notify-hook.sh'), 'utf8').includes(usage.HOOK_MODE));
});

test('the usage read runs only an installer that knows the defaults-only mode', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-hook-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const a = path.join(home, 'a.sh');
  const b = path.join(home, 'b.sh');
  const script = usage.SCRIPT.split(usage.HOOKS[0]).join(a).split(usage.HOOKS[1]).join(b);
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(() => ch.close());
  const raw = async () => JSON.parse(/^WA_USAGE=(.*)$/m.exec((await ch.run(script, 20000)).out)[1]);
  let d = await raw();
  assert.deepStrictEqual([d.hook, d.hookOld], [undefined, undefined], 'none on the server');
  fs.writeFileSync(a, '#!/bin/bash\n# an installer from before the mode\n');
  d = await raw();
  assert.deepStrictEqual([d.hook, d.hookOld], [undefined, a]);
  fs.writeFileSync(b, fs.readFileSync(path.join(repo, 'server', 'install-notify-hook.sh')));
  d = await raw();
  assert.deepStrictEqual([d.hook, d.hookOld], [b, a], 'the first capable one');
  const old = usage.parse('WA_USAGE=' + JSON.stringify({ hookOld: usage.HOOKS[0], claudeMissing: { '.claude': ['tui'] } }));
  assert.deepStrictEqual([old.hook, old.hookOld], [null, usage.HOOKS[0]]);
  assert.deepStrictEqual(usage.repairTargets(old, [{ id: 'a', kind: 'claude', server: 'main' }]), [], 'an older installer is never run');
  assert.strictEqual(usage.parse('WA_USAGE=' + JSON.stringify({ hookOld: '/tmp/x.sh' })).hookOld, null);
  assert.match(usage.repairScript(['.claude-2'], usage.HOOKS[1]), /CLAUDE_CONFIG_DIR="\$HOME\/\.claude-2" WA_HOOK_ONLY_DEFAULTS=1 bash '\/srv\/share\/\.work-all-app\/hook\/install-notify-hook\.sh'/);
});

test('repairNote clears once every agent of the folder started after the repair, though some always run', () => {
  const parsed = (running, oldest) => ({ claudeLines: {}, running: { claude: {}, codex: { '.codex': running } }, oldest: { claude: {}, codex: oldest == null ? {} : { '.codex': oldest } } });
  const rep = { keys: ['rules'], lineAt: null, at: 1000, cleared: false };
  const note = '문서 생성 규칙을 넣었습니다. 이 계정의 Codex를 다시 시작하면 적용됩니다';
  assert.strictEqual(usage.repairNote(rep, parsed(1, 900), '.codex', true, 'codex').note, note, 'the read of the repair');
  assert.deepStrictEqual(usage.repairNote(rep, parsed(2, 900), '.codex', false, 'codex'), { note, cleared: false }, 'an agent from before the repair still runs');
  assert.deepStrictEqual(usage.repairNote(rep, parsed(2, 1005), '.codex', false, 'codex'), { note: null, cleared: true }, 'restarted: all started after it, never seen at 0');
  assert.deepStrictEqual(usage.repairNote({ ...rep, at: null }, parsed(1, 1005), '.codex', false, 'codex'), { note, cleared: false }, 'no repair time (older record): only the count decides');
  assert.deepStrictEqual(usage.repairNote(rep, parsed(1, null), '.codex', false, 'codex'), { note, cleared: false }, 'start time unknown');
});

test('repairNote shows until no Claude runs there, or with the statusLine a new status-line record', () => {
  const parsed = (line, running) => ({ claudeLines: line ? { '.claude-2': line } : {}, running: { claude: running ? { '.claude-2': running } : {} } });
  const rep = { keys: ['statusLine', 'tui'], lineAt: null, cleared: false };
  const both = '상태 줄·전체 화면 설정을 넣었습니다. 이 계정의 Claude를 다시 시작하면 적용됩니다';
  assert.deepStrictEqual(usage.repairNote(rep, parsed(null, 0), '.claude-2', true), { note: both, cleared: false }, 'the read of the repair');
  assert.deepStrictEqual(usage.repairNote(rep, parsed(null, 1), '.claude-2'), { note: both, cleared: false }, 'the old session still runs');
  // With tui too, a new status-line record may come from the old session (settings re-read live): tui still needs the restart.
  assert.deepStrictEqual(usage.repairNote(rep, parsed({ at: 5 }, 1), '.claude-2'), { note: both, cleared: false }, 'a line alone does not clear a tui repair');
  const lineOnly = { keys: ['statusLine'], lineAt: null, cleared: false };
  assert.deepStrictEqual(usage.repairNote(lineOnly, parsed({ at: 5 }, 1), '.claude-2'), { note: null, cleared: true }, 'a statusLine-only repair clears on its first record');
  assert.deepStrictEqual(usage.repairNote(rep, parsed(null, 0), '.claude-2'), { note: null, cleared: true }, 'nothing runs that needs a restart');
  const old = { keys: ['tui'], lineAt: 5, cleared: false };
  assert.match(usage.repairNote(old, parsed({ at: 5 }, 2), '.claude-2').note, /^전체 화면 설정\(선택지 마우스 클릭\)을 넣었습니다/, 'the same old record');
  assert.ok(usage.repairNote(old, parsed({ at: 9 }, 2), '.claude-2').note, 'tui only: an old session rewriting work-all\'s line does not end it');
  assert.deepStrictEqual(usage.repairNote(old, parsed({ at: 9 }, 0), '.claude-2'), { note: null, cleared: true }, 'tui only: gone once no Claude runs there');
  assert.strictEqual(usage.repairNote({ keys: ['statusLine'], lineAt: null, cleared: false }, parsed(null, 1), '.claude-2', true).note,
    '상태 줄 설정을 넣었습니다. 이 계정의 Claude를 다시 시작하면 적용됩니다');
  assert.deepStrictEqual(usage.repairNote({ ...rep, cleared: true }, parsed(null, 1), '.claude-2'), { note: null, cleared: true });
  assert.deepStrictEqual(usage.repairNote({ keys: [], lineAt: null, cleared: false }, parsed(null, 1), '.claude-2', true), { note: null, cleared: false }, 'a failed repair shows nothing');
  assert.deepStrictEqual(usage.repairNote(undefined, parsed(null, 1), '.claude-2', true), { note: null, cleared: false });
});

// --- the "## Documents" rules section (WA_HOOK_RULES) ---

const DOC_SECTION = '## Documents\n- Only when asked.\n';
function rulesTemplate(root, { claude = `# Team\n\n## Rules\n- a\n\n${DOC_SECTION}\n\n## Output files\n- outbox\n`, codex = `# Team\n\n${DOC_SECTION}` } = {}) {
  fs.mkdirSync(path.join(root, 'claude'), { recursive: true });
  fs.mkdirSync(path.join(root, 'codex'), { recursive: true });
  if (claude !== null) fs.writeFileSync(path.join(root, 'claude', 'CLAUDE.md'), claude);
  if (codex !== null) fs.writeFileSync(path.join(root, 'codex', 'AGENTS.md'), codex);
  return root;
}

test('install-notify-hook.sh WA_HOOK_RULES adds the template\'s Documents section only where the heading is missing', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-inst-rules-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tpl = rulesTemplate(path.join(home, 'tpl'));
  const install = (env = {}) => spawnSync('bash', [path.join(repo, 'server', 'install-notify-hook.sh')],
    { env: { ...baseEnv, HOME: home, WA_HOOK_TEMPLATE: tpl, ...env }, encoding: 'utf8' });
  const only = (env) => install({ WA_HOOK_ONLY_DEFAULTS: '1', ...env });
  const read = (f) => fs.readFileSync(path.join(home, f), 'utf8');
  const baks = (d) => fs.readdirSync(path.join(home, d)).filter((f) => f.includes('.bak-rules-'));

  // Missing file: made with just the section, cut at the next "## " heading.
  fs.mkdirSync(path.join(home, '.claude'));
  let r = only({ WA_HOOK_RULES: 'claude' });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Claude rules: ## Documents added/);
  assert.strictEqual(read('.claude/CLAUDE.md'), DOC_SECTION);
  assert.deepStrictEqual(baks('.claude'), [], 'nothing to back up');
  assert.strictEqual(JSON.parse(read('.claude/settings.json')).tui, 'fullscreen', 'the settings defaults still go in');
  // Again: the heading is there, the file is not touched.
  r = only({ WA_HOOK_RULES: 'claude' });
  assert.match(r.stdout, /## Documents already there, kept/);
  assert.strictEqual(read('.claude/CLAUDE.md'), DOC_SECTION);

  // A file of the user's without the heading (a look-alike line does not count): appended, backed up, mode kept.
  fs.mkdirSync(path.join(home, '.claude-2'));
  const mine = '# My rules\n- keep this\n## Documents (old)\n- x';
  fs.writeFileSync(path.join(home, '.claude-2', 'CLAUDE.md'), mine);
  fs.chmodSync(path.join(home, '.claude-2', 'CLAUDE.md'), 0o600);
  r = only({ WA_HOOK_RULES: 'claude', CLAUDE_CONFIG_DIR: path.join(home, '.claude-2') });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(read('.claude-2/CLAUDE.md'), `${mine}\n\n${DOC_SECTION}`);
  assert.strictEqual(fs.statSync(path.join(home, '.claude-2', 'CLAUDE.md')).mode & 0o777, 0o600);
  assert.strictEqual(baks('.claude-2').length, 1);
  assert.strictEqual(fs.readFileSync(path.join(home, '.claude-2', baks('.claude-2')[0]), 'utf8'), mine);
  assert.ok(!fs.readdirSync(path.join(home, '.claude-2')).some((f) => /^\.CLAUDE\.md\./.test(f)), 'no temp file left');
  // A file with the heading (CRLF too) is never changed.
  fs.mkdirSync(path.join(home, '.claude-3'));
  const has = '# x\r\n## Documents\r\n- mine\r\n';
  fs.writeFileSync(path.join(home, '.claude-3', 'CLAUDE.md'), has);
  only({ WA_HOOK_RULES: 'claude', CLAUDE_CONFIG_DIR: path.join(home, '.claude-3') });
  assert.strictEqual(read('.claude-3/CLAUDE.md'), has);
  assert.deepStrictEqual(baks('.claude-3'), []);

  // Codex: only AGENTS.md of CODEX_HOME, no Claude settings; a missing folder is an error.
  fs.mkdirSync(path.join(home, '.codex-2'));
  fs.writeFileSync(path.join(home, '.codex-2', 'AGENTS.md'), '# mine\n');
  const before = read('.claude/settings.json');
  r = only({ WA_HOOK_RULES: 'codex', CODEX_HOME: path.join(home, '.codex-2') });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(read('.codex-2/AGENTS.md'), `# mine\n\n${DOC_SECTION}`);
  assert.deepStrictEqual(fs.readdirSync(path.join(home, '.codex-2')).filter((f) => !f.includes('.bak-rules-')), ['AGENTS.md'], 'no hooks.json');
  assert.strictEqual(read('.claude/settings.json'), before);
  assert.notStrictEqual(only({ WA_HOOK_RULES: 'codex', CODEX_HOME: path.join(home, '.codex-9') }).status, 0);
  assert.notStrictEqual(only({ WA_HOOK_RULES: 'other' }).status, 0);

  // A template without the section adds nothing; without WA_HOOK_ONLY_DEFAULTS the rules are never touched.
  fs.mkdirSync(path.join(home, '.claude-4'));
  r = only({ WA_HOOK_RULES: 'claude', CLAUDE_CONFIG_DIR: path.join(home, '.claude-4'), WA_HOOK_TEMPLATE: rulesTemplate(path.join(home, 'tpl2'), { claude: '# none\n' }) });
  assert.match(r.stdout, /no ## Documents section in the template, nothing added/);
  assert.ok(!fs.existsSync(path.join(home, '.claude-4', 'CLAUDE.md')));
  fs.mkdirSync(path.join(home, '.claude-5'));
  r = install({ WA_HOOK_RULES: 'claude', CLAUDE_CONFIG_DIR: path.join(home, '.claude-5') });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(path.join(home, '.claude-5', 'CLAUDE.md')));
});

test('install-notify-hook.sh rules: CRLF kept, heading variants count, symlinks, non-UTF-8 and AGENTS.override.md left alone', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-inst-rules-edge-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tpl = rulesTemplate(path.join(home, 'tpl'));
  const only = (dir, env = {}) => spawnSync('bash', [path.join(repo, 'server', 'install-notify-hook.sh')],
    { env: { ...baseEnv, HOME: home, WA_HOOK_TEMPLATE: tpl, WA_HOOK_ONLY_DEFAULTS: '1', WA_HOOK_RULES: 'claude', CLAUDE_CONFIG_DIR: path.join(home, dir), ...env }, encoding: 'utf8' });
  const put = (dir, f, data) => { fs.mkdirSync(path.join(home, dir), { recursive: true }); fs.writeFileSync(path.join(home, dir, f), data); };
  const bytes = (dir, f) => fs.readFileSync(path.join(home, dir, f));

  // CRLF: the original bytes are a prefix of the result, and the section comes with CRLF.
  const crlf = Buffer.from('﻿# Mine\r\n- a\r\n', 'utf8');
  put('.claude-crlf', 'CLAUDE.md', crlf);
  let r = only('.claude-crlf');
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const got = bytes('.claude-crlf', 'CLAUDE.md');
  assert.ok(got.subarray(0, crlf.length).equals(crlf), 'byte prefix');
  assert.strictEqual(got.subarray(crlf.length).toString('utf8'), '\r\n' + DOC_SECTION.replace(/\n/g, '\r\n'));
  // LF without a final newline: one newline to end the last line, one blank line, the section.
  put('.claude-lf', 'CLAUDE.md', '# Mine');
  only('.claude-lf');
  assert.strictEqual(bytes('.claude-lf', 'CLAUDE.md').toString('utf8'), `# Mine\n\n${DOC_SECTION}`);

  // A BOM, trailing white space or another case on the heading line: present, nothing added.
  for (const [i, text] of ['﻿## Documents\n', '# x\n## Documents  \t\n', '# x\n## documents\n', '# x\n## DOCUMENTS\r\n'].entries()) {
    put(`.claude-h${i}`, 'CLAUDE.md', text);
    r = only(`.claude-h${i}`);
    assert.match(r.stdout, /already there, kept/, JSON.stringify(text));
    assert.strictEqual(bytes(`.claude-h${i}`, 'CLAUDE.md').toString('utf8'), text);
  }

  // A symlinked CLAUDE.md (into a dotfiles repo, or dangling) is never followed or made.
  const dot = path.join(home, 'dotfiles');
  fs.mkdirSync(dot);
  fs.writeFileSync(path.join(dot, 'CLAUDE.md'), '# dotfiles\n');
  fs.mkdirSync(path.join(home, '.claude-link'));
  fs.symlinkSync(path.join(dot, 'CLAUDE.md'), path.join(home, '.claude-link', 'CLAUDE.md'));
  r = only('.claude-link');
  assert.match(r.stdout, /kept: symlink/);
  assert.strictEqual(fs.readFileSync(path.join(dot, 'CLAUDE.md'), 'utf8'), '# dotfiles\n');
  fs.mkdirSync(path.join(home, '.claude-dangle'));
  fs.symlinkSync(path.join(home, 'nowhere', 'CLAUDE.md'), path.join(home, '.claude-dangle', 'CLAUDE.md'));
  r = only('.claude-dangle');
  assert.match(r.stdout, /kept: symlink/);
  assert.ok(!fs.existsSync(path.join(home, 'nowhere')), 'a dangling link\'s target is not made');

  // Not UTF-8: left as it is, and the settings defaults still go in (exit 0: nothing failed).
  const latin = Buffer.from([0x23, 0x20, 0xe9, 0x74, 0xe9, 0x0a]);
  put('.claude-latin', 'CLAUDE.md', latin);
  r = only('.claude-latin');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /kept: not UTF-8/);
  assert.ok(bytes('.claude-latin', 'CLAUDE.md').equals(latin));
  assert.strictEqual(JSON.parse(bytes('.claude-latin', 'settings.json')).tui, 'fullscreen');
  // A broken settings.json does not block the rules (exit 1 tells a part failed); a rules failure does not
  // undo the settings: a folder in place of CLAUDE.md.
  put('.claude-broken', 'settings.json', '{ broken');
  r = only('.claude-broken');
  assert.strictEqual(r.status, 1);
  assert.match(r.stdout, /Claude settings: not changed/);
  assert.strictEqual(bytes('.claude-broken', 'CLAUDE.md').toString('utf8'), DOC_SECTION);
  assert.strictEqual(bytes('.claude-broken', 'settings.json').toString('utf8'), '{ broken');
  fs.mkdirSync(path.join(home, '.claude-dirmd', 'CLAUDE.md'), { recursive: true });
  r = only('.claude-dirmd');
  assert.strictEqual(r.status, 1);
  assert.match(r.stdout, /Claude rules: not changed/);
  assert.strictEqual(JSON.parse(bytes('.claude-dirmd', 'settings.json')).tui, 'fullscreen', 'the settings were written');

  // Codex with AGENTS.override.md: that folder is left alone.
  put('.codex-ov', 'AGENTS.override.md', '# override\n');
  r = only('.claude-x', { WA_HOOK_RULES: 'codex', CODEX_HOME: path.join(home, '.codex-ov') });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /kept: AGENTS\.override\.md/);
  assert.deepStrictEqual(fs.readdirSync(path.join(home, '.codex-ov')), ['AGENTS.override.md']);
});

test('the usage read does not report rules it cannot judge or the installer leaves alone', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-rules-edge-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const full = JSON.stringify({ statusLine: { type: 'command', command: 'x' }, tui: 'fullscreen' });
  const put = (d, f, v) => { fs.mkdirSync(path.join(home, d), { recursive: true }); if (f) fs.writeFileSync(path.join(home, d, f), v); };
  put('.claude', 'settings.json', full);
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), Buffer.from([0xe9, 0x0a])); // not UTF-8: unknown
  put('.claude-2', 'settings.json', full);
  fs.symlinkSync(path.join(home, 'nowhere.md'), path.join(home, '.claude-2', 'CLAUDE.md'));
  put('.claude-3', 'settings.json', full);
  fs.writeFileSync(path.join(home, '.claude-3', 'CLAUDE.md'), '﻿## documents \n');
  put('.claude-4', 'settings.json', full);
  fs.writeFileSync(path.join(home, '.claude-4', 'CLAUDE.md'), '# no heading\n');
  for (const n of [2, 3, 4]) fs.writeFileSync(path.join(home, `.claude-${n}`, usage.SHARE_MARK), '{}'); // shared already: rules only
  put('.codex', 'AGENTS.override.md', '# o\n');
  put('.codex-2', null);
  const a = path.join(home, 'a.sh');
  fs.writeFileSync(a, fs.readFileSync(path.join(repo, 'server', 'install-notify-hook.sh')));
  const script = usage.SCRIPT.split(usage.HOOKS[0]).join(a).split(usage.HOOKS[1]).join(path.join(home, 'none.sh'));
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(() => ch.close());
  const d = JSON.parse(/^WA_USAGE=(.*)$/m.exec((await ch.run(script, 20000)).out)[1]);
  assert.deepStrictEqual(d.claudeMissing, { '.claude-4': ['rules'] });
  assert.deepStrictEqual(d.codexMissing, { '.codex-2': ['rules'] });
});

test('the installer finds the repo\'s team templates, which carry the Documents section', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-inst-rules-repo-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.claude'));
  fs.mkdirSync(path.join(home, '.codex'));
  const env = { ...baseEnv, HOME: home, WA_HOOK_ONLY_DEFAULTS: '1' };
  delete env.WA_HOOK_TEMPLATE;
  spawnSync('bash', [path.join(repo, 'server', 'install-notify-hook.sh')], { env: { ...env, WA_HOOK_RULES: 'claude' } });
  spawnSync('bash', [path.join(repo, 'server', 'install-notify-hook.sh')], { env: { ...env, WA_HOOK_RULES: 'codex' } });
  for (const [f, t2] of [['.claude/CLAUDE.md', 'claude/CLAUDE.md'], ['.codex/AGENTS.md', 'codex/AGENTS.md']]) {
    const got = fs.readFileSync(path.join(home, f), 'utf8');
    assert.match(got, /^## Documents\n- Do not create documents on your own initiative/);
    assert.doesNotMatch(got, /## Output files/, 'cut at the next heading');
    assert.ok(fs.readFileSync(path.join(repo, 'server', 'agent', 'template', t2), 'utf8').includes(got.trimEnd()));
  }
  assert.ok(fs.readFileSync(path.join(repo, 'server', 'install-notify-hook.sh'), 'utf8').includes(usage.RULES_MODE));
});

test('the usage read reports missing rules per Claude and Codex folder, only with an installer that can add them', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-rules-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const full = JSON.stringify({ statusLine: { type: 'command', command: 'x' }, tui: 'fullscreen' });
  const mk = (d, files) => { fs.mkdirSync(path.join(home, d)); for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(home, d, f), v); };
  mk('.claude', { 'settings.json': full, 'CLAUDE.md': '# x\n## Documents\n' });
  mk('.claude-2', { 'settings.json': full, 'CLAUDE.md': '# x\n## Documentsx\n' });
  mk('.claude-3', { 'settings.json': JSON.stringify({ tui: 'default' }) });
  for (const n of [2, 3]) fs.writeFileSync(path.join(home, `.claude-${n}`, usage.SHARE_MARK), '{}'); // shared already: rules only
  mk('.codex', { 'AGENTS.md': '## Documents\r\n' });
  mk('.codex-2', {});
  const a = path.join(home, 'a.sh');
  const script = usage.SCRIPT.split(usage.HOOKS[0]).join(a).split(usage.HOOKS[1]).join(path.join(home, 'none.sh'));
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(() => ch.close());
  fs.writeFileSync(a, '# knows WA_HOOK_ONLY_DEFAULTS only\n');
  // parse keeps only the published installer paths: the raw line tells what the read found here.
  const raw = async () => JSON.parse(/^WA_USAGE=(.*)$/m.exec((await ch.run(script, 20000)).out)[1]);
  let d = await raw();
  assert.deepStrictEqual([d.hook, d.hookRules], [a, false]);
  assert.deepStrictEqual(d.claudeMissing, { '.claude-2': ['rules'], '.claude-3': ['statusLine', 'rules'] });
  assert.deepStrictEqual(d.codexMissing, { '.codex-2': ['rules'] });
  fs.writeFileSync(a, fs.readFileSync(path.join(repo, 'server', 'install-notify-hook.sh')));
  d = await raw();
  assert.deepStrictEqual([d.hook, d.hookRules], [a, true]);
  // parse: rules count only with hookRules; without, they are listed in rulesOld.
  const withRules = usage.parse('WA_USAGE=' + JSON.stringify({ ...d, hook: usage.HOOKS[0] }));
  assert.strictEqual(withRules.hookRules, true);
  assert.deepStrictEqual(withRules.claudeMissing, { '.claude-2': ['rules'], '.claude-3': ['statusLine', 'rules'] });
  assert.deepStrictEqual(withRules.codexMissing, { '.codex-2': ['rules'] });
  assert.deepStrictEqual(withRules.rulesOld, []);
  const old = usage.parse('WA_USAGE=' + JSON.stringify({ ...d, hook: usage.HOOKS[0], hookRules: false }));
  assert.deepStrictEqual(old.claudeMissing, { '.claude-3': ['statusLine'] });
  assert.deepStrictEqual(old.codexMissing, {});
  assert.deepStrictEqual(old.rulesOld.sort(), ['claude\t.claude-2', 'claude\t.claude-3', 'codex\t.codex-2']);
  assert.strictEqual(usage.parse('WA_USAGE=' + JSON.stringify({ ...d, hook: '/tmp/x.sh' })).hookRules, false, 'no installer, no rules');
  const ags = [{ id: 'a', kind: 'claude', server: 'main', dir: '.claude-2' }, { id: 'b', kind: 'codex', server: 'main', dir: '.codex-2' },
    { id: 'c', kind: 'codex', server: 'main' }, { id: 'd', kind: 'codex', server: 'other', dir: '.codex-2' }];
  assert.deepStrictEqual(usage.repairTargets(withRules, ags), ['.claude-2']);
  assert.deepStrictEqual(usage.repairTargets(withRules, ags, new Set(), 'codex'), ['.codex-2']);
  assert.deepStrictEqual(usage.repairTargets(withRules, ags, new Set(['.codex-2']), 'codex'), [], 'once');
  assert.deepStrictEqual(usage.repairTargets(old, ags, new Set(), 'codex'), [], 'an installer without WA_HOOK_RULES is not asked');
  assert.deepStrictEqual(usage.repairTargets(old, ags), [], 'nothing else missing in .claude-2');
});

test('repairScript with rules adds the section to Claude and Codex folders in a temp home and reports it', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-repair-rules-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const d of ['.claude', '.claude-2', '.codex', '.codex-2']) fs.mkdirSync(path.join(home, d));
  fs.writeFileSync(path.join(home, '.claude-2', 'CLAUDE.md'), '# mine\n## Documents\n- mine\n');
  const tpl = rulesTemplate(path.join(home, 'tpl'));
  assert.throws(() => usage.repairScript([], usage.HOOKS[0], { codex: ['.codex'] }), /rules only/);
  assert.throws(() => usage.repairScript([], usage.HOOKS[0], { rules: true, codex: ['../x'] }), /config folder/);
  const s = usage.repairScript(['.claude', '.claude-2'], usage.HOOKS[0], { rules: true, codex: ['.codex', '.codex-2'] })
    .split(usage.HOOKS[0]).join(path.join(repo, 'server', 'install-notify-hook.sh'));
  assert.match(s, /^CODEX_HOME="\$HOME\/\.codex-2" WA_HOOK_ONLY_DEFAULTS=1 WA_HOOK_RULES=codex bash /m);
  const r = spawnSync('sh', ['-c', s], { encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH, WA_HOOK_TEMPLATE: tpl, CODEX_HOME: path.join(home, '.codex-2'), CLAUDE_CONFIG_DIR: path.join(home, '.claude-2') } });
  assert.deepStrictEqual(usage.parseRepair(r.stdout), { '.claude': { code: 0, present: ['statusLine', 'tui', 'rules'] }, '.claude-2': { code: 0, present: ['statusLine', 'tui', 'rules'] } }, r.stdout + r.stderr);
  assert.deepStrictEqual(usage.parseRepair(r.stdout, 'codex'), { '.codex': { code: 0, present: ['rules'] }, '.codex-2': { code: 0, present: ['rules'] } });
  const repoSection = /^## Documents\n- Do not create documents on your own initiative/;
  assert.match(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8'), repoSection, 'an inherited WA_HOOK_TEMPLATE is unset: the installer\'s own template');
  assert.strictEqual(fs.readFileSync(path.join(home, '.claude-2', 'CLAUDE.md'), 'utf8'), '# mine\n## Documents\n- mine\n', 'the heading was there');
  assert.match(fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8'), repoSection, 'an inherited CODEX_HOME is unset for the default');
  assert.deepStrictEqual(fs.readdirSync(path.join(home, '.codex')), ['AGENTS.md']);
  assert.deepStrictEqual(usage.repairedKeys(['statusLine', 'rules'], usage.parseRepair(r.stdout)['.claude']), ['statusLine', 'rules']);
  assert.deepStrictEqual(usage.parseRepair('WA_REPAIR_CODEX\t.codex\t0\trules,bogus\nWA_REPAIR\t.codex\t0\trules', 'codex'), { '.codex': { code: 0, present: ['rules'] } });
});

test('repairNote names the rules and the agent', () => {
  const parsed = (running, kind = 'claude') => ({ claudeLines: { '.x': { at: 9 } }, running: { claude: {}, codex: {}, [kind]: running ? { '.x': running } : {} } });
  const end = (who) => `을 넣었습니다. 이 계정의 ${who}를 다시 시작하면 적용됩니다`;
  const note = (keys, p = parsed(1), kind = 'claude', first = true) => usage.repairNote({ keys, lineAt: null, cleared: false }, p, '.x', first, kind);
  assert.strictEqual(note(['rules']).note, '문서 생성 규칙' + end('Claude'));
  assert.strictEqual(note(['statusLine', 'tui', 'rules']).note, '상태 줄·전체 화면 설정과 문서 생성 규칙' + end('Claude'));
  assert.strictEqual(note(['tui', 'rules']).note, '전체 화면 설정(선택지 마우스 클릭)과 문서 생성 규칙' + end('Claude'));
  assert.strictEqual(note(['rules'], parsed(1, 'codex'), 'codex').note, '문서 생성 규칙' + end('Codex'));
  assert.ok(note(['rules'], parsed(1), 'claude', false).note, 'a rules repair ignores a new status-line record');
  assert.ok(note(['statusLine', 'rules'], parsed(1), 'claude', false).note, 'with more than the statusLine the record does not end it');
  assert.deepStrictEqual(note(['rules'], parsed(0, 'codex'), 'codex', false), { note: null, cleared: true }, 'no Codex runs there any more');
  assert.ok(note(['rules'], parsed(2, 'codex'), 'codex', false).note);
});

test('an agent of the main server in a folder this account lacks is not shown; defaults and other servers are', () => {
  const ags = [
    { id: 'a', kind: 'claude', server: 'main' },
    { id: 'b', kind: 'claude', server: 'main', dir: '.claude' },
    { id: 'c', kind: 'claude', server: 'main', dir: '.claude-2' },
    { id: 'd', kind: 'codex', server: 'main', dir: '.codex-2' },
    { id: 'e', kind: 'claude', server: 'srv-x', dir: '.claude-2' },
  ];
  const ids = (folders) => usage.visibleAgents(ags, folders).map((a) => a.id).join('');
  assert.strictEqual(ids(null), 'abcde', 'all of them until the folders are read');
  assert.strictEqual(ids([]), 'abe');
  assert.strictEqual(ids(['.claude', '.claude-2']), 'abce');
  assert.strictEqual(ids(['.codex-2']), 'abde');
  assert.strictEqual(usage.visibleAgents(ags, [], new Set(['c'])).map((a) => a.id).join(''), 'abce', 'one added in this run stays until its folder is made');
});

// --- sharing ~/.claude with the other Claude folders (WA_HOOK_SHARE, share-claude.py) ---
test('the usage read reports a second Claude folder not shared yet, and the repair shares it', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-usage-share-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const full = JSON.stringify({ statusLine: { type: 'command', command: 'x' }, tui: 'fullscreen' });
  const mk = (d, files) => { fs.mkdirSync(path.join(home, d), { recursive: true }); for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(home, d, f), v); };
  mk('.claude', { 'settings.json': full, 'CLAUDE.md': '## Documents\n' });
  mk('.claude-2', { 'settings.json': JSON.stringify({ theme: 'light' }), 'CLAUDE.md': '## Documents\n' });
  mk('.claude-3', { 'settings.json': full, 'CLAUDE.md': '## Documents\n', [usage.SHARE_MARK]: '{}' });
  mk('.claude-x', {}); // no config folder: neither settings.json nor .claude.json
  mk('real', { 'settings.json': full, 'CLAUDE.md': '## Documents\n' });
  fs.symlinkSync(path.join(home, 'real'), path.join(home, '.claude-link'));
  const a = path.join(home, 'a.sh');
  fs.writeFileSync(a, fs.readFileSync(path.join(repo, 'server', 'install-notify-hook.sh')));
  const script = usage.SCRIPT.split(usage.HOOKS[0]).join(a).split(usage.HOOKS[1]).join(path.join(home, 'none.sh'));
  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(() => ch.close());
  const read = async () => JSON.parse(/^WA_USAGE=(.*)$/m.exec((await ch.run(script, 20000)).out)[1]);
  assert.strictEqual((await read()).hookShare, false, 'no share-claude.py next to the installer: it cannot share');
  for (const f of ['share-claude.py', 'statusline.py']) fs.copyFileSync(path.join(repo, 'server', f), path.join(home, f));
  const d = await read();
  assert.strictEqual(d.hookShare, true);
  assert.deepStrictEqual(d.claudeMissing['.claude-2'], ['statusLine', 'tui', 'share']);
  for (const n of ['.claude', '.claude-3', '.claude-x', '.claude-link']) assert.ok(!(d.claudeMissing[n] || []).includes('share'), n);
  const p = usage.parse('WA_USAGE=' + JSON.stringify({ ...d, hook: usage.HOOKS[0] }));
  assert.deepStrictEqual(p.claudeMissing['.claude-2'], ['statusLine', 'tui', 'share']);
  const old = usage.parse('WA_USAGE=' + JSON.stringify({ ...d, hook: usage.HOOKS[0], hookShare: false }));
  assert.deepStrictEqual(old.claudeMissing['.claude-2'], ['statusLine', 'tui'], 'an installer without WA_HOOK_SHARE is not asked to share');
  // The repair: WA_HOOK_SHARE only for a folder other than the default, and the result names 'share'.
  const s = usage.repairScript(['.claude-2', '.claude'], usage.HOOKS[0], { share: true });
  assert.match(s, /^CLAUDE_CONFIG_DIR="\$HOME\/\.claude-2" WA_HOOK_ONLY_DEFAULTS=1 WA_HOOK_SHARE=1 bash /m);
  assert.match(s, /^WA_HOOK_ONLY_DEFAULTS=1 bash /m, 'the default folder is never shared');
  assert.doesNotMatch(usage.repairScript(['.claude-2'], usage.HOOKS[0]), /WA_HOOK_SHARE=1/);
  const r = spawnSync('sh', ['-c', s.split(usage.HOOKS[0]).join(a)], { encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH } });
  const res = usage.parseRepair(r.stdout);
  assert.deepStrictEqual(res['.claude-2'].present, ['statusLine', 'tui', 'rules', 'share'], r.stdout + r.stderr);
  assert.ok(fs.lstatSync(path.join(home, '.claude-2', 'settings.json')).isSymbolicLink());
  assert.ok(!fs.lstatSync(path.join(home, '.claude', 'settings.json')).isSymbolicLink());
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home, '.claude-2', 'settings.json'), 'utf8')).statusLine.command, 'x', '~/.claude\'s settings now');
  const note = usage.repairNote({ keys: usage.repairedKeys(p.claudeMissing['.claude-2'], res['.claude-2']), lineAt: null, at: 1, cleared: false }, p, '.claude-2', true);
  assert.match(note.note, /상태 줄·전체 화면 설정을 넣고 기본 계정\(~\/\.claude\)과 같은 CLAUDE\.md·설정·플러그인·메모리/);
  assert.match(usage.repairNote({ keys: ['share'], lineAt: null, at: 1, cleared: false }, p, '.claude-2', true).note, /^기본 계정/);
});

test('a default agent gets a card only once it is logged in, used or running; a registered one always', () => {
  const def = { id: 'claude-main', kind: 'claude', server: 'main', implicit: true };
  const mine = { id: 'ag-1', kind: 'codex', server: 'main' };
  const res = (status, data = null, error = null) => ({ status, data, error });
  assert.strictEqual(usage.cardShown(def, res({ running: 0, login: { state: 'login' } })), false, 'never logged in: no 재인증 card');
  assert.strictEqual(usage.cardShown(def, res({ running: 0, login: { state: 'missing' } })), false, 'not installed');
  assert.strictEqual(usage.cardShown(def, res({ running: 0, login: null })), false, 'login not read yet');
  assert.strictEqual(usage.cardShown(def, res({ running: 0, login: { state: 'ok' } })), true);
  assert.strictEqual(usage.cardShown(def, res({ running: 0, login: { state: 'login' } }, { fiveHour: null })), true, 'used before, so its 재인증 shows');
  assert.strictEqual(usage.cardShown(def, res({ running: 1, login: null })), true);
  assert.strictEqual(usage.cardShown(def, res(null, null, 'ssh failed')), false);
  assert.strictEqual(usage.cardShown(def, res(null, null, 'ssh failed'), true), true, 'a card shown before stays while the read fails');
  assert.strictEqual(usage.cardShown(mine, res({ running: 0, login: { state: 'login' } })), true);
  assert.strictEqual(usage.cardShown(def, res({ running: 0, login: { state: 'login' } }), false, true), true, 'logged in on this PC before: its expired login shows 재인증');
  assert.strictEqual(usage.cardShown(def, res(null, null, 'ssh failed'), false, true), true);
});
