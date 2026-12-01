'use strict';
// A stand-in for claude / codex in the tests: a program that sleeps whatever it is called and whatever its
// arguments, so a pane shows it as `claude` (comm and argv[0]) and `claude auth -f` keeps its argv.
// A copy of /bin/sleep did this until Ubuntu 26.04: its coreutils (uutils) is one binary that picks the tool
// by argv[0], so under the name claude it is no sleep at all. On x86-64 Linux this writes a tiny ELF of its
// own instead: nanosleep 900 s, then exit 0 (the tests kill it long before); elsewhere a copy of /bin/sleep.
const fs = require('fs');

function elf() {
  const base = 0x400000;
  const code = Buffer.from([
    0x48, 0x8d, 0x3d, 0x12, 0x00, 0x00, 0x00, // lea rdi, [rip + 18]  -> the timespec after the code
    0x31, 0xf6, //                               xor esi, esi
    0xb8, 0x23, 0x00, 0x00, 0x00, //             mov eax, 35 (nanosleep)
    0x0f, 0x05, //                               syscall
    0xb8, 0x3c, 0x00, 0x00, 0x00, //             mov eax, 60 (exit)
    0x31, 0xff, //                               xor edi, edi
    0x0f, 0x05, //                               syscall
  ]);
  const ts = Buffer.alloc(16);
  ts.writeBigUInt64LE(900n, 0); // tv_sec; tv_nsec 0
  const size = 64 + 56 + code.length + ts.length;
  const b = Buffer.alloc(size);
  // ELF header: 64-bit, little-endian, an executable for x86-64, one program header right after it.
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]).copy(b, 0);
  b.writeUInt16LE(2, 16); // ET_EXEC
  b.writeUInt16LE(0x3e, 18); // EM_X86_64
  b.writeUInt32LE(1, 20);
  b.writeBigUInt64LE(BigInt(base + 120), 24); // entry: the code
  b.writeBigUInt64LE(64n, 32); // program headers at 64
  b.writeUInt16LE(64, 52);
  b.writeUInt16LE(56, 54);
  b.writeUInt16LE(1, 56);
  // One PT_LOAD of the whole file, read + execute.
  b.writeUInt32LE(1, 64);
  b.writeUInt32LE(5, 68);
  b.writeBigUInt64LE(0n, 72);
  b.writeBigUInt64LE(BigInt(base), 80);
  b.writeBigUInt64LE(BigInt(base), 88);
  b.writeBigUInt64LE(BigInt(size), 96);
  b.writeBigUInt64LE(BigInt(size), 104);
  b.writeBigUInt64LE(0x1000n, 112);
  code.copy(b, 120);
  ts.copy(b, 120 + code.length);
  return b;
}

// Writes the stand-in at file (mode 0755) and returns file.
function fakeAgent(file) {
  if (process.platform === 'linux' && process.arch === 'x64') fs.writeFileSync(file, elf(), { mode: 0o755 });
  else fs.copyFileSync('/bin/sleep', file);
  fs.chmodSync(file, 0o755);
  return file;
}

module.exports = { fakeAgent };
