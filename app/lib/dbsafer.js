// DBSAFER Agent from the right panel's footer (Windows): a button beside VPN that starts the agent, whose own window
// takes the login (its 기억하기 keeps the ID and password, the second code is typed there).
// The agent asks for administrator rights (its manifest: requireAdministrator), so Windows shows its UAC prompt and
// work-all, running without them, cannot type into its window; its /AUTH_* command line takes only values its own
// helper encrypts. So work-all only starts it and shows whether it runs (tasklist sees elevated processes too).
'use strict';
const path = require('path');

const EXE = 'DBSaferAgt.exe';
// Where the installer puts the agent (32-bit: Program Files (x86) on 64-bit Windows).
function exeCandidates(env = process.env) {
  const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, 'C:\\Program Files (x86)', 'C:\\Program Files'].filter(Boolean);
  return [...new Set(roots.map((r) => path.win32.join(r, 'PNPSECURE', 'DBSAFER AGENT', EXE)))];
}

// tasklist's arguments and its CSV answer: a row whose image name is the agent's means it runs. With none,
// tasklist prints an INFO line in the Windows language, which has no quoted image name.
const tasklistArgs = () => ['/FI', `IMAGENAME eq ${EXE}`, '/FO', 'CSV', '/NH'];
function runningIn(out) {
  return String(out || '').split(/\r?\n/).some((l) => l.trim().toLowerCase().startsWith(`"${EXE.toLowerCase()}"`));
}

module.exports = { EXE, exeCandidates, tasklistArgs, runningIn };
