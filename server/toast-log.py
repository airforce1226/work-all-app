#!/usr/bin/env python3
"""Queue a Windows toast for the PC: append one line to ~/.claude/notify.log.

The PC runs claude-notify.ps1 (started by work-all), which follows this file
over ssh (`tail -F`) and shows each line as a toast. Line format: title<TAB>body.
Wired to the Stop and Notification hooks; never fails the hook.
Codex uses the same script with argument "codex" from ~/.codex/hooks.json (Stop, PermissionRequest);
Codex hook payloads use the same field names (hook_event_name, cwd, last_assistant_message).
"""
import json
import os
import re
import subprocess
import sys

LOG = os.path.expanduser("~/.claude/notify.log")
MAX_BYTES = 256 * 1024  # rotate so the log does not grow forever; tail -F follows the new file


def one_line(text, limit):
    text = " ".join(str(text or "").split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


# "<session>", "<session> (<cwd basename>)" or with the tmux window index and the event kind:
# "<session> (#4s%12 <cwd basename>)", s = the turn ended (Stop), n = Claude asks (Notification, PermissionRequest),
# %12 = the tmux pane (TMUX_PANE) the hook ran in.
# The PC launcher drops the parenthesised part to find the tab; the work-all app reads #<index> to badge
# the window and the kind to /compact only a finished turn. The folder name is shortened to fit `room`
# so the closing parenthesis survives.
def session_label(cwd, room=80, kind=""):
    name = window = ""
    pane = os.environ.get("TMUX_PANE")
    if pane:
        try:
            out = subprocess.run(
                ["tmux", "display", "-p", "-t", pane, "#S\t#I"],
                capture_output=True, text=True, timeout=2,
            ).stdout.strip()
            name, _, window = out.partition("\t")
        except Exception:
            name = window = ""
    base = os.path.basename(cwd.rstrip("/")) if cwd else ""
    extra = []
    if name and window.isdigit():
        # The pane id after the kind ("#4s%12"): the app keeps the waiting state per pane.
        # Readers before it stop at the kind, so the line stays readable for them.
        tag = pane if kind and re.fullmatch(r"%[0-9]+", pane or "") else ""
        extra.append("#" + window + kind + tag)  # first: the title is cut at 80 characters
    if name and base and base != name:
        extra.append(base)
    if extra:
        label = f"{name} ({' '.join(extra)})"
        if len(label) > room and base in extra:
            keep = max(0, len(base) - (len(label) - room) - 1)
            extra[-1] = base[:keep] + "…" if keep else ""
            label = f"{name} ({' '.join(x for x in extra if x)})"
        return label
    return name or base or "claude"


def main():
    app = "Codex" if sys.argv[1:2] == ["codex"] else "Claude"
    try:
        data = json.load(sys.stdin)
    except Exception:
        data = {}
    event = data.get("hook_event_name", "")
    if event == "Notification":
        # idle_prompt repeats the Stop toast a minute later; the bell still rings for it.
        if data.get("notification_type") == "idle_prompt":
            return
        body = data.get("message") or "확인이 필요합니다"
        kind = "n"
    elif event == "PermissionRequest":
        tool = data.get("tool_name") or "tool"
        body = f"권한 확인 필요: {tool}"
        kind = "n"
    elif event == "Stop":
        body = data.get("last_assistant_message") or "작업이 끝났습니다"
        kind = "s"
    else:
        return
    title = f"{app} · {session_label(data.get('cwd', ''), 80 - len(app) - 3, kind)}"
    line = f"{one_line(title, 80)}\t{one_line(body, 200)}\n"
    try:
        if os.path.getsize(LOG) > MAX_BYTES:
            os.replace(LOG, LOG + ".1")
    except OSError:
        pass
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(line)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass
    sys.exit(0)
