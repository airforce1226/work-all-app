// Sophos Connect VPN from the right panel's footer (Windows): the account is kept, only the one-time code is typed.
// Sophos Connect's own command line (sccli.exe, beside the client) connects: `sccli enable -n <connection>
// -u <user> -p <password><code>`. A Sophos firewall with OTP on takes the code appended to the password, the
// way the client's own password box does. `sccli disable -n <connection>` disconnects.
// sccli runs through execFile with these as arguments (no shell) and stdin closed: a missing credential makes it
// prompt, which would otherwise wait for ever. The password is on sccli's command line for the run (sccli
// reads it nowhere else), visible only to this Windows account's processes while it runs.
'use strict';
const path = require('path');

// Where the installer puts sccli.exe (32-bit client: Program Files (x86) on 64-bit Windows).
function scclis(env = process.env) {
  const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, 'C:\\Program Files (x86)', 'C:\\Program Files'].filter(Boolean);
  return [...new Set(roots.map((r) => path.win32.join(r, 'Sophos', 'Connect', 'sccli.exe')))];
}

// A connection name as Sophos Connect shows it, an account (user, user@domain, DOMAIN\user), a password and a code.
const connectionOk = (s) => typeof s === 'string' && s.length > 0 && s.length <= 128 && !/[\x00-\x1f"]/.test(s) && !/^[\s-]/.test(s);
const userOk = (s) => typeof s === 'string' && /^[A-Za-z0-9._@\\-]{1,128}$/.test(s) && !s.startsWith('-');
const passwordOk = (s) => typeof s === 'string' && s.length > 0 && s.length <= 256 && !/[\x00-\x1f]/.test(s);
const codeOk = (s) => typeof s === 'string' && /^[0-9]{4,10}$/.test(s);

// The saved account, checked: { connection, user } (the password is kept apart, encrypted).
function cleanAccount(a) {
  const s = a || {};
  const out = { connection: String(s.connection || '').trim(), user: String(s.user || '').trim() };
  if (!connectionOk(out.connection)) throw new Error('연결 이름이 올바르지 않습니다');
  if (!userOk(out.user)) throw new Error('계정에 쓸 수 없는 문자가 있습니다');
  return out;
}

// sccli's arguments. The code is appended to the password: Sophos takes "<password><OTP>" in the password field.
function enableArgs({ connection, user, password, code }) {
  if (!connectionOk(connection)) throw new Error('연결 이름이 올바르지 않습니다');
  if (!userOk(user)) throw new Error('계정에 쓸 수 없는 문자가 있습니다');
  if (!passwordOk(password)) throw new Error('비밀번호가 없습니다');
  if (!codeOk(String(code || ''))) throw new Error('2차 인증 번호는 숫자 4~10자리입니다');
  return ['enable', '-n', connection, '-u', user, '-p', password + code];
}
function disableArgs(connection) {
  if (!connectionOk(connection)) throw new Error('연결 이름이 올바르지 않습니다');
  return ['disable', '-n', connection];
}

// sccli's exit codes (Sophos Connect help: Command line interface error codes) in words.
const CODES = {
  '-1': '계정이나 비밀번호가 빠졌습니다',
  1: 'sccli가 입력을 읽지 못했습니다',
  2: '비밀번호나 인증서가 없습니다',
  14: 'VPN 서버의 응답을 읽지 못했습니다',
  101: 'VPN 서버에 요청을 보내지 못했습니다',
  120: 'VPN 서버가 응답하지 않았습니다',
  1016: '계정 정보가 필요합니다',
  1024: 'Sophos Connect에 그 이름의 연결이 없습니다',
  1101: '인증에 실패했습니다. 비밀번호나 2차 인증 번호를 확인하세요',
  9009: 'sccli를 실행하지 못했습니다',
};
// Windows exit codes are unsigned 32-bit: -1 comes back as 4294967295.
const signed = (c) => (c > 0x7fffffff ? c - 0x100000000 : c);

// The output's first lines, with anything that looks like the password or code taken out.
function firstLines(text, secrets = []) {
  let t = String(text || '');
  for (const s of secrets) if (s) t = t.split(s).join('***');
  return t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 3).join(' ').slice(0, 300);
}

// The result of a run: { code, out } -> { ok, reason? }. A killed run (timeout) has code null.
function result(r, secrets = []) {
  if (r.code === 0) return { ok: true };
  if (r.code == null) return { ok: false, reason: 'sccli가 제한 시간 안에 끝나지 않았습니다' };
  const c = signed(r.code);
  const known = CODES[c];
  const said = firstLines(r.out, secrets);
  return { ok: false, code: c, reason: known ? `${known} (코드 ${c})` : said || `sccli가 실패했습니다 (코드 ${c})`, detail: known ? said : '' };
}

// The connection names `sccli list` shows. Its layout is not documented, so any line that is not a header,
// a rule or a "no connections" note is a candidate; the names are only suggestions in the form.
function parseList(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || /^[-=_*\s]+$/.test(l) || /:$/.test(l) || /^(connections?|name|no connections?)\b/i.test(l)) continue;
    const name = l.replace(/^\d+[.)]\s*/, '').split(/\t|\s{2,}/)[0].trim();
    if (connectionOk(name) && !out.includes(name)) out.push(name);
  }
  return out.slice(0, 20);
}

// `sccli list -d`: one block per connection, "Key: value" lines (Display Name, Gateway, …, Last connect result,
// IKE state), each block under a line naming the connection. The layout is not documented beyond an example,
// so a block starts at any line that is not "Key: value" and a "Display Name" or "Name" field names it too.
// -> [{ name, fields: { 'display name': …, 'ike state': …, … }, lines: [...] }]
function parseDetails(text) {
  const blocks = [];
  let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || /^[-=_*\s]+$/.test(l) || /^connections?:?$/i.test(l)) continue;
    const kv = /^([A-Za-z][A-Za-z0-9 ._/-]{0,40}?)\s*:\s*(.*)$/.exec(l);
    if (!kv || !kv[2] && !cur) {
      cur = { name: l.replace(/^\d+[.)]\s*/, '').replace(/:$/, '').trim(), fields: {}, lines: [] };
      blocks.push(cur);
      continue;
    }
    if (!cur) { cur = { name: '', fields: {}, lines: [] }; blocks.push(cur); }
    const key = kv[1].trim().toLowerCase();
    if ((key === 'display name' || key === 'name') && !cur.name) cur.name = kv[2].trim();
    if (!(key in cur.fields)) cur.fields[key] = kv[2].trim();
    cur.lines.push(l.slice(0, 200));
  }
  return blocks.filter((b) => b.name || Object.keys(b.fields).length);
}

// The block of `connection` (by its name or display name, any case), or null.
function findDetails(blocks, connection) {
  const want = String(connection || '').trim().toLowerCase();
  return blocks.find((b) => [b.name, b.fields['display name'], b.fields.name].some((n) => n && n.trim().toLowerCase() === want)) || null;
}

// Whether a connection's block says it is up: { state: 'up' | 'down' | 'unknown', said, last }. `said` is the
// state field as sccli wrote it, `last` the last connect result as a number (0 = fine) or null. Only a state
// field that names a live tunnel counts as up; off/down/disconnected/idle/failed/none are down; anything
// else, or no state field at all, is unknown, so the app never claims a connection it cannot see.
function stateOf(block) {
  if (!block) return { state: 'unknown', said: '', last: null };
  const key = Object.keys(block.fields).find((k) => /\b(ike |ssl |tunnel |connection )?(state|status)$/.test(k) || k === 'connected');
  const said = key ? block.fields[key] : '';
  const lastRaw = block.fields['last connect result'];
  const last = lastRaw != null && /^-?\d+$/.test(lastRaw.trim()) ? signed(Number(lastRaw.trim())) : null;
  const v = said.toLowerCase();
  let state = 'unknown';
  if (key === 'connected') state = /^(1|yes|true)$/.test(v) ? 'up' : /^(0|no|false)$/.test(v) ? 'down' : 'unknown';
  else if (/\b(off|down|disconnected|not connected|idle|failed|none|inactive|disabled)\b/.test(v)) state = 'down';
  else if (/\b(established|connected|up|on|active|enabled)\b/.test(v)) state = 'up';
  return { state, said: key ? `${key}: ${said}` : '', last };
}

// A last connect result in words (the sccli codes above), or '' for 0 / none.
function lastText(last) {
  if (last == null || last === 0) return '';
  return CODES[last] ? `${CODES[last]} (코드 ${last})` : `마지막 연결 결과 코드 ${last}`;
}

// Windows PowerShell: the network adapters that are up, with their IPv4 addresses, as JSON. A Sophos Connect
// tunnel brings up an adapter of its own (named or described as Sophos), whichever way it was connected.
const ADAPTERS_PS = [
  "$ErrorActionPreference='SilentlyContinue'",
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
  "$r=@(Get-NetAdapter | Where-Object { [string]$_.Status -eq 'Up' } | ForEach-Object { [pscustomobject]@{ name=[string]$_.Name; desc=[string]$_.InterfaceDescription; " +
    "ip=@(Get-NetIPAddress -InterfaceIndex $_.ifIndex -AddressFamily IPv4 | ForEach-Object { [string]$_.IPAddress }) } })",
  'ConvertTo-Json -Compress -Depth 3 -InputObject $r',
].join('\n');

// The name of an up Sophos adapter with an IPv4 address in ADAPTERS_PS's output, or ''.
function sophosAdapter(json) {
  let list;
  try { list = JSON.parse(String(json || '').trim() || '[]'); } catch { return ''; }
  for (const a of Array.isArray(list) ? list : [list]) {
    if (!a || typeof a !== 'object') continue;
    const ips = (Array.isArray(a.ip) ? a.ip : [a.ip]).filter((x) => typeof x === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(x) && !x.startsWith('169.254.'));
    if (ips.length && /sophos/i.test(`${a.name || ''} ${a.desc || ''}`)) return String(a.name || a.desc).slice(0, 80);
  }
  return '';
}

// sccli's word and the adapter together: up when either shows a live tunnel, down when sccli says down and no
// Sophos adapter is up, else unknown.
function combine(st, adapter) {
  if (st.state === 'up' || adapter) return 'up';
  return st.state === 'down' ? 'down' : 'unknown';
}

module.exports = { ADAPTERS_PS, sophosAdapter, combine, scclis, connectionOk, userOk, passwordOk, codeOk, cleanAccount, enableArgs, disableArgs, result, parseList, firstLines, signed,
  parseDetails, findDetails, stateOf, lastText };
