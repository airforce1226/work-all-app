// Local mode setup: a resumable step machine that installs WSL 2, the dedicated `work-all` distro,
// its Linux user, the bundled server side (bootstrap.sh --local) and, in the internal build, Claude Code with
// superpowers (agent/setup.sh, run as the Linux user). Nothing here spawns directly:
// the caller injects `run` (plain wsl.exe argv) and `elevate` (one UAC-elevated command), so tests
// fake both. State (step, linux user) lives in stateFile; the password is never stored or logged.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const wsl = require('./wsl');

const STEPS = ['check', 'wsl', 'reboot', 'distro', 'user', 'bootstrap', 'agents', 'memory', 'done'];
const MIN_BUILD = 19045;
const MIN_PASSWORD = 8;
const MIN = 60 * 1000;
// bootTime is Date.now() - os.uptime(): two app starts in the same Windows session differ by a moment, not minutes.
const SAME_BOOT_MS = 2 * MIN;
const ROOT_PATH = 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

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
  notfoundAgain: 'work-all 리눅스를 또 찾을 수 없습니다. PC를 다시 시작한 뒤 work-all을 다시 열고 다시 시도를 눌러 주세요. 다시 시작한 뒤에도 같으면 처음부터 다시를 눌러 주세요.',
  featureBlocked: '관리자 권한으로 설치해도 Windows의 WSL 기능이 켜지지 않습니다. 회사 PC라면 담당자에게 WSL과 가상 머신 플랫폼 기능을 켜 달라고 요청해 주세요.',
  unusable: 'work-all 리눅스가 설치됐지만 시작되지 않습니다. PC를 다시 시작한 뒤 다시 시도해 주세요. 그래도 같으면 처음부터 다시를 눌러 주세요.',
  failed: '설치 중 문제가 생겼습니다. 자세히를 눌러 내용을 확인해 주세요.',
  agents: 'Claude Code를 설치하지 못했습니다. 인터넷 연결을 확인하고 다시 하세요',
};

// What the agents step installs (agent/setup.sh's kinds): Claude Code with the superpowers plugin in the internal
// build, whose people outside the team work on their own PC; nothing in the public one (as before).
function agentsFor(edition) { return edition === 'internal' ? ['claude', 'superpowers'] : []; }

// The AI 연결 screen (company AI or a personal Claude login) shows once, after the setup of a local profile in the
// internal build; ui is ui.json, where the page's wa:ai-connect-seen records it.
function aiConnectDue({ edition, local, ui }) {
  return edition === 'internal' && !!local && !(ui && ui.aiConnectShown === true);
}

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

// --- progress (status().progress, the % on 내 PC에서 쓰기) ---
// Each step's share of the whole setup, by how long it takes; reboot counts as wsl's (the page's localStepOrder).
const STEP_WEIGHTS = { check: 1, wsl: 6, distro: 40, user: 4, bootstrap: 35, agents: 12, memory: 2 };
const stepOrder = (withAgents) => ['check', 'wsl', 'distro', 'user', 'bootstrap', ...(withAgents ? ['agents'] : []), 'memory', 'done'];

// The whole setup in %: the steps before this one, plus this step's measured part (sub, 0..1; none counts 0). 100 only
// at done; never more than 99 before it.
function overallPercent({ order, step, sub }) {
  if (step === 'done') return 100;
  const s = step === 'reboot' ? 'wsl' : step;
  const parts = order.filter((x) => x !== 'done');
  const i = parts.indexOf(s);
  if (i < 0) return 0;
  const sum = (a) => a.reduce((n, x) => n + (STEP_WEIGHTS[x] || 0), 0);
  const f = Number.isFinite(sub) ? Math.min(1, Math.max(0, sub)) : 0;
  return Math.min(99, Math.floor(((sum(parts.slice(0, i)) + STEP_WEIGHTS[s] * f) / sum(parts)) * 100));
}

// wsl --install prints its download as a bar redrawn in place ("[====  45.0%  ]"): the last % in the output, as 0..1,
// or null when it printed none. The import after the download prints no %, so the download counts as 80% of the step.
const DOWNLOAD_SHARE = 0.8;
function wslInstallFraction(text) {
  const all = [...String(text || '').matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)].map((m) => Number(m[1])).filter((n) => n <= 100);
  return all.length ? (all[all.length - 1] / 100) * DOWNLOAD_SHARE : null;
}

// bootstrap.sh announces its numbered steps as "[k/N] name": the steps before the last one announced, as 0..1.
function bootstrapFraction(text) {
  const all = [...String(text || '').matchAll(/^\[(\d+)\/(\d+)\]/gm)];
  if (!all.length) return null;
  const [, k, n] = all[all.length - 1].map(Number);
  return n > 0 ? Math.min(1, Math.max(0, (k - 1) / n)) : null;
}

// The latest line of a command's output for the screen: no escape codes, not a bare progress bar, at most 120
// characters; '' when none.
function liveLine(text) {
  const lines = String(text || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/[\r\n]+/).map((l) => l.trim())
    .filter((l) => l && !/^[\[\]=\s\d.%>#|-]*$/.test(l));
  const l = lines.length ? lines[lines.length - 1] : '';
  return l.length > 120 ? l.slice(0, 119) + '…' : l;
}

// What WSL answers when it cannot start a distro at all (not a command failing inside it).
const START_ERRORS = ['reboot', 'virtualization', 'feature'];
const RAN_ERRORS = ['virtualization', 'feature']; // the same, for a command after the distro already started

// The kinds of output a long step reads its progress from.
const MEASURE = { distro: wslInstallFraction, bootstrap: bootstrapFraction };

class LocalSetup {
  // bootTime (ms): when Windows last started, to tell whether the PC restarted since the elevated install. log: one
  // line for the app log.
  // agents: agent/setup.sh's kinds for the agents step (agentsFor); none skips it.
  constructor({ run, elevate, stateFile, bundleDir, wslconfigPath, windowsUser, windowsBuild, arch, location, wslPath, bootTime, log, agents = [] }) {
    if (!Array.isArray(agents) || !agents.every((a) => /^[a-z]+$/.test(a))) throw new Error('agents: plain tool names only');
    Object.assign(this, { _run: run, _elevate: elevate, stateFile, bundleDir, wslconfigPath, windowsBuild, arch, location, agents: [...agents] });
    this.wslPath = wslPath || 'wsl.exe';
    this.bootTime = Number.isFinite(bootTime) ? bootTime : Date.now() - os.uptime() * 1000;
    this._log = typeof log === 'function' ? log : () => {};
    this.state = { step: 'check', user: wsl.linuxUserName(windowsUser), admin: false, installedAt: 0, featureTries: 0, notfoundBoot: 0 };
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (STEPS.includes(s.step)) this.state.step = s.step;
      if (typeof s.user === 'string' && s.user) this.state.user = s.user;
      this.state.admin = !!s.admin;
      if (Number.isFinite(s.installedAt)) this.state.installedAt = s.installedAt;
      if (Number.isFinite(s.featureTries)) this.state.featureTries = s.featureTries;
      if (Number.isFinite(s.notfoundBoot)) this.state.notfoundBoot = s.notfoundBoot;
    } catch (e) { /* first run */ }
    this.needs = this.state.step === 'reboot' ? 'reboot' : (this.state.admin && this.state.step === 'wsl' ? 'admin' : null);
    if (this.state.step === 'user') this.needs = 'password';
    this.error = null;
    this._live = null; // the long command of this step: { step, startedAt, text, sub }
    this._running = false;
    this._shown = 0; // the % last shown: it never goes back (a vanished distro sends the steps back)
  }

  // { percent, sub (this step's measured part, 0..1, or null), elapsedMs and line (the latest output line) while a
  // long command of this step runs }.
  progress(now = Date.now()) {
    const step = this.state.step;
    const live = this._running && this._live && this._live.step === step ? this._live : null;
    const sub = live && Number.isFinite(live.sub) ? live.sub : null;
    const p = overallPercent({ order: stepOrder(this.agents.length > 0), step, sub });
    this._shown = step === 'done' ? 100 : Math.max(this._shown, p);
    const r = { percent: this._shown, sub };
    if (live) Object.assign(r, { elapsedMs: Math.max(0, now - live.startedAt), line: liveLine(live.text) });
    return r;
  }

  // onData for the long command of this step: keeps the output's tail (decoded as _exec does, carriage returns kept)
  // and the step's measured part.
  _watch() {
    const step = this.state.step;
    const live = { step, startedAt: Date.now(), text: '', sub: null };
    this._live = live;
    const bufs = { out: Buffer.alloc(0), err: Buffer.alloc(0) };
    const KEEP = 16 * 1024;
    return (chunk, stream = 'out') => {
      let b = Buffer.concat([bufs[stream] || Buffer.alloc(0), Buffer.from(chunk)]);
      if (b.length > KEEP) { let drop = b.length - KEEP; drop += drop % 2; b = b.subarray(drop); } // even: UTF-16 stays aligned
      bufs[stream] = b;
      const dec = (x) => wsl.decodeWslOutput(x, { keepCR: true });
      live.text = [dec(bufs.out), dec(bufs.err)].filter(Boolean).join('\n');
      const f = MEASURE[step] ? MEASURE[step](live.text) : null;
      if (f !== null) live.sub = Math.max(live.sub || 0, f);
    };
  }

  status() {
    const s = { step: this.state.step, needs: this.needs, error: this.error, progress: this.progress() };
    if (s.step === 'done') s.profile = this.profile();
    return s;
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const { step, user, admin, installedAt, featureTries, notfoundBoot } = this.state;
      fs.writeFileSync(this.stateFile, JSON.stringify({ step, user, admin, installedAt, featureTries, notfoundBoot }));
    } catch (e) { /* state is a convenience; the steps re-detect */ }
  }

  _go(step) { this.state.step = step; this.needs = null; this._live = null; this._save(); }

  _fail(code, detail, message) {
    if (code === 'notfound' && !message) message = this._notfoundMessage();
    this.error = { code, message: message || MESSAGES[code] || MESSAGES.failed, detail: tail(detail) };
    return false;
  }

  // The work-all Linux gone again in the same Windows session: a fresh install right after works until the next call
  // and vanishes again, over and over (a real PC, 2026-12-17), and only a restart of the PC ends it. The first time
  // says the retry installs it anew; a second time before a restart asks for the restart.
  _notfoundMessage() {
    const again = this.state.notfoundBoot > 0 && Math.abs(this.bootTime - this.state.notfoundBoot) < SAME_BOOT_MS;
    this.state.notfoundBoot = this.bootTime;
    this._save();
    return again ? MESSAGES.notfoundAgain : MESSAGES.notfound;
  }

  // A failed call inside the distro (user, bootstrap steps): a distro that is gone sends the setup back to the distro
  // step, so the next run installs it again instead of failing the same way each time.
  // A WSL that cannot start any distro (the optional feature off, virtualization, a restart pending) goes the way the
  // distro step's start check sends it (_notStarting), not back to the same password screen.
  // routes: the codes sent there; a command that ran inside a distro already started leaves out the broad reboot
  // pattern (its own output may mention a restart).
  _distroFail(r, detail = r.text, routes = START_ERRORS) {
    const code = wsl.errorOf(r.text) || 'failed';
    if (routes.includes(code)) return this._notStarting(code, detail);
    if (code === 'notfound') this._go('distro');
    return this._fail(code, detail);
  }

  // A distro WSL cannot start. Before the restart the elevated WSL install needs: the restart. The WSL feature off: the
  // elevated install again (needs admin at the wsl step; it turns the feature on and asks for the restart), once: a
  // feature still off after that install and a restart is something only the PC's administrator can change (a policy),
  // said so at the distro step instead of another round of UAC and restart. Else the error with its output at the
  // distro step, whose next run starts the distro first.
  _notStarting(code, detail) {
    if (!this._restarted()) { this._go('reboot'); this.needs = 'reboot'; return true; }
    if (code === 'feature' && this.state.featureTries < 1) {
      this.state.featureTries += 1;
      this.state.admin = true;
      this._go('wsl');
      this.needs = 'admin';
      return this._fail('feature', detail);
    }
    if (code === 'feature') { this._go('distro'); return this._fail('featureBlocked', detail); }
    this._go('distro');
    return this._fail(code, detail);
  }

  // decodeWslOutput tells wsl.exe's own UTF-16 messages from UTF-8 command output by NUL bytes.
  async _exec(args, { input, timeoutMs, onData } = {}) {
    let r;
    try { r = await this._run(this.wslPath, args, onData ? { input, timeoutMs, onData } : { input, timeoutMs }); } catch (e) { return { code: -1, text: String(e && e.message || e) }; }
    const dec = (b) => (typeof b === 'string' ? b : wsl.decodeWslOutput(b));
    return { code: r.code, text: [dec(r.out), dec(r.err)].filter(Boolean).join('\n') };
  }

  // wsl -e looks the program up in the PATH WSL gives the session, which may lack the sbin folders (a real PC:
  // "execvpe(useradd) failed: No such file or directory"), so every root command goes through env with the usual PATH.
  _inDistro(args, opts) { return this._exec(['-d', wsl.DISTRO, '-u', 'root', '-e', '/usr/bin/env', ROOT_PATH, ...args], opts); }

  async next({ password } = {}) {
    this.error = null;
    if (this.state.step === 'done') return this.status();
    this._running = true;
    try { await this._steps(password); } finally { this._running = false; this._live = null; }
    return this.status();
  }

  async _steps(password) {
    for (let guard = 0; guard < STEPS.length * 2; guard++) {
      const before = this.state.step;
      const ok = await this['_' + before]({ password });
      if (!ok || this.needs || this.state.step === 'done') break;
      if (this.state.step === before) break;
    }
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
    if (this._restarted() && code === 'feature') return this._notStarting(code, st.text); // the elevated install again
    if (this._restarted() && code === 'virtualization') { this.needs = null; return this._fail(code, st.text); }
    this.needs = 'reboot';
    return true;
  }

  async _distro() {
    const list = await this._exec(['-l', '-v']);
    if (list.code === 0 && wsl.parseList(list.text).some((d) => d.name === wsl.DISTRO)) return this._distroStarts();
    const [cmd] = wsl.installCommands({ supportsNamed: true, location: this.location });
    const r = await this._exec(cmd.slice(1), { timeoutMs: 30 * MIN, onData: this._watch() });
    const code = wsl.errorOf(r.text);
    // WSL answering before the restart its install needs (wsl --version works, the VM platform does not yet): the
    // restart, not an error. After a restart (or with no elevated install) the same answer is the real problem and is
    // shown with its output: the reboot pattern is broad, and a lasting failure must not loop on 'restart the PC'.
    if (r.code !== 0 && START_ERRORS.includes(code)) return this._notStarting(code, r.text);
    if (r.code !== 0 && code !== 'exists') return this._fail(code || 'failed', r.text);
    return this._distroStarts();
  }

  // The distro is started once before the user step. A real PC listed work-all (and unregistered it) while every
  // `wsl -d work-all` said WSL_E_DISTRO_NOT_FOUND, right after the elevated WSL install with no restart: the user step
  // sent it back here, the list sent it on to the password again, and the person saw step 4/8 over and over. Before
  // the restart that install needs, a distro that does not start asks for the restart; after it (or with no elevated
  // install) the failure is shown with its output and stays at this step.
  async _distroStarts() {
    const r = await this._inDistro(['true'], { timeoutMs: 3 * MIN });
    if (r.code === 0) { this._go('user'); this.needs = 'password'; return true; }
    const list = await this._exec(['-l', '-v']);
    const ver = await this._exec(['--version']);
    const one = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    this._log(`local setup: ${wsl.DISTRO} is listed but does not start (exit ${r.code}): ${one(r.text)} | wsl -l -v: ${one(list.text)} | wsl --version: ${one(ver.text)}`);
    const code = wsl.errorOf(r.text);
    return this._notStarting(START_ERRORS.includes(code) ? code : 'unusable', `${list.text}\n${r.text}`); // tail keeps the error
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
      const hasErr = wsl.errorOf(has.text);
      if (hasErr === 'notfound' || START_ERRORS.includes(hasErr)) return this._distroFail(has);
      if (has.code === 0 && wsl.isSystemUid(has.text)) continue;
      user = name;
      exists = has.code === 0;
      break;
    }
    if (!user) { this.needs = 'password'; return this._fail('failed', `${this.state.user}, ${wsl.USER_FALLBACKS.join(', ')}: system accounts`); }
    if (user !== this.state.user) { this._log(`local setup: ${this.state.user} is a system account in the distro, using ${user}`); this.state.user = user; this._save(); }
    if (!exists) {
      const add = await this._inDistro(['useradd', '-m', '-s', '/bin/bash', '-G', 'sudo', user]);
      if (add.code !== 0) { this.needs = 'password'; return this._distroFail(add, add.text, RAN_ERRORS); }
    }
    const pw = await this._inDistro(['chpasswd'], { input: `${user}:${password}\n` });
    if (pw.code !== 0) { this.needs = 'password'; return this._distroFail(pw, '', RAN_ERRORS); } // output could echo input
    const conf = await this._inDistro(['sh', '-c', 'cat > /etc/wsl.conf'], { input: wsl.wslConf(user) });
    if (conf.code !== 0) return this._distroFail(conf, conf.text, RAN_ERRORS);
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
    const r = await this._inDistro(['bash', '/root/work-all-server/bootstrap.sh', '--local', user], { timeoutMs: 20 * MIN, onData: this._watch() });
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
    this._go('agents');
    return true;
  }

  // As the Linux user (the tools go in its home), without the logins: the AI 연결 screen after the setup offers them.
  // A failure stays at this step, so 다시 시도 runs only this again (setup.sh skips what is done).
  async _agents() {
    if (this.agents.length) {
      const r = await this._exec(['-d', wsl.DISTRO, '-u', this.state.user, '-e', 'env', 'WA_AGENT_NO_LOGIN=1', 'bash', '-lc',
        `bash /srv/work-all/agent/setup.sh ${this.agents.join(' ')}`], { timeoutMs: 15 * MIN, onData: this._watch() });
      if (wsl.errorOf(r.text) === 'notfound') return this._distroFail(r);
      if (r.code !== 0) return this._fail('agents', r.text);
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
// that cannot start is code -1). input goes to stdin; past timeoutMs the program is killed. onData(chunk, 'out'|'err')
// sees the output as it comes (the progress of a long step).
function makeRun(spawn) {
  return (file, args, { input, timeoutMs = 5 * MIN, onData } = {}) => new Promise((resolve) => {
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
    const seen = (d, stream) => { if (onData) try { onData(d, stream); } catch (e) { /* progress only */ } };
    p.stdout.on('data', (d) => { out.push(d); seen(d, 'out'); });
    p.stderr.on('data', (d) => { err.push(d); seen(d, 'err'); });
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

module.exports = { STEPS, STEP_WEIGHTS, MESSAGES, LocalSetup, stepOrder, overallPercent, wslInstallFraction, bootstrapFraction, liveLine, agentsFor, aiConnectDue, serverBundleDir, bundleVersion, versionOf, INSTALLED_VERSION_SCRIPT, needsRebootstrap, windowsArch, distroGone, makeRun, elevateScript };
