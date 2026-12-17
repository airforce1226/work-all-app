'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { monthlyUsage } = require('../lib/ai-flow');

const connection = { origin: 'https://ai.example.test', token: 'work-all-device-credential' };
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

test('reads the current settled Code Agent month with the device token', async () => {
  const usage = await monthlyUsage(connection, (url, options) => {
    assert.equal(url, 'https://ai.example.test/api/v1/code-agents/usage/monthly');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer work-all-device-credential');
    assert.equal(options.redirect, 'error');
    return json({ month: '2026-12', cost_krw: '123.4567', extra: 'ignored' });
  });
  assert.deepEqual(usage, { month: '2026-12', amountKrw: 123.4567 });
});

test('reports zero spend and rejects unavailable, unauthorized, or malformed totals', async () => {
  assert.deepEqual(await monthlyUsage(connection, () => json({ month: '2027-01', cost_krw: '0' })),
    { month: '2027-01', amountKrw: 0 });
  for (const value of [null, {}, { month: '2026-13', cost_krw: '0' },
    { month: '2026-12', cost_krw: '-1' }, { month: '2026-12', cost_krw: null }]) {
    await assert.rejects(monthlyUsage(connection, () => json(value)), /응답/);
  }
  await assert.rejects(monthlyUsage(connection, () => json({}, 404)), /응답/);
  await assert.rejects(monthlyUsage(connection, () => json({}, 401)), /이용 권한/);
});
