'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRefiner, MAX_CHARS } = require('../lib/question-refine');

test('question refinement passes the draft unchanged to the company model', async () => {
  const draft = '한글 초안\n두 번째 줄';
  const refine = createRefiner(async (text) => {
    assert.equal(text, draft);
    return '<think>편집 방향</think>\n다듬은 질문\n두 번째 줄';
  });
  assert.equal(await refine(draft), '다듬은 질문\n두 번째 줄');
});

test('question refinement rejects empty and oversized work before inference', async () => {
  const refine = createRefiner(() => assert.fail('the model should not run'));
  for (const draft of [null, ' \n ', '가'.repeat(MAX_CHARS + 1)]) {
    await assert.rejects(refine(draft), /4,000자 이하/);
  }
});

test('question refinement allows only one request and recovers after an error', async () => {
  const unavailable = new Error('model unavailable');
  let fail;
  const blocked = new Promise((_, reject) => { fail = reject; });
  const refine = createRefiner((draft) => draft === '먼저' ? blocked : '다듬은 결과');
  const first = refine('먼저');
  await assert.rejects(refine('나중'), /다른 질문을 다듬고 있습니다/);
  fail(unavailable);
  await assert.rejects(first, unavailable);
  assert.equal(await refine('다시'), '다듬은 결과');
});

test('question refinement rejects an empty or oversized model response', async () => {
  const refine = createRefiner((draft) => draft === '빈 답' ? ' ' : '가'.repeat(12_001));
  await assert.rejects(refine('빈 답'), /질문을 다듬지 못했습니다/);
  await assert.rejects(refine('긴 답'), /질문을 다듬지 못했습니다/);
});
