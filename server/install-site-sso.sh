#!/usr/bin/env bash
# Install wa-site-sso, the root helper of the HTTPS first login, on the work server. Run as root after
# install-admin.sh and install-gate.sh (wa-account with site-sso, and the SSO settings in /etc/work-all/sso.json):
#   sudo bash server/install-site-sso.sh --host <the work server's name or address for PCs> [--port <ssh port>]
#   sudo bash server/install-site-sso.sh            reinstall the helper and units, keep site.json
#   sudo bash server/install-site-sso.sh --check     print the state, change nothing
# Idempotent:
#   - group wa-site (system group): its members may use the socket; the download service gets it as
#     SupplementaryGroups=wa-site
#   - /usr/local/sbin/wa-site-sso (root 0755), /etc/systemd/system/work-all-site-sso.{socket,service} (0644)
#   - /etc/work-all/site.json (root 0644) {"host", "port"}: where team members' PCs reach this server over SSH
#   - systemctl enable --now work-all-site-sso.socket (the service starts on the first connection)
#   - 오류 신고: /etc/work-all/report.key (root 0600, 32 random bytes in hex, made once and never printed; wa-account
#     signs and checks report tokens with it) and /var/lib/work-all/reports (root:wa-admin 0750; the reports, which
#     wa-admin members read in work-all). Run install-admin.sh first so the group wa-admin is there.
# The host keys PCs pin are read from /etc/ssh/ssh_host_ed25519_key.pub at each request.
set -euo pipefail
umask 022

fail() { printf '!! %s\n' "$1" >&2; exit 1; }
usage() { printf '%s\n' 'usage: sudo bash install-site-sso.sh [--host <name> [--port <n>]] | --check'; }

here=$(cd "$(dirname "$0")" && pwd)
config_dir=/etc/work-all
site=$config_dir/site.json
helper=/usr/local/sbin/wa-site-sso
report_key=$config_dir/report.key
report_parent=/var/lib/work-all
report_dir=$report_parent/reports
socket_unit=work-all-site-sso.socket
service_unit=work-all-site-sso.service
group=wa-site

check=''
host=''
port=22
port_given=''
while [ $# -gt 0 ]; do
  case "$1" in
    --check) check=1; shift ;;
    --host) [ $# -ge 2 ] || { usage >&2; exit 2; }; host=$2; shift 2 ;;
    --port) [ $# -ge 2 ] || { usage >&2; exit 2; }; port=$2; port_given=1; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
if [ -n "$check" ] && { [ -n "$host" ] || [ -n "$port_given" ]; }; then usage >&2; exit 2; fi
if [ -n "$port_given" ] && [ -z "$host" ]; then fail 'give --port together with --host'; fi
if [ -n "$host" ]; then
  [[ "$host" =~ ^[A-Za-z0-9._-]{1,253}$ ]] && [ "${host#-}" = "$host" ] || fail "--host is not a host name or address: $host"
  [[ "$port" =~ ^[0-9]{1,5}$ ]] && [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || fail "--port must be 1-65535: $port"
fi

if [ -n "$check" ]; then
  show() { printf '%-34s %s\n' "$1" "$2"; }
  if getent group "$group" >/dev/null; then show "group $group" "members: $(getent group "$group" | cut -d: -f4)"; else show "group $group" missing; fi
  if [ -f "$helper" ]; then
    if cmp -s "$here/wa-site-sso" "$helper"; then show "$helper" "$(stat -c '%U:%G %a' "$helper"), same as this bundle"
    else show "$helper" "$(stat -c '%U:%G %a' "$helper"), differs from this bundle"; fi
  else show "$helper" missing; fi
  for unit in "$socket_unit" "$service_unit"; do
    if [ -f "/etc/systemd/system/$unit" ]; then
      if cmp -s "$here/$unit" "/etc/systemd/system/$unit"; then show "$unit" "installed, same as this bundle"
      else show "$unit" "installed, differs from this bundle"; fi
    else show "$unit" missing; fi
  done
  if [ -r "$site" ]; then show "$site" "$(stat -c '%U:%G %a' "$site") $(tr -d '\n' < "$site")"
  else show "$site" missing; fi
  if [ -r /etc/ssh/ssh_host_ed25519_key.pub ]; then show 'host key' "$(cut -d' ' -f1-2 /etc/ssh/ssh_host_ed25519_key.pub)"
  else show 'host key' 'missing /etc/ssh/ssh_host_ed25519_key.pub'; fi
  if [ -f "$report_key" ]; then show "$report_key" "$(stat -c '%U:%G %a' "$report_key"), $(stat -c %s "$report_key") bytes"
  else show "$report_key" missing; fi
  if [ -d "$report_dir" ]; then show "$report_dir" "$(stat -c '%U:%G %a' "$report_dir"), $(find "$report_dir" -mindepth 1 -maxdepth 1 -name 'R-*' | wc -l) reports"
  else show "$report_dir" missing; fi
  if [ -x /usr/local/sbin/wa-account ] && grep -q 'report-token' /usr/local/sbin/wa-account; then show 'wa-account reports' 'has report-token and report'
  else show 'wa-account reports' 'no report verbs yet: run install-admin.sh from this bundle'; fi
  if [ -x /usr/local/sbin/wa-account ] && grep -q 'site-sso' /usr/local/sbin/wa-account; then show wa-account 'has site-sso'
  else show wa-account 'no site-sso yet: run install-admin.sh from this bundle'; fi
  if command -v systemctl >/dev/null; then
    show "$socket_unit" "$(systemctl is-enabled "$socket_unit" 2>/dev/null || true) / $(systemctl is-active "$socket_unit" 2>/dev/null || true)"
    show "$service_unit" "$(systemctl is-active "$service_unit" 2>/dev/null || true)"
  fi
  exit 0
fi

[ "$EUID" -eq 0 ] || fail 'run with sudo'
[ -d /run/systemd/system ] || fail 'a running systemd is needed'
[ -x /usr/bin/python3 ] || fail '/usr/bin/python3 is needed'
for file in "$here/wa-site-sso" "$here/$socket_unit" "$here/$service_unit"; do
  [ -f "$file" ] || fail 'the site SSO files are missing: use the complete work-all server bundle'
done
{ [ -x /usr/local/sbin/wa-account ] && grep -q 'site-sso' /usr/local/sbin/wa-account; } \
  || printf '%s\n' '!! /usr/local/sbin/wa-account has no site-sso yet: run install-admin.sh from this bundle too' >&2
[ -f /etc/ssh/ssh_host_ed25519_key.pub ] \
  || printf '%s\n' '!! /etc/ssh/ssh_host_ed25519_key.pub is missing: team members get an error until sshd has an ed25519 key' >&2
# A syntax check that writes nothing (compiling to a .pyc as root would leave a root-owned __pycache__ in the checkout).
/usr/bin/python3 -I -c 'import sys; compile(open(sys.argv[1], "rb").read(), sys.argv[1], "exec")' "$here/wa-site-sso" 2>/dev/null \
  || fail 'wa-site-sso does not compile'

getent group "$group" >/dev/null || groupadd --system "$group"

[ ! -L "$config_dir" ] || fail 'the work-all configuration directory must be a real directory'
[ -d "$config_dir" ] || install -d -o root -g root -m 0755 "$config_dir"
read -r directory_owner directory_mode < <(stat -c '%u %a' "$config_dir")
if [ "$directory_owner" != 0 ] || (( 8#$directory_mode & 0022 )); then
  fail 'the work-all configuration directory must be controlled by root'
fi
exec 9<"$config_dir"
flock -n 9 || fail 'a work-all configuration update is already running'

put_file() (
  local source=$1 destination=$2 mode=$3 staged
  staged=$(mktemp "${destination%/*}/.${destination##*/}.XXXXXXXX")
  trap 'rm -f -- "$staged"' EXIT
  install -o root -g root -m "$mode" "$source" "$staged"
  mv -fT -- "$staged" "$destination"
)

if [ -n "$host" ]; then
  [ ! -L "$site" ] || fail "$site must be a real file"
  staged=$(mktemp)
  trap 'rm -f -- "$staged"' EXIT
  /usr/bin/python3 -I -c 'import json, sys; print(json.dumps({"host": sys.argv[1], "port": int(sys.argv[2])}))' \
    "$host" "$port" > "$staged"
  put_file "$staged" "$site" 0644
  rm -f -- "$staged"
  trap - EXIT
elif [ ! -f "$site" ]; then
  printf '%s\n' "!! $site is missing: team members get an error until it is written with --host <name> [--port <n>]" >&2
fi

# The report key: made once (a new one would make every PC's report token invalid), never printed.
[ ! -L "$report_key" ] || fail "$report_key must be a real file"
if [ ! -f "$report_key" ]; then
  staged=$(mktemp)
  trap 'rm -f -- "$staged"' EXIT
  chmod 0600 "$staged"
  od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > "$staged"
  [ "$(wc -c < "$staged")" -eq 64 ] || fail 'could not make the report key'
  put_file "$staged" "$report_key" 0600
  rm -f -- "$staged"
  trap - EXIT
  printf '%s\n' "made $report_key"
else
  chown root:root "$report_key"
  chmod 0600 "$report_key"
fi
for d in "$report_parent" "$report_dir"; do [ ! -L "$d" ] || fail "$d must be a real directory"; done
install -d -o root -g root -m 0755 "$report_parent"
if getent group wa-admin >/dev/null; then
  install -d -o root -g wa-admin -m 0750 "$report_dir"
else
  install -d -o root -g root -m 0750 "$report_dir"
  printf '%s\n' "!! group wa-admin is missing: $report_dir is root:root, so the team cannot read the reports. Run install-admin.sh, then this again" >&2
fi
{ [ -x /usr/local/sbin/wa-account ] && grep -q 'report-token' /usr/local/sbin/wa-account; } \
  || printf '%s\n' '!! /usr/local/sbin/wa-account has no report verbs yet: run install-admin.sh from this bundle too' >&2

put_file "$here/wa-site-sso" "$helper" 0755
put_file "$here/$service_unit" "/etc/systemd/system/$service_unit" 0644
put_file "$here/$socket_unit" "/etc/systemd/system/$socket_unit" 0644
systemctl daemon-reload
systemctl enable --now "$socket_unit"
# A running helper keeps the old code until restarted; one not running starts with the next connection.
if systemctl is-active --quiet "$service_unit"; then systemctl restart "$service_unit"; fi
printf '%s\n' 'installed: wa-site-sso, work-all-site-sso.socket (group wa-site may connect)'
