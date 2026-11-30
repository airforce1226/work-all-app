// Bug 2 (the 한글 being composed jumps off the input box while an agent's output streams): replays a stream,
// split into chunks with small delays like ssh, composes on the input row meanwhile, and counts the painted
// frames whose preview is not on the caret. Usage: node sweep.js [label]
// Streams: the synthetic one (SYNTH=0 leaves it out), plus recordings named by REC (comma-separated paths without
// .raw/.tim, see README.md).
'use strict';
const path = require('path');
const h = require('./run');
const synth = require('./synth');

const cfgs = [[0, 0], [200, 0], [64, 4], [16, 2], [256, 20], [512, 60]]; // [max chunk bytes, max delay ms]
const seeds = (process.env.SEEDS || '1,2').split(',').map(Number);

(async () => {
  const streams = process.env.SYNTH === '0' ? [] : [['synthetic', synth()]];
  for (const base of (process.env.REC || '').split(',').filter(Boolean)) streams.push([path.basename(base), h.recording(base)]);
  const { browser, page: first } = await h.launch();
  await first.close();
  const tot = { frames: 0, off: 0, offRow: 0, offAtBuffer: 0 };
  for (const [name, stream] of streams) {
    const truth = await h.caret(browser, stream);
    // Compose once the first screen is drawn: after the first long pause (a recording), else the first update.
    const afterRecord = Math.max(1, stream.tim.findIndex(([d]) => d >= 0.5));
    for (const [split, splitDelay] of cfgs) {
      for (const seed of (split ? seeds : [1])) {
        const page = await h.newPage(browser);
        const s = await page.evaluate(([b, tim, opt]) => H.play(b, tim, opt), [stream.bytes, stream.tim, {
          split, splitDelay, seed, truth, compose: { afterRecord, at: 1000, text: ['ㅎ', '하', '한'], step: 150 },
        }]);
        await page.close();
        for (const k in tot) tot[k] += s[k];
        console.log(`${name} caret=${truth.x},${truth.y} split=${split} delay=${splitDelay} seed=${seed}: off ${s.off}/${s.frames} frames (other row ${s.offRow}, at xterm's buffer cursor ${s.offAtBuffer}); drawn cursor off the caret ${s.cursorOff}`);
      }
    }
  }
  console.log(`TOTAL ${process.argv[2] || ''}: off ${tot.off}/${tot.frames} = ${(100 * tot.off / tot.frames).toFixed(2)}% (other row ${tot.offRow}, at xterm's buffer cursor ${tot.offAtBuffer})`);
  await browser.close();
})();
