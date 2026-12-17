'use strict';
// server/bootstrap.sh and the files it installs (server/tmux.conf, server/work). bootstrap.sh runs in its dry
// mode only (WA_BOOTSTRAP_DRYRUN=1): system paths under a temp WA_ROOT, the read-only probes faked by a PATH of
// small scripts, and the commands that change the system printed instead of run.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const serverDir = path.join(__dirname, '..', '..', 'server');
const MARKER = '# managed by work-all';

test('tmux.conf and work carry the work-all marker near the top and nothing of one host', () => {
  for (const f of ['tmux.conf', 'work']) {
    const text = fs.readFileSync(path.join(serverDir, f), 'utf8');
    assert.ok(text.split('\n').slice(0, 5).includes(MARKER), `${f}: marker in the first 5 lines`);
    assert.doesNotMatch(text, /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, `${f}: no IP address`);
    assert.doesNotMatch(text, /docker-prod|Claude Code work host|\/home\/[a-z]/i, `${f}: no host or account names`);
  }
  assert.match(fs.readFileSync(path.join(serverDir, 'work'), 'utf8'), /^#!\/usr\/bin\/env bash\n/, 'work keeps its shebang first');
});

test('tmux.conf loads without errors (private tmux server)', (t) => {
  if (spawnSync('tmux', ['-V']).status !== 0) { t.skip('no tmux'); return; }
  // A short socket path (sun_path is ~108 bytes) of its own: never the default server.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-tm-'));
  const sock = path.join(dir, 's');
  const env = { ...process.env };
  delete env.TMUX;
  try {
    const r = spawnSync('tmux', ['-S', sock, '-f', '/dev/null', 'new-session', '-d', '-x', '80', '-y', '24', ';',
      'source-file', path.join(serverDir, 'tmux.conf')], { encoding: 'utf8', env, timeout: 10000 });
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    assert.strictEqual(r.stderr, '');
    const show = spawnSync('tmux', ['-S', sock, 'show', '-gv', 'base-index'], { encoding: 'utf8', env });
    assert.strictEqual(show.stdout.trim(), '1', 'the file was read');
  } finally {
    spawnSync('tmux', ['-S', sock, 'kill-server'], { env });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- bootstrap.sh (dry mode) ---
const bootstrap = path.join(serverDir, 'bootstrap.sh');

// Fakes of the read-only probes, driven by FAKE_* variables.
const PROBES = {
  getent: `case "$1" in
  group) for g in $FAKE_GROUPS; do [ "$g" = "$2" ] && { echo "$2:x:2000:"; exit 0; }; done; exit 2 ;;
  passwd) printf '%s\n' "$FAKE_PASSWD_LINES" | grep -m1 "^$2:" && exit 0
    for u in $FAKE_USERS; do [ "$u" = "$2" ] && { echo "$2:x:1500:1500::/home/$2:/bin/bash"; exit 0; }; done; exit 2 ;;
esac
exit 2`,
  id: '[ "$1" = -un ] && exec /usr/bin/id -un; echo "$FAKE_IDGROUPS"',
  'dpkg-query': 'for p in $FAKE_PKGS; do [ "$p" = "$3" ] && { printf "install ok installed"; exit 0; }; done; exit 1',
  // Only by what provides it (curl-minimal provides curl): a plain rpm -q counts as not installed.
  rpm: '[ "$1 $2" = "-q --whatprovides" ] || exit 1; for a; do q=$a; done; for p in $FAKE_PKGS; do [ "$p" = "$q" ] && { echo "$q-1.0"; exit 0; }; done; echo "no package provides $q"; exit 1',
  // sshd -T: the global setting (FAKE_SSH_PW); sshd -T -C: one value per call from FAKE_SSH_MATCH (the last one
  // repeats; default: the global one), the -C argument appended to $FAKE_SSH_LOG.
  sshd: `[ "$1" = -T ] || exit 0
v=\${FAKE_SSH_PW:-yes}
if [ "$2" = -C ]; then
  echo "$3" >> "$FAKE_SSH_LOG"; n=$(wc -l < "$FAKE_SSH_LOG")
  set -- \${FAKE_SSH_MATCH:-$v}; while [ "$n" -gt 1 ] && [ $# -gt 1 ]; do shift; n=$((n - 1)); done; v=$1
fi
printf "port 22\\npasswordauthentication %s\\nkbdinteractiveauthentication %s\\n" "$v" "$v"`,
  systemctl: '[ "$1" = is-enabled ] || exit 0; for u in $FAKE_ENABLED; do [ "$u" = "$2" ] && { echo enabled; exit 0; }; done; echo disabled; exit 1',
  selinuxenabled: 'exit "${FAKE_SELINUX:-1}"',
  ausearch: 'exit 1',
  // "path mode owner group" lines in $FAKE_STAT; any other path is real.
  stat: 'line=$(grep -m1 -F "$3 " "$FAKE_STAT" 2>/dev/null | grep "^$3 ") && { echo "\${line#* }"; exit 0; }; exec /usr/bin/stat "$@"',
};

function setup(t, { os: osRelease = 'ID=ubuntu\nVERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n', systemd = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bootstrap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'root');
  const probes = path.join(dir, 'probes');
  const fakes = path.join(dir, 'fakes'); // WA_BOOTSTRAP_FAKE: commands that change the system, run for real here
  for (const d of [path.join(root, 'etc', 'ssh'), probes, fakes]) fs.mkdirSync(d, { recursive: true });
  if (systemd) fs.mkdirSync(path.join(root, 'run', 'systemd', 'system'), { recursive: true });
  fs.writeFileSync(path.join(root, 'etc', 'os-release'), osRelease);
  fs.writeFileSync(path.join(root, 'etc', 'ssh', 'sshd_config'), 'Include /etc/ssh/sshd_config.d/*.conf\nPermitRootLogin no\n');
  for (const [name, body] of Object.entries(PROBES)) fs.writeFileSync(path.join(probes, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const statMap = path.join(dir, 'stat-map');
  const sshLog = path.join(dir, 'sshd-C.log');
  fs.writeFileSync(statMap, '');
  const p = (...parts) => path.join(root, ...parts);
  const fake = (name, body) => fs.writeFileSync(path.join(fakes, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const stat = (rel, mode, owner, group) => fs.appendFileSync(statMap, `${p(rel)} ${mode} ${owner} ${group}\n`);
  const run = (args, env = {}, script = bootstrap) => {
    const r = spawnSync('bash', [script, ...args], {
      encoding: 'utf8', timeout: 30000,
      env: { HOME: dir, LANG: 'C.UTF-8', TMPDIR: dir, PATH: `${probes}:/usr/bin:/bin`, WA_BOOTSTRAP_DRYRUN: '1', WA_ROOT: root,
        WA_BOOTSTRAP_FAKE: fakes, FAKE_STAT: statMap, FAKE_SSH_LOG: sshLog, ...env },
    });
    // The run goes on from a root-only copy of the bundle: its folder reads <bundle> here.
    const copy = (/^ {3}번들을 root만 쓰는 임시 폴더로 복사해 실행합니다: (\S+)$/m.exec(r.stdout) || [])[1];
    const norm = (l) => { let x = l.split(root).join(''); if (copy) x = x.split(copy).join('<bundle>'); return x; };
    const dry = r.stdout.split('\n').filter((l) => l.startsWith('DRY: ')).map((l) => norm(l.slice(5)));
    return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr, dry, copy };
  };
  // A bundle as server-bundle.sh lays it out: the server files and VERSION.
  const bundle = () => {
    const b = path.join(dir, 'work-all-server');
    fs.cpSync(serverDir, b, { recursive: true, filter: (src) => !src.includes('agent.site') });
    fs.writeFileSync(path.join(b, 'VERSION'), 'layout=1\nrelease=9.9.9\n');
    return path.join(b, 'bootstrap.sh');
  };
  return { dir, root, p, fake, stat, run, bundle, sshLog };
}

const UBUNTU_PKGS = 'tmux git curl python3 ca-certificates xz-utils btop';
const stepsOf = (out) => [...out.matchAll(/^\[(\d+)\/12\] (.+)$/gm)].map((m) => `${m[1]} ${m[2]}`);

test('arguments: bad account names, bad e-mails, unknown flags and a missing --admin stop before anything', (t) => {
  const s = setup(t);
  for (const args of [['--admin', 'Kim'], ['--admin', 'root'], ['--admin', 'a;b'], ['--admin', 'wheel'], ['--admin', 'wa-admin'],
    ['--admin', 'x'.repeat(33)], ['--admin', 'opsadm', '--shared-login', 'a b@c.d'], ['--admin', 'opsadm', '--shared-login', 'x"@y.z'],
    ['--admin', 'opsadm', '--shared-login', 'noat'], ['--admin', 'opsadm', '--frob'], [], ['--admin']]) {
    const r = s.run(args);
    assert.strictEqual(r.code, 2, `${args.join(' ')}: ${r.all}`);
    assert.match(r.err, /^!! /m, args.join(' '));
    assert.deepStrictEqual(r.dry, [], args.join(' '));
    assert.doesNotMatch(r.out, /\[1\/12\]/, args.join(' '));
  }
  const help = s.run(['--help']);
  assert.strictEqual(help.code, 0);
  assert.match(help.out, /--allow-password-login/);
});

test('a name with - is fine for an existing account, not for a new one', (t) => {
  const s = setup(t);
  const env = { FAKE_PKGS: UBUNTU_PKGS, FAKE_GROUPS: 'workshare wa-user wa-admin' };
  const old = s.run(['--admin', 'ec2-user'], { ...env, FAKE_USERS: 'ec2-user', FAKE_IDGROUPS: 'ec2-user adm' });
  assert.strictEqual(old.code, 0, old.all);
  assert.ok(old.dry.includes('usermod -aG wa-admin,workshare ec2-user'), old.out);
  assert.ok(!old.dry.some((l) => l.startsWith('useradd')), 'not made again');
  const neu = s.run(['--admin', 'ops-adm'], env);
  assert.strictEqual(neu.code, 1);
  assert.match(neu.err, /\[1\/12\] 점검 단계에서 멈췄습니다/);
  assert.match(neu.err, /소문자·숫자·_ 2~32자/);
  assert.ok(!neu.dry.some((l) => l.startsWith('useradd')));
});

test('an unsupported OS stops at step 1; --force goes on without packages', (t) => {
  const s = setup(t, { os: 'ID=fedora\nVERSION_ID=41\nID_LIKE=""\nPRETTY_NAME="Fedora Linux 41"\n' });
  const r = s.run(['--admin', 'opsadm']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /\[1\/12\] 점검 단계에서 멈췄습니다/);
  assert.match(r.err, /지원하지 않는 OS입니다: Fedora Linux 41/);
  assert.match(r.err, /--force/);
  assert.deepStrictEqual(r.dry, []);
  for (const os9 of ['ID=rhel\nVERSION_ID="10.0"\n', 'ID=ubuntu\nVERSION_ID="20.04"\n', 'ID=debian\nVERSION_ID="11"\n']) {
    fs.writeFileSync(s.p('etc', 'os-release'), os9);
    assert.strictEqual(s.run(['--admin', 'opsadm']).code, 1, os9);
  }
  fs.writeFileSync(s.p('etc', 'os-release'), 'ID=fedora\nVERSION_ID=41\nPRETTY_NAME="Fedora Linux 41"\n');
  const f = s.run(['--admin', 'opsadm', '--force']);
  assert.strictEqual(f.code, 0, f.all);
  assert.match(f.err, /패키지 설치를 건너뜁니다/);
  assert.ok(!f.dry.some((l) => /apt-get|dnf/.test(l)), f.out);
  assert.strictEqual(stepsOf(f.out).length, 12);
});

test('Ubuntu 24.04: the steps in order, apt with needrestart in list mode, ssh reloaded after sshd -t', (t) => {
  const s = setup(t);
  const r = s.run(['--admin', 'opsadm', '--shared-login', 'team@work.example', '--allow-password-login'], { FAKE_SSH_PW: 'no', FAKE_SSH_MATCH: 'no yes' });
  assert.strictEqual(r.code, 0, r.all);
  assert.deepStrictEqual(stepsOf(r.out), ['1 점검', '2 패키지', '3 그룹', '4 폴더', '5 tmux 설정과 work', '6 agent·훅', '7 관리자 계정',
    '8 계정 관리', '9 사용량 수집', '10 SSH 비밀번호 로그인', '11 SELinux', '12 요약']);
  const apt = 'env NEEDRESTART_MODE=l DEBIAN_FRONTEND=noninteractive apt-get';
  const want = [`${apt} update`, `${apt} install -y tmux git curl python3 ca-certificates xz-utils`, `${apt} install -y btop`,
    'groupadd -f workshare', 'groupadd -f wa-user', 'groupadd -f wa-admin',
    'install -d -o root -g workshare -m 3770 /srv/share', 'install -d -o root -g root -m 0755 /srv/work-all',
    'install -d -o root -g root -m 0755 /srv/work-all/hook', 'install -d -o root -g root -m 0755 /srv/work-all/release',
    'install -o root -g root -m 0644 <bundle>/tmux.conf /etc/tmux.conf', 'install -o root -g root -m 0755 <bundle>/work /usr/local/bin/work',
    'mktemp -d /srv/work-all/.wa-tmp.XXXXXX', 'mv -T /srv/work-all/.wa-tmp /srv/work-all/agent', 'mv -fT /srv/work-all/hook/.wa-tmp /srv/work-all/hook/toast-log.py',
    'useradd -m -K HOME_MODE=0750 -s /bin/bash -G workshare,wa-admin opsadm', 'install -d -o opsadm -g opsadm -m 0750 /home/opsadm/project',
    'passwd opsadm', 'bash <bundle>/install-admin.sh opsadm', 'env WA_USAGE_SHARED=team@work.example bash <bundle>/install-usage.sh',
    'write /etc/ssh/sshd_config.d/01-work-all.conf (0644)', 'sshd -t', 'systemctl try-reload-or-restart ssh'];
  let at = -1;
  for (const w of want) {
    const i = r.dry.indexOf(w);
    assert.ok(i > at, `${w} after the one before:\n${r.dry.join('\n')}`);
    at = i;
  }
  assert.ok(!r.dry.some((l) => l.startsWith('usermod')), 'a new account gets its groups from useradd');
  assert.ok(!r.dry.some((l) => /wa-user/.test(l) && /useradd|usermod/.test(l)), 'the admin is not in wa-user');
  assert.ok(!r.dry.some((l) => l.startsWith('restorecon')), 'no SELinux here');
  assert.match(r.out, /https:\/\/github\.com\/airforce1226\/work-all-releases\/releases\/latest/);
  assert.match(r.out, /NEEDRESTART_MODE=l apt-get install -y auditd/);
  assert.match(r.out, /install-audit\.sh/);
  assert.match(r.out, /기록: /);
});

test('--local <user>: one person\'s machine: packages, folder, tmux.conf and work, agent and hook, the hook installed as that user; no accounts, groups, shares, timers or sshd', (t) => {
  const s = setup(t, { systemd: false });
  const r = s.run(['--local', 'kim'], { FAKE_USERS: 'kim' });
  assert.strictEqual(r.code, 0, r.all);
  assert.deepStrictEqual(stepsOf(r.out), ['1 점검', '2 패키지', '4 폴더', '5 tmux 설정과 work', '6 agent·훅', '7 알림 훅과 상태 줄', '12 요약']);
  const apt = 'env NEEDRESTART_MODE=l DEBIAN_FRONTEND=noninteractive apt-get';
  const want = [`${apt} install -y tmux git curl python3 ca-certificates xz-utils`, `${apt} install -y btop`,
    'install -d -o root -g root -m 0755 /srv/work-all',
    'install -o root -g root -m 0644 <bundle>/tmux.conf /etc/tmux.conf', 'install -o root -g root -m 0755 <bundle>/work /usr/local/bin/work',
    'mv -T /srv/work-all/.wa-tmp /srv/work-all/agent', 'mv -fT /srv/work-all/hook/.wa-tmp /srv/work-all/hook/toast-log.py',
    'runuser -u kim -- sh -c umask 027 && cd "$1" && mkdir -p project outbox inbox screenshots && chmod 0750 project outbox inbox screenshots sh /home/kim',
    'runuser -u kim -- env HOME=/home/kim bash /srv/work-all/hook/install-notify-hook.sh'];
  let at = -1;
  for (const w of want) {
    const i = r.dry.indexOf(w);
    assert.ok(i > at, `${w} after the one before:\n${r.dry.join('\n')}`);
    at = i;
  }
  const dry = r.dry.join('\n');
  for (const bad of ['groupadd', '/srv/share', 'install-admin', 'install-usage', 'sshd', 'wa-audit', 'useradd', 'usermod', 'passwd', 'systemctl', 'restorecon']) {
    assert.ok(!dry.includes(bad), `${bad} is not part of the local profile:\n${dry}`);
  }
  assert.doesNotMatch(r.all, /systemd가 돌지 않습니다/, 'no systemd is the normal case here: no warning');
  assert.match(r.out, /내 PC 전용\(로컬\) 설정을 마쳤습니다\. 계정: kim/);
  assert.doesNotMatch(r.out, /work-all-Setup\.exe|install-audit/);
});

test('--local: --admin, --shared-login and --allow-password-login are refused, as are an unsafe or missing name and an account that does not exist', (t) => {
  const s = setup(t);
  const env = { FAKE_USERS: 'kim' };
  for (const args of [['--local', 'kim', '--admin', 'x'], ['--admin', 'x', '--local', 'kim'], ['--local', 'kim', '--shared-login', 'a@b.c'],
    ['--local', 'kim', '--allow-password-login'], ['--local', 'Kim'], ['--local', 'root'], ['--local', 'a;b'], ['--local'], ['--local', ''],
    ['--local', 'nobody2']]) {
    const r = s.run(args, env);
    assert.strictEqual(r.code, 2, `${args.join(' ')}: ${r.all}`);
    assert.match(r.err, /^!! /m, args.join(' '));
    assert.deepStrictEqual(r.dry, [], args.join(' '));
    assert.doesNotMatch(r.out, /\[1\/12\]/, args.join(' '));
  }
  assert.match(s.run(['--local', 'kim', '--admin', 'x'], env).err, /--admin과 함께 쓸 수 없습니다/);
  assert.match(s.run(['--local', 'nobody2'], env).err, /nobody2이 없습니다/);
  assert.match(s.run(['--help']).out, /--local <계정>/);
});

test('--local: --replace-tmux-conf and --force still apply', (t) => {
  const s = setup(t, { os: 'ID=fedora\nVERSION_ID=41\nPRETTY_NAME="Fedora Linux 41"\n' });
  const env = { FAKE_USERS: 'kim' };
  assert.strictEqual(s.run(['--local', 'kim'], env).code, 1, 'an unsupported OS stops without --force');
  const f = s.run(['--local', 'kim', '--force'], env);
  assert.strictEqual(f.code, 0, f.all);
  assert.ok(!f.dry.some((l) => /apt-get|dnf/.test(l)), f.out);
  fs.writeFileSync(s.p('etc', 'os-release'), 'ID=ubuntu\nVERSION_ID="24.04"\n');
  fs.writeFileSync(s.p('etc', 'tmux.conf'), 'my own\n');
  const keep = s.run(['--local', 'kim'], { ...env, FAKE_PKGS: UBUNTU_PKGS });
  assert.strictEqual(keep.code, 0, keep.all);
  assert.match(keep.err, /직접 만든 파일/);
  assert.ok(!keep.dry.some((l) => /\/etc\/tmux\.conf$/.test(l)), 'kept');
  const rep = s.run(['--local', 'kim', '--replace-tmux-conf'], { ...env, FAKE_PKGS: UBUNTU_PKGS });
  assert.ok(rep.dry.some((l) => /^cp -p \/etc\/tmux\.conf \/etc\/tmux\.conf\.bak-/.test(l)), rep.out);
});

test('--check --local <user>: only the local pieces; exit 1 until the hook of the account is in place', (t) => {
  const s = setup(t);
  const env = { FAKE_USERS: 'kim', FAKE_PKGS: UBUNTU_PKGS };
  const bare = s.run(['--check', '--local', 'kim'], env);
  assert.strictEqual(bare.code, 1, bare.all);
  assert.match(bare.out, /없음 {2}kim의 toast-log\.py/);
  assert.match(bare.out, /--local kim 로 채웁니다/);
  assert.doesNotMatch(bare.out, /그룹|\/srv\/share|wa-account|sudoers|wa-usage|timer|SSH|SELinux/);
  assert.deepStrictEqual(bare.dry, []);
  const bad = s.run(['--check', '--local', 'kim', '--admin', 'x'], env);
  assert.strictEqual(bad.code, 2);
});

test('Ubuntu 26.04 is supported: apt as on 24.04, no --force needed', (t) => {
  const s = setup(t, { os: 'ID=ubuntu\nVERSION_ID="26.04"\nPRETTY_NAME="Ubuntu 26.04.1 LTS"\n' });
  const r = s.run(['--admin', 'opsadm']);
  assert.strictEqual(r.code, 0, r.all);
  assert.doesNotMatch(r.err, /지원하지 않는 OS/);
  assert.ok(r.dry.includes('env NEEDRESTART_MODE=l DEBIAN_FRONTEND=noninteractive apt-get install -y tmux git curl python3 ca-certificates xz-utils'), r.dry.join('\n'));
});

test('Rocky 9: dnf, btop from EPEL, sshd as the service, SELinux labels restored', (t) => {
  const s = setup(t, { os: 'ID="rocky"\nID_LIKE="rhel centos fedora"\nVERSION_ID="9.5"\nPRETTY_NAME="Rocky Linux 9.5 (Blue Onyx)"\n' });
  const r = s.run(['--admin', 'opsadm', '--allow-password-login'], { FAKE_SSH_PW: 'no', FAKE_SSH_MATCH: 'no yes', FAKE_SELINUX: '0', FAKE_PKGS: 'git' });
  assert.strictEqual(r.code, 0, r.all);
  assert.ok(r.dry.includes('dnf install -y tmux curl python3 ca-certificates xz tar'), r.out);
  assert.ok(r.dry.indexOf('dnf install -y epel-release') < r.dry.indexOf('dnf install -y btop'));
  assert.ok(!r.dry.some((l) => /apt-get/.test(l)));
  assert.ok(r.dry.includes('systemctl try-reload-or-restart sshd'));
  assert.ok(r.dry.some((l) => l.startsWith('restorecon -R ') && l.includes('/usr/local/bin/work') && l.includes('/srv/work-all')), r.out);
  assert.ok(r.dry.includes('restorecon /srv/share'), 'the shared folder itself only');
  assert.match(r.out, /RHEL은 auditd가 기본으로 있습니다/);
});

test('RHEL 9 without EPEL: btop is skipped with a warning, the rest goes on', (t) => {
  const s = setup(t, { os: 'ID="rhel"\nVERSION_ID="9.4"\nPRETTY_NAME="Red Hat Enterprise Linux 9.4 (Plow)"\n' });
  s.fake('dnf', 'case "$*" in *epel*) echo "Error: Unable to find a match: epel-release" >&2; exit 1 ;; esac; exit 0');
  const r = s.run(['--admin', 'opsadm'], { FAKE_PKGS: 'tmux git curl python3 ca-certificates xz tar' }); // curl: curl-minimal's
  assert.ok(!r.dry.some((l) => /^dnf install -y .*\bcurl\b/.test(l)), 'curl provided: not asked for (it would conflict with curl-minimal)');
  assert.strictEqual(r.code, 0, r.all);
  assert.ok(r.dry.includes('dnf install -y epel-release'));
  assert.ok(r.dry.some((l) => l.startsWith('dnf install -y https://dl.fedoraproject.org/pub/epel/')));
  assert.ok(!r.dry.includes('dnf install -y btop'));
  assert.match(r.err, /EPEL을 켜지 못해 btop을 건너뜁니다/);
  assert.match(r.out, /경고 {2}\[2\/12\] 패키지/);
  assert.strictEqual(stepsOf(r.out).length, 12);
});

// Everything in place, as a second run of the same bundle leaves it.
function inPlace(s, script) {
  const b = path.dirname(script);
  for (const d of ['srv/share', 'srv/work-all/hook', 'srv/work-all/release', 'usr/local/bin']) fs.mkdirSync(s.p(d), { recursive: true });
  s.stat('srv/share', '3770', 'root', 'workshare');
  for (const d of ['srv/work-all', 'srv/work-all/hook', 'srv/work-all/agent', 'srv/work-all/release']) s.stat(d, '755', 'root', 'root');
  fs.copyFileSync(path.join(b, 'tmux.conf'), s.p('etc', 'tmux.conf'));
  fs.copyFileSync(path.join(b, 'work'), s.p('usr', 'local', 'bin', 'work'));
  fs.cpSync(path.join(b, 'agent'), s.p('srv', 'work-all', 'agent'), { recursive: true });
  for (const f of ['install-notify-hook.sh', 'toast-log.py', 'statusline.py', 'codex_fallback.py']) fs.copyFileSync(path.join(b, f), s.p('srv', 'work-all', 'hook', f));
  fs.copyFileSync(path.join(b, 'VERSION'), s.p('srv', 'work-all', 'VERSION'));
  return { FAKE_PKGS: UBUNTU_PKGS, FAKE_GROUPS: 'workshare wa-user wa-admin', FAKE_USERS: 'opsadm', FAKE_IDGROUPS: 'opsadm workshare wa-admin' };
}

test('a second run skips what is in place: only the two installers run again', (t) => {
  const s = setup(t);
  const script = s.bundle();
  const env = inPlace(s, script);
  const r = s.run(['--admin', 'opsadm'], env, script);
  assert.strictEqual(r.code, 0, r.all);
  const b = path.dirname(script);
  assert.deepStrictEqual(r.dry, ['bash <bundle>/install-admin.sh opsadm', 'bash <bundle>/install-usage.sh']);
  for (const what of ['tmux git curl', 'btop', '그룹 workshare', '/srv/share', '/etc/tmux.conf', '/usr/local/bin/work', '/srv/work-all/agent',
    '/srv/work-all/hook/toast-log.py', '/srv/work-all/VERSION', 'opsadm (wa-admin, workshare)', 'SSH 비밀번호 로그인이 모든 계정에 켜져 있음']) {
    assert.ok(r.out.split('\n').some((l) => l.startsWith('-- 있어서 건너뜀: ') && l.includes(what)), `${what}:\n${r.out}`);
  }
  assert.doesNotMatch(r.err, /^!! /m, 'no warnings');
});

test('a second run keeps the shared logins and left-out accounts of wa-usage.service unless --shared-login is given', (t) => {
  const s = setup(t);
  const script = s.bundle();
  const env = inPlace(s, script);
  fs.mkdirSync(s.p('etc', 'systemd', 'system'), { recursive: true });
  fs.writeFileSync(s.p('etc', 'systemd', 'system', 'wa-usage.service'),
    '[Service]\nExecStart=/usr/local/sbin/wa-usage --exclude gitlab-runner --exclude svc1 --shared-login a@x.example --shared-login b@x.example\n');
  const b = path.dirname(script);
  const keep = s.run(['--admin', 'opsadm'], env, script);
  assert.ok(keep.dry.includes(`env WA_USAGE_SHARED=a@x.example b@x.example WA_USAGE_EXCLUDE=gitlab-runner svc1 bash <bundle>/install-usage.sh`), keep.out);
  const repl = s.run(['--admin', 'opsadm', '--shared-login', 'c@x.example'], env, script);
  assert.ok(repl.dry.includes(`env WA_USAGE_SHARED=c@x.example WA_USAGE_EXCLUDE=gitlab-runner svc1 bash <bundle>/install-usage.sh`), repl.out);
});

test('an agent.site in /etc/work-all goes over the generic template; a changed template is replaced as a whole', (t) => {
  const s = setup(t);
  const script = s.bundle();
  const env = inPlace(s, script);
  fs.mkdirSync(s.p('etc', 'work-all', 'agent.site', 'template', 'claude'), { recursive: true });
  fs.writeFileSync(s.p('etc', 'work-all', 'agent.site', 'template', 'claude', 'CLAUDE.md'), '# site rules\n');
  const r = s.run(['--admin', 'opsadm'], env, script);
  assert.strictEqual(r.code, 0, r.all);
  assert.match(r.out, /사이트 설정을 덮었습니다/);
  // Through a temp folder root makes next to it (mktemp), never a fixed name another account could prepare.
  const i = r.dry.indexOf('mktemp -d /srv/work-all/.wa-tmp.XXXXXX');
  assert.ok(i >= 0, r.out);
  assert.match(r.dry[i + 1], /^cp -RP \S+\/\. \/srv\/work-all\/\.wa-tmp\/$/);
  assert.deepStrictEqual(r.dry.slice(i + 2, i + 5), ['chmod 0755 /srv/work-all/.wa-tmp', 'rm -rf /srv/work-all/agent', 'mv -T /srv/work-all/.wa-tmp /srv/work-all/agent']);
});

test('a tmux.conf without the marker is kept; --replace-tmux-conf backs it up first; a marked one is replaced', (t) => {
  const s = setup(t);
  const script = s.bundle();
  const env = inPlace(s, script);
  const b = path.dirname(script);
  fs.writeFileSync(s.p('etc', 'tmux.conf'), 'set -g mouse off\n');
  const kept = s.run(['--admin', 'opsadm'], env, script);
  assert.strictEqual(kept.code, 0, kept.all);
  assert.ok(!kept.dry.some((l) => l.includes('/etc/tmux.conf')), kept.out);
  assert.match(kept.err, /\/etc\/tmux\.conf에 '# managed by work-all' 줄이 없어\(직접 만든 파일\) 그대로 둡니다/);
  assert.match(kept.out, /경고 {2}\[5\/12\] tmux 설정과 work/);
  const repl = s.run(['--admin', 'opsadm', '--replace-tmux-conf'], env, script);
  const bak = repl.dry.findIndex((l) => /^cp -p \/etc\/tmux\.conf \/etc\/tmux\.conf\.bak-\d{14}$/.test(l));
  assert.ok(bak >= 0, repl.out);
  assert.strictEqual(repl.dry[bak + 1], `install -o root -g root -m 0644 <bundle>/tmux.conf /etc/tmux.conf`);
  assert.ok(!repl.dry.some((l) => l.includes('/usr/local/bin/work')), 'work is the bundle\'s already');
  fs.writeFileSync(s.p('etc', 'tmux.conf'), `# old\n${MARKER}\nset -g mouse off\n`);
  const marked = s.run(['--admin', 'opsadm'], env, script);
  assert.ok(marked.dry.includes(`install -o root -g root -m 0644 <bundle>/tmux.conf /etc/tmux.conf`), marked.out);
  assert.ok(!marked.dry.some((l) => l.startsWith('cp -p')), 'no backup of a file work-all made');
});

test('/srv/work-all owned by a person is left to them: no chown, nothing written into it as root', (t) => {
  const s = setup(t);
  const script = s.bundle();
  const env = inPlace(s, script);
  fs.writeFileSync(path.join(s.dir, 'stat-map'), fs.readFileSync(path.join(s.dir, 'stat-map'), 'utf8').split('\n')
    .filter((l) => !/srv\/work-all(\/\w+)? 755 root root$/.test(l)).join('\n') + '\n');
  s.stat('srv/work-all', '755', 'alice', 'alice');
  fs.rmSync(s.p('srv', 'work-all', 'release'), { recursive: true });
  fs.writeFileSync(s.p('srv', 'work-all', 'hook', 'toast-log.py'), '# older\n');
  fs.writeFileSync(s.p('srv', 'work-all', 'VERSION'), 'layout=1\nrelease=0.1\n');
  const r = s.run(['--admin', 'opsadm'], env, script);
  assert.strictEqual(r.code, 0, r.all);
  assert.match(r.err, /\/srv\/work-all는 alice 계정 것이라 건드리지 않습니다/);
  assert.match(r.out, /경고 {2}\[6\/12\] agent·훅/);
  assert.ok(!r.dry.some((l) => l.includes('/srv/work-all')), r.out);
});

test('a symlink or a folder of another account inside a root-owned /srv/work-all stops the run before writing there', (t) => {
  for (const [what, make] of [
    ['hook', (s) => { fs.rmSync(s.p('srv', 'work-all', 'hook'), { recursive: true }); fs.symlinkSync(s.p('etc'), s.p('srv', 'work-all', 'hook')); }],
    ['VERSION', (s) => { fs.rmSync(s.p('srv', 'work-all', 'VERSION')); fs.symlinkSync(s.p('etc', 'os-release'), s.p('srv', 'work-all', 'VERSION')); }],
    ['toast-log.py', (s) => { fs.rmSync(s.p('srv', 'work-all', 'hook', 'toast-log.py')); fs.symlinkSync(s.p('etc', 'x'), s.p('srv', 'work-all', 'hook', 'toast-log.py')); }],
    ['agent', (s) => { fs.appendFileSync(path.join(s.dir, 'stat-map'), ''); fs.writeFileSync(path.join(s.dir, 'stat-map'),
      fs.readFileSync(path.join(s.dir, 'stat-map'), 'utf8').replace(`${s.p('srv', 'work-all', 'agent')} 755 root root`, `${s.p('srv', 'work-all', 'agent')} 755 mallory mallory`)); }],
  ]) {
    const s = setup(t);
    const script = s.bundle();
    const env = inPlace(s, script);
    make(s);
    const r = s.run(['--admin', 'opsadm'], env, script);
    assert.strictEqual(r.code, 1, `${what}: ${r.all}`);
    assert.match(r.err, /\[4\/12\] 폴더 단계에서 멈췄습니다/, what);
    assert.match(r.err, /심볼릭 링크라 root로 쓰지 않습니다|주인이 mallory라 root로 쓰지 않습니다/, what);
    assert.ok(!r.dry.some((l) => l.includes('/srv/work-all/')), `${what}: nothing written`);
  }
});

test('an older bundle than the installed one is refused unless --force', (t) => {
  const s = setup(t);
  const script = s.bundle(); // release 9.9.9
  const env = inPlace(s, script);
  fs.writeFileSync(s.p('srv', 'work-all', 'VERSION'), 'layout=1\nrelease=9.10.0\n');
  const r = s.run(['--admin', 'opsadm'], env, script);
  assert.strictEqual(r.code, 1, r.all);
  assert.match(r.err, /\[1\/12\] 점검 단계에서 멈췄습니다[\s\S]*묶음 9\.10\.0이 설치되어 있는데 이 묶음은 더 오래된 9\.9\.9입니다[\s\S]*--force/);
  assert.deepStrictEqual(r.dry, [], 'nothing done, the tools included');
  const f = s.run(['--admin', 'opsadm', '--force'], env, script);
  assert.strictEqual(f.code, 0, f.all);
  assert.match(f.err, /오래된 묶음 9\.9\.9을 --force로 설치합니다/);
  assert.ok(f.dry.includes('mv -fT /srv/work-all/.wa-tmp /srv/work-all/VERSION'), f.out);
  fs.writeFileSync(s.p('srv', 'work-all', 'VERSION'), 'layout=1\nrelease=9.8.1\n');
  assert.strictEqual(s.run(['--admin', 'opsadm'], env, script).code, 0, 'a newer bundle goes on');
});

test('the bundle runs from a root-only copy; files of another account in it stop the run', (t) => {
  const s = setup(t);
  const script = s.bundle();
  const b = path.dirname(script);
  const r = s.run(['--admin', 'opsadm'], {}, script);
  assert.strictEqual(r.code, 0, r.all);
  assert.ok(r.copy && r.copy !== b && path.basename(r.copy).startsWith('work-all-bundle.'), r.out);
  assert.ok(r.dry.includes('bash <bundle>/install-admin.sh opsadm'), r.out);
  assert.ok(!fs.existsSync(r.copy), 'the copy is removed at the end');
  assert.match(r.out, new RegExp(`sudo bash ${b.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}/install-audit\\.sh`), 'messages name the folder the person ran');

  s.stat(path.relative(s.root, path.join(b, 'wa-account')), '755', 'mallory', 'mallory');
  const bad = s.run(['--admin', 'opsadm'], {}, script);
  assert.strictEqual(bad.code, 1);
  assert.match(bad.err, /\[1\/12\] 점검 단계에서 멈췄습니다[\s\S]*wa-account 주인이 mallory입니다/);
  assert.deepStrictEqual(bad.dry, []);
  fs.writeFileSync(path.join(s.dir, 'stat-map'), '');
  fs.symlinkSync('/etc/passwd', path.join(b, 'agent', 'template', 'evil'));
  const link = s.run(['--admin', 'opsadm'], {}, script);
  assert.strictEqual(link.code, 1);
  assert.match(link.err, /번들 안에 심볼릭 링크가 있어 실행하지 않습니다/);
});

test('an existing --admin must be a person: a service account (low uid or nologin) is refused', (t) => {
  const s = setup(t);
  for (const line of ['svc:x:998:998::/var/lib/svc:/usr/sbin/nologin', 'web:x:1600:1600::/home/web:/bin/false', 'big:x:65534:65534::/:/bin/bash']) {
    const name = line.split(':')[0];
    const r = s.run(['--admin', name], { FAKE_PASSWD_LINES: line });
    assert.strictEqual(r.code, 1, name);
    assert.match(r.err, /\[1\/12\] 점검 단계에서 멈췄습니다[\s\S]*사람이 로그인하는 계정이 아닙니다/, name);
    assert.deepStrictEqual(r.dry, [], name);
  }
});

test('a symlinked log file is not followed: the log goes to a temp file', (t) => {
  const s = setup(t);
  fs.mkdirSync(s.p('var', 'log'), { recursive: true });
  const target = path.join(s.dir, 'victim');
  fs.writeFileSync(target, 'keep\n');
  fs.symlinkSync(target, s.p('var', 'log', 'work-all-bootstrap.log'));
  const r = s.run(['--admin', 'opsadm']);
  assert.strictEqual(r.code, 0, r.all);
  assert.match(r.err, /work-all-bootstrap\.log가 심볼릭 링크이거나 일반 파일이 아니라 쓰지 않습니다/);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'keep\n');
  fs.rmSync(s.p('var', 'log', 'work-all-bootstrap.log'));
  const ok = s.run(['--admin', 'opsadm']);
  const log = s.p('var', 'log', 'work-all-bootstrap.log');
  assert.ok(ok.out.includes(`기록: ${log}`), ok.out);
  assert.strictEqual(fs.statSync(log).mode & 0o777, 0o600);
});

test('--allow-password-login: a Match block for wa-user and wa-admin only, checked for the admin and the global setting', (t) => {
  const s = setup(t);
  const r = s.run(['--admin', 'opsadm', '--allow-password-login'], { FAKE_SSH_PW: 'no', FAKE_SSH_MATCH: 'no yes' });
  assert.strictEqual(r.code, 0, r.all);
  assert.ok(r.dry.includes('write /etc/ssh/sshd_config.d/01-work-all.conf (0644)'));
  assert.deepStrictEqual(fs.readFileSync(s.sshLog, 'utf8').trim().split('\n'), ['user=opsadm,host=localhost,addr=127.0.0.1', 'user=opsadm,host=localhost,addr=127.0.0.1']);
  assert.match(r.out, /work-all 계정\(wa-user, wa-admin 그룹\)에만 켰습니다/);
  assert.match(r.out, /work-all 계정\(wa-user, wa-admin 그룹\)에만 켜집니다/);
  const text = fs.readFileSync(path.join(serverDir, 'bootstrap.sh'), 'utf8');
  const block = /write_file "\$DROP" 0644 "([\s\S]*?)"\n/.exec(text)[1];
  assert.deepStrictEqual(block.split('\n').filter((l) => !l.startsWith('#')),
    ['Match Group wa-user,wa-admin', '\tPasswordAuthentication yes', '\tKbdInteractiveAuthentication yes', 'Match all', '']);

  fs.rmSync(s.sshLog);
  const off = s.run(['--admin', 'opsadm', '--allow-password-login'], { FAKE_SSH_PW: 'no', FAKE_SSH_MATCH: 'no no' });
  assert.strictEqual(off.code, 1);
  assert.match(off.err, /\[10\/12\] SSH 비밀번호 로그인 단계에서 멈췄습니다[\s\S]*opsadm\(wa-admin\)의 비밀번호 로그인이 켜지지 않았습니다[\s\S]*다시 지웠습니다/);
  assert.ok(off.dry.includes('rm -f /etc/ssh/sshd_config.d/01-work-all.conf'), off.out);
  assert.ok(!off.dry.some((l) => l.startsWith('systemctl')), 'not reloaded');

  fs.rmSync(s.sshLog);
  const on = s.run(['--admin', 'opsadm'], { FAKE_SSH_PW: 'no', FAKE_SSH_MATCH: 'yes' });
  assert.match(on.out, /-- 있어서 건너뜀: SSH 비밀번호 로그인이 work-all 계정에 켜져 있음/);
});

test('a failure names the step, the command, its exit code and output, a hint, and how to resume', (t) => {
  const s = setup(t);
  s.fake('apt-get', 'echo "Reading package lists..."; echo "E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 4321 (unattended-upgr)" >&2; exit 100');
  const r = s.run(['--admin', 'opsadm', '--shared-login', 'team@work.example']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /^!! \[2\/12\] 패키지 단계에서 멈췄습니다\.$/m);
  assert.match(r.err, /^!! 실패한 명령: env NEEDRESTART_MODE=l DEBIAN_FRONTEND=noninteractive apt-get update \(종료 코드 100\)$/m);
  assert.match(r.err, /^ {3}\| E: Could not get lock \/var\/lib\/dpkg\/lock-frontend/m);
  assert.match(r.err, /^!! 원인과 해결: 다른 프로그램.*패키지 관리자를 쓰는 중입니다/m);
  assert.match(r.err, /다시 실행하세요\. 끝난 단계는 건너뛰고 이어서 합니다/);
  assert.match(r.err, new RegExp(`^ {3}sudo bash ${bootstrap.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} --admin opsadm --shared-login team@work\\.example$`, 'm'));
  assert.match(r.err, /^!! 전체 기록: \S+/m);
  assert.doesNotMatch(r.out, /\[3\/12\]/, 'stopped there');
  const log = /^!! 전체 기록: (\S+)$/m.exec(r.err)[1];
  assert.match(fs.readFileSync(log, 'utf8'), /Could not get lock/);
});

test('known failures get their own hint: dpkg interrupted, no network, installers, passwd, sshd -t, not root', (t) => {
  const s = setup(t);
  s.fake('apt-get', 'echo "E: dpkg was interrupted, you must manually run \'dpkg --configure -a\' to correct the problem." >&2; exit 100');
  assert.match(s.run(['--admin', 'opsadm']).err, /sudo dpkg --configure -a 를 실행하세요/);
  s.fake('apt-get', 'echo "Err:1 http://archive.ubuntu.com/ubuntu noble InRelease" >&2; echo "  Temporary failure resolving \'archive.ubuntu.com\'" >&2; exit 100');
  assert.match(s.run(['--admin', 'opsadm']).err, /패키지 저장소에 닿지 못했습니다.*proxy=/s);
  fs.rmSync(path.join(s.dir, 'fakes', 'apt-get'));
  const env = { FAKE_PKGS: UBUNTU_PKGS, FAKE_GROUPS: 'workshare wa-user wa-admin' };

  s.fake('bash', 'case "$1" in *install-admin.sh) echo "visudo: syntax error" >&2; exit 1 ;; esac; exit 0');
  const adm = s.run(['--admin', 'opsadm'], env);
  assert.match(adm.err, /\[8\/12\] 계정 관리 단계에서 멈췄습니다/);
  assert.match(adm.err, /실패한 명령: bash \S+install-admin\.sh opsadm \(종료 코드 1\)/);
  assert.match(adm.err, /install-admin\.sh\(계정 관리 도구/);
  s.fake('bash', 'case "$1" in *install-usage.sh) echo "/usr/bin/python3 is required" >&2; exit 1 ;; esac; exit 0');
  assert.match(s.run(['--admin', 'opsadm'], env).err, /\[9\/12\] 사용량 수집 단계에서 멈췄습니다[\s\S]*install-usage\.sh\(사용량 수집/);
  fs.rmSync(path.join(s.dir, 'fakes', 'bash'));

  s.fake('passwd', 'exit 10');
  const pw = s.run(['--admin', 'opsadm'], env);
  assert.match(pw.err, /\[7\/12\] 관리자 계정 단계에서 멈췄습니다[\s\S]*실패한 명령: passwd opsadm \(종료 코드 10\)[\s\S]*비밀번호만 다시 묻습니다/);
  fs.rmSync(path.join(s.dir, 'fakes', 'passwd'));
  // The rerun: the account exists, its password is still to be set.
  fs.mkdirSync(s.p('var', 'lib', 'work-all', 'bootstrap', 'passwd-pending'), { recursive: true });
  fs.writeFileSync(s.p('var', 'lib', 'work-all', 'bootstrap', 'passwd-pending', 'opsadm'), '');
  const again = s.run(['--admin', 'opsadm'], { ...env, FAKE_USERS: 'opsadm', FAKE_IDGROUPS: 'opsadm wa-admin workshare' });
  assert.strictEqual(again.code, 0, again.all);
  assert.ok(again.dry.includes('passwd opsadm') && !again.dry.some((l) => l.startsWith('useradd')), again.out);

  s.fake('sshd', 'echo "/etc/ssh/sshd_config.d/01-work-all.conf line 3: Bad configuration option: KbdInteractiveAuthentication" >&2; exit 255');
  const ssh = s.run(['--admin', 'opsadm', '--allow-password-login'], { ...env, FAKE_SSH_PW: 'no', FAKE_SSH_MATCH: 'no' });
  assert.strictEqual(ssh.code, 1);
  assert.ok(ssh.dry.indexOf('rm -f /etc/ssh/sshd_config.d/01-work-all.conf') > ssh.dry.indexOf('sshd -t'), ssh.out);
  assert.ok(!ssh.dry.some((l) => l.startsWith('systemctl')), 'not reloaded');
  assert.match(ssh.err, /\[10\/12\] SSH 비밀번호 로그인 단계에서 멈췄습니다[\s\S]*실패한 명령: sshd -t \(종료 코드 255\)[\s\S]*Bad configuration option[\s\S]*다시 지웠습니다/);

  const user = s.run(['--admin', 'opsadm'], { WA_BOOTSTRAP_EUID: '1000' });
  assert.strictEqual(user.code, 1);
  assert.match(user.err, /\[1\/12\] 점검 단계에서 멈췄습니다[\s\S]*root 권한이 필요합니다[\s\S]*sudo bash /);
  assert.deepStrictEqual(user.dry, []);
});

test('password login off: a warning without --allow-password-login, nothing written', (t) => {
  const s = setup(t);
  const r = s.run(['--admin', 'opsadm'], { FAKE_SSH_PW: 'no' });
  assert.strictEqual(r.code, 0, r.all);
  assert.match(r.err, /SSH 비밀번호 로그인이 꺼져 있습니다.*처음 비밀번호.*--allow-password-login/);
  assert.ok(!r.dry.some((l) => l.includes('sshd_config.d') || l.startsWith('systemctl')));
  fs.writeFileSync(s.p('etc', 'ssh', 'sshd_config'), 'PermitRootLogin no\n');
  const noInc = s.run(['--admin', 'opsadm', '--allow-password-login'], { FAKE_SSH_PW: 'no' });
  assert.match(noInc.err, /Include 줄이 없어 켜지 못했습니다/);
  assert.ok(!noInc.dry.some((l) => l.includes('sshd_config.d')));
});

test('without systemd the timers are left out with warnings', (t) => {
  const s = setup(t, { systemd: false });
  const r = s.run(['--admin', 'opsadm', '--allow-password-login'], { FAKE_SSH_PW: 'no', FAKE_SSH_MATCH: 'no yes' });
  assert.strictEqual(r.code, 0, r.all);
  assert.match(r.err, /systemd가 돌지 않습니다/);
  assert.match(r.out, /경고 {2}\[8\/12\] 계정 관리/);
  assert.match(r.out, /경고 {2}\[9\/12\] 사용량 수집/);
  assert.ok(!r.dry.some((l) => l.startsWith('systemctl')));
});

test('--check: exit 1 on a bare server, 0 with everything in place; it changes nothing', (t) => {
  const s = setup(t);
  const bare = s.run(['--check']);
  assert.strictEqual(bare.code, 1, bare.all);
  assert.deepStrictEqual(bare.dry, []);
  for (const l of ['없음  /etc/tmux.conf', '없음  그룹 workshare', '없음  /srv/share', '없음  agent', '없음  VERSION', '없음  wa-account', '없음  wa-usage.timer']) {
    assert.ok(bare.out.includes(l), `${l}:\n${bare.out}`);
  }
  assert.match(bare.out, /^있음 {2}OS: ubuntu 24\.04/m);
  assert.match(bare.out, /빠진 것 \d+개/);

  const script = s.bundle();
  const env = inPlace(s, script);
  for (const f of ['usr/bin/python3', 'usr/local/sbin/wa-account', 'usr/local/sbin/wa-usage']) {
    fs.mkdirSync(path.dirname(s.p(f)), { recursive: true });
    fs.writeFileSync(s.p(f), '', { mode: 0o755 });
  }
  fs.mkdirSync(s.p('etc', 'sudoers.d'), { recursive: true });
  fs.writeFileSync(s.p('etc', 'sudoers.d', 'wa-account'), '');
  const full = s.run(['--check'], { ...env, FAKE_ENABLED: 'wa-usage.timer wa-account-sweep.timer' }, script);
  assert.strictEqual(full.code, 0, full.all);
  assert.doesNotMatch(full.out, /^없음/m);
  assert.match(full.out, /^있음 {2}VERSION: layout=1 release=9\.9\.9/m);
  assert.match(full.out, /^있음 {2}SSH 비밀번호 로그인: 켜져 있음$/m);
  assert.match(full.out, /필요한 것이 모두 있습니다/);

  fs.writeFileSync(s.p('etc', 'tmux.conf'), 'set -g mouse off\n');
  const own = s.run(['--check'], { ...env, FAKE_ENABLED: 'wa-usage.timer wa-account-sweep.timer', FAKE_SSH_PW: 'no' }, script);
  assert.strictEqual(own.code, 0, 'warnings are not missing items');
  assert.match(own.out, /^경고 {2}\/etc\/tmux\.conf: work-all 표시 줄이 없는/m);
  assert.match(own.out, /^경고 {2}SSH 비밀번호 로그인: 꺼져 있음/m);
});

// --- tools/server-bundle.sh ---
test('server-bundle.sh: exactly the expected files under work-all-server/, modes fixed, VERSION, no agent.site; reproducible', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bundle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tool = path.join(__dirname, '..', 'tools', 'server-bundle.sh');
  const build = (out) => spawnSync('bash', [tool, '1.2.3', out], { encoding: 'utf8', env: { ...process.env, SOURCE_DATE_EPOCH: '1800000000' } });
  const a = build(path.join(dir, 'a'));
  assert.strictEqual(a.status, 0, a.stderr);
  assert.match(a.stdout, /^[0-9a-f]{64} {2}work-all-server\.tar\.gz$/m);
  const b = build(path.join(dir, 'b'));
  assert.strictEqual(a.stdout, b.stdout, 'same input, same tarball');
  assert.notStrictEqual(spawnSync('bash', [tool, 'bad version'], { encoding: 'utf8' }).status, 0);

  const tarball = path.join(dir, 'a', 'work-all-server.tar.gz');
  const list = spawnSync('tar', ['tzvf', tarball], { encoding: 'utf8' }).stdout.trim().split('\n').map((l) => {
    const f = l.split(/\s+/);
    return { mode: f[0], owner: f[1], name: f[f.length - 1] };
  });
  const files = list.filter((e) => !e.mode.startsWith('d')).map((e) => e.name).sort();
  const agent = spawnSync('git', ['ls-files', 'agent'], { cwd: serverDir, encoding: 'utf8' }).stdout.trim().split('\n').map((f) => `work-all-server/${f}`);
  const scripts = ['bootstrap.sh', 'work', 'install-admin.sh', 'install-usage.sh', 'install-audit.sh', 'install-notify-hook.sh',
    'install-gate.sh', 'install-company-model.sh', 'install-shared-login.sh', 'wa-account', 'wa-gate', 'wa-usage', 'wa-audit',
    'wa-company-model', 'wa-shared-login'];
  const data = ['tmux.conf', 'toast-log.py', 'statusline.py', 'codex_fallback.py', 'work-all-company-model.service', 'work-all-company-model.socket',
    'wa-shared-login.service', 'wa-shared-login.timer', 'VERSION'];
  assert.deepStrictEqual(files, [...scripts, ...data].map((f) => `work-all-server/${f}`).concat(agent).sort());
  assert.ok(!list.some((e) => e.name.includes('agent.site')));
  for (const e of list) {
    assert.ok(e.name === 'work-all-server/' || e.name.startsWith('work-all-server/'), e.name);
    assert.strictEqual(e.owner, '0/0', e.name);
    const want = e.mode.startsWith('d') || scripts.some((s) => e.name === `work-all-server/${s}`) ? /^.rwxr-xr-x$/ : /^-rw-r--r--$/;
    assert.match(e.mode, want, e.name);
  }
  const x = path.join(dir, 'x');
  fs.mkdirSync(x);
  assert.strictEqual(spawnSync('tar', ['xzf', tarball, '-C', x]).status, 0);
  assert.strictEqual(fs.readFileSync(path.join(x, 'work-all-server', 'VERSION'), 'utf8'), 'layout=1\nrelease=1.2.3\n');
  const help = spawnSync('bash', [path.join(x, 'work-all-server', 'bootstrap.sh'), '--help'], { encoding: 'utf8' });
  assert.strictEqual(help.status, 0, help.stderr);
});

// --- tools/server-bundle.sh --list / --dir (the app carries the same tree, tools/stage.sh) ---
test('server-bundle.sh --list and --dir: the same tree as the tarball, for the app to carry; stage.sh uses it', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bundle-dir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tool = path.join(__dirname, '..', 'tools', 'server-bundle.sh');
  const env = { ...process.env, SOURCE_DATE_EPOCH: '1800000000' };
  const ls = spawnSync('bash', [tool, '--list'], { encoding: 'utf8', env });
  assert.strictEqual(ls.status, 0, ls.stderr);
  const listed = ls.stdout.trim().split('\n');
  for (const f of ['bootstrap.sh', 'tmux.conf', 'VERSION', 'work']) assert.ok(listed.includes(f), f);
  assert.ok(listed.some((f) => f.startsWith('agent/')), 'agent/');
  assert.ok(!listed.some((f) => f.includes('agent.site')), 'agent.site never ships');

  const out = path.join(dir, 'server');
  const r = spawnSync('bash', [tool, '--dir', out, '20261205010203'], { encoding: 'utf8', env });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(path.join(out, 'VERSION'), 'utf8'), 'layout=1\nrelease=20261205010203\n');
  assert.strictEqual(fs.statSync(path.join(out, 'bootstrap.sh')).mode & 0o777, 0o755);
  assert.strictEqual(fs.statSync(path.join(out, 'tmux.conf')).mode & 0o777, 0o644);
  const walk = (d, p = '') => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name), `${p}${e.name}/`) : [`${p}${e.name}`]));
  assert.deepStrictEqual(walk(out).sort(), [...listed].sort());

  // the tarball holds the same files
  assert.strictEqual(spawnSync('bash', [tool, '1.2.3', path.join(dir, 'a')], { encoding: 'utf8', env }).status, 0);
  const tarred = spawnSync('tar', ['tzf', path.join(dir, 'a', 'work-all-server.tar.gz')], { encoding: 'utf8' }).stdout
    .trim().split('\n').filter((n) => !n.endsWith('/')).map((n) => n.replace(/^work-all-server\//, ''));
  assert.deepStrictEqual(tarred.sort(), [...listed].sort());

  const stage = fs.readFileSync(path.join(__dirname, '..', 'tools', 'stage.sh'), 'utf8');
  assert.match(stage, /tools\/server-bundle\.sh --dir "\$STAGE\/server" "\$BUILD"/);
});
