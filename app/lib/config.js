// Finds and reads config.json (launcher format, read-only for the launcher's file) and picks a profile.
// Lookup: --config, the app's own file (written by the setup screen and the settings page), then the
// launcher's (WORK_ALL_DATA or %LOCALAPPDATA%\work-all). The launcher's file is never written.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const remote = require('./remote');

function launcherPath() {
  if (process.env.WORK_ALL_DATA) return path.join(process.env.WORK_ALL_DATA, 'config.json');
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'work-all', 'config.json');
  }
  return path.join(os.homedir(), '.config', 'work-all', 'config.json');
}

function candidates(argv, ownPath) {
  const i = argv.indexOf('--config');
  if (i >= 0 && argv[i + 1]) return [argv[i + 1]]; // an explicit file must be that file
  return [ownPath, launcherPath()].filter(Boolean);
}

class SetupNeeded extends Error {}

function readConfig(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    throw new Error(`설정을 읽을 수 없습니다: ${file} (${err.code || err.message})`);
  }
}

// -> { profile, file, cfg }. Throws SetupNeeded when no config file exists at all.
function loadProfile(argv, ownPath) {
  const list = candidates(argv, ownPath);
  const explicit = argv.includes('--config');
  // A file without any profile (the launcher writes one before its first profile) is skipped.
  const usable = (f) => {
    if (!fs.existsSync(f)) return false;
    if (explicit) return true;
    const c = readConfig(f);
    return Array.isArray(c.profiles) && c.profiles.some((x) => x && (x.ssh || remote.isLocal(x)));
  };
  const file = list.find(usable);
  if (!file) {
    if (explicit) throw new Error(`설정 파일이 없습니다: ${list[0]}`);
    throw new SetupNeeded(`설정 파일이 없습니다: ${list.join(', ')}`);
  }
  const cfg = readConfig(file);
  const profiles = Array.isArray(cfg.profiles) ? cfg.profiles : [];
  const i = argv.indexOf('--profile');
  if (i >= 0) {
    // A named profile must exist: falling back could connect to another server.
    const named = profiles.find((x) => x && x.name === argv[i + 1]);
    if (!named) throw new Error(`프로필이 없습니다: ${argv[i + 1]} (${file})`);
    return { profile: named, file, cfg };
  }
  const p = profiles.find((x) => x && x.name === cfg.defaultProfile) || profiles[0];
  if (!p) throw new SetupNeeded(`프로필이 없습니다: ${file}`);
  return { profile: p, file, cfg };
}

// A profile with the launcher's defaults (lib/config.ps1 New-WaProfile) and the given ssh values.
function newProfile({ name, host, port, user, identityFile, work, btop }) {
  return {
    name: name || 'main',
    ssh: { host: String(host || '').trim(), user: String(user || '').trim(), port: Number(port) || 22, identityFile: String(identityFile || '').trim() },
    // btop: none by default, so it is looked up on PATH and in /snap/bin (remote.js btopCommand).
    paths: { work: work == null ? '/usr/local/bin/work' : work, btop: btop == null ? '' : btop },
    tabs: { btop: false, local: true, tmux: true }, // 서버 모니터링 off until turned on (user, 2026-12-16)
    colors: { btop: '', shell: '', local: '', tmuxIdle: '', tmuxClaude: '#00FF00' },
    notify: { enabled: true },
    diagnostics: { remoteLog: false },
    monitorOff: 1, // made with 서버 모니터링 off (monitorOffOnce leaves it alone)
  };
}

// The 도구 list's terminals a profile turns on: btop only when switched on (off by default, user 2026-12-16; a
// profile saved with btop: true keeps it), local unless switched off. Other ids (tabs.tmux, an old tabs.shell from
// when the list had an ssh tool) are ignored.
function enabledTools(profile) {
  const tabs = (profile && profile.tabs) || {};
  return ['btop', 'local'].filter((k) => (k === 'btop' ? tabs[k] === true : tabs[k] !== false));
}

// 서버 모니터링 off once for profiles saved while it was on by default (user, 2026-12-16): the 도구 list's btop and
// the btop window at start. monitorOff: 1 marks a profile done, so turning it on again in 설정 stays on.
// Changes cfg.profiles in place; -> true when a profile changed (the caller saves the app's own file).
function monitorOffOnce(cfg) {
  let changed = false;
  for (const p of (cfg && Array.isArray(cfg.profiles) ? cfg.profiles : [])) {
    if (!p || typeof p !== 'object' || p.monitorOff === 1) continue;
    p.tabs = { ...(p.tabs && typeof p.tabs === 'object' ? p.tabs : {}), btop: false };
    p.btopAtStart = false;
    p.monitorOff = 1;
    changed = true;
  }
  return changed;
}

// Writes the app's own config.json atomically (temp file + rename). extra: { autoUpdate, ui }.
function saveOwn(ownPath, profiles, defaultProfile, extra = {}) {
  const cfg = { version: 1, defaultProfile: defaultProfile || profiles[0].name, autoUpdate: extra.autoUpdate !== false,
    ui: extra.ui || {}, profiles: profiles.map((p) => { const c = JSON.parse(JSON.stringify(p)); delete c.sudoPassword; return c; }) };
  fs.mkdirSync(path.dirname(ownPath), { recursive: true });
  const tmp = ownPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, ownPath);
}

// Profiles from another config.json (e.g. the launcher's on another PC), without secrets: DPAPI values
// only open on the PC that wrote them, and the app does not use them. `check` throws for a profile the
// app cannot connect with (bad host, user or port); those are left out.
function importProfiles(file, check = () => {}) {
  const cfg = readConfig(file);
  const ok = (p) => { try { check(p); return true; } catch { return false; } };
  const profiles = (Array.isArray(cfg.profiles) ? cfg.profiles : []).filter((p) => p && p.name && p.ssh && ok(p));
  if (!profiles.length) throw new Error(`가져올 프로필이 없습니다: ${file}`);
  for (const p of profiles) delete p.sudoPassword;
  const def = profiles.some((p) => p.name === cfg.defaultProfile) ? cfg.defaultProfile : profiles[0].name;
  return { profiles, defaultProfile: def };
}

module.exports = { launcherPath, loadProfile, newProfile, enabledTools, monitorOffOnce, saveOwn, importProfiles, SetupNeeded };
