// work-all app (PoC): one window, projects with their tmux windows in a sidebar, terminals on the right.
// Usage: work-all.exe [--profile <name>] [--config <path>] [--no-update]. Reads the launcher's config.json,
// or the app's own one written by the first-run setup screen. Started through boot.js, which picks the
// newest installed build; this file checks the update channel for a newer one at start (lib/update.js).
'use strict';
const { app, BrowserWindow, ipcMain, Notification, clipboard, Menu, session, dialog, shell, safeStorage, nativeTheme, screen, net, powerSaveBlocker, powerMonitor } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

let win = null;
const btops = new Map(); // webContents id -> { win, pty, size, server, want }: btop windows, each on its own ssh
let splash = null;
let revealMain = () => {}; // shows the main window and closes the splash (createWindow)
let hub = null;
let loadError = null;
let configFile = null;
let loadedCfg = null; // the whole config.json the profile came from
let setupMode = false;
let setupPty = null;
let last = { tree: null, status: null }; // replayed to the page, which may subscribe after the first poll
// Context warnings (lib/hub.js 'context-warning') wait here until the page subscribes: the first agent read may end
// before it does. A reload makes the page subscribe again.
let contextWarningReady = false;
// The conversations already warned, per server account, kept in userData so an app start does not warn again for a
// conversation that stayed above the line: { "<user@host>": [[pane, sessionId], ...] }.
const warnedFile = () => path.join(app.getPath('userData'), 'context-warnings.json');
function warnedContexts(profile) {
  const all = readJsonFile(warnedFile()) || {};
  const list = all[require('./lib/remote').accountOf(profile)];
  return new Map((Array.isArray(list) ? list : []).filter((x) => Array.isArray(x) && x.length === 2
    && /^%\d+$/.test(String(x[0])) && typeof x[1] === 'string').slice(0, 500));
}
function saveWarnedContexts(profile, map) {
  try {
    const all = readJsonFile(warnedFile()) || {};
    all[require('./lib/remote').accountOf(profile)] = [...map].slice(0, 500);
    fs.writeFileSync(warnedFile() + '.tmp', JSON.stringify(all));
    fs.renameSync(warnedFile() + '.tmp', warnedFile());
  } catch (err) { log(`context warnings not saved: ${err.message}`); }
}
const pendingContextWarnings = [];
const toasts = new Set(); // a Notification that is garbage-collected loses its click handler
// 알림 기록: the latest notices of this account, oldest first: agents that ended a turn or ask (notify.log, also
// while watched) and MR pipelines that ended (lib/mrwatch.js). Kept in this process, so a page reload keeps them.
const alerts = [];
let alertSeq = 0;
let alertsKey = null; // the account they belong to (deployKey)
function addAlert(a) {
  const item = { id: ++alertSeq, at: Date.now(), ...a };
  alerts.push(item);
  if (alerts.length > 200) alerts.shift();
  send('wa:alert', item);
  if (phone) phone.alert(item); // 폰 연결: the same alerts on the phone
}
const versions = require('./lib/versions');
const build = versions.readBuild(__dirname); // this app's build; 0 in a dev checkout
// The app inside the package (resources\app); this file may run from an installed build instead.
const bundledDir = app.isPackaged ? path.join(process.resourcesPath, 'app') : __dirname;
const installed = path.resolve(__dirname) !== path.resolve(bundledDir);
// The build's edition (lib/edition.js, app/site/edition.json): an internal build knows the company SSO and
// site, never the work server; without the file, external.
let editionCache = null;
const edition = () => editionCache || (editionCache = require('./lib/edition').load(path.join(__dirname, 'site', 'edition.json'),
  (err) => log(`edition.json ignored: ${err.message}`)));
// The work server's address and host keys this PC was given after an SSO login (lib/siteserver.js,
// userData/site-server.json), or null. Kept once read; whatever saves a new one sets siteServerCache = null.
let siteServerCache = null;
const siteServer = () => siteServerCache || (siteServerCache = loadSiteServer());
// A PC that ran an internal build from before 2026-12-15 and never logged in with SSO since has no
// site-server.json: it is made once from that build's pinned host keys for the saved profile's server
// (fromGateHosts). Not after any SSO verdict: a PC sent to local mode keeps no work server.
function loadSiteServer() {
  const ss = require('./lib/siteserver');
  const dir = app.getPath('userData');
  const s = ss.load(dir);
  if (s || edition().edition !== 'internal' || ss.loadRoute(dir)) return s;
  const r = ss.fromGateHosts(dir, [hub && hub.profile, ...((loadedCfg && loadedCfg.profiles) || [])]);
  if (!r) return null;
  try { ss.save(dir, r); log(`site server restored from the earlier build's host keys (${r.host}:${r.port})`); } catch (err) { log(`site server not restored: ${err.message}`); }
  return r;
}
// The last SSO verdict of this PC (userData/site-route.json): 'local', 'server' or '' before any SSO login.
const siteRoute = () => require('./lib/siteserver').loadRoute(app.getPath('userData'));
const NO_SITE_SERVER = '작업 서버 정보가 없습니다. 설정 > 서버 접속에서 처음 설정으로 돌아가기를 누르고 회사 계정(SSO)으로 다시 로그인하세요';

// 처음 화면 시험 (--first-run-test, started from 설정 > 계정 관리): a second window that starts as a new PC
// would, without touching this PC's own settings: its userData (config, passwords, requests) and its home (the
// SSH key and known_hosts it makes) are a temp folder emptied at each start; it never updates or restarts.
// Set before the single-instance lock, which is per userData, so it runs beside the normal window.
const firstRunTest = process.argv.includes('--first-run-test');
// The PC's own folders, read before the test below swaps them: 내 PC에서 쓰기 in the test sets up the real work-all
// distro, so its disk (--location) and .wslconfig (which WSL reads from the real profile) stay out of the test folder,
// which is emptied at each start.
const realLocalAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const realHomeDir = os.homedir();
if (firstRunTest) {
  // Not under %TEMP%: its files may carry other accounts' permissions (seen on a domain PC), and Windows ssh then
  // refuses the key files there as "UNPROTECTED PRIVATE KEY FILE". %LOCALAPPDATA% is the user's own, as userData is.
  const base = process.platform === 'win32' && process.env.LOCALAPPDATA ? process.env.LOCALAPPDATA : app.getPath('temp');
  // Emptied at each start; a file still locked (a test window still closing) gives a fresh folder beside it.
  const { freshTestDir, tryRemove } = require('./lib/testdir');
  const dir = freshTestDir(base, 'work-all-first-run-test');
  if (base !== app.getPath('temp')) tryRemove(path.join(app.getPath('temp'), 'work-all-first-run-test')); // older builds' place
  const home = path.join(dir, 'home');
  // Windows expands the user's known folders (AppData, Desktop, Downloads …) from %USERPROFILE% and refuses
  // one that does not exist ("Failed to get 'appData' path"), so the test home gets them all first.
  for (const d of [['AppData', 'Roaming'], ['AppData', 'Local'], ['Desktop'], ['Downloads'], ['Documents'], ['Pictures'], ['Music'], ['Videos']]) {
    fs.mkdirSync(path.join(home, ...d), { recursive: true });
  }
  app.setPath('userData', path.join(dir, 'userData'));
  process.env.USERPROFILE = process.env.HOME = home; // os.homedir(): ~/.ssh of this test only
  if (process.platform === 'win32') { // the launcher's config.json (lib/config.js) and the like: this test's own
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  }
}

const platform = require('./lib/platform').current; // OS values: tool paths, shell, menu, features
// Windows ties toasts and taskbar pins to this id; the API exists on Windows only.
if (platform.isWindows) app.setAppUserModelId('work-all.app');
// Dark native title bars (Windows 10/11 draw the caption and its buttons in the dark theme).
nativeTheme.themeSource = 'dark';
// A second start only raises the first window. app.exit, not quit: quit would still run whenReady.
const primary = app.requestSingleInstanceLock();
if (!primary) app.exit(0);
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

function send(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

ipcMain.on('wa:context-warning-ready', (e) => {
  if (!win || e.sender !== win.webContents) return;
  contextWarningReady = true;
  for (const c of pendingContextWarnings.splice(0)) send('wa:context-warning', c);
});

// To every btop window.
function sendBtop(channel, ...args) {
  for (const b of btops.values()) if (!b.win.isDestroyed()) b.win.webContents.send(channel, ...args);
}

const ownConfigPath = () => path.join(app.getPath('userData'), 'config.json');

// Screen language (lib/lang.js, renderer/i18n.js): read once, after app ready (the system language is
// known only then). The page gets it through wa.i18n; T() translates the few native surfaces here.
let screenLang = null;
const langFile = () => path.join(app.getPath('userData'), 'language.json');
function systemLanguages() {
  let list = [];
  try { list = app.getPreferredSystemLanguages(); } catch { /* older Electron */ }
  return list && list.length ? list : [app.getLocale()];
}
function language() {
  if (screenLang) return screenLang;
  let stored = null;
  try { stored = JSON.parse(fs.readFileSync(langFile(), 'utf8')); } catch { /* none yet */ }
  const systemLangs = systemLanguages();
  // Any sign of an earlier run: a config.json of the app or the launcher, a --config file, the page's ui.json
  // (not the log: this run has written it already).
  const cfgArg = process.argv.indexOf('--config');
  const earlier = [ownConfigPath(), require('./lib/config').launcherPath(), cfgArg >= 0 ? process.argv[cfgArg + 1] : null,
    path.join(app.getPath('userData'), 'ui.json')];
  const hadConfig = earlier.some((f) => { try { return !!f && fs.existsSync(f); } catch { return false; } });
  const d = require('./lib/lang').decide(stored, { hadConfig, internal: edition().edition === 'internal', systemLangs });
  if (!app.isReady()) return { pref: d.pref, lang: d.lang, dict: null, tr: (x) => x }; // not kept: asked again once ready
  if (d.write) { try { fs.writeFileSync(langFile(), JSON.stringify(d.write)); } catch (err) { log(`language.json not written: ${err.message}`); } }
  let dict = null;
  if (d.lang === 'en') {
    try { // only the entries with English: the null ones (text never on screen, some of it whole scripts) stay here
      const all = JSON.parse(fs.readFileSync(path.join(__dirname, 'i18n', 'en.json'), 'utf8'));
      dict = Object.fromEntries(Object.entries(all).filter(([, v]) => typeof v === 'string'));
    } catch (err) { log(`i18n/en.json unreadable: ${err.message}`); }
  }
  const tr = dict ? require('./renderer/i18n').makeTranslator(dict) : (x) => x;
  screenLang = { pref: d.pref, lang: dict ? 'en' : 'ko', dict, tr };
  log(`screen language: ${screenLang.lang} (setting ${d.pref}, system ${systemLangs.join(',')})`);
  return screenLang;
}
const T = (text) => (typeof text === 'string' ? language().tr(text) : text);
// raw: a title and body that are what an agent or a person wrote (never translated).
const toast = (o, raw = false) => new Notification(raw ? o : { ...o, title: T(o.title), body: T(o.body) });
const openDialog = (w, o) => dialog.showOpenDialog(w, { ...o, title: T(o.title), filters: o.filters && o.filters.map((f) => ({ ...f, name: T(f.name) })) });
const boxText = (o) => ({ ...o, title: T(o.title), message: T(o.message), detail: T(o.detail), buttons: (o.buttons || []).map(T) });
ipcMain.on('wa:i18n', (e) => { const l = language(); e.returnValue = { lang: l.lang, dict: l.dict }; });
let i18nMisses = 0; // Korean text the dictionary missed, logged so a release can add it (first 300 per run)
ipcMain.on('wa:i18n-missing', (_e, text) => { if (++i18nMisses <= 300) log(`i18n miss: ${JSON.stringify(String(text).slice(0, 300))}`); });
ipcMain.handle('wa:language', () => ({ pref: language().pref, lang: language().lang }));
// Written now, used from the next start: the open windows keep the language they were built in.
ipcMain.handle('wa:set-language', (_e, pref) => {
  const v = require('./lib/lang').normPref(pref);
  if (!v) throw new Error('알 수 없는 언어입니다');
  fs.writeFileSync(langFile(), JSON.stringify({ lang: v }));
  accountSaved();
  const lang = require('./lib/lang').resolve(v, systemLanguages());
  return { pref: v, lang, changed: lang !== language().lang };
});

// WA_SSH points at another ssh binary (tests use a local shim). On Windows prefer the built-in
// OpenSSH client so a Git-for-Windows ssh earlier in PATH does not take over.
function openSsh(name) {
  return platform.toolPath(name);
}
const sshPath = () => process.env.WA_SSH || openSsh('ssh');

// userData\logs\app.log, one line per event, rolled over at 1 MB. No secrets are ever passed in.
function log(line) {
  try {
    const file = path.join(app.getPath('userData'), 'logs', 'app.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, file + '.1');
    fs.appendFileSync(file, `${new Date().toISOString()} [${build.build}] ${line}\n`);
  } catch { /* logging never breaks the app */ }
}

// Heavy modules (node-pty) load here, after the splash is up.
function startHub() {
  const { Hub } = require('./lib/hub');
  const { loadProfile, SetupNeeded } = require('./lib/config');
  // Login windows of the account left behind are closed first (bounded, its events no longer reach the page),
  // then its hub; without any the hub closes at once as before.
  if (hub && logins.size) { const old = hub; old.removeAllListeners(); endAllLogins(old).finally(() => old.close()); } else if (hub) hub.close();
  hub = null;
  localKeeper = null;
  loadError = null;
  setupMode = false;
  last = { tree: null, status: null };
  pendingContextWarnings.length = 0;
  deployAccess.docker = null; // asked again on the new hub's first good poll
  forgetDeployConnection(); // the GitLab connection was the previous account's (savedDeploy is per account)
  mrConnectTried = null; // 내 MR may connect with the saved token again (mrStart)
  mainFolders = null; // the config folders of the account now connected (wa:usage reads them)
  usageShown = new Set(); // the cards and the read were the previous account's
  usageRead = false;
  liveCache.clear(); // the fresh numbers and coupons were the previous account's
  lastClaim.clear();
  try {
    const loaded = loadProfile(process.argv, ownConfigPath());
    configFile = loaded.file;
    loadedCfg = loaded.cfg;
    // 서버 모니터링 off once (lib/config.js monitorOffOnce); only the app's own file is written, never the launcher's.
    if (require('./lib/config').monitorOffOnce(loadedCfg) && path.resolve(configFile) === path.resolve(ownConfigPath())) {
      try {
        require('./lib/config').saveOwn(ownConfigPath(), loadedCfg.profiles, loadedCfg.defaultProfile || loaded.profile.name,
          { autoUpdate: loadedCfg.autoUpdate !== false, ui: loadedCfg.ui || {} });
        log('settings: server monitoring turned off once');
      } catch (err) { log(`settings: server monitoring off not saved: ${err.message}`); }
    }
    const server = userMode() === 'tmux' && startupServer(loaded.profile);
    hub = new Hub(loaded.profile, { sshPath: sshPath(), wslPath: wslPath(), autoCompact: ((loadedCfg && loadedCfg.ui) || {}).autoCompact,
      contextWarnings: warnedContexts(loaded.profile),
      server: userMode() === 'tmux', ...(server ? { probeConnection: () => require('./lib/startup-vpn').reachable(server), connectTimeout: 3 } : {}) });
  } catch (err) {
    if (err instanceof SetupNeeded) setupMode = true;
    else loadError = err.message;
    agentChatKeepRuns();
    phoneHubChanged();
    return;
  }
  agentChatKeepRuns(); // a save of the same account keeps its 대화형 runs
  const h = hub;
  localKeeper = isLocalHub(h) && userMode() === 'tmux' ? newLocalKeeper(h) : null;
  hub.on('tree', (tree) => {
    last.tree = tree;
    send('wa:tree', tree);
    if (phone) phone.changed();
    if (localKeeper && hub === h) localKeeper.tree(require('./lib/wslkeeper').sessionsOf(tree)); // local mode: WSL stays up while sessions exist
  });
  hub.on('status', (s) => {
    last.status = s;
    send('wa:status', s);
    if (s.ok && hub === h) stageStartupUpdate();
    if (s.ok) probeDocker(hub);
    // 계정 데이터, then 모니터's server list from it: once per connection (and every 30 s, startAccountPoll).
    if (s.ok && hub === h && btopSynced !== h) { btopSynced = h; syncAccount(h); startAccountPoll(h); }
    if (s.ok && assist.first !== hub) { assist.first = hub; setTimeout(runAssistant, 3000); } // 비서: the first read, once per connection
    if (s.ok && isLocalHub(h) && hub === h) localRebootstrap(h).catch((err) => log(`local bootstrap: ${err.message}`));
    if (!s.ok && s.error === 'nokey') repairKey(hub.profile); // the next poll connects with the key
  });
  // btop lives in its own window; everything else in the main one.
  hub.on('data', (id, d) => (id === 'btop' ? sendBtop('wa:data', id, d) : send('wa:data', id, d)));
  hub.on('exit', (id, info) => (id === 'btop' ? sendBtop('wa:exit', id, info) : send('wa:exit', id, info)));
  hub.on('log', log);
  if (deployKey() !== alertsKey) { alerts.length = 0; alertsKey = deployKey(); } // 알림 기록 is per account
  hub.on('notify', (e) => {
    addAlert({ kind: 'agent', app: e.app, session: e.session, window: e.window, pane: e.pane, event: e.event, body: String(e.body || '').slice(0, 200) });
    if (e.watching || (hub.profile.notify && hub.profile.notify.enabled === false) || !Notification.isSupported()) return;
    const where = e.window == null ? e.session : `${e.session} #${e.window}`;
    const n = toast({ title: `${e.app} · ${where}`, body: e.body }, true);
    toasts.add(n);
    n.on('close', () => toasts.delete(n));
    n.on('click', () => {
      toasts.delete(n);
      if (!win) return;
      if (win.isMinimized()) win.restore();
      win.focus();
      if (hub === h) send('wa:goto', e.session, e.window, e.pane, e.app);
    });
    n.show();
  });
  hub.on('context-warnings', (map) => saveWarnedContexts(h.profile, map));
  hub.on('context-warning', (c) => {
    log(`context warning ${c.session}:${c.window} pane ${c.pane} ${c.used} tokens`);
    if (contextWarningReady) send('wa:context-warning', c);
    else pendingContextWarnings.push(c);
  });
  // Automatic /compact (lib/compact.js): a flash in the page, a toast when the window is not in front.
  hub.on('compact', (c) => {
    if (!c.sent) {
      if (!/^below threshold|^not a Claude stop|^off$/.test(c.reason || '')) log(`auto compact skipped ${c.session}:${c.window}: ${c.reason}`);
      return;
    }
    log(`auto compact ${c.session}:${c.window} pane ${c.pane} ${c.used}/${c.size} (${c.percent}%)`);
    const text = `자동 compact: ${c.project} #${c.window} (${c.percent}%)`;
    send('wa:compact', text);
    if ((win && win.isFocused()) || (hub.profile.notify && hub.profile.notify.enabled === false) || !Notification.isSupported()) return;
    const n = toast({ title: text, body: `context ${Math.round(c.used / 1000)}k / ${Math.round(c.size / 1000)}k 토큰이라 /compact를 입력했습니다` });
    toasts.add(n);
    n.on('close', () => toasts.delete(n));
    n.on('click', () => {
      toasts.delete(n);
      if (!win) return;
      if (win.isMinimized()) win.restore();
      win.focus();
      if (hub === h) send('wa:goto', c.session, c.window, c.pane, 'Claude');
    });
    n.show();
  });
  // The SSH-session user (ui.mode 'ssh') never touches the server's tmux: no window list, `work all`,
  // notify watcher or auto compact. The hub still carries the profile for updates and files.
  if (userMode() === 'tmux') hub.start(); else mrStart();
  phoneHubChanged(); // the phone link was the previous connection's
}

const userMode = () => (((loadedCfg && loadedCfg.ui) || {}).mode === 'ssh' ? 'ssh' : 'tmux');
const modeOf = (v) => (v === 'ssh' ? 'ssh' : 'tmux');

const webPreferences = (preload) => ({ preload, contextIsolation: true, nodeIntegration: false, sandbox: true });

// Shown at once, before node-pty and the main window load: the first start can take a few seconds.
function showSplash() {
  splash = new BrowserWindow({
    width: 360, height: 200, frame: false, resizable: false, center: true, backgroundColor: '#1e1e1e',
    title: 'work-all', webPreferences: webPreferences(undefined),
  });
  splash.loadFile(path.join(__dirname, 'renderer', 'splash.html'));
  splashSaid = false;
  if (language().lang === 'en') splash.webContents.once('dom-ready', () => { if (!splashSaid) splashSay('시작하는 중입니다'); });
  splash.on('closed', () => { splash = null; });
}

let splashSaid = false; // a message came before the page was ready: the first line must not cover it
function splashSay(text) {
  if (!splash || splash.isDestroyed()) return;
  splashSaid = true;
  splash.webContents.executeJavaScript(`document.getElementById('msg').textContent = ${JSON.stringify(T(text))}`).catch(() => {});
}

// Where updates for `profile` in `mode` come from (lib/update.js channelOf): GitHub through Electron's net.fetch
// (Chromium's network stack: the system proxy, redirects followed), or the work server over the profile's ssh.
// relay: AI Flow's relay for the company site when it cannot be reached (outside the company network; updateRelay).
function updateSource(profile, mode) {
  return { channel: require('./lib/update').channelOf(profile, mode), fetch: (url, init) => net.fetch(url, init), sshPath: sshPath(), profile, relay: updateRelay };
}

function runUpdate(profile, mode, onStep, extra = {}) {
  const tarExe = platform.tarPath;
  return require('./lib/update').checkAndInstall({
    ...updateSource(profile, mode), currentBuild: build.build, electronVersion: process.versions.electron, tarExe,
    tmpDir: path.join(app.getPath('temp'), 'work-all-app-update'), log, onStep, ...extra,
  });
}

// The last update check (at start, in the background, 지금 확인, the sidebar button), for 설정 > 업데이트.
// state: 'none' | 'available' | 'installed' | 'bad' | 'runtime' | 'notar' | 'failed' (with stage and error).
let lastCheck = null;
function noteCheck(channel, r) {
  lastCheck = { at: new Date().toISOString(), channel, state: r.state, build: r.build, stage: r.stage, error: r.error };
}

const openMainFirst = () => platform.isWindows && edition().edition === 'internal';
const startupServer = (profile) => openMainFirst() && !!siteServer() && require('./lib/startup-vpn').target({ edition: 'internal', server: siteServer() }, profile);

let startupUpdateChecked = false;
function stageStartupUpdate() {
  if (!openMainFirst() || startupUpdateChecked || !hub || updating) return false;
  if (userMode() === 'tmux' && startupServer(hub.profile) && !last.status?.ok) return false;
  startupUpdateChecked = true;
  updating = true;
  maybeUpdate(true).catch((err) => log('startup update: ' + err.message)).finally(() => { updating = false; });
  return true;
}

// Before anything else: a newer build on the server is downloaded, installed and started right away.
// Returns true when the app is restarting. Any failure just starts the current build.
async function maybeUpdate(stageOnly = false) {
  // Dev checkouts never update; --bundled (after a bad build) must not reinstall and restart either.
  if (firstRunTest || process.argv.includes('--no-update') || process.argv.includes('--bundled') || !build.build) return false;
  let loaded;
  try { loaded = require('./lib/config').loadProfile(process.argv, ownConfigPath()); } catch { return false; }
  if (loaded.cfg.autoUpdate === false) { log('update: turned off in settings'); return false; }
  const mode = modeOf((loaded.cfg.ui || {}).mode);
  const channel = require('./lib/update').channelOf(loaded.profile, mode);
  const say = (step, n, total) => splashSay(step === 'check' ? '업데이트 확인 중입니다'
    : step === 'download' ? `업데이트 받는 중입니다 (${Math.round((n / (total || 1)) * 100)}%)` : '업데이트를 설치하는 중입니다');
  // GitHub and the company site get a short wait here: a blocked network must not hold the splash (the background
  // check tries again).
  // A site that did not answer in that time is not followed by another 8 s on AI Flow's relay here (relayAfterTimeout):
  // the background check a few seconds later tries the relay. A site that cannot be reached at all goes on to it.
  const extra = channel !== 'server' ? { manifestTimeoutMs: 8000, relayAfterTimeout: false } : {};
  let r = await runUpdate(loaded.profile, mode, say, extra);
  // The work server refused the key: register it again with the stored password and check once more.
  if (channel === 'server' && r.state === 'failed' && /Permission denied/i.test(r.detail || '') && storedPassword(loaded.profile)) {
    splashSay('서버에 SSH 키를 다시 등록하는 중입니다');
    if ((await repairKey(loaded.profile)).ok) r = await runUpdate(loaded.profile, mode, say, extra);
  }
  noteCheck(channel, r);
  if (r.state !== 'installed') return false;
  // Restart only when boot.js will really start the new build; otherwise the next start would just
  // install it again.
  const next = versions.pick(bundledDir);
  if (versions.readBuild(next).build !== r.build) { log(`update: ${r.build} installed but not selected by boot`); return false; }
  if (stageOnly) {
    autoReady = r.build;
    updateAvailable = r.build;
    send('wa:update-available', r.build);
    if (phone) phone.changed();
    return false;
  }
  splashSay('새 버전으로 다시 시작합니다');
  await new Promise((res) => setTimeout(res, 400)); // let the message paint
  app.relaunch();
  app.exit(0);
  return true;
}

// Window bounds from ui.json when they are still on a connected screen (monitors change).
function savedBounds(key) {
  return visibleBounds((readJsonFile(uiFile()) || {})[key]);
}

function visibleBounds(b) {
  if (!b || !(b.width > 200 && b.height > 150)) return null;
  const visible = screen.getAllDisplays().some(({ workArea: a }) =>
    b.x < a.x + a.width - 50 && b.x + b.width > a.x + 50 && b.y >= a.y - 10 && b.y < a.y + a.height - 50);
  return visible ? b : null;
}

let mainFrameless = false; // the main window was made without the system frame (제목 표시줄 자동 숨김)
function createWindow() {
  const b = savedBounds('mainBounds');
  // 제목 표시줄 자동 숨김: no system frame, the page draws the bar (lib/titlebar.js, renderer/titlebar.js).
  mainFrameless = require('./lib/titlebar').frameless(process.platform, readJsonFile(uiFile()));
  win = new BrowserWindow({
    ...(b ? { x: b.x, y: b.y, width: b.width, height: b.height } : { width: 1400, height: 900 }),
    ...(mainFrameless ? { frame: false } : {}),
    backgroundColor: '#1e1e1e', show: false, icon: path.join(__dirname, 'assets', 'work-all.ico'),
    title: 'work-all', webPreferences: webPreferences(path.join(__dirname, 'preload.js')),
  });
  win.on('maximize', () => send('wa:window-maximized', true)); // the bar's 최대화 / 이전 크기
  win.on('unmaximize', () => send('wa:window-maximized', false));
  if (mainFrameless) {
    // A window that is not maximized has its resize edge along the top, where the page gets no mouse events, so the
    // page's thin strip is hard to hit. Main watches the cursor too: resting a moment in the top 10 px of the focused
    // window that is not maximized, or on its top edge, brings the bar down (renderer/titlebar.js).
    let near = 0;
    const tick = setInterval(() => {
      if (win.isDestroyed()) { clearInterval(tick); return; }
      // Maximized, the page's own strip at the very top works; the wider zone would cover the top tabs and buttons.
      if (!win.isFocused() || win.isMinimized() || win.isMaximized()) { near = 0; return; }
      if (!require('./lib/titlebar').nearTop(screen.getCursorScreenPoint(), win.getBounds(), 10)) { near = 0; return; }
      if (++near === 2) send('wa:titlebar-reveal');
    }, 100);
    win.on('closed', () => clearInterval(tick));
  }
  require('./lib/winplace').placeAgain(win, b); // a monitor with another scale: the size right (lib/winplace.js)
  // Opens where it was closed: normal bounds plus the maximized state.
  // The btop windows too: they close after this one, while the app quits, and are not written then.
  win.on('close', () => { try { saveUi({ mainBounds: { ...require('./lib/winplace').windowPlace(win), maximized: win.isMaximized() } }); saveBtopWindows(); } catch { /* closing */ } });
  Menu.setApplicationMenu(platform.menuTemplate ? Menu.buildFromTemplate(platform.menuTemplate) : null);
  if (firstRunTest) win.on('page-title-updated', (e, t) => { e.preventDefault(); win.setTitle(T(`${t} (처음 화면 시험)`)); });
  win.webContents.on('did-start-navigation', (_e, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) contextWarningReady = false; // a reload: hold them until the new page subscribes
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // The splash stays until the page says its first screen is there (wa:shown): the tmux windows or the
  // connection error, the saved sessions, the setup page. At most 20 s after the page is up, so a server
  // that does not answer cannot hold it.
  let shown = false;
  revealMain = () => {
    if (shown || !win || win.isDestroyed()) return;
    shown = true;
    win.show();
    if (b && b.maximized) win.maximize(); // here: maximize() would show the window before its first screen
    if (splash) splash.destroy();
  };
  win.once('ready-to-show', () => {
    if (openMainFirst()) { revealMain(); return; }
    splashSay(setupMode ? '처음 설정 화면을 여는 중입니다' : hub && userMode() === 'tmux' ? `서버에 연결하는 중입니다 (${require('./lib/remote').hostLabel(hub.profile)})` : '화면을 준비하는 중입니다');
    setTimeout(() => revealMain(), 20000);
  });
  win.on('focus', () => hub && hub.setFocused(true));
  win.on('blur', () => hub && hub.setFocused(false));
  // The main window is the app: closing it closes the btop window too. Not while deploying, unasked.
  win.on('close', (e) => { if (!confirmStopDeploys('닫기') || !confirmDocsDirty('닫기')) e.preventDefault(); });
  win.on('query-session-end', () => { quitting = true; }); // Windows logging off: the btop windows stay listed
  win.on('closed', () => { win = null; quitting = true; app.quit(); });
  // Links and new windows never open inside the app.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  // A reloaded page (settings saved, setup redone) or a crashed one has no tabs for the saved sessions'
  // ssh any more: end them rather than leave logged-in shells nobody can see.
  win.webContents.on('did-start-loading', dropPageTerminals);
  win.webContents.on('render-process-gone', dropPageTerminals);
  // Until the new page sends its order, a star from the phone would reach no one (phoneFavorite refuses it).
  for (const ev of ['did-start-loading', 'render-process-gone']) win.webContents.on(ev, () => { phoneOrderLive = false; });
}

// btop in windows of their own. At start (when the btop tool is on) and from the sidebar: opens the first
// one, or raises the open ones. From a window's + button (`from`): one more, next to it, on the first
// server no other window shows. The last moved window's place on screen is kept in ui.json, and so is the
// list of open windows (btopWindows: server, place, maximized), which the next start opens again.
// `restore`: one entry of that list.
function openBtopWindow(from, restore) {
  if (!hub) return;
  const open = [...btops.values()].map((b) => b.win).filter((w) => !w.isDestroyed());
  if (!from && !restore && open.length) { for (const w of open) { if (w.isMinimized()) w.restore(); w.focus(); } return; }
  let b = (restore && visibleBounds(restore.bounds)) || savedBounds('btopBounds') || { width: 900, height: 600 };
  let want = restore ? restore.server : null;
  if (from) {
    // 30 px down and right of the sender; back to the display's top left once that would leave the screen.
    const f = require('./lib/winplace').windowPlace(from);
    const a = screen.getDisplayMatching(f).workArea;
    b = { x: f.x + 30, y: f.y + 30, width: Math.min(f.width, a.width), height: Math.min(f.height, a.height) };
    if (b.x + b.width > a.x + a.width || b.y + b.height > a.y + a.height) { b.x = a.x; b.y = a.y; }
    const used = new Set([...btops.values()].map((x) => x.server || x.want)); // a window still loading has only `want`
    want = (btopChoices().find((s) => !used.has(s.id)) || {}).id || null;
  }
  const w = new BrowserWindow({
    ...b, minWidth: 400, minHeight: 250, backgroundColor: '#1e1e1e', title: `서버 모니터링 · ${hub.profile.name}`,
    autoHideMenuBar: true, webPreferences: webPreferences(path.join(__dirname, 'preload.js')),
  });
  require('./lib/winplace').placeAgain(w, b); // a monitor with another scale: the size right (lib/winplace.js)
  const id = w.webContents.id; // webContents is gone by 'closed'
  btops.set(id, { win: w, pty: null, size: { cols: 100, rows: 30 }, server: null, want, timer: null, place: null });
  w.setMenu(null);
  w.loadFile(path.join(__dirname, 'renderer', 'btop.html'));
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  if (restore && restore.maximized && visibleBounds(restore.bounds)) w.maximize();
  // The place while shown (lib/winplace.js): a snapped window's own, not its restore rectangle.
  // Kept on every move and resize, half a second after the last: 'moved' and 'resized' come only at the end of a drag
  // with the mouse, never for Win+arrow or a Snap layout, so a snapped window's place was never written.
  let placeTimer = null;
  const keep = () => {
    placeTimer = null;
    if (w.isDestroyed() || !btops.has(id)) return;
    const shown = !w.isMinimized() && !w.isMaximized() && !w.isFullScreen();
    if (shown) btops.get(id).place = w.getBounds();
    saveBtopWindows(shown ? { btopBounds: w.getBounds() } : {});
  };
  const keepSoon = () => { clearTimeout(placeTimer); placeTimer = setTimeout(keep, 500); };
  w.on('move', keepSoon);
  w.on('resize', keepSoon);
  w.on('maximize', () => saveBtopWindows());
  w.on('unmaximize', () => saveBtopWindows());
  w.once('ready-to-show', () => { if (restore) log(`btop window restored: saved ${JSON.stringify(restore.bounds)} now ${JSON.stringify(w.getBounds())}`); });
  w.on('query-session-end', () => { quitting = true; }); // Windows logging off closes the windows, no app.quit
  w.on('closed', () => { clearTimeout(placeTimer); stopBtop(id); btops.delete(id); saveBtopWindows(); });
  saveBtopWindows();
}

// The open btop windows into ui.json, as they change, so an update's restart (app.exit, no close events
// to rely on) finds them too. Not while the app quits: its windows closing then is not the user's choice.
let quitting = false;
let restoring = false; // opening the saved windows: the list is written once they are all open
function saveBtopWindows(extra = {}) {
  if (quitting || restoring) {
    if (!quitting && Object.keys(extra).length) { try { saveUi(extra); } catch { /* the place next time */ } }
    return;
  }
  const list = [];
  for (const b of btops.values()) {
    if (b.win.isDestroyed()) continue;
    const server = b.server || b.want;
    if (server) list.push({ server, bounds: require('./lib/winplace').windowPlace(b.win, b.place), maximized: b.win.isMaximized() });
  }
  try { saveUi({ ...extra, btopWindows: list }); } catch (err) { log(`btop windows not saved: ${err.message}`); }
}

// At start: the btop windows open when the app last ended, each on its server and in its place (a server or
// session since removed is left out); none kept, the one window as before.
function restoreBtopWindows() {
  const saved = (readJsonFile(uiFile()) || {}).btopWindows;
  const ids = new Set(btopChoices().map((s) => s.id));
  const list = Array.isArray(saved) ? saved.filter((x) => x && typeof x.server === 'string' && ids.has(x.server)).slice(0, 12) : [];
  if (!list.length) { openBtopWindow(); return; }
  restoring = true;
  try { for (const x of list) openBtopWindow(null, x); } finally { restoring = false; }
  saveBtopWindows();
}

// A restart (update, 다시 시작): the btop windows stay in the list for the next start.
function relaunchApp() {
  quitting = true;
  app.relaunch();
  app.exit(0);
}

const enabledTools = () => require('./lib/config').enabledTools(hub && hub.profile);

ipcMain.handle('wa:init', () => {
  const ed = edition();
  const vpnAvailable = platform.isWindows && !!vpnSccli();
  const pub = require('./lib/edition').publicInfo(ed);
  if (setupMode) {
    const { keyPath } = require('./lib/setup');
    // An internal build: the server this PC was given after an SSO login, if any (no address to type).
    const s = ed.edition === 'internal' ? siteServer() : null;
    const internal = ed.edition === 'internal' ? { server: s ? { host: s.host, port: s.port } : null } : {};
    // 회사 밖에서 시작 leads to 내 PC에서 쓰기, which is Windows only.
    return { setup: true, ...pub, aiFlowReady: pub.aiFlowReady && platform.isWindows, vpnAvailable, defaults: { user: os.userInfo().username, keyFile: keyPath({ ssh: {} }), port: 22, ...internal } };
  }
  if (loadError) return { error: loadError };
  const p = hub.profile;
  return {
    profile: p.name, host: require('./lib/remote').isLocal(p) ? require('./lib/remote').hostLabel(p) : p.ssh.user ? `${p.ssh.user}@${p.ssh.host}` : p.ssh.host, configFile, build: build.build, ui: (loadedCfg && loadedCfg.ui) || {},
    folders: (() => { const f = require('./lib/files'); try { return f.folders(p); } catch { return { ...f.DEFAULTS, shared: f.SHARED_DEFAULT }; } })(),
    tools: enabledTools(), colors: p.colors || {}, tree: last.tree, status: last.status,
    vpnAvailable, workServerVpn: vpnAvailable && !!startupServer(p),
    deployShown: deployShown(), edition: pub.edition, local: require('./lib/remote').isLocal(p),
    questionRefineReady: questionRefineReady(),
    aiConnect: require('./lib/localsetup').aiConnectDue({ edition: ed.edition, local: require('./lib/remote').isLocal(p), ui: readJsonFile(uiFile()) }),
  };
});
// The SSH-session user's PC must never run tmux on the server, whatever the page asks.
// It uses no work server at all: btop, file transfer and the MD editor are refused too.
function tmuxOnly() { if (userMode() !== 'tmux') throw new Error('사용 방식이 SSH 세션이라 작업 서버 기능을 쓰지 않습니다'); }
// term: the tmux terminal of the cell that shows the window ('tmux' when the main area is not split).
const tmuxTerm = (term) => (term == null ? 'tmux' : String(term));
ipcMain.handle('wa:select', (_e, ses, window, term) => { tmuxOnly(); return hub.selectWindow(String(ses), Number(window), tmuxTerm(term)); });
ipcMain.handle('wa:worktree', (_e, dir, term) => { tmuxOnly(); return hub.openWorktree(String(dir), tmuxTerm(term)); });
// Pane splits for users who do not know tmux's keys (the button bar): the pane the cell's client shows.
ipcMain.handle('wa:pane-info', (_e, term) => { tmuxOnly(); return hub.paneInfo(tmuxTerm(term)); });
ipcMain.handle('wa:pane-layout', (_e, term) => { tmuxOnly(); return hub.paneLayout(tmuxTerm(term)); }); // renderer.js setupDragSelect
ipcMain.handle('wa:pane-divider', (event, term, window, pane, axis, edge, at, topology) => {
  fromMain(event);
  tmuxOnly();
  if (event.senderFrame !== win.webContents.mainFrame) throw new Error('invalid sender');
  return hub.movePaneDivider(tmuxTerm(term), window, pane, axis, edge, at, topology);
});
ipcMain.handle('wa:pane-scroll', (event, term, window, pane, offset) => {
  fromMain(event);
  tmuxOnly();
  return hub.scrollPane(tmuxTerm(term), window, pane, offset);
});
ipcMain.handle('wa:split-pane', (_e, term, dir) => { tmuxOnly(); return hub.splitPane(tmuxTerm(term), String(dir)); });
ipcMain.handle('wa:apply-pane-layout', (event, term, window, layout) => {
  fromMain(event);
  tmuxOnly();
  if (event.senderFrame !== win.webContents.mainFrame) throw new Error('invalid sender');
  return hub.applyPaneLayout(tmuxTerm(term), window, layout);
});
ipcMain.handle('wa:pane-history', (_e, term) => { tmuxOnly(); return hub.paneHistory(tmuxTerm(term)); });
ipcMain.handle('wa:select-pane', (_e, ses, window, pane) => { tmuxOnly(); return hub.selectPane(String(ses), Number(window), String(pane)); });
ipcMain.handle('wa:agent-model-list', (event, term, pane, kind, effortOnly) => {
  fromMain(event);
  tmuxOnly();
  if (event.senderFrame !== win.webContents.mainFrame) throw new Error('invalid sender');
  return hub.agentModelList(tmuxTerm(term), String(pane), kind, effortOnly === true);
});
ipcMain.handle('wa:apply-agent-model', (event, term, token, model, level, changeModel) => {
  fromMain(event);
  tmuxOnly();
  if (event.senderFrame !== win.webContents.mainFrame) throw new Error('invalid sender');
  return hub.applyAgentModel(tmuxTerm(term), token, model, level, changeModel === true);
});
ipcMain.handle('wa:clear-input', (_e, term, pane, n) => { // renderer.js setupPromptSelect
  tmuxOnly();
  if (!/^%\d+$/.test(String(pane)) || !Number.isInteger(n) || n < 1 || n > require('./lib/remote').CLEAR_MAX) throw new Error('bad pane or key count');
  return hub.clearInput(tmuxTerm(term), String(pane), n);
});
const questionRefineReady = () => !!hub && !isLocalHub() && edition().edition === 'internal';

// Inference runs on a separate SSH command so it never holds up the hub's tmux control channel.
async function runWorkServerModel(h, prompt, purpose) {
  if (h !== hub) throw new Error('작업 서버 연결이 바뀌었습니다');
  const model = require('./lib/summary-local');
  const out = await runOn(serverOf('main'), model.runScript(prompt, purpose), (model.TIMEOUT_S + 30) * 1000);
  if (h !== hub) throw new Error('작업 서버 연결이 바뀌었습니다');
  return model.parseRun(out);
}

const refineQuestion = require('./lib/question-refine').createRefiner((draft) => runWorkServerModel(hub, draft, 'refine'));
function questionRefineOnly(event) {
  tmuxOnly();
  if (!questionRefineReady() || !win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
    throw new Error('질문 다듬기는 사내 작업 서버 화면에서 사용할 수 있습니다.');
  }
}
ipcMain.handle('wa:refine-question', (event, draft) => {
  questionRefineOnly(event);
  return refineQuestion(draft);
});
ipcMain.handle('wa:replace-input', (event, term, pane, n, text) => {
  questionRefineOnly(event);
  return hub.replaceInput(tmuxTerm(term), String(pane), n, text);
});
ipcMain.handle('wa:kill-pane', (_e, term, pane) => { tmuxOnly(); return hub.killPane(tmuxTerm(term), String(pane)); });
// 이 AI 이름 바꾸기 (the sidebar's agent rows, the phone's 'pane-name'): an agent pane of that window, '' clears it.
function paneName({ session, window, pane, name }) {
  tmuxOnly();
  return hub.setPaneName(String(session || ''), Number(window), String(pane || ''), String(name ?? ''));
}
ipcMain.handle('wa:pane-name', (_e, x) => paneName(x && typeof x === 'object' ? x : {}));
// agentId: start with that registered agent's account (its config folder), one of the main server's.
ipcMain.handle('wa:start-agent', (_e, key, kind, dir, term, agentId) => {
  tmuxOnly();
  let configDir;
  if (agentId != null) {
    const ag = mainAgent(agentId);
    if (ag.kind !== String(kind)) throw new Error('agent의 종류가 다릅니다');
    configDir = ag.dir;
  }
  return hub.startAgent(String(key), String(kind), dir ? String(dir) : undefined, tmuxTerm(term), configDir);
});
ipcMain.handle('wa:add-project', (_e, name, term) => { tmuxOnly(); return hub.addProject(String(name), tmuxTerm(term)); });
ipcMain.handle('wa:delete-project', (_e, key) => { tmuxOnly(); return hub.deleteProject(String(key)); });
ipcMain.handle('wa:kill-session', (_e, key) => { tmuxOnly(); return hub.killSession(String(key)); });
// 프로젝트 표시 이름 (lib/projnames.js): the labels, setting one, and the free folder name for a new label.
ipcMain.handle('wa:project-names', () => { tmuxOnly(); return hub.projectNames(); });
ipcMain.handle('wa:project-name-set', (_e, key, label) => { tmuxOnly(); return hub.setProjectName(String(key), String(label || '')); });
ipcMain.handle('wa:project-folder-for', (_e, label) => {
  const pn = require('./lib/projnames');
  const taken = new Set((hub && hub.tree || []).flatMap((p) => [p.key, p.session, p.name]));
  return pn.freeFolder(pn.folderFor(pn.cleanLabel(label)), taken);
});
ipcMain.handle('wa:rename-window', (_e, session, id, name) => { tmuxOnly(); return hub.renameWindow(String(session), String(id), String(name || '')); });
ipcMain.handle('wa:kill-window', (_e, session, id) => { tmuxOnly(); return hub.killWindow(String(session), String(id)); });
// 210k 넘은 세션: /compact into that Claude, or end it (lib/hub.js compactPane, endClaude).
ipcMain.handle('wa:compact-pane', (_e, session, window, pane) => { tmuxOnly(); return hub.compactPane(String(session), Number(window), String(pane)); });
ipcMain.handle('wa:end-claude', (_e, session, window, pane) => { tmuxOnly(); return hub.endClaude(String(session), Number(window), String(pane)); });
ipcMain.handle('wa:rename-session', (_e, key, to) => { tmuxOnly(); return hub.renameSession(String(key), String(to)); });
ipcMain.handle('wa:open', (_e, id) => {
  if (String(id) !== 'local') tmuxOnly();
  if (!enabledTools().includes(String(id))) throw new Error('tool is turned off: ' + id);
  hub.open(String(id));
});
ipcMain.on('wa:visible', (_e, ids) => hub && hub.setVisible([].concat(ids).map(String))); // the main area's cells
ipcMain.handle('wa:open-btop', () => { tmuxOnly(); return openBtopWindow(); });
ipcMain.handle('wa:btop-new', (e) => { tmuxOnly(); const from = BrowserWindow.fromWebContents(e.sender); if (from) openBtopWindow(from); });
// A side-panel terminal (local) whose tab was closed: end it, no reconnect.
// A saved session's tab closed: end its ssh. A closed cell's own tmux client ('tmux-N') ends too.
ipcMain.handle('wa:close-term', (_e, id) => {
  sshSizes.delete(String(id));
  if (sshTerms.has(String(id))) { stopSsh(String(id)); return; }
  if (hub && (String(id) === 'local' || /^tmux-\d{1,3}$/.test(String(id)))) hub.kill(String(id));
});
ipcMain.on('wa:shown', () => revealMain());
ipcMain.handle('wa:ui', () => (loadedCfg && loadedCfg.ui) || {});
// Ctrl+wheel on a terminal. Before a profile is set up there is nothing to keep it in.
ipcMain.handle('wa:font-size', (_e, n) => { saveConfigUi({ fontSize: Math.min(24, Math.max(10, Number(n) || 14)) }); accountSaved(); });
// Merges keys into the config's ui and saves it. Before a profile is set up there is nothing to keep it in.
// (saveUi, further down, is another store: ui.json's per-PC window places and folders.)
function saveConfigUi(patch) {
  if (!hub || !loadedCfg) return;
  const ui = { ...(loadedCfg.ui || {}), ...patch };
  const profiles = loadedCfg.profiles || [hub.profile];
  require('./lib/config').saveOwn(ownConfigPath(), profiles, loadedCfg.defaultProfile || hub.profile.name, { autoUpdate: loadedCfg.autoUpdate !== false, ui });
  loadedCfg = { ...loadedCfg, ui };
}
ipcMain.on('wa:input', (e, id, data) => {
  if (id === 'setup') { if (setupPty) setupPty.write(String(data)); return; }
  if (id === 'btop') {
    const b = btops.get(e.sender.id);
    if (b && b.pty) { if (b.typer && !String(data).startsWith('\x1b')) b.typer.stop(); b.pty.write(String(data)); }
    return;
  }
  const s = sshTerms.get(String(id));
  if (s && s.pty) { // a typed key (not xterm's own reply to a terminal query, ESC…) ends the password typer
    if (!String(data).startsWith('\x1b')) s.typer.stop();
    s.pty.write(String(data));
    return;
  }
  if (hub) hub.write(String(id), String(data));
});
// id 'setup' is the key registration terminal and 'btop' is the sending btop window's. Every cell of the main
// area sizes its own terminal: 'ssh-…' is a saved session's, the rest are the hub's ('tmux', 'tmux-N', and
// 'local' in the side panel). Without an id all of the main area's terminals get the size.
ipcMain.on('wa:resize', (e, cols, rows, id) => {
  if (id === 'setup') {
    if (setupPty && cols > 1 && rows > 1) { try { setupPty.resize(Number(cols), Number(rows)); } catch { /* exiting */ } }
    return;
  }
  if (id === 'btop') {
    const b = btops.get(e.sender.id);
    if (b && cols > 1 && rows > 1) { b.size = { cols: Number(cols), rows: Number(rows) }; if (b.pty) { try { b.pty.resize(b.size.cols, b.size.rows); } catch { /* exiting */ } } }
    return;
  }
  if (!(cols > 1 && rows > 1)) return;
  // A saved session's ssh that starts before its cell was fitted takes the latest main-area size.
  if (!id || /^(tmux|ssh-)/.test(String(id))) sshSize = { cols: Number(cols), rows: Number(rows) };
  if (id && String(id).startsWith('ssh-')) { // its ssh may start only after this (wa:ssh-open)
    const size = { cols: Number(cols), rows: Number(rows) };
    sshSizes.set(String(id), size);
    const s = sshTerms.get(String(id));
    if (s && s.pty) { try { s.pty.resize(size.cols, size.rows); } catch { /* exiting */ } }
    return;
  }
  if (!id) { // the main area as one: saved sessions' tabs share its size
    sshSize = { cols: Number(cols), rows: Number(rows) };
    for (const s of sshTerms.values()) { if (s.pty) { try { s.pty.resize(sshSize.cols, sshSize.rows); } catch { /* exiting */ } } }
  }
  if (hub) hub.resize(Number(cols), Number(rows), id ? String(id) : undefined);
});
ipcMain.handle('wa:clipboard-read', () => clipboard.readText());
ipcMain.on('wa:clipboard-write', (_e, text) => clipboard.writeText(String(text)));

// --- first-run setup ---------------------------------------------------------------------------

// A typed key file as an absolute path ('' keeps ssh's default keys).
function keyFileOf(v) {
  const s = String(v || '').trim();
  return s ? require('./lib/setup').keyPath({ ssh: { identityFile: s } }) : '';
}

function formProfile(form) {
  const { newProfile } = require('./lib/config');
  const f = form || {};
  return newProfile({ host: f.host, port: f.port, user: f.user, identityFile: keyFileOf(f.identityFile), work: f.work, btop: f.btop });
}

// Back to the setup screen, e.g. from an error page after a bad profile was saved or imported.
ipcMain.handle('wa:reset-setup', () => {
  if (hub) hub.close();
  hub = null;
  localKeeper = null;
  if (agentRuns) agentRuns.stopAll();
  forgetDeployConnection();
  loadError = null;
  setupMode = true;
  if (win) win.reload();
});

// --- logging in with a password: the key is registered for the user, the password kept for later -----
// A PC given only the installer and an account's password (a shared one) connects and updates: the app makes
// a key, logs in once with the password to register it, and keeps the password DPAPI-encrypted in
// userData\credentials.json (per user@host:port). When the key is refused later (authorized_keys reset),
// the update check and the connection register it again with that password.

const credFile = () => path.join(app.getPath('userData'), 'credentials.json');
// A local profile keeps no password here (no ssh): its key matches nothing stored.
const credKey = (p) => (require('./lib/remote').isLocal(p) ? `local:${require('./lib/remote').userOf(p)}` : `${p.ssh.user}@${p.ssh.host}:${Number(p.ssh.port) || 22}`);

function storedPassword(p) {
  const enc = (readJsonFile(credFile()) || {})[credKey(p)];
  if (!enc || !safeStorage.isEncryptionAvailable()) return null;
  try { return safeStorage.decryptString(Buffer.from(enc, 'base64')); } catch { return null; } // another Windows account's
}

function storePassword(p, password) {
  if (!safeStorage.isEncryptionAvailable()) return false;
  const all = readJsonFile(credFile()) || {};
  all[credKey(p)] = safeStorage.encryptString(password).toString('base64');
  fs.mkdirSync(path.dirname(credFile()), { recursive: true });
  fs.writeFileSync(credFile() + '.tmp', JSON.stringify(all, null, 2));
  fs.renameSync(credFile() + '.tmp', credFile());
  return true;
}

// Makes the key when missing and registers it with the password. One registration at a time (the
// settings page, the start-up check and the connection may all ask). -> { ok, error?, detail? }
let registering = Promise.resolve();
function registerKey(p, password) {
  const run = async () => {
    const setup = require('./lib/setup');
    const pub = await setup.ensureKey(process.env.WA_SSH_KEYGEN || openSsh('ssh-keygen'), setup.keyPath(p));
    const r = await setup.registerWithPassword(sshPath(), p, pub, password, { spawnPty: require('@lydell/node-pty').spawn });
    log(`key registration for ${credKey(p)}: ${r.ok ? 'ok' : r.error + (r.detail ? ' (' + r.detail + ')' : '')}`);
    return r;
  };
  const next = registering.then(run, run);
  registering = next.catch(() => {});
  return next;
}

const REGISTER_ERRORS = {
  password: '비밀번호가 맞지 않습니다',
  noauth: '서버가 이 계정의 비밀번호 로그인을 허용하지 않습니다',
  keyrefused: 'SSH 키를 등록했지만 서버가 여전히 키를 거부합니다. 키 파일(암호가 걸린 키인지)과 서버의 ~/.ssh 권한을 확인하세요',
  hostkey: `서버의 호스트 키가 바뀌었거나 확인할 수 없습니다. ${platform.sshDirHint}${platform.isWindows ? '\\' : '/'}known_hosts에서 그 서버 줄을 지우세요`,
  expired: '서버 계정의 비밀번호를 먼저 바꿔야 합니다(처음 로그인이거나 관리자가 재설정함). [연결 테스트]를 누르면 새 비밀번호를 정하는 창이 열립니다',
};
const registerError = (r) => REGISTER_ERRORS[r.error]
  || (r.error === 'remote' ? `서버에 로그인했지만 키를 등록하지 못했습니다: ${r.detail || ''}` : `서버에 접속하지 못해 비밀번호를 확인하지 못했습니다${r.detail ? ': ' + r.detail : ''}`);

// The connection test; refused keys with a password at hand register the key and test again.
async function testWithPassword(p, password) {
  const setup = require('./lib/setup');
  const r = await setup.testConnection(sshPath(), p);
  if (r.ok || r.error !== 'nokey' || !password) return r;
  const reg = await registerKey(p, password);
  if (!reg.ok) return { ok: false, error: reg.error, detail: reg.error === 'remote' ? reg.detail : undefined };
  const again = await setup.testConnection(sshPath(), p);
  return again.ok ? { ...again, registered: true } : { ...again, error: again.error === 'nokey' ? 'keyrefused' : again.error };
}

function forgetPassword(p) {
  const all = readJsonFile(credFile()) || {};
  if (!(credKey(p) in all)) return;
  delete all[credKey(p)];
  fs.writeFileSync(credFile() + '.tmp', JSON.stringify(all, null, 2));
  fs.renameSync(credFile() + '.tmp', credFile());
}

// A key refused at start or while running: one registration with the stored password, not again within
// 5 minutes (a wrong one must not hammer sshd). A password the server refuses is forgotten; a key still
// refused right after a registration that worked stops the repairs until the next start.
let keyRepair = { running: null, at: 0, worked: false, off: false };
function repairKey(p) {
  if (keyRepair.running) return keyRepair.running;
  if (keyRepair.off) return Promise.resolve({ ok: false, error: 'off' });
  if (keyRepair.worked) {
    keyRepair.off = true;
    log('key repair: the key is still refused after registering it; stopped');
    send('wa:compact', REGISTER_ERRORS.keyrefused);
    return Promise.resolve({ ok: false, error: 'keyrefused' });
  }
  if (Date.now() - keyRepair.at < 5 * 60 * 1000) return Promise.resolve({ ok: false, error: 'recent' });
  const password = storedPassword(p);
  if (!password) return Promise.resolve({ ok: false, error: 'nopassword' });
  keyRepair.at = Date.now();
  keyRepair.running = registerKey(p, password).catch((err) => ({ ok: false, error: 'failed', detail: err.message }))
    .then((r) => {
      if (r.ok) keyRepair.worked = true;
      if (r.error === 'expired') send('wa:compact', '서버 계정의 비밀번호를 바꿔야 합니다. 위쪽 알림 줄을 눌러 새 비밀번호를 정하세요.');
      if (r.error === 'password' || r.error === 'noauth') {
        forgetPassword(p);
        send('wa:compact', `저장된 비밀번호로 서버에 키를 다시 등록하지 못해 비밀번호를 지웠습니다(${REGISTER_ERRORS[r.error]}). 설정 > 서버 접속에서 다시 입력하세요.`);
      }
      return r;
    })
    .finally(() => { keyRepair.running = null; });
  return keyRepair.running;
}

ipcMain.handle('wa:setup-test', async (_e, form) => {
  const p = pinned(formProfile(form));
  const r = await testWithPassword(p, String((form && form.password) || ''));
  if (r.ok) rememberHostKeys(p);
  return r;
});

// --- local mode: the work-all WSL 2 distro on this PC is the work server (lib/localsetup.js, lib/wslkeeper.js) ---
// Offered on Windows in the public build, and in a company build once the SSO login said route local (siteRoute:
// people outside the team work on their own PC), in 처음 화면 시험 too, so a team member can try that start (with
// localTest in the SSO settings): the distro it sets up is this Windows user's real one, and stays after the test.
// WA_WSL (tests) stands in for wsl.exe, as WA_SSH does for ssh.
const wslPath = () => process.env.WA_WSL || platform.wslPath;
const localAvailable = () => platform.isWindows && (edition().edition !== 'internal' || siteRoute() === 'local');
const isLocalHub = (h = hub) => !!h && require('./lib/remote').isLocal(h.profile);
// Features that need a real server (accounts, passwords, the team's shared pieces) refuse a local profile.
function notLocal() { if (isLocalHub()) throw new Error('로컬 모드에서는 쓰지 않는 기능입니다'); }
function localProfile() {
  if (!isLocalHub()) throw new Error('로컬 모드가 아닙니다');
  return hub.profile;
}
const localStateFile = () => path.join(app.getPath('userData'), 'local-setup.json');
const runProgram = (file, args, opts) => require('./lib/localsetup').makeRun(require('child_process').spawn)(file, args, opts);
// One UAC prompt for `file args` (wsl --install): PowerShell's Start-Process -Verb RunAs waits and passes the exit code.
function elevate(file, args) {
  return runProgram(sysPath('WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', require('./lib/localsetup').elevateScript(file, args)], { timeoutMs: 30 * 60 * 1000 })
    .then((r) => ({ code: r.code }));
}
let localSetupObj = null;
function localSetup() {
  if (localSetupObj) return localSetupObj;
  const L = require('./lib/localsetup');
  let windowsUser = '';
  try { windowsUser = os.userInfo().username; } catch { /* the Linux user falls back to work */ }
  localSetupObj = new L.LocalSetup({
    run: runProgram, elevate, stateFile: localStateFile(),
    // this build's own copy (an update's build runs from its own folder, not the installer's resources\app)
    bundleDir: L.serverBundleDir(__dirname),
    wslconfigPath: path.join(realHomeDir, '.wslconfig'), windowsUser,
    windowsBuild: Number(String(os.release()).split('.')[2]) || 0, arch: L.windowsArch(process.arch, process.env),
    location: path.join(realLocalAppData, 'work-all', 'wsl'), wslPath: wslPath(), log,
    agents: L.agentsFor(edition().edition), // the internal build: Claude Code with superpowers
  });
  return localSetupObj;
}
const oneLine = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 300);
const localStepLog = (s) => `local setup: ${s.step}${s.needs ? ` needs ${s.needs}` : ''}${s.error ? ` error ${s.error.code}${s.error.detail ? `: ${oneLine(s.error.detail)}` : ''}` : ''}`;

// -> LocalSetup.status() + available (the first-run choice shows) + user (the Linux account the setup makes) + vscode
// (VS Code's code.cmd was found).
ipcMain.handle('wa:local-status', (e) => {
  fromMain(e);
  const available = localAvailable();
  const L = localSetup();
  return { ...L.status(), available, user: L.state.user, vscode: available && !!require('./lib/wsl').findVscode() };
});

// The next setup steps, until one needs the person (password, admin, reboot), fails, or all are done. Done: the
// local profile becomes this PC's config and the app connects to it (as wa:setup-save). The password goes to
// chpasswd only: never kept, logged or sent back.
let localRunning = null;
ipcMain.handle('wa:local-next', (e, arg) => {
  fromMain(e);
  if (!localAvailable()) throw new Error('이 PC에서는 로컬 모드를 쓸 수 없습니다');
  if (!setupMode) throw new Error('not in setup');
  if (localRunning) return localRunning; // one run at a time; a second click waits for the same one
  const password = arg && typeof arg.password === 'string' ? arg.password : undefined;
  localRunning = (async () => {
    const s = await localSetup().next({ password });
    log(localStepLog(s));
    if (s.step === 'done' && s.profile) {
      require('./lib/config').saveOwn(ownConfigPath(), [s.profile], 'local', { ui: { mode: 'tmux' } });
      log(`local mode set up: ${s.profile.wsl.distro} as ${s.profile.wsl.user}`);
      finishSetup();
    }
    return { ...s, available: true };
  })().finally(() => { localRunning = null; });
  return localRunning;
});

// 로컬 에이전트 멈추기: the distro's tmux server ends (and every agent in it); the keeper sees no session and ends by
// itself, so WSL may idle-stop the distro.
ipcMain.handle('wa:local-stop', async (e) => {
  fromMain(e);
  localProfile();
  const L = hub.launch(false);
  const r = await runProgram(L.file, [...L.args, 'tmux kill-server 2>/dev/null; true'], { timeoutMs: 60 * 1000 });
  log(`local stop: tmux kill-server (exit ${r.code})`);
  return { ok: r.code === 0 };
});

// AI 연결 > 내 Claude 계정으로 로그인 (the screen after the local setup, 설정 > 로컬 Linux): Claude's login in a window
// of the local tmux, shown in the terminal (as 재인증 on a work server). Only Claude: the setup installs no other.
ipcMain.handle('wa:local-ai-login', (e, arg) => {
  fromMain(e);
  localProfile();
  if (!arg || arg.kind !== 'claude') throw new Error('choose claude');
  return hub.openLogin('claude', '', tmuxTerm(arg.term));
});
// The AI 연결 screen was shown (lib/localsetup.js aiConnectDue): never again on this PC.
ipcMain.handle('wa:ai-connect-seen', (e) => {
  fromMain(e);
  saveUi({ aiConnectShown: true });
});

// 로컬 Linux 지우기 (asked in the page first): wsl --unregister work-all, then the setup state and the local profile
// go. With no other profile left the app is back at the first-run screen (as wa:reset-setup); with one, it connects
// to that. Never touches the person's other distros.
ipcMain.handle('wa:local-remove', async (e) => {
  fromMain(e);
  if (!localAvailable()) throw new Error('이 PC에서는 로컬 모드를 쓸 수 없습니다');
  // Only a distro this app set up: local mode is on, or the setup screen has a setup in progress. A work-all distro
  // the person made themselves (server mode, no local state) is never removed.
  const wasLocal = isLocalHub();
  if (!wasLocal && !(setupMode && fs.existsSync(localStateFile()))) throw new Error('로컬 모드가 아닙니다');
  const W = require('./lib/wsl');
  const L = require('./lib/localsetup');
  if (wasLocal) { // its control channel would only reconnect against a distro going away
    hub.close();
    hub = null;
    localKeeper = null;
  }
  const textOf = (x) => [W.decodeWslOutput(x.out), W.decodeWslOutput(x.err)].filter(Boolean).join('\n');
  const r = await runProgram(wslPath(), ['--unregister', W.DISTRO], { timeoutMs: 5 * 60 * 1000 });
  const text = textOf(r);
  if (r.code !== 0 && W.errorOf(text) !== 'notfound') {
    log(`local remove: wsl --unregister failed (exit ${r.code}): ${oneLine(text)}`);
    // 처음부터 다시 before the distro step (WSL not running yet): there is nothing to unregister, and the setup state
    // is reset all the same. A distro that is still listed (or may be) keeps the error.
    const l = await runProgram(wslPath(), ['-l', '-q'], { timeoutMs: 60 * 1000 });
    if (!L.distroGone({ list: { code: l.code, text: textOf(l) }, step: wasLocal ? 'done' : localSetup().state.step })) {
      const code = W.errorOf(text) || 'failed';
      if (wasLocal) startHub(); // still there: connect to it again
      return { ok: false, error: { code, message: L.MESSAGES[code] || L.MESSAGES.failed, detail: text.split('\n').slice(-10).join('\n') } };
    }
    log(`local remove: ${W.DISTRO} is not there (wsl -l -q exit ${l.code}), setup state reset`);
  } else log(`local remove: ${W.DISTRO} unregistered`);
  fs.rmSync(localStateFile(), { force: true });
  localSetupObj = null;
  const own = readJsonFile(ownConfigPath());
  const all = own && Array.isArray(own.profiles) ? own.profiles : [];
  const rest = all.filter((p) => !(p && require('./lib/remote').isLocal(p)));
  const removed = rest.length !== all.length;
  if (removed && rest.length) {
    const def = rest.some((p) => p && p.name === own.defaultProfile) ? own.defaultProfile : rest[0].name;
    require('./lib/config').saveOwn(ownConfigPath(), rest, def, { autoUpdate: own.autoUpdate, ui: own.ui });
    finishSetup();
  } else if (removed || setupMode || wasLocal) {
    if (removed) fs.rmSync(ownConfigPath(), { force: true });
    if (hub) hub.close();
    hub = null;
    localKeeper = null;
    if (agentRuns) agentRuns.stopAll();
    forgetDeployConnection();
    loadError = null;
    setupMode = true;
    if (win) win.reload();
  }
  return { ok: true };
});

// 탐색기에서 열기: a folder of the distro as \\wsl.localhost\work-all\... (the account's home or /mnt/<drive>).
ipcMain.handle('wa:open-in-explorer', async (e, linuxPath) => {
  fromMain(e);
  const p = localProfile();
  const W = require('./lib/wsl');
  if (p.wsl.distro !== W.DISTRO) throw new Error('열 수 없는 경로입니다');
  const dir = W.checkLinuxPath(linuxPath, p.wsl.user);
  // folders only: Explorer on a file would run its default program (an .exe, .bat or .lnk an agent wrote)
  if (!W.parseDirCheck((await hub.control.run(W.dirCheckScript(dir), 15000)).out)) throw new Error('열 수 없는 경로입니다');
  // A folder that resolves into a Windows drive (Windows 폴더 추가's link, /mnt/...) opens as that Windows folder.
  const real = W.parseRealPath((await hub.control.run(W.realPathScript(dir), 15000)).out);
  const err = await shell.openPath((real && W.wslToWindowsPath(real)) || W.explorerPath(dir));
  return err ? { ok: false, reason: err } : { ok: true };
});

// VS Code에서 열기: code --remote wsl+work-all <path>, through the person's own code.cmd (cmd.exe runs a .cmd).
ipcMain.handle('wa:open-in-vscode', (e, linuxPath) => {
  fromMain(e);
  const p = localProfile();
  const W = require('./lib/wsl');
  if (p.wsl.distro !== W.DISTRO) throw new Error('열 수 없는 경로입니다');
  const dir = W.checkLinuxPath(linuxPath, p.wsl.user);
  const code = platform.isWindows ? W.findVscode() : null;
  if (!code) return { ok: false, reason: 'VS Code를 찾지 못했습니다. VS Code를 설치한 뒤 다시 시도하세요' };
  const c = require('child_process').spawn(sysPath('cmd.exe'), W.vscodeArgs(code, dir),
    { windowsVerbatimArguments: true, windowsHide: true, detached: true, stdio: 'ignore' });
  c.on('error', (err) => log(`open in VS Code: ${err.message}`));
  c.unref();
  return { ok: true };
});

// Windows 폴더 추가: a folder the person picks on this PC's drives, linked as ~/project/<name> (ln -s through the
// control channel), so it shows as a project. The tree lists such a link under its own path (remote.projectsScript
// links), so the Windows path may hold Hangul, spaces and quotes; only the link's name keeps the project-name rules.
ipcMain.handle('wa:local-add-folder', async (e) => {
  fromMain(e);
  const p = localProfile();
  const W = require('./lib/wsl');
  const remote = require('./lib/remote');
  const r = await dialog.showOpenDialog(win, { title: T('프로젝트로 쓸 Windows 폴더 고르기'), properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
  const target = W.windowsToWslPath(r.filePaths[0]);
  if (!target) throw new Error('드라이브(C: 등) 안의 폴더만 추가할 수 있습니다');
  const name = W.linkFolderName(target);
  if (!remote.isProjectName(name)) throw new Error('폴더를 추가하지 못했습니다: ' + name);
  if ((hub.tree || []).some((x) => x.key === name || x.session === name)) throw new Error(`같은 이름의 프로젝트가 이미 있습니다: ${name}`);
  const out = (await hub.control.run(W.linkScript(target, name), 15000)).out;
  if (/WA_ERR=exists/.test(out)) throw new Error(`같은 이름의 프로젝트가 이미 있습니다: ${name}`);
  if (/WA_ERR=missing/.test(out)) throw new Error('고른 폴더를 Linux에서 찾지 못했습니다');
  if (!/^WA_LINK=ok\r?$/m.test(out)) throw new Error('폴더를 추가하지 못했습니다: ' + oneLine(out));
  log(`local: linked a Windows folder as ~/project/${name}`);
  await hub.refresh({ scan: true }).catch(() => {});
  return { ok: true, name };
});

// The keeper (lib/wslkeeper.js) of a local hub: checked as sessions appear in its trees, started when none runs.
let localKeeper = null;
function localKeeperEnsure(h, timeoutMs = 15000) {
  const K = require('./lib/wslkeeper');
  const { distro, user } = h.profile.wsl;
  return K.ensure({ run: (script) => h.control.run(script, timeoutMs), wslPath: wslPath(), distro, user })
    .then((r) => { if (r === 'started') log(`local keeper started for ${distro}`); return r; });
}
function newLocalKeeper(h) {
  return new (require('./lib/wslkeeper').Keeper)(() => localKeeperEnsure(h));
}

// After an app update: the bundled server (this build's server/VERSION) against the distro's /srv/work-all/VERSION;
// a different one runs the bootstrap step again in the background, once per app run.
let localBootstrapAsked = false;
async function localRebootstrap(h) {
  if (localBootstrapAsked) return;
  localBootstrapAsked = true;
  const L = require('./lib/localsetup');
  const bundled = L.bundleVersion(L.serverBundleDir(__dirname));
  if (!bundled) return; // a dev checkout carries no bundle
  let installed;
  try { installed = L.versionOf((await h.control.run(L.INSTALLED_VERSION_SCRIPT, 15000)).out); } catch (err) {
    log(`local bootstrap: /srv/work-all/VERSION not read: ${err.message}`);
    return;
  }
  if (!L.needsRebootstrap(installed, bundled)) return;
  log(`local bootstrap ${installed || 'none'} -> ${bundled}`);
  const r = await localSetup().rebootstrap({ user: h.profile.wsl.user });
  log(r.ok ? `local bootstrap ${bundled} done` : `local bootstrap failed: ${r.error.code}${r.error.detail ? `: ${oneLine(r.error.detail)}` : ''}`);
}

// --- a server account's password changed over ssh (lib/passwd.js) ---------------------------------------
// target: { kind: 'form', form } (the connection form, before it is saved) or { kind: 'main' } (the work
// server now connected). mode 'expired': the
// forced change of an expired password (first login, admin reset); 'change': passwd on request. The current
// password also answers ssh's own prompt when no key works yet. A copy of it kept on this PC for that
// user@host:port follows the change.
function passwordTarget(target) {
  const t = target || {};
  if (t.kind === 'form') return pinned(formProfile(t.form));
  if (t.kind === 'main' && hub) { tmuxOnly(); notLocal(); return hub.profile; }
  throw new Error('비밀번호를 바꿀 서버를 알 수 없습니다');
}
ipcMain.handle('wa:password-change', async (_e, target, current, next, mode) => {
  const pw = require('./lib/passwd');
  const p = passwordTarget(target);
  require('./lib/remote').sshArgs(p, { tty: true }); // host, user and port before anything runs
  const cur = String(current || '');
  const r = await pw.change(sshPath(), p, { login: cur || undefined, current: cur, next: pw.checkNew(String(next || '')),
    command: mode === 'change' ? 'LC_ALL=C passwd' : 'true', spawnPty: require('@lydell/node-pty').spawn });
  log(`password ${mode === 'change' ? 'change' : 'expired change'} for ${credKey(p)}: ${r.ok ? 'ok' : r.error}`);
  if (!r.ok) return { ok: false, message: pw.message(r) };
  keyRepair = { running: null, at: 0, worked: false, off: false };
  // The page asks which copies on this PC to update (passwordCopies). After a forced change the one this
  // connection uses is updated at once and left out of the question.
  if (mode === 'change') return { ok: true, copies: passwordCopies(p) };
  if (storedPassword(p) != null) storePassword(p, String(next));
  return { ok: true, copies: passwordCopies(p).filter((c) => c.id !== 'cred:' + credKey(p)) };
});

// The passwords kept on this PC for the same account (user and host, any port): the server accounts'
// (credentials.json) and saved SSH sessions'. Labels only: the page never sees a password.
function passwordCopies(p) {
  let sessions = [];
  try { sessions = readSessions(); } catch { /* unreadable: nothing to offer */ }
  return require('./lib/passwd').copiesFor(p.ssh.user, p.ssh.host, p.ssh.port, Object.keys(readJsonFile(credFile()) || {}), sessions);
}

// Writes the new password into the copies the page picked (ids from passwordCopies of the same account).
ipcMain.handle('wa:password-copies-update', (_e, target, ids, next) => {
  const p = passwordTarget(target);
  const pw = require('./lib/passwd').checkNew(String(next || ''));
  if (!safeStorage.isEncryptionAvailable()) throw new Error('이 PC에서는 비밀번호를 암호화해 저장할 수 없습니다');
  const allowed = new Set(passwordCopies(p).map((c) => c.id));
  const want = [].concat(ids || []).map(String).filter((id) => allowed.has(id));
  const creds = readJsonFile(credFile()) || {};
  let credChanged = false;
  for (const id of want.filter((x) => x.startsWith('cred:'))) { creds[id.slice(5)] = safeStorage.encryptString(pw).toString('base64'); credChanged = true; }
  if (credChanged) {
    fs.writeFileSync(credFile() + '.tmp', JSON.stringify(creds, null, 2));
    fs.renameSync(credFile() + '.tmp', credFile());
  }
  const sesIds = new Set(want.filter((x) => x.startsWith('ses:')).map((x) => x.slice(4)));
  if (sesIds.size) {
    const list = readSessions();
    for (const s of list) if (sesIds.has(s.id)) s.password = safeStorage.encryptString(pw).toString('base64');
    writeSessions(list);
  }
  log(`password copies updated for ${p.ssh.user}@${p.ssh.host}: ${want.length}`);
  return { updated: want.length };
});

// Runs the key registration in the setup terminal, where the server password is typed.
ipcMain.handle('wa:setup-key', async (_e, form, cols, rows) => {
  const setup = require('./lib/setup');
  const remote = require('./lib/remote');
  const p = formProfile(form);
  const args = remote.sshArgs(p, { tty: true });
  const file = setup.keyPath(p);
  const pub = await setup.ensureKey(process.env.WA_SSH_KEYGEN || openSsh('ssh-keygen'), file);
  if (setupPty) { const old = setupPty; setupPty = null; try { old.kill(); } catch { /* gone */ } }
  const pty = require('@lydell/node-pty');
  const t = pty.spawn(sshPath(), [...args, setup.registerCommand(pub)], { name: 'xterm-256color', cols: cols || 100, rows: rows || 12 });
  setupPty = t;
  t.onData((d) => send('wa:data', 'setup', d));
  t.onExit(({ exitCode }) => {
    if (setupPty !== t) return; // replaced or killed on purpose: its end is not news for the page
    setupPty = null;
    send('wa:setup-key-done', { ok: exitCode === 0, code: exitCode });
  });
  return { keyFile: file };
});

function finishSetup() {
  if (setupPty) { const t = setupPty; setupPty = null; try { t.kill(); } catch { /* gone */ } }
  startHub();
  if (win) win.reload();
  if (openMainFirst()) { stageStartupUpdate(); return; }
  // A fresh install starts on the installer's build: with the server now known, look for a newer one at
  // once and, if there is one, restart, so the start-up update (maybeUpdate, on the splash) installs it.
  if (build.build && hub && !firstRunTest) {
    checkForUpdate().then((r) => {
      if (!r.available) return;
      log(`update: ${r.available} available after setup, restarting to install it`);
      relaunchApp();
    }).catch((err) => log(`update check after setup: ${err.message}`));
  }
}

// With a password: it is checked by logging in with it (which also registers the key), then the key is
// tested, and only then kept. Any failure stops the save with the reason.
async function keepPassword(p, password) {
  if (!password) return;
  const r = await registerKey(p, password);
  if (!r.ok) throw Object.assign(new Error(registerError(r)), { expired: r.error === 'expired' });
  const t = await require('./lib/setup').testConnection(sshPath(), p);
  if (!t.ok && t.error === 'nokey') throw new Error(REGISTER_ERRORS.keyrefused);
  if (!storePassword(p, password)) log('password not kept: encryption is not available');
  keyRepair = { running: null, at: 0, worked: false, off: false }; // a new password: repairs may run again
}

ipcMain.handle('wa:setup-save', async (_e, form) => {
  if (!setupMode) throw new Error('not in setup');
  const { saveOwn, newProfile } = require('./lib/config');
  // The SSH-session user gives no server here: updates come from GitHub.
  if (modeOf(form && form.mode) === 'ssh') {
    saveOwn(ownConfigPath(), [newProfile({})], 'main', { ui: { mode: 'ssh' } });
    finishSetup();
    return;
  }
  const p = formProfile(form);
  require('./lib/remote').sshArgs(p, { tty: false }); // validates host, user and port before writing
  await keepPassword(pinned(p), String((form && form.password) || ''));
  rememberHostKeys(pinned(p));
  saveOwn(ownConfigPath(), [p], p.name, { ui: { mode: modeOf(form && form.mode) } });
  finishSetup();
});

// mode: the 사용 방식 picked on the setup screen; an imported file's own choice wins.
ipcMain.handle('wa:setup-import', async (_e, mode) => {
  if (!setupMode) throw new Error('not in setup');
  const { importProfiles, saveOwn } = require('./lib/config');
  const r = await openDialog(win, {
    title: '가져올 work-all 설정 파일', properties: ['openFile'], filters: [{ name: 'config.json', extensions: ['json'] }],
  });
  if (r.canceled || !r.filePaths.length) return { canceled: true };
  const { profiles, defaultProfile } = importProfiles(r.filePaths[0], (p) => require('./lib/remote').sshArgs(p, { tty: false }));
  const fileMode = ((readJsonFile(r.filePaths[0]) || {}).ui || {}).mode;
  saveOwn(ownConfigPath(), profiles, defaultProfile, { ui: { mode: modeOf(fileMode || mode) } });
  finishSetup();
  return { canceled: false };
});

// --- 관리자에게 계정 요청: gone. Internal builds start with the company SSO; the admins' list of the requests
// still on the server (wa:account-requests) stays.
const NO_ACCOUNT_REQUESTS = '이 빌드는 계정 요청을 쓰지 않습니다. 회사 계정(SSO)으로 시작하세요';
for (const ch of ['wa:account-request', 'wa:account-request-status', 'wa:account-request-cancel']) {
  ipcMain.handle(ch, () => { throw new Error(NO_ACCOUNT_REQUESTS); });
}

// 설정 > 계정 관리 > 처음 화면 시험: another work-all beside this one, as a new PC sees it (--first-run-test above).
ipcMain.handle('wa:first-run-test', () => {
  if (firstRunTest) throw new Error('이미 시험 창입니다');
  // This start's own arguments, less what would point the test at this PC's settings (--profile/--config and
  // their values) or at the bundled build.
  const args = [];
  const rest = process.argv.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--profile' || a === '--config') { i++; continue; }
    if (/^--(profile|config)=/.test(a) || a === '--first-run-test' || a === '--bundled') continue;
    args.push(a);
  }
  require('child_process').spawn(process.execPath, [...args, '--first-run-test'], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
  log('first-run test window started');
  return true;
});
ipcMain.handle('wa:first-run-test-info', () => firstRunTest);

// --- SSO로 로그인 (internal builds with an edition.json sso block; lib/sso.js, lib/sitesso.js) ------------------
// The company SSO page opens in a work-all window of its own (an in-memory session: no cookie outlives the app)
// and returns to a one-shot listener on 127.0.0.1; the code, the PKCE verifier and this PC's public key go over
// HTTPS to the company site (POST <siteOrigin>/site/sso), which exchanges the code with the secret only the server
// holds and checks the group. Route local: this person works on this PC (local mode), nothing is connected and any saved work server is forgotten. Route
// server: the work server's address and host keys are saved (site-server.json) and the account is made (or, for a
// new PC of an SSO-made account, linked); the app connects with the key only. An account made before SSO
// (existing) gets no key: the first-run screen signs in with its password. Each login saves its verdict
// (site-route.json). A second click starts over; closing the login window stops it.
let ssoListener = null;
let ssoWin = null;
const SSO_CLOSED = 'SSO 로그인 창을 닫았습니다. 다시 하려면 회사 계정(SSO)으로 시작을 누르세요';
// The SSO page itself could not be reached (outside the company network): said at once instead of an error page.
const SSO_UNREACHABLE = '회사 SSO 로그인 페이지에 연결하지 못했습니다. 회사 네트워크나 VPN을 확인하세요';
// Only failures that mean the host is not there (a reset or closed connection may be the page's own doing).
const unreachableLoad = (err) => /ERR_(NAME_NOT_RESOLVED|CONNECTION_REFUSED|CONNECTION_TIMED_OUT|CONNECTION_FAILED|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED)\b/.test(String(err && err.message));
function ssoLoginWindow(url, onClosed, onUnreachable = () => {}) {
  const w = new BrowserWindow({ parent: win || undefined, modal: !!win, width: 520, height: 720, title: T('회사 SSO 로그인'), autoHideMenuBar: true,
    backgroundColor: '#1e1e1e', webPreferences: { partition: 'wa-sso', contextIsolation: true, sandbox: true, nodeIntegration: false } });
  w.webContents.setWindowOpenHandler(({ url: u }) => { if (/^https:\/\//.test(u)) shell.openExternal(u); return { action: 'deny' }; });
  w.on('page-title-updated', (e) => e.preventDefault());
  w.on('closed', () => { if (ssoWin === w) ssoWin = null; onClosed(); });
  w.loadURL(url).catch((err) => { log(`sso window: ${err.message}`); if (unreachableLoad(err)) onUnreachable(); });
  return w;
}
ipcMain.handle('wa:sso-login', async () => {
  if (!setupMode) throw new Error('not in setup');
  const ed = edition();
  if (ed.edition !== 'internal' || !ed.sso || !ed.siteOrigin) throw new Error('이 빌드에는 SSO 설정이 없습니다');
  const sitesso = require('./lib/sitesso');
  const siteserver = require('./lib/siteserver');
  const setup = require('./lib/setup');
  if (ssoListener) { ssoListener.cancel('다시 시작합니다'); ssoListener = null; }
  if (ssoWin && !ssoWin.isDestroyed()) ssoWin.destroy();
  send('wa:sso-step', 'key');
  const keyFile = setup.keyPath({ ssh: {} });
  const pub = sitesso.pubkeyLine(await setup.ensureKey(process.env.WA_SSH_KEYGEN || openSsh('ssh-keygen'), keyFile));
  try { require('./lib/winacl').ownerOnly(keyFile); } catch (err) { log(`sso key permissions: ${err.message}`); }
  const { code, verifier, redirect } = await ssoCode(ed, SSO_CLOSED, () => send('wa:sso-step', 'browser'));
  send('wa:sso-step', 'account');
  const { ACCOUNT_RE } = require('./renderer/common');
  let r;
  try {
    const answer = await sitesso.call(ed.siteOrigin, { code, verifier, redirect, pubkey: pub }, { fetch: (url, init) => net.fetch(url, init) });
    r = sitesso.checkAnswer(answer, ACCOUNT_RE);
    keepReportToken(answer.reportToken); // 오류 신고: who sent a report, on every route
  } catch (err) {
    log(`sso site: ${err.message}${err.cause ? ` | ${err.cause.message || err.cause}` : ''}`);
    throw err;
  }
  const userData = app.getPath('userData');
  if (r.route === 'local') { // someone outside the team keeps no work-server information from an earlier login
    siteserver.clear(userData);
    siteServerCache = null;
    siteserver.saveRoute(userData, 'local');
    log('sso login: route local');
    return { route: 'local' };
  }
  siteserver.save(userData, r.server);
  siteServerCache = null;
  siteserver.saveRoute(userData, 'server');
  if (r.existing) {
    log(`sso login: ${r.user} (existing account, password login)`);
    return { route: 'server', existing: true, user: r.user, server: { host: r.server.host, port: r.server.port } };
  }
  log(`sso login: ${r.user} (${r.created ? 'created' : 'linked'})`);
  send('wa:sso-step', 'connect');
  await keyAccount(siteServer(), r.user, '계정은 준비됐지만');
  return { route: 'server', user: r.user, name: r.name, created: r.created };
});
// The browser half of an SSO login (lib/sso.js): PKCE, the one-shot listener and the login window. -> { code, verifier,
// redirect } once the person signed in; rejects with `closedText` when the window is closed first. A login under way
// (a second click, or 오류 신고's login while the first-run one waits) is cancelled.
async function ssoCode(ed, closedText, opened) {
  const sso = require('./lib/sso');
  if (ssoListener) { ssoListener.cancel('다시 시작합니다'); ssoListener = null; }
  if (ssoWin && !ssoWin.isDestroyed()) ssoWin.destroy();
  const pk = sso.pkce();
  const l = await sso.listen(pk.state);
  ssoListener = l;
  let code;
  try {
    let got = false;
    ssoWin = ssoLoginWindow(sso.authorizeUrl(ed.sso, { redirect: l.redirect, challenge: pk.challenge, state: pk.state }),
      () => { if (!got) l.cancel(closedText); }, () => { if (!got) l.cancel(SSO_UNREACHABLE); });
    if (opened) opened();
    code = await l.wait();
    got = true;
  } finally {
    if (ssoListener === l) ssoListener = null;
    if (ssoWin && !ssoWin.isDestroyed()) ssoWin.destroy();
  }
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  return { code, verifier: pk.verifier, redirect: l.redirect };
}
ipcMain.handle('wa:sso-cancel', () => {
  if (ssoListener) { ssoListener.cancel(SSO_CLOSED); ssoListener = null; }
  if (ssoWin && !ssoWin.isDestroyed()) ssoWin.destroy();
});

// --- 회사 밖에서 시작 (AI Flow 로그인; internal builds, lib/outside-signin.js) -----------------------------------
// Outside the company network the SSO and the site cannot be reached: the person signs in to AI Flow in the system
// browser (its sign-in page returns to a one-shot listener on 127.0.0.1, PKCE S256, 5 minutes), the code is exchanged
// for a sign-in token, kept encrypted in userData/ai-flow-signin.json (updates through AI Flow, updateRelay), and the
// PC goes on as route local (내 PC에서 쓰기), as an SSO answer local would: any saved work server is forgotten.
// Outside the first-run screen (설정 > 업데이트, AI Flow 로그인) the same login only renews the token: the route and
// the profile stay. A second click starts over; wa:outside-signin-cancel stops the wait.
let outsideListener = null;
// The AI Flow address of the sign-in: the PC's device link's, else the build's (edition.json aiFlowOrigin).
const outsideOrigin = () => require('./lib/ai-flow').originOf(readJsonFile(aiFlowFile())?.origin || edition().aiFlowOrigin);
ipcMain.handle('wa:outside-signin', async (e) => {
  fromMain(e);
  const ed = edition();
  if (ed.edition !== 'internal') throw new Error('이 빌드에서는 쓰지 않는 기능입니다');
  if (setupMode && !platform.isWindows) throw new Error('회사 밖에서 시작은 Windows PC에서만 됩니다');
  if (!canKeepAiFlowToken()) throw new Error('이 PC에서는 AI Flow 로그인을 안전하게 저장할 수 없습니다');
  let origin;
  try { origin = outsideOrigin(); } catch { throw new Error('이 빌드에는 AI Flow 주소가 없습니다. 관리자에게 문의하세요'); }
  const sso = require('./lib/sso');
  const outside = require('./lib/outside-signin');
  if (outsideListener) { outsideListener.cancel('다시 시작합니다'); outsideListener = null; }
  const pk = sso.pkce();
  const l = await sso.listen(pk.state, { texts: outside.LISTEN_TEXTS });
  outsideListener = l;
  let code;
  try {
    await shell.openExternal(outside.signinUrl(origin, { redirect: l.redirect, challenge: pk.challenge, state: pk.state }));
    code = await l.wait();
  } finally {
    if (outsideListener === l) outsideListener = null;
    l.close();
  }
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  let t;
  try { t = await outside.exchange(origin, { code, verifier: pk.verifier, redirect: l.redirect }, { fetch: (url, init) => net.fetch(url, init) }); } catch (err) {
    log(`outside sign-in: ${err.message}${err.cause ? ` | ${err.cause.message || err.cause}` : ''}`);
    throw err;
  }
  const encrypted = safeStorage.encryptString(t.token).toString('base64');
  fs.writeFileSync(aiFlowSigninFile() + '.tmp', JSON.stringify({ origin, encrypted, expiresAt: t.expiresAt, username: t.username }), { mode: 0o600 });
  fs.renameSync(aiFlowSigninFile() + '.tmp', aiFlowSigninFile());
  if (!setupMode) {
    log(`outside sign-in: ${t.username} through AI Flow (token renewed)`);
    return { user: t.username, name: t.displayName, expiresAt: t.expiresAt };
  }
  const userData = app.getPath('userData');
  const siteserver = require('./lib/siteserver');
  siteserver.clear(userData);
  siteServerCache = null;
  siteserver.saveRoute(userData, 'local');
  log(`outside sign-in: ${t.username} through AI Flow, route local`);
  return { route: 'local', user: t.username, name: t.displayName };
});
ipcMain.handle('wa:outside-signin-cancel', (e) => {
  fromMain(e);
  if (outsideListener) { outsideListener.cancel(require('./lib/outside-signin').CANCELLED); outsideListener = null; }
});
// 설정 > 업데이트's AI Flow 로그인 line: { available } (the relay can be used here: an internal build on Windows whose
// profile updates from the company site, with an AI Flow address) and the stored sign-in's state: 'none' | 'signed'
// (username, expiresAt) | 'expired' (expiresAt). Never the token.
ipcMain.handle('wa:outside-signin-info', (e) => {
  fromMain(e);
  let available = edition().edition === 'internal' && platform.isWindows && !!hub
    && require('./lib/update').channelOf(hub.profile, userMode()) === 'site';
  try { if (available) outsideOrigin(); } catch { available = false; }
  const saved = readJsonFile(aiFlowSigninFile());
  if (!saved?.encrypted) return { available, state: 'none' };
  const expiresAt = typeof saved.expiresAt === 'string' ? saved.expiresAt : '';
  return Date.parse(expiresAt) > Date.now()
    ? { available, state: 'signed', username: String(saved.username || ''), expiresAt }
    : { available, state: 'expired', expiresAt };
});
// 로그아웃: the sign-in token goes; the device link (ai-flow.json) is not touched.
ipcMain.handle('wa:outside-signout', (e) => {
  fromMain(e);
  dropAiFlowSignin('signed out');
  return { state: 'none' };
});

// --- 오류 신고 (internal builds; lib/report.js) -----------------------------------------------------------------
// The red 오류 신고 button shows from the SSO login on. Pressing it takes the draft here first (the main window's
// screenshot before the dialog covers it, the app's recent log, 기본 정보), so 보낼 내용 보기 shows, and 보내기 sends,
// exactly that and nothing the page could swap. Sending needs the report token (userData/report-token.json) the SSO
// login left; a PC without a usable one signs in once more (the same SSO window) and gets a token only. Outside the
// company network (the site never answered, or no token and an AI Flow credential: updateRelay) the report goes through
// AI Flow's relay instead (R.sendViaRelay), which needs no SSO login.
const reportTokenDir = () => app.getPath('userData');
// Who the 회사 밖에서 시작 sign-in names, for a PC without a report token: { username, name: '' } or null.
function aiFlowWho() {
  const saved = readJsonFile(aiFlowSigninFile());
  const username = typeof saved?.username === 'string' ? saved.username.slice(0, 255) : '';
  return saved?.encrypted && username && Date.parse(saved.expiresAt) > Date.now() ? { username, name: '' } : null;
}
function keepReportToken(token) {
  const R = require('./lib/report');
  if (!R.decodeToken(token)) { if (token != null) log('report token: the site sent one that is not a token'); return false; }
  try {
    const file = R.saveToken(reportTokenDir(), token);
    try { require('./lib/winacl').ownerOnly(file); } catch (err) { log(`report token permissions: ${err.message}`); }
    return true;
  } catch (err) { log(`report token not saved: ${err.message}`); return false; }
}
const reportReady = () => { const ed = edition(); return ed.edition === 'internal' && !!ed.sso && !!ed.siteOrigin; };
ipcMain.handle('wa:report-status', (e) => {
  fromMain(e);
  if (!reportReady()) return { available: false };
  const t = require('./lib/report').loadToken(reportTokenDir());
  // Past the SSO login: a token, a verdict saved by one, or the app set up (an older PC: it gets a token on demand).
  return { available: true, signedIn: !!t || !!siteRoute() || !setupMode, who: t ? { username: t.username, name: t.name } : aiFlowWho() };
});
let reportDraft = null; // { at, info, log, shots: [base64 JPEG, largest first] }
// The screenshot as JPEGs, largest first: at most 1600 px wide at quality 75 (what 보낼 내용 보기 shows and what
// usually goes), then two smaller ones for a report that would not fit the proxy's 1 MB (R.fitPayload). [] for none.
async function reportShot() {
  if (!win || win.isDestroyed()) return [];
  const img = await win.webContents.capturePage();
  if (img.isEmpty()) return [];
  const shots = [];
  for (const [w, q] of [[1600, 75], [1024, 60], [800, 50]]) {
    const scaled = img.getSize().width > w ? img.resize({ width: w, quality: 'good' }) : img;
    const jpeg = scaled.toJPEG(q);
    if (jpeg.length && jpeg.length <= 2.5 * 1024 * 1024) shots.push(jpeg.toString('base64'));
  }
  return shots;
}
function reportInfo() {
  const R = require('./lib/report');
  const ed = edition();
  let local = null;
  if (platform.isWindows && (setupMode || isLocalHub())) {
    try { const st = localSetup().status(); local = { step: st.step, needs: st.needs, error: st.error }; } catch { local = null; }
  }
  return R.buildInfo({ build: build.build, version: app.getVersion(), edition: ed.edition, route: siteRoute(),
    mode: setupMode ? 'setup' : isLocalHub() ? 'local' : userMode() === 'ssh' ? 'ssh' : 'server',
    local, os: `${os.type()} ${os.release()} ${process.arch}`, electron: process.versions.electron, chrome: process.versions.chrome,
    node: process.versions.node, locale: app.getLocale() });
}
function reportLog() {
  const R = require('./lib/report');
  let text = R.readAppLog(path.join(app.getPath('userData'), 'logs'));
  try { // 내 PC에서 쓰기: where its setup stands (the step and the Linux user; no password is ever in it)
    const st = fs.readFileSync(localStateFile(), 'utf8');
    text += `\n--- local-setup.json ---\n${st.slice(0, 4096)}\n`;
  } catch { /* no local setup */ }
  if (platform.isWindows && (setupMode || isLocalHub())) {
    try {
      const err = localSetup().status().error;
      if (err) text += `--- local setup error ---\n${err.code}: ${err.message}\n${String(err.detail || '').slice(-8192)}\n`;
    } catch { /* none */ }
  }
  return R.tail(R.scrub(text)); // as buildPayload leaves it, so 보낼 내용 보기 shows what goes
}
ipcMain.handle('wa:report-begin', async (e) => {
  fromMain(e);
  if (!reportReady()) throw new Error('이 빌드에서는 오류 신고를 쓸 수 없습니다');
  let shots = [];
  try { shots = await reportShot(); } catch (err) { log(`report screenshot: ${err.message}`); }
  reportDraft = { at: Date.now(), info: reportInfo(), log: reportLog(), shots };
  const t = require('./lib/report').loadToken(reportTokenDir());
  return { info: reportDraft.info, log: reportDraft.log, screenshot: shots.length ? `data:image/jpeg;base64,${shots[0]}` : '',
    who: t ? { username: t.username, name: t.name } : aiFlowWho(), viaAiFlow: !t && updateRelay().length > 0 };
});
// A token from a fresh SSO login (POST /site/report-token): no account, key or anything else is made for it.
async function reportLogin() {
  const ed = edition();
  const sitesso = require('./lib/sitesso');
  const R = require('./lib/report');
  const { code, verifier, redirect } = await ssoCode(ed, 'SSO 로그인 창을 닫았습니다. 보내려면 다시 보내기를 누르세요');
  const answer = await sitesso.call(ed.siteOrigin, { code, verifier, redirect }, { fetch: (url, init) => net.fetch(url, init), route: '/site/report-token' });
  const token = R.checkTokenAnswer(answer);
  if (!keepReportToken(token)) throw new Error('신고 권한을 저장하지 못했습니다');
  log('report: token from a new SSO login');
  return token;
}
// keep: { screenshot, log, info } as the person left the boxes checked. -> { id }. A refused token (expired, the
// server's key changed) is dropped and the login asked once more. A report over 1 MB goes with a smaller screenshot
// and a shorter log (R.fitPayload); a 413 from the way there says to leave them out. With an AI Flow credential
// (updateRelay) a PC without a report token sends through AI Flow, and so does one that could not connect to the
// site; a site that answered, or ran out of time, is believed.
ipcMain.handle('wa:report-send', async (e, text, keep) => {
  fromMain(e);
  if (!reportReady()) throw new Error('이 빌드에서는 오류 신고를 쓸 수 없습니다');
  const d = reportDraft;
  if (!d) throw new Error('오류 신고를 다시 열어 주세요');
  const R = require('./lib/report');
  const sitesso = require('./lib/sitesso');
  const k = keep && typeof keep === 'object' ? keep : {};
  const ed = edition();
  const relays = updateRelay();
  const { body, size, step } = R.fitPayload({ text, info: k.info !== false ? d.info : null,
    shots: k.screenshot !== false ? d.shots : [], log: k.log !== false ? d.log : '' });
  const sizeText = `${size} bytes${step ? `, made smaller ${step}x` : ''}`;
  const viaAiFlow = async () => {
    let id;
    try { id = await R.retryBusy(() => R.sendViaRelay(relays, body, { fetch: (url, init) => net.fetch(url, init), timeoutMs: 120000 })); } catch (err) {
      log(`report not sent via AI Flow: ${err.message}${err.status ? ` (HTTP ${err.status})` : ''}`);
      throw err;
    }
    log(`report sent: ${id} (${sizeText}, via AI Flow)`);
    return id;
  };
  const sendWith = async (token) => {
    let answer;
    try {
      answer = await R.retryBusy(() => sitesso.call(ed.siteOrigin, body, { fetch: (url, init) => net.fetch(url, init), route: '/site/report', timeoutMs: 120000,
        headers: { [R.TOKEN_HEADER]: token } }));
    } catch (err) {
      if (err.status === 413) { const e = new Error(R.TOO_BIG); e.status = 413; throw e; }
      // No connection to the site at all (sitesso.call's own NO_SITE, never with a status): try AI Flow. A site that
      // did not answer in time (NO_ANSWER) may still have kept the report, so it is not sent a second time.
      if (err.status == null && err.message === sitesso.NO_SITE && !err.answered && relays.length) {
        log(`report: the site did not answer (${err.message}), sending through AI Flow`);
        return viaAiFlow();
      }
      throw err;
    }
    const id = R.checkReportAnswer(answer);
    log(`report sent: ${id} (${sizeText})`);
    return id;
  };
  let t = R.loadToken(reportTokenDir());
  if (!t && relays.length) {
    log('report: no report token, sending through AI Flow');
    try {
      const id = await viaAiFlow();
      reportDraft = null;
      return { id };
    } catch (err) {
      // The relay could not take it (AI Flow out of reach, its credentials refused, no relay there yet, the relay or
      // the site behind it failing): inside the company the site and its SSO login still can. A refusal of the report
      // itself (400, 413, 429) or no answer in time (it may have arrived) is the answer.
      const unusable = (err.status == null && err.message === R.RELAY_UNREACHABLE) ||
        [301, 302, 303, 307, 308, 401, 403, 404, 502, 503, 504].includes(err.status);
      if (!unusable) throw err;
      log('report: AI Flow did not take it, trying the company site with an SSO login');
    }
  }
  let token = t ? t.token : await reportLogin();
  let id;
  try { id = await sendWith(token); } catch (err) {
    if (err.code !== 'token') { log(`report not sent: ${err.message}`); throw err; }
    R.clearToken(reportTokenDir());
    log('report: token refused, signing in again');
    token = await reportLogin();
    id = await sendWith(token);
  }
  reportDraft = null;
  return { id };
});
ipcMain.handle('wa:report-cancel', (e) => { fromMain(e); reportDraft = null; });

// The team's side (wa-admin members on the work server): the reports through sudo wa-account, as 계정 요청.
async function waReports(args) {
  tmuxOnly();
  notLocal(); // local mode: account-requests
  const accounts = require('./lib/accounts');
  const r = await accounts.run(sshPath(), hub.profile, args);
  if (r.code !== 0 && args[0] !== 'reports') throw new Error((r.err.trim().split('\n').pop() || '').replace(/^wa-account: /, '') || 'wa-account 실패');
  return r;
}
ipcMain.handle('wa:reports', async (e) => {
  fromMain(e);
  const r = await waReports(['reports']);
  if (r.code !== 0) return { admin: false };
  const reports = require('./lib/report').parseReports(r.out);
  reportsSeen(reports);
  return { admin: true, reports };
});
ipcMain.handle('wa:report-file', async (e, id, kind) => {
  fromMain(e);
  const R = require('./lib/report');
  if (!R.ID_RE.test(String(id)) || !['screenshot', 'log'].includes(kind)) throw new Error('신고 번호가 올바르지 않습니다');
  const buf = R.parseFile((await waReports(['report-file', String(id), kind])).out);
  if (kind !== 'screenshot') return buf.toString('utf8');
  const type = R.imageType(buf);
  if (!type) throw new Error('스크린샷을 읽지 못했습니다');
  return `data:${type};base64,${buf.toString('base64')}`;
});
ipcMain.handle('wa:report-ack', async (e, id) => {
  fromMain(e);
  if (!require('./lib/report').ID_RE.test(String(id))) throw new Error('신고 번호가 올바르지 않습니다');
  await waReports(['report-ack', String(id)]);
  log(`report ${id}: acked`);
  checkReportsSoon();
  return { ok: true };
});
// New reports reach the team as new account requests do: every 5 minutes over the control channel; the count of
// those not yet 확인함 goes to the page (the gear's badge), and each one not announced before brings one notice
// "오류 신고 N건" here and on a connected phone. The ids announced are kept in ui.json (seenReports).
let reportTimer = null;
let reportCount = 0;
function reportsSeen(reports) {
  const open = reports.filter((x) => !x.acked);
  if (open.length !== reportCount) { reportCount = open.length; send('wa:reports-count', reportCount); }
  const seen = new Set((readJsonFile(uiFile()) || {}).seenReports || []);
  const fresh = open.filter((x) => !seen.has(x.id));
  if (!fresh.length) return [];
  try { saveUi({ seenReports: [...new Set([...seen, ...open.map((x) => x.id)])].slice(-300) }); } catch (err) { log(`seen reports not saved: ${err.message}`); }
  return fresh;
}
async function checkReports() {
  if (!hub || userMode() !== 'tmux' || !last.status || !last.status.ok || isLocalHub()) return;
  const R = require('./lib/report');
  const r = R.parseReportsScript((await hub.control.run(R.REPORTS_SCRIPT, 20000)).out);
  if (!r.admin || !r.reports) return;
  const fresh = reportsSeen(r.reports);
  if (!fresh.length) return;
  const title = `오류 신고 ${fresh.length}건`;
  const body = fresh.slice(0, 3).map((x) => `${x.name || x.username}: ${x.text.replace(/\s+/g, ' ').slice(0, 60)}`).join('\n');
  if (phone) phone.alert({ kind: 'report', at: Date.now(), title, body });
  if (!Notification.isSupported()) return;
  const n = toast({ title, body: `${body.slice(0, 180)} · 누르면 오류 신고 목록을 엽니다` });
  toasts.add(n);
  n.on('close', () => toasts.delete(n));
  n.on('click', () => { toasts.delete(n); if (win) { if (win.isMinimized()) win.restore(); win.focus(); send('wa:reports-open'); } });
  n.show();
}
const runReportCheck = () => checkReports().catch((err) => log(`reports check: ${err.message}`));
function startReportChecks() {
  if (reportTimer) return;
  setTimeout(runReportCheck, 40000); // after the first polls have connected
  reportTimer = setInterval(runReportCheck, 5 * 60 * 1000);
}
const checkReportsSoon = () => setTimeout(runReportCheck, 1000);
ipcMain.handle('wa:reports-count', () => reportCount);

// A new account reached with this PC's key only (SSO) on the work server `info` (lib/siteserver.js): tested
// against the pinned host keys, the server's keys written to the user's known_hosts, the profile saved, and the
// app connects.
async function keyAccount(info, user, lead) {
  const setup = require('./lib/setup');
  const { saveOwn, newProfile } = require('./lib/config');
  if (!info) throw new Error(NO_SITE_SERVER);
  const p = newProfile({ host: info.host, port: info.port, user, identityFile: setup.keyPath({ ssh: {} }) });
  const pin = pinned(p);
  let t = { ok: false };
  for (let i = 0; i < 3 && !t.ok; i++) { // the account was made a moment ago: give sshd a breath
    t = await setup.testConnection(sshPath(), pin);
    if (!t.ok && t.error !== 'unreachable') await new Promise((r) => setTimeout(r, 1500));
  }
  if (!t.ok) throw new Error(t.error === 'unreachable' ? `${lead} 작업 서버에 접속하지 못했습니다. 네트워크(VPN)를 확인하고 다시 회사 계정(SSO)으로 시작을 누르세요`
    : `${lead} 처음 접속이 되지 않았습니다(${t.error}). 잠시 뒤 다시 회사 계정(SSO)으로 시작을 누르세요`);
  if (!t.work) p.paths.work = '';
  rememberHostKeys(pin);
  saveOwn(ownConfigPath(), [p], p.name, { ui: { mode: 'tmux' } });
  finishSetup();
}

// An internal build's work server (siteServer) trusts only the host keys this PC was given with it, until a
// first login worked: a copy of `p` with ssh.knownHostsFile (userData/site_known_hosts; lib/remote.js sshArgs:
// StrictHostKeyChecking=yes). Any other server, no site server, or an external build keeps p as it is. Never
// saved: the profile keeps the user's known_hosts.
function pinned(p) {
  const s = edition().edition === 'internal' ? siteServer() : null;
  if (!s || !p.ssh || p.ssh.host !== s.host || (Number(p.ssh.port) || 22) !== s.port) return p;
  const c = JSON.parse(JSON.stringify(p));
  c.ssh.knownHostsFile = require('./lib/siteserver').knownHostsFile(s, app.getPath('userData'));
  return c;
}

// After a pinned login worked: the site server's host keys go into the user's own known_hosts when it has no
// line for that server yet, so the later connections (accept-new) can no longer take a stranger's key first.
function rememberHostKeys(p) {
  const s = edition().edition === 'internal' ? siteServer() : null;
  if (!p.ssh || !p.ssh.knownHostsFile || !s) return;
  const file = path.join(os.homedir(), '.ssh', 'known_hosts');
  const host = s.port === 22 ? s.host : `[${s.host}]:${s.port}`;
  try {
    if (fs.existsSync(file)) {
      const r = require('child_process').spawnSync(process.env.WA_SSH_KEYGEN || openSsh('ssh-keygen'), ['-F', host, '-f', file], { windowsHide: true });
      if (r.status !== 1) return; // 0: the server is known already (kept as it is); anything else: not sure, leave it
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = require('./lib/siteserver').knownHostsText(s);
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    fs.appendFileSync(file, (before && !before.endsWith('\n') ? '\n' : '') + text);
    log(`host keys of ${host} added to known_hosts`);
  } catch (err) { log(`known_hosts not updated: ${err.message}`); }
}

// --- files: Server File Drop (lib/files.js) -------------------------------------------------------

let transferChain = Promise.resolve(); // one transfer at a time; later ones wait their turn
let transferCtrl = null;
let cancelGen = 0; // a cancel also drops the transfers waiting behind the running one
let transfersPending = 0; // running and waiting transfers: 사용 중 자동 업데이트 does not restart over them

// Small per-PC choices (the receive folder) live in their own file, so picking a folder never copies
// the launcher's profiles into the app's config as a side effect.
const uiFile = () => path.join(app.getPath('userData'), 'ui.json');
function receiveDir() {
  const ui = readJsonFile(uiFile()) || {};
  return ui.receiveDir || path.join(app.getPath('downloads'), 'ServerOutbox');
}

function saveUi(patch) {
  const ui = { ...(readJsonFile(uiFile()) || {}), ...patch };
  fs.mkdirSync(path.dirname(uiFile()), { recursive: true });
  fs.writeFileSync(uiFile() + '.tmp', JSON.stringify(ui, null, 2));
  fs.renameSync(uiFile() + '.tmp', uiFile());
}

// Runs fn(signal, progress) as the next transfer; progress goes to the page as 'wa:transfer'.
function queueTransfer(kind, label, fn) {
  const myGen = cancelGen;
  const run = async () => {
    if (myGen !== cancelGen) throw new Error('취소됨');
    const ctrl = new AbortController();
    transferCtrl = ctrl;
    let lastSent = 0;
    const progress = (done, total) => {
      const now = Date.now();
      if (now - lastSent < 100 && done < total) return; // at most ten updates a second
      lastSent = now;
      send('wa:transfer', { kind, label, done, total });
    };
    send('wa:transfer', { kind, label, done: 0, total: 0 });
    try {
      const r = await fn(ctrl.signal, progress);
      send('wa:transfer', { kind, label, finished: true, ok: true });
      return r;
    } catch (err) {
      log(`${kind} failed: ${err.message}`);
      send('wa:transfer', { kind, label, finished: true, ok: false, error: err.message });
      throw err;
    } finally {
      transferCtrl = null;
    }
  };
  const p = transferChain.then(run, run);
  transferChain = p.catch(() => {});
  transfersPending++;
  const dec = () => { transfersPending--; };
  p.then(dec, dec);
  return p;
}

// Uploads dropped or picked paths. A drive root, more than 10,000 files or more than 2 GB asks first
// ({ confirm }); the page calls again with force.
// outer: a signal of the caller's own (the phone's cancel or its link going away) that also stops the transfer.
async function uploadPaths(paths, force, target, outer) {
  tmuxOnly();
  if (target === 'shared') notLocal(); // local mode: shared-folder
  const list = (Array.isArray(paths) ? paths : []).map(String).filter((p) => path.isAbsolute(p));
  if (!list.length) throw new Error('보낼 파일이 없습니다');
  const files = require('./lib/files');
  const planned = await files.plan(list, hub.profile);
  if (!force && (planned.roots.length || planned.count > 10000 || planned.bytes > 2 * 1024 ** 3)) {
    return { confirm: { count: planned.count, bytes: planned.bytes, roots: planned.roots } };
  }
  const label = list.length === 1 ? path.basename(list[0]) || list[0] : `${list.length}개 항목`;
  return queueTransfer('upload', label, async (own, progress) => {
    const signal = outer ? AbortSignal.any([own, outer]) : own;
    const r = await files.upload(sshPath(), hub.profile, list, { signal, onProgress: progress, planned, target: target === 'shared' ? 'shared' : undefined });
    log(`upload: ${r.paths.length} item(s), ${r.total} bytes${r.skipped.length ? `, skipped ${r.skipped.length}` : ''}` +
      (r.failed.length ? `, failed ${r.failed.map((f) => f.dest + ': ' + f.error).join('; ')}` : ''));
    return r;
  });
}
ipcMain.handle('wa:upload', (_e, paths, force, target) => uploadPaths(paths, force, target));

// A screenshot on the clipboard goes to the image folder as clip-yyyyMMdd-HHmmss.png (like File Drop).
ipcMain.handle('wa:upload-clipboard', async () => {
  tmuxOnly();
  const img = clipboard.readImage();
  if (img.isEmpty()) return { none: true };
  const files = require('./lib/files');
  const name = files.clipName(new Date());
  // A folder per paste: two pastes in the same second must not share (and delete) one temp file.
  const dir = path.join(app.getPath('temp'), 'work-all-app-clip', `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, img.toPNG());
  try {
    return await queueTransfer('upload', name, (signal, progress) => files.upload(sshPath(), hub.profile, [file], { signal, onProgress: progress }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

ipcMain.handle('wa:transfer-cancel', () => { cancelGen++; if (transferCtrl) transferCtrl.abort(); });

ipcMain.handle('wa:pick-upload', async (_e, folders) => {
  tmuxOnly();
  const r = await openDialog(win, {
    title: folders ? '보낼 폴더' : '보낼 파일', properties: folders ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'],
  });
  return r.canceled ? [] : r.filePaths;
});

const areaOf = (a) => {
  if (a === 'shared') notLocal(); // local mode: shared-folder
  return require('./lib/files').AREAS.includes(a) ? a : 'outbox';
};

ipcMain.handle('wa:outbox-list', async (_e, area) => tmuxOnly() || ({
  files: await require('./lib/files').listOutbox(sshPath(), hub.profile, areaOf(area)), dir: receiveDir(),
}));

// Downloads the named outbox files. overwrite: undefined -> report existing local files first.
ipcMain.handle('wa:outbox-get', async (_e, names, overwrite, areaArg) => {
  tmuxOnly();
  const files = require('./lib/files');
  const area = areaOf(areaArg);
  const want = new Set((Array.isArray(names) ? names : []).map(String));
  const list = (await files.listOutbox(sshPath(), hub.profile, area)).filter((f) => want.has(f.name) && !f.dir);
  const dir = receiveDir();
  fs.mkdirSync(dir, { recursive: true });
  const target = (f) => path.join(dir, files.localName(f.name));
  if (overwrite === undefined) {
    const conflicts = list.filter((f) => fs.existsSync(target(f))).map((f) => files.localName(f.name));
    if (conflicts.length) return { conflicts };
  }
  const seen = new Set();
  const todo = list.filter((f) => {
    const key = target(f).toLowerCase();
    if (seen.has(key)) return false; // the newest of the names that collide locally
    seen.add(key);
    return overwrite !== false || !fs.existsSync(target(f));
  });
  if (!todo.length) return { dir, received: 0, failed: [], skipped: list.length };
  const total = todo.reduce((n, f) => n + f.size, 0);
  const label = todo.length === 1 ? todo[0].name : `${todo.length}개 파일`;
  return queueTransfer('download', label, async (signal, progress) => {
    let done = 0;
    const failed = [];
    const got = [];
    for (const f of todo) {
      if (signal.aborted) throw new Error('취소됨');
      // Two server names can land on one local name (A.txt and a.txt, a:b and a_b): never overwrite a
      // file this run just received, and look again when "skip" was chosen.
      if (overwrite === false && fs.existsSync(target(f))) continue;
      try {
        await files.downloadOne(sshPath(), hub.profile, f, target(f), { area, signal, onBytes: (n) => { done += n; progress(done, total); } });
        got.push(target(f));
      } catch (err) {
        if (signal.aborted) throw new Error('취소됨');
        failed.push({ name: f.name, error: err.message });
      }
    }
    log(`download: ${todo.length - failed.length}/${todo.length} file(s) to ${dir}`);
    // Shows the receive folder in the file manager with the first received file selected. On Windows an
    // Explorer window already on that folder is brought up and used (SHOpenFolderAndSelectItems); only one
    // item can be selected this way, so with several files the first one is.
    if (got.length) shell.showItemInFolder(got[0]);
    return { dir, received: todo.length - failed.length, failed, skipped: list.length - todo.length };
  });
});

// Ctrl+click on a server file path in a terminal (renderer/links.js): the folder prefixes whose paths are links ...
ipcMain.handle('wa:file-areas', (e) => {
  fromMain(e);
  if (userMode() !== 'tmux' || !hub || !hub.profile) return { prefixes: [] };
  try { return { prefixes: require('./lib/files').areaPrefixes(hub.profile, require('./lib/remote').userOf(hub.profile)).map((x) => x[0]) }; } catch { return { prefixes: [] }; }
});

// ... and the click: receives the file like "서버에서 받기" (same folder, same transfer queue) and opens it.
// Only a file directly in a file area; an identical copy already in the receive folder is opened as it is, a
// different one is never overwritten (name (2).ext).
const LINK_ALTS_MAX = 9; // the path and its cuts at up to 8 joined rows (LINK_ROWS)
ipcMain.handle('wa:receive-open', async (e, p) => {
  fromMain(e);
  tmuxOnly();
  const files = require('./lib/files');
  if (!hub || !hub.profile) return { ok: false, reason: '서버에 아직 연결되지 않았습니다' };
  // p: the clicked path, or [path, ...the same path cut at the rows it was joined over] (renderer/links.js alts),
  // tried in that order against one listing of the path's area.
  const asked = (Array.isArray(p) ? p : [p]).slice(0, LINK_ALTS_MAX);
  const user = require('./lib/remote').userOf(hub.profile);
  const hits = asked.map((x) => (typeof x === 'string' && x.length <= 4096 ? files.areaFileOf(hub.profile, user, x) : null));
  const hit = hits[0];
  if (!hit) return { ok: false, reason: '받을 수 있는 서버 폴더의 파일이 아닙니다' };
  const listing = await files.listOutbox(sshPath(), hub.profile, hit.area);
  let entry = null;
  let cutAt = -1;
  hits.forEach((h, i) => { if (!entry && h && h.area === hit.area && (entry = files.listedFile(listing, h.name))) cutAt = i; });
  if (!entry) return { ok: false, reason: '서버에 그 파일이 없습니다' };
  // Received by a cut of the clicked path: the file name is shown, since it is not all of what was underlined.
  const note = cutAt > 0 ? `받은 파일: ${entry.name}` : undefined;
  if (entry.dir) return { ok: false, reason: '폴더는 열 수 없습니다' };
  const dir = receiveDir();
  fs.mkdirSync(dir, { recursive: true });
  // The local name is picked inside the queued job: downloads run one at a time, so a second click on the same
  // path (or one made while another transfer waits) finds the copy the first one received and only opens it.
  const got = await queueTransfer('download', entry.name, async (signal, progress) => {
    const pick = files.pickLocal(entry, fs.readdirSync(dir), (n) => { try { const st = fs.statSync(path.join(dir, n)); return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null; } catch { return null; } });
    const to = path.join(dir, pick.name);
    if (pick.fresh) {
      let done = 0;
      await files.downloadOne(sshPath(), hub.profile, entry, to, { area: hit.area, signal, onBytes: (n) => { done += n; progress(done, entry.size); } });
      log(`receive-open: ${hit.area}/${entry.name} to ${dir}`);
    } else log(`receive-open: ${hit.area}/${entry.name} already in ${dir} as ${pick.name}`);
    return { target: to, downloaded: pick.fresh };
  });
  // Documents open with their default app; what the OS would run or install is only shown in its folder.
  if (!files.opensDirectly(path.basename(got.target))) {
    shell.showItemInFolder(got.target);
    return { ok: false, reason: '그 형식은 받은 폴더에서 직접 여세요', path: got.target };
  }
  const err = await shell.openPath(got.target);
  if (err) { shell.showItemInFolder(got.target); return { ok: false, reason: `열지 못했습니다: ${err}`, path: got.target }; }
  return { ok: true, path: got.target, downloaded: got.downloaded, note };
});

ipcMain.handle('wa:outbox-delete', async (_e, names, area) => {
  tmuxOnly();
  const list = (Array.isArray(names) ? names : []).map(String);
  const r = await require('./lib/files').deleteOutbox(sshPath(), hub.profile, list, areaOf(area));
  log(`${areaOf(area)}: deleted ${r.deleted} file(s)${r.failed.length ? `, not allowed ${r.failed.length}` : ''}`);
  return r;
});

ipcMain.handle('wa:pick-receive-dir', async () => {
  const r = await openDialog(win, { title: '받을 폴더', defaultPath: receiveDir(), properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths.length) return receiveDir();
  saveUi({ receiveDir: r.filePaths[0] });
  return receiveDir();
});

ipcMain.handle('wa:open-receive-dir', () => {
  fs.mkdirSync(receiveDir(), { recursive: true });
  return shell.openPath(receiveDir());
});

// --- deployments (read-only view and runs, ported from an earlier deploy tool; lib/deploy.js) ----------

const deploy = { api: null, user: null, projects: null, policyCache: new Map(), overviewCache: new Map() };
const deployFile = () => path.join(app.getPath('userData'), 'deploy.json');
const readJsonFile = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '')); } catch { return null; } };

// The site's deploy settings (lib/site.js): the work server's file (tmux mode), else the one embedded in the
// build (tools/build-win.sh writes app/site/deploy.json, {} without a site file), else the defaults. The
// server is asked when the deploy view opens; an answer (the file or its absence) is kept for this run, a
// failed read is asked again next time.
let siteAsked = false;
function embeddedSite() {
  const site = require('./lib/site');
  try { return site.normalize(readJsonFile(path.join(__dirname, 'site', 'deploy.json'))); } catch (err) {
    log(`site: embedded deploy.json ignored: ${err.message}`);
    return site.normalize(null);
  }
}
require('./lib/site').use(embeddedSite());
// The build's default update channel (tools/build-win.sh writes app/site/update.json): 'site' in an internal
// build, its PCs updating over HTTPS from the company site (edition().siteOrigin) unless a team member picks
// 개발 (the work server); none -> GitHub.
try { require('./lib/update').useDefaultChannel(readJsonFile(path.join(__dirname, 'site', 'update.json')).channel); } catch { /* a public build */ }
try { require('./lib/update').useSite(edition().siteOrigin); } catch (err) { log(`update: no company site: ${err.message}`); }
async function loadSite() {
  if (siteAsked || userMode() !== 'tmux' || !hub || !hub.control) return;
  const site = require('./lib/site');
  let r;
  try { r = site.parseRemote((await hub.control.run(site.READ_SCRIPT, 10000)).out); } catch (err) {
    log(`site: ${site.REMOTE_FILE} not read: ${err.message}`);
    if (/site deploy\.json:/.test(err.message) && !/no answer/.test(err.message)) siteAsked = true; // a bad file stays bad this run
    return;
  }
  siteAsked = true;
  if (!r.found) return;
  site.use(r.settings);
  deploy.projects = null; // built again from the server's list
  log(`site: deploy settings from ${site.REMOTE_FILE}`);
}
// The earlier deploy tool's folder under %LOCALAPPDATA% (its token and project list), or null.
function legacyDir() {
  const t = require('./lib/site').get().legacyTool;
  return t ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), t.dir) : null;
}
const legacySettings = () => { const d = legacyDir(); return d && fs.existsSync(path.join(d, 'settings.json')); };

// The site's project list merged into the earlier tool's saved one (its settings carry over, read only).
function deployProjects() {
  if (!deploy.projects) {
    const d = legacyDir();
    deploy.projects = require('./lib/deploy').mergeProjectDefaults(d ? readJsonFile(path.join(d, 'projects.json')) : null, require('./lib/site').get().projectList);
  }
  return deploy.projects;
}

// The GitLab connection saved for the work-server account now connected (lib/deploy.js savedFor).
// The SSH-session user's profile names no work server: one fixed key there.
const deployKey = () => (userMode() === 'ssh' ? 'local' : require('./lib/deploy').accountKey(hub && hub.profile));
// Whether this account may use the old PC-wide token: group docker, or the SSH-session user (no groups to read).
const legacyAllowed = () => require('./lib/deploy').legacyAllowed({ mode: userMode(), docker: deployAccess.docker });

// For writing: a file that is there but cannot be read or parsed stops the write instead of being
// replaced, since it holds the other accounts' tokens too.
function readDeployFileStrict() {
  let text;
  try { text = fs.readFileSync(deployFile(), 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`deploy.json을 읽지 못했습니다: ${err.message}`);
  }
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch (err) {
    // Unreadable as JSON: kept aside (nothing in it can be used any more) so saving works again.
    const aside = `${deployFile()}.bad-${Date.now()}`;
    fs.renameSync(deployFile(), aside);
    log(`deploy: deploy.json did not parse (${err.message}), moved to ${aside}`);
    return null;
  }
}

function savedDeploy() {
  return require('./lib/deploy').savedFor(readJsonFile(deployFile()), deployKey(), legacyAllowed());
}

// entry: this account's { gitlab_url, token? }, or null to forget it. The old PC-wide entry becomes this
// account's own only for a docker member (the SSH-session user is a choice in 설정, so it only reads it);
// forgetting it (null) drops it for whoever was using it (lib/deploy.js claimNeeded).
function writeSavedDeploy(entry) {
  const d = require('./lib/deploy');
  const file = readDeployFileStrict();
  const key = deployKey();
  const claim = d.claimNeeded(file, key, entry ? deployAccess.docker === true : legacyAllowed());
  const next = d.withSaved(file, key, entry, { claim });
  const tmp = deployFile() + '.tmp';
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, deployFile());
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

// The old PC-wide token becomes a docker member's own once its groups are read (probeDocker).
function claimLegacyDeploy() {
  const d = require('./lib/deploy');
  const file = readJsonFile(deployFile());
  if (!d.claimNeeded(file, deployKey(), deployAccess.docker === true)) return;
  try { writeSavedDeploy(savedDeploy()); } catch (err) { log(`deploy: the saved token stays PC-wide for now (${deployKey()}): ${err.message}`); }
}

// A connection made for one account never serves the next one (startHub, on every account change). New
// maps: a request of the previous account still running fills the old ones. A deployment already running
// keeps its own connection until it ends: it was started on purpose, and losing its watch is worse.
function forgetDeployConnection() {
  deploy.api = null;
  deploy.user = null;
  deploy.policyCache = new Map();
  deploy.overviewCache = new Map();
  if (mrWatch) { mrWatch.reset(); send('wa:mr', mrState()); } // its list and baseline were that connection's
}

// --- 내 MR: pipelines of the user's own MRs and merges (lib/mrwatch.js), read-only ----------------------------
// Runs while 설정 > GitLab MR 파이프라인 완료 알림 is on (ui.mrAlerts, default on) and GitLab is connected; a saved
// token connects in the background once per account (as opening 배포 현황 would). Never deploys or writes.
let mrWatch = null;
let mrConnectTried = null; // the account whose saved token was tried (deployKey)
const mrAlertsOn = () => ((loadedCfg && loadedCfg.ui) || {}).mrAlerts !== false;
function mrState() {
  const base = mrWatch ? mrWatch.state() : { rows: [], updatedAt: null, error: null, unseen: 0, active: false };
  return { ...base, on: mrAlertsOn(), connected: !!deploy.api, error: base.error && require('./lib/deploy').friendlyError(base.error) };
}
async function mrStart() {
  if (!mrAlertsOn()) { if (mrWatch) mrWatch.stop(); return; }
  if (!deploy.api) {
    let key;
    try { key = deployKey(); } catch { return; }
    if (mrConnectTried === key) return;
    mrConnectTried = key;
    let saved;
    try { saved = savedDeploy(); } catch { return; }
    if (!saved.token || !safeStorage.isEncryptionAvailable()) return;
    try {
      await deployConnect(saved.gitlab_url, safeStorage.decryptString(Buffer.from(saved.token, 'base64')), true);
    } catch (err) { log(`mr watch: the saved token did not connect: ${err.message}`); }
    return; // deployConnect started the watch
  }
  if (!mrWatch) {
    mrWatch = new (require('./lib/mrwatch').MrWatch)({ api: () => deploy.api, log, notify: mrNotify, onState: () => { send('wa:mr', mrState()); if (phone) phone.changed(); } });
  }
  mrWatch.start();
  mrWatch.kick();
}

const PIPE_WORDS = { success: '성공', failed: '실패', canceled: '취소됨' };
function mrNotify(n) {
  const what = n.kind === 'merged' ? `병합 뒤 ${n.branch} 파이프라인` : `MR !${n.iid} 파이프라인`;
  const name = String(n.project || '').split('/').pop();
  addAlert({ kind: 'pipeline', status: n.status, title: `${name} · ${what} ${PIPE_WORDS[n.status]}`, body: n.title, url: n.url });
  if ((hub && hub.profile.notify && hub.profile.notify.enabled === false) || !Notification.isSupported()) return;
  const t = toast({ title: `파이프라인 ${PIPE_WORDS[n.status]} · ${name} ${n.kind === 'merged' ? n.branch : '!' + n.iid}`,
    body: `${n.title}${n.kind === 'merged' ? ' (병합 뒤)' : ''}\n누르면 파이프라인 페이지를 엽니다` });
  toasts.add(t);
  t.on('close', () => toasts.delete(t));
  t.on('click', () => { toasts.delete(t); openGitlabPage(n.url); });
  t.show();
}

ipcMain.handle('wa:mr-state', () => mrState());
ipcMain.handle('wa:mr-seen', () => { if (mrWatch) mrWatch.seen(); });
const mrRefresh = () => { if (mrWatch && deploy.api) mrWatch.kick(); else mrStart().catch((err) => log(`mr watch: ${err.message}`)); };
ipcMain.handle('wa:mr-refresh', () => mrRefresh());
ipcMain.handle('wa:alerts', () => alerts);
ipcMain.handle('wa:alerts-clear', () => { alerts.length = 0; });

// Whether 배포 현황 shows in the 도구 list (lib/deploy.js deployVisible). Group docker is read once per hub,
// on its first good poll; the page hears again whenever the saved token comes or goes.
const deployAccess = { docker: null, probing: null };
const deployShown = () => require('./lib/deploy').deployVisible({ mode: userMode(), docker: deployAccess.docker,
  token: !!savedDeploy().token, connected: !!deploy.api, local: isLocalHub() });
const sendDeployShown = () => send('wa:deploy-shown', deployShown());

function probeDocker(h) {
  if (deployAccess.docker !== null || deployAccess.probing === h) return;
  const d = require('./lib/deploy');
  deployAccess.probing = h;
  h.control.run(d.GROUPS_SCRIPT).then((r) => {
    const v = d.inDockerGroup(r.out);
    if (hub !== h || v === null) return;
    deployAccess.docker = v;
    claimLegacyDeploy();
    sendDeployShown();
    mrStart();
  }).catch(() => {}).finally(() => { if (deployAccess.probing === h) deployAccess.probing = null; });
}

// Connects with `token`, checks it with GET /user and, when asked, keeps it encrypted (DPAPI via safeStorage).
// A token that cannot be saved still connects for this run; the answer says so (saved: false).
async function deployConnect(url, token, remember, key = deployKey()) {
  const { GitLab } = require('./lib/gitlab');
  // Chromium's network stack (net.fetch), as the updates use: the system proxy, DNS and certificate store, which
  // Node's fetch ignores — a PC that reaches GitLab only through them failed to connect.
  const api = new GitLab(url, token, (u, init) => net.fetch(u, init));
  const me = await api.get('/user');
  if (deployKey() !== key) throw new Error('연결하는 동안 작업 서버 계정이 바뀌었습니다. 다시 연결해 주세요.');
  forgetDeployConnection();
  deploy.api = api;
  deploy.user = me && me.username;
  const saved = { gitlab_url: api.url };
  if (remember && safeStorage.isEncryptionAvailable()) saved.token = safeStorage.encryptString(token).toString('base64');
  let kept = true;
  try { writeSavedDeploy(saved); } catch (err) { kept = false; log(`deploy: not saved for ${key}: ${err.message}`); }
  sendDeployShown();
  log(`deploy: ${key} connected to ${api.url} as ${deploy.user}${saved.token && kept ? ' (token saved)' : ''}`);
  mrStart();
  return { user: deploy.user, url: api.url, saved: kept };
}

// The earlier deploy tool keeps its token with CryptProtectData for this Windows user; PowerShell's
// ProtectedData opens it. The ciphertext goes through an environment variable, the token comes back on stdout.
function legacyToken() {
  const d = legacyDir();
  const s = d && readJsonFile(path.join(d, 'settings.json'));
  if (!s || !s.encrypted_token || process.platform !== 'win32') return Promise.resolve(null);
  const script = 'Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:WA_DPAPI); ' +
    '[Console]::Out.Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,\'CurrentUser\')))';
  return new Promise((resolve) => {
    require('child_process').execFile(sysPath('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script],
      { env: { ...process.env, WA_DPAPI: s.encrypted_token }, windowsHide: true, timeout: 15000 },
      (err, out) => resolve(err ? null : { server: s.server, token: String(out).trim() }));
  });
}

// This PC's addresses and network names for the right panel's footer (lib/netinfo.js). PowerShell (for the
// network names) runs only when the PC's addresses changed, after 10 min, or when asked fresh; a read in
// progress is shared.
let netInfo = null; // { at, print, list }
let netReading = null;
ipcMain.handle('wa:net-info', (_e, fresh) => readNetInfo(fresh));
function readNetInfo(fresh) {
  const N = require('./lib/netinfo');
  const print = N.fingerprint();
  if (!fresh && netInfo && netInfo.print === print && Date.now() - netInfo.at < 600000) return netInfo.list;
  if (netReading) return netReading;
  netReading = (async () => {
    let list = null;
    if (process.platform === 'win32') {
      list = await new Promise((resolve) => {
        require('child_process').execFile(sysPath('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', N.PS],
          { windowsHide: true, timeout: 15000, maxBuffer: 1 << 20 }, (err, out) => resolve(err ? null : N.parse(out)));
      });
    }
    if (!list) list = N.fromInterfaces();
    netInfo = { at: Date.now(), print, list };
    return list;
  })().finally(() => { netReading = null; });
  return netReading;
}

// Wi-Fi switching from the footer (Windows only, lib/wifi.js). The list remembers its profiles and the console
// code page: connect takes only a profile that list showed, and decodes netsh's answer with that code page.
// netsh.exe runs through execFile with the names as arguments: no shell, no PowerShell string.
// netsh.exe and powershell.exe go by their System32 path, not by a PATH lookup. A list read in progress is shared.
let wifiLast = null; // { cp, saved: [[iface, name]] }
let wifiBusy = false;
let wifiReading = {}; // scan -> the read in progress
ipcMain.handle('wa:wifi-list', (_e, scanArg) => {
  if (process.platform !== 'win32') return null;
  const scan = scanArg === true; // true: a fresh scan first (some 5 s), as the taskbar's Wi-Fi list does
  if (wifiReading[scan]) return wifiReading[scan];
  const reading = (async () => {
    const W = require('./lib/wifi');
    const out = await new Promise((resolve) => {
      require('child_process').execFile(sysPath('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', scan ? W.SCAN_LIST_PS : W.LIST_PS],
        { windowsHide: true, timeout: scan ? 30000 : 20000, maxBuffer: 4 << 20 }, (err, stdout) => resolve(err ? null : stdout));
    });
    const list = out == null ? null : W.parseList(out);
    if (!list) return { error: 'Wi-Fi 목록을 읽지 못했습니다', location: false, adapters: [], saved: [], others: [] };
    wifiLast = { cp: list.cp, saved: list.saved.map((p) => [p.iface, p.name]) };
    return list;
  })().finally(() => { if (wifiReading[scan] === reading) delete wifiReading[scan]; });
  wifiReading[scan] = reading;
  return reading;
});
ipcMain.handle('wa:wifi-connect', async (_e, name, iface) => {
  if (process.platform !== 'win32') return { state: 'failed', reason: 'Windows PC에서만 Wi-Fi를 바꿀 수 있습니다' };
  const W = require('./lib/wifi');
  iface = iface == null ? '' : iface;
  const why = W.allowed(wifiLast, name, iface, wifiBusy);
  if (why) return { state: 'failed', reason: why };
  wifiBusy = true;
  const run = (args, ms) => new Promise((resolve) => {
    require('child_process').execFile(sysPath('netsh.exe'), args, { windowsHide: true, timeout: Math.max(500, Math.min(15000, ms || 15000)), encoding: 'buffer', maxBuffer: 1 << 20 },
      (err, stdout, stderr) => resolve({ code: err ? (Number.isInteger(err.code) ? err.code : -1) : 0, out: Buffer.concat([stdout || Buffer.alloc(0), stderr || Buffer.alloc(0)]) }));
  });
  try {
    const r = await W.connect({ name, iface, cp: wifiLast.cp, run });
    log(`wifi: connect ${r.state}${r.reason ? `: ${r.reason}` : ''}`);
    return r;
  } finally {
    wifiBusy = false;
    wifiReading = {}; // a list read begun before the connect would show the old network: the next one reads anew
    netInfo = null; // the footer reads the network again
  }
});
// Sophos Connect VPN from the footer (Windows only, lib/vpn.js). The account (connection name, user) and the
// password are kept in userData\vpn.json, the password DPAPI-encrypted (safeStorage); the renderer never gets the
// password back, only whether one is kept. A connect takes the one-time code and, when the password box is left
// empty, the kept password. The password is kept only after sccli accepted it. One sccli run at a time.
const vpnFile = () => path.join(app.getPath('userData'), 'vpn.json');
function vpnSaved() {
  const v = readJsonFile(vpnFile()) || {};
  let password = null;
  if (v.password && safeStorage.isEncryptionAvailable()) {
    try { password = safeStorage.decryptString(Buffer.from(v.password, 'base64')); } catch { password = null; } // another Windows account's
  }
  return { connection: typeof v.connection === 'string' ? v.connection : '', user: typeof v.user === 'string' ? v.user : '', password };
}
function vpnWrite(v) {
  const out = { connection: v.connection || '', user: v.user || '' };
  if (v.password) out.password = safeStorage.encryptString(v.password).toString('base64');
  fs.mkdirSync(path.dirname(vpnFile()), { recursive: true });
  fs.writeFileSync(vpnFile() + '.tmp', JSON.stringify(out, null, 2));
  fs.renameSync(vpnFile() + '.tmp', vpnFile());
}
const vpnSccli = () => require('./lib/vpn').scclis().find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
function vpnRun(exe, args, ms) {
  return new Promise((resolve) => {
    const child = require('child_process').execFile(exe, args, { windowsHide: true, timeout: ms, maxBuffer: 1 << 20 },
      (err, stdout, stderr) => resolve({ code: err ? (err.killed ? null : Number.isInteger(err.code) ? err.code : -1) : 0, out: `${stdout || ''}\n${stderr || ''}` }));
    child.stdin?.end(); // a missing credential makes sccli prompt: it reads end of input instead of waiting
  });
}
let vpnBusy = false;
// The VPN's real state, whoever connected it (this app or the Sophos Connect window): `sccli list -d` for the
// saved connection (lib/vpn.js stateOf) and an up Sophos adapter. -> { state: up|down|unknown, said, last,
// lastText, adapter }. sccli enable returning 0 is not enough: it can end before the tunnel is up, or without it.
function vpnAdapter() {
  return new Promise((resolve) => {
    require('child_process').execFile(sysPath('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', require('./lib/vpn').ADAPTERS_PS],
      { windowsHide: true, timeout: 15000, maxBuffer: 1 << 20 }, (err, out) => resolve(err ? '' : require('./lib/vpn').sophosAdapter(out)));
  });
}
async function vpnState(exe, connection) {
  const V = require('./lib/vpn');
  const [r, adapter] = await Promise.all([vpnRun(exe, ['list', '-d'], 15000), vpnAdapter()]);
  const blocks = r.code === 0 ? V.parseDetails(r.out) : [];
  const st = connection ? V.stateOf(V.findDetails(blocks, connection))
    : blocks.map((b) => V.stateOf(b)).find((x) => x.state === 'up') || { state: blocks.length ? 'down' : 'unknown', said: '', last: null };
  return { state: V.combine(st, adapter), said: st.said, last: st.last, lastText: V.lastText(st.last), adapter };
}
ipcMain.handle('wa:vpn-status', async () => {
  if (process.platform !== 'win32') return null;
  const exe = vpnSccli();
  if (!exe || vpnBusy) return null;
  return vpnState(exe, vpnSaved().connection);
});
// The Sophos Connect window, for connecting there (scgui.exe beside sccli.exe, or in its GUI folder).
const vpnGui = () => {
  const exe = vpnSccli();
  if (!exe) return null;
  return [path.win32.join(path.win32.dirname(exe), 'GUI', 'scgui.exe'), path.win32.join(path.win32.dirname(exe), 'scgui.exe')]
    .find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
};
ipcMain.handle('wa:vpn-open-client', async () => {
  const gui = process.platform === 'win32' && vpnGui();
  if (!gui) return false;
  return (await shell.openPath(gui)) === '';
});
ipcMain.handle('wa:vpn-info', async () => {
  if (process.platform !== 'win32') return null;
  const exe = vpnSccli();
  const s = vpnSaved();
  const info = { available: !!exe, connection: s.connection, user: s.user, hasPassword: !!s.password, connections: [], canStore: safeStorage.isEncryptionAvailable(), client: !!vpnGui() };
  if (exe && !vpnBusy) {
    const r = await vpnRun(exe, ['list'], 10000);
    if (r.code === 0) info.connections = require('./lib/vpn').parseList(r.out);
  }
  return info;
});
ipcMain.handle('wa:vpn-connect', async (_e, input) => {
  if (process.platform !== 'win32') return { ok: false, reason: 'Windows PC에서만 VPN에 연결할 수 있습니다' };
  const V = require('./lib/vpn');
  const exe = vpnSccli();
  if (!exe) return { ok: false, reason: 'Sophos Connect(sccli.exe)를 찾지 못했습니다' };
  if (vpnBusy) return { ok: false, reason: '다른 VPN 작업을 진행하고 있습니다' };
  const x = input || {};
  let acc;
  try { acc = V.cleanAccount(x); } catch (err) { return { ok: false, reason: err.message }; }
  const saved = vpnSaved();
  const typed = typeof x.password === 'string' && x.password !== '' ? x.password : null;
  const sameAccount = saved.connection === acc.connection && saved.user === acc.user;
  const password = typed || (sameAccount ? saved.password : null);
  if (!password) return { ok: false, reason: '비밀번호를 입력하세요' };
  const code = String(x.code || '').trim();
  let args;
  try { args = V.enableArgs({ ...acc, password, code }); } catch (err) { return { ok: false, reason: err.message }; }
  vpnBusy = true;
  try {
    send('wa:vpn-step', { phase: 'check' });
    const before = await vpnState(exe, acc.connection);
    send('wa:vpn-step', { phase: 'request' });
    const r = V.result(await vpnRun(exe, args, 90000), [password + code, password, code]);
    // sccli took the request: wait (up to 45 s) for the tunnel to show, or for a new failing connect result.
    if (r.ok) {
      let st = before;
      for (let i = 0; i < 15; i++) {
        send('wa:vpn-step', { phase: 'wait', i: i + 1, n: 15 });
        await new Promise((res) => setTimeout(res, 3000));
        st = await vpnState(exe, acc.connection);
        if (st.state === 'up' || (st.last && st.last !== before.last)) break;
      }
      r.state = st.state;
      if (st.state !== 'up') {
        r.ok = false;
        r.reason = st.lastText || (st.state === 'down' ? '연결 요청은 보냈지만 VPN이 연결되지 않았습니다'
          : '연결 요청은 보냈지만 연결됐는지 확인하지 못했습니다');
        r.detail = [st.said, '비밀번호와 2차 인증 번호를 확인하거나 Sophos Connect 창에서 연결하세요'].filter(Boolean).join(' · ');
      }
    }
    log(`vpn: connect ${acc.connection} ${r.ok ? 'ok' : `failed: ${r.reason}`}`);
    const remember = x.remember !== false && safeStorage.isEncryptionAvailable();
    // The account is kept either way; the password only when sccli took it (a failed one may be mistyped).
    try {
      if (remember) vpnWrite({ ...acc, password: r.ok ? password : sameAccount ? saved.password : null });
      else vpnWrite({ ...acc, password: null });
    } catch (err) { log(`vpn: could not keep the account: ${err.message}`); }
    if (r.ok && hub && userMode() === 'tmux' && startupServer(hub.profile)) hub.retryConnection();
    return r;
  } finally {
    vpnBusy = false;
    netInfo = null; // the footer reads the network again (the VPN adapter comes up)
  }
});
ipcMain.handle('wa:vpn-disconnect', async () => {
  if (process.platform !== 'win32') return { ok: false, reason: 'Windows PC에서만 쓸 수 있습니다' };
  const V = require('./lib/vpn');
  const exe = vpnSccli();
  const s = vpnSaved();
  if (!exe) return { ok: false, reason: 'Sophos Connect(sccli.exe)를 찾지 못했습니다' };
  if (vpnBusy) return { ok: false, reason: '다른 VPN 작업을 진행하고 있습니다' };
  let args;
  try { args = V.disableArgs(s.connection); } catch (err) { return { ok: false, reason: err.message }; }
  vpnBusy = true;
  try {
    const r = V.result(await vpnRun(exe, args, 30000));
    log(`vpn: disconnect ${s.connection} ${r.ok ? 'ok' : `failed: ${r.reason}`}`);
    return r;
  } finally { vpnBusy = false; netInfo = null; }
});
ipcMain.handle('wa:vpn-forget', () => {
  try { fs.rmSync(vpnFile(), { force: true }); return true; } catch { return false; }
});
// DBSAFER Agent beside VPN (Windows only, lib/dbsafer.js): work-all starts the agent (Windows asks for administrator
// rights, the agent's manifest wants them) and shows whether it runs; the login itself happens in the agent's window.
const dbsaferExe = () => require('./lib/dbsafer').exeCandidates().find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
function dbsaferRunning() {
  const D = require('./lib/dbsafer');
  return new Promise((resolve) => require('child_process').execFile(sysPath('tasklist.exe'), D.tasklistArgs(),
    { windowsHide: true, timeout: 10000, maxBuffer: 1 << 20 }, (err, out) => resolve(err ? null : D.runningIn(out))));
}
// -> null (not Windows or no agent) | { running: true | false | null (tasklist failed) }
ipcMain.handle('wa:dbsafer-status', async () => {
  if (process.platform !== 'win32' || !dbsaferExe()) return null;
  return { running: await dbsaferRunning() };
});
// -> { ok } | { ok: false, running: true } (already up: a second start would only ask for rights again) | { ok: false, reason }
ipcMain.handle('wa:dbsafer-open', async () => {
  if (process.platform !== 'win32') return { ok: false, reason: 'Windows PC에서만 열 수 있습니다' };
  const exe = dbsaferExe();
  if (!exe) return { ok: false, reason: 'DBSAFER Agent를 찾지 못했습니다' };
  if (await dbsaferRunning()) return { ok: false, running: true };
  const err = await shell.openPath(exe); // ShellExecute: Windows shows the agent's administrator prompt
  if (err) log(`dbsafer: open: ${err}`);
  return err ? { ok: false, reason: err } : { ok: true };
});
// The Windows Settings pages the Wi-Fi switcher links to.
ipcMain.handle('wa:open-settings', (_e, page) => {
  if (process.platform !== 'win32' || !['network-wifi', 'privacy-location'].includes(page)) return false;
  return shell.openExternal(`ms-settings:${page}`).then(() => true, () => false);
});

ipcMain.handle('wa:deploy-status', async () => {
  await loadSite();
  const projects = deployProjects();
  const t = require('./lib/site').get().legacyTool;
  const legacy = (on) => (on && t ? { name: t.name } : null); // the import button, named after that tool
  const saved = savedDeploy();
  if (!deploy.api && saved.token && safeStorage.isEncryptionAvailable()) {
    try {
      await deployConnect(saved.gitlab_url, safeStorage.decryptString(Buffer.from(saved.token, 'base64')), true);
    } catch (err) {
      log(`deploy: saved token did not connect: ${err.message}`);
      return { connected: false, url: saved.gitlab_url || projects.gitlab_url, error: require('./lib/deploy').friendlyError(err.message),
        legacy: legacy(process.platform === 'win32' && legacyAllowed() && legacySettings()) };
    }
  }
  return {
    connected: !!deploy.api, user: deploy.user, url: (deploy.api && deploy.api.url) || saved.gitlab_url || projects.gitlab_url,
    legacy: legacy(process.platform === 'win32' && legacyAllowed() && legacySettings()), canSave: safeStorage.isEncryptionAvailable(),
  };
});

ipcMain.handle('wa:deploy-connect', async (_e, url, token, remember) => {
  try { return await deployConnect(String(url || ''), String(token || ''), !!remember); } catch (err) {
    throw new Error(require('./lib/deploy').friendlyError(err.message));
  }
});

// The earlier tool's token is this Windows user's, whichever server account is in: only an account allowed to
// use the old PC-wide token (group docker, the SSH-session user) may take it.
ipcMain.handle('wa:deploy-import-legacy', async () => {
  const tool = require('./lib/site').get().legacyTool;
  if (!tool) throw new Error('가져올 이전 배포 도구 설정이 없습니다.');
  if (!legacyAllowed()) throw new Error(`이 작업 서버 계정은 ${tool.name} 토큰을 가져올 수 없습니다. 본인 GitLab 토큰을 입력하세요.`);
  const key = deployKey();
  const t = await legacyToken();
  if (!t || !t.token) throw new Error(`${tool.name}에 저장된 토큰을 열지 못했습니다. 토큰을 직접 입력하세요.`);
  return deployConnect(t.server || deployProjects().gitlab_url, t.token, true, key);
});

ipcMain.handle('wa:deploy-disconnect', () => {
  forgetDeployConnection();
  try { writeSavedDeploy(null); } finally { sendDeployShown(); } // only this account's; others keep theirs
});

function requireDeployApi() {
  if (!deploy.api) throw new Error('GitLab에 연결되어 있지 않습니다.');
  return deploy.api;
}

// GitLab에서 가져오기 (lib/clone.js): the GitLab connection of 배포 현황 lists the projects, and a clone goes to
// ~/project of this account over an ssh exec of its own (minutes; the control channel would stall the polls).
// The folders already there come from Hub's last scan, made fresh when older than 10 s.
ipcMain.handle('wa:gitlab-projects', async (_e, search, page) => {
  tmuxOnly();
  const C = require('./lib/clone');
  const api = requireDeployApi();
  if (hub && Date.now() - hub.lastScan > 10000) await hub.refresh({ scan: true }).catch(() => {});
  try {
    const r = await C.listProjects(api, String(search || ''), Math.max(1, Number(page) || 1));
    return { ...r, rows: C.markPresent(r.rows, hub ? hub.dirs : []) };
  } catch (err) { throw new Error(require('./lib/deploy').friendlyError(err.message)); }
});

// Clones GitLab project `id` (its path and URL read again here, not taken from the page) and shows its new tmux
// window in terminal `term` (none: not shown). Resolves { session, window, stored, warning }; stored: the token
// was kept in the account's ~/.git-credentials; window null and warning: cloned, but no tmux session was made.
// The token goes only into the script on ssh's stdin, never into the log.
ipcMain.handle('wa:gitlab-clone', async (_e, id, term) => {
  tmuxOnly();
  const C = require('./lib/clone');
  const api = requireDeployApi();
  const h = hub;
  let p;
  try { p = await api.get(`/projects/${Number(id)}`); } catch (err) { throw new Error(require('./lib/deploy').friendlyError(err.message)); }
  const name = C.targetName(p);
  const { url, host } = C.cloneUrl(p, api.url);
  const user = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(deploy.user || '') ? deploy.user : 'oauth2';
  log(`gitlab-clone: ${p.path_with_namespace} -> ~/project/${name}`);
  const out = await runOn(serverOf('main'), C.cloneScript({ name, url, host, user, token: api.token }), C.TIMEOUT_MS);
  let r;
  try { r = C.parseClone(out, name); } catch (err) { log(`gitlab-clone: ${name} failed: ${err.message}`); throw err; }
  log(`gitlab-clone: ${name} cloned${r.stored ? ' (token stored in ~/.git-credentials)' : ''}${r.warning ? ', no tmux session' : ''}`);
  const res = { session: name, window: r.window, stored: r.stored, warning: r.warning };
  if (hub !== h) return res; // another account meanwhile
  await h.refresh({ scan: true }).catch(() => {});
  if (term != null && r.window != null) await h.selectWindow(name, r.window, tmuxTerm(term));
  return res;
});

const short = (sha) => (sha ? String(sha).slice(0, 12) : null);

// Deployment state of this app: the journal and lock markers.
function releaseState() {
  return { dir: path.join(app.getPath('userData'), 'deploy-state') };
}

const PENDING_TEXT = '이 프로젝트에 진행 중이거나 확인이 필요한 배포가 있습니다. 해당 환경에서 배포 이어보기를 사용하세요.';

function pendingOf(path_) {
  const p = require('./lib/release').pendingProjects(releaseState()).get(path_);
  if (!p) return null;
  return { source: p.source, environment: p.environment || null, text: PENDING_TEXT, live: require('./lib/release').leases.has(path_) };
}

const deploying = () => [...deployRuns.values()].filter((r) => !r.done);

// Quitting or restarting while a deployment runs stops watching it (nothing is sent twice, but the run
// then needs '배포 이어보기'): ask first, as the earlier deploy tool did.
function confirmStopDeploys(action) {
  const live = deploying();
  if (!live.length) return true;
  const names = live.map((r) => `${r.name} (${r.env === 'production' ? '운영' : '개발'})`).join(', ');
  const choice = dialog.showMessageBoxSync(win || undefined, boxText({
    type: 'warning', buttons: ['취소', `${action}`], defaultId: 0, cancelId: 0, title: '배포 진행 중',
    message: `배포가 진행 중입니다: ${names}`,
    detail: `${action}하면 감시가 멈춥니다. 원격 작업은 계속될 수 있고, 다시 열면 '배포 이어보기'로 확인해야 합니다.`,
  }));
  return choice === 1;
}

ipcMain.handle('wa:deploy-availability', async (_e, env) => {
  const d = require('./lib/deploy');
  const release = require('./lib/release');
  if (!d.BRANCHES[env]) throw new Error('unknown environment');
  const cache = deploy.policyCache; // with api: a switch while this runs gives the next account new maps
  if (cache.size > 256) cache.clear();
  const api = requireDeployApi();
  const projects = deployProjects().projects;
  // A 5-second refresh, as in the earlier deploy tool: close runs whose remote state proves they ended (reads only),
  // in every environment.
  try { await release.reconcileCompletedRuns(api, projects, releaseState(), [...release.leases]); } catch (err) { log(`deploy reconcile: ${err.message}`); }
  const rows = await d.availability(api, projects, env, cache);
  return rows.map((r) => {
    const pending = pendingOf(projects[r.name].path);
    return {
      name: r.name, ready: r.ready && !pending, problems: [...(pending ? [pending.text] : []), ...r.problems.map(d.friendlyError)],
      query_failed: !!r.query_failed, unavailable: !!r.unavailable, pending,
      sha: short(r.current && r.current.sha), deployed: short(r.current && r.current.last_deployment && r.current.last_deployment.sha),
      pipeline: r.current && r.current.pipeline ? r.current.pipeline.status : null,
    };
  });
});

// Runs a deployment (or resumes one) in the background; progress and the end go to the page.
const deployRuns = new Map(); // project name -> { env, kind, record, state, error }

function startRelease(name, env, kind, fn) {
  const key = name;
  if (deployRuns.has(key) && !deployRuns.get(key).done) throw new Error('이 프로젝트의 배포를 이미 진행하고 있습니다.');
  const run = { name, env, kind, record: null, state: 'running', done: false, error: null, startedAt: Date.now() };
  deployRuns.set(key, run);
  const progress = (record) => { run.record = record; send('wa:deploy-progress', publicRun(run)); };
  log(`deploy ${kind}: ${name} ${env} start`);
  fn(progress).then((res) => {
    Object.assign(run, { state: 'success', done: true, record: res });
    log(`deploy ${kind}: ${name} ${env} success (run ${res.run_id})`);
  }, (err) => {
    Object.assign(run, { state: 'failed', done: true, error: require('./lib/deploy').friendlyError(err.message) });
    log(`deploy ${kind}: ${name} ${env} stopped: ${err.message}`);
  }).finally(() => {
    send('wa:deploy-progress', publicRun(run));
    if (Notification.isSupported()) {
      const ok = run.state === 'success';
      const n = toast({ title: `배포 ${ok ? '완료' : '중단'} · ${name} (${env === 'production' ? '운영' : '개발'})`, body: ok ? '원격 배포 작업이 성공했습니다.' : run.error });
      toasts.add(n);
      n.on('close', () => toasts.delete(n));
      n.show();
    }
  });
  return publicRun(run);
}

function publicRun(run) {
  const r = run.record || {};
  return { name: run.name, env: run.env, kind: run.kind, state: run.state, done: run.done, error: run.error,
    sha: r.sha || null, pipeline_id: r.pipeline_id || null, pipeline_url: r.pipeline_url || null, jobs: r.jobs || [], run_id: r.run_id || null,
    mr_iid: r.mr_iid || null };
}

// target: { target: 'last_mr', mrIid, headSha } deploys the latest merged MR's commit; omitted, the head.
ipcMain.handle('wa:deploy-run', (_e, name, env, sha, target) => {
  const project = deployProjects().projects[String(name)];
  if (!project || !require('./lib/deploy').BRANCHES[env]) throw new Error('unknown project or environment');
  if (!/^[0-9a-f]{40}$/.test(String(sha))) throw new Error('배포할 커밋을 다시 조회하세요.');
  let mode = {};
  if (target) {
    if (target.target !== 'last_mr' || !Number.isInteger(target.mrIid) || target.mrIid < 1 || !/^[0-9a-f]{40}$/.test(String(target.headSha))) throw new Error('배포할 MR을 다시 조회하세요.');
    mode = { target: 'last_mr', mrIid: target.mrIid, headSha: String(target.headSha) };
  }
  const api = requireDeployApi();
  return startRelease(String(name), env, 'deploy', (progress) => require('./lib/release').deploy(api, project, env, String(sha), releaseState(), { ...mode, progress, timeoutMs: 7200000 }));
});

ipcMain.handle('wa:deploy-resume', (_e, name, env) => {
  const project = deployProjects().projects[String(name)];
  if (!project || !require('./lib/deploy').BRANCHES[env]) throw new Error('unknown project or environment');
  const api = requireDeployApi();
  return startRelease(String(name), env, 'resume', (progress) => require('./lib/release').resume(api, project, env, releaseState(), { progress, timeoutMs: 7200000 }));
});

ipcMain.handle('wa:deploy-runs', () => [...deployRuns.values()].map(publicRun));

ipcMain.handle('wa:deploy-history', () => {
  const { Journal } = require('./lib/release');
  const names = Object.fromEntries(Object.entries(deployProjects().projects).map(([n, p]) => [p.path, n]));
  return new Journal(path.join(releaseState().dir, 'runs.json')).rows().map((r) => ({
    id: r.id, project: names[r.project] || r.project, environment: r.environment, state: r.state, sha: short(r.detail.sha),
    started_at: r.detail.started_at || null, detail: r.detail.terminal_detail || (r.detail.attention_required ? '확인 필요' : ''),
    pipeline_url: r.detail.pipeline_url || null,
  }));
});

ipcMain.handle('wa:deploy-detail', async (_e, name, env) => {
  const d = require('./lib/deploy');
  const project = deployProjects().projects[String(name)];
  if (!project || !d.BRANCHES[env]) throw new Error('unknown project or environment');
  try {
    const r = await d.detail(requireDeployApi(), project, env);
    const pending = pendingOf(project.path);
    const run = deployRuns.get(String(name));
    // The jobs a deployment would run, in order, for the confirmation.
    const planOf = (cur) => { try { return cur.deploy_policy ? d.requestedJobNames(cur.deploy_policy, env) : (project.environments[env].jobs || []); } catch { return []; } };
    const { last_mr_current: mrCurrent, ...rest } = r;
    return { ...rest, ready: r.ready && !pending, pending, run: run ? publicRun(run) : null, plan: planOf(r.current),
      problems: [...(pending ? [pending.text] : []), ...r.problems.map(d.friendlyError)],
      last_mr_ready: r.last_mr_ready && !pending, last_mr_plan: mrCurrent ? planOf(mrCurrent) : [],
      last_mr_problems: [...(pending ? [pending.text] : []), ...r.last_mr_problems.map(d.friendlyError)],
      notice: pending ? '배포 대기 · ' + pending.text : r.notice,
      current: { ...r.current, deploy_policy: !!r.current.deploy_policy } };
  } catch (err) {
    throw new Error(d.friendlyError(err.message));
  }
});

// 전체 배포 현황: reads only. merge_base answers are cached per commit pair, the cache dropped past 512
// entries.
ipcMain.handle('wa:deploy-overview', async (_e, env) => {
  const d = require('./lib/deploy');
  if (!d.BRANCHES[env]) throw new Error('unknown environment');
  const api = requireDeployApi();
  if (deploy.overviewCache.size > 512) deploy.overviewCache.clear();
  const rows = await d.overview(api, deployProjects().projects, env, deploy.overviewCache);
  return rows.map((r) => ({ ...r, label: d.MR_DEPLOY_STATUS[r.state], detail: r.state === 'unknown' ? d.friendlyError(r.detail) : r.detail }));
});

// Runner 상태 of one project: project-scoped reads only.
ipcMain.handle('wa:deploy-runners', async (_e, name) => {
  const d = require('./lib/deploy');
  const project = deployProjects().projects[String(name)];
  if (!project) throw new Error('unknown project');
  const api = requireDeployApi();
  try { return await d.runnerStatus(api, project); } catch (err) {
    throw new Error(err instanceof d.ReleaseError ? d.friendlyError(err.message) : 'Runner 현황 조회에 실패했습니다.');
  }
});

// Only GitLab pages open, in the default browser.
function openGitlabPage(url) {
  let u;
  try { u = new URL(String(url)); } catch { return; }
  let host;
  try { host = deploy.api ? deploy.api.host : new URL(deployProjects().gitlab_url).host; } catch { return; }
  if (u.protocol === 'https:' && u.host === host) shell.openExternal(u.toString());
}
ipcMain.handle('wa:open-url', (_e, url) => openGitlabPage(url));

// 운영 호스트 (lib/ophosts.js), read-only: the production CI variables (allowlisted keys only) and the repo
// defaults of the deploy list's projects, read once per GitLab connection and again on 새로고침. 컨테이너 확인 runs
// docker ps only on a registered server whose host is the PROD_HOST variable this read found (never one the page names).
const opHosts = { api: null, rows: null, at: 0, reading: null, containers: new Map() };
function opHostsPublic() {
  const O = require('./lib/ophosts');
  const servers = registry().servers;
  return { at: opHosts.at, rows: (opHosts.rows || []).map((r) => {
    const v = r.keys && r.keys.PROD_HOST && r.keys.PROD_HOST.variable;
    const match = v && v.state === 'set' ? O.matchServers(servers, v.value).map((s) => ({ id: s.id, name: s.name })) : [];
    return { ...r, servers: match, containers: opHosts.containers.get(r.name) || null };
  }) };
}
ipcMain.handle('wa:ophosts', async (_e, fresh) => {
  const O = require('./lib/ophosts');
  const api = requireDeployApi();
  if (opHosts.api !== api) Object.assign(opHosts, { api, rows: null, at: 0, reading: null, containers: new Map() });
  if (fresh || !opHosts.rows) {
    if (!opHosts.reading) {
      const reading = O.hostMap(api, deployProjects().projects).then((rows) => {
        if (opHosts.api === api) Object.assign(opHosts, { rows, at: Date.now(), containers: new Map() });
      }).finally(() => { if (opHosts.reading === reading) opHosts.reading = null; });
      opHosts.reading = reading;
    }
    await opHosts.reading;
  }
  return opHostsPublic();
});
ipcMain.handle('wa:ophosts-containers', async (_e, name, serverId) => {
  const O = require('./lib/ophosts');
  const row = ((opHosts.api === deploy.api && opHosts.rows) || []).find((r) => r.name === String(name));
  if (!row) throw new Error('운영 호스트를 먼저 읽으세요');
  const v = row.keys.PROD_HOST && row.keys.PROD_HOST.variable;
  if (!v || v.state !== 'set') throw new Error('PROD_HOST 변수가 없어 확인할 서버를 정할 수 없습니다');
  const srv = O.matchServers(registry().servers, v.value).find((s) => s.id === String(serverId));
  if (!srv) throw new Error('그 운영 호스트가 모니터링 서버 목록에 없습니다');
  const prefix = O.containerPrefix(row);
  if (!prefix) throw new Error('프로젝트 경로로 컨테이너 이름을 정할 수 없습니다');
  log(`ophosts: docker ps on ${srv.id} for ${prefix}`);
  const list = O.parseContainers(await runOn(srv, O.containersScript(prefix), 20000), prefix);
  const res = { at: Date.now(), server: srv.name, prefix, list };
  opHosts.containers.set(row.name, res);
  return res;
});

// --- settings page --------------------------------------------------------------------------------

const clone = (x) => JSON.parse(JSON.stringify(x));
// 설정 > 업데이트's 받을 곳 as saved: 개발 (the work server), 사내 (the company site) or 정식 (GitHub).
const pickedChannel = (c) => (c === 'server' || c === 'site' ? c : 'github');

// The shared settings as the open 설정 page got them: a quick save keeps another PC's newer value of a setting the
// page did not change (the page still shows the older one).
let servedSettings = null;
ipcMain.handle('wa:settings-get', () => {
  servedSettings = accountSettings();
  const p = clone(hub.profile);
  delete p.sudoPassword;
  return {
    profile: p, autoUpdate: !loadedCfg || loadedCfg.autoUpdate !== false, ui: (loadedCfg && loadedCfg.ui) || {},
    configFile, ownFile: ownConfigPath(), build: build.build, defaultRelease: require('./lib/update').DEFAULT_RELEASE,
    updateChannel: require('./lib/update').channelOf(p, 'tmux'), updateSite: !!require('./lib/update').siteOrigin(), lastCheck,
    keyFile: require('./lib/setup').keyPath({ ssh: {} }), hasPassword: !!storedPassword(hub.profile),
  };
});

// Saves into the app's own config.json (the launcher's file is never written) and reconnects.
ipcMain.handle('wa:settings-save', async (_e, v) => {
  const { saveOwn } = require('./lib/config');
  const remote = require('./lib/remote');
  const cur = hub.profile;
  const profiles = clone((loadedCfg && loadedCfg.profiles) || [cur]);
  let p = profiles.find((x) => x && x.name === cur.name);
  if (!p) { p = clone(cur); profiles.push(p); }
  const safePath = (x, what) => {
    const s = String(x || '').trim();
    if (s && !remote.isSafeName(s)) throw new Error(`${what}에 쓸 수 없는 문자가 있습니다`);
    return s;
  };
  const local = remote.isLocal(p); // the work-all WSL distro: no server, account or key to save
  if (!local) {
    p.ssh = { ...p.ssh, host: String(v.host || '').trim(), user: String(v.user || '').trim(), port: Number(v.port) || 22,
      identityFile: keyFileOf(v.identityFile) };
  }
  const mode = v.mode == null ? userMode() : modeOf(v.mode);
  // Hidden in the SSH-session mode: kept as they are, unchecked (an imported value must not block the save).
  if (mode === 'tmux') p.paths = { ...p.paths, work: safePath(v.work, 'work 스크립트 경로'), btop: safePath(v.btop, 'btop 경로') };
  p.tabs = { ...p.tabs, btop: !!v.tabBtop, local: !!v.tabLocal };
  if (v.btopAtStart !== undefined) p.btopAtStart = !!v.btopAtStart; // per profile (server account): btop window at start, default off (only a saved true opens it); the settings page always sends it (hidden cards too), undefined keeps it
  p.notify = { ...p.notify, enabled: !!v.notify };
  // The SSH-session mode always updates from the site or GitHub (channelOf): the choice made for the tmux mode stays.
  const channel = mode !== 'tmux' || v.updateChannel === undefined ? (p.update || {}).channel : pickedChannel(v.updateChannel);
  p.update = { ...p.update, path: String(v.updatePath || '').trim() || undefined, channel };
  delete p.update.user; // the update-server account of builds before the channels
  // The SSH-session user's work server is never connected to (its card is hidden, maybe never filled in).
  if (mode === 'tmux' && !local) {
    remote.sshArgs(p, { tty: false });      // host, user, port
    await keepPassword(p, String(v.password || ''));
  }
  require('./lib/update').releaseDir(p);    // release path
  const fontSize = Math.min(24, Math.max(10, Number(v.fontSize) || 14));
  const termTheme = String(v.termTheme || '').slice(0, 60) || undefined;
  const autoCompact = require('./lib/compact').normalizeSettings({ enabled: !!v.autoCompact, threshold: v.compactThreshold });
  const prevUi = (loadedCfg && loadedCfg.ui) || {};
  // 서버 메모리 가드's thresholds (설정, its card always sent; without it the saved ones stay).
  const memGuardUi = v.memAvailGb === undefined ? prevUi.memGuard
    : require('./lib/memguard').normalizeSettings({ memAvailGb: v.memAvailGb, swapPct: v.memSwapPct, rssKillGb: v.memRssKillGb, rssWarnGb: v.memRssWarnGb });
  saveOwn(ownConfigPath(), profiles, (loadedCfg && loadedCfg.defaultProfile) || p.name,
    { autoUpdate: !!v.autoUpdate, ui: { ...prevUi, fontSize, termTheme, autoCompact, memGuard: memGuardUi, mode,
      mrAlerts: v.mrAlerts === undefined ? mrAlertsOn() : !!v.mrAlerts } });
  sendBtop('wa:theme', termTheme);
  log('settings saved');
  finishSetup();
});

// 설정's everyday values, saved as soon as one changes (no 저장 button) and applied in place without a
// reconnect: tool rows, notices, auto /compact, the memory guard, the terminal look and the update choices.
// The connection (mode, server, account, key, password, server paths) still goes through wa:settings-save,
// which reconnects. -> { tools } for the sidebar.
ipcMain.handle('wa:settings-quick', (_e, v) => {
  if (!hub || !loadedCfg) throw new Error('먼저 처음 설정을 마치세요');
  const sharedBefore = accountSettings();
  const cur = hub.profile;
  const profiles = clone(loadedCfg.profiles || [cur]);
  let p = profiles.find((x) => x && x.name === cur.name);
  if (!p) { p = clone(cur); profiles.push(p); }
  if (v.updateChannel === 'server') notLocal(); // local mode: server-update-channel
  const server = userMode() === 'tmux';
  const channel = !server || v.updateChannel === undefined ? (p.update || {}).channel : pickedChannel(v.updateChannel);
  const update = { ...p.update, path: String(v.updatePath || '').trim() || undefined, channel };
  require('./lib/update').releaseDir({ ...p, update }); // throws on a bad release path
  const prevChannel = (cur.update || {}).channel, prevPath = (cur.update || {}).path;
  const apply = (q) => {
    q.tabs = { ...q.tabs, btop: !!v.tabBtop, local: !!v.tabLocal };
    if (v.btopAtStart !== undefined) q.btopAtStart = !!v.btopAtStart;
    q.notify = { ...q.notify, enabled: !!v.notify };
    q.update = { ...update };
  };
  apply(p);
  const prevUi = loadedCfg.ui || {};
  const autoCompact = require('./lib/compact').normalizeSettings({ enabled: !!v.autoCompact, threshold: v.compactThreshold });
  const memGuard = v.memAvailGb === undefined ? prevUi.memGuard
    : require('./lib/memguard').normalizeSettings({ memAvailGb: v.memAvailGb, swapPct: v.memSwapPct, rssKillGb: v.memRssKillGb, rssWarnGb: v.memRssWarnGb });
  const termTheme = String(v.termTheme || '').slice(0, 60) || undefined;
  const mrAlerts = v.mrAlerts === undefined ? mrAlertsOn() : !!v.mrAlerts;
  const updateWhileRunning = v.updateWhileRunning === undefined ? !!prevUi.updateWhileRunning : !!v.updateWhileRunning;
  const ui = { ...prevUi, fontSize: Math.min(24, Math.max(10, Number(v.fontSize) || 14)), termTheme, autoCompact, memGuard, mrAlerts, updateWhileRunning };
  const autoUpdate = !!v.autoUpdate;
  require('./lib/config').saveOwn(ownConfigPath(), profiles, loadedCfg.defaultProfile || p.name, { autoUpdate, ui });
  const mrChanged = mrAlerts !== mrAlertsOn();
  apply(cur); // the running profile only once the file has it
  loadedCfg = { ...loadedCfg, profiles, autoUpdate, ui };
  hub.autoCompact = require('./lib/compact').normalizeSettings(autoCompact);
  if (termTheme !== prevUi.termTheme) sendBtop('wa:theme', termTheme);
  if (mrChanged) mrStart().catch((err) => log(`mr watch: ${err.message}`)).finally(() => send('wa:mr', mrState()));
  // Another channel or release folder: the sidebar's update button asks the new one now.
  const before = (cur.update || {});
  if (before.channel !== prevChannel || before.path !== prevPath) checkForUpdate().catch(() => {});
  log('settings saved (in place)');
  if (servedSettings && sharedBefore) {
    // A setting the page sent unchanged from what it got, while the account sync changed it meanwhile: the newer one.
    const after = accountSettings() || {};
    const keep = {};
    for (const k of Object.keys({ ...sharedBefore, ...servedSettings })) {
      if (JSON.stringify(after[k]) === JSON.stringify(servedSettings[k]) && JSON.stringify(sharedBefore[k]) !== JSON.stringify(servedSettings[k])) keep[k] = sharedBefore[k];
    }
    if (Object.keys(keep).length) applyAccountSettings(keep);
  }
  servedSettings = accountSettings(); // the page now shows what it sent: its next save compares with that
  accountSaved();
  return { tools: enabledTools(), ui };
});

ipcMain.handle('wa:open-folder', (_e, kind) => {
  const dir = kind === 'logs' ? path.join(app.getPath('userData'), 'logs') : path.dirname(configFile || ownConfigPath());
  fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir);
});

// --- update button: a newer build on the server shows a button in the sidebar ----------------------

let updateAvailable = null; // build number on the channel that this app could install, or null
let updating = false;

// Looks at the channel's manifest without downloading; tells the page when the answer changes.
// -> { build, available, server?, note? } or { build, available, stage, error } when the check failed.
async function checkForUpdate(extra = {}) {
  const u = require('./lib/update');
  const src = updateSource(hub.profile, userMode());
  try {
    const m = await u.latest({ ...src, ...extra });
    const why = u.verdict(m, build.build, process.versions.electron, src.channel);
    const next = why ? null : m.build;
    noteCheck(src.channel, { ...(why || { state: 'available' }), build: m.build });
    if (next !== updateAvailable) { updateAvailable = next; send('wa:update-available', next); if (phone) phone.changed(); }
    return { build: build.build, available: updateAvailable, server: m.build, note: why && why.error };
  } catch (err) {
    log(`update check: ${err.stage || 'manifest'} failed: ${err.detail || err.message}`);
    noteCheck(src.channel, { state: 'failed', stage: err.stage || 'manifest', error: err.message });
    return { build: build.build, available: updateAvailable, stage: err.stage || 'manifest', error: err.message };
  }
}

function startUpdateChecks() {
  if (firstRunTest) return;
  const background = () => {
    if (!build.build || !hub || updating) return;
    if (userMode() === 'tmux' && startupServer(hub.profile) && !last.status?.ok) return;
    if (!stageStartupUpdate()) checkForUpdate();
  };
  setTimeout(background, 5000);
  setInterval(background, 10 * 60 * 1000);
  setInterval(autoUpdateTick, 30 * 1000);
}

ipcMain.handle('wa:update-status', () => ({ build: build.build, available: updateAvailable }));
// 업데이트 내역 (lib/changes.js) from the changes.json built into this build ({} in a dev checkout).
const changesFile = () => readJsonFile(path.join(__dirname, 'changes.json')) || {};
// Asked once by the page at start: what changed since the build this PC ran before (ui.json seenBuild),
// then this build is recorded as seen. A first start on a PC (no ui.json yet) shows nothing.
let newsTaken = false;
ipcMain.handle('wa:update-news', () => {
  if (newsTaken || !build.build) return null;
  newsTaken = true;
  const ui = readJsonFile(uiFile());
  const seen = ui ? ui.seenBuild : build.build;
  if (seen !== build.build) { try { saveUi({ seenBuild: build.build }); } catch (err) { log(`seenBuild not saved: ${err.message}`); } }
  return require('./lib/changes').news(changesFile(), seen, build.build, language().lang);
});
// 설정 > 업데이트 > 업데이트 내역: this build's recent changes.
ipcMain.handle('wa:update-changes', () => ({ build: build.build, items: require('./lib/changes').between(changesFile(), 0, build.build || 0, language().lang).slice(0, 80) }));

// The sidebar button's '업데이트 확인' and 설정's: ask the channel now.
ipcMain.handle('wa:update-check', async () => {
  if (!build.build) return { build: 0, available: null, error: '개발 실행에서는 업데이트하지 않습니다' };
  // The work server's ssh gets longer than the background check's 4 s; GitHub keeps its own 20 s.
  const r = await checkForUpdate(require('./lib/update').channelOf(hub.profile, userMode()) === 'server' ? { manifestTimeoutMs: 8000 } : {});
  return { ...r, lastCheck };
});

// Downloads and installs now (progress as 'wa:update-progress'); restart: true restarts right after.
ipcMain.handle('wa:update-now', async (_e, restart) => {
  if (!build.build) return { state: 'dev' };
  if (updating) return { state: 'busy' };
  updating = true;
  try {
    // Already installed by 사용 중 자동 업데이트: straight to the restart, no second download over the ready build.
    const ready = autoReady && autoReady === updateAvailable && bootPicks(autoReady);
    const r = ready ? { state: 'installed', build: autoReady }
      : await runUpdate(hub.profile, userMode(), (step, n, total) => send('wa:update-progress', { step, n, total }));
    if (!ready) noteCheck(require('./lib/update').channelOf(hub.profile, userMode()), r);
    if (r.state !== 'installed') return { ...r, lastCheck };
    // Only when boot.js will start the new build; otherwise a restart would change nothing.
    const selected = bootPicks(r.build);
    if (selected) autoReady = r.build; // the automatic one does not install it again
    if (restart && selected && !confirmStopDeploys('업데이트하고 다시 시작')) return { ...r, selected, restart: false, lastCheck };
    if (restart && selected && !confirmDocsDirty('다시 시작')) return { ...r, selected, restart: false, lastCheck };
    if (restart && selected) { log(`update: restarting into ${r.build}`); setTimeout(relaunchApp, 300); }
    return { ...r, selected, lastCheck };
  } finally {
    updating = false;
  }
});

// 사용 중 자동 업데이트 (설정 > 업데이트, ui.updateWhileRunning, off by default). While the app runs, a build the
// background check found is installed without a restart; once the PC has been idle for 3 minutes and nothing a
// restart would lose is open (lib/update.js autoApply), the page counts down 30 s with a 취소 button, then the app
// restarts into it. 취소 holds that build until the next start or a newer build. Off, nothing here runs.
let autoReady = null;     // build installed by this (or by 지금 업데이트), which boot.js will start next
let autoCancelled = null; // build whose countdown was cancelled
let autoGivenUp = null;   // build that failed twice or that boot.js would not start: left until a newer one
let autoTry = null;       // { build, at, fails }: the last install attempt, retried after 10 minutes
let autoHoldUntil = 0;    // the page's MD editor tab had unsaved text: no countdown before this (ms)
let autoPrompt = null;    // { id, build, timer } while the countdown runs; main owns its deadline
const AUTO_COUNTDOWN_S = 30;
const AUTO_HOLD_MS = 5 * 60 * 1000;
const updateWhileRunningOn = () => !!(loadedCfg && loadedCfg.ui && loadedCfg.ui.updateWhileRunning);
const bootPicks = (b) => versions.readBuild(versions.pick(bundledDir)).build === b;
// What a restart would lose: tmux windows live on the server, but these live in this app.
function autoUpdateOpen() {
  return {
    local: hub && hub.terms.has('local') ? 1 : 0, // 내 PC 터미널's shell
    ssh: sshTerms.size,
    rdp: rdpOpen.size + rdpEmbedding.size + (rdpProxy ? rdpProxy.connections() + rdpProxy.pending() : 0),
    transfer: transfersPending,
    deploy: deploying().length,
    unsaved: dirtyDocsWindows().length, // the MD editor tab's own text is checked by the page ('busy')
  };
}
function autoDecide(confirmed) {
  return require('./lib/update').autoApply({ enabled: updateWhileRunningOn(), ready: autoReady, cancelled: autoCancelled,
    idleMs: confirmed ? Infinity : powerMonitor.getSystemIdleTime() * 1000, open: autoUpdateOpen(), now: Date.now(), holdUntil: autoHoldUntil });
}
async function autoUpdateTick() {
  if (!updateWhileRunningOn() || !build.build || !hub || updating || autoPrompt) return;
  const u = require('./lib/update');
  const next = updateAvailable;
  if (u.autoShouldInstall({ available: next, ready: autoReady, cancelled: autoCancelled, givenUp: autoGivenUp, tried: autoTry, now: Date.now() })) {
    autoTry = { build: next, at: Date.now(), fails: autoTry && autoTry.build === next ? autoTry.fails : 0 };
    updating = true;
    try {
      const r = await runUpdate(hub.profile, userMode());
      noteCheck(u.channelOf(hub.profile, userMode()), r);
      if (r.state === 'installed' && bootPicks(r.build)) {
        autoReady = r.build;
        log(`update: ${r.build} ready, restarting at an idle moment`);
      } else if (r.state === 'installed' || ++autoTry.fails >= 2) {
        autoGivenUp = next;
        log(`update: auto install of ${next} given up (${r.state === 'installed' ? 'not selected by boot' : r.state}) until a newer build`);
      }
    } catch (err) {
      log(`update: auto install failed: ${err.message}`);
    } finally {
      updating = false;
    }
    return;
  }
  const d = autoDecide(false);
  if (d.act !== 'apply' || !win || win.isDestroyed()) return;
  const id = `${d.build}-${Date.now()}`;
  // Main's timer, not the page's: Chromium slows a hidden or minimized window's timers.
  autoPrompt = { id, build: d.build, timer: setTimeout(() => autoUpdateFire(id), AUTO_COUNTDOWN_S * 1000) };
  log(`update: ${d.build} countdown shown`);
  send('wa:auto-update-prompt', { id, build: d.build, deadline: Date.now() + AUTO_COUNTDOWN_S * 1000 });
}
// The countdown ran out, or 지금 다시 시작: restart unless something opened meanwhile (a transfer, an SSH tab).
function autoUpdateFire(id) {
  if (!autoPrompt || autoPrompt.id !== id) return;
  const b = autoPrompt.build;
  clearTimeout(autoPrompt.timer);
  autoPrompt = null;
  const d = autoDecide(true);
  if (d.act !== 'apply' || d.build !== b || updating || !bootPicks(b)) {
    log(`update: ${b} restart skipped (${d.reason || d.act}${d.what ? `: ${d.what.join(', ')}` : ''})`);
    send('wa:auto-update-close', id);
    return;
  }
  log(`update: restarting into ${b} (사용 중 자동 업데이트)`);
  updating = true; // no manual update or tick in the gap
  setTimeout(relaunchApp, 300);
}
// The page's answer: 'now' (지금 다시 시작), 'cancel' (취소, Esc), or 'busy' (the MD editor tab has unsaved text:
// no countdown for 5 minutes).
ipcMain.on('wa:auto-update-answer', (_e, id, answer) => {
  if (!autoPrompt || autoPrompt.id !== id) return;
  if (answer === 'now') { autoUpdateFire(id); return; }
  const b = autoPrompt.build;
  clearTimeout(autoPrompt.timer);
  autoPrompt = null;
  if (answer === 'cancel') { autoCancelled = b; log(`update: ${b} countdown cancelled, held until the next start`); return; }
  autoHoldUntil = Date.now() + AUTO_HOLD_MS;
  log(`update: ${b} countdown not shown: unsaved text in the MD editor tab`);
});

// --- 설정 > 계정 관리 (wa-admin members, server/wa-account) and 설정 > AI agent ---------------------------
// create and passwd set the initial password 1234 (changed at the first login), returned to the page and never
// logged; the log names the action and the account.
async function waAccount(args, input) {
  tmuxOnly();
  notLocal(); // local mode: accounts
  const accounts = require('./lib/accounts');
  const r = await accounts.run(sshPath(), hub.profile, args, { input });
  if (r.code !== 0) throw new Error((r.err.trim().split('\n').pop() || '').replace(/^wa-account: /, '') || 'wa-account 실패');
  if (args[0] !== 'list') log(`wa-account ${args.join(' ')}: ok`);
  return r.out;
}
ipcMain.handle('wa:accounts-list', async () => {
  tmuxOnly();
  notLocal(); // local mode: accounts
  const accounts = require('./lib/accounts');
  const r = await accounts.run(sshPath(), hub.profile, ['list']);
  return accounts.parseAdmin(r) ? { admin: true, accounts: accounts.parseList(r.out) } : { admin: false };
});
ipcMain.handle('wa:account-create', async (_e, name) => {
  const accounts = require('./lib/accounts');
  return { ok: true, password: accounts.parsePassword(await waAccount(['create', accounts.checkName(String(name))], '')) };
});
ipcMain.handle('wa:account-passwd', async (_e, name) => {
  const accounts = require('./lib/accounts');
  return { ok: true, password: accounts.parsePassword(await waAccount(['passwd', accounts.checkName(String(name))], '')) };
});
// force: log the account out first (wa-account delete … force). Without it a busy account answers
// { busy, message } (wa-account exit 4: what runs), so the page can ask.
ipcMain.handle('wa:account-delete', async (_e, name, force) => {
  tmuxOnly();
  notLocal(); // local mode: accounts
  const accounts = require('./lib/accounts');
  const args = ['delete', accounts.checkName(String(name)), ...(force === true ? ['force'] : [])];
  const r = await accounts.run(sshPath(), hub.profile, args);
  const said = (r.err.trim().split('\n').pop() || '').replace(/^wa-account: /, '');
  if (r.code === 4) return { ok: false, busy: true, message: said };
  if (r.code === 2 && force === true) throw new Error('서버의 wa-account가 예전 버전이라 강제 로그아웃을 하지 못합니다. 관리자가 server/install-admin.sh로 새로 설치해야 합니다');
  if (r.code !== 0) throw new Error(said || 'wa-account 실패');
  log(`wa-account ${args.join(' ')}: ok`);
  return { ok: true, backup: ((/^backup=(.*)$/m.exec(r.out) || [])[1] || '').trim() };
});
// Account requests (관리자에게 계정 요청 from internal builds): the list, approve and reject (the reason on
// wa-account's stdin, never on a command line).
ipcMain.handle('wa:account-requests', async () => {
  tmuxOnly();
  notLocal(); // local mode: account-requests
  const accounts = require('./lib/accounts');
  const r = await accounts.run(sshPath(), hub.profile, ['requests']);
  if (r.code !== 0) return { admin: false };
  const requests = accounts.parseRequests(r.out);
  requestsSeen(requests);
  return { admin: true, requests };
});
// expire: the account's first login must change the password the requester chose (chage -d 0).
ipcMain.handle('wa:account-approve', async (_e, id, expire) => {
  const out = await waAccount(['approve', String(id), ...(expire === true ? ['expire'] : [])], '');
  checkRequestsSoon();
  return { ok: true, user: ((/^approved (\S+)$/m.exec(out) || [])[1] || '') };
});
ipcMain.handle('wa:account-reject', async (_e, id, reason) => {
  await waAccount(['reject', String(id)], String(reason || '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200));
  checkRequestsSoon();
  return { ok: true };
});

// wa-admin members hear of new requests: every 5 minutes (connected, tmux mode) the requests are read over
// the control channel; the pending count goes to the page (the badge on the settings gear) and each request
// not seen before brings one Windows notification "계정 요청 N건", whose click opens 설정 at 계정 관리. The ids
// already announced are kept in ui.json (seenRequests), so a restart does not announce them again.
const REQUEST_POLL_MS = 5 * 60 * 1000;
let requestTimer = null;
let requestCount = 0;
function requestsSeen(requests) {
  const pending = requests.filter((x) => x.state === 'pending');
  if (pending.length !== requestCount) { requestCount = pending.length; send('wa:account-requests', requestCount); }
  const seen = new Set((readJsonFile(uiFile()) || {}).seenRequests || []);
  const fresh = pending.filter((x) => !seen.has(x.id));
  if (!fresh.length) return [];
  try { saveUi({ seenRequests: [...new Set([...seen, ...pending.map((x) => x.id)])].slice(-200) }); } catch (err) { log(`seen requests not saved: ${err.message}`); }
  return fresh;
}
async function checkRequests() {
  if (!hub || userMode() !== 'tmux' || !last.status || !last.status.ok || isLocalHub()) return; // local mode: account-requests
  const accounts = require('./lib/accounts');
  const r = accounts.parseRequestsScript((await hub.control.run(accounts.REQUESTS_SCRIPT, 20000)).out);
  if (!r.admin || !r.requests) return;
  const fresh = requestsSeen(r.requests);
  if (!fresh.length || !Notification.isSupported()) return;
  const n = toast({ title: `계정 요청 ${requestCount}건`, body: fresh.map((x) => `${x.name} (${x.user})`).join(', ').slice(0, 200) + ' · 누르면 계정 관리를 엽니다' });
  toasts.add(n);
  n.on('close', () => toasts.delete(n));
  n.on('click', () => { toasts.delete(n); if (win) { if (win.isMinimized()) win.restore(); win.focus(); send('wa:account-requests-open'); } });
  n.show();
}
const runRequestCheck = () => checkRequests().catch((err) => log(`account requests check: ${err.message}`));
function startRequestChecks() {
  if (requestTimer) return;
  setTimeout(runRequestCheck, 30000); // after the first polls have connected
  requestTimer = setInterval(runRequestCheck, REQUEST_POLL_MS);
}
const checkRequestsSoon = () => setTimeout(runRequestCheck, 1000);
ipcMain.handle('wa:account-requests-count', () => requestCount);

// 서버 메모리 가드 (lib/memguard.js): MemAvailable, swap and this account's biggest processes, every 20 s over the
// control channel while the app runs (tmux mode, connected). A warning is a Windows notification and the page's
// badge, once per crossing. Nothing is ended on its own: 종료 acts only on a work process of the last sample, and
// the server checks owner, start time and command line again right before each signal.
const memGuard = { hub: null, sample: null, at: 0, state: null, level: 'ok', alerts: [], error: null, reading: null };
let memTimer = null;
const memSettings = () => require('./lib/memguard').normalizeSettings(((loadedCfg && loadedCfg.ui) || {}).memGuard);
// A stand-in for /proc/meminfo, honoured only in a dev checkout run with the test ssh shim (WA_SSH).
const memFile = () => (!app.isPackaged && process.env.WA_SSH && process.env.WA_TEST_MEMINFO) || undefined;
function memPublic() {
  const s = memGuard.hub === hub ? memGuard.sample : null;
  return { at: s ? memGuard.at : 0, error: memGuard.error, level: s ? memGuard.level : 'ok', alerts: s ? memGuard.alerts : [], settings: memSettings(),
    host: hub ? require('./lib/remote').hostLabel(hub.profile) : '', mem: s ? s.mem : null, procs: s ? require('./lib/memguard').view(s) : [] };
}
function memNotify(fresh) {
  log(`memguard: ${fresh.map((a) => a.level + ' ' + a.kind + (a.pid ? ' pid ' + a.pid : '')).join(', ')}`);
  if (phone) phone.alert({ kind: 'memory', at: Date.now(), level: fresh.some((a) => a.level === 'kill') ? 'kill' : 'warn', title: '서버 메모리', body: fresh.map((a) => a.text).join('\n') });
  if (!hub || (hub.profile.notify && hub.profile.notify.enabled === false) || !Notification.isSupported()) return;
  const kill = fresh.some((a) => a.level === 'kill');
  const n = toast({ title: `서버 메모리 ${kill ? '위험' : '주의'} · ${require('./lib/remote').hostLabel(hub.profile)}`,
    body: `${fresh.map((a) => a.text).join('\n')}\n누르면 서버 메모리 가드를 엽니다`.slice(0, 300) });
  toasts.add(n);
  n.on('close', () => toasts.delete(n));
  n.on('click', () => {
    toasts.delete(n);
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    send('wa:memguard-open');
  });
  n.show();
}
function readMemGuard() {
  if (!hub || userMode() !== 'tmux' || !last.status || !last.status.ok || isLocalHub()) return Promise.resolve(null); // local mode: memory-guard
  if (memGuard.reading) return memGuard.reading;
  const M = require('./lib/memguard');
  const h = hub;
  if (memGuard.hub !== h) Object.assign(memGuard, { hub: h, sample: null, at: 0, state: null, level: 'ok', alerts: [], error: null });
  const reading = (async () => {
    let sample;
    try { sample = M.parse((await h.control.run(M.script({ meminfo: memFile() }), 10000)).out); } catch (err) {
      if (hub === h) { memGuard.error = err.message; send('wa:memguard', memPublic()); }
      return null;
    }
    if (hub !== h) return null;
    const r = M.step(memGuard.state, sample, memSettings());
    Object.assign(memGuard, { sample, at: Date.now(), state: r.state, level: r.level, alerts: r.alerts, error: null });
    send('wa:memguard', memPublic());
    if (r.fresh.length) memNotify(r.fresh);
    return memPublic();
  })().finally(() => { if (memGuard.reading === reading) memGuard.reading = null; });
  memGuard.reading = reading;
  return reading;
}
const runMemGuard = () => readMemGuard().catch((err) => log(`memguard: ${err.message}`));
function startMemGuard() {
  if (memTimer) return;
  setTimeout(runMemGuard, 5000);
  memTimer = setInterval(runMemGuard, require('./lib/memguard').INTERVAL_MS);
}
ipcMain.handle('wa:memguard-get', async (_e, fresh) => {
  notLocal(); // local mode: memory-guard
  if (userMode() !== 'tmux') return memPublic();
  if (fresh || memGuard.hub !== hub || !memGuard.sample) await readMemGuard();
  return memPublic();
});
ipcMain.handle('wa:memguard-kill', async (_e, pid, start, sum) => {
  tmuxOnly();
  notLocal(); // local mode: memory-guard
  const M = require('./lib/memguard');
  const h = hub;
  const p = M.killTarget(memGuard.hub === h ? memGuard.sample : null, pid, start, sum);
  log(`memguard: 종료 asked for pid ${p.pid} (${M.workKind(p)})`);
  const r = M.parseKill(await runOn(serverOf('main'), M.killScript(p), 30000));
  log(`memguard: pid ${p.pid} ${r.result}`);
  setTimeout(runMemGuard, 300);
  return r;
});

// 비서 (lib/assistant.js), step 1: what the user's checkouts under ~/project leave undone, read every 5 minutes over an
// ssh of its own while the app runs (tmux mode, connected), and once at the first good status. Read only. A warning
// that was not there at the previous read is a Windows notification, once per key; the first read after connecting
// is only remembered.
const assist = { hub: null, first: null, snap: null, at: 0, error: null, known: null, reading: null };
let assistTimer = null;
function assistPublic() {
  const A = require('./lib/assistant');
  const s = assist.hub === hub ? assist.snap : null;
  return { at: s ? assist.at : 0, error: assist.error, host: hub ? require('./lib/remote').hostLabel(hub.profile) : '', root: s ? s.root : '', partial: !!(s && s.partial),
    checkouts: s ? s.checkouts.length : 0, findings: s ? A.findings(s) : [], connected: !!(hub && last.status && last.status.ok),
    actions: s && Array.isArray(s.actions) ? s.actions.slice(-8).reverse().map((e) => ({ at: e.at, ok: !!e.ok, verb: e.verb, label: e.label || '',
      text: String(e.text || '').slice(0, 200), message: require('./lib/assistact').describe(e) })) : [] };
}
function assistNotify(fresh) {
  log(`assistant: ${fresh.length} new: ${fresh.map((f) => f.kind).join(', ')}`);
  if (phone) phone.alert({ kind: 'assistant', at: Date.now(), title: `비서: 확인할 작업 ${fresh.length}건`, body: fresh.slice(0, 3).map((f) => f.title).join('\n') });
  if (!hub || (hub.profile.notify && hub.profile.notify.enabled === false) || !Notification.isSupported()) return;
  const name = (f) => String(f.dir || '').replace(/\/+$/, '').split('/').pop();
  const n = toast({ title: `비서: 확인할 작업 ${fresh.length}건`,
    body: `${fresh.slice(0, 3).map((f) => `${name(f)} · ${f.title}`).join('\n')}${fresh.length > 3 ? `\n외 ${fresh.length - 3}건` : ''}\n누르면 비서를 엽니다`.slice(0, 300) });
  toasts.add(n);
  n.on('close', () => toasts.delete(n));
  n.on('click', () => {
    toasts.delete(n);
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    send('wa:assistant-open');
  });
  n.show();
}
function readAssistant() {
  if (!hub || userMode() !== 'tmux' || !last.status || !last.status.ok) return Promise.resolve(null);
  if (assist.reading) return assist.reading;
  const A = require('./lib/assistant');
  const h = hub;
  if (assist.hub !== h) Object.assign(assist, { hub: h, snap: null, at: 0, error: null, known: null });
  const reading = (async () => {
    let snap;
    try { snap = A.parse(await runOn(serverOf('main'), A.script(), 60000)); } catch (err) {
      if (hub === h) { assist.error = err.message; send('wa:assistant', assistPublic()); }
      return null;
    }
    if (hub !== h) return null;
    const warn = A.findings(snap).filter((f) => f.level === 'warn');
    const fresh = assist.known ? warn.filter((f) => !assist.known.has(f.key)) : [];
    // A folder this read did not reach (cut short) or could not read keeps its keys; a folder that is gone drops them.
    const read = new Set(snap.checkouts.filter((c) => !c.error && !c.prunable).map((c) => c.dir));
    const failed = new Set(snap.checkouts.filter((c) => c.error).map((c) => c.dir));
    const known = new Map(warn.map((f) => [f.key, f.dir]));
    for (const [k, dir] of assist.known || []) if (!known.has(k) && (failed.has(dir) || (snap.partial && !read.has(dir)))) known.set(k, dir);
    Object.assign(assist, { snap, at: Date.now(), error: null, known });
    send('wa:assistant', assistPublic());
    if (phone) phone.changed();
    if (fresh.length) assistNotify(fresh);
    return assistPublic();
  })().finally(() => { if (assist.reading === reading) assist.reading = null; });
  assist.reading = reading;
  return reading;
}
const runAssistant = () => readAssistant().catch((err) => log(`assistant: ${err.message}`));
function startAssistant() {
  if (assistTimer) return;
  setTimeout(runAssistant, 15000);
  assistTimer = setInterval(runAssistant, require('./lib/assistant').INTERVAL_MS);
}
// 비서 step 2 (lib/assistact.js): a request the user confirmed on the page, run on the main server over an ssh of
// its own; the guards are in the script. The read after it shows the request in 최근 맡긴 일.
async function assistantAct(req, source = 'page') {
  tmuxOnly();
  const act = require('./lib/assistact');
  const r = req && typeof req === 'object' ? req : {};
  const clean = { verb: String(r.verb || ''), text: String(r.text || ''), label: String(r.label || '').slice(0, 80), mode: 'manual',
    ...(r.verb === 'send' ? { pane: String(r.pane || ''), // text already in the box: cleared or sent as it is, when still the one shown (expect)
      ...(['clear', 'submit'].includes(r.onTyped) ? { onTyped: r.onTyped, expect: String(r.expect || '').slice(0, 4000) } : {}) }
      : r.verb === 'stop' ? { pane: String(r.pane || '') }
      : r.verb === 'choose' ? { pane: String(r.pane || ''), label: String(r.label || ''), // the option's whole label (a multi-select's: those chosen)
        ...(Array.isArray(r.ns) ? { ns: r.ns.slice(0, 10).map(Number) } : { n: Number(r.n) }),
        title: String(r.title || ''), question: String(r.question || ''), labels: Array.isArray(r.labels) ? r.labels.slice(0, 10).map(String) : [] } // the menu seen
        : { session: String(r.session || ''), dir: String(r.dir || ''), kind: String(r.kind || '') }) };
  const res = act.parse(await runOn(serverOf('main'), act.script(clean), 60000));
  log(`assistant: ${clean.verb} from ${source} ${res.ok ? 'done' : 'refused ' + res.reason}`);
  // A read already under way started before this request: the next one shows it.
  setTimeout(() => Promise.resolve(assist.reading).catch(() => {}).finally(runAssistant), 1000);
  return { ok: !!res.ok, reason: res.reason || null, message: res.message, window: res.window ?? null,
    ...(typeof res.typed === 'string' ? { typed: res.typed.slice(0, 2000), clearable: res.clearable !== false } : {}), ...(typeof res.submitted === 'string' ? { submitted: true } : {}) };
}
ipcMain.handle('wa:assistant-act', (_e, req) => assistantAct(req));
// A '!' command Claude suggested, clicked in a tmux terminal (renderer/links.js setupBangLinks): typed into the input box
// of the Claude in the pane at column x, row y of that window, never with Enter; the guards are lib/assistact.js 'type's.
ipcMain.handle('wa:type-command', async (_e, session, window, x, y, text) => {
  tmuxOnly();
  const act = require('./lib/assistact');
  const req = { verb: 'type', mode: 'manual', session: String(session || ''), window: Number(window), x: Number(x), y: Number(y), text: String(text || '') };
  const res = act.parse(await runOn(serverOf('main'), act.script(req), 30000));
  log(`type-command: ${res.ok ? 'done' : 'refused ' + res.reason}`);
  return { ok: !!res.ok, reason: res.reason || null, message: res.message };
});
ipcMain.handle('wa:assistant-get', async (_e, fresh) => {
  if (userMode() !== 'tmux') return assistPublic();
  if (fresh || assist.hub !== hub || !assist.snap) await readAssistant();
  return assistPublic();
});

// The legacy mobile relay (lib/phone.js), external edition only, uses this PC's Tailscale address while 설정 > 폰 연결
// is on (per PC, ui.json phone). What the phone sees: the windows with their agents, the 비서 items with what can be
// handed over, my MRs, the memory level. What it does goes through assistantAct, the 비서 executor and its guards.
let phone = null;
// Internal Android downloads and legacy mobile connections use the account gate (lib/phonegate.js).
let phoneGate = null; // { key: the hub's connection (lib/phonegate.js gateKey), gate: PhoneGate }
let phoneShown = false; // what the page was last told (wa:phone-allowed)
function phoneAllowed() {
  return !!(phoneGate && hub && !isLocalHub() && userMode() === 'tmux' && phoneGate.key === require('./lib/phonegate').gateKey(hub.profile) && phoneGate.gate.allowed());
}
const PHONE_REFUSED = '이 계정에서는 폰 연결을 쓸 수 없습니다';
function phoneOnly() { if (!phoneAllowed()) throw new Error(PHONE_REFUSED); }
const internalPhone = () => edition().edition === 'internal';
// The internal edition's phones sign in with company SSO and reach the work server over the company VPN: no PC relay.
function legacyPhoneOnly() {
  phoneOnly();
  if (internalPhone()) throw new Error(PHONE_REFUSED);
}
// Reads the list again when its answer is older than five minutes (force: now). Local mode and the ssh mode have no
// gate to read: never allowed there. The page hears of a change.
async function phoneGateCheck(force = false) {
  const G = require('./lib/phonegate');
  const key = hub && !isLocalHub() && userMode() === 'tmux' ? G.gateKey(hub.profile) : null;
  if (!key) phoneGate = null;
  else if (!phoneGate || phoneGate.key !== key) {
    const profile = hub.profile;
    phoneGate = { key, gate: new G.PhoneGate({ log, read: async () => String(await require('./lib/update').sshCat(sshPath(), profile, G.command(), { timeoutMs: 15000 })) }) };
  }
  if (phoneGate) await phoneGate.gate.check({ force });
  const ok = phoneAllowed();
  if (ok !== phoneShown) {
    phoneShown = ok;
    send('wa:phone-allowed', ok);
    send('wa:phone', phoneStatus());
  }
  return ok;
}
// The phone app's own updates (lib/apkcache.js): the APK tools/publish-apk.sh put on the work server, cached here.
let apkCache = null;
function apkCheck() {
  if (!hub || isLocalHub() || !phoneAllowed()) return; // local mode: phone-apk-cache (no /srv of a team server)
  const update = require('./lib/update');
  const A = require('./lib/apkcache');
  const profile = hub.profile;
  if (!apkCache) apkCache = new A.ApkCache({ dir: path.join(app.getPath('userData'), 'android'), log, onChange: () => { if (phone) { phone.changed(); send('wa:phone', phoneStatus()); } } });
  apkCache.check({
    read: () => update.sshCat(sshPath(), profile, A.manifestCommand(), { timeoutMs: 15000 }),
    download: (m, onData, signal) => update.sshCat(sshPath(), profile, A.fileCommand(m.file), { timeoutMs: 10 * 60 * 1000, sink: onData, signal }),
  });
}
const phoneOn = () => !!((readJsonFile(uiFile()) || {}).phone || {}).enabled;
// A window's wait as the phone reads it, one rule with the sidebar (renderer/common.js askOf): the hook's, or else a
// Claude pane that asks by its screen or session record as a question of that pane (now when not known: the phone
// needs a time).
function phoneAwaiting(w) {
  const a = require('./renderer/common').askOf(w);
  return a ? { app: a.app, event: a.event, at: a.at || Date.now(), pane: a.pane || null } : null;
}
// An agent's status as the phone reads it: 'waiting' for each pane that asks (paneAsks: two asking in one window both
// count on its badge), never 'waiting' for one whose menu was answered before its record was read again.
function phoneAgentStatus(x) {
  const asks = require('./renderer/common').paneAsks(x);
  return asks ? 'waiting' : x.status === 'waiting' ? 'idle' : x.status || null;
}
// The sidebar's project order and 즐겨찾기 as the page shows them (renderer.js sendPhoneOrder: ordered(), favorites), so
// the phone lists projects the same way; null until the page sends them.
// phoneOrderLive: the page now showing sent it, so it listens for stars (it subscribes before its first send).
let phoneOrder = null;
let phoneOrderLive = false;
ipcMain.on('wa:phone-order', (_e, x) => {
  if (!phoneAllowed()) return;
  const keys = (a) => (Array.isArray(a) ? a.filter((k) => typeof k === 'string').slice(0, 2000) : []);
  phoneOrder = { order: keys(x && x.order), favorites: keys(x && x.favorites) };
  phoneOrderLive = true;
  if (phone) phone.changed();
});
// A star tapped on the phone: the page sets 즐겨찾기 as its own star does and sends the order again; the phone's next
// state already has the star.
function phoneFavorite({ key, on }) {
  if (!(last.tree || []).some((p) => p.key === key)) throw new Error('그 프로젝트를 찾지 못했습니다');
  if (!phoneOrder || !phoneOrderLive || !win || win.isDestroyed()) throw new Error('잠시 뒤 다시 시도해 주세요'); // the page is (re)loading
  phoneOrder.favorites = [...phoneOrder.favorites.filter((k) => k !== key), ...(on ? [key] : [])];
  send('wa:phone-favorite', { key, on });
  if (phone) phone.changed();
  return true;
}
// Projects dragged into a new order on the phone: the page makes it the sidebar's custom order, as a drag there does.
function phoneOrderSet({ keys }) {
  const known = (last.tree || []).map((p) => p.key);
  if (!phoneOrder || !phoneOrderLive || !win || win.isDestroyed()) throw new Error('잠시 뒤 다시 시도해 주세요'); // the page is (re)loading
  phoneOrder.order = require('./lib/phone').projectOrder(keys, known, phoneOrder.order);
  send('wa:phone-project-order', phoneOrder.order);
  if (phone) phone.changed();
  return true;
}
function phoneState() {
  const W = require('./renderer/assistant'); // its pure part: the same items and suggestions as the page
  const tree = last.tree || [];
  const a = assistPublic();
  // An idea's text goes to an agent: in the PC's screen language, as the page sends it (assistant.js promptText).
  const items = [...W.waiting(tree, Date.now()), ...a.findings].map((it) => ({ ...it, ideas: W.suggestions(tree, it).map((x) => (x.text ? { ...x, text: T(x.text) } : x)) }));
  const mr = mrState();
  const mem = memPublic();
  return {
    at: Date.now(), host: hub ? require('./lib/remote').hostLabel(hub.profile) : '', connected: !!(last.status && last.status.ok),
    capabilities: { aiFlow: true }, // AI 칸 추가 on AI Flow with this PC's link (phonePaneAdd, phoneAiFlowStatus)
    projects: tree.map((p) => ({ key: p.key, name: p.name, session: p.session, windows: p.windows.map((w) => ({
      index: w.index, name: w.name, claude: !!w.claude, codex: !!w.codex,
      agents: (w.agents || []).map((x) => ({ kind: x.kind, pane: x.pane, status: phoneAgentStatus(x), folder: x.folder || null, name: x.name || null })),
      awaiting: phoneAwaiting(w) })) })),
    ...(phoneOrder ? { order: phoneOrder.order, favorites: phoneOrder.favorites } : {}), // the sidebar's order, 즐겨찾기 (project keys)
    assistant: { at: a.at, error: a.error, groups: W.groups(tree, items, (p) => p.name), actions: a.actions },
    mr: { connected: mr.connected, rows: (mr.rows || []).slice(0, 20) },
    mem: { level: mem.level, alerts: (mem.alerts || []).map((x) => x.text) },
    app: apkCache ? apkCache.current() : null, // the APK /app.apk serves: the phone installs it when it is newer
    // PC 업데이트 on the phone: offered when available is newer than build; open: what the restart closes, in words.
    pcUpdate: { build: build.build, available: updateAvailable || null, open: require('./lib/phone').pcUpdateOpen(autoUpdateOpen()), busy: updating },
  };
}
// PC 업데이트 from the phone (op 'pc-update'): 지금 업데이트 with restart, without the PC's dialogs (the phone has
// confirmed what closes; a running deploy refuses it instead). The answer goes out before the restart.
// open: what the phone's confirm named; what a restart closes is read again now, and anything opened since refuses it.
async function phoneUpdate({ restart, open }) {
  const P = require('./lib/phone');
  const no = P.pcUpdateRefusal({ dev: !build.build, updating, deploys: deploying().length, transfers: transfersPending,
    open: P.pcUpdateOpen(autoUpdateOpen()), confirmed: open || [] });
  if (no) throw new Error(no);
  log('update: restart requested from the phone');
  updating = true;
  if (phone) phone.changed();
  let leaving = false;
  try {
    if (!updateAvailable) await checkForUpdate();
    if (!updateAvailable) throw new Error(P.pcUpdateFailure(null));
    // Already installed by 사용 중 자동 업데이트: straight to the restart, as 지금 업데이트 does.
    const ready = autoReady && autoReady === updateAvailable && bootPicks(autoReady);
    const r = ready ? { state: 'installed', build: autoReady } : await runUpdate(hub.profile, userMode());
    if (!ready) noteCheck(require('./lib/update').channelOf(hub.profile, userMode()), r);
    const selected = r.state === 'installed' && bootPicks(r.build);
    if (selected) autoReady = r.build;
    const why = P.pcUpdateFailure(r, selected);
    if (why) throw new Error(why);
    if (restart) {
      leaving = true;
      log(`update: restarting into ${r.build} (from the phone)`);
      setTimeout(relaunchApp, 1000); // the answer reaches the phone first
    }
    return { ok: true, build: r.build };
  } finally {
    if (!leaving) { updating = false; if (phone) phone.changed(); }
  }
}
// The end of a window's pane as plain text (its last 80 lines), for answering from the phone: the agent pane the
// phone names (one of the window's agents: a window can run several Claudes, and the phone shows and answers the
// same one), else the window's active pane.
async function phoneScreen({ session, window, pane }) {
  tmuxOnly();
  const w = Number.isInteger(window) ? window : null;
  // Only a window the sidebar shows: not the app's own grouped sessions, nor anything else on the server.
  const win = (last.tree || []).filter((p) => p.session === session).flatMap((p) => p.windows).find((x) => x.index === w);
  if (!win) throw new Error('그 창을 찾지 못했습니다');
  let t = require('./lib/remote').checkTarget(session, w);
  if (pane != null) {
    if (!/^%\d+$/.test(String(pane)) || !(win.agents || []).some((a) => a.pane === pane)) throw new Error('그 AI를 찾지 못했습니다');
    t = pane;
  }
  const r = await hub.control.run(require('./lib/phone').screenScript(t), 10000); // a question hidden under Claude's scrolled view is brought into sight
  const text = String(r.out || '').replace(/\s+$/, '');
  if (text === 'WA_NOPANE') throw new Error('그 창을 찾지 못했습니다');
  return text.split('\n').slice(-80).join('\n').slice(-12000);
}
// The phone's AI 칸 추가: a window the sidebar shows gets a new pane running Claude, Codex or a shell. The account is the
// window's own: the config folder of its agent of that kind in the active pane, else its first one, else the default.
// provider 'ai-flow': Claude or Codex on that AI Flow model with this PC's link, as 사용량's AI Flow card starts one.
async function phonePaneAdd({ session, window, kind, provider, model }) {
  tmuxOnly();
  if (!['claude', 'codex', 'shell'].includes(kind)) throw new Error('무엇을 띄울지 골라 주세요');
  const w = Number.isInteger(window) ? window : null;
  const win = (last.tree || []).filter((p) => p.session === session).flatMap((p) => p.windows).find((x) => x.index === w);
  if (!win) throw new Error('그 창을 찾지 못했습니다');
  if (provider === 'ai-flow') {
    if (kind === 'shell') throw new Error('AI Flow로는 Claude나 Codex만 띄울 수 있습니다');
    const flow = require('./lib/ai-flow');
    const connection = currentAiFlowConnection();
    const found = typeof model === 'string' && (await flow.models(connection)).find((m) => m.alias === model && m.clients.includes(kind));
    if (!found) throw new Error('이 AI Flow 모델은 쓸 수 없습니다. 목록을 새로 읽어 주세요');
    const { token } = await flow.session(connection, kind, found.alias);
    const pane = await hub.addAiFlowPane(String(session), w, connection, token, kind, found.alias, found.displayName);
    log(`phone: ${kind} on AI Flow (${found.alias}) in a new pane ${pane} of ${session}:${w}`);
    return pane;
  }
  const same = (win.agents || []).filter((a) => a.kind === kind && a.folder);
  const pick = same.find((a) => a.pane === win.activePane) || same[0];
  const configDir = pick && /^\.[A-Za-z0-9._-]{1,40}$/.test(pick.folder) ? pick.folder : '';
  const pane = await hub.addAgentPane(String(session), w, kind, configDir);
  log(`phone: ${kind}${configDir ? ` ~/${configDir}` : ''} in a new pane ${pane} of ${session}:${w}`);
  return pane;
}
// 답할 것 on the phone: the Claude panes of the sidebar's windows waiting on the person, with the menu on their screen
// (lib/phone.js pending), every pane captured in one run over the control channel.
function phonePending() {
  tmuxOnly();
  return require('./lib/phone').pending(last.tree || [], async (script) => (await hub.control.run(script, 15000)).out);
}
// A Claude pane's conversation from its transcript (lib/history.js), for the phone's 대화만 view: the newest page, or
// the page before message `before`. The same pane checks as phoneScreen; a Codex pane has none. The newest page is
// kept per pane, so a poll while the transcript has not grown costs no reading on the server.
const historyCache = new Map(); // pane -> { sid, size, page }
async function phoneHistory({ session, window, pane, before }) {
  tmuxOnly();
  const w = Number.isInteger(window) ? window : null;
  const win = (last.tree || []).filter((p) => p.session === session).flatMap((p) => p.windows).find((x) => x.index === w);
  if (!win) throw new Error('그 창을 찾지 못했습니다');
  const agent = /^%\d+$/.test(String(pane)) ? (win.agents || []).find((a) => a.pane === pane) : null;
  if (!agent) throw new Error('그 AI를 찾지 못했습니다');
  if (agent.kind !== 'claude') return { none: true };
  const H = require('./lib/history');
  const older = Number.isInteger(before);
  const kept = older ? null : historyCache.get(pane);
  const r = H.parse((await hub.control.run(H.script({ pane, before: older ? before : null, sid: kept && kept.sid, size: kept && kept.size }), 15000)).out);
  if (r.same && kept) return kept.page;
  if (r.none || r.same) { historyCache.delete(pane); return { none: true }; }
  const page = { sid: r.sid, messages: r.messages || [], more: !!r.more };
  if (!older) {
    historyCache.delete(pane);
    historyCache.set(pane, { sid: r.sid, size: r.size, page });
    if (historyCache.size > 20) historyCache.delete(historyCache.keys().next().value);
  }
  return page;
}
// Summarize the exact pane on the company model. Keep the phone relay's prompt format and cache
// independent of the desktop summary.
const paneSummaries = new WeakMap();
async function paneSummary({ session, window, pane, fresh }, { relay = false } = {}) {
  tmuxOnly();
  const h = hub;
  const w = Number.isInteger(window) ? window : null;
  const win = (last.tree || []).filter((p) => p.session === session).flatMap((p) => p.windows).find((x) => x.index === w);
  if (!win) throw new Error('그 창을 찾지 못했습니다');
  const agent = /^%\d+$/.test(String(pane)) ? (win.agents || []).find((a) => a.pane === pane) : null;
  if (!agent) throw new Error('그 AI를 찾지 못했습니다');
  if (agent.kind !== 'claude' && (agent.kind !== 'codex' || relay)) return { none: true };
  const S = require('./lib/summary');
  let runners = paneSummaries.get(h);
  if (!runners) { runners = {}; paneSummaries.set(h, runners); }
  const key = relay ? 'relay' : 'desktop';
  if (!runners[key]) {
    runners[key] = new S.Summarizer({
      lang: () => language().lang,
      withDoing: !relay,
      read: (p, kept, kind) => S.readTranscript(async (script) => (await h.control.run(script, 15000)).out, p, kept, kind),
      run: (prompt) => runWorkServerModel(h, prompt),
    });
  }
  const t0 = Date.now();
  const r = S.view(await runners[key].summarize(pane, { kind: agent.kind, fresh: fresh === true }));
  if (h !== hub) throw new Error('작업 서버 연결이 바뀌었습니다');
  if (!r.none && !r.cached) log(`summary ${session}:${w} ${pane}: ${Date.now() - t0} ms`);
  return r;
}
ipcMain.handle('wa:pane-summary', (e, x) => {
  fromMain(e);
  return paneSummary(x && typeof x === 'object' ? { session: String(x.session || ''), window: Number(x.window), pane: x.pane, fresh: x.fresh } : {});
});
const phonePaneSummary = (target) => paneSummary(target, { relay: true });
// 사용량 for the phone: the last read while under a minute old (fresh, the phone's 새로 읽기: ten seconds), else a read
// like the page's own refresh (no logins asked).
let phoneUsageRead = null;
async function phoneUsage({ fresh } = {}) {
  const cost = phoneAiFlowCost(fresh === true);
  if (usageLast && Date.now() - usageLast.at < (fresh ? 10000 : 60000)) return { ...usageLast, aiFlow: await cost };
  if (!phoneUsageRead) phoneUsageRead = readUsage(false).then(() => usageLast).finally(() => { phoneUsageRead = null; });
  const [accounts, aiFlow] = await Promise.all([phoneUsageRead, cost]);
  return { ...accounts, aiFlow };
}
// This month's AI Flow cost for the phone's 사용량 while this PC is linked: kept five minutes (fresh: ten seconds).
let phoneCostKept = null;
async function phoneAiFlowCost(fresh) {
  let connection;
  try { connection = currentAiFlowConnection(); } catch { return null; } // not linked, or the link expired: no line
  if (phoneCostKept && phoneCostKept.token === connection.token && Date.now() - phoneCostKept.at < (fresh ? 10000 : 300000)) return phoneCostKept.value;
  try {
    const value = await require('./lib/ai-flow').monthlyUsage(connection);
    phoneCostKept = { at: Date.now(), token: connection.token, value };
    return value;
  } catch { return { unavailable: true }; }
}
function phoneAiFlowModels() {
  tmuxOnly();
  return require('./lib/ai-flow').models(currentAiFlowConnection());
}
// 'ai-flow' through this PC: its own link, which only the PC's 설정 > AI Flow makes or removes.
function phoneAiFlowStatus() {
  let linked = false;
  try { currentAiFlowConnection(); linked = true; } catch { /* not linked or expired */ }
  return { linked, origin: '', canLink: false, canUnlink: false, pairing: null, error: null };
}
// Agent 전환 from the phone: the Claude pane it shows (one of the window's agents, as phoneScreen checks) moves to a
// registered Claude account of the main server, by the same code as the 사용량 card click (switchAccount, lib/switch.js).
async function phoneSwitch({ session, window, pane, agent, mode }) {
  tmuxOnly();
  const w = Number.isInteger(window) ? window : null;
  const win = (last.tree || []).filter((p) => p.session === session).flatMap((p) => p.windows).find((x) => x.index === w);
  if (!win) throw new Error('그 창을 찾지 못했습니다');
  const a = /^%\d+$/.test(String(pane)) ? (win.agents || []).find((x) => x.pane === pane) : null;
  if (!a) throw new Error('그 AI를 찾지 못했습니다');
  if (a.kind !== 'claude') throw new Error('Codex는 실행 중에 계정을 바꿀 수 없습니다');
  return switchAccount(session, w, agent, mode, pane, 'phone');
}
// 모니터 on a tablet (lib/btopstream.js): btop on a server the tablet picked (one of btopChoices, as the btop window
// offers them; lib/phone.js checks the id too) in a pty of the tablet's size, the btop window's way (spawnBtop).
function phoneBtop({ cols, rows, server }) {
  tmuxOnly();
  const id = String(server || 'main');
  if (!btopChoices().some((x) => x.id === id)) throw new Error('그 서버를 찾지 못했습니다');
  const { t, typer } = spawnBtop(id, cols, rows);
  if (typer) t.onData((d) => typer(d));
  return t;
}
// 전체 MR on a tablet (lib/groupmrs.js): the open MRs of the group most of 배포 현황's projects are in, one read shared
// by every device. Not connected: the saved token is tried, as 내 MR does.
let groupMrs = null;
function phoneGroupMrs({ refresh }) {
  const G = require('./lib/groupmrs');
  if (!groupMrs) groupMrs = new G.GroupMrs({ api: () => deploy.api, group: () => G.groupOf(deployProjects().projects), log });
  if (!deploy.api) mrStart().catch((err) => log(`mr watch: ${err.message}`));
  return groupMrs.get({ refresh });
}
// 전체 MR's detail on the tablet: the pipeline and jobs of one MR of that list.
function phoneMrPipeline({ ref }) {
  if (!groupMrs) throw new Error('MR 목록을 먼저 읽어 주세요.');
  return groupMrs.pipeline(ref);
}
// 파일 on the phone: the files page's lists (~/outbox, ~/inbox, the shared folder; labels as the PC's tabs show them),
// a file of one fetched by the same code as 서버에서 받기 (files.downloadOne, through the transfer queue, so the PC shows
// it too) into dest, and the phone's uploads by the same code as a drop (uploadPaths).
async function phoneFiles(area) {
  tmuxOnly();
  const files = require('./lib/files');
  const f = files.folders(hub.profile);
  return { files: await files.listOutbox(sshPath(), hub.profile, areaOf(area)),
    labels: { outbox: `~/${f.outbox}`, inbox: `~/${f.inbox}`, shared: `공유 폴더 ${f.shared}` } };
}
function phoneDownload({ area, file, dest, signal: outer, onBytes }) {
  tmuxOnly();
  const files = require('./lib/files');
  let done = 0;
  return queueTransfer('download', file.name, (own, progress) =>
    files.downloadOne(sshPath(), hub.profile, file, dest, { area: areaOf(area), signal: AbortSignal.any([own, outer]),
      onBytes: (n) => { done += n; progress(done, file.size); onBytes(n); } }));
}
// 'exists' from the phone: a photo it sent before is not sent again while its file is still on the server.
function phoneExists({ paths }) {
  tmuxOnly();
  return require('./lib/files').filesExist(sshPath(), hub.profile, paths);
}
// The phone never replaces a file on the server: a name already there gets " (2)", " (3)", ... (files.freePath), and the
// path the phone puts in its reply box is that final one.
async function phoneUpload({ path: p, signal }) {
  tmuxOnly();
  return uploadPaths([await require('./lib/files').freePath(sshPath(), hub.profile, p)], true, undefined, signal);
}
async function startPhone() {
  await phoneGateCheck();
  if (internalPhone() || !phoneAllowed() || !phoneOn() || !hub || userMode() !== 'tmux') { if (phone) { await phone.stop(); phone = null; send('wa:phone', phoneStatus()); } return phoneStatus(); }
  if (!phone) {
    const { PhoneLink } = require('./lib/phone');
    phone = new PhoneLink({ dir: app.getPath('userData'), name: require('os').hostname(), log, getState: phoneState, screen: phoneScreen, history: phoneHistory, summary: phonePaneSummary, pending: phonePending, paneName, paneAdd: phonePaneAdd, favorite: phoneFavorite,
      aiFlowStatus: phoneAiFlowStatus, aiFlowModels: phoneAiFlowModels, order: phoneOrderSet, pcUpdate: phoneUpdate,
      act: (req) => assistantAct(req, 'phone'), apk: () => (apkCache ? apkCache.file() : null),
      mrs: ({ refresh }) => { if (refresh) mrRefresh(); return mrState(); }, usage: phoneUsage, switchAccount: phoneSwitch, btop: phoneBtop,
      btopServers: () => (userMode() === 'tmux' ? btopChoices() : []), groupMrs: phoneGroupMrs, mrPipeline: phoneMrPipeline,
      files: phoneFiles, download: phoneDownload, upload: phoneUpload, exists: phoneExists });
    phone.on('change', () => send('wa:phone', phoneStatus()));
    send('wa:phone-order-ask'); // the page sends its order again, even when unchanged since its last send
    phone.on('paired', (d) => send('wa:phone-paired', d));
    phone.on('pair-request', (d) => send('wa:phone-pair-request', d));
  }
  const wasOn = !!phone.server;
  const st = await phone.start();
  if (!wasOn && st.on) apkCheck(); // a link (re)started: a phone may connect soon
  return st;
}
// startHub: another account, profile or mode. A link paired under the previous connection must not drive the new
// one until the next 30 s tick, so it stops now and startPhone reads the new connection's gate (and starts it again
// when allowed there). The same connection (a save that changed nothing of it) keeps its link.
function phoneHubChanged() {
  const key = hub && !isLocalHub() && userMode() === 'tmux' ? require('./lib/phonegate').gateKey(hub.profile) : null;
  if (phoneGate ? phoneGate.key === key : !phone) return;
  phoneGate = null;
  const old = phone;
  phone = null;
  if (phoneShown) { phoneShown = false; send('wa:phone-allowed', false); }
  send('wa:phone', phoneStatus());
  Promise.resolve(old && old.stop()).catch((err) => log(`phone stop: ${err.message}`))
    .then(() => startPhone()).catch((err) => log(`phone: ${err.message}`));
}
function phoneStatus() {
  if (!phoneAllowed()) return { allowed: false, enabled: false, on: false, error: null, devices: [], connected: [], address: null, apk: null };
  const apk = apkCache ? apkCache.current() : null; // 앱 설치 QR needs it
  const base = { allowed: true, enabled: phoneOn(), apk };
  return phone ? { ...base, ...phone.status() } : { ...base, on: false, error: null, devices: [], connected: [], address: null };
}
// Tailscale may come up later; the gate's answer is read again every five minutes (lib/phonegate.js), so a link starts
// or stops by itself when the list changes.
setInterval(() => { if (phone) phone.heartbeat(); startPhone().catch((err) => log(`phone: ${err.message}`)); }, 30000);
setInterval(() => { if (phone) apkCheck(); }, 5 * 60 * 1000);
ipcMain.handle('wa:phone-status', () => phoneStatus());
ipcMain.handle('wa:phone-allowed', () => phoneGateCheck().catch(() => phoneAllowed()));
ipcMain.handle('wa:phone-enable', async (_e, on) => {
  legacyPhoneOnly();
  saveUi({ phone: { ...((readJsonFile(uiFile()) || {}).phone || {}), enabled: !!on } });
  await startPhone();
  return phoneStatus();
});
ipcMain.handle('wa:phone-pair', () => { legacyPhoneOnly(); if (!phone) throw new Error('폰 연결이 켜져 있지 않습니다'); return JSON.stringify(phone.startPairing()); });
ipcMain.handle('wa:phone-pair-cancel', () => { if (phone && phoneAllowed()) phone.cancelPairing(); });
// The internal work server issues temporary APK links independently of PC pairing.
ipcMain.handle('wa:phone-install-qr', async (event) => {
  fromMain(event);
  if (event.senderFrame !== win.webContents.mainFrame) throw new Error('invalid sender');
  notLocal(); // local mode: phone-apk-cache
  phoneOnly();
  if (edition().edition === 'internal') {
    const A = require('./lib/apkcache');
    const h = hub;
    const server = siteServer();
    if (!server) throw new Error(NO_SITE_SERVER);
    if (!A.qrServer(h.profile, server)) throw new Error('사내 VPN용 안드로이드 설치 링크를 받지 못했습니다.');
    const raw = await require('./lib/update').sshCat(sshPath(), pinned(h.profile), A.qrCommand(), { timeoutMs: 8000 });
    if (hub !== h) throw new Error(PHONE_REFUSED);
    phoneOnly();
    const qr = A.parseQr(raw, server.host);
    if (!qr) throw new Error('사내 VPN용 안드로이드 설치 링크를 받지 못했습니다.');
    return qr;
  }
  if (!phone || !phone.server) throw new Error('폰 연결이 켜져 있지 않습니다');
  const cur = apkCache ? apkCache.current() : null;
  const f = apkCache ? apkCache.file() : null;
  if (!cur || !f || !fs.existsSync(f)) { apkCheck(); throw new Error('PC에 받아 둔 앱 설치 파일이 아직 없습니다. 잠시 뒤 다시 눌러 주세요.'); }
  return { ...phone.startInstall(), code: cur.code, sha256: cur.sha256, size: cur.size };
});
// 아이폰 설치 QR (internal edition): the same work-server helper issues an itms-services link to the IPA it publishes,
// behind the company proxy's HTTPS; 닫기 revokes it through wa:phone-install-cancel like the Android one.
const IOS_QR_ERRORS = {
  noipa: '작업 서버에 아직 아이폰 앱이 없습니다.',
  busy: '아이폰 설치 링크가 이미 여러 개 열려 있습니다. 잠시 뒤 다시 눌러 주세요.',
  denied: '이 계정으로는 아이폰 앱을 받을 수 없습니다.',
};
ipcMain.handle('wa:phone-ios-qr', async (event) => {
  fromMain(event);
  if (event.senderFrame !== win.webContents.mainFrame) throw new Error('invalid sender');
  notLocal();
  phoneOnly();
  const A = require('./lib/apkcache');
  const h = hub;
  const fail = '사내 VPN용 아이폰 설치 링크를 받지 못했습니다.';
  if (edition().edition !== 'internal') throw new Error(fail);
  const server = siteServer();
  if (!server) throw new Error(NO_SITE_SERVER);
  if (!A.qrServer(h.profile, server)) throw new Error(fail);
  const raw = await require('./lib/update').sshCat(sshPath(), pinned(h.profile), A.iosQrCommand(), { timeoutMs: 8000 });
  if (hub !== h) throw new Error(PHONE_REFUSED);
  phoneOnly();
  const qr = A.parseIosQr(raw);
  if (!qr || qr.error) throw new Error((qr && IOS_QR_ERRORS[qr.error]) || fail);
  return qr;
});
ipcMain.handle('wa:phone-install-cancel', async (event, token) => {
  fromMain(event);
  if (event.senderFrame !== win.webContents.mainFrame) throw new Error('invalid sender');
  if (!phoneAllowed()) return;
  if (edition().edition === 'internal') {
    const A = require('./lib/apkcache');
    const profile = hub.profile;
    if (typeof token === 'string' && A.qrServer(profile, siteServer())) {
      await require('./lib/update').sshCat(sshPath(), pinned(profile), A.qrCommand(token), { timeoutMs: 5000 });
    }
  } else if (phone) phone.cancelInstall();
});
ipcMain.handle('wa:phone-pair-answer', (_e, ok) => !!(phone && phoneAllowed() && phone.answerPairing(!!ok)));
ipcMain.handle('wa:phone-remove', (_e, id) => { phoneOnly(); if (phone) phone.removeDevice(String(id)); return phoneStatus(); });

// 설정 > 폰 연결 > Tailscale 준비 (renderer/phone.js, lib/tailscale.js), Windows only: is Tailscale installed and
// logged in on this PC, install it with winget, log it in. Fixed arguments through execFile/spawn, no shell.
let tsVersion = null; // { exe, text }: `tailscale version`, read once per exe (and again after an install)
let tsInstalling = false;
let tsLogin = null; // the running `tailscale up`: it waits until the browser login is done
let tsLoginUrl = null;
const tsExe = () => require('./lib/tailscale').exeCandidates().find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
// true when the browser opened; when it did not, the guide shows the address instead
const tsOpen = (u) => shell.openExternal(u).then(() => true, (err) => { log(`tailscale: open ${u}: ${err.message}`); return false; });
function tsRun(exe, args, ms) {
  return new Promise((resolve) => {
    require('child_process').execFile(exe, args, { windowsHide: true, timeout: ms, maxBuffer: 4 << 20 },
      (err, stdout) => resolve({ err, out: String(stdout || '') }));
  });
}
async function tailscaleStatus() {
  if (process.platform !== 'win32') return { windows: false };
  const T = require('./lib/tailscale');
  const exe = tsExe();
  if (!exe) return { windows: true, installed: false, installing: tsInstalling };
  // Read again when the exe changed on disk (Tailscale updated itself or from its tray icon): the old-version warning goes.
  let mtime = 0;
  try { mtime = fs.statSync(exe).mtimeMs; } catch { /* below: read again */ }
  if (!tsVersion || tsVersion.exe !== exe || tsVersion.mtime !== mtime) { const v = await tsRun(exe, ['version'], 10000); tsVersion = { exe, mtime, text: v.err ? null : T.versionOf(v.out) }; }
  const s = await tsRun(exe, ['status', '--json', '--peers=false'], 10000); // exits non-zero when logged out: the JSON is still there
  return { windows: true, installed: true, version: tsVersion.text, outdated: T.outdated(tsVersion.text), minVersion: T.MIN_VERSION, ...T.parseStatus(s.out), loggingIn: !!tsLogin };
}
ipcMain.handle('wa:tailscale-status', () => { legacyPhoneOnly(); return tailscaleStatus(); });
// winget asks Windows for admin rights once. No winget, or it failed: the download page opens instead.
ipcMain.handle('wa:tailscale-install', async () => {
  legacyPhoneOnly();
  if (process.platform !== 'win32') return { ok: false, reason: 'Windows PC에서만 설치할 수 있습니다' };
  if (tsExe()) return { ok: true, status: await tailscaleStatus() };
  if (tsInstalling) return { ok: false, reason: '이미 설치하고 있습니다' };
  const T = require('./lib/tailscale');
  tsInstalling = true;
  try {
    const r = await new Promise((resolve) => {
      let out = '';
      let timedOut = false;
      let p;
      try { p = require('child_process').spawn('winget.exe', T.WINGET_ARGS, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (err) { resolve({ code: null, spawnErr: err.code || 'UNKNOWN', out: err.message }); return; }
      const timer = setTimeout(() => { timedOut = true; p.kill(); }, 15 * 60 * 1000);
      const take = (d) => { out = (out + d).slice(-20000); };
      p.stdout.on('data', take);
      p.stderr.on('data', take);
      p.on('error', (err) => { clearTimeout(timer); resolve({ code: null, spawnErr: err.code || 'UNKNOWN', out: err.message }); });
      p.on('close', (code) => { clearTimeout(timer); resolve({ code, timedOut, out }); });
    });
    log(`tailscale install: winget ${r.spawnErr || (r.timedOut ? 'timeout' : T.exitText(r.code))} ${T.lastLine(r.out)}`);
    tsVersion = null;
    if (tsExe()) return { ok: true, status: await tailscaleStatus() };
    const f = T.installFailure(r);
    if (!f.download) return { ok: false, reason: f.reason };
    const opened = await tsOpen(T.DOWNLOAD_URL);
    return { ok: false, reason: f.reason, opened, url: opened ? null : T.DOWNLOAD_URL };
  } finally { tsInstalling = false; }
});
// Plain `tailscale up`, no flags (`login` would start an empty profile and drop this PC's settings): it prints the
// login link and waits; the link opens in the browser. Flags it refuses: the tray icon's login is the way.
ipcMain.handle('wa:tailscale-login', async () => {
  legacyPhoneOnly();
  if (process.platform !== 'win32') return { ok: false, reason: 'Windows PC에서만 쓸 수 있습니다' };
  const T = require('./lib/tailscale');
  const exe = tsExe();
  if (!exe) return { ok: false, reason: '이 PC에 Tailscale이 없습니다. 이전 단계에서 설치하세요.' };
  const st = await tailscaleStatus();
  if (st.state === 'Running') return { ok: true, status: st };
  if (!st.state) return { ok: false, reason: T.loginError('failed to connect to local Tailscale service') };
  if (st.state === 'NeedsMachineAuth') return { ok: false, reason: '관리자가 이 기기를 승인해야 합니다. 승인되면 여기에 연결됨이 보입니다.' };
  const url = st.authUrl || (tsLogin && tsLoginUrl);
  if (url) return (await tsOpen(url)) ? { ok: true, opened: true } : { ok: true, url };
  if (tsLogin) return { ok: true, waiting: true };
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    const p = require('child_process').spawn(exe, ['up'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    tsLogin = p;
    tsLoginUrl = null;
    const killer = setTimeout(() => p.kill(), 10 * 60 * 1000);
    const wait = setTimeout(() => finish({ ok: true, waiting: true }), 20000);
    const take = (d) => {
      out = (out + d).slice(-8000);
      const u = T.loginUrl(out, true);
      if (u && !tsLoginUrl) { tsLoginUrl = u; tsOpen(u).then((ok) => finish(ok ? { ok: true, opened: true } : { ok: true, url: u })); }
    };
    p.stdout.on('data', take);
    p.stderr.on('data', take);
    const end = (r) => { clearTimeout(killer); clearTimeout(wait); if (tsLogin === p) { tsLogin = null; tsLoginUrl = null; } finish(r); };
    p.on('error', (err) => { log(`tailscale up: ${err.message}`); end({ ok: false, reason: T.loginError(err.message) }); });
    p.on('close', (code) => {
      if (code !== 0) log(`tailscale up: exit ${T.exitText(code)} ${T.lastLine(out)}`);
      end(code === 0 ? { ok: true } : { ok: false, reason: T.loginError(out) });
    });
  });
});

// 컴퓨터 절전 방지 (renderer/awake.js), per PC in ui.json: 'system' keeps the PC from sleeping, 'display' keeps the
// screen on and the screen saver off as well. Only while the app runs: Electron lifts the blocker when it quits.
const KEEP_AWAKE = { system: 'prevent-app-suspension', display: 'prevent-display-sleep' };
let awakeId = null;
const keepAwakeMode = () => { const m = (readJsonFile(uiFile()) || {}).keepAwake; return KEEP_AWAKE[m] ? m : 'off'; };
function applyKeepAwake(mode) {
  if (awakeId !== null && powerSaveBlocker.isStarted(awakeId)) powerSaveBlocker.stop(awakeId);
  awakeId = KEEP_AWAKE[mode] ? powerSaveBlocker.start(KEEP_AWAKE[mode]) : null;
}
ipcMain.handle('wa:keep-awake', (_e, mode) => {
  if (mode !== undefined && mode !== null) {
    const m = KEEP_AWAKE[mode] ? mode : 'off';
    saveUi({ keepAwake: m });
    applyKeepAwake(m);
    log(`keep awake: ${m}`);
    send('wa:keep-awake', m);
  }
  return keepAwakeMode();
});

// 제목 표시줄 자동 숨김 (lib/titlebar.js): saved now, applied at the next start, since a window keeps its frame.
ipcMain.handle('wa:titlebar', (e) => {
  const tb = require('./lib/titlebar');
  const w = BrowserWindow.fromWebContents(e.sender);
  return { available: tb.available(process.platform), on: tb.wanted(readJsonFile(uiFile())),
    frameless: !!w && w === win && mainFrameless, maximized: !!w && !w.isDestroyed() && w.isMaximized() };
});
ipcMain.handle('wa:set-titlebar', (_e, on) => {
  const tb = require('./lib/titlebar');
  saveUi({ titleBarAutoHide: !!on });
  log(`title bar auto-hide: ${on ? 'on' : 'off'}`);
  return { on: !!on, changed: tb.frameless(process.platform, { titleBarAutoHide: !!on }) !== mainFrameless };
});
ipcMain.handle('wa:window-action', (e, action) => require('./lib/titlebar').windowAction(BrowserWindow.fromWebContents(e.sender), String(action)));
// While the bar is out: is the mouse still on it (the page gets no mouse events over a drag area on Windows).
ipcMain.handle('wa:titlebar-hover', (e, height) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w || w.isDestroyed()) return false;
  return require('./lib/titlebar').onBar(screen.getCursorScreenPoint(), w.getContentBounds(), Math.min(Number(height) || 0, 200));
});

ipcMain.handle('wa:agent-status', async () => {
  tmuxOnly();
  const accounts = require('./lib/accounts');
  const r = await hub.control.run(accounts.agentStatusScript());
  return accounts.parseAgentStatus(r.out);
});
// 설정 > Codex 이어가기 (lib/codexfallback.js): the account's state, with the account name and the folder to offer.
async function codexFallbackState() {
  const F = require('./lib/codexfallback');
  const st = F.parse((await hub.control.run(F.STATE_SCRIPT, 20000)).out);
  if (!st) throw new Error('서버 상태를 읽지 못했습니다');
  return { ...st, account: require('./lib/remote').accountOf(hub.profile), choice: F.defaultFolder(st) };
}
ipcMain.handle('wa:codex-fallback', () => { tmuxOnly(); return codexFallbackState(); });
// Runs the installer found on the server (never a path from the page) and reads the state again.
ipcMain.handle('wa:set-codex-fallback', async (_e, on, folder) => {
  tmuxOnly();
  const F = require('./lib/codexfallback');
  const st = await codexFallbackState();
  if (!st.hook) throw new Error('서버에 work-all 업데이트가 필요합니다');
  const name = String(folder || '');
  if (on && !st.logins.includes(name)) throw new Error('Codex 로그인이 된 폴더를 고르세요');
  const r = F.parseToggle((await hub.control.run(F.toggleScript(st.hook, !!on, name), 120000)).out);
  if (r.code !== 0) {
    log(`codex-fallback: installer exit ${r.code}: ${r.text.slice(-500)}`);
    const last = r.text.split('\n').pop();
    throw new Error(r.code == null ? '설치 스크립트의 결과를 읽지 못했습니다' : `설치 스크립트가 실패했습니다 (종료 코드 ${r.code})${last ? `: ${last}` : ''}`);
  }
  return codexFallbackState();
});
// The main area's AI step (renderer connectAgent): whether the account's default Claude or Codex is installed
// and logged in. -> 'ok' | 'login' | 'missing' | 'unknown' (the status could not be read: the agent just starts).
ipcMain.handle('wa:agent-auth', async (_e, kind) => {
  tmuxOnly();
  const usage = require('./lib/usage');
  const k = String(kind);
  if (!['claude', 'codex'].includes(k)) throw new Error('unknown agent');
  const r = await hub.control.run(usage.authScript([{ kind: k }]), (usage.AUTH_TIMEOUT_S + 10) * 1000);
  const st = Object.entries(usage.parseAuth(r.out)).find(([key]) => key.startsWith(k + '\t'));
  return st ? st[1].state : 'unknown';
});
ipcMain.handle('wa:agent-setup', (_e, kinds, term) => {
  tmuxOnly();
  return hub.openAgentSetup(Array.isArray(kinds) ? kinds.map(String) : [], tmuxTerm(term));
});
// A registered agent of the main server: the page names only the agent; kind and folder come from the registry.
function mainAgent(agentId) {
  const ag = registry().agents.find((a) => a.id === String(agentId));
  if (!ag) throw new Error('등록되지 않은 agent입니다');
  if (ag.server !== 'main') throw new Error('기본 서버의 agent만 여기서 재인증하거나 시작합니다');
  return ag;
}
// 사용량 card click: the Claude in that tmux window restarts under the agent's account (lib/switch.js). Over
// an ssh of its own: a switch waits for /exit and the new start, which would hold the control channel.
// pane: the phone's Claude among the window's (phoneSwitch checked it is one), else the window's active pane.
async function switchAccount(session, window, agentId, mode, pane = null, source = 'page') {
  tmuxOnly();
  const ag = mainAgent(agentId);
  // A Codex agent: the window's Claude hands its conversation over to that Codex account (Claude -> Codex).
  if (ag.kind !== 'claude' && ag.kind !== 'codex') throw new Error('Claude나 Codex 계정만 고를 수 있습니다');
  if (ag.kind === 'codex' && source !== 'page') throw new Error('Codex로 넘기기는 PC 화면에서만 합니다');
  const sw = require('./lib/switch');
  const folder = ag.kind === 'codex' ? ag.dir || '.codex' : ag.dir && ag.dir !== '.claude' ? ag.dir : '';
  // fresh: no conversation to carry; force: Claude at work is stopped first and told to go on. The user agreed to either.
  const how = ['switch', 'fresh', 'force'].includes(mode) ? mode : 'check';
  const doIt = how !== 'check';
  const out = await runOn(serverOf('main'), sw.switchScript(String(session), Number(window), folder, how, pane, ag.kind), how === 'force' ? 150000 : doIt ? 90000 : 30000);
  const r = sw.parse(out);
  if (doIt) log(`${ag.kind === 'codex' ? 'codex handoff' : 'account switch'}${how === 'switch' ? '' : ` (${how})`} ${session}:${window}${pane ? ` ${pane}` : ''} -> ${folder || '.claude'}${source === 'page' ? '' : ` from ${source}`}: ${r.ok ? (r.started ? 'started' : 'typed') : r.reason}${r.nudge ? ` nudge ${r.nudge}` : ''}`);
  if (doIt && r.ok && hub) hub.readAgentsSoon(); // the card mark follows the new account at the next probe
  return r;
}
ipcMain.handle('wa:switch-account', (_e, session, window, agentId, mode) => switchAccount(session, window, agentId, mode));
// 재인증: the login window of that agent's config folder.
ipcMain.handle('wa:agent-login', (_e, agentId, term) => {
  tmuxOnly();
  const ag = mainAgent(agentId);
  return hub.openLogin(ag.kind, ag.dir, tmuxTerm(term));
});
// Guided login (lib/login.js): the login window runs out of sight and the page shows its steps in Korean.
// start -> { token, kind, folder, hookFailed }; poll reads the pane; open shows the sign-in address the pane
// gave (only an allowed https host) in the PC's browser; code types Claude's code into the pane; end closes the
// window (and with it the session claude when it was made for the login). agentId: a registered agent of the
// main server; without one the kind's default folder, which a successful login registers when the stored list
// lacks it. newFolder: a second account just added, whose folder and team defaults are made first.
const logins = new Map(); // token -> { kind, folder, agentId, pane, window, created, url, ok, failed }
ipcMain.handle('wa:agent-login-start', async (_e, kind, agentId, opts) => {
  tmuxOnly();
  const L = require('./lib/login');
  const remote = require('./lib/remote');
  let dir = '';
  if (agentId != null) {
    const ag = mainAgent(agentId);
    kind = ag.kind;
    dir = ag.dir || '';
  } else if (!L.KINDS.includes(kind)) throw new Error('Claude 또는 Codex를 고르세요');
  const folder = dir || remote.DEFAULT_DIRS[kind];
  for (const [t, s] of [...logins]) if (s.kind === kind && s.folder === folder) await endLogin(t); // one login per folder
  let hookFailed = false;
  if (opts && opts.newFolder && dir && dir !== remote.DEFAULT_DIRS[kind]) {
    const r = await hub.control.run(require('./lib/accounts').agentFolderScript(kind, dir), 30000);
    if (!/WA_DIR=ok/.test(r.out)) throw new Error('설정 폴더를 만들지 못했습니다: ' + r.out.trim());
    hookFailed = /WA_HOOK=failed/.test(r.out);
  }
  const at = L.parseStart((await hub.control.run(L.startScript(kind, folder))).out);
  if (!at) throw new Error('로그인 창을 열지 못했습니다');
  const token = require('crypto').randomBytes(12).toString('hex');
  logins.set(token, { kind, folder, agentId: agentId == null ? null : String(agentId), ...at, url: null, ok: false, failed: false });
  log(`login: ${kind} ~/${folder} in claude:${at.window}${at.created ? ' (session made for it)' : ''}`);
  hub.refresh().catch(() => {});
  return { token, kind, folder, hookFailed };
});
ipcMain.handle('wa:agent-login-poll', async (_e, token) => {
  tmuxOnly();
  const L = require('./lib/login');
  const s = logins.get(String(token));
  if (!s) return { state: 'fail', reason: 'gone', message: L.failText('claude', 'gone') };
  const cap = L.parseCapture((await hub.control.run(L.captureScript(s.pane))).out);
  if (cap.gone) return { state: 'fail', reason: 'gone', message: L.failText(s.kind, 'gone') };
  const p = L.parsePane(s.kind, cap.text, cap.width);
  if (p.url) s.url = p.url;
  if (p.state === 'ok' && !s.ok) {
    s.ok = true;
    log(`login: ${s.kind} ~/${s.folder} logged in`);
    await registerLogin(s).catch((err) => log(`login: registering ${s.kind} failed: ${err.message}`));
    authCache.delete(`main\t${s.kind}\t${s.folder}`); // the next usage read asks the login again
    hub.readAgentsSoon();
  } else if (p.state === 'fail' && !s.failed) {
    s.failed = true;
    log(`login: ${s.kind} ~/${s.folder} failed (${p.reason})`);
  }
  return { state: p.state, url: p.url, code: p.code, prompt: p.prompt, reason: p.reason, detail: p.detail, message: p.state === 'fail' ? L.failText(s.kind, p.reason) : null };
});
ipcMain.handle('wa:agent-login-open', (_e, token) => {
  const s = logins.get(String(token));
  const href = s && require('./lib/login').authHref(s.url); // normalized, and checked again on that form
  if (!href) return false;
  return shell.openExternal(href).then(() => true, () => false);
});
ipcMain.handle('wa:agent-login-code', async (_e, token, code) => {
  tmuxOnly();
  const s = logins.get(String(token));
  if (!s) throw new Error('로그인 창이 닫혔습니다. 다시 시도하세요.');
  if (s.kind !== 'claude') throw new Error('Codex는 코드를 붙여 넣지 않습니다');
  const r = await hub.control.run(require('./lib/login').codeScript(s.pane, code));
  if (!/WA_OK/.test(r.out)) throw new Error('코드를 보내지 못했습니다');
  return true;
});
ipcMain.handle('wa:agent-login-end', (_e, token) => endLogin(String(token)));
async function endLogin(token, h = hub, timeoutMs = 15000) {
  const s = logins.get(token);
  if (!s) return false;
  logins.delete(token);
  if (!h) return true;
  const L = require('./lib/login');
  // After a success the CLI may still be writing its credentials: the window goes a moment later.
  try { await h.control.run(L.endScript(s.pane, L.windowName(s.kind, s.folder), s.ok ? 2 : 0), timeoutMs); } catch (err) { log(`login: closing claude:${s.window} failed: ${err.message}`); }
  if (h === hub) h.refresh().catch(() => {});
  return true;
}
// Every open login window (quit, page reload, another account): best effort, each within 4 s, all within 6 s.
function endAllLogins(h = hub) {
  if (!logins.size) return Promise.resolve();
  const all = Promise.all([...logins.keys()].map((t) => endLogin(t, h, 4000).catch(() => {})));
  return Promise.race([all, new Promise((r) => setTimeout(r, 6000))]);
}
// A login of a kind's default folder with no agent for it (AI 연결하기 after the user deleted the default):
// the agent is added as the user's, so its card shows. A default not deleted is there already (implicit).
async function registerLogin(s) {
  if (s.agentId) return;
  const R = require('./lib/registry');
  if (registry().agents.some((a) => a.server === 'main' && a.kind === s.kind && R.configDir(a) === s.folder)) return;
  const stored = readJsonFile(regFile()) || {};
  const agents = Array.isArray(stored.agents) ? stored.agents : [];
  const id = agents.some((a) => a.id === `${s.kind}-main`) ? `${s.kind}-main-${Date.now().toString(36)}` : `${s.kind}-main`;
  const valid = R.validate({ servers: stored.servers || [], agents: [...agents, { id, name: s.kind === 'claude' ? 'Claude' : 'Codex', kind: s.kind, server: 'main' }] });
  writeRegistry(R.toStore(stored, valid));
  addedAgents.add(id);
  const r = registry();
  send('wa:registry', { ...r, visibleAgents: shownAgents(r) });
}
// 사용량 card click on a window at a plain shell: that agent (its account's folder) starts in the window's
// active pane. -> { ok } or { ok: false, busy: '<command>' } when the pane runs something.
ipcMain.handle('wa:agent-run-here', async (_e, session, window, agentId) => {
  tmuxOnly();
  const ag = mainAgent(agentId);
  const r = await hub.control.run(require('./lib/remote').runHereScript(String(session), Number(window), ag.kind, ag.dir));
  if (/WA_ERR=gone/.test(r.out)) throw new Error('창이 닫혔습니다');
  const busy = /^WA_ERR=busy (.*)$/m.exec(r.out);
  if (busy) return { ok: false, busy: busy[1].trim().slice(0, 40) };
  if (!/WA_OK/.test(r.out)) throw new Error('입력하지 못했습니다: ' + r.out.trim().slice(0, 200));
  log(`agent: ${ag.kind} ~/${ag.dir || '.' + ag.kind} started in ${session}:${window} from its card`);
  hub.readAgentsSoon();
  return { ok: true };
});
// A second account just added on the main server: its folder and team defaults, then its login window.
ipcMain.handle('wa:agent-new-account', (_e, agentId, term) => {
  tmuxOnly();
  const ag = mainAgent(agentId);
  return hub.openNewAccount(ag.kind, ag.dir, tmuxTerm(term));
});

ipcMain.handle('wa:relaunch', () => { if (!confirmStopDeploys('다시 시작') || !confirmDocsDirty('다시 시작')) return false; relaunchApp(); return true; });

// --- MD editor: markdown files on the server (lib/docs.js) -----------------------------------------

ipcMain.handle('wa:docs-list', (_e, dir) => tmuxOnly() || require('./lib/docs').list(sshPath(), hub.profile, String(dir)));
ipcMain.handle('wa:docs-read', (_e, file) => tmuxOnly() || require('./lib/docs').read(sshPath(), hub.profile, String(file)));
ipcMain.handle('wa:docs-write', async (_e, file, text, mtime) => {
  tmuxOnly();
  const r = await require('./lib/docs').write(sshPath(), hub.profile, String(file), String(text), Number(mtime));
  log(`docs: ${r.ok ? 'saved' : 'conflict on'} ${file}`);
  return r;
});

// 새 창으로: the MD editor in a window of its own, starting from what the tab handed over. Closing it (or the
// app, or restarting) with unsaved text asks first: the page tells main.js whenever that changes.
const docsWins = new Map(); // webContents id -> { win, state, dirty }
function dirtyDocsWindows() { return [...docsWins.values()].filter((d) => d.dirty && !d.win.isDestroyed()); }
function confirmDocsDirty(action, only) {
  const list = only ? [only] : dirtyDocsWindows();
  if (!list.length) return true;
  const choice = dialog.showMessageBoxSync(only ? only.win : (win || undefined), boxText({
    type: 'warning', buttons: ['취소', action], defaultId: 0, cancelId: 0, title: 'MD 편집/조회',
    message: '저장하지 않은 내용이 있습니다.',
    detail: `${action}하면 MD 편집/조회 창의 저장하지 않은 내용을 버립니다.`,
  }));
  if (choice !== 1) return false;
  for (const d of list) d.dirty = false; // asked once: the windows closing next do not ask again
  return true;
}
function openDocsWindow(state) {
  const open = [...docsWins.values()].map((d) => d.win).filter((w) => !w.isDestroyed());
  let b = savedBounds('docsBounds') || { width: 1100, height: 760 };
  if (open.length) {
    // 30 px down and right of the last one; back to the display's top left once that would leave the screen.
    const f = open[open.length - 1].getNormalBounds();
    const a = screen.getDisplayMatching(f).workArea;
    b = { x: f.x + 30, y: f.y + 30, width: Math.min(f.width, a.width), height: Math.min(f.height, a.height) };
    if (b.x + b.width > a.x + a.width || b.y + b.height > a.y + a.height) { b.x = a.x; b.y = a.y; }
  }
  const w = new BrowserWindow({
    ...b, minWidth: 600, minHeight: 400, backgroundColor: '#1e1e1e', title: T('MD 편집/조회'),
    autoHideMenuBar: true, webPreferences: webPreferences(path.join(__dirname, 'preload.js')),
  });
  const id = w.webContents.id; // webContents is gone by 'closed'
  const entry = { win: w, state, dirty: state.file != null && state.text !== state.saved };
  docsWins.set(id, entry);
  w.setMenu(null);
  w.loadFile(path.join(__dirname, 'renderer', 'docs.html'));
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  const keep = () => { if (!w.isDestroyed() && !w.isMinimized()) saveUi({ docsBounds: w.getBounds() }); };
  w.on('resized', keep);
  w.on('moved', keep);
  w.on('close', (e) => { if (entry.dirty && !confirmDocsDirty('닫기', entry)) e.preventDefault(); });
  w.on('closed', () => docsWins.delete(id));
}
ipcMain.handle('wa:docs-detach', (_e, state) => {
  tmuxOnly();
  const s = state || {};
  const text = (v) => (v == null ? '' : String(v));
  const places = (Array.isArray(s.places) ? s.places : []).map((x) => [String(x[0]), String(x[1])]);
  openDocsWindow({ places, dir: s.dir == null ? null : String(s.dir), file: s.file == null ? null : String(s.file), mtime: Number(s.mtime) || 0, saved: text(s.saved), text: text(s.text) });
});
ipcMain.handle('wa:docs-window-init', (e) => {
  const d = docsWins.get(e.sender.id);
  if (!d) throw new Error('MD 편집/조회 창이 아닙니다');
  return d.state;
});
ipcMain.on('wa:docs-dirty', (e, dirty) => { const d = docsWins.get(e.sender.id); if (d) d.dirty = !!dirty; });

// Links in a markdown preview open in the default browser (http and https only).
// 도구 > 바로가기 (site deploy.json webLinks): a site page such as a groupware board in a window of its own.
// Its session (partition persist:web) keeps the page's login between runs, apart from the app's own pages;
// no preload, so the page reaches nothing of the app. One window per link; a second click brings it up.
// Pages the site opens itself (a post in a popup) open in the same session; non-web addresses are refused.
const webWins = new Map(); // url -> BrowserWindow
let webSessionSet = false;
ipcMain.handle('wa:web-links', async () => {
  await loadSite().catch(() => {}); // the work server's file may name other links than the build's
  return require('./lib/site').get().webLinks;
});
ipcMain.handle('wa:open-web', (_e, url) => {
  const link = require('./lib/site').get().webLinks.find((l) => l.url === String(url));
  if (!link) throw new Error('등록되지 않은 바로가기입니다');
  const open = webWins.get(link.url);
  if (open && !open.isDestroyed()) { if (open.isMinimized()) open.restore(); open.show(); open.focus(); return true; }
  const prefs = { partition: 'persist:web', contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false };
  const web = (u) => { try { return ['https:', 'http:'].includes(new URL(u).protocol); } catch { return false; } };
  const guard = (w, label) => {
    w.setMenu(null);
    w.webContents.on('will-navigate', (e, u) => { if (!web(u)) e.preventDefault(); });
    w.webContents.setWindowOpenHandler(({ url: u }) => (web(u)
      ? { action: 'allow', overrideBrowserWindowOptions: { width: 1100, height: 800, autoHideMenuBar: true, webPreferences: prefs } }
      : { action: 'deny' }));
    w.webContents.on('did-create-window', (child) => guard(child, label));
    w.on('page-title-updated', (e, title) => { e.preventDefault(); w.setTitle(title ? `${label} · ${title}` : label); });
    // F5 reloads, Alt+← / Alt+→ go back and forward (there is no address bar).
    w.webContents.on('before-input-event', (e, i) => {
      if (i.type !== 'keyDown') return;
      const nav = w.webContents.navigationHistory;
      if (i.key === 'F5') { e.preventDefault(); w.webContents.reload(); } else if (i.alt && i.key === 'ArrowLeft' && nav.canGoBack()) { e.preventDefault(); nav.goBack(); } else if (i.alt && i.key === 'ArrowRight' && nav.canGoForward()) { e.preventDefault(); nav.goForward(); }
    });
  };
  if (!webSessionSet) {
    // A session without handlers grants every permission: this one, of remote pages, gets only copying and full screen.
    const ses = session.fromPartition('persist:web');
    const allowed = (perm) => perm === 'clipboard-sanitized-write' || perm === 'fullscreen';
    ses.setPermissionRequestHandler((_wc, perm, cb) => cb(allowed(perm)));
    ses.setPermissionCheckHandler((_wc, perm) => allowed(perm));
    webSessionSet = true;
  }
  const w = new BrowserWindow({ width: 1200, height: 860, title: link.label, autoHideMenuBar: true, webPreferences: prefs });
  guard(w, link.label);
  webWins.set(link.url, w);
  w.on('closed', () => { if (webWins.get(link.url) === w) webWins.delete(link.url); });
  w.loadURL(link.url).catch((err) => log(`web link ${link.label}: ${err.message}`));
  return true;
});

ipcMain.handle('wa:open-external', (_e, url) => {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  shell.openExternal(u.toString());
  return true;
});

// Agent plan usage of the server account (lib/usage.js), over the control channel.
// --- 대화형: Claude/Codex per message in a project folder, over an ssh exec each (lib/agentchat.js) ----------

let agentRuns = null;
let agentRunsConn = null; // user@host:port the runs belong to
function agentChatRuns() {
  if (agentRuns) return agentRuns;
  const { AgentRuns } = require('./lib/agentchat');
  // A run takes the ssh options of the account at its start and keeps them, so it outlives a reconnect.
  agentRuns = new AgentRuns({ spawn: require('child_process').spawn, sshPath: sshPath(), launch: () => hub.launch(false) });
  agentRuns.on('events', (key, events) => send('wa:agentchat', key, events));
  agentRuns.on('end', (key, info) => { send('wa:agentchat-end', key, info); if (info.code !== 0 && !info.stopped) log(`agentchat ${key}: exit ${info.code}${info.started ? '' : ' (agent not started)'}${info.gone ? ' (conversation gone)' : ''}`); });
  return agentRuns;
}
// startHub, a new hub: runs go on when it is the same account on the same server (a settings save restarts
// the hub), they stop when that changed or no hub is left (setup again, a bad profile, the SSH-session mode).
function agentChatKeepRuns() {
  if (!agentRuns || !agentRuns.runs.size) return;
  if (hub && userMode() === 'tmux' && require('./lib/agentchat').connectionId(hub.profile) === agentRunsConn) return;
  agentRuns.stopAll();
}
const agentChatHub = () => { if (!hub) throw new Error('작업 서버에 연결되어 있지 않습니다'); return hub; };
function agentChatProject(h, key) {
  const project = (h.tree || []).find((p) => p.key === String(key));
  if (!project || !project.main) throw new Error('프로젝트 폴더가 없는 작업 공간은 대화형으로 쓸 수 없습니다');
  return project;
}

const agentCommandReads = new WeakMap();
ipcMain.handle('wa:agentchat-commands', async (e, key, agent) => {
  fromMain(e);
  tmuxOnly();
  const h = agentChatHub();
  const pr = agentChatProject(h, key);
  if (!agentCommandReads.has(h)) agentCommandReads.set(h, new Map());
  const reads = agentCommandReads.get(h);
  const id = JSON.stringify([pr.main, agent]);
  if (!reads.has(id)) {
    const read = require('./lib/agent-commands').readCommands(h.launch(false), pr.main, agent);
    reads.set(id, read.finally(() => reads.delete(id)));
  }
  const catalog = await reads.get(id);
  if (h !== hub) throw new Error('작업 서버 연결이 바뀌었습니다');
  return catalog;
});
async function skillMarketplaceRequest(e, change = null) {
  fromMain(e);
  tmuxOnly();
  const h = agentChatHub();
  const catalog = await require('./lib/skill-marketplace').request(h.launch(false), change);
  if (h !== hub) throw new Error('작업 서버 연결이 바뀌었습니다');
  return catalog;
}
ipcMain.handle('wa:skills-list', (e) => skillMarketplaceRequest(e));
ipcMain.handle('wa:skills-install', (e, id, agent, version) => skillMarketplaceRequest(e, { id, agent, version }));

// The conversations of the connected account (lib/agentchat.js readConv/writeConv), by project key.
const agentChatDir = () => path.join(app.getPath('userData'), 'agentchat');
ipcMain.handle('wa:agentchat-load', (_e, key) => {
  if (!hub) return null;
  const ac = require('./lib/agentchat');
  return ac.readConv(agentChatDir(), ac.connectionId(hub.profile), String(key));
});
ipcMain.handle('wa:agentchat-save', (_e, key, conv) => {
  const ac = require('./lib/agentchat');
  ac.writeConv(agentChatDir(), ac.connectionId(agentChatHub().profile), String(key), conv);
});
// key: the project (hub tree); the folder is the hub's, never the page's.
ipcMain.handle('wa:agentchat-send', (_e, key, agent, text, sessionId) => {
  tmuxOnly();
  const h = agentChatHub();
  const pr = agentChatProject(h, key);
  if (!require('./lib/agentchat').isAgent(String(agent))) throw new Error('unknown agent');
  const runs = agentChatRuns();
  const conn = require('./lib/agentchat').connectionId(h.profile);
  if (runs.runs.size && agentRunsConn !== conn) runs.stopAll(); // never two accounts' runs at once
  agentRunsConn = conn;
  runs.start(pr.key, pr.main, String(agent), sessionId ? String(sessionId) : null, String(text));
});
ipcMain.handle('wa:agentchat-stop', (_e, key) => !!agentRuns && agentRuns.stop(String(key)));
ipcMain.handle('wa:agentchat-running', () => (agentRuns ? agentRuns.running() : []));
// 설정 > 화면 방식: 'terminal' (tmux windows) or 'chat' (대화형), kept in the config's ui.
ipcMain.handle('wa:agent-view', (_e, v) => { saveConfigUi({ agentView: v === 'chat' ? 'chat' : 'terminal' }); return ((loadedCfg && loadedCfg.ui) || {}).agentView || 'terminal'; });

// AI Flow connects the app once through the browser. Only the main process can read the device bearer.
const aiFlowFile = () => path.join(app.getPath('userData'), 'ai-flow.json');
const canKeepAiFlowToken = () => safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== 'basic_text';
let aiFlowPairing = null;

function currentAiFlowConnection() {
  const saved = readJsonFile(aiFlowFile());
  if (!saved?.encrypted || !canKeepAiFlowToken() || !(Date.parse(saved.expiresAt) > Date.now())) {
    throw new Error('AI Flow를 다시 연결하세요');
  }
  let token;
  try { token = safeStorage.decryptString(Buffer.from(saved.encrypted, 'base64')); } catch { throw new Error('AI Flow를 다시 연결하세요'); }
  return { origin: require('./lib/ai-flow').originOf(saved.origin), token };
}

// Updates outside the company network come through AI Flow's relay (lib/update.js viaRelay) with this PC's AI Flow
// credential: the device link (ai-flow.json) when there is one, else the token of 회사 밖에서 시작 (ai-flow-signin.json,
// wa:outside-signin), which is removed once it has expired or the relay refused it. -> [{ origin, token, refused? }], in
// that order (the relay tries the next one when one is refused), empty when the PC has neither.
const aiFlowSigninFile = () => path.join(app.getPath('userData'), 'ai-flow-signin.json');
function dropAiFlowSignin(why) {
  try { fs.rmSync(aiFlowSigninFile(), { force: true }); } catch (err) { log(`ai-flow sign-in: not removed: ${err.message}`); return; }
  log(`ai-flow sign-in: removed (${why})`);
}
function updateRelay() {
  if (edition().edition !== 'internal') return [];
  const out = [];
  try { out.push(currentAiFlowConnection()); } catch { /* not linked, or the link expired */ }
  const saved = readJsonFile(aiFlowSigninFile());
  if (!saved?.encrypted || !canKeepAiFlowToken()) return out;
  if (!(Date.parse(saved.expiresAt) > Date.now())) { dropAiFlowSignin('expired'); return out; }
  try {
    const token = safeStorage.decryptString(Buffer.from(saved.encrypted, 'base64'));
    out.push({ origin: require('./lib/ai-flow').originOf(saved.origin), token, refused: () => dropAiFlowSignin('refused by AI Flow') });
  } catch { /* unreadable: as if none */ }
  return out;
}

// The phone links the work server to AI Flow on its own (lib/ai-flow-server.js); its approval starts from the address
// this PC uses, which a linked PC leaves in its server account once per run (the address only, never the token).
let aiFlowOriginShared = '';
function shareAiFlowOrigin(origin) {
  if (!hub || userMode() !== 'tmux' || require('./lib/remote').isLocal(hub.profile)) return;
  const key = `${require('./lib/remote').hostLabel(hub.profile)}\t${origin}`;
  if (aiFlowOriginShared === key) return;
  let script;
  try { script = require('./lib/ai-flow-server').originScript(origin); } catch { return; }
  aiFlowOriginShared = key;
  hub.control.run(script, 10000).catch((err) => { aiFlowOriginShared = ''; log(`ai-flow: address not left on the server: ${err.message}`); });
}
ipcMain.handle('wa:ai-flow-info', (e) => {
  fromMain(e);
  const saved = readJsonFile(aiFlowFile());
  // Not connected yet: the internal build's AI Flow address (edition.json aiFlowOrigin) fills the field.
  const kept = typeof saved?.origin === 'string' && !!saved.origin;
  const origin = kept ? saved.origin : (edition().aiFlowOrigin || '');
  try { currentAiFlowConnection(); } catch { return { origin, saved: kept, connected: false }; }
  shareAiFlowOrigin(origin);
  return { origin, saved: kept, connected: true };
});
ipcMain.handle('wa:ai-flow-connect', async (e, address) => {
  fromMain(e);
  tmuxOnly();
  if (!canKeepAiFlowToken()) throw new Error('이 PC에서는 AI Flow 연결을 안전하게 저장할 수 없습니다');
  const flow = require('./lib/ai-flow');
  const origin = flow.originOf(address);
  aiFlowPairing?.abort();
  const wait = new AbortController();
  aiFlowPairing = wait;
  try {
    // The code goes to the page too (설정 > AI Flow, 사용량's AI Flow card) for the person to compare with the browser.
    const open = (url, code) => {
      if (!e.sender.isDestroyed()) e.sender.send('wa:ai-flow-code', code);
      return shell.openExternal(url);
    };
    const { token, expiresAt } = await flow.pair(origin, { open, signal: wait.signal });
    if (wait.signal.aborted) throw new Error('AI Flow 연결을 취소했습니다');
    const encrypted = safeStorage.encryptString(token).toString('base64');
    fs.writeFileSync(aiFlowFile() + '.tmp', JSON.stringify({ origin, encrypted, expiresAt }), { mode: 0o600 });
    fs.renameSync(aiFlowFile() + '.tmp', aiFlowFile());
    shareAiFlowOrigin(origin);
    return { origin, connected: true };
  } catch (error) {
    if (wait.signal.aborted) throw new Error('AI Flow 연결을 취소했습니다');
    throw error;
  } finally {
    if (aiFlowPairing === wait) aiFlowPairing = null;
  }
});
ipcMain.handle('wa:ai-flow-cancel', (e) => { fromMain(e); aiFlowPairing?.abort(); });
ipcMain.handle('wa:ai-flow-models', (e) => {
  fromMain(e);
  tmuxOnly();
  return require('./lib/ai-flow').models(currentAiFlowConnection());
});
// The address of the PC's link, else (not linked yet) the internal build's: 신청하러 가기 before the first link.
const aiFlowPageOrigin = () => require('./lib/ai-flow').originOf(readJsonFile(aiFlowFile())?.origin || edition().aiFlowOrigin);
ipcMain.handle('wa:ai-flow-manage', (e) => {
  fromMain(e);
  return shell.openExternal(new URL('/me/code-agents', aiFlowPageOrigin()).href);
});
ipcMain.handle('wa:ai-flow-monthly-usage', (e) => {
  fromMain(e);
  tmuxOnly();
  if (!readJsonFile(aiFlowFile())?.encrypted) return null;
  return require('./lib/ai-flow').monthlyUsage(currentAiFlowConnection());
});
ipcMain.handle('wa:ai-flow-usage', (e) => {
  fromMain(e);
  return shell.openExternal(new URL('/me/code-agents#usage', aiFlowPageOrigin()).href);
});
ipcMain.handle('wa:ai-flow-start', async (e, key, kind, dir, term, model, modelName) => {
  fromMain(e);
  tmuxOnly();
  const h = agentChatHub();
  const terminal = tmuxTerm(term);
  const connection = currentAiFlowConnection();
  const flow = require('./lib/ai-flow');
  const { token } = await flow.session(connection, kind, model);
  if (h !== hub) throw new Error('작업 서버 연결이 바뀌었습니다');
  return h.startAiFlowAgent(String(key), kind, dir ? String(dir) : undefined, terminal, connection, token, model, modelName);
});
// 사용량's AI Flow card click on a window at a plain shell: that tool and model start in its active pane.
ipcMain.handle('wa:ai-flow-run-here', async (e, session, window, kind, model, modelName) => {
  fromMain(e);
  tmuxOnly();
  const h = agentChatHub();
  const connection = currentAiFlowConnection();
  const flow = require('./lib/ai-flow');
  const { token } = await flow.session(connection, kind, model);
  if (h !== hub) throw new Error('작업 서버 연결이 바뀌었습니다');
  const r = await h.runAiFlowHere(String(session), Number(window), connection, token, kind, model, modelName);
  if (r.ok) log(`ai-flow: ${kind} started in ${session}:${window} from its card`);
  return r;
});
ipcMain.handle('wa:ai-flow-switch-model', async (e, term, pane, kind, model, modelName, effort) => {
  fromMain(e);
  tmuxOnly();
  if (e.senderFrame !== win.webContents.mainFrame) throw new Error('invalid sender');
  const h = agentChatHub();
  const terminal = tmuxTerm(term);
  const source = await h.aiFlowModelSource(terminal, pane, kind);
  const connection = currentAiFlowConnection();
  const flow = require('./lib/ai-flow');
  const { token } = await flow.session(connection, kind, model);
  if (h !== hub) throw new Error('작업 서버 연결이 바뀌었습니다');
  return h.openAiFlowWindow(terminal, connection, token, { session: source.session, source, kind, model, modelName, effort });
});

// --- servers and agents (lib/registry.js), usage per agent, btop per server -----------------------

const regFile = () => path.join(app.getPath('userData'), 'registry.json');
const registry = () => require('./lib/registry').resolve(readJsonFile(regFile()), hub.profile);
const serverOf = (id) => registry().servers.find((s) => s.id === id) || registry().servers[0];

// One short command on a registered server (BatchMode; the script goes through stdin).
// The main server of a local profile is the work-all WSL distro: through the hub's wsl.exe line (lib/registry.js).
function runOn(srv, script, timeoutMs = 20000) {
  const R = require('./lib/registry');
  let L;
  try { L = R.serverLaunch(srv, hub && hub.profile, { sshPath: sshPath(), localLaunch: () => hub.launch(false) }); } catch (err) { return Promise.reject(err); }
  return R.runVia(L, script, timeoutMs);
}

// hidden: ids of the agents this server account has no folder for (still listed in 설정, marked there).
// unset: default agents with no card after a successful usage read of this account (before one only the shared
// login's ~/.claude-shared), which 설정 and the + form do not list. A default the page sends back unchanged (implicit) is not stored either way.
// The stored registry as each editor got it (rev -> that copy): a save from an editor opened before an account sync
// changed the file is merged with the file from that copy, so another PC's servers and agents are not dropped.
const registryRevs = new Map();
ipcMain.handle('wa:registry-get', () => {
  const reg = registry();
  const shown = new Set(shownAgents(reg).map((a) => a.id));
  const rev = require('crypto').randomBytes(8).toString('hex');
  registryRevs.set(rev, readJsonFile(regFile()) || {});
  while (registryRevs.size > 20) registryRevs.delete(registryRevs.keys().next().value);
  return { ...reg, rev, hidden: reg.agents.filter((a) => !shown.has(a.id)).map((a) => a.id),
    // The shared login's default (a folder only the server makes) is unset until its card shows, read or not.
    unset: reg.agents.filter((a) => a.implicit && !usageShown.has(a.id) && (usageRead || a.dir)).map((a) => a.id) };
});

// The registry file (lib/registry.js toStore: the user's lists and the defaults they deleted).
function writeRegistry(data) {
  // m: when each server and agent last changed on this PC (account sync: the later change wins, lib/accountsync.js).
  const A = require('./lib/accountsync');
  const prev = readJsonFile(regFile()) || {};
  const now = Date.now();
  data = { ...data, servers: A.stamp(prev.servers, data.servers, now, ['identityFile']), agents: A.stamp(prev.agents, data.agents, now) };
  fs.writeFileSync(regFile() + '.tmp', JSON.stringify(data, null, 2));
  fs.renameSync(regFile() + '.tmp', regFile());
  accountSaved();
}
// input.removed: ids the page deleted; of those only the defaults are remembered (removedDefaults).
ipcMain.handle('wa:registry-save', (_e, input) => {
  const R = require('./lib/registry');
  const valid = R.validate(input);
  const before = new Set(registry().agents.map((a) => a.id));
  for (const ag of valid.agents) if (!before.has(ag.id)) addedAgents.add(ag.id);
  const cur = readJsonFile(regFile()) || {};
  let store = R.toStore(cur, valid, input && input.removed);
  const base = input && registryRevs.get(String(input.rev || ''));
  if (base && JSON.stringify(base) !== JSON.stringify(cur)) {
    const A = require('./lib/accountsync');
    const now = Date.now();
    const page = { ...store, servers: A.stamp(base.servers, store.servers, now, ['identityFile']), agents: A.stamp(base.agents, store.agents, now) };
    store = A.mergeObject(base, page, cur, { servers: A.mergeList, agents: A.mergeList, removedDefaults: A.mergeSet });
    log('registry: merged with a change from another PC');
  }
  writeRegistry(store);
  log(`registry: ${(store.servers || []).length} server(s), ${(store.agents || []).length} agent(s)`);
  syncBtopServers();
  const r = registry();
  send('wa:registry', { ...r, visibleAgents: shownAgents(r) });
  sendBtop('wa:registry', { ...r, servers: btopChoices() });
  return r;
});

// 모니터 on the phone (lib/btopservers.js): the registered servers go to the work server, which the phone talks to.
// Only names, addresses, ports and accounts; whether its monitor key is on a server stays while those are the same.
let btopSync = Promise.resolve();
let btopSynced = null; // the hub whose connection sent it
// Edits run one after another: change(list) -> the list to keep, from the registry and what the work server has.
function editBtopServers(h, change = (list) => list) {
  const B = require('./lib/btopservers');
  const run = btopSync.catch(() => {}).then(async () => {
    const before = B.parse((await h.control.run(B.readScript(), 15000)).out);
    const next = change(B.fromRegistry(registry().servers, before));
    if (B.sameList(before, next)) return next;
    if (!/WA_OK/.test((await h.control.run(B.writeScript(next), 15000)).out)) throw new Error('작업 서버에 서버 목록을 쓰지 못했습니다');
    log(`btop servers: ${next.length} on the work server`);
    return next;
  });
  btopSync = run;
  return run;
}
const monitorHub = (h = hub) => !!h && !isLocalHub(h) && userMode() === 'tmux';
function syncBtopServers(h = hub) {
  if (!monitorHub(h)) return;
  editBtopServers(h).catch((err) => {
    log(`btop servers: ${err.message}`);
    if (btopSynced === h) btopSynced = null; // the next status of this connection tries again
  });
}

// --- account data on the work server (lib/accountsync.js) ---------------------------------------------------
// Notes, to-do lists, registered servers and agents, saved sessions and the everyday settings go with the work
// server account (~/.work-all/account), so every PC on that account shows the same. This PC's files stay its copy
// (used while the server cannot be reached; edits made meanwhile go up at the next sync). A sync runs at each
// connection, every 30 s while connected, and shortly after a save. Local mode and the SSH-session mode have no
// work server account: their files stay on this PC only.
const ACCOUNT_POLL_MS = 30000;
const accountStateFile = () => path.join(app.getPath('userData'), 'account-sync.json');
let accountSync = null; // { hub, sync: AccountSync }
let accountTimer = null;
let accountSoon = null;

// The shared settings, from config.json and language.json; null before the config is loaded.
function accountSettings() {
  if (!hub || !loadedCfg) return null;
  const p = hub.profile;
  const ui = loadedCfg.ui || {};
  let lang;
  try { lang = require('./lib/lang').normPref(JSON.parse(fs.readFileSync(langFile(), 'utf8')).lang) || undefined; } catch { /* none chosen */ }
  return clone({ fontSize: ui.fontSize, termTheme: ui.termTheme, autoCompact: ui.autoCompact, memGuard: ui.memGuard, mrAlerts: ui.mrAlerts,
    notify: p.notify ? p.notify.enabled : undefined, tabBtop: p.tabs ? p.tabs.btop : undefined, btopAtStart: p.btopAtStart, lang });
}

// Settings another PC of the account chose: into config.json and, in place, the running app (as wa:settings-quick
// does); the language from the next start (as 설정 does).
function applyAccountSettings(v) {
  if (!hub || !loadedCfg || !v || typeof v !== 'object') return;
  const cur = hub.profile;
  const profiles = clone(loadedCfg.profiles || [cur]);
  let p = profiles.find((x) => x && x.name === cur.name);
  if (!p) { p = clone(cur); profiles.push(p); }
  const apply = (q) => {
    if (v.tabBtop !== undefined) q.tabs = { ...q.tabs, btop: !!v.tabBtop };
    if (v.btopAtStart !== undefined) q.btopAtStart = !!v.btopAtStart;
    if (v.notify !== undefined) q.notify = { ...q.notify, enabled: !!v.notify };
  };
  apply(p);
  const prevUi = loadedCfg.ui || {};
  const ui = { ...prevUi };
  if (v.fontSize !== undefined) ui.fontSize = Math.min(24, Math.max(10, Number(v.fontSize) || 14));
  if (v.termTheme !== undefined) ui.termTheme = String(v.termTheme || '').slice(0, 60) || undefined;
  if (v.autoCompact !== undefined) ui.autoCompact = require('./lib/compact').normalizeSettings(v.autoCompact);
  if (v.memGuard !== undefined) ui.memGuard = require('./lib/memguard').normalizeSettings(v.memGuard);
  if (v.mrAlerts !== undefined) ui.mrAlerts = !!v.mrAlerts;
  const mrBefore = mrAlertsOn();
  require('./lib/config').saveOwn(ownConfigPath(), profiles, loadedCfg.defaultProfile || p.name, { autoUpdate: loadedCfg.autoUpdate !== false, ui });
  apply(cur);
  loadedCfg = { ...loadedCfg, profiles, ui };
  hub.autoCompact = require('./lib/compact').normalizeSettings(ui.autoCompact);
  if (ui.termTheme !== prevUi.termTheme) sendBtop('wa:theme', ui.termTheme);
  if (mrBefore !== mrAlertsOn()) mrStart().catch((err) => log(`mr watch: ${err.message}`)).finally(() => send('wa:mr', mrState()));
  const lang = require('./lib/lang').normPref(v.lang);
  if (lang && lang !== language().pref) { try { fs.writeFileSync(langFile(), JSON.stringify({ lang })); } catch (err) { log(`language.json not written: ${err.message}`); } }
  send('wa:account-settings', { ui, tools: enabledTools() });
}

// What a sync changed on this PC goes to the screens that show it.
function accountChanged(names) {
  if (names.includes('registry.json')) {
    const r = registry();
    send('wa:registry', { ...r, visibleAgents: shownAgents(r) });
    sendBtop('wa:registry', { ...r, servers: btopChoices() });
  }
  if (names.includes('sessions.json')) {
    try { send('wa:sessions', publicSessions()); } catch (err) { log(`sessions: ${err.message}`); }
    if (hub && btops.size) sendBtop('wa:registry', { servers: btopChoices() });
  }
  // settings.json: applied once the sync is done (syncAccount), from accountSettingsPending.
  send('wa:account-changed', names.filter((n) => n.startsWith('notes/') || n.startsWith('todos/')));
}

// settings.json's side of this PC: read builds it from config.json; write keeps the server's values until the sync
// ends (a second pass of the same sync must read them, not the config they have not reached yet).
let accountSettingsPending = null;
let accountSettingsReadAt = null; // this PC's settings when the sync first read them
const accountSettingsDoc = {
  read: () => {
    if (accountSettingsPending !== null) return accountSettingsPending;
    const v = accountSettings();
    if (accountSettingsReadAt === null) accountSettingsReadAt = v;
    return v;
  },
  write: (v) => { accountSettingsPending = v; },
};

// The server's settings a sync took (also when it ended in an error after taking them: their base is recorded).
// A setting changed on this PC while the sync ran keeps this PC's value and goes up with the next sync.
function applyPendingSettings(h) {
  const v = accountSettingsPending;
  const at = accountSettingsReadAt;
  accountSettingsPending = null;
  accountSettingsReadAt = null;
  if (v === null || !hub || accountKey(hub.profile) !== accountKey(h.profile)) return;
  const A = require('./lib/accountsync');
  const cur = accountSettings();
  applyAccountSettings(at ? A.mergeObject(at, cur, v) : v);
  if (at && JSON.stringify(at) !== JSON.stringify(cur)) accountSaved();
}

// The account a sync is for: the work server account, with its port (two sshd on one host are two accounts).
const accountKey = (p) => `${require('./lib/remote').accountOf(p)}:${Number((p.ssh || {}).port) || 22}`;

function accountSyncFor(h) {
  if (accountSync && accountSync.hub === h) return accountSync.sync; // once() is called through syncAccount's chain
  const A = require('./lib/accountsync');
  const D = require('./lib/accountdocs');
  const docs = D.accountDocs(app.getPath('userData'), { settings: accountSettingsDoc });
  const sync = new A.AccountSync({
    run: (script, ms) => h.control.run(script, ms),
    account: accountKey(h.profile),
    alive: () => hub === h,
    pc: os.hostname(),
    log,
    docs: { ...docs, changed: accountChanged },
    state: {
      load: () => readJsonFile(accountStateFile()),
      save: (v) => {
        fs.writeFileSync(accountStateFile() + '.tmp', JSON.stringify(v));
        fs.renameSync(accountStateFile() + '.tmp', accountStateFile());
      },
    },
  });
  accountSync = { hub: h, sync };
  return sync;
}

// One sync of the connected account at a time, across connections too (a reconnect makes a new AccountSync); calls
// while one waits share it. Then the phone monitor's server list from the merged registry: after a failed sync only
// when this PC has servers of its own, so a PC with none never empties the list.
let accountChain = Promise.resolve();
let accountQueued = null; // { h, run }
function syncAccount(h = hub) {
  if (!monitorHub(h)) return Promise.resolve();
  if (accountQueued && accountQueued.h === h) return accountQueued.run;
  const run = accountChain.catch(() => {}).then(async () => {
    if (accountQueued && accountQueued.run === run) accountQueued = null;
    if (hub !== h || !monitorHub(h)) return;
    let ok = false;
    accountSettingsPending = null;
    accountSettingsReadAt = null;
    try {
      await accountSyncFor(h).once();
      ok = true;
    } catch (err) {
      log(`account sync: ${err.message}`);
    } finally {
      applyPendingSettings(h);
    }
    if (hub !== h) return;
    const own = ((readJsonFile(regFile()) || {}).servers || []).length > 0;
    if (ok || own) syncBtopServers(h);
  });
  accountQueued = { h, run };
  accountChain = run;
  return run;
}

// After a save on this PC: a sync in a moment (several saves in a row make one).
function accountSaved() {
  if (!monitorHub()) return;
  clearTimeout(accountSoon);
  accountSoon = setTimeout(() => { accountSoon = null; syncAccount(); }, 1500);
}

function startAccountPoll(h) {
  clearInterval(accountTimer);
  accountTimer = setInterval(() => {
    if (hub !== h) { clearInterval(accountTimer); accountTimer = null; return; }
    if (last.status && last.status.ok) syncAccount(h);
  }, ACCOUNT_POLL_MS);
}

// 폰 모니터 키 등록: the work server's monitor key goes on that server (over the PC's own ssh to it, btop only), then
// the work server tries it. -> { ok, detail }
ipcMain.handle('wa:monitor-key', async (_e, serverId) => {
  const B = require('./lib/btopservers');
  const h = hub;
  if (!monitorHub(h)) throw new Error('작업 서버에 연결된 뒤에 할 수 있습니다');
  const srv = registry().servers.find((s) => s.id === String(serverId) && !s.builtIn);
  if (!srv) throw new Error('저장된 서버가 아닙니다. 주소와 계정을 넣은 뒤 다시 눌러 주세요');
  const pub = B.parsePub((await h.control.run(B.keyScript(), 30000)).out);
  if (!/WA_OK/.test(await runOn(srv, B.installScript(pub), 20000))) throw new Error(`${srv.name}에 키를 넣지 못했습니다`);
  // On an ssh of its own: the try can take up to 20 s, longer than the control channel's polls may wait.
  const reach = B.parseReach(await runOn(registry().servers.find((s) => s.builtIn), B.reachScript(srv), 40000));
  await editBtopServers(h, (list) => list.map((x) => (x.id === srv.id && B.sameTarget(x, srv) ? { ...x, key: reach.ok } : x)));
  log(`monitor key: ${srv.name} ${reach.ok ? 'reached' : 'not reached'}`);
  return reach;
});

ipcMain.handle('wa:server-test', (_e, srv) => {
  const reg = require('./lib/registry');
  const s = reg.validate({ servers: [{ ...srv, id: srv.id && srv.id !== 'main' ? srv.id : 'test' }] }).servers[0];
  return require('./lib/setup').testConnection(sshPath(), reg.serverProfile(s));
});

// Usage of every registered agent: one read per server account (all its config folders at once).
// The files need no model call and no tokens; the main server reads them over the control channel. withAuth also
// asks the services for fresh numbers and reset coupons of every agent (lib/limits.js, on the server: no model
// call, the tokens stay there) and reads
// the logins (claude auth status, codex login status: they spawn the tools, so the page asks for them on
// the first read, on ↻ and every 10 minutes); an agent without a login read yet gets one anyway. The logins
// take seconds each, so they go over an ssh of their own (the main server's is the profile's account):
// the control channel serves clicks and the tree poll meanwhile. An agent whose folder name is not valid
// (a hand-edited registry.json) gets an error on its own card.
const authCache = new Map(); // 'server\tkind\tdir' -> usage.parseAuth entry
// Fresh reads of the services (lib/limits.js, with the logins: first read, ↻, every 10 minutes): numbers that
// win over older file ones, and the reset coupons. 'server\tkind\tdir' -> limits.parseRead entry
const liveCache = new Map();
const lastClaim = new Map(); // same keys -> Date.now() when a coupon of that agent was last asked to be used

// One fresh read's output into liveCache (lib/limits.js storeLive: a read started before a newer one or before
// the agent's last coupon use is dropped); a Codex folder whose auth.json changed meanwhile is logged.
function storeLive(server, out, started) {
  const limits = require('./lib/limits');
  const entries = limits.parseRead(out);
  for (const [k, v] of Object.entries(entries)) {
    if (v.authChanged) log(`usage: ~/${k.split('\t')[1]} auth.json changed during the fresh read (codex refreshed its login)`);
  }
  return limits.storeLive(liveCache, lastClaim, server, entries, started);
}
// The main account's ~/.claude*/ and ~/.codex*/ folder names from the last usage read of this connection; null
// before it. A second account registered on this PC under another server account is hidden where its folder is
// missing (lib/usage.js visibleAgents).
let mainFolders = null;
const addedAgents = new Set(); // ids saved in this run: shown until a read finds their folder
const shownAgents = (reg) => require('./lib/usage').visibleAgents(reg.agents, mainFolders, addedAgents);
let usageShown = new Set(); // ids of the agents with a card after the last usage read (default ones only once set up)
let usageRead = false; // a usage read of this account's main server succeeded (unset in wa:registry-get waits for it)
// Default agents once seen logged in on this PC, per server account (agents-seen.json): an expired login keeps
// its card with 재인증 instead of vanishing (lib/usage.js cardShown).
const seenFile = () => path.join(app.getPath('userData'), 'agents-seen.json');
const seenKey = () => (hub ? require('./lib/remote').accountOf(hub.profile) : '');
function seenAgents() { const all = readJsonFile(seenFile()) || {}; return new Set(Array.isArray(all[seenKey()]) ? all[seenKey()] : []); }
function markSeen(ids) {
  const had = seenAgents();
  if (!ids.length || ids.every((id) => had.has(id))) return;
  const all = readJsonFile(seenFile()) || {};
  all[seenKey()] = [...new Set([...had, ...ids])];
  try { fs.writeFileSync(seenFile(), JSON.stringify(all, null, 2)); } catch (err) { log(`usage: agents-seen.json not written: ${err.message}`); }
}
// Folders of the main account whose settings.json lacked statusLine or tui, or whose rules file (CLAUDE.md,
// Codex AGENTS.md) lacked the "## Documents" section, repaired once per app run with the server's
// install-notify-hook.sh (lib/usage.js repairTargets): 'user@host\tkind\tfolder' -> { keys, lineAt, at, cleared }
// (repairNote). Kept through a failure too, so nothing is retried in this run.
const repairs = new Map();
const oldHookLogged = new Set(); // 'user@host\t' (+ 'rules') of accounts whose installer was too old, logged once

// Runs the installer for the folders the read found lacking (one control-channel call, only when there are
// any). -> the 'kind\tfolder' keys repaired by this call (their cards show the note at once).
async function repairFolders(parsed, agents) {
  const usage = require('./lib/usage');
  const acct = `${require('./lib/remote').accountOf(hub.profile)}\t`;
  const doneOf = (kind) => new Set([...repairs.keys()].filter((k) => k.startsWith(`${acct}${kind}\t`)).map((k) => k.slice(acct.length + kind.length + 1)));
  const targets = { claude: usage.repairTargets(parsed, agents, doneOf('claude'), 'claude'), codex: usage.repairTargets(parsed, agents, doneOf('codex'), 'codex') };
  const fresh = new Set();
  if (!parsed.hook && parsed.hookOld && !oldHookLogged.has(acct)) {
    const would = usage.repairTargets({ ...parsed, hook: parsed.hookOld }, agents, doneOf('claude'));
    if (would.length) {
      oldHookLogged.add(acct);
      log(`usage: ${would.map((n) => '~/' + n).join(', ')} lack statusLine/tui, but ${parsed.hookOld} is older than ${usage.HOOK_MODE}: not repaired`);
    }
  }
  if (parsed.rulesOld.length && !oldHookLogged.has(acct + 'rules')) {
    oldHookLogged.add(acct + 'rules');
    log(`usage: ${parsed.rulesOld.map((k) => '~/' + k.split('\t')[1]).join(', ')} lack the ${usage.RULES_HEADING} rules, but the installer is older than ${usage.RULES_MODE}: not added`);
  }
  if (!targets.claude.length && !targets.codex.length) return fresh;
  for (const kind of ['claude', 'codex']) {
    for (const name of targets[kind]) {
      const line = kind === 'claude' ? parsed.claudeLines[name] : null;
      // at: the server's time of this read; an agent of the folder started after it has the repaired settings.
      repairs.set(`${acct}${kind}\t${name}`, { keys: [], lineAt: line ? line.at ?? null : null, at: parsed.now ?? null, cleared: false });
    }
  }
  const all = [...targets.claude, ...targets.codex].map((n) => '~/' + n).join(', ');
  let out;
  try {
    const script = usage.repairScript(targets.claude, parsed.hook, { rules: parsed.hookRules, codex: targets.codex, share: parsed.hookShare });
    out = (await hub.control.run(script, 20000 + (targets.claude.length + targets.codex.length) * 10000)).out;
  } catch (err) {
    log(`usage: settings repair of ${all} not run: ${err.message}`);
    return fresh;
  }
  for (const kind of ['claude', 'codex']) {
    const res = usage.parseRepair(out, kind);
    const missing = kind === 'claude' ? parsed.claudeMissing : parsed.codexMissing;
    for (const name of targets[kind]) {
      const keys = usage.repairedKeys(missing[name], res[name]);
      repairs.get(`${acct}${kind}\t${name}`).keys = keys;
      log(`usage: ~/${name} lacked ${missing[name].join(', ')}: installer ${res[name] ? `exit ${res[name].code}` : 'gave no result'}, ` +
        (keys.length ? `set ${keys.join(', ')}` : 'nothing set'));
      if (keys.length) fresh.add(`${kind}\t${name}`);
    }
  }
  return fresh;
}

// The 사용량 cards: the page's read (withAuth: logins and the services asked again too) and the phone's (lib/phone.js
// usageView), which takes the last read while it is under a minute old.
let usageLast = null; // { at, r }: the last read's result
async function readUsage(withAuth) {
  tmuxOnly();
  const usage = require('./lib/usage');
  const limits = require('./lib/limits');
  const remote = require('./lib/remote');
  const reg = registry();
  const folder = (ag) => ag.dir || remote.DEFAULT_DIRS[ag.kind];
  const authKey = (ag) => `${ag.server}\t${ag.kind}\t${folder(ag)}`;
  const badDir = (ag) => !remote.isConfigDir(folder(ag) || '');
  const byServer = new Map();
  const freshKeys = new Set(); // liveCache keys this call's fresh reads stored
  for (const ag of reg.agents) {
    if (byServer.has(ag.server)) continue;
    const srv = serverOf(ag.server);
    const files = (srv.id === 'main' ? hub.control.run(usage.SCRIPT, 20000).then((r) => r.out) : runOn(srv, usage.SCRIPT))
      .then((out) => ({ parsed: usage.parse(out) }), (err) => ({ error: err.message }));
    const mine = reg.agents.filter((a) => a.server === ag.server && !badDir(a) && (withAuth || !authCache.has(authKey(a))));
    const items = [...new Map(mine.map((a) => [authKey(a), { kind: a.kind, dir: folder(a) }])).values()];
    const logins = items.length
      ? runOn(srv, usage.authScript(items), 10000 + items.length * (usage.AUTH_TIMEOUT_S + 1) * 1000)
        .then((out) => { for (const [k, v] of Object.entries(usage.parseAuth(out))) authCache.set(`${ag.server}\t${k}`, v); }, (err) => log(`usage: logins on ${srv.name} not read: ${err.message}`))
      : null;
    // Every agent of the server, running or not, asked of the service over an ssh of its own (seconds each).
    const all = [...new Map(reg.agents.filter((a) => a.server === ag.server && !badDir(a)).map((a) => [authKey(a), { kind: a.kind, dir: folder(a) }])).values()];
    const started = Date.now();
    const live = withAuth && all.length
      ? runOn(srv, limits.readScript(all), limits.READ_TIMEOUT_MS)
        .then((out) => { for (const k of storeLive(ag.server, out, started)) freshKeys.add(k); }, (err) => log(`usage: fresh read on ${srv.name} failed: ${err.message}`))
      : null;
    byServer.set(ag.server, Promise.all([files, logins, live]).then(([f]) => f));
  }
  const main = byServer.has('main') ? await byServer.get('main') : null;
  if (main && main.parsed && main.parsed.folders) {
    mainFolders = main.parsed.folders;
    for (const ag of reg.agents) if (addedAgents.has(ag.id) && mainFolders.includes(ag.dir)) addedAgents.delete(ag.id);
  }
  let fresh = new Set();
  if (main && main.parsed) {
    try { fresh = await repairFolders(main.parsed, reg.agents); } catch (err) { log(`usage: settings repair failed: ${err.message}`); }
  }
  const acct = hub ? `${require('./lib/remote').accountOf(hub.profile)}\t` : '';
  const agents = shownAgents(reg);
  const results = [];
  for (const ag of agents) {
    const r = await byServer.get(ag.server);
    const res = { agent: ag, server: serverOf(ag.server).name, error: r.error || null, data: null, status: null, note: null, coupons: null, limited: null };
    const lv = badDir(ag) ? null : liveCache.get(authKey(ag)) || null;
    // limited { resetsAt }: a shared login the service refuses now (lib/limits.js sharedData).
    if (lv) { res.coupons = lv.coupons; res.note = limits.liveNote(lv, ag.kind); res.limited = lv.limited || null; }
    if (badDir(ag)) res.error = `설정 폴더 이름이 올바르지 않습니다 (${ag.dir})`;
    else if (!r.parsed && lv && lv.data && freshKeys.has(authKey(ag))) res.error = null; // the files were not read, the service was now
    else if (r.parsed) {
      try {
        res.data = usage.forAgent(r.parsed, ag.kind, ag.dir);
        res.status = usage.statusFor(r.parsed, ag.kind, ag.dir, authCache.get(authKey(ag)));
        if (ag.server === 'main') {
          const key = `${ag.kind}\t${folder(ag)}`;
          const rep = repairs.get(acct + key);
          const n = usage.repairNote(rep, r.parsed, folder(ag), fresh.has(key), ag.kind);
          if (rep && n.cleared) rep.cleared = true;
          res.note = n.note || res.note;
        }
      } catch (err) { res.error = err.message; }
    }
    if (!res.error) res.data = limits.pickData(res.data, lv);
    results.push(res);
  }
  // A default agent the user never set up gets no card (lib/usage.js cardShown); the page offers AI 연결하기.
  markSeen(results.filter((x) => x.agent.implicit && x.status && x.status.login && x.status.login.state === 'ok').map((x) => x.agent.id));
  const seen = seenAgents();
  // The shared login's card is not kept once its login is gone: the server took it back (--remove).
  for (const x of results) x.seen = !!x.agent.implicit && !x.agent.dir && seen.has(x.agent.id);
  const shown = results.filter((x) => usage.cardShown(x.agent, x, usageShown.has(x.agent.id), x.seen));
  usageShown = new Set(shown.map((x) => x.agent.id));
  if (main && main.parsed) usageRead = true;
  const out = { agents: shown.map((x) => x.agent), servers: reg.servers.map((s) => ({ id: s.id, name: s.name })), results: shown };
  usageLast = { at: Date.now(), r: out };
  return out;
}
ipcMain.handle('wa:usage', (_e, withAuth) => readUsage(withAuth));

// Uses one limit-reset coupon of a registered agent (the card's 초기화 쿠폰, after the user agreed) and answers at
// once; that agent is then read fresh again in the background and wa:usage-changed tells the page to show it.
// Until then its card has no coupons (a stale list would offer the used one again). couponId: a Claude grant id,
// a Codex credit id, or null (Codex without details: the service picks the next). Not retried: the request id
// guards one attempt only.
ipcMain.handle('wa:usage-claim', async (_e, agentId, couponId) => {
  tmuxOnly();
  const limits = require('./lib/limits');
  const remote = require('./lib/remote');
  const ag = registry().agents.find((a) => a.id === agentId);
  if (!ag) throw new Error('등록되지 않은 계정입니다');
  const folder = ag.dir || remote.DEFAULT_DIRS[ag.kind];
  const srv = serverOf(ag.server);
  const script = limits.claimScript(ag.kind, folder, couponId == null ? null : String(couponId), require('crypto').randomUUID());
  const key = `${ag.server}\t${ag.kind}\t${folder}`;
  lastClaim.set(key, Date.now());
  const had = liveCache.get(key);
  if (had) liveCache.set(key, { ...had, coupons: null });
  log(`usage: reset coupon of ${ag.kind} ~/${folder} on ${srv.name} asked`);
  let r;
  try {
    r = limits.parseClaim(await runOn(srv, script, limits.CLAIM_TIMEOUT_MS), ag.kind);
  } catch (err) {
    log(`usage: reset coupon of ${ag.kind} ~/${folder}: no answer (${err.message})`);
    r = limits.parseClaim('', ag.kind);
  }
  log(`usage: reset coupon of ${ag.kind} ~/${folder}: ${r.result}`);
  if (r.authChanged) log(`usage: ~/${folder} auth.json changed while the coupon was used (codex refreshed its login)`);
  const started = Date.now();
  runOn(srv, limits.readScript([{ kind: ag.kind, dir: folder }]), limits.READ_TIMEOUT_MS)
    .then((out) => storeLive(ag.server, out, started), (err) => log(`usage: fresh read after the coupon failed: ${err.message}`))
    .then(() => send('wa:usage-changed'));
  return r;
});

// 도구 > 사용량 현황: Claude and Codex tokens per AI login from the root timer's /var/lib/wa-usage: usage.json
// (shared logins) and users/<this account>.json (its personal logins) (lib/teamusage.js). The files are read
// again on a refresh or after 30 s; a period or AI change reuses them.
let teamUsage = null; // { hub, at, parsed }
ipcMain.handle('wa:team-usage', async (_e, period, fresh, ai, group) => {
  tmuxOnly();
  notLocal(); // local mode: team-usage
  if (!hub) throw new Error('작업 서버에 연결하는 중입니다');
  const t = require('./lib/teamusage');
  if (fresh || !teamUsage || teamUsage.hub !== hub || Date.now() - teamUsage.at > 30000) {
    const r = await hub.control.run(t.SCRIPT, 30000);
    teamUsage = { hub, at: Date.now(), parsed: t.parse(r.out) };
  }
  const { installed, outdated, data, mine } = teamUsage.parsed;
  if (!installed) return { installed: false };
  if (outdated) return { installed: true, outdated: true };
  const p = t.PERIODS[period] ? String(period) : 'today';
  const a = t.AIS[ai] ? String(ai) : 'claude';
  const g = Object.hasOwn(t.GROUPS, group) ? String(group) : 'login';
  return { installed: true, generatedAt: t.generatedAt(data), mine, summary: t.summarize(data, a, p, Date.now(), g) };
});

// 도구 > 접속·명령 기록 (wa-admin members): logins and commands of the accounts server/wa-audit records, read from
// /var/lib/wa-audit (root:wa-admin 2750, files 0640) by lib/audit.js's fixed reader. The entry shows when this
// account is in wa-admin, in this login ('session') or only in /etc/group ('member': readable after a new
// login, the page says so); the server's file permissions decide what is read either way.
let auditAccess = null; // { hub, group }
ipcMain.handle('wa:audit-access', async () => {
  tmuxOnly();
  notLocal(); // local mode: audit-log
  if (!hub) throw new Error('작업 서버에 연결하는 중입니다');
  if (!auditAccess || auditAccess.hub !== hub) {
    const a = require('./lib/audit');
    const group = a.parseAccess((await hub.control.run(a.ACCESS_SCRIPT)).out);
    if (!group) throw new Error('권한을 확인하지 못했습니다');
    auditAccess = { hub, group };
  }
  return { group: auditAccess.group };
});
ipcMain.handle('wa:audit-status', async () => {
  tmuxOnly();
  notLocal(); // local mode: audit-log
  if (!hub) throw new Error('작업 서버에 연결하는 중입니다');
  const a = require('./lib/audit');
  return a.parse((await hub.control.run(a.statusScript(), 30000)).out);
});
ipcMain.handle('wa:audit-day', async (_e, req) => {
  tmuxOnly();
  notLocal(); // local mode: audit-log
  if (!hub) throw new Error('작업 서버에 연결하는 중입니다');
  const a = require('./lib/audit');
  const script = a.dayScript(req); // checks the request before anything goes to the server
  return a.parse((await hub.control.run(script, 60000)).out);
});

// btop in its windows, each on a registered server or a saved session (lib/remote.js btopCommand: the main
// server's configured path when it is there, then PATH, then the snap one).

function btopCommand(srv) {
  return require('./lib/remote').btopCommand(srv.id === 'main' && hub.profile.paths && hub.profile.paths.btop);
}

function stopBtop(id) {
  const b = btops.get(id);
  const t = b && b.pty;
  if (b) { b.pty = null; clearTimeout(b.timer); b.timer = null; } // also a pending reconnect
  if (t) { try { t.kill(); } catch { /* gone */ } }
}

// What the btop window's list offers: the registered servers and the saved SSH sessions. A sessions file
// that does not parse leaves the servers.
function btopChoices() {
  let sessions = [];
  try { sessions = readSessions(); } catch (err) { log(`btop: sessions not read: ${err.message}`); }
  return require('./lib/sessions').btopChoices(registry().servers, sessions);
}

// btop on a server or a saved session (a btopChoices id) in a new pty of that size: the btop windows' and the tablet
// monitor's one way there. -> { t: pty, srv, typer: fn(data) | null }
function spawnBtop(serverId, cols, rows) {
  const S = require('./lib/sessions');
  const sid = S.btopSessionId(serverId);
  const session = sid && readSessions().find((x) => x.id === sid && S.isSsh(x));
  if (sid && !session) throw new Error('저장된 세션이 없습니다');
  const srv = session ? { id: serverId, name: session.name } : serverOf(serverId);
  const profile = session ? S.sessionProfile(session) : require('./lib/registry').serverProfile(srv);
  // Local mode's own work server is the work-all WSL distro: through the hub's wsl.exe line, not ssh.
  const L = !session && srv.id === 'main' && hub && require('./lib/remote').isLocal(hub.profile) ? hub.launch(true)
    : { file: sshPath(), args: require('./lib/remote').sshArgs(profile, { tty: true }) };
  const t = require('@lydell/node-pty').spawn(L.file, [...L.args, btopCommand(srv)], { name: 'xterm-256color', cols, rows });
  // A session's stored password goes into ssh's login prompt, as in its own tab; else the prompt shows there.
  const typer = session ? S.passwordTyper(sessionPassword(session), (text) => t.write(text), { user: session.user, host: session.host }) : null;
  return { t, srv, typer };
}

// Starts (or switches) btop window `id` on a server or a saved session.
function startBtop(id, serverId) {
  const b = btops.get(id);
  if (!b) throw new Error('서버 모니터링 창이 없습니다');
  const { t, srv, typer } = spawnBtop(serverId, b.size.cols, b.size.rows); // a server or session not there throws here, the running btop kept
  stopBtop(id);
  b.pty = t;
  b.server = srv.id;
  b.typer = typer;
  saveUi({ btopServer: srv.id });
  saveBtopWindows();
  if (!b.win.isDestroyed()) b.win.setTitle(T(`서버 모니터링 · ${srv.name}`));
  const to = (channel, ...a) => { if (!b.win.isDestroyed()) b.win.webContents.send(channel, ...a); };
  t.onData((d) => { to('wa:data', 'btop', d); if (b.typer && b.pty === t) b.typer(d); });
  t.onExit(({ exitCode }) => {
    if (b.pty !== t) return; // replaced by another server, or the window closed
    b.pty = null;
    const reconnect = exitCode === 255 && btops.has(id); // a dropped connection; q quits for good
    to('wa:exit', 'btop', { code: exitCode, reconnect });
    if (!reconnect) return;
    b.timer = setTimeout(() => {
      b.timer = null;
      if (!btops.has(id) || b.pty) return;
      try { startBtop(id, srv.id); } catch (err) { to('wa:exit', 'btop', { code: -1, reconnect: false, error: err.message }); }
    }, 3000);
  });
  return { server: srv.id, name: srv.name };
}

ipcMain.handle('wa:btop-servers', (e) => {
  const b = btops.get(e.sender.id);
  return { servers: btopChoices(),
    current: (b && (b.server || b.want)) || (readJsonFile(uiFile()) || {}).btopServer || 'main' };
});
ipcMain.handle('wa:btop-start', (e, serverId) => startBtop(e.sender.id, String(serverId || 'main')));

// --- saved ssh sessions (lib/sessions.js): any server and account, a main-area terminal tab each -------

const sessFile = () => path.join(app.getPath('userData'), 'sessions.json');
const sshTerms = new Map(); // terminal id 'ssh-…' -> { pty, sid }
let sshSize = { cols: 100, rows: 30 }; // the main area's size, shared with the tmux terminal
const sshSizes = new Map(); // terminal id -> { cols, rows } from its cell, before or after its ssh starts

// A file that does not parse (edited by hand) stops reads and writes alike: a save would replace it with
// one session and lose the rest, stored passwords included.
function readSessions() {
  if (!fs.existsSync(sessFile())) return [];
  const s = readJsonFile(sessFile());
  if (!s || !Array.isArray(s.sessions)) throw new Error(`SSH 세션 파일을 읽을 수 없습니다. JSON을 고치거나 파일을 옮기세요: ${sessFile()}`);
  return s.sessions;
}

// The folders made in the sidebar (lib/sessions.js folderOp), kept beside the sessions while empty too.
function readSesFolders() {
  if (!fs.existsSync(sessFile())) return [];
  const s = readJsonFile(sessFile());
  return require('./lib/sessions').cleanFolders(s && s.folders);
}

function publicSessions() {
  const S = require('./lib/sessions');
  return { sessions: S.sorted(readSessions()).map(S.toPublic), folders: readSesFolders(), canSavePassword: safeStorage.isEncryptionAvailable() };
}

function writeSessions(list, folders = readSesFolders()) {
  // m: when each session last changed on this PC (account sync); this PC's own fields (password…) do not count.
  let prev = [];
  try { prev = readSessions(); } catch { /* replaced as before */ }
  list = require('./lib/accountsync').stamp(prev, list, Date.now(), require('./lib/accountdocs').SESSION_LOCAL);
  fs.writeFileSync(sessFile() + '.tmp', JSON.stringify({ sessions: list, folders }, null, 2));
  fs.renameSync(sessFile() + '.tmp', sessFile());
  accountSaved();
  send('wa:sessions', publicSessions());
  if (hub && btops.size) sendBtop('wa:registry', { servers: btopChoices() });
  tempSessionsChanged(list);
}

// A session's stored password, or null (none, or stored by another Windows account).
function sessionPassword(s) {
  if (!s.password || !safeStorage.isEncryptionAvailable()) return null;
  try { return safeStorage.decryptString(Buffer.from(s.password, 'base64')); } catch { return null; }
}

ipcMain.handle('wa:sessions-get', () => publicSessions());

// One session from the edit form. password: null keeps the stored one, '' forgets it, text replaces it
// (DPAPI-encrypted; it never goes back to the page, except to an in-app remote desktop tab: wa:rdp-embed).
ipcMain.handle('wa:session-save', (_e, input, password) => {
  const S = require('./lib/sessions');
  const s = S.validate(input);
  const list = readSessions();
  const i = list.findIndex((x) => x.id === s.id);
  const prev = i >= 0 ? list[i] : null;
  // A stored password belongs to its server and account: moving the session elsewhere drops it.
  const moved = prev && !(S.sameTarget(prev, s));
  if (typeof password === 'string' && password) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('이 PC에서는 비밀번호를 암호화해 저장할 수 없습니다');
    s.password = safeStorage.encryptString(password).toString('base64');
  } else if (password == null && prev && prev.password && !moved) {
    s.password = prev.password;
    if (prev.passwordRefused) s.passwordRefused = true; // the same password: still known wrong
  }
  // The place dragged in the sidebar stays while the session keeps its folder; moved to another, it goes last there.
  if (prev && Number.isInteger(prev.order) && (prev.folder || '') === (s.folder || '')) s.order = prev.order;
  if (i >= 0) list[i] = s; else list.push(s);
  writeSessions(list);
  log(`session saved: ${s.id} ${s.user}@${s.host}:${s.port}${s.password ? ' (password stored)' : ''}`);
  return S.toPublic(s);
});

// A drag in the sidebar: ids is a folder's sessions in their new order; folder, when given, is that folder
// (a session dragged in from another one).
ipcMain.handle('wa:sessions-order', (_e, ids, folder) => {
  writeSessions(require('./lib/sessions').reorder(readSessions(), ids, typeof folder === 'string' ? folder : undefined));
});

// 새 폴더, a folder renamed, moved, deleted, or sessions dropped on one (lib/sessions.js folderOp).
ipcMain.handle('wa:sessions-folder', (_e, op) => {
  const r = require('./lib/sessions').folderOp(readSessions(), readSesFolders(), op);
  writeSessions(r.list, r.folders);
  log(`session folder: ${op && op.op} (${op && op.kind})`);
});

ipcMain.handle('wa:session-delete', (_e, id) => {
  writeSessions(readSessions().filter((x) => x.id !== String(id)));
  log(`session deleted: ${id}`);
});

// Adds the ssh sessions of a MobaXterm.ini (passwords stay in MobaXterm: they are under its master key).
// A session with the same name, address, port and account is not added twice.
ipcMain.handle('wa:sessions-import', async () => {
  if (!platform.features.mobaxterm) throw new Error('MobaXterm 가져오기는 Windows PC에서만 됩니다');
  const S = require('./lib/sessions');
  const ini = path.join(process.env.APPDATA || os.homedir(), 'MobaXterm', 'MobaXterm.ini');
  const r = await openDialog(win, {
    title: 'MobaXterm 설정 파일 (MobaXterm.ini)', defaultPath: fs.existsSync(ini) ? ini : undefined,
    properties: ['openFile'], filters: [{ name: 'MobaXterm.ini', extensions: ['ini'] }],
  });
  if (r.canceled || !r.filePaths.length) return { canceled: true };
  const found = S.parseMobaIni(S.decodeIni(fs.readFileSync(r.filePaths[0])));
  const list = readSessions();
  let added = 0;
  for (const s of found.sessions) {
    if (list.some((x) => x.name === s.name && S.sameTarget(x, s))) continue;
    list.push({ id: 'ses-' + require('crypto').randomBytes(5).toString('hex'), ...s });
    added++;
  }
  writeSessions(list);
  log(`sessions imported: ${added} of ${found.sessions.length} from ${r.filePaths[0]}`);
  return { added, total: found.sessions.length, skipped: found.skipped };
});

// Ends a session's ssh; an open still waiting for its key (pty not yet started) is called off.
function stopSsh(tid) {
  stopRuns(tid); // also once the tab's own ssh has ended: a command may still run
  const x = sshTerms.get(tid);
  if (!x) return;
  sshTerms.delete(tid);
  x.cancelled = true;
  if (x.watch) x.watch.stop();
  if (x.log) x.log.end(); // before the kill: on quit its exit may never come
  if (x.pty) { try { x.pty.kill(); } catch { /* gone */ } }
}

function stopAllSsh() {
  for (const id of [...sshTerms.keys()]) stopSsh(id);
  stopRuns(null);
}

// The terminals only the page's tabs and cells hold: saved sessions and the extra cells' tmux clients.
function dropPageTerminals() {
  stopAllSsh();
  endAllLogins(); // the page that showed their dialogs is gone
  if (hub) for (const id of [...hub.terms.keys()]) if (/^tmux-\d+$/.test(id)) hub.kill(id);
}

// Opens session `sid` in terminal `tid` (the page makes the terminal first, so no output is lost).
// key: runs the key registration (appends the PC's public key to ~/.ssh/authorized_keys) instead of a shell.
// A stored password is typed into ssh's login prompt once (lib/sessions.passwordTyper).
ipcMain.handle('wa:ssh-open', async (_e, tid, sid, key) => {
  tid = String(tid);
  if (!/^ssh-[A-Za-z0-9]{1,24}$/.test(tid)) throw new Error('bad terminal id');
  const S = require('./lib/sessions');
  const s = readSessions().find((x) => x.id === String(sid) && S.isSsh(x));
  if (!s) throw new Error('저장된 세션이 없습니다');
  stopSsh(tid);
  const p = S.sessionProfile(s);
  const args = require('./lib/remote').sshArgs(p, { tty: true });
  if (key) {
    const pending = { pty: null }; // the tab may close while the key is made
    sshTerms.set(tid, pending);
    const setup = require('./lib/setup');
    const pub = await setup.ensureKey(process.env.WA_SSH_KEYGEN || openSsh('ssh-keygen'), setup.keyPath(p))
      .finally(() => { if (sshTerms.get(tid) === pending) sshTerms.delete(tid); });
    if (pending.cancelled) return;
    args.push(setup.registerCommand(pub));
  }
  // A stored password the server refused before stays out (see markRefused): the user types it this time.
  let password = s.passwordRefused ? null : sessionPassword(s);
  const size = sshSizes.get(tid) || sshSize;
  const t = require('@lydell/node-pty').spawn(sshPath(), args, { name: 'xterm-256color', cols: size.cols, rows: size.rows });
  const target = { user: s.user, host: s.host };
  // The figures under the terminal (lib/stats.js), over an ssh of their own; a key registration has none.
  const Stats = require('./lib/stats');
  const watch = key ? null : Stats.watch({
    target, password: () => (s.passwordRefused ? null : sessionPassword(s)), onStats: (x) => send('wa:ssh-stats', tid, x),
    onRefused: () => markRefused(s, sessionPassword(s)),
    start: () => require('@lydell/node-pty').spawn(sshPath(), [...require('./lib/remote').sshArgs(p, { tty: true }), Stats.command()],
      { name: 'xterm-256color', cols: 1000, rows: 5 }), // wide: ConPTY must not wrap a frame
  });
  const typer = S.passwordTyper(password, (text) => { t.write(text); if (watch) watch.mainTyped(); }, target);
  password = null;
  const sessLog = key ? null : openSessionLog(s);
  const entry = { pty: t, sid: s.id, typer, watch, log: sessLog };
  sshTerms.set(tid, entry);
  log(`ssh open: ${tid} ${s.user}@${s.host}:${s.port}${key ? ' (key registration)' : ''}`);
  t.onData((d) => { send('wa:data', tid, d); if (watch) watch.mainData(d); typer(d); if (sessLog) sessLog.feed(d); });
  t.onExit(({ exitCode }) => {
    if (sessLog) sessLog.end();
    if (sshTerms.get(tid) !== entry) return; // closed on purpose or reopened
    if (watch) watch.stop();
    sshTerms.delete(tid);
    stopRuns(tid);
    send('wa:exit', tid, { code: exitCode, reconnect: false, ssh: true, key: !!key });
  });
});

// A command from the panel under a session's terminal (lib/exec.js), run over an ssh of its own while the tab's
// ssh lives. The stored password goes in only once the tab's stats login has proven it (a wrong one would
// count a failed login per command). The command itself is not logged: it may carry a secret.
// Only the main window sends them (the btop and docs windows share the preload).
const sshRuns = new Map(); // run id -> { run, tid }
function stopRuns(tid) { for (const r of sshRuns.values()) if (tid == null || r.tid === tid) r.run.stop(); }
const fromMain = (e) => { if (!win || win.isDestroyed() || e.sender !== win.webContents) throw new Error('not allowed from this window'); };
ipcMain.handle('wa:ssh-exec', async (e, tid, runId, cmd) => {
  fromMain(e);
  const X = require('./lib/exec');
  tid = String(tid);
  runId = String(runId);
  cmd = String(cmd == null ? '' : cmd);
  if (!/^[A-Za-z0-9-]{1,40}$/.test(runId) || sshRuns.has(runId)) throw new Error('bad run id');
  if (!cmd.trim()) throw new Error('명령이 비어 있습니다');
  if (cmd.length > X.MAX_COMMAND) throw new Error(`명령이 너무 깁니다 (${X.MAX_COMMAND}자까지)`);
  const entry = sshTerms.get(tid);
  if (!entry || !entry.pty || !entry.watch) throw new Error('세션이 접속해 있을 때만 보낼 수 있습니다');
  const S = require('./lib/sessions');
  const s = readSessions().find((x) => x.id === entry.sid);
  if (!s) throw new Error('저장된 세션이 없습니다');
  const p = S.sessionProfile(s);
  const stored = sessionPassword(s);
  const run = X.run({
    cmd, target: { user: s.user, host: s.host },
    password: entry.watch.passwordVerified(stored) ? stored : null,
    onOut: (text) => send('wa:ssh-exec-out', runId, text), color: true, // the page draws the colors
    start: (line) => require('@lydell/node-pty').spawn(sshPath(), [...require('./lib/remote').sshArgs(p, { tty: true }), line],
      { name: 'xterm-256color', cols: 1000, rows: 100 }), // wide: ConPTY must not wrap a frame
  });
  sshRuns.set(runId, { run, tid });
  log(`ssh exec: ${tid} ${s.user}@${s.host}:${s.port}`);
  try {
    const r = await run.done;
    log(`ssh exec done: ${tid} code ${r.code}${r.error ? ' (' + r.error + ')' : ''}, ${r.bytes} bytes`);
    return r;
  } finally { sshRuns.delete(runId); }
});

// A command to a saved session from 일괄 명령 (several sessions at once), no tab needed. The stored password
// goes in unless the server refused it before: the refusal is kept on the session until its password is
// changed, so a wrong one costs one failed login (pam_faillock), not one per command. Never two logins with
// the same password at once.
const pwLogins = new Set(); // user@host:port with a password login under way (sessions may share an account)

// The server refused a session's stored password: it is kept from every login until it changes (session-save
// drops the mark with a new password), on this session and any other one for the same account with the same.
function markRefused(s, pw) {
  if (!pw) return;
  const S = require('./lib/sessions');
  const list = readSessions();
  let changed = 0;
  for (const x of list) {
    if (x.passwordRefused || !S.sameTarget(x, s)) continue;
    if (x.id === s.id ? x.password !== s.password : sessionPassword(x) !== pw) continue;
    x.passwordRefused = true;
    changed++;
  }
  if (changed) { writeSessions(list); log(`session password refused: ${s.id} (${changed} session(s)), not typed again until it changes`); }
}
const MULTI_MSG = {
  nopass: '서버가 비밀번호를 물었습니다. 세션 편집에서 비밀번호를 저장하거나 SSH 키를 등록하세요',
  held: '저장한 비밀번호가 전에 맞지 않아 넣지 않았습니다. 세션 편집에서 비밀번호를 고치세요',
  refused: '저장한 비밀번호가 맞지 않습니다. 세션 편집에서 고치기 전까지 다시 넣지 않습니다',
  unproven: '로그인이 끝나기 전에 끊겨 저장한 비밀번호가 맞는지 모릅니다. 계정 잠김을 막으려고 세션 편집에서 비밀번호를 다시 저장할 때까지 넣지 않습니다',
};
ipcMain.handle('wa:session-exec', async (e, sid, runId, cmd) => {
  fromMain(e);
  const X = require('./lib/exec');
  sid = String(sid);
  runId = String(runId);
  cmd = String(cmd == null ? '' : cmd);
  if (!/^[A-Za-z0-9-]{1,40}$/.test(runId) || sshRuns.has(runId)) throw new Error('bad run id');
  if (!cmd.trim()) throw new Error('명령이 비어 있습니다');
  if (cmd.length > X.MAX_COMMAND) throw new Error(`명령이 너무 깁니다 (${X.MAX_COMMAND}자까지)`);
  const S = require('./lib/sessions');
  const s = readSessions().find((x) => x.id === sid && S.isSsh(x));
  if (!s) throw new Error('저장된 세션이 없습니다');
  const p = S.sessionProfile(s);
  const stored = sessionPassword(s);
  const password = stored && !s.passwordRefused ? stored : null;
  const account = `${s.user}@${s.host}:${s.port}`;
  if (password && pwLogins.has(account)) throw new Error('같은 서버 계정에 비밀번호로 접속하는 명령이 아직 실행 중입니다');
  if (password) pwLogins.add(account);
  const run = X.run({
    cmd, target: { user: s.user, host: s.host }, password,
    onOut: (text) => send('wa:ssh-exec-out', runId, text), color: true, // the page draws the colors
    start: (line) => require('@lydell/node-pty').spawn(sshPath(), [...require('./lib/remote').sshArgs(p, { tty: true }), line],
      { name: 'xterm-256color', cols: 1000, rows: 100 }),
  });
  sshRuns.set(runId, { run, tid: 'multi' });
  log(`session exec: ${sid} ${s.user}@${s.host}:${s.port}${password ? ' (password)' : ''}`);
  try {
    const r = await run.done;
    log(`session exec done: ${sid} code ${r.code}${r.error ? ' (' + r.error + ')' : ''}, ${r.bytes} bytes`);
    // Typed and the command never began (stopped or dropped during the server's fail delay, a timeout):
    // the login may have failed, so it counts as refused too. Wrongly held, it costs a re-save, not a lock.
    const unproven = password && r.typed && !r.started && r.reason !== 'refused';
    if (password && (r.reason === 'refused' || unproven)) markRefused(s, password);
    if (r.reason) r.error = r.reason === 'refused' ? MULTI_MSG.refused : s.passwordRefused && stored ? MULTI_MSG.held : MULTI_MSG.nopass;
    else if (unproven) r.error = `${r.error || '명령을 실행하지 못했습니다'}. ${MULTI_MSG.unproven}`;
    return r;
  } finally {
    sshRuns.delete(runId);
    if (password) pwLogins.delete(account);
  }
});

ipcMain.handle('wa:ssh-exec-stop', (e, runId) => { fromMain(e); const x = sshRuns.get(String(runId)); if (x) x.run.stop(); });

// --- CPU 온도 (lib/temp.js): one saved session's CPU temperature at the button bar's right end, no tab needed --
// The session is picked from its menu and kept in tempbadge.json. Its stored password follows 일괄 명령's rules:
// not typed once the server refused it, never two password logins to the same account at once, and a refusal
// stops the badge until the password is saved again (that restarts it) or 다시 읽기.
const tempFile = () => path.join(app.getPath('userData'), 'tempbadge.json');
let tempRun = null;             // { sid, key, w }
let tempState = { sid: null };  // what the page shows: { sid, name, host, temp, note, stopped }
// What restarts the badge when it changes: the server, the account, the stored password (each save encrypts anew).
const tempKey = (s) => [s.user, s.host, s.port, s.password || ''].join('|');
function tempSend(x) { tempState = { ...tempState, ...x }; send('wa:temp', tempState); }
// tempRun goes first: stop() may mark the password refused, and that sessions write must not restart the badge.
function stopTemp() { const r = tempRun; tempRun = null; if (r) r.w.stop(); }
function startTemp() {
  stopTemp();
  const sid = (readJsonFile(tempFile()) || {}).sid;
  const S = require('./lib/sessions');
  let s = null;
  if (typeof sid === 'string' && sid) {
    try { s = readSessions().find((x) => x.id === sid && S.isSsh(x)); } catch (err) {
      // A sessions file broken by hand: keep the choice for when it is fixed.
      tempState = { sid, name: sid, host: '', temp: null, note: err.message, stopped: true };
      send('wa:temp', tempState);
      return;
    }
  }
  if (!s) {
    if (sid) { fs.writeFileSync(tempFile(), JSON.stringify({ sid: null })); log(`temp: session ${sid} is gone, badge off`); }
    tempState = { sid: null };
    send('wa:temp', tempState);
    return;
  }
  const T = require('./lib/temp');
  const p = S.sessionProfile(s);
  const stored = sessionPassword(s);
  const account = `${s.user}@${s.host}:${s.port}`;
  // Read again before each login: a tab or 일괄 명령 may have found the password wrong since.
  const current = () => { try { return readSessions().find((x) => x.id === sid) || null; } catch { return null; } };
  const usable = () => { const c = current(); return !!stored && !!c && !c.passwordRefused && c.password === s.password; };
  let typedPw = null; // the password the attempt under way was given
  let holding = false;
  const release = () => { if (holding) { holding = false; pwLogins.delete(account); } };
  const run = { sid, key: tempKey(s) };
  tempRun = run;
  tempState = { sid, name: s.name, host: s.host, temp: null, note: null, stopped: false };
  send('wa:temp', tempState);
  log(`temp: start ${sid} ${account}${stored && !s.passwordRefused ? ' (password)' : ''}`);
  run.w = T.watch({
    target: { user: s.user, host: s.host },
    busy: () => !!stored && pwLogins.has(account),
    password: () => {
      typedPw = usable() ? stored : null;
      if (typedPw) { pwLogins.add(account); holding = true; }
      return typedPw;
    },
    onLogin: release,
    onEnd: release,
    start: () => require('@lydell/node-pty').spawn(sshPath(), [...require('./lib/remote').sshArgs(p, { tty: true }), T.command()],
      { name: 'xterm-256color', cols: 1000, rows: 5 }), // wide: ConPTY must not wrap a frame
    onState: (x) => {
      if (tempRun !== run) return;
      if (x.temp) tempSend({ temp: x.temp, note: null, stopped: false });
      else tempSend({ note: x.note, stopped: !!x.stopped });
    },
    outcome: (kind) => {
      release();
      // Also for a run stopped by a restart: the server may have counted that login.
      if (typedPw && (kind === 'refused' || kind === 'unproven')) markRefused(s, typedPw);
      log(`temp: stopped ${sid} (${kind})`);
      if (tempRun !== run) return;
      const c = current();
      tempSend({ stopped: true, note: kind === 'refused' ? MULTI_MSG.refused : kind === 'unproven' ? MULTI_MSG.unproven
        : stored && c && c.passwordRefused ? MULTI_MSG.held : MULTI_MSG.nopass });
    },
  });
}
// After every change to the sessions file (writeSessions): the badge's session deleted, moved or given a new
// password restarts it; a new name only shows.
function tempSessionsChanged(list) {
  if (!tempRun) return;
  const s = list.find((x) => x.id === tempRun.sid && x.kind !== 'rdp');
  if (!s || tempKey(s) !== tempRun.key) { startTemp(); return; }
  if (s.name !== tempState.name) tempSend({ name: s.name });
}
ipcMain.handle('wa:temp-get', (e) => { fromMain(e); if (!tempRun) startTemp(); return tempState; });
ipcMain.handle('wa:temp-set', (e, sid) => {
  fromMain(e);
  sid = sid == null ? null : String(sid);
  if (sid && !readSessions().some((x) => x.id === sid && x.kind !== 'rdp')) throw new Error('저장된 세션이 없습니다');
  fs.writeFileSync(tempFile(), JSON.stringify({ sid }));
  log(`temp: badge ${sid ? 'on ' + sid : 'off'}`);
  startTemp();
  return tempState;
});
ipcMain.handle('wa:temp-restart', (e) => { fromMain(e); startTemp(); return tempState; });

// --- session logs (lib/sshlog.js): an SSH tab's output to a file, when 터미널 설정 turns it on -----------------

const sshLogFile = () => path.join(app.getPath('userData'), 'sshlog.json');
function sshLogConfig() {
  const c = readJsonFile(sshLogFile()) || {};
  return { on: !!c.on, stamp: c.stamp !== false, dir: typeof c.dir === 'string' && c.dir ? c.dir : path.join(app.getPath('documents'), 'work-all-logs') };
}

// -> { feed, end } or null. A file that cannot be written is logged once and the tab goes on without it.
function openSessionLog(s) {
  const c = sshLogConfig();
  if (!c.on) return null;
  const L = require('./lib/sshlog');
  try {
    const file = L.logFile(c.dir, s.folder ? `${s.folder}-${s.name}` : s.name, new Date());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const stream = fs.createWriteStream(file, { flags: 'a' });
    stream.on('error', (err) => log(`session log failed: ${s.id}: ${err.message}`));
    const w = L.logWriter({ write: (text) => stream.write(text), stamp: c.stamp });
    let ended = false;
    return { feed: (d) => { if (!ended) w.feed(d); }, end: () => { if (ended) return; ended = true; w.end(); stream.end(); } };
  } catch (err) { log(`session log not opened: ${s.id}: ${err.message}`); return null; }
}

ipcMain.handle('wa:ssh-log-get', (e) => { fromMain(e); return sshLogConfig(); });
ipcMain.handle('wa:ssh-log-set', (e, c) => {
  fromMain(e);
  const dir = String((c && c.dir) || '');
  if (dir && !path.isAbsolute(dir)) throw new Error('저장 폴더는 전체 경로여야 합니다');
  fs.writeFileSync(sshLogFile(), JSON.stringify({ on: !!(c && c.on), stamp: !!(c && c.stamp), dir }, null, 2));
});
ipcMain.handle('wa:ssh-log-pick-dir', async (e) => {
  fromMain(e);
  const r = await openDialog(win, { title: '세션 로그 저장 폴더', defaultPath: sshLogConfig().dir, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
});
ipcMain.handle('wa:ssh-log-open-dir', async (e, dir) => {
  fromMain(e);
  const d = String(dir || sshLogConfig().dir);
  if (!path.isAbsolute(d)) throw new Error('폴더가 올바르지 않습니다');
  fs.mkdirSync(d, { recursive: true });
  const err = await shell.openPath(d);
  if (err) throw new Error(err);
});

// --- remote desktop (lib/rdp.js): a saved rdp session opens the PC's mstsc, straight or through an ssh tunnel ----

const rdpOpen = new Map(); // session id -> { mstsc, tunnel } while its window (and tunnel) lives
const sysPath = (...p) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...p);

function freePort(addr = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = require('net').createServer();
    srv.once('error', reject);
    srv.listen(0, addr, () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

// Resolves once something listens on 127.0.0.1:port (the tunnel is up), rejects with why() when gone().
function waitListening(addr, port, ms, gone, why) {
  const until = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      if (gone()) { reject(new Error(why())); return; }
      if (Date.now() > until) { reject(new Error('20초 안에 터널이 열리지 않았습니다')); return; }
      const c = require('net').connect(port, addr);
      c.once('connect', () => { c.destroy(); resolve(); });
      c.once('error', () => { c.destroy(); setTimeout(tryOnce, 300); });
    };
    tryOnce();
  });
}

// `ssh -N -L` through saved ssh session `j`; its stored password goes into its prompt once (not one the
// server refused before, see markRefused). -> { pty, port }
// wait: how long to wait (ms) for another password login to the same account to finish; 0 fails at once.
async function rdpTunnel(j, host, port, addr, wait = 0) {
  const S = require('./lib/sessions');
  const R = require('./lib/rdp');
  const local = await freePort(addr);
  const args = R.tunnelArgs(require('./lib/remote').sshArgs(S.sessionProfile(j), { tty: true }), local, host, port, addr);
  const target = { user: j.user, host: j.host };
  const account = `${j.user}@${j.host}:${j.port}`;
  let pw = j.passwordRefused ? null : sessionPassword(j);
  if (pw && pwLogins.has(account) && wait) {
    for (const until = Date.now() + wait; pwLogins.has(account) && Date.now() < until;) await new Promise((r) => setTimeout(r, 200));
    const now = readSessions().find((x) => x.id === j.id) || j; // that login may have found the password wrong
    pw = now.passwordRefused ? null : sessionPassword(now);
  }
  if (pw && pwLogins.has(account)) throw new Error(`${j.name}: 같은 서버 계정에 비밀번호로 접속하는 중입니다. 잠시 뒤 다시 여세요`);
  if (pw) pwLogins.add(account); // no await since the check: nothing else got in between
  let t;
  try { t = require('@lydell/node-pty').spawn(sshPath(), args, { name: 'xterm-256color', cols: 200, rows: 30 }); } catch (err) { if (pw) pwLogins.delete(account); throw err; }
  let typed = false;
  let tail = '';
  let gone = null;
  const typer = S.passwordTyper(pw, (text) => { typed = true; tail = ''; t.write(text); }, target);
  t.onData((d) => {
    if (gone) return;
    tail = (tail + d).slice(-2000);
    typer(d);
    if (S.isPasswordPrompt(tail, target) && (typed || !pw)) {
      gone = typed ? 'refused' : 'nopass';
      if (typed) markRefused(j, pw);
      try { t.kill(); } catch { /* gone */ }
    }
  });
  t.onExit(() => { if (!gone) gone = 'exit'; });
  const why = () => gone === 'refused' ? `${j.name}: 저장한 SSH 비밀번호가 맞지 않습니다. 세션 편집에서 고치기 전까지 다시 넣지 않습니다`
    : gone === 'nopass' ? `${j.name}: SSH 서버가 비밀번호를 물었습니다. 그 세션에 비밀번호를 저장하거나 SSH 키를 등록하세요`
      : `${j.name}: 터널을 열지 못했습니다${(() => { const l = S.plainText(tail).split(/[\r\n]+/).map((x) => x.trim()).filter(Boolean).slice(-2).join(' / '); return l ? ': ' + l : ''; })()}`;
  try { await waitListening(addr, local, 20000, () => !!gone, why); } catch (err) { try { t.kill(); } catch { /* gone */ } throw err; } finally { if (pw) pwLogins.delete(account); }
  return { pty: t, port: local };
}

function writeRdpCredential(target, user, password) {
  return new Promise((resolve, reject) => {
    const R = require('./lib/rdp');
    const p = require('child_process').spawn(sysPath('WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', R.CRED_SCRIPT], { windowsHide: true });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 && /ok/.test(out) ? resolve() : reject(new Error(err.trim().split(/\r?\n/)[0] || `powershell ${code}`))));
    p.stdin.end(JSON.stringify({ t: target, u: user, p: password }));
  });
}

// Before a remote desktop opens: the Wi-Fi to switch to first (edition.json rdpWifi, lib/wifi.js switchFor), or
// null. A session through an ssh tunnel is left alone: the work server connects to it, not this PC.
ipcMain.handle('wa:rdp-wifi', async (e, sid) => {
  fromMain(e);
  const want = edition().rdpWifi;
  if (!want || process.platform !== 'win32') return null;
  const s = readSessions().find((x) => x.id === String(sid) && x.kind === 'rdp');
  if (!s || s.via) return null;
  return require('./lib/wifi').switchFor(want, await readNetInfo(false));
});

ipcMain.handle('wa:rdp-open', async (e, sid) => {
  fromMain(e);
  if (!platform.features.mstsc) throw new Error('외부 창 원격 데스크톱은 Windows PC에서만 열 수 있습니다. 앱 안의 원격 데스크톱 탭을 쓰세요');
  const R = require('./lib/rdp');
  const list = readSessions();
  const s = list.find((x) => x.id === String(sid) && x.kind === 'rdp');
  if (!s) throw new Error('저장된 RDP 세션이 없습니다');
  const prev = rdpOpen.get(s.id);
  if (prev && prev.mstsc && !prev.gone) throw new Error('이미 열려 있습니다. 작업 표시줄의 원격 데스크톱 창을 보세요');
  if (prev) closeRdp(s.id); // still opening, or its mstsc ended early and left the tunnel
  const entry = { mstsc: null, tunnel: null, gone: false };
  rdpOpen.set(s.id, entry);
  try {
    let address = `${s.host}:${s.port}`;
    if (s.via) {
      const j = list.find((x) => x.id === s.via && x.kind !== 'rdp');
      if (!j) throw new Error('터널로 쓸 SSH 세션이 없습니다. 세션 편집에서 다시 고르세요');
      const addr = R.loopbackFor(s.id); // its own: the credential TERMSRV/<addr> is this session's alone
      const t = await rdpTunnel(j, s.host, s.port, addr);
      entry.tunnel = t.pty;
      if (rdpOpen.get(s.id) !== entry) { try { t.pty.kill(); } catch { /* gone */ } throw new Error('닫았습니다'); } // closed meanwhile
      address = `${addr}:${t.port}`;
    }
    const pw = sessionPassword(s);
    let credNote = '';
    if (pw && s.user) {
      try { await writeRdpCredential(R.credTarget(address), s.user, pw); } catch (err) {
        credNote = '비밀번호를 Windows 자격 증명에 넣지 못해 원격 데스크톱이 직접 묻습니다';
        log(`rdp credential not written: ${s.id}: ${err.message}`);
      }
    } else if (s.via) {
      // No password: a credential an earlier save left for this loopback address must not log in instead.
      try { await writeRdpCredential(R.credTarget(address), '', null); } catch (err) { log(`rdp credential not removed: ${s.id}: ${err.message}`); }
    }
    fs.rmSync(path.join(app.getPath('userData'), 'rdp'), { recursive: true, force: true }); // .rdp files of older builds
    const m = require('child_process').spawn(sysPath('mstsc.exe'), R.mstscArgs(s, address), { stdio: 'ignore', windowsHide: false });
    entry.mstsc = m;
    const t0 = Date.now();
    const ended = (why) => {
      if (entry.gone) return;
      entry.gone = true;
      // An mstsc gone at once may have handed its window to another one: its tunnel stays (the menu closes it,
      // opening the session again replaces it).
      if (why !== 'error' && entry.tunnel && Date.now() - t0 < 5000) { log(`rdp mstsc exited early (${why}): ${s.id}, tunnel kept`); return; }
      if (rdpOpen.get(s.id) === entry) closeRdp(s.id);
    };
    m.on('error', (err) => { log(`rdp mstsc failed: ${s.id}: ${err.message}`); ended('error'); });
    m.on('exit', (code) => ended(code));
    if (entry.tunnel) entry.tunnel.onExit(() => { entry.tunnel = null; });
    log(`rdp open: ${s.id} ${s.user ? s.user + '@' : ''}${s.host}:${s.port}${s.via ? ' via ' + s.via : ''}`);
    send('wa:rdp-state', [...rdpOpen.keys()]);
    return { tunnel: !!s.via, note: credNote };
  } catch (err) {
    if (rdpOpen.get(s.id) === entry) rdpOpen.delete(s.id);
    if (entry.tunnel) { try { entry.tunnel.kill(); } catch { /* gone */ } }
    throw err;
  }
});

// Closes the session's tunnel (its window, if still open, loses the connection) and forgets the window.
function closeRdp(sid) {
  const x = rdpOpen.get(sid);
  if (!x) return;
  rdpOpen.delete(sid);
  if (x.tunnel) { try { x.tunnel.kill(); } catch { /* gone */ } }
  send('wa:rdp-state', [...rdpOpen.keys()]);
}
ipcMain.handle('wa:rdp-close', (e, sid) => { fromMain(e); closeRdp(String(sid)); });

function stopRdpTunnels() {
  for (const x of rdpOpen.values()) if (x.tunnel) { try { x.tunnel.kill(); } catch { /* gone */ } }
  rdpOpen.clear();
  if (rdpProxy) { rdpProxy.close(); rdpProxy = null; } // the in-app tabs' connections and their tunnels
}

// --- remote desktop in a main-area tab: IronRDP in the page, through lib/rdpproxy.js on 127.0.0.1 -------------
// The page asks for a connection (wa:rdp-embed); this opens the session's ssh tunnel if it has one (a tunnel per
// tab, closed when that tab's connection ends) and hands back a one-time token for the proxy, which connects only
// to the target the token names. The one exception to "a stored password never goes back to the page": IronRDP
// does the login (CredSSP) in the page, so each embed hands it the session's password, once per token, logged,
// one embed per session at a time, never one the server refused (wa:rdp-refused).

let rdpProxy = null;
const rdpAsks = new Map(); // question id -> answer(yes), while the page shows a certificate question
let rdpAskSeq = 0;
const rdpEmbedding = new Set(); // session ids with an embed under way: from the request until its token is used or gone
const rdpSavedSent = new Set(); // session ids whose saved password went to the page this run (wa:rdp-refused)
const rdpTokens = new Map(); // session id -> its last tokens, kept out of app.log (wa:rdp-log)

// Whether to trust a server certificate not seen before for the session, or one that changed: the page asks the
// user. No answer in 2 minutes (or no window) is a no; a connection that ends first takes the question away.
function askRdpCert(info, signal) {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) { resolve(false); return; }
    const id = ++rdpAskSeq;
    const answer = (yes) => { clearTimeout(timer); rdpAsks.delete(id); resolve(yes === true); };
    const drop = () => { if (rdpAsks.get(id) === answer) { answer(false); send('wa:rdp-cert-done', id); } };
    const timer = setTimeout(drop, 120000);
    rdpAsks.set(id, answer);
    if (signal) signal.addEventListener('abort', drop, { once: true });
    log(`rdp certificate ${info.unverified ? 'unconfirmed' : info.changed ? 'changed' : 'new'}: ${info.sid} ${info.host}:${info.port} ${info.fingerprint}`);
    send('wa:rdp-cert', id, info);
  });
}
ipcMain.handle('wa:rdp-cert-answer', (e, id, yes) => {
  fromMain(e);
  const answer = rdpAsks.get(Number(id));
  if (answer) answer(yes === true);
});

// The tab gave up on a token (closed, disconnected, connecting anew): unused it goes, used its connection ends;
// either way its tunnel closes and an open certificate question goes.
ipcMain.handle('wa:rdp-cancel', (e, token) => {
  fromMain(e);
  if (rdpProxy && typeof token === 'string') rdpProxy.cancel(token);
});

// The server refused the saved password the tab logged in with: it is not handed out again until the session is
// edited (as markRefused does for ssh). Only for a session whose saved password went to the page this run.
ipcMain.handle('wa:rdp-refused', (e, sid) => {
  fromMain(e);
  const s = readSessions().find((x) => x.id === String(sid) && x.kind === 'rdp');
  if (!s || !rdpSavedSent.has(s.id)) return;
  rdpSavedSent.delete(s.id);
  markRefused(s, sessionPassword(s));
});

// An in-app tab's error (IronRDP's kind and the first line of its backtrace) for app.log, without the session's
// account, saved password or tokens.
// 설정 > 파일 > 입력 기록 (renderer.js traceInput): a terminal's key, IME and input events for two minutes, to
// find out why typed 한글 arrives twice on some PCs. Lines as the page wrote them, cut to 300 characters.
ipcMain.on('wa:ime-trace', (e, lines) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents || !Array.isArray(lines)) return;
  for (const l of lines.slice(0, 500)) log(`ime: ${String(l).split(/\r?\n/)[0].slice(0, 300)}`);
});

ipcMain.on('wa:rdp-log', (e, sid, text) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
  sid = String(sid).slice(0, 40);
  let line = String(text).split(/\r?\n/)[0].slice(0, 300);
  try {
    const s = readSessions().find((x) => x.id === sid && x.kind === 'rdp');
    const secrets = [...(rdpTokens.get(sid) || [])];
    if (s) secrets.push(sessionPassword(s), s.user, require('./lib/rdp').splitAccount(s.user).username);
    for (const v of secrets) if (v && v.length >= 3) line = line.split(v).join('***');
  } catch { /* logged as it is cut */ }
  log(`rdp tab ${sid}: ${line}`);
});

ipcMain.handle('wa:rdp-embed', async (e, sid, typedUser) => {
  fromMain(e);
  if (quitting) throw new Error('앱을 닫는 중입니다');
  const R = require('./lib/rdp');
  const list = readSessions();
  const s = list.find((x) => x.id === String(sid) && x.kind === 'rdp');
  if (!s) throw new Error('저장된 RDP 세션이 없습니다');
  if (rdpEmbedding.has(s.id)) throw new Error('이 세션의 다른 탭이 연결을 시작하는 중입니다. 잠시 뒤 다시 연결하세요');
  rdpEmbedding.add(s.id);
  let tunnel = null;
  let handed = false; // the token went out: its use, expiry or cancel ends the embed
  try {
    if (!rdpProxy) {
      rdpProxy = require('./lib/rdpproxy').createProxy({
        knownFile: path.join(app.getPath('userData'), 'rdp-known.json'), ask: askRdpCert, log,
        allowOrigin: require('./lib/rdpproxy').appOrigin,
      });
    }
    const proxy = rdpProxy;
    await proxy.listen();
    let connect = { host: s.host, port: s.port };
    if (s.via) {
      const j = list.find((x) => x.id === s.via && x.kind !== 'rdp');
      if (!j) throw new Error('터널로 쓸 SSH 세션이 없습니다. 세션 편집에서 다시 고르세요');
      const t = await rdpTunnel(j, s.host, s.port, '127.0.0.1', 25000); // another tab's login to the same jump host: wait for it
      tunnel = t.pty;
      connect = { host: '127.0.0.1', port: t.port };
    }
    if (proxy !== rdpProxy || quitting) throw new Error('앱을 닫는 중입니다');
    const done = () => rdpEmbedding.delete(s.id);
    const token = proxy.issue({ sid: s.id, name: s.name, host: s.host, port: s.port, connect, onUse: done,
      onEnd: () => { done(); if (tunnel) { try { tunnel.kill(); } catch { /* gone */ } tunnel = null; } } });
    handed = true;
    rdpTokens.set(s.id, [...(rdpTokens.get(s.id) || []), token].slice(-5));
    const password = s.passwordRefused ? null : sessionPassword(s);
    if (password) rdpSavedSent.add(s.id);
    log(`rdp tab embed: ${s.id} "${s.name}" ${s.host}:${s.port}${s.via ? ' via ' + s.via : ''}${password ? ', saved password handed to the page' : ''}`);
    const { username, domain } = R.splitAccount(s.user || (typeof typedUser === 'string' ? typedUser.slice(0, 104) : ''));
    return { url: proxy.url(), token, destination: `${s.host}:${s.port}`, username, domain, password, name: s.name };
  } finally {
    if (!handed) {
      rdpEmbedding.delete(s.id);
      if (tunnel) { try { tunnel.kill(); } catch { /* gone */ } }
    }
  }
});

// --- notepad: one text file per note under userData\notes ------------------------------------------

function noteFile(key) {
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(String(key)) || /^\.+$/.test(key)) throw new Error('bad note name');
  return path.join(app.getPath('userData'), 'notes', key + '.md');
}

// To-do lists: one JSON file per list under userData\todos (same names as the notes).
function todoFile(key) {
  noteFile(key); // the same name check
  return path.join(app.getPath('userData'), 'todos', key + '.json');
}

// What the page's copy of each list and note is based on: a save made on an older copy than the file has now (an
// account sync wrote another PC's change meanwhile) is merged with the file (three ways, from that copy) instead of
// putting the older copy back, and the page is told to load the result. Until it does, its copy stays the base, so
// its next saves merge the same way and nothing of either side is dropped or added twice.
const servedTodos = new Map();
// A note: { base: the text the page's copy comes from, remote, out: after a merged save, the file it merged with and
// the result }. While the file is still that result, the page's next saves merge from the same three texts again, so
// a part both sides changed is marked once, not once per save.
const servedNotes = new Map();
const readTodos = (key) => { try { const v = JSON.parse(fs.readFileSync(todoFile(key), 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; } };
const readNote = (key) => { try { return fs.readFileSync(noteFile(key), 'utf8'); } catch (err) { if (err.code === 'ENOENT') return ''; throw err; } };

ipcMain.handle('wa:todos-read', (_e, key) => {
  const items = readTodos(key);
  servedTodos.set(key, items);
  return items;
});

ipcMain.handle('wa:todos-write', (_e, key, items) => {
  const A = require('./lib/accountsync');
  let clean = (Array.isArray(items) ? items : []).slice(0, 1000).map((x) => {
    const note = String(x.note || '').slice(0, 5000); // optional detail text; left out when empty
    return {
      id: String(x.id || '').slice(0, 40), text: String(x.text || '').slice(0, 500), done: !!x.done, at: Number(x.at) || Date.now(),
      ...(x.doing && !x.done ? { doing: true } : {}), // 진행중: only on an open item
      ...(['high', 'mid', 'low'].includes(x.pri) ? { pri: x.pri } : {}), // 우선순위; none when left out
      ...(note.trim() ? { note } : {}),
      ...(Number(x.m) > 0 ? { m: Number(x.m) } : {}), // when it last changed (account sync), stamped below
    };
  }).filter((x) => x.id && x.text);
  const file = todoFile(key);
  const cur = readTodos(key);
  const served = servedTodos.get(key);
  // m: the items changed since the page's copy (or the file) get now; then the file's newer items merged in.
  clean = A.stamp(served || cur, clean);
  const merged = served && JSON.stringify(served) !== JSON.stringify(cur);
  const pageCopy = clean;
  if (merged) clean = A.mergeList(served, clean, cur);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(clean, null, 1));
  fs.renameSync(file + '.tmp', file);
  servedTodos.set(key, pageCopy);
  if (merged) send('wa:account-changed', [`todos/${key}.json`]);
  accountSaved();
});

ipcMain.handle('wa:notes-read', (_e, key) => {
  const text = readNote(key);
  servedNotes.set(key, { base: text });
  return text;
});

ipcMain.handle('wa:notes-write', (_e, key, text) => {
  const file = noteFile(key);
  const page = String(text);
  let next = page;
  const cur = readNote(key);
  const st = servedNotes.get(key);
  const remote = st && st.out !== undefined && cur === st.out ? st.remote : cur;
  if (st && remote !== st.base && remote !== page) next = require('./lib/accountsync').mergeText(st.base, page, remote, { pc: os.hostname() });
  const merged = next !== page;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', next);
  fs.renameSync(file + '.tmp', file);
  servedNotes.set(key, merged ? { base: st.base, remote, out: next } : { base: next });
  if (merged) send('wa:account-changed', [`notes/${key}.md`]);
  accountSaved();
});

// The installer's shortcuts point at work-all.exe; give them the app's AppUserModelID so Windows
// groups the taskbar button and shows notifications under work-all.
function fixShortcuts() {
  if (process.platform !== 'win32' || !app.isPackaged || firstRunTest) return;
  const links = [path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'work-all.lnk'),
    path.join(app.getPath('desktop'), 'work-all.lnk')];
  for (const link of links) {
    try {
      if (!fs.existsSync(link)) continue;
      const s = shell.readShortcutLink(link);
      if (s.appUserModelId !== 'work-all.app') shell.writeShortcutLink(link, 'update', { appUserModelId: 'work-all.app' });
    } catch (err) { log(`shortcut ${link}: ${err.message}`); }
  }
}

async function start() {
  fixShortcuts();
  if (!openMainFirst() && await maybeUpdate()) return;
  startHub();
  createWindow();
  startRequestChecks();
  startReportChecks();
  startMemGuard();
  startAssistant();
  startPhone().catch((err) => log(`phone: ${err.message}`));
  if (keepAwakeMode() !== 'off') applyKeepAwake(keepAwakeMode()); // 컴퓨터 절전 방지, as left last time
  if (hub && userMode() === 'tmux' && enabledTools().includes('btop') && hub.profile.btopAtStart === true) {
    const h = hub;
    win.once('ready-to-show', () => {
      if (hub !== h) return;
      if (!startupServer(h.profile) || last.status?.ok) { restoreBtopWindows(); return; }
      const afterConnection = (s) => {
        if (!s.ok) return;
        h.off('status', afterConnection);
        if (hub === h && win && !win.isDestroyed()) restoreBtopWindows();
      };
      h.on('status', afterConnection);
    });
  }
  startUpdateChecks();
}

// A start-up that throws would leave only the splash on screen. An installed build is marked bad and
// the app restarts on the bundled one; the bundled one says what happened and quits.
function startFailed(err) {
  log(`start failed: ${err && err.stack ? err.stack : err}`);
  if (installed && build.build && !firstRunTest) { // a failed test window says so; it never marks the build bad
    try { versions.markBad(build.build); app.relaunch(); } catch { app.relaunch({ args: [...process.argv.slice(1), '--bundled'] }); }
    app.exit(1);
    return;
  }
  dialog.showErrorBox(T('work-all을 시작하지 못했습니다'), String((err && err.message) || err));
  app.exit(1);
}

if (primary) {
  app.whenReady().then(() => {
    // The page never needs camera, notifications from the page etc. The clipboard only for the main window:
    // its remote desktop tabs (IronRDP) share the clipboard through navigator.clipboard.
    const clip = (wc, perm) => !!win && !win.isDestroyed() && wc === win.webContents && (perm === 'clipboard-read' || perm === 'clipboard-sanitized-write');
    session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(clip(wc, perm)));
    session.defaultSession.setPermissionCheckHandler((wc, perm) => clip(wc, perm));
    showSplash();
    log(`start (electron ${process.versions.electron}, ${__dirname})`);
    // Let the splash paint before the heavy work.
    setTimeout(() => {
      start().catch(startFailed);
    }, 50);
  });
}
app.on('window-all-closed', () => app.quit());
// The btop windows closing with the app stay listed. 대화형 runs still on: their ssh stdin is closed so the
// server ends them (lib/agentchat.js), and the quit waits for that up to 5 s. Open login windows are closed
// on the server first (endAllLogins, at most a few seconds). Both waits run together, then the quit goes on.
let quitWaited = false;
app.on('before-quit', (e) => {
  // A Mac quits (Cmd+Q, the Dock) before any window closes: the main window is closed first, so its questions
  // (a deploy running, unsaved MD text) come before anything stops; its 'closed' quits again. Windows closes
  // the window first by itself.
  if (platform.isMac && !quitting && win && !win.isDestroyed()) { e.preventDefault(); win.close(); return; }
  quitting = true;
  if (quitWaited) return;
  const runs = !!(agentRuns && agentRuns.runs.size);
  const open = !!(logins.size && hub);
  // Local mode with sessions: one last keeper check (at most 3 s), so the distro and its agents stay up once the
  // app's own wsl.exe processes end, even when the periodic check had not run yet.
  const keep = !!(localKeeper && isLocalHub() && require('./lib/wslkeeper').sessionsOf(last.tree) > 0);
  if (!runs && !open && !keep) return;
  e.preventDefault();
  quitWaited = true;
  if (runs) agentRuns.stopAll();
  const keeperCheck = keep ? Promise.race([localKeeperEnsure(hub, 3000).catch(() => 'unknown'), new Promise((r) => setTimeout(r, 3000))]) : null;
  Promise.all([runs ? agentRuns.idle(5000) : null, open ? endAllLogins() : null, keeperCheck]).finally(() => app.quit());
});
app.on('will-quit', () => {
  for (const id of btops.keys()) stopBtop(id);
  stopAllSsh(); // the sessions' ssh and any command still running
  stopTemp();
  stopRdpTunnels(); // not on a page reload: the remote desktop windows are not the page's (a tab's connection ends with the page)
  if (agentRuns) agentRuns.stopAll(); // left after the wait: their stdin closes, the server ends them
  if (hub) hub.close();
  if (setupPty) { try { setupPty.kill(); } catch { /* gone */ } }
});
