#!/usr/bin/env python3
"""work-all's status line for Claude Code (settings.json "statusLine", set by install-notify-hook.sh).

Claude Code runs it with its status JSON on stdin. It keeps rate_limits (the plan's 5-hour and weekly use)
in <config folder>/wa-statusline.json, where work-all's usage panel reads them for accounts without the
OMC HUD, and prints one short line: "Opus 5.5 · 5h 12% · 주간 79%". The config folder is CLAUDE_CONFIG_DIR
(a second account's folder) or ~/.claude. Never fails: on any error it prints what it can and exits 0.
"""
import json
import os
import sys
import tempfile
import time


def pct(limit):
    try:
        return "%d%%" % round(float(limit["used_percentage"]))
    except Exception:
        return None


def keep(d):
    rl = d.get("rate_limits")
    if not isinstance(rl, dict) or not any(isinstance(x, dict) and pct(x) for x in rl.values()):
        return  # nothing usable: the last good numbers stay
    folder = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
    if not os.path.isdir(folder):
        return
    model = d.get("model") if isinstance(d.get("model"), dict) else {}
    data = {"rate_limits": rl, "model": model.get("display_name"), "at": time.time()}
    fd, tmp = tempfile.mkstemp(prefix=".wa-statusline.", dir=folder)  # mode 600
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.replace(tmp, os.path.join(folder, "wa-statusline.json"))
    finally:
        if os.path.exists(tmp):  # left only when the write or the rename failed
            os.unlink(tmp)


def main():
    try:
        d = json.loads(sys.stdin.read() or "{}")
    except Exception:
        return
    if not isinstance(d, dict):
        return
    parts = []
    model = d.get("model")
    if isinstance(model, dict) and model.get("display_name"):
        parts.append(str(model["display_name"]))
    rl = d.get("rate_limits") if isinstance(d.get("rate_limits"), dict) else {}
    for key, label in (("five_hour", "5h"), ("seven_day", "주간")):
        p = pct(rl.get(key)) if isinstance(rl.get(key), dict) else None
        if p:
            parts.append(label + " " + p)
    try:
        keep(d)
    except Exception:
        pass
    if parts:  # UTF-8 whatever the locale says (a C locale would fail on 주간)
        sys.stdout.buffer.write((" · ".join(parts) + "\n").encode("utf-8"))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass
    sys.exit(0)
