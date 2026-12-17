#!/usr/bin/env bash
# The shared Claude login of the work server (공용 AI 계정): one Claude subscription login that every work-all
# account (groups wa-user, wa-admin, workshare) uses without logging in itself.
# 1. On any machine, log in to the shared Claude account and make a long-lived token:  claude setup-token
# 2. On the work server:
#      sudo bash server/install-shared-login.sh --configure      asks for a token (hidden) and its e-mail: adds that
#                                                                login, or replaces the token of the same e-mail
#      sudo bash server/install-shared-login.sh --config-stdin   all logins from a secret store, replacing the list:
#                                                                {"logins": [{"token": "...", "email": "..."}, ...]}
#      sudo bash server/install-shared-login.sh                  reinstalls, keeps the registered logins
#      sudo bash server/install-shared-login.sh --remove [EMAIL] takes one shared login (or all) away again
# More than one shared login (e.g. two subscriptions to switch between when one reaches its limit): every account
# gets each of them, the first in ~/.claude when that holds no login, the others in ~/.claude-shared,
# ~/.claude-shared-2 ... (work-all: 공용 Claude, 공용 Claude 2).
# The login is kept in /etc/work-all/shared-claude.json (root 0600). /usr/local/sbin/wa-shared-login, run now and
# every 2 minutes by wa-shared-login.timer, gives it to each account: in ~/.claude when that holds no login, in any
# folder once logged in to the shared login's e-mail, else in ~/.claude-shared as a second Claude account (work-all
# shows it as 공용 Claude). A login of another account is never changed. A new token replaces the old one everywhere.
# Everyone in those groups can read the token in their own copy: register only a login meant to be shared.
# Removing or replacing it does not end a copy someone kept (it stays valid for its year): revoke the old
# token on the shared Claude account too. The timer keeps running after --remove and takes back copies a
# running Claude saves again.
# Shared Codex (ChatGPT subscription) logins, up to 3: Codex has no long-lived token, so the server keeps the
# login's auth.json (/var/lib/wa-shared-login/codex.json, root 0600), refreshes it itself once a day at
# auth.openai.com and gives every account a copy without the refresh token (~/.codex when it holds no login, a
# folder once logged in to that e-mail and workspace, else ~/.codex-shared, -2, -3; work-all: 공용 Codex). Log in
# once in a folder of its own and register it
# (on the work server, as any account; the login must be kept in a file, not a keyring):
#      export CODEX_HOME=$(mktemp -d); codex login --device-auth -c cli_auth_credentials_store=file
#      sudo bash server/install-shared-login.sh --codex-configure "$CODEX_HOME/auth.json"; rm -r "$CODEX_HOME"; unset CODEX_HOME
#      sudo bash server/install-shared-login.sh --codex-remove [EMAIL]   takes one shared Codex login (or all) away
# --codex-configure refuses a file whose refresh token the server already used up, and a login older than the
# one the server keeps for that account (the server's refreshes replaced its refresh token since); log in again,
# or add --force (--codex-configure --force FILE) to register the older one all the same. The file is read with
# O_NOFOLLOW and must be a regular file of at most 1 MiB.
# Do not keep using the registered folder yourself: its refresh token is the server's from then on.
set +x
set -euo pipefail
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }
usage() { printf '%s\n' 'Usage: sudo bash install-shared-login.sh [--configure | --config-stdin | --remove [EMAIL] | --codex-configure [--force] [FILE] | --codex-remove [EMAIL]]'; }
codex_file='' codex_force=''
case "${1:-}" in
  -h|--help) usage; exit 0 ;;
  "") [ "$#" -eq 0 ] || { usage >&2; exit 2; } ;;
  --configure|--config-stdin) [ "$#" -eq 1 ] || { usage >&2; exit 2; } ;;
  --remove|--codex-remove) [ "$#" -eq 1 ] || { [ "$#" -eq 2 ] && [ -n "$2" ]; } || { usage >&2; exit 2; } ;;
  --codex-configure)
    for arg in "${@:2}"; do
      case "$arg" in
        --force) [ -z "$codex_force" ] || { usage >&2; exit 2; }; codex_force=--force ;;
        ''|-*) usage >&2; exit 2 ;;
        *) [ -z "$codex_file" ] || { usage >&2; exit 2; }; codex_file=$arg ;;
      esac
    done ;;
  *) usage >&2; exit 2 ;;
esac
[ "$EUID" -eq 0 ] || fail '관리자 권한으로 실행하세요: sudo bash install-shared-login.sh'
[ -d /run/systemd/system ] || fail 'systemd가 돌고 있어야 합니다.'
[ -x /usr/bin/python3 ] || fail '/usr/bin/python3가 필요합니다.'
case "${1:-}" in
  --configure) [ -t 0 ] || fail '--configure는 터미널에서 실행하세요.' ;;
  --config-stdin) [ ! -t 0 ] || fail '토큰은 비밀 저장소에서 파이프로 넘기거나, 터미널에서 --configure를 쓰세요.' ;;
esac

here=$(cd "$(dirname "$0")" && pwd)
config_dir=/etc/work-all
profile=$config_dir/shared-claude.json
state_dir=/var/lib/wa-shared-login
codex_store=$state_dir/codex.json
service=wa-shared-login.service
timer=wa-shared-login.timer
for file in "$here/wa-shared-login" "$here/$service" "$here/$timer"; do
  [ -f "$file" ] || fail '공용 로그인 파일이 없습니다. work-all 서버 묶음 전체를 쓰세요.'
done
[ ! -L "$config_dir" ] || fail "$config_dir 는 실제 폴더여야 합니다."
[ -d "$config_dir" ] || install -d -o root -g root -m 0755 "$config_dir"
read -r directory_owner directory_mode < <(stat -c '%u %a' "$config_dir")
if [ "$directory_owner" != 0 ] || (( 8#$directory_mode & 0022 )); then
  fail "$config_dir 는 root만 쓸 수 있어야 합니다."
fi
exec 9<"$config_dir"
flock -n 9 || fail '다른 work-all 설정 변경이 진행 중입니다.'

[ ! -L "$profile" ] || fail "$profile 는 실제 파일이어야 합니다."
if [ -e "$profile" ]; then
  [ -f "$profile" ] && [ "$(stat -c '%u:%g:%a' "$profile")" = 0:0:600 ] \
    || fail "$profile 는 root:root, 0600이어야 합니다."
fi

put_file() (
  local source=$1 destination=$2 mode=$3 staged
  staged=$(mktemp "${destination%/*}/.${destination##*/}.XXXXXXXX")
  trap 'rm -f -- "$staged"' EXIT
  install -o root -g root -m "$mode" "$source" "$staged"
  mv -fT -- "$staged" "$destination"
)
install_files() {
  put_file "$here/wa-shared-login" /usr/local/sbin/wa-shared-login 0755
  put_file "$here/$service" "/etc/systemd/system/$service" 0644
  put_file "$here/$timer" "/etc/systemd/system/$timer" 0644
  systemctl daemon-reload
}

case "${1:-}" in
  --codex-configure|--codex-remove)
    [ ! -L "$state_dir" ] || fail "$state_dir 는 실제 폴더여야 합니다."
    install -d -o root -g root -m 0700 "$state_dir"
    install_files
    if [ "$1" = --codex-configure ]; then
      if [ -n "$codex_file" ]; then
        # The tool opens it itself (O_NOFOLLOW, a regular file only): no check-then-read of a path in a user's folder.
        /usr/bin/python3 -I /usr/local/sbin/wa-shared-login codex-add --file "$codex_file" ${codex_force:+--force}
      else
        [ ! -t 0 ] || fail '로그인 파일을 넘기세요: --codex-configure <CODEX_HOME>/auth.json (또는 파이프로 넘기기)'
        /usr/bin/python3 -I /usr/local/sbin/wa-shared-login codex-add ${codex_force:+--force}
      fi
    else
      /usr/bin/python3 -I /usr/local/sbin/wa-shared-login codex-remove ${2:+--email "$2"}
    fi
    systemctl enable --now "$timer"
    systemctl start "$service" || true
    journalctl -u "$service" -n 1 -o cat --no-pager 2>/dev/null || true
    if [ "$1" = --codex-configure ]; then
      printf '%s\n' '공용 Codex 로그인을 등록했습니다. 서버가 하루에 한 번 갱신하고, 모든 work-all 계정이 2분 안에 로그인 없이 Codex를 씁니다(자기 로그인이 있으면 공용 Codex로).' \
        '등록한 로그인 폴더는 지우세요. 그 폴더에서 codex를 계속 쓰면 갱신이 서로 엇갈립니다.'
    else
      printf '%s\n' '공용 Codex 로그인을 지웠습니다. 계정마다 넣었던 사본은 2분 안에 거둬들입니다(각자 로그인한 계정은 그대로).' \
        '사본에 남은 로그인을 완전히 끊으려면 그 ChatGPT 계정에서 로그아웃(모든 기기)하세요.'
    fi
    exit 0 ;;
esac

if [ "${1:-}" = --remove ] && [ -n "${2:-}" ]; then
  [ -f "$profile" ] || fail '등록된 공용 로그인이 없습니다.'
  candidate=$(mktemp "$config_dir/.shared-claude.XXXXXXXX")
  trap 'rm -f -- "$candidate"' EXIT
  left=$(/usr/bin/python3 -I -c '
import json, os, sys
d = json.load(open(sys.argv[1]))
logins = d["logins"] if isinstance(d, dict) and "logins" in d else [d]
keep = [x for x in logins if (x.get("email") or "").lower() != sys.argv[2].lower()]
if len(keep) == len(logins):
    sys.exit("그 이메일의 공용 로그인이 없습니다.")
with open(sys.argv[3], "w") as f:
    json.dump({"logins": keep}, f)
    f.flush()
    os.fsync(f.fileno())
print(len(keep))
' "$profile" "$2" "$candidate")
  if [ "$left" -gt 0 ]; then
    /usr/bin/python3 -I "$here/wa-shared-login" --check-config "$candidate"
    install_files
    mv -fT -- "$candidate" "$profile"
    systemctl stop "$service" 2>/dev/null || true
    systemctl enable --now "$timer"
    systemctl start "$service" || fail '공용 로그인을 거둬들이지 못했습니다: journalctl -u wa-shared-login.service'
    journalctl -u "$service" -n 1 -o cat --no-pager 2>/dev/null || true
    printf '%s\n' "공용 로그인 $2 을 지웠습니다. 그 사본은 지금과 이후 2분마다 거둬들입니다." \
      '복사해 둔 토큰은 그대로 쓸 수 있으니, 그 Claude 계정에서 토큰을 폐기하세요.'
    exit 0
  fi
  rm -f -- "$candidate"
fi
if [ "${1:-}" = --remove ]; then
  rm -f -- "$profile"
  install_files
  # Without the login file a sync takes back the copies it wrote (those whose token this server shared). The
  # timer keeps running: a copy a running Claude saves again, or an account not reached now, goes on the next run.
  systemctl stop "$service" 2>/dev/null || true
  systemctl enable "$timer" >/dev/null 2>&1 || true
  systemctl start "$timer" "$service" || fail '공용 로그인을 거둬들이지 못했습니다: journalctl -u wa-shared-login.service'
  journalctl -u "$service" -n 1 -o cat --no-pager 2>/dev/null || true
  printf '%s\n' '공용 Claude 로그인을 지웠습니다. 계정마다 넣었던 공용 로그인은 지금과 이후 2분마다 거둬들입니다(각자 로그인한 계정은 그대로).' \
    '복사해 둔 토큰은 그대로 쓸 수 있으니, 공용 Claude 계정에서 그 토큰을 폐기하세요.'
  exit 0
fi

candidate=''
trap 'if [ -n "$candidate" ]; then rm -f -- "$candidate"; fi' EXIT
if [ "$#" -eq 1 ]; then
  candidate=$(mktemp "$config_dir/.shared-claude.XXXXXXXX")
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
        print("공용 Claude 계정으로 로그인한 곳에서 claude setup-token 을 실행해 받은 토큰을 붙여 넣으세요.")
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            token = getpass.getpass("토큰(sk-ant-oat01-..., 화면에 보이지 않음): ")
        email = input("그 Claude 계정의 이메일: ").strip().lower()
        if not email:
            raise ValueError
        logins = []
        if os.path.isfile(sys.argv[3]):
            d = json.load(open(sys.argv[3]))
            logins = d["logins"] if isinstance(d, dict) and "logins" in d else [d]
        new = {"token": token.strip(), "email": email}
        found = False
        if any(not x.get("email") for x in logins):
            sys.exit("이메일 없이 등록된 공용 로그인이 있습니다. --remove로 지우고 이메일과 함께 다시 등록하세요.")
        for i, x in enumerate(logins):
            if x["email"].lower() == email:
                logins[i], found = new, True  # the same account: its new token
                break
        if not found:
            logins.append(new)
        print("이 이메일의 토큰을 바꿉니다." if found else "공용 로그인 %d개가 됩니다." % len(logins))
        raw = json.dumps({"logins": logins}).encode() + b"\n"
    else:
        raw = sys.stdin.buffer.read(8193)
    if len(raw) > 8192:
        raise ValueError
    with open(sys.argv[2], "wb") as output:
        output.write(raw)
        output.flush()
        os.fsync(output.fileno())
except (EOFError, KeyboardInterrupt, OSError, ValueError, getpass.GetPassWarning):
    sys.exit("공용 로그인을 읽지 못했습니다.")
' "$1" "$candidate" "$profile"
  /usr/bin/python3 -I "$here/wa-shared-login" --check-config "$candidate"
else
  [ -f "$profile" ] || [ -f "$codex_store" ] || fail '먼저 --configure나 --config-stdin(Claude), --codex-configure(Codex)로 공용 로그인을 등록하세요.'
  [ ! -f "$profile" ] || /usr/bin/python3 -I "$here/wa-shared-login" --check-config "$profile"
fi

install_files
if [ -n "$candidate" ]; then
  chown root:root "$candidate"
  mv -fT -- "$candidate" "$profile"
  candidate=''
fi
systemctl enable --now "$timer"
systemctl stop "$service" 2>/dev/null || true  # a run that read the old login finishes first
systemctl start "$service" || true
journalctl -u "$service" -n 1 -o cat --no-pager 2>/dev/null || true
printf '%s\n' '공용 Claude 로그인을 등록했습니다. 모든 work-all 계정이 2분 안에 로그인 없이 등록된 계정마다 Claude를 씁니다(자기 로그인이 있으면 공용 Claude, 공용 Claude 2 … 로).'
[ "${1:-}" = "" ] || printf '%s\n' '토큰을 바꿔 등록했다면, 이전 토큰은 공용 Claude 계정에서 폐기하세요(복사본은 1년 동안 쓸 수 있음).'
emails=$(/usr/bin/python3 -I -c '
import json, sys
d = json.load(open(sys.argv[1]))
for x in (d["logins"] if isinstance(d, dict) and "logins" in d else [d]):
    print(x.get("email") or "")' "$profile" 2>/dev/null || true)
for email in $emails; do
  if [ -f /etc/systemd/system/wa-usage.service ] && ! grep -qiF -- "--shared-login $email" /etc/systemd/system/wa-usage.service; then
    printf '%s\n' "사용량 현황에서 모두가 이 로그인 사용량을 보려면 WA_USAGE_SHARED에 $email 을 더해 install-usage.sh를 다시 실행하세요."
  fi
done
