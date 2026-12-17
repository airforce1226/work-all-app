import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone
from unittest.mock import patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "server"))
import codex_fallback as fallback


class CodexFallbackTest(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.home = Path(workspace.name)
        self.cwd = self.home / "project worktree"
        self.cwd.mkdir()
        self.session = str(uuid4())
        self.thread = str(uuid4())
        self.path = self.home / ".claude-2" / "projects" / "project" / (self.session + ".jsonl")
        self.path.parent.mkdir(parents=True)
        self.config = self.home / ".claude" / "wa-codex-fallback"
        self.config.parent.mkdir()
        self.config.write_text(".codex-2")
        self.data = {"session_id": self.session, "transcript_path": str(self.path), "cwd": str(self.cwd)}
        self.env = {"WA_TEST_THREAD": self.thread}
        self.codex = self.home / "codex"
        self.codex.write_text("#!" + sys.executable + "\n" + """
import json, os, sys
from pathlib import Path
if sys.argv[1:] == ["login", "status"]:
    assert Path(os.environ["CODEX_HOME"]).name == ".codex-2"
    sys.exit(int(os.environ.get("WA_TEST_LOGIN", 0)))
assert sys.argv[1:] == ["app-server"]
for line in sys.stdin:
    request = json.loads(line)
    if request["method"] != "externalAgentConfig/import":
        continue
    session, = request["params"]["migrationItems"][0]["details"]["sessions"]
    path = Path(session["path"])
    assert path.is_relative_to(Path.home() / ".claude" / "projects")
    assert path.is_file() and Path(session["cwd"]) == Path.cwd()
    assert json.loads(path.read_text().splitlines()[-1])["quotaLimits"]["status"] == "rejected"
    print(json.dumps({"id": request["id"], "result": {"importId": "probe"}}), flush=True)
    print(json.dumps({"method": "externalAgentConfig/import/completed", "params": {
        "importId": "probe", "itemTypeResults": [{"successes": [{
            "source": str(path), "target": os.environ["WA_TEST_THREAD"],
        }]}],
    }}), flush=True)
""")
        self.codex.chmod(0o700)

    def write_failure(self, **fields):
        row = {
            "type": "assistant", "sessionId": self.session, "isSidechain": False,
            "error": "rate_limit", "isApiErrorMessage": True,
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "quotaLimits": {"status": "rejected", "rateLimitType": "seven_day", "resetsAt": int(time.time()) + 600},
            **fields,
        }
        self.path.write_text(json.dumps(row) + "\n")
        return row["quotaLimits"]["resetsAt"] if row.get("quotaLimits") else None

    def test_only_fresh_quota_failures_from_the_main_conversation_trigger(self):
        reset = self.write_failure()
        self.assertEqual(fallback.quota_failure(self.path, self.session, time.time()-4), reset)
        for fields in ({"quotaLimits": None}, {"isSidechain": True},
                       {"timestamp": "2000-01-01T00:00:00Z"}, {"isApiErrorMessage": False},
                       {"quotaLimits": {"status": "allowed_warning", "resetsAt": reset}}, {"entrypoint": "sdk-cli"}):
            self.write_failure(**fields)
            self.assertIsNone(fallback.quota_failure(self.path, self.session, time.time()-4))
        self.write_failure()
        with self.path.open("a") as stream:
            stream.write(json.dumps({"type": "user", "sessionId": self.session, "isSidechain": False}) + "\n")
        self.assertIsNone(fallback.quota_failure(self.path, self.session, time.time()-4))

    def test_imports_second_account_and_resumes_in_the_same_worktree_once(self):
        self.write_failure()
        initial = self.path.read_bytes()
        cmds = []

        def tmux(*args):
            cmds.append(args)
            if args[-1] == "#{pane_dead}":
                return subprocess.CompletedProcess(args, 0, "0\n", "")
            out = {
                "display-message": "$0 120 30 1\n",
                "list-panes": "",
                "split-window": "%22\n",
            }[args[0]]
            return subprocess.CompletedProcess(args, 0, out, "")

        with patch.dict(os.environ, self.env), patch.object(fallback.shutil, "which", return_value=str(self.codex)), \
                patch.object(fallback, "tmux", side_effect=tmux):
            self.assertEqual(fallback.handoff(self.data, "%3", self.home, self.config, lambda: "%3"), "%22")
            self.assertIsNone(fallback.handoff(self.data, "%3", self.home, self.config, lambda: "%3"))
        split, = [cmd for cmd in cmds if cmd[0] == "split-window"]
        self.assertIn("%3", split)
        self.assertIn(f"CODEX_HOME={self.home / '.codex-2'}", split)
        self.assertEqual(split[-5:], ("resume", "--cd", str(self.cwd), self.thread, fallback.CONTINUE))
        self.assertEqual(self.path.read_bytes(), initial)

    def test_failed_login_cannot_launch_or_consume_the_handoff(self):
        self.write_failure()
        with patch.dict(os.environ, {**self.env, "WA_TEST_LOGIN": "1"}), \
                patch.object(fallback.shutil, "which", return_value=str(self.codex)), patch.object(fallback, "tmux") as tmux:
            tmux.return_value = subprocess.CompletedProcess([], 0, "", "")
            with self.assertRaisesRegex(fallback.HandoffError, "로그인"):
                fallback.handoff(self.data, "%3", self.home, self.config, lambda: "%3")
        self.assertEqual([call.args[0] for call in tmux.call_args_list], ["list-panes"])
        self.assertFalse(list((self.home / ".claude" / "wa-codex-handoffs").glob("*.json")))

    def test_full_window_opens_a_codex_window_in_the_same_session(self):
        def tmux(*args):
            out = "$8 120 30 8\n" if args[0] == "display-message" else "%22\n"
            return subprocess.CompletedProcess(args, 0, out, "")

        with patch.object(fallback, "tmux", side_effect=tmux) as command:
            self.assertEqual(fallback.launch("%3", str(self.codex), self.home / ".codex-2",
                                            self.cwd, self.thread, "episode"), "%22")
        self.assertEqual([call.args[0] for call in command.call_args_list], ["display-message", "new-window"])
        self.assertEqual(command.call_args.args[1:5], ("-t", "$8:", "-n", "codex"))

    def test_a_hash_in_the_folder_is_not_a_tmux_format(self):
        cwd = self.home / "repo#(touch pwned)"

        def tmux(*args):
            out = "$8 120 30 1\n" if args[0] == "display-message" else "%22\n"
            return subprocess.CompletedProcess(args, 0, out, "")

        with patch.object(fallback, "tmux", side_effect=tmux) as command:
            fallback.launch("%3", str(self.codex), self.home / ".codex-2", cwd, self.thread, "episode")
        split = command.call_args.args
        self.assertEqual(split[split.index("-c") + 1], str(self.home / "repo##(touch pwned)"))
        self.assertIn(str(cwd), split[split.index("--"):])  # codex itself gets the folder as it is


if __name__ == "__main__":
    unittest.main()
