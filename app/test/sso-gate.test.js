'use strict';
// SSO first login: server/wa-gate `sso` -> server/wa-account gate-sso in its dry mode, against a fake OIDC server
// on 127.0.0.1 (discovery, token, userinfo). Nothing here reaches a real SSO server or changes the system: the
// dry mode prints useradd and the rest, and writes its records into test folders.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const server = path.join(__dirname, '..', '..', 'server');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sso-'));

const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIR4U1b4aP3oYmOCULh5x9PCk3ykgKBWnoPTtWoViGDP me@pc';
const CLIENT = 'workall-test-client';
const SECRET = 'Sec-ret-0123456789-abcdefghijklmnop';
const GROUP = 'wa-sso-test-group';
const SUB = 'f1e2d3c4b5a6978877665544332211aa';
const CODE = 'authcode-0123456789abcdefABCDEF';
const VERIFIER = 'pkce-verifier_0123456789.abcdefghijklmnopqrstuvwxyz~ABCDEFG';
const ACCESS = 'access-token-ZYXWVUTSRQPONMLKJIHGFEDCBA9876543210';
const REDIRECT = 'http://127.0.0.1:53682/callback';

let base = '';
let ISS = '';
let scene = {};
const seen = [];
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims) => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}.c2lnbmF0dXJl`;
let lastIdToken = '';

function reset(over = {}) {
  const now = Math.floor(Date.now() / 1000);
  scene = {
    discovery: {},
    claims: { iss: ISS, aud: CLIENT, azp: CLIENT, sub: SUB, exp: now + 300, iat: now, auth_time: now },
    userinfo: { sub: SUB, preferred_username: 'Hong.Gil-Dong@aps.example', name: '홍길동', email: 'hong@aps.example', groups: ['others', GROUP] },
    tokenError: null,
    ...over,
  };
}

const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && req.url === '/application/o/work-all/.well-known/openid-configuration') {
      return send(200, { issuer: ISS, token_endpoint: `${base}/application/o/token/`, userinfo_endpoint: `${base}/application/o/userinfo/`, ...scene.discovery });
    }
    if (req.method === 'POST' && req.url === '/application/o/token/') {
      if (scene.tokenError) return send(scene.tokenError === 'invalid_client' ? 401 : 400, { error: scene.tokenError });
      lastIdToken = jwt(scene.claims);
      return send(200, { access_token: ACCESS, token_type: 'Bearer', expires_in: 300, id_token: lastIdToken });
    }
    if (req.method === 'GET' && req.url === '/application/o/userinfo/') {
      if (req.headers.authorization !== `Bearer ${ACCESS}`) return send(401, { error: 'invalid_token' });
      return send(200, scene.userinfo);
    }
    return send(404, {});
  });
});

test.before(async () => {
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${fake.address().port}`;
  ISS = `${base}/application/o/work-all/`;
});
test.after(() => { fake.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

// A fresh test folder: requests and rate limits, 24 h records and SSO links, homes, and the SSO settings.
let n = 0;
function folder({ config } = {}) {
  const dir = path.join(tmp, `t${++n}`);
  for (const d of ['req', 'state', 'homes']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const conf = path.join(dir, 'sso.json');
  fs.writeFileSync(conf, JSON.stringify(config || { issuer: ISS, clientId: CLIENT, clientSecret: SECRET, group: GROUP }), { mode: 0o600 });
  fs.chmodSync(conf, 0o600);
  return {
    dir, conf, homes: path.join(dir, 'homes'), links: path.join(dir, 'state', 'sso'),
    env: { WA_ACCOUNT_DRY: '1', SUDO_USER: 'wa-gate', WA_ACCOUNT_REQ_DIR: path.join(dir, 'req'), WA_ACCOUNT_STATE_DIR: path.join(dir, 'state'),
      WA_ACCOUNT_HOME_ROOT: path.join(dir, 'homes'), WA_ACCOUNT_SSO_CONFIG: conf, WA_ACCOUNT_AGENT_SETUP: path.join(dir, 'no-agent-setup.sh'),
      WA_ACCOUNT_NOW: '1800000000' },
  };
}

function runp(cmd, args, input, env) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env } });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
    p.stdin.end(input);
  });
}

const body = (over = {}) => ({ code: CODE, verifier: VERIFIER, redirect: REDIRECT, pubkey: PUB, ...over });
// wa-account gate-sso itself (the DRY: lines show what a real run would do); site-sso the same way.
const account = (f, over = {}, env = {}, cmd = 'gate-sso') => runp('bash', [path.join(server, 'wa-account'), cmd],
  JSON.stringify({ ...body(over), from: '192.0.2.60' }), { ...f.env, ...env });
// site-sso as the root helper runs it: straight, not through sudo (the dry mode: SUDO_USER empty).
const site = (f, over = {}, env = {}) => account(f, over, { SUDO_USER: '', ...env }, 'site-sso');
// The whole way in, as the PC sees it: wa-gate's verb and its one JSON line.
async function gate(f, b = body(), env = {}, verb = 'sso') {
  const r = await runp('python3', [path.join(server, 'wa-gate')], typeof b === 'string' ? b : JSON.stringify(b),
    { ...f.env, SSH_ORIGINAL_COMMAND: verb, SSH_CLIENT: '192.0.2.60 51234 22', WA_GATE_TEST_ACCOUNT: `bash ${path.join(server, 'wa-account')}`, ...env });
  const lines = r.out.trim().split('\n');
  assert.strictEqual(lines.length, 1, `one line: ${r.out}${r.err}`);
  return { code: r.code, out: JSON.parse(lines[0]), raw: r.out + r.err };
}
const answer = (out) => JSON.parse(out.split('\n').find((l) => l.startsWith('{')));
const dryLines = (out) => out.split('\n').filter((l) => l.startsWith('DRY: '));
function noSecrets(text) {
  for (const s of [SECRET, CODE, VERIFIER, ACCESS, Buffer.from(`${CLIENT}:${SECRET}`).toString('base64')]) assert.ok(!text.includes(s), `leaked ${s.slice(0, 6)}...`);
  if (lastIdToken) assert.ok(!text.includes(lastIdToken.split('.')[1]), 'leaked the id_token');
}

test('a first SSO login makes the account as approve does, key only, and links it to the SSO subject', async () => {
  reset();
  const f = folder();
  const from = seen.length;
  const r = await account(f);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(answer(r.out), { user: 'hong_gil_dong', name: '홍길동', created: true });
  const dry = dryLines(r.out);
  const at = (re) => dry.findIndex((l) => re.test(l));
  const home = path.join(f.homes, 'hong_gil_dong');
  const steps = [
    new RegExp(`^DRY: useradd -m -d ${home} -K HOME_MODE=0750 -s /bin/bash -G workshare,users,wa-user hong_gil_dong$`),
    new RegExp(`^DRY: runuser -u hong_gil_dong -- mkdir -m 0750 ${home}/project `),
    new RegExp(`^DRY: runuser -u hong_gil_dong -- authorized_keys ${PUB}$`),
    /^DRY: usermod -p \* hong_gil_dong$/,
    /^DRY: logger -t wa-account wa-gate sso hong_gil_dong: created \(from 192\.0\.2\.60\)$/,
  ].map(at);
  assert.ok(steps.every((i) => i >= 0), dry.join('\n'));
  assert.deepStrictEqual([...steps].sort((a, b) => a - b), steps, 'useradd, folders and key, then the password, then the log line');
  assert.ok(!dry.some((l) => /chpasswd|chage|usermod -L|usermod -p !|record /.test(l)), 'no password, no 24 h window, not locked');
  assert.match(r.out, /^agent-setup=skipped$/m);
  // The link: root's own file (here the caller's), 0600, in a 0700 folder, with the subject.
  const link = path.join(f.links, 'hong_gil_dong');
  assert.strictEqual(fs.statSync(link).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(f.links).mode & 0o777, 0o700);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(link, 'utf8')), { sub: SUB, uid: '', linked: 1800000000 });
  assert.ok(!fs.existsSync(path.join(f.dir, 'state', 'hong_gil_dong')), 'no 24 h record');
  // The token call: client_secret_basic, the code, the PKCE verifier and the PC's redirect; no secret in the body.
  const calls = seen.slice(from);
  assert.deepStrictEqual(calls.map((c) => `${c.method} ${c.url}`), ['GET /application/o/work-all/.well-known/openid-configuration', 'POST /application/o/token/', 'GET /application/o/userinfo/']);
  const tok = calls[1];
  assert.strictEqual(tok.headers.authorization, `Basic ${Buffer.from(`${CLIENT}:${SECRET}`).toString('base64')}`);
  assert.deepStrictEqual(Object.fromEntries(new URLSearchParams(tok.body)), { grant_type: 'authorization_code', code: CODE, redirect_uri: REDIRECT, code_verifier: VERIFIER });
  assert.strictEqual(calls[2].headers.authorization, `Bearer ${ACCESS}`);
  noSecrets(r.out + r.err);

  const g = await gate(folder());
  assert.strictEqual(g.code, 0, g.raw);
  assert.deepStrictEqual(g.out, { user: 'hong_gil_dong', name: '홍길동', created: true });
  noSecrets(g.raw);
});

test('a person outside the configured group, or without a usable name, is sent to 관리자에게 계정 요청', async () => {
  for (const userinfo of [{ groups: ['others'] }, { groups: undefined }, { groups: `${GROUP}` }]) {
    reset();
    scene.userinfo = { ...scene.userinfo, ...userinfo };
    const f = folder();
    const r = await account(f);
    assert.strictEqual(r.code, 1, JSON.stringify(userinfo));
    assert.match(r.err, /대상이 아닙니다\. 관리자에게 계정 요청을 이용하세요/);
    assert.ok(!/useradd/.test(r.out));
    assert.ok(!fs.existsSync(f.links), 'no link');
    noSecrets(r.out + r.err);
  }
  // A department instead of (or beside) the group: the team kept by department gets in by its department claim.
  const DEP = '전략팀';
  for (const [config, userinfo, ok] of [
    [{ department: DEP }, { groups: [], department: DEP }, true],
    [{ department: DEP }, { groups: [GROUP], department: '다른팀' }, false],
    [{ department: DEP }, { groups: [GROUP], department: ` ${DEP} ` }, true], // the claim's spaces trimmed
    [{ group: GROUP, department: DEP }, { groups: ['others'], department: DEP }, true],
    [{ group: GROUP, department: DEP }, { groups: [GROUP], department: '' }, true],
    [{ group: GROUP, department: DEP }, { groups: ['others'], department: ['x'] }, false],
  ]) {
    reset();
    scene.userinfo = { ...scene.userinfo, ...userinfo };
    const g = await gate(folder({ config: { issuer: ISS, clientId: CLIENT, clientSecret: SECRET, ...config } }));
    assert.strictEqual(g.code, ok ? 0 : 1, JSON.stringify([config, userinfo, g.raw]));
    if (!ok) assert.match(g.out.error, /대상이 아닙니다/);
  }
  // \u212A (KELVIN SIGN) lowercases to an ASCII k: non-ASCII is refused before lowercasing.
  for (const preferred of ['1abc', 'x', 'kim new', '김신입', 'root', 'docker@aps.example', undefined, '\u212Aimsso', 'kim\u0130', 'ｋｉｍ']) {
    reset();
    scene.userinfo = { ...scene.userinfo, preferred_username: preferred };
    const g = await gate(folder());
    assert.strictEqual(g.code, 1, String(preferred));
    assert.match(g.out.error, /서버 계정 이름.*관리자에게 계정 요청을 이용하세요/, String(preferred));
  }
});

test('the id_token must name this issuer and client, be current, and match the userinfo subject', async () => {
  const now = Math.floor(Date.now() / 1000);
  const bad = [{ iss: 'https://evil.example/application/o/work-all/' }, { iss: undefined }, { aud: 'other-client' }, { aud: ['other-client'] }, { aud: undefined },
    { azp: 'other-client' }, { exp: now - 61 }, { exp: undefined }, { exp: String(now + 300) }, { iat: now + 3600 }, { sub: undefined }];
  for (const over of bad) {
    reset();
    scene.claims = { ...scene.claims, ...over };
    const f = folder();
    const r = await account(f);
    assert.strictEqual(r.code, 1, JSON.stringify(over));
    assert.match(r.err, /SSO 로그인 정보가 올바르지 않습니다/, JSON.stringify(over));
    assert.ok(!/useradd/.test(r.out));
    noSecrets(r.out + r.err);
  }
  reset();
  scene.claims = { ...scene.claims, aud: ['other-client', CLIENT] };
  assert.strictEqual((await account(folder())).code, 0, 'aud may be a list with this client in it');
  reset();
  scene.userinfo = { ...scene.userinfo, sub: 'someone-else' };
  const g = await gate(folder());
  assert.strictEqual(g.code, 1);
  assert.match(g.out.error, /SSO 로그인 정보가 올바르지 않습니다/);
});

test('the SSO server\'s own refusals and a discovery document that does not fit come back in Korean', async () => {
  const cases = [
    [{ tokenError: 'invalid_grant' }, /만료됐거나 이미 쓰였습니다/],
    [{ tokenError: 'invalid_client' }, /SSO 설정이 SSO 서버와 맞지 않습니다/],
    [{ discovery: { issuer: 'https://other.example/application/o/work-all/' } }, /맞지 않습니다/],
    [{ discovery: { token_endpoint: 'http://192.0.2.1/token/' } }, /맞지 않습니다/],
    [{ discovery: { userinfo_endpoint: undefined } }, /맞지 않습니다/],
  ];
  for (const [over, re] of cases) {
    reset(over);
    const g = await gate(folder());
    assert.strictEqual(g.code, 1, JSON.stringify(over));
    assert.match(g.out.error, re, JSON.stringify(over));
    noSecrets(g.raw);
  }
  // An SSO server that is not there: one short message.
  const f = folder({ config: { issuer: 'http://127.0.0.1:9/application/o/work-all/', clientId: CLIENT, clientSecret: SECRET, group: GROUP } });
  const g = await gate(f);
  assert.strictEqual(g.code, 1);
  assert.match(g.out.error, /SSO 서버에 연결하지 못했습니다/);
});

test('an account this SSO person made before takes the new key; nothing else is created', async () => {
  reset();
  scene.userinfo = { ...scene.userinfo, preferred_username: 'kimsso' };
  const f = folder();
  const users = `kimsso:1650:kimsso,workshare,users,wa-user:${f.homes}/kimsso`;
  fs.mkdirSync(f.links, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.links, 'kimsso'), JSON.stringify({ sub: SUB, uid: '1650', linked: 1700000000 }), { mode: 0o600 });
  const env = { WA_ACCOUNT_DRY_USERS: users, WA_ACCOUNT_DRY_PWFIELD: 'kimsso:*' };
  const r = await account(f, {}, env);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(answer(r.out), { user: 'kimsso', name: '홍길동', created: false });
  assert.ok(r.out.includes(`DRY: timeout 10 runuser -u kimsso -- add authorized_keys ${PUB}`), r.out);
  assert.match(r.out, /^DRY: logger -t wa-account wa-gate sso kimsso: key added \(from 192\.0\.2\.60\)$/m);
  assert.ok(!/useradd|usermod|chpasswd|agent-setup/.test(r.out), 'the account is left as it is');
  const g = await gate(f, body(), env);
  assert.strictEqual(g.code, 0, g.raw);
  assert.deepStrictEqual(g.out, { user: 'kimsso', name: '홍길동', created: false });
  noSecrets(r.out + r.err + g.raw);
});

test('an existing account without this person\'s link, a protected one and a leftover folder are refused', async () => {
  reset();
  scene.userinfo = { ...scene.userinfo, preferred_username: 'kimsso' };
  const plain = 'kimsso:1650:kimsso,workshare,users,wa-user';
  const link = (f, rec) => {
    fs.mkdirSync(f.links, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(f.links, 'kimsso'), JSON.stringify(rec), { mode: 0o600 });
  };
  const cases = [
    [null, plain],                                       // made by hand or by a request: no link
    [{ sub: 'another-person', uid: '1650' }, plain],      // someone else's SSO account
    [{ sub: SUB, uid: '1649' }, plain],                   // the name came back for a new account (another uid)
  ];
  for (const [rec, user, pw = '*'] of [...cases, [{ sub: SUB, uid: '1650' }, plain, '$6$salt$hash'], [{ sub: SUB, uid: '1650' }, plain, '']]) {
    const f = folder();
    if (rec) link(f, rec);
    // The last two: linked, but a password was set since (or the field cannot be read): not SSO's any more.
    const g = await gate(f, body(), { WA_ACCOUNT_DRY_USERS: `${user}:${f.homes}/kimsso`, WA_ACCOUNT_DRY_PWFIELD: pw ? `kimsso:${pw}` : '' });
    assert.strictEqual(g.code, 1, JSON.stringify(rec));
    assert.strictEqual(g.out.error, "이미 같은 ID(kimsso)의 서버 계정이 있습니다. 첫 화면의 '이미 작업 서버 계정이 있습니다'로 로그인하세요");
  }
  // Linked, but it has become an admin account since.
  const f = folder();
  link(f, { sub: SUB, uid: '1650' });
  const r = await account(f, {}, { WA_ACCOUNT_DRY_USERS: `kimsso:1650:kimsso,wa-user,sudo:${f.homes}/kimsso`, WA_ACCOUNT_DRY_PWFIELD: 'kimsso:*' });
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /보호된 계정이라 SSO로 쓸 수 없습니다/);
  assert.ok(!/authorized_keys/.test(r.out));
  // A real account of this host (not made by wa-account) with that name.
  const me = os.userInfo().username;
  if (/^[a-z][a-z0-9_]{1,31}$/.test(me)) {
    scene.userinfo = { ...scene.userinfo, preferred_username: me };
    const g = await gate(folder());
    assert.strictEqual(g.code, 1);
    assert.match(g.out.error, /이미 같은 ID/);
  }
  // No account, but a group or home of that name is left over.
  scene.userinfo = { ...scene.userinfo, preferred_username: 'leftover' };
  const f2 = folder();
  fs.mkdirSync(path.join(f2.homes, 'leftover'));
  const g = await gate(f2);
  assert.strictEqual(g.code, 1);
  assert.match(g.out.error, /그룹이나 폴더가 이미 서버에 있어/);
});

test('a failure after useradd removes the new account again and leaves no link', async () => {
  reset();
  const f = folder();
  const r = await account(f, {}, { WA_ACCOUNT_DRY_FAIL: 'usermod' });
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /^DRY: userdel -r hong_gil_dong$/m);
  assert.match(r.err, /계정 만들기를 마치지 못해 만든 계정 hong_gil_dong를 다시 지웠습니다/);
  assert.ok(!fs.existsSync(path.join(f.links, 'hong_gil_dong')));
});

test('an exact mobile approval binds the SSO identity to the existing account and grants a restricted key', async () => {
  reset();
  const identity = scene.userinfo.preferred_username;
  const baseConfig = { issuer: ISS, clientId: CLIENT, clientSecret: SECRET, group: GROUP };
  const config = { ...baseConfig, legacyAccounts: { [identity]: { user: 'hong_gil_dong', uid: 1650, scope: 'mobile' } } };
  const f = folder({ config });
  const env = { WA_ACCOUNT_DRY_USERS: `hong_gil_dong:1650:hong_gil_dong,sudo:${f.homes}/hong_gil_dong`,
    WA_ACCOUNT_DRY_PWFIELD: 'hong_gil_dong:$6$salt$hash' };
  const mobile = await gate(f, body(), env, 'sso-mobile');
  assert.strictEqual(mobile.code, 0, mobile.raw);
  assert.deepStrictEqual(mobile.out, { user: 'hong_gil_dong', name: '홍길동', created: false });
  const record = JSON.parse(fs.readFileSync(path.join(f.links, 'hong_gil_dong'), 'utf8'));
  assert.deepStrictEqual(record, { sub: SUB, uid: '1650', linked: 1800000000, legacyIdentity: identity });

  const direct = await account(f, { mobile: true }, env);
  assert.match(direct.out, /runuser -u hong_gil_dong -- add restricted mobile key/);
  assert.doesNotMatch(direct.out, /useradd|usermod|chpasswd|add authorized_keys/);
  const desktop = await gate(f, body({ mobile: true }), env, 'sso');
  assert.match(desktop.out.error, /휴대폰에서만 SSO/);

  fs.writeFileSync(f.conf, JSON.stringify(baseConfig));
  const normalEnv = { ...env, WA_ACCOUNT_DRY_PWFIELD: 'hong_gil_dong:*',
    WA_ACCOUNT_DRY_USERS: `hong_gil_dong:1650:hong_gil_dong,wa-user:${f.homes}/hong_gil_dong`,
    WA_ACCOUNT_NOW: '1800000061' };
  assert.match((await gate(f, body(), normalEnv)).out.error, /이미 같은 ID/);
  const phone = (await gate(f, body(), normalEnv, 'sso-mobile')).out.error;
  assert.strictEqual(phone, '이미 같은 ID(hong_gil_dong)의 서버 계정이 있습니다. 휴대폰에서 쓰려면 관리자에게 이 계정의 SSO 연결 등록을 요청하세요');
  noSecrets(direct.out + direct.err + mobile.raw);
});

test('legacy SSO rejects normalized lookalikes, a different subject, a changed UID and protected desktop access', async () => {
  reset();
  const identity = scene.userinfo.preferred_username;
  const config = { issuer: ISS, clientId: CLIENT, clientSecret: SECRET, group: GROUP,
    legacyAccounts: { [identity]: { user: 'hong_gil_dong', uid: 1650, scope: 'both' } } };
  const f = folder({ config });
  const protectedUser = `hong_gil_dong:1650:hong_gil_dong,sudo:${f.homes}/hong_gil_dong`;
  assert.match((await gate(f, body(), { WA_ACCOUNT_DRY_USERS: protectedUser })).out.error, /보호된 계정이라 PC에서/);
  assert.match((await gate(f, body(), { WA_ACCOUNT_DRY_USERS: protectedUser.replace(':1650:', ':1651:') }, 'sso-mobile')).out.error, /번호가 SSO 연결 설정과 다릅니다/);
  scene.userinfo.preferred_username = 'hong.gil-dong@aps.example';
  assert.match((await gate(f, body(), { WA_ACCOUNT_DRY_USERS: protectedUser }, 'sso-mobile')).out.error, /이미 같은 ID/);
  scene.userinfo.preferred_username = identity;
  fs.mkdirSync(f.links, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.links, 'hong_gil_dong'), JSON.stringify({ sub: 'other', uid: '1650', legacyIdentity: identity }), { mode: 0o600 });
  assert.match((await gate(f, body(), { WA_ACCOUNT_DRY_USERS: protectedUser, WA_ACCOUNT_NOW: '1800000061' }, 'sso-mobile')).out.error,
    /연결된 SSO 계정 정보가 다릅니다/);
});

test('the mobile first login creates a key-only account with no unrestricted key', async () => {
  reset();
  const f = folder();
  const r = await account(f, { mobile: true });
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(answer(r.out), { user: 'hong_gil_dong', name: '홍길동', created: true });
  assert.match(r.out, /runuser -u hong_gil_dong -- add restricted mobile key/);
  assert.doesNotMatch(r.out, /-- authorized_keys|add authorized_keys/);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(f.links, 'hong_gil_dong'), 'utf8')),
    { sub: SUB, uid: '', linked: 1800000000 });
});

test('bad body values are refused at the gate, before wa-account or the SSO server', async () => {
  reset();
  const f = folder();
  const from = seen.length;
  const bad = [
    [{ code: 'short' }, /SSO 로그인 정보/], [{ code: 'has space in it' }, /SSO 로그인 정보/], [{ code: `${CODE}\n` }, /SSO 로그인 정보/], [{ code: 'x'.repeat(1025) }, /SSO 로그인 정보/],
    [{ code: 42 }, /SSO 로그인 정보/], [{ verifier: 'v'.repeat(42) }, /SSO 로그인 정보/], [{ verifier: 'v'.repeat(129) }, /SSO 로그인 정보/], [{ verifier: `${'v'.repeat(43)}=` }, /SSO 로그인 정보/],
    [{ redirect: 'http://localhost:53682/callback' }, /SSO 로그인 정보/], [{ redirect: 'http://127.0.0.1:80/callback' }, /SSO 로그인 정보/],
    [{ redirect: 'http://127.0.0.1:1023/callback' }, /SSO 로그인 정보/], [{ redirect: 'http://127.0.0.1:70000/callback' }, /SSO 로그인 정보/],
    [{ redirect: 'https://127.0.0.1:53682/callback' }, /SSO 로그인 정보/], [{ redirect: `${REDIRECT}\n` }, /SSO 로그인 정보/], [{ redirect: `${REDIRECT}?x=1` }, /SSO 로그인 정보/],
    [{ redirect: 'http://127.0.0.1:53682/callback/../x' }, /SSO 로그인 정보/], [{ pubkey: 'ssh-rsa AAAAB3NzaC1yc2E me' }, /공개키/], [{ pubkey: `${PUB}\n` }, /공개키/],
  ];
  for (const [over, re] of bad) {
    const g = await gate(f, body(over));
    assert.strictEqual(g.code, 1, JSON.stringify(over));
    assert.match(g.out.error, re, JSON.stringify(over));
  }
  assert.match((await gate(f, 'not json')).out.error, /읽지 못했습니다/);
  assert.strictEqual(seen.length, from, 'the SSO server was not asked');
  assert.ok(!fs.existsSync(path.join(f.dir, 'req', '.sso-rate.json')), 'wa-account did not run');
  // wa-account checks them again on its own (it is the authority).
  for (const over of [{ redirect: 'http://127.0.0.1:80/callback' }, { verifier: 'short' }]) {
    const r = await account(folder(), over);
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /SSO 로그인 정보/);
  }
  assert.strictEqual(seen.length, from);
});

test('gate-sso is wa-gate\'s alone, and wa-gate still runs nothing else', async () => {
  reset();
  const f = folder();
  const mine = await account(f, {}, { SUDO_USER: os.userInfo().username });
  assert.strictEqual(mine.code, 1);
  assert.match(mine.err, /wa-gate 계정만/);
  for (const args of [['list'], ['requests'], ['create', 'kimx'], ['approve', '0123456789abcdef'], ['delete', 'kimx'], ['sweep']]) {
    const r = await runp('bash', [path.join(server, 'wa-account'), ...args], '', f.env);
    assert.strictEqual(r.code, 1, args.join(' '));
    assert.match(r.err, /계정 요청만/);
  }
  for (const verb of ['gate-sso', 'sso x', 'sso;id', 'SSO']) {
    const g = await gate(f, body(), {}, verb);
    assert.strictEqual(g.code, 1, verb);
    assert.strictEqual(g.out.error, '알 수 없는 요청입니다');
  }
  const src = fs.readFileSync(path.join(server, 'wa-gate'), 'utf8');
  assert.match(src, /account\('gate-sso', \{'code': code, 'verifier': verifier, 'redirect': redirect, 'pubkey': pubkey, 'from': source\(\)\}, timeout=40\)/);
  assert.match(src, /VERBS = \{'request': do_request, 'status': do_status, 'sso': do_sso, 'sso-mobile': do_mobile_sso\}/);
});

test('without proper SSO settings the server says SSO is not set up, and asks nobody', async () => {
  reset();
  const from = seen.length;
  const notSet = /이 서버에는 SSO 로그인이 설정되어 있지 않습니다/;
  const f = folder();
  assert.match((await gate(f, body(), { WA_ACCOUNT_SSO_CONFIG: '' })).out.error, notSet);
  assert.match((await gate(f, body(), { WA_ACCOUNT_SSO_CONFIG: path.join(f.dir, 'missing.json') })).out.error, notSet);
  fs.chmodSync(f.conf, 0o644);
  assert.match((await gate(f)).out.error, notSet, 'readable by others');
  fs.chmodSync(f.conf, 0o600);
  const ln = path.join(f.dir, 'link.json');
  fs.symlinkSync(f.conf, ln);
  assert.match((await gate(f, body(), { WA_ACCOUNT_SSO_CONFIG: ln })).out.error, notSet, 'a symbolic link');
  for (const config of [{ issuer: ISS.slice(0, -1), clientId: CLIENT, clientSecret: SECRET, group: GROUP }, { issuer: 'ftp://x/', clientId: CLIENT, clientSecret: SECRET, group: GROUP },
    { issuer: ISS, clientId: CLIENT, clientSecret: '', group: GROUP }, { issuer: ISS, clientId: CLIENT, clientSecret: SECRET, group: '' }, { issuer: ISS, clientSecret: SECRET, group: GROUP },
    { issuer: ISS, clientId: CLIENT, clientSecret: SECRET }, { issuer: ISS, clientId: CLIENT, clientSecret: SECRET, department: ' x' }, { issuer: ISS, clientId: CLIENT, clientSecret: SECRET, department: 5 }]) {
    const g = await gate(folder({ config }));
    assert.strictEqual(g.code, 1, JSON.stringify(config));
    assert.match(g.out.error, notSet, JSON.stringify(config));
  }
  assert.strictEqual(seen.length, from);
  // http:// issuers count only in the dry mode; a real run reads root's 0600 file and wants https.
  const src = fs.readFileSync(path.join(server, 'wa-account'), 'utf8');
  assert.match(src, /p\.scheme not in \(\('https', 'http'\) if DRY else \('https',\)\)/);
  assert.match(src, /st\.st_uid != \(os\.geteuid\(\) if DRY else 0\) or stat\.S_IMODE\(st\.st_mode\) != 0o600/);
  assert.match(src, /^SSO_CONFIG=\/etc\/work-all\/sso\.json$/m);
});

test('at most 3 tries a minute per address, failed ones included', async () => {
  reset();
  scene.userinfo = { ...scene.userinfo, groups: [] };
  const f = folder();
  for (let i = 0; i < 3; i++) assert.match((await gate(f)).out.error, /대상이 아닙니다/);
  const from = seen.length;
  const fourth = await gate(f);
  assert.strictEqual(fourth.code, 1);
  assert.match(fourth.out.error, /너무 잦습니다/);
  assert.strictEqual(seen.length, from, 'the SSO server was not asked again');
  assert.match((await gate(f, body(), { SSH_CLIENT: '192.0.2.61 1 22' })).out.error, /대상이 아닙니다/, 'another address');
  assert.match((await gate(f, body(), { WA_ACCOUNT_NOW: '1800000061' })).out.error, /대상이 아닙니다/, 'a minute later');
});

test('install-gate.sh --sso-config needs root and the JSON on stdin; wa-gate may run gate-sso', () => {
  const { spawnSync } = require('child_process');
  const sh = path.join(server, 'install-gate.sh');
  const r = spawnSync('bash', [sh, '--sso-config'], { input: '{}', encoding: 'utf8' });
  if (process.getuid() !== 0) { assert.strictEqual(r.status, 1); assert.match(r.stderr, /sudo/); }
  const src = fs.readFileSync(sh, 'utf8');
  assert.match(src, /NOPASSWD: \/usr\/local\/sbin\/wa-account gate-request, \/usr\/local\/sbin\/wa-account gate-status, \/usr\/local\/sbin\/wa-account gate-sso\\n/);
  assert.match(src, /if \[ "\$\{1:-\}" = --sso-config \]; then/);
  assert.match(src, /"legacyAccounts", "localTest"\}\)/);
  assert.match(src, /if local_test: out\["localTest"\] = local_test/);
  assert.match(src, /os\.O_WRONLY \| os\.O_CREAT \| os\.O_EXCL \| os\.O_NOFOLLOW, 0o600/);
  assert.match(src, /os\.replace\(tmp, dst\)/);
  assert.ok(!/clientSecret %s|sec\)\s*$/m.test(src), 'the secret is never printed');
});

test('the sign-in must be fresh: auth_time within 10 minutes, exp with 60 s of leeway, iat sane', async () => {
  const now = Math.floor(Date.now() / 1000);
  for (const over of [{ auth_time: undefined }, { auth_time: now - 700 }, { auth_time: now + 120 }, { auth_time: String(now) }, { exp: now - 61 },
    { iat: now - 700 }, { iat: now + 120 }]) {
    reset();
    scene.claims = { ...scene.claims, ...over };
    const r = await account(folder());
    assert.strictEqual(r.code, 1, JSON.stringify(over));
    assert.match(r.err, /SSO 로그인 정보가 올바르지 않습니다/, JSON.stringify(over));
    assert.ok(!/useradd/.test(r.out));
    noSecrets(r.out + r.err);
  }
  for (const over of [{ exp: now - 30 }, { auth_time: now - 500, iat: now - 500 }, { auth_time: now + 30 }]) {
    reset();
    scene.claims = { ...scene.claims, ...over };
    const r = await account(folder());
    assert.strictEqual(r.code, 0, `${JSON.stringify(over)} ${r.err}`);
  }
});

test('one SSO subject links one account: a second name for the same person is refused before useradd', async () => {
  reset();
  const f = folder();
  fs.mkdirSync(f.links, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.links, 'oldname'), JSON.stringify({ sub: SUB, uid: '1660', linked: 1700000000 }), { mode: 0o600 });
  fs.writeFileSync(path.join(f.links, 'someone'), JSON.stringify({ sub: 'another-person', uid: '1661', linked: 1700000000 }), { mode: 0o600 });
  const r = await account(f);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /이 SSO 계정은 이미 다른 서버 계정\(oldname\)과 연결돼 있습니다/);
  assert.ok(!/useradd/.test(r.out));
  assert.ok(!fs.existsSync(path.join(f.links, 'hong_gil_dong')));
  // Another person's link is no obstacle.
  fs.rmSync(path.join(f.links, 'oldname'));
  const ok = await account(f, {}, { WA_ACCOUNT_NOW: '1800000100' });
  assert.strictEqual(ok.code, 0, ok.err);
});

test('a link left over from an earlier account blocks the name for create, approve, gate-request and gate-sso; delete drops it first', async () => {
  const HASH = '$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1';
  const stale = /같은 이름의 이전 SSO 연결 기록이 남아 있습니다/;
  const me = os.userInfo().username;
  const f = folder();
  fs.mkdirSync(f.links, { recursive: true, mode: 0o700 });
  for (const n of ['kimnew', 'hong_gil_dong']) fs.writeFileSync(path.join(f.links, n), JSON.stringify({ sub: 'gone-person', uid: '1670', linked: 1 }), { mode: 0o600 });
  const wa = (args, input, env) => runp('bash', [path.join(server, 'wa-account'), ...args], input, { ...f.env, ...env });
  const created = await wa(['create', 'kimnew'], '', { SUDO_USER: me });
  assert.strictEqual(created.code, 1);
  assert.match(created.err, stale);
  assert.ok(!/useradd/.test(created.out));
  const req = { name: '김신입', user: 'kimnew', pwhash: HASH, pubkey: PUB, from: '192.0.2.33' };
  const asked = await wa(['gate-request'], JSON.stringify(req), {});
  assert.strictEqual(asked.code, 1);
  assert.match(asked.err, stale);
  // A request stored before the link appeared is refused at the approval.
  fs.renameSync(path.join(f.links, 'kimnew'), path.join(f.dir, 'kimnew.link'));
  const { id } = answer((await wa(['gate-request'], JSON.stringify(req), {})).out);
  fs.renameSync(path.join(f.dir, 'kimnew.link'), path.join(f.links, 'kimnew'));
  const approved = await wa(['approve', id], '', { SUDO_USER: me });
  assert.strictEqual(approved.code, 1);
  assert.match(approved.err, stale);
  assert.ok(!/useradd/.test(approved.out));
  reset();
  const sso = await account(f);
  assert.strictEqual(sso.code, 1);
  assert.match(sso.err, stale);
  assert.ok(!/useradd/.test(sso.out));

  // delete: the link goes before userdel, so a failed userdel never leaves an account without its link record
  // while a new one could take the name.
  fs.mkdirSync(path.join(f.homes, 'kimsso'));
  fs.writeFileSync(path.join(f.links, 'kimsso'), JSON.stringify({ sub: SUB, uid: '1650', linked: 1 }), { mode: 0o600 });
  const del = await wa(['delete', 'kimsso'], '', { SUDO_USER: me, WA_ACCOUNT_DRY_USERS: `kimsso:1650:kimsso,workshare,users,wa-user:${f.homes}/kimsso`,
    WA_ACCOUNT_BACKUP_DIR: path.join(f.dir, 'backups'), WA_ACCOUNT_AVAIL_KB: String(100 * 1024 * 1024) });
  assert.strictEqual(del.code, 0, del.err);
  assert.match(del.out, /^DRY: userdel -r kimsso$/m);
  assert.ok(!fs.existsSync(path.join(f.links, 'kimsso')));
  const src = fs.readFileSync(path.join(server, 'wa-account'), 'utf8');
  assert.match(src, /\n    sso_unlink "\$name"\n    run userdel -r "\$name"\n/);
});

test('an empty client address still answers (the code is not spent for nothing)', async () => {
  reset();
  const f = folder();
  const r = await account(f, {}, {});
  assert.strictEqual(r.code, 0, r.err);
  const g = await gate(folder(), body(), { SSH_CLIENT: '' });
  assert.strictEqual(g.code, 0, g.raw);
  assert.deepStrictEqual(g.out, { user: 'hong_gil_dong', name: '홍길동', created: true });
  const direct = await runp('bash', [path.join(server, 'wa-account'), 'gate-sso'], JSON.stringify(body()), folder().env);
  assert.strictEqual(direct.code, 0, direct.err);
  assert.match(direct.out, /^DRY: logger -t wa-account wa-gate sso hong_gil_dong: created$/m);
  assert.deepStrictEqual(answer(direct.out), { user: 'hong_gil_dong', name: '홍길동', created: true });
});

test('the SSO rate file is not started afresh when it cannot be read, and all addresses together get 30 a minute', async () => {
  reset();
  const busy = /SSO 로그인 요청이 몰려 지금은 받을 수 없습니다/;
  const f = folder();
  const rate = path.join(f.dir, 'req', '.sso-rate.json');
  const from = seen.length;
  for (const bad of ['not json', 'x'.repeat(20000), JSON.stringify({ '192.0.2.1': ['x'] }), JSON.stringify([1])]) {
    fs.writeFileSync(rate, bad);
    const g = await gate(f);
    assert.strictEqual(g.code, 1);
    assert.match(g.out.error, busy);
    assert.strictEqual(fs.readFileSync(rate, 'utf8'), bad, 'left for the admin');
  }
  fs.rmSync(rate);
  fs.symlinkSync('/dev/zero', rate);
  assert.match((await gate(f)).out.error, busy, 'a link');
  fs.rmSync(rate);
  const full = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`192.0.2.${100 + i}`, [1800000000 - 10]]));
  fs.writeFileSync(rate, JSON.stringify(full));
  assert.match((await gate(f)).out.error, busy, '30 tries from others in the last minute');
  assert.strictEqual(seen.length, from, 'the SSO server was not asked');
  // Old tries are dropped when the file is written again, so it stays small.
  fs.writeFileSync(rate, JSON.stringify({ ...full, '192.0.2.9': [1700000000] }));
  const later = await gate(f, body(), { WA_ACCOUNT_NOW: '1800000100' });
  assert.strictEqual(later.code, 0, later.raw);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(rate, 'utf8')), { '192.0.2.60': [1800000100] });
});

test('the key is added only to a missing or regular authorized_keys, once, and nothing run as the account keeps the lock or output', () => {
  const { spawnSync } = require('child_process');
  const src = fs.readFileSync(path.join(server, 'wa-account'), 'utf8');
  const script = /^ADD_KEY_SH='([^']*)'$/m.exec(src)[1];
  const add = (home, input = `${PUB}\n`) => spawnSync('sh', ['-c', script, 'sh', home, PUB.split(' ')[1]], { input, encoding: 'utf8', timeout: 5000 });
  const h = path.join(tmp, 'keyhome');
  fs.mkdirSync(h);
  assert.strictEqual(add(h).status, 0);
  const keys = path.join(h, '.ssh', 'authorized_keys');
  assert.strictEqual(fs.readFileSync(keys, 'utf8'), `${PUB}\n`);
  assert.strictEqual(fs.statSync(path.join(h, '.ssh')).mode & 0o777, 0o700);
  assert.strictEqual(add(h).status, 0);
  assert.strictEqual(fs.readFileSync(keys, 'utf8'), `${PUB}\n`, 'not twice');
  fs.writeFileSync(keys, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOther other@pc');
  assert.strictEqual(add(h).status, 0);
  assert.strictEqual(fs.readFileSync(keys, 'utf8'), `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOther other@pc\n${PUB}\n`, 'on a line of its own');
  for (const make of [(p) => fs.symlinkSync(path.join(tmp, 'elsewhere'), p), (p) => spawnSync('mkfifo', [p]), (p) => fs.mkdirSync(p)]) {
    fs.rmSync(keys, { recursive: true, force: true });
    make(keys);
    const r = add(h);
    assert.strictEqual(r.status, 3, 'refused, not blocked');
  }
  assert.ok(!fs.existsSync(path.join(tmp, 'elsewhere')));
  assert.match(src, /timeout 10 runuser -u "\$1" -- sh -c "\$ADD_KEY_SH" sh "\$2" .* 3>&- 4>&- 9>&- \|\| rc=\$\?/);
  assert.match(src, /mkdir -p project outbox inbox screenshots && chmod 0750 project outbox inbox screenshots' sh "\$2" 3>&- 4>&- 9>&-$/m);
  assert.match(src, /cat > "\$f"' sh "\$2" 3>&- 4>&- 9>&- \\$/m);
  assert.match(src, /"\$AGENT_SETUP" <\/dev\/null >\/dev\/null 2>&1 3>&- 4>&- 9>&-$/m);
  // Closing a descriptor that is not open is no error.
  assert.strictEqual(spawnSync('bash', ['-c', 'true 3>&- 4>&- 9>&-']).status, 0);
});

// site-sso: the same exchange and checks for the HTTPS first login (the root helper calls it, never sudo), but a
// person outside the group or department is told to work on their own PC instead of being refused.
test('site-sso: a person outside the group gets route local and no account', async () => {
  const DEP = '전략팀';
  for (const [userinfo, config] of [
    [{ groups: ['others'] }],
    [{ preferred_username: '김신입', groups: [] }],
    [{ groups: ['others'], department: '다른팀' }, { department: DEP }],
    [{ groups: undefined }, { department: DEP }],                  // no department claim: not matching
    [{ groups: [GROUP] }, { department: DEP }],                    // group not configured: groups not looked at
  ]) {
    reset();
    scene.userinfo = { ...scene.userinfo, ...userinfo };
    const f = folder(config ? { config: { issuer: ISS, clientId: CLIENT, clientSecret: SECRET, ...config } } : {});
    const r = await site(f);
    assert.strictEqual(r.code, 0, r.err);
    assert.deepStrictEqual(r.out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)), [{ route: 'local' }], r.out);
    assert.ok(!/DRY: (useradd|usermod|runuser|timeout)/.test(r.out + r.err), r.out);
    assert.ok(!fs.existsSync(f.links), 'no link');
    // The try still counts toward the minute's limit.
    const rate = JSON.parse(fs.readFileSync(path.join(f.dir, 'req', '.sso-rate.json'), 'utf8'));
    assert.deepStrictEqual(Object.keys(rate), ['192.0.2.60']);
    noSecrets(r.out + r.err);
  }
  // gate-sso is unchanged: a route the caller slips into the body makes no difference there.
  reset();
  scene.userinfo = { ...scene.userinfo, groups: ['others'] };
  const g = await account(folder(), { route: true });
  assert.strictEqual(g.code, 1);
  assert.match(g.err, /대상이 아닙니다/);
  assert.ok(!/route/.test(g.out));
  // Three tries a minute per address, local answers included.
  const f = folder();
  for (let i = 0; i < 3; i++) assert.strictEqual((await site(f)).code, 0);
  const fourth = await site(f);
  assert.strictEqual(fourth.code, 1);
  assert.match(fourth.err, /너무 잦습니다/);
  assert.ok(!/route/.test(fourth.out));
});

// localTest: SSO logins the administrator lists so a team member can try the people-outside-the-team start.
test('site-sso: a login listed in localTest gets route local although in the group; gate-sso ignores the list', async () => {
  const config = { issuer: ISS, clientId: CLIENT, clientSecret: SECRET, group: GROUP, localTest: ['Hong.Gil-Dong@aps.example'] };
  reset();
  const f = folder({ config });
  const r = await site(f);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(r.out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)), [{ route: 'local' }], r.out);
  assert.ok(!/DRY: (useradd|usermod|runuser|timeout)/.test(r.out + r.err), r.out);
  assert.ok(!fs.existsSync(f.links), 'no link');
  // Only an exact login: another member still goes to the server.
  reset();
  scene.userinfo = { ...scene.userinfo, preferred_username: 'hong.gil-dong@aps.example' };
  const other = await site(folder({ config }));
  assert.strictEqual(other.code, 0, other.err);
  assert.strictEqual(answer(other.out).route, 'server');
  // gate-sso (phone app, older builds) is unchanged by the list.
  reset();
  const g = await account(folder({ config }));
  assert.strictEqual(g.code, 0, g.err);
  assert.strictEqual(answer(g.out).user, 'hong_gil_dong');
  // A malformed list is a settings error, never local.
  for (const bad of ['Hong.Gil-Dong@aps.example', [''], [42], ['a b']]) {
    reset();
    const b = await site(folder({ config: { ...config, localTest: bad } }));
    assert.strictEqual(b.code, 1, JSON.stringify(bad));
    assert.ok(!/route/.test(b.out), b.out);
  }
});

test('site-sso: a group member is created as gate-sso does, with route server', async () => {
  reset();
  const f = folder();
  const r = await site(f);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(answer(r.out), { user: 'hong_gil_dong', name: '홍길동', created: true, route: 'server' });
  const home = path.join(f.homes, 'hong_gil_dong');
  assert.match(r.out, new RegExp(`^DRY: useradd -m -d ${home} -K HOME_MODE=0750 -s /bin/bash -G workshare,users,wa-user hong_gil_dong$`, 'm'));
  assert.ok(r.out.includes(`DRY: runuser -u hong_gil_dong -- authorized_keys ${PUB}`), r.out);
  assert.match(r.out, /^DRY: usermod -p \* hong_gil_dong$/m);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(f.links, 'hong_gil_dong'), 'utf8')), { sub: SUB, uid: '', linked: 1800000000 });
  // An account this person made before takes the key, as with gate-sso.
  reset();
  scene.userinfo = { ...scene.userinfo, preferred_username: 'kimsso' };
  const f2 = folder();
  fs.mkdirSync(f2.links, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f2.links, 'kimsso'), JSON.stringify({ sub: SUB, uid: '1650', linked: 1700000000 }), { mode: 0o600 });
  const r2 = await site(f2, {}, { WA_ACCOUNT_DRY_USERS: `kimsso:1650:kimsso,workshare,users,wa-user:${f2.homes}/kimsso`, WA_ACCOUNT_DRY_PWFIELD: 'kimsso:*' });
  assert.strictEqual(r2.code, 0, r2.err);
  assert.deepStrictEqual(answer(r2.out), { user: 'kimsso', name: '홍길동', created: false, route: 'server' });
  assert.ok(r2.out.includes(`DRY: timeout 10 runuser -u kimsso -- add authorized_keys ${PUB}`), r2.out);
  // A failure after useradd still removes the new account again.
  reset();
  const f3 = folder();
  const r3 = await site(f3, {}, { WA_ACCOUNT_DRY_FAIL: 'usermod' });
  assert.strictEqual(r3.code, 1);
  assert.match(r3.out, /^DRY: userdel -r hong_gil_dong$/m);
  assert.match(r3.err, /계정 만들기를 마치지 못해 만든 계정 hong_gil_dong를 다시 지웠습니다/);
  assert.ok(!/route/.test(r3.out));
  noSecrets(r.out + r.err + r2.out + r2.err);
});

test('site-sso: an existing password account answers existing without adding a key', async () => {
  reset();
  scene.userinfo = { ...scene.userinfo, preferred_username: 'kimsso' };
  const plain = 'kimsso:1650:kimsso,workshare,users,wa-user';
  // A password account (no link), one linked to someone else, one of an admin (protected, no link), and one this
  // person's SSO made but that has a password since; the log says which.
  for (const [users, rec, why] of [
    [plain, null, 'not linked to this SSO person'],
    [plain, { sub: 'another-person', uid: '1650' }, 'not linked to this SSO person'],
    ['kimsso:1650:kimsso,sudo', null, 'not linked to this SSO person; protected'],
    [plain, { sub: SUB, uid: '1650' }, 'a password is set, not key only'],
  ]) {
    const f = folder();
    if (rec) {
      fs.mkdirSync(f.links, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(f.links, 'kimsso'), JSON.stringify(rec), { mode: 0o600 });
    }
    const r = await site(f, {}, { WA_ACCOUNT_DRY_USERS: `${users}:${f.homes}/kimsso`, WA_ACCOUNT_DRY_PWFIELD: 'kimsso:$6$salt$hash' });
    assert.strictEqual(r.code, 0, r.err);
    assert.deepStrictEqual(r.out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)), [{ route: 'server', user: 'kimsso', existing: true }], r.out);
    assert.ok(!/authorized_keys|useradd|usermod/.test(r.out), r.out);
    assert.ok(r.out.includes(`DRY: logger -t wa-account site sso kimsso: existing account (${why}), no key added (from 192.0.2.60)`), r.out);
    if (rec) assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(f.links, 'kimsso'), 'utf8')), rec, 'the link is left as it was');
    else assert.ok(!fs.existsSync(path.join(f.links, 'kimsso')), 'no link');
  }
  // A linked SSO account that has become an admin account since is still refused.
  const f = folder();
  fs.mkdirSync(f.links, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.links, 'kimsso'), JSON.stringify({ sub: SUB, uid: '1650' }), { mode: 0o600 });
  const r = await site(f, {}, { WA_ACCOUNT_DRY_USERS: `kimsso:1650:kimsso,wa-user,sudo:${f.homes}/kimsso`, WA_ACCOUNT_DRY_PWFIELD: 'kimsso:*' });
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /보호된 계정이라 SSO로 쓸 수 없습니다/);
  assert.ok(!/authorized_keys|route/.test(r.out));
  // A leftover folder of that name stays an error.
  scene.userinfo = { ...scene.userinfo, preferred_username: 'leftover' };
  const f2 = folder();
  fs.mkdirSync(path.join(f2.homes, 'leftover'));
  const r2 = await site(f2);
  assert.strictEqual(r2.code, 1);
  assert.match(r2.err, /그룹이나 폴더가 이미 서버에 있어/);
});

test('site-sso: an expired code is an error, never local', async () => {
  for (const [over, re] of [
    [{ tokenError: 'invalid_grant' }, /만료됐거나 이미 쓰였습니다/],
    [{ tokenError: 'invalid_client' }, /SSO 설정이 SSO 서버와 맞지 않습니다/],
  ]) {
    reset(over);
    scene.userinfo = { ...scene.userinfo, groups: ['others'] };
    const r = await site(folder());
    assert.strictEqual(r.code, 1, r.out);
    assert.match(r.err, re);
    assert.ok(!/route/.test(r.out + r.err), r.out);
  }
  // A groups claim missing or not a list, with group configured: the SSO server's settings, not 'outside the team'
  // (or every member would be sent to local). A department that does match still lets the person in.
  for (const [userinfo, config] of [
    [{ groups: undefined }],
    [{ groups: `${GROUP}` }],
    [{ groups: null, department: '다른팀' }, { group: GROUP, department: '전략팀' }],
  ]) {
    reset();
    scene.userinfo = { ...scene.userinfo, ...userinfo };
    const r = await site(folder(config ? { config: { issuer: ISS, clientId: CLIENT, clientSecret: SECRET, ...config } } : {}));
    assert.strictEqual(r.code, 1, JSON.stringify(userinfo) + r.out);
    assert.match(r.err, /SSO 설정이 SSO 서버와 맞지 않습니다/);
    assert.ok(!/route|useradd/.test(r.out), r.out);
  }
  reset();
  scene.userinfo = { ...scene.userinfo, groups: undefined, department: '전략팀' };
  const dep = await site(folder({ config: { issuer: ISS, clientId: CLIENT, clientSecret: SECRET, group: GROUP, department: '전략팀' } }));
  assert.strictEqual(dep.code, 0, dep.err);
  assert.strictEqual(answer(dep.out).route, 'server');
  // A stale sign-in, a token for another client, a userinfo of someone else: errors, outside the group or not.
  const now = Math.floor(Date.now() / 1000);
  for (const change of [
    () => { scene.claims.auth_time = now - 900; },
    () => { scene.claims.aud = 'another-client'; },
    () => { scene.userinfo.sub = 'someone-else'; },
  ]) {
    reset();
    scene.userinfo = { ...scene.userinfo, groups: ['others'] };
    change();
    const r = await site(folder());
    assert.strictEqual(r.code, 1, r.out);
    assert.match(r.err, /SSO 로그인 정보가 올바르지 않습니다/);
    assert.ok(!/route/.test(r.out), r.out);
  }
  // The SSO server out of reach, settings missing, a malformed body, the phone's flag: errors too.
  reset();
  scene.userinfo = { ...scene.userinfo, groups: ['others'] };
  const cases = [
    [{}, { WA_ACCOUNT_SSO_CONFIG: '' }, /SSO 로그인이 설정되어 있지 않습니다/],
    [{ code: 'x' }, {}, /SSO 로그인 정보가 올바르지 않습니다/],
    [{ mobile: true }, {}, /SSO 로그인 정보가 올바르지 않습니다/],
  ];
  for (const [over, env, re] of cases) {
    const r = await site(folder(), over, env);
    assert.strictEqual(r.code, 1, JSON.stringify(over));
    assert.match(r.err, re);
    assert.ok(!/route/.test(r.out), r.out);
  }
  const f = folder({ config: { issuer: 'http://127.0.0.1:9/application/o/work-all/', clientId: CLIENT, clientSecret: SECRET, group: GROUP } });
  const r = await site(f);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /SSO 서버에 연결하지 못했습니다/);
  assert.ok(!/route/.test(r.out));
});

test('site-sso is refused through sudo (wa-gate or anyone)', async () => {
  reset();
  scene.userinfo = { ...scene.userinfo, groups: ['others'] };
  const from = seen.length;
  for (const who of ['wa-gate', os.userInfo().username, 'root']) {
    const f = folder();
    const r = await site(f, {}, { SUDO_USER: who });
    assert.strictEqual(r.code, 1, who);
    assert.ok(!/route/.test(r.out), r.out);
    assert.ok(!fs.existsSync(path.join(f.dir, 'req', '.sso-rate.json')), 'not counted, not started');
  }
  assert.strictEqual(seen.length, from, 'the SSO server was not asked');
  // wa-gate's verbs do not reach it.
  for (const verb of ['site-sso', 'site']) {
    const g = await gate(folder(), body(), {}, verb);
    assert.strictEqual(g.code, 1, verb);
    assert.strictEqual(g.out.error, '알 수 없는 요청입니다');
  }
  // A real run needs root itself: the dry mode never runs as root, and outside it EUID 0 is required.
  if (process.getuid() !== 0) {
    const f = folder();
    const real = await runp('bash', [path.join(server, 'wa-account'), 'site-sso'], JSON.stringify({ ...body(), from: '192.0.2.60' }),
      { ...f.env, WA_ACCOUNT_DRY: '', SUDO_USER: '' });
    assert.strictEqual(real.code, 1, real.out + real.err);
    assert.match(real.err, /site-sso는 root가 직접 실행할 때만 씁니다/);
    assert.strictEqual(real.out, '');
  }
  const src = fs.readFileSync(path.join(server, 'wa-account'), 'utf8');
  assert.match(src, /^ {2}site-sso\) \[ -z "\$\{SUDO_USER:-\}" \] && \{ \[ -n "\$DRY" \] \|\| \[ "\$EUID" -eq 0 \]; \} \|\| die /m);
});
