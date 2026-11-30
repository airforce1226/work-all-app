#!/bin/bash
# share-claude.py against a throwaway HOME: a second folder ends up linked to ~/.claude, nothing is lost.
set -eu
unset CLAUDE_CONFIG_DIR CODEX_HOME
repo=$(cd "$(dirname "$0")/../.." && pwd)
H=$(mktemp -d)
trap 'rm -rf "$H"' EXIT
export HOME="$H"
c=$H/.claude; d=$H/.claude-2
mkdir -p "$c/skills/mr" "$c/skills/synced/a" "$c/hud" "$c/plugins/cache/x" "$c/plugins/oh-my-claudecode" \
  "$c/projects/-p-a/memory" "$c/projects/-p-b/memory"
mkdir -p "$d/skills/mine" "$d/skills/synced/b" "$d/plugins/marketplaces/m" "$d/plugins/oh-my-claudecode" \
  "$d/projects/-p-a/memory" "$d/projects/-p-c/memory"
echo '{"theme":"dark"}' > "$c/settings.json"; echo 'default rules' > "$c/CLAUDE.md"
echo '{"theme":"light"}' > "$d/settings.json"; echo 'dev rules' > "$d/CLAUDE.md"; echo '{}' > "$d/.claude.json"
echo 'k' > "$c/skills/mr/SKILL.md"; echo 'mine' > "$d/skills/mine/SKILL.md"
echo '{"a":1}' > "$c/plugins/oh-my-claudecode/.usage-cache.json"; echo '{"b":2}' > "$d/plugins/oh-my-claudecode/.usage-cache.json"
echo '{"plugins":{"p1":[1]}}' > "$c/plugins/installed_plugins.json"
printf -- '- [A](a.md) — a\n' > "$c/projects/-p-a/memory/MEMORY.md"; echo a > "$c/projects/-p-a/memory/a.md"
printf -- '- [A](a.md) — a\n- [Z](z.md) — z\n' > "$d/projects/-p-a/memory/MEMORY.md"; echo z > "$d/projects/-p-a/memory/z.md"
echo c > "$d/projects/-p-c/memory/c.md"; echo '{}' > "$d/projects/-p-a/s1.jsonl"
python3 "$repo/server/share-claude.py" >/dev/null
python3 "$repo/server/share-claude.py" >/dev/null  # again: nothing changes
python3 - "$H" <<'PY'
import os, sys, json
h = sys.argv[1]; c = h + "/.claude"; d = h + "/.claude-2"
def link(rel):
    p = os.path.join(d, rel)
    assert os.path.islink(p) and os.path.realpath(p) == os.path.realpath(os.path.join(c, rel)), rel + " not linked"
for rel in ["settings.json", "CLAUDE.md", "hud", "skills/mr", "skills/mine", "plugins/cache", "plugins/marketplaces",
            "plugins/installed_plugins.json", "projects/-p-a/memory", "projects/-p-b/memory", "projects/-p-c/memory"]:
    link(rel)
assert json.load(open(c + "/settings.json")) == {"theme": "dark"}, "default settings must win on the first run"
assert open(c + "/skills/mine/SKILL.md").read() == "mine\n", "folder-only skill moved to ~/.claude"
assert os.path.isdir(c + "/plugins/marketplaces/m"), "folder-only marketplace moved"
for rel in ["skills/synced", "plugins/oh-my-claudecode", "projects/-p-a", ".claude.json"]:
    assert not os.path.islink(os.path.join(d, rel)), rel + " must stay per folder"
assert json.load(open(d + "/plugins/oh-my-claudecode/.usage-cache.json")) == {"b": 2}, "usage cache mixed"
assert os.path.isfile(d + "/projects/-p-a/s1.jsonl"), "transcript lost"
m = c + "/projects/-p-a/memory"
assert sorted(os.listdir(m)) == ["MEMORY.md", "a.md", "z.md"], os.listdir(m)
assert "z.md" in open(m + "/MEMORY.md").read() and open(m + "/MEMORY.md").read().count("a.md") == 1, "index merge"
assert open(c + "/projects/-p-c/memory/c.md").read() == "c\n"
b = [os.path.join(r, f) for r, _, fs in os.walk(d + "/wa-share-backup") for f in fs]
assert any(x.endswith("/settings.json") for x in b) and any(x.endswith("/CLAUDE.md") for x in b), "backups missing"
assert os.path.exists(d + "/.wa-share")
PY
# Claude Code rewrites a plugin list by rename: the hook folds the newer file back and links it again.
rm "$d/plugins/installed_plugins.json"; echo '{"plugins":{"p1":[1],"p2":[2]}}' > "$d/plugins/installed_plugins.json"
touch -d '1 minute ago' "$c/plugins/installed_plugins.json"
# A new project's memory written in the folder first.
mkdir -p "$d/projects/-p-new/memory"; echo n > "$d/projects/-p-new/memory/n.md"
out=$(echo '{}' | CLAUDE_CONFIG_DIR="$d" python3 "$repo/server/share-claude.py" --hook)
[ -z "$out" ] || { echo "FAIL: hook printed: $out"; exit 1; }
python3 - "$H" <<'PY'
import os, sys, json
h = sys.argv[1]; c = h + "/.claude"; d = h + "/.claude-2"
p = d + "/plugins/installed_plugins.json"
assert os.path.islink(p), "plugin list not re-linked"
assert "p2" in json.load(open(c + "/plugins/installed_plugins.json"))["plugins"], "newer plugin list lost"
assert os.path.islink(d + "/projects/-p-new/memory") and os.path.isfile(c + "/projects/-p-new/memory/n.md"), "new memory not folded"
PY
# The hook leaves an unshared folder alone and never fails.
mkdir -p "$H/.claude-3"; echo '{"x":1}' > "$H/.claude-3/settings.json"
echo '{}' | CLAUDE_CONFIG_DIR="$H/.claude-3" python3 "$repo/server/share-claude.py" --hook
[ ! -L "$H/.claude-3/settings.json" ] || { echo "FAIL: hook shared an unshared folder"; exit 1; }
echo '{}' | CLAUDE_CONFIG_DIR="$c" python3 "$repo/server/share-claude.py" --hook
[ ! -L "$c/settings.json" ] || { echo "FAIL: default folder touched"; exit 1; }
# Folders or files shared by hand (a parent link, a link the other way): nothing is removed, nothing loops.
for case in plugins projects back; do
  rm -rf "$H"/.claude "$H"/.claude-*; mkdir -p "$c/plugins/cache/x" "$c/projects/-p/memory" "$d/skills/s"
  echo keep > "$c/plugins/cache/x/f"; echo '{"p":1}' > "$c/plugins/installed_plugins.json"; echo m > "$c/projects/-p/memory/m.md"
  echo '{}' > "$c/settings.json"; echo '{}' > "$d/.claude.json"; echo s > "$d/skills/s/SKILL.md"
  case $case in
    plugins) ln -s "$c/plugins" "$d/plugins" ;;
    projects) ln -s "$c/projects" "$d/projects" ;;
    back) mkdir -p "$c/skills"; ln -s "$d/skills/s" "$c/skills/s"; echo r > "$d/CLAUDE.md"; ln -s "$d/CLAUDE.md" "$c/CLAUDE.md" ;;
  esac
  python3 "$repo/server/share-claude.py" .claude-2 >/dev/null
  [ "$(cat "$c/plugins/cache/x/f")" = keep ] && [ -s "$c/plugins/installed_plugins.json" ] && [ "$(cat "$c/projects/-p/memory/m.md")" = m ] \
    && [ "$(cat "$d/skills/s/SKILL.md")" = s ] || { echo "FAIL: $case: data lost"; exit 1; }
  [ "$case" != back ] || [ "$(cat "$c/CLAUDE.md")" = r ] || { echo "FAIL: back: CLAUDE.md lost"; exit 1; }
done
# Two backups of one path in the same second are both kept.
rm -rf "$H"/.claude "$H"/.claude-*; mkdir -p "$c/plugins" "$d/plugins"; echo '{}' > "$d/.claude.json"; echo '{}' > "$d/.wa-share"
echo '{"a":{"x":1}}' > "$c/plugins/known_marketplaces.json"
for v in 1 2; do
  rm -f "$d/plugins/known_marketplaces.json"; echo "{\"b$v\":{}}" > "$d/plugins/known_marketplaces.json"
  touch -d '1 minute ago' "$d/plugins/known_marketplaces.json"
  python3 "$repo/server/share-claude.py" .claude-2 >/dev/null
done
[ "$(find "$d/wa-share-backup" -type f | wc -l)" = 2 ] || { echo "FAIL: a backup was overwritten"; exit 1; }
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert set(d)=={"a","b1","b2"}, d' "$c/plugins/known_marketplaces.json"
# The registered hook command exits 0 even without the script (a Stop hook's 2 would block stopping).
cmd='f="$HOME/.claude/hooks/share-claude.py"; [ ! -f "$f" ] || python3 "$f" --hook; exit 0'
grep -qF "$cmd" "$repo/server/install-notify-hook.sh" || { echo "FAIL: hook command differs from the test's"; exit 1; }
echo '{}' | sh -c "$cmd" || { echo "FAIL: hook without the script exits $?"; exit 1; }
echo "ok"
