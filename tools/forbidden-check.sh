#!/usr/bin/env bash
# Forbidden-string check, the forbidden part of tools/lint.ps1 in a portable form (the release workflow on
# Linux, a pre-commit or pre-release check by hand):
#   tools/forbidden-check.sh [--list FILE] [--commits REV]                  the tracked files (+ commit messages)
#   tools/forbidden-check.sh [--list FILE] --dir PATH... [--skip-dir NAME]... [--file PATH]...
#                                                                            built files instead (release assets)
# The strings come from FILE (default tools/forbidden.txt, not in git): one per line, fixed strings, ASCII
# letters case-insensitive, blank lines ignored. Files are read as bytes (LC_ALL=C, grep -a), so non-UTF-8
# text and files with NUL bytes are searched too; a UTF-16 file (BOM) is searched after decoding to UTF-8.
# Images and archives (.png .zip .gz ...) are skipped. --commits adds the message of every commit reachable
# from REV after the baseline in tools/forbidden-baseline (messages pushed before the list named them stay;
# pushed history is not rewritten), or of every one with --all-commits. A hit prints the path:line or "commit <sha>", never the string or the line, so the list does not
# leak into logs; in GitHub Actions each hit is an ::error:: annotation too.
# Exit: 0 clean, 1 hits or something that could not be searched, 2 usage or no list.
set -euo pipefail
export LC_ALL=C
here=$(pwd)
LIST='' REV='' ALL=''
DIRS=() FILES=() SKIPS=()
abs() { case "$1" in /*) printf '%s' "$1" ;; *) printf '%s/%s' "$here" "$1" ;; esac; }
while [ $# -gt 0 ]; do
  case "$1" in
    --list) LIST=$(abs "${2:?--list FILE}"); shift 2 ;;
    --commits) REV=${2:?--commits REV}; shift 2 ;;
    --all-commits) ALL=1; shift ;;
    --dir) DIRS+=("$(abs "${2:?--dir PATH}")"); shift 2 ;;
    --file) FILES+=("$(abs "${2:?--file PATH}")"); shift 2 ;;
    --skip-dir) SKIPS+=("${2:?--skip-dir NAME}"); shift 2 ;;
    *) echo "usage: tools/forbidden-check.sh [--list FILE] [--commits REV [--all-commits]] | [--dir PATH]... [--skip-dir NAME]... [--file PATH]..." >&2; exit 2 ;;
  esac
done
cd "$(dirname "$0")/.."
[ -n "$LIST" ] || LIST=$PWD/tools/forbidden.txt
[ -f "$LIST" ] || { echo "forbidden-check: no list at $LIST" >&2; exit 2; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
pat=$tmp/patterns
# An empty pattern would match every line: trimmed, blank lines dropped.
tr -d '\r' < "$LIST" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | { grep -v '^$' || true; } > "$pat"
[ -s "$pat" ] || { echo "forbidden-check: $LIST has no strings" >&2; exit 2; }

hits=0 problems=0
# GitHub annotation escaping: properties (file=) and the message have their own reserved characters.
esc_msg() { local s=${1//%/%25}; s=${s//$'\r'/%0D}; printf '%s' "${s//$'\n'/%0A}"; }
esc_prop() { local s; s=$(esc_msg "$1"); s=${s//:/%3A}; printf '%s' "${s//,/%2C}"; }
hit() {   # hit <where> [file line]
  hits=$((hits + 1))
  echo "forbidden string: $1"
  [ -n "${GITHUB_ACTIONS:-}" ] || return 0
  if [ $# -ge 3 ]; then echo "::error file=$(esc_prop "$2"),line=$3::$(esc_msg "forbidden string found in $1")"
  else echo "::error::$(esc_msg "forbidden string found in $1")"; fi
}
problem() {   # something that could not be searched: never counted as clean
  problems=$((problems + 1))
  echo "forbidden-check: $1" >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error::$(esc_msg "forbidden-check: $1")"
}

# grep_lines <file> <shown name> [annotation path]: one hit per matching line.
grep_lines() {
  local f=$1 name=$2 ann=${3:-} src=$1 out rc=0 n
  # UTF-16 (a BOM): decoded first, or its ASCII strings would hide between NUL bytes.
  case "$(head -c 2 -- "$f" | od -An -tx1 | tr -d ' \n')" in
    fffe|feff)
      if ! iconv -f UTF-16 -t UTF-8 -- "$f" > "$tmp/utf16" 2>/dev/null; then problem "$name is UTF-16 and could not be decoded (iconv)"; return 0; fi
      src=$tmp/utf16 ;;
  esac
  # Only the line numbers leave grep (a matched line may hold NUL bytes); pipefail keeps grep's exit code.
  out=$(grep -n -i -F -a -f "$pat" -- "$src" | cut -d: -f1) || rc=$?
  # 0: hits, 1: none; anything else is an error, not a clean file.
  if [ "$rc" -gt 1 ]; then problem "could not search $name (grep exit $rc)"; return 0; fi
  [ -n "$out" ] || return 0
  while IFS= read -r n; do
    if [ -n "$ann" ]; then hit "$name:$n" "$ann" "$n"; else hit "$name:$n"; fi
  done <<< "$out"
}
skipped() { case "${1,,}" in *.ico|*.png|*.jpg|*.jpeg|*.gif|*.webp|*.zip|*.gz|*.tgz|*.xz|*.7z|*.woff|*.woff2|*.ttf) return 0 ;; esac; return 1; }

files=0
if [ ${#DIRS[@]} -eq 0 ] && [ ${#FILES[@]} -eq 0 ]; then
  listed=$(git ls-files --full-name -- "$LIST" 2>/dev/null || true)
  while IFS= read -r -d '' f; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    [ "$f" != "$listed" ] && [ "$f" != tools/forbidden.txt ] || continue
    ! skipped "$f" || continue
    files=$((files + 1))
    grep_lines "$f" "$f" "$f"
  done < <(git ls-files -z)
else
  prune=()
  for s in ${SKIPS[@]+"${SKIPS[@]}"}; do prune+=(-name "$s" -o); done
  [ ${#prune[@]} -eq 0 ] || unset 'prune[${#prune[@]}-1]'   # the last -o
  for d in ${DIRS[@]+"${DIRS[@]}"}; do
    [ -d "$d" ] || { problem "no folder $d"; continue; }
    while IFS= read -r -d '' f; do
      [ "$f" != "$LIST" ] || continue
      ! skipped "$f" || continue
      files=$((files + 1))
      grep_lines "$f" "${f#"$here"/}"
    done < <(if [ ${#prune[@]} -gt 0 ]; then find "$d" -type d \( "${prune[@]}" \) -prune -o -type f -print0; else find "$d" -type f -print0; fi)
  done
  for f in ${FILES[@]+"${FILES[@]}"}; do
    [ -f "$f" ] || { problem "no file $f"; continue; }
    files=$((files + 1))
    grep_lines "$f" "${f#"$here"/}"
  done
fi

commits=0 range=$REV
if [ -n "$REV" ]; then
  if [ -z "$ALL" ] && [ -f tools/forbidden-baseline ]; then
    base=$(grep -v '^#' tools/forbidden-baseline | tr -d '[:space:]')
    [[ "$base" =~ ^[0-9a-f]{40}$ ]] || { echo "forbidden-check: tools/forbidden-baseline must hold one commit SHA" >&2; exit 2; }
    git cat-file -e "$base^{commit}" 2>/dev/null || { echo "forbidden-check: baseline $base is not in this clone (fetch the full history)" >&2; exit 2; }
    range="$base..$REV"
  fi
  revs=$(git rev-list "$range") || { echo "forbidden-check: git rev-list $range failed" >&2; exit 2; }
  while IFS= read -r c; do
    [ -n "$c" ] || continue
    commits=$((commits + 1))
    msg=$(git log -1 --format=%B "$c") || { problem "could not read the message of $c"; continue; }
    # No `git log | grep -q`: under pipefail an early grep exit fails git log and hides the hit.
    rc=0; grep -i -F -a -f "$pat" <<< "$msg" > /dev/null || rc=$?
    if [ "$rc" -eq 0 ]; then hit "commit $c (its message)"
    elif [ "$rc" -gt 1 ]; then problem "could not search the message of $c (grep exit $rc)"; fi
  done <<< "$revs"
fi

summary="forbidden-check: $files files${REV:+, $commits commit messages ($range)}, $hits hits"
[ "$problems" -eq 0 ] || summary+=", $problems not searchable"
echo "$summary"
[ "$hits" -eq 0 ] && [ "$problems" -eq 0 ]
