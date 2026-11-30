'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const rmTree = require('./rmtree');
const C = require('../lib/clone');

// Made up; joined so no secret scanner takes it for a GitLab token.
const TOKEN = ['glpat', 'Abc123_def456-GHI789'].join('-');
const URL_OK = 'https://git.example.test/team/alpha-web.git';
const base = { name: 'alpha-web', url: URL_OK, host: 'git.example.test', user: 'alice', token: TOKEN };

test('listProjects asks for the member projects, latest activity first, and reads the next page', async () => {
  const calls = [];
  const api = {
    request: async (method, p, q) => {
      calls.push({ method, p, q });
      return { body: [{ id: 7, path: 'alpha-web', path_with_namespace: 'team/alpha-web', description: null, last_activity_at: '2026-11-20T01:02:03Z',
        http_url_to_repo: URL_OK, web_url: 'https://x' }], headers: new Map([['X-Next-Page', '3']]) };
    },
  };
  const r = await C.listProjects(api, '  alpha ', 2);
  assert.deepStrictEqual(calls[0], { method: 'GET', p: '/projects', q: { membership: true, simple: true, order_by: 'last_activity_at', sort: 'desc',
    per_page: C.PER_PAGE, page: 2, search: 'alpha', search_namespaces: true } });
  assert.deepStrictEqual(r, { rows: [{ id: 7, path: 'alpha-web', path_with_namespace: 'team/alpha-web', description: '',
    last_activity_at: '2026-11-20T01:02:03Z', http_url_to_repo: URL_OK }], next: 3 });
  const last = await C.listProjects({ request: async (m, p, q) => { calls.push({ q }); return { body: [], headers: new Map([['X-Next-Page', '']]) }; } }, '');
  assert.strictEqual(last.next, null);
  assert.ok(!('search' in calls[1].q), 'no search: every member project');
});

test('repoKey compares one repository over https, ssh and scp-like URLs', () => {
  const k = 'git.example.test/team/alpha-web';
  for (const u of [URL_OK, 'https://bob@Git.Example.Test/team/alpha-web', 'ssh://git@git.example.test:2222/team/alpha-web.git',
    'git@git.example.test:team/alpha-web.git', 'https://git.example.test/team/alpha-web/']) assert.strictEqual(C.repoKey(u), k, u);
  assert.strictEqual(C.repoKey(''), '');
  assert.strictEqual(C.repoKey('/home/me/alpha'), '');
});

test('markPresent marks a folder of that name or a clone of that repository, and names it cannot take', () => {
  const dirs = [
    { dir: '/h/project/alpha-web', main: '/h/project/alpha-web', origin: 'git@git.example.test:team/alpha-web.git' },
    { dir: '/h/project/shop', main: '/h/project/shop', origin: '' },
    { dir: '/h/project/api-copy', main: '/h/project/api-copy', origin: 'https://git.example.test/team/api.git' },
  ];
  const rows = [
    { id: 1, path: 'alpha-web', http_url_to_repo: URL_OK },
    { id: 2, path: 'shop', http_url_to_repo: 'https://git.example.test/other/shop.git' },
    { id: 3, path: 'api', http_url_to_repo: 'https://git.example.test/team/api.git' },
    { id: 4, path: 'new-one', http_url_to_repo: 'https://git.example.test/team/new-one.git' },
    { id: 5, path: 'my.site', http_url_to_repo: 'https://git.example.test/team/my.site.git' },
  ];
  const m = C.markPresent(rows, dirs);
  assert.deepStrictEqual(m.map((x) => [x.id, x.present, x.blocked]), [[1, 'alpha-web', null], [2, 'shop', null], [3, 'api-copy', null], [4, null, null], [5, null, 'name']]);
});

test('targetName and cloneUrl take only a project name and a plain HTTPS URL on the connected host', () => {
  assert.strictEqual(C.targetName({ path: 'alpha-web' }), 'alpha-web');
  for (const bad of ['my.site', 'a-wt-1', '-x', "x';rm", '', undefined]) assert.throws(() => C.targetName({ path: bad }), /폴더 이름으로 쓸 수 없는/, String(bad));
  assert.deepStrictEqual(C.cloneUrl({ http_url_to_repo: URL_OK }, 'https://git.example.test'), { url: URL_OK, host: 'git.example.test' });
  assert.deepStrictEqual(C.cloneUrl({ http_url_to_repo: 'https://git.example.test:8443/g/sub/x.y.git' }, 'https://git.example.test:8443/'),
    { url: 'https://git.example.test:8443/g/sub/x.y.git', host: 'git.example.test:8443' });
  for (const bad of ['http://git.example.test/team/a.git', 'https://me:pw@git.example.test/team/a.git', 'https://other.test/team/a.git',
    "https://git.example.test/team/a'b.git", 'https://git.example.test/team/a.git?x=1', 'https://git.example.test/team/a', 'nope']) {
    assert.throws(() => C.cloneUrl({ http_url_to_repo: bad }, 'https://git.example.test'), /HTTPS 주소가 아니어서/, bad);
  }
});

test('cloneScript carries the token only in a here-document and never on a command line', () => {
  const s = C.cloneScript(base);
  const lines = s.split('\n');
  const at = lines.indexOf(TOKEN);
  assert.ok(at > 0, 'the token is a line of its own');
  assert.strictEqual(lines.filter((l) => l.includes(TOKEN)).length, 1, 'and nowhere else');
  assert.strictEqual(lines[at - 1], "cat > \"$w/token\" <<'WA_TOKEN_END@'", 'a quoted here-document: nothing in it expands');
  assert.strictEqual(lines[at + 1], 'WA_TOKEN_END@');
  assert.ok(!/^[A-Za-z0-9._~+/=-]+$/.test('WA_TOKEN_END@'), 'no token can be the delimiter line');
  assert.match(s, /^umask 077\ntrap '' PIPE HUP\n/, 'a dropped ssh neither kills the script nor skips its cleanup');
  assert.match(s, /w=\$\(mktemp -d "\$\{TMPDIR:-\/tmp\}\/wa-clone\.XXXXXXXX"\) \|\| exit 1\ntrap 'cat "\$w\/out" 2>\/dev\/null; rm -rf "\$w"' EXIT\n/);
  assert.match(s, /chmod 700 "\$w\/askpass"/);
  assert.match(s, /case "\$1" in \[Uu\]sername\*\) echo 'alice' ;; \*\) cat "\$\{0%\/\*\}\/token" ;; esac/);
  assert.match(s, /git config --get-urlmatch credential\.helper 'https:\/\/git\.example\.test\/'/, 'system, global and URL-scoped helpers all count');
  assert.match(s, /"\$HOME\/\.git-credentials" "\$\{XDG_CONFIG_HOME:-\$HOME\/\.config\}\/git\/credentials"/);
  assert.match(s, /while IFS= read -r l \|\| \[ -n "\$l" \]; do/, 'a last line without newline is read too');
  assert.match(s, /t="timeout 1080"\n/, 'the server gives up before the app (20 min)');
  assert.ok(1080 * 1000 < C.TIMEOUT_MS);
  assert.match(s, /GIT_ASKPASS="\$w\/askpass" GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never \$t git -c credential.helper= clone -q -- 'https:\/\/git\.example\.test\/team\/alpha-web\.git' "\$d"/);
  assert.match(s, /\{ printf 'protocol=https\\nhost=%s\\nusername=%s\\npassword=' 'git\.example\.test' 'alice'; cat "\$w\/token"; echo; \} \|\n {4}git -c credential\.helper= -c credential\.helper=store credential approve/,
    'only the store helper is handed the token');
  assert.ok(s.indexOf('WA_ERR=exists') < s.indexOf('mktemp'), 'an existing folder is refused before anything is written');
  assert.ok(s.indexOf('credential approve') > s.indexOf('tmux new-session'), 'stored as the last step');
  assert.ok(s.indexOf('echo WA_ALIVE 2>/dev/null || store=0') < s.indexOf('credential approve'), 'and only while the app still hears');
  assert.match(s, /tmux new-session -d -s 'alpha-web' -n shell -c "\$d"; then .*; else say WA_WARN=tmux; fi/);
});

test('cloneScript refuses names, URLs, users and tokens outside the safe set', () => {
  for (const name of ['my.site', "x';rm -rf ~;'", 'a-wt-1']) assert.throws(() => C.cloneScript({ ...base, name }), /safe set/, name);
  for (const url of ['http://git.example.test/team/a.git', "https://git.example.test/team/a'b.git", 'https://x@git.example.test/team/a.git'])
    assert.throws(() => C.cloneScript({ ...base, url }), /plain HTTPS/, url);
  assert.throws(() => C.cloneScript({ ...base, host: "git'x" }), /plain HTTPS/);
  for (const user of ["a'b", undefined]) assert.throws(() => C.cloneScript({ ...base, user }), /safe set/);
  for (const token of ['', 'short', `${TOKEN}\nWA_TOKEN_END@`, `${TOKEN}@`, `${TOKEN}'`, `${TOKEN} x`, undefined]) assert.throws(() => C.cloneScript({ ...base, token }), /토큰 형식/);
});

test('parseClone reads the window and whether the token was stored, or says what went wrong', () => {
  assert.deepStrictEqual(C.parseClone('WA_ALIVE\nWA_WIN=0\nWA_STORED=1\n', 'a'), { window: 0, stored: true, warning: null });
  assert.deepStrictEqual(C.parseClone('WA_WIN=2\nWA_STORED=0\n', 'a'), { window: 2, stored: false, warning: null });
  assert.deepStrictEqual(C.parseClone('WA_WARN=tmux\nWA_STORED=1\n', 'a'),
    { window: null, stored: true, warning: '서버의 내 프로젝트 폴더(~/project/a)에 받았지만 창을 열지 못했습니다. 프로젝트 줄의 +로 창을 여세요.' }, 'cloned all the same');
  assert.throws(() => C.parseClone('WA_ERR=exists\n', 'a'), /~\/project\/a 폴더가 이미 있어/);
  assert.throws(() => C.parseClone('WA_ERR=session\n', 'a'), /작업 공간 a이/);
  assert.throws(() => C.parseClone('WA_ERR=nogit\n', 'a'), /git이 없습니다/);
  assert.throws(() => C.parseClone('WA_ERR=timeout\n', 'a'), /18분 안에 끝나지 않아/);
  assert.throws(() => C.parseClone('WA_GIT=remote: HTTP Basic: Access denied\nWA_GIT=fatal: Authentication failed\nWA_ERR=clone\n', 'a'),
    /git clone이 실패했습니다: remote: HTTP Basic: Access denied \/ fatal: Authentication failed\n.*read_repository\(또는 api\) 권한/);
  assert.throws(() => C.parseClone("WA_GIT=fatal: unable to access 'https://x/a.git/': The requested URL returned error: 403\nWA_ERR=clone\n", 'a'), /read_repository/);
  assert.throws(() => C.parseClone('WA_GIT=fatal: repository not found\nWA_ERR=clone\n', 'a'), (e) => !/read_repository/.test(e.message));
  assert.throws(() => C.parseClone('', 'a'), /결과를 읽지 못했습니다/);
  assert.throws(() => C.parseClone('WA_WIN=1\n', 'a'), /결과를 읽지 못했습니다/, 'the end marker is missing: the script did not finish');
});

// End to end through test/fake-ssh, as main.js runOn sends it (sh reads the script on stdin), against a test
// home: a stand-in git answers clone by asking the real git for the credential (which runs GIT_ASKPASS) and logs
// every git command line; every other command goes to the real git, so ~/.gitconfig and the store are git's own.
test('the clone script on a fake server: stores the token only when the account has no credential yet', async (t) => {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-clone-'));
  const sock = (home) => path.join(home, 'tmux', `tmux-${process.getuid()}`, 'default');
  const homes = [];
  t.after(() => {
    for (const h of homes) { try { execFileSync('tmux', ['-S', sock(h), 'kill-server'], { stdio: 'ignore' }); } catch { /* no server */ } }
    rmTree(root);
  });
  const fakeGit = `#!/bin/bash
printf '%s\\n' "$*" >> "$HOME/git-argv.log"
for a in "$@"; do [ "$a" = clone ] && break; done
[ "$a" = clone ] || exec '${realGit}' "$@"
dir=\${@: -1}; url=\${@: -2:1}
printf 'helper=%s askpass_dir_mode=%s token_mode=%s\\n' "$*" "$(stat -c %a "\${GIT_ASKPASS%/*}")" "$(stat -c %a "\${GIT_ASKPASS%/*}/token")" >> "$HOME/clone.log"
echo "$GIT_ASKPASS" > "$HOME/askpass-path"
c=$(printf 'protocol=https\nhost=git.example.test\n\n' | '${realGit}' -c credential.helper= credential fill)
u=$(printf '%s\n' "$c" | sed -n 's/^username=//p'); p=$(printf '%s\n' "$c" | sed -n 's/^password=//p')
if [ "$u" != alice ] || [ "$p" != "$FAKE_TOKEN" ]; then echo 'remote: HTTP Basic: Access denied' >&2; echo "fatal: Authentication failed for '$url'" >&2; exit 128; fi
'${realGit}' init -q "$dir" && '${realGit}' -C "$dir" remote add origin "$url"
`;
  const setup = (name) => {
    const home = path.join(root, name);
    fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(home, 'tmp'));
    fs.writeFileSync(path.join(home, 'bin', 'git'), fakeGit, { mode: 0o755 });
    homes.push(home);
    return home;
  };
  // system: a system-wide git config file (else none is read). gone: the app stops reading at once (an ssh that
  // dropped): the script's output goes to a pipe already closed.
  const run = (home, script, { token = TOKEN, system = null, gone = false } = {}) => {
    const env = { ...process.env, WA_TEST_HOME: home, TMPDIR: path.join(home, 'tmp'), FAKE_TOKEN: token };
    for (const k of ['XDG_CONFIG_HOME', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM']) delete env[k];
    if (system) env.GIT_CONFIG_SYSTEM = system; else env.GIT_CONFIG_NOSYSTEM = '1';
    const fake = path.join(__dirname, 'fake-ssh');
    const r = gone ? spawnSync('sh', ['-c', '"$0" -T tester@localhost sh | head -c 0', fake], { input: script, env, encoding: 'utf8', timeout: 30000 })
      : spawnSync(fake, ['-T', 'tester@localhost', 'sh'], { input: script, env, encoding: 'utf8', timeout: 30000 });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout;
  };
  const gitOf = (home, ...args) => spawnSync(realGit, args, { env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: path.join(home, '.config') }, encoding: 'utf8' }).stdout.trim();
  const noTokenOnCommandLines = (home) => assert.ok(!fs.readFileSync(path.join(home, 'git-argv.log'), 'utf8').includes(TOKEN), 'no git command line carries the token');
  const tempGone = (home) => {
    const p = fs.readFileSync(path.join(home, 'askpass-path'), 'utf8').trim();
    assert.ok(p.startsWith(path.join(home, 'tmp') + '/'), p);
    assert.ok(!fs.existsSync(path.dirname(p)), 'the private temp folder is removed');
  };

  // A fresh account: the clone works, the token goes to ~/.git-credentials (0600) with helper store.
  const fresh = setup('fresh');
  const out = run(fresh, C.cloneScript(base));
  assert.strictEqual(C.parseClone(out, 'alpha-web').stored, true);
  assert.match(fs.readFileSync(path.join(fresh, 'clone.log'), 'utf8'), /^helper=-c credential\.helper= clone -q -- https:\S+ \S+ askpass_dir_mode=700 token_mode=600$/m);
  assert.strictEqual(gitOf(fresh, 'config', '--global', '--get-all', 'credential.helper'), 'store');
  const cred = path.join(fresh, '.git-credentials');
  assert.strictEqual(fs.readFileSync(cred, 'utf8').trim(), `https://alice:${TOKEN}@git.example.test`);
  assert.strictEqual(fs.statSync(cred).mode & 0o777, 0o600);
  const repoConfig = fs.readFileSync(path.join(fresh, 'project', 'alpha-web', '.git', 'config'), 'utf8');
  assert.match(repoConfig, /url = https:\/\/git\.example\.test\/team\/alpha-web\.git\n/);
  assert.ok(!repoConfig.includes(TOKEN) && !repoConfig.includes('alice'), '.git/config keeps the plain URL');
  noTokenOnCommandLines(fresh);
  tempGone(fresh);
  assert.match(execFileSync('tmux', ['-S', sock(fresh), 'list-windows', '-t', '=alpha-web', '-F', '#{window_name} #{pane_current_path}'], { encoding: 'utf8' }),
    new RegExp(`^shell ${path.join(fresh, 'project', 'alpha-web')}`));

  // Again: the folder is there, nothing is touched.
  const before = fs.readFileSync(cred, 'utf8');
  assert.throws(() => C.parseClone(run(fresh, C.cloneScript(base)), 'alpha-web'), /폴더가 이미 있어/);
  assert.strictEqual(fs.readFileSync(cred, 'utf8'), before);
  // A tmux session of that name without the folder: refused too.
  fs.renameSync(path.join(fresh, 'project', 'alpha-web'), path.join(fresh, 'moved'));
  assert.throws(() => C.parseClone(run(fresh, C.cloneScript(base)), 'alpha-web'), /작업 공간 alpha-web이/);
  assert.ok(!fs.existsSync(path.join(fresh, 'project', 'alpha-web')));

  // An account with a credential helper of its own: the clone uses the token once, nothing is stored.
  const helper = setup('helper');
  gitOf(helper, 'config', '--global', 'credential.helper', 'cache --timeout=60');
  assert.strictEqual(C.parseClone(run(helper, C.cloneScript(base)), 'alpha-web').stored, false);
  assert.strictEqual(gitOf(helper, 'config', '--global', '--get-all', 'credential.helper'), 'cache --timeout=60');
  assert.ok(!fs.existsSync(path.join(helper, '.git-credentials')));
  noTokenOnCommandLines(helper);
  tempGone(helper);

  // A helper only for this host (credential.<url>.helper), or one in the system config: they count as well.
  const scoped = setup('scoped');
  gitOf(scoped, 'config', '--global', 'credential.https://git.example.test.helper', '/bin/false');
  assert.strictEqual(C.parseClone(run(scoped, C.cloneScript(base)), 'alpha-web').stored, false);
  assert.ok(!fs.existsSync(path.join(scoped, '.git-credentials')));
  assert.strictEqual(gitOf(scoped, 'config', '--global', '--get-all', 'credential.helper'), '', 'no global helper added');
  const system = setup('system');
  const sysFile = path.join(system, 'gitconfig-system');
  fs.writeFileSync(sysFile, '[credential]\n\thelper = cache\n');
  assert.strictEqual(C.parseClone(run(system, C.cloneScript(base), { system: sysFile }), 'alpha-web').stored, false);
  assert.ok(!fs.existsSync(path.join(system, '.git-credentials')));
  assert.strictEqual(gitOf(system, 'config', '--global', '--get-all', 'credential.helper'), '');
  // A helper for another host does not.
  const other = setup('other');
  gitOf(other, 'config', '--global', 'credential.https://other.test.helper', '/bin/false');
  assert.strictEqual(C.parseClone(run(other, C.cloneScript(base)), 'alpha-web').stored, true);

  // No helper, but a credentials file already names the host: left as it is. The XDG one, with no newline at its end.
  const listed = setup('listed');
  const old = 'https://x:y@other.test\nhttps://bob:old-token@git.example.test\n';
  fs.writeFileSync(path.join(listed, '.git-credentials'), old, { mode: 0o600 });
  assert.strictEqual(C.parseClone(run(listed, C.cloneScript(base)), 'alpha-web').stored, false);
  assert.strictEqual(fs.readFileSync(path.join(listed, '.git-credentials'), 'utf8'), old);
  assert.strictEqual(gitOf(listed, 'config', '--global', '--get-all', 'credential.helper'), '');
  const xdg = setup('xdg');
  fs.mkdirSync(path.join(xdg, '.config', 'git'), { recursive: true });
  fs.writeFileSync(path.join(xdg, '.config', 'git', 'credentials'), 'https://x:y@other.test\nhttps://bob:old-token@git.example.test', { mode: 0o600 });
  assert.strictEqual(C.parseClone(run(xdg, C.cloneScript(base)), 'alpha-web').stored, false);
  assert.ok(!fs.existsSync(path.join(xdg, '.git-credentials')));

  // The app went away during the clone: the clone stays, the token is not stored, the temp folder still goes.
  const gone = setup('gone');
  assert.strictEqual(run(gone, C.cloneScript(base), { gone: true }), '');
  assert.ok(fs.existsSync(path.join(gone, 'project', 'alpha-web', '.git')));
  assert.ok(!fs.existsSync(path.join(gone, '.git-credentials')));
  assert.strictEqual(gitOf(gone, 'config', '--global', '--get-all', 'credential.helper'), '');
  tempGone(gone);

  // tmux cannot start (its socket folder is a file): cloned all the same, with a warning, and the token stored.
  const notmux = setup('notmux');
  fs.mkdirSync(path.join(notmux, 'tmux'));
  fs.writeFileSync(path.join(notmux, 'tmux', `tmux-${process.getuid()}`), '');
  const warned = C.parseClone(run(notmux, C.cloneScript(base)), 'alpha-web');
  assert.deepStrictEqual([warned.window, warned.stored, /창을 열지 못했습니다/.test(warned.warning)], [null, true, true]);
  assert.ok(fs.existsSync(path.join(notmux, 'project', 'alpha-web', '.git')));
  tempGone(notmux);

  // A token GitLab refuses: git's message comes back, the folder and the temp folder are gone, nothing stored.
  const bad = setup('bad');
  assert.throws(() => C.parseClone(run(bad, C.cloneScript(base), { token: ['glpat', 'other-token-000'].join('-') }), 'alpha-web'),
    /git clone이 실패했습니다: remote: HTTP Basic: Access denied \/ fatal: Authentication failed for 'https:\/\/git\.example\.test\/team\/alpha-web\.git'\n.*read_repository/);
  assert.ok(!fs.existsSync(path.join(bad, 'project', 'alpha-web')));
  assert.ok(!fs.existsSync(path.join(bad, '.git-credentials')));
  assert.strictEqual(gitOf(bad, 'config', '--global', '--get-all', 'credential.helper'), '');
  tempGone(bad);
});
