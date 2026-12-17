#!/bin/bash
# install-notify-hook.sh - run ON THE WORK HOST as the account that runs Claude Code:
#   bash server/install-notify-hook.sh
#   bash server/install-notify-hook.sh --codex-fallback [.codex-2]
#   bash server/install-notify-hook.sh --no-codex-fallback
# Fallback is opt-in for this Linux account. The target is ~/.codex unless another Codex folder is chosen.
# StopFailure opens Codex in tmux when the main Claude session has a confirmed subscription quota failure.
# work-all's 설정 > Codex 이어가기 runs these two for the connected account; it looks for --codex-fallback in
# this file (and codex_fallback.py next to it) to know the installer can do it.
# Copies toast-log.py (next to this script) to ~/.claude/hooks/ and registers it in
#   ~/.claude/settings.json  (Claude Code: Stop, Notification)
#   ~/.codex/hooks.json      (Codex: Stop, PermissionRequest; only when ~/.codex exists)
# Copies statusline.py there too and makes it Claude Code's statusLine when settings.json has none (an
# existing one, like the OMC HUD, is kept): it leaves the plan usage where work-all's usage panel reads it.
# It also sets "tui": "fullscreen" when settings.json has no "tui" key (what /tui fullscreen saves; a value
# the user chose is kept): only Claude Code's fullscreen renderer takes mouse clicks on its choices, and
# without the key it is a per-session trial. Running Claude sessions pick both up after a restart.
# CLAUDE_CONFIG_DIR / CODEX_HOME (a second account's folder) take the place of ~/.claude / ~/.codex for the
# registration; the hook itself stays in ~/.claude/hooks and writes the one ~/.claude/notify.log work-all reads.
# Without CLAUDE_CONFIG_DIR, every other Claude folder of the home (a real directory ~/.claude-* holding
# settings.json or .claude.json, not a symlink) gets the statusLine and tui defaults too, but not the hook
# registration: that stays with the folders installed for, so a stray copy never starts toasting. That sweep
# runs on every run without CLAUDE_CONFIG_DIR: by hand, and from server/agent/setup.sh (설정 > AI agent, which
# is how the default folder is set up, and wa-account create). 계정 추가 of a second folder runs this with
# CLAUDE_CONFIG_DIR, so it does not sweep. WA_HOOK_NO_SWEEP=1 skips the sweep.
# WA_HOOK_ONLY_DEFAULTS=1 (work-all's repair of one folder): only the statusLine and tui defaults of the
# chosen folder (CLAUDE_CONFIG_DIR or ~/.claude); no hook registration, no Codex, no sweep, no hook copies
# except statusline.py when the statusLine is being added and ~/.claude/hooks has none. The app looks for
# that name in this file to know the installer can do it.
# WA_HOOK_RULES=claude|codex (with WA_HOOK_ONLY_DEFAULTS, work-all's repair): also give the folder's rules
# file the team template's "## Documents" section (create documents only when asked or after a yes) when no
# line of it is exactly that heading: <CLAUDE_CONFIG_DIR or ~/.claude>/CLAUDE.md, or for codex
# <CODEX_HOME or ~/.codex>/AGENTS.md (then only that, no Claude settings). The section is the template's from
# its "## Documents" line up to the next "## " heading; the template is WA_HOOK_TEMPLATE, else agent/template
# next to this script (the repo's server/agent/template), else ../agent/template (/srv/work-all/hook ->
# /srv/work-all/agent/template as published, with the site's own rules), else /srv/work-all/agent/template
# (the shared copy in /srv/share/.work-all-app/hook has no template next to it). The file is appended to (made when missing), never otherwise changed. The app
# looks for the name WA_HOOK_RULES in this file to know the installer can do it. A heading line counts with
# a BOM, trailing spaces or in other case; a symlinked rules file, one that is not UTF-8, and a Codex folder
# with AGENTS.override.md (Codex reads that one instead) are left alone. CRLF files get CRLF. In this mode the
# settings and the rules are done each on their own: one failing does not stop the other (exit code 1).
# Sharing (share-claude.py, copied to ~/.claude/hooks): a CLAUDE_CONFIG_DIR that is another ~/.claude-*
# folder, and in the sweep every such folder, gets ~/.claude's rules, settings, skills, plugins and auto
# memory as links (its own login, history and usage caches stay its own), and ~/.claude/settings.json gets
# a SessionStart and Stop hook running it again. WA_HOOK_SHARE=1 with WA_HOOK_ONLY_DEFAULTS (work-all's
# repair of a folder not shared yet) does that too, before the defaults; the app looks for that name here.
# WA_HOOK_NO_SHARE=1 leaves every folder as it is (no sharing, no share hook).
# Only the home of the running account is touched. Existing files are backed up first and every file is
# written whole (a temp file in the same folder, renamed over it, its mode kept).
# Safe to run again: an existing entry is left alone and unrelated hooks and keys are kept.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
fallback=
case "${1:-}" in
  '') ;;
  --codex-fallback)
    [ "$#" -le 2 ] || exit 2
    fallback=${2:-.codex}
    [[ "$fallback" =~ ^\.codex(-[A-Za-z0-9._-]{1,64})?$ ]] || {
      echo "Choose a Codex folder name under your home, such as .codex or .codex-2." >&2
      exit 2
    }
    [ -f "$here/codex_fallback.py" ] || { echo "codex_fallback.py not found next to $0" >&2; exit 1; }
    ;;
  --no-codex-fallback)
    [ "$#" -eq 1 ] || exit 2
    fallback=off
    ;;
  *) echo "usage: $0 [--codex-fallback [.codex-2] | --no-codex-fallback]" >&2; exit 2 ;;
esac
[ -z "$fallback" ] || [ -z "${WA_HOOK_ONLY_DEFAULTS:-}" ] || exit 2
command -v python3 >/dev/null 2>&1 || { echo "python3 is required" >&2; exit 1; }
if [ -z "${WA_HOOK_ONLY_DEFAULTS:-}" ]; then
  src="$here/toast-log.py"
  [ -f "$src" ] || { echo "toast-log.py not found next to $0" >&2; exit 1; }
  mkdir -p "$HOME/.claude/hooks"
  cp "$src" "$HOME/.claude/hooks/toast-log.py"
  if [ -f "$here/codex_fallback.py" ]; then
    cp "$here/codex_fallback.py" "$HOME/.claude/hooks/codex_fallback.py"
  fi
  # An installer published before statusline.py existed has no copy of it: the hooks still go in.
  if [ -f "$here/statusline.py" ]; then cp "$here/statusline.py" "$HOME/.claude/hooks/statusline.py"
  else echo "statusline.py not found next to $0: no status line" >&2; fi
fi
# share-claude.py (other Claude folders of the home use ~/.claude's setup): copied whenever there is one.
if [ -f "$here/share-claude.py" ] && { [ -z "${WA_HOOK_ONLY_DEFAULTS:-}" ] || [ -n "${WA_HOOK_SHARE:-}" ]; }; then
  mkdir -p "$HOME/.claude/hooks" && cp "$here/share-claude.py" "$HOME/.claude/hooks/share-claude.py"
fi
WA_HOOK_HERE="$here" WA_HOOK_CODEX_FALLBACK="$fallback" python3 - <<'PY'
import glob, json, os, shlex, shutil, stat, subprocess, tempfile, time

only = bool(os.environ.get("WA_HOOK_ONLY_DEFAULTS"))
here = os.environ["WA_HOOK_HERE"]

# The whole file or nothing: a temp file next to the real one (a symlinked settings.json is written where it
# points), renamed over it with its mode; a new file gets the umask's mode.
def write_json(path, data):
    write_text(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")

def write_text(path, text):
    real = os.path.realpath(path)
    folder = os.path.dirname(real)
    os.makedirs(folder, exist_ok=True)
    try:
        mode = stat.S_IMODE(os.stat(real).st_mode)
    except FileNotFoundError:
        umask = os.umask(0)
        os.umask(umask)
        mode = 0o666 & ~umask
    fd, tmp = tempfile.mkstemp(prefix="." + os.path.basename(real) + ".", dir=folder)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:  # line ends as given
            f.write(text)
        os.chmod(tmp, mode)
        os.replace(tmp, real)
    except BaseException:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        raise

def register(path, events, command, label, needle="toast-log.py", matcher=None):
    s = {}
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            s = json.load(f)  # a broken file stops the install instead of being overwritten
        shutil.copy2(path, path + ".bak-toast-" + time.strftime("%Y%m%d%H%M%S"))
    hooks = s.setdefault("hooks", {})
    for ev in events:
        groups = hooks.setdefault(ev, [])
        if any(needle in x.get("command", "") for g in groups for x in g.get("hooks", [])):
            print(f"{label} {ev}: already registered")
            continue
        hook = {"type": "command", "command": command, "timeout": 5}
        group = {"hooks": [hook]}
        if matcher is not None:
            group["matcher"] = matcher
            hook.update({"async": True, "timeout": 60})
        groups.append(group)
        print(f"{label} {ev}: registered")
    write_json(path, s)

line = os.path.expanduser("~/.claude/hooks/statusline.py")

# The statusLine command, None without a statusline.py to point at. Defaults-only copies it in only now,
# when a statusLine is about to be added and none is installed.
def line_command():
    if only and not os.path.exists(line) and os.path.isfile(os.path.join(here, "statusline.py")):
        os.makedirs(os.path.dirname(line), exist_ok=True)
        shutil.copy2(os.path.join(here, "statusline.py"), line)
    return "python3 " + shlex.quote(line) if os.path.exists(line) else None

# statusLine and tui only where the key is absent: never replaces another status line (the OMC HUD) or a
# renderer the user chose, so running again changes nothing.
def defaults(path, label="Claude"):
    s = {}
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            s = json.load(f)
    if not isinstance(s, dict):
        raise ValueError(path + " is not a JSON object")
    changed = []
    if "statusLine" in s:
        print(f"{label} statusLine: already set, kept")
    else:
        command = line_command()
        if command is not None:
            s["statusLine"] = {"type": "command", "command": command}
            changed.append("statusLine")
    if "tui" in s:
        print(f"{label} tui: already set, kept")
    else:
        s["tui"] = "fullscreen"
        changed.append("tui")
    if not changed:
        return
    if os.path.exists(path):
        shutil.copy2(path, path + ".bak-settings-" + time.strftime("%Y%m%d%H%M%S"))
    write_json(path, s)
    for k in changed:
        print(f"{label} {k}: set")

HEADING = "## Documents"
TEMPLATE_FILES = {"claude": "claude/CLAUDE.md", "codex": "codex/AGENTS.md"}

# A heading line: a leading BOM, trailing white space and the case do not matter (a user's "## documents"
# is the section already, never a reason to add a second one).
def is_heading(line):
    return line.lstrip("﻿").rstrip().lower() == HEADING.lower()

# The template's section: its HEADING line up to the next "## " heading, trailing blank lines dropped.
def section(text):
    out = None
    for l in text.split("\n"):
        l = l.rstrip("\r")
        if out is None:
            if is_heading(l):
                out = [HEADING]
        elif l.startswith("## "):
            break
        else:
            out.append(l)
    if out is None:
        return None
    while out and not out[-1].strip():
        out.pop()
    return "\n".join(out) + "\n"

def template_section(kind):
    given = os.environ.get("WA_HOOK_TEMPLATE")
    roots = [given] if given else [os.path.join(here, "agent", "template"), os.path.join(here, "..", "agent", "template"), "/srv/work-all/agent/template"]
    for root in roots:
        try:
            with open(os.path.join(root, TEMPLATE_FILES[kind]), encoding="utf-8") as f:
                sec = section(f.read())
        except (OSError, UnicodeDecodeError):
            continue
        if sec:
            return sec
    return None

# Appends the section to a rules file without the heading. Never touched: a file that has it, a symlink
# (it may lead into a dotfiles repo, or nowhere), a file that is not UTF-8. The file's bytes stay a prefix of
# the result, and a file with CRLF line ends gets the section with CRLF.
def rules(path, kind, label):
    if os.path.islink(path):
        print(f"{label} rules: kept: symlink")
        return
    if kind == "codex" and os.path.exists(os.path.join(os.path.dirname(path), "AGENTS.override.md")):
        print(f"{label} rules: kept: AGENTS.override.md is used instead")
        return
    data = b""
    if os.path.exists(path):
        with open(path, "rb") as f:
            data = f.read()
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        print(f"{label} rules: kept: not UTF-8")
        return
    if any(is_heading(l) for l in text.split("\n")):
        print(f"{label} rules: {HEADING} already there, kept")
        return
    sec = template_section(kind)
    if sec is None:
        print(f"{label} rules: no {HEADING} section in the template, nothing added")
        return
    nl = "\r\n" if "\r\n" in text else "\n"
    add = ""
    if text and not text.endswith("\n"):
        add += nl
    if text.strip():
        add += nl
    if data:
        shutil.copy2(path, path + ".bak-rules-" + time.strftime("%Y%m%d%H%M%S"))
    write_text(path, text + add + sec.replace("\n", nl))
    print(f"{label} rules: {HEADING} added")

script = 'python3 "$HOME/.claude/hooks/toast-log.py"'
claude = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
codex = os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex")
want_rules = os.environ.get("WA_HOOK_RULES", "") if only else ""
if want_rules not in ("", "claude", "codex"):
    raise SystemExit("WA_HOOK_RULES is claude or codex")
failed = []

# Defaults-only runs each part on its own: a broken settings.json does not stop the rules, nor a rules
# failure hide settings written. The exit code is 1 when a part failed; what is there afterwards is the
# caller's to read (work-all checks each key itself).
def part(name, fn, *args):
    if not only:
        return fn(*args)
    try:
        fn(*args)
    except Exception as e:
        failed.append(name)
        print(f"{name}: not changed ({type(e).__name__})")

if want_rules == "codex":
    if not os.path.isdir(codex):
        raise SystemExit(codex + " is not a folder")
    part("Codex rules", rules, os.path.join(codex, "AGENTS.md"), "codex", "Codex")
    raise SystemExit(1 if failed else 0)
# Sharing: the other folder's rules, settings, skills, plugins and memory become links to ~/.claude's
# (share-claude.py), and ~/.claude/settings.json (shared by them all) runs it again at SessionStart and Stop,
# where it folds back what Claude Code un-linked. The default folder itself is never changed by it.
no_share = bool(os.environ.get("WA_HOOK_NO_SHARE"))
share_py = os.path.expanduser("~/.claude/hooks/share-claude.py")
default_claude = os.path.expanduser("~/.claude")
fallback = os.environ["WA_HOOK_CODEX_FALLBACK"]
fallback_config = os.path.join(default_claude, "wa-codex-fallback")
fallback_hook = os.path.isfile(os.path.join(default_claude, "hooks", "codex_fallback.py"))
if fallback == "off" and os.path.exists(fallback_config):
    os.unlink(fallback_config)
want_fallback = fallback_hook and (fallback.startswith(".codex") or os.path.isfile(fallback_config))

def register_fallback(path, label):
    register(path, ("StopFailure",), script, label, matcher="rate_limit")

def share(names):
    if not os.path.isfile(share_py):
        print("share-claude.py not installed: folders not shared")
        return
    register(os.path.join(default_claude, "settings.json"), ("SessionStart", "Stop"),
             # exit 0 always: a Stop hook's exit 2 would keep Claude from stopping (script gone, a home without it)
             'f="$HOME/.claude/hooks/share-claude.py"; [ ! -f "$f" ] || python3 "$f" --hook; exit 0', "Claude share", "share-claude.py")
    r = subprocess.run(["python3", share_py] + names)
    if r.returncode:
        raise RuntimeError("share-claude.py exit %d" % r.returncode)

is_other = os.path.realpath(claude) != os.path.realpath(default_claude)
if is_other and os.path.dirname(os.path.realpath(claude)) == os.path.realpath(os.path.expanduser("~")) \
        and os.path.basename(claude).startswith(".claude-") and not no_share and (not only or os.environ.get("WA_HOOK_SHARE")):
    part("Claude share", share, [os.path.basename(claude)])
if not only:
    register(os.path.join(claude, "settings.json"), ("Stop", "Notification"), script, "Claude")
    if want_fallback:
        register_fallback(os.path.join(claude, "settings.json"), "Claude")
part("Claude settings", defaults, os.path.join(claude, "settings.json"))
if want_rules == "claude":
    part("Claude rules", rules, os.path.join(claude, "CLAUDE.md"), "claude", "Claude")
if not only and not os.environ.get("CLAUDE_CONFIG_DIR") and not os.environ.get("WA_HOOK_NO_SWEEP"):
    home = os.path.expanduser("~")
    for d in sorted(glob.glob(os.path.join(home, ".claude-*"))):
        if os.path.islink(d) or not os.path.isdir(d):
            continue
        if not (os.path.isfile(os.path.join(d, "settings.json")) or os.path.isfile(os.path.join(d, ".claude.json"))):
            continue
        try:
            if not no_share:
                share([os.path.basename(d)])
        except Exception as e:
            print(f"~/{os.path.basename(d)}: not shared ({type(e).__name__})")
        try:
            path = os.path.join(d, "settings.json")
            label = "~/" + os.path.basename(d)
            defaults(path, label)
            if want_fallback and os.path.realpath(path) != os.path.realpath(os.path.join(claude, "settings.json")):
                register_fallback(path, label)
        except Exception as e:  # one broken folder does not stop the others; its file is left as it was
            print(f"~/{os.path.basename(d)}: settings.json not changed ({type(e).__name__})")
if not only and os.path.isdir(codex):
    register(os.path.join(codex, "hooks.json"), ("Stop", "PermissionRequest"), script + " codex", "Codex")
if fallback.startswith(".codex"):
    write_text(fallback_config, fallback + "\n")
    print("Claude → Codex automatic handoff: enabled (" + fallback + ")")
elif fallback == "off":
    print("Claude → Codex automatic handoff: disabled")
if failed:
    raise SystemExit(1)
PY
if [ -n "${WA_HOOK_ONLY_DEFAULTS:-}" ]; then echo "done - restart running sessions of that folder"
else echo "done - restart running claude/codex sessions; Codex asks once to trust the new hooks"; fi
