'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { request } = require('../lib/skill-marketplace');
const rmTree = require('./rmtree');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-skill-market-'));
  t.after(() => rmTree(dir));
  const home = path.join(dir, 'home');
  const root = path.join(dir, 'catalog');
  fs.mkdirSync(home);
  const launch = { file: 'env', args: ['-u', 'CLAUDE_CONFIG_DIR', '-u', 'CODEX_HOME', `HOME=${home}`, 'sh', '-c'] };
  function publish(version) {
    const item = { id: 'secure', name: 'Secure', description: 'Review project controls', version, agents: ['claude', 'codex'], files: {} };
    for (const name of ['SKILL.md', 'references/checks.md']) {
      const content = `${name} @ ${version}\n`;
      const file = path.join(root, item.id, version, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      item.files[name] = createHash('sha256').update(content).digest('hex');
    }
    fs.writeFileSync(path.join(root, 'catalog.json'), JSON.stringify({ format: 1, skills: [item] }));
  }
  const list = () => request(launch, null, root).then((catalog) => catalog.skills[0]?.agents);
  const install = (agent, version) => request(launch, { id: 'secure', agent, version }, root);
  return { home, root, publish, list, install };
}

test('marketplace installs per agent, updates native skill links, and preserves prior versions', async (t) => {
  const { home, publish, list, install } = fixture(t);
  assert.equal(await list(), undefined);
  publish('1.0.0');
  assert.deepEqual(await list(), { claude: { status: 'available' }, codex: { status: 'available' } });
  await Promise.all([install('claude', '1.0.0'), install('codex', '1.0.0')]);
  const claude = path.join(home, '.claude/skills/secure');
  const codex = path.join(home, '.agents/skills/secure');
  assert.equal(fs.readFileSync(path.join(claude, 'references/checks.md'), 'utf8'), 'references/checks.md @ 1.0.0\n');
  const oldCodex = fs.realpathSync(codex);
  publish('1.1.0');
  assert.deepEqual((await list()).codex, { status: 'update', version: '1.0.0' });
  await assert.rejects(install('codex', '1.0.0'), /버전이 바뀌었습니다/);
  await install('codex', '1.1.0');
  assert.deepEqual((await list()).codex, { status: 'installed', version: '1.1.0' });
  assert.equal(fs.readFileSync(path.join(codex, 'SKILL.md'), 'utf8'), 'SKILL.md @ 1.1.0\n');
  assert.equal(fs.readFileSync(path.join(oldCodex, 'SKILL.md'), 'utf8'), 'SKILL.md @ 1.0.0\n');
  assert.equal(fs.readFileSync(path.join(claude, 'SKILL.md'), 'utf8'), 'SKILL.md @ 1.0.0\n');
});

test('marketplace protects a personal skill and rejects invalid package content before activation', async (t) => {
  const { home, root, publish, list, install } = fixture(t);
  publish('1.0.0');
  const own = path.join(home, '.claude/skills/secure');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'SKILL.md'), 'personal');
  assert.deepEqual((await list()).claude, { status: 'custom' });
  await assert.rejects(install('claude', '1.0.0'), /이미 직접 설치/);
  assert.equal(fs.readFileSync(path.join(own, 'SKILL.md'), 'utf8'), 'personal');
  await install('codex', '1.0.0');
  const codex = path.join(home, '.agents/skills/secure');
  const oldCodex = fs.realpathSync(codex);
  publish('2.0.0');
  fs.writeFileSync(path.join(root, 'secure/2.0.0/SKILL.md'), 'tampered');
  await assert.rejects(install('codex', '2.0.0'), /패키지를 확인하지 못했습니다/);
  assert.equal(fs.realpathSync(codex), oldCodex);
});
