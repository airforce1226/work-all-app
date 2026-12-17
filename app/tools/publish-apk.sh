#!/usr/bin/env bash
# Publishes the Android app (android/) for the PCs to pass on to the phones (lib/apkcache.js, 폰 연결):
#   /srv/work-all/android/work-all-<code>.apk  the APK the CI (.github/workflows/android.yml) built and signed
#   /srv/work-all/android/android.json         { code, file, sha256, size, sha }, written last
# It takes the newest successful android.yml run on dev (or the run id given), downloads its work-all-apk artifact
# with GITHUB_TOKEN from ~/.claude-secrets.env, and refuses an APK not signed with the app's key (SIGNER below):
# a phone installs what this folder holds. code = the run's number, which is the APK's versionCode
# (android/app/build.gradle.kts). Each file goes through a temp name and rename; the newest three APKs stay.
#   publish-apk.sh [--dry-run] [<run id>]   --dry-run downloads and checks, and writes nothing to /srv.
#   publish-apk.sh [--dry-run] --dir <folder> <run id>
#     takes app-release.apk and output-metadata.json from <folder> instead of the artifact: the self-hosted runner's
#     android/app/build/outputs/apk/release of that run, for when GitHub's artifact storage quota refuses the upload.
#     The run must still be a successful android.yml run, its versionCode must be the run's number, and the signer
#     check is the same.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO=airforce1226/work-all
DEST=/srv/work-all/android
# SHA-256 of the app's signing certificate (the APK Signature Scheme v2 block's first certificate).
SIGNER=BD:82:62:4B:9E:61:DE:49:FE:2A:70:A0:CA:29:01:DC:AC:03:98:1D:E9:B9:A1:A8:58:EA:B0:2F:75:99:9E:7C

usage() { echo "usage: $0 [--dry-run] [<run id>] | [--dry-run] --dir <folder> <run id>" >&2; exit 2; }
dry=0
run=
dir=
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) dry=1 ;;
    --dir) [ $# -ge 2 ] || usage; dir=$2; shift ;;
    [0-9]*) [[ "$1" =~ ^[0-9]+$ ]] || { echo "bad run id: $1" >&2; exit 2; }; run=$1 ;;
    *) usage ;;
  esac
  shift
done
if [ -n "$dir" ]; then
  [ -n "$run" ] || { echo "--dir needs the run id that built it" >&2; exit 2; }
  [ -f "$dir/app-release.apk" ] && [ -f "$dir/output-metadata.json" ] || { echo "$dir has no app-release.apk and output-metadata.json" >&2; exit 1; }
  dir=$(cd "$dir" && pwd)
fi

TOKEN=$(grep '^GITHUB_TOKEN=' ~/.claude-secrets.env 2>/dev/null | cut -d= -f2- || true)
[ -n "$TOKEN" ] || { echo "no GITHUB_TOKEN in ~/.claude-secrets.env" >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# The token goes to curl on stdin, not on its command line (which every account can read); curl drops the header
# when the artifact download redirects to another host.
api() {
  printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" \
    | curl -sSfL -K - -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' "$@"
}
# One field of a JSON document on stdin (python3 -I: nothing from the current folder is imported).
field() { python3 -I -c 'import json,sys; print(json.load(sys.stdin).get(sys.argv[1], ""))' "$1"; }

if [ -n "$run" ]; then
  api "https://api.github.com/repos/$REPO/actions/runs/$run" > "$tmp/run.json"
else
  api "https://api.github.com/repos/$REPO/actions/workflows/android.yml/runs?branch=dev&status=success&per_page=1" \
    | python3 -I -c 'import json,sys; r=json.load(sys.stdin)["workflow_runs"]; print(json.dumps(r[0]) if r else "{}")' > "$tmp/run.json"
fi
run=$(field id < "$tmp/run.json")
[ -n "$run" ] || { echo "no successful android.yml run on dev" >&2; exit 1; }
code=$(field run_number < "$tmp/run.json")
sha=$(field head_sha < "$tmp/run.json")
[ "$(field path < "$tmp/run.json")" = .github/workflows/android.yml ] || { echo "run $run is not an android.yml run" >&2; exit 1; }
[ "$(field conclusion < "$tmp/run.json")" = success ] || { echo "run $run did not succeed" >&2; exit 1; }
[[ "$code" =~ ^[0-9]+$ && "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "run $run: bad run_number or head_sha" >&2; exit 1; }

mkdir "$tmp/dl"
if [ -n "$dir" ]; then
  # The folder's APK, zipped as the artifact would be; its versionCode must be this run's number.
  python3 -I - "$dir" "$tmp/dl/apk.zip" "$code" <<'PY'
import json, sys, zipfile
src, out, code = sys.argv[1], sys.argv[2], int(sys.argv[3])
m = json.load(open(src + '/output-metadata.json'))
e = m.get('elements') or [{}]
if m.get('applicationId') != 'kr.workall.app' or len(e) != 1 or e[0].get('outputFile') != 'app-release.apk':
    sys.exit('output-metadata.json is not the app\'s single release APK')
if e[0].get('versionCode') != code:
    sys.exit('versionCode %s is not run number %s' % (e[0].get('versionCode'), code))
with zipfile.ZipFile(out, 'w') as z:
    z.write(src + '/app-release.apk', 'app-release.apk')
PY
else
  url=$(api "https://api.github.com/repos/$REPO/actions/runs/$run/artifacts" | python3 -I -c '
import json, sys
a = [x for x in json.load(sys.stdin)["artifacts"] if x["name"] == "work-all-apk" and not x["expired"]]
print(a[0]["archive_download_url"] if a else "")')
  [ -n "$url" ] || { echo "run $run has no work-all-apk artifact (expired?)" >&2; exit 1; }
  api -o "$tmp/dl/apk.zip" "$url"
fi

# Takes app-release.apk out of the zip and checks who signed it; prints "<sha256> <size>".
read -r hash size < <(python3 -I - "$tmp/dl/apk.zip" "$tmp/app.apk" "$SIGNER" <<'PY'
import hashlib, struct, sys, zipfile
src, out, want = sys.argv[1], sys.argv[2], sys.argv[3]
MAX = 100 * 1024 * 1024
with zipfile.ZipFile(src) as z:
    info = z.getinfo('app-release.apk')
    if info.file_size > MAX:
        sys.exit('app-release.apk is larger than 100 MB')
    data = z.read(info)

def fail(why):
    sys.exit('signature check: ' + why)

# APK Signature Scheme v2: the signing block sits right before the central directory, which the EOCD points to.
eocd = data.rfind(b'PK\x05\x06', max(0, len(data) - 65557))
if eocd < 0: fail('no end of central directory')
cd = struct.unpack_from('<I', data, eocd + 16)[0]
if cd < 24 or data[cd - 16:cd] != b'APK Sig Block 42': fail('no APK signing block')
size = struct.unpack_from('<Q', data, cd - 24)[0]
start = cd - size - 8
if start < 0 or struct.unpack_from('<Q', data, start)[0] != size: fail('bad APK signing block')

def seq(buf):  # a sequence of uint32-length-prefixed items
    i, items = 0, []
    while i < len(buf):
        n = struct.unpack_from('<I', buf, i)[0]
        if i + 4 + n > len(buf): fail('truncated')
        items.append(buf[i + 4:i + 4 + n]); i += 4 + n
    return items

def lp(buf, i):  # one uint32-length-prefixed item at i -> (item, next i)
    n = struct.unpack_from('<I', buf, i)[0]
    if i + 4 + n > len(buf): fail('truncated')
    return buf[i + 4:i + 4 + n], i + 4 + n

v2 = None
i, end = start + 8, cd - 24
while i < end:
    n, ident = struct.unpack_from('<QI', data, i)
    if n < 4 or i + 8 + n > end: fail('bad pair')
    if ident == 0x7109871a: v2 = data[i + 12:i + 8 + n]
    i += 8 + n
if v2 is None: fail('no v2 signature')
signers = seq(lp(v2, 0)[0])
if len(signers) != 1: fail('%d signers' % len(signers))
signed = lp(signers[0], 0)[0]
_, j = lp(signed, 0)  # digests
certs = seq(lp(signed, j)[0])
if not certs: fail('no certificate')
got = hashlib.sha256(certs[0]).hexdigest().upper()
got = ':'.join(got[k:k + 2] for k in range(0, 64, 2))
if got != want.upper(): fail('signed by ' + got + ', not the app key')
with open(out, 'wb') as f: f.write(data)
print(hashlib.sha256(data).hexdigest(), len(data))
PY
)
[[ "$hash" =~ ^[0-9a-f]{64}$ && "$size" =~ ^[0-9]+$ ]] || { echo "could not read the APK" >&2; exit 1; }
file="work-all-$code.apk"
manifest=$(printf '{"code":%s,"file":"%s","sha256":"%s","size":%s,"sha":"%s"}' "$code" "$file" "$hash" "$size" "$sha")

if [ "$dry" = 1 ]; then
  echo "dry run: run $run ($sha), signer ok; would publish $DEST/$file and android.json:"
  echo "$manifest"
  exit 0
fi
# Made once by an admin, like /srv/work-all itself.
[ -w /srv/work-all ] || { echo "/srv/work-all is not writable" >&2; exit 1; }
mkdir -p "$DEST" && chmod 755 "$DEST"
cp "$tmp/app.apk" "$DEST/.$file.tmp" && chmod 644 "$DEST/.$file.tmp" && mv "$DEST/.$file.tmp" "$DEST/$file"
printf '%s\n' "$manifest" > "$DEST/.android.json.tmp" && chmod 644 "$DEST/.android.json.tmp" && mv "$DEST/.android.json.tmp" "$DEST/android.json"
# Keep the three newest: a PC may still be downloading the one before.
ls -1 "$DEST" | grep -E '^work-all-[0-9]+\.apk$' | sort -t- -k3,3nr | tail -n +4 | sed "s|^|$DEST/|" | xargs -r rm -f
echo "published $file (run $run, $sha) to $DEST"
echo "$manifest"
