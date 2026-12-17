#!/usr/bin/env bash
# Publishes dist/release (from tools/build-win.sh) to the release folders the app reads over ssh:
#   /srv/work-all/release             the default (lib/update.js), readable by every account (a shared admin one too)
#   /srv/share/.work-all-app/release  the default before it, readable by every account in group workshare
#   ~/.work-all-app/release           the default of builds before that, so they can still update
# and puts the notify hook installer in /srv/share/.work-all-app/hook for the other accounts, and the site's
# deploy settings (tools/site/deploy.json, not in git) in /srv/work-all/site/deploy.json.
# `publish.sh <dir>` publishes to that one folder only. `publish.sh --mac` publishes the Mac bundle
# (dist/release-darwin-arm64, from tools/build-mac-update.sh) to /srv/work-all/release/darwin-arm64 only.
# `publish.sh --installer [<dest>]` publishes the newest dist/work-all-Setup-<build>.exe (WA_DIST overrides dist) to
# <dest>/installer (default /srv/work-all/release/installer): the exe through a temp name and rename, installer.json
# {build, file, size, sha256} last, and only the two newest exes are kept.
# An internal build's tarball is checked first when tools/site/no-server.txt exists (tools/check-no-server.sh): a
# hit, or a tarball the check cannot unpack, stops before anything is published.
# The tarball goes first, then manifest.json.sig (tools/sign-manifest.js; required for an internal build's dist/release,
# which PCs outside the company read through AI Flow) and manifest.json last, each through a temp name and rename, so a PC never sees
# a manifest whose tarball is missing or half written. Only this account can write the shared copies
# (folders 2755, files 644): a build is code every PC runs.
set -euo pipefail
cd "$(dirname "$0")/.."
SHARED=/srv/share/.work-all-app
REL=dist/release
if [ "${1:-}" = --installer ]; then
  DIST=${WA_DIST:-dist}
  exe=$(ls -1 "$DIST"/work-all-Setup-*.exe 2>/dev/null | sort | tail -n 1 || true)
  [ -n "$exe" ] || { echo "no $DIST/work-all-Setup-*.exe: run tools/build-win.sh --full first" >&2; exit 1; }
  dest=${2:-/srv/work-all/release}/installer
  mkdir -p "$dest"
  name=$(basename "$exe"); ibuild=${name#work-all-Setup-}; ibuild=${ibuild%.exe}
  cp "$exe" "$dest/.$name.tmp" && chmod 644 "$dest/.$name.tmp" && mv "$dest/.$name.tmp" "$dest/$name"
  isize=$(stat -c %s "$dest/$name"); isha=$(sha256sum "$dest/$name" | cut -d' ' -f1)
  printf '{ "build": "%s", "file": "%s", "size": %s, "sha256": "%s" }\n' "$ibuild" "$name" "$isize" "$isha" > "$dest/.installer.json.tmp"
  chmod 644 "$dest/.installer.json.tmp" && mv "$dest/.installer.json.tmp" "$dest/installer.json"
  # Keep the two newest installers.
  ls -1 "$dest"/work-all-Setup-*.exe | sort | head -n -2 | xargs -r rm -f
  echo "published installer $ibuild to $dest"
  exit 0
fi
BUILDER=tools/build-win.sh
if [ "${1:-}" = --mac ]; then REL=dist/release-darwin-arm64; BUILDER=tools/build-mac-update.sh; fi
[ -f "$REL/manifest.json" ] || { echo "no $REL/manifest.json: run $BUILDER first" >&2; exit 1; }
file=$(node -p "require('./$REL/manifest.json').file")
build=$(node -p "require('./$REL/manifest.json').build")
if [ "$REL" = dist/release ] && [ -f tools/site/edition.json ] && [ ! -f "$REL/manifest.json.sig" -o "$REL/manifest.json.sig" -ot "$REL/manifest.json" ]; then
  echo "no current $REL/manifest.json.sig: run $BUILDER again (it signs the manifest)" >&2; exit 1
fi
if [ -f tools/site/no-server.txt ]; then
  bash tools/check-no-server.sh tools/site/no-server.txt "$REL/$file" || { echo "not published: $REL/$file failed the no-server check" >&2; exit 1; }
fi

put() {
  local dest=$1
  mkdir -p "$dest"
  cp "$REL/$file" "$dest/.$file.tmp" && chmod 644 "$dest/.$file.tmp" && mv "$dest/.$file.tmp" "$dest/$file"
  if [ -f "$REL/manifest.json.sig" ]; then
    cp "$REL/manifest.json.sig" "$dest/.manifest.json.sig.tmp" && chmod 644 "$dest/.manifest.json.sig.tmp" && mv "$dest/.manifest.json.sig.tmp" "$dest/manifest.json.sig"
  fi
  cp "$REL/manifest.json" "$dest/.manifest.json.tmp" && chmod 644 "$dest/.manifest.json.tmp" && mv "$dest/.manifest.json.tmp" "$dest/manifest.json"
  # Keep the three newest bundles: a PC may still be downloading the previous one.
  ls -1t "$dest"/app-*.tar.gz | tail -n +4 | xargs -r rm -f
  echo "published $build to $dest"
}

shared() {
  mkdir -p "$SHARED/release" "$SHARED/hook"
  chmod 2755 "$SHARED" "$SHARED/release" "$SHARED/hook"
  put "$SHARED/release"
  for f in install-notify-hook.sh toast-log.py statusline.py share-claude.py codex_fallback.py; do
    cp "../server/$f" "$SHARED/hook/.$f.tmp" && chmod 644 "$SHARED/hook/.$f.tmp" && mv "$SHARED/hook/.$f.tmp" "$SHARED/hook/$f"
  done
  echo "hook installer: bash $SHARED/hook/install-notify-hook.sh"
}

if [ "${1:-}" = --mac ]; then
  [ -w /srv/work-all/release ] || { echo "/srv/work-all/release is not writable" >&2; exit 1; }
  put /srv/work-all/release/darwin-arm64; chmod 755 /srv/work-all/release/darwin-arm64
  exit
fi
if [ "${1:-}" = --shared ]; then shared; exit; fi
if [ $# -gt 0 ]; then put "$1"; exit; fi
# A shell started before this account joined workshare lacks the group: run the shared part through sg.
if [ -w /srv/share ]; then shared
elif sg workshare -c 'test -w /srv/share' 2>/dev/null; then sg workshare -c "bash '$PWD/tools/publish.sh' --shared"
else echo "warning: /srv/share is not writable (group workshare); published to the home folder only" >&2
fi
put "$HOME/.work-all-app/release"
# Made once by an admin: sudo install -d -o <this account> -m 755 /srv/work-all
if [ -w /srv/work-all ]; then
  put /srv/work-all/release; chmod 755 /srv/work-all/release
  # The hook installer too: accounts outside workshare (a shared admin one) cannot read the shared copy.
  mkdir -p /srv/work-all/hook && chmod 755 /srv/work-all/hook
  for f in install-notify-hook.sh toast-log.py statusline.py share-claude.py codex_fallback.py; do
    cp "../server/$f" "/srv/work-all/hook/.$f.tmp" && chmod 644 "/srv/work-all/hook/.$f.tmp" && mv "/srv/work-all/hook/.$f.tmp" "/srv/work-all/hook/$f"
  done
  # 설정 > AI agent runs agent/setup.sh in each account: replaced as a whole through a temp folder.
  rm -rf /srv/work-all/.agent.tmp && cp -r ../server/agent /srv/work-all/.agent.tmp
  # The site's own files (team rules naming its hosts and services, not in git) replace the generic ones.
  [ ! -d ../server/agent.site ] || cp -r ../server/agent.site/. /srv/work-all/.agent.tmp/
  find /srv/work-all/.agent.tmp -type d -exec chmod 755 {} + && find /srv/work-all/.agent.tmp -type f -exec chmod 644 {} +
  rm -rf /srv/work-all/agent && mv /srv/work-all/.agent.tmp /srv/work-all/agent
  # The site's deploy settings (not in git), which the app reads from here in the tmux mode (lib/site.js).
  if [ -f tools/site/deploy.json ]; then
    node -e 'require("./lib/site").parse(require("fs").readFileSync(process.argv[1], "utf8"))' tools/site/deploy.json
    mkdir -p /srv/work-all/site && chmod 755 /srv/work-all/site
    cp tools/site/deploy.json /srv/work-all/site/.deploy.json.tmp && chmod 644 /srv/work-all/site/.deploy.json.tmp \
      && mv /srv/work-all/site/.deploy.json.tmp /srv/work-all/site/deploy.json
    echo "site deploy settings: /srv/work-all/site/deploy.json"
  fi
else echo "warning: /srv/work-all is not writable; accounts outside workshare do not get this build" >&2
fi
