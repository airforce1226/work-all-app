// Markdown files on the server for the MD editor: list a folder's .md files, read one with its
// modification time, save with a conflict check (someone else, or an agent, changed it meanwhile).
'use strict';
const { spawn } = require('child_process');
const remote = require('./remote');
const { shellQuote } = require('./files');

const MAX_BYTES = 5 * 1024 * 1024;

// A server path for a shell command: absolute or under home (~/...), no newline or NUL. Quoted, with
// a leading ~/ kept outside the quotes so the shell expands it.
function pathWord(p) {
  const s = String(p || '');
  if (!s || /[\n\r\0]/.test(s)) throw new Error('잘못된 경로입니다');
  if (s === '~') return '~';
  if (s.startsWith('~/')) return '~/' + shellQuote(s.slice(2));
  if (s.startsWith('/')) return shellQuote(s);
  throw new Error('경로는 / 또는 ~/로 시작해야 합니다');
}

function run(sshPath, profile, command, input) {
  return new Promise((resolve, reject) => {
    const L = remote.launch(sshPath, profile, { tty: false });
    const p = spawn(L.file, [...L.args, command],
      { stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true });
    const out = [];
    let err = '';
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, out: Buffer.concat(out), err: err.trim().split('\n').pop() || '' }));
    if (input != null) { p.stdin.on('error', () => {}); p.stdin.end(input); }
  });
}

// .md files under dir (relative paths), newest first. Skips dependency and build folders.
async function list(sshPath, profile, dir) {
  const cmd = `cd ${pathWord(dir)} 2>/dev/null || exit 3; find . -maxdepth 6 \\( -name node_modules -o -name .git -o -name dist -o -name .omc -o -name .venv -o -name __pycache__ \\) -prune ` +
    `-o -type f \\( -iname '*.md' -o -iname '*.markdown' \\) -printf '%T@\\t%s\\t%P\\0' 2>/dev/null | head -z -n 3000; printf 'WA_PWD=%s\\0' "$PWD"`;
  const r = await run(sshPath, profile, cmd);
  if (r.code === 3) throw new Error(`폴더를 열 수 없습니다: ${dir}`);
  if (r.code !== 0) throw new Error(r.err || `ssh exited ${r.code}`);
  const files = [];
  let root = null;
  for (const rec of r.out.toString('utf8').split('\0')) {
    if (rec.startsWith('WA_PWD=')) { root = rec.slice(7); continue; }
    const m = /^([0-9.]+)\t(\d+)\t([^]+)$/.exec(rec);
    if (m) files.push({ path: m[3], size: Number(m[2]), mtime: Math.round(Number(m[1]) * 1000) });
  }
  files.sort((a, b) => b.mtime - a.mtime);
  return { root, files };
}

// -> { text, mtime (seconds, as the server reports it), size }
async function read(sshPath, profile, file) {
  const q = pathWord(file);
  const r = await run(sshPath, profile,
    `[ -f ${q} ] || exit 3; s=$(stat -c '%Y %s' -- ${q}) || exit 4; set -- $s; [ "$2" -le ${MAX_BYTES} ] || exit 5; printf 'WA_STAT=%s\\n' "$1"; cat -- ${q}`);
  if (r.code === 3) throw new Error(`파일이 없습니다: ${file}`);
  if (r.code === 5) throw new Error('5MB보다 큰 파일은 열지 않습니다');
  if (r.code !== 0) throw new Error(r.err || `ssh exited ${r.code}`);
  const nl = r.out.indexOf(0x0a);
  const head = r.out.subarray(0, nl).toString('ascii');
  const m = /^WA_STAT=(\d+)$/.exec(head);
  if (!m) throw new Error('파일을 읽지 못했습니다');
  const body = r.out.subarray(nl + 1);
  return { text: body.toString('utf8'), mtime: Number(m[1]), size: body.length };
}

// Saves text when the file still has the modification time it was read with (expectMtime; 0 = new
// file). Writes a temp file first, then copies it over the original so its mode and owner stay.
// -> { ok: true, mtime } or { conflict: true, mtime }
async function write(sshPath, profile, file, text, expectMtime) {
  const q = pathWord(file);
  const exp = Number.isInteger(expectMtime) ? expectMtime : -1;
  const cmd = `m=$(stat -c %Y -- ${q} 2>/dev/null || echo 0); [ "$m" = "${exp}" ] || { printf 'WA_CONFLICT=%s\\n' "$m"; exit 9; }; ` +
    `t=$(mktemp "\${TMPDIR:-/tmp}/wa-edit.XXXXXX") || exit 4; trap 'rm -f "$t"' EXIT; cat > "$t" && cat -- "$t" > ${q} && stat -c 'WA_STAT=%Y' -- ${q}`;
  const r = await run(sshPath, profile, cmd, Buffer.from(String(text), 'utf8'));
  const out = r.out.toString('utf8');
  if (r.code === 9) return { conflict: true, mtime: Number((/WA_CONFLICT=(\d+)/.exec(out) || [])[1] || 0) };
  if (r.code !== 0) throw new Error(r.err || `ssh exited ${r.code}`);
  const m = /WA_STAT=(\d+)/.exec(out);
  return { ok: true, mtime: m ? Number(m[1]) : null };
}

module.exports = { pathWord, list, read, write, MAX_BYTES };
