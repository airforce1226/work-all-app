'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID, createHash } = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { Hub } = require('./hub');
const { ControlChannel } = require('./control');
const remote = require('./remote');
const phone = require('./phone');
const files = require('./files');
const assist = require('./assistact');
const history = require('./history');
const summary = require('./summary');
const companyModel = require('./summary-local');
const usage = require('./usage');
const limits = require('./limits');
const accountSwitch = require('./switch');
const inspection = require('./assistant');
const status = require('../renderer/common');
const assistant = require('../renderer/assistant');
const { parseManifest } = require('./apkcache');
const { createMobileMr } = require('./mobile-mr');
const btopServers = require('./btopservers');
const projnames = require('./projnames');
const aiFlowServer = require('./ai-flow-server');

const MAX_LINE = 1024 * 1024;
const MAX_CHUNK = 64 * 1024 + 1;
const MAX_BACKLOG = 2 * MAX_LINE;
const knownPane = (pane) => typeof pane === 'string' && /^%\d+$/.test(pane);

// SSH owns the stream and authenticates the user before starting this program. Only PhoneLink frames are accepted.
class SshFrames extends EventEmitter {
  constructor(input, output) {
    super();
    this.input = input;
    this.output = output;
    this.readyState = 1;
    this.partial = Buffer.alloc(0);
    this.onData = (chunk) => this.receive(Buffer.from(chunk));
    this.onEnd = () => this.terminate();
    input.on('data', this.onData);
    input.once('end', this.onEnd);
    input.once('error', this.onEnd);
    output.once('error', this.onEnd);
  }

  get bufferedAmount() { return this.output.writableLength; }

  receive(chunk) {
    let start = 0;
    while (this.readyState === 1 && start < chunk.length) {
      const next = chunk.indexOf(10, start);
      const end = next < 0 ? chunk.length : next;
      if (this.partial.length + end - start > MAX_LINE) { this.terminate(); return; }
      this.partial = Buffer.concat([this.partial, chunk.subarray(start, end)]);
      if (next < 0) return;
      const line = this.partial;
      this.partial = Buffer.alloc(0);
      start = next + 1;
      let msg;
      try { msg = JSON.parse(line.toString('utf8')); } catch { this.terminate(); return; }
      if (msg?.t === 'req' && Number.isSafeInteger(msg.id) && msg.id > 0) {
        this.emit('message', line, false);
      } else if (msg?.t === 'binary' && typeof msg.data === 'string' && msg.data.length <= Math.ceil(MAX_CHUNK / 3) * 4) {
        const bytes = Buffer.from(msg.data, 'base64');
        if (!bytes.length || bytes.length > MAX_CHUNK || bytes.toString('base64') !== msg.data) { this.terminate(); return; }
        this.emit('message', bytes, true);
      } else { this.terminate(); return; }
    }
  }

  send(msg) {
    if (this.readyState !== 1) return;
    const frame = Buffer.isBuffer(msg) ? JSON.stringify({ t: 'binary', data: msg.toString('base64') }) : msg;
    if (Buffer.byteLength(frame) > MAX_LINE || this.bufferedAmount > MAX_BACKLOG) { this.terminate(); return; }
    this.output.write(frame + '\n');
  }

  terminate() {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.input.removeListener('data', this.onData);
    this.input.destroy();
    this.emit('close');
    this.output.end();
  }
}

const readJson = (file, fallback) => {
  try {
    if (fs.statSync(file).size > MAX_LINE) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return fallback; }
};

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function startMobile({ input = process.stdin, output = process.stdout, home = os.homedir(), log = () => {} } = {}) {
  const profile = { kind: 'server-process', ssh: { host: os.hostname(), user: os.userInfo().username } };
  const hub = new Hub(profile, { primeMobileState: true });
  // This reader follows the same account's existing workspace. Bootstrapping projects and cleaning up desktop clients
  // belong to the desktop connection.
  hub.firstPoll = false;
  const ws = new SshFrames(input, output);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'work-all-mobile-'));
  const preferences = path.join(home, '.work-all', 'mobile');
  const orderPath = path.join(preferences, 'order.json');
  const starPath = (key) => path.join(preferences, 'star-' + createHash('sha256').update(key).digest('hex'));
  // 표시 이름 (lib/projnames.js): the PC keeps them in the account's ~/.work-all/project-names.json; read here, as
  // the state is built, only when the file changed.
  const namesPath = path.join(home, projnames.FILE);
  let names = { stamp: '', map: {} };
  const labels = () => {
    let stamp = '';
    try { const st = fs.statSync(namesPath); stamp = `${st.mtimeMs}:${st.size}`; } catch { /* none */ }
    if (stamp !== names.stamp) {
      let map = {};
      try { if (stamp && fs.statSync(namesPath).size <= MAX_LINE) map = projnames.parse(fs.readFileSync(namesPath, 'utf8')); } catch { /* unreadable: no labels */ }
      names = { stamp, map };
    }
    return names.map;
  };
  let connected = false;
  let assistantSnapshot = null;
  let assistantRead = null;
  const tree = () => hub.tree || [];
  const apk = () => {
    try { return parseManifest(JSON.stringify(readJson('/srv/work-all/android/android.json', null))); }
    catch { return null; }
  };
  const findWindow = ({ session, window }) => {
    const win = tree().find((p) => p.session === session)?.windows.find((w) => w.index === window);
    if (!win) throw new Error('그 창을 찾지 못했습니다');
    return win;
  };
  const findAgent = (target) => {
    const win = findWindow(target);
    const agent = knownPane(target.pane) && win.agents.find((a) => a.pane === target.pane);
    if (!agent) throw new Error('그 AI를 찾지 못했습니다');
    return agent;
  };
  const read = async (script, timeout) => (await hub.control.run(script, timeout)).out;
  const tasks = new Set();
  const runLong = async (script, timeout) => {
    const channel = new ControlChannel('/bin/sh', ['-c']);
    tasks.add(channel);
    try { return (await channel.run(script, timeout)).out; }
    finally { tasks.delete(channel); channel.close(); }
  };
  // The shared logins' limits (lib/limits.js sharedScript: a cached CLI probe, at most every 10 minutes per
  // folder): a read waits a few seconds for it, else shows the last one and the next read the new.
  let sharedLive = new Map(); // folder -> limits.parseRead entry
  let sharedRead = null;
  const readShared = (dirs) => {
    if (!sharedRead) sharedRead = runLong(limits.sharedScript(dirs.map((dir) => ({ kind: 'claude', dir }))), limits.READ_TIMEOUT_MS)
      .then((out) => { sharedLive = new Map(Object.entries(limits.parseRead(out)).map(([k, v]) => [k.split('\t')[1], v])); })
      .catch(() => {}).finally(() => { sharedRead = null; });
    return sharedRead;
  };
  const usageAccounts = async (withShared) => {
    const parsed = usage.parse(await read(usage.SCRIPT, 20_000));
    const dirs = (parsed.folders || []).filter(remote.isConfigDir);
    const claudeDirs = dirs.filter((dir) => dir.startsWith('.claude'));
    if (withShared && claudeDirs.length) {
      let timer;
      await Promise.race([readShared(claudeDirs), new Promise((r) => { timer = setTimeout(r, 4000); })]);
      clearTimeout(timer);
    }
    const results = dirs.flatMap((dir) => {
      const kind = dir.startsWith('.claude') ? 'claude' : dir.startsWith('.codex') ? 'codex' : null;
      if (!kind) return [];
      const agent = { id: dir, name: dir === `.${kind}` ? (kind === 'claude' ? 'Claude' : 'Codex') : dir.slice(1), kind, dir, server: 'main' };
      const lv = kind === 'claude' ? sharedLive.get(dir) || null : null;
      const data = limits.pickData(usage.forAgent(parsed, kind, dir), lv);
      const accountStatus = usage.statusFor(parsed, kind, dir);
      return [{ agent, data, status: accountStatus, server: profile.ssh.host, limited: (lv && lv.limited) || null }];
    });
    return { at: Date.now(), r: { results } };
  };
  const cachedHistory = new Map();
  const refreshAssistant = () => {
    if (!connected || assistantRead) return;
    assistantRead = runLong(inspection.script(), 45_000).then((out) => {
      assistantSnapshot = { at: Date.now(), ...inspection.parse(out) };
      link.changed();
    }).catch(() => {}).finally(() => { assistantRead = null; });
  };
  const summarizer = new summary.Summarizer({
    read: (pane, kept) => summary.readTranscript(read, pane, kept),
    run: async (prompt) => companyModel.parseRun(await runLong(companyModel.runScript(prompt), (companyModel.TIMEOUT_S + 30) * 1000)),
  });

  const mr = createMobileMr({ home });
  // AI Flow with this server account's own link (lib/ai-flow-server.js), never the PC's.
  const aiFlow = aiFlowServer.createServerAiFlow({ home });
  // 모니터: btop here or, with the monitor key, on the PC's other registered servers (lib/btopservers.js).
  const monitor = btopServers.mobileBtop({ home, mainName: profile.ssh.host, spawn: (...a) => require('@lydell/node-pty').spawn(...a),
    read: (file) => fs.readFileSync(file, 'utf8') });
  const link = new phone.PhoneLink({
    dir: temp,
    log,
    getState() {
      // A session's waiting record can outlive the question. Mobile waits for a screen menu
      // or a prompt hook before promoting that pane or project into the pending list.
      const projects = tree().map((p) => ({ ...p, windows: p.windows.map((w) => ({
        ...w, agents: w.agents.map((a) => a.kind === 'claude' && a.status === 'waiting' && a.menu == null
          ? { ...a, status: 'idle' } : a),
      })) }));
      const order = readJson(orderPath, []);
      const awaiting = [...assistant.waiting(projects, Date.now()), ...(assistantSnapshot ? inspection.findings(assistantSnapshot) : [])];
      const actions = (assistantSnapshot?.actions || []).slice(-8).reverse().map((a) => ({ at: a.at, ok: !!a.ok,
        verb: a.verb, label: a.label || '', text: String(a.text || '').slice(0, 200), message: assist.describe(a) }));
      const mrState = mr.state();
      const label = labels();
      const favorites = projects.filter((p) => fs.existsSync(starPath(p.key))).map((p) => p.key);
      return {
        at: Date.now(), host: profile.ssh.host, connected, direct: true, app: apk(), capabilities: { codexReply: true, mr: true, chatStart: true, aiFlow: true },
        projects: projects.map((p) => ({ key: p.key, name: p.name, ...(label[p.key] ? { label: label[p.key] } : {}), session: p.session, windows: p.windows.map((w) => {
          const ask = status.askOf(w);
          return { index: w.index, name: w.name, claude: !!w.claude, codex: !!w.codex,
            agents: w.agents.map((a) => ({ kind: a.kind, pane: a.pane, folder: a.folder, name: a.name,
              status: status.paneAsks(a) ? 'waiting' : a.status === 'waiting' ? 'idle' : a.status })),
            awaiting: ask ? { app: ask.app, event: ask.event, at: ask.at || Date.now(), pane: ask.pane || null } : null };
        }) })),
        // Always an order: the phones show the stars and the drag only with one. Until a drag saves one, it is the
        // order they showed without it (stars first, then waiting windows), so a new account sees no change but them.
        order: Array.isArray(order) && order.length ? order : defaultOrder(projects, favorites, status.askOf),
        favorites,
        assistant: { at: assistantSnapshot?.at || 0, groups: assistant.groups(projects, awaiting.map((it) => ({ ...it,
          ideas: assistant.suggestions(projects, it) })), (p) => p.name), actions },
        mr: { connected: !!mrState.connected, rows: (mrState.rows || []).slice(0, 20) },
      };
    },
    async screen(target) {
      findWindow(target);
      const pane = target.pane == null ? remote.checkTarget(target.session, target.window) : findAgent(target).pane;
      const text = (await read(phone.screenScript(pane), 10_000)).trimEnd();
      if (text === 'WA_NOPANE') throw new Error('그 창을 찾지 못했습니다');
      return text.split('\n').slice(-80).join('\n').slice(-12000);
    },
    // 답할 것 rows name their project as the list does: its 표시 이름 when it has one.
    async pending() {
      const label = labels();
      const keyOf = new Map(tree().map((p) => [p.session, p.key]));
      return (await phone.pending(tree(), read)).map((it) => ({ ...it, project: label[keyOf.get(it.session)] || it.project }));
    },
    mrs: mr.mrs,
    groupMrs: mr.groupMrs,
    mrPipeline: mr.mrPipeline,
    async history(target) {
      const { kind } = findAgent(target);
      if (kind !== 'claude' && kind !== 'codex') return { none: true };
      const { pane, before } = target;
      const kept = before === null ? cachedHistory.get(pane) : null;
      const r = history.parse(await read(history.script({ pane, kind, before, sid: kept?.sid, size: kept?.size })));
      if (r.same && kept) return kept.page;
      if (r.none || r.same) return { none: true };
      const page = { sid: r.sid, messages: r.messages || [], more: !!r.more };
      if (before === null) {
        cachedHistory.delete(pane);
        cachedHistory.set(pane, { sid: r.sid, size: r.size, page });
        if (cachedHistory.size > 20) cachedHistory.delete(cachedHistory.keys().next().value);
      }
      return page;
    },
    async summary(target) {
      if (findAgent(target).kind !== 'claude') return { none: true };
      return summary.view(await summarizer.summarize(target.pane, { fresh: target.fresh }));
    },
    async act(req) {
      const { verb, pane } = req;
      const clean = { verb, mode: 'manual', pane, text: String(req.text || ''), label: String(req.label || '') };
      if (verb === 'dispatch') {
        const project = tree().find((p) => p.session === req.session);
        if (!project || ![project.main, ...project.worktrees.map((w) => w.dir)].includes(req.dir)) throw new Error('그 프로젝트를 찾지 못했습니다');
        Object.assign(clean, { session: project.session, dir: req.dir, kind: req.kind });
      } else {
        if (!['send', 'stop', 'choose'].includes(verb) || !knownPane(pane)) throw new Error('그 AI를 찾지 못했습니다');
        const project = tree().find((p) => (typeof req.session !== 'string' || p.session === req.session) &&
          p.windows.some((w) => w.agents.some((a) => a.pane === pane)));
        const window = project?.windows.find((w) => w.agents.some((a) => a.pane === pane));
        const agent = window?.agents.find((a) => a.pane === pane);
        if (!agent) throw new Error('그 AI를 찾지 못했습니다');
        if (agent.kind === 'codex') {
          if (verb !== 'send' || req.onTyped != null) throw new Error('이 작업은 Codex에서 지원되지 않습니다');
          if (req.session !== project.session || req.window !== window.index || !/^@\d+$/.test(window.id || '')) {
            throw new Error('그 창을 찾지 못했습니다');
          }
          Object.assign(clean, { kind: 'codex', session: project.session, window: window.index, windowId: window.id });
        } else {
          if (verb === 'send' && ['clear', 'submit'].includes(req.onTyped)) Object.assign(clean, { onTyped: req.onTyped, expect: String(req.expect || '').slice(0, 4000) });
          if (verb === 'choose') Object.assign(clean, { title: req.title, question: req.question, labels: req.labels,
            ...(Array.isArray(req.ns) ? { ns: req.ns } : { n: req.n }) });
        }
      }
      const r = assist.parse(await runLong(assist.script(clean), 60_000));
      refreshAssistant();
      return { ok: !!r.ok, reason: r.reason || null, message: r.message, window: r.window ?? null,
        ...(typeof r.typed === 'string' ? { typed: r.typed.slice(0, 2000), clearable: r.clearable !== false } : {}),
        ...(typeof r.submitted === 'string' ? { submitted: true } : {}) };
    },
    async paneAdd(target) {
      const win = findWindow(target);
      if (target.provider === 'ai-flow') {
        if (target.kind !== 'claude' && target.kind !== 'codex') throw new Error('AI Flow로는 Claude나 Codex만 띄울 수 있습니다');
        const picked = await aiFlow.pick(target.kind, target.model);
        const token = await aiFlow.sessionToken(picked, target.kind);
        return hub.addAiFlowPane(target.session, win.index, picked.connection, token, target.kind, picked.model, picked.modelName);
      }
      const agents = win.agents.filter((a) => a.kind === target.kind && remote.isConfigDir(a.folder));
      const pick = agents.find((a) => a.pane === win.activePane) || agents[0];
      return hub.addAgentPane(target.session, target.window, target.kind, pick?.folder || '');
    },
    // 새 대화: Claude or Codex in a new window of a project (its folder), or first a new project ~/project/<folder>
    // made from the name typed (the PC's 프로젝트 추가: the folder from projnames.folderFor, the name kept as its 표시 이름).
    // provider 'ai-flow': that agent on the AI Flow model (checked before a new project is made).
    async chatStart({ kind, key, name, provider, model }) {
      if (!['claude', 'codex'].includes(kind)) throw new Error('Claude나 Codex를 골라 주세요');
      const picked = provider === 'ai-flow' ? await aiFlow.pick(kind, model) : null;
      // Asked before a project is made, so an AI Flow refusal leaves no empty one.
      const flowToken = picked ? await aiFlow.sessionToken(picked, kind) : null;
      let projectKey = key;
      if (name != null) {
        const clean = projnames.cleanLabel(name);
        if (!clean) throw new Error('프로젝트 이름을 넣어 주세요');
        const shown = labels();
        const same = tree().find((p) => [shown[p.key], p.key, p.name].some((n) => n && n.toLowerCase() === clean.toLowerCase()));
        if (same) throw new Error(`이미 같은 이름의 프로젝트가 있습니다(${shown[same.key] || same.name}). 목록에서 골라 주세요`);
        const taken = new Set(tree().flatMap((p) => [p.key, p.session, p.name]).flatMap((n) => [n, n.toLowerCase()]));
        const base = projnames.folderFor(clean);
        // folderFor falls back to 'project' when nothing of the name is left (no letters, digits or Hangul).
        if (base === 'project' && clean.toLowerCase() !== 'project') throw new Error('이 이름으로는 서버 폴더를 만들 수 없습니다. 영문이나 한글로 바꿔 주세요');
        projectKey = projnames.freeFolder(base, taken);
        if (!remote.isProjectName(projectKey)) throw new Error('이 이름으로는 서버 폴더를 만들 수 없습니다. 영문이나 한글로 바꿔 주세요');
        const made = (await hub.control.run(remote.newProjectScript(projectKey), 15_000)).out;
        if (/WA_ERR=exists/.test(made)) throw new Error('같은 이름의 폴더가 이미 있습니다. 다른 이름을 써 주세요');
        if (!/WA_WIN=\d+/.test(made)) throw new Error('프로젝트를 만들지 못했습니다');
        if (clean !== projectKey) await hub.setProjectName(projectKey, clean).catch(() => {}); // the project is there either way
        await hub.refresh({ scan: true });
      } else if (typeof projectKey !== 'string' || !tree().some((p) => p.key === projectKey)) {
        throw new Error('그 프로젝트를 찾지 못했습니다');
      }
      const { pr, where } = hub.agentLocation(projectKey);
      if (picked) {
        const opened = await hub.openAiFlowWindow(null, picked.connection, flowToken, { session: pr.session, main: pr.main,
          directory: where, kind, model: picked.model, modelName: picked.modelName });
        link.changed();
        return { key: projectKey, session: pr.session, window: opened.window };
      }
      const out = (await hub.control.run(remote.agentWindowScript(pr.session, pr.main, where, kind, ''), 15_000)).out;
      if (/WA_ERR=gone/.test(out)) throw new Error('그 작업 공간이 이미 닫혔습니다');
      const m = /WA_WIN=(\d+)/.exec(out);
      if (!m) throw new Error('새 창을 열지 못했습니다');
      hub.readAgentsSoon();
      await hub.refresh().catch(() => {});
      link.changed();
      return { key: projectKey, session: pr.session, window: Number(m[1]) };
    },
    paneName: (target) => hub.setPaneName(target.session, target.window, findAgent(target).pane, target.name),
    favorite({ key, on }) {
      if (!tree().some((p) => p.key === key)) throw new Error('그 프로젝트를 찾지 못했습니다');
      if (on) writeJson(starPath(key), true);
      else fs.rmSync(starPath(key), { force: true });
      link.changed();
      return true;
    },
    order({ keys }) {
      const known = tree().map((p) => p.key);
      const previous = readJson(orderPath, []);
      writeJson(orderPath, phone.projectOrder(keys, known, Array.isArray(previous) ? previous : []));
      link.changed();
      return true;
    },
    // The accounts' limits and, while linked, this month's AI Flow cost, read side by side.
    async usage({ fresh } = {}) {
      const [accounts, cost] = await Promise.all([usageAccounts(true), aiFlow.monthly({ fresh: fresh === true })]);
      return { ...accounts, aiFlow: cost };
    },
    aiFlowStatus: () => aiFlow.status(),
    aiFlowModels: ({ fresh } = {}) => aiFlow.models({ fresh }),
    aiFlowLink: ({ origin }) => aiFlow.link({ origin }),
    aiFlowUnlink: () => aiFlow.unlink(),
    async switchAccount(target) {
      if (findAgent(target).kind !== 'claude') throw new Error('Claude 계정만 바꿀 수 있습니다');
      const { r } = await usageAccounts(false);
      const pick = r.results.find((x) => x.agent.id === target.agent && x.agent.kind === 'claude');
      if (!pick) throw new Error('등록되지 않은 agent입니다');
      const folder = pick.agent.dir === '.claude' ? '' : pick.agent.dir;
      const r0 = await runLong(accountSwitch.switchScript(target.session, target.window, folder, target.mode, target.pane), 150_000);
      hub.readAgentsSoon();
      return accountSwitch.parse(r0);
    },
    async files(area) {
      const f = files.folders(profile);
      return { files: await files.listOutbox(null, profile, area), labels: { outbox: `~/${f.outbox}`, inbox: `~/${f.inbox}`, shared: `공유 폴더 ${f.shared}` } };
    },
    async download({ area, file, dest, signal, onBytes }) {
      const folders = files.folders(profile);
      const folder = area === 'shared' ? folders.shared : path.join(home, folders[area]);
      // Another member of the share can change a listing after it was read. Stream the regular file we opened.
      const source = await fs.promises.open(path.join(folder, file.name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const facts = await source.stat();
        if (!facts.isFile() || facts.size !== file.size) throw new Error('파일이 바뀌었습니다. 목록을 새로 읽어 주세요');
        const count = new Transform({ transform(chunk, _encoding, done) { onBytes(chunk.length); done(null, chunk); } });
        await pipeline(source.createReadStream({ autoClose: false }), count, fs.createWriteStream(dest, { flags: 'wx', mode: 0o600 }), { signal });
      } finally { await source.close(); }
    },
    exists: ({ paths }) => files.filesExist(null, profile, paths),
    async upload({ path: source, signal }) {
      const f = files.folders(profile);
      const ext = path.extname(source).toLowerCase();
      const folder = path.join(home, files.IMAGE_EXT.includes(ext) ? f.images : f.inbox);
      await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
      const name = path.basename(source);
      const used = new Set();
      for (;;) {
        if (signal.aborted) throw new Error('취소됨');
        const next = files.freeName(name, used);
        const dest = path.join(folder, next);
        try {
          await fs.promises.copyFile(source, dest, fs.constants.COPYFILE_EXCL);
          return { paths: [dest] };
        } catch (err) {
          if (err.code !== 'EEXIST') throw err;
          used.add(next);
        }
      }
    },
    btop: (size) => monitor.btop(size),
    btopServers: () => monitor.servers(),
  });
  link.attachSshClient(ws);
  const assistantTimer = setInterval(refreshAssistant, inspection.INTERVAL_MS);
  assistantTimer.unref();
  hub.on('status', ({ ok }) => {
    if (ok === connected) return;
    connected = ok;
    link.sendState(ws);
    if (ok) refreshAssistant();
  });
  hub.on('tree', () => { if (connected) link.changed(); });
  hub.on('notify', (notice) => {
    if (connected) link.alert({ kind: 'agent', app: notice.app, session: notice.session,
      window: notice.window, pane: notice.pane, event: notice.event, body: notice.body, at: Date.now() });
  });
  ws.once('close', () => {
    clearInterval(assistantTimer);
    aiFlow.close(); // an approval under way waits in the account for the phone's next connection
    mr.close();
    hub.close();
    for (const task of tasks) task.close();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  hub.start();
  return ws;
}

if (require.main === module) {
  const wire = startMobile();
  process.once('SIGTERM', () => wire.terminate());
  process.once('SIGHUP', () => wire.terminate());
}

/** The project order before the phone saves one: 즐겨찾기 first, then projects with a window asking, then those with a
 *  finished turn (oldest first), then by name, as the phones sort without an order (Android Model.groups). */
function defaultOrder(projects, favorites, askOf) {
  const starred = new Set(favorites);
  const rank = (p) => {
    const asks = p.windows.map((w) => askOf(w)).filter(Boolean);
    const at = asks.map((a) => a.at).filter((t) => Number(t) > 0);
    return [starred.has(p.key) ? 0 : 1, asks.some((a) => a.event !== 'stop' && Number(a.at) > 0) ? 0 : 1, at.length ? 0 : 1, at.length ? Math.min(...at) : 0];
  };
  const ranked = projects.map((p) => ({ key: p.key, name: String(p.name || ''), r: rank(p) }));
  ranked.sort((x, y) => {
    for (let i = 0; i < x.r.length; i++) if (x.r[i] !== y.r[i]) return x.r[i] - y.r[i];
    return x.name < y.name ? -1 : x.name > y.name ? 1 : 0; // code points, as Kotlin's String compare
  });
  return ranked.map((p) => p.key);
}

module.exports = { SshFrames, startMobile, defaultOrder };
