#!/usr/bin/env node
// Lists the Korean text the app can put on screen, as keys for app/i18n/en.json (see renderer/i18n.js).
// A small JS tokenizer (no parser dependency) finds string and template literals with Hangul,
// skipping comments and regex literals. A literal joined with + to other values becomes one key with
// {0}, {1} for the other parts, as does a template literal with ${…}; literals inside ${…} are keys
// of their own. HTML files give their text and title/placeholder values.
//
//   node tools/i18n-extract.js            all keys, one JSON array
//   node tools/i18n-extract.js --missing  keys en.json lacks (what test/i18n.test.js fails on)
//   node tools/i18n-extract.js --stale    en.json keys no file produces any more
'use strict';
const fs = require('fs');
const path = require('path');

const HANGUL = /[가-힣ㄱ-ㆎ]/;
const APP = path.join(__dirname, '..');
// The files whose text reaches the screen. lib/ is in because main hands its messages to the page.
const SOURCES = () => [
  'main.js', 'preload.js',
  ...fs.readdirSync(path.join(APP, 'lib')).filter((f) => f.endsWith('.js')).map((f) => `lib/${f}`),
  ...fs.readdirSync(path.join(APP, 'renderer')).filter((f) => /\.(js|html)$/.test(f) && f !== 'i18n.js').map((f) => `renderer/${f}`),
];

const KEYWORDS_BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await']);
const PUNC3 = ['>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??='];
const PUNC2 = ['=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**', '<<', '>>'];

function decodeEscapes(raw) {
  return raw.replace(/\\(u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|\r\n|[\s\S])/g, (all, e, u1, u2, x) => {
    if (u1) return String.fromCodePoint(parseInt(u1, 16));
    if (u2) return String.fromCharCode(parseInt(u2, 16));
    if (x) return String.fromCharCode(parseInt(x, 16));
    if (e === '\n' || e === '\r\n') return '';
    return { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' }[e] ?? e;
  });
}

// Tokens: { t: 'str', v, line } | { t: 'tpl', quasis: [cooked], exprs: [tokens[]], line } |
// { t: 'name', v } | { t: 'num' } | { t: 'regex' } | { t: 'p', v }.
function tokenize(src) {
  let i = 0;
  let line = 1;
  function scan(stopAtBrace) {
    const out = [];
    let depth = 0;
    const prevSig = () => out[out.length - 1];
    while (i < src.length) {
      const c = src[i];
      if (c === '\n') { line++; i++; continue; }
      if (/\s/.test(c)) { i++; continue; }
      if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (c === '/' && src[i + 1] === '*') {
        const end = src.indexOf('*/', i + 2);
        const stop = end < 0 ? src.length : end + 2;
        for (let k = i; k < stop; k++) if (src[k] === '\n') line++;
        i = stop;
        continue;
      }
      if (c === '"' || c === "'") {
        const start = i++;
        const l0 = line;
        while (i < src.length && src[i] !== c) { if (src[i] === '\\') i++; if (src[i] === '\n') line++; i++; }
        out.push({ t: 'str', v: decodeEscapes(src.slice(start + 1, i)), line: l0 });
        i++;
        continue;
      }
      if (c === '`') {
        i++;
        const l0 = line;
        const quasis = [];
        const exprs = [];
        let buf = '';
        while (i < src.length && src[i] !== '`') {
          if (src[i] === '\\') { buf += src[i] + src[i + 1]; if (src[i + 1] === '\n') line++; i += 2; continue; }
          if (src[i] === '$' && src[i + 1] === '{') {
            quasis.push(decodeEscapes(buf)); buf = '';
            i += 2;
            exprs.push(scan(true));
            i++; // the closing }
            continue;
          }
          if (src[i] === '\n') line++;
          buf += src[i++];
        }
        quasis.push(decodeEscapes(buf));
        i++;
        out.push({ t: 'tpl', quasis, exprs, line: l0 });
        continue;
      }
      if (c === '/') {
        const p = prevSig();
        // After a value (name, literal, closing bracket, postfix ++/--) a / divides.
        const regexOk = !p || (p.t === 'p' && !/^([)\]}]|\+\+|--)$/.test(p.v)) || (p.t === 'name' && KEYWORDS_BEFORE_REGEX.has(p.v));
        if (regexOk) {
          i++;
          let inClass = false;
          while (i < src.length) {
            const d = src[i];
            if (d === '\\') { i += 2; continue; }
            if (d === '[') inClass = true; else if (d === ']') inClass = false;
            else if (d === '/' && !inClass) break;
            else if (d === '\n') break;
            i++;
          }
          i++;
          while (/[a-z]/i.test(src[i] || '')) i++;
          out.push({ t: 'regex' });
          continue;
        }
      }
      if (/[A-Za-z_$\u0080-￿]/.test(c)) {
        const m = /^[A-Za-z0-9_$\u0080-￿]+/.exec(src.slice(i, i + 200));
        out.push({ t: 'name', v: m[0] });
        i += m[0].length;
        continue;
      }
      if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
        const m = /^[0-9a-fA-FxXoObBn_.eE]+/.exec(src.slice(i, i + 100));
        out.push({ t: 'num' });
        i += m[0].length;
        continue;
      }
      if (c === '{') depth++;
      if (c === '}') {
        if (stopAtBrace && depth === 0) return out;
        depth--;
      }
      const p3 = PUNC3.find((p) => src.startsWith(p, i));
      const p2 = !p3 && PUNC2.find((p) => src.startsWith(p, i));
      const v = p3 || p2 || c;
      out.push({ t: 'p', v });
      i += v.length;
    }
    return out;
  }
  return scan(false);
}

const OPEN = { '(': ')', '[': ']', '{': '}' };
const CLOSE = { ')': '(', ']': '[', '}': '{' };
const isPlus = (tok) => tok && tok.t === 'p' && tok.v === '+';
const hasHangul = (tok) => (tok.t === 'str' && HANGUL.test(tok.v)) || (tok.t === 'tpl' && tok.quasis.some((q) => HANGUL.test(q)));

// The operand that ends at index `end` (inclusive) / starts at `start`: names, literals, member
// access, calls and brackets. Returns its first / last index, or -1.
function operandLeft(toks, end) {
  let k = end;
  let seen = false;
  while (k >= 0) {
    const tk = toks[k];
    if (tk.t === 'p' && CLOSE[tk.v]) {
      let d = 0;
      for (; k >= 0; k--) { const x = toks[k]; if (x.t === 'p' && CLOSE[x.v]) d++; else if (x.t === 'p' && OPEN[x.v]) { d--; if (d === 0) break; } }
      seen = true; k--; continue;
    }
    if (tk.t === 'name' || tk.t === 'num' || tk.t === 'str' || tk.t === 'tpl' || tk.t === 'regex') {
      if (seen && toks[k + 1] && !(toks[k + 1].t === 'p' && ['.', '?.', '(', '['].includes(toks[k + 1].v))) break;
      seen = true; k--; continue;
    }
    if (tk.t === 'p' && (tk.v === '.' || tk.v === '?.')) { k--; continue; }
    break;
  }
  return seen ? k + 1 : -1;
}
function operandRight(toks, start) {
  let k = start;
  let seen = false;
  while (k < toks.length) {
    const tk = toks[k];
    if (tk.t === 'p' && (tk.v === '!' || tk.v === '-') && !seen) { k++; continue; }
    if (tk.t === 'p' && OPEN[tk.v]) {
      if (seen && tk.v === '{') break;
      let d = 0;
      for (; k < toks.length; k++) { const x = toks[k]; if (x.t === 'p' && OPEN[x.v]) d++; else if (x.t === 'p' && CLOSE[x.v]) { d--; if (d === 0) break; } }
      seen = true; k++; continue;
    }
    if (tk.t === 'name' || tk.t === 'num' || tk.t === 'str' || tk.t === 'tpl' || tk.t === 'regex') {
      if (seen && !(toks[k - 1].t === 'p' && ['.', '?.'].includes(toks[k - 1].v))) break;
      seen = true; k++; continue;
    }
    if (tk.t === 'p' && (tk.v === '.' || tk.v === '?.')) { k++; continue; }
    break;
  }
  return seen ? k - 1 : -1;
}

// One key from a run of operands: literal text as is, everything else as {n}.
function keyOf(ops) {
  let n = 0;
  let key = '';
  for (const op of ops) {
    if (op.length === 1 && op[0].t === 'str') key += op[0].v;
    else if (op.length === 1 && op[0].t === 'tpl') op[0].quasis.forEach((q, i) => { key += q; if (i < op[0].exprs.length) key += `{${n++}}`; });
    else key += `{${n++}}`;
  }
  return key;
}

function extractTokens(toks, emit) {
  const used = new Set();
  for (let k = 0; k < toks.length; k++) {
    const tk = toks[k];
    if (tk.t === 'tpl') tk.exprs.forEach((e) => extractTokens(e, emit));
    if (used.has(k) || !hasHangul(tk)) continue;
    // Widen to the whole a + b + c chain around this literal.
    let first = k;
    let last = k;
    for (;;) {
      if (!isPlus(toks[first - 1])) break;
      const s = operandLeft(toks, first - 2);
      if (s < 0) break;
      first = s;
    }
    for (;;) {
      if (!isPlus(toks[last + 1])) break;
      const e = operandRight(toks, last + 2);
      if (e < 0) break;
      last = e;
    }
    const ops = [];
    let cur = [];
    let depth = 0; // only a + outside brackets joins operands: (a + b) is one value
    for (let j = first; j <= last; j++) {
      const x = toks[j];
      if (x.t === 'p' && OPEN[x.v]) depth++;
      else if (x.t === 'p' && CLOSE[x.v]) depth--;
      if (depth === 0 && isPlus(x) && cur.length) { ops.push(cur); cur = []; continue; }
      cur.push(x);
      used.add(j);
    }
    if (cur.length) ops.push(cur);
    const key = keyOf(ops);
    if (HANGUL.test(key)) emit(key, tk.line);
  }
}

function extractJs(src) {
  const keys = [];
  extractTokens(tokenize(src), (key, line) => keys.push({ key, line }));
  return keys;
}

function decodeEntities(s) {
  return s.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (a, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' }[e]));
}
function extractHtml(src) {
  const keys = [];
  const lineAt = (i) => src.slice(0, i).split('\n').length;
  const body = src.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, (m) => m.replace(/[^\n]/g, ' '));
  for (const m of body.matchAll(/>([^<]+)</g)) {
    const t = decodeEntities(m[1]).trim();
    if (HANGUL.test(t)) keys.push({ key: t, line: lineAt(m.index) });
  }
  for (const m of body.matchAll(/\s(?:title|placeholder|aria-label|alt|label)="([^"]*)"/g)) {
    const t = decodeEntities(m[1]);
    if (HANGUL.test(t)) keys.push({ key: t, line: lineAt(m.index) });
  }
  return keys;
}

// [{ key, file, line }] over the app's screen sources.
function extractAll() {
  const out = [];
  for (const f of SOURCES()) {
    const src = fs.readFileSync(path.join(APP, f), 'utf8');
    const keys = f.endsWith('.html') ? extractHtml(src) : extractJs(src);
    for (const k of keys) out.push({ ...k, file: f });
  }
  return out;
}

function loadDict() { return JSON.parse(fs.readFileSync(path.join(APP, 'i18n', 'en.json'), 'utf8')); }

if (require.main === module) {
  const all = extractAll();
  const keys = [...new Set(all.map((k) => k.key))];
  const arg = process.argv[2];
  if (arg === '--missing') {
    const dict = loadDict();
    process.stdout.write(JSON.stringify(keys.filter((k) => !(k in dict)), null, 1) + '\n');
  } else if (arg === '--stale') {
    const dict = loadDict();
    const have = new Set(keys);
    process.stdout.write(JSON.stringify(Object.keys(dict).filter((k) => !have.has(k)), null, 1) + '\n');
  } else if (arg === '--where') {
    process.stdout.write(JSON.stringify(all, null, 1) + '\n');
  } else {
    process.stdout.write(JSON.stringify(keys, null, 1) + '\n');
  }
}

module.exports = { tokenize, extractJs, extractHtml, extractAll, loadDict };
