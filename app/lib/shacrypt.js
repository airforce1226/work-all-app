// SHA-512 crypt ($6$, Ulrich Drepper's "Unix crypt using SHA-256 and SHA-512"), the hash /etc/shadow keeps.
// An account request (관리자에게 계정 요청) sends only this hash of the chosen password; the server sets it
// with chpasswd -e, so the password itself never leaves the PC.
'use strict';
const crypto = require('crypto');

const ITOA64 = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const ROUNDS_DEFAULT = 5000;
const ROUNDS_MIN = 1000;
const ROUNDS_MAX = 999999999;
const SALT_MAX = 16;
// The spec's byte order of the final digest: groups of three bytes, then the last one alone.
const ORDER = [[0, 21, 42], [22, 43, 1], [44, 2, 23], [3, 24, 45], [25, 46, 4], [47, 5, 26], [6, 27, 48], [28, 49, 7],
  [50, 8, 29], [9, 30, 51], [31, 52, 10], [53, 11, 32], [12, 33, 54], [34, 55, 13], [56, 14, 35], [15, 36, 57],
  [37, 58, 16], [59, 17, 38], [18, 39, 60], [40, 61, 19], [62, 20, 41]];

const sha512 = (...parts) => { const h = crypto.createHash('sha512'); for (const p of parts) h.update(p); return h.digest(); };

// `len` bytes of `block` repeated.
function repeat(block, len) {
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i += block.length) block.copy(out, i, 0, Math.min(block.length, len - i));
  return out;
}

function b64(b2, b1, b0, n) {
  let w = (b2 << 16) | (b1 << 8) | b0;
  let s = '';
  for (let i = 0; i < n; i++) { s += ITOA64[w & 0x3f]; w >>= 6; }
  return s;
}

// crypt(password, setting) for settings of the form $6$[rounds=N$]salt[$...]. -> the full hash string.
function crypt(password, setting) {
  const m = /^\$6\$(?:rounds=(\d{1,10})\$)?([^$]*)/.exec(String(setting));
  if (!m) throw new Error('not a $6$ setting');
  const custom = m[1] != null;
  const rounds = custom ? Math.min(ROUNDS_MAX, Math.max(ROUNDS_MIN, Number(m[1]))) : ROUNDS_DEFAULT;
  const salt = Buffer.from(m[2].slice(0, SALT_MAX), 'utf8');
  const pw = Buffer.from(String(password), 'utf8');

  const b = sha512(pw, salt, pw);
  const a = crypto.createHash('sha512');
  a.update(pw);
  a.update(salt);
  a.update(repeat(b, pw.length));
  for (let i = pw.length; i > 0; i >>= 1) a.update(i & 1 ? b : pw);
  let c = a.digest();

  const dp = sha512(...Array(pw.length).fill(pw));
  const p = repeat(dp, pw.length);
  const ds = sha512(...Array(16 + c[0]).fill(salt));
  const s = repeat(ds, salt.length);

  for (let r = 0; r < rounds; r++) {
    const h = crypto.createHash('sha512');
    h.update(r & 1 ? p : c);
    if (r % 3) h.update(s);
    if (r % 7) h.update(p);
    h.update(r & 1 ? c : p);
    c = h.digest();
  }

  let out = '';
  for (const [x, y, z] of ORDER) out += b64(c[x], c[y], c[z], 4);
  out += b64(0, 0, c[63], 2);
  return `$6$${custom ? `rounds=${rounds}$` : ''}${salt.toString('utf8')}$${out}`;
}

// A fresh hash of `password` with a random 16-character salt and the default rounds (what chpasswd makes).
function hash(password) {
  const bytes = crypto.randomBytes(SALT_MAX);
  let salt = '';
  for (const x of bytes) salt += ITOA64[x & 0x3f];
  return crypt(password, `$6$${salt}`);
}

// The shape server/wa-account accepts: $6$, a salt of 1-16 characters from the set, 86 hash characters. No
// rounds=: the server takes the default rounds only (hash makes those).
const HASH_RE = /^\$6\$[./0-9A-Za-z]{1,16}\$[./0-9A-Za-z]{86}$/;

module.exports = { crypt, hash, HASH_RE };
