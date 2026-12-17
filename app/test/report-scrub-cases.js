'use strict';
// Scrubber cases for test/report.test.js (the PC's scrub) and test/report-gate.test.js (the server's, which must
// give the same output).
const MORE = [
  ['DB_PASSWORD=hunter2xx', 'DB_PASSWORD=[가림]'],
  ['AWS_SECRET_ACCESS_KEY=abcdEFGH1234', 'AWS_SECRET_ACCESS_KEY=[가림]'],
  ['export GITLAB_TOKEN="glxx"', 'export GITLAB_TOKEN="[가림]"'],
  ['{"accessToken":"abcdefghij123","refreshToken":"q"}', '{"accessToken":"[가림]","refreshToken":"[가림]"}'],
  ['clientSecret: abcdefgh123 privateKey=k apiKey=z', 'clientSecret: [가림] privateKey=[가림] apiKey=[가림]'],
  ['https://bob:Sup3rPass@git.example/x', 'https://bob:[가림]@git.example/x'],
  ['clone ssh://git:pw@192.0.2.5:22/r failed', 'clone ssh://git:[가림]@192.0.2.5:22/r failed'],
  ['"password": "two words here", "x": 1', '"password": "[가림]", "x": 1'],
  ["secret='a b c' next", "secret='[가림]' next"],
  ['Proxy-Authorization: Basic dXNlcjpwYXNz', 'Proxy-Authorization: Basic [가림]'],
  ['monkey=3 exitcode=1234567 code: 255', 'monkey=[가림] exitcode=1234567 code: 255'],
  ['https://host.example/path?a=1 opened', 'https://host.example/path?a=1 opened'],
  ['단계 3/8 · 설치 중, key=없음', '단계 3/8 · 설치 중, key=[가림]'],
];
// Built to make a regex backtrack: the scrubber still goes through 5 MB of each in well under 2 s.
const HOSTILE = [
  'eyJ'.repeat(1700000), 'eyJa.'.repeat(1000000), 'a_token='.repeat(625000), ('token'.repeat(8) + ' ').repeat(122000),
  'a_'.repeat(2500000), '://a:'.repeat(1000000), 'authorization:'.repeat(357000), 'bearer '.repeat(714000),
  'password="'.repeat(500000), ('x'.repeat(40) + '=').repeat(122000), 'v1.'.repeat(1700000), 'Cookie: '.repeat(625000),
];

module.exports = { MORE, HOSTILE };
