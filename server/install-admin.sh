#!/usr/bin/env bash
# Run once by an admin, and again after wa-account changes:  sudo bash server/install-admin.sh [account...]
# Installs wa-account root-owned in /usr/local/sbin, makes group wa-admin with the given accounts (default:
# the one running sudo) and lets that group run wa-account, and only it, without a password. The members
# get work-all's 설정 > 계정 관리 after their next login (a new group needs a new session).
# Also makes /var/lib/wa-account/pending (the 24 h records of new and reset accounts), .../requests (account
# requests from internal builds, through install-gate.sh's wa-gate) and the root timer
# wa-account-sweep.timer, which runs `wa-account sweep` hourly (Persistent: a missed run comes after boot);
# without a running systemd (a container) the timer is left out with a warning.
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
[ $# -gt 0 ] || set -- "${SUDO_USER:?name the admin accounts}"

install -o root -g root -m 0755 "$here/wa-account" /usr/local/sbin/wa-account
groupadd -f wa-admin
groupadd -f wa-user   # marks the accounts wa-account made: the only ones it re-passwords or deletes
for u in "$@"; do usermod -aG wa-admin "$u"; done

tmp=$(mktemp)
old=$(mktemp)
trap 'rm -f "$tmp" "$old"' EXIT
echo '%wa-admin ALL=(root) NOPASSWD: /usr/local/sbin/wa-account' > "$tmp"
visudo -cf "$tmp" >/dev/null
# The whole sudo configuration is checked before and after adding ours. When it already fails before
# (another file's mode or syntax, e.g. a cloud image's own sudoers.d file), that is not ours to fix: warn,
# check our file alone and go on. When it passed before and fails after, ours is taken back out.
before_ok=1
visudo -c >/dev/null 2>&1 || before_ok=0
had_old=0
if [ -f /etc/sudoers.d/wa-account ] && [ ! -L /etc/sudoers.d/wa-account ]; then cp -p /etc/sudoers.d/wa-account "$old"; had_old=1; fi
install -o root -g root -m 0440 "$tmp" /etc/sudoers.d/wa-account
if [ "$before_ok" = 1 ]; then
  if ! visudo -c >/dev/null; then
    if [ "$had_old" = 1 ]; then install -o root -g root -m 0440 "$old" /etc/sudoers.d/wa-account; else rm -f /etc/sudoers.d/wa-account; fi
    echo "!! /etc/sudoers.d/wa-account를 넣은 뒤 sudo 설정 검사(visudo -c)가 실패해서 되돌렸습니다." >&2
    exit 1
  fi
else
  echo "!! 이 설치 전부터 sudo 설정 전체 검사(visudo -c)가 실패합니다. 다른 파일의 문제라 그대로 두고, /etc/sudoers.d/wa-account만 검사했습니다:" >&2
  visudo -c 2>&1 | grep -v 'parsed OK$' | sed 's/^/   /' >&2 || true
  visudo -cf /etc/sudoers.d/wa-account >/dev/null
fi

install -d -o root -g root -m 0700 /var/lib/wa-account /var/lib/wa-account/pending /var/lib/wa-account/requests
echo "installed /usr/local/sbin/wa-account; wa-admin: $(getent group wa-admin | cut -d: -f4)"
# Without a running systemd (a container) there is no timer: the rest works, the 24 h lock waits for one.
if [ ! -d /run/systemd/system ]; then
  echo "!! systemd가 돌지 않아(컨테이너 등) sweep 타이머는 건너뜁니다. 24시간 잠금이 필요하면 cron에 넣으세요: 0 * * * * root /usr/local/sbin/wa-account sweep" >&2
  exit 0
fi
cat > /etc/systemd/system/wa-account-sweep.service <<'UNIT'
[Unit]
Description=wa-account: lock personal accounts still on the default password after 24 h

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/wa-account sweep
UNIT
cat > /etc/systemd/system/wa-account-sweep.timer <<'UNIT'
[Unit]
Description=wa-account sweep, hourly

[Timer]
OnCalendar=hourly
Persistent=true

[Install]
WantedBy=timers.target
UNIT
chmod 0644 /etc/systemd/system/wa-account-sweep.service /etc/systemd/system/wa-account-sweep.timer
systemctl daemon-reload
systemctl enable --now wa-account-sweep.timer

echo "sweep: $(systemctl is-active wa-account-sweep.timer) (systemctl list-timers wa-account-sweep.timer)"
