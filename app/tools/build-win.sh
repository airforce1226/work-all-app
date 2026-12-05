#!/usr/bin/env bash
# Builds, on Linux, from one staged app (with build.json):
#   dist/release/app-<build>.tar.gz   app only, for auto-update (tools/publish.sh puts it on the server)
#   dist/release/manifest.json
# and with --full, for a first install on a new PC (installed PCs update from the bundle above):
#   dist/work-all-app-win32-x64.zip   full package: Electron Windows runtime + the app
#   dist/work-all-Setup-<build>.exe   installer, when makensis is installed
# The Electron zip is SHA-256 checked against the release's SHASUMS256.txt; tools/stage.sh stages the app.
set -euo pipefail
cd "$(dirname "$0")/.."
FULL=0
case "${1:-}" in
  '') ;;
  --full) FULL=1 ;;
  *) echo "usage: tools/build-win.sh [--full]" >&2; exit 2 ;;
esac

ELECTRON=$(node -p "require('./package.json').devDependencies.electron")
BUILD=$(date -u +%Y%m%d%H%M%S)
CACHE=dist/cache
STAGE=dist/stage/app
OUT=dist/work-all-app-win32-x64
REL=dist/release
mkdir -p "$CACHE"

zipname="electron-v$ELECTRON-win32-x64.zip"
if [ "$FULL" = 1 ]; then
  base="https://github.com/electron/electron/releases/download/v$ELECTRON"
  [ -f "$CACHE/$zipname" ] || curl -fsSL --retry 2 -o "$CACHE/$zipname" "$base/$zipname"
  curl -fsSL --retry 2 -o "$CACHE/SHASUMS256-$ELECTRON.txt" "$base/SHASUMS256.txt"
  want=$(grep " \*\?$zipname\$" "$CACHE/SHASUMS256-$ELECTRON.txt" | cut -d' ' -f1)
  got=$(sha256sum "$CACHE/$zipname" | cut -d' ' -f1)
  [ -n "$want" ] && [ "$want" = "$got" ] || { echo "electron zip hash mismatch ($got, want $want)" >&2; rm -f "$CACHE/$zipname"; exit 1; }
fi

# 1. the app, staged once (with the win32 node-pty prebuild)
bash tools/stage.sh win32-x64 "$BUILD"

# 2. full package (--full)
if [ "$FULL" = 1 ]; then
rm -rf "$OUT" "$OUT.zip"
python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$CACHE/$zipname" "$OUT"
mv "$OUT/electron.exe" "$OUT/work-all.exe"
rm -f "$OUT/resources/default_app.asar"
# Only the Korean and English UI strings of Chromium are needed (saves ~40 MB).
find "$OUT/locales" -name '*.pak' ! -name 'ko.pak' ! -name 'en-US.pak' -delete
cp -r "$STAGE" "$OUT/resources/app"
python3 - "$OUT" <<'EOF'
import os, sys, zipfile
root = sys.argv[1]
with zipfile.ZipFile(root + '.zip', 'w', zipfile.ZIP_DEFLATED) as z:
    for d, _, files in os.walk(root):
        for f in files:
            p = os.path.join(d, f)
            z.write(p, os.path.relpath(p, os.path.dirname(root)))
EOF
fi

# 3. update bundle
rm -rf "$REL"
mkdir -p "$REL"
tar -czf "$REL/app-$BUILD.tar.gz" --owner=0 --group=0 -C "$STAGE" .
size=$(stat -c %s "$REL/app-$BUILD.tar.gz")
sha=$(sha256sum "$REL/app-$BUILD.tar.gz" | cut -d' ' -f1)
printf '{ "build": %s, "file": "app-%s.tar.gz", "sha256": "%s", "size": %s, "electron": "%s" }\n' \
  "$BUILD" "$BUILD" "$sha" "$size" "${ELECTRON%%.*}" > "$REL/manifest.json"

# 4. installer (NSIS, --full), when makensis is installed on the build host
if [ "$FULL" = 1 ]; then
  rm -f dist/work-all-Setup-*.exe
  if command -v makensis >/dev/null 2>&1; then
    # WA_PUBLISHER (optional): the publisher shown in Settings > Apps; plain text only (it goes into an NSIS string).
    pub=()
    if [ -n "${WA_PUBLISHER:-}" ]; then
      [[ "$WA_PUBLISHER" =~ ^[^\"\$\\\`]{1,64}$ ]] && [[ "$WA_PUBLISHER" != *$'\n'* ]] || { echo "WA_PUBLISHER: up to 64 characters without quotes, \$, \\ or backquotes" >&2; exit 1; }
      pub=("-DPUBLISHER=$WA_PUBLISHER")
    fi
    makensis -V2 -DSRC="$PWD/$OUT" -DOUT="$PWD/dist/work-all-Setup-$BUILD.exe" -DBUILD="$BUILD" "${pub[@]}" tools/installer.nsi
  fi
  ls -la "$OUT.zip" dist/work-all-Setup-*.exe 2>/dev/null || true
fi
ls -la "$REL"
