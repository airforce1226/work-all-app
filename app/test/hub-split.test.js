// A split main area end to end: several tmux clients of one Hub on a private tmux server (test/fake-ssh).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const rmTree = require('./rmtree');
const { execFileSync } = require('child_process');
const { Hub } = require('../lib/hub');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-split-'));
const env = { ...process.env, HOME: home, TMUX_TMPDIR: path.join(home, 'tmux') };
delete env.TMUX;
// The socket fake-ssh ends up on; -S keeps every command here off the user's own tmux server.
const sock = path.join(home, 'tmux', `tmux-${process.getuid()}`, 'default');
const tmuxArgs = (args) => ['-S', sock, '-f', '/dev/null', ...args];
const tmux = (...args) => execFileSync('tmux', tmuxArgs(args), { env, encoding: 'utf8' });
const tmuxStart = (...args) => execFileSync('tmux', tmuxArgs(args), { env, stdio: 'ignore' });

function until(fn, ms = 8000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      let v;
      try { v = fn(); } catch { v = null; }
      if (v) return resolve(v);
      if (Date.now() - start > ms) return reject(new Error('timed out'));
      setTimeout(tick, 50);
    };
    tick();
  });
}

// 'tty session:window' of every client, and the session names.
const clients = () => tmux('list-clients', '-F', '#{client_tty} #{session_name}:#{window_index}').trim().split('\n').filter(Boolean);
const clientOf = (tty) => (clients().find((l) => l.startsWith(tty + ' ')) || '').split(' ')[1];
const sessions = () => tmux('list-sessions', '-F', '#{session_name}').trim().split('\n');
const groups = () => sessions().filter((s) => /__wa[0-9a-f]{8}$/.test(s));
const current = (session) => tmux('display-message', '-p', '-t', `=${session}:`, '#{window_index}').trim();

test('cells show different windows of one session at once, move between projects and clean up', async (t) => {
  for (const d of ['tmux', 'bin', '.claude', 'project']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
  process.env.WA_TEST_HOME = home;

  tmuxStart('new-session', '-d', '-s', 'repo-a', '-x', '100', '-y', '30');
  tmux('new-window', '-t', 'repo-a:1');
  tmux('new-session', '-d', '-s', 'repo-b', '-x', '100', '-y', '30');
  tmux('new-window', '-t', 'repo-b:1');
  tmux('select-window', '-t', '=repo-b:0');
  // A group an earlier run left behind without a client goes at the first poll.
  tmux('new-session', '-d', '-t', '=repo-a', '-s', 'repo-a__wa00000000');

  const hub = new Hub({ name: 't', ssh: { host: 'localhost', user: 'tester', port: 22 }, paths: { work: '' } },
    { sshPath: path.join(__dirname, 'fake-ssh'), pollMs: 200 });
  t.after(() => {
    hub.close();
    try { tmux('kill-server'); } catch { /* already gone */ }
    rmTree(home);
  });
  let tree = [];
  let trees = 0;
  hub.on('tree', (x) => { tree = x; trees++; });
  hub.start();
  await until(() => trees > 0 && tree.length === 2);
  await until(() => !groups().length);
  assert.deepStrictEqual(tree.map((p) => p.session), ['repo-a', 'repo-b'], 'groups never show as projects');

  // The first cell's client, as today; a second cell shows the other window of the same session.
  await hub.selectWindow('repo-a', 0);
  const tty1 = await until(() => hub.clients.get('tmux').tty);
  await hub.selectWindow('repo-a', 1, 'tmux-2');
  const tty2 = await until(() => hub.clients.get('tmux-2').tty);
  assert.notStrictEqual(tty1, tty2);
  await until(() => clientOf(tty1) === 'repo-a:0' && /^repo-a__wa[0-9a-f]{8}:1$/.test(clientOf(tty2)));
  assert.strictEqual(current('repo-a'), '0', "the second cell leaves the session's own current window alone");
  const groupA = clientOf(tty2).split(':')[0];
  assert.strictEqual(tmux('show-options', '-v', '-t', `=${groupA}:`, 'destroy-unattached').trim(), 'on');

  // The tree names the real session for both clients and never lists the group.
  await until(() => tree.length === 2 && tree[0].windows.map((w) => w.clients.join()).join('|') === 'tmux|tmux-2');
  assert.deepStrictEqual(tree.map((p) => p.session), ['repo-a', 'repo-b']);
  assert.strictEqual(tree[0].windows.find((w) => w.active).index, 0, 'active stays the first client');

  // Watching counts every visible cell.
  hub.setFocused(true);
  hub.setVisible(['tmux', 'tmux-2']);
  assert.ok(hub.isWatching('repo-a', 1) && hub.isWatching('repo-a', 0));
  hub.setVisible('tmux');
  assert.ok(!hub.isWatching('repo-a', 1) && hub.isWatching('repo-a', 0));
  hub.setVisible(['tmux', 'tmux-2']);

  // The first cell switches windows without touching the second.
  await hub.selectWindow('repo-b', 1);
  await until(() => clientOf(tty1) === 'repo-b:1');
  assert.strictEqual(clientOf(tty2), `${groupA}:1`);

  // The second cell moves to another project: a group of that project; the one it left goes by itself.
  await hub.selectWindow('repo-b', 0, 'tmux-2');
  await until(() => /^repo-b__wa[0-9a-f]{8}:0$/.test(clientOf(tty2)));
  await until(() => !sessions().includes(groupA));
  assert.strictEqual(current('repo-b'), '1', "the first cell's window stays current in repo-b");
  await until(() => tree[1].windows.map((w) => w.clients.join()).join('|') === 'tmux-2|tmux');

  // A move inside the second cell's tmux (prefix n) is followed, named by the real session.
  const groupB = clientOf(tty2).split(':')[0];
  tmux('switch-client', '-c', tty2, '-t', `=${groupB}:1`);
  await until(() => tree[1].windows.find((w) => w.index === 1).clients.join() === 'tmux,tmux-2');
  assert.deepStrictEqual([hub.clients.get('tmux-2').session, hub.clients.get('tmux-2').window], ['repo-b', 1]);

  // An unknown window fails without leaving a group behind.
  await assert.rejects(hub.selectWindow('repo-a', 7, 'tmux-2'), /unknown window/);
  await assert.rejects(hub.selectWindow('repo-a', 0, 'btop'), /not a tmux terminal/);
  // A window that went between the last poll and the click: the group made for the switch goes again.
  tmux('new-window', '-t', 'repo-a:5');
  await hub.refresh();
  tmux('kill-window', '-t', '=repo-a:5');
  await assert.rejects(hub.selectWindow('repo-a', 5, 'tmux-2'), /switch-client failed/);
  assert.deepStrictEqual(groups(), [groupB]);
  assert.strictEqual(clientOf(tty2), `${groupB}:1`);

  // Closing the cell ends its client and its group; the first cell keeps going.
  hub.kill('tmux-2');
  await until(() => clients().length === 1 && !groups().length);
  assert.strictEqual(clientOf(tty1), 'repo-b:1');
  assert.ok(!hub.clients.has('tmux-2'));
  await until(() => tree[1].windows.every((w) => !w.clients.includes('tmux-2')));

  // A new second cell starts a fresh client and group.
  await hub.selectWindow('repo-a', 1, 'tmux-2');
  const tty3 = await until(() => hub.clients.get('tmux-2').tty);
  await until(() => /^repo-a__wa[0-9a-f]{8}:1$/.test(clientOf(tty3)));

  // The project's session is killed: the cell's client ends and its group does not keep the windows alive.
  const exits = [];
  hub.on('exit', (id, info) => exits.push([id, info.reconnect]));
  tmux('kill-session', '-t', '=repo-a');
  await until(() => !groups().length && !hub.clients.has('tmux-2'));
  assert.ok(exits.some(([id, again]) => id === 'tmux-2' && again === false), 'the page hears the cell closed');
  assert.ok(!sessions().includes('repo-a'));
  assert.strictEqual(clientOf(tty1), 'repo-b:1', 'the first cell is untouched');
  hub.close();
  await until(() => !groups().length);
});
