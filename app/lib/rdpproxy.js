// The local end of the in-app remote desktop: a WebSocket server on 127.0.0.1 that the page's IronRDP client
// (renderer, @devolutions/iron-remote-desktop-rdp) connects to, speaking RDCleanPath (lib/rdcleanpath.js). The
// browser side cannot open TCP, so for each connection this proxy
//   1. reads the client's RDCleanPath request (its X.224 Connection Request and the one-time token),
//   2. connects to the target the token names (never the request's destination: the page cannot pick a host),
//      writes the X.224 request and reads the server's Connection Confirm,
//   3. does the TLS handshake with the server, checks its certificate against the one kept for this session
//      (trust on first use: a new or changed certificate is asked about, see `ask`),
//   4. answers with the Connection Confirm, the certificate chain and the server address,
//   5. then relays: WebSocket binary messages -> TLS, TLS plaintext -> WebSocket.
// CredSSP (NLA) runs in the page over that relay, so the password is the page's, never this proxy's.
'use strict';
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const P = require('./rdcleanpath');

const DEFAULTS = { request: 15000, connect: 15000, x224: 10000, tls: 15000, token: 60000 };
const MAX_REQUEST = 64 * 1024; // an RDCleanPath request is a few hundred bytes
const MAX_MESSAGE = 1024 * 1024; // one WebSocket message; RDP's client-to-server PDUs are far smaller
const MAX_UNAUTHORIZED = 16; // connections not past the token check yet
const MAX_CC = 512; // the X.224 Connection Confirm is 19 bytes, a little more with extra negotiation data
const HIGH_WATER = 4 * 1024 * 1024; // bytes queued on the WebSocket before the server side is paused
const WSA = { ECONNREFUSED: 10061, ETIMEDOUT: 10060, EHOSTUNREACH: 10065, ENETUNREACH: 10051, ECONNRESET: 10054,
  ECONNABORTED: 10053, EADDRNOTAVAIL: 10049, EPIPE: 10058 };

// An Error carrying the RDCleanPath error the client gets for it.
function failure(message, err) { const e = new Error(message); e.rdcp = err; return e; }

// The RDCleanPath error of a socket error while connecting.
function connectError(err) {
  if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN' || err.code === 'EAI_FAIL') return { code: P.ERR.DNS_RESOLUTION_FAILED };
  return { code: P.ERR.TARGET_UNREACHABLE, ...(WSA[err.code] ? { wsa: WSA[err.code] } : {}) };
}

// A TLS alert number OpenSSL names in its message ("... SSL alert number 70"), if any.
const alertOf = (err) => { const m = /alert number (\d+)/.exec(String(err && err.message)); return m ? Number(m[1]) : undefined; };

// The Origin a WebSocket from the app's own page carries: the page is a file:// document, which Electron (file:
// with its extra privileges, the default) serializes as "file://"; "null" (an opaque file origin) is let in too, so
// the tab still connects should Electron serialize it so. The one-time token is the real guard: an opaque-origin
// page elsewhere would still need it. Web pages (http, https) and clients without an Origin are refused.
const appOrigin = (o) => o === 'file://' || o === 'null';

const isIp = (h) => net.isIP(String(h).replace(/^\[|\]$/g, '')) !== 0;
const cn = (name) => (name && (name.CN || name.O)) || '';

// The certificates the server sent, leaf first, as DER (getPeerCertificate(true) links each to its issuer;
// a self-signed one is its own issuer).
function chainOf(leaf) {
  const out = [];
  const seen = new Set();
  for (let c = leaf; c && c.raw && !seen.has(c.fingerprint256); c = c.issuerCertificate) {
    seen.add(c.fingerprint256);
    out.push(Buffer.from(c.raw));
  }
  return out;
}

function connectTcp(host, port, ms) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    const timer = setTimeout(() => { s.destroy(); reject(failure(`${ms / 1000}초 안에 연결되지 않았습니다`, { code: P.ERR.TARGET_UNREACHABLE, wsa: WSA.ETIMEDOUT })); }, ms);
    s.once('connect', () => { clearTimeout(timer); s.setNoDelay(true); resolve(s); });
    s.on('error', (err) => { clearTimeout(timer); reject(failure(`연결하지 못했습니다: ${err.code || err.message}`, connectError(err))); });
  });
}

// Reads one TPKT packet (the X.224 Connection Confirm) and nothing after it; the socket is paused then, for TLS.
function readConfirm(sock, ms) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const done = (err, v) => {
      clearTimeout(timer);
      sock.off('data', onData);
      sock.off('close', onClose);
      sock.off('error', onError);
      sock.pause();
      if (err) reject(err); else resolve(v);
    };
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      try {
        const n = P.tpktLength(buf);
        if (n == null) return;
        if (n > MAX_CC) throw new Error('X.224 응답이 너무 깁니다');
        if (buf.length < n) return;
        if (buf.length > n) throw new Error('X.224 응답 뒤에 데이터가 더 왔습니다');
        P.negotiation(buf); // throws when it is not a Connection Confirm
        done(null, buf);
      } catch (err) { done(failure(`RDP 서버의 응답이 올바르지 않습니다: ${err.message}`, { code: P.ERR.GENERAL })); }
    };
    const onClose = () => done(failure('RDP 서버가 연결을 끊었습니다 (X.224)', { code: P.ERR.GENERAL, wsa: WSA.ECONNRESET }));
    const onError = (err) => done(failure(`RDP 서버와의 연결 오류: ${err.code || err.message}`, { code: P.ERR.GENERAL, ...(WSA[err.code] ? { wsa: WSA[err.code] } : {}) }));
    const timer = setTimeout(() => done(failure(`${ms / 1000}초 안에 RDP 서버가 답하지 않았습니다`, { code: P.ERR.GENERAL, wsa: WSA.ETIMEDOUT })), ms);
    sock.on('data', onData);
    sock.once('close', onClose);
    sock.once('error', onError);
  });
}

// The certificate Windows makes for its RDP listener allows key encipherment only, not digital signatures. The
// app's TLS library (BoringSSL in Electron) enforces that bit, so an ECDHE_RSA handshake, where the server signs
// with that key, fails with ERR_SSL_KEY_USAGE_BIT_INCORRECT; mstsc and OpenSSL do not check it. TLS 1.2 RSA key
// exchange only enciphers with the key, so such a server is connected again offering those suites alone. They
// carry no forward secrecy, which is why they are the fallback and never the first offer.
const RSA_KEX = { maxVersion: 'TLSv1.2', ciphers: 'AES256-GCM-SHA384:AES128-GCM-SHA256:AES256-SHA:AES128-SHA' };
const keyUsageRefused = (err) => /KEY_USAGE_BIT_INCORRECT/.test(`${err && err.code} ${err && err.message}`);

// TLS as a client over the same socket. RDP servers use self-signed certificates, so the chain is not verified
// here: the caller checks the leaf's fingerprint against the kept one instead. rsaKex: offer RSA_KEX only.
function startTls(sock, host, ms, rsaKex = false) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ socket: sock, rejectUnauthorized: false, minVersion: 'TLSv1.2', ...(rsaKex ? RSA_KEX : {}), ...(isIp(host) ? {} : { servername: host }) });
    const timer = setTimeout(() => { s.destroy(); reject(failure(`${ms / 1000}초 안에 TLS 연결이 되지 않았습니다`, { code: P.ERR.TLS_HANDSHAKE_FAILED })); }, ms);
    s.once('secureConnect', () => { clearTimeout(timer); s.removeAllListeners('error'); resolve(s); });
    s.once('error', (err) => {
      clearTimeout(timer);
      const alert = alertOf(err);
      const e = failure(`TLS 연결에 실패했습니다: ${err.code || err.message}`, { code: P.ERR.TLS_HANDSHAKE_FAILED, ...(alert != null && alert < 256 ? { tls: alert } : {}) });
      e.keyUsage = keyUsageRefused(err);
      reject(e);
    });
  });
}

// opts: { knownFile: where accepted certificate fingerprints are kept (JSON { key: { fp, at } }),
//   ask(info, signal) -> Promise<boolean>: whether to trust a certificate not seen before for the session, or one
//     that changed (info: { sid, name, host, port, subject, issuer, fingerprint (SHA-256, what is kept), fingerprint1
//     (SHA-1, what Windows shows as the thumbprint), validTo, changed, unverified (the record of earlier ones was
//     unreadable) }); signal aborts when the connection ends before the answer,
//   log(line), allowOrigin(origin) -> boolean, timeouts: { request, connect, x224, tls, token } in ms,
//   connectTls(sock, host, ms, rsaKex): the TLS step, startTls unless a test stands in for it }
function createProxy(opts = {}) {
  const { WebSocketServer } = require('ws');
  const t = { ...DEFAULTS, ...(opts.timeouts || {}) };
  const log = opts.log || (() => {});
  const ask = opts.ask || (async () => false);
  const connectTls = opts.connectTls || startTls;
  const tokens = new Map(); // token -> { target, timer }
  const live = new Set(); // end(why) of each open connection
  const used = new Map(); // token -> end(why) of the connection that used it
  let unauthorized = 0;
  let wss = null;
  let port = 0;
  let knownLost = false; // the record could not be read: no earlier certificate can be confirmed this run

  // The accepted fingerprints. A file that does not parse is moved aside (.bad) and logged, not taken as empty
  // quietly: every certificate is then asked about as one that cannot be confirmed.
  const readKnown = () => {
    let text;
    try { text = fs.readFileSync(opts.knownFile, 'utf8'); } catch { return {}; }
    try {
      const v = JSON.parse(text);
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
      throw new Error('not an object');
    } catch (err) {
      knownLost = true;
      try { fs.renameSync(opts.knownFile, opts.knownFile + '.bad'); } catch { /* left in place */ }
      log(`rdp proxy: certificate record unreadable (${err.message}), moved to ${path.basename(opts.knownFile)}.bad; every certificate is asked about again`);
      return {};
    }
  };
  const writeKnown = (all) => {
    fs.mkdirSync(path.dirname(opts.knownFile), { recursive: true });
    fs.writeFileSync(opts.knownFile + '.tmp', JSON.stringify(all, null, 1));
    fs.renameSync(opts.knownFile + '.tmp', opts.knownFile);
  };

  function listen() {
    if (wss) return Promise.resolve(port);
    return new Promise((resolve, reject) => {
      const s = new WebSocketServer({
        host: '127.0.0.1', port: 0, path: '/rdp', maxPayload: MAX_MESSAGE, perMessageDeflate: false, clientTracking: false,
        verifyClient: (info) => {
          const ok = opts.allowOrigin ? !!opts.allowOrigin(info.origin) : true;
          if (!ok) log(`rdp proxy: refused a WebSocket from origin ${JSON.stringify(String(info.origin || '(none)').slice(0, 80))}`);
          return ok;
        },
      });
      s.once('listening', () => { wss = s; port = s.address().port; s.removeAllListeners('error'); s.on('error', (err) => log(`rdp proxy: ${err.message}`)); resolve(port); });
      s.once('error', reject);
      s.on('connection', handle);
    });
  }

  // A one-time token for one connection to `target`: { sid, name, host, port (the server, for the certificate
  // record and the log), connect: { host, port } (where to open TCP: the server or the local end of its tunnel),
  // onUse() (a connection presented it), onEnd() (once the connection is over, or the token expired unused or was
  // cancelled) }.
  function issue(target) {
    const token = crypto.randomBytes(32).toString('base64url');
    const timer = setTimeout(() => {
      if (tokens.get(token)?.target !== target) return;
      tokens.delete(token);
      log(`rdp proxy: ${target.sid}: not connected within ${t.token / 1000}s, dropped`);
      if (target.onEnd) target.onEnd();
    }, t.token);
    timer.unref?.();
    tokens.set(token, { target, timer });
    return token;
  }

  // The app gave up on a token (its tab closed or connects anew): unused, it goes; used, its connection ends.
  function cancel(token) {
    const entry = tokens.get(token);
    if (entry) {
      tokens.delete(token);
      clearTimeout(entry.timer);
      log(`rdp proxy: ${entry.target.sid}: cancelled before connecting`);
      if (entry.target.onEnd) entry.target.onEnd();
      return;
    }
    const end = used.get(token);
    if (end) end('cancelled by the app');
  }

  function handle(ws) {
    if (unauthorized >= MAX_UNAUTHORIZED) { ws.terminate(); log('rdp proxy: too many connections waiting for a token, one refused'); return; }
    unauthorized++;
    let authorized = false;
    const authorize = () => { if (!authorized) { authorized = true; unauthorized--; } };
    let token = null;
    let abort = null; // aborts a certificate question
    let state = 'request'; // -> connecting -> relay
    let buf = Buffer.alloc(0);
    let target = null;
    let tcp = null;
    let sec = null;
    let ended = false;
    let up = 0;
    let down = 0;
    const t0 = Date.now();
    const reqTimer = setTimeout(() => refuse({ code: P.ERR.GENERAL }, 'no request in time'), t.request);

    const end = (why) => {
      if (ended) return;
      ended = true;
      authorize(); // no longer waiting
      live.delete(end);
      if (token && used.get(token) === end) used.delete(token);
      if (abort) abort.abort();
      clearTimeout(reqTimer);
      if (sec) sec.destroy();
      if (tcp) tcp.destroy();
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1000);
      if (target) {
        log(`rdp proxy: ${target.sid} ${target.host}:${target.port} ended (${why}) after ${Math.round((Date.now() - t0) / 1000)}s, ${up} bytes up, ${down} down`);
        if (target.onEnd) { try { target.onEnd(); } catch { /* the tunnel is gone */ } }
      } else log(`rdp proxy: connection refused (${why})`);
    };
    live.add(end);
    // An error answer, then the end: ws sends the close frame after the answer.
    const refuse = (err, why) => {
      if (ended) return;
      if (ws.readyState === ws.OPEN) ws.send(P.errorPdu(err));
      end(why);
    };

    ws.on('message', (data) => {
      if (ended) return;
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (state === 'relay') {
        up += chunk.length;
        if (!sec.write(chunk)) ws.pause();
        return;
      }
      if (state !== 'request') { refuse({ code: P.ERR.GENERAL }, 'data before the answer'); return; }
      if (buf.length + chunk.length > MAX_REQUEST) { refuse({ code: P.ERR.GENERAL, http: 400 }, 'request too large'); return; }
      buf = Buffer.concat([buf, chunk]);
      let d;
      try { d = P.detect(buf); } catch (err) { refuse({ code: P.ERR.GENERAL, http: 400 }, err.message); return; }
      if (!d && buf.length < MAX_REQUEST) return;
      if (!d || d.total > MAX_REQUEST) { refuse({ code: P.ERR.GENERAL, http: 400 }, 'request too large'); return; }
      if (buf.length < d.total) return;
      if (buf.length > d.total) { refuse({ code: P.ERR.GENERAL, http: 400 }, 'data after the request'); return; }
      clearTimeout(reqTimer);
      state = 'connecting';
      let req;
      try { req = P.decode(buf); } catch (err) { refuse({ code: P.ERR.GENERAL, http: 400 }, err.message); return; }
      buf = null;
      start(req).catch((err) => refuse(err.rdcp || { code: P.ERR.GENERAL }, err.message));
    });
    ws.on('close', () => end(state === 'relay' ? 'closed by the app' : 'the app closed it before the answer'));
    ws.on('error', (err) => end(`websocket: ${err.message}`));

    async function start(req) {
      const entry = req.proxyAuth && tokens.get(req.proxyAuth);
      if (!entry) throw failure('unknown, used or expired token', { code: P.ERR.GENERAL, http: 401 });
      tokens.delete(req.proxyAuth);
      clearTimeout(entry.timer);
      token = req.proxyAuth;
      used.set(token, end);
      authorize();
      target = entry.target;
      if (target.onUse) target.onUse();
      // req.destination is the page's; the token's target is the one connected to.
      if (!req.x224) throw failure('no X.224 request', { code: P.ERR.GENERAL, http: 400 });
      // A preconnection blob (Hyper-V, load balancers) is not something work-all sends: refused, not passed on.
      if (req.pcb != null) throw failure('preconnection blob not supported', { code: P.ERR.GENERAL, http: 400 });
      // TCP, the X.224 exchange and TLS; null when the connection ended meanwhile. A server whose certificate the
      // TLS library refuses for its key usage (see RSA_KEX) is connected once more from the start.
      const open = async (rsaKex) => {
        tcp = await connectTcp(target.connect.host, target.connect.port, t.connect);
        if (ended) { tcp.destroy(); return null; }
        tcp.write(req.x224);
        const confirm = await readConfirm(tcp, t.x224);
        if (ended) return null;
        const n = P.negotiation(confirm);
        if (n.type === 'failure') throw failure(`negotiation failure ${n.code}`, { code: P.ERR.NEGOTIATION, x224: confirm });
        sec = await connectTls(tcp, target.host, t.tls, rsaKex);
        if (ended) { sec.destroy(); return null; }
        return { cc: confirm, nego: n };
      };
      let opened;
      try { opened = await open(false); } catch (err) {
        if (!err.keyUsage || ended) throw err;
        tcp.destroy();
        log(`rdp proxy: ${target.sid} ${target.host}:${target.port}: certificate not for signing (${err.message}), connecting again with RSA key exchange`);
        try { opened = await open(true); } catch (again) {
          again.message = `${again.message} (RSA 키 교환으로 다시 연결해도 실패, 처음: ${err.message})`;
          throw again;
        }
      }
      if (!opened) return;
      const { cc, nego } = opened;
      sec.on('error', (err) => end(`server: ${err.code || err.message}`));
      sec.on('close', () => end('closed by the server'));
      const leaf = sec.getPeerCertificate(true);
      if (!leaf || !leaf.raw) throw failure('the server sent no certificate', { code: P.ERR.TLS_HANDSHAKE_FAILED });
      await trust(leaf);
      if (ended) return;
      const remote = sec.remoteAddress || tcp.remoteAddress || target.connect.host;
      const addr = `${net.isIPv6(remote) ? `[${remote}]` : remote}:${sec.remotePort || target.connect.port}`;
      ws.send(P.response({ x224: cc, certChain: chainOf(leaf), serverAddr: addr }));
      state = 'relay';
      log(`rdp proxy: ${target.sid} ${target.host}:${target.port} connected (${sec.getProtocol()} ${(sec.getCipher() || {}).name || '-'}, protocol ${nego.protocol ?? '-'})`);
      let paused = false;
      sec.on('data', (d) => {
        down += d.length;
        ws.send(d, () => { if (paused && ws.bufferedAmount < HIGH_WATER / 4) { paused = false; sec.resume(); } });
        if (!paused && ws.bufferedAmount > HIGH_WATER) { paused = true; sec.pause(); }
      });
      sec.on('drain', () => ws.resume());
    }

    // Trust on first use, per session and server: the fingerprint kept for it, or the user's yes.
    async function trust(leaf) {
      const key = `${target.sid}|${target.host}:${target.port}`;
      const fp = leaf.fingerprint256;
      const known = readKnown()[key];
      if (known && known.fp === fp) return;
      const unverified = !known && knownLost;
      let yes = false;
      abort = new AbortController();
      try {
        yes = await ask({ sid: target.sid, name: target.name, host: target.host, port: target.port, subject: cn(leaf.subject), issuer: cn(leaf.issuer),
          fingerprint: fp, fingerprint1: leaf.fingerprint || '', validTo: leaf.valid_to || '', changed: !!known || unverified, unverified }, abort.signal);
      } catch { yes = false; }
      abort = null;
      if (ended) return;
      if (!yes) throw failure(known ? 'changed certificate refused' : 'certificate refused', { code: P.ERR_CERT_REFUSED });
      const all = readKnown();
      all[key] = { fp, at: new Date().toISOString() };
      try { writeKnown(all); } catch (err) { log(`rdp proxy: certificate record not written: ${err.message}`); }
    }
  }

  function close() {
    for (const end of [...live]) end('the app is closing');
    for (const [token, { target, timer }] of tokens) { clearTimeout(timer); tokens.delete(token); if (target.onEnd) target.onEnd(); }
    if (wss) { wss.close(); wss = null; }
  }

  return { listen, issue, cancel, close, url: () => `ws://127.0.0.1:${port}/rdp`, connections: () => live.size, pending: () => tokens.size };
}

module.exports = { createProxy, appOrigin, chainOf, connectError, startTls, keyUsageRefused };
