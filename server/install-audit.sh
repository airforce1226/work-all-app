#!/usr/bin/env bash
# Run once by an admin, and again after wa-audit changes:  sudo bash server/install-audit.sh <account>...
# Records who logged in to the chosen accounts from which address and every command they ran, for
# work-all's 도구 > 접속·명령 기록 (wa-admin members only). Accounts: the arguments, else WA_AUDIT_USERS
# (space separated); there is no default (account names are the site's, not the repository's). Each must
# exist with a uid of 1000 or more. E.g.
#   sudo bash server/install-audit.sh <account>
#   sudo WA_AUDIT_USERS="<account> <account2>" WA_AUDIT_RETENTION_DAYS=365 bash server/install-audit.sh
# Options of the collector: WA_AUDIT_MIN_FREE_MB (default 10240: nothing is written with less free space on
# /var/lib/wa-audit), WA_AUDIT_MAX_TOTAL_MB (default 0: no cap of all day files together).
# auditd must be installed first. This script does not install it: installing auditd upgrades libaudit1, and
# needrestart's apt hook would then restart sshd, cron, journald and other services on a production host.
# Install it with needrestart in list mode (it only lists, restarts nothing):
#   sudo NEEDRESTART_MODE=l apt-get install auditd
# Steps, in this order:
# - /etc/audit/rules.d/wa-audit.rules: execve and execveat (64 and 32 bit) of processes whose login uid
#   (auid) is one of the accounts, key wa-audit; and -b 16384 --backlog_wait_time 0: when auditd stalls, the
#   kernel drops records (counted in auditctl -s "lost") rather than making logins, sudo and cron wait.
#   Checked first in augenrules' order (-f 2 after ours stops everything: with --backlog_wait_time 0 a lost
#   record would panic the kernel), loaded with augenrules --load and verified with auditctl -s; refused or
#   wrong, the previous rules file is put back and nothing else is changed. Processes without a login uid
#   (the containers, dockerd, system services) are not recorded, but with any syscall rule every task still
#   passes the audit hook on each syscall (README: 비용).
# - /etc/audit/auditd.conf (the original is kept once as auditd.conf.wa-audit.orig): max_log_file = 50 (MB),
#   num_logs = 10, max_log_file_action = ROTATE (500 MB of raw log for wa-audit to read every minute), and
#   log_group = root, so only root reads the raw log (not the adm group). The rest stays as shipped: when
#   the disk runs low auditd stops writing (SUSPEND) rather than halting the host. auditd is told to reload.
# - wa-audit root-owned in /usr/local/sbin and the root timer wa-audit.timer (every minute). The service
#   runs at the lowest CPU and I/O priority with 256 MB of RAM and no swap, no network and no capabilities,
#   in the extra groups adm (to read auth.log) and wa-admin, and may write only /var/lib/wa-audit.
# - /var/lib/wa-audit: root:wa-admin 2750 (server/install-admin.sh makes the group), one folder per account
#   (2750) with a JSON-lines file per KST day (0640), kept WA_AUDIT_RETENTION_DAYS days (default 180).
# Check without changing anything (no root needed):  bash server/install-audit.sh --dry-run <account>...
# Uninstall:  sudo bash server/install-audit.sh --uninstall [--purge]
#   removes the rules (and reloads them), the timer, the service and the script; --purge also removes
#   /var/lib/wa-audit (the records). auditd and the auditd.conf changes stay (the original is
#   /etc/audit/auditd.conf.wa-audit.orig); remove auditd yourself if wanted.
set -euo pipefail
dry=0
uninstall=0
purge=0
case "${1-}" in
  --dry-run) dry=1; shift ;;
  --uninstall) uninstall=1; shift; if [ "${1-}" = "--purge" ]; then purge=1; shift; fi ;;
esac
[ "$dry" = 1 ] || [ "$EUID" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
conf=/etc/audit/auditd.conf
rulesfile=/etc/audit/rules.d/wa-audit.rules
units="/etc/systemd/system/wa-audit.service /etc/systemd/system/wa-audit.timer"

if [ "$uninstall" = 1 ]; then
  [ $# -eq 0 ] || { echo "--uninstall takes only --purge" >&2; exit 1; }
  systemctl disable --now wa-audit.timer 2>/dev/null || true
  systemctl stop wa-audit.service 2>/dev/null || true
  rm -f $units /usr/local/sbin/wa-audit
  if [ -e "$rulesfile" ]; then
    rm -f "$rulesfile"
    if command -v augenrules >/dev/null 2>&1; then augenrules --load || echo "augenrules --load failed: the wa-audit rules stay loaded until a reboot" >&2; fi
  fi
  systemctl daemon-reload
  systemctl reset-failed wa-audit.service wa-audit.timer 2>/dev/null || true
  if [ "$purge" = 1 ]; then rm -rf /var/lib/wa-audit; echo "removed /var/lib/wa-audit (the records)"; else echo "kept /var/lib/wa-audit (the records); --purge removes it"; fi
  echo "removed wa-audit. auditd stays installed with its auditd.conf (original: $conf.wa-audit.orig); remove it yourself if wanted."
  echo "backlog: without wa-audit.rules the other rules files decide again (the package's: -b 8192 --backlog_wait_time 60000, so a stalled auditd can make logins, sudo and cron wait up to 60 s). Now: $(auditctl -s 2>/dev/null | grep -E '^(failure|backlog_limit|backlog_wait_time) ' | tr '\n' ' ')"
  exit 0
fi

[ -x /usr/bin/python3 ] || { echo "/usr/bin/python3 is required" >&2; exit 1; }
if [ $# -eq 0 ]; then read -ra accounts <<< "${WA_AUDIT_USERS-}"; else accounts=("$@"); fi
[ "${#accounts[@]}" -gt 0 ] || { echo "name the accounts to record: install-audit.sh <account>... (or WA_AUDIT_USERS)" >&2; exit 1; }
days="${WA_AUDIT_RETENTION_DAYS-180}"
[[ "$days" =~ ^[0-9]{1,4}$ ]] && [ "$days" -ge 1 ] && [ "$days" -le 3650 ] || { echo "WA_AUDIT_RETENTION_DAYS must be 1..3650" >&2; exit 1; }
minfree="${WA_AUDIT_MIN_FREE_MB-10240}"
maxtotal="${WA_AUDIT_MAX_TOTAL_MB-0}"
[[ "$minfree" =~ ^[0-9]{1,8}$ ]] || { echo "WA_AUDIT_MIN_FREE_MB must be a number of MB" >&2; exit 1; }
[[ "$maxtotal" =~ ^[0-9]{1,8}$ ]] || { echo "WA_AUDIT_MAX_TOTAL_MB must be a number of MB (0: no cap)" >&2; exit 1; }

rules="## work-all (server/install-audit.sh): every program started in a login session of these accounts
## A stalled auditd makes the kernel drop records (auditctl -s: lost) instead of blocking logins, sudo, cron;
## a dropped record is only logged (-f 1, printk): with -f 2 it would panic the kernel.
-f 1
-b 16384
--backlog_wait_time 0"
args=""
seen=" "
for u in "${accounts[@]}"; do
  [[ "$u" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || { echo "not an account name: $u" >&2; exit 1; }
  uid=$(id -u -- "$u" 2>/dev/null) || { echo "no such account: $u" >&2; exit 1; }
  [ "$uid" -ge 1000 ] && [ "$uid" -ne 65534 ] && [ "$uid" -ne 4294967295 ] || { echo "$u: uid $uid is a system account; refusing" >&2; exit 1; }
  case "$seen" in *" $u "*) continue ;; esac
  seen="$seen$u "
  rules="$rules
-a always,exit -F arch=b64 -S execve -S execveat -F auid=$uid -F key=wa-audit
-a always,exit -F arch=b32 -S execve -S execveat -F auid=$uid -F key=wa-audit"
  args="$args --user $u=$uid"
done
args="$args --retention-days $days --min-free-mb $minfree --max-total-mb $maxtotal"

# auditd.conf keys this script sets (the rest stays as shipped).
confset="max_log_file 50
num_logs 10
max_log_file_action ROTATE
log_group root"

service=$(cat <<UNIT
[Unit]
Description=wa-audit: logins and commands of chosen accounts for work-all
After=auditd.service

[Service]
Type=oneshot
# Accounts (--user NAME=UID, the same as in $rulesfile): change them by running
# server/install-audit.sh again, which writes both.
ExecStart=/usr/local/sbin/wa-audit$args
TimeoutStartSec=10min
Nice=19
IOSchedulingClass=idle
CPUQuota=50%
MemoryMax=256M
MemorySwapMax=0
OOMScoreAdjust=1000
UMask=0027
# adm: auth.log (syslog:adm 0640); wa-admin: the group of /var/lib/wa-audit.
SupplementaryGroups=adm wa-admin
CapabilityBoundingSet=
AmbientCapabilities=
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
PrivateNetwork=yes
RestrictAddressFamilies=AF_UNIX
ProtectSystem=strict
ReadWritePaths=/var/lib/wa-audit
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
UNIT
)
timer=$(cat <<'UNIT'
[Unit]
Description=wa-audit, every minute

[Timer]
OnCalendar=minutely
AccuracySec=5s
Persistent=true

[Install]
WantedBy=timers.target
UNIT
)
noauditd="auditd가 설치되어 있지 않습니다. 이 스크립트는 auditd를 설치하지 않습니다: 설치하면 libaudit1이 올라가고, needrestart의 apt 훅(기본 모드 a)이 sshd·cron·journald 같은 서비스를 다시 시작합니다. 먼저 재시작 없이(목록만) 설치한 뒤 이 스크립트를 다시 실행하세요:
  sudo NEEDRESTART_MODE=l apt-get install auditd"

# The last -f, -b and --backlog_wait_time over the rules files in augenrules' order (ls -v), with ours as it
# will be: "<failure> <its file> <backlog_limit> <its file> <wait time> <its file>" ('-' when unset).
effective() {
  local dir=$1 n
  { ls -1v "$dir" 2>/dev/null; echo wa-audit.rules; } | grep -E '^[^/]+\.rules$' | sort -V -u | while read -r n; do
    echo "### FILE $n"
    if [ "$n" = wa-audit.rules ]; then printf '%s\n' "$rules"; else cat -- "$dir/$n" 2>/dev/null || true; fi
  done | awk '
    /^### FILE / { src = $3; next }
    { sub(/#.*/, ""); if ($1 ~ /^--backlog_wait_time=/) { split($1, a, "="); $1 = a[1]; $2 = a[2] } }
    $1 == "-f" { f = $2; fs = src }
    $1 == "-b" { b = $2; bs = src }
    $1 == "--backlog_wait_time" { w = $2; ws = src }
    END { d = "-"; print (f == "" ? d : f), (fs == "" ? d : fs), (b == "" ? d : b), (bs == "" ? d : bs), (w == "" ? d : w), (ws == "" ? d : ws) }'
}
# Refuses -f 2 (panic: with --backlog_wait_time 0 a dropped record would panic the kernel); warns when a
# rules file sorting after ours sets the backlog differently. 0: go on, 1: stop.
check_effective() {
  local f fs b bs w ws
  read -r f fs b bs w ws <<< "$(effective "$1")"
  echo "# rules in effect after loading: -f $f ($fs), -b $b ($bs), --backlog_wait_time $w ($ws)"
  if [ "$f" = 2 ]; then
    echo "$fs sets -f 2 (panic on a lost record). With --backlog_wait_time 0 a lost record would panic the kernel: change it to -f 1 first. Nothing was changed." >&2
    return 1
  fi
  if [ "$w" != 0 ] || [ "$ws" != wa-audit.rules ]; then
    echo "WARNING: $ws sets --backlog_wait_time $w after wa-audit.rules: a stalled auditd can make logins, sudo and cron wait." >&2
  fi
  if ! [[ "$b" =~ ^[0-9]+$ ]] || [ "$b" -lt 16384 ]; then
    echo "WARNING: $bs sets -b $b after wa-audit.rules (wanted 16384 or more): records are dropped sooner in a burst." >&2
  fi
  return 0
}

if [ "$dry" = 1 ]; then
  # WA_AUDIT_RULES_DIR: tests only, and only here (the real install reads /etc/audit/rules.d).
  check_effective "${WA_AUDIT_RULES_DIR-/etc/audit/rules.d}" || exit 1
  python3 -c 'import ast, sys; ast.parse(open(sys.argv[1]).read())' "$here/wa-audit"
  if command -v auditctl >/dev/null 2>&1; then echo "# auditd: installed ($(command -v auditctl))"; else echo "# auditd: NOT installed"; echo "$noauditd" | sed 's/^/# /'; fi
  printf '# %s (original kept as %s.wa-audit.orig): set\n' "$conf" "$conf"
  while read -r k v; do printf '#   %s = %s\n' "$k" "$v"; done <<< "$confset"
  printf '\n# %s\n%s\n\n# /etc/systemd/system/wa-audit.service\n%s\n\n# /etc/systemd/system/wa-audit.timer\n%s\n' "$rulesfile" "$rules" "$service" "$timer"
  getent group wa-admin >/dev/null || echo "# note: group wa-admin is missing; run server/install-admin.sh first" >&2
  exit 0
fi

getent group wa-admin >/dev/null || { echo "group wa-admin is missing: run server/install-admin.sh first" >&2; exit 1; }
command -v auditctl >/dev/null 2>&1 && command -v augenrules >/dev/null 2>&1 && [ -f "$conf" ] || { echo "$noauditd" >&2; exit 1; }
if auditctl -s 2>/dev/null | grep -qx 'enabled 2'; then
  echo "the loaded audit rules are immutable (-e 2): new rules apply only after a reboot. Nothing was changed." >&2
  exit 1
fi

tmp=$(mktemp)
backup=""
trap 'rm -f "$tmp" ${backup:+"$backup"}' EXIT

# 1. The rules first, so a rejected file changes nothing else: checked, loaded, verified, or put back.
check_effective /etc/audit/rules.d || exit 1
if [ -e "$rulesfile" ]; then backup=$(mktemp); cp -p "$rulesfile" "$backup"; fi
rollback_rules() {
  if [ -n "$backup" ]; then install -o root -g root -m 0640 "$backup" "$rulesfile"; else rm -f "$rulesfile"; fi
  augenrules --load >/dev/null 2>&1 || echo "loading the previous rules failed too: check auditctl -l" >&2
  echo "the previous rules are back; nothing else was changed." >&2
}
printf '%s\n' "$rules" > "$tmp"
install -o root -g root -m 0640 "$tmp" "$rulesfile"
if ! augenrules --load; then
  echo "augenrules --load refused the rules." >&2
  rollback_rules
  exit 1
fi
if ! auditctl -l | grep -q 'key=wa-audit'; then
  echo "the wa-audit rules did not load (auditctl -l)." >&2
  rollback_rules
  exit 1
fi
status=$(auditctl -s)
val() { awk -v k="$1" '$1 == k { print $2; exit }' <<< "$status"; }
if [ "$(val failure)" = 2 ]; then
  echo "failure is 2 (panic) after loading: with --backlog_wait_time 0 a lost record would panic the kernel." >&2
  rollback_rules
  exit 1
fi
[ "$(val backlog_wait_time)" = 0 ] || echo "WARNING: backlog_wait_time is $(val backlog_wait_time), not 0: another rules file overrides it; a stalled auditd can make logins wait." >&2
b=$(val backlog_limit)
[[ "$b" =~ ^[0-9]+$ ]] && [ "$b" -ge 16384 ] || echo "WARNING: backlog_limit is $b, under 16384: another rules file overrides it." >&2

# 2. auditd.conf: the keys above, the original kept once.
[ -e "$conf.wa-audit.orig" ] || cp -p "$conf" "$conf.wa-audit.orig"
cp -p "$conf" "$tmp"
while read -r k v; do
  if grep -qE "^[[:space:]]*$k[[:space:]]*=" "$tmp"; then
    sed -i -E "s|^[[:space:]]*$k[[:space:]]*=.*|$k = $v|" "$tmp"
  else
    printf '%s = %s\n' "$k" "$v" >> "$tmp"
  fi
done <<< "$confset"
install -o root -g root -m 0640 "$tmp" "$conf"
# The raw log root-only now (log_group = root): auditd makes new files 0600, the existing ones follow here.
if [ -d /var/log/audit ]; then
  chgrp root /var/log/audit && chmod 0700 /var/log/audit
  find /var/log/audit -maxdepth 1 -type f -name 'audit.log*' -exec chgrp root {} + -exec chmod 0600 {} +
fi
systemctl enable auditd >/dev/null 2>&1 || true
if systemctl is-active --quiet auditd; then
  auditctl --signal reload 2>/dev/null || pkill -HUP -x auditd || echo "could not tell auditd to reload; the auditd.conf changes apply at its next start" >&2
else
  systemctl start auditd
fi

# 3. The collector, its folder and units.
install -o root -g root -m 0755 "$here/wa-audit" /usr/local/sbin/wa-audit
install -d -o root -g wa-admin -m 2750 /var/lib/wa-audit
chgrp wa-admin /var/lib/wa-audit && chmod 2750 /var/lib/wa-audit   # an existing folder too
find /var/lib/wa-audit -mindepth 1 -maxdepth 1 -type d -exec chgrp wa-admin {} + -exec chmod 2750 {} +
find /var/lib/wa-audit -mindepth 1 -maxdepth 2 -type f ! -name '.*' -exec chgrp wa-admin {} + -exec chmod 0640 {} +

printf '%s\n' "$service" > /etc/systemd/system/wa-audit.service
printf '%s\n' "$timer" > /etc/systemd/system/wa-audit.timer
chmod 0644 $units
systemctl daemon-reload
systemctl enable --now wa-audit.timer
systemctl start --no-block wa-audit.service

echo "installed /usr/local/sbin/wa-audit (options:$args); rules: $(auditctl -l | grep -c 'key=wa-audit'); timer: $(systemctl is-active wa-audit.timer)"
echo "auditd.conf: max_log_file 50, num_logs 10, log_group root (original: $conf.wa-audit.orig); $(auditctl -s | grep -E '^(failure|backlog_limit|backlog_wait_time) ' | tr '\n' ' ')"
echo "check: journalctl -u wa-audit.service; records: /var/lib/wa-audit/<account>/<YYYY-MM-DD>.jsonl (wa-admin members)"
