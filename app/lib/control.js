// One long-lived `ssh -T host sh` used for short commands (session probe, switch-client), so a click
// does not pay for a new ssh handshake. Windows OpenSSH has no ControlMaster, hence this channel.
'use strict';
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const crypto = require('crypto');

class ControlChannel extends EventEmitter {
  constructor(sshPath, args) {
    super();
    this.sshPath = sshPath;
    this.args = args;
    this.proc = null;
    this.buf = '';
    this.stderr = '';       // stderr of the current (or last) ssh process
    this.closed = false;    // close() was called: no more restarts
    this.pending = new Map(); // marker -> { resolve, reject, timer }
  }

  start() {
    if (this.proc || this.closed) return;
    this.buf = '';
    this.stderr = '';
    const p = spawn(this.sshPath, [...this.args, 'sh'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc = p;
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    // A process that was already replaced must not touch the new one (late output or exit).
    p.stdout.on('data', (d) => { if (this.proc === p) this.onData(d); });
    p.stderr.on('data', (d) => { if (this.proc === p) this.stderr = (this.stderr + d).slice(-4096); });
    p.on('error', (err) => this.stop(err, p));
    // 'close' rather than 'exit': stderr is drained by then, so the ssh error text is complete.
    p.on('close', (code) => this.stop(new Error(`ssh exited (${code}): ${this.stderr.trim().split('\n').pop() || ''}`), p));
    p.stdin.on('error', () => {});
  }

  stop(err, p = this.proc) {
    if (!p || this.proc !== p) return;
    this.proc = null;
    try { p.kill(); } catch { /* already gone */ }
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(err || new Error('closed')); }
    this.pending.clear();
    this.emit('closed', err, this.stderr);
  }

  close() {
    this.closed = true;
    this.stop(new Error('closed'));
  }

  onData(d) {
    this.buf += d;
    for (;;) {
      const m = /\n?__WA_END_([0-9a-f]{16})_(\d+)__\n/.exec(this.buf);
      if (!m) break;
      const out = this.buf.slice(0, m.index);
      this.buf = this.buf.slice(m.index + m[0].length);
      const req = this.pending.get(m[1]);
      if (!req) continue;
      this.pending.delete(m[1]);
      clearTimeout(req.timer);
      req.resolve({ code: Number(m[2]), out });
    }
  }

  // Runs a shell snippet on the server; resolves { code, out } (stdout and stderr together).
  run(script, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error('closed'));
    this.start();
    const p = this.proc;
    const id = crypto.randomBytes(8).toString('hex');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('timeout'));
        this.stop(new Error('timeout'), p); // the stream may be out of sync now; start over
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      // stdin is the command stream: commands must not read it.
      p.stdin.write(`{\n${script}\n} </dev/null 2>&1; printf '\\n__WA_END_${id}_%s__\\n' $?\n`);
    });
  }
}

module.exports = { ControlChannel };
