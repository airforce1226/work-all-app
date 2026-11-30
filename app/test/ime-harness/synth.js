// A synthetic tmux client stream (120x40) shaped like the recordings of Claude Code generating in tmux 3.4: the
// screen drawn once, then a spinner/status update about every 110 ms, each written in one piece the way tmux
// writes it, the cursor visible throughout and put back on the input box's caret (col 2, row 32) at the end of
// every update. Some updates also redraw the input row and the status lines, passing the cursor along the caret's
// own row. Deterministic. -> { bytes: number[], tim: [delay s, n][] }
'use strict';

module.exports = function synth(seconds = 20) {
  const enc = new TextEncoder();
  const out = [];
  let r = 7;
  const rnd = () => { r = (r * 1103515245 + 12345) & 0x7fffffff; return r / 0x7fffffff; };
  const at = (row, col) => `\x1b[${row + 1};${col + 1}H`;
  const caret = at(32, 2);
  const rule = '─'.repeat(120);
  let first = '\x1b[?1049h\x1b[H\x1b[2J\x1b[?25h';
  first += at(1, 1) + '\x1b[1mClaude Code\x1b[m v2.x';
  first += at(5, 0) + '❯ Run a long command, then reply';
  first += at(7, 0) + '● Bash(sleep 12)' + at(8, 2) + '⎿  Running…';
  first += at(31, 0) + rule + at(32, 0) + '❯ ' + at(33, 0) + rule;
  first += at(34, 2) + 'branch:dev | Model: Opus | ctx: 6%';
  first += at(39, 0) + '\x1b[30;42m[t] 0:bash  1:claude* ' + ' '.repeat(80) + '\x1b[m';
  out.push([0.01, enc.encode(first + caret)]);
  const spin = ['✢', '✳', '✶', '✻', '✽'];
  let t = 0;
  for (let i = 0; t < seconds; i++) {
    const delay = 0.09 + rnd() * 0.05;
    t += delay;
    let u = at(29, 0) + `\x1b[38;5;174m${spin[i % spin.length]} Booping…\x1b[m (${Math.floor(t)}s · ↓ ${i * 3} tokens)\x1b[K`;
    if (i % 9 === 4) u += at(32, 0) + '❯ \x1b[K' + at(34, 2) + `branch:dev | Model: Opus | ctx: ${6 + (i % 3)}%\x1b[K`;
    if (i % 23 === 11) u += at(39, 0) + '\x1b[30;42m[t] 0:bash  1:claude* ' + ' '.repeat(60) + `${String(i).padStart(4)}\x1b[m`;
    out.push([delay, enc.encode(u + caret)]);
  }
  const bytes = [];
  const tim = [];
  for (const [d, b] of out) { tim.push([d, b.length]); for (const x of b) bytes.push(x); }
  return { bytes, tim };
};
