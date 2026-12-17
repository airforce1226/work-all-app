// Who may use the phone link and everything Tailscale (설정 > 폰 연결 and Tailscale 준비, 앱 설치, the APK
// serving): the server accounts listed in /srv/work-all/phone-users on the work server, one per line. Kept
// until Headscale replaces Tailscale (main.js phoneAllowed). No list, an unreadable one or an empty one: nobody.
// The account is the one the ssh login lands in (id -un), read with the list in one run: the profile's ssh.user may
// be empty and come from ~/.ssh/config, so the server's own answer is the authoritative one.
'use strict';

const FILE = '/srv/work-all/phone-users';
const MAX_BYTES = 64 * 1024;
const TTL_MS = 5 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const STALE_MS = 15 * 60 * 1000;
const NAME_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;

// A POSIX login shell, no double quotes (see lib/remote.js). The list follows a marker line, so an empty file and a
// missing one differ in the log only; both allow nobody.
const command = () => `echo user=$(id -un); if [ -r ${FILE} ]; then echo WA_LIST; head -c ${MAX_BYTES} ${FILE}; else echo WA_NOLIST; fi; exit 0`;

// The file's text -> its account names: '#' starts a comment (also after a name), blank lines, CRLF and surrounding
// whitespace are fine. A line that is not one plain account name is skipped.
function parseList(text) {
  const names = [];
  for (const raw of String(text == null ? '' : text).split('\n')) {
    const line = raw.replace(/#[\s\S]*$/, '').trim(); // [\s\S]: '.' stops at a CR
    if (NAME_RE.test(line) && !names.includes(line)) names.push(line);
  }
  return names;
}

// command()'s output -> { user, names, marker }; names is null when the file is missing or unreadable. The lines are
// looked for anywhere: a login shell's .bashrc may print its own lines before them. The user= line is the last one
// before the marker, the list is what follows the marker. marker: 'WA_LIST', 'WA_NOLIST' or '' (none came).
function parseAnswer(text) {
  const lines = String(text == null ? '' : text).split('\n').map((l) => l.replace(/\r$/, ''));
  let at = lines.findIndex((l) => l === 'WA_LIST' || l === 'WA_NOLIST');
  const marker = at < 0 ? '' : lines[at];
  if (at < 0) at = lines.length;
  let user = '';
  for (let i = at - 1; i >= 0 && !user; i--) { const m = /^user=(.*)$/.exec(lines[i]); if (m) user = m[1].trim(); }
  return { user, names: marker === 'WA_LIST' ? parseList(lines.slice(at + 1).join('\n')) : null, marker };
}

// Allowed only for a known account named in a list that exists.
const decide = ({ user, names }) => !!user && Array.isArray(names) && names.includes(user);

// Why an answer allows or denies, for the log: precisely what was missing.
function reason(a) {
  if (!a.user) return 'denied: no user= line in the answer';
  if (!a.marker) return `${a.user} denied: no WA_LIST/WA_NOLIST line in the answer`;
  if (!a.names) return `${a.user} denied: ${FILE} missing or unreadable`;
  if (!a.names.length) return `${a.user} denied: ${FILE} names nobody`;
  return a.names.includes(a.user) ? `${a.user} allowed` : `${a.user} denied: not listed in ${FILE}`;
}

// Which connection an answer belongs to: profile name, host, port and the configured user, so two ssh targets never
// share one (the configured user may be empty and the same for two hosts). null for a local profile: no gate there.
function gateKey(profile) {
  if (!profile || profile.kind === 'local') return null;
  const ssh = profile.ssh || {};
  return JSON.stringify([String(profile.name || ''), String(ssh.host || ''), Number(ssh.port) || 22, String(ssh.user || '')]);
}

// One server account's answer, read again after TTL_MS (or at once with force). A failed read (server not reached)
// keeps the last answer and tries again after RETRY_MS, but only for STALE_MS of failures in a row: a removed account
// must not keep the link while the server is unreachable. Before any answer, and after that, it allows nobody.
class PhoneGate {
  constructor({ read, log = () => {}, now = Date.now, ttlMs = TTL_MS, retryMs = RETRY_MS, staleMs = STALE_MS }) {
    Object.assign(this, { read, log, now, ttlMs, retryMs, staleMs, ok: false, at: 0, wait: 0, busy: null, said: '', failedSince: 0 });
  }

  allowed() { return this.ok; }

  check({ force = false } = {}) {
    if (!force && this.at && this.now() - this.at < this.wait) return Promise.resolve(this.ok);
    if (!this.busy) {
      this.busy = Promise.resolve().then(() => this.read()).then((text) => {
        const a = parseAnswer(text);
        const why = reason(a);
        if (why !== this.said) this.log(`phone gate: ${why}`);
        Object.assign(this, { ok: decide(a), said: why, wait: this.ttlMs, failedSince: 0 });
      }, (err) => {
        this.log(`phone gate: not read: ${err.message}`);
        if (!this.failedSince) this.failedSince = this.now();
        if (this.ok && this.now() - this.failedSince >= this.staleMs) {
          this.log(`phone gate: denied: not read for ${Math.round(this.staleMs / 60000)} min`);
          Object.assign(this, { ok: false, said: '' });
        }
        this.wait = this.retryMs;
      }).then(() => {
        this.at = this.now();
        this.busy = null;
        return this.ok;
      });
    }
    return this.busy;
  }
}

module.exports = { FILE, TTL_MS, STALE_MS, command, parseList, parseAnswer, decide, reason, gateKey, PhoneGate };
