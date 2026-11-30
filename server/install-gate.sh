#!/usr/bin/env bash
# The account-less gate of internal work-all builds (관리자에게 계정 요청). Run as root, after install-admin.sh
# (which installs the wa-account that keeps the requests), and again after wa-gate changes or with a new key:
#   sudo bash server/install-gate.sh <gate public key file | "ssh-ed25519 AAAA...">
# The key pair is the build's: the private half goes into tools/site/edition.json (gate.key) of the internal
# build, the public half here. Idempotent:
#   - system account wa-gate: home /var/lib/wa-gate (root-owned, so it cannot change its own key line), shell
#     /bin/sh (sshd runs the forced command through it), password '*' (no password can match, while key logins
#     still work whatever sshd's UsePAM says; '!' would count as locked without PAM)
#   - /usr/local/sbin/wa-gate (root 0755), the only thing the key can run: authorized_keys holds the one line
#     restrict,command="/usr/local/sbin/wa-gate" <key>   (no pty, forwarding or agent; nothing in sshd_config)
#   - /etc/sudoers.d/wa-gate: wa-gate may run wa-account gate-request, gate-status and gate-sso as root, nothing
#     else (wa-account itself also refuses every other command for wa-gate)
#   - /var/lib/wa-account/requests and /var/lib/wa-account/sso (root 0700)
# SSO first login (wa-gate sso -> wa-account gate-sso) also needs the confidential client of the SSO server
# (Authentik: authorization code, redirect http://127.0.0.1:<port>/callback, scopes openid profile email with a
# groups claim). Its settings go in with a run of their own, the JSON on stdin (never on the command line, so the
# secret stays out of ps), typed or pasted into a here-document so no file with the secret is left on disk:
#   sudo bash server/install-gate.sh --sso-config <<'EOF'
#   {"issuer": "https://<sso host>/application/o/<slug>/", "clientId": "...", "clientSecret": "...",
#    "group": "<an SSO group that may start at once>", "department": "<or: a department claim value>"}  (one or both)
#   EOF
# (or piped: `<secret store command> | sudo bash server/install-gate.sh --sso-config`). If a file was used after all,
# delete it right away (shred -u); sso.json is in .gitignore so a copy in the checkout is never committed.
# It is checked (https issuer ending with /, the four keys) and written to /etc/work-all/sso.json root:root 0600
# in one step (a new file renamed over the old); the secret is never printed. Run it again to change it.
# sshd itself: with --sshd also /etc/ssh/sshd_config.d/50-wa-gate.conf, a Match User wa-gate block (one session
# per connection, key only, no forwarding, tty or tunnel, the forced command again), checked with sshd -t and
# sshd -T -C and taken out again when either fails, then sshd reloaded. Without --sshd sshd_config is not
# touched and the block is printed for the administrator. MaxStartups (the server-wide limit on connections
# still authenticating) stays sshd's own.
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
if [ "${1:-}" = --sso-config ]; then
  [ $# -eq 1 ] || { echo "usage: sudo bash install-gate.sh --sso-config <<'EOF' (the JSON, then EOF)   or   ... | sudo bash install-gate.sh --sso-config" >&2; exit 2; }
  [ ! -t 0 ] || { echo "!! give the settings JSON on stdin (a here-document or a pipe, not a file left on disk): sudo bash install-gate.sh --sso-config <<'EOF'" >&2; exit 2; }
  command -v python3 >/dev/null || { echo "!! python3 is needed" >&2; exit 1; }
  { [ -x /usr/local/sbin/wa-account ] && grep -q 'gate-sso' /usr/local/sbin/wa-account; } \
    || echo "!! /usr/local/sbin/wa-account has no gate-sso yet: run install-admin.sh and install-gate.sh <key> from this folder too" >&2
  [ ! -L /etc/work-all ] || { echo "!! /etc/work-all is a symbolic link: not writing the secret through it" >&2; exit 1; }
  [ -d /etc/work-all ] || install -d -o root -g root -m 0755 /etc/work-all
  python3 -I -c '
import json, os, re, sys, urllib.parse
def bad(msg): sys.stderr.write("!! sso.json: " + msg + "\n"); sys.exit(1)
raw = sys.stdin.buffer.read(8193)
if len(raw) > 8192: bad("more than 8 KB")
try: c = json.loads(raw.decode("utf-8"))
except Exception: bad("not JSON")
if not isinstance(c, dict): bad("not a JSON object")
extra = sorted(set(c) - {"issuer", "clientId", "clientSecret", "group", "department"})
if extra: bad("unknown keys: " + ", ".join(extra))
iss, cid, sec, grp, dep = (c.get(k) for k in ("issuer", "clientId", "clientSecret", "group", "department"))
try: p = urllib.parse.urlsplit(iss) if isinstance(iss, str) else None; p and p.port
except ValueError: p = None
if not p or p.scheme != "https" or not p.hostname or "@" in p.netloc or p.query or p.fragment or not iss.endswith("/") or re.search(r"[\x00-\x20\x7f]", iss):
    bad("issuer must be an https URL ending with / (e.g. https://sso.example/application/o/work-all/)")
if not isinstance(cid, str) or not re.fullmatch(r"[A-Za-z0-9._~-]{1,255}", cid): bad("clientId missing or malformed")
if not isinstance(sec, str) or not re.fullmatch(r"[\x21-\x7e]{1,1024}", sec): bad("clientSecret missing or malformed")
def name_ok(v): return isinstance(v, str) and v.strip() == v and 0 < len(v) <= 255 and not re.search(r"[\x00-\x1f\x7f]", v)
if grp is not None and not name_ok(grp): bad("group malformed")
if dep is not None and not name_ok(dep): bad("department malformed")
if grp is None and dep is None: bad("group or department missing")
dst = "/etc/work-all/sso.json"
tmp = "/etc/work-all/.sso.json.tmp"
try: os.unlink(tmp)
except FileNotFoundError: pass
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
with os.fdopen(fd, "wb") as fh:
    os.fchown(fh.fileno(), 0, 0); os.fchmod(fh.fileno(), 0o600)
    out = {"issuer": iss, "clientId": cid, "clientSecret": sec}
    if grp is not None: out["group"] = grp
    if dep is not None: out["department"] = dep
    fh.write(json.dumps(out, ensure_ascii=False).encode() + b"\n")
    fh.flush(); os.fsync(fh.fileno())
os.replace(tmp, dst)
print("written: %s (root 0600): issuer %s, clientId %s, group %s, department %s. Leave no copy of the secret on disk." % (dst, iss, cid, grp, dep))
'
  install -d -o root -g root -m 0700 /var/lib/wa-account /var/lib/wa-account/sso
  exit 0
fi
SSHD=0
if [ "${1:-}" = --sshd ]; then SSHD=1; shift; fi
[ $# -eq 1 ] || { echo "usage: sudo bash install-gate.sh [--sshd] <gate public key file | \"ssh-ed25519 AAAA...\">  |  --sso-config < sso.json" >&2; exit 2; }
GATE=wa-gate
HOME_DIR=/var/lib/wa-gate
DROP=/etc/ssh/sshd_config.d/50-wa-gate.conf
BLOCK="# Written by work-all install-gate.sh --sshd: the account-less gate of work-all (관리자에게 계정 요청).
Match User $GATE
	AuthenticationMethods publickey
	PasswordAuthentication no
	KbdInteractiveAuthentication no
	MaxSessions 1
	PermitTTY no
	AllowTcpForwarding no
	AllowAgentForwarding no
	AllowStreamLocalForwarding no
	X11Forwarding no
	PermitTunnel no
	GatewayPorts no
	ForceCommand /usr/local/sbin/wa-gate
Match all"

key=$1
if [ -f "$key" ]; then key=$(head -c 4096 "$key"); fi
key=$(printf '%s' "$key" | head -n 1 | tr -d '\r')
[[ "$key" =~ ^ssh-ed25519\ AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}(\ [A-Za-z0-9@._+-]{1,64})?$ ]] \
  || { echo "!! not an ssh-ed25519 public key line: give the .pub file of the build's gate key" >&2; exit 1; }
[ -x /usr/local/sbin/wa-account ] && grep -q 'gate-sso' /usr/local/sbin/wa-account \
  || { echo "!! /usr/local/sbin/wa-account is missing or too old: run install-admin.sh from this folder first" >&2; exit 1; }
command -v python3 >/dev/null || { echo "!! python3 is needed (wa-gate and the request store)" >&2; exit 1; }

if ! getent passwd "$GATE" >/dev/null; then
  useradd --system --home-dir "$HOME_DIR" --no-create-home --shell /bin/sh --comment 'work-all account requests' "$GATE"
fi
usermod -p '*' "$GATE"
usermod -s /bin/sh -d "$HOME_DIR" "$GATE"
install -d -o root -g root -m 0755 "$HOME_DIR" "$HOME_DIR/.ssh"
install -o root -g root -m 0755 "$here/wa-gate" /usr/local/sbin/wa-gate
tmp=$(mktemp)
trap 'rm -f "$tmp" "${prev:-}"' EXIT
printf 'restrict,command="/usr/local/sbin/wa-gate" %s\n' "$key" > "$tmp"
install -o root -g root -m 0644 "$tmp" "$HOME_DIR/.ssh/authorized_keys"
install -d -o root -g root -m 0700 /var/lib/wa-account /var/lib/wa-account/requests /var/lib/wa-account/sso

# sudoers: checked alone first, then the whole configuration (as install-admin.sh does); ours goes back out
# when it breaks a configuration that passed before.
printf '%s ALL=(root) NOPASSWD: /usr/local/sbin/wa-account gate-request, /usr/local/sbin/wa-account gate-status, /usr/local/sbin/wa-account gate-sso\n' "$GATE" > "$tmp"
visudo -cf "$tmp" >/dev/null
before_ok=1
visudo -c >/dev/null 2>&1 || before_ok=0
install -o root -g root -m 0440 "$tmp" /etc/sudoers.d/wa-gate
if [ "$before_ok" = 1 ] && ! visudo -c >/dev/null; then
  rm -f /etc/sudoers.d/wa-gate
  echo "!! /etc/sudoers.d/wa-gate를 넣은 뒤 sudo 설정 검사(visudo -c)가 실패해서 지웠습니다." >&2
  exit 1
fi

if [ "$SSHD" = 1 ]; then
  grep -Eiq '^[[:space:]]*Include[[:space:]].*sshd_config\.d' /etc/ssh/sshd_config \
    || { echo "!! /etc/ssh/sshd_config does not include sshd_config.d: add this block at its end by hand, then sshd -t:" >&2; printf '%s\n' "$BLOCK" >&2; exit 1; }
  # The drop-in there before (an earlier run) comes back when the new one does not check out.
  prev=$(mktemp)
  had_prev=0
  if [ -f "$DROP" ] && [ ! -L "$DROP" ]; then cp -p "$DROP" "$prev"; had_prev=1; fi
  printf '%s\n' "$BLOCK" > "$tmp"
  install -o root -g root -m 0644 "$tmp" "$DROP"
  # Every setting of the block, as sshd resolves it for wa-gate (sshd -T -C prints lowercase keys).
  want=('maxsessions 1' 'permittty no' 'allowtcpforwarding no' 'allowagentforwarding no' 'allowstreamlocalforwarding no'
    'x11forwarding no' 'permittunnel no' 'gatewayports no' 'passwordauthentication no' 'kbdinteractiveauthentication no'
    'authenticationmethods publickey' 'forcecommand /usr/local/sbin/wa-gate')
  bad=''
  if ! sshd -t; then bad='sshd -t'
  elif ! eff=$(sshd -T -C "user=$GATE,host=localhost,addr=127.0.0.1" 2>/dev/null); then bad="sshd -T -C user=$GATE"
  else for w in "${want[@]}"; do grep -qixF "$w" <<< "$eff" || bad="${bad:+$bad, }$w"; done; fi
  if [ -n "$bad" ]; then
    if [ "$had_prev" = 1 ]; then install -o root -g root -m 0644 "$prev" "$DROP"; what='put the previous one back'; else rm -f "$DROP"; what='removed it again'; fi
    rm -f "$prev"
    echo "!! sshd did not take $DROP as expected (not in effect: $bad); $what, sshd not reloaded" >&2
    exit 1
  fi
  rm -f "$prev"
  if [ -d /run/systemd/system ]; then
    if systemctl list-unit-files ssh.service >/dev/null 2>&1 && systemctl cat ssh.service >/dev/null 2>&1; then systemctl try-reload-or-restart ssh
    else systemctl try-reload-or-restart sshd; fi
  else echo "!! no systemd: reload sshd yourself" >&2; fi
  echo "sshd: $DROP"
else
  echo "sshd_config unchanged. To limit wa-gate in sshd too, run again with --sshd, or add this block (then sshd -t):"
  printf '%s\n' "$BLOCK" | sed 's/^/   /'
fi

# sshd may admit only some accounts (AllowUsers / AllowGroups, DenyUsers / DenyGroups): say so, change nothing.
if command -v sshd >/dev/null 2>&1; then
  limits=$(sshd -T -C "user=$GATE,host=localhost,addr=127.0.0.1" 2>/dev/null | grep -Ei '^(allowusers|allowgroups|denyusers|denygroups) ' || true)
  if [ -n "$limits" ]; then
    echo "!! sshd가 접속 계정을 제한합니다. $GATE가 들어갈 수 있는지 확인하세요:" >&2
    printf '   %s\n' "$limits" >&2
  fi
fi
echo "installed: $GATE (forced command /usr/local/sbin/wa-gate), /etc/sudoers.d/wa-gate, /var/lib/wa-account/requests"
[ -f /etc/work-all/sso.json ] || echo "SSO first login is off until its settings are in: sudo bash $0 --sso-config <<'EOF' (the JSON, then EOF)"
echo "check from a PC with the private key:  echo '{}' | ssh -i <gate key> $GATE@<this server> status   -> {\"error\": ...}"
