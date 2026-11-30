// Entry point: starts the newest installed app build (auto-update), else the app bundled with this
// package. A build that fails while loading is marked bad and the app restarts on the bundled one.
// --bundled skips installed builds (escape hatch). This file and lib/versions.js ship only in the full
// package: auto-update cannot change them.
'use strict';
const path = require('path');
const versions = require('./lib/versions');

let dir = __dirname;
try {
  if (!process.argv.includes('--bundled')) dir = versions.pick(__dirname);
} catch { /* unreadable versions dir: run the bundled app */ }
if (dir === __dirname) {
  require('./main.js');
} else {
  try {
    require(path.join(dir, 'main.js'));
  } catch (err) {
    const { app } = require('electron');
    console.error('work-all: build in ' + dir + ' failed to load:', err);
    let marked = false;
    try { versions.markBad(versions.readBuild(dir).build); marked = true; } catch { /* below */ }
    // Restart only when the bad build is out of the way; otherwise the restart would loop.
    if (marked) app.relaunch(); else app.relaunch({ args: [...process.argv.slice(1), '--bundled'] });
    app.exit(1);
  }
}
