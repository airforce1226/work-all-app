#!/usr/bin/env bash
# Builds, on Linux, the Mac (Apple Silicon) update bundle from the staged app with the darwin node-pty prebuild:
#   dist/release-darwin-arm64/app-<build>-darwin-arm64.tar.gz
#   dist/release-darwin-arm64/manifest.json
# tools/publish.sh --mac puts them in the release folders' darwin-arm64 subfolder (lib/update.js). The first
# install on a Mac is the .app from tools/build-mac.sh, which runs on the Mac itself.
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(uname -s)" = Linux ] || { echo "tools/build-mac-update.sh runs on Linux (GNU tar); on a Mac use tools/build-mac.sh" >&2; exit 1; }
TAG=darwin-arm64
ELECTRON=$(node -p "require('./package.json').devDependencies.electron")
BUILD=$(date -u +%Y%m%d%H%M%S)
STAGE=dist/stage/app
REL=dist/release-$TAG

bash tools/stage.sh "$TAG" "$BUILD"

rm -rf "$REL"
mkdir -p "$REL"
file="app-$BUILD-$TAG.tar.gz"
tar -czf "$REL/$file" --owner=0 --group=0 -C "$STAGE" .
size=$(stat -c %s "$REL/$file")
sha=$(sha256sum "$REL/$file" | cut -d' ' -f1)
printf '{ "build": %s, "file": "%s", "sha256": "%s", "size": %s, "electron": "%s" }\n' \
  "$BUILD" "$file" "$sha" "$size" "${ELECTRON%%.*}" > "$REL/manifest.json"
ls -la "$REL"
