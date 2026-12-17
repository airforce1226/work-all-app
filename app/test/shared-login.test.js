'use strict';
// server/wa-shared-login (the shared Claude login) against temporary homes, through its unprivileged
// sync-home mode, and the e-mail wa-usage gives a folder that holds the shared login.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const script = path.join(__dirname, '..', '..', 'server', 'wa-shared-login');
const usage = path.join(__dirname, '..', '..', 'server', 'wa-usage');
const TOKEN_A = `sk-ant-oat01-${'A'.repeat(40)}`;
const TOKEN_B = `sk-ant-oat01-${'B'.repeat(40)}`;
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-shared-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, 'shared-claude.json');
  const state = path.join(root, 'state.json');
  const home = (name) => { const h = path.join(root, name); fs.mkdirSync(h, { recursive: true }); return h; };
  const login = (o) => (o ? fs.writeFileSync(config, JSON.stringify(o)) : fs.rmSync(config, { force: true }));
  const sync = (h) => {
    const r = spawnSync('python3', [script, 'sync-home', '--home', h, '--config', config, '--state', state], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /sk-ant/, 'never prints a token');
    return r.stdout.trim();
  };
  const cred = (h) => JSON.parse(fs.readFileSync(path.join(h, '.claude', '.credentials.json'), 'utf8'));
  return { root, config, state, home, login, sync, cred };
}

test('an account without a login gets the shared one, unchanged on the next run, replaced by a new token', (t) => {
  const s = setup(t);
  const h = s.home('alice');
  s.login({ token: TOKEN_A, email: 'Team@Example.com' });
  assert.strictEqual(s.sync(h), 'changed');
  assert.deepStrictEqual(s.cred(h), { claudeAiOauth: { accessToken: TOKEN_A, refreshToken: null, expiresAt: null, scopes: ['user:inference'], subscriptionType: null } });
  assert.strictEqual(fs.statSync(path.join(h, '.claude')).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(path.join(h, '.claude', '.credentials.json')).mode & 0o777, 0o600);
  const mark = JSON.parse(fs.readFileSync(path.join(h, '.claude', 'wa-shared-login.json'), 'utf8'));
  assert.deepStrictEqual(mark, { email: 'team@example.com', sha256: sha(TOKEN_A) });
  assert.strictEqual(fs.statSync(s.state).mode & 0o777, 0o600);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(h, '.claude.json'), 'utf8')), { hasCompletedOnboarding: true },
    'first-run screens done, or Claude Code asks for a login method');
  assert.strictEqual(s.sync(h), 'unchanged');
  // An account that started Claude before: only the key is added, the rest of ~/.claude.json stays.
  const h2 = s.home('frank');
  fs.writeFileSync(path.join(h2, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: false, projects: { '/x': {} } }));
  assert.strictEqual(s.sync(h2), 'changed');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(h2, '.claude.json'), 'utf8')), { hasCompletedOnboarding: true, projects: { '/x': {} } });
  s.login({ token: TOKEN_B });
  assert.strictEqual(s.sync(h), 'changed', 'the old shared token is known, so it is replaced');
  assert.strictEqual(s.cred(h).claudeAiOauth.accessToken, TOKEN_B);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(h, '.claude', 'wa-shared-login.json'), 'utf8')), { email: null, sha256: sha(TOKEN_B) });
});

// The second account an account with logins of its own gets: ~/.claude-shared on the shared login.
const sharedDir = (h) => {
  const c = JSON.parse(fs.readFileSync(path.join(h, '.claude-shared', '.credentials.json'), 'utf8'));
  const j = JSON.parse(fs.readFileSync(path.join(h, '.claude-shared', '.claude.json'), 'utf8'));
  return { token: c.claudeAiOauth.accessToken, onboarded: j.hasCompletedOnboarding, mode: fs.statSync(path.join(h, '.claude-shared')).mode & 0o777 };
};

test('an account\'s own login, a broken login file and a ~/.claude symlink stay; the account gets ~/.claude-shared instead', (t) => {
  const s = setup(t);
  s.login({ token: TOKEN_A, email: 'team@example.com' });
  const own = s.home('bob');
  fs.mkdirSync(path.join(own, '.claude'));
  const mine = JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-mine', refreshToken: 'sk-ant-ort01-mine', expiresAt: 1 } });
  fs.writeFileSync(path.join(own, '.claude', '.credentials.json'), mine);
  fs.writeFileSync(path.join(own, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'bob@example.com' } }));
  assert.strictEqual(s.sync(own), 'changed');
  assert.strictEqual(fs.readFileSync(path.join(own, '.claude', '.credentials.json'), 'utf8'), mine);
  assert.ok(!fs.existsSync(path.join(own, '.claude', 'wa-shared-login.json')));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(own, '.claude.json'), 'utf8')), { oauthAccount: { emailAddress: 'bob@example.com' } });
  assert.deepStrictEqual(sharedDir(own), { token: TOKEN_A, onboarded: true, mode: 0o700 });
  assert.strictEqual(s.sync(own), 'own login kept', 'nothing more to do: ~/.claude is his');
  const broken = s.home('carol');
  fs.mkdirSync(path.join(broken, '.claude'));
  fs.writeFileSync(path.join(broken, '.claude', '.credentials.json'), '{not json');
  assert.strictEqual(s.sync(broken), 'skipped', 'broken just now: maybe being written, decided later');
  assert.ok(!fs.existsSync(path.join(broken, '.claude-shared')));
  const old = (Date.now() - 3600e3) / 1000;
  fs.utimesSync(path.join(broken, '.claude', '.credentials.json'), old, old);
  assert.strictEqual(s.sync(broken), 'changed', 'broken for long: the account\'s own, so it gets ~/.claude-shared');
  assert.strictEqual(fs.readFileSync(path.join(broken, '.claude', '.credentials.json'), 'utf8'), '{not json');
  assert.strictEqual(sharedDir(broken).token, TOKEN_A);
  const linked = s.home('dave');
  fs.mkdirSync(path.join(linked, 'elsewhere'));
  fs.symlinkSync(path.join(linked, 'elsewhere'), path.join(linked, '.claude'));
  assert.strictEqual(s.sync(linked), 'changed');
  assert.deepStrictEqual(fs.readdirSync(path.join(linked, 'elsewhere')), []);
  assert.strictEqual(sharedDir(linked).token, TOKEN_A);
  const empty = s.home('gina'); // an empty file may be a login being written
  fs.mkdirSync(path.join(empty, '.claude'));
  fs.writeFileSync(path.join(empty, '.claude', '.credentials.json'), '');
  assert.strictEqual(s.sync(empty), 'skipped');
  assert.strictEqual(fs.readFileSync(path.join(empty, '.claude', '.credentials.json'), 'utf8'), '');
  assert.ok(!fs.existsSync(path.join(empty, '.claude-shared')), 'not decided yet: no second copy for a passing read failure');
  const refresh = s.home('hank'); // a login of its own whose access token is gone
  fs.mkdirSync(path.join(refresh, '.claude'));
  const rt = JSON.stringify({ claudeAiOauth: { accessToken: '', refreshToken: 'sk-ant-ort01-mine' } });
  fs.writeFileSync(path.join(refresh, '.claude', '.credentials.json'), rt);
  s.sync(refresh);
  assert.strictEqual(fs.readFileSync(path.join(refresh, '.claude', '.credentials.json'), 'utf8'), rt);
  for (const [name, acct] of [['ivan', { oauthAccount: { emailAddress: 'ivan@example.com' } }], ['jill', { primaryApiKey: 'sk-ant-api03-x' }]]) {
    const h = s.home(name); // logged in to another account before, no token saved now: that folder is theirs
    fs.writeFileSync(path.join(h, '.claude.json'), JSON.stringify(acct));
    s.sync(h);
    assert.ok(!fs.existsSync(path.join(h, '.claude', '.credentials.json')), name);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(h, '.claude.json'), 'utf8')), acct, name);
    assert.strictEqual(sharedDir(h).token, TOKEN_A, name);
  }
  const blank = s.home('kim'); // an empty ~/.claude.json is not replaced
  fs.writeFileSync(path.join(blank, '.claude.json'), '');
  assert.strictEqual(s.sync(blank), 'own login kept');
  assert.strictEqual(fs.readFileSync(path.join(blank, '.claude.json'), 'utf8'), '');
  assert.ok(!fs.existsSync(path.join(blank, '.claude-shared')), 'not decided while ~/.claude.json cannot be read');
  fs.writeFileSync(path.join(blank, '.claude.json'), '{}'); // written now: ~/.claude takes it, still one copy
  assert.strictEqual(s.sync(blank), 'changed');
  assert.strictEqual(s.cred(blank).claudeAiOauth.accessToken, TOKEN_A);
  assert.ok(!fs.existsSync(path.join(blank, '.claude-shared')));
  const filelink = s.home('erin');
  fs.mkdirSync(path.join(filelink, '.claude'));
  fs.writeFileSync(path.join(filelink, 'real.json'), mine);
  fs.symlinkSync(path.join(filelink, 'real.json'), path.join(filelink, '.claude', '.credentials.json'));
  s.sync(filelink);
  assert.strictEqual(fs.readFileSync(path.join(filelink, 'real.json'), 'utf8'), mine);
  // A ~/.claude-* folder with no login is the account's: never filled.
  fs.mkdirSync(path.join(own, '.claude-2'));
  s.sync(own);
  assert.ok(!fs.existsSync(path.join(own, '.claude-2', '.credentials.json')));
});

test('a folder logged in to the shared login\'s e-mail before is brought onto the shared login, so no ~/.claude-shared is made', (t) => {
  const s = setup(t);
  s.login({ token: TOKEN_A, email: 'Team@Example.com' });
  const a = s.home('alice'); // ~/.claude: an OAuth login of the shared account itself
  fs.mkdirSync(path.join(a, '.claude'));
  fs.writeFileSync(path.join(a, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-old', refreshToken: 'sk-ant-ort01-old', expiresAt: 1 }, mcpOAuth: { m: 1 } }));
  fs.writeFileSync(path.join(a, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: { emailAddress: 'team@example.com' } }));
  assert.strictEqual(s.sync(a), 'own login kept', 'a login saved just now may be half way (a /login to another account): later');
  assert.ok(!fs.existsSync(path.join(a, '.claude-shared')));
  const old = (Date.now() - 3600e3) / 1000;
  fs.utimesSync(path.join(a, '.claude', '.credentials.json'), old, old);
  fs.utimesSync(path.join(a, '.claude.json'), old + 1, old + 1);
  assert.strictEqual(s.sync(a), 'changed');
  assert.deepStrictEqual(s.cred(a), { claudeAiOauth: { accessToken: TOKEN_A, refreshToken: null, expiresAt: null, scopes: ['user:inference'], subscriptionType: null }, mcpOAuth: { m: 1 } });
  assert.ok(!fs.existsSync(path.join(a, '.claude-shared')));
  const b = s.home('bob'); // ~/.claude his own, ~/.claude-2 the shared account's (logged out, no token)
  fs.mkdirSync(path.join(b, '.claude'));
  fs.writeFileSync(path.join(b, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-bob', refreshToken: 'r' } }));
  fs.mkdirSync(path.join(b, '.claude-2'));
  fs.writeFileSync(path.join(b, '.claude-2', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'TEAM@example.com' } }));
  assert.strictEqual(s.sync(b), 'changed');
  assert.strictEqual(s.cred(b).claudeAiOauth.accessToken, 'sk-ant-oat01-bob');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(b, '.claude-2', '.credentials.json'), 'utf8')).claudeAiOauth.accessToken, TOKEN_A);
  assert.ok(fs.existsSync(path.join(b, '.claude-2', 'wa-shared-login.json')));
  assert.ok(!fs.existsSync(path.join(b, '.claude-shared')));
  assert.strictEqual(s.sync(b), 'own login kept');
  // A Console login of that e-mail, or ~/.claude/.claude.json naming another account: not taken over.
  const d = s.home('dora');
  fs.writeFileSync(path.join(d, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'team@example.com' }, primaryApiKey: 'sk-ant-api03-x' }));
  s.sync(d);
  assert.ok(!fs.existsSync(path.join(d, '.claude', '.credentials.json')));
  assert.strictEqual(sharedDir(d).token, TOKEN_A);
  const e = s.home('eve');
  fs.mkdirSync(path.join(e, '.claude'));
  fs.writeFileSync(path.join(e, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'team@example.com' } }));
  fs.writeFileSync(path.join(e, '.claude', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'eve@example.com' } }));
  s.sync(e);
  assert.ok(!fs.existsSync(path.join(e, '.claude', '.credentials.json')));
  assert.strictEqual(sharedDir(e).token, TOKEN_A);
  // Without an e-mail registered nothing is matched by e-mail: the account gets ~/.claude-shared.
  s.login({ token: TOKEN_B });
  const c = s.home('carol');
  fs.mkdirSync(path.join(c, '.claude-2'));
  fs.writeFileSync(path.join(c, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'carol@example.com' } }));
  fs.writeFileSync(path.join(c, '.claude-2', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'team@example.com' } }));
  s.sync(c);
  assert.ok(!fs.existsSync(path.join(c, '.claude-2', '.credentials.json')));
  assert.strictEqual(sharedDir(c).token, TOKEN_B);
});

test('removing the shared login takes back only its copies and keeps an MCP server\'s login in the same file', (t) => {
  const s = setup(t);
  const a = s.home('alice');
  const b = s.home('bob');
  s.login({ token: TOKEN_A, email: 'team@example.com' });
  s.sync(a);
  s.sync(b);
  const f = path.join(a, '.claude', '.credentials.json');
  fs.writeFileSync(f, JSON.stringify({ ...s.cred(a), mcpOAuth: { srv: { accessToken: 'x' } } }));
  // bob logs in on his own later: that login is his, and the shared one becomes his second account.
  fs.writeFileSync(path.join(b, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-bob', refreshToken: 'r' } }));
  s.sync(b);
  assert.strictEqual(sharedDir(b).token, TOKEN_A);
  s.login(null);
  assert.strictEqual(s.sync(a), 'changed');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { mcpOAuth: { srv: { accessToken: 'x' } } });
  assert.ok(!fs.existsSync(path.join(a, '.claude', 'wa-shared-login.json')));
  assert.strictEqual(s.sync(b), 'changed');
  assert.strictEqual(s.cred(b).claudeAiOauth.accessToken, 'sk-ant-oat01-bob');
  assert.ok(!fs.existsSync(path.join(b, '.claude-shared', '.credentials.json')));
  assert.strictEqual(s.sync(b), 'own login kept');
  const c = s.home('carol');
  assert.strictEqual(s.sync(c), 'unchanged');
  assert.ok(!fs.existsSync(path.join(c, '.claude')), 'no folder made without a shared login');
  assert.ok(!fs.existsSync(path.join(c, '.claude-shared')));
});

test('two shared logins: every account gets both, each in one folder, a removed one is taken back', (t) => {
  const s = setup(t);
  const one = { token: TOKEN_A, email: 'one@example.com' };
  const two = { token: TOKEN_B, email: 'two@example.com' };
  const tokenIn = (h, dir) => { try { return JSON.parse(fs.readFileSync(path.join(h, dir, '.credentials.json'), 'utf8')).claudeAiOauth.accessToken; } catch { return null; } };
  // alice had the first one alone (an earlier version): the second goes into ~/.claude-shared.
  const a = s.home('alice');
  s.login(one);
  s.sync(a);
  s.login({ logins: [one, two] });
  assert.strictEqual(s.sync(a), 'changed');
  assert.deepStrictEqual([tokenIn(a, '.claude'), tokenIn(a, '.claude-shared'), tokenIn(a, '.claude-shared-2')], [TOKEN_A, TOKEN_B, null]);
  assert.strictEqual(s.sync(a), 'unchanged');
  // bob: his own ~/.claude, ~/.claude-2 once logged in to the second e-mail: the first goes to ~/.claude-shared.
  const b = s.home('bob');
  fs.mkdirSync(path.join(b, '.claude'));
  fs.writeFileSync(path.join(b, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-bob', refreshToken: 'r' } }));
  fs.mkdirSync(path.join(b, '.claude-2'));
  fs.writeFileSync(path.join(b, '.claude-2', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'Two@example.com' } }));
  s.sync(b);
  assert.deepStrictEqual([tokenIn(b, '.claude'), tokenIn(b, '.claude-2'), tokenIn(b, '.claude-shared'), tokenIn(b, '.claude-shared-2')],
    ['sk-ant-oat01-bob', TOKEN_B, TOKEN_A, null]);
  // carol: no login anywhere: ~/.claude the first, ~/.claude-shared the second.
  const c = s.home('carol');
  s.sync(c);
  assert.deepStrictEqual([tokenIn(c, '.claude'), tokenIn(c, '.claude-shared')], [TOKEN_A, TOKEN_B]);
  // A new token for the second: its copies follow by e-mail. Then the first is no longer shared: taken back.
  const B2 = `sk-ant-oat01-${'D'.repeat(40)}`;
  s.login({ logins: [one, { ...two, token: B2 }] });
  s.sync(b);
  assert.strictEqual(tokenIn(b, '.claude-2'), B2);
  s.login({ logins: [{ ...two, token: B2 }] });
  assert.strictEqual(s.sync(c), 'changed');
  assert.deepStrictEqual([tokenIn(c, '.claude'), tokenIn(c, '.claude-shared')], [B2, B2],
    '~/.claude takes the one left instead of the first, so the default Claude keeps working');
  assert.strictEqual(s.sync(c), 'unchanged');
});

test('--check-config takes a setup-token and an optional e-mail only', (t) => {
  const s = setup(t);
  const check = (o) => {
    fs.writeFileSync(s.config, typeof o === 'string' ? o : JSON.stringify(o));
    return spawnSync('python3', [script, '--check-config', s.config], { encoding: 'utf8' });
  };
  assert.strictEqual(check({ token: TOKEN_A }).status, 0);
  assert.strictEqual(check({ token: ` ${TOKEN_A}\n`, email: 'a@b.example' }).status, 0);
  assert.strictEqual(check({ logins: [{ token: TOKEN_A, email: 'a@b.example' }, { token: TOKEN_B, email: 'c@d.example' }] }).status, 0);
  for (const bad of [{ token: 'sk-ant-api03-xxxxxxxxxxxxxxxxxxxxxxxxxxxx' }, { token: 'oops' }, { token: TOKEN_A, email: 'not mail' },
    { token: TOKEN_A, extra: 1 }, '{', '[]', { logins: [{ token: TOKEN_A, email: 'a@b.example' }, { token: TOKEN_B }] },
    { logins: [{ token: TOKEN_A, email: 'a@b.example' }, { token: TOKEN_B, email: 'A@b.example' }] }, { logins: {} }]) {
    const r = check(bad);
    assert.notStrictEqual(r.status, 0, JSON.stringify(bad));
    assert.doesNotMatch(r.stderr, /api03|oops|AAAAAAAAAA/, 'the value is never echoed');
  }
  const r = spawnSync('python3', [script, 'sync'], { encoding: 'utf8' });
  if (process.getuid() !== 0) assert.notStrictEqual(r.status, 0, 'sync needs root');
});

test('wa-usage counts a folder holding the shared login for its e-mail, only while the token matches', (t) => {
  const s = setup(t);
  const h = s.home('alice');
  s.login({ token: TOKEN_A, email: 'team@example.com' });
  s.sync(h);
  const p = path.join(h, '.claude', 'projects', '-x', 'a.jsonl');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const u = { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  fs.writeFileSync(p, JSON.stringify({ type: 'assistant', timestamp: '2026-11-06T01:00:00Z', requestId: 'r1', message: { id: 'm1', model: 'claude-opus-5-5', usage: u } }) + '\n');
  const now = String(Date.parse('2026-11-06T03:00:00Z') / 1000);
  const run = (dir) => {
    const r = spawnSync('python3', [usage, '--state-dir', dir, '--now', now, '--home', `alice=${h}`], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(fs.readFileSync(path.join(dir, 'users', 'alice.json'), 'utf8'));
  };
  assert.deepStrictEqual(Object.keys(run(path.join(s.root, 'u1')).days['2026-11-06'].claude), ['team@example.com']);
  // The account logs in on its own: the marker no longer matches its token.
  fs.writeFileSync(path.join(h, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-own' } }));
  assert.deepStrictEqual(Object.keys(run(path.join(s.root, 'u2')).days['2026-11-06'].claude), ['none']);
  const text = fs.readdirSync(path.join(s.root, 'u2')).filter((f) => f.endsWith('.json')).map((f) => fs.readFileSync(path.join(s.root, 'u2', f), 'utf8')).join('');
  assert.doesNotMatch(text, /sk-ant|[0-9a-f]{64}/, 'neither the token nor its hash is kept');
});

// --- shared Codex logins: the server keeps one original per login, refreshes it at a fake endpoint (127.0.0.1)
// and gives every account a copy without its refresh token.
const { spawn } = require('child_process');
const AUTH = 'https://api.openai.com/auth';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (o) => `${b64({ alg: 'none' })}.${b64(o)}.sig`;
const DAY = 86400e3;
const iso = (ms) => new Date(ms).toISOString();
const codexTokens = (email, rt, { account = 'acct-1', user = 'user-1', exp = Math.floor(Date.now() / 1000) + 10 * 86400, iat } = {}) => ({
  id_token: jwt({ email, [AUTH]: { chatgpt_account_id: account, chatgpt_user_id: user } }),
  access_token: jwt({ exp, iat, jti: rt, [AUTH]: { chatgpt_account_id: account, chatgpt_user_id: user }, 'https://api.openai.com/profile': { email } }),
  refresh_token: rt, account_id: account });
const codexAuth = (email, rt, lastRefresh, o) => ({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: codexTokens(email, rt, o), last_refresh: iso(lastRefresh) });
const answer = (email, rt, o) => { const t = codexTokens(email, rt, o); delete t.account_id; return { status: 200, body: t }; };
const copyOf = (auth) => ({ ...auth, tokens: { ...auth.tokens, refresh_token: '' } });
const SECRET = /rt\.SECRET|eyJ/;

// plan: refresh token -> answer, or a list of answers for its first, second ... request (the last one repeats);
// an answer may first sleep (seconds) to stand for an answer lost on the way.
const FAKE = `import http.server, json, sys, threading, time
plan, log = sys.argv[1], sys.argv[2]
seen, lock = {}, threading.Lock()
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))))
        rt = body.get('refresh_token')
        with lock:
            with open(log, 'a') as f:
                f.write(json.dumps(body) + '\\n')
            n = seen[rt] = seen.get(rt, 0) + 1
        r = json.load(open(plan)).get(rt, {'status': 400, 'body': {'error': {'code': 'refresh_token_reused'}}})
        r = r[min(n, len(r)) - 1] if isinstance(r, list) else r
        time.sleep(r.get('sleep', 0))
        data = json.dumps(r['body']).encode()
        try:
            self.send_response(r['status'])
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except OSError:
            pass
    def log_message(self, *a):
        pass
s = http.server.ThreadingHTTPServer(('127.0.0.1', 0), H)
s.daemon_threads = True
print(s.server_address[1], flush=True)
s.serve_forever()
`;

async function codexSetup(t) {
  const s = setup(t);
  const store = path.join(s.root, 'codex.json');
  const plan = path.join(s.root, 'plan.json');
  const log = path.join(s.root, 'requests.log');
  fs.writeFileSync(plan, '{}');
  fs.writeFileSync(path.join(s.root, 'fake.py'), FAKE);
  const srv = spawn('python3', [path.join(s.root, 'fake.py'), plan, log], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => srv.kill());
  const port = await new Promise((resolve, reject) => {
    srv.stdout.once('data', (d) => resolve(String(d).trim()));
    srv.once('exit', () => reject(new Error('fake endpoint did not start')));
  });
  const env = { ...process.env, WA_SHARED_LOGIN_TEST_TOKEN_URL: `http://127.0.0.1:${port}/oauth/token` };
  const run = (args, input, more = {}) => {
    const r = spawnSync('python3', [script, ...args], { encoding: 'utf8', env: { ...env, ...more }, input });
    assert.doesNotMatch(r.stdout + r.stderr, SECRET, 'never prints a token');
    return r;
  };
  const add = (doc, ...more) => run(['codex-add', '--codex', store, ...more], JSON.stringify(doc));
  const sync = (h, more) => {
    const r = run(['sync-home', '--home', h, '--config', s.config, '--state', s.state, '--codex', store], undefined, more);
    assert.strictEqual(r.status, 0, r.stderr);
    return { word: r.stdout.trim(), notes: r.stderr };
  };
  const answers = (o) => fs.writeFileSync(plan, JSON.stringify(o));
  const asked = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
  const saved = () => JSON.parse(fs.readFileSync(store, 'utf8'));
  const original = (email) => saved().logins.find((x) => x.email === email);
  const age = (email, ms) => { const st = saved(); st.logins.find((x) => x.email === email).auth.last_refresh = iso(ms); fs.writeFileSync(store, JSON.stringify(st)); };
  const authIn = (h, dir) => { try { return JSON.parse(fs.readFileSync(path.join(h, dir, 'auth.json'), 'utf8')); } catch { return null; } };
  const rtIn = (h, dir) => { const a = authIn(h, dir); return a && a.tokens ? a.tokens.refresh_token : null; };
  return { ...s, store, add, run, sync, answers, asked, saved, original, age, authIn, rtIn };
}

test('codex-add registers a ChatGPT login of codex only, by its e-mail, and never echoes a token', async (t) => {
  const s = await codexSetup(t);
  const now = Date.now();
  assert.strictEqual(s.add(codexAuth('Team@Example.com', 'rt.SECRET-1', now)).status, 0);
  assert.strictEqual(fs.statSync(s.store).mode & 0o777, 0o600);
  assert.strictEqual(s.original('team@example.com').auth.tokens.refresh_token, 'rt.SECRET-1');
  const again = s.add(codexAuth('team@example.com', 'rt.SECRET-2', now));
  assert.match(again.stdout, /replaced team@example.com/);
  assert.strictEqual(s.saved().logins.length, 1);
  const apiKey = { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-SECRETKEY', tokens: null };
  const noAccount = codexAuth('a@example.com', 'rt.SECRET-3', now);
  delete noAccount.tokens.account_id;
  const pat = { ...codexAuth('a@example.com', 'rt.SECRET-4', now), auth_mode: undefined, personal_access_token: 'pat' }; // codex reads it as a PAT login
  for (const bad of [apiKey, noAccount, pat, [1]]) {
    const r = s.add(bad);
    assert.notStrictEqual(r.status, 0, JSON.stringify(Object.keys(bad)));
    assert.doesNotMatch(r.stderr, /SECRETKEY/);
  }
  assert.notStrictEqual(s.run(['codex-add', '--codex', s.store], '{').status, 0);
  assert.strictEqual(s.run(['codex-remove', '--codex', s.store, '--email', 'nobody@example.com']).status, 1);
  // --file: read by the tool itself, a regular file only (no symlink).
  const file = path.join(s.root, 'auth.json');
  fs.writeFileSync(file, JSON.stringify(codexAuth('b@example.com', 'rt.SECRET-5', now)));
  assert.strictEqual(s.run(['codex-add', '--codex', s.store, '--file', file]).status, 0);
  fs.symlinkSync(file, path.join(s.root, 'link.json'));
  const link = s.run(['codex-add', '--codex', s.store, '--file', path.join(s.root, 'link.json')]);
  assert.notStrictEqual(link.status, 0);
  assert.notStrictEqual(s.run(['codex-add', '--codex', s.store, '--file', s.root]).status, 0, 'a folder is not a login');
});

test('codex-add keeps the newer login the server refreshed: an older file only with --force, a used-up refresh token never', async (t) => {
  const s = await codexSetup(t);
  const now = Date.now();
  const registered = codexAuth('team@example.com', 'rt.SECRET-1', now - 2 * DAY);
  s.add(registered);
  s.answers({ 'rt.SECRET-1': answer('team@example.com', 'rt.SECRET-2') });
  s.sync(s.home('alice'));
  assert.strictEqual(s.original('team@example.com').auth.tokens.refresh_token, 'rt.SECRET-2');
  // The file registered before: its refresh token was used up by the server's refresh, with --force too.
  for (const more of [[], ['--force']]) {
    const r = s.add(registered, ...more);
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stderr, /refreshed this login since/);
  }
  // Another login of the account saved before the server's last refresh: only with --force.
  const older = codexAuth('team@example.com', 'rt.SECRET-3', now - 3600e3);
  const r = s.add(older);
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /newer login of this account.*--force/);
  assert.strictEqual(s.original('team@example.com').auth.tokens.refresh_token, 'rt.SECRET-2');
  assert.strictEqual(s.add(older, '--force').status, 0);
  assert.strictEqual(s.original('team@example.com').auth.tokens.refresh_token, 'rt.SECRET-3');
  // A newer login of the account, or one of another account under the same e-mail, needs no --force.
  assert.strictEqual(s.add(codexAuth('team@example.com', 'rt.SECRET-4', Date.now())).status, 0);
  assert.strictEqual(s.add(codexAuth('team@example.com', 'rt.SECRET-5', now - 30 * DAY, { account: 'acct-2' })).status, 0);
});

test('every account gets a copy of the shared Codex login without its refresh token, with the folder rules of Claude, under codex\'s own locks', async (t) => {
  const s = await codexSetup(t);
  const now = Date.now();
  s.add(codexAuth('team@example.com', 'rt.SECRET-1', now - 3600e3));
  const copy = copyOf(s.original('team@example.com').auth);
  const a = s.home('alice'); // no login: ~/.codex
  assert.strictEqual(s.sync(a).word, 'changed');
  assert.deepStrictEqual(s.authIn(a, '.codex'), copy);
  assert.strictEqual(fs.statSync(path.join(a, '.codex')).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(path.join(a, '.codex', 'auth.json')).mode & 0o777, 0o600);
  assert.ok(fs.existsSync(path.join(a, '.codex', 'auth.lock')) && fs.existsSync(path.join(a, '.codex', 'auth.json.lock')));
  assert.strictEqual(s.sync(a).word, 'unchanged');
  assert.deepStrictEqual(s.asked(), [], 'refreshed an hour ago: not due');
  // bob: his own login in ~/.codex, an API key in ~/.codex-work, an old login of the shared account in ~/.codex-2.
  const b = s.home('bob');
  const mine = codexAuth('bob@example.com', 'rt.SECRET-bob', now);
  fs.mkdirSync(path.join(b, '.codex'));
  fs.writeFileSync(path.join(b, '.codex', 'auth.json'), JSON.stringify(mine));
  fs.mkdirSync(path.join(b, '.codex-work'));
  fs.writeFileSync(path.join(b, '.codex-work', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-SECRETKEY' }));
  fs.mkdirSync(path.join(b, '.codex-2'));
  fs.writeFileSync(path.join(b, '.codex-2', 'auth.json'), JSON.stringify(codexAuth('team@example.com', 'rt.SECRET-old', now - 30 * DAY)));
  s.sync(b);
  assert.deepStrictEqual(s.authIn(b, '.codex'), mine);
  assert.deepStrictEqual(s.authIn(b, '.codex-work'), { OPENAI_API_KEY: 'sk-SECRETKEY' });
  assert.deepStrictEqual(s.authIn(b, '.codex-2'), copy);
  assert.ok(!fs.existsSync(path.join(b, '.codex-shared')), 'the shared login is held in ~/.codex-2 already');
  // carol: her own login only: the shared one goes to ~/.codex-shared (work-all: 공용 Codex).
  const c = s.home('carol');
  fs.mkdirSync(path.join(c, '.codex'));
  fs.writeFileSync(path.join(c, '.codex', 'auth.json'), JSON.stringify(codexAuth('carol@example.com', 'rt.SECRET-carol', now)));
  s.sync(c);
  assert.strictEqual(s.rtIn(c, '.codex'), 'rt.SECRET-carol');
  assert.deepStrictEqual(s.authIn(c, '.codex-shared'), copy);
  // erin: the shared e-mail in another workspace (account) is a login of her own: kept, the copy goes beside it.
  const e = s.home('erin');
  const other = codexAuth('team@example.com', 'rt.SECRET-erin', now, { account: 'acct-2' });
  fs.mkdirSync(path.join(e, '.codex'));
  fs.writeFileSync(path.join(e, '.codex', 'auth.json'), JSON.stringify(other));
  s.sync(e);
  assert.deepStrictEqual(s.authIn(e, '.codex'), other);
  assert.deepStrictEqual(s.authIn(e, '.codex-shared'), copy);
  // A codex holding its lock: the copy waits for the next run.
  const d = s.home('dave');
  fs.mkdirSync(path.join(d, '.codex'));
  fs.writeFileSync(path.join(d, '.codex', 'auth.json'), JSON.stringify(codexAuth('team@example.com', 'rt.SECRET-old', now - 30 * DAY)));
  const holder = spawn('python3', ['-c', 'import fcntl,sys,time; f=open(sys.argv[1],"a"); fcntl.flock(f, fcntl.LOCK_EX); print("locked", flush=True); time.sleep(30)', path.join(d, '.codex', 'auth.lock')], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => holder.kill());
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  s.sync(d);
  assert.strictEqual(s.rtIn(d, '.codex'), 'rt.SECRET-old');
  holder.kill();
  await new Promise((resolve) => holder.once('exit', resolve));
  s.sync(d);
  assert.deepStrictEqual(s.authIn(d, '.codex'), copy);
  for (const h of [a, b, c, d, e]) {
    for (const dir of fs.readdirSync(h)) {
      const f = path.join(h, dir, 'auth.json');
      if (fs.existsSync(f)) assert.ok(!fs.readFileSync(f, 'utf8').includes('rt.SECRET-1'), 'no account ever gets the shared refresh token');
    }
  }
  // Removed: the copies handed out are taken back, the accounts' own logins stay.
  assert.strictEqual(s.run(['codex-remove', '--codex', s.store]).status, 0);
  for (const h of [a, b, c, e]) s.sync(h);
  assert.strictEqual(s.authIn(a, '.codex'), null);
  assert.strictEqual(s.authIn(b, '.codex-2'), null);
  assert.strictEqual(s.authIn(c, '.codex-shared'), null);
  assert.strictEqual(s.authIn(e, '.codex-shared'), null);
  assert.deepStrictEqual(s.authIn(b, '.codex'), mine);
  assert.strictEqual(s.rtIn(c, '.codex'), 'rt.SECRET-carol');
  assert.deepStrictEqual(s.authIn(e, '.codex'), other);
});

test('the server refreshes a day-old original itself and every copy follows in the same run; a refused one stops', async (t) => {
  const s = await codexSetup(t);
  const now = Date.now();
  s.add(codexAuth('team@example.com', 'rt.SECRET-1', now - 2 * DAY));
  const a = s.home('alice');
  s.answers({ 'rt.SECRET-1': answer('team@example.com', 'rt.SECRET-2') });
  const r = s.sync(a);
  assert.strictEqual(r.word, 'changed');
  assert.match(r.notes, /team@example.com: refreshed/);
  assert.deepStrictEqual(s.asked(), [{ client_id: 'app_EMoamEEZ73f0CkXaXp7hrann', grant_type: 'refresh_token', refresh_token: 'rt.SECRET-1', refresh_reason: 'scheduled' }]);
  const o = s.original('team@example.com');
  assert.strictEqual(o.auth.tokens.refresh_token, 'rt.SECRET-2');
  assert.strictEqual(o.auth.tokens.account_id, 'acct-1');
  assert.strictEqual(o.unverified, null);
  assert.ok(Date.now() - Date.parse(o.auth.last_refresh) < 60e3);
  assert.deepStrictEqual(s.authIn(a, '.codex'), copyOf(o.auth), 'the new original reaches the account in the same run');
  assert.strictEqual(s.sync(a).word, 'unchanged');
  assert.strictEqual(s.asked().length, 1, 'not again within a day');
  // Next day the refresh token is refused (codex: refresh_token_reused): marked, not tried again every run.
  s.age('team@example.com', now - 2 * DAY);
  s.answers({});
  assert.match(s.sync(a).notes, /refresh failed \(refresh_token_reused\)/);
  assert.strictEqual(s.original('team@example.com').refused, 'refresh_token_reused');
  s.sync(a);
  assert.strictEqual(s.asked().length, 2);
  // A server error: tried again after a while, not right away.
  const st = s.saved();
  st.logins[0].refused = null;
  fs.writeFileSync(s.store, JSON.stringify(st));
  s.answers({ 'rt.SECRET-2': { status: 503, body: {} } });
  s.sync(a);
  s.sync(a);
  assert.strictEqual(s.asked().length, 3);
  assert.ok(s.original('team@example.com').next_try > Date.now() / 1000);
});

test('an answer to the server\'s refresh that fails the checks is kept (its refresh token is the only one left), never handed out', async (t) => {
  const s = await codexSetup(t);
  const now = Date.now();
  s.add(codexAuth('team@example.com', 'rt.SECRET-1', now - 2 * DAY));
  const before = s.original('team@example.com').auth;
  const a = s.home('alice');
  // Another e-mail and account in the answer.
  s.answers({ 'rt.SECRET-1': answer('evil@example.com', 'rt.SECRET-2', { account: 'acct-9', user: 'user-9' }) });
  const r = s.sync(a);
  assert.match(r.notes, /team@example.com: the server answered its refresh, but the answer names another e-mail; the answer is kept/);
  let o = s.original('team@example.com');
  assert.deepStrictEqual(o.auth, before, 'the original stays');
  assert.strictEqual(o.unverified.auth.tokens.refresh_token, 'rt.SECRET-2', 'the new refresh token is kept');
  assert.strictEqual(o.unverified.why, 'the answer names another e-mail');
  assert.match(o.refused, /kept unverified/);
  assert.deepStrictEqual(s.authIn(a, '.codex'), copyOf(before), 'the copy is still the checked original');
  s.sync(a);
  assert.strictEqual(s.asked().length, 1, 'not refreshed again');
  // A token in the answer that is not one: kept as well.
  s.add(codexAuth('team@example.com', 'rt.SECRET-3', now - 2 * DAY));
  assert.strictEqual(s.original('team@example.com').unverified, null, 'registering again starts afresh');
  const bad = answer('team@example.com', 'rt.SECRET 4');
  s.answers({ 'rt.SECRET-3': bad });
  s.sync(a);
  o = s.original('team@example.com');
  assert.strictEqual(o.auth.tokens.refresh_token, 'rt.SECRET-3');
  assert.strictEqual(o.unverified.auth.tokens.refresh_token, 'rt.SECRET 4');
  assert.strictEqual(o.unverified.why, 'the answer\'s refresh_token is not a token');
  // Same e-mail and account but another user id: taken, with a warning.
  s.add(codexAuth('team@example.com', 'rt.SECRET-5', now - 2 * DAY));
  s.answers({ 'rt.SECRET-5': answer('team@example.com', 'rt.SECRET-6', { user: 'user-2' }) });
  assert.match(s.sync(a).notes, /team@example.com: refreshed \(the answer names another user id/);
  o = s.original('team@example.com');
  assert.strictEqual(o.auth.tokens.refresh_token, 'rt.SECRET-6');
  assert.strictEqual(o.unverified, null);
  assert.deepStrictEqual(s.authIn(a, '.codex'), copyOf(o.auth));
});

test('a refresh whose answer is lost on the way is sent once more at once; one that never answers ends at the deadline, without a retry', async (t) => {
  const s = await codexSetup(t);
  const now = Date.now();
  s.add(codexAuth('team@example.com', 'rt.SECRET-1', now - 2 * DAY));
  const a = s.home('alice');
  // 1 s for each read, 20 s in all: the first answer is lost, the second comes at once.
  s.answers({ 'rt.SECRET-1': [{ sleep: 3, ...answer('team@example.com', 'rt.SECRET-X') }, answer('team@example.com', 'rt.SECRET-2')] });
  assert.match(s.sync(a, { WA_SHARED_LOGIN_TEST_TIMEOUT: '1/20' }).notes, /refreshed/);
  assert.deepStrictEqual(s.asked().map((x) => x.refresh_token), ['rt.SECRET-1', 'rt.SECRET-1']);
  assert.strictEqual(s.original('team@example.com').auth.tokens.refresh_token, 'rt.SECRET-2');
  // 10 s for each read but 1.5 s in all, and no answer: given up at the deadline, not sent again, tried again later.
  s.age('team@example.com', now - 2 * DAY);
  s.answers({ 'rt.SECRET-2': { sleep: 15, ...answer('team@example.com', 'rt.SECRET-3') } });
  const t0 = Date.now();
  assert.match(s.sync(a, { WA_SHARED_LOGIN_TEST_TIMEOUT: '10/1.5' }).notes, /refresh failed \(no answer within 1\.5 s\)/);
  assert.ok(Date.now() - t0 < 8000, 'ends at the deadline, not after the read timeout');
  const o = s.original('team@example.com');
  assert.strictEqual(o.auth.tokens.refresh_token, 'rt.SECRET-2');
  assert.ok(o.next_try > Date.now() / 1000);
  assert.strictEqual(s.asked().length, 3, 'no retry past the deadline');
});

test('an answer a run saved but did not get to check is checked by the next run, never refreshed over', async (t) => {
  const s = await codexSetup(t);
  const now = Date.now();
  s.add(codexAuth('team@example.com', 'rt.SECRET-1', now - 2 * DAY));
  const a = s.home('alice');
  const kept = (auth) => { const st = s.saved(); st.logins[0].unverified = { auth, why: 'not checked yet' }; fs.writeFileSync(s.store, JSON.stringify(st)); };
  // A good answer: taken without a request.
  const good = codexAuth('team@example.com', 'rt.SECRET-2', now - 60e3);
  kept(good);
  assert.match(s.sync(a).notes, /took the refresh answer an earlier run saved/);
  assert.deepStrictEqual(s.asked(), []);
  let o = s.original('team@example.com');
  assert.deepStrictEqual(o.auth, good);
  assert.strictEqual(o.unverified, null);
  assert.deepStrictEqual(s.authIn(a, '.codex'), copyOf(good));
  // One of another account: kept, marked, reported once, still no request even when the original is due.
  s.age('team@example.com', now - 2 * DAY);
  kept(codexAuth('evil@example.com', 'rt.SECRET-3', now - 60e3, { account: 'acct-9' }));
  assert.match(s.sync(a).notes, /the server answered its refresh, but the answer names another e-mail/);
  o = s.original('team@example.com');
  assert.strictEqual(o.unverified.why, 'the answer names another e-mail');
  assert.match(o.refused, /kept unverified/);
  assert.doesNotMatch(s.sync(a).notes, /answered its refresh/, 'said once');
  const st = s.saved();
  st.logins[0].refused = null;
  fs.writeFileSync(s.store, JSON.stringify(st));
  s.sync(a);
  assert.deepStrictEqual(s.asked(), [], 'an answer waiting means the old refresh token is spent');
});

test('a refresh round that breaks (the store cannot be written) leaves the copies as they were and the Claude login is still handed out', async (t) => {
  const s = await codexSetup(t);
  const now = Date.now();
  s.add(codexAuth('team@example.com', 'rt.SECRET-1', now - 3600e3));
  s.login({ token: TOKEN_A });
  const dir = path.join(s.root, 'ro');
  fs.mkdirSync(dir);
  const store = path.join(dir, 'codex.json');
  fs.renameSync(s.store, store);
  fs.writeFileSync(store + '.lock', '');
  const a = s.home('alice');
  const run = () => s.run(['sync-home', '--home', a, '--config', s.config, '--state', s.state, '--codex', store]);
  assert.strictEqual(run().status, 0); // the hashes are written once
  const st = JSON.parse(fs.readFileSync(store, 'utf8'));
  st.logins[0].auth.last_refresh = iso(now - 2 * DAY); // due now
  fs.writeFileSync(store, JSON.stringify(st));
  const before = st.logins[0].auth;
  fs.rmSync(path.join(a, '.codex'), { recursive: true });
  fs.rmSync(path.join(a, '.claude'), { recursive: true });
  s.answers({ 'rt.SECRET-1': answer('team@example.com', 'rt.SECRET-2') });
  fs.chmodSync(dir, 0o555);
  let r;
  try { r = run(); } finally { fs.chmodSync(dir, 0o755); }
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /the refresh round stopped \(PermissionError\)/);
  assert.strictEqual(r.stdout.trim(), 'changed');
  assert.strictEqual(s.cred(a).claudeAiOauth.accessToken, TOKEN_A);
  assert.deepStrictEqual(s.authIn(a, '.codex'), copyOf(before));
});

test('an original is never refreshed within an hour of the last refresh; a short-lived access token is refreshed at half its life', async (t) => {
  const s = await codexSetup(t);
  const sec = Math.floor(Date.now() / 1000);
  const a = s.home('alice');
  // Ends within 8 days (due), but refreshed 10 minutes ago: not yet.
  s.add(codexAuth('team@example.com', 'rt.SECRET-1', Date.now() - 600e3, { exp: sec + 2 * 86400 }));
  s.answers({ 'rt.SECRET-1': answer('team@example.com', 'rt.SECRET-2') });
  s.sync(a);
  assert.strictEqual(s.asked().length, 0);
  // A 2-hour token refreshed 30 minutes ago: not yet; refreshed 70 minutes ago (50 minutes left): now.
  s.add(codexAuth('team@example.com', 'rt.SECRET-3', Date.now() - 1800e3, { iat: sec - 1800, exp: sec + 5400 }), '--force');
  s.sync(a);
  assert.strictEqual(s.asked().length, 0);
  s.add(codexAuth('team@example.com', 'rt.SECRET-4', Date.now() - 4200e3, { iat: sec - 4200, exp: sec + 3000 }), '--force');
  s.answers({ 'rt.SECRET-4': answer('team@example.com', 'rt.SECRET-5') });
  s.sync(a);
  assert.deepStrictEqual(s.asked().map((x) => x.refresh_token), ['rt.SECRET-4']);
});

test('keys codex adds to a login (agent_identity) are kept and never make a copy be written again', async (t) => {
  const s = await codexSetup(t);
  const now = Date.now();
  const reg = { ...codexAuth('team@example.com', 'rt.SECRET-1', now - 3600e3), future_key: { a: 1 } };
  assert.strictEqual(s.add(reg).status, 0, 'an unknown key does not stop a registration');
  assert.deepStrictEqual(s.original('team@example.com').auth, reg);
  const a = s.home('alice');
  s.sync(a);
  const f = path.join(a, '.codex', 'auth.json');
  // codex saves the copy again with an agent identity and its own way of writing last_refresh.
  const saved = { ...s.authIn(a, '.codex'), agent_identity: { agent_runtime_id: 'r', agent_private_key: 'k', account_id: 'acct-1', chatgpt_user_id: 'user-1' } };
  saved.last_refresh = saved.last_refresh.replace(/\.(\d+)Z$/, (m, d) => `.${d.padEnd(9, '0')}Z`);
  fs.writeFileSync(f, JSON.stringify(saved));
  const mtime = fs.statSync(f).mtimeMs;
  assert.strictEqual(s.sync(a).word, 'unchanged');
  assert.strictEqual(fs.statSync(f).mtimeMs, mtime, 'not written again');
  // A new original: the copy follows and keeps what codex added.
  s.age('team@example.com', now - 2 * DAY);
  s.answers({ 'rt.SECRET-1': answer('team@example.com', 'rt.SECRET-2') });
  assert.strictEqual(s.sync(a).word, 'changed');
  const c = s.authIn(a, '.codex');
  assert.deepStrictEqual(c.agent_identity, saved.agent_identity);
  assert.strictEqual(c.tokens.access_token, s.original('team@example.com').auth.tokens.access_token);
  assert.strictEqual(c.tokens.refresh_token, '');
});
