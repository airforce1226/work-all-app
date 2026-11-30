'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { crypt, hash, HASH_RE } = require('../lib/shacrypt');

// The SHA-512 test vectors of Ulrich Drepper's specification.
const VECTORS = [
  ['$6$saltstring', 'Hello world!',
    '$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1'],
  ['$6$rounds=10000$saltstringsaltstring', 'Hello world!',
    '$6$rounds=10000$saltstringsaltst$OW1/O6BYHV6BcXZu8QVeXbDWra3Oeqh0sbHbbMCVNSnCM/UrjmM0Dp8vOuZeHBy/YTBmSK6H9qs/y3RnOaw5v.'],
  ['$6$rounds=5000$toolongsaltstring', 'This is just a test',
    '$6$rounds=5000$toolongsaltstrin$lQ8jolhgVRVhY4b5pZKaysCLi0QBxGoNeKQzQ3glMhwllF7oGDZxUhx1yxdYcz/e1JSbq3y6JMxxl8audkUEm0'],
  ['$6$rounds=1400$anotherlongsaltstring', 'a very much longer text to encrypt.  This one even stretches over morethan one line.',
    '$6$rounds=1400$anotherlongsalts$POfYwTEok97VWcjxIiSOjiykti.o/pQs.wPvMxQ6Fm7I6IoYN3CmLs66x9t0oSwbtEW7o7UmJEiDwGqd8p4ur1'],
  ['$6$rounds=77777$short', 'we have a short salt string but not a short password',
    '$6$rounds=77777$short$WuQyW2YR.hBNpjjRhpYD/ifIw05xdfeEyQoMxIXbkvr0gge1a1x3yRULJ5CCaUeOxFmtlcGZelFl5CxtgfiAc0'],
  ['$6$rounds=123456$asaltof16chars..', 'a short string',
    '$6$rounds=123456$asaltof16chars..$BtCwjqMJGx5hrJhZywWvt0RLE8uZ4oPwcelCjmw2kSYu.Ec6ycULevoBK25fs2xXgMNrCzIMVcgEJAstJeonj1'],
  ['$6$rounds=10$roundstoolow', 'the minimum number is still observed',
    '$6$rounds=1000$roundstoolow$kUMsbe306n21p9R.FRkW3IGn.S9NPN0x50YhH1xhLsPuWGsUSklZt58jaTfF4ZEQpyUNGc0dqbpBYYBaHHrsX.'],
];

test('crypt gives the specification\'s SHA-512 test vectors (default and custom rounds, long and short salts)', () => {
  for (const [setting, pw, want] of VECTORS) assert.strictEqual(crypt(pw, setting), want, setting);
});

test('crypt takes a full hash as its setting, so a password checks against it', () => {
  const h = VECTORS[0][2];
  assert.strictEqual(crypt('Hello world!', h), h);
  assert.notStrictEqual(crypt('Hello world?', h), h);
});

test('hash makes a fresh $6$ hash with a 16-character salt that checks and that the server accepts', () => {
  const a = hash('새 비밀번호 1!');
  const b = hash('새 비밀번호 1!');
  assert.match(a, /^\$6\$[./0-9A-Za-z]{16}\$[./0-9A-Za-z]{86}$/);
  assert.notStrictEqual(a, b, 'a new salt each time');
  assert.strictEqual(crypt('새 비밀번호 1!', a), a);
  for (const [setting, , v] of VECTORS) {
    if (setting.includes('rounds=')) assert.doesNotMatch(v, HASH_RE, 'the server takes the default rounds only'); else assert.match(v, HASH_RE);
  }
  assert.doesNotMatch(`${a}\n`, HASH_RE);
  assert.doesNotMatch('$1$abc$def', HASH_RE);
  assert.throws(() => crypt('x', '$5$salt'), /not a \$6\$ setting/);
});
