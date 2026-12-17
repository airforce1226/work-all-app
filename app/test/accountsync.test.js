'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const A = require('../lib/accountsync');

const tmpHome = (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-acct-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
};
// As the control channel runs it: on sh's stdin, in braces, stdin from /dev/null, stderr into stdout.
const runner = (home, calls = []) => async (script) => {
  calls.push(script);
  const out = execFileSync('sh', [], { input: `{\n${script}\n} </dev/null 2>&1\n`, encoding: 'utf8', env: { ...process.env, HOME: home }, cwd: home });
  return { code: 0, out };
};

// A PC's side: its files in a Map (name -> text), its bases in memory.
function pc(home, name, { account = 'me@server', files = {} } = {}) {
  const local = new Map(Object.entries(files));
  let saved = null;
  const changed = [];
  const backups = [];
  const sync = new A.AccountSync({
    run: runner(home), account, pc: name, now: () => new Date(2026, 11, 17, 9, 5),
    docs: { list: () => [...local.keys()], read: (n) => (local.has(n) ? local.get(n) : null),
      write: (n, t) => (t == null ? local.delete(n) : local.set(n, t)), changed: (n) => changed.push(...n), backup: (label) => backups.push(label) },
    state: { load: () => saved, save: (s) => { saved = JSON.parse(JSON.stringify(s)); } },
  });
  return { local, sync, changed, backups, state: () => saved };
}
const serverFile = (home, name) => fs.readFileSync(path.join(home, '.work-all/account', name), 'utf8');
const todos = (...items) => A.toJson(items);

test('names: only the account files, no dots-only keys or paths out of the folder', () => {
  for (const n of ['notes/_common.md', 'notes/a.b-c.md', 'todos/x.json', 'registry.json', 'sessions.json', 'settings.json']) assert.ok(A.nameOk(n), n);
  for (const n of ['notes/../x.md', 'notes/..md', 'notes/a b.md', 'todos/x.md', 'config.json', '../registry.json', 'notes/x.md\nrm', "notes/x'.md"]) {
    assert.ok(!A.nameOk(n), n);
  }
  assert.throws(() => A.writeScript('config.json', 'x', null));
});

test('lists merge item by item: adds and deletes of both sides, the later stamp when both changed one item', () => {
  const base = [{ id: 'a', text: 'A', m: 1 }, { id: 'b', text: 'B', m: 1 }, { id: 'c', text: 'C', m: 1 }];
  const local = [{ id: 'a', text: 'A2', m: 5 }, { id: 'c', text: 'C', m: 1 }, { id: 'l', text: 'L', m: 5 }];
  const remote = [{ id: 'a', text: 'A3', m: 9 }, { id: 'b', text: 'B', m: 1 }, { id: 'r', text: 'R', m: 9 }];
  // a: both changed, remote later; b: deleted here; c: deleted there; l and r: new on one side.
  assert.deepEqual(A.mergeList(base, local, remote).map((x) => `${x.id}:${x.text}`), ['a:A3', 'l:L', 'r:R']);
  // Deleted on one side, changed on the other: the change stays.
  assert.deepEqual(A.mergeList(base, [base[0], base[2]], [base[0], { id: 'b', text: 'B2', m: 3 }, base[2]]).map((x) => x.id), ['a', 'b', 'c']);
  // A first sync (no base): everything of both, this PC's version of an item both have differently and unstamped.
  assert.deepEqual(A.mergeList(null, [{ id: 'x', v: 1 }], [{ id: 'x', v: 2 }, { id: 'y' }]), [{ id: 'x', v: 1 }, { id: 'y' }]);
});

test('list order: the side that reordered leads, the other side\'s new items keep their place', () => {
  assert.deepEqual(A.mergeOrder(['a', 'b', 'c'], ['c', 'a', 'b'], ['a', 'b', 'n', 'c'], new Set(['a', 'b', 'c', 'n'])), ['c', 'a', 'b', 'n']);
  assert.deepEqual(A.mergeOrder(['a', 'b'], ['a', 'b', 'l'], ['b', 'a'], new Set(['a', 'b', 'l'])), ['b', 'a', 'l']);
  assert.deepEqual(A.mergeOrder([], ['n1'], ['r1', 'r2'], new Set(['n1', 'r1', 'r2'])), ['n1', 'r1', 'r2']);
});

test('a note changed on both PCs keeps the server text and this PC\'s below a marked line', () => {
  const when = new Date(2026, 11, 17, 9, 5);
  assert.equal(A.mergeText('a', 'a', 'b'), 'b');
  assert.equal(A.mergeText('a', 'b', 'a'), 'b');
  assert.equal(A.mergeText(null, 'mine', 'theirs\n', { pc: 'OFFICE', when }), 'theirs\n\n── OFFICE에서 쓴 내용 (2026-12-17 09:05) ──\nmine');
  // With a base: edits in different places both stay; one place changed apart keeps both between marks.
  const base = 'title\none\ntwo\nthree\n';
  assert.equal(A.mergeText(base, 'title\none!\ntwo\nthree\n', 'title\none\ntwo\nthree\nfour\n'), 'title\none!\ntwo\nthree\nfour\n');
  assert.equal(A.mergeText(base, 'title\nONE\ntwo\nthree\n', 'title\nuno\ntwo\nthree\nfour\n', { pc: 'HOME', when }),
    'title\nuno\n── HOME에서 쓴 내용 (2026-12-17 09:05) ──\nONE\n── 여기까지 ──\ntwo\nthree\nfour\n');
  // Merging again from the PC's own copy does not add the marks twice.
  const merged = A.mergeText(base, 'title\nONE\ntwo\nthree\n', 'title\nuno\ntwo\nthree\n', { pc: 'HOME', when });
  assert.equal(A.mergeText('title\nONE\ntwo\nthree\n', 'title\nONE\ntwo\nthree\nmore\n', merged), `${merged}more\n`);
  assert.deepEqual(A.matchLines(['a', 'b', 'c'], ['a', 'x', 'c']), [[0, 0], [2, 2]]);
  assert.equal(A.mergeText(null, 'same', 'same'), 'same');
  assert.equal(A.mergeText(null, 'x', ''), 'x');
  assert.equal(A.mergeText(null, 'abc', 'abc and more'), 'abc and more');
});

test('registry merges servers, agents and removed defaults; settings key by key', () => {
  const base = { servers: [{ id: 's1', name: 'one' }], agents: [], removedDefaults: ['codex-main'] };
  const local = { servers: [{ id: 's1', name: 'one' }, { id: 's2', name: 'two' }], agents: [{ id: 'a1' }], removedDefaults: ['codex-main', 'claude-main'] };
  const remote = { servers: [{ id: 's1', name: 'uno', m: 2 }], agents: [], removedDefaults: [] };
  assert.deepEqual(JSON.parse(A.mergeFile('registry.json', A.toJson(base), A.toJson(local), A.toJson(remote))),
    { servers: [{ id: 's1', name: 'uno', m: 2 }, { id: 's2', name: 'two' }], agents: [{ id: 'a1' }], removedDefaults: ['claude-main'] });
  assert.deepEqual(JSON.parse(A.mergeFile('settings.json', A.toJson({ a: 1, b: 1 }), A.toJson({ a: 2, b: 1 }), A.toJson({ a: 1, b: 3, c: 4 }))), { a: 2, b: 3, c: 4 });
});

test('the same item with its fields in another order is not a change (a server deleted elsewhere stays deleted)', () => {
  const base = [{ id: 'x', name: 'X', user: 'u', m: 1, identityFile: '' }, { id: 'y', name: 'Y', user: 'u', m: 1, identityFile: '' }];
  const page = [{ id: 'x', name: 'X2', user: 'u', identityFile: '', m: 9 }, { id: 'y', name: 'Y', user: 'u', identityFile: '', m: 1 }];
  const cur = [base[0]];
  assert.deepEqual(A.mergeList(base, page, cur).map((s) => `${s.id}:${s.name}`), ['x:X2']);
  assert.ok(A.same({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 }));
});

test('stamp: new and changed items get now, unchanged keep theirs, ignored fields do not count', () => {
  const prev = [{ id: 'a', t: 1, m: 3 }, { id: 'b', t: 1, password: 'x', m: 4 }];
  const next = [{ id: 'a', t: 1 }, { id: 'b', t: 1, password: 'y' }, { id: 'c', t: 1 }, { id: 'a2', t: 2, m: 1 }];
  assert.deepEqual(A.stamp(prev, next, 100, ['password']), [{ id: 'a', t: 1, m: 3 }, { id: 'b', t: 1, password: 'y', m: 4 }, { id: 'c', t: 1, m: 100 }, { id: 'a2', t: 2, m: 100 }]);
});

test('write is compare-and-swap: a stale expectation is refused, the file is kept', async (t) => {
  const home = tmpHome(t);
  const run = runner(home);
  assert.equal(A.parseWrite((await run(A.writeScript('notes/x.md', '한글 메모\n', null))).out), 'ok');
  assert.equal(serverFile(home, 'notes/x.md'), '한글 메모\n');
  assert.equal(A.parseWrite((await run(A.writeScript('notes/x.md', 'other', null))).out), 'conflict');
  assert.equal(A.parseWrite((await run(A.writeScript('notes/x.md', 'next', A.sha('한글 메모\n')))).out), 'ok');
  const listed = A.parseList((await run(A.listScript())).out);
  assert.deepEqual([...listed.files], [['notes/x.md', A.sha('next')]]);
  assert.equal(listed.none, false);
  assert.deepEqual([...A.parseRead((await run(A.readScript(['notes/x.md', 'todos/none.json']))).out)],
    [['notes/x.md', { text: 'next', sha: A.sha('next'), utf8: true }], ['todos/none.json', null]]);
  assert.equal(A.parseWrite((await run(A.writeScript('notes/x.md', null, A.sha('next')))).out), 'ok');
  assert.ok(!fs.existsSync(path.join(home, '.work-all/account/notes/x.md')));
  assert.equal(fs.statSync(path.join(home, '.work-all/account')).mode & 0o777, 0o700);
  // A large text goes in several base64 lines.
  const big = 'ㄱ'.repeat(50000);
  assert.equal(A.parseWrite((await run(A.writeScript('notes/big.md', big, null))).out), 'ok');
  assert.equal(serverFile(home, 'notes/big.md'), big);
});

test('no folder on the server reads as none; an unreadable list throws instead of looking empty', async (t) => {
  const home = tmpHome(t);
  assert.equal(A.parseList((await runner(home)(A.listScript())).out).none, true);
  assert.throws(() => A.parseList('WA_LIST\nWA_LIST_FAIL\nWA_LIST_END\n'));
  assert.throws(() => A.parseList('sh: oops'));
});

test('two PCs: the first uploads, the second merges its own in, then each follows the other', async (t) => {
  const home = tmpHome(t);
  const office = pc(home, 'OFFICE', { files: { 'notes/_common.md': 'office note', 'todos/_common.json': todos({ id: 't1', text: 'a' }) } });
  await office.sync.sync();
  assert.equal(serverFile(home, 'notes/_common.md'), 'office note');

  const home2 = pc(home, 'HOME', { files: { 'notes/_common.md': 'home note', 'todos/_common.json': todos({ id: 't2', text: 'b' }), 'notes/p1.md': 'p1' } });
  await home2.sync.sync();
  assert.equal(home2.local.get('notes/_common.md'), 'office note\n\n── HOME에서 쓴 내용 (2026-12-17 09:05) ──\nhome note'); // no base yet: below
  assert.deepEqual(JSON.parse(home2.local.get('todos/_common.json')).map((x) => x.id), ['t2', 't1']);
  assert.equal(serverFile(home, 'notes/p1.md'), 'p1');

  await office.sync.sync();
  assert.equal(office.local.get('notes/_common.md'), home2.local.get('notes/_common.md'));
  assert.equal(office.local.get('notes/p1.md'), 'p1');
  assert.deepEqual(office.changed.sort(), ['notes/_common.md', 'notes/p1.md', 'todos/_common.json']);

  // An edit on one PC reaches the other; nothing moves when nothing changed.
  office.local.set('notes/p1.md', 'p1 edited');
  await office.sync.sync();
  await home2.sync.sync();
  assert.equal(home2.local.get('notes/p1.md'), 'p1 edited');
  const calls = [];
  const quiet = new A.AccountSync({ ...office.sync, run: runner(home, calls), docs: office.sync.docs, state: office.sync.store });
  await quiet.sync();
  assert.equal(calls.length, 1); // the list only

  // A delete on one PC deletes on the other.
  home2.local.delete('notes/p1.md');
  await home2.sync.sync();
  await office.sync.sync();
  assert.equal(office.local.has('notes/p1.md'), false);
});

test('a write that meets another PC\'s newer file merges and tries again', async (t) => {
  const home = tmpHome(t);
  const a = pc(home, 'A', { files: { 'todos/x.json': todos({ id: '1', text: 'one' }) } });
  const b = pc(home, 'B');
  await a.sync.sync();
  await b.sync.sync();
  a.local.set('todos/x.json', todos({ id: '1', text: 'one' }, { id: 'a', text: 'from A' }));
  b.local.set('todos/x.json', todos({ id: '1', text: 'one' }, { id: 'b', text: 'from B' }));
  // B's write lands between A's list and A's write.
  const run = a.sync.run;
  let once = true;
  a.sync.run = async (script) => {
    if (once && script.includes('WA_CONFLICT')) { once = false; await b.sync.sync(); }
    return run(script);
  };
  await a.sync.sync();
  assert.deepEqual(JSON.parse(serverFile(home, 'todos/x.json')).map((x) => x.id), ['1', 'a', 'b']);
  await b.sync.sync();
  assert.equal(b.local.get('todos/x.json'), a.local.get('todos/x.json'));
});

test('a PC synced with another account before takes this account\'s copy instead of offering its files', async (t) => {
  const home = tmpHome(t);
  const other = pc(home, 'A', { files: { 'notes/_common.md': 'this account' } });
  await other.sync.sync();
  const moved = pc(home, 'B', { account: 'me@new', files: { 'notes/_common.md': 'old account', 'notes/old.md': 'x' } });
  moved.sync.store.save({ accounts: { 'me@old': { files: { 'notes/_common.md': { sha: A.sha('old account'), text: 'old account' } } } } });
  await moved.sync.sync();
  assert.equal(moved.local.get('notes/_common.md'), 'this account');
  assert.equal(moved.local.has('notes/old.md'), false);
  assert.equal(fs.existsSync(path.join(home, '.work-all/account/notes/old.md')), false);
  assert.deepEqual(Object.keys(moved.state().accounts), ['me@new']);
  assert.deepEqual(moved.backups, ['me@old']);
});

test('a PC moving to an account with no data yet offers its files there instead of deleting them', async (t) => {
  const home = tmpHome(t);
  const moved = pc(home, 'B', { account: 'me@new', files: { 'notes/_common.md': 'mine' } });
  moved.sync.store.save({ accounts: { 'me@old': { files: { 'notes/_common.md': { sha: A.sha('mine'), text: 'mine' } } } } });
  await moved.sync.sync();
  assert.equal(moved.local.get('notes/_common.md'), 'mine');
  assert.equal(serverFile(home, 'notes/_common.md'), 'mine');
  assert.deepEqual(moved.backups, []);
});

test('a save on this PC while the sync writes the server is not overwritten: it goes on top in the next pass', async (t) => {
  const home = tmpHome(t);
  const a = pc(home, 'A', { files: { 'todos/x.json': todos({ id: '1', text: 'one' }) } });
  const b = pc(home, 'B');
  await a.sync.sync();
  await b.sync.sync();
  b.local.set('todos/x.json', todos({ id: '1', text: 'one' }, { id: 'b', text: 'from B' }));
  await b.sync.sync();
  a.local.set('todos/x.json', todos({ id: '1', text: 'one' }, { id: 'a', text: 'from A' }));
  const run = a.sync.run;
  let once = true;
  a.sync.run = async (script) => {
    const r = await run(script);
    if (once && script.includes('WA_B64')) { once = false; a.local.set('todos/x.json', todos({ id: '1', text: 'one' }, { id: 'a', text: 'from A' }, { id: 'typed', text: 'typed' })); }
    return r;
  };
  await a.sync.sync();
  const ids = (t) => JSON.parse(t).map((x) => x.id).sort();
  assert.deepEqual(ids(a.local.get('todos/x.json')), ['1', 'a', 'b', 'typed']);
  assert.deepEqual(ids(serverFile(home, 'todos/x.json')), ['1', 'a', 'b', 'typed']);
});

test('a file listed but gone at the read, or not UTF-8, is left alone', async (t) => {
  const home = tmpHome(t);
  const a = pc(home, 'A', { files: { 'notes/n.md': 'n' } });
  await a.sync.sync();
  let gone = true;
  const run = a.sync.run;
  a.sync.run = async (script) => (gone && script.includes('WA_READ_END') && script.includes('WA_FILE') ? { out: 'WA_GONE notes/n.md\nWA_READ_END\n' } : run(script));
  fs.writeFileSync(path.join(home, '.work-all/account/notes/n.md'), 'n2');
  await assert.rejects(a.sync.sync());
  assert.equal(a.local.get('notes/n.md'), 'n');
  gone = false;
  fs.writeFileSync(path.join(home, '.work-all/account/notes/bin.md'), Buffer.from([0xff, 0xfe, 0x41]));
  await a.sync.sync();
  assert.equal(a.local.get('notes/n.md'), 'n2');
  assert.equal(a.local.has('notes/bin.md'), false);
});

test('the server folder removed by hand: this PC offers its files again instead of deleting them', async (t) => {
  const home = tmpHome(t);
  const a = pc(home, 'A', { files: { 'notes/_common.md': 'keep me' } });
  await a.sync.sync();
  fs.rmSync(path.join(home, '.work-all/account'), { recursive: true });
  await a.sync.sync();
  assert.equal(a.local.get('notes/_common.md'), 'keep me');
  assert.equal(serverFile(home, 'notes/_common.md'), 'keep me');
});
