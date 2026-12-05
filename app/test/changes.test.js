// lib/changes.js: 업데이트 내역 from the plain-Korean notes (release-notes.json) built into changes.json.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { buildTime, check, between, news, KINDS } = require('../lib/changes');

const changes = {
  prevBuild: 20261126030327,
  notes: [
    { t: '2026-11-26T17:43:00+09:00', kind: '기능', title: '채팅 새 메시지 알림을 끌 수 있습니다', more: '체크를 해제하세요.' },
    { t: '2026-11-26T17:42:00+09:00', kind: '기타', title: '모르는 종류는 빠집니다' },
    { t: '2026-11-26T12:03:00+09:00', kind: '수정', title: '받기 버튼이 가려지던 문제' },
    { t: '2026-11-26T10:00:00+09:00', kind: '개선', title: '더 오래된 것' },
  ],
};

test('buildTime reads a build number as UTC and rejects anything else', () => {
  assert.strictEqual(buildTime(20261126084357), Date.UTC(2026, 10, 26, 8, 43, 57));
  assert.ok(Number.isNaN(buildTime(0)));
  assert.ok(Number.isNaN(buildTime('2026-11-26')));
});

test('between keeps the well-formed notes after from and up to to, newest first, time zone respected', () => {
  const r = between(changes, 20261126030327, 20261126084357); // 12:03:27 KST .. 17:43:57 KST
  assert.deepStrictEqual(r.map((c) => c.title), ['채팅 새 메시지 알림을 끌 수 있습니다']);
  assert.deepStrictEqual(r[0], { at: Date.parse('2026-11-26T08:43:00Z'), kind: '기능', title: '채팅 새 메시지 알림을 끌 수 있습니다', more: '체크를 해제하세요.' });
  assert.deepStrictEqual(between(changes, 20261126005900, 20261126084357).map((c) => c.kind), ['기능', '수정', '개선']);
  assert.deepStrictEqual(between(changes, 0, 20261126030327).map((c) => c.kind), ['수정', '개선']);
  assert.deepStrictEqual(between({}, 0, 0), []);
  assert.deepStrictEqual(between({ commits: [{ t: 1, h: 'x', s: 'feat: english' }] }, 0, 0), [], 'commit subjects are never shown');
});

test('news: since the seen build, else the previous published one; nothing for a dev run, same or older build', () => {
  assert.strictEqual(news(changes, 20261126005900, 20261126084357).items.length, 3);
  const viaPrev = news(changes, undefined, 20261126084357);
  assert.strictEqual(viaPrev.from, 20261126030327);
  assert.deepStrictEqual(viaPrev.items.map((c) => c.kind), ['기능']);
  assert.strictEqual(news(changes, 20261126084357, 20261126084357), null);
  assert.strictEqual(news(changes, 20261127000000, 20261126084357), null);
  assert.strictEqual(news(changes, 20261126005900, 0), null);
  assert.strictEqual(news({ notes: changes.notes }, undefined, 20261126084357), null); // no earlier build known
  assert.strictEqual(news(changes, 20261126084400, 20261126090000), null); // no note since
});

test('check names every bad note; the repo\'s release-notes.json passes and reads as plain Korean', () => {
  assert.deepStrictEqual(check({ notes: [] }), []);
  assert.deepStrictEqual(check({}), ['notes 목록이 없습니다']);
  const bad = check({ notes: [{ t: '2026-11-27', kind: '기능', title: 'x' }, { t: '2026-11-27T09:00+09:00', kind: 'feat', title: 'x' }, { t: '2026-11-27T09:00+09:00', kind: '수정', title: ' ' }, { t: '2026-11-27T09:00+09:00', kind: '개선', title: 'ok' }] });
  assert.deepStrictEqual(bad.map((b) => b.slice(0, 9)), ['notes[0]:', 'notes[1]:', 'notes[2]:']);
  const file = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'release-notes.json'), 'utf8'));
  assert.deepStrictEqual(check(file), []);
  for (const n of file.notes) {
    assert.ok(KINDS.includes(n.kind), n.title);
    assert.match(n.title, /[가-힣]/, `${n.title}: written in Korean`);
    assert.doesNotMatch(`${n.title} ${n.more || ''}`, /\b(tmux|ssh|sudo|stdin|pane|hub|commit|config|ui\.json|\w+\.js)\b/i, `${n.title}: no developer words`);
  }
  const times = file.notes.map((n) => Date.parse(n.t));
  assert.deepStrictEqual(times, [...times].sort((a, b) => b - a), 'newest first, a new note goes on top');
});

test('an English screen shows the English version of a note and leaves out notes without one; new notes need it', () => {
  const { between, check, EN_FROM } = require('../lib/changes');
  const notes = [
    { t: '2026-12-05T10:00:00+09:00', kind: '기능', title: '화면 언어', en: { title: 'Screen language', more: 'In Settings.' } },
    { t: '2026-12-01T10:00:00+09:00', kind: '수정', title: '예전 것' },
  ];
  assert.deepStrictEqual(between({ notes }, 0, 0, 'en').map((n) => [n.title, n.more]), [['Screen language', 'In Settings.']]);
  assert.deepStrictEqual(between({ notes }, 0, 0).map((n) => n.title), ['화면 언어', '예전 것']);
  assert.ok(Date.parse(notes[0].t) >= EN_FROM);
  assert.deepStrictEqual(check({ notes }), []);
  assert.strictEqual(check({ notes: [{ t: '2026-12-05T10:00:00+09:00', kind: '기능', title: '영어판 없음' }] }).length, 1);
});
