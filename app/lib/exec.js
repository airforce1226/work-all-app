// One command sent from a saved session's tab (the panel under its terminal): it runs over an ssh of its own,
// not in the user's shell, so its output and exit code come back exactly and the terminal is left alone.
// Like lib/stats.js it runs in a pty (a password login needs one) and so, on Windows, through ConPTY, which
// repaints: the output comes base64 encoded in numbered frames with no spaces, found by their markers.
'use strict';
const { isPasswordPrompt, passwordTyper, plainText } = require('./sessions');

const LIMIT = 4 * 1024 * 1024; // bytes of output kept; the rest is cut (the command gets SIGPIPE)
const MAX_COMMAND = 4000;      // characters: the command goes twice base64 encoded on ssh's command line
const WIDTH = 600;             // base64 characters per frame, a multiple of 4: each frame decodes alone

// The command runs in the account's own shell ($SHELL -c, so its syntax and aliases-free PATH apply), with no
// input (</dev/null: a command waiting for input would hang, ssh has nothing to type into it), stderr into
// stdout. Under setsid it has no controlling terminal either, so sudo, ssh or passwd fail at once instead of
// waiting at a prompt nobody sees (where setsid -w is missing, they still wait until 중지).
// Its exit code goes through a file: the pipeline's own status is fold's or awk's. One byte past the limit is
// read so an output of exactly the limit is not called cut. awk rests a little every 40 frames: ConPTY
// (100 rows) repaints a burst, and lines that scrolled away between two paints would be lost.
// After the end frame the ssh stays a moment: on Windows the pty may report the exit before the last output.
function script(cmd) {
  const b64 = Buffer.from(String(cmd)).toString('base64');
  return `c=$(printf '%s' '${b64}' | base64 -d)
f=$(mktemp 2>/dev/null) || f="$HOME/.wa-exec.$$"
s=
setsid -w true </dev/null >/dev/null 2>&1 && s='setsid -w'
printf 'WA_XS,WA_E\\n'
{ $s "\${SHELL:-/bin/sh}" -c "$c" </dev/null 2>&1; echo $? >"$f"; } | head -c ${LIMIT + 1} | base64 | tr -d '\\n' | fold -w ${WIDTH} | awk '{printf "WA_X,%d,%s,WA_E\\n", NR, $0; fflush(); if (NR % 40 == 0) system("sleep 0.05 2>/dev/null")}'
printf 'WA_XR,%s,WA_E\\n' "$(cat "$f" 2>/dev/null)"
rm -f "$f"
sleep 2
`;
}

// Base64 keeps the login shell (bash, csh, ...) and Windows' command line quoting away from the script.
const command = (cmd) => `echo ${Buffer.from(script(cmd)).toString('base64')} | base64 -d | sh`;

const FRAME = /WA_(?:(XS)|X,(\d+),([A-Za-z0-9+/=]*)|XR,(\d*)),WA_E/g;

// A reader for one run's output: feed(text) -> the output bytes of the frames completed by it, as Buffers.
// r.started once the command began (the login is over), r.done and r.code once its exit code came.
// Repainted frames (seq not past the last) are skipped; a missing one sets r.gap. r.before: what came
// before the start (ssh's own messages, for a run that never started).
function reader() {
  let buf = '';
  let seq = 0;
  const r = { started: false, done: false, code: null, gap: false, bytes: 0, before: '' };
  r.feed = (text) => {
    if (!r.started) r.before = (r.before + text).slice(-2000);
    const plain = plainText(buf + text);
    const data = [];
    let end = 0;
    FRAME.lastIndex = 0;
    for (let m = FRAME.exec(plain); m; m = FRAME.exec(plain)) {
      end = m.index + m[0].length;
      if (m[1]) { r.started = true; continue; }
      if (m[2] == null) { if (!r.done) { r.done = true; r.code = m[4] === '' ? null : Number(m[4]); } continue; }
      const n = Number(m[2]);
      if (n <= seq || r.done) continue;
      if (n !== seq + 1) r.gap = true;
      seq = n;
      const b = Buffer.from(m[3], 'base64');
      r.bytes += b.length;
      data.push(b);
    }
    buf = plain.slice(end).slice(-4000);
    return data;
  };
  return r;
}

// Escape sequences and carriage returns out of what the panel shows; with keepSgr the colors stay (the page
// draws them, the rest of the sequences would move a cursor that is not there).
const cleanOutput = (s, keepSgr = false) => s
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
  .replace(/\x1b\[([0-9;:?]*)([ -/]*)([@-~])/g, (m, p, i, f) => (keepSgr && f === 'm' && !i && !p.includes('?') ? m : ''))
  .replace(/\x1b[()][0-9A-Za-z]|\x1b[=>78]/g, '')
  .replace(/\r+\n/g, '\n')
  .replace(/\r/g, '');

// An escape sequence or a CR+LF may be split between two frames: the end that could still be one waits.
const PARTIAL = /(?:\x1b(?:\[[0-9;?]*[ -/]*|\][^\x07\x1b]*\x1b?|[()])?|\r+)$/;
function outputCleaner(onOut, { keepSgr = false } = {}) {
  let held = '';
  return (text, last = false) => {
    let s = held + text;
    held = '';
    if (!last) { const m = PARTIAL.exec(s); if (m && m[0]) { held = m[0]; s = s.slice(0, m.index); } }
    s = cleanOutput(s, keepSgr);
    if (s) onOut(s);
  };
}

// What a run that never started says, from ssh's own lines (the last few, without prompts).
function failure(text) {
  const lines = plainText(text).split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
  return lines.slice(-3).join(' / ');
}

const MESSAGES = {
  nopass: '서버가 비밀번호를 물었습니다. 세션 로그인이 확인되면(아래 서버 지표가 보이면) 저장한 비밀번호로 접속하니 다시 보내세요. 비밀번호를 저장하지 않은 세션은 SSH 키를 등록하세요',
  refused: '저장한 비밀번호가 맞지 않습니다',
  timeout: '30초 안에 접속하지 못했습니다',
  failed: '명령을 실행하지 못했습니다',
};

// Runs `cmd` once. start(cmdLine) -> a pty for `ssh ... cmdLine`; password: the stored password, given only
// when the session's login has proven that very password (lib/stats.js passwordVerified), else null. A prompt then ends the
// run instead of counting a failed login. onOut(text) gets the output as it comes.
// -> { done: Promise<{ code, error, reason, typed, started, truncated, gap, bytes }>, stop() }; reason 'refused' |
// 'nopass' when a password prompt ended the run (the typed password was refused / there was none to type);
// typed: the password went in, started: the command began (so the login took it).
function run({ cmd, start, password, target, onOut, loginMs = 30000, color = false }) {
  const r = reader();
  const decoder = new TextDecoder('utf-8');
  const out = outputCleaner(onOut, { keepSgr: color });
  let p;
  let finished = false;
  let stopped = false;
  let typedPassword = false;
  let tail = '';
  let resolve;
  const done = new Promise((res) => { resolve = res; });
  const finish = (result) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    try { p.kill(); } catch { /* gone */ }
    out(decoder.decode(), true);
    resolve({ code: null, error: null, reason: null, typed: typedPassword, started: r.started, truncated: r.bytes > LIMIT, gap: r.gap, bytes: r.bytes, ...result });
  };
  const timer = setTimeout(() => { if (!r.started) finish({ error: MESSAGES.timeout }); }, loginMs);
  try { p = start(command(cmd)); } catch (err) { finish({ error: `${MESSAGES.failed}: ${err.message || err}` }); return { done, stop() {} }; }
  const typer = passwordTyper(password, (text) => { typedPassword = true; p.write(text); tail = ''; }, target);
  p.onData((d) => {
    if (finished) return;
    if (!r.started) {
      tail = (tail + d).slice(-300);
      typer(d);
      if (isPasswordPrompt(tail, target)) { const reason = typedPassword ? 'refused' : 'nopass'; finish({ error: MESSAGES[reason], reason }); return; }
    }
    for (const b of r.feed(d)) out(decoder.decode(b, { stream: true }));
    if (r.started) typer.stop();
    if (r.done) finish({ code: r.code });
  });
  p.onExit(() => {
    if (finished) return;
    if (stopped) { finish({ error: '중지했습니다' }); return; }
    if (r.done) { finish({ code: r.code }); return; }
    const why = failure(r.before);
    finish({ error: r.started ? '연결이 끊겼습니다' : why ? `${MESSAGES.failed}: ${why}` : MESSAGES.failed });
  });
  return { done, stop() { if (finished) return; stopped = true; finish({ error: '중지했습니다' }); } };
}

module.exports = { LIMIT, MAX_COMMAND, script, command, reader, cleanOutput, outputCleaner, failure, run, MESSAGES };
