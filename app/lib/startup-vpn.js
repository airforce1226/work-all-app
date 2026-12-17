'use strict';

const net = require('node:net');
const { isLocal } = require('./remote');

// Only the internal edition's work server needs the company VPN. Its first-run account setup uses it too.
function target(edition, profile) {
  if (edition.edition !== 'internal') return null;
  const server = edition.server;
  if (!profile) return server;
  if (isLocal(profile) || !profile.ssh) return null;
  const { host, port } = profile.ssh;
  return typeof host === 'string' && host.toLowerCase() === server.host.toLowerCase() && Number(port || 22) === server.port ? server : null;
}

// Test only the configured TCP port. Full host-key verification and authentication still belong to SSH.
function reachable({ host, port }, timeoutMs = 700) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (ok) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

module.exports = { target, reachable };
