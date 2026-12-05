// English screen text. Korean stays the app's own language everywhere (code, logs, errors, the
// regexes that read them); the text is swapped only where it reaches the screen. In the browser
// this script runs first in each page: a MutationObserver puts the English of app/i18n/en.json in
// place of each Korean text node and title/placeholder as the page builds and changes them, before
// paint, so the Korean never shows. main.js uses makeTranslator for its native surfaces
// (notification titles, dialogs).
//
// en.json keys are the Korean as the code writes it. "{0}", "{1}" stand for the parts the code fills
// in (`${n}개 선택` → "{0}개 선택"); a filled part is itself looked up, so a Korean message inside
// a message is translated too. What people, agents and servers wrote is never translated: the page
// marks it translate="no" (command output, names, titles, messages), and terminals, inputs, chat
// messages and rendered Markdown are skipped as well.
'use strict';

const WaI18n = (() => {
  const HANGUL = /[가-힣ㄱ-ㆎ]/;
  const PLACE = /\{(\d+)\}/g;
  const CACHE_MAX = 4000;
  const CACHE_LEN = 1000; // longer text is not kept in the cache
  const PATTERN_LEN = 600; // patterns are tried on text up to this long (a line of it, for longer text)
  const TIGHT_LEN = 200; // and patterns with two placeholders side by side only up to this long
  const MISS_LEN = 160; // misses longer than this are not reported (output, not our text)
  const MISS_MAX = 500;
  const SEPS = ['\n', ' · '];

  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const edges = (s) => /^(\s*)([\s\S]*?)(\s*)$/.exec(s);

  // A key with placeholders → { re, out, order, weight, light, tight, seps }. weight (the length of the
  // fixed text) puts the more specific pattern first. light: so little fixed Korean ("{0}일") that a
  // filled part must turn wholly into English for it to count; otherwise "회의 준비하는 일" would read
  // as "{0}일". A filled part never spans a line unless the key itself has one.
  function compilePattern(key, out) {
    const fixed = key.replace(PLACE, '');
    if (!HANGUL.test(fixed)) return null;
    const any = key.includes('\n') ? '[\\s\\S]+?' : '[^\\n]+?';
    let src = '^';
    const order = [];
    for (const p of key.split(/(\{\d+\})/)) {
      const m = /^\{(\d+)\}$/.exec(p);
      if (m) { src += `(${any})`; order.push(Number(m[1])); } else src += escapeRe(p);
    }
    const hangul = (fixed.match(/[가-힣]/g) || []).length;
    return {
      re: new RegExp(src + '$'), out, order, weight: fixed.length,
      light: hangul <= 3, tight: /\}\{/.test(key), seps: SEPS.filter((s) => key.includes(s)),
    };
  }

  // dict: { korean: english | null }. null (or a missing key) keeps the Korean. onMiss(text) is told
  // once about each short Korean text no rule covered.
  function makeTranslator(dict, onMiss) {
    const exact = new Map();
    const patterns = [];
    for (const [k0, v0] of Object.entries(dict || {})) {
      if (typeof v0 !== 'string') continue; // '' is a real answer: a Korean particle English does without
      const k = edges(k0)[2]; // the text is looked up without its edge spaces, so the key is too
      const v = edges(v0)[2];
      if (!k) continue;
      if (/\{\d+\}/.test(k)) { const p = compilePattern(k, v); if (p) patterns.push(p); } else if (!exact.has(k)) exact.set(k, v);
    }
    patterns.sort((a, b) => b.weight - a.weight);
    const cache = new Map();
    const missed = new Set();

    function byPattern(s, depth) {
      if (s.length > PATTERN_LEN) return null;
      const has = SEPS.filter((x) => s.includes(x));
      for (const p of patterns) {
        if (p.tight && s.length > TIGHT_LEN) continue;
        if (has.some((x) => !p.seps.includes(x))) continue; // joined text: its parts come first (below)
        const m = p.re.exec(s);
        if (!m) continue;
        const vals = [];
        let whole = true;
        p.order.forEach((n, i) => {
          const v = depth < 4 ? tr(m[i + 1], depth + 1) : m[i + 1];
          if (HANGUL.test(v)) whole = false;
          vals[n] = v;
        });
        if (p.light && !whole) continue;
        return p.out.replace(PLACE, (all, n) => (vals[n] !== undefined ? vals[n] : all));
      }
      return null;
    }

    function core(s, depth) {
      const hit = exact.get(s);
      if (hit !== undefined) return hit;
      // Text the code joined from separate messages: each line, then each " · " part, on its own; a
      // pattern that has the separator itself may still take the whole.
      const viaPattern = byPattern(s, depth);
      if (viaPattern != null) return viaPattern;
      for (const sep of SEPS) {
        if (!s.includes(sep)) continue;
        const parts = s.split(sep);
        const done = parts.map((x) => tr(x, depth + 1));
        if (done.some((x, i) => x !== parts[i])) return done.join(sep);
      }
      return null;
    }

    function tr(text, depth = 0) {
      if (typeof text !== 'string' || !HANGUL.test(text)) return text;
      if (depth === 0 && cache.has(text)) return cache.get(text);
      const m = edges(text);
      const got = core(m[2], depth);
      const out = got == null ? text : m[1] + got + m[3];
      if (got == null && depth === 0 && onMiss && text.length <= MISS_LEN && missed.size < MISS_MAX && !missed.has(text)) {
        missed.add(text);
        onMiss(text);
      }
      if (depth === 0 && text.length <= CACHE_LEN) { if (cache.size >= CACHE_MAX) cache.clear(); cache.set(text, out); }
      return out;
    }
    return tr;
  }

  // The page side: translate what is in the document now and whatever is added or changed later.
  const ATTRS = ['title', 'placeholder', 'aria-label', 'alt', 'label'];
  const SKIP = '[translate="no"], .xterm, pre, textarea, script, style, [contenteditable=""], [contenteditable="true"], .markdown-body, .ac-msg';

  function startDom(doc, tr) {
    const skipped = (node) => {
      const el = node.nodeType === 1 ? node : node.parentElement;
      return !el || !!el.closest(SKIP);
    };
    const fixText = (n) => {
      const v = n.nodeValue;
      if (!v || !HANGUL.test(v) || skipped(n)) return;
      const t = tr(v);
      if (t !== v) n.nodeValue = t;
    };
    const fixAttr = (el, name) => {
      const v = el.getAttribute(name);
      if (!v || !HANGUL.test(v) || skipped(el)) return;
      const t = tr(v);
      if (t !== v) el.setAttribute(name, t);
    };
    const fixButtonValue = (el) => { // <input type=button value="…">
      if (el.tagName !== 'INPUT' || !/^(button|submit|reset)$/i.test(el.type)) return;
      const v = el.value;
      if (v && HANGUL.test(v)) { const t = tr(v); if (t !== v) el.value = t; }
    };
    const walk = (root) => {
      if (root.nodeType === 3) { fixText(root); return; }
      if (root.nodeType !== 1 || root.closest(SKIP)) return;
      const w = doc.createTreeWalker(root, 1 | 4, {
        acceptNode: (n) => (n.nodeType === 1 && n.matches(SKIP) ? 2 : 1), // FILTER_REJECT skips the subtree
      });
      for (let n = root; n; n = w.nextNode()) {
        if (n.nodeType === 3) { fixText(n); continue; }
        for (const a of ATTRS) if (n.hasAttribute(a)) fixAttr(n, a);
        fixButtonValue(n);
      }
    };
    const obs = new MutationObserver((recs) => {
      for (const r of recs) {
        if (r.type === 'characterData') { fixText(r.target); continue; }
        if (r.type === 'attributes') { fixAttr(r.target, r.attributeName); continue; }
        const t = r.target.nodeType === 1 ? r.target : r.target.parentElement;
        if (t && t.closest('.xterm, [translate="no"]')) continue; // terminal rows and output: never ours
        for (const n of r.addedNodes) walk(n);
      }
    });
    obs.observe(doc.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
    walk(doc.documentElement);
    return obs;
  }

  // Date and number formatting follow the screen language.
  const localeOf = (lang) => (lang === 'en' ? 'en-US' : 'ko-KR');

  return { makeTranslator, compilePattern, startDom, localeOf, HANGUL };
})();

if (typeof module !== 'undefined') {
  module.exports = WaI18n;
} else {
  // wa.i18n: { lang: 'ko' | 'en', dict } from main (preload asks once, synchronously). Only these three
  // names are global: WA_LANG, WA_LOCALE and waTr (the translator; as is on a Korean screen).
  var WA_LANG = (typeof wa !== 'undefined' && wa.i18n && wa.i18n.lang === 'en' && wa.i18n.dict) ? 'en' : 'ko'; // eslint-disable-line no-var
  var WA_LOCALE = WaI18n.localeOf(WA_LANG); // eslint-disable-line no-var
  var waTr = WA_LANG === 'en' // eslint-disable-line no-var
    ? WaI18n.makeTranslator(wa.i18n.dict, typeof wa.i18nMissing === 'function' ? wa.i18nMissing : null) : (s) => s;
  if (WA_LANG === 'en') {
    document.documentElement.lang = 'en';
    WaI18n.startDom(document, waTr);
  }
}
