// Local mode: WSL stops the work-all distro some seconds after its last wsl.exe ends, and tmux with it. While the
// distro's tmux server has a session, a keeper (one wsl.exe running a sleep loop, detached from the app) holds it
// up, so agents keep running after the app is closed, restarted or updated. The loop ends by itself once the
// last session is gone, and WSL may then idle-stop the distro.
'use strict';
const remote = require('./remote');

const NAME = 'wa-keeper';

// The loop; WA_KEEPER_SLEEP (seconds) shortens the wait in tests.
function script(sleepSec = Number(process.env.WA_KEEPER_SLEEP) || 30) {
  const n = Number.isInteger(sleepSec) && sleepSec > 0 && sleepSec <= 3600 ? sleepSec : 30;
  return `while tmux has-session 2>/dev/null; do sleep ${n}; done`;
}

// What wsl.exe hands to bash -c: the loop's shell runs with argv[0] wa-keeper, which CHECK_SCRIPT looks for.
function command(sleepSec) {
  return `exec -a ${NAME} bash -c '${script(sleepSec)}'`;
}

// pgrep -x matches the process name (comm), which exec -a leaves as 'bash'; -f matches the command line, here
// anchored at its start so the pgrep itself (and any shell that merely mentions the name) is never counted.
const CHECK_SCRIPT = `if pgrep -u "$(id -u)" -f '^${NAME} -c ' >/dev/null 2>&1; then echo WA_KEEPER=1; else echo WA_KEEPER=0; fi\n`;

// -> true (one runs), false (none), null (no answer).
function parseCheck(out) {
  const m = /^WA_KEEPER=([01])\r?$/m.exec(String(out || ''));
  return m ? m[1] === '1' : null;
}

// Starts one keeper: wsl.exe detached and hidden, not waited on, so it outlives the app. It starts from the PC's home
// folder and runs in the Linux home: wsl.exe would otherwise carry the app's working folder (an app version's
// folder, which a later update removes) into the distro as /mnt/c/... .
function start({ wslPath, distro, user, spawn = require('child_process').spawn, sleepSec }) {
  remote.launch('', { kind: 'local', wsl: { distro, user } }, { wslPath }); // validates the distro and user names
  const child = spawn(wslPath, ['-d', distro, '-u', user, '--cd', '~', '-e', 'bash', '-c', command(sleepSec)],
    { detached: true, stdio: 'ignore', windowsHide: true, cwd: require('os').homedir() });
  child.on('error', () => {}); // a wsl.exe that cannot start: the next check finds none and tries again
  child.unref();
  return child;
}

// At most one keeper: asks through the hub's control channel (run(script) -> { out }) and starts one only when
// the answer is that none runs. -> 'running' | 'started' | 'unknown' (no answer: nothing started).
async function ensure({ run, ...opts }) {
  let found;
  try { found = parseCheck((await run(CHECK_SCRIPT)).out); } catch { return 'unknown'; }
  if (found === null) return 'unknown';
  if (found) return 'running';
  start(opts);
  return 'started';
}

// The projects of a hub tree that have a tmux session (windows).
const sessionsOf = (tree) => (Array.isArray(tree) ? tree.filter((p) => p && Array.isArray(p.windows) && p.windows.length).length : 0);

// When to check, from the trees the hub sends: as sessions appear (the keeper of an earlier run may still hold the
// distro, or may have ended with the last session), then every recheckMs (retryMs after no answer). One check at
// a time. tree(count) -> the check's promise, or null when none is due.
class Keeper {
  constructor(ensureFn, { recheckMs = 5 * 60 * 1000, retryMs = 30 * 1000, now = Date.now } = {}) {
    Object.assign(this, { ensureFn, recheckMs, retryMs, now });
    this.had = false;
    this.busy = false;
    this.at = 0;
    this.last = null;
  }

  tree(sessions) {
    if (!(sessions > 0)) { this.had = false; return null; }
    if (this.busy) return null;
    const wait = this.last === 'unknown' ? this.retryMs : this.recheckMs;
    if (this.had && this.now() - this.at < wait) return null;
    this.had = true;
    this.at = this.now();
    this.busy = true;
    return Promise.resolve().then(() => this.ensureFn()).catch(() => 'unknown').then((r) => {
      this.last = r;
      this.busy = false;
      return r;
    });
  }
}

module.exports = { NAME, script, command, CHECK_SCRIPT, parseCheck, start, ensure, sessionsOf, Keeper };
