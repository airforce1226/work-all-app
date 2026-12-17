#!/usr/bin/env bash
# Makes the release signing key pair once, on the build host: the private key (Ed25519, PEM PKCS#8, mode 0600) at
# $WA_RELEASE_SIGNING_KEY or ~/.config/work-all/release-signing.pem, never in git, and prints its public half (SPKI
# PEM) to paste into lib/release-key.js (RELEASE_PUBLIC_KEY). An existing key is never overwritten: the public half
# of that key is printed again instead. tools/build-win.sh signs every manifest with it (tools/sign-manifest.js).
set -euo pipefail
KEY=${WA_RELEASE_SIGNING_KEY:-$HOME/.config/work-all/release-signing.pem}
if [ ! -e "$KEY" ]; then
  [ -d "$(dirname "$KEY")" ] || { mkdir -p "$(dirname "$KEY")"; chmod 700 "$(dirname "$KEY")"; }
  node -e '
    const crypto = require("crypto"), fs = require("fs");
    const { privateKey } = crypto.generateKeyPairSync("ed25519");
    fs.writeFileSync(process.argv[1], privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  ' "$KEY"
  echo "made $KEY (keep a backup: with a new key, PCs outside the company take updates again only after a build with its public key reaches them from the company site)" >&2
fi
chmod 600 "$KEY"
node -e '
  const crypto = require("crypto"), fs = require("fs");
  process.stdout.write(crypto.createPublicKey(crypto.createPrivateKey(fs.readFileSync(process.argv[1]))).export({ type: "spki", format: "pem" }));
' "$KEY"
