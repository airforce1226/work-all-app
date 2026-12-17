// End to end without Electron: Hub drives a private tmux server through test/fake-ssh.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fakeAgent } = require('./fake-agent');
const rmTree = require('./rmtree');
const { execFileSync } = require('child_process');
const { Hub } = require('../lib/hub');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-hub-'));
// WA_AGENT_OFFLINE: the agent-setup window below may find a published setup.sh; it must only print.
const env = { ...process.env, HOME: home, TMUX_TMPDIR: path.join(home, 'tmux'), WA_AGENT_OFFLINE: '1' };
delete env.TMUX;
// The runner's agent folders (a session started with CLAUDE_CONFIG_DIR) stay out of the test's tmux server.
for (const k of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) delete env[k];
// fake-ssh runs tmux with TMUX unset and TMUX_TMPDIR=$HOME/tmux, so this is the socket it ends up on.
// Naming it with -S keeps every command here off the user's own tmux server, even inside a pane.
const sock = path.join(home, 'tmux', `tmux-${process.getuid()}`, 'default');
const tmuxArgs = (args) => ['-S', sock, '-f', '/dev/null', ...args];
const tmux = (...args) => execFileSync('tmux', tmuxArgs(args), { env, encoding: 'utf8' });
// The server forks from the first command and would keep a stdout pipe open forever.
const tmuxStart = (...args) => execFileSync('tmux', tmuxArgs(args), { env, stdio: 'ignore' });
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, env, stdio: 'ignore' });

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

const clientAt = () => tmux('list-clients', '-F', '#{session_name}:#{window_index}').trim();

test('hub groups windows by project, switches windows, opens worktrees and reads notify.log', async (t) => {
  for (const d of ['tmux', 'bin', '.claude', 'project']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, 'sleeper'));
  fakeAgent(path.join(home, 'sleeper', 'claude')); // pane_current_command = claude
  // Commands typed into new windows find these stubs (~/bin comes first on fake-ssh's PATH), never a real
  // claude/codex (logins, sessions) of this host.
  for (const k of ['claude', 'codex']) {
    fs.writeFileSync(path.join(home, 'bin', k), `#!/bin/sh\necho "STUB ${k} cfg=\${CLAUDE_CONFIG_DIR:-}\${CODEX_HOME:-} $*"\n`, { mode: 0o755 });
  }
  process.env.WA_TEST_HOME = home;

  const repo = path.join(home, 'project', 'repo-a');
  const wt = path.join(home, 'project', 'repo-a-wt-ID-1');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', 'https://git.example/team/proj-a.git');
  git(repo, 'worktree', 'add', '-q', wt);

  tmuxStart('new-session', '-d', '-s', 'repo-a', '-x', '100', '-y', '30', '-c', repo);
  tmux('new-window', '-t', 'repo-a:1', '-c', repo, path.join(home, 'sleeper', 'claude'), '600');
  tmux('new-session', '-d', '-s', 'lonely', '-x', '100', '-y', '30');

  const hub = new Hub({ name: 't', ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: { work: '' } },
    { sshPath: path.join(__dirname, 'fake-ssh'), pollMs: 200 });
  t.after(() => {
    hub.close();
    try { tmux('kill-server'); } catch { /* already gone */ }
    // Shells of the killed server may still write a file or two while the folder goes.
    rmTree(home);
  });
  let tree = [];
  let shown = '';
  const notes = [];
  const exits = [];
  hub.on('tree', (x) => { tree = x; });
  hub.on('data', (id, d) => { if (id === 'tmux') shown += d; });
  hub.on('notify', (e) => notes.push(e));
  hub.on('exit', (id, info) => exits.push([id, info]));
  hub.start();

  // repo-a and its worktree are one project named after origin; a session without a folder stands alone.
  await until(() => tree.length === 2);
  const proj = () => tree.find((p) => p.session === 'repo-a');
  assert.deepStrictEqual(tree.map((p) => p.name), ['lonely', 'proj-a']);
  assert.deepStrictEqual(proj().windows.map((w) => [w.index, w.claude]), [[0, false], [1, true]]);
  assert.deepStrictEqual(proj().worktrees.map((w) => [w.label, w.dir, w.window]), [['ID-1', wt, null]]);
  // Each window carries the logins of its agents (lib/agents.js): window 1's claude, none in the shell.
  await until(() => proj().windows[1].agents.length === 1);
  assert.strictEqual(proj().windows[1].agents[0].kind, 'claude');
  assert.match(proj().windows[1].agents[0].pane, /^%\d+$/);
  assert.strictEqual(proj().windows[1].activePane, proj().windows[1].agents[0].pane, 'its only pane is the active one (the 사용량 card mark)');
  assert.strictEqual(proj().windows[1].activePane, tmux('display', '-p', '-t', 'repo-a:1', '#{pane_id}').trim());
  assert.deepStrictEqual(proj().windows[0].agents, []);

  await hub.selectWindow('repo-a', 1);
  await until(() => hub.tmux.tty);
  await until(() => clientAt() === 'repo-a:1');
  await hub.selectWindow('repo-a', 0);
  await until(() => clientAt() === 'repo-a:0');
  await hub.selectWindow('lonely', 0);
  await until(() => clientAt() === 'lonely:0');
  assert.ok(shown.length > 0, 'terminal output reaches the page');

  // A move made inside tmux shows up in the next poll.
  tmux('switch-client', '-c', hub.tmux.tty, '-t', '=repo-a:1');
  await until(() => proj().windows.find((w) => w.active)?.index === 1);

  // A worktree without a window gets a shell window there; the second click reuses it.
  const [a, b] = await Promise.all([hub.openWorktree(wt), hub.openWorktree(wt)]); // a double click
  assert.deepStrictEqual(a, b);
  const made = proj().worktrees[0].window;
  assert.strictEqual(a.window, made);
  assert.ok(Number.isInteger(made), 'the worktree is linked to its new window');
  await until(() => clientAt() === `repo-a:${made}`);
  assert.strictEqual(tmux('display', '-p', '-t', `=repo-a:${made}`, '#{pane_current_path}').trim(), wt);
  await hub.openWorktree(wt);
  assert.strictEqual(proj().windows.length, 3);

  // Window-level waiting badge from the hook's "#<index>" label; selecting the window clears it.
  await new Promise((r) => setTimeout(r, 500)); // tail -F has started
  // toast-log.py drops the folder name when it equals the session: "repo-a (#1)".
  fs.appendFileSync(path.join(home, '.claude', 'notify.log'), 'Claude · repo-a (#1)\t작업이 끝났습니다\n');
  await until(() => notes.length === 1);
  assert.deepStrictEqual([notes[0].session, notes[0].window], ['repo-a', 1]);
  assert.ok(proj().agentAt > 0, 'a notify line is agent activity of the project');
  assert.strictEqual(tree.find((p) => p.session === 'lonely').agentAt, 0);
  await until(() => proj().windows.find((w) => w.index === 1).waiting === '작업이 끝났습니다');
  await hub.selectWindow('repo-a', 1);
  assert.strictEqual(proj().windows.find((w) => w.index === 1).waiting, null, 'selecting clears the badge');

  // A turn that ended (#0s, Stop) is 작업 종료 (done), not 응답 대기; a question (#0n) is; a later Stop means it was answered.
  const w0 = () => proj().windows.find((w) => w.index === 0);
  const log = (line) => fs.appendFileSync(path.join(home, '.claude', 'notify.log'), line + '\n');
  log('Claude · repo-a (#0s)\t다 했습니다');
  await until(() => w0().done === '다 했습니다');
  assert.strictEqual(w0().waiting, null, 'a finished turn is not 응답 대기');
  log('Claude · repo-a (#0n)\t확인해 주세요');
  await until(() => w0().waiting === '확인해 주세요');
  assert.strictEqual(w0().done, null);
  log('Claude · repo-a (#0s)\t마쳤습니다');
  await until(() => w0().done === '마쳤습니다');
  assert.strictEqual(w0().waiting, null, 'the question was answered');
  await hub.selectWindow('repo-a', 0);
  assert.strictEqual(w0().done, null, 'selecting clears it too');
  await hub.selectWindow('repo-a', 1);

  // Codex (or Claude) in a new window of the worktree: the command is typed into a shell there.
  const started = await hub.startAgent(proj().key, 'codex', wt);
  await until(() => clientAt() === `repo-a:${started.window}`);
  assert.strictEqual(tmux('display', '-p', '-t', `=repo-a:${started.window}`, '#{window_name}|#{pane_current_path}').trim(), `codex|${wt}`);
  await until(() => tmux('capture-pane', '-p', '-t', `=repo-a:${started.window}`).includes('codex --dangerously-bypass-approvals-and-sandbox'));
  await assert.rejects(hub.startAgent(proj().key, 'rm -rf', wt), /unknown agent/);
  await assert.rejects(hub.startAgent(proj().key, 'shell', '/etc'), /unknown folder/);

  // A session with no project folder gets new windows too, in the folder it started in.
  const lonelyDir = tmux('display', '-p', '-t', '=lonely:', '#{session_path}').trim();
  const shell = await hub.startAgent('lonely', 'shell');
  assert.strictEqual(shell.session, 'lonely');
  await until(() => clientAt() === `lonely:${shell.window}`);
  assert.strictEqual(tmux('display', '-p', '-t', `=lonely:${shell.window}`, '#{window_name}|#{pane_current_path}').trim(), `shell|${lonelyDir}`);
  await assert.rejects(hub.startAgent('lonely', 'shell', wt), /unknown folder/);

  // 프로젝트 추가: a plain folder and a session of its own, shown at once; existing names are left alone.
  const added = await hub.addProject('notes-1');
  assert.strictEqual(added.session, 'notes-1');
  await until(() => clientAt() === `notes-1:${added.window}`);
  assert.strictEqual(tmux('display', '-p', '-t', `=notes-1:${added.window}`, '#{window_name}|#{pane_current_path}').trim(),
    `shell|${path.join(home, 'project', 'notes-1')}`);
  await until(() => tree.some((p) => p.key === 'notes-1' && p.main === path.join(home, 'project', 'notes-1')));
  await assert.rejects(hub.addProject('notes-1'), /이미 있는 이름/);
  await assert.rejects(hub.addProject('lonely'), /이미 있는 이름/, 'a session without a folder is not taken over');
  await assert.rejects(hub.addProject('repo-a'), /이미 있는 이름/);
  await assert.rejects(hub.addProject('a;b'), /프로젝트 이름/);
  assert.ok(!fs.existsSync(path.join(home, 'project', 'lonely')), 'nothing made for a refused name');

  // 삭제…: a plain folder goes to ~/.wa-trash and its session ends; git repos, worktrees and others stay.
  const notesPr = () => tree.find((p) => p.key === 'notes-1');
  assert.deepStrictEqual([notesPr().git, notesPr().deletable, proj().git, proj().deletable], [false, true, true, false]);
  await until(() => clientAt() === `notes-1:${added.window}`); // the shared client shows the project being deleted
  await assert.rejects(hub.deleteProject('repo-a'), /git 저장소나 worktree/);
  await assert.rejects(hub.deleteProject('lonely'), /알 수 없는 프로젝트/);
  await assert.rejects(hub.deleteProject('nope'), /알 수 없는 프로젝트/);
  const gone = await hub.deleteProject('notes-1');
  assert.match(gone.trash, new RegExp(`^${home}/\\.wa-trash/notes-1-\\d{14}$`));
  assert.ok(fs.statSync(gone.trash).isDirectory());
  assert.ok(!fs.existsSync(path.join(home, 'project', 'notes-1')));
  assert.ok(!tmux('list-sessions', '-F', '#{session_name}').split('\n').includes('notes-1'), 'its session ended');
  assert.ok(!tree.some((p) => p.key === 'notes-1'), 'the tree no longer has it');
  assert.ok(fs.existsSync(repo) && fs.existsSync(wt), 'the refused ones are untouched');
  await assert.rejects(hub.deleteProject('notes-1'), /알 수 없는 프로젝트/);
  assert.ok(!hub.terms.has('tmux') && hub.tmux.session === null, 'its client went with it');
  await hub.selectWindow('repo-a', 0); // a fresh client, not a switch-client through the gone tty
  await until(() => clientAt() === 'repo-a:0');

  // 설정 > AI agent: setup.sh typed into a new window agent-setup of session claude, made in ~ when missing.
  const setup = await hub.openAgentSetup(['codex', 'claude']);
  assert.strictEqual(setup.session, 'claude');
  await until(() => clientAt() === `claude:${setup.window}`);
  assert.strictEqual(tmux('display', '-p', '-t', `=claude:${setup.window}`, '#{window_name}|#{pane_current_path}').trim(), `agent-setup|${home}`);
  // -S -: the whole history, as setup.sh's own output may already have scrolled the typed line off the screen.
  await until(() => tmux('capture-pane', '-p', '-S', '-', '-t', `=claude:${setup.window}`).includes('bash /srv/work-all/agent/setup.sh claude codex'));
  await assert.rejects(hub.openAgentSetup(['rm']), /claude and\/or codex/);

  // 재인증: the fixed login of one config folder in a window login-<folder> of session claude.
  const login = await hub.openLogin('claude', '.claude-2');
  assert.strictEqual(login.session, 'claude');
  await until(() => clientAt() === `claude:${login.window}`);
  assert.strictEqual(tmux('display', '-p', '-t', `=claude:${login.window}`, '#{window_name}|#{pane_current_path}').trim(), `login-claude-2|${home}`);
  await until(() => tmux('capture-pane', '-p', '-S', '-', '-t', `=claude:${login.window}`)
    .includes(`STUB claude cfg=${path.join(home, '.claude-2')} auth login`));
  assert.ok(tmux('capture-pane', '-p', '-S', '-', '-t', `=claude:${login.window}`).includes('CLAUDE_CONFIG_DIR="$HOME/.claude-2" claude auth login'));
  const clogin = await hub.openLogin('codex');
  await until(() => tmux('capture-pane', '-p', '-S', '-', '-t', `=claude:${clogin.window}`).includes('STUB codex cfg= login --device-auth'));
  assert.strictEqual(tmux('display', '-p', '-t', `=claude:${clogin.window}`, '#{window_name}').trim(), 'login-codex');
  await assert.rejects(hub.openLogin('claude', '../x'), /config folder/);

  // A second account just added: its folder, then its login typed with CODEX_HOME.
  const fresh = await hub.openNewAccount('codex', '.codex-2');
  assert.strictEqual(typeof fresh.hookFailed, 'boolean');
  assert.ok(fs.statSync(path.join(home, '.codex-2')).isDirectory());
  await until(() => tmux('capture-pane', '-p', '-S', '-', '-t', `=claude:${fresh.window}`)
    .includes(`STUB codex cfg=${path.join(home, '.codex-2')} login --device-auth`));
  assert.ok(tmux('capture-pane', '-p', '-S', '-', '-t', `=claude:${fresh.window}`).includes('CODEX_HOME="$HOME/.codex-2" codex login --device-auth'));
  await assert.rejects(hub.openNewAccount('claude', '.claude'), /default folder/);

  // Claude started with that account's folder: the fixed command with CLAUDE_CONFIG_DIR in front.
  const second = await hub.startAgent(proj().key, 'claude', wt, 'tmux', '.claude-2');
  await until(() => tmux('capture-pane', '-p', '-S', '-', '-t', `=repo-a:${second.window}`)
    .includes(`STUB claude cfg=${path.join(home, '.claude-2')} --dangerously-skip-permissions`));
  assert.ok(tmux('capture-pane', '-p', '-S', '-', '-t', `=repo-a:${second.window}`).includes('CLAUDE_CONFIG_DIR="$HOME/.claude-2" claude --dangerously-skip-permissions'));
  await assert.rejects(hub.startAgent(proj().key, 'claude', wt, 'tmux', '.x;y'), /config folder/);

  // Leaving tmux on purpose (exit code 0) closes the pane instead of reconnecting. (The client of the deleted
  // project may have ended on its own before deleteProject dropped it.)
  const before = exits.length;
  assert.ok(exits.every(([, x]) => !x.reconnect), 'nothing reconnects');
  tmux('detach-client', '-t', hub.tmux.tty);
  await until(() => exits.length === before + 1);
  assert.deepStrictEqual(exits[before], ['tmux', { code: 0, reconnect: false }]);
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(!hub.terms.has('tmux'), 'no reconnect after a detach');
  await hub.selectWindow('repo-a', 0); // a click opens it again
  await until(() => clientAt() === 'repo-a:0');
});

test('a hub without a server takes a profile with no account (the SSH-session user before one is given)', () => {
  const profile = { ssh: { host: '192.0.2.51', user: '', port: 22 }, paths: {} };
  assert.throws(() => new Hub(profile), /ssh.user/, 'the tmux user needs the account');
  new Hub(profile, { server: false }).close();
});

test('the server shell terminal (the old ssh tool) is gone', () => {
  const hub = new Hub({ ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: {} }, { sshPath: path.join(__dirname, 'fake-ssh') });
  try { assert.throws(() => hub.open('shell'), /unknown terminal shell/); } finally { hub.close(); }
});

test('awaiting: per pane; a key typed in a cell clears its active pane only; mouse and focus reports do not', () => {
  const hub = new Hub({ ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: {} }, { sshPath: path.join(__dirname, 'fake-ssh') });
  try {
    const typed = [];
    hub.terms.set('tmux', { pty: { write: (d) => typed.push(d) } });
    Object.assign(hub.client('tmux'), { session: 's', window: 2 });
    // Window 2 has agents in %3 and %4; %4 is active.
    hub.panes = [{ session: 's', windows: [{ index: 2, name: 'w', claude: true, codex: false, claudePanes: 2, codexPanes: 0, activePane: '%4', paths: ['/x'] },
      { index: 3, name: 'v', claude: true, codex: false, claudePanes: 1, codexPanes: 0, activePane: '%7', paths: ['/x'] }] }];
    hub.agents = new Map([['s\t2', [{ pane: '%3', kind: 'claude' }, { pane: '%4', kind: 'claude' }]], ['s\t3', [{ pane: '%7', kind: 'claude' }]]]);
    let tree = null;
    hub.on('tree', (t) => { tree = t; });
    const win = (i) => tree[0].windows.find((w) => w.index === i);
    hub.noteAwaiting({ app: 'Claude', session: 's', window: 2, event: 'prompt', pane: '%4' });
    hub.noteAwaiting({ app: 'Claude', session: 's', window: 2, event: 'stop', pane: '%3' });
    hub.noteAwaiting({ app: 'Codex', session: 's', window: 3, event: 'stop', pane: null }); // an older hook
    hub.emitTree();
    // The active %4 asks: the window stands for it, even though %3 ended its turn later.
    assert.deepStrictEqual([win(2).awaiting.pane, win(2).awaiting.event, win(2).awaiting.count], ['%4', 'prompt', 2]);
    assert.deepStrictEqual([win(3).awaiting.pane, win(3).awaiting.event], ['%7', 'stop'], 'one agent pane: the older line is its');
    hub.write('tmux', '\x1b[<0;10;5M');
    hub.write('tmux', '\x1b[I');
    assert.strictEqual(win(2).awaiting.count, 2);
    hub.write('tmux', 'y');
    assert.deepStrictEqual([win(2).awaiting.pane, win(2).awaiting.event, win(2).awaiting.count], ['%3', 'stop', 1], '%4 answered; %3, the only one named, still waits');
    hub.answered('s', 2, '%3');
    assert.strictEqual(win(2).awaiting, null);
    assert.deepStrictEqual(typed, ['\x1b[<0;10;5M', '\x1b[I', 'y'], 'every key still reaches the terminal');
    // An agent read made after the notice that no longer lists the pane drops it.
    hub.noteAwaiting({ app: 'Claude', session: 's', window: 2, event: 'stop', pane: '%3' });
    hub.agents.set('s\t2', [{ pane: '%4', kind: 'claude' }]);
    hub.agentsFrom = Date.now() + 1;
    hub.readAgents = () => null;
    hub.control.run = async () => ({ code: 0, out: ['s\t2\tw\tclaude\t1\t%4\t/x', 's\t3\tv\tclaude\t1\t%7\t/x'].map((l) => 'P\t' + l).join('\n') });
    return hub.refresh().then(() => {
      assert.strictEqual(win(2).awaiting, null);
      assert.strictEqual(win(3).awaiting.app, 'Codex');
    });
  } finally { setTimeout(() => hub.close(), 0); }
});

test('selectPane: only a pane the window\'s agents list, then select-pane on it', async () => {
  const hub = new Hub({ ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: {} }, { sshPath: path.join(__dirname, 'fake-ssh') });
  try {
    hub.agents = new Map([['s\t2', [{ pane: '%3', kind: 'claude' }, { pane: '%4', kind: 'claude' }]]]);
    const ran = [];
    hub.control.run = async (cmd) => { ran.push(cmd); return { code: 0, out: '' }; };
    await hub.selectPane('s', 2, '%4');
    assert.deepStrictEqual(ran, ["tmux select-pane -t '%4'"]);
    await assert.rejects(hub.selectPane('s', 2, '%9'), /no agent in pane/);
    await assert.rejects(hub.selectPane('s', 3, '%3'), /no agent in pane/, 'another window\'s pane');
    await assert.rejects(hub.selectPane('s', 2, "%3'; rm -rf ~"), /pane id/);
    assert.strictEqual(ran.length, 1);
    hub.control.run = async () => ({ code: 1, out: "can't find pane: %4" });
    await assert.rejects(hub.selectPane('s', 2, '%4'), /select-pane failed/);
  } finally { setTimeout(() => hub.close(), 0); }
});

test('setPaneName: only an agent pane of that window, a valid name, set-option on the pane, shown at once', async () => {
  const hub = new Hub({ ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: {} }, { sshPath: path.join(__dirname, 'fake-ssh') });
  try {
    hub.agents = new Map([['s\t2', [{ pane: '%3', kind: 'claude', name: null }, { pane: '%4', kind: 'codex', name: null }]]]);
    const ran = [];
    let trees = 0;
    hub.on('tree', () => trees++);
    hub.control.run = async (cmd) => { ran.push(cmd); return { code: 0, out: '' }; };
    assert.strictEqual(await hub.setPaneName('s', 2, '%4', '  리뷰  '), true);
    assert.deepStrictEqual(ran, [`tmux set-option -p -t '%4' @wa_name '${Buffer.from('리뷰').toString('base64')}'`]);
    assert.strictEqual(hub.agents.get('s\t2')[1].name, '리뷰');
    assert.ok(trees >= 1, 'the tree goes out with the name');
    await hub.setPaneName('s', 2, '%4', '');
    assert.strictEqual(ran[1], "tmux set-option -p -u -t '%4' @wa_name");
    assert.strictEqual(hub.agents.get('s\t2')[1].name, null);
    await assert.rejects(hub.setPaneName('s', 2, '%9', 'x'), /^Error: 이 AI 칸을 찾지 못했습니다$/);
    await assert.rejects(hub.setPaneName('s', 3, '%3', 'x'), /이 AI 칸을 찾지 못했습니다/, 'another window\'s pane');
    await assert.rejects(hub.setPaneName('s', 2, "%3'; echo x", 'x'), /이 AI 칸을 찾지 못했습니다/);
    await assert.rejects(hub.setPaneName('s', 2, '%3', 'a'.repeat(31)), /30자/);
    await assert.rejects(hub.setPaneName('s', 2, '%3', 'a\nb'), /쓸 수 없는 글자/);
    assert.strictEqual(ran.length, 2);
    const logs = [];
    hub.on('log', (l) => logs.push(l));
    hub.control.run = async () => ({ code: 1, out: 'invalid option: @wa_name' });
    await assert.rejects(hub.setPaneName('s', 2, '%3', 'x'), /^Error: 서버에서 이름을 저장하지 못했습니다$/, 'plain Korean, not tmux\'s words');
    assert.ok(logs.some((l) => l.includes('invalid option: @wa_name')), 'tmux\'s words go to the log');
    assert.strictEqual(hub.agents.get('s\t2')[0].name, null, 'a failed set changes nothing');
  } finally { setTimeout(() => hub.close(), 0); }
});

test('setPaneName: an agents read that started before the rename does not bring the old name back', async () => {
  const hub = new Hub({ ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: {} }, { sshPath: path.join(__dirname, 'fake-ssh') });
  try {
    const agents = require('../lib/agents');
    const b = (s) => Buffer.from(s, 'utf8').toString('base64');
    const out = (name) => `WA_AGENT\ts\t2\t%3\tclaude\t.claude\tuser@example.com\tidle\t5\t${name ? b(name) : ''}\nWA_AGENTS_END\n`;
    hub.panes = [{ session: 's', windows: [{ index: 2, id: '@1', name: 'w', claude: true, codex: false, claudePanes: 1, codexPanes: 0, activePane: '%3', dir: null, paths: [] }] }];
    hub.agents = new Map([['s\t2', [{ pane: '%3', kind: 'claude', name: '옛 이름' }]]]);
    let answer = null;
    hub.control.run = (cmd) => (cmd === agents.SCRIPT ? new Promise((r) => { answer = r; }) : Promise.resolve({ code: 0, out: '' }));
    const read = hub.readAgents(); // started before the rename
    await new Promise((r) => setTimeout(r, 5));
    await hub.setPaneName('s', 2, '%3', '새 이름');
    answer({ code: 0, out: out('옛 이름') }); // it saw the pane before the rename
    await read;
    assert.strictEqual(hub.agents.get('s\t2')[0].name, '새 이름');
    // A read that started after the rename is the server's word again.
    await new Promise((r) => setTimeout(r, 5));
    hub.agentsAt = 0;
    const next = hub.readAgents();
    answer({ code: 0, out: out('다른 PC가 바꾼 이름') });
    await next;
    assert.strictEqual(hub.agents.get('s\t2')[0].name, '다른 PC가 바꾼 이름');
    assert.strictEqual(hub.paneNames.size, 0, 'the kept name is dropped once a later read has it');
  } finally { setTimeout(() => hub.close(), 0); }
});

test('a new Codex turn clears an earlier Stop only for its own pane', (t) => {
  const hub = new Hub({ kind: 'server-process' });
  t.after(() => hub.close());
  const window = { agents: [{ pane: '%3', kind: 'codex' }, { pane: '%4', kind: 'codex' }] };
  const stop = { app: 'Codex', event: 'stop', pane: '%3', at: 10 };
  hub.codexActivity.set('%4', { status: 'busy', at: 11 });
  hub.codexActivity.set('%3', { status: 'busy', at: 9 });
  assert.equal(hub.stopState(stop, window), 'show');
  hub.codexActivity.set('%3', { status: 'busy', at: 11 });
  assert.equal(hub.stopState(stop, window), 'drop');
  hub.codexActivity.set('%3', { status: 'idle', at: 12 });
  assert.equal(hub.stopState(stop, window), 'show');
});

test('the desktop sidebar follows a live Codex composer, including a wrapped background wait', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-codex-hub-'));
  const socket = path.join(folder, 'tmux', `tmux-${process.getuid()}`, 'default');
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  const run = (...args) => execFileSync('tmux', ['-S', socket, '-f', '/dev/null', ...args], { encoding: 'utf8' });
  const python = fs.realpathSync(execFileSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).trim());
  const codex = path.join(folder, 'codex');
  fs.copyFileSync(python, codex);
  const fixture = path.join(folder, 'composer.py');
  fs.writeFileSync(fixture, [
    'import sys, time',
    'from pathlib import Path',
    'state = Path(sys.argv[1])',
    "seen = ''",
    'while True:',
    '    mode = state.read_text()',
    '    if mode == seen:',
    '        time.sleep(0.05)',
    '        continue',
    '    seen = mode',
    "    if mode == 'busy':",
    "        rows = ['· Waiting for background terminal', '  (54m 48s • esc to interrupt)', '  └ Checking a terminal']",
    "    else:",
    "        rows = ['• Working (9m 15s • esc to interrupt)', '  A previous answer.', '  1 background terminal running']",
    "    rows += ['', '─' * 68, '› Ask Codex to do anything', '─' * 68, '  GPT-6.2-Sol default · ~/project']",
    "    print('\\x1b[2J\\x1b[H' + '\\r\\n'.join('작업'.ljust(20) + '│ ' + row for row in rows), end='', flush=True)",
  ].join('\n'));
  const start = (name, status, session) => {
    const state = path.join(folder, name + '.status');
    fs.writeFileSync(state, status);
    const args = session ? ['split-window', '-d', '-t', session] : ['new-session', '-d', '-s', name, '-x', '120', '-y', '24'];
    const pane = run(...args, '-P', '-F', '#{pane_id}', codex, fixture, state).trim();
    return { pane, state };
  };
  const before = process.env.WA_TEST_HOME;
  process.env.WA_TEST_HOME = folder;
  const hub = new Hub({ ssh: { host: 'localhost', user: 'tester' }, paths: { work: '' } },
    { sshPath: path.join(__dirname, 'fake-ssh'), pollMs: 200 });
  t.after(() => {
    hub.close();
    if (before === undefined) delete process.env.WA_TEST_HOME;
    else process.env.WA_TEST_HOME = before;
    try { run('kill-server'); } catch { /* already gone */ }
    rmTree(folder);
  });
  const first = start('background', 'busy');
  const sibling = start('sibling', 'idle', 'background');
  start('idle', 'idle');
  hub.start();
  const { agentPaneRows, winState } = require('../renderer/common');
  const statusOf = (name) => hub.tree?.find((p) => p.session === name)?.windows[0];
  const paneStatus = (p) => statusOf('background')?.agents.find((a) => a.pane === p)?.status;
  const rowState = (p) => agentPaneRows(statusOf('background')).find((r) => r.pane === p)?.state;
  await until(() => paneStatus(first.pane) === 'busy' && paneStatus(sibling.pane) === 'idle' && statusOf('idle')?.agents[0]?.status === 'idle');
  assert.equal(winState(statusOf('background')), 'claude', 'blue working for a background command');
  assert.equal(rowState(first.pane), 'claude');
  assert.equal(rowState(sibling.pane), 'open', 'a split pane has its own status');
  assert.equal(winState(statusOf('idle')), 'open', 'the old working line and background hint do not turn on the blue dot');
  const window = statusOf('background').index;
  hub.noteAwaiting({ app: 'Codex', session: 'background', window, event: 'prompt', pane: sibling.pane });
  hub.emitTree();
  assert.equal(rowState(sibling.pane), 'attn', 'the requesting pane remains yellow');
  assert.equal(rowState(first.pane), 'claude', 'a different pane remains blue');
  hub.awaiting.clear();
  fs.writeFileSync(first.state, 'idle');
  await until(() => paneStatus(first.pane) === 'idle');
  assert.equal(winState(statusOf('background')), 'open');
});

test('awaiting: a Claude Stop hides while its session record says it still works, and goes with a new turn', () => {
  const hub = new Hub({ ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: {} }, { sshPath: path.join(__dirname, 'fake-ssh') });
  try {
    hub.readAgents = () => null; // no probe here: the reads are set by hand
    hub.panes = [{ session: 's', windows: [{ index: 2, name: 'w', claude: true, codex: false, claudePanes: 1, codexPanes: 0, activePane: '%3', paths: ['/x'] }] }];
    let tree = null;
    hub.on('tree', (t) => { tree = t; });
    const shown = () => { hub.emitTree(); return tree[0].windows[0].awaiting; };
    const done = () => { hub.emitTree(); return tree[0].windows[0].done; }; // 작업 종료 follows the same rule
    const T = Date.now() - 5000;
    // The last read before the Stop: the turn was busy since T - 60 s.
    const read = (status, statusAt, from) => { hub.agents = new Map([['s\t2', [{ pane: '%3', kind: 'claude', status, statusAt }]]]); hub.agentsFrom = from; };
    const stop = (event = 'stop') => {
      hub.noteAwaiting({ app: 'Claude', session: 's', window: 2, event, pane: '%3' });
      hub.awaiting.get('s:2').get('%3').at = T;
    };
    read('busy', T - 60000, T - 1000);
    hub.agentsAt = Date.now();
    stop();
    hub.done.set('s:2', '끝'); // the notify line of that Stop, not watched
    assert.strictEqual(hub.agentsAt, 0, 'a Claude Stop reads the records at the next probe');
    assert.strictEqual(shown(), null, 'no read since the Stop: held');
    read('busy', T - 60000, T + 500);
    assert.strictEqual(shown(), null, 'busy from the same turn right after the Stop: still held');
    read('shell', T + 100, T + 1000);
    assert.strictEqual(shown(), null, 'a background shell still runs: not waiting');
    assert.strictEqual(done(), null, 'nor 작업 종료');
    read('busy', T - 60000, T + 3000);
    assert.strictEqual(shown(), null, 'busy since before the Stop (a background agent): not waiting');
    read('idle', T + 4000, T + 4500);
    assert.deepStrictEqual([shown().pane, shown().event], ['%3', 'stop'], 'idle: the Stop waits again');
    assert.strictEqual(done(), '끝');
    read('waiting', T + 4000, T + 4500);
    assert.ok(shown(), 'at a permission prompt it waits too');
    read(null, null, T + 4500);
    assert.ok(shown(), 'no session record (an older Claude): as before');
    read('busy', T + 4000, T + 4500);
    assert.strictEqual(shown(), null, 'busy since after the Stop: a new turn');
    assert.strictEqual(hub.awaiting.has('s:2'), false, 'that Stop is dropped, not just hidden');
    assert.strictEqual(hub.done.has('s:2'), false, 'a new turn is no 작업 종료 either');
    read('idle', T + 9000, T + 9500);
    assert.strictEqual(shown(), null, 'and stays gone when that turn is over');

    // A permission prompt ('prompt') is not a Stop: it shows whatever the record says.
    read('shell', T + 100, T + 1000);
    stop('prompt');
    assert.deepStrictEqual([shown().pane, shown().event], ['%3', 'prompt']);
    hub.awaiting.clear();

    // The hold is short and needs working reads.
    read('busy', T - 60000, T - 1000);
    stop();
    assert.strictEqual(shown(), null);
    hub.agentsFails = 1;
    assert.ok(shown(), 'the last read failed: shown at once');
    hub.agentsFails = 0;
    read('busy', T - 60000, Date.now() - 20000);
    hub.awaiting.get('s:2').get('%3').at = Date.now() - 16000;
    assert.ok(shown(), 'no read for 15 s after the Stop: shown');
    // A Codex Stop is never held.
    hub.awaiting.clear();
    hub.agents = new Map([['s\t2', [{ pane: '%3', kind: 'codex', status: null, statusAt: null }]]]);
    hub.noteAwaiting({ app: 'Codex', session: 's', window: 2, event: 'stop', pane: '%3' });
    assert.ok(shown());
  } finally { hub.close(); }
});

test('notify: a session the server does not have (a test Claude in its own tmux server) sends nothing', () => {
  const hub = new Hub({ ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: {} }, { sshPath: path.join(__dirname, 'fake-ssh') });
  try {
    hub.readAgents = () => null;
    hub.autoCompact = { enabled: false };
    const sent = [];
    const logs = [];
    hub.on('notify', (e) => sent.push(`${e.session}:${e.body}`));
    hub.on('log', (l) => logs.push(l));
    const line = (session, body) => hub.onNotify({ app: 'Codex', session, window: 1, event: 'prompt', pane: '%0', body });
    line('early', 'before the first poll');
    assert.deepStrictEqual(sent, ['early:before the first poll'], 'no tree yet: it goes out as before');
    hub.panes = [{ session: 's', windows: [{ index: 1, name: 'w', claude: false, codex: true, claudePanes: 0, codexPanes: 1, activePane: '%0', paths: ['/x'] }] }];
    hub.dirs = [{ main: '/h/project/idle', dir: '/h/project/idle', git: false }];
    hub.emitTree();
    sent.length = 0;
    hub.waiting.clear();
    line('q', 'test run');
    line('idle', 'folder without a session');
    assert.deepStrictEqual(sent, [], 'neither has a window to go to');
    assert.deepStrictEqual(hub.waiting.size, 0, 'nor a waiting mark');
    assert.ok(logs.some((l) => l === 'notify skipped: no session q'));
    line('s', 'ask');
    assert.deepStrictEqual(sent, ['s:ask'], 'a session with windows notifies');
  } finally {
    hub.close();
  }
});

test('notify: a held Claude Stop notifies once when it shows, never when a new turn drops it; prompts and Codex at once', () => {
  const hub = new Hub({ ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: {} }, { sshPath: path.join(__dirname, 'fake-ssh') });
  try {
    hub.readAgents = () => null;
    hub.autoCompact = { enabled: false };
    hub.panes = [{ session: 's', windows: [{ index: 2, name: 'w', claude: true, codex: false, claudePanes: 1, codexPanes: 0, activePane: '%3', paths: ['/x'] }] }];
    let tree = null;
    hub.on('tree', (t) => { tree = t; });
    const sent = [];
    hub.on('notify', (e) => sent.push(`${e.event}:${e.body}`));
    const now = Date.now();
    const read = (status, statusAt, from, kind = 'claude') => {
      hub.agents = new Map([['s\t2', [{ pane: '%3', kind, status, statusAt }]]]);
      hub.agentsFrom = from;
      hub.emitTree();
    };
    const line = (body, event = 'stop', app = 'Claude') => hub.onNotify({ app, session: 's', window: 2, event, pane: '%3', body });
    read('busy', now - 60000, now - 1000);
    line('done');
    assert.deepStrictEqual(sent, [], 'no read since the Stop: the notice waits');
    assert.strictEqual(tree[0].windows[0].done, null, 'and so does the window\'s 작업 종료 mark');
    read('shell', now + 100, now + 1000);
    assert.deepStrictEqual(sent, [], 'a background shell still runs');
    read('idle', now + 1500, now + 2000);
    assert.deepStrictEqual(sent, ['stop:done'], 'idle: sent');
    assert.strictEqual(tree[0].windows[0].done, 'done', 'a Stop is 작업 종료');
    assert.strictEqual(tree[0].windows[0].waiting, null, 'not 응답 대기');
    read('idle', now + 1500, now + 2500);
    assert.deepStrictEqual(sent, ['stop:done'], 'once');

    hub.waiting.clear();
    hub.done.clear();
    hub.awaiting.clear();
    read('busy', now - 60000, now - 1000);
    line('more');
    read('shell', now + 100, now + 1000);
    read('busy', now + 1500, now + 2000); // the shell ended and Claude went on: a new turn
    read('idle', now + 3000, now + 3500);
    assert.deepStrictEqual(sent, ['stop:done'], 'dropped with its entry: never sent');
    assert.strictEqual(tree[0].windows[0].done, null);

    read('shell', now + 100, now + 1000);
    line('권한 확인 필요: Bash', 'prompt');
    assert.deepStrictEqual(sent.slice(1), ['prompt:권한 확인 필요: Bash'], 'a permission notice goes at once');
    hub.awaiting.clear();
    read(null, null, now - 1000);
    line('old');
    assert.deepStrictEqual(sent.slice(2), ['stop:old'], 'no session record: at once, as before');
    hub.awaiting.clear();
    read(null, null, now - 1000, 'codex');
    line('cx', 'stop', 'Codex');
    assert.deepStrictEqual(sent.slice(3), ['stop:cx'], 'Codex: at once');

    // A Claude turn that went on in Codex (#4h): a notice, but no waiting mark, no awaiting entry and no /compact.
    hub.waiting.clear();
    hub.done.clear();
    hub.awaiting.clear();
    hub.autoCompact = { enabled: true, threshold: 1 };
    hub.agentsAt = 123;
    line('Codex에서 이어갑니다', 'handoff', 'Codex');
    assert.deepStrictEqual(sent.slice(4), ['handoff:Codex에서 이어갑니다']);
    assert.strictEqual(hub.awaiting.has('s:2'), false);
    assert.strictEqual(hub.waiting.size + hub.done.size, 0);
    assert.strictEqual(hub.compacting.size, 0);
    assert.strictEqual(hub.agentsAt, 0, 'the new Codex pane is read at once');
  } finally { hub.close(); }
});
