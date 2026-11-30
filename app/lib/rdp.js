// Saved Windows remote desktop sessions (kind 'rdp' in sessions.json, beside the ssh ones). One opens in a tab
// of the main area (IronRDP in the page through lib/rdpproxy.js, see main.js wa:rdp-embed), or in the
// PC's own Remote Desktop Connection (mstsc.exe /v:<address>); that window is mstsc's, so the clipboard,
// drives and monitors work as usual. The stored password goes into the Windows credential store
// as TERMSRV/<host> (mstsc reads it there; a .rdp file cannot carry it for mstsc), written by a PowerShell
// that gets it on stdin, never on a command line. A session may go through a saved ssh session instead of
// straight to the host: `ssh -N -L` to a local port, and mstsc to that port.
'use strict';
const remote = require('./remote');

const idOk = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(s);
const cleanFolder = (s) => String(s || '').split(/[\\/]+/).map((x) => x.trim()).filter(Boolean).join('/').slice(0, 120);
// An account: user, DOMAIN\user or user@domain; nothing a .rdp line or the credential store would trip on.
const userOk = (s) => /^[A-Za-z0-9._@\\ -]{0,104}$/.test(s) && !/^[\s-]/.test(s);
const SIZES = ['full', '1920x1080', '1600x900', '1366x768', '1280x720'];

function validate(input) {
  const s = input || {};
  const out = {
    id: String(s.id || ''), kind: 'rdp', name: String(s.name || '').trim().slice(0, 80), folder: cleanFolder(s.folder),
    host: String(s.host || '').trim(), port: Number(s.port) || 3389, user: String(s.user || '').trim(),
    via: String(s.via || ''), size: SIZES.includes(s.size) ? s.size : 'full', multimon: !!s.multimon,
  };
  if (!idOk(out.id)) throw new Error('세션 id가 올바르지 않습니다');
  if (!out.name) out.name = out.user ? `${out.host} (${out.user})` : out.host;
  if (!out.host) throw new Error('서버 주소를 입력하세요');
  if (!remote.isSafeHost(out.host)) throw new Error(`${out.name}: 서버 주소에 쓸 수 없는 문자가 있습니다`);
  if (!Number.isInteger(out.port) || out.port < 1 || out.port > 65535) throw new Error(`${out.name}: 포트가 범위를 벗어났습니다`);
  if (!userOk(out.user)) throw new Error(`${out.name}: 계정에 쓸 수 없는 문자가 있습니다`);
  if (out.via && !idOk(out.via)) throw new Error('터널 세션이 올바르지 않습니다');
  return out;
}

// mstsc's command line for the session: `address` is host:port, the session's or the local end of its tunnel.
// No .rdp file: Windows warns about every unsigned one ("unknown publisher", with clipboard and drives off),
// while /v connects as a typed address does. Clipboard and drives follow the PC's Remote Desktop defaults.
function mstscArgs(s, address) {
  const a = [`/v:${address}`];
  if (s.size === 'full') { a.push('/f'); if (s.multimon) a.push('/multimon'); } else {
    const [w, h] = s.size.split('x');
    a.push(`/w:${Number(w)}`, `/h:${Number(h)}`);
  }
  return a;
}

const hostOf = (address) => String(address).replace(/:\d+$/, '');
const credTarget = (address) => `TERMSRV/${hostOf(address)}`;

// ssh's arguments for the tunnel, from lib/remote.sshArgs(profile, { tty: true }): no command, no terminal,
// the forward from 127.0.0.1:local to host:port on the far side; the destination stays last.
function tunnelArgs(sshArgs, local, host, port, addr = '127.0.0.1') {
  if (!remote.isSafeHost(host)) throw new Error('서버 주소에 쓸 수 없는 문자가 있습니다');
  if (!/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr)) throw new Error('bad loopback address');
  const a = sshArgs.slice();
  const dest = a.pop();
  a[a.indexOf('-t')] = '-N';
  a.push('-o', 'ExitOnForwardFailure=yes', '-L', `${addr}:${Number(local)}:${host}:${Number(port)}`, dest);
  return a;
}

// A loopback address of a tunneled session's own (all of 127/8 is this PC): mstsc keys the saved login by
// address, so two sessions through tunnels never share one (127.0.0.1 would hand one's login to the other).
function loopbackFor(id) {
  const h = require('crypto').createHash('sha256').update(String(id)).digest();
  return `127.${h[0]}.${h[1]}.${2 + (h[2] % 250)}`;
}

// The account as the in-app client (IronRDP) takes it: DOMAIN\user -> user and domain DOMAIN; user@domain (a UPN)
// and a plain user name stay whole with no domain, as Windows takes a UPN as it is.
function splitAccount(user) {
  const u = String(user || '').trim();
  const i = u.indexOf('\\');
  return i > 0 ? { username: u.slice(i + 1), domain: u.slice(0, i) } : { username: u, domain: '' };
}

// PowerShell writing one credential (JSON { t, u, p } on stdin; p null deletes t) with CredWrite: generic, kept for this
// Windows account on this PC (what `cmdkey /generic:TERMSRV/host` does, without the password in argv).
const CRED_SCRIPT = `$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
$j = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class WaCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWrite(ref CREDENTIAL c, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredDelete(string target, int type, int flags);
  public static void Delete(string target) { CredDelete(target, 1, 0); }
  public static void Write(string target, string user, string pw) {
    var c = new CREDENTIAL(); c.Type = 1; c.TargetName = target; c.UserName = user; c.Persist = 2;
    c.CredentialBlobSize = pw.Length * 2; c.CredentialBlob = Marshal.StringToCoTaskMemUni(pw);
    try { if (!CredWrite(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
    finally { Marshal.ZeroFreeCoTaskMemUnicode(c.CredentialBlob); }
  }
}
'@
if ($null -eq $j.p) { [WaCred]::Delete($j.t) } else { [WaCred]::Write($j.t, $j.u, $j.p) }
'ok'
`;

module.exports = { validate, mstscArgs, credTarget, hostOf, tunnelArgs, loopbackFor, splitAccount, CRED_SCRIPT, SIZES };
