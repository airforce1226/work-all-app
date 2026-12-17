'use strict';
// 처음 화면 시험's folder (main.js --first-run-test): emptied at each start. A file another program still holds
// (a test window that is still closing, Windows locking its spell-check dictionary) must not stop the start with
// an EBUSY error: the old folder is tried a few times, and when it stays locked this start takes a fresh folder
// beside it, and old ones are tidied away best effort at later starts.
const fs = require('fs');
const path = require('path');

function wait(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function tryRemove(p, { rm = fs.rmSync, tries = 1, pause = wait } = {}) {
  for (let i = 0; i < tries; i++) {
    try { rm(p, { recursive: true, force: true }); return true; } catch { if (i < tries - 1) pause(300); }
  }
  return false;
}

// base: the parent folder; name: the folder name. Returns the folder this start uses (made empty or new).
function freshTestDir(base, name, { rm = fs.rmSync, readdir = fs.readdirSync, now = Date.now, pause = wait } = {}) {
  const dir = path.join(base, name);
  // Folders older starts had to take instead (name-<time>): removed when they can be.
  let olds = [];
  try { olds = readdir(base).filter((e) => e.startsWith(`${name}-`) && /^\d+$/.test(e.slice(name.length + 1))); } catch { /* none */ }
  for (const e of olds) tryRemove(path.join(base, e), { rm });
  if (tryRemove(dir, { rm, tries: 5, pause })) return dir;
  return path.join(base, `${name}-${now()}`);
}

module.exports = { freshTestDir, tryRemove };
