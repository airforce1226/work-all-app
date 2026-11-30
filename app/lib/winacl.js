// Private key files on Windows: OpenSSH for Windows refuses a key anyone but the user (and SYSTEM/Administrators)
// may read ("UNPROTECTED PRIVATE KEY FILE"). A new file takes its folder's permissions, and on some PCs those
// include another account (seen on a domain PC: an unknown domain SID on files under the profile), so the app
// sets the key's permissions itself: inheritance removed, the user given full control, every other entry dropped.
'use strict';

const { execFileSync } = require('child_process');
const path = require('path');

const sys = (name) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);
const run = (exe, args) => execFileSync(sys(exe), args, { windowsHide: true, encoding: 'utf8', timeout: 15000 });

let me = null;
// { name, sid } of the user running the app (whoami /user: "domain\\user","S-1-5-…").
function currentUser() {
  if (me) return me;
  const m = /^"([^"]+)","(S-1-[0-9-]+)"/m.exec(run('whoami.exe', ['/user', '/fo', 'csv', '/nh']));
  if (!m) throw new Error('whoami: no user SID');
  return (me = { name: m[1], sid: m[2] });
}

// The principals of `icacls <file>` output ("C:\\x\\key DOMAIN\\user:(F)" then one per line), in order.
function principals(out, file) {
  const list = [];
  for (let line of String(out).split(/\r?\n/)) {
    if (line.startsWith(file)) line = line.slice(file.length);
    line = line.trim();
    const m = /^(.+?):\((?:[A-Z]+,?)+\)/.exec(line); // name:(F) or name:(I)(F) …
    if (m) list.push(m[1]);
  }
  return list;
}

// Only the current user may use `file` (Windows only; elsewhere a no-op that returns false). Throws when icacls does.
function ownerOnly(file) {
  if (process.platform !== 'win32') return false;
  const u = currentUser();
  run('icacls.exe', [file, '/inheritance:r', '/grant:r', `*${u.sid}:F`]);
  const short = u.name.split('\\').pop().toLowerCase();
  for (const p of principals(run('icacls.exe', [file]), file)) {
    const mine = p === u.sid || p.toLowerCase() === u.name.toLowerCase() || p.toLowerCase().endsWith('\\' + short);
    if (!mine) run('icacls.exe', [file, '/remove:g', /^S-1-[0-9-]+$/.test(p) ? `*${p}` : p]);
  }
  run('icacls.exe', [file, '/grant:r', `*${u.sid}:F`]); // the user keeps full control whatever the names above looked like
  return true;
}

module.exports = { ownerOnly, principals };
