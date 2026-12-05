// What differs between the operating systems the app runs on, in one place: tool paths, the local shell,
// the data folder, the features only Windows has, the update channel's tag and the app menu. No Electron
// here (boot.js and lib/versions.js use it before the app is up); forPlatform() takes the OS, the
// environment and the home folder so the tests can ask for any OS.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

function forPlatform(platform = process.platform, { env = process.env, home = os.homedir(), arch = process.arch } = {}) {
  const isWindows = platform === 'win32';
  const isMac = platform === 'darwin';
  // Windows paths are built with path.win32 so a test on Linux gets the same strings as a Windows PC.
  const sysRoot = env.SystemRoot || 'C:\\Windows';
  const win = (...p) => path.win32.join(sysRoot, 'System32', ...p);

  // The built-in OpenSSH client first, so a Git-for-Windows ssh earlier in PATH does not take over. A Mac
  // app started from Finder has a short PATH: the system's own tools by their full path.
  function toolPath(name) {
    if (isWindows) {
      const builtin = win('OpenSSH', name + '.exe');
      return fs.existsSync(builtin) ? builtin : name + '.exe';
    }
    return isMac ? `/usr/bin/${name}` : name;
  }

  let localShell = 'powershell.exe';
  if (!isWindows) localShell = env.SHELL || (isMac ? '/bin/zsh' : 'bash');
  // A Mac app gets neither the login PATH (Homebrew) nor a locale from Finder: a login shell reads the
  // first, and a UTF-8 LANG keeps Korean file names and text readable. en_US.UTF-8, because a Mac's ssh sends
  // LANG on (SendEnv) and Linux servers often have no Korean locale (setlocale warnings at every login).
  const localShellArgs = isMac ? ['-l'] : [];
  const localShellEnv = (e) => (isMac && !e.LANG ? { ...e, LANG: 'en_US.UTF-8' } : e);

  let dataDir = env.LOCALAPPDATA || path.join(home, '.local', 'share');
  if (isMac) dataDir = path.join(home, 'Library', 'Application Support');

  return {
    os: platform,
    isWindows,
    isMac,
    toolPath,
    wslPath: isWindows ? win('wsl.exe') : 'wsl',
    tarPath: isWindows ? win('tar.exe') : isMac ? '/usr/bin/tar' : 'tar',
    localShell,
    localShellArgs,
    localShellEnv,
    dataDir,
    sshDirHint: isWindows ? '%USERPROFILE%\\.ssh' : '~/.ssh',
    // Whole features that exist on Windows only (each hides its menu items and refuses its IPC call).
    features: { mstsc: isWindows, mobaxterm: isWindows },
    // The suffix of this OS's update files ('' keeps the Windows names every installed PC reads).
    updateTag: isMac ? `darwin-${arch}` : '',
    // A Mac without an app menu loses Cmd+C/V/X/A/Z in text fields and Cmd+Q/H/M; Windows has none.
    menuTemplate: isMac ? [{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }] : null,
    modKeyLabel: isMac ? '⌘' : 'Ctrl',
  };
}

module.exports = { forPlatform, current: forPlatform() };
