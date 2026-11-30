'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const S = require('../lib/sessions');

test('validate normalizes a session and names it after the address when the name is empty', () => {
  const s = S.validate({ id: 'ses-1', name: ' ', folder: ' IH\\\\DB/ ', host: ' 192.0.2.24 ', port: '2222', user: 'root', identityFile: '' });
  assert.deepStrictEqual(s, { id: 'ses-1', name: '192.0.2.24 (root)', folder: 'IH/DB', host: '192.0.2.24', port: 2222, user: 'root', identityFile: '' });
  assert.strictEqual(S.validate({ id: 'a', host: 'h', user: 'u', password: 'x' }).password, undefined, 'no password in a session');
  assert.throws(() => S.validate({ id: 'a', name: 'x', host: '-oProxyCommand=y', user: 'root' }), /valid host/);
  assert.throws(() => S.validate({ id: 'a', name: 'x', host: 'h', user: "ro'ot" }), /safe set/);
  assert.throws(() => S.validate({ id: 'a b', host: 'h', user: 'u' }), /id/);
  assert.throws(() => S.validate({ id: 'a', host: '', user: '' }), /서버 주소/);
});

test('toPublic drops the stored password and says whether there is one', () => {
  assert.deepStrictEqual(S.toPublic({ id: 'a', host: 'h', password: 'ENC' }), { id: 'a', host: 'h', hasPassword: true });
  assert.deepStrictEqual(S.toPublic({ id: 'a', host: 'h' }), { id: 'a', host: 'h', hasPassword: false });
});

test('sorted puts sessions without a folder first and compares numbers in names as numbers', () => {
  const list = [{ name: '192.0.2.100', folder: '' }, { name: 'b', folder: 'IH' }, { name: '192.0.2.21', folder: '' }, { name: '192.0.2.9', folder: '' }];
  assert.deepStrictEqual(S.sorted(list).map((s) => s.name), ['192.0.2.9', '192.0.2.21', '192.0.2.100', 'b']);
});

test('sorted keeps a dragged order inside a folder and puts sessions not yet placed after it by name', () => {
  const list = [{ id: 'a', name: 'a', folder: '' }, { id: 'b', name: 'b', folder: '' }, { id: 'c', name: 'c', folder: '' },
    { id: 'x', name: 'x', folder: 'IH' }, { id: 'y', name: 'y', folder: 'IH' }];
  const moved = S.reorder(list, ['c', 'a']);
  assert.deepStrictEqual(S.sorted(moved).map((s) => s.id), ['c', 'a', 'b', 'x', 'y']);
  assert.deepStrictEqual(S.sorted(S.reorder(moved, ['y', 'x'])).map((s) => s.id), ['c', 'a', 'b', 'y', 'x']);
  assert.strictEqual(list[0].order, undefined); // the input list is not changed
  // A session the page did not know yet keeps a place of its own after the sent ones.
  const late = S.reorder([...moved, { id: 'd', name: 'd', folder: '', order: 0 }], ['b', 'c', 'a']);
  assert.deepStrictEqual(S.sorted(late).filter((s) => !s.folder).map((s) => [s.id, s.order]), [['b', 0], ['c', 1], ['a', 2], ['d', 3]]);
  assert.throws(() => S.reorder(list, 'a'), /순서/);
  assert.throws(() => S.reorder(list, ['a', 'a']), /순서/);
});

test('parseMobaIni reads ssh bookmarks with their folders and skips other kinds', () => {
  const ini = [
    '[Misc]', 'X=1',
    '[Bookmarks]', 'SubRep=', 'ImgNum=42',
    '192.0.2.20 (root) IH-INTERNAL-1=#109#0%192.0.2.20%22%root%%-1%-1%%%%%0%0%0%%%-1%0%0%0%%1080%%0%0%1#MobaFont%10%0%0%-1%15#0# #-1',
    'rdp=#91#4%192.0.2.5%3389%admin%0%0%-1%0%0%-1#MobaFont%10#0# #-1',
    '[Bookmarks_1]', 'SubRep=Servers\\DB', 'ImgNum=41',
    'db1=#109#0%192.0.2.24%2222%root%%-1%-1%%%%%0%0%0%_ProfileDir_\\.ssh\\id_ed25519%%-1%0%0%0%%1080%%0%0%1#MobaFont#0# #-1',
    'ppk=#109#0%192.0.2.25%22%root%%-1%-1%%%%%0%0%0%C:\\keys\\a.ppk%%-1#MobaFont#0# #-1',
    'bad=#109#0%-oProxyCommand=x%22%root%%#MobaFont#0# #-1',
    '=#109#0%192.0.2.26%22%admin%%#MobaFont#0# #-1',
    '[Passwords]', 'root@192.0.2.20=secret',
  ].join('\r\n');
  const r = S.parseMobaIni(ini);
  assert.deepStrictEqual(r.skipped, ['bad']);
  assert.deepStrictEqual(r.sessions.map((s) => [s.name, s.folder, s.host, s.port, s.user]), [
    ['192.0.2.20 (root) IH-INTERNAL-1', '', '192.0.2.20', 22, 'root'],
    ['db1', 'Servers/DB', '192.0.2.24', 2222, 'root'],
    ['ppk', 'Servers/DB', '192.0.2.25', 22, 'root'],
    ['192.0.2.26 (admin)', 'Servers/DB', '192.0.2.26', 22, 'admin'],
  ]);
  assert.strictEqual(r.sessions[0].identityFile, '');
  assert.ok(r.sessions[1].identityFile.startsWith(os.homedir()) && r.sessions[1].identityFile.endsWith('id_ed25519'), r.sessions[1].identityFile);
  assert.strictEqual(r.sessions[2].identityFile, '', 'a PuTTY key is not usable by OpenSSH');
});

test('decodeIni falls back to the Korean code page for an ANSI file', () => {
  assert.strictEqual(S.decodeIni(Buffer.from('\uFEFF[Bookmarks]\n운영=1', 'utf8')), '[Bookmarks]\n운영=1');
  assert.strictEqual(S.decodeIni(Buffer.from([0xbf, 0xee, 0xbf, 0xb5])), '운영'); // 운영 in CP949
});

test('isPasswordPrompt answers ssh login prompts only', () => {
  assert.ok(S.isPasswordPrompt("Warning: Permanently added '192.0.2.20'.\r\nroot@192.0.2.20's password: "));
  assert.ok(S.isPasswordPrompt('(root@192.0.2.20) Password:'));
  assert.ok(!S.isPasswordPrompt('[sudo] password for root: '));
  assert.ok(!S.isPasswordPrompt("root@192.0.2.20's password: \r\nLast login: Mon\r\n$ "));
  // Windows ConPTY: escape sequences after the prompt, cursor moves instead of line breaks.
  assert.ok(S.isPasswordPrompt("\x1b[?25l\x1b[2;1Hroot@192.0.2.20's password: \x1b[?25h"));
  assert.ok(S.isPasswordPrompt("\x1b]0;ssh\x07root@h's password: \x1b[K"));
  assert.ok(!S.isPasswordPrompt('root@h:~# sudo -i\x1b[3;1H[sudo] password for root: \x1b[?25h'));
  assert.ok(!S.isPasswordPrompt('root@h:~# sudo -i [sudo] password for root: '));
  // A cursor placed after the prompt (column > 1) keeps the prompt on its line.
  assert.ok(S.isPasswordPrompt("root@h's password: \x1b[1;20H"));
  // Only the session's own account and host.
  const target = { user: 'root', host: '192.0.2.20' };
  assert.ok(S.isPasswordPrompt("root@192.0.2.20's password: ", target));
  assert.ok(S.isPasswordPrompt('(root@192.0.2.20) Password: ', target));
  assert.ok(S.isPasswordPrompt('Password: ', target));
  assert.ok(!S.isPasswordPrompt("jump@bastion's password: ", target), 'a jump host prompt');
  assert.ok(!S.isPasswordPrompt("admin@192.0.2.20's password: ", target));
});

test('sameTarget compares address (any case), port and account', () => {
  assert.ok(S.sameTarget({ host: 'Dev.Example', port: 22, user: 'root' }, { host: 'dev.example', port: '22', user: 'root' }));
  assert.ok(!S.sameTarget({ host: 'h', port: 22, user: 'root' }, { host: 'h', port: 22, user: 'admin' }));
});

test('passwordTyper types the password into the first login prompt only, once', () => {
  const sent = [];
  const typer = S.passwordTyper('pw', (t) => sent.push(t));
  typer('Warning: added host\r\nroot@h');
  typer("'s password: ");
  typer('\r\nPermission denied, please try again.\r\nroot@h\'s password: ');
  assert.deepStrictEqual(sent, ['pw\r'], 'a second prompt (wrong password) is left to the user');
  const none = [];
  S.passwordTyper(null, (t) => none.push(t))("root@h's password: ");
  assert.deepStrictEqual(none, []);
  const stopped = [];
  const t3 = S.passwordTyper('pw', (t) => stopped.push(t));
  t3.stop();
  t3("root@h's password: ");
  assert.deepStrictEqual(stopped, [], 'stopped once the user types');
  const late = [];
  const t2 = S.passwordTyper('pw', (t) => late.push(t), null, -1);
  t2("root@h's password: ");
  assert.deepStrictEqual(late, [], 'not after the time window');
});

// A real pty and an ssh stand-in that asks for a password, like OpenSSH does on a terminal.
test('passwordTyper logs in through a pty', { skip: process.platform === 'win32' }, async () => {
  const pty = require('@lydell/node-pty');
  const script = "printf \"root@h's password: \"; IFS= read -rs pw; echo; [ \"$pw\" = 's3cret' ] && echo LOGIN_OK || echo DENIED";
  const t = pty.spawn('bash', ['--noprofile', '--norc', '-c', script], { name: 'xterm-256color', cols: 80, rows: 24 });
  let out = '';
  const typer = S.passwordTyper('s3cret', (x) => t.write(x));
  t.onData((d) => { out += d; typer(d); });
  await new Promise((resolve) => t.onExit(resolve));
  assert.match(out, /LOGIN_OK/);
  assert.doesNotMatch(out, /s3cret/, 'the password is not echoed');
});

test('btopChoices: the registered servers, then the saved sessions not already among them', () => {
  const servers = [{ id: 'main', name: 'main (기본)', host: '192.0.2.51', port: 22, user: 'lee' }, { id: 'db', name: 'db', host: 'db1', port: 22, user: 'root' }];
  const sessions = [
    { id: 'b', name: '스테이징', folder: 'dev', host: '10.0.0.2', port: 22, user: 'app', password: 'secret' },
    { id: 'a', name: '운영', folder: '', host: '10.0.0.1', port: 2222, user: 'ops' },
    { id: 'c', name: '같은 main', folder: '', host: '192.0.2.51', port: 22, user: 'lee' },
    { id: 'd', name: '같은 main 다른 계정', folder: '', host: '192.0.2.51', port: 22, user: 'root' },
  ];
  assert.deepStrictEqual(S.btopChoices(servers, sessions), [
    { id: 'main', name: 'main (기본)' }, { id: 'db', name: 'db' },
    { id: 'ssh:d', name: '같은 main 다른 계정' }, { id: 'ssh:a', name: '운영' }, { id: 'ssh:b', name: 'dev/스테이징' },
  ]);
  assert.ok(!JSON.stringify(S.btopChoices(servers, sessions)).includes('secret'), 'no password');
  assert.deepStrictEqual(S.btopChoices(servers, []), [{ id: 'main', name: 'main (기본)' }, { id: 'db', name: 'db' }]);
});

test('btopSessionId: the saved session a btop choice stands for', () => {
  assert.strictEqual(S.btopSessionId('ssh:abc'), 'abc');
  assert.strictEqual(S.btopSessionId('main'), null);
  assert.strictEqual(S.btopSessionId('db'), null);
});

test('folders of the sidebar: made empty, moved or renamed with what is under them, deleted into the folder above', () => {
  const S = require('../lib/sessions');
  const list = [
    { id: 'a', name: 'a', folder: 'IH', order: 1 }, { id: 'b', name: 'b', folder: 'IH/DB', order: 0 },
    { id: 'c', name: 'c', folder: '', order: 0 }, { id: 'w', kind: 'rdp', name: 'w', folder: 'IH' },
  ];
  assert.deepStrictEqual(S.cleanFolders([{ kind: 'ssh', path: ' x // y ' }, { kind: 'ssh', path: 'x/y' }, { kind: 'vnc', path: 'z' }, { kind: 'rdp', path: '' }, null]),
    [{ kind: 'ssh', path: 'x/y' }]);
  let r = S.folderOp(list, [], { kind: 'ssh', op: 'add', path: '운영/웹' });
  assert.deepStrictEqual(r.folders, [{ kind: 'ssh', path: '운영/웹' }]);
  assert.strictEqual(r.list, list);
  assert.throws(() => S.folderOp(list, [], { kind: 'ssh', op: 'add', path: ' / ' }), /이름/);
  assert.throws(() => S.folderOp(list, [], { kind: 'x', op: 'add', path: 'a' }), /종류/);
  // A rename moves the subfolders and keeps the dragged order; the RDP folder of the same name stays.
  r = S.folderOp(list, [{ kind: 'ssh', path: 'IH/Empty' }, { kind: 'rdp', path: 'IH' }], { kind: 'ssh', op: 'move', from: 'IH', to: '사내' });
  assert.deepStrictEqual(r.list.map((s) => [s.id, s.folder, s.order]), [['a', '사내', 1], ['b', '사내/DB', 0], ['c', '', 0], ['w', 'IH', undefined]]);
  assert.deepStrictEqual(r.folders, [{ kind: 'ssh', path: '사내/Empty' }, { kind: 'rdp', path: 'IH' }, { kind: 'ssh', path: '사내' }]);
  assert.throws(() => S.folderOp(list, [], { kind: 'ssh', op: 'move', from: 'IH', to: 'IH/DB/x' }), /자기 안/);
  assert.deepStrictEqual(S.folderOp(list, [], { kind: 'ssh', op: 'move', from: 'IH/DB', to: 'DB' }).list.map((s) => s.folder), ['IH', 'DB', '', 'IH']);
  // Delete: what was in it goes one level up, last there; nothing is deleted.
  r = S.folderOp(list, [{ kind: 'ssh', path: 'IH/DB/old' }], { kind: 'ssh', op: 'delete', from: 'IH' });
  assert.deepStrictEqual(r.list.map((s) => [s.id, s.folder, s.order]), [['a', '', undefined], ['b', 'DB', 0], ['c', '', 0], ['w', 'IH', undefined]]);
  assert.deepStrictEqual(r.folders, [{ kind: 'ssh', path: 'DB/old' }]);
  assert.deepStrictEqual(S.folderOp(list, [], { kind: 'ssh', op: 'delete', from: 'IH/DB' }).list.map((s) => s.folder), ['IH', 'IH', '', 'IH']);
  const deep = 'x'.repeat(115);
  assert.throws(() => S.folderOp([{ id: 'd', name: 'd', folder: `${deep}/sub` }], [], { kind: 'ssh', op: 'move', from: deep, to: `y/${deep}` }), /너무 깁니다/);
  // Sessions dropped on a folder go in last; another kind's session is not touched.
  r = S.folderOp(list, [], { kind: 'ssh', op: 'sessions', ids: ['c', 'w', 'a'], to: 'New' });
  assert.deepStrictEqual(r.list.map((s) => [s.id, s.folder, s.order]), [['a', 'New', undefined], ['b', 'IH/DB', 0], ['c', 'New', undefined], ['w', 'IH', undefined]]);
  assert.deepStrictEqual(r.folders, [{ kind: 'ssh', path: 'New' }]);
  // A drop between the sessions of another folder: reorder with the folder they are in now.
  const moved = S.reorder(list, ['b', 'c'], 'IH/DB');
  assert.deepStrictEqual(S.sorted(moved).filter((s) => s.folder === 'IH/DB').map((s) => s.id), ['b', 'c']);
});
