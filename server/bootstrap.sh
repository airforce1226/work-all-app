#!/usr/bin/env bash
# bootstrap.sh: makes a bare Linux server a work-all work server. Run from the extracted bundle
# (app/tools/server-bundle.sh: work-all-server/) or from server/ of the repository:
#   sudo bash bootstrap.sh --admin <account> [--shared-login <email>]... [--allow-password-login]
#                          [--replace-tmux-conf] [--force]
#   sudo bash bootstrap.sh --local <user> [--replace-tmux-conf] [--force]     one person's own machine (a WSL distro)
#   bash bootstrap.sh --check     read-only: what is in place (root sees more); exit 1 when something is missing
#   bash bootstrap.sh --help
# Steps: 1 checks (root, OS), 2 packages (apt or dnf; btop optional, from EPEL on RHEL), 3 groups workshare,
# wa-user, wa-admin, 4 folders /srv/share (root:workshare 3770) and /srv/work-all (755), 5 /etc/tmux.conf and
# /usr/local/bin/work (a file without the '# managed by work-all' line is kept unless --replace-tmux-conf, which
# backs it up first), 6 agent/ (overlaid with /etc/work-all/agent.site/, the site's own team rules), the notify
# hook files and VERSION into /srv/work-all, 7 the admin account (made with a password asked here, or an
# existing person's one; groups wa-admin and workshare, never wa-user), 8 install-admin.sh, 9 install-usage.sh
# (shared AI logins from --shared-login; without it the ones already configured stay), 10 SSH password login
# (new accounts log in first with their initial password; --allow-password-login turns it on in sshd_config.d
# for the groups wa-user and wa-admin only), 11 SELinux labels, 12 summary.
# --local <user> (the app's local mode: a dedicated WSL 2 distro on the person's own PC, run as root, systemd
# off): <user> must already exist. Runs steps 1 checks, 2 packages, 4 /srv/work-all only (no /srv/share), 5, 6 and
# 7 (the notify hook and the status line of <user>, installed as that user), 12. No groups, admin account,
# install-admin, install-usage, SSH or SELinux steps; --admin, --shared-login and --allow-password-login are
# refused (exit 2). --check --local <user> reports only those pieces.
# Safe to run again: what is in place is skipped, and a newer bundle updates the tools, the agent template,
# the hooks, tmux.conf and work; the accounts' homes and data are never touched. An older bundle than the one
# installed (/srv/work-all/VERSION) is refused unless --force. A failure names its step, the command, its exit
# code and output, with a likely cause; running the same command again resumes.
# Root runs nothing from the bundle folder itself: its files must belong to root or to the account running sudo,
# and are copied first into a root-only temp folder (0700), from which the script runs again. /srv/work-all is
# written only when root owns it (and no symlink is in the way); one owned by a person, who publishes into it
# with tools/publish.sh, is left to them.
# Log: /var/log/work-all-bootstrap.log (0600, a symlink there is not followed).
# Tests: WA_BOOTSTRAP_DRYRUN=1 (refused as root) prints the commands that change the system instead of running
# them and skips the root check (WA_BOOTSTRAP_EUID stands in for the uid); WA_ROOT=<dir> prefixes every system
# path and WA_OS_RELEASE=<file> replaces /etc/os-release (also honoured with --check); the read-only probes
# (getent, id, stat, dpkg-query, rpm, sshd, systemctl, selinuxenabled, ausearch) come from PATH, which the
# dry mode keeps; WA_BOOTSTRAP_FAKE=<dir>: a printed command whose name is in <dir> also runs from there. The
# dry mode copies the bundle too (not chowned), and writes the log only under WA_ROOT/var/log, if it exists.
set -Eeuo pipefail
umask 022

here=$(cd "$(dirname "$0")" && pwd)
# The run from the root-only copy (see the bundle copy below): messages name the folder the person ran.
ORIG_HERE=${WA_BOOTSTRAP_ORIG:-$here}
[ -n "${WA_BOOTSTRAP_COPY:-}" ] && [ "$WA_BOOTSTRAP_COPY" = "$here" ] && [[ "${here##*/}" == work-all-bundle.* ]] || ORIG_HERE=$here
SELF="$ORIG_HERE/bootstrap.sh"
ORIG_ARGS=("$@")
N=12
MARKER='# managed by work-all'
NAME_RE='^[a-z][a-z0-9_]{1,31}$'        # wa-account's rule, for an account made here
LOOSE_RE='^[a-z_][a-z0-9_-]{0,31}$'     # an existing account (ubuntu, rocky, ec2-user)
RESERVED=" root admin sudo wheel docker workshare users wa-admin wa-user lxd incus libvirt kvm disk adm shadow staff "
EMAIL_RE='^[^[:space:]"'\''`$\\%@]+@[^[:space:]"'\''`$\\%@]+$'
RELEASES_URL=https://github.com/airforce1226/work-all-releases/releases/latest
EPEL_RPM=https://dl.fedoraproject.org/pub/epel/epel-release-latest-9.noarch.rpm
HOOK_FILES=(install-notify-hook.sh toast-log.py statusline.py codex_fallback.py)
NEED_FILES=(tmux.conf work install-admin.sh install-usage.sh install-audit.sh wa-account wa-usage wa-audit
  "${HOOK_FILES[@]}" agent/setup.sh)

usage() {
  cat <<EOF
사용법:
  sudo bash $SELF --admin <계정> [옵션]   빈 서버를 work-all 작업 서버로 준비합니다(다시 실행하면 업데이트)
  sudo bash $SELF --local <계정> [옵션]   내 PC 하나를 작업 서버로 준비합니다(WSL 배포판용: 계정·그룹·공유 폴더·SSH 없이)
  bash $SELF --check                     바꾸지 않고 무엇이 있는지만 봅니다(root면 더 많이 봅니다)

옵션:
  --admin <계정>             계정 관리를 맡을 관리자 계정. 없으면 만들고 비밀번호를 묻습니다
  --shared-login <이메일>    사용량 현황에서 모두가 보는 공용 AI 로그인(여러 번 쓸 수 있음)
  --allow-password-login     SSH 비밀번호 로그인이 꺼져 있으면 work-all 계정(wa-user, wa-admin)에만 켭니다
                             (새 계정은 처음에 관리자가 받은 처음 비밀번호로 로그인)
  --local <계정>             내 PC 전용(로컬 모드). 이미 있는 리눅스 계정 하나에 알림 훅과 상태 줄을 넣습니다.
                             --admin, --shared-login, --allow-password-login과는 함께 쓰지 않습니다
  --replace-tmux-conf        직접 만든 /etc/tmux.conf와 /usr/local/bin/work도 바꿉니다(.bak-<시각>으로 백업)
  --force                    지원하지 않는 OS에서도 진행하고(패키지 설치는 건너뜀), 설치된 것보다 오래된 묶음도 설치합니다
지원 OS: Ubuntu 22.04·24.04·26.04, Debian 12·13, RHEL·Rocky Linux·AlmaLinux 9
EOF
}
die_usage() { echo "!! $1" >&2; echo "도움말: bash $SELF --help" >&2; exit 2; }

ADMIN='' ALLOW_PW='' REPLACE='' FORCE='' CHECK='' LOCAL=''
SHARED=()
while [ $# -gt 0 ]; do
  case "$1" in
    --admin) [ $# -ge 2 ] || die_usage "--admin 뒤에 계정 이름을 쓰세요"; ADMIN=$2; shift 2 ;;
    --admin=*) ADMIN=${1#*=}; shift ;;
    --shared-login) [ $# -ge 2 ] || die_usage "--shared-login 뒤에 이메일을 쓰세요"; SHARED+=("$2"); shift 2 ;;
    --shared-login=*) SHARED+=("${1#*=}"); shift ;;
    --local) [ $# -ge 2 ] || die_usage "--local 뒤에 계정 이름을 쓰세요"; LOCAL=$2; shift 2 ;;
    --local=*) LOCAL=${1#*=}; shift ;;
    --allow-password-login) ALLOW_PW=1; shift ;;
    --replace-tmux-conf) REPLACE=1; shift ;;
    --force) FORCE=1; shift ;;
    --check) CHECK=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die_usage "모르는 옵션입니다: $1" ;;
  esac
done
if [ -n "$LOCAL" ] || [[ " ${ORIG_ARGS[*]} " == *" --local "* ]]; then
  [ -z "$ADMIN" ] || die_usage "--local(내 PC 전용)은 --admin과 함께 쓸 수 없습니다. 계정 관리는 서버용입니다"
  [ ${#SHARED[@]} -eq 0 ] || die_usage "--local(내 PC 전용)은 --shared-login과 함께 쓸 수 없습니다. 공용 AI 로그인은 서버용입니다"
  [ -z "$ALLOW_PW" ] || die_usage "--local(내 PC 전용)은 --allow-password-login과 함께 쓸 수 없습니다. SSH는 쓰지 않습니다"
  [[ "$LOCAL" =~ $LOOSE_RE ]] || die_usage "계정 이름으로 쓸 수 없습니다: $LOCAL (영문 소문자로 시작, 소문자·숫자·_·- 32자까지)"
  [[ "$RESERVED" != *" $LOCAL "* ]] || die_usage "--local 계정으로 쓸 수 없는 이름입니다: $LOCAL (root나 그룹 이름 말고 사람 계정을 쓰세요)"
elif [ -z "$CHECK" ]; then
  [ -n "$ADMIN" ] || die_usage "--admin <계정>이 필요합니다(계정 관리를 맡을 관리자 계정)"
  [[ "$ADMIN" =~ $LOOSE_RE ]] || die_usage "계정 이름으로 쓸 수 없습니다: $ADMIN (영문 소문자로 시작, 소문자·숫자·_·- 32자까지)"
  [[ "$RESERVED" != *" $ADMIN "* ]] || die_usage "관리자 계정으로 쓸 수 없는 이름입니다: $ADMIN (root나 그룹 이름 말고 사람 계정을 쓰세요)"
fi
for e in ${SHARED[@]+"${SHARED[@]}"}; do
  [[ "$e" =~ $EMAIL_RE ]] || die_usage "이메일 주소가 아닙니다: $e (공백·따옴표 없이 이름@도메인)"
done

DRY=${WA_BOOTSTRAP_DRYRUN:-}
R='' OS_RELEASE=/etc/os-release FAKE='' MY_EUID=$EUID
if [ -n "$DRY$CHECK" ]; then R=${WA_ROOT:-}; OS_RELEASE=${WA_OS_RELEASE:-$R/etc/os-release}; fi
if [ -n "$DRY" ]; then
  [ "$EUID" -ne 0 ] || { echo "!! 시험 모드(WA_BOOTSTRAP_DRYRUN)는 root로 실행하지 않습니다" >&2; exit 2; }
  FAKE=${WA_BOOTSTRAP_FAKE:-}
  MY_EUID=${WA_BOOTSTRAP_EUID:-0}
else
  export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
fi
if [ -n "$LOCAL" ] && [ -z "$CHECK" ]; then
  getent passwd "$LOCAL" >/dev/null || die_usage "리눅스 계정 $LOCAL이 없습니다. --local은 이미 있는 계정에 설정하므로 먼저 계정을 만드세요(adduser $LOCAL)"
fi
# The home of the --local account (dry mode and --check: under WA_ROOT).
LOCAL_HOME=''
if [ -n "$LOCAL" ]; then
  if [ -n "$DRY$CHECK" ]; then LOCAL_HOME=$R/home/$LOCAL
  else LOCAL_HOME=$(getent passwd "$LOCAL" | cut -d: -f6); fi
  [ -n "$LOCAL_HOME" ] || LOCAL_HOME=/home/$LOCAL
fi
WA=$R/srv/work-all
SHARE=$R/srv/share
SITE=$R/etc/work-all/agent.site
PENDING=$R/var/lib/work-all/bootstrap/passwd-pending
NOW_TS=$(date +%Y%m%d%H%M%S)
HAVE_SYSTEMD=''
[ ! -d "$R/run/systemd/system" ] || HAVE_SYSTEMD=1

TMPS=()
cleanup() { [ ${#TMPS[@]} -eq 0 ] || rm -rf "${TMPS[@]}"; }
trap cleanup EXIT
OUT=/dev/null                        # output of the last command (a temp file once the run starts)
LOG=/dev/null

# Read-only probes, faked through PATH in the tests.
meta() { stat -c '%a %U %G' "$1"; }    # mode owner group
has_marker() { head -n 5 "$1" 2>/dev/null | grep -qxF "$MARKER"; }
osr() { sed -n "s/^$1=//p" "$OS_RELEASE" | head -n 1 | tr -d "\"'"; }
deb_has() { dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q 'install ok installed'; }
# By what provides it: curl-minimal provides curl, and asking dnf for curl itself would conflict with it.
rpm_has() { rpm -q --whatprovides "$1" >/dev/null 2>&1; }
rel_of() { [ -f "$1" ] && [ ! -L "$1" ] && sed -n 's/^release=//p' "$1" | head -n 1; }
# Password login for one account as sshd decides it (Match blocks included): yes or no.
sshd_pw_for() {
  local t
  t=$(sshd -T -C "user=$1,host=localhost,addr=127.0.0.1" 2>/dev/null) || { echo no; return 0; }
  if grep -qiE '^(passwordauthentication|kbdinteractiveauthentication) yes$' <<< "$t"; then echo yes; else echo no; fi
}

# --- steps, results, failures ---
STEP=0 STEP_NAME='' ST='' NOTE=''
RES_ST=() RES_NAME=() RES_NOTE=()
finish_step() {
  [ "$STEP" -gt 0 ] || return 0
  RES_ST[STEP]=$ST; RES_NAME[STEP]=$STEP_NAME; RES_NOTE[STEP]=$NOTE
}
step() {
  finish_step
  STEP=$1 STEP_NAME=$2 ST=skip NOTE=''
  echo; echo "[$STEP/$N] $STEP_NAME"
  printf '\n[%s/%s] %s\n' "$STEP" "$N" "$STEP_NAME" >> "$LOG"
}
skip() { echo "-- 있어서 건너뜀: $*"; }
note() { echo "   $*"; }
warn() {
  echo "!! $*" >&2
  printf '!! %s\n' "$*" >> "$LOG"
  [ "$ST" = warn ] || NOTE=$1
  ST=warn
}

rerun_cmd() {
  local s
  s=$(printf 'sudo bash %q' "$SELF")
  [ ${#ORIG_ARGS[@]} -eq 0 ] || s+=$(printf ' %q' "${ORIG_ARGS[@]}")
  echo "$s"
}

# fail <command or ''> <exit code> <cause and fix> [output file]
fail() {
  trap - ERR
  {
    echo
    echo "!! [$STEP/$N] $STEP_NAME 단계에서 멈췄습니다."
    [ -z "$1" ] || echo "!! 실패한 명령: $1 (종료 코드 $2)"
    if [ -n "${4:-}" ] && [ -s "$4" ]; then
      echo "!! 출력 끝부분:"
      tail -n 8 "$4" | sed 's/^/   | /'
    fi
    [ -z "$3" ] || echo "!! 원인과 해결: $3"
    echo "!! 고친 뒤 같은 명령을 다시 실행하세요. 끝난 단계는 건너뛰고 이어서 합니다:"
    echo "   $(rerun_cmd)"
    [ "$LOG" = /dev/null ] || echo "!! 전체 기록: $LOG"
  } >&2
  { [ -z "$1" ] || echo "!! failed: $1 (exit $2)"; echo "!! $3"; } >> "$LOG" 2>/dev/null || true
  exit 1
}

# The likely cause of a failed command, from its name and output.
hint_for() {   # hint_for <command> <output file>
  local c=$1 o=$2
  if grep -qE 'dpkg was interrupted' "$o"; then
    echo "이전 패키지 설치가 중간에 끊겼습니다. 먼저 sudo dpkg --configure -a 를 실행하세요."
  elif grep -qE 'Could not get lock|Unable to acquire the dpkg frontend lock|is another process using it|Waiting for process with pid' "$o"; then
    echo "다른 프로그램(자동 업데이트 unattended-upgrades, 다른 apt·dnf)이 패키지 관리자를 쓰는 중입니다. 몇 분 기다렸다 다시 실행하세요. 계속되면 sudo dpkg --configure -a 를 실행해 보세요."
  elif grep -qiE 'Temporary failure resolving|Could not resolve|Failed to fetch|Unable to connect|Connection timed out|Connection refused|Network is unreachable|No route to host|Cannot download|Curl error|Failed to download metadata|Cannot find a valid baseurl' "$o"; then
    echo "패키지 저장소에 닿지 못했습니다. 네트워크와 DNS를 확인하세요. 프록시를 거쳐야 하면 apt는 /etc/apt/apt.conf.d/에 Acquire::http::Proxy \"http://<프록시>:<포트>\"; 를, dnf는 /etc/dnf/dnf.conf에 proxy=http://<프록시>:<포트> 를 넣으세요."
  elif grep -qiE 'not registered|subscription-manager' "$o"; then
    echo "RHEL이 구독 등록되지 않아 저장소를 쓸 수 없습니다. sudo subscription-manager register 로 등록한 뒤 다시 실행하세요."
  elif grep -qE 'Unable to locate package|No match for argument|has no installation candidate' "$o"; then
    echo "저장소에 없는 패키지입니다. 저장소 목록이 최신인지(apt-get update), 기본 저장소가 켜져 있는지 확인하세요."
  else
    case "$c" in
      *install-admin.sh*) echo "install-admin.sh(계정 관리 도구 wa-account, sudoers, sweep 타이머 설치)가 실패했습니다. 위 출력을 보고 고친 뒤 다시 실행하세요." ;;
      *install-usage.sh*) echo "install-usage.sh(사용량 수집 wa-usage와 타이머 설치)가 실패했습니다. 위 출력을 보고 고친 뒤 다시 실행하세요." ;;
      passwd*) echo "비밀번호를 정하지 못했습니다(두 번 입력한 값이 다르거나 너무 단순함). 다시 실행하면 비밀번호만 다시 묻습니다." ;;
      useradd*) echo "계정을 만들지 못했습니다. 같은 이름의 그룹이나 홈 폴더가 이미 있는지 확인하세요." ;;
      *apt-get*|*dnf*) echo "패키지를 설치하지 못했습니다. 위 출력을 확인하세요." ;;
      *) echo "위 출력을 확인하세요." ;;
    esac
  fi
}

# _exec <command...>: runs a command that changes the system (dry mode: prints it, and runs a fake of the same
# name from WA_BOOTSTRAP_FAKE). Output goes to $OUT and the log; returns its exit code.
_exec() {
  local name=$1 a
  if [ "$1" = env ]; then for a in "${@:2}"; do case "$a" in *=*) ;; *) name=$a; break ;; esac; done; fi
  [ "$ST" = warn ] || ST=done
  printf '+ %s\n' "$*" >> "$LOG"
  : > "$OUT"
  if [ -n "$DRY" ]; then
    echo "DRY: $*"
    [ -n "$FAKE" ] && [ -x "$FAKE/${name##*/}" ] || return 0
    set -- env PATH="$FAKE:$PATH" "$@"
  else
    echo "   \$ $*"
  fi
  local rc=0
  "$@" > "$OUT" 2>&1 < /dev/null || rc=$?
  cat "$OUT" >> "$LOG"
  return "$rc"
}
run() { local rc=0; _exec "$@" || rc=$?; [ "$rc" -eq 0 ] || fail "$*" "$rc" "$(hint_for "$*" "$OUT")" "$OUT"; }
try_run() { _exec "$@"; }
# A command that talks to the person (passwd): the terminal stays attached, nothing is captured.
run_tty() {
  [ "$ST" = warn ] || ST=done
  printf '+ %s\n' "$*" >> "$LOG"
  local rc=0
  if [ -n "$DRY" ]; then
    echo "DRY: $*"
    [ -n "$FAKE" ] && [ -x "$FAKE/$1" ] || return 0
    env PATH="$FAKE:$PATH" "$@" < /dev/null || rc=$?
  else
    "$@" || rc=$?
  fi
  [ "$rc" -eq 0 ] || fail "$*" "$rc" "$(hint_for "$*" /dev/null)"
}
# write_file <path> <mode> <content>: through a temp name and rename.
write_file() {
  [ "$ST" = warn ] || ST=done
  printf '+ write %s\n' "$1" >> "$LOG"
  if [ -n "$DRY" ]; then echo "DRY: write $1 ($2)"; return 0; fi
  echo "   \$ write $1"
  local t
  t=$(mktemp "${1%/*}/.wa-tmp.XXXXXX")
  printf '%s' "$3" > "$t" && chmod "$2" "$t" && mv -fT "$t" "$1"
}
# tmp_in <folder> <-d|-f>: a new temp name inside a root-owned folder (mktemp: made by root, nobody else can put
# a symlink there) in TMP_NAME, removed at the end if still there. The dry mode only prints it.
tmp_in() {
  if [ -n "$DRY" ]; then TMP_NAME="$1/.wa-tmp"; echo "DRY: mktemp $2 $1/.wa-tmp.XXXXXX"; return 0; fi
  if [ "$2" = -d ]; then TMP_NAME=$(mktemp -d "$1/.wa-tmp.XXXXXX"); else TMP_NAME=$(mktemp "$1/.wa-tmp.XXXXXX"); fi
  TMPS+=("$TMP_NAME")
}

on_err() {
  local rc=$? c=$BASH_COMMAND
  fail "$c" "$rc" "예상하지 못한 오류입니다. 위에 나온 메시지를 확인하세요."
}

# --- --check ---
check() {
  local missing=0 v m o g f
  item() {   # item <있음|없음|경고> <what> <reason>
    printf '%s  %s: %s\n' "$1" "$2" "$3"
    [ "$1" != 없음 ] || missing=$((missing + 1))
  }
  echo "work-all 서버 점검(바꾸는 것 없음)${LOCAL:+ - 내 PC 전용(--local $LOCAL)}"
  if [ -r "$OS_RELEASE" ]; then
    v="$(osr ID) $(osr VERSION_ID)"
    case "$v" in
      "ubuntu 22.04"|"ubuntu 24.04"|"ubuntu 26.04"|"debian 12"|"debian 13"|"rhel 9"*|"rocky 9"*|"almalinux 9"*) item 있음 OS "$v (지원)" ;;
      *) item 경고 OS "$v (지원하지 않는 OS)" ;;
    esac
  else item 경고 OS "$OS_RELEASE를 읽지 못했습니다"; fi
  if command -v tmux >/dev/null; then item 있음 tmux "$(tmux -V 2>/dev/null || true)"; else item 없음 tmux "설치되어 있지 않습니다"; fi
  if [ -x "$R/usr/bin/python3" ]; then item 있음 python3 "/usr/bin/python3"; else item 없음 python3 "/usr/bin/python3가 없습니다(사용량 수집에 필요)"; fi
  for f in /etc/tmux.conf /usr/local/bin/work; do
    if [ ! -e "$R$f" ]; then item 없음 "$f" "없습니다"
    elif ! has_marker "$R$f"; then item 경고 "$f" "work-all 표시 줄이 없는 직접 만든 파일입니다(--replace-tmux-conf로 바꿈)"
    elif [ -f "$here/${f##*/}" ] && ! cmp -s "$here/${f##*/}" "$R$f"; then item 있음 "$f" "work-all 것, 이 번들과 다름(다시 실행하면 바뀜)"
    else item 있음 "$f" "work-all 것"; fi
  done
  [ -z "$LOCAL" ] || for f in toast-log.py statusline.py codex_fallback.py; do
    if [ -f "$LOCAL_HOME/.claude/hooks/$f" ]; then item 있음 "$LOCAL의 $f" "~/.claude/hooks/$f"; else item 없음 "$LOCAL의 $f" "$LOCAL_HOME/.claude/hooks/$f가 없습니다"; fi
  done
  [ -n "$LOCAL" ] || for g in workshare wa-user wa-admin; do
    if getent group "$g" >/dev/null 2>&1; then item 있음 "그룹 $g" "$(getent group "$g" | cut -d: -f4)"; else item 없음 "그룹 $g" "없습니다"; fi
  done
  if [ -n "$LOCAL" ]; then :
  elif [ -d "$SHARE" ]; then
    read -r m o g < <(meta "$SHARE")
    if [ "$m" = 3770 ] && [ "$g" = workshare ]; then item 있음 /srv/share "$o:$g $m"; else item 경고 /srv/share "$o:$g $m (기본은 root:workshare 3770)"; fi
  else item 없음 /srv/share "없습니다"; fi
  if [ -f "$WA/agent/setup.sh" ]; then item 있음 agent "/srv/work-all/agent/setup.sh"; else item 없음 agent "/srv/work-all/agent/setup.sh가 없습니다"; fi
  v=''
  for f in "${HOOK_FILES[@]}"; do [ -f "$WA/hook/$f" ] || v+=" $f"; done
  if [ -z "$v" ]; then item 있음 "알림 훅" "/srv/work-all/hook"; else item 없음 "알림 훅" "빠짐:$v"; fi
  if [ -f "$WA/VERSION" ]; then item 있음 VERSION "$(tr '\n' ' ' < "$WA/VERSION")"; else item 없음 VERSION "/srv/work-all/VERSION이 없습니다"; fi
  if [ -n "$LOCAL" ]; then :   # no accounts, timers, SSH or SELinux in the local profile
  else
  if [ -x "$R/usr/local/sbin/wa-account" ]; then item 있음 wa-account "/usr/local/sbin/wa-account"; else item 없음 wa-account "없습니다"; fi
  if [ -e "$R/etc/sudoers.d/wa-account" ]; then item 있음 sudoers "/etc/sudoers.d/wa-account"
  elif [ ! -x "$R/etc/sudoers.d" ] || [ ! -r "$R/etc/sudoers.d" ]; then item 경고 sudoers "root로 실행해야 확인할 수 있습니다"
  else item 없음 sudoers "/etc/sudoers.d/wa-account가 없습니다"; fi
  if [ -x "$R/usr/local/sbin/wa-usage" ]; then item 있음 wa-usage "/usr/local/sbin/wa-usage"; else item 없음 wa-usage "없습니다"; fi
  for f in wa-usage.timer wa-account-sweep.timer; do
    if [ -z "$HAVE_SYSTEMD" ]; then item 경고 "$f" "systemd가 돌지 않습니다(컨테이너 등)"
    elif v=$(systemctl is-enabled "$f" 2>/dev/null) && [ "$v" = enabled ]; then item 있음 "$f" "enabled"
    else item 없음 "$f" "${v:-없음}"; fi
  done
  if [ "$MY_EUID" -ne 0 ]; then item 경고 "SSH 비밀번호 로그인" "root로 실행해야 확인할 수 있습니다(sshd -T)"
  elif ! command -v sshd >/dev/null; then item 경고 "SSH 비밀번호 로그인" "sshd가 없습니다"
  elif v=$(sshd -T 2>/dev/null); then
    m=$(getent group wa-admin 2>/dev/null | cut -d: -f4 | cut -d, -f1 || true)
    if grep -qiE '^(passwordauthentication|kbdinteractiveauthentication) yes$' <<< "$v"; then item 있음 "SSH 비밀번호 로그인" "켜져 있음"
    elif [ -n "$m" ] && [ "$(sshd_pw_for "$m")" = yes ]; then item 있음 "SSH 비밀번호 로그인" "work-all 계정에만 켜져 있음"
    else item 경고 "SSH 비밀번호 로그인" "꺼져 있음: 새 계정이 처음 비밀번호로 로그인하지 못합니다(--allow-password-login)"; fi
  else item 경고 "SSH 비밀번호 로그인" "sshd -T로 읽지 못했습니다"; fi
  if [ "$MY_EUID" -eq 0 ] && command -v selinuxenabled >/dev/null && selinuxenabled && command -v ausearch >/dev/null; then
    v=$(ausearch -m avc -ts recent 2>/dev/null | grep -c 'type=AVC' || true)
    if [ "${v:-0}" -gt 0 ]; then item 경고 SELinux "최근 거부 ${v}건: sudo ausearch -m avc -ts recent 로 보세요(다시 실행하면 라벨을 고칩니다)"
    else item 있음 SELinux "최근 거부 없음"; fi
  fi
  fi
  echo
  if [ "$missing" -eq 0 ]; then echo "필요한 것이 모두 있습니다."; return 0; fi
  if [ -n "$LOCAL" ]; then echo "빠진 것 ${missing}개: sudo bash $SELF --local $LOCAL 로 채웁니다."
  else echo "빠진 것 ${missing}개: sudo bash $SELF --admin <관리자 계정> 으로 채웁니다."; fi
  return 1
}

if [ -n "$CHECK" ]; then
  rc=0; check || rc=$?
  exit "$rc"
fi

trap on_err ERR

# --- 1 ---
# The bundle folder may be writable by others (/tmp, a folder made in advance) and root runs its scripts for
# minutes (passwd waits for the person): check who owns the files, copy them into a root-only temp folder and run
# again from there, before anything else.
STEP=1 STEP_NAME=점검
[ "$MY_EUID" -eq 0 ] || fail "" "" "root 권한이 필요합니다. 앞에 sudo를 붙여 실행하세요."
BUNDLE_FILES=(bootstrap.sh "${NEED_FILES[@]}")
[ ! -f "$here/VERSION" ] || BUNDLE_FILES+=(VERSION)
if [ -z "${WA_BOOTSTRAP_COPY:-}" ] || [ "$WA_BOOTSTRAP_COPY" != "$here" ] || [[ "${here##*/}" != work-all-bundle.* ]]; then
  owners=" root ${SUDO_USER:-} "
  [ -z "$DRY" ] || owners+="$(id -un) "
  for f in "${BUNDLE_FILES[@]}"; do
    [ -e "$here/$f" ] || fail "" "" "번들 파일이 없습니다: $here/$f. work-all-server.tar.gz를 다시 풀고 그 안의 bootstrap.sh를 실행하세요."
  done
  while IFS= read -r -d '' f; do
    [ ! -L "$f" ] || fail "" "" "번들 안에 심볼릭 링크가 있어 실행하지 않습니다: $f. work-all-server.tar.gz를 root나 내 계정만 쓰는 폴더에 다시 풀어 실행하세요."
    read -r _ o _ < <(meta "$f")
    [[ "$owners" == *" $o "* ]] || fail "" "" "번들의 $f 주인이 $o입니다. root나 sudo를 실행한 계정(${SUDO_USER:-없음})이 아닌 계정이 바꿀 수 있는 파일은 root로 실행하지 않습니다. 내 계정만 쓰는 폴더(예: 홈)에 다시 풀어 실행하세요."
  done < <(for f in "$here" "$here/agent" "${BUNDLE_FILES[@]/#/$here/}"; do printf '%s\0' "$f"; done; find "$here/agent" -mindepth 1 -print0)
  if [ -n "$DRY" ]; then copy=$(mktemp -d "${TMPDIR:-/tmp}/work-all-bundle.XXXXXX")
  else copy=$(mktemp -d /tmp/work-all-bundle.XXXXXX); fi
  for f in "${BUNDLE_FILES[@]}"; do [ "$f" = agent/setup.sh ] || cp -P "$here/$f" "$copy/$f"; done
  cp -RP "$here/agent" "$copy/agent"
  [ -n "$DRY" ] || chown -R root:root "$copy"
  chmod -R go-w "$copy"
  exec env WA_BOOTSTRAP_COPY="$copy" WA_BOOTSTRAP_ORIG="$here" bash "$copy/bootstrap.sh" "${ORIG_ARGS[@]}"
fi
TMPS+=("$here")
OUT=$(mktemp); TMPS+=("$OUT")

step 1 점검
note "번들을 root만 쓰는 임시 폴더로 복사해 실행합니다: $here"
# The log: never through a symlink (/var/log is writable by group syslog or adm on some systems), 0600.
log_target=$R/var/log/work-all-bootstrap.log
newlog=''
if [ -n "$DRY" ] && { [ -z "$R" ] || [ ! -d "$R/var/log" ]; }; then :
elif [ -L "$log_target" ] || { [ -e "$log_target" ] && [ ! -f "$log_target" ]; }; then
  warn "$log_target가 심볼릭 링크이거나 일반 파일이 아니라 쓰지 않습니다. 기록은 임시 파일에 남깁니다"
elif [ -z "$DRY" ] && [ -e "$log_target" ] && [ "$(stat -c %U "$log_target")" != root ]; then
  warn "$log_target의 주인이 root가 아니라 쓰지 않습니다. 기록은 임시 파일에 남깁니다"
elif ( umask 077; set -o noclobber; [ -e "$log_target" ] || : > "$log_target" ) 2>/dev/null && [ ! -L "$log_target" ]; then
  chmod 0600 "$log_target" && newlog=$log_target
fi
LOG=${newlog:-$(mktemp "${TMPDIR:-/tmp}/work-all-bootstrap.XXXXXX")}
printf '\n== %s bootstrap.sh %s\n' "$(date '+%F %T')" "${ORIG_ARGS[*]}" >> "$LOG"
[ -r "$OS_RELEASE" ] || fail "" "" "$OS_RELEASE를 읽지 못해 OS를 알 수 없습니다."
OS_ID=$(osr ID) OS_VER=$(osr VERSION_ID) OS_LIKE=$(osr ID_LIKE) OS_NAME=$(osr PRETTY_NAME)
OS_NAME=${OS_NAME:-$OS_ID $OS_VER}
FAMILY=''
case "$OS_ID:$OS_VER" in
  ubuntu:22.04|ubuntu:24.04|ubuntu:26.04|debian:12|debian:13) FAMILY=debian ;;
  rhel:9|rhel:9.*|rocky:9|rocky:9.*|almalinux:9|almalinux:9.*) FAMILY=rhel ;;
esac
LIKE=$FAMILY
if [ -z "$LIKE" ]; then
  case " $OS_ID $OS_LIKE " in
    *" debian "*|*" ubuntu "*) LIKE=debian ;;
    *" rhel "*|*" fedora "*|*" centos "*) LIKE=rhel ;;
  esac
fi
SSH_SVC=sshd
[ "$LIKE" != debian ] || SSH_SVC=ssh
note "OS: $OS_NAME"
if [ -z "$FAMILY" ]; then
  [ -n "$FORCE" ] || fail "" "" "지원하지 않는 OS입니다: $OS_NAME. 지원: Ubuntu 22.04·24.04·26.04, Debian 12·13, RHEL·Rocky Linux·AlmaLinux 9. 그래도 진행하려면 --force를 붙이세요(패키지 설치는 건너뜀)."
  warn "지원하지 않는 OS($OS_NAME)지만 --force로 진행합니다"
fi
[ -n "$HAVE_SYSTEMD" ] || [ -n "$LOCAL" ] || warn "systemd가 돌지 않습니다(컨테이너 등). 타이머(sweep, 사용량 수집)는 설치하지 않습니다"
# The admin: an existing person (uid 1000-59999, a login shell), or a new name by wa-account's rule.
if [ -n "$LOCAL" ]; then
  note "이 PC의 계정: $LOCAL (내 PC 전용 설정: 계정·그룹·공유 폴더·SSH는 건드리지 않습니다)"
elif pwline=$(getent passwd "$ADMIN"); then
  a_uid=$(cut -d: -f3 <<< "$pwline") a_shell=$(cut -d: -f7 <<< "$pwline")
  if ! [[ "$a_uid" =~ ^[0-9]+$ ]] || [ "$a_uid" -lt 1000 ] || [ "$a_uid" -ge 60000 ] || [ -z "$a_shell" ] \
    || [[ "$a_shell" == */nologin || "$a_shell" == */false ]]; then
    fail "" "" "$ADMIN은 사람이 로그인하는 계정이 아닙니다(uid $a_uid, 셸 ${a_shell:-없음}). 서비스 계정은 관리자로 쓸 수 없습니다. 사람 계정을 쓰거나, 없는 이름을 주면 새로 만듭니다."
  fi
  note "관리자 계정: $ADMIN (있음)"
else
  [[ "$ADMIN" =~ $NAME_RE ]] || fail "" "" "새로 만들 계정의 이름은 영문 소문자로 시작하고 소문자·숫자·_ 2~32자여야 합니다(- 는 안 됨): $ADMIN"
  ! getent group "$ADMIN" >/dev/null || fail "" "" "같은 이름의 그룹 $ADMIN이 이미 있어 계정을 만들 수 없습니다. 다른 이름을 쓰거나 그 그룹을 정리하세요."
  note "관리자 계정: $ADMIN (새로 만듦)"
fi
# No downgrade: an older bundle than the installed one would put back older tools, template and hooks.
NEW_REL=$(rel_of "$here/VERSION" || true) OLD_REL=$(rel_of "$WA/VERSION" || true)
if [ -n "$NEW_REL" ] && [ -n "$OLD_REL" ] && [ "$NEW_REL" != "$OLD_REL" ] \
  && [ "$(printf '%s\n%s\n' "$NEW_REL" "$OLD_REL" | sort -V | head -n 1)" = "$NEW_REL" ]; then
  [ -n "$FORCE" ] || fail "" "" "이 서버에는 묶음 $OLD_REL이 설치되어 있는데 이 묶음은 더 오래된 $NEW_REL입니다. 최신 묶음($RELEASES_URL)을 받아 실행하세요. 일부러 되돌리려면 --force를 붙이세요."
  warn "설치된 $OLD_REL보다 오래된 묶음 $NEW_REL을 --force로 설치합니다"
fi
[ -z "$NEW_REL" ] || note "묶음: $NEW_REL${OLD_REL:+ (설치된 것: $OLD_REL)}"
[ "$ST" = warn ] || ST=done

# --- 2 ---
step 2 패키지
if [ -z "$FAMILY" ]; then
  warn "지원하지 않는 OS라 패키지 설치를 건너뜁니다. 직접 설치하세요: tmux git curl python3 ca-certificates (btop은 선택)"
elif [ "$FAMILY" = debian ]; then
  APT=(env NEEDRESTART_MODE=l DEBIAN_FRONTEND=noninteractive apt-get)
  missing=()
  for p in tmux git curl python3 ca-certificates xz-utils; do deb_has "$p" || missing+=("$p"); done
  updated=''
  if [ ${#missing[@]} -eq 0 ]; then skip "tmux git curl python3 ca-certificates xz-utils"
  else run "${APT[@]}" update; updated=1; run "${APT[@]}" install -y "${missing[@]}"; fi
  if deb_has btop; then skip btop
  elif { [ -n "$updated" ] || try_run "${APT[@]}" update; } && try_run "${APT[@]}" install -y btop; then :
  else warn "btop을 설치하지 못했습니다(선택: 없으면 도구 > btop만 안 됩니다). 기록: $LOG"; fi
else
  missing=()
  for p in tmux git curl python3 ca-certificates xz tar; do rpm_has "$p" || missing+=("$p"); done
  if [ ${#missing[@]} -eq 0 ]; then skip "tmux git curl python3 ca-certificates xz tar"
  else run dnf install -y "${missing[@]}"; fi
  if rpm_has btop; then skip btop
  else
    epel=''
    if rpm_has epel-release; then epel=1
    elif try_run dnf install -y epel-release; then epel=1
    elif [ "$OS_ID" = rhel ] && try_run dnf install -y "$EPEL_RPM"; then epel=1
    fi
    if [ -z "$epel" ]; then
      warn "EPEL을 켜지 못해 btop을 건너뜁니다(선택: 없으면 도구 > btop만 안 됩니다). RHEL은 구독을 등록하고(subscription-manager register) https://docs.fedoraproject.org/en-US/epel/ 안내대로 EPEL을 켠 뒤 다시 실행하세요"
    elif ! try_run dnf install -y btop; then
      warn "btop을 설치하지 못했습니다(선택: 없으면 도구 > btop만 안 됩니다). 기록: $LOG"
    fi
  fi
fi

# --- 3 ---
if [ -z "$LOCAL" ]; then
step 3 그룹
for g in workshare wa-user wa-admin; do
  if getent group "$g" >/dev/null; then skip "그룹 $g"; else run groupadd -f "$g"; fi
done
fi

# --- 4 ---
step 4 폴더
if [ -n "$LOCAL" ]; then :   # no shared folder for one person
elif [ -d "$SHARE" ]; then
  read -r m o g < <(meta "$SHARE")
  if [ "$m" = 3770 ] && [ "$o" = root ] && [ "$g" = workshare ]; then skip "$SHARE (root:workshare 3770)"
  else warn "$SHARE가 이미 있어 권한($o:$g $m)을 그대로 둡니다. 기본으로 바꾸려면: sudo chown root:workshare /srv/share && sudo chmod 3770 /srv/share"; fi
else run install -d -o root -g workshare -m 3770 "$SHARE"; fi
# /srv/work-all: written as root only when root owns it and nothing in the way is a symlink (a symlink would
# lead root's writes into another folder). One owned by a person is theirs: tools/publish.sh fills it.
WA_MINE=1
if [ -L "$WA" ]; then
  fail "" "" "$WA가 심볼릭 링크라 root로 쓰지 않습니다. 누가 만들었는지 확인하고 지운 뒤 다시 실행하세요."
elif [ -d "$WA" ]; then
  read -r m o g < <(meta "$WA")
  if [ "$o" != root ]; then
    WA_MINE=''
    warn "$WA는 $o 계정 것이라 건드리지 않습니다(그 계정이 tools/publish.sh로 agent·훅을 올리는 서버). agent·훅 단계도 건너뜁니다"
  elif [ "$m" = 755 ]; then skip "$WA"
  else run chmod 0755 "$WA"; fi
else run install -d -o root -g root -m 0755 "$WA"; fi
if [ -n "$WA_MINE" ]; then
  for p in "$WA/hook" "$WA/agent" "$WA/release" "$WA/VERSION" "${HOOK_FILES[@]/#/$WA/hook/}"; do
    [ ! -L "$p" ] || fail "" "" "$p가 심볼릭 링크라 root로 쓰지 않습니다. 누가 만들었는지 확인하고 지운 뒤 다시 실행하세요."
  done
  for d in hook agent release; do
    [ -d "$WA/$d" ] || continue
    read -r m o g < <(meta "$WA/$d")
    [ "$o" = root ] || fail "" "" "$WA/$d의 주인이 $o라 root로 쓰지 않습니다. 확인한 뒤 sudo chown -R root:root $WA/$d 로 바꾸거나 지우고 다시 실행하세요."
  done
  for d in hook release; do
    if [ -d "$WA/$d" ]; then skip "$WA/$d"; else run install -d -o root -g root -m 0755 "$WA/$d"; fi
  done
fi

# --- 5 ---
step 5 "tmux 설정과 work"
install_managed() {   # install_managed <bundle file> <system path> <mode>
  local src=$1 dst=$2 mode=$3
  if [ ! -e "$dst" ]; then run install -o root -g root -m "$mode" "$src" "$dst"
  elif cmp -s "$src" "$dst"; then skip "$dst"
  elif has_marker "$dst"; then run install -o root -g root -m "$mode" "$src" "$dst"
  elif [ -n "$REPLACE" ]; then
    run cp -p "$dst" "$dst.bak-$NOW_TS"
    run install -o root -g root -m "$mode" "$src" "$dst"
    note "원래 파일은 $dst.bak-$NOW_TS"
  else warn "$dst에 '$MARKER' 줄이 없어(직접 만든 파일) 그대로 둡니다. work-all 것으로 바꾸려면 --replace-tmux-conf를 붙여 다시 실행하세요(원래 파일은 .bak-<시각>으로 남김)"; fi
}
install_managed "$here/tmux.conf" "$R/etc/tmux.conf" 0644
install_managed "$here/work" "$R/usr/local/bin/work" 0755

# --- 6 ---
step 6 "agent·훅"
put_file() {   # put_file <bundle file> <dest>: 0644, through a temp file of root's in the same folder
  if cmp -s "$1" "$2"; then skip "$2"; return 0; fi
  tmp_in "${2%/*}" -f
  run install -o root -g root -m 0644 "$1" "$TMP_NAME"
  run mv -fT "$TMP_NAME" "$2"
}
if [ -z "$WA_MINE" ]; then
  warn "$WA는 사람 계정 것이라 agent·훅·VERSION을 넣지 않습니다. 그 계정이 tools/publish.sh로 올립니다"
else
  # The template as published: the bundle's agent/, the site's own files over it, folders 755 and files 644.
  stage=$(mktemp -d); TMPS+=("$stage")
  cp -RP "$here/agent/." "$stage/"
  if [ -d "$SITE" ] && [ ! -L "$SITE" ]; then cp -RP "$SITE/." "$stage/"; note "사이트 설정을 덮었습니다: $SITE"; fi
  find "$stage" -type d -exec chmod 755 {} +
  find "$stage" -type f -exec chmod 644 {} +
  if [ -d "$WA/agent" ] && diff -rq "$stage" "$WA/agent" >/dev/null 2>&1; then skip "$WA/agent"
  else
    # Replaced as a whole through a temp folder of root's next to it.
    tmp_in "$WA" -d
    run cp -RP "$stage/." "$TMP_NAME/"
    run chmod 0755 "$TMP_NAME"
    run rm -rf "$WA/agent"
    run mv -T "$TMP_NAME" "$WA/agent"
  fi
  for f in "${HOOK_FILES[@]}"; do put_file "$here/$f" "$WA/hook/$f"; done
  if [ -f "$here/VERSION" ]; then put_file "$here/VERSION" "$WA/VERSION"
  else warn "VERSION 파일이 없어(번들이 아니라 저장소에서 실행) $WA/VERSION은 쓰지 않습니다"; fi
fi

if [ -n "$LOCAL" ]; then
# --- 7 (local) ---
# The notify hook and the status line of the account, installed as that account from the copy in /srv/work-all/hook
# (the root-only bundle copy is not readable by it).
step 7 "알림 훅과 상태 줄"
hook_dir=$WA/hook
if [ -z "$DRY" ] && [ ! -f "$hook_dir/install-notify-hook.sh" ]; then
  fail "" "" "$hook_dir/install-notify-hook.sh가 없습니다. 앞 단계(agent·훅)가 끝나지 않았습니다. 같은 명령을 다시 실행하세요."
fi
[ -n "$DRY" ] || command -v runuser >/dev/null || fail "" "" "runuser 명령이 없어 $LOCAL 계정으로 훅을 설치하지 못합니다(util-linux 패키지)."
# The same work folders as wa-account's home_setup (idempotent).
run runuser -u "$LOCAL" -- sh -c 'umask 027 && cd "$1" && mkdir -p project outbox inbox screenshots && chmod 0750 project outbox inbox screenshots' sh "$LOCAL_HOME"
run runuser -u "$LOCAL" -- env HOME="$LOCAL_HOME" bash "$hook_dir/install-notify-hook.sh"
else
# --- 7 ---
step 7 "관리자 계정"
ask_password() {
  if [ -z "$DRY" ] && [ ! -t 0 ]; then
    fail "" "" "$ADMIN의 비밀번호를 물어야 하는데 터미널이 아닙니다. ssh 터미널에서 직접 실행하세요."
  fi
  note "$ADMIN 계정의 비밀번호를 정하세요(같은 값을 두 번 입력)."
  run_tty passwd "$ADMIN"
  run rm -f "$PENDING/$ADMIN"
}
if getent passwd "$ADMIN" >/dev/null; then
  gs=" $(id -nG "$ADMIN") "
  need=()
  for g in wa-admin workshare; do [[ "$gs" == *" $g "* ]] || need+=("$g"); done
  if [ ${#need[@]} -eq 0 ]; then skip "$ADMIN (wa-admin, workshare)"
  else run usermod -aG "$(IFS=,; echo "${need[*]}")" "$ADMIN"; fi
  # A password still to be set: the run that made the account stopped at passwd.
  [ ! -f "$PENDING/$ADMIN" ] || ask_password
else
  run useradd -m -K HOME_MODE=0750 -s /bin/bash -G workshare,wa-admin "$ADMIN"
  home=$R/home/$ADMIN
  [ -n "$DRY" ] || home=$(getent passwd "$ADMIN" | cut -d: -f6)
  for d in project outbox inbox screenshots; do run install -d -o "$ADMIN" -g "$ADMIN" -m 0750 "$home/$d"; done
  run install -d -m 0700 "$PENDING"
  run touch "$PENDING/$ADMIN"
  ask_password
fi

# --- 8 ---
step 8 "계정 관리"
run bash "$here/install-admin.sh" "$ADMIN"
[ -n "$HAVE_SYSTEMD" ] || warn "systemd가 없어 24시간 잠금 sweep 타이머 없이 설치했습니다"

# --- 9 ---
step 9 "사용량 수집"
unit=$R/etc/systemd/system/wa-usage.service
uenv=()
if [ ${#SHARED[@]} -gt 0 ]; then uenv+=("WA_USAGE_SHARED=${SHARED[*]}")
elif [ -f "$unit" ]; then
  # Rerun without --shared-login: the shared logins (and left-out accounts) set up before stay.
  v=$(grep -m1 '^ExecStart=' "$unit" | grep -oE -- '--shared-login [^ ]+' | cut -d' ' -f2 | tr '\n' ' ' || true)
  uenv+=("WA_USAGE_SHARED=${v% }")
  [ -z "$v" ] || note "공용 AI 로그인은 그대로 둡니다: ${v% }"
fi
if [ -f "$unit" ]; then
  v=$(grep -m1 '^ExecStart=' "$unit" | grep -oE -- '--exclude [^ ]+' | cut -d' ' -f2 | tr '\n' ' ' || true)
  uenv+=("WA_USAGE_EXCLUDE=${v% }")
fi
if [ ${#uenv[@]} -gt 0 ]; then run env "${uenv[@]}" bash "$here/install-usage.sh"; else run bash "$here/install-usage.sh"; fi
[ -n "$HAVE_SYSTEMD" ] || warn "systemd가 없어 1분마다 도는 타이머 없이 설치했습니다"

# --- 10 ---
step 10 "SSH 비밀번호 로그인"
DROP=$R/etc/ssh/sshd_config.d/01-work-all.conf
sshd_value() {   # sshd_value <effective config> <key>
  awk -v k="$2" 'tolower($1) == k { print tolower($2); exit }' <<< "$1"
}
sshd_eff=''
if ! command -v sshd >/dev/null; then
  warn "sshd(openssh-server)가 없습니다. 사용자는 ssh로 접속하므로 설치하세요"
else
  if ! sshd_eff=$(sshd -T 2> "$OUT") && grep -q 'privilege separation directory' "$OUT"; then
    # Socket-activated ssh (Ubuntu 24.04) leaves /run/sshd out until the first login.
    run install -d -m 0755 "$R/run/sshd"
    sshd_eff=$(sshd -T 2> "$OUT") || true
  fi
  if [ -z "$sshd_eff" ]; then
    warn "sshd -T로 SSH 설정을 읽지 못했습니다: $(tail -n 1 "$OUT")"
  else
    global="$(sshd_value "$sshd_eff" passwordauthentication)/$(sshd_value "$sshd_eff" kbdinteractiveauthentication)"
    if [[ "$global" == *yes* ]]; then skip "SSH 비밀번호 로그인이 모든 계정에 켜져 있음"
    elif [ "$(sshd_pw_for "$ADMIN")" = yes ]; then skip "SSH 비밀번호 로그인이 work-all 계정에 켜져 있음"
    elif [ -z "$ALLOW_PW" ]; then
      warn "SSH 비밀번호 로그인이 꺼져 있습니다. 계정 관리로 만든 계정은 처음에 관리자가 받은 처음 비밀번호로 로그인해 새 비밀번호를 정하므로 이대로는 접속하지 못합니다. work-all 계정에만 켜려면 --allow-password-login을 붙여 다시 실행하세요"
    elif ! grep -Eiq '^[[:space:]]*Include[[:space:]].*sshd_config\.d' "$R/etc/ssh/sshd_config" 2>/dev/null; then
      warn "/etc/ssh/sshd_config에 sshd_config.d를 읽는 Include 줄이 없어 켜지 못했습니다. sshd_config 끝에 Match Group wa-user,wa-admin 블록으로 PasswordAuthentication yes를 넣고 sshd를 다시 읽게 하세요"
    else
      # Only for the work-all accounts (wa-user: made by 계정 관리, wa-admin: their admins); the others keep the
      # global setting, which is checked to stay as it was. Match all ends the block for what follows.
      write_file "$DROP" 0644 "# Written by work-all bootstrap.sh --allow-password-login: password login for the work-all accounts only
# (groups wa-user and wa-admin), whose first login uses the initial password from 설정 > 계정 관리.
# Every other account keeps the global setting.
Match Group wa-user,wa-admin
	PasswordAuthentication yes
	KbdInteractiveAuthentication yes
Match all
"
      undo() {   # undo <command or ''> <exit code> <reason> [output]: the drop-in goes again, then the failure
        local keep
        keep=$(mktemp); TMPS+=("$keep"); cp "$OUT" "$keep"
        run rm -f "$DROP"
        fail "$1" "$2" "$3 그래서 $DROP를 다시 지웠습니다(SSH 설정은 그대로입니다)." "${4:+$keep}"
      }
      rc=0; try_run sshd -t || rc=$?
      [ "$rc" -eq 0 ] || undo "sshd -t" "$rc" "sshd가 새 설정을 받아들이지 않았습니다. 위 출력을 보고 sshd_config를 고치세요." out
      after=$(sshd -T 2>/dev/null || true)
      after="$(sshd_value "$after" passwordauthentication)/$(sshd_value "$after" kbdinteractiveauthentication)"
      if [ "$after" != "$global" ]; then
        undo "" "" "새 설정이 work-all 계정 밖의 비밀번호 로그인까지 바꿨습니다(전 $global, 후 $after)."
      elif [ "$(sshd_pw_for "$ADMIN")" != yes ]; then
        undo "" "" "새 설정을 넣어도 $ADMIN(wa-admin)의 비밀번호 로그인이 켜지지 않았습니다(sshd -T -C user=$ADMIN). 먼저 읽히는 Match 블록이나 설정이 막고 있는지 확인하세요."
      fi
      if [ -n "$HAVE_SYSTEMD" ]; then run systemctl try-reload-or-restart "$SSH_SVC"
      else warn "systemd가 없어 sshd를 다시 읽게 하지 못했습니다. sshd를 직접 다시 시작하세요"; fi
      note "비밀번호 로그인을 work-all 계정(wa-user, wa-admin 그룹)에만 켰습니다. 다른 계정은 그대로입니다"
    fi
  fi
fi

# --- 11 ---
step 11 SELinux
if command -v selinuxenabled >/dev/null && selinuxenabled; then
  labels=()
  for p in "$R"/usr/local/sbin/wa-* "$R/usr/local/bin/work" "$R/etc/tmux.conf" "$R"/etc/systemd/system/wa-* \
    "$WA" "$R/etc/sudoers.d/wa-account" "$DROP"; do
    [ -z "$DRY" ] && [ ! -e "$p" ] || labels+=("$p")
  done
  [ ${#labels[@]} -eq 0 ] || run restorecon -R "${labels[@]}"
  # Only the folder itself: what is in /srv/share is the people's files.
  run restorecon "$SHARE"
else skip "SELinux가 꺼져 있거나 없습니다"; fi
fi   # not --local

# --- 12 ---
step 12 요약
ST=done
finish_step
host=$(hostname -I 2>/dev/null | awk '{print $1}' || true)
[ -n "$host" ] || host=$(hostname 2>/dev/null || echo '이 서버')
echo
for ((i = 1; i < N; i++)); do
  case "${RES_ST[i]:-}" in done) s=완료 ;; skip) s=건너뜀 ;; warn) s=경고 ;; *) s=- ;; esac
  [ -n "${RES_NAME[i]:-}" ] || continue
  printf '  %s  [%d/%d] %s\n' "$s" "$i" "$N" "${RES_NAME[i]:-}"
  [ -z "${RES_NOTE[i]:-}" ] || printf '          %s\n' "${RES_NOTE[i]}"
done
if [ -n "$LOCAL" ]; then
  echo
  echo "내 PC 전용(로컬) 설정을 마쳤습니다. 계정: $LOCAL (알림 훅과 상태 줄은 $LOCAL 홈에 들어갔습니다)"
  echo "다시 실행하면 새 번들로 업데이트합니다(계정과 데이터는 건드리지 않음). 기록: $LOG"
  exit 0
fi
cat <<EOF

다음 할 일
  1. 관리자 PC에 work-all을 설치합니다: $RELEASES_URL/download/work-all-Setup.exe 를 받아 실행
  2. work-all에서 이 서버($host)에 $ADMIN 계정으로 접속합니다(그룹이 붙도록 새로 로그인)
  3. 설정 > 계정 관리에서 사용자 계정을 만듭니다(처음 비밀번호는 1234이고, 첫 로그인 때 새 비밀번호로 바꿈)
SSH 비밀번호 로그인은 --allow-password-login으로 켤 때 work-all 계정(wa-user, wa-admin 그룹)에만 켜집니다.
접속·명령 기록(선택, 도구 > 접속·명령 기록)을 쓰려면 나중에:
EOF
if [ "$LIKE" = rhel ]; then
  echo "  sudo bash $ORIG_HERE/install-audit.sh <기록할 계정>...      (RHEL은 auditd가 기본으로 있습니다)"
else
  echo "  sudo NEEDRESTART_MODE=l apt-get install -y auditd     (먼저 auditd 설치)"
  echo "  sudo bash $ORIG_HERE/install-audit.sh <기록할 계정>..."
fi
echo
echo "다시 실행하면 새 번들로 업데이트합니다(계정과 데이터는 건드리지 않음). 기록: $LOG"
