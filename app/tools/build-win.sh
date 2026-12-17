#!/usr/bin/env bash
# Builds, on Linux, from one staged app (with build.json):
#   dist/release/app-<build>.tar.gz   app only, for auto-update (tools/publish.sh puts it on the server)
#   dist/release/manifest.json      ("edition": "internal" in an internal build)
#   dist/release/manifest.json.sig  an internal build's only (tools/site/edition.json): its Ed25519 signature
#                                   (tools/sign-manifest.js), for updates through AI Flow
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

# The release signing key (tools/release-key.sh makes it; never in git). Only an internal build has the site channel
# that PCs outside the company take through AI Flow, so only it is signed, and its manifest says "edition": "internal"
# (the app refuses a relayed manifest without it): a public build is never signed, whatever keys this host has. The
# key (0600) and lib/release-key.js's public key are checked before the long steps (sign-manifest.js --check).
SIGNKEY=${WA_RELEASE_SIGNING_KEY:-$HOME/.config/work-all/release-signing.pem}
SIGN=0
EDITION_FIELD=
if [ -f tools/site/edition.json ]; then
  SIGN=1
  EDITION_FIELD=', "edition": "internal"'
  WA_RELEASE_SIGNING_KEY="$SIGNKEY" node tools/sign-manifest.js --check
fi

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

# An internal build (tools/site/edition.json) must not carry the work server's address or keys: tools/site/no-server.txt
# lists them (one per line, not in git) and is required. The check runs on the stage folder, the update bundle, the
# full package folder and its zip, all before makensis: the installer is a solid lzma stream grep cannot read, so it is
# built only from a checked folder. A hit stops the build (it prints the list line and the file, never the value).
NOSERVER=
if [ -f tools/site/edition.json ]; then
  [ -f tools/site/no-server.txt ] || { echo "internal build: tools/site/no-server.txt is missing (the work server's address and keys that must not be in the package)" >&2; exit 1; }
  NOSERVER=tools/site/no-server.txt
  bash tools/check-no-server.sh "$NOSERVER" "$STAGE"
fi

# 2. full package (--full). An installer left from an earlier run goes first, so a failed run leaves none.
if [ "$FULL" = 1 ]; then
rm -f dist/work-all-Setup-*.exe
rm -rf "$OUT" "$OUT.zip"
python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$CACHE/$zipname" "$OUT"
mv "$OUT/electron.exe" "$OUT/work-all.exe"
rm -f "$OUT/resources/default_app.asar"
# Only the Korean and English UI strings of Chromium are needed (saves ~40 MB).
find "$OUT/locales" -name '*.pak' ! -name 'ko.pak' ! -name 'en-US.pak' -delete
cp -r "$STAGE" "$OUT/resources/app"
[ -z "$NOSERVER" ] || bash tools/check-no-server.sh "$NOSERVER" "$OUT"
python3 - "$OUT" <<'EOF'
import os, sys, zipfile
root = sys.argv[1]
with zipfile.ZipFile(root + '.zip', 'w', zipfile.ZIP_DEFLATED) as z:
    for d, _, files in os.walk(root):
        for f in files:
            p = os.path.join(d, f)
            z.write(p, os.path.relpath(p, os.path.dirname(root)))
EOF
[ -z "$NOSERVER" ] || bash tools/check-no-server.sh "$NOSERVER" "$OUT.zip"
fi

# 3. update bundle
rm -rf "$REL"
mkdir -p "$REL"
tar -czf "$REL/app-$BUILD.tar.gz" --owner=0 --group=0 -C "$STAGE" .
[ -z "$NOSERVER" ] || bash tools/check-no-server.sh "$NOSERVER" "$REL/app-$BUILD.tar.gz"
size=$(stat -c %s "$REL/app-$BUILD.tar.gz")
sha=$(sha256sum "$REL/app-$BUILD.tar.gz" | cut -d' ' -f1)
printf '{ "build": %s, "file": "app-%s.tar.gz", "sha256": "%s", "size": %s, "electron": "%s"%s }\n' \
  "$BUILD" "$BUILD" "$sha" "$size" "${ELECTRON%%.*}" "$EDITION_FIELD" > "$REL/manifest.json"
[ "$SIGN" = 0 ] || WA_RELEASE_SIGNING_KEY="$SIGNKEY" node tools/sign-manifest.js "$REL/manifest.json"

# 4. installer (NSIS, --full), when makensis is installed on the build host; built from the folder checked above
if [ "$FULL" = 1 ]; then
  if command -v makensis >/dev/null 2>&1; then
    # WA_PUBLISHER (optional): the publisher shown in Settings > Apps; plain text only (it goes into an NSIS string).
    pub=()
    if [ -n "${WA_PUBLISHER:-}" ]; then
      [[ "$WA_PUBLISHER" =~ ^[^\"\$\\\`]{1,64}$ ]] && [[ "$WA_PUBLISHER" != *$'\n'* ]] || { echo "WA_PUBLISHER: up to 64 characters without quotes, \$, \\ or backquotes" >&2; exit 1; }
      pub=("-DPUBLISHER=$WA_PUBLISHER")
    fi
    makensis -V2 -DSRC="$PWD/$OUT" -DOUT="$PWD/dist/work-all-Setup-$BUILD.exe" -DBUILD="$BUILD" "${pub[@]}" tools/installer.nsi \
      || { rm -f "dist/work-all-Setup-$BUILD.exe"; exit 1; }
  fi
  ls -la "$OUT.zip" dist/work-all-Setup-*.exe 2>/dev/null || true
fi
ls -la "$REL"
