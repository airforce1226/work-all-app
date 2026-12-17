'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Hub } = require('../lib/hub');
const agents = require('../lib/agents');

test('context warnings cross 210k strictly, independently of auto compact or focus, once until compact or a new conversation', async (t) => {
  const hub = new Hub({ ssh: { host: '192.0.2.51', user: '', port: 22 }, paths: {} },
    { server: false, autoCompact: { enabled: false } });
  t.after(() => hub.close());
  hub.panes = [{ session: 'proj', windows: [{ index: 1, claude: true, codex: false, activePane: '%1', paths: [] }] }];
  hub.tree = [{ session: 'proj', name: 'Project' }];
  hub.focused = true;
  hub.visible.add('tmux');
  Object.assign(hub.client('tmux'), { session: 'proj', window: 1 });
  const sid = '33333333-3333-4333-8333-333333333333';
  const other = '44444444-4444-4444-8444-444444444444';
  let contexts = [{ pane: '%1', sessionId: sid, used: 209999 }];
  let reads = 0;
  hub.control = { close() {}, async run(script) {
    assert.strictEqual(script, agents.SCRIPT, 'reuse the agent read, without a second server query');
    reads++;
    const rows = contexts.map(({ pane, ...context }) => `WA_AGENT\tproj\t1\t${pane}\tclaude\t.claude\tuser@example.com\tbusy\t0\t\tclaude-opus-5-5\t${JSON.stringify(context)}`);
    return { out: [...rows, 'WA_AGENTS_END'].join('\n') };
  } };
  const events = [];
  hub.on('context-warning', (e) => events.push(e));
  const read = async () => { hub.readAgentsSoon(); await hub.readAgents(); };
  await read();
  contexts[0].used = 210000;
  await read();
  assert.strictEqual(events.length, 0, '210k itself is allowed');
  contexts[0].used = 210001;
  await read();
  assert.strictEqual(events.length, 1, 'a watched, busy pane warns even when auto compact is off');
  assert.deepStrictEqual(events[0], { session: 'proj', window: 1, pane: '%1', project: 'proj', name: null, sessionId: sid, used: 210001 });
  contexts[0].used = 300000;
  await read();
  delete contexts[0].used;
  await read();
  contexts[0].used = 300000;
  await read();
  assert.strictEqual(events.length, 1, 'neither a later answer nor a missing context repeats it');
  contexts[0].used = 0;
  await read();
  contexts[0].used = 210001;
  await read();
  assert.strictEqual(events.length, 2, 'compact below the threshold rearms the warning');
  contexts[0].sessionId = other;
  await read();
  assert.strictEqual(events.length, 3, 'a new conversation in the same pane has its own warning');
  contexts.push({ pane: '%2', sessionId: sid, used: 240000 });
  await read();
  assert.strictEqual(events.length, 4, 'another pane is monitored too');
  assert.strictEqual(events[3].pane, '%2');
  contexts = [];
  await read();
  assert.strictEqual(hub.contextWarnings.size, 0, 'ended agents are forgotten');
  assert.strictEqual(reads, 11);
});

test('a conversation warned before the app restarted is not warned again; changes are reported for saving', async (t) => {
  const sid = '55555555-5555-4555-8555-555555555555';
  const kept = new Map([['%1', sid]]);
  const hub = new Hub({ ssh: { host: '192.0.2.51', user: '', port: 22 }, paths: {} },
    { server: false, autoCompact: { enabled: false }, contextWarnings: kept });
  t.after(() => hub.close());
  hub.panes = [{ session: 'proj', windows: [{ index: 1, claude: true, codex: false, activePane: '%1', paths: [] }] }];
  hub.tree = [{ session: 'proj', name: 'Project' }];
  let used = 250000;
  hub.control = { close() {}, async run() {
    return { out: [`WA_AGENT\tproj\t1\t%1\tclaude\t.claude\tuser@example.com\tbusy\t0\t\tclaude-opus-5-5\t${JSON.stringify({ sessionId: sid, used })}`, 'WA_AGENTS_END'].join('\n') };
  } };
  const events = [];
  const saved = [];
  hub.on('context-warning', (e) => events.push(e));
  hub.on('context-warnings', (map) => saved.push([...map]));
  const read = async () => { hub.readAgentsSoon(); await hub.readAgents(); };
  await read();
  assert.strictEqual(events.length, 0, 'the kept conversation stays quiet');
  assert.deepStrictEqual(saved, [], 'nothing changed, nothing to save');
  assert.strictEqual(hub.contextWarnings, kept, 'the map main.js keeps is the one used');
  used = 1000;
  await read();
  assert.deepStrictEqual(saved, [[]], 'the compact below the line is saved');
  used = 250000;
  await read();
  assert.strictEqual(events.length, 1);
  assert.deepStrictEqual(saved, [[], [['%1', sid]]]);
});

test('210k 넘은 세션: compact only into an idle Claude of that window, and ending names what closed', async (t) => {
  const hub = new Hub({ ssh: { host: '192.0.2.51', user: '', port: 22 }, paths: {} }, { server: false });
  t.after(() => hub.close());
  const sid = '66666666-6666-4666-8666-666666666666';
  hub.agents.set('proj\t1', [{ pane: '%1', kind: 'claude', status: 'busy', context: { sessionId: sid, used: 250000 } },
    { pane: '%2', kind: 'codex', status: 'idle' }]);
  const scripts = [];
  let out = 'WA_SENT';
  let status = 'busy'; // what the fresh read (compact.contextScript) finds, whatever the 15 s old list says
  hub.control = { close() {}, async run(script) {
    scripts.push(script);
    if (/send-keys|kill-pane/.test(script)) return { out, code: 0 };
    return { out: `WA_CTX=${JSON.stringify({ session: 'proj', window: 1, pane: '%1', status, sessionId: sid, percent: 30 })}\n`, code: 0 };
  } };
  const sends = () => scripts.filter((x) => /send-keys/.test(x)).length;
  assert.strictEqual(await hub.compactPane('proj', 1, '%1'), 'busy');
  status = 'waiting';
  assert.strictEqual(await hub.compactPane('proj', 1, '%1'), 'waiting', 'a permission prompt would take the Enter');
  assert.strictEqual(sends(), 0, 'nothing is typed into a Claude that answers or asks');
  status = 'idle';
  assert.strictEqual(await hub.compactPane('proj', 1, '%1'), 'sent');
  assert.match(scripts.find((x) => /send-keys/.test(x)), /send-keys -t '%1' -l '\/compact'/);
  assert.ok(hub.compacted.has(sid), 'counts as a compact of that conversation');
  assert.strictEqual(await hub.compactPane('proj', 1, '%1'), 'recent', 'a second press within a minute sends nothing');
  assert.strictEqual(sends(), 1);
  hub.compacted.clear();
  out = 'WA_SKIP';
  assert.strictEqual(await hub.compactPane('proj', 1, '%1'), 'skipped');
  await assert.rejects(hub.compactPane('proj', 1, '%2'), /Claude 창이 없습니다/, 'a Codex is not a Claude');
  await assert.rejects(hub.compactPane('proj', 2, '%1'), /Claude 창이 없습니다/, 'only the window it is in');
  await assert.rejects(hub.compactPane('proj', 1, '%1; x'), /pane id/);
  out = 'WA_ENDED=window\n';
  assert.strictEqual(await hub.endClaude('proj', 1, '%1'), 'window');
  const again = () => hub.agents.set('proj\t1', [{ pane: '%1', kind: 'claude', status: 'idle', context: { sessionId: sid, used: 250000 } }]);
  again(); // the refresh after closing read the (stubbed) server again
  out = 'WA_ERR=notclaude\n';
  await assert.rejects(hub.endClaude('proj', 1, '%1'), /이미 끝났습니다/);
  out = 'nothing\n';
  again();
  await assert.rejects(hub.endClaude('proj', 1, '%1'), /닫지 못했습니다/);
});

const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const remote = require('../lib/remote');
const tmuxBin = spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).stdout.trim();

test('endPaneScript closes the pane, or the window when it is the last pane (isolated tmux)', { skip: !tmuxBin }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-endpane-'));
  const socket = path.join(dir, 'sock');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\nexec '${tmuxBin}' -S '${socket}' -f /dev/null "$@"\n`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  delete env.TMUX; delete env.TMUX_PANE;
  const tmux = (...a) => execFileSync(path.join(bin, 'tmux'), a, { encoding: 'utf8', env }).trim();
  t.after(() => { try { tmux('kill-server'); } catch { /* gone */ } fs.rmSync(dir, { recursive: true, force: true }); });
  fs.copyFileSync(spawnSync('sh', ['-c', 'command -v sleep'], { encoding: 'utf8' }).stdout.trim(), path.join(bin, 'claude'));
  tmux('new-session', '-d', '-s', 'p', 'sleep 60');
  tmux('new-window', '-t', 'p', 'sleep 60');
  const first = tmux('display-message', '-p', '-t', 'p:1', '#{pane_id}');
  assert.strictEqual(spawnSync('sh', ['-c', remote.endPaneScript(first)], { encoding: 'utf8', env }).stdout.trim(), 'WA_ERR=notclaude',
    'a pane where Claude has ended is left alone');
  tmux('kill-window', '-t', 'p:1');
  tmux('new-window', '-t', 'p:1', `${path.join(bin, 'claude')} 60`);
  const only = tmux('display-message', '-p', '-t', 'p:1', '#{pane_id}');
  const second = tmux('split-window', '-t', 'p:1', '-P', '-F', '#{pane_id}', `${path.join(bin, 'claude')} 60`);
  const run = (pane) => execFileSync('sh', ['-c', remote.endPaneScript(pane)], { encoding: 'utf8', env }).trim();
  assert.strictEqual(run(second), 'WA_ENDED=pane');
  assert.strictEqual(tmux('list-windows', '-t', 'p').split('\n').length, 2);
  assert.strictEqual(run(only), 'WA_ENDED=window');
  assert.strictEqual(tmux('list-windows', '-t', 'p').split('\n').length, 1);
  assert.throws(() => remote.endPaneScript("%1'"), /pane id/);
});
