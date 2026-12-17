// Fresh plan usage and limit-reset coupons of each registered agent, asked of the services themselves (the
// usage cards' ↻, the first read and every 10 minutes; lib/usage.js reads only what running agents leave in files):
// - Claude (per config folder): GET /api/oauth/usage?cedar_ember=1 with the folder's OAuth token, as Claude
//   Code's /limit-reset does. cedar_ember is its reset-coupon block (grants). A coupon is used with
//   POST /api/organizations/<org>/reset_rate_limits {program: cedar_ember, grant_id, request_id}.
// - Codex (per CODEX_HOME): the official `codex app-server` over stdio (newline-delimited JSON-RPC):
//   initialize, account/rateLimits/read (rateLimitResetCredits), account/rateLimitResetCredit/consume.
// - A shared login (a setup-token, which the usage call refuses): the official CLI's rate_limit_event of a tiny
//   claude -p, at most every 10 minutes per folder through a cache file (shared_read).
// Everything runs on the server in python3 over an ssh exec of its own: tokens are read there, never leave it
// and are never on a command line. An OAuth token is never refreshed here (a rotated refresh token would log
// out the Claude that holds it): an expired one is reported and skipped. Each line out is
// WA_LIVE (read) or WA_CLAIM (use)<TAB>kind<TAB>folder<TAB>json, with nothing secret in it.
'use strict';
const remote = require('./remote');

const READ_TIMEOUT_MS = 50000; // the python bounds itself at 40 s
const CLAIM_TIMEOUT_MS = 60000; // a claim: 25 s (Claude) / 30 s (Codex), then a fresh read is separate
const GRANT_RE = /^[a-z0-9_-]{1,40}$/; // Claude Code's own check of a grant id before a claim
const CREDIT_RE = /^[A-Za-z0-9_-]{1,100}$/;
const REQUEST_RE = /^[A-Za-z0-9_-]{1,64}$/;

// WA_LIMITS_TEST_API: tests point the Claude calls at a fake server, accepted only on 127.0.0.1 so a stray
// variable cannot send a token elsewhere.
const PY = String.raw`import base64, hashlib, json, os, re, select, shutil, signal, socket, subprocess, sys, threading, time, urllib.error, urllib.request
from datetime import datetime, timezone
HOME = os.path.expanduser('~')
API = 'https://api.anthropic.com'
if re.match(r'^http://127\.0\.0\.1:\d{1,5}$', os.environ.get('WA_LIMITS_TEST_API', '')):
    API = os.environ['WA_LIMITS_TEST_API']
DIR_RE = re.compile(r'^\.[A-Za-z0-9._-]{1,40}$')
CLI_FALLBACK = '2.1.332'
lock = threading.Lock()


def emit(tag, kind, folder, obj):
    with lock:
        sys.stdout.write('%s\t%s\t%s\t%s\n' % (tag, kind, folder, json.dumps(obj, separators=(',', ':'))))
        sys.stdout.flush()


def short(e):
    return (type(e).__name__ + ': ' + str(e))[:160]


def read_json(p, cap=16 << 20):
    with open(p, 'rb') as f:
        b = f.read(cap + 1)
    if len(b) > cap:
        raise ValueError('too big')
    return json.loads(b)


def claude_token(folder):
    try:
        c = read_json(os.path.join(HOME, folder, '.credentials.json'), 1 << 20)
    except FileNotFoundError:
        return None, 'nologin'
    except Exception:
        return None, 'unreadable'
    o = c.get('claudeAiOauth') if isinstance(c, dict) else None
    tok = o.get('accessToken') if isinstance(o, dict) else None
    if not isinstance(tok, str) or not tok:
        return None, 'nologin'
    if o.get('refreshToken') is None and o.get('scopes') == ['user:inference']:
        # The work server's shared login (server/wa-shared-login) or another setup-token: it only runs Claude,
        # the usage and coupon calls refuse it, and every account would ask with the same token. Its numbers
        # come from the status line and from shared_probe.
        return tok, 'shared'
    exp = o.get('expiresAt')
    # Within a minute of its end counts as expired too: the request would race the expiry.
    if isinstance(exp, (int, float)) and exp <= (time.time() + 60) * 1000:
        return None, 'expired'
    return tok, None


# The organization of the folder's login: <folder>/.claude.json; ~/.claude without CLAUDE_CONFIG_DIR keeps it
# in ~/.claude.json.
def claude_org(folder):
    paths = [os.path.join(HOME, folder, '.claude.json')]
    if folder == '.claude':
        paths.insert(0, os.path.join(HOME, '.claude.json'))
    for p in paths:
        try:
            a = read_json(p).get('oauthAccount')
        except Exception:
            continue
        org = a.get('organizationUuid') if isinstance(a, dict) else None
        if isinstance(org, str) and re.match(r'^[0-9A-Fa-f-]{8,64}$', org):
            return org
    return None


# The installed Claude Code's version for the User-Agent: the service offers the coupons to the CLI only.
_ver = []
def cli_version():
    if _ver:
        return _ver[0]
    v = None
    p = shutil.which('claude')
    if p:
        b = os.path.basename(os.path.realpath(p))
        if re.match(r'^\d+\.\d+\.\d+$', b):
            v = b
        else:
            try:
                r = subprocess.run([p, '--version'], capture_output=True, text=True, timeout=10, stdin=subprocess.DEVNULL)
                m = re.match(r'\s*(\d+\.\d+\.\d+)', r.stdout)
                v = m.group(1) if m else None
            except Exception:
                v = None
    _ver.append(v or CLI_FALLBACK)
    return _ver[0]


def call(method, path, token, body, timeout):
    req = urllib.request.Request(API + path, data=json.dumps(body).encode() if body is not None else None, method=method, headers={
        'Authorization': 'Bearer ' + token, 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json',
        'User-Agent': 'claude-cli/%s (external, cli)' % cli_version()})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read(4 << 20)
            return r.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        return e.code, None


# A shared login's limits, as the official CLI reports them: claude -p with a one-character prompt prints a
# rate_limit_event line (stream-json) with the status and the windows; a rejected one spends nothing. Kept in
# ~/.cache/work-all/shared-limit-<folder>.json (0600) for SHARED_EVERY seconds, and while rejected until its
# resetsAt, so app windows, the phone and the mobile runtime of this account share one probe. A flock keeps a
# second reader waiting for the first probe instead of starting its own. No hooks, settings, tools or MCP
# servers of the folder are loaded. ~/.claude goes without CLAUDE_CONFIG_DIR (with it, Claude would create
# ~/.claude/.claude.json, which wa-shared-login takes for a personal login). -> {'state': 'shared', ...}; a
# failed probe adds nothing.
SHARED_EVERY = 1200  # every account probes its own copy of the same login: not more often
STARTED = time.time()  # the read bounds itself at 40 s from here (the end of this script)
PROBES = set()  # probe process groups still running: ended before the script exits
PROBE_TIMEOUT = 30  # the read bounds itself at 40 s
if re.match(r'^[1-9]$', os.environ.get('WA_LIMITS_TEST_PROBE_S', '')):
    PROBE_TIMEOUT = int(os.environ['WA_LIMITS_TEST_PROBE_S'])  # tests: a probe that hangs ends sooner
CACHE_DIR = os.path.join(HOME, '.cache', 'work-all')


def shared_probe(folder):
    exe = shutil.which('claude')
    if not exe:
        return None
    env = {k: v for k, v in os.environ.items() if not k.startswith(('CLAUDE', 'ANTHROPIC_'))}
    env['DISABLE_AUTOUPDATER'] = '1'
    if folder != '.claude':
        env['CLAUDE_CONFIG_DIR'] = os.path.join(HOME, folder)
    try:
        p = subprocess.Popen([exe, '-p', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config', '--tools', '',
                              '--model', 'haiku', '--output-format', 'stream-json', '--verbose', '.'],
                             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, cwd=CACHE_DIR,
                             start_new_session=True)
    except Exception:
        return None
    PROBES.add(p.pid)
    try:
        out, _ = p.communicate(timeout=PROBE_TIMEOUT)
    except Exception:
        out = None
    finally:
        PROBES.discard(p.pid)
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except Exception:
            pass
        try:
            p.wait(2)
        except Exception:
            pass
    info = None
    for line in (out or b'')[:4 << 20].splitlines():
        if b'rate_limit_event' not in line:
            continue
        try:
            d = json.loads(line)
        except Exception:
            continue
        if isinstance(d, dict) and d.get('type') == 'rate_limit_event' and isinstance(d.get('rate_limit_info'), dict):
            info = d['rate_limit_info']
    if not info or info.get('status') not in ('allowed', 'allowed_warning', 'rejected'):
        return None
    num = lambda x: x if isinstance(x, (int, float)) and not isinstance(x, bool) else None
    wins = {}
    uw = info.get('unifiedWindows')
    for k, w in (uw.items() if isinstance(uw, dict) else []):
        if isinstance(k, str) and re.match(r'^[a-z0-9_]{1,40}$', k) and isinstance(w, dict):
            wins[k] = {'utilization': num(w.get('utilization')), 'resetsAt': num(w.get('resetsAt')), 'status': str(w.get('status'))[:20]}
    t = info.get('rateLimitType')
    return {'status': info['status'], 'resetsAt': num(info.get('resetsAt')),
            'type': t if isinstance(t, str) and re.match(r'^[a-z0-9_]{1,40}$', t) else None, 'windows': wins}


def shared_read(folder, tok):
    import fcntl
    key = hashlib.sha256(tok.encode()).hexdigest()[:16]  # a new token in the folder is probed afresh
    path = os.path.join(CACHE_DIR, 'shared-limit-%s.json' % folder[1:])

    def cached(now):
        try:
            c = read_json(path, 1 << 16)
        except Exception:
            return None
        ok = isinstance(c, dict) and c.get('key') == key and isinstance(c.get('next'), (int, float)) and isinstance(c.get('at'), (int, float))
        return c if ok and now < c['next'] and c['at'] <= now + 300 else None

    def answer(c):
        r = {'state': 'shared'}
        if c and isinstance(c.get('probe'), dict):
            r.update({'at': c['at'], 'probe': c['probe']})
        return r

    now = time.time()
    c = cached(now)
    if c:
        return answer(c)
    try:
        os.makedirs(CACHE_DIR, mode=0o700, exist_ok=True)
        lock = os.fdopen(os.open(path[:-5] + '.lock', os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), 'a')
    except Exception:
        return {'state': 'shared'}
    try:
        # Waiting for another reader's probe, but never past the point where a probe of our own could still end in time.
        end = min(now + PROBE_TIMEOUT + 3, STARTED + 40 - PROBE_TIMEOUT - 2)
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.time() > end:
                    return {'state': 'shared'}
                time.sleep(0.3)
        now = time.time()
        c = cached(now)  # another reader may have probed meanwhile
        if c:
            return answer(c)
        probe = shared_probe(folder)
        now = time.time()
        nxt = now + SHARED_EVERY
        if probe and probe['status'] == 'rejected' and probe.get('resetsAt') and probe['resetsAt'] > now:
            nxt = min(probe['resetsAt'], now + 8 * 86400)  # not asked again before it opens
        c = {'key': key, 'at': now, 'next': nxt, 'probe': probe}
        try:
            tmp = '%s.%d.tmp' % (path, os.getpid())
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, 'w') as f:
                json.dump(c, f)
            os.replace(tmp, path)
        except Exception:
            pass
        return answer(c)
    finally:
        lock.close()


def claude_read(folder):
    tok, why = claude_token(folder)
    if why == 'shared':
        return shared_read(folder, tok)
    if why:
        return {'state': why}
    try:
        code, d = call('GET', '/api/oauth/usage?cedar_ember=1&skip_spend=1', tok, None, 15)
    except Exception as e:
        return {'state': 'error', 'error': short(e)}
    if code in (401, 403):
        return {'state': 'auth', 'http': code}
    if code != 200 or not isinstance(d, dict):
        return {'state': 'error', 'http': code}
    ce = d.get('cedar_ember')
    if isinstance(ce, dict):
        ce = {k: v for k, v in ce.items() if k != 'event_props'}
    keep = {k: d.get(k) for k in ('five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'limits')}
    keep['cedar_ember'] = ce
    return {'state': 'ok', 'at': time.time(), 'usage': keep}


def claude_claim(folder, grant, rid):
    tok, why = claude_token(folder)
    if why:
        return {'result': why}
    org = claude_org(folder)
    if not org:
        return {'result': 'noorg'}
    try:
        code, d = call('POST', '/api/organizations/%s/reset_rate_limits' % org, tok,
                       {'program': 'cedar_ember', 'grant_id': grant, 'request_id': rid}, 25)
    except Exception as e:
        # Certainly not sent: no connection was made. Anything else (a timeout, a reset, an unreadable
        # answer) may have reached the service, so the coupon may be used.
        r = getattr(e, 'reason', None)
        sent = not isinstance(e, urllib.error.URLError) or not isinstance(r, (ConnectionRefusedError, socket.gaierror))
        return {'result': 'noanswer' if sent else 'error', 'error': short(e)}
    if code == 429:
        return {'result': 'rate_limited'}
    if code in (401, 403):
        return {'result': 'auth_error', 'http': code}
    if code >= 500 or (200 <= code < 300 and not isinstance(d, dict)):
        return {'result': 'noanswer', 'http': code}
    if not 200 <= code < 300:
        return {'result': 'error', 'http': code}
    return {'result': d.get('result'), 'reason': d.get('reason'), 'resetsLeft': d.get('resets_left'), 'cleared': d.get('cleared'),
            'weeklyResetsAt': d.get('weekly_resets_at'), 'cooldownUntil': d.get('cooldown_until')}


# Codex refreshes a ChatGPT login on its own (refresh_reason "scheduled": last_refresh older than 8 days in
# codex-rs's login manager; "unauthorized_recovery" after a 401), which rotates the refresh token in auth.json.
# The app-server is only started when a scheduled refresh is not near: last_refresh newer than 7 days and the
# access token valid for more than an hour (an API key login has nothing to refresh). -> None, or why not.
def codex_auth_skip(folder):
    try:
        d = read_json(os.path.join(HOME, folder, 'auth.json'), 1 << 20)
    except FileNotFoundError:
        return 'nologin'
    except Exception:
        return 'unreadable'
    t = d.get('tokens') if isinstance(d, dict) else None
    if not isinstance(t, dict):
        return None if isinstance(d, dict) and d.get('OPENAI_API_KEY') else 'nologin'
    try:
        lr = re.sub(r'\.\d+', '', str(d.get('last_refresh')))
        age = time.time() - datetime.fromisoformat(lr.replace('Z', '+00:00')).astimezone(timezone.utc).timestamp()
        part = t['access_token'].split('.')[1]
        exp = json.loads(base64.urlsafe_b64decode(part + '=' * (-len(part) % 4)))['exp']
    except Exception:
        return 'refresh'
    return 'refresh' if age > 7 * 86400 or age < -300 or exp - time.time() < 3600 else None


def auth_stamp(folder):
    try:
        f = os.path.join(HOME, folder, 'auth.json')
        with open(f, 'rb') as h:
            return (os.stat(f).st_mtime_ns, hashlib.sha256(h.read(1 << 20)).hexdigest())
    except Exception:
        return None


# One request to a codex app-server of its own (stdio, its own process group), after initialize. It ends when
# stdin closes; whatever is left of its group is killed. -> (result, None) or (None, reason): 'noanswer' once
# the request was sent without an answer back. info['authChanged']: auth.json differs afterwards (the app logs it).
def codex_rpc(folder, method, params, timeout, info):
    exe = shutil.which('codex')
    if not exe:
        return None, 'missing'
    if not os.path.isdir(os.path.join(HOME, folder)):
        return None, 'nologin'
    skip = codex_auth_skip(folder)
    if skip:
        return None, skip
    before = auth_stamp(folder)
    try:
        return codex_talk(exe, folder, method, params, timeout)
    finally:
        if auth_stamp(folder) != before:
            info['authChanged'] = True


def codex_talk(exe, folder, method, params, timeout):
    env = dict(os.environ)
    env.pop('CODEX_HOME', None)
    if folder != '.codex':
        env['CODEX_HOME'] = os.path.join(HOME, folder)
    try:
        p = subprocess.Popen([exe, 'app-server', '--listen', 'stdio://'], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, env=env, cwd=HOME, start_new_session=True)
    except Exception as e:
        return None, 'error:' + short(e)

    def send(o):
        p.stdin.write((json.dumps(o) + '\n').encode())
        p.stdin.flush()

    def err_of(m):
        e = m.get('error')
        msg = e.get('message') if isinstance(e, dict) else None
        return 'error:' + (str(msg)[:200] if msg else 'request refused')

    sent = False
    try:
        send({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize',
              'params': {'clientInfo': {'name': 'work_all', 'title': 'work-all', 'version': '1'}, 'capabilities': None}})
        buf = b''
        end = time.time() + timeout
        while time.time() < end:
            r, _, _ = select.select([p.stdout], [], [], max(0.05, min(1.0, end - time.time())))
            if not r:
                if p.poll() is not None:
                    break
                continue
            d = os.read(p.stdout.fileno(), 65536)
            if not d:
                break
            buf += d
            if len(buf) > (8 << 20):
                return None, 'noanswer' if sent else 'error:answer too big'
            while b'\n' in buf:
                line, buf = buf.split(b'\n', 1)
                try:
                    m = json.loads(line)
                except Exception:
                    continue
                if not isinstance(m, dict) or 'method' in m or 'id' not in m:
                    continue  # a notification or a request of the server
                if m['id'] == 1:
                    if 'error' in m:
                        return None, err_of(m)
                    send({'jsonrpc': '2.0', 'method': 'initialized'})
                    sent = True
                    send({'jsonrpc': '2.0', 'id': 2, 'method': method, 'params': params})
                elif m['id'] == 2:
                    if 'error' in m:
                        return None, err_of(m)
                    return m.get('result'), None
        return None, 'noanswer' if sent else 'timeout' if p.poll() is None else 'exited'
    except Exception as e:
        return None, 'noanswer' if sent else 'error:' + short(e)
    finally:
        try:
            p.stdin.close()
        except Exception:
            pass
        try:
            p.wait(3)
        except Exception:
            pass
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except Exception:
            pass
        try:
            p.wait(2)
        except Exception:
            pass


def codex_failed(why):
    if why in ('missing', 'nologin', 'unreadable', 'refresh'):
        return {'state': why}
    return {'state': 'error', 'error': why[6:] if why.startswith('error:') else 'no answer' if why == 'noanswer' else why}


def codex_read(folder):
    info = {}
    res, why = codex_rpc(folder, 'account/rateLimits/read', {}, 20, info)
    if why:
        r = codex_failed(why)
    elif not isinstance(res, dict):
        r = {'state': 'error', 'error': 'no answer'}
    else:
        r = {'state': 'ok', 'at': time.time(), 'rateLimits': res.get('rateLimits'), 'resetCredits': res.get('rateLimitResetCredits')}
    r.update(info)
    return r


def codex_claim(folder, credit, rid):
    params = {'idempotencyKey': rid}
    if credit != '-':
        params['creditId'] = credit
    info = {}
    res, why = codex_rpc(folder, 'account/rateLimitResetCredit/consume', params, 30, info)
    if why == 'noanswer':
        r = {'result': 'noanswer'}
    elif why:
        f = codex_failed(why)
        r = {'result': f['state'], 'error': f.get('error')}
    else:
        r = {'result': res.get('outcome') if isinstance(res, dict) else 'noanswer'}
    r.update(info)
    return r


def main():
    mode = sys.argv[1]
    if mode == 'claim':
        kind, folder, cid, rid = sys.argv[2:6]
        ok = DIR_RE.match(folder) and re.match(r'^[A-Za-z0-9_-]{1,64}$', rid) and \
            (re.match(r'^[a-z0-9_-]{1,40}$', cid) if kind == 'claude' else cid == '-' or re.match(r'^[A-Za-z0-9_-]{1,100}$', cid))
        if not ok or kind not in ('claude', 'codex'):
            emit('WA_CLAIM', kind, folder, {'result': 'error', 'error': 'bad argument'})
            return
        emit('WA_CLAIM', kind, folder, claude_claim(folder, cid, rid) if kind == 'claude' else codex_claim(folder, cid, rid))
        return
    items = []
    for a in sys.argv[2:]:
        kind, _, folder = a.partition(':')
        if kind in ('claude', 'codex') and DIR_RE.match(folder) and (kind, folder) not in items:
            items.append((kind, folder))
    if mode == 'shared':
        # Only the shared logins among the Claude folders (the mobile runtime: no usage API call).
        items = [it for it in items if it[0] == 'claude']
    elif any(k == 'claude' for k, _ in items):
        cli_version()
    done = set()

    def run(kind, folder):
        try:
            if mode == 'shared':
                tok, why = claude_token(folder)
                r = shared_read(folder, tok) if why == 'shared' else None
            else:
                r = claude_read(folder) if kind == 'claude' else codex_read(folder)
        except Exception as e:
            r = {'state': 'error', 'error': short(e)}
        with lock:
            done.add((kind, folder))
        if r is not None:
            emit('WA_LIVE', kind, folder, r)

    threads = [threading.Thread(target=run, args=it, daemon=True) for it in items]
    for t in threads:
        t.start()
    end = time.time() + 40
    for t in threads:
        t.join(max(0, end - time.time()))
    with lock:
        late = [it for it in items if it not in done]
        done.update(late)
    for kind, folder in late:
        emit('WA_LIVE', kind, folder, {'state': 'error', 'error': 'timeout'})
    sys.stdout.flush()
    for pid in list(PROBES):  # a probe still running at the 40 s mark must not outlive the read
        try:
            os.killpg(pid, signal.SIGKILL)
        except Exception:
            pass
    os._exit(0)


main()
`;

const wrap = (args) => '(export PATH="$HOME/.local/bin:$HOME/.local/share/node/bin:$PATH"\n' +
  `command -v python3 >/dev/null 2>&1 || { echo WA_LIVE_NOPYTHON; exit 0; }\npython3 - ${args} <<'WA_PY'\n${PY}\nWA_PY\nexit 0)\n`;

const checkAgent = (kind, dir) => {
  if (!Object.hasOwn(remote.DEFAULT_DIRS, kind)) throw new Error('unknown agent');
  const folder = dir || remote.DEFAULT_DIRS[kind];
  if (!remote.isConfigDir(folder)) throw new Error('config folder is not a folder name under the home');
  return folder;
};

// The fresh read of every { kind, dir } (config folder names) in one python run, each on its own thread.
function readScript(items) {
  const args = [...new Set(items.map(({ kind, dir }) => `${kind}:${checkAgent(kind, dir)}`))];
  return wrap(['read', ...args].map((a) => `'${a}'`).join(' '));
}

// The shared logins' limits only (shared_read): Claude folders whose token is no setup-token give no line.
function sharedScript(items) {
  const args = [...new Set(items.filter((x) => x.kind === 'claude').map(({ kind, dir }) => `${kind}:${checkAgent(kind, dir)}`))];
  return wrap(['shared', ...args].map((a) => `'${a}'`).join(' '));
}

// Uses one coupon: Claude grant id, Codex credit id (null: the next one, when the service gave no details).
// requestId: a fresh id per attempt (crypto.randomUUID()), the service's guard against a double use.
function claimScript(kind, dir, id, requestId) {
  const folder = checkAgent(kind, dir);
  const cid = kind === 'codex' && id == null ? '-' : id;
  if (typeof cid !== 'string' || !(kind === 'claude' ? GRANT_RE.test(cid) : cid === '-' || CREDIT_RE.test(cid))) throw new Error('bad coupon id');
  if (typeof requestId !== 'string' || !REQUEST_RE.test(requestId)) throw new Error('bad request id');
  return wrap(`'claim' '${kind}' '${folder}' '${cid}' '${requestId}'`);
}

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const epochMs = (x) => {
  if (typeof x === 'number' && Number.isFinite(x)) return x > 1e12 ? x : x * 1000;
  if (typeof x !== 'string') return null;
  const t = Date.parse(x);
  return Number.isNaN(t) ? null : t;
};
const text = (x, n = 200) => (typeof x === 'string' && x.trim() ? x.trim().slice(0, n) : null);

// The coupons of a cedar_ember block: grants with uses left, each with why it cannot be used now (null: it can).
// count: the uses left of the grants not paused (the card's badge).
function claudeCoupons(ce) {
  if (!ce || typeof ce !== 'object') return null;
  const cooldown = epochMs(ce.cooldown_until);
  const items = [];
  for (const g of Array.isArray(ce.grants) ? ce.grants : []) {
    if (!g || typeof g.id !== 'string' || !GRANT_RE.test(g.id) || !(num(g.resets_left) > 0)) continue;
    let why = null;
    if (g.paused) why = '일시 중지된 쿠폰';
    else if (cooldown && cooldown > Date.now()) why = '대기 시간 중';
    else if (text(g.unavailable_reason)) why = `지금은 쓸 수 없음 (${text(g.unavailable_reason, 60)})`;
    else if (g.use_requires_limit && !ce.at_limit) why = '한도에 걸렸을 때만 쓸 수 있음';
    else if (g.usable_now !== true) why = '지금은 쓸 수 없음';
    items.push({ id: g.id, title: text(g.label) || g.id, note: null, left: g.resets_left, total: num(g.resets_total), endsAt: epochMs(g.ends_at),
      usable: !why, why, paused: !!g.paused });
  }
  return { count: items.filter((x) => !x.paused).reduce((s, x) => s + x.left, 0), items, eligible: ce.eligible !== false,
    ineligible: text(ce.ineligible_reason, 60), cooldownUntil: cooldown, atLimit: !!ce.at_limit };
}

const CREDIT_STATUS = { redeeming: '사용 처리 중', redeemed: '이미 사용함', unknown: '상태를 알 수 없음' };
function codexCoupons(rc) {
  if (!rc || typeof rc !== 'object') return null;
  const count = Math.max(0, Math.floor(num(rc.availableCount) || 0));
  let items;
  if (Array.isArray(rc.credits)) {
    items = rc.credits.filter((c) => c && typeof c.id === 'string' && CREDIT_RE.test(c.id) && c.status !== 'redeemed').map((c) => {
      const usable = c.status === 'available';
      return { id: c.id, title: text(c.title) || '사용량 초기화', note: text(c.description, 300), left: usable ? 1 : 0, total: 1,
        endsAt: epochMs(c.expiresAt), usable, why: usable ? null : CREDIT_STATUS[c.status] || CREDIT_STATUS.unknown, paused: false };
    });
  } else {
    // Only the count is known: one row; using it lets the service pick the next credit.
    items = count ? [{ id: null, title: '사용량 초기화', note: null, left: count, total: null, endsAt: null, usable: true, why: null, paused: false }] : [];
  }
  return { count, items, eligible: true, ineligible: null, cooldownUntil: null, atLimit: false };
}

// The Claude usage answer -> the card shape of lib/usage.js forAgent (fiveHour, weekly, buckets, at, model).
function claudeData(u, at) {
  const lim = (x, win) => (x && num(x.utilization) !== null ? { used: x.utilization, resetsAt: epochMs(x.resets_at), windowMinutes: win } : null);
  const buckets = [];
  for (const l of Array.isArray(u.limits) ? u.limits : []) {
    const name = l && l.kind === 'weekly_scoped' && l.scope && l.scope.model ? text(l.scope.model.display_name, 40) : null;
    if (name && num(l.percent) !== null) buckets.push({ label: name, used: l.percent, resetsAt: epochMs(l.resets_at) });
  }
  for (const [key, label] of [['seven_day_opus', 'Opus'], ['seven_day_sonnet', 'Sonnet']]) {
    const x = lim(u[key], 10080);
    if (x && !buckets.some((b) => b.label === label)) buckets.push({ label, used: x.used, resetsAt: x.resetsAt });
  }
  return { fiveHour: lim(u.five_hour, 300), weekly: lim(u.seven_day, 10080), buckets, at, model: null };
}

// A shared login's probe (shared_probe: the CLI's rate_limit_event) -> the card shape of claudeData, plus
// limited { resetsAt } while the service refuses it. utilization is 0-1 there. A rejected window the event names
// without its numbers counts as used up.
const SHARED_WINDOWS = { five_hour: ['fiveHour', 300], seven_day: ['weekly', 10080] };
function sharedData(p, at) {
  if (!p || typeof p !== 'object' || !['allowed', 'allowed_warning', 'rejected'].includes(p.status)) return { data: null, limited: null };
  const data = { fiveHour: null, weekly: null, buckets: [], at, model: null };
  const wins = p.windows && typeof p.windows === 'object' ? p.windows : {};
  for (const [k, [field, win]] of Object.entries(SHARED_WINDOWS)) {
    const w = wins[k];
    const u = w ? num(w.utilization) : null;
    if (u !== null) data[field] = { used: Math.max(0, Math.min(100, u * 100)), resetsAt: epochMs(w.resetsAt), windowMinutes: win };
    else if (p.status === 'rejected' && p.type === k) data[field] = { used: 100, resetsAt: epochMs(p.resetsAt), windowMinutes: win };
  }
  const limited = p.status === 'rejected' ? { resetsAt: epochMs(p.resetsAt) } : null;
  return { data: data.fiveHour || data.weekly ? data : null, limited };
}

function codexData(rl, at) {
  if (!rl || typeof rl !== 'object') return null;
  const lim = (x) => (x && num(x.usedPercent) !== null ? { used: x.usedPercent, resetsAt: epochMs(x.resetsAt), windowMinutes: num(x.windowDurationMins) } : null);
  return { primary: lim(rl.primary), secondary: lim(rl.secondary), plan: text(rl.planType, 40), at };
}

// -> { 'kind\tfolder': { state, error, data, coupons, at, authChanged, limited } }. state: 'ok', 'expired' (the Claude
// access token is past its time or within a minute of it), 'nologin', 'shared' (a setup-token such as the work
// server's shared login: not asked; data and limited { resetsAt } from the CLI probe when it answered), 'auth' (refused), 'missing' (no codex),
// 'refresh' (Codex would refresh its login first: not asked), 'unreadable', 'error'. authChanged: the Codex
// folder's auth.json changed during the read.
function parseRead(out) {
  const res = {};
  for (const line of String(out).split('\n')) {
    const f = line.replace(/\r$/, '').split('\t');
    if (f[0] !== 'WA_LIVE' || f.length < 4 || !Object.hasOwn(remote.DEFAULT_DIRS, f[1]) || !remote.isConfigDir(f[2])) continue;
    let d;
    try { d = JSON.parse(f.slice(3).join('\t')); } catch { continue; }
    if (!d || typeof d !== 'object') continue;
    const at = epochMs(d.at);
    const e = { state: typeof d.state === 'string' ? d.state : 'error', error: text(d.error) || (num(d.http) ? `HTTP ${d.http}` : null), data: null, coupons: null, at,
      authChanged: d.authChanged === true, limited: null };
    if (e.state === 'shared' && f[1] === 'claude') Object.assign(e, sharedData(d.probe, at));
    if (e.state === 'ok') {
      if (f[1] === 'claude') {
        const u = d.usage && typeof d.usage === 'object' ? d.usage : {};
        e.data = claudeData(u, at);
        e.coupons = claudeCoupons(u.cedar_ember);
      } else {
        e.data = codexData(d.rateLimits, at);
        e.coupons = codexCoupons(d.resetCredits);
      }
    }
    res[`${f[1]}\t${f[2]}`] = e;
  }
  return res;
}

// Keeps the parseRead entries of one read that started at `started` (ms) in `cache` ('server\tkind\tfolder' ->
// entry + started): only over an entry of a read that started earlier, and never from a read that started
// before the agent's last coupon use (claims: same keys -> ms), which would bring the used coupon back.
// -> the keys stored.
function storeLive(cache, claims, server, entries, started) {
  const stored = new Set();
  for (const [k, v] of Object.entries(entries)) {
    const key = `${server}\t${k}`;
    const had = cache.get(key);
    if ((had && had.started >= started) || (claims.get(key) || 0) > started) continue;
    cache.set(key, { ...v, started });
    stored.add(key);
  }
  return stored;
}

// The card numbers: the newer of the file-based ones (usage.forAgent) and the fresh read.
function pickData(fileData, live) {
  const l = live && live.data;
  if (!l) return fileData || null;
  if (!fileData) return l;
  return (l.at || 0) >= (fileData.at || 0) ? l : fileData;
}

// A card note for a fresh read that could not be made (null: nothing worth saying; the login line covers the rest).
function liveNote(live, kind) {
  if (!live) return null;
  if (live.state === 'expired') return '로그인 만료: 그 계정의 Claude를 한 번 실행하면 갱신됩니다';
  if (live.state === 'auth') return `사용량을 새로 읽지 못했습니다(인증 거부). 그 계정의 ${kind === 'codex' ? 'Codex' : 'Claude'}를 다시 로그인하세요`;
  return null;
}

const CLAIM_TEXT = {
  claude: {
    reset: '사용량을 초기화했습니다', already_used: '이미 사용한 쿠폰입니다', not_limited: '지금은 한도에 걸려 있지 않아 쿠폰을 쓰지 않았습니다',
    cooldown: '아직 대기 시간이라 쓰지 않았습니다', ineligible: '이 계정은 지금 쿠폰을 쓸 수 없습니다', unavailable: '지금은 이 쿠폰을 쓸 수 없습니다',
    rate_limited: '요청이 너무 잦습니다. 잠시 뒤 다시 하세요', auth_error: '인증이 거부되었습니다. 그 계정의 Claude를 다시 로그인하세요',
    noorg: '그 계정의 조직 정보(.claude.json)를 찾지 못해 쓰지 않았습니다',
  },
  codex: {
    reset: '사용량을 초기화했습니다', nothingToReset: '초기화할 사용량이 없어 쿠폰을 쓰지 않았습니다', noCredit: '쓸 수 있는 쿠폰이 없습니다',
    alreadyRedeemed: '이미 사용한 쿠폰입니다', missing: '서버에 codex가 없습니다',
    refresh: 'Codex가 로그인을 갱신할 때가 되어 쓰지 않았습니다. 그 계정의 Codex를 한 번 실행한 뒤 다시 하세요',
  },
};
const COMMON_TEXT = {
  expired: '로그인 만료: 그 계정의 Claude를 한 번 실행하면 갱신됩니다', nologin: '그 계정은 로그인되어 있지 않습니다',
  unreadable: '그 계정의 로그인 파일을 읽지 못했습니다',
  shared: '공용 로그인은 쿠폰을 쓸 수 없습니다',
  noanswer: '응답을 받지 못했습니다. 쓰였을 수도 있으니 ↻로 남은 쿠폰을 확인하세요',
};

// -> { result, ok, message, resetsLeft, cooldownUntil } of a claim's WA_CLAIM line (none: result 'noanswer').
function parseClaim(out, kind) {
  let d = null;
  for (const line of String(out).split('\n')) {
    const f = line.replace(/\r$/, '').split('\t');
    if (f[0] !== 'WA_CLAIM' || f[1] !== kind || f.length < 4) continue;
    try { d = JSON.parse(f.slice(3).join('\t')); } catch { d = null; }
  }
  if (/^WA_LIVE_NOPYTHON\r?$/m.test(String(out))) return { result: 'error', ok: false, message: '서버에 python3가 없어 쓰지 못했습니다', resetsLeft: null, cooldownUntil: null, authChanged: false };
  const result = d && typeof d.result === 'string' ? d.result : 'noanswer';
  let message = (CLAIM_TEXT[kind] || {})[result] || COMMON_TEXT[result];
  if (!message) message = `쿠폰을 쓰지 못했습니다 (${text(d && d.error, 120) || (d && num(d.http) ? `HTTP ${d.http}` : result)})`;
  const resetsLeft = d ? num(d.resetsLeft) : null;
  if (result === 'reset' && resetsLeft !== null) message += ` (남은 쿠폰 ${resetsLeft}회)`;
  return { result, ok: result === 'reset', message, resetsLeft, cooldownUntil: d ? epochMs(d.cooldownUntil) : null, authChanged: !!(d && d.authChanged === true) };
}

module.exports = { PY, READ_TIMEOUT_MS, CLAIM_TIMEOUT_MS, GRANT_RE, CREDIT_RE, readScript, sharedScript, claimScript, sharedData, parseRead, parseClaim, storeLive, pickData, liveNote, claudeCoupons, codexCoupons };
