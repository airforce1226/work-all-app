#!/usr/bin/env python3
"""Queue a Windows toast for the PC: append one line to ~/.claude/notify.log.

The PC runs claude-notify.ps1 (started by work-all), which follows this file
over ssh (`tail -F`) and shows each line as a toast. Line format: title<TAB>body.
Wired to the Stop and Notification hooks (and StopFailure for the opt-in Codex fallback); never fails the hook.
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


def notification_target(cwd):
    """The hook's actual pane, or its project without a guessed pane.

    A long-lived agent server can inherit TMUX_PANE from a terminal that has since been reused.
    Only a pane whose process is an ancestor of this hook is a trustworthy pane destination.
    """
    ancestors = set()
    pid = os.getpid()
    for _ in range(64):
        if pid < 2 or pid in ancestors:
            break
        ancestors.add(pid)
        try:
            pid = int(open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()[1])
        except (OSError, ValueError, IndexError):
            break
    rows = []
    try:
        result = subprocess.run(
            ["tmux", "list-panes", "-a", "-F",
             "#{session_name}\t#{window_index}\t#{pane_id}\t#{pane_pid}\t#{pane_current_path}"],
            capture_output=True, text=True, timeout=2,
        )
        for line in result.stdout.splitlines():
            p = line.split("\t", 4)
            if len(p) == 5 and p[1].isdigit() and re.fullmatch(r"%[0-9]+", p[2]) and p[3].isdigit():
                rows.append(p)
    except Exception:
        pass
    own = [p for p in rows if int(p[3]) in ancestors]
    panes = {p[2] for p in own}
    if len(panes) == 1:
        p = next((p for p in own if not re.search(r"__wa[0-9a-f]{8}$", p[0])), own[0])
        name = re.sub(r"__wa[0-9a-f]{8}$", "", p[0])
        return name, p[1], p[2]
    # No process relationship (e.g. a detached Codex server): cwd can identify a project, but cannot
    # distinguish several agents in that project. Leave the pane unknown rather than use stale TMUX_PANE.
    cwd = os.path.normpath(cwd) if cwd else ""
    project = os.path.join(os.path.expanduser("~"), "project") + os.sep
    if cwd.startswith(project):
        return cwd[len(project):].split(os.sep, 1)[0], "", ""
    matches = {re.sub(r"__wa[0-9a-f]{8}$", "", p[0]) for p in rows
               if p[4] and (cwd == p[4] or cwd.startswith(p[4].rstrip("/") + "/"))}
    return (next(iter(matches)) if len(matches) == 1 else os.path.basename(cwd)), "", ""


def headless_claude():
    """True for a Claude run without its own screen: a program's or an agent's helper (claude -p, the SDK).

    Nobody answers it and its window is not one to go to. Claude Code tells it by CLAUDE_CODE_ENTRYPOINT (cli for
    the terminal Claude; sdk-cli, sdk-ts, ... otherwise), but keeps a value it inherits: a terminal Claude started
    from a helper's environment still says sdk-cli. So the Claude this hook runs under must also read no terminal.
    An older Claude that does not set the variable notifies as before.
    """
    entry = os.environ.get("CLAUDE_CODE_ENTRYPOINT", "")
    if not entry or entry == "cli":
        return False
    pid = os.getppid()
    for _ in range(8):
        if pid < 2:
            break
        try:
            if open(f"/proc/{pid}/comm").read().strip() == "claude":
                tty = os.readlink(f"/proc/{pid}/fd/0")
                return not (tty.startswith("/dev/pts/") or tty.startswith("/dev/tty"))
            pid = int(open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()[1])
        except (OSError, ValueError, IndexError):
            break
    return True


def on_main_tmux():
    """False for a run inside a tmux server other than the account's usual one (/tmp/tmux-<uid>/default).

    An agent tries Claude out in a tmux server of its own (tmux -S <test dir>/tmux-<uid>/default): its
    sessions are not on the screen, so a notice from there could only say the window is gone. Outside tmux,
    or where the usual server does not run (tmux kept elsewhere), it notifies as before.
    """
    socket = os.environ.get("TMUX", "").split(",", 1)[0]
    main = f"/tmp/tmux-{os.getuid()}/default"
    if not socket or not os.path.exists(main):
        return True
    return os.path.realpath(socket) == os.path.realpath(main)


# "<session>", "<session> (<cwd basename>)" or with the tmux window index and the event kind:
# "<session> (#4s%12 <cwd basename>)", s = the turn ended (Stop), n = Claude asks (Notification, PermissionRequest),
# h = the turn went on in Codex (StopFailure, codex_fallback),
# %12 = the tmux pane (TMUX_PANE) the hook ran in.
# The PC launcher drops the parenthesised part to find the tab; the work-all app reads #<index> to badge
# the window and the kind to /compact only a finished turn. The folder name is shortened to fit `room`
# so the closing parenthesis survives.
def session_label(cwd, room=80, kind="", target=None):
    name, window, pane = target if target is not None else notification_target(cwd)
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


def notice(app, cwd, kind, body, target=None):
    title = f"{app} · {session_label(cwd, 80 - len(app) - 3, kind, target)}"
    line = f"{one_line(title, 80)}\t{one_line(body, 200)}\n"
    try:
        if os.path.getsize(LOG) > MAX_BYTES:
            os.replace(LOG, LOG + ".1")
    except OSError:
        pass
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(line)


# StopFailure (rate_limit, registered only with install-notify-hook.sh --codex-fallback): a confirmed subscription
# quota failure of the main conversation goes on in a Codex pane (codex_fallback.py, next to this script).
# Kind h (#4h%12): the work-all app shows it as an automatic handoff, never as a finished turn.
def codex_fallback(data):
    if data.get("error") != "rate_limit":
        return
    from pathlib import Path
    home = Path.home().resolve()
    config = home / ".claude" / "wa-codex-fallback"
    if not config.is_file():
        return
    from codex_fallback import handoff, tmux, HandoffError
    cwd = data.get("cwd", "")
    target = notification_target(cwd)
    try:
        pane = handoff(data, target[2], home, config, lambda: notification_target(cwd)[2])
    except HandoffError as exc:
        notice("Claude", cwd, "h", str(exc), target)
        return
    except Exception:  # anything unexpected still tells the person, the hook never ends silently
        notice("Claude", cwd, "h", "Codex 자동 전환에 실패했습니다. Claude 대화에서 다시 확인하세요.", target)
        return
    if pane:
        result = tmux("display-message", "-p", "-t", pane, "#{window_index}")
        window = result.stdout.strip()
        if window.isdigit() and target[0]:
            target = (target[0], window, pane)
        notice("Codex", cwd, "h", "Claude 사용량 한도에 도달해 Codex에서 작업을 이어갑니다.", target)


def main():
    app = "Codex" if sys.argv[1:2] == ["codex"] else "Claude"
    if app == "Claude" and headless_claude():
        return
    if not on_main_tmux():
        return
    try:
        data = json.load(sys.stdin)
    except (ValueError, OSError):
        return
    if not isinstance(data, dict):
        return
    cwd = data.get("cwd", "")
    event = data.get("hook_event_name", "")
    if event == "StopFailure" and app == "Claude":
        codex_fallback(data)
    elif event == "Notification":
        # idle_prompt repeats the Stop toast a minute later; the bell still rings for it.
        if data.get("notification_type") != "idle_prompt":
            notice(app, cwd, "n", data.get("message") or "확인이 필요합니다")
    elif event == "PermissionRequest":
        tool = data.get("tool_name") or "tool"
        notice(app, cwd, "n", f"권한 확인 필요: {tool}")
    elif event == "Stop":
        notice(app, cwd, "s", data.get("last_assistant_message") or "작업이 끝났습니다")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass
    sys.exit(0)
