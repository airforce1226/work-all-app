// renderer/links.js: web links in a terminal's rows.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { findUrls, findLinks, linksAround, webUrl, LINK_MAX } = require('../renderer/links');

const urls = (text) => findUrls(text).map((u) => u.url);
// Rows of exactly `cols` cells (ASCII, one cell per character), as tmux redraws a long line.
const full = (s, cols) => s.match(new RegExp(`.{1,${cols}}`, 'g'));
const rows = (texts, wrapped = []) => texts.map((text, i) => ({ text, wrapped: !!wrapped[i] }));

test('a plain URL, with a query and a fragment, inside text', () => {
  assert.deepStrictEqual(urls('see https://example.com/a/b for it'), ['https://example.com/a/b']);
  assert.deepStrictEqual(urls('go to http://10.0.0.5:8080/x?a=1&b=two#frag now'), ['http://10.0.0.5:8080/x?a=1&b=two#frag']);
  assert.deepStrictEqual(findUrls('x https://a.io/p y').map(({ start, end }) => [start, end]), [[2, 16]]);
});

test('sentence punctuation and unbalanced closing brackets after a URL are left out', () => {
  assert.deepStrictEqual(urls('Open https://example.com/docs.'), ['https://example.com/docs']);
  assert.deepStrictEqual(urls('(see https://example.com/a?b=1)'), ['https://example.com/a?b=1']);
  assert.deepStrictEqual(urls('done: https://example.com/x, then https://example.com/y!?'), ['https://example.com/x', 'https://example.com/y']);
  assert.deepStrictEqual(urls('「https://example.com/page」를 보세요'), ['https://example.com/page']);
  assert.deepStrictEqual(urls('[https://example.com/a]'), ['https://example.com/a']);
});

test('한글 right after a URL ends it', () => {
  assert.deepStrictEqual(urls('https://example.com/path에서 받으세요'), ['https://example.com/path']);
  assert.deepStrictEqual(urls('주소는https://example.com/q?x=1입니다'), ['https://example.com/q?x=1']);
});

test('balanced parentheses stay in the URL', () => {
  assert.deepStrictEqual(urls('https://en.wikipedia.org/wiki/Rust_(programming_language)'), ['https://en.wikipedia.org/wiki/Rust_(programming_language)']);
  assert.deepStrictEqual(urls('(https://en.wikipedia.org/wiki/Rust_(programming_language)).'), ['https://en.wikipedia.org/wiki/Rust_(programming_language)']);
});

test('whitespace, quotes and angle brackets end a URL', () => {
  assert.deepStrictEqual(urls('"https://example.com/a" \'https://example.com/b\' <https://example.com/c>'),
    ['https://example.com/a', 'https://example.com/b', 'https://example.com/c']);
});

test('two URLs on one row are two links', () => {
  const links = findLinks(rows(['a https://one.example/x b http://two.example/y']), 80);
  assert.deepStrictEqual(links.map((l) => l.url), ['https://one.example/x', 'http://two.example/y']);
  assert.deepStrictEqual(links[0].range, { start: { x: 3, y: 1 }, end: { x: 23, y: 1 } });
  assert.deepStrictEqual(links[1].range, { start: { x: 27, y: 1 }, end: { x: 46, y: 1 } });
});

test('http and https only: other schemes and hostless URLs are no links', () => {
  assert.deepStrictEqual(urls('file:///etc/passwd javascript:alert(1) ssh://host/x vscode://open ftp://a.b/c'), []);
  assert.deepStrictEqual(urls('xhttps://example.com https://'), []);
  assert.deepStrictEqual(urls('HTTPS://Example.com/A'), ['HTTPS://Example.com/A']);
  for (const ok of ['http://a.b', 'https://example.com/x?y#z']) assert.strictEqual(webUrl(ok), true, ok);
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'custom://x', 'data:text/html,x', 'https://', 'example.com', null, 5]) {
    assert.strictEqual(webUrl(bad), false, String(bad));
  }
});

test('a URL longer than the cap is no link', () => {
  const base = 'https://example.com/';
  const at = base + 'a'.repeat(LINK_MAX - base.length);
  assert.deepStrictEqual(urls(at), [at]);
  assert.deepStrictEqual(urls(at + 'a'), []);
  assert.strictEqual(webUrl(at + 'a'), false);
});

test('a URL split across 2 and 3 full-width rows is one link spanning them', () => {
  const cols = 20;
  const url2 = 'https://example.com/abcdefghijklm';
  const two = full(url2, cols);
  assert.strictEqual(two.length, 2);
  const links2 = findLinks(rows([two[0], two[1] + ' 다음']), cols, 10);
  assert.deepStrictEqual(links2, [{ url: url2, range: { start: { x: 1, y: 11 }, end: { x: url2.length - cols, y: 12 } } }]);

  const line = 'see https://example.com/a/b/c/d/e/f/g/h/i/j/k/l. ok';
  const three = full(line, cols);
  assert.strictEqual(three.length, 3);
  const links3 = findLinks(rows(three), cols);
  assert.deepStrictEqual(links3.map((l) => l.url), ['https://example.com/a/b/c/d/e/f/g/h/i/j/k/l']);
  assert.deepStrictEqual(links3[0].range, { start: { x: 5, y: 1 }, end: { x: line.indexOf('. ok') - 2 * cols, y: 3 } });
  // Hovering any of the three rows finds the whole link.
  for (const y of [0, 1, 2]) assert.deepStrictEqual(linksAround((i) => rows(three)[i] || null, y, cols).map((l) => l.url), ['https://example.com/a/b/c/d/e/f/g/h/i/j/k/l'], `row ${y}`);
});

test('a row that does not reach the last column is not joined', () => {
  const cols = 40;
  assert.deepStrictEqual(findLinks(rows(['https://example.com/short', 'continued']), cols).map((l) => l.url), ['https://example.com/short']);
  // Full, but the last column is blank or the next row starts with a blank: not joined either.
  const pad = 'https://example.com/x'.padEnd(cols);
  assert.deepStrictEqual(findLinks(rows([pad, 'more']), cols).map((l) => l.url), ['https://example.com/x']);
  const edge = 'a'.repeat(cols - 22) + ' https://example.com/x';
  assert.strictEqual(edge.length, cols);
  assert.deepStrictEqual(findLinks(rows([edge, ' more']), cols).map((l) => l.url), ['https://example.com/x']);
  assert.deepStrictEqual(linksAround((i) => rows([edge, ' more'])[i] || null, 1, cols), []);
});

test('rows xterm marks as wrapped are joined', () => {
  const cols = 30;
  // A wide character pushed to the next row leaves the last column blank; isWrapped still joins.
  const r = rows(['open https://example.com/long ', 'path/x 끝'], [false, true]);
  assert.deepStrictEqual(findLinks(r, cols).map((l) => l.url), ['https://example.com/long']);
  const r2 = rows(['open https://example.com/long-', 'path/x 끝'], [false, true]);
  assert.strictEqual(r2[0].text.length, cols);
  const links = findLinks(r2, 80); // not full at 80 columns: joined by isWrapped alone
  assert.deepStrictEqual(links.map((l) => l.url), ['https://example.com/long-path/x']);
  assert.deepStrictEqual(links[0].range, { start: { x: 6, y: 1 }, end: { x: 6, y: 2 } });
});

test('columns follow wide characters before a URL', () => {
  // '한글 ' takes 5 cells: the URL starts at column 5 though it is text index 3.
  const text = '한글 https://example.com';
  const starts = [0, 2, 4, ...Array.from({ length: text.length - 3 }, (_, i) => 5 + i)];
  const links = findLinks([{ text, starts }], 80);
  assert.deepStrictEqual(links[0].range, { start: { x: 6, y: 1 }, end: { x: 5 + 'https://example.com'.length, y: 1 } });
});

test('joining stops at the row cap, and a URL running past it is left out', () => {
  const cols = 20;
  const long = 'https://example.com/' + 'x'.repeat(cols * 9); // 10 full rows
  const r = rows(full(long, cols));
  assert.strictEqual(r.length, 10);
  assert.deepStrictEqual(findLinks(r, cols), []);
  // Within the cap it is one link.
  const fits = 'https://example.com/' + 'x'.repeat(cols * 6 + 5); // 8 rows
  assert.deepStrictEqual(findLinks(rows(full(fits, cols)), cols).map((l) => l.url), [fits]);
});
