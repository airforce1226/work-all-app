// Session logs (SecureCRT's "Log session"): what an SSH tab shows, as plain text, one file per connection
// under <dir>\<session name>\<yyyymmdd-HHMMSS>.log. Colors and other escape sequences are dropped (as for the
// command panel, lib/exec.js), carriage returns too; with `stamp` each line starts with its time.
'use strict';
const path = require('path');
const { outputCleaner } = require('./exec');

const pad = (n, w = 2) => String(n).padStart(w, '0');
const stampOf = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const fileStamp = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

// A folder name from a session name: no characters Windows refuses, no trailing dots or spaces.
const safeName = (s) => {
  const n = String(s || 'session').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 80) || 'session';
  return /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n) ? n + '_' : n; // names Windows keeps for devices
};

const logFile = (dir, name, date) => path.join(dir, safeName(name), fileStamp(date) + '.log');

// -> { feed(data), end() }: write(text) gets the log text as it comes.
function logWriter({ write, stamp = false, now = () => new Date() }) {
  let atLineStart = true;
  const out = outputCleaner((text) => {
    if (!stamp) { write(text); return; }
    let s = '';
    for (const ch of text.split(/(\n)/)) {
      if (!ch) continue;
      if (atLineStart && ch !== '\n') s += `[${stampOf(now())}] `;
      s += ch;
      atLineStart = ch === '\n';
    }
    write(s);
  });
  return { feed: (d) => out(String(d)), end: () => out('', true) };
}

module.exports = { logWriter, logFile, safeName, fileStamp };
