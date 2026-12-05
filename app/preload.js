// The only bridge between the page and the main process.
'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

function on(channel, fn) {
  ipcRenderer.on(channel, (_e, ...args) => fn(...args));
}

contextBridge.exposeInMainWorld('wa', {
  // Screen language (renderer/i18n.js): { lang, dict } asked once, before the page's scripts run.
  i18n: ipcRenderer.sendSync('wa:i18n'),
  i18nMissing: (text) => ipcRenderer.send('wa:i18n-missing', String(text).slice(0, 300)),
  language: () => ipcRenderer.invoke('wa:language'), // { pref: 'auto' | 'ko' | 'en', lang }
  setLanguage: (pref) => ipcRenderer.invoke('wa:set-language', pref),
  init: () => ipcRenderer.invoke('wa:init'),
  // term: the tmux terminal of the cell to show the window in ('tmux', 'tmux-2', ...).
  select: (session, window, term) => ipcRenderer.invoke('wa:select', session, window, term),
  worktree: (dir, term) => ipcRenderer.invoke('wa:worktree', dir, term),
  paneInfo: (term) => ipcRenderer.invoke('wa:pane-info', term),
  paneLayout: (term) => ipcRenderer.invoke('wa:pane-layout', term), // the panes of the window `term` shows, for a drag there
  splitPane: (term, dir) => ipcRenderer.invoke('wa:split-pane', term, dir), // dir: 'h' left/right, 'v' top/bottom
  killPane: (term, pane) => ipcRenderer.invoke('wa:kill-pane', term, pane),
  selectPane: (session, window, pane) => ipcRenderer.invoke('wa:select-pane', session, window, pane), // a Claude pane of that window
  paneName: (session, window, pane, name) => ipcRenderer.invoke('wa:pane-name', { session, window, pane, name }), // 이 AI 이름 바꾸기 ('' clears)
  webLinks: () => ipcRenderer.invoke('wa:web-links'), // 도구 > 바로가기 (site deploy.json webLinks)
  openWeb: (url) => ipcRenderer.invoke('wa:open-web', url),
  paneHistory: (term) => ipcRenderer.invoke('wa:pane-history', term), // 요청 기록 of the pane terminal `term` shows
  paneSummary: (session, window, pane, fresh) => ipcRenderer.invoke('wa:pane-summary', { session, window, pane, fresh }), // 남은 일 요약 of a Claude pane
  startAgent: (key, kind, dir, term, agentId) => ipcRenderer.invoke('wa:start-agent', key, kind, dir, term, agentId),
  addProject: (name, term) => ipcRenderer.invoke('wa:add-project', name, term),
  deleteProject: (key) => ipcRenderer.invoke('wa:delete-project', key),
  killSession: (key) => ipcRenderer.invoke('wa:kill-session', key), // 세션 종료… (the folder stays)
  firstRunTest: () => ipcRenderer.invoke('wa:first-run-test'), // 처음 화면 시험 (another window, temp settings)
  ssoLogin: () => ipcRenderer.invoke('wa:sso-login'), // SSO로 로그인 (lib/sso.js)
  ssoCancel: () => ipcRenderer.invoke('wa:sso-cancel'),
  onSsoStep: (fn) => ipcRenderer.on('wa:sso-step', (_e, step) => fn(step)),
  projectNames: () => ipcRenderer.invoke('wa:project-names'), // 프로젝트 표시 이름 (lib/projnames.js)
  setProjectName: (key, label) => ipcRenderer.invoke('wa:project-name-set', key, label),
  projectFolderFor: (label) => ipcRenderer.invoke('wa:project-folder-for', label),
  renameWindow: (session, id, name) => ipcRenderer.invoke('wa:rename-window', session, id, name), // sidebar window rows
  killWindow: (session, id) => ipcRenderer.invoke('wa:kill-window', session, id),
  renameSession: (key, to) => ipcRenderer.invoke('wa:rename-session', key, to), // 세션 이름 변경… (sessions without a folder)
  visible: (ids) => ipcRenderer.send('wa:visible', ids), // the terminals in the main area's cells
  shown: () => ipcRenderer.send('wa:shown'), // the first screen is drawn: the splash can go
  open: (id) => ipcRenderer.invoke('wa:open', id),
  openBtop: () => ipcRenderer.invoke('wa:open-btop'),
  closeTerm: (id) => ipcRenderer.invoke('wa:close-term', id),
  ui: () => ipcRenderer.invoke('wa:ui'),
  netInfo: (fresh) => ipcRenderer.invoke('wa:net-info', !!fresh),
  wifiList: (scan) => ipcRenderer.invoke('wa:wifi-list', scan === true),
  wifiConnect: (name, iface) => ipcRenderer.invoke('wa:wifi-connect', String(name), String(iface || '')),
  vpnInfo: () => ipcRenderer.invoke('wa:vpn-info'),
  // { connection, user, password ('' = the kept one), code, remember }
  vpnConnect: (o) => ipcRenderer.invoke('wa:vpn-connect', {
    connection: String(o?.connection || ''), user: String(o?.user || ''), password: String(o?.password || ''), code: String(o?.code || ''), remember: o?.remember !== false,
  }),
  onVpnStep: (fn) => ipcRenderer.on('wa:vpn-step', (_e, step) => fn(step)), // { phase: check|request|wait, i?, n? }
  vpnDisconnect: () => ipcRenderer.invoke('wa:vpn-disconnect'),
  vpnStatus: () => ipcRenderer.invoke('wa:vpn-status'), // { state: up|down|unknown, said, lastText, adapter } or null
  vpnOpenClient: () => ipcRenderer.invoke('wa:vpn-open-client'),
  vpnForget: () => ipcRenderer.invoke('wa:vpn-forget'),
  openSettings: (page) => ipcRenderer.invoke('wa:open-settings', page), // 'network-wifi' | 'privacy-location'
  setFontSize: (n) => ipcRenderer.invoke('wa:font-size', n),
  onTheme: (fn) => on('wa:theme', fn),
  input: (id, data) => ipcRenderer.send('wa:input', id, data),
  resize: (cols, rows, id) => ipcRenderer.send('wa:resize', cols, rows, id),
  readClipboard: () => ipcRenderer.invoke('wa:clipboard-read'),
  writeClipboard: (text) => ipcRenderer.send('wa:clipboard-write', text),
  onTree: (fn) => on('wa:tree', fn),
  onStatus: (fn) => on('wa:status', fn),
  onData: (fn) => on('wa:data', fn),
  onExit: (fn) => on('wa:exit', fn),
  onSshStats: (fn) => on('wa:ssh-stats', fn),
  onGoto: (fn) => on('wa:goto', fn),
  onCompact: (fn) => on('wa:compact', fn),
  onDeployShown: (fn) => on('wa:deploy-shown', fn),
  setupTest: (form) => ipcRenderer.invoke('wa:setup-test', form),
  setupKey: (form, cols, rows) => ipcRenderer.invoke('wa:setup-key', form, cols, rows),
  setupSave: (form) => ipcRenderer.invoke('wa:setup-save', form),
  setupImport: (mode) => ipcRenderer.invoke('wa:setup-import', mode),
  onSetupKeyDone: (fn) => on('wa:setup-key-done', fn),
  // Local mode (the work-all WSL distro): status() -> { step, needs, error, profile?, available, user, vscode },
  // next({ password }) the next setup steps, stop() ends its tmux, remove() unregisters it (ask first),
  // addFolder() picks a Windows folder and links it into ~/project -> { ok, name } | { ok: false, canceled }.
  local: {
    status: () => ipcRenderer.invoke('wa:local-status'),
    next: (o) => ipcRenderer.invoke('wa:local-next', { password: typeof o?.password === 'string' ? o.password : undefined }),
    stop: () => ipcRenderer.invoke('wa:local-stop'),
    remove: () => ipcRenderer.invoke('wa:local-remove'),
    addFolder: () => ipcRenderer.invoke('wa:local-add-folder'),
  },
  openInExplorer: (linuxPath) => ipcRenderer.invoke('wa:open-in-explorer', String(linuxPath)), // -> { ok, reason? }
  openInVscode: (linuxPath) => ipcRenderer.invoke('wa:open-in-vscode', String(linuxPath)), // -> { ok, reason? }
  // 관리자에게 계정 요청 (internal builds): { name, user, password, password2 } -> the request as the page sees it
  accountRequest: (form) => ipcRenderer.invoke('wa:account-request', form),
  accountRequestStatus: () => ipcRenderer.invoke('wa:account-request-status'),
  accountRequestCancel: () => ipcRenderer.invoke('wa:account-request-cancel'),
  settingsGet: () => ipcRenderer.invoke('wa:settings-get'),
  settingsSave: (values) => ipcRenderer.invoke('wa:settings-save', values),
  settingsQuick: (values) => ipcRenderer.invoke('wa:settings-quick', values),
  openFolder: (kind) => ipcRenderer.invoke('wa:open-folder', kind),
  updateNow: (restart) => ipcRenderer.invoke('wa:update-now', restart),
  updateStatus: () => ipcRenderer.invoke('wa:update-status'),
  updateCheck: () => ipcRenderer.invoke('wa:update-check'),
  onUpdateAvailable: (fn) => on('wa:update-available', fn),
  onUpdateProgress: (fn) => on('wa:update-progress', fn),
  onAutoUpdatePrompt: (fn) => on('wa:auto-update-prompt', fn),
  onAutoUpdateClose: (fn) => on('wa:auto-update-close', fn),
  autoUpdateAnswer: (id, answer) => ipcRenderer.send('wa:auto-update-answer', id, answer),
  passwordChange: (target, current, next, mode) => ipcRenderer.invoke('wa:password-change', target, current, next, mode),
  passwordCopiesUpdate: (target, ids, next) => ipcRenderer.invoke('wa:password-copies-update', target, ids, next),
  accountsList: () => ipcRenderer.invoke('wa:accounts-list'),
  accountCreate: (name) => ipcRenderer.invoke('wa:account-create', name),
  accountPasswd: (name) => ipcRenderer.invoke('wa:account-passwd', name),
  accountDelete: (name, force) => ipcRenderer.invoke('wa:account-delete', name, force === true),
  accountRequests: () => ipcRenderer.invoke('wa:account-requests'),
  accountApprove: (id, expire) => ipcRenderer.invoke('wa:account-approve', id, expire === true),
  accountReject: (id, reason) => ipcRenderer.invoke('wa:account-reject', id, reason),
  accountRequestsCount: () => ipcRenderer.invoke('wa:account-requests-count'),
  onAccountRequests: (fn) => on('wa:account-requests', fn), // the pending count (wa-admin members)
  onAccountRequestsOpen: (fn) => on('wa:account-requests-open', fn), // the notification was clicked
  agentStatus: () => ipcRenderer.invoke('wa:agent-status'),
  agentAuth: (kind) => ipcRenderer.invoke('wa:agent-auth', kind), // 'ok' | 'login' | 'missing' | 'unknown'
  agentSetup: (kinds, term) => ipcRenderer.invoke('wa:agent-setup', kinds, term),
  relaunch: () => ipcRenderer.invoke('wa:relaunch'),
  usage: (withAuth) => ipcRenderer.invoke('wa:usage', !!withAuth),
  usageClaim: (agentId, couponId) => ipcRenderer.invoke('wa:usage-claim', agentId, couponId),
  teamUsage: (period, fresh, ai, group) => ipcRenderer.invoke('wa:team-usage', period, !!fresh, ai, group),
  auditAccess: () => ipcRenderer.invoke('wa:audit-access'),
  auditStatus: () => ipcRenderer.invoke('wa:audit-status'),
  auditDay: (req) => ipcRenderer.invoke('wa:audit-day', req),
  agentLogin: (agentId, term) => ipcRenderer.invoke('wa:agent-login', agentId, term),
  agentLoginStart: (kind, agentId, opts) => ipcRenderer.invoke('wa:agent-login-start', kind, agentId, opts),
  agentLoginPoll: (token) => ipcRenderer.invoke('wa:agent-login-poll', token),
  agentLoginOpen: (token) => ipcRenderer.invoke('wa:agent-login-open', token),
  agentLoginCode: (token, code) => ipcRenderer.invoke('wa:agent-login-code', token, code),
  agentLoginEnd: (token) => ipcRenderer.invoke('wa:agent-login-end', token),
  agentRunHere: (session, window, agentId) => ipcRenderer.invoke('wa:agent-run-here', session, window, agentId),
  switchAccount: (session, window, agentId, mode) => ipcRenderer.invoke('wa:switch-account', session, window, agentId, mode),
  agentNewAccount: (agentId, term) => ipcRenderer.invoke('wa:agent-new-account', agentId, term),
  chatHistory: () => ipcRenderer.invoke('wa:chat-history'),
  chatSend: (text) => ipcRenderer.invoke('wa:chat-send', text),
  chatVisible: (v) => ipcRenderer.send('wa:chat-visible', v),
  chatNotify: (on) => ipcRenderer.invoke('wa:chat-notify', on),
  chatProfileSet: (v) => ipcRenderer.invoke('wa:chat-profile-set', { nick: String(v?.nick || ''), avatar: String(v?.avatar || '') }),
  onChatProfiles: (fn) => on('wa:chat-profiles', fn),
  updateNews: () => ipcRenderer.invoke('wa:update-news'),
  updateChanges: () => ipcRenderer.invoke('wa:update-changes'),
  onChat: (fn) => on('wa:chat', fn),
  // 대화형 (lib/agentchat.js): one run per project; its display events arrive by project key.
  agentChatSend: (key, agent, text, sessionId) => ipcRenderer.invoke('wa:agentchat-send', String(key), String(agent), String(text), sessionId ? String(sessionId) : null),
  agentChatStop: (key) => ipcRenderer.invoke('wa:agentchat-stop', String(key)),
  agentChatRunning: () => ipcRenderer.invoke('wa:agentchat-running'),
  agentChatLoad: (key) => ipcRenderer.invoke('wa:agentchat-load', String(key)), // the conversation, or null
  agentChatSave: (key, conv) => ipcRenderer.invoke('wa:agentchat-save', String(key), conv),
  onAgentChat: (fn) => on('wa:agentchat', fn), // (key, events)
  onAgentChatEnd: (fn) => on('wa:agentchat-end', fn), // (key, { code, stopped })
  setAgentView: (v) => ipcRenderer.invoke('wa:agent-view', v === 'chat' ? 'chat' : 'terminal'),
  onChatOpen: (fn) => on('wa:chat-open', fn),
  registryGet: () => ipcRenderer.invoke('wa:registry-get'),
  registrySave: (r) => ipcRenderer.invoke('wa:registry-save', r),
  serverTest: (srv) => ipcRenderer.invoke('wa:server-test', srv),
  onRegistry: (fn) => on('wa:registry', fn),
  onUsageChanged: (fn) => on('wa:usage-changed', fn),
  btopServers: () => ipcRenderer.invoke('wa:btop-servers'),
  btopStart: (serverId) => ipcRenderer.invoke('wa:btop-start', serverId),
  btopNew: () => ipcRenderer.invoke('wa:btop-new'),
  sessionsGet: () => ipcRenderer.invoke('wa:sessions-get'),
  sessionSave: (s, password) => ipcRenderer.invoke('wa:session-save', s, password),
  sessionDelete: (id) => ipcRenderer.invoke('wa:session-delete', id),
  sessionsImport: () => ipcRenderer.invoke('wa:sessions-import'),
  sessionsOrder: (ids, folder) => ipcRenderer.invoke('wa:sessions-order', ids, folder),
  sessionsFolder: (op) => ipcRenderer.invoke('wa:sessions-folder', op), // 새 폴더, rename, move, delete, sessions into one
  sshOpen: (tid, sid, key) => ipcRenderer.invoke('wa:ssh-open', tid, sid, key),
  sshExec: (tid, runId, cmd) => ipcRenderer.invoke('wa:ssh-exec', tid, runId, cmd),
  sshExecStop: (runId) => ipcRenderer.invoke('wa:ssh-exec-stop', runId),
  sessionExec: (sid, runId, cmd) => ipcRenderer.invoke('wa:session-exec', sid, runId, cmd),
  rdpWifi: (sid) => ipcRenderer.invoke('wa:rdp-wifi', String(sid)), // null, or { want, current }: the Wi-Fi to offer first
  rdpOpen: (sid) => ipcRenderer.invoke('wa:rdp-open', sid),
  rdpClose: (sid) => ipcRenderer.invoke('wa:rdp-close', sid),
  onRdpState: (fn) => on('wa:rdp-state', fn),
  // An in-app tab's connection: proxy url, one-time token, account. user: typed at the tab, for a session without one.
  rdpEmbed: (sid, user) => ipcRenderer.invoke('wa:rdp-embed', sid, user == null ? null : String(user)),
  rdpCertAnswer: (id, yes) => ipcRenderer.invoke('wa:rdp-cert-answer', id, yes === true),
  rdpCancel: (token) => ipcRenderer.invoke('wa:rdp-cancel', String(token)), // the tab gave up on that connection
  rdpRefused: (sid) => ipcRenderer.invoke('wa:rdp-refused', String(sid)), // the server refused the saved password
  onRdpCert: (fn) => on('wa:rdp-cert', fn), // (id, { name, host, port, subject, issuer, fingerprint, fingerprint1, validTo, changed, unverified })
  onRdpCertDone: (fn) => on('wa:rdp-cert-done', fn), // the question timed out or its connection ended
  rdpLog: (sid, text) => ipcRenderer.send('wa:rdp-log', String(sid), String(text)), // an in-app tab's error, to app.log (scrubbed)
  sshLogGet: () => ipcRenderer.invoke('wa:ssh-log-get'),
  sshLogSet: (c) => ipcRenderer.invoke('wa:ssh-log-set', c),
  sshLogPickDir: () => ipcRenderer.invoke('wa:ssh-log-pick-dir'),
  sshLogOpenDir: (dir) => ipcRenderer.invoke('wa:ssh-log-open-dir', dir),
  onSshExecOut: (fn) => on('wa:ssh-exec-out', fn),
  onSessions: (fn) => on('wa:sessions', fn),
  tempGet: () => ipcRenderer.invoke('wa:temp-get'), // the CPU temperature badge: { sid, name, host, temp, note, stopped }
  tempSet: (sid) => ipcRenderer.invoke('wa:temp-set', sid == null ? null : String(sid)),
  tempRestart: () => ipcRenderer.invoke('wa:temp-restart'),
  onTemp: (fn) => on('wa:temp', fn),
  docsList: (dir) => ipcRenderer.invoke('wa:docs-list', dir),
  docsRead: (file) => ipcRenderer.invoke('wa:docs-read', file),
  docsWrite: (file, text, mtime) => ipcRenderer.invoke('wa:docs-write', file, text, mtime),
  docsDetach: (state) => ipcRenderer.invoke('wa:docs-detach', state),
  docsWindowInit: () => ipcRenderer.invoke('wa:docs-window-init'),
  docsDirty: (dirty) => ipcRenderer.send('wa:docs-dirty', dirty),
  openExternal: (url) => ipcRenderer.invoke('wa:open-external', url),
  notesRead: (key) => ipcRenderer.invoke('wa:notes-read', key),
  todosRead: (key) => ipcRenderer.invoke('wa:todos-read', key),
  todosWrite: (key, items) => ipcRenderer.invoke('wa:todos-write', key, items),
  notesWrite: (key, text) => ipcRenderer.invoke('wa:notes-write', key, text),
  resetSetup: () => ipcRenderer.invoke('wa:reset-setup'),
  pathFor: (file) => webUtils.getPathForFile(file), // dropped File -> local path
  upload: (paths, force, target) => ipcRenderer.invoke('wa:upload', paths, force, target),
  uploadClipboard: () => ipcRenderer.invoke('wa:upload-clipboard'),
  cancelTransfer: () => ipcRenderer.invoke('wa:transfer-cancel'),
  pickUpload: (folders) => ipcRenderer.invoke('wa:pick-upload', folders),
  outboxList: (area) => ipcRenderer.invoke('wa:outbox-list', area),
  outboxGet: (names, overwrite, area) => ipcRenderer.invoke('wa:outbox-get', names, overwrite, area),
  fileAreas: () => ipcRenderer.invoke('wa:file-areas'),
  receiveOpen: (p) => ipcRenderer.invoke('wa:receive-open', p),
  outboxDelete: (names, area) => ipcRenderer.invoke('wa:outbox-delete', names, area),
  pickReceiveDir: () => ipcRenderer.invoke('wa:pick-receive-dir'),
  openReceiveDir: () => ipcRenderer.invoke('wa:open-receive-dir'),
  onTransfer: (fn) => on('wa:transfer', fn),
  deployStatus: () => ipcRenderer.invoke('wa:deploy-status'),
  deployConnect: (url, token, remember) => ipcRenderer.invoke('wa:deploy-connect', url, token, remember),
  deployImportLegacy: () => ipcRenderer.invoke('wa:deploy-import-legacy'),
  deployDisconnect: () => ipcRenderer.invoke('wa:deploy-disconnect'),
  gitlabProjects: (search, page) => ipcRenderer.invoke('wa:gitlab-projects', search, page),
  gitlabClone: (id, term) => ipcRenderer.invoke('wa:gitlab-clone', id, term),
  deployAvailability: (env) => ipcRenderer.invoke('wa:deploy-availability', env),
  deployDetail: (name, env) => ipcRenderer.invoke('wa:deploy-detail', name, env),
  deployOverview: (env) => ipcRenderer.invoke('wa:deploy-overview', env),
  deployRunners: (name) => ipcRenderer.invoke('wa:deploy-runners', name),
  openUrl: (url) => ipcRenderer.invoke('wa:open-url', url),
  deployRun: (name, env, sha, target) => ipcRenderer.invoke('wa:deploy-run', name, env, sha, target),
  deployResume: (name, env) => ipcRenderer.invoke('wa:deploy-resume', name, env),
  deployRuns: () => ipcRenderer.invoke('wa:deploy-runs'),
  deployHistory: () => ipcRenderer.invoke('wa:deploy-history'),
  onDeployProgress: (fn) => on('wa:deploy-progress', fn),
  opHosts: (fresh) => ipcRenderer.invoke('wa:ophosts', !!fresh), // 운영 호스트 (read-only)
  opHostsContainers: (name, serverId) => ipcRenderer.invoke('wa:ophosts-containers', String(name), String(serverId)),
  memGuardGet: (fresh) => ipcRenderer.invoke('wa:memguard-get', !!fresh), // 서버 메모리 가드
  memGuardKill: (pid, start, sum) => ipcRenderer.invoke('wa:memguard-kill', Number(pid), Number(start), String(sum)),
  onMemGuard: (fn) => on('wa:memguard', fn),
  onMemGuardOpen: (fn) => on('wa:memguard-open', fn),
  phoneStatus: () => ipcRenderer.invoke('wa:phone-status'), // 폰 연결 (lib/phone.js)
  phoneEnable: (on) => ipcRenderer.invoke('wa:phone-enable', !!on),
  phonePair: () => ipcRenderer.invoke('wa:phone-pair'),
  phonePairCancel: () => ipcRenderer.invoke('wa:phone-pair-cancel'),
  phoneInstallQr: () => ipcRenderer.invoke('wa:phone-install-qr'), // 앱 설치 QR
  phoneInstallCancel: () => ipcRenderer.invoke('wa:phone-install-cancel'),
  phoneIosQr: () => ipcRenderer.invoke('wa:phone-ios-qr'), // 아이폰 설치 QR
  phoneRemove: (id) => ipcRenderer.invoke('wa:phone-remove', String(id)),
  onPhone: (fn) => on('wa:phone', fn),
  onPhonePaired: (fn) => on('wa:phone-paired', fn),
  phonePairAnswer: (ok) => ipcRenderer.invoke('wa:phone-pair-answer', !!ok),
  onPhonePairRequest: (fn) => on('wa:phone-pair-request', fn),
  tailscaleStatus: () => ipcRenderer.invoke('wa:tailscale-status'), // 폰 연결 > Tailscale 준비 (lib/tailscale.js)
  tailscaleInstall: () => ipcRenderer.invoke('wa:tailscale-install'),
  tailscaleLogin: () => ipcRenderer.invoke('wa:tailscale-login'),
  keepAwake: (mode) => ipcRenderer.invoke('wa:keep-awake', mode), // 컴퓨터 절전 방지: no mode reads it
  onKeepAwake: (fn) => on('wa:keep-awake', fn),
  assistantGet: (fresh) => ipcRenderer.invoke('wa:assistant-get', !!fresh), // 비서 (lib/assistant.js), read only
  assistantAct: (req) => ipcRenderer.invoke('wa:assistant-act', req), // 비서 step 2 (lib/assistact.js): send or dispatch
  typeCommand: (session, window, x, y, text) => ipcRenderer.invoke('wa:type-command', session, window, x, y, text), // a clicked '!' command into Claude's box, no Enter
  onAssistant: (fn) => on('wa:assistant', fn),
  onAssistantOpen: (fn) => on('wa:assistant-open', fn),
  // 내 MR (lib/mrwatch.js): the watched MRs and pipelines, read-only; 'wa:mr' pushes the state.
  mrState: () => ipcRenderer.invoke('wa:mr-state'),
  mrSeen: () => ipcRenderer.invoke('wa:mr-seen'),
  mrRefresh: () => ipcRenderer.invoke('wa:mr-refresh'),
  onMr: (fn) => on('wa:mr', fn),
  // 알림 기록: agents' notices and ended pipelines of this account.
  alerts: () => ipcRenderer.invoke('wa:alerts'),
  alertsClear: () => ipcRenderer.invoke('wa:alerts-clear'),
  onAlert: (fn) => on('wa:alert', fn),
  // 빠른 응답: action 'go' | 'summary' | 'stop' | 'text' (a template's text).
});
