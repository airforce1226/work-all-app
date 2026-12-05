// lib/platform.js: the values that differ between Windows, macOS and Linux.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { forPlatform } = require('../lib/platform');

test('a Mac uses the system tools by full path, a login zsh with UTF-8, ~/Library and its own menu', () => {
  const p = forPlatform('darwin', { env: {}, home: '/Users/u', arch: 'arm64' });
  assert.strictEqual(p.isMac, true);
  assert.strictEqual(p.isWindows, false);
  assert.strictEqual(p.toolPath('ssh'), '/usr/bin/ssh');
  assert.strictEqual(p.toolPath('ssh-keygen'), '/usr/bin/ssh-keygen');
  assert.strictEqual(p.tarPath, '/usr/bin/tar');
  assert.strictEqual(p.localShell, '/bin/zsh');
  assert.deepStrictEqual(p.localShellArgs, ['-l']);
  assert.deepStrictEqual(p.localShellEnv({ HOME: '/Users/u' }), { HOME: '/Users/u', LANG: 'en_US.UTF-8' });
  assert.deepStrictEqual(p.localShellEnv({ LANG: 'ko_KR.UTF-8' }), { LANG: 'ko_KR.UTF-8' }, 'a LANG already set stays');
  assert.strictEqual(p.dataDir, '/Users/u/Library/Application Support');
  assert.strictEqual(p.sshDirHint, '~/.ssh');
  assert.deepStrictEqual(p.features, { mstsc: false, mobaxterm: false });
  assert.strictEqual(p.updateTag, 'darwin-arm64');
  assert.deepStrictEqual(p.menuTemplate, [{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]);
  assert.strictEqual(p.modKeyLabel, '⌘');
});

test('a Mac keeps the shell the user chose', () => {
  assert.strictEqual(forPlatform('darwin', { env: { SHELL: '/opt/homebrew/bin/fish' }, home: '/Users/u' }).localShell, '/opt/homebrew/bin/fish');
});

test('Windows keeps every value it had before macOS support', () => {
  const p = forPlatform('win32', { env: { LOCALAPPDATA: 'C:\\L', SystemRoot: 'C:\\W' }, home: 'C:\\U', arch: 'x64' });
  assert.strictEqual(p.isWindows, true);
  assert.strictEqual(p.toolPath('ssh'), 'ssh.exe'); // C:\W\System32\OpenSSH\ssh.exe does not exist here
  assert.strictEqual(p.tarPath, path.win32.join('C:\\W', 'System32', 'tar.exe'));
  assert.strictEqual(p.localShell, 'powershell.exe');
  assert.deepStrictEqual(p.localShellArgs, []);
  const env = { PATH: 'x' };
  assert.strictEqual(p.localShellEnv(env), env);
  assert.strictEqual(p.dataDir, 'C:\\L');
  assert.strictEqual(p.sshDirHint, '%USERPROFILE%\\.ssh');
  assert.deepStrictEqual(p.features, { mstsc: true, mobaxterm: true });
  assert.strictEqual(p.updateTag, '');
  assert.strictEqual(p.menuTemplate, null);
  assert.strictEqual(p.modKeyLabel, 'Ctrl');
});

test('Linux keeps PATH tools, $SHELL and ~/.local/share', () => {
  const p = forPlatform('linux', { env: { SHELL: '/bin/bash' }, home: '/h' });
  assert.strictEqual(p.toolPath('ssh'), 'ssh');
  assert.strictEqual(p.tarPath, 'tar');
  assert.strictEqual(p.localShell, '/bin/bash');
  assert.strictEqual(p.dataDir, '/h/.local/share');
  assert.strictEqual(p.updateTag, '');
  assert.strictEqual(p.menuTemplate, null);
  assert.strictEqual(forPlatform('linux', { env: {}, home: '/h' }).localShell, 'bash');
});
