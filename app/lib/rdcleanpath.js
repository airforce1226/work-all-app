// RDCleanPath (IronRDP's crates/ironrdp-rdcleanpath): the one PDU a web RDP client and its proxy trade before the
// proxy relays raw bytes. The client cannot open TCP or do the TLS handshake with the RDP server, so it sends its
// X.224 Connection Request in the PDU; the proxy connects, does the TLS handshake and answers with the server's
// Connection Confirm, its certificate chain and address. After that the WebSocket carries the TLS plaintext.
// DER of an ASN.1 SEQUENCE with EXPLICIT context tags: every field is [n] (0xA0|n, constructed) around the
// universal encoding of its value. Pure, no I/O (test/rdcleanpath.test.js checks it against IronRDP's vectors).
'use strict';

const VERSION = 3390; // BASE_VERSION 3389 + 1
const ERR = {
  GENERAL: 1, NEGOTIATION: 2, EXPIRED: 100, NOT_YET_VALID: 101, REVOKED: 102,
  TARGET_UNREACHABLE: 103, DNS_RESOLUTION_FAILED: 104, TLS_HANDSHAKE_FAILED: 105,
};
// Codes 0x4000-0x7FFF are the proxy's own (RDCleanPath leaves them to the implementation).
const ERR_CERT_REFUSED = 0x4001; // the user did not trust the server's certificate

const T_INT = 0x02, T_OCTETS = 0x04, T_UTF8 = 0x0c, T_SEQ = 0x30;
const ctx = (n) => 0xa0 | n;

// --- encoding -------------------------------------------------------------------------------------------

function encLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const b = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) b.unshift(v & 0xff);
  return Buffer.from([0x80 | b.length, ...b]);
}
const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), encLen(body.length), body]);

// A non-negative INTEGER, minimal two's complement (a leading 0x00 when the high bit is set).
function encInt(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`RDCleanPath: bad integer ${n}`);
  const b = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) b.unshift(v & 0xff);
  if (!b.length || b[0] & 0x80) b.unshift(0);
  return tlv(T_INT, Buffer.from(b));
}
const encUtf8 = (s) => tlv(T_UTF8, Buffer.from(String(s), 'utf8'));
const field = (n, inner) => tlv(ctx(n), inner);

// pdu: { version?, error?: { code, http?, wsa?, tls? }, destination?, proxyAuth?, serverAuth?, pcb?,
//        x224?: Buffer, certChain?: Buffer[], serverAddr? }
function encode(pdu) {
  const parts = [field(0, encInt(pdu.version == null ? VERSION : pdu.version))];
  if (pdu.error) {
    const e = pdu.error;
    const inner = [field(0, encInt(e.code))];
    if (e.http != null) inner.push(field(1, encInt(e.http)));
    if (e.wsa != null) inner.push(field(2, encInt(e.wsa)));
    if (e.tls != null) inner.push(field(3, encInt(e.tls)));
    parts.push(field(1, tlv(T_SEQ, Buffer.concat(inner))));
  }
  if (pdu.destination != null) parts.push(field(2, encUtf8(pdu.destination)));
  if (pdu.proxyAuth != null) parts.push(field(3, encUtf8(pdu.proxyAuth)));
  if (pdu.serverAuth != null) parts.push(field(4, encUtf8(pdu.serverAuth)));
  if (pdu.pcb != null) parts.push(field(5, encUtf8(pdu.pcb)));
  if (pdu.x224 != null) parts.push(field(6, tlv(T_OCTETS, Buffer.from(pdu.x224))));
  if (pdu.certChain != null) parts.push(field(7, tlv(T_SEQ, Buffer.concat(pdu.certChain.map((c) => tlv(T_OCTETS, Buffer.from(c)))))));
  if (pdu.serverAddr != null) parts.push(field(9, encUtf8(pdu.serverAddr)));
  return tlv(T_SEQ, Buffer.concat(parts));
}

// The proxy's answer once the server's TLS is up.
const response = ({ x224, certChain, serverAddr }) => encode({ x224, certChain, serverAddr });
// An error answer; with code NEGOTIATION, x224 carries the server's RDP_NEG_FAILURE for the client to read.
const errorPdu = ({ code = ERR.GENERAL, http, wsa, tls, x224 } = {}) => encode({ error: { code, http, wsa, tls }, x224 });

// --- decoding -------------------------------------------------------------------------------------------

// The TLV at buf[off]: { tag, start (of the value), end } or null when buf ends before it does.
// Throws on what DER does not allow (indefinite or oversized lengths, high tag numbers).
function readTlv(buf, off) {
  if (buf.length < off + 2) return null;
  const tag = buf[off];
  if ((tag & 0x1f) === 0x1f) throw new Error('RDCleanPath: high tag numbers are not used');
  let len = buf[off + 1];
  let start = off + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0) throw new Error('RDCleanPath: indefinite length');
    if (n > 3) throw new Error('RDCleanPath: length too large');
    if (buf.length < start + n) return null;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[start + i];
    if (len < 0x80 || buf[start] === 0) throw new Error('RDCleanPath: length not in its shortest form');
    start += n;
  }
  return { tag, start, end: start + len };
}

// The TLV at buf[off] that must lie inside [off, limit).
function child(buf, off, limit) {
  const t = readTlv(buf, off);
  if (!t || t.end > limit) throw new Error('RDCleanPath: truncated');
  return t;
}

function decInt(buf, t) {
  if (t.tag !== T_INT) throw new Error('RDCleanPath: INTEGER expected');
  const b = buf.subarray(t.start, t.end);
  if (!b.length || b.length > 7) throw new Error('RDCleanPath: bad INTEGER length');
  if (b[0] & 0x80) throw new Error('RDCleanPath: negative INTEGER');
  if (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) throw new Error('RDCleanPath: INTEGER not minimal');
  let v = 0;
  for (const x of b) v = v * 256 + x;
  return v;
}

function decUtf8(buf, t) {
  if (t.tag !== T_UTF8) throw new Error('RDCleanPath: UTF8String expected');
  return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(t.start, t.end));
}

function decOctets(buf, t) {
  if (t.tag !== T_OCTETS) throw new Error('RDCleanPath: OCTET STRING expected');
  return Buffer.from(buf.subarray(t.start, t.end));
}

// The fields [n] of a SEQUENCE body [start, end), in ascending order: calls on(n, innerTlv) for each.
function fields(buf, start, end, on) {
  let off = start;
  let last = -1;
  while (off < end) {
    const f = child(buf, off, end);
    if ((f.tag & 0xe0) !== 0xa0) throw new Error('RDCleanPath: context tag expected');
    const n = f.tag & 0x1f;
    if (n <= last) throw new Error('RDCleanPath: fields out of order');
    last = n;
    const inner = child(buf, f.start, f.end);
    if (inner.end !== f.end) throw new Error('RDCleanPath: extra bytes in a field');
    on(n, inner);
    off = f.end;
  }
}

// One whole PDU (exactly buf) -> the object encode() takes.
function decode(buf) {
  const top = readTlv(buf, 0);
  if (!top || top.tag !== T_SEQ) throw new Error('RDCleanPath: SEQUENCE expected');
  if (top.end !== buf.length) throw new Error('RDCleanPath: length does not match');
  const pdu = {};
  fields(buf, top.start, top.end, (n, t) => {
    switch (n) {
      case 0: pdu.version = decInt(buf, t); break;
      case 1: {
        if (t.tag !== T_SEQ) throw new Error('RDCleanPath: error SEQUENCE expected');
        const e = {};
        fields(buf, t.start, t.end, (m, x) => {
          const key = ['code', 'http', 'wsa', 'tls'][m];
          if (!key) throw new Error(`RDCleanPath: unknown error field ${m}`);
          e[key] = decInt(buf, x);
        });
        if (e.code == null) throw new Error('RDCleanPath: error without a code');
        pdu.error = e;
        break;
      }
      case 2: pdu.destination = decUtf8(buf, t); break;
      case 3: pdu.proxyAuth = decUtf8(buf, t); break;
      case 4: pdu.serverAuth = decUtf8(buf, t); break;
      case 5: pdu.pcb = decUtf8(buf, t); break;
      case 6: pdu.x224 = decOctets(buf, t); break;
      case 7: {
        if (t.tag !== T_SEQ) throw new Error('RDCleanPath: certificate SEQUENCE expected');
        const chain = [];
        for (let off = t.start; off < t.end;) { const c = child(buf, off, t.end); chain.push(decOctets(buf, c)); off = c.end; }
        pdu.certChain = chain;
        break;
      }
      case 9: pdu.serverAddr = decUtf8(buf, t); break;
      default: throw new Error(`RDCleanPath: unknown field ${n}`);
    }
  });
  if (pdu.version == null) throw new Error('RDCleanPath: no version');
  return pdu;
}

// How long the PDU starting buf[0] is, once buf holds its header and version: { version, total }; null while more
// bytes are needed. Throws when buf does not start an RDCleanPath PDU of this version.
function detect(buf) {
  const top = readTlv(buf, 0);
  if (!top) return null;
  if (top.tag !== T_SEQ) throw new Error('RDCleanPath: not a PDU');
  const f = readTlv(buf, top.start);
  if (!f) return null;
  if (f.tag !== ctx(0)) throw new Error('RDCleanPath: no version');
  const v = readTlv(buf, f.start);
  if (!v || buf.length < v.end) return null;
  const version = decInt(buf, v);
  if (version !== VERSION) throw new Error(`RDCleanPath: version ${version} is not supported`);
  return { version, total: top.end };
}

// --- X.224 ----------------------------------------------------------------------------------------------

// The length of the TPKT packet starting buf[0] (version 3, length big-endian in bytes 2-3), null while fewer
// than 4 bytes are there.
function tpktLength(buf) {
  if (buf.length < 4) return null;
  if (buf[0] !== 3) throw new Error('not a TPKT packet');
  const n = buf.readUInt16BE(2);
  if (n < 7) throw new Error('TPKT packet too short');
  return n;
}

// What an X.224 Connection Confirm says about the negotiation: { type: 'response', protocol } (the security
// protocol the server picked: 1 TLS, 2 CredSSP, 8 CredSSP with early user auth), { type: 'failure', code }
// (RDP_NEG_FAILURE, e.g. 5 HYBRID_REQUIRED_BY_SERVER) or { type: null } without negotiation data.
function negotiation(cc) {
  if (cc.length < 7 || (cc[5] & 0xf0) !== 0xd0) throw new Error('not an X.224 Connection Confirm');
  if (cc.length < 19) return { type: null };
  if (cc[11] === 0x02) return { type: 'response', protocol: cc.readUInt32LE(15) };
  if (cc[11] === 0x03) return { type: 'failure', code: cc.readUInt32LE(15) };
  return { type: null };
}

module.exports = { VERSION, ERR, ERR_CERT_REFUSED, encode, decode, detect, response, errorPdu, tpktLength, negotiation };
