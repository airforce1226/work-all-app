// 업데이트 내역: the user-facing notes of release-notes.json (plain Korean, and from 2026-12-05 English in `en`), embedded
// at build time (tools/build-win.sh writes changes.json: { prevBuild, notes: [{ t, kind, title, more? }] }),
// and which of them a PC has not seen yet. A build number is its UTC time, yyyyMMddHHmmss. Commit subjects
// are never shown: they are written for developers, in English.
'use strict';

// The build's time in ms, or NaN for something that is not a build number.
function buildTime(build) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(build));
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : NaN;
}

const KINDS = ['기능', '수정', '개선'];
// A time with its offset, as the notes are written (2026-11-27T09:01:00+09:00).
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/;

// Notes written from this time on carry an English version too: { ..., "en": { "title": ..., "more"?: ... } }.
const EN_FROM = Date.parse('2026-12-05T00:00:00+09:00');

const enOf = (n) => (n.en && typeof n.en === 'object' && typeof n.en.title === 'string' && n.en.title.trim()
  ? { title: n.en.title.trim(), more: typeof n.en.more === 'string' ? n.en.more.trim() : '' } : null);

// A note as shown, { at (ms), kind, title, more }, or null for one that is not well formed. lang 'en': its
// English version, or null when it has none (a Korean line would mean nothing on an English screen).
function note(n, lang = 'ko') {
  if (!n || typeof n !== 'object' || typeof n.t !== 'string' || !TIME_RE.test(n.t)) return null;
  const at = Date.parse(n.t);
  const title = typeof n.title === 'string' ? n.title.trim() : '';
  if (!Number.isFinite(at) || !KINDS.includes(n.kind) || !title) return null;
  if (lang === 'en') { const e = enOf(n); return e ? { at, kind: n.kind, ...e } : null; }
  return { at, kind: n.kind, title, more: typeof n.more === 'string' ? n.more.trim() : '' };
}

// The problems of a release-notes.json, in words (empty when it is fine): checked by tools/build-win.sh so a
// bad note stops the build instead of disappearing from the page.
function check(file) {
  const notes = file && Array.isArray(file.notes) ? file.notes : null;
  if (!notes) return ['notes 목록이 없습니다'];
  const out = [];
  notes.forEach((n, i) => {
    if (!note(n)) out.push(`notes[${i}]: t(시각+시간대), kind(${KINDS.join('|')}), title이 필요합니다`);
    else if (Date.parse(n.t) >= EN_FROM && !enOf(n)) out.push(`notes[${i}]: 영어판 en.title이 필요합니다 (${n.t})`);
  });
  return out;
}

// The notes written after build `from` (exclusive) and not after build `to`, newest first. Without `from`,
// every one up to `to`.
function between(changes, from, to, lang = 'ko') {
  const list = (changes && Array.isArray(changes.notes)) ? changes.notes : [];
  const lo = from ? buildTime(from) : -Infinity;
  const hi = to ? buildTime(to) : Infinity;
  const out = [];
  for (const n of list) {
    const d = note(n, lang);
    if (d && d.at > lo && d.at <= hi) out.push(d);
  }
  return out.sort((a, b) => b.at - a.at);
}

// What to show once after an update: the build this PC ran before (ui.json seenBuild; for a PC whose last
// build did not record it yet, the build published before this one) to this one. null when there is
// nothing new: a dev run, the same build, a first run with no earlier build known, or no note since.
function news(changes, seenBuild, build, lang = 'ko') {
  if (!build) return null;
  const from = Number(seenBuild) || Number(changes && changes.prevBuild) || 0;
  if (!from || from >= build) return null;
  const items = between(changes, from, build, lang);
  return items.length ? { from, to: build, items } : null;
}

module.exports = { buildTime, check, between, news, KINDS, EN_FROM };
