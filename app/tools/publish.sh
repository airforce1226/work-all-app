#!/usr/bin/env bash
# Publishes dist/release (from tools/build-win.sh) to the release folders the app reads over ssh:
#   /srv/work-all/release             the default (lib/update.js), readable by every account (a shared admin one too)
#   /srv/share/.work-all-app/release  the default before it, readable by every account in group workshare
#   ~/.work-all-app/release           the default of builds before that, so they can still update
# and puts the notify hook installer in /srv/share/.work-all-app/hook for the other accounts, and the site's
# deploy settings (tools/site/deploy.json, not in git) in /srv/work-all/site/deploy.json.
# `publish.sh <dir>` publishes to that one folder only. `publish.sh --mac` publishes the Mac bundle
# (dist/release-darwin-arm64, from tools/build-mac-update.sh) to /srv/work-all/release/darwin-arm64 only.
# The tarball goes first and manifest.json last, each through a temp name and rename, so a PC never sees
# a manifest whose tarball is missing or half written. Only this account can write the shared copies
# (folders 2755, files 644): a build is code every PC runs.
set -euo pipefail
cd "$(dirname "$0")/.."
SHARED=/srv/share/.work-all-app
REL=dist/release
BUILDER=tools/build-win.sh
if [ "${1:-}" = --mac ]; then REL=dist/release-darwin-arm64; BUILDER=tools/build-mac-update.sh; fi
[ -f "$REL/manifest.json" ] || { echo "no $REL/manifest.json: run $BUILDER first" >&2; exit 1; }
file=$(node -p "require('./$REL/manifest.json').file")
build=$(node -p "require('./$REL/manifest.json').build")

put() {
  local dest=$1
  mkdir -p "$dest"
  cp "$REL/$file" "$dest/.$file.tmp" && chmod 644 "$dest/.$file.tmp" && mv "$dest/.$file.tmp" "$dest/$file"
  cp "$REL/manifest.json" "$dest/.manifest.json.tmp" && chmod 644 "$dest/.manifest.json.tmp" && mv "$dest/.manifest.json.tmp" "$dest/manifest.json"
  # Keep the three newest bundles: a PC may still be downloading the previous one.
  ls -1t "$dest"/app-*.tar.gz | tail -n +4 | xargs -r rm -f
  echo "published $build to $dest"
}

shared() {
  mkdir -p "$SHARED/release" "$SHARED/hook"
  chmod 2755 "$SHARED" "$SHARED/release" "$SHARED/hook"
  put "$SHARED/release"
  for f in install-notify-hook.sh toast-log.py statusline.py share-claude.py; do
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
  for f in install-notify-hook.sh toast-log.py statusline.py share-claude.py; do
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
