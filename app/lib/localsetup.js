// Local mode setup: a resumable step machine that installs WSL 2, the dedicated `work-all` distro,
// its Linux user and the bundled server side (bootstrap.sh --local). Nothing here spawns directly:
// the caller injects `run` (plain wsl.exe argv) and `elevate` (one UAC-elevated command), so tests
// fake both. State (step, linux user) lives in stateFile; the password is never stored or logged.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const wsl = require('./wsl');

const STEPS = ['check', 'wsl', 'reboot', 'distro', 'user', 'bootstrap', 'memory', 'done'];
const MIN_BUILD = 19045;
const MIN_PASSWORD = 8;
const MIN = 60 * 1000;

const MESSAGES = {
  unsupported: 'Windows 10 22H2(빌드 19045) 이상, 64비트 PC에서만 쓸 수 있습니다.',
  virtualization: 'PC의 가상화 기능이 꺼져 있습니다. BIOS/UEFI 설정에서 가상화(Intel VT-x 또는 AMD-V)를 켜 주세요.',
  feature: 'Windows의 WSL 기능이 꺼져 있습니다. 관리자 권한으로 설치를 다시 시도해 주세요.',
  reboot: 'PC를 다시 시작해야 합니다.',
  update: 'WSL이 너무 오래되었습니다. Microsoft Store 또는 관리자 명령 창에서 wsl --update로 WSL을 업데이트해 주세요.',
  cancelled: '관리자 권한 요청이 취소되었습니다.',
  install: 'Windows에 WSL을 설치하지 못했습니다. 다시 시도해 주세요.',
  password: '비밀번호는 8자 이상이어야 합니다.',
  notfound: 'work-all 리눅스를 찾을 수 없습니다. 다시 시도하면 새로 설치합니다.',
  failed: '설치 중 문제가 생겼습니다. 자세히를 눌러 내용을 확인해 주세요.',
};

function serverBundleDir(appPath) { return path.join(appPath, 'server'); }

// VERSION is `layout=1\nrelease=<build id>`; the release id is what identifies the installed copy.
function versionOf(text) {
  const m = /^release=(.*)$/m.exec(String(text || '').replace(/\r/g, ''));
  return m ? m[1].trim() : '';
}

function bundleVersion(dir) {
  try { return versionOf(fs.readFileSync(path.join(dir, 'VERSION'), 'utf8')); } catch (e) { return ''; }
}

// The installed copy's VERSION, read through the hub's control channel (as the Linux user: the file is 644).
const INSTALLED_VERSION_SCRIPT = 'cat /srv/work-all/VERSION 2>/dev/null; true\n';

// Only a bundled release newer than the installed one (build ids are yyyymmddhhmmss, compared as numbers): an older
// app (a downgrade) leaves the newer server side in the distro as it is.
const byNumber = new Intl.Collator('en', { numeric: true });
function needsRebootstrap(installedVersion, bundledVersion) {
  const b = String(bundledVersion || '').trim();
  const i = String(installedVersion || '').trim();
  if (!b) return false;
  return !i || byNumber.compare(i, b) < 0;
}

// Exit codes of the elevated `wsl --install` that mean installed, restart needed: ERROR_SUCCESS_REBOOT_REQUIRED (3010),
// ERROR_SUCCESS_RESTART_REQUIRED (1641), and the HRESULT 0x80070BC2, as an unsigned or a signed 32-bit number.
const REBOOT_EXIT = new Set([3010, 1641, 0x80070BC2, 0x80070BC2 | 0]);
const CANCELLED_EXIT = 1223; // ERROR_CANCELLED: the UAC prompt was refused

// The PC's architecture for the setup's x64 check: an x64 app on Windows on ARM runs emulated (process.arch says
// x64), and Windows tells the real one in PROCESSOR_ARCHITEW6432 / PROCESSOR_ARCHITECTURE.
function windowsArch(arch, env = process.env) {
  const arm = [env.PROCESSOR_ARCHITEW6432, env.PROCESSOR_ARCHITECTURE].some((a) => String(a || '').toUpperCase() === 'ARM64');
  return arm ? 'arm64' : arch;
}

const tail = (text, n = 10) => String(text || '').split('\n').filter((l) => l.trim()).slice(-n).join('\n');

class LocalSetup {
  // bootTime (ms): when Windows last started, to tell whether the PC restarted since the elevated install. log: one
  // line for the app log.
  constructor({ run, elevate, stateFile, bundleDir, wslconfigPath, windowsUser, windowsBuild, arch, location, wslPath, bootTime, log }) {
    Object.assign(this, { _run: run, _elevate: elevate, stateFile, bundleDir, wslconfigPath, windowsBuild, arch, location });
    this.wslPath = wslPath || 'wsl.exe';
    this.bootTime = Number.isFinite(bootTime) ? bootTime : Date.now() - os.uptime() * 1000;
    this._log = typeof log === 'function' ? log : () => {};
    this.state = { step: 'check', user: wsl.linuxUserName(windowsUser), admin: false, installedAt: 0 };
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (STEPS.includes(s.step)) this.state.step = s.step;
      if (typeof s.user === 'string' && s.user) this.state.user = s.user;
      this.state.admin = !!s.admin;
      if (Number.isFinite(s.installedAt)) this.state.installedAt = s.installedAt;
    } catch (e) { /* first run */ }
    this.needs = this.state.step === 'reboot' ? 'reboot' : (this.state.admin && this.state.step === 'wsl' ? 'admin' : null);
    if (this.state.step === 'user') this.needs = 'password';
    this.error = null;
  }

  status() {
    const s = { step: this.state.step, needs: this.needs, error: this.error };
    if (s.step === 'done') s.profile = this.profile();
    return s;
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const { step, user, admin, installedAt } = this.state;
      fs.writeFileSync(this.stateFile, JSON.stringify({ step, user, admin, installedAt }));
    } catch (e) { /* state is a convenience; the steps re-detect */ }
  }

  _go(step) { this.state.step = step; this.needs = null; this._save(); }

  _fail(code, detail, message) {
    this.error = { code, message: message || MESSAGES[code] || MESSAGES.failed, detail: tail(detail) };
    return false;
  }

  // A failed call inside the distro (user, bootstrap steps): a distro that is gone sends the setup back to the distro
  // step, so the next run installs it again instead of failing the same way each time.
  _distroFail(r, detail = r.text) {
    const code = wsl.errorOf(r.text) || 'failed';
    if (code === 'notfound') this._go('distro');
    return this._fail(code, detail);
  }

  // decodeWslOutput tells wsl.exe's own UTF-16 messages from UTF-8 command output by NUL bytes.
  async _exec(args, { input, timeoutMs } = {}) {
    let r;
    try { r = await this._run(this.wslPath, args, { input, timeoutMs }); } catch (e) { return { code: -1, text: String(e && e.message || e) }; }
    const dec = (b) => (typeof b === 'string' ? b : wsl.decodeWslOutput(b));
    return { code: r.code, text: [dec(r.out), dec(r.err)].filter(Boolean).join('\n') };
  }

  _inDistro(args, opts) { return this._exec(['-d', wsl.DISTRO, '-u', 'root', '-e', ...args], opts); }

  async next({ password } = {}) {
    this.error = null;
    if (this.state.step === 'done') return this.status();
    for (let guard = 0; guard < STEPS.length * 2; guard++) {
      const before = this.state.step;
      const ok = await this['_' + before]({ password });
      if (!ok || this.needs || this.state.step === 'done') break;
      if (this.state.step === before) break;
    }
    return this.status();
  }

  async _check() {
    if (this.arch !== 'x64' || !(this.windowsBuild >= MIN_BUILD)) return this._fail('unsupported', `build=${this.windowsBuild} arch=${this.arch}`);
    this._go('wsl');
    return true;
  }

  // Whether WSL is there: `wsl --status` answers, or `wsl --version` answers with a version (--status may fail on a
  // working WSL, e.g. while its service starts). -> { installed, st (the --status result), v (parsed --version) }.
  async _detect() {
    const st = await this._exec(['--status']);
    const ver = await this._exec(['--version']);
    const v = wsl.parseVersion(ver.text);
    return { installed: st.code === 0 || (ver.code === 0 && !!v.wsl), st, v };
  }

  // Whether Windows started again since the elevated install (or there was none): only then do the errors of
  // `wsl --status` say something; before the restart they are the restart still pending.
  _restarted() { return !this.state.installedAt || this.bootTime > this.state.installedAt; }

  async _wsl() {
    let justInstalled = false;
    if (this.state.admin) { // the UI acknowledged needs:'admin'
      const r = await this._elevate(this.wslPath, ['--install', '--no-distribution']).catch(() => ({ code: -1 }));
      const code = Number(r && r.code);
      if (code !== 0 && !REBOOT_EXIT.has(code)) {
        this.needs = 'admin';
        return code === CANCELLED_EXIT ? this._fail('cancelled', `exit ${code}`) : this._fail('failed', `exit ${code}`, MESSAGES.install);
      }
      this.state.admin = false;
      this.state.installedAt = Date.now();
      if (code !== 0) { this._go('reboot'); this.needs = 'reboot'; return true; }
      this._save();
      justInstalled = true; // checked once now: a PC that needs no restart goes on
    }
    const { installed, v: found } = await this._detect();
    if (!installed && justInstalled) { this._go('reboot'); this.needs = 'reboot'; return true; }
    if (!installed) { this.state.admin = true; this._save(); this.needs = 'admin'; return true; }
    let v = found;
    if (!wsl.supportsNamedInstall(v)) {
      await this._exec(['--update'], { timeoutMs: 10 * MIN });
      v = wsl.parseVersion((await this._exec(['--version'])).text);
      if (!wsl.supportsNamedInstall(v)) return this._fail('update', `wsl ${v.wsl}`);
    }
    this._go('distro');
    return true;
  }

  // After the restart a WSL that still does not start says why (virtualization off, the feature missing) instead of
  // asking for yet another restart.
  async _reboot() {
    const { installed, st } = await this._detect();
    if (installed) { this._go('wsl'); return true; }
    const code = wsl.errorOf(st.text);
    if (this._restarted() && (code === 'virtualization' || code === 'feature')) { this.needs = null; return this._fail(code, st.text); }
    this.needs = 'reboot';
    return true;
  }

  async _distro() {
    const list = await this._exec(['-l', '-v']);
    if (list.code === 0 && wsl.parseList(list.text).some((d) => d.name === wsl.DISTRO)) { this._go('user'); this.needs = 'password'; return true; }
    const [cmd] = wsl.installCommands({ supportsNamed: true, location: this.location });
    const r = await this._exec(cmd.slice(1), { timeoutMs: 30 * MIN });
    const code = wsl.errorOf(r.text);
    // WSL answering before the restart its install needs (wsl --version works, the VM platform does not yet): the
    // restart, not an error. After a restart (or with no elevated install) the same answer is the real problem and is
    // shown with its output: the reboot pattern is broad, and a lasting failure must not loop on 'restart the PC'.
    if (r.code !== 0 && !this._restarted() && (code === 'reboot' || code === 'virtualization' || code === 'feature')) {
      this._go('reboot');
      this.needs = 'reboot';
      return true;
    }
    if (r.code !== 0 && code !== 'exists') return this._fail(code || 'failed', r.text);
    this._go('user');
    this.needs = 'password';
    return true;
  }

  async _user({ password } = {}) {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
      this.needs = 'password';
      return password === undefined ? true : this._fail('password', '');
    }
    // The account: the name from the Windows user, else work, else workall when a system account (a package's
    // service user) already has the name.
    let user = null;
    let exists = false;
    for (const name of [this.state.user, ...wsl.USER_FALLBACKS.filter((n) => n !== this.state.user)]) {
      const has = await this._inDistro(['id', '-u', name]);
      if (wsl.errorOf(has.text) === 'notfound') return this._distroFail(has);
      if (has.code === 0 && wsl.isSystemUid(has.text)) continue;
      user = name;
      exists = has.code === 0;
      break;
    }
    if (!user) { this.needs = 'password'; return this._fail('failed', `${this.state.user}, ${wsl.USER_FALLBACKS.join(', ')}: system accounts`); }
    if (user !== this.state.user) { this._log(`local setup: ${this.state.user} is a system account in the distro, using ${user}`); this.state.user = user; this._save(); }
    if (!exists) {
      const add = await this._inDistro(['useradd', '-m', '-s', '/bin/bash', '-G', 'sudo', user]);
      if (add.code !== 0) { this.needs = 'password'; return this._distroFail(add); }
    }
    const pw = await this._inDistro(['chpasswd'], { input: `${user}:${password}\n` });
    if (pw.code !== 0) { this.needs = 'password'; return this._distroFail(pw, ''); } // output could echo input
    const conf = await this._inDistro(['sh', '-c', 'cat > /etc/wsl.conf'], { input: wsl.wslConf(user) });
    if (conf.code !== 0) return this._distroFail(conf);
    await this._exec(['--terminate', wsl.DISTRO]);
    this._go('bootstrap');
    return true;
  }

  // bootstrap refuses files not owned by root and /mnt/c shows uid 1000, so run from a root-owned copy
  async _installServer(user = this.state.user) {
    if (!(await this._ensureWslConf(user))) return false;
    const cp = await this._inDistro(['sh', '-c',
      'rm -rf /root/work-all-server && cp -r "$(wslpath -a "$1")" /root/work-all-server && chown -R root:root /root/work-all-server',
      'sh', this.bundleDir]);
    if (cp.code !== 0) return this._fail(wsl.errorOf(cp.text) || 'failed', cp.text);
    const r = await this._inDistro(['bash', '/root/work-all-server/bootstrap.sh', '--local', user], { timeoutMs: 20 * MIN });
    if (r.code !== 0) return this._fail(wsl.errorOf(r.text) || 'failed', r.text);
    return true;
  }

  // A distro set up before wsl.conf had [interop] gets it here (rebootstrap after an update). wsl.conf applies when the
  // distro starts again: it is restarted now only when the account's tmux has no session (exit 1: no server), else
  // the change waits for the next start (the PC restarting, or the distro idle-stopping after the last session).
  async _ensureWslConf(user) {
    const cur = await this._inDistro(['cat', '/etc/wsl.conf']);
    if (wsl.errorOf(cur.text) === 'notfound') return this._fail('notfound', cur.text);
    if (cur.code === 0 && wsl.hasNoWindowsPath(cur.text)) return true;
    const w = await this._inDistro(['sh', '-c', 'cat > /etc/wsl.conf'], { input: wsl.wslConf(user) });
    if (w.code !== 0) return this._fail(wsl.errorOf(w.text) || 'failed', w.text);
    const t = await this._exec(['-d', wsl.DISTRO, '-u', user, '-e', 'tmux', 'has-session']);
    if (t.code === 1) await this._exec(['--terminate', wsl.DISTRO]);
    this._log(`local setup: /etc/wsl.conf without the Windows PATH${t.code === 1 ? ', distro restarted' : ', applies at the next start'}`);
    return true;
  }

  async _bootstrap() {
    if (!(await this._installServer())) {
      if (this.error && this.error.code === 'notfound') this._go('distro');
      return false;
    }
    this._go('memory');
    return true;
  }

  // After an app update whose bundled server differs from the installed one: the bootstrap step again, the step
  // left as it is. user: the profile's Linux user (the state file may be gone). -> { ok: true } | { ok: false, error }.
  async rebootstrap({ user } = {}) {
    this.error = null;
    if (user !== undefined && !/^[a-z_][a-z0-9_-]*$/.test(String(user))) return { ok: false, error: { code: 'failed', message: MESSAGES.failed, detail: 'bad user' } };
    return (await this._installServer(user || this.state.user)) ? { ok: true } : { ok: false, error: this.error };
  }

  async _memory() {
    try {
      let buf = null;
      try { buf = fs.readFileSync(this.wslconfigPath); } catch (e) { /* no file yet */ }
      if (buf && !wsl.wslConfigIsText(buf)) this._log('local setup: .wslconfig is not UTF-8 text (UTF-16 or NUL bytes), left as it is');
      else {
        const m = wsl.mergeWslConfig(buf ? buf.toString('utf8') : '');
        if (m.changed) fs.writeFileSync(this.wslconfigPath, m.text);
      }
    } catch (e) { return this._fail('failed', String(e && e.message || e)); }
    this._go('done');
    return true;
  }

  profile() {
    return { name: 'local', kind: 'local', wsl: { distro: wsl.DISTRO, user: this.state.user }, paths: {} };
  }
}

// After `wsl --unregister work-all` failed with something other than not-found (main.js wa:local-remove): whether
// the distro is gone anyway, so 처음부터 다시 can still reset the setup. list: `wsl -l -q` -> { code, text }. Gone
// when the list answers without work-all; with no answer (WSL not installed or not running yet) only when the setup
// never got to installing it (check, wsl, reboot).
function distroGone({ list, step }) {
  if (list && list.code === 0) return !wsl.parseQuietList(list.text).includes(wsl.DISTRO);
  return ['check', 'wsl', 'reboot'].includes(step);
}

// `run` for LocalSetup over child_process.spawn: -> { code, out: Buffer, err: Buffer }, never rejects (a program
// that cannot start is code -1). input goes to stdin; past timeoutMs the program is killed.
function makeRun(spawn) {
  return (file, args, { input, timeoutMs = 5 * MIN } = {}) => new Promise((resolve) => {
    const out = [];
    const err = [];
    let done = false;
    let timer = null;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out: Buffer.concat(out), err: Buffer.concat(err) });
    };
    let p;
    try { p = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); } catch (e) {
      err.push(Buffer.from(String(e && e.message || e)));
      finish(-1);
      return;
    }
    timer = setTimeout(() => { try { p.kill(); } catch (e) { /* gone */ } }, timeoutMs);
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', (e) => { err.push(Buffer.from(String(e && e.message || e))); finish(-1); });
    p.on('close', (code) => finish(code == null ? -1 : code));
    p.stdin.on('error', () => {});
    p.stdin.end(input == null ? undefined : input);
  });
}

// The PowerShell line `elevate` runs: one UAC prompt, waits, and exits with the program's exit code; a refused
// prompt throws in Start-Process and becomes 1223 (ERROR_CANCELLED).
function elevateScript(file, args) {
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const list = args.length ? ` -ArgumentList ${args.map(q).join(',')}` : '';
  return `try { $p = Start-Process -FilePath ${q(file)}${list} -Verb RunAs -Wait -PassThru; exit $p.ExitCode } catch { exit 1223 }`;
}

module.exports = { STEPS, MESSAGES, LocalSetup, serverBundleDir, bundleVersion, versionOf, INSTALLED_VERSION_SCRIPT, needsRebootstrap, windowsArch, distroGone, makeRun, elevateScript };
