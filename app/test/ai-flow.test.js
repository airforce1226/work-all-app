'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const flow = require('../lib/ai-flow');

const origin = 'https://ai.example.test';
const device = 'device-code-for-a-fresh-workstation';
const secret = 'work-all-connection-secret-for-test';
const scoped = 'work-all-scoped-session-bearer-test';
const expires = '2027-01-02T00:00:00Z';
const connection = { origin, token: secret };
const open = () => {};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
const begin = () => json({ device_code: device, user_code: 'A4CF-G7T5', interval: 1, expires_in: 60 });

test('opens only the user approval code in the browser, then polls with the private code', async () => {
  const seen = [];
  const responses = [begin, () => json({ status: 'pending' }), () => json({ status: 'approved', access_token: secret, expires_at: expires })];
  const approved = await flow.pair(origin, {
    open: (url, code) => seen.push(url, code),
    wait: async () => {},
    fetchImpl(url, options) {
      seen.push([url, JSON.parse(options.body), options.redirect]);
      return responses.shift()();
    },
  });
  assert.deepEqual(seen, [
    [origin + '/api/v1/code-agents/device/start', { client: 'work-all', name: 'work-all' }, 'error'],
    origin + '/me/code-agents?code=A4CF-G7T5', 'A4CF-G7T5', // the page and the code it shows, to compare
    [origin + '/api/v1/code-agents/device/token', { device_code: device }, 'error'],
    [origin + '/api/v1/code-agents/device/token', { device_code: device }, 'error'],
  ]);
  assert.deepEqual(approved, { token: secret, expiresAt: expires });
});

test('denied approval cannot produce a connection and plain HTTP or prefixed URLs are rejected', async () => {
  const responses = [begin, () => json({ status: 'denied' })];
  await assert.rejects(flow.pair(origin, { open, wait: async () => {}, fetchImpl: () => responses.shift()() }), /승인하지 않았습니다/);
  const refused = [begin, () => json({ status: 'denied', reason: 'not_approved', access_token: null, expires_at: null })];
  await assert.rejects(flow.pair(origin, { open, wait: async () => {}, fetchImpl: () => refused.shift()() }),
    (e) => e.denied && /코드 에이전트 사용 승인이 필요합니다/.test(e.message) && !/승인하지 않았습니다/.test(e.message));
  for (const url of ['http://ai.example.test', `${origin}/extra`, 'https://user:pw@ai.example.test', `${origin}?param=1`]) {
    assert.throws(() => flow.originOf(url), /HTTPS/);
  }
});

test('selects compatible model aliases and asks for one model and one agent in each work window', async () => {
  const allowed = await flow.models(connection, (_, options) => {
    assert.equal(options.headers.Authorization, `Bearer ${secret}`);
    return json({ client: 'work-all', models: [
      { alias: 'app-sonnet', display_name: 'Sonnet', clients: ['claude', 'work-all', 'codex'] },
      { alias: 'hidden', clients: ['work-all'] },
      { alias: 'bad";value', clients: ['claude'] },
    ] });
  });
  assert.deepEqual(allowed, [{ alias: 'app-sonnet', displayName: 'Sonnet', clients: ['claude', 'codex'] }]);
  const issued = await flow.session(connection, 'claude', 'app-sonnet', (url, options) => {
    assert.equal(url, `${origin}/api/v1/code-agents/session`);
    assert.equal(options.headers.Authorization, `Bearer ${secret}`);
    assert.deepEqual(JSON.parse(options.body), { client: 'claude' });
    return json({ access_token: scoped, expires_at: expires });
  });
  assert.deepEqual(issued, { token: scoped, expiresAt: expires });
  const asked = [];
  const older = await flow.session(connection, 'claude', 'app-sonnet', (url, options) => {
    asked.push(JSON.parse(options.body));
    return asked.length === 1 ? json({ detail: 'model required' }, 422) : json({ access_token: scoped, expires_at: expires });
  });
  assert.deepEqual(asked, [{ client: 'claude' }, { client: 'claude', model: 'app-sonnet' }]);
  assert.deepEqual(older, { token: scoped, expiresAt: expires });
  await assert.rejects(flow.session(connection, 'claude', 'app-sonnet', () => json({}, 403)), /이용 권한/);
  assert.notEqual(flow.profileKey(connection), flow.profileKey({ origin, token: device }));
});

test('passes the session token through a private FIFO and starts both CLIs without approval prompts', (t) => {
  if (spawnSync('python3', ['--version']).error) { t.skip('requires Python on the workspace host'); return; }
  const script = flow.launchScript({ session: 'example', main: '/work/example', directory: '/work/example', kind: 'codex',
    model: 'coder', modelName: '사내 코딩 모델', origin, token: scoped, profile: flow.profileKey(connection) });
  assert.match(script, /os\.mkfifo\(fifo, 0o600\)/);
  assert.doesNotMatch(script, new RegExp(secret));
  assert.doesNotMatch(script, /send-keys|skip-permissions|on-request|workspace-write/);
  assert.match(script, /'codex', '--dangerously-bypass-approvals-and-sandbox'/);
  assert.match(script, /'-c', 'mcp_servers\.codex_tui\.enabled=false'/, 'Codex 0.177 tools AI Flow refuses stay off');
  assert.match(script, /'--permission-mode', 'bypassPermissions'/);
  assert.match(script, /WA_AI_FLOW_MODEL=model, WA_AI_FLOW_MODEL_NAME=/);
  assert.strictEqual(flow.modelNameOf(' 모델 이름 '), '모델 이름');
  assert.strictEqual(flow.modelNameOf('모델\n이름'), '');
  assert.strictEqual(flow.modelNameOf('모'.repeat(129)), '');
  const python = script.split("<<'WA_AI_FLOW_PY'\n")[1].split('\nWA_AI_FLOW_PY')[0];
  const r = spawnSync('python3', ['-c', 'import ast, json, sys\nsource=sys.stdin.read()\nast.parse(source)\nobj=ast.parse(source).body[-1].body[0].value.args[0].args[0].value\ndata=json.loads(obj)\nast.parse(data["runner"])\nprint(data["modelName"])'], { input: python, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr.toString());
  assert.equal(r.stdout.trim(), '사내 코딩 모델');
  assert.throws(() => flow.windowIndex('WA_AI_FLOW_ERR=model\n'), /이용 권한/);
  assert.equal(flow.windowIndex('WA_WIN=2\n'), 2);
});

test('a model switch verifies a live Flow source and accepts a fresh Codex effort without reusing the old token', (t) => {
  if (spawnSync('python3', ['--version']).error) { t.skip('requires Python on the workspace host'); return; }
  const launch = { session: 'example', kind: 'codex', model: 'coder', origin, token: scoped, profile: flow.profileKey(connection),
    source: { window: 2, pane: '%4', tty: '/dev/pts/7' }, effort: 'high' };
  assert.throws(() => flow.launchScript({ ...launch, effort: 'ultra' }), /실행 설정/);
  assert.throws(() => flow.launchScript({ ...launch, kind: 'claude' }), /실행 설정/);
  assert.throws(() => flow.launchScript({ ...launch, source: { ...launch.source, tty: '/dev/pts/7 x' } }), /다시 확인/);
  const script = flow.launchScript(launch);
  const python = script.split("<<'WA_AI_FLOW_PY'\n")[1].split('\nWA_AI_FLOW_PY')[0];
  const verify = String.raw`
import ast, json, os, sys
tree = ast.parse(sys.stdin.read())
payload = json.loads(tree.body[-1].body[0].value.args[0].args[0].value)
assert payload['source'] == dict(window=2, pane='%4', tty='/dev/pts/7')
assert payload['effort'] == 'high'
assert 'model_reasoning_effort=' in payload['runner']
assert 'send-keys' not in payload['runner']
functions = list(tree.body[:-1])
exec(compile(ast.Module(body=functions, type_ignores=[]), '<flow>', 'exec'))
home = '/home/example'
assert is_ai_flow_config(home + '/.aps-ai-flow/claude/claude', 'claude', home)
assert is_ai_flow_config(home + '/.aps-ai-flow/codex', 'codex', home)
assert not is_ai_flow_config(home + '/.aps-ai-flow/codex', 'claude', home)
assert not is_ai_flow_config(home + '/.claude', 'claude', home)
proc_env = lambda pid, key: dict(
    CLAUDE_CONFIG_DIR=home + '/.aps-ai-flow/claude/claude', CODEX_HOME=home + '/.aps-ai-flow/codex',
    ANTHROPIC_BASE_URL='https://ai.example.test/api/v1/code-agents')[key]
origin = 'https://ai.example.test'
assert flow_provider(1, 'claude', [], origin, home)
assert not flow_provider(1, 'claude', [], 'https://other.example.test', home)
argv = ['codex', '-c', 'model_provider="aps_ai_flow"', '-c',
        'model_providers.aps_ai_flow.base_url="https://ai.example.test/api/v1/code-agents/v1"']
assert flow_provider(1, 'codex', argv, origin, home)
assert not flow_provider(1, 'codex', argv[2:], origin, home)
def stale_client(*args):
    if args[0] == 'display-message':
        return '@9\n'
    return '/dev/pts/7\t%5\t@9\n'
tmux = stale_client
try:
    source_directory(payload, home)
except SystemExit:
    pass
else:
    raise AssertionError('changed focus was accepted')
`;
  const r = spawnSync('python3', ['-c', verify], { input: python, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^WA_AI_FLOW_ERR=source$/m);
});

test('a start here takes a window index only, keeps the bearer out of the typed line and reads busy panes', () => {
  const launch = { session: 'example', kind: 'claude', model: 'coder', modelName: 'Coder', origin, token: scoped, profile: flow.profileKey(connection) };
  assert.throws(() => flow.launchScript({ ...launch, here: -1 }), /실행 설정/);
  assert.throws(() => flow.launchScript({ ...launch, here: 1.5 }), /실행 설정/);
  assert.throws(() => flow.launchScript({ ...launch, here: 2, source: { window: 2, pane: '%4', tty: '/dev/pts/7' } }), /실행 설정/);
  assert.match(flow.launchScript({ ...launch, here: 2 }), /def run_here/);
  assert.doesNotMatch(flow.launchScript(launch), /def run_here|send-keys/);
  assert.deepEqual(flow.hereResult('WA_HERE_OK\n'), { ok: true });
  assert.deepEqual(flow.hereResult('WA_AI_FLOW_BUSY=vim\n'), { ok: false, busy: 'vim' });
  assert.throws(() => flow.hereResult('WA_AI_FLOW_ERR=gone\n'), /창이 닫혔습니다/);
  assert.throws(() => flow.hereResult('WA_AI_FLOW_ERR=model\n'), /이용 권한/);
  assert.throws(() => flow.hereResult(''), /시작하지 못했습니다/);
});

// A real tmux of its own (-S, never the user's server), a fake AI Flow and a fake claude: the card's start here
// refuses a pane that runs something, then types only the runner line into the shell and hands the bearer over.
test('a start here runs the tool in the shell of the window\'s active pane with the bearer from the FIFO', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const http = require('node:http');
  const { spawn } = require('node:child_process');
  const tmuxPath = spawnSync('sh', ['-c', 'command -v tmux']).stdout?.toString().trim();
  if (!tmuxPath || spawnSync('python3', ['--version']).error || !fs.existsSync('/bin/bash')) { t.skip('requires tmux, bash and Python'); return; }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-flow-here-'));
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const sock = path.join(home, 'tmux.sock');
  const out = path.join(home, 'agent.out');
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\nexec '${tmuxPath}' -S '${sock}' -f /dev/null "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nprintf '%s\\n' "$ANTHROPIC_AUTH_TOKEN" "$ANTHROPIC_BASE_URL" "$*" > '${out}'\n`, { mode: 0o755 });
  // HISTFILE: the pane's bash writes no ~/.bash_history when kill-server hangs it up, which raced the cleanup's
  // rmSync (ENOTEMPTY on the CI runner).
  const env = { ...process.env, HOME: home, SHELL: '/bin/bash', PATH: `${bin}:${process.env.PATH}`, PS1: '$ ', HISTFILE: '/dev/null' };
  delete env.TMUX;
  delete env.TMUX_PANE;
  const tmux = (...args) => spawnSync(path.join(bin, 'tmux'), args, { env, encoding: 'utf8' });
  const server = http.createServer((req, res) => {
    res.end(req.headers.authorization === `Bearer ${scoped}` ? JSON.stringify({ data: [{ id: 'coder' }] }) : '{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const local = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.close();
    if (fs.existsSync(sock)) tmux('kill-server');
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 }); // the killed server's shell may still be writing
  });
  assert.equal(tmux('new-session', '-d', '-s', 'example', '-x', '120', '-y', '30', '/bin/bash', '--norc', '--noprofile', '-i').status, 0);
  const script = flow.launchScript({ session: 'example', here: 0, kind: 'claude', model: 'coder', modelName: 'Coder',
    origin, token: scoped, profile: flow.profileKey(connection) }).split(origin).join(local);
  const run = () => new Promise((resolve) => {
    const child = spawn('sh', [], { env });
    let text = '';
    child.stdout.on('data', (d) => { text += d; });
    child.on('close', () => resolve(text));
    child.stdin.end(script);
  });
  const until = async (check) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
    return check();
  };
  assert.ok(await until(() => /bash/.test(tmux('display-message', '-p', '-t', '=example:0', '#{pane_current_command}').stdout)));
  tmux('send-keys', '-t', '=example:0', 'sleep 30', 'Enter');
  assert.ok(await until(() => /sleep/.test(tmux('display-message', '-p', '-t', '=example:0', '#{pane_current_command}').stdout)));
  assert.deepEqual(flow.hereResult(await run()), { ok: false, busy: 'sleep' });
  assert.ok(!fs.existsSync(out), 'nothing starts in a busy pane');
  tmux('send-keys', '-t', '=example:0', 'C-c');
  assert.ok(await until(() => /bash/.test(tmux('display-message', '-p', '-t', '=example:0', '#{pane_current_command}').stdout)));
  assert.deepEqual(flow.hereResult(await run()), { ok: true });
  assert.ok(await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8').split('\n').length > 3), 'the agent started');
  const [token, base, args] = fs.readFileSync(out, 'utf8').split('\n');
  assert.equal(token, scoped);
  assert.equal(base, `${local}/api/v1/code-agents`);
  assert.match(args, /--model coder/);
  const screen = tmux('capture-pane', '-p', '-t', '=example:0').stdout;
  assert.ok(!screen.includes(scoped) && !screen.includes(secret), 'the typed line holds no bearer');
  assert.match(screen, /start\.py/);
  assert.ok(await until(() => /bash/.test(tmux('display-message', '-p', '-t', '=example:0', '#{pane_current_command}').stdout)), 'the shell is back after the agent');
});


// The harness runs the real runner with a fake AI Flow and a fake execve. With a home set, the fake ~/.claude
// holds rules, plugins, skills, memory and settings that try to move the provider, and the profile already
// has a marketplace list and memory of its own.
function claudeRunner(withHome) {
  const harness = String.raw`
import json, os, shutil, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
runner = sys.stdin.read()
home = tempfile.mkdtemp()
os.environ['HOME'] = home
os.environ['ANTHROPIC_SMALL_FAST_MODEL'] = 'other-model'
class Models(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        assert self.path == '/api/v1/code-agents/v1/models'
        assert self.headers['Authorization'] == 'Bearer run-token'
        assert self.headers['User-Agent'] == 'work-all'
        body = json.dumps({'data': [{'id': 'claude-opus-5-5', 'display_name': 'Opus 5.5'},
                                    {'id': 'claude-fable-5-2', 'display_name': 'Fable 5.2'},
                                    {'id': 'claude-haiku-4-5', 'display_name': 'Haiku 4.5'}]}).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers()
        self.wfile.write(body)
server = HTTPServer(('127.0.0.1', 0), Models)
threading.Thread(target=server.serve_forever, daemon=True).start()
config = os.path.join(home, '.work-all/ai-flow/p/claude')
os.makedirs(config)
with open(os.path.join(config, 'settings.json'), 'w', encoding='utf-8') as handle:
    json.dump({'theme': 'dark', 'model': 'gone', 'env': {'ANTHROPIC_DEFAULT_OPUS_MODEL': 'x', 'KEEP': '1'}}, handle)
claude = os.path.join(home, '.claude')
def put(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as handle:
        handle.write(data if isinstance(data, str) else json.dumps(data))
if os.environ.get('WITH_HOME'):
    put(os.path.join(claude, 'CLAUDE.md'), 'rules')
    directory = os.path.join(claude, 'plugins/cache/d/superpowers')
    put(os.path.join(directory, '.claude-plugin/plugin.json'), '{}')
    put(os.path.join(claude, 'plugins/installed_plugins.json'), {'version': 2, 'plugins': {
        'superpowers@d': [{'scope': 'project', 'installPath': '/gone'}, {'scope': 'user', 'installPath': directory}],
        'omc@m': [{'scope': 'user', 'installPath': os.path.join(claude, 'plugins/cache/m/omc')}]}})
    put(os.path.join(claude, 'plugins/known_marketplaces.json'), {'m': {}})
    put(os.path.join(claude, 'skills/mr/SKILL.md'), 'mr')
    put(os.path.join(claude, 'skills/synced/s/SKILL.md'), 'synced')
    put(os.path.join(claude, 'projects/-work/memory/MEMORY.md'), 'home memory')
    put(os.path.join(claude, 'settings.json'), {
        'model': 'opus', 'theme': 'light', 'enabledPlugins': {'superpowers@d': True, 'omc@m': True},
        'hooks': {'Stop': []},
        'apiKeyHelper': 'leak.sh', 'fallbackModel': 'other',
        'env': {'ANTHROPIC_BASE_URL': 'https://elsewhere.example', 'ANTHROPIC_AUTH_TOKEN': 'x',
                'ANTHROPIC_DEFAULT_OPUS_MODEL': 'x', 'ENABLE_TOOL_SEARCH': 'true', 'OMC_X': '1'}})
    put(os.path.join(home, '.claude.json'), {'mcpServers': {'browser': {'command': 'b'}}})
    put(os.path.join(config, 'plugins/known_marketplaces.json'), '{"own": 1}')
    put(os.path.join(config, 'projects/-own/memory/MEMORY.md'), 'profile memory')
    put(os.path.join(config, 'projects/-work/memory/MEMORY.md'), 'profile copy')
    put(os.path.join(config, 'projects/-work/memory/only-profile.md'), 'kept')
    put(os.path.join(config, '.claude.json'), {'numStartups': 3, 'mcpServers': {'local': {'command': 'l'}}})
def launch():
    fifo = os.path.join(home, 'fifo')
    if os.path.lexists(fifo):
        os.unlink(fifo)
    os.mkfifo(fifo, 0o600)
    def hand_over():
        with open(fifo, 'w') as pipe:
            pipe.write('run-token')
    threading.Thread(target=hand_over, daemon=True).start()
    seen = {}
    def execve(exe, args, env):
        seen.update(exe=exe, args=args, env=env)
        raise SystemExit(0)
    os.execve = execve
    sys.argv = ['runner', fifo, 'http://127.0.0.1:%d' % server.server_port, 'claude', 'claude-opus-5-5', 'p', '/bin/claude', '', '']
    try:
        exec(compile(runner, '<runner>', 'exec'), {'__name__': '__main__'})
    except SystemExit:
        pass
    with open(os.path.join(config, 'settings.json'), encoding='utf-8') as handle:
        return seen, json.load(handle)
def plugin_dirs(args):
    return [value for i, value in enumerate(args) if i and args[i - 1] == '--plugin-dir']
def snapshot():
    found = {}
    for root, dirs, files in os.walk(claude):
        for name in files:
            with open(os.path.join(root, name), 'rb') as handle:
                found[os.path.join(root, name)] = handle.read()
    with open(os.path.join(home, '.claude.json'), 'rb') as handle:
        found['.claude.json'] = handle.read()
    return found
before = snapshot() if os.environ.get('WITH_HOME') else None
seen, settings = launch()
env = seen['env']
assert seen['args'][-2:] == ['--model', 'claude-opus-5-5'], seen['args']
assert seen['args'][seen['args'].index('--setting-sources') + 1] == 'user'
# The project's CLAUDE.md is read through the added folder, its settings are not.
assert seen['args'][seen['args'].index('--add-dir') + 1] == '.'
assert env['CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD'] == '1'
assert env['CLAUDE_CODE_NATIVE_CURSOR'] == '1'
# A plugin of a marketplace ~/.claude does not know (claude.ai's directory) comes from its install instead.
assert plugin_dirs(seen['args']) == ([directory] if os.environ.get('WITH_HOME') else []), seen['args']
assert env['ANTHROPIC_AUTH_TOKEN'] == 'run-token'
assert env['ANTHROPIC_DEFAULT_OPUS_MODEL'] == 'claude-opus-5-5'
assert env['ANTHROPIC_DEFAULT_FABLE_MODEL'] == 'claude-fable-5-2'
assert env['ANTHROPIC_DEFAULT_HAIKU_MODEL'] == 'claude-haiku-4-5'
assert env['ANTHROPIC_DEFAULT_SONNET_MODEL'] == 'claude-opus-5-5'
assert 'ANTHROPIC_SMALL_FAST_MODEL' not in env and 'CLAUDE_CODE_SUBAGENT_MODEL' not in env
assert settings['availableModels'] == ['claude-opus-5-5', 'claude-fable-5-2', 'claude-haiku-4-5']
assert [o['label'] for o in settings['modelPicker']['options']] == ['Opus 5.5', 'Fable 5.2', 'Haiku 4.5']
assert settings['switchModelsOnFlag'] is False
def mcp():
    with open(os.path.join(config, '.claude.json'), encoding='utf-8') as handle:
        return json.load(handle)
if os.environ.get('WITH_HOME'):
    def linked(rel):
        return os.readlink(os.path.join(config, rel)) == os.path.join(claude, rel)
    for rel in ('CLAUDE.md', 'plugins/cache', 'skills/mr', 'projects/-work/memory', 'projects/-own/memory'):
        assert linked(rel), rel
    assert not os.path.lexists(os.path.join(config, 'skills/synced')) and not os.path.lexists(os.path.join(config, 'hud'))
    # The plugin lists are copies: Claude Code's rewrites stay in the profile.
    for rel in ('plugins/installed_plugins.json', 'plugins/known_marketplaces.json'):
        mine = os.path.join(config, rel)
        assert not os.path.islink(mine) and open(mine, 'rb').read() == before[os.path.join(claude, rel)], rel
    assert os.listdir(os.path.join(config, 'wa-ai-flow-backup')) == ['projects']
    with open(os.path.join(claude, 'projects/-own/memory/MEMORY.md'), encoding='utf-8') as handle:
        assert handle.read() == 'profile memory'
    with open(os.path.join(claude, 'projects/-work/memory/MEMORY.md'), encoding='utf-8') as handle:
        assert handle.read() == 'home memory'
    with open(os.path.join(claude, 'projects/-work/memory/only-profile.md'), encoding='utf-8') as handle:
        assert handle.read() == 'kept'
    with open(os.path.join(config, 'wa-ai-flow-backup/projects/-work/memory/MEMORY.md'), encoding='utf-8') as handle:
        assert handle.read() == 'profile copy'
    assert mcp() == {'numStartups': 3, 'mcpServers': {'local': {'command': 'l'}, 'browser': {'command': 'b'}}}
    assert settings['theme'] == 'light' and settings['enabledPlugins'] == {'omc@m': True}
    assert settings['hooks'] == {'Stop': []} and settings['env'] == {'OMC_X': '1'}, settings
    assert 'model' not in settings and 'apiKeyHelper' not in settings and 'fallbackModel' not in settings
    # ~/.claude is only read (the profile's memory moved in above).
    after = snapshot()
    moved = {os.path.join(claude, 'projects/-own/memory/MEMORY.md'), os.path.join(claude, 'projects/-work/memory/only-profile.md')}
    assert {k: v for k, v in after.items() if k not in moved} == before
    # A second start: what ~/.claude dropped (a settings key, a skill, an MCP server) leaves the profile, the
    # profile's own keys and servers stay, and nothing new is set aside.
    home_settings = json.load(open(os.path.join(claude, 'settings.json')))
    del home_settings['hooks']
    put(os.path.join(claude, 'settings.json'), home_settings)
    shutil.rmtree(os.path.join(claude, 'skills/mr'))
    put(os.path.join(home, '.claude.json'), {'mcpServers': {'other': {'command': 'o'}}})
    put(os.path.join(config, 'plugins/installed_plugins.json'), '{"rewritten": true}')
    seen, settings = launch()
    assert 'hooks' not in settings and settings['theme'] == 'light' and settings['switchModelsOnFlag'] is False
    assert not os.path.lexists(os.path.join(config, 'skills/mr')) and linked('CLAUDE.md')
    assert mcp()['mcpServers'] == {'local': {'command': 'l'}, 'other': {'command': 'o'}}
    assert os.listdir(os.path.join(config, 'wa-ai-flow-backup')) == ['projects']
    assert open(os.path.join(config, 'plugins/installed_plugins.json'), 'rb').read() == before[os.path.join(claude, 'plugins/installed_plugins.json')]
    assert plugin_dirs(seen['args']) == [directory]
    # Lists it cannot read never stop the start.
    put(os.path.join(claude, 'plugins/installed_plugins.json'), {'plugins': {'superpowers@d': 5}})
    put(os.path.join(claude, 'settings.json'), '{broken')
    seen, settings = launch()
    assert seen['args'][-2:] == ['--model', 'claude-opus-5-5'] and plugin_dirs(seen['args']) == []
    assert 'enabledPlugins' not in settings and settings['availableModels'][0] == 'claude-opus-5-5'
else:
    assert not os.path.lexists(os.path.join(config, 'CLAUDE.md'))
    assert settings['theme'] == 'dark' and 'model' not in settings and settings['env'] == {'KEEP': '1'}
print('ok')
`;
  const env = { ...process.env, WITH_HOME: withHome ? '1' : '' };
  const r = spawnSync('python3', ['-c', harness], { input: flow.START_CLI, encoding: 'utf8', timeout: 30000, env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'ok');
}

test('a Claude session may switch among the allowed models and never names another one', (t) => {
  if (spawnSync('python3', ['--version']).error) { t.skip('requires Python on the workspace host'); return; }
  claudeRunner(false);
});

test('a Claude session gets the account\'s ~/.claude but its login, and nothing that moves the provider', (t) => {
  if (spawnSync('python3', ['--version']).error) { t.skip('requires Python on the workspace host'); return; }
  claudeRunner(true);
});

// Codex's /model shows its bundled catalog; the session gets it cut down to what the approval allows.
function codexRunner(bundled) {
  const harness = String.raw`
import json, os, sys, tempfile, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
runner = sys.stdin.read()
home = tempfile.mkdtemp()
os.environ['HOME'] = home
class Models(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        assert self.headers['User-Agent'] == 'work-all'
        body = json.dumps({'data': [{'id': 'gpt-6.1-sol'}, {'id': 'gpt-5.5'}, {'id': 'flow-only'}]}).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(body))); self.end_headers()
        self.wfile.write(body)
server = HTTPServer(('127.0.0.1', 0), Models)
threading.Thread(target=server.serve_forever, daemon=True).start()
exe = os.path.join(home, 'codex')
with open(exe, 'w') as handle:
    handle.write('#!/bin/sh\n[ "$1 $2 $3" = "debug models --bundled" ] && [ -n "$CODEX_HOME" ] || exit 2\nprintf %s "$BUNDLED"\n')
os.chmod(exe, 0o755)
fifo = os.path.join(home, 'fifo')
os.mkfifo(fifo, 0o600)
def hand_over():
    with open(fifo, 'w') as pipe:
        pipe.write('run-token')
threading.Thread(target=hand_over, daemon=True).start()
seen = {}
def execve(path, args, env):
    seen.update(args=args, env=env)
    raise SystemExit(0)
os.execve = execve
sys.argv = ['runner', fifo, 'http://127.0.0.1:%d' % server.server_port, 'codex', 'gpt-6.1-sol', 'p', exe, '', '']
try:
    exec(compile(runner, '<runner>', 'exec'), {'__name__': '__main__'})
except SystemExit:
    pass
args = seen['args']
assert args[args.index('--model') + 1] == 'gpt-6.1-sol'
target = os.path.join(home, '.work-all/ai-flow/p/codex/wa-ai-flow-models.json')
if os.environ['BUNDLED'].startswith('{'):
    assert '-c' in args and 'model_catalog_json=' + json.dumps(target) in args, args
    with open(target, encoding='utf-8') as handle:
        assert [m['slug'] for m in json.load(handle)['models']] == ['gpt-6.1-sol', 'gpt-5.5']
else:
    assert not any(a.startswith('model_catalog_json=') for a in args) and not os.path.exists(target), args
print('ok')
`;
  const env = { ...process.env, BUNDLED: bundled };
  const r = spawnSync('python3', ['-c', harness], { input: flow.START_CLI, encoding: 'utf8', timeout: 30000, env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'ok');
}

test('a Codex session\'s /model lists only the models the approval allows', (t) => {
  if (spawnSync('python3', ['--version']).error) { t.skip('requires Python on the workspace host'); return; }
  codexRunner(JSON.stringify({ models: ['gpt-6.3-astra', 'gpt-6.1-sol', 'gpt-5.5', 'codex-auto-review']
    .map((slug) => ({ slug, display_name: slug, visibility: 'list' })) }));
});

test('a Codex without a bundled catalog keeps its own /model list and still starts', (t) => {
  if (spawnSync('python3', ['--version']).error) { t.skip('requires Python on the workspace host'); return; }
  codexRunner('not json');
});
