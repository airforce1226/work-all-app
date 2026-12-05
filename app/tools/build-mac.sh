#!/usr/bin/env bash
# Builds, on an Apple Silicon Mac, the app for a first install there (installed Macs update from the bundle of
# tools/build-mac-update.sh):
#   dist/mac/work-all.app                          Electron's macOS runtime + the app, ad-hoc signed
#   dist/work-all-<build>-darwin-arm64.zip and .dmg
# --install also puts it in ~/Applications (quit work-all first). The Electron zip is SHA-256 checked against
# the release's SHASUMS256.txt; tools/stage.sh stages the app. Ad-hoc signing (codesign -s -) is enough on the
# Mac that built it; another Mac needs a Developer ID signature and notarization.
set -euo pipefail
cd "$(dirname "$0")/.."
INSTALL=0
case "${1:-}" in
  '') ;;
  --install) INSTALL=1 ;;
  *) echo "usage: tools/build-mac.sh [--install]" >&2; exit 2 ;;
esac
[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || { echo "tools/build-mac.sh runs on an Apple Silicon Mac" >&2; exit 1; }

ELECTRON=$(node -p "require('./package.json').devDependencies.electron")
BUILD=$(date -u +%Y%m%d%H%M%S)
CACHE=dist/cache
OUT=dist/mac
APP=$OUT/work-all.app
PLIST=$APP/Contents/Info.plist
NAME="work-all-$BUILD-darwin-arm64"
mkdir -p "$CACHE"

zipname="electron-v$ELECTRON-darwin-arm64.zip"
base="https://github.com/electron/electron/releases/download/v$ELECTRON"
[ -f "$CACHE/$zipname" ] || curl -fsSL --retry 2 -o "$CACHE/$zipname" "$base/$zipname"
curl -fsSL --retry 2 -o "$CACHE/SHASUMS256-$ELECTRON.txt" "$base/SHASUMS256.txt"
want=$(grep -E " \*?$zipname\$" "$CACHE/SHASUMS256-$ELECTRON.txt" | cut -d' ' -f1 || true)
got=$(shasum -a 256 "$CACHE/$zipname" | cut -d' ' -f1)
[ -n "$want" ] && [ "$want" = "$got" ] || { echo "electron zip hash mismatch ($got, want $want)" >&2; rm -f "$CACHE/$zipname"; exit 1; }

# 1. the app, staged once (with the darwin node-pty prebuild)
bash tools/stage.sh darwin-arm64 "$BUILD"

# 2. the bundle: Electron.app renamed, the app in Resources/app. The executable and the helper apps keep
# Electron's names (Electron finds its helpers by them); the name shown in Finder and the Dock is work-all.
rm -rf "$OUT"
mkdir -p "$OUT"
ditto -x -k "$CACHE/$zipname" "$OUT"
mv "$OUT/Electron.app" "$APP"
rm -f "$APP/Contents/Resources/default_app.asar"
ditto dist/stage/app "$APP/Contents/Resources/app"
pb() { /usr/libexec/PlistBuddy -c "$1" "$PLIST"; }
pb "Set :CFBundleName work-all"
pb "Set :CFBundleDisplayName work-all" 2>/dev/null || pb "Add :CFBundleDisplayName string work-all"
pb "Set :CFBundleIdentifier io.github.airforce1226.work-all"
pb "Set :CFBundleShortVersionString $(node -p "require('./package.json').version")"
pb "Set :CFBundleVersion $BUILD"
pb "Set :CFBundleIconFile work-all.icns"

# The icon: the 256 px PNG inside assets/work-all.ico, in the sizes an .icns holds.
ICONSET=$OUT/work-all.iconset
mkdir -p "$ICONSET"
node -e '
const fs = require("fs"), d = fs.readFileSync(process.argv[1]);
let best = null;
for (let i = 0; i < d.readUInt16LE(4); i++) {
  const e = 6 + 16 * i, w = d[e] || 256, size = d.readUInt32LE(e + 8), off = d.readUInt32LE(e + 12);
  const png = d.subarray(off, off + size);
  if (png.subarray(1, 4).toString() === "PNG" && (!best || w > best.w)) best = { w, png };
}
if (!best) throw new Error("no PNG image in " + process.argv[1]);
fs.writeFileSync(process.argv[2], best.png);' assets/work-all.ico "$OUT/icon.png"
for s in 16 32 128 256; do
  sips -z "$s" "$s" "$OUT/icon.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  d=$((s * 2))
  [ "$d" -gt 256 ] || sips -z "$d" "$d" "$OUT/icon.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/work-all.icns"
rm -rf "$ICONSET" "$OUT/icon.png"

# 3. ad-hoc signature: the native modules first (the deep pass seals them only as resources), then the bundle.
find "$APP/Contents/Resources/app" -type f \( -name '*.node' -o -name spawn-helper \) -exec codesign --force --sign - {} \;
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP"
echo "signed (ad-hoc): $APP"

# 4. zip and dmg (the dmg with an Applications link to drag onto)
rm -f dist/work-all-*-darwin-arm64.zip dist/work-all-*-darwin-arm64.dmg
ditto -c -k --keepParent "$APP" "dist/$NAME.zip" || { echo "ditto could not zip $APP" >&2; exit 1; }
DMG=$OUT/dmg
mkdir -p "$DMG"
ditto "$APP" "$DMG/work-all.app"
ln -s /Applications "$DMG/Applications"
# hdiutil fails now and then with "Resource busy" (seen on GitHub's macOS runners, after a scan of the fresh
# files): tried up to five times, its own message shown each time.
for try in 1 2 3 4 5; do
  if hdiutil create -volname work-all -srcfolder "$DMG" -ov -format UDZO "dist/$NAME.dmg"; then break; fi
  [ "$try" -lt 5 ] || { echo "hdiutil create failed five times" >&2; exit 1; }
  echo "hdiutil create failed (try $try of 5); again in 10 s" >&2
  sleep 10
done
rm -rf "$DMG"
ls -la "dist/$NAME.zip" "dist/$NAME.dmg"

# 5. --install: replaces ~/Applications/work-all.app
if [ "$INSTALL" = 1 ]; then
  DEST="$HOME/Applications/work-all.app"
  if pgrep -f "$DEST/Contents/MacOS/" >/dev/null; then echo "work-all is running from $DEST: quit it and run again" >&2; exit 1; fi
  mkdir -p "$HOME/Applications"
  rm -rf "$DEST"
  ditto "$APP" "$DEST"
  codesign --verify --deep --strict "$DEST"
  echo "installed: $DEST (build $BUILD)"
fi
