// IME harness loader: a real Chromium page with the app's xterm, style.css, common.js, ime.js and secret.js (the shipped
// code), driven by page.js. Not part of `npm test`; see README.md.
// Env: PLAYWRIGHT_CORE (path to a playwright-core module, else require('playwright-core')), CHROME (a Chromium or
// chrome-headless-shell binary, else playwright's own), APP (the app folder to test, default this checkout's).
'use strict';
const path = require('path');
const fs = require('fs');

const APP = process.env.APP || path.resolve(__dirname, '../..');

function playwright() {
  try { return require(process.env.PLAYWRIGHT_CORE || 'playwright-core'); } catch (err) {
    console.error('playwright-core not found: set PLAYWRIGHT_CORE to its folder (see README.md).');
    process.exit(2);
  }
}

exports.launch = async () => {
  const { chromium } = playwright();
  const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}), args: ['--no-sandbox'] });
  return { browser, page: await exports.newPage(browser) };
};

exports.newPage = async (browser) => {
  const page = await browser.newPage({ viewport: { width: 1500, height: 960 } });
  page.on('console', (m) => { if (m.type() === 'error') console.error('page:', m.text()); });
  page.on('pageerror', (e) => console.error('pageerror:', e.message));
  await page.setContent('<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#222"></body></html>');
  await page.addStyleTag({ path: path.join(APP, 'node_modules/@xterm/xterm/css/xterm.css') });
  await page.addStyleTag({ path: path.join(APP, 'renderer/style.css') });
  for (const f of ['node_modules/@xterm/xterm/lib/xterm.js', 'renderer/theme.js', 'renderer/common.js', 'renderer/ime.js', 'renderer/secret.js']) {
    if (f === 'renderer/secret.js' && !fs.existsSync(path.join(APP, f))) continue; // an older copy (APP=)
    await page.addScriptTag({ path: path.join(APP, f) });
  }
  await page.addScriptTag({ path: path.join(__dirname, 'page.js') });
  await page.evaluate(() => H.setup());
  return page;
};

// A `script -T` recording (util-linux: <name>.raw with a header line, <name>.tim with "<delay s> <bytes>" lines)
// as { bytes: number[], tim: [delay, n][] }.
exports.recording = (base) => {
  const raw = fs.readFileSync(base + '.raw');
  const tim = fs.readFileSync(base + '.tim', 'utf8').trim().split('\n').map((l) => l.split(' ').map(Number));
  const start = raw.indexOf(10) + 1;
  const total = tim.reduce((a, x) => a + x[1], 0);
  return { bytes: [...raw.subarray(start, start + total)], tim };
};

// The caret of a stream: where the cursor most often rests (a fast replay without composing).
exports.caret = async (browser, stream) => {
  const page = await exports.newPage(browser);
  const s = await page.evaluate(([b, tim]) => H.play(b, tim, { speed: 0.05 }), [stream.bytes, stream.tim]);
  await page.close();
  const [k] = Object.entries(s.truths).sort((a, b) => b[1] - a[1])[0];
  const [x, y] = k.split(',').map(Number);
  return { x, y };
};
