#!/usr/bin/env bash
# Run once by an admin, and again after wa-usage changes:  sudo bash server/install-usage.sh
# Installs wa-usage root-owned in /usr/local/sbin and the root timer wa-usage.timer, which every minute
# reads the Claude, Codex and omo transcripts of every personal account (~/.claude*/projects, ~/.codex*/sessions,
# ~/.omo/agent/sessions, usage numbers only) and the e-mail of each folder's AI login: work-all's 도구 > 사용량 현황
# shows them.
# Logins named in WA_USAGE_SHARED go to /var/lib/wa-usage/usage.json (0644, every account sees them); all
# other logins are personal and go only to /var/lib/wa-usage/users/<account>.json (0400, that account's).
# A record counts for a shared login only when written after wa-usage first saw that login on its folder,
# so the shared view starts at the (re)install; older usage stays its owner's.
# Each account is read by a child that runs as that account (wa-usage drops to its uid); the service runs
# at the lowest CPU and I/O priority, with at most 1.5 GB of RAM and half a CPU, no network, and may write
# only /var/lib/wa-usage. The first run (started here in the background) reads all transcripts once (in
# parts of 4 GB per account and run); later runs read only what was appended.
# Accounts left out: WA_USAGE_EXCLUDE (space separated, default "gitlab-runner"), e.g.
#   sudo WA_USAGE_EXCLUDE="gitlab-runner svc1" bash server/install-usage.sh
# Shared AI logins: WA_USAGE_SHARED (space separated e-mails, default none: everything is personal), e.g.
#   sudo WA_USAGE_SHARED="team@work.example" bash server/install-usage.sh
# Extra homes: WA_USAGE_EXTRA_HOMES (space separated USER=PATH, PATH inside that account's home), the home of a
# container an account runs its agents in, whose config folders count for that account too, e.g.
#   sudo WA_USAGE_EXTRA_HOMES="alice=/home/alice/project/.orca-server/state/home" bash server/install-usage.sh
# or edit --exclude / --shared-login / --extra-home in /etc/systemd/system/wa-usage.service and run systemctl daemon-reload.
# Without a running systemd (a container) the timer is left out with a warning.
# Uninstall:  sudo systemctl disable --now wa-usage.timer
#   sudo rm -f /etc/systemd/system/wa-usage.service /etc/systemd/system/wa-usage.timer /usr/local/sbin/wa-usage
#   sudo rm -rf /var/lib/wa-usage && sudo systemctl daemon-reload
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
[ -x /usr/bin/python3 ] || { echo "/usr/bin/python3 is required" >&2; exit 1; }

args=""
read -ra excluded <<< "${WA_USAGE_EXCLUDE-gitlab-runner}"
for u in "${excluded[@]}"; do
  [[ "$u" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || { echo "not an account name: $u" >&2; exit 1; }
  args="$args --exclude $u"
done
read -ra sharedlogins <<< "${WA_USAGE_SHARED-}"
for e in "${sharedlogins[@]}"; do
  # No % (a systemd specifier) and no spaces: the address goes onto ExecStart as it is.
  [[ "$e" =~ ^[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63})+$ ]] || { echo "not an e-mail address: $e" >&2; exit 1; }
  args="$args --shared-login $e"
done
read -ra extrahomes <<< "${WA_USAGE_EXTRA_HOMES-}"
for x in "${extrahomes[@]}"; do
  # USER=/absolute/path of plain characters (no %, spaces or ..): it goes onto ExecStart as it is.
  # A normalized path (no //, /./, trailing / or /., no ..), as wa-usage takes it; at most 4 per account.
  [[ "$x" =~ ^[a-z_][a-z0-9_-]{0,31}=/[A-Za-z0-9._/-]+$ && "$x" != *..* && "$x" != */ && "$x" != *//* && "$x" != */./* && "$x" != */. ]] \
    || { echo "not USER=/normalized/path: $x" >&2; exit 1; }
  n=0; for y in "${extrahomes[@]}"; do [ "${y%%=*}" = "${x%%=*}" ] && n=$((n + 1)); done
  [ "$n" -le 4 ] || { echo "at most 4 extra homes per account: ${x%%=*}" >&2; exit 1; }
  args="$args --extra-home $x"
done

install -o root -g root -m 0755 "$here/wa-usage" /usr/local/sbin/wa-usage
install -d -o root -g root -m 0755 /var/lib/wa-usage
# 0711: each account opens its own users/<account>.json by name but cannot list the others.
install -d -o root -g root -m 0711 /var/lib/wa-usage/users
# Without a running systemd (a container) there is no timer: wa-usage is installed, nothing runs it.
if [ ! -d /run/systemd/system ]; then
  echo "installed /usr/local/sbin/wa-usage (options:${args:- none})"
  echo "!! systemd가 돌지 않아(컨테이너 등) 1분마다 도는 타이머는 건너뜁니다. 필요하면 cron에 넣으세요: * * * * * root /usr/local/sbin/wa-usage$args" >&2
  exit 0
fi

# Capabilities: setuid/setgid to start the per-account children as the account, kill to stop one that hangs
# or was stopped (it no longer runs as root), chown to give each account its users/<account>.json. The
# parent never opens a file in a home (no CAP_DAC_READ_SEARCH) and owns /var/lib/wa-usage and users/, where
# it only creates new files and renames or removes old ones (no CAP_DAC_OVERRIDE, no CAP_FOWNER).
# Memory: a child is capped at 512 MB of address space, the parent holds one account's records at a time.
cat > /etc/systemd/system/wa-usage.service <<UNIT
[Unit]
Description=wa-usage: Claude and Codex token usage per AI login and account for work-all

[Service]
Type=oneshot
# Accounts left out (--exclude) and shared AI logins (--shared-login): edit here, then systemctl daemon-reload.
ExecStart=/usr/local/sbin/wa-usage$args
TimeoutStartSec=20min
Nice=19
IOSchedulingClass=idle
CPUQuota=50%
MemoryMax=1536M
OOMScoreAdjust=1000
UMask=0077
CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_KILL CAP_CHOWN
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
PrivateNetwork=yes
RestrictAddressFamilies=AF_UNIX
ProtectSystem=strict
ReadWritePaths=/var/lib/wa-usage
ProtectHome=read-only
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
cat > /etc/systemd/system/wa-usage.timer <<'UNIT'
[Unit]
Description=wa-usage, every minute

[Timer]
# A run still going (the first one reads everything) is not started twice: the next tick waits for it.
OnCalendar=minutely
AccuracySec=5s
Persistent=true

[Install]
WantedBy=timers.target
UNIT
chmod 0644 /etc/systemd/system/wa-usage.service /etc/systemd/system/wa-usage.timer
systemctl daemon-reload
systemctl enable --now wa-usage.timer
systemctl start --no-block wa-usage.service

echo "installed /usr/local/sbin/wa-usage (options:${args:- none}); timer: $(systemctl is-active wa-usage.timer)"
echo "first run started in the background: journalctl -u wa-usage.service -f; output /var/lib/wa-usage/usage.json"
