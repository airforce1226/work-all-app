#!/usr/bin/env bash
# Takes the in-house IPA that the company Mac (the ios.yml enterprise job on the self-hosted runner) built, when the
# GitHub artifact cannot carry it (the account's artifact storage quota). Run only as the forced command of the Mac's
# own key in this account's ~/.ssh/authorized_keys:
#   restrict,command="<checkout>/app/tools/receive-ipa.sh" ssh-ed25519 AAAA… workall-ipa
# The Mac sends "<run id> <run number>" as its command and the IPA on stdin. The file lands in
#   ~/.local/share/work-all/ipa-inbox/<run id>/work-all-<run number>.ipa
# and nothing is published: publish-ipa.sh <run id> checks the run and the IPA exactly as for an artifact, and
# publishing still needs the user's go. Prints the file's sha256 for the Mac to compare. The newest three runs stay.
set -euo pipefail
umask 077
INBOX=${WORKALL_IPA_INBOX:-$HOME/.local/share/work-all/ipa-inbox}
MAX=$((300 * 1024 * 1024))
read -r run build extra <<< "${SSH_ORIGINAL_COMMAND:-}" || true
[[ "${run:-}" =~ ^[0-9]{1,20}$ && "${build:-}" =~ ^[0-9]{1,9}$ && -z "${extra:-}" ]] \
  || { echo "usage: <run id> <run number>, the IPA on stdin" >&2; exit 2; }
mkdir -p "$INBOX"
tmp=$(mktemp "$INBOX/.recv.XXXXXX")
trap 'rm -f "$tmp"' EXIT
head -c $((MAX + 1)) > "$tmp"
size=$(stat -c %s "$tmp")
[ "$size" -gt 0 ] || { echo "empty IPA" >&2; exit 1; }
[ "$size" -le "$MAX" ] || { echo "IPA larger than 300 MB" >&2; exit 1; }
# An IPA is a zip: refuse anything else before it takes a name.
[ "$(head -c 2 "$tmp")" = PK ] || { echo "not a zip file" >&2; exit 1; }
mkdir -p "$INBOX/$run"
mv "$tmp" "$INBOX/$run/work-all-$build.ipa"
trap - EXIT
ls -1t "$INBOX" | grep -E '^[0-9]+$' | tail -n +4 | sed "s|^|$INBOX/|" | xargs -r rm -rf
sha256sum "$INBOX/$run/work-all-$build.ipa" | cut -d' ' -f1
