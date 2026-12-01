'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fakeAgent } = require('./fake-agent');
const rmTree = require('./rmtree');
const { execFileSync } = require('child_process');
const c = require('../lib/compact');
const { Hub } = require('../lib/hub');
const { ControlChannel } = require('../lib/control');
const remote = require('../lib/remote');

const stop = { app: 'Claude', session: 'alpha-web', window: 4, event: 'stop' };
const row = { session: 'alpha-web', window: 4, pane: '%12', sessionId: 's-1', status: 'idle', used: 170000, size: 200000, percent: 85 };
const on = { enabled: true, threshold: 80 };

test('normalizeSettings defaults to on at 80% and keeps the threshold within 50..95', () => {
  assert.deepStrictEqual(c.normalizeSettings(undefined), { enabled: true, threshold: 80 });
  assert.deepStrictEqual(c.normalizeSettings({ enabled: false, threshold: '70' }), { enabled: false, threshold: 70 });
  assert.strictEqual(c.normalizeSettings({ threshold: 99 }).threshold, 95);
  assert.strictEqual(c.normalizeSettings({ threshold: 10 }).threshold, 50);
  assert.strictEqual(c.normalizeSettings({ threshold: '' }).threshold, 80);
  assert.strictEqual(c.normalizeSettings({ threshold: 'x' }).threshold, 80);
});

test('decide types /compact only for a finished turn over the threshold in an idle, unwatched pane', () => {
  const d = (over = {}) => c.decide({ entry: stop, rows: [row], settings: on, ...over });
  assert.deepStrictEqual(d(), { send: true, row });
  assert.strictEqual(d({ settings: { enabled: false } }).reason, 'off');
  assert.strictEqual(d({ entry: { ...stop, event: 'prompt' } }).send, false, 'never into a permission or question prompt');
  assert.strictEqual(d({ entry: { ...stop, event: null } }).send, false, 'an older hook does not say what happened');
  assert.strictEqual(d({ entry: { ...stop, app: 'Codex' } }).send, false);
  assert.strictEqual(d({ rows: [{ ...row, percent: 79 }] }).reason, 'below threshold (79%)');
  assert.strictEqual(d({ settings: { threshold: 90 } }).send, false);
  assert.strictEqual(d({ rows: [{ ...row, status: 'busy' }] }).retry, true, 'still working: ask again');
  assert.strictEqual(d({ rows: [{ ...row, status: 'waiting' }] }).send, false);
  assert.strictEqual(d({ rows: [{ ...row, status: undefined }] }).send, true, 'older Claude Code writes no status');
  assert.strictEqual(d({ watching: true }).reason, 'watching');
  assert.strictEqual(d({ rows: [] }).reason, 'no claude pane');
  assert.strictEqual(d({ rows: [row, { ...row, pane: '%13' }] }).reason, 'several claude panes');
  assert.strictEqual(d({ rows: [{ ...row, window: 5 }] }).reason, 'no claude pane');
  assert.strictEqual(d({ rows: [{ ...row, percent: undefined }] }).reason, 'usage unknown');
  assert.strictEqual(d({ rows: [{ ...row, pane: "%1'; rm" }] }).reason, 'bad pane id');
  const now = 1e12;
  assert.strictEqual(d({ now, last: new Map([['s-1', now - 60000]]) }).reason, 'compacted recently');
  assert.strictEqual(d({ now, last: new Map([['s-1', now - c.COOLDOWN_MS - 1]]) }).send, true);
});

test('sendScript and contextScript validate what goes into the shell', () => {
  assert.match(c.sendScript('%12'), /tmux send-keys -t '%12' -l '\/compact' && sleep 0\.5 && tmux send-keys -t '%12' Enter/);
  assert.throws(() => c.sendScript("%1'"));
  assert.throws(() => c.sendScript('alpha-web:1'));
  assert.match(c.contextScript({ session: 'alpha-web', window: 4 }), /python3 - 'alpha-web' 4 <</);
  assert.throws(() => c.contextScript({ session: "a'b", window: 1 }));
  assert.throws(() => c.contextScript({ session: 'a', window: '1;rm' }));
  assert.deepStrictEqual(c.parse('noise\nWA_CTX={"session":"a","window":1,"pane":"%1"}\nWA_CTX={"session":"a b","window":1}\nWA_CTX={cut'),
    [{ session: 'a', window: 1, pane: '%1' }]);
});

// End to end without Electron: a private tmux server, fake Claude processes with session files and
// transcripts in a fake home, and notify.log lines as the hook writes them.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-compact-'));
const env = { ...process.env, HOME: home, TMUX_TMPDIR: path.join(home, 'tmux') };
delete env.TMUX;
// The socket fake-ssh pins; -S keeps every command here off the user's own tmux server.
const sock = path.join(home, 'tmux', `tmux-${process.getuid()}`, 'default');
const tmux = (...args) => execFileSync('tmux', ['-S', sock, '-f', '/dev/null', ...args], { env, encoding: 'utf8' });
const tmuxStart = (...args) => execFileSync('tmux', ['-S', sock, '-f', '/dev/null', ...args], { env, stdio: 'ignore' });

function until(fn, ms = 8000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      let v;
      try { v = fn(); } catch { v = null; }
      if (v) return resolve(v);
      if (Date.now() - start > ms) return reject(new Error('timed out'));
      setTimeout(tick, 50);
    };
    tick();
  });
}

// pid of the fake claude in a window: the pane process itself, or its child when a shell runs it.
// The pane's claude: its own process once that has become claude (right after new-window it may still be
// tmux's fork), else its first child. Waits up to 5 s for either.
function claudePid(target) {
  const pid = tmux('display', '-p', '-t', target, '#{pane_pid}').trim();
  for (let i = 0; i < 100; i++) {
    if (fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() === 'claude') return pid;
    const child = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/)[0];
    if (child) return child;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  throw new Error(`no claude in ${target}`);
}

const line = (o) => JSON.stringify(o) + '\n';
const assistant = (used, extra = {}) => line({ type: 'assistant', ...extra,
  message: { role: 'assistant', model: extra.model || 'claude-test', usage: { input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: used - 1002, output_tokens: 50 } } });

test('a finished turn over the threshold gets /compact; a prompt, a waiting prompt or a small context does not', async (t) => {
  for (const d of ['tmux', 'bin', '.claude/sessions', '.claude/projects/-h-proj', 'project/proj/.omc/state']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
  fakeAgent(path.join(home, 'bin', 'claude')); // pane_current_command = claude
  process.env.WA_TEST_HOME = home;
  const dir = path.join(home, 'project', 'proj');

  tmuxStart('new-session', '-d', '-s', 'proj', '-x', '100', '-y', '30', '-c', dir);
  // 1: 85% of 200k, idle. 2: 300k can only be a 1M window, 30%. 3: 95% but at a permission prompt.
  // 4: the status line said 1M for this session, 18%. 5: compacted after its last answer.
  const sessions = {
    1: { status: 'idle', body: line({ type: 'api-request', querySource: 'repl_main_thread', params: { betas: ['x'] } }) + assistant(170000) +
      assistant(195000, { isSidechain: true }) + line({ type: 'system', subtype: 'stop_hook_summary' }) },
    2: { status: 'idle', body: assistant(300000) },
    3: { status: 'waiting', body: assistant(190000) },
    4: { status: 'idle', body: assistant(180000, { model: 'claude-d' }) },
    5: { status: 'idle', body: assistant(190000) + line({ type: 'system', subtype: 'compact_boundary' }) },
  };
  for (const [w, s] of Object.entries(sessions)) {
    tmux('new-window', '-t', `proj:${w}`, '-c', dir, path.join(home, 'bin', 'claude'), '600');
    const pid = claudePid(`=proj:${w}`);
    fs.writeFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`),
      JSON.stringify({ pid: Number(pid), sessionId: `sess-${w}`, cwd: dir, status: s.status, kind: 'interactive' }));
    fs.writeFileSync(path.join(home, '.claude', 'projects', '-h-proj', `sess-${w}.jsonl`), s.body);
  }
  fs.writeFileSync(path.join(dir, '.omc', 'state', 'hud-stdin-cache.json'),
    JSON.stringify({ session_id: 'sess-4', model: { id: 'claude-d' }, context_window: { context_window_size: 1000000 } }));

  const hub = new Hub({ name: 't', ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: { work: '' } },
    { sshPath: path.join(__dirname, 'fake-ssh'), pollMs: 200, compactDelayMs: 50 });
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(() => {
    hub.close();
    ch.close();
    try { tmux('kill-server'); } catch { /* already gone */ }
    rmTree(home);
  });

  // The script finds each fake Claude, its session, transcript and window size.
  const rows = c.parse((await ch.run(c.contextScript(), 20000)).out);
  const by = Object.fromEntries(rows.map((r) => [r.window, r]));
  assert.deepStrictEqual(Object.keys(by), ['1', '2', '3', '4', '5']);
  assert.deepStrictEqual([by[1].sessionId, by[1].status, by[1].used, by[1].size, by[1].percent], ['sess-1', 'idle', 170000, 200000, 85]);
  assert.match(by[1].pane, /^%\d+$/);
  assert.deepStrictEqual([by[2].size, by[2].percent], [1000000, 30]);
  assert.deepStrictEqual([by[3].status, by[3].percent], ['waiting', 95]);
  assert.deepStrictEqual([by[4].size, by[4].percent], [1000000, 18]);
  assert.strictEqual(by[5].used, 0);
  assert.deepStrictEqual(c.parse((await ch.run(c.contextScript({ session: 'proj', window: 2 }), 20000)).out).map((r) => r.window), [2]);

  const events = [];
  let tree = [];
  hub.on('compact', (e) => events.push(e));
  hub.on('tree', (x) => { tree = x; });
  hub.start();
  await until(() => tree.length === 1 && tree[0].windows.length === 6);
  await new Promise((r) => setTimeout(r, 500)); // tail -F has started
  const log = path.join(home, '.claude', 'notify.log');
  const screen = (w) => tmux('capture-pane', '-p', '-t', `=proj:${w}`);

  // Window 1 is over the threshold, but these lines are a prompt, an older hook and Codex.
  fs.appendFileSync(log, ['Claude · proj (#1n)\t권한 확인 필요: Bash', 'Claude · proj (#1 sub)\t끝', 'Codex · proj (#1s)\t끝',
    'Claude · proj (#2s)\t끝', 'Claude · proj (#3s)\t끝', 'Claude · proj (#4s)\t끝', 'Claude · proj (#5s)\t끝'].join('\n') + '\n');
  await until(() => events.length === 4);
  const why = Object.fromEntries(events.map((e) => [e.window, e.reason]));
  assert.deepStrictEqual(why, { 2: 'below threshold (30%)', 3: 'status waiting', 4: 'below threshold (18%)', 5: 'below threshold (0%)' });
  await new Promise((r) => setTimeout(r, 300));
  assert.strictEqual(events.length, 4, 'nothing for window 1 yet');
  for (const w of [1, 2, 3, 4, 5]) assert.ok(!screen(w).includes('/compact'), `nothing typed into window ${w}`);

  // A finished turn in window 1: /compact and Enter.
  fs.appendFileSync(log, 'Claude · proj (#1s)\t끝\n');
  await until(() => events.length === 5);
  assert.deepStrictEqual(events[4], { sent: true, reason: null, session: 'proj', window: 1, project: 'proj', pane: by[1].pane,
    percent: 85, used: 170000, size: 200000 });
  await until(() => screen(1).includes('/compact'));

  // The same session again within 15 minutes: left alone.
  fs.appendFileSync(log, 'Claude · proj (#1s)\t끝\n');
  await until(() => events.length === 6);
  assert.strictEqual(events[5].reason, 'compacted recently');
  assert.strictEqual(screen(1).split('/compact').length, 2, 'typed once');
});

test('sendScript on a pane that is not claude says WA_SKIP and leaves the control channel\'s sh running', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-cc-'));
  // `env -u TMUX TMUX_TMPDIR=<empty dir> sh`: a channel without ssh whose tmux finds no server (never the user's).
  const ch = new ControlChannel('env', ['-u', 'TMUX', `TMUX_TMPDIR=${dir}`]);
  t.after(() => { ch.close(); rmTree(dir); });
  const first = await ch.run('echo $$');
  const r = await ch.run(c.sendScript('%99999'));
  assert.match(r.out, /WA_SKIP/);
  const again = await ch.run('echo $$');
  assert.strictEqual(again.out.trim(), first.out.trim(), 'the same sh answers');
});
