// 설정 검색: the box in 설정's head that filters the cards as you type. A card stays when every word of the query
// is in its text: title, descriptions, labels, buttons, select options, placeholders and the folded 자세히 /
// 고급 text (case-insensitive substrings, so Korean works mid-word; the English screen's text is English in the
// DOM, so English words match there). Matches are painted with the CSS Custom Highlight API (::highlight(wa-find)),
// so no node is added or split: event handlers, the i18n observer and the saved values never see a change.
// A card that matches only inside a fold opens that fold; the folds opened here close again when the query
// stops needing them or is cleared. A card the mode hides ([hidden] on it or a wrapper) is never shown or counted.
'use strict';

// The query's words, normalized as the text is.
function findTerms(q) {
  return String(q || '').normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
}

// [start, end) of every term in text, sorted and merged. Text whose lower case changes its length (rare
// letters such as 'İ') gives none: the offsets would not point at the shown text.
function findRanges(text, terms) {
  const s = String(text || '');
  const low = s.normalize('NFC').toLowerCase();
  if (low.length !== s.length) return [];
  const all = [];
  for (const t of terms) {
    if (!t) continue;
    for (let i = low.indexOf(t); i >= 0; i = low.indexOf(t, i + t.length)) all.push([i, i + t.length]);
  }
  all.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const r of all) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else out.push([r[0], r[1]]);
  }
  return out;
}

// parts: [{ text, folded }] of one card → 'shown' (every term in the text on screen), 'folded' (all there, but
// some only inside a closed fold), or null (no match). No terms: 'shown'.
function cardFind(parts, terms) {
  if (!terms.length) return 'shown';
  const join = (ps) => ps.map((p) => p.text).join('\n').normalize('NFC').toLowerCase();
  const shown = join(parts.filter((p) => !p.folded));
  const all = shown + '\n' + join(parts.filter((p) => p.folded));
  if (!terms.every((t) => all.includes(t))) return null;
  return terms.every((t) => shown.includes(t)) ? 'shown' : 'folded';
}

// cards: [{ hidden, parts: [{ text, folded, fold }] }] (fold: the closed details holding a folded part) →
// { show: [bool per card], open: Set of the folds to open, count: cards matched }. A hidden card is left as
// the mode has it (show true: the filter adds nothing to hide it, its [hidden] keeps it away) and not counted.
function findPlan(cards, terms) {
  const show = [];
  const open = new Set();
  let count = 0;
  for (const c of cards) {
    if (c.hidden) { show.push(true); continue; }
    const r = cardFind(c.parts, terms);
    show.push(!!r);
    if (!r || !terms.length) continue;
    count++;
    if (r !== 'folded') continue;
    for (const p of c.parts) {
      if (!p.folded || !p.fold) continue;
      const low = String(p.text).normalize('NFC').toLowerCase();
      if (terms.some((t) => low.includes(t))) open.add(p.fold);
    }
  }
  return { show, open, count };
}

// Opens the folds in want and puts back every other fold this search opened. opened: Map fold → its open state
// before the search touched it, kept between calls; an empty want restores all of them.
function syncFolds(opened, want) {
  for (const [d, was] of opened) {
    if (want.has(d)) continue;
    d.open = was;
    opened.delete(d);
  }
  for (const d of want) {
    if (opened.has(d)) continue;
    opened.set(d, d.open);
    d.open = true;
  }
}

// The text of a card as parts: text nodes (with the node, to paint), placeholders and aria-labels, and the
// title of a button without text (an icon). Elements hidden inside the card (a field the mode hides) are left
// out; a part inside a details' body (not its summary) is folded when that details is closed or was opened by
// this search (opened).
function cardParts(card, opened) {
  const parts = [];
  const foldOf = (n) => {
    const e = n.nodeType === 1 ? n : n.parentElement;
    const d = e && e.closest('details');
    if (!d || !card.contains(d) || e.closest('summary')?.parentElement === d) return null;
    return !d.open || opened.has(d) ? d : null;
  };
  const w = document.createTreeWalker(card, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.nodeType === 1 && (n.hidden || n.style.display === 'none' || /^(SCRIPT|STYLE)$/.test(n.tagName))
      ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    if (n.nodeType === 3) {
      if (!n.nodeValue.trim()) continue;
      const fold = foldOf(n);
      // Option text cannot be painted (the select draws it); it still makes the card match.
      parts.push({ text: n.nodeValue, folded: !!fold, fold, node: n.parentElement.closest('select, option') ? null : n });
      continue;
    }
    const fold = foldOf(n);
    for (const a of ['placeholder', 'aria-label']) {
      const v = n.getAttribute(a);
      if (v) parts.push({ text: v, folded: !!fold, fold, node: null });
    }
    if (n.tagName === 'BUTTON' && !n.textContent.trim() && n.title) parts.push({ text: n.title, folded: !!fold, fold, node: null });
  }
  return parts;
}

// The search box for the settings page: { el, input, focus(), clear(), release() }. body holds the cards;
// none is the line shown when nothing matches. Changes made later (a card filled once the server answers, the
// mode switched) filter again while a query is in.
function settingsFindBox(body, none) {
  const wrap = el('div', 'settings-find');
  const input = el('input');
  input.type = 'search';
  input.placeholder = '설정 검색';
  input.spellcheck = false;
  input.title = `${keyLabel('F')} 또는 /로 바로 찾습니다. Esc로 지웁니다.`;
  input.setAttribute('aria-label', '설정 검색');
  wrap.append(input);
  none.hidden = true;
  const opened = new Map();
  const canPaint = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function';

  function apply() {
    const q = input.value.trim();
    const terms = findTerms(q);
    const cards = [...body.querySelectorAll('section.card')].filter((c) => !c.parentElement.closest('section.card'));
    const seen = cards.map((c) => {
      const hidden = !!c.closest('[hidden]');
      return { hidden, parts: hidden || !terms.length ? [] : cardParts(c, opened) };
    });
    const plan = findPlan(seen, terms);
    cards.forEach((c, i) => c.classList.toggle('find-out', !plan.show[i]));
    syncFolds(opened, plan.open);
    if (canPaint) {
      const ranges = [];
      seen.forEach((s, i) => {
        if (!plan.show[i] || s.hidden) return;
        for (const p of s.parts) {
          if (!p.node) continue;
          for (const [a, b] of findRanges(p.text, terms)) {
            const r = new Range();
            r.setStart(p.node, a);
            r.setEnd(p.node, b);
            ranges.push(r);
          }
        }
      });
      if (ranges.length) CSS.highlights.set('wa-find', new Highlight(...ranges)); else CSS.highlights.delete('wa-find');
    }
    none.hidden = !terms.length || plan.count > 0;
    if (!none.hidden) none.textContent = `‘${q}’에 맞는 설정이 없습니다.`;
    body.classList.toggle('finding', terms.length > 0);
  }

  // Cards change after the page opens (the server's answers, 사용 방식 switched): filter again, once a frame.
  let queued = false;
  const again = () => {
    if (queued || !input.value.trim()) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; apply(); });
  };
  const obs = new MutationObserver(again);
  obs.observe(body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'style'] });

  const clear = () => { input.value = ''; apply(); };
  input.addEventListener('input', apply);
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Escape' && input.value) { e.preventDefault(); e.stopPropagation(); clear(); return; }
    if (e.key === 'Enter') { // to the first card left
      e.preventDefault();
      const first = [...body.querySelectorAll('section.card')].find((c) => !c.closest('[hidden]') && !c.classList.contains('find-out'));
      if (first) first.scrollIntoView({ block: 'start' });
    }
  });
  return {
    el: wrap, input, clear,
    focus: () => { input.focus(); input.select(); },
    release: () => { obs.disconnect(); if (canPaint) CSS.highlights.delete('wa-find'); },
  };
}

if (typeof module !== 'undefined') module.exports = { findTerms, findRanges, cardFind, findPlan, syncFolds };
