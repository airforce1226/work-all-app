'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { GitLab } = require('../lib/gitlab');

test('a failed request names the network cause, never the URL or token', async () => {
  const fail = (cause) => async () => { const e = new TypeError('fetch failed https://x/api/v4/user?private_token=t'); e.cause = cause; throw e; };
  const g = new GitLab('https://git.example.com', 'secret', fail({ code: 'ENOTFOUND' }));
  await assert.rejects(g.get('/user'), (e) => /GitLab connection failed \(ENOTFOUND\)/.test(e.message) && !/secret|private_token/.test(e.message));
  const h = new GitLab('https://git.example.com', 'secret', fail(undefined));
  await assert.rejects(h.get('/user'), (e) => e.message === 'GitLab connection failed; check status before repeating a write');
  const n = new GitLab('https://git.example.com', 'secret', async () => { throw new Error('net::ERR_PROXY_CONNECTION_FAILED'); });
  await assert.rejects(n.get('/user'), /\(net::ERR_PROXY_CONNECTION_FAILED\)/);
});
