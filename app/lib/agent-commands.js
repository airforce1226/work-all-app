'use strict';

const { isSafeName } = require('./remote');
const { isAgent } = require('./agentchat');
const { runVia } = require('./registry');

// Query the CLI in the same working directory and account as the chat. Keep raw SDK responses on
// the server: Claude's initialize response includes account data and MCP status can include credentials.
const PROBE = String.raw`
import asyncio, json, os, re, signal, sys

def label(value, limit=350):
    return ' '.join(value.split())[:limit] if isinstance(value, str) else ''

def command(item, prefix, servers):
    name = item.get('name', '')
    mcp = prefix == '/' and name.endswith(' (MCP)')
    if mcp:
        display = name[:-6]
        host = next((s for s in servers if display.startswith(s + ':')), '')
        if not host:
            host, _, prompt = display.rpartition(':')
        else:
            prompt = display[len(host) + 1:]
        if not host or not prompt:
            return None
        # Non-interactive Claude requires the qualified prompt name, rather than the TUI label.
        name = 'mcp__' + re.sub(r'[^A-Za-z0-9_-]', '_', host) + '__' + prompt
    if not name or len(name) > 160 or name.startswith(('/', '$')) or '\n' in name or '\r' in name:
        return None
    return dict(name=prefix + name, description=label(item.get('menuDescription') or item.get('description')),
                hint=label(item.get('argumentHint')), mcp=mcp)

def server(item, claude):
    tools = item.get('tools') or []
    if isinstance(tools, dict):
        tools = tools.values()
    status = item.get('status', '') if claude else (
        'connected' if item.get('serverInfo') or tools else
        'needs-auth' if item.get('authStatus') == 'notLoggedIn' else
        'failed' if item.get('toolsError') else '')
    return dict(name=label(item.get('name'), 160), status=label(status, 40), tools=[
        dict(name=label(tool.get('name'), 160), description=label(tool.get('description')))
        for tool in list(tools)[:200] if tool.get('name')])

async def probe(agent):
    claude = agent == 'claude'
    args = ['claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
            '--verbose', '--no-session-persistence'] if claude else ['codex', 'app-server']
    proc = await asyncio.create_subprocess_exec(*args, stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, start_new_session=True,
        limit=8 * 1024 * 1024)
    commands = None
    servers = None
    responses = {}

    async def read():
        nonlocal commands
        while line := await proc.stdout.readline():
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if claude:
                if message.get('subtype') == 'commands_changed':
                    commands = message['commands']
                response = message.get('response') or {}
                key = response.get('request_id')
                if key is not None:
                    responses[key] = response.get('response')
            elif 'result' in message or 'error' in message:
                responses[message.get('id')] = message.get('result')

    async def send(message):
        proc.stdin.write((json.dumps(message) + '\n').encode())
        await proc.stdin.drain()

    def control(key, subtype):
        return dict(type='control_request', request_id=key, request=dict(subtype=subtype))

    async def receive(key, seconds=5):
        deadline = asyncio.get_running_loop().time() + seconds
        while key not in responses and not reader.done() and asyncio.get_running_loop().time() < deadline:
            await asyncio.sleep(0.05)
        return responses.pop(key, None)

    reader = asyncio.create_task(read())
    try:
        if claude:
            await send(control('init', 'initialize'))
            init = await receive('init', 8)
            if init is not None:
                if commands is None:
                    commands = init.get('commands')
                # MCP prompt commands can arrive after initialize, while stdio/HTTP servers connect.
                for attempt in range(6):
                    key = 'mcp-' + str(attempt)
                    await send(control(key, 'mcp_status'))
                    status = await receive(key, 0.75)
                    if status is not None:
                        servers = status.get('mcpServers')
                        if servers is not None and not any(s.get('status') == 'pending' for s in servers):
                            break
                    await asyncio.sleep(0.35)
        else:
            await send(dict(method='initialize', id=0, params=dict(clientInfo=dict(name='work-all', version='1'))))
            if await receive(0, 8) is not None:
                await send(dict(method='initialized'))
                await send(dict(method='skills/list', id=1, params=dict(cwds=[os.getcwd()])))
                await send(dict(method='mcpServerStatus/list', id=2, params=dict(limit=200, detail='toolsAndAuthOnly')))
                skills = await receive(1)
                if skills is not None:
                    commands = [s for row in skills['data'] for s in row['skills'] if s.get('enabled') is not False]
                status = await receive(2)
                if status is not None:
                    servers = status['data']
    except (BrokenPipeError, ConnectionResetError):
        pass
    finally:
        proc.stdin.close()
        try:
            await asyncio.wait_for(proc.wait(), 0.5)
        except asyncio.TimeoutError:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await proc.wait()
        reader.cancel()
        await asyncio.gather(reader, return_exceptions=True)

    prefix = '/' if claude else '$'
    # Claude also reports host-only commands, such as /model, which don't apply to a per-message chat.
    names = sorted((s['name'] for s in (servers or [])), key=len, reverse=True) if claude else []
    rows = [command(c, prefix, names) for c in (commands or [])[:1000] if not (claude and c.get('builtin'))]
    return dict(commands=None if commands is None else [c for c in rows if c],
                servers=None if servers is None else [server(s, claude) for s in servers[:200]])

try:
    print('WA_COMMANDS=' + json.dumps(asyncio.run(probe(sys.argv[1]))))
except FileNotFoundError:
    print('WA_COMMANDS_MISSING')
`;

const quote = (s) => "'" + s.replace(/'/g, "'\\''") + "'";

function commandScript(dir, agent) {
  if (!isAgent(agent)) throw new Error('unknown agent');
  if (!isSafeName(dir) || !dir.startsWith('/')) throw new Error('path has characters outside the safe set');
  return 'export PATH="$HOME/.local/bin:$HOME/.local/share/node/bin:$PATH"\n' +
    `cd ${quote(dir)} 2>/dev/null || exit 1\nexec python3 -c ${quote(PROBE)} ${agent}\n`;
}

async function readCommands(launch, dir, agent) {
  const { file, args } = launch;
  const out = await runVia({ file, args: [...args, 'sh'] }, commandScript(dir, agent), 30000)
    .catch(() => { throw new Error('서버에서 명령 목록을 읽지 못했습니다'); });
  const line = out.split(/\r?\n/).find((s) => s.startsWith('WA_COMMANDS='));
  if (!line) {
    if (/^WA_COMMANDS_MISSING$/m.test(out)) throw new Error('서버에 선택한 AI 프로그램이 설치되어 있지 않습니다');
    throw new Error('서버에서 명령 목록을 읽지 못했습니다');
  }
  return JSON.parse(line.slice('WA_COMMANDS='.length));
}

module.exports = { commandScript, readCommands };
