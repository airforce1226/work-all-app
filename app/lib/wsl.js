// Pure helpers for wsl.exe (no spawning): decode its output, parse `wsl -l -v` / `wsl --version`,
// plan the install of the dedicated `work-all` distro, name the Linux user, and add the one
// .wslconfig key local mode wants. lib/localsetup.js calls these; Korean messages live there.
'use strict';

const DISTRO = 'work-all';
const IMAGE = 'Ubuntu-24.04';
const NAMED_INSTALL_MIN = '2.4.4'; // `--install <distro> --name --location` needs WSL >= 2.4.4

// wsl.exe prints its own messages as UTF-16LE (usually without BOM); output of commands run inside
// the distro is UTF-8. Telling them apart: any NUL byte (Hangul text has few NULs, so no ratio).
// keepCR: carriage returns stay (a progress bar redrawn in place, lib/localsetup.js liveLine).
function decodeWslOutput(buf, { keepCR = false } = {}) {
  if (!buf || !buf.length) return '';
  let b = buf;
  let utf16 = false;
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) { b = b.subarray(2); utf16 = true; }
  else utf16 = b.length >= 2 && b.includes(0); // UTF-8 text never holds a NUL byte
  const s = utf16 ? b.subarray(0, b.length - (b.length % 2)).toString('utf16le') : b.toString('utf8');
  const t = s.replace(/^﻿/, '');
  return keepCR ? t : t.replace(/\r/g, '');
}

// `wsl -l -v`. The header is localized, so only the column order (name, state, version) is used and
// the first line is skipped; lines that are not three columns (messages, blanks) are ignored.
function parseList(text) {
  const out = [];
  const lines = String(text || '').replace(/\r/g, '').split('\n').slice(1);
  for (const line of lines) {
    const m = /^\s*(\*)?\s*(\S+)\s+(\S+)\s+(\d+)\s*$/.exec(line);
    if (m) out.push({ name: m[2], state: m[3], version: Number(m[4]), isDefault: !!m[1] });
  }
  return out;
}

// `wsl -l -q`: one distro name per line. A message (no distributions installed) has spaces, a name never does.
function parseQuietList(text) {
  return String(text || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter((l) => /^\S+$/.test(l));
}

// `wsl --version`. Labels may be localized: line 1 = WSL, line 2 = kernel, Windows = the line with
// 10.0. (else line 4). The inbox wsl.exe has no --version: its output is help text → all null.
function parseVersion(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const dotted = (line) => {
    const m = /(\d+\.\d+\.\d+)/.exec(line || '');
    return m ? m[1] : null;
  };
  const winLine = lines.find((l) => /10\.0\./.test(l)) || lines[3];
  return { wsl: dotted(lines[0]), kernel: dotted(lines[1]), windows: dotted(winLine) };
}

function cmpVersion(a, b) {
  const x = String(a).split('.').map(Number);
  const y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

function supportsNamedInstall(v) {
  return !!(v && v.wsl && cmpVersion(v.wsl, NAMED_INSTALL_MIN) >= 0);
}

const RESERVED = new Set(['root', 'admin', 'daemon', 'bin', 'sys', 'nobody', 'ubuntu']);

// Linux user for the distro, from the Windows user name.
function linuxUserName(windowsName) {
  const s = String(windowsName || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').replace(/^[^a-z_]+/, '').slice(0, 32);
  return !s || RESERVED.has(s) ? 'work' : s;
}

// Names tried, in order, when the one from the Windows user name belongs to a system account of the distro.
const USER_FALLBACKS = ['work', 'workall'];

// `id -u <name>` output: a system account (below 1000, or the reserved range from 60000 where nobody lives) is never
// used as the person's account. No number (no such user, an error): false.
function isSystemUid(text) {
  const m = /^\s*(\d+)\s*$/m.exec(String(text || ''));
  if (!m) return false;
  const uid = Number(m[1]);
  return uid < 1000 || uid >= 60000;
}

// /etc/wsl.conf of the work-all distro: the person's account as the default, no systemd, and Windows interop on
// (agents may still start Windows programs) without the Windows PATH, so a Windows claude/codex/node never shadows
// the Linux one.
function wslConf(user) {
  return `[user]\ndefault=${user}\n\n[boot]\nsystemd=false\n\n[interop]\nenabled=true\nappendWindowsPath=false\n`;
}
const hasNoWindowsPath = (text) => /^[ \t]*appendWindowsPath[ \t]*=[ \t]*false[ \t]*\r?$/mi.test(String(text || ''));

// A .wslconfig mergeWslConfig may rewrite: UTF-8 text (a BOM is fine). One saved as UTF-16 (Notepad's "Unicode",
// either BOM) or holding any NUL byte would be damaged by a UTF-8 read and write, so it is left alone.
function wslConfigIsText(buf) {
  if (!buf || !buf.length) return true;
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) return false;
  return !buf.includes(0);
}

// Add autoMemoryReclaim under [experimental] unless some section already has the key.
function mergeWslConfig(text, setting = 'gradual') {
  const src = String(text || '');
  if (/^[ \t]*autoMemoryReclaim[ \t]*=/mi.test(src)) return { text: src, changed: false };
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const line = `autoMemoryReclaim=${setting}`;
  const head = /^[ \t]*\[experimental\][ \t]*\r?\n?/mi.exec(src);
  if (head) {
    const at = head.index + head[0].length;
    const pre = head[0].endsWith('\n') ? '' : eol;
    return { text: `${src.slice(0, at)}${pre}${line}${eol}${src.slice(at)}`, changed: true };
  }
  const sep = !src ? '' : (src.endsWith('\n') ? eol : eol + eol);
  return { text: `${src}${sep}[experimental]${eol}${line}${eol}`, changed: true };
}

// argv lists, file first ('wsl.exe'; the caller substitutes its full path). Without named install the
// caller downloads and checksums `rootfs` first.
function installCommands({ supportsNamed, location, rootfs }) {
  if (supportsNamed) return [['wsl.exe', '--install', IMAGE, '--name', DISTRO, '--location', location, '--no-launch']];
  return [['wsl.exe', '--import', DISTRO, location, rootfs, '--version', '2']];
}

// One table, first match wins.
const ERRORS = [
  ['reboot', /ERROR_SUCCESS_REBOOT_REQUIRED|0x80070bc2|restart|reboot/i],
  ['virtualization', /HCS_E_HYPERV_NOT_INSTALLED|0x80370102|0x80370101|HCS_E_SERVICE_NOT_AVAILABLE|virtualization/i],
  ['feature', /WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED|ERROR_LINUX_SUBSYSTEM_NOT_PRESENT|0x8007019e|0x8004032d|0x80370114/i],
  ['notfound', /WSL_E_DISTRO_NOT_FOUND|0x80040303/i],
  ['exists', /ERROR_ALREADY_EXISTS|0x800700b7/i],
];

function errorOf(text) {
  const s = String(text || '');
  const hit = ERRORS.find(([, re]) => re.test(s));
  return hit ? hit[0] : null;
}

// --- opening a path of the distro from Windows (Explorer, VS Code) ---
// A Linux path the page may ask to open: the account's home or a Windows drive (/mnt/<x>/...), no control
// characters, no .. segment, none of " % ! (VS Code is started through cmd.exe, where they are not literal), and no
// \ or : (Windows reads them as a path separator and a drive or stream, so ..\.. would leave the home).
function checkLinuxPath(p, user) {
  const bad = () => new Error('열 수 없는 경로입니다');
  if (typeof p !== 'string' || typeof user !== 'string' || !/^[a-z_][a-z0-9_-]*$/.test(user)) throw bad();
  if (/[\u0000-\u001f\u007f"%!\\:]/.test(p) || p.split('/').includes('..')) throw bad();
  const home = `/home/${user}`;
  if (p !== home && !p.startsWith(home + '/') && !/^\/mnt\/[^/]+/.test(p)) throw bad();
  return p;
}

// Whether a checked path is a folder (through the hub's control channel): Explorer opens a folder, while a file
// would run its default program.
const dirCheckScript = (p) => `if [ -d '${p.replace(/'/g, "'\\''")}' ]; then echo WA_DIR=1; else echo WA_DIR=0; fi\n`;
const parseDirCheck = (out) => /^WA_DIR=1\r?$/m.test(String(out || ''));

// \\wsl.localhost\work-all\home\<user>\... for a checked Linux path.
const explorerPath = (p) => `\\\\wsl.localhost\\${DISTRO}${p.replace(/\//g, '\\')}`;

// VS Code's code.cmd: on PATH first, then the per-user and the machine-wide install folders. -> path or null.
function findVscode({ env = process.env, exists = require('fs').existsSync } = {}) {
  const win = require('path').win32;
  const dirs = String(env.PATH || env.Path || '').split(';').map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  if (env.LOCALAPPDATA) dirs.push(win.join(env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'bin'));
  if (env.ProgramFiles) dirs.push(win.join(env.ProgramFiles, 'Microsoft VS Code', 'bin'));
  for (const d of dirs) {
    const f = win.join(d, 'code.cmd');
    try { if (exists(f)) return f; } catch { /* unreadable folder */ }
  }
  return null;
}

// cmd.exe's arguments for `code --remote wsl+work-all <path>` (a .cmd needs cmd.exe): /v:off keeps ! literal, /s
// strips only the outer quotes, and both the program and the path stay quoted (checkLinuxPath keeps " out).
function vscodeArgs(codeCmd, linuxPath) {
  return ['/d', '/v:off', '/s', '/c', `""${codeCmd}" --remote wsl+${DISTRO} "${linuxPath}""`];
}

// --- Windows 폴더 추가: a folder of the PC's drives linked into ~/project as a project ---
// The picker's C:\x\y as the distro's /mnt/c/x/y. A drive root, a UNC or \\wsl.localhost path, a relative path, a
// . or .. segment or a control character (a newline included) gives null. Any other character a Windows folder name
// allows (Hangul, spaces, quotes) passes: the path only reaches a shell single-quoted (linkScript).
function windowsToWslPath(p) {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(typeof p === 'string' ? p : '');
  if (!m || /[\u0000-\u001f\u007f]/.test(m[2])) return null;
  const parts = m[2].split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.includes('..') || parts.includes('.')) return null;
  return `/mnt/${m[1].toLowerCase()}/${parts.join('/')}`;
}

// Back the other way for Explorer: /mnt/c/x/y as C:\x\y (a folder of a linked project opens as the Windows folder
// itself, not through the Linux link). Anything not under /mnt/<drive>/ gives null.
function wslToWindowsPath(p) {
  const m = /^\/mnt\/([a-z])(\/.*)?$/.exec(typeof p === 'string' ? p : '');
  if (!m || /[\u0000-\u001f\u007f]/.test(p) || (m[2] || '').split('/').includes('..')) return null;
  return `${m[1].toUpperCase()}:\\${(m[2] || '').split('/').filter(Boolean).join('\\')}`;
}

// A checked folder with its symlinks resolved (WA_REAL=<path>), through the hub's control channel.
const realPathScript = (p) => `(cd -P -- '${p.replace(/'/g, "'\\''")}' 2>/dev/null && printf 'WA_REAL=%s\\n' "$(pwd -P)")\n`;
const parseRealPath = (out) => { const m = /^WA_REAL=(\/[^\r\n]*)\r?$/m.exec(String(out || '')); return m ? m[1] : null; };

// The link's name under ~/project: the folder's own name when it is a valid project name (the tree shows the
// resolved folder's name, so the two then match), else the name 프로젝트 추가 would make of it.
function linkFolderName(target) {
  const base = String(target || '').split('/').filter(Boolean).pop() || '';
  if (require('./remote').isProjectName(base)) return base;
  const pn = require('./projnames');
  return pn.folderFor(pn.cleanLabel(base));
}

// ln -s -- <target> ~/project/<name>, never over something already there (a link included). Prints WA_LINK=ok, or
// WA_ERR=exists / WA_ERR=missing (the target is not a folder). In a subshell: the control channel is one long sh.
function linkScript(target, name) {
  if (!require('./remote').isProjectName(name)) throw new Error('link name has characters outside the safe set');
  const t = `'${String(target).replace(/'/g, "'\\''")}'`;
  return `(d="$HOME/project/${name}"\n` +
    'if [ -e "$d" ] || [ -L "$d" ]; then echo WA_ERR=exists; exit 1; fi\n' +
    `if [ ! -d ${t} ]; then echo WA_ERR=missing; exit 1; fi\n` +
    'mkdir -p "$HOME/project" || exit 1\n' +
    `ln -s -- ${t} "$d" && echo WA_LINK=ok)\n`;
}

module.exports = {
  DISTRO, IMAGE, decodeWslOutput, parseList, parseQuietList, parseVersion, supportsNamedInstall, linuxUserName, USER_FALLBACKS, isSystemUid,
  wslConf, hasNoWindowsPath, wslConfigIsText, mergeWslConfig, installCommands, errorOf, checkLinuxPath, dirCheckScript, parseDirCheck, explorerPath, findVscode, vscodeArgs,
  windowsToWslPath, wslToWindowsPath, realPathScript, parseRealPath, linkFolderName, linkScript,
};
