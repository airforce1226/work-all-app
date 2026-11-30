'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const L = require('../lib/login');

// Pane text as claude 2.1.332 and codex-cli 0.167.0 printed it (codes and states shortened).
const CLAUDE = 'tester@docker-prod:~$ claude auth login\nOpening browser to sign in…\nIf the browser didn\'t open, visit:\n' +
  'https://claude.ai/oauth/authorize?z-UpKrGe-t-UdrW0K4DE21aUF3lZUGK9HACO-zLYU7zaM\nPaste code here if prompted > ';
const CODEX = 'tester@docker-prod:~$ codex login --device-auth\nWelcome to Codex [v0.167.0]\nOpenAI\'s command-line coding agent\n' +
  'Follow these steps to sign in with ChatGPT using device code authorization:\n1. Open this link in your browser and sign in to your account\n' +
  '   https://auth.openai.com/codex/device\n2. Enter this one-time code (expires in 15 minutes)\n   40CN-EIF4N\n' +
  'Continue only if you started this login in Codex. If a website or another person gave you this code, cancel.';

test('only https addresses on the vendors\' sign-in hosts are opened', () => {
  for (const u of ['https://claude.ai/oauth/authorize?x=1', 'https://claude.com/cai/oauth/authorize?a=b', 'https://platform.claude.com/oauth/authorize',
    'https://console.anthropic.com/x', 'https://auth.openai.com/codex/device']) assert.strictEqual(L.isAuthUrl(u), true, u);
  for (const u of ['http://claude.ai/oauth', 'https://claude.ai.evil.example/x', 'https://evil.example/?https://claude.ai', 'https://user@claude.ai/x',
    'https://claude.ai:8443/x', 'javascript:alert(1)', 'file:///etc/passwd', 'https://localhost:1455/auth/callback', '', null]) assert.strictEqual(L.isAuthUrl(u), false, String(u));
});

test('the Claude pane gives the address and the code prompt; the result comes from its last line', () => {
  const p = L.parsePane('claude', CLAUDE, 80);
  assert.strictEqual(p.state, 'browser');
  assert.strictEqual(p.url, 'https://claude.ai/oauth/authorize?z-UpKrGe-t-UdrW0K4DE21aUF3lZUGK9HACO-zLYU7zaM');
  assert.strictEqual(p.prompt, true);
  assert.strictEqual(p.code, null);
  assert.strictEqual(L.parsePane('claude', 'tester@h:~$ claude auth login\n', 80).state, 'starting');
  const ok = L.parsePane('claude', CLAUDE + 'abc#def\nSigning in…\nLogin successful.\ntester@h:~$ ', 80);
  assert.deepStrictEqual([ok.state, ok.reason], ['ok', null]);
  const bad = L.parsePane('claude', CLAUDE + 'x#y\nSigning in…\nCouldn\'t log in: That code wasn\'t accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt.\n', 80);
  assert.deepStrictEqual([bad.state, bad.reason], ['fail', 'code']);
  assert.match(bad.detail, /^Couldn't log in/);
  const missing = L.parsePane('claude', 'tester@h:~$ claude auth login\nbash: claude: command not found\ntester@h:~$ ');
  assert.deepStrictEqual([missing.state, missing.reason], ['fail', 'missing']);
  assert.strictEqual(L.parsePane('claude', 'zsh: command not found: claude').reason, 'missing');
});

test('an address the CLI wrapped itself at the pane width is put back together; an unwrapped one ends at its line', () => {
  const url = 'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&state=abcDEF123';
  const w = 60;
  const lines = [];
  for (let i = 0; i < url.length; i += w) lines.push(url.slice(i, i + w));
  const text = `If the browser didn't open, visit:\n${lines.join('\n')}\nPaste code here if prompted > `;
  assert.strictEqual(L.findUrl(text, w), url);
  assert.strictEqual(L.findUrl(text, 0), lines[0].replace(/[.,;:)\]]+$/, ''), 'without the width only the first line');
  assert.strictEqual(L.findUrl('visit https://claude.ai/oauth/authorize?x=1.\nnext line', 80), 'https://claude.ai/oauth/authorize?x=1');
  assert.strictEqual(L.findUrl('go to https://evil.example/login', 80), null);
  // The last allowed address wins (a second login prints a new one).
  assert.strictEqual(L.findUrl('https://claude.ai/oauth/authorize?a=1\nhttps://claude.ai/oauth/authorize?a=2', 80), 'https://claude.ai/oauth/authorize?a=2');
});

test('the Codex pane gives the device page, the one-time code and the result', () => {
  const p = L.parsePane('codex', CODEX, 100);
  assert.deepStrictEqual([p.state, p.url, p.code, p.prompt], ['browser', 'https://auth.openai.com/codex/device', '40CN-EIF4N', false]);
  assert.strictEqual(L.parsePane('codex', CODEX + '\nSuccessfully logged in\ntester@h:~$ ').state, 'ok');
  assert.strictEqual(L.parsePane('codex', CODEX + '\nError logging in: device auth timed out after 15 minutes').reason, 'expired');
  assert.strictEqual(L.parsePane('codex', CODEX + '\nError logging in: device code login is not enabled for this workspace').reason, 'disabled');
  assert.strictEqual(L.parsePane('codex', CODEX + '\nError logging in: network').reason, 'failed');
  assert.strictEqual(L.parsePane('codex', 'bash: codex: command not found').reason, 'missing');
  assert.strictEqual(L.findDeviceCode('no code here'), null);
});

test('a pasted code is trimmed and checked; anything a shell or tmux would read is refused', () => {
  assert.deepStrictEqual(L.checkCode('  AbC_12-3.x~yz#St4te-9  \n'), { ok: true, code: 'AbC_12-3.x~yz#St4te-9' });
  for (const bad of ['', '   ', 'abc def#ghij', "abcdefgh'; rm -rf ~", 'abcdefgh$(id)', 'abcdefgh`id`', 'abc\ndefghij', 'short', 'a'.repeat(601), 'abcdefgh;ls', '코드코드코드코드코드']) {
    assert.strictEqual(L.checkCode(bad).ok, false, JSON.stringify(bad));
  }
  assert.throws(() => L.codeScript('%3', 'bad code'), /빈칸/);
  assert.throws(() => L.codeScript('%3; rm', 'abcdefgh#x'), /invalid pane/);
  assert.strictEqual(L.codeScript('%3', 'abcdefgh#x'), "tmux send-keys -t '%3' -l -- 'abcdefgh#x' && tmux send-keys -t '%3' Enter && echo WA_OK\n");
  assert.match(L.codeScript('%3', '-Rabcdefg#x'), /-l -- '-Rabcdefg#x'/, 'a code starting with - is not read as an option');
});

test('the scripts are valid sh, name the folder\'s window and refuse what is not a pane or a login window', () => {
  const s = L.startScript('claude', '.claude-2');
  assert.match(s, /-n 'login-claude-2'/);
  assert.match(s, /CLAUDE_CONFIG_DIR="\$HOME\/\.claude-2" claude auth login/);
  assert.match(L.startScript('codex'), /-n 'login-codex'.*\n[\s\S]*-l 'codex login --device-auth'/);
  assert.doesNotMatch(L.startScript('claude', '.claude'), /CLAUDE_CONFIG_DIR/);
  assert.throws(() => L.startScript('gpt'), /claude or codex/);
  assert.throws(() => L.startScript('claude', '../x'), /config folder/);
  assert.throws(() => L.captureScript('3'), /invalid pane/);
  assert.throws(() => L.endScript('%3', 'shell'), /window name/);
  for (const script of [s, L.captureScript('%3'), L.endScript('%3', 'login-claude', 2), L.codeScript('%3', 'abcdefgh#x')]) {
    execFileSync('sh', ['-n'], { input: script });
  }
  assert.deepStrictEqual(L.parseStart('x\nWA_LOGIN=4 %17 1\n'), { window: 4, pane: '%17', created: true });
  assert.deepStrictEqual(L.parseStart('WA_LOGIN=0 %2 0'), { window: 0, pane: '%2', created: false });
  assert.strictEqual(L.parseStart('nothing'), null);
  assert.deepStrictEqual(L.parseCapture('WA_PANE=120\nline1\nline2\n'), { gone: false, width: 120, text: 'line1\nline2\n' });
  assert.strictEqual(L.parseCapture('WA_ERR=gone\n').gone, true);
  assert.match(L.failText('claude', 'missing'), /Claude Code가 설치되어 있지 않습니다/);
  assert.match(L.failText('codex', 'whatever'), /다시 시도하세요/);
});

test('a long address tmux wrapped (joined by -J) does not take the next line; a CLI wrap at the exact width does', () => {
  const url = 'https://claude.ai/oauth/authorize?' + 'x'.repeat(320 - 34);
  assert.strictEqual(url.length, 320);
  assert.strictEqual(L.findUrl(`${url}\nPaste code here if prompted > `, 200), url);
  // A line exactly the width, then prose: not glued either.
  const at = url.slice(0, 200);
  assert.strictEqual(L.findUrl(`${at}\nPaste code here if prompted > `, 200), at);
  // A line exactly the width, then the rest of the address: joined.
  assert.strictEqual(L.findUrl(`${at}\n${url.slice(200)}\nPaste code here if prompted > `, 200), url);
});

test('the address opened is the normalized one, checked again in that form', () => {
  assert.strictEqual(L.authHref('https://claude.ai\\@evil.com/'), 'https://claude.ai/@evil.com/');
  assert.strictEqual(L.authHref('https://CLAUDE.ai/oauth/authorize?a=1'), 'https://claude.ai/oauth/authorize?a=1');
  assert.strictEqual(L.authHref('https://evil.com\\@claude.ai/'), null);
  assert.strictEqual(L.authHref('https://claude.ai%2eevil.com/'), null);
  assert.strictEqual(L.findUrl('visit https://claude.ai\\@evil.com/x', 80), 'https://claude.ai/@evil.com/x');
});
