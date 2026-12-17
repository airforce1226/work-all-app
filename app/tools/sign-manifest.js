#!/usr/bin/env node
// Signs an internal build's release manifest for updates fetched through AI Flow (lib/update.js): writes <manifest>.sig,
// one line, the standard padded base64 of the 64-byte Ed25519 signature over the exact bytes of the manifest.
//   node tools/sign-manifest.js dist/release/manifest.json
//   node tools/sign-manifest.js --check        the key checks alone, signing nothing (build-win.sh, before staging)
// The private key (PEM PKCS#8) is read from $WA_RELEASE_SIGNING_KEY, else ~/.config/work-all/release-signing.pem
// (tools/release-key.sh makes it). Each of these stops with exit 1 and no .sig, the key itself never printed: no
// public key in lib/release-key.js (next to this script's folder) yet, a missing or unreadable key file, one that
// others may read (not 0600), a key that is not Ed25519, or one whose public half differs from lib/release-key.js.
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const keyPath = () => process.env.WA_RELEASE_SIGNING_KEY || path.join(os.homedir(), '.config', 'work-all', 'release-signing.pem');

function fail(text) {
  process.stderr.write(`sign-manifest: ${text}\n`);
  process.exit(1);
}

// -> the private KeyObject, after every check above.
function signingKey() {
  const built = String(require('../lib/release-key').RELEASE_PUBLIC_KEY || '').trim();
  if (!built) fail('lib/release-key.js has no public key (RELEASE_PUBLIC_KEY). Run tools/release-key.sh once and put the PEM it prints there');
  const file = keyPath();
  let st;
  try { st = fs.statSync(file); } catch (err) {
    fail(`the release signing key ${file} is missing or unreadable (${err.code || err.message}). Make it once with tools/release-key.sh, or set WA_RELEASE_SIGNING_KEY`);
  }
  if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o600) fail(`${file} has mode ${(st.mode & 0o777).toString(8)}; it must be 600 (chmod 600 ${file})`);
  let pem;
  try { pem = fs.readFileSync(file, 'utf8'); } catch (err) { fail(`the release signing key ${file} is unreadable (${err.code || err.message})`); }
  let key;
  try { key = crypto.createPrivateKey(pem); } catch { fail(`${file} is not a PEM private key`); }
  if (key.asymmetricKeyType !== 'ed25519') fail(`${file} is a ${key.asymmetricKeyType} key, not Ed25519`);
  const ours = crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString().trim();
  if (built !== ours) fail(`${file} does not match the public key in lib/release-key.js`);
  return key;
}

function main(argv) {
  if (argv.length === 1 && argv[0] === '--check') { signingKey(); return; }
  const manifest = argv[0];
  if (!manifest || argv.length !== 1 || manifest.startsWith('-')) fail('usage: node tools/sign-manifest.js <manifest.json> | --check');
  const key = signingKey();
  const bytes = fs.readFileSync(manifest);
  fs.writeFileSync(`${manifest}.sig`, crypto.sign(null, bytes, key).toString('base64') + '\n');
}

main(process.argv.slice(2));
