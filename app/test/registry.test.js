'use strict';
const test = require('node:test');
const assert = require('node:assert');
const reg = require('../lib/registry');

const profile = { name: 'main', ssh: { host: 'server.example', user: 'me', port: 22 } };

test('resolve puts the profile server first and falls back to default agents', () => {
  const r = reg.resolve(null, profile);
  assert.deepStrictEqual(r.servers.map((s) => s.id), ['main']);
  assert.deepStrictEqual(r.agents.map((a) => [a.kind, a.server, a.implicit]), [['claude', 'main', true], ['codex', 'main', true], ['claude', 'main', true], ['claude', 'main', true], ['claude', 'main', true], ['codex', 'main', true], ['codex', 'main', true], ['codex', 'main', true]]);
  assert.strictEqual(r.agents[2].dir, '.claude-shared', 'the shared login\'s second account (server/wa-shared-login)');
  assert.strictEqual(reg.resolve({ agents: [{ id: 'c', name: 'C', kind: 'claude', server: 'main' }] }, profile).agents[0].implicit, undefined, 'a stored agent is the user\'s');
  assert.deepStrictEqual(reg.validate({ agents: [{ ...r.agents[0] }] }).agents, [], 'a default the page sends back unchanged is not stored');
  const edited = { ...r.agents[0], name: 'Claude 개인' };
  delete edited.implicit;
  assert.strictEqual(reg.validate({ agents: [edited] }).agents[0].name, 'Claude 개인', 'one the user changed becomes the user\'s');
  const r2 = reg.resolve({ servers: [{ id: 's2', name: 'dev', host: 'dev.example', user: 'me' }], agents: [{ id: 'x', name: 'X', kind: 'claude', server: 'gone' }] }, profile);
  assert.deepStrictEqual(r2.agents.filter((a) => !a.implicit), [], 'an agent on a removed server is dropped');
});

test('validate checks servers through sshArgs and agents against servers', () => {
  const ok = reg.validate({
    servers: [{ id: 'main', builtIn: true }, { id: 'dev', name: '개발 서버', host: 'dev.example', port: '2222', user: 'me_2' }],
    agents: [{ id: 'c1', name: 'Claude dev', kind: 'claude', server: 'dev' }, { id: 'c2', name: 'Codex', kind: 'codex', server: 'main' }],
  });
  assert.deepStrictEqual(ok.servers, [{ id: 'dev', name: '개발 서버', host: 'dev.example', port: 2222, user: 'me_2', identityFile: '' }]);
  assert.strictEqual(ok.agents.length, 2);
  assert.throws(() => reg.validate({ servers: [{ id: 'a', name: 'x', host: '-oProxyCommand=y', user: 'me' }] }), /valid host/);
  assert.throws(() => reg.validate({ servers: [{ id: 'a b', name: 'x', host: 'h', user: 'me' }] }), /id/);
  assert.throws(() => reg.validate({ agents: [{ id: 'a', name: 'x', kind: 'gpt', server: 'main' }] }), /Claude 또는 Codex/);
  assert.throws(() => reg.validate({ agents: [{ id: 'a', name: 'x', kind: 'claude', server: 'nope' }] }), /등록되지 않은 서버/);
  assert.strictEqual(reg.validate({ agents: [{ id: 'a', name: 'x', kind: 'claude', server: 'main', dir: '~/.claude-work' }] }).agents[0].dir, '.claude-work');
  assert.throws(() => reg.validate({ agents: [{ id: 'a', name: 'x', kind: 'claude', server: 'main', dir: '../etc' }] }), /설정 폴더/);
});

test('validate keeps one account per config folder: same server, kind and folder (empty = default) is refused', () => {
  const ag = (id, kind, server, dir) => ({ id, name: id, kind, server, dir });
  const servers = [{ id: 'dev', name: 'dev', host: 'dev.example', user: 'me' }];
  assert.strictEqual(reg.validate({ servers, agents: [ag('a', 'claude', 'main'), ag('b', 'claude', 'main', '.claude-2'), ag('c', 'codex', 'main'),
    ag('d', 'claude', 'dev'), ag('e', 'codex', 'main', '.codex-2')] }).agents.length, 5, 'other folder, kind or server');
  assert.throws(() => reg.validate({ agents: [ag('a', 'claude', 'main'), ag('b', 'claude', 'main')] }), /이미 있습니다/);
  assert.throws(() => reg.validate({ agents: [ag('a', 'claude', 'main'), ag('b', 'claude', 'main', '.claude')] }), /~\/\.claude를/, 'empty is ~/.claude');
  assert.throws(() => reg.validate({ agents: [ag('a', 'codex', 'main', '.codex-2'), ag('b', 'codex', 'main', '~/.codex-2')] }), /이미 있습니다/);
  assert.throws(() => reg.validate({ agents: [ag('a', 'claude', 'main', '..')] }), /설정 폴더/);
});

test('defaults stay unless the user deleted them: a second account added before the first usage read keeps them', () => {
  const ids = (st) => reg.resolve(st, profile).agents.map((a) => `${a.id}${a.implicit ? '*' : ''}`).join(',');
  // The + form before any usage read: the page sends every row it got (defaults marked implicit) plus the new one.
  const page = [...reg.resolve(null, profile).agents, { id: 'ag-2', name: 'Claude 2', kind: 'claude', server: 'main', dir: '.claude-2' }];
  const mine = page[page.length - 1];
  const saved = reg.toStore(null, reg.validate({ agents: page }), []);
  assert.deepStrictEqual(saved.agents.map((a) => a.id), ['ag-2']);
  assert.deepStrictEqual(saved.removedDefaults, []);
  assert.strictEqual(ids(saved), 'ag-2,claude-main*,codex-main*,claude-shared*,claude-shared-2*,claude-shared-3*,codex-shared*,codex-shared-2*,codex-shared-3*');
  // 설정 left the unset ones out without deleting them: still defaults.
  assert.strictEqual(ids(reg.toStore(null, reg.validate({ agents: [mine] }), [])), 'ag-2,claude-main*,codex-main*,claude-shared*,claude-shared-2*,claude-shared-3*,codex-shared*,codex-shared-2*,codex-shared-3*');
  // Deleted on purpose: gone, and stays gone through later saves.
  const del = reg.toStore(saved, reg.validate({ agents: [mine] }), ['codex-main']);
  assert.deepStrictEqual(del.removedDefaults, ['codex-main']);
  assert.strictEqual(ids(del), 'ag-2,claude-main*,claude-shared*,claude-shared-2*,claude-shared-3*,codex-shared*,codex-shared-2*,codex-shared-3*');
  assert.strictEqual(ids(reg.toStore(del, reg.validate({ agents: [mine] }), [])), 'ag-2,claude-main*,claude-shared*,claude-shared-2*,claude-shared-3*,codex-shared*,codex-shared-2*,codex-shared-3*');
  // A user's own agent of the default kind and folder takes the default's place.
  assert.strictEqual(ids({ agents: [{ id: 'mine', name: 'C', kind: 'claude', server: 'main' }], removedDefaults: [] }), 'mine,codex-main*,claude-shared*,claude-shared-2*,claude-shared-3*,codex-shared*,codex-shared-2*,codex-shared-3*');
  // Logging in again with AI 연결하기 stores the deleted one as the user's, which takes it off the deleted list.
  assert.deepStrictEqual(reg.toStore(del, reg.validate({ agents: [mine, { id: 'codex-main', name: 'Codex', kind: 'codex', server: 'main' }] })).removedDefaults, []);
  // A file from before removedDefaults with a list of its own had no defaults then (Claude, Codex); saving keeps
  // it so. The shared login's account came later, so it is there.
  const legacy = { agents: [{ id: 'c1', name: 'C', kind: 'claude', server: 'main', dir: '.claude-2' }] };
  assert.strictEqual(ids(legacy), 'c1,claude-shared*,claude-shared-2*,claude-shared-3*,codex-shared*,codex-shared-2*,codex-shared-3*');
  assert.strictEqual(ids(reg.toStore(legacy, reg.validate(legacy), [])), 'c1,claude-shared*,claude-shared-2*,claude-shared-3*,codex-shared*,codex-shared-2*,codex-shared-3*');
});

// --- how a registered server is reached (main.js runOn) ---
const fs = require('fs');
const os = require('os');
const path = require('path');
const remote = require('../lib/remote');

test('serverLaunch: the main server of a local profile goes through the local launch, other servers over ssh', () => {
  const local = { name: 'local', kind: 'local', wsl: { distro: 'work-all', user: 'tester' }, paths: {} };
  const r = reg.resolve(null, local);
  assert.strictEqual(r.servers[0].id, 'main', 'resolve does not throw for a local profile');
  assert.strictEqual(r.servers[0].local, true);
  const localLaunch = () => ({ file: 'WSL', args: ['-d', 'work-all'] });
  assert.deepStrictEqual(reg.serverLaunch(r.servers[0], local, { sshPath: 'SSH', localLaunch }), { file: 'WSL', args: ['-d', 'work-all', 'sh'] });
  const other = { id: 'b', name: 'B', host: 'b.example', port: 22, user: 'me' };
  const L = reg.serverLaunch(other, local, { sshPath: 'SSH', localLaunch });
  assert.strictEqual(L.file, 'SSH');
  assert.deepStrictEqual(L.args, [...remote.sshArgs(reg.serverProfile(other), { tty: false }), 'sh']);
  const sshMain = reg.resolve(null, profile).servers[0];
  assert.strictEqual(sshMain.local, false);
  assert.strictEqual(reg.serverLaunch(sshMain, profile, { sshPath: 'SSH', localLaunch }).file, 'SSH', 'a server profile never uses the local launch');
});

test('runVia: runOn(main) in local mode runs its script through fake-wsl', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-runvia-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const saved = process.env.WA_TEST_HOME;
  process.env.WA_TEST_HOME = home;
  t.after(() => { if (saved === undefined) delete process.env.WA_TEST_HOME; else process.env.WA_TEST_HOME = saved; });
  const local = { name: 'local', kind: 'local', wsl: { distro: 'work-all', user: 'tester' }, paths: {} };
  const srv = reg.resolve(null, local).servers[0];
  const fakeWsl = path.join(__dirname, 'fake-wsl');
  const L = reg.serverLaunch(srv, local, { sshPath: '/nonexistent/ssh', localLaunch: () => remote.launch('/nonexistent/ssh', local, { tty: false, wslPath: fakeWsl }) });
  assert.strictEqual(L.file, fakeWsl);
  assert.strictEqual(await reg.runVia(L, 'echo "$HOME"; echo ok\n', 10000), `${home}\nok\n`);
  await assert.rejects(reg.runVia(L, 'echo bad >&2; exit 3\n', 10000), /bad/);
});
