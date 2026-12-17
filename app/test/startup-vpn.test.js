'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { Hub } = require('../lib/hub');
const { target, reachable } = require('../lib/startup-vpn');

const server = { host: 'work.example', port: 22 };
const internal = { edition: 'internal', server };

test('preflight follows the configured internal work server and first-run setup', () => {
  assert.equal(target(internal), server);
  assert.equal(target(internal, { ssh: { host: 'WORK.EXAMPLE' } }), server);
  assert.equal(target(internal, { ssh: { ...server, port: 2222 } }), null);
  assert.equal(target(internal, { ssh: { host: 'other.example' } }), null);
  assert.equal(target(internal, { kind: 'local', ssh: server }), null);
  assert.equal(target({ edition: 'external' }, { ssh: server }), null);
});

test('a real TCP check sees the listener and a closed port', async () => {
  const listener = net.createServer((socket) => socket.end());
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const endpoint = { host: '127.0.0.1', port: listener.address().port };
  try { assert.equal(await reachable(endpoint), true); }
  finally { await new Promise((resolve) => listener.close(resolve)); }
  assert.equal(await reachable(endpoint), false);
});

test('a blocked work server is reported before SSH, then VPN wakes the waiting poll', { timeout: 3000 }, async (t) => {
  let online = false;
  let probes = 0;
  let refreshes = 0;
  const hub = new Hub({ ssh: { ...server, user: 'tester' } }, {
    connectTimeout: 3,
    pollMs: 60_000,
    probeConnection: async () => { probes++; return online; },
  });
  t.after(() => hub.close());
  const states = [];
  let watches = 0;
  hub.watchNotify = () => { watches++; };
  hub.on('status', (state) => states.push(state));
  let entered;
  let complete;
  const enteredRefresh = new Promise((resolve) => { entered = resolve; });
  const doneRefresh = new Promise((resolve) => { complete = resolve; });
  hub.refresh = async () => {
    refreshes++;
    entered();
    await doneRefresh;
    hub.firstPoll = false;
  };

  await hub.poll();
  assert.equal(states.length, 1);
  assert.equal(states[0].ok, false);
  assert.equal(states[0].error, 'work-server-offline');
  assert.equal(refreshes, 0, 'no SSH attempt while the probe says the route is down');
  assert.equal(watches, 0, 'the notification connection waits for the route as well');
  assert.equal(hub.firstPoll, true, 'the initial server setup still has to run once connected');

  online = true;
  const nextState = once(hub, 'status');
  hub.retryConnection();
  await enteredRefresh;
  hub.retryConnection();
  await nextTurn();
  assert.equal(refreshes, 1, 'a second wake does not overlap an active poll');
  assert.equal(probes, 2);
  complete();
  assert.deepEqual(await nextState, [{ ok: true }]);
  assert.equal(watches, 1);
});

test('an established work server control channel can poll without a fresh TCP probe', async (t) => {
  const hub = new Hub({ ssh: { ...server, user: 'tester' } }, {
    probeConnection: () => assert.fail('the running channel does not need a second connection'),
  });
  t.after(() => hub.close());
  hub.firstPoll = false;
  hub.control.proc = { kill() {} };
  hub.refresh = async () => {};
  hub.watchNotify = () => {};
  const nextState = once(hub, 'status');
  await hub.poll();
  assert.deepEqual(await nextState, [{ ok: true }]);
});
