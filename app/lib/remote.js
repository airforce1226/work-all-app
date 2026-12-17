// Pure helpers for the remote side: ssh arguments, the session probe and its output, notify.log lines.
// Mirrors lib/common.ps1 (Test-WaSafeName, Get-WaProbeScript, ConvertFrom-WaProbeOutput).
'use strict';

// Same safe set as Test-WaSafeName: anything put into a remote command must match it.
function isSafeName(s) {
  return typeof s === 'string' && /^[A-Za-z0-9._/-]+$/.test(s);
}

function isSafeHost(s) {
  return typeof s === 'string' && /^[A-Za-z0-9._-]+$/.test(s) && !s.startsWith('-'); // _ for ssh_config aliases
}

// A path as the value of an ssh -o option: OpenSSH splits such values on spaces (C:\Users\John Smith\...), so
// it goes in double quotes, where a backslash is kept as \\. A path with a quote or a line break is refused.
function sshConfigPath(p) {
  const s = String(p);
  if (!s || /["\r\n]/.test(s)) throw new Error('the path has characters ssh options cannot take');
  return `"${s.replace(/\\/g, '\\\\')}"`;
}

// ssh options shared by every connection. tty=true asks for a terminal (interactive tabs).
// Background channels (tty=false) use BatchMode: nobody can answer a password prompt there,
// and a hidden prompt would hang instead of failing with "Permission denied".
function sshArgs(profile, { tty, connectTimeout = 10 }) {
  const ssh = profile.ssh || {};
  if (!isSafeHost(ssh.host)) throw new Error('ssh.host is not a valid host name');
  if (!isSafeName(ssh.user) || ssh.user.startsWith('-')) throw new Error('ssh.user has characters outside the safe set');
  const port = Number(ssh.port || 22);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('ssh.port is out of range');
  // ssh.knownHostsFile (an internal build's pinned server keys, lib/siteserver.js): only those keys are trusted, not
  // the system's known hosts either. Otherwise a server seen for the first time is trusted and remembered
  // (accept-new), a changed key refused.
  const hostKeys = ssh.knownHostsFile ? ['-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${sshConfigPath(ssh.knownHostsFile)}`,
    '-o', 'GlobalKnownHostsFile=none', '-o', 'UpdateHostKeys=no'] : ['-o', 'StrictHostKeyChecking=accept-new'];
  const args = [tty ? '-t' : '-T', '-p', String(port),
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    ...hostKeys, '-o', 'ConnectTimeout=' + connectTimeout];
  if (!tty) args.push('-o', 'BatchMode=yes');
  if (ssh.identityFile) args.push('-i', ssh.identityFile, '-o', 'IdentitiesOnly=yes');
  args.push(ssh.user + '@' + ssh.host);
  return args;
}

function isLocal(profile) {
  return !!profile && profile.kind === 'local';
}

// What the screen calls the work server, its account, and both as one key: a local profile has no ssh block.
function hostLabel(profile) {
  if (isLocal(profile)) return '내 PC (WSL)';
  return String(((profile && profile.ssh) || {}).host || '');
}
function userOf(profile) {
  if (isLocal(profile)) return String((profile.wsl || {}).user || '');
  return String(((profile && profile.ssh) || {}).user || '');
}
const accountOf = (profile) => `${userOf(profile)}@${isLocal(profile) ? 'local' : hostLabel(profile)}`;

// The program and arguments that reach the work server: ssh for a remote profile, wsl.exe for a local one (the
// work-all WSL distro: by its System32 path on Windows, never a PATH lookup; WA_WSL for tests). The caller appends
// exactly one command string (the control channel appends 'sh').
function launch(sshPath, profile, { tty, wslPath, connectTimeout } = {}) {
  if (profile.kind === 'server-process') return { file: '/bin/sh', args: ['-c'] };
  if (!isLocal(profile)) return { file: sshPath, args: sshArgs(profile, { tty, connectTimeout }) };
  const wsl = profile.wsl || {};
  if (typeof wsl.distro !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(wsl.distro)) throw new Error('wsl.distro is not a valid name');
  if (!isSafeName(wsl.user) || wsl.user.startsWith('-')) throw new Error('wsl.user has characters outside the safe set');
  return { file: wslPath || process.env.WA_WSL || require('./platform').current.wslPath, args: ['-d', wsl.distro, '-u', wsl.user, '--cd', '~', '-e', 'bash', '-lc'] };
}

// Every pane on the server, one line each: P<TAB>session<TAB>window index<TAB>window name<TAB>command<TAB>active (1 for
// the window's active pane)<TAB>pane id<TAB>path.
// withWorkAll runs `work all` first when the server has no sessions yet.
function probeScript(profile, { withWorkAll }) {
  const work = profile.paths && profile.paths.work;
  let s = '';
  if (withWorkAll && work && isSafeName(work)) s += `tmux ls >/dev/null 2>&1 || '${work}' all >/dev/null 2>&1\n`;
  s += "tmux list-panes -a -F 'P\t#{session_name}\t#{window_index}\t#{window_name}\t#{pane_current_command}\t#{pane_active}\t#{pane_id}\t#{window_id}\t#{pane_current_path}' 2>/dev/null\n";
  return s;
}

// -> [{ session, windows: [{ index, id, name, claude, codex, claudePanes, codexPanes, activePane, dir, paths: [...] }] }] in tmux order.
// id: tmux's window id ('@7'), kept for the window's life whatever its index (renumber-windows); null from an
// older probe line without it.
// activePane: the id of the window's active pane ('%12'), null when the probe did not name one; dir: that pane's folder.
// claudePanes / codexPanes: how many of the window's panes run it (Hub reads the logins again when they change).
function parseProbe(text) {
  const sessions = new Map();
  for (const raw of String(text).split('\n')) {
    const p = raw.replace(/\r$/, '').split('\t');
    if (p[0] !== 'P' || p.length < 8 || !isSafeName(p[1]) || !/^\d+$/.test(p[2]) || isGroup(p[1])) continue;
    let s = sessions.get(p[1]);
    if (!s) { s = { session: p[1], windows: [] }; sessions.set(p[1], s); }
    const index = Number(p[2]);
    let w = s.windows.find((x) => x.index === index);
    const hasId = /^@\d+$/.test(p[7] || '') && p.length >= 9;
    if (!w) { w = { index, id: hasId ? p[7] : null, name: p[3], claude: false, codex: false, claudePanes: 0, codexPanes: 0, activePane: null, dir: null, paths: [] }; s.windows.push(w); }
    if (p[4] === 'claude') { w.claude = true; w.claudePanes++; }
    if (p[4] === 'codex') { w.codex = true; w.codexPanes++; }
    const path = p.slice(hasId ? 8 : 7).join('\t');
    if (p[5] === '1' && /^%\d+$/.test(p[6])) { w.activePane = p[6]; w.dir = path; }
    if (!w.paths.includes(path)) w.paths.push(path);
  }
  return [...sessions.values()];
}

// sh test: folder "$d" is git: it has a .git (repo, worktree, --separate-git-dir checkout), or is a git dir
// itself (a bare repo, a --separate-git-dir target). git's own search stops at the parent, so a repo around
// ~/project does not make every folder git; the bare layout counts as well (no git installed, an unsafe owner).
const GIT_TEST = '{ [ -e "$d/.git" ] || [ -L "$d/.git" ] || { [ -f "$d/HEAD" ] && [ -d "$d/objects" ] && [ -d "$d/refs" ]; } || ' +
  '{ command -v git >/dev/null 2>&1 && GIT_CEILING_DIRECTORIES="${d%/*}" git -C "$d" rev-parse --git-dir >/dev/null 2>&1; }; }';

// Folders under ~/project with the repo they belong to: D<TAB>dir<TAB>main repo dir<TAB>origin url<TAB>git (1 when
// the folder is git, GIT_TEST; 0 for a plain folder), after R<TAB>~/project itself (resolved).
// A worktree's .git file points into <main>/.git/worktrees/, or <bare repo>/worktrees/; a folder without git, or
// with a .git file pointing elsewhere (--separate-git-dir), is its own project.
// links (local mode: '/mnt/'): a symlink right under ~/project whose folder resolves under that prefix (Windows 폴더
// 추가) stays under its link path, ~/project/<link>, with an L<TAB>path line, so a Windows path of any characters
// still lists by its link's safe name. Without it (server mode) the script is the same as before.
function projectsScript({ links = null } = {}) {
  // pwd -P: pane paths are resolved, so a symlinked ~/project or a relative gitdir must be too.
  const loop = links && /^\/[A-Za-z0-9._/-]+\/$/.test(links)
    ? 'for d in "$HOME/project"/*/; do l=${d%/}; t=$(cd "$d" && pwd -P) || continue\n' +
      `  case "$t" in ${links}*) if [ -L "$l" ]; then d=$r/\${l##*/}; printf 'L\\t%s\\n' "$d"; else d=$t; fi;; *) d=$t;; esac\n`
    : 'for d in "$HOME/project"/*/; do d=$(cd "$d" && pwd -P) || continue\n';
  return "r=$(cd \"$HOME/project\" 2>/dev/null && pwd -P) && printf 'R\\t%s\\n' \"$r\"\n" +
    loop +
    '  if [ -d "$d/.git" ]; then m=$d\n' +
    "  elif [ -f \"$d/.git\" ]; then g=$(sed -n 's/^gitdir: //p' \"$d/.git\"); m=${g%/.git/worktrees/*}\n" +
    '    [ "$m" = "$g" ] && m=${g%/worktrees/*}\n' +
    '    if [ "$m" = "$g" ]; then m=$d\n' + // a --separate-git-dir checkout: its own project
    '    else m=$(cd "$d" && cd "$m" && pwd -P) || continue; fi\n' +
    '  else m=$d; fi\n' +
    '  c=$m/.git/config; [ -f "$m/HEAD" ] && [ -d "$m/objects" ] && c=$m/config\n' + // a bare main keeps it at the top
    '  o=$(git config -f "$c" --get remote.origin.url 2>/dev/null)\n' +
    `  if ${GIT_TEST}; then t=1; else t=0; fi\n` +
    "  printf 'D\\t%s\\t%s\\t%s\\t%s\\n' \"$d\" \"$m\" \"$o\" \"$t\"\n" +
    'done\n';
}

function parseProjects(text) {
  const out = [];
  const links = new Set(); // L lines (projectsScript links): these folders are symlinks into Windows
  for (const raw of String(text).split('\n')) {
    const p = raw.replace(/\r$/, '').split('\t');
    if (p[0] === 'L' && p.length === 2 && isSafeName(p[1])) links.add(p[1]);
    if (p[0] !== 'D' || p.length !== 5 || !isSafeName(p[1]) || !isSafeName(p[2]) || !/^[01]$/.test(p[4])) continue;
    out.push({ dir: p[1], main: p[2], origin: p[3], git: p[4] === '1' });
  }
  for (const d of out) if (links.has(d.dir)) d.link = true;
  return out;
}

// ~/project as projectsScript resolved it, or null.
function parseProjectRoot(text) {
  const m = /^R\t(\/[^\t\r\n]*?)\r?$/m.exec(String(text));
  return m && isSafeName(m[1]) ? m[1].replace(/\/+$/, '') : null;
}

const base = (p) => p.replace(/\/+$/, '').split('/').pop();

// Separate clones of one repository (a CI checkout "shop-api-ci-source-T-1" beside "shop-api") would show as
// two rows of the same name. The clone named like the project (else the first by folder) keeps the row and
// the others join its worktree list, labelled by what follows "<name>-". A clone with a tmux session of its
// own stays a row of its own (its windows are that session's), named by its folder so the names differ.
function mergeClones(projects, sessions) {
  const live = new Set(sessions.map((s) => s.session));
  const byName = new Map();
  for (const pr of projects) {
    if (!pr.git) continue;
    if (!byName.has(pr.name)) byName.set(pr.name, []);
    byName.get(pr.name).push(pr);
  }
  const gone = new Set();
  for (const [name, list] of byName) {
    if (list.length < 2) continue;
    const head = list.find((x) => x.key === name) || [...list].sort((a, b) => a.main.localeCompare(b.main))[0];
    for (const pr of list) {
      if (pr === head) continue;
      if (live.has(pr.session)) { pr.name = pr.key; continue; }
      const b = base(pr.main);
      head.worktrees.push({ dir: pr.main, label: b.startsWith(name + '-') ? b.slice(name.length + 1) : b }, ...pr.worktrees);
      gone.add(pr);
    }
  }
  return projects.filter((pr) => !gone.has(pr));
}

// Groups tmux windows and worktrees by repository. The tmux session of a repo is named after its main
// folder (the work script makes one per folder); the project name is the origin's, so a clone in
// "shop-api-ci-source-T-123" and its "shop-api-wt-T-123" both show as shop-api.
// git: the repo's folder (or one of its worktrees) has a .git. deletable: a plain folder right under `root`
// (~/project, resolved) without worktrees, which 삭제… may move to ~/.wa-trash.
function buildTree(sessions, dirs, root) {
  const byMain = new Map();
  for (const d of dirs) {
    let pr = byMain.get(d.main);
    if (!pr) {
      const origin = d.origin ? base(d.origin).replace(/\.git$/, '') : '';
      pr = { key: base(d.main), name: (isSafeName(origin) && origin) || base(d.main), main: d.main, session: base(d.main), git: false, windows: [], worktrees: [] };
      byMain.set(d.main, pr);
    }
    if (d.git) pr.git = true;
    if (d.link && d.dir === d.main) pr.link = true; // Windows 폴더 추가: 삭제… (it moves folders) never offered
    if (d.dir !== d.main) {
      const b = base(d.dir);
      const label = [pr.name + '-wt-', base(d.main) + '-wt-'].reduce((l, pre) => (l === b && b.startsWith(pre) ? b.slice(pre.length) : l), b);
      pr.worktrees.push({ dir: d.dir, label });
    }
  }
  const projects = mergeClones([...byMain.values()], sessions);
  for (const s of sessions) {
    let pr = projects.find((x) => x.session === s.session);
    if (!pr) { pr = { key: s.session, name: s.session, main: null, session: s.session, git: false, windows: [], worktrees: [] }; projects.push(pr); }
    pr.windows = s.windows.map((w) => ({ ...w, paths: [...w.paths] })); // callers may change the copy
  }
  for (const pr of projects) {
    pr.deletable = !!(root && pr.main && !pr.link && !pr.git && !pr.worktrees.length && isFolderName(base(pr.main)) && pr.main === `${root}/${base(pr.main)}`);
    pr.worktrees.sort((a, b) => a.label.localeCompare(b.label));
    for (const wt of pr.worktrees) {
      const w = pr.windows.find((x) => x.paths.some((p) => p === wt.dir || p.startsWith(wt.dir + '/')));
      wt.window = w ? w.index : null;
    }
  }
  return projects.sort((a, b) => a.name.localeCompare(b.name));
}

// Remote command for the shared tmux tab. WA_ID marks the tmux client so findClientScript can tell
// its tty (switch-client needs it) without parsing terminal output, which ConPTY re-renders.
// No double quotes: they would need escaping on the Windows command line node-pty builds for ssh.exe.
function attachCommand(profile, session, id) {
  if (!isSafeName(session)) throw new Error('session name has characters outside the safe set');
  if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('client id must be 16 hex digits');
  const work = profile.paths && profile.paths.work;
  const attach = work && isSafeName(work) ? `exec '${work}' ${session}` : `exec tmux new -A -s ${session}`;
  return `export WA_ID=${id}; ${attach}`;
}

// A split main area shows several windows at once. Two clients of one session always show its single
// current window, so every cell but the first has a client of its own on a session grouped with the
// project's: the same windows, its own current window. It is named <session>__wa<first 8 hex digits of the
// client id>, made with destroy-unattached (tmux removes it once its client leaves or ends) and never shows
// as a project; names read back from tmux are mapped to the real session.
const GROUP_RE = /^([A-Za-z0-9_-]+)__wa[0-9a-f]{8}$/;
const isGroup = (name) => GROUP_RE.test(String(name));
const realSession = (name) => { const m = GROUP_RE.exec(String(name)); return m ? m[1] : name; };

function groupName(session, id) {
  checkTarget(session);
  if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('client id must be 16 hex digits');
  return `${session}__wa${id.slice(0, 8)}`;
}

// Remote command for another cell's client: makes the grouped session and attaches to it in one tmux
// command. destroy-unattached is set once the client is in: on a detached session tmux removes it at once.
// The project's session must still be there: `new-session -t` with a missing target makes a new group
// with a bare shell instead.
function attachGroupCommand(session, window, id) {
  const g = groupName(session, id);
  return `export WA_ID=${id}; tmux has-session -t '${checkTarget(session)}' || exit 1; exec tmux new-session -t '${checkTarget(session)}' -s '${g}' \\; ` +
    `set-option destroy-unattached on \\; select-window -t '${checkTarget(g, window)}'`;
}

// Moves another cell's client to a window of any project through that project's grouped session (made
// when missing). The group it leaves goes by itself (destroy-unattached); one made here for a switch that
// failed is removed again. A subshell: exit there must not end the control channel's shell.
function groupSwitchScript(clientTty, session, window, id) {
  if (!/^\/dev\/[A-Za-z0-9/]+$/.test(clientTty)) throw new Error('client tty is not a device path');
  const g = groupName(session, id);
  return `(tmux has-session -t '${checkTarget(session)}' 2>/dev/null || exit 1\n` +
    `tmux has-session -t '=${g}' 2>/dev/null || tmux new-session -d -t '${checkTarget(session)}' -s '${g}' || exit 1\n` +
    `if ! tmux switch-client -c '${clientTty}' -t '${checkTarget(g, window)}'; then\n` +
    `  [ "$(tmux display-message -p -t '=${g}:' '#{session_attached}')" = 0 ] && tmux kill-session -t '=${g}'\n` +
    '  exit 1\n' +
    'fi\n' +
    `tmux set-option -t '=${g}:' destroy-unattached on)\n`;
}

// Removes the grouped sessions of one client (id given) or every one no client is attached to: left by a
// client that ended between making its group and moving into it.
function groupCleanupScript(id) {
  if (id != null && !/^[0-9a-f]{16}$/.test(id)) throw new Error('client id must be 16 hex digits');
  const pattern = id != null ? `^[0-9]+ [A-Za-z0-9_-]+__wa${id.slice(0, 8)}$` : '^0 [A-Za-z0-9_-]+__wa[0-9a-f]{8}$';
  return `tmux list-sessions -F '#{session_attached} #{session_name}' 2>/dev/null | grep -E '${pattern}' | ` +
    'while read -r a s; do tmux kill-session -t "=$s"; done\n';
}

// Prints WA_TTY=<tty> for the tmux client started with WA_ID=<id> (Linux /proc).
function findClientScript(id) {
  if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('client id must be 16 hex digits');
  return "tmux list-clients -F '#{client_pid} #{client_tty}' 2>/dev/null | while read -r pid tty; do\n" +
    `  tr '\\0' '\\n' < /proc/$pid/environ 2>/dev/null | grep -qx 'WA_ID=${id}' && echo WA_TTY=$tty\n` +
    'done\n';
}

// Same rule as `work all`: tmux turns '.' into '_' and ':' / '.' separate window and pane in targets.
function checkTarget(session, window) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(session))) throw new Error('session name is not a valid tmux session name');
  if (window != null && !Number.isInteger(window)) throw new Error('window index must be an integer');
  return window == null ? `=${session}` : `=${session}:${window}`;
}

// Moves the client to a session, or to one window of it (which becomes the session's current window).
function switchCommand(clientTty, session, window) {
  if (!/^\/dev\/[A-Za-z0-9/]+$/.test(clientTty)) throw new Error('client tty is not a device path');
  return `tmux switch-client -c '${clientTty}' -t '${checkTarget(session, window)}'`;
}

const checkTty = (tty) => { if (!/^\/dev\/[A-Za-z0-9/]+$/.test(tty)) throw new Error('client tty is not a device path'); return tty; };

// display-message -c alone can still select another window as the target pane on tmux 3.4.
function clientField(clientTty, format) {
  return `tmux list-clients -F '#{client_tty} ${format}' | awk -v tty='${checkTty(clientTty)}' '$1 == tty { print substr($0, length(tty) + 2); exit }'`;
}

// The pane client `clientTty` shows (its window's active pane): 'WA_PANE=<id> <panes in the window> <command>'.
function paneInfoCommand(clientTty) {
  return clientField(clientTty, 'WA_PANE=#{pane_id} #{window_panes} #{pane_current_command}');
}

// Where the panes of the window client `clientTty` shows sit, read when a terminal holds a press (renderer.js
// setupDragSelect): 'WA_WIN=<window id> <zoomed> <bigger> <status> <status-position>', then one 'WA_LP=' row per
// pane. A subshell: it runs in the hub's long-lived shell (lib/control.js), which its exit and variable must not touch.
function paneLayoutCommand(clientTty) {
  return `(w=$(${clientField(clientTty, '#{window_id} #{window_zoomed_flag} #{window_bigger} #{status} #{status-position}')}); case "$w" in @*) ;; *) exit 1;; esac; ` +
    'echo "WA_WIN=$w"; tmux display -p -t "${w%% *}" \'WA_LAYOUT=#{window_layout}\'; ' +
    'tmux list-panes -t "${w%% *}" -F \'WA_LP=#{pane_id} #{pane_left} #{pane_top} #{pane_width} #{pane_height} #{mouse_any_flag} #{pane_in_mode} #{pane_active} #{pane_synchronized} scroll=#{history_size},#{?scroll_position,#{scroll_position},0},#{?pane_mode,#{pane_mode},-},#{alternate_on} cursor=#{cursor_x},#{cursor_y}\')';
}

// A divider is moved through a pane whose nearest split on that axis owns the divider.
// Keep the geometry when no such pane is adjacent so the renderer can draw it and leave dragging to tmux.
// Using an absolute mouse coordinate lets a drag resume immediately after hitting a pane's size limit.
function paneDividers(encoded, above) {
  const tokens = encoded.match(/\d+x\d+,\d+,\d+|,\d+(?![\dx])|[{}\[\]]/g) || [];
  let index = 0;
  function parse() {
    const [width, height, x, y] = tokens[index++].split(/[x,]/).map(Number);
    const next = tokens[index++];
    if (next.startsWith(',')) return { pane: '%' + next.slice(1), width, height, x, y };
    const axis = next === '{' ? 'x' : 'y';
    const children = [];
    do { children.push(parse()); } while (tokens[index] !== '}' && tokens[index] !== ']');
    index++;
    return { axis, children, width, height, x, y };
  }
  const findPane = (node, axis) => node.pane || (node.axis === axis ? null : node.children.map((c) => findPane(c, axis)).find(Boolean));
  const topology = encoded.replace(/\d+x\d+,\d+,\d+/g, '');
  const dividers = [];
  function collect(node) {
    if (!node.children) return;
    const axis = node.axis;
    const horizontal = axis === 'x';
    const start = horizontal ? node.y + above : node.x;
    const end = start + (horizontal ? node.height : node.width);
    for (const [i, child] of node.children.entries()) {
      const next = node.children[i + 1];
      if (next) {
        const before = findPane(child, axis);
        const after = i === node.children.length - 2 ? findPane(next, axis) : null;
        dividers.push({
          pane: before || after || null, axis, edge: before ? 'end' : after ? 'start' : null, start, end,
          at: horizontal ? child.x + child.width : child.y + child.height + above, above, topology,
        });
      }
      collect(child);
    }
  }
  try { collect(parse()); } catch { return []; }
  return index === tokens.length ? dividers : [];
}

// paneLayoutCommand's output -> { window, panes: [{ id, left, top, width, height, mouse, active, sync }] } in the
// client's cells (a status line on top moves the panes down), or null. A zoomed window shows its active pane only.
// mouse: the program in it takes mouse drags (any-motion tracking, not in copy mode), as tmux's MouseDrag1Pane binding
// decides. active: the window's active pane. sync: keys typed go to every pane of the window (synchronize-panes), null
// when tmux does not say (renderer.js setupPromptSelect then leaves the pane alone). Null too for a window bigger than the client (another client's size): the client shows only part of it, so cells do not map.
function parsePaneLayout(out) {
  const w = /^WA_WIN=(@\d+) ([01]) ([01]) (\S+) (\S+)\s*$/m.exec(String(out));
  if (!w || w[3] === '1') return null;
  const above = w[5] === 'top' && w[4] !== 'off' ? (/^\d+$/.test(w[4]) ? Number(w[4]) : 1) : 0;
  const panes = [];
  for (const m of String(out).matchAll(/^WA_LP=(%\d+) (\d+) (\d+) (\d+) (\d+) ([01]) ([01]) ([01])(?: ([01]))?(?: +scroll=(\d+),(\d+),([a-z-]+),([01]))?(?: +cursor=(\d+),(\d+))?[ \t\r]*$/gm)) {
    if (w[2] === '1' && m[8] !== '1') continue;
    const pane = { id: m[1], left: Number(m[2]), top: Number(m[3]) + above, width: Number(m[4]), height: Number(m[5]), mouse: m[6] === '1' && m[7] === '0', active: m[8] === '1', sync: m[9] === undefined ? null : m[9] === '1' };
    if (m[10] !== undefined) pane.scroll = { history: Number(m[10]), offset: Number(m[11]), mode: m[12], alternate: m[13] === '1' };
    if (m[14] !== undefined && m[7] === '0' && Number(m[14]) <= pane.width && Number(m[15]) < pane.height) {
      pane.cursor = { x: pane.left + Math.min(Number(m[14]), pane.width - 1), y: pane.top + Number(m[15]) };
    }
    panes.push(pane);
  }
  if (!panes.length) return null;
  const encoded = /^WA_LAYOUT=[0-9a-f]{4},([\dx,{}\[\]]+)$/m.exec(String(out));
  const dividers = w[2] === '0' && encoded ? paneDividers(encoded[1], above) : [];
  return dividers.length ? { window: w[1], panes, dividers } : { window: w[1], panes };
}

// Set an offset from the live bottom of one visible pane. Copy commands never send keys to the running program.
function scrollPaneCommand(clientTty, window, pane, offset) {
  if (!/^@\d+$/.test(window) || !/^%\d+$/.test(pane)) throw new Error('invalid pane target');
  if (!Number.isInteger(offset) || offset < 0 || offset > 2147483647) throw new Error('invalid scroll position');
  const shown = clientField(clientTty, '#{window_id} #{window_bigger}');
  return `([ "$(${shown})" = '${window} 0' ] || exit 0
  set -- $(tmux display -p -t '${pane}' '#{window_id} #{window_zoomed_flag} #{pane_active} #{history_size} #{?scroll_position,#{scroll_position},0} #{?pane_mode,#{pane_mode},-} #{alternate_on}')
  [ "\${1:-}" = '${window}' ] && [ "$2:$3" != 1:0 ] || exit 0
  [ "$7" != 1 ] || [ "$6" = copy-mode ] || exit 0
  want=${offset}
  if [ "$want" -gt "$4" ]; then want=$4; fi
  case "$6" in
    -) if [ "$want" -gt 0 ]; then
      tmux copy-mode -eH -t '${pane}' \\; send-keys -t '${pane}' -X goto-line "$want" || exit 1
    fi ;;
    copy-mode) if [ "$want" -eq 0 ]; then tmux send-keys -t '${pane}' -X cancel || exit 1
      elif [ "$want" -ne "$5" ]; then tmux send-keys -t '${pane}' -X goto-line "$want" || exit 1
      fi ;;
    *) exit 0 ;;
  esac
  tmux display -p -t '${pane}' 'WA_SCROLL=#{history_size} #{?scroll_position,#{scroll_position},0} #{?pane_mode,#{pane_mode},-}')
`;
}

function movePaneDividerCommand(clientTty, window, pane, axis, edge, at, topology) {
  if (!/^@\d+$/.test(window) || !/^%\d+$/.test(pane)) throw new Error('invalid pane target');
  if (axis !== 'x' && axis !== 'y' || edge !== 'start' && edge !== 'end') throw new Error('invalid divider');
  if (!Number.isInteger(at) || at < 0 || at > 10000) throw new Error('invalid divider position');
  if (typeof topology !== 'string' || !/^[\d,{}\[\]]{1,4096}$/.test(topology)) throw new Error('invalid pane layout');
  const shown = clientField(clientTty, '#{window_id} #{window_zoomed_flag} #{window_bigger}');
  const dim = axis === 'x' ? '#{pane_left} #{pane_width}' : '#{pane_top} #{pane_height}';
  const coordinate = edge === 'end' ? '$1 + $2' : '$1 - 1';
  const forward = axis === 'x' ? 'R' : 'D';
  const backward = axis === 'x' ? 'L' : 'U';
  return `([ "$(${shown})" = '${window} 0 0' ] || exit 0
  set -- $(tmux display -p -t '${pane}' '${dim} #{window_id} #{window_layout}')
  [ "\${3:-}" = '${window}' ] || exit 0
  current=$(printf '%s' "\${4#*,}" | sed 's/[0-9][0-9]*x[0-9][0-9]*,[0-9][0-9]*,[0-9][0-9]*//g')
  [ "$current" = '${topology}' ] || exit 0
  delta=$(( ${at} - (${coordinate}) ))
  if [ "$delta" -gt 0 ]; then tmux resize-pane -t '${pane}' -${forward} "$delta"
  elif [ "$delta" -lt 0 ]; then tmux resize-pane -t '${pane}' -${backward} "$((-delta))"
  fi && printf '%s\\n' WA_RESIZED)
`;
}

// Splits the pane client `clientTty` shows, the new pane in that pane's folder and active (as the tmux.conf
// bindings | and - do): 'h' side by side, 'v' one above the other.
function splitPaneScript(clientTty, dir) {
  if (dir !== 'h' && dir !== 'v') throw new Error('split direction must be h or v');
  return `p=$(${clientField(clientTty, '#{pane_id}')}) && [ -n "$p" ] && tmux split-window -${dir} -t "$p" -c '#{pane_current_path}'`;
}

// Apply a built-in layout to the window the toolbar was opened for, provided the client still shows it.
const PANE_LAYOUTS = new Set(['even-horizontal', 'even-vertical', 'main-horizontal', 'main-vertical', 'tiled']);
function selectPaneLayoutCommand(clientTty, window, layout) {
  if (typeof window !== 'string' || !/^@\d+$/.test(window)) throw new Error('invalid window');
  if (!PANE_LAYOUTS.has(layout)) throw new Error('invalid layout');
  const shown = clientField(clientTty, '#{window_id} #{window_panes}');
  return `(set -- $(${shown})
  [ "\${1:-}" = '${window}' ] || { echo WA_WINDOW_CHANGED; exit 1; }
  [ "\${2:-0}" -gt 1 ] || { echo WA_SINGLE_PANE; exit 1; }
  tmux select-layout -t '${window}' '${layout}')`;
}

// Closes one pane (and what runs in it); `paneId` from paneInfoCommand. Only while its window keeps another pane,
// checked in the same command: the last pane would take the window with it. Prints WA_LAST when it was.
// Clears what is typed in the input box of the agent in pane `paneId` (renderer.js setupPromptSelect): n forward
// deletes, then n backspaces (extra ones at either end do nothing). tmux sends them itself, and only while that pane
// is its window's active pane, the window is not synchronised and the pane is not in copy mode, checked in the same
// command, so a pane switched or synchronize-panes turned on since the box was read gets nothing. Prints WA_SENT, or
// WA_HELD when it held them back. (tmux 3.4 has no #{!:}; #{?x,0,1} negates.)
const CLEAR_MAX = 20000;
const INPUT_READY = '#{&&:#{pane_active},#{&&:#{?pane_synchronized,0,1},#{?pane_in_mode,0,1}}}';
function clearInputCommand(paneId, n) {
  if (!/^%\d+$/.test(String(paneId))) throw new Error('pane id must look like %12');
  if (!Number.isInteger(n) || n < 1 || n > CLEAR_MAX) throw new Error(`key count must be 1..${CLEAR_MAX}`);
  return `tmux if -F -t '${paneId}' '${INPUT_READY}' 'send-keys -t ${paneId} -N ${n} DC ; send-keys -t ${paneId} -N ${n} BSpace ; display -p WA_SENT' 'display -p WA_HELD'`;
}

function replaceInputCommand(clientTty, pane, n, text, buffer) {
  if (!/^%\d+$/.test(pane) || !/^wa-refine-[a-f0-9]{16}$/.test(buffer)) throw new Error('bad pane or buffer');
  if (!Number.isInteger(n) || n < 1 || n > CLEAR_MAX) throw new Error('bad key count');
  if (typeof text !== 'string' || !text.trim() || text.length > 12_000 || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text)) throw new Error('입력창에 붙여 넣을 수 없는 글입니다.');
  const encoded = Buffer.from(text).toString('base64');
  const shown = clientField(clientTty, '#{pane_id}');
  const agent = '#{m/r:^(claude|codex|node|bun|[0-9]+[.][0-9]+[.][0-9]+.*)$,#{pane_current_command}}';
  const ok = `#{&&:${INPUT_READY},#{&&:#{?pane_dead,0,1},${agent}}}`;
  return `(printf '%s' '${encoded}' | base64 -d | tmux load-buffer -b ${buffer} - || exit 1
  trap 'tmux delete-buffer -b ${buffer} 2>/dev/null || :' EXIT
  if [ "$(${shown})" != '${pane}' ]; then printf '%s\\n' WA_HELD; exit 0; fi
  tmux if -F -t '${pane}' '${ok}' 'send-keys -t ${pane} -N ${n} DC ; send-keys -t ${pane} -N ${n} BSpace ; paste-buffer -dpr -b ${buffer} -t ${pane} ; display -p WA_SENT' 'display -p WA_HELD')`;
}

// Ends what runs in pane `paneId`: kill-pane, or kill-window when it is the window's only pane (a window cannot be
// left without one). -> WA_ENDED=pane|window
function endPaneScript(paneId) {
  if (!/^%\d+$/.test(String(paneId))) throw new Error('pane id must look like %12');
  return `(c=$(tmux display-message -p -t '${paneId}' '#{pane_current_command} #{window_panes}' 2>/dev/null) || { echo WA_ERR=missing; exit 1; }
[ "\${c% *}" = claude ] || { echo WA_ERR=notclaude; exit 1; }
n=\${c##* }
if [ "$n" -ge 2 ]; then tmux kill-pane -t '${paneId}' && echo WA_ENDED=pane; else tmux kill-window -t '${paneId}' && echo WA_ENDED=window; fi)
`;
}

function killPaneCommand(paneId) {
  if (!/^%\d+$/.test(String(paneId))) throw new Error('pane id must look like %12');
  return `n=$(tmux display-message -p -t '${paneId}' '#{window_panes}') || exit 1; [ "$n" -ge 2 ] || { echo WA_LAST; exit 1; }; tmux kill-pane -t '${paneId}'`;
}

// Makes one pane the active one of its window (the sidebar's Claude rows of a split window); `paneId` like %12.
function selectPaneCommand(paneId) {
  if (!/^%\d+$/.test(String(paneId))) throw new Error('pane id must look like %12');
  return `tmux select-pane -t '${paneId}'`;
}

// 이 AI 이름 바꾸기: the name a person gives an agent pane, kept on the server as the pane's tmux option @wa_name
// (it lives as long as the pane, and every PC and phone reads it with the agents, lib/agents.js). It is stored
// base64-encoded: tmux's own command parsing eats a trailing ';' and stores '$' as '\$', so the plain text would
// not come back as given. -> the trimmed name, '' to clear it; throws on a name that cannot be one.
const PANE_NAME_MAX = 30;
// Control, bidi, zero-width and filler characters (a name of them would look empty or reorder the text around it).
const PANE_NAME_BAD = /[\u0000-\u001f\u007f-\u009f\u061c\u115f\u1160\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\u3164\ufeff]/;
const PANE_NAME_SEEN = /[\p{L}\p{N}\p{P}\p{S}]/u; // at least one character that shows
function paneName(name) {
  const s = String(name == null ? '' : name).trim();
  if (!s.isWellFormed() || PANE_NAME_BAD.test(s) || (s && !PANE_NAME_SEEN.test(s))) throw new Error('이름에 쓸 수 없는 글자가 있습니다');
  if (Array.from(s).length > PANE_NAME_MAX) throw new Error(`이름은 ${PANE_NAME_MAX}자까지 씁니다`);
  return s;
}
// Sets (or, for an empty name, clears) the name of pane `paneId`. Only base64 characters reach the shell.
function paneNameCommand(paneId, name) {
  if (!/^%\d+$/.test(String(paneId))) throw new Error('pane id must look like %12');
  const s = paneName(name);
  if (!s) return `tmux set-option -p -u -t '${paneId}' @wa_name`;
  return `tmux set-option -p -t '${paneId}' @wa_name '${Buffer.from(s, 'utf8').toString('base64')}'`;
}
// A pane name as the agents read carries it (base64 of @wa_name), or null: none, or not one paneNameCommand set.
function decodePaneName(b64) {
  const v = String(b64 || '');
  if (!v || v.length > 200 || !/^[A-Za-z0-9+/]+={0,2}$/.test(v)) return null;
  const buf = Buffer.from(v, 'base64');
  const s = buf.toString('utf8');
  if (Buffer.from(s, 'utf8').toString('base64') !== v) return null; // not canonical, or not UTF-8
  try { return paneName(s) || null; } catch { return null; }
}

// Makes `window` current before a client attaches to its session.
function selectWindowCommand(session, window) {
  return `tmux select-window -t '${checkTarget(session, window)}'`;
}

// A shell window in a worktree; prints its index. Creates the repo's session when it has none.
function newWindowScript(session, mainDir, dir, name) {
  checkTarget(session);
  for (const v of [mainDir, dir, name]) if (!isSafeName(v)) throw new Error('path or name has characters outside the safe set');
  return `tmux has-session -t '=${session}' 2>/dev/null || tmux new-session -d -s '${session}' -n shell -c '${mainDir}'\n` +
    `tmux new-window -d -P -F 'WA_WIN=#{window_index}' -t '=${session}:' -n '${name}' -c '${dir}'\n`;
}

// Name of a project made from the app (프로젝트 추가): the folder ~/project/<name> and its tmux session.
// tmux rejects '.' and ':' in session names, a "-wt-" folder would be read as a worktree and a "__wa"
// name as a split cell's grouped session.
function isProjectName(s) {
  return typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(s) && !s.includes('-wt-') && !s.includes('__wa');
}

// A folder ~/project/<name> with a tmux session <name> (one shell window there). Prints WA_WIN=<index>,
// or WA_ERR=exists when the folder or the session is already there: nothing that exists is touched.
// In a subshell: the control channel is one long-lived sh, which an exit here would end.
function newProjectScript(name) {
  if (!isProjectName(name)) throw new Error('project name has characters outside the safe set');
  return `(d="$HOME/project/${name}"\n` +
    `if [ -e "$d" ] || tmux has-session -t '=${name}' 2>/dev/null; then echo WA_ERR=exists; exit 1; fi\n` +
    `mkdir -p "$HOME/project" || exit 1\n` +
    `mkdir "$d" 2>/dev/null || { echo WA_ERR=exists; exit 1; }\n` + // made meanwhile by another client
    `tmux new-session -d -s '${name}' -n shell -c "$d" || { rmdir "$d"; exit 1; }\n` + // our own empty folder

    `tmux display -p -t '=${name}:' 'WA_WIN=#{window_index}')\n`;
}

// A folder name right under ~/project that 삭제… may take: no '/', no leading '-' or '.'.
function isFolderName(s) {
  return typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(s);
}

// 삭제…: moves the plain folder ~/project/<name> to ~/.wa-trash/<name>-<time> (mv back restores it), then ends
// its tmux session and the split cells' grouped sessions of it. A name with '.' has no session of its own (tmux
// would make it <a_b>, which may be another folder's), so no session is touched. Prints WA_TRASH=<path>, or
// WA_ERR=missing (not a folder, or a symlink), git (GIT_TEST), xdev (the trash is on another file system: mv
// would copy it all) or exists (that trash name is taken); nothing is touched then.
// In a subshell: the control channel is one long-lived sh, which an exit here would end.
function deleteProjectScript(name) {
  if (!isFolderName(name)) throw new Error('folder name has characters outside the safe set');
  let s = `(d="$HOME/project/${name}"\n` +
    'if [ -L "$d" ] || [ ! -d "$d" ]; then echo WA_ERR=missing; exit 1; fi\n' +
    `if ${GIT_TEST}; then echo WA_ERR=git; exit 1; fi\n` +
    'mkdir -p "$HOME/.wa-trash" || exit 1\n' +
    'a=$(stat -c %d "$d") && b=$(stat -c %d "$HOME/.wa-trash") && [ "$a" = "$b" ] || { echo WA_ERR=xdev; exit 1; }\n' +
    `t="$HOME/.wa-trash/${name}-$(date +%Y%m%d%H%M%S)"\n` +
    'if [ -e "$t" ] || [ -L "$t" ]; then echo WA_ERR=exists; exit 1; fi\n' +
    'mv -T "$d" "$t" || exit 1\n';
  if (/^[A-Za-z0-9_-]+$/.test(name)) { // a valid tmux session name (checkTarget)
    s += `tmux list-sessions -F '#{session_name}' 2>/dev/null | grep -E '^${name}__wa[0-9a-f]{8}$' | while read -r g; do tmux kill-session -t "=$g"; done\n` +
      `tmux has-session -t '=${name}' 2>/dev/null && tmux kill-session -t '=${name}'\n`;
  }
  return s + 'echo "WA_TRASH=$t")\n';
}

// 세션 종료…: ends a tmux session and the split cells' grouped sessions of it (<name>__wa…, which would be
// left showing it). Prints WA_OK, or WA_ERR=missing when there is no such session. In a subshell (control channel).
function killSessionScript(name) {
  checkTarget(name);
  return `(tmux has-session -t '=${name}' 2>/dev/null || { echo WA_ERR=missing; exit 1; }\n` +
    `tmux list-sessions -F '#{session_name}' 2>/dev/null | grep -E '^${name}__wa[0-9a-f]{8}$' | while read -r g; do tmux kill-session -t "=$g"; done\n` +
    `tmux kill-session -t '=${name}' || exit 1\n` +
    'echo WA_OK)\n';
}

// A window of the sidebar, by its tmux id ('@7': an index may have moved under renumber-windows), checked to
// still belong to `session` before anything is done to it. Prints WA_ERR=missing when it does not.
function windowGuard(session, id) {
  checkTarget(session);
  if (!/^@\d{1,9}$/.test(String(id))) throw new Error('window id must look like @7');
  return `[ "$(tmux display -p -t '${id}' '#{session_name}' 2>/dev/null)" = '${session}' ] || { echo WA_ERR=missing; exit 1; }\n`;
}

// 창 이름 변경…: any name (한글, spaces); it reaches tmux base64-decoded, never as shell text. tmux's automatic
// rename stops for that window, so the name stays.
function renameWindowScript(session, id, name) {
  const clean = String(name || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean || Array.from(clean).length > 40) throw new Error('창 이름은 1~40자로 씁니다');
  const b64 = Buffer.from(clean, 'utf8').toString('base64');
  return '(' + windowGuard(session, id) +
    `n=$(printf '%s' '${b64}' | base64 -d) && tmux rename-window -t '${id}' "$n" && tmux set-window-option -t '${id}' automatic-rename off >/dev/null 2>&1; ` +
    'echo WA_OK)\n';
}

// 창 닫기…: ends one window (what runs in it ends too).
function killWindowScript(session, id) {
  return '(' + windowGuard(session, id) + `tmux kill-window -t '${id}' || exit 1\necho WA_OK)\n`;
}

// 세션 이름 변경…: renames a tmux session. Its grouped sessions are ended first: their names carry the old one
// (realSession maps them back by it) and their cells reopen on the new name. Prints WA_OK, or WA_ERR=missing
// (no session `from`) / exists (a session `to` already). Both names must be valid tmux session names.
function renameSessionScript(from, to) {
  checkTarget(from);
  checkTarget(to);
  if (isGroup(to)) throw new Error('session name is reserved for split cells');
  return `(tmux has-session -t '=${from}' 2>/dev/null || { echo WA_ERR=missing; exit 1; }\n` +
    `tmux has-session -t '=${to}' 2>/dev/null && { echo WA_ERR=exists; exit 1; }\n` +
    `tmux list-sessions -F '#{session_name}' 2>/dev/null | grep -E '^${from}__wa[0-9a-f]{8}$' | while read -r g; do tmux kill-session -t "=$g"; done\n` +
    `tmux rename-session -t '=${from}' '${to}' || exit 1\n` +
    'echo WA_OK)\n';
}

// Agents started from the app (fixed commands; nothing from the user reaches the shell).
const AGENT_COMMANDS = {
  claude: 'claude --dangerously-skip-permissions',
  codex: 'codex --dangerously-bypass-approvals-and-sandbox',
  shell: null,
};

// An agent's config folder under the account's home (registry.js checks the same): ~/.claude and ~/.codex
// by default, another folder holds a second subscription account.
const DEFAULT_DIRS = { claude: '.claude', codex: '.codex' };
const DIR_ENV = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };
const isConfigDir = (s) => typeof s === 'string' && /^\.[A-Za-z0-9._-]{1,40}$/.test(s) && !/^\.+$/.test(s);

// 'CLAUDE_CONFIG_DIR="$HOME/.claude-2" ' for a folder other than the default, else ''. Never for the
// default: CLAUDE_CONFIG_DIR even set to ~/.claude moves ~/.claude.json into it.
function configEnv(kind, dir) {
  if (!(kind in DIR_ENV)) throw new Error('unknown agent');
  if (dir == null || dir === '' || dir === DEFAULT_DIRS[kind]) return '';
  if (!isConfigDir(dir)) throw new Error('config folder is not a folder name under the home');
  return `${DIR_ENV[kind]}="$HOME/${dir}" `;
}

// A new window in `dir` (the repo or a worktree) that types the agent command into its shell, so the
// window stays as a shell after the agent exits. configDir: the config folder of the account to start with
// (a second subscription), empty for the default. Prints WA_WIN=<index>. In a subshell: exit there must not
// end the control channel's shell.
// mainDir null: a tmux session with no project folder (one the user made, e.g. named after the account). The
// window opens in the session's own start folder, and a session that is gone is not made again (WA_ERR=gone).
function agentWindowScript(session, mainDir, dir, kind, configDir) {
  if (!(kind in AGENT_COMMANDS)) throw new Error('unknown agent');
  checkTarget(session);
  if (mainDir == null) { if (dir != null) throw new Error('a folder needs the project folder'); } else {
    for (const v of [mainDir, dir]) if (!isSafeName(v)) throw new Error('path has characters outside the safe set');
  }
  const cmd = AGENT_COMMANDS[kind] && configEnv(kind, configDir) + AGENT_COMMANDS[kind];
  const ensure = mainDir == null ? `{ echo WA_ERR=gone; exit 1; }` : `tmux new-session -d -s '${session}' -n shell -c '${mainDir}'`;
  let s = `(tmux has-session -t '=${session}' 2>/dev/null || ${ensure}\n` +
    `w=$(tmux new-window -d -P -F '#{window_index}' -t '=${session}:' -n '${kind}' -c '${mainDir == null ? '#{session_path}' : dir}') || exit 1\n` +
    `echo WA_WIN=$w\n`;
  if (cmd) s += `tmux send-keys -t "=${session}:$w" -l '${cmd}' && tmux send-keys -t "=${session}:$w" Enter\n`;
  return s + ')\n';
}

// The phone's AI 칸 추가: splits window session:window's active pane (side by side when it is wide, else one above the
// other) in that pane's folder and types the agent's fixed command into the new pane, so it stays a shell after the
// agent exits. A window of MAX_PANES panes or more gets no more (WA_ERR=full). Prints WA_PANE=%N, WA_ERR=gone or
// WA_ERR=small (tmux has no room). In a subshell. configDir as agentWindowScript.
const MAX_PANES = 8;
function agentPaneScript(session, window, kind, configDir) {
  if (!(kind in AGENT_COMMANDS)) throw new Error('unknown agent');
  const t = checkTarget(session, window);
  const cmd = AGENT_COMMANDS[kind] && configEnv(kind, configDir) + AGENT_COMMANDS[kind];
  let s = `(s=$(tmux display-message -p -t '${t}' '#{pane_id} #{pane_width} #{pane_height} #{window_panes}' 2>/dev/null) || { echo WA_ERR=gone; exit 0; }\n` +
    'set -- $s; a=$1; w=$2; h=$3; n=$4\n' +
    `case "$a" in %[0-9]*) ;; *) echo WA_ERR=gone; exit 0;; esac\n` +
    `[ "$n" -lt ${MAX_PANES} ] || { echo WA_ERR=full; exit 0; }\n` +
    'd=-v; [ $((w * 10)) -ge $((h * 25)) ] && d=-h\n' + // a cell is about twice as tall as wide: wide means w >= 2.5 h
    'p=$(tmux split-window $d -d -P -F \'#{pane_id}\' -t "$a" -c \'#{pane_current_path}\' 2>&1) || { echo "WA_ERR=small $p"; exit 0; }\n' +
    'case "$p" in %[0-9]*) ;; *) echo "WA_ERR=small $p"; exit 0;; esac\n' +
    'echo WA_PANE=$p\n';
  if (cmd) s += `tmux send-keys -t "$p" -l '${cmd}' && tmux send-keys -t "$p" Enter\n`;
  return s + ')\n';
}

// 사용량 card click on a window whose pane is a plain shell: types that agent's fixed command (with the
// account's config folder) into the window's active pane, only while that pane's shell sits at its prompt:
// not in copy mode, a shell by name, run by this account (not a root shell of sudo -i / su), and itself the
// terminal's foreground process group (no program, nested shell or su running in front of it). The pane is
// named once by its id (%N) and every send-keys goes to that id, so a pane switch meanwhile cannot redirect
// the keys. A half-typed line at the prompt is cleared first (C-e C-u). Prints WA_OK, or WA_ERR=busy
// <command> / WA_ERR=user / WA_ERR=gone. In a subshell.
const SHELLS = ['bash', 'zsh', 'sh', 'dash', 'fish', 'ksh', 'tcsh', 'csh', '-bash', '-zsh', '-sh'];
function runHereScript(session, window, kind, configDir) {
  if (!AGENT_COMMANDS[kind]) throw new Error('unknown agent');
  const t = checkTarget(session, window);
  const cmd = configEnv(kind, configDir) + AGENT_COMMANDS[kind];
  return `(s=$(tmux display-message -p -t '${t}' '#{pane_id} #{pane_pid} #{pane_in_mode} #{pane_current_command}' 2>/dev/null) || { echo WA_ERR=gone; exit 0; }\n` +
    'set -- $s; p=$1; pid=$2; mode=$3; c=$4\n' +
    `case "$p" in %[0-9]*) ;; *) echo WA_ERR=gone; exit 0;; esac\n` +
    `[ "$mode" = 0 ] || { echo "WA_ERR=busy copy-mode"; exit 0; }\n` +
    `case "$c" in ${SHELLS.map((x) => `'${x}'`).join('|')}) ;; *) echo "WA_ERR=busy $c"; exit 0;; esac\n` +
    'u=$(ps -o uid= -p "$pid" 2>/dev/null | tr -d " "); [ "$u" = "$(id -u)" ] || { echo WA_ERR=user; exit 0; }\n' +
    'pg=$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d " "); tp=$(ps -o tpgid= -p "$pid" 2>/dev/null | tr -d " ")\n' +
    '[ -n "$pg" ] && [ "$pg" = "$tp" ] || { echo "WA_ERR=busy $(ps -o comm= -p "$tp" 2>/dev/null || echo ?)"; exit 0; }\n' +
    `tmux send-keys -t "$p" C-e C-u && tmux send-keys -t "$p" -l '${cmd}' && tmux send-keys -t "$p" Enter && echo WA_OK)\n`;
}

// notify.log line (server/toast-log.py): "Claude · name (#4s%12 base)<TAB>body" -> { app, session, window, event, pane, body }.
// pane: the tmux pane id the hook ran in (newer hooks), else null.
// window is null for lines from an older hook without the index. event: 'stop' (#4s, the turn ended),
// 'prompt' (#4n, a question or permission prompt), 'handoff' (#4h, a Claude turn that went on in Codex: server/codex_fallback.py)
// or null (a hook without the kind: never auto-compacted).
function parseNotifyLine(line) {
  const tab = line.indexOf('\t');
  if (tab < 0) return null;
  const title = line.slice(0, tab);
  const body = line.slice(tab + 1).replace(/\r$/, '');
  const m = /^(Claude|Codex) · ([^ ]+)(?: \(#(\d+)(?:([snh])(%\d+)?)?)?/.exec(title);
  if (!m) return null;
  const event = { s: 'stop', n: 'prompt', h: 'handoff' }[m[4]] || null;
  return { app: m[1], session: realSession(m[2]), window: m[3] ? Number(m[3]) : null, event, pane: m[5] || null, body };
}

// Same classes as Get-WaProbeError: 'hostkey', 'nokey', 'unreachable' or null, and 'expired': the account's
// password must be changed first (a new account, an admin reset), which a key login without a terminal cannot.
function classifySshError(stderr) {
  const e = String(stderr || '');
  if (/Password change required but no TTY available|Your password has expired|You are required to change your password immediately/i.test(e)) return 'expired';
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(e)) return 'hostkey';
  if (/Permission denied/i.test(e)) return 'nokey';
  if (/Could not resolve|Connection refused|timed out|No route to host|Network is unreachable/i.test(e)) return 'unreachable';
  return null;
}

// btop on the server: the configured path when it is there, else btop on PATH (apt and dnf put it in
// /usr/bin), else the snap one (/snap/bin is not on a non-interactive ssh's PATH).
function btopCommand(configured) {
  const own = configured && isSafeName(configured) ? `[ -x '${configured}' ] && exec '${configured}'; ` : '';
  return `${own}command -v btop >/dev/null 2>&1 && exec btop || exec /snap/bin/btop`;
}

// The grouped-session suffix of client id `id` (see groupName).
const groupSuffix = (id) => `__wa${String(id).slice(0, 8)}`;

module.exports = {
  groupSuffix,
  sshConfigPath,
  renameWindowScript, killWindowScript,
  isSafeName, isSafeHost, sshArgs, isLocal, hostLabel, userOf, accountOf, launch, probeScript, parseProbe, projectsScript, parseProjects, parseProjectRoot, buildTree,
  checkTarget, attachCommand, findClientScript, switchCommand, paneInfoCommand, paneLayoutCommand, parsePaneLayout, scrollPaneCommand, movePaneDividerCommand, splitPaneScript, selectPaneLayoutCommand, clearInputCommand, replaceInputCommand, CLEAR_MAX, killPaneCommand, endPaneScript, selectPaneCommand, paneName, paneNameCommand, decodePaneName, isGroup, realSession, groupName, attachGroupCommand, groupSwitchScript, groupCleanupScript, selectWindowCommand, newWindowScript, agentWindowScript, agentPaneScript, MAX_PANES, runHereScript, AGENT_COMMANDS,
  DEFAULT_DIRS, isConfigDir, configEnv, SHELLS,
  isProjectName, newProjectScript, isFolderName, deleteProjectScript, killSessionScript, renameSessionScript,
  parseNotifyLine, classifySshError, btopCommand,
};
