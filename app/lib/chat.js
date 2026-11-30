// Chat between the app's users on one server: a JSON-lines file per room in the shared folder
// (group workshare, setgid). A message is one appended line (atomic for small writes); the sender is
// stamped by the server (id -un), so nobody can write in another account's name.
'use strict';
const { shellQuote, folders } = require('./files');

const MAX_TEXT = 2000;
const ROOM = /^[a-z0-9_-]{1,32}$/;

const chatDir = (profile) => folders(profile).shared + '/.work-all-chat';

function roomFile(profile, room) {
  if (!ROOM.test(room)) throw new Error('bad room name');
  return `${chatDir(profile)}/${room}.jsonl`;
}

// Shell snippet that appends one message. The text goes in as a JSON string inside single quotes.
function sendScript(profile, room, text) {
  const t = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!t) throw new Error('보낼 내용이 없습니다');
  if (t.length > MAX_TEXT) throw new Error(`메시지는 ${MAX_TEXT}자까지 보낼 수 있습니다`);
  const dir = shellQuote(chatDir(profile));
  const file = shellQuote(roomFile(profile, room));
  // umask 002: the room file stays writable for the group, so every member can append.
  // A subshell: the umask stays out of the control channel's shell.
  return `(umask 002 && mkdir -p ${dir} && printf '{"ts":%s,"user":"%s","text":%s}\\n' "$(date +%s%3N)" "$(id -un)" ${shellQuote(JSON.stringify(t))} >> ${file})\n`;
}

// Remote command that prints the last lines and then follows new ones (ends when ssh closes stdin).
function followCommand(profile, room, lines = 200) {
  const file = shellQuote(roomFile(profile, room));
  const dir = shellQuote(chatDir(profile));
  return `sh -c 'umask 002; mkdir -p ${dir.replace(/'/g, `'\\''`)} 2>/dev/null; touch ${file.replace(/'/g, `'\\''`)} 2>/dev/null; ` +
    `tail -n ${Number(lines) | 0} -F ${file.replace(/'/g, `'\\''`)} 2>/dev/null & p=$!; cat >/dev/null; kill $p'`;
}

function parseLine(line) {
  try {
    const m = JSON.parse(line);
    if (typeof m.text !== 'string' || typeof m.user !== 'string' || !Number.isFinite(m.ts)) return null;
    return { ts: m.ts, user: m.user.slice(0, 64), text: m.text.slice(0, MAX_TEXT) };
  } catch { return null; }
}

// --- profiles: a nickname and a photo per account, shown with that account's messages -------------
// One file per account, <chatDir>/profiles/<user>.json, written by that account (umask 022: others can read,
// not write). The folder has the sticky bit, so nobody can remove or replace another account's file; and a
// file counts only when its owner is the account it is named after, so a file made ahead under someone
// else's name is ignored. The messages keep the server-stamped account; the nickname only labels it.
const MAX_NICK = 20;
const MAX_AVATAR = 60000; // characters of the data URL: a 96 px JPEG is a few KB
const USER = /^[a-z_][a-z0-9_.-]{0,31}$/;

// A nickname: one line, no control characters, up to MAX_NICK characters; '' when none.
function cleanNick(v) {
  const t = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '').trim();
  if (t.length > MAX_NICK) throw new Error(`닉네임은 ${MAX_NICK}자까지 쓸 수 있습니다`);
  return t;
}

// A photo: a PNG/JPEG/WebP data URL whose bytes really start like that format; '' when none.
function cleanAvatar(v) {
  const s = String(v == null ? '' : v);
  if (!s) return '';
  if (s.length > MAX_AVATAR) throw new Error('사진이 너무 큽니다');
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(s);
  if (!m) throw new Error('사진 형식이 올바르지 않습니다');
  const b = Buffer.from(m[2], 'base64');
  const magic = { png: [0x89, 0x50, 0x4e, 0x47], jpeg: [0xff, 0xd8, 0xff], webp: [0x52, 0x49, 0x46, 0x46] }[m[1]];
  if (b.length < 12 || !magic.every((x, i) => b[i] === x)) throw new Error('사진 형식이 올바르지 않습니다');
  return s;
}

const profilesDir = (profile) => chatDir(profile) + '/profiles';

// Saves this account's nickname and photo (both empty: the file goes). The file is named by the server
// (id -un), written to a temporary file and moved into place.
function profileWriteScript(profile, { nick, avatar } = {}) {
  const body = JSON.stringify({ nick: cleanNick(nick), avatar: cleanAvatar(avatar) });
  const dir = shellQuote(profilesDir(profile));
  const empty = !JSON.parse(body).nick && !JSON.parse(body).avatar;
  // The shared chat folder is group-writable (umask 002); profiles/ gets the sticky bit when this account
  // makes it. Each file is umask 022: readable by the group, written only by its owner.
  return `(umask 002 && mkdir -p ${shellQuote(chatDir(profile))} && { [ -d ${dir} ] || { mkdir ${dir} && chmod 3775 ${dir}; }; } || exit 1\n` +
    'u=$(id -un)\n' +
    (empty
      ? `rm -f ${dir}/"$u.json"\n`
      : `umask 022 && t=$(mktemp ${dir}/.tmp.XXXXXX) || exit 1\n` +
        `printf '%s\\n' ${shellQuote(body)} > "$t" && chmod 644 "$t" && mv -f "$t" ${dir}/"$u.json" || { rm -f "$t"; exit 1; }\n`) +
    'echo WA_OK)\n';
}

// Prints one line per profile file: P<TAB><owner><TAB><name><TAB><base64 of the file>, skipping big files.
function profilesScript(profile) {
  const dir = shellQuote(profilesDir(profile));
  return `(for f in ${dir}/*.json; do [ -f "$f" ] && [ ! -L "$f" ] || continue\n` +
    `[ "$(stat -c %s "$f")" -le ${MAX_AVATAR + 2000} ] || continue\n` +
    'printf "P\\t%s\\t%s\\t%s\\n" "$(stat -c %U "$f")" "$(basename "$f" .json)" "$(base64 -w0 < "$f")"\n' +
    'done; echo WA_END)\n';
}

// profilesScript's output -> { user: { nick, avatar } }, keeping only files owned by the account they name
// and whose content passes the checks above.
function parseProfiles(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const p = line.replace(/\r$/, '').split('\t');
    if (p[0] !== 'P' || p.length !== 4 || p[1] !== p[2] || !USER.test(p[2])) continue;
    try {
      const v = JSON.parse(Buffer.from(p[3], 'base64').toString('utf8'));
      const nick = cleanNick(v.nick);
      const avatar = cleanAvatar(v.avatar);
      if (nick || avatar) out[p[2]] = { nick, avatar };
    } catch { /* a bad file is left out */ }
  }
  return out;
}

module.exports = { MAX_TEXT, MAX_NICK, chatDir, roomFile, sendScript, followCommand, parseLine,
  cleanNick, cleanAvatar, profileWriteScript, profilesScript, parseProfiles };
