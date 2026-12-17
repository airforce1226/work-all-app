// The public half of the release signing key (Ed25519, SPKI PEM). tools/build-win.sh signs an internal build's manifest.json
// with the private half (tools/sign-manifest.js, $WA_RELEASE_SIGNING_KEY or ~/.config/work-all/release-signing.pem)
// into manifest.json.sig; an update fetched through AI Flow (lib/update.js, outside the company network) is
// installed only when that signature checks out against this key. The site and the work server paths do not use it.
// The key was made on 2026-12-17 on the work server (tools/release-key.sh); an empty value would refuse every update
// through AI Flow.
'use strict';

const RELEASE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAcFHQ/0moYcNpBh4KDaYHbcXaF+xMrtLw/eB+B6AaKLw=
-----END PUBLIC KEY-----
`;

module.exports = { RELEASE_PUBLIC_KEY };
