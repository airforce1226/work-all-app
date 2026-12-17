// renderer/promptbox.js: the text typed in a Claude Code or Codex input box, read from a headless xterm's cells.
// The screens are the bottom of real panes (Claude Code 2.1, Codex 0.167, 100 columns), typed into and captured with
// tmux capture-pane -e; the long rows are wrapped as those programs wrapped them.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Terminal } = require('@xterm/headless');
const B = require('../renderer/promptbox');
const MENUS = require('./menu-fixtures');

const W = 100;
const RULE = `\x1b[38;5;244m${'─'.repeat(W)}\x1b[39m`;
const CLAUDE_FOOT = '\x1b[39m  \x1b[38;5;220m⏵⏵ auto mode on\x1b[38;5;246m (shift+tab to cycle)\x1b[39m';
const CODEX_FOOT = '  \x1b[38;5;223mGPT-6.1-Sol high\x1b[39m · \x1b[38;5;151m~/project/alpha\x1b[39m';
const URL1 = `https://example.com/${'a'.repeat(76)}`;
const URL2 = `${'a'.repeat(39)}/end`;
const TYPED = [
  'The quick brown fox jumps over the lazy dog and then keeps running across the field until it reaches the river bank where it stops.',
  '한글로 쓴 긴 문장도 줄바꿈이 어떻게 되는지 확인하려고 여러 단어를 이어서 길게 적어 봅니다 끝까지 계속 이어지는 문장입니다.',
  `https://example.com/${'a'.repeat(115)}/end`,
].join('\n');

// screen: rows as written (SGR included), from the pane's top; cursor { x, y } in the pane. pane: where it sits in a
// terminal of cols x rows (default: the whole terminal). -> find's answer
async function look(screen, cursor, { cols = W, rows = screen.length, pane = null } = {}) {
  const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
  const p = pane || { left: 0, top: 0, width: cols, height: rows };
  let out = '';
  screen.forEach((r, i) => { out += `\x1b[${p.top + i + 1};${p.left + 1}H${r}`; });
  out += `\x1b[${p.top + cursor.y + 1};${p.left + cursor.x + 1}H`;
  await new Promise((r) => term.write(out, r));
  return B.find(B.read(term.buffer.active, p, cols));
}

const CLAUDE = ['', RULE,
  '\x1b[39m❯ The quick brown fox jumps over the lazy dog and then keeps running across the field until it',
  '  reaches the river bank where it stops.',
  '  한글로 쓴 긴 문장도 줄바꿈이 어떻게 되는지 확인하려고 여러 단어를 이어서 길게 적어 봅니다 끝까지',
  '  계속 이어지는 문장입니다.',
  `  ${URL1}`,
  `  ${URL2}`,
  RULE, '', CLAUDE_FOOT];

const CODEX = ['',
  '\x1b[1m›\x1b[0m The quick brown fox jumps over the lazy dog and then keeps running across the field until it',
  '  reaches the river bank where it stops.',
  '  한글로 쓴 긴 문장도 줄바꿈이 어떻게 되는지 확인하려고 여러 단어를 이어서 길게 적어 봅니다 끝까지',
  '  계속 이어지는 문장입니다.',
  '  https://example.com/',
  `  ${'a'.repeat(97)}`,
  `  ${'a'.repeat(18)}/end`,
  '', CODEX_FOOT, ''];

test('a Claude input box: the rows between the rules, prompt and indent left out, wrapped rows joined', async () => {
  const box = await look(CLAUDE, { x: 45, y: 7 });
  assert.strictEqual(box.kind, 'claude');
  assert.deepStrictEqual(box.rows, [2, 7]);
  assert.strictEqual(box.text, TYPED, 'word wraps get their space back, the long address is one word, the person\'s line breaks stay');
  assert.deepStrictEqual(box.spans[0], { y: 2, x0: 2, x1: 94 });
  assert.deepStrictEqual(box.spans[2], { y: 4, x0: 2, x1: 98 }, 'Korean counts two cells a character');
});

test('a Codex composer: from the › row to the blank row above the footer', async () => {
  const box = await look(CODEX, { x: 24, y: 7 });
  assert.strictEqual(box.kind, 'codex');
  assert.deepStrictEqual(box.rows, [1, 7]);
  assert.strictEqual(box.text, TYPED, 'Codex breaks a long address after a / too');
});

test('Codex draws rules around its input in the compact split-pane composer', async () => {
  const box = await look(['  Tip: Use /permissions', '', RULE, '› 한글 질문입니다', RULE,
    '  GPT-6.2-Sol high · ~/project/alpha', '  tab to queue message'], { x: 15, y: 3 });
  assert.strictEqual(box?.kind, 'codex');
  assert.strictEqual(box.text, '한글 질문입니다');
  assert.deepStrictEqual(box.rows, [3, 3]);
});

test('empty lines inside the input are kept', async () => {
  const claude = ['', RULE, '\x1b[39m❯ first line', '', '  after a blank line', RULE, '', CLAUDE_FOOT];
  assert.strictEqual((await look(claude, { x: 20, y: 4 })).text, 'first line\n\nafter a blank line');
  const codex = ['', '\x1b[1m›\x1b[0m first line', '  두번째 줄 한글', '', '  after a blank line', '', CODEX_FOOT, '  \x1b[1mtab\x1b[0m to queue message'];
  const box = await look(codex, { x: 20, y: 4 });
  assert.strictEqual(box.text, 'first line\n두번째 줄 한글\n\nafter a blank line');
  assert.deepStrictEqual(box.rows, [1, 4]);
  assert.deepStrictEqual(box.spans[2], { y: 3, x0: 2, x1: 3 }, 'an empty row shows one cell');
});

test('older and bash-mode prompts; a dim suggestion or placeholder is not typed text', async () => {
  assert.strictEqual((await look(['', RULE, '> fix it', RULE, ''], { x: 8, y: 2 })).text, 'fix it');
  assert.strictEqual((await look(['', RULE, '\x1b[39m! ls -la', RULE, ''], { x: 8, y: 2 })).text, 'ls -la');
  assert.strictEqual(await look(['', RULE, '\x1b[39m❯ \x1b[2mTry "fix lint errors"\x1b[0m', RULE, '', CLAUDE_FOOT], { x: 2, y: 2 }), null);
  assert.strictEqual(await look(['', '\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m', '', CODEX_FOOT, '  ← for agents · ? for shortcuts'], { x: 2, y: 1 }), null);
  const partly = await look(['', RULE, '\x1b[39m❯ fix \x1b[2mthe lint errors\x1b[0m', RULE, ''], { x: 6, y: 2 });
  assert.strictEqual(partly.text, 'fix', 'a dim completion after the typed text is left out');
});

test('nothing when the cursor is not in the box: another pane is active or a menu has the screen', async () => {
  assert.strictEqual(await look(CLAUDE, { x: 0, y: 10 }), null);
  assert.strictEqual(await look(CODEX, { x: 1, y: 10 }), null);
});

test('menus are not input boxes, even with the cursor on them', async () => {
  // Codex's update menu (and its approval menu): a › row and indented rows, but an "enter to ..." footer, its key dim.
  const update = ['', '  \x1b[1mUpdate available\x1b[0;2m · 0.167.0 → 0.172.0\x1b[0m', '',
    '\x1b[1;7m› 1. Update now (runs `npm install -g @openai/codex`)', '\x1b[0m  2. Skip', '  3. Skip until next version', '',
    '  \x1b[2menter\x1b[0m continue · \x1b[2mesc\x1b[0m skip', ''];
  assert.strictEqual(await look(update, { x: 3, y: 3 }), null);
  const approval = ['', '  Would you like to run the following command?', '', '  $ ls', '',
    '› 1. Yes, proceed (y)', '  2. No, and tell Codex what to do differently (esc)', '', '  Press enter to confirm or esc to cancel', ''];
  assert.strictEqual(await look(approval, { x: 2, y: 5 }), null);
  // Claude's permission and question menus (test/menu-fixtures.js, 60 columns), the cursor on their ❯ row; the last
  // one is an empty input box.
  for (const m of MENUS) {
    const rows = m.screen.split('\n');
    const y = rows.findIndex((r) => r.includes('❯'));
    assert.strictEqual(await look(rows, { x: rows[y].indexOf('❯') + 2, y }, { cols: 60 }), null, m.name);
  }
});

test('a shell is no box', async () => {
  assert.strictEqual(await look(['user@host:~$ ls', 'a  b', 'user@host:~$ echo hi'], { x: 20, y: 2 }), null);
  assert.strictEqual(await look(['~/project', '❯ git status', ''], { x: 12, y: 1 }), null, 'a ❯ prompt without the rules');
});

test('copy mode shows the history: no box', async () => {
  const shown = [`${' '.repeat(W - 8)}[12/340]`, ...CLAUDE.slice(1)];
  assert.strictEqual(await look(shown, { x: 45, y: 7 }), null);
});

test('in a split window only the pane is read, and an edge that is no border means the layout is old', async () => {
  // Claude in the left pane (60 wide) of a 121-column terminal, a border at column 60, a shell on the right.
  const rule = `\x1b[38;5;244m${'─'.repeat(60)}\x1b[39m`;
  const left = ['', rule, '\x1b[39m❯ hello there', rule, '', '  ⏵⏵ auto mode on'];
  const screen = left.map((r) => `${r}\x1b[61G│\x1b[62Guser@host:~$ ls -la /some/where`);
  const pane = { left: 0, top: 0, width: 60, height: 6 };
  const box = await look(screen, { x: 13, y: 2 }, { cols: 121, pane });
  assert.strictEqual(box.text, 'hello there');
  // The same Claude after the right pane closed: full width, read with the old layout.
  const full = ['', RULE, '\x1b[39m❯ hello there', RULE, '', '  ⏵⏵ auto mode on'];
  assert.strictEqual(await look(full, { x: 13, y: 2 }, { cols: W, pane: { ...pane, height: 6 } }), null);
});

test('the clearing count: every cell of the box rows and one per row, capped', async () => {
  const box = await look(CLAUDE, { x: 45, y: 7 });
  assert.strictEqual(box.inner, W - 4);
  assert.strictEqual(B.clearCount(box), 6 * (W - 4) + 6);
  assert.ok(B.clearCount(box) > [...box.text].length + 6);
  assert.strictEqual((await look(CODEX, { x: 24, y: 7 })).inner, W - 3);
  assert.strictEqual(B.clearCount({ rows: [0, 400], inner: 200 }), B.MAX_KEYS);
  assert.strictEqual(B.MAX_KEYS, require('../lib/remote').CLEAR_MAX);
});

test('paste placeholders are told apart: their text is not on screen', async () => {
  for (const t of ['[Pasted text #1 +42 lines]', 'see [Pasted Content 2048 chars] now', '[Image #2] what is this']) assert.ok(B.pasted(t), t);
  for (const t of ['[Pasted]', 'Image #2', 'pasted text #1']) assert.ok(!B.pasted(t), t);
  const box = await look(['', RULE, '\x1b[39m❯\u00a0fix this [Pasted text #1 +42 lines] please', RULE, ''], { x: 10, y: 2 });
  assert.ok(B.pasted(box.text));
});

test('a hidden cursor (AI Flow Claude): the box is found from the cursor tmux reports, not from xterm\'s', async () => {
  const cols = 40;
  const rule = '─'.repeat(cols);
  const screen = ['', rule, '\x1b[39m❯ 다듬을 질문', rule, '  ⏸ manual mode on · ? for shortcuts', ''];
  const term = new Terminal({ cols, rows: screen.length, allowProposedApi: true, scrollback: 0 });
  const p = { left: 0, top: 0, width: cols, height: screen.length - 1 }; // the last row: tmux's status bar
  let out = '';
  screen.forEach((r, i) => { out += `\x1b[${i + 1};1H${r}`; });
  out += `\x1b[${screen.length};1H`; // where tmux left the client's cursor
  await new Promise((r) => term.write(out, r));
  assert.strictEqual(B.find(B.read(term.buffer.active, p, cols)), null);
  const box = B.find(B.read(term.buffer.active, p, cols, { x: 12, y: 2 }));
  assert.strictEqual(box.kind, 'claude');
  assert.strictEqual(box.text, '다듬을 질문');
});
