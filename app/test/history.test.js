// lib/history.js: the phone's conversation from Claude Code's transcript. Its python is run here on a fake transcript.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const rmTree = require('./rmtree');
const H = require('../lib/history');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-hist-'));
test.after(() => rmTree(tmp));
const pyFile = path.join(tmp, 'wa_hist.py');
fs.writeFileSync(pyFile, /<<'WA_PY'\n([\s\S]*)\nWA_PY/.exec(H.script({ pane: '%1' }))[1]);

function py(fn, ...args) {
  const code = 'import importlib.util, json, sys\n' +
    `spec = importlib.util.spec_from_file_location('m', ${JSON.stringify(pyFile)}); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\n` +
    `print(json.dumps(getattr(m, ${JSON.stringify(fn)})(*json.loads(sys.stdin.read()))))`;
  return JSON.parse(execFileSync('python3', ['-c', code], { input: JSON.stringify(args), encoding: 'utf8', env: { ...process.env, HOME: tmp } }));
}

const at = '2026-12-02T13:00:00.000Z';
const user = (content, extra = {}) => ({ type: 'user', timestamp: at, message: { role: 'user', content }, ...extra });
const ai = (id, content, extra = {}) => ({ type: 'assistant', timestamp: at, message: { id, role: 'assistant', model: 'claude', content }, ...extra });
const write = (name, entries) => {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n');
  return f;
};

test('what was said is kept: prompts and Claude\'s text; tools, thinking, meta, side chains, commands, reminders dropped', () => {
  const f = write('a.jsonl', [
    { type: 'permission-mode', mode: 'default' },
    user('첫 질문입니다'),
    ai('m1', [{ type: 'thinking', thinking: '생각' }]),
    ai('m1', [{ type: 'text', text: '살펴보겠습니다.' }]),
    ai('m1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]),
    user([{ type: 'tool_result', tool_use_id: 't1', content: 'output' }]),
    ai('m1', [{ type: 'text', text: '끝났습니다.' }]),
    user('<command-name>/clear</command-name>'),
    user('<local-command-stdout>ok</local-command-stdout>'),
    user('Caveat: meta', { isMeta: true }),
    user('agent prompt', { isSidechain: true }),
    ai('m9', [{ type: 'text', text: 'agent answer' }], { isSidechain: true }),
    user([{ type: 'text', text: '<system-reminder>\nnoise\n</system-reminder>' }]),
    user([{ type: 'text', text: '<system-reminder>x</system-reminder>\n둘째 질문' }, { type: 'image', source: {} }]),
    { type: 'attachment', timestamp: at, attachment: { type: 'queued_command', commandMode: 'prompt', prompt: '일하는 중에 넣은 말' } },
    { type: 'attachment', timestamp: at, attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: '<task-notification>done</task-notification>' } },
    user('[Request interrupted by user]'),
    ai('m2', [{ type: 'text', text: 'No response requested.' }], { message: { id: 'm2', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } }),
    ai('m3', [{ type: 'text', text: '답입니다' }]),
    '{"type":"assistant","message":{"id":"m4","content":[{"type":"te', // still being written
  ]);
  const [msgs, more] = py('page', f, null);
  assert.deepStrictEqual(msgs.map((m) => [m.role, m.text]), [
    ['me', '첫 질문입니다'],
    ['ai', '살펴보겠습니다.\n\n끝났습니다.'],
    ['me', '둘째 질문'],
    ['me', '일하는 중에 넣은 말'],
    ['ai', '답입니다'],
  ]);
  assert.strictEqual(more, false);
  assert.strictEqual(msgs[0].at, Date.parse(at));
  const bytes = fs.readFileSync(f);
  assert.strictEqual(bytes.subarray(msgs[1].i).toString('utf8').split('\n')[0], JSON.stringify(ai('m1', [{ type: 'text', text: '살펴보겠습니다.' }])), 'i: the byte offset of its first line');
});

test('pages: the newest 40, then older ones by before, more until the start; long texts cut', () => {
  const entries = [];
  for (let k = 0; k < 100; k++) {
    entries.push(user(`질문 ${k}`));
    entries.push({ type: 'progress', data: 'x'.repeat(5000) }); // other lines between, read past in chunks
    entries.push(ai(`a${k}`, [{ type: 'text', text: k === 99 ? '긴'.repeat(7000) : `답 ${k}` }]));
  }
  const f = write('b.jsonl', entries);
  const [p1, more1] = py('page', f, null);
  assert.strictEqual(p1.length, H.PAGE);
  assert.strictEqual(more1, true);
  assert.strictEqual(p1[0].text, '질문 80');
  assert.strictEqual(p1[39].text.length, H.MAX_CHARS + 1, 'cut, with …');
  const [p2, more2] = py('page', f, p1[0].i);
  assert.deepStrictEqual([p2[0].text, p2[39].text, more2], ['질문 60', '답 79', true]);
  const [p3] = py('page', f, p2[0].i);
  const [p5, more5] = py('page', f, py('page', f, p3[0].i)[0][0].i);
  assert.deepStrictEqual([p5.length, p5[0].text, more5], [40, '질문 0', false]);
  assert.deepStrictEqual(py('page', f, 0), [[], false]);
});

test('answer: a bad pane is none; script and parse', () => {
  assert.deepStrictEqual(py('answer', { pane: 'x' }), { none: true });
  assert.throws(() => H.script({ pane: 'work-all:1' }), /pane id/);
  const s = H.script({ pane: '%3', before: 120 });
  assert.match(s, /^\(command -v python3/);
  assert.match(s, /main\('([A-Za-z0-9+/=]+)'\)/);
  const req = JSON.parse(Buffer.from(/main\('([A-Za-z0-9+/=]+)'\)/.exec(s)[1], 'base64').toString());
  assert.deepStrictEqual(req, { pane: '%3', before: 120 });
  assert.deepStrictEqual(JSON.parse(Buffer.from(/main\('([^']+)'\)/.exec(H.script({ pane: '%3', sid: 'abc', size: 9 }))[1], 'base64').toString()), { pane: '%3', sid: 'abc', size: 9 });
  assert.deepStrictEqual(H.parse('noise\nWA_HIST {"none":true}\n'), { none: true });
  assert.throws(() => H.parse('WA_HIST {"error":"OSError: x"}'), /대화 기록을 읽지 못했습니다/);
  assert.throws(() => H.parse('bash: error'), /알아보지 못했습니다/);
});
