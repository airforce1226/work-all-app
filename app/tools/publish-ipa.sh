#!/usr/bin/env bash
# Publishes the iPhone/iPad app (ios/) for the PCs to pass on to the phones, as publish-apk.sh does for Android:
#   /srv/work-all/ios/work-all-<build>.ipa  the in-house IPA the CI (.github/workflows/ios.yml, job enterprise) built
#   /srv/work-all/ios/ios.json              { version, build, bundleId, file, sha256, size, sha, teamName }, written last
# (teamName: the profile's TeamName, the name the iPhone shows under 설정 > 일반 > VPN 및 기기 관리 to trust the app)
# The work server's download service (server/android-download.py issue-ios) serves them: it writes the itms-services
# manifest.plist for a short-lived link on the company HTTPS name in front of it (WA_IOS_BASE), and the iPhone app's
# update check reads ios.json through wa-gate (wa-mobile-ios-manifest).
# It takes the newest successful ios.yml run on dev (or the run id given), downloads its work-all-ipa artifact with
# GITHUB_TOKEN from ~/.claude-secrets.env (or, without one, takes the IPA the Mac sent for that run: receive-ipa.sh),
# and refuses an IPA that is not an in-house build of the app for the team
# (TEAM below): its embedded profile must provision all devices for TEAM.kr.workall.app, and its Info.plist must carry
# the bundle id and the run's build number. build = the run's number (CFBundleVersion). Each file goes through a temp
# name and rename; the newest three IPAs stay.
#   publish-ipa.sh [--dry-run] [<run id>]   --dry-run downloads and checks, and writes nothing to /srv.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO=airforce1226/work-all
DEST=/srv/work-all/ios
# Where receive-ipa.sh keeps the IPAs the company Mac sends when the artifact cannot carry them.
INBOX=${WORKALL_IPA_INBOX:-$HOME/.local/share/work-all/ipa-inbox}
BUNDLE=kr.workall.app
# The Apple Developer team that signs the in-house build (ios.yml's APPLE_TEAM_ID): WORKALL_IOS_TEAM, or the site's
# tools/site/ios-team (not in git).
TEAM=${WORKALL_IOS_TEAM:-$(tr -d ' \t\r\n' 2>/dev/null < tools/site/ios-team || true)}
[[ "$TEAM" =~ ^[A-Z0-9]{10}$ ]] || { echo "no Apple team id: set WORKALL_IOS_TEAM or write it to tools/site/ios-team" >&2; exit 2; }

dry=0
run=
for a in "$@"; do
  case "$a" in
    --dry-run) dry=1 ;;
    [0-9]*) [[ "$a" =~ ^[0-9]+$ ]] || { echo "bad run id: $a" >&2; exit 2; }; run=$a ;;
    *) echo "usage: $0 [--dry-run] [<run id>]" >&2; exit 2 ;;
  esac
done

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
  api "https://api.github.com/repos/$REPO/actions/workflows/ios.yml/runs?branch=dev&status=success&per_page=1" \
    | python3 -I -c 'import json,sys; r=json.load(sys.stdin)["workflow_runs"]; print(json.dumps(r[0]) if r else "{}")' > "$tmp/run.json"
fi
run=$(field id < "$tmp/run.json")
[ -n "$run" ] || { echo "no successful ios.yml run on dev" >&2; exit 1; }
build=$(field run_number < "$tmp/run.json")
sha=$(field head_sha < "$tmp/run.json")
[ "$(field path < "$tmp/run.json")" = .github/workflows/ios.yml ] || { echo "run $run is not an ios.yml run" >&2; exit 1; }
[ "$(field conclusion < "$tmp/run.json")" = success ] || { echo "run $run did not succeed" >&2; exit 1; }
[[ "$build" =~ ^[0-9]+$ && "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "run $run: bad run_number or head_sha" >&2; exit 1; }

url=$(api "https://api.github.com/repos/$REPO/actions/runs/$run/artifacts" | python3 -I -c '
import json, sys
a = [x for x in json.load(sys.stdin)["artifacts"] if x["name"] == "work-all-ipa" and not x["expired"]]
print(a[0]["archive_download_url"] if a else "")')
mkdir "$tmp/dl"
if [ -n "$url" ]; then
  api -o "$tmp/dl/ipa.zip" "$url"
  src="$tmp/dl/ipa.zip"
elif [ -f "$INBOX/$run/work-all-$build.ipa" ]; then
  # No artifact (the account's artifact storage quota): the company Mac handed the IPA over itself (receive-ipa.sh).
  echo "run $run has no artifact: taking the IPA the Mac sent ($INBOX/$run)"
  src="$INBOX/$run/work-all-$build.ipa"
else
  echo "run $run has no work-all-ipa artifact and the Mac sent no IPA for it (expired, or the in-house build was skipped)" >&2; exit 1
fi

# Takes work-all-<build>.ipa out of the artifact (or the IPA the Mac sent) and checks what it is; prints "<version> <sha256> <size> <team name>".
read -r version hash size team_name < <(python3 -I - "$src" "$tmp/app.ipa" "$build" "$BUNDLE" "$TEAM" <<'PY'
import hashlib, io, plistlib, re, sys, zipfile
src, out, build, bundle, team = sys.argv[1:6]
MAX = 300 * 1024 * 1024
def fail(why):
    sys.exit('IPA check: ' + why)
name = 'work-all-%s.ipa' % build
if src.endswith('.ipa'):
    # The IPA itself, as the Mac sent it.
    if not src.endswith('/' + name): fail('no ' + name)
    with open(src, 'rb') as f: data = f.read(MAX + 1)
    if len(data) > MAX: fail(name + ' is larger than 300 MB')
else:
    with zipfile.ZipFile(src) as z:
        if name not in z.namelist(): fail('no ' + name)
        info = z.getinfo(name)
        if info.file_size > MAX: fail(name + ' is larger than 300 MB')
        data = z.read(info)
with zipfile.ZipFile(io.BytesIO(data)) as ipa:
    apps = {n.split('/')[1] for n in ipa.namelist() if re.match(r'^Payload/[^/]+\.app/', n)}
    if len(apps) != 1: fail('%d apps in Payload' % len(apps))
    app = 'Payload/%s/' % apps.pop()
    plist = plistlib.loads(ipa.read(app + 'Info.plist'))
    # The profile is a CMS envelope around an XML plist: the plist is read out of it as it is (its signature is
    # Apple's; the device checks it on install).
    raw = ipa.read(app + 'embedded.mobileprovision')
    if '_CodeSignature/CodeResources' not in {n[len(app):] for n in ipa.namelist() if n.startswith(app)}: fail('not signed')
m = re.search(rb'<\?xml.*?</plist>', raw, re.S)
if not m: fail('no profile plist')
prof = plistlib.loads(m.group(0))
if plist.get('CFBundleIdentifier') != bundle: fail('bundle id %r' % plist.get('CFBundleIdentifier'))
if str(plist.get('CFBundleVersion')) != build: fail('build %r, not %s' % (plist.get('CFBundleVersion'), build))
if prof.get('ProvisionsAllDevices') is not True: fail('not an in-house profile')
if team not in prof.get('TeamIdentifier', []): fail('profile of team %r' % prof.get('TeamIdentifier'))
if prof.get('Entitlements', {}).get('application-identifier') != team + '.' + bundle: fail('profile for another app')
tname = ' '.join(str(prof.get('TeamName', '')).split())
if not tname or len(tname) > 100: fail('profile without a team name')
with open(out, 'wb') as f: f.write(data)
print(plist.get('CFBundleShortVersionString', ''), hashlib.sha256(data).hexdigest(), len(data), tname)
PY
)
[[ "$version" =~ ^[0-9]{1,9}(\.[0-9]{1,9}){0,3}$ && "$hash" =~ ^[0-9a-f]{64}$ && "$size" =~ ^[0-9]+$ ]] || { echo "could not read the IPA" >&2; exit 1; }
file="work-all-$build.ipa"
[ -n "$team_name" ] || { echo "could not read the IPA's team name" >&2; exit 1; }
manifest=$(python3 -I -c 'import json,sys; v,b,i,f,h,s,c,t=sys.argv[1:9]; print(json.dumps({"version":v,"build":int(b),"bundleId":i,"file":f,"sha256":h,"size":int(s),"sha":c,"teamName":t}, ensure_ascii=False, separators=(",",":")))' \
  "$version" "$build" "$BUNDLE" "$file" "$hash" "$size" "$sha" "$team_name")

if [ "$dry" = 1 ]; then
  echo "dry run: run $run ($sha), in-house build of $BUNDLE for $TEAM ok; would publish $DEST/$file and ios.json:"
  echo "$manifest"
  exit 0
fi
# Made once by an admin, like /srv/work-all itself.
[ -w /srv/work-all ] || { echo "/srv/work-all is not writable" >&2; exit 1; }
mkdir -p "$DEST" && chmod 755 "$DEST"
cp "$tmp/app.ipa" "$DEST/.$file.tmp" && chmod 644 "$DEST/.$file.tmp" && mv "$DEST/.$file.tmp" "$DEST/$file"
printf '%s\n' "$manifest" > "$DEST/.ios.json.tmp" && chmod 644 "$DEST/.ios.json.tmp" && mv "$DEST/.ios.json.tmp" "$DEST/ios.json"
# Keep the three newest: a PC may still be downloading the one before.
ls -1 "$DEST" | grep -E '^work-all-[0-9]+\.ipa$' | sort -t- -k3,3nr | tail -n +4 | sed "s|^|$DEST/|" | xargs -r rm -f
echo "published $file (run $run, $sha) to $DEST"
echo "$manifest"
