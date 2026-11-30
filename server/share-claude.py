#!/usr/bin/env python3
# share-claude.py - makes another Claude Code config folder of this home (~/.claude-2 ..., a second login that
# work-all starts with CLAUDE_CONFIG_DIR) use the default folder's (~/.claude) rules, settings, skills,
# plugins and auto memory, so every login of one account sees the same setup:
#   python3 share-claude.py [.claude-2 ...]   share these folders (none: every real ~/.claude-* folder)
#   python3 share-claude.py --hook            Claude Code's SessionStart / Stop hook: re-links the folder in
#                                             CLAUDE_CONFIG_DIR when it was shared before; silent, exit 0
# Shared (a symlink in the folder to the same path under ~/.claude): CLAUDE.md, settings.json,
# keybindings.json, .omc-config.json, agents/, commands/, hooks/, hud/, output-styles/, rules/,
# local-marketplaces/, plugins/{installed_plugins.json, known_marketplaces.json, marketplaces, cache, data},
# each entry of skills/ but skills/synced, and each projects/<project>/memory.
# Kept per folder: the login (.credentials.json, .claude.json), transcripts and history (projects/*.jsonl,
# history.jsonl, sessions ...), plugins/oh-my-claudecode (the OMC HUD's usage cache of that login),
# plugins/synced, skills/synced and plugins/store (claude.ai's per-login sync), wa-statusline.json.
# The first run of a folder: where both have an item, ~/.claude's wins and the folder's goes to
# <folder>/wa-share-backup/<time>/; one only the folder has moves to ~/.claude (nothing is lost). Memory is
# merged file by file (~/.claude's file wins, MEMORY.md gets the folder's missing lines). Later runs (the
# hook, the folder has <folder>/.wa-share) fold back what Claude Code un-linked: it writes the plugin lists by
# rename, which replaces the link with a file, and a new project's memory starts as a real folder; then the
# newer file wins (a plugin list older than ~/.claude's is merged into it). Only this home is touched, and
# never another account's. One run at a time per home (a lock in ~/.claude).
import fcntl, filecmp, json, os, shutil, sys, time

HOME = os.path.expanduser("~")
DEFAULT = os.path.join(HOME, ".claude")
MARK = ".wa-share"
BACKUP = "wa-share-backup"
FILES = ["CLAUDE.md", "settings.json", "keybindings.json", ".omc-config.json",
         "plugins/installed_plugins.json", "plugins/known_marketplaces.json"]
JSON_LISTS = {"plugins/installed_plugins.json", "plugins/known_marketplaces.json"}
DIRS = ["agents", "commands", "hooks", "hud", "output-styles", "rules", "local-marketplaces",
        "plugins/marketplaces", "plugins/cache", "plugins/data"]
PER_ENTRY = {"skills": {"synced"}}


class Run:
    def __init__(self, folder, first, quiet):
        self.folder = folder
        self.first = first
        self.quiet = quiet
        self.stamp = time.strftime("%Y%m%d-%H%M%S")
        self.linked = 0
        self.moved = 0
        self.backed = 0

    def say(self, msg):
        if not self.quiet:
            print(msg)

    def backup(self, path):
        rel = os.path.relpath(path, self.folder)
        dst = base = os.path.join(self.folder, BACKUP, self.stamp, rel)
        n = 0
        while os.path.lexists(dst):  # never over an earlier backup of the same second
            n += 1
            dst = f"{base}.{n}"
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.move(path, dst)
        self.backed += 1
        self.say(f"  backup: {rel} -> {BACKUP}/{self.stamp}/{rel}")


def under(path, root):
    return path == root or path.startswith(root.rstrip("/") + "/")


def aliased(folder, rel, mine, theirs):
    """mine and theirs are not two separate things: a parent of either is a link (a folder shared by hand,
    ~/.claude-2/plugins -> ~/.claude/plugins), or one resolves into the other folder. Then a "copy" may be
    the only original, so nothing is compared, moved or removed."""
    rf, rd = os.path.realpath(folder), os.path.realpath(DEFAULT)
    sub = os.path.dirname(rel)
    if os.path.realpath(os.path.dirname(mine)) != os.path.join(rf, sub).rstrip("/") or \
            os.path.realpath(os.path.dirname(theirs)) != os.path.join(rd, sub).rstrip("/"):
        return True
    rm, rt = os.path.realpath(mine), os.path.realpath(theirs)
    return (os.path.exists(mine) and os.path.exists(theirs) and rm == rt) or (os.path.lexists(theirs) and under(rt, rf))


def linked_to(path, target):
    return os.path.islink(path) and os.path.realpath(path) == os.path.realpath(target)


def make_link(path, target):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".wa-share-tmp"
    if os.path.lexists(tmp):
        os.unlink(tmp)
    os.symlink(target, tmp)
    os.replace(tmp, path)  # path is absent or a link here, never a real folder


def same(a, b):
    if os.path.isdir(a) and os.path.isdir(b):
        c = filecmp.dircmp(a, b)
        return not (c.left_only or c.right_only or c.diff_files or c.funny_files) and \
            all(same(os.path.join(a, d), os.path.join(b, d)) for d in c.common_dirs)
    if os.path.isfile(a) and os.path.isfile(b):
        return filecmp.cmp(a, b, shallow=False)
    return False


def union(base, extra):
    """extra's keys added where base has none, nested dicts merged; base wins on a conflict."""
    if not (isinstance(base, dict) and isinstance(extra, dict)):
        return base
    out = dict(base)
    for k, v in extra.items():
        out[k] = union(out[k], v) if k in out else v
    return out


def write_json(path, data):
    tmp = path + ".wa-share-tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)


# One path: the folder's item becomes a link to ~/.claude's. What only the folder has moves to ~/.claude.
def share(run, rel, is_dir):
    mine = os.path.join(run.folder, rel)
    theirs = os.path.join(DEFAULT, rel)
    if linked_to(mine, theirs):
        return
    if aliased(run.folder, rel, mine, theirs):
        run.say(f"  kept: {rel} is the same as ~/.claude's through a link")
        return
    if os.path.islink(mine):  # a link elsewhere (a dotfiles repo ...) or dangling: only a dangling one goes
        if os.path.exists(mine):
            run.say(f"  kept: {rel} links elsewhere")
            return
        os.unlink(mine)
    if os.path.lexists(mine):
        if is_dir != os.path.isdir(mine):
            run.say(f"  kept: {rel} is not a {'folder' if is_dir else 'file'}")
            return
        if not os.path.lexists(theirs):
            os.makedirs(os.path.dirname(theirs), exist_ok=True)
            shutil.move(mine, theirs)
            run.moved += 1
        elif is_dir:
            merge_dir(run, mine, theirs)
        else:
            merge_file(run, rel, mine, theirs)
    elif not os.path.lexists(theirs):
        return
    make_link(mine, theirs)
    run.linked += 1


def merge_file(run, rel, mine, theirs):
    if same(mine, theirs):
        os.unlink(mine)
        return
    if run.first:
        run.backup(mine)  # the default folder's setup wins on the first run, as asked
        return
    newer = os.path.getmtime(mine) > os.path.getmtime(theirs)
    if rel in JSON_LISTS and not newer:
        try:
            with open(mine, encoding="utf-8") as f:
                a = json.load(f)
            with open(theirs, encoding="utf-8") as f:
                b = json.load(f)
            write_json(theirs, union(b, a))
        except (OSError, ValueError):
            pass
        run.backup(mine)
        return
    if newer:  # written in this folder after ~/.claude's: it becomes the shared one
        shutil.copy2(theirs, theirs + ".bak-wa-share-" + run.stamp)
        os.replace(mine, theirs)
    else:
        run.backup(mine)


# A real folder where a link belongs: its entries ~/.claude lacks move there, the same ones go, the
# differing ones are backed up (~/.claude's win), then the folder is removed for the link.
def merge_dir(run, mine, theirs):
    for name in sorted(os.listdir(mine)):
        a = os.path.join(mine, name)
        b = os.path.join(theirs, name)
        if not os.path.lexists(b):
            shutil.move(a, b)
            run.moved += 1
        elif same(a, b):
            shutil.rmtree(a) if os.path.isdir(a) and not os.path.islink(a) else os.unlink(a)
        else:
            run.backup(a)
    os.rmdir(mine)


def merge_index(mine, theirs):
    """MEMORY.md: the folder's lines ~/.claude's index lacks are appended to it."""
    with open(theirs, encoding="utf-8") as f:
        text = f.read()
    have = {l.strip() for l in text.splitlines()}
    with open(mine, encoding="utf-8") as f:
        add = [l.rstrip("\n") for l in f if l.strip() and l.strip() not in have]
    if add:
        if text and not text.endswith("\n"):
            text += "\n"
        tmp = theirs + ".wa-share-tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(text + "\n".join(add) + "\n")
        os.replace(tmp, theirs)


def memory(run, slug):
    mine = os.path.join(run.folder, "projects", slug, "memory")
    theirs = os.path.join(DEFAULT, "projects", slug, "memory")
    if linked_to(mine, theirs):
        return
    if aliased(run.folder, os.path.join("projects", slug, "memory"), mine, theirs):
        run.say(f"  kept: projects/{slug}/memory is the same as ~/.claude's through a link")
        return
    if os.path.islink(mine):
        if os.path.exists(mine):
            run.say(f"  kept: projects/{slug}/memory links elsewhere")
            return
        os.unlink(mine)
    if os.path.isdir(mine):
        if not os.path.isdir(theirs):
            os.makedirs(os.path.dirname(theirs), exist_ok=True)
            shutil.move(mine, theirs)
            run.moved += 1
        else:
            for name in sorted(os.listdir(mine)):
                a = os.path.join(mine, name)
                b = os.path.join(theirs, name)
                if not os.path.lexists(b):
                    shutil.move(a, b)
                    run.moved += 1
                elif same(a, b):
                    shutil.rmtree(a) if os.path.isdir(a) and not os.path.islink(a) else os.unlink(a)
                else:
                    if name == "MEMORY.md" and os.path.isfile(a) and os.path.isfile(b):
                        merge_index(a, b)
                    run.backup(a)
            os.rmdir(mine)
    elif os.path.lexists(mine) or not os.path.isdir(theirs):
        return
    make_link(mine, theirs)
    run.linked += 1


def projects(root):
    p = os.path.join(root, "projects")
    try:
        return [n for n in os.listdir(p) if os.path.isdir(os.path.join(p, n)) and not os.path.islink(os.path.join(p, n))]
    except FileNotFoundError:
        return []


def share_folder(folder, quiet=False, only_shared=False):
    if os.path.realpath(folder) == os.path.realpath(DEFAULT) or os.path.islink(folder) or not os.path.isdir(folder):
        return None
    marked = os.path.exists(os.path.join(folder, MARK))
    if only_shared and not marked:
        return None
    run = Run(folder, not marked, quiet)
    run.say(f"~/{os.path.basename(folder)}: sharing ~/.claude")
    os.makedirs(os.path.join(DEFAULT, "plugins"), exist_ok=True)
    for rel in FILES:
        share(run, rel, False)
    for rel in DIRS:
        share(run, rel, True)
    for rel, keep in PER_ENTRY.items():
        mine_root = os.path.join(folder, rel)
        theirs_root = os.path.join(DEFAULT, rel)
        if os.path.islink(mine_root):
            run.say(f"  kept: {rel} is a link")
            continue
        names = set()
        for root in (mine_root, theirs_root):
            if os.path.isdir(root):
                names.update(os.listdir(root))
        for name in sorted(names - keep):
            share(run, os.path.join(rel, name), os.path.isdir(os.path.join(mine_root, name)) or os.path.isdir(os.path.join(theirs_root, name)))
    for slug in sorted(set(projects(folder)) | set(projects(DEFAULT))):
        if os.path.lexists(os.path.join(folder, "projects", slug, "memory")) or os.path.isdir(os.path.join(DEFAULT, "projects", slug, "memory")):
            memory(run, slug)
    if not marked:
        write_json(os.path.join(folder, MARK), {"shared": DEFAULT, "at": run.stamp})
    run.say(f"  linked {run.linked}, moved to ~/.claude {run.moved}, backed up {run.backed}")
    return run


def locked(fn):
    os.makedirs(DEFAULT, exist_ok=True)
    with open(os.path.join(DEFAULT, ".wa-share.lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return fn()


def main(argv):
    if argv[:1] == ["--hook"]:
        try:
            sys.stdin.read()  # the hook's JSON, not needed
        except Exception:
            pass
        folder = os.environ.get("CLAUDE_CONFIG_DIR", "").strip()
        if not folder or not os.path.isdir(DEFAULT):
            return 0
        try:
            locked(lambda: share_folder(os.path.abspath(os.path.expanduser(folder)), quiet=True, only_shared=True))
        except Exception as e:  # a hook must never stop Claude; the reason is kept in the folder
            try:
                with open(os.path.join(folder, "wa-share.log"), "a", encoding="utf-8") as f:
                    f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {type(e).__name__}: {e}\n")
            except OSError:
                pass
        return 0
    if not os.path.isdir(DEFAULT):
        print("~/.claude is not a folder: nothing to share", file=sys.stderr)
        return 1
    if argv:
        names = argv
        for n in names:
            if "/" in n or not n.startswith(".claude-"):
                print(f"not a folder name ~/.claude-*: {n}", file=sys.stderr)
                return 2
    else:
        names = sorted(n for n in os.listdir(HOME) if n.startswith(".claude-"))
    failed = False
    for n in names:
        d = os.path.join(HOME, n)
        if not (os.path.isfile(os.path.join(d, "settings.json")) or os.path.isfile(os.path.join(d, ".claude.json"))
                or os.path.lexists(os.path.join(d, "settings.json")) or argv):
            continue  # a stray ~/.claude-* that is no config folder
        try:
            locked(lambda: share_folder(d))
        except Exception as e:
            failed = True
            print(f"~/{n}: not shared ({type(e).__name__}: {e})", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
