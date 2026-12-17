// This PC's network for the right panel's footer: its IPv4 addresses and the name of the network each
// connection is on: on Wi-Fi the SSID (netsh), else the Windows connection profile's name (a domain network's
// profile is named after the domain, not the Wi-Fi). The connection that carries the default route comes first.
'use strict';
const os = require('os');

// Windows PowerShell 5.1: connected profiles with their preferred IPv4, the lowest default-route metric of
// their interface, plus the text of `netsh wlan show interfaces` (wlanSsids reads the SSIDs from it). netsh is
// run before the switch to UTF-8, so PowerShell decodes it in the console code page it comes in. On Windows 11
// without location access netsh gives no SSID: the profile name stays. -InputObject keeps one profile an array.
const PS = [
  "$ErrorActionPreference='SilentlyContinue'",
  '$wl=(@(netsh wlan show interfaces) -join "`n")',
  // UTF-8 out: a Korean network name would otherwise come in the console code page (cp949).
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
  '$hidden=@(Get-NetAdapter | Where-Object { [string]$_.InterfaceDescription -match "^Tailscale\\b" } | ForEach-Object { [int]$_.ifIndex })',
  '$m=@{}',
  "Get-NetRoute -DestinationPrefix '0.0.0.0/0' | ForEach-Object { $v=[int]$_.RouteMetric+[int]$_.InterfaceMetric; if(-not $m.ContainsKey([int]$_.InterfaceIndex) -or $m[[int]$_.InterfaceIndex] -gt $v){ $m[[int]$_.InterfaceIndex]=$v } }",
  '$r=@(Get-NetConnectionProfile | Where-Object { [int]$_.InterfaceIndex -notin $hidden } | ForEach-Object { $i=[int]$_.InterfaceIndex; [pscustomobject]@{ name=[string]$_.Name; alias=[string]$_.InterfaceAlias; ' +
    "metric=$(if($m.ContainsKey($i)){$m[$i]}else{999999}); ip=@(Get-NetIPAddress -InterfaceIndex $i -AddressFamily IPv4 | Where-Object { $_.AddressState -eq 'Preferred' } | ForEach-Object { [string]$_.IPAddress }) } })",
  // The Wi-Fi adapters (IANA ifType 71), connected or not: their names can open the Wi-Fi switcher (lib/wifi.js).
  // Virtual ones (Mobile Hotspot, Wi-Fi Direct: also ifType 71) are left out; `-ne $true` keeps an adapter whose
  // Virtual property is missing.
  "$wa=@(Get-NetAdapter | Where-Object { [int]$_.InterfaceType -eq 71 -and $_.Virtual -ne $true -and [string]$_.InterfaceDescription -notmatch 'Wi-Fi Direct|Virtual' -and [string]$_.Status -notin 'Disabled','Not Present' } | ForEach-Object { [string]$_.Name })",
  "ConvertTo-Json -Compress -Depth 4 -InputObject ([pscustomobject]@{ profiles=$r; wlan=[string]$wl; wifi=$wa })",
].join('\n');

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const text = (v, max = 80) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '');
const tailscaleAdapter = (alias) => /^tailscale(?:\d+| tunnel)?$/i.test(text(alias));

// netsh's message when Windows 11 withholds WLAN data from apps without location access. Its text is
// localized, the Settings URI in it is not. netsh's data lines pad the key before the colon (`SSID 1 : x`,
// `    Name   : Wi-Fi`); the message's lines do not, so a network or profile named like the message is no
// match. Output with data (an `SSID n` line or an indented `key : value` line) is never blocked.
const NETSH_KV = /^\s*[^:\s][^:]*\s:(?:\s|$)/;
function locationBlocked(textIn) {
  const lines = String(textIn || '').split(/\r?\n/);
  if (lines.some((l) => NETSH_KV.test(l) && (/^\s/.test(l) || /^\S+\s+\d+\s+:/.test(l)))) return false;
  return lines.some((l) => !NETSH_KV.test(l) && /ms-settings:privacy-location|location permission|위치 권한/i.test(l));
}

// `netsh wlan show interfaces` -> [{ name, ssid, profile }]. Blocks are separated by blank lines; a block's first
// `key : value` line names the adapter (Name / 이름: the key is localized), its `SSID` line is the network
// (BSSID and AP BSSID are other keys). A disconnected adapter has no SSID line. profile: the `Profile` line
// (English or Korean label), else ''. The location-permission message has no blocks; a block of one line is
// not an adapter.
function wlanInterfaces(textIn) {
  const out = [];
  if (locationBlocked(textIn)) return out;
  let cur = null;
  let header = true;
  for (const line of String(textIn || '').split(/\r?\n/)) {
    if (!line.trim()) { cur = null; header = true; continue; }
    const m = /^\s*([^:]+?)\s*:\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    if (header) { // a header line (`...interfaces on the system:`) names nothing
      header = false;
      if (m[2]) { cur = { name: m[2], ssid: '', profile: '', values: [] }; out.push(cur); } else header = true;
      continue;
    }
    if (!cur || !m[2]) continue;
    cur.values.push(m[2]);
    if (m[1] === 'SSID') cur.ssid = m[2];
    else if (/^(profile|프로필)$/i.test(m[1])) cur.profile = m[2];
  }
  return out.filter((i) => i.values.length); // a one-line block (`Hosted network status : ...`) is no adapter
}

// `netsh wlan show interfaces` -> { adapter name: SSID }, connected adapters only.
function wlanSsids(textIn) {
  const out = {};
  for (const i of wlanInterfaces(textIn)) if (i.ssid) out[i.name] = i.ssid;
  return out;
}

// PowerShell's JSON -> [{ name, alias, ips, wifi? }], default route first; connections without an address are left
// out, except Wi-Fi adapters while none of them is connected (last, ips []). name: the SSID when the adapter is on Wi-Fi, else the profile's name.
// wifi: true on a Wi-Fi adapter's row (Windows only: the footer opens the Wi-Fi switcher from it).
function parse(out) {
  let rows;
  let ssids = {};
  const wifi = new Set();
  try { rows = JSON.parse(String(out).trim() || '[]'); } catch { return null; }
  if (rows && !Array.isArray(rows) && typeof rows === 'object' && 'profiles' in rows) {
    ssids = wlanSsids(rows.wlan);
    for (const a of [...(Array.isArray(rows.wifi) ? rows.wifi : [rows.wifi]), ...wlanInterfaces(rows.wlan).map((i) => i.name)]) if (text(a)) wifi.add(text(a));
    rows = rows.profiles;
  }
  if (!Array.isArray(rows)) rows = rows && typeof rows === 'object' ? [rows] : [];
  const list = rows
    .filter((r) => !tailscaleAdapter(r?.alias))
    .map((r) => ({
      name: text(r && Object.hasOwn(ssids, String(r.alias)) ? ssids[r.alias] : '') || text(r && r.name), alias: text(r && r.alias),
      ips: (Array.isArray(r && r.ip) ? r.ip : [r && r.ip]).filter((x) => typeof x === 'string' && IPV4.test(x) && !x.startsWith('169.254.')),
      metric: r && Number.isFinite(Number(r.metric)) ? Number(r.metric) : 999999,
    }))
    .filter((r) => r.ips.length)
    .sort((a, b) => a.metric - b.metric)
    .map(({ name, alias, ips }) => (wifi.has(alias) ? { name, alias, ips, wifi: true } : { name, alias, ips }));
  // While no Wi-Fi adapter is connected, each one is listed last without an address, so the switcher can still be
  // opened from it. Once one is connected, a second adapter (a USB dongle beside the built-in one) is left out.
  if (!list.some((r) => r.wifi)) for (const alias of wifi) {
    if (!tailscaleAdapter(alias)) list.push({ name: '', alias, ips: [], wifi: true });
  }
  return list;
}

// Without PowerShell (another OS, or it failed): the interfaces' IPv4 addresses, named by interface only.
function fromInterfaces(ifaces = os.networkInterfaces()) {
  const out = [];
  for (const [alias, list] of Object.entries(ifaces || {})) {
    if (tailscaleAdapter(alias)) continue;
    const ips = (list || []).filter((a) => a && (a.family === 'IPv4' || a.family === 4) && !a.internal && IPV4.test(a.address) && !a.address.startsWith('169.254.')).map((a) => a.address);
    if (ips.length) out.push({ name: '', alias: text(alias), ips });
  }
  return out;
}

// The PC's external addresses as one string: when it is unchanged, the network names read before still hold.
function fingerprint(ifaces = os.networkInterfaces()) {
  return fromInterfaces(ifaces).map((n) => `${n.alias}=${n.ips.join(',')}`).sort().join(';');
}

module.exports = { PS, parse, wlanSsids, wlanInterfaces, locationBlocked, fromInterfaces, fingerprint, IPV4 };
