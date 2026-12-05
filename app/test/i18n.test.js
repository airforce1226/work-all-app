// English screen (renderer/i18n.js, app/i18n/en.json, tools/i18n-extract.js, lib/lang.js).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { makeTranslator } = require('../renderer/i18n');
const { tokenize, extractJs, extractHtml, extractAll, loadDict } = require('../tools/i18n-extract');
const lang = require('../lib/lang');

test('translator: exact text, kept spaces, filled parts translated in turn, joined lines, misses told once', () => {
  const missed = [];
  const tr = makeTranslator({
    '설정': 'Settings', '{0}개 선택': '{0} selected', '저장하지 못했습니다: {0}': 'Could not save: {0}',
    '권한이 없습니다': 'No permission', '{0}에서 {1} 열기': 'open {1} on {0}', '를': '', '빈 값': null,
    '{0}일': '{0} days', '{0} 배포': 'Deploy {0}', '배포': 'Deploy', ' · {0}에 요청': ' · requested {0}',
  }, (t) => missed.push(t));
  assert.strictEqual(tr('설정'), 'Settings');
  assert.strictEqual(tr('  설정 '), '  Settings ');
  assert.strictEqual(tr('3개 선택'), '3 selected');
  assert.strictEqual(tr('저장하지 못했습니다: 권한이 없습니다'), 'Could not save: No permission');
  assert.strictEqual(tr('서버에서 설정 열기'), 'open Settings on 서버'); // a part left Korean is fine with enough fixed text
  assert.strictEqual(tr('3일'), '3 days');
  assert.strictEqual(tr('회의 준비하는 일'), '회의 준비하는 일'); // "{0}일" is too little to read a Korean part into
  assert.strictEqual(tr('로그 · 배포'), '로그 · Deploy'); // the parts first, not "{0} 배포" over the whole
  assert.strictEqual(tr(' · 3에 요청'), ' · requested 3'); // a key with edge spaces still matches
  assert.strictEqual(tr('설정\n3개 선택'), 'Settings\n3 selected');
  assert.strictEqual(tr('설정 · 3개 선택'), 'Settings · 3 selected');
  assert.strictEqual(tr('를'), '');
  assert.strictEqual(tr('빈 값'), '빈 값');
  assert.strictEqual(tr('hello'), 'hello');
  assert.strictEqual(tr('모르는 말'), '모르는 말');
  tr('모르는 말');
  assert.deepStrictEqual(missed, ['회의 준비하는 일', '빈 값', '모르는 말']); // a filled part is not a text of its own
});

test('translator: long Korean output (many lines) costs milliseconds, not seconds', () => {
  const tr = makeTranslator(loadDict());
  const text = Array.from({ length: 400 }, (_, i) => `커밋 메시지 한글 로그 줄 배포 수정 ${i}`).join('\n');
  const t0 = Date.now();
  tr(text);
  assert.ok(Date.now() - t0 < 500, `took ${Date.now() - t0} ms`);
});

test('extractor: literals, + chains and templates become keys; comments and regexes do not', () => {
  const keys = (src) => extractJs(src).map((k) => k.key);
  assert.deepStrictEqual(keys("el('b', null, '저장'); // 주석\n/* 블록 주석 */"), ['저장']);
  assert.deepStrictEqual(keys("flash('저장하지 못했습니다: ' + errText(err));"), ['저장하지 못했습니다: {0}']);
  assert.deepStrictEqual(keys('t.textContent = `${n}개 중 ${a.b(c)}개`;'), ['{0}개 중 {1}개']);
  assert.deepStrictEqual(keys('x = `${on ? \'켜짐\' : \'꺼짐\'} 상태`;'), ['켜짐', '꺼짐', '{0} 상태']);
  assert.deepStrictEqual(keys("if (/이미|exists/.test(m)) a = b / 2; s = '끝';"), ['끝']);
  assert.deepStrictEqual(keys("s = '줄\\n바꿈' + \"따옴표\";"), ['줄\n바꿈따옴표']);
  assert.deepStrictEqual(keys("x = '합 ' + (a + b) + '개';"), ['합 {0}개']); // a bracketed sum is one value
  assert.deepStrictEqual(keys("i++ / 2; s = '가';"), ['가']);
  assert.ok(tokenize('a = `x${`y${1}`}`;').some((t) => t.t === 'tpl'));
  assert.deepStrictEqual(extractHtml('<button title="설정 열기">설정</button><script>x("무시")</script>').map((k) => k.key).sort(), ['설정', '설정 열기']);
});

const KOREAN_ON_PURPOSE = new Set(['한국어', '언어 · Language']); // language names stay in their own language

test('en.json covers every Korean text the app can show, with the placeholders of its key', () => {
  const dict = loadDict();
  const missing = [...new Set(extractAll().map((k) => k.key))].filter((k) => !(k in dict));
  assert.deepStrictEqual(missing, [], 'add these keys to app/i18n/en.json (node tools/i18n-extract.js --missing): English, or null for text never on screen');
  const ph = (s) => (s.match(/\{\d+\}/g) || []).sort().join();
  for (const [k, v] of Object.entries(dict)) {
    assert.ok(v === null || typeof v === 'string', k);
    if (typeof v === 'string') { assert.strictEqual(ph(v), ph(k), `placeholders of ${k}`); if (!KOREAN_ON_PURPOSE.has(k)) assert.doesNotMatch(v, /[가-힣]/, `still Korean: ${k}`); }
  }
});

test('language: a set choice wins; auto follows the system; the first decision pins old installs and internal builds to Korean', () => {
  assert.strictEqual(lang.resolve('en', ['ko-KR']), 'en');
  assert.strictEqual(lang.resolve('auto', ['ko-KR', 'en-US']), 'ko');
  assert.strictEqual(lang.resolve('auto', ['en-GB']), 'en');
  assert.strictEqual(lang.resolve('auto', ['kok-IN']), 'en');
  assert.strictEqual(lang.resolve('auto', []), 'ko');
  assert.deepStrictEqual(lang.decide({ lang: 'en' }, { hadConfig: true, internal: true, systemLangs: ['ko'] }), { pref: 'en', lang: 'en', write: null });
  assert.deepStrictEqual(lang.decide(null, { hadConfig: false, internal: false, systemLangs: ['de-DE'] }), { pref: 'auto', lang: 'en', write: { lang: 'auto' } });
  assert.deepStrictEqual(lang.decide(null, { hadConfig: true, internal: false, systemLangs: ['en-US'] }), { pref: 'ko', lang: 'ko', write: { lang: 'ko' } });
  assert.deepStrictEqual(lang.decide({ lang: 'xx' }, { hadConfig: false, internal: true, systemLangs: ['en-US'] }), { pref: 'ko', lang: 'ko', write: { lang: 'ko' } });
});
