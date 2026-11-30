// 프로젝트 표시 이름: a project's folder (= its tmux session) keeps the safe ASCII name every remote command needs,
// and the name people see can be anything (한글, digits, spaces). The labels live on the work server in
// ~/.work-all/project-names.json ({ "<folder>": "<label>" }), so every PC of the account shows the same.
'use strict';

const FILE = '.work-all/project-names.json';
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/; // a folder name as remote.isSafeName allows, no slash
const MAX_LABEL = 40;

// A label as shown: one line, no control, zero-width or direction characters, spaces collapsed, at most 40
// characters. '' when nothing is left.
function cleanLabel(s) {
  return Array.from(String(s == null ? '' : s)
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g, ' ')
    .replace(/\s+/g, ' ').trim()).slice(0, MAX_LABEL).join('').trim();
}

// Revised Romanization of a Hangul syllable block, simplified (no sound changes between syllables).
const INITIAL = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'];
const MEDIAL = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'];
const FINAL = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'l', 'l', 'l', 'p', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't'];
function romanizeSyllable(ch) {
  const c = ch.codePointAt(0) - 0xac00;
  if (c < 0 || c > 11171) return null;
  return INITIAL[Math.floor(c / 588)] + MEDIAL[Math.floor((c % 588) / 28)] + FINAL[c % 28];
}

// A folder name for a label: Hangul romanized, ASCII letters and digits kept (lower case), anything else a
// '-'; starts with a letter or digit, at most 64 characters, never '-wt-' (worktree folders) or '__wa'.
// 'project' when nothing usable is left. '주간 보고 2026' -> 'jugan-bogo-2026'.
function folderFor(label) {
  let out = '';
  for (const ch of String(label || '')) {
    const r = romanizeSyllable(ch);
    if (r != null) out += r;
    else if (/[A-Za-z0-9_]/.test(ch)) out += ch.toLowerCase();
    else out += '-';
  }
  return tidy(out) || 'project';
}
// No '-wt-' even after cutting or overlapping matches (x-wt-wt-y), no runs of - or _, no - or _ at either end.
function tidy(s) {
  let out = s;
  for (let prev = ''; prev !== out;) {
    prev = out;
    out = out.replace(/-wt-/g, '-').replace(/__+/g, '_').replace(/-+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 64);
  }
  return out;
}

// The first of folder, folder-2, folder-3 … not in `taken` (a Set of names already used).
function freeFolder(base, taken) {
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const n = tidy(`${tidy(base.slice(0, 60))}-${i}`);
    if (n && !taken.has(n)) return n;
  }
  return tidy(`${base.slice(0, 50)}-${Date.now().toString(36)}`);
}

// The file's JSON as a clean map: only folder keys and non-empty cleaned labels; anything else is dropped.
// strict: a file that is not a JSON object throws instead of reading as empty (a write must not wipe it).
function parse(text, strict = false) {
  let o;
  try { o = JSON.parse(String(text || '').trim() || '{}'); } catch { if (strict) throw new Error('bad names file'); return {}; }
  const out = {};
  if (!o || typeof o !== 'object' || Array.isArray(o)) { if (strict) throw new Error('bad names file'); return out; }
  for (const [k, v] of Object.entries(o)) {
    const label = typeof v === 'string' ? cleanLabel(v) : '';
    if (KEY_RE.test(k) && label && label !== k) out[k] = label;
  }
  return out;
}

// Remote scripts (sh). The map goes base64-encoded, so no label ever reaches the shell as text. The read says
// whether there is a file at all (WA_NONE) so a file that cannot be read is not taken for an empty one.
const readScript = () => `if [ -f ~/${FILE} ]; then echo WA_NAMES; cat ~/${FILE}; else echo WA_NONE; fi\n`;
// The read's output -> { map, ok }: ok false when the file is there but is not a names file.
function parseRead(out) {
  const text = String(out || '');
  const i = text.indexOf('WA_NAMES\n');
  if (i < 0) return { map: {}, ok: /WA_NONE/.test(text) };
  try { return { map: parse(text.slice(i + 9), true), ok: true }; } catch { return { map: parse(text.slice(i + 9)), ok: false }; }
}
function writeScript(map) {
  const clean = parse(JSON.stringify(map || {}));
  const b64 = Buffer.from(JSON.stringify(clean, null, 1) + '\n', 'utf8').toString('base64');
  return `(umask 077; mkdir -p ~/.work-all && t=~/${FILE}.$$ && printf '%s' '${b64}' | base64 -d > "$t" && mv -f "$t" ~/${FILE} && echo WA_OK)\n`;
}

module.exports = { FILE, KEY_RE, cleanLabel, folderFor, freeFolder, parse, parseRead, readScript, writeScript };
