// 비서, step 1 (the eyes): what the user's git checkouts under ~/project leave undone, read on the work server as the
// user over an ssh of its own (a slow read must not hold up the shared control channel); read only, nothing is changed and nothing is asked of an agent yet. Every checkout
// right under ~/project and every linked worktree of a repo there (git worktree list) is read with one
// `git status --porcelain=v2 --branch` and one `git log` of the commits no remote has. Nothing is fetched: what the
// remote side says (a deleted branch, commits behind) is as of the user's last fetch.
// The read is also kept in ~/.work-all/assistant/snapshot.json (0600), for the later steps that run on the server.
// The app reads every INTERVAL_MS (main.js); findings() turns a read into the 비서 panel's items.
'use strict';

const INTERVAL_MS = 5 * 60 * 1000;
const HOUR = 3600 * 1000;
const UNPUSHED_AFTER_MS = 12 * HOUR; // commits no remote has, the oldest of them this old
const DIRTY_AFTER_MS = 24 * HOUR; // changes not committed, none of them touched for this long

const PY = String.raw`
import json, os, subprocess, sys, time

ROOT = os.path.expanduser('~/project')
OUT = os.path.expanduser('~/.work-all/assistant')
GIT_TIMEOUT = 5
DEADLINE = time.time() + 30
MAX_CHECKOUTS = 120
MAX_PATHS = 300
MAX_LOG = 200
ENV = dict(os.environ, GIT_OPTIONAL_LOCKS='0', LC_ALL='C', GIT_TERMINAL_PROMPT='0')


def git(d, *args):
    # stdin from /dev/null: the control channel's shell is this script's caller, a child must not read from it.
    try:
        r = subprocess.run(['git', '-C', d] + list(args), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=GIT_TIMEOUT, env=ENV)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return r.stdout.decode('utf-8', 'replace') if r.returncode == 0 else None


def real(p):
    return os.path.realpath(p)


def worktrees(main):
    # -> [(path, prunable)] of the linked worktrees of repo main (the first entry, main itself, left out).
    out = git(main, 'worktree', 'list', '--porcelain')
    if out is None:
        return []
    found, cur = [], None
    for line in out.split('\n'):
        if line.startswith('worktree '):
            cur = {'path': line[9:], 'prunable': False, 'bare': False}
            found.append(cur)
        elif cur is not None and line.startswith('prunable'):
            cur['prunable'] = True
        elif cur is not None and line == 'bare':
            cur['bare'] = True
    return [(w['path'], w['prunable']) for w in found[1:] if not w['bare']]


def checkouts():
    # -> ([{dir, repo, main, prunable}], cut): checkouts right under ~/project, then the linked worktrees of each repo
    # there; cut when some were left out (too many, or out of time).
    seen, out, cut = set(), [], [False]

    def add(d, repo, main, prunable=False):
        if d in seen:
            return
        if len(out) >= MAX_CHECKOUTS:
            cut[0] = True
            return
        seen.add(d)
        out.append({'dir': d, 'repo': repo, 'main': main, 'prunable': prunable})

    try:
        names = sorted(os.listdir(ROOT))
    except OSError:
        return out, False
    mains = []
    for n in names:
        d = real(os.path.join(ROOT, n))
        g = os.path.join(d, '.git')
        if os.path.isdir(g):
            add(d, d, True)
            mains.append(d)
        elif os.path.isfile(g):
            add(d, None, False)
    for m in mains:
        if time.time() > DEADLINE:
            cut[0] = True
            break
        for p, prunable in worktrees(m):
            d = p if prunable else real(p)
            if d in seen:
                for c in out:
                    if c['dir'] == d:
                        c['repo'] = m
            else:
                add(d, m, False, prunable)
    return out, cut[0]


def status(d):
    # -> {branch, upstream, gone, ahead, behind, dirty, dirtyAt, untracked} from one porcelain v2 status, or None.
    # dirty counts tracked changes only, dirtyAt is the newest of their files: an untracked folder's own time does not
    # move when a file deeper in it changes, and untracked tool folders (.omc/, caches) are not work left undone.
    out = git(d, 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal')
    if out is None:
        return None
    r = {'branch': None, 'upstream': None, 'gone': False, 'ahead': 0, 'behind': 0, 'dirty': 0, 'dirtyAt': None, 'untracked': 0}
    has_ab = False
    paths = []
    parts = out.split('\0')
    i = 0
    while i < len(parts):
        e = parts[i]
        i += 1
        if e.startswith('# branch.head '):
            h = e[14:]
            r['branch'] = None if h == '(detached)' else h
        elif e.startswith('# branch.upstream '):
            r['upstream'] = e[18:]
        elif e.startswith('# branch.ab '):
            has_ab = True
            a, b = e[12:].split(' ')
            r['ahead'], r['behind'] = int(a), -int(b)
        elif e[:2] == '? ':
            r['untracked'] += 1
        elif e[:2] in ('1 ', '2 ', 'u '):
            r['dirty'] += 1
            cut = {'1': 8, '2': 9, 'u': 10}[e[0]]
            if len(paths) < MAX_PATHS:
                paths.append(e.split(' ', cut)[cut])
            if e[0] == '2':
                i += 1  # a rename's original path follows as its own entry
    # An upstream without "branch.ab": the branch it follows is gone from the remote (deleted after its merge).
    r['gone'] = bool(r['upstream']) and not has_ab
    newest = None
    for p in paths:
        try:
            t = os.lstat(os.path.join(d, p)).st_mtime
        except OSError:
            continue
        newest = t if newest is None or t > newest else newest
    r['dirtyAt'] = int(newest * 1000) if newest is not None else None
    return r


def unpushed(d):
    # -> (count, oldest ms, newest ms) of the commits of HEAD no remote branch has; (0, None, None) without remotes.
    if not (git(d, 'remote') or '').strip():
        return 0, None, None
    out = git(d, 'log', '-n', str(MAX_LOG), '--format=%ct', 'HEAD', '--not', '--remotes')
    if out is None:
        return 0, None, None
    ts = [int(x) * 1000 for x in out.split() if x.isdigit()]
    if not ts:
        return 0, None, None
    return len(ts), min(ts), max(ts)


def main():
    snap = {'at': int(time.time() * 1000), 'root': real(ROOT), 'partial': False, 'checkouts': []}
    found, cut = checkouts()
    snap['partial'] = cut
    for c in found:
        if time.time() > DEADLINE:
            snap['partial'] = True
            break
        if c['prunable']:
            snap['checkouts'].append(c)
            continue
        s = status(c['dir'])
        if s is None:
            c['error'] = True
            snap['checkouts'].append(c)
            continue
        c.update(s)
        c['unpushed'], c['unpushedOldest'], c['unpushedNewest'] = unpushed(c['dir'])
        snap['checkouts'].append(c)
    snap['actions'] = recent_actions()
    return snap


def recent_actions(n=15):
    # The last n requests to the hands (lib/assistact.js writes them), oldest first; only the file's tail is read.
    try:
        with open(os.path.join(OUT, 'actions.jsonl'), 'rb') as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - 65536))
            lines = f.read().decode('utf-8', 'replace').split('\n')
    except OSError:
        return []
    if size > 65536:
        lines = lines[1:]  # cut mid-line
    out = []
    for line in lines:
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if isinstance(e, dict):
            out.append(e)
    return out[-n:]


def keep(snap):
    try:
        os.makedirs(OUT, mode=0o700, exist_ok=True)
        tmp = os.path.join(OUT, '.snapshot.json.%d' % os.getpid())
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w') as f:
            json.dump(snap, f, ensure_ascii=True)
        os.replace(tmp, os.path.join(OUT, 'snapshot.json'))
    except Exception:
        pass


if __name__ == '__main__':
    s = main()
    keep(s)
    print('WA_ASSIST ' + json.dumps(s, ensure_ascii=True))
`;

// The scan. Prints one WA_ASSIST <json> line; exits 0.
function script() {
  return `(command -v python3 >/dev/null 2>&1 || { echo 'WA_ASSIST {"error":"nopython"}'; exit 0; }\n` +
    `command -v git >/dev/null 2>&1 || { echo 'WA_ASSIST {"error":"nogit"}'; exit 0; }\n` +
    `python3 - <<'WA_PY'\n${PY}\nWA_PY\nexit 0)\n`;
}

const ERRORS = { nopython: '작업 서버에 python3가 없습니다', nogit: '작업 서버에 git이 없습니다' };

// -> { at, root, partial, checkouts: [{ dir, repo, main, prunable, error?, branch, upstream, gone, ahead, behind,
// dirty, dirtyAt, untracked, unpushed, unpushedOldest, unpushedNewest }] }
function parse(out) {
  const m = /^WA_ASSIST (\{.*\})\s*$/m.exec(String(out));
  if (!m) throw new Error('서버의 답을 알아보지 못했습니다: ' + String(out).trim().split('\n').pop());
  const r = JSON.parse(m[1]);
  if (r.error) throw new Error(ERRORS[r.error] || r.error);
  if (!Array.isArray(r.checkouts)) throw new Error('서버의 답을 알아보지 못했습니다');
  return r;
}

// '3일', '5시간', '40분' (at least 1분).
function age(ms) {
  const m = Math.max(1, Math.floor(ms / 60000));
  if (m >= 1440) return `${Math.floor(m / 1440)}일`;
  if (m >= 60) return `${Math.floor(m / 60)}시간`;
  return `${m}분`;
}

const base = (p) => String(p || '').replace(/\/+$/, '').split('/').pop();

// The panel's items from a scan: [{ key, kind, level ('warn' | 'info'), dir, repo, main, branch, title, more }],
// warnings first. key is stable while the same thing stays undone (main.js announces a key once).
function findings(snap, now = Date.now()) {
  const out = [];
  for (const c of (snap && snap.checkouts) || []) {
    const at = { dir: c.dir, repo: c.repo || null, main: !!c.main, branch: c.branch || null };
    const add = (kind, level, title, more) => out.push({ key: `${kind}:${c.dir}`, kind, level, ...at, title, more });
    if (c.prunable) {
      add('missing', 'info', '지워진 작업 폴더의 기록이 남아 있습니다',
        `폴더 ${base(c.dir)}는 없는데 저장소에는 남아 있습니다.\n그 저장소에서 git worktree prune으로 정리합니다.`);
      continue;
    }
    if (c.error) { add('unreadable', 'info', '상태를 읽지 못했습니다', '권한이 없거나 git이 오래 걸렸습니다.'); continue; }
    const undone = [c.dirty ? `커밋하지 않은 변경 ${c.dirty}개` : '', c.unpushed ? `push하지 않은 커밋 ${c.unpushed}개` : ''].filter(Boolean).join(', ');
    if (c.gone && !c.main) {
      add('merged', 'warn', '머지된 브랜치의 작업 폴더가 남아 있습니다',
        `${c.branch || '이 브랜치'}의 원격 브랜치가 지워졌습니다. 머지가 끝났으면 작업 폴더와 브랜치를 정리하세요.`
        + (undone ? `\n${undone}가 있으니 먼저 확인하세요.` : ''));
    } else if (c.gone) {
      add('merged-main', 'warn', '기본 폴더가 머지된 브랜치에 머물러 있습니다',
        `${c.branch || '이 브랜치'}의 원격 브랜치가 지워졌습니다. 기본 브랜치로 돌아가 최신으로 받아 두세요.`
        + (undone ? `\n${undone}가 있으니 먼저 확인하세요.` : ''));
    }
    // A gone branch's commits are on no remote either (a squash merge): 'merged' already says so.
    if (c.unpushed && !c.gone && c.unpushedOldest && now - c.unpushedOldest >= UNPUSHED_AFTER_MS) {
      add('unpushed', 'warn', `push하지 않은 커밋 ${c.unpushed}개`,
        `가장 오래된 커밋이 ${age(now - c.unpushedOldest)} 전입니다. 원격 어느 브랜치에도 없습니다.\n`
        + '같은 내용이 이미 다른 브랜치로 머지됐다면 작업 폴더를 정리하세요.');
    }
    if (c.dirty && c.dirtyAt && now - c.dirtyAt >= DIRTY_AFTER_MS) {
      add('dirty', 'warn', `커밋하지 않은 변경 ${c.dirty}개가 ${age(now - c.dirtyAt)}째 그대로입니다`,
        '이어서 할 작업인지, 버려도 되는 변경인지 확인하세요.');
    }
    // Behind only counts for a branch following its own remote branch (dev on origin/dev): a feature branch made
    // from origin/dev follows it too, and dev moving on is not something left undone there.
    if (c.behind && !c.gone && c.branch && /^[^/]+\//.test(c.upstream || '') && c.upstream.replace(/^[^/]+\//, '') === c.branch) {
      add('behind', 'info', `원격보다 커밋 ${c.behind}개 뒤처져 있습니다`, '마지막으로 원격을 받아 온(fetch) 때 기준입니다.');
    }
  }
  return out.sort((a, b) => (a.level === b.level ? 0 : a.level === 'warn' ? -1 : 1));
}

module.exports = { PY, INTERVAL_MS, UNPUSHED_AFTER_MS, DIRTY_AFTER_MS, script, parse, age, findings };
