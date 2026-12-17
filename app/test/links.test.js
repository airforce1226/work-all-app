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

// '!' commands: rows as cells, one per column ('' after a wide character), padded to the terminal's width.
const { bangAt, BANG_MAX } = require('../renderer/links');
const wide = (ch) => /[ᄀ-ᅟ　-鿿가-힣]/.test(ch);
const cellsOf = (s, cols) => {
  const c = [];
  for (const ch of s) { c.push(ch); if (wide(ch)) c.push(''); }
  while (c.length < cols) c.push(' ');
  return c;
};
const screen = (lines, cols) => { const r = lines.map((l) => cellsOf(l, cols)); return (i) => r[i] || null; };
const bang = (lines, cols, y) => bangAt(screen(lines, cols), y).map(({ rows, ...c }) => c); // eslint-disable-line no-unused-vars

test("'!' commands: a line starting with '! ' after Claude's indentation, and nothing else", () => {
  const lines = ['⏺ 아래 명령을 실행해 주세요.', '', '  ! ls -la /tmp', '', '  then run ! ls', '  !ls', '  ! ', '  -! x'];
  assert.deepStrictEqual(bang(lines, 60, 2), [{ text: '! ls -la /tmp', start: 2, end: 14 }]);
  for (const y of [0, 1, 3, 4, 5, 6, 7]) assert.deepStrictEqual(bang(lines, 60, y), [], `row ${y}`);
  assert.deepStrictEqual(bang(['⏺ ! git status'], 60, 0), [{ text: '! git status', start: 2, end: 13 }], 'the first line of a message');
});

test("'!' commands: a path broken at the pane's edge joins with nothing, a word wrap with a space, from any of its rows", () => {
  // 40 columns, Claude's text from column 2: the path is longer than a row, so it is broken where the row ends.
  const lines = [
    "  ! ssh ops@10.0.0.5 'bash -s' -- <",
    '  /tmp/claude-1002/aaaa/bbbb/cccc/ddddd/',
    '  eeee/ci-int-check.sh',
    '',
    '  끝나면 결과를 알려 주세요.',
  ];
  const want = "! ssh ops@10.0.0.5 'bash -s' -- < /tmp/claude-1002/aaaa/bbbb/cccc/ddddd/eeee/ci-int-check.sh";
  assert.deepStrictEqual(bang(lines, 40, 0), [{ text: want, start: 2, end: 34 }]);
  assert.deepStrictEqual(bang(lines, 40, 1), [{ text: want, start: 2, end: 39 }]);
  assert.deepStrictEqual(bang(lines, 40, 2), [{ text: want, start: 2, end: 21 }]);
  assert.deepStrictEqual(bang(lines, 40, 4), [], 'prose after the blank row');
  // Words wrapped at a space, the row ending short of the edge: one space between them.
  const words = ['  ! git commit -m "fix the login timeout on', '  the gateway"'];
  assert.deepStrictEqual(bang(words, 45, 1), [{ text: '! git commit -m "fix the login timeout on the gateway"', start: 2, end: 13 }]);
  // A full row whose space went down to the next one.
  assert.strictEqual(bang(['  ! echo aaaaaaaaaa bbbbbbbbbb', '   cccc'], 30, 0)[0].text, '! echo aaaaaaaaaa bbbbbbbbbb cccc');
});

test("'!' commands end at a row that would have fitted on the one before, a new item, another indent or Claude's box", () => {
  assert.deepStrictEqual(bang(['  ! ls', '  그 다음 결과를 보여 주세요.'], 60, 0).map((c) => c.text), ['! ls'], 'a short command, then prose');
  assert.deepStrictEqual(bang(['  ! ls -la /very/long/path/name/that/fills/', '  - 둘째 항목'], 44, 0).map((c) => c.text), ['! ls -la /very/long/path/name/that/fills/']);
  assert.deepStrictEqual(bang(['  ! ls -la /very/long/path/name/that/fills/', '  ! pwd'], 44, 1).map((c) => c.text), ['! pwd'], 'the next command is its own');
  assert.deepStrictEqual(bang(['  ! ls -la /very/long/path/name/that/fills/', '      indented'], 44, 0).map((c) => c.text), ['! ls -la /very/long/path/name/that/fills/']);
  assert.deepStrictEqual(bang(['─'.repeat(40), '! ls', '─'.repeat(40)], 40, 1), [], "Claude's input box in shell mode");
});

test("'!' commands in tmux panes side by side stay inside their pane", () => {
  const left = (s) => s.padEnd(30) + '│';
  const lines = [
    left('  some prose on the left') + '  ! cat /etc/hostname',
    left('  ! echo left pane command') + '  right pane prose',
  ];
  assert.deepStrictEqual(bang(lines, 60, 0), [{ text: '! cat /etc/hostname', start: 33, end: 51 }]);
  assert.deepStrictEqual(bang(lines, 60, 1), [{ text: '! echo left pane command', start: 2, end: 25 }]);
  // A path broken at the left pane's edge (the border) goes on in the left pane only.
  const broken = [left('  ! cat /srv/aaaaaaaaaa/bbbbbb') + '  ! ls', left('  bbbb/cccc/file.txt') + '  other'];
  assert.deepStrictEqual(bang(broken, 60, 1), [{ text: '! cat /srv/aaaaaaaaaa/bbbbbbbbbb/cccc/file.txt', start: 2, end: 19 }]);
  assert.deepStrictEqual(bang(broken, 60, 0).map((c) => c.text), ['! cat /srv/aaaaaaaaaa/bbbbbbbbbb/cccc/file.txt', '! ls']);
});

test("'!' commands: none past the caps (characters, rows) or from rows that cannot be read", () => {
  const cols = 40;
  const long = ['  ! echo ' + 'x'.repeat(cols - 9)];
  for (let i = 0; i < 40; i++) long.push('  ' + 'x'.repeat(cols - 2));
  assert.deepStrictEqual(bang(long, cols, 0), [], `over ${BANG_MAX} characters or 12 rows`);
  const rows = screen(['  ! ls -la /very/long/path/name/that/fills/', '  rest/of/it'], 44);
  assert.deepStrictEqual(bangAt((i) => (i === 0 ? null : rows(i)), 1), [], 'its first row is not on the screen');
});

test("'!' commands: every row of a wrapped command comes with its own columns, so all of them get underlined", () => {
  const lines = ['  ! scp /tmp/aaaa/bbbb/cccc.env ops@10.0.0.5:/srv/x', '  && ssh ops@10.0.0.5 run', '', 'next'];
  const got = bangAt(screen(lines, 52), 1);
  assert.strictEqual(got.length, 1);
  assert.deepStrictEqual(got[0].rows.map((w) => w.y), [0, 1]);
  assert.strictEqual(got[0].rows[0].a, 2);
  assert.strictEqual(got[0].rows[1].a, 2);
  assert.ok(got[0].rows[1].b < 30, 'the second row ends where its text ends, not at the pane edge');
});

// --- server file paths ------------------------------------------------------------------------------------
const { findAreaPaths } = require('../renderer/links');
const PFX = ['~/outbox/', '/home/u/outbox/', '~/inbox/', '/home/u/inbox/', '/srv/share/'];
const paths = (text, prefixes = PFX) => findAreaPaths(text, prefixes).map((p) => p.url);

test('a file path in an area folder is found, Korean names and punctuation inside the name included', () => {
  assert.deepStrictEqual(paths('  - ~/outbox/sso-ldap-보안조치-완료보고서-20261205.docx'), ['~/outbox/sso-ldap-보안조치-완료보고서-20261205.docx']);
  assert.deepStrictEqual(paths('see /home/u/inbox/a (1).md'), ['/home/u/inbox/a (1).md']);
  assert.deepStrictEqual(paths('x /srv/share/보고서(최종).xlsx y'), ['/srv/share/보고서(최종).xlsx']);
  assert.deepStrictEqual(findAreaPaths('x ~/outbox/a.md y', PFX).map(({ start, end }) => [start, end]), [[2, 15]]);
});

test('trailing punctuation, unbalanced brackets and CJK punctuation are not part of the name', () => {
  assert.deepStrictEqual(paths('저장: ~/outbox/a.docx.'), ['~/outbox/a.docx']);
  assert.deepStrictEqual(paths('(~/outbox/a.docx)'), ['~/outbox/a.docx']);
  assert.deepStrictEqual(paths('[~/outbox/a.docx], ~/inbox/b.md;'), ['~/outbox/a.docx', '~/inbox/b.md']);
  assert.deepStrictEqual(paths('「~/outbox/보고서.docx」에 있습니다'), ['~/outbox/보고서.docx']);
  assert.deepStrictEqual(paths('`~/outbox/a.md` and "~/outbox/b.md" and \'~/outbox/c.md\''), ['~/outbox/a.md', '~/outbox/b.md', '~/outbox/c.md']);
  assert.deepStrictEqual(paths('~/outbox/a.md: 만들었습니다'), ['~/outbox/a.md']);
});

test('a name with spaces goes on over single spaces up to a word with a file extension', () => {
  const found = (text) => findAreaPaths(text, PFX).map((p) => [p.url, p.cuts]);
  assert.deepStrictEqual(found('~/outbox/aps-ai-AI-Flow-시연교육자료-20261209 v3.0.pptx 과 같은 파일'),
    [['~/outbox/aps-ai-AI-Flow-시연교육자료-20261209 v3.0.pptx', ['~/outbox/aps-ai-AI-Flow-시연교육자료-20261209']]]);
  assert.deepStrictEqual(found('~/outbox/report v1.2 final.docx.'), [['~/outbox/report v1.2 final.docx', ['~/outbox/report v1.2', '~/outbox/report']]]);
  assert.deepStrictEqual(found('~/outbox/보고서 초안.docx 를 확인'), [['~/outbox/보고서 초안.docx', ['~/outbox/보고서']]]);
  // a name that already has an extension, no extension within reach, two spaces or a deeper path: the first word only
  assert.deepStrictEqual(paths('~/outbox/a.md 파일 b.md'), ['~/outbox/a.md']);
  assert.deepStrictEqual(paths('~/outbox/folder name here and more ok'), ['~/outbox/folder']);
  assert.deepStrictEqual(paths('~/outbox/x  y.md'), ['~/outbox/x']);
  assert.deepStrictEqual(paths('~/outbox/a b/c.md'), ['~/outbox/a']);
  assert.deepStrictEqual(paths('~/outbox/data. See README.md'), ['~/outbox/data']);
  // the receiver gets the cuts, longest first, after the whole name
  const l = findLinks(rows(['x ~/outbox/a b c.pptx y']), 40, 0, { prefixes: PFX });
  assert.deepStrictEqual([l[0].url, l[0].alts], ['~/outbox/a b c.pptx', ['~/outbox/a b', '~/outbox/a']]);
});

test('paths outside the areas, nested ones, folders and look-alikes are ignored', () => {
  assert.deepStrictEqual(paths('~/outbox/sub/a.md'), []);
  assert.deepStrictEqual(paths('~/outbox/ and ~/outbox'), []);
  assert.deepStrictEqual(paths('~/project/x/a.md /etc/passwd /home/other/outbox/a.md'), []);
  assert.deepStrictEqual(paths('https://h.io/home/u/outbox/a.md'), []);
  assert.deepStrictEqual(paths('x~/outbox/a.md a/srv/share/b.md'), []);
  assert.deepStrictEqual(paths('~/outbox/.. ~/outbox/.'), []);
  assert.deepStrictEqual(paths('~/outbox/a.md', []), []);
});

test('a file path broken over tmux rows is joined, the range spans both rows', () => {
  const kind = { prefixes: PFX };
  // a row that does not reach the last column does not join
  assert.deepStrictEqual(findLinks(rows(['see ~/outbox/보고서-', '최종.docx ok']), 20, 0, kind).map((l) => l.url), ['~/outbox/보고서-']);
  const two = findLinks(rows(['x ~/outbox/aaaaaaa', 'bbbb.docx ok']), 18, 0, kind);
  assert.strictEqual(two.length, 1);
  assert.strictEqual(two[0].url, '~/outbox/aaaaaaabbbb.docx');
  assert.deepStrictEqual(two[0].range, { start: { x: 3, y: 1 }, end: { x: 9, y: 2 } });
  assert.deepStrictEqual(linksAround((i) => rows(['x ~/outbox/aaaaaaa', 'bbbb.docx ok'])[i] || null, 1, 18, kind).map((l) => l.url), ['~/outbox/aaaaaaabbbb.docx']);
});

// A Claude reply as xterm rows: { text, starts, end } per row, wide characters taking two cells, every row read to
// the terminal's width (blank cells are spaces), as termRow gives them.
const termRows = (lines, cols) => lines.map((line) => {
  assert.ok([...line].reduce((w, ch) => w + (wide(ch) ? 2 : 1), 0) <= cols, `wider than the terminal: ${line}`);
  let text = '';
  const starts = [];
  let x = 0;
  for (const ch of line) { starts.push(x); text += ch; x += wide(ch) ? 2 : 1; }
  while (x < cols) { starts.push(x); text += ' '; x++; }
  return { text, starts, end: cols - 1, wrapped: false };
});

test("a long Korean file name Claude broke at the edge and indented goes on as one path", () => {
  const kind = { prefixes: PFX };
  const name = '~/outbox/보안취약점-히스토리-바이브코딩-파이프라인-메일초안-20261207.md';
  // The first row ends with a wide character filling the last two columns (38-39 of 40).
  const r1 = termRows(['⏺  저장: ~/outbox/보안취약점-히스토리-바', '  이브코딩-파이프라인-메일초안-20261207.', '  md', ''], 40);
  assert.strictEqual(r1[0].starts[r1[0].text.trimEnd().length - 1], 38);
  const got = findLinks(r1, 40, 0, kind);
  assert.deepStrictEqual(got.map((l) => l.url), [name]);
  assert.deepStrictEqual(got[0].range, { start: { x: 10, y: 1 }, end: { x: 4, y: 3 } }, 'from the path on row 1 to its end on row 3');
  assert.deepStrictEqual(linksAround((i) => r1[i] || null, 1, 40, kind).map((l) => l.url), [name], 'from the second row too');
  // A wide character that did not fit in the last column left it blank and starts the next row.
  const r2 = termRows(['⏺   저장: ~/outbox/보안취약점-히스토리-', '  바이브코딩-파이프라인-메일초안-2026120', '  7.md'], 40);
  assert.strictEqual(r2[0].starts[r2[0].text.trimEnd().length - 1], 38);
  assert.deepStrictEqual(findLinks(r2, 40, 0, kind).map((l) => l.url), [name]);
  // Broken right at the edge with a narrow character, the rest from column 0 or indented.
  const r3 = termRows(['⏺ 파일: ~/outbox/report-2026-final-ver', '  sion-3.docx'], 38);
  assert.deepStrictEqual(findLinks(r3, 38, 0, kind).map((l) => l.url), ['~/outbox/report-2026-final-version-3.docx']);
});

test('a file path is not joined with a row that does not continue it', () => {
  const kind = { prefixes: PFX };
  // The path ends short of the edge: the next indented row is text of its own.
  assert.deepStrictEqual(findLinks(termRows(['⏺ 저장: ~/outbox/a.md', '  다음 줄'], 40), 40, 0, kind).map((l) => l.url), ['~/outbox/a.md']);
  // At the edge, but the next row is a new item, a deeper indent or blank.
  for (const next of ['  - 다음 항목', '  1. 다음', '  ⏺ 다음', '            멀리 들여씀', '']) {
    const r = termRows(['⏺ 파일: ~/outbox/report-2026-final-ver', next], 38);
    assert.deepStrictEqual(findLinks(r, 38, 0, kind).map((l) => l.url), ['~/outbox/report-2026-final-ver'], next);
  }
  // A wide character one short of the edge joins only when the next row starts with a wide character.
  const r = termRows(['⏺   저장: ~/outbox/보안취약점-히스토리-', '  abc.md'], 40);
  assert.deepStrictEqual(findLinks(r, 40, 0, kind).map((l) => l.url), ['~/outbox/보안취약점-히스토리-']);
  // URLs keep their own rule: an indented continuation is not part of a URL.
  const u = termRows(['⏺ 링크: https://example.com/aaaaaaaaaaaa', '  bbb'], 40);
  assert.deepStrictEqual(findLinks(u, 40).map((l) => l.url), ['https://example.com/aaaaaaaaaaaa']);
});

test('a word at the edge does not hide an indented path on the next row, and a joined path carries its cuts', () => {
  const kind = { prefixes: PFX };
  // review: a plain word filling the row, then an indented path
  const r1 = termRows(['abcdefghijklmnop', '  ~/outbox/x.md'], 16);
  assert.deepStrictEqual(findLinks(r1, 16, 0, kind).map((l) => [l.url, l.range]), [['~/outbox/x.md', { start: { x: 3, y: 2 }, end: { x: 15, y: 2 } }]]);
  // review: a complete path ending at the edge, then indented prose: the joined name plus the row-1 cut to try
  const line = 'see ~/outbox/계획.md';
  const cols = [...line].reduce((w, ch) => w + (wide(ch) ? 2 : 1), 0);
  const got = findLinks(termRows([line, '  v2.0 notes'], cols), cols, 0, kind);
  assert.deepStrictEqual(got.map((l) => [l.url, l.alts]), [['~/outbox/계획.mdv2.0', ['~/outbox/계획.md']]]);
  // a path over three rows: cuts at both joins, longest first
  const three = findLinks(termRows(['⏺  저장: ~/outbox/보안취약점-히스토리-바', '  이브코딩-파이프라인-메일초안-20261207.', '  md'], 40), 40, 0, kind);
  assert.deepStrictEqual(three[0].alts, ['~/outbox/보안취약점-히스토리-바이브코딩-파이프라인-메일초안-20261207.', '~/outbox/보안취약점-히스토리-바']);
  // a path on one row has no cuts
  assert.strictEqual(findLinks(termRows(['⏺ ~/outbox/a.md'], 40), 40, 0, kind)[0].alts, undefined);
});

// One line (Ctrl+click copy): rows as cells like the '!' commands above.
const { linesAt, setupLineCopy, setupBangLinks } = require('../renderer/links');
const line = (lines, cols, y) => linesAt(screen(lines, cols), y).map(({ rows, joins, ...c }) => c); // eslint-disable-line no-unused-vars

test('one line: a command Claude wrapped in a code block is copied as one line from any of its rows', () => {
  const cmd = 'sudo iptables -w 10 -D DOCKER-USER -p tcp -m conntrack --ctorigdstport 8330 --ctdir ORIGINAL -m comment --comment aps-itsm-dev-8330 -j DROP';
  const first = '  ' + cmd.slice(0, cmd.indexOf(' --comment'));
  const cols = first.length + 3; // '--comment' does not fit in what is left, so Claude moved it down
  const lines = [
    '  sudo systemctl disable --now aps-itsm-dev-8330-block.service',
    first,
    '  --comment aps-itsm-dev-8330 -j DROP',
    '  sudo systemctl daemon-reload',
  ];
  assert.deepStrictEqual(line(lines, cols, 1), [{ text: cmd, start: 2, end: first.length - 1 }]);
  assert.deepStrictEqual(line(lines, cols, 2), [{ text: cmd, start: 2, end: lines[2].length - 1 }]);
  assert.deepStrictEqual(line(lines, cols, 0).map((c) => c.text), ['sudo systemctl disable --now aps-itsm-dev-8330-block.service'], 'the short line above is its own');
  assert.deepStrictEqual(line(lines, cols, 3).map((c) => c.text), ['sudo systemctl daemon-reload'], 'and so is the one after');
  const got = linesAt(screen(lines, cols), 2)[0].rows;
  assert.deepStrictEqual(got, [{ y: 1, a: 2, b: first.length - 1 }, { y: 2, a: 2, b: lines[2].length - 1 }], 'every row, for the marks');
});

test('one line: it starts after a list mark or the message mark, and a path broken at the edge joins with nothing', () => {
  assert.deepStrictEqual(line(['  - 확인: docker port aps-itsm-gateway를', '    실행합니다', '  - 다음'], 44, 1).map((c) => c.text), ['확인: docker port aps-itsm-gateway를 실행합니다']);
  assert.deepStrictEqual(line(['⏺ 아래 경로의 파일을 확인해 주세요. 그 다음', '  진행합니다.'], 46, 0).map((c) => c.text), ['아래 경로의 파일을 확인해 주세요. 그 다음 진행합니다.']);
  const broken = ['  cat /tmp/claude-1002/aaaa/bbbb/cccc/ddddd/', '  eeee/ci-int-check.sh'];
  assert.deepStrictEqual(line(broken, broken[0].length, 1).map((c) => c.text), ['cat /tmp/claude-1002/aaaa/bbbb/cccc/ddddd/eeee/ci-int-check.sh']);
});

test('one line: a row that would have fitted on the row before, a blank row, a new item or another indent starts a line', () => {
  const cols = 50;
  assert.deepStrictEqual(line(['  아래 명령을 실행해 주세요:', '  sudo systemctl daemon-reload'], cols, 1).map((c) => c.text), ['sudo systemctl daemon-reload'], 'prose right above');
  assert.deepStrictEqual(line(['  ' + 'x'.repeat(cols - 4), '', '  yyyy'], cols, 2).map((c) => c.text), ['yyyy'], 'a blank row between');
  assert.deepStrictEqual(line(['  ' + 'x'.repeat(cols - 4), '  - yyyy'], cols, 1).map((c) => c.text), ['yyyy'], 'a list item');
  assert.deepStrictEqual(line(['  ' + 'x'.repeat(cols - 4), '      yyyy'], cols, 1).map((c) => c.text), ['yyyy'], 'deeper indentation');
  assert.deepStrictEqual(line(['', '   '], cols, 1), [], 'no text, no line');
});

test('one line: panes side by side each give their own line', () => {
  const left = (s) => s.padEnd(30) + '│';
  const lines = [left('  ls -la /srv/aaaaaaaaaa/bbbbb') + '  echo right', left('  /cccc') + '  next'];
  assert.deepStrictEqual(line(lines, 60, 1), [{ text: 'ls -la /srv/aaaaaaaaaa/bbbbb /cccc', start: 2, end: 6 }, { text: 'next', start: 33, end: 36 }]);
});

test('one line: a line past the caps gives nothing from any of its rows, not its tail', () => {
  const cols = 60;
  const long = ['  ' + Array.from({ length: 200 }, (_, i) => `arg${i}`).join(' ')];
  // Claude's word wrap of that line at the pane's width, every row indented like the first.
  const words = long[0].trim().split(' ');
  const rowsOut = [];
  let cur = '  ';
  for (const w of words) {
    if (cur.length + (cur.trim() ? 1 : 0) + w.length > cols) { rowsOut.push(cur); cur = '  ' + w; } else cur += (cur.trim() ? ' ' : '') + w;
  }
  rowsOut.push(cur);
  assert.ok(rowsOut.length > 13, 'more rows than the cap');
  for (const y of [0, 5, 12, rowsOut.length - 1]) assert.deepStrictEqual(line(rowsOut, cols, y), [], `row ${y}`);
  // Within the caps the same wrap comes back whole.
  const short = rowsOut.slice(0, 3);
  short[2] = short[2].replace(/ \S+$/, ''); // its last row no longer full: the line ends there
  const text = short.map((r) => r.trim()).join(' ');
  for (const y of [0, 1, 2]) assert.deepStrictEqual(line(short, cols, y).map((c) => c.text), [text], `row ${y}`);
});

test('one line: a table cell or a row under a rule or a tmux border gets no line drawing', () => {
  const table = ['  ┌──────────┬──────────┐', '  │ host     │ 10.0.0.9 │', '  ├──────────┼──────────┤', '  │ dc       │ aps1     │', '  └──────────┴──────────┘'];
  assert.deepStrictEqual(line(table, 40, 1).map((c) => c.text), ['host', '10.0.0.9']);
  assert.deepStrictEqual(line(table, 40, 3).map((c) => c.text), ['dc', 'aps1']);
  assert.deepStrictEqual(line(table, 40, 2), [], 'the rule itself');
  assert.deepStrictEqual(line(['─'.repeat(40), 'lee@host:~$ ls -la'], 40, 1).map((c) => c.text), ['lee@host:~$ ls -la']);
});

test("one line: Claude's input mark is not copied", () => {
  assert.deepStrictEqual(line(['❯ git status'], 40, 0).map((c) => c.text), ['git status']);
});

test('one line, known limit: two commands are one line when the first left fewer free columns than the next word', () => {
  // 85 columns: the first command ends 3 columns short of the edge and 'sudo' would not have fitted there.
  const first = '  sudo docker compose -f /home/admin/deploy/shop/docker-compose.prod.yml down';
  const lines = [first, '  sudo rm -rf /srv/shop/data'];
  assert.deepStrictEqual(line(lines, first.length + 3, 1).map((c) => c.text), [`${first.trim()} sudo rm -rf /srv/shop/data`]);
  // One more free column than the word: two lines (the copy notice shows the row count and both ends for this).
  assert.deepStrictEqual(line(lines, first.length + 6, 1).map((c) => c.text), ['sudo rm -rf /srv/shop/data']);
});

// A terminal with just what setupLineCopy and setupBangLinks use: the screen's rows as text, one cell per column.
function fakeTerm(lines, cols) {
  const listeners = { element: {}, screen: {} };
  const on = (box) => (type, fn) => { (box[type] = box[type] || []).push(fn); };
  const screen = { addEventListener: on(listeners.screen), getBoundingClientRect: () => ({ left: 0, top: 0, width: cols * 10, height: lines.length * 20 }), clientWidth: cols * 10, clientHeight: lines.length * 20, appendChild() {} };
  const cells = lines.map((l) => cellsOf(l, cols));
  let cur = null;
  const cell = { getWidth: () => (cur === '' ? 0 : 1), getChars: () => cur };
  const term = {
    cols, rows: lines.length, providers: [],
    element: { addEventListener: on(listeners.element), querySelector: () => screen },
    buffer: { active: { baseY: 0, viewportY: 0, getNullCell: () => cell, getLine: (i) => (cells[i] ? { getCell: (x) => { cur = cells[i][x]; return true; } } : undefined) } },
    onScroll() {}, onResize() {}, hasSelection: () => false, registerLinkProvider(p) { this.providers.push(p); },
  };
  const fire = (box, type, e) => (listeners[box][type] || []).forEach((fn) => fn(e));
  const click = (x, y, mods = {}, move = 0) => {
    const at = { clientX: x * 10 + 5, clientY: y * 20 + 10, button: 0 };
    fire('element', 'mousedown', at);
    const up = { ...at, clientX: at.clientX + move, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods };
    return up;
  };
  return { term, fire, click };
}

test('one line: Ctrl+click copies, a plain click, a drag or a click a link took does not', () => {
  global.document = { createElement: () => ({ style: {}, appendChild() {}, remove() {} }) };
  const cmd = 'sudo iptables -w 10 -D DOCKER-USER -p tcp -m comment --comment aps-itsm-dev-8330 -j DROP';
  const first = '  ' + cmd.slice(0, cmd.indexOf(' --comment'));
  const lines = [first, '  --comment aps-itsm-dev-8330 -j DROP', '  ! echo hi'];
  const { term, fire, click } = fakeTerm(lines, first.length + 3);
  const copied = [];
  setupBangLinks(term, () => {}, (text, n) => copied.push([text, n]));
  setupLineCopy(term, (text, n, joins) => copied.push([text, n, joins]));
  const up = (e) => fire('screen', 'mouseup', e);
  up(click(4, 1, { ctrlKey: true }));
  assert.deepStrictEqual(copied, [[cmd, 2, [['comment', '--comment']]]], 'Ctrl+click on the second row, with where the rows were joined');
  up(click(4, 0, { ctrlKey: true }));
  assert.deepStrictEqual(copied.length, 2, 'Ctrl+click on the first row');
  up(click(4, 0, { metaKey: true }));
  up(click(4, 0));
  up(click(4, 0, { ctrlKey: true }, 30));
  up(click(4, 0, { ctrlKey: true, shiftKey: true }));
  assert.deepStrictEqual(copied.length, 2, 'no Cmd+click off a Mac, plain click, drag or Ctrl+Shift+click');
  // A '!' command row: its link takes the click (xterm calls the link before this listener), and copies without '! '.
  const e = click(4, 2, { ctrlKey: true });
  term.providers[0].provideLinks(3, (links) => links[0].activate(e));
  up(e);
  assert.deepStrictEqual(copied.slice(2), [['echo hi', 1]], "once, by the '!' link");
  delete global.document;
});

test("one line: a tool result under Claude's tool call is a line of its own", () => {
  const call = '⏺ Bash(sudo systemctl restart aps-itsm-dev && sleep 2)';
  const lines = [call, '  ⎿  Job for aps-itsm-dev.service failed'];
  assert.deepStrictEqual(line(lines, call.length + 1, 0).map((c) => c.text), ['Bash(sudo systemctl restart aps-itsm-dev && sleep 2)']);
  assert.deepStrictEqual(line(lines, call.length + 1, 1).map((c) => c.text), ['Job for aps-itsm-dev.service failed']);
});

test('one line, known limit: right under a line past the caps nothing is copied (never a wrong line)', () => {
  const cols = 30;
  const lines = Array.from({ length: 14 }, () => '  ' + 'x'.repeat(cols - 2));
  lines.push('  sudo systemctl daemon-reload');
  assert.deepStrictEqual(line(lines, cols, lines.length - 1), []);
});
