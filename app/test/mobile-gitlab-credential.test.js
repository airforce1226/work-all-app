'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { resolveMobileGitLab } = require('../lib/mobile-gitlab-credential');

function fixture(t, output) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-mobile-credentials-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const filename = path.join(home, 'site.json');
  fs.writeFileSync(filename, JSON.stringify({ gitlab_url: 'https://git.example/gitlab/',
    projects: { project: { path: 'team/project', environments: {} } } }), { mode: 0o644 });
  const calls = [];
  function run(program, args, options, done) {
    const stdin = new PassThrough();
    let input = '';
    stdin.on('data', (chunk) => { input += chunk; });
    stdin.once('end', () => { calls.push({ program, args, options, input }); done(null, output); });
    return { stdin };
  }
  return { config: { home, filename, run }, calls };
}

test('mobile GitLab gets credentials only for the configured HTTPS host and base path', async (t) => {
  const { config, calls } = fixture(t, 'protocol=https\nhost=git.example\nusername=tester\npassword=fixture-api-token\n');
  assert.deepEqual(await resolveMobileGitLab(config),
    { url: 'https://git.example/gitlab', group: 'team', token: 'fixture-api-token' });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.program, 'git');
  assert.deepEqual(call.args, ['-c', 'credential.interactive=never', 'credential', 'fill']);
  assert.equal(call.input, 'protocol=https\nhost=git.example\npath=gitlab\n\n');
  assert.equal(call.options.cwd, config.home);
  assert.equal(call.options.env.GIT_TERMINAL_PROMPT, '0');
});

test('mobile GitLab rejects another host and unsafe site settings without exposing credentials', async (t) => {
  const { config, calls } = fixture(t, 'protocol=https\nhost=other.example\npassword=private-fixture\n');
  const safeError = (err) => err.code === 'MOBILE_GITLAB_CONFIG' && !err.message.includes('private-fixture');
  await assert.rejects(resolveMobileGitLab(config), safeError);
  assert.equal(calls.length, 1);
  fs.chmodSync(config.filename, 0o666);
  await assert.rejects(resolveMobileGitLab(config), safeError);
  assert.equal(calls.length, 1);
});
