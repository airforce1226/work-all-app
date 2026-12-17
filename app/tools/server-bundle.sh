#!/usr/bin/env bash
# Builds the server bundle, what a bare server needs to become a work-all work server:
#   tools/server-bundle.sh <version> [out dir]     -> <out dir, default dist>/work-all-server.tar.gz
#   tools/server-bundle.sh --mobile <version> [out dir]   -> also includes the Linux build host's Node runtime
#                                                         and the mobile worker for install-gate.sh
# One top folder work-all-server/ with bootstrap.sh, work, tmux.conf, the installers, wa-account, wa-gate, wa-usage,
# wa-audit, the notify hook files, agent/ (the generic template only: server/agent.site is the site's own and
# never goes in) and VERSION ("layout=1" and "release=<version>"; work-all reads /srv/work-all/VERSION and
# compares layout). Reproducible: sorted names, owner 0:0, scripts 755 and everything else 644, every mtime
# the last commit's (or SOURCE_DATE_EPOCH), gzip without a name or time. Prints the sha256 as a SHA256SUMS line.
# The same tree without the tarball, for the app to carry (tools/stage.sh, the local setup runs its bootstrap.sh):
#   tools/server-bundle.sh --dir <path> <version>   -> <path>/ holds what work-all-server/ holds (replaced if present)
#   tools/server-bundle.sh --list [version]         -> the files of that tree, one relative path per line
# On the server:  tar xzf work-all-server.tar.gz && sudo bash work-all-server/bootstrap.sh --admin <account>
set -euo pipefail
cd "$(dirname "$0")/.."
usage() { echo "usage: tools/server-bundle.sh [--mobile] <version> [out dir] | [--mobile] --dir <path> <version> | [--mobile] --list [version]" >&2; exit 2; }
mobile=0
if [ "${1:-}" = --mobile ]; then mobile=1; shift; fi
mode=tar; treedir=
case "${1:-}" in
  --dir) mode=dir; treedir=${2:-}; [ -n "$treedir" ] || usage; shift 2 ;;
  --list) mode=list; shift; set -- "${1:-0}" ;;
esac
version=${1:-}
[[ "$version" =~ ^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$ ]] || usage
out=${2:-dist}
SRC=../server
SCRIPTS=(bootstrap.sh work install-admin.sh install-usage.sh install-audit.sh install-notify-hook.sh install-gate.sh
  install-company-model.sh install-shared-login.sh wa-account wa-gate wa-usage wa-audit wa-company-model wa-shared-login)
DATA=(tmux.conf toast-log.py statusline.py codex_fallback.py work-all-company-model.service work-all-company-model.socket
  wa-shared-login.service wa-shared-login.timer)
epoch=${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct 2>/dev/null || echo 0)}

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
top=$stage/work-all-server
mkdir -p "$top"
for f in "${SCRIPTS[@]}" "${DATA[@]}"; do cp "$SRC/$f" "$top/$f"; done
cp -r "$SRC/agent" "$top/agent"
find "$top/agent" \( -name __pycache__ -o -name '*.pyc' -o -name '.*.swp' \) -prune -exec rm -rf {} +
if [ "$mobile" = 1 ]; then
  [ -f lib/mobile-server.js ] || { echo "mobile-server.js is missing from the app source" >&2; exit 1; }
  tag=$(node -p 'process.platform + "-" + process.arch')
  case "$tag" in linux-x64|linux-arm64) ;; *) echo "build the mobile runtime on the target Linux architecture" >&2; exit 1 ;; esac
  runtime=$top/mobile-runtime
  mkdir -p "$runtime/bin" "$runtime/app/renderer" "$runtime/app/node_modules/"{@lydell,@xterm}
  executable=$(node -p 'process.execPath')
  cp -L "$executable" "$runtime/bin/node"
  node_license=$(dirname "$executable")/../LICENSE
  if [ -f "$node_license" ]; then cp "$node_license" "$runtime/NODE-LICENSE"; fi
  cp -R lib "$runtime/app/lib"
  cp renderer/{assistant,common}.js "$runtime/app/renderer/"
  cp -R "node_modules/@lydell/node-pty-$tag" node_modules/@lydell/node-pty "$runtime/app/node_modules/@lydell/"
  cp -R node_modules/@xterm/headless "$runtime/app/node_modules/@xterm/"
  cp -R node_modules/ws "$runtime/app/node_modules/"
fi
printf 'layout=1\nrelease=%s\n' "$version" > "$top/VERSION"
find "$top" -type d -exec chmod 755 {} +
find "$top" -type f -exec chmod 644 {} +
for f in "${SCRIPTS[@]}"; do chmod 755 "$top/$f"; done
if [ "$mobile" = 1 ]; then
  chmod 755 "$runtime/bin/node"
  find "$runtime" -type f -name spawn-helper -exec chmod 755 {} +
fi

if [ "$mode" = list ]; then (cd "$top" && find . -type f | sed 's|^\./||' | LC_ALL=C sort); exit 0; fi
if [ "$mode" = dir ]; then rm -rf "$treedir"; mkdir -p "$(dirname "$treedir")"; cp -Rp "$top" "$treedir"; exit 0; fi

mkdir -p "$out"
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$epoch" --format=gnu -C "$stage" -cf - work-all-server \
  | gzip -9n > "$out/.work-all-server.tar.gz.tmp"
mv "$out/.work-all-server.tar.gz.tmp" "$out/work-all-server.tar.gz"
(cd "$out" && sha256sum work-all-server.tar.gz)
