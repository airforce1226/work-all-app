'use strict';
// server/wa-gate (the forced command of wa-gate) against server/wa-account in its dry mode, the request store
// in a test folder: the verb comes from SSH_ORIGINAL_COMMAND, the body from stdin, one JSON line goes out.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const server = path.join(__dirname, '..', '..', 'server');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-gate-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIR4U1b4aP3oYmOCULh5x9PCk3ykgKBWnoPTtWoViGDP me@pc';
const HASH = '$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1';

function gate(verb, body, dir, env = {}) {
  const account = `env WA_ACCOUNT_DRY=1 SUDO_USER=wa-gate WA_ACCOUNT_REQ_DIR=${dir} WA_ACCOUNT_STATE_DIR=${dir}-state bash ${path.join(server, 'wa-account')}`;
  const r = spawnSync('python3', [path.join(server, 'wa-gate')], {
    input: typeof body === 'string' ? body : JSON.stringify(body), encoding: 'utf8',
    env: { ...process.env, SSH_ORIGINAL_COMMAND: verb, SSH_CLIENT: '192.0.2.33 51234 22', WA_GATE_TEST_ACCOUNT: account, ...env },
  });
  const lines = r.stdout.trim().split('\n');
  assert.strictEqual(lines.length, 1, `one line: ${r.stdout}${r.stderr}`);
  return { code: r.status, out: JSON.parse(lines[0]) };
}

test('request answers with an id and a token, status follows the request; the client address is sshd\'s', () => {
  const dir = path.join(tmp, 'a');
  const r = gate('request', { name: '김신입', user: 'kimnew', pwhash: HASH, pubkey: PUB, from: '1.1.1.1' }, dir);
  assert.strictEqual(r.code, 0, JSON.stringify(r.out));
  assert.deepStrictEqual(Object.keys(r.out).sort(), ['id', 'token']);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, `${r.out.id}.json`), 'utf8'));
  assert.strictEqual(saved.from, '192.0.2.33', 'not the address the PC claims');
  const st = gate('status', r.out, dir);
  assert.strictEqual(st.code, 0);
  assert.deepStrictEqual([st.out.state, st.out.user], ['pending', 'kimnew']);
  const wrong = gate('status', { id: r.out.id, token: 'x'.repeat(32) }, dir);
  assert.strictEqual(wrong.code, 1);
  assert.match(wrong.out.error, /요청을 찾을 수 없습니다/);
});

test('wa-account\'s refusal comes back as the error, in Korean', () => {
  const dir = path.join(tmp, 'b');
  const me = os.userInfo().username;
  const r = gate('request', { name: '나', user: me.replace(/[^a-z0-9_]/g, '_'), pwhash: HASH, pubkey: PUB }, dir);
  if (/^[a-z][a-z0-9_]{1,31}$/.test(me)) {
    assert.strictEqual(r.code, 1);
    assert.match(r.out.error, /이미 있는 ID/);
  }
});

test('unknown verbs, bad bodies and bad fields are refused before wa-account runs', () => {
  const dir = path.join(tmp, 'c');
  for (const verb of ['', 'sso x', 'gate-sso', 'request; id', 'bash', 'status x']) {
    const r = gate(verb, {}, dir);
    assert.strictEqual(r.code, 1, verb);
    assert.strictEqual(r.out.error, '알 수 없는 요청입니다');
  }
  assert.match(gate('request', 'not json', dir).out.error, /읽지 못했습니다/);
  assert.match(gate('request', '[1]', dir).out.error, /읽지 못했습니다/);
  assert.match(gate('request', 'x'.repeat(9000), dir).out.error, /너무 큽니다/);
  assert.match(gate('request', { name: 'a', user: 'A', pwhash: HASH, pubkey: PUB }, dir).out.error, /ID는/);
  assert.match(gate('request', { name: 'a', user: 'kimx', pwhash: 'secret', pubkey: PUB }, dir).out.error, /비밀번호 정보/);
  assert.match(gate('request', { name: 'a', user: 'kimx', pwhash: HASH, pubkey: 'ssh-rsa AAAA' }, dir).out.error, /공개키/);
  assert.match(gate('status', { id: '../../x', token: 'y'.repeat(32) }, dir).out.error, /요청을 찾을 수 없습니다/);
  assert.ok(!fs.existsSync(dir), 'nothing was stored');
});

test('the test stand-in is ignored for the wa-gate account and root; the real call is sudo -n wa-account only', () => {
  const src = fs.readFileSync(path.join(server, 'wa-gate'), 'utf8');
  assert.match(src, /os\.geteuid\(\) != 0 and pwd\.getpwuid\(os\.geteuid\(\)\)\.pw_name != GATE_USER/);
  assert.match(src, /return \['\/usr\/bin\/sudo', '-n', WA_ACCOUNT, verb\]/);
  assert.doesNotMatch(src, /shell=True|os\.system|eval\(/);
  assert.match(src, /^#!\/usr\/bin\/python3 -I$/m);
});

test('install-gate.sh needs root, a gate public key, and allows wa-gate the gate commands only', () => {
  const sh = path.join(server, 'install-gate.sh');
  const r = spawnSync('bash', [sh, PUB], { encoding: 'utf8' });
  if (process.getuid() !== 0) { assert.strictEqual(r.status, 1); assert.match(r.stderr, /sudo/); }
  const src = fs.readFileSync(sh, 'utf8');
  assert.match(src, /NOPASSWD: \/usr\/local\/sbin\/wa-account gate-request, \/usr\/local\/sbin\/wa-account gate-status, \/usr\/local\/sbin\/wa-account gate-sso\\n/);
  assert.match(src, /restrict,command="\/usr\/local\/sbin\/wa-gate" %s/);
  assert.match(src, /visudo -cf/);
  // sshd_config only with --sshd, checked with sshd -t and sshd -T -C, and the Match block limits the account.
  assert.match(src, /if \[ "\$\{1:-\}" = --sshd \]; then SSHD=1; shift; fi/);
  for (const k of ['Match User $GATE', 'MaxSessions 1', 'AllowTcpForwarding no', 'PermitTTY no', 'AuthenticationMethods publickey', 'Match all']) assert.ok(src.includes(k), k);
  // Every setting is checked as sshd resolves it for wa-gate, and a failed check restores the drop-in before.
  assert.match(src, /if ! sshd -t; then bad='sshd -t'\n  elif ! eff=\$\(sshd -T -C "user=\$GATE,/);
  const want = /want=\(([^)]*)\)/.exec(src)[1];
  for (const k of ['maxsessions 1', 'permittty no', 'allowtcpforwarding no', 'allowagentforwarding no', 'allowstreamlocalforwarding no', 'x11forwarding no',
    'permittunnel no', 'gatewayports no', 'passwordauthentication no', 'kbdinteractiveauthentication no', 'authenticationmethods publickey',
    'forcecommand /usr/local/sbin/wa-gate']) assert.ok(want.includes(`'${k}'`), k);
  assert.match(src, /if \[ "\$had_prev" = 1 \]; then install -o root -g root -m 0644 "\$prev" "\$DROP"/);
});

test('whole values only: trailing newlines and a chosen rounds= are refused before wa-account runs', () => {
  const dir = path.join(tmp, 'd');
  const rounds = '$6$rounds=999999999$saltstring$' + HASH.split('$')[3];
  const base = { name: 'a', user: 'kimx', pwhash: HASH, pubkey: PUB };
  for (const [over, re] of [[{ user: 'postgres\n' }, /ID는/], [{ pwhash: rounds }, /비밀번호 정보/], [{ pwhash: HASH + '\n' }, /비밀번호 정보/], [{ pubkey: PUB + '\n' }, /공개키/]]) {
    const r = gate('request', { ...base, ...over }, dir);
    assert.strictEqual(r.code, 1, JSON.stringify(over));
    assert.match(r.out.error, re);
  }
  assert.match(gate('status', { id: '0123456789abcdef\n', token: 'y'.repeat(32) }, dir).out.error, /요청을 찾을 수 없습니다/);
  assert.ok(!fs.existsSync(dir));
});

test('a body that does not arrive in time is cut off', async () => {
  const { spawn } = require('child_process');
  const p = spawn('python3', [path.join(server, 'wa-gate')], { env: { ...process.env, SSH_ORIGINAL_COMMAND: 'request', WA_GATE_TEST_ACCOUNT: 'false', WA_GATE_TEST_BODY_SECONDS: '1' } });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stdin.write('{"name":'); // and nothing more
  const t0 = Date.now();
  const code = await new Promise((resolve) => p.on('close', resolve));
  assert.strictEqual(code, 1);
  assert.ok(Date.now() - t0 < 5000);
  assert.match(JSON.parse(out).error, /너무 오래/);
});
