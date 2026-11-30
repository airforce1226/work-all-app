#!/bin/bash
# Runs toast-log.py against a throwaway HOME with a stub tmux (no tmux server is reached) and checks the
# event kind after the window index: s for Stop, n for Notification and PermissionRequest.
set -eu
# Nothing of the session that runs the test may point the scripts at a real folder: only $H is written.
unset CLAUDE_CONFIG_DIR CODEX_HOME WA_HOOK_NO_SWEEP WA_HOOK_ONLY_DEFAULTS WA_HOOK_RULES WA_HOOK_TEMPLATE XDG_CONFIG_HOME TMUX
repo=$(cd "$(dirname "$0")/../.." && pwd)
H=$(mktemp -d)
trap 'rm -rf "$H"' EXIT
mkdir -p "$H/.claude" "$H/bin"
printf '#!/bin/sh\nprintf "alpha-web\\t4\\n"\n' > "$H/bin/tmux"
chmod +x "$H/bin/tmux"
hook() { printf '%s' "$1" | env -u TMUX HOME="$H" TMUX_PANE=%9 PATH="$H/bin:$PATH" python3 "$repo/server/toast-log.py" "${@:2}"; }
hook '{"hook_event_name":"Stop","cwd":"/h/project/alpha-web-wt-ID-1","last_assistant_message":"done"}'
hook '{"hook_event_name":"Notification","cwd":"/h/project/alpha-web","message":"ask"}'
hook '{"hook_event_name":"Notification","notification_type":"idle_prompt","cwd":"/h/project/alpha-web"}'
hook '{"hook_event_name":"PermissionRequest","cwd":"/h/project/alpha-web","tool_name":"shell"}' codex
expected=$(printf 'Claude · alpha-web (#4s alpha-web-wt-ID-1)\tdone\nClaude · alpha-web (#4n)\task\nCodex · alpha-web (#4n)\t권한 확인 필요: shell')
actual=$(cat "$H/.claude/notify.log")
[ "$actual" = "$expected" ] || { echo "FAIL: notify.log was:"; echo "$actual"; exit 1; }
echo "ok"
