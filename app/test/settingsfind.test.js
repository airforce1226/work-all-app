// renderer/settingsfind.js: 설정 검색's matching, the cards it keeps and the folds it opens and puts back.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { findTerms, findRanges, cardFind, findPlan, syncFolds } = require('../renderer/settingsfind');

test('the query splits into lower-case words; blanks give none', () => {
  assert.deepStrictEqual(findTerms('  자동   업데이트 '), ['자동', '업데이트']);
  assert.deepStrictEqual(findTerms('Claude CODE'), ['claude', 'code']);
  assert.deepStrictEqual(findTerms(''), []);
  assert.deepStrictEqual(findTerms('   '), []);
  assert.deepStrictEqual(findTerms(null), []);
});

test('ranges: every occurrence, case-insensitive, Korean mid-word, overlaps merged', () => {
  assert.deepStrictEqual(findRanges('시작할 때 자동 업데이트', ['업데이트']), [[9, 13]]);
  assert.deepStrictEqual(findRanges('서버 모니터링 (서버)', ['서버']), [[0, 2], [9, 11]]);
  assert.deepStrictEqual(findRanges('Claude Code', ['claude']), [[0, 6]]);
  assert.deepStrictEqual(findRanges('모니터링', ['니터']), [[1, 3]], 'inside a word');
  assert.deepStrictEqual(findRanges('abcd', ['abc', 'bcd']), [[0, 4]], 'overlapping terms make one mark');
  assert.deepStrictEqual(findRanges('aaaa', ['aa']), [[0, 4]], 'touching marks paint as one');
  assert.deepStrictEqual(findRanges('없음', ['업데이트']), []);
  assert.deepStrictEqual(findRanges('İstanbul', ['i']), [], 'lower case of another length: no offsets to trust');
});

const card = (title, desc, fold) => [
  { text: title, folded: false }, { text: desc, folded: false }, ...(fold ? [{ text: '자세히', folded: false }, { text: fold, folded: true, fold: 'F' }] : []),
];

test('a card matches when every word is in it; only-folded words say the fold must open', () => {
  const c = card('업데이트', '받을 곳', '사용 중 자동 업데이트: 새 버전을 미리 받아 두고');
  assert.strictEqual(cardFind(c, findTerms('업데이트')), 'shown');
  assert.strictEqual(cardFind(c, findTerms('받을')), 'shown');
  assert.strictEqual(cardFind(c, findTerms('미리')), 'folded', 'only in 자세히');
  assert.strictEqual(cardFind(c, findTerms('업데이트 미리')), 'folded', 'one word on screen, one folded');
  assert.strictEqual(cardFind(c, findTerms('업데이트 터미널')), null, 'every word must be there');
  assert.strictEqual(cardFind(c, findTerms('없는말')), null);
  assert.strictEqual(cardFind(c, []), 'shown', 'no query: everything');
  assert.strictEqual(cardFind(card('Update', 'Get updates from'), findTerms('UPDATE')), 'shown', 'the English screen');
});

test('the plan keeps matching cards, opens only the folds a card needs and never counts or touches a hidden card', () => {
  const cards = [
    { hidden: false, parts: card('터미널', '색 구성표') },
    { hidden: false, parts: card('업데이트', '받을 곳', '미리 받아 두고 3분 동안') },
    { hidden: true, parts: card('계정 관리', '미리 만든 계정') }, // the mode hides it: stays as it is
    { hidden: false, parts: card('자동 대화 내용 비우기', '기준', '미리 요약') },
  ];
  let p = findPlan(cards, findTerms('미리'));
  assert.deepStrictEqual(p.show, [false, true, true, true]);
  assert.strictEqual(p.count, 2, 'the hidden card is not counted');
  assert.deepStrictEqual([...p.open], ['F']);
  p = findPlan(cards, findTerms('터미널'));
  assert.deepStrictEqual(p.show, [true, false, true, false]);
  assert.strictEqual(p.count, 1);
  assert.strictEqual(p.open.size, 0);
  p = findPlan(cards, findTerms('관리'));
  assert.strictEqual(p.count, 0, 'only a hidden card has it: no match');
  p = findPlan(cards, []);
  assert.deepStrictEqual(p.show, [true, true, true, true], 'cleared: every card back');
  assert.strictEqual(p.count, 0);
  assert.strictEqual(p.open.size, 0);
});

test('folds opened by the search go back as they were; folds it did not open are left alone', () => {
  const a = { open: false };
  const b = { open: false };
  const mine = { open: true }; // opened by the person before searching
  const opened = new Map();
  syncFolds(opened, new Set([a, b]));
  assert.deepStrictEqual([a.open, b.open], [true, true]);
  syncFolds(opened, new Set([b])); // the query changed: a is not needed any more
  assert.deepStrictEqual([a.open, b.open], [false, true]);
  syncFolds(opened, new Set([b]));
  assert.strictEqual(b.open, true, 'still needed: stays open');
  syncFolds(opened, new Set()); // Esc
  assert.deepStrictEqual([a.open, b.open, mine.open], [false, false, true]);
  assert.strictEqual(opened.size, 0);
});
