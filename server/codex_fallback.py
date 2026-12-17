"""Continue a quota-blocked Claude Code turn in a Codex tmux pane."""

import asyncio
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time


UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.I)
CLAUDE_DIR = re.compile(r"\.claude(?:-[\w.-]+)?", re.ASCII)
CODEX_DIR = re.compile(r"\.codex(?:-[A-Za-z0-9._-]{1,64})?")
CONTINUE = (
    "Claude Code reached its usage limit. Continue the last unfinished user request in the "
    "imported conversation. Check the current working tree and existing changes before editing."
)


class HandoffError(Exception):
    pass


def tmux(*args):
    return subprocess.run(
        ["tmux", *args], capture_output=True, text=True, timeout=3,
    )


def transcript(data, home):
    session = data.get("session_id") or ""
    if not UUID.fullmatch(session):
        return None
    path = Path(data.get("transcript_path") or ".")
    if not path.is_absolute() or path.name != session + ".jsonl":
        return None
    if path != path.resolve() or not path.is_file():
        return None
    if len(path.parents) < 4:
        return None
    projects, account = path.parents[1], path.parents[2]  # Path.parents takes no slice before Python 3.10
    if projects.name != "projects" or account.parent != home or not CLAUDE_DIR.fullmatch(account.name):
        return None
    return path


def quota_failure(path, session, fresh_since):
    # Claude writes a synthetic API error in the main transcript. A bare StopFailure rate_limit
    # also covers transient 429s and internal helper calls. Require a fresh rejected quota entry.
    with path.open("rb") as stream:
        size = stream.seek(0, os.SEEK_END)
        stream.seek(max(0, size - 2 * 1024 * 1024))
        for raw in reversed(stream.read().splitlines()):
            try:
                row = json.loads(raw)
            except (ValueError, UnicodeError):
                continue
            if not isinstance(row, dict) or row.get("sessionId") != session or row.get("isSidechain") is not False:
                continue
            if row.get("type") not in ("assistant", "user") or row.get("isMeta") is True:
                continue
            if row.get("entrypoint") not in (None, "cli"):
                return None  # claude -p and other scripted runs are not handed over
            quota = row.get("quotaLimits")
            if row.get("error") != "rate_limit" or row.get("isApiErrorMessage") is not True or not isinstance(quota, dict):
                return None
            reset = quota.get("resetsAt")
            if quota.get("status") != "rejected" or type(reset) not in (int, float) or reset <= time.time():
                return None
            try:
                stamp = datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00")).timestamp()
            except (KeyError, TypeError, ValueError):
                return None
            if fresh_since <= stamp <= time.time() + 2:
                return reset
            return None
    return None


async def import_session(codex, env, path, cwd):
    args = [codex, "app-server"]
    proc = await asyncio.create_subprocess_exec(
        *args, env=env, cwd=cwd, stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, limit=1024 * 1024,
    )
    items = [{
        "cwd": None, "itemType": "SESSIONS", "description": "Import Claude Code conversation",
        "details": {"sessions": [{"path": str(path), "cwd": str(cwd), "title": None}]},
    }]

    async def request():
        messages = [
            {"id": 0, "method": "initialize", "params": {"clientInfo": {
                "name": "work-all", "version": "1",
            }, "capabilities": {"experimentalApi": True}}},
            {"method": "initialized"},
            {"id": 1, "method": "externalAgentConfig/import", "params": {
                "source": "claude-code", "migrationItems": items,
            }},
        ]
        proc.stdin.write("".join(json.dumps(msg) + "\n" for msg in messages).encode())
        await proc.stdin.drain()
        import_id = None
        def obj(x):
            return x if isinstance(x, dict) else {}

        def listed(x):
            return [obj(i) for i in x] if isinstance(x, list) else []

        while line := await proc.stdout.readline():
            try:
                msg = obj(json.loads(line))
            except (ValueError, UnicodeError):
                continue
            if "error" in msg and msg.get("id") in (0, 1):
                break
            if msg.get("id") == 1:
                import_id = obj(msg.get("result")).get("importId")
            params = obj(msg.get("params"))
            if import_id and msg.get("method") == "externalAgentConfig/import/completed" and params.get("importId") == import_id:
                for group in listed(params.get("itemTypeResults")):
                    for item in listed(group.get("successes")):
                        thread = item.get("target")
                        if item.get("source") == str(path) and isinstance(thread, str) and UUID.fullmatch(thread):
                            return thread
                break
        raise HandoffError("Codex에서 Claude 대화를 가져오지 못했습니다.")

    try:
        return await asyncio.wait_for(request(), timeout=25)
    except asyncio.TimeoutError as exc:
        raise HandoffError("Codex의 대화 가져오기가 제한 시간 안에 끝나지 않았습니다.") from exc
    finally:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        await proc.communicate()


def copy_and_import(codex, env, source, cwd):
    # The importer currently expects ~/.claude/projects. Give it an isolated home so it can
    # import the selected account's transcript without merging Claude settings or history.
    with tempfile.TemporaryDirectory(prefix="wa-codex-import-") as home:
        env = {**env, "HOME": home}
        path = Path(home) / ".claude" / "projects" / source.parent.name / source.name
        path.parent.mkdir(parents=True)
        shutil.copyfile(source, path)
        return asyncio.run(import_session(codex, env, path, cwd))


def read_state(path):
    try:
        state = json.loads(path.read_text())
        return state if isinstance(state, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(path, state):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as stream:
        tmp = Path(stream.name)
        try:
            json.dump(state, stream)
            stream.flush()
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def launch(pane, codex, codex_home, cwd, thread, episode):
    info = tmux("display-message", "-p", "-t", pane,
                "#{session_id} #{pane_width} #{pane_height} #{window_panes}")
    if info.returncode:
        raise HandoffError("원래 Claude 칸이 닫혀 Codex를 시작하지 않았습니다.")
    session, width, height, count = info.stdout.split()
    # tmux expands formats in -c, so a '#' in the folder name is doubled: #(...) there would run a command.
    args = ["-d", "-P", "-F", "#{pane_id}", "-c", str(cwd).replace("#", "##")]
    command = ["env", f"CODEX_HOME={codex_home}", f"WA_CODEX_HANDOFF={episode}",
               codex, "resume", "--cd", str(cwd), thread, CONTINUE]
    if int(count) < 8:
        direction = "-h" if int(width) * 10 >= int(height) * 25 else "-v"
        result = tmux("split-window", direction, "-t", pane, *args, "--", *command)
        if result.returncode == 0:
            return result.stdout.strip()
    result = tmux("new-window", "-t", session + ":", "-n", "codex", *args, "--", *command)
    if result.returncode:
        raise HandoffError("Codex를 열 tmux 칸을 만들지 못했습니다.")
    return result.stdout.strip()


def handoff(data, pane, home, config, source_pane):
    if not pane or data.get("agent_id"):
        return None
    codex_dir = config.read_text(encoding="utf-8").strip()
    if not CODEX_DIR.fullmatch(codex_dir):
        return None
    path = transcript(data, home)
    cwd = Path(data.get("cwd") or ".")
    if path is None or not cwd.is_absolute() or not cwd.is_dir():
        return None

    session = path.stem
    fresh_since = time.time() - 8
    prev_size = None
    for _ in range(25):
        size = path.stat().st_size
        if size != prev_size:
            reset = quota_failure(path, session, fresh_since)
            if reset:
                break
            prev_size = size
        time.sleep(0.2)  # the async hook can arrive just before the Claude transcript is flushed
    else:
        return None

    state_dir = home / ".claude" / "wa-codex-handoffs"
    state_dir.mkdir(mode=0o700, exist_ok=True)
    for old in state_dir.iterdir():  # handoffs a month old are over; their state and lock files can go
        try:
            if old.stem != session and old.suffix in (".json", ".lock") and old.stat().st_mtime < time.time() - 30 * 86400:
                old.unlink()
        except OSError:
            pass
    state_path = state_dir / (session + ".json")
    with (state_dir / (session + ".lock")).open("a") as lock:
        # A burst of StopFailure events for the same session must launch at most one Codex.
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return None
        state = read_state(state_path)
        episode = f"{session}-{reset}"
        if state.get("reset") == reset and state.get("started"):
            return None
        panes = tmux("list-panes", "-a", "-F", "#{pane_start_command}")
        if re.search(rf"\bWA_CODEX_HANDOFF={re.escape(episode)}\b", panes.stdout):
            return None
        codex_home = home / codex_dir
        codex = shutil.which("codex")
        if not codex:
            raise HandoffError("Codex CLI를 찾지 못했습니다.")
        env = {**os.environ, "CODEX_HOME": str(codex_home)}
        status = subprocess.run([codex, "login", "status"], env=env, cwd=home,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        if status.returncode:
            raise HandoffError("선택한 Codex 계정에 로그인이 필요합니다.")
        thread = state.get("thread") if state.get("reset") == reset else None
        if not isinstance(thread, str) or not UUID.fullmatch(thread):
            thread = copy_and_import(codex, env, path, cwd)
            save_state(state_path, {"reset": reset, "thread": thread})
        if not config.is_file() or quota_failure(path, session, fresh_since) != reset or source_pane() != pane:
            return None
        new_pane = launch(pane, codex, codex_home, cwd, thread, episode)
        if not re.fullmatch(r"%\d+", new_pane):
            raise HandoffError("새 Codex 칸을 확인하지 못했습니다.")
        time.sleep(0.25)
        live = tmux("display-message", "-p", "-t", new_pane, "#{pane_dead}")
        if live.returncode or live.stdout.strip() != "0":
            raise HandoffError("Codex가 시작 중에 종료됐습니다. Codex 로그인이나 설정을 확인하세요.")
        save_state(state_path, {"reset": reset, "thread": thread, "started": True})
        return new_pane
