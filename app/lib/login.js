// Guided login of Claude Code / Codex (사용량 card 로그인·재인증, AI 연결하기): the login runs in a window of
// tmux session claude on the server as before, and the app reads that pane (capture-pane over the control
// channel) for the sign-in address, the Codex one-time code and the result, so the user never reads the
// CLI's English or clicks a link in the terminal. Seen with claude 2.1.332 and codex-cli 0.167.0:
//   claude auth login   "Opening browser to sign in…" / "If the browser didn't open, visit:" / an https://claude.ai/oauth/authorize?…
//                       address (claude.com/cai/oauth/authorize, platform.claude.com for Console logins) /
//                       "Paste code here if prompted >"; then "Login successful." or "Couldn't log in: …" (exit 1).
//   codex login --device-auth   "1. Open this link …" https://auth.openai.com/codex/device / "2. Enter this one-time
//                       code (expires in 15 minutes)" 40CN-EIF4N; then "Successfully logged in" or "Error logging in: …",
//                       "device auth timed out after 15 minutes". Plain `codex login` waits for a callback on the
//                       server's localhost:1455, which the PC's browser cannot reach, so the device code it is.
'use strict';
const remote = require('./remote');

const KINDS = ['claude', 'codex'];
const COMMANDS = { claude: 'claude auth login', codex: 'codex login --device-auth' };
const LABELS = { claude: 'Claude Code', codex: 'Codex' };
// The only addresses the app opens in the PC's browser: https on the vendors' sign-in hosts.
const AUTH_HOSTS = new Set(['claude.ai', 'claude.com', 'platform.claude.com', 'console.anthropic.com', 'auth.openai.com']);
const SESSION = 'claude';
const paneOk = (p) => typeof p === 'string' && /^%\d{1,9}$/.test(p);

function isAuthUrl(s) {
  let u;
  try { u = new URL(String(s)); } catch { return false; }
  return u.protocol === 'https:' && AUTH_HOSTS.has(u.hostname) && !u.port && !u.username && !u.password && String(s).length <= 4000;
}

// The address as the browser will read it (WHATWG-normalized: a backslash or an encoded part cannot make the
// host read differently there), only when that normalized form passes isAuthUrl too; else null.
function authHref(s) {
  if (!isAuthUrl(s)) return null;
  const href = new URL(String(s)).href;
  return isAuthUrl(href) ? href : null;
}

// The window name of one config folder's login: login-claude, login-claude-2, login-codex.
const windowName = (kind, dir) => `login-${(dir || remote.DEFAULT_DIRS[kind]).slice(1)}`;

// A window in session claude (the session made for it when missing, so that closing the window removes it
// again) typing the login of one config folder into its shell, so the result stays readable after the CLI
// ends. Prints WA_LOGIN=<window index> <pane id> <1 when the session was made here, else 0>. In a subshell.
function startScript(kind, dir) {
  if (!KINDS.includes(kind)) throw new Error('choose claude or codex');
  const folder = dir || remote.DEFAULT_DIRS[kind];
  if (!remote.isConfigDir(folder)) throw new Error('config folder is not a folder name under the home');
  const name = windowName(kind, folder);
  const fmt = "'#{window_index} #{pane_id}'";
  return `(n=0; tmux has-session -t '=${SESSION}' 2>/dev/null || n=1\n` +
    `if [ $n = 1 ]; then r=$(tmux new-session -d -P -F ${fmt} -s ${SESSION} -n '${name}' -c ~ -x 200 -y 50) || exit 1\n` +
    `else r=$(tmux new-window -d -P -F ${fmt} -t '=${SESSION}:' -n '${name}' -c ~) || exit 1; fi\n` +
    'echo "WA_LOGIN=$r $n"\n' +
    `tmux send-keys -t "\${r#* }" -l '${remote.configEnv(kind, folder)}${COMMANDS[kind]}' && tmux send-keys -t "\${r#* }" Enter)\n`;
}

function parseStart(out) {
  const m = /^WA_LOGIN=(\d+) (%\d+) ([01])\s*$/m.exec(String(out));
  return m ? { window: Number(m[1]), pane: m[2], created: m[3] === '1' } : null;
}

// The pane's text with soft wraps joined (-J), and its width for hard-wrapped lines. WA_ERR=gone: the window is closed.
function captureScript(pane) {
  if (!paneOk(pane)) throw new Error('invalid pane');
  return `(tmux display-message -p -t '${pane}' 'WA_PANE=#{pane_width}' 2>/dev/null || { echo WA_ERR=gone; exit 0; }\n` +
    `tmux capture-pane -p -J -t '${pane}' -S -300)\n`;
}

function parseCapture(out) {
  const s = String(out);
  if (/^WA_ERR=gone/m.test(s)) return { gone: true, width: 0, text: '' };
  const m = /^WA_PANE=(\d+)\s*$/m.exec(s);
  return { gone: false, width: m ? Number(m[1]) : 0, text: m ? s.slice(m.index + m[0].length).replace(/^\r?\n/, '') : s };
}

// What Claude shows after the browser sign-in: an authorization code and the state after a '#'. Only these
// characters reach the pane (typed with send-keys -l inside single quotes), so nothing else is accepted.
function checkCode(input) {
  const code = String(input == null ? '' : input).trim();
  if (!code) return { ok: false, message: '코드를 붙여 넣으세요.' };
  if (/\s/.test(code)) return { ok: false, message: '코드 중간에 빈칸이 있습니다. 화면의 복사 버튼으로 다시 복사해 붙여 넣으세요.' };
  if (!/^[A-Za-z0-9._~#-]+$/.test(code)) return { ok: false, message: '코드에 쓸 수 없는 글자가 있습니다. 로그인 화면에 나온 코드만 붙여 넣으세요.' };
  if (code.length < 8 || code.length > 600) return { ok: false, message: '코드 길이가 맞지 않습니다. 로그인 화면에 나온 코드 전체를 붙여 넣으세요.' };
  return { ok: true, code };
}

function codeScript(pane, input) {
  if (!paneOk(pane)) throw new Error('invalid pane');
  const c = checkCode(input);
  if (!c.ok) throw new Error(c.message);
  // -- : a code may start with '-', which tmux would read as an option.
  return `tmux send-keys -t '${pane}' -l -- '${c.code}' && tmux send-keys -t '${pane}' Enter && echo WA_OK\n`;
}

// Closes the login window (its CLI first, when still running), only while it still has the name it was made
// with: a window the user renamed or reused is left. The session made for it goes with its last window.
function endScript(pane, name, wait = 0) {
  if (!paneOk(pane)) throw new Error('invalid pane');
  if (!/^login-[A-Za-z0-9._-]{1,40}$/.test(name)) throw new Error('invalid window name');
  return `(w=$(tmux display-message -p -t '${pane}' '#{window_name}' 2>/dev/null) || { echo WA_OK; exit 0; }\n` +
    `[ "$w" = '${name}' ] || { echo WA_KEPT; exit 0; }\n` +
    (wait ? `sleep ${Math.min(5, Math.max(1, Math.round(wait)))}\n` : '') +
    `tmux kill-window -t '${pane}' && echo WA_OK)\n`;
}

const URL_RE = /https:\/\/[^\s<>"'`]+/g;
const URL_CHARS = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/;

// The last sign-in address in the pane text (an allowed host only, normalized: authHref). A line exactly as
// wide as the pane that ends inside the address goes on with the next line's leading run (a CLI that wraps
// by itself). tmux's own wraps are joined by capture-pane -J already, so a longer line is one whole line, and
// a next line that starts like prose (a word and a space: "Paste code here") is never part of it.
function findUrl(text, width = 0) {
  const lines = String(text).split('\n').map((l) => l.replace(/\r$/, ''));
  let found = null;
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i].matchAll(URL_RE)) {
      let url = m[0];
      let j = i;
      while (width > 0 && m.index + m[0].length === lines[i].length && lines[j].length === width && j + 1 < lines.length) {
        if (/^[A-Za-z]+ /.test(lines[j + 1])) break;
        const more = URL_CHARS.exec(lines[j + 1]);
        if (!more) break;
        url += more[0];
        j++;
        if (more[0].length < lines[j].length) break;
      }
      url = url.replace(/[.,;:)\]]+$/, '');
      const href = authHref(url);
      if (href) found = href;
    }
  }
  return found;
}

// Codex's one-time code: the line after "one-time code", else any XXXX-XXXXX on its own line.
function findDeviceCode(text) {
  const lines = String(text).split('\n').map((l) => l.trim());
  const codeRe = /^[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8})+$/;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/one-time code/i.test(lines[i])) continue;
    for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) if (codeRe.test(lines[j])) return lines[j];
  }
  for (let i = lines.length - 1; i >= 0; i--) if (codeRe.test(lines[i])) return lines[i];
  return null;
}

const RESULTS = {
  claude: [
    [/Login successful/i, 'ok'],
    [/Couldn't log in:.*(?:code|expired)/i, 'code'],
    [/Couldn't log in|OAuth error|Login failed/i, 'failed'],
  ],
  codex: [
    [/Successfully logged in/i, 'ok'],
    [/device auth timed out|expired/i, 'expired'],
    [/device code login is not enabled/i, 'disabled'],
    [/Error logging in|failed to request device code/i, 'failed'],
  ],
};
const MISSING = { claude: /(?:claude: (?:command )?not found|command not found: claude)/, codex: /(?:codex: (?:command )?not found|command not found: codex)/ };

// The state of a login pane: { state: 'starting' | 'browser' | 'ok' | 'fail', url, code (Codex), prompt (Claude
// asks for the code), reason ('missing', 'code', 'expired', 'disabled', 'failed'), detail (the CLI's line) }.
// The last result line counts (a pane holds one login, but a line may repeat while it redraws).
function parsePane(kind, text, width = 0) {
  if (!KINDS.includes(kind)) throw new Error('choose claude or codex');
  const s = String(text);
  const lines = s.split('\n');
  const url = findUrl(s, width);
  const out = { state: url ? 'browser' : 'starting', url, code: kind === 'codex' ? findDeviceCode(s) : null,
    prompt: kind === 'claude' && /Paste code here/i.test(s), reason: null, detail: null };
  let at = -1;
  for (let i = 0; i < lines.length; i++) {
    if (MISSING[kind].test(lines[i])) { at = i; out.state = 'fail'; out.reason = 'missing'; out.detail = lines[i].trim(); continue; }
    for (const [re, r] of RESULTS[kind]) {
      if (!re.test(lines[i])) continue;
      if (i >= at) { at = i; out.state = r === 'ok' ? 'ok' : 'fail'; out.reason = r === 'ok' ? null : r; out.detail = lines[i].trim().slice(0, 300); }
      break;
    }
  }
  return out;
}

// The Korean line for a failed login.
function failText(kind, reason) {
  const label = LABELS[kind] || kind;
  return {
    missing: `서버에 ${label}가 설치되어 있지 않습니다. 설정 > AI 프로그램 설치에서 먼저 설치하세요.`,
    code: '붙여 넣은 코드가 맞지 않거나 시간이 지났습니다. 다시 시도를 눌러 로그인부터 새로 하세요.',
    expired: '로그인 시간(15분)이 지났습니다. 다시 시도를 눌러 새 코드를 받으세요.',
    disabled: '이 ChatGPT 계정(워크스페이스)은 기기 코드 로그인이 꺼져 있습니다. 관리자에게 Codex 기기 코드 로그인을 켜 달라고 하세요.',
    gone: '로그인 창이 닫혔습니다. 다시 시도하세요.',
  }[reason] || '로그인하지 못했습니다. 다시 시도하세요.';
}

module.exports = { KINDS, COMMANDS, AUTH_HOSTS, SESSION, isAuthUrl, authHref, windowName, startScript, parseStart, captureScript, parseCapture,
  checkCode, codeScript, endScript, findUrl, findDeviceCode, parsePane, failText };
