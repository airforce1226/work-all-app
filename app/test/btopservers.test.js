'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const B = require('../lib/btopservers');
const remote = require('../lib/remote');

const tmpHome = (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-btopsrv-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
};
const sh = (home, script, env = {}) => execFileSync('sh', ['-c', script], { encoding: 'utf8', env: { ...process.env, HOME: home, ...env } });

test('the list keeps only good entries, never main, and no PC key file or password', () => {
  const list = B.clean([
    { id: 'dev', name: '개발\n서버', host: '192.0.2.30', port: '2222', user: 'ops', identityFile: 'C:\\k', password: 'x', key: true },
    { id: 'main', name: 'Main', host: 'a', user: 'u' },
    { id: 'bad host', name: 'x', host: 'a', user: 'u' },
    { id: 'evil', name: 'x', host: 'a;rm -rf', user: 'u' },
    { id: 'dash', name: 'x', host: 'a', user: '-oProxyCommand=x' },
    { id: 'dev', name: 'twice', host: 'b', user: 'u' },
  ]);
  assert.deepEqual(list, [{ id: 'dev', name: '개발 서버', host: '192.0.2.30', port: 2222, user: 'ops', key: true }]);
  assert.deepEqual(B.parse('not json'), []);
  assert.deepEqual(B.parse('{"id":"x"}'), []);
});

test('the registry list leaves out the work server and keeps a key only while the target is the same', () => {
  const servers = [
    { id: 'main', name: 'main (기본)', host: 'h', user: 'u', builtIn: true },
    { id: 'a', name: 'A', host: '10.0.0.1', port: 22, user: 'u' },
    { id: 'b', name: 'B', host: '10.0.0.2', port: 22, user: 'u' },
    { id: 'c', name: 'C', host: '10.0.0.3', port: 22, user: 'u' },
  ];
  const before = [
    { id: 'a', name: 'old A', host: '10.0.0.1', port: 22, user: 'u', key: true },
    { id: 'b', name: 'B', host: '10.0.0.9', port: 22, user: 'u', key: true },
    { id: 'gone', name: 'G', host: '10.0.0.4', port: 22, user: 'u', key: true },
  ];
  const next = B.fromRegistry(servers, before);
  assert.deepEqual(next.map((x) => [x.id, x.name, x.key]), [['a', 'A', true], ['b', 'B', false], ['c', 'C', false]]);
  assert.equal(B.sameList(next, B.fromRegistry(servers, next)), true);
  assert.equal(B.sameList(before, next), false);
});

test('the list goes to the work server and back as written, readable only by the account', (t) => {
  const home = tmpHome(t);
  assert.deepEqual(B.parse(sh(home, B.readScript())), []);
  const list = [{ id: 'a', name: "이름 'quoted' $(x)", host: 'h.example', port: 22, user: 'u', key: false }];
  assert.match(sh(home, B.writeScript(list)), /WA_OK/);
  assert.deepEqual(B.parse(sh(home, B.readScript())), list);
  assert.equal(fs.statSync(path.join(home, B.FILE)).mode & 0o777, 0o600);
});

const keygen = spawnSync('sh', ['-c', 'command -v ssh-keygen'], { encoding: 'utf8' }).stdout.trim();

test('the monitor key is made once and goes on a server once, able to run btop only', { skip: !keygen }, (t) => {
  const work = tmpHome(t);
  const pub = B.parsePub(sh(work, B.keyScript()));
  assert.match(pub, /^ssh-ed25519 \S+$/);
  assert.equal(B.parsePub(sh(work, B.keyScript())), pub); // not made again
  assert.equal(fs.statSync(path.join(work, B.KEY)).mode & 0o777, 0o600);
  const target = tmpHome(t);
  fs.mkdirSync(path.join(target, '.ssh'));
  fs.writeFileSync(path.join(target, '.ssh', 'authorized_keys'), 'ssh-ed25519 AAAAother pc'); // no newline at the end
  assert.match(sh(target, B.installScript(pub)), /WA_OK/);
  assert.match(sh(target, B.installScript(pub)), /WA_OK/);
  const lines = fs.readFileSync(path.join(target, '.ssh', 'authorized_keys'), 'utf8').trim().split('\n');
  assert.deepEqual(lines, ['ssh-ed25519 AAAAother pc', `restrict,pty,command="${remote.btopCommand()}" ${pub} work-all-monitor`]);
  // The same key with other options (by hand) does not count: the btop-only line still goes in.
  const other = tmpHome(t);
  fs.mkdirSync(path.join(other, '.ssh'));
  fs.writeFileSync(path.join(other, '.ssh', 'authorized_keys'), `${pub} by-hand\n`);
  sh(other, B.installScript(pub));
  assert.equal(fs.readFileSync(path.join(other, '.ssh', 'authorized_keys'), 'utf8').trim().split('\n').length, 2);
  // A key whose .pub is gone gets it back.
  fs.rmSync(path.join(work, `${B.KEY}.pub`));
  assert.equal(B.parsePub(sh(work, B.keyScript())), pub);
  assert.throws(() => B.parsePub('WA_PUB\nssh-rsa AAAA x\n'), /모니터 키/);
  assert.throws(() => B.authorizedLine('ssh-ed25519 AAAA" x'), /bad key/);
});

test('reaching a server: only ssh\'s own failure (255) counts as not reached', (t) => {
  const home = tmpHome(t);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const srv = { id: 'a', name: 'A', host: '10.0.0.1', port: 2200, user: 'u' };
  for (const [code, ok, detail] of [[255, false], [1, true], [0, true], [127, false, '그 서버에 btop이 없습니다']]) {
    fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\necho "$@" > "$HOME/args"\necho "why ${code}" >&2\nexit ${code}\n`, { mode: 0o700 });
    const r = B.parseReach(sh(home, B.reachScript(srv), { PATH: `${bin}:${process.env.PATH}` }));
    assert.deepEqual(r, { ok, detail: detail || `why ${code}` });
  }
  assert.equal(fs.readFileSync(path.join(home, 'args'), 'utf8').trim(),
    `-T -p 2200 -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new -o IdentitiesOnly=yes -i ${home}/${B.KEY} u@10.0.0.1`);
  assert.deepEqual(B.parseReach('nothing'), { ok: false, detail: '확인하지 못했습니다' });
  assert.throws(() => B.reachScript({ id: 'a', name: 'A', host: 'a b', user: 'u' }), /올바르지/);
});

test('the phone side offers main and the listed servers, and opens btop on one only with its key', (t) => {
  const home = tmpHome(t);
  const file = path.join(home, B.FILE);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify([
    { id: 'a', name: 'A', host: '10.0.0.1', port: 2200, user: 'u', key: true },
    { id: 'b', name: 'B', host: '10.0.0.2', port: 22, user: 'u', key: false },
  ]));
  const calls = [];
  const m = B.mobileBtop({ home, mainName: 'work-server', spawn: (...a) => { calls.push(a); return { pty: true }; }, read: (f) => fs.readFileSync(f, 'utf8') });
  assert.deepEqual(m.servers(), [{ id: 'main', name: 'work-server' }, { id: 'a', name: 'A' }, { id: 'b', name: 'B · PC에서 키 등록 필요' }]);
  m.btop({ cols: 80, rows: 24 });
  assert.deepEqual(calls[0], ['/bin/sh', ['-c', remote.btopCommand()], { name: 'xterm-256color', cols: 80, rows: 24, cwd: home }]);
  m.btop({ cols: 100, rows: 30, server: 'a' });
  const [file1, args] = calls[1];
  assert.equal(file1, 'ssh');
  assert.deepEqual(args.slice(-4), ['-o', 'BatchMode=yes', 'u@10.0.0.1', remote.btopCommand()]);
  assert.ok(args.includes('-t') && args.includes(path.join(home, B.KEY)) && args.includes('2200'));
  assert.throws(() => m.btop({ cols: 80, rows: 24, server: 'b' }), /키 등록/);
  assert.throws(() => m.btop({ cols: 80, rows: 24, server: 'zz' }), /찾지 못했습니다/);
  fs.rmSync(file);
  assert.deepEqual(m.servers(), [{ id: 'main', name: 'work-server' }]);
});
