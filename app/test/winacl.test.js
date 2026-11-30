'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { principals, ownerOnly } = require('../lib/winacl');

test('principals reads every entry of icacls output, English or Korean', () => {
  const file = 'C:\\Users\\alice\\AppData\\Roaming\\work-all-app\\gate_key';
  const out = `${file} CORP\\alice:(F)\r\n`
    + '                 S-1-5-21-1111111111-2222222222-3333333333-1001:(I)(R)\r\n'
    + '                 NT AUTHORITY\\SYSTEM:(I)(F)\r\n\r\n'
    + '1개 파일을 처리했으며 0개 파일은 처리하지 못했습니다.\r\n';
  assert.deepStrictEqual(principals(out, file), ['CORP\\alice', 'S-1-5-21-1111111111-2222222222-3333333333-1001', 'NT AUTHORITY\\SYSTEM']);
  assert.deepStrictEqual(principals('Successfully processed 1 files; Failed processing 0 files', file), []);
});

test('ownerOnly does nothing off Windows', { skip: process.platform === 'win32' }, () => {
  assert.strictEqual(ownerOnly('/nonexistent'), false);
});
