// Installed app versions (auto-update). The package ships one app (its "bundled" build); newer builds
// are unpacked into versions\<build>\ and current.json names the one to start. No Electron here, so
// boot.js and the tests can use it.
'use strict';
const fs = require('fs');
const path = require('path');

function versionsDir() {
  if (process.env.WA_VERSIONS_DIR) return process.env.WA_VERSIONS_DIR;
  // Read at each call: the first-run test (main.js) points LOCALAPPDATA at its own folder after start.
  return path.join(require('./platform').forPlatform().dataDir, 'work-all-app', 'versions');
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function isBad(build, dir = versionsDir()) {
  const bad = readJson(path.join(dir, 'bad.json'), []);
  return Array.isArray(bad) && bad.includes(build);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// build.json next to main.js: { build: 20261026031500, electron: "38" }. A dev checkout has none (build 0).
function readBuild(appDir) {
  const b = readJson(path.join(appDir, 'build.json'), {});
  return { build: Number(b.build) || 0, electron: String(b.electron || '') };
}

const major = (v) => String(v || '').split('.')[0];

// The app directory to start: the installed build when it is newer than the bundled one, was not marked
// bad, and was built for this Electron major version; otherwise the bundled app. A dev checkout (no
// build.json) always runs its own code.
function pick(bundledDir, electronVersion = process.versions.electron, dir = versionsDir()) {
  if (readBuild(bundledDir).build === 0) return bundledDir;
  const cur = readJson(path.join(dir, 'current.json'), null);
  if (!cur || !Number.isInteger(cur.build)) return bundledDir;
  const appDir = path.join(dir, String(cur.build));
  const info = readBuild(appDir);
  if (isBad(cur.build, dir) || !fs.existsSync(path.join(appDir, 'main.js'))) return bundledDir;
  if (info.build !== cur.build || info.build <= readBuild(bundledDir).build) return bundledDir;
  if (electronVersion && info.electron && info.electron !== major(electronVersion)) return bundledDir;
  return appDir;
}

function markBad(build, dir = versionsDir()) {
  const file = path.join(dir, 'bad.json');
  const read = readJson(file, []);
  const bad = Array.isArray(read) ? read : [];
  if (!bad.includes(build)) bad.push(build);
  writeJson(file, bad);
}

module.exports = { versionsDir, readJson, writeJson, readBuild, major, pick, isBad, markBad };
