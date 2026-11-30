// 도구 > 접속·명령 기록 (wa-admin members): the logins (source address) and commands of the accounts that the
// root timer wa-audit (server/wa-audit, installed by server/install-audit.sh) records from auditd, read from
// /var/lib/wa-audit over the control channel. The folder is root:wa-admin 2750 and its files 0640, so the
// server decides who reads it; the entry shows only to wa-admin members, and a member whose login predates
// joining the group (a new group needs a new session) is told so.
// The reader is a fixed Python script; its arguments are checked here and again in the script, and go onto
// the command line single-quoted.
'use strict';

const DIR = '/var/lib/wa-audit';
const PAGE = 500;               // commands per page
const MAX_OFFSET = 20000;       // the server keeps offset + PAGE lines while it reads
const MAX_QUERY = 200;
const MAX_LINE = 65536;         // a longer line in a day file is skipped (the collector writes under 10 KB)
const ACCOUNT_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IP_RE = /^(?:[0-9A-Fa-f:.]{2,45}|-)$/; // '-': commands with no known address

const quote = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;

// 'session': wa-admin is in this login's groups; 'member': listed in /etc/group but this login started
// before (the files stay unreadable until a new login); 'no'.
const ACCESS_SCRIPT = `(g=no
id -nG 2>/dev/null | tr ' ' '\\n' | grep -qx wa-admin && g=session
if [ "$g" = no ] && getent group wa-admin 2>/dev/null | cut -d: -f4 | tr ',' '\\n' | grep -qx "$(id -un)"; then g=member; fi
echo "WA_AUDIT_GROUP=$g")`;

function parseAccess(out) {
  const m = /^WA_AUDIT_GROUP=(session|member|no)\r?$/m.exec(String(out));
  return m ? m[1] : null;
}

// status: {state: none|unreadable|nostatus|toolarge|broken|ok, group, status?}; day: {state, group, day?}.
const PY = String.raw`
import base64, collections, grp, json, os, re, sys, zlib
mode, d = sys.argv[1], sys.argv[2]
MAX_LINE = ${MAX_LINE}
def group():
    try:
        g = grp.getgrnam('wa-admin')
    except KeyError:
        return 'no'
    if g.gr_gid in os.getgroups() or g.gr_gid == os.getegid():
        return 'session'
    import pwd
    return 'member' if pwd.getpwuid(os.getuid()).pw_name in g.gr_mem else 'no'
def done(obj):
    obj['group'] = group()
    b = base64.b64encode(zlib.compress(json.dumps(obj, ensure_ascii=False).encode('utf-8'), 6)).decode('ascii')
    print('WA_AUDIT_BEGIN')
    for i in range(0, len(b), 76):
        print(b[i:i + 76])
    print('WA_AUDIT_END')
    sys.exit(0)
if not os.path.isdir(d):
    done({'state': 'none'})
if mode == 'status':
    try:
        with open(os.path.join(d, 'status.json'), 'rb') as fh:
            raw = fh.read((1 << 20) + 1)
    except PermissionError:
        done({'state': 'unreadable'})
    except FileNotFoundError:
        done({'state': 'unreadable' if not os.access(d, os.R_OK | os.X_OK) else 'nostatus'})
    if len(raw) > 1 << 20:
        done({'state': 'toolarge'})
    try:
        done({'state': 'ok', 'status': json.loads(raw.decode('utf-8'))})
    except ValueError:
        done({'state': 'broken'})
account, date, ip, q, root, offset, limit, known = sys.argv[3:11]
if not re.fullmatch(r'[a-z_][a-z0-9_-]{0,31}', account) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', date) \
        or not re.fullmatch(r'(|-|[0-9A-Fa-f:.]{2,45})', ip) or len(q) > 200 or root not in ('0', '1') \
        or not re.fullmatch(r'\d{1,6}', offset) or not re.fullmatch(r'\d{1,4}', limit) \
        or not re.fullmatch(r'(|\d{1,15}:\d{1,25})', known):
    done({'state': 'badargs'})
offset, limit = min(int(offset), 20000), max(1, min(int(limit), 500))
ql = q.lower()
qe = json.dumps(ql, ensure_ascii=False)[1:-1]  # as it stands in a line, for the cheap check before parsing
want_ip = None if ip == '' else ip
path = os.path.join(d, account, date + '.jsonl')
IP = re.compile(r'"ip":(?:"([^"]*)"|null)')
logins, ips = [], collections.Counter()
window = collections.deque(maxlen=offset + limit)
total = matched = 0
try:
    fh = open(path, 'r', encoding='utf-8', errors='replace')
except PermissionError:
    done({'state': 'unreadable'})
except FileNotFoundError:
    done({'state': 'ok', 'day': {'exists': False, 'logins': [], 'execs': [], 'total': 0, 'matched': 0, 'ips': {}, 'size': 0}})
st = os.fstat(fh.fileno())
size, stamp = st.st_size, '%d:%d' % (st.st_size, st.st_mtime_ns)
if known and known == stamp:
    fh.close()
    done({'state': 'ok', 'unchanged': True, 'stamp': stamp})
with fh:
    while True:
        line = fh.readline(MAX_LINE + 1)
        if not line:
            break
        if len(line) > MAX_LINE and not line.endswith('\n'):
            while line and not line.endswith('\n'):
                line = fh.readline(MAX_LINE + 1)
            continue  # too long for a record: skipped
        if not line.endswith('\n'):
            break  # being written
        m = IP.search(line)
        lip = (m.group(1) if m else None) or '-'
        if '"type":"exec"' not in line:
            if len(logins) < 5000 and (want_ip is None or lip == want_ip):
                try:
                    logins.append(json.loads(line))
                except ValueError:
                    pass
            continue
        total += 1
        ips[lip] += 1
        if want_ip is not None and lip != want_ip:
            continue
        if root == '1' and '"euid":0,' not in line:
            continue
        if ql:
            if qe not in line.lower():
                continue
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if not any(ql in str(r.get(k) or '').lower() for k in ('cmd', 'cwd', 'exe', 'tty', 'euser')):
                continue
        matched += 1
        window.append(line)
items = list(window)
page = items[:max(0, len(items) - offset)][-limit:]
execs = []
for line in reversed(page):
    try:
        execs.append(json.loads(line))
    except ValueError:
        pass
logins.reverse()
done({'state': 'ok', 'day': {'exists': True, 'logins': logins, 'execs': execs, 'total': total, 'matched': matched,
                             'ips': dict(ips), 'size': size, 'offset': offset, 'stamp': stamp}})
`;

const reader = (args) => `(command -v python3 >/dev/null 2>&1 || { echo WA_AUDIT_NOPY; exit 0; }
python3 -I - ${args.map(quote).join(' ')} <<'WA_PY'
${PY}
WA_PY
)`;

const statusScript = (dir = DIR) => reader(['status', dir]);

// Checked request of one day: { account, date, ip ('' all, '-' unknown), q, root (only euid 0), offset,
// known: the stamp ('<size>:<mtime ns>') of the file as last read; the same file answers { unchanged: true }
// without being read again }.
function checkDay(req) {
  const r = req || {};
  const account = String(r.account || '');
  const date = String(r.date || '');
  const ip = String(r.ip || '');
  const q = String(r.q || '').trim();
  const offset = Number(r.offset) || 0;
  if (!ACCOUNT_RE.test(account)) throw new Error('계정 이름이 올바르지 않습니다');
  if (!DATE_RE.test(date)) throw new Error('날짜가 올바르지 않습니다');
  if (ip && !IP_RE.test(ip)) throw new Error('IP 형식이 올바르지 않습니다');
  if (q.length > MAX_QUERY) throw new Error(`검색어는 ${MAX_QUERY}자까지입니다`);
  if (/[\0-\x1f\x7f]/.test(q)) throw new Error('검색어에 제어 문자를 쓸 수 없습니다');
  if (!Number.isInteger(offset) || offset < 0 || offset > MAX_OFFSET) throw new Error(`최근 ${MAX_OFFSET}건까지만 넘겨 볼 수 있습니다`);
  const known = r.known == null ? '' : String(r.known);
  if (known && !/^\d{1,15}:\d{1,25}$/.test(known)) throw new Error('잘못된 요청입니다');
  return { account, date, ip, q, root: !!r.root, offset, known };
}

function dayScript(req, dir = DIR) {
  const r = checkDay(req);
  return reader(['day', dir, r.account, r.date, r.ip, r.q, r.root ? '1' : '0', String(r.offset), String(PAGE), r.known]);
}

function parse(out) {
  const s = String(out);
  if (/^WA_AUDIT_NOPY\r?$/m.test(s)) throw new Error('작업 서버에 python3가 없어 기록을 읽을 수 없습니다');
  const m = /^WA_AUDIT_BEGIN\r?\n([\s\S]*?)^WA_AUDIT_END\r?$/m.exec(s);
  if (!m) throw new Error('기록을 읽지 못했습니다');
  let data;
  try {
    data = JSON.parse(require('zlib').inflateSync(Buffer.from(m[1].replace(/\s+/g, ''), 'base64')).toString('utf8'));
  } catch {
    throw new Error('서버 응답이 깨졌습니다');
  }
  if (!data || typeof data.state !== 'string') throw new Error('서버 응답 형식을 알 수 없습니다');
  return data;
}

// The accounts to choose from: the ones the collector records, then any folder left from earlier ones.
function accountsOf(status) {
  const names = [];
  for (const u of (status && status.users) || []) if (u && ACCOUNT_RE.test(u.name) && !names.includes(u.name)) names.push(u.name);
  for (const n of Object.keys((status && status.days) || {})) if (ACCOUNT_RE.test(n) && !names.includes(n)) names.push(n);
  return names;
}

// The days with a file for an account, newest first: [{date, size}].
function daysOf(status, account) {
  const rows = (((status && status.days) || {})[account] || []).filter((d) => d && DATE_RE.test(d.date));
  return rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

const KST_MS = 9 * 3600 * 1000;
const todayKst = (now = Date.now()) => new Date(now + KST_MS).toISOString().slice(0, 10);

module.exports = { DIR, PAGE, MAX_OFFSET, ACCESS_SCRIPT, parseAccess, statusScript, dayScript, checkDay, parse, accountsOf, daysOf, todayKst, PY };
