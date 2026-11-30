// lib/prompts.js: 요청 기록 of a pane. The python's parts run through python3 against a fake home.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const rmTree = require('./rmtree');
const { execFileSync } = require('child_process');
const prompts = require('../lib/prompts');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-prompts-'));
test.after(() => rmTree(tmp));
const pyFile = path.join(tmp, 'wa_prompts.py');
fs.writeFileSync(pyFile, prompts.PY);
const home = path.join(tmp, 'home');

// Calls one function of the python with JSON arguments under the fake home; returns its JSON result.
function py(fn, ...args) {
  const code = 'import importlib.util, json, sys\n' +
    `spec = importlib.util.spec_from_file_location('m', ${JSON.stringify(pyFile)}); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\n` +
    `r = getattr(m, ${JSON.stringify(fn)})(*json.loads(sys.stdin.read()))\n` +
    'print(json.dumps(r, default=sorted))';
  return JSON.parse(execFileSync('python3', ['-c', code], { input: JSON.stringify(args), encoding: 'utf8', env: { ...process.env, HOME: home } }));
}
const jsonl = (file, rows) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n'); };

const proj = path.join(home, 'project', 'alpha');
const other = path.join(home, 'project', 'beta');
fs.mkdirSync(proj, { recursive: true });
fs.mkdirSync(other, { recursive: true });
fs.symlinkSync(proj, path.join(home, 'alpha-link'));

test('Claude: the requests of the folder from every account folder, by conversation, in time order', () => {
  jsonl(path.join(home, '.claude', 'history.jsonl'), [
    { display: '두 번째', timestamp: 2000, project: proj, sessionId: 's1' },
    { display: '첫 번째', timestamp: 1000, project: proj, sessionId: 's1' },
    { display: '다른 폴더', timestamp: 1500, project: other, sessionId: 's9' },
    'not json',
    { display: '   ', timestamp: 1600, project: proj, sessionId: 's1' },
    { display: 'no session', timestamp: 1700, project: proj },
  ]);
  jsonl(path.join(home, '.claude-2', 'history.jsonl'), [
    { display: '계정 바꾼 뒤', timestamp: 3000, project: path.join(home, 'alpha-link'), sessionId: 's1' },
    { display: '두 번째', timestamp: 2000, project: proj, sessionId: 's1' }, // the same entry in both folders
    { display: 'x'.repeat(5000), timestamp: 4000, project: proj, sessionId: 's2' },
  ]);
  const r = py('claude_prompts', proj, null);
  assert.deepStrictEqual(Object.keys(r).sort(), ['s1', 's2']);
  assert.deepStrictEqual(r.s1, [[1000, '첫 번째'], [2000, '두 번째'], [3000, '계정 바꾼 뒤']], 'symlinked folder counts, duplicates once');
  assert.strictEqual(r.s2[0][1].length, 4000 + 2, 'a long request is clipped');
  assert.deepStrictEqual(Object.keys(py('claude_prompts', other, null)), ['s9']);
});

test('Codex: requests matched to the folder by the rollout\'s session_meta; the conversation now is the newest rollout since the start', () => {
  const sessions = path.join(home, '.codex', 'sessions', '2026', '11', '25');
  const ids = ['01a00000-0000-7000-8000-000000000001', '01a00000-0000-7000-8000-000000000002', '01a00000-0000-7000-8000-000000000003'];
  const rollout = (id, cwd, mtime) => {
    const f = path.join(sessions, `rollout-2026-11-25T10-00-00-${id}.jsonl`);
    jsonl(f, [{ type: 'session_meta', payload: { id, cwd, base_instructions: { text: 'long' } } }, { type: 'event' }]);
    fs.utimesSync(f, mtime, mtime);
  };
  rollout(ids[0], proj, 1000);
  rollout(ids[1], other, 3000);
  rollout(ids[2], proj, 2000);
  jsonl(path.join(home, '.codex', 'history.jsonl'), [
    { session_id: ids[0], ts: 1, text: '오래된 요청' },
    { session_id: ids[1], ts: 2, text: '다른 폴더' },
    { session_id: ids[2], ts: 3.5, text: '지금 요청' },
    { session_id: 'no-rollout', ts: 4, text: '세션 파일 없음' },
  ]);
  jsonl(path.join(home, '.codex', 'session_index.jsonl'), [{ id: ids[2], thread_name: '이름 붙은 대화' }]);
  const [out, names, now] = py('codex_prompts', path.join(home, '.codex'), proj, 1500);
  assert.deepStrictEqual(out, { [ids[0]]: [[1000, '오래된 요청']], [ids[2]]: [[3500, '지금 요청']] });
  assert.strictEqual(names[ids[2]], '이름 붙은 대화');
  assert.strictEqual(now, ids[2], 'written after the process started, in its folder');
  assert.strictEqual(py('codex_prompts', path.join(home, '.codex'), proj, 0)[2], null, 'no process: no conversation now');
  assert.strictEqual(py('codex_prompts', path.join(home, '.codex'), proj, 9000)[2], null, 'nothing written since');
});

test('historyScript takes a pane id only; parse reads the line and turns error codes into messages', () => {
  assert.throws(() => prompts.historyScript("%1'; rm -rf ~"), /pane id/);
  assert.match(prompts.historyScript('%12'), /python3 - '%12' <<'WA_PY'/);
  const r = prompts.parse('noise\nWA_PROMPTS {"agent":"claude","folder":"/p","current":"s","sessions":[]}\n');
  assert.deepStrictEqual(r, { agent: 'claude', folder: '/p', current: 's', sessions: [] });
  assert.throws(() => prompts.parse('WA_PROMPTS {"error":"nopane"}\n'), /선택된 화면을 찾지 못했습니다/);
  assert.throws(() => prompts.parse('Traceback: boom\n'), /서버의 답을 알아보지 못했습니다: Traceback: boom/);
});

test('Claude: a pasted text is shown as pasted, from the entry or the paste cache; a pruned one keeps its placeholder', () => {
  const folder = path.join(home, '.claude-3');
  jsonl(path.join(folder, 'history.jsonl'), [
    { display: '[Pasted text #1 +1 lines] 이거 봐줘', pastedContents: { 1: { id: '1', type: 'text', content: 'line a\nline b' } }, timestamp: 1, project: other, sessionId: 'p1' },
    { display: '[Pasted text #1 +30 lines]', pastedContents: { 1: { id: '1', type: 'text', contentHash: 'abcdef0123456789' } }, timestamp: 2, project: other, sessionId: 'p1' },
    { display: '[Pasted text #2 +30 lines]', pastedContents: { 2: { id: '2', type: 'text', contentHash: '1111111111111111' } }, timestamp: 3, project: other, sessionId: 'p1' },
    { display: '[Pasted text #1 +3 lines]', pastedContents: { 1: { id: '1', type: 'text', contentHash: '../../etc/passwd' } }, timestamp: 4, project: other, sessionId: 'p1' },
  ]);
  fs.mkdirSync(path.join(folder, 'paste-cache'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'paste-cache', 'abcdef0123456789.txt'), '긴 붙여넣기');
  assert.deepStrictEqual(py('claude_prompts', other, null).p1.map((x) => x[1]),
    ['line a\nline b 이거 봐줘', '긴 붙여넣기', '[Pasted text #2 +30 lines]', '[Pasted text #1 +3 lines]']);
});

test('odd values do not stop the script: an infinite time, a non-string folder, a non-dict meta', () => {
  jsonl(path.join(home, '.claude-4', 'history.jsonl'), [
    '{"display": "inf", "timestamp": Infinity, "project": ' + JSON.stringify(other) + ', "sessionId": "o1"}',
    { display: 'obj project', timestamp: 1, project: { a: 1 }, sessionId: 'o1' },
    { display: 'list', timestamp: [1], project: other, sessionId: 'o1' },
  ]);
  assert.deepStrictEqual(py('claude_prompts', other, null).o1, [[0, 'inf'], [0, 'list']]);
  const sessions = path.join(home, '.codex-odd', 'sessions', '2026', '11', '25');
  jsonl(path.join(sessions, 'rollout-2026-11-25T10-00-00-01a00000-0000-7000-8000-00000000000a.jsonl'), [{ type: 'session_meta', payload: { id: 'x', cwd: 5 } }]);
  jsonl(path.join(home, '.codex-odd', 'history.jsonl'), ['{"session_id": "01a00000-0000-7000-8000-00000000000a", "ts": -Infinity, "text": "t"}']);
  assert.deepStrictEqual(py('codex_prompts', path.join(home, '.codex-odd'), other, 1), [{}, {}, null]);
});
