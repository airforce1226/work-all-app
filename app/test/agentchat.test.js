'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const rmTree = require('./rmtree');
const ac = require('../lib/agentchat');
const { readCommands } = require('../lib/agent-commands');
const remote = require('../lib/remote');

// Lines as claude 2.1 prints them with -p --output-format stream-json --verbose (trimmed to what matters).
const CLAUDE_LINES = [
  { type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup', session_id: '7e6b9375-f0af-4825-aba3-6dc80ac1d02b' },
  { type: 'system', subtype: 'init', cwd: '/home/u/project/p', session_id: '7e6b9375-f0af-4825-aba3-6dc80ac1d02b', tools: ['Bash'] },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo hi', description: 'Print hi' } }] }, parent_tool_use_id: null },
  { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } },
  { type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: 'hi', is_error: false }] }, parent_tool_use_id: null },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, parent_tool_use_id: null },
  { type: 'result', subtype: 'success', is_error: false, duration_ms: 5060, num_turns: 2, result: 'done', session_id: '7e6b9375-f0af-4825-aba3-6dc80ac1d02b', total_cost_usd: 0.289 },
];

// Lines as codex-cli 0.167 prints them with exec --json.
const CODEX_LINES = [
  { type: 'thread.started', thread_id: '01a217b9-b6a1-73d2-81d9-44b4323f6d48' },
  { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'I’ll run the command.\n' } },
  { type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: "/bin/bash -lc 'echo hi'", aggregated_output: '', exit_code: null, status: 'in_progress' } },
  { type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: "/bin/bash -lc 'echo hi'", aggregated_output: 'hi\n', exit_code: 0, status: 'completed' } },
  { type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: 'done' } },
  { type: 'turn.completed', usage: { input_tokens: 31777, output_tokens: 51 } },
];

test('claude stream-json lines become display events', () => {
  const ev = CLAUDE_LINES.flatMap(ac.claudeEvents);
  assert.deepStrictEqual(ev, [
    { type: 'session', id: '7e6b9375-f0af-4825-aba3-6dc80ac1d02b' },
    { type: 'tool', id: 'toolu_1', name: 'Bash', summary: 'echo hi', detail: '{\n  "command": "echo hi",\n  "description": "Print hi"\n}' },
    { type: 'tool-result', id: 'toolu_1', text: 'hi', error: false },
    { type: 'text', text: 'done' },
    { type: 'session', id: '7e6b9375-f0af-4825-aba3-6dc80ac1d02b' },
    { type: 'done', ok: true, ms: 5060, cost: 0.289, turns: 2 },
  ]);
});

test('a failed claude result is an error, a subagent step is not shown, big output is cut', () => {
  assert.deepStrictEqual(ac.claudeEvents({ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login', duration_ms: 10 }), [
    { type: 'error', text: 'Invalid API key · Please run /login' },
    { type: 'done', ok: false, ms: 10, cost: null, turns: null },
  ]);
  assert.strictEqual(ac.claudeEvents({ type: 'result', subtype: 'error_max_turns' })[0].type, 'error');
  assert.deepStrictEqual(ac.claudeEvents({ type: 'assistant', parent_tool_use_id: 'toolu_x', message: { content: [{ type: 'text', text: 'inner' }] } }), []);
  const big = ac.claudeEvents({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'x'.repeat(9000) }], is_error: true }] } })[0];
  assert.ok(big.text.length < 4100 && /5000자 더/.test(big.text) && big.error === true);
  assert.deepStrictEqual(ac.claudeEvents({ type: 'system', subtype: 'init', session_id: '$(rm -rf ~)' }), [], 'an id that is not one is dropped');
  assert.deepStrictEqual(ac.claudeEvents(null), []);
});

test('codex exec --json lines become display events', () => {
  const ev = CODEX_LINES.flatMap(ac.codexEvents);
  assert.deepStrictEqual(ev, [
    { type: 'session', id: '01a217b9-b6a1-73d2-81d9-44b4323f6d48' },
    { type: 'text', text: 'I’ll run the command.\n' },
    { type: 'tool', id: 'item_1', name: 'Shell', summary: "/bin/bash -lc 'echo hi'", detail: "/bin/bash -lc 'echo hi'" },
    { type: 'tool-result', id: 'item_1', text: 'hi\n', error: false },
    { type: 'text', text: 'done' },
    { type: 'done', ok: true, ms: null, cost: null, turns: null },
  ]);
  assert.deepStrictEqual(ac.codexEvents({ type: 'turn.failed', error: { message: 'usage limit' } })[0], { type: 'error', text: 'usage limit' });
  assert.strictEqual(ac.codexEvents({ type: 'item.completed', item: { id: 'i', type: 'command_execution', aggregated_output: 'no', exit_code: 2 } })[0].error, true);
  assert.deepStrictEqual(ac.codexEvents({ type: 'item.completed', item: { type: 'reasoning', text: 'hmm' } }), []);
});

test('tool summaries name what the call works on', () => {
  assert.strictEqual(ac.toolSummary('Read', { file_path: '/a/b.js' }), '/a/b.js');
  assert.strictEqual(ac.toolSummary('Grep', { pattern: 'foo', path: 'src' }), 'src');
  assert.strictEqual(ac.toolSummary('TodoWrite', { todos: [{}, {}] }), '할 일 2개');
  assert.strictEqual(ac.toolSummary('Bash', { command: 'a\n  b' }), 'a b');
  assert.ok(ac.toolSummary('Bash', { command: 'x'.repeat(300) }).length <= 120);
});

test('completed Codex MCP calls show their results and failures in the chat', () => {
  const call = { id: 'item_3', type: 'mcp_tool_call', server: 'tracker', tool: 'lookup', arguments: { id: '123' } };
  const finish = (extra) => ac.codexEvents({ type: 'item.completed', item: { ...call, ...extra } });
  assert.deepStrictEqual(finish({ status: 'completed', result: { content: [{ type: 'text', text: 'Found' }] } }), [
    { type: 'tool', id: 'item_3', name: 'tracker.lookup', summary: '123', detail: '{\n  "id": "123"\n}' },
    { type: 'tool-result', id: 'item_3', text: 'Found', error: false },
  ]);
  assert.deepStrictEqual(finish({ status: 'failed', error: { message: 'Unavailable' } })[1],
    { type: 'tool-result', id: 'item_3', text: 'Unavailable', error: true });
});

test('lines: only the new chunk is searched, a long line is kept in pieces, an oversized one dropped', () => {
  const sp = new ac.LineSplitter();
  assert.deepStrictEqual(sp.push('a'), []);
  assert.deepStrictEqual(sp.push('b\nc'), ['ab']);
  assert.deepStrictEqual(sp.push('\n\n'), ['c', '']);
  assert.deepStrictEqual(sp.end(), []);
  sp.push('tail');
  assert.deepStrictEqual(sp.end(), ['tail']);
  const big = 'x'.repeat(1024 * 1024);
  for (let i = 0; i <= ac.MAX_LINE / big.length; i++) assert.deepStrictEqual(sp.push(big), []);
  assert.deepStrictEqual(sp.push('y\nnext\n'), ['next'], 'the oversized line goes, the next one comes');
  // Many chunks of one long line stay linear: 4000 pushes of 4 KB take well under a second.
  const t0 = Date.now();
  const chunk = 'z'.repeat(4096);
  for (let i = 0; i < 4000; i++) sp.push(chunk);
  assert.strictEqual(sp.push('\n')[0].length, 4096 * 4000);
  assert.ok(Date.now() - t0 < 2000);
});

test('parseLines: the wrapper errors count only before the agent printed JSON', () => {
  const st = { json: false };
  assert.match(ac.parseLines('codex', ['WA_ERR=nobin'], st)[0].text, /codex 명령을 찾지 못했습니다/);
  assert.match(ac.parseLines('claude', ['WA_ERR=nodir\r'], { json: false })[0].text, /프로젝트 폴더/);
  assert.match(ac.parseLines('claude', ['WA_ERR=nosetsid'], { json: false })[0].text, /setsid/);
  const st2 = { json: false };
  assert.deepStrictEqual(ac.parseLines('claude', [JSON.stringify(CLAUDE_LINES[1]), 'WA_ERR=nodir', 'noise'], st2), [{ type: 'session', id: '7e6b9375-f0af-4825-aba3-6dc80ac1d02b' }]);
  assert.strictEqual(st2.json, true);
});

test('commands: the agent line, the session id and the folder are checked; nothing of the prompt is in them', () => {
  assert.strictEqual(ac.agentCommand('claude'), 'claude -p --output-format stream-json --verbose --dangerously-skip-permissions');
  assert.strictEqual(ac.agentCommand('claude', '7e6b9375-f0af-4825-aba3-6dc80ac1d02b'),
    'claude -p --output-format stream-json --verbose --dangerously-skip-permissions --resume 7e6b9375-f0af-4825-aba3-6dc80ac1d02b');
  assert.strictEqual(ac.agentCommand('codex'), 'codex exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox -');
  assert.strictEqual(ac.agentCommand('codex', '01a217b9-b6a1-73d2-81d9-44b4323f6d48'),
    'codex exec resume --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox 01a217b9-b6a1-73d2-81d9-44b4323f6d48 -');
  assert.throws(() => ac.agentCommand('bash'), /unknown agent/);
  assert.throws(() => ac.agentCommand('claude', 'x; rm -rf ~'), /bad session id/);
  assert.throws(() => ac.runCommand("/home/u/project/a'b", 'claude'), /safe set/);
  assert.throws(() => ac.runCommand('project/a', 'claude'), /safe set/);
  assert.throws(() => ac.checkPrompt('  \n '), /보낼 내용/);
  assert.throws(() => ac.checkPrompt('x'.repeat(ac.MAX_PROMPT + 1)), /자까지/);
  assert.deepStrictEqual(ac.promptFrame('한글'), Buffer.from('6\n한글'), 'the length is in bytes');
  execFileSync('sh', ['-n', '-c', ac.runCommand('/home/u/project/p', 'claude', '7e6b9375-f0af-4825-aba3-6dc80ac1d02b')]);
  assert.strictEqual(ac.connectionId({ ssh: { user: 'u', host: 'h' } }), 'u@h:22');
  assert.strictEqual(ac.connectionId({ kind: 'local', wsl: { distro: 'work-all', user: 'leejh' } }), 'leejh@local');
});

test('conversations: one file per connection and project, checked, capped in size and count', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-agentchat-conv-'));
  t.after(() => rmTree(dir));
  assert.strictEqual(ac.readConv(dir, 'u@h:22', 'p'), null);
  ac.writeConv(dir, 'u@h:22', 'p', { agent: 'codex', claude: { session: '7e6b9375-f0af-4825-aba3-6dc80ac1d02b', items: [{ k: 'user', text: 'hi' }, null] }, codex: { session: 'x; rm' } });
  assert.deepStrictEqual(ac.readConv(dir, 'u@h:22', 'p'), { agent: 'codex', claude: { session: '7e6b9375-f0af-4825-aba3-6dc80ac1d02b', items: [{ k: 'user', text: 'hi' }] }, codex: { session: null, items: [] } });
  assert.strictEqual(ac.readConv(dir, 'other@h:22', 'p'), null, 'another account (or server) has its own');
  assert.strictEqual(ac.readConv(dir, 'u@h:22', 'q'), null);
  // Korean text: three bytes a character in the file, the cap is in bytes.
  const big = { claude: { items: Array.from({ length: 400 }, (_, i) => ({ k: 'text', text: String(i).padEnd(2000, '가') })) } };
  ac.writeConv(dir, 'u@h:22', 'big', big);
  const back = ac.readConv(dir, 'u@h:22', 'big');
  assert.ok(fs.statSync(ac.convFile(dir, 'u@h:22', 'big')).size <= ac.MAX_CONV_BYTES + 200);
  assert.ok(back.claude.items.length < 400 && back.claude.items.at(-1).text.startsWith('399'), 'the newest stay');
  for (let i = 0; i < ac.MAX_CONV_FILES + 5; i++) ac.writeConv(dir, 'u@h:22', 'n' + i, {});
  assert.strictEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length, ac.MAX_CONV_FILES);
  assert.ok(fs.existsSync(ac.convFile(dir, 'u@h:22', 'n' + (ac.MAX_CONV_FILES + 4))));
});

// A test server home with a fake agent on the server's PATH (the user install the wrapper puts first).
function serverHome(t, claudeScript) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-agentchat-'));
  t.after(() => rmTree(home));
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(home, 'project', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude'), claudeScript);
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  return home;
}

test('command discovery uses the project, qualifies Claude MCP prompts, and omits MCP config', async (t) => {
  const home = serverHome(t, `#!/usr/bin/env python3
import json, os, sys
for line in sys.stdin:
    request = json.loads(line)
    key = request['request_id']
    if request['request']['subtype'] == 'initialize':
        payload = dict(commands=[dict(name='secure', description=os.path.basename(os.getcwd()), argumentHint='[action]'),
            dict(name='fixture:lookup (MCP)'), dict(name='model', builtin=True)], account=dict(secret='hidden'))
    else:
        payload = dict(mcpServers=[dict(name='fixture', status='connected', config=dict(token='hidden'), tools=[dict(name='lookup')])])
    print(json.dumps(dict(type='control_response', response=dict(request_id=key, response=payload))), flush=True)
`);
  const dir = path.join(home, 'project', 'p1');
  const launch = { file: 'env', args: [`HOME=${home}`, 'PATH=/usr/bin:/bin', 'sh', '-c'] };
  assert.deepStrictEqual(await readCommands(launch, dir, 'claude'), {
    commands: [
      { name: '/secure', description: 'p1', hint: '[action]', mcp: false },
      { name: '/mcp__fixture__lookup', description: '', hint: '', mcp: true },
    ],
    servers: [{ name: 'fixture', status: 'connected', tools: [{ name: 'lookup', description: '' }] }],
  });
  await assert.rejects(readCommands(launch, dir, 'bash'), /unknown agent/);
});

function newRuns(home, ssh) {
  fs.mkdirSync(path.join(home, 'tmp'), { recursive: true });
  // PATH: not the real agents of this PC. TMPDIR: the prompt files land where the test can look.
  const env = { ...process.env, WA_TEST_HOME: home, PATH: '/usr/bin:/bin', TMPDIR: path.join(home, 'tmp') };
  const profile = { ssh: { host: 'localhost', user: 'tester' } };
  // pipe-ssh is node: run by this node, the server PATH has none.
  const run = (cmd, args, o) => (ssh === 'pipe-ssh' ? spawn(process.execPath, [cmd, ...args], { ...o, env }) : spawn(cmd, args, { ...o, env }));
  return new ac.AgentRuns({ spawn: run, sshPath: path.join(__dirname, ssh), sshArgs: () => remote.sshArgs(profile, { tty: false }) });
}
const ended = (runs, key) => new Promise((resolve) => {
  const got = [];
  const onEv = (k, ev) => { if (k === key) got.push(...ev); };
  runs.on('events', onEv);
  runs.once('end', (k, info) => { runs.off('events', onEv); resolve({ got, info }); });
});
const waitFor = async (fn, ms = 5000) => { for (let i = 0; i < ms / 50 && !fn(); i++) await new Promise((r) => setTimeout(r, 50)); return fn(); };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// The real chain over the test ssh: a fake claude prints recorded lines, reads the prompt from stdin and
// keeps its arguments; a second run continues with --resume.
test('AgentRuns runs the agent in the folder, prompt on stdin, and streams the events', async (t) => {
  const home = serverHome(t, '#!/bin/sh\nprintf "%s\\n" "$*" > "$HOME/args"\npwd > "$HOME/cwd"\ncat > "$HOME/stdin"\ncat "$HOME/lines.jsonl"\n');
  fs.writeFileSync(path.join(home, 'lines.jsonl'), CLAUDE_LINES.map((o) => JSON.stringify(o)).join('\n') + '\n');
  const proj = path.join(home, 'project', 'p1');
  const runs = newRuns(home, 'fake-ssh');
  const tricky = "it's \"quoted\"\n$(touch pwned) `x` 한글\n";
  let done = ended(runs, 'p1');
  runs.start('p1', proj, 'claude', null, tricky);
  assert.throws(() => runs.start('p1', proj, 'claude', null, 'again'), /진행 중/);
  let r = await done;
  assert.strictEqual(r.info.code, 0);
  assert.deepStrictEqual([r.info.started, r.info.gone], [true, false]);
  assert.deepStrictEqual(r.got.map((e) => e.type), ['session', 'tool', 'tool-result', 'text', 'session', 'done']);
  assert.strictEqual(fs.readFileSync(path.join(home, 'stdin'), 'utf8'), tricky.trim(), 'the prompt arrives exactly, and its stdin ends there');
  assert.strictEqual(fs.readFileSync(path.join(home, 'cwd'), 'utf8').trim(), fs.realpathSync(proj));
  assert.strictEqual(fs.readFileSync(path.join(home, 'args'), 'utf8').trim(), '-p --output-format stream-json --verbose --dangerously-skip-permissions');
  assert.ok(!fs.existsSync(path.join(proj, 'pwned')) && !fs.existsSync(path.join(home, 'pwned')), 'nothing of the prompt ran');
  assert.deepStrictEqual(runs.running(), []);
  assert.deepStrictEqual(fs.readdirSync(path.join(home, 'tmp')), [], 'the prompt file is gone');

  done = ended(runs, 'p1');
  runs.start('p1', proj, 'claude', '7e6b9375-f0af-4825-aba3-6dc80ac1d02b', 'next');
  r = await done;
  assert.match(fs.readFileSync(path.join(home, 'args'), 'utf8'), /--resume 7e6b9375-f0af-4825-aba3-6dc80ac1d02b$/m);

  // A folder that is not there, an agent that is not installed: Korean errors, no hang.
  done = ended(runs, 'gone');
  runs.start('gone', path.join(home, 'project', 'nope'), 'claude', null, 'hi');
  r = await done;
  assert.match(r.got.map((e) => e.text).join('\n'), /프로젝트 폴더가 서버에 없습니다/);
  done = ended(runs, 'cx');
  runs.start('cx', proj, 'codex', null, 'hi');
  r = await done;
  assert.match(r.got.map((e) => e.text).join('\n'), /codex 명령을 찾지 못했습니다/);
  assert.deepStrictEqual([r.info.started, r.info.gone], [false, false], 'a WA_ERR is not the agent saying anything');
});

// A Claude in a long Bash call: the sleep is its child, like a tool's process.
const SLOW = '#!/bin/sh\ncat >/dev/null\necho \'{"type":"system","subtype":"init","session_id":"7e6b9375-f0af-4825-aba3-6dc80ac1d02b"}\'\n' +
  'sleep 300 & echo $! > "$HOME/tool.pid"\necho $$ > "$HOME/agent.pid"\nwait\n';

for (const [name, ssh, how] of [
  ['중지 (stdin closed)', 'fake-ssh', 'stop'],
  ['중지 before the agent started', 'fake-ssh', 'stop-early'],
  ['the PC\'s ssh killed (quit, crash, network)', 'pipe-ssh', 'kill'],
]) {
  test(`the run ends on the server with its tools: ${name}`, async (t) => {
    const home = serverHome(t, SLOW);
    const runs = newRuns(home, ssh);
    const got = [];
    runs.on('events', (_k, ev) => got.push(...ev));
    const done = ended(runs, 'p1');
    runs.start('p1', path.join(home, 'project', 'p1'), 'claude', null, 'work');
    const proc = runs.runs.get('p1').proc;
    if (how === 'stop-early') { assert.ok(runs.stop('p1')); } else {
      assert.ok(await waitFor(() => fs.existsSync(path.join(home, 'agent.pid')) && fs.readFileSync(path.join(home, 'agent.pid'), 'utf8').trim()));
      assert.ok(await waitFor(() => got.some((e) => e.type === 'session')));
    }
    const pids = () => ['tool.pid', 'agent.pid'].map((f) => path.join(home, f)).filter((f) => fs.existsSync(f)).map((f) => Number(fs.readFileSync(f, 'utf8')) || 0).filter(Boolean);
    t.after(() => { for (const pid of pids()) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } });
    if (how === 'stop') assert.ok(runs.stop('p1'));
    if (how === 'kill') proc.kill('SIGKILL');
    const r = await done;
    if (how !== 'kill') { assert.strictEqual(r.info.stopped, true); assert.ok(got.some((e) => e.type === 'error' && e.text === '중지했습니다')); }
    await new Promise((res) => setTimeout(res, 300)); // an agent that had not started yet would have by now
    assert.ok(await waitFor(() => pids().every((pid) => !alive(pid))), 'no agent or tool process of the run is left');
    assert.strictEqual(runs.stop('p1'), false);
  });
}

test('a stop right at the start leaves no prompt file, however early it comes', async (t) => {
  const home = serverHome(t, '#!/bin/sh\ncat >/dev/null\nsleep 300\n');
  const runs = newRuns(home, 'fake-ssh');
  for (let i = 0; i < 30; i++) {
    const done = ended(runs, 'p1');
    runs.start('p1', path.join(home, 'project', 'p1'), 'claude', null, 'secret prompt ' + i);
    if (i % 3) await new Promise((r) => setTimeout(r, i % 20)); // stops at different moments of the start
    runs.stop('p1');
    await done;
  }
  await new Promise((r) => setTimeout(r, 300));
  assert.deepStrictEqual(fs.readdirSync(path.join(home, 'tmp')), []);
});

test('an agent that ends by itself takes the tools it left in the background along', async (t) => {
  const home = serverHome(t, '#!/bin/sh\ncat >/dev/null\nsleep 300 >/dev/null 2>&1 & echo $! > "$HOME/tool.pid"\n' +
    'echo \'{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"result":"ok"}\'\n');
  const runs = newRuns(home, 'fake-ssh');
  const done = ended(runs, 'p1');
  runs.start('p1', path.join(home, 'project', 'p1'), 'claude', null, 'go');
  const r = await done;
  assert.strictEqual(r.info.code, 0);
  const pid = Number(fs.readFileSync(path.join(home, 'tool.pid'), 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } });
  assert.ok(await waitFor(() => !alive(pid)), 'the background tool is gone');
});

// The messages of claude 2.1.332 and codex-cli 0.167 resuming an id they do not have (seen with empty
// CLAUDE_CONFIG_DIR / CODEX_HOME).
test('only the agent saying the conversation is not there marks it gone', async (t) => {
  const sid = '7e6b9375-f0af-4825-aba3-000000000000';
  const home = serverHome(t, '#!/bin/sh\ncat >/dev/null\n' +
    `echo '{"type":"result","subtype":"error_during_execution","duration_ms":0,"is_error":true,"num_turns":0,"session_id":"${sid}","total_cost_usd":0,"errors":["No conversation found with session ID: ${sid}"]}'\n` +
    `echo "No conversation found with session ID: ${sid}" >&2\nexit 1\n`);
  fs.writeFileSync(path.join(home, '.local', 'bin', 'codex'), '#!/bin/sh\ncat >/dev/null\n' +
    'echo "Error: thread/resume: thread/resume failed: no rollout found for thread id 01a217b9-b6a1-73d2-81d9-000000000000 (code -32600)" >&2\nexit 1\n');
  fs.chmodSync(path.join(home, '.local', 'bin', 'codex'), 0o755);
  const runs = newRuns(home, 'fake-ssh');
  const proj = path.join(home, 'project', 'p1');
  const one = async (agent, id, dir = proj) => { const d = ended(runs, 'p1'); runs.start('p1', dir, agent, id, 'hi'); return d; };
  let r = await one('claude', sid);
  assert.deepStrictEqual([r.info.started, r.info.gone], [true, true]);
  assert.ok(!r.got.some((e) => e.type === 'gone'), 'not a display event');
  assert.match(r.got.find((e) => e.type === 'error').text, /No conversation found/);
  r = await one('codex', '01a217b9-b6a1-73d2-81d9-000000000000');
  assert.deepStrictEqual([r.info.started, r.info.gone], [true, true]);
  r = await one('codex', null);
  assert.strictEqual(r.info.gone, false, 'a new conversation has nothing to lose');
  r = await one('claude', sid, path.join(home, 'project', 'nope'));
  assert.deepStrictEqual([r.info.started, r.info.gone], [false, false], 'a missing folder keeps the id');
  assert.ok(ac.claudeEvents({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: x'] }).some((e) => e.type === 'gone'));
});

test('a saved conversation that cannot be read is an error, not an empty one', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-agentchat-bad-'));
  t.after(() => rmTree(dir));
  fs.writeFileSync(ac.convFile(dir, 'u@h:22', 'p'), '{"conn":"u@h:22","key":"p","conv":{"claude":');
  assert.throws(() => ac.readConv(dir, 'u@h:22', 'p'), SyntaxError);
});

// A local profile: AgentRuns spawns what its launch() gives (the hub's wsl.exe line), not ssh.
test('AgentRuns uses its launch option: the run goes through fake-wsl for a local profile', async (t) => {
  const home = serverHome(t, '#!/bin/sh\npwd > "$HOME/cwd"\ncat > "$HOME/stdin"\ncat "$HOME/lines.jsonl"\n');
  fs.writeFileSync(path.join(home, 'lines.jsonl'), CLAUDE_LINES.map((o) => JSON.stringify(o)).join('\n') + '\n');
  fs.mkdirSync(path.join(home, 'tmp'), { recursive: true });
  const env = { ...process.env, WA_TEST_HOME: home, PATH: '/usr/bin:/bin', TMPDIR: path.join(home, 'tmp') };
  const local = { kind: 'local', wsl: { distro: 'work-all', user: 'tester' } };
  const fakeWsl = path.join(__dirname, 'fake-wsl');
  const spawned = [];
  const run = (cmd, args, o) => { spawned.push(cmd); return spawn(cmd, args, { ...o, env }); };
  const runs = new ac.AgentRuns({ spawn: run, sshPath: '/nonexistent/ssh', launch: () => remote.launch('/nonexistent/ssh', local, { tty: false, wslPath: fakeWsl }) });
  const proj = path.join(home, 'project', 'p1');
  const done = ended(runs, 'p1');
  runs.start('p1', proj, 'claude', null, 'hello');
  const r = await done;
  assert.deepStrictEqual(spawned, [fakeWsl]);
  assert.strictEqual(r.info.code, 0);
  assert.strictEqual(r.info.started, true);
  assert.strictEqual(fs.readFileSync(path.join(home, 'stdin'), 'utf8'), 'hello');
  assert.strictEqual(fs.readFileSync(path.join(home, 'cwd'), 'utf8').trim(), fs.realpathSync(proj));
});
