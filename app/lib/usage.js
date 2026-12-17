// Agent plan usage of the server account, read where the agents themselves leave it (no credentials,
// no model call):
// - Per Claude config folder (~/.claude, or another CLAUDE_CONFIG_DIR like ~/.claude-work): the OMC
//   HUD's usage cache plugins/oh-my-claudecode/.usage-cache*.json (refreshed every 90 s, with
//   per-model weekly buckets).
// - Without that cache: rate_limits Claude Code hands to the status line, kept per config folder by
//   work-all's own status line (server/statusline.py) in <folder>/wa-statusline.json, and for ~/.claude
//   lastly by the HUD in <project>/.omc/state/hud-stdin-cache.json (the newest one).
// - Per Codex folder (~/.codex, or another CODEX_HOME): rate_limits in token_count events of its logs.
// - Running agents per config folder: the account's claude/codex processes and their CLAUDE_CONFIG_DIR /
//   CODEX_HOME (/proc/<pid>/environ).
// - Per Claude folder: which of settings.json's statusLine and tui keys are absent and whether CLAUDE.md has
//   no "## Documents" line (per Codex folder: AGENTS.md), and where the hook installer is and what it can do,
//   for the one-time repair (repairTargets, repairScript).
// The logins (authScript) spawn claude/codex, so they are read less often than the files.
'use strict';
const remote = require('./remote');
const { CONFIG_PY: AI_FLOW_CONFIG } = require('./ai-flow');

// The hook installer as published (tools/publish.sh): the first one that knows the defaults-only mode
// (HOOK_MODE in its text) is used; an older one is only reported (hookOld) and never run for a repair.
const HOOKS = ['/srv/work-all/hook/install-notify-hook.sh', '/srv/share/.work-all-app/hook/install-notify-hook.sh'];
const HOOK_MODE = 'WA_HOOK_ONLY_DEFAULTS';
// The settings.json keys install-notify-hook.sh adds when absent: work-all's status line (the usage numbers
// of folders without OMC) and the fullscreen renderer (mouse clicks on Claude's choices).
const REPAIR_KEYS = ['statusLine', 'tui'];
// 'rules': the folder's rules file (CLAUDE.md, Codex AGENTS.md) has no line exactly RULES_HEADING; the
// installer appends the published template's section (WA_HOOK_RULES, which an older one does not know).
const RULES_HEADING = '## Documents';
const RULES_MODE = 'WA_HOOK_RULES';
// 'share': a Claude folder other than ~/.claude (a real ~/.claude-* config folder) without the marker
// share-claude.py leaves: the installer (WA_HOOK_SHARE) links its rules, settings, skills, plugins and
// memory to ~/.claude's, once; an older installer does not know it.
const SHARE_MARK = '.wa-share';
const SHARE_MODE = 'WA_HOOK_SHARE';
const ALL_KEYS = [...REPAIR_KEYS, 'rules', 'share'];

// Runs over the control channel (sh); prints one WA_USAGE=<json> line. Reads only the tail of big logs.
// In a subshell: the control channel is one long-lived sh, which an exit here would end.
const SCRIPT = `(command -v python3 >/dev/null 2>&1 || exit 0
python3 - <<'WA_PY'
import glob, json, os, re, time
home = os.path.expanduser('~')
out = {}
caches = glob.glob(home + '/project/*/.omc/state/hud-stdin-cache.json') + glob.glob(home + '/.omc/state/hud-stdin-cache.json')
for f in sorted(caches, key=os.path.getmtime, reverse=True)[:8]:
    try:
        d = json.load(open(f))
    except Exception:
        continue
    if d.get('rate_limits'):
        out['claude'] = {'rate_limits': d['rate_limits'], 'at': os.path.getmtime(f), 'model': (d.get('model') or {}).get('display_name')}
        break
logs = glob.glob(home + '/.codex/sessions/*/*/*/*.jsonl')
for f in sorted(logs, key=os.path.getmtime, reverse=True)[:5]:
    try:
        with open(f, 'rb') as h:
            h.seek(max(0, os.path.getsize(f) - 400000))
            lines = h.read().split(b'\\n')
    except Exception:
        continue
    for line in reversed(lines):
        if b'"rate_limits"' not in line:
            continue
        try:
            d = json.loads(line)
            rl = d['payload'].get('rate_limits')
        except Exception:
            continue
        if rl:
            out['codex'] = {'rate_limits': rl, 'at': d.get('timestamp')}
            break
    if 'codex' in out:
        break
dirs = {}
cauth = {}
lines = {}
smiss = {}
# The rules file has no line exactly the heading (a missing file counts; an unreadable one does not).
def lacks_rules(f):
    # Not reported (unknown, or left alone by the installer): a symlink, an unreadable file, one not UTF-8.
    if os.path.islink(f):
        return False
    try:
        b = open(f, 'rb').read()
    except FileNotFoundError:
        return True
    except Exception:
        return False
    try:
        t = b.decode('utf-8')
    except UnicodeDecodeError:
        return False
    return not any(l.lstrip('\\ufeff').rstrip().lower() == ${JSON.stringify(RULES_HEADING.toLowerCase())} for l in t.split('\\n'))
for d in glob.glob(home + '/.claude*/'):
    try:
        st = json.load(open(os.path.join(d, 'settings.json')))
    except FileNotFoundError:
        st = {}
    except Exception:
        st = None  # unreadable or broken: the installer would stop on it, so it is not reported
    miss = [k for k in ${JSON.stringify(REPAIR_KEYS)} if k not in st] if isinstance(st, dict) else []
    if lacks_rules(os.path.join(d, 'CLAUDE.md')):
        miss.append('rules')
    name = os.path.basename(d.rstrip('/'))
    if name.startswith('.claude-') and not os.path.islink(d.rstrip('/')) and os.path.isdir(home + '/.claude') \
            and (os.path.lexists(os.path.join(d, 'settings.json')) or os.path.isfile(os.path.join(d, '.claude.json'))) \
            and not os.path.exists(os.path.join(d, ${JSON.stringify(SHARE_MARK)})):
        miss.append('share')
    if miss:
        smiss[os.path.basename(d.rstrip('/'))] = miss
    try:
        w = json.load(open(os.path.join(d, 'wa-statusline.json')))
        if w.get('rate_limits'):
            lines[os.path.basename(d.rstrip('/'))] = {'rate_limits': w['rate_limits'], 'at': w.get('at'), 'model': w.get('model')}
    except Exception:
        pass
    first = True
    for name in ('.usage-cache-anthropic.json', '.usage-cache.json'):
        f = os.path.join(d, 'plugins', 'oh-my-claudecode', name)
        try:
            c = json.load(open(f))
        except Exception:
            continue
        # The HUD's last fetch was refused: the folder's login is gone or expired.
        if first and c.get('error') and c.get('errorReason') in ('auth', 'no_credentials'):
            cauth[os.path.basename(d.rstrip('/'))] = {'reason': c['errorReason'], 'at': c.get('timestamp')}
        first = False
        if c.get('data'):
            dirs[os.path.basename(d.rstrip('/'))] = {'data': c['data'], 'at': c.get('lastSuccessAt') or c.get('timestamp')}
            break
out['claudeDirs'] = dirs
out['claudeLines'] = lines
out['folders'] = sorted(os.path.basename(d.rstrip('/')) for d in glob.glob(home + '/.claude*/') + glob.glob(home + '/.codex*/'))
out['claudeAuth'] = cauth
out['claudeMissing'] = smiss
for h in ${JSON.stringify(HOOKS)}:
    try:
        with open(h, 'rb') as f:
            text = f.read(200000)
    except Exception:
        continue
    if b'${HOOK_MODE}' in text:
        out['hook'] = h
        out['hookRules'] = b'${RULES_MODE}' in text
        out['hookShare'] = b'${SHARE_MODE}' in text and os.path.isfile(os.path.join(os.path.dirname(h), 'share-claude.py'))
        break
    out.setdefault('hookOld', h)
cdirs = {}
cmiss = {}
for d in glob.glob(home + '/.codex*/'):
    # AGENTS.override.md: Codex reads that one instead, and the installer leaves the folder alone.
    if not os.path.exists(os.path.join(d, 'AGENTS.override.md')) and lacks_rules(os.path.join(d, 'AGENTS.md')):
        cmiss[os.path.basename(d.rstrip('/'))] = ['rules']
    logs = glob.glob(os.path.join(d, 'sessions', '*', '*', '*', '*.jsonl'))
    found = None
    for f in sorted(logs, key=os.path.getmtime, reverse=True)[:5]:
        try:
            with open(f, 'rb') as h:
                h.seek(max(0, os.path.getsize(f) - 400000))
                lines = h.read().split(b'\\n')
        except Exception:
            continue
        for line in reversed(lines):
            if b'"rate_limits"' not in line:
                continue
            try:
                e = json.loads(line)
                rl = e['payload'].get('rate_limits')
            except Exception:
                continue
            if rl:
                found = {'rate_limits': rl, 'at': e.get('timestamp')}
                break
        if found:
            break
    if found:
        cdirs[os.path.basename(d.rstrip('/'))] = found
out['codexDirs'] = cdirs
out['codexMissing'] = cmiss
# claude: the native binary (argv0 claude, or a file under share/claude/versions); codex: its native binary
# or node running .../bin/codex. A child of a counted process of the same kind is the same session; the
# logins this app reads (claude auth, codex login) and Codex's app-server daemon are not sessions.
# The env value names a folder of home by its real path: a symlinked ~/.claude-2 counts, a folder of the
# same name elsewhere does not.
${AI_FLOW_CONFIG}
real_home = None
def folder_of(val):
    global real_home
    if not os.path.isabs(val):
        return None
    rp = os.path.realpath(val)
    b = os.path.basename(val.rstrip('/'))
    if b.startswith('.') and os.path.realpath(os.path.join(home, b)) == rp:
        return b
    if real_home is None:
        real_home = {}
        for e in sorted(os.listdir(home)):
            if e.startswith('.'):
                real_home.setdefault(os.path.realpath(os.path.join(home, e)), e)
    return real_home.get(rp)
found = {}
for p in os.listdir('/proc'):
    if not p.isdigit() or int(p) == os.getpid():
        continue
    try:
        if os.stat('/proc/' + p).st_uid != os.getuid():
            continue
        a = [x.decode('utf-8', 'replace') for x in open('/proc/' + p + '/cmdline', 'rb').read().split(b'\\0')]
        ppid = int(open('/proc/' + p + '/stat').read().rsplit(')', 1)[1].split()[1])
        try:
            exe = os.readlink('/proc/' + p + '/exe')
        except Exception:
            exe = ''
    except Exception:
        continue
    b0 = os.path.basename(a[0])
    kind = None
    if b0 == 'claude' or '/share/claude/versions/' in exe:
        kind, sub = 'claude', a[1:2]
    elif b0 == 'codex':
        kind, sub = 'codex', a[1:2]
    elif b0.startswith('node') and len(a) > 1 and os.path.basename(a[1]) in ('codex', 'codex.js'):
        kind, sub = 'codex', a[2:3]
    if not kind or sub in (['auth'], ['login'], ['app-server']):
        continue
    var = ('CLAUDE_CONFIG_DIR=' if kind == 'claude' else 'CODEX_HOME=').encode()
    val = ''
    try:
        for e in open('/proc/' + p + '/environ', 'rb').read().split(b'\\0'):
            if e.startswith(var):
                val = e[len(var):].decode('utf-8', 'replace')
    except Exception:
        pass
    name = None if is_ai_flow_config(val, kind, home) else folder_of(val) if val else '.' + kind
    found[int(p)] = (kind, ppid, name)
running = {'claude': {}, 'codex': {}}
oldest = {'claude': {}, 'codex': {}}  # start time (epoch s) of the oldest running agent per folder
try:
    btime = int(next(l for l in open('/proc/stat') if l.startswith('btime ')).split()[1])
    tick = os.sysconf('SC_CLK_TCK')
except Exception:
    btime, tick = None, None
for pid, (kind, ppid, name) in found.items():
    if name and found.get(ppid, (None,))[0] != kind:
        running[kind][name] = running[kind].get(name, 0) + 1
        if btime is not None:
            try:
                start = btime + int(open('/proc/%d/stat' % pid).read().rsplit(')', 1)[1].split()[19]) / tick
                if oldest[kind].get(name, 0) is not None:
                    oldest[kind][name] = min(oldest[kind].get(name, start), start)
            except Exception:
                oldest[kind][name] = None  # one agent's start unknown: the folder's oldest is unknown too
out['running'] = running
out['oldest'] = oldest
out['now'] = time.time()
print('WA_USAGE=' + json.dumps(out))
WA_PY
)
`;

const AUTH_TIMEOUT_S = 15;
// The e-mail of a Codex login: the email claim (or the OpenAI profile claim's) of tokens.id_token in auth.json, else
// of the access token (a shared login's copy, wa-shared-login), as {"email": ...}; nothing when the file, the token or the claim is not there. Single-quoted for the shell.
const CODEX_EMAIL_PY = `'
import base64, json, sys
def claims(t):
    t = t.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(t + "=" * (-len(t) % 4)))
try:
    k = json.load(open(sys.argv[1]))["tokens"]
    for name in ("id_token", "access_token"):
        try:
            c = claims(k[name])
        except Exception:
            continue
        p = c.get("https://api.openai.com/profile")
        e = c.get("email") or (p.get("email") if isinstance(p, dict) else None)
        if isinstance(e, str):
            print(json.dumps({"email": e}))
            break
except Exception:
    pass
'`;
const EMAIL_RE = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;
// A login's e-mail as shown on its card: lower case, of e-mail shape and length only; '' otherwise.
const emailOf = (x) => {
  const e = typeof x === 'string' ? x.trim().toLowerCase() : '';
  return e.length <= 254 && EMAIL_RE.test(e) ? e : '';
};

// The login of each { kind, dir } (config folder names): one line WA_AUTH<TAB>kind<TAB>dir<TAB>code<TAB>json.
// code: the exit code, 'missing' (no such tool) or 'nodir' (no such folder: not made by a login here, and
// claude would make it). Claude: claude auth status --json; Codex: the exit code of codex login status and
// {"email"} from the ID token's claims in the folder's auth.json (read in place: no token leaves the server). Each
// bounded by timeout. WA_AUTH_AT: the server's clock at the start, the time the OMC cache is compared with.
// A subshell: its PATH stays out of the shell it runs in.
function authScript(items) {
  let s = '(export PATH="$HOME/.local/bin:$HOME/.local/share/node/bin:$PATH"\necho WA_AUTH_AT=$(date +%s)\n';
  for (const { kind, dir } of items) {
    const folder = dir || remote.DEFAULT_DIRS[kind];
    const env = remote.configEnv(kind, folder); // throws on an unknown kind or a bad folder
    const tag = `'WA_AUTH\\t${kind}\\t${folder}\\t`;
    const run = kind === 'claude'
      ? `j=$(${env}timeout ${AUTH_TIMEOUT_S} claude auth status --json 2>/dev/null); c=$?; printf ${tag}%s\\t%s\\n' "$c" "$(printf %s "$j" | tr -d '\\n')"`
      : `${env}timeout ${AUTH_TIMEOUT_S} codex login status >/dev/null 2>&1; c=$?; ` +
        `j=$(timeout 5 python3 -c ${CODEX_EMAIL_PY} "$HOME/${folder}/auth.json" 2>/dev/null); printf ${tag}%s\\t%s\\n' "$c" "$j"`;
    s += `if ! command -v ${kind} >/dev/null 2>&1; then printf ${tag}missing\\t\\n'\n` +
      `elif [ ! -d "$HOME/${folder}" ]; then printf ${tag}nodir\\t\\n'\n` +
      `else ${run}; fi\n`;
  }
  return s + ')\n';
}

// -> { 'kind\tdir': { state, expiresAt, plan, checkedAt, email } }. state: 'ok', 'login' (not logged in, the login
// expired), 'missing' (the tool is not installed) or 'unknown' (timed out, unreadable, a codex without
// login status). checkedAt: the server's time of the read (WA_AUTH_AT), `now` without it. email: the folder's
// logged-in account (lower case) while its login is good, shown on its card so two cards on one account show it
// (a /login in a Claude session moves its whole folder); null otherwise. Only these fields are kept: the organization stays out.
function parseAuth(out, now = Date.now()) {
  const res = {};
  const at = /^WA_AUTH_AT=(\d+)\r?$/m.exec(String(out));
  if (at) now = Number(at[1]) * 1000;
  for (const line of String(out).split('\n')) {
    const f = line.replace(/\r$/, '').split('\t');
    if (f[0] !== 'WA_AUTH' || f.length < 5 || !Object.hasOwn(remote.DEFAULT_DIRS, f[1]) || !remote.isConfigDir(f[2])) continue;
    const st = { state: 'unknown', expiresAt: null, plan: null, checkedAt: now, email: null };
    if (f[3] === 'missing') st.state = 'missing';
    else if (f[3] === 'nodir') st.state = 'login';
    else {
      let j = null;
      try { j = JSON.parse(f.slice(4).join('\t')); } catch { j = null; }
      if (f[1] === 'codex') st.state = f[3] === '0' ? 'ok' : f[3] === '1' ? 'login' : 'unknown'; // 1: "Not logged in"
      else if (j && typeof j.loggedIn === 'boolean') {
        st.expiresAt = j.loginExpiresAt ? epochMs(j.loginExpiresAt) : null;
        st.plan = typeof j.subscriptionType === 'string' ? j.subscriptionType : null;
        st.state = j.loggedIn && !(st.expiresAt && st.expiresAt <= now) ? 'ok' : 'login';
      }
      const email = st.state === 'ok' && j ? emailOf(j.email) : '';
      if (email) st.email = email;
    }
    res[`${f[1]}\t${f[2]}`] = st;
  }
  return res;
}

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const epochMs = (x) => {
  if (typeof x === 'number') return x > 1e12 ? x : x * 1000;
  const t = Date.parse(x);
  return Number.isNaN(t) ? null : t;
};

const codexOf = (c) => {
  if (!c || !c.rate_limits) return null;
  const rl = c.rate_limits;
  const lim = (x) => (x && num(x.used_percent) !== null ? { used: x.used_percent, resetsAt: epochMs(x.resets_at), windowMinutes: x.window_minutes || null } : null);
  return { primary: lim(rl.primary), secondary: lim(rl.secondary), plan: rl.plan_type || null, at: epochMs(c.at) };
};

// The OMC cache of one Claude config folder -> the same shape as the status-line data, plus buckets.
function claudeFromCache(c) {
  if (!c || !c.data) return null;
  const x = c.data;
  const lim = (used, resets, win) => (num(used) !== null ? { used, resetsAt: epochMs(resets), windowMinutes: win } : null);
  return {
    fiveHour: lim(x.fiveHourPercent, x.fiveHourResetsAt, 300), weekly: lim(x.weeklyPercent, x.weeklyResetsAt, 10080),
    buckets: (Array.isArray(x.scopedWeeklyBuckets) ? x.scopedWeeklyBuckets : []).filter((b) => num(b.percent) !== null)
      .map((b) => ({ label: String(b.label || b.id || ''), used: b.percent, resetsAt: epochMs(b.resetsAt) })),
    at: epochMs(c.at), model: null,
  };
}

// Status-line data ({ rate_limits, at, model }: wa-statusline.json, the HUD's stdin cache) -> { fiveHour, weekly, at, model }.
function claudeFromLine(c) {
  if (!c || !c.rate_limits) return null;
  const rl = c.rate_limits;
  const lim = (x, win) => (x && num(x.used_percentage) !== null ? { used: x.used_percentage, resetsAt: epochMs(x.resets_at), windowMinutes: win } : null);
  return { fiveHour: lim(rl.five_hour, 300), weekly: lim(rl.seven_day, 10080), at: epochMs(c.at), model: c.model || null };
}

// The usage of one agent: kind 'claude' or 'codex' and its config folder name ('.claude', '.codex' by
// default). Claude: the newer of the OMC cache (with per-model buckets) and work-all's status line of that
// folder, else for ~/.claude the HUD's status-line cache.
function forAgent(parsed, kind, dir) {
  if (kind === 'claude') {
    const name = dir || '.claude';
    const omc = claudeFromCache(parsed.claudeDirs[name]);
    const line = claudeFromLine(parsed.claudeLines[name]);
    const newer = omc && line ? ((line.at || 0) > (omc.at || 0) ? line : omc) : omc || line;
    return newer || (name === '.claude' ? parsed.claude : null);
  }
  const name = dir || '.codex';
  return codexOf(parsed.codexDirs[name]) || (name === '.codex' ? parsed.codex : null);
}

// -> { claude: { fiveHour, weekly, at, model } | null, codex: { primary, secondary, plan, at } | null,
//      claudeDirs, claudeLines, codexDirs } (raw per-folder data for forAgent). Each limit is { used, resetsAt, windowMinutes }.
function parse(out) {
  const m = /^WA_USAGE=(.*)$/m.exec(String(out));
  let d = {};
  try { d = m ? JSON.parse(m[1]) : {}; } catch { d = {}; }
  const result = { claude: null, codex: null, claudeDirs: d.claudeDirs || {}, claudeLines: d.claudeLines || {}, codexDirs: d.codexDirs || {},
    claudeAuth: d.claudeAuth || {}, running: { claude: (d.running || {}).claude || {}, codex: (d.running || {}).codex || {} },
    oldest: { claude: (d.oldest || {}).claude || {}, codex: (d.oldest || {}).codex || {} }, now: num(d.now),
    folders: Array.isArray(d.folders) ? d.folders.filter((x) => typeof x === 'string') : null,
    claudeMissing: {}, codexMissing: {}, hook: HOOKS.includes(d.hook) ? d.hook : null,
    hookOld: !HOOKS.includes(d.hook) && HOOKS.includes(d.hookOld) ? d.hookOld : null, hookRules: false, hookShare: false, rulesOld: [] };
  result.hookRules = !!result.hook && d.hookRules === true;
  result.hookShare = !!result.hook && d.hookShare === true;
  // Without an installer that knows WA_HOOK_RULES a missing rules section is not a repair target (rulesOld
  // names those folders, for one log line).
  const missing = (raw, kind, allowed) => {
    const res = {};
    for (const [k, v] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
      if (!remote.isConfigDir(k) || !Array.isArray(v)) continue;
      if (v.includes('rules') && !result.hookRules) result.rulesOld.push(`${kind}\t${k}`);
      const keys = allowed.filter((x) => v.includes(x) && (x !== 'rules' || result.hookRules) && (x !== 'share' || result.hookShare));
      if (keys.length) res[k] = keys;
    }
    return res;
  };
  result.claudeMissing = missing(d.claudeMissing, 'claude', ALL_KEYS);
  result.codexMissing = missing(d.codexMissing, 'codex', ['rules']);
  result.claude = claudeFromLine(d.claude);
  result.codex = codexOf(d.codex);
  return result;
}

// The registry is per PC, not per server account: an agent of the main server in a folder other than the
// default (a second subscription, ~/.claude-2) is shown only where that folder exists in the account now
// connected. folders: the main account's ~/.claude*/ and ~/.codex*/ names (parse), null while not read yet
// (everything shows). Agents of other servers and default ones always show, and so do the ids in `keep`
// (added in this run, whose folder is still to be made by their login).
function visibleAgents(agents, folders, keep = new Set()) {
  return agents.filter((ag) => ag.server !== 'main' || !ag.dir || ag.dir === remote.DEFAULT_DIRS[ag.kind] || !Array.isArray(folders) ||
    folders.includes(ag.dir) || keep.has(ag.id));
}

// Whether a usage result gets a card: an agent the user registered always; a default one (registry implicit)
// once it is logged in, has usage records or runs, so a new user sees no 재인증 of an agent never set up. A
// default card shown before (shownBefore) stays while its read fails, and one seen logged in on this PC
// before (seen, main.js agents-seen.json) stays with 재인증 when its login expires.
function cardShown(ag, res, shownBefore = false, seen = false) {
  if (!ag.implicit) return true;
  if (!res || res.error) return !!(shownBefore || seen);
  if (seen) return true;
  const st = res.status;
  return !!(res.data || (st && (st.running > 0 || (st.login && st.login.state === 'ok'))));
}

// The card state of one agent: running sessions of its folder and the login (a parseAuth entry, or null when
// not read yet). An OMC auth error counts unless a login read after it was fine.
function statusFor(parsed, kind, dir, auth) {
  const name = dir || remote.DEFAULT_DIRS[kind];
  const running = num((parsed.running[kind] || {})[name]) || 0;
  let login = auth || null;
  const omc = kind === 'claude' ? parsed.claudeAuth[name] : null;
  if (omc && !(login && login.state === 'ok' && login.checkedAt > (epochMs(omc.at) || 0))) {
    login = { state: 'login', expiresAt: null, plan: login ? login.plan : null, checkedAt: login ? login.checkedAt : null };
  }
  return { running, login };
}

// --- one-time repair of a folder whose settings.json lacks statusLine / tui or whose rules lack the section ---
// The folders (names) of the registered main-server agents of `kind` that lack something, exist in this
// account and were not repaired in this run (done: a Set of names). None without an installer that knows the
// defaults-only mode (parsed.hook; an older one is never run, so nothing is retried at each launch either);
// parse drops 'rules' unless the installer knows WA_HOOK_RULES. Only absent keys and a missing heading count:
// a statusLine, tui or rules file the user wrote is never changed (the installer keeps them too).
function repairTargets(parsed, agents, done = new Set(), kind = 'claude') {
  if (!parsed || !parsed.hook) return [];
  const missing = (kind === 'claude' ? parsed.claudeMissing : parsed.codexMissing) || {};
  const out = [];
  for (const ag of agents) {
    if (ag.kind !== kind || ag.server !== 'main') continue;
    const name = ag.dir || remote.DEFAULT_DIRS[kind];
    if (!remote.isConfigDir(name) || done.has(name) || out.includes(name)) continue;
    if (Array.isArray(parsed.folders) && !parsed.folders.includes(name)) continue;
    if ((missing[name] || []).length) out.push(name);
  }
  return out;
}

// One line after each installer run: tag, folder, exit code, what is there now (comma-separated keys:
// statusLine / tui in settings.json, rules when the rules file has the heading).
const checkPy = (tag) => `python3 -c 'import json, sys\ntry:\n    s = json.load(open(sys.argv[1]))\nexcept Exception:\n    s = {}\n` +
  `try:\n    r = any(l.lstrip("\\ufeff").rstrip().lower() == sys.argv[5].lower() for l in open(sys.argv[2], "rb").read().decode("utf-8").split("\\n"))\nexcept Exception:\n    r = False\n` +
  `import os\nkeys = [k for k in ${JSON.stringify(REPAIR_KEYS)} if isinstance(s, dict) and k in s] + (["rules"] if r else []) + (["share"] if os.path.exists(os.path.join(os.path.dirname(sys.argv[1]), "${SHARE_MARK}")) else [])\n` +
  `print("${tag}\\t%s\\t%s\\t%s" % (sys.argv[3], sys.argv[4], ",".join(keys)))' `;

// Runs the installer in its defaults-only mode for each folder (CLAUDE_CONFIG_DIR / CODEX_HOME for one other
// than the default, which runs without it): only the absent statusLine / tui of that Claude folder, with
// rules (parsed.hookRules) also the rules section, and for a Codex folder only its AGENTS.md section; no
// hooks, no sweep. Each prints WA_REPAIR (Codex: WA_REPAIR_CODEX)<TAB>folder<TAB>exit code<TAB>keys now
// there (checkPy). The installer's own output stays on the server. In a subshell.
function repairScript(folders, hook, { rules = false, codex = [], share = false } = {}) {
  if (!HOOKS.includes(hook)) throw new Error('unknown hook installer');
  if (codex.length && !rules) throw new Error('a Codex repair is its rules only');
  let s = `(unset CLAUDE_CONFIG_DIR CODEX_HOME WA_HOOK_TEMPLATE WA_HOOK_NO_SWEEP WA_HOOK_RULES ${SHARE_MODE}\n`;
  for (const name of folders) {
    const env = remote.configEnv('claude', name); // throws on a bad folder name
    s += `${env}${HOOK_MODE}=1${rules ? ` ${RULES_MODE}=claude` : ''}${share && env ? ` ${SHARE_MODE}=1` : ''} bash '${hook}' >/dev/null 2>&1; c=$?\n` +
      `${checkPy('WA_REPAIR')}"$HOME/${name}/settings.json" "$HOME/${name}/CLAUDE.md" '${name}' "$c" '${RULES_HEADING}'\n`;
  }
  for (const name of codex) {
    const env = remote.configEnv('codex', name);
    s += `${env}${HOOK_MODE}=1 ${RULES_MODE}=codex bash '${hook}' >/dev/null 2>&1; c=$?\n` +
      `${checkPy('WA_REPAIR_CODEX')}/nonexistent "$HOME/${name}/AGENTS.md" '${name}' "$c" '${RULES_HEADING}'\n`;
  }
  return s + ')\n';
}

// -> { folder: { code, present: [keys] } } of one kind's lines.
function parseRepair(out, kind = 'claude') {
  const tag = kind === 'codex' ? 'WA_REPAIR_CODEX' : 'WA_REPAIR';
  const res = {};
  for (const line of String(out).split('\n')) {
    const f = line.replace(/\r$/, '').split('\t');
    if (f[0] !== tag || f.length !== 4 || !remote.isConfigDir(f[1]) || !/^\d+$/.test(f[2])) continue;
    res[f[1]] = { code: Number(f[2]), present: ALL_KEYS.filter((k) => f[3].split(',').includes(k)) };
  }
  return res;
}

// What a repair of one folder set: the keys missing before that are present now. Read after the run, key by
// key, whatever the exit code: the installer does the settings and the rules each on its own, so one part
// can fail while the other was written.
const repairedKeys = (missing, result) => (result ? missing.filter((k) => result.present.includes(k)) : []);

// The card note after a repair. rep: { keys, lineAt, cleared } (lineAt: the folder's wa-statusline.json `at`
// when it was repaired, null without one). On the read of the repair (first) it always shows; on a later one
// it goes for good once no agent of that kind runs in that folder any more (every session that needed the
// restart is gone; a new one starts with the settings and rules). A statusLine-only repair also ends with a
// new status-line record: only a Claude started after the repair runs that line, and its numbers are now on
// the card. Any other repair ignores the record: an old session already running work-all's line keeps
// rewriting it without the new renderer or rules. -> { note, cleared }.
function repairNote(rep, parsed, name, first = false, kind = 'claude') {
  if (!rep || rep.cleared || !rep.keys.length) return { note: null, cleared: !!(rep && rep.cleared) };
  if (!first) {
    const line = kind === 'claude' ? parsed.claudeLines[name] : null;
    const lineAt = line ? line.at ?? null : null;
    const running = num((parsed.running[kind] || {})[name]) || 0;
    const newLine = rep.keys.length === 1 && rep.keys[0] === 'statusLine' && line && lineAt !== rep.lineAt;
    // Every agent of the folder running now started after the repair (server clock on both sides): restarted.
    const oldest = num(((parsed.oldest || {})[kind] || {})[name]);
    const restarted = rep.at != null && oldest != null && oldest > rep.at;
    if (newLine || !running || restarted) return { note: null, cleared: true };
  }
  const set = rep.keys.filter((k) => k !== 'rules' && k !== 'share');
  const parts = [];
  if (set.length > 1) parts.push('상태 줄·전체 화면 설정');
  else if (set[0] === 'tui') parts.push('전체 화면 설정(선택지 마우스 클릭)');
  else if (set[0] === 'statusLine') parts.push('상태 줄 설정');
  if (rep.keys.includes('rules')) parts.push('문서 생성 규칙');
  if (rep.keys.includes('share')) {
    const lead = parts.length ? `${parts.join('과 ')}을 넣고 ` : '';
    return { note: `${lead}기본 계정(~/.claude)과 같은 CLAUDE.md·설정·플러그인·메모리를 쓰도록 연결했습니다(이전 설정은 wa-share-backup에 보관). 이 계정의 Claude를 다시 시작하면 적용됩니다`, cleared: false };
  }
  return { note: `${parts.join('과 ')}을 넣었습니다. 이 계정의 ${kind === 'codex' ? 'Codex' : 'Claude'}를 다시 시작하면 적용됩니다`, cleared: false };
}

module.exports = { SCRIPT, HOOKS, HOOK_MODE, REPAIR_KEYS, RULES_HEADING, RULES_MODE, SHARE_MODE, SHARE_MARK, ALL_KEYS, repairTargets, repairScript, parseRepair, repairedKeys, repairNote, parse, forAgent, authScript, parseAuth, statusFor, visibleAgents, cardShown, AUTH_TIMEOUT_S };
