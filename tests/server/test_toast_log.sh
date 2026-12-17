#!/bin/bash
# Runs toast-log.py against a throwaway HOME with a stub tmux (no tmux server is reached) and checks the
# event kind after the window index: s for Stop, n for Notification and PermissionRequest.
set -eu
# Nothing of the session that runs the test may point the scripts at a real folder: only $H is written.
unset CLAUDE_CONFIG_DIR CODEX_HOME WA_HOOK_NO_SWEEP WA_HOOK_ONLY_DEFAULTS WA_HOOK_RULES WA_HOOK_TEMPLATE XDG_CONFIG_HOME TMUX CLAUDE_CODE_ENTRYPOINT
repo=$(cd "$(dirname "$0")/../.." && pwd)
H=$(mktemp -d)
trap 'rm -rf "$H"' EXIT
mkdir -p "$H/.claude" "$H/bin"
cat > "$H/bin/tmux" <<'STUB'
#!/bin/sh
printf 'alpha-web\t4\t%%9\t%s\t/h/project/alpha-web\n' "$PPID"
STUB
chmod +x "$H/bin/tmux"
hook() { printf '%s' "$1" | env -u TMUX HOME="$H" TMUX_PANE=%9 PATH="$H/bin:$PATH" python3 "$repo/server/toast-log.py" "${@:2}"; }
hook '{"hook_event_name":"Stop","cwd":"/h/project/alpha-web-wt-ID-1","last_assistant_message":"done"}'
# A claude -p (or SDK) run is nobody's window: it notifies nothing; the terminal Claude (cli) does. The stub
# "claude" runs the hook as Claude Code does, its input a pipe (no terminal), so the test's own terminal is not read.
cat > "$H/bin/claude" <<'STUB'
#!/bin/sh
python3 "$WA_HOOK"
STUB
chmod +x "$H/bin/claude"
helper() { printf '%s' "$1" | env -u TMUX HOME="$H" TMUX_PANE=%9 PATH="$H/bin:$PATH" CLAUDE_CODE_ENTRYPOINT=sdk-cli WA_HOOK="$repo/server/toast-log.py" "$H/bin/claude"; }
helper '{"hook_event_name":"Stop","cwd":"/h/project/alpha-web","last_assistant_message":"helper"}'
helper '{"hook_event_name":"Notification","cwd":"/h/project/alpha-web","message":"helper ask"}'
CLAUDE_CODE_ENTRYPOINT=cli hook '{"hook_event_name":"Notification","cwd":"/h/project/alpha-web","message":"ask"}'
hook '{"hook_event_name":"Notification","notification_type":"idle_prompt","cwd":"/h/project/alpha-web"}'
hook '{"hook_event_name":"PermissionRequest","cwd":"/h/project/alpha-web","tool_name":"shell"}' codex
# StopFailure goes to Codex only for an account that chose it (install-notify-hook.sh --codex-fallback): none here.
hook '{"hook_event_name":"StopFailure","error":"rate_limit","cwd":"/h/project/alpha-web"}'
# A Claude in a tmux server of its own (an agent's test run): not a window on the screen. Only where the usual
# server runs; without it every run notifies as before.
if [ -S "/tmp/tmux-$(id -u)/default" ]; then
  printf '%s' '{"hook_event_name":"Stop","cwd":"/h/project/alpha-web","last_assistant_message":"own server"}' |
    env HOME="$H" TMUX="$H/tmux-$(id -u)/default,1,0" TMUX_PANE=%0 PATH="$H/bin:$PATH" python3 "$repo/server/toast-log.py"
fi
expected=$(printf 'Claude · alpha-web (#4s%%9 alpha-web-wt-ID-1)\tdone\nClaude · alpha-web (#4n%%9)\task\nCodex · alpha-web (#4n%%9)\t권한 확인 필요: shell')
actual=$(cat "$H/.claude/notify.log")
[ "$actual" = "$expected" ] || { echo "FAIL: notify.log was:"; echo "$actual"; exit 1; }
echo "ok"
