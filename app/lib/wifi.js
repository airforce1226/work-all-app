// Wi-Fi switching on a Windows PC (the right panel's footer): the saved Wi-Fi profiles, the networks in range with
// their signal, and `netsh wlan connect` to a saved profile. netsh's labels are localized (English, Korean, ...),
// so its output is read by its layout: indentation, `key : value` lines, numbered `SSID n` lines, `NN%` values.
'use strict';
const os = require('os');
const { wlanInterfaces, locationBlocked, IPV4 } = require('./netinfo');

// wlanapi.dll through Add-Type (C#, P/Invoke), the API the taskbar's Wi-Fi list uses:
//   Scan()      WlanScan on every Wi-Fi adapter -> how many took the request
//   Networks()  WlanGetAvailableNetworkList on every adapter, one line per network:
//               <adapter GUID> TAB <flags> TAB <signal 0-100> TAB <auth algorithm> TAB <security on> TAB <BSS type>
//               TAB <SSID bytes in hex> TAB <profile name>; "ERR TAB <code>" when a call fails (5: no location
//               access on Windows 11 24H2 and later, as netsh)
// Unlike netsh, nothing is localized, and networks with one SSID but another security type come apart (the
// taskbar shows the second as "<SSID> 2"). Struct offsets: WLAN_INTERFACE_INFO 532 bytes (GUID 16, WCHAR[256],
// state); WLAN_AVAILABLE_NETWORK 628 bytes (profile WCHAR[256] 0, SSID length 512, SSID 516, BSS type 548,
// signal 604, security 608, auth 612, flags 620); both lists start after two DWORDs.
const TYPE_CS = String.raw`using System; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class WaWlan {
  [DllImport("wlanapi.dll")] static extern int WlanOpenHandle(uint v, IntPtr r, out uint neg, out IntPtr h);
  [DllImport("wlanapi.dll")] static extern int WlanCloseHandle(IntPtr h, IntPtr r);
  [DllImport("wlanapi.dll")] static extern int WlanEnumInterfaces(IntPtr h, IntPtr r, out IntPtr list);
  [DllImport("wlanapi.dll")] static extern int WlanScan(IntPtr h, ref Guid g, IntPtr ssid, IntPtr ie, IntPtr r);
  [DllImport("wlanapi.dll")] static extern int WlanGetAvailableNetworkList(IntPtr h, ref Guid g, uint flags, IntPtr r, out IntPtr list);
  [DllImport("wlanapi.dll")] static extern void WlanFreeMemory(IntPtr p);
  static List<Guid> Ifaces(IntPtr h) {
    var o = new List<Guid>();
    IntPtr list;
    if (WlanEnumInterfaces(h, IntPtr.Zero, out list) != 0) return o;
    try {
      int count = Marshal.ReadInt32(list);
      for (int i = 0; i < count; i++) o.Add((Guid)Marshal.PtrToStructure(new IntPtr(list.ToInt64() + 8 + i * 532L), typeof(Guid)));
    } finally { WlanFreeMemory(list); }
    return o;
  }
  public static int Scan() {
    IntPtr h; uint neg; int n = 0;
    if (WlanOpenHandle(2, IntPtr.Zero, out neg, out h) != 0) return 0;
    try { foreach (Guid g in Ifaces(h)) { Guid x = g; if (WlanScan(h, ref x, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero) == 0) n++; } }
    finally { WlanCloseHandle(h, IntPtr.Zero); }
    return n;
  }
  public static string[] Networks() {
    var o = new List<string>();
    IntPtr h; uint neg;
    int e = WlanOpenHandle(2, IntPtr.Zero, out neg, out h);
    if (e != 0) { o.Add("ERR\t" + e); return o.ToArray(); }
    try {
      foreach (Guid g in Ifaces(h)) {
        Guid x = g; IntPtr nl;
        e = WlanGetAvailableNetworkList(h, ref x, 0, IntPtr.Zero, out nl);
        if (e != 0) { o.Add("ERR\t" + e); continue; }
        try {
          int n = Marshal.ReadInt32(nl);
          for (int j = 0; j < n; j++) {
            long b = nl.ToInt64() + 8 + j * 628L;
            int len = Marshal.ReadInt32(new IntPtr(b + 512));
            if (len < 0 || len > 32) len = 0;
            byte[] ssid = new byte[len];
            Marshal.Copy(new IntPtr(b + 516), ssid, 0, len);
            o.Add(g.ToString() + "\t" + Marshal.ReadInt32(new IntPtr(b + 620)) + "\t" + Marshal.ReadInt32(new IntPtr(b + 604)) + "\t"
              + Marshal.ReadInt32(new IntPtr(b + 612)) + "\t" + Marshal.ReadInt32(new IntPtr(b + 608)) + "\t" + Marshal.ReadInt32(new IntPtr(b + 548)) + "\t"
              + BitConverter.ToString(ssid).Replace("-", "") + "\t" + Marshal.PtrToStringUni(new IntPtr(b)));
          }
        } finally { WlanFreeMemory(nl); }
      }
    } finally { WlanCloseHandle(h, IntPtr.Zero); }
    return o.ToArray();
  }
}`;

// Windows PowerShell 5.1: the wlanapi type ($wt: it compiled), with scan a fresh scan and the wait it takes
// (drivers finish one within 4 seconds; without it the lists show Windows' last background scan, which can be
// minutes old, while the taskbar's list scans when it opens); the three netsh listings, each read before the
// switch to UTF-8 so PowerShell decodes them in the console code page they come in (cp949 on Korean Windows),
// with their exit codes; that code page (connect output is decoded with it); the Wi-Fi adapters (ifType 71)
// with their GUIDs; the wlanapi networks; the connection profile names (on Windows 11 without location access
// netsh gives no SSID, a Wi-Fi's profile name is usually its SSID). Virtual Wi-Fi adapters (Mobile Hotspot,
// Wi-Fi Direct: ifType 71 too) are left out, as in lib/netinfo.js. A failed compile or scan only leaves the
// wlanapi part out: netsh's networks are used then.
function listScript(scan) {
  return [
    "$ErrorActionPreference='SilentlyContinue'",
    '$cp=[Console]::OutputEncoding.CodePage',
    '$wt=$false',
    `try { Add-Type -ErrorAction Stop -TypeDefinition @'\n${TYPE_CS}\n'@\n$wt=$true } catch { }`,
    ...(scan ? ['if ($wt) { try { if ([WaWlan]::Scan() -gt 0) { Start-Sleep -Milliseconds 4000 } } catch { } }'] : []),
    '$p=(@(netsh wlan show profiles) -join "`n"); $pc=$LASTEXITCODE',
    '$n=(@(netsh wlan show networks mode=bssid) -join "`n"); $nc=$LASTEXITCODE',
    '$i=(@(netsh wlan show interfaces) -join "`n")',
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
    "$na=@(Get-NetAdapter | Where-Object { [int]$_.InterfaceType -eq 71 -and $_.Virtual -ne $true -and [string]$_.InterfaceDescription -notmatch 'Wi-Fi Direct|Virtual' -and [string]$_.Status -notin 'Disabled','Not Present' })",
    '$a=@($na | ForEach-Object { [string]$_.Name })',
    "$g=@($na | ForEach-Object { [pscustomobject]@{ name=[string]$_.Name; guid=([string]$_.InterfaceGuid).Trim('{}').ToLower() } })",
    '$w=$null; if ($wt) { try { $w=@([WaWlan]::Networks()) } catch { } }',
    '$c=@(Get-NetConnectionProfile | ForEach-Object { [pscustomobject]@{ alias=[string]$_.InterfaceAlias; name=[string]$_.Name } })',
    'ConvertTo-Json -Compress -Depth 4 -InputObject ([pscustomobject]@{ cp=$cp; profiles=[string]$p; profilesCode=$pc; networks=[string]$n; networksCode=$nc; interfaces=[string]$i; adapters=$a; guids=$g; wlan=$w; connections=$c })',
  ].join('\n');
}
const LIST_PS = listScript(false);
const SCAN_LIST_PS = listScript(true);

// DOT11_AUTH_ALGORITHM -> the name Windows shows for it.
const AUTH = { 1: 'Open', 2: 'WEP', 3: 'WPA-Enterprise', 4: 'WPA-Personal', 6: 'WPA2-Enterprise', 7: 'WPA2-Personal', 8: 'WPA3-Enterprise', 9: 'WPA3-Personal', 10: 'OWE', 11: 'WPA3-Enterprise' };

// The SSID's bytes (hex) -> text: UTF-8 when they decode as it, else latin1.
function ssidText(hex) {
  if (typeof hex !== 'string' || !/^(?:[0-9a-f]{2}){0,32}$/i.test(hex)) return '';
  const b = Buffer.from(hex, 'hex');
  let t;
  try { t = new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { t = b.toString('latin1'); }
  return str(t, 32);
}

// WaWlan.Networks() lines and the adapters' GUIDs -> [{ ssid, iface, signal, auth, authId, profile, connected }]
// per adapter, SSID and security type (a network with a saved profile also comes without one: the profile's
// entry wins), hidden and ad hoc networks left out; null when wlanapi gave nothing usable (not compiled, every
// call failed): netsh's networks are used then.
function parseWlan(lines, guids) {
  if (!Array.isArray(lines)) return null;
  const names = new Map(arr(guids).filter((x) => x && typeof x === 'object').map((x) => [str(x.guid).toLowerCase(), str(x.name)]));
  const byKey = new Map();
  let ok = lines.length === 0;
  for (const line of lines) {
    const f = String(line ?? '').split('\t');
    if (f[0] === 'ERR' || f.length < 8) continue;
    ok = true;
    const [guid, flags, q, auth, , bss, hex] = f;
    const ssid = ssidText(hex);
    if (!ssid || Number(bss) === 2) continue;
    const net = {
      ssid, iface: names.get(guid.toLowerCase()) || '', signal: Math.max(0, Math.min(100, Number(q) || 0)),
      auth: AUTH[auth] || '', authId: Number(auth) || 0, profile: str(f.slice(7).join('\t')), connected: (Number(flags) & 1) === 1,
    };
    const key = `${net.iface}\n${ssid}\n${net.authId}`;
    const o = byKey.get(key);
    if (!o) { byKey.set(key, net); continue; }
    if (!o.profile && net.profile) o.profile = net.profile;
    o.connected = o.connected || net.connected;
    o.signal = Math.max(o.signal, net.signal);
  }
  return ok ? [...byKey.values()] : null;
}

const CTRL = /[\u0000-\u001f\u007f]/;
const str = (v, max = 256) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '');
const arr = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);

// A profile or interface name that may go to netsh as `name=<it>`: 1-256 characters, no control characters, no
// double quote (netsh's own quoting), no edge spaces (they would not survive netsh's parsing). execFile passes
// it as one argument, no shell is involved.
function validName(s) {
  return typeof s === 'string' && s.length >= 1 && s.length <= 256 && !CTRL.test(s) && !s.includes('"') && s.trim() === s;
}

// The adapter a header line names: the longest known adapter name in it ("Wi-Fi 2" before "Wi-Fi").
function adapterIn(line, adapters) {
  let best = '';
  for (const a of adapters) if (a && a.length > best.length && line.includes(a)) best = a;
  return best;
}

// `netsh wlan show profiles` -> [{ name, iface }]. A section starts at an unindented line ending in ':'
// (`Profiles on interface Wi-Fi:` / `Wi-Fi 인터페이스의 프로필:`) and names its adapter; each indented
// `key : value` line under it (`All User Profile : X` / `모든 사용자 프로필 : X`) is a profile. Without a known
// adapter in the header, the English `interface X:` form is tried, else iface is '' (netsh picks the adapter).
function parseProfiles(textIn, adapters = []) {
  const out = [];
  const seen = new Set();
  let iface = '';
  for (const line of String(textIn || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) {
      const t = line.trim();
      if (t.endsWith(':')) iface = adapterIn(t, adapters) || ((/\binterface\s+(.+?)\s*:$/i.exec(t) || [])[1] || '');
      continue;
    }
    const m = /^\s+([^:]+?)\s*:\s?(.*?)\s*$/.exec(line);
    const name = m && str(m[2]);
    if (!name || seen.has(`${iface}\n${name}`)) continue;
    seen.add(`${iface}\n${name}`);
    out.push({ name, iface: str(iface) });
  }
  return out;
}

// `netsh wlan show networks mode=bssid` -> [{ ssid, iface, signal }]. An unindented `SSID n : <ssid>` line starts
// a network, another unindented `key : value` line (`Interface name : Wi-Fi` / `인터페이스 이름 : Wi-Fi`) names
// the adapter of the networks after it; the network's signal is its best BSSID's `NN%` value (null if none).
// A hidden network (empty SSID) is left out.
function parseNetworks(textIn, adapters = []) {
  const out = [];
  if (locationBlocked(textIn)) return out;
  let iface = '';
  let cur = null;
  for (const line of String(textIn || '').split(/\r?\n/)) {
    const m = /^(\s*)([^:]+?)\s*:\s?(.*?)\s*$/.exec(line);
    if (!m || !line.trim()) continue;
    const [, indent, key, val] = m;
    if (!indent) {
      if (/^\S+\s+\d+$/.test(key)) { cur = { ssid: str(val), iface, signal: null }; if (cur.ssid) out.push(cur); continue; }
      if (val) iface = adapters.find((a) => a === val) || str(val);
      cur = null;
      continue;
    }
    if (cur && /^\d{1,3}\s?%$/.test(val)) cur.signal = Math.max(cur.signal ?? 0, Math.min(100, parseInt(val, 10)));
  }
  return out;
}

// LIST_PS's JSON -> { cp, location, adapters, saved, others, error } or null.
// saved: [{ name, iface, current, inRange, signal }]: the current ones first, then the ones in range by signal,
// then by name. A saved profile is in range when a visible network on its adapter has its name as SSID (a
// profile is named after its SSID unless renamed). others: the visible networks without a saved profile, by
// signal. location: netsh withholds the networks and SSIDs (Windows 11 location access is off); saved profiles
// still list and connect, and the current one is then guessed from the connection profile names.
function parseList(out) {
  let r;
  try { r = JSON.parse(String(out).trim()); } catch { return null; }
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const api = parseWlan(r.wlan, r.guids);
  const location = !api && (locationBlocked(r.networks) || locationBlocked(r.interfaces));
  const ifaces = wlanInterfaces(r.interfaces);
  const adapters = [...new Set([...arr(r.adapters).map((a) => str(a)), ...ifaces.map((i) => str(i.name))].filter(Boolean))];
  const profiles = parseProfiles(r.profiles, adapters);
  const networks = api || parseNetworks(r.networks, adapters);
  const conns = arr(r.connections).filter((c) => c && typeof c === 'object').map((c) => ({ alias: str(c.alias), name: str(c.name) }));
  const one = adapters.length <= 1;
  const onIface = (a, b) => !a || !b || a === b || one;
  // The adapter's current profile: wlanapi's connected flag; without wlanapi its Profile line, else its SSID, else (no SSID from netsh) the Windows
  // connection profile's name on that adapter.
  const isCurrent = (p) => {
    if (api) return api.some((n) => n.connected && n.profile === p.name && onIface(p.iface, n.iface)); // wlanapi knows
    for (const i of ifaces) {
      if (!onIface(p.iface, i.name)) continue;
      if (i.profile ? i.profile === p.name : i.ssid === p.name) return true;
    }
    if (ifaces.some((i) => i.ssid)) return false;
    return conns.some((c) => c.name === p.name && (adapters.includes(c.alias) || !adapters.length) && onIface(p.iface, c.alias));
  };
  const saved = profiles.map((p) => {
    // wlanapi names a network's profile; netsh only has the SSID, which is usually the profile's name.
    const near = networks.filter((n) => (api ? n.profile === p.name : n.ssid === p.name) && onIface(p.iface, n.iface));
    return { name: p.name, iface: p.iface, current: isCurrent(p), inRange: near.length > 0, signal: near.length ? Math.max(...near.map((n) => n.signal ?? 0)) : null };
  }).sort((a, b) => (b.current - a.current) || (b.inRange - a.inRange) || ((b.signal ?? -1) - (a.signal ?? -1)) || a.name.localeCompare(b.name));
  const names = new Set(profiles.map((p) => p.name));
  const others = new Map();
  // The networks without a saved profile, once per SSID (with wlanapi per SSID and security type, so one SSID
  // under another security type than the saved one shows apart, as on the taskbar), on its strongest adapter.
  for (const n of networks) {
    if (api ? n.profile && names.has(n.profile) : names.has(n.ssid)) continue;
    const key = api ? `${n.ssid}\n${n.authId}` : n.ssid;
    const o = others.get(key);
    if (!o || (n.signal ?? -1) > (o.signal ?? -1)) others.set(key, api ? { ssid: n.ssid, iface: n.iface, signal: n.signal, auth: n.auth } : { ssid: n.ssid, iface: n.iface, signal: n.signal });
  }
  const firstLine = (t) => str(String(t || '').split(/\r?\n/).find((l) => l.trim()) || '', 200);
  const failed = Number(r.profilesCode) !== 0 && !profiles.length;
  return {
    cp: Number.isInteger(r.cp) ? r.cp : 0, location, adapters, saved,
    others: [...others.values()].sort((a, b) => (b.signal ?? -1) - (a.signal ?? -1)),
    error: failed ? firstLine(r.profiles) || 'netsh가 Wi-Fi 프로필을 주지 않았습니다' : '',
  };
}

// The console code page -> a TextDecoder label (WHATWG names; euc-kr is Windows' cp949).
const CODEPAGES = { 65001: 'utf-8', 949: 'euc-kr', 51949: 'euc-kr', 932: 'shift_jis', 936: 'gbk', 54936: 'gb18030', 950: 'big5', 866: 'ibm866', 874: 'windows-874' };
for (let c = 1250; c <= 1258; c++) CODEPAGES[c] = `windows-${c}`;

// netsh.exe's own output (Buffer) in the console code page -> text. UTF-8 that decodes cleanly is taken as is.
// Electron's ICU (full Chromium ICU, like Node's full-icu) knows euc-kr; should a build lack the code page's
// decoder, windows-1252 and then latin1 take over: the reason text may be garbled, the result is not.
// Decoder is injectable for tests.
function decodeOem(buf, cp, Decoder = TextDecoder) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf ?? ''));
  try { return new Decoder('utf-8', { fatal: true }).decode(b); } catch { /* not UTF-8, or no decoder */ }
  for (const label of [CODEPAGES[cp], 'windows-1252']) {
    if (!label) continue;
    try { return new Decoder(label).decode(b); } catch { /* this build has no such decoder */ }
  }
  return b.toString('latin1');
}

// Whether the app may connect to this profile now: a valid name, the exact [iface, name] pair the last list
// showed (last: { saved: [[iface, name]] }), and no other connect running. -> '' or the reason it may not.
function allowed(last, name, iface, busy) {
  iface = iface == null ? '' : iface;
  if (!validName(name) || (iface !== '' && !validName(iface))) return 'Wi-Fi 이름이 올바르지 않습니다';
  if (!last || !Array.isArray(last.saved) || !last.saved.some((p) => Array.isArray(p) && p[0] === iface && p[1] === name)) return '목록에 없는 네트워크입니다. 목록을 다시 열어 주세요';
  if (busy) return '다른 Wi-Fi 연결을 진행하고 있습니다';
  return '';
}

// The arguments of `netsh wlan connect` for a saved profile, on its adapter when known.
function connectArgs(name, iface) {
  if (!validName(name) || (iface && !validName(iface))) throw new Error('Wi-Fi 이름이 올바르지 않습니다');
  return ['wlan', 'connect', `name=${name}`, ...(iface ? [`interface=${iface}`] : [])];
}

// After a connect request: `netsh wlan show interfaces` text and os.networkInterfaces() -> 'connected' (on the
// profile's network with an IPv4 address), 'associated' (on it, no address yet), 'pending', or 'unknown' (netsh
// withholds the SSID without location access, so the network cannot be checked).
function connectState(textIn, name, iface, nics = {}) {
  if (locationBlocked(textIn)) return 'unknown';
  const blocks = wlanInterfaces(textIn);
  const b = iface ? blocks.find((x) => x.name === iface) : blocks.find((x) => x.profile === name || x.ssid === name);
  if (!b || !(b.profile ? b.profile === name : b.ssid === name)) return 'pending';
  const addrs = iface ? arr(nics[iface]) : arr(nics[b.name]);
  const up = addrs.some((a) => a && (a.family === 'IPv4' || a.family === 4) && !a.internal && IPV4.test(a.address) && !a.address.startsWith('169.254.'));
  return up ? 'connected' : 'associated';
}

const firstLines = (t) => str(String(t || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' '), 300);

// `netsh wlan connect` to a saved profile, then until timeoutMs after the request (wall clock) watching the
// adapter take that network and an address. run(args, timeoutMs) -> Promise<{ code, out: Buffer }> runs
// netsh.exe (execFile, no shell) and kills it after timeoutMs; a poll gets only the time left, so a hung netsh
// cannot stretch the wait. Resolves { state: 'connected' | 'requested' | 'failed', reason? }; 'requested':
// accepted, but the result cannot be seen.
async function connect({ name, iface, cp, run, nics = () => os.networkInterfaces(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, timeoutMs = 20000, stepMs = 1500 }) {
  let args;
  try { args = connectArgs(name, iface); } catch (err) { return { state: 'failed', reason: err.message }; }
  const r = await run(args, 15000);
  if (r.code !== 0) return { state: 'failed', reason: firstLines(decodeOem(r.out, cp)) || `netsh가 실패했습니다(코드 ${r.code})` };
  const deadline = now() + timeoutMs;
  let seen = false;
  for (;;) {
    const left = deadline - now();
    if (left <= 0) break;
    await sleep(Math.min(stepMs, left));
    const rest = deadline - now();
    if (rest <= 0) break;
    const s = await run(['wlan', 'show', 'interfaces'], rest); // killed at its limit: no output, still pending
    const st = connectState(decodeOem(s.out, cp), name, iface, nics());
    if (st === 'connected') return { state: 'connected' };
    if (st === 'unknown') return { state: 'requested' };
    if (st === 'associated') seen = true;
  }
  return { state: 'failed', reason: seen ? '네트워크에는 붙었지만 IP 주소를 받지 못했습니다' : `${Math.round(timeoutMs / 1000)}초 안에 연결되지 않았습니다` };
}

// Whether a remote desktop that needs the Wi-Fi `want` (edition.json rdpWifi) should offer a switch first, from
// the footer's network list (lib/netinfo.js parse: rows { name, alias, ips, wifi }). null: nothing to offer (no
// SSID set, no Wi-Fi adapter, or already on `want`). Else { want, current }: current is the connected Wi-Fi's
// name, '' when no Wi-Fi is connected (a wired PC with a Wi-Fi adapter is asked too: the rule names the Wi-Fi).
function switchFor(want, net) {
  if (!want || !Array.isArray(net)) return null;
  const wifi = net.filter((r) => r && r.wifi);
  if (!wifi.length) return null;
  const on = wifi.filter((r) => Array.isArray(r.ips) && r.ips.length);
  if (on.some((r) => r.name === want)) return null;
  return { want, current: on.length ? str(on[0].name) : '' };
}

module.exports = { switchFor, LIST_PS, SCAN_LIST_PS, parseWlan, validName, allowed, parseProfiles, parseNetworks, parseList, decodeOem, connectArgs, connectState, connect };
