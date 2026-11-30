// Removes a test folder that a just-killed tmux server's shells may still write into for a moment
// (history files, logs). fs.rmSync's maxRetries does not cover that on Node 22: its JS rimraf empties the
// folder once and then only retries the final rmdir, which keeps failing with ENOTEMPTY once a new file
// lands. Here the whole removal is run again until the folder is gone (Node 24's native rm passes anyway).
'use strict';
const fs = require('fs');

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

module.exports = function rmTree(dir, { tries = 50, delayMs = 100 } = {}) {
  for (let i = 1; ; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (!['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(err.code) || i >= tries) throw err;
      pause(delayMs);
    }
  }
};
