// 비서 step 1: lib/assistant.js (the server scan, run with python3 against git repos in a fake home, and its findings)
// and renderer/assistant.js (waiting agents and the page's groups).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const rmTree = require('./rmtree');
const A = require('../lib/assistant');
const R = require('../renderer/assistant');

const HOUR = 3600 * 1000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-assist-'));
test.after(() => rmTree(tmp));
const home = path.join(tmp, 'home');
const project = path.join(home, 'project');
fs.mkdirSync(project, { recursive: true });

const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(tmp, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[init]\n\tdefaultBranch = dev\n');
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const commit = (dir, file, text, when) => {
  fs.writeFileSync(path.join(dir, file), text);
  git(dir, 'add', file);
  execFileSync('git', ['-C', dir, 'commit', '-qm', file], { env: { ...env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } });
};
const scan = () => A.parse(execFileSync('sh', ['-c', A.script()], { env, encoding: 'utf8', cwd: tmp }));
const byDir = (snap, dir) => snap.checkouts.find((c) => c.dir === fs.realpathSync(dir));

// origin (bare) <- alpha (dev, pushed) with worktrees: wt-merged (its remote branch deleted), wt-local (never pushed),
// and a worktree whose folder was removed; beta: a plain folder; gamma: a repo without a remote.
const origin = path.join(tmp, 'origin.git');
const alpha = path.join(project, 'alpha');
execFileSync('git', ['init', '-q', '--bare', origin], { env });
execFileSync('git', ['init', '-q', alpha], { env });
commit(alpha, 'a.txt', 'a', '2026-01-01T00:00:00Z');
git(alpha, 'remote', 'add', 'origin', origin);
git(alpha, 'push', '-q', '-u', 'origin', 'dev');
const wtMerged = path.join(project, 'alpha-wt-1');
git(alpha, 'worktree', 'add', '-q', '-b', 'feature/1-done', wtMerged, 'dev');
commit(wtMerged, 'b.txt', 'b', '2026-01-02T00:00:00Z');
git(wtMerged, 'push', '-q', '-u', 'origin', 'feature/1-done');
git(alpha, 'push', '-q', 'origin', '--delete', 'feature/1-done');
git(alpha, 'fetch', '-q', '--prune', 'origin');
const wtLocal = path.join(project, 'alpha-wt-2');
git(alpha, 'worktree', 'add', '-q', '-b', 'feature/2-local', wtLocal, 'origin/dev');
commit(wtLocal, 'c.txt', 'c', '2026-01-03T00:00:00Z');
commit(wtLocal, 'd.txt', 'd', '2026-01-04T00:00:00Z');
fs.writeFileSync(path.join(wtLocal, 'c.txt'), 'changed');
fs.utimesSync(path.join(wtLocal, 'c.txt'), new Date('2026-01-05T00:00:00Z'), new Date('2026-01-05T00:00:00Z'));
// Untracked: a new file, and a tool folder whose own time is old while a file in it just changed. Neither is a change.
fs.writeFileSync(path.join(wtLocal, 'new file.txt'), 'x');
fs.mkdirSync(path.join(wtLocal, '.omc', 'state'), { recursive: true });
fs.writeFileSync(path.join(wtLocal, '.omc', 'state', 'x.json'), '{}');
fs.utimesSync(path.join(wtLocal, '.omc'), new Date('2025-01-01T00:00:00Z'), new Date('2025-01-01T00:00:00Z'));
const wtGone = path.join(tmp, 'elsewhere-wt');
git(alpha, 'worktree', 'add', '-q', '-b', 'feature/3-gone', wtGone, 'dev');
fs.rmSync(wtGone, { recursive: true, force: true });
fs.mkdirSync(path.join(project, 'beta'));
const gamma = path.join(project, 'gamma');
execFileSync('git', ['init', '-q', gamma], { env });
commit(gamma, 'g.txt', 'g', '2026-01-01T00:00:00Z');

test('scan: every checkout under ~/project and the linked worktrees, read without changing them', () => {
  const before = git(wtLocal, 'status', '--porcelain');
  const snap = scan();
  assert.strictEqual(snap.partial, false);
  assert.strictEqual(snap.root, fs.realpathSync(project));
  const dirs = snap.checkouts.map((c) => path.basename(c.dir)).sort();
  assert.deepStrictEqual(dirs, ['alpha', 'alpha-wt-1', 'alpha-wt-2', 'elsewhere-wt', 'gamma']);
  const a = byDir(snap, alpha);
  assert.deepStrictEqual([a.main, a.branch, a.upstream, a.gone, a.ahead, a.behind, a.dirty, a.unpushed], [true, 'dev', 'origin/dev', false, 0, 0, 0, 0]);
  const m = byDir(snap, wtMerged);
  assert.deepStrictEqual([m.main, m.repo, m.branch, m.upstream, m.gone], [false, fs.realpathSync(alpha), 'feature/1-done', 'origin/feature/1-done', true]);
  assert.strictEqual(m.unpushed, 1, 'its commit is on no remote branch any more');
  const l = byDir(snap, wtLocal);
  assert.deepStrictEqual([l.branch, l.upstream, l.gone, l.ahead, l.dirty, l.untracked, l.unpushed], ['feature/2-local', 'origin/dev', false, 2, 1, 2, 2]);
  assert.strictEqual(l.unpushedOldest, Date.parse('2026-01-03T00:00:00Z'));
  assert.strictEqual(l.unpushedNewest, Date.parse('2026-01-04T00:00:00Z'));
  assert.strictEqual(l.dirtyAt, Date.parse('2026-01-05T00:00:00Z'));
  const g = snap.checkouts.find((c) => path.basename(c.dir) === 'elsewhere-wt');
  assert.deepStrictEqual([g.prunable, g.repo], [true, fs.realpathSync(alpha)]);
  const c = byDir(snap, gamma);
  assert.deepStrictEqual([c.upstream, c.unpushed], [null, 0], 'no remote: nothing counts as unpushed');
  assert.strictEqual(git(wtLocal, 'status', '--porcelain'), before);
  const kept = JSON.parse(fs.readFileSync(path.join(home, '.work-all', 'assistant', 'snapshot.json'), 'utf8'));
  assert.strictEqual(kept.checkouts.length, 5);
  assert.strictEqual(fs.statSync(path.join(home, '.work-all', 'assistant', 'snapshot.json')).mode & 0o777, 0o600);
});

test('findings: what is left undone, warnings first, with stable keys', () => {
  const snap = scan();
  const f = A.findings(snap, Date.parse('2026-01-10T00:00:00Z'));
  const kinds = f.map((x) => `${x.level} ${x.kind} ${path.basename(x.dir)}`);
  assert.deepStrictEqual(kinds, [
    'warn merged alpha-wt-1', 'warn unpushed alpha-wt-2', 'warn dirty alpha-wt-2', 'info missing elsewhere-wt'],
  'the merged folder once: its commits on no remote are told in the same item');
  const un = f.find((x) => x.kind === 'unpushed' && x.dir.endsWith('alpha-wt-2'));
  assert.strictEqual(un.title, 'push하지 않은 커밋 2개');
  assert.match(un.more, /7일 전/);
  assert.strictEqual(un.key, `unpushed:${fs.realpathSync(wtLocal)}`);
  assert.match(f[0].more, /push하지 않은 커밋 1개가 있으니 먼저 확인하세요/);
  assert.strictEqual(f.find((x) => x.kind === 'dirty').title, '커밋하지 않은 변경 1개가 5일째 그대로입니다');
});

const co = (extra) => ({ dir: '/h/project/x', repo: '/h/project/x', main: true, prunable: false, branch: 'dev', upstream: 'origin/dev', gone: false,
  ahead: 0, behind: 0, dirty: 0, dirtyAt: null, unpushed: 0, unpushedOldest: null, unpushedNewest: null, ...extra });

test('findings: thresholds, the main folder on a merged branch, and behind only for a branch on its own remote', () => {
  const now = 100 * 24 * HOUR;
  const f = (c) => A.findings({ checkouts: [co(c)] }, now).map((x) => x.kind);
  assert.deepStrictEqual(f({ unpushed: 1, unpushedOldest: now - 11 * HOUR }), []);
  assert.deepStrictEqual(f({ unpushed: 1, unpushedOldest: now - 12 * HOUR }), ['unpushed']);
  assert.deepStrictEqual(f({ dirty: 3, dirtyAt: now - 23 * HOUR }), []);
  assert.deepStrictEqual(f({ dirty: 3, dirtyAt: now - 24 * HOUR }), ['dirty']);
  assert.deepStrictEqual(f({ dirty: 3, dirtyAt: null }), [], 'only deleted files: no time, no finding');
  assert.deepStrictEqual(f({ branch: 'feature/9', upstream: 'origin/feature/9', gone: true }), ['merged-main']);
  assert.deepStrictEqual(f({ behind: 4 }), ['behind']);
  assert.strictEqual(A.findings({ checkouts: [co({ behind: 4 })] }, now)[0].title, '원격보다 커밋 4개 뒤처져 있습니다');
  assert.deepStrictEqual(f({ main: false, branch: 'feature/9', upstream: 'origin/feature/9', gone: true, unpushed: 2, unpushedOldest: 0 }), ['merged']);
  assert.deepStrictEqual(f({ main: false, branch: 'feature/9', behind: 28 }), [], 'a feature branch made from origin/dev');
  assert.deepStrictEqual(f({ error: true }), ['unreadable']);
  assert.deepStrictEqual(A.findings(null), []);
});

test('parse: errors of the server side, and an answer that is not one', () => {
  assert.throws(() => A.parse('WA_ASSIST {"error":"nopython"}'), /python3가 없습니다/);
  assert.throws(() => A.parse('WA_ASSIST {"error":"nogit"}'), /git이 없습니다/);
  assert.throws(() => A.parse('bash: oops'), /알아보지 못했습니다: bash: oops/);
  assert.throws(() => A.parse('WA_ASSIST {"at":1}'), /알아보지 못했습니다/);
});

test('age: days, hours, minutes', () => {
  assert.strictEqual(A.age(0), '1분');
  assert.strictEqual(A.age(59 * 60000), '59분');
  assert.strictEqual(A.age(5 * HOUR), '5시간');
  assert.strictEqual(A.age(49 * HOUR), '2일');
  assert.strictEqual(R.age(49 * HOUR), '2일');
});

const tree = [
  { key: 'alpha', name: 'alpha', session: 'alpha', main: '/h/project/alpha', worktrees: [{ dir: '/h/project/alpha-wt-1', label: 'wt-1' }],
    windows: [{ index: 0, name: 'claude', awaiting: { app: 'Claude', event: 'stop', at: 1000 } }, { index: 1, name: 'shell' },
      { index: 2, name: 'codex', awaiting: { app: 'Codex', event: 'prompt', at: 500 } }] },
  { key: 'beta', name: 'beta', session: 'beta', main: '/h/project/beta', worktrees: [], windows: [] },
];

test('waiting: agents waiting 30 minutes or longer, the longest first', () => {
  assert.deepStrictEqual(R.waiting(tree, 500 + 30 * 60000).map((x) => x.key), ['waiting:alpha:2'], 'exactly 30 minutes counts, 29:59.5 not');
  const w = R.waiting(tree, 1000 + 2 * HOUR);
  assert.deepStrictEqual(w.map((x) => x.key), ['waiting:alpha:2', 'waiting:alpha:0']);
  assert.strictEqual(w[0].title, 'Codex가 2시간째 답을 기다립니다');
  assert.match(w[0].more, /확인을 묻고/);
  assert.deepStrictEqual(R.waiting(null, 0), []);
});

test('groups: items under their project, the worktree or 기본 폴더 named, warnings first', () => {
  const items = [
    { key: 'behind:b', kind: 'behind', level: 'info', dir: '/h/project/beta', repo: '/h/project/beta', branch: 'dev', title: 't1' },
    { key: 'unpushed:w', kind: 'unpushed', level: 'warn', dir: '/h/project/alpha-wt-1', repo: '/h/project/alpha', branch: 'feature/1', title: 't2' },
    { key: 'missing:x', kind: 'missing', level: 'info', dir: '/elsewhere/alpha-x', repo: '/h/project/alpha', branch: null, title: 't3' },
    { key: 'dirty:o', kind: 'dirty', level: 'warn', dir: '/h/project/other', repo: '/h/project/other', branch: 'main', title: 't4' },
    ...R.waiting(tree, 1000 + HOUR),
  ];
  const g = R.groups(tree, items, (p) => p.name.toUpperCase());
  assert.deepStrictEqual(g.map((x) => x.name), ['ALPHA', 'other', 'BETA']);
  assert.deepStrictEqual(g[0].items.map((x) => x.where), ['wt-1 · feature/1', 'alpha-x', '창 codex', '창 claude']);
  assert.deepStrictEqual(g[1].items.map((x) => x.where), ['other · main']);
  assert.deepStrictEqual(g[2].items.map((x) => x.where), ['기본 폴더 · dev']);
  assert.deepStrictEqual(R.placeOf(tree, items[1]), { project: tree[0], label: 'wt-1' });
  assert.deepStrictEqual(R.placeOf(tree, items[3]), null);
});
