// lib/dbsafer.js: where the DBSAFER agent is looked for and whether tasklist says it runs.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const D = require('../lib/dbsafer');

test('the agent is looked for under both Program Files folders', () => {
  const l = D.exeCandidates({ 'ProgramFiles(x86)': 'D:\\PF86', ProgramFiles: 'D:\\PF' });
  assert.strictEqual(l[0], 'D:\\PF86\\PNPSECURE\\DBSAFER AGENT\\DBSaferAgt.exe');
  assert.ok(l.includes('D:\\PF\\PNPSECURE\\DBSAFER AGENT\\DBSaferAgt.exe'));
  assert.ok(l.includes('C:\\Program Files (x86)\\PNPSECURE\\DBSAFER AGENT\\DBSaferAgt.exe'));
  assert.strictEqual(new Set(D.exeCandidates({})).size, D.exeCandidates({}).length);
});

test('tasklist filters on the agent image', () => {
  assert.deepStrictEqual(D.tasklistArgs(), ['/FI', 'IMAGENAME eq DBSaferAgt.exe', '/FO', 'CSV', '/NH']);
});

test('a CSV row of the agent means it runs, the INFO line in any language does not', () => {
  assert.strictEqual(D.runningIn('"DBSaferAgt.exe","10244","Console","1","38,120 K"\r\n'), true);
  assert.strictEqual(D.runningIn('\r\n"dbsaferagt.exe","10244","Console","1","38,120 K"'), true);
  assert.strictEqual(D.runningIn('INFO: No tasks are running which match the specified criteria.\r\n'), false);
  assert.strictEqual(D.runningIn('정보: 지정된 조건에 일치하는 작업이 없습니다.'), false);
  assert.strictEqual(D.runningIn('"DBSaferAgt.exe.bak","1","Console","1","1 K"'), false);
  assert.strictEqual(D.runningIn(''), false);
  assert.strictEqual(D.runningIn(null), false);
});
