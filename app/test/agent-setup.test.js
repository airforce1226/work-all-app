'use strict';
// server/agent/setup.sh offline: the template and PATH steps run for real in a temp home, the downloads,
// installs and logins are only printed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const agentDir = path.join(__dirname, '..', '..', 'server', 'agent');
const script = path.join(agentDir, 'setup.sh');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-agent-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

let n = 0;
const newHome = () => { const h = path.join(root, `home${n++}`); fs.mkdirSync(h); return h; };
const setup = (home, args) => {
  const r = spawnSync('bash', [script, ...args], {
    encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin', WA_AGENT_OFFLINE: '1', LANG: 'C.UTF-8' },
  });
  return { code: r.status, out: r.stdout + r.stderr };
};
const tpl = (p) => fs.readFileSync(path.join(agentDir, 'template', p), 'utf8');
const read = (home, p) => fs.readFileSync(path.join(home, p), 'utf8');

test('setup claude codex installs both and copies their templates', () => {
  const home = newHome();
  const r = setup(home, ['claude', 'codex']);
  assert.strictEqual(r.code, 0, r.out);
  assert.strictEqual(read(home, '.claude/CLAUDE.md'), tpl('claude/CLAUDE.md'));
  assert.strictEqual(read(home, '.claude/settings.json'), tpl('claude/settings.json'));
  assert.strictEqual(read(home, '.codex/AGENTS.md'), tpl('codex/AGENTS.md'));
  assert.strictEqual(read(home, '.codex/config.toml'), tpl('codex/config.toml'));
  assert.match(r.out, /OFFLINE: curl -fsSL https:\/\/claude\.ai\/install\.sh/);
  assert.match(r.out, /node-v24\.21\.0-linux-x64/);
  assert.match(r.out, /OFFLINE: npm i -g @openai\/codex/);
  assert.match(r.out, /OFFLINE: codex login --device-auth/);
});

test('setup claude alone leaves codex out', () => {
  const home = newHome();
  const r = setup(home, ['claude']);
  assert.strictEqual(r.code, 0, r.out);
  assert.ok(fs.existsSync(path.join(home, '.claude/CLAUDE.md')));
  assert.ok(!fs.existsSync(path.join(home, '.codex')));
  assert.doesNotMatch(r.out, /codex|node-v/);
});

test('setup is idempotent', () => {
  const home = newHome();
  assert.strictEqual(setup(home, ['claude']).code, 0);
  fs.writeFileSync(path.join(home, '.claude/CLAUDE.md'), 'mine');
  const r = setup(home, ['claude']);
  assert.strictEqual(r.code, 0, r.out);
  assert.strictEqual(read(home, '.claude/CLAUDE.md'), 'mine', 'an existing file is kept');
  assert.match(r.out, /있어서 건너뜀: ~\/\.claude\/CLAUDE\.md/);
  assert.match(r.out, /로그인/, 'not logged in yet: asked again');
  const profile = read(home, '.profile');
  assert.strictEqual(profile.split('\n').filter((l) => l.includes('.local/bin')).length, 1, 'PATH line once');
});

test('setup refuses unknown or missing tools', () => {
  assert.strictEqual(setup(newHome(), ['foo']).code, 2);
  assert.strictEqual(setup(newHome(), []).code, 2);
});

test('a run cut off after the installs still gets its ~/.local/bin links on the next run', () => {
  const home = newHome();
  const nb = path.join(home, '.local/share/node/bin');
  fs.mkdirSync(nb, { recursive: true });
  for (const b of ['node', 'npm', 'npx', 'codex']) fs.writeFileSync(path.join(nb, b), '#!/bin/sh\necho v24.21.0\n', { mode: 0o755 });
  const r = setup(home, ['codex']);
  assert.strictEqual(r.code, 0, r.out);
  for (const b of ['node', 'npm', 'npx', 'codex']) assert.strictEqual(fs.readlinkSync(path.join(home, '.local/bin', b)), path.join(nb, b));
  assert.doesNotMatch(r.out, /OFFLINE: (curl|npm)/, 'nothing downloaded again');
});

test('another node on PATH (nvm, an old system one) does not stand in for node v24.21.0', () => {
  const home = newHome();
  const other = path.join(home, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'node'), '#!/bin/sh\necho v16.0.0\n', { mode: 0o755 });
  const r = spawnSync('bash', [script, 'codex'], {
    encoding: 'utf8', env: { HOME: home, PATH: `${other}:/usr/bin:/bin`, WA_AGENT_OFFLINE: '1', LANG: 'C.UTF-8' },
  });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /node-v24\.21\.0-linux-x64/);
});

test('WA_AGENT_NO_LOGIN installs and copies everything but leaves the logins out (wa-account create)', () => {
  const home = newHome();
  const r = spawnSync('bash', [script, 'claude', 'codex'], {
    encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin', WA_AGENT_OFFLINE: '1', WA_AGENT_NO_LOGIN: '1', LANG: 'C.UTF-8' },
  });
  const out = r.stdout + r.stderr;
  assert.strictEqual(r.status, 0, out);
  assert.match(out, /OFFLINE: curl -fsSL https:\/\/claude\.ai\/install\.sh/);
  assert.match(out, /OFFLINE: npm i -g @openai\/codex/);
  assert.ok(fs.existsSync(path.join(home, '.claude/CLAUDE.md')) && fs.existsSync(path.join(home, '.codex/AGENTS.md')));
  assert.match(out, /로그인은 work-all 설정 > AI 프로그램 설치에서 합니다/);
  assert.doesNotMatch(out, /OFFLINE: claude$|codex login/m);
});

test('setup claude superpowers adds the superpowers marketplace and installs the plugin, after the team template', () => {
  const home = newHome();
  const r = setup(home, ['claude', 'superpowers']);
  assert.strictEqual(r.code, 0, r.out);
  const add = r.out.indexOf('OFFLINE: claude plugin marketplace add obra/superpowers-marketplace');
  const inst = r.out.indexOf('OFFLINE: claude plugin install superpowers@superpowers-marketplace');
  assert.ok(add >= 0 && inst > add, r.out);
  // the template's settings.json is copied first: the plugin install writes into it, and a copy after would skip it
  assert.ok(r.out.indexOf('~/.claude/settings.json') < add, r.out);
  assert.strictEqual(read(home, '.claude/settings.json'), tpl('claude/settings.json'));
  assert.doesNotMatch(setup(newHome(), ['claude']).out, /superpowers/, 'claude alone: no plugin');
});

test('superpowers needs claude with it: alone or with codex only is a usage error', () => {
  for (const args of [['superpowers'], ['codex', 'superpowers']]) {
    const r = setup(newHome(), args);
    assert.strictEqual(r.code, 2, args.join(' '));
    assert.match(r.out, /사용법: setup\.sh \[claude\] \[codex\] \[superpowers\]/);
  }
});

test('superpowers already in claude plugin list is skipped', () => {
  const home = newHome();
  const bin = path.join(home, '.local/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n[ "$1 $2" = "plugin list" ] && { echo "  ❯ superpowers@superpowers-marketplace"; exit 0; }\necho 2.1.0\n', { mode: 0o755 });
  const r = setup(home, ['claude', 'superpowers']);
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /있어서 건너뜀: superpowers/);
  assert.doesNotMatch(r.out, /OFFLINE: claude plugin/);
});
