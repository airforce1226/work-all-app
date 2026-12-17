'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { SshFrames, defaultOrder } = require('../lib/mobile-server');
const menus = require('./menu-fixtures');

test('before a saved order the phones get stars first, then asking, then finished turns, then names', () => {
  const p = (key, name, ...asks) => ({ key, name, windows: asks.map((ask) => ({ ask })) });
  const projects = [p('a', 'alpha'), p('b', 'beta', { event: 'stop', at: 20 }), p('c', 'gamma', { event: 'prompt', at: 30 }),
    p('d', 'delta', { event: 'stop', at: 10 }), p('e', 'epsilon')];
  assert.deepEqual(defaultOrder(projects, ['e'], (w) => w.ask || null), ['e', 'c', 'd', 'b', 'a']);
  assert.deepEqual(defaultOrder([], [], () => null), []);
});

test('mobile SSH framing preserves UTF-8 and file chunks, and closes on an invalid frame', () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const frames = new SshFrames(input, output);
  const received = [];
  const sent = [];
  frames.on('message', (chunk, binary) => received.push(binary ? chunk : JSON.parse(chunk.toString())));
  output.on('data', (data) => sent.push(JSON.parse(data.toString())));
  const request = { t: 'req', id: 1, op: 'state', label: '프로젝트' };
  const raw = Buffer.from(JSON.stringify(request) + '\n');
  const middle = raw.indexOf(Buffer.from('프')) + 1;
  input.write(raw.subarray(0, middle));
  assert.deepEqual(received, []);
  const chunk = Buffer.from([1, 20, 42]);
  input.write(Buffer.concat([raw.subarray(middle), Buffer.from('{"t":"binary","data":"ARQq"}\n')]));
  assert.deepEqual(received, [request, chunk]);
  frames.send(chunk);
  assert.deepEqual(sent, [{ t: 'binary', data: 'ARQq' }]);
  input.write('{"t":"binary","data":"!"}\n');
  assert.equal(frames.readyState, 3);
});

const tmuxBinary = spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).stdout?.trim();

test('the mobile SSH stream serves the existing project, screen and transfer requests on a private tmux',
  { skip: !tmuxBinary, timeout: 20000 }, async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-mobile-test-'));
    const socket = path.join(home, 'tmux.sock');
    const bin = path.join(home, 'bin');
    const shellArg = (text) => `'${text.replace(/'/g, `'\\''`)}'`;
    const tmux = (...args) => execFileSync(tmuxBinary, ['-S', socket, '-f', '/dev/null', ...args], { encoding: 'utf8' });
    t.after(() => {
      if (fs.existsSync(socket)) tmux('kill-server');
      fs.rmSync(home, { recursive: true, force: true });
    });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\nexec ${shellArg(tmuxBinary)} -S ${shellArg(socket)} -f /dev/null "$@"\n`, { mode: 0o700 });
    fs.mkdirSync(path.join(home, 'outbox'));
    fs.writeFileSync(path.join(home, 'outbox', 'fixture.txt'), 'mobile-file');
    tmux('new-session', '-d', '-s', 'mobile-fixture', '-n', 'conversation', '-x', '140', 'printf "work-all-mobile-fixture\\n"; sleep 60');
    // Live menus can disagree in both directions with Claude's record. Put the real menu after the normal batch of 12.
    const fixturePython = fs.realpathSync(execFileSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).trim());
    const claude = path.join(home, 'claude');
    const sessions = path.join(home, '.claude', 'sessions');
    fs.copyFileSync(fixturePython, claude);
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(home, 'menu'), menus.find((m) => m.name === 'AskUserQuestion').screen);
    fs.writeFileSync(path.join(home, 'agent.py'), `import json, os, sys, time
from pathlib import Path
home = Path(sys.argv[1])
asking = sys.argv[2] == 'asking'
print((home / 'menu').read_text() if asking else '❯ ', flush=True)
record = home / '.claude' / 'sessions' / ('%s.json' % os.getpid())
record.write_text(json.dumps({'status': 'idle' if asking else 'waiting'}))
time.sleep(60)
`);
    for (const window of [...Array.from({ length: 13 }, (_, i) => `stale-${i}`), 'asking']) {
      tmux('new-window', '-d', '-t', 'mobile-fixture', '-n', window,
        `${shellArg(claude)} ${shellArg(path.join(home, 'agent.py'))} ${shellArg(home)} ${window}`);
    }
    for (let attempt = 0; attempt < 40 && fs.readdirSync(sessions).length < 14; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(fs.readdirSync(sessions).length, 14);

    const codexScreen = path.join(home, 'codex-screen.py');
    const codexRunner = path.join(home, 'node');
    fs.copyFileSync(fixturePython, codexRunner);
    fs.writeFileSync(codexScreen, String.raw`import os, sys, time
from pathlib import Path
mode = Path(sys.argv[1])
last = ''
while True:
    current = mode.read_text()
    if current != last:
        rows = ['◦ Working (3m 5s • esc to interrupt)', ''] if current == 'busy' else ['']
        rule = '\x1b[38;5;244m' + '─' * os.get_terminal_size(1).columns + '\x1b[0m'
        prompt = '\x1b[1m\x1b[39m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m'
        cursor = len(rows) + 2
        rows += [rule, prompt, rule, '  gpt-6.2-sol high · ~/project/alpha', '  ← for agents · ? for shortcuts']
        os.write(1, ('\x1b[2J\x1b[H' + '\r\n'.join(rows) + '\x1b[%d;3H' % cursor).encode())
        last = current
    time.sleep(0.05)
`);
    const beginCodex = (name, mode) => {
      const modePath = path.join(home, name + '.state');
      fs.writeFileSync(modePath, mode);
      const run = `exec -a codex ${shellArg(codexRunner)} ${shellArg(codexScreen)} ${shellArg(modePath)}`;
      const pane = tmux('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', 'mobile-fixture',
        '-n', name, `bash -c ${shellArg(run)}`).trim();
      return { pane, modePath };
    };
    const { pane: codexPane } = beginCodex('codex-idle', 'idle');
    const { pane: workingPane, modePath: workingMode } = beginCodex('codex-work', 'busy');
    for (let attempt = 0; attempt < 40; attempt++) {
      if ([codexPane, workingPane].every((p) => tmux('capture-pane', '-p', '-t', p).includes('Ask Codex'))) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const child = spawn(process.execPath, [path.join(__dirname, '../lib/mobile-server.js')], {
      env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`,
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.on('error', () => {});
    const ended = once(child, 'exit');
    t.after(async () => { child.stdin.end(); await ended; });
    const message = await import('node:readline');
    const reader = message.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const lines = reader[Symbol.asyncIterator]();
    const frames = [];
    const take = async (match) => {
      for (;;) {
        const { done, value } = await lines.next();
        assert(!done, 'connection closed before receiving expected message');
        const item = JSON.parse(value);
        frames.push(item);
        if (match(item)) return item;
      }
    };
    const request = (id, op, extra) => {
      child.stdin.write(JSON.stringify({ t: 'req', id, op, ...extra }) + '\n');
      return take((m) => m.t === 'res' && m.id === id);
    };
    const { state } = await take((m) => m.t === 'state');
    assert(state.connected && state.direct);
    assert.equal(state.capabilities.codexReply, true);
    assert.equal(state.capabilities.mr, true);
    const project = state.projects.find((p) => p.session === 'mobile-fixture');
    assert(project);
    const codexStatus = (s, pane) => s?.projects?.find((p) => p.session === project.session)
      ?.windows.flatMap((w) => w.agents).find((a) => a.kind === 'codex' && a.pane === pane)?.status;
    assert.equal(codexStatus(state, codexPane), 'idle');
    assert.equal(codexStatus(state, workingPane), 'busy');
    const pending = project.windows.filter((w) => w.awaiting?.event === 'prompt');
    assert.deepEqual(pending.map((w) => w.name), ['asking']);
    assert.equal(pending[0].agents[0].status, 'waiting');
    assert.equal(project.windows.filter((w) => w.name.startsWith('stale-') && w.agents[0]?.status === 'idle').length, 13);
    const window = project.windows[0].index;
    const screen = await request(1, 'screen', { session: project.session, window });
    assert(screen.ok);
    assert.match(screen.data, /work-all-mobile-fixture/);
    assert.equal((await request(2, 'screen', { session: project.session, window, pane: '%999' })).ok, false);
    assert.equal((await request(3, 'exec', { command: 'true' })).ok, false);
    assert(state.order.includes(project.key), 'an order before any drag, so the phones show stars and the drag');
    assert((await request(4, 'favorite', { key: project.key, on: true })).ok);
    const starredState = (await request(5, 'state')).data;
    assert.deepEqual(starredState.favorites, [project.key]);
    assert.equal(starredState.order[0], project.key);
    assert((await request(6, 'download', { area: 'outbox', name: 'fixture.txt' })).ok);
    await take((m) => m.t === 'xfer' && m.state === 'done');
    const bytes = frames.filter((m) => m.t === 'binary').map((m) => Buffer.from(m.data, 'base64').subarray(1));
    assert.equal(Buffer.concat(bytes).toString(), 'mobile-file');

    const payload = Buffer.from('from the phone');
    const upload = { kind: 'file', name: 'fixture.txt', size: payload.length, sha256: createHash('sha256').update(payload).digest('hex') };
    for (const id of [7, 8]) {
      assert((await request(id, 'upload', upload)).ok);
      child.stdin.write(JSON.stringify({ t: 'binary', data: payload.toString('base64') }) + '\n');
      const saved = await take((m) => m.t === 'xfer' && m.way === 'up' && m.state === 'done');
      assert.deepEqual(saved.paths, [path.join(home, 'inbox', id === 7 ? 'fixture.txt' : 'fixture (2).txt')]);
      assert.deepEqual(fs.readFileSync(saved.paths[0]), payload);
    }

    const codexWindow = project.windows.find((w) => w.agents.some((a) => a.kind === 'codex' && a.pane === codexPane));
    const reply = { verb: 'send', pane: codexPane, session: project.session, window: codexWindow.index, text: '계속해 주세요.' };
    const wrongWindow = await request(9, 'act', { req: { ...reply, window } });
    assert.equal(wrongWindow.error, '그 창을 찾지 못했습니다');
    const fake = await request(10, 'act', { req: reply });
    assert.equal(fake.ok, true, fake.error);
    assert.equal(fake.data.reason, 'nocodex');
    fs.writeFileSync(workingMode, 'idle');
    await take((frame) => codexStatus(frame.state, workingPane) === 'idle');
    const myMrs = await request(11, 'mrs');
    assert.equal(myMrs.ok, false);
    assert.match(myMrs.error, /작업 서버.*GitLab/);
    const groupMrs = await request(12, 'group-mrs');
    assert.equal(groupMrs.ok, true);
    assert.match(groupMrs.data.note, /작업 서버.*GitLab/);
    assert.deepEqual(groupMrs.data.items, []);
    const detail = await request(13, 'mr-pipeline', { ref: 'fixture!5' });
    assert.equal(detail.ok, false);
    assert.match(detail.error, /작업 서버.*GitLab/);

    // 사용량: a shared login at its limit (lib/limits.js sharedScript) shows its weekly limit used up. A fake claude
    // answers the probe; the real one is never run.
    fs.mkdirSync(path.join(home, '.claude-2'));
    fs.writeFileSync(path.join(home, '.claude-2', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-not-real', refreshToken: null, expiresAt: null, scopes: ['user:inference'] } }));
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const event = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'seven_day',
      unifiedWindows: { seven_day: { utilization: 1, resetsAt, status: 'rejected' } } } };
    fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho ${shellArg(JSON.stringify(event))}\n`, { mode: 0o700 });
    const used = await request(14, 'usage');
    assert.equal(used.ok, true, used.error);
    const shared = used.data.accounts.find((a) => a.dir === '.claude-2');
    assert.deepEqual(shared.limits.find((l) => l.label === '주간'), { label: '주간', used: 100, resetsAt: resetsAt * 1000 });

    // A drag on the phone saves the order, which then replaces the default one (stars first) in the state.
    const others = starredState.order.filter((k) => k !== project.key);
    assert((await request(15, 'order', { keys: [...others, project.key] })).ok);
    assert.equal((await request(16, 'state')).data.order.at(-1), project.key);
  });

test('새 대화 from the phone starts Claude or Codex in a project, and makes a new project with its 표시 이름 first',
  { skip: !tmuxBinary, timeout: 20000 }, async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-mobile-chat-'));
    const socket = path.join(home, 'tmux.sock');
    const bin = path.join(home, 'bin');
    const shellArg = (text) => `'${text.replace(/'/g, `'\\''`)}'`;
    // The agents' commands are typed into the new windows' shells: stand-ins here, never the real ones.
    const env = { ...process.env, HOME: home, SHELL: '/bin/sh', PATH: `${bin}:${process.env.PATH}`,
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
    const tmux = (...args) => execFileSync(tmuxBinary, ['-S', socket, '-f', '/dev/null', ...args], { encoding: 'utf8', env });
    t.after(() => {
      if (fs.existsSync(socket)) tmux('kill-server');
      fs.rmSync(home, { recursive: true, force: true });
    });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\nexec ${shellArg(tmuxBinary)} -S ${shellArg(socket)} -f /dev/null "$@"\n`, { mode: 0o700 });
    for (const agent of ['claude', 'codex']) fs.writeFileSync(path.join(bin, agent), '#!/bin/sh\nexec sleep 30\n', { mode: 0o700 });
    fs.mkdirSync(path.join(home, 'project', 'alpha'), { recursive: true });
    tmux('new-session', '-d', '-s', 'keeper', '-n', 'idle', 'sleep 60');

    const child = spawn(process.execPath, [path.join(__dirname, '../lib/mobile-server.js')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    const ended = once(child, 'exit');
    t.after(async () => { child.stdin.end(); await ended; });
    const { createInterface } = await import('node:readline');
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
    const take = async (match) => {
      for (;;) {
        const { done, value } = await lines.next();
        assert(!done, 'connection closed before receiving expected message');
        const item = JSON.parse(value);
        if (match(item)) return item;
      }
    };
    const request = (id, op, extra) => {
      child.stdin.write(JSON.stringify({ t: 'req', id, op, ...extra }) + '\n');
      return take((m) => m.t === 'res' && m.id === id);
    };
    const { state } = await take((m) => m.t === 'state');
    assert.equal(state.capabilities.chatStart, true);
    const alpha = state.projects.find((p) => p.key === 'alpha');
    assert(alpha, 'a folder without a session is offered too');
    assert.equal(alpha.windows.length, 0);

    const windowsOf = (session) => tmux('list-windows', '-t', `=${session}`, '-F', '#{window_index} #{window_name} #{pane_current_path}').trim().split('\n');
    const started = await request(1, 'chat-start', { kind: 'claude', key: 'alpha' });
    assert.equal(started.ok, true, started.error);
    assert.equal(started.data.key, 'alpha');
    assert.equal(started.data.session, 'alpha');
    assert(windowsOf('alpha').includes(`${started.data.window} claude ${path.join(home, 'project', 'alpha')}`));

    const fresh = await request(2, 'chat-start', { kind: 'codex', name: '  주간   보고 ' });
    assert.equal(fresh.ok, true, fresh.error);
    assert.deepEqual([fresh.data.key, fresh.data.session], ['jugan-bogo', 'jugan-bogo']);
    assert(fs.statSync(path.join(home, 'project', 'jugan-bogo')).isDirectory());
    assert(windowsOf('jugan-bogo').some((w) => w.startsWith(`${fresh.data.window} codex `)));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.work-all', 'project-names.json'), 'utf8')), { 'jugan-bogo': '주간 보고' });
    const named = (await request(3, 'state')).data.projects.find((p) => p.key === 'jugan-bogo');
    assert.equal(named.label, '주간 보고');

    const again = await request(4, 'chat-start', { kind: 'claude', name: '주간 보고' });
    assert.equal(again.ok, false);
    assert.match(again.error, /이미 같은 이름의 프로젝트/);
    assert.equal((await request(5, 'chat-start', { kind: 'claude', key: 'missing' })).error, '그 프로젝트를 찾지 못했습니다');
    assert.equal((await request(6, 'chat-start', { kind: 'shell', key: 'alpha' })).ok, false);
    assert.equal((await request(7, 'chat-start', { kind: 'claude', name: '  ' })).error, '프로젝트 이름을 넣어 주세요');
    assert.match((await request(8, 'chat-start', { kind: 'claude', name: 'テスト!!' })).error, /서버 폴더를 만들 수 없습니다/);
    assert(!fs.existsSync(path.join(home, 'project', 'project')));
  });
