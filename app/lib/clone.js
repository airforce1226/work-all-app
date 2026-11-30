// GitLab에서 가져오기: lists the GitLab projects the connected token can reach and clones one into
// ~/project/<path> of the work-server account, with a tmux session of the same name (as 프로젝트 추가 makes).
// The token reaches the server only inside the script sent on the ssh command's stdin (a quoted here-document):
// never on a command line, in a URL kept in .git/config, or in a log.
'use strict';

const remote = require('./remote');

// A clone of a big repository takes minutes; it runs on an ssh exec of its own, not the shared control channel.
const TIMEOUT_MS = 20 * 60 * 1000;
const PER_PAGE = 20;

// A personal access token as GitLab issues it. No quote, space or newline: it goes into a here-document,
// which only a line equal to its delimiter could end.
const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{8,512}$/;
// A GitLab user name for the askpass answer and the stored credential (GitLab allows these characters).
const USER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
// host[:port] of the clone URL.
const HOST_RE = /^[A-Za-z0-9.-]+(:\d{1,5})?$/;
// The path of http_url_to_repo: namespaces and project paths take letters, digits, '_', '-' and '.'.
const REPO_PATH_RE = /^(\/[A-Za-z0-9_.-]+)+\.git$/;

// One page of GET /projects: the projects this token's user is a member of, the latest activity first.
// -> { rows: [{ id, path, path_with_namespace, description, last_activity_at, http_url_to_repo }], next }
// (next: the following page number, or null).
async function listProjects(api, search, page = 1) {
  const q = { membership: true, simple: true, order_by: 'last_activity_at', sort: 'desc', per_page: PER_PAGE, page };
  const s = String(search || '').trim().slice(0, 100);
  if (s) Object.assign(q, { search: s, search_namespaces: true });
  const { body, headers } = await api.request('GET', '/projects', q);
  const rows = (Array.isArray(body) ? body : []).map((p) => ({
    id: p.id, path: p.path, path_with_namespace: p.path_with_namespace, description: p.description || '',
    last_activity_at: p.last_activity_at || null, http_url_to_repo: p.http_url_to_repo || '',
  }));
  const next = headers && headers.get('X-Next-Page');
  return { rows, next: next ? Number(next) : null };
}

// host/path of a remote URL (https, ssh:// or scp-like git@host:path), lower-case host without port or user,
// without .git: the same repository reached either way compares equal. '' when it is not a URL.
function repoKey(url) {
  const s = String(url || '').trim();
  let m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(s);
  if (!m) m = /^(?:[^@/:]+@)?([^/:]+):(?!\/)(.+)$/.exec(s);
  if (!m) return '';
  return `${m[1].toLowerCase()}/${m[2].replace(/\/+$/, '').replace(/\.git$/, '')}`;
}

// The list rows with what is already on the server: present = the folder under ~/project that has this name
// or a clone of this repository (null when none). blocked: why it cannot be taken (its path is no project name).
// dirs: Hub's parseProjects rows ({ dir, main, origin }).
function markPresent(rows, dirs) {
  const base = (p) => String(p).replace(/\/+$/, '').split('/').pop();
  const names = new Set((dirs || []).map((d) => base(d.dir)));
  const byRepo = new Map();
  for (const d of dirs || []) {
    const k = repoKey(d.origin);
    if (k && !byRepo.has(k)) byRepo.set(k, base(d.main));
  }
  return rows.map((p) => {
    const present = names.has(p.path) ? p.path : byRepo.get(repoKey(p.http_url_to_repo)) || null;
    const blocked = present || remote.isProjectName(p.path) ? null : 'name';
    return { ...p, present, blocked };
  });
}

// The folder (and tmux session) name of a project: its GitLab path, under the 프로젝트 추가 rule.
function targetName(project) {
  const name = project && project.path;
  if (!remote.isProjectName(name)) {
    throw new Error(`${name || '이름 없는 프로젝트'}: 폴더 이름으로 쓸 수 없는 경로라 가져오지 않습니다(영문·숫자·_·-, 64자 이내, -wt- 제외).`);
  }
  return name;
}

// The project's http_url_to_repo when it is a plain HTTPS URL on the connected GitLab's host: no user or
// password in it (it is kept in .git/config), nothing outside the safe set (it goes into the script quoted).
// -> { url, host }
function cloneUrl(project, gitlabUrl) {
  let u;
  let g;
  try { u = new URL(String(project && project.http_url_to_repo)); g = new URL(String(gitlabUrl)); } catch { u = null; }
  if (!u || u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || !HOST_RE.test(u.host) ||
      !REPO_PATH_RE.test(u.pathname) || u.host !== g.host) {
    throw new Error('GitLab이 알려 준 저장소 주소가 연결한 GitLab의 HTTPS 주소가 아니어서 가져오지 않습니다.');
  }
  return { url: `https://${u.host}${u.pathname}`, host: u.host };
}

// git clone gives up on the server first (GIT_TIMEOUT_S, under TIMEOUT_MS), so its answer still reaches the app.
const GIT_TIMEOUT_S = 18 * 60;
// Here-document delimiters end in '@', which TOKEN_RE never takes: no token line can end the document.
const TOKEN_END = 'WA_TOKEN_END@';

// The clone, run by sh from stdin on the work server. Prints once at the end (from the temp folder) WA_STORED=0|1
// and WA_WIN=<index> (WA_WARN=tmux instead when the tmux session could not be made), or WA_ERR=<why> (exists: the
// folder is there; session: a tmux session of that name is; nogit; timeout; clone, after WA_GIT= lines with the
// end of git's own message). Always exits 0 so the markers reach the caller.
// SIGPIPE and SIGHUP are ignored: an ssh that drops or times out must not skip the cleanup on exit.
// The token goes into a file of a private temp folder (mktemp -d, 0700; removed on exit), read by a GIT_ASKPASS
// helper there; the account's own credential helpers are left out of this clone (credential.helper=).
// It is kept in ~/.git-credentials (credential.helper store) only as the last step, after a good clone and while
// the app still hears the answer, and only when no helper applies to the host (system, global or URL-scoped
// config) and no credentials file names it: a credential that works is never replaced or doubled, and the
// approve runs with the store helper alone, so no other helper is handed the token.
function cloneScript({ name, url, host, user, token }) {
  if (!remote.isProjectName(name)) throw new Error('project name has characters outside the safe set');
  if (!HOST_RE.test(host) || !REPO_PATH_RE.test(new URL(url).pathname) || url !== `https://${host}${new URL(url).pathname}`) {
    throw new Error('clone URL is not a plain HTTPS URL');
  }
  if (typeof user !== 'string' || !USER_RE.test(user)) throw new Error('GitLab user name has characters outside the safe set');
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new Error('GitLab 토큰 형식이 올바르지 않습니다.');
  return 'umask 077\n' +
    "trap '' PIPE HUP\n" +
    'command -v git >/dev/null 2>&1 || { echo WA_ERR=nogit; exit 0; }\n' +
    `d="$HOME/project/${name}"\n` +
    'if [ -e "$d" ] || [ -L "$d" ]; then echo WA_ERR=exists; exit 0; fi\n' +
    `if tmux has-session -t '=${name}' 2>/dev/null; then echo WA_ERR=session; exit 0; fi\n` +
    'w=$(mktemp -d "${TMPDIR:-/tmp}/wa-clone.XXXXXXXX") || exit 1\n' +
    "trap 'cat \"$w/out\" 2>/dev/null; rm -rf \"$w\"' EXIT\n" +
    "trap 'exit 1' INT TERM\n" +
    'say() { echo "$1" >> "$w/out"; }\n' +
    `cat > "$w/token" <<'${TOKEN_END}'\n` +
    `${token}\n` +
    `${TOKEN_END}\n` +
    "cat > \"$w/askpass\" <<'WA_ASKPASS_END@'\n" +
    '#!/bin/sh\n' +
    `case "$1" in [Uu]sername*) echo '${user}' ;; *) cat "\${0%/*}/token" ;; esac\n` +
    'WA_ASKPASS_END@\n' +
    'chmod 700 "$w/askpass" || exit 1\n' +
    // Whether this account already has a way to sign in to the host: then nothing is stored.
    'store=1\n' +
    `[ -n "$(git config --get-urlmatch credential.helper 'https://${host}/' 2>/dev/null)" ] && store=0\n` +
    'for f in "$HOME/.git-credentials" "${XDG_CONFIG_HOME:-$HOME/.config}/git/credentials"; do\n' +
    '  [ -f "$f" ] || continue\n' +
    `  while IFS= read -r l || [ -n "$l" ]; do case "$l" in *@${host}|*@${host}/*) store=0 ;; esac; done < "$f"\n` +
    'done\n' +
    'mkdir -p "$HOME/project" || exit 1\n' +
    'mkdir "$d" 2>/dev/null || { say WA_ERR=exists; exit 0; }\n' + // made meanwhile by another client
    `t=; command -v timeout >/dev/null 2>&1 && t="timeout ${GIT_TIMEOUT_S}"\n` +
    'GIT_ASKPASS="$w/askpass" GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never ' +
    `$t git -c credential.helper= clone -q -- '${url}' "$d" 2>"$w/err" </dev/null\n` +
    'rc=$?\n' +
    'if [ "$rc" != 0 ]; then\n' +
    '  rm -rf "$d"\n' + // ours, made empty just above (a clone that timeout stopped leaves a part in it)
    "  tail -n 5 \"$w/err\" | tr -d '\\r' | sed 's/^/WA_GIT=/' >> \"$w/out\"\n" +
    '  if [ "$rc" = 124 ]; then say WA_ERR=timeout; else say WA_ERR=clone; fi\n' +
    '  exit 0\n' +
    'fi\n' +
    `if tmux new-session -d -s '${name}' -n shell -c "$d"; then tmux display -p -t '=${name}:' 'WA_WIN=#{window_index}' >> "$w/out"; else say WA_WARN=tmux; fi\n` +
    // The app is gone (ssh dropped or timed out: the write fails): nothing is stored behind its back.
    'echo WA_ALIVE 2>/dev/null || store=0\n' +
    'if [ "$store" = 1 ]; then\n' +
    '  git config --global credential.helper store &&\n' +
    `  { printf 'protocol=https\\nhost=%s\\nusername=%s\\npassword=' '${host}' '${user}'; cat "$w/token"; echo; } |\n` +
    '    git -c credential.helper= -c credential.helper=store credential approve &&\n' +
    '  chmod 600 "$HOME/.git-credentials" || store=0\n' +
    'fi\n' +
    'say "WA_STORED=$store"\n' +
    'exit 0\n';
}

// What GitLab answers a token it does not take, in git's message.
const AUTH_RE = /HTTP Basic: Access denied|Authentication failed|\b40[13]\b/;

// cloneScript's output -> { window, stored, warning }, or throws what went wrong in Korean. window is null and
// warning says why when the clone is there but its tmux session is not.
function parseClone(out, name) {
  const text = String(out);
  const err = /^WA_ERR=(\w+)$/m.exec(text);
  if (err) {
    const why = {
      exists: `~/project/${name} 폴더가 이미 있어 가져오지 않았습니다.`,
      session: `같은 이름의 작업 공간 ${name}이(가) 이미 있어 가져오지 않았습니다.`,
      nogit: '작업 서버에 git이 없습니다.',
      timeout: `${GIT_TIMEOUT_S / 60}분 안에 끝나지 않아 git clone을 멈췄습니다.`,
    }[err[1]];
    if (why) throw new Error(why);
    const git = [...text.matchAll(/^WA_GIT=(.*)$/gm)].map((m) => m[1].trim()).filter(Boolean);
    const hint = AUTH_RE.test(git.join('\n')) ? '\nGitLab이 토큰을 받지 않았습니다. 토큰이 만료되지 않았는지, read_repository(또는 api) 권한이 있는지 확인하세요.' : '';
    throw new Error(`git clone이 실패했습니다${git.length ? `: ${git.join(' / ')}` : '.'}${hint}`);
  }
  const stored = /^WA_STORED=1$/m.test(text);
  if (!/^WA_STORED=[01]$/m.test(text)) throw new Error('가져오기 결과를 읽지 못했습니다.');
  if (/^WA_WARN=tmux$/m.test(text)) return { window: null, stored, warning: `서버의 내 프로젝트 폴더(~/project/${name})에 받았지만 창을 열지 못했습니다. 프로젝트 줄의 +로 창을 여세요.` };
  const win = /^WA_WIN=(\d+)$/m.exec(text);
  if (!win) throw new Error('가져오기 결과를 읽지 못했습니다.');
  return { window: Number(win[1]), stored, warning: null };
}

module.exports = { TIMEOUT_MS, PER_PAGE, listProjects, repoKey, markPresent, targetName, cloneUrl, cloneScript, parseClone };
