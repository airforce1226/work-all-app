// 폰 연결: the work-all Android app talks to this PC's work-all, never to the work server. The PC is online and already
// connected to the server; the phone reaches it over Tailscale. This is the PC's end: an HTTP + WebSocket server
// listening on this PC's Tailscale address only (100.64.0.0/10), never on every interface, on PORT.
//
// Both ends prove who they are. This PC keeps an ECDSA P-256 key of its own (devices.json); its public key is in the QR.
// Pairing: 설정 > 폰 연결 shows a QR code { v, pc, name, host, port, code, pk }, good for PAIR_MS and one use. The app
// makes an ECDSA P-256 key in the Android Keystore (it never leaves the phone) and posts
// { code, name, key: SPKI base64 } to /pair. The request waits (up to ASK_MS) while 설정 asks the person at this PC,
// showing the phone's name and the fingerprint of its key (fingerprint(): the app shows the same), and is answered
// { id, pc } or refused. The device is kept until removed in 설정.
// Connecting: /ws. The PC sends { t: 'hello', v, pc, nonce, psig }: psig signs PC_PREFIX + pc + ':' + host + ':' + port +
// ':' + nonce with the PC's key, so the app (which checks it with the pk from the QR and the address it dialled) talks
// to this PC only. The app answers { t: 'auth', id, sig } within AUTH_MS, sig signing AUTH_PREFIX + pc + ':' + host +
// ':' + port + ':' + nonce with its key: bound to this PC's address, a signature cannot be relayed from elsewhere.
// Signatures are DER ECDSA over SHA-256. Nothing else is read before that. Failures and open unauthenticated sockets
// per address are limited.
// Then, PC -> phone: { t: 'state', state } (on connect and when it changes, at most once a second),
// { t: 'alert', alert } (main.js addAlert), { t: 'res', id, ok, data | error }.
// Phone -> PC: { t: 'req', id, op, ... }: op 'state'; 'screen' { session, window, pane? } (the end of that agent
// pane, else the window's active one, plain text; with since: the answer is { h, text } without the agent's input box and what is under it
// (trimScreen; view 'talk': the conversation only, talkScreen) and menu (a choice menu open at its end, menuOf, cut
// from text; null without one), or { h, same: true } when its hash h is still since, so a phone can ask every second); 'act' { req } (the 비서 executor, lib/assistact.js, with its guards: nothing reaches a pane but
// through it). One act and two screens at a time per phone, ten requests a second.
// GET /ping answers { app, v }; GET /app.apk serves the APK the PC has (for the app's own updates), when there is one.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');

const PORT = 47861;
const PAIR_MS = 5 * 60 * 1000;
const AUTH_MS = 5 * 1000;
const ASK_MS = 2 * 60 * 1000; // a pairing waits this long for the answer at the PC
const AUTH_PREFIX = 'work-all-phone-auth:';
const PC_PREFIX = 'work-all-pc-hello:';
const FAIL_LIMIT = 5; // per address and minute
const PENDING_PER_ADDR = 3; // unauthenticated sockets
const PENDING_ALL = 20;
const RATE = 10; // requests a second per phone
const PER_ADDR_HTTP = 8; // open TCP sockets per address (the phone needs one or two)
const MAX_DEVICES = 10;
const MAX_BODY = 8 * 1024;
const MAX_MSG = 16 * 1024;
const PROTOCOL = 1;

// This PC's Tailscale IPv4 address (the CGNAT range Tailscale uses), or null.
// The end of a window's screen as the phone shows it: the conversation, without the agent's input box and the lines
// under it (status line, mode and key hints, background tasks), which only take room on a phone. Claude Code: from
// the rule right above its last ❯ prompt line; Codex: from its last › prompt line. Looked for only near the end,
// so a ❯ or › in the conversation stays.
const RULE = /^\s*[─━]{10,}\s*$/;
function trimScreen(text) {
  const lines = String(text || '').split('\n');
  const from = Math.max(0, lines.length - 30);
  let cut = -1;
  for (let i = lines.length - 1; i >= from; i--) {
    if (/^\s*❯/.test(lines[i]) && i > 0 && RULE.test(lines[i - 1])) { cut = i - 1; break; }
  }
  if (cut < 0) {
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) if (/^\s*›/.test(lines[i])) { cut = i; break; }
  }
  const kept = cut < 0 ? lines : lines.slice(0, cut);
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  return kept.join('\n');
}
// The conversation only (the phone's default view): what the agent says, what was asked, and what it is doing now,
// without its tool calls, their output and diffs. A screen is cut into blocks at lines starting in column 0:
// Claude Code's ● (a tool call when ● Name( or ● plugin:agent( follows, else its own text), ❯ (a message sent to it),
// its spinner (kept only while running: … in it); Codex's • likewise. Indented lines belong to the block above,
// except Claude's grouped tool lines (Ran 2 shell commands, Read 1 file, Updated x.js …) and ⎿/└ results, which
// are dropped up to the next blank line, and so are numbered diff lines. Indented lines before the first column-0
// line belong to a block that began above the captured part: dropped. Anything else in column 0 (a shell) is kept.
const TOOL_HEAD = /^[●•] [\w.:-]+\(/;
const CODEX_TOOL = /^• (Ran|Explored|Edited|Added|Deleted|Read|Search|Searched|Listed|Waited|Called|Updated Plan|Worked for)\b/;
const GROUPED = /^\s{1,6}(Ran|Read|Reading|Searched|Searching|Listed|Wrote|Writing|Updated|Updating|Edited|Editing|Fetched|Called|Created|Running|Searched for)\b/;
const RESULT = /^\s*[⎿└]/;
const DIFF = /^\s{4,}(\d+ |\.\.\.\s*$|[+-])/;
const SPIN = /^[✻✶✳✢✽*·] /;
function talkScreen(text) {
  const out = [];
  let mode = 'block'; // 'keep' | 'block' (dropped to the next column-0 line) | 'para' (dropped to the next blank line)
  for (const line of String(text || '').split('\n')) {
    if (/^\S/.test(line)) {
      if (TOOL_HEAD.test(line) || CODEX_TOOL.test(line)) { mode = 'block'; continue; }
      if (SPIN.test(line)) { mode = 'block'; if (line.includes('…')) out.push(line); continue; }
      mode = 'keep';
      out.push(line);
      continue;
    }
    if (mode === 'block') continue;
    if (!line.trim()) { if (mode === 'para') mode = 'keep'; out.push(''); continue; }
    if (mode === 'para') continue;
    if (GROUPED.test(line) || RESULT.test(line)) { mode = 'para'; continue; }
    if (DIFF.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
const screenHash = (t) => crypto.createHash('sha256').update(t).digest('hex').slice(0, 16);

// A Claude Code choice menu at the end of a screen (a permission prompt, an AskUserQuestion), for the phone to answer
// with buttons: { title, question, options: [{ n, label, hint, typing? }], multi, start } or null. Found by its footer
// (Enter to select / Esc to cancel) in the last few lines, its numbered options above it (❯ marks the cursor; 1..k
// in order, an indented description line under one is its hint), and the rule its block starts at, at most
// MENU_ABOVE lines above option 1. title: the first line of the block (a header like "☐ 응답 코드", or "Bash command"),
// question: the rest above the options ("│ " paragraphs joined). typing: an option that opens a text box (Claude Code
// draws these in English whatever the language); pc: one that grants more than this call (MENU_PERSIST). Both are
// answered at the PC. multi: checkboxes. start: the line the block begins at.
// assistact.js parses the same way in Python (parse_menu); test/menu-fixtures.js keeps the two in step.
const MENU_FOOT = /Enter to select|^\s*Esc to cancel/;
const MENU_OPT = /^\s{0,4}(?:❯\s*)?(\d{1,2})\.\s+(.*)$/;
const MENU_TYPING = /^(Type something[.…]?|Chat about this|Other)$/;
const MENU_BOX = /^(\[[ x×✔]\]|[☐☒✔◻◼])\s/;
// Options that grant more than this one call (a rule kept for later, the rest of the session, another permission
// mode): Claude Code 2.1.334's labels such as "Yes, and don't ask again for …", "Yes, and always allow access to …",
// "Yes, for this session", "Yes, auto-accept edits", "Yes, and use auto mode". Answered at the PC only.
const MENU_PERSIST = /don['’]?t ask|always allow|allow all|auto-accept|bypass|this session|keep allowing|remember|auto mode|no further prompts|and allow|from this project|unattended|default permission/i;
const MENU_ABOVE = 40;
function menuOf(text) {
  const lines = String(text || '').split('\n').map((l) => l.replace(/\s+$/, ''));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  let foot = -1;
  for (let i = lines.length - 1, seen = 0; i >= 0 && seen < 4; i--) {
    if (!lines[i]) continue;
    seen++;
    if (MENU_FOOT.test(lines[i])) { foot = i; break; }
  }
  if (foot < 0) return null;
  const at = []; // option line indexes, bottom up
  let want = null;
  let gap = 0;
  for (let i = foot - 1; i >= 0 && want !== 0; i--) {
    const m = MENU_OPT.exec(lines[i]);
    if (!m) { if (++gap > 8) return null; continue; }
    const n = Number(m[1]);
    if (want !== null && n !== want) return null;
    at.unshift(i);
    want = n - 1;
    gap = 0;
  }
  if (want !== 0) return null;
  let start = -1;
  for (let i = at[0] - 1; i >= Math.max(0, at[0] - MENU_ABOVE); i--) if (RULE.test(lines[i])) { start = i; break; }
  if (start < 0) return null;
  const options = at.map((i, k) => {
    const label = MENU_OPT.exec(lines[i])[2].trim();
    const hint = lines.slice(i + 1, k + 1 < at.length ? at[k + 1] : foot).filter((l) => /^\s/.test(l) && l.trim() && !RULE.test(l)).map((l) => l.trim()).join(' ');
    const typing = MENU_TYPING.test(label.replace(MENU_BOX, ''));
    return { n: k + 1, label, hint, ...(typing ? { typing: true } : MENU_PERSIST.test(`${label} ${hint}`) ? { pc: true } : {}) };
  });
  const head = lines.slice(start + 1, at[0]).filter((l) => l.trim());
  const title = head.length ? head[0].trim().replace(/^[←\s]+/, '').replace(/[\s→]+$/, '').replace(/^[☐☒✔□■]\s*/, '') : '';
  let question = '';
  let bar = false;
  for (const l of head.slice(1)) {
    const isBar = /^\s*│/.test(l);
    const s = l.replace(/^\s*│/, '').trim();
    question += question ? (isBar && bar ? ' ' : '\n') + s : s;
    bar = isBar;
  }
  const multi = options.some((o) => MENU_BOX.test(o.label) || o.label.replace(MENU_BOX, '') === 'Type something') ||
    lines.slice(start, foot + 1).some((l) => /Select all that apply|to toggle/.test(l));
  return { title, question, options, multi, start };
}

function tailscaleAddress(ifaces = os.networkInterfaces()) {
  for (const list of Object.values(ifaces || {})) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      const p = String(a.address).split('.').map(Number);
      if (p.length === 4 && p[0] === 100 && p[1] >= 64 && p[1] <= 127) return a.address;
    }
  }
  return null;
}

const safeName = (s) => String(s || '').replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').trim().slice(0, 40) || '폰';

// The device store: devices.json in `dir` (the app's userData), written atomically.
class Devices {
  constructor(file) { this.file = file; this.data = null; }
  load() {
    if (this.data) return this.data;
    let d = null;
    try { d = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* none yet */ }
    if (!d || typeof d.pc !== 'string' || !Array.isArray(d.devices)) d = { pc: crypto.randomBytes(8).toString('hex'), devices: [] };
    d.devices = d.devices.filter((x) => x && typeof x.id === 'string' && typeof x.key === 'string');
    this.data = d;
    if (typeof d.pcKey !== 'string') { // this PC's own key, made once
      d.pcKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'pem', type: 'pkcs8' });
      this.save();
    }
    return d;
  }
  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  get pc() { return this.load().pc; }
  get pcPublic() { return crypto.createPublicKey(this.load().pcKey).export({ format: 'der', type: 'spki' }).toString('base64'); }
  signAsPc(text) { return crypto.sign('sha256', Buffer.from(text), this.load().pcKey).toString('base64'); }
  list() { return this.load().devices.map(({ id, name, at, last }) => ({ id, name, at, last: last || null })); }
  find(id) { return this.load().devices.find((x) => x.id === id) || null; }
  add(name, key) {
    const d = this.load();
    if (d.devices.length >= MAX_DEVICES) throw new Error('toomany');
    const dev = { id: crypto.randomBytes(9).toString('base64url'), name: safeName(name), key, at: Date.now(), last: null };
    d.devices.push(dev);
    this.save();
    return dev;
  }
  remove(id) {
    const d = this.load();
    const n = d.devices.length;
    d.devices = d.devices.filter((x) => x.id !== id);
    if (d.devices.length !== n) this.save();
    return d.devices.length !== n;
  }
  touch(id) { const x = this.find(id); if (x) { x.last = Date.now(); this.save(); } }
}

// A public key as the app sends it (SPKI DER, base64), kept only when it is an EC P-256 key.
function parseKey(b64) {
  if (typeof b64 !== 'string' || b64.length > 400) return null;
  try {
    const k = crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
    return k.asymmetricKeyType === 'ec' && k.asymmetricKeyDetails && k.asymmetricKeyDetails.namedCurve === 'prime256v1' ? k : null;
  } catch { return null; }
}

// The texts each side signs: bound to this PC, its address and the socket's nonce.
const authText = (pc, host, port, nonce) => `${AUTH_PREFIX}${pc}:${host}:${port}:${nonce}`;
const helloText = (pc, host, port, nonce) => `${PC_PREFIX}${pc}:${host}:${port}:${nonce}`;

function verify(keyB64, text, sigB64) {
  const key = parseKey(keyB64);
  if (!key || typeof sigB64 !== 'string' || sigB64.length > 200) return false;
  try { return crypto.verify('sha256', Buffer.from(text), key, Buffer.from(sigB64, 'base64')); } catch { return false; }
}

// What both screens show for a key, to compare at pairing: 8 hex digits of its SHA-256, in two groups.
function fingerprint(keyB64) {
  const h = crypto.createHash('sha256').update(Buffer.from(String(keyB64), 'base64')).digest('hex').slice(0, 8);
  return `${h.slice(0, 4)} ${h.slice(4)}`;
}

// opts: { dir, getState(), screen({ session, window }) -> Promise<string>, act(req) -> Promise<object>, apk() -> path|null,
//   log(line), name (this PC, shown in the app), host (tests: listen here instead of the Tailscale address), port }.
// Events: 'change' (status or devices changed: for 설정), 'paired' (device).
class PhoneLink extends EventEmitter {
  constructor(opts) {
    super();
    this.o = opts;
    this.devices = new Devices(path.join(opts.dir, 'phone-devices.json'));
    this.server = null;
    this.wss = null;
    this.address = null;
    this.error = null;
    this.pairing = null; // { code, until, asked: { name, key, fp, answer(ok) } | null }
    this.pending = new Map(); // address -> unauthenticated sockets
    this.clients = new Set(); // authenticated sockets
    this.fails = new Map(); // address -> [times]
    this.stateTimer = null;
  }

  status() {
    return { on: !!this.server, address: this.address, port: this.port(), error: this.error, devices: this.devices.list(),
      connected: [...this.clients].map((ws) => ws.deviceId),
      pairing: this.pairing && this.pairing.until > Date.now() ? { until: this.pairing.until, asked: this.pairing.asked ? { name: this.pairing.asked.name, fp: this.pairing.asked.fp } : null } : null };
  }

  port() { return this.server ? this.server.address().port : (this.o.port ?? PORT); }

  // Starts listening when the Tailscale address is there (again: call it when it may have changed). -> status()
  async start() {
    const host = this.o.host || tailscaleAddress();
    if (this.server && host === this.address) return this.status();
    await this.stop();
    if (!host) { this.error = 'notailscale'; this.emit('change'); return this.status(); }
    // The timeouts are checked every second (Node's default is 30 s); requestTimeout covers reading the request only,
    // not the held /pair answer. One address holds at most PER_ADDR_HTTP sockets.
    const server = http.createServer({ connectionsCheckingInterval: 1000 }, (req, res) => this.http(req, res));
    Object.assign(server, { maxConnections: 64, headersTimeout: 5000, requestTimeout: 10000, keepAliveTimeout: 5000 });
    const perAddr = new Map();
    server.on('connection', (sock) => {
      const a = sock.remoteAddress;
      const n = (perAddr.get(a) || 0) + 1;
      perAddr.set(a, n);
      sock.on('close', () => { const m = (perAddr.get(a) || 1) - 1; if (m > 0) perAddr.set(a, m); else perAddr.delete(a); });
      if (n > PER_ADDR_HTTP) sock.destroy();
    });
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG });
    server.on('upgrade', (req, sock, head) => {
      const addr = req.socket.remoteAddress;
      const all = [...this.pending.values()].reduce((a, b) => a + b, 0);
      if (req.url !== '/ws' || this.limited(addr) || (this.pending.get(addr) || 0) >= PENDING_PER_ADDR || all >= PENDING_ALL) { sock.destroy(); return; }
      wss.handleUpgrade(req, sock, head, (ws) => this.connection(ws, addr));
    });
    try {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(this.port(), host, resolve); });
    } catch (err) {
      this.error = err.code === 'EADDRINUSE' ? 'inuse' : err.code === 'EADDRNOTAVAIL' ? 'notailscale' : err.message;
      this.emit('change');
      return this.status();
    }
    Object.assign(this, { server, wss, address: host, error: null });
    this.o.log(`phone: listening on ${host}:${this.port()}`);
    this.emit('change');
    return this.status();
  }

  async stop() {
    for (const ws of this.clients) ws.terminate();
    this.clients.clear();
    if (this.wss) this.wss.close();
    if (this.server) await new Promise((r) => this.server.close(() => r()));
    Object.assign(this, { server: null, wss: null, address: null });
  }

  // A new QR code's content; the previous code is void.
  startPairing() {
    if (!this.server) throw new Error('폰 연결이 켜져 있지 않습니다');
    const code = crypto.randomBytes(18).toString('base64url');
    this.pairing = { code, until: Date.now() + PAIR_MS };
    this.emit('change');
    return { v: PROTOCOL, pc: this.devices.pc, name: safeName(this.o.name), host: this.address, port: this.port(), code, pk: this.devices.pcPublic };
  }

  cancelPairing() {
    if (this.pairing && this.pairing.asked) this.pairing.asked.answer(false);
    this.pairing = null;
    this.emit('change');
  }

  // The person at the PC said yes or no to the phone asking (status().pairing.asked).
  answerPairing(ok) {
    const asked = this.pairing && this.pairing.asked;
    if (!asked) return false;
    asked.answer(!!ok);
    return true;
  }

  removeDevice(id) {
    const ok = this.devices.remove(id);
    // At once: a socket closing gracefully still delivers messages for a while.
    for (const ws of this.clients) if (ws.deviceId === id) { this.clients.delete(ws); ws.terminate(); }
    this.emit('change');
    return ok;
  }

  limited(addr) {
    const now = Date.now();
    const list = (this.fails.get(addr) || []).filter((t) => now - t < 60000);
    if (list.length) this.fails.set(addr, list); else this.fails.delete(addr);
    return list.length >= FAIL_LIMIT;
  }

  failed(addr) { this.fails.set(addr, [...(this.fails.get(addr) || []), Date.now()]); }

  http(req, res) {
    const addr = req.socket.remoteAddress;
    const json = (code, body) => { if (res.headersSent) return; res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === '/ping') return json(200, { app: 'work-all', v: PROTOCOL });
    if (req.method === 'GET' && req.url === '/app.apk') {
      const f = this.o.apk && this.o.apk();
      if (!f || !fs.existsSync(f)) return json(404, { error: 'noapk' });
      res.writeHead(200, { 'content-type': 'application/vnd.android.package-archive', 'content-disposition': 'attachment; filename="work-all.apk"' });
      return fs.createReadStream(f).on('error', () => res.destroy()).pipe(res);
    }
    if (req.method === 'POST' && req.url === '/pair') {
      if (this.limited(addr)) return json(429, { error: 'wait' });
      this.failed(addr); // every attempt counts, a right one too: five a minute is plenty for a person
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (d) => { body += d; if (body.length > MAX_BODY) req.destroy(); });
      req.on('end', () => {
        try { this.pair(body, json); } catch (err) { this.o.log(`phone: pair: ${err.message}`); json(400, { error: 'bad' }); }
      });
      return undefined;
    }
    return json(404, { error: 'notfound' });
  }

  pair(body, json) {
    let r = null;
    try { r = JSON.parse(body); } catch { /* below */ }
    const p = this.pairing;
    const fresh = p && p.until > Date.now() && !p.asked;
    const got = Buffer.from(r && typeof r.code === 'string' ? r.code : '', 'utf8');
    const want = Buffer.from(p ? p.code : '', 'utf8');
    if (!fresh || got.length !== want.length || !crypto.timingSafeEqual(got, want)) return json(403, { error: fresh ? 'badcode' : 'nopairing' });
    if (!parseKey(r.key)) return json(400, { error: 'badkey' });
    // The code is used up now; the person at the PC decides.
    const name = safeName(r.name);
    const fp = fingerprint(r.key);
    const timer = setTimeout(() => answer(false, 'timeout'), ASK_MS);
    const answer = (ok, why = 'denied') => {
      clearTimeout(timer);
      if (this.pairing === p) this.pairing = null;
      this.emit('change');
      if (!ok) return json(403, { error: why });
      let dev;
      try { dev = this.devices.add(name, r.key); } catch { return json(409, { error: 'toomany' }); }
      this.o.log(`phone: paired ${dev.name} (${dev.id})`);
      this.emit('paired', { id: dev.id, name: dev.name });
      this.emit('change');
      return json(200, { id: dev.id, pc: this.devices.pc });
    };
    p.asked = { name, key: r.key, fp, answer };
    this.emit('pair-request', { name, fp });
    this.emit('change');
    return undefined;
  }

  connection(ws, addr) {
    this.pending.set(addr, (this.pending.get(addr) || 0) + 1);
    let counted = true;
    const uncount = () => {
      if (!counted) return;
      counted = false;
      const n = (this.pending.get(addr) || 1) - 1;
      if (n > 0) this.pending.set(addr, n); else this.pending.delete(addr);
    };
    ws.on('close', uncount);
    ws.on('error', () => {});
    const nonce = crypto.randomBytes(18).toString('base64url');
    const pc = this.devices.pc;
    const host = this.address;
    const port = this.port();
    const timer = setTimeout(() => { this.failed(addr); ws.terminate(); }, AUTH_MS);
    ws.send(JSON.stringify({ t: 'hello', v: PROTOCOL, pc, nonce, psig: this.devices.signAsPc(helloText(pc, host, port, nonce)) }));
    ws.once('message', (raw) => {
      clearTimeout(timer);
      try {
        let m = null;
        try { m = JSON.parse(String(raw)); } catch { /* below */ }
        const dev = m && m.t === 'auth' && typeof m.id === 'string' ? this.devices.find(m.id) : null;
        if (!dev || !verify(dev.key, authText(pc, host, port, nonce), m.sig)) { this.failed(addr); ws.terminate(); return; }
        uncount();
        Object.assign(ws, { deviceId: dev.id, isAlive: true, inflight: { act: 0, screen: 0 }, bucket: { at: Date.now(), n: 0 } });
        this.clients.add(ws);
        this.devices.touch(dev.id);
        this.o.log(`phone: ${dev.name} connected`);
        this.emit('change');
        ws.on('pong', () => { ws.isAlive = true; });
        ws.on('message', (data) => this.message(ws, data));
        ws.on('close', () => { this.clients.delete(ws); this.emit('change'); });
        this.sendState(ws);
      } catch (err) {
        this.o.log(`phone: connection: ${err.message}`);
        ws.terminate();
      }
    });
  }

  // Still allowed to act: the socket is a client and its device is still paired (removal drops it at once).
  alive(ws) { return this.clients.has(ws) && !!this.devices.find(ws.deviceId); }

  async message(ws, raw) {
    if (!this.alive(ws)) { ws.terminate(); return; }
    let m = null;
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (!m || m.t !== 'req') return;
    const reply = (ok, x) => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'res', id: m.id, ok, ...(ok ? { data: x } : { error: x }) }));
    const now = Date.now();
    if (now - ws.bucket.at >= 1000) ws.bucket = { at: now, n: 0 };
    if (++ws.bucket.n > RATE) return reply(false, 'busy');
    const kind = m.op === 'act' ? 'act' : m.op === 'screen' ? 'screen' : null;
    if (kind && ws.inflight[kind] >= (kind === 'act' ? 1 : 2)) return reply(false, 'busy');
    if (kind) ws.inflight[kind]++;
    try {
      if (m.op === 'state') return reply(true, await this.o.getState());
      if (m.op === 'screen') {
        const text = await this.o.screen({ session: String(m.session || ''), window: Number(m.window), pane: typeof m.pane === 'string' ? m.pane : null });
        if (typeof m.since !== 'string') return reply(true, text); // an app before trimScreen
        // An open choice menu goes as buttons (menu), not as terminal text: the screen is cut where its block starts.
        const found = menuOf(text);
        const menu = found && { title: found.title, question: found.question, options: found.options, multi: found.multi };
        const base = found ? String(text).split('\n').slice(0, found.start).join('\n') : text;
        const t = m.view === 'talk' ? talkScreen(trimScreen(base)) : trimScreen(base);
        const h = screenHash(menu ? t + '\n' + JSON.stringify(menu) : t);
        return reply(true, h === m.since ? { h, same: true } : { h, text: t, menu });
      }
      if (m.op === 'act') {
        if (!this.alive(ws)) { ws.terminate(); return undefined; }
        return reply(true, await this.o.act(m.req && typeof m.req === 'object' ? m.req : {}));
      }
      return reply(false, 'unknown');
    } catch (err) {
      return reply(false, String((err && err.message) || err));
    } finally {
      if (kind) ws.inflight[kind]--;
    }
  }

  async sendState(ws) {
    try {
      const state = await this.o.getState();
      const msg = JSON.stringify({ t: 'state', state });
      for (const c of ws ? [ws] : this.clients) if (c.readyState === 1) c.send(msg);
    } catch (err) { this.o.log(`phone: state: ${err.message}`); }
  }

  // Something the phone shows changed: the state goes out at most once a second.
  changed() {
    if (!this.clients.size || this.stateTimer) return;
    this.stateTimer = setTimeout(() => { this.stateTimer = null; this.sendState(); }, 1000);
  }

  alert(a) {
    const msg = JSON.stringify({ t: 'alert', alert: a });
    for (const c of this.clients) if (c.readyState === 1) c.send(msg);
  }

  // Keepalive: a phone that stopped answering is dropped (its app reconnects).
  heartbeat() {
    for (const ws of this.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }
}

module.exports = { PhoneLink, Devices, trimScreen, talkScreen, menuOf, tailscaleAddress, parseKey, verify, fingerprint, authText, helloText, PORT, PAIR_MS, AUTH_PREFIX, PC_PREFIX, PROTOCOL, safeName };
