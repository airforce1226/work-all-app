'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { createHash } = require('node:crypto');
const remote = require('./remote');

const API = '/api/v1/code-agents';
const KINDS = ['claude', 'codex'];
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/;
const TOKEN = /^[a-zA-Z0-9_.~-]{20,512}$/;
const USER_CODE = /^[a-zA-Z0-9-]{4,32}$/;
const CODEX_EFFORT = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);

const CONFIG_PY = String.raw`
def is_ai_flow_config(path, kind, home):
    if kind not in ('claude', 'codex') or not path or not os.path.isabs(path):
        return False
    local = os.path.relpath(path, home)
    manual = '.aps-ai-flow/claude/claude' if kind == 'claude' else '.aps-ai-flow/codex'
    return local == manual or re.fullmatch(r'\.work-all/ai-flow/[0-9a-f]{24}/' + kind, local) is not None
`;

function modelNameOf(value) {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) return '';
  const clean = value.trim();
  return clean.length <= 128 ? clean : '';
}

function originOf(value) {
  try {
    const url = new URL(String(value).trim());
    if (url.protocol === 'https:' && url.hostname && !url.username && !url.password &&
        url.pathname === '/' && !url.search && !url.hash) return url.origin;
  } catch { /* the error below is suitable for the settings page */ }
  throw new Error('AI Flow의 HTTPS 주소를 입력하세요');
}

async function request(origin, endpoint, { body, token, signal, fetchImpl = globalThis.fetch } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  let response;
  try {
    const timeout = AbortSignal.timeout(12_000);
    response = await fetchImpl(`${originOf(origin)}${API}${endpoint}`, {
      method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body), redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('AI Flow에 연결할 수 없습니다. 주소와 네트워크를 확인하세요');
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error('AI Flow 이용 권한을 확인하거나 다시 연결하세요');
  }
  if (!response.ok) throw new Error('AI Flow 연결 응답을 확인할 수 없습니다');
  try { return await response.json(); } catch { throw new Error('AI Flow 연결 응답을 확인할 수 없습니다'); }
}

function auth(value) {
  if (!TOKEN.test(value?.access_token || '') || !Number.isFinite(Date.parse(value?.expires_at))) {
    throw new Error('AI Flow 연결 응답을 확인할 수 없습니다');
  }
  return { token: value.access_token, expiresAt: value.expires_at };
}

// The device-code approval in two steps, so a wait can outlive one process (lib/ai-flow-server.js keeps it in a file).
// name: how AI Flow lists the device (its 연결된 기기): the PC's link is 'work-all', the work server's own another.
// -> { deviceCode, code, url, interval (ms), expiresAt (ms, at most 600 s on) }
async function startPair(origin, { signal, fetchImpl, name = 'work-all', now = Date.now() } = {}) {
  const started = await request(origin, '/device/start', { signal, fetchImpl, body: { client: 'work-all', name } });
  if (!TOKEN.test(started?.device_code || '') || !USER_CODE.test(started?.user_code || '') ||
      !Number.isFinite(started.expires_in) || started.expires_in < 1) {
    throw new Error('AI Flow 연결 응답을 확인할 수 없습니다');
  }
  const url = new URL('/me/code-agents', originOf(origin));
  url.searchParams.set('code', started.user_code);
  return { deviceCode: started.device_code, code: started.user_code, url: url.href,
    interval: Math.max(1, Number(started.interval) || 5) * 1000, expiresAt: now + Math.min(started.expires_in, 600) * 1000 };
}

const NOT_APPROVED = 'AI Flow 연결을 승인하지 않았습니다. 이용 권한을 확인하세요';
// AI Flow's denied answer with reason not_approved: the person is not approved for code agents (the card and 설정
// match this text for [신청하러 가기]; the phone says it as is).
const NEEDS_APPROVAL = 'AI Flow에서 코드 에이전트 사용 승인이 필요합니다. 신청하고 관리자 승인을 받은 뒤 다시 연결하세요.';
// One look at a started approval: null while pending, { token, expiresAt } once approved; a refusal throws with
// denied: true (anything else thrown is the network or AI Flow failing, worth another look).
async function pollPair(origin, deviceCode, { signal, fetchImpl } = {}) {
  const next = await request(origin, '/device/token', { signal, fetchImpl, body: { device_code: deviceCode } });
  if (next?.status === 'approved') return auth(next);
  if (next?.status === 'denied' && next.reason === 'not_approved') throw Object.assign(new Error(NEEDS_APPROVAL), { denied: true });
  if (next?.status !== 'pending') throw Object.assign(new Error(NOT_APPROVED), { denied: true });
  return null;
}

// open(url, code): the approval page to show in the browser, and the code it shows for the person to compare.
async function pair(origin, { open, signal, fetchImpl, wait = delay, name = 'work-all' } = {}) {
  const started = await startPair(origin, { signal, fetchImpl, name });
  await open(started.url, started.code);
  while (Date.now() + started.interval < started.expiresAt && !signal?.aborted) {
    await wait(started.interval, undefined, { signal });
    const done = await pollPair(origin, started.deviceCode, { signal, fetchImpl });
    if (done) return done;
  }
  throw new Error('AI Flow 연결 시간이 지났습니다. 다시 연결하세요');
}

async function models(connection, fetchImpl) {
  const body = await request(connection.origin, '/connection', { token: connection.token, fetchImpl });
  if (body?.client !== 'work-all' || !Array.isArray(body.models)) {
    throw new Error('AI Flow 연결 응답을 확인할 수 없습니다');
  }
  return body.models.flatMap((m) => {
    if (!MODEL.test(m?.alias || '') || !Array.isArray(m.clients)) return [];
    const clients = KINDS.filter((kind) => m.clients.includes(kind));
    if (!clients.length) return [];
    const displayName = modelNameOf(m.display_name) || m.alias;
    return [{ alias: m.alias, displayName, clients }];
  });
}

async function monthlyUsage(connection, fetchImpl) {
  const body = await request(connection.origin, '/usage/monthly', { token: connection.token, fetchImpl });
  const amount = body?.cost_krw;
  if (typeof body?.month !== 'string' || !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(body.month) ||
      typeof amount !== 'string' || !/^\d+(?:\.\d{1,4})?$/.test(amount) || !Number.isFinite(Number(amount))) {
    throw new Error('AI Flow 연결 응답을 확인할 수 없습니다');
  }
  return { month: body.month, amountKrw: Number(amount) };
}

// One session covers every model the approval allows for the agent, so /model can switch among them; the model
// picked here is only where the agent starts. An APS-AI server that only knows single-model sessions gets one.
async function session(connection, client, model, fetchImpl) {
  if (!KINDS.includes(client) || !MODEL.test(model || '')) throw new Error('AI Flow에서 사용할 에이전트와 모델을 고르세요');
  const ask = (body) => request(connection.origin, '/session', { token: connection.token, body, fetchImpl });
  let issued;
  try {
    issued = await ask({ client });
  } catch {
    issued = await ask({ client, model });
  }
  return auth(issued);
}

function profileKey(connection) {
  return createHash('sha256').update(connection.origin).update('\0').update(connection.token).digest('hex').slice(0, 24);
}

// The teammate's CLI gets only the short-lived session bearer over a private FIFO. The bytes do not
// enter tmux commands, shell history, argument lists or token files. The long-lived device bearer stays on the PC.
const START_CLI = String.raw`
import base64, json, os, select, shutil, subprocess, sys, urllib.request

fifo, origin, kind, model, profile, exe, encoded_name, effort = sys.argv[1:]
# Never wait for the bearer forever: a launcher that gave up (or lost its connection) leaves no writer behind.
pipe = os.open(fifo, os.O_RDONLY | os.O_NONBLOCK)
token = os.read(pipe, 513).decode('ascii') if select.select([pipe], [], [], 30)[0] else ''
os.close(pipe)
if not token:
    sys.exit(1)
env = os.environ.copy()
env.update(WA_AI_FLOW_MODEL=model, WA_AI_FLOW_MODEL_NAME=base64.b64decode(encoded_name).decode())
base = origin + '/api/v1/code-agents'
config = os.path.expanduser('~/.work-all/ai-flow/' + profile + '/' + kind)
os.makedirs(config, mode=0o700, exist_ok=True)
CREDENTIAL_ENV = ('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
                  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
                  'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL')
for key in CREDENTIAL_ENV:
    env.pop(key, None)
MODEL_KEYS = ('ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL',
              'ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
              'ANTHROPIC_DEFAULT_HAIKU_MODEL')

def allowed_models():
    # The session's own model list: every model this approval allows the agent, as /model may pick them.
    try:
        request = urllib.request.Request(base + '/v1/models', headers={'Authorization': 'Bearer ' + token, 'User-Agent': 'work-all'})
        with urllib.request.urlopen(request, timeout=10) as response:
            data = json.loads(response.read(65536)).get('data', [])
        found = [(m['id'], str(m.get('display_name') or m['id'])[:80]) for m in data
                 if isinstance(m, dict) and isinstance(m.get('id'), str) and 0 < len(m['id']) <= 128]
    except Exception:
        found = []
    return found if any(alias == model for alias, _ in found) else [(model, model)]

# The runner's own provider: neither ~/.claude's settings nor the profile's may point the session elsewhere.
RUNNER_ENV = ('ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CONFIG_DIR',
              'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'ENABLE_TOOL_SEARCH')
CREDENTIAL_SETTINGS = ('apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'forceLoginMethod',
                       'forceLoginOrgUUID', 'fallbackModel')

# Everything of the account's own ~/.claude but its login reaches an AI Flow Claude, as in a regular session:
# its settings, rules, plugins, skills, hooks, auto memory and user MCP servers. Per profile stay the login
# state, transcripts, history and claude.ai's per-login sync (skills/synced, plugins/store ...). ~/.claude
# itself is only read, but for memory a profile kept before, which moves there. Nothing here stops a start.
HOME_CLAUDE = os.path.expanduser('~/.claude')
LINKED = ('CLAUDE.md', 'keybindings.json', '.omc-config.json', 'agents', 'commands', 'hooks', 'hud',
          'output-styles', 'rules', 'local-marketplaces', 'plugins/marketplaces', 'plugins/cache', 'plugins/data')
# Claude Code rewrites the plugin lists (by rename): a fresh copy each start keeps ~/.claude's untouched.
COPIED = ('plugins/installed_plugins.json', 'plugins/known_marketplaces.json')
# What came from ~/.claude last time, so a key or server removed there leaves the profile too.
FROM_HOME = 'wa-ai-flow-home.json'

def read_json(path):
    try:
        with open(path, encoding='utf-8-sig') as handle:
            data = json.load(handle)
    except FileNotFoundError:
        return {}
    except (OSError, ValueError, UnicodeError):
        return None
    return data if isinstance(data, dict) else None

def write_json(path, data):
    temporary = path + '.' + str(os.getpid())
    with open(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w', encoding='utf-8') as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
    os.replace(temporary, path)

def names(value):
    return [name for name in value if isinstance(name, str)] if isinstance(value, list) else []

def claude_settings(models, previous):
    # ~/.claude's settings.json over the profile's own keys (a key ~/.claude gave last time and dropped since
    # goes), then the /model picker, aliases and fallbacks kept inside the allowed models and the provider and
    # login keys taken out.
    path = os.path.join(config, 'settings.json')
    settings = read_json(path)
    if settings is None:
        if os.path.isfile(path):
            os.replace(path, path + '.bak')
        settings = {}
    home = read_json(os.path.join(HOME_CLAUDE, 'settings.json')) or {}
    for key in names(previous.get('settings')):
        settings.pop(key, None)
    settings.update(home)
    aliases = [alias for alias, _ in models]
    if settings.get('model') not in aliases:
        settings.pop('model', None)
    if isinstance(settings.get('env'), dict):
        settings['env'] = {key: value for key, value in settings['env'].items()
                           if key not in MODEL_KEYS + CREDENTIAL_ENV + RUNNER_ENV}
    for key in CREDENTIAL_SETTINGS:
        settings.pop(key, None)
    try:
        plugin_dirs = outside_plugins(settings)
    except Exception:
        plugin_dirs = []
    settings.update(availableModels=aliases, switchModelsOnFlag=False,
                    modelPicker={'replaceBuiltInOptions': True,
                                 'options': [{'model': alias, 'label': name} for alias, name in models]})
    write_json(path, settings)
    return plugin_dirs, sorted(home)

def outside_plugins(settings):
    # A plugin from claude.ai's plugin directory (superpowers ...) loads only with a claude.ai login, which an
    # AI Flow session has not: an enabled plugin whose marketplace ~/.claude does not know is taken out of
    # enabledPlugins and loaded from its install with --plugin-dir instead.
    enabled = settings.get('enabledPlugins')
    installed = (read_json(os.path.join(HOME_CLAUDE, 'plugins', 'installed_plugins.json')) or {}).get('plugins')
    if not isinstance(enabled, dict) or not isinstance(installed, dict):
        return []
    known = set(read_json(os.path.join(HOME_CLAUDE, 'plugins', 'known_marketplaces.json')) or {})
    if isinstance(settings.get('extraKnownMarketplaces'), dict):
        known.update(settings['extraKnownMarketplaces'])
    found = []
    for key, on in list(enabled.items()):
        if on is not True or not isinstance(key, str) or key.rpartition('@')[2] in known:
            continue
        entries = installed.get(key)
        entries = [entry for entry in (entries if isinstance(entries, list) else []) if isinstance(entry, dict)
                   and isinstance(entry.get('installPath'), str) and os.path.isabs(entry['installPath'])
                   and os.path.isfile(os.path.join(entry['installPath'], '.claude-plugin', 'plugin.json'))]
        entries.sort(key=lambda entry: entry.get('scope') != 'user')
        if entries:
            del enabled[key]
            found += ['--plugin-dir', entries[0]['installPath']]
    return found

def set_aside(rel):
    # What the profile had where ~/.claude's goes now: kept in wa-ai-flow-backup, never deleted.
    kept = backup = os.path.join(config, 'wa-ai-flow-backup', rel)
    n = 0
    while os.path.lexists(kept):
        n += 1
        kept = backup + '.' + str(n)
    os.makedirs(os.path.dirname(kept), exist_ok=True)
    os.rename(os.path.join(config, rel), kept)

def link(rel):
    mine, theirs = os.path.join(config, rel), os.path.join(HOME_CLAUDE, rel)
    if not os.path.lexists(theirs) or (os.path.islink(mine) and os.readlink(mine) == theirs):
        return
    if os.path.islink(mine):
        os.unlink(mine)
    elif os.path.lexists(mine):
        set_aside(rel)
    os.makedirs(os.path.dirname(mine), exist_ok=True)
    temporary = mine + '.wa-link-' + str(os.getpid())
    os.symlink(theirs, temporary)
    os.replace(temporary, mine)

def copy(rel):
    mine, theirs = os.path.join(config, rel), os.path.join(HOME_CLAUDE, rel)
    if not os.path.isfile(theirs):
        return
    os.makedirs(os.path.dirname(mine), exist_ok=True)
    temporary = mine + '.wa-copy-' + str(os.getpid())
    shutil.copyfile(theirs, temporary)
    os.replace(temporary, mine)

def listing(path):
    try:
        return os.listdir(path)
    except OSError:
        return []

def move_memory(mine, theirs):
    # Memory a profile kept before joins the account's: a project ~/.claude has none for moves whole, else
    # the files ~/.claude lacks move over; the rest is set aside with the folder by link().
    if os.path.islink(mine) or not os.path.isdir(mine):
        return
    if not os.path.lexists(theirs):
        os.makedirs(os.path.dirname(theirs), exist_ok=True)
        shutil.move(mine, theirs)
        return
    for name in listing(mine):
        if not os.path.lexists(os.path.join(theirs, name)):
            shutil.move(os.path.join(mine, name), os.path.join(theirs, name))

def share_home(previous):
    if not os.path.isdir(HOME_CLAUDE) or os.path.realpath(HOME_CLAUDE) == os.path.realpath(config):
        return []
    items = list(LINKED) + ['skills/' + name for name in listing(os.path.join(HOME_CLAUDE, 'skills')) if name != 'synced']
    for slug in sorted(set(listing(os.path.join(HOME_CLAUDE, 'projects'))) | set(listing(os.path.join(config, 'projects')))):
        rel = os.path.join('projects', slug, 'memory')
        try:
            move_memory(os.path.join(config, rel), os.path.join(HOME_CLAUDE, rel))
        except OSError:
            continue
        if os.path.isdir(os.path.join(HOME_CLAUDE, rel)):
            items.append(rel)
    for rel in items:
        try:
            link(rel)
        except OSError:
            pass
    for rel in COPIED:
        try:
            copy(rel)
        except OSError:
            pass
    # A link to what ~/.claude no longer has (a removed skill ...) goes.
    stale = list(LINKED) + ['skills/' + name for name in listing(os.path.join(config, 'skills'))]
    stale += [os.path.join('projects', slug, 'memory') for slug in listing(os.path.join(config, 'projects'))]
    for rel in stale:
        mine = os.path.join(config, rel)
        if os.path.islink(mine) and os.readlink(mine).startswith(HOME_CLAUDE + '/') and not os.path.exists(mine):
            try:
                os.unlink(mine)
            except OSError:
                pass
    servers = (read_json(os.path.expanduser('~/.claude.json')) or {}).get('mcpServers')
    servers = servers if isinstance(servers, dict) else {}
    path = os.path.join(config, '.claude.json')
    state = read_json(path)
    if state is not None:
        mine = state.get('mcpServers') if isinstance(state.get('mcpServers'), dict) else {}
        merged = {name: value for name, value in mine.items() if name not in names(previous.get('mcpServers'))}
        merged.update(servers)
        if merged != mine:
            state['mcpServers'] = merged
            try:
                write_json(path, state)
            except OSError:
                return sorted(set(names(previous.get('mcpServers'))) | set(servers))
    return sorted(servers)

def from_home():
    previous = read_json(os.path.join(config, FROM_HOME)) or {}
    record = dict(previous)
    try:
        record['mcpServers'] = share_home(previous)
    except Exception:
        pass
    try:
        plugin_dirs, record['settings'] = claude_settings(models, previous)
    except Exception:
        plugin_dirs = []
    if record != previous:
        try:
            write_json(os.path.join(config, FROM_HOME), record)
        except OSError:
            pass
    return plugin_dirs

def codex_catalog(models):
    # Codex's /model lists its own bundled catalog, models this approval does not allow among them (AI Flow
    # then answers 403). The session gets that catalog cut down to the allowed models; one Codex does not know
    # stays off the list (it still starts with --model). A Codex without the catalog keeps its own list.
    try:
        found = subprocess.run([exe, 'debug', 'models', '--bundled'], env=env, cwd=config, timeout=20,
                               stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        catalog = json.loads(found.stdout) if found.returncode == 0 else None
        if not isinstance(catalog, dict) or not isinstance(catalog.get('models'), list):
            return []
        allowed = {alias for alias, _ in models}
        kept = [m for m in catalog['models'] if isinstance(m, dict) and m.get('slug') in allowed]
        if not kept:
            return []
        target = os.path.join(config, 'wa-ai-flow-models.json')
        with open(target + '.tmp', 'w', encoding='utf-8') as handle:
            json.dump(dict(catalog, models=kept), handle)
        os.replace(target + '.tmp', target)
        return ['-c', 'model_catalog_json=' + json.dumps(target)]
    except Exception:
        return []

def family(aliases, name):
    return next((alias for alias in aliases if name in alias.lower()), model)

if kind == 'claude':
    models = allowed_models()
    plugin_dirs = from_home()
    aliases = [alias for alias, _ in models]
    for key in MODEL_KEYS:
        env.pop(key, None)
    env.update(CLAUDE_CONFIG_DIR=config, ANTHROPIC_BASE_URL=base, ANTHROPIC_AUTH_TOKEN=token,
               CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1', ENABLE_TOOL_SEARCH='false', ANTHROPIC_MODEL=model,
               CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD='1',
               # The input's own terminal cursor, as a claude.ai login turns on by its feature flag: without it the
               # cursor stays hidden and work-all's Korean IME preview has to follow tmux's cursor instead, which jumps.
               CLAUDE_CODE_NATIVE_CURSOR='1',
               ANTHROPIC_DEFAULT_FABLE_MODEL=family(aliases, 'fable'),
               ANTHROPIC_DEFAULT_OPUS_MODEL=family(aliases, 'opus'),
               ANTHROPIC_DEFAULT_SONNET_MODEL=family(aliases, 'sonnet'),
               ANTHROPIC_DEFAULT_HAIKU_MODEL=family(aliases, 'haiku'))
    # Only user settings load, so a project's settings.json cannot point the session elsewhere; the project's
    # CLAUDE.md still reaches the model through the folder added as "." (the pane's own folder).
    args = ['claude', '--permission-mode', 'bypassPermissions', '--setting-sources', 'user', '--add-dir', '.',
            *plugin_dirs, '--model', model]
else:
    env.update(CODEX_HOME=config, WA_AI_FLOW_SESSION_TOKEN=token)
    args = ['codex', '--dangerously-bypass-approvals-and-sandbox', '--model', model,
            *codex_catalog(allowed_models()),
            '-c', 'model_provider="work_all_ai_flow"',
            '-c', 'web_search="disabled"',
            '-c', 'features.multi_agent=false',
            '-c', 'features.goals=false',
            # Codex 0.177 adds its own thread and worktree tools (namespace mcp__codex_tui) to every request, and
            # AI Flow refuses a request with tools it does not run itself (400, bad_request:tools).
            # A disabled server of the same name takes its place; older Codex never starts it.
            '-c', 'mcp_servers.codex_tui.command="false"',
            '-c', 'mcp_servers.codex_tui.enabled=false',
            '-c', 'model_providers.work_all_ai_flow.name="AI Flow"',
            '-c', 'model_providers.work_all_ai_flow.base_url=' + json.dumps(base + '/v1'),
            '-c', 'model_providers.work_all_ai_flow.env_key="WA_AI_FLOW_SESSION_TOKEN"',
            '-c', 'model_providers.work_all_ai_flow.wire_api="responses"',
            '-c', 'model_providers.work_all_ai_flow.requires_openai_auth=false',
            '-c', 'model_providers.work_all_ai_flow.supports_websockets=false',
            '-c', 'shell_environment_policy.exclude=["WA_AI_FLOW_SESSION_TOKEN"]']
    if effort:
        args.extend(['-c', 'model_reasoning_effort=' + json.dumps(effort)])
os.execve(exe, args, env)
`;

// Follow the live selected pane, including nested folders, without sending keys to it.
const SOURCE_PY = String.raw`
def tmux(*args):
    return subprocess.check_output(['tmux', *args], text=True, stderr=subprocess.DEVNULL, timeout=3)

def flow_provider(pid, kind, argv, origin, home):
    config = proc_env(pid, 'CLAUDE_CONFIG_DIR' if kind == 'claude' else 'CODEX_HOME')
    if not is_ai_flow_config(config, kind, home):
        return False
    base = origin + '/api/v1/code-agents'
    if kind == 'claude':
        return proc_env(pid, 'ANTHROPIC_BASE_URL') == base
    args = {value for i, value in enumerate(argv) if i and argv[i - 1] == '-c'}
    for provider in ('work_all_ai_flow', 'aps_ai_flow'):
        if ('model_provider=' + json.dumps(provider) in args and
                'model_providers.' + provider + '.base_url=' + json.dumps(base + '/v1') in args):
            return True
    return False

def source_directory(v, home):
    source = v['source']
    pane = source['pane']
    target = '=%s:%d' % (v['session'], source['window'])
    window = tmux('display-message', '-p', '-t', target, '#{window_id}').strip()
    shown = '\t'.join((source['tty'], pane, window))
    fmt = '\t'.join(('#{client_tty}', '#{pane_id}', '#{window_id}'))
    if shown not in tmux('list-clients', '-F', fmt).splitlines():
        fail('source')
    location = tmux('display-message', '-p', '-t', pane,
                    '#{window_id} #{pane_pid} #{pane_active} #{pane_dead}').split()
    if len(location) != 4 or location[0] != window or location[2:] != ['1', '0']:
        fail('source')
    shell = int(location[1])
    _, group, foreground = stat(shell)
    if foreground <= 0:
        fail('source')
    kids = {}
    for entry in os.scandir('/proc'):
        if not entry.name.isdecimal():
            continue
        pid = int(entry.name)
        try:
            if entry.stat().st_uid == os.getuid():
                parent, pgrp, _ = stat(pid)
                kids.setdefault(parent, []).append((pid, pgrp))
        except (OSError, ValueError, IndexError):
            continue
    todo = [(shell, group)]
    while todo:
        pid, pgrp = todo.pop()
        if pgrp == foreground:
            try:
                with open('/proc/%d/cmdline' % pid, 'rb') as command:
                    argv = [os.fsdecode(arg) for arg in command.read(1 << 20).split(b'\0')]
                if agent_kind(pid, argv) == v['kind'] and flow_provider(pid, v['kind'], argv, v['origin'], home):
                    directory = tmux('display-message', '-p', '-t', pane, '#{pane_current_path}').rstrip('\n')
                    if (os.path.isabs(directory) and not any(c in directory for c in ('#{', '\n', '\r'))
                            and os.path.isdir(directory) and shown in tmux('list-clients', '-F', fmt).splitlines()):
                        return directory
                    fail('source')
            except OSError:
                pass
        todo.extend(kids.get(pid, ()))
    fail('source')
`;

// 사용량 card click (start here): the active pane of the chosen window, at a shell prompt of this account (the
// same checks as remote.runHereScript), gets the runner as a line that names only a private runner file, the
// FIFO and the model: the bearer still goes over the FIFO, never into the typed line or tmux. The agent runs in
// that shell, which comes back when it ends, as with a subscription card.
const HERE_PY = String.raw`
import re, shlex

HERE_SHELLS = tuple(json.loads(${JSON.stringify(JSON.stringify(remote.SHELLS))}))

def busy(what):
    print('WA_AI_FLOW_BUSY=' + (what or '?')[:40])
    sys.exit(0)

def here_stat(pid):
    fields = open('/proc/%d/stat' % pid).read().rsplit(')', 1)[1].split()
    return int(fields[2]), int(fields[5])

def run_here(v, private, fifo, exe, encoded_name):
    target = '=%s:%d' % (v['session'], v['here'])
    shown = subprocess.run(['tmux', 'display-message', '-p', '-t', target,
                            '#{pane_id} #{pane_pid} #{pane_in_mode} #{pane_current_command}'],
                           capture_output=True, text=True)
    parts = shown.stdout.rstrip('\n').split(' ', 3)
    if shown.returncode or len(parts) != 4 or not re.fullmatch(r'%\d+', parts[0]) or not parts[1].isdecimal():
        fail('gone')
    pane, pid, mode, command = parts[0], int(parts[1]), parts[2], parts[3]
    if mode != '0':
        busy('copy-mode')
    if command not in HERE_SHELLS:
        busy(command)
    try:
        if os.stat('/proc/%d' % pid).st_uid != os.getuid():
            fail('user')
        group, foreground = here_stat(pid)
    except (OSError, ValueError, IndexError):
        fail('gone')
    if group != foreground:
        try:
            busy(open('/proc/%d/comm' % foreground).read().strip())
        except OSError:
            busy('?')
    try:
        runner = os.path.join(private, 'start.py')
        with open(os.open(runner, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w', encoding='utf-8') as file:
            file.write(v['runner'])
        # -I: the shell's PYTHONPATH/PYTHONHOME do not reach the runner (it still passes the shell's environment on).
        line = ' ' + ' '.join(shlex.quote(arg) for arg in (sys.executable, '-I', runner, fifo, v['origin'], v['kind'],
                                                            v['model'], v['profile'], exe, encoded_name, v['effort']))
        for keys in (['C-e', 'C-u'], ['-l', line], ['Enter']):
            subprocess.run(['tmux', 'send-keys', '-t', pane, *keys], check=True, capture_output=True)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            try:
                fd = os.open(fifo, os.O_WRONLY | os.O_NONBLOCK)
            except OSError as error:
                if error.errno != errno.ENXIO:
                    raise
                time.sleep(0.05)
                continue
            with os.fdopen(fd, 'wb') as pipe:
                pipe.write(v['token'].encode('ascii'))
            print('WA_HERE_OK')
            return
    except (OSError, subprocess.SubprocessError):
        pass
    fail('here')
`;

// The phone's AI 칸 추가 on AI Flow: the window's active pane is split as remote.agentPaneScript splits it (side by
// side when wide, at most MAX_PANES panes) and the new pane runs the agent, which ends with it like a new window's.
const SPLIT_PY = String.raw`
import re

def split_pane(v, fifo, exe, encoded_name):
    target = '=%s:%d' % (v['session'], v['split'])
    shown = subprocess.run(['tmux', 'display-message', '-p', '-t', target,
                            '#{pane_id} #{pane_width} #{pane_height} #{window_panes}'], capture_output=True, text=True)
    parts = shown.stdout.split()
    if shown.returncode or len(parts) != 4 or not re.fullmatch(r'%\d+', parts[0]) or not all(p.isdecimal() for p in parts[1:]):
        fail('gone')
    width, height, panes = int(parts[1]), int(parts[2]), int(parts[3])
    if panes >= ${remote.MAX_PANES}:
        fail('full')
    side = '-h' if width * 10 >= height * 25 else '-v'
    made = subprocess.run(['tmux', 'split-window', side, '-d', '-P', '-F', '#{pane_id}', '-t', parts[0], '-c', '#{pane_current_path}',
                           sys.executable, '-c', v['runner'], fifo, v['origin'], v['kind'], v['model'], v['profile'], exe,
                           encoded_name, v['effort']], capture_output=True, text=True)
    pane = made.stdout.strip()
    if made.returncode or not re.fullmatch(r'%\d+', pane):
        fail('small')
    deadline = time.monotonic() + 5
    try:
        while time.monotonic() < deadline:
            try:
                fd = os.open(fifo, os.O_WRONLY | os.O_NONBLOCK)
            except OSError as error:
                if error.errno != errno.ENXIO:
                    raise
                time.sleep(0.05)
                continue
            with os.fdopen(fd, 'wb') as pipe:
                pipe.write(v['token'].encode('ascii'))
            print('WA_PANE=' + pane)
            return
    except OSError:
        pass
    subprocess.run(['tmux', 'kill-pane', '-t', pane], capture_output=True)
    fail('window')
`;

const REMOTE = String.raw`
import base64, errno, json, os, shutil, subprocess, sys, tempfile, time, urllib.error, urllib.request

class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args):
        return None

def fail(code):
    print('WA_AI_FLOW_ERR=' + code)
    sys.exit(0)

def start(v):
    session, directory, main, kind, model = (v.get(k) for k in ('session', 'directory', 'main', 'kind', 'model'))
    home = os.path.expanduser('~')
    os.environ['PATH'] = home + '/.local/bin:' + home + '/.local/share/node/bin:' + os.environ.get('PATH', '')
    exe = shutil.which(kind)
    if not exe:
        fail('cli')
    # Python's own User-Agent (Python-urllib) is what Cloudflare's browser check in front of AI Flow refuses (403,
    # error 1010), which read as no access on every PC outside the company; the runner sends the same name.
    request = urllib.request.Request(v['origin'] + '/api/v1/code-agents/v1/models',
                                    headers={'Authorization': 'Bearer ' + v['token'], 'User-Agent': 'work-all'})
    try:
        with urllib.request.build_opener(NoRedirects()).open(request, timeout=8) as response:
            models = json.loads(response.read(65536)).get('data', [])
        if not any(m.get('id') == model for m in models):
            fail('model')
    except urllib.error.HTTPError as error:
        fail('model' if error.code in (401, 403) else 'network')
    except (OSError, ValueError):
        fail('network')
    if v.get('source'):
        try:
            directory = source_directory(v, home)
        except (OSError, ValueError, IndexError, subprocess.SubprocessError):
            fail('source')
    with tempfile.TemporaryDirectory(prefix='wa-ai-flow-') as private:
        fifo = os.path.join(private, 'credential')
        os.mkfifo(fifo, 0o600)
        encoded_name = base64.b64encode((v['modelName'] or model).encode()).decode('ascii')
        if v.get('here') is not None:
            run_here(v, private, fifo, exe, encoded_name)
            return
        if v.get('split') is not None:
            split_pane(v, fifo, exe, encoded_name)
            return
        target = '=' + session
        if subprocess.run(['tmux', 'has-session', '-t', target], capture_output=True).returncode:
            if v.get('source') or not main:
                fail('source' if v.get('source') else 'window')
            subprocess.run(['tmux', 'new-session', '-d', '-s', session, '-n', 'shell', '-c', main],
                           check=True, capture_output=True)
        launched = subprocess.run(['tmux', 'new-window', '-d', '-P', '-F', '#{window_index} #{window_id}',
                                  '-t', target + ':', '-n', 'AI Flow ' + kind,
                                  '-c', directory or '#{session_path}', sys.executable, '-c', v['runner'],
                                  fifo, v['origin'], kind, model, v['profile'], exe, encoded_name, v['effort']],
                                  check=True, capture_output=True, text=True)
        index, window_id = launched.stdout.strip().split()
        deadline = time.monotonic() + 5
        try:
            while time.monotonic() < deadline:
                try:
                    fd = os.open(fifo, os.O_WRONLY | os.O_NONBLOCK)
                except OSError as error:
                    if error.errno != errno.ENXIO:
                        raise
                    time.sleep(0.05)
                    continue
                with os.fdopen(fd, 'wb') as pipe:
                    pipe.write(v['token'].encode('ascii'))
                print('WA_WIN=' + index)
                return
        except OSError:
            pass
        subprocess.run(['tmux', 'kill-window', '-t', window_id], capture_output=True)
        fail('window')
`;

// here: a window index of the session to start in (its active pane, at a shell prompt) instead of a new window.
// split: a window index of the session whose active pane is split for the agent (the phone's AI 칸 추가).
function launchScript({ session: sessionName, main, directory, kind, model, modelName, origin, token, profile, source, effort = null, here = null, split = null }) {
  remote.checkTarget(sessionName);
  if ((main && !remote.isSafeName(main)) || (directory && !remote.isSafeName(directory)) ||
      !KINDS.includes(kind) || !MODEL.test(model || '') || !TOKEN.test(token || '') || !/^[0-9a-f]{24}$/.test(profile) ||
      (effort != null && (kind !== 'codex' || !CODEX_EFFORT.has(effort)))) {
    throw new Error('AI Flow 실행 설정을 확인하세요');
  }
  if (source && (!/^\/dev\/[A-Za-z0-9_./-]{1,100}$/.test(source.tty || '') || !/^%\d{1,10}$/.test(source.pane || '') ||
      !Number.isSafeInteger(source.window) || source.window < 0)) {
    throw new Error('선택한 AI Flow 작업 창을 다시 확인해 주세요');
  }
  if (here != null && (source || !Number.isSafeInteger(here) || here < 0)) throw new Error('AI Flow 실행 설정을 확인하세요');
  if (split != null && (source || here != null || !Number.isSafeInteger(split) || split < 0)) throw new Error('AI Flow 실행 설정을 확인하세요');
  const input = JSON.stringify({ session: sessionName, main, directory, kind, model, modelName: modelNameOf(modelName),
    origin: originOf(origin), token, profile, source, effort: effort || '', here, split, runner: START_CLI });
  const validation = (source ? `\nimport re\n${require('./agents').PROC_PY}\n${SOURCE_PY}` : '') + (here != null ? `\n${HERE_PY}` : '') +
    (split != null ? `\n${SPLIT_PY}` : '');
  return `set +x\ncommand -v python3 >/dev/null || { echo WA_AI_FLOW_ERR=python; exit 0; }\npython3 - <<'WA_AI_FLOW_PY'\n${REMOTE}${validation}\ntry:\n    start(json.loads(${JSON.stringify(input)}))\nexcept Exception:\n    fail('window')\nWA_AI_FLOW_PY\n`;
}

const LAUNCH_ERRORS = {
  cli: '작업 서버에 선택한 에이전트를 먼저 설치하세요',
  model: 'AI Flow 이용 권한을 확인하거나 다시 연결하세요',
  network: '작업 서버에서 AI Flow에 연결할 수 없습니다',
  python: '작업 서버에 AI Flow 실행에 필요한 프로그램이 없습니다',
  source: '선택한 AI Flow 작업 창을 다시 확인해 주세요',
  window: 'AI Flow 작업 창을 열 수 없습니다',
  gone: '창이 닫혔습니다',
  user: '다른 계정의 창에서는 시작할 수 없습니다',
  here: '이 창에서 AI Flow를 시작하지 못했습니다',
  full: `한 창에는 칸을 ${remote.MAX_PANES}개까지 둘 수 있습니다`,
  small: '창이 너무 작아 더 나눌 수 없습니다',
};

function windowIndex(out) {
  const found = /^WA_WIN=(\d+)$/m.exec(out);
  if (found) return Number(found[1]);
  const error = /^WA_AI_FLOW_ERR=([a-z]+)$/m.exec(out)?.[1];
  throw new Error(LAUNCH_ERRORS[error] || LAUNCH_ERRORS.window);
}

// A split start (launchScript split): the new pane's id ('%31'), or an error in words.
function paneOf(out) {
  const found = /^WA_PANE=(%\d+)$/m.exec(out);
  if (found) return found[1];
  const error = /^WA_AI_FLOW_ERR=([a-z]+)$/m.exec(out)?.[1];
  throw new Error(LAUNCH_ERRORS[error] || LAUNCH_ERRORS.window);
}

// A start here: { ok: true }, { ok: false, busy: '<command>' } when the pane runs something, or an error.
function hereResult(out) {
  if (/^WA_HERE_OK$/m.test(out)) return { ok: true };
  const busy = /^WA_AI_FLOW_BUSY=(.*)$/m.exec(out);
  if (busy) return { ok: false, busy: busy[1].trim().slice(0, 40) };
  const error = /^WA_AI_FLOW_ERR=([a-z]+)$/m.exec(out)?.[1];
  throw new Error(LAUNCH_ERRORS[error] || LAUNCH_ERRORS.here);
}

module.exports = { CONFIG_PY, START_CLI, MODEL, TOKEN, modelNameOf, originOf, startPair, pollPair, pair, models, monthlyUsage, session, profileKey, launchScript, windowIndex, paneOf, hereResult };
