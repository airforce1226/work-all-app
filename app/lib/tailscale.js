// lib/tailscale.js: the Tailscale 준비 guide in 설정 > 폰 연결 (renderer/phone.js, main.js wa:tailscale-*): where
// tailscale.exe may be on a Windows PC, what `tailscale status --json` says, and the login link `tailscale up` prints.
'use strict';
const path = require('path');

const DOWNLOAD_URL = 'https://tailscale.com/download/windows';
const WINGET_ARGS = ['install', '--id', 'Tailscale.Tailscale', '-e', '--accept-source-agreements', '--accept-package-agreements'];

// The installer's folder first, then every absolute PATH folder (a relative one would follow the current folder).
function exeCandidates(env = process.env) {
  const roots = [env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)'], 'C:\\Program Files'].filter(Boolean);
  const dirs = String(env.PATH || env.Path || '').split(';').map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter((d) => d && path.win32.isAbsolute(d));
  return [...new Set([...roots.map((r) => path.win32.join(r, 'Tailscale', 'tailscale.exe')), ...dirs.map((d) => path.win32.join(d, 'tailscale.exe'))])];
}

// The first https link on a tailscale.com host in the text (`tailscale up` prints "To authenticate, visit: ...").
// `streaming`: output still arriving, so only a link with whitespace after it counts (not one cut between chunks).
function loginUrl(text, streaming = false) {
  for (const m of String(text || '').matchAll(streaming ? /https:\/\/[^\s"'<>]+(?=\s)/g : /https:\/\/[^\s"'<>]+/g)) {
    let u;
    try { u = new URL(m[0].replace(/[.,;)]+$/, '')); } catch { continue; }
    if (u.hostname === 'tailscale.com' || u.hostname.endsWith('.tailscale.com')) return u.toString();
  }
  return null;
}

// What a failed `tailscale up` printed, for people (its English text goes to the log only).
const TRAY = '작업 표시줄의 Tailscale 아이콘에서 로그인해 주세요.';
function loginError(text) {
  const t = String(text || '');
  if (/failed to connect to local tailscale|is tailscaled running|tailscaled.*not running|connection refused|cannot find the file specified|no such file/i.test(t)) return 'Tailscale 서비스가 꺼져 있습니다. Tailscale을 실행해 주세요.';
  if (/non-default flags|--reset/i.test(t)) return `이 PC의 Tailscale 설정이 기본값과 달라 여기서는 로그인할 수 없습니다. ${TRAY}`;
  if (/access is denied|access denied|permission denied|operator/i.test(t)) return `이 Windows 계정에는 Tailscale 로그인 권한이 없습니다. ${TRAY}`;
  return `로그인하지 못했습니다. ${TRAY}`;
}

// A winget run that left no tailscale.exe -> { reason, download }: download = open the download page instead.
// r: { code, spawnErr (an error code when winget did not start), timedOut }.
function installFailure(r) {
  if (r.spawnErr === 'ENOENT') return { reason: '이 PC에 winget이 없습니다', download: true };
  if (r.spawnErr) return { reason: `winget을 실행하지 못했습니다 (${r.spawnErr})`, download: true };
  if (r.timedOut) return { reason: '설치가 아직 끝나지 않았을 수 있습니다. 잠시 뒤 다시 확인을 눌러 주세요', download: false };
  if (r.code != null && (r.code >>> 0) === 0x8A15002B) return { reason: 'Tailscale이 이미 설치되어 있지만 위치를 찾지 못했습니다', download: false };
  return { reason: `winget으로 설치하지 못했습니다 (${exitText(r.code)})`, download: true };
}

// `tailscale status --json` -> { state: Running | NeedsLogin | Stopped | ... | null, ip, account, tailnet, authUrl }.
function parseStatus(text) {
  let j = null;
  try { j = JSON.parse(String(text || '')); } catch { /* the service is not running: an error line */ }
  if (!j || typeof j !== 'object') return { state: null, ip: null, account: null, tailnet: null, authUrl: null };
  const self = j.Self && typeof j.Self === 'object' ? j.Self : {};
  const ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : Array.isArray(j.TailscaleIPs) ? j.TailscaleIPs : [];
  const users = j.User && typeof j.User === 'object' ? j.User : {};
  const u = self.UserID != null ? users[String(self.UserID)] : null;
  const str = (v) => (typeof v === 'string' && v ? v : null);
  return {
    state: str(j.BackendState),
    ip: ips.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) || null,
    account: (u && (str(u.LoginName) || str(u.DisplayName))) || null,
    tailnet: (j.CurrentTailnet && str(j.CurrentTailnet.Name)) || null,
    authUrl: loginUrl(j.AuthURL),
  };
}

// The oldest Tailscale without a known hole for every client: TS-2026-013 (2026-10-21, compromised certificates
// distrusted) is fixed in 1.104.2. Raise it when a bulletin hits the Windows client (https://tailscale.com/security-bulletins).
const MIN_VERSION = '1.104.2';
// A `tailscale version` text older than MIN_VERSION -> true; unknown or unreadable -> false (nothing to say).
function outdated(text, min = MIN_VERSION) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(text || '').trim());
  if (!m) return false;
  const want = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (Number(m[i + 1]) !== want[i]) return Number(m[i + 1]) < want[i];
  return false;
}

// `tailscale version` -> its first line ("1.76.6").
const versionOf = (text) => String(text || '').split(/\r?\n/)[0].trim().slice(0, 40) || null;

// The last line worth showing of a program's output: progress redraws (\r) and spinner-only lines left out.
function lastLine(text) {
  const lines = String(text || '').split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l && !/^[-\\|/\s]*$/.test(l));
  return lines.length ? lines[lines.length - 1].slice(0, 200) : '';
}

// A process's exit for people: null (killed by the timeout), a Windows HRESULT as hex, or the number.
const exitText = (code) => (code == null ? '시간 초과' : code < 0 || code > 0xffff ? `0x${(code >>> 0).toString(16).toUpperCase()}` : String(code));

module.exports = { MIN_VERSION, outdated, DOWNLOAD_URL, WINGET_ARGS, exeCandidates, loginUrl, loginError, installFailure, parseStatus, versionOf, lastLine, exitText };
