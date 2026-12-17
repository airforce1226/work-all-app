#!/bin/bash
# Runs install-notify-hook.sh twice against a throwaway HOME and checks the result.
set -eu
# Nothing of the session that runs the test may point the scripts at a real folder: only $H is written.
unset CLAUDE_CONFIG_DIR CODEX_HOME WA_HOOK_SHARE WA_HOOK_NO_SWEEP WA_HOOK_ONLY_DEFAULTS WA_HOOK_RULES WA_HOOK_TEMPLATE XDG_CONFIG_HOME TMUX
repo=$(cd "$(dirname "$0")/../.." && pwd)
H=$(mktemp -d)
trap 'rm -rf "$H"' EXIT
export HOME="$H"
mkdir -p "$H/.claude" "$H/.codex"
cat > "$H/.claude/settings.json" <<'JSON'
{"theme": "dark", "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "echo unrelated"}]}]}}
JSON
bash "$repo/server/install-notify-hook.sh" >/dev/null
bash "$repo/server/install-notify-hook.sh" >/dev/null
[ -f "$H/.claude/hooks/toast-log.py" ] || { echo "FAIL: hook script missing"; exit 1; }
python3 - "$H" <<'PY'
import json, sys
h = sys.argv[1]
def count(path, ev, needle="toast-log.py"):
    d = json.load(open(path, encoding="utf-8"))
    return sum(1 for g in d["hooks"].get(ev, []) for x in g["hooks"] if needle in x.get("command", ""))
s = h + "/.claude/settings.json"
d = json.load(open(s, encoding="utf-8"))
assert d["theme"] == "dark", "unrelated key lost"
assert any(x.get("command") == "echo unrelated" for g in d["hooks"]["Stop"] for x in g["hooks"]), "unrelated hook lost"
assert count(s, "Stop") == 1 and count(s, "Notification") == 1, "claude hooks not exactly once"
c = h + "/.codex/hooks.json"
assert count(c, "Stop") == 1 and count(c, "PermissionRequest") == 1, "codex hooks not exactly once"
assert count(c, "Stop", "toast-log.py\" codex") == 1, "codex arg missing"
PY
# Without ~/.codex and without settings.json: file is created, no codex file.
rm -rf "$H/.codex" "$H/.claude"
bash "$repo/server/install-notify-hook.sh" >/dev/null
[ -f "$H/.claude/settings.json" ] || { echo "FAIL: settings.json not created"; exit 1; }
[ ! -e "$H/.codex" ] || { echo "FAIL: codex dir created"; exit 1; }
# A second folder (계정 추가 runs with CLAUDE_CONFIG_DIR) is linked to ~/.claude, and the share hook lands
# in ~/.claude/settings.json once; the repair mode (WA_HOOK_SHARE) shares one not shared yet.
mkdir -p "$H/.claude-2" "$H/.claude-3"
echo '{"theme":"light"}' > "$H/.claude-2/settings.json"; echo '{}' > "$H/.claude-3/settings.json"
CLAUDE_CONFIG_DIR="$H/.claude-2" bash "$repo/server/install-notify-hook.sh" >/dev/null
CLAUDE_CONFIG_DIR="$H/.claude-3" WA_HOOK_ONLY_DEFAULTS=1 WA_HOOK_SHARE=1 bash "$repo/server/install-notify-hook.sh" >/dev/null
for n in 2 3; do
  [ -L "$H/.claude-$n/settings.json" ] && [ -f "$H/.claude-$n/.wa-share" ] || { echo "FAIL: ~/.claude-$n not shared"; exit 1; }
done
python3 - "$H" <<'PY'
import json, sys
d = json.load(open(sys.argv[1] + "/.claude/settings.json", encoding="utf-8"))
for ev in ("SessionStart", "Stop"):
    n = sum(1 for g in d["hooks"].get(ev, []) for x in g["hooks"] if "share-claude.py" in x.get("command", ""))
    assert n == 1, ev + " share hook not exactly once"
assert "toast-log.py" in json.dumps(d["hooks"]["Stop"]), "toast hook lost"
PY

[ ! -e "$H/.claude/wa-codex-fallback" ]
bash "$repo/server/install-notify-hook.sh" --codex-fallback .codex-2 >/dev/null
bash "$repo/server/install-notify-hook.sh" --codex-fallback .codex-2 >/dev/null
python3 - "$H" <<'PY'
import json, pathlib, sys
home = pathlib.Path(sys.argv[1])
assert (home / ".claude" / "wa-codex-fallback").read_text().strip() == ".codex-2"
for name in (".claude", ".claude-2", ".claude-3"):
    groups = json.loads((home / name / "settings.json").read_text())["hooks"]["StopFailure"]
    assert len(groups) == 1 and groups[0]["matcher"] == "rate_limit"
    assert groups[0]["hooks"][0]["async"] is True
PY
bash "$repo/server/install-notify-hook.sh" --no-codex-fallback >/dev/null
[ ! -e "$H/.claude/wa-codex-fallback" ]
python3 -B "$repo/tests/server/test_codex_fallback.py"
echo "ok"
