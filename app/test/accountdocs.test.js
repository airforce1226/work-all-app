'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const A = require('../lib/accountsync');
const { accountDocs } = require('../lib/accountdocs');

const tmp = (t, tag) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `wa-acctdocs-${tag}-`));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const put = (dir, name, v) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), typeof v === 'string' ? v : JSON.stringify(v, null, 2));
};
const get = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));

test('this PC\'s key files and passwords never leave it and come back after the server\'s copy is written', (t) => {
  const dir = tmp(t, 'a');
  put(dir, 'registry.json', { servers: [{ id: 's1', name: 'db', host: 'h', port: 22, user: 'u', identityFile: 'C:\\keys\\db', m: 5 }], agents: [{ id: 'a1' }], removedDefaults: [] });
  put(dir, 'sessions.json', { sessions: [
    { id: 'x', name: 'x', host: 'h1', port: 22, user: 'u', identityFile: 'C:\\k', password: 'DPAPI', passwordRefused: true, order: 1 },
    { id: 'y', name: 'y', host: 'h2', port: 22, user: 'u', password: 'DPAPI2' }], folders: [{ kind: 'ssh', path: 'f' }] });
  const d = accountDocs(dir);
  const reg = JSON.parse(d.read('registry.json'));
  assert.deepEqual(reg.servers, [{ id: 's1', name: 'db', host: 'h', port: 22, user: 'u', m: 5 }]);
  const ses = d.read('sessions.json');
  assert.ok(!/DPAPI|passwordRefused|identityFile/.test(ses), ses);

  // The server's copy: s1 renamed, a server from another PC; session x renamed, y moved to another host.
  d.write('registry.json', A.toJson({ servers: [{ id: 's1', name: 'db2', host: 'h', port: 22, user: 'u' }, { id: 's2', name: 'new', host: 'n', port: 22, user: 'u' }], agents: [], removedDefaults: [] }));
  assert.deepEqual(get(dir, 'registry.json').servers.map((s) => [s.id, s.name, s.identityFile]), [['s1', 'db2', 'C:\\keys\\db'], ['s2', 'new', '']]);
  d.write('sessions.json', A.toJson({ sessions: [{ id: 'x', name: 'x2', host: 'h1', port: 22, user: 'u', order: 1 }, { id: 'y', name: 'y', host: 'other', port: 22, user: 'u' }], folders: [] }));
  const s = get(dir, 'sessions.json').sessions;
  assert.equal(s[0].password, 'DPAPI');
  assert.equal(s[0].passwordRefused, true);
  assert.equal(s[0].identityFile, 'C:\\k');
  assert.equal(s[1].password, undefined); // another server: the stored password is not for it
  // The host in other letters is the same server.
  d.write('sessions.json', A.toJson({ sessions: [{ id: 'x', name: 'x2', host: 'H1', port: 22, user: 'u', order: 1 }], folders: [] }));
  assert.equal(get(dir, 'sessions.json').sessions[0].password, 'DPAPI');
  // A backup copies the account files, the newest few kept.
  const to = d.backup('me@old host');
  assert.ok(fs.existsSync(path.join(to, 'registry.json')) && fs.existsSync(path.join(to, 'sessions.json')));
  assert.match(path.basename(to), /-me@old_host$/);
});

test('lists, notes and to-dos as account files; an unparsable file is left alone; settings only once loaded', (t) => {
  const dir = tmp(t, 'b');
  put(dir, 'notes/_common.md', 'memo');
  put(dir, 'notes/bad name.md', 'x');
  put(dir, 'todos/_common.json', '[{"id":"1","text":"a"}]');
  put(dir, 'todos/broken.json', '{oops');
  let settings = null;
  const d = accountDocs(dir, { settings: { read: () => settings, write: (v) => { settings = v; } } });
  assert.deepEqual(d.list().sort(), ['notes/_common.md', 'todos/_common.json', 'todos/broken.json']);
  assert.equal(d.read('todos/_common.json'), A.toJson([{ id: '1', text: 'a' }]));
  assert.throws(() => d.read('todos/broken.json'));
  assert.equal(d.has('settings.json'), false);
  settings = { fontSize: 15 };
  assert.equal(d.has('settings.json'), true);
  assert.ok(d.list().includes('settings.json'));
  d.write('settings.json', A.toJson({ fontSize: 18 }));
  assert.deepEqual(settings, { fontSize: 18 });
  d.write('notes/p.md', 'from server');
  assert.equal(fs.readFileSync(path.join(dir, 'notes/p.md'), 'utf8'), 'from server');
  d.write('notes/p.md', null);
  assert.ok(!fs.existsSync(path.join(dir, 'notes/p.md')));
  assert.equal(d.has('config.json'), false);
});

test('two PCs through a real work server folder: servers registered on either reach both, keys stay per PC', async (t) => {
  const home = tmp(t, 'home');
  const run = async (script) => ({ code: 0, out: execFileSync('sh', [], { input: `{\n${script}\n} </dev/null 2>&1\n`, encoding: 'utf8', env: { ...process.env, HOME: home }, cwd: home }) });
  const mk = (tag) => {
    const dir = tmp(t, tag);
    let state = null;
    const docs = accountDocs(dir);
    return { dir, sync: new A.AccountSync({ run, account: 'me@srv', pc: tag, docs: { ...docs, changed: () => {} },
      state: { load: () => state, save: (v) => { state = v; } } }) };
  };
  const office = mk('office');
  const laptop = mk('laptop');
  put(office.dir, 'registry.json', { servers: [{ id: 'db', name: 'db', host: '10.0.0.5', port: 22, user: 'ops', identityFile: 'C:\\o' }], agents: [], removedDefaults: [] });
  put(laptop.dir, 'registry.json', { servers: [], agents: [], removedDefaults: [] });
  await office.sync.sync();
  await laptop.sync.sync(); // the laptop with no servers of its own does not empty the list
  assert.deepEqual(get(laptop.dir, 'registry.json').servers.map((s) => [s.id, s.identityFile]), [['db', '']]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.work-all/account/registry.json'), 'utf8')).servers.map((s) => s.id), ['db']);
  assert.ok(!fs.readFileSync(path.join(home, '.work-all/account/registry.json'), 'utf8').includes('C:'));
});
