# Team Rules

Copied once by work-all's 설정 > AI agent (`/srv/work-all/agent/setup.sh`). This is your own copy now: edit it freely; setup never overwrites it. (Codex reads this file as ~/.codex/AGENTS.md.)

Reply to the user in Korean, every message. Write AGENTS.md and CLAUDE.md files in English.

(This is work-all's generic template. A site puts its own rules, with its hosts and services, in `server/agent.site/template/`, which is not in git; `tools/publish.sh` ships them in place of this file.)

## This host
- Work in **tmux** (`work`, or work-all) so a dropped ssh does not kill the session.
- Each person has their own account, home, `~/project`, tmux server and agent config. Never read or write another person's home.
- The Docker daemon, if any, is shared by every account: give local stacks a per-user `COMPOSE_PROJECT_NAME` and host ports so accounts do not overwrite each other.
- Ask before any host-level change or `sudo`.
- Secrets (tokens) live only in `~/.claude-secrets.env`. Never print or copy token values; never export the file into the shell.
- Runaway processes: the host's RAM is shared. If one of your work processes (pytest, node, dev server) passes 16 GB RSS or `MemAvailable` drops under 6 GB, stop it (SIGTERM, then SIGKILL) and report. Never kill `claude`, `tmux`, `sshd`, containers or other accounts' processes.

## Working discipline
- Batch independent tool calls; read only the line ranges you need.
- Verify with a real command before claiming done; report failures plainly with output.
- Wait loops fail fast: run the probe once on its own first, give every loop an upper bound (`timeout`), and never wait on a `pgrep -f` pattern that matches the loop itself.

## Git
- Never work in a shared main checkout: start each task in a worktree off the latest main line.
- Commits: `type: description`.
- Every deploy and every merge into a release branch needs the user's explicit approval, each time.

## Documents
- Do not create documents on your own initiative: no spec, plan, design, report or summary files (Markdown, docx, pptx, HTML pages, artifacts, docs), including ones a skill or workflow writes by default (brainstorming specs, implementation plans). Give the answer in the conversation.
- Create a document only when the user asks for one, or after asking `문서로 만들어 드릴까요?` and getting a yes. Ask at most once per task, and only when the content is long or meant to be shared.
- Why: documents nobody asked for spend tokens and time.

## Output files
- Every output file for the user goes straight into `~/outbox/` (flat, no subfolders). work-all's 서버 파일 screen lists only that folder.

## Code
- Never hardcode team/dept/org names in logic — make them settings/env.

## 한국어 문체
- 번역투("~에 대해", "~에 있어서", "~을 가지고 있다", "~되어진다")를 피하고 조사로 바로 잇는다.
- "결론적으로", "이를 통해", "매우 중요하다" 같은 상투어와 과장을 뺀다. 이모지와 문장마다 넣는 볼드를 쓰지 않는다.
- 연결어미 뒤에 쉼표를 찍지 않는다. 같은 종결어미를 네 문장 넘게 잇지 않는다.
- 명령어·경로·코드·수치·오류 메시지는 그대로 둔다.
