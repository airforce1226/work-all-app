'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const F = require('../lib/codexfallback');
const { HOOKS } = require('../lib/usage');

const repo = path.join(__dirname, '..', '..');
const installer = path.join(repo, 'server', 'install-notify-hook.sh');

test('folder names follow the installer: .codex or .codex-<name>, nothing a shell could read as more', () => {
  for (const ok of ['.codex', '.codex-2', '.codex-work.b_c', '.codex-' + 'a'.repeat(64)]) assert.ok(F.isFolder(ok), ok);
  for (const bad of ['', 'codex', '.codex-', '.codex2', '.claude', '../.codex', '.codex/x', ".codex-'x'", '.codex-$(id)', '.codex-a b',
    '.codex-x\n', '.codex-;rm', '.codex-' + 'a'.repeat(65), null, 2]) assert.ok(!F.isFolder(bad), String(bad));
});

test('toggleScript runs only a known installer with a checked folder', () => {
  assert.throws(() => F.toggleScript('/tmp/x.sh', true, '.codex'), /unknown hook installer/);
  for (const bad of [".codex'; touch /tmp/x; '", '.codex-$(id)', '../x', '']) assert.throws(() => F.toggleScript(HOOKS[0], true, bad), /Codex 폴더/);
  const on = F.toggleScript(HOOKS[1], true, '.codex-2');
  assert.match(on, /out=\$\(bash '\/srv\/share\/\.work-all-app\/hook\/install-notify-hook\.sh' --codex-fallback '\.codex-2' 2>&1\)/);
  assert.match(on, /^\(unset CLAUDE_CONFIG_DIR CODEX_HOME WA_HOOK_ONLY_DEFAULTS /, 'the default folder, never the defaults-only mode');
  const off = F.toggleScript(HOOKS[0], false, "anything'; not used");
  assert.match(off, /bash '\/srv\/work-all\/hook\/install-notify-hook\.sh' --no-codex-fallback 2>&1/);
  assert.doesNotMatch(off, /not used/, 'the folder is not part of turning it off');
});

test('parse keeps only known installers and valid folders', () => {
  assert.strictEqual(F.parse('nothing here'), null);
  assert.strictEqual(F.parse('WA_CODEX_FALLBACK={broken'), null);
  const st = F.parse('noise\nWA_CODEX_FALLBACK=' + JSON.stringify({ flag: '.codex-2', registered: true, hook: HOOKS[1], hookOld: HOOKS[0],
    logins: ['.codex', '.codex-2', '.codex-2', '../x', ".codex-'"] }) + '\n');
  assert.deepStrictEqual(st, { python: true, on: true, folder: '.codex-2', registered: true, hook: HOOKS[1], hookOld: null, logins: ['.codex', '.codex-2'] });
  assert.strictEqual(F.defaultFolder(st), '.codex-2');
  const odd = F.parse('WA_CODEX_FALLBACK=' + JSON.stringify({ flag: 'junk', registered: 'yes', hook: '/tmp/evil.sh', hookOld: HOOKS[0], logins: ['.codex-b', '.codex-a'] }));
  assert.deepStrictEqual(odd, { python: true, on: true, folder: null, registered: false, hook: null, hookOld: HOOKS[0], logins: ['.codex-b', '.codex-a'] });
  assert.strictEqual(F.defaultFolder(odd), '.codex-b', 'the first logged-in folder without a flag or .codex');
  assert.strictEqual(F.defaultFolder({ ...odd, logins: ['.codex-b', '.codex'] }), '.codex');
  assert.strictEqual(F.defaultFolder({ ...odd, logins: [] }), null);
  assert.deepStrictEqual(F.parse('WA_CODEX_FALLBACK={"python":false}'), { python: false, on: false, folder: null, registered: false, hook: null, hookOld: null, logins: [] });
});

test('parseToggle reads the exit code and the installer lines', () => {
  assert.deepStrictEqual(F.parseToggle('Claude StopFailure: registered\r\ndone\nWA_CODEX_FALLBACK_EXIT=0\n'), { code: 0, text: 'Claude StopFailure: registered\ndone' });
  assert.deepStrictEqual(F.parseToggle('broken\n'), { code: null, text: 'broken' });
  assert.strictEqual(F.parseToggle('x\nWA_CODEX_FALLBACK_EXIT=2').code, 2);
});

// The scripts against the repo's installer in a temp home (the published paths swapped for it): never the real home.
test('state and toggle scripts turn the handoff on and off in a temp home', { skip: spawnSync('python3', ['--version']).status !== 0 && 'no python3' }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-codexfb-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const d of ['.claude', '.codex', '.codex-2', '.codex-out']) fs.mkdirSync(path.join(home, d));
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}');
  fs.writeFileSync(path.join(home, '.codex-2', 'auth.json'), '{}');
  const local = (s) => s.split(HOOKS[0]).join(installer).split(HOOKS[1]).join(path.join(home, 'none.sh'));
  const run = (s) => {
    const r = spawnSync('sh', ['-c', local(s)], { encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: path.join(home, '.codex-out') } });
    return r.stdout.split(installer).join(HOOKS[0]);
  };
  const state = () => F.parse(run(F.STATE_SCRIPT));
  let st = state();
  assert.deepStrictEqual(st, { python: true, on: false, folder: null, registered: false, hook: HOOKS[0], hookOld: null, logins: ['.codex', '.codex-2'] });
  const on = F.parseToggle(run(F.toggleScript(HOOKS[0], true, '.codex-2')));
  assert.strictEqual(on.code, 0, on.text);
  st = state();
  assert.strictEqual(st.on, true);
  assert.strictEqual(st.folder, '.codex-2');
  assert.strictEqual(st.registered, true);
  assert.ok(!fs.existsSync(path.join(home, '.codex-out', 'settings.json')), 'an inherited CLAUDE_CONFIG_DIR is unset');
  const off = F.parseToggle(run(F.toggleScript(HOOKS[0], false)));
  assert.strictEqual(off.code, 0, off.text);
  st = state();
  assert.strictEqual(st.on, false);
  assert.ok(!fs.existsSync(path.join(home, '.claude', 'wa-codex-fallback')));
});
