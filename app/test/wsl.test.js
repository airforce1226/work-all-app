'use strict';
const test = require('node:test');
const assert = require('node:assert');
const wsl = require('../lib/wsl');

const u16 = (s, bom) => Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(s, 'utf16le')]);
const LIST = '  NAME      STATE   VERSION\r\n* Ubuntu    Running 2\r\n  work-all  Stopped 2\r\n';

test('decodeWslOutput reads UTF-16LE with and without BOM, and UTF-8', () => {
  assert.strictEqual(wsl.decodeWslOutput(u16(LIST)), LIST.replace(/\r/g, ''));
  assert.strictEqual(wsl.decodeWslOutput(u16(LIST, true)), LIST.replace(/\r/g, ''));
  assert.strictEqual(wsl.decodeWslOutput(Buffer.from('안녕\r\nok\r\n', 'utf8')), '안녕\nok\n');
  assert.strictEqual(wsl.decodeWslOutput(Buffer.alloc(0)), '');
});

test('BOM-less Korean UTF-16LE output is decoded and parsed', () => {
  const ko = '  이름      상태    버전\r\n* work-all  Running 2\r\n';
  const l = wsl.parseList(wsl.decodeWslOutput(Buffer.from(ko, 'utf16le')));
  assert.deepStrictEqual(l, [{ name: 'work-all', state: 'Running', version: 2, isDefault: true }]);
});

test('parseList', () => {
  const l = wsl.parseList(wsl.decodeWslOutput(u16(LIST)));
  assert.deepStrictEqual(l, [
    { name: 'Ubuntu', state: 'Running', version: 2, isDefault: true },
    { name: 'work-all', state: 'Stopped', version: 2, isDefault: false },
  ]);
  assert.deepStrictEqual(wsl.parseList(''), []);
  assert.deepStrictEqual(wsl.parseList('Windows Subsystem for Linux has no installed distributions.\n'), []);
  assert.strictEqual(wsl.parseList('  이름  상태  버전\n* A  Stopped  1\n')[0].version, 1);
});

test('parseVersion and supportsNamedInstall', () => {
  const v = wsl.parseVersion('WSL version: 2.4.13.0\nKernel version: 5.15.167.4-1\nWSLg version: 1.0.65\nWindows version: 10.0.26100.2894\n');
  assert.deepStrictEqual(v, { wsl: '2.4.13', kernel: '5.15.167', windows: '10.0.26100' });
  assert.deepStrictEqual(wsl.parseVersion('Copyright (c) Microsoft\nUsage: wsl.exe [Argument]\n'), { wsl: null, kernel: null, windows: null });
  assert.strictEqual(wsl.supportsNamedInstall({ wsl: '2.4.4' }), true);
  assert.strictEqual(wsl.supportsNamedInstall({ wsl: '2.4.13' }), true);
  assert.strictEqual(wsl.supportsNamedInstall({ wsl: '2.10.0' }), true);
  assert.strictEqual(wsl.supportsNamedInstall({ wsl: '2.3.26' }), false);
  assert.strictEqual(wsl.supportsNamedInstall({ wsl: null }), false);
  assert.strictEqual(wsl.supportsNamedInstall(null), false);
});

test('linuxUserName', () => {
  assert.strictEqual(wsl.linuxUserName('김철수'), 'work');
  assert.strictEqual(wsl.linuxUserName('John.Smith'), 'johnsmith');
  assert.strictEqual(wsl.linuxUserName('Admin'), 'work');
  assert.strictEqual(wsl.linuxUserName(''), 'work');
  assert.strictEqual(wsl.linuxUserName('1abc'), 'abc');
  assert.strictEqual(wsl.linuxUserName('a'.repeat(40)).length, 32);
  assert.strictEqual(wsl.linuxUserName('ubuntu'), 'work');
});

test('mergeWslConfig', () => {
  const a = wsl.mergeWslConfig('[wsl2]\nmemory=8GB\n');
  assert.strictEqual(a.changed, true);
  assert.ok(a.text.includes('memory=8GB'));
  assert.ok(a.text.includes('[experimental]\nautoMemoryReclaim=gradual'));
  const b = wsl.mergeWslConfig('[experimental]\nautoMemoryReclaim=disabled\n');
  assert.strictEqual(b.changed, false);
  assert.strictEqual(b.text, '[experimental]\nautoMemoryReclaim=disabled\n');
  const c = wsl.mergeWslConfig('[experimental]\nsparseVhd=true\n[wsl2]\nmemory=4GB\n');
  assert.strictEqual(c.text, '[experimental]\nautoMemoryReclaim=gradual\nsparseVhd=true\n[wsl2]\nmemory=4GB\n');
  const d = wsl.mergeWslConfig('');
  assert.strictEqual(d.text, '[experimental]\nautoMemoryReclaim=gradual\n');
  const e = wsl.mergeWslConfig('[wsl2]\r\nmemory=8GB\r\n');
  assert.ok(e.text.startsWith('[wsl2]\r\nmemory=8GB\r\n'));
  assert.ok(e.text.includes('autoMemoryReclaim=gradual'));
});

test('installCommands', () => {
  assert.deepStrictEqual(wsl.installCommands({ supportsNamed: true, location: 'C:\\w' }),
    [['wsl.exe', '--install', 'Ubuntu-24.04', '--name', 'work-all', '--location', 'C:\\w', '--no-launch']]);
  assert.deepStrictEqual(wsl.installCommands({ supportsNamed: false, location: 'C:\\w', rootfs: 'C:\\r.tar.gz' }),
    [['wsl.exe', '--import', 'work-all', 'C:\\w', 'C:\\r.tar.gz', '--version', '2']]);
});

test('errorOf', () => {
  assert.strictEqual(wsl.errorOf('Error: 0x80370102 The virtual machine could not be started'), 'virtualization');
  assert.strictEqual(wsl.errorOf('HCS_E_HYPERV_NOT_INSTALLED'), 'virtualization');
  assert.strictEqual(wsl.errorOf('WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED'), 'feature');
  assert.strictEqual(wsl.errorOf('ERROR_SUCCESS_REBOOT_REQUIRED'), 'reboot');
  assert.strictEqual(wsl.errorOf('Please restart your computer'), 'reboot');
  assert.strictEqual(wsl.errorOf('0x8007019e'), 'feature');
  assert.strictEqual(wsl.errorOf('WSL_E_DISTRO_NOT_FOUND'), 'notfound');
  assert.strictEqual(wsl.errorOf('0x80040303'), 'notfound');
  assert.strictEqual(wsl.errorOf('ERROR_ALREADY_EXISTS'), 'exists');
  assert.strictEqual(wsl.errorOf('all fine'), null);
  assert.strictEqual(wsl.errorOf(''), null);
});

// --- opening a work-all path from Windows (Explorer, VS Code) ---
test('checkLinuxPath: only the user\'s home or /mnt, no line breaks, quotes or .. segments', () => {
  assert.strictEqual(wsl.checkLinuxPath('/home/leejh/project/a b', 'leejh'), '/home/leejh/project/a b');
  assert.strictEqual(wsl.checkLinuxPath('/home/leejh/프로젝트', 'leejh'), '/home/leejh/프로젝트');
  assert.strictEqual(wsl.checkLinuxPath('/home/leejh', 'leejh'), '/home/leejh');
  assert.strictEqual(wsl.checkLinuxPath('/mnt/c/Users/x', 'leejh'), '/mnt/c/Users/x');
  for (const bad of ['/home/other/x', '/home/leejhx/y', '/etc/passwd', 'project/a', '/home/leejh/a\nb', '/home/leejh/../other',
    '/mnt/c/a/../../etc', '/home/leejh/"x', '/home/leejh/%PATH%', '/home/leejh/a!b', '', null, 5, '/mnt']) {
    assert.throws(() => wsl.checkLinuxPath(bad, 'leejh'), /열 수 없는 경로입니다/, String(bad));
  }
  assert.throws(() => wsl.checkLinuxPath('/home/x/a', '-x'), /열 수 없는 경로입니다/);
});

test('explorerPath: under \\\\wsl.localhost\\work-all\\', () => {
  assert.strictEqual(wsl.explorerPath('/home/leejh/project/a'), '\\\\wsl.localhost\\work-all\\home\\leejh\\project\\a');
  assert.strictEqual(wsl.explorerPath('/mnt/c/x'), '\\\\wsl.localhost\\work-all\\mnt\\c\\x');
});

test('findVscode: code.cmd on PATH first, then the usual install folders; null when none', () => {
  const have = new Set(['C:\\Tools\\VS Code\\bin\\code.cmd']);
  const exists = (f) => have.has(f);
  assert.strictEqual(wsl.findVscode({ env: { Path: 'C:\\Windows;"C:\\Tools\\VS Code\\bin";' }, exists }), 'C:\\Tools\\VS Code\\bin\\code.cmd');
  have.add('C:\\Users\\x\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd');
  assert.strictEqual(wsl.findVscode({ env: { PATH: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }, exists }),
    'C:\\Users\\x\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\code.cmd');
  assert.strictEqual(wsl.findVscode({ env: { PATH: 'C:\\Windows' }, exists: () => false }), null);
});

test('vscodeArgs: cmd.exe /d /v:off /s /c with both the program and the path quoted', () => {
  assert.deepStrictEqual(wsl.vscodeArgs('C:\\Tools\\VS Code\\bin\\code.cmd', '/home/leejh/project/a & b'),
    ['/d', '/v:off', '/s', '/c', '""C:\\Tools\\VS Code\\bin\\code.cmd" --remote wsl+work-all "/home/leejh/project/a & b""']);
});

test('checkLinuxPath: a backslash or a colon never passes (Windows would read them as path parts)', () => {
  for (const bad of ['/home/leejh/a\\..\\..\\..\\etc', '/mnt/c\\..\\..\\root', '/home/leejh/a\\', '/home/leejh/a:b', '/mnt/c/x:stream']) {
    assert.throws(() => wsl.checkLinuxPath(bad, 'leejh'), /열 수 없는 경로입니다/, bad);
  }
});

test('dirCheckScript: test -d on the quoted path; parseDirCheck reads its answer', () => {
  assert.strictEqual(wsl.dirCheckScript("/home/leejh/it's here"), "if [ -d '/home/leejh/it'\\''s here' ]; then echo WA_DIR=1; else echo WA_DIR=0; fi\n");
  assert.strictEqual(wsl.parseDirCheck('WA_DIR=1\n'), true);
  assert.strictEqual(wsl.parseDirCheck('WA_DIR=0\n'), false);
  assert.strictEqual(wsl.parseDirCheck(''), false);
});

test('dirCheckScript really tells a folder from a file and from a missing path', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path'); const { spawnSync } = require('child_process');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wa-dir 'x"));
  try {
    fs.writeFileSync(path.join(d, 'run.exe'), 'x');
    const ask = (p) => wsl.parseDirCheck(spawnSync('sh', ['-c', wsl.dirCheckScript(p)], { encoding: 'utf8' }).stdout);
    assert.strictEqual(ask(d), true);
    assert.strictEqual(ask(path.join(d, 'run.exe')), false);
    assert.strictEqual(ask(path.join(d, 'none')), false);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('windowsToWslPath: a folder on a drive becomes /mnt/<drive>/...; roots, UNC and relative paths are refused', () => {
  assert.strictEqual(wsl.windowsToWslPath('C:\\Users\\lee\\src\\shop-api'), '/mnt/c/Users/lee/src/shop-api');
  assert.strictEqual(wsl.windowsToWslPath('d:\\work\\a b\\'), '/mnt/d/work/a b');
  assert.strictEqual(wsl.windowsToWslPath('E:/x/y'), '/mnt/e/x/y');
  for (const p of ['C:\\', 'C:', '\\\\server\\share\\x', '\\\\wsl.localhost\\work-all\\home', 'src\\x', '', null, 'CC:\\x', 'C:\\a\\..\\b',
    'C:\\a\nb', 'C:\\a\rb', 'C:\\a\tb', 'C:\\a\u0000b', 'C:\\a\u007fb', 'C:\\a\\.\\b'])
    assert.strictEqual(wsl.windowsToWslPath(p), null, JSON.stringify(p));
  // Hangul, spaces and quotes a Windows folder name allows pass (they reach a shell only single-quoted)
  assert.strictEqual(wsl.windowsToWslPath("C:\\Users\\홍길동\\OneDrive - 회사\\바탕 화면\\it's $x!%"), "/mnt/c/Users/홍길동/OneDrive - 회사/바탕 화면/it's $x!%");
});

test('wslToWindowsPath: /mnt/<drive>/... back to X:\\...; anything else, .. or control characters give null', () => {
  assert.strictEqual(wsl.wslToWindowsPath('/mnt/c/Users/홍 길동/a'), 'C:\\Users\\홍 길동\\a');
  assert.strictEqual(wsl.wslToWindowsPath('/mnt/d'), 'D:\\');
  for (const p of ['/home/u/project/x', '/mnt/wsl/x', '/mnt/c/a/../b', '/mnt/c/a\nb', 'mnt/c/x', null]) assert.strictEqual(wsl.wslToWindowsPath(p), null, JSON.stringify(p));
});

test('realPathScript resolves a linked folder whose target has Hangul, spaces and a quote', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path'); const { spawnSync } = require('child_process');
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-real-')));
  try {
    const target = path.join(d, "바탕 화면 it's");
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(d, 'link'));
    const real = (p) => wsl.parseRealPath(spawnSync('sh', ['-c', wsl.realPathScript(p)], { encoding: 'utf8' }).stdout);
    assert.strictEqual(real(path.join(d, 'link')), target);
    assert.strictEqual(real(path.join(d, 'none')), null);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('linkFolderName: the folder name when it is a valid project name, else the app\'s folder name for it', () => {
  assert.strictEqual(wsl.linkFolderName('/mnt/c/src/shop-api'), 'shop-api');
  assert.strictEqual(wsl.linkFolderName('/mnt/c/src/Shop_API'), 'Shop_API');
  assert.strictEqual(wsl.linkFolderName('/mnt/c/src/my.app'), 'my-app');
  assert.strictEqual(wsl.linkFolderName('/mnt/c/src/x-wt-1'), 'x-1');
  assert.strictEqual(wsl.linkFolderName('/mnt/c/src/주간보고'), 'juganbogo');
  assert.strictEqual(wsl.linkFolderName('/mnt/c/Users/x/My Projects'), 'my-projects');
});

test('linkScript links a Windows folder into ~/project once; an existing name or a missing folder is refused', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path'); const { spawnSync } = require('child_process');
  assert.throws(() => wsl.linkScript('/mnt/c/x', 'a b'), /name/);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-link-'));
  const target = path.join(home, "바탕 화면 win 'dir $x");
  fs.mkdirSync(target);
  try {
    const run = (t, n) => spawnSync('sh', ['-c', wsl.linkScript(t, n)], { encoding: 'utf8', env: { ...process.env, HOME: home } }).stdout;
    assert.match(run(target, 'shop'), /^WA_LINK=ok$/m);
    assert.strictEqual(fs.readlinkSync(path.join(home, 'project', 'shop')), target);
    assert.match(run(target, 'shop'), /WA_ERR=exists/);
    assert.match(run(path.join(home, 'none'), 'other'), /WA_ERR=missing/);
    assert.strictEqual(fs.existsSync(path.join(home, 'project', 'other')), false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

// --- final review fixes: wsl.conf, a .wslconfig that is not plain text, system accounts ---
test('wslConf: the default user, no systemd, and interop on without the Windows PATH', () => {
  assert.strictEqual(wsl.wslConf('leejh'),
    '[user]\ndefault=leejh\n\n[boot]\nsystemd=false\n\n[interop]\nenabled=true\nappendWindowsPath=false\n');
  assert.strictEqual(wsl.hasNoWindowsPath(wsl.wslConf('x')), true);
  assert.strictEqual(wsl.hasNoWindowsPath('[user]\ndefault=x\n\n[boot]\nsystemd=false\n'), false);
  assert.strictEqual(wsl.hasNoWindowsPath('[interop]\r\n  appendWindowsPath = false\r\n'), true);
  assert.strictEqual(wsl.hasNoWindowsPath('[interop]\nappendWindowsPath=true\n'), false);
  assert.strictEqual(wsl.hasNoWindowsPath(''), false);
});

test('wslConfigIsText: UTF-16 (either BOM) or any NUL byte is not plain text; UTF-8 with or without BOM is', () => {
  assert.strictEqual(wsl.wslConfigIsText(Buffer.from('[wsl2]\nmemory=8GB\n')), true);
  assert.strictEqual(wsl.wslConfigIsText(Buffer.from('﻿[wsl2]\n', 'utf8')), true);
  assert.strictEqual(wsl.wslConfigIsText(Buffer.alloc(0)), true);
  assert.strictEqual(wsl.wslConfigIsText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('[wsl2]\n', 'utf16le')])), false);
  assert.strictEqual(wsl.wslConfigIsText(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('\0[')])), false);
  assert.strictEqual(wsl.wslConfigIsText(Buffer.from('[wsl2]\n', 'utf16le')), false, 'BOM-less UTF-16 holds NULs');
});

test('isSystemUid: below 1000 or the reserved range from 60000 (nobody) is a system account', () => {
  assert.strictEqual(wsl.isSystemUid('998\n'), true);
  assert.strictEqual(wsl.isSystemUid('0'), true);
  assert.strictEqual(wsl.isSystemUid('65534\n'), true);
  assert.strictEqual(wsl.isSystemUid('1000\n'), false);
  assert.strictEqual(wsl.isSystemUid('1001'), false);
  assert.strictEqual(wsl.isSystemUid(''), false, 'no answer: not known to be a system account');
  assert.strictEqual(wsl.isSystemUid('id: x: no such user'), false);
  assert.deepStrictEqual(wsl.USER_FALLBACKS, ['work', 'workall']);
});

test('parseQuietList: the names of `wsl -l -q` (UTF-16 decoded); message lines with spaces are not names', () => {
  assert.deepStrictEqual(wsl.parseQuietList(wsl.decodeWslOutput(u16('Ubuntu\r\nwork-all\r\n'))), ['Ubuntu', 'work-all']);
  assert.deepStrictEqual(wsl.parseQuietList('Windows Subsystem for Linux has no installed distributions.\n'), []);
  assert.deepStrictEqual(wsl.parseQuietList(''), []);
});
