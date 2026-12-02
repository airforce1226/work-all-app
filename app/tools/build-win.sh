#!/usr/bin/env bash
# Builds, on Linux, from one staged app (with build.json):
#   dist/release/app-<build>.tar.gz   app only, for auto-update (tools/publish.sh puts it on the server)
#   dist/release/manifest.json
# and with --full, for a first install on a new PC (installed PCs update from the bundle above):
#   dist/work-all-app-win32-x64.zip   full package: Electron Windows runtime + the app
#   dist/work-all-Setup-<build>.exe   installer, when makensis is installed
# The Electron zip is SHA-256 checked against the release's SHASUMS256.txt; the win32 node-pty prebuild
# comes from `npm pack`, which checks the registry integrity hash.
set -euo pipefail
cd "$(dirname "$0")/.."
FULL=0
case "${1:-}" in
  '') ;;
  --full) FULL=1 ;;
  *) echo "usage: tools/build-win.sh [--full]" >&2; exit 2 ;;
esac

ELECTRON=$(node -p "require('./package.json').devDependencies.electron")
PTY=$(node -p "require('./package.json').dependencies['@lydell/node-pty']")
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

ptytgz="lydell-node-pty-win32-x64-$PTY.tgz"
[ -f "$CACHE/$ptytgz" ] || (cd "$CACHE" && npm pack --silent "@lydell/node-pty-win32-x64@$PTY" >/dev/null)

# 1. the app, staged once
rm -rf dist/stage
mkdir -p "$STAGE/node_modules/@xterm" "$STAGE/node_modules/@lydell/node-pty-win32-x64"
cp -r package.json boot.js main.js preload.js lib renderer assets "$STAGE/"
# The site's deploy settings (lib/site.js: names, pipeline variables, project list) are not in git: embedded
# from tools/site/deploy.json when the build host has it (the main checkout), else {} (a public build).
mkdir -p "$STAGE/site"
if [ -f tools/site/deploy.json ]; then
  node -e 'require("./lib/site").parse(require("fs").readFileSync(process.argv[1], "utf8"))' tools/site/deploy.json
  cp tools/site/deploy.json "$STAGE/site/deploy.json"
  echo "embedded the site deploy settings (tools/site/deploy.json)"
else
  echo '{}' > "$STAGE/site/deploy.json"
fi
# The default update channel (lib/update.js channelOf), also not in git: tools/site/update.json
# {"channel":"server"} makes an internal build whose PCs update from the work server until they pick another;
# without it a build updates from GitHub.
if [ -f tools/site/update.json ]; then
  node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).channel; if (c !== "server" && c !== "github") throw new Error("tools/site/update.json: channel must be server or github")' tools/site/update.json
  cp tools/site/update.json "$STAGE/site/update.json"
  echo "default update channel: $(node -p 'require("./tools/site/update.json").channel')"
fi
# The edition (lib/edition.js), not in git either: tools/site/edition.json {"edition":"internal", "server", "gate",
# "sso"?} makes an internal build (first run: SSO or 관리자에게 계정 요청, the server fixed); without it the build
# is external (the setup screen asks for a server). It holds the gate's private key: never publish such a build
# outside the team.
if [ -f tools/site/edition.json ]; then
  node -e 'const e = require("./lib/edition").parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(`edition: ${e.edition}${e.server ? " (" + e.server.host + ", sso " + (e.sso ? "on" : "off") + ")" : ""}`)' tools/site/edition.json
  cp tools/site/edition.json "$STAGE/site/edition.json"
  chmod 600 "$STAGE/site/edition.json"
fi
cp -r node_modules/@xterm/xterm node_modules/@xterm/addon-fit "$STAGE/node_modules/@xterm/"
cp -r node_modules/@lydell/node-pty "$STAGE/node_modules/@lydell/"
# Markdown preview and 폰 연결's QR code: only the browser bundles the page loads.
for f in markdown-it/dist/markdown-it.min.js dompurify/dist/purify.min.js @highlightjs/cdn-assets/highlight.min.js \
         @highlightjs/cdn-assets/styles/github-dark.min.css qrcode-generator/dist/qrcode.js; do
  mkdir -p "$STAGE/node_modules/$(dirname "$f")" && cp "node_modules/$f" "$STAGE/node_modules/$f"
done
# Remote desktop tabs: the two IronRDP browser modules (the rdp one carries its wasm inline) with their package.json
# (name, version, licence), and ws, which the local RDCleanPath proxy (lib/rdpproxy.js) requires.
for f in @devolutions/iron-remote-desktop/iron-remote-desktop.js @devolutions/iron-remote-desktop/package.json \
         @devolutions/iron-remote-desktop-rdp/iron-remote-desktop-rdp.js @devolutions/iron-remote-desktop-rdp/package.json; do
  mkdir -p "$STAGE/node_modules/$(dirname "$f")" && cp "node_modules/$f" "$STAGE/node_modules/$f"
done
cp -r node_modules/ws "$STAGE/node_modules/"
tar xzf "$CACHE/$ptytgz" -C "$STAGE/node_modules/@lydell/node-pty-win32-x64" --strip-components=1
find "$STAGE/node_modules" -name '*.pdb' -delete
node -e 'const [f, build, electron] = process.argv.slice(1);
require("fs").writeFileSync(f, JSON.stringify({ build: Number(build), electron }) + "\n");' \
  "$STAGE/build.json" "$BUILD" "${ELECTRON%%.*}"
# 업데이트 내역 (lib/changes.js): the plain-Korean notes of release-notes.json (checked; a bad note stops the
# build) and the build published before this one (the server's release, else the last one built here), for a
# PC that last ran a build which did not record itself. A feat/fix/perf commit made after release-notes.json
# last changed is named as a warning: users only see what the notes say.
PREV=$(node -p 'const fs = require("fs"); let b = 0; for (const f of ["/srv/work-all/release/manifest.json", "dist/release/manifest.json"]) { try { b = JSON.parse(fs.readFileSync(f, "utf8")).build; if (b) break; } catch {} } b || 0')
node -e '
const fs = require("fs");
const file = JSON.parse(fs.readFileSync("release-notes.json", "utf8"));
const bad = require("./lib/changes").check(file);
if (bad.length) { console.error("release-notes.json:\n  " + bad.join("\n  ")); process.exit(1); }
fs.writeFileSync(process.argv[1], JSON.stringify({ prevBuild: Number(process.argv[2]) || null, notes: file.notes }) + "\n");
console.log(`changes: ${file.notes.length} notes, previous build ${process.argv[2]}`);' "$STAGE/changes.json" "$PREV"
NOTES_AT=$(git log -1 --format=%ct -- release-notes.json 2>/dev/null || true)
if [ -n "$NOTES_AT" ]; then
  UNNOTED=$(git log --no-merges --since="@$((NOTES_AT + 1))" --format='%h %s' -- . | grep -E '^[0-9a-f]+ (feat|fix|perf)(\([^)]*\))?!?:' | cut -c1-100 || true)
  [ -z "$UNNOTED" ] || printf 'warning: release-notes.json has no note for these (users will not see them):\n%s\n' "$UNNOTED"
fi
# Every file the app loads from its own folder (require('./...'), path.join(__dirname, ...)) must be staged,
# except the site files only a build host's tools/site gives (a public build has neither; the app reads them in a try).
node -e '
const fs = require("fs"), path = require("path"), stage = process.argv[1];
const optional = new Set(["site/edition.json", "site/update.json"]);
const missing = [];
for (const f of ["main.js", "boot.js", ...fs.readdirSync("lib").map((x) => "lib/" + x)]) {
  const src = fs.readFileSync(f, "utf8"), dir = path.dirname(f);
  for (const m of src.matchAll(/require\(\x27(\.{1,2}\/[^\x27]+)\x27\)/g)) {
    const rel = path.join(dir, m[1]);
    if (![rel, rel + ".js"].some((x) => fs.existsSync(path.join(stage, x)))) missing.push(f + " -> " + m[1]);
  }
  for (const m of src.matchAll(/path\.join\(__dirname, ((?:\x27[^\x27]+\x27(?:, )?)+)\)/g)) {
    const parts = [...m[1].matchAll(/\x27([^\x27]+)\x27/g)].map((x) => x[1]);
    if (optional.has(path.join(dir, ...parts))) continue;
    if (!fs.existsSync(path.join(stage, dir, ...parts))) missing.push(f + " -> " + parts.join("/"));
  }
}
// Modules a page script imports by path (import("../node_modules/..."), the remote desktop tab).
for (const f of fs.readdirSync("renderer").filter((x) => x.endsWith(".js"))) {
  const src = fs.readFileSync("renderer/" + f, "utf8");
  for (const m of src.matchAll(/\bimport\(\x27(\.{1,2}\/[^\x27]+)\x27\)/g)) {
    if (!fs.existsSync(path.join(stage, "renderer", m[1]))) missing.push("renderer/" + f + " -> " + m[1]);
  }
}
for (const f of fs.readdirSync("renderer").filter((x) => x.endsWith(".html"))) {
  const src = fs.readFileSync("renderer/" + f, "utf8");
  for (const m of src.matchAll(/(?:src|href)="([^"]+)"/g)) {
    if (/^[a-z]+:/i.test(m[1])) continue;
    if (!fs.existsSync(path.join(stage, "renderer", m[1]))) missing.push("renderer/" + f + " -> " + m[1]);
  }
}
if (missing.length) { console.error("not staged: " + missing.join(", ")); process.exit(1); }
' "$STAGE"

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
