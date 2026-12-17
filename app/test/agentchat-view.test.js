'use strict';
const test = require('node:test');
const assert = require('node:assert');
const C = require('../renderer/agentchat');

test('command completion keeps the agent syntax and an existing task draft', () => {
  assert.strictEqual(C.commandQuery('/sec', 'claude'), 'sec');
  assert.strictEqual(C.commandQuery('/secure analyze', 'claude'), null);
  assert.strictEqual(C.commandQuery('/home/project', 'claude'), null);
  assert.strictEqual(C.commandQuery('$review', 'claude'), null);
  assert.strictEqual(C.commandQuery('$review', 'codex'), 'review');
  assert.strictEqual(C.commandDraft('/secure', '/sec', 'claude'), '/secure ');
  assert.strictEqual(C.commandDraft('/secure', '/secure analyze', 'claude'), '/secure analyze');
  assert.strictEqual(C.commandDraft('$review', '변경 사항 검토', 'codex'), '$review 변경 사항 검토');
});

test('display events build the log; the session id is kept per agent', () => {
  const conv = C.empty();
  assert.strictEqual(C.apply(conv, 'claude', { type: 'session', id: '7e6b9375-f0af-4825-aba3-6dc80ac1d02b' }), null);
  C.apply(conv, 'claude', { type: 'user', text: '안녕', at: 1 });
  const tool = C.apply(conv, 'claude', { type: 'tool', id: 't1', name: 'Bash', summary: 'ls', detail: '{}' }).added;
  assert.strictEqual(tool.result, null);
  const r = C.apply(conv, 'claude', { type: 'tool-result', id: 't1', text: 'a\nb', error: false });
  assert.strictEqual(r.changed, tool);
  assert.strictEqual(tool.result, 'a\nb');
  C.apply(conv, 'claude', { type: 'text', text: '**done**' });
  C.apply(conv, 'claude', { type: 'done', ok: true, ms: 5060, cost: 0.289, turns: 2 });
  assert.deepStrictEqual(conv.claude.items.map((i) => i.k), ['user', 'tool', 'text', 'done']);
  assert.strictEqual(conv.claude.items[3].text, '완료 · 5.1초 · $0.289 · 2턴');
  assert.strictEqual(conv.claude.session, '7e6b9375-f0af-4825-aba3-6dc80ac1d02b');
  assert.deepStrictEqual(conv.codex, { session: null, items: [] }, 'the other agent has its own conversation');
  // A result whose call was not seen still shows; an unknown event does nothing.
  assert.strictEqual(C.apply(conv, 'codex', { type: 'tool-result', id: 'x', text: 'out', error: true }).added.name, '결과');
  assert.strictEqual(C.apply(conv, 'codex', { type: 'nope' }), null);
});

test('done lines, settle and trim', () => {
  assert.strictEqual(C.doneText({ ok: false }), '실패');
  assert.strictEqual(C.doneText({ ok: true, ms: 125000, cost: 1.5 }), '완료 · 2분 5초 · $1.50');
  const conv = C.empty();
  C.apply(conv, 'codex', { type: 'tool', id: 'a', name: 'Shell' });
  C.settle(conv, 'codex');
  assert.strictEqual(conv.codex.items[0].error, true, 'a call cut off by 중지 is not left running');
  for (let i = 0; i < C.MAX_ITEMS + 50; i++) C.apply(conv, 'claude', { type: 'text', text: 'x' + i });
  C.trim(conv.claude);
  assert.strictEqual(conv.claude.items.length, C.MAX_ITEMS);
  assert.strictEqual(conv.claude.items[C.MAX_ITEMS - 1].text, 'x' + (C.MAX_ITEMS + 49), 'the newest stay');
  const big = C.empty();
  for (let i = 0; i < 20; i++) C.apply(big, 'claude', { type: 'text', text: 'y'.repeat(50000) });
  C.trim(big.claude);
  assert.ok(JSON.stringify(big.claude.items).length <= C.MAX_BYTES);
});

test('normalize trusts only what a conversation can hold', () => {
  assert.deepStrictEqual(C.normalize(null), C.empty());
  const c = C.normalize({ agent: 'codex', claude: { session: '$(rm -rf ~)', items: [{ k: 'user', text: 'hi' }, null, 5] }, codex: { session: '01a217b9-b6a1-73d2-81d9-44b4323f6d48' } });
  assert.strictEqual(c.agent, 'codex');
  assert.strictEqual(c.claude.session, null);
  assert.deepStrictEqual(c.claude.items, [{ k: 'user', text: 'hi' }]);
  assert.strictEqual(c.codex.session, '01a217b9-b6a1-73d2-81d9-44b4323f6d48');
  assert.strictEqual(C.normalize({ agent: 'bash' }).agent, 'claude');
});

test('finish: the id goes, with a notice, only when the agent said the resumed conversation is not there', () => {
  const sid = '7e6b9375-f0af-4825-aba3-6dc80ac1d02b';
  const mk = () => { const c = C.empty(); c.claude.session = sid; C.apply(c, 'claude', { type: 'tool', id: 't', name: 'Bash' }); return c; };
  let c = mk();
  const note = C.finish(c, 'claude', { resumed: true }, { stopped: false, started: true, gone: true });
  assert.strictEqual(c.claude.session, null);
  assert.strictEqual(note.k, 'note');
  assert.strictEqual(c.claude.items.at(-1), note);
  assert.strictEqual(c.claude.items[0].error, true, 'the cut-off call is settled too');
  // ssh failed (255), a WA_ERR, a plain error, a stop, a new conversation: the id stays.
  for (const [run, info] of [[{ resumed: true }, { code: 255, started: false, gone: false }], [{ resumed: true }, { code: 1, started: false, gone: false }],
    [{ resumed: true }, { code: 1, started: true, gone: false }], [{ resumed: true }, { stopped: true, gone: true }], [{ resumed: false }, { gone: true }], [null, { gone: true }]]) {
    c = mk();
    assert.strictEqual(C.finish(c, 'claude', run, info), null);
    assert.strictEqual(c.claude.session, sid, JSON.stringify([run, info]));
  }
});
