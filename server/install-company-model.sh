#!/usr/bin/env bash
# Install the optional shared model service on the work server.
# --configure prompts for the endpoint, model ID and hidden API key.
# --config-stdin reads a JSON profile from a private input stream, such as a secret store.
# With no option, reinstall the service and keep the current profile.
set +x
set -euo pipefail
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }
usage() {
  printf '%s\n' 'Usage: sudo bash install-company-model.sh [--configure | --config-stdin]'
}
case "${1:-}" in
  -h|--help) usage; exit 0 ;;
  "") [ "$#" -eq 0 ] || { usage >&2; exit 2; } ;;
  --configure|--config-stdin) [ "$#" -eq 1 ] || { usage >&2; exit 2; } ;;
  *) usage >&2; exit 2 ;;
esac
[ "$EUID" -eq 0 ] || fail 'Run this installer as a work server administrator.'
[ -d /run/systemd/system ] || fail 'A running systemd is required.'
[ -x /usr/bin/python3 ] || fail '/usr/bin/python3 is required.'
case "${1:-}" in
  --configure) [ -t 0 ] || fail 'Run --configure in a terminal.' ;;
  --config-stdin) [ ! -t 0 ] || fail 'Pipe the profile from a secret store, or use --configure at a terminal.' ;;
esac

here=$(cd "$(dirname "$0")" && pwd)
config_dir=/etc/work-all
profile=$config_dir/company-model.json
service=work-all-company-model.service
socket=work-all-company-model.socket
for file in "$here/wa-company-model" "$here/$service" "$here/$socket"; do
  [ -f "$file" ] || fail 'The company model files are missing. Use the complete Work-All server bundle.'
done
[ ! -L "$config_dir" ] || fail 'The Work-All configuration directory must be a real directory.'
[ -d "$config_dir" ] || install -d -o root -g root -m 0755 "$config_dir"
read -r directory_owner directory_mode < <(stat -c '%u %a' "$config_dir")
if [ "$directory_owner" != 0 ] || (( 8#$directory_mode & 0022 )); then
  fail 'The Work-All configuration directory must be controlled by root.'
fi
exec 9<"$config_dir"
flock -n 9 || fail 'A Work-All configuration update is already running.'

[ ! -L "$profile" ] || fail 'The company model profile must be a real file.'
if [ -e "$profile" ]; then
  [ -f "$profile" ] && [ "$(stat -c '%u:%g:%a' "$profile")" = 0:0:600 ] \
    || fail 'The company model profile must be owned by root:root with mode 0600.'
fi

candidate=''
trap 'if [ -n "$candidate" ]; then rm -f -- "$candidate"; fi' EXIT
if [ "$#" -eq 1 ]; then
  candidate=$(mktemp "$config_dir/.company-model.XXXXXXXX")
  /usr/bin/python3 -I -c '
import getpass
import json
import os
import sys
import warnings

try:
    if sys.argv[1] == "--configure":
        if not sys.stdin.isatty():
            raise ValueError
        base = input("Model API base URL: ").strip()
        model = input("Model ID: ").strip()
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            token = getpass.getpass("Model API key: ")
        raw = json.dumps({"baseUrl": base, "model": model, "token": token}).encode() + b"\n"
    else:
        raw = sys.stdin.buffer.read(8193)
    if len(raw) > 8192:
        raise ValueError
    with open(sys.argv[2], "wb") as output:
        output.write(raw)
        output.flush()
        os.fsync(output.fileno())
except (EOFError, KeyboardInterrupt, OSError, ValueError, getpass.GetPassWarning):
    sys.exit("Could not read the private company model profile.")
' "$1" "$candidate"
  /usr/bin/python3 -I "$here/wa-company-model" --check-config "$candidate"
else
  [ -f "$profile" ] || fail 'Configure the company model first with --configure or --config-stdin.'
  /usr/bin/python3 -I "$here/wa-company-model" --check-config "$profile"
fi

put_file() (
  local source=$1 destination=$2 mode=$3 staged
  staged=$(mktemp "${destination%/*}/.${destination##*/}.XXXXXXXX")
  trap 'rm -f -- "$staged"' EXIT
  install -o root -g root -m "$mode" "$source" "$staged"
  mv -fT -- "$staged" "$destination"
)
put_file "$here/wa-company-model" /usr/local/sbin/wa-company-model 0755
put_file "$here/$service" "/etc/systemd/system/$service" 0644
put_file "$here/$socket" "/etc/systemd/system/$socket" 0644
if [ -n "$candidate" ]; then
  chown root:root "$candidate"
  mv -fT -- "$candidate" "$profile"
  candidate=''
fi
systemctl daemon-reload
systemctl enable --now "$socket"
systemctl restart "$service"
printf '%s\n' 'The Work-All company model service is installed.'
