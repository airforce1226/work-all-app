// 설정 > Codex 이어가기: the server account's opt-in Claude -> Codex handoff (server/codex_fallback.py), which
// server/install-notify-hook.sh turns on with --codex-fallback [.codex-N] and off with --no-codex-fallback.
// STATE_SCRIPT reads what is there (no credentials are read: only whether a Codex folder has auth.json);
// toggleScript runs the published installer, the same command a person would type on the server.
'use strict';
const { HOOKS } = require('./usage');

// The installer's own check of the folder name (install-notify-hook.sh), applied before any shell is built.
const FOLDER_RE = /^\.codex(-[A-Za-z0-9._-]{1,64})?$/;
const isFolder = (s) => typeof s === 'string' && FOLDER_RE.test(s);
// An installer that knows the option has this in its text; it also needs codex_fallback.py next to it.
const OPTION = '--codex-fallback';

// Prints one WA_CODEX_FALLBACK=<json> line: flag (~/.claude/wa-codex-fallback's text, null without the
// file), registered (a StopFailure hook running toast-log.py in ~/.claude/settings.json), hook (the first
// installer of HOOKS that can do it), hookOld (one found that cannot), logins (~/.codex* with auth.json).
// In a subshell: the control channel is one long-lived sh, which an exit here would end.
const STATE_SCRIPT = String.raw`(command -v python3 >/dev/null 2>&1 || { echo 'WA_CODEX_FALLBACK={"python":false}'; exit 0; }
python3 - <<'PY'
import glob, json, os, re
home = os.path.expanduser("~")
out = {"flag": None, "registered": False, "hook": None, "hookOld": None, "logins": []}
try:
    with open(os.path.join(home, ".claude", "wa-codex-fallback"), encoding="utf-8") as f:
        out["flag"] = f.read(200).strip()
except FileNotFoundError:
    pass
except Exception:
    out["flag"] = ""
try:
    with open(os.path.join(home, ".claude", "settings.json"), encoding="utf-8") as f:
        s = json.load(f)
    groups = (s.get("hooks") or {}).get("StopFailure") or []
    out["registered"] = any("toast-log.py" in str(h.get("command", "")) for g in groups if isinstance(g, dict)
                            for h in (g.get("hooks") or []) if isinstance(h, dict))
except Exception:
    pass
for h in ${JSON.stringify(HOOKS)}:
    try:
        with open(h, "rb") as f:
            text = f.read(400000)
    except Exception:
        continue
    if b"${OPTION}" in text and os.path.isfile(os.path.join(os.path.dirname(h), "codex_fallback.py")):
        out["hook"] = h
        break
    out["hookOld"] = out["hookOld"] or h
rx = re.compile(r"${FOLDER_RE.source}")
for n in sorted(os.path.basename(d.rstrip("/")) for d in glob.glob(home + "/.codex*/")):
    if rx.match(n) and os.path.isfile(os.path.join(home, n, "auth.json")):
        out["logins"].append(n)
print("WA_CODEX_FALLBACK=" + json.dumps(out))
PY
)
`;

// -> { python, on, folder, registered, hook, hookOld, logins } or null when the line is missing or broken.
// on: the flag file is there (the installer's own switch); folder: the Codex folder it names, when valid.
function parse(text) {
  const m = /^WA_CODEX_FALLBACK=(\{.*\})\s*$/m.exec(String(text));
  if (!m) return null;
  let d;
  try { d = JSON.parse(m[1]); } catch { return null; }
  if (!d || typeof d !== 'object') return null;
  const flag = typeof d.flag === 'string' ? d.flag : null;
  const hook = HOOKS.includes(d.hook) ? d.hook : null;
  return {
    python: d.python !== false,
    on: flag !== null,
    folder: isFolder(flag) ? flag : null,
    registered: d.registered === true,
    hook,
    hookOld: !hook && HOOKS.includes(d.hookOld) ? d.hookOld : null,
    logins: [...new Set((Array.isArray(d.logins) ? d.logins : []).filter(isFolder))],
  };
}

// The folder the select starts on: the flag file's, else .codex, else the first logged-in one (null: none).
function defaultFolder(st) {
  if (!st) return null;
  if (st.folder && st.logins.includes(st.folder)) return st.folder;
  if (st.logins.includes('.codex')) return '.codex';
  return st.logins[0] || null;
}

// Runs the installer for the default Claude folder (no CLAUDE_CONFIG_DIR, no defaults-only mode), its output
// kept to the last lines, then WA_CODEX_FALLBACK_EXIT=<code>. In a subshell.
function toggleScript(hook, on, folder) {
  if (!HOOKS.includes(hook)) throw new Error('unknown hook installer');
  if (on && !isFolder(folder)) throw new Error('Codex 폴더 이름이 올바르지 않습니다');
  const args = on ? `${OPTION} '${folder}'` : '--no-codex-fallback';
  return `(unset CLAUDE_CONFIG_DIR CODEX_HOME WA_HOOK_ONLY_DEFAULTS WA_HOOK_RULES WA_HOOK_SHARE WA_HOOK_TEMPLATE WA_HOOK_NO_SWEEP\n` +
    `out=$(bash '${hook}' ${args} 2>&1); c=$?\n` +
    `printf '%s\\n' "$out" | tail -n 8\n` +
    `echo "WA_CODEX_FALLBACK_EXIT=$c")\n`;
}

// -> { code, text }: code null when the exit line is missing; text the installer's last lines.
function parseToggle(out) {
  const lines = String(out).replace(/\r/g, '').split('\n');
  let code = null;
  const rest = [];
  for (const line of lines) {
    const m = /^WA_CODEX_FALLBACK_EXIT=(\d+)$/.exec(line);
    if (m) code = Number(m[1]);
    else if (line.trim()) rest.push(line);
  }
  return { code, text: rest.join('\n') };
}

module.exports = { FOLDER_RE, isFolder, STATE_SCRIPT, parse, defaultFolder, toggleScript, parseToggle };
