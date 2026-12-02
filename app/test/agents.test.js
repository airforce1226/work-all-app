// lib/agents.js (the login of each tmux window's agent) and its labels in renderer/common.js.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fakeAgent } = require('./fake-agent');
const rmTree = require('./rmtree');
const { execFileSync } = require('child_process');
const agents = require('../lib/agents');
const { agentTitles, paneAgentCard, hintClashes, agentHint } = require('../renderer/common');
const { Hub } = require('../lib/hub');
const { ControlChannel } = require('../lib/control');
const remote = require('../lib/remote');

test('parse keys agents by window, checks every field and drops grouped sessions', () => {
  const out = [
    'WA_AGENT\talpha-web\t1\t%6\tclaude\t.claude-2\tuser@example.com\tshell\t1500',
    'WA_AGENT\talpha-web\t1\t%6\tclaude\t.claude-2\tuser@example.com\tshell\t1500', // a repeat
    'WA_AGENT\talpha-web\t1\t%7\tcodex\t.codex\tAPI key\tbusy\t5',
    'WA_AGENT\talpha-web\t2\t%9\tclaude\t\tunknown\t\t\r',
    'WA_AGENT\talpha-web\t3\t%10\tclaude\t.claude\tnot-an-email\tBusy!\t1',
    'WA_AGENT\talpha-web\t4\t%11\tcodex\t../x\tnone\t\t',
    'WA_AGENT\talpha-web\t6\t%12\tclaude\t.claude\tnone\tidle\t',
    'WA_AGENT\talpha-web__wa0123abcd\t1\t%6\tclaude\t.claude-2\tuser@example.com\t\t',
    "WA_AGENT\ta'b\t1\t%6\tclaude\t.claude\tuser@example.com\t\t",
    'WA_AGENT\talpha-web\tx\t%6\tclaude\t.claude\tuser@example.com\t\t',
    'WA_AGENT\talpha-web\t5\t6\tclaude\t.claude\tuser@example.com\t\t',
    'WA_AGENT\talpha-web\t5\t%6\tgemini\t.gemini\tuser@example.com\t\t',
    'WA_AGENT\talpha-web\t5\t%6\tclaude\t.claude\tuser@example.com', // the fields before status only
    'WA_AGENTS_END',
  ].join('\n');
  const m = agents.parse(out, 10000);
  assert.deepStrictEqual([...m.keys()], ['alpha-web\t1', 'alpha-web\t2', 'alpha-web\t3', 'alpha-web\t4', 'alpha-web\t6']);
  assert.deepStrictEqual(m.get('alpha-web\t1'), [
    { pane: '%6', kind: 'claude', folder: '.claude-2', login: 'user@example.com', status: 'shell', statusAt: 8500 },
    { pane: '%7', kind: 'codex', folder: '.codex', login: 'API key', status: null, statusAt: null },
  ], 'statusAt: the read\'s start less the age; a Codex has no record status');
  assert.deepStrictEqual(m.get('alpha-web\t2'), [{ pane: '%9', kind: 'claude', folder: '', login: 'unknown', status: null, statusAt: null }]);
  assert.strictEqual(m.get('alpha-web\t3')[0].login, 'unknown', 'anything but an e-mail or a label is unknown');
  assert.strictEqual(m.get('alpha-web\t3')[0].status, null, 'a status outside [a-z_] is none');
  assert.deepStrictEqual(m.get('alpha-web\t4')[0], { pane: '%11', kind: 'codex', folder: '', login: 'none', status: null, statusAt: null });
  assert.deepStrictEqual([m.get('alpha-web\t6')[0].status, m.get('alpha-web\t6')[0].statusAt], ['idle', null], 'a status without its age');
  assert.strictEqual(agents.parse('WA_AGENT\talpha-web\t1\t%6\tclaude\t.claude\tuser@example.com\t\t\n'), null, 'no end line: the read did not finish');
  assert.strictEqual(agents.parse(''), null);
  assert.strictEqual(agents.parse('WA_AGENTS_END\n').size, 0);
});

test('errorOf names the exception class the script stopped on; SCRIPT is bounded and exit-safe', () => {
  assert.strictEqual(agents.errorOf('WA_AGENT\tx\nWA_AGENTS_ERR PermissionError\n'), 'PermissionError');
  assert.strictEqual(agents.errorOf('WA_AGENTS_ERR bad class!\n'), null);
  assert.strictEqual(agents.errorOf('WA_AGENTS_END\n'), null);
  assert.strictEqual(agents.parse('WA_AGENTS_ERR TimeoutExpired\n'), null);
  assert.match(agents.SCRIPT, /^\(command -v python3 >\/dev\/null 2>&1 \|\| exit 0\nT=''; command -v timeout >\/dev\/null 2>&1 && T='timeout 8'\n\$T python3 - /);
  assert.match(agents.SCRIPT, /\nWA_PY\n\)\n$/, 'a subshell: an exit in it leaves the control sh alive');
});

test('labels: alike agents once with a count in the tooltip, and a short hint for the row', () => {
  const a = { pane: '%1', kind: 'claude', folder: '.claude-2', login: 'user@example.com' };
  const b = { pane: '%2', kind: 'codex', folder: '.codex', login: 'API key' };
  assert.deepStrictEqual(agentTitles([a]), ['claude · user@example.com (.claude-2)']);
  assert.deepStrictEqual(agentTitles([{ ...a, login: 'none' }]), ['claude · 로그인 안 됨 (.claude-2)']);
  assert.deepStrictEqual(agentTitles([{ ...a, folder: '', login: 'unknown' }]), ['claude · 로그인 알 수 없음 (홈 밖 폴더)']);
  const many = [a, b, { ...a, pane: '%3' }, { ...a, pane: '%4' }, { ...a, pane: '%5', folder: '.claude' }];
  assert.deepStrictEqual(agentTitles(many), ['claude ×3 · user@example.com (.claude-2)', 'codex · API key (.codex)', 'claude · user@example.com (.claude)'],
    'same kind, folder and login once, in the order first seen');
  assert.deepStrictEqual(agentTitles(undefined), []);
  assert.strictEqual(agentHint([a]), 'user');
  assert.strictEqual(agentHint([a, { ...a, pane: '%3' }, b]), 'user, API key', 'one hint per login');
  assert.strictEqual(agentHint([{ ...a, login: 'none' }]), '미로그인');
  assert.strictEqual(agentHint([{ ...a, login: 'unknown' }]), '.claude-2', 'unknown login: the folder');
  assert.strictEqual(agentHint([{ ...a, folder: '', login: 'unknown' }]), '?');
  assert.strictEqual(agentHint([]), '');
  // Two e-mails with the same name part anywhere in the tree: both rows spell the address out.
  const other = { ...a, pane: '%9', login: 'user@example.org' };
  const clashes = hintClashes([a, b, other, { ...a, pane: '%8', login: 'solo@example.com' }]);
  assert.deepStrictEqual([...clashes], ['user']);
  assert.strictEqual(agentHint([a], clashes), 'user@example.com');
  assert.strictEqual(agentHint([other], clashes), 'user@example.org');
  assert.strictEqual(agentHint([{ ...a, login: 'solo@example.com' }], clashes), 'solo');
  assert.deepStrictEqual([...hintClashes([a, { ...a, pane: '%3' }])], [], 'the same e-mail twice is no clash');
});

test('paneAgentCard marks the main server card of the active pane agent, by kind and config folder', () => {
  const reg = [
    { id: 'c1', kind: 'claude', server: 'main', dir: '' },          // ~/.claude
    { id: 'c2', kind: 'claude', server: 'main', dir: '.claude-2' },
    { id: 'x1', kind: 'codex', server: 'main', dir: '' },           // ~/.codex
    { id: 'o2', kind: 'claude', server: 'srv-other', dir: '.claude-3' },
  ];
  const tab = { kind: 'window', session: 'p', window: 1 };
  const ag = (pane, kind, folder) => ({ pane, kind, folder, login: 'user@example.com' });
  const w = (activePane, agents) => ({ index: 1, activePane, agents });
  const two = [ag('%1', 'claude', '.claude'), ag('%2', 'claude', '.claude-2'), ag('%3', 'codex', '.codex')];
  assert.strictEqual(paneAgentCard(tab, w('%1', two), reg, 'main'), 'c1', 'the default folder: a card without dir');
  assert.strictEqual(paneAgentCard(tab, w('%2', two), reg, 'main'), 'c2', 'another pane of the same window: its own agent');
  assert.strictEqual(paneAgentCard(tab, w('%3', two), reg, 'main'), 'x1', 'codex');
  assert.strictEqual(paneAgentCard(tab, w('%4', two), reg, 'main'), null, 'a pane without an agent marks nothing');
  assert.strictEqual(paneAgentCard(tab, w(null, two), reg, 'main'), null, 'no active pane known');
  assert.strictEqual(paneAgentCard(tab, w('%5', [ag('%5', 'claude', '.claude-3')]), reg, 'main'), null, 'only the main server\'s cards');
  assert.strictEqual(paneAgentCard(tab, w('%5', [ag('%5', 'claude', '.claude-9')]), reg, 'main'), null, 'no card for that folder');
  assert.strictEqual(paneAgentCard(tab, w('%5', [ag('%5', 'claude', '')]), reg, 'main'), null, 'a folder outside the home');
  assert.strictEqual(paneAgentCard(tab, w('%5', [ag('%5', 'codex', '.claude-2')]), reg, 'main'), null, 'the kind must match too');
  assert.strictEqual(paneAgentCard({ kind: 'ssh', id: 'x' }, w('%1', two), reg, 'main'), null, 'a saved session tab');
  assert.strictEqual(paneAgentCard(null, w('%1', two), reg, 'main'), null);
  assert.strictEqual(paneAgentCard(tab, undefined, reg, 'main'), null, 'the window is gone');
  assert.strictEqual(paneAgentCard(tab, w('%1', undefined), reg, 'main'), null);
  assert.strictEqual(paneAgentCard(tab, w('%1', two), undefined, 'main'), null);
});

// Hub.readAgents over a stand-in control channel: what one read, a failed one and a changed window do.
test('Hub keeps the last logins on a failed read, drops them after three, and reads at once when a window changes', async (t) => {
  const hub = new Hub({ name: 't', ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: { work: '' } }, { sshPath: '/bin/false' });
  t.after(() => hub.close());
  const ok = 'WA_AGENT\tp\t1\t%1\tclaude\t.claude\tuser@example.com\t\t\nWA_AGENTS_END\n';
  let answer = ok;
  let runs = 0;
  hub.control = { run: async () => { runs++; if (answer instanceof Error) throw answer; return { out: answer }; }, close() {} };
  const logs = [];
  hub.on('log', (l) => logs.push(l));
  const win = (flags) => [{ session: 'p', windows: [{ index: 1, name: 'w', claude: false, codex: false, claudePanes: 0, codexPanes: 0, activePane: '%1', paths: [], ...flags }] }];
  const agentsOf = () => hub.agents.get('p\t1');
  let tree = [];
  hub.on('tree', (x) => { tree = x; });
  hub.panes = win({ claude: true, claudePanes: 1 });
  await hub.readAgents();
  assert.strictEqual(agentsOf()[0].login, 'user@example.com');
  assert.deepStrictEqual([tree[0].windows[0].activePane, tree[0].windows[0].agents[0].pane], ['%1', '%1'], 'the tree has the active pane and its agent');
  assert.strictEqual(hub.readAgents(), null, 'nothing changed within AGENTS_MS: no read');
  assert.strictEqual(runs, 1);
  hub.readAgentsSoon(); // after an account switch
  await hub.readAgents();
  assert.strictEqual(runs, 2, 'read at the next probe');

  hub.agentsAt = 0; // AGENTS_MS has passed
  answer = 'WA_AGENTS_ERR PermissionError\n';
  await hub.readAgents();
  assert.strictEqual(agentsOf()[0].login, 'user@example.com', 'one failed read keeps what was shown');
  assert.deepStrictEqual(logs, ['agent logins not read: the script stopped on PermissionError']);
  hub.agentsAt = 0;
  answer = 'half a line';
  await hub.readAgents();
  assert.ok(agentsOf(), 'two in a row still keep it');
  hub.agentsAt = 0;
  answer = new Error('ssh exited (255)');
  await hub.readAgents();
  assert.strictEqual(agentsOf(), undefined, 'the third in a row clears it');
  assert.strictEqual(logs.length, 1, 'logged once per run of failures');

  answer = ok;
  hub.agentsAt = 0;
  await hub.readAgents();
  assert.ok(agentsOf());
  const before = runs;
  hub.panes = win({ claude: true, claudePanes: 2 }); // a second claude pane: read now, not in 15 s
  await hub.readAgents();
  assert.strictEqual(runs, before + 1);
  hub.panes = win({ claude: true, claudePanes: 1 }); // one of the two closed: ×2 must go now
  await hub.readAgents();
  assert.strictEqual(runs, before + 2);
  hub.panes = win({ claude: true, codex: true, claudePanes: 1, codexPanes: 1 }); // a codex too
  await hub.readAgents();
  assert.strictEqual(runs, before + 3);

  // The window's claude ends: its login goes with the next probe, before any read.
  hub.agentsBusy = true; // a read in flight: no new one starts
  hub.panes = win({ codex: true, codexPanes: 1 });
  assert.strictEqual(hub.readAgents(), null);
  assert.deepStrictEqual(agentsOf(), []);
  // A Codex through node never sets the flag: its login stays until a read says otherwise.
  hub.agentsBusy = false;
  answer = 'WA_AGENT\tp\t1\t%1\tcodex\t.codex\tAPI key\t\t\nWA_AGENTS_END\n';
  hub.panes = win({});
  await hub.readAgents();
  hub.panes = win({});
  hub.readAgents();
  assert.strictEqual(agentsOf()[0].kind, 'codex');
  // The window is gone from the probe: its cached logins and flags go too.
  hub.agentsBusy = true;
  hub.panes = [{ session: 'p', windows: [] }];
  hub.readAgents();
  assert.strictEqual(hub.agents.has('p\t1'), false);
  assert.strictEqual(hub.agentsSeen.has('p\t1'), false);
  hub.agentsBusy = false;
});

function until(fn, ms = 8000) {
  return new Promise((resolve, reject) => {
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
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

// End to end: a private tmux server (fake-ssh pins every tmux call to a socket in the test home) whose panes
// run stand-in agents with their config folders, and the login files those folders hold.
test('SCRIPT finds the agent of each pane, its config folder and that folder\'s login', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-agents-'));
  const env = { ...process.env, HOME: home, TMUX_TMPDIR: path.join(home, 'tmux') };
  for (const k of ['TMUX', 'TMUX_PANE', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) delete env[k];
  // The socket fake-ssh pins; -S keeps every command here off the user's own tmux server.
  const sock = path.join(home, 'tmux', `tmux-${process.getuid()}`, 'default');
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
  const tmux = (...args) => execFileSync('tmux', ['-S', sock, '-f', '/dev/null', ...args], { env, stdio: 'ignore' });
  // One hook, server first: after hooks run in the order registered, and removing home first took the
  // socket with it, so kill-server found nothing and the server (with its tail -f panes) lived on.
  t.after(() => {
    try { tmux('kill-server'); } catch { /* already gone */ }
    rmTree(home);
  });

  const fake = path.join(home, 'fake');
  fs.mkdirSync(fake);
  for (const k of ['claude', 'codex']) fakeAgent(path.join(fake, k)); // argv0 claude / codex
  // Codex through node (node .../codex.js) with an API key login.
  fs.mkdirSync(path.join(home, 'lib'));
  fs.writeFileSync(path.join(home, 'lib', 'codex.js'), 'setTimeout(() => {}, 60000);\n');
  fs.mkdirSync(path.join(home, '.codex-k'));
  fs.writeFileSync(path.join(home, '.codex-k', 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-secret-key' }));
  // CLAUDE_CONFIG_DIR set to ~/.claude itself: Claude Code reads ~/.claude/.claude.json then.
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'folder@example.com' } }));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'Default@Example.com' } }));
  fs.mkdirSync(path.join(home, '.claude-2'));
  fs.writeFileSync(path.join(home, '.claude-2', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'second@example.com' } }));
  fs.mkdirSync(path.join(home, '.claude-3')); // no login file: not logged in
  fs.mkdirSync(path.join(home, '.codex-x'));
  fs.writeFileSync(path.join(home, '.codex-x', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt',
    tokens: { id_token: `${b64({ alg: 'none' })}.${b64({ 'https://api.openai.com/profile': { email: 'codex@example.com' } })}.sig`, access_token: 'secret-token' } }));
  fs.mkdirSync(path.join(home, 'elsewhere', '.claude-9'), { recursive: true });
  fs.writeFileSync(path.join(home, 'elsewhere', '.claude-9', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'outside@example.com' } }));

  const pane = (cmd) => `bash --noprofile --norc -c 'cd ${home}; ${cmd}; sleep 60'`;
  tmux('new-session', '-d', '-s', 'proj', '-x', '100', '-y', '30', pane(`${fake}/claude 60`));
  tmux('new-window', '-d', '-t', 'proj:1', pane(`CLAUDE_CONFIG_DIR=${home}/.claude-2/ ${fake}/claude 60`));
  tmux('split-window', '-d', '-t', 'proj:1', pane(`CODEX_HOME=${home}/.codex-x ${fake}/codex 60`));
  tmux('new-window', '-d', '-t', 'proj:2', pane('sleep 60')); // a shell's own command: no agent
  tmux('new-window', '-d', '-t', 'proj:3', pane(`${fake}/claude auth -f`)); // claude auth: not a session
  tmux('new-window', '-d', '-t', 'proj:4', pane(`CLAUDE_CONFIG_DIR=${home}/elsewhere/.claude-9 ${fake}/claude 60`));
  tmux('new-window', '-d', '-t', 'proj:5', pane(`CLAUDE_CONFIG_DIR=${home}/.claude-3 ${fake}/claude 60`));
  tmux('new-window', '-d', '-t', 'proj:6', pane(`CODEX_HOME=${home}/.codex-k ${process.execPath} ${home}/lib/codex.js`));
  tmux('new-window', '-d', '-t', 'proj:7', pane(`${fake}/codex login -f`)); // codex login: not a session
  tmux('new-window', '-d', '-t', 'proj:8', pane(`${fake}/codex app-server -f`)); // Codex's daemon: neither
  tmux('new-window', '-d', '-t', 'proj:9', pane(`CLAUDE_CONFIG_DIR=${home}/.claude ${fake}/claude 60`));
  tmux('new-session', '-d', '-t', 'proj', '-s', 'proj__wa0123abcd'); // another cell's group: left out

  process.env.WA_TEST_HOME = home;
  const ch = new ControlChannel(path.join(__dirname, 'fake-ssh'), remote.sshArgs({ ssh: { host: 'localhost', user: 'tester' } }, { tty: false }));
  t.after(() => ch.close());
  let raw = '';
  const m = await until(async () => {
    raw = (await ch.run(agents.SCRIPT, 20000)).out;
    const x = agents.parse(raw);
    return x && ['proj\t0', 'proj\t1', 'proj\t4', 'proj\t5', 'proj\t6', 'proj\t9'].every((k) => x.has(k)) && x.get('proj\t1').length === 2 ? x : null;
  });
  const strip = (list) => list.map(({ kind, folder, login }) => ({ kind, folder, login }));
  assert.deepStrictEqual(strip(m.get('proj\t0')), [{ kind: 'claude', folder: '.claude', login: 'default@example.com' }], 'no CLAUDE_CONFIG_DIR: ~/.claude.json');
  assert.deepStrictEqual(strip(m.get('proj\t9')), [{ kind: 'claude', folder: '.claude', login: 'folder@example.com' }], 'CLAUDE_CONFIG_DIR=~/.claude: its own .claude.json');
  assert.deepStrictEqual(strip(m.get('proj\t6')), [{ kind: 'codex', folder: '.codex-k', login: 'API key' }], 'node .../codex.js, an API key login');
  assert.strictEqual(m.has('proj\t7'), false, 'codex login is not an agent session');
  assert.strictEqual(m.has('proj\t8'), false, 'nor is codex app-server');
  assert.deepStrictEqual(strip(m.get('proj\t1')).sort((a, b) => a.kind.localeCompare(b.kind)), [
    { kind: 'claude', folder: '.claude-2', login: 'second@example.com' },
    { kind: 'codex', folder: '.codex-x', login: 'codex@example.com' },
  ]);
  assert.notStrictEqual(m.get('proj\t1')[0].pane, m.get('proj\t1')[1].pane, 'one entry per pane');
  assert.strictEqual(m.has('proj\t2'), false, 'no agent in a plain shell');
  assert.strictEqual(m.has('proj\t3'), false, 'claude auth is not an agent session');
  assert.deepStrictEqual(strip(m.get('proj\t4')), [{ kind: 'claude', folder: '', login: 'unknown' }], 'a folder outside the home is not read');
  assert.deepStrictEqual(strip(m.get('proj\t5')), [{ kind: 'claude', folder: '.claude-3', login: 'none' }]);
  assert.ok(![...m.keys()].some((k) => k.startsWith('proj__wa')));
  assert.doesNotMatch(raw, /secret-token|sk-secret|outside@example\.com/, 'no token and nothing from outside the home');
  assert.ok([...m.values()].flat().every((x) => x.status === null && x.statusAt === null), 'no session record: no status');
  // A Claude's session record, <its config folder>/sessions/<pid>.json, gives its status and since when.
  const agentPid = (target) => {
    const shell = execFileSync('tmux', ['-S', sock, 'display', '-p', '-t', target, '#{pane_pid}'], { env, encoding: 'utf8' }).trim();
    return Number(fs.readFileSync(`/proc/${shell}/task/${shell}/children`, 'utf8').trim().split(/\s+/)[0]);
  };
  const record = (folder, target, rec) => {
    fs.mkdirSync(path.join(home, folder, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(home, folder, 'sessions', `${agentPid(target)}.json`), JSON.stringify(rec));
  };
  record('.claude', 'proj:0', { pid: 1, status: 'shell', statusUpdatedAt: Date.now() - 60000 });
  record('.claude-2', 'proj:1.0', { pid: 1, status: 'idle' });
  record('.claude-3', 'proj:5', { pid: 1, status: 'Busy now' });
  const before = Date.now();
  const ms = agents.parse((await ch.run(agents.SCRIPT, 20000)).out, before);
  const s0 = ms.get('proj\t0')[0];
  assert.strictEqual(s0.status, 'shell');
  assert.ok(s0.statusAt <= before - 60000 && s0.statusAt > before - 70000, `statusAt ${before - s0.statusAt} ms ago`);
  assert.deepStrictEqual(ms.get('proj\t1').map((x) => [x.kind, x.status, x.statusAt]).sort(), [['claude', 'idle', null], ['codex', null, null]]);
  assert.strictEqual(ms.get('proj\t5')[0].status, null, 'a status that is no word is none');
  assert.strictEqual(ms.get('proj\t9')[0].status, null, 'the same folder, another pid: no record');
  // Without ~/.claude/.claude.json, an explicit ~/.claude falls back to ~/.claude.json.
  fs.rmSync(path.join(home, '.claude', '.claude.json'));
  const m2 = agents.parse((await ch.run(agents.SCRIPT, 20000)).out);
  assert.strictEqual(m2.get('proj\t9')[0].login, 'default@example.com');
});
