#!/usr/bin/env bash
# check-no-server.sh <list> <path>...
# An internal build must not carry the work server's address or keys. <list> holds one fixed string per line
# (blank lines and lines starting with # are skipped). Each <path> is searched for every string: a folder
# recursively, a .tar.gz/.tgz/.zip unpacked first (also when found inside a folder or another archive, 3 levels), any other file as it is.
# An archive that cannot be unpacked, or a path that cannot be read, exits 2. A hit prints "list line N: <file>" and the script exits 1. The string itself is never printed.
set -euo pipefail
[ $# -ge 2 ] || { echo "usage: check-no-server.sh <list> <path>..." >&2; exit 2; }
list=$1; shift
[ -f "$list" ] || { echo "check-no-server: no list $list" >&2; exit 2; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
n=0
roots=()
# unpack <file> <depth>: unpack into its own folder under $work, then unpack archives found inside it (depth <= 3).
# A failed unpack is an error (exit 2): a packed archive would hide the strings from grep.
unpack() {
  local f=$1 depth=$2 d a
  n=$((n + 1)); d="$work/$n"; mkdir -p "$d"
  case "$f" in
    *.tar.gz|*.tgz) tar -xzf "$f" -C "$d" 2>/dev/null || { echo "cannot unpack $f" >&2; exit 2; } ;;
    *.zip) python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$f" "$d" 2>/dev/null || { echo "cannot unpack $f" >&2; exit 2; } ;;
  esac
  roots+=("$d")
  if [ "$depth" -lt 3 ]; then
    while IFS= read -r a; do unpack "$a" $((depth + 1)); done < <(find "$d" -type f \( -name '*.tar.gz' -o -name '*.tgz' -o -name '*.zip' \))
  fi
}
for p in "$@"; do
  [ -e "$p" ] || { echo "check-no-server: no such path $p" >&2; exit 2; }
  roots+=("$p")
  if [ -f "$p" ]; then
    case "$p" in *.tar.gz|*.tgz|*.zip) unpack "$p" 1 ;; esac
  else
    while IFS= read -r a; do unpack "$a" 1; done < <(find "$p" -type f \( -name '*.tar.gz' -o -name '*.tgz' -o -name '*.zip' \))
  fi
done
bad=0; i=0
while IFS= read -r line || [ -n "$line" ]; do
  i=$((i + 1))
  line=${line%$'\r'}
  case "$line" in ''|'#'*) continue ;; esac
  for r in "${roots[@]}"; do
    out=$(grep -rlaF -e "$line" -- "$r" 2>/dev/null) && rc=0 || rc=$?
    [ "$rc" -le 1 ] || { echo "check-no-server: cannot read $r" >&2; exit 2; }
    while IFS= read -r hit; do
      [ -n "$hit" ] || continue
      echo "list line $i: ${hit#"$work"/}"
      bad=1
    done <<< "$out"
  done
done < "$list"
[ "$bad" = 0 ] || { echo "check-no-server: the package carries the work server's address or keys" >&2; exit 1; }
