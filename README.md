# work-all

**Run your AI coding agents on a server. Watch and answer them from your PC.**

[한국어](README.ko.md)

work-all is a desktop app for Windows and macOS for running many Claude Code and Codex sessions on a Linux work server instead of your laptop. Each agent runs in tmux on the server; one app on the PC shows them all and lets you answer them. Close the laptop and the agents keep working. When one finishes or asks a question, you get a notification. On Windows you can also run it on your own PC with no server at all (local mode).

**Download**: [Windows (work-all-Setup.exe)](https://github.com/airforce1226/work-all-releases/releases/latest/download/work-all-Setup.exe) · [macOS, Apple Silicon (work-all-mac.dmg)](https://github.com/airforce1226/work-all-releases/releases/latest/download/work-all-mac.dmg) · [all release files](https://github.com/airforce1226/work-all-releases/releases/latest). You can start on your own Windows PC with no server, or set up a work server (see "Two ways to start").

## Who it is for

- You run several Claude Code or Codex sessions at once and your laptop gets hot and slow.
- You want to hand off a long task and walk away, or go home, while it runs.
- You want to pick up the same work from your office PC, your home PC or your laptop.
- Your team shares one server and wants to see accounts and AI usage in one place.

## What it does

- Each project gets a workspace (a tmux session) on the server. Click it in the sidebar to switch to that window.
- Split the view to watch several agents side by side.
- When an agent asks a question or waits for a permission, a desktop notification appears and the window is marked `Waiting for you`. A window whose agent has finished its turn gets a quiet mark, with no notification. Ctrl+Shift+U (⌘⇧U on a Mac) steps through the windows that are waiting for an answer.
- If you would rather not use a terminal, the chat view lets you give instructions as in a chat.
- An option types `/compact` for you when a conversation fills up its context.
- An assistant panel collects unfinished work: uncommitted changes, unpushed commits, agents that have waited a long time for an answer.
- The same app shows Claude and Codex usage per account, server CPU and memory, file transfer between PC and server, and saved SSH and remote desktop sessions.
- An admin creates team members' server accounts and resets their passwords from the app.

## How it differs from running agents on your PC

One thing first: the Claude and Codex models run in each vendor's cloud either way. What your computer runs is the agent program and the work the agent starts: builds, tests, package installs, containers. With a work server, work-all moves that part to the server and the PC keeps only the screen and an SSH connection. In local mode the agents run in a Linux inside WSL on your PC, so this table's server column does not apply.

| | Directly on your PC | work-all with a work server |
|---|---|---|
| Closing or shutting down the laptop | The agents stop too | They keep working on the server. Reopen and you are back where you were |
| Agents running at once | As many as your PC's memory and CPU allow | As many as the server allows, one window per project |
| Build and test load | The PC slows down and the fans spin up | The server takes it. The PC stays light |
| Continuing on another PC | The work lives on that one PC | Any PC that connects to the same server picks it up |
| Knowing when it is done | You keep checking the window | A notification and a status mark when it finishes or asks |
| Using it as a team | Everyone has their own setup | One server with an account per person, created by an admin in the app |
| Where the code lives | Each person's PC | The work server |
| What you need | A PC | A Linux server with sudo, and an address the PC can reach over SSH (local mode needs no server) |

### Measured on a real server

Measured on December 2, 2026 on one work server in daily use (32 cores, 62 GB of memory):

- 9 accounts were running 32 Claude Code sessions at the same time. One person alone had 15 open.
- The median session used about 260 MB of memory and the largest about 550 MB. All 32 together came to about 9 GB.
- The same number of sessions on one laptop would use a little over 9 GB of memory for the sessions alone, and the builds and tests the agents run come on top of that. With a server, the PC carries none of it.

Session counts and memory vary with the day's work. These numbers do not include the resources that builds and tests use.

## When it does not fit

- With no server, only Windows can run it, on your own PC (local mode). Local mode needs Windows 10 22H2 or 11, and agents stop when the PC sleeps or shuts down. On a Mac you need a Linux work server for now.
- On a Mac, Apple Silicon (M1 or later) is required; Intel Macs are not supported. A few Windows-only extras are missing on the Mac: opening a remote desktop in the separate Windows Remote Desktop window (the remote desktop tab inside the app works), importing MobaXterm sessions, and installing Tailscale from the app.
- With a work server, the PC needs a working SSH connection to the server at all times.

The screens and features are described in detail in [app/README.md](app/README.md).

## Two ways to start

- **On this PC (no server).** Windows only. work-all sets up its own Linux inside WSL 2 on your PC and runs the agents there. You need nothing else. It is the quickest way to try it.
- **On a work server.** A Linux server runs the agents, so they keep working when your PC is off. Choose this for long tasks and for teams.

You pick one on the first-run screen. The rest of this page covers the work server; local mode is described under "Using it on this PC" below.

## Requirements

- Work server: Ubuntu 22.04, 24.04 or 26.04, Debian 12 or 13, or RHEL, Rocky Linux or AlmaLinux 9; sudo rights; an address the PC can reach over SSH (port 22).
- Local mode (Windows only): Windows 10 22H2 (build 19045 or later) or Windows 11, 64-bit Intel or AMD, with virtualization turned on in the BIOS or UEFI, and about 1 GB of free disk space. No server and no SSH are needed.
- PC for a work server: Windows 10 or 11 with the OpenSSH client. Recent Windows versions include it; if yours does not, turn it on under Settings > Apps > Optional features.
- Mac: macOS 12 or later on Apple Silicon. The built-in ssh is all it needs.

## 1. Set up the work server (admin, once)

On a fresh server, download the server bundle, verify its checksum and run it:

```bash
base=https://github.com/airforce1226/work-all-releases/releases/latest/download
curl -fL -O "$base/work-all-server.tar.gz" -O "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS && tar xzf work-all-server.tar.gz
sudo bash work-all-server/bootstrap.sh --admin <admin account> --allow-password-login
```

It installs packages (tmux, git, python3 and others), then sets up groups, a shared folder, the tmux configuration, the notification hooks and the admin account. `--allow-password-login` turns on SSH password login for work-all accounts only. New accounts need it the first time they log in with their initial password to register the PC's key. Running the same command again updates the server. `bash work-all-server/bootstrap.sh --check` changes nothing and only reports what is in place.

## 2. Install on the PC

Download and run [work-all-Setup.exe](https://github.com/airforce1226/work-all-releases/releases/latest/download/work-all-Setup.exe) (this link always points to the latest release). It installs to `%LOCALAPPDATA%\Programs\work-all` without admin rights, and the app fetches later updates from the same place.

The installer is not code-signed, so Windows SmartScreen may warn you. Click `More info`, then `Run anyway`.

**Mac**: download [work-all-mac.dmg](https://github.com/airforce1226/work-all-releases/releases/latest/download/work-all-mac.dmg), open it and drag work-all into the Applications folder. The app is not signed with an Apple Developer ID or notarized, so the first time you open it, macOS blocks it, saying it cannot be verified. Go to System Settings > Privacy & Security, scroll down and click `Open Anyway` once; after that it opens normally. If the keychain asks about "work-all Safe Storage" after a reinstall, allow it so the app can read the passwords it saved. Updates arrive in the app the same way as on Windows.

## 3. First run

1. For the usage mode, choose `Work per project on the work server (recommended)` (or `SSH connections only` if you only want saved SSH sessions, without a work server).
2. Enter the server address, port, account and password, then click `Test connection`. If there is no key yet, the app creates one and logs in once with that password to register the public key on the server. If this is a new account's initial password, a dialog asks you to set a new one.
3. Click `Save and connect` to open the main window.

Once connected with the admin account, create team members' accounts under Settings > Accounts and give each person the server address and their initial password. They then follow steps 2 and 3.

## Using it on this PC (local mode)

On the first-run screen, choose `Use on this PC (no server)`. You need no server and no SSH.

1. work-all checks WSL (Windows Subsystem for Linux). If it is missing, Windows asks once for administrator permission (UAC). Choose `Yes`. You may need to restart the PC once. After the restart, open work-all again and it continues where it stopped.
2. work-all installs Ubuntu 24.04 as its own distro, `work-all`, under `%LOCALAPPDATA%\work-all\wsl`. It never touches your other WSL distros.
3. You choose a Linux password, entered twice (at least 8 characters). Then work-all installs the work environment and opens the main window.

If you have no `%USERPROFILE%\.wslconfig` setting for it, work-all adds a memory-return setting there so WSL gives unused memory back to Windows. Existing values are never changed.

How it works day to day:

- Agents keep running after you close the app, for as long as their sessions exist. They stop when the PC sleeps or shuts down, because the work is on this PC. For work that must outlive your PC, use a work server.
- Projects live in the Linux home (`~/project`) by default. Right-click a project for `Open in File Explorer` (and `Open in VS Code` if VS Code is installed). The new-project dialog has `Add a Windows folder` to use a PC folder as a project; git, npm and builds are several times slower there.
- The agents can read your PC's files, as Claude Code does when you run it on Windows. Run them only on work you trust them with.
- Not shown in local mode, because they need a server: account management and account requests, team usage, the login and command log, the shared folder, the choice of update channel, the Server memory guard and the phone app cache.
- Settings has a `Local Linux` card. `Stop local agents` closes every agent and shell window and keeps your files; it frees the PC memory they used. `Back to first-time setup` keeps the Linux and its projects, so you can connect a work server instead or carry on with `Use on this PC`. `Remove local Linux` deletes the work-all Linux and everything in it, after you confirm.
- Local mode is in the public build for Windows only. A Mac version is planned.

## Language

The app has an English and a Korean interface. In Settings, the `언어 · Language` card offers `Auto (follows the system language)`, `한국어` and `English`. Auto shows Korean when the Windows or macOS display language is Korean and English otherwise. A new install starts on Auto; a PC that already had work-all set up stays in Korean until you change it. A change takes effect when the app restarts.

The phone companion app is not publicly available yet, so the `Phone link` section in Settings has nothing to pair with for now.

## Site builds (optional)

You can make a build with your organization's SSO and HTTPS site built in; it carries no server address or keys. Its first screen has one button, `Start with company account (SSO)`: members of the SSO group get the work server's address after signing in, everyone else sets up local mode on their own PC. See the section on site builds and the SSO first login in [app/README.md](app/README.md) for how to make one and set up the server side. Site-specific values (`app/tools/site/`, `server/agent.site/`) are not kept in the repository.

## Development

```bash
cd app
npm install
npm test            # unit tests, plus integration tests that run a private tmux server through a fake ssh
npm run build:win   # Windows bundle (built on Linux)
```

## License

[MIT](LICENSE)
