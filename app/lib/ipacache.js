// The iPhone app's IPA, kept on this PC for 아이폰 설치 (설정 > 폰 연결), as lib/apkcache.js keeps the APK: tools/publish-ipa.sh
// puts the newest in-house build in /srv/work-all/ios on the work server with ios.json { version, build, bundleId, file,
// sha256, size, sha, teamName } written last; the same ApkCache reads it over ssh and downloads a newer build into
// <userData>/ios (checked against size and SHA-256). iOS installs such an app only through an itms-services link to a
// manifest.plist, and both the manifest and the IPA must come over HTTPS with a publicly trusted certificate: lib/phone.js
// serves them on this PC's Tailscale name (<machine>.<tailnet>.ts.net) with the certificate `tailscale cert` gets.
'use strict';
const crypto = require('crypto');
const { ApkCache } = require('./apkcache');

const SERVER_DIR = '/srv/work-all/ios';
const MAX_SIZE = 300 * 1024 * 1024; // publish-ipa.sh refuses larger
const MAX_MANIFEST = 4096;
const FILE_RE = /^work-all-\d+\.ipa$/;
const RENEW_MS = 30 * 24 * 3600 * 1000; // a certificate is fetched again this long before it ends (Tailscale's last 90 days)
const TITLE = 'work-all';

// Remote commands (a POSIX login shell, no double quotes: see lib/remote.js). No manifest yet prints nothing.
const manifestCommand = () => `[ -r ${SERVER_DIR}/ios.json ] && cat ${SERVER_DIR}/ios.json; exit 0`;
function fileCommand(file) {
  if (!FILE_RE.test(String(file))) throw new Error('bad IPA file name');
  return `cat ${SERVER_DIR}/${file}`;
}

// ios.json's text -> { version, build, bundleId, file, sha256, size, teamName }, or null when there is none. Throws on
// anything else. teamName (the signer the iPhone asks to trust) is null in a manifest from before it was added.
function parseManifest(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t) return null;
  if (t.length > MAX_MANIFEST) throw new Error('ios.json: too large');
  let m;
  try { m = JSON.parse(t); } catch { throw new Error('ios.json is not JSON'); }
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error('ios.json: not an object');
  if (typeof m.version !== 'string' || !/^\d{1,9}(\.\d{1,9}){0,3}$/.test(m.version)) throw new Error('ios.json: bad version');
  if (!Number.isSafeInteger(m.build) || m.build <= 0) throw new Error('ios.json: bad build');
  if (typeof m.bundleId !== 'string' || !/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(m.bundleId) || m.bundleId.length > 100) throw new Error('ios.json: bad bundleId');
  if (typeof m.file !== 'string' || !FILE_RE.test(m.file) || m.file !== `work-all-${m.build}.ipa`) throw new Error('ios.json: bad file name');
  if (typeof m.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.sha256)) throw new Error('ios.json: bad sha256');
  if (!Number.isSafeInteger(m.size) || m.size <= 0 || m.size > MAX_SIZE) throw new Error('ios.json: bad size');
  let teamName = null;
  if (m.teamName != null) {
    if (typeof m.teamName !== 'string' || !m.teamName.trim() || m.teamName.length > 100 || /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/.test(m.teamName)) throw new Error('ios.json: bad teamName');
    teamName = m.teamName.trim();
  }
  return { version: m.version, build: m.build, bundleId: m.bundleId, file: m.file, sha256: m.sha256, size: m.size, teamName };
}

const IOS = {
  tag: 'ipa', local: 'ipa.json', parse: (t) => parseManifest(t), key: 'build', junk: /^work-all-\d+\.ipa(\.tmp)?$/,
  view: (m) => ({ version: m.version, build: m.build, bundleId: m.bundleId, sha256: m.sha256, size: m.size, teamName: m.teamName }),
};

// opts: { dir (<userData>/ios), log(line), onChange() }. check(src) and file() as ApkCache's.
class IpaCache extends ApkCache {
  constructor(opts) { super({ ...opts, spec: IOS }); }
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

// The itms-services manifest: one item, the IPA at url, with the app's bundle id and version.
function manifestPlist({ url, bundleId, version, title = TITLE }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>items</key>
  <array>
    <dict>
      <key>assets</key>
      <array>
        <dict>
          <key>kind</key><string>software-package</string>
          <key>url</key><string>${xml(url)}</string>
        </dict>
      </array>
      <key>metadata</key>
      <dict>
        <key>bundle-identifier</key><string>${xml(bundleId)}</string>
        <key>bundle-version</key><string>${xml(version)}</string>
        <key>kind</key><string>software</string>
        <key>title</key><string>${xml(title)}</string>
      </dict>
    </dict>
  </array>
</dict>
</plist>
`;
}

// https://<name>[:port]: the base the manifest and the IPA are served under.
const baseUrl = (name, port) => `https://${name}${port === 443 ? '' : `:${port}`}`;

// What the iPhone's camera opens: iOS fetches the manifest at that https address and offers to install.
const installUrl = (manifestUrl) => `itms-services://?action=download-manifest&url=${encodeURIComponent(manifestUrl)}`;

// A PEM certificate for name at now -> { ok (good for name now), until (ms), renew (ends within RENEW_MS) }.
function certCheck(pem, name, now = Date.now()) {
  let c;
  try { c = new crypto.X509Certificate(pem); } catch { return { ok: false, until: null, renew: true }; }
  const from = Date.parse(c.validFrom);
  const until = Date.parse(c.validTo);
  const ok = !!name && !!c.checkHost(String(name)) && from <= now && now < until;
  return { ok, until: Number.isFinite(until) ? until : null, renew: !ok || until - now < RENEW_MS };
}

module.exports = { IpaCache, parseManifest, manifestCommand, fileCommand, manifestPlist, baseUrl, installUrl, certCheck, SERVER_DIR, MAX_SIZE, RENEW_MS, TITLE };
