'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const S = require('../lib/ai-flow-server');
const flow = require('../lib/ai-flow');
const P = require('../lib/phone');

const ORIGIN = 'https://flow.example.test';
const TOKEN = 'device-token-'.padEnd(40, 'x');
const LATER = new Date(Date.now() + 86_400_000).toISOString();
const mode = (file) => fs.statSync(file).mode & 0o777;
const tempHome = (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ai-flow-server-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
};
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
// A stand-in AI Flow: /connection, /session and /usage/monthly as aps-ai answers them.
function fakeFlow({ models, cost = '1234.5', fail = false } = {}) {
  const asked = [];
  const fetchImpl = async (url, init) => {
    const endpoint = new URL(url).pathname.replace('/api/v1/code-agents', '');
    asked.push({ endpoint, auth: init.headers.Authorization, body: init.body && JSON.parse(init.body) });
    if (fail) return json({}, 503);
    if (endpoint === '/connection') return json({ client: 'work-all', models: models() });
    if (endpoint === '/session') return json({ access_token: 'session-token-'.padEnd(40, 's'), expires_at: LATER });
    if (endpoint === '/usage/monthly') return json({ month: '2026-12', cost_krw: cost });
    return json({}, 404);
  };
  return { fetchImpl, asked };
}

test('the server link is kept only in the account home: file 0600 in a 0700 folder, expired or linked files are not read', (t) => {
  const home = tempHome(t);
  // The agents' profile folders may have made ~/.work-all/ai-flow with the umask's mode before.
  fs.mkdirSync(path.join(home, '.work-all', 'ai-flow'), { recursive: true, mode: 0o755 });
  fs.chmodSync(path.join(home, '.work-all', 'ai-flow'), 0o755);
  S.writeLink(home, { origin: `${ORIGIN}/`, token: TOKEN, expiresAt: LATER });
  assert.equal(mode(S.tokenFile(home)), 0o600);
  assert.equal(mode(path.dirname(S.tokenFile(home))), 0o700);
  assert.deepEqual(S.readLink(home), { origin: ORIGIN, token: TOKEN, expiresAt: LATER });
  assert.deepEqual(fs.readdirSync(path.dirname(S.tokenFile(home))), ['token.json'], 'no temp file left');
  assert.equal(S.readLink(home, Date.parse(LATER) + 1), null, 'expired');
  assert.throws(() => S.writeLink(home, { origin: 'http://flow.example.test', token: TOKEN, expiresAt: LATER }), /HTTPS/);
  assert.throws(() => S.writeLink(home, { origin: ORIGIN, token: 'short', expiresAt: LATER }));

  const other = path.join(home, 'elsewhere.json');
  fs.writeFileSync(other, JSON.stringify({ origin: ORIGIN, token: TOKEN, expiresAt: LATER }));
  fs.rmSync(S.tokenFile(home));
  fs.symlinkSync(other, S.tokenFile(home));
  assert.equal(S.readLink(home), null, 'a link is not followed');
  fs.rmSync(S.tokenFile(home));
  S.writeLink(home, { origin: ORIGIN, token: TOKEN, expiresAt: LATER });
  S.removeLink(home);
  assert.equal(fs.existsSync(S.tokenFile(home)), false);
  S.removeLink(home); // nothing there: no error
});

const own = typeof process.getuid === 'function' ? process.getuid() : null;

test('the AI Flow address: the server file first, then the link, then what a PC left; the script leaves the address only', (t) => {
  const home = tempHome(t);
  const site = path.join(home, 'site-ai-flow.json');
  assert.equal(S.originHint(home, site, own), '');
  const script = S.originScript('https://pc.example.test/');
  assert.doesNotMatch(script, /token/i);
  assert.match(script, /^\(umask 077; .*\)\n$/s, 'a subshell');
  // The control shell runs a script in { ... }: its umask must be the same after.
  const after = execFileSync('/bin/sh', ['-c', `umask 022; { ${script} }; umask`], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  assert.equal(after.trim(), '0022');
  assert.equal(mode(S.originFile(home)), 0o600);
  assert.equal(mode(path.dirname(S.originFile(home))), 0o700);
  assert.equal(S.originHint(home, site, own), 'https://pc.example.test');
  S.writeLink(home, { origin: ORIGIN, token: TOKEN, expiresAt: LATER });
  assert.equal(S.originHint(home, site, own), ORIGIN);
  fs.writeFileSync(site, JSON.stringify({ origin: 'https://site.example.test' }));
  assert.equal(S.originHint(home, site, own), 'https://site.example.test');
  assert.equal(S.originHint(home, site), ORIGIN, 'a server file not owned by root is not read');
  fs.renameSync(site, `${site}.real`);
  fs.symlinkSync(`${site}.real`, site);
  assert.equal(S.originHint(home, site, own), ORIGIN, 'nor a link');
  for (const bad of ['http://x.example.test', "https://x.example.test/'; rm -rf ~; '", 'https://user@x.example.test']) {
    assert.throws(() => S.originScript(bad));
  }
});

// A stand-in AI Flow for the device-code approval: approve(true|false) answers the next token polls.
function fakePairing() {
  const state = { answer: 'pending', started: [] };
  const fetchImpl = async (url, init) => {
    const endpoint = new URL(url).pathname.replace('/api/v1/code-agents', '');
    const body = JSON.parse(init.body || '{}');
    if (endpoint === '/device/start') {
      state.started.push({ origin: new URL(url).origin, name: body.name });
      return json({ device_code: `device-code-${state.started.length}`.padEnd(40, 'd'), user_code: `ABCD-EFG${state.started.length}`, expires_in: 900, interval: 1 });
    }
    if (endpoint === '/device/token') {
      if (state.answer === 'down') return json({}, 503);
      if (state.answer === 'approved') return json({ status: 'approved', access_token: TOKEN, expires_at: LATER });
      if (state.answer === 'not_approved') return json({ status: 'denied', reason: 'not_approved', access_token: null, expires_at: null });
      return json({ status: state.answer });
    }
    return json({}, 404);
  };
  return { state, fetchImpl };
}
const tick = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 10; i++) await tick(); };

test('linking from the phone: the code at once, the token saved on approval under the server device name', async (t) => {
  const home = tempHome(t);
  const { state, fetchImpl } = fakePairing();
  const ai = S.createServerAiFlow({ home, siteFile: path.join(home, 'none.json'), siteOwner: own, fetchImpl, wait: tick });
  t.after(() => ai.close());
  assert.deepEqual(ai.status(), { linked: false, origin: '', fixed: false, canLink: true, canUnlink: false, pairing: null, error: null });
  await assert.rejects(ai.link({}), /HTTPS 주소/);
  const started = await ai.link({ origin: ORIGIN });
  assert.deepEqual(started, { code: 'ABCD-EFG1', url: `${ORIGIN}/me/code-agents?code=ABCD-EFG1`, warning: null });
  assert.deepEqual(state.started, [{ origin: ORIGIN, name: S.DEVICE_NAME }]);
  assert.equal(mode(S.pairingFile(home)), 0o600);
  await settle();
  assert.deepEqual(ai.status().pairing, { code: started.code, url: started.url }, 'still pending');
  state.answer = 'down';
  await settle();
  assert(ai.status().pairing, 'AI Flow failing for a moment ends nothing');
  state.answer = 'approved';
  await settle();
  assert.deepEqual(ai.status(), { linked: true, origin: ORIGIN, fixed: false, canLink: true, canUnlink: true, pairing: null, error: null });
  assert.equal(S.readLink(home).token, TOKEN);
  assert.equal(mode(S.tokenFile(home)), 0o600);
  assert.equal(fs.existsSync(S.pairingFile(home)), false);

  state.answer = 'pending';
  await ai.link({ origin: ORIGIN });
  state.answer = 'denied';
  await settle();
  assert.match(ai.status().error, /승인하지 않았습니다/, 'a refusal is said once');
  assert.equal(ai.status().error, null);
  assert.equal(S.readLink(home).token, TOKEN, 'the saved link stays');

  state.answer = 'pending';
  await ai.link({ origin: ORIGIN });
  state.answer = 'not_approved';
  await settle();
  assert.match(ai.status().error, /코드 에이전트 사용 승인이 필요합니다\. 신청하고 관리자 승인을 받은 뒤 다시 연결하세요\./, 'the phone says the approval is needed');

  assert.equal(ai.unlink(), true);
  assert.equal(fs.existsSync(S.tokenFile(home)), false);
  assert.equal(ai.status().linked, false);
});

test('an approval outlives the connection: the next one of the account sees it and saves the link; expiry ends it', async (t) => {
  const home = tempHome(t);
  const { state, fetchImpl } = fakePairing();
  const opts = { home, siteFile: path.join(home, 'none.json'), siteOwner: own, fetchImpl, wait: tick };
  const first = S.createServerAiFlow({ ...opts, pid: process.pid });
  const started = await first.link({ origin: ORIGIN });
  first.close(); // the VPN dropped
  await settle();
  // The phone reconnects: a new process of the same account (its own pid).
  const second = S.createServerAiFlow({ ...opts, pid: process.pid + 1 });
  t.after(() => second.close());
  assert.deepEqual(second.status().pairing, { code: started.code, url: started.url });
  state.answer = 'approved';
  await settle();
  assert.equal(second.status().linked, true);
  assert.equal(S.readLink(home).token, TOKEN);

  let clock = Date.now();
  state.answer = 'pending';
  const third = S.createServerAiFlow({ ...opts, now: () => clock });
  t.after(() => third.close());
  await third.link({ origin: ORIGIN });
  assert(JSON.parse(fs.readFileSync(S.pairingFile(home), 'utf8')).expiresAt <= clock + 600_000, 'at most 600 s');
  clock += 601_000;
  assert.match(third.status().error, /시간이 지났습니다/);
  assert.equal(third.status().pairing, null);
});

test('a link that cannot be saved ends the approval with a reason, never an unhandled rejection', async (t) => {
  const home = tempHome(t);
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const { state, fetchImpl } = fakePairing();
  const ai = S.createServerAiFlow({ home, siteFile: path.join(home, 'none.json'), siteOwner: own, fetchImpl, wait: tick });
  t.after(() => ai.close());
  await ai.link({ origin: ORIGIN });
  fs.mkdirSync(S.tokenFile(home)); // token.json cannot be replaced
  state.answer = 'approved';
  await settle();
  const st = ai.status();
  assert.equal(st.linked, false);
  assert.ok(st.error, 'the reason is said');
  assert.deepEqual(unhandled, []);
});

test('the server address wins over a typed one; a typed host other than the PC one is warned about', async (t) => {
  const home = tempHome(t);
  const site = path.join(home, 'site-ai-flow.json');
  const { state, fetchImpl } = fakePairing();
  const ai = S.createServerAiFlow({ home, siteFile: site, siteOwner: own, fetchImpl, wait: tick });
  t.after(() => ai.close());
  execFileSync('/bin/sh', ['-c', S.originScript(ORIGIN)], { env: { ...process.env, HOME: home } });
  assert.equal((await ai.link({ origin: ORIGIN })).warning, null);
  const other = await ai.link({ origin: 'https://other.example.test' });
  assert.match(other.warning, /flow\.example\.test/);
  assert.equal(state.started.at(-1).origin, 'https://other.example.test');
  fs.writeFileSync(site, JSON.stringify({ origin: 'https://site.example.test' }));
  assert.equal(ai.status().fixed, true);
  const fixed = await ai.link({ origin: 'https://other.example.test' });
  assert.equal(state.started.at(-1).origin, 'https://site.example.test', 'the typed address is ignored');
  assert.equal(fixed.warning, null);
});

test('starts on AI Flow take only an approved model of that agent; the cost goes with 사용량', async (t) => {
  const home = tempHome(t);
  let list = [{ alias: 'sonnet', display_name: 'Claude Sonnet', clients: ['claude'] }, { alias: 'gpt', display_name: 'GPT', clients: ['codex'] }];
  const { fetchImpl, asked } = fakeFlow({ models: () => list });
  const ai = S.createServerAiFlow({ home, siteFile: path.join(home, 'none.json'), siteOwner: own, fetchImpl });
  await assert.rejects(ai.models(), /먼저 연결/);
  assert.equal(await ai.monthly(), null, 'not linked: no cost line');
  await assert.rejects(ai.pick('claude', 'sonnet'), /먼저 연결/);
  S.writeLink(home, { origin: ORIGIN, token: TOKEN, expiresAt: LATER });

  const picked = await ai.pick('claude', 'sonnet');
  assert.deepEqual(picked, { connection: { origin: ORIGIN, token: TOKEN, expiresAt: LATER }, model: 'sonnet', modelName: 'Claude Sonnet' });
  await assert.rejects(ai.pick('codex', 'sonnet'), /쓸 수 없습니다/, 'a Claude model does not start Codex');
  await assert.rejects(ai.pick('shell', 'sonnet'), /다시 골라/);
  await assert.rejects(ai.pick('claude', '../x y'), /다시 골라/);
  await assert.rejects(ai.pick('claude', 42), /다시 골라/);
  list = [...list, { alias: 'opus', display_name: 'Claude Opus', clients: ['claude'] }];
  assert.equal((await ai.pick('claude', 'opus')).model, 'opus', 'a model approved since the last read is read again');
  assert.match(await ai.sessionToken(picked, 'claude'), /^session-token-/);
  assert(asked.every((a) => a.auth === `Bearer ${TOKEN}`));
  assert.deepEqual(asked.find((a) => a.endpoint === '/session').body, { client: 'claude' });

  assert.deepEqual(await ai.monthly(), { month: '2026-12', amountKrw: 1234.5 });
  const reads = asked.filter((a) => a.endpoint === '/usage/monthly').length;
  await ai.monthly();
  assert.equal(asked.filter((a) => a.endpoint === '/usage/monthly').length, reads, 'kept a while');
  const down = S.createServerAiFlow({ home, fetchImpl: fakeFlow({ models: () => list, fail: true }).fetchImpl });
  assert.deepEqual(await down.monthly(), { unavailable: true });
});

test('the phone protocol: provider and model pass through, anything else is dropped; views keep their shape', () => {
  assert.deepEqual(P.aiFlowPick({ provider: 'ai-flow', model: 'sonnet' }), { provider: 'ai-flow', model: 'sonnet' });
  assert.deepEqual(P.aiFlowPick({ provider: 'ai-flow', model: '$(rm -rf ~)' }), { provider: 'ai-flow', model: '' });
  assert.deepEqual(P.aiFlowPick({ provider: 'ai-flow', model: 7 }), { provider: 'ai-flow', model: '' });
  assert.deepEqual(P.aiFlowPick({ provider: 'other', model: 'sonnet' }), {});
  assert.deepEqual(P.aiFlowPick({}), {});
  assert.deepEqual(P.aiFlowModelsView([{ alias: 'sonnet', displayName: 'Claude Sonnet', clients: ['claude', 'x'] },
    { alias: 'bad alias', displayName: 'x', clients: ['claude'] }, { alias: 'none', clients: ['work-all'] }]),
  { models: [{ alias: 'sonnet', name: 'Claude Sonnet', clients: ['claude'] }] });
  const u = { at: 5, r: { results: [] } };
  assert.equal(P.usageView(u).aiFlow, null);
  assert.deepEqual(P.usageView({ ...u, aiFlow: { month: '2026-12', amountKrw: 900 } }).aiFlow, { month: '2026-12', amountKrw: 900 });
  assert.deepEqual(P.usageView({ ...u, aiFlow: { unavailable: true } }).aiFlow, { unavailable: true });
  assert.equal(P.usageView({ ...u, aiFlow: { month: '12', amountKrw: 900 } }).aiFlow, null);
  assert.deepEqual(P.aiFlowStatusView({ linked: 1, origin: ORIGIN, canLink: true, pairing: { code: 'A', url: 'u' }, token: TOKEN }),
    { linked: true, origin: ORIGIN, fixed: false, canLink: true, canUnlink: false, pairing: { code: 'A', url: 'u' }, error: null }, 'no token leaves');
});

test('a split start on AI Flow: the window index only, never with here or a source; the pane or the reason comes back', () => {
  const base = { session: 'alpha', kind: 'claude', model: 'sonnet', origin: ORIGIN, token: TOKEN, profile: 'a'.repeat(24) };
  assert.match(flow.launchScript({ ...base, split: 2 }), /split_pane/);
  assert.doesNotMatch(flow.launchScript({ ...base }), /def split_pane/);
  assert.throws(() => flow.launchScript({ ...base, split: -1 }));
  assert.throws(() => flow.launchScript({ ...base, split: 1, here: 1 }));
  assert.throws(() => flow.launchScript({ ...base, split: '1' }));
  assert.equal(flow.paneOf('noise\nWA_PANE=%31\n'), '%31');
  assert.throws(() => flow.paneOf('WA_AI_FLOW_ERR=full\n'), /칸을 8개까지/);
  assert.throws(() => flow.paneOf('WA_AI_FLOW_ERR=small\n'), /너무 작아/);
  assert.throws(() => flow.paneOf(''), /열 수 없습니다/);
});
